/** #17368: PR do Dependabot tem prazo de 48 h e ação definida; PR de bot é medida à parte. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatDependabotPlan, isMajorBump, planDependabotPrs, type DependabotPr } from "../scripts/list-dependabot-prs.ts";
import { formatPrQueueReport, measurePrQueue, type QueuePr } from "../scripts/lib/pr-queue-metrics.ts";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const check = (conclusion: string) => [{ name: "test", status: "COMPLETED", conclusion }];

const dep = (number: number, over: Partial<DependabotPr> = {}): DependabotPr => ({
  number,
  title: "chore(deps): bump the npm group with 7 updates",
  body: "",
  createdAt: ago(1),
  isCrossRepository: false,
  author: { login: "app/dependabot" },
  labels: [],
  mergeable: "MERGEABLE",
  statusCheckRollup: check("SUCCESS"),
  ...over,
});

describe("list-dependabot-prs", () => {
  const plan = planDependabotPrs(
    [
      dep(1),
      dep(2, { createdAt: ago(100), title: "chore(deps): bump dotenv from 16.6.1 to 18.0.10" }),
      dep(3, { createdAt: ago(49), statusCheckRollup: check("FAILURE") }),
      dep(4, { statusCheckRollup: [] }),
      dep(5, { mergeable: "CONFLICTING" }),
      dep(6, { labels: [{ name: "retido-para-editor" }] }),
    ],
    NOW,
  );
  const by = new Map(plan.map((p) => [p.number, p]));

  it("ação segue o estado da CI, e PR retida nunca vira merge", () => {
    assert.equal(by.get(1)!.action, "review independente e merge");
    assert.match(by.get(2)!.action, /^review independente e merge \(versão maior:.*ignore/);
    assert.equal(by.get(3)!.action, "consertar ou fechar com o motivo");
    assert.deepEqual(by.get(3)!.failingChecks, ["test"]);
    assert.match(by.get(4)!.action, /^aguardar a CI/);
    assert.match(by.get(5)!.action, /^conflito/);
    assert.match(by.get(6)!.action, /^não mergear/);
  });

  it("mais antiga primeiro, com o prazo marcado", () => {
    assert.deepEqual(plan.slice(0, 2).map((p) => [p.number, p.overdue]), [[2, true], [3, true]]);
    assert.equal(by.get(1)!.overdue, false);
    assert.match(formatDependabotPlan(plan), /6 PRs abertas, 2 além do prazo de 48 h/);
  });

  it("versão maior sai do título", () => {
    assert.ok(isMajorBump("bump actions/checkout from 4.4.0 to 7.0.1"));
    assert.ok(!isMajorBump("bump undici from 7.29.0 to 7.30.5"));
  });
});

describe("measure-pr-queue: linha das PRs de bot", () => {
  const pr = (number: number, hours: number, over: Partial<QueuePr> = {}): QueuePr => ({
    number,
    title: "t",
    body: "",
    headRefName: `dependabot/npm_and_yarn/x-${number}`,
    createdAt: ago(hours),
    closedAt: null,
    mergedAt: null,
    labels: [],
    author: { login: "dependabot[bot]", is_bot: true },
    fork: false,
    ...over,
  });
  const report = measurePrQueue(
    [
      pr(1, 49),
      pr(2, 47),
      pr(3, 100, { closedAt: ago(10), mergedAt: ago(10) }),
      pr(4, 600, { closedAt: ago(400) }),
      pr(5, 100, { headRefName: "develop/fix-5", author: { login: "vjpixel" } }),
    ],
    NOW,
    () => null,
  );

  it("conta só bot, com o prazo de 48 h", () => {
    assert.deepEqual(report.bots, { open: 2, openOverdue: [1], windowOverdue: [1, 3] });
    assert.match(formatPrQueueReport(report), /PRs de bot \(fora do critério\): 2 abertas, 1 há mais de 48 h \(#1\) \[ALARME\]/);
  });

  it("não entra no critério da fila", () => {
    assert.deepEqual(report.over12h, [5]);
    assert.equal(report.maxOpen, 1);
  });
});
