import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateContinuoMergeGate,
  parseOpenThreadAuthors,
  type ContinuoMergeGateInput,
} from "../scripts/lib/continuo-merge-gate.ts";

// Input "tudo verde" — cada teste de negação parte disto e vira UM campo
// ruim por vez, isolando qual portão decidiu.
const GREEN: ContinuoMergeGateInput = {
  isCrossRepository: false,
  authorTrusted: true,
  superseded: false,
  isDraft: false,
  bloqueioExecucao: false,
  retidoParaEditor: false,
  verdict: "approve",
  highConfidencePending: false,
  currentHeadSha: "abc123",
  reviewedHeadSha: "abc123",
  sensitive: false,
  checksVerdict: "pass",
  mergeable: "MERGEABLE",
  diffLineCount: 10,
  diffLineThreshold: 500,
  openThreadAuthors: [],
};

describe("evaluateContinuoMergeGate (#6926) — caminho feliz", () => {
  it("tudo verde → merge", () => {
    const result = evaluateContinuoMergeGate(GREEN);
    assert.equal(result.action, "merge");
  });
});

describe("evaluateContinuoMergeGate (#6926) — cada portão NEGANDO merge", () => {
  it("superseded=true → reject, incondicional (vence mesmo com verdict=reject também)", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, superseded: true, verdict: "reject" });
    assert.equal(result.action, "reject");
    assert.match(result.reason, /superseded/);
  });

  it("verdict=reject → reject", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, verdict: "reject" });
    assert.equal(result.action, "reject");
    assert.match(result.reason, /reject/);
  });

  it("#8376: reject genuine (SHA revisado == HEAD atual, verdict=reject) ainda rejeita — o portão 4 sobrevive à reordenação", () => {
    // Contra-parte do teste anterior: mover os portões de staleness antes
    // do reject não pode apagar a rejeição legítima. Depois que o author
    // rebasou e o HEAD bateu com o revisado, um reject de fato cobrindo
    // aquele SHA continua recusando.
    const result = evaluateContinuoMergeGate({
      ...GREEN,
      verdict: "reject",
      currentHeadSha: "abc123", // == reviewedHeadSha (GREEN)
      reviewedHeadSha: "abc123",
    });
    assert.equal(result.action, "reject");
    assert.match(result.reason, /reject/);
  });

  it("verdict=null (sem review independente, ou marcador legado sem campo verdict=) → escalate, nunca merge", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, verdict: null });
    assert.equal(result.action, "escalate");
  });

  it("HEAD mudou depois do início da revisão (corrida #5716) → escalate, não reject", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, currentHeadSha: "def456" });
    assert.equal(result.action, "escalate");
    assert.match(result.reason, /5716/);
  });

  it("#8376: review stale (HEAD divergente) + verdict=reject → escalate, NUNCA reject", () => {
    // O bug da fila de PRs sem merge: na ordem antiga o portão
    // `verdict === "reject"` vinha antes do de HEAD divergente, então um
    // review que rejeitou um HEAD antigo (author rebasou depois) era
    // permanentemente rejeitado — a PR nunca saía da fila.
    const result = evaluateContinuoMergeGate({
      ...GREEN,
      verdict: "reject",
      currentHeadSha: "4f324a88", // != reviewedHeadSha (abc123)
    });
    assert.equal(result.action, "escalate");
    assert.match(result.reason, /5716/);
  });

  it("#8376: reviewedHeadSha null + verdict=reject → escalate (não rejeita por falta de SHA)", () => {
    const result = evaluateContinuoMergeGate({
      ...GREEN,
      verdict: "reject",
      reviewedHeadSha: null,
    });
    assert.equal(result.action, "escalate");
    assert.match(result.reason, /SHA revisado desconhecido/);
  });

  it("currentHeadSha null (gh falhou ao buscar HEAD atual) → escalate", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, currentHeadSha: null });
    assert.equal(result.action, "escalate");
  });

  it("reviewedHeadSha null (nenhum review independente, ou marcador legado sem head=) → escalate — NUNCA trata como 'igual ao atual'", () => {
    // Achado do review da PR #6932 (P0/P1, confiança alta, 2 agentes
    // independentes): um caminho que fabricasse reviewedHeadSha = HEAD
    // atual neutralizaria o portão de corrida do #5716 por construção —
    // os dois SEMPRE bateriam. Este teste trava que `null` explícito
    // escala, nunca cola como "sem HEAD revisado conhecido, mas tudo bem".
    const result = evaluateContinuoMergeGate({ ...GREEN, reviewedHeadSha: null });
    assert.equal(result.action, "escalate");
    assert.match(result.reason, /SHA revisado desconhecido/);
  });

  it("reviewedHeadSha null vence sobre currentHeadSha coincidentemente igual a algum valor (não há como comparar 'igual a null')", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, reviewedHeadSha: null, currentHeadSha: null });
    assert.equal(result.action, "escalate");
    assert.match(result.reason, /SHA revisado desconhecido/);
  });

  it("sensitive=true (caminho sensível) → escalate", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, sensitive: true });
    assert.equal(result.action, "escalate");
  });

  it("sensitive=null (guard falhou/saída inválida) → escalate, fail-closed", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, sensitive: null });
    assert.equal(result.action, "escalate");
    assert.match(result.reason, /falhou|inválida/);
  });

  it("CI vermelho (fail) → escalate", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, checksVerdict: "fail" });
    assert.equal(result.action, "escalate");
  });

  it("CI pendente → escalate", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, checksVerdict: "pending" });
    assert.equal(result.action, "escalate");
  });

  it("CI error → escalate", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, checksVerdict: "error" });
    assert.equal(result.action, "escalate");
  });

  it("CI blocked_by_conflict → escalate", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, checksVerdict: "blocked_by_conflict" });
    assert.equal(result.action, "escalate");
  });

  it("mergeable=CONFLICTING → escalate", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, mergeable: "CONFLICTING" });
    assert.equal(result.action, "escalate");
  });

  it("mergeable=UNKNOWN → escalate", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, mergeable: "UNKNOWN" });
    assert.equal(result.action, "escalate");
  });

  it("mergeable=null → escalate", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, mergeable: null });
    assert.equal(result.action, "escalate");
  });

  it("diffLineCount null (não foi possível medir) → escalate, nunca assume diff pequeno", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, diffLineCount: null });
    assert.equal(result.action, "escalate");
  });

  it("diffLineCount >= threshold → escalate", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, diffLineCount: 500 });
    assert.equal(result.action, "escalate");
  });

  it("diffLineCount == threshold - 1 → ainda merge (limite exclusivo)", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, diffLineCount: 499 });
    assert.equal(result.action, "merge");
  });
});

describe("evaluateContinuoMergeGate (#6926) — ordem de precedência", () => {
  it("superseded vence sobre HEAD divergente, CI vermelho, etc — primeira condição decide", () => {
    const result = evaluateContinuoMergeGate({
      ...GREEN,
      superseded: true,
      currentHeadSha: "outro-sha",
      checksVerdict: "fail",
      sensitive: true,
    });
    assert.equal(result.action, "reject");
    assert.match(result.reason, /superseded/);
  });
});

describe("evaluateContinuoMergeGate (#10278) — PR retida para o editor", () => {
  it("retidoParaEditor=true com tudo verde e verdict=approve → escalate, nunca merge (cenário da PR #10221)", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, retidoParaEditor: true });
    assert.equal(result.action, "escalate");
    assert.match(result.reason, /retida para o editor/);
  });

  it("retidoParaEditor=null (labels ilegíveis) → escalate, fail-closed", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, retidoParaEditor: null });
    assert.equal(result.action, "escalate");
    assert.match(result.reason, /fail-closed/);
  });

  it("retenção vence o veredito reject — escala em vez de gravar reject permanente", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, retidoParaEditor: true, verdict: "reject" });
    assert.equal(result.action, "escalate");
  });

  it("superseded continua vencendo a retenção (não há mais nada a mergear)", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, retidoParaEditor: true, superseded: true });
    assert.equal(result.action, "reject");
  });

  it("controle: retidoParaEditor=false com tudo verde → merge", () => {
    assert.equal(evaluateContinuoMergeGate({ ...GREEN, retidoParaEditor: false }).action, "merge");
  });
});

// #12351: docs + all green + deliberate execution block must never merge.
describe("#12684 draft and execution block", () => {
  for (const [isDraft, bloqueioExecucao] of [[true, true], [true, false], [false, true], [null, false], [false, null]] as const) {
    it(`isDraft=${isDraft}, bloqueioExecucao=${bloqueioExecucao} escalates`, () => {
      const result = evaluateContinuoMergeGate({ ...GREEN, isDraft, bloqueioExecucao });
      assert.equal(result.action, "escalate");
      assert.match(result.reason, /draft|bloqueio-execucao/);
    });
  }
});

describe("#15008 — threads de review abertas", () => {
  const page = (nodes: unknown[]) => ({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } });
  const thread = (isResolved: boolean, login: string) => ({ isResolved, comments: { nodes: [{ author: { login } }] } });

  it("PR aprovada e verde com uma thread aberta → escalate, motivo com autor", () => {
    const result = evaluateContinuoMergeGate({ ...GREEN, openThreadAuthors: ["revisora"] });
    assert.equal(result.action, "escalate");
    assert.match(result.reason, /1 thread\(s\) de review aberta\(s\) \(autor: revisora\)/);
  });

  it("threads ilegíveis → escalate (fail-closed)", () => {
    assert.equal(evaluateContinuoMergeGate({ ...GREEN, openThreadAuthors: null }).action, "escalate");
  });

  it("parse soma as páginas e ignora resolvidas", () => {
    const stdout = [page([thread(true, "a")]), page([thread(false, "b"), { isResolved: false }])].map((p) => JSON.stringify(p)).join("\n");
    assert.deepEqual(parseOpenThreadAuthors(stdout), ["b", "desconhecido"]);
  });

  it("parse devolve null em saída inesperada, nunca []", () => {
    for (const bad of ["", "[]", "{}", '{"data":null}', JSON.stringify(page([{}]))]) {
      assert.equal(parseOpenThreadAuthors(bad), null, bad);
    }
  });
});

describe("#16364 — origem da PR: fork, campo ausente ou autor sem vínculo escalam", () => {
  const cases: [string, Partial<ContinuoMergeGateInput>][] = [
    ["fork", { isCrossRepository: true }],
    ["isCrossRepository ausente", { isCrossRepository: null }],
    ["autor sem vínculo", { authorTrusted: false }],
  ];
  for (const [name, patch] of cases) {
    it(`${name}, com todos os outros portões verdes → escalate`, () => {
      const result = evaluateContinuoMergeGate({ ...GREEN, ...patch });
      assert.equal(result.action, "escalate");
      assert.match(result.reason, /#16364/);
    });
  }
});
