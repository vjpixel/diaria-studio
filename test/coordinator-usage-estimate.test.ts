/**
 * test/coordinator-usage-estimate.test.ts (#6634)
 *
 * Cobre `scripts/coordinator-usage-estimate.ts` — a implementação do fallback
 * `context_size_proxy` do contrato `coordinator_tokens_estimate` (#3453 Rec
 * 1/#4815). Antes deste script, o evento saiu `unavailable` em 9/9 ocorrências
 * reais porque derivar o usage da PRÓPRIA sessão coordenadora não é possível
 * por tool call — só pelo transcript local. Fixture de transcript em tmpdir
 * (mesmo padrão de `test/aggregate-session-tokens.test.ts`) — nunca toca
 * `~/.claude/projects/` real nem `data/run-log.jsonl` de produção.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  computeCheckpointDelta,
  lastCoordinatorCumulativeBase,
  decideEstimate,
  estimateToDetails,
  estimateCoordinatorUsage,
  COORDINATOR_ESTIMATE_MESSAGE,
} from "../scripts/coordinator-usage-estimate.ts";
import { encodeProjectDirName } from "../scripts/lib/session-transcript.ts";

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "coordinator-usage-estimate-"));
}

/** Grava um transcript mínimo com `usage` real no formato que o harness escreve. */
function writeTranscript(root: string, sessionId: string, turns: { input: number; cacheRead: number; output: number; timestamp?: string }[]): void {
  const dir = join(root, ".claude-home", ".claude", "projects", encodeProjectDirName(root));
  mkdirSync(dir, { recursive: true });
  const lines = turns.map((t) =>
    JSON.stringify({
      type: "assistant",
      timestamp: t.timestamp ?? "2026-01-01T12:00:00.000Z",
      isSidechain: false,
      message: {
        model: "claude-sonnet-5",
        usage: {
          input_tokens: t.input,
          output_tokens: t.output,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: t.cacheRead,
        },
      },
    }),
  );
  writeFileSync(join(dir, `${sessionId}.jsonl`), lines.join("\n") + "\n", "utf8");
}

function writeRunLog(root: string, events: unknown[]): void {
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, "data", "run-log.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
}

describe("computeCheckpointDelta (#6634 — delta, não cumulativo: o aggregate SOMA eventos)", () => {
  it("sem base (nenhum evento numerado ainda) → o cumulativo inteiro vira delta", () => {
    assert.equal(computeCheckpointDelta(120_000, null), 120_000);
  });
  it("com base anterior → só o trecho novo da fase", () => {
    assert.equal(computeCheckpointDelta(120_000, 40_000), 80_000);
  });
  it("cumulativo < base (sessão reiniciou entre checkpoints) → cumulativo da sessão nova, nunca negativo", () => {
    assert.equal(computeCheckpointDelta(5_000, 40_000), 5_000);
    assert.equal(computeCheckpointDelta(40_000, 40_000), 0);
  });
});

describe("lastCoordinatorCumulativeBase (#6634, #10490)", () => {
  it("pega o ÚLTIMO evento com tokens finito da mesma edition+agent; ignora outros kinds, editions e unavailable", () => {
    const lines = [
      JSON.stringify({ agent: "overnight", edition: "260901", message: COORDINATOR_ESTIMATE_MESSAGE, details: { phase: "fase_0", tokens: 10_000 } }),
      JSON.stringify({ agent: "develop", edition: "260901", message: COORDINATOR_ESTIMATE_MESSAGE, details: { phase: "fase_0", tokens: 999_999 } }),
      JSON.stringify({ agent: "overnight", edition: "260901", message: COORDINATOR_ESTIMATE_MESSAGE, details: { phase: "fase_1", tokens: null, source: "unavailable" } }),
      JSON.stringify({ agent: "overnight", edition: "260902", message: COORDINATOR_ESTIMATE_MESSAGE, details: { phase: "fase_0", tokens: 888_888 } }),
      JSON.stringify({ agent: "overnight", edition: "260901", message: "subagent_metrics", details: { subagent_tokens: 123 } }),
      "linha truncada {",
    ];
    assert.equal(lastCoordinatorCumulativeBase(lines, "260901", "overnight"), 10_000);
    assert.equal(lastCoordinatorCumulativeBase(lines, "260901", "develop"), 999_999);
    assert.equal(lastCoordinatorCumulativeBase(lines, "260903", "overnight"), null);
  });

  it("#10490: a base é o cumulative_tokens do último evento, nunca o tokens (que é delta)", () => {
    const lines = [
      JSON.stringify({ agent: "overnight", edition: "261019", message: COORDINATOR_ESTIMATE_MESSAGE, details: { phase: "a", tokens: 100, cumulative_tokens: 100 } }),
      JSON.stringify({ agent: "overnight", edition: "261019", message: COORDINATOR_ESTIMATE_MESSAGE, details: { phase: "b", tokens: 50, cumulative_tokens: 150 } }),
    ];
    assert.equal(lastCoordinatorCumulativeBase(lines, "261019", "overnight"), 150);
  });

  it("#11164/#11217: pula o acumulado de OUTRA sessão e o legado sem session_id quando a sessão é conhecida", () => {
    const ev = (cum: number, sid?: string) =>
      JSON.stringify({
        agent: "overnight",
        edition: "261025",
        message: COORDINATOR_ESTIMATE_MESSAGE,
        details: { phase: "x", tokens: cum, cumulative_tokens: cum, ...(sid ? { session_id: sid } : {}) },
      });
    const lines = [ev(100), ev(800, "zen"), ev(5_000, "s300")];
    assert.equal(lastCoordinatorCumulativeBase(lines, "261025", "overnight", "zen"), 800);
    assert.equal(lastCoordinatorCumulativeBase(lines, "261025", "overnight", "outra"), null);
    assert.equal(lastCoordinatorCumulativeBase(lines, "261025", "overnight"), 5_000);
  });

  it("#11217: evento legado sem session_id (outra máquina, código defasado) não serve de base para sessão conhecida", () => {
    // Cenário da issue: o 300 grava cumulative 3M sem session_id; a sessão
    // nova chega ao 1º checkpoint com 4M. Base tem de ser null → delta 4M.
    const legacy = JSON.stringify({
      agent: "overnight",
      edition: "261027",
      message: COORDINATOR_ESTIMATE_MESSAGE,
      details: { phase: "x", tokens: 3_000_000, cumulative_tokens: 3_000_000 },
    });
    const base = lastCoordinatorCumulativeBase([legacy], "261027", "overnight", "nova");
    assert.equal(base, null);
    assert.equal(computeCheckpointDelta(4_000_000, base), 4_000_000);
    // Sem sessão conhecida, o legado continua sendo a única base disponível.
    assert.equal(lastCoordinatorCumulativeBase([legacy], "261027", "overnight", null), 3_000_000);
  });

  it("#10490: evento unavailable com cumulative_tokens espúrio continua ignorado", () => {
    const lines = [
      JSON.stringify({ agent: "overnight", edition: "261019", message: COORDINATOR_ESTIMATE_MESSAGE, details: { phase: "a", tokens: 100, cumulative_tokens: 100 } }),
      JSON.stringify({ agent: "overnight", edition: "261019", message: COORDINATOR_ESTIMATE_MESSAGE, details: { phase: "b", tokens: null, cumulative_tokens: 999 } }),
    ];
    assert.equal(lastCoordinatorCumulativeBase(lines, "261019", "overnight"), 100);
  });
});

describe("#10490 — 3 checkpoints: a soma dos deltas é o acumulado real", () => {
  it("acumulados 100, 150, 200 → deltas 100, 50, 50 (soma 200, não 300)", () => {
    const lines: string[] = [];
    const emitted: number[] = [];
    for (const [phase, cumulative] of [["a", 100], ["b", 150], ["c", 200]] as const) {
      const est = decideEstimate({
        sessionId: "s",
        sessionFilter: "current_session",
        usageEntries: 1,
        tokensIn: cumulative,
        tokensOut: 0,
        lastFiniteTokens: lastCoordinatorCumulativeBase(lines, "261019", "overnight"),
      });
      const details = estimateToDetails(est, phase);
      emitted.push(details.tokens as number);
      lines.push(JSON.stringify({ agent: "overnight", edition: "261019", message: COORDINATOR_ESTIMATE_MESSAGE, details }));
    }
    assert.deepEqual(emitted, [100, 50, 50]);
    assert.equal(emitted.reduce((a, b) => a + b, 0), 200);
  });
});

describe("decideEstimate (#6634 — fail-soft #6170: nunca contamina, nunca inventa zero)", () => {
  const okBase = { usageEntries: 3, tokensIn: 10_000, tokensOut: 2_000, lastFiniteTokens: null as number | null };

  it("sem session id → unavailable no_session_id", () => {
    assert.deepEqual(
      decideEstimate({ sessionId: null, sessionFilter: "all_sessions", filterReason: "no_session_id", ...okBase }),
      { status: "unavailable", reason: "no_session_id" },
    );
  });
  it("transcript da sessão não encontrado → unavailable session_file_not_found (NUNCA fallback all_sessions)", () => {
    assert.deepEqual(
      decideEstimate({ sessionId: "abc", sessionFilter: "all_sessions", filterReason: "session_file_not_found", ...okBase }),
      { status: "unavailable", reason: "session_file_not_found" },
    );
  });
  it("zero entradas de usage na janela → unavailable no_usage_entries (nunca 0 como consumo real)", () => {
    assert.deepEqual(
      decideEstimate({ sessionId: "abc", sessionFilter: "current_session", usageEntries: 0, tokensIn: 0, tokensOut: 0, lastFiniteTokens: null }),
      { status: "unavailable", reason: "no_usage_entries" },
    );
  });
  it("ok → delta desde a base, com cumulativo preservado", () => {
    const est = decideEstimate({ sessionId: "abc", sessionFilter: "current_session", ...okBase, lastFiniteTokens: 4_000 });
    assert.deepEqual(est, { status: "ok", tokens: 8_000, cumulativeTokens: 12_000, sessionId: "abc" });
  });
});

describe("estimateToDetails (#6634)", () => {
  it("ok → source context_size_proxy + cumulative_tokens", () => {
    assert.deepEqual(estimateToDetails({ status: "ok", tokens: 8_000, cumulativeTokens: 12_000, sessionId: "abc" }, "fase_0"), {
      phase: "fase_0",
      tokens: 8_000,
      source: "context_size_proxy",
      cumulative_tokens: 12_000,
      cumulative_scope: "main_thread",
      session_id: "abc",
    });
  });
  it("unavailable → tokens null + reason (a lacuna vira telemetria, não buraco)", () => {
    assert.deepEqual(estimateToDetails({ status: "unavailable", reason: "no_session_id" }, "fase_2"), {
      phase: "fase_2",
      tokens: null,
      source: "unavailable",
      reason: "no_session_id",
    });
  });
});

describe("estimateCoordinatorUsage — integração com transcript real em tmpdir (#6634)", () => {
  it("transcript presente → usage REAL somado (input+cache_read+output) e delta desde o run-log", () => {
    const root = tmpRoot();
    try {
      writeTranscript(root, "sess-1", [
        { input: 1000, cacheRead: 5000, output: 200 },
        { input: 1000, cacheRead: 5000, output: 200 },
      ]);
      writeRunLog(root, [
        { agent: "overnight", edition: "260902", message: COORDINATOR_ESTIMATE_MESSAGE, details: { phase: "fase_0", tokens: 4000, cumulative_scope: "main_thread", session_id: "sess-1" } },
      ]);
      const est = estimateCoordinatorUsage({
        edition: "260902",
        agent: "overnight",
        sessionId: "sess-1",
        rootDir: root,
        homeDir: join(root, ".claude-home"),
      });
      // cumulative = 2 turnos × (1000 in + 5000 cache_read + 200 out) = 12400;
      // delta = 12400 − 4000 (base do evento anterior da mesma rodada).
      assert.deepEqual(est, { status: "ok", tokens: 8400, cumulativeTokens: 12400, sessionId: "sess-1" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("run-log ausente → delta = cumulativo inteiro (primeiro checkpoint da rodada)", () => {
    const root = tmpRoot();
    try {
      writeTranscript(root, "sess-1", [{ input: 1000, cacheRead: 0, output: 500 }]);
      const est = estimateCoordinatorUsage({
        edition: "260902",
        agent: "develop",
        sessionId: "sess-1",
        rootDir: root,
        homeDir: join(root, ".claude-home"),
      });
      assert.deepEqual(est, { status: "ok", tokens: 1500, cumulativeTokens: 1500, sessionId: "sess-1" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #9874: rodado de um cwd diferente do da sessão (worktree, `cd`), o
  // diretório derivado do cwd não tem o transcript — antes caía em
  // session_file_not_found mesmo com o arquivo existindo em ~/.claude/projects.
  it("cwd diferente do da sessão → acha o transcript pelo session id em outro diretório de projeto (#9874)", () => {
    const root = tmpRoot();
    try {
      writeTranscript(root, "sess-wt", [{ input: 100, cacheRead: 900, output: 50 }]);
      const est = estimateCoordinatorUsage({
        edition: "260902",
        agent: "overnight",
        sessionId: "sess-wt",
        rootDir: root,
        cwd: join(root, ".claude", "worktrees", "agent-x"),
        homeDir: join(root, ".claude-home"),
      });
      assert.deepEqual(est, { status: "ok", tokens: 1050, cumulativeTokens: 1050, sessionId: "sess-wt" });
      // Outro session id sem arquivo em lugar nenhum continua unavailable — a
      // varredura casa pelo nome exato, nunca pega o transcript de outra sessão.
      assert.deepEqual(
        estimateCoordinatorUsage({
          edition: "260902",
          agent: "overnight",
          sessionId: "sess-outra",
          rootDir: root,
          cwd: join(root, ".claude", "worktrees", "agent-x"),
          homeDir: join(root, ".claude-home"),
        }),
        { status: "unavailable", reason: "session_file_not_found" },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("transcript ausente → unavailable session_file_not_found; env sem session id → no_session_id", () => {
    const root = tmpRoot();
    try {
      assert.deepEqual(
        estimateCoordinatorUsage({ edition: "260902", agent: "continuo", sessionId: "missing", rootDir: root, homeDir: join(root, ".claude-home") }),
        { status: "unavailable", reason: "session_file_not_found" },
      );
      assert.deepEqual(
        estimateCoordinatorUsage({ edition: "260902", agent: "continuo", env: {}, rootDir: root, homeDir: join(root, ".claude-home") }),
        { status: "unavailable", reason: "no_session_id" },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Self-review 1 do PR #9889: a varredura de fallback em ~/.claude/projects
  // não pode lançar se o diretório for ilegível — o script promete "NUNCA lança".
  const cannotRevokeRead = process.platform === "win32" || process.getuid?.() === 0;
  it("~/.claude/projects ilegível → unavailable session_file_not_found, sem lançar (#9874)", { skip: cannotRevokeRead }, () => {
    const root = tmpRoot();
    const projectsDir = join(root, ".claude-home", ".claude", "projects");
    mkdirSync(projectsDir, { recursive: true });
    chmodSync(projectsDir, 0o000);
    try {
      assert.deepEqual(
        estimateCoordinatorUsage({ edition: "260902", agent: "overnight", sessionId: "sess-x", rootDir: root, homeDir: join(root, ".claude-home") }),
        { status: "unavailable", reason: "session_file_not_found" },
      );
    } finally {
      chmodSync(projectsDir, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#16468 — só o thread principal; acumulado antigo não vira base", () => {
  const turn = (id: string, input: number, timestamp: string, isSidechain: boolean) =>
    JSON.stringify({
      type: "assistant",
      timestamp,
      isSidechain,
      message: { id, model: "claude-sonnet-5", usage: { input_tokens: input, output_tokens: 0 } },
    });

  /** Transcript principal (100 + 30) com `subagents/` ao lado (5000 + 7000). */
  function fixture(events: unknown[]) {
    const root = tmpRoot();
    const dir = join(root, ".claude-home", ".claude", "projects", encodeProjectDirName(root));
    mkdirSync(join(dir, "s", "subagents"), { recursive: true });
    writeFileSync(join(dir, "s.jsonl"), [turn("m1", 100, "2026-01-01T10:00:00.000Z", false), turn("m2", 30, "2026-01-01T12:00:00.000Z", false)].join("\n"));
    writeFileSync(join(dir, "s", "subagents", "agent-a.jsonl"), [turn("a1", 5000, "2026-01-01T10:00:00.000Z", true), turn("a2", 7000, "2026-01-01T12:00:00.000Z", true)].join("\n"));
    if (events.length) writeRunLog(root, events);
    return root;
  }
  const estimate = (root: string) => {
    try {
      return estimateCoordinatorUsage({ edition: "260902", agent: "overnight", sessionId: "s", rootDir: root, homeDir: join(root, ".claude-home") });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const event = (details: Record<string, unknown>, timestamp = "2026-01-01T11:00:00.000Z") => ({
    timestamp,
    agent: "overnight",
    edition: "260902",
    message: COORDINATOR_ESTIMATE_MESSAGE,
    details: { phase: "x", session_id: "s", ...details },
  });

  it("subagents/ ao lado do transcript principal não entra na soma", () => {
    assert.deepEqual(estimate(fixture([])), { status: "ok", tokens: 130, cumulativeTokens: 130, sessionId: "s" });
  });

  it("evento antigo (com subagentes): delta = thread principal desde a hora dele, sem salto", () => {
    // Antigo gravou 5100 (100 principal + 5000 de subagente).
    const est = estimate(fixture([event({ tokens: 5100, cumulative_tokens: 5100 })]));
    assert.deepEqual(est, { status: "ok", tokens: 30, cumulativeTokens: 130, sessionId: "s" });
  });

  it("evento antigo menor que o acumulado principal também não vira base", () => {
    const est = estimate(fixture([event({ tokens: 40, cumulative_tokens: 40 })]));
    assert.deepEqual(est, { status: "ok", tokens: 30, cumulativeTokens: 130, sessionId: "s" });
  });

  it("evento antigo sem timestamp: delta 0, nunca a sessão inteira de novo", () => {
    const est = estimate(fixture([{ ...event({ tokens: 5100, cumulative_tokens: 5100 }), timestamp: undefined }]));
    assert.deepEqual(est, { status: "ok", tokens: 0, cumulativeTokens: 130, sessionId: "s" });
  });

  it("evento novo (main_thread) é a base", () => {
    const est = estimate(fixture([event({ tokens: 90, cumulative_tokens: 90, cumulative_scope: "main_thread" })]));
    assert.deepEqual(est, { status: "ok", tokens: 40, cumulativeTokens: 130, sessionId: "s" });
  });
});

describe("#16586 — a estimativa lê só a sessão alvo", () => {
  it("outra sessão do diretório não é varrida e o valor não muda", () => {
    const root = tmpRoot();
    const errors: string[] = [];
    const original = console.error;
    try {
      writeTranscript(root, "alvo", [{ input: 10, cacheRead: 100, output: 5 }]);
      writeTranscript(root, "outra", [{ input: 999, cacheRead: 999, output: 999 }]);
      // `subagents` como ARQUIVO: quem varrer a outra sessão loga a falha do readdir.
      const dir = join(root, ".claude-home", ".claude", "projects", encodeProjectDirName(root));
      mkdirSync(join(dir, "outra"));
      writeFileSync(join(dir, "outra", "subagents"), "x");
      console.error = (...args: unknown[]) => void errors.push(args.join(" "));
      const est = estimateCoordinatorUsage({ edition: "260902", agent: "develop", sessionId: "alvo", rootDir: root, homeDir: join(root, ".claude-home") });
      assert.deepEqual(est, { status: "ok", tokens: 115, cumulativeTokens: 115, sessionId: "alvo" });
      assert.deepEqual(errors, []);
    } finally {
      console.error = original;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
