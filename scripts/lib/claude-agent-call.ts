/**
 * claude-agent-call.ts (#16273) — chama um agente do projeto por `claude --print`
 * (assinatura, #5608) e devolve o JSON da resposta. Só lê o arquivo do agente.
 * Backend alternativo: `DIARIA_AGENT_BACKEND=claude|agy|codex` (#18007), que vale
 * só para estas chamadas; sem ele, `DIARIA_EDITION_BACKEND=agy` segue valendo.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { BACKEND_ENV } from "./agy-stage-exec.ts";
import { callClaudeCli, ClaudeCliError } from "./claude-cli-subprocess.ts";
import { callCodexAgent } from "./codex-agent-call.ts";
import { parseAgentModelSpec, stripAgentFrontmatter } from "./prompt-regression-eval.ts";
import { restrictedChildEnv } from "./stage-child-env.ts";

/** Primeiro objeto JSON da resposta. */
export function parseJsonReply<T>(text: string): T {
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error(`resposta sem JSON: ${text.slice(0, 200)}`);
  return JSON.parse(text.slice(a, b + 1)) as T;
}

/** A chamada em si falhou (login, limite de uso, prazo): repetir com outro texto não adianta. */
export class AgentCallError extends Error {}

/**
 * Separada de `DIARIA_EDITION_BACKEND` porque o runner das etapas não sabe rodar
 * `codex`: o valor lá mudaria stage, medição de uso e rótulo da ferramenta.
 */
export const AGENT_BACKEND_ENV = "DIARIA_AGENT_BACKEND";
const AGENT_BACKENDS = ["claude", "agy", "codex"] as const;
export type AgentBackend = (typeof AGENT_BACKENDS)[number];

export function resolveAgentBackend(env: NodeJS.ProcessEnv): AgentBackend {
  const asked = env[AGENT_BACKEND_ENV]?.trim();
  if (!asked) return env[BACKEND_ENV] === "agy" ? "agy" : "claude";
  const found = AGENT_BACKENDS.find((b) => b === asked);
  if (!found) throw new AgentCallError(`${AGENT_BACKEND_ENV}=${asked} desconhecido: use ${AGENT_BACKENDS.join(", ")}`);
  return found;
}

export interface AgentCallOptions {
  rootDir: string;
  /**
   * Pasta em que o agente roda. Em `--print`, `Read` fora dela é negado porque
   * ninguém concede a permissão (#16362, medido no CLI 2.1.341). Uma regra
   * `Read` no allow de settings carregado, `--allowedTools` ou `--add-dir`
   * desfazem esse limite: não passar nenhum deles aqui.
   */
  cwd: string;
  tools: readonly string[];
  timeoutMs: number;
  call?: typeof callClaudeCli;
  /** #17572: default `process.env`; o backend `agy`/`codex` troca o processo que atende. */
  env?: NodeJS.ProcessEnv;
  spawn?: typeof spawnSync;
  /** #18007: só para teste (`CODEX_ISOLATION_MEASURED`). */
  codexMeasuredPlatforms?: readonly NodeJS.Platform[];
}

/** O lookbehind mantém o custo linear em texto longo sem espaço. */
const imageNames = (text: string): string[] => text.match(/(?<![\w.-])[\w.-]+\.(?:jpe?g|png|webp)\b/gi) ?? [];

/** Imagens que o pedido cita e existem em `cwd`, para os backends que anexam em vez de ler. */
function citedImages(agent: string, input: string, opts: AgentCallOptions): string[] {
  const cited = opts.tools.includes("Read") ? [...new Set(imageNames(input))] : [];
  // Nome que só aparece dentro de URL não é pedido de anexo: não avisa (#17727).
  const asked = new Set(imageNames(input.replace(/(?::\/\/|\bwww\.)[^\s"'<>()[\]{},;|`]*/gi, " ")));
  const absent = cited.filter((n) => !existsSync(join(opts.cwd, n)));
  const missing = absent.filter((n) => asked.has(n));
  if (missing.length) console.error(`[aviso] ${agent}: imagem citada não existe em ${opts.cwd} e não foi anexada: ${missing.join(", ")}`);
  return cited.filter((n) => !absent.includes(n)).map((n) => join(opts.cwd, n));
}

/**
 * Mesmo agente pelo `agy` (`scripts/agy-agent.ts`). Lá não há leitura de disco:
 * as imagens que o pedido cita e existem em `cwd` seguem anexadas.
 */
function askAgyAgent(agent: string, input: string, opts: AgentCallOptions): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-ask-"));
  try {
    const file = join(dir, "input.txt");
    writeFileSync(file, input);
    const images = citedImages(agent, input, opts);
    const r = (opts.spawn ?? spawnSync)(
      process.execPath,
      [
        "--import", "tsx", join(opts.rootDir, "scripts", "agy-agent.ts"), "--agent", agent, "--input-file", file,
        "--timeout-seconds", String(Math.ceil(opts.timeoutMs / 1000)), ...images.flatMap((p) => ["--image", p]),
      ],
      { cwd: opts.rootDir, env: restrictedChildEnv(opts.env ?? process.env), encoding: "utf8", timeout: opts.timeoutMs * 2 + 60_000, windowsHide: true },
    );
    if (r.status !== 0) throw new AgentCallError(`${agent}: ${String(r.stderr || r.error?.message || `agy saiu ${r.status}`).trim().slice(-600)}`);
    // Avisos (ferramenta negada, modelo reserva) saem no stderr do filho, que está capturado aqui (#17652).
    // `split`, não `/^/gm`: em CRLF o `^` casa também depois do `\r` e repetiria o nome (#17803).
    if (r.stderr?.trim()) console.error(r.stderr.trim().split(/\r?\n/).map((l) => `${agent}: ${l}`).join("\n"));
    try {
      return (JSON.parse(String(r.stdout).trim().split("\n").at(-1)!) as { reply: string }).reply;
    } catch (e) {
      throw new AgentCallError(`${agent}: saída ilegível de agy-agent.ts: ${(e as Error).message}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Mesmo agente pelo `codex` (#18007): sem ferramenta, com as imagens citadas anexadas. */
function askCodexAgent(agent: string, input: string, opts: AgentCallOptions): string {
  const md = readFileSync(join(opts.rootDir, ".claude", "agents", `${agent}.md`), "utf8");
  const config = JSON.parse(readFileSync(join(opts.rootDir, "platform.config.json"), "utf8")) as { codex?: { model?: string } };
  const images = citedImages(agent, input, opts);
  const attached = images.length
    ? `Imagens anexadas, nesta ordem: ${images.map((p, k) => `${k + 1} = ${basename(p)}`).join(", ")}.`
    : "Nenhuma imagem anexada.";
  const preamble = `Você não tem ferramentas nem acesso a disco: onde as instruções mandam abrir um arquivo com Read, use a imagem anexada de mesmo nome. ${attached} Se faltar uma imagem indispensável, diga qual e não invente. Responda só o que as instruções pedem.`;
  try {
    return callCodexAgent({
      model: config.codex?.model ?? "gpt-5.6-luna",
      effort: parseAgentModelSpec(md).effort,
      prompt: `${preamble}\n\n${stripAgentFrontmatter(md).trim()}\n\n---\n\n${input}`,
      images,
      timeoutMs: opts.timeoutMs,
      env: opts.env ?? process.env,
      spawn: opts.spawn,
      measuredPlatforms: opts.codexMeasuredPlatforms,
    });
  } catch (e) {
    throw new AgentCallError(`${agent}: ${(e as Error).message}`);
  }
}

export function askProjectAgent<T>(agent: string, input: string, opts: AgentCallOptions): T {
  const backend = resolveAgentBackend(opts.env ?? process.env);
  if (backend === "agy") return parseJsonReply<T>(askAgyAgent(agent, input, opts));
  if (backend === "codex") return parseJsonReply<T>(askCodexAgent(agent, input, opts));
  const md = readFileSync(join(opts.rootDir, ".claude", "agents", `${agent}.md`), "utf8");
  const spec = parseAgentModelSpec(md);
  if (!spec.model) throw new Error(`${agent}.md sem model`);
  const ask = () =>
    (opts.call ?? callClaudeCli)(`${stripAgentFrontmatter(md).trim()}\n\n---\n\n${input}`, {
      cwd: opts.cwd,
      // #16362: o agente lê texto derivado de notícia e não precisa de chave nenhuma.
      env: restrictedChildEnv(process.env),
      model: spec.model,
      effort: spec.effort,
      maxTurns: 30,
      timeoutMs: opts.timeoutMs,
      tools: opts.tools,
      strictMcpConfig: true,
    });
  let reply: string;
  try {
    try {
      reply = ask();
    } catch (e) {
      if (!(e instanceof ClaudeCliError && e.timedOut)) throw e; // só o prazo merece repetição
      reply = ask();
    }
  } catch (e) {
    // O ClaudeCliError deixa a causa (limite de uso, login) só em stderr/stdout.
    const cause = e instanceof ClaudeCliError && !e.timedOut ? `${e.stdout}\n${e.stderr}`.trim().slice(-600) : "";
    throw new AgentCallError(`${agent}: ${cause || (e as Error).message}`);
  }
  return parseJsonReply<T>(reply);
}
