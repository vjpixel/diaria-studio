/**
 * #15379 — o review 1.5b deixou `scripts/lib/.tmp-old-archive-15376.ts`
 * untracked no checkout principal. Trava a conferência mecânica (foto do
 * `git status` antes do dispatch, comparação depois) e a regra de prosa que
 * manda o revisor escrever temporário só no scratchpad.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  findNewLitter,
  parsePorcelainZ,
  parseSnapshot,
} from "../scripts/lib/review-checkout-litter.ts";
import { main } from "../scripts/check-review-checkout-litter.ts";

const ROOT = resolve(import.meta.dirname, "..");

describe("parsePorcelainZ", () => {
  it("lê untracked, modificado e rename (descartando a origem)", () => {
    const raw = "?? scripts/lib/.tmp-old-archive-15376.ts\0 M context/a.md\0R  novo.ts\0velho.ts\0";
    assert.deepEqual(parsePorcelainZ(raw), [
      { status: "??", path: "scripts/lib/.tmp-old-archive-15376.ts" },
      { status: " M", path: "context/a.md" },
      { status: "R ", path: "novo.ts" },
    ]);
  });

  it("saída vazia vira lista vazia", () => {
    assert.deepEqual(parsePorcelainZ(""), []);
  });
});

describe("findNewLitter", () => {
  it("só o que apareceu ou mudou de status depois da foto", () => {
    const before = [
      { status: "??", path: "alheio.txt" },
      { status: " M", path: "context/a.md" },
    ];
    const after = [
      { status: "??", path: "alheio.txt" },
      { status: "MM", path: "context/a.md" },
      { status: "??", path: "scripts/lib/.tmp-old-archive-15376.ts" },
    ];
    assert.deepEqual(findNewLitter(before, after), [
      { status: "MM", path: "context/a.md" },
      { status: "??", path: "scripts/lib/.tmp-old-archive-15376.ts" },
    ]);
  });

  it("sem mudança, nada", () => {
    const s = [{ status: "??", path: "x" }];
    assert.deepEqual(findNewLitter(s, s), []);
  });
});

describe("parseSnapshot", () => {
  it("recusa foto malformada", () => {
    assert.throws(() => parseSnapshot("{}"), /repo/);
    assert.throws(() => parseSnapshot('{"repo":"/r","entries":[{"path":1}]}'), /path/);
  });
});

describe("CLI snapshot/check num repo real (cenário do incidente)", () => {
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };

  it("arquivo temporário criado entre a foto e a conferência sai exit 1; sem ele, exit 0", () => {
    const repo = mkdtempSync(join(tmpdir(), "litter-15379-"));
    git(repo, "init", "-q");
    writeFileSync(join(repo, "alheio.txt"), "sujeira anterior ao review\n");
    const snap = join(repo, "..", `snap-15379-${process.pid}.json`);

    assert.equal(main(["snapshot", "--out", snap, "--repo", repo]), 0);
    assert.equal(main(["check", "--snapshot", snap]), 0, "nada mudou: limpo");

    mkdirSync(join(repo, "scripts", "lib"), { recursive: true });
    writeFileSync(join(repo, "scripts", "lib", ".tmp-old-archive-15376.ts"), "// cópia antiga\n");
    assert.equal(main(["check", "--snapshot", snap]), 1, "temporário do revisor detectado");
    assert.ok(readFileSync(join(repo, "scripts", "lib", ".tmp-old-archive-15376.ts"), "utf8"), "check não apaga nada");
  });

  it("erro de uso ou foto ausente sai exit 2, nunca 0", () => {
    assert.equal(main([]), 2);
    assert.equal(main(["check", "--snapshot", join(tmpdir(), "nao-existe-15379.json")]), 2);
  });
});

describe("regra de prosa (#15379)", () => {
  it("as regras do coordenador mandam o temporário do revisor pro scratchpad e armam a conferência", () => {
    const coord = readFileSync(join(ROOT, "context/overnight-coordinator-rules.md"), "utf8");
    const item = coord.slice(coord.indexOf("\n## 39. "));
    assert.match(item, /scratchpad/);
    assert.match(item, /check-review-checkout-litter\.ts snapshot/);
    assert.match(item, /check-review-checkout-litter\.ts check/);
  });

  it("as regras do subagente proíbem temporário dentro da árvore", () => {
    const sub = readFileSync(join(ROOT, "context/overnight-dispatch-rules.md"), "utf8");
    const item = sub.slice(sub.indexOf("\n## 39. "));
    assert.match(item, /git show/);
    assert.match(item, /scratchpad/);
  });
});
