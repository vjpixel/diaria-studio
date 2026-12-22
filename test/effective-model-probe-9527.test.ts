/** #9527 — regressão: o par efetivo (model × perTurnEffort) vem do transcript, não do frontmatter. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  EXPECTED_EFFORT,
  EXPECTED_MODEL,
  lastTurnOpener,
  parseAssistantPairs,
  probe,
  resolveTranscriptPath,
  tallyPairs,
} from "../scripts/lib/effective-model-probe.ts";

const e = (model: string, eff: string, type = "assistant") =>
  JSON.stringify({ type, message: { model }, perTurnEffort: eff });

describe("effective-model-probe (#9527)", () => {
  it("par-alvo é claude-sonnet-5-6/medium (#9530)", () => {
    assert.equal(EXPECTED_MODEL, "claude-sonnet-5-6");
    assert.equal(EXPECTED_EFFORT, "medium");
  });
  it("1º turno no pin, turno pós task-notification no par da sessão → diverge (o bug)", () => {
    const j = [e("claude-sonnet-5-6", "medium"), e("claude-opus-5-5", "xhigh")].join("\n");
    const r = probe(j);
    assert.equal(r.ok, false);
    assert.deepEqual(r.effective, { model: "claude-opus-5-5", effort: "xhigh" });
  });
  it("último turno sonnet-5-6/medium → ok", () => {
    assert.equal(probe([e("claude-opus-5-5", "low"), e("claude-sonnet-5-6", "medium")].join("\n")).ok, true);
  });
  it("ignora linhas inválidas, não-assistant e <synthetic>; sem assistant → effective null", () => {
    const j = ["lixo", e("x", "low", "user"), e("<synthetic>", "low")].join("\n");
    assert.equal(parseAssistantPairs(j).length, 0);
    assert.equal(probe(j).effective, null);
    assert.equal(probe(j).ok, false);
  });
  it("sinceLine pula entradas anteriores; tally conta por par", () => {
    const j = [e("claude-sonnet-5-6", "medium"), e("claude-opus-5-5", "low"), e("claude-opus-5-5", "low")].join("\n");
    assert.deepEqual(tallyPairs(parseAssistantPairs(j)), { "claude-sonnet-5-6/medium": 1, "claude-opus-5-5/low": 2 });
    assert.equal(parseAssistantPairs(j, 1).length, 2);
  });
});

describe("resolveTranscriptPath (#9527, review do PR #9529)", () => {
  const deps = { findTranscript: (sid: string) => `/p/${sid}.jsonl`, newest: () => "/p/OUTRA-SESSAO.jsonl" };
  it("sem flags → null: nunca cai no .jsonl mais recente (podia ser de outra sessão)", () => {
    assert.equal(resolveTranscriptPath([], deps), null);
  });
  it("ignora env CLAUDE_SESSION_ID (não existe no harness)", () => {
    process.env.CLAUDE_SESSION_ID = "x";
    try {
      assert.equal(resolveTranscriptPath([], deps), null);
    } finally {
      delete process.env.CLAUDE_SESSION_ID;
    }
  });
  it("--session-id (injetado pelo hook) resolve o transcript da própria sessão", () => {
    assert.equal(resolveTranscriptPath(["--session-id", "abc"], deps), "/p/abc.jsonl");
  });
  it("--transcript vence --session-id injetado", () => {
    assert.equal(resolveTranscriptPath(["--transcript", "/t.jsonl", "--session-id", "abc"], deps), "/t.jsonl");
  });
  it("--newest é opt-in explícito", () => {
    assert.equal(resolveTranscriptPath(["--newest"], deps), "/p/OUTRA-SESSAO.jsonl");
  });
});

/**
 * #16177 — a sonda não aprova no turno da invocação da skill. Formato observado nos
 * transcripts reais (linhas mínimas sintéticas): o comando da skill é um `user` com
 * `<command-name>`, o texto da skill vem `isMeta`, tool_result é `user` de array e o
 * turno 2 abre com um `user` de texto (`<task-notification>` ou mensagem do editor).
 */
describe("effective-model-probe: turno da invocação (#16177)", () => {
  const cmd = JSON.stringify({ type: "user", message: { content: "<command-name>/diaria-overnight</command-name>" } });
  const skillText = JSON.stringify({ type: "user", isMeta: true, message: { content: [{ type: "text", text: "Base directory" }] } });
  const toolResult = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "x" }] } });
  const notification = JSON.stringify({ type: "user", message: { content: "<task-notification>x</task-notification>" } });
  const editorMsg = JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "segue" }] } });
  const sonnet = e("claude-sonnet-5-6", "medium");
  const opus = e("claude-opus-5-5", "medium");

  it("turno 1 em Sonnet e nenhum turno 2 → recusado (exit 3 no CLI), mesmo com o par batendo", () => {
    const r = probe([cmd, skillText, sonnet, toolResult, sonnet].join("\n"));
    assert.equal(r.ok, false);
    assert.equal(r.invocationTurnOnly, true);
    assert.equal(r.reason, "invocation-turn-only");
    assert.deepEqual(r.effective, { model: "claude-sonnet-5-6", effort: "medium" });
  });
  it("com allowInvocationTurn (modo agendado, single-turn) → passa", () => {
    const r = probe([cmd, skillText, sonnet].join("\n"), undefined, 0, { allowInvocationTurn: true });
    assert.equal(r.ok, true);
    assert.equal(r.reason, undefined);
  });
  it("turno 2 aberto por task-notification, em Sonnet → passa", () => {
    const r = probe([cmd, skillText, sonnet, notification, sonnet].join("\n"));
    assert.equal(r.ok, true);
    assert.equal(r.invocationTurnOnly, false);
  });
  it("turno 2 aberto por mensagem do editor (array de texto), em Sonnet → passa", () => {
    assert.equal(probe([cmd, sonnet, editorMsg, sonnet].join("\n")).ok, true);
  });
  it("turno 2 em Opus → diverge (ok false, sem reason: é o exit 2)", () => {
    const r = probe([cmd, skillText, sonnet, notification, opus].join("\n"));
    assert.equal(r.ok, false);
    assert.equal(r.reason, undefined);
    assert.deepEqual(r.effective, { model: "claude-opus-5-5", effort: "medium" });
  });
  it("tool_result, isMeta, compaction e sidechain não abrem turno", () => {
    const compact = JSON.stringify({ type: "user", isCompactSummary: true, message: { content: "resumo" } });
    const side = JSON.stringify({ type: "user", isSidechain: true, message: { content: "tarefa do subagente" } });
    const r = probe([cmd, skillText, sonnet, toolResult, compact, side, sonnet].join("\n"));
    assert.equal(r.reason, "invocation-turn-only");
  });
  it("nova invocação da skill depois de um turno 2 volta a ser turno da invocação", () => {
    assert.equal(probe([cmd, sonnet, notification, opus, cmd, sonnet].join("\n")).reason, "invocation-turn-only");
  });
  it("transcript sem comando de skill (formato antigo) não é recusado", () => {
    assert.equal(lastTurnOpener([sonnet, sonnet].join("\n")), null);
    assert.equal(probe([sonnet].join("\n")).ok, true);
  });
  it("comando local (/model, /clear) não abre turno: mantém o último abridor (#16177, review do coordenador)", () => {
    const model = JSON.stringify({ type: "user", message: { content: "<command-name>/model</command-name>\n<command-args></command-args>" } });
    const clear = JSON.stringify({ type: "user", message: { content: "<command-name>/clear</command-name>" } });
    assert.equal(probe([cmd, sonnet, notification, opus, model, sonnet].join("\n")).ok, true);
    assert.equal(probe([cmd, sonnet, notification, opus, clear, sonnet].join("\n")).ok, true);
    assert.equal(probe([cmd, sonnet, model, sonnet].join("\n")).reason, "invocation-turn-only");
  });
  it("lastTurnOpener distingue comando de mensagem e respeita sinceLine", () => {
    assert.equal(lastTurnOpener([cmd, sonnet].join("\n")), "command");
    assert.equal(lastTurnOpener([cmd, sonnet, notification].join("\n")), "message");
    assert.equal(lastTurnOpener([cmd, sonnet, notification].join("\n"), 2), "message");
    assert.equal(lastTurnOpener([cmd, sonnet, notification].join("\n"), 3), null);
  });
});
