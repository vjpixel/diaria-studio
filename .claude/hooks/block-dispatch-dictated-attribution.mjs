// PreToolUse hook (matcher Agent|Task) — nega o dispatch de um agent `dev-*`
// cujo prompt dita uma assinatura `Co-Authored-By: Claude …` de outro modelo
// que o pinado no frontmatter do agent (#15088), ou que o `model` do próprio
// dispatch, quando ele vem (#15123).
//
// A regra (#12535, item 9 de `context/overnight-dispatch-rules.md`, e a
// instrução do coordenador no SKILL.md do overnight) já existia em prosa; na
// rodada 261206d o coordenador Sonnet ditou a própria assinatura a 8
// subagentes e o fixer da PR #14970 commitou como Sonnet rodando em Opus.
// Prosa no prompt é probabilística; este guard roda antes de o subagente
// nascer. Lógica pura em `scripts/lib/dispatch-attribution.mjs`.
//
// Fail-open: payload ilegível, ferramenta que não é Agent/Task, agent que não
// é `dev-*`, ou exceção → não bloqueia.

import { fileURLToPath, pathToFileURL } from "node:url";
import { logHookBlock } from "./lib/hook-block-log.mjs";

import { evaluateDispatchAttribution, readPinnedModel } from "../../scripts/lib/dispatch-attribution.mjs";

const DEFAULT_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const AGENT_TOOLS = new Set(["Agent", "Task"]);

/** Veredito do hook para um payload PreToolUse. */
export function decideDispatchAttribution(payload, { root = DEFAULT_ROOT, readFile } = {}) {
  if (payload?.tool_name && !AGENT_TOOLS.has(payload.tool_name)) return { block: false };
  const input = payload?.tool_input ?? {};
  const subagentType = input.subagent_type;
  if (typeof subagentType !== "string") return { block: false };
  const pinnedModel = readPinnedModel(root, subagentType, readFile);
  // `model` do próprio dispatch (#15123): quando legível, é o modelo que o
  // subagente roda, e vale no lugar do frontmatter (a lib decide).
  return evaluateDispatchAttribution({
    subagentType,
    prompt: input.prompt,
    pinnedModel,
    modelOverride: input.model ?? null,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", () => {
    try {
      const payload = JSON.parse(data || "{}");
      const verdict = decideDispatchAttribution(payload);
      if (!verdict.block) return;
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: verdict.reason,
          },
        }),
      );
      logHookBlock("block-dispatch-dictated-attribution", verdict.reason);
    } catch {
      // Fail-open.
    }
  });
}
