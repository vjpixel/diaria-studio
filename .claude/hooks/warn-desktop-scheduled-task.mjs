// PreToolUse hook (matcher mcp__scheduled-tasks__create_scheduled_task) —
// lembra que agendamento roda no `300`, não no app do Claude (#16570).
//
// SÓ avisa: nunca emite `permissionDecision`, então o fluxo de permissão segue
// igual. O Claude Code entrega o `additionalContext` de um PreToolUse junto do
// resultado da ferramenta: a tarefa pode já existir quando o modelo lê, por
// isso o texto diz o que fazer com ela.
//
// Payload ilegível sai calado: o hook nunca pode impedir a ferramenta.

import { pathToFileURL } from "node:url";
import { warnHookFailure } from "./lib/hook-failure-warning.mjs";

const TOOL_NAME = "mcp__scheduled-tasks__create_scheduled_task";

/**
 * `taskId` das skills que dependem do Chrome logado e criam a tarefa no app de
 * propósito. Skill nova nessa situação entra aqui:
 * - diaria-linkedin-semanal / diaria-pacote-semanal: `postPublishTaskId`
 *   (`scripts/lib/linkedin-weekly-postpublish.ts`);
 * - diaria-serie-vertical: collab do LinkedIn e capa do YouTube, com `-rN` nas
 *   novas tentativas.
 */
export const CHROME_TASK_ID_PATTERNS = [
  /^diaria-ln-semanal-conferencia-[a-z0-9-]+$/i,
  /^diaria-linkedin-collab-[a-z0-9-]+$/i,
  /^diaria-capa-yt-[a-z0-9-]+$/i,
];

export const WARNING =
  "Agendamento vai para o `300` (unit `.timer` com `Persistent=true`), não para o app do Claude, " +
  "que só roda aberto (#16570). Use o app só se o passo depende do Chrome logado ou desta máquina, " +
  "e diga ao editor por quê. Senão, desative a tarefa criada no app e agende no `300`: " +
  "docs/scheduled-tasks-registry.md, seção 'Onde agendar'.";

/** Texto do aviso para um payload PreToolUse, ou `null` se não há o que avisar. */
export function scheduledTaskWarning(payload) {
  if (payload?.tool_name !== TOOL_NAME) return null;
  const taskId = payload.tool_input?.taskId;
  if (typeof taskId === "string" && CHROME_TASK_ID_PATTERNS.some((re) => re.test(taskId))) return null;
  return WARNING;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", () => {
    try {
      const text = scheduledTaskWarning(JSON.parse(data || "{}"));
      if (!text) return;
      process.stdout.write(
        JSON.stringify({
          systemMessage: text,
          hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text },
        }),
      );
    } catch (err) {
      // Fail-open: aviso perdido é melhor que ferramenta travada, mas não calado (#17625).
      warnHookFailure("warn-desktop-scheduled-task", err, { effect: "o agendamento não foi conferido" });
    }
  });
}
