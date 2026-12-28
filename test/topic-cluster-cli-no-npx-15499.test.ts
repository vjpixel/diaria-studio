// #15499: o teste `#4654 achado #2` (test/topic-cluster.test.ts) rodava
// `npx tsx` com cwd num tmpdir (teste removido junto com os embeddings, #16604). Fora da árvore do projeto o npx não acha o tsx
// local e tenta instalar do registry; na CI (run 49033118399) isso saiu
// `npm error notarget No matching version found for tsx@4.23.16` em ~0,5 s,
// num PR só de docs. Os testes de CLI do topic-cluster agora chamam o tsx do
// repo (process.execPath + node_modules/tsx/dist/cli.mjs). Este guard trava a
// volta do `npx` nesse arquivo.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const SRC = readFileSync(resolve(import.meta.dirname, "topic-cluster.test.ts"), "utf8");

describe("topic-cluster CLI tests não dependem do npx (#15499)", () => {
  it("nenhum spawn de `npx` no arquivo", () => {
    assert.doesNotMatch(SRC, /spawnSync\(\s*["'`]npx["'`]/);
  });

  it("todo spawn do CLI usa o tsx do repo via process.execPath", () => {
    const spawns = SRC.match(/spawnSync\(\s*[^,\s]+/g) ?? [];
    assert.ok(spawns.length >= 1, `esperava o teste de CLI, achou ${spawns.length}`);
    for (const s of spawns) assert.match(s, /process\.execPath$/, `spawn fora do padrão: ${s}`);
    assert.match(SRC, /node_modules\/tsx\/dist\/cli\.mjs/);
  });
});
