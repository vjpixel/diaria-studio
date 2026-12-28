/**
 * claude-agent-call.ts (#16273) — chama um agente do projeto por `claude --print`
 * (assinatura, #5608) e devolve o JSON da resposta. Só lê o arquivo do agente.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { callClaudeCli, ClaudeCliError } from "./claude-cli-subprocess.ts";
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
}

export function askProjectAgent<T>(agent: string, input: string, opts: AgentCallOptions): T {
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
