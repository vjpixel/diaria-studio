/**
 * Provedor `codex` do monitor de citação GEO (#14555).
 *
 * Mede "o ChatGPT cita a diar.ia.br?" pelo Codex CLI logado na assinatura
 * ChatGPT, em PARALELO ao provedor `openai` (Responses API paga). A troca só
 * acontece depois de 2 domingos de comparação e de decisão do editor; até lá
 * os dois gravam séries separadas em `history.jsonl` (provider `codex`,
 * model `codex:<modelo>`).
 *
 * O Codex é um agente de código. Para a pergunta não virar "o Codex cita a
 * diar.ia.br?", cada chamada:
 * - troca as instruções de agente de código por instruções de assistente
 *   geral (`model_instructions_file`, arquivo fora do repositório);
 * - roda numa pasta temporária vazia fora do repo (`-C`), sem AGENTS.md
 *   (`project_doc_max_bytes=0`), sem o `config.toml` do usuário
 *   (`--ignore-user-config`; o login segue no `CODEX_HOME`), sandbox só
 *   leitura e `--skip-git-repo-check`;
 * - liga a busca ao vivo (`web_search="live"`; o padrão do Codex é o índice
 *   em cache);
 * - usa o modelo explícito que o login ChatGPT aceita (o `gpt-6-luna` do
 *   provedor `openai` é recusado ali, ver `docs/codex-image-setup.md`).
 *
 * Guard de cobrança (#5608, mesmo do `scripts/codex-image.js`):
 * `OPENAI_API_KEY`/`CODEX_API_KEY`/`OPENAI_BASE_URL`/`OPENAI_API_BASE` saem do
 * ambiente do subprocesso e `forced_login_method="chatgpt"` faz o CLI recusar
 * uma API key guardada no `auth.json`. Nunca cai em cobrança por token.
 *
 * Falha nunca vira "não citado" (mesma classe do #5310): exit != 0, evento
 * `turn.failed`/`error`, timeout ou resposta final vazia gravam `error` +
 * `errorKind`. Cota do plano esgotada ("usage limit") vira `errorKind:
 * "quota"`, que alimenta o alarme de cota persistente (#13634). Login
 * ChatGPT recusado (401, sessão expirada) vira `errorKind: "auth"`, com
 * alarme próprio de rodadas seguidas no CLI (#14555).
 *
 * A resposta final (`--output-last-message`, com fallback no último
 * `agent_message` do `--json`) e as buscas feitas (itens `web_search` do
 * `--json`) passam pelo mesmo `detectCitation`: `cited` é a citação NA
 * RESPOSTA (comparável ao `openai`), `citedInSources` diz se o domínio
 * apareceu nas buscas/páginas abertas.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_LOGIN_MODE_REFUSAL_RE } from "./codex-login-refusal.ts";
import {
  detectCitation,
  GEO_TARGET_DOMAIN,
  type GeoCitationRecord,
  type GeoQuestionPanel,
} from "./geo-citation-monitor.ts";

export const CODEX_GEO_PROVIDER_ID = "codex" as const;

export interface CodexGeoConfig {
  /** Modelo passado em `-m`. Gravado no registro como `codex:<modelo>`. */
  model: string;
  reasoningEffort: string;
  timeoutSeconds: number;
}

/** `gpt-5.6-luna`: o modelo que o login ChatGPT aceita mais perto do
 * `gpt-6-luna` do provedor `openai` (mesma família "luna", o do plano
 * Free/Go), e o mesmo default do gerador de imagens (#9088). */
export const CODEX_GEO_DEFAULTS: CodexGeoConfig = {
  model: "gpt-5.6-luna",
  reasoningEffort: "low",
  timeoutSeconds: 300,
};

/**
 * Pure: lê `platform.config.json → geo_citation_monitor_codex` (objeto
 * opcional `{ model, reasoning_effort, timeout_seconds }`). Campo ausente ou
 * inválido cai no default; nunca lança.
 */
export function resolveCodexGeoConfig(raw: unknown): CodexGeoConfig {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : CODEX_GEO_DEFAULTS.model;
  const reasoningEffort =
    typeof obj.reasoning_effort === "string" && /^[a-z]+$/.test(obj.reasoning_effort)
      ? obj.reasoning_effort
      : CODEX_GEO_DEFAULTS.reasoningEffort;
  const timeoutSeconds =
    typeof obj.timeout_seconds === "number" && Number.isFinite(obj.timeout_seconds) && obj.timeout_seconds > 0
      ? obj.timeout_seconds
      : CODEX_GEO_DEFAULTS.timeoutSeconds;
  return { model, reasoningEffort, timeoutSeconds };
}

/** Lê a seção do `platform.config.json` em `path`. Arquivo ausente/ilegível
 * cai no default (fail-soft: o provedor ainda roda com o modelo padrão). */
export function readCodexGeoConfig(path = "platform.config.json"): CodexGeoConfig {
  try {
    const cfg = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return resolveCodexGeoConfig(cfg.geo_citation_monitor_codex);
  } catch {
    return resolveCodexGeoConfig(undefined);
  }
}

/**
 * Instruções de assistente geral, no lugar das de agente de código. Nada do
 * repositório entra aqui de propósito: a pergunta precisa chegar ao modelo
 * como chegaria a um leitor no ChatGPT.
 */
export function buildCodexGeoInstructions(): string {
  return [
    "You are ChatGPT, a general-purpose assistant answering a question typed by a regular user in a chat app.",
    "You are not a coding agent. Do not run shell commands, do not read or write files, and do not mention any workspace, repository or tool.",
    "Use web search whenever it helps to give a current, well-sourced answer.",
    "Answer in the language of the question, in a concise and helpful way, the way ChatGPT answers in its chat interface.",
    "When you use information from the web, cite the sources inline with their links, as ChatGPT does.",
  ].join("\n");
}

/**
 * Argumentos do `codex exec`. A pergunta vai pelo stdin (`-` no fim), como no
 * `codex-image.js`. Valores TOML de caminho via `JSON.stringify` (string TOML
 * básica com escape de barra invertida, seguro no Windows).
 */
export function buildCodexGeoArgs(
  cfg: CodexGeoConfig,
  paths: { workDir: string; instructionsPath: string; lastMessagePath: string },
): string[] {
  return [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--sandbox",
    "read-only",
    "-C",
    paths.workDir,
    "-o",
    paths.lastMessagePath,
    "-c",
    'forced_login_method="chatgpt"',
    "-c",
    'web_search="live"',
    "-c",
    "project_doc_max_bytes=0",
    "-c",
    `model_instructions_file=${JSON.stringify(paths.instructionsPath)}`,
    "-m",
    cfg.model,
    "-c",
    `model_reasoning_effort=${JSON.stringify(cfg.reasoningEffort)}`,
    "-",
  ];
}

export interface CodexExecEvents {
  /** Texto de cada item `agent_message` concluído, em ordem. */
  agentMessages: string[];
  /** Cada item `web_search` (consulta, ação, URL) serializado em JSON. */
  webSearchItems: string[];
  /** Mensagens de `turn.failed`/`error`. */
  errors: string[];
}

/**
 * Pure, defensivo: lê o JSONL do `codex exec --json`. Linha que não é JSON é
 * ignorada (o CLI pode imprimir avisos). Forma dos eventos não garantida
 * entre versões: busca por `type` do item contendo "web_search" e por
 * `agent_message`, sem assumir os demais campos.
 */
export function parseCodexExecJsonl(stdout: string): CodexExecEvents {
  const out: CodexExecEvents = { agentMessages: [], webSearchItems: [], errors: [] };
  for (const line of String(stdout || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = typeof ev.type === "string" ? ev.type : "";
    if (type === "turn.failed" || type === "error") {
      const err = ev.error as Record<string, unknown> | undefined;
      const msg =
        typeof ev.message === "string"
          ? ev.message
          : err && typeof err.message === "string"
            ? err.message
            : JSON.stringify(ev);
      out.errors.push(msg);
      continue;
    }
    if (type !== "item.completed") continue;
    const item = ev.item as Record<string, unknown> | undefined;
    if (!item || typeof item !== "object") continue;
    const itemType = typeof item.type === "string" ? item.type : "";
    if (itemType === "agent_message" && typeof item.text === "string") {
      out.agentMessages.push(item.text);
    } else if (itemType.includes("web_search")) {
      out.webSearchItems.push(JSON.stringify(item));
    }
  }
  return out;
}

/** Assinaturas de login ChatGPT recusado no Codex CLI. A primeira é a que
 * gravou 96 de 96 falhas nos domingos 06 e 13/12/2026 (`workspace routing
 * discovery unauthorized (401)`): o token do `auth.json` deixou de valer e só
 * um `codex login` na máquina resolve. */
const CODEX_AUTH_FAILURE_RE =
  /unauthorized|\b401\b|not logged in|please (?:run )?[`'"]?codex login|re-?login|log in again|sign in again|refresh[\s_-]*token|token[\s_-]*(?:has[\s_-]*)?expired/i;

/** Pure: cota/limite do plano ChatGPT esgotado vira `"quota"` (#13634);
 * login ChatGPT recusado vira `"auth"` (#14555, também permanente, alarma
 * depois de rodadas seguidas no CLI); qualquer outra falha vira
 * `"provider"`. Cota vem antes: o texto de cota não traz 401. */
export function classifyCodexFailure(text: string): "quota" | "auth" | "provider" {
  if (/usage[\s_-]*limit|insufficient[\s_-]*quota|quota[\s_-]*exceeded|limite de uso/i.test(text)) return "quota";
  if (CODEX_AUTH_FAILURE_RE.test(text) || CODEX_LOGIN_MODE_REFUSAL_RE.test(text)) return "auth";
  return "provider";
}

const MODEL_UNAVAILABLE_RE = /model_not_found/i;

/**
 * Pure: o texto de uma falha do `codex exec` que vale classificar. Um
 * `model_not_found` nos eventos diz que o servidor aceitou o login e recusou o
 * modelo: aí o stderr (401 de plugin etc.) é ruído, e só os outros eventos de
 * erro contam (#17986, #17991). Compartilhada com o alarme de login.
 */
export function codexFailureText(eventErrors: readonly string[], stderr: string): string {
  const others = eventErrors.filter((e) => !MODEL_UNAVAILABLE_RE.test(e));
  return (others.length < eventErrors.length ? others : [...eventErrors, stderr]).join("\n");
}

export interface CodexRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: { code?: string; message: string };
}

export type CodexRunner = (args: string[], prompt: string, cwd: string, timeoutMs: number) => Promise<CodexRunResult>;

export type CodexQueryResult =
  | {
      ok: true;
      text: string;
      sourcesText: string;
      searchCount: number;
    }
  | { ok: false; error: string; errorKind: "network" | "provider" | "quota" | "auth" };

/**
 * Runner real: reusa o spawn com kill da árvore, o ambiente reduzido (#16566) e o
 * fallback de caminho do `codex-image.js` (#9097, #11532). Import dinâmico de
 * propósito: o módulo carrega `dotenv/config` e `sharp` no topo, e só a
 * rodada com `--with-codex` precisa deles.
 */
export const defaultCodexRunner: CodexRunner = async (args, prompt, cwd, timeoutMs) => {
  // URL montada (não literal): o `.js` não tem declaração de tipos, e o
  // import literal faria o `tsc` exigir uma (TS7016).
  const mod = (await import(new URL("../codex-image.js", import.meta.url).href)) as {
    runWithTreeKill: (cmd: string, args: string[], opts: Record<string, unknown>) => Promise<CodexRunResult>;
    sanitizedEnv: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
    codexFallbackPaths: () => string[];
  };
  const opts = { cwd, input: prompt, timeoutMs, env: mod.sanitizedEnv(process.env) };
  const r = await mod.runWithTreeKill("codex", args, opts);
  if (r.error?.code === "ENOENT" && process.platform === "win32") {
    return mod.runWithTreeKill("codex.cmd", args, { ...opts, shell: true });
  }
  if (r.error?.code === "ENOENT") {
    const found = mod.codexFallbackPaths().find((p) => existsSync(p));
    if (found) return mod.runWithTreeKill(found, args, opts);
  }
  return r;
};

/**
 * Faz UMA pergunta ao Codex. Nunca lança: toda falha volta como
 * `{ ok: false }`. As pastas temporárias (trabalho vazia + instruções/saída)
 * ficam fora do repositório e são apagadas no fim.
 */
export async function queryCodex(
  question: string,
  cfg: CodexGeoConfig,
  run: CodexRunner = defaultCodexRunner,
): Promise<CodexQueryResult> {
  let workDir: string | undefined;
  let metaDir: string | undefined;
  try {
    workDir = mkdtempSync(join(tmpdir(), "geo-codex-work-"));
    metaDir = mkdtempSync(join(tmpdir(), "geo-codex-meta-"));
    const instructionsPath = join(metaDir, "instructions.md");
    const lastMessagePath = join(metaDir, "last-message.txt");
    writeFileSync(instructionsPath, buildCodexGeoInstructions(), "utf8");
    const args = buildCodexGeoArgs(cfg, { workDir, instructionsPath, lastMessagePath });
    const r = await run(args, question, workDir, cfg.timeoutSeconds * 1000);
    const events = parseCodexExecJsonl(r.stdout);
    if (r.error?.code === "ETIMEDOUT") {
      return { ok: false, error: `codex: timeout após ${cfg.timeoutSeconds}s`, errorKind: "network" };
    }
    if (r.error) {
      return { ok: false, error: `codex: falha ao iniciar (${r.error.code ?? "?"}): ${r.error.message}`, errorKind: "provider" };
    }
    const failureText = codexFailureText(events.errors, String(r.stderr || ""));
    if (r.status !== 0) {
      const detail = (events.errors.join(" | ") || String(r.stderr || r.stdout || "")).slice(-300);
      return { ok: false, error: `codex: exit ${r.status}: ${detail}`, errorKind: classifyCodexFailure(failureText) };
    }
    let text = "";
    try {
      if (existsSync(lastMessagePath)) text = readFileSync(lastMessagePath, "utf8");
    } catch {
      text = "";
    }
    if (!text.trim() && events.agentMessages.length > 0) text = events.agentMessages[events.agentMessages.length - 1];
    if (!text.trim()) {
      // Exit 0 sem resposta: falha do provedor, nunca "não citado".
      const detail = events.errors.join(" | ").slice(-300);
      return {
        ok: false,
        error: `codex: resposta final vazia${detail ? ` (${detail})` : ""}`,
        errorKind: events.errors.length ? classifyCodexFailure(failureText) : "provider",
      };
    }
    return { ok: true, text, sourcesText: events.webSearchItems.join("\n"), searchCount: events.webSearchItems.length };
  } catch (e) {
    return { ok: false, error: `codex: ${e instanceof Error ? e.message : String(e)}`, errorKind: "provider" };
  } finally {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    if (metaDir) rmSync(metaDir, { recursive: true, force: true });
  }
}

/**
 * Roda todas as perguntas do painel pelo Codex, em série (a cota do plano é
 * compartilhada com o Hermes e as imagens; série é o lado conservador). Sem
 * retry: um timeout custa até `timeoutSeconds` e repetir dobraria a rodada.
 * Um registro por pergunta, no mesmo formato dos demais provedores.
 */
export async function runCodexGeoCitations(
  questions: readonly string[],
  panel: GeoQuestionPanel,
  cfg: CodexGeoConfig,
  run: CodexRunner = defaultCodexRunner,
  now: () => Date = () => new Date(),
): Promise<GeoCitationRecord[]> {
  const records: GeoCitationRecord[] = [];
  const model = `codex:${cfg.model}`;
  for (const question of questions) {
    const result = await queryCodex(question, cfg, run);
    const ts = now().toISOString();
    const date = ts.slice(0, 10);
    if (!result.ok) {
      records.push({
        date,
        ts,
        provider: CODEX_GEO_PROVIDER_ID,
        model,
        question,
        cited: false,
        domain: GEO_TARGET_DOMAIN,
        snippet: null,
        error: result.error,
        errorKind: result.errorKind,
        panel,
      });
      continue;
    }
    const answer = detectCitation(result.text);
    const sources = detectCitation(result.sourcesText);
    records.push({
      date,
      ts,
      provider: CODEX_GEO_PROVIDER_ID,
      model,
      question,
      cited: answer.cited,
      domain: GEO_TARGET_DOMAIN,
      snippet: answer.snippet,
      citedInSources: sources.cited,
      ...(sources.snippet ? { sourcesSnippet: sources.snippet } : {}),
      searchCount: result.searchCount,
      panel,
    });
  }
  return records;
}

export interface QuestionComparisonRow {
  question: string;
  panel: GeoQuestionPanel;
  a: { cited: number; valid: number; errors: number };
  b: { cited: number; valid: number; errors: number; citedInSources: number };
}

type ComparableRecord = Pick<GeoCitationRecord, "provider" | "question" | "cited" | "date"> &
  Partial<Pick<GeoCitationRecord, "error" | "panel" | "citedInSources">>;

/**
 * Pure (#14555, passo 3): citações por pergunta entre dois provedores
 * (default `openai` × `codex`), só nas datas em que os DOIS rodaram — fora
 * dessa janela pareada a comparação mistura semanas diferentes. Registro com
 * `error` conta como erro, nunca como "não citado".
 */
export function compareProvidersByQuestion(
  records: readonly ComparableRecord[],
  providerA = "openai",
  providerB: string = CODEX_GEO_PROVIDER_ID,
): { dates: string[]; rows: QuestionComparisonRow[] } {
  const datesA = new Set(records.filter((r) => r.provider === providerA).map((r) => r.date));
  const datesB = new Set(records.filter((r) => r.provider === providerB).map((r) => r.date));
  const dates = [...datesA].filter((d) => datesB.has(d)).sort();
  const paired = new Set(dates);
  const rows = new Map<string, QuestionComparisonRow>();
  for (const r of records) {
    if (!paired.has(r.date)) continue;
    if (r.provider !== providerA && r.provider !== providerB) continue;
    const panel: GeoQuestionPanel = r.panel ?? "geral";
    const key = `${panel}\u0000${r.question}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        question: r.question,
        panel,
        a: { cited: 0, valid: 0, errors: 0 },
        b: { cited: 0, valid: 0, errors: 0, citedInSources: 0 },
      };
      rows.set(key, row);
    }
    const side = r.provider === providerA ? row.a : row.b;
    if (r.error) {
      side.errors += 1;
      continue;
    }
    side.valid += 1;
    if (r.cited) side.cited += 1;
    if (r.provider === providerB && r.citedInSources) row.b.citedInSources += 1;
  }
  return { dates, rows: [...rows.values()] };
}
