/**
 * codex-agent-call.ts (#18007): agente do projeto pelo `codex exec` (assinatura
 * ChatGPT). Síncrono, como o resto de `askProjectAgent`.
 *
 * DESLIGADO por padrão: `--sandbox read-only` deixa os comandos do modelo lerem o
 * disco INTEIRO, então o isolamento depende de o modelo não ter ferramenta
 * nenhuma (flags abaixo), e isso ainda não foi medido num CLI real. Enquanto a
 * plataforma não estiver em `CODEX_ISOLATION_MEASURED`, a chamada é recusada
 * antes de abrir o processo.
 *
 * Contrato: learn.chatgpt.com/docs/developer-commands, /docs/non-interactive-mode
 * e /docs/config-file/config-reference.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizedCodexEnv } from "./codex-env.js";
import { codexCandidatePaths } from "./diaria/video-env-check.ts";
import { NOT_FOUND, TIMED_OUT } from "./tree-kill-exec.mjs";

const TREE_KILL_EXEC = fileURLToPath(new URL("./tree-kill-exec.mjs", import.meta.url));

/**
 * Plataformas em que se mediu, no CLI real, que nada fora dos anexos é lido.
 * Só entra aqui depois da medição descrita em docs/codex-image-setup.md.
 */
export const CODEX_ISOLATION_MEASURED: readonly NodeJS.Platform[] = [];

export interface CodexAgentCall {
  model: string;
  effort?: string;
  /** Instruções do agente + pedido; vai por stdin. */
  prompt: string;
  /** Caminhos absolutos: quem lê é o CLI, ao anexar, não o modelo. */
  images: readonly string[];
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  spawn?: typeof spawnSync;
  platform?: NodeJS.Platform;
  /** Só para teste. */
  measuredPlatforms?: readonly NodeJS.Platform[];
}

/** Pedidos para tirar ferramenta do modelo e config herdada; o efeito de cada um só vale depois de medido. */
const LOCKDOWN_CONFIG = [
  'forced_login_method="chatgpt"', // #5608: recusa API key guardada em ~/.codex/auth.json
  'approval_policy="never"',
  'web_search="disabled"',
  "project_doc_max_bytes=0",
  "features.shell_tool=false",
  // SEM EFEITO pela referência do Codex ("User opt-outs are ignored", #18087): não conta como
  // bloqueio. A medição tem de provar que `exec_command` não aparece só com `shell_tool=false`.
  "features.unified_exec=false",
  "features.view_image=false",
  "features.apps=false",
  "features.multi_agent=false",
  "features.memories=false",
  "features.hooks=false",
];

export function buildCodexAgentArgs(model: string, effort: string | undefined, images: readonly string[]): string[] {
  return [
    "exec", "--json", "--strict-config", "--skip-git-repo-check", "--ephemeral",
    "--ignore-user-config", "--ignore-rules", "--sandbox", "read-only",
    ...LOCKDOWN_CONFIG.flatMap((c) => ["-c", c]),
    "-m", model,
    // Repassado sem rebaixar (#18087): os níveis aceitos dependem do modelo.
    "-c", `model_reasoning_effort=${effort ?? "medium"}`,
    ...images.flatMap((p) => ["-i", p]),
    // #11296: sem o `--`, o `-i` engole o `-` do prompt.
    ...(images.length ? ["--"] : []),
    "-",
  ];
}

/** Item que não é ferramenta. Tipo novo ou desconhecido recusa a resposta. */
const HARMLESS_ITEMS = new Set(["agent_message", "reasoning", "error"]);

/** Última mensagem do agente; lança se o turno não fechou ou se alguma ferramenta rodou. */
export function parseCodexEvents(stdout: string): string {
  let reply: string | undefined;
  let completed = false;
  const failures: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: { type?: string; message?: string; error?: { message?: string }; item?: { type?: string; text?: string } };
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error(`saída do codex fora do JSONL: ${line.slice(0, 200)}`);
    }
    if (event.item && !HARMLESS_ITEMS.has(event.item.type ?? "")) {
      throw new Error(`o codex usou uma ferramenta (${event.item.type ?? "sem tipo"}): resposta descartada`);
    }
    if (event.type === "item.completed" && event.item?.type === "agent_message") reply = event.item.text;
    if (event.type === "turn.completed") completed = true;
    if (event.type === "turn.failed" || event.type === "error") failures.push(event.error?.message ?? event.message ?? event.type);
  }
  if (!completed) throw new Error(`o codex não fechou o turno: ${failures.join("; ") || "sem causa"}`);
  if (!reply?.trim()) throw new Error("o codex fechou o turno sem resposta");
  return reply;
}

export function callCodexAgent(c: CodexAgentCall): string {
  const platform = c.platform ?? process.platform;
  if (!(c.measuredPlatforms ?? CODEX_ISOLATION_MEASURED).includes(platform)) {
    throw new Error(
      `backend codex recusado em ${platform}: o isolamento de leitura ainda não foi medido (#18007, docs/codex-image-setup.md). Use o claude ou o agy.`,
    );
  }
  const run = c.spawn ?? spawnSync;
  const env = sanitizedCodexEnv(c.env) as NodeJS.ProcessEnv;
  const args = buildCodexAgentArgs(c.model, c.effort, c.images);
  // Pasta vazia: o processo não nasce no meio dos arquivos da edição.
  const cwd = mkdtempSync(join(tmpdir(), "codex-ask-"));
  try {
    // O `timeout` do `spawnSync` mata só o filho direto, e o `codex` do npm é um wrapper:
    // quem encerra o grupo no prazo é o supervisor. O prazo de fora é só para ele travar.
    // Não chamar de `exec`: o guard de windowsHide lê `exec(...)` como child_process.
    const runCodex = (bin: string) =>
      run(process.execPath, [TREE_KILL_EXEC, String(c.timeoutMs), bin, ...args], {
        cwd, env, input: c.prompt, encoding: "utf8", timeout: c.timeoutMs + 60_000, maxBuffer: 32e6, windowsHide: true,
      });
    const marked = (res: ReturnType<typeof runCodex>, mark: string) => String(res.stderr ?? "").trim().endsWith(mark);
    let r = runCodex("codex");
    // #11532: shell não interativa não tem o codex no PATH.
    if (marked(r, NOT_FOUND)) {
      const found = codexCandidatePaths(platform, homedir()).find((p) => existsSync(p));
      if (found) r = runCodex(found);
    }
    if (r.error || r.status !== 0) {
      const why = r.error?.message
        ?? (marked(r, TIMED_OUT) ? `prazo de ${c.timeoutMs}ms esgotado, grupo de processos encerrado`
          : `exit ${r.status}: ${String(r.stderr || r.stdout).trim().slice(-500)}`);
      throw new Error(`codex falhou: ${why}`);
    }
    return parseCodexEvents(String(r.stdout));
  } finally {
    try {
      rmSync(cwd, { recursive: true, force: true });
    } catch (e) {
      console.error(`[aviso] pasta temporária do codex não removida: ${(e as Error).message}`);
    }
  }
}
