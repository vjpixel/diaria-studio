// PreToolUse hook — recusa comando `gh` que PUBLICA texto no GitHub
// (`gh pr|issue comment|create|edit|review`, `gh api .../comments`) quando o
// texto publicado carrega um segredo com formato reconhecível (#8827).
//
// Incidente de origem (25/09/2026): a chave OpenRouter `Hrms2` do Hermes
// apareceu num comentário da PR #8800 (repositório público) e foi
// desabilitada pela OpenRouter ~minutos depois. O comentário foi postado por
// uma sessão automática do contínuo; o transcript salvo não guarda o corpo,
// então a origem exata ficou indeterminada. Em vez de corrigir UM caminho,
// este guard fecha o ponto de saída comum: todo texto que uma sessão do
// Claude Code publica no GitHub passa por um `gh` via Bash.
//
// O que é checado: o próprio comando (cobre `--body "..."`, `-b`, `-f body=`,
// heredoc) E o conteúdo de `--body-file`/`-F`/`--input` quando é um arquivo
// legível. Só padrões de ALTA especificidade (prefixo de provedor + corpo
// longo), para nunca bloquear texto que só MENCIONA o nome de uma variável.
//
// Desde o #12746 o hook também recusa `--body-file` de nome genérico em `gh
// issue|pr create|comment|edit` e avisa quando o arquivo é velho (bloco
// `evaluateBodyFileName` abaixo); essa checagem roda depois e à parte da de
// segredos.
//
// #16378: compara também com os valores reais do `.env`, e NEGA quando o
// arquivo de corpo não pode ser lido (`requiredBodyFiles`) ou quando a checagem
// quebra num comando que publica. Só o parse do payload segue fail-open, com o
// erro no stderr.
//
// #16505: comando que publica e tem heredoc sem aspas expandindo variável vinda
// de substituição de comando ou com nome de segredo é negado (`heredocSecretVars`).
//
// #16473: o que mais é lido ou negado: `bash -c`/`-lc`/`eval`; stdin por
// heredoc, `<`, ou `cat|head|tail|echo|printf` num pipe (outro produtor é
// negado); `$(cat A B)`, `$(head X)`, `$(< X)` e crase; curinga em anexo,
// expandido a partir do cwd. `$(...)` em posição que não publica (número da
// issue/PR, `-f query=`, trecho de rota `repos/.../`) não exige arquivo legível.
//
// #16505: além do Bash, olha `PowerShell`, `Monitor` e o terminal do app
// (`OTHER_SHELL_TOOLS`, matcher próprio no settings.json). Na sintaxe PowerShell
// o comando é normalizado (`fromPowerShell`) antes da mesma análise.
//
// Brechas conhecidas e deliberadamente fora de escopo deste hook — as duas
// primeiras resolvidas por `hermes/scripts/gh-wrapper.mjs` (#8884), que
// compartilha os padrões abaixo via `./lib/secret-patterns.mjs`:
// (1) corpo dinâmico (`--body "$VAR"`, `"$(outro-comando ...)"`, inclusive
//     `sed`/`jq`, e `printf "$VAR" |`) só é resolvido em runtime, este hook só
//     vê o texto do COMANDO antes de executar;
// (2) o agente Hermes (GLM) roda fora do Claude Code — hooks daqui não se
//     aplicam a esse processo;
// (3) script chamado pelo comando que roda `gh` por dentro, `$'...'` em shell
//     aninhado, e `$(...)` sem aspas entre os argumentos do `gh`, que parte o
//     comando antes do `--body-file -`;
// (4) `-f query=@arquivo`/`$(cat)` de graphql: lido se der, nunca exigido;
// (5) `$(cat a; cat b)` e `$(/bin/cat s)`;
// (6) no pre-push, tag que aponta para blob ou árvore (só a mensagem é lida);
// (7) heredoc sem aspas (#16505) expandindo variável preenchida por `read`/
//     `mapfile` de arquivo (`< arq`, `done < arq`), elemento de array depois do
//     primeiro (`x=(a $V)`), here-string sem substituição (`<<<"$V"`), `set --`
//     seguido de `$1`, e `${X:-$(...)}` ou crase escritos direto no corpo;
// (8) PowerShell: `iex`, `pwsh -c`/`cmd /c` aninhado e corpo dinâmico (`--body $v`
//     que não vem de `Get-Content`) só têm o texto do comando checado; numa aba
//     reaproveitada do terminal, caminho relativo é resolvido no cwd da sessão;
// (9) PowerShell: `Start-Process gh -ArgumentList ...` e splatting (`gh @args`)
//     montam os argumentos em execução, que o hook não vê;
// (10) PowerShell: variável indireta (`$a = Get-Content x; $b = $a; gh ...
//     --body $b`) não conta como publicada: só um nível de atribuição é
//     seguido, e `x` é lido se der, nunca exigido.
//
// Limites aceitos pelo editor em 27/12/2026, sem conserto: o guard existe contra
// engano de sessão nossa, não contra evasão deliberada. Todos LIBERAM o comando.
// (11) `--body "$(cat)"` ou `"$(cat /dev/stdin)"` no fim de um pipe (#17197);
// (12) subcomando ou `-R` vindos de substituição: `gh pr $(echo comment) …`,
//      `gh pr -R $(echo o/r) comment …`, `gh -R $(…) pr comment …` (#17197,
//      #17201), inclusive com `--body-file -`;
// (13) com `bash -c`/`eval` na linha, operando depois do redirecionamento do
//      heredoc (`cat <<'E' > f $(echo s)`, `- $(…)`, crase, `<(cat s)`) (#17201);
// (14) `--body-file` repetido dentro de substituição, com `--edit-last`:
//      `--body-file a $(echo --body-file s) --edit-last` (#17201);
// (15) entrada artificial grande custa tempo quadrático: cerca de 1 s com 60 KB
//      de `echo $(true) ; ` e 30 s com 240 KB. Acima do teto do despachante
//      (10 s no Bash) o comando não é barrado (#17201).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { logHookBlock } from "./lib/hook-block-log.mjs";
import { SECRET_PATTERNS, findSecrets, redactSecrets } from "./lib/secret-patterns.mjs";
import { loadEnvSecrets } from "./lib/env-secrets.mjs";
import { normalizeMsysPath } from "./lib/msys-path.mjs";
import { GH_PUBLISHING_SUBCOMMANDS } from "./lib/gh-publishing-subcommands.mjs";
import { hookFailureReason, warnHookFailure } from "./lib/hook-failure-warning.mjs";

export { SECRET_PATTERNS, findSecrets, redactSecrets };

// O tokenizer do guard #12009 só serve à checagem de nome do #12746. Import
// dinâmico dentro de try: se o módulo sumir ou quebrar, cai só essa checagem,
// nunca a de segredos (review da PR #12846).
let shellLib = null;
try {
  shellLib = await import("../../scripts/lib/protected-path-bash-write.mjs");
} catch (err) {
  process.stderr.write(`block-gh-comment-secrets (#12746): tokenizer indisponível, checagem de --body-file desligada: ${err?.stack ?? err}\n`);
}

// ---------------------------------------------------------------------------
// #12746 — nome único e frescor do `--body-file` de `gh issue|pr
// create|comment|edit`.
//
// Incidente: a #12547 nasceu com o corpo da #12348, byte a byte (0 edições na
// API). Causa provável: o `--body-file` apontava para um arquivo de nome
// genérico que guardava o corpo da issue anterior, e a escrita do corpo novo
// falhou ou foi para outro lugar sem sinal de erro. Mesma classe da #12169
// (comentários de outra sessão na PR errada), cujo guard cobre só o
// `gh-pr-review-api.ts`. Aqui:
//   1. recusa `--body-file`/`-F` cujo NOME não tem número de 4+ dígitos (a
//      issue/PR da unidade, `$RANDOM`, timestamp — item 9 de
//      context/overnight-dispatch-rules.md);
//   2. avisa, sem recusar, quando o arquivo foi escrito há mais de
//      BODY_FILE_STALE_MS: um corpo recém-escrito para esta chamada nunca é
//      velho.
// `-`/stdin e nome com expansão (`"$F"`, `body-$RANDOM.md`, não resolvível
// antes de rodar) ficam fora.
// ---------------------------------------------------------------------------

/** Idade a partir da qual o `--body-file` gera aviso (#12746). */
export const BODY_FILE_STALE_MS = 10 * 60 * 1000;

/** Mesma regra do `isUniqueBodyFileName` de `scripts/gh-pr-review-api.ts` (#12169): só o nome-base conta. */
export function isUniqueBodyFileName(path) {
  const base = String(path).split(/[\\/]/).pop() ?? "";
  return /\d{4,}/.test(base);
}

const GH_VALUE_FLAGS = new Set(["-R", "--repo"]);

/** `--body-file` que é stdin, não arquivo: fora da checagem de nome. */
const STDIN_BODY_FILES = new Set(["-", "/dev/stdin", "/dev/fd/0"]);

/** Todas as grafias do stdin na checagem de segredos (#17190). */
const isStdinPath = (v) => /^(?:-|\/+dev\/+(?:stdin|fd\/+0)|\/+proc\/+(?:thread-)?self\/+fd\/+0)$/.test(v);

/**
 * Valores de `--body-file`/`-F` dos `gh issue|pr create|comment|edit` do
 * comando. Usa o tokenizer de shell do guard #12009: texto entre aspas e corpo
 * de heredoc não viram comando (um corpo que CITA `gh issue comment
 * --body-file x.md` não conta).
 */
export function ghBodyFileValues(command) {
  if (typeof command !== "string" || !shellLib) return [];
  const out = [];
  for (const cmd of shellLib.tokenizeShell(command)) {
    // Pula atribuições e wrappers (`env`, `command`, `exec`, `timeout 30`,
    // `nice`, `sudo`) e desce no `xargs`.
    const w = shellLib.resolveCommandWords(cmd.words);
    let i = 0;
    if (!isGhWord(w[i])) continue;
    i++;
    while (i < w.length && w[i].startsWith("-")) i += GH_VALUE_FLAGS.has(w[i]) ? 2 : 1;
    if (!["issue", "pr"].includes(w[i]) || !["create", "new", "comment", "edit"].includes(w[i + 1])) continue;
    const args = w.slice(i + 2);
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (a === "--") break;
      let v;
      if (a === "--body-file" || a === "-F") v = args[++k];
      else if (a.startsWith("--body-file=")) v = a.slice("--body-file=".length);
      // `-Fx.md` e `-F=x.md` (o pflag do gh aceita os dois)
      else if (a.startsWith("-F") && a.length > 2) v = a.slice(a[2] === "=" ? 3 : 2);
      else continue;
      if (v == null || v === "" || STDIN_BODY_FILES.has(v)) continue;
      // Nome com expansão (`body-$RANDOM.md`, `"$F"`, `issue-$(date +%s).md`,
      // em que o tokenizer corta no `$(`) só se resolve ao rodar: fora.
      if (v.includes("$") || command.includes(`${v}$`) || command.includes(`${v}\``)) continue;
      out.push(v);
    }
  }
  return out;
}

/**
 * #12746: `{ deny, warn }` sobre os `--body-file` do comando. `deny` é string
 * de motivo (nome genérico); `warn` é string de aviso (arquivo velho).
 * `statMtimeMs(path)` devolve o mtime em ms ou lança (arquivo ausente: sem
 * aviso, o `gh` falha sozinho).
 */
export function evaluateBodyFileName(command, cwd, { statMtimeMs = (p) => statSync(p).mtimeMs, now = Date.now() } = {}) {
  const values = ghBodyFileValues(command);
  const generic = values.filter((v) => !isUniqueBodyFileName(v));
  if (generic.length) {
    return {
      deny:
        `Bloqueado (#12746): \`--body-file ${generic[0]}\` tem nome genérico. Um arquivo de corpo sem número no nome ` +
        "colide entre sessões e chamadas (a #12547 nasceu com o corpo da #12348, a PR #12135 recebeu comentários de " +
        "outra sessão, #12169). Grave o corpo num arquivo cujo nome tenha o número da issue/PR (4+ dígitos) e um " +
        "sufixo aleatório escolhido ao gravar, ex. `/tmp/issue-12746-4821.md` (num `gh issue create` o número ainda " +
        "não existe: use só os dígitos aleatórios ou um timestamp, ex. `/tmp/issue-nova-1762871234.md`), ou passe o " +
        "corpo por stdin: `--body-file - <<'EOF'` (item 9 de context/overnight-dispatch-rules.md).",
    };
  }
  const stale = [];
  for (const v of values) {
    try {
      const p = isAbsolute(v) ? v : resolvePath(cwd || process.cwd(), v);
      const age = now - statMtimeMs(p);
      if (age > BODY_FILE_STALE_MS) stale.push({ v, min: Math.round(age / 60000) });
    } catch {
      // arquivo ausente/ilegível: sem aviso
    }
  }
  if (stale.length) {
    const { v, min } = stale[0];
    return {
      warn:
        `Aviso (#12746): \`--body-file ${v}\` foi escrito há ${min} min. Um corpo recém-escrito para esta chamada ` +
        "nunca é velho: se a escrita do corpo novo falhou (o Write recusa sobrescrever arquivo que a sessão não leu), " +
        "este comando publica o texto antigo sem erro nenhum. Confira o conteúdo do arquivo antes de seguir.",
    };
  }
  return {};
}

/** A palavra é o próprio `gh` (nome, caminho ou `gh.exe`)? */
function isGhWord(word) {
  return /(?:^|[\\/])gh(?:\.exe)?$/i.test(word ?? "");
}

/** `gh.exe` vira `gh` e as flags globais antes do subcomando somem, para os regex casarem. */
function normalizeGh(command) {
  let out = command.replace(/(?<![\w.-])gh(?:\.exe)?["']?(?=\s)/gi, "gh");
  const GLOBAL_FLAGS =
    /(\bgh(?:\s+(?:pr|issue|release|gist|repo|api))?)(?:\s+(?:-R|--repo|--hostname)(?:=|\s*)(?:"[^"]*"|'[^']*'|[^\s"';&|]+))+/g;
  for (let prev = null; prev !== out; ) {
    prev = out;
    out = out.replace(GLOBAL_FLAGS, "$1");
  }
  return out;
}

/** `gh <grupo> <sub>` para todo subcomando da tabela única (#16623). */
const publishes = (group, tail = "") =>
  new RegExp(String.raw`\bgh\s+${group}\s+(?:${GH_PUBLISHING_SUBCOMMANDS[group].join("|")})\b${tail}`);

const PUBLISH_COMMAND_RES = [
  // inclui `pr merge` (#16227: o corpo do squash vira mensagem de commit pública)
  publishes("pr"),
  publishes("issue"),
  publishes("release"),
  publishes("gist"),
  // descrição do repositório é texto público (atravessa aspas e `\` + quebra)
  publishes("repo", /(?:"(?:\\.|[^"\\])*"|'[^']*'|\\\r?\n|[^\n;&|"'])*?\s(?:-d|--description)/.source),
];

/** O comando publica texto no GitHub via `gh`? */
export function isGhPublishCommand(raw) {
  if (typeof raw !== "string") return false;
  const command = normalizeGh(raw);
  return (
    PUBLISH_COMMAND_RES.some((re) => re.test(command)) ||
    // `gh api` só publica quando manda corpo (campo/arquivo) ou método de escrita.
    (/\bgh\s+api\b[\s\S]*(?:\/(?:comments|issues|pulls|reviews|releases|gists)\b|\bgraphql\b|\s["']?gists\b)/.test(command) &&
      // o valor pode vir colado à opção (`-fcampo=`, `--method=PATCH`, #16505)
      // `-i` é o único booleano curto do `gh api` e pode vir agrupado (`-if`, `-iXPOST`)
      /(?:\s-i*[fF](?:\s|=?["']?[\w.[\]-]+=)|\s--(?:field|raw-field|input)\b|\s-i*X[\s=]*["']?(?:POST|PATCH|PUT)\b|--method(?:\s+|=)["']?(?:POST|PATCH|PUT)\b)/.test(command))
  );
}

/**
 * Arquivos cujo conteúdo vira texto publicado: `--body-file`, `--notes-file`,
 * `--input`, `-F`/`-f`/`--field`/`--raw-field` com `campo=@arquivo`, e
 * substituição `$(cat arquivo)` / `$(< arquivo)`.
 *
 * Limite conhecido: substituição que não lê arquivo direto
 * (`--body "$VAR"`, `$(comando | ...)`) não é resolvível estaticamente —
 * por isso o `continuo-pr-review.sh` também redige no script.
 */
export function bodyFileArgs(command) {
  const out = [];
  for (const m of command.matchAll(/\$\(\s*(?:cat\s+|<\s*)(?:"([^"]+)"|'([^']+)'|([^\s)|;&]+))\s*\)/g)) {
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  const re =
    /(?:--body-file|--notes-file|--input|--field|--raw-field|-F|-f)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/g;
  let m;
  while ((m = re.exec(command)) !== null) {
    let v = m[1] ?? m[2] ?? m[3];
    // `gh api -F body=@arquivo` → arquivo; `-F campo=valor` literal fica no comando.
    const at = v.match(/^[^=]+=@(.+)$/);
    if (at) v = at[1];
    else if (/^[^=]+=/.test(v)) continue;
    if (v !== "-") out.push(v);
  }
  // `gh gist create arq1 arq2`: o conteúdo vem de argumentos posicionais.
  const gist = command.match(/\bgh\s+gist\s+(?:create|new)\b([^|;&]*)/);
  if (gist) {
    const toks = gist[1].match(/"[^"]+"|'[^']+'|\S+/g) ?? [];
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i].replace(/^["']|["']$/g, "");
      if (/^-/.test(t)) {
        if (/^(?:-d|--desc|-f|--filename)$/.test(t)) i++; // flag com valor
        continue;
      }
      if (t !== "-") out.push(t);
    }
  }
  return out;
}

const BODY_FLAGS = ["--body-file", "-F"];

/** Valores das flags `names` em `args` (formas `-F x`, `-Fx`, `-F=x`, `--body-file=x`). */
function flagValues(args, names) {
  const out = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === "--") break;
    for (const n of names) {
      if (a === n) out.push(args[++k] ?? "");
      else if (a.startsWith(`${n}=`)) out.push(a.slice(n.length + 1));
      else if (!n.startsWith("--") && a.startsWith(n) && a.length > n.length) out.push(a.slice(n.length));
      else continue;
      break;
    }
  }
  return out;
}

/** Texto até o script de `bash -c`/`dash -c`/`bash -o pipefail -c`/`eval`. */
const NESTED_SHELL = String.raw`(?:\b(?:ba|z|da)?sh(?:\.exe)?\s+(?:(?:--[\w-]+|[-+][A-Za-z]*o\s+\w+|-\w+)\s+)*-\w*c|\beval)`;
const BEFORE_NESTED_SCRIPT = new RegExp(`${NESTED_SHELL}\\s+$`);
const RUNS_NESTED_SCRIPT = new RegExp(`${NESTED_SHELL}\\s`);

/**
 * Comandos simples de `src`, só com o que o shell expande: saem o conteúdo de
 * aspas simples, o corpo de heredoc com delimitador entre aspas e comentários.
 * `$(...)` fica dentro do comando que o contém.
 */
function shellSegments(src, unquotedLines = []) {
  const segs = [];
  const open = []; // `(` e `$(` abertos; guarda se estava entre aspas duplas
  const heredocs = [];
  let cur = "";
  let dq = false;
  const end = () => {
    if (cur.trim()) segs.push(cur);
    cur = "";
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") {
      cur += ch + (src[++i] ?? "");
    } else if (ch === "'" && !dq) {
      const j = src.indexOf("'", i + 1);
      const stop = j === -1 ? src.length : j;
      // `bash -c '...'` e `eval '...'` executam o texto
      if (BEFORE_NESTED_SCRIPT.test(cur)) segs.push(...shellSegments(src.slice(i + 1, stop), unquotedLines));
      // nome de arquivo entre aspas simples dentro de `$(cat ...)` se mantém
      cur += /(?:\$\(|`)\s*(?:(?:cat|head|tail)\s+(?:[^\s()`]+\s+)*|<\s*)$/.test(cur) ? src.slice(i, stop + 1) : "''";
      i = stop;
    } else if (ch === '"') {
      dq = !dq;
      cur += ch;
    } else if (ch === "$" && src[i + 1] === "(") {
      open.push(dq);
      dq = false;
      cur += "$(";
      i++;
    } else if (ch === "\n") {
      while (heredocs.length) {
        const { delim, quoted } = heredocs.shift();
        while (i + 1 < src.length) {
          let e = src.indexOf("\n", i + 1);
          if (e === -1) e = src.length;
          const line = src.slice(i + 1, e).replace(/\r$/, "");
          i = e;
          if (line.replace(/^\t+/, "") === delim) break;
          if (!quoted) {
            cur += `\n${line}`;
            unquotedLines.push(line);
          }
        }
      }
      if (open.length === 0 && !dq) end();
      else cur += ch;
    } else if (dq) {
      cur += ch;
    } else if (ch === "(") {
      open.push(false);
      cur += ch;
    } else if (ch === ")") {
      if (open.length) dq = open.pop();
      cur += ch;
    } else if (ch === "<" && src[i + 1] === "<" && src[i + 2] !== "<") {
      const m = src.slice(i).match(/^<<-?\s*(\\|["']?)([A-Za-z_][\w-]*)["']?/);
      if (m) heredocs.push({ delim: m[2], quoted: m[1] !== "" });
      const text = m ? m[0] : "<<";
      cur += text;
      i += text.length - 1;
    } else if (ch === "#" && /(?:^|\s)$/.test(cur)) {
      while (i + 1 < src.length && src[i + 1] !== "\n") i++;
    } else if (open.length === 0 && (ch === ";" || ch === "|" || (ch === "&" && src[i + 1] !== ">" && !cur.endsWith(">")))) {
      end();
    } else {
      cur += ch;
    }
  }
  end();
  return segs;
}

const READERS = new Set(["cat", "head", "tail"]);

/** Comandos simples de `text`; sem tokenizer, quebra só por espaço. */
function simpleWords(text) {
  if (shellLib) {
    const c = shellLib.tokenizeShell(text)[0];
    if (!c) return { words: [], redirects: [] };
    return { words: shellLib.resolveCommandWords(c.words), redirects: c.redirects };
  }
  return { words: text.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, "")), redirects: [] };
}

/** Arquivos lidos por um `cat|head|tail` já quebrado em palavras. */
function readerFiles(words) {
  const name = words[0]?.split(/[\\/]/).pop();
  if (!READERS.has(name)) return [];
  const valueFlags = name === "cat" ? new Set() : new Set(["-n", "-c", "--lines", "--bytes"]);
  return positionals(words.slice(1), valueFlags).filter((f) => !isStdinPath(f));
}

/** `$(cat A B)`, `$(head X)`, `$(< X)` e as formas com crase: `{ index, files }`. */
function readSubstitutions(text) {
  const out = [];
  for (const m of text.matchAll(/\$\(((?:"[^"]*"|'[^']*'|[^()`"'])*)\)|`([^`]*)`/g)) {
    const inner = (m[1] ?? m[2]).trim();
    if (!/^(?:(?:cat|head|tail)\s|<)/.test(inner)) continue;
    const { words, redirects } = simpleWords(inner);
    const files = [...readerFiles(words), ...redirects.filter((r) => r.op === "<").map((r) => r.target)];
    if (!shellLib && inner.startsWith("<")) files.push(inner.slice(1).trim().replace(/^["']|["']$/g, ""));
    if (files.length) out.push({ index: m.index, files });
  }
  return out;
}

/** `\$(` e crase escapada são texto, exceto no corpo de `bash -c`/`eval`. */
function unescapedOnly(segment) {
  return RUNS_NESTED_SCRIPT.test(segment) ? segment : segment.replace(/\\\\/g, "  ").replace(/\\[$`]/g, "  ");
}

/**
 * `echo`/`printf` como comando do segmento, também depois de `then`/`do`/`else`/
 * `!`/`time`, atribuições, `(`/`{` e com caminho antes do nome (#16505).
 */
const ECHO_SEGMENT =
  /^\s*(?:(?:[({!]|(?:then|do|else|elif|if|while|until|time(?:\s+-p)?|command|builtin|exec)(?=\s)|[A-Za-z_]\w*\+?=(?:"[^"]*"|'[^']*'|[^\s"'])*(?=\s))\s*)*(?:[^\s"'=]*\/)?(?:echo|printf)\b/;

/** `case x in padrão)` e `coproc` antes do comando. */
const CASE_OR_COPROC =
  /^\s*(?:case\s+(?:"[^"]*"|'[^']*'|\S+)\s+in\s+)?(?:\(?[^\s()"'`$;&]*\)\s*)?(?:coproc\s+)?/;

/** O segmento roda `echo`/`printf`, inclusive atrás de `sudo`, `env`, `case` ou `coproc`. */
function runsEcho(segment) {
  if (ECHO_SEGMENT.test(segment)) return true;
  const bare = segment.replace(CASE_OR_COPROC, "");
  if (ECHO_SEGMENT.test(bare)) return true;
  // o tokenizer pula wrappers e as opções deles (`sudo -u x`, `env -i A=1`)
  return (shellLib?.tokenizeShell(bare) ?? []).some((c) =>
    /^(?:echo|printf)$/.test(shellLib.resolveCommandWords(c.words)[0]?.split(/[\\/]/).pop() ?? ""),
  );
}

/** Arquivos que um `echo`/`printf` de `src` de fato substitui (aspas simples e `\$(` não contam). */
function echoedFiles(src) {
  return shellSegments(src)
    .filter(runsEcho)
    .flatMap((s) => readSubstitutions(unescapedOnly(s)).flatMap((sub) => sub.files));
}

/**
 * Posição de `$(...)` cujo conteúdo não é texto publicado: número/URL/branch do
 * `gh pr|issue <sub>`, flags que só selecionam, `-f query=` e trecho de rota.
 */
const NON_TEXT_POSITION =
  /(?:\bgh\s+(?:pr|issue)\s+(?:comment|edit|review|close|merge|reopen|revert)\s+|\bgh\s+(?:release\s+upload|gist\s+edit)\s+|\s(?:-R|--repo|--label|--add-label|--remove-label|--assignee|--milestone|--base|--head|--jq|--reviewer|--match-head-commit)(?:=|\s+)|(?:\s-[fF]|\s--(?:raw-)?field)(?:=|\s*)["']?query=|\s["']?repos\/[^\s"'$]*\/)["']?$/;

/**
 * Arquivos de `$(cat ...)` que formam o que o `gh` publica: os que estão nos
 * argumentos dele, e os atribuídos a variável usada numa flag de texto.
 * `$(cat ...)` citado como texto ou em comando vizinho não conta.
 */
function substitutedFiles(command) {
  const out = [];
  const all = shellSegments(command).map(unescapedOnly);
  const assigned = {};
  for (const seg of all) {
    for (const m of seg.matchAll(/(?:^|\s)([A-Za-z_]\w*)="?(?=\$\(|`)/g)) {
      const first = readSubstitutions(seg.slice(m.index + m[0].length))[0];
      if (first?.index === 0) assigned[m[1]] = first.files;
    }
  }
  for (const seg of all) {
    if (!isGhPublishCommand(seg)) continue;
    for (const s of readSubstitutions(seg)) {
      if (!NON_TEXT_POSITION.test(normalizeGh(seg.slice(0, s.index)))) out.push(...s.files);
    }
    for (const m of seg.matchAll(
      /(?:\s(?:--body|--title|--notes|--comment|--desc|--description|--field|--raw-field|-i*[btncdfF]))(?:=|\s*)"?(?:[\w.-]+=)?\$\{?([A-Za-z_]\w*)/g,
    )) {
      if (assigned[m[1]]) out.push(...assigned[m[1]]);
    }
  }
  return out;
}

const GIST_VALUE_FLAGS = new Set(["-d", "--desc", "-f", "--filename", "-r", "--remove", "-a", "--add"]);
const RELEASE_VALUE_FLAGS = new Set(
  ["-t", "--title", "-n", "--notes", "-F", "--notes-file", "--target", "--discussion-category", "--notes-start-tag", "-R", "--repo"],
);

/** Posicionais de `args`, pulando flags e os valores das que estão em `valueFlags`. */
function positionals(args, valueFlags) {
  const out = [];
  for (let k = 0; k < args.length; k++) {
    if (args[k] === "--") return [...out, ...args.slice(k + 1)];
    if (args[k] !== "-" && args[k].startsWith("-")) {
      if (valueFlags.has(args[k])) k++;
    } else out.push(args[k]);
  }
  return out;
}

/**
 * #16378: arquivos que o comando PRECISA que sejam legíveis, porque o conteúdo
 * vira texto publicado. Mais estrito que `bodyFileArgs` (que varre `-f`/`-F` de
 * qualquer comando da linha): só argumentos do próprio `gh`.
 */
export function requiredBodyFiles(command) {
  return publishedInputs(command).files;
}

/**
 * Arquivos que o `gh` publica (`files`) e, quando o corpo vem por stdin de um
 * comando que a guarda não lê, o nome dele (`opaque`, #16473).
 */
function publishedInputs(command) {
  if (!isGhPublishCommand(command)) return { files: [], opaque: null };
  const out = substitutedFiles(command);
  const found = { opaque: null, echoed: new Map() };
  if (!shellLib) {
    // Sem tokenizer: toda flag longa de arquivo conta.
    for (const m of command.matchAll(/(?:--body-file|--notes-file)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/g)) {
      out.push(m[1] ?? m[2] ?? m[3]);
    }
  } else {
    collectGhFiles(command, out, found, null, 0);
  }
  return { files: out.filter((v) => v && !isStdinPath(v)), opaque: found.opaque };
}

const SHELLS = /(?:^|[\\/])(?:ba|z|da)?sh(?:\.exe)?$/i;

/**
 * #17190: `< /dev/stdin` e `<&N` trocam o stdin por algo que não dá para seguir.
 * `<&0` e `<&-` não trazem conteúdo novo.
 */
const hidesStdin = (c) =>
  c.redirects.some((r) => (r.op === "<" && isStdinPath(r.target)) || (r.op === "<&" && !/^(?:0|-)$/.test(r.target)));

/**
 * #17190: `<>` também alimenta o stdin. Os alvos só SOMAM à origem achada: o
 * tokenizer descarta o número do descritor, e `3<>x` não substitui o pipe.
 */
function stdinSource(src, cmds, cmd, inherited, echoed) {
  const source = pipeSource(src, cmds, cmd, inherited, echoed);
  const both = cmds
    .filter((c) => c.pipeline === cmd.pipeline)
    .flatMap((c) => c.redirects.filter((r) => r.op === "<>").map((r) => r.target));
  return both.length ? { ...source, files: [...(source?.files ?? []), ...both] } : source;
}

/**
 * De onde vem o stdin de `cmd`: `{ files, opaque }`, ou `inherited` quando nada
 * no pipe o alimenta. Heredoc e here-string não somam arquivo: o texto está no
 * próprio comando.
 *
 * #17170: subshell, grupo e bloco repassam o stdin a todos os comandos de
 * dentro. Só um `|` direto encerra a busca; o que não dá para seguir é opaco.
 */
function pipeSource(src, cmds, cmd, inherited, echoed) {
  const stages = cmds.filter((c) => c.pipeline === cmd.pipeline);
  const files = [];
  const redirected = (c) => c.redirects.filter((r) => r.op === "<").map((r) => r.target);
  if (hidesStdin(cmd)) return { files: redirected(cmd), opaque: "redirecionamento de stdin" };
  if (cmd.stdin.length || redirected(cmd).length) return { files: redirected(cmd) };
  const group = () => ({ files: [...files, ...(inherited?.files ?? [])], opaque: "grupo, subshell ou bloco" });
  let down = cmd;
  // `direct`: todo elo até aqui é `|`. Depois de um `;` num subshell alimentado
  // por pipe, os comandos anteriores são vizinhos e o stdin vem de mais atrás.
  let direct = true;
  for (let j = stages.indexOf(cmd) - 1; j >= 0; j--) {
    if (down.fromGroup) return group();
    direct &&= Boolean(down.piped);
    const c = stages[j];
    down = c;
    // resto de comando partido por substituição: nome e operandos não valem
    if (c.fragment || hidesStdin(c)) return group();
    const words = shellLib.resolveCommandWords(c.words);
    const name = words[0]?.split(/[\\/]/).pop();
    if (direct && (name === "echo" || name === "printf")) {
      // varre o comando inteiro: uma vez por `src`, não por `gh` alimentado
      if (!echoed.has(src)) echoed.set(src, echoedFiles(src));
      return { files: [...files, ...echoed.get(src)] };
    }
    if (!READERS.has(name)) return { files, opaque: name ?? "?" };
    const operands = readerFiles(words);
    files.push(...operands, ...redirected(c));
    // sem operando, ou com `-`, o leitor repassa o próprio stdin
    const usesStdin = operands.length === 0 || words.slice(1).some(isStdinPath);
    if (direct && (!usesStdin || c.stdin.length || redirected(c).length)) return { files };
  }
  if (down.fromGroup) return group();
  // Sem origem neste pipeline: outro pipe, `<` ou heredoc no comando (grupo,
  // bloco, função, `exec`) ou `<(...)`/`>(...)` pode ser o stdin daqui.
  const feedsElsewhere = (c) =>
    c.pipeline !== cmd.pipeline &&
    (c.piped || c.stdin.length > 0 || redirected(c).length > 0 || hidesStdin(c) || c.redirects.some((r) => r.op === "<>"));
  if (cmds.some(feedsElsewhere) || /[<>]\(/.test(src)) return group();
  return files.length ? { files: [...files, ...(inherited?.files ?? [])], opaque: inherited?.opaque } : inherited;
}

/** Percorre os comandos de `src`, descendo em `bash -c`, `eval` e `bash <<EOF`. */
function collectGhFiles(src, out, found, inherited, depth) {
  collectFrom(src, shellLib.tokenizeShell(src), out, found, inherited, depth);
  // #17191: a substituição sem aspas parte o `gh` e separa dele o `--body-file -`
  // e os redirecionamentos. A segunda leitura, com ele inteiro, só soma achados.
  if (/[$<>]\(|`/.test(src)) {
    const whole = [];
    collectFrom(src, shellLib.tokenizeShell(src, { inlineSubst: true }), whole, found, inherited, depth);
    for (const f of whole) {
      // nome que só existe ao rodar (`< $(echo x)`): não há arquivo para ler
      if (/[$<>]\(|`/.test(f)) found.opaque ??= "substituição de comando";
      else out.push(f);
    }
  }
}

function collectFrom(src, cmds, out, found, inherited, depth) {
  for (const cmd of cmds) {
    const w = shellLib.resolveCommandWords(cmd.words);
    const isShell = SHELLS.test(w[0] ?? "");
    if (depth < 3 && (isShell || w[0] === "eval")) {
      let script = w[0] === "eval" ? w.slice(1).join(" ") : null;
      if (isShell) {
        const c = w.findIndex((a, k) => k > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
        if (c !== -1) script = w.slice(c + 1).find((a) => !a.startsWith("-")) ?? null;
        else if (w.slice(1).every((a) => a.startsWith("-"))) script = cmd.stdin[0] ?? null;
      }
      if (script) collectGhFiles(script, out, found, stdinSource(src, cmds, cmd, inherited, found.echoed), depth + 1);
      continue;
    }
    if (!isGhWord(w[0])) continue;
    let i = 1;
    while (i < w.length && w[i].startsWith("-")) i += GH_VALUE_FLAGS.has(w[i]) ? 2 : 1;
    const group = w[i];
    // `gh pr -R o/r comment`: flags globais também entre grupo e subcomando
    let s = i + 1;
    while (s < w.length && /^(?:-R|--repo|--hostname)/.test(w[s])) s += GH_VALUE_FLAGS.has(w[s]) ? 2 : 1;
    const sub = w[s];
    const rest = w.slice(s + 1);
    const files = [];
    let gistWithoutFiles = false;
    if (group === "api") {
      // `-iF x` vale como `-F x`
      const args = w.slice(i + 1).map((a) => a.replace(/^-i+(?=[fF])/, "-"));
      files.push(...flagValues(args, ["--input"]));
      for (const v of flagValues(args, ["--field", "-F"])) {
        const at = v.match(/^[^=]+=@(.+)$/);
        // `query=@arquivo` é a consulta, não corpo publicado
        if (at && !v.startsWith("query=")) files.push(at[1]);
      }
    } else if (["issue", "pr"].includes(group) && GH_PUBLISHING_SUBCOMMANDS[group].includes(sub)) {
      files.push(...flagValues(rest, BODY_FLAGS));
    } else if (group === "release" && GH_PUBLISHING_SUBCOMMANDS.release.includes(sub)) {
      files.push(...flagValues(rest, ["--notes-file", "-F"]));
      // anexos: tudo depois da tag, sem o `#rótulo`
      if (sub !== "edit") {
        files.push(...positionals(rest, RELEASE_VALUE_FLAGS).slice(1).map((p) => p.replace(/(?<=.)#[^\\/]*$/, "")));
      }
    } else if (group === "gist" && ["create", "new"].includes(sub)) {
      files.push(...positionals(rest, GIST_VALUE_FLAGS));
      gistWithoutFiles = files.length === 0;
    } else if (group === "gist" && sub === "edit") {
      // o primeiro posicional é o id/URL do gist
      files.push(...positionals(rest, GIST_VALUE_FLAGS).slice(1), ...flagValues(rest, ["--add", "-a"]));
    }
    if (gistWithoutFiles || files.some(isStdinPath)) {
      const source = stdinSource(src, cmds, cmd, inherited, found.echoed);
      if (source?.opaque) found.opaque = source.opaque;
      files.push(...(source?.files ?? []));
    }
    out.push(...files);
  }
}

/** Um caractere casa o token `?`, `[...]` ou literal? */
function globOne(token, ch) {
  if (token === "?") return true;
  if (token.length === 1) return token === ch;
  const negated = token[1] === "!" || token[1] === "^";
  const body = token.slice(negated ? 2 : 1, -1);
  let hit = false;
  for (let i = 0; i < body.length; i++) {
    if (body[i + 1] === "-" && i + 2 < body.length) {
      hit ||= body[i] <= ch && ch <= body[i + 2];
      i += 2;
    } else hit ||= body[i] === ch;
  }
  return hit !== negated;
}

/** `name` casa o curinga `pattern`? Sem regex: volta só ao último `*` (sem retrocesso exponencial). */
function globMatch(pattern, name) {
  const tokens = pattern.match(/\*+|\[[!^]?\]?[^\]]*\]|[\s\S]/g) ?? [];
  let t = 0;
  let n = 0;
  let star = -1;
  let mark = 0;
  while (n < name.length) {
    if (tokens[t]?.startsWith("*")) {
      star = t++;
      mark = n;
    } else if (t < tokens.length && globOne(tokens[t], name[n])) {
      t++;
      n++;
    } else if (star !== -1) {
      t = star + 1;
      n = ++mark;
    } else return false;
  }
  while (tokens[t]?.startsWith("*")) t++;
  return t === tokens.length;
}

/**
 * Arquivos que casam o curinga de `p` (como o shell faria), a partir de `base`
 * quando relativo. Só o que veio do comando é curinga, nunca o `base`.
 */
function expandGlob(p, base, listDir) {
  const parts = p.replace(/\\/g, "/").split("/");
  let found = [isAbsolute(p) ? parts.shift() : base];
  for (const part of parts) {
    if (!/[*?[]/.test(part)) {
      found = found.map((d) => `${d}/${part}`);
      continue;
    }
    found = found.flatMap((d) => {
      try {
        return listDir(`${d}/`)
          .filter((n) => globMatch(part, n) && (part.startsWith(".") || !n.startsWith(".")))
          .map((n) => `${d}/${n}`);
      } catch {
        return [];
      }
    });
  }
  return found;
}

/** Expande `~` e variáveis (atribuídas no comando ou do ambiente). `null` se sobrar expansão. */
function expandPath(value, command, env) {
  let out = value.replace(/^~(?=[\\/])/, () => env.HOME ?? env.USERPROFILE ?? "~");
  // sem expansão, não varre o comando (custo por arquivo lido)
  if (!/[$`]/.test(out)) return out;
  const assigned = {};
  for (const m of command.matchAll(/(?:^|[;&|\n(]\s*)([A-Za-z_]\w*)=(?:"([^"$`]*)"|'([^']*)'|([^\s;&|"'$`()]+))(?=[ \t]*(?:$|[;&|\n)]))/g)) {
    assigned[m[1]] = m[2] ?? m[3] ?? m[4];
  }
  out =out.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, a, b) => assigned[a ?? b] ?? env[a ?? b] ?? m);
  return /[$`]/.test(out) ? null : out;
}

/** Comandos de `src`, descendo em `bash -c`, `eval` e `bash <<EOF`. */
function allCommands(src, depth = 0, opts = {}) {
  return shellLib.tokenizeShell(src, opts).flatMap((cmd, _, cmds) => {
    const w = shellLib.resolveCommandWords(cmd.words);
    const isShell = SHELLS.test(w[0] ?? "");
    if (depth >= 3 || (!isShell && w[0] !== "eval")) return [{ cmd, cmds }];
    let script = w[0] === "eval" ? w.slice(1).join(" ") : null;
    if (isShell) {
      const c = w.findIndex((a, k) => k > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
      if (c !== -1) script = w.slice(c + 1).find((a) => !a.startsWith("-")) ?? null;
      else if (w.slice(1).every((a) => a.startsWith("-"))) script = cmd.stdin[0] ?? null;
    }
    return [{ cmd, cmds, nested: Boolean(script), script },...(script ? allCommands(script, depth + 1, opts) : [])];
  });
}

const FILE_WRITE_OPS = new Set([">", ">>", ">|", "&>", "&>>", "<>", ">&"]);

/** O que `cmd` grava vem de um heredoc: `cat`/`tee` alimentado por ele, direto ou pelo pipe. */
function fedByHeredoc(cmds, cmd) {
  const w = shellLib.resolveCommandWords(cmd.words);
  const name = w[0]?.split(/[\\/]/).pop();
  if (name !== "cat" && name !== "tee") return false;
  // `cat outro - <<EOF` mistura no arquivo um conteúdo que não está no comando
  if (name === "cat" && readerFiles(w).length > 0) return false;
  // #17191: resto de comando partido por substituição: o nome pode ser operando
  if (cmd.fragment) return false;
  if (cmd.redirects.some((r) => r.op === "<" || r.op === "<>" || r.op === "<&")) return false;
  if (cmd.stdin.length > 0) return true;
  // #17170: saída de subshell (`(cat s; cat <<E) | cat > f`) ou vizinho sem
  // `|` não garante que só o heredoc chega ao arquivo.
  if (!cmd.piped || cmd.fromGroup) return false;
  const stages = cmds.filter((c) => c.pipeline === cmd.pipeline);
  const previous = stages[stages.indexOf(cmd) - 1];
  return previous !== undefined && fedByHeredoc(cmds, previous);
}

/**
 * O próprio comando escreve `value` por heredoc: o conteúdo já está no texto
 * checado. Vale só quando TODA gravação em `value` é alimentada por heredoc
 * (#16505): um heredoc em outro ponto do comando não dispensa a leitura.
 */
function writtenByHeredoc(command, value) {
  if (!shellLib || !command.includes("<<")) return false;
  // condição textual mantida: a análise abaixo só restringe o que ela já aceitava
  const v = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!new RegExp(`(?:>\\s*|\\btee\\s+)["']?${v}["']?(?=$|[\\s;&|<)])`).test(command)) return false;
  const commands = allCommands(command);
  // here-string não é heredoc: `<<<"$(cat x)"` não traz o conteúdo no comando
  const outsideBodies = commands
    .flatMap(({ cmd }) => cmd.stdin)
    .reduce((text, body) => (body ? text.split(body).join("") : text), command);
  // o `split` acima apaga o here-string real quando um corpo é só `<<<`: o
  // tokenizer, com o operador marcado, vê os que não estão em corpo nem aspas
  const marked = allCommands(command.split("<<<").join(">\u0001here "));
  const hereString = marked.some(({ cmd }) => cmd.redirects.some((r) => r.target === "\u0001here"));
  if (hereString || outsideBodies.includes("<<<")) return false;
  const writes = commands.filter(({ cmd }) => {
    const w = shellLib.resolveCommandWords(cmd.words);
    return (
      cmd.redirects.some((r) => FILE_WRITE_OPS.has(r.op) && r.target === value) ||
      (w[0]?.split(/[\\/]/).pop() === "tee" && positionals(w.slice(1), new Set()).includes(value))
    );
  });
  return writes.length > 0 && writes.every(({ cmd, cmds }) => fedByHeredoc(cmds, cmd));
}

/** Comandos que, fora por redirecionamento, não alteram um arquivo já gravado. */
const CANNOT_REWRITE = new Set(
  ["cat", "tee", "head", "tail", "wc", "grep", "ls", "test", "[", "[[", "echo", "printf", "true", "false", ":", "sleep", "date", "pwd", "cd", "mkdir", "rm", "fi", "done"],
);

/**
 * `set` só com as opções usuais (#16505): `set -C` faz o `>` falhar e sobra o
 * conteúdo antigo; sem argumento, imprime todas as variáveis.
 */
const isPlainSet = (args) => args.length > 0 && args.every((a) => /^(?:[-+][euxo]+|pipefail|errexit|nounset|xtrace)$/.test(a));

/** `git fetch` de remoto por nome (#16505): `--upload-pack` e URL `ext::` rodam comando. */
const isPlainFetch = (args, value) =>
  args[0] === "fetch" &&
  args.slice(1).every((a) => /^(?:-q|--quiet|-p|--prune|--tags|--no-tags|\w[\w./-]*)$/.test(a)) &&
  !/(?:^|[\\/])(?:\.git[\\/]|FETCH_HEAD$)/i.test(value);

const baseName = (p) => p.split(/[\\/]/).pop();
const sameName = (a, b) => baseName(a).toLowerCase() === baseName(b).toLowerCase();

/** Redirecionamento que com certeza não grava outra coisa em `value` (nem em outra grafia dele). */
function writesElsewhere({ op, target }, value) {
  if (!FILE_WRITE_OPS.has(op) || target === "/dev/null" || (op === ">&" && /^(?:\d+|-)$/.test(target))) return true;
  // `value` exato: quem grava é conferido por `writtenByHeredoc`. Sem distinção de maiúsculas (NTFS/APFS).
  return target === value || (!/[$`*?[{~]/.test(target) && !sameName(target, value));
}

/** `git branch --show-current` só lê; é o `--head` usual do `gh pr create`. */
const isShowCurrent = (words) => words.length === 3 && words.join(" ") === "git branch --show-current";

/** Palavra cujo valor só existe ao rodar. */
const isRuntimeWord = (a) => /\$|`|<\(/.test(a ?? "");

/** `gh` que grava arquivo, ou cujo grupo/subcomando não está escrito no comando. */
function ghMayRewrite(args) {
  if (args.some((a) => ["download", "clone", "checkout"].includes(a))) return true;
  const [group, sub] = positionals(args, new Set(["-R", "--repo", "--hostname"]));
  // em `gh api` o 2º posicional é a rota, não um subcomando
  return isRuntimeWord(group) || (group !== "api" && isRuntimeWord(sub));
}

/** O comando pode reescrever `value` (`cp`, `mv`, `sed -i`, redirecionamento sem heredoc...)? */
function mayRewrite({ cmd, cmds, nested }, value) {
  if (!cmd.redirects.every((r) => writesElsewhere(r, value))) return true;
  if (cmd.redirects.some((r) => FILE_WRITE_OPS.has(r.op) && r.target === value) && !fedByHeredoc(cmds, cmd)) return true;
  if (nested) return false; // `bash -c`/`eval`: os comandos de dentro são conferidos um a um
  const [head, ...args] = shellLib.resolveCommandWords(cmd.words);
  if (head === undefined) return false;
  const name = baseName(head);
  if (name === "gh") return ghMayRewrite(args);
  if (name === "set") return !isPlainSet(args);
  if (name === "git") {
    // só `git` como 1ª palavra crua: `GIT_SSH_COMMAND=... git fetch` roda o que quiser
    if (cmd.words[0] === "git" && isPlainFetch(args, value)) return false;
    if (isShowCurrent(cmd.words)) return false;
    return !/^(?:add|commit|push|status)$/.test(args[0] ?? "") || args.some((a) => a.startsWith("--output"));
  }
  if (name === "tee") {
    // `tee` no próprio `value` só com heredoc; destino com expansão pode cair nele
    if (args.includes(value)) return !fedByHeredoc(cmds, cmd);
    return args.some((a) => /[$`*?[{~]/.test(a) || (!a.startsWith("-") && sameName(a, value)));
  }
  return !CANNOT_REWRITE.has(name);
}

/**
 * O comando atribui variável de shell? Se ela já é exportada
 * (`GIT_SSH_COMMAND`, `HOME`, `PATH`), muda o que o `git fetch` executa.
 */
function setsVariable({ cmd }) {
  const [head, ...args] = shellLib.resolveCommandWords(cmd.words);
  return (
    cmd.words.some((w) => /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=|\$\{\w+:?=/.test(w)) ||
    // `-v` pode vir de expansão no 1º argumento
    (baseName(head ?? "") === "printf" && /^-v|[$`]/.test(args[0] ?? ""))
  );
}

/** `value` relativo e um `cd` depois do comando que o grava: o publicado pode ser outro arquivo. */
function cdAfterWrite(commands, value) {
  if (isAbsolute(value)) return false;
  const words = ({ cmd }) => shellLib.resolveCommandWords(cmd.words);
  const at = commands.findIndex((c) => {
    if (c.cmd.redirects.some((r) => FILE_WRITE_OPS.has(r.op) && r.target === value)) return true;
    const [head, ...args] = words(c);
    return baseName(head ?? "") === "tee" && args.includes(value);
  });
  return at !== -1 && commands.slice(at + 1).some((c) => baseName(words(c)[0] ?? "") === "cd");
}

/** Há substituição de comando em `text` (`\$(` e crase escapada são texto)? */
const hasSubstitution = (text) => /\$\(|`/.test(text.replace(/\\\\/g, "  ").replace(/\\[$`]/g, "  "));

/**
 * #17191: comandos para a checagem de reescrita. A leitura que parte o comando
 * na substituição transforma o resto (`--body-file x`) num "comando"; esta o
 * mantém inteiro e ainda lista os de dentro da substituição. Com `bash -c` ou
 * `eval` no meio, vale a leitura partida, que é a mais estrita.
 */
function rewriteCandidates(command, split) {
  if (split.some((c) => c.nested !== undefined)) return split;
  return allCommands(command, 0, { inlineSubst: true });
}

/**
 * #16505: o comando grava `value` por heredoc, mas o que será publicado pode não
 * ser o texto do heredoc: outro comando da linha pode reescrever o arquivo, um
 * `cd` depois pode apontar para outro, ou um heredoc sem aspas substitui saída
 * de comando.
 */
function heredocContentUnverifiable(command, value) {
  if (!shellLib || !command.includes("<<")) return false;
  const v = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!new RegExp(`(?:>\\s*|\\btee\\s+)["']?${v}["']?(?=$|[\\s;&|<)])`).test(command)) return false;
  const commands = allCommands(command);
  const candidates = rewriteCandidates(command, commands);
  if (candidates.some((c) => mayRewrite(c, value)) || cdAfterWrite(commands, value)) return true;
  const fetches = commands.some(({ cmd }) => cmd.words[0] === "git" && cmd.words[1] === "fetch");
  // as duas leituras: só a inteira vê o 1º argumento do `printf` vindo de substituição
  if (fetches && [...commands, ...candidates].some(setsVariable)) return true;
  // linhas de corpo sem aspas pela posição (`shellSegments`): citar a linha de
  // abertura em outro heredoc não esconde o operador real
  const unquotedLines = [];
  for (const src of [command, ...commands.map((c) => c.script)]) if (src) shellSegments(src, unquotedLines);
  if (unquotedLines.some(hasSubstitution)) return true;
  // operador citado dentro de um corpo que é só texto não conta
  const operators = commands
    .filter(({ nested }) => !nested)
    .flatMap(({ cmd }) => cmd.stdin)
    .reduce((text, body) => (body ? text.split(body).join("") : text), command);
  if (!/(?<!<)<<(?!<)-?[ \t]*[A-Za-z0-9_]/.test(operators)) return false;
  return commands.flatMap(({ cmd }) => cmd.stdin).some(hasSubstitution);
}

/** Nome de variável que costuma guardar segredo. `PWD`/`OLDPWD` não casam. */
const SECRET_VAR_NAME = /TOKEN|SECRET|PASSW|SENHA|CREDENTIAL|API_?KEY|WEBHOOK|(?:^|_)(?:KEYS?|PAT|PASS|DSN)(?:_|$)/i;

/**
 * O valor de shell que começa em `from` tem substituição de comando? (`$((` é
 * aritmética.) Com `truncated`, `src` é um recorte: chegar ao fim dele sem o
 * valor terminar responde `true`.
 */
function valueHasSubstitution(src, from, truncated = false) {
  // array `x=( $(...) )`: os parênteses e espaços não encerram o valor
  if (src[from] === "(") {
    const array = src.slice(from);
    return /^\([^;]*?(?:\$\((?!\()|`)/.test(array) || (truncated && !array.includes(";"));
  }
  let dq = false;
  for (let i = from; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") i++;
    else if (ch === "'" && !dq) {
      const j = src.indexOf("'", i + 1);
      i = j === -1 ? src.length : j;
    } else if (ch === '"') dq = !dq;
    else if (ch === "`" || (ch === "$" && src[i + 1] === "(" && src[i + 2] !== "(")) return true;
    else if (!dq && /[\s;&|<>()]/.test(ch)) return false;
  }
  return truncated;
}

/** `$VAR`/`${VAR...}` expandidos em `text` (`\$` é texto; `${#VAR}` é só o tamanho). */
const expandedVars = (text) =>
  [...text.replace(/\\\\/g, "  ").replace(/\\\$/g, "  ").matchAll(/\$(?:\{!?)?([A-Za-z_]\w*)/g)].map((m) => m[1]);

/** Trecho máximo analisado por atribuição: sem teto, o custo é quadrático e passa do timeout do hook. */
export const ASSIGN_VALUE_LIMIT = 4096;

/**
 * Variáveis que recebem saída de comando ou cópia de nome de segredo em algum dos
 * `sources`, direto ou por outra variável. Varre o texto cru de propósito: marcar
 * a mais só nega mais.
 */
function substitutionVars(sources) {
  const tainted = new Set();
  const copies = [];
  for (const src of sources) {
    for (const m of src.matchAll(/(?<![\w$.-])([A-Za-z_]\w*)(?:\[[^\]\n]*\])?[+:]?=/g)) {
      if (tainted.has(m[1])) continue;
      const from = m.index + m[0].length;
      const chunk = src.slice(from, from + ASSIGN_VALUE_LIMIT + 1);
      const truncated = chunk.length > ASSIGN_VALUE_LIMIT;
      if (valueHasSubstitution(chunk, 0, truncated)) tainted.add(m[1]);
      const value = /^(?:"[^"]*"|'[^']*'|[^\s;&|"']+)*/.exec(chunk)[0];
      // valor que não termina dentro do teto: não dá para conferir, conta como contaminado
      if (truncated && (value.length >= chunk.length || /["']/.test(chunk[value.length]))) tainted.add(m[1]);
      for (const ref of expandedVars(value)) copies.push([m[1], ref]);
    }
    // `cmd | while read x`, `cmd | { read x; }` e laço alimentado por `done < <(...)`
    const readNames = [...src.matchAll(/\|\s*(?:[{(]\s*)?(?:(?:while|until)\s+)?(?:IFS=(?:'[^'\n]*'|"[^"\n]*"|[^\s;|&'"]*)\s+)?(?:read|mapfile|readarray)\b([^;\n|&<>]*)/g)];
    if (/(?:\bdone|\})\s*(?:\d*<\s*<\(|<<<\s*["']?(?:\$\(|`))/.test(src)) {
      readNames.push(...src.matchAll(/\b(?:read|mapfile|readarray)\b([^;\n|&<>]*)/g));
    }
    for (const m of readNames) {
      for (const name of m[1].match(/[A-Za-z_]\w*/g) ?? []) tainted.add(name);
    }
    // `for x in $(...)` e `printf -v x "$(...)"`
    for (const m of src.matchAll(/\b(?:for\s+([A-Za-z_]\w*)\s+in|printf\s+-v\s+([A-Za-z_]\w*))\s([^;\n]*)/g)) {
      if (/\$\((?!\()|`/.test(m[3])) tainted.add(m[1] ?? m[2]);
    }
    // `read x <<<"$(...)"`, `read x < <(...)`, `mapfile`
    // o `<` é opcional na regex para ela não retroceder (quadrático com muitos `read`)
    for (const m of src.matchAll(/\b(?:read|mapfile|readarray)\b([^;\n|&<]*)(<[^;\n]*)?/g)) {
      if (!m[2] || !/\$\((?!\()|`|<\(/.test(m[1] + m[2])) continue;
      for (const name of m[1].match(/[A-Za-z_]\w*/g) ?? []) tainted.add(name);
    }
  }
  for (const [, from] of copies) if (SECRET_VAR_NAME.test(from)) tainted.add(from);
  for (let size = -1; size !== tainted.size; ) {
    size = tainted.size;
    for (const [to, from] of copies) if (tainted.has(from)) tainted.add(to);
  }
  return tainted;
}

/**
 * #16505: variáveis que um heredoc sem aspas do comando expande e que vêm de
 * substituição de comando ou têm nome de segredo. O valor só existe ao rodar,
 * então o texto publicado não dá para checar.
 */
function heredocSecretVars(command) {
  if (!command.includes("<<")) return [];
  const commands = shellLib ? allCommands(command) : [];
  const sources = [command, ...commands.map((c) => c.script).filter(Boolean)];
  const bodies = [];
  for (const src of sources) shellSegments(src, bodies);
  // delimitador que `shellSegments` não reconhece (`<<1`): os corpos vêm do tokenizer
  if (/(?<!<)<<(?!<)-?[ \t]*[^\\"' \t\nA-Za-z_<-]/.test(command)) bodies.push(...commands.flatMap(({ cmd }) => cmd.stdin));
  const refs = new Set(bodies.flatMap(expandedVars));
  if (refs.size === 0) return [];
  const tainted = substitutionVars(sources);
  return [...refs].filter((name) => SECRET_VAR_NAME.test(name) || tainted.has(name));
}

/** Diretório dos `cd` literais do comando, para resolver caminho relativo. */
function effectiveCwd(command, cwd) {
  let dir = cwd || process.cwd();
  for (const m of command.matchAll(/(?:^|[;&|\n(]\s*|-\w*c\s+["'])cd\s+(?:"([^"$`]+)"|'([^']+)'|([^\s;&|"'$`()]+))/g)) {
    dir = resolvePath(dir, normalizeMsysPath(m[1] ?? m[2] ?? m[3]));
  }
  return dir;
}

/** Ferramentas além do Bash que rodam `tool_input.command` num shell (#16505). */
export const OTHER_SHELL_TOOLS = Object.freeze(["PowerShell", "Monitor", "mcp__terminal__run_in_terminal"]);

/** `Monitor` roda no shell do Bash; o terminal do app abre PowerShell no Windows. */
function isPowerShellTool(toolName, platform) {
  return toolName === "PowerShell" || (toolName === "mcp__terminal__run_in_terminal" && platform === "win32");
}

/**
 * Comando PowerShell na forma que o tokenizer de shell entende: `\` é separador
 * de caminho, crase é escape, `$x = gh ...` roda o `gh` e `Set-Location` é `cd`.
 */
export function fromPowerShell(command) {
  return command
    .replace(/`\r?\n/g, " ")
    .replace(/`["'$`]/g, "_")
    .replace(/`/g, "")
    .replace(/\\/g, "/")
    // `[^\S\n]*`, não `\s*`: a quebra já é âncora, e `\s*` é quadrático em linhas em branco
    .replace(/(^|[;|\n{(][^\S\n]*)\$[\w:]+\s*=\s*(?=(?:&\s*)?["']?[\w.:/-]*\bgh\b)/g, "$1")
    .replace(/(^|[;&|\n{(][^\S\n]*)(?:Set-Location|Push-Location|chdir|pushd|sl)(?:\s+-(?:Literal)?Path)?(?=\s)/gi, "$1cd");
}

/** Comando e sintaxe de uma chamada de ferramenta de shell; `null` para as demais. */
function shellCall(payload, platform = process.platform) {
  const tool = payload.tool_name;
  if (tool !== "Bash" && !OTHER_SHELL_TOOLS.includes(tool)) return null;
  const raw = payload.tool_input?.command;
  if (typeof raw !== "string") return null; // `Monitor` de WebSocket não tem comando
  const powershell = isPowerShellTool(tool, platform);
  // o terminal do app recebe o diretório da aba nova no próprio input
  const dir = tool === "Bash" ? null : payload.tool_input?.cwd;
  const cwd = typeof dir === "string" && dir ? resolvePath(payload.cwd || process.cwd(), dir) : payload.cwd;
  return { command: powershell ? fromPowerShell(raw) : raw, raw, cwd, powershell };
}

const PS_READ =
  /(?<![\w.$/-])(?:Get-Content|gc|cat|type)((?:(?:[ \t]*,[ \t]*|[ \t]+)(?:"[^"]*"|'[^']*'|[^\s,;|&()"'<>{}]+))+)/gi;
const PS_VALUE_PARAM = /^-(?:Encoding|TotalCount|First|Head|Tail|Last|Delimiter|ReadCount|Filter|Include|Exclude|Stream)$/i;
const PS_TEXT_FLAG = /(?<=\s)(?:--(?:body|title|notes|comment|desc|description|field|raw-field)|-[btncfF])(?:[ \t]*=[ \t]*|[ \t]+)/g;
/** Script entre aspas entregue a outro shell: as aspas não o tornam texto. */
const PS_NESTED_QUOTED = /((?:^|\s)(?:-c|-Command|\/c|iex)[ \t]+)(["'])((?:(?!\2)[\s\S])*)\2/gi;
/** Aspas, here-string, comentário, abre e fecha: tudo que muda o nível de leitura. */
const PS_CODE = 0;
const PS_DQ = 1;
const PS_LITERAL = 2;

/**
 * Uma passada pelo comando PowerShell. `kind[i]`: código, texto entre aspas
 * duplas (expande `$x`) ou literal/comentário. `depth[i]`: nível de parênteses,
 * chaves, colchetes e aspas duplas em volta de `i`.
 */
function lexPowerShell(command) {
  const n = command.length;
  const kind = new Uint8Array(n);
  const depth = new Int32Array(n);
  const stack = []; // `(`, `"` ou `@"`
  let i = 0;
  const mark = (to, k) => {
    for (; i < to && i < n; i++) {
      kind[i] = k;
      depth[i] = stack.length;
    }
  };
  /** Fim (exclusivo) de um trecho que começa em `i` e fecha em `close`. */
  const through = (close, skip) => {
    const j = command.indexOf(close, i + skip);
    return j === -1 ? n : j + close.length;
  };
  while (i < n) {
    const ch = command[i];
    const top = stack[stack.length - 1];
    if (top === '"' || top === '@"') {
      if (ch === "$" && command[i + 1] === "(") {
        mark(i + 2, PS_DQ);
        stack.push("(");
      } else if (top === '"' ? ch === '"' : command.startsWith('\n"@', i)) {
        stack.pop();
        mark(i + (top === '"' ? 1 : 3), PS_CODE);
      } else mark(i + 1, PS_DQ);
    } else if (ch === "@" && command[i + 1] === "'" && /^\r?\n/.test(command.slice(i + 2, i + 4))) {
      mark(through("\n'@", 2), PS_LITERAL);
    } else if (ch === "@" && command[i + 1] === '"' && /^\r?\n/.test(command.slice(i + 2, i + 4))) {
      mark(i + 2, PS_CODE);
      stack.push('@"');
    } else if (ch === "'") {
      mark(through("'", 1), PS_LITERAL);
    } else if (ch === '"') {
      mark(i + 1, PS_CODE);
      stack.push('"');
    } else if (ch === "<" && command[i + 1] === "#") {
      mark(through("#>", 2), PS_LITERAL);
    } else if (ch === "#" && (i === 0 || /[\s;|({]/.test(command[i - 1]))) {
      const nl = command.indexOf("\n", i);
      mark(nl === -1 ? n : nl, PS_LITERAL);
    } else if (ch === "(" || ch === "{" || ch === "[") {
      mark(i + 1, PS_CODE);
      stack.push("(");
    } else if ((ch === ")" || ch === "}" || ch === "]") && top === "(") {
      stack.pop();
      mark(i + 1, PS_CODE);
    } else mark(i + 1, PS_CODE);
  }
  return { kind, depth };
}

/**
 * Marca em `into` o valor que começa em `from`, até um `end` no mesmo nível ou o
 * fechamento do nível. Parar no que já está marcado mantém o custo linear.
 */
function markValue(command, { kind, depth }, from, end, into) {
  const base = depth[from];
  for (let j = from; j < command.length && !into[j]; j++) {
    if (depth[j] < base || (depth[j] === base && kind[j] === PS_CODE && end.test(command[j]))) break;
    into[j] = 1;
  }
}

/** Posições do comando cujo conteúdo vai para uma flag de texto do `gh`, direto ou por variável. */
function powershellPublished(command) {
  const src = command.replace(PS_NESTED_QUOTED, "$1 $3 ");
  const lex = lexPowerShell(src);
  const n = src.length;
  // só flag de um comando que chama o `gh` (`-f` de formatação num vizinho não conta)
  const inGh = new Uint8Array(n);
  for (let start = 0, i = 0; i <= n; i++) {
    if (i < n && !(lex.depth[i] === 0 && lex.kind[i] === PS_CODE && /[;|\n]/.test(src[i]))) continue;
    if (/(?<![\w-])gh(?:\.exe)?(?![\w-])/i.test(src.slice(start, i))) inGh.fill(1, start, i);
    start = i + 1;
  }
  const values = new Uint8Array(n);
  for (const m of src.matchAll(PS_TEXT_FLAG)) {
    const from = m.index + m[0].length;
    if (from < n && inGh[m.index] && lex.kind[m.index] === PS_CODE) markValue(src, lex, from, /[\s;|]/, values);
  }
  const used = new Set();
  for (const m of src.matchAll(/\$\{?([A-Za-z_]\w*)/g)) {
    if (values[m.index] && lex.kind[m.index] !== PS_LITERAL) used.add(m[1].toLowerCase());
  }
  const assigned = new Uint8Array(n);
  for (const m of src.matchAll(/\$\{?([A-Za-z_]\w*)\}?[ \t]*\+?=[ \t]*/g)) {
    const from = m.index + m[0].length;
    if (from < n && used.has(m[1].toLowerCase()) && lex.kind[m.index] === PS_CODE) {
      markValue(src, lex, from, /[;\n]/, assigned);
    }
  }
  return (index) => lex.kind[index] === PS_CODE && Boolean(values[index] || assigned[index]);
}

/**
 * Arquivos que um comando PowerShell lê por `Get-Content` (e apelidos) ou
 * `[IO.File]::ReadAll*`, um por nome. `required`: o conteúdo vai direto ou por
 * variável para uma flag de texto do `gh`, então não conseguir ler é motivo de
 * negar.
 */
function powershellReads(command) {
  const out = new Map();
  const published = powershellPublished(command);
  const add = (file, index) => out.set(file, out.get(file) || published(index));
  for (const m of command.matchAll(PS_READ)) {
    const tokens = m[1].match(/"[^"]*"|'[^']*'|[^\s,"']+/g) ?? [];
    for (let i = 0; i < tokens.length; i++) {
      if (PS_VALUE_PARAM.test(tokens[i])) i++;
      else if (!tokens[i].startsWith("-")) add(tokens[i].replace(/^["']|["']$/g, ""), m.index);
    }
  }
  for (const m of command.matchAll(/\[(?:System\.)?IO\.File\]::ReadAll\w+\(\s*(["'])(.*?)\1/gi)) add(m[2], m.index);
  return [...out].map(([file, required]) => ({ file, required }));
}

// aspas e comentários são consumidos antes, para flag citada em texto não casar
const PS_EXPR_FILE =
  /"(?:`[\s\S]|[^"`])*"|'[^']*'|(?<!\S)#[^\n]*|(?<!\S)(--body-file|--notes-file|--input|-F)(?:[ \t]*=)?(?:[ \t]|`\r?\n)*(?:(?=[$@]?\()|"(?=\$\())/g;

/** Flags de arquivo do `gh` cujo valor é expressão do PowerShell, que o hook não avalia. */
function powershellExpressionFlags(raw) {
  return [...raw.matchAll(PS_EXPR_FILE)].filter((m) => m[1]).map((m) => `${m[1]} (expressão)`);
}

/** Decide: string de motivo quando bloqueia, `null` quando deixa passar. */
export function evaluate(
  command,
  cwd,
  readFile = (p) => readFileSync(p, "utf8"),
  { envSecrets = [], env = process.env, listDir = (d) => readdirSync(d), powershellRaw = null } = {},
) {
  if (!isGhPublishCommand(command)) return null;
  const found = new Set(findSecrets(command, envSecrets));
  // a normalização troca `\` e crase: o texto original também é checado
  if (powershellRaw) for (const n of findSecrets(powershellRaw, envSecrets)) found.add(n);
  const inputs = publishedInputs(command);
  const required = new Set(inputs.files);
  const unreadable = [];
  const unverifiable = [];
  if (powershellRaw) unreadable.push(...powershellExpressionFlags(powershellRaw));
  // arquivo que o comando lê sem que a guarda saiba se vai para o texto publicado
  const foundInReads = new Map();
  const scan = (file, published) => {
    const hits = findSecrets(readFile(file), envSecrets);
    if (published) for (const n of hits) found.add(n);
    else if (hits.length > 0) foundInReads.set(file, hits);
  };
  let dir = null;
  const baseDir = () => (dir ??= effectiveCwd(command, cwd));
  for (const f of new Set([...bodyFileArgs(command), ...required])) {
    const fail = (name) => {
      if (required.has(f) && !writtenByHeredoc(command, f)) unreadable.push(name);
    };
    try {
      // nega mesmo com o arquivo legível: o que está no disco pode ser o conteúdo antigo
      if (required.has(f) && heredocContentUnverifiable(command, f)) unverifiable.push(f);
      const expanded = expandPath(f, command, env);
      if (expanded === null) throw new Error("expansão não resolvida");
      const p = normalizeMsysPath(expanded);
      const base = baseDir();
      // curinga só no que o gh publica: o resto é operando de outro comando.
      // O hook não sabe se há aspas, então lê o literal E os que casam (#16505).
      const matches = required.has(f) && /[*?[]/.test(p) ? expandGlob(p, base, listDir) : [];
      try {
        // o nome literal vem primeiro: `notes[1].md` pode existir como está
        scan(isAbsolute(p) ? p : resolvePath(base, p), required.has(f));
      } catch (err) {
        if (matches.length === 0) throw err;
      }
      for (const file of matches) {
        try {
          scan(file, true);
        } catch {
          fail(file);
        }
      }
    } catch {
      fail(f);
    }
  }
  for (const { file, required: must } of powershellRaw ? powershellReads(command) : []) {
    try {
      const expanded = expandPath(file, command, env);
      if (expanded === null) throw new Error("expansão não resolvida");
      const p = normalizeMsysPath(expanded);
      scan(isAbsolute(p) ? p : resolvePath(baseDir(), p), must);
    } catch {
      if (must) unreadable.push(file);
    }
  }
  if (found.size > 0) {
    return (
      `Bloqueado (#8827): o texto que este comando publicaria no GitHub contém ` +
      `o que parece um segredo (${[...found].join(", ")}). O repositório é público ` +
      `e o provedor revoga a chave ao detectá-la. Remova o valor do corpo ` +
      `(cite só o nome da variável, ex. OPENROUTER_API_KEY) e rode de novo.`
    );
  }
  if (foundInReads.size > 0) {
    const list = [...foundInReads].map(([f, hits]) => `${f} (${hits.join(", ")})`).join("; ");
    return (
      `Bloqueado (#8827): este comando publica no GitHub e também lê ou cita a leitura de ${list}, com o que ` +
      "parece um segredo. A guarda não sabe se esse conteúdo vai para o texto publicado e nega na dúvida. " +
      "Faça a leitura (ou tire a citação) numa chamada separada e publique em outra."
    );
  }
  const vars = heredocSecretVars(command);
  if (vars.length > 0) {
    return (
      `Bloqueado (#16505): heredoc sem aspas expande ${vars.map((n) => `$${n}`).join(", ")}, variável vinda de ` +
      "substituição de comando ou com nome de segredo, e o valor não pode ser checado antes de rodar. Use " +
      "`<<'EOF'` e escreva o valor literal (obtido numa chamada anterior, se não for segredo)."
    );
  }
  if (unverifiable.length > 0) {
    return (
      `Bloqueado (#16505): o comando grava ${unverifiable.join(", ")} por heredoc, mas o conteúdo publicado pode ` +
      "ser outro (um comando da mesma linha pode reescrever o arquivo, ou o heredoc sem aspas substitui saída de " +
      "comando). Grave o arquivo numa chamada anterior e publique em outra, ou use `--body-file - <<'EOF'`."
    );
  }
  if (unreadable.length > 0) {
    return (
      `Bloqueado (#16378): não consegui ler o arquivo de corpo ${unreadable.join(", ")}, então o texto ` +
      "não foi checado contra segredo. Grave o arquivo numa chamada anterior e passe o caminho literal " +
      "(sem variável nem $(...)), ou use `--body-file - <<'EOF'`."
    );
  }
  if (inputs.opaque) {
    return (
      `Bloqueado (#16473): o corpo chega por stdin de \`${inputs.opaque}\`, cuja saída a guarda não vê antes ` +
      "de rodar. Grave a saída num arquivo numa chamada anterior e use `--body-file ARQUIVO`, ou passe o texto " +
      "por `--body-file - <<'EOF'`."
    );
  }
  return null;
}

/**
 * Filtro do despachante único (#14045): `true` quando uma das duas checagens
 * do `runHook` abaixo tem o que olhar (comando que publica no GitHub, ou
 * `--body-file` de `gh issue|pr`). As duas leem arquivo só nesses casos.
 * Puro; o despachante só roda o hook, em processo próprio, quando dá `true`.
 */
export function appliesTo(payload, { platform } = {}) {
  const call = shellCall(payload, platform);
  if (!call) return false;
  return isGhPublishCommand(call.command) || ghBodyFileValues(call.command).length > 0;
}

const _argv1 = process.argv[1]?.replaceAll("\\", "/") ?? "";
const isMain =
  // #9197: path com espaço/não-ASCII chega percent-encoded em import.meta.url
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) ||
  import.meta.url === `file://${_argv1}` ||
  import.meta.url === `file:///${_argv1.replace(/^\//, "")}`;

if (isMain) {
  let raw = "";
  process.stdin.on("data", (c) => (raw += c));
  process.stdin.on("end", () => runHook(raw));
}

/**
 * Corpo do hook (#14045): recebe o stdin cru do PreToolUse e escreve a saída
 * JSON por `write`. O despachante único dos guards de Bash
 * (`pretooluse-bash-dispatch.mjs`) chama esta função no próprio processo; o
 * CLI acima passa o `process.stdout.write` de sempre. O corpo mantém a
 * indentação de antes do #14045 para o diff ficar só nas bordas.
 */
export function runHook(raw, write = (s) => process.stdout.write(s), { envFiles, platform } = {}) {
    try {
      const payload = JSON.parse(raw);
      const call = shellCall(payload, platform);
      if (!call) return;
      const { command, cwd, powershell } = call;
      // Segredos (#8827) primeiro e independente: erro na checagem de nome
      // do #12746 nunca derruba esta (review da PR #12846).
      let reason = null;
      try {
        const unread = [];
        const envSecrets = loadEnvSecrets(envFiles, { onUnreadable: (f) => unread.push(f) });
        reason = evaluate(command, cwd, undefined, { envSecrets, powershellRaw: powershell ? call.raw : null });
        if (!reason && unread.length > 0 && isGhPublishCommand(command)) {
          reason =
            `Bloqueado (#16378): não li ${unread.join(", ")}, então o texto não foi checado contra os valores ` +
            "do .env. Feche o programa que segura o arquivo (ou corrija a permissão) e rode de novo.";
        }
      } catch (err) {
        process.stderr.write(`block-gh-comment-secrets (#8827): erro na checagem de segredos: ${hookFailureReason(err)}\n`);
        // #16378: comando que publica e não pôde ser checado é negado.
        if (isGhPublishCommand(command)) {
          reason = "Bloqueado (#16378): a checagem de segredos falhou neste comando que publica no GitHub (ver stderr).";
        }
      }
      let bodyFile = {};
      try {
        bodyFile = evaluateBodyFileName(command, cwd);
      } catch (err) {
        process.stderr.write(`block-gh-comment-secrets (#12746): erro na checagem de --body-file: ${hookFailureReason(err)}\n`);
      }
      // #16378: "não li o arquivo" cede ao motivo do #12746 (nome genérico),
      // que é o conserto a fazer primeiro; segredo achado vem antes dos dois.
      reason = reason?.startsWith("Bloqueado (#16378): não consegui ler") ? (bodyFile.deny ?? reason) : (reason ?? bodyFile.deny);
      // as mensagens citam heredoc, que o PowerShell não tem
      if (reason && powershell) reason += " No PowerShell, grave o corpo num arquivo antes e passe o caminho literal em --body-file.";
      if (reason) {
        write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          }),
        );
        // No Bash quem registra é o despachante, que roda este arquivo como filho.
        if (OTHER_SHELL_TOOLS.includes(payload.tool_name)) logHookBlock("block-gh-comment-secrets", reason);
      } else if (bodyFile.warn) {
        // #12746: aviso sem recusa — o comando segue o fluxo normal.
        write(
          JSON.stringify({
            systemMessage: bodyFile.warn,
            hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: bodyFile.warn },
          }),
        );
      }
    } catch (err) {
      // fail-open com aviso (#17625)
      warnHookFailure("block-gh-comment-secrets", err, { write });
    }
}
