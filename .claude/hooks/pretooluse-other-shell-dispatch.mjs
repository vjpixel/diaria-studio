// PreToolUse hook (matcher `PowerShell|Monitor|mcp__terminal__run_in_terminal`)
// — os guards de merge (#5716), PII (#6753), review cru (#11300) e `tsx --test`
// (#17805) para as ferramentas de shell além do Bash (#17052).
//
// Os guards não mudam: este arquivo só traduz a chamada para o payload de Bash
// equivalente (sintaxe PowerShell normalizada) e entrega ao despachante de Bash
// (`pretooluse-bash-dispatch.mjs`) com a lista `OTHER_SHELL_GUARD_FILES`. O caminho do
// Bash não passa por aqui, e os guards só sabem negar.
//
// `payload.cwd` segue intacto: o guard de merge usa esse campo para reconhecer
// chamada vinda de worktree (#7712). O `cwd` do terminal do app vira `cd` no
// começo do comando, que os guards já sabem ler.
//
// LIMITES (além dos de cada guard): `Start-Process gh -ArgumentList …`,
// `pwsh -EncodedCommand`, `pwsh -Command` sem aspas, here-string por variável
// entregue a `iex`; aba reaproveitada do terminal usa o cwd da sessão. Atribuição
// (#17150): não são lidos o alvo entre chaves (`${nome com espaço} = gh …`) nem
// atributo quebrado em várias linhas antes do `$x`, nem índice aninhado
// (`$h[$a[0]] = gh …`).
//
// Também não são lidos (#17200; aceito pelo editor em 27/12/2026, sem conserto,
// por serem formas que o repo não usa):
// - parêntese colado fora de `@(`, `=(` e `[(` seguido de wrapper:
//   `if(bash -c 'gh …'){1}`, `$x.Add((timeout 5 gh …))`;
// - valor de hashtable e bloco colado: `@{ r = gh … }`, `try{gh …}catch{}`,
//   `else{gh …}`.
//
// O consumo de concessão de merge (PostToolUse) só existe no Bash: por isso o
// payload leva `other_shell_tool`, e o guard de merge nega quando há concessão viva.

import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { OTHER_SHELL_TOOLS, fromPowerShell } from "./block-gh-comment-secrets.mjs";
import { GUARDS, dispatch } from "./pretooluse-bash-dispatch.mjs";
import { warnHookFailure } from "./lib/hook-failure-warning.mjs";

export const OTHER_SHELL_GUARD_FILES = Object.freeze([
  "block-gh-pr-merge-subagent.mjs",
  "block-pr-create-pii-runtime-artifacts.mjs",
  "block-raw-pr-review-comment.mjs",
  "block-tsx-test-direct.mjs",
]);

// here-string, comentário de bloco, comentário de linha e as duas aspas, numa
// passada só: aspa dentro de um não abre o outro
const PS_SPANS =
  /@(["'])[^\S\n]*\r?\n([\s\S]*?)\r?\n\1@|<#[\s\S]*?#>|(?<![^\s;|({])#[^\n]*|"(?:`[\s\S]|[^"`])*"|'[^']*'/g;

/** Here-string vira string comum (o tokenizer de shell não a conhece). */
function flattenPowerShellSpans(command) {
  return command.replace(PS_SPANS, (span, quote, body) => {
    if (quote) return `${quote}${body.replace(quote === '"' ? /"/g : /'/g, "_")}${quote}`;
    if (span.startsWith("<#")) return " ";
    // crase é literal entre aspas simples: sem isso `'`'` perde a aspa final
    return span.startsWith("'") ? span.replace(/`/g, "_") : span;
  });
}

// Alvo de atribuição com o que vem antes dele: atributos (`[ValidateNotNull()]`)
// e tipos (`[string]`, `[List[string]]`); depois `$x`, `$x.y` ou `$x[0]` (#17150).
const PS_ATTRIBUTE = String.raw`\[[A-Za-z][\w.]*\((?:"[^"\n]*"|'[^'\n]*'|[^()"'\n]|\([^()\n]*\))*\)\]`;
const PS_TYPE = String.raw`\[[A-Za-z][\w.]*(?:\[[\w., \[\]]*\])?\]`;
// índice sem `[` solto: cada busca para no próximo, senão `$a[` repetido é quadrático.
// `\x60` é a crase
const PS_INDEX = String.raw`\[(?:"(?:\x60.|[^"\x60\n])*"|'[^'\n]*'|[^\]\[\n"'])*\]`;
// aspas que não fecham em par (`"$(f "it's")"`) caem na segunda forma. O lookahead
// deixa só uma das duas valer por índice; sem ele o backtracking explode
const PS_ANY_INDEX = String.raw`(?:${PS_INDEX}|(?!${PS_INDEX})\[[^\]\[\n]*\])`;
const PS_TARGET = String.raw`(?:(?:${PS_ATTRIBUTE}|${PS_TYPE})[^\S\n]*)*\$[\w:]+(?:\.\w+|${PS_ANY_INDEX})*`;
// `$a, [string]$b = $c = gh …`: um ou mais grupos de alvos, só antes do `gh`
const PS_ASSIGNMENT = new RegExp(
  String.raw`(^|[;|\n{(][^\S\n]*)(?:${PS_TARGET}(?:[^\S\n]*,[^\S\n]*${PS_TARGET})*[^\S\n]*\+?=[^\S\n]*)+` +
    String.raw`(?=&|["']?[\w.:\\/-]*\bgh(?:\.exe)?\b)`,
  "g",
);

// todo `@(`, `=(` e `[(`, e o `(` que abre num `gh` ou `eval`; `$(` os guards já leem
const PS_GLUED_PAREN = /(?<!\$)(?:@\(|(?<=[=[])\(|\((?=[^\S\n]*(?:&[^\S\n]*)?(?:["']?[\w.:/-]*\bgh|eval)\b))/g;

/** Comando PowerShell na forma que os guards de Bash leem. */
export function powershellToBash(command) {
  const flat = flattenPowerShellSpans(command)
    // script entregue a outro shell: `eval` é o que os detectores já abrem
    .replace(
      /(?<![\w.-])(?:iex|Invoke-Expression|(?:pwsh|powershell)(?:\.exe)?(?:[ \t]+-(?!c\b|Command\b)\w+(?:[ \t]+(?!-)\w+)?)*[ \t]+-(?:c|Command)|cmd(?:\.exe)?[ \t]+\/c)(?=[ \t]+["'])/gi,
      "eval",
    )
    .replace(/(?<![\w.-])cmd(?:\.exe)?[ \t]+\/c[ \t]+(?=gh\b)/gi, "")
    // `[void](gh …)`: o cast colado no parêntese escondia o comando
    .replace(/(?<![\w$\]])\[[A-Za-z][\w.]*(?:\[\])?\](?=\()/g, " ; ")
    // `ForEach-Object { gh …`: o bloco entregue a um cmdlet também roda. Só antes
    // do `gh`, para não partir `repos/{owner}/{repo}`
    .replace(/(?<![\w$/])\{(?=[^\S\n]*(?:&[^\S\n]*)?gh\b)/g, " ; ")
    // `$r.x = gh …`, `$r += gh …`, `[string]$r = & "…/gh.exe" …`: o que roda é o `gh`.
    // Atributo e índice também executam (`[ValidateScript({ gh … })]$x`, `$h[(gh …)]`):
    // prefixo que cita `gh` fica, separado do comando da direita; o `(gh` colado
    // em `[` ou `(` ganha separador, senão os guards não o leem
    .replace(PS_ASSIGNMENT, (prefix, anchor) =>
      /gh/i.test(prefix.replace(/[\\'"`]/g, ""))
        ? `${prefix.replace(/\((?=[^\S\n]*(?:&[^\S\n]*)?gh\b)/g, "( ; ")} ; `
        : anchor,
    );
  const bash = fromPowerShell(flat).replace(/(?<![\w.-])gh\.(?:exe|cmd)\b/gi, "gh");
  // `@(gh …)`, `[(gh …)]`, `$x=(gh …)`: o parêntese colado esconde o comando (#17189).
  // A cópia com o parêntese separado vai DEPOIS do texto, sem editá-lo: partir no
  // lugar soltaria o resto do comando externo (o endpoint de um `gh api`)
  const opened = bash.replace(PS_GLUED_PAREN, " ; (");
  return opened === bash ? bash : `${bash}\n${opened}`;
}

/** Payload de Bash equivalente, ou `null` quando não há o que os guards olhem. */
export function toBashPayload(payload, { platform = process.platform } = {}) {
  const tool = payload?.tool_name;
  if (!OTHER_SHELL_TOOLS.includes(tool)) return null;
  const raw = payload.tool_input?.command;
  if (typeof raw !== "string") return null; // `Monitor` de WebSocket não tem comando
  // os guards só decidem sobre `gh` e `tsx`; aspas e escapes saem antes de procurar
  if (!/gh|tsx/i.test(raw.replace(/[\\'"`]/g, ""))) return null;
  const powershell = tool === "PowerShell" || (tool === "mcp__terminal__run_in_terminal" && platform === "win32");
  let command = powershell ? powershellToBash(raw) : raw;
  const dir = payload.tool_input?.cwd;
  if (typeof dir === "string" && dir) {
    const target = resolvePath(payload.cwd || process.cwd(), dir).replaceAll("\\", "/");
    if (!/["$`]/.test(target)) command = `cd "${target}" && ${command}`;
  }
  return { ...payload, tool_name: "Bash", tool_input: { command }, other_shell_tool: tool };
}

/** Saída do hook (texto JSON) ou `""`. */
export async function runHook(raw, { platform, dispatchFn = dispatch } = {}) {
  try {
    const bash = toBashPayload(JSON.parse(raw || "{}"), { platform });
    if (bash === null) return "";
    const guards = GUARDS.filter((g) => OTHER_SHELL_GUARD_FILES.includes(g.file));
    return await dispatchFn(JSON.stringify(bash), { guards });
  } catch (err) {
    let out = "";
    warnHookFailure("pretooluse-other-shell-dispatch", err, {
      write: (text) => (out = text),
      effect: "os guards de merge, PII, review e teste avulso ficaram sem decisão",
    });
    return out;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", async () => {
    const out = await runHook(data);
    if (out) process.stdout.write(out, () => process.exit(0));
    else process.exit(0);
  });
}
