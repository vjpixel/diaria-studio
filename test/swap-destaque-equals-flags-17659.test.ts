// #17659: swap-destaque.ts ignorava `--flag=valor` (ex.: `--negative-impact=sim`).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSwapArgs } from "../scripts/swap-destaque.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = resolve(ROOT, "scripts", "swap-destaque.ts");
const runCli = (args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", SCRIPT, ...args], { encoding: "utf8", cwd: ROOT });

describe("swap-destaque.ts: --flag=valor (#17659)", () => {
  it("parseSwapArgs lê todas as flags de valor com `=`", () => {
    const args = parseSwapArgs([
      "--edition=260623",
      "--edition-dir=/x/ed",
      "--promote=radar:1",
      "--demote=d2",
      "--demote-to=use_melhor",
      "--past-editions=/x/past.md",
      "--negative-impact=sim",
      "--dry-run",
    ]);
    assert.equal(args.edition, "260623");
    assert.equal(args.editionDir, "/x/ed");
    assert.deepEqual(args.promote, { bucket: "radar", idx: 1 });
    assert.equal(args.demote, "d2");
    assert.equal(args.demoteTo, "use_melhor");
    assert.equal(args.pastEditionsPath, "/x/past.md");
    assert.equal(args.negativeImpact, true);
    assert.equal(args.dryRun, true);
  });

  it("CLI recusa valor inválido, valor vazio e --dry-run com valor", () => {
    const base = ["--edition=260623", "--promote=radar:0", "--demote=d1", "--edition-dir=/x/ed"];
    for (const [extra, message] of [
      ["--negative-impact=talvez", /--negative-impact aceita/],
      ["--demote-to=", /--demote-to foi passado sem valor/],
      ["--dry-run=1", /--dry-run recusado/],
    ] as const) {
      const r = runCli([...base, extra]);
      assert.equal(r.status, 2, extra);
      assert.match(r.stderr, message);
    }
  });

  it("CLI aceita `=` em --finalize-titulo e --restore", () => {
    const dir = mkdtempSync(join(tmpdir(), "swap-eq-17659-"));
    try {
      const fin = runCli(["--finalize-titulo", `--edition-dir=${dir}`]);
      assert.equal(fin.status, 0, fin.stderr);
      assert.match(fin.stdout, /nenhum título provisório pendente/);

      const restore = runCli(["--restore=d9", `--edition-dir=${dir}`]);
      assert.equal(restore.status, 2);
      assert.match(restore.stderr, /Uso: swap-destaque\.ts --restore/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
