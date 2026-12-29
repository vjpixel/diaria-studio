/**
 * #14998: a §9 do `watch-continuo-health.sh` contava a idade da PR desde a
 * abertura mesmo quando ela passou a maior parte retida para o editor, e dizia
 * "só esperando merger" de PR com thread de review aberta (o ruleset bloqueia).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";
import { realNowMs } from "./_helpers/real-clock.ts";

const SKIP_WIN32 = process.platform === "win32" && "#11243: bash/jq do 300; no Git Bash do Windows não roda";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const watch = readFileSync(join(ROOT, "hermes", "scripts", "watch-continuo-health.sh"), "utf8");

function between(start: string, end: string): string {
  const i = watch.indexOf(start);
  const j = watch.indexOf(end, i);
  assert.ok(i >= 0 && j > i, `trecho não encontrado: ${start}`);
  return watch.slice(i, j);
}

function runBash(script: string, gh: string): string {
  const dir = mkdtempSync(join(tmpdir(), "watch-14998-"));
  try {
    writeFakeGh(dir, `#!/usr/bin/env bash\n${gh}\n`);
    const path = join(dir, "driver.sh");
    writeFileSync(path, script);
    const res = spawnSync("bash", [path], { encoding: "utf8", env: fakeGhEnv(dir) });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A idade é calculada pelo python do script, no relógio real. */
const hoursAgo = (h: number) => new Date(realNowMs() - h * 3600_000).toISOString().replace(/\.\d{3}Z$/, "Z");

describe("#14998 — idade desde a liberação da retenção", { skip: SKIP_WIN32 }, () => {
  function age(gh: string): number {
    const enrich = between('if [ -n "$QUEUE_JSON" ]; then\n  while IFS= read -r RN', 'if [ "$QUEUE_GH_RC" -ne 0 ]');
    const py = watch.match(/QUEUE_SUMMARY=\$\(printf '%s' "\$QUEUE_JSON" \| python3 -c "\n([\s\S]*?)" 2>\/dev\/null/)![1].replace(/\\"/g, '"');
    const queue = JSON.stringify([{ number: 14892, headRefName: "overnight/x", createdAt: hoursAgo(38) }]);
    const json = runBash(`set -u\nQUEUE_JSON='${queue}'\n${enrich}\nprintf '%s' "$QUEUE_JSON"\n`, gh);
    const res = spawnSync("python3", ["-c", py], { input: json, encoding: "utf8" });
    return Number(res.stdout.split("\t")[1]);
  }

  it("liberada há 6h conta 6h (a última liberação vale)", () => {
    const h = age(`printf '%s\\n' ${hoursAgo(20)} ${hoursAgo(6)}`);
    assert.ok(h > 5.8 && h < 6.2, String(h));
  });

  it("sem retenção ou timeline ilegível conta desde a abertura", () => {
    assert.ok(age("exit 0") > 37);
    assert.ok(age("echo erro; exit 1") > 37);
  });
});

describe("#14998 — threads abertas aparecem no relatório", { skip: SKIP_WIN32 }, () => {
  const run = (gh: string) =>
    runBash(`${between("pr_unresolved_threads() {", "\n}\n")}\n}\npr_unresolved_threads 14892\n`, gh);

  it("anota a contagem", () => {
    assert.match(run("echo 3"), /3 thread\(s\) de review sem resolver/);
  });

  it("0 threads ou gh falhando não acrescenta nada", () => {
    assert.equal(run("echo 0"), "");
    assert.equal(run("echo boom; exit 1"), "");
  });

  it("a linha do CI da §9 inclui a anotação", () => {
    assert.match(watch, /\$\(pr_first_failed_check "\$QN"\)\$\(pr_unresolved_threads "\$QN"\)/);
  });
});
