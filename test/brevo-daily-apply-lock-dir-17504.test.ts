/**
 * test/brevo-daily-apply-lock-dir-17504.test.ts (#17504) — importar o módulo
 * não cria a pasta de locks; o primeiro lock cria. Processo filho com HOME
 * sintético, porque o caminho sai do `homedir()` no import.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tempDir } from "./_helpers/temp-dir.ts";

const ROOT = resolve(import.meta.dirname, "..");

describe("#17504 — pasta de locks só no primeiro uso", () => {
  it("import não cria; withDailyApplyLock cria e trava", () => {
    const home = tempDir("locks-17504-");
    const url = pathToFileURL(join(ROOT, "scripts", "lib", "brevo-diaria-daily-apply.ts")).href;
    const code = `
      const { existsSync } = await import("node:fs");
      const { dirname } = await import("node:path");
      const m = await import(${JSON.stringify(url)});
      const dir = dirname(m.DAILY_APPLY_LOCK_PATH);
      const antes = existsSync(dir);
      const valor = m.withDailyApplyLock(() => 7, 1000);
      console.log(JSON.stringify({ dir, antes, depois: existsSync(dir), valor }));
    `;
    const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
      cwd: ROOT,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1) as string), {
      dir: join(home, ".cache", "diaria", "locks"),
      antes: false,
      depois: true,
      valor: 7,
    });
  });
});
