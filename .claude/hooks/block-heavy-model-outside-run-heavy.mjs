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
//   script com `--model birefnet…`, ou o python do `.venv-rembg` num script.
// Passa: `scripts/setup-rembg.py` (ele mesmo se reexecuta pelo run-heavy) e
// tudo que vem depois de `run-heavy.ts --` (ali a palavra de comando é `npx`).
//
// É rede para engano, não barreira. Passam, entre outros: script avulso fora do
// `.venv-rembg`, venv ativado por `source`, pipe de texto para `python`,
// `-c "$(cat <<EOF …)"`, comando mandado ao `tmux`, nome em variável,
// `find -exec`, `flock … rembg` e `systemd-run … rembg`. Não cresça o parser
// por eles.
//
// Guard puro (roda em Worker no despachante): sem disco, sem git.

import { pathToFileURL } from "node:url";
import { ASSIGNMENT_RE, RESERVED_PREFIX, SHELLS, WRAPPERS, parseShellCommands, shellDashCScript } from "./lib/gh-pr-merge-command.mjs";

const MENTION_RE = /rembg|birefnet|onnxruntime/i;
const PYTHON_RE = /^(?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?$/i;
const REMBG_RE = /^rembg(?:\.exe)?$/i;
const IMPORT_STMT_RE =
  /(?:^|[;:])[ \t]*(?:import[ \t]+(?:[\w.]+(?:[ \t]+as[ \t]+\w+)?[ \t]*,[ \t]*)*(?:rembg|onnxruntime)\b|from[ \t]+(?:rembg|onnxruntime)\b[\w.]*[ \t]+import\b)/m;
const DYNAMIC_IMPORT_RE = /(?:__import__|import_module)\(\s*["'](?:rembg|onnxruntime)\b/g;
const PY_STRING_OR_COMMENT_RE = /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g;
/** Requisito de pacote (`--with`/`--from`) que traz o modelo. */
const HEAVY_PACKAGE_RE = /(?:^|,)(?:rembg|onnxruntime(?:-gpu)?)(?:\[|@|=|<|>|~|,|$)/i;
const HELP_FLAG_RE = /^(?:-h|--help)$/;
const UV_VALUE_FLAGS = new Set([
  "--with", "--from", "--spec", "--with-editable", "--with-requirements", "--python", "-p",
  "--directory", "--project", "--env-file", "--extra", "--group", "--index", "--index-url", "--cache-dir",
]);
/** Wrappers que o lexer compartilhado não conhece. */
const EXTRA_WRAPPERS = {
  setsid: { valueFlags: new Set() },
  ionice: { valueFlags: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid"]) },
};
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
    const spec = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : Object.hasOwn(EXTRA_WRAPPERS, name) ? EXTRA_WRAPPERS[name] : null;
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
    if (a === "-") return { stdin: true };
    if (HARMLESS_FLAG_RE.test(a)) return {};
    if (!a.startsWith("-")) return { script: a, rest: args.slice(i + 1) };
    if (a.startsWith("--")) continue;
    // Flags curtas agrupadas (`-uc`, `-Ic`): o valor é o resto ou o próximo argumento.
    for (let k = 1; k < a.length; k++) {
      if (!"cmWX".includes(a[k])) continue;
      const value = a.slice(k + 1) || (args[++i] ?? "");
      if (a[k] === "c") return { code: value };
      if (a[k] === "m") return { module: value, rest: args.slice(i + 1) };
      break;
    }
  }
  return { stdin: true };
}

/** O código Python importa rembg/onnxruntime? Import citado em string ou comentário não conta. */
function importsHeavy(code) {
  const bare = code.replace(PY_STRING_OR_COMMENT_RE, (m) => m.replace(/[^\n]/g, " "));
  if (IMPORT_STMT_RE.test(bare)) return true;
  return [...code.matchAll(DYNAMIC_IMPORT_RE)].some((m) => bare[m.index] !== " ");
}

const selectsBirefnet = (args) =>
  args.some((a, i) => /^(?:-m|--model)=birefnet/i.test(a) || ((a === "-m" || a === "--model") && /^birefnet/i.test(args[i + 1] ?? "")));

function pythonIsHeavy(interpreter, args) {
  const p = readPythonArgs(args);
  if (p.code !== undefined) return importsHeavy(p.code);
  if (p.module !== undefined) return /^rembg(?:\.|$)/.test(p.module);
  if (p.script === undefined) return false;
  if (basename(p.script) === "setup-rembg.py" || p.rest.some((a) => HELP_FLAG_RE.test(a))) return false;
  return /[\\/]?\.venv-rembg[\\/]/.test(interpreter) || selectsBirefnet(p.rest);
}

/** Argumentos de `uvx`, `uv run` ou `pipx run`: as flags deles e o comando que rodam. */
function uvIsHeavy(args, depth) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-m" || a === "--module") return /^rembg(?:\.|$)/.test(args[i + 1] ?? "");
    if (a === "--") return commandIsHeavy(args.slice(i + 1), depth);
    if (!a.startsWith("-")) return /^rembg(?:\[|@|==)/.test(a) || commandIsHeavy(args.slice(i), depth);
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (!UV_VALUE_FLAGS.has(flag)) continue;
    const value = eq > 0 ? a.slice(eq + 1) : (args[++i] ?? "");
    if (["--with", "--from", "--spec"].includes(flag) && HEAVY_PACKAGE_RE.test(value)) return true;
  }
  return false;
}

function commandIsHeavy(words, depth) {
  const i = headIndex(words);
  if (i === -1) return false;
  const head = words[i];
  const name = basename(head);
  const args = words.slice(i + 1);
  if (REMBG_RE.test(name)) return !args.some((a) => HARMLESS_FLAG_RE.test(a));
  if (PYTHON_RE.test(name)) return pythonIsHeavy(head, args);
  // `"$PY" -c "import rembg"`, `$PY -m rembg`: o interpretador não é legível, o resto é.
  if (OPAQUE_RE.test(head)) return args[0]?.startsWith("-") === true && pythonIsHeavy("", args);
  if (name === "eval") return findHeavyModelRun(args.join(" "), depth + 1);
  if (SHELLS.has(name)) {
    const script = shellDashCScript(args, 0);
    return script !== null && findHeavyModelRun(script, depth + 1);
  }
  if (name === "uvx") return uvIsHeavy(args, depth);
  if ((name === "uv" || name === "pipx") && args[0] === "run") return uvIsHeavy(args.slice(1), depth);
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
    if (PYTHON_RE.test(name)) return readPythonArgs(args).stdin === true && importsHeavy(body);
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
  } catch (err) {
    // Fail-open (um hook quebrado não pode travar Bash legítimo), mas visível.
    write(
      JSON.stringify({
        systemMessage: `block-heavy-model-outside-run-heavy (#16803) lançou (${err?.message ?? err}); guard sem decisão nesta chamada.`,
      }),
    );
  }
}
