/**
 * Backend `agy` do laço de etapas (#17572). `runEditionStages` monta a chamada
 * do Claude Code e a entrega ao `execFn`; este adaptador a converte para o
 * `agy` e devolve a resposta no envelope do Claude Code. Assim sentinela,
 * retry, trava e registro de uso são os mesmos nos dois backends.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { failedTools, findAgyResult, type AgyUsage } from "./agy-agent-call.ts";
import { redactDenialSecrets } from "./redact-secrets.ts";
import { restrictedChildEnv, STAGE_ALLOWED_SECRETS } from "./stage-child-env.ts";
import { NOT_FOUND, TIMED_OUT } from "./tree-kill-exec.mjs";

/** Coordena a etapa. Gemini: a cota do Claude no `agy` só cobre os destaques (#17570). */
export const AGY_STAGE_MODEL = "gemini-4-neon-medium";
/** Etapa 1 longa passa de 30 min; o Claude Code não tem teto aqui, só de turnos. */
const STAGE_TIMEOUT_MIN = 90;
/** Id que o guard informa aos hooks como sessão, no lugar do `--session-id` do Claude Code. */
const AGY_SESSION_ENV = "DIARIA_AGY_SESSION_ID";
/** Proibições da etapa sem supervisão (#16362): o guard as aplica, o `--settings` do Claude não chega ao `agy`. */
const AGY_DENY_ENV = "DIARIA_AGY_DENY";

/** Sessão que roda os playbooks. Sem o sandbox (sem rede, e o Git Bash não inicia nele); quem nega é o guard. */
export function agySessionSettings(): string {
  return JSON.stringify({
    enableTerminalSandbox: false,
    toolPermission: "request-review",
    permissions: { allow: ["command(*)", "read_file(*)", "write_file(*)"], deny: ["mcp(*)"] },
    useG1Credits: false,
  });
}

/** `/diaria-X args` → pedido explícito da skill `-agy`: em `-p` a barra não é garantida. */
export function toAgyPrompt(prompt: string): string {
  const m = prompt.match(/^\/([a-z0-9-]+)\s+([\s\S]*)$/);
  if (!m) throw new Error(`prompt de etapa inesperado: ${prompt.slice(0, 60)}`);
  return `Execute a skill \`${m[1]}-agy\` (.agents/skills/${m[1]}-agy/SKILL.md) até o fim, com estes argumentos: ${m[2]}`;
}

export function toAgyArgs(claudeArgs: readonly string[]): { args: string[]; prompt: string; sessionId?: string; deny: string[] } {
  const sep = claudeArgs.indexOf("--");
  if (sep < 0 || sep !== claudeArgs.length - 2) throw new Error("chamada de etapa sem prompt posicional");
  const value = (flag: string) => { const i = claudeArgs.indexOf(flag); return i >= 0 && i < sep ? claudeArgs[i + 1] : undefined; };
  // O runner usa `--add-dir=<path>` (#9348); a forma separada também vale.
  const dirs = claudeArgs.slice(0, sep).flatMap((a, i) =>
    a.startsWith("--add-dir=") ? ["--add-dir", a.slice("--add-dir=".length)] : a === "--add-dir" ? ["--add-dir", claudeArgs[i + 1]] : []);
  const settings = value("--settings");
  const deny: string[] = settings ? (JSON.parse(settings) as { permissions?: { deny?: string[] } }).permissions?.deny ?? [] : [];
  return {
    deny,
    prompt: toAgyPrompt(claudeArgs[sep + 1]),
    sessionId: value("--session-id"),
    args: [
      "--input-format", "stream-json", "--output-format", "stream-json", "--mode", "accept-edits",
      "--model", AGY_STAGE_MODEL, "--settings", agySessionSettings(), ...dirs,
      "--print-timeout", `${STAGE_TIMEOUT_MIN}m`, "-p=",
    ],
  };
}

/** Negação por regra do `agy` e pelo guard do projeto, como saíram do agy 1.6.5 (#17652). `EACCES` comum fica de fora. */
const DENIAL = /^(?:permission check failed for|tool call denied by pre-tool hook:)/i;

/** Resultado do `agy` no formato de `claude --output-format json`. Custo zero: a assinatura não cobra por chamada. */
export function toClaudeEnvelope(stdout: string): { envelope: string; ok: boolean; reason: string } {
  const r = findAgyResult(stdout) as { status?: string; response?: string; error?: unknown; num_turns?: number; usage?: AgyUsage; finished_reason?: string; denied_actions?: unknown } | undefined;
  const ok = r?.status === "SUCCESS";
  const error = typeof r?.error === "string" ? r.error : r?.error ? JSON.stringify(r.error) : "";
  // Negação cita o comando inteiro: fica fora do `why` (que corta em 600 chars) e só em
  // `permission_denials`, que o resumo da etapa tarja (#13909, #17803).
  // `denied_actions` é opcional, não apareceu em nenhuma captura real e a forma dos itens é desconhecida;
  // item que não é objeto vira `reason`, senão o resumo o descarta.
  const denied: unknown[] = Array.isArray(r?.denied_actions)
    ? r.denied_actions.map((d) => (d && typeof d === "object" ? d : { reason: String(d) }))
    : [];
  const steps = failedTools(stdout).filter((f) => DENIAL.test(f.reason));
  // São duas visões das mesmas negações: somar contaria em dobro. Vence a lista maior; no empate, a dos passos.
  const denials = denied.length > steps.length ? denied : steps;
  const why = [error, r?.finished_reason].filter(Boolean).join(" | ");
  // #17809: `error` e o `response` de uma falha vão para o disco; tarjar ANTES do corte, que partiria o segredo.
  const reason = ok ? "" : redactDenialSecrets(`agy ${r?.status ?? "sem resultado"}${why ? `: ${why}` : ""}`).slice(0, 600);
  const result = ok ? r?.response || "" : redactDenialSecrets(r?.response || "") || reason;
  const u = r?.usage ?? {};
  // `input_tokens` do `agy` já vem sem o cache, como no Claude (#17652: passo com 2.420 de entrada e 10.691 de cache).
  const cached = u.cache_read_tokens ?? 0;
  const usage = { input_tokens: u.input_tokens ?? 0, cache_read_input_tokens: cached, output_tokens: u.output_tokens ?? 0 };
  const envelope = JSON.stringify({
    type: "result", subtype: ok ? "success" : "error", is_error: !ok, result,
    ...(ok ? {} : { terminal_reason: reason }),
    ...(denials.length ? { permission_denials: denials } : {}),
    num_turns: r?.num_turns, total_cost_usd: 0,
    usage,
    // O `result` do `agy` não nomeia o modelo: vai o que a etapa pediu, só a sessão coordenadora.
    ...(r?.usage ? { modelUsage: { [AGY_STAGE_MODEL]: { inputTokens: usage.input_tokens, cacheReadInputTokens: cached, outputTokens: usage.output_tokens, costUSD: 0 } } } : {}),
  });
  return { envelope, ok, reason };
}

type Exec = typeof execFileSync;

/** Onde o backend da edição viaja: do runner (e do guard) para os scripts filhos. */
export const BACKEND_ENV = "DIARIA_EDITION_BACKEND";
export type EditionBackend = "claude" | "agy";

/** Flag > ambiente > `platform.config.json` → `edition_backend` > `claude`. Valor desconhecido é erro. */
export function resolveEditionBackend(flag: string | undefined, env: NodeJS.ProcessEnv, readConfig: () => unknown): EditionBackend {
  let value = flag || env[BACKEND_ENV];
  if (!value) {
    try {
      value = (readConfig() as { edition_backend?: string } | undefined)?.edition_backend;
    } catch (e) {
      // Só config ausente cai no padrão: JSON quebrado não pode escolher o backend em silêncio.
      if ((e as { code?: string }).code !== "ENOENT") throw e;
    }
  }
  if (!value || value === "claude") return "claude";
  if (value === "agy") return "agy";
  throw new Error(`backend inválido: ${value} (aceita claude ou agy)`);
}

/** Abaixo disto a etapa não termina: a sessão que coordena roda no Gemini. */
const MIN_QUOTA = 0.02;
/** Três destaques no Claude gastam ~27% do limite de 5 h (#17570). */
const LOW_QUOTA: Record<string, number> = { "gemini-5h": 0.15, "gemini-weekly": 0.1, "3p-5h": 0.3, "3p-weekly": 0.15 };

interface Bucket { id?: string; remaining_fraction?: number; reset_time?: string }

/** Login e cota num comando só, sem gastar token. Mesma forma de `claudeAuthPreflight`. Sem chaves no ambiente (#17771). */
export function agyPreflight(execFn: Exec, env: NodeJS.ProcessEnv): { error: string | null; warning: string | null } {
  let buckets: Bucket[];
  try {
    const raw = String(execFn("agy", ["usage", "--json"], { encoding: "utf8", env: restrictedChildEnv(env), timeout: 60_000, windowsHide: true }));
    const r = JSON.parse(raw) as { status?: string; command?: { data?: { groups?: { buckets?: Bucket[] }[] } } };
    if (r.status !== "SUCCESS") return { error: `\`agy usage\` não devolveu a cota (status ${r.status ?? "ausente"}) — rode \`agy\` e confira o login.`, warning: null };
    buckets = (r.command?.data?.groups ?? []).flatMap((g) => g.buckets ?? []);
  } catch (e) {
    const err = e as { status?: number | null; code?: string; message?: string };
    if (err.code === "ENOENT") return { error: "`agy` não está no PATH.", warning: null };
    if (typeof err.status === "number" && err.status !== 0) {
      return { error: `\`agy usage\` saiu ${err.status} — rode \`agy\` e faça login.`, warning: null };
    }
    return { error: null, warning: `preflight do agy não concluiu (${err.message ?? "erro desconhecido"}) — seguindo sem checar.` };
  }
  // Fração ausente é cota desconhecida, não zero (changelog do `agy`: o JSON omite o que não tem).
  const unknown = !buckets.some((b) => b.id?.startsWith("gemini") && typeof b.remaining_fraction === "number");
  const low = (limit: (b: Bucket) => number) =>
    buckets.filter((b) => typeof b.remaining_fraction === "number" && b.remaining_fraction <= limit(b))
      .map((b) => `${b.id} ${Math.round(b.remaining_fraction! * 100)}% (volta ${b.reset_time})`);
  const empty = low((b) => (b.id?.startsWith("gemini") ? MIN_QUOTA : -1));
  if (empty.length) return { error: `cota do Gemini no agy esgotada: ${empty.join(", ")}`, warning: null };
  const short = low((b) => LOW_QUOTA[b.id ?? ""] ?? -1);
  const warnings = [
    unknown && "cota do Gemini indisponível no `agy usage` — seguindo sem checar.",
    short.length && `cota baixa no agy: ${short.join(", ")}. Sem cota do Claude, os destaques saem no Gemini.`,
  ].filter(Boolean);
  return { error: null, warning: warnings.join(" ") || null };
}

const TREE_KILL_EXEC = fileURLToPath(new URL("./tree-kill-exec.mjs", import.meta.url));

/**
 * `execFileSync` cujo `timeout` encerra o grupo de processos que o comando abriu
 * (ver `tree-kill-exec.mjs` para o que escapa). O prazo de fora fica 1 min além,
 * só para o caso de o supervisor travar.
 */
export function execWithTreeKill(run: Exec = execFileSync): Exec {
  const exec = (command: string, args: readonly string[], opts: Record<string, unknown> & { timeout?: number }) => {
    const { timeout } = opts;
    if (!(typeof timeout === "number" && timeout > 0)) throw new Error(`execWithTreeKill exige timeout positivo (veio ${timeout})`);
    try {
      return run(process.execPath, [TREE_KILL_EXEC, String(timeout), command, ...args], { ...opts, timeout: timeout + 60_000, windowsHide: true });
    } catch (e) {
      const err = e as { status?: number | null; code?: string; stderr?: unknown; message: string };
      // Com `code` (ENOBUFS, prazo de fora) a falha é do próprio `execFileSync`.
      if (err.code || typeof err.status !== "number") throw err;
      const stderr = String(err.stderr ?? "").trim();
      const [code, why] = stderr.endsWith(TIMED_OUT) ? ["ETIMEDOUT", "prazo esgotado, grupo de processos encerrado"]
        : stderr.endsWith(NOT_FOUND) ? ["ENOENT", "comando não encontrado"]
        : [undefined, redactDenialSecrets(stderr).slice(-600)]; // tarjar ANTES do corte (#17809)
      // A mensagem original é a linha de comando inteira do supervisor: esconderia a causa.
      err.message = `${command} saiu ${err.status}: ${why}`;
      if (code) err.code = code;
      throw err;
    }
  };
  return exec as unknown as Exec;
}

export function createAgyStageExec(run: Exec = execWithTreeKill(), exists: (p: string) => boolean = existsSync): Exec {
  const exec = (_bin: string, claudeArgs: readonly string[], opts: Record<string, unknown>) => {
    const { args, prompt, sessionId, deny } = toAgyArgs(claudeArgs);
    // Sem a skill portada o modelo improvisaria com escrita e shell liberados.
    const skill = join(String(opts.cwd ?? process.cwd()), prompt.match(/\(([^)]+SKILL\.md)\)/)![1]);
    if (!exists(skill)) throw Object.assign(new Error(`skill do agy não existe: ${skill}`), { status: 1, stdout: "", stderr: "" });
    // Filtrar aqui também (#17776): não depender do `env` que o chamador montou.
    const base = restrictedChildEnv((opts.env ?? {}) as NodeJS.ProcessEnv, STAGE_ALLOWED_SECRETS);
    const env = { ...base, ...(sessionId ? { [AGY_SESSION_ENV]: sessionId } : {}), [AGY_DENY_ENV]: JSON.stringify(deny) };
    let stdout: string;
    try {
      stdout = String(run("agy", args, {
        ...opts, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024,
        // #18177: o runner pode pedir menos (repetição limitada ao prazo de quem chama).
        timeout: Math.min((STAGE_TIMEOUT_MIN + 2) * 60_000, typeof opts.timeout === "number" ? opts.timeout : Infinity),
        input: JSON.stringify({ event: "user", message: { role: "user", content: prompt } }) + "\n",
      }));
    } catch (e) {
      const err = e as { stdout?: unknown; status?: number | null; message?: string };
      const t = toClaudeEnvelope(String(err.stdout ?? ""));
      // #17809: a mensagem e o stderr do `agy` também citam comandos.
      const message = redactDenialSecrets(t.ok ? err.message ?? "" : `${t.reason} | ${err.message ?? ""}`).slice(0, 900);
      const stderr = redactDenialSecrets(String((e as { stderr?: unknown }).stderr ?? ""));
      throw Object.assign(e as object, { stdout: t.envelope, status: err.status ?? 1, message, stderr });
    }
    const t = toClaudeEnvelope(stdout);
    if (!t.ok) throw Object.assign(new Error(t.reason), { status: 1, stdout: t.envelope, stderr: "" });
    return t.envelope;
  };
  return exec as unknown as Exec;
}
