/** #17445 — o sync de data/ troca o registro por uma versão antiga; a claim solta continua solta. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claimIssue,
  claimIssueCheckAndSet,
  claimIssuesCheckAndSet,
  isIssueClaimedByActiveSession,
  listActiveSessions,
  registerSession,
  unclaimIssue,
} from "../scripts/lib/session-registry.ts";
import { sessionFilePath, sessionsDir } from "../scripts/lib/sessions/store.ts";

const SID = "sess-17445";
const TAG = "m";
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

function setup(issues: (number | { repo: string; number: number })[]) {
  const root = mkdtempSync(join(tmpdir(), "claim-release-"));
  registerSession(root, "develop", SID, { tag: TAG, startedAt: iso(-60_000) });
  for (const issue of issues) claimIssue(root, "develop", SID, issue, TAG, iso(-50_000));
  const path = sessionFilePath(root, "develop", TAG, SID);
  return { root, path, stale: readFileSync(path, "utf8") };
}

const claimsOf = (root: string) => listActiveSessions(root)[0]!.claimed_issues ?? [];

describe("claim solta não volta depois do sync (#17445)", () => {
  it("arquivo real trocado pela versão anterior ao unclaim", () => {
    const { root, path, stale } = setup([16653, 16654]);
    try {
      unclaimIssue(root, "develop", SID, 16653, TAG);
      writeFileSync(path, stale);
      assert.deepEqual(claimsOf(root), [16654]);
      assert.equal(isIssueClaimedByActiveSession(root, 16653, "outra-sessao"), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cópia de conflito antiga ao lado do real", () => {
    const { root, path, stale } = setup([16653]);
    try {
      unclaimIssue(root, "develop", SID, 16653, TAG);
      writeFileSync(path.replace(/\.json$/, `-${TAG}-safeBackup-0001.json`), stale);
      assert.deepEqual(claimsOf(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reivindicar de novo depois de solta volta a valer", () => {
    const { root, path, stale } = setup([16653]);
    try {
      unclaimIssue(root, "develop", SID, 16653, TAG);
      writeFileSync(path, stale);
      claimIssue(root, "develop", SID, 16653, TAG);
      assert.deepEqual(claimsOf(root), [16653]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("claim de issue de outro repo também fica solta", () => {
    const ref = { repo: "vjpixel/diaria-design", number: 7 };
    const { root, path, stale } = setup([ref]);
    try {
      unclaimIssue(root, "develop", SID, ref, TAG);
      writeFileSync(path, stale);
      assert.deepEqual(listActiveSessions(root)[0]!.claimed_foreign_issues ?? [], []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("falha ao gravar o marcador não lança: a liberação segue reportada", () => {
    const { root } = setup([16653]);
    try {
      // arquivo no lugar do diretório: o mkdir do marcador falha
      writeFileSync(join(sessionsDir(root), ".claim-releases"), "x");
      assert.equal(unclaimIssue(root, "develop", SID, 16653, TAG).reason, "unclaimed");
      assert.deepEqual(claimsOf(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("claim antiga solta agora não tem o marcador podado na mesma chamada", () => {
    const root = mkdtempSync(join(tmpdir(), "claim-release-"));
    try {
      const old = iso(-40 * 24 * 60 * 60_000);
      registerSession(root, "develop", SID, { tag: TAG, startedAt: old });
      claimIssue(root, "develop", SID, 16653, TAG, old);
      unclaimIssue(root, "develop", SID, 16653, TAG);
      assert.equal(readdirSync(join(sessionsDir(root), ".claim-releases")).length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("re-claim com o relógio 1 s antes do marcador sai claimed", () => {
    for (const batch of [false, true]) {
      const { root, stale } = setup([16653]);
      try {
        unclaimIssue(root, "develop", SID, 16653, TAG);
        const marked = Date.parse(JSON.parse(stale).claimed_issues_at["16653"]);
        const past = new Date(marked - 1000).toISOString();
        const reason = batch
          ? claimIssuesCheckAndSet(root, "develop", SID, [16653], TAG, past).entries[0]!.reason
          : claimIssueCheckAndSet(root, "develop", SID, 16653, TAG, past).reason;
        assert.equal(reason, "claimed");
        assert.deepEqual(claimsOf(root), [16653]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("o marcador usa o carimbo mais novo entre o real e a cópia", () => {
    const { root, path, stale } = setup([16653]);
    try {
      const newer = JSON.parse(stale);
      newer.claimed_issues_at["16653"] = iso(-10_000);
      writeFileSync(path.replace(/\.json$/, `-${TAG}-safeBackup-0001.json`), JSON.stringify(newer));
      unclaimIssue(root, "develop", SID, 16653, TAG);
      writeFileSync(path, JSON.stringify(newer));
      assert.deepEqual(claimsOf(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("o marcador leva o carimbo da claim, não a hora da liberação", () => {
    const { root, stale } = setup([16653]);
    try {
      unclaimIssue(root, "develop", SID, 16653, TAG);
      const ms = Date.parse(JSON.parse(stale).claimed_issues_at["16653"]);
      assert.deepEqual(readdirSync(join(sessionsDir(root), ".claim-releases")), [`${SID}__16653__${ms}.json`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("claim sem carimbo, solta, não volta", () => {
    const { root, path, stale } = setup([16653]);
    try {
      const legacy = JSON.parse(stale);
      delete legacy.claimed_issues_at;
      writeFileSync(path, JSON.stringify(legacy));
      unclaimIssue(root, "develop", SID, 16653, TAG);
      writeFileSync(path, JSON.stringify(legacy));
      assert.deepEqual(claimsOf(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
