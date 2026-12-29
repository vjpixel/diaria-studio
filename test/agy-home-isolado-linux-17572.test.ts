import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIsolatedHome, sanitizedEnv } from "../scripts/lib/antigravity-env.js";

test("SSH_CONNECTION chega ao agy, sem abrir a lista para credenciais", () => {
  const out = sanitizedEnv({ SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22", KIT_API_KEY: "x" });
  assert.deepEqual(Object.keys(out), ["SSH_CONNECTION"]);
});

test("HOME isolado leva o token unificado e a sessão dele (sem os dois o agy pede login)", () => {
  const real = mkdtempSync(join(tmpdir(), "agy-real-"));
  const rel = ".gemini/antigravity-cli";
  mkdirSync(join(real, rel), { recursive: true });
  const files = ["antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session"];
  for (const f of files) writeFileSync(join(real, rel, f), "x");
  const isolated = createIsolatedHome({ HOME: real });
  try {
    for (const f of files) assert.ok(existsSync(join(isolated.home, rel, f)), f);
  } finally {
    isolated.cleanup();
  }
});
