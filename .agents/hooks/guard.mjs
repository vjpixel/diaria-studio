/**
 * PreToolUse do Antigravity (#17571): traduz a chamada para o formato do Claude
 * Code e roda os mesmos hooks de `.claude/settings.json`, para as duas
 * ferramentas nunca divergirem. Também aplica o bloqueio de segredos, que no
 * Claude Code mora em `permissions.deny` e o `agy` não lê.
 *
 * No `agy`, hook que quebra LIBERA a ação. Por isso todo erro do próprio guard
 * imprime `deny` e sai com 0. Hook do projeto que sai com outro código (nem 0
 * nem 2) só é registrado no stderr, como no Claude Code.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Menor que o timeout do hooks.json: estourar lá fora liberaria a ação. */
const BUDGET_MS = 140_000;

// Fronteira é "não é letra": `@.env`, `{.env,a}` e `.env*` contam; `process.env` não.
const SECRET = /(?<![\w-])(\.env(?!\.example(?![\w.-]))(?![\w-])|\.(fb-)?credentials|\.(e|en)[*?[{])|(?<![\w-])[\w-]*credentials\.json|\[\.\]env\b|(?<![\w-])(?=(?<o>[\w-]*?oauth))\k<o>[\w-]*token|\.config[/\\]+diaria\b/i;

const CONTINUATION = /\\\r?\n/g;

/**
 * O ÚNICO comando isento de `destructive`: um `git commit` sozinho com mensagem
 * literal, que o shell não executa (aspas duplas só sem `$`, crase, barra nem
 * `!`), sem nada antes nem depois. Alargar isto abre bypass: na dúvida, negar.
 * Aspa tipográfica fica de fora por segurança: o PowerShell a lê como aspa, e
 * só `wrapForGitBash` impede que ela feche a string.
 */
const LITERAL = String.raw`(?:'[^'\\\u2018-\u201f]*'|"[^"$\x60\\!\u2018-\u201f]*")`;
const PLAIN_COMMIT = new RegExp(
  String.raw`^[ \t]*git[ \t]+commit(?:[ \t]+(?:-[aqsv]+|--(?:all|amend|allow-empty|quiet|signoff|verbose)))*` +
  String.raw`(?:[ \t]+(?:-[aqsv]*m|--message)(?:[ \t]*|=)${LITERAL})+[ \t]*(?:\r?\n)?$`,
);

/** O bash apaga `\` + quebra de linha, até no meio de uma palavra: testar colado também. */
function variants(command) {
  return [command, command.replace(CONTINUATION, ""), command.replace(CONTINUATION, " ")];
}

const RM = /\brm\b/gi;
const RECURSIVE = /\s(?:-\w*r|--recursive\b)/gi;
const FORCE = /\s(?:-\w*f|--force\b)/gi;
const COMMAND_END = /[;&|\n]/g;

/**
 * `rm` seguido, antes do próximo `;&|` ou quebra de linha (que ainda vale como o
 * espaço antes de uma flag), de uma flag com `r` e outra com `f`. Uma passada
 * por padrão: um regex com lookahead é quadrático, e o hook que estoura o prazo
 * libera a ação.
 */
function forcedRm(c) {
  const at = (re) => Array.from(c.matchAll(re), (m) => m.index);
  const ends = at(COMMAND_END), recursive = at(RECURSIVE), force = at(FORCE);
  let e = 0, r = 0, f = 0;
  for (const m of c.matchAll(RM)) {
    const from = m.index + m[0].length;
    while (ends[e] < from) e++;
    while (recursive[r] < from) r++;
    while (force[f] < from) f++;
    const to = ends[e] ?? c.length;
    if (recursive[r] <= to && force[f] <= to) return true;
  }
  return false;
}

function forcedRemoveItem(c) {
  return c.split(/[\n\r\u2028\u2029]/).some((line) => {
    const hit = /\bRemove-Item\b/i.exec(line);
    if (!hit) return false;
    const rest = line.slice(hit.index + hit[0].length);
    return /-Recurse/i.test(rest) && /-Force/i.test(rest);
  });
}

const destructive = (c) => forcedRm(c) || forcedRemoveItem(c);

const QUOTE_SYNTAX = /\$(?=["'])|["']|\\(?=[\w-])/g;
/** Aspas dentro de aspas (`bash -c "sh -c '…'"`) lidas até aqui. */
const MAX_NESTING = 4;

/**
 * `rm` com as flags entre as palavras do mesmo comando, depois de o shell tirar
 * as aspas: separador citado é parte do argumento (`rm "a;b" -rf`), não fim do
 * comando. O conteúdo de cada trecho citado é lido de novo como comando, com os
 * separadores dele (`bash -c 'rm -f a; grep -r x'` não apaga com recursão).
 */
function forcedRmInWords(command, depth = 0) {
  const quotedWords = [];
  let words = [], word = "", quoted = false, open = { "'": true, '"': true };
  const endWord = () => {
    if (word) words.push(word);
    if (quoted) quotedWords.push(word);
    word = "";
    quoted = false;
  };
  const endCommand = () => {
    endWord();
    const rm = words.findIndex((w) => /\brm$/i.test(w));
    const rest = rm < 0 ? [] : words.slice(rm + 1);
    words = [];
    return rest.some((w) => /^(?:-\w*r|--recursive\b)/i.test(w)) && rest.some((w) => /^(?:-\w*f|--force\b)/i.test(w));
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\") {
      const next = command[++i] ?? "";
      if (next !== "\n") word += next;
    } else if (ch === "'" || ch === '"') {
      // Aspa sem par é texto solto; depois da primeira, não se procura de novo (custo linear).
      let end = -1;
      if (open[ch]) {
        for (let j = i + 1; j < command.length; j++) {
          if (command[j] === ch) { end = j; break; }
          if (ch === '"' && command[j] === "\\") j++;
        }
        open[ch] = end >= 0;
      }
      if (end < 0) continue;
      const inner = command.slice(i + 1, end);
      word += ch === '"' ? inner.replace(/\\(["\\$`\n])/g, (_, c) => (c === "\n" ? "" : c)) : inner;
      quoted = true;
      i = end;
    } else if (ch === "$" && (command[i + 1] === "'" || command[i + 1] === '"')) {
      continue;
    } else if (";&|\n".includes(ch)) {
      if (endCommand()) return true;
    } else if (/\s/.test(ch)) {
      endWord();
    } else {
      word += ch;
    }
  }
  // O trecho citado é relido como comando, também sem as substituições dele
  // (`bash -c 'rm x $(a; b) -rf'`); cada nível no máximo dobra o texto lido.
  const reread = (w) => forcedRmInWords(w, depth + 1) ||
    (SUBSTITUTION.test(w) && outerAndInner(w.replace(REDIRECT, " > ")).some((p) => forcedRmInWords(p, depth + 1)));
  return endCommand() || (depth < MAX_NESTING && quotedWords.some(reread));
}

/** `&` e `|` de redirecionamento (`2>&1`, `&>log`, `>|f`) não encerram o comando. */
const REDIRECT = /&>>?|[<>]&|>\|/g;

const SUBSTITUTION = /\$[({]|`|[<>]\(/;

/**
 * O comando como o `rm` o enxerga: cada `$(…)`, crase, `<(…)` e `${…}` vira uma
 * palavra (`_`), para o separador de dentro não encerrar o comando de fora.
 * Devolve também o miolo de cada um. Uma passada; o que não fecha volta como era.
 * Não reconhece `case … ;;`, `[;]` nem `@(a|b)` antes das flags.
 */
function outerAndInner(command) {
  const frames = [{ parts: [], opener: "", close: "", dq: false }], inner = [];
  let single = true;
  const push = (opener, close) => frames.push({ parts: [], opener, close, dq: false });
  for (let i = 0; i < command.length; i++) {
    const ch = command[i], next = command[i + 1], f = frames[frames.length - 1];
    if (ch === "\\") {
      f.parts.push(ch, next ?? "");
      i++;
    } else if (ch === f.close && !f.dq) {
      frames.pop();
      inner.push(f.parts.join(""));
      frames[frames.length - 1].parts.push("_");
    } else if (ch === "$" && (next === "(" || next === "{")) {
      push(ch + next, next === "(" ? ")" : "}");
      i++;
    } else if (ch === "`") {
      push(ch, ch);
    } else if (!f.dq && (ch === "<" || ch === ">") && next === "(") {
      push(ch + next, ")");
      i++;
    } else if (!f.dq && ch === "(" && f.close === ")") {
      push(ch, ")");
    } else if (ch === "'" && !f.dq && single) {
      const end = command.indexOf("'", i + 1);
      // Sem par: depois da primeira, não se procura de novo (custo linear).
      single = end >= 0;
      f.parts.push(single ? command.slice(i, end + 1) : ch);
      if (single) i = end;
    } else {
      if (ch === '"') f.dq = !f.dq;
      f.parts.push(ch);
    }
  }
  return [frames.map((f) => f.opener + f.parts.join("")).join(""), ...inner];
}

/** Campos de texto livre: citar o nome de um arquivo num texto não é abri-lo. */
const FREE_TEXT = new Set(["Content", "Target", "Replacement", "Prompt", "Message", "query", "questions", "toolSummary", "Subagents", "system_prompt"]);

function strings(v) {
  if (typeof v === "string") return [v];
  return v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
}

export function secretReason(tool, args) {
  const targets = Object.entries(args).filter(([k]) => !FREE_TEXT.has(k)).flatMap(([, v]) => strings(v));
  const command = tool === "run_command" ? String(args.CommandLine ?? "") : "";
  // O comando também é lido sem os caracteres de aspas (`.e""nv`). Nome montado por
  // variável, `$'\x2e…'` ou coringa no meio não é reconhecido: limite do leitor de texto.
  const spellings = variants(command).flatMap((c) => [c, c.replace(QUOTE_SYNTAX, "")]);
  for (const t of [...targets, ...spellings]) {
    if (SECRET.test(t)) return "Arquivo de credencial: leitura e escrita bloqueadas pelo projeto.";
  }
  // Leituras somadas: crua, sem os caracteres de aspas, por palavras, e sem
  // redirecionamentos e substituições. Só ACRESCENTAR: nenhuma substitui a crua.
  // Com aspas retiradas, texto na mesma linha que cite `rm` e as flags entre aspas
  // também é negado.
  const read = (c) => destructive(c) || destructive(c.replace(QUOTE_SYNTAX, "")) || forcedRmInWords(c);
  const forced = (c) => read(c) || outerAndInner(c.replace(REDIRECT, " > ")).some(read);
  if (!PLAIN_COMMIT.test(command) && variants(command).some(forced)) return "Remoção recursiva forçada: bloqueada pelo projeto.";
  return undefined;
}

/** Chamada do `agy` no formato que os hooks do Claude Code leem; `undefined` = nenhum hook se aplica. */
export function toClaude(tool, args) {
  switch (tool) {
    case "run_command": return { name: "Bash", input: { command: args.CommandLine ?? "" } };
    case "write_file": return { name: "Write", input: { file_path: args.Path ?? "", content: args.Content ?? "" } };
    case "edit_file": return { name: "Edit", input: { file_path: args.Path ?? "", old_string: args.Target ?? "", new_string: args.Replacement ?? "" } };
    case "ask_question": return { name: "AskUserQuestion", input: { questions: args.questions ?? [] } };
    case "call_mcp_tool": return { name: `mcp__${args.ServerName}__${args.ToolName}`, input: args.Arguments ?? {} };
    default: return undefined;
  }
}

/** Prefixos que não mudam o que roda: palavra do shell, embrulho (`timeout 5`) e atribuição. */
const PREFIX = /(?:[({!]|(?:then|do|else|elif|if|while|until|nohup|time|nice|env|exec|command)\s|timeout\s+(?:-\S+\s+)*\d+\w?\s|\w+=(?:"[^"]*"|'[^']*'|\S*)\s)\s*/y;

/** Opções do embrulho: a que leva valor o consome, e só ela. Uma leitura por token, sem retrocesso exponencial. */
const options = (valued) => String.raw`(?:(?:${valued})\s+\S+\s+|(?!(?:${valued})\s)-\S*\s+)*`;

/**
 * `PREFIX` mais os embrulhos com opção de valor (`timeout -s KILL 5`, `nice -n 10`,
 * `env -i`, `time -p`, `timeout 0.5`). É uma leitura a mais, ao lado da de
 * `PREFIX`, para nunca deixar de casar o que ela já casava.
 */
const wrapper = (timeoutFlag, envFlag, timeFlag) => new RegExp(
  "(?:" +
  [
    String.raw`timeout\s+${options(`${timeoutFlag}|--signal|--kill-after`)}(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[smhd]?|inf(?:inity)?)(?:\s+--)?\s`,
    String.raw`nice\s+${options("-n|--adjustment")}`,
    String.raw`env\s+${options(`${envFlag}|--unset|--chdir`)}`,
    String.raw`time\s+${options(`${timeFlag}|--output|--format`)}`,
    String.raw`exec\s+${options("-[cl]*a")}`,
    String.raw`command\s+(?:(?:-p|--)\s+)*`,
    String.raw`sudo\s+${options("-[^-CDRTUghprtu\s]*[CDRTUghprtu]|--user|--group|--prompt|--chdir|--host|--role|--type|--other-user|--close-from|--command-timeout|--chroot")}`,
    String.raw`stdbuf\s+${options("-[ioe]|--input|--output|--error")}`,
  ].join("|") +
  String.raw`)\s*`,
  "y",
);
/**
 * A primeira letra do grupo que leva valor o leva colado (`sudo -uroot`, `env -uTZ`)
 * e a palavra seguinte já é o comando. A leitura antiga (qualquer grupo terminado na
 * letra consome a palavra seguinte) fica ao lado: nada que ela negava passa a passar.
 */
const WRAPPERS = [
  wrapper("-[a-z]*[sk]", "-[a-z0-9]*[uC]", "-[a-z]*[of]"),
  wrapper(String.raw`-[^-sk\s]*[sk]`, String.raw`-[^-uC\s]*[uC]`, String.raw`-[^-of\s]*[of]`),
];

/** Os padrões são `y` (só casam no início) e o corte é `slice`: `sudo sudo …` longo segue linear. */
function bare(part, patterns) {
  const s = part.replace(/\s+/g, " ").trim();
  let at = 0;
  const strip = (p) => {
    p.lastIndex = at;
    if (!p.test(s)) return false;
    at = p.lastIndex;
    return true;
  };
  while (patterns.some(strip));
  return s.slice(at);
}

const SEPARATOR = /&&|\|\||(?<![>&])&(?![&>])|[;|\n]/;
/** Corta também em aspas, crase e parênteses: alcança `bash -c '…'`, `$(…)` e crases. */
const OPENING_SEPARATOR = /&&|\|\||(?<![>&])&(?![&>])|[;|\n'"`()]/;

const DOUBLE_BODY = /(?:\\.|[^"\\])*/y;
const OTHER_QUOTED = /'[^']*'|`[^`]*`|\$\([^()]*\)/y;

/**
 * Troca por `_` os separadores dentro de aspas, crase ou `$(...)`. Não é um regex
 * só porque ele era quadrático em `"\"\"…`: depois de uma aspa dupla sem par, as
 * aspas até onde a leitura parou também não têm, e não são lidas de novo.
 */
export function maskQuoted(command) {
  const opening = /["'`$]/g;
  let out = "", copied = 0, unpaired = 0;
  for (let hit; (hit = opening.exec(command)); ) {
    const start = hit.index;
    let end = -1;
    if (hit[0] !== '"') {
      OTHER_QUOTED.lastIndex = start;
      if (OTHER_QUOTED.test(command)) end = OTHER_QUOTED.lastIndex;
    } else if (start >= unpaired) {
      DOUBLE_BODY.lastIndex = start + 1;
      DOUBLE_BODY.test(command);
      const stop = DOUBLE_BODY.lastIndex;
      if (command[stop] === '"') end = stop + 1;
      else unpaired = stop;
    }
    if (end < 0) continue;
    out += command.slice(copied, start) + command.slice(start, end).replace(/[;|&\n]/g, "_");
    copied = opening.lastIndex = end;
  }
  return out + command.slice(copied);
}

/**
 * `c"ur"l`, `\gh`, `"-e"` sem as aspas, como o shell entrega o nome. Trecho citado
 * com espaço ou separador é argumento e continua citado; o miolo dele é lido do
 * mesmo jeito (`bash -c 'c""url x'`).
 */
function unquoteWords(command, depth = 0) {
  const out = [], open = { "'": true, '"': true };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\") {
      if (!/[\w-]/.test(command[i + 1] ?? "")) out.push(ch, command[++i] ?? "");
    } else if (ch === "'" || ch === '"') {
      let end = -1;
      if (open[ch]) {
        for (let j = i + 1; j < command.length; j++) {
          if (command[j] === ch) { end = j; break; }
          if (ch === '"' && command[j] === "\\") j++;
        }
        open[ch] = end >= 0;
      }
      if (end < 0) { out.push(ch); continue; }
      let inner = command.slice(i + 1, end);
      if (ch === '"') inner = inner.replace(/\\(["\\$`])/g, "$1");
      if (!/[\s;&|()<>`'"]/.test(inner)) out.push(inner);
      else out.push(ch, depth < MAX_NESTING ? unquoteWords(inner, depth + 1) : inner, ch);
      i = end;
    } else if (ch !== "$" || !/["']/.test(command[i + 1] ?? "")) {
      out.push(ch);
    }
  }
  return out.join("");
}

/**
 * Pedaços de um comando, cada um candidato a casar a lista. São três leituras
 * somadas (aspas mascaradas, cruas e abertas) porque nenhuma sozinha basta:
 * apóstrofos soltos fazem a máscara engolir o comando do meio. Pedaço a mais só
 * pede confirmação a mais; pedaço a menos libera.
 *
 * Por isso texto entre aspas que começa com comando proibido também é pedaço
 * (`--reason 'falhou (gh pr view 3)'`), assim como o valor de `MSG="falhou curl
 * x"`: recusa a mais, aceita, porque `bash -c '…'` e `X="curl …"; $X` rodam
 * esse texto. Texto assim vai por arquivo.
 *
 * Não reconhece: nome montado por variável ou `$(…)`, caminho (`/usr/bin/curl`),
 * redirecionamento antes do nome e embrulho fora de `PREFIX`/`wrapper`.
 */
export function commandParts(command) {
  const joined = [command.replace(CONTINUATION, " "), command.replace(CONTINUATION, "")];
  // As leituras sem aspas só se somam às cruas.
  return [...new Set([...joined, ...joined.map((c) => unquoteWords(c))])].flatMap((c) => {
    // Separador dentro de aspas, crase ou `$(...)` não encerra o comando.
    const masked = maskQuoted(c);
    return [masked, c].flatMap((s) => s.split(SEPARATOR)).concat(c.split(OPENING_SEPARATOR));
  }).flatMap((part) => [bare(part, [PREFIX]), ...WRAPPERS.map((w) => bare(part, [w, PREFIX]))]);
}

/** Primeira regra `Bash(...)` do Claude Code que casa algum pedaço do comando. */
export function matchBashRule(entries, command) {
  const parts = commandParts(command);
  return (entries ?? []).find((entry) => {
    const glob = /^Bash\((.*)\)$/.exec(entry)?.[1]?.replace(/:\*$/, "*");
    if (!glob) return false;
    const re = new RegExp(`^${glob.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s");
    return parts.some((c) => re.test(c));
  });
}

/** `permissions.ask` do Claude Code (só as entradas de Bash): o `agy` não lê essa lista. */
export function askedByList(settings, command) {
  // Só os pedaços: no comando inteiro o `*` atravessa `&&` e um push inofensivo pediria confirmação.
  const entry = matchBashRule(settings.permissions?.ask, command);
  return entry && `comando na lista de confirmação do projeto: ${entry}`;
}

export function hooksFor(settings, claudeTool) {
  return (settings.hooks?.PreToolUse ?? [])
    .filter((g) => !g.matcher || g.matcher === "*" || new RegExp(`^(?:${g.matcher})$`).test(claudeTool))
    .flatMap((g) => g.hooks ?? []);
}

/** Resposta de um hook do Claude Code → decisão. Código 2 é bloqueio; outro erro não bloqueia lá, e aqui também não. */
export function readClaudeHook(r, log = (m) => process.stderr.write(`guard do agy: ${m}\n`)) {
  if (r.error || r.status === null) return { deny: `hook não terminou: ${r.error?.message ?? r.signal}` };
  if (r.status === 2) return { deny: (r.stderr || "bloqueado por hook do projeto").trim() };
  if (r.status !== 0) {
    if (/Cannot find module/.test(r.stderr ?? "")) return { deny: `hook do projeto não existe: ${r.stderr.trim().slice(0, 300)}` };
    log(`hook saiu ${r.status}: ${(r.stderr ?? "").trim().slice(0, 300)}`);
  }
  const text = (r.stdout ?? "").trim();
  if (!text.startsWith("{")) return {};
  let out;
  try { out = JSON.parse(text); } catch { return { deny: "resposta de hook do projeto ilegível" }; }
  // Aviso de guard que quebrou dentro do dispatcher (#3 da review): nunca some em silêncio.
  if (out.systemMessage) log(out.systemMessage);
  const h = out.hookSpecificOutput ?? {};
  if (h.permissionDecision === "deny" || out.decision === "block") return { deny: h.permissionDecisionReason ?? out.reason ?? "bloqueado por hook do projeto" };
  return { ask: h.permissionDecision === "ask" ? h.permissionDecisionReason ?? "confirmação pedida por hook do projeto" : undefined, input: h.updatedInput };
}

/**
 * -1073741502 (0xC0000142): o Git Bash nem inicia no sandbox do terminal do `agy`
 * (o MSYS leva 0xC0000022). O evento do hook não diz se há sandbox, então o aviso
 * sai do PowerShell, depois da falha (#18031). Só avisa; ASCII e sem aspas simples.
 */
const SANDBOX_HINT = "[diaria-guard] O Git Bash falhou ao iniciar (-1073741502), sinal do sandbox do terminal do agy. " +
  "Pare e avise o editor: reabrir pelo CLI com agy --mode accept-edits (docs/antigravity-edicao.md).";

/**
 * No Windows o shell do `agy` é o PowerShell 5, e os playbooks são bash: o
 * comando segue inteiro e legível para o Git Bash. O PowerShell 5 não escapa
 * aspas duplas ao chamar programa, daí as barras. Aspa simples tipográfica
 * (U+2018 a U+201B) também fecha a string dele: dobrar todas (#17652).
 * O `agy` 1.6 chama `powershell.exe -Command`, sem arquivo .ps1, que o PowerShell 5
 * leria em cp1252 e reabriria o furo.
 */
export function wrapForGitBash(command, bash) {
  const arg = command.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1").replace(/['\u2018-\u201b]/g, "$&$&");
  const hint = `if ($LASTEXITCODE -eq -1073741502) { Write-Output '${SANDBOX_HINT}' }`;
  return `& '${bash}' -c '${arg}'; ${hint}; exit $LASTEXITCODE`;
}

export function findGitBash(platform = process.platform, exists = existsSync) {
  if (platform !== "win32") return undefined;
  return ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"].find((p) => exists(p));
}

function runHook(hook, payload, timeoutMs) {
  const sub = (s) => s.replaceAll("${CLAUDE_PROJECT_DIR}", ROOT);
  return spawnSync(sub(hook.command), (hook.args ?? []).map(sub), {
    killSignal: "SIGKILL",
    input: JSON.stringify(payload), encoding: "utf8", cwd: payload.cwd, windowsHide: true,
    shell: !hook.args, timeout: timeoutMs, env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT },
  });
}

/**
 * O comando do `agy` não enxerga o id da conversa; os scripts do repo leem a
 * sessão de `CLAUDE_CODE_SESSION_ID` (sentinela, fronteira de publicação) e o
 * backend de `DIARIA_EDITION_BACKEND`. Vale o id dado pelo runner, se houver.
 */
export function exportPrefix(sessionId) {
  const id = /^[\w-]+$/.test(sessionId ?? "") ? ` CLAUDE_CODE_SESSION_ID=${sessionId}` : "";
  return `export DIARIA_EDITION_BACKEND=agy${id}; `;
}

export function decide(event, { settings, run = runHook, now = Date.now, bash = findGitBash(), env = process.env, platform = process.platform } = {}) {
  const tool = event?.toolCall?.name;
  const args = event?.toolCall?.args ?? {};
  if (typeof tool !== "string") return { decision: "deny", reason: "guard do agy: chamada sem nome de ferramenta" };
  // O prazo conta desde aqui: as leituras do comando também gastam tempo.
  const deadline = now() + BUDGET_MS;
  const secret = secretReason(tool, args);
  if (secret) return { decision: "deny", reason: secret };
  if (tool === "run_command" && env.DIARIA_AGY_DENY) {
    // JSON inválido lança e `main` nega: lista ilegível nunca vira lista vazia.
    const rule = matchBashRule(JSON.parse(env.DIARIA_AGY_DENY), String(args.CommandLine ?? ""));
    if (rule) return { decision: "deny", reason: `negado na etapa sem supervisão: ${rule} (se é só texto citado num argumento, passe o texto por arquivo)` };
  }
  const text = (v) => typeof v === "string" && v !== "";
  if (tool === "run_command" && !text(args.CommandLine)) return { decision: "deny", reason: "guard do agy: run_command sem CommandLine" };
  if ((tool === "write_file" || tool === "edit_file") && !text(args.Path)) return { decision: "deny", reason: `guard do agy: ${tool} sem Path` };
  if (tool === "manage_task" && args.Input) return { decision: "deny", reason: "guard do agy: entrada para tarefa em execução não passa pelos hooks" };
  const claude = toClaude(tool, args);
  if (!claude) return {};
  if (!settings?.hooks?.PreToolUse) return { decision: "deny", reason: "guard do agy: settings sem hooks.PreToolUse" };
  const sessionId = env.DIARIA_AGY_SESSION_ID || event.rootConversationId || event.conversationId;
  const payload = {
    hook_event_name: "PreToolUse", tool_name: claude.name, tool_input: claude.input, tool_use_id: event.toolCall.id,
    session_id: sessionId, transcript_path: event.transcriptPath,
    cwd: args.Cwd || event.cwd || ROOT,
  };
  let ask = claude.name === "Bash" ? askedByList(settings, args.CommandLine) : undefined;
  let command;
  for (const hook of hooksFor(settings, claude.name)) {
    const left = deadline - now();
    if (left <= 0) return { decision: "deny", reason: "guard do agy: hooks do projeto estouraram o prazo" };
    const r = readClaudeHook(run(hook, payload, Math.min(left, (hook.timeout ?? 60) * 1000)));
    if (r.deny) return { decision: "deny", reason: r.deny };
    ask ??= r.ask;
    if (claude.name === "Bash" && typeof r.input?.command === "string") {
      command = r.input.command;
      payload.tool_input = { ...payload.tool_input, command };
    }
  }
  if (claude.name === "Bash" && !bash && platform === "win32") return { decision: "deny", reason: "guard do agy: Git Bash não encontrado" };
  // Sem Git Bash no Windows o shell é PowerShell, onde `export` quebraria o comando.
  if (claude.name === "Bash" && (bash || platform !== "win32")) {
    command = exportPrefix(sessionId) + (command ?? args.CommandLine ?? "");
    if (bash) command = wrapForGitBash(command, bash);
  }
  return {
    ...(ask ? { decision: "force_ask", reason: ask } : {}),
    ...(command !== undefined && command !== args.CommandLine ? { overwrite: { CommandLine: command } } : {}),
  };
}

function main() {
  let out;
  try {
    const settings = JSON.parse(readFileSync(resolve(ROOT, ".claude", "settings.json"), "utf8"));
    out = decide(JSON.parse(readFileSync(0, "utf8")), { settings });
  } catch (e) {
    out = { decision: "deny", reason: `guard do agy falhou: ${e?.message ?? e}` };
  }
  process.stdout.write(JSON.stringify(out));
}

// `realpath` nos dois: por junction ou symlink a comparação crua daria falso e nada seria negado.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
