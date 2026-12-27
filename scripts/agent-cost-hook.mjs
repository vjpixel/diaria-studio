/**
 * Hook PostToolUse/PostToolUseFailure do tool `Agent`, ligado SÓ nos spawns de
 * `edition-stage-runner.ts` via `--settings` (#17246). Anexa uma linha JSON por
 * dispatch em `$DIARIA_AGENT_COST_CAPTURE`; o runner consolida em `cost.json`.
 *
 * Nunca grava prompt nem resposta, não escreve em stdout e sempre sai 0: falha
 * de medição não pode mudar o comportamento da etapa.
 */
import { appendFileSync, readFileSync } from "node:fs";

try {
  const file = process.env.DIARIA_AGENT_COST_CAPTURE;
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (file && (input.tool_name === "Agent" || input.tool_name === "Task")) {
    const res = input.tool_response && typeof input.tool_response === "object" ? input.tool_response : {};
    appendFileSync(
      file,
      JSON.stringify({
        // `tool_response.agentType` não está na documentação (https://code.claude.com/docs/en/hooks,
        // seção "Agent"): o que vale é `tool_input.subagent_type` (#17265).
        agent_type: res.agentType ?? input.tool_input?.subagent_type ?? "general-purpose",
        status: res.status,
        model: res.resolvedModel,
        subagent_tokens: res.totalTokens,
        tool_uses: res.totalToolUseCount,
        duration_ms: res.totalDurationMs,
      }) + "\n",
    );
  }
} catch (e) {
  process.stderr.write(`agent-cost-hook: ${e?.message ?? e}\n`);
}
