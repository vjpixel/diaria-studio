/** Paridade entre o despacho pelo `agy` e os agentes do Claude Code (#17571). Só leitura. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { AGENT_CONTEXT } from "../scripts/lib/agy-agent-call.ts";
import { REQUIRED_READS } from "../.claude/hooks/require-writer-context-reads.mjs";

const REPO = resolve(import.meta.dirname, "..");

test("o contexto embutido cobre toda leitura que o hook do Claude Code exige", () => {
  for (const [agent, reads] of Object.entries(REQUIRED_READS)) {
    for (const r of reads as readonly string[]) assert.ok(AGENT_CONTEXT[agent]?.includes(r), `${agent}: ${r}`);
  }
});

test("todo agente com contexto embutido existe", () => {
  for (const agent of Object.keys(AGENT_CONTEXT)) assert.ok(existsSync(join(REPO, ".claude/agents", `${agent}.md`)), agent);
});
