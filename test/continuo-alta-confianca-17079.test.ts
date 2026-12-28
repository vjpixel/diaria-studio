/**
 * #17079: o contínuo mergeou a #17076 com 4 P2 de confiança alta em aberto
 * (o review deu `approve` por não haver P0/P1). A regra é a do #5251: finding de
 * confiança alta pendente segura o merge, qualquer que seja a severidade.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateContinuoMergeGate, type ContinuoMergeGateInput } from "../scripts/lib/continuo-merge-gate.ts";
import { hasPendingHighConfidenceFinding } from "../scripts/lib/pr-review-authenticity.ts";
import { buildCarryOverCommentBody } from "../scripts/lib/continuo-review-staleness.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const review = (text: string, authorAssociation = "OWNER") => ({
  authorAssociation,
  body: `${text}\n\n<!-- continuo-review: run=1 at=2026-12-25T20:02:20Z verdict=approve head=aaa -->`,
});
const carried = {
  authorAssociation: "OWNER",
  body: buildCarryOverCommentBody({
    reviewedHeadSha: "aaa",
    currentHeadSha: "bbb",
    patchId: "ccc",
    runId: "2",
    at: "2026-12-25T20:13:19Z",
  }),
};

// Trecho do review que o contínuo publicou na #17076.
const PR_17076 = `Review automatizado (1 agente, effort low): sem P0/P1, então approve; mas os P2 do review anterior seguem abertos.

1. **[alta, P2] \`$\`, \`$(...)\` e crase dentro de string passam por \`stripForCopyProof\`.**`;

describe("#17079: finding de confiança alta no review", () => {
  it("o caso da #17076 é pego, direto e depois do transporte sobre merge da base", () => {
    assert.equal(hasPendingHighConfidenceFinding([review(PR_17076)]), true);
    assert.equal(hasPendingHighConfidenceFinding([review(PR_17076), carried]), true);
  });

  it("qualquer severidade e as formas usuais da tag", () => {
    for (const tag of ["[alta, P3]", "[P2 | alta]", "Confiança alta, P2:", "Confiança: alta, severidade P2", "**Alta confiança**, P1", "P3 (high confidence)", "P2 de confiança alta", "**P1** com alta confiança"]) {
      assert.equal(hasPendingHighConfidenceFinding([review(`1. ${tag} x`)]), true, tag);
    }
  });

  it("review limpo ou só com média/baixa não segura", () => {
    for (const text of [
      "Review automatizado (1 agente, effort low): sem findings de confiança alta/média — approve.",
      "1. [média, P2] x\n2. [baixa, P3] teste de alta cardinalidade",
      "Nenhum P1 de confiança alta. Sem findings P0-P3 de confiança alta.",
      "| confiança | tipo | sev |\n|---|---|---|\n| média | bug | P2 |\n| baixa | alta carga | P3 |",
    ]) {
      assert.equal(hasPendingHighConfidenceFinding([review(text), carried]), false, text);
    }
  });

  it("#17117: negação sobre lista de severidades não conta como pendente", () => {
    for (const text of [
      "Sem findings P0, P1 ou P2 de confiança alta",
      "Sem P0/P1/P2 de confiança alta",
      "Não há P1 de confiança alta",
      "Não encontrei P0-P3 de confiança alta",
      "0 P1 de confiança alta",
    ]) {
      assert.equal(hasPendingHighConfidenceFinding([review(text)]), false, text);
    }
  });

  it("#17117: negação vizinha não esconde finding real", () => {
    for (const text of [
      "Sem P0, mas P1 de confiança alta: x",
      "Sem P2, P1 de confiança alta: x",
      "Não há teste. P1 de confiança alta: x",
      "PR #0 P1 de confiança alta: x",
      "Sem findings P0 ou P1 de confiança alta.\nP2 de confiança alta: x",
    ]) {
      assert.equal(hasPendingHighConfidenceFinding([review(text)]), true, text);
    }
  });

  it("#17120: hífen/travessão solto e \"0\" de código de saída não negam", () => {
    for (const text of [
      "Sem P0 — P1 de confiança alta: x",
      "Sem P0 – P1 de confiança alta: x",
      "Sem P0 - P1 de confiança alta: x",
      "Não há P0 — P1 de confiança alta: x",
      "exit 0 P1 de confiança alta: x",
    ]) {
      assert.equal(hasPendingHighConfidenceFinding([review(text)]), true, text);
    }
    for (const text of [
      "Sem P0–P3 de confiança alta",
      "Sem P0 / P1 de confiança alta",
      "Resultado: 0 P1 de confiança alta",
      "Revisado. 0 P1 de confiança alta",
      "- 0 P1 de confiança alta",
      "Resumo\n0 P1 de confiança alta",
    ]) {
      assert.equal(hasPendingHighConfidenceFinding([review(text)]), false, text);
    }
  });

  it("#17139: \"0\" como código de saída não nega", () => {
    for (const text of [
      "exit: 0 P1 de confiança alta: x",
      "código (0 P1 de confiança alta",
      "exit code 0 P1 de confiança alta quebra",
      "exit=0 P1 de confiança alta",
      "Código de saída: 0 P1 de confiança alta",
      "status: 0 P1 de confiança alta",
      "PR #0 P1 de confiança alta: x",
      "versão 1.0 P1 de confiança alta: x",
      "10 P1 de confiança alta",
      "código de saida 0 P1 de confiança alta: x",
      "exit code is 0 P1 de confiança alta",
      "exit == 0 P1 de confiança alta",
      "saiu com 0 P1 de confiança alta",
      "retorna 0 P1 de confiança alta",
      "errno 0 P1 de confiança alta",
      "linha 0 P1 de confiança alta",
      "índice 0 P1 de confiança alta",
      "item 0 P1 de confiança alta",
      "timeout 0 P1 de confiança alta",
      "$0 P1 de confiança alta",
    ]) {
      assert.equal(hasPendingHighConfidenceFinding([review(text)]), true, text);
    }
  });

  it("#17139: \"0\" como contagem nega no meio da frase", () => {
    for (const text of [
      "há 0 P1 de confiança alta",
      "Total 0 P1 de confiança alta",
      "2 P2 e 0 P1 de confiança alta",
      // ambiguidade aceita: lido como negação
      "resultado: 0 P1 de confiança alta quebra",
    ]) {
      assert.equal(hasPendingHighConfidenceFinding([review(text)]), false, text);
    }
  });

  it("#17110: linha de tabela com confiança alta é pega", () => {
    for (const row of ["| alta | bug | P2 |", "| **Alta** | bug | `P1` | x |"]) {
      assert.equal(hasPendingHighConfidenceFinding([review(`|c|t|s|\n|---|---|---|\n${row}`)]), true, row);
    }
  });

  it("sem o review que leu o código é desconhecido; autor sem vínculo não conta", () => {
    assert.equal(hasPendingHighConfidenceFinding([carried]), null);
    assert.equal(hasPendingHighConfidenceFinding([review("limpo", "NONE"), carried]), null);
    assert.equal(hasPendingHighConfidenceFinding(undefined), null);
  });
});

const GREEN: ContinuoMergeGateInput = {
  isCrossRepository: false,
  authorTrusted: true,
  superseded: false,
  isDraft: false,
  bloqueioExecucao: false,
  retidoParaEditor: false,
  verdict: "approve",
  highConfidencePending: false,
  currentHeadSha: "aaa",
  reviewedHeadSha: "aaa",
  sensitive: false,
  checksVerdict: "pass",
  mergeable: "MERGEABLE",
  diffLineCount: 10,
  diffLineThreshold: 500,
  openThreadAuthors: [],
};

describe("#17079: portão de merge", () => {
  it("approve com finding alta pendente (ou desconhecido) escala, nunca mergeia", () => {
    for (const highConfidencePending of [true, null]) {
      const result = evaluateContinuoMergeGate({ ...GREEN, highConfidencePending });
      assert.equal(result.action, "escalate");
      assert.match(result.reason, /#17079/);
    }
    assert.equal(evaluateContinuoMergeGate(GREEN).action, "merge");
  });

  it("o prompt de review reprova confiança alta de qualquer severidade", () => {
    const script = readFileSync(join(ROOT, "hermes", "scripts", "continuo-pr-review.sh"), "utf8");
    assert.match(script, /achado de confiança ALTA, de qualquer severidade \(P0 a P3\)/);
    assert.match(script, /high_confidence_pending/);
  });
});
