// PreToolUse hook — recusa `git commit` num worktree vinculado quando (1) a
// claim do worktree (`data/sessions/.worktree-claims/<hash>.json`) é de outra
// sessão, (2) a branch do HEAD diverge da branch gravada na claim, ou (3) o
// HEAD está destacado sem rebase/cherry-pick/bisect/merge/revert/sequencer em curso
// (#7722 item 4, #7903, #14214). O worktree julgado é o diretório em que cada
// `git commit` da cadeia de fato roda: `payload.cwd` mais os `cd` da cadeia e
// os `-C`/`--work-tree` do git (#14321).
//
// Cenário: outra sessão adota/mexe num worktree que não é dela e troca a
// branch por baixo (`git checkout master` no meio de um worktree que tinha
// `fix/7707-...` checked out) — a sessão DONA do worktree, sem saber disso,
// segue trabalhando e commita ali. Este guard barra o `git commit` quando
// há evidência de que outra sessão reivindicou este mesmo worktree path
// (`data/sessions/.worktree-claims/<hash>.json`, #7892/#7903 — arquivo
// autoritativo indexado por path, não o mirror) por um `session_id`
// diferente do que está commitando, ou quando o branch atual do HEAD não
// bate com o `branch` gravado nesse mesmo claim no momento em que foi feito.
//
// #7895 (achado da Fase 1.5, rodada overnight 260909-260910): a versão
// entregue no #7810 nunca lia o payload `PreToolUse` — rodava sua lógica
// incondicionalmente em CADA invocação (spawn de `git` a cada chamada),
// independente de o comando ser ou não `git commit`, e nunca foi registrada
// em `.claude/settings.json`. Corrigido aqui: só roda quando o `Bash`
// invocado contém de fato um `git commit` (detecção por token, mesma
// convenção dos hooks irmãos), e só emite output quando bloqueia — mesmo
// protocolo JSON (`hookSpecificOutput.permissionDecision: "deny"`) que
// `block-worktree-bare-push.mjs`/`block-branch-checkout-main.mjs` usam,
// substituindo o `process.exit(1)`/`console.error` da versão anterior, que
// não é o contrato que o harness lê para bloquear um `PreToolUse`.
//
// #7903 (achado do review consolidado diário, PR #7899): a versão acima
// tinha 2 defeitos que a deixavam praticamente inerte. (1) A checagem de
// claim lia só o MIRROR (`data/sessions/*.json` → `worktree_claim`), nunca
// o arquivo indexado por path (`data/sessions/.worktree-claims/<hash>.json`)
// que o #7892 tornou a fonte de verdade — o mirror é last-writer-wins POR
// SESSÃO (uma sessão que reivindica vários worktrees sobrescreve o próprio
// mirror a cada claim novo), então uma claim antiga continuava viva no
// arquivo autoritativo sem o mirror refletir isso: falso-negativo. Corrigido
// lendo `worktreeClaimFilePath` diretamente (cópia self-contained da mesma
// chave de `session-registry.ts`). (2) `BLOCK_REASON_BRANCH_DIVERGE` nunca
// disparava — comparava `git rev-parse --abbrev-ref HEAD` deste worktree com
// a branch que `git worktree list --porcelain` reporta PARA O MESMO path:
// as duas vêm do mesmo HEAD, então são sempre iguais por construção, código
// morto que parecia proteção. Corrigido comparando contra o `branch`
// gravado NO MOMENTO DO CLAIM (`claimWorktree` ganhou esse parâmetro) — só
// isso detecta de fato uma troca de branch por baixo depois do claim.
//
// Self-contained (nenhum import de `scripts/*.ts`) — mesma razão documentada
// nos hooks irmãos: import estático de `.ts` quebra o hook inteiro, em
// silêncio, num Node sem type-stripping nativo. O parser de shell (`unbash`,
// #14909) vem do `node_modules` por `import()` dinâmico, com fallback para o
// tokenizador próprio se o pacote faltar.
//
// Fail-open sempre: um hook quebrado, ou estado ambíguo (sem `session_id`
// no payload, `data/sessions/` ausente, JSON corrompido), nunca deve travar
// um `git commit` legítimo.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripQuotedSpans } from "./lib/shell-quote-strip.mjs";
// lib/, nunca o hook de PII: um guard não importa outro (#14321).
import { normalizeMsysPath } from "./lib/msys-path.mjs";

// #14909: parser de shell (`unbash`, dependência direta fixada). Import
// dinâmico com fallback: este módulo é carregado pelo despachante único dos
// guards de Bash (`pretooluse-bash-dispatch.mjs`, #14045), e um `import`
// estático que falhasse (checkout sem `npm ci` depois do merge, pacote
// ausente) derrubaria todos os guards, não só este. Sem o parser, o guard
// segue só no tokenizador próprio (`shellEntries`), o caminho de antes.
// `DIARIA_ALIEN_COMMIT_NO_PARSER=1` simula o import que falhou (teste do
// fallback no processo do hook).
let shellParse = null;
if (process.env.DIARIA_ALIEN_COMMIT_NO_PARSER !== "1") {
  try {
    ({ parse: shellParse } = await import("unbash"));
    if (typeof shellParse !== "function") throw new Error("unbash sem `parse`");
    // #17434: pacote de outra major importa sem erro, mas o heredoc e o
    // here-string somem da leitura. Sonda num formato que o hook lê.
    const probe = shellParse("cat <<E\nx\nE")?.commands?.[0]?.command;
    if (!probe?.suffix?.some((n) => n?.type === "HereDoc")) {
      throw new Error("formato da AST inesperado: versão instalada diferente da do package.json");
    }
  } catch (err) {
    shellParse = null;
    // Import que falhou fora do teste (`npm ci` pendente no checkout,
    // pacote ausente): o guard segue no tokenizador, mas sem a detecção da
    // #14910. Aviso curto no stderr para o defeito não ficar invisível
    // (#14913, F).
    try {
      process.stderr.write(`[block-worktree-alien-commit] aviso: parser de shell (unbash) não carregou (${err?.message ?? err}); só o tokenizador. Instale as dependências no checkout principal (npm install --no-save).\n`);
    } catch {
      // stderr fechado: nada a fazer.
    }
  }
}

/**
 * Troca o parser (#14909, só para teste): `null` força o fallback, como um
 * import que falhou. Devolve o anterior, para o teste restaurar.
 */
export function setShellParserForTest(parse) {
  if (parse !== null && typeof parse !== "function") throw new TypeError("setShellParserForTest: parse deve ser função ou null");
  const previous = shellParse;
  shellParse = parse;
  return previous;
}

/** `true` quando o parser de shell carregou (#14909). */
export function shellParserLoaded() {
  return shellParse !== null;
}

/**
 * Remove o CONTEÚDO de spans entre aspas (simples ou duplas), preservando
 * tudo fora deles. Duplicado dos hooks irmãos (self-contained).
 */
export { stripQuotedSpans };

/**
 * Remove o CORPO de heredocs, preservando a linha de abertura (#14448).
 * Cópia idêntica dos hooks irmãos (self-contained; paridade travada em
 * `test/hook-command-tokenizer-parity-7896.test.ts`). Sem isso, um apóstrofo
 * no corpo (`fix: don't break X`) abria uma aspa sem par em `shellEntries`
 * e engolia o `git commit -F` seguinte, e uma linha do corpo (`cd X`,
 * `git -C ../wt commit`) era lida como comando.
 */
export function stripHeredocSpans(command) {
  if (typeof command !== "string") return command;
  // `(?<!<)`: `<<<` é here-string, não heredoc — sem o lookbehind o 2º `<`
  // casava `<<palavra` e engolia o resto do comando (#9197).
  const startRe = /(?<!<)<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g;
  let result = "";
  let lastIndex = 0;
  let m;
  while ((m = startRe.exec(command)) !== null) {
    if (m.index < lastIndex) continue;
    if (insideArithmetic(command, m.index)) continue; // `$((a<<b))` é shift, não heredoc (#9214)
    const delim = m[2];
    const isDashVariant = m[0].startsWith("<<-");
    const markerEnd = m.index + m[0].length;
    const lineEnd = command.indexOf("\n", markerEnd);
    if (lineEnd === -1) {
      result += command.slice(lastIndex);
      lastIndex = command.length;
      break;
    }
    const bodyStart = lineEnd + 1;
    const terminatorRe = new RegExp(`^${isDashVariant ? "[ \\t]*" : ""}${delim}[ \\t]*$`, "m");
    const termMatch = terminatorRe.exec(command.slice(bodyStart));
    const stripEnd = termMatch ? bodyStart + termMatch.index + termMatch[0].length : command.length;
    result += command.slice(lastIndex, lineEnd + 1);
    lastIndex = stripEnd;
    startRe.lastIndex = stripEnd;
  }
  result += command.slice(lastIndex);
  return result;
}

/** true quando `index` cai dentro de `((...))`/`$((...))` aberto na mesma
 * linha — ali `<<` é shift aritmético, não heredoc (#9214). Usado por
 * `stripHeredocSpans`; cópia idêntica nos hooks irmãos (paridade travada em
 * `test/hook-command-tokenizer-parity-7896.test.ts`). */
function insideArithmetic(command, index) {
  const lineStart = command.lastIndexOf("\n", index - 1) + 1;
  const before = command.slice(lineStart, index);
  const open = before.lastIndexOf("((");
  return open !== -1 && before.indexOf("))", open) === -1;
}

/** Maior `i` com `arr[i] <= x` (`arr` crescente), ou -1. */
function lastAtMost(arr, x) {
  let lo = 0;
  let hi = arr.length - 1;
  let r = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= x) {
      r = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return r;
}

/**
 * Mesma resposta de `insideArithmetic(text, index)`, sem refazer a linha a
 * cada chamada (#14876): com milhares de `<<` numa linha só, cada chamada
 * cortava a linha do início até o marcador (custo quadrático). As posições
 * de `\n`, `((` e `))` saem de uma passada; cada consulta é uma busca
 * binária.
 */
function arithmeticProbe(text) {
  const nls = [];
  const opens = [];
  const closes = [];
  for (let p = text.indexOf("\n"); p !== -1; p = text.indexOf("\n", p + 1)) nls.push(p);
  for (let p = text.indexOf("(("); p !== -1; p = text.indexOf("((", p + 1)) opens.push(p);
  for (let p = text.indexOf("))"); p !== -1; p = text.indexOf("))", p + 1)) closes.push(p);
  return (index) => {
    const k = lastAtMost(nls, index - 1);
    const lineStart = k === -1 ? 0 : nls[k] + 1;
    // Último `((` inteiro antes de `index`, na mesma linha.
    const o = lastAtMost(opens, index - 2);
    if (o === -1 || opens[o] < lineStart) return false;
    // Um `))` inteiro entre ele e `index` fecha a aritmética.
    const c = lastAtMost(closes, index - 2);
    return c === -1 || closes[c] < opens[o];
  };
}

// Exportadas só para o teste de propriedade (`arithmeticProbe` responde igual
// a `insideArithmetic` em todo índice, #14876).
export { arithmeticProbe, insideArithmetic };

/**
 * Fim de heredoc colado no `)` da substituição de comando (#14448, review):
 * `x=$(cat <<EOF\nbody\nEOF)\ngit -C ../wt commit` — o bash fecha o heredoc
 * em `EOF)`, mas `stripHeredocSpans` só aceita o delimitador sozinho na
 * linha e, sem achar o fim, apagava o resto do comando (o `git commit`
 * sumia). Este passe, só deste hook, quebra a linha `EOF)` em `EOF` + `)`
 * antes do helper, que fica idêntico às cópias irmãs (paridade #7896).
 */
export function splitHeredocCloseParen(command) {
  if (typeof command !== "string") return command;
  const startRe = /(?<!<)<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g;
  const plain = new Set();
  const dashed = new Set();
  let m;
  while ((m = startRe.exec(command)) !== null) (m[1] === "-" ? dashed : plain).add(m[3]);
  if (plain.size === 0 && dashed.size === 0) return command;
  // Uma passada só sobre as linhas (#14876): antes era um `replace` do texto
  // inteiro por delimitador distinto, quadrático com milhares deles.
  return command.replace(/^([ \t]*)([A-Za-z_][A-Za-z0-9_]*)[ \t]*\)/gm, (all, indent, word) =>
    dashed.has(word) || (indent === "" && plain.has(word)) ? `${indent}${word}\n)` : all,
  );
}

/** Delimitador que o regex dos helpers de heredoc (`stripHeredocSpans`,
 * `keepShellHeredocBodies`, `splitHeredocCloseParen`) lê inteiro. */
const FRIENDLY_HEREDOC_WORD_RE = /^(['"]?)[A-Za-z_][A-Za-z0-9_]*\1$/;

/**
 * Palavra do delimitador de heredoc que começa em `line[i]`, como o bash a lê
 * (#14870): vai até espaço ou metacaractere sem aspas, e o delimitador é a
 * palavra sem as aspas e sem as barras (`\EOF` → `EOF`, `"E O"` → `E O`,
 * `E'O'F` → `EOF`). `null` se não há palavra ou se uma aspa fica aberta.
 */
function readHeredocWord(line, i) {
  let delim = "";
  let j = i;
  while (j < line.length) {
    const c = line[j];
    if (/[\s;&|()<>]/.test(c)) break;
    if (c === "\\") {
      if (j + 1 < line.length) delim += line[j + 1];
      j += 2;
    } else if (c === "'") {
      const k = line.indexOf("'", j + 1);
      if (k === -1) return null;
      delim += line.slice(j + 1, k);
      j = k + 1;
    } else if (c === '"') {
      let k = j + 1;
      while (k < line.length && line[k] !== '"') {
        if (line[k] === "\\" && k + 1 < line.length && '"\\$`'.includes(line[k + 1])) {
          delim += line[k + 1];
          k += 2;
        } else delim += line[k++];
      }
      if (k >= line.length) return null;
      j = k + 1;
    } else {
      delim += c;
      j++;
    }
  }
  if (j === i || delim === "") return null;
  return { end: Math.min(j, line.length), raw: line.slice(i, Math.min(j, line.length)), delim };
}

/**
 * Delimitador de heredoc fora do formato que os helpers leem (#14870):
 * `<<\EOF`, `<<EOF-1`, `<<"E O"`, `<<E'O'F`. O regex compartilhado
 * (`stripHeredocSpans`, idêntico às cópias irmãs, paridade #7896) só aceita
 * um identificador, opcionalmente entre aspas: com `<<\EOF` o corpo não saía,
 * e com `<<EOF-1` o fim `EOF` nunca era achado e o resto do comando sumia.
 * Dentro de `"$( … )"`, um `)` do corpo fechava a substituição cedo e o `git
 * commit` de depois do heredoc ficava fora da checagem. Este passe, só deste
 * hook, troca a palavra do marcador e a linha do fim por um identificador
 * sintético, antes dos outros helpers. Segue a ordem do bash: os corpos da
 * linha vêm em sequência depois dela, e marcador dentro de corpo é texto
 * (o corpo de heredoc que alimenta shell é normalizado por `shellBodyText`).
 * Sem fim achado, nada é trocado e o corpo vai até o fim do comando, como
 * nos helpers.
 */
export function normalizeHeredocDelimiters(command) {
  if (typeof command !== "string" || !command.includes("<<")) return command;
  const lines = command.split("\n");
  let synthCount = 0;
  let changed = false;
  for (let li = 0; li < lines.length; ) {
    const line = lines[li];
    const markers = [];
    const re = /(?<!<)<<(-?)[ \t]*/g;
    const inArith = line.includes("((") ? arithmeticProbe(line) : () => false;
    let m;
    while ((m = re.exec(line)) !== null) {
      if (inArith(m.index)) continue;
      const w = readHeredocWord(line, re.lastIndex);
      if (!w) continue;
      markers.push({
        start: re.lastIndex,
        end: w.end,
        delim: w.delim,
        dash: m[1] === "-",
        synth: FRIENDLY_HEREDOC_WORD_RE.test(w.raw) ? null : `__diaria_hd_14870_${synthCount++}__`,
      });
      re.lastIndex = w.end;
    }
    const lineIndex = li;
    li++;
    const rewritten = [];
    for (const mk of markers) {
      let found = -1;
      for (let j = li; j < lines.length; j++) {
        const body = mk.dash ? lines[j].replace(/^[ \t]*/, "") : lines[j];
        if (body.startsWith(mk.delim) && /^[ \t]*(?:\).*)?$/.test(body.slice(mk.delim.length))) {
          found = j;
          break;
        }
      }
      if (found === -1) {
        li = lines.length;
        break;
      }
      if (mk.synth) {
        const t = lines[found];
        const lead = mk.dash ? t.length - t.replace(/^[ \t]*/, "").length : 0;
        lines[found] = t.slice(0, lead) + mk.synth + t.slice(lead + mk.delim.length);
        rewritten.push(mk);
      }
      li = found + 1;
    }
    if (rewritten.length > 0) {
      let out = line;
      for (const mk of rewritten.reverse()) out = out.slice(0, mk.start) + mk.synth + out.slice(mk.end);
      lines[lineIndex] = out;
      changed = true;
    }
  }
  return changed ? lines.join("\n") : command;
}

/** Caractere inserido entre os dois `<` de um `<<` que não é marcador de
 * heredoc (#14876): nenhum helper casa `<\x01<`. */
const LT_BREAK = "\x01";

/** Palavras que, antes de `case`, ainda o deixam na posição de comando, na
 * leitura aproximada de `neutralizeQuotedHeredocMarkers` (#14876). */
const NEUTRALIZE_CASE_PREFIX_RE = /(?:^|[;&|(\n]|(?:^|[\s;&|(])(?:then|do|else|elif|if|while|until|time|!|\{))[ \t]*$/;

/**
 * `<<` que o bash não lê como heredoc (#14876): dentro de aspas simples ou
 * duplas (`echo "use <<X here"`), de `$'…'`, de `${ … }`, de comentário, ou
 * com o 1º `<` escapado (`\<<X`). Os helpers de heredoc (`stripHeredocSpans`,
 * idêntico às cópias irmãs, paridade #7896; `normalizeHeredocDelimiters`;
 * `keepShellHeredocBodies`; `splitHeredocCloseParen`) procuram o marcador
 * por regex, sem ver aspas: com uma linha `X` mais adiante, tudo entre as
 * duas sumia da checagem, inclusive um `git -C ../wt commit`. Este passe, só
 * deste hook, roda antes deles e quebra esses `<<` com `LT_BREAK`, inserido
 * entre os dois `<` (entre aspas, em comentário, em `\<<X` ou em `${ … }`).
 * Texto entre aspas pode decidir diretório (`git -C "…"`), mas `<<` dentro de
 * caminho ou de nome de comando não ocorre na prática.
 *
 * É um leitor aproximado do bash, linear: contextos aninhados de comando
 * (topo, `$( … )`, crase), aspas duplas e `${ … }`; aspas simples e `$'…'`
 * pulados de uma vez. Corpo de heredoc de verdade é pulado (é dado: um
 * apóstrofo nele não abre aspa), com o fim lido como em
 * `normalizeHeredocDelimiters` (aceita `EOF)`); o corpo de heredoc de shell
 * é tratado de novo em `shellBodyText`. `$((a<<b))`/`((a<<b))` ficam como
 * estão (`arithmeticProbe`, mesma regra de `insideArithmetic`). `case … in
 * a) … esac` dentro de `$( … )` é acompanhado de forma simples (`case` na
 * posição de comando abre, `esac` fecha), para o `)` do padrão não fechar a
 * substituição. `'` dentro de `"${ … }"` é literal, como no bash; `$'…'` só
 * é ANSI-C quando o `$` não foi escapado (`\$'`) nem fecha um `$$`.
 *
 * Na dúvida, o comportamento de antes: aspa simples sem par no nível de
 * comando para o passe ali (o que vem depois fica sem quebra); contexto
 * ainda aberto no fim (aspa, `$(`, crase, `${`) descarta TODAS as quebras
 * feitas desde a abertura do contexto mais externo não fechado.
 */
export function neutralizeQuotedHeredocMarkers(command) {
  if (typeof command !== "string" || !command.includes("<<")) return command;
  const n = command.length;
  /** Índices `p` com `command[p] === "<"` que recebem `LT_BREAK` depois. */
  const hits = [];
  const markPair = (p) => {
    if (command[p] === "<" && command[p + 1] === "<") hits.push(p);
  };
  /** Quebra todo `<<` de `[a, b)`. */
  const markSpan = (a, b) => {
    for (let p = command.indexOf("<<", a); p !== -1 && p + 1 < b; p = command.indexOf("<<", p + 1)) hits.push(p);
  };
  /** Frames: `{ type: "cmd", end: null|")"|"`", start, depth, cases: number[] }`,
   * `{ type: "dq" }` ou `{ type: "param", inDq }` (`inDq`: o `${` está dentro
   * de aspas duplas, onde `'` é literal). Todo frame fora a raiz tem `at`, o
   * índice onde o contexto abriu (usado no desfazer do fim). */
  const stack = [{ type: "cmd", end: null, start: 0, depth: 0, cases: [] }];
  /** `${` aberto em `i`, dentro do contexto `ctx`. */
  const pushParam = (ctx, i) => {
    stack.push({ type: "param", at: i, inDq: ctx.type === "dq" || (ctx.type === "param" && ctx.inDq) });
  };
  /** Heredocs abertos na linha corrente: `{ delim, dash }`. */
  let pending = [];
  const inArith = arithmeticProbe(command);
  /** Índice logo depois do `'` que fecha a aspa simples aberta em `i`, ou -1.
   * `ansiC`: é `$'…'`, onde `\'` não fecha (quem chama já viu o `$`; ler
   * `command[i - 1]` errava em `\$'` e em `$$'`). */
  const skipSingle = (i, ansiC) => {
    let j = i + 1;
    while (j < n) {
      if (ansiC && command[j] === "\\") j += 2;
      else if (command[j] === "'") return j + 1;
      else j++;
    }
    return -1;
  };
  /** Pula os corpos dos heredocs pendentes, a partir do início de linha `pos`. */
  const skipBodies = (pos) => {
    const list = pending;
    pending = [];
    for (let k = 0; k < list.length; k++) {
      const { delim, dash } = list[k];
      let found = false;
      while (pos <= n) {
        const nl = command.indexOf("\n", pos);
        const lineEnd = nl === -1 ? n : nl;
        const line = command.slice(pos, lineEnd);
        const lead = dash ? line.length - line.replace(/^[ \t]*/, "").length : 0;
        const rest = line.slice(lead);
        if (rest.startsWith(delim) && /^[ \t]*(?:\).*)?$/.test(rest.slice(delim.length))) {
          found = true;
          const after = rest.slice(delim.length);
          if (k === list.length - 1 && after.includes(")")) return pos + lead + delim.length + after.indexOf(")");
          pos = lineEnd + 1;
          break;
        }
        if (nl === -1) return n;
        pos = nl + 1;
      }
      if (!found) return n;
    }
    // `pos` é o início da linha depois do último fim; o `\n` dele já foi.
    return pos;
  };
  let i = 0;
  scan: while (i < n) {
    const ctx = stack[stack.length - 1];
    const ch = command[i];
    if (ctx.type === "cmd") {
      const atWordStart = i === ctx.start || /[\s;&|()<>]/.test(command[i - 1]);
      if (ch === "\\") {
        // `\<<X`: o 1º `<` é literal, o resto é `<X` (redireção). `\<<<X`
        // fica: é `<` literal + heredoc `<<X`, que o ramo do `<` lê adiante.
        if (command[i + 1] === "<" && command[i + 2] === "<" && command[i + 3] !== "<") hits.push(i + 1);
        i += 2;
      } else if (ch === "'" || (ch === "$" && command[i + 1] === "'")) {
        const q = ch === "'" ? i : i + 1;
        const j = skipSingle(q, ch === "$");
        if (j === -1) break scan;
        markSpan(q + 1, j - 1);
        i = j;
      } else if (ch === "$" && command[i + 1] === "$") {
        // `$$` (PID): o 2º `$` não abre `$'…'` nem `$(`.
        i += 2;
      } else if (ch === '"') {
        stack.push({ type: "dq", at: i });
        i++;
      } else if (ch === "`" && ctx.end === "`") {
        stack.pop();
        i++;
      } else if (ch === "`") {
        stack.push({ type: "cmd", end: "`", at: i, start: i + 1, depth: 0, cases: [] });
        i++;
      } else if (ch === "$" && command[i + 1] === "(") {
        stack.push({ type: "cmd", end: ")", at: i, start: i + 2, depth: 0, cases: [] });
        i += 2;
      } else if (ch === "$" && command[i + 1] === "{") {
        pushParam(ctx, i);
        i += 2;
      } else if (ch === "#" && atWordStart) {
        const nl = command.indexOf("\n", i);
        const end = nl === -1 ? n : nl;
        markSpan(i, end);
        i = end;
      } else if (ch === "<" && command[i + 1] === "<") {
        if (command[i + 2] === "<") {
          i += 3;
          continue;
        }
        if (inArith(i)) {
          i += 2;
          continue;
        }
        let j = i + 2;
        const dash = command[j] === "-";
        if (dash) j++;
        while (command[j] === " " || command[j] === "\t") j++;
        const w = readHeredocWord(command, j);
        if (w) {
          pending.push({ delim: w.delim, dash });
          i = w.end;
        } else i = j;
      } else if (ch === "\n") {
        i = pending.length > 0 ? skipBodies(i + 1) : i + 1;
      } else if (ch === "(") {
        ctx.depth++;
        i++;
      } else if (ch === ")") {
        if (ctx.cases.length > 0 && ctx.cases[ctx.cases.length - 1] === ctx.depth) {
          // `a)` do padrão de um `case`: não fecha nada.
        } else if (ctx.depth === 0 && ctx.end === ")") stack.pop();
        else if (ctx.depth > 0) ctx.depth--;
        i++;
      } else if ((ch === "c" || ch === "e") && atWordStart && /^(?:case|esac)(?=[\s;&|()]|$)/.test(command.slice(i, i + 5))) {
        if (command.startsWith("case", i)) {
          if (NEUTRALIZE_CASE_PREFIX_RE.test(command.slice(Math.max(ctx.start, i - 64), i))) ctx.cases.push(ctx.depth);
        } else if (ctx.cases[ctx.cases.length - 1] === ctx.depth) ctx.cases.pop();
        i += 4;
      } else i++;
    } else {
      // Aspas duplas e `${ … }`: nenhum `<<` aqui é heredoc.
      markPair(i);
      if (ch === "\\") {
        markPair(i + 1);
        i += 2;
      } else if (ch === '"' && ctx.type === "dq") {
        stack.pop();
        i++;
      } else if (ch === "}" && ctx.type === "param") {
        stack.pop();
        i++;
      } else if (ch === '"') {
        stack.push({ type: "dq", at: i });
        i++;
      } else if (ctx.type === "param" && !ctx.inDq && (ch === "'" || (ch === "$" && command[i + 1] === "'"))) {
        // Aspa simples só abre em `${ … }` fora de aspas duplas; em
        // `"${x:-don't}"` o `'` é literal.
        const q = ch === "'" ? i : i + 1;
        const j = skipSingle(q, ch === "$");
        if (j === -1) break scan;
        markSpan(q + 1, j - 1);
        i = j;
      } else if (ch === "$" && command[i + 1] === "$") {
        i += 2;
      } else if (ch === "`") {
        stack.push({ type: "cmd", end: "`", at: i, start: i + 1, depth: 0, cases: [] });
        i++;
      } else if (ch === "$" && command[i + 1] === "(") {
        stack.push({ type: "cmd", end: ")", at: i, start: i + 2, depth: 0, cases: [] });
        i += 2;
      } else if (ch === "$" && command[i + 1] === "{") {
        pushParam(ctx, i);
        i += 2;
      } else i++;
    }
  }
  // Contexto ainda aberto no fim (aspa, `$(`, crase, `${`): saem TODAS as
  // quebras desde a abertura do contexto mais externo não fechado
  // (`stack[1].at`), para nada mudar onde a leitura é incerta. Aspa simples
  // sem par no nível de comando já parou o passe (`break scan`) e mantém as
  // quebras de antes dela.
  const limit = stack.length > 1 ? stack[1].at : n;
  const keep = hits.filter((p) => p < limit).sort((a, b) => a - b);
  if (keep.length === 0) return command;
  let out = "";
  let last = 0;
  for (const p of keep) {
    if (p + 1 <= last) continue;
    out += command.slice(last, p + 1) + LT_BREAK;
    last = p + 1;
  }
  return out + command.slice(last);
}

/**
 * Comando shell em entradas na ordem em que aparecem (#14321):
 * `{ type: "seg", words, sep }` para cada comando simples (separados por
 * `&&`, `||`, `;`, `|`, `|&`, `&` e newline; `sep` é o separador que o fecha,
 * `"&"` para o comando mandado para o fundo, `""` no fim), e
 * `{ type: "open" }`/`{ type: "close" }` para `(`/`)` de subshell, que
 * delimitam o alcance de um `cd`. O `&` de redirecionamento (`2>&1`, `>&2`,
 * `&>arq`) fica dentro da palavra, não separa.
 *
 * Diferente de `stripQuotedSpans` (que APAGA o conteúdo entre aspas), aqui o
 * conteúdo citado fica dentro da palavra, sem as aspas: o diretório de
 * `git -C "C:/com espaço" commit` ou de `cd "x y"` precisa do texto. Texto
 * citado nunca vira separador nem comando (`echo "git commit"` é uma palavra
 * só). Regras de escape iguais às do tokenizer compartilhado: `\x` fora de
 * aspas é literal, `\<newline>` é continuação, `$'...'` aceita `\'`.
 *
 * O corpo de heredoc sai antes da tokenização (`stripHeredocSpans`, #14448):
 * é dado, não comando, e as aspas dele não fecham nem abrem nada. O fim
 * `EOF)` de dentro de `$( … )` é separado antes (`splitHeredocCloseParen`).
 * Exceção (#14495): heredoc que alimenta um shell (`bash <<EOF`, `sh <<EOF`,
 * `ssh h bash <<EOF`, `cat <<EOF | sh`, `source /dev/stdin <<EOF`) tem o corpo
 * EXECUTADO, então o corpo fica e é lido como comando
 * (`keepShellHeredocBodies`). Antes de tudo, `<<` entre aspas, em comentário
 * ou escapado deixa de parecer marcador (`neutralizeQuotedHeredocMarkers`,
 * #14876).
 */
export function shellEntries(rawCommand) {
  if (typeof rawCommand !== "string") return [];
  return tokenizeShell(
    stripHeredocSpans(
      keepShellHeredocBodies(splitHeredocCloseParen(normalizeHeredocDelimiters(neutralizeQuotedHeredocMarkers(rawCommand)))),
    ),
    true,
  );
}

/**
 * Entradas de `shellEntries` derivadas da AST do `unbash` (#14909), no mesmo
 * formato do tokenizador (`seg`/`open`/`close`), ou `null` quando o parser
 * não carregou, lançou, o comando passa de um dos tetos ou há erro de sintaxe
 * sem nada aproveitável. No `null` o chamador usa o tokenizador: nunca falha
 * aberta por causa do parser. Com erro de sintaxe e statements antes dele,
 * esses vêm da AST e o resto passa pelo recomeço (#17369).
 *
 * Fallback por statement de topo (#14913): um statement que este conversor
 * não modela (`ShellAstUnsupported`) entra pelas entradas do tokenizador
 * sobre o texto dele, e os outros statements seguem pela AST. Antes, uma
 * construção não modelada em qualquer ponto (`${a[$i]}`, `x[$i]=1`) descartava
 * a AST inteira, e um heredoc da #14910 no statement seguinte escapava das
 * duas leituras. Quando o `unbash` para no meio do último statement sem
 * reportar erro (`$(echo ${y#)}x)`, `time -p -- case …`: sobra texto que não
 * é separador), o trecho engolido vai para o tokenizador e a leitura
 * recomeça no primeiro separador depois dele em que o resto parseia
 * (`emitAstResync`).
 *
 * O que a AST resolve sem regra caso a caso: aspas, escapes, `$'…'`,
 * `${ … }` com aspas e substituições dentro, aritmética, `case`, comentário,
 * heredoc (delimitador, corpo, com e sem aspas) e palavras reservadas.
 * Semântica que fica aqui, no modelo do bash:
 * - substituição (`$( … )`, crase, `<( … )`, dentro de `${ … }`, de aspas,
 *   de aritmética, de `[[ … ]]`, de atribuição e de redirecionamento) roda
 *   num shell filho ANTES do comando que a contém: `open`, as entradas do
 *   script de dentro, `close`, e então o segmento;
 * - corpo de heredoc SEM aspas é expandido pelo bash (#14910), então as
 *   substituições dele rodam, mesmo que o comando não seja shell
 *   (`cat <<E⏎$(git commit)⏎E`); com aspas (`<<'E'`) é texto;
 * - heredoc ou here-string lido por um shell (`bash <<E`, `cat <<E | sh`,
 *   `ssh h bash <<E`, a mesma regra de pipeline do `keepShellHeredocBodies`)
 *   é script: entra como subshell;
 * - a regra de pipeline vale também para o corpo de um comando composto
 *   alimentado a shell (`{ cat <<'E' … ; } | bash`, `( … ) | bash`,
 *   `if …; fi | bash`, `while`, `for`, `case`): o heredoc lido ali é script;
 * - subshell `( … )`, cada comando de um pipeline de 2+ comandos, job em
 *   background (`&`) e `coproc` rodam num processo filho: `open`/`close`, e
 *   o `cd` de dentro não vaza. `{ …; }`, `if`, `while`, `for`, `case`,
 *   `&&`/`||` rodam no shell corrente;
 * - corpo de função roda no shell CORRENTE quando ela é chamada, e entra
 *   onde é definido, sem `open`/`close`: o `cd` de dentro vaza para o resto
 *   da cadeia, a mesma leitura do tokenizador. Função definida e nunca
 *   chamada fica com o `cd` vazado nas duas leituras (limite aceito: saber
 *   se ela é chamada exigiria seguir o fluxo).
 * As palavras do segmento são o `value` do `unbash` (sem aspas, com o texto
 * de `$…` e crase preservado), então `parseGitInvocation` lê wrappers
 * (`sudo`, `env -C`, `timeout`, `nohup`…) e opções do git como antes, e
 * `commitTargetDirs` não resolve diretório com `$`/crase.
 */
export function parserEntries(command) {
  if (!shellParse || typeof command !== "string") return null;
  // Memo de uma entrada (#14913, 2º review): `appliesTo`, `commandHasGitCommit`
  // e `commitTargetDirs` leem o mesmo comando no mesmo processo, e a leitura
  // com recomeço custa até 16 parses do resto do comando.
  if (parserMemo.parse === shellParse && parserMemo.command === command) return parserMemo.result;
  const result = parserEntriesUncached(command);
  parserMemo = { parse: shellParse, command, result };
  return result;
}

let parserMemo = { parse: null, command: null, result: null };

/** `shellEntries` do comando inteiro, com o mesmo memo de uma entrada (as
 * duas leituras rodam em `commandHasGitCommit` e em `commitTargetDirs`). */
function wholeCommandShellEntries(command) {
  if (tokenizerMemo.command === command) return tokenizerMemo.result;
  const result = shellEntries(command);
  tokenizerMemo = { command, result };
  return result;
}

let tokenizerMemo = { command: null, result: null };

function parserEntriesUncached(command) {
  // O `unbash` (6.0.6, como o 4.0.3 antes) fica quadrático com milhares de
  // heredocs na mesma linha (`cat <<A <<A …`: 4000 levam ~60 ms e 16000 ~1 s,
  // contra ~12 ms com 1000). Acima do teto, só o tokenizador, que é linear
  // nessa forma.
  if (countHeredocOperators(command) > MAX_AST_HEREDOCS) return null;
  if (countUnclosedSubstitutions(command) > MAX_AST_UNCLOSED) return null;
  const first = astEntriesOf(command);
  if (first !== null && !first.degraded) return first.entries;
  // A 1ª leitura já gastou todas as tentativas de recomeço: a leitura
  // reparada abaixo gastaria outras tantas sobre o mesmo texto.
  if (first !== null && first.exhausted) return first.entries;
  // O `unbash` 4.0.3 lia errado (o 6.0.6 lê certo; a releitura fica de rede
  // para a leitura degradada) `\'` dentro de `$'…'` em `${ … }`
  // (`${x:-$'\''}` engole o resto do comando, o que a conferência de
  // `checkAstPartText` e o fim do statement acusam). Nova tentativa com o
  // `\'` trocado pelo equivalente `\x27`, que o ANSI-C lê igual e o `unbash`
  // lê certo. A troca só vale para esta leitura da AST: o tokenizador e o
  // resto do hook seguem com o comando original. A regex não sabe de aspas
  // (um `$'` dentro de aspas simples, `'a$'\''b'`, também casa); o pior caso
  // é a AST ler uma palavra a mais ou diferente, e o tokenizador segue
  // rodando junto (`commandHasGitCommit`, `commitTargetDirs`).
  const repaired = command.replace(ANSI_C_STRING_RE, (m) => m.replace(/\\(.)/gs, (e, c) => (c === "'" ? "\\x27" : e)));
  if (repaired !== command) {
    const second = astEntriesOf(repaired);
    if (second !== null && (first === null || !second.degraded)) return second.entries;
  }
  return first === null ? null : first.entries;
}

/** Teto de `<<` de heredoc no comando para ler a AST (ver `parserEntries`). */
const MAX_AST_HEREDOCS = 256;

/**
 * `<<` de heredoc no comando (#14913): fora de aspas, sem contar `<<<`
 * (here-string) nem o shift de `$(( … ))`/`(( … ))`. Contar o texto cru
 * deixava `echo '<<<<…'` ou `$((1<<2))` repetidos desligarem a AST, e com
 * ela a detecção da #14910 no resto do comando.
 */
function countHeredocOperators(command) {
  const text = stripQuotedSpans(command);
  const inArith = arithmeticProbe(text);
  let count = 0;
  for (const m of text.matchAll(/(?<!<)<<(?!<)/g)) if (!inArith(m.index)) count++;
  return count;
}

/** Teto de `$(`/`<(`/`>(` sem `)` para ler a AST: o `unbash` 6.0.6 leva
 * ~200 ms para recusar 5000 deles (`$(a $(a …`), contra menos de 1 ms no
 * 4.0.3. É o mesmo teto de aninhamento do parser (`MAX_SYNTAX_NESTING`). */
const MAX_AST_UNCLOSED = 256;

/**
 * Substituições abertas e não fechadas (ver `MAX_AST_UNCLOSED`). `)` entre
 * aspas, em comentário ou escapado não fecha nada (#17424); `$(` entre aspas
 * simples não abre. Uma passada, linear. Aproximação: heredoc não é
 * reconhecido. Não decide só custo: acima do teto vale a leitura do
 * tokenizador, menos completa que a da AST.
 */
function countUnclosedSubstitutions(command) {
  // Pilha: `"` = aspas duplas, `$` = substituição, `(` = parêntese comum.
  const stack = [];
  let open = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    const dq = stack[stack.length - 1] === '"';
    if (ch === "\\") {
      i++;
    } else if (ch === "$" && next === "(") {
      stack.push("$");
      open++;
      i++;
    } else if (ch === '"') {
      if (dq) stack.pop();
      else stack.push('"');
    } else if (dq) {
      continue;
    } else if ((ch === "<" || ch === ">") && next === "(") {
      stack.push("$");
      open++;
      i++;
    } else if (ch === "'") {
      const ansi = command[i - 1] === "$";
      let j = i + 1;
      while (j < command.length && command[j] !== "'") j += ansi && command[j] === "\\" ? 2 : 1;
      // Aspa sem par (apóstrofo em corpo de heredoc) é texto.
      if (j < command.length) i = j;
    } else if (ch === "#" && (i === 0 || " \t\n;&|(".includes(command[i - 1]))) {
      const nl = command.indexOf("\n", i);
      i = nl === -1 ? command.length : nl;
    } else if (ch === "(") {
      stack.push("(");
    } else if (ch === ")" && stack.length > 0) {
      if (stack.pop() === "$") open--;
    }
  }
  return open;
}

/** `$'…'` (ver `parserEntries`). Sem ambiguidade: custo linear. */
const ANSI_C_STRING_RE = /\$'(?:[^'\\]|\\[\s\S])*'/g;

/**
 * Entradas da AST de `source`, ou `null` (erro de sintaxe, ou erro que não é
 * `ShellAstUnsupported`). `degraded` marca que algum statement de topo caiu
 * no tokenizador ou que a leitura teve de recomeçar (ver `parserEntries`).
 */
function astEntriesOf(source) {
  try {
    const ast = parseShellScript(source, true);
    if (ast === null) return null;
    const out = [];
    const state = { degraded: false, resyncs: 0, recovered: false };
    emitAstTopLevel(ast, source, out, state);
    // Erro sem statement nenhum e sem ponto de recomeço: nada veio da AST.
    if (ast.commands.length === 0 && ast.errors?.length > 0 && !state.recovered) return null;
    return { entries: out, degraded: state.degraded, exhausted: state.resyncs >= MAX_AST_RESYNCS };
  } catch (err) {
    // `ShellAstUnsupported` fora de um statement (posição ausente na AST) e
    // erro de sintaxe já são o caminho esperado do fallback; o resto é bug
    // de código, que vale um aviso (o resultado não muda: o tokenizador).
    if (!(err instanceof ShellAstUnsupported)) warnAstOnce(err);
    return null;
  }
}

let astWarned = false;
/** Aviso curto no stderr, uma vez por processo (#14913, F). */
function warnAstOnce(err) {
  if (astWarned) return;
  astWarned = true;
  try {
    process.stderr.write(`[block-worktree-alien-commit] aviso: a leitura da AST falhou (${err?.message ?? err}); segue o tokenizador.\n`);
  } catch {
    // stderr fechado: nada a fazer.
  }
}

/** Teto de tentativas de recomeçar a leitura (ver `emitAstResync`). Cada
 * uma é um parse do resto do comando. */
const MAX_AST_RESYNCS = 16;

/** Posição numérica de um nó de topo, ou lança `ShellAstUnsupported`. */
function astSpan(node) {
  if (typeof node?.pos !== "number" || typeof node?.end !== "number") throw new ShellAstUnsupported("posição");
  return node;
}

/**
 * `true` quando o statement de topo termina onde o bash o terminaria: o
 * que vem depois é vazio, separador, quebra de linha ou comentário. Um
 * `)`/`}` solto ali é o sinal de que o `unbash` parou no meio sem reportar
 * erro (o resto do comando sumiu da AST).
 */
function astStatementEndsCleanly(src, st) {
  let i = st.end;
  while (src[i] === " " || src[i] === "\t") i++;
  return i >= src.length || ";&|\n\r#".includes(src[i]) || (src[i] === "\\" && src[i + 1] === "\n");
}

/** Statements de topo: cada um pela AST, com o tokenizador no lugar do que
 * não é modelado (ver `parserEntries`). */
function emitAstTopLevel(ast, src, out, state, depth = 0) {
  const ctx = { src, depth };
  const sts = ast.commands;
  const bodies = topLevelHeredocBodies(ast, src);
  // Texto antes do 1º statement (ou o script inteiro, sem statement) que não
  // é separador nem comentário: o `unbash` o pulou sem erro (`;; esac; …`
  // parseia vazio). Vai para o tokenizador e a leitura recomeça depois dele.
  const firstPos = sts.length > 0 ? astSpan(sts[0]).pos : src.length;
  if (/[^\s;&|]/.test(src.slice(0, firstPos).replace(/(^|\s)#[^\n]*/g, "$1"))) {
    state.degraded = true;
    if (sts.length === 0) {
      emitAstResync(src, 0, 0, bodies, out, state, depth);
      return;
    }
    out.push(...shellEntries(src.slice(0, firstPos)));
  }
  // Erro de sintaxe (o unbash 6 o reporta onde o 4.0.3 calava): os statements
  // que terminam antes dele seguem pela AST, e do atingido em diante vale o
  // mesmo recomeço da leitura interrompida.
  const errPos = firstErrorPos(ast);
  for (let k = 0; k < sts.length; k++) {
    const st = astSpan(sts[k]);
    const last = k === sts.length - 1;
    if (st.end >= errPos || (last && !astStatementEndsCleanly(src, st))) {
      state.degraded = true;
      // Statement todo depois do erro: recomeça do erro, não do fim dele. O
      // fim fica depois do `<<`, e o corpo do heredoc seria lido como comando.
      if (st.pos >= errPos) emitAstResync(src, k > 0 ? sts[k - 1].end : 0, errPos, bodies, out, state, depth, errPos);
      else emitAstResync(src, st.pos, st.end, bodies, out, state, depth, errPos === Infinity ? 0 : errPos);
      return;
    }
    const tmp = [];
    try {
      emitAstNode(st, tmp, ctx, [], false);
    } catch (err) {
      if (!(err instanceof ShellAstUnsupported)) throw err;
      state.degraded = true;
      out.push(...shellEntries(statementText(src, st.pos, st.end, bodies)));
      continue;
    }
    out.push(...tmp);
  }
  // O erro vem depois do último statement: o resto do texto recomeça dali.
  if (errPos !== Infinity && sts.length > 0) {
    state.degraded = true;
    const end = sts[sts.length - 1].end;
    emitAstResync(src, end, end, bodies, out, state, depth, errPos);
  }
}

/**
 * Corpos dos heredocs de topo (fora de substituição), em ordem: `pos` do
 * operador, `start`/`end` do corpo com a linha do delimitador. A posição
 * sai da ordem do bash, não de `body.pos`/`closing` do `unbash`: os corpos
 * dos heredocs de uma linha vêm um depois do outro, a partir da linha
 * seguinte.
 */
function topLevelHeredocBodies(ast, src) {
  const reds = [];
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) {
      for (const x of n) walk(x);
      return;
    }
    if (n.type === "HereDoc") {
      if (typeof n.pos !== "number") throw new ShellAstUnsupported("heredoc sem posição");
      reds.push(n);
      return;
    }
    // `script`: substituição (o corpo de um heredoc ali fica dentro dela). No
    // unbash 6, `body` também é o corpo do comando composto, e o redirect da
    // função mora dentro dele (`Redirected`): é percorrido.
    for (const k of Object.keys(n)) if (k !== "script") walk(n[k]);
  };
  walk(ast.commands);
  reds.sort((a, b) => a.pos - b.pos);
  const errPos = firstErrorPos(ast);
  const out = [];
  let cursor = 0;
  for (const r of reds) {
    let start;
    if (r.pos < cursor) start = cursor;
    else {
      const nl = src.indexOf("\n", r.end);
      start = nl === -1 ? src.length : nl + 1;
    }
    const delim = r.delimiter?.value;
    if (typeof delim !== "string") {
      // `<<` sem palavra (#17424): o bash já rodou o que veio antes; o corpo
      // dele vai até o fim do texto. Vale também com o erro antes dele: lançar
      // aqui descartaria a AST inteira, inclusive o trecho já lido.
      if (errPos === Infinity) throw new ShellAstUnsupported("heredoc sem delimitador");
      out.push({ pos: r.pos, start, end: src.length });
      cursor = src.length;
      continue;
    }
    const dash = r.operator === "<<-";
    let i = start;
    let end = src.length;
    while (i < src.length) {
      const nl = src.indexOf("\n", i);
      const lineEnd = nl === -1 ? src.length : nl;
      let line = src.slice(i, lineEnd);
      if (dash) line = line.replace(/^\t+/, "");
      i = nl === -1 ? src.length : nl + 1;
      if (line === delim) {
        end = i;
        break;
      }
    }
    out.push({ pos: r.pos, start, end });
    cursor = end;
  }
  return out;
}

/**
 * Texto do trecho `[a, b)` para o tokenizador (#14913, 2º review): sem os
 * corpos de heredocs abertos ANTES de `a` (de um statement anterior na mesma
 * linha, que o tokenizador leria como comando), e com os corpos dos
 * heredocs abertos no próprio trecho que ficam depois de `b`.
 */
function statementText(src, a, b, bodies) {
  let text = "";
  let i = a;
  for (const h of bodies) {
    if (h.pos < a && h.end > i && h.start < b) {
      text += src.slice(i, Math.max(i, h.start));
      i = Math.max(i, h.end);
    }
  }
  text += src.slice(i, Math.max(i, b));
  const own = bodies.filter((h) => h.pos >= a && h.pos < b && h.start >= b);
  if (own.length > 0) text += "\n" + src.slice(own[0].start, own[own.length - 1].end);
  return text;
}

/**
 * Pontos de recomeço depois de `from` (ver `emitAstResync`): logo depois de
 * um separador (`;`, `&`, `|`, quebra de linha) fora de aspas, de comentário
 * e de corpo de heredoc, sem heredoc aberto na linha (o resto começaria
 * antes do corpo) e depois de `minCut` (corpo de heredoc de statement
 * anterior). Gerador: custo linear no texto percorrido.
 */
function* resyncCuts(src, from, minCut) {
  const pending = [];
  let i = from;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
    } else if (ch === "$" && src[i + 1] === "'") {
      const j = ansiCEnd(src, i);
      if (j === -1) return;
      i = j;
    } else if (ch === "'") {
      const j = src.indexOf("'", i + 1);
      if (j === -1) return;
      i = j + 1;
    } else if (ch === '"') {
      let j = i + 1;
      while (j < n && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      if (j >= n) return;
      i = j + 1;
    } else if (ch === "#" && (i === 0 || " \t\n;&|(".includes(src[i - 1]))) {
      const nl = src.indexOf("\n", i);
      if (nl === -1) return;
      i = nl;
    } else if (ch === "<" && src[i + 1] === "<" && src[i + 2] !== "<" && src[i - 1] !== "<") {
      let j = i + 2;
      const dash = src[j] === "-";
      if (dash) j++;
      while (src[j] === " " || src[j] === "\t") j++;
      let word = "";
      while (j < n && !" \t\n;&|<>()".includes(src[j])) {
        const c = src[j];
        if (c === "'" || c === '"') {
          const k = src.indexOf(c, j + 1);
          if (k === -1) return;
          word += src.slice(j + 1, k);
          j = k + 1;
        } else if (c === "\\") {
          word += src[j + 1] ?? "";
          j += 2;
        } else {
          word += c;
          j++;
        }
      }
      if (word === "") return;
      pending.push({ word, dash });
      i = j;
    } else if (ch === "\n") {
      i++;
      // Corpos dos heredocs abertos nesta linha, em ordem.
      for (const h of pending) {
        let found = false;
        while (i < n) {
          const nl = src.indexOf("\n", i);
          const lineEnd = nl === -1 ? n : nl;
          let line = src.slice(i, lineEnd);
          if (h.dash) line = line.replace(/^\t+/, "");
          i = nl === -1 ? n : nl + 1;
          if (line === h.word) {
            found = true;
            break;
          }
        }
        if (!found) return;
      }
      pending.length = 0;
      if (i >= minCut) yield i;
    } else if (";&|".includes(ch)) {
      i++;
      if (pending.length === 0 && i >= minCut) yield i;
    } else {
      i++;
    }
  }
}

/** Fim (exclusivo) de `$'…'` em `i`, ou -1. */
function ansiCEnd(src, i) {
  let j = i + 2;
  while (j < src.length && src[j] !== "'") j += src[j] === "\\" ? 2 : 1;
  return j >= src.length ? -1 : j + 1;
}

/**
 * O `unbash` parou no meio do statement que começa em `start`: o texto a
 * partir dali vai para o tokenizador até o primeiro ponto de recomeço
 * (`resyncCuts`: separador fora de aspas e de corpo de heredoc) em que o
 * resto do comando parseia sem erro, ou com pelo menos um statement inteiro
 * antes do próximo erro (#17424: `emitAstTopLevel` recomeça de novo dali), e
 * o resto segue pela AST. Sem ponto de
 * recomeço (ou depois de `MAX_AST_RESYNCS` parses), o texto inteiro fica com
 * o tokenizador.
 */
function emitAstResync(src, start, end, bodies, out, state, depth = 0, minAfter = 0) {
  // O resto não pode começar antes do fim de um corpo de heredoc aberto por
  // um statement anterior (a AST o leria como comando), nem antes do erro de
  // sintaxe (`minAfter`).
  let minCut = Math.max(end, minAfter);
  for (const h of bodies) if (h.pos < start && h.end > minCut) minCut = h.end;
  for (const cut of resyncCuts(src, end, minCut)) {
    if (state.resyncs >= MAX_AST_RESYNCS) break;
    state.resyncs++;
    const rest = src.slice(cut);
    const ast = parseShellScript(rest, true);
    if (ast === null) continue;
    if (ast.errors?.length > 0) {
      const errPos = firstErrorPos(ast);
      if (!ast.commands.some((c) => c.end < errPos)) continue;
    }
    state.recovered = true;
    out.push(...shellEntries(statementText(src, start, cut, bodies)));
    emitAstTopLevel(ast, rest, out, state, depth);
    return;
  }
  out.push(...shellEntries(statementText(src, start, src.length, bodies)));
}

/** Construção que o conversor da AST não modela: o comando volta ao
 * tokenizador (#14909). */
class ShellAstUnsupported extends Error {}

/** Teto de aninhamento de scripts (substituição dentro de substituição) lido
 * pelo conversor. Acima dele, o comando volta ao tokenizador, que tem teto
 * próprio (`MAX_SUBST_DEPTH`). */
const MAX_AST_DEPTH = 64;

/** AST do `unbash` para `source`, ou `null` com erro de sintaxe. Com
 * `keepErrors`, a AST com erro volta: o chamador confia só no que vem antes
 * do 1º erro (`emitAstTopLevel`). */
function parseShellScript(source, keepErrors = false) {
  const ast = shellParse(source);
  if (!ast || ast.type !== "Script" || !Array.isArray(ast.commands)) return null;
  if (ast.errors?.length > 0 && !keepErrors) return null;
  return ast;
}

/** Posição do 1º erro de sintaxe da AST, ou `Infinity`. Erro sem posição
 * vale desde o começo. */
function firstErrorPos(ast) {
  let first = Infinity;
  for (const e of ast.errors ?? []) first = Math.min(first, typeof e?.pos === "number" ? e.pos : 0);
  return first;
}

/** Script de dentro de uma substituição/heredoc: já parseado pelo `unbash`
 * ou parseado aqui a partir do texto. Erro de sintaxe lá dentro manda o
 * comando inteiro para o tokenizador. `script.source` (crase com escapes) é
 * o texto que as posições de dentro indexam. */
function nestedScript(script, inner, ctx) {
  if (ctx.depth + 1 > MAX_AST_DEPTH) throw new ShellAstUnsupported("depth");
  if (script && script.type === "Script" && Array.isArray(script.commands)) {
    if (Array.isArray(script.errors) && script.errors.length > 0) throw new ShellAstUnsupported("nested errors");
    const src = typeof script.source === "string" ? script.source : ctx.src;
    return { ast: script, ctx: { src, depth: ctx.depth + 1 } };
  }
  if (typeof inner !== "string") throw new ShellAstUnsupported("script sem texto");
  // Script lido do texto (heredoc/here-string dado a um shell, crase): o bash
  // roda as linhas anteriores ao erro, então a AST com erro também serve.
  const ast = parseShellScript(inner, true);
  if (ast === null) throw new ShellAstUnsupported("nested parse");
  return { ast, ctx: { src: inner, depth: ctx.depth + 1 } };
}

/** Emite `open`, as entradas do script e `close` (processo filho). */
function emitAstSubshellScript(script, inner, out, ctx) {
  const nested = nestedScript(script, inner, ctx);
  out.push({ type: "open" });
  if (nested.ast.errors?.length > 0) {
    const state = { degraded: false, resyncs: 0, recovered: false };
    emitAstTopLevel(nested.ast, inner, out, state, nested.ctx.depth);
  } else {
    emitAstStatements(nested.ast.commands, out, nested.ctx);
  }
  out.push({ type: "close" });
}

function emitAstStatements(statements, out, ctx, pipeShell = false) {
  if (!Array.isArray(statements)) throw new ShellAstUnsupported("lista");
  for (const st of statements) emitAstNode(st, out, ctx, [], pipeShell);
}

// Daqui para baixo, campo que a AST deveria trazer e não traz lança
// `ShellAstUnsupported` (o statement vai para o tokenizador): um formato novo
// do `unbash` não pode fazer um trecho sumir da leitura em silêncio. Não vale
// para campo opcional (ex.: `index`): ausente é o caso normal dele.

/** Lista obrigatória da AST. */
function astList(value, what) {
  if (!Array.isArray(value)) throw new ShellAstUnsupported(`lista ${what}`);
  return value;
}

/** Palavra obrigatória de um nó. */
function astRequiredWord(word) {
  if (!word) throw new ShellAstUnsupported("palavra ausente");
  return word;
}

/** Texto de uma palavra como o tokenizador o devolveria: sem aspas, com o
 * texto de `$…`/crase preservado. Atribuição em argumento (`export A="x y"`)
 * sai como `A=x y`. */
function astWordValue(word) {
  if (word?.type === "Assignment") {
    if (typeof word.text !== "string") throw new ShellAstUnsupported("atribuição sem texto");
    const value = word.value?.type === "Word" ? word.value : null;
    if (value === null || typeof value.text !== "string" || !word.text.endsWith(value.text)) return word.text;
    return word.text.slice(0, word.text.length - value.text.length) + astWordValue(value);
  }
  if (typeof word?.value === "string") return word.value;
  if (typeof word?.text === "string") return word.text;
  throw new ShellAstUnsupported("palavra sem texto");
}

/** Nós de redirecionamento, que no `unbash` 6 vêm misturados às palavras em
 * `prefix`/`suffix`. */
function isAstRedirect(node) {
  return node?.type === "Redirect" || node?.type === "HereString" || node?.type === "HereDoc";
}

/** Palavras do comando simples (atribuições, nome, argumentos), sem os
 * redirecionamentos. */
function astCommandWords(cmd) {
  const words = [];
  for (const a of astList(cmd.prefix, "prefix")) {
    if (isAstRedirect(a)) continue;
    if (a?.type !== "Assignment" || typeof a.text !== "string") throw new ShellAstUnsupported("prefixo");
    words.push(a.text);
  }
  if (cmd.name) words.push(astWordValue(cmd.name));
  for (const s of astList(cmd.suffix, "suffix")) if (!isAstRedirect(s)) words.push(astWordValue(s));
  return words;
}

function astRunsShell(node) {
  return node?.type === "Command" && segmentRunsShell(astCommandWords(node));
}

/** Redirecionamento que lê o stdin (fd ausente ou 0; `{var}<<` conta). */
function astReadsStdin(r) {
  return r.descriptor?.type !== "FileDescriptor" || r.descriptor.value === 0;
}

/**
 * Delimitador do heredoc lido do texto cru, a partir do operador (#14913,
 * E): o `unbash` 4.0.3 não marcava como citado o delimitador com aspa em só
 * parte da palavra (`<<E'x'`, `<<E"O"F`, `<<EO\F`) e lia `<<"E"x` como `E`.
 * O 6.0.6 lê essas formas certo; a conferência fica de segunda opinião.
 * O bash trata qualquer aspa ou `\` na palavra como delimitador com aspas
 * (corpo é texto), então a AST expandiria um corpo que o bash não expande.
 * Só passam as formas conferidas: palavra sem aspas, ou a
 * palavra inteira entre `'…'`/`"…"`, ou com um `\` só no início; o resto
 * lança `ShellAstUnsupported` e o statement fica com o tokenizador.
 */
function checkAstHeredocDelimiter(r, ctx) {
  const src = ctx.src;
  if (typeof r.pos !== "number" || typeof src !== "string") throw new ShellAstUnsupported("heredoc sem posição");
  let i = r.pos;
  while (i < src.length && src[i] >= "0" && src[i] <= "9") i++;
  if (src.slice(i, i + 2) !== "<<") throw new ShellAstUnsupported("heredoc fora do lugar");
  i += 2;
  if (src[i] === "-") i++;
  while (src[i] === " " || src[i] === "\t") i++;
  let raw = "";
  while (i < src.length && !" \t\n;&|<>()".includes(src[i])) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const j = src.indexOf(ch, i + 1);
      if (j === -1) throw new ShellAstUnsupported("delimitador sem fim");
      raw += src.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "\\") {
      raw += src.slice(i, i + 2);
      i += 2;
    } else {
      raw += ch;
      i++;
    }
  }
  const { value, quoted } = r.delimiter ?? {};
  if (typeof value !== "string" || typeof quoted !== "boolean") throw new ShellAstUnsupported("heredoc sem delimitador");
  if (!/['"\\]/.test(raw)) {
    if (quoted || value !== raw) throw new ShellAstUnsupported("delimitador");
    return;
  }
  const whole = /^'([^']*)'$/.exec(raw) ?? /^"([^"\\$`]*)"$/.exec(raw) ?? /^\\([^'"\\]+)$/.exec(raw);
  if (!whole || !quoted || value !== whole[1]) throw new ShellAstUnsupported("delimitador com aspas em parte");
}

/** Substituições dos redirecionamentos (alvo e corpo de heredoc sem aspas,
 * #14910) vão para `pre`; o script de heredoc/here-string lido por shell
 * vai para `post`. */
function emitAstRedirects(redirects, pre, post, ctx, runsShell) {
  for (const r of redirects) {
    if (!isAstRedirect(r)) throw new ShellAstUnsupported("redirect");
    if (r.type === "HereDoc") {
      checkAstHeredocDelimiter(r, ctx);
      const text = r.body?.text;
      if (typeof text !== "string") throw new ShellAstUnsupported("heredoc sem corpo");
      if (!r.delimiter.quoted) {
        const parts = r.body.parts;
        if (parts !== undefined) for (const p of astList(parts, "corpo")) emitAstPartExpansions(p, pre, ctx);
        else if (/[`$]/.test(text)) throw new ShellAstUnsupported("heredoc sem partes");
      }
      if (runsShell && astReadsStdin(r)) emitAstSubshellScript(undefined, text, post, ctx);
      continue;
    }
    if (r.target) emitAstWordExpansions(r.target, pre, ctx);
    if (r.type === "HereString" && r.target && runsShell && astReadsStdin(r)) {
      emitAstSubshellScript(undefined, astWordValue(r.target), post, ctx);
    }
  }
}

/** Atribuição (prefixo, ou argumento de `declare`/`export`): substituições do
 * índice (`a[…]=`, que o `unbash` 6 estrutura) e do valor. */
function emitAstAssignmentExpansions(a, out, ctx) {
  emitAstWordExpansions(a.index, out, ctx);
  // Até `x=` traz `value` (palavra vazia): ausente é formato novo.
  const value = astRequiredWord(a.value);
  if (value.type === "ArrayValue") {
    for (const w of astList(value.elements, "array")) emitAstWordExpansions(w, out, ctx);
  } else {
    emitAstWordExpansions(value, out, ctx);
  }
}

function emitAstNode(node, out, ctx, extraRedirects, pipeShell) {
  if (!node || typeof node !== "object") throw new ShellAstUnsupported("nó");
  if (ctx.depth > MAX_AST_DEPTH) throw new ShellAstUnsupported("depth");
  switch (node.type) {
    case "Statement": {
      // Job em background roda num processo filho: o `cd` dele não vale
      // para o resto da cadeia.
      const bg = node.background === true;
      if (bg) out.push({ type: "open" });
      emitAstNode(node.command, out, ctx, extraRedirects, pipeShell);
      if (bg) out.push({ type: "close" });
      return;
    }
    case "Command": {
      const pre = [];
      const post = [];
      const redirects = [];
      const words = astCommandWords(node);
      for (const a of node.prefix) {
        if (isAstRedirect(a)) redirects.push(a);
        else emitAstAssignmentExpansions(a, pre, ctx);
      }
      if (node.name) emitAstWordExpansions(node.name, pre, ctx);
      for (const s of node.suffix) {
        if (isAstRedirect(s)) redirects.push(s);
        else if (s.type === "Assignment") emitAstAssignmentExpansions(s, pre, ctx);
        else emitAstWordExpansions(s, pre, ctx);
      }
      const runsShell = pipeShell || segmentRunsShell(words);
      emitAstRedirects([...redirects, ...extraRedirects], pre, post, ctx, runsShell);
      out.push(...pre);
      if (words.length > 0) out.push({ type: "seg", words, sep: "" });
      out.push(...post);
      return;
    }
    // Comando composto com redirecionamento (`{ …; } <<E`): os redirects
    // descem para o caso do comando de dentro.
    case "Redirected":
      emitAstNode(node.command, out, ctx, [...astList(node.redirects, "redirects"), ...extraRedirects], pipeShell);
      return;
    case "Pipeline": {
      const cmds = astList(node.commands, "pipeline");
      // Mesma regra do `keepShellHeredocBodies`: basta um comando do
      // pipeline ser shell para o heredoc do pipeline ser script.
      const runs = pipeShell || cmds.some(astRunsShell);
      const multi = cmds.length > 1;
      for (const c of cmds) {
        if (multi) out.push({ type: "open" });
        emitAstNode(c, out, ctx, [], runs);
        if (multi) out.push({ type: "close" });
      }
      emitAstCompoundRedirects(extraRedirects, out, ctx, runs);
      return;
    }
    case "AndOr":
      for (const c of astList(node.commands, "and/or")) emitAstNode(c, out, ctx, [], pipeShell);
      emitAstCompoundRedirects(extraRedirects, out, ctx, pipeShell);
      return;
    case "CompoundList":
      emitAstStatements(node.commands, out, ctx, pipeShell);
      emitAstCompoundRedirects(extraRedirects, out, ctx, pipeShell);
      return;
    // Corpo de comando composto alimentado a shell (`{ cat <<'E' …; } |
    // bash`, #14913 C): o `pipeShell` desce até o comando simples de dentro,
    // e o heredoc lido ali é script.
    case "BraceGroup":
      emitAstCompoundRedirects(extraRedirects, out, ctx, pipeShell);
      emitAstNode(node.body, out, ctx, [], pipeShell);
      return;
    case "Subshell":
      emitAstCompoundRedirects(extraRedirects, out, ctx, pipeShell);
      out.push({ type: "open" });
      emitAstNode(node.body, out, ctx, [], pipeShell);
      out.push({ type: "close" });
      return;
    case "If":
      emitAstCompoundRedirects(extraRedirects, out, ctx, pipeShell);
      emitAstNode(node.clause, out, ctx, [], pipeShell);
      emitAstNode(node.then, out, ctx, [], pipeShell);
      for (const elif of astList(node.elif, "elif")) {
        emitAstNode(elif.clause, out, ctx, [], pipeShell);
        emitAstNode(elif.then, out, ctx, [], pipeShell);
      }
      if (node.else) emitAstNode(node.else, out, ctx, [], pipeShell);
      return;
    case "While":
      emitAstCompoundRedirects(extraRedirects, out, ctx, pipeShell);
      emitAstNode(node.clause, out, ctx, [], pipeShell);
      emitAstNode(node.body, out, ctx, [], pipeShell);
      return;
    case "For":
    case "Select":
      emitAstCompoundRedirects(extraRedirects, out, ctx, pipeShell);
      for (const w of node.wordlist ?? []) emitAstWordExpansions(w, out, ctx);
      emitAstNode(node.body, out, ctx, [], pipeShell);
      return;
    case "ArithmeticFor":
      emitAstCompoundRedirects(extraRedirects, out, ctx, pipeShell);
      emitAstArithmeticHeader(node, [node.initialize, node.test, node.update], node.body?.pos, out, ctx);
      emitAstNode(node.body, out, ctx, [], pipeShell);
      return;
    case "Case":
      emitAstCompoundRedirects(extraRedirects, out, ctx, pipeShell);
      emitAstWordExpansions(astRequiredWord(node.word), out, ctx);
      for (const item of astList(node.items, "case")) {
        // O padrão também é expandido (no ramo que o bash chega a testar).
        for (const p of astList(item.pattern, "padrão")) emitAstWordExpansions(p, out, ctx);
        emitAstNode(item.body, out, ctx, [], pipeShell);
      }
      return;
    case "Function":
      // Corpo de função roda no shell CORRENTE quando ela é chamada (#14913
      // D): entra onde é definido, sem `open`/`close`, e o `cd` de dentro
      // vaza, como no tokenizador (ver `parserEntries`).
      emitAstNode(emitAstBodyRedirects(node.body, extraRedirects, out, ctx, pipeShell), out, ctx, [], false);
      return;
    case "Coproc": {
      // `coproc`: processo filho em background.
      const body = emitAstBodyRedirects(node.body, extraRedirects, out, ctx, pipeShell);
      out.push({ type: "open" });
      emitAstNode(body, out, ctx, [], false);
      out.push({ type: "close" });
      return;
    }
    case "TestCommand":
      emitAstCompoundRedirects(extraRedirects, out, ctx, pipeShell);
      if (!node.expression) throw new ShellAstUnsupported("teste sem expressão");
      emitAstTestExpansions(node.expression, out, ctx);
      return;
    case "ArithmeticCommand":
      emitAstCompoundRedirects(extraRedirects, out, ctx, pipeShell);
      if (node.expression) emitAstArithmeticExpansions(node.expression, out, ctx);
      // Sem `expression` só o `(( ))` vazio; `body` ausente não é vazio (#17488).
      else if (!/^\s*$/.test(node.body ?? "?")) throw new ShellAstUnsupported("aritmética sem AST");
      return;
    default:
      throw new ShellAstUnsupported(`nó ${node.type}`);
  }
}

/** Redirecionamentos do corpo de função e de `coproc` (e os herdados), lidos
 * com o `pipeShell` de fora. Devolve o corpo sem eles. */
function emitAstBodyRedirects(body, extraRedirects, out, ctx, pipeShell) {
  if (body?.type !== "Redirected") {
    emitAstCompoundRedirects(extraRedirects, out, ctx, pipeShell);
    return body;
  }
  emitAstCompoundRedirects([...astList(body.redirects, "redirects"), ...extraRedirects], out, ctx, pipeShell);
  return body.command;
}

/** Redirecionamentos de comando composto (`{ …; } <<E`, `done < <(…)`). */
function emitAstCompoundRedirects(redirects, out, ctx, runsShell) {
  if (redirects.length === 0) return;
  const post = [];
  emitAstRedirects(redirects, out, post, ctx, runsShell);
  out.push(...post);
}

/** Cabeçalho de `for (( … ))`: sem expressão estruturada e com `$`/crase no
 * texto, o comando volta ao tokenizador. */
function emitAstArithmeticHeader(node, exprs, bodyPos, out, ctx) {
  for (const e of exprs) if (e) emitAstArithmeticExpansions(e, out, ctx);
  const header = typeof node.pos === "number" && typeof bodyPos === "number" ? ctx.src.slice(node.pos, bodyPos) : null;
  if (header === null || (/[`]|\$[({[]/.test(header) && exprs.some((e) => !e))) throw new ShellAstUnsupported("for aritmético");
}

/** Substituições dentro de uma palavra (`$( … )`, crase, `<( … )`, dentro de
 * aspas duplas, de `${ … }` e de aritmética), cada uma como subshell. */
function emitAstWordExpansions(word, out, ctx, inDq = false) {
  if (!word) return;
  if (word.parts === undefined) {
    // Sem `parts`, a palavra não pode ter substituição (fora de escape).
    if (/`|[$<>]\(/.test((word.text ?? "$(").replace(/\\[\s\S]/g, ""))) throw new ShellAstUnsupported("palavra sem partes");
    return;
  }
  for (const part of astList(word.parts, "partes")) emitAstPartExpansions(part, out, ctx, inDq);
}

/** Glob com `[…]`, extglob e chaves: partes, ou texto sem expansão nenhuma. */
function emitAstContainerParts(part, out, ctx, inDq) {
  if (part.parts === undefined) {
    if (/[`$]|[<>]\(/.test(part.text ?? "$")) throw new ShellAstUnsupported(`${part.type} sem partes`);
    return;
  }
  for (const p of astList(part.parts, part.type)) emitAstPartExpansions(p, out, ctx, inDq);
}

/** Operandos de `${ … }`. */
function emitAstParameterOperation(part, out, ctx, inDq) {
  const op = part.operation;
  const word = (w) => emitAstWordExpansions(astRequiredWord(w), out, ctx, inDq);
  switch (op?.type) {
    case undefined:
      // O índice já foi lido por quem chamou: só o resto do texto é conferido.
      if (/`|\$\(|[<>]\(/.test((part.text ?? "$(").replace(part.index?.text ?? "", ""))) throw new ShellAstUnsupported("${} sem operação");
      return;
    case "Default":
    case "Remove":
    case "Transform":
      word(op.operand);
      return;
    case "CaseModification":
      if (op.operand) word(op.operand);
      return;
    case "Replace":
      word(op.pattern);
      word(op.replacement);
      return;
    case "Slice":
      word(op.offset);
      if (op.length) word(op.length);
      return;
    case "Names":
      return;
    default:
      throw new ShellAstUnsupported(`operação ${op.type}`);
  }
}

/**
 * Conferências da leitura do `unbash` (#14909): o 4.0.3 lia errado, sem reportar
 * erro, um `)` dentro de `${…}` dentro de `$( … )` (fecha o `$(` cedo) e um
 * `${` sem `}` (engole o resto do comando). Nos dois casos sobra uma
 * expansão de parâmetro que não termina em `}`, ou uma substituição que não
 * termina no seu fechamento; a AST é descartada e o comando fica só com o
 * tokenizador.
 */
function checkAstPartText(part) {
  const text = typeof part.text === "string" ? part.text : "";
  if (part.type === "ParameterExpansion" && text.startsWith("${") && !text.endsWith("}")) {
    throw new ShellAstUnsupported("${ sem }");
  }
  if (part.type === "CommandExpansion") {
    const ok = text.startsWith("`") ? text.length >= 2 && text.endsWith("`") : text.endsWith(")") || text.endsWith("}");
    if (!ok) throw new ShellAstUnsupported("substituição sem fim");
  }
}

function emitAstPartExpansions(part, out, ctx, inDq = false) {
  if (!part || typeof part !== "object") throw new ShellAstUnsupported("parte");
  checkAstPartText(part);
  switch (part.type) {
    case "Literal":
    case "SingleQuoted":
    case "AnsiCQuoted":
    case "SimpleExpansion":
      return;
    case "Glob":
      // `?` e `*` não têm partes; `[…]` tem.
      if (part.kind !== "star" && part.kind !== "question") emitAstContainerParts(part, out, ctx, inDq);
      return;
    case "ExtendedGlob":
    case "BraceExpansion":
      emitAstContainerParts(part, out, ctx, inDq);
      return;
    case "DoubleQuoted":
    case "LocaleString":
      for (const p of astList(part.parts, "aspas")) emitAstPartExpansions(p, out, ctx, true);
      return;
    case "ParameterExpansion":
      emitAstWordExpansions(part.index, out, ctx, inDq);
      emitAstParameterOperation(part, out, ctx, inDq);
      return;
    case "CommandExpansion":
      // Crase: o corpo sai com as regras de barra do bash (`\$`, `` \` ``,
      // `\\`, e `\"` entre aspas duplas), que o `unbash` não aplica ao
      // script de dentro (`"`git -C \"../wt\" commit`"` ficava com as aspas
      // no caminho).
      if (typeof part.text === "string" && part.text.startsWith("`")) {
        emitAstSubshellScript(undefined, backtickBody(part.text.slice(1, -1), inDq), out, ctx);
        return;
      }
      emitAstSubshellScript(part.script, undefined, out, ctx);
      return;
    case "ProcessSubstitution":
      emitAstSubshellScript(part.script, undefined, out, ctx);
      return;
    case "ArithmeticExpansion":
      if (part.expression) emitAstArithmeticExpansions(part.expression, out, ctx);
      // Sem `expression` só a aritmética vazia: a conferência é do conteúdo,
      // porque o próprio marcador tem `$` (#17488).
      else if (!EMPTY_ARITHMETIC_RE.test(part.text ?? "")) throw new ShellAstUnsupported("aritmética sem AST");
      return;
    default:
      throw new ShellAstUnsupported(`parte ${part.type}`);
  }
}

/** `$(( ))` e `$[ ]` sem nada dentro. */
const EMPTY_ARITHMETIC_RE = /^\$(?:\(\(\s*\)\)|\[\s*\])$/;

function emitAstArithmeticExpansions(e, out, ctx) {
  if (!e || typeof e !== "object") throw new ShellAstUnsupported("operando ausente");
  switch (e.type) {
    case "ArithmeticBinary":
      emitAstArithmeticExpansions(e.left, out, ctx);
      emitAstArithmeticExpansions(e.right, out, ctx);
      return;
    case "ArithmeticUnary":
      emitAstArithmeticExpansions(e.operand, out, ctx);
      return;
    case "ArithmeticTernary":
      emitAstArithmeticExpansions(e.test, out, ctx);
      emitAstArithmeticExpansions(e.consequent, out, ctx);
      emitAstArithmeticExpansions(e.alternate, out, ctx);
      return;
    case "ArithmeticGroup":
      emitAstArithmeticExpansions(e.expression, out, ctx);
      return;
    case "ArithmeticWord":
      // `$x` é só valor; `${ … }`, `$( … )` e crase dentro de uma palavra
      // aritmética não vêm estruturados: volta ao tokenizador.
      if (typeof e.value !== "string") throw new ShellAstUnsupported("palavra aritmética sem texto");
      if (/[`]|\$[({[]/.test(e.value)) throw new ShellAstUnsupported("palavra aritmética");
      return;
    case "ArithmeticCommandExpansion":
      emitAstSubshellScript(e.script, undefined, out, ctx);
      return;
    default:
      throw new ShellAstUnsupported(`aritmética ${e.type}`);
  }
}

function emitAstTestExpansions(e, out, ctx) {
  if (!e || typeof e !== "object") throw new ShellAstUnsupported("operando ausente");
  switch (e.type) {
    case "TestUnary":
      emitAstWordExpansions(astRequiredWord(e.operand), out, ctx);
      return;
    case "TestBinary":
      emitAstWordExpansions(astRequiredWord(e.left), out, ctx);
      emitAstWordExpansions(astRequiredWord(e.right), out, ctx);
      return;
    case "TestLogical":
      for (const x of astList(e.operands, "teste")) emitAstTestExpansions(x, out, ctx);
      return;
    case "TestNot":
      emitAstTestExpansions(e.operand, out, ctx);
      return;
    case "TestGroup":
      emitAstTestExpansions(e.expression, out, ctx);
      return;
    default:
      throw new ShellAstUnsupported(`teste ${e.type}`);
  }
}

/** Nomes (basename, sem `.exe`) de interpretadores que executam o que leem
 * no stdin, mais os builtins que executam um arquivo no shell corrente. */
const SHELL_BINS = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "ash", "fish", "busybox", "source", "."]);

/** Comandos que repassam a execução a um comando posterior na mesma linha
 * (`ssh host bash`, `sudo sh`, `docker exec -i c bash`, `wsl bash`). */
const SHELL_WRAPPER_BINS = new Set([
  "ssh", "sudo", "doas", "wsl", "docker", "podman", "kubectl", "nohup", "nice", "time", "timeout", "exec", "script", "stdbuf", "setsid",
]);
// `xargs` fica de fora: ele mesmo lê o stdin, como argumentos
// (`cat <<EOF | xargs echo bash`), nunca o repassa como script.

/** Lançadores que rodam o comando escrito depois de `--` (#14582):
 * `npx tsx scripts/publica-phase.ts run … -- bash <<'EOF'` executa o corpo
 * do heredoc num shell. Valem `npx`, `tsx` e o `publica-phase.ts run` em
 * qualquer posição (`node scripts/publica-phase.ts run … -- sh`). O comando
 * repassado começa depois do primeiro `--` do lançador, com duas exceções
 * (`forwardedArgvStart`, #14626): `--` consecutivos são pulados (`-- -- git`)
 * e, quando a palavra depois do `--` é um caminho de script (`npx tsx --
 * scripts/x.ts -- git`), aquele `--` separa as opções do próprio lançador e o
 * comando repassado começa depois do `--` seguinte. Um `--` posterior ao
 * comando repassado é argumento dele (`-- echo -- git commit` não roda git) e
 * não é relido; o `--` de um lançador repassado (`npx -- tsx … -- git`) é
 * alcançado pela recursão. Um script que só recebe `-- bash` como argumento
 * é lido como comando: nesse caso o guard falha fechado. */
const ARGV_DASHDASH_LAUNCHER_BINS = new Set(["npx", "tsx"]);

/** Caminho de bin do sistema (`/bin/bash`, `/usr/local/bin/git`): conta como
 * nome de comando, não como arquivo de script. */
const SYSTEM_BIN_PATH_RE = /^(?:\/usr)?(?:\/local)?\/s?bin\//;

/**
 * Índice em que começa o comando repassado pelo lançador em `words[start]`
 * (já confirmado por `runsArgvAfterDoubleDash`). Linear: cada `--` é visto no
 * máximo uma vez, e só a recursão do chamador desce a um lançador repassado.
 */
function forwardedArgvStart(words, start) {
  let k = words.indexOf("--", start + 1);
  for (;;) {
    let j = k + 1;
    while (words[j] === "--") j++;
    const w = words[j];
    if (typeof w !== "string" || !/[\\/]/.test(w) || SYSTEM_BIN_PATH_RE.test(w)) return j;
    const next = words.indexOf("--", j + 1);
    if (next === -1) return j;
    k = next;
  }
}

function runsArgvAfterDoubleDash(words, start) {
  if (!words.slice(start + 1).includes("--")) return false;
  if (ARGV_DASHDASH_LAUNCHER_BINS.has(binName(words[start]))) return true;
  const dd = words.indexOf("--", start + 1);
  for (let i = start; i < dd - 1; i++) {
    if (binName(words[i]) === "publica-phase.ts" && words[i + 1] === "run") return true;
  }
  return false;
}

function binName(word) {
  if (typeof word !== "string") return "";
  return (word.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.exe$/, "");
}

/** `true` quando o comando simples `words` executa o stdin como script de
 * shell: o binário é um shell, ou um wrapper seguido de um shell em posição
 * que não seja alvo de redirecionamento (`ssh h bash`, `sudo -u x sh`). */
function segmentRunsShell(words) {
  let start = 0;
  while (start < words.length && (words[start] === "{" || words[start] === "}" || ASSIGNMENT_RE.test(words[start]))) start++;
  if (words[start] === "env" || words[start] === "command") {
    start++;
    while (start < words.length && (words[start].startsWith("-") || ASSIGNMENT_RE.test(words[start]))) {
      // `env -u NOME` e `env -C dir` consomem a palavra seguinte.
      if (words[start] === "-u" || words[start] === "-C" || words[start] === "--unset" || words[start] === "--chdir") start++;
      start++;
    }
  }
  const bin = binName(words[start]);
  if (SHELL_BINS.has(bin)) return shellReadsStdin(words, start);
  if (runsArgvAfterDoubleDash(words, start)) {
    // O comando depois do `--` é julgado de novo, inteiro (review da PR
    // #14592): `-- env bash`, `-- nohup bash`, `-- timeout 300 bash` passam
    // pelo tratamento de env/wrappers, e `npx -- tsx … run … -- bash` chega
    // ao `--` de dentro pela recursão. Só nome nu ou caminho de bin do
    // sistema logo depois do `--`: `-- /tmp/bash` é arquivo, não shell.
    // Só o PRIMEIRO `--` do lançador (#14626): o comando repassado começa
    // ali, e um `--` posterior é argumento dele (`-- echo -- bash`) ou é
    // alcançado pela recursão quando o repassado é outro lançador. Reler
    // cada `--` tornava o custo exponencial numa cadeia de lançadores.
    // `forwardedArgvStart` pula `--` consecutivos e o `--` de opções do
    // próprio lançador (`npx tsx -- scripts/x.ts -- bash`).
    const j = forwardedArgvStart(words, start);
    const w = words[j];
    const plainOrSystem = typeof w === "string" && (!/[\\/]/.test(w) || SYSTEM_BIN_PATH_RE.test(w));
    if (plainOrSystem && binName(w) !== "." && segmentRunsShell(words.slice(j))) return true;
  }
  if (!SHELL_WRAPPER_BINS.has(bin)) return false;
  for (let i = start + 1; i < words.length; i++) {
    const w = words[i];
    if (/^\d*[<>]/.test(w)) {
      // `> F` consome a palavra seguinte; `>F` já traz o alvo colado.
      if (/^\d*[<>]+&?$/.test(w)) i++;
      continue;
    }
    // Depois de um wrapper, só nome nu ou caminho de bin do sistema: `sudo
    // tee /tmp/bash` escreve num arquivo, não roda shell.
    const name = binName(w);
    const plainOrSystem = !/[\\/]/.test(w) || /^(?:\/usr)?(?:\/local)?\/s?bin\//.test(w);
    if (name !== "." && SHELL_BINS.has(name) && plainOrSystem) return shellReadsStdin(words, i);
  }
  return false;
}

/** Opções de shell que consomem a palavra seguinte. */
const SHELL_OPTS_WITH_VALUE = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);

/** `true` quando o shell em `words[k]` lê o script do stdin (review da PR
 * #14562): sem `-c` e sem operando (`bash script.sh`, `nohup sh run.sh` leem
 * o script do arquivo, e o stdin é dado), ou com `-s`, `-` ou `/dev/stdin`.
 * `source`/`.` só executam o stdin com `/dev/stdin` ou `-`. */
function shellReadsStdin(words, k) {
  const isSource = ["source", "."].includes(binName(words[k]));
  for (let i = k + 1; i < words.length; i++) {
    const w = words[i];
    if (/^\d*[<>]/.test(w)) {
      if (/^\d*[<>]+&?$/.test(w)) i++;
      continue;
    }
    if (w === "-" || w === "/dev/stdin") return true;
    if (w === "--") return words[i + 1] === undefined ? !isSource : words[i + 1] === "/dev/stdin" || words[i + 1] === "-";
    if (!isSource && /^[-+]/.test(w)) {
      if (/^-[A-Za-z]*c/.test(w)) return false;
      if (/^-[A-Za-z]*s/.test(w)) return true;
      // `-o pipefail`, e o grupo que termina em `o`/`O` (`-euo pipefail`).
      if (SHELL_OPTS_WITH_VALUE.has(w) || /^[-+][A-Za-z]*[oO]$/.test(w)) i++;
      continue;
    }
    return false;
  }
  return !isSource;
}

const HEREDOC_MARKER_SENTINEL = "__diaria_heredoc_14495_";
const HEREDOC_MARKER_SENTINEL_RE = /__diaria_heredoc_14495_(\d+)__/g;

/**
 * Para cada um dos `count` marcadores de `probe` (linha com o marcador `k`
 * trocado pelo sentinela `k`), se o pipeline que o contém (comandos ligados
 * por `|`/`|&`) tem um comando que executa o stdin como shell
 * (`segmentRunsShell`). Uma passada só sobre a linha (#14876), com as mesmas
 * regras da leitura por marcador de antes: entrada que não é segmento (`(`,
 * `)`) e segmento que não termina em `|` reiniciam o pipeline enquanto o
 * marcador não apareceu; depois dele, o pipeline vai até o 1º segmento que
 * não termina em `|`.
 */
function shellHeredocMarkers(probe, count) {
  const segs = [];
  /** Índice do 1º segmento de cada pipeline em formação. */
  let start = 0;
  const firstSeg = new Array(count).fill(-1);
  const startOf = [];
  for (const e of tokenizeShell(probe)) {
    if (e.type !== "seg") {
      start = segs.length;
      continue;
    }
    const s = segs.length;
    startOf.push(start);
    for (const w of e.words) {
      for (const mm of w.matchAll(HEREDOC_MARKER_SENTINEL_RE)) {
        const k = Number(mm[1]);
        if (k < count && firstSeg[k] === -1) firstSeg[k] = s;
      }
    }
    segs.push({ runs: segmentRunsShell(e.words.filter((w) => !w.includes(HEREDOC_MARKER_SENTINEL))), sep: e.sep });
    if (e.sep !== "|") start = segs.length;
  }
  // `runsBefore[s]`: quantos dos segmentos `0..s-1` rodam shell.
  const runsBefore = [0];
  for (const seg of segs) runsBefore.push(runsBefore[runsBefore.length - 1] + (seg.runs ? 1 : 0));
  // `endOf[s]`: último segmento do pipeline que passa por `s`.
  const endOf = new Array(segs.length);
  for (let s = segs.length - 1; s >= 0; s--) endOf[s] = segs[s].sep !== "|" || s === segs.length - 1 ? s : endOf[s + 1];
  return firstSeg.map((s) => s !== -1 && runsBefore[endOf[s] + 1] - runsBefore[startOf[s]] > 0);
}

/**
 * #14495: tira o marcador `<<EOF` dos heredocs cujo corpo é EXECUTADO por um
 * shell, para `stripHeredocSpans` (idêntico às cópias irmãs, paridade #7896)
 * não apagar esse corpo: ali ele é comando, e um `git commit` escrito dentro
 * dele tem que ser visto pelo guard. O consumidor sai do pipeline da linha
 * de abertura que contém o marcador: basta um comando do pipeline ser shell
 * (`bash <<EOF`, `ssh h bash <<EOF`, `cat <<EOF | sh`). Heredoc de `cat > F`,
 * `git commit -F -`, `gh … --body-file -` segue sendo dado e sai.
 *
 * O corpo mantido vira subshell (`(` antes, `)` no lugar do terminador),
 * porque roda num shell filho: `bash <<EOF\ncd ../wt\nEOF\ngit commit` julga
 * o `git commit` de fora no diretório original. `shellBodyText` tira
 * comentários e corta aspa sem par, para nada do corpo vazar do `)`. Shell
 * com script em arquivo ou `-c` (`bash x.sh <<EOF`, `sh -c '…' <<EOF`) não
 * lê o stdin como script: ali o corpo é dado (`shellReadsStdin`).
 *
 * Mesma direção de `withoutMessageHeredocs` (`lib/gh-target-repo.mjs`,
 * #14431, "never strip shell consumers"), mas aquele helper só remove os
 * consumidores de mensagem do `gh` e `cat > F`; aqui o `git commit -F - <<'EOF'`
 * com apóstrofo no corpo (#14448) também precisa sair, por isso a lista é de
 * quem MANTÉM o corpo, não de quem o remove.
 */
export function keepShellHeredocBodies(command) {
  if (typeof command !== "string") return command;
  const startRe = /(?<!<)<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g;
  const markerRe = /(?<!<)<<-?\s*(['"]?)[A-Za-z_][A-Za-z0-9_]*\1/g;
  const keep = [];
  /** Marcadores de heredoc por linha, na ordem: `{ lineStart, nl, ms }`. */
  const lines = [];
  const inArith = arithmeticProbe(command);
  let m;
  while ((m = startRe.exec(command)) !== null) {
    if (inArith(m.index)) continue;
    const last = lines[lines.length - 1];
    // Mesma linha do marcador anterior: nenhum `\n` entre os dois (sem
    // `lastIndexOf` para trás a cada marcador, quadrático numa linha longa).
    if (last && (last.nl === -1 || last.nl > m.index)) last.ms.push(m);
    else {
      const lineStart = command.lastIndexOf("\n", m.index - 1) + 1;
      lines.push({ lineStart, nl: command.indexOf("\n", m.index), ms: [m] });
    }
  }
  // Uma tokenização por LINHA, não por marcador (#14876): com milhares de
  // marcadores na mesma linha, refazer a linha inteira para cada um tinha
  // custo quadrático (4000 `<<A` levavam ~4 s, e o hook roda em todo Bash).
  // Cada marcador da linha vira um sentinela numerado (os `<<` fora de `ms`,
  // como os de `$((a<<b))`, que o filtro `inArith` acima pulou, viram espaço,
  // como antes), e o pipeline de cada um sai de uma passada só.
  for (const { lineStart, nl, ms } of lines) {
    const line = command.slice(lineStart, nl === -1 ? command.length : nl);
    const ids = new Map(ms.map((mm, k) => [mm.index - lineStart, k]));
    const probe = line.replace(markerRe, (s, _q, off) =>
      ids.has(off) ? ` ${HEREDOC_MARKER_SENTINEL}${ids.get(off)}__ ` : " ",
    );
    for (const [k, kept] of shellHeredocMarkers(probe, ms.length).entries()) keep.push({ m: ms[k], kept, lineStart, nl });
  }
  // Sem nenhum corpo de shell, as linhas com 2+ heredocs ainda passam por
  // aqui (#14870): `stripHeredocSpans` (idêntico às cópias irmãs) só tira o
  // corpo do 1º marcador da linha, e o do 2º (`cat <<A <<B`), com um `)`,
  // fechava a `"$( … )"` de fora cedo. Linha com 1 heredoc de dado fica para
  // ele, como antes.
  if (!keep.some((k) => k.kept)) {
    const perLine = new Map();
    for (const k of keep) perLine.set(k.lineStart, (perLine.get(k.lineStart) ?? 0) + 1);
    if (![...perLine.values()].some((c) => c > 1)) return command;
  }
  // Edições `[início, fim, texto]` sobre `command`, aplicadas em ordem. Toda
  // linha com heredoc é tratada aqui, com os corpos em sequência (o do 2º
  // heredoc da linha começa depois do terminador do 1º): o corpo de shell
  // vira subshell, o de dado sai junto com o marcador. Marcador que cai
  // dentro de um corpo já consumido é texto do corpo, não heredoc.
  const edits = [];
  let consumed = 0;
  for (let i = 0; i < keep.length; ) {
    const { lineStart, nl } = keep[i];
    let j = i;
    while (j < keep.length && keep[j].lineStart === lineStart) j++;
    const onLine = keep.slice(i, j);
    i = j;
    if (lineStart < consumed) continue;
    if (nl === -1) {
      for (const k of onLine) if (k.kept) edits.push([k.m.index, k.m.index + k.m[0].length, " "]);
      continue;
    }
    let pos = nl + 1;
    for (const { m, kept } of onLine) {
      edits.push([m.index, m.index + m[0].length, " "]);
      const indent = m[0].startsWith("<<-") ? "[ \\t]*" : "";
      // Busca a partir de `pos` sem copiar o resto do texto (#14876). `pos`
      // é sempre início de linha, então o `^` multilinha casa igual.
      const termRe = new RegExp(`^${indent}${m[2]}[ \\t]*$`, "gm");
      termRe.lastIndex = pos;
      const term = pos <= command.length ? termRe.exec(command) : null;
      const bodyEnd = term ? term.index : command.length;
      const after = term ? bodyEnd + term[0].length : command.length;
      // O corpo de shell roda num processo filho: um `cd` lá dentro não muda
      // o diretório dos comandos depois do heredoc, daí o `( … )` (review da
      // PR #14562, P2). `shellBodyText` garante que nada dele vaze do `)`.
      const text = kept ? `(\n${shellBodyText(command.slice(pos, bodyEnd))}${term ? ")" : "\n)"}` : "";
      edits.push([pos, after, text]);
      pos = after + 1;
      if (!term) break;
    }
    consumed = pos;
  }
  edits.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let out = "";
  let last = 0;
  for (const [a, b, text] of edits) {
    if (a < last) continue;
    out += command.slice(last, a) + text;
    last = b;
  }
  return out + command.slice(last);
}

/**
 * Corpo de heredoc de shell mantido, pronto para ir entre `(` e `)` (review
 * da PR #14562): heredocs aninhados saem (recursão), comentários saem (o
 * apóstrofo de `# don't` é válido no bash) e, se uma aspa ficar aberta, o
 * corpo é cortado no início dela, como o bash também aborta ali. Sem o
 * corte, a aspa sem par passava do `)` e engolia o resto do comando,
 * inclusive o `git commit` de depois do heredoc (falha aberta). O scanner
 * segue as regras de aspa e escape de `tokenizeShell`; `#` só abre
 * comentário no início de palavra (`$#` e `${#x}` não).
 */
function shellBodyText(body) {
  // O marcador aninhado sai também: sobrando no texto, o `stripHeredocSpans`
  // de fora o leria de novo e apagaria o que vem depois do `)`.
  const text = stripHeredocSpans(keepShellHeredocBodies(normalizeHeredocDelimiters(neutralizeQuotedHeredocMarkers(body)))).replace(/(?<!<)<<-?\s*(['"]?)[A-Za-z_][A-Za-z0-9_]*\1/g, " ");
  const n = text.length;
  let out = "";
  let i = 0;
  while (i < n) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < n) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;&|()]/.test(text[i - 1]))) {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? n : nl;
      continue;
    }
    if (ch === '"') {
      // Aspas duplas podem conter `$( … )` com aspas próprias dentro
      // (`"$(printf "it's")"`): o fim vem de `skipDoubleQuoted`, e as aspas
      // de dentro saem, porque o tokenizer não conhece `$(`.
      const j = skipDoubleQuoted(text, i + 1);
      if (j === -1) return `${out}\n`;
      const inner = text.slice(i + 1, j);
      out += `"${inner.includes("$(") ? inner.replace(/["'\\`]/g, "") : inner}"`;
      i = j + 1;
      continue;
    }
    if (ch === "'" || (ch === "$" && text[i + 1] === "'")) {
      const q = "'";
      const escapes = ch !== "'";
      let j = ch === "$" ? i + 2 : i + 1;
      while (j < n && text[j] !== q) j += escapes && text[j] === "\\" ? 2 : 1;
      if (j >= n) return `${out}\n`;
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out.endsWith("\n") || out === "" ? out : `${out}\n`;
}

/**
 * Teto de aninhamento de `$( … )` lido por recursão (#14812, review): acima
 * dele, `skipCommandSubst` lê o `$(` como `(` (contagem de parênteses, sem
 * recursão) e `tokenizeShell` deixa de expandir a substituição em subshell.
 * Sem o teto, ~4000 níveis estouravam a pilha (`RangeError`), e o `runHook`
 * captura a exceção e PERMITE o comando, até um `git commit` de antes do
 * aninhamento.
 */
const MAX_SUBST_DEPTH = 32;

/** Índice da `"` que fecha a string aberta antes de `i`, ou -1. Pula
 * escapes e `$( … )` aninhado (`skipCommandSubst`); `level` e `memo` são os
 * de `skipCommandSubst`. `onSubst(kind, a, b)`, quando dado (#14903), recebe
 * o texto de cada `$( … )` (e `$(( … ))`, #14907) e de cada crase da string (kind
 * `` '"`' ``, para o corpo sair com `backtickBody(…, true)`), como no
 * `skipParamExpansion`: em `${x:-"$(git commit)"}` o bash executa o de
 * dentro. Só com `onSubst` a crase é pulada inteira (`skipBacktick`), como o
 * laço de aspas duplas do `tokenizeShell` faz com `expandSubst`.
 *
 * #14907: `$(( … ))` também vai ao `onSubst`, com o corpo `( … )` (ler a
 * aritmética como subshell é inofensivo e expõe o `$( … )` de dentro, como
 * o caminho de cima já faz). `${ … }` de dentro da string vai ao
 * `skipParamExpansion` em modo de aspas duplas (`inDq`), com o mesmo
 * `onSubst`: em `"${y:-"'"}$(git commit)'"` o `"` de dentro do `${` abre
 * outra string, e antes ele fechava esta cedo. Acima de `MAX_SUBST_DEPTH`, ou
 * sem `}` que o feche (#14908 F1), o `${` volta a ser texto. */
function skipDoubleQuoted(text, i, level = 0, memo = null, onSubst = null) {
  // O `memo` guarda também se algum `${` deste texto não fechou
  // (`PARAM_UNCLOSED`, posto pelo `skipParamExpansion`). Daí em diante o `${`
  // entre aspas duplas é lido como texto, sem nova varredura: sem isso o
  // recuo para texto refazia uma varredura até o fim a cada `${` e a cada
  // nível de recursão (`"${x:-"` repetido, exponencial; `${x:-"${y:-"`,
  // quadrático). Texto com `${` sem `}` é erro de sintaxe no bash.
  memo ??= new Map();
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") i += 2;
    else if (ch === "$" && text[i + 1] === "(" && level < MAX_SUBST_DEPTH) {
      const j = skipCommandSubst(text, i + 2, level + 1, memo);
      if (j === -1) return -1;
      onSubst?.("$(", i + 2, j - 1);
      i = j;
    } else if (ch === "$" && text[i + 1] === "{" && memo.has(PARAM_UNCLOSED)) {
      i += 2;
    } else if (ch === "$" && text[i + 1] === "{" && level < MAX_SUBST_DEPTH) {
      // `${` sem `}` volta a ser texto (como o `paramUnclosed` do
      // `tokenizeShell`), em vez de propagar -1 para quem chamou (#14908 F1).
      const j = skipParamExpansion(text, i + 2, level + 1, memo, onSubst, true);
      i = j === -1 ? i + 2 : j;
    } else if (ch === "`" && onSubst) {
      const j = skipBacktick(text, i + 1);
      if (j === -1) i++;
      else {
        onSubst('"`', i + 1, j);
        i = j + 1;
      }
    } else if (ch === '"') return i;
    else i++;
  }
  return -1;
}

/** Reporta ao `onSubst` cada `$( … )` e cada crase fechada dentro de
 * `text[a, b)`, o miolo de um `'…'` de `"${ … }"` (#14908 F2). A busca vê só
 * o miolo (fatia e `memo` próprios): o `)` ou a crase de fora da aspa não
 * fecham o que abriu dentro. Os índices voltam no sistema de `text`. */
function reportSubstsInSpan(text, a, b, level, onSubst) {
  const span = text.slice(a, b);
  // `memo` próprio da fatia (as posições são dela, não colidem com as de
  // `text`): sem ele cada `$(` não fechado da fatia varria até o fim de novo.
  const spanMemo = new Map();
  let k = 0;
  while (k < span.length) {
    const ch = span[k];
    if (ch === "\\") k += 2;
    else if (ch === "$" && span[k + 1] === "(" && level < MAX_SUBST_DEPTH) {
      const j = skipCommandSubst(span, k + 2, level + 1, spanMemo);
      if (j === -1) k += 2;
      else {
        onSubst("$(", a + k + 2, a + j - 1);
        k = j;
      }
    } else if (ch === "`") {
      const j = skipBacktick(span, k + 1);
      if (j === -1) k++;
      else {
        onSubst('"`', a + k + 1, a + j);
        k = j + 1;
      }
    } else k++;
  }
}

/**
 * Índice logo depois do `}` que fecha o `${` aberto antes de `i`, ou -1
 * (#14870). Dentro da expansão de parâmetro, `)` é texto (`${x#)}`,
 * `${x%)*}`, `${x:-)}`), e antes ele fechava a `$( … )` de fora cedo. Valem
 * escape, aspas simples, aspas duplas (`skipDoubleQuoted`), crase, `$( … )`
 * aninhado e `${` aninhado (contador, sem recursão). `onSubst(kind, a, b)`,
 * quando dado, recebe o texto de cada `$( … )` (`"$("`) e de cada
 * crase (`` "`" ``): o bash os executa (`${x:-$(git commit)}`). Os de dentro
 * de aspas duplas (`${x:-"$(git commit)"}`, #14903) chegam pelo mesmo
 * callback, repassado ao `skipDoubleQuoted`; aspas simples não expandem.
 * `level` e `memo` são os de `skipCommandSubst`. `$(( … ))` também chega
 * ao `onSubst` (#14907), com o corpo `( … )`. `inDq` (#14907): o `${` está
 * dentro de aspas duplas e a crase sai com `backtickBody(…, true)`. Ali o
 * `'…'` delimita como aspa, como no bash 5.3 (#14908 F2, que corrige a
 * premissa da F1 da PR #14883 de que o `'` era literal), e o `$( … )` e a
 * crase de dentro dele vão ao `onSubst` (`reportSubstsInSpan`).
 */
function skipParamExpansion(text, i, level = 0, memo = null, onSubst = null, inDq = false) {
  // Só a falha vai ao `memo` (chave em string, separada das de
  // `skipCommandSubst`): o acerto precisa rodar de novo para chamar o
  // `onSubst`. Na falha, quem chamou lê o `${` como texto e acha o de dentro.
  const key = `\${${i}${inDq ? "d" : ""}`;
  if (memo?.get(key) === -1) return -1;
  const r = scanParamExpansion(text, i, level, memo, onSubst, inDq);
  if (r === -1) {
    memo?.set(key, -1);
    memo?.set(PARAM_UNCLOSED, true);
  }
  return r;
}

/** Chave do `memo`: algum `${` do texto não fechou (`skipDoubleQuoted`). */
const PARAM_UNCLOSED = "${unclosed";

function scanParamExpansion(text, i, level, memo, onSubst, inDq) {
  let depth = 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") i += 2;
    else if (!inDq && ch === "$" && text[i + 1] === "'") {
      // #14909: `$'…'` sem aspas em volta é ANSI-C, e `\'` não fecha
      // (`${x:-$'\''}` é `'`). Antes o `'` de `\'` fechava a aspa e o `'`
      // seguinte abria outra, que engolia o resto do comando.
      let j = i + 2;
      while (j < text.length && text[j] !== "'") j += text[j] === "\\" ? 2 : 1;
      if (j >= text.length) return -1;
      i = j + 1;
    } else if (ch === "'") {
      const j = text.indexOf("'", i + 1);
      if (j === -1) return -1;
      // Entre aspas duplas (#14908 F2), o `'…'` delimita como aspa (bash
      // 5.3: `"${x:-'}'}"` imprime `'}'`), mas o de dentro pode rodar
      // (`"${x:-'$(git commit)'}"` executa; `"${x#'$(…)'}"` não). Reportar
      // sempre é o lado conservador.
      if (inDq && onSubst) reportSubstsInSpan(text, i + 1, j, level, onSubst);
      i = j + 1;
    } else if (ch === '"') {
      // #14903: `${x:-"$(git commit)"}` — a substituição entre aspas também roda.
      const j = skipDoubleQuoted(text, i + 1, level, memo, onSubst);
      if (j === -1) return -1;
      i = j + 1;
    } else if (ch === "`") {
      const j = skipBacktick(text, i + 1);
      if (j === -1) return -1;
      onSubst?.(inDq ? '"`' : "`", i + 1, j);
      i = j + 1;
    } else if (ch === "$" && text[i + 1] === "(" && level < MAX_SUBST_DEPTH) {
      const j = skipCommandSubst(text, i + 2, level + 1, memo);
      if (j === -1) return -1;
      onSubst?.("$(", i + 2, j - 1);
      i = j;
    } else if (ch === "$" && text[i + 1] === "{") {
      depth++;
      i += 2;
    } else if (ch === "}") {
      i++;
      if (--depth === 0) return i;
    } else i++;
  }
  return -1;
}

/**
 * Índice logo depois do `)` que fecha a `$(` aberta antes de `i`, ou -1.
 * Dentro dela valem aspas simples, duplas (com `$(` aninhado), crase e
 * parênteses.
 *
 * `case … esac` dentro da substituição (#14812): o `)` que fecha o padrão de
 * um ramo não fecha a substituição. Antes, em `echo "$(case x in a) echo;;
 * esac; git -C ../wt commit)"`, a busca parava no `)` de `a)` e o commit
 * ficava de fora. Aqui uma pilha de `case` abertos (com a profundidade de
 * parênteses em que cada um vive) segue as mesmas regras do `tokenizeShell`:
 * `case` na posição de comando (`isCasePrefix`) abre, as duas palavras
 * seguintes são o sujeito e o `in`, as palavras do padrão são só comparadas,
 * o `(` opcional antes do padrão é pulado, `|` separa alternativas, o `)`
 * fecha o padrão, `;;`/`;&`/`;;&` voltam ao padrão e `esac` (no lugar do
 * padrão ou na posição de comando do corpo) fecha o `case`. Palavra com
 * aspas, escape ou substituição nunca é palavra reservada.
 *
 * `level` é o aninhamento corrente: a partir de `MAX_SUBST_DEPTH`, o `$(`
 * de dentro não abre outra recursão e conta como parêntese, o que acha o
 * mesmo `)`. `memo` (`Map` início → resultado, de um mesmo texto) guarda os
 * resultados já calculados, inclusive os dos `$(` contados como parêntese
 * (`opened`): sem ele, cada `$(` não fechado de `$(a $(a $(a …` varria o
 * texto até o fim de novo (custo quadrático).
 */
function skipCommandSubst(text, i, level = 0, memo = null) {
  if (memo?.has(i)) return memo.get(i);
  /** `$(` contados como parêntese ainda abertos: `{ start, depth }`. */
  const opened = [];
  const result = scanCommandSubst(text, i, level, memo, opened);
  if (memo) {
    memo.set(i, result);
    // Sem fim achado, os `$(` de dentro ainda abertos também não têm fim.
    if (result === -1) for (const o of opened) memo.set(o.start, -1);
  }
  return result;
}

function scanCommandSubst(text, i, level, memo, opened) {
  let depth = 1;
  /** `{ depth, state: "head"|"pattern"|"body", head, patternWords }` */
  const cases = [];
  /** Palavras do comando corrente (desde o último separador); `null` = com aspas. */
  let segWords = [];
  let word = "";
  let inWord = false;
  let quoted = false;
  const top = () => cases[cases.length - 1];
  const here = () => top()?.depth === depth;
  const endWord = () => {
    if (!inWord) return;
    const w = quoted ? null : word;
    word = "";
    inWord = false;
    quoted = false;
    const c = here() ? top() : null;
    if (c?.state === "head") {
      // Sujeito e `in`.
      if (++c.head === 2) c.state = "pattern";
      segWords.push(w);
      return;
    }
    if (c?.state === "pattern") {
      if (w === "esac" && c.patternWords === 0) {
        cases.pop();
        segWords = ["esac"];
        return;
      }
      c.patternWords++;
      return;
    }
    if (c?.state === "body" && w === "esac" && segWords.length === 0) {
      cases.pop();
      segWords.push(w);
      return;
    }
    if (w === "case" && isCasePrefix(segWords)) {
      cases.push({ depth, state: "head", head: 0, patternWords: 0 });
    }
    segWords.push(w);
  };
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "\\") {
      inWord = true;
      quoted = true;
      i += 2;
    } else if (ch === "'") {
      const j = text.indexOf("'", i + 1);
      if (j === -1) return -1;
      inWord = true;
      quoted = true;
      i = j + 1;
    } else if (ch === '"') {
      const j = skipDoubleQuoted(text, i + 1, level, memo);
      if (j === -1) return -1;
      inWord = true;
      quoted = true;
      i = j + 1;
    } else if (ch === "`") {
      const j = skipBacktick(text, i + 1);
      if (j === -1) return -1;
      inWord = true;
      quoted = true;
      i = j + 1;
    } else if (ch === "$" && next === "(" && level < MAX_SUBST_DEPTH) {
      // Substituição aninhada (ou `$((…))`): pulada inteira, como uma palavra.
      const j = skipCommandSubst(text, i + 2, level + 1, memo);
      if (j === -1) return -1;
      inWord = true;
      quoted = true;
      i = j;
    } else if (ch === "$" && next === "{") {
      // `${x#)}` (#14870): o `)` da expansão de parâmetro é texto.
      const j = skipParamExpansion(text, i + 2, level, memo);
      if (j === -1) return -1;
      inWord = true;
      quoted = true;
      i = j;
    } else if (ch === "#" && !inWord) {
      // Comentário (#14870): `$(true # a)\n git commit)` — o `)` do
      // comentário não fecha a substituição. `#` só abre comentário no
      // início de palavra (`$#`, `a#b` e `${#x}` não).
      const nl = text.indexOf("\n", i);
      if (nl === -1) return -1;
      i = nl;
    } else if (ch === "$" && next === "(") {
      // Acima do teto: conta como parêntese, sem recursão.
      inWord = true;
      quoted = true;
      endWord();
      depth++;
      opened.push({ start: i + 2, depth });
      segWords = [];
      i += 2;
    } else if (ch === " " || ch === "\t" || ch === "\r") {
      endWord();
      i++;
    } else if (ch === ";") {
      endWord();
      const c = here() ? top() : null;
      i++;
      if (c?.state === "body" && (next === ";" || next === "&")) {
        // `;;`, `;&`, `;;&`: fim do ramo, volta ao padrão.
        i++;
        if (next === ";" && text[i] === "&") i++;
        c.state = "pattern";
        c.patternWords = 0;
      }
      segWords = [];
    } else if (ch === "|") {
      endWord();
      // `a|b)`: alternativa do padrão, não pipe.
      if (!(here() && top().state === "pattern")) segWords = [];
      i++;
    } else if (ch === "&" || ch === "\n") {
      endWord();
      segWords = [];
      i++;
    } else if (ch === "(") {
      const hadWord = inWord;
      endWord();
      const c = here() ? top() : null;
      // `(a)`: o `(` opcional antes do padrão é pulado.
      if (!(c?.state === "pattern" && !hadWord && c.patternWords === 0)) depth++;
      segWords = [];
      i++;
    } else if (ch === ")") {
      endWord();
      const c = here() ? top() : null;
      i++;
      segWords = [];
      if (c?.state === "pattern") {
        // Fim do padrão: o corpo do ramo começa na posição de comando.
        c.state = "body";
        continue;
      }
      // `case` sem `esac` antes do `)`: este fecha o que está por fora dele.
      while (here()) cases.pop();
      if (opened.length > 0 && opened[opened.length - 1].depth === depth) memo?.set(opened.pop().start, i);
      if (--depth === 0) return i;
    } else {
      word += ch;
      inWord = true;
      i++;
    }
  }
  return -1;
}

/** Índice da crase que fecha a substituição aberta antes de `i`, ou -1.
 * `\x` (inclusive a crase escapada) é pulado. */
function skipBacktick(text, i) {
  while (i < text.length) {
    if (text[i] === "\\") i += 2;
    else if (text[i] === "`") return i;
    else i++;
  }
  return -1;
}

/** Texto de dentro da crase como o bash o executa: `\$`, `` \` `` e `\\`
 * perdem a barra; entre aspas duplas, `\"` também. */
function backtickBody(raw, inDoubleQuotes) {
  return raw.replace(inDoubleQuotes ? /\\([$`\\"])/g : /\\([$`\\])/g, "$1");
}

/**
 * Palavras que, antes de `case`, ainda deixam o `case` na posição de comando
 * (#14804): as reservadas que abrem lista (`LIST_OPENING_RESERVED`), a
 * negação `!`, a chave `{` e o `time`.
 */
const CASE_PREFIX_WORDS = new Set(["!", "{", "time", "if", "then", "elif", "else", "while", "until", "do"]);

/**
 * `true` quando as palavras antes de um `case` o deixam na posição de comando:
 * só `CASE_PREFIX_WORDS`, mais `coproc` e as opções `-p`/`--` logo depois de
 * `time` (#14812: `time -p case …` e `coproc case …` eram lidos como argumento,
 * e o `)` do padrão fechava a subshell de fora).
 */
function isCasePrefix(words) {
  let k = 0;
  while (k < words.length) {
    const w = words[k++];
    if (w === "time") {
      while (words[k] === "-p" || words[k] === "--") k++;
    } else if (w === "coproc") {
      // `coproc NOME case …` (#14812): o NOME só existe antes de comando
      // composto, e aqui a palavra seguinte é o `case`.
      if (k === words.length - 1 && typeof words[k] === "string" && SHELL_NAME_RE.test(words[k])) k++;
    } else if (!CASE_PREFIX_WORDS.has(w)) return false;
  }
  return true;
}

/**
 * Tokenizer de `shellEntries`, sem o tratamento de heredoc.
 *
 * `case … in … esac` (#14804): o `)` que fecha o padrão de um ramo (`a)`,
 * `a|b)`, `*)`, `(a)` com o `(` opcional) não é fim de subshell. Antes ele
 * virava `{ type: "close" }`, e em `(cd ../wt; case x in a) git commit;;
 * esac)` o `commitTargetDirs` desempilhava o `cd` antes do commit, que era
 * julgado no diretório de partida (lado de liberar). Aqui uma pilha de
 * contexto (`ctx`) acompanha subshells e `case`: dentro de um `case`, as
 * palavras do padrão são descartadas (o padrão só é comparado, nunca roda),
 * o `(` opcional antes dele é pulado, o `|` separa alternativas sem virar
 * pipe e o `)` final só fecha o segmento. `;;`, `;&` e `;;&` voltam ao
 * padrão; `esac` na posição de comando (ou no lugar do padrão) fecha o
 * `case`. Parênteses dentro do padrão (`@(a|b))`, extglob) são contados para
 * o `)` deles não fechar o padrão. Um `)` no corpo de um `case` sem `esac`
 * (comando malformado) fecha o `case` e a subshell que o contém, como o
 * tokenizador fazia antes. `case`, `in` e `esac` entre aspas ou com escape
 * são palavras comuns, como no bash.
 *
 * Substituição por crase e `$( … )` entre aspas duplas (#14807), com
 * `expandSubst`: o bash executa o comando de dentro (`` echo `git commit` ``,
 * `echo "$(git commit)"`, `` case `git commit` in … ``), então o conteúdo é
 * tokenizado à parte (recursão) e entra como subshell (`open` … `close`)
 * logo ANTES do segmento que a contém: roda antes dele, herda o diretório
 * corrente e um `cd` de dentro não vaza. A palavra de fora guarda o texto cru
 * (com `$`/crase), e `commitTargetDirs` não resolve diretório com eles.
 * Aspas simples (`'$(x)'`, `` '`x`' ``) e `\$(`/`` \` `` não expandem. O
 * `$( … )` sem aspas (#14812) também entra assim quando colado a uma palavra
 * fora do padrão de `case`; sem fim achado, e no padrão, segue o caminho de
 * antes (corta o segmento no `(`).
 * `expandSubst` fica desligado no `keepShellHeredocBodies`, que procura o
 * pipeline do marcador de heredoc e não deve ver segmentos intercalados.
 * `level` conta as recursões de substituição: a partir de `MAX_SUBST_DEPTH`
 * a expansão para (o `$(` sem aspas volta a cortar o segmento no `(`, e o
 * de dentro de aspas fica só na palavra), sem estourar a pilha.
 */
function tokenizeShell(command, expandSubst = false, level = 0) {
  if (level >= MAX_SUBST_DEPTH) expandSubst = false;
  const entries = [];
  /** Entradas das substituições do segmento corrente, emitidas antes dele. */
  let pending = [];
  const addSubst = (inner) => {
    pending.push({ type: "open" }, ...tokenizeShell(inner, true, level + 1), { type: "close" });
  };
  const memo = new Map();
  const skipSubst = (at) => skipCommandSubst(command, at, 0, memo);
  let words = [];
  let word = "";
  let inWord = false;
  let wordQuoted = false;
  /** Pilha de `{ type: "paren" }` e `{ type: "case", state, patternWords, depth }`;
   * `state` é `subject` (espera a palavra), `in`, `pattern` ou `body`. */
  const ctx = [];
  const top = () => ctx[ctx.length - 1];
  /** Índice do último `$` sem aspas nem escape, para reconhecer `$(` no padrão. */
  let rawDollarAt = -1;
  /** Um `${` sem `}` já foi visto: os seguintes não são varridos de novo. */
  let paramUnclosed = false;
  const pushWord = () => {
    if (!inWord) {
      word = "";
      wordQuoted = false;
      return;
    }
    const w = word;
    const bare = !wordQuoted;
    word = "";
    inWord = false;
    wordQuoted = false;
    const t = top();
    if (t?.type === "case") {
      if (t.state === "subject") {
        t.state = "in";
        words.push(w);
        return;
      }
      if (t.state === "in") {
        t.state = "pattern";
        t.patternWords = 0;
        t.depth = 0;
        words.push(w);
        return;
      }
      if (t.state === "pattern") {
        if (bare && w === "esac" && t.patternWords === 0 && t.depth === 0) {
          ctx.pop();
          words.push(w);
          return;
        }
        // Palavra do padrão: só é comparada, nunca vira comando.
        t.patternWords++;
        return;
      }
      if (bare && w === "esac" && words.length === 0) {
        ctx.pop();
        words.push(w);
        return;
      }
    }
    words.push(w);
    if (bare && w === "case" && isCasePrefix(words.slice(0, -1))) {
      ctx.push({ type: "case", state: "subject", patternWords: 0, depth: 0 });
    }
  };
  const pushSeg = (sep = "") => {
    pushWord();
    if (pending.length > 0) {
      entries.push(...pending);
      pending = [];
    }
    if (words.length > 0) entries.push({ type: "seg", words, sep });
    words = [];
  };
  const n = command.length;
  let i = 0;
  while (i < n) {
    const ch = command[i];
    const next = command[i + 1];
    if (ch === "\\" && i + 1 < n) {
      if (next !== "\n") {
        word += next;
        inWord = true;
        wordQuoted = true;
      }
      i += 2;
      continue;
    }
    if (ch === "$" && next === "$") {
      // `$$` (PID): o 2º `$` não abre `$'…'` (#14876, review da PR #14883).
      word += "$$";
      inWord = true;
      rawDollarAt = i + 1;
      i += 2;
      continue;
    }
    if (ch === "$" && next === "'") {
      wordQuoted = true;
      let j = i + 2;
      while (j < n && command[j] !== "'") {
        if (command[j] === "\\" && j + 1 < n) {
          word += command[j + 1];
          j += 2;
          continue;
        }
        word += command[j];
        j++;
      }
      inWord = true;
      i = j + 1;
      continue;
    }
    if (ch === "'") {
      wordQuoted = true;
      let j = i + 1;
      while (j < n && command[j] !== "'") word += command[j++];
      inWord = true;
      i = j + 1;
      continue;
    }
    if (ch === '"') {
      wordQuoted = true;
      let j = i + 1;
      while (j < n && command[j] !== '"') {
        if (command[j] === "\\" && j + 1 < n && '"\\$`'.includes(command[j + 1])) {
          word += command[j + 1];
          j += 2;
          continue;
        }
        if (expandSubst && command[j] === "$" && command[j + 1] === "(") {
          const end = skipSubst(j + 2);
          if (end !== -1) {
            addSubst(command.slice(j + 2, end - 1));
            word += command.slice(j, end);
            j = end;
            continue;
          }
        }
        if (expandSubst && command[j] === "`") {
          const end = skipBacktick(command, j + 1);
          if (end !== -1) {
            addSubst(backtickBody(command.slice(j + 1, end), true));
            word += command.slice(j, end + 1);
            j = end + 1;
            continue;
          }
        }
        if (expandSubst && command[j] === "$" && command[j + 1] === "{" && !paramUnclosed) {
          // `"${y:-"'"}$(git commit)'"` (#14907): o `"` de dentro do `${`
          // abre outra string e não fecha esta. O `'…'` delimita como aspa
          // e o `$( … )` de dentro dele é reportado (`inDq`, #14908 F2).
          // Sem `}`, segue o caminho de antes, sem nova varredura.
          const found = [];
          const end = skipParamExpansion(command, j + 2, 0, memo, (kind, a, b) => found.push([kind, a, b]), true);
          if (end === -1) paramUnclosed = true;
          else {
            for (const [kind, a, b] of found) {
              addSubst(kind === "$(" ? command.slice(a, b) : backtickBody(command.slice(a, b), kind === '"`'));
            }
            word += command.slice(j, end);
            j = end;
            continue;
          }
        }
        word += command[j];
        j++;
      }
      inWord = true;
      i = j + 1;
      continue;
    }
    if (expandSubst && ch === "`") {
      const end = skipBacktick(command, i + 1);
      if (end !== -1) {
        addSubst(backtickBody(command.slice(i + 1, end), false));
        word += command.slice(i, end + 1);
        inWord = true;
        wordQuoted = true;
        i = end + 1;
        continue;
      }
    }
    if (ch === "$" && next === "{" && !paramUnclosed) {
      // `${x#)}`, `${x:-)}` (#14870): a expansão de parâmetro inteira é uma
      // parte da palavra, e o `)` de dentro não fecha subshell. Com
      // `expandSubst`, `$( … )` e crase de dentro (`${x:-$(git commit)}`)
      // entram como subshell, como fora dela. Sem `}` (erro de sintaxe no
      // bash), o `${` e os seguintes voltam ao caminho de antes, sem nova
      // varredura até o fim (custo linear).
      const found = [];
      const end = skipParamExpansion(command, i + 2, 0, memo, expandSubst ? (kind, a, b) => found.push([kind, a, b]) : null);
      if (end === -1) paramUnclosed = true;
      else {
        for (const [kind, a, b] of found) {
          addSubst(kind === "$(" ? command.slice(a, b) : backtickBody(command.slice(a, b), kind === '"`'));
        }
        word += command.slice(i, end);
        inWord = true;
        i = end;
        continue;
      }
    }
    if (ch === "#" && !inWord) {
      // Comentário (#14870): vai até o fim da linha, e um `)` ou `;` de
      // dentro não é operador. `#` no meio da palavra (`$#`, `a#b`) é texto.
      const nl = command.indexOf("\n", i);
      i = nl === -1 ? n : nl;
      continue;
    }
    // `&` de redirecionamento: `2>&1`/`>&2`/`<&3` (depois de `>`/`<`) e `&>arq`.
    if (ch === "&" && ((inWord && /[<>]$/.test(word)) || next === ">")) {
      word += ch;
      inWord = true;
      i++;
      continue;
    }
    // `esac` colado a um operador (`esac|git`, `esac;;`, #14812): fecha o
    // `case` ANTES de o contexto do operador ser lido. Sem isso o `|` virava
    // alternativa de padrão e o `;;` de um `case` de fora não era visto.
    if (inWord && !wordQuoted && word === "esac" && "|&;()\n".includes(ch)) pushWord();
    const t = top();
    const inPattern = t?.type === "case" && t.state === "pattern";
    if (inPattern && ch === "|") {
      // `a|b)`: alternativa do padrão, não pipe.
      pushWord();
      i++;
      continue;
    }
    if (inPattern && ch === "(" && rawDollarAt === i - 1) {
      // `$( … )` no padrão: o bash expande o padrão, e os comandos de dentro
      // rodam. Abre a substituição como fora do `case`; a palavra do padrão
      // até o `$` é descartada (conta em `patternWords`), e o `)` que fecha a
      // substituição volta ao estado de padrão.
      pushSeg(ch);
      ctx.push({ type: "paren" });
      entries.push({ type: "open" });
      i++;
      continue;
    }
    if (inPattern && ch === "(") {
      // `(a)`: o `(` opcional antes do padrão é pulado; dentro do padrão
      // (`@(a|b)`, extglob) ele é texto e conta para o `)` correspondente.
      if (inWord || t.patternWords > 0 || t.depth > 0) {
        t.depth++;
        word += ch;
        inWord = true;
      }
      i++;
      continue;
    }
    if (inPattern && ch === ")") {
      if (t.depth > 0) {
        t.depth--;
        word += ch;
        inWord = true;
        i++;
        continue;
      }
      pushWord();
      if (top() === t) {
        // Fim do padrão: só separa, sem desempilhar subshell.
        pushSeg(ch);
        t.state = "body";
        i++;
        continue;
      }
      // `esac)`: o `esac` fechou o `case`, e este `)` é de subshell (abaixo).
    }
    if (ch === ";" && t?.type === "case" && t.state === "body" && (next === ";" || next === "&")) {
      // `;;`, `;&`, `;;&`: fim do ramo, volta ao padrão.
      pushSeg(ch);
      i += 2;
      if (next === ";" && command[i] === "&") i++;
      t.state = "pattern";
      t.patternWords = 0;
      t.depth = 0;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && (next === "|" || next === "&"))) {
      pushSeg(ch === "&" ? "&&" : next === "|" ? "||" : "|");
      i += 2;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
      pushSeg(ch);
      i++;
      continue;
    }
    if (expandSubst && ch === "(" && inWord && rawDollarAt === i - 1 && next !== "(") {
      // `$( … )` sem aspas (#14812): como entre aspas, o conteúdo entra como
      // subshell antes do segmento, e a palavra fica com o texto cru. Antes o
      // `(` cortava o segmento: em `git -C $(pwd) commit` o git ficava sem
      // subcomando e o commit passava sem checagem. Agora o `-C` com `$` é
      // alvo indeterminado e volta ao `baseCwd` (`commitTargetDirs`), como
      // `-C "$(pwd)"` e `-C "$VAR"`. `$((…))` (aritmética) segue o caminho
      // de baixo.
      const end = skipSubst(i + 1);
      if (end !== -1) {
        addSubst(command.slice(i + 1, end - 1));
        word += command.slice(i, end);
        i = end;
        continue;
      }
    }
    if (ch === "(" || ch === ")") {
      pushSeg(ch);
      if (ch === "(") ctx.push({ type: "paren" });
      else {
        // `case` sem `esac` antes do `)`: este só pode fechar a subshell de fora.
        while (top()?.type === "case") ctx.pop();
        ctx.pop();
      }
      entries.push({ type: ch === "(" ? "open" : "close" });
      i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      pushWord();
      i++;
      continue;
    }
    if (ch === "$") rawDollarAt = i;
    word += ch;
    inWord = true;
    i++;
  }
  pushSeg();
  return entries;
}

/** Atribuição de variável antes do comando (`GIT_AUTHOR_NAME=x git commit`). */
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Palavras reservadas de controle de fluxo que, na posição de comando, abrem
 * uma lista de comandos (#14801): o que vem depois delas volta à posição de
 * comando. `if git commit; then …; fi`, `while ! git commit; do …; done`,
 * `until X=1 git -C ../wt commit; do …; done`, `for i in 1; do git commit;
 * done`: o tokenizador corta em `;`/newline, e cada segmento começa com uma
 * delas. `fi`/`done`/`esac` não entram: depois delas só vem separador ou
 * redirecionamento, nunca comando.
 */
const LIST_OPENING_RESERVED = new Set(["if", "then", "elif", "else", "while", "until", "do"]);

/** Nome de variável do bash (o NOME de `for NOME`/`select NOME`/`coproc NOME`). */
const SHELL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Opções globais do git que consomem o argumento seguinte (`-C dir`, `-c k=v`). */
const GIT_GLOBAL_OPTS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

/**
 * Wrappers LOCAIS que rodam o comando seguinte na mesma máquina (#14626):
 * `nohup git -C <wt> commit`, `timeout 300 git …`, `sudo -u x git …`. É o
 * subconjunto local de `SHELL_WRAPPER_BINS`: `ssh`, `docker`, `podman`,
 * `kubectl` e `wsl` rodam o git em outro host/contêiner (o worktree reivindicado
 * não é o dele) e `script` recebe o comando como string (`-c "…"`), então
 * ficam de fora. Para cada um: as opções curtas e longas que consomem a
 * palavra seguinte, as que trocam o diretório (`sudo -D dir`, entra como
 * `-C` do git) e quantos operandos vêm antes do comando (`timeout DURAÇÃO`).
 */
const LOCAL_GIT_WRAPPERS = new Map([
  ["nohup", { short: "", long: [], chdirShort: "", chdirLong: [], operands: 0 }],
  ["nice", { short: "n", long: ["--adjustment"], chdirShort: "", chdirLong: [], operands: 0 }],
  ["timeout", { short: "sk", long: ["--signal", "--kill-after"], chdirShort: "", chdirLong: [], operands: 1 }],
  // #14794: `time` é palavra reservada do bash (prefixa o pipeline, não é um
  // programa que faz execvp do argumento), então `time X=1 git commit` é
  // atribuição de verdade e o git RODA. `/usr/bin/time` e `time` no meio de
  // outro wrapper (`nohup time X=1 git`) executariam `X=1`, mas o guard não
  // separa a palavra reservada do binário e fica do lado conservador (conta
  // como commit).
  [
    "time",
    { short: "fo", long: ["--format", "--output"], chdirShort: "", chdirLong: [], operands: 0, assignmentsBeforeCommand: true },
  ],
  ["stdbuf", { short: "ioe", long: ["--input", "--output", "--error"], chdirShort: "", chdirLong: [], operands: 0 }],
  ["setsid", { short: "", long: [], chdirShort: "", chdirLong: [], operands: 0 }],
  ["exec", { short: "a", long: [], chdirShort: "", chdirLong: [], operands: 0 }],
  [
    "sudo",
    {
      // getopt do sudo 1.9 (`parse_args.c`): "+Aa:BbC:c:D:Eeg:Hh::iKklNnPp:R:r:SsT:t:U:u:Vv".
      // `-c class` e `-a type` levam valor (#14631). `-h` tem valor OPCIONAL
      // (`-hhost` colado). Caso especial do `case 'h'` (`got_host_flag`): a palavra
      // EXATAMENTE `-h` seguida de palavra que não começa com `-` e não é `NOME=valor`
      // consome essa palavra como host (`sudo -h foo git …` roda o git);
      // `sudo -h` no fim é o help.
      short: "aucgpCrtUTRD",
      optionalShort: "h",
      optionalSeparate: "-h",
      // Longas SEM valor: entram só para resolver abreviação (getopt_long aceita
      // prefixo único; nome exato vence, `--login` não é `--login-class`).
      longNoValue: [
        "--askpass",
        "--background",
        "--bell",
        "--preserve-env",
        "--edit",
        "--set-home",
        "--help",
        "--login",
        "--remove-timestamp",
        "--reset-timestamp",
        "--list",
        "--non-interactive",
        "--preserve-groups",
        "--stdin",
        "--shell",
        "--version",
        "--validate",
      ],
      long: [
        "--user",
        "--group",
        "--prompt",
        "--close-from",
        "--host",
        "--role",
        "--type",
        "--other-user",
        "--command-timeout",
        "--chroot",
        "--chdir",
        "--login-class",
        "--auth-type",
      ],
      chdirShort: "D",
      chdirLong: ["--chdir"],
      operands: 0,
      // #14674: no laço do `parse_args.c`, palavra que o getopt não lê como
      // opção, não começa com `/` e tem `=` (`is_envar`) entra no ambiente, e
      // a leitura de opções continua (`sudo X=1 -c x git …`, `sudo a-b=1 git …`).
      // Depois de `--` isso acaba (`got_end_of_args`).
      envAssignments: true,
    },
  ],
  ["doas", { short: "auC", long: [], chdirShort: "", chdirLong: [], operands: 0 }],
]);

/**
 * Nome canônico de uma opção longa (#14631): exato vence; senão, prefixo único
 * entre `long` e `longNoValue` (abreviação do getopt_long, `--us root`). Sem
 * `longNoValue` no spec, ou prefixo ambíguo/desconhecido, devolve o nome como veio.
 */
function resolveLongOption(spec, name) {
  if (!spec.longNoValue) return name;
  const all = [...spec.long, ...spec.longNoValue];
  if (all.includes(name)) return name;
  const matches = all.filter((opt) => opt.startsWith(name));
  return matches.length === 1 ? matches[0] : name;
}

/**
 * Pula o wrapper local em `words[start]` (com as opções e operandos dele) e
 * devolve o índice do comando repassado; os diretórios de `sudo -D` vão para
 * `cDirs`. `-1` quando `words[start]` não é wrapper local. Cacho de opções
 * curtas segue o getopt: `-n10`/`-sKILL` trazem o valor colado, `-nu root`
 * consome a palavra seguinte só na última letra.
 */
function skipLocalGitWrapper(words, start, cDirs) {
  const spec = LOCAL_GIT_WRAPPERS.get(binName(words[start]));
  if (!spec) return -1;
  // `is_envar` do sudo (#14674): sem `/` inicial e com `=`. Só vale para palavra
  // que o getopt não leu como opção, por isso o teste do `-` vem antes no laço.
  const isEnvAssignment = (w) =>
    spec.envAssignments === true && typeof w === "string" && !w.startsWith("/") && w.includes("=");
  let i = start + 1;
  while (i < words.length && typeof words[i] === "string") {
    const w = words[i];
    if (!w.startsWith("-") || w === "-") {
      if (isEnvAssignment(w)) {
        i++;
        continue;
      }
      break;
    }
    if (w === "--") {
      i++;
      break;
    }
    if (w.startsWith("--")) {
      const eq = w.indexOf("=");
      const name = resolveLongOption(spec, eq > 0 ? w.slice(0, eq) : w);
      let value = eq > 0 ? w.slice(eq + 1) : undefined;
      if (eq < 0 && spec.long.includes(name)) {
        value = words[i + 1];
        i++;
      }
      if (spec.chdirLong.includes(name) && typeof value === "string") cDirs.push(value);
      i++;
      continue;
    }
    if (spec.optionalSeparate === w) {
      const next = words[i + 1];
      const nextIsEnv = spec.envAssignments ? isEnvAssignment(next) : ASSIGNMENT_RE.test(next);
      if (typeof next === "string" && !next.startsWith("-") && !nextIsEnv) i++;
      i++;
      continue;
    }
    for (let j = 1; j < w.length; j++) {
      const letter = w[j];
      // Valor opcional (getopt `h::`): o resto do cacho é o valor, nunca a palavra seguinte.
      if (spec.optionalShort && spec.optionalShort.includes(letter)) break;
      if (!spec.short.includes(letter)) continue;
      let value;
      if (j + 1 < w.length) value = w.slice(j + 1);
      else {
        value = words[i + 1];
        i++;
      }
      if (letter === spec.chdirShort && typeof value === "string") cDirs.push(value);
      break;
    }
    i++;
  }
  return i + spec.operands;
}

/**
 * Lê uma invocação do git a partir das palavras de um comando simples
 * (#14321): pula as opções globais antes do subcomando (`-C <dir>`,
 * `-c chave=valor`, `--git-dir`, `--no-pager`, `--git-dir=x`…) e devolve o
 * subcomando, os `-C` na ordem e o `--work-tree`. `null` se não é git.
 * Até o #14321 o guard exigia `tokens[1] === "commit"`, e `git -C <wt>
 * commit` passava direto.
 *
 * Antes do binário pula atribuições `NOME=valor`, `env` (com `-i`, `-u NOME`,
 * `--unset=…`; o `-C dir`/`--chdir` do env entra como primeiro `-C`) e
 * `command [-p]`. O binário vale pelo basename (`/usr/bin/git`,
 * `C:\...\git.exe`). Depois de `--` de `npx`/`tsx`/`publica-phase.ts run`
 * (#14611) o git repassado também conta, e os wrappers locais
 * (`LOCAL_GIT_WRAPPERS`: `nohup`, `nice`, `timeout`, `time`, `stdbuf`,
 * `setsid`, `exec`, `sudo`, `doas`) são pulados antes e depois do `--`
 * (#14626). Fora de escopo, declarado: `bash -c "git commit"`, `env -S`,
 * `xargs`, `ssh`/`docker`/`wsl` e afins (devolve `null`, o guard não vê o commit).
 *
 * `forwardedArgv` marca o argv repassado depois do `--` de um lançador: ali
 * não há shell, então `!`/`coproc` são o nome do programa, nunca palavra
 * reservada (#14798).
 */
export function parseGitInvocation(words, forwardedArgv = false) {
  if (!Array.isArray(words) || words.length === 0) return null;
  const cDirs = [];
  let start = 0;
  // #14798: `!` e `coproc` são palavras reservadas só na posição de comando
  // (início do pipeline, depois de `{`, de outra reservada ou de `time`). Ali
  // não executam nada: `! X=1 git commit` e `coproc X=1 git commit` têm
  // `X=1` como atribuição de verdade e o git RODA. Fora dessa posição (`X=1 !
  // git`, `nohup ! git`, `echo !`) o `!` é palavra comum e cai no fluxo normal.
  let atCommandPosition = !forwardedArgv;
  for (;;) {
    const w = words[start];
    if (atCommandPosition && w === "!") {
      start++;
      continue;
    }
    if (atCommandPosition && w === "coproc") {
      start++;
      // Forma composta `coproc NOME { …; }`: o NOME só existe antes de comando
      // composto. Na forma simples (`coproc git commit`) a 1ª palavra já é o
      // comando. `coproc NOME ( … )` não precisa disso: o `(` abre outra
      // entrada no tokenizador e o git dentro dela é lido sozinho.
      if (typeof words[start] === "string" && SHELL_NAME_RE.test(words[start]) && words[start + 1] === "{") {
        start++;
      }
      continue;
    }
    // #14801: `if`/`then`/`elif`/`else`/`while`/`until`/`do` na posição de
    // comando são palavras reservadas e deixam a seguinte na mesma posição
    // (`if ! X=1 git commit` roda o git). Fora dela são palavras comuns:
    // `echo if git commit` e `X=1 if git commit` (o bash executa `if`) não
    // são commit.
    if (atCommandPosition && LIST_OPENING_RESERVED.has(w)) {
      start++;
      continue;
    }
    // `for NOME in palavras` / `select NOME in palavras` (#14801): a lista
    // depois do `in` vai até o `;`/newline e não é comando. Sem `in`, a forma
    // `for NOME do git commit; done` é válida e o `do` abre a lista de
    // comandos. `for ((…))` não passa aqui: o `(` abre outra entrada no
    // tokenizador e o `do` chega no segmento seguinte.
    if (atCommandPosition && (w === "for" || w === "select")) {
      if (typeof words[start + 1] === "string" && SHELL_NAME_RE.test(words[start + 1]) && words[start + 2] === "do") {
        start += 3;
        continue;
      }
      return null;
    }
    // `case PALAVRA in` (#14801): a palavra é só comparada. Os padrões e os
    // comandos de cada ramo chegam em segmentos próprios (o `)` e o `;;`
    // cortam no tokenizador), então o git de um ramo é lido sozinho.
    if (atCommandPosition && w === "case") return null;
    // `{ git commit; }`: a chave do agrupamento é palavra própria no bash.
    if (w === "{" || w === "}") {
      start++;
      continue;
    }
    if (typeof w === "string" && ASSIGNMENT_RE.test(w)) {
      atCommandPosition = false;
      start++;
      continue;
    }
    const wasAtCommandPosition = atCommandPosition;
    atCommandPosition = false;
    if (w === "command") {
      start++;
      while (words[start] === "-p") start++;
      continue;
    }
    if (w === "env") {
      start++;
      while (typeof words[start] === "string" && words[start].startsWith("-")) {
        const opt = words[start];
        if (opt === "-u" || opt === "--unset") start += 2;
        else if (opt === "-C" || opt === "--chdir") {
          if (typeof words[start + 1] === "string") cDirs.push(words[start + 1]);
          start += 2;
        } else if (opt.startsWith("--chdir=")) {
          cDirs.push(opt.slice("--chdir=".length));
          start++;
        } else if (opt === "-S" || opt.startsWith("--split-string")) return null;
        else start++;
      }
      continue;
    }
    // #14626: `nohup git …`, `timeout 300 git …`, `sudo -u x git …`, aqui e
    // depois do `--` de um lançador (a recursão abaixo passa por este laço).
    const next = skipLocalGitWrapper(words, start, cDirs);
    if (next !== -1) {
      // #14781/#14794: `NOME=valor` logo depois de um wrapper é o COMANDO que
      // ele executa (execvp de `X=1`), então nenhum git roda. Vale para os
      // wrappers que são programas: `nohup`, `nice`, `timeout N`, `stdbuf`,
      // `setsid`, `doas` (`nohup: failed to run command 'X=1'`) e o builtin
      // `exec` (`exec X=1 git` sai `exec: X=1: not found`: atribuição só é
      // lida antes do nome do comando, e o nome aqui é `exec`). No `sudo` o
      // laço já consumiu toda atribuição antes do `--`; a que sobra veio
      // depois dele (`sudo -- X=1 git commit` executa `X=1`). Exceção: `time`
      // (`assignmentsBeforeCommand`), palavra reservada do bash, em que
      // `time X=1 git commit` é atribuição de verdade e o git roda.
      const spec = LOCAL_GIT_WRAPPERS.get(binName(words[start]));
      if (!spec.assignmentsBeforeCommand && typeof words[next] === "string" && ASSIGNMENT_RE.test(words[next])) {
        return null;
      }
      // `time ! git commit` (#14798): a palavra reservada `time` deixa a
      // seguinte na posição de comando. Só a palavra nua, e só se ela mesma
      // estava nessa posição (`nohup time` é o binário).
      if (wasAtCommandPosition && w === "time") atCommandPosition = true;
      start = next;
      continue;
    }
    break;
  }
  const bin = words[start]?.split(/[\\/]/).pop()?.toLowerCase();
  if (bin !== "git" && bin !== "git.exe") {
    // #14611: `npx tsx scripts/publica-phase.ts run … -- git -C ../wt commit`
    // roda o `git` direto, sem shell. O comando depois do `--` de um
    // lançador conhecido (`runsArgvAfterDoubleDash`, #14582) é lido de novo,
    // inteiro (`npx -- tsx … run … -- git` chega ao `--` de dentro pela
    // recursão). O `-C` do `env` antes do lançador vale para o git filho.
    // Só o PRIMEIRO `--` (#14626): um `--` posterior é argumento do comando
    // repassado (`-- echo -- git commit` não roda git), e reler cada `--`
    // deixava o custo exponencial numa cadeia de lançadores.
    // `forwardedArgvStart` pula `--` consecutivos (`-- -- git`) e o `--` de
    // opções do lançador (`npx tsx -- scripts/x.ts -- git`).
    if (!runsArgvAfterDoubleDash(words, start)) return null;
    const inner = parseGitInvocation(words.slice(forwardedArgvStart(words, start)), true);
    return inner ? { ...inner, cDirs: [...cDirs, ...inner.cDirs] } : null;
  }
  let workTree = null;
  let i = start + 1;
  while (i < words.length && words[i].startsWith("-")) {
    const w = words[i];
    const eq = w.indexOf("=");
    const name = w.startsWith("--") && eq > 0 ? w.slice(0, eq) : w;
    if (GIT_GLOBAL_OPTS_WITH_VALUE.has(name)) {
      let value;
      if (name !== w) value = w.slice(eq + 1);
      else {
        value = words[i + 1];
        i++;
      }
      if (name === "-C" && typeof value === "string") cDirs.push(value);
      if (name === "--work-tree" && typeof value === "string") workTree = value;
    }
    i++;
  }
  const sub = words[i];
  return { subcommand: typeof sub === "string" ? sub.toLowerCase() : null, cDirs, workTree };
}

/** `true` quando `tokens` é um segmento `git commit` real (token exato, não
 * substring de outro subcomando como `git commit-graph`), com ou sem opções
 * globais antes do subcomando (#14321). */
export function isGitCommitCommand(tokens) {
  return parseGitInvocation(tokens)?.subcommand === "commit";
}

/** `true` se as entradas têm algum segmento `git commit`. */
function entriesHaveGitCommit(entries) {
  return entries.some((e) => e.type === "seg" && isGitCommitCommand(e.words));
}

/**
 * `true` se `command` contém algum `git commit` como comando real.
 *
 * #14909: duas leituras, e basta uma achar o commit. A 1ª é a AST do
 * `unbash` (`parserEntries`), que lê a gramática do bash; a 2ª é o
 * tokenizador próprio (`shellEntries`), o caminho de antes. O tokenizador
 * segue rodando como segunda opinião, não só quando o import falha: o
 * parser pode ler errado, SEM reportar erro, formas que o bash aceita (o
 * 4.0.3 fazia isso com `$(echo ${y#)}; git commit)` e `time -p -- case …`).
 * Com as duas, a troca para o parser nunca deixa passar um commit que o
 * tokenizador já via.
 */
export function commandHasGitCommit(command) {
  const ast = parserEntries(command);
  if (ast !== null && entriesHaveGitCommit(ast)) return true;
  return entriesHaveGitCommit(wholeCommandShellEntries(command));
}

/** Caminho como o shell o entenderia: `~` expandido, `/c/...` do Git Bash. */
function shellPath(p, platform) {
  let out = p;
  if (out === "~" || out.startsWith("~/")) out = homedir() + out.slice(1);
  return normalizeMsysPath(out, platform);
}

/**
 * Diretório em que cada `git commit` do comando de fato roda (#14321), na
 * ordem: parte de `baseCwd` (o `payload.cwd`), aplica os `cd`/`pushd` da
 * cadeia (escopados a subshell `( … )`), depois os `-C` do próprio git (cada
 * um relativo ao anterior, como o git faz) e por fim o `--work-tree`. Antes
 * o guard julgava `cd <wt> && git commit` pelo `payload.cwd`, que é o
 * diretório de ANTES do `cd`: o `PreToolUse` dispara antes do comando rodar.
 *
 * Diretório que não dá para saber estaticamente volta ao `baseCwd`, nunca
 * ao último resolvido: `cd -`, `cd`/`-C` com `$VAR`, `$(...)` ou crase,
 * `popd`, `pushd` sem argumento, caminho que o Node não resolve, e o fim de
 * um comando mandado para o fundo com `&` simples (o `cd` de um job em
 * background não muda o diretório do resto da cadeia). Não é só fail-open:
 * seguir no último resolvido julgaria o commit num worktree em que ele não
 * roda e poderia NEGAR um commit legítimo por aproximação. Voltar ao
 * `baseCwd` repete o comportamento de antes do #14321 para esses casos.
 * `cd` sem argumento vai para o home, como no shell.
 */
export function commitTargetDirs(command, baseCwd, platform = process.platform) {
  // #14909: os diretórios das duas leituras (AST e tokenizador, ver
  // `commandHasGitCommit`). A lista da AST, mais cada diretório do
  // tokenizador que ela não tem (contado com repetição): onde as duas
  // concordam (o caso comum) o resultado é o de uma só; onde discordam, o
  // hook checa os dois, e a troca para o parser nunca checa menos do que o
  // tokenizador checava.
  const tok = entriesTargetDirs(wholeCommandShellEntries(command), baseCwd, platform);
  const astEntries = parserEntries(command);
  if (astEntries === null) return tok;
  const ast = entriesTargetDirs(astEntries, baseCwd, platform);
  const out = [...ast];
  const remaining = new Map();
  for (const d of ast) remaining.set(d, (remaining.get(d) ?? 0) + 1);
  for (const d of tok) {
    const n = remaining.get(d) ?? 0;
    if (n > 0) remaining.set(d, n - 1);
    else out.push(d);
  }
  return out;
}

/** `commitTargetDirs` sobre uma lista de entradas já lida. */
function entriesTargetDirs(entries, baseCwd, platform) {
  const out = [];
  let cwd = baseCwd;
  const stack = [];
  const resolveKnown = (from, p) => {
    if (p === "-" || /[$`]/.test(p)) return null;
    try {
      return resolvePath(from, shellPath(p, platform));
    } catch {
      return null;
    }
  };
  for (const entry of entries) {
    if (entry.type === "open") {
      stack.push(cwd);
      continue;
    }
    if (entry.type === "close") {
      if (stack.length > 0) cwd = stack.pop();
      continue;
    }
    const words = entry.words;
    let start = 0;
    // `! cd x` (#14798): a negação não abre subshell, o `cd` vale para o resto.
    // `if cd x; then git commit; fi` (#14801): o `if`/`while`/… também não
    // abre subshell, e o `cd` da condição vale para o corpo.
    while (words[start] === "{" || words[start] === "}" || words[start] === "!" || LIST_OPENING_RESERVED.has(words[start])) {
      start++;
    }
    const bin = words[start];
    if (bin === "cd" || bin === "pushd" || bin === "popd") {
      const target = words.slice(start + 1).find((w) => !w.startsWith("-") || w === "-");
      if (bin === "popd" || (bin === "pushd" && target === undefined)) cwd = baseCwd;
      else if (target === undefined) cwd = homedir();
      else cwd = resolveKnown(cwd, target) ?? baseCwd;
    } else {
      const inv = parseGitInvocation(words);
      if (inv?.subcommand === "commit") {
        let dir = cwd;
        for (const d of [...inv.cDirs, ...(inv.workTree ? [inv.workTree] : [])]) {
          if (d === "") continue;
          dir = resolveKnown(dir, d);
          if (dir === null) break;
        }
        out.push(dir ?? baseCwd);
      }
    }
    // Job em background: o que ele fez com o diretório não vale para o resto.
    if (entry.sep === "&") cwd = baseCwd;
  }
  return out;
}

/**
 * Raiz do worktree quando `git rev-parse --show-toplevel` falha ou estoura o
 * timeout (#14321). Antes o hook usava o `payload.cwd` cru, e a chave da
 * claim (hash do path) só batia se a grafia coincidisse com a do git. Aqui o
 * caminho é normalizado como o git o devolveria: `/c/...` do Git Bash vira
 * `C:/...`, `realpath` nativo dá a caixa real das pastas no Windows, a
 * subpasta sobe até o diretório que tem `.git` (o toplevel) e a letra do
 * drive fica maiúscula.
 */
export function fallbackCheckoutRoot(probeCwd, platform = process.platform) {
  let dir = resolvePath(normalizeMsysPath(probeCwd, platform));
  try {
    dir = realpathSync.native(dir);
  } catch {
    // diretório inexistente ou ilegível: segue com o resolvido
  }
  for (let cur = dir; ; ) {
    if (existsSync(join(cur, ".git"))) {
      dir = cur;
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (platform === "win32") dir = dir.replace(/^([a-z]):/, (_m, d) => `${d.toUpperCase()}:`);
  return dir;
}

/** Duplicado de `isLinkedWorktree` dos hooks irmãos. */
function statIsDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function isLinkedWorktree(startDir) {
  try {
    const gitPath = join(startDir, ".git");
    if (!existsSync(gitPath)) return false;
    return !statIsDirectory(gitPath);
  } catch {
    return false;
  }
}

export function sessionsDir(repoRoot) {
  return join(repoRoot, "data", "sessions");
}

/**
 * Cópia self-contained de `worktreeClaimKey`/`worktreeClaimFilePath`
 * (`scripts/lib/session-registry.ts`, #7892) — a chave do arquivo
 * autoritativo de claim é um hash estável do path normalizado. Duplicado
 * (não importado) pela mesma razão documentada no topo do arquivo: hooks
 * self-contained não importam `.ts`.
 */
function worktreeClaimKey(path) {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
  return createHash("sha256").update(normalized).digest("hex").slice(0, 20);
}

/** Espera antes da 2ª leitura do arquivo de claim (#14321). */
const CLAIM_READ_RETRY_MS = 50;

/** Espera síncrona: `Atomics.wait` num buffer que ninguém notifica. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Linha de aviso no stderr; nunca lança (o hook é fail-open). */
function warnStderr(line) {
  try {
    process.stderr.write(`${line}\n`);
  } catch {
    // stderr fechado: nada a fazer
  }
}

function worktreeClaimFilePath(repoRoot, path) {
  return join(repoRoot, "data", "sessions", ".worktree-claims", `${worktreeClaimKey(path)}.json`);
}

/**
 * Lê o registro autoritativo de claim (`data/sessions/.worktree-claims/
 * <hash>.json`, gravado por `session-registry.ts` `claimWorktree`) para
 * `checkoutRoot`. Devolve o record parseado (`{ path, sessionId, branch,
 * claimed_at, expires_at }`) quando o arquivo existe e está vivo (`now` <
 * `expires_at`), ou `null` — arquivo ausente, malformado, ou claim expirada
 * (fail-open em todos os casos ambíguos).
 *
 * **#7903**: substitui a varredura de `data/sessions/*.json` (mirror) que
 * este hook usava antes — o mirror é last-writer-wins POR SESSÃO (uma
 * sessão que reivindica vários worktrees em sequência sobrescreve o próprio
 * mirror a cada claim novo), então uma claim antiga podia seguir viva no
 * arquivo autoritativo sem o mirror refletir isso. O arquivo indexado por
 * path é a fonte de verdade desde o #7892; ler só ele fecha esse
 * falso-negativo.
 */
export function readWorktreeClaimRecord(
  repoRoot,
  checkoutRoot,
  now = Date.now(),
  { read = (f) => readFileSync(f, "utf8"), sleep = sleepSync, warn = warnStderr } = {},
) {
  const claimFile = worktreeClaimFilePath(repoRoot, resolvePath(checkoutRoot));
  if (!existsSync(claimFile)) return null;
  let record;
  // #14321: EBUSY/EPERM do Drive (sync segurando o arquivo) ou escrita em
  // curso: 2ª tentativa depois de 50 ms. Persistindo, avisa no stderr antes
  // de liberar (fail-open, mas não em silêncio).
  for (let attempt = 1; ; attempt++) {
    try {
      record = JSON.parse(read(claimFile));
      break;
    } catch (e) {
      if (attempt >= 2 || !existsSync(claimFile)) {
        if (existsSync(claimFile)) {
          warn(
            `block-worktree-alien-commit: claim de worktree ilegível (${claimFile}): ${e?.message ?? e}; ` +
              "commit liberado sem checar a claim (fail-open, #14321)",
          );
        }
        return null;
      }
      sleep(CLAIM_READ_RETRY_MS);
    }
  }
  if (!record || typeof record !== "object") return null;
  const expiresAt = record.expires_at ?? record.expiresAt;
  if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt <= now) return null; // claim expirada
  return record;
}

/**
 * `session_id` de quem reivindica um worktree via `record` (já lido —
 * `readWorktreeClaimRecord`), quando é uma sessão DIFERENTE de
 * `callerSessionId`. `null` — sem claim viva, claim é da própria sessão, ou
 * estado ambíguo (fail-open). Variante que não faz I/O — usada pelo caminho
 * de runtime (que já leu `record` uma vez pra reusar no check de branch
 * também); `findConflictingClaimSessionId` abaixo é o wrapper que lê +
 * checa numa chamada só, mantido para os chamadores/testes existentes.
 */
export function findConflictingClaimSessionIdFromRecord(record, callerSessionId) {
  // Self-review (#7899 finding 8): sem `callerSessionId` não dá pra distinguir
  // "é a própria sessão" de "é outra sessão" — nunca sinalizar conflito nesse
  // estado (fail-open), senão o claim da PRÓPRIA sessão (bem provável de
  // existir, dado que o convencional é reivindicar o worktree antes de
  // trabalhar nele) seria lido como alheio.
  if (typeof callerSessionId !== "string" || callerSessionId === "") return null;
  if (!record) return null;
  // Mesma cadeia de fallback de `session-registry.ts` (`claimWorktree`:
  // `other.session_id ?? other.id ?? other.sessionId`) — um record que só
  // carrega `id` não pode ser silenciosamente pulado (falso-negativo,
  // #7899 finding 7, preservado na migração pro arquivo autoritativo).
  const recordSessionId = record.session_id ?? record.id ?? record.sessionId;
  if (typeof recordSessionId !== "string" || recordSessionId === "") return null;
  if (recordSessionId === callerSessionId) return null; // é a própria sessão
  return recordSessionId;
}

/**
 * `session_id` de quem reivindica `checkoutRoot` HOJE via o registro
 * autoritativo (`readWorktreeClaimRecord`), quando é uma sessão DIFERENTE
 * de `callerSessionId`. `null` — sem claim viva, claim é da própria sessão,
 * ou estado ambíguo (fail-open). Lê + checa numa chamada só; ver
 * `findConflictingClaimSessionIdFromRecord` para a variante sem I/O.
 */
export function findConflictingClaimSessionId(repoRoot, checkoutRoot, callerSessionId, now = Date.now()) {
  const record = readWorktreeClaimRecord(repoRoot, checkoutRoot, now);
  return findConflictingClaimSessionIdFromRecord(record, callerSessionId);
}

/**
 * #17536: com a máquina carregada o git passa do prazo de 1 s (59 de 428
 * chamadas com duas suítes em paralelo). Sem resposta dele, o mesmo dado sai
 * direto do disco: `.git` (pasta, ou arquivo `gitdir: X`) aponta o diretório
 * git do checkout, onde ficam `HEAD`, `commondir` e os marcadores de operação.
 * `null` quando não dá para ler.
 */
export function gitDirFromFs(checkoutRoot) {
  try {
    const dotGit = join(checkoutRoot, ".git");
    if (statSync(dotGit).isDirectory()) return dotGit;
    const m = /^gitdir: (.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
    return m ? resolvePath(checkoutRoot, m[1]) : null;
  } catch {
    return null;
  }
}

/** `git rev-parse --git-common-dir` de um worktree vinculado, pelo disco (#17536). */
function commonDirFromFs(checkoutRoot) {
  const gitDir = gitDirFromFs(checkoutRoot);
  if (!gitDir) return null;
  try {
    const rel = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    return rel ? resolvePath(gitDir, rel) : null;
  } catch {
    return null;
  }
}

/** `getHeadState` pelo disco (#17536). `.invalid` é o HEAD falso do reftable. */
function headStateFromFs(checkoutRoot) {
  const gitDir = gitDirFromFs(checkoutRoot);
  if (!gitDir) return { kind: "error" };
  try {
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const name = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1];
    if (name && name !== ".invalid") return { kind: "branch", name };
    if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)) return { kind: "detached" };
  } catch {
    // ilegível: cai no erro abaixo
  }
  return { kind: "error" };
}

/**
 * Estado do HEAD do worktree (`cwd: checkoutRoot`), separando os três casos
 * que o check de branch trata de forma diferente (#14214, review da PR #14303):
 * - `{ kind: "branch", name }`: HEAD numa branch;
 * - `{ kind: "detached" }`: `git rev-parse --abbrev-ref HEAD` devolveu o
 *   literal `"HEAD"` (rebase com conflito, bisect, cherry-pick, ou checkout
 *   destacado de propósito);
 * - `{ kind: "error" }`: nem o git (falha ou timeout) nem o disco responderam
 *   (#17536) — fail-open.
 */
export function getHeadState(checkoutRoot) {
  try {
    // windowsHide (#7959): sem isso, este `execFileSync("git", ...)` aloca
    // console próprio no Windows a cada `git commit` interceptado.
    const out = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: checkoutRoot,
      encoding: "utf8",
      timeout: 1000,
      windowsHide: true,
    }).trim();
    if (out === "") return headStateFromFs(checkoutRoot);
    if (out === "HEAD") return { kind: "detached" };
    return { kind: "branch", name: out };
  } catch {
    return headStateFromFs(checkoutRoot);
  }
}

/** Branch do HEAD atual do worktree, `null` em erro ou HEAD destacado. */
export function getHeadBranch(checkoutRoot) {
  const state = getHeadState(checkoutRoot);
  return state.kind === "branch" ? state.name : null;
}

/**
 * Marcadores de operação em curso que deixam o HEAD destacado de forma legítima.
 * `MERGE_HEAD`, `REVERT_HEAD` e `sequencer` entraram no #14321: um merge ou
 * revert com conflito sobre HEAD destacado (o `git revert`/`cherry-pick` de
 * vários commits grava o andamento em `sequencer/`) termina com um `git
 * commit` legítimo, o mesmo caso do rebase com conflito que já passava. Sem
 * eles o guard negaria esse commit com `BLOCK_REASON_DETACHED`.
 */
export const IN_PROGRESS_GIT_PATHS = Object.freeze([
  "rebase-merge",
  "rebase-apply",
  "CHERRY_PICK_HEAD",
  "BISECT_LOG",
  "MERGE_HEAD",
  "REVERT_HEAD",
  "sequencer",
]);

/**
 * `true` quando há rebase, cherry-pick, bisect, merge, revert ou sequencer em
 * curso no worktree (algum `git rev-parse --git-path X` existe). É o que libera o
 * commit com HEAD destacado: o commit do próprio rebase com conflito. Uma
 * chamada só ao git para todos os marcadores (#14321; eram 4). Falha do git,
 * ou saída com número de linhas diferente do de marcadores, procura os
 * marcadores no diretório git lido do disco (#17536); sem ele, conta como "em
 * curso" (fail-open) e chama `onUnverified`.
 */
export function hasOperationInProgress(checkoutRoot, onUnverified = () => {}) {
  let lines = null;
  try {
    lines = execFileSync("git", ["rev-parse", ...IN_PROGRESS_GIT_PATHS.flatMap((m) => ["--git-path", m])], {
      cwd: checkoutRoot,
      encoding: "utf8",
      timeout: 1000,
      windowsHide: true,
    })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "");
  } catch {
    // segue para o disco
  }
  if (lines?.length !== IN_PROGRESS_GIT_PATHS.length) {
    const gitDir = gitDirFromFs(checkoutRoot);
    if (!gitDir) {
      onUnverified("a operação em curso");
      return true;
    }
    lines = IN_PROGRESS_GIT_PATHS.map((m) => join(gitDir, m));
  }
  return lines.some((gitPath) => existsSync(resolvePath(checkoutRoot, gitPath)));
}

export const BLOCK_REASON_CLAIM =
  "`git commit` bloqueado pelo guard mecânico #7722 item 4: este worktree tem um claim ativo " +
  "(`data/sessions/.worktree-claims/<hash>.json`, #7892) de uma sessão DIFERENTE da que está tentando " +
  "commitar agora. Provável cenário: outra sessão adotou/mexeu neste worktree e trocou a branch por " +
  "baixo — commitar aqui pode ir parar num branch/PR que não é o seu. Releia os registros em " +
  "`data/sessions/.worktree-claims/` pra identificar a sessão reivindicante " +
  "antes de prosseguir — `session-registry.ts is-claimed` é sobre claims de ISSUE, não de worktree, " +
  "não serve pra confirmar este caso (#7899 finding 4).";

export const BLOCK_REASON_BRANCH_DIVERGE =
  "`git commit` bloqueado pelo guard mecânico #7722 item 4 (#7903): a branch do HEAD deste worktree " +
  "diverge da branch registrada NO MOMENTO DO CLAIM (`data/sessions/.worktree-claims/<hash>.json` → " +
  "`branch`) — sinal de que a branch foi trocada por baixo deste worktree entre o claim e agora. " +
  "Confirme com `git status`/`git branch` antes de commitar.";

export const BLOCK_REASON_DETACHED =
  "`git commit` bloqueado pelo guard mecânico #7722 item 4 (#14214): o HEAD deste worktree está DESTACADO, " +
  "sem rebase/cherry-pick/bisect/merge/revert/sequencer em curso, e a claim (`data/sessions/.worktree-claims/<hash>.json`) gravou a " +
  "branch `branch` — um commit aqui fica fora da branch da unidade. Faça o checkout da branch da claim antes " +
  "de commitar (ou, se trocou de propósito, `session-registry.ts claim-worktree --rebind --path <worktree>` já na branch nova).";

/**
 * Filtro do despachante único (#14045): o mesmo primeiro filtro do `runHook`
 * abaixo (tool Bash + `git commit` no comando), antes de qualquer git ou
 * leitura de `data/sessions/`. Puro; o despachante só roda o hook, em
 * processo próprio, quando dá `true`.
 */
export function appliesTo(payload) {
  if (payload.tool_name && payload.tool_name !== "Bash") return false;
  return commandHasGitCommit(payload.tool_input?.command);
}

const _argv1 = process.argv[1]?.replaceAll("\\", "/") ?? "";
if (
  // #9197: path com espaço/não-ASCII chega percent-encoded em import.meta.url
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) ||
  import.meta.url === `file://${_argv1}` ||
  import.meta.url === `file:///${_argv1.replace(/^\//, "")}`
) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", () => runHook(data));
}

/**
 * Corpo do hook (#14045): recebe o stdin cru do PreToolUse e escreve a saída
 * JSON por `write`. O despachante único dos guards de Bash
 * (`pretooluse-bash-dispatch.mjs`) chama esta função no próprio processo; o
 * CLI acima passa o `process.stdout.write` de sempre. O corpo mantém a
 * indentação de antes do #14045 para o diff ficar só nas bordas.
 */
export function runHook(
  data,
  write = (s) => process.stdout.write(s),
  { check = denyReasonForCommitAt, warn = warnStderr } = {},
) {
    try {
      const payload = JSON.parse(data || "{}");
      if (payload.tool_name && payload.tool_name !== "Bash") return;
      const command = payload.tool_input?.command;
      if (!commandHasGitCommit(command)) return;

      // Self-review (#7899 finding 1): NUNCA derivar o cwd real da chamada a
      // partir de `import.meta.url`/`dirname` do ARQUIVO deste hook — medição
      // ao vivo documentada em `block-gh-pr-merge-subagent.mjs` (#7712)
      // mostrou que, para uma sessão spawnada com `isolation: "worktree"`, o
      // harness carrega o hook a partir de `${CLAUDE_PROJECT_DIR}`, que fica
      // FIXO na raiz da sessão original — não acompanha o worktree. Só
      // `payload.cwd` reflete o cwd de fato da chamada `Bash` que disparou
      // este hook. Fallback pro path do próprio arquivo só quando `cwd`
      // vem ausente do payload (nunca deveria acontecer em uso real, mas
      // mantém o hook testável/funcional fora do harness).
      const payloadCwd = typeof payload.cwd === "string" && payload.cwd !== "" ? payload.cwd : null;
      const baseCwd = payloadCwd ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..");
      // #14321: o diretório de cada `git commit` sai da própria cadeia
      // (`cd X && git commit`, `git -C X commit`), não só do `payload.cwd`.
      // Sem nenhum resolvido (não deveria acontecer, já que o filtro acima
      // achou o commit), cai no `baseCwd` de antes.
      const targets = commitTargetDirs(command, baseCwd);
      const callerSessionId = payload.session_id;
      // #17536: o que não deu para conferir; vira `systemMessage` se o commit passar.
      const unverified = [];
      for (const probeCwd of new Set(targets.length > 0 ? targets : [baseCwd])) {
        // try por alvo (#14321): a exceção num diretório não pula a checagem
        // dos outros commits da cadeia.
        let reason = null;
        try {
          reason = check(probeCwd, callerSessionId, {
            onUnverified: (what) =>
              unverified.push(
                `block-worktree-alien-commit: commit em ${probeCwd} liberado sem conferir ${what} ` +
                  "(git falhou ou estourou o prazo, e o disco não respondeu; #17536).",
              ),
          });
        } catch (err) {
          warn(`block-worktree-alien-commit: erro ao checar ${probeCwd}: ${err?.message ?? err} (fail-open)`);
        }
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
          return;
        }
      }
      if (unverified.length > 0) {
        for (const line of unverified) warn(line);
        write(JSON.stringify({ systemMessage: unverified.join("\n") }));
      }
    } catch (err) {
      // Fail-open, sempre: um hook quebrado não pode travar `git commit`
      // legítimo. Mas não em silêncio (#14321).
      warn(`block-worktree-alien-commit: erro, commit liberado (fail-open): ${err?.message ?? err}`);
    }
}

/**
 * Motivo para negar um `git commit` que roda em `probeCwd`, ou `null`
 * (#14321: extraído do `runHook` para julgar cada commit da cadeia no
 * diretório em que ele de fato roda). Fail-open em qualquer estado ambíguo.
 */
export function denyReasonForCommitAt(probeCwd, callerSessionId, { onUnverified = () => {} } = {}) {
      // `probeCwd` pode ser uma SUBPASTA do worktree (a sessão pode ter
      // dado `cd` antes do `git commit`), não necessariamente a raiz — usa
      // `git rev-parse --show-toplevel` pra resolver a raiz de verdade, que
      // é o que `worktree_claim.path`/`isLinkedWorktree` (checagem de
      // `.git` DIRETO sob o path) esperam.
      let checkoutRoot;
      try {
        // windowsHide (#7959): mesma razão de getHeadBranch acima.
        const toplevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
          cwd: probeCwd,
          encoding: "utf8",
          timeout: 1000,
          windowsHide: true,
        }).trim();
        checkoutRoot = toplevel || fallbackCheckoutRoot(probeCwd);
      } catch {
        // #14321: sem o git, normaliza como o git faria (a chave da claim é
        // o hash do caminho, e grafia diferente não acharia a claim).
        checkoutRoot = fallbackCheckoutRoot(probeCwd);
      }
      if (!isLinkedWorktree(checkoutRoot)) return null; // fora de escopo: só worktree (mesmo escopo de block-worktree-bare-push.mjs)

      // git-common-dir (repo root para data/sessions) — cada worktree tem seu
      // próprio checkoutRoot, mas data/sessions/ vive só no checkout principal.
      // Self-review (#7899 finding 2): `git rev-parse --git-common-dir`
      // devolve um path ABSOLUTO — `resolvePath(commonDir, "..")` re-raiza
      // corretamente nele; `join(checkoutRoot, commonDir, "..")` (bug
      // anterior) faz concatenação de string e produz um path inexistente
      // quando `commonDir` já é absoluto (reproduzido ao vivo neste worktree).
      let commonDir = "";
      try {
        // windowsHide (#7959): mesma razão de getHeadBranch acima.
        commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
          cwd: checkoutRoot,
          encoding: "utf8",
          timeout: 1000,
          windowsHide: true,
        }).trim();
      } catch {
        // segue para o disco
      }
      // #17536: sem o common dir a claim era procurada no próprio worktree, que
      // não tem `data/`, e o commit passava calado.
      commonDir ||= commonDirFromFs(checkoutRoot) ?? "";
      if (!commonDir) onUnverified("a claim do worktree");
      const repoRoot = commonDir ? resolvePath(checkoutRoot, commonDir, "..") : checkoutRoot;

      // Lido uma vez, reusado pelos dois checks abaixo (claim conflitante +
      // divergência de branch) — evita 2 leituras do mesmo arquivo.
      const claimRecord = readWorktreeClaimRecord(repoRoot, checkoutRoot);
      if (findConflictingClaimSessionIdFromRecord(claimRecord, callerSessionId)) return BLOCK_REASON_CLAIM;

      // #7903: compara contra a branch gravada NO MOMENTO DO CLAIM (não
      // mais contra `git worktree list --porcelain` — ambos os dois lados
      // dessa comparação vinham do MESMO HEAD deste worktree, então nunca
      // podiam divergir por construção, código morto que parecia proteção).
      const claimedBranch = typeof claimRecord?.branch === "string" ? claimRecord.branch : null;
      if (!claimedBranch) return null;
      // #14214: HEAD destacado só passa com rebase/cherry-pick/bisect/merge/
      // revert/sequencer em curso (`IN_PROGRESS_GIT_PATHS`); destacado sem operação, com claim de branch, é
      // negado com motivo próprio. Falha do git (timeout) lê o disco (#17536);
      // sem os dois, segue fail-open com aviso.
      const head = getHeadState(checkoutRoot);
      if (head.kind === "error") onUnverified("a branch do HEAD");
      if (head.kind === "branch" && head.name !== claimedBranch) return BLOCK_REASON_BRANCH_DIVERGE;
      if (head.kind === "detached" && !hasOperationInProgress(checkoutRoot, onUnverified)) return BLOCK_REASON_DETACHED;
      return null;
}
