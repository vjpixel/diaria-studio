import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIsolatedHome } from "../scripts/lib/antigravity-env.js";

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
