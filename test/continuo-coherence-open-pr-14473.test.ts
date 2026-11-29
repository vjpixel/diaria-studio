/**
 * test/continuo-coherence-open-pr-14473.test.ts (#14473)
 *
 * Regressão: o tick do contínuo abriu a #14463 (`continuo/fix-14428-stack-followups-2`)
 * com a #14461 (`continuo/fix-14428-stack-followups`, `continuo-escalado`)
 * ainda aberta para a mesma #14428. O gate de coerência, que o tick roda
 * antes do `claim-issue`, passa a rejeitar a issue que já tem PR aberta
 * cobrindo o escopo.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  coveringOpenPrsForIssue,
  evaluateContinuoCoherence,
  type CoherenceGateInput,
} from "../scripts/lib/continuo-coherence-gate.ts";
import { parseOpenPrList } from "../scripts/check-continuo-coherence.ts";
import type { OpenPrInfo } from "../scripts/lib/issue-open-pr-check.ts";

const base: CoherenceGateInput = {
  issueTitle: "Stack: aprovação cobre seleção e Markdown",
  issueBody: "fix pontual",
  activeFiles: [],
  recentMasterFiles: [],
};

function pr(over: Partial<OpenPrInfo> & { number: number }): OpenPrInfo {
  return {
    title: "",
    body: "",
    headRefName: "",
    author: { login: "vjpixel" },
    updatedAt: "2026-11-29T04:21:48Z",
    ...over,
  };
}

// Shape real da #14461 no momento em que o tick abriu a #14463.
const pr14461 = pr({
  number: 14461,
  title: "fix(stack): aprovação do Markdown e follow-ups de contexto (#14428)",
  body: "...\n\nCloses #14428\n\n<!-- continuo-owner-session: hermes-cron-x -->",
  headRefName: "continuo/fix-14428-stack-followups",
  labels: [{ name: "continuo-escalado" }],
});

describe("coveringOpenPrsForIssue (#14473)", () => {
  it("PR escalada com Closes #N cobre a issue", () => {
    const r = coveringOpenPrsForIssue(14428, [pr14461]);
    assert.equal(r.length, 1);
    assert.equal(r[0].number, 14461);
    assert.equal(r[0].matchKind, "closes-marker");
    assert.deepEqual(r[0].labels, ["continuo-escalado"]);
  });

  it("só a branch fix-N (sem Closes no corpo) também cobre, inclusive com sufixo -2", () => {
    const r = coveringOpenPrsForIssue(14428, [
      pr({ number: 14463, headRefName: "continuo/fix-14428-stack-followups-2", body: "sem marcador" }),
    ]);
    assert.equal(r.length, 1);
    assert.equal(r[0].matchKind, "branch-pattern");
  });

  it("menção em prosa não cobre (mesma regra do #7788)", () => {
    const r = coveringOpenPrsForIssue(14428, [
      pr({ number: 14500, headRefName: "overnight/fix-14499-x", body: "relacionada a #14428" }),
    ]);
    assert.deepEqual(r, []);
  });

  it("número vizinho não casa (#1442 não é #14428)", () => {
    const r = coveringOpenPrsForIssue(1442, [pr14461]);
    assert.deepEqual(r, []);
  });
});

describe("evaluateContinuoCoherence com PR aberta cobrindo a issue (#14473)", () => {
  it("cenário real: #14461 aberta e escalada -> reject, citando a PR", () => {
    const r = evaluateContinuoCoherence({ ...base, coveringOpenPrs: coveringOpenPrsForIssue(14428, [pr14461]) });
    assert.equal(r.admit, false);
    assert.equal(r.reasons.length, 1);
    assert.match(r.reasons[0], /#14461/);
    assert.match(r.reasons[0], /continuo-escalado/);
  });

  it("sem PR cobrindo -> admit (o campo vazio não muda o veredito)", () => {
    assert.equal(evaluateContinuoCoherence({ ...base, coveringOpenPrs: [] }).admit, true);
    assert.equal(evaluateContinuoCoherence(base).admit, true);
  });
});

describe("parseOpenPrList (CLI, #14473)", () => {
  it("extrai files e PRs cobrindo a issue da mesma resposta do gh pr list", () => {
    const stdout = JSON.stringify([
      { ...pr14461, files: [{ path: "scripts/publish-circle-stack.ts" }] },
      { number: 14470, title: "outra", body: "", headRefName: "overnight/fix-14470-y", files: [{ path: "a.ts" }] },
    ]);
    const r = parseOpenPrList(stdout, 14428);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.files, ["scripts/publish-circle-stack.ts", "a.ts"]);
    assert.deepEqual(r.covering.map((c) => c.number), [14461]);
  });

  it("JSON malformado ou não-lista -> erro (fail-closed, nunca 'sem PR aberta')", () => {
    assert.equal(parseOpenPrList("{oops", 14428).ok, false);
    assert.equal(parseOpenPrList('{"number":1}', 14428).ok, false);
  });
});
