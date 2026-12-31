#!/usr/bin/env -S npx tsx
/**
 * agy-agent.ts (#17569) — despacha um agente do projeto no `agy`. É o que as
 * skills `-agy` usam no lugar de `Agent(subagent_type: ...)`.
 *
 * Uso:
 *   npx tsx scripts/agy-agent.ts --agent writer-destaque --input-file prompt.txt \
 *     --read data/editions/.../x.json --out data/editions/.../02-d1-draft.md
 *   (--read, --out e --image repetem; --input-file - lê do stdin; --model força um modelo)
 *
 * Contexto fixo do agente entra sozinho (AGENT_CONTEXT). Stdout: JSON com
 * `reply`, `model`, `fell_back`, `written`, `warnings`, `usage`. Exit 0 ok; 1
 * falha do agente; 2 uso inválido; 3 erro de preparo (o agente não rodou); 4
 * cota esgotada nos dois modelos.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { recordAgyAgentCost } from "./lib/agy-agent-cost.ts";
import { AgyAgentError, callAgyAgent } from "./lib/agy-agent-call.ts";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "agy-agent.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function main(): Promise<number> {
  let v;
  try {
    v = parseArgs({
      options: {
        agent: { type: "string" }, "input-file": { type: "string" }, model: { type: "string" },
        read: { type: "string", multiple: true }, out: { type: "string", multiple: true }, image: { type: "string", multiple: true },
        "timeout-seconds": { type: "string" },
      },
    }).values;
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  const secs = v["timeout-seconds"] === undefined ? undefined : Number(v["timeout-seconds"]);
  if (!v.agent || !v["input-file"] || (secs !== undefined && !(secs > 0))) {
    console.error("Uso: agy-agent.ts --agent NOME --input-file ARQ [--read ARQ]... [--out ARQ]... [--image ARQ]... [--model M] [--timeout-seconds N]");
    return 2;
  }
  let input: string;
  try {
    input = readFileSync(v["input-file"] === "-" ? 0 : v["input-file"], "utf8");
  } catch (e) {
    console.error(`${v.agent}: ${(e as Error).message}`);
    return 3;
  }
  try {
    const startedAt = Date.now();
    const r = await callAgyAgent({
      root: ROOT, agent: v.agent, input,
      reads: v.read, outs: v.out, images: v.image, models: v.model ? [v.model] : undefined, timeoutMs: secs && secs * 1000,
    });
    if (r.fellBack) console.error(`[aviso] cota do modelo principal esgotada: ${v.agent} rodou em ${r.model}`);
    const lost = recordAgyAgentCost({
      agent: v.agent, model: r.model, usage: r.usage, durationMs: Date.now() - startedAt,
      paths: [v["input-file"], ...(v.out ?? [])].filter((p) => p !== "-"),
    });
    if (lost) {
      r.warnings.push(lost);
      console.error(`[aviso] ${lost}`);
    }
    console.log(JSON.stringify({ agent: v.agent, reply: r.reply, model: r.model, fell_back: r.fellBack, written: r.written, warnings: r.warnings, usage: r.usage, seconds: r.seconds }));
    return 0;
  } catch (e) {
    console.error(`${v.agent}: ${(e as Error).message}`);
    if (!(e instanceof AgyAgentError)) return 1;
    return e.quota ? 4 : e.prep ? 3 : 1;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await main();
