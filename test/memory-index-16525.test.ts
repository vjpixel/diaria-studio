/** #16525: link morto, seção sem linha em branco e bloco "Recentes" único. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildMemoryMd, extractManifest, generateMemoryMd, RECENTES_HEADING } from "../scripts/lib/memory-index.ts";
import { runRegenerate } from "../scripts/regenerate-memory-index.ts";

const line = (f: string) => `- [${f}](${f}.md)`;

describe("seção sem linha em branco antes (#16525)", () => {
  it("abre bloco novo, também colada no título", () => {
    const m = extractManifest(`# Memory index\n## Um\n${line("a")}\n## Dois\n${line("b")}\n`);
    assert.equal(m.title, "# Memory index");
    assert.deepEqual(m.blocks.map((b) => b.heading), ["Um", "Dois"]);
  });

  it("`## ` dentro de comentário HTML não abre bloco", () => {
    const raw = `# Memory index\n\n<!--\n## nota\n-->\n${line("a")}`;
    assert.equal(extractManifest(raw).blocks.length, 1);
    assert.equal(generateMemoryMd(extractManifest(raw)), raw);
  });

  it("erro de formato continua apontando a linha certa", () => {
    assert.throws(() => extractManifest(`# Memory index\n\n${line("a")}\n## Um\nlixo\n`), /linha 5:/);
  });
});

describe("um único bloco de recentes (#16525)", () => {
  const count = (s: string) => s.split(`## ${RECENTES_HEADING}`).length - 1;
  const file = (f: string) => ({ filename: `${f}.md`, frontmatter: {} });

  it("junta o bloco que voltou pro manifesto com os arquivos novos", () => {
    const manifest = extractManifest(`# Memory index\n\n## ${RECENTES_HEADING}\n${line("a")}\n\n## Um\n${line("b")}`);
    const out = buildMemoryMd(manifest, [file("a"), file("b"), file("c")]);
    assert.equal(count(out), 1);
    assert.ok(out.indexOf("## Um") < out.indexOf(RECENTES_HEADING));
    assert.match(out, /a\.md[\s\S]*c\.md/);
  });

  it("dois blocos já no manifesto viram um, sem linha repetida", () => {
    const block = `## ${RECENTES_HEADING}\n${line("a")}`;
    const out = buildMemoryMd(extractManifest(`# Memory index\n\n${block}\n\n${block}`), [file("a")]);
    assert.equal(count(out), 1);
    assert.equal(out.split("(a.md)").length, 2);
  });
});

describe("regenerate recusa link morto (#16525)", () => {
  it("não escreve nada; --allow-dead-links escreve", () => {
    const dir = mkdtempSync(join(tmpdir(), "idx-16525-"));
    try {
      writeFileSync(join(dir, "a.md"), "x\n");
      const manifest = extractManifest(`# Memory index\n\n${line("a")}\n${line("sumiu")}`);
      writeFileSync(join(dir, "_index.json"), JSON.stringify(manifest));
      assert.equal(runRegenerate(["--memory-dir", dir]), 2);
      assert.ok(!existsSync(join(dir, "MEMORY.md")));
      assert.equal(runRegenerate(["--memory-dir", dir, "--allow-dead-links"]), 0);
      assert.ok(existsSync(join(dir, "MEMORY.md")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
