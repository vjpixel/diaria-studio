// PreToolUse hook — recusa teste avulso por `tsx --test` (#17805).
//
// Rodado assim, o teste fica sem a barreira da suíte e deixa pastas no
// temporário (o Zen acumulou mais de 6 mil). `npm run test:file -- <arquivo>`
// faz o mesmo com a barreira e a limpeza. Só o comando executado conta: citação
// em aspas ou heredoc passa. Cobre o Bash; o `npm run` não passa por aqui.

import { pathToFileURL } from "node:url";
import { splitLiveCode, stripHeredocSpans } from "./block-handwritten-pr-checks-loop.mjs";
import { warnHookFailure } from "./lib/hook-failure-warning.mjs";

const SEPARATOR_RE = /(?:&&|;|\|\||\||&|`|\n|\(|\)|\{|\})/;
const PREFIXES = new Set(["then", "else", "elif", "do", "time", "!", "nohup", "exec", "command", "env"]);
const base = (t) => t.slice(t.lastIndexOf("/") + 1).replace(/\.cmd$/, "");

function segmentRunsTsxTest(tokens) {
  let k = 0;
  while (k < tokens.length && (PREFIXES.has(tokens[k]) || /^\w+=/.test(tokens[k]))) k++;
  if (tokens[k] === "timeout") {
    k++;
    while (k < tokens.length && (tokens[k].startsWith("-") || /^\d+[smhd]?$/.test(tokens[k]))) k++;
  }
  const cmd = base(tokens[k] ?? "");
  const rest = tokens.slice(k + 1);
  let args = null;
  if (cmd === "tsx") args = rest;
  else if (cmd === "npx") {
    const i = rest.findIndex((t) => !t.startsWith("-"));
    if (base(rest[i] ?? "") === "tsx") args = rest.slice(i + 1);
  } else if (cmd === "node" && rest.some((t, i) => t === "--import=tsx" || (t === "--import" && rest[i + 1] === "tsx"))) {
    args = rest;
  }
  if (!args) return false;
  // Só as flags antes do script: em `tsx x.ts --test`, o `--test` é do script.
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--test") return true;
    if (args[i] === "--import" || args[i] === "--require") i++;
    else if (!args[i].startsWith("-")) return false;
  }
  return false;
}

export function commandRunsTsxTest(command, depth = 0) {
  if (typeof command !== "string" || depth > 4) return false;
  const { outer, subs } = splitLiveCode(stripHeredocSpans(command));
  return (
    outer.split(SEPARATOR_RE).some((s) => segmentRunsTsxTest(s.trim().split(/\s+/).filter(Boolean))) ||
    subs.some((s) => commandRunsTsxTest(s, depth + 1))
  );
}

export const TSX_TEST_BLOCK_REASON =
  "`tsx --test` direto bloqueado (#17805): roda sem a barreira da suíte e deixa pastas no temporário. " +
  "Use `npm run test:file -- <arquivo...>`.";

export function runHook(data, write = (s) => process.stdout.write(s)) {
  try {
    const payload = JSON.parse(data || "{}");
    if (payload.tool_name && payload.tool_name !== "Bash") return;
    if (!commandRunsTsxTest(payload.tool_input?.command)) return;
    write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: TSX_TEST_BLOCK_REASON,
        },
      }),
    );
  } catch (err) {
    // Fail-open: hook quebrado não trava Bash legítimo. Avisa (#17625).
    warnHookFailure("block-tsx-test-direct", err, { write });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", () => runHook(data));
}
