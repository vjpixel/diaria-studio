/**
 * test/subagent-usage-metrics.test.ts (#10476)
 *
 * Regressão da rodada overnight 261018d: 16 subagentes despachados, 3 reviews
 * consolidados, e ZERO eventos `subagent_metrics`/`review_metrics` no run-log
 * — a emissão dependia de o coordenador rodar `log-event.ts` à mão. O script
 * `subagent-usage-metrics.ts` deriva os eventos dos transcripts locais dos
 * subagentes; estes testes travam (a) que uma sessão com subagentes produz os
 * eventos sem nenhuma emissão manual, (b) a classificação por `agentType`,
 * (c) a dedup por `message.id` e (d) a idempotência.
 *
 * Fixtures em tmpdir — nunca toca `~/.claude/projects/` real nem
 * `data/run-log.jsonl` de produção.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  classifySubagent,
  collectSubagentMetrics,
  extractRefs,
  planEvents,
  summarizeTranscript,
  readSessionSubagents,
  FLEET_REVIEW_METRICS_MESSAGE,
  REVIEW_METRICS_MESSAGE,
  SUBAGENT_METRICS_MESSAGE,
  TOKEN_INSTRUMENTATION_EMPTY_MESSAGE,
  type SubagentRecord,
} from "../scripts/subagent-usage-metrics.ts";
import { encodeProjectDirName } from "../scripts/lib/session-transcript.ts";
import { logEvent } from "../scripts/lib/run-log.ts";
import {
  checkOvernightTokenInstrumentation,
  TOKEN_INSTRUMENTATION_EMPTY_MESSAGE as CHECK_EMPTY_MESSAGE,
} from "../scripts/check-overnight-token-instrumentation.ts";

const SESSION = "11111111-2222-3333-4444-555555555555";

function assistantLine(opts: {
  id: string;
  ts: string;
  input?: number;
  cacheRead?: number;
  output?: number;
  toolUseId?: string;
  stopReason?: string | null;
}): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: opts.ts,
    isSidechain: true,
    message: {
      id: opts.id,
      model: "claude-opus-5-5",
      stop_reason: opts.stopReason ?? null,
      content: opts.toolUseId ? [{ type: "tool_use", id: opts.toolUseId, name: "Bash", input: {} }] : [{ type: "text", text: "ok" }],
      usage: {
        input_tokens: opts.input ?? 0,
        output_tokens: opts.output ?? 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: opts.cacheRead ?? 0,
      },
    },
  });
}

/** Cria `{root}/.home/.claude/projects/{enc(root)}/{SESSION}.jsonl` + `subagents/`. */
function makeSession(root: string, subagents: { id: string; agentType: string; description: string; lines: string[] }[]): string {
  const home = join(root, ".home");
  const dir = join(home, ".claude", "projects", encodeProjectDirName(root));
  mkdirSync(join(dir, SESSION, "subagents"), { recursive: true });
  writeFileSync(join(dir, `${SESSION}.jsonl`), assistantLine({ id: "coord", ts: "2026-10-18T17:00:00.000Z", input: 10 }) + "\n");
  for (const s of subagents) {
    writeFileSync(
      join(dir, SESSION, "subagents", `agent-${s.id}.meta.json`),
      JSON.stringify({ agentType: s.agentType, description: s.description }),
    );
    writeFileSync(join(dir, SESSION, "subagents", `agent-${s.id}.jsonl`), s.lines.join("\n") + "\n");
  }
  return home;
}

function readRunLog(root: string): Record<string, unknown>[] {
  try {
    return readFileSync(join(root, "data", "run-log.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function record(agentId: string, agentType: string, description: string, tokens: number | null, first = "2026-10-18T18:00:00.000Z"): SubagentRecord {
  return {
    agentId,
    meta: { agentType, description },
    summary: { tokens, toolUses: 1, firstTimestamp: first, lastTimestamp: first, finished: true },
  };
}

const NOW = Date.parse("2026-10-19T12:00:00.000Z");

describe("classifySubagent (#10476)", () => {
  it("dev-implementador e dev-fixer viram subagent_metrics com o papel do agentType", () => {
    assert.deepEqual(classifySubagent({ agentType: "dev-implementador", description: "Implementar #10440" }), {
      message: SUBAGENT_METRICS_MESSAGE,
      papel: "dev-implementador",
    });
    assert.deepEqual(classifySubagent({ agentType: "dev-fixer", description: "Fixer PR #10445 findings" }), {
      message: SUBAGENT_METRICS_MESSAGE,
      papel: "dev-fixer",
    });
  });

  it("dev-fixer de CI vermelho vira papel ci-retry (#9875)", () => {
    assert.deepEqual(classifySubagent({ agentType: "dev-fixer", description: "Fix CI vermelho PR #10445" }), {
      message: SUBAGENT_METRICS_MESSAGE,
      papel: "ci-retry",
    });
  });

  it("revisor sem PR no description = review consolidado; com PR = fleet pré-merge", () => {
    assert.equal(
      classifySubagent({ agentType: "pr-review-toolkit:code-reviewer", description: "Review consolidado pós-rodada" }).message,
      REVIEW_METRICS_MESSAGE,
    );
    assert.equal(classifySubagent({ agentType: "dev-revisor", description: "Review 1.5b da mini-rodada" }).message, REVIEW_METRICS_MESSAGE);
    assert.equal(
      classifySubagent({ agentType: "pr-review-toolkit:silent-failure-hunter", description: "Review PR 10474" }).message,
      FLEET_REVIEW_METRICS_MESSAGE,
    );
  });
});

describe("review via fallback adhoc-opus-medium (#10547)", () => {
  it("adhoc-opus-medium com review no description é revisor; sem review segue subagent_metrics", () => {
    assert.equal(
      classifySubagent({ agentType: "adhoc-opus-medium", description: "Review consolidado pós-rodada" }).message,
      REVIEW_METRICS_MESSAGE,
    );
    assert.equal(
      classifySubagent({ agentType: "adhoc-opus-medium", description: "Revisão 1.5b da mini-rodada" }).message,
      REVIEW_METRICS_MESSAGE,
    );
    assert.equal(
      classifySubagent({ agentType: "adhoc-opus-medium", description: "Review PR #10474 (fleet fallback)" }).message,
      FLEET_REVIEW_METRICS_MESSAGE,
    );
    assert.deepEqual(classifySubagent({ agentType: "adhoc-opus-medium", description: "Ler thread da #10200" }), {
      message: SUBAGENT_METRICS_MESSAGE,
      papel: "adhoc-opus-medium",
    });
    // Só o fallback documentado — dev-implementador com "review" no description continua implementação.
    assert.equal(
      classifySubagent({ agentType: "dev-implementador", description: "Implementar #1 (review de prompt)" }).message,
      SUBAGENT_METRICS_MESSAGE,
    );
  });

  it("sessão sem plugin: review em adhoc-opus-medium emite review_metrics e não grava marcador no_reviewers", () => {
    const { events, markers } = planEvents(
      [
        record("i1", "dev-implementador", "Implementar #10", 1000),
        record("r1", "adhoc-opus-medium", "Review consolidado pós-rodada", 5000, "2026-10-18T19:00:00.000Z"),
      ],
      [],
      "261019",
      undefined,
      NOW,
    );
    const review = events.find((e) => e.message === REVIEW_METRICS_MESSAGE);
    assert.equal(review?.details.review_tokens, 5000);
    assert.equal(review?.details.depth, 0);
    assert.equal(
      events.some((e) => e.message === SUBAGENT_METRICS_MESSAGE && e.details.papel === "adhoc-opus-medium"),
      false,
    );
    assert.deepEqual(markers, []);
  });
});

describe("extractRefs (#10476)", () => {
  it("separa issue (#N) de PR (PR #N)", () => {
    assert.deepEqual(extractRefs("Implementar lote #10443 + #10442"), { issues: [10443, 10442], prs: [] });
    assert.deepEqual(extractRefs("Fixer PR #10445 findings"), { issues: [], prs: [10445] });
    assert.deepEqual(extractRefs("Review PR 10474 (#10468)"), { issues: [10468], prs: [10474] });
  });
});

describe("summarizeTranscript (#10476)", () => {
  it("deduplica usage por message.id (o harness repete o usage a cada bloco da resposta)", () => {
    const content = [
      assistantLine({ id: "m1", ts: "2026-10-18T18:00:00.000Z", input: 100, cacheRead: 1000, output: 10 }),
      assistantLine({ id: "m1", ts: "2026-10-18T18:00:01.000Z", input: 100, cacheRead: 1000, output: 10, toolUseId: "t1" }),
      assistantLine({ id: "m2", ts: "2026-10-18T18:05:00.000Z", input: 5, cacheRead: 2000, output: 20, toolUseId: "t2" }),
      "{ linha truncada",
    ].join("\n");
    const s = summarizeTranscript(content);
    assert.equal(s.tokens, 1110 + 2025);
    assert.equal(s.toolUses, 2);
    assert.equal(s.firstTimestamp, "2026-10-18T18:00:00.000Z");
    assert.equal(s.lastTimestamp, "2026-10-18T18:05:00.000Z");
  });

  it("sem usage → tokens null (nunca zero)", () => {
    const s = summarizeTranscript(JSON.stringify({ type: "user", timestamp: "2026-10-18T18:00:00.000Z" }));
    assert.equal(s.tokens, null);
  });
});

describe("planEvents — dedup e idempotência (#10476)", () => {
  it("pula subagente cujo agent_id já está no run-log (rodar 2× não duplica)", () => {
    const existing = [
      JSON.stringify({ edition: "261018d", message: "subagent_metrics", details: { agent_id: "a1", papel: "dev-implementador" } }),
    ];
    const { events, skipped } = planEvents(
      [record("a1", "dev-implementador", "Implementar #1", 10), record("a2", "dev-implementador", "Implementar #2", 20)],
      existing,
      "261018d",
    );
    assert.equal(skipped, 1);
    assert.deepEqual(events.map((e) => e.details.agent_id), ["a2"]);
  });

  it("evento manual (sem agent_id) de mesmo papel + issue suprime o do script", () => {
    const existing = [
      JSON.stringify({ edition: "261018d", message: "subagent_metrics", details: { unidade: "#1", issues: [1], papel: "dev-implementador", subagent_tokens: 5 } }),
      JSON.stringify({ edition: "261018d", message: "review_metrics", details: { depth: 0, review_tokens: 5 } }),
    ];
    const { events } = planEvents(
      [
        record("a1", "dev-implementador", "Implementar #1", 10, "2026-10-18T18:00:00.000Z"),
        record("r0", "pr-review-toolkit:code-reviewer", "Review consolidado", 30, "2026-10-18T19:00:00.000Z"),
        record("r1", "pr-review-toolkit:code-reviewer", "Review 1.5b", 40, "2026-10-18T20:00:00.000Z"),
      ],
      existing,
      "261018d",
    );
    assert.deepEqual(
      events.map((e) => [e.message, e.details.agent_id, e.details.depth ?? null]),
      [[REVIEW_METRICS_MESSAGE, "r1", 1]],
    );
  });

  it("--since descarta subagentes de antes da janela (continuo atravessa dias)", () => {
    const { events } = planEvents(
      [
        record("old", "dev-implementador", "Implementar #1", 10, "2026-10-17T18:00:00.000Z"),
        record("new", "dev-implementador", "Implementar #2", 10, "2026-10-18T18:00:00.000Z"),
      ],
      [],
      "261018",
      "2026-10-18T00:00:00.000Z",
    );
    assert.deepEqual(events.map((e) => e.details.agent_id), ["new"]);
  });

  it("transcript sem usage → evento com tokens null + source unavailable (nunca omitido)", () => {
    const { events } = planEvents([record("a1", "dev-implementador", "Implementar #1", null)], [], "261018d");
    assert.equal(events.length, 1);
    assert.equal(events[0].details.subagent_tokens, null);
    assert.equal(events[0].details.source, "unavailable");
    assert.equal(events[0].details.reason, "no_usage_entries");
  });
});

describe("collectSubagentMetrics — cenário real da 261018d (#10476)", () => {
  it("sessão com implementador + fixer + review gera os 3 tipos sem nenhuma emissão manual, e a checagem fecha OK", () => {
    const root = mkdtempSync(join(tmpdir(), "subagent-usage-metrics-"));
    const home = makeSession(root, [
      {
        id: "impl",
        agentType: "dev-implementador",
        description: "Implementar #10440 cluster Stage 1",
        lines: [
          assistantLine({ id: "m1", ts: "2026-10-18T17:51:50.000Z", input: 2, cacheRead: 85000, output: 100, toolUseId: "t1" }),
          assistantLine({ id: "m1", ts: "2026-10-18T17:51:51.000Z", input: 2, cacheRead: 85000, output: 100 }),
          assistantLine({ id: "m2", ts: "2026-10-18T17:59:37.000Z", input: 3, cacheRead: 90000, output: 200, toolUseId: "t2", stopReason: "end_turn" }),
        ],
      },
      {
        id: "fix",
        agentType: "dev-fixer",
        description: "Fixer PR #10445 findings",
        lines: [assistantLine({ id: "f1", ts: "2026-10-18T18:10:00.000Z", input: 1, cacheRead: 1000, output: 10, stopReason: "end_turn" })],
      },
      {
        id: "rev",
        agentType: "pr-review-toolkit:code-reviewer",
        description: "Review consolidado pós-rodada",
        lines: [assistantLine({ id: "r1", ts: "2026-10-18T19:00:00.000Z", input: 1, cacheRead: 5000, output: 50, stopReason: "end_turn" })],
      },
    ]);

    // Antes: nenhum evento — o estado exato da 261018d.
    assert.equal(checkOvernightTokenInstrumentation("261018d", root).counts.subagent_metrics, 0);

    const outcome = collectSubagentMetrics({ edition: "261018d", sessionId: SESSION, rootDir: root, homeDir: home, nowMs: NOW });
    assert.equal(outcome.status, "ok");
    if (outcome.status !== "ok") return;
    assert.equal(outcome.subagents, 3);
    assert.equal(outcome.inFlight, 0);
    assert.deepEqual(outcome.markers, []);
    assert.equal(outcome.events.some((e) => "finished" in e.details), false);
    const byAgent = Object.fromEntries(outcome.events.map((e) => [e.details.agent_id, e]));
    assert.equal(byAgent.impl.message, SUBAGENT_METRICS_MESSAGE);
    assert.equal(byAgent.impl.details.papel, "dev-implementador");
    assert.deepEqual(byAgent.impl.details.issues, [10440]);
    assert.equal(byAgent.impl.details.subagent_tokens, 85102 + 90203);
    assert.equal(byAgent.impl.details.tool_uses, 2);
    assert.equal(byAgent.impl.details.duration_ms, 467000);
    assert.equal(byAgent.impl.details.source, "subagent_transcript");
    assert.equal(byAgent.fix.details.papel, "dev-fixer");
    assert.equal(byAgent.fix.details.unidade, "PR #10445");
    assert.equal(byAgent.rev.message, REVIEW_METRICS_MESSAGE);
    assert.equal(byAgent.rev.details.depth, 0);

    // Grava como o CLI faz; a checagem da Fase 2 passa a ver os dois tipos e
    // uma 2ª execução não duplica nada.
    for (const ev of outcome.events) {
      logEvent({ edition: "261018d", stage: null, agent: "overnight", level: "info", message: ev.message, details: ev.details }, root);
    }
    const check = checkOvernightTokenInstrumentation("261018d", root);
    assert.equal(check.counts.subagent_metrics, 2);
    assert.equal(check.counts.review_metrics, 1);
    const again = collectSubagentMetrics({ edition: "261018d", sessionId: SESSION, rootDir: root, homeDir: home });
    assert.equal(again.status === "ok" ? again.events.length : -1, 0);
    assert.equal(readRunLog(root).length, 3);
  });

  it("sem session id → unavailable (nada a gravar), nunca lança", () => {
    const root = mkdtempSync(join(tmpdir(), "subagent-usage-metrics-"));
    assert.deepEqual(collectSubagentMetrics({ edition: "x", sessionId: null, rootDir: root }), {
      status: "unavailable",
      reason: "no_session_id",
    });
  });

  it("sessão sem transcript nenhum → unavailable session_transcript_not_found (nada a afirmar)", () => {
    const root = mkdtempSync(join(tmpdir(), "subagent-usage-metrics-"));
    const home = join(root, ".home");
    mkdirSync(join(home, ".claude", "projects"), { recursive: true });
    assert.deepEqual(collectSubagentMetrics({ edition: "x", sessionId: SESSION, rootDir: root, homeDir: home }), {
      status: "unavailable",
      reason: "session_transcript_not_found",
    });
    assert.deepEqual(readRunLog(root), []);
  });

  // #10483 finding 5: rodada sem nenhum dispatch não pode virar "coordenador esqueceu".
  it("sessão com transcript e sem subagents/ → marcadores vazios, e a checagem não acusa esquecimento", () => {
    const root = mkdtempSync(join(tmpdir(), "subagent-usage-metrics-"));
    const home = join(root, ".home");
    const dir = join(home, ".claude", "projects", encodeProjectDirName(root));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${SESSION}.jsonl`), "\n");
    const outcome = collectSubagentMetrics({ edition: "261019", sessionId: SESSION, rootDir: root, homeDir: home, nowMs: NOW });
    assert.equal(outcome.status, "ok");
    if (outcome.status !== "ok") return;
    assert.deepEqual(outcome.events, []);
    assert.deepEqual(
      outcome.markers.map((m) => [m.message, m.details.tipo, m.details.reason]),
      [
        [TOKEN_INSTRUMENTATION_EMPTY_MESSAGE, SUBAGENT_METRICS_MESSAGE, "no_subagents"],
        [TOKEN_INSTRUMENTATION_EMPTY_MESSAGE, REVIEW_METRICS_MESSAGE, "no_reviewers"],
      ],
    );
    for (const ev of outcome.markers) {
      logEvent({ edition: "261019", stage: null, agent: "overnight", level: "info", message: ev.message, details: ev.details }, root);
    }
    logEvent(
      { edition: "261019", stage: null, agent: "overnight", level: "info", message: "coordinator_tokens_estimate", details: {} },
      root,
    );
    const check = checkOvernightTokenInstrumentation("261019", root);
    assert.equal(check.verdict.status, "ok");
    assert.doesNotMatch(check.section, /esqueceu/);
    assert.match(check.section, /Sem subagente despachado/);
    // Idempotente: rodar de novo não regrava o marcador.
    const again = collectSubagentMetrics({ edition: "261019", sessionId: SESSION, rootDir: root, homeDir: home, nowMs: NOW });
    assert.deepEqual(again.status === "ok" ? again.markers : null, []);
  });

  // #11182: evento legado (sem session_id) da mesma edição não pode suprimir o
  // marcador desta sessão — o check com --plan o descarta, e a divergência
  // virava "coordenador esqueceu" numa rodada sem dispatch.
  it("#11182: subagent_metrics legado sem session_id não suprime o marcador; check com sessão não acusa esquecimento", () => {
    const root = mkdtempSync(join(tmpdir(), "subagent-usage-metrics-11182-"));
    const home = join(root, ".home");
    const dir = join(home, ".claude", "projects", encodeProjectDirName(root));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${SESSION}.jsonl`), "\n");
    // Gravado antes do #11171 (sessão anterior / outra máquina com código defasado).
    logEvent(
      {
        edition: "261026",
        stage: null,
        agent: "overnight",
        level: "info",
        message: SUBAGENT_METRICS_MESSAGE,
        details: { agent_id: "antigo", papel: "dev-implementador", subagent_tokens: 10 },
      },
      root,
    );
    const outcome = collectSubagentMetrics({ edition: "261026", sessionId: SESSION, rootDir: root, homeDir: home, nowMs: NOW });
    assert.equal(outcome.status, "ok");
    if (outcome.status !== "ok") return;
    assert.deepEqual(
      outcome.markers.map((m) => [m.details.tipo, m.details.session_id]),
      [
        [SUBAGENT_METRICS_MESSAGE, SESSION],
        [REVIEW_METRICS_MESSAGE, SESSION],
      ],
    );
    for (const ev of outcome.markers) {
      logEvent({ edition: "261026", stage: null, agent: "overnight", level: "info", message: ev.message, details: ev.details }, root);
    }
    logEvent(
      {
        edition: "261026",
        stage: null,
        agent: "overnight",
        level: "info",
        message: "coordinator_tokens_estimate",
        details: { session_id: SESSION },
      },
      root,
    );
    const check = checkOvernightTokenInstrumentation("261026", root, { sessionId: SESSION });
    assert.equal(check.verdict.status, "ok");
    assert.doesNotMatch(check.section, /esqueceu/);
    assert.match(check.section, /Sem subagente despachado/);
  });

  it("#11182: sem sessionId, evento legado sem session_id continua suprimindo o marcador", () => {
    const existing = [JSON.stringify({ edition: "261026", message: "review_metrics", details: { depth: 0 } })];
    const { markers } = planEvents([record("a", "dev-implementador", "Implementar #1", 1)], existing, "261026", undefined, NOW);
    assert.deepEqual(markers, []);
  });

  it("marcador do checador e do script usam o mesmo literal", () => {
    assert.equal(CHECK_EMPTY_MESSAGE, TOKEN_INSTRUMENTATION_EMPTY_MESSAGE);
  });
});

describe("subagente em voo (#10483 finding 1)", () => {
  it("summarizeTranscript: end_turn final = terminado; tool_use final ou user depois do end_turn = em voo", () => {
    const done = [
      assistantLine({ id: "a", ts: "2026-10-19T10:00:00.000Z", toolUseId: "t1", stopReason: "tool_use" }),
      JSON.stringify({ type: "user", timestamp: "2026-10-19T10:00:01.000Z" }),
      assistantLine({ id: "b", ts: "2026-10-19T10:00:02.000Z", stopReason: "end_turn" }),
    ];
    assert.equal(summarizeTranscript(done.join("\n")).finished, true);
    assert.equal(
      summarizeTranscript([...done.slice(0, 1), JSON.stringify({ type: "user", timestamp: "2026-10-19T10:00:01.000Z" })].join("\n")).finished,
      false,
    );
    // Retomado por SendMessage depois de terminar: volta a estar em voo.
    const resumed = [...done, JSON.stringify({ type: "user", timestamp: "2026-10-19T11:00:00.000Z" })];
    assert.equal(summarizeTranscript(resumed.join("\n")).finished, false);
  });

  it("planEvents pula o em voo recente (sem marcador do tipo) e emite o morto com finished:false", () => {
    const live = { ...record("live", "dev-implementador", "Implementar #1", 10, "2026-10-19T11:50:00.000Z") };
    live.summary = { ...live.summary, finished: false };
    const dead = { ...record("dead", "dev-implementador", "Implementar #2", 20, "2026-10-19T09:00:00.000Z") };
    dead.summary = { ...dead.summary, finished: false };
    const { events, inFlight, markers } = planEvents([live, dead], [], "261019", undefined, NOW);
    assert.equal(inFlight, 1);
    assert.deepEqual(events.map((e) => [e.details.agent_id, e.details.finished]), [["dead", false]]);
    // Implementador existe (mesmo em voo) → só o marcador de review vazio.
    assert.deepEqual(markers.map((m) => m.details.tipo), [REVIEW_METRICS_MESSAGE]);
  });

  it("evento já gravado do tipo na edição suprime o marcador", () => {
    const existing = [JSON.stringify({ edition: "261019", message: "review_metrics", details: { depth: 0 } })];
    const { markers } = planEvents([record("a", "dev-implementador", "Implementar #1", 1)], existing, "261019", undefined, NOW);
    assert.deepEqual(markers, []);
  });

  it("#11164: grava session_id em eventos e marcadores; review de OUTRA sessão não suprime o marcador desta", () => {
    const existing = [
      JSON.stringify({ edition: "261025", message: "review_metrics", details: { depth: 0, session_id: "sessao-300" } }),
    ];
    const { events, markers } = planEvents(
      [record("z1", "dev-implementador", "Implementar #1", 5)],
      existing,
      "261025",
      undefined,
      NOW,
      "sessao-zenbook",
    );
    assert.deepEqual(events.map((e) => e.details.session_id), ["sessao-zenbook"]);
    assert.deepEqual(markers.map((m) => [m.details.tipo, m.details.session_id]), [
      [REVIEW_METRICS_MESSAGE, "sessao-zenbook"],
    ]);
    // Mesma sessão (ou evento legado sem session_id) continua suprimindo.
    const same = planEvents([record("z2", "dev-implementador", "Implementar #2", 5)], existing, "261025", undefined, NOW, "sessao-300");
    assert.deepEqual(same.markers, []);
  });
});

describe("as duas definições de tokens, cache separado (#11568)", () => {
  /**
   * Reproduz o achado do /diaria-develop 261029: implementador com 38 turnos
   * relendo um prefixo de ~180k em cache a cada turno. O harness notificou
   * 183.426 (turno final); o script gravou 5.804.716 (soma, 96,5% cache_read)
   * sem dizer que era outra definição. Transcript sintético na mesma forma.
   */
  function inflatedTranscript(turns: number): string[] {
    const lines: string[] = [];
    for (let i = 0; i < turns; i++) {
      const last = i === turns - 1;
      const ts = new Date(Date.parse("2026-10-29T01:40:00.000Z") + i * 10_000).toISOString();
      const line = assistantLine({
        id: `m${i}`,
        ts,
        input: 2,
        cacheRead: 150_000 + i * 1000,
        output: 500,
        toolUseId: last ? undefined : `t${i}`,
        stopReason: last ? "end_turn" : "tool_use",
      });
      // O harness repete o mesmo usage em cada bloco da resposta.
      lines.push(line, line);
    }
    return lines;
  }

  it("summarizeTranscript separa cache_read e expõe o turno final (o número do harness)", () => {
    const s = summarizeTranscript(inflatedTranscript(38).join("\n"));
    const finalTurn = 2 + (150_000 + 37 * 1000) + 500;
    let cacheRead = 0;
    for (let i = 0; i < 38; i++) cacheRead += 150_000 + i * 1000;
    assert.equal(s.finalTurnTokens, finalTurn);
    assert.equal(s.cacheReadTokens, cacheRead);
    assert.equal(s.tokens, cacheRead + 38 * 502);
    // A soma inflada que motivou a issue: ~30× o turno final.
    assert.ok((s.tokens as number) / finalTurn > 25, `razão soma/final = ${(s.tokens as number) / finalTurn}`);
  });

  it("evento gravado leva as duas definições + cache separado, e a invariante fecha", () => {
    const root = mkdtempSync(join(tmpdir(), "subagent-usage-metrics-11568-"));
    const home = makeSession(root, [
      { id: "impl", agentType: "dev-implementador", description: "Implement #11205 items 6/7", lines: inflatedTranscript(38) },
    ]);
    const outcome = collectSubagentMetrics({ edition: "261029", sessionId: SESSION, rootDir: root, homeDir: home, nowMs: NOW + 30 * 86_400_000 });
    assert.equal(outcome.status, "ok");
    if (outcome.status !== "ok") return;
    const ev = outcome.events.find((e) => e.details.agent_id === "impl");
    assert.ok(ev);
    const d = ev.details;
    assert.equal(d.tokens_definition, "sum_all_turns_incl_cache_read");
    assert.equal(d.final_turn_tokens, 2 + 187_000 + 500);
    assert.equal(typeof d.cache_read_tokens, "number");
    assert.equal(typeof d.uncached_tokens, "number");
    assert.equal((d.uncached_tokens as number) + (d.cache_read_tokens as number), d.subagent_tokens);
    assert.equal(d.uncached_tokens, 38 * 502);
  });

  it("sem usage: nenhum campo de breakdown (tokens null continua o sinal)", () => {
    const s = summarizeTranscript(JSON.stringify({ type: "user", timestamp: "2026-10-18T18:00:00.000Z" }));
    assert.equal(s.cacheReadTokens, null);
    assert.equal(s.finalTurnTokens, null);
    const { events } = planEvents([{ agentId: "x", meta: { agentType: "dev-implementador", description: "#1" }, summary: s }], [], "261029", undefined, NOW);
    assert.equal(events[0].details.subagent_tokens, null);
    assert.equal("final_turn_tokens" in events[0].details, false);
    assert.equal("tokens_definition" in events[0].details, false);
  });
});

describe("modelos usados pelo subagente (#15047)", () => {
  // Cenário da issue: o commit do fixer da PR #14970 saiu assinado Sonnet 5.5
  // com o `dev-fixer` pinado em Opus, e o `subagent_metrics` só tinha o
  // `agent_type` — não dava para saber em que modelo o subagente rodou.
  function lineWithModel(id: string, ts: string, model: string, stopReason: string | null = null): string {
    const obj = JSON.parse(assistantLine({ id, ts, input: 10, stopReason })) as { message: { model: string } };
    obj.message.model = model;
    return JSON.stringify(obj);
  }

  it("summarizeTranscript coleta o conjunto ordenado de message.model, sem <synthetic>", () => {
    const s = summarizeTranscript(
      [
        lineWithModel("m1", "2026-12-06T10:00:00.000Z", "claude-sonnet-5-5"),
        lineWithModel("m2", "2026-12-06T10:00:01.000Z", "claude-opus-5-5"),
        lineWithModel("m3", "2026-12-06T10:00:02.000Z", "claude-sonnet-5-5"),
        lineWithModel("m4", "2026-12-06T10:00:03.000Z", "<synthetic>", "end_turn"),
      ].join("\n"),
    );
    assert.deepEqual(s.models, ["claude-opus-5-5", "claude-sonnet-5-5"]);
  });

  it("subagent_metrics de um dev-fixer pinado em Opus expõe o Sonnet que de fato respondeu", () => {
    const s = summarizeTranscript(lineWithModel("f1", "2026-12-06T10:00:00.000Z", "claude-sonnet-5-5", "end_turn"));
    const { events } = planEvents(
      [{ agentId: "fx", meta: { agentType: "dev-fixer", description: "Fixer PR #14970" }, summary: s }],
      [],
      "261206d",
      undefined,
      NOW,
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].details.agent_type, "dev-fixer");
    assert.deepEqual(events[0].details.models, ["claude-sonnet-5-5"]);
  });

  it("transcript sem message.model: models vazio; registro legado sem o campo não ganha a chave", () => {
    const s = summarizeTranscript(JSON.stringify({ type: "user", timestamp: "2026-10-18T18:00:00.000Z" }));
    assert.deepEqual(s.models, []);
    const { events } = planEvents([record("leg", "dev-implementador", "Implementar #1", 5)], [], "261206", undefined, NOW);
    assert.equal("models" in events[0].details, false);
  });
});

// #17024: entrega por SubagentHandback termina em tool_use, nunca em end_turn.
describe("subagent-usage-metrics: SubagentHandback encerra o subagente (#17024)", () => {
  const at = "2026-12-24T12:00:00.000Z";
  const call = {
    type: "assistant",
    timestamp: at,
    message: {
      id: "m1",
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 5 },
      content: [{ type: "tool_use", id: "h1", name: "SubagentHandback", input: {} }],
    },
  };
  const result = (isError?: boolean) => ({
    type: "user",
    timestamp: at,
    message: { content: [{ type: "tool_result", tool_use_id: "h1", ...(isError ? { is_error: true } : {}) }] },
  });
  const jsonl = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n");
  const record = (content: string) => ({
    agentId: "a1",
    meta: { agentType: "dev-implementador", description: "Implementar #17024" },
    summary: summarizeTranscript(content),
  });

  it("handback aceito é emitido logo, com o custo", () => {
    const plan = planEvents([record(jsonl(call, result()))], [], "261224", undefined, Date.parse(at) + 60_000);
    assert.equal(plan.inFlight, 0);
    assert.equal(plan.events.length, 1);
    assert.equal(plan.events[0].details.subagent_tokens, 15);
    assert.equal(plan.events[0].details.finished, undefined);
  });

  it("handback recusado, sem resposta, ou seguido de retomada segue em voo, com o motivo", () => {
    const resumed = { type: "user", timestamp: at, message: { content: "continue" } };
    const newTurn = { type: "assistant", timestamp: at, message: { id: "m2", stop_reason: "tool_use", content: [] } };
    for (const content of [jsonl(call), jsonl(call, result(true)), jsonl(call, result(), resumed), jsonl(call, result(), newTurn)]) {
      const plan = planEvents([record(content)], [], "261224", undefined, Date.parse(at) + 5 * 60_000);
      assert.equal(plan.events.length, 0);
      assert.equal(plan.inFlight, 1);
      assert.deepEqual(plan.pending, [
        {
          agent_id: "a1",
          unidade: "#17024",
          agent_type: "dev-implementador",
          reason: "sem end_turn nem SubagentHandback; última atividade há 5 min",
        },
      ]);
    }
  });
});

describe("review de várias PRs (#17272)", () => {
  const plural = "Review das PRs #17216 #17218 #17220";

  it("plural gera fleet_review_metrics com todas as PRs", () => {
    assert.equal(classifySubagent({ agentType: "dev-revisor", description: plural }).message, FLEET_REVIEW_METRICS_MESSAGE);
    assert.deepEqual(extractRefs(plural), { issues: [], prs: [17216, 17218, 17220] });
    for (const d of ["Review PRs #1, #2 e #3", "Review PR #1 + #2 + #3", "Review PRs 1, 0002"]) {
      assert.equal(classifySubagent({ agentType: "dev-revisor", description: d }).message, FLEET_REVIEW_METRICS_MESSAGE);
    }
    assert.deepEqual(extractRefs("Review PRs #1, #2 e #3"), { issues: [], prs: [1, 2, 3] });
    assert.deepEqual(extractRefs("Review PR #1 + #2 (#9)"), { issues: [9], prs: [1, 2] });
    assert.deepEqual(extractRefs("Review PRs 17216, 17218"), { issues: [], prs: [17216, 17218] });
  });

  it("consolidado sai com depth 0 depois de um review de várias PRs", () => {
    const { events } = planEvents(
      [
        record("f1", "dev-revisor", plural, 10, "2026-10-18T18:00:00.000Z"),
        record("c1", "dev-revisor", "Review consolidado pós-rodada", 20, "2026-10-18T19:00:00.000Z"),
      ],
      [],
      "261018",
      undefined,
      NOW,
    );
    assert.deepEqual(
      events.map((e) => [e.message, e.details.depth ?? null]),
      [[FLEET_REVIEW_METRICS_MESSAGE, null], [REVIEW_METRICS_MESSAGE, 0]],
    );
    assert.deepEqual(events[0].details.prs, [17216, 17218, 17220]);
  });
});

describe("review por PR sem a palavra PR (#17279)", () => {
  const classe = (description: string) => classifySubagent({ agentType: "dev-revisor", description }).message;

  it("#N ou PRs sem número, sem marca de consolidado, é review por PR", () => {
    for (const d of [
      "Re-review #17152 após fixer",
      "Review final #17154",
      "Review da #16595 (Studio e alarmes)",
      "Re-review fixer delta #17185",
      "Review das 3 PRs do contínuo no HEAD atual",
    ]) {
      assert.equal(classe(d), FLEET_REVIEW_METRICS_MESSAGE, d);
    }
  });

  it("marca de consolidado vence #N e PRs sem número", () => {
    for (const d of [
      "Review consolidado da #17291",
      "Review consolidado das PRs da rodada",
      "Review pós-rodada #1 #2",
      "Review 1.5b do fix #9",
      "Review 1.5x #9",
      "Consolidated review of #9",
      "Review consolidado overnight 261209",
      "Review das claims",
    ]) {
      assert.equal(classe(d), REVIEW_METRICS_MESSAGE, d);
    }
  });

  it("lista com ', e' e ';' captura todos os números; tamanho de diff não é PR", () => {
    assert.deepEqual(extractRefs("Review PRs #1, #2, e #3"), { issues: [], prs: [1, 2, 3] });
    assert.deepEqual(extractRefs("Review PRs #1; #2"), { issues: [], prs: [1, 2] });
    assert.deepEqual(extractRefs("Review PR #17277 1500 linhas"), { issues: [], prs: [17277] });
    assert.deepEqual(extractRefs("Review PR #17277, 2000 adições"), { issues: [], prs: [17277] });
  });
});

describe("anexo herdado antes do prompt (#17969)", () => {
  const INHERITED = JSON.stringify({ type: "attachment", timestamp: "2026-12-30T04:02:13.948Z" });
  const transcript = (start: string, end: string) =>
    [
      INHERITED,
      JSON.stringify({ type: "user", timestamp: start }),
      assistantLine({ id: `m-${start}`, ts: end, stopReason: "end_turn" }),
    ].join("\n");

  it("o início é a 1ª linha user/assistant, não o attachment", () => {
    const s = summarizeTranscript(transcript("2026-12-30T05:30:54.256Z", "2026-12-30T05:32:21.453Z"));
    assert.equal(s.firstTimestamp, "2026-12-30T05:30:54.256Z");
    assert.equal(s.lastTimestamp, "2026-12-30T05:32:21.453Z");
  });

  it("duração e depth dos reviews seguem o despacho, não o horário herdado", () => {
    // Os ids ordenam ao contrário da cronologia: com o horário herdado, o empate
    // caía no id e a mini-rodada 2 saía com depth 0.
    const reviewers: [string, string, string, string][] = [
      ["a732", "Revisão da mini-rodada 2", "2026-12-30T05:30:54.000Z", "2026-12-30T05:32:21.000Z"],
      ["a954", "Revisão da mini-rodada 1", "2026-12-30T05:11:50.000Z", "2026-12-30T05:13:00.000Z"],
      ["acd2", "Revisão consolidada da rodada 261230", "2026-12-30T04:53:20.000Z", "2026-12-30T04:55:50.000Z"],
    ];
    const root = mkdtempSync(join(tmpdir(), "subagent-17969-"));
    const home = makeSession(
      root,
      reviewers.map(([id, description, start, end]) => ({
        id,
        agentType: "pr-review-toolkit:code-reviewer",
        description,
        lines: [transcript(start, end)],
      })),
    );
    const records = readSessionSubagents(join(home, ".claude", "projects", encodeProjectDirName(root)), SESSION);
    const { events } = planEvents(records, [], "261230", undefined, Date.parse("2026-12-30T12:00:00.000Z"), SESSION);
    const byId = new Map(events.map((e) => [e.details.agent_id, e.details]));
    assert.equal(byId.get("acd2")?.depth, 0);
    assert.equal(byId.get("a954")?.depth, 1);
    assert.equal(byId.get("a732")?.depth, 2);
    assert.equal(byId.get("a732")?.duration_ms, 87_000);
  });
});
