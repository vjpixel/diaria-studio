/**
 * test/check-merge-grant-pr-17348.test.ts (#17348) — `check-merge-grant --pr N`
 * não responde `granted: true` com a concessão de outra PR. Registro em
 * diretório temporário.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { grantMergeWindow, registerSession } from "../scripts/lib/session-registry.ts";

const CLI = fileURLToPath(new URL("../scripts/lib/session-registry.ts", import.meta.url));
const TSX_LOADER = pathToFileURL(fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url))).href;

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function registry(grant: { pr?: number; repo?: string }) {
  const root = mkdtempSync(join(tmpdir(), "check-grant-17348-"));
  roots.push(root);
  mkdirSync(join(root, "data", "sessions"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "diaria-studio" }));
  registerSession(root, "overnight", "coord");
  assert.equal(grantMergeWindow(root, "overnight", "coord", "peer", grant).reason, "granted");
  return (...args: string[]) => {
    const r = spawnSync(
      process.execPath,
      ["--import", TSX_LOADER, CLI, "check-merge-grant", "--session-id", "peer", ...args],
      { cwd: root, encoding: "utf8", timeout: 60_000, env: { ...process.env, DIARIA_INJECTED_SESSION_ID: "" } },
    );
    return { status: r.status, stderr: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout) : null };
  };
}

describe("check-merge-grant --pr (#17348)", () => {
  let check: ReturnType<typeof registry>;
  before(() => {
    check = registry({ pr: 17318 });
  });

  it("outra PR: granted false, dizendo qual PR a concessão cobre", () => {
    const r = check("--pr", "17329");
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.json.granted, false);
    assert.equal(r.json.grant, null);
    assert.equal(r.json.covers_pr, 17318);
    assert.match(r.stderr, /cobre a PR #17318.*não a PR #17329/);
  });

  it("mesma PR: granted true", () => {
    const r = check("--pr", "17318");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.granted, true);
    assert.equal(r.json.grant.pr, 17318);
  });

  it("sem --pr, nada muda", () => {
    const r = check();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.granted, true);
    assert.equal("covers_pr" in r.json, false);
  });

  it("mesma PR em outro repo não é a mesma PR", () => {
    const r = check("--pr", "17318", "--repo", "vjpixel/diaria-design");
    assert.equal(r.status, 1);
    assert.equal(r.json.granted, false);
    assert.equal(r.json.covers_repo, "vjpixel/diaria-studio");
  });

  it("concessão sem pr é genérica, como no guard e no grant-merge", () => {
    const r = registry({})("--pr", "17329");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.granted, true);
  });

  it("--pr inválido ou sem valor não vira aprovação", () => {
    for (const args of [["--pr"], ["--pr="], ["--pr", "abc"], ["--pr", "0"], ["--pr", "17318x"]]) {
      const r = check(...args);
      assert.equal(r.status, 1, args.join(" "));
      assert.equal(r.json, null, args.join(" "));
      assert.match(r.stderr, /--pr inválido/);
    }
  });
});
