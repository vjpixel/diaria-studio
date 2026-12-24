// PreToolUse hook (matcher Bash) — nega rembg/birefnet/onnxruntime fora do
// `scripts/run-heavy.ts` (#16803): o modelo passa de 7 GB e, no scope tmux da
// sessão, o OOM derruba o Claude junto.
//
// Só no Linux: é onde o run-heavy aplica teto. No Windows negar só atrapalharia.
//
// O que nega, pela POSIÇÃO de comando (citar o nome em grep, leitura, echo ou
// mensagem de commit passa):
// - o CLI `rembg` (menos `--help`/`--version`), também via `uv run`/`uvx`/`pipx run`;
// - python com `-m rembg`, `-c`/heredoc que importa rembg ou onnxruntime,
//   argumento `birefnet…`, ou o python do `.venv-rembg` rodando um script.
// Passa: `scripts/setup-rembg.py` (ele mesmo se reexecuta pelo run-heavy) e
// tudo que vem depois de `run-heavy.ts --` (ali a palavra de comando é `npx`).
// Não pega um script avulso, fora do `.venv-rembg`, que importe a biblioteca.
//
// Guard puro (roda em Worker no despachante): sem disco, sem git.

import { pathToFileURL } from "node:url";
import { ASSIGNMENT_RE, RESERVED_PREFIX, SHELLS, WRAPPERS, parseShellCommands, shellDashCScript } from "./lib/gh-pr-merge-command.mjs";

const MENTION_RE = /rembg|birefnet|onnxruntime/i;
const PYTHON_RE = /^(?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?$/i;
const REMBG_RE = /^rembg(?:\.exe)?$/i;
const IMPORT_RE =
  /(?:^|;)\s*(?:import\s+(?:[\w.]+\s*,\s*)*(?:rembg|onnxruntime)\b|from\s+(?:rembg|onnxruntime)\b[\w.]*\s+import\b)|(?:__import__|import_module)\(\s*["'](?:rembg|onnxruntime)\b/m;
/** Expansão que o lexer não resolve (`$PY`, `$(...)`). */
const OPAQUE_RE = /[\u0000-\u0004]/;
const HARMLESS_FLAG_RE = /^(?:-h|--help|--version|-V)$/;

const basename = (w) => w.split(/[\\/]/).pop() ?? w;

/** Índice da palavra de comando (pula atribuições e wrappers), ou -1. */
function headIndex(words) {
  let i = 0;
  while (i < words.length) {
    if (ASSIGNMENT_RE.test(words[i]) || RESERVED_PREFIX.has(words[i])) {
      i++;
      continue;
    }
    const name = basename(words[i]);
    const spec = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : null;
    if (!spec) return i;
    i++;
    if (name === "command" && /^-\w*[vV]/.test(words[i] ?? "")) return -1; // consulta, não execução
    while (i < words.length && words[i].startsWith("-")) {
      const flag = words[i++];
      if (flag === "--") break;
      if (spec.valueFlags.has(flag)) i++;
    }
    i += spec.positional ?? 0;
    if (spec.assignments) while (ASSIGNMENT_RE.test(words[i] ?? "")) i++;
  }
  return -1;
}

/** `{ code }`, `{ module }`, `{ script, rest }` ou `{ stdin: true }` de um `python …`. */
function readPythonArgs(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-c") return { code: args[i + 1] ?? "" };
    if (a === "-m") return { module: args[i + 1] ?? "", rest: args.slice(i + 2) };
    if (a === "-") return { stdin: true };
    if (a === "-X" || a === "-W") i++;
    else if (HARMLESS_FLAG_RE.test(a)) return {};
    else if (!a.startsWith("-")) return { script: a, rest: args.slice(i + 1) };
  }
  return { stdin: true };
}

function pythonIsHeavy(interpreter, args) {
  const p = readPythonArgs(args);
  if (p.code !== undefined) return IMPORT_RE.test(p.code);
  if (p.module !== undefined) {
    return /^rembg\b/.test(p.module) || (p.module !== "pip" && p.rest.some((w) => /birefnet/i.test(w)));
  }
  if (p.script === undefined) return false;
  if (basename(p.script) === "setup-rembg.py") return false;
  return /[\\/]?\.venv-rembg[\\/]/.test(interpreter) || p.rest.some((w) => /birefnet/i.test(w));
}

function commandIsHeavy(words, depth) {
  const i = headIndex(words);
  if (i === -1) return false;
  const head = words[i];
  const name = basename(head);
  const args = words.slice(i + 1);
  if (REMBG_RE.test(name)) return !args.some((a) => HARMLESS_FLAG_RE.test(a));
  if (PYTHON_RE.test(name)) return pythonIsHeavy(head, args);
  // `"$PY" -c "import rembg"`: o interpretador não é legível, o código é.
  if (OPAQUE_RE.test(head)) return args[0] === "-c" && IMPORT_RE.test(args[1] ?? "");
  if (name === "eval") return findHeavyModelRun(args.join(" "), depth + 1);
  if (SHELLS.has(name)) {
    const script = shellDashCScript(args, 0);
    return script !== null && findHeavyModelRun(script, depth + 1);
  }
  if (name === "uvx" || ((name === "uv" || name === "pipx") && args[0] === "run")) {
    if (args.some((a) => /^rembg(?:\[|@|==|$)/.test(a) || /birefnet/i.test(a))) return true;
    const py = args.findIndex((a) => PYTHON_RE.test(basename(a)));
    return py !== -1 && pythonIsHeavy(args[py], args.slice(py + 1));
  }
  return false;
}

/**
 * Separa os corpos de heredoc do código. `$(…)` dentro de aspas duplas volta a
 * ser código (o `git commit -m "$(cat <<'EOF' …)"` não pode ter o corpo lido
 * como comando). Heredoc sem terminador fica como está.
 */
export function splitHeredocs(command) {
  let code = "";
  const heredocs = [];
  const stack = [];
  let pending = [];
  let lineStart = 0;
  let i = 0;
  const n = command.length;
  while (i < n) {
    const ch = command[i];
    const top = stack[stack.length - 1];
    if (top === "'") {
      if (ch === "'") stack.pop();
      code += ch;
      i++;
      continue;
    }
    if (ch === "\\") {
      code += command.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      stack.push("(");
      code += "$(";
      i += 2;
      continue;
    }
    if (top === '"') {
      if (ch === '"') stack.pop();
      code += ch;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') stack.push(ch);
    else if (ch === "(") stack.push("(");
    else if (ch === ")" && top === "(") stack.pop();
    else if (ch === "#" && /(?:^|[\s;&|(])$/.test(code)) {
      const nl = command.indexOf("\n", i);
      i = nl === -1 ? n : nl;
      continue;
    } else if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<" && command[i - 1] !== "<") {
      const m = /^<<(-?)[ \t]*\\?(['"]?)([A-Za-z_]\w*)\2/.exec(command.slice(i));
      if (m) {
        pending.push({ delim: m[3], dash: m[1] === "-", at: code.length });
        i += m[0].length;
        continue;
      }
    } else if (ch === "\n" && pending.length > 0) {
      const line = code.slice(lineStart);
      let pos = i + 1;
      for (const h of pending) {
        const end = new RegExp(`^${h.dash ? "\\t*" : ""}${h.delim}\\r?$`, "m").exec(command.slice(pos));
        if (!end) break;
        heredocs.push({ line, body: command.slice(pos, pos + end.index) });
        pos += end.index + end[0].length + 1;
      }
      pending = [];
      code += "\n";
      lineStart = code.length;
      i = Math.min(pos, n);
      continue;
    }
    code += ch;
    if (ch === "\n") lineStart = code.length;
    i++;
  }
  return { code, heredocs };
}

/** O corpo vai para o stdin de um python ou de um shell da mesma linha? */
function heredocIsHeavy({ line, body }, depth) {
  return parseShellCommands(line).some((words) => {
    const i = headIndex(words);
    if (i === -1) return false;
    const name = basename(words[i]);
    const args = words.slice(i + 1);
    if (PYTHON_RE.test(name)) return readPythonArgs(args).stdin === true && IMPORT_RE.test(body);
    if (!SHELLS.has(name) || shellDashCScript(args, 0) !== null || args.some((a) => !a.startsWith("-"))) return false;
    return findHeavyModelRun(body, depth + 1);
  });
}

/** `true` quando o comando carregaria um modelo pesado fora do run-heavy. */
export function findHeavyModelRun(command, depth = 0) {
  if (typeof command !== "string" || depth > 4 || !MENTION_RE.test(command)) return false;
  const { code, heredocs } = splitHeredocs(command);
  const commands = parseShellCommands(code);
  if (commands.some((words) => commandIsHeavy(words, depth))) return true;
  // Marca do run-heavy posta à mão desliga a reexecução do setup-rembg.py.
  const forged = commands.some((words) => words.some((w) => w.startsWith("DIARIA_HEAVY_JOB=")));
  const cuts = commands.some(
    (words) => words.some((w) => basename(w) === "setup-rembg.py") && words.some((w) => w.startsWith("--input")),
  );
  if (forged && cuts) return true;
  return heredocs.some((h) => heredocIsHeavy(h, depth));
}

/** Decisão do hook: `true` para negar. */
export function shouldBlockHeavyModel(payload, platform = process.platform) {
  if (platform !== "linux") return false;
  if (payload.tool_name && payload.tool_name !== "Bash") return false;
  return findHeavyModelRun(payload.tool_input?.command);
}

export const HEAVY_MODEL_BLOCK_REASON =
  "rembg/birefnet/onnxruntime fora do teto de memória bloqueado (#16803): no scope da sessão, o OOM derruba " +
  "o Claude junto. Rode `npx tsx scripts/run-heavy.ts -- <comando>` (teto 10G, `--max` para outro; " +
  "vale também para venv temporário de teste). O recorte normal, `scripts/setup-rembg.py --input`, já passa " +
  "pelo run-heavy sozinho. Ver o item 40 de context/overnight-dispatch-rules.md.";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", () => runHook(data));
}

/** Corpo do hook (contrato do despachante, #14045). */
export function runHook(data, write = (s) => process.stdout.write(s), platform = process.platform) {
  try {
    if (!shouldBlockHeavyModel(JSON.parse(data || "{}"), platform)) return;
    write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: HEAVY_MODEL_BLOCK_REASON,
        },
      }),
    );
  } catch {
    // Fail-open: um hook quebrado não pode travar Bash legítimo.
  }
}
