import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AGY_CREDENTIAL_FILES, AGY_FAKE_SSH_CONNECTION, createIsolatedHome } from "../scripts/lib/antigravity-env.js";

function envFor(t: { after(fn: () => void): void }, opts: { token: boolean; platform: string; ssh?: string }) {
  const base = mkdtempSync(join(tmpdir(), "t17753-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const realHome = join(base, "home");
  mkdirSync(realHome);
  if (opts.token) {
    const file = join(realHome, AGY_CREDENTIAL_FILES[1]);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "x");
  }
  const { env, cleanup } = createIsolatedHome(
    { HOME: realHome, ...(opts.ssh ? { SSH_CONNECTION: opts.ssh } : {}) },
    { tmpDir: base, platform: opts.platform },
  );
  t.after(() => void cleanup());
  return env;
}

describe("#17753: login do agy sem SSH_CONNECTION", () => {
  it("Linux com token em arquivo define a variável", (t) => {
    assert.equal(envFor(t, { token: true, platform: "linux" }).SSH_CONNECTION, AGY_FAKE_SSH_CONNECTION);
  });
  it("mantém a sessão SSH verdadeira", (t) => {
    assert.equal(envFor(t, { token: true, platform: "linux", ssh: "a 1 b 2" }).SSH_CONNECTION, "a 1 b 2");
  });
  it("sem token em arquivo, o cofre do sistema segue valendo", (t) => {
    assert.equal(envFor(t, { token: false, platform: "linux" }).SSH_CONNECTION, undefined);
  });
  it("fora do Linux não mexe", (t) => {
    assert.equal(envFor(t, { token: true, platform: "win32" }).SSH_CONNECTION, undefined);
  });
});
