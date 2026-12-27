/**
 * Corte do contexto fixo dos spawns headless do `claude` no 300 (#14930).
 *
 * Toda sessão de Claude Code carrega, antes da 1ª resposta, as definições
 * dos conectores claude.ai e dos plugins sincronizados da conta (marketing,
 * adobe-for-creativity). O app desktop do editor usa esses conectores; os
 * spawns headless das rodadas e da edição agendada, não. Medição de
 * 06/12/2026 no 300 (`claude --print` trivial, 1º turno, assinatura
 * claude.ai, detalhe em `docs/headless-context-trim.md`):
 *
 * | Spawn                                   | contexto 1º turno |
 * |-----------------------------------------|------------------:|
 * | sem corte                               |           114.182 |
 * | plugins sincronizados desligados        |           110.880 |
 * | + conectores claude.ai desligados       |            71.795 |
 *
 * Mecanismos (documentação oficial do Claude Code, conferida em 06/12/2026):
 * - `ENABLE_CLAUDEAI_MCP_SERVERS=false` no ambiente do filho: o CLI não busca
 *   os conectores claude.ai. Vale só para sessões em que o próprio CLI busca
 *   os conectores (terminal/headless); o app desktop entrega os dele por
 *   outro caminho e não é afetado.
 * - `--settings '{"enabledPlugins":{"<nome>@synced":false}}'`: fonte `flag`
 *   de settings, vale só para aquela sessão, nunca grava em disco.
 * - `deniedMcpServers` no mesmo `--settings`: bloqueia conector por nome
 *   (o CLI avisa no stderr "blocked by enterprise policy", é esperado).
 *
 * Nada aqui toca `~/.claude/settings.json`, `.claude/settings.json` nem a
 * conta claude.ai: o corte existe só na linha de comando do spawn.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ALARM_ACTION_LABEL, type AlarmFinding } from "./alarm-issues.ts";

/** Variável que desliga a busca dos conectores claude.ai pelo CLI. */
export const DISABLE_CLAUDEAI_CONNECTORS_ENV = { ENABLE_CLAUDEAI_MCP_SERVERS: "false" } as const;

/**
 * Plugins sincronizados da conta conhecidos em 06/12/2026. Entram sempre na
 * lista de desligados, mesmo se a leitura de `~/.claude/plugins/synced/`
 * falhar: o formato daquele diretório é interno do CLI.
 */
export const KNOWN_SYNCED_PLUGINS: readonly string[] = ["marketing", "adobe-for-creativity"];

/**
 * Conectores que o editor apontou como fora das sessões headless (comentário
 * de 06/12/2026 na #14930: "não usam Granola, Cornélia, Meta Ads"). Só estes:
 * os spawns da edição precisam de Gmail (Stage 0), e nenhum outro conector
 * sai sem o editor indicar (#14042).
 */
export const EDITION_DENIED_CONNECTORS: readonly string[] = [
  "claude.ai Granola",
  "claude.ai Cornélia",
  "claude.ai Meta Ads",
];

export interface SyncedPluginFs {
  existsSync: (p: string) => boolean;
  readdirSync: (p: string) => string[];
  readFileSync: (p: string, enc: "utf8") => string;
}

const realFs: SyncedPluginFs = {
  existsSync,
  readdirSync: (p) => readdirSync(p),
  readFileSync: (p, enc) => readFileSync(p, enc),
};

/**
 * Nomes dos plugins sincronizados (`~/.claude/plugins/synced/<id>/manifest.json`,
 * campo `plugins[].name`) unidos a `KNOWN_SYNCED_PLUGINS`. Leitura falha ou
 * formato diferente cai só na lista conhecida, nunca lança.
 */
export function listSyncedPluginNames(home: string = homedir(), fs: SyncedPluginFs = realFs): string[] {
  const names = new Set<string>(KNOWN_SYNCED_PLUGINS);
  const root = join(home, ".claude", "plugins", "synced");
  try {
    if (fs.existsSync(root)) {
      for (const dir of fs.readdirSync(root)) {
        const manifest = join(root, dir, "manifest.json");
        if (!fs.existsSync(manifest)) continue;
        try {
          const parsed: unknown = JSON.parse(fs.readFileSync(manifest, "utf8"));
          const plugins = (parsed as { plugins?: unknown }).plugins;
          if (!Array.isArray(plugins)) continue;
          for (const p of plugins) {
            const name = (p as { name?: unknown })?.name;
            if (typeof name === "string" && /^[A-Za-z0-9._-]+$/.test(name)) names.add(name);
          }
        } catch {
          /* manifesto ilegível: fica a lista conhecida */
        }
      }
    }
  } catch {
    /* diretório ilegível: fica a lista conhecida */
  }
  return [...names].sort();
}

export interface HeadlessTrimOptions {
  syncedPlugins: readonly string[];
  deniedConnectors?: readonly string[];
  /** #16362: regras `permissions.deny` só deste spawn (somam às do projeto). */
  denyRules?: readonly string[];
  /** #17246: bloco `hooks` só deste spawn (soma aos do projeto). */
  hooks?: Record<string, unknown>;
}

/** JSON do `--settings` do spawn: plugins sincronizados off e, opcional, conectores negados. */
export function buildHeadlessTrimSettings(opts: HeadlessTrimOptions): string {
  const enabledPlugins: Record<string, boolean> = {};
  for (const name of opts.syncedPlugins) enabledPlugins[`${name}@synced`] = false;
  const settings: Record<string, unknown> = { enabledPlugins };
  if (opts.deniedConnectors && opts.deniedConnectors.length > 0) {
    settings.deniedMcpServers = opts.deniedConnectors.map((serverName) => ({ serverName }));
  }
  if (opts.denyRules && opts.denyRules.length > 0) settings.permissions = { deny: [...opts.denyRules] };
  if (opts.hooks) settings.hooks = opts.hooks;
  return JSON.stringify(settings);
}

/** Par `--settings <json>` pronto para o argv do `claude`. */
export function headlessTrimSettingsArgs(opts: HeadlessTrimOptions): string[] {
  return ["--settings", buildHeadlessTrimSettings(opts)];
}

/** Medição do 1º turno de uma sessão `--output-format stream-json --verbose`. */
export interface FirstTurnContext {
  /** input + cache_creation + cache_read do 1º evento `assistant`; null sem evento. */
  tokens: number | null;
  /** Servidores MCP do evento `system/init`. */
  mcpServers: string[];
  /** `source` dos plugins do evento `system/init`. */
  plugins: string[];
  toolCount: number | null;
  /**
   * Houve evento `system/init` (#14950). `false` = sem init, então "nenhum
   * conector/plugin" não foi medido. Ausente (literal antigo) conta como medido.
   */
  initSeen?: boolean;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Lê o `system/init` e o `usage` do 1º `assistant` de uma saída stream-json. */
export function parseFirstTurnContext(stdout: string): FirstTurnContext {
  const out: FirstTurnContext = { tokens: null, mcpServers: [], plugins: [], toolCount: null, initSeen: false };
  let sawInit = false;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object") continue;
      ev = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!sawInit && ev.type === "system" && ev.subtype === "init") {
      sawInit = true;
      out.initSeen = true;
      if (Array.isArray(ev.mcp_servers)) {
        out.mcpServers = ev.mcp_servers
          .map((m) => (m as { name?: unknown })?.name)
          .filter((n): n is string => typeof n === "string");
      }
      if (Array.isArray(ev.plugins)) {
        out.plugins = ev.plugins
          .map((p) => (p as { source?: unknown })?.source)
          .filter((s): s is string => typeof s === "string");
      }
      if (Array.isArray(ev.tools)) out.toolCount = ev.tools.length;
    }
    if (out.tokens === null && ev.type === "assistant") {
      const usage = (ev.message as { usage?: Record<string, unknown> } | undefined)?.usage;
      if (usage) {
        out.tokens = num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + num(usage.cache_read_input_tokens);
      }
    }
    if (sawInit && out.tokens !== null) break;
  }
  return out;
}

/**
 * Teto do 1º turno do overnight agendado. O 1º turno = contexto fixo
 * (~72k depois do corte) + a expansão do `/diaria-overnight`.
 *
 * Recalibrado no #15362. Os 130k do #14950 saíram de 104.546 e 100.314
 * tokens do `.nightly-chain.log`, mas o guard lia só a cauda de 1 MiB do
 * stdout (#10748) e media um turno do FIM da sessão, não o 1º (as linhas
 * daquelas noites têm `mcp=0 tools=?`: o `system/init` nem estava na cauda).
 * Medido na cabeça do stream persistido, o 1º turno real foi 166.392
 * (10/12/2026) e 166.863 (12/12/2026). 195k dá ~17% de folga sobre o maior;
 * sem o corte de conectores/plugins o fixo sobe ~42k e a soma (~209k) passa
 * deste teto.
 */
export const OVERNIGHT_FIRST_TURN_CEILING = 195_000;

export interface FirstTurnVerdict {
  ok: boolean;
  /** Linha para o log da cadeia. */
  line: string;
}

/**
 * Veredito do guard: AVISO quando o 1º turno passa do teto, quando o corte
 * regrediu (conector `claude.ai …` ou plugin `@synced` no init) ou quando não
 * houve como medir. Nunca bloqueia a rodada: é alarme de custo.
 */
export function evaluateFirstTurnContext(
  ctx: FirstTurnContext,
  ceiling: number,
  label: string,
): FirstTurnVerdict {
  const connectors = ctx.mcpServers.filter((n) => n.startsWith("claude.ai "));
  const synced = ctx.plugins.filter((s) => s.endsWith("@synced"));
  const base = `${label}: contexto 1º turno=${ctx.tokens ?? "?"} tokens (teto ${ceiling}) mcp=${ctx.mcpServers.length} tools=${ctx.toolCount ?? "?"}`;
  const problems: string[] = [];
  if (ctx.tokens === null) problems.push("sem evento assistant no stream-json, 1º turno não medido");
  else if (ctx.tokens > ceiling) problems.push(`1º turno acima do teto (${ctx.tokens} > ${ceiling})`);
  if (connectors.length > 0) problems.push(`conectores claude.ai carregados: ${connectors.join(", ")}`);
  if (synced.length > 0) problems.push(`plugins sincronizados carregados: ${synced.join(", ")}`);
  if (problems.length === 0) return { ok: true, line: base };
  return { ok: false, line: `${base} — AVISO (#14930): ${problems.join("; ")}` };
}

// ─── Alarme do guard do 1º turno (#14950) ────────────────────────────────────
//
// O veredito acima só escrevia no log da cadeia. Os mesmos problemas viram
// achados de `scripts/lib/alarm-issues.ts` (issue com dedup por marcador e
// auto-close quando o problema some) e o runner da cadeia sai com exit code
// próprio. Um achado por problema, com fingerprint fixo: o valor medido vai
// no corpo, nunca no fingerprint, senão cada noite abriria uma issue nova.

/** `check` dos achados do guard em `alarm-issues.ts`. */
export const FIRST_TURN_ALARM_CHECK = "overnight-first-turn-context";

/** Fingerprints estáveis, um por problema do guard. */
export const FIRST_TURN_ALARM_FINGERPRINTS = {
  ceiling: "teto",
  connectors: "conectores",
  plugins: "plugins",
  unmeasured: "sem-medicao",
} as const;

export interface FirstTurnAlarmOptions {
  ceiling: number;
  /**
   * A sessão do `claude` falhou (exit ≠ 0, erro de spawn ou evento `result`
   * com `is_error`). Nesse caso a
   * falta do 1º turno é consequência da falha, que a cadeia já alarma por
   * outro exit code: não vira achado `sem-medicao`, e a ausência dele não
   * conta como resolução.
   */
  sessionFailed: boolean;
}

const FIRST_TURN_ALARM_FOOTER =
  "Guard do 1º turno do overnight agendado (`scripts/lib/headless-context-trim.ts`, #14930/#14950), " +
  "rodado por `scripts/overnight/run-nightly-chain.ts` a cada noite. A issue fecha sozinha depois de 2 noites sem o problema. " +
  "Mecanismo e medição: `docs/headless-context-trim.md`.";

function firstTurnFinding(fingerprint: string, title: string, body: string): AlarmFinding {
  return {
    check: FIRST_TURN_ALARM_CHECK,
    fingerprint,
    title,
    body: `${body}\n\n${FIRST_TURN_ALARM_FOOTER}`,
    family: "estado",
    // Só normaliza por ação (corte de volta, teto recalibrado): `alarm-acao`
    // leva a issue pro overnight em vez de `fora-de-rodada` (#6772).
    labels: ["bug", ALARM_ACTION_LABEL],
    priority: "P2",
  };
}

/** Achados de alarme do guard do 1º turno. Lista vazia = guard ok. */
export function firstTurnAlarmFindings(ctx: FirstTurnContext, opts: FirstTurnAlarmOptions): AlarmFinding[] {
  const fp = FIRST_TURN_ALARM_FINGERPRINTS;
  const findings: AlarmFinding[] = [];
  if (ctx.tokens === null) {
    if (!opts.sessionFailed) {
      findings.push(
        firstTurnFinding(
          fp.unmeasured,
          "[alarme] overnight agendado: 1º turno não medido (sem evento assistant no stream-json)",
          "A sessão do overnight agendado terminou sem nenhum evento `assistant` no stream-json, então o guard não mediu o contexto do 1º turno. " +
            "Conferir `data/overnight/.nightly-chain-last-overnight.json` (JSONL de eventos) e se o `--output-format stream-json --verbose` segue no argv do spawn.",
        ),
      );
    }
  } else if (ctx.tokens > opts.ceiling) {
    findings.push(
      firstTurnFinding(
        fp.ceiling,
        `[alarme] overnight agendado: 1º turno acima do teto de ${opts.ceiling} tokens`,
        `O 1º turno do overnight agendado usou ${ctx.tokens} tokens de contexto, acima do teto de ${opts.ceiling} (\`OVERNIGHT_FIRST_TURN_CEILING\`). ` +
          `mcp=${ctx.mcpServers.length} tools=${ctx.toolCount ?? "?"}. ` +
          "Causas prováveis: o corte de conectores/plugins regrediu, o SKILL.md do `/diaria-overnight` cresceu, ou o teto (calibrado em ~166k medidos na cabeça do stream, #15362) precisa de nova calibração.",
      ),
    );
  }
  const connectors = ctx.mcpServers.filter((n) => n.startsWith("claude.ai "));
  if (connectors.length > 0) {
    findings.push(
      firstTurnFinding(
        fp.connectors,
        "[alarme] overnight agendado: conectores claude.ai voltaram a carregar",
        `O \`system/init\` do overnight agendado listou ${connectors.length} conector(es) claude.ai: ${connectors.join(", ")}. ` +
          "O spawn deveria levar `ENABLE_CLAUDEAI_MCP_SERVERS=false` no ambiente do filho (`buildOvernightEnv`).",
      ),
    );
  }
  const synced = ctx.plugins.filter((s) => s.endsWith("@synced"));
  if (synced.length > 0) {
    findings.push(
      firstTurnFinding(
        fp.plugins,
        "[alarme] overnight agendado: plugins sincronizados voltaram a carregar",
        `O \`system/init\` do overnight agendado listou plugin(s) sincronizado(s): ${synced.join(", ")}. ` +
          "O spawn deveria levar `--settings` com `enabledPlugins.<nome>@synced=false` (`buildOvernightClaudeArgs`); plugin novo da conta entra pela leitura de `~/.claude/plugins/synced/` ou por `KNOWN_SYNCED_PLUGINS`.",
      ),
    );
  }
  return findings;
}

/**
 * Fingerprints cujo sinal NÃO foi medido nesta run: a ausência do achado não
 * prova que o problema sumiu, e a issue aberta fica congelada
 * (`isAbsenceUnmeasured` de `applyAlarmReconciliation`).
 */
export function firstTurnUnmeasuredFingerprints(ctx: FirstTurnContext, opts: Pick<FirstTurnAlarmOptions, "sessionFailed">): string[] {
  const fp = FIRST_TURN_ALARM_FINGERPRINTS;
  const out: string[] = [];
  if (ctx.tokens === null) {
    out.push(fp.ceiling);
    if (opts.sessionFailed) out.push(fp.unmeasured);
  }
  if (ctx.initSeen === false) out.push(fp.connectors, fp.plugins);
  return out;
}
