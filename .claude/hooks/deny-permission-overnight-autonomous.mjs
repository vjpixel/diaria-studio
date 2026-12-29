// PermissionRequest hook — na fase autônoma do `/diaria-overnight`, todo pedido
// de permissão vira negativa imediata (#16639). Incidente: rodada 261222c, um
// subagente ficou ~7 min parado num pedido de `git push --force-with-lease`
// (`Bash(git push *--force*)` em `ask`), sem aviso ao coordenador.
//
// Evento escolhido: `PermissionRequest`, que roda quando o Claude Code está
// prestes a pedir permissão (ou a negar sozinho o que não pode perguntar), seja
// qual for a origem: regra `ask`, conector, checagem do harness. Fonte:
// https://code.claude.com/docs/en/hooks#permissionrequest ; hooks de settings
// rodam também dentro de subagentes, com `agent_id`/`agent_type` no input
// (https://code.claude.com/docs/en/hooks#hook-locations). Conferido em
// 23/12/2026 com o Claude Code 2.1.354 (`claude -p`): disparou na sessão e no
// subagente, com o mesmo `session_id`. A doc também diz que ele não roda para
// pedido de rede de comando em sandbox.
//
// Nega, com uma única exceção (#17018): `git -C <próprio worktree> status|diff`
// somente-leitura é aprovado (`lib/safe-worktree-git-read.mjs`). Sessão
// retomada pode voltar em modo mais restrito (em 24/12, `bypassPermissions`
// virou `acceptEdits`) e essa forma passa a pedir permissão. As listas
// allow/ask/deny não mudam. Fora da rodada desta sessão, ou em qualquer falha,
// não emite nada (comportamento atual: o pedido abre).

import { pathToFileURL } from "node:url";
import { logHookBlock } from "./lib/hook-block-log.mjs";
import { isOwnAutonomousRound, studioRootFromHook } from "./lib/overnight-autonomous-session.mjs";
import { isOwnWorktreeGitRead } from "./lib/safe-worktree-git-read.mjs";
import { warnHookFailure } from "./lib/hook-failure-warning.mjs";

const PREFIX =
  "Pedido de permissão negado: rodada overnight em fase autônoma, ninguém vai aprovar (#16639). ";
const SEM_ALTERNATIVA =
  "Não reformule o comando para contornar. Sem alternativa: subagente devolve a unidade com o motivo; " +
  "o coordenador comenta na issue, marca a unidade como pulada e segue com o resto.";
// Só o coordenador recebe: um subagente leria isto como forma de desarmar os guards.
const ENCERRAR_MARKER =
  " Se a rodada já acabou e o editor está nesta sessão, encerre o marker: " +
  "`npx tsx scripts/overnight-session-marker.ts --end` (nunca com a rodada em curso).";

/** Alternativa conhecida para a chamada negada, ou `null`. */
export function alternativeFor(toolName, toolInput) {
  if (toolName === "Bash") {
    const command = String(toolInput?.command ?? "");
    if (!/\bgit\b[^\n;&|]*\bpush\b/.test(command)) return null;
    if (/\s(--force[\w-]*|-[a-zA-Z]*f[a-zA-Z]*)(?=[\s=]|$)|\s\+\S/.test(command)) {
      return (
        "Push forçado não sai: branch enviado não é rebaseado. Desfaça o rebase se preciso, faça commit " +
        "e push normal; o trem atualiza com o master."
      );
    }
    if (/--no-verify/.test(command)) return "Faça o push sem --no-verify.";
    if (/(\s|:|\/)master(?=\s|$)/.test(command)) {
      return "Nada de push no master: envie a branch da unidade e abra PR.";
    }
    return null;
  }
  if (/^mcp__.*__(send_message|reply|forward)$/.test(String(toolName))) {
    return "Não envie: crie um rascunho (create_draft) e registre a pendência na issue.";
  }
  return null;
}

export function buildDenyMessage(toolName, toolInput, agentId) {
  const alternative = alternativeFor(toolName, toolInput);
  return PREFIX + (alternative ? `${alternative} ` : "") + SEM_ALTERNATIVA + (agentId ? "" : ENCERRAR_MARKER);
}

/** Saída do hook para o payload, ou `null` (comportamento atual). */
export function decide(payload, options) {
  if (!isOwnAutonomousRound(payload?.session_id, options)) return null;
  const repoRoot = options?.repoRoot ?? studioRootFromHook();
  if (payload.tool_name === "Bash" && isOwnWorktreeGitRead(payload.tool_input?.command, payload.cwd, repoRoot)) {
    return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: {
        behavior: "deny",
        message: buildDenyMessage(payload.tool_name, payload.tool_input, payload.agent_id),
      },
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", () => {
    try {
      const output = decide(JSON.parse(data || "{}"));
      if (output) {
        process.stdout.write(JSON.stringify(output));
        const decision = output.hookSpecificOutput.decision;
        if (decision.behavior === "deny") logHookBlock("deny-permission-overnight-autonomous", decision.message);
      }
    } catch (err) {
      // Falha do hook = comportamento atual, com aviso (#17625).
      warnHookFailure("deny-permission-overnight-autonomous", err, { effect: "o pedido de permissão seguiu o fluxo normal" });
    }
  });
}
