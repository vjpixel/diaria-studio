/**
 * test/pr-queue-16838.test.ts (#16838)
 *
 * A fila de PRs passava do teto de 10 porque o `gh pr create` não consultava
 * nada, e PR do contínuo rejeitada ou vermelha ficava além de 4 h.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeOpenPrSlots, decideOpenPrCapGate, type OpenPrCapResult } from "../scripts/lib/open-pr-cap.ts";
import { checkOpenPrCapGate, type OpenPrCapDeps } from "../scripts/check-pr-create-preflight.ts";
import { decidePrCreatePreflight } from "../scripts/lib/pr-create-preflight.ts";
import {
  decideStuckPrAction,
  hasVerdictForHead,
  STUCK_DEADLINE_HOURS,
  type StuckPrInput,
} from "../scripts/lib/continuo-stuck-pr.ts";
import { concurrency, measurePrQueue, trainUnits, type QueuePr } from "../scripts/lib/pr-queue-metrics.ts";
import { listWindowPrs } from "../scripts/measure-pr-queue.ts";

const full: OpenPrCapResult = { verified: true, truncated: false, open: 10, cap: 10, slots: 0, counted: [] };

describe("teto de PRs abertas no gh pr create", () => {
  const deps = (over: Partial<OpenPrCapDeps> = {}): OpenPrCapDeps => ({
    measure: () => full,
    branch: () => "develop/fix-100",
    issueLabels: () => ["P2"],
    ...over,
  });

  it("sem vaga recusa; issue P0 passa; medição ou label ilegível não fica em silêncio", () => {
    assert.equal(checkOpenPrCapGate("Refs #100", deps()).deny.length, 1);
    assert.deepEqual(checkOpenPrCapGate("Closes #100", deps({ issueLabels: () => ["P0"] })).deny, []);
    const unread = checkOpenPrCapGate(
      "Closes #100",
      deps({
        issueLabels: () => {
          throw new Error("rede");
        },
      }),
    );
    assert.equal(unread.deny.length, 1);
    assert.match(unread.warn[0], /P0 não foi conferida/);
    const unverified: OpenPrCapResult = { verified: false, open: null, cap: 10, slots: 10, counted: null, reason: "gh caiu" };
    assert.deepEqual(decideOpenPrCapGate(unverified, []).deny, []);
    assert.equal(decideOpenPrCapGate(unverified, []).warn.length, 1);
    assert.deepEqual(decideOpenPrCapGate({ ...full, open: 9, slots: 1 }, []), { deny: [], warn: [] });
  });

  it("a recusa do teto não é rebaixada pelo --head de outra branch", () => {
    const r = decidePrCreatePreflight({
      invariants: { status: "ok" },
      stats: null,
      body: "x",
      warnOnlyReason: "--head outra",
      openPrCap: { deny: ["[#16838] cheio"], warn: [] },
    });
    assert.deepEqual(r.deny, ["[#16838] cheio"]);
  });

  it("retida para o editor e bot não ocupam vaga", () => {
    const slots = computeOpenPrSlots([
      { number: 1, headRefName: "develop/a", labels: [{ name: "retido-para-editor" }] },
      { number: 2, headRefName: "dependabot/x", labels: [] },
      { number: 3, headRefName: "develop/b", labels: [] },
    ]);
    assert.deepEqual(slots.counted, [3]);
  });
});

describe("destino das PRs do contínuo em até 4 h", () => {
  const pr = (over: Partial<StuckPrInput> = {}): StuckPrInput => ({
    number: 1,
    title: "fix(#100): x",
    body: "Closes #100",
    headRefName: "continuo/fix-100",
    isDraft: false,
    labels: [],
    mergeable: "MERGEABLE",
    ciVerdict: "pass",
    linkedIssues: [{ number: 100, state: "OPEN" }],
    rejectCount: 1,
    updateBranchDone: false,
    behindBy: 0,
    hoursSinceLastCommit: 3,
    retido: false,
    hoursOpen: STUCK_DEADLINE_HOURS,
    rejectedAtHead: false,
    ...over,
  });

  it("rejeitada ou vermelha passado o prazo é fechada, mesmo sem 3 rejects nem CI-fix", () => {
    assert.deepEqual(decideStuckPrAction(pr({ rejectedAtHead: true })), { kind: "close_deadline", reason: "reject" });
    assert.deepEqual(decideStuckPrAction(pr({ ciVerdict: "fail" })), { kind: "close_deadline", reason: "ci_red" });
  });

  it("não fecha antes do prazo, com commit recente, retida, verde ou com o base ainda suspeito", () => {
    for (const over of [{ hoursOpen: 3 }, { hoursSinceLastCommit: 1 }, { retido: true }, { retido: null }, { hoursOpen: null }]) {
      assert.equal(decideStuckPrAction(pr({ rejectedAtHead: true, ...over })).kind, "skip", JSON.stringify(over));
    }
    assert.equal(decideStuckPrAction(pr()).kind, "skip");
    assert.equal(decideStuckPrAction(pr({ ciVerdict: "fail", behindBy: 2 })).kind, "update_branch");
  });

  it("reject de commit antigo não vale para o HEAD novo", () => {
    const comments = [{ authorAssociation: "OWNER", body: "<!-- continuo-review: head=aaaaaaa verdict=reject -->" }];
    assert.equal(hasVerdictForHead(comments, "bbbbbbbbbbbb", "reject"), false);
  });
});

describe("medição diária da fila", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const at = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
  const pr = (number: number, openedAgo: number, closedAgo: number | null, over: Partial<QueuePr> = {}): QueuePr => ({
    number,
    title: "t",
    body: `Closes #${number + 1000}`,
    headRefName: `develop/fix-${number + 1000}`,
    createdAt: at(openedAgo),
    closedAt: closedAgo === null ? null : at(closedAgo),
    mergedAt: closedAgo === null ? null : at(closedAgo),
    labels: [],
    author: { login: "vjpixel" },
    fork: false,
    ...over,
  });
  const openIssue = () => ({ state: "open", stateReason: null });

  it("janela com 20 merges por dia e PRs rápidas atende", () => {
    const prs = Array.from({ length: 14 * 20 }, (_, i) => pr(i + 1, i + 2, i + 1));
    const r = measurePrQueue(prs, now, openIssue);
    assert.equal(r.windowValid, true);
    assert.equal(r.met, true, JSON.stringify(r));
  });

  it("PR velha reprova; retida e Dependabot ficam de fora", () => {
    const r = measurePrQueue(
      [
        pr(1, 30, null),
        pr(2, 30, null, { labels: ["retido-para-editor"] }),
        pr(3, 30, null, { headRefName: "dependabot/x", author: { login: "dependabot[bot]" } }),
      ],
      now,
      openIssue,
    );
    assert.deepEqual(r.over12h, [1]);
    assert.deepEqual(r.over4h.prs, [1]);
    assert.equal(r.met, false);
    assert.equal(r.windowValid, false);
  });

  it("unidade do trem conta como merge; fechada sem destino é apontada", () => {
    const train = pr(50, 3, 2, { headRefName: "merge-train/lote-1", title: "[trem] lote de 1: #10" });
    assert.deepEqual(trainUnits(train.title), [10]);
    const landed = pr(10, 4, 2, { mergedAt: null });
    const dropped = pr(11, 4, 2, { mergedAt: null });
    const r = measurePrQueue([train, landed, dropped], now, () => ({ state: "closed", stateReason: "not_planned" }));
    assert.deepEqual(r.closedWithoutDestination, [11]);
    assert.equal(r.mergesPerDay, 1 / 14);
  });

  it("pico e sequência com 8 ou mais", () => {
    const h = 3_600_000;
    const r = concurrency(Array.from({ length: 9 }, (_, i) => [i * 1000, 3 * h] as const));
    assert.equal(r.max, 9);
    assert.equal(r.longestCrowdedMs, 3 * h - 7000);
  });

  it("listagem traz a aberta parada e para na 1ª página anterior à janela", () => {
    const calls: string[] = [];
    const page = (n: number, updatedAt: string) => Array.from({ length: 100 }, (_, i) => ({ number: n + i, updatedAt }));
    const got = listWindowPrs((args) => {
      calls.push(args[1]);
      return args[1].includes("state=open") ? [{ number: 1, updatedAt: at(900) }] : page(100, at(900));
    }, now - 14 * 24 * 3_600_000);
    assert.equal(calls.length, 2);
    assert.equal(got.length, 101);
  });
});
