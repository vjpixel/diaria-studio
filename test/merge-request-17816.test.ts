/**
 * #17816 — pedido de merge gravado no registro, sem SendMessage. Só repo temporário.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  checkMergeRequests,
  createMergeRequest,
  decideMergeRequests,
  listMergeRequests,
  MERGE_REQUEST_TTL_MS,
} from "../scripts/lib/sessions/merge-request.ts";
import { listActiveSessions } from "../scripts/lib/session-registry.ts";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const NOW = "2026-12-29T12:00:00.000Z";

let repo: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "merge-req-"));
  mkdirSync(join(repo, "data", "sessions"), { recursive: true });
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

const ask = () => createMergeRequest(repo, { pr: 10, sha: SHA, sessionId: "s1", now: NOW });

describe("#17816 — pedido de merge", () => {
  it("grava o pedido pendente e não cria sessão nem concessão", () => {
    assert.equal(ask().status, "pending");
    assert.equal(listMergeRequests(repo, Date.parse(NOW))[0].sha, SHA);
    assert.deepEqual(listActiveSessions(repo), []);
  });

  it("recusa SHA curto e PR inválida", () => {
    assert.throws(() => createMergeRequest(repo, { pr: 10, sha: "abc1234", sessionId: "s1" }), /40 hex/);
    assert.throws(() => createMergeRequest(repo, { pr: Number("x"), sha: SHA, sessionId: "s1" }), /--pr/);
  });

  it("SHA diferente do HEAD atual invalida o pedido", () => {
    ask();
    const [r] = checkMergeRequests(repo, () => ({ sha: OTHER, state: "OPEN" }), NOW);
    assert.equal(r.status, "invalid");
    assert.match(r.reason ?? "", /HEAD mudou/);
    assert.equal(listMergeRequests(repo, Date.parse(NOW))[0].status, "invalid");
  });

  it("HEAD igual segue pendente; consulta que falha não invalida e avisa", () => {
    ask();
    assert.equal(checkMergeRequests(repo, () => ({ sha: SHA, state: "OPEN" }), NOW)[0].headChecked, true);
    const [r] = checkMergeRequests(repo, () => null, NOW);
    assert.equal(r.status, "pending");
    assert.equal(r.headChecked, false);
  });

  it("recusa grava o motivo; decisão não alcança outra sessão nem outro repo", () => {
    ask();
    const base = { pr: 10, status: "refused" as const, reason: "CI vermelho", decidedBy: "c", now: NOW };
    assert.equal(decideMergeRequests(repo, { ...base, requestedBy: "outra" }).length, 0);
    assert.equal(decideMergeRequests(repo, { ...base, repo: "vjpixel/diaria-design" }).length, 0);
    assert.equal(decideMergeRequests(repo, base)[0].reason, "CI vermelho");
    assert.equal(decideMergeRequests(repo, base).length, 0);
  });

  it("pedido vencido sai da lista", () => {
    ask();
    assert.deepEqual(listMergeRequests(repo, Date.parse(NOW) + MERGE_REQUEST_TTL_MS + 1), []);
  });
});
