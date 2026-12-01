/**
 * #14604 — `description:` sem aspas com " #" chega cortada ao modelo.
 *
 * Num escalar YAML sem aspas, `#` no início ou depois de espaço abre um
 * comentário: o parser descarta o resto da linha sem erro nenhum. 26
 * descrições de skills/agents chegavam assim ao roteamento (ex.: `(sem gate
 * humano, #8205)` virava `(sem gate humano,`). O detector vive em
 * `findFrontmatterIssues` (`scripts/validate-agent-frontmatter.ts`), que o CI
 * roda via `npm run validate-agents`.
 *
 * Premissa: o repo não tem parser YAML como dependência direta (js-yaml e
 * yaml só chegam transitivos, via puppeteer/knip), então o teste não faz o
 * parse com biblioteca — o detector reproduz a regra de comentário do YAML
 * 1.2 para escalar plain. Na implementação, a lista de arquivos acusados foi
 * conferida contra o parse do pacote `yaml`: os mesmos 26.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractFrontmatter,
  findFrontmatterIssues,
} from "../scripts/validate-agent-frontmatter.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function commentIssues(fm: string) {
  return findFrontmatterIssues(fm).filter((i) => /YAML comment/.test(i.reason));
}

describe("#14604 detector de comentário YAML no description", () => {
  it("acusa ' #' no description sem aspas", () => {
    const issues = commentIssues(
      "name: x\ndescription: Cria issues (sem gate humano, #8205). Fecha o loop.",
    );
    assert.equal(issues.length, 1);
    assert.equal(issues[0].key, "description");
    assert.equal(issues[0].line, 2);
  });

  it("acusa description que começa com '#'", () => {
    assert.equal(commentIssues("description: #123 faz algo").length, 1);
  });

  it("acusa ' #' na linha de continuação e reporta a linha do '#'", () => {
    const fm = "description: Primeira parte\n  segunda parte #42 some\nmodel: x";
    const issues = commentIssues(fm);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].line, 2);
  });

  it("não acusa block scalar com chomping/indentação/comentário", () => {
    for (const ind of [">-", "|+", "|2", "> # c"]) {
      assert.deepEqual(commentIssues(`description: ${ind}\n  Faz algo #7983 aqui.\nmodel: x`), [], ind);
    }
  });

  it("não acusa aspas que abrem numa linha e fecham em outra", () => {
    assert.deepEqual(commentIssues('description: "a\n  b #1 c"\nmodel: x'), []);
    assert.deepEqual(commentIssues("description: 'a\n  b #1 c'\nmodel: x"), []);
  });

  it("aceita '(#N)' colado (sem espaço antes do #)", () => {
    assert.deepEqual(commentIssues("description: Faz algo (#7983) e segue."), []);
  });

  it("aceita description entre aspas com ' #'", () => {
    assert.deepEqual(commentIssues('description: "Faz algo, #7983, e segue."'), []);
    assert.deepEqual(commentIssues("description: 'Faz algo, #7983, e segue.'"), []);
  });

  it("aceita block scalar", () => {
    assert.deepEqual(commentIssues("description: >\n  Faz algo, #7983.\nmodel: x"), []);
  });

  it("não olha outras chaves (comentário em model: é legítimo)", () => {
    assert.deepEqual(commentIssues("model: claude-opus-5-5  # pin\ndescription: ok"), []);
  });
});

describe("#14604 descrições reais de .claude/skills e .claude/agents", () => {
  it("nenhuma description é cortada por comentário YAML", () => {
    const targets: string[] = [];
    for (const f of readdirSync(join(ROOT, ".claude/agents"))) {
      if (f.endsWith(".md")) targets.push(join(ROOT, ".claude/agents", f));
    }
    for (const d of readdirSync(join(ROOT, ".claude/skills"))) {
      const p = join(ROOT, ".claude/skills", d, "SKILL.md");
      if (statSync(join(ROOT, ".claude/skills", d)).isDirectory() && existsSync(p)) targets.push(p);
    }
    assert.ok(targets.length > 50, `esperava >50 arquivos, achei ${targets.length}`);

    const failures: string[] = [];
    for (const path of targets) {
      const fm = extractFrontmatter(readFileSync(path, "utf8").replace(/\r\n/g, "\n"));
      if (fm === null) continue; // validate-agent-frontmatter.test.ts cobre frontmatter ausente
      for (const issue of commentIssues(fm)) {
        failures.push(`${path.slice(ROOT.length + 1)}: ${issue.excerpt}`);
      }
    }
    assert.deepEqual(failures, [], `descrições cortadas por ' #':\n  ${failures.join("\n  ")}`);
  });
});
