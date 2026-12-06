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
}

/** JSON do `--settings` do spawn: plugins sincronizados off e, opcional, conectores negados. */
export function buildHeadlessTrimSettings(opts: HeadlessTrimOptions): string {
  const enabledPlugins: Record<string, boolean> = {};
  for (const name of opts.syncedPlugins) enabledPlugins[`${name}@synced`] = false;
  const settings: Record<string, unknown> = { enabledPlugins };
  if (opts.deniedConnectors && opts.deniedConnectors.length > 0) {
    settings.deniedMcpServers = opts.deniedConnectors.map((serverName) => ({ serverName }));
  }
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
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Lê o `system/init` e o `usage` do 1º `assistant` de uma saída stream-json. */
export function parseFirstTurnContext(stdout: string): FirstTurnContext {
  const out: FirstTurnContext = { tokens: null, mcpServers: [], plugins: [], toolCount: null };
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
 * (~72k depois do corte) + a expansão do `/diaria-overnight` (SKILL.md de
 * ~224 KB). Sem o corte o fixo volta a ~114k e a soma passa deste teto.
 */
export const OVERNIGHT_FIRST_TURN_CEILING = 170_000;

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
