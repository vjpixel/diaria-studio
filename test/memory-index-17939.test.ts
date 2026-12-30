/** #17939: regenerar não perde linha curada que só existe no MEMORY.md. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { extractManifest, findLostLines, generateMemoryMd, RECENTES_HEADING } from "../scripts/lib/memory-index.ts";
import { runRegenerate } from "../scripts/regenerate-memory-index.ts";
import { runExtract } from "../scripts/extract-memory-index.ts";

const STALE = `# Memory index

## Frutas
- [banana](banana.md) — texto antigo
- [caju](caju.md)

## Bichos
- [anta](anta.md)`;

/** Manifesto defasado (STALE) + o MEMORY.md dado; `extra` são memórias fora do manifesto. */
function setup(index: string, extra: string[], run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "idx-17939-"));
  try {
    for (const name of ["banana", "caju", "anta", ...extra]) writeFileSync(join(dir, `${name}.md`), "x\n");
    writeFileSync(join(dir, "_index.json"), JSON.stringify(extractManifest(STALE)));
    writeFileSync(join(dir, "MEMORY.md"), index);
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const read = (dir: string, f: string) => readFileSync(join(dir, f), "utf-8");
const saved = (dir: string) => generateMemoryMd(JSON.parse(read(dir, "_index.json")));
const regenerate = (dir: string, ...args: string[]) => runRegenerate(["--memory-dir", dir, ...args]);

describe("regenerate reabsorve o que foi editado no MEMORY.md", () => {
  it("linha editada à mão", () => {
    const edited = STALE.replace("texto antigo", "texto corrigido à mão");
    setup(edited, [], (dir) => {
      assert.equal(regenerate(dir), 0);
      assert.match(read(dir, "MEMORY.md"), /texto corrigido à mão/);
      assert.equal(saved(dir), edited);
    });
  });

  it("linha movida de bloco", () => {
    const moved = STALE.replace("- [caju](caju.md)\n", "") + "\n- [caju](caju.md)";
    setup(moved, [], (dir) => {
      assert.equal(regenerate(dir), 0);
      assert.deepEqual(findLostLines(moved, read(dir, "MEMORY.md")), []);
      assert.equal(saved(dir), moved);
    });
  });

  it("linha com vários links fora de Recentes, mais memória nova", () => {
    const joined = `${STALE}\n- [a](um.md) + [b](dois.md) + [c](tres.md) — juntos, ver [d](quatro.md)`;
    setup(joined, ["um", "dois", "tres", "quatro", "nova"], (dir) => {
      assert.equal(regenerate(dir), 0);
      const out = read(dir, "MEMORY.md");
      assert.deepEqual(findLostLines(joined, out), []);
      const recentes = out.split(`## ${RECENTES_HEADING}`)[1];
      assert.match(recentes, /nova\.md/);
      assert.doesNotMatch(recentes, /um\.md|quatro\.md/);
    });
  });

  it("linha depois de linha em branco dentro de Recentes não sobe de seção", () => {
    const index = `${STALE}\n\n## ${RECENTES_HEADING}\n- [um](um.md)\n\n- [dois](dois.md)`;
    setup(index, ["um", "dois", "nova"], (dir) => {
      assert.equal(regenerate(dir), 0);
      assert.deepEqual(findLostLines(index, read(dir, "MEMORY.md")), []);
    });
  });

  it("--out com prévia antiga lê a curadoria do MEMORY.md, não da prévia", () => {
    const edited = STALE.replace("texto antigo", "texto novo");
    setup(edited, [], (dir) => {
      const preview = join(dir, "previa.txt");
      writeFileSync(preview, STALE);
      const manifest = read(dir, "_index.json");
      assert.equal(regenerate(dir, "--out", preview), 0);
      assert.match(read(dir, "previa.txt"), /texto novo/);
      assert.equal(read(dir, "MEMORY.md"), edited);
      assert.equal(read(dir, "_index.json"), manifest);
    });
  });

  it("rodar de novo não muda nada", () => {
    setup(STALE.replace("antigo", "novo"), ["nova"], (dir) => {
      assert.equal(regenerate(dir), 0);
      const first = read(dir, "MEMORY.md");
      assert.equal(regenerate(dir), 0);
      assert.equal(read(dir, "MEMORY.md"), first);
    });
  });
});

describe("regenerate recusa o que não consegue preservar", () => {
  for (const [name, index, shown] of [
    ["texto solto", `${STALE}\nanotação sem link`, /anotação sem link/],
    ["texto fora da gramática", `${STALE}\n- [anta](anta.md) e também isto`, /e também isto/],
    ["comentário antes do título", `<!-- nota minha -->\n${STALE}`, /nota minha/],
  ] as const) {
    it(`${name}: sai 1, mostra a linha e não escreve`, (t) => {
      const errors = t.mock.method(console, "error", () => {});
      setup(index, [], (dir) => {
        const manifest = read(dir, "_index.json");
        assert.equal(regenerate(dir), 1);
        assert.equal(read(dir, "MEMORY.md"), index);
        assert.equal(read(dir, "_index.json"), manifest);
        assert.match(errors.mock.calls.map((c) => String(c.arguments[0])).join("\n"), shown);
      });
    });
  }
});

describe("regenerate recusa índice ilegível sem linha perdida", () => {
  it("linha em branco antes do título: sai 1 com o motivo, sem lista vazia", (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const index = `\n\n${STALE}`;
    setup(index, [], (dir) => {
      const manifest = read(dir, "_index.json");
      assert.equal(regenerate(dir), 1);
      assert.equal(read(dir, "MEMORY.md"), index);
      assert.equal(read(dir, "_index.json"), manifest);
      const out = errors.mock.calls.map((c) => String(c.arguments[0])).join("\n");
      assert.match(out, /vazio ou sem linha de título/);
      assert.match(out, /Nada foi escrito/);
      assert.doesNotMatch(out, /Seriam perdidas|essas linhas/);
    });
  });
});

describe("--dry-run mostra o diff e não escreve", () => {
  const edited = STALE.replace("texto antigo", "texto novo");
  for (const [name, run] of [
    ["regenerate", (dir: string) => regenerate(dir, "--dry-run")],
    ["extract", (dir: string) => runExtract(["--memory-dir", dir, "--dry-run"])],
  ] as const) {
    it(name, (t) => {
      const logs = t.mock.method(console, "log", () => {});
      setup(edited, [], (dir) => {
        const manifest = read(dir, "_index.json");
        assert.equal(run(dir), 0);
        assert.equal(read(dir, "MEMORY.md"), edited);
        assert.equal(read(dir, "_index.json"), manifest);
        const out = logs.mock.calls.map((c) => String(c.arguments[0])).join("\n");
        assert.match(out, /^- Frutas › - \[banana\]\(banana\.md\) — texto antigo$/m);
        assert.match(out, /^\+ Frutas › - \[banana\]\(banana\.md\) — texto novo$/m);
      });
    });
  }

  it("--dry-run=1 é recusado", (t) => {
    t.mock.method(console, "error", () => {});
    setup(edited, [], (dir) => {
      assert.equal(regenerate(dir, "--dry-run=1"), 2);
      assert.equal(read(dir, "MEMORY.md"), edited);
    });
  });
});
