/**
 * test/no-sender-field-in-command-16423.test.ts (#16423)
 *
 * Nenhuma instrução de agente (`.claude/agents`, `.claude/skills`, `context/`) manda pôr
 * campo de quem mandou um e-mail como argumento de comando. Só lê arquivos.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

/** Flags cujo valor, num comando, seria um campo de quem mandou o e-mail. */
const SENDER_ARG_RE =
  /--(?:email|e-mail|from|sender|reply-to|name|nome|nickname|apelido|display-from|remetente)(?:\s+|=)["']?(?:\{(?!AAMMDD\}|S\}|antiga\}|dir-do-backup\})|<|\$)/;

/**
 * Ocorrências que não vêm de e-mail recebido (valor digitado pelo editor ou
 * caminho local). Libera só o trecho exato naquele arquivo, nunca o arquivo.
 */
const ALLOWED: ReadonlyArray<readonly [file: string, snippet: string]> = [
  [".claude/skills/diaria-newsletter-intake/SKILL.md", '--sender "{email}"'], // filtro do editor
  [".claude/skills/diaria-serie-vertical/SKILL.md", '--nome "{Nome}"'], // nome da série de vídeo
  ["context/orchestrator-stage-4-fallback.md", "--from {dir}"], // diretório de backup do swap
];

const SCAN_DIRS = [".claude/agents", ".claude/skills", "context"];

/** `.md` sob `dir`, em caminho relativo à raiz do repo, com `/`. */
function listMd(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => relative(root, join(e.parentPath, e.name)).replace(/\\/g, "/"))
    // Relativo, nunca absoluto: o próprio checkout pode morar sob `worktrees/`.
    .filter((rel) => !rel.includes("/worktrees/"));
}

function hitsIn(rel: string, text: string): string[] {
  return text.split("\n").flatMap((line, i) => {
    const rest = ALLOWED.filter(([file]) => file === rel).reduce((l, [, snippet]) => l.replaceAll(snippet, ""), line);
    return SENDER_ARG_RE.test(rest) ? [`${rel}:${i + 1}`] : [];
  });
}

describe("instruções de agente não põem campo de remetente em comando (#16423)", () => {
  it("o padrão pega as formas que existiam", () => {
    assert.match('x.ts --display-from "{item.displayFrom}"', SENDER_ARG_RE);
    assert.match('--allocate --email {email} --nickname "{apelido}"', SENDER_ARG_RE);
    assert.doesNotMatch("audit.ts --from {AAMMDD} --to {AAMMDD}", SENDER_ARG_RE);
  });

  it("a liberação vale só para o trecho, no arquivo dele", () => {
    const [file, snippet] = ALLOWED[1];
    assert.deepEqual(hitsIn(file, `x ${snippet}`), []);
    assert.deepEqual(hitsIn(file, `x ${snippet} --email {email}`), [`${file}:1`]);
    assert.deepEqual(hitsIn("context/outro.md", `x ${snippet}`), ["context/outro.md:1"]);
  });

  it(".claude/ e context/ sem ocorrência", () => {
    const byDir = SCAN_DIRS.map((dir) => [dir, listMd(dir)] as const);
    for (const [dir, files] of byDir) assert.ok(files.length > 0, `varredura vazia em ${dir}`);
    const files = byDir.flatMap(([, f]) => f);
    // Os textos que a #16423 corrigiu têm de estar na varredura.
    assert.ok(files.includes(".claude/agents/orchestrator-stage-0-replies.md"));
    assert.ok(files.includes("context/templates/clarice-quero-reply-procedure.md"));
    assert.deepEqual(
      files.flatMap((rel) => hitsIn(rel, readFileSync(join(root, rel), "utf8"))),
      [],
    );
    for (const [file] of ALLOWED) assert.ok(files.includes(file), `liberação órfã: ${file}`);
  });
});
