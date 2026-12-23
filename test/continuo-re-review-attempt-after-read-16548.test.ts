// #16548: falha do `gh` antes da sessão não gasta tentativa de re-review, e a
// falha permanente termina (teto próprio, depois portão de merge).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addPreReviewFailure,
  consumeReReviewAttempt,
  evaluateStaleReviewHealth,
  MAX_PRE_REVIEW_FAILURES,
  reReviewBlockedReason,
} from "../scripts/lib/continuo-review-staleness.ts";
import { FAKE_GH_SKIP_WIN32, fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SH = readFileSync(join(ROOT, "hermes", "scripts", "continuo-pr-review.sh"), "utf8");
const CLI = join(ROOT, "scripts", "check-continuo-review-stale.ts");

describe("teto de falhas de leitura (#16548)", () => {
  it("falha não gasta tentativa e bloqueia só no teto", () => {
    let state = {};
    for (let i = 1; i < MAX_PRE_REVIEW_FAILURES; i++) state = addPreReviewFailure(state, 7, "abc");
    assert.equal(reReviewBlockedReason(state, 7, "abc"), null);
    state = addPreReviewFailure(state, 7, "abc");
    assert.match(reReviewBlockedReason(state, 7, "abc") ?? "", /falhas de leitura/);
    assert.equal(reReviewBlockedReason(state, 7, "outro"), null);
  });

  it("leitura que falha vira leitura-falha no detector, não merger-nao-tenta", () => {
    const probe = { pr: 7, headRefName: "x", currentHeadSha: "b".repeat(40), reviewedHeadSha: "a".repeat(40) };
    const now = "2026-12-23T20:00:00Z";
    const kinds = (failures: number, headCommittedAt: string) => {
      let state = {};
      for (let i = 0; i < failures; i++) state = addPreReviewFailure(state, 7, probe.currentHeadSha);
      return evaluateStaleReviewHealth([{ ...probe, headCommittedAt }], state, now).map((f) => f.kind);
    };
    assert.deepEqual(kinds(1, "2026-12-23T10:00:00Z"), ["leitura-falha"]);
    assert.deepEqual(kinds(MAX_PRE_REVIEW_FAILURES, "2026-12-23T19:00:00Z"), ["leitura-falha"]);
    assert.deepEqual(kinds(1, "2026-12-23T19:00:00Z"), []);
    assert.deepEqual(kinds(0, "2026-12-23T10:00:00Z"), ["merger-nao-tenta"]);
  });

  it("#16597: merger que parou depois de uma falha de leitura vira merger-nao-tenta", () => {
    const probe = { pr: 7, headRefName: "x", currentHeadSha: "b".repeat(40), reviewedHeadSha: "a".repeat(40) };
    const now = "2026-12-23T20:00:00Z";
    const kinds = (failedAt: string, failures = 1) => {
      let state = {};
      for (let i = 0; i < failures; i++) state = addPreReviewFailure(state, 7, probe.currentHeadSha, Date.parse(failedAt));
      return evaluateStaleReviewHealth([{ ...probe, headCommittedAt: "2026-12-23T08:00:00Z" }], state, now).map((f) => f.kind);
    };
    assert.deepEqual(kinds("2026-12-23T19:00:00Z"), ["leitura-falha"]);
    assert.deepEqual(kinds("2026-12-23T10:00:00Z"), ["merger-nao-tenta"]);
    assert.deepEqual(kinds("2026-12-23T10:00:00Z", MAX_PRE_REVIEW_FAILURES), ["leitura-falha"]);
    const state = addPreReviewFailure({}, 7, "abc", 1);
    assert.deepEqual(consumeReReviewAttempt(state, 7, "abc").next, { "7@abc": 1 });
  });

  it("gravar a tentativa zera as falhas de leitura do SHA", () => {
    let state = addPreReviewFailure(addPreReviewFailure({}, 7, "abc"), 7, "outro");
    state = consumeReReviewAttempt(state, 7, "abc").next;
    assert.deepEqual(state, { "7@abc": 1, "7@outro#leitura": 1 });
  });

  it("CLI: --peek não consome, --record grava e o teto encerra o re-review", { skip: FAKE_GH_SKIP_WIN32 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rereview-16548-"));
    try {
      const old = "a".repeat(40);
      const head = "b".repeat(40);
      const view = JSON.stringify({
        headRefOid: head,
        baseRefName: "master",
        comments: [{ authorAssociation: "OWNER", body: `<!-- continuo-review: run=1 at=2026-01-01T00:00:00Z verdict=reject head=${old} -->` }],
      });
      writeFileSync(join(dir, "view.json"), view);
      writeFakeGh(dir, `#!/usr/bin/env bash\ncat "${join(dir, "view.json")}"\n`);
      const env = fakeGhEnv(dir);
      const attempts = join(dir, "attempts.json");
      const run = (...args: string[]) =>
        spawnSync(process.execPath, ["--import", "tsx", CLI, "--pr", "7", "--attempts-file", attempts, ...args], {
          cwd: ROOT,
          encoding: "utf8",
          env,
        });
      for (let i = 0; i < 3; i++) assert.equal(run("--peek", "--git-cwd", dir).status, 10);
      for (let i = 0; i < MAX_PRE_REVIEW_FAILURES; i++) {
        assert.equal(run("--record", "read-failure", "--sha", head).status, 0);
      }
      assert.equal(run("--peek", "--git-cwd", dir).status, 0);
      assert.equal(JSON.parse(readFileSync(attempts, "utf8"))[`7@${head}`], undefined);
      writeFileSync(attempts, "{ilegível");
      assert.equal(run("--record", "attempt", "--sha", head).status, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("o script registra a tentativa só depois de ler a PR e montar o material", () => {
    const peek = SH.indexOf("--peek 2>/dev/null");
    const title = SH.indexOf("--jq '[.base.sha, .head.sha, .title] | @tsv'");
    const body = SH.indexOf("--jq '.body // \"\"'");
    const material = SH.indexOf('review_material "$REVIEW_CWD"');
    const attempt = SH.indexOf('record_re_review "$PR" attempt "$HEAD_SHA"');
    const session = SH.indexOf('PROMPT="Você é o review externo');
    assert.ok(peek > 0 && peek < title && title < body && body < material && material < attempt && attempt < session);
    assert.equal(SH.match(/note_pre_review_failure "\$PR"\n/g)?.length, 3, "as três saídas antes da sessão contam a falha");
  });

  it("sem como gravar a falha, a PR vai ao portão em vez de repetir", () => {
    const fn = SH.slice(SH.indexOf("note_pre_review_failure() {"), SH.indexOf("\n}\n", SH.indexOf("note_pre_review_failure() {")) + 3);
    const res = spawnSync("bash", ["-c", `set -euo pipefail
record_re_review() { return 1; }
try_merge_gate() { echo "portao:$1"; }
${fn}
RE_REVIEW_SHA=""; note_pre_review_failure 1
RE_REVIEW_SHA="abc"; note_pre_review_failure 2`], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, "portao:2\n");
  });
});
