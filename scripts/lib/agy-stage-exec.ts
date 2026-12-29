/**
 * Backend `agy` do laço de etapas (#17572). `runEditionStages` monta a chamada
 * do Claude Code e a entrega ao `execFn`; este adaptador a converte para o
 * `agy` e devolve a resposta no envelope do Claude Code. Assim sentinela,
 * retry, trava e registro de uso são os mesmos nos dois backends.
 */
import { execFileSync } from "node:child_process";
import { findAgyResult, type AgyUsage } from "./agy-agent-call.ts";

/** Coordena a etapa. Gemini: a cota do Claude no `agy` só cobre os destaques (#17570). */
export const AGY_STAGE_MODEL = "gemini-4-neon-medium";
/** Etapa 1 longa passa de 30 min; o Claude Code não tem teto aqui, só de turnos. */
const STAGE_TIMEOUT_MIN = 90;
/** Id que o guard informa aos hooks como sessão, no lugar do `--session-id` do Claude Code. */
export const AGY_SESSION_ENV = "DIARIA_AGY_SESSION_ID";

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

export function toAgyArgs(claudeArgs: readonly string[]): { args: string[]; prompt: string; sessionId?: string } {
  const sep = claudeArgs.indexOf("--");
  if (sep < 0 || sep !== claudeArgs.length - 2) throw new Error("chamada de etapa sem prompt posicional");
  const value = (flag: string) => { const i = claudeArgs.indexOf(flag); return i >= 0 && i < sep ? claudeArgs[i + 1] : undefined; };
  const dirs = claudeArgs.slice(0, sep).flatMap((a, i) => (a === "--add-dir" ? ["--add-dir", claudeArgs[i + 1]] : []));
  return {
    prompt: toAgyPrompt(claudeArgs[sep + 1]),
    sessionId: value("--session-id"),
    args: [
      "--input-format", "stream-json", "--output-format", "stream-json", "--mode", "accept-edits",
      "--model", AGY_STAGE_MODEL, "--settings", agySessionSettings(), ...dirs,
      "--print-timeout", `${STAGE_TIMEOUT_MIN}m`, "-p=",
    ],
  };
}

/** Resultado do `agy` no formato de `claude --output-format json`. Custo zero: a assinatura não cobra por chamada. */
export function toClaudeEnvelope(stdout: string): { envelope: string; ok: boolean; reason: string } {
  const r = findAgyResult(stdout) as { status?: string; response?: string; error?: unknown; num_turns?: number; usage?: AgyUsage } | undefined;
  const ok = r?.status === "SUCCESS";
  const error = typeof r?.error === "string" ? r.error : r?.error ? JSON.stringify(r.error) : "";
  const reason = ok ? "" : `agy ${r?.status ?? "sem resultado"}${error ? `: ${error}` : ""}`.slice(0, 600);
  const u = r?.usage ?? {};
  const cached = u.cache_read_tokens ?? 0;
  const envelope = JSON.stringify({
    type: "result", subtype: ok ? "success" : "error", is_error: !ok, result: r?.response || reason,
    ...(ok ? {} : { terminal_reason: reason }),
    num_turns: r?.num_turns, total_cost_usd: 0,
    usage: { input_tokens: Math.max(0, (u.input_tokens ?? 0) - cached), cache_read_input_tokens: cached, output_tokens: u.output_tokens ?? 0 },
  });
  return { envelope, ok, reason };
}

type Exec = typeof execFileSync;

export function createAgyStageExec(run: Exec = execFileSync): Exec {
  const exec = (_bin: string, claudeArgs: readonly string[], opts: Record<string, unknown>) => {
    const { args, prompt, sessionId } = toAgyArgs(claudeArgs);
    const env = { ...(opts.env as NodeJS.ProcessEnv), ...(sessionId ? { [AGY_SESSION_ENV]: sessionId } : {}) };
    let stdout: string;
    try {
      stdout = String(run("agy", args, {
        ...opts, env, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024,
        timeout: (STAGE_TIMEOUT_MIN + 2) * 60_000,
        input: JSON.stringify({ event: "user", message: { role: "user", content: prompt } }) + "\n",
      }));
    } catch (e) {
      const err = e as { stdout?: unknown; status?: number | null; message?: string };
      const t = toClaudeEnvelope(String(err.stdout ?? ""));
      throw Object.assign(e as object, { stdout: t.envelope, status: err.status ?? 1, message: t.ok ? err.message : `${t.reason} | ${err.message ?? ""}`.slice(0, 900) });
    }
    const t = toClaudeEnvelope(stdout);
    if (!t.ok) throw Object.assign(new Error(t.reason), { status: 1, stdout: t.envelope, stderr: "" });
    return t.envelope;
  };
  return exec as unknown as Exec;
}
