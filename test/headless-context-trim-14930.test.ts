/**
 * #14930 — corte do contexto fixo dos spawns headless do `claude` no 300.
 *
 * Trava: (1) o overnight agendado nasce sem conectores claude.ai (env) e sem
 * plugins sincronizados (`--settings`), sem perder o filtro de auth da API
 * (#5608); (2) os stages da edição desligam só os plugins sincronizados e os
 * conectores que o editor apontou, nunca o Gmail; (3) o guard do 1º turno
 * avisa acima do teto e quando o corte regride.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DISABLE_CLAUDEAI_CONNECTORS_ENV,
  EDITION_DENIED_CONNECTORS,
  KNOWN_SYNCED_PLUGINS,
  OVERNIGHT_FIRST_TURN_CEILING,
  buildHeadlessTrimSettings,
  evaluateFirstTurnContext,
  listSyncedPluginNames,
  parseFirstTurnContext,
  type SyncedPluginFs,
} from "../scripts/lib/headless-context-trim.ts";
import {
  buildOvernightClaudeArgs,
  buildOvernightEnv,
  buildReviewEnv,
  main,
  type NightlyChainDeps,
} from "../scripts/overnight/run-nightly-chain.ts";
import { runEditionStages } from "../scripts/lib/edition-stage-runner.ts";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const posix = (p: string) => p.replaceAll("\\", "/");

function fakeFs(files: Record<string, string>, dirs: Record<string, string[]>): SyncedPluginFs {
  return {
    existsSync: (p) => posix(p) in files || posix(p) in dirs,
    readdirSync: (p) => dirs[posix(p)] ?? [],
    readFileSync: (p) => {
      const v = files[posix(p)];
      if (v === undefined) throw new Error("ENOENT");
      return v;
    },
  };
}

function settingsOf(args: string[]): Record<string, unknown> {
  const i = args.indexOf("--settings");
  assert.ok(i >= 0, `esperava --settings no argv: ${args.join(" ")}`);
  return JSON.parse(args[i + 1]) as Record<string, unknown>;
}

describe("#14930 listSyncedPluginNames", () => {
  it("une os nomes do manifesto sincronizado à lista conhecida", () => {
    const fs = fakeFs(
      { "/h/.claude/plugins/synced/org_x/manifest.json": JSON.stringify({ plugins: [{ name: "novo-plugin" }, { name: "marketing" }] }) },
      { "/h/.claude/plugins/synced": ["org_x"], "/h/.claude/plugins/synced/org_x": [] },
    );
    assert.deepEqual(listSyncedPluginNames("/h", fs), ["adobe-for-creativity", "marketing", "novo-plugin"]);
  });

  it("diretório ausente, manifesto ilegível ou nome inválido -> só a lista conhecida, sem lançar", () => {
    assert.deepEqual(listSyncedPluginNames("/h", fakeFs({}, {})), [...KNOWN_SYNCED_PLUGINS].sort());
    const broken = fakeFs(
      { "/h/.claude/plugins/synced/o/manifest.json": "{não é json" },
      { "/h/.claude/plugins/synced": ["o"] },
    );
    assert.deepEqual(listSyncedPluginNames("/h", broken), [...KNOWN_SYNCED_PLUGINS].sort());
    const odd = fakeFs(
      { "/h/.claude/plugins/synced/o/manifest.json": JSON.stringify({ plugins: [{ name: "a b\"}" }, { name: 3 }] }) },
      { "/h/.claude/plugins/synced": ["o"] },
    );
    assert.deepEqual(listSyncedPluginNames("/h", odd), [...KNOWN_SYNCED_PLUGINS].sort());
  });

  it("lê um diretório real no formato do CLI", () => {
    const home = mkdtempSync(join(tmpdir(), "trim-14930-"));
    const dir = join(home, ".claude", "plugins", "synced", "org_y");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ plugins: [{ name: "finance" }] }));
    assert.ok(listSyncedPluginNames(home).includes("finance"));
  });
});

describe("#14930 buildHeadlessTrimSettings", () => {
  it("plugins como <nome>@synced=false; sem deniedMcpServers quando a lista é vazia", () => {
    const s = JSON.parse(buildHeadlessTrimSettings({ syncedPlugins: ["marketing"] }));
    assert.deepEqual(s, { enabledPlugins: { "marketing@synced": false } });
  });
  it("conectores negados por serverName", () => {
    const s = JSON.parse(buildHeadlessTrimSettings({ syncedPlugins: [], deniedConnectors: ["claude.ai Granola"] }));
    assert.deepEqual(s.deniedMcpServers, [{ serverName: "claude.ai Granola" }]);
  });
  it("Cornélia com acento em NFC (U+00E9), igual ao nome do system/init, e preservado no JSON", () => {
    assert.ok(EDITION_DENIED_CONNECTORS.includes("claude.ai Cornélia"));
    for (const n of EDITION_DENIED_CONNECTORS) assert.equal(n, n.normalize("NFC"), n);
    const s = JSON.parse(buildHeadlessTrimSettings({ syncedPlugins: [], deniedConnectors: EDITION_DENIED_CONNECTORS }));
    assert.ok(s.deniedMcpServers.some((d: { serverName: string }) => d.serverName === "claude.ai Cornélia"));
  });
  it("a lista da edição nunca nega Gmail, Drive, Beehiiv nem Buffer (usados pelos agents)", () => {
    for (const n of EDITION_DENIED_CONNECTORS) {
      assert.ok(!/Gmail|Google Drive|Beehiiv|Buffer|Brevo/.test(n), n);
      assert.ok(n.startsWith("claude.ai "), n);
    }
  });
});

describe("#14930 overnight agendado", () => {
  it("argv leva --settings com os plugins sincronizados off, antes do --", () => {
    const args = buildOvernightClaudeArgs("/repo", posix, ["marketing", "adobe-for-creativity"]);
    const s = settingsOf(args);
    assert.deepEqual(s.enabledPlugins, { "marketing@synced": false, "adobe-for-creativity@synced": false });
    assert.equal(s.deniedMcpServers, undefined);
    assert.ok(args.indexOf("--settings") < args.indexOf("--"));
  });

  it("env do overnight e do review desligam os conectores claude.ai e seguem sem auth de API", () => {
    const src: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "sk", ANTHROPIC_BASE_URL: "https://gw", PATH: "/usr/bin" };
    for (const env of [buildOvernightEnv(src), buildReviewEnv(src, "/opt/claude")]) {
      assert.equal(env.ENABLE_CLAUDEAI_MCP_SERVERS, DISABLE_CLAUDEAI_CONNECTORS_ENV.ENABLE_CLAUDEAI_MCP_SERVERS);
      assert.equal(env.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    }
  });

  it("main() registra a linha do guard do 1º turno no log da cadeia", () => {
    const root = mkdtempSync(join(tmpdir(), "nightly-14930-"));
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", mcp_servers: [{ name: "claude.ai Gmail" }], plugins: [], tools: [1, 2] }),
      JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 1, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0 } } }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, duration_ms: 1000, result: "ok" }),
    ].join("\n");
    const logs: string[] = [];
    const deps: NightlyChainDeps = {
      spawn: ((cmd: string) =>
        ({ pid: 1, output: [], stdout: cmd === "bash" ? "" : stream, stderr: "", status: 0, signal: null })) as unknown as NightlyChainDeps["spawn"],
      resolveClaudeBin: () => "/opt/claude-bin/claude",
      hasActiveOvernight: () => false,
      env: { PATH: "/usr/bin" },
      log: (l) => logs.push(l),
    };
    main(root, deps);
    const line = logs.find((l) => l.includes("contexto 1º turno"));
    assert.ok(line, logs.join("\n"));
    assert.match(line, /contexto 1º turno=1001 tokens/);
    assert.match(line, /AVISO \(#14930\): conectores claude\.ai carregados: claude\.ai Gmail/);
  });
});

describe("#14930 stages da edição", () => {
  it("cada spawn leva --settings com plugins off e só os conectores apontados pelo editor negados", () => {
    const calls: string[][] = [];
    const res = runEditionStages({
      aammdd: "261207",
      editionDir: "/repo/data/editions/2612/261207",
      repoRootAbs: "/repo",
      resolveClaudeBin: () => "/bin/claude",
      env: {} as NodeJS.ProcessEnv,
      nowMs: () => 0,
      realpathFn: posix,
      plan: [{ stage: 1, skill: "diaria-1-pesquisa" }],
      syncedPlugins: ["marketing"],
      execFn: ((_c: string, args: string[]) => {
        calls.push(args);
        return "{}";
      }) as never,
      assertSentinelFn: () =>
        (calls.length === 0 ? { ok: false, reason: "sentinel_missing", missingOutputs: [] } : { ok: true }) as never,
    } as never);
    assert.equal(res.exitCode, 0);
    const s = settingsOf(calls[0]);
    assert.deepEqual(s.enabledPlugins, { "marketing@synced": false });
    assert.deepEqual(
      s.deniedMcpServers,
      EDITION_DENIED_CONNECTORS.map((serverName) => ({ serverName })),
    );
    assert.ok(calls[0].indexOf("--settings") < calls[0].indexOf("--"));
    assert.equal(calls[0].at(-2), "--");
  });
});

describe("#14930 guard do 1º turno", () => {
  const init = (mcp: string[], plugins: string[]) =>
    JSON.stringify({ type: "system", subtype: "init", mcp_servers: mcp.map((name) => ({ name, status: "connected" })), plugins: plugins.map((source) => ({ source })), tools: ["Bash"] });
  const assistant = (cc: number, cr: number) =>
    JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 2, cache_creation_input_tokens: cc, cache_read_input_tokens: cr } } });

  it("soma input + cache_creation + cache_read do PRIMEIRO assistant (medição real de 06/12: 114.182)", () => {
    const out = ["fragmento solto", init(["kit"], ["pr-review-toolkit@claude-plugins-official"]), assistant(102334, 11846), assistant(5, 999999)].join("\n");
    const ctx = parseFirstTurnContext(out);
    assert.equal(ctx.tokens, 114182);
    assert.deepEqual(ctx.mcpServers, ["kit"]);
    assert.equal(ctx.toolCount, 1);
  });

  it("dentro do teto e sem regressão -> ok", () => {
    const v = evaluateFirstTurnContext(parseFirstTurnContext([init(["kit", "clarice"], []), assistant(70000, 1795)].join("\n")), OVERNIGHT_FIRST_TURN_CEILING, "overnight");
    assert.equal(v.ok, true);
    assert.ok(!v.line.includes("AVISO"));
  });

  it("acima do teto -> AVISO", () => {
    const v = evaluateFirstTurnContext(parseFirstTurnContext(assistant(OVERNIGHT_FIRST_TURN_CEILING, 0)), OVERNIGHT_FIRST_TURN_CEILING, "overnight");
    assert.equal(v.ok, false);
    assert.match(v.line, /acima do teto/);
  });

  it("conector claude.ai ou plugin @synced no init -> AVISO de regressão do corte", () => {
    const v = evaluateFirstTurnContext(
      parseFirstTurnContext([init(["claude.ai Meta Ads"], ["marketing@synced"]), assistant(10, 0)].join("\n")),
      OVERNIGHT_FIRST_TURN_CEILING,
      "overnight",
    );
    assert.equal(v.ok, false);
    assert.match(v.line, /claude\.ai Meta Ads/);
    assert.match(v.line, /marketing@synced/);
  });

  it("sem evento assistant -> AVISO de não medido, nunca ok silencioso", () => {
    const v = evaluateFirstTurnContext(parseFirstTurnContext(""), OVERNIGHT_FIRST_TURN_CEILING, "overnight");
    assert.equal(v.ok, false);
    assert.match(v.line, /não medido/);
  });
});
