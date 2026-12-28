/**
 * #17442 — `--lockfile-only` do check de integridade: o que o health-check de
 * 15 min do `300` roda para avisar de dependência defasada nas tarefas agendadas.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");

function run(installed: string | null) {
  const dir = mkdtempSync(join(tmpdir(), "dep-17442-"));
  try {
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "package.json"), "{}");
    const lock = (version: string) => JSON.stringify({ packages: { "node_modules/unbash": { version } } });
    writeFileSync(join(dir, "package-lock.json"), lock("2.0.0"));
    if (installed) writeFileSync(join(dir, "node_modules", ".package-lock.json"), lock(installed));
    return spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/check-node-modules-integrity.ts", "--lockfile-only", "--root", dir],
      { cwd: ROOT, encoding: "utf8", timeout: 60_000 },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#17442: check-node-modules-integrity --lockfile-only", () => {
  it("versão igual → exit 0", () => {
    assert.equal(run("2.0.0").status, 0);
  });

  it("versão diferente → exit 3, nomeando o pacote", () => {
    const r = run("1.0.0");
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /unbash/);
  });

  it("sem .package-lock.json instalado → exit 3", () => {
    assert.equal(run(null).status, 3);
  });
});
