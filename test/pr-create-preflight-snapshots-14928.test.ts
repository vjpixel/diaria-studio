/**
 * #14928 — `NODE_TEST_SNAPSHOTS=1 npx tsx --test test/orchestrator-prompt.test.ts`
 * reescreve `test/__snapshots__/orchestrator-prompt.snap.json` em silêncio e o
 * snapshot ficava fora do commit (PR #14904, CI vermelho nos shards). O
 * preflight do `gh pr create` passa a AVISAR (nunca negar) quando há arquivo
 * sujo em `test/__snapshots__/`.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { decidePrCreatePreflight, parsePorcelainPaths, SNAPSHOTS_DIR } from "../scripts/lib/pr-create-preflight.ts";
import { runPreflight as runCli } from "../scripts/check-pr-create-preflight.ts";
import { generateInvariantsMarkdown } from "../scripts/list-invariants.ts";

const SMALL = { files: 1, added: 20, removed: 3 };
const tmpRoots: string[] = [];
after(() => {
  for (const r of tmpRoots) rmSync(r, { recursive: true, force: true });
});

describe("parsePorcelainPaths (#14928)", () => {
  it("extrai o caminho, inclusive o destino de rename e o untracked", () => {
    const out = " M test/__snapshots__/orchestrator-prompt.snap.json\n?? test/__snapshots__/novo.snap.json\nR  test/__snapshots__/a.json -> test/__snapshots__/b.json\n";
    assert.deepEqual(parsePorcelainPaths(out), [
      "test/__snapshots__/orchestrator-prompt.snap.json",
      "test/__snapshots__/novo.snap.json",
      "test/__snapshots__/b.json",
    ]);
  });
  it("saída vazia: nenhum caminho", () => {
    assert.deepEqual(parsePorcelainPaths(""), []);
    assert.deepEqual(parsePorcelainPaths("\n"), []);
  });
});

describe("decidePrCreatePreflight: snapshot sujo (#14928)", () => {
  it("snapshot sujo vira aviso com o caminho, nunca recusa", () => {
    const r = decidePrCreatePreflight({
      invariants: { status: "ok" },
      stats: SMALL,
      body: "x",
      dirtySnapshots: [`${SNAPSHOTS_DIR}/orchestrator-prompt.snap.json`],
    });
    assert.deepEqual(r.deny, []);
    assert.equal(r.warn.length, 1);
    assert.match(r.warn[0], /#14928/);
    assert.match(r.warn[0], /orchestrator-prompt\.snap\.json/);
  });
  it("sem snapshot sujo (ou não lido): sem aviso", () => {
    for (const dirtySnapshots of [[], null, undefined]) {
      const r = decidePrCreatePreflight({ invariants: { status: "ok" }, stats: SMALL, body: "x", dirtySnapshots });
      assert.deepEqual(r.warn, []);
      assert.deepEqual(r.deny, []);
    }
  });
});

describe("CLI check-pr-create-preflight: snapshot fora do commit (#14928)", () => {
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
  };
  const io = { readStdin: () => "", bodyUnknownFromEnv: () => undefined };
  const repo = () => {
    const root = mkdtempSync(join(tmpdir(), "preflight-14928-"));
    tmpRoots.push(root);
    git(root, "init", "-q");
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", "editorial-invariants.md"), generateInvariantsMarkdown());
    mkdirSync(join(root, SNAPSHOTS_DIR), { recursive: true });
    writeFileSync(join(root, SNAPSHOTS_DIR, "orchestrator-prompt.snap.json"), "{}\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    git(root, "tag", "base");
    return root;
  };

  it("snapshot reescrito e não commitado (o cenário da PR #14904): aviso, code 0", async () => {
    const root = repo();
    writeFileSync(join(root, SNAPSHOTS_DIR, "orchestrator-prompt.snap.json"), '{"novo":1}\n');
    const { code, result } = await runCli(["--base", "base", "--body-stdin"], root, io);
    assert.equal(code, 0, result.deny.join());
    assert.match(result.warn.join(), /orchestrator-prompt\.snap\.json/);
  });

  it("snapshot commitado: sem aviso de snapshot", async () => {
    const root = repo();
    writeFileSync(join(root, SNAPSHOTS_DIR, "orchestrator-prompt.snap.json"), '{"novo":1}\n');
    git(root, "commit", "-q", "-am", "snap");
    const { code, result } = await runCli(["--base", "base", "--body-stdin"], root, io);
    assert.equal(code, 0);
    assert.doesNotMatch(result.warn.join(), /#14928/);
  });
});
