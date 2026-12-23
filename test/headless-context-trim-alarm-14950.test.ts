/**
 * test/headless-context-trim-alarm-14950.test.ts (#14950)
 *
 * Regressão do guard do 1º turno do overnight agendado (#14930): antes do
 * #14950 o veredito só escrevia uma linha no log da cadeia — conector
 * claude.ai de volta, 1º turno acima do teto ou medição impossível passavam
 * com exit 0 e sem issue. Aqui:
 *   1. os achados de alarme (`firstTurnAlarmFindings`) e os fingerprints não
 *      medidos, puros;
 *   2. o runner da cadeia sai `EXIT_FIRST_TURN_CONTEXT_ALARM` (só conector/plugin) e entrega os
 *      achados à reconciliação de issue, com a precedência certa;
 *   3. a reconciliação real (`defaultReconcileFirstTurnAlarm`) com `gh` falso:
 *      cria a issue, grava o estado e não fecha por ausência não medida;
 *   4. o corte nos `claude -p` do contínuo (`hermes/scripts`), com paridade
 *      do `--settings` do shell contra o lado TS.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FIRST_TURN_ALARM_CHECK,
  FIRST_TURN_ALARM_FINGERPRINTS as FP,
  KNOWN_SYNCED_PLUGINS,
  OVERNIGHT_FIRST_TURN_CEILING,
  buildHeadlessTrimSettings,
  firstTurnAlarmFindings,
  firstTurnUnmeasuredFingerprints,
  parseFirstTurnContext,
  type FirstTurnContext,
} from "../scripts/lib/headless-context-trim.ts";
import { ALARM_ACTION_LABEL, type AlarmFinding, type GhRunFn } from "../scripts/lib/alarm-issues.ts";
import {
  DAILY_REVIEW_SCRIPT,
  EXIT_FIRST_TURN_CONTEXT_ALARM,
  EXIT_OVERNIGHT_FAILED,
  FIRST_TURN_ALARM_STATE_REL,
  chainExitCode,
  defaultReconcileFirstTurnAlarm,
  main,
  type NightlyChainDeps,
} from "../scripts/overnight/run-nightly-chain.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function ctx(over: Partial<FirstTurnContext> = {}): FirstTurnContext {
  return { tokens: 72_000, mcpServers: ["clarice", "kit"], plugins: ["diaria@local"], toolCount: 123, initSeen: true, ...over };
}

const ok = { ceiling: OVERNIGHT_FIRST_TURN_CEILING, sessionFailed: false };

describe("#14950 — achados de alarme do guard do 1º turno", () => {
  it("corte de pé e 1º turno abaixo do teto: nenhum achado", () => {
    assert.deepEqual(firstTurnAlarmFindings(ctx(), ok), []);
  });

  it("1º turno acima do teto vira achado `teto`, família estado, alarm-acao", () => {
    const over = OVERNIGHT_FIRST_TURN_CEILING + 10_000;
    const f = firstTurnAlarmFindings(ctx({ tokens: over }), ok);
    assert.deepEqual(f.map((x) => x.fingerprint), [FP.ceiling]);
    assert.equal(f[0].check, FIRST_TURN_ALARM_CHECK);
    assert.equal(f[0].family, "estado");
    assert.ok(f[0].labels?.includes(ALARM_ACTION_LABEL));
    assert.match(f[0].body, new RegExp(String(over)));
  });

  it("o fingerprint não carrega o valor medido (uma issue só, noite após noite)", () => {
    const a = firstTurnAlarmFindings(ctx({ tokens: OVERNIGHT_FIRST_TURN_CEILING + 1_000 }), ok)[0];
    const b = firstTurnAlarmFindings(ctx({ tokens: OVERNIGHT_FIRST_TURN_CEILING + 80_000 }), ok)[0];
    assert.equal(a.fingerprint, b.fingerprint);
  });

  it("conector claude.ai e plugin @synced no init viram achados próprios", () => {
    const f = firstTurnAlarmFindings(
      ctx({ mcpServers: ["kit", "claude.ai Gmail"], plugins: ["marketing@synced", "diaria@local"] }),
      ok,
    );
    assert.deepEqual(f.map((x) => x.fingerprint), [FP.connectors, FP.plugins]);
    assert.match(f[0].body, /claude\.ai Gmail/);
    assert.match(f[1].body, /marketing@synced/);
  });

  it("sem evento assistant numa sessão que terminou: achado `sem-medicao`", () => {
    assert.deepEqual(firstTurnAlarmFindings(ctx({ tokens: null }), ok).map((x) => x.fingerprint), [FP.unmeasured]);
  });

  it("sessão que falhou: sem `sem-medicao` (a falha já alarma por outro exit)", () => {
    assert.deepEqual(firstTurnAlarmFindings(ctx({ tokens: null }), { ...ok, sessionFailed: true }), []);
  });

  it("fingerprints não medidos: teto sem 1º turno, conectores/plugins sem init", () => {
    assert.deepEqual(firstTurnUnmeasuredFingerprints(ctx(), { sessionFailed: false }), []);
    assert.deepEqual(firstTurnUnmeasuredFingerprints(ctx({ tokens: null }), { sessionFailed: false }), [FP.ceiling]);
    assert.deepEqual(
      firstTurnUnmeasuredFingerprints(ctx({ tokens: null, initSeen: false }), { sessionFailed: true }),
      [FP.ceiling, FP.unmeasured, FP.connectors, FP.plugins],
    );
  });

  it("parseFirstTurnContext marca initSeen", () => {
    assert.equal(parseFirstTurnContext("").initSeen, false);
    assert.equal(parseFirstTurnContext(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [] })).initSeen, true);
  });
});

// ─── Runner da cadeia ────────────────────────────────────────────────────────

const ev = (o: unknown) => JSON.stringify(o);
const init = (mcp: string[], plugins: string[] = []) =>
  ev({ type: "system", subtype: "init", mcp_servers: mcp.map((name) => ({ name })), plugins: plugins.map((source) => ({ source })), tools: [] });
const assistant = (tokens: number) =>
  ev({ type: "assistant", message: { usage: { input_tokens: tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } });
const result = ev({ type: "result", subtype: "success", is_error: false, num_turns: 3, duration_ms: 1000, result: "Fila vazia." });

function runChain(overnightStdout: string, opts: { status?: number; reconcileThrows?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "nightly-chain-14950-"));
  mkdirSync(join(root, "hermes", "scripts"), { recursive: true });
  writeFileSync(join(root, DAILY_REVIEW_SCRIPT), "#!/usr/bin/env bash\nexit 0\n");
  const logs: string[] = [];
  const reconciled: { findings: AlarmFinding[]; unmeasured: string[] }[] = [];
  const deps: NightlyChainDeps = {
    spawn: ((cmd: string) => {
      if (cmd === "bash") return { pid: 1, output: [], stdout: "", stderr: "[daily-review] concluído", status: 0, signal: null };
      return { pid: 1, output: [], stdout: overnightStdout, stderr: "", status: opts.status ?? 0, signal: null };
    }) as unknown as NightlyChainDeps["spawn"],
    resolveClaudeBin: () => "/opt/claude",
    hasActiveOvernight: () => false,
    env: { PATH: "/usr/bin:/bin" },
    log: (l) => logs.push(l),
    reconcileFirstTurnAlarm: (_root, findings, unmeasured) => {
      if (opts.reconcileThrows) throw new Error("gh caiu");
      reconciled.push({ findings, unmeasured });
      return findings.map((f) => `overnight: alarme do 1º turno (${f.fingerprint}) — issue #1 (created) url`);
    },
  };
  const code = main(root, deps);
  return { code, logs, reconciled };
}

describe("#14950 — a cadeia sai com exit de alarme e entrega os achados", () => {
  it("corte ok: exit 0, reconciliação chamada sem achados (fecha issue antiga)", () => {
    const r = runChain([init(["kit"]), assistant(72_000), result].join("\n"));
    assert.equal(r.code, 0);
    assert.equal(r.reconciled.length, 1);
    assert.deepEqual(r.reconciled[0].findings, []);
    assert.deepEqual(r.reconciled[0].unmeasured, []);
  });

  it("conector claude.ai de volta: exit 8 e achado `conectores` na reconciliação", () => {
    const r = runChain([init(["kit", "claude.ai Gmail"]), assistant(72_000), result].join("\n"));
    assert.equal(r.code, EXIT_FIRST_TURN_CONTEXT_ALARM);
    assert.deepEqual(r.reconciled[0].findings.map((f) => f.fingerprint), [FP.connectors]);
    assert.ok(r.logs.some((l) => /alarme do 1º turno \(conectores\) — issue #1/.test(l)));
  });

  it("1º turno acima do teto (estimado): só a issue `teto`, exit 0", () => {
    const r = runChain([init(["kit"]), assistant(OVERNIGHT_FIRST_TURN_CEILING + 1), result].join("\n"));
    assert.equal(r.code, 0);
    assert.deepEqual(r.reconciled[0].findings.map((f) => f.fingerprint), [FP.ceiling]);
  });

  it("plugin `@synced` de volta: exit 8", () => {
    const r = runChain([init(["kit"], ["cc-plugin-easel@synced"]), assistant(72_000), result].join("\n"));
    assert.equal(r.code, EXIT_FIRST_TURN_CONTEXT_ALARM);
    assert.deepEqual(r.reconciled[0].findings.map((f) => f.fingerprint), [FP.plugins]);
  });

  it("teto + conector: exit 8 pelo conector", () => {
    const r = runChain([init(["claude.ai Gmail"]), assistant(OVERNIGHT_FIRST_TURN_CEILING + 1), result].join("\n"));
    assert.equal(r.code, EXIT_FIRST_TURN_CONTEXT_ALARM);
    assert.deepEqual(r.reconciled[0].findings.map((f) => f.fingerprint).sort(), [FP.ceiling, FP.connectors].sort());
  });

  it("exit 0 com result is_error e sem assistant: exit 2, sem issue `sem-medicao` duplicada", () => {
    const errResult = ev({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, duration_ms: 10, result: "" });
    const r = runChain([init(["kit"]), errResult].join("\n"));
    assert.equal(r.code, EXIT_OVERNIGHT_FAILED);
    assert.deepEqual(r.reconciled[0].findings, []);
    assert.ok(r.reconciled[0].unmeasured.includes(FP.unmeasured));
  });

  it("sem evento assistant: issue `sem-medicao`, exit inalterado", () => {
    const r = runChain([init(["kit"]), result].join("\n"));
    assert.equal(r.code, 0);
    assert.deepEqual(r.reconciled[0].findings.map((f) => f.fingerprint), [FP.unmeasured]);
    assert.deepEqual(r.reconciled[0].unmeasured, [FP.ceiling]);
  });

  it("overnight falhou: exit 2 vence o alarme do 1º turno", () => {
    const r = runChain([init(["claude.ai Gmail"]), assistant(72_000)].join("\n"), { status: 1 });
    assert.equal(r.code, EXIT_OVERNIGHT_FAILED);
    assert.deepEqual(r.reconciled[0].findings.map((f) => f.fingerprint), [FP.connectors]);
  });

  it("reconciliação que lança vira linha no log; o exit de alarme segue", () => {
    const r = runChain([init(["claude.ai Gmail"]), assistant(72_000), result].join("\n"), { reconcileThrows: true });
    assert.equal(r.code, EXIT_FIRST_TURN_CONTEXT_ALARM);
    assert.ok(r.logs.some((l) => /reconciliação de issue falhou \(gh caiu\)/.test(l)));
  });

  it("chainExitCode: alarme do 1º turno tem a precedência mais baixa", () => {
    assert.equal(chainExitCode("ok", { status: "ok", exitCode: 0, contextAlarm: true }), EXIT_FIRST_TURN_CONTEXT_ALARM);
    assert.equal(chainExitCode("ok", { status: "ok", exitCode: 0 }), 0);
    assert.notEqual(chainExitCode("failed", { status: "ok", exitCode: 0, contextAlarm: true }), EXIT_FIRST_TURN_CONTEXT_ALARM);
  });
});

// ─── Reconciliação real com gh falso ─────────────────────────────────────────

function fakeGh(): { run: GhRunFn; calls: string[][] } {
  const calls: string[][] = [];
  const run: GhRunFn = (args) => {
    calls.push(args);
    const [a, b] = args;
    if (a === "issue" && b === "list") return { status: 0, stdout: "[]", stderr: "" };
    if (a === "issue" && b === "create") return { status: 0, stdout: "https://github.com/o/r/issues/777\n", stderr: "" };
    if (a === "issue" && b === "view") return { status: 0, stdout: JSON.stringify({ state: "OPEN", number: 777, url: "https://github.com/o/r/issues/777" }), stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

describe("#14950 — defaultReconcileFirstTurnAlarm (alarm-issues.ts)", () => {
  it("cria a issue, grava o estado em data/, e ausência não medida não comenta nem fecha", () => {
    const root = mkdtempSync(join(tmpdir(), "first-turn-alarm-14950-"));
    const gh = fakeGh();
    const finding = firstTurnAlarmFindings(ctx({ mcpServers: ["claude.ai Gmail"] }), ok);
    const lines = defaultReconcileFirstTurnAlarm(root, finding, [], gh.run);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /issue #777 \(created\)/);
    const create = gh.calls.find((c) => c[0] === "issue" && c[1] === "create");
    assert.ok(create, "gh issue create não foi chamado");
    assert.match(create!.join(" "), /alarm-acao/);
    const statePath = join(root, "data", ...FIRST_TURN_ALARM_STATE_REL.split("/"));
    assert.ok(existsSync(statePath));
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(state[`${FIRST_TURN_ALARM_CHECK}:${FP.connectors}`].issueNumber, 777);

    // Noite seguinte sem init (conectores não medidos): a issue fica congelada.
    gh.calls.length = 0;
    defaultReconcileFirstTurnAlarm(root, [], [FP.connectors, FP.plugins], gh.run);
    assert.equal(gh.calls.filter((c) => c[1] === "comment" || c[1] === "close").length, 0);

    // Noite medida sem o problema: comenta "não reproduz mais" (1º passo do auto-close).
    defaultReconcileFirstTurnAlarm(root, [], [], gh.run);
    assert.ok(gh.calls.some((c) => c[0] === "issue" && c[1] === "comment"));
  });
});

// ─── Corte nos `claude -p` do contínuo ───────────────────────────────────────

const HERMES = join(ROOT, "hermes", "scripts");

/** Comandos lógicos (linhas de continuação juntadas) que executam `claude -p`. */
function claudePInvocations(file: string): { line: number; command: string; before: string }[] {
  const lines = readFileSync(file, "utf8").split("\n");
  const out: { line: number; command: string; before: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trimStart().startsWith("#")) continue;
    if (!/(^|[\s|(])claude -p(\s|\\|$)/.test(lines[i])) continue;
    let start = i;
    while (start > 0 && lines[start - 1].trimEnd().endsWith("\\")) start--;
    let end = i;
    while (end < lines.length - 1 && lines[end].trimEnd().endsWith("\\")) end++;
    out.push({ line: i + 1, command: lines.slice(start, end + 1).join("\n"), before: lines.slice(Math.max(0, start - 25), start).join("\n") });
  }
  return out;
}

describe("#14950 — o contínuo corta conectores e plugins só no spawn", () => {
  it("HEADLESS_TRIM_SETTINGS_JSON do shell = buildHeadlessTrimSettings(KNOWN_SYNCED_PLUGINS)", () => {
    const sh = readFileSync(join(HERMES, "lib", "headless-context-trim.sh"), "utf8");
    const m = sh.match(/^HEADLESS_TRIM_SETTINGS_JSON='([^']+)'$/m);
    assert.ok(m, "HEADLESS_TRIM_SETTINGS_JSON não encontrado no shell");
    assert.deepEqual(JSON.parse(m![1]), JSON.parse(buildHeadlessTrimSettings({ syncedPlugins: KNOWN_SYNCED_PLUGINS })));
  });

  for (const name of ["claude-delegate.sh", "continuo-pr-review.sh"]) {
    const file = join(HERMES, name);
    const invs = claudePInvocations(file);

    it(`${name}: tem call site de claude -p (sanidade do parser)`, () => {
      assert.ok(invs.length >= 1);
    });

    for (const inv of invs) {
      it(`${name}:${inv.line}: --settings de plugins e ENABLE_CLAUDEAI_MCP_SERVERS=false no spawn`, () => {
        // #16366: no review, o --settings vai dentro de REVIEW_SESSION_FLAGS
        // (paridade do corte em review-session-restricted-16366.test.ts).
        assert.match(inv.command, /--settings "\$HEADLESS_TRIM_SETTINGS_JSON"|"\$\{REVIEW_SESSION_FLAGS\[@\]\}"/);
        const inCommand = /\bENABLE_CLAUDEAI_MCP_SERVERS=false\b/.test(inv.command);
        // `export` dentro do subshell do elo (indentado, nunca no topo do script).
        const inSubshell = /^\s+export ENABLE_CLAUDEAI_MCP_SERVERS=false\b/m.test(inv.before);
        assert.ok(inCommand || inSubshell, `sem ENABLE_CLAUDEAI_MCP_SERVERS=false no spawn:\n${inv.command}`);
      });
    }

    it(`${name}: dá source no lib e nunca exporta ENABLE_CLAUDEAI_MCP_SERVERS no topo do script`, () => {
      const text = readFileSync(file, "utf8");
      assert.match(text, /^source .*\/lib\/(headless-context-trim|review-session)\.sh"$/m);
      assert.doesNotMatch(text, /^export ENABLE_CLAUDEAI_MCP_SERVERS/m);
    });
  }
});
