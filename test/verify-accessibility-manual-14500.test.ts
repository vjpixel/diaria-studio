import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkUrlsAccessible } from "../scripts/check-stage2-invariants.ts";

it("#14500: CLI records manual evidence and unblocks Stage 1 anti_bot without fetching", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manual-link-"));
  const cache = join(dir, "cache.json");
  const url = "https://theguardian.com/example-manual-check";
  const run = (...args: string[]) => spawnSync(process.execPath,
    ["--import", "tsx", resolve("scripts/verify-accessibility.ts"), ...args, "--cache", cache],
    { encoding: "utf8" });
  try {
    mkdirSync(join(dir, "_internal"));
    writeFileSync(join(dir, "02-reviewed.md"), `[Artigo](${url})`);
    writeFileSync(join(dir, "_internal/link-verify-all.json"), JSON.stringify([{ url, verdict: "anti_bot" }]));
    writeFileSync(cache, JSON.stringify({ version: 1, entries: { "https://example.com/keep": { verdict: "blocked", verified_at: new Date().toISOString() } } }));
    assert.equal((await checkUrlsAccessible(dir, cache)).ok, false);
    const before = readFileSync(cache, "utf8");
    for (const args of [["--manual-ok", url], ["--manual-ok", url, "--note", "  "], ["--manual-ok", "file:///tmp/a", "--note", "checked"]]) {
      assert.equal(run(...args).status, 1);
      assert.equal(readFileSync(cache, "utf8"), before);
    }
    const start = Date.now();
    const result = run("--manual-ok", url, "--note", "Artigo completo aberto no navegador, sem paywall");
    assert.equal(result.status, 0, result.stderr);
    const { entries } = JSON.parse(readFileSync(cache, "utf8"));
    assert.equal(entries[url].verdict, "accessible");
    assert.match(entries[url].note, /^manual: Artigo completo/);
    assert.ok(Date.parse(entries[url].verified_at) >= start);
    assert.equal(entries["https://example.com/keep"].verdict, "blocked");
    assert.equal((await checkUrlsAccessible(dir, cache)).ok, true);
    const failed = spawnSync(process.execPath, ["--import", "tsx", resolve("scripts/verify-accessibility.ts"), "--manual-ok", url, "--note", "checked", "--cache", dir], { encoding: "utf8" });
    assert.equal(failed.status, 1, "write failure must not report success");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
