// Detecção pura de escrita via Bash em caminho protegido (#12009).
//
// Incidente de origem: na rodada overnight 261103 (unidade #11990) o
// `dev-implementador` alterou `.claude/skills/diaria-video-montagem/SKILL.md`
// com um script Python no Bash. O Claude Code protege `.claude/` no Edit/Write
// (pergunta ao editor; no modo agendado sem TTY, nega), mas a checagem de
// caminho protegido não enxerga o que um `python3 -c`/`sed -i`/`>` faz dentro
// do Bash. Decisão do editor (briefing 261103): um hook PreToolUse no Bash
// detecta a escrita em caminho protegido e nega.
//
// Este arquivo é JS puro (ESM, sem dependência) de propósito: o hook
// `.claude/hooks/block-bash-protected-path-write.mjs` roda com o `node` cru do
// PATH do harness, que pode não ter type-stripping (#7836: um hook que
// importava `.ts` quebrou em produção num Node 20). Os testes importam este
// mesmo arquivo, então não há cópia a manter em sincronia.
//
// Princípio: só nega quando um caminho protegido aparece como ALVO de escrita.
// Leitura (`cat`, `grep`, `git diff`, `git show`, `sed -n`), texto citado
// (`git commit -m "..."`, `gh pr create --body "..."`) e corpo de heredoc de
// comando que não é interpretador (`cat > /tmp/corpo.md <<'EOF'`) seguem livres.
//
// O que conta como escrita:
//   - redirecionamento `>`, `>>`, `>|`, `&>`, `&>>`, `<>` (e `>&` com arquivo);
//   - `tee`, `sed -i`/`--in-place`, `perl -i`, `awk -i inplace`;
//   - `cp`/`install`/`ln`/`rsync` com destino protegido; `mv`, `rm`, `unlink`,
//     `rmdir`, `truncate`, `touch`, `mkdir`, `shred` com qualquer operando
//     protegido; `dd of=`;
//   - `find <caminho protegido> -delete|-exec <escritor>` e `... | xargs
//     <escritor>` quando o pipeline cita caminho protegido;
//   - código inline de interpretador (`python -c`, `node -e`, `perl -e`,
//     `ruby -e`, `tsx -e`, heredoc/here-string pro interpretador, e script em
//     arquivo FORA do projeto, como `/tmp/fix.py`) que cita caminho protegido
//     E usa API de escrita (`open(..., 'w')`, `write_text`, `writeFileSync`...);
//   - `bash -c`/`sh -c`/`eval`/`bash <<EOF`: analisados como shell, recursivo;
//   - #12812: `curl -o`/`-O`/`--output-dir`, `wget -O`/`-P`, `tar -x` com `-C`
//     (ou cwd) protegido e `tar -c` com `-f` protegido, `unzip -d`, `git apply
//     --directory` e `git apply`/`patch` cujo patch (stdin, arquivo em qualquer
//     local, `cat x.patch |`) altera caminho protegido, `git rm`/`git mv`,
//     `git archive -o`, formatadores no lugar (`prettier --write`, `eslint
//     --fix`, `biome --write`...), editores (`vim -es`, `ed`, `sponge`...),
//     `docker cp`, `split`, `sh script.sh <alvo>`/`./x.sh <alvo>`, script de
//     interpretador FORA do projeto com caminho protegido como argumento (e
//     API de escrita no código, ou código ilegível), e flag de saída em
//     qualquer comando (`-o`, `--out`, `--output`, `--outfile`, `--outdir`...,
//     como em `npx tsx scripts/gen.ts --out .claude/hooks/x`).
//
// Argumento protegido para um script, por tipo (#12812):
//   - script de SHELL (`sh x.sh <alvo>`, `./x.sh <alvo>`): bloqueia em
//     qualquer local, inclusive versionado no repo (o que ele faz com `$1` é
//     opaco);
//   - script de INTERPRETADOR fora do projeto: bloqueia se o código usa API
//     de escrita ou não pôde ser lido;
//   - script de interpretador DO REPO com argumento posicional (`npx tsx
//     scripts/x.ts .claude/...`): passa (limite abaixo);
//   - flag de saída (`--out`, `--output`, `-o` fora de `grep`/`find`/`ssh`/
//     shells...) com valor protegido: bloqueia em qualquer comando, do repo ou
//     não.
//
// Patch (`git apply`/`git am`/`patch`): o arquivo é lido esteja onde estiver;
// patch ilegível (criado no mesmo comando, `git diff | git apply`) bloqueia só
// quando o texto do comando cita caminho protegido.
//
// #16240: com cwd dentro de `.claude/`, caminho relativo conta como protegido,
// e o script que o Python carrega por `exec(open(...))`/`runpy.run_path` é
// lido como o chamado direto.
//
// Erro ao analisar um comando não libera os seguintes; o que crashou bloqueia
// se citar caminho protegido.
//
// #15541 (develop 261213): script no scratchpad que montava o alvo por
// concatenação (`W + '15503/.claude/skills/...'`) rodado com `cd
// .claude/worktrees`. Agora: (a) literal partido entre strings (`'.claude/' +
// 'skills'`, pathlib `/ ".claude" / "skills"`) conta como citação; (b) cwd em
// diretório temporário (scratchpad, `/tmp`) não é raiz de projeto, então
// `cd <scratchpad> && node rep.cjs` lê o script; (c) caminho do Git Bash
// (`/c/Users/...`) também é lido como `C:/Users/...`; (d) script fora do
// projeto ILEGÍVEL rodado de `.claude/` ou `.claude/worktrees/` (pai dos
// worktrees) bloqueia.
//
// LIMITES CONHECIDOS (aceitos): caminho montado em variável opaca
// (`f=.claude/x; echo > "$f"` passa — `$f` não é resolvido), script de
// interpretador do próprio repo com argumento posicional (`npx tsx
// scripts/x.ts .claude/...`, de propósito: os scripts versionados passam por
// review), `git checkout/restore -- .claude/...` (traz conteúdo já versionado,
// como merge/rebase; 24 usos legítimos medidos no #12812), formatador sobre
// diretório ancestral (`prettier --write .` na raiz), patch ilegível cujo
// comando não cita caminho protegido (`gh pr diff N | git apply`),
// interpretador que monta o caminho em partes não reconhecidas, script do
// scratchpad carregado por `import` ou `exec` de caminho em variável (#16240),
// e `case ... in
// a)` dentro de substituição entre aspas duplas (o `)` do padrão fecha a
// substituição antes da hora; #12894).
//
// #16464: script gravado por heredoc (`cat`/`tee`) ou `echo`/`printf` e rodado
// no MESMO comando ainda não existe no disco; o conteúdo do comando é analisado.
// Ali, escrita com destino comprovadamente não protegido (literal, nome só
// ligado a literal, ou sob `mkdtemp()`/`tmpdir()`) não conta; acima de 256 KB
// nada é conferido e o script que cita caminho protegido e escreve é barrado.
// Limite: são seguidas as execuções por interpretador (inclusive com
// `--import`/`--require`/`--test` do node), shell, `source`/`.`, `.sh` direto e
// `exec(open())` do Python. Outras formas de executar, ou de gravar o arquivo no
// mesmo comando, seguem opacas.
//
// #16203: especificador literal de `import` não conta como citação (limite: um
// módulo importado que exporte caminho protegido usado como alvo passa), e
// `$S` com literal atribuído no início do comando é reconhecido como script do
// projeto. Também é limite aceito o runner no scratchpad que grava por processo
// filho (`spawnSync(process.execPath, [...])`): o guard não segue o filho.

/**
 * Entradas protegidas logo abaixo de um segmento `.claude/`. É a lista única
 * deste guard: o Claude Code não expõe a dele, e a do `context/
 * overnight-dispatch-rules.md` item 34 (skills, agents, hooks, settings) é o
 * núcleo. `worktrees/` fica de fora (é onde moram os worktrees dos
 * subagentes; o `.claude/` ANINHADO dentro de um worktree volta a ser
 * protegido), assim como `projects/` (memória do usuário) e o resto.
 */
import { readFileSync, statSync } from "node:fs";

export const PROTECTED_CLAUDE_ENTRIES = Object.freeze([
  "skills",
  "agents",
  "hooks",
  "commands",
  "rules",
  "output-styles",
  "settings.json",
  "settings.local.json",
]);

/** Arquivos protegidos pelo nome, em qualquer diretório. */
export const PROTECTED_BASENAMES = Object.freeze([".mcp.json"]);

/** Entradas protegidas logo abaixo de um segmento `.git/`. */
export const PROTECTED_GIT_ENTRIES = Object.freeze(["hooks", "config"]);

const GLOB_RE = /[*?[]/;

function toPosix(p) {
  return String(p).replace(/\\/g, "/");
}

/** `a/./b/../c` → `a/c`, preservando o prefixo absoluto. */
function normalizePosix(p) {
  const abs = p.startsWith("/");
  const out = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!abs) out.push("..");
      continue;
    }
    out.push(seg);
  }
  return (abs ? "/" : "") + out.join("/");
}

/** Caminho que não deve ser juntado ao cwd (absoluto, `~`, variável, drive). */
function isAnchored(p) {
  return p.startsWith("/") || p.startsWith("~") || p.startsWith("$") || /^[A-Za-z]:\//.test(p);
}

/**
 * Resolve `p` contra `cwd` (quando relativo) e devolve os segmentos, ou `null`
 * quando `p` não parece caminho (vazio, só fd, opção).
 */
function pathSegments(p, cwd) {
  if (typeof p !== "string") return null;
  let s = toPosix(p.trim());
  if (s === "" || /^\d+$/.test(s) || s === "-") return null;
  if (s.startsWith("file://")) s = s.slice("file://".length);
  if (!isAnchored(s) && cwd) s = `${toPosix(cwd).replace(/\/+$/, "")}/${s}`;
  return normalizePosix(s).split("/").filter((x) => x !== "");
}

/** Os segmentos descrevem um caminho protegido? */
function segmentsProtected(segs) {
  if (!segs || segs.length === 0) return false;
  if (PROTECTED_BASENAMES.includes(segs[segs.length - 1])) return true;
  // `.git/hooks` e `.git/config`: vetores de execução de código. O resto de
  // `.git/` fica livre de propósito (`rm -f .git/index.lock` é limpeza
  // legítima de lock órfão).
  const gitIdx = segs.lastIndexOf(".git");
  if (gitIdx !== -1 && PROTECTED_GIT_ENTRIES.includes(segs[gitIdx + 1])) return true;
  const idx = segs.lastIndexOf(".claude");
  if (idx === -1) return false;
  const entry = segs[idx + 1];
  // O próprio `.claude/` como destino (`cp x .claude/`) cria arquivo nele.
  if (entry === undefined) return true;
  if (entry === "worktrees") return false;
  if (PROTECTED_CLAUDE_ENTRIES.includes(entry)) return true;
  return GLOB_RE.test(entry);
}

/**
 * `p` (relativo a `cwd`, quando relativo) é caminho protegido? Exportado para
 * o teste e para quem quiser reusar a mesma lista.
 */
export function isProtectedPath(p, cwd = "") {
  return segmentsProtected(pathSegments(p, cwd));
}

// ---------------------------------------------------------------------------
// Tokenizer de shell (aproximado, conservador)
// ---------------------------------------------------------------------------

function newCmd(pipeline) {
  return { words: [], redirects: [], stdin: [], pipeline };
}

/**
 * Quebra `src` em comandos simples: `{ words, redirects, stdin, pipeline }`.
 * `words` já vem sem aspas; `redirects` são `{ op, target }`; `stdin` são os
 * corpos de heredoc/here-string entregues ao comando; `pipeline` agrupa os
 * comandos ligados por `|`. Substituição de comando (`$(...)`, crase) e
 * subshell viram comandos próprios, também dentro de aspas duplas (#12894).
 */
export function tokenizeShell(src) {
  const cmds = [];
  if (typeof src !== "string") return cmds;
  scanShell(src, 0, null, cmds, { pipeline: 0 }, 0);
  return cmds;
}

/**
 * Profundidade máxima de substituição aninhada DENTRO de aspas duplas
 * (`"$(... "$(...)" ...)"`). Acima dela o trecho volta a ser texto literal da
 * palavra (comportamento anterior ao #12894), em vez de estourar a pilha do
 * hook, o que o faria falhar aberto para o comando inteiro.
 */
const MAX_QUOTED_SUBST_DEPTH = 16;

/**
 * Corpo do tokenizer. Com `closer` (`")"` ou crase), lê a substituição de
 * comando aberta em `start` até o fechamento balanceado e devolve o índice
 * logo depois dele; os comandos de dentro entram em `cmds` ANTES do comando
 * que os contém (a substituição roda primeiro). Sem `closer`, lê até o fim.
 * `ctx.pipeline` é o contador compartilhado de pipelines, para que um
 * sub-comando nunca caia no mesmo pipeline do comando de fora.
 *
 * #12894: substituição dentro de aspas duplas (`x="$(sed -i ... <protegido>)"`,
 * `echo "$(cp ...)"`, e a forma com crase) roda no bash como fora das aspas;
 * antes ela virava texto literal da palavra e os checks de escrita não a viam.
 */
function scanShell(src, start, closer, cmds, ctx, depth) {
  let cur = newCmd(closer === null ? ctx.pipeline : ++ctx.pipeline);
  let word = null;
  let parenDepth = 0;
  let pendingRedirect = null;
  let pendingHeredoc = null;
  const heredocQueue = [];
  const n = src.length;

  const appendWord = (text) => {
    if (word === null) word = "";
    word += text;
  };
  const flushWord = () => {
    if (word === null) return;
    const text = word;
    word = null;
    if (pendingHeredoc) {
      heredocQueue.push({ cmd: cur, delim: text, strip: pendingHeredoc.strip });
      pendingHeredoc = null;
    } else if (pendingRedirect) {
      if (pendingRedirect === "<<<") cur.stdin.push(text);
      else cur.redirects.push({ op: pendingRedirect, target: text });
      pendingRedirect = null;
    } else {
      cur.words.push(text);
    }
  };
  // O próximo comando vem depois de `&&`/`||`.
  let afterAndOr = false;
  const endCmd = (isPipe) => {
    flushWord();
    pendingRedirect = null;
    const empty = !(cur.words.length || cur.redirects.length || cur.stdin.length);
    if (!empty) cmds.push(cur);
    // Separador sem comando (`a &&` e quebra de linha, `(`) não apaga a marca.
    else afterAndOr ||= Boolean(cur.afterAndOr);
    // Comando de heredoc ainda pendente segura a referência: o corpo é
    // anexado depois, no fim da linha. O pipeline do `|` é o do comando
    // corrente (uma substituição lida no meio dele já avançou o contador).
    cur = newCmd(isPipe ? cur.pipeline : ++ctx.pipeline);
    if (afterAndOr) cur.afterAndOr = true;
    afterAndOr = false;
  };

  let i = start;
  while (i < n) {
    const ch = src[i];
    if (closer === "`" && ch === "`") {
      endCmd(false);
      return i + 1;
    }
    if (closer === ")" && ch === ")" && parenDepth === 0) {
      endCmd(false);
      return i + 1;
    }
    if (ch === "\\") {
      if (src[i + 1] === "\n") {
        i += 2;
        continue;
      }
      if (i + 1 < n) appendWord(src[i + 1]);
      i += 2;
      continue;
    }
    if (ch === "$" && src[i + 1] === "'") {
      let j = i + 2;
      let text = "";
      while (j < n && src[j] !== "'") {
        if (src[j] === "\\" && j + 1 < n) {
          const nx = src[j + 1];
          text += nx === "n" ? "\n" : nx === "t" ? "\t" : nx;
          j += 2;
          continue;
        }
        text += src[j];
        j++;
      }
      appendWord(text);
      i = j + 1;
      continue;
    }
    if (ch === "'") {
      const j = src.indexOf("'", i + 1);
      const end = j === -1 ? n : j;
      appendWord(src.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let text = "";
      while (j < n && src[j] !== '"') {
        if (src[j] === "\\" && j + 1 < n && '"\\$`\n'.includes(src[j + 1])) {
          if (src[j + 1] !== "\n") text += src[j + 1];
          j += 2;
          continue;
        }
        // #12894: `$(...)` e crase dentro das aspas rodam como comando
        // próprio. A palavra guarda o texto cru, como antes.
        const subst = src[j] === "$" && src[j + 1] === "(" ? 2 : src[j] === "`" ? 1 : 0;
        if (subst && depth < MAX_QUOTED_SUBST_DEPTH) {
          const end = scanShell(src, j + subst, subst === 2 ? ")" : "`", cmds, ctx, depth + 1);
          text += src.slice(j, end);
          j = end;
          continue;
        }
        text += src[j];
        j++;
      }
      appendWord(text);
      i = j + 1;
      continue;
    }
    if (ch === "#" && word === null) {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushWord();
      i++;
      continue;
    }
    if (ch === "\n") {
      endCmd(false);
      i++;
      // Corpos de heredoc começam na linha seguinte ao operador.
      while (heredocQueue.length) {
        const hd = heredocQueue.shift();
        const lines = [];
        let closed = false;
        while (i < n) {
          let e = src.indexOf("\n", i);
          if (e === -1) e = n;
          let line = src.slice(i, e);
          i = e + 1;
          if (line.endsWith("\r")) line = line.slice(0, -1);
          const cmp = hd.strip ? line.replace(/^\t+/, "") : line;
          if (cmp === hd.delim) {
            closed = true;
            break;
          }
          lines.push(line);
        }
        hd.cmd.stdin.push(lines.join("\n"));
        if (!closed) i = n;
      }
      continue;
    }
    if (ch === "$" && src[i + 1] === "(") {
      endCmd(false);
      parenDepth++;
      i += 2;
      continue;
    }
    if (ch === "(" || ch === ")") {
      // Dentro de uma substituição, quem a fecha é o `)` de profundidade 0.
      if (ch === "(") parenDepth++;
      else if (parenDepth > 0) parenDepth--;
      endCmd(false);
      i++;
      continue;
    }
    if (ch === "`" || ch === ";") {
      endCmd(false);
      i++;
      continue;
    }
    if (ch === "|") {
      if (src[i + 1] === "|") {
        flushWord();
        afterAndOr = true;
        endCmd(false);
        i += 2;
      } else {
        endCmd(true);
        i += src[i + 1] === "&" ? 2 : 1;
      }
      continue;
    }
    if (ch === "&") {
      if (src[i + 1] === ">") {
        flushWord();
        const append = src[i + 2] === ">";
        pendingRedirect = append ? "&>>" : "&>";
        i += append ? 3 : 2;
        continue;
      }
      flushWord();
      afterAndOr = src[i + 1] === "&";
      endCmd(false);
      i += src[i + 1] === "&" ? 2 : 1;
      continue;
    }
    if (ch === ">" || ch === "<") {
      // `2>` / `10>`: o número colado é o descritor, não uma palavra.
      if (word !== null && /^\d+$/.test(word)) word = null;
      flushWord();
      let op;
      if (ch === ">") {
        const nx = src[i + 1];
        op = nx === ">" ? ">>" : nx === "|" ? ">|" : nx === "&" ? ">&" : ">";
      } else if (src.startsWith("<<<", i)) op = "<<<";
      else if (src.startsWith("<<-", i)) op = "<<-";
      else if (src.startsWith("<<", i)) op = "<<";
      else if (src.startsWith("<>", i)) op = "<>";
      else if (src.startsWith("<&", i)) op = "<&";
      else op = "<";
      i += op.length;
      if (op === "<<" || op === "<<-") pendingHeredoc = { strip: op === "<<-" };
      else pendingRedirect = op;
      continue;
    }
    appendWord(ch);
    i++;
  }
  endCmd(false);
  // Heredoc sem quebra de linha depois do operador: sem corpo.
  return n;
}

// ---------------------------------------------------------------------------
// Análise por comando
// ---------------------------------------------------------------------------

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const KEYWORDS = new Set(["{", "}", "!", "then", "do", "else", "elif", "if", "while", "until", "time"]);
const WRAPPERS = new Set(["env", "command", "builtin", "exec", "sudo", "doas", "timeout", "nice", "ionice", "nohup", "stdbuf", "chronic"]);
/** Flags de wrapper que consomem a palavra seguinte. */
const WRAPPER_VALUE_FLAGS = new Set(["-u", "-g", "-n", "-s", "-k", "-C", "-o", "-c", "--signal", "--kill-after", "--user", "--group", "--chdir", "--adjustment"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const WRITE_REDIRECTS = new Set([">", ">>", ">|", "&>", "&>>", "<>", ">&"]);

const basename = (w) => toPosix(w).split("/").pop();

/** Índice da palavra de comando, depois de atribuições, palavras-chave e wrappers. */
function headIndex(words) {
  let i = 0;
  let afterWrapper = false;
  while (i < words.length) {
    const w = words[i];
    if (ASSIGNMENT_RE.test(w) || KEYWORDS.has(w)) {
      i++;
      continue;
    }
    const b = basename(w);
    if (WRAPPERS.has(b)) {
      afterWrapper = b !== "command" && b !== "builtin" && b !== "exec";
      i++;
      continue;
    }
    if (afterWrapper && w.startsWith("-")) {
      i += WRAPPER_VALUE_FLAGS.has(w) ? 2 : 1;
      continue;
    }
    // duração do `timeout 30`/`timeout 5m`
    if (afterWrapper && /^\d+(\.\d+)?[smhd]?$/.test(w)) {
      i++;
      continue;
    }
    return i;
  }
  return -1;
}

function interpreterKind(head) {
  if (/^python(\d+(\.\d+)?)?$/.test(head) || head === "pypy3") return "python";
  if (head === "node" || head === "nodejs" || head === "tsx" || head === "ts-node" || head === "bun" || head === "deno") return "node";
  if (head === "perl") return "perl";
  if (head === "ruby") return "ruby";
  return null;
}

/** Operandos (não-opção) de uma lista de argumentos; `--` encerra as opções. */
function operands(args, valueFlags = new Set()) {
  const out = [];
  let opts = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (opts && a === "--") {
      opts = false;
      continue;
    }
    if (opts && a.startsWith("-") && a !== "-") {
      if (valueFlags.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/** `cp`/`install`/`ln`/`rsync`: o destino (`-t DIR` ou o último operando). */
// Tabelas indexadas pelo NOME do comando são `Map`: um objeto comum herda
// `valueOf`/`hasOwnProperty`/`__proto__`/`constructor` de `Object.prototype`,
// e um comando com esse nome (`valueOf; echo x > <protegido>`) lançava dentro
// do laço e o hook falhava aberto (review da PR #12846).
const COPY_VALUE_FLAGS = new Map(Object.entries({
  cp: ["-S", "--suffix"],
  install: ["-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group"],
  ln: ["-S", "--suffix"],
  rsync: ["-e", "--rsh", "--exclude", "--include", "-f", "--filter", "--exclude-from", "--include-from", "-B", "--block-size"],
  scp: ["-P", "-i", "-o", "-F", "-c", "-l", "-J", "-S"],
}));

function copyDestination(head, args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-t" || a === "--target-directory") return args[i + 1] ?? null;
    if (a.startsWith("--target-directory=")) return a.slice("--target-directory=".length);
    if (/^-t.+/.test(a)) return a.slice(2);
  }
  const ops = operands(args, new Set(COPY_VALUE_FLAGS.get(head) ?? []));
  return ops.length >= 2 ? ops[ops.length - 1] : null;
}

/** Argumentos de `sed` que são arquivo (pula o script quando não veio por `-e`/`-f`). */
function sedTargets(args) {
  let inPlace = false;
  let scriptGiven = false;
  const files = [];
  let opts = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (opts && a === "--") {
      opts = false;
      continue;
    }
    if (opts && a.startsWith("--")) {
      if (a.startsWith("--in-place")) inPlace = true;
      else if (a === "--expression" || a === "--file") {
        scriptGiven = true;
        i++;
      } else if (a.startsWith("--expression=") || a.startsWith("--file=")) scriptGiven = true;
      continue;
    }
    if (opts && a.startsWith("-") && a.length > 1) {
      const flags = a.slice(1);
      for (let k = 0; k < flags.length; k++) {
        const f = flags[k];
        if (f === "i") {
          inPlace = true;
          break; // o resto é sufixo de backup (`-i.bak`)
        }
        if (f === "e" || f === "f") {
          scriptGiven = true;
          if (k === flags.length - 1) i++;
          break;
        }
        if (f === "l") {
          if (k === flags.length - 1) i++;
          break;
        }
      }
      continue;
    }
    if (!scriptGiven) {
      scriptGiven = true; // 1º operando é o script
      continue;
    }
    files.push(a);
  }
  return inPlace ? files : [];
}

/** `perl -i`: arquivos editados no lugar (pula o código de `-e`). */
function perlInPlaceTargets(args) {
  let inPlace = false;
  let codeGiven = false;
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") continue;
    if (a.startsWith("-") && a.length > 1 && !a.startsWith("--")) {
      // Flags agrupadas, lidas na ordem: `i` engole o resto como sufixo de
      // backup (`-pi.bak`, e o clássico `-pie` = `-p -i` com sufixo "e");
      // `e`/`E` encerra o grupo e o código vem colado ou na palavra seguinte.
      const flags = a.slice(1);
      for (let k = 0; k < flags.length; k++) {
        const f = flags[k];
        if (f === "i") {
          inPlace = true;
          break;
        }
        if (f === "e" || f === "E") {
          codeGiven = true;
          if (k === flags.length - 1) i++;
          break;
        }
      }
      continue;
    }
    if (!codeGiven) {
      codeGiven = true; // script em arquivo
      continue;
    }
    files.push(a);
  }
  return inPlace ? files : [];
}

/** `awk -i inplace` / `gawk --include=inplace`: arquivos editados no lugar. */
function awkInPlaceTargets(args) {
  let inPlace = false;
  let programGiven = false;
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-i" || a === "--include") {
      if (/^inplace/.test(args[i + 1] ?? "")) inPlace = true;
      i++;
      continue;
    }
    if (a.startsWith("--include=")) {
      if (/^--include=inplace/.test(a)) inPlace = true;
      continue;
    }
    if (a === "-f" || a === "-v" || a === "-F") {
      if (a === "-f") programGiven = true;
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    if (!programGiven) {
      programGiven = true;
      continue;
    }
    files.push(a);
  }
  return inPlace ? files : [];
}

const ALL_OPERAND_WRITERS = new Set(["mv", "rm", "unlink", "rmdir", "truncate", "touch", "mkdir", "shred"]);

/**
 * Comando simples escreve num caminho protegido por si só (sem interpretador)?
 * Devolve `{ kind, path }` ou `null`.
 */
function structuralWrite(head, args, cwd) {
  const prot = (p) => p != null && isProtectedPath(p, cwd);
  const first = (list) => list.find(prot);
  if (head === "tee") {
    const p = first(operands(args));
    return p ? { kind: "tee", path: p } : null;
  }
  if (head === "sed" || head === "gsed") {
    const p = first(sedTargets(args));
    return p ? { kind: "sed -i", path: p } : null;
  }
  if (head === "perl") {
    const p = first(perlInPlaceTargets(args));
    return p ? { kind: "perl -i", path: p } : null;
  }
  if (head === "awk" || head === "gawk") {
    const p = first(awkInPlaceTargets(args));
    return p ? { kind: "awk -i inplace", path: p } : null;
  }
  if (head === "cp" || head === "install" || head === "ln" || head === "rsync" || head === "scp") {
    const dest = copyDestination(head, args);
    return prot(dest) ? { kind: head, path: dest } : null;
  }
  if (ALL_OPERAND_WRITERS.has(head)) {
    const valueFlags = head === "truncate" ? new Set(["-s", "--size", "-r", "--reference"]) : head === "mkdir" ? new Set(["-m", "--mode"]) : new Set();
    const p = first(operands(args, valueFlags));
    return p ? { kind: head, path: p } : null;
  }
  if (head === "dd") {
    const of = args.find((a) => a.startsWith("of="));
    return of && prot(of.slice(3)) ? { kind: "dd of=", path: of.slice(3) } : null;
  }
  return toolWrite(head, args, cwd);
}

// ---------------------------------------------------------------------------
// Escritores de ferramenta (#12812): baixadores, arquivadores, patch,
// formatadores, editores e flags de saída.
// ---------------------------------------------------------------------------

/**
 * Valores de uma opção em `args`: `--long V`, `--long=V`, `-x V` e, com
 * `cluster`, a letra no fim de um grupo de flags curtas (`-sSLo V`, `-sSLoV`).
 */
function optionValues(args, { short = [], long = [], cluster = false } = {}) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a : a.slice(0, eq);
      if (!long.includes(name)) continue;
      if (eq !== -1) out.push(a.slice(eq + 1));
      else if (args[i + 1] != null) out.push(args[++i]);
      continue;
    }
    if (!a.startsWith("-") || a.length < 2) continue;
    if (short.includes(a)) {
      if (args[i + 1] != null) out.push(args[++i]);
      continue;
    }
    if (!cluster) {
      // `-oVALOR` colado, só para a letra exata.
      const s = short.find((f) => f.length === 2 && a.startsWith(f) && a.length > 2);
      if (s) out.push(a.slice(2));
      continue;
    }
    const letters = a.slice(1);
    for (let k = 0; k < letters.length; k++) {
      if (!short.includes(`-${letters[k]}`)) continue;
      const rest = letters.slice(k + 1);
      if (rest) out.push(rest);
      else if (args[i + 1] != null) out.push(args[++i]);
      break;
    }
  }
  return out;
}

/**
 * `args` tem alguma das flags `names`? Flag curta de uma letra (`-n`) também
 * casa agrupada (`-rn`, `-nr`; re-review da PR #12846, #12812).
 */
const hasFlag = (args, ...names) =>
  args.some(
    (a) =>
      names.includes(a) ||
      names.some((n) => n.startsWith("--") && a.startsWith(`${n}=`)) ||
      (/^-[A-Za-z]{2,}$/.test(a) && names.some((n) => /^-[A-Za-z]$/.test(n) && a.slice(1).includes(n[1]))),
  );

/** Junta `dir` (relativo a `cwd`) e `p`. */
function joinPath(dir, p) {
  if (!dir) return p;
  const d = toPosix(dir).replace(/\/+$/, "");
  return isAnchored(toPosix(p)) ? p : `${d}/${p}`;
}

/** Flags de SAÍDA comuns a geradores/scripts (`npx tsx scripts/gen.ts --out X`, `esbuild --outfile=X`). */
const OUTPUT_FLAGS_LONG = [
  "--out",
  "--output",
  "--outfile",
  "--out-file",
  "--outFile",
  "--output-file",
  "--outdir",
  "--out-dir",
  "--outDir",
  "--output-dir",
  "--output-document",
  "--directory-prefix",
];

/** Arquivos que o `curl` grava, além do `-o`. */
const CURL_WRITE_LONG = ["--output", "--dump-header", "--cookie-jar", "--trace", "--trace-ascii", "--stderr", "--libcurl", "--etag-save", "--output-dir"];

/** Letras curtas do `tar` (GNU) que recebem valor. */
const TAR_VALUE_LETTERS = new Set(["f", "C", "b", "K", "N", "T", "X", "g", "L", "V", "H", "F", "I"]);

/** Modo e alvos de um `tar` (formato antigo `tar xzf a.tgz`, agrupado e longo). */
function tarWrite(args, cwd) {
  const prot = (p) => p != null && isProtectedPath(p, cwd);
  let mode = null;
  const fileArgs = [];
  const dirs = [];
  const members = [];
  let toStdout = false;
  const modeOf = (letters) => {
    if (/[x]/.test(letters)) return "extract";
    if (/[cruA]/.test(letters)) return "create";
    if (/[td]/.test(letters)) return "list";
    return null;
  };
  let i = 0;
  // Formato antigo: 1º argumento sem hífen são as letras de modo.
  if (args[0] && !args[0].startsWith("-") && /^[A-Za-z]+$/.test(args[0])) {
    const letters = args[0];
    mode = modeOf(letters);
    if (letters.includes("O")) toStdout = true;
    let next = 1;
    for (const l of letters) {
      if (!TAR_VALUE_LETTERS.has(l)) continue;
      const v = args[next++];
      if (v != null && (l === "f" || l === "C")) (l === "f" ? fileArgs : dirs).push(v);
    }
    i = next;
  }
  for (; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const [name, val] = a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
      if (name === "--extract" || name === "--get") mode = "extract";
      else if (["--create", "--append", "--update", "--concatenate", "--catenate"].includes(name)) mode = "create";
      else if (name === "--list" || name === "--diff" || name === "--compare") mode = mode ?? "list";
      else if (name === "--to-stdout") toStdout = true;
      else if (name === "--file" || name === "--directory") {
        const v = val ?? args[++i];
        if (v != null) (name === "--file" ? fileArgs : dirs).push(v);
      }
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      // Só as letras ANTES da 1ª que recebe valor são modo/flag: em
      // `-C<dir>` colado o resto é o diretório, e as letras dele (o `c` de
      // `.claude`) não podem virar "create" (review da PR #12846).
      const letters = a.slice(1);
      const vi = [...letters].findIndex((l) => TAR_VALUE_LETTERS.has(l));
      const flags = vi === -1 ? letters : letters.slice(0, vi);
      mode = modeOf(flags) ?? mode;
      if (flags.includes("O")) toStdout = true;
      if (vi !== -1) {
        const l = letters[vi];
        const v = letters.slice(vi + 1) || args[++i];
        if (v != null && (l === "f" || l === "C")) (l === "f" ? fileArgs : dirs).push(v);
      }
      continue;
    }
    members.push(a);
  }
  if (mode === "create") {
    const f = fileArgs.find(prot);
    return f ? { kind: "tar (arquivo criado)", path: f } : null;
  }
  if (mode === "extract" && !toStdout) {
    const d = dirs.find(prot);
    if (d) return { kind: "tar -C (extração)", path: d };
    const dest = dirs.length ? dirs[dirs.length - 1] : "";
    if (!dirs.length && isProtectedPath(".", cwd)) return { kind: "tar -x (extração no cwd)", path: cwd };
    const m = members.find((x) => isProtectedPath(joinPath(dest, x), cwd));
    if (m) return { kind: "tar -x (membro)", path: m };
  }
  return null;
}

/** Caminhos que um patch (texto unificado/git) altera. */
function patchTargets(text) {
  if (typeof text !== "string") return [];
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    let m = line.match(/^diff --git (?:"?a\/)?(\S+?)"? (?:"?b\/)?(\S+?)"?$/);
    if (m) {
      out.push(m[1], m[2]);
      continue;
    }
    m = line.match(/^(?:\+\+\+|---) (?:[ab]\/)?(\S+)/);
    if (m && m[1] !== "/dev/null") {
      out.push(m[1]);
      continue;
    }
    m = line.match(/^(?:rename|copy) (?:to|from) (\S+)/);
    if (m) out.push(m[1]);
  }
  return out;
}

/** `git <global opts> <sub> ...`: subcomando, args e o cwd efetivo (`-C`). */
function gitInvocation(args, cwd) {
  let i = 0;
  let dir = cwd;
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    if (a === "-C") {
      const v = args[i + 1];
      if (v != null) dir = isAnchored(toPosix(v)) || !dir ? v : `${toPosix(dir)}/${v}`;
      i += 2;
      continue;
    }
    if (a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") {
      i += 2;
      continue;
    }
    i++;
  }
  return { sub: args[i] ?? "", rest: args.slice(i + 1), dir };
}

function gitWrite(args, cwd) {
  const { sub, rest, dir } = gitInvocation(args, cwd);
  const prot = (p) => p != null && isProtectedPath(p, dir);
  const first = (list) => list.find(prot);
  if (sub === "apply" || sub === "am") {
    if (sub === "apply" && hasFlag(rest, "--check", "--stat", "--numstat", "--summary") && !rest.includes("--apply")) return null;
    const d = first(optionValues(rest, { long: ["--directory"] }));
    if (d) return { kind: `git ${sub} --directory`, path: d };
    return { patchFiles: operands(rest, new Set(["-p", "-C", "--exclude", "--include", "--directory", "--whitespace"])), dir };
  }
  // `git checkout/restore -- <protegido>` fica livre de propósito: traz de
  // volta conteúdo já versionado (como `merge`/`rebase`/`pull`, que também
  // escrevem em `.claude/`), e é o caminho de reverter a própria mudança e
  // de resolver conflito (`--theirs`). Medido no #12812: 24 usos legítimos
  // nos transcripts, nenhum contorno.
  if (sub === "rm") {
    if (hasFlag(rest, "--cached", "-n", "--dry-run")) return null;
    const p = first(operands(rest, new Set(["--pathspec-from-file"])));
    return p ? { kind: "git rm", path: p } : null;
  }
  if (sub === "mv") {
    const p = first(operands(rest));
    return p ? { kind: "git mv", path: p } : null;
  }
  if (sub === "archive") {
    const o = first(optionValues(rest, { short: ["-o"], long: ["--output"] }));
    return o ? { kind: "git archive -o", path: o } : null;
  }
  return null;
}

const FORMATTER_WRITE = new Map(Object.entries({
  prettier: (args) => hasFlag(args, "--write", "-w"),
  eslint: (args) => hasFlag(args, "--fix"),
  biome: (args) => hasFlag(args, "--write", "--apply", "--apply-unsafe", "--fix", "--unsafe"),
  stylelint: (args) => hasFlag(args, "--fix"),
  black: (args) => !hasFlag(args, "--check", "--diff"),
  ruff: (args) => (args[0] === "format" && !hasFlag(args, "--check", "--diff")) || hasFlag(args, "--fix"),
  gofmt: (args) => hasFlag(args, "-w"),
  rustfmt: (args) => !hasFlag(args, "--check"),
  "clang-format": (args) => hasFlag(args, "-i"),
}));

/** O comando é um formatador que vai reescrever os arquivos no lugar? */
const formatterWrites = (head, args) => FORMATTER_WRITE.get(head)?.(args) === true;

const EDITORS = new Set(["vim", "vi", "nvim", "ex", "ed", "emacs", "nano", "sponge"]);

/** Comandos em que `-o` não é arquivo de saída (medido no #12812: `grep -o`; `bash -o pipefail`). */
const DASH_O_NOT_OUTPUT = new Set(["bash", "sh", "zsh", "dash", "ksh", "grep", "egrep", "fgrep", "rg", "ag", "ack", "find", "ls", "ps", "ssh", "scp", "sftp", "mount", "set", "shopt", "od", "xxd", "pgrep", "pkill", "tput", "stat"]);

/** Escritores de ferramenta (#12812); `null` quando nada protegido é alvo. */
function toolWrite(head, args, cwd) {
  const prot = (p) => p != null && isProtectedPath(p, cwd);
  const first = (list) => list.find(prot);
  if (head === "curl") {
    const o = first([...optionValues(args, { short: ["-o", "-D", "-c"], long: CURL_WRITE_LONG, cluster: true })]);
    if (o) return { kind: "curl -o", path: o };
    // `-O`/`--remote-name`: grava no cwd (ou em `--output-dir`).
    const remote = args.some((a) => a === "--remote-name" || a === "--remote-name-all" || (/^-[A-Za-z]+$/.test(a) && a.includes("O")));
    if (remote && !optionValues(args, { long: ["--output-dir"] }).length && isProtectedPath(".", cwd)) return { kind: "curl -O (cwd)", path: cwd };
    return null;
  }
  if (head === "wget") {
    const o = first(optionValues(args, { short: ["-O", "-P", "-o", "-a"], long: ["--output-document", "--directory-prefix", "--output-file", "--append-output"], cluster: true }));
    if (o) return { kind: "wget -O", path: o };
    const toStdout = optionValues(args, { short: ["-O"], long: ["--output-document"], cluster: true }).includes("-");
    if (!toStdout && !hasFlag(args, "--spider") && isProtectedPath(".", cwd)) return { kind: "wget (cwd)", path: cwd };
    return null;
  }
  if (head === "tar" || head === "bsdtar" || head === "gtar") return tarWrite(args, cwd);
  if (head === "unzip") {
    // Modo só-leitura, também agrupado (`-ql`, `-tq`).
    if (args.some((a) => /^-[A-Za-z]+$/.test(a) && /[lptvZz]/.test(a.slice(1)))) return null;
    // `-d` também agrupado (`-od <dir>`, `-qod<dir>`; #12812).
    const d = optionValues(args, { short: ["-d"], cluster: true });
    const p = first(d);
    if (p) return { kind: "unzip -d", path: p };
    if (!d.length && isProtectedPath(".", cwd)) return { kind: "unzip (cwd)", path: cwd };
    return null;
  }
  if (head === "git") return gitWrite(args, cwd);
  if (head === "patch") {
    if (hasFlag(args, "--dry-run", "--check")) return null;
    const o = first(optionValues(args, { short: ["-o", "-d", "-r", "-B"], long: ["--output", "--directory", "--reject-file", "--prefix"] }));
    if (o) return { kind: "patch -o/-d", path: o };
    const ops = operands(args, new Set(["-p", "-i", "--input", "-o", "--output", "-d", "--directory", "-r", "-B", "-F", "-z", "-V", "-D"]));
    const p = first(ops);
    if (p) return { kind: "patch (arquivo)", path: p };
    if (isProtectedPath(".", cwd)) return { kind: "patch (cwd)", path: cwd };
    return { patchFiles: optionValues(args, { short: ["-i"], long: ["--input"] }), dir: cwd };
  }
  if (formatterWrites(head, args)) {
    const p = first(operands(args));
    if (p) return { kind: `${head} (formatação no lugar)`, path: p };
  }
  if (EDITORS.has(head)) {
    const p = first(operands(args, new Set(["-c", "-S", "-u", "-i", "--cmd"])));
    if (p) return { kind: head, path: p };
  }
  if ((head === "docker" || head === "podman") && args[0] === "cp") {
    const ops = operands(args.slice(1));
    const dest = ops.length >= 2 ? ops[ops.length - 1] : null;
    if (prot(dest)) return { kind: `${head} cp`, path: dest };
    return null;
  }
  if (head === "split" || head === "csplit") {
    const p = first(operands(args).slice(1).concat(optionValues(args, { short: ["-f"], long: ["--prefix"] })));
    if (p) return { kind: head, path: p };
  }
  // Flag de saída em qualquer comando (`npx tsx scripts/gen.ts --out X`, `sort -o X`).
  // `-o` é booleano/outra coisa em alguns (`grep -o`, `find -o`, `ssh -o`).
  const o = first(optionValues(args, { short: DASH_O_NOT_OUTPUT.has(head) ? [] : ["-o"], long: OUTPUT_FLAGS_LONG }));
  if (o) return { kind: `flag de saída (${head})`, path: o };
  return null;
}

/** Comando que, executado por `find -exec`/`xargs`, escreve nos argumentos. */
function isWriterInvocation(words) {
  const hi = headIndex(words);
  if (hi === -1) return false;
  const head = basename(words[hi]);
  const args = words.slice(hi + 1);
  if (ALL_OPERAND_WRITERS.has(head) || head === "tee" || head === "cp" || head === "install") return true;
  if (head === "sed" || head === "gsed") return args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"));
  if (head === "perl") return args.some((a) => /^-[a-zA-Z]*i/.test(a));
  if (SHELLS.has(head) || interpreterKind(head)) return true;
  // #12812: formatadores no lugar, editores, `git rm/mv`.
  if (formatterWrites(head, args) || EDITORS.has(head)) return true;
  if (head === "git" && ["rm", "mv"].includes(gitInvocation(args, "").sub)) return true;
  if (head === "npx" || head === "pnpx") {
    let k = 0;
    while (k < args.length && args[k].startsWith("-")) k += args[k] === "-p" || args[k] === "--package" ? 2 : 1;
    return isWriterInvocation(args.slice(k));
  }
  return false;
}

/** `find <paths> ... -delete|-exec <escritor>` com algum ponto de partida protegido. */
function findWrite(args, cwd) {
  const starts = [];
  let k = 0;
  while (k < args.length && !/^[-(!]/.test(args[k])) starts.push(args[k++]);
  const expr = args.slice(k);
  const protStart = starts.find((p) => isProtectedPath(p, cwd));
  if (!protStart) return null;
  if (expr.includes("-delete")) return { kind: "find -delete", path: protStart };
  for (let j = 0; j < expr.length; j++) {
    if (["-exec", "-execdir", "-ok", "-okdir"].includes(expr[j])) {
      const sub = [];
      for (let m = j + 1; m < expr.length && expr[m] !== ";" && expr[m] !== "+"; m++) sub.push(expr[m]);
      if (isWriterInvocation(sub)) return { kind: "find -exec", path: protStart };
    }
  }
  return null;
}

/** Palavras do `xargs` depois das opções dele (o comando que ele roda). */
function xargsCommand(args) {
  const valueFlags = new Set(["-I", "-i", "-n", "-L", "-P", "-d", "-E", "-s", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--replace"]);
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i += valueFlags.has(args[i]) ? 2 : 1;
  return args.slice(i);
}

/**
 * Palavras de um comando simples a partir do comando de fato executado:
 * pula atribuições, palavras-chave e wrappers (`env`, `command`, `exec`,
 * `timeout N`, `nice`, `sudo`...) e desce no `xargs`. `[]` quando não há
 * comando. Usado pelo hook de `--body-file` (#12746).
 */
export function resolveCommandWords(words, depth = 0) {
  if (!Array.isArray(words) || depth > 4) return [];
  const hi = headIndex(words);
  if (hi === -1) return [];
  const w = words.slice(hi);
  if (basename(w[0]) === "xargs") return resolveCommandWords(xargsCommand(w.slice(1)), depth + 1);
  return w;
}

// ---------------------------------------------------------------------------
// Código de interpretador
// ---------------------------------------------------------------------------

const CLAUDE_ENTRY_ALT = PROTECTED_CLAUDE_ENTRIES.map((e) => e.replace(/\./g, "\\.")).join("|");
/** Caminho protegido citado em texto livre (código). */
const PROTECTED_IN_TEXT_RES = [
  new RegExp(`(?:^|[^A-Za-z0-9_.-])\\.claude[\\\\/]+(?:${CLAUDE_ENTRY_ALT})(?![A-Za-z0-9_-])`),
  // `os.path.join(root, ".claude", "skills", ...)`, `join(".claude", "hooks")`
  new RegExp(`['"]\\.claude['"]\\s*,\\s*['"](?:${CLAUDE_ENTRY_ALT})['"]`),
  /(?:^|[^A-Za-z0-9_.-])\.mcp\.json\b/,
  /(?:^|[^A-Za-z0-9_.-])\.git[\\/]+(?:hooks|config)\b/,
  // #15541: caminho montado por concatenação de literais, com o `.claude` e a
  // entrada em strings separadas (`W + '/.claude/' + 'skills/x'`,
  // `".claude" + "/hooks"`), e o `/` do pathlib (`Path(w) / ".claude" / "skills"`).
  new RegExp(`(?:^|[^A-Za-z0-9_.-])\\.claude[\\\\/]*['"\`]\\s*[+/]\\s*['"\`][\\\\/]*(?:${CLAUDE_ENTRY_ALT})(?![A-Za-z0-9_-])`),
];

/** Comandos de shell que escrevem, citados em `subprocess`/`exec` (#15781). */
const SHELL_WRITE_CMDS = "cp|mv|rm|tee|install|ln|rsync|scp|dd|touch|mkdir|rmdir|truncate|chmod|chown|patch|sponge|unlink|shred";

/**
 * API de escrita em arquivo, por linguagem (reconhecida em qualquer uma).
 * #16608: a repetição que procura o fecha-parênteses para no próximo início da
 * mesma chamada (que cobre o mesmo trecho), para o custo crescer linearmente
 * com muitas chamadas sem fechar.
 */
const WRITE_API_RES = [
  // Python
  // #16608: um nível de parênteses no alvo (`open(os.path.join(d, "f"), "w")`).
  /\bopen\s*\((?:(?!\bopen\s*\()(?:[^()]|\((?:(?!\bopen\s*\()[^()])*\)))*?(?:,\s*(?:mode\s*=\s*)?[rbt]?|\bmode\s*=\s*)['"][rbt]*[wax+]/,
  /\bopenSync\s*\((?:(?!\bopenSync\s*\()(?:[^()]|\((?:(?!\bopenSync\s*\()[^()])*\)))*?,\s*['"][wa]/,
  /\bopen\s*\((?:(?!\bopen\s*\()[^)])*?,\s*(?:mode\s*=\s*)?[rbt]?['"][rbt]*[wax+]/,
  /\bopen\s*\((?:(?!\bopen\s*\()[^)])*?\bmode\s*=\s*['"][rbt]*[wax+]/,
  /\.write_(?:text|bytes)\s*\(/,
  /\bshutil\.(?:copy\w*|move|rmtree)\s*\(/,
  /\bos\.(?:rename|replace|remove|unlink|rmdir|makedirs|mkdir|truncate)\s*\(/,
  /\.(?:unlink|touch|rmdir|mkdir|rename)\s*\(/,
  /\bfileinput\b(?:(?!\bfileinput\b)[^\n])*\binplace\s*=\s*(?:True|1)/,
  // Node
  /\b(?:writeFile|appendFile|copyFile|rename|rm|unlink|mkdir|cp|truncate|symlink|link)(?:Sync)?\s*\(/,
  /\bcreateWriteStream\s*\(/,
  /\bopenSync\s*\((?:(?!\bopenSync\s*\()[^)])*,\s*['"][wa]/,
  /\bDeno\.(?:writeTextFile|writeFile|remove|rename)\w*\s*\(/,
  /\bBun\.write\s*\(/,
  // Perl
  /\bopen\s*\(?\s*(?:my\s+)?[$\w]+\s*,\s*['"]\s*(?:\+?[<>]|>>)/,
  /\bopen\s*\(?\s*(?:my\s+)?[$\w]+\s*,\s*['"]\s*>/,
  // Ruby
  /\b(?:File|IO)\.(?:write|binwrite|open\s*\((?:(?!\b(?:File|IO)\.open)[^)])*['"][wa])/,
  /\bFileUtils\.\w+/,
  // Shell-out pra um escritor de shell (`os.system("sed -i ...")`)
  /\bsed\s+-[a-zA-Z]*i/,
  // #15781: escrita indireta por processo filho com comando de escrita no
  // mesmo call (Python `subprocess.*`/`os.system`/`os.popen`/`os.exec*`/
  // `os.spawn*`; Node `child_process.exec*`/`spawn*`, com ou sem o prefixo).
  // O comando de escrita (`cp`, `mv`, `tee`...) vem como palavra solta, em
  // string ou em lista (`['cp', 'x', alvo]`). #15784: também chamado por
  // caminho absoluto (`/bin/cp`, `/usr/bin/mv`): o lookbehind aceita um
  // prefixo `/dir/.../` que começa depois de um delimitador.
  new RegExp(`\\b(?:subprocess\\.\\w+|os\\.(?:system|popen|exec\\w*|spawn\\w*)|exec(?:File)?(?:Sync)?|spawn(?:Sync)?)\\s*\\([\\s\\S]{0,300}?(?:(?<![\\w./-])|(?<=[\\s'"\`\\[(,=;&|]\\/(?:[\\w.+-]+\\/)*))(?:${SHELL_WRITE_CMDS})(?![\\w./-])`),
];

/**
 * Ofuscação que esconde a API de escrita ou o alvo (#15791): acesso computado
 * por concatenação (`fs['writeFile'+'Sync']`), `eval`/`new Function`,
 * `String.fromCharCode`, base64, `getattr`/`__import__` do Python e `require`
 * de módulo montado. Só pesa quando o script já roda de um cwd que alcança o
 * `.claude/` de outro checkout; código legítimo raramente usa isso.
 */
const OBFUSCATED_CODE_RES = [
  /\[\s*['"`][^'"`\]\n]*['"`]\s*\+/,
  /\+\s*['"`][^'"`\]\n]*['"`]\s*\]\s*\(/,
  /\beval\s*\(/,
  /\bnew\s+Function\s*\(/,
  /\bFunction\s*\(\s*['"`]/,
  /\bString\.fromCharCode\b/,
  /\batob\s*\(|\bbase64\b|\bb64decode\b/,
  /\bgetattr\s*\(|\b__import__\s*\(/,
  // #16608: parar em outro `require(` conta como achado (um dentro do outro).
  /\brequire\s*\(\s*[^'"`\s)](?:(?!\brequire\s*\()[^)])*(?:\)|(?=\brequire\s*\())|\brequire\s*\(\s*['"`][^'"`)]*['"`]\s*\+/,
];

/**
 * Especificador LITERAL e relativo de módulo num `import`/`export ... from`
 * (estático, ou `import("...")` sem concatenação). Ele só carrega o módulo, não
 * serve de alvo de escrita, então não conta como citação de caminho protegido
 * (#16203: teste novo que importa um hook e grava fixture em `/tmp`).
 * `require(...)`, `import.meta.resolve(...)` e `obj.import(...)` devolvem ou
 * recebem caminho e seguem contando.
 */
const MODULE_SPEC = String.raw`(["'])\.\.?\/[^"'\n]*\.(?:mjs|cjs|js|ts|mts|cts)\1`;
const MODULE_IMPORT_RES = [
  new RegExp(String.raw`^[ \t]*(?:import|export)\b[^;'"()=]*?\bfrom[ \t]*${MODULE_SPEC}`, "gm"),
  new RegExp(String.raw`^[ \t]*import[ \t]*${MODULE_SPEC}`, "gm"),
  new RegExp(String.raw`(?<![\w$#]|\.\s*)import[ \t]*\(\s*${MODULE_SPEC}\s*\)`, "g"),
];

const withoutModuleImports = (code) => MODULE_IMPORT_RES.reduce((c, re) => c.replace(re, "import()"), code);

// ---------------------------------------------------------------------------
// Cópia só para pasta temporária (#16608)
// ---------------------------------------------------------------------------
//
// Teste que copia um hook (origem, só lida) para um diretório temporário. É
// uma lista do que PODE: cada linha do código tem de casar com uma forma
// abaixo, e qualquer outra coisa (variável religada, laço, função, apelido,
// import do projeto, expressão em várias linhas) mantém o bloqueio. Ampliar
// uma forma exige mostrar que ela não permite escrever fora do temporário:
// uma exceção anterior, que só ignorava a origem, foi revertida por isso.

const COPY_PROOF_MAX_CHARS = 64 * 1024;

/** Nomes importáveis por módulo; fora desta lista a isenção não vale. */
const COPY_PROOF_IMPORTS = {
  "node:fs": ["copyFileSync", "cpSync", "mkdirSync", "mkdtempSync", "writeFileSync", "rmSync"],
  "node:os": ["tmpdir"],
  "node:path": ["join", "dirname"],
  "node:url": ["fileURLToPath"],
  "node:child_process": ["spawnSync"],
  "node:test": ["test", "it", "describe"],
  "node:assert": ["assert"],
  "node:assert/strict": ["assert"],
};

/**
 * Tira os comentários e troca cada string por `#<índice>`. `null` para o que
 * este leitor não entende (template, regex, divisão, barra invertida fora de
 * string, não ASCII).
 */
function stripForCopyProof(code) {
  if (/[\u2028\u2029]|\r(?!\n)/.test(code)) return null;
  const strings = [];
  let out = "";
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "/" && code[i + 1] === "/") {
      const end = code.indexOf("\n", i);
      i = (end === -1 ? code.length : end) - 1;
    } else if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end === -1) return null;
      out += code.slice(i, end).includes("\n") ? "\n" : " ";
      i = end + 1;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < code.length && code[j] !== c && code[j] !== "\n") j += code[j] === "\\" ? 2 : 1;
      if (code[j] !== c) return null;
      out += `#${strings.push(code.slice(i + 1, j)) - 1}`;
      i = j;
    } else if (c === "/" || c === "`" || c === "\\" || c === "#" || !/[\t\r\n -~]/.test(c)) return null;
    else out += c;
  }
  return { out, strings };
}

/** Separa argumentos no nível de fora. */
function splitArgs(text) {
  const parts = [""];
  let depth = 0;
  for (const c of text) {
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
    if (c === "," && depth === 0) parts.push("");
    else parts[parts.length - 1] += c;
  }
  return parts.map((p) => p.trim());
}

/**
 * Todo o código é reconhecido, copia ao menos um arquivo e toda escrita cai
 * sob um `mkdtempSync` do próprio script?
 */
function copiesOnlyIntoTemp(code) {
  if (code.length > COPY_PROOF_MAX_CHARS || !/\b(?:copyFileSync|cpSync)\b/.test(code)) return false;
  const stripped = stripForCopyProof(code);
  if (!stripped) return false;
  const { out, strings } = stripped;
  const imported = new Set();
  const roots = new Set(); // só origem
  const temps = new Set(); // retorno de `mkdtempSync`
  const under = new Set(); // caminho dentro de um temporário
  const results = new Set(); // retorno de `spawnSync`
  const used = new Set();
  let cpCalls = 0;
  // Um nome, uma declaração: sem sombra nem religação.
  const taken = (name) => [imported, roots, temps, under, results].some((set) => set.has(name));
  const str = (token) => strings[Number(token.slice(1))];
  /** Segmentos literais de um `join`; `..` só em origem. */
  const segments = (list, allowUp) =>
    [...list.matchAll(/#\d+/g)].every(([t]) => !str(t).includes("\\") && (allowUp || !str(t).includes("..")));
  const has = (...names) => names.every((n) => imported.has(n));
  const S = String.raw`#\d+`;
  const N = String.raw`[A-Za-z_]\w*`;
  const LIST = `((?:, ${S})*)`;
  const JOIN = String.raw`join\((${N})${LIST}\)`;
  const match = (text, pattern) => new RegExp(`^(?:${pattern})$`).exec(text);
  /** Destino: temporário, nome sob temporário, ou `join(<um deles>, literais)`. */
  const isDest = (e) => {
    if (temps.has(e) || under.has(e)) return true;
    const j = match(e, JOIN);
    return Boolean(j) && has("join") && (temps.has(j[1]) || under.has(j[1])) && segments(j[2], false);
  };
  const isSource = (e) => {
    if (match(e, S) || roots.has(e) || isDest(e)) return true;
    const j = match(e, JOIN);
    return Boolean(j) && has("join") && roots.has(j[1]) && segments(j[2], true);
  };

  for (const raw of out.split(/[\n;]/)) {
    const line = raw.trim().replace(/[ \t\r]+/g, " ");
    let m;
    if (["", "}", "})", "try {", "} finally {"].includes(line)) continue;
    if ((m = match(line, `import (?:\\{ ?([\\w ,]+?),? ?\\}|(assert)) from (${S})`))) {
      const allowed = Object.hasOwn(COPY_PROOF_IMPORTS, str(m[3])) ? COPY_PROOF_IMPORTS[str(m[3])] : null;
      const names = (m[1] ?? m[2]).split(",").map((n) => n.trim());
      for (const n of names) {
        if (!allowed?.includes(n) || taken(n)) return false;
        imported.add(n);
      }
    } else if ((m = match(line, `(test|it|describe)\\(${S}, \\(\\) => \\{`))) {
      if (!has(m[1])) return false;
    } else if ((m = match(line, `const (${N}) = mkdtempSync\\(join\\(tmpdir\\(\\), (${S})\\)\\)`))) {
      const prefix = str(m[2]);
      if (!has("mkdtempSync", "join", "tmpdir") || taken(m[1]) || !/^[\w.-]+$/.test(prefix) || prefix.includes("..")) return false;
      temps.add(m[1]);
    } else if ((m = match(line, `const (${N}) = join\\(dirname\\(fileURLToPath\\(import\\.meta\\.url\\)\\)${LIST}\\)`))) {
      if (!has("join", "dirname", "fileURLToPath") || taken(m[1]) || !segments(m[2], true)) return false;
      roots.add(m[1]);
    } else if ((m = match(line, `const (${N}) = (${JOIN})`))) {
      if (taken(m[1])) return false;
      if (isDest(m[2])) under.add(m[1]);
      else if (isSource(m[2])) roots.add(m[1]);
      else return false;
    } else if ((m = match(line, `(copyFileSync|cpSync)\\((.*)\\)`))) {
      const args = splitArgs(m[2]);
      const recursive = m[1] === "cpSync" && args.length === 3 && args[2] === "{ recursive: true }";
      if (!has(m[1]) || (args.length !== 2 && !recursive) || !isSource(args[0]) || !isDest(args[1])) return false;
      used.add(m[1]);
      if (m[1] === "cpSync") cpCalls++;
    } else if ((m = match(line, `mkdirSync\\((.*), \\{ recursive: true \\}\\)`))) {
      // `dirname` de um `join` sem segmento sobe para fora do temporário.
      const parent = match(m[1], `dirname\\((${JOIN})\\)`);
      const ok = parent ? has("dirname") && parent[3] !== "" && isDest(parent[1]) : isDest(m[1]);
      if (!has("mkdirSync") || !ok) return false;
    } else if ((m = match(line, `writeFileSync\\((.*), ${S}\\)`))) {
      if (!has("writeFileSync") || !isDest(m[1])) return false;
      used.add("writeFileSync");
    } else if ((m = match(line, `rmSync\\((${N}), \\{ recursive: true, force: true \\}\\)`))) {
      if (!has("rmSync") || !temps.has(m[1])) return false;
    } else if ((m = match(line, `(?:const (${N}) = )?spawnSync\\(process\\.execPath, \\[(.*)\\](?:, \\{ encoding: ${S} \\})?\\)`))) {
      const [script, ...rest] = splitArgs(m[2]);
      if (!has("spawnSync") || !isDest(script) || !rest.every((a) => match(a, S))) return false;
      if (m[1]) {
        if (taken(m[1])) return false;
        results.add(m[1]);
      }
      used.add("spawnSync");
    } else if ((m = match(line, `assert\\.(?:equal|strictEqual|ok|match)\\((${N})(?:\\.${N})*(?:, (?:${S}|\\d+))?\\)`))) {
      if (!has("assert") || !results.has(m[1])) return false;
    } else return false;
  }
  // `cpSync` pode trazer um symlink para dentro do temporário (por isso é a
  // única cópia ou escrita), e um script escrito pelo próprio código grava onde
  // quiser quando rodado.
  if (cpCalls > 1 || (cpCalls && (used.has("writeFileSync") || used.has("copyFileSync")))) return false;
  if (used.has("writeFileSync") && used.has("spawnSync")) return false;
  return used.has("cpSync") || used.has("copyFileSync");
}

/** Código que cita caminho protegido e usa alguma API de escrita. */
export function codeWritesProtectedPath(code, cwd = "") {
  if (typeof code !== "string" || code === "") return false;
  const cited = withoutModuleImports(code);
  const cites = PROTECTED_IN_TEXT_RES.some((re) => re.test(cited)) || (cwd !== "" && isProtectedPath(".", cwd));
  if (!cites || !WRITE_API_RES.some((re) => re.test(code))) return false;
  // De um cwd protegido o caminho relativo já é alvo: sem isenção.
  return (cwd !== "" && isProtectedPath(".", cwd)) || !copiesOnlyIntoTemp(code);
}

/** `finding.source` dos achados em código de interpretador (`isInterpreterCodeFinding`). */
const INTERPRETER_CODE_SOURCE = "interpreter-code";

/** Fontes de código de uma chamada de interpretador: inline, stdin e script. */
function interpreterCode(kind, args, stdin) {
  const inline = [];
  let scriptFile = null;
  const inlineFlags =
    kind === "python" ? new Set(["-c"]) : kind === "node" ? new Set(["-e", "--eval", "-p", "--print", "eval"]) : new Set(["-e", "-E"]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (inlineFlags.has(a)) {
      if (args[i + 1] != null) inline.push(args[i + 1]);
      i++;
      continue;
    }
    if (kind === "python" && /^-c./.test(a)) {
      inline.push(a.slice(2));
      continue;
    }
    if (kind === "perl" && /^-[a-zA-Z]*[eE]$/.test(a)) {
      if (args[i + 1] != null) inline.push(args[i + 1]);
      i++;
      continue;
    }
    if (kind === "node" && (a.startsWith("--eval=") || a.startsWith("--print="))) {
      inline.push(a.slice(a.indexOf("=") + 1));
      continue;
    }
    if (a.startsWith("-")) {
      if (kind === "python" && a === "-m") break; // módulo: opaco
      continue;
    }
    if (inline.length === 0) scriptFile = a;
    break;
  }
  return { inline, stdin: inline.length === 0 ? stdin : [], scriptFile };
}

/**
 * Formas de o Python executar um arquivo citado por caminho LITERAL (#16240):
 * `exec(open("x").read())`, `exec(compile(open("x").read(), ...))`,
 * `exec(Path("x").read_text())` e `runpy.run_path("x")`. Ficam de fora, como
 * limite aceito: caminho em variável/f-string e `import` de módulo do
 * scratchpad (`sys.path.insert` + `import helper`).
 */
const PY_EXEC_FILE_RES = [
  /\bexec\s*\(\s*(?:compile\s*\(\s*)?(?:(?:io|codecs)\.)?open\s*\(\s*[rRuU]?(["'])([^"'\n]+)\1/g,
  /\bexec\s*\(\s*(?:compile\s*\(\s*)?(?:pathlib\.)?Path\s*\(\s*[rRuU]?(["'])([^"'\n]+)\1\s*\)\s*\.read_(?:text|bytes)/g,
  /\brunpy\.run_path\s*\(\s*[rRuU]?(["'])([^"'\n]+)\1/g,
];

/** Arquivos que o código Python em `sources` executa. */
function pythonExecFiles(sources) {
  const files = new Set();
  for (const code of sources) {
    for (const re of PY_EXEC_FILE_RES) for (const m of code.matchAll(re)) files.add(m[2]);
  }
  return [...files];
}

function isInside(dir, p) {
  if (!dir) return false;
  const d = normalizePosix(toPosix(dir)).replace(/\/+$/, "");
  const q = normalizePosix(toPosix(p));
  return q === d || q.startsWith(`${d}/`);
}

// ---------------------------------------------------------------------------
// Script criado e executado no MESMO comando (#16464)
// ---------------------------------------------------------------------------
//
// No PreToolUse o arquivo de `cat > /tmp/x.py <<EOF ... EOF; python3 /tmp/x.py`
// ainda não existe: a leitura do disco devolve `null` e o script passava opaco.
// O conteúdo está no próprio comando, então é guardado aqui e analisado quando
// o mesmo comando o executa. A análise só ACRESCENTA bloqueio ao que a leitura
// do disco já decide.

/** Chaves de um caminho: o token como escrito e o resolvido contra o cwd. */
function createdKeys(file, cwd, command, env) {
  const tokens = [toPosix(file), toPosix(literalVarValue(file, command) ?? file)];
  const keys = [];
  for (const t of tokens) {
    keys.push(t);
    const p = toPosix(expandEnvPath(t, env));
    if (p.startsWith("$")) continue;
    keys.push(normalizePosix(isAnchored(p) || !cwd ? p : `${toPosix(expandEnvPath(cwd, env))}/${p}`));
  }
  return keys;
}

/** Guarda o que `cat`/`tee`/`echo`/`printf` grava em arquivo neste comando. */
function recordCreated(cmd, cmds, command, cwd, created, env, conditional) {
  const hi = headIndex(cmd.words);
  if (hi === -1) return;
  const head = basename(cmd.words[hi]);
  const args = cmd.words.slice(hi + 1);
  let text = null;
  // `>` substitui o conteúdo anterior; `>>` (e `<>`, que não trunca) acumula.
  const writes = cmd.redirects
    .filter((r) => WRITE_REDIRECTS.has(r.op) && r.op !== ">&")
    .map((r) => ({ target: r.target, append: r.op === ">>" || r.op === "&>>" || r.op === "<>" }));
  if (head === "cat") text = cmd.stdin.join("\n");
  else if (head === "echo" || head === "printf") text = args.join("\n").replace(/\\n/g, "\n");
  else if (head === "tee") {
    const from = cmd.stdin.length ? [cmd] : cmds.filter((c) => c !== cmd && c.pipeline === cmd.pipeline);
    text = from.flatMap((c) => c.stdin).join("\n");
    const append = args.some((a) => a === "--append" || /^-[A-Za-z]*a[A-Za-z]*$/.test(a));
    writes.push(...operands(args).map((target) => ({ target, append })));
  }
  if (!text) return;
  for (const { target, append } of writes) {
    for (const key of new Set(createdKeys(target, cwd, command, env))) {
      // #16608: gravação condicional pode não acontecer; o anterior continua valendo.
      created.set(key, (append || conditional) && created.has(key) ? `${created.get(key)}\n${text}` : text);
    }
  }
}

/**
 * Conteúdo que este comando gravou em `file` antes, ou `null`. Junta o que há
 * sob todas as chaves do caminho: a mesma gravação escrita de dois jeitos
 * (relativo e absoluto) não pode esconder a mais recente.
 */
function createdText(file, cwd, command, opts) {
  if (!file || !opts.created?.size) return null;
  const keys = createdKeys(file, cwd, command, opts.env ?? process.env).filter((k) => opts.created.has(k));
  return keys.length ? [...new Set(keys.map((k) => opts.created.get(k)))].join("\n") : null;
}

/** Palavras que abrem bloco cujo corpo pode não rodar. */
const CONDITIONAL_HEADS = new Set(["if", "while", "until", "for", "select", "case", "function", "{"]);

const NODE_PRELOAD_FLAGS = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader"]);

/**
 * Arquivos que a chamada do interpretador executa, para achar os criados no
 * próprio comando. No node, o valor de `--import`/`--require` é módulo
 * carregado (não é o script), e `--test` roda todos os operandos.
 */
function ranFiles(kind, args, scriptFile) {
  if (kind !== "node") return scriptFile && scriptFile !== "-" ? [scriptFile] : [];
  const preloaded = [];
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (NODE_PRELOAD_FLAGS.has(a)) {
      if (args[i + 1] != null) preloaded.push(args[++i]);
    } else if (/^--(?:import|require|loader|experimental-loader)=/.test(a)) {
      preloaded.push(a.slice(a.indexOf("=") + 1));
    } else rest.push(a);
  }
  const { inline, scriptFile: main } = interpreterCode(kind, rest, []);
  if (inline.length) return preloaded;
  const files = rest.includes("--test") ? operands(rest) : main && main !== "-" ? [main] : [];
  return [...preloaded, ...files];
}

const STRING_LITERAL = String.raw`[rRbBuU]?(?:'[^'\\\n]*'|"[^"\\\n]*")`;
const JOIN_CALL = String.raw`(?:(?:os\.)?path\.)?join\([^()\n]*\)`;
const SINK_TARGET = `(${JOIN_CALL}|${STRING_LITERAL}|(?<![\\w.])[A-Za-z_]\\w*)`;
/** Chamadas de escrita cujo alvo é o 1º argumento e dá para conferir. */
const SINGLE_TARGET_SINK_RES = [
  new RegExp(String.raw`\bopen\s*\(\s*${SINK_TARGET}\s*,\s*(?:mode\s*=\s*)?['"][rbt]*[wax+][rbt+]*['"]`, "g"),
  new RegExp(String.raw`\bPath\s*\(\s*${SINK_TARGET}\s*\)\s*\.(?:write_text|write_bytes|mkdir)\s*\(`, "g"),
  new RegExp(String.raw`${SINK_TARGET}\.(?:write_text|write_bytes)\s*\(`, "g"),
  new RegExp(String.raw`\bos\.(?:makedirs|mkdir)\s*\(\s*${SINK_TARGET}(?=\s*[,)])`, "g"),
  new RegExp(String.raw`\b(?:fs\.)?(?:writeFile|appendFile|mkdir|rm)(?:Sync)?\s*\(\s*${SINK_TARGET}(?=\s*[,)])`, "g"),
  new RegExp(String.raw`\bshutil\.rmtree\s*\(\s*${SINK_TARGET}(?=\s*[,)])`, "g"),
];

/** Expressão que devolve um diretório temporário (novo ou o do sistema). */
const TEMP_DIR_CALL = String.raw`(?:await[ \t]+)?(?:(?:fs|os|tempfile)\.)?(?:mkdtemp(?:Sync)?|tmpdir|gettempdir)\b`;

/** Pedaço de caminho literal e relativo (não descarta o que vem antes num `join`). */
const RELATIVE_LITERAL_RE = /^[rRbBuUfF]{0,2}(['"])(?![\\/~{]|[A-Za-z]:)(?:(?!\1)[^\\\n])+\1(?:[ \t]*\+.*)?$/;

/**
 * Argumentos depois do 1º de um `join` de Python: todos literais relativos,
 * nomes temporários ou nomes comprovadamente relativos. Caminho absoluto ali
 * descarta o diretório temporário.
 */
function pythonJoinArgsStayInside(rest, temp, relative) {
  const args = [""];
  for (const [token] of rest.matchAll(/,|'[^'\\\n]*'|"[^"\\\n]*"|[^,'"]+|['"]/g)) {
    if (token === ",") args.push("");
    else args[args.length - 1] += token;
  }
  if (args.shift().replace(/[\s)]/g, "") !== "") return false;
  return args.every((raw) => {
    const arg = raw.trim().replace(/[\s)]+$/, "");
    return arg === "" || RELATIVE_LITERAL_RE.test(arg) || temp.has(arg) || relative.has(arg);
  });
}

/**
 * Nomes que só guardam caminho sob um diretório temporário (`temp`): toda
 * atribuição é `mkdtemp()`/`tmpdir()` ou um `join` a partir de outro nome
 * assim, e o nome não é religado (`reboundNames`). Em Python, os demais
 * argumentos do `join` têm de ficar dentro dele; `relative` são os nomes que só
 * recebem literal relativo e servem de argumento. Limite conhecido: argumento
 * que vem de laço (`for n in [...]`) não é comprovado, então a escrita é negada
 * mesmo sob diretório temporário, se o script citar `.claude/`.
 */
function tempRootedNames(code, python) {
  const temp = new Set();
  const relative = new Set();
  const assignments = new Map();
  for (const [, name, value] of code.matchAll(/(?<![\w.])([A-Za-z_]\w*)[ \t]*=(?![=>])[ \t]*([^\n;]*)/g)) {
    if (!assignments.has(name)) assignments.set(name, []);
    assignments.get(name).push(value);
  }
  let rebound = null;
  const stable = (name) => !(rebound ??= reboundNames(code)).has(name);
  if (python) {
    for (const [name, values] of assignments) {
      if (values.every((v) => RELATIVE_LITERAL_RE.test(v.trim()) && !v.includes("..")) && stable(name)) relative.add(name);
    }
  }
  const tempValue = (value) => {
    if (new RegExp(`^${TEMP_DIR_CALL}`).test(value)) return true;
    const join = /^(?:(?:os\.)?path\.)?(?:join|mkdtemp(?:Sync)?)\(\s*(?:(?:(?:os\.)?path\.)?join\(\s*)?([A-Za-z_]\w*|(?:os\.)?tmpdir\(\))/.exec(value);
    if (!join || value.includes("..") || !(join[1].endsWith(")") || temp.has(join[1]))) return false;
    if (!python) return true;
    const call = value.replace(/[ \t]*#[^'"]*$/, "").trimEnd();
    return call.endsWith(")") && pythonJoinArgsStayInside(call.slice(join[0].length), temp, relative);
  };
  for (let round = 0; round < 3; round++) {
    for (const [name, values] of assignments) {
      if (!temp.has(name) && values.every(tempValue) && stable(name)) temp.add(name);
    }
  }
  return { temp, relative };
}

/**
 * O `(`/`[`/`{` em `open`, fechado em `close`, liga os nomes de dentro:
 * parâmetros (`def`, `function`, arrow, método, `catch`) ou alvo de atribuição
 * (desestruturação, tupla, índice).
 */
function bindsNames(code, open, close) {
  const after = code.slice(close + 1, close + 100);
  if (/^[ \t\r\n]*=(?!=)/.test(after)) return true;
  if (code[open] !== "(") return false;
  const before = code.slice(Math.max(0, open - 80), open);
  if (/\b(?:def|function)\b[ \t]*\*?[ \t]*[\w$]*[ \t]*$/.test(before)) return true;
  if (/^[ \t]*:[^=\n;{}()]{0,80}(?:=>|\{)/.test(after)) return true;
  return /^[ \t\r\n]*\{/.test(after) && !/(?<![\w.])(?:if|while|for|switch|with|await)[ \t]*$/.test(before);
}

/** Trechos entre delimitadores que ligam nomes, sem contar o que está em string. */
function boundSpans(code) {
  const strings = { "'": /'(?:[^'\\\n]|\\.)*'/y, '"': /"(?:[^"\\\n]|\\.)*"/y };
  const stack = [];
  const spans = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "\\") i++;
    else if (c === "'" || c === '"') {
      strings[c].lastIndex = i;
      if (strings[c].test(code)) i = strings[c].lastIndex - 1;
    } else if (c === "(" || c === "[" || c === "{") stack.push(i);
    else if (c === ")" || c === "]" || c === "}") {
      const open = stack.pop();
      if (open !== undefined && bindsNames(code, open, i)) spans.push([open + 1, i]);
    }
  }
  // Junta os aninhados, para cada trecho ser lido uma vez só.
  const merged = [];
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged.map(([from, to]) => code.slice(from, to));
}

/**
 * Nomes religados fora de uma atribuição simples: parâmetro (inclusive
 * `lambda` e arrow), desestruturação, atribuição múltipla, encadeada,
 * composta (`+=`, `:=`, anotada), `as` e `for ... in/of`. Tudo em tempo linear.
 */
function reboundNames(code) {
  const out = new Set();
  const addWords = (text) => {
    for (const [word] of text.matchAll(/\b[A-Za-z_]\w*/g)) out.add(word);
  };
  for (const span of boundSpans(code)) addWords(span);
  for (const m of code.matchAll(/\blambda\b((?:(?!\blambda\b)[^:\n])*):/g)) addWords(m[1]);
  for (const re of [
    /\b([A-Za-z_]\w*)\s*=>/g,
    /(?<![=!<>])=(?![=>])[ \t]*(?=([A-Za-z_]\w*)[ \t]*=(?![=>]))/g,
    /(?<![\w.])([A-Za-z_]\w*)[ \t]*(?::|\+|-|\*\*?|\/\/?|%|\|\|?|&&?|\^|<<|>>>?|\?\?)=(?!=)/g,
    /^[ \t]*([A-Za-z_]\w*)[ \t]*:[^=\n]*=/gm,
    /\bas[ \t]+([A-Za-z_]\w*)/g,
  ]) {
    for (const m of code.matchAll(re)) out.add(m[1]);
  }
  for (const segment of code.split(/[\n;:]/)) {
    // `a, b = ...`
    const eq = segment.indexOf("=");
    if (eq !== -1 && segment[eq + 1] !== "=") {
      const head = segment.slice(0, eq);
      if (head.includes(",") && /^[\w.*, \t]*$/.test(head)) addWords(head);
    }
  }
  // `for <nomes> in|of` sem `:` nem quebra de linha no meio.
  for (const segment of code.split(/[\n:]/)) {
    const start = segment.search(/\bfor\b/);
    if (start === -1) continue;
    let end = -1;
    for (const m of segment.matchAll(/\b(?:in|of)\b/g)) end = m.index;
    if (end > start) addWords(segment.slice(start + 3, end));
  }
  return out;
}

/**
 * Apaga do código as escritas cujo alvo é comprovadamente NÃO protegido: um
 * literal, ou um nome que só aparece como atribuição de literal não protegido e
 * como alvo dessas chamadas (parâmetro, laço, concatenação ou qualquer outro
 * uso deixa a chamada no lugar). O que sobra é escrita de destino desconhecido.
 */
function withoutProvablySafeWrites(code, cwd, python) {
  const chdir = /\bchdir\b/.test(code);
  const safeLiteral = (lit) => {
    const value = lit.replace(/^[rRbBuU]?['"]|['"]$/g, "");
    if (value === "" || isProtectedPath(value, cwd) || protectedRefIn([`'${value}'`])) return false;
    return !chdir || isAnchored(toPosix(value));
  };
  const sinkUses = new Map();
  for (const re of SINGLE_TARGET_SINK_RES) {
    for (const m of code.matchAll(re)) {
      if (!/^[A-Za-z_]\w*$/.test(m[1])) continue;
      const at = m.index + m[0].indexOf(m[1]);
      sinkUses.set(m[1], (sinkUses.get(m[1]) ?? new Set()).add(at));
    }
  }
  // Atribuições de literal e ocorrências de cada nome, levantadas uma vez só
  // (uma varredura por nome crescia com o quadrado das atribuições).
  let literalAssigns = null;
  let occurrences = null;
  const group = (map, key, value) => (map.has(key) ? map.get(key).push(value) : map.set(key, [value]));
  const index = () => {
    literalAssigns = new Map();
    occurrences = new Map();
    const assignRe = new RegExp(
      String.raw`^([ \t]*(?:(?:const|let|var)[ \t]+)?)([A-Za-z_]\w*)[ \t]*=[ \t]*(?:(?:pathlib\.)?Path\([ \t]*)?(${STRING_LITERAL})(?:[ \t]*\))?(?:[ \t]*;)?[ \t]*$`,
      "gm",
    );
    for (const m of code.matchAll(assignRe)) group(literalAssigns, m[2], { at: m.index + m[1].length, literal: m[3] });
    for (const m of code.matchAll(/(?<![\w.])[A-Za-z_]\w*/g)) group(occurrences, m[0], m.index);
  };
  const safeName = (name) => {
    if (!literalAssigns) index();
    const assigns = literalAssigns.get(name);
    if (!assigns) return false;
    const allowed = new Set(sinkUses.get(name));
    for (const { at, literal } of assigns) {
      if (!safeLiteral(literal)) return false;
      allowed.add(at);
    }
    return occurrences.get(name).every((at) => allowed.has(at));
  };
  const { temp, relative } = tempRootedNames(code, python);
  const verdicts = new Map();
  const isSafe = (target) => {
    if (temp.has(target)) return true;
    // `join(<temporário>, ...)`: o resultado fica sob o temporário.
    const join = /join\(\s*([A-Za-z_]\w*|(?:os\.)?tmpdir\(\))([^\n]*)\)$/.exec(target);
    if (join) {
      if (!(join[1].endsWith(")") || temp.has(join[1])) || join[2].includes("..")) return false;
      return !python || pythonJoinArgsStayInside(join[2], temp, relative);
    }
    if (target.startsWith("join") || target.includes(".join(")) return false;
    if (!/^[A-Za-z_]\w*$/.test(target)) return safeLiteral(target);
    if (!verdicts.has(target)) verdicts.set(target, safeName(target));
    return verdicts.get(target);
  };
  return SINGLE_TARGET_SINK_RES.reduce((c, re) => c.replace(re, (all, target) => (isSafe(target) ? "SAFE_WRITE" : all)), code);
}

/**
 * Acima disto os destinos das escritas não são conferidos: o hook tem prazo
 * curto, e guard que estoura o prazo fica sem decisão.
 */
const MAX_PROVABLE_CODE_CHARS = 256 * 1024;

/**
 * Como `codeWritesProtectedPath`, para script criado no próprio comando:
 * escrita com destino comprovadamente não protegido não conta, para o script
 * que só lê `.claude/` e grava em destino simples seguir passando. Devolve o
 * tipo do achado, ou `null`.
 */
function createdScriptFinding(code, cwd, python) {
  if (!codeWritesProtectedPath(code, cwd)) return null;
  if (code.length > MAX_PROVABLE_CODE_CHARS) {
    return `script criado no mesmo comando, acima de ${MAX_PROVABLE_CODE_CHARS / 1024} KB: grande demais para conferir o destino das escritas`;
  }
  const rest = withoutProvablySafeWrites(code, cwd, python);
  return WRITE_API_RES.some((re) => re.test(rest)) ? "script criado no mesmo comando" : null;
}

// ---------------------------------------------------------------------------
// Entrada principal
// ---------------------------------------------------------------------------

/**
 * Procura, em `command` (texto do Bash), uma escrita em caminho protegido.
 * Devolve `{ kind, path }` (o primeiro achado) ou `null`.
 *
 * `opts.cwd`: diretório do comando (payload do hook). `opts.projectDirs`:
 * raízes cujos scripts NÃO são lidos (repo e worktree — script versionado
 * passa por review). `opts.readFile(path)`: lê um script fora dessas raízes
 * (`/tmp/fix.py`) e devolve o texto ou `null`; sem ele, script em arquivo é
 * opaco. `opts.exists(path)`: o caminho existe? Usado só para achar o `.git`
 * de um clone dentro de diretório temporário (#15546), que volta a contar
 * como raiz do projeto.
 */
export function findProtectedPathWrite(command, opts = {}, depth = 0) {
  if (typeof command !== "string" || depth > 4) return null;
  let cwd = opts.cwd ?? "";
  const projectDirs = (opts.projectDirs ?? []).filter(Boolean);
  const cmds = tokenizeShell(command);
  // #16464: o que o comando grava (e o shell externo já gravou) e depois roda.
  const created = new Map(opts.created);
  const withCreated = { ...opts, created };
  // #16608: depois de `&&`/`||`, ou de um bloco de shell, nada garante que rode.
  let conditional = false;
  for (const cmd of cmds) {
    conditional ||= Boolean(cmd.afterAndOr) || CONDITIONAL_HEADS.has(cmd.words[0]);
    // Erro na análise de UM comando não pula os seguintes (review da PR
    // #12846: `valueOf; echo x > <protegido>` lançava no 1º e o hook liberava
    // tudo). O comando que crashou fica fail-closed quando cita caminho
    // protegido (ou roda com cwd protegido); sem isso, um bug do parser
    // travaria Bash legítimo que nem chega perto de `.claude/`.
    try {
      const r = analyzeCommand(cmd, cmds, command, cwd, projectDirs, withCreated, depth);
      if (r.finding) return r.finding;
      recordCreated(cmd, cmds, command, cwd, created, opts.env ?? process.env, conditional);
      if (r.cwd !== undefined) cwd = r.cwd;
    } catch (err) {
      const words = [...cmd.words, ...cmd.redirects.map((x) => x.target)];
      const ref = words.find((w) => isProtectedPath(w, cwd)) ?? protectedRefIn([...words, ...cmd.stdin]) ?? (isProtectedPath(".", cwd) ? cwd : null);
      if (ref) {
        return { kind: `erro na análise do comando, bloqueado por precaução (${err?.message ?? err})`, path: ref };
      }
    }
  }
  return null;
}

/** Trecho inicial do comando: `cd <literal>` ou `NOME=<literal>`, seguido de `;`, `&&` ou quebra de linha. */
const LEADING_SEGMENT_RE = /^\s*(?:cd[ \t]+(?:"[^"$`\\\n]*"|'[^'\n]*'|[^\s;&|<>()$`'"\\]+)|([A-Za-z_]\w*)=(["']?)([A-Za-z0-9_./:@+,-]+)\2)[ \t]*(?:&&|;|\r?\n)/;

/** Variáveis que o próprio bash reescreve: a atribuição no início não garante o valor. */
const SHELL_REWRITTEN_VAR_RE =
  /^(?:_|REPLY|RANDOM|SRANDOM|SECONDS|LINENO|PWD|OLDPWD|OPTARG|OPTIND|PPID|UID|EUID|GROUPS|SHLVL|HISTCMD|MAPFILE|PIPESTATUS|FUNCNAME|DIRSTACK|COLUMNS|LINES|HOSTNAME|HOSTTYPE|MACHTYPE|OSTYPE|SHELLOPTS|COPROC|(?:BASH|COMP|EPOCH|HIST|READLINE)\w*)$/;

/**
 * `.` (source) como palavra solta em qualquer posição (`then . x`, `! . x`,
 * `command . x`, `\. x`). Casa de mais (`git add . `), o que só bloqueia.
 */
const DOT_SOURCE_RE = /(?:^|[\s;&|(){}!`<>])[\\'"]*\.['"]*(?=[ \t<])/;

/**
 * `$S` / `${S}` quando `S` recebeu um literal no INÍCIO do próprio comando
 * (`S=scripts/x.ts; npx tsx $S`, #16203); `null` em qualquer dúvida. Vale só
 * uma atribuição: outra menção ao nome sem `$` (`S=...` de novo, `read S`,
 * `S+=`, `for S in`), `eval`/`source`/`.`, `$S` escapado ou entre aspas simples
 * desfazem; variável que o bash reescreve (`_`, `REPLY`...) nunca vale.
 */
function literalVarValue(token, command) {
  const m = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/.exec(token);
  if (!m) return null;
  const name = m[1] ?? m[2];
  let rest = command;
  let value = null;
  for (let seg = LEADING_SEGMENT_RE.exec(rest); seg; seg = LEADING_SEGMENT_RE.exec(rest)) {
    if (seg[1] === name) value = seg[3];
    rest = rest.slice(seg[0].length);
  }
  if (value === null || SHELL_REWRITTEN_VAR_RE.test(name)) return null;
  if (/\b(?:eval|source)\b/.test(command) || DOT_SOURCE_RE.test(command)) return null;
  if (command.includes(`'$${name}`) || command.includes(`'\${${name}`) || command.includes(`\\$${name}`) || command.includes(`\\\${${name}`)) return null;
  const bare = command.match(new RegExp(`(?<![\\w$]|\\$\\{)${name}(?!\\w)`, "g")) ?? [];
  return bare.length === 1 ? value : null;
}

const NPM_VALUE_FLAGS = new Set(["--prefix", "-C", "--workspace", "-w", "--loglevel", "--script-shell"]);

/**
 * Operandos entregues a `scripts/run-test-file.ts`, por `npm run test:file`
 * (com `run-script` e flags do npm) ou chamado direto; `null` se não for ele.
 */
function testFileRunnerOperands(head, args) {
  if (head === "npm") {
    const [run, script, ...rest] = operands(args, NPM_VALUE_FLAGS);
    return (run === "run" || run === "run-script") && script === "test:file" ? rest : null;
  }
  if (head !== "tsx" && head !== "node") return null;
  const [script, ...rest] = operands(args, NODE_PRELOAD_FLAGS);
  return script && /(^|\/)run-test-file\.ts$/.test(script) ? rest : null;
}

/**
 * Analisa um comando simples. Devolve `{ finding }` quando acha escrita em
 * caminho protegido, `{ cwd }` quando o comando muda o diretório (`cd`), ou
 * `{}`.
 */
function analyzeCommand(cmd, cmds, command, cwd, projectDirs, opts, depth) {
  const found = (finding) => ({ finding });
  // 1. Redirecionamento de escrita, em qualquer comando.
  for (const r of cmd.redirects) {
    if (!WRITE_REDIRECTS.has(r.op)) continue;
    if (r.op === ">&" && /^(\d+|-)$/.test(r.target)) continue;
    if (isProtectedPath(r.target, cwd)) return found({ kind: `redirect ${r.op}`, path: r.target });
  }
  const hi = headIndex(cmd.words);
  if (hi === -1) return {};
  let head = basename(cmd.words[hi]);
  let args = cmd.words.slice(hi + 1);
  // `npx [--yes] tsx -e ...`
  if (head === "npx" || head === "pnpx") {
    let k = 0;
    while (k < args.length && args[k].startsWith("-")) k += args[k] === "-p" || args[k] === "--package" ? 2 : 1;
    if (k >= args.length) return {};
    head = basename(args[k]);
    args = args.slice(k + 1);
  }
  // O runner de arquivo avulso (#16618) executa os operandos como `tsx --test`.
  const testFiles = testFileRunnerOperands(head, args);
  if (testFiles) {
    head = "tsx";
    args = ["--test", ...testFiles];
  }
  if (head === "cd" || head === "pushd") {
    const target = args.find((a) => !a.startsWith("-"));
    if (target && target !== "-") return { cwd: isAnchored(toPosix(target)) || !cwd ? target : `${toPosix(cwd)}/${target}` };
    return {};
  }
  // 2. Escritores de shell e de ferramenta.
  const s = structuralWrite(head, args, cwd);
  if (s && s.patchFiles) {
    const p = patchWrite(head, s, cmd, cmds, command, cwd, opts);
    if (p) return found(p);
  } else if (s) return found(s);
  if (head === "find") {
    const f = findWrite(args, cwd);
    if (f) return found(f);
  }
  if (head === "xargs") {
    const sub = xargsCommand(args);
    if (isWriterInvocation(sub)) {
      const sibling = cmds.find((c) => c.pipeline === cmd.pipeline && c !== cmd && c.words.some((w) => isProtectedPath(w, cwd)));
      const own = sub.slice(1).find((w) => isProtectedPath(w, cwd));
      if (sibling || own) return found({ kind: "xargs", path: own ?? sibling.words.find((w) => isProtectedPath(w, cwd)) });
    }
    // `xargs bash -c '...'`, `xargs sed -i ... <protegido>`
    const inner = findProtectedPathWrite(sub.map(shellQuote).join(" "), { ...opts, cwd }, depth + 1);
    return inner ? found(inner) : {};
  }
  // `./fix.sh <alvo>`: script de shell executado direto, mesmo critério do
  // `sh script.sh <alvo>` abaixo (#12812).
  if (/\.(?:sh|bash|zsh)$/.test(head)) {
    const protArg = args.find((a) => isProtectedPath(a, cwd));
    if (protArg) return found({ kind: `${head} (argumento)`, path: protArg });
    const made = createdText(cmd.words[hi], cwd, command, opts);
    if (made) {
      const inner = findProtectedPathWrite(made, { ...opts, cwd }, depth + 1);
      if (inner) return found(inner);
    }
  }
  // `source x` / `. x` de arquivo criado neste comando (#16464).
  if (head === "source" || head === ".") {
    const made = createdText(args[0], cwd, command, opts);
    if (!made) return {};
    const inner = findProtectedPathWrite(made, { ...opts, cwd }, depth + 1);
    return inner ? found(inner) : {};
  }
  // 3. Shell aninhado.
  if (SHELLS.has(head) || head === "eval") {
    const scripts = [];
    if (head === "eval") scripts.push(args.join(" "));
    else {
      const ci = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
      if (ci !== -1 && args[ci + 1] != null) scripts.push(args[ci + 1]);
      else {
        scripts.push(...cmd.stdin);
        const shOps = operands(args, new Set(["-o", "+o", "-O", "+O"]));
        const file = shOps[0];
        // #12812: `sh script.sh <alvo>` — o script recebe o caminho
        // protegido como argumento; o que ele faz com `$1` é opaco, então o
        // argumento protegido basta, esteja o script onde estiver.
        const protArg = shOps.slice(1).find((a) => isProtectedPath(a, cwd));
        if (file && protArg) return found({ kind: `${head} script (argumento)`, path: protArg });
        const text = file ? readOutsideScript(file, cwd, projectDirs, opts) : null;
        if (text) scripts.push(text);
        for (const f of file ? [file] : cmd.redirects.filter((r) => r.op === "<").map((r) => r.target)) {
          const made = createdText(f, cwd, command, opts);
          if (made) scripts.push(made);
        }
      }
    }
    for (const sc of scripts) {
      const inner = findProtectedPathWrite(sc, { ...opts, cwd }, depth + 1);
      if (inner) return found(inner);
    }
    return {};
  }
  // 4. Interpretador com código.
  const kind = interpreterKind(head);
  if (kind) {
    const { inline, stdin, scriptFile } = interpreterCode(kind, args, cmd.stdin);
    const sources = [...inline, ...stdin];
    // #12812: script FORA do projeto (`/tmp/fix.py <protegido>`) com
    // caminho protegido como argumento: o caminho chega por `sys.argv`, e o
    // código não o cita. Bloqueia quando o código usa API de escrita (ou não
    // pôde ser lido); script que só lê o argumento passa. Script versionado
    // do repo segue opaco (passa por review), como o código dele.
    // #16203: a variável resolvida só serve para RECONHECER script versionado
    // do projeto; fora disso o gate segue sobre o token original e bloqueia.
    if (scriptFile && scriptFile !== "-" && !insideProject(literalVarValue(scriptFile, command) ?? scriptFile, cwd, projectDirs, opts)) {
      const after = args.slice(args.indexOf(scriptFile) + 1);
      const protArg = after.find((a) => isProtectedPath(a, cwd) || (a.includes("=") && isProtectedPath(a.slice(a.indexOf("=") + 1), cwd)));
      if (protArg) {
        const text = readOutsideScript(scriptFile, cwd, projectDirs, opts);
        if (text == null || isUnresolvedPathToken(scriptFile) || readViaTempMap(scriptFile, cwd, projectDirs, opts) || readViaCwdExpansion(scriptFile, cwd, projectDirs, opts) || WRITE_API_RES.some((re) => re.test(text))) {
          return found({ kind: `${head} script fora do projeto (argumento)`, path: protArg });
        }
      }
    }
    // Lê um script que o interpretador executa (chamado direto, ou carregado
    // por `exec(open(...))`) e devolve o achado que o cwd sozinho já decide.
    const inspectScript = (file, how) => {
      const text = readOutsideScript(file, cwd, projectDirs, opts);
      if (text) {
        sources.push(text);
        // #15791: script legível, de fora do projeto, rodado de um cwd que
        // alcança o `.claude/` de outro checkout. O alvo é relativo ao cwd e
        // pode vir ofuscado (`fs['writeFile'+'Sync']('15503/.cl'+'aude/...')`),
        // sem caminho protegido literal nem API de escrita reconhecível:
        // qualquer escrita ou ofuscação no código bloqueia. Script só de
        // leitura segue livre; versionado do repo nunca chega aqui (`text`
        // vem nulo quando o script é do projeto).
        if (cwdReachesClaudeTree(cwd) && (WRITE_API_RES.some((re) => re.test(text)) || OBFUSCATED_CODE_RES.some((re) => re.test(text)))) {
          return found({ kind: `${head} ${how} com escrita rodado de dentro de .claude/`, path: cwd, source: INTERPRETER_CODE_SOURCE });
        }
      }
      // #15541: script fora do projeto que não deu para ler, rodado de um cwd
      // de onde caminho relativo alcança o `.claude/` dos worktrees (o próprio
      // `.claude/worktrees`, ou `.claude/`), ou de cwd já protegido. O código
      // monta o alvo relativo a esse cwd (`W + '15503/.claude/skills/...'`) e
      // não há como conferir: bloqueia. Fora desses cwds, ilegível segue opaco.
      else if (!insideProject(file, cwd, projectDirs, opts) && cwdReachesClaudeTree(cwd)) {
        return found({ kind: `${head} ${how} ilegível rodado de dentro de .claude/`, path: cwd, source: INTERPRETER_CODE_SOURCE });
      }
      return null;
    };
    if (scriptFile && scriptFile !== "-") {
      const r = inspectScript(scriptFile, "script");
      if (r) return r;
    }
    // #16240: `exec(open("<scratchpad>/helper.py").read())` vale como o script
    // chamado direto. A API de escrita mora no helper e o alvo no código que o
    // carrega (`sub("hooks/lib/x.mjs", ...)`), então os dois também são
    // conferidos JUNTOS.
    const before = sources.length;
    const ran = ranFiles(kind, args, scriptFile);
    const fromStdin = !scriptFile || scriptFile === "-";
    if (fromStdin) ran.push(...cmd.redirects.filter((r) => r.op === "<").map((r) => r.target));
    // `cat x.py | python3`
    if (fromStdin && !ran.length && !inline.length) {
      for (const c of cmds) {
        const ci = c === cmd || c.pipeline !== cmd.pipeline ? -1 : headIndex(c.words);
        if (ci !== -1 && basename(c.words[ci]) === "cat") ran.push(...operands(c.words.slice(ci + 1)));
      }
    }
    const made = ran.map((f) => createdText(f, cwd, command, opts)).filter(Boolean);
    for (const file of kind === "python" ? pythonExecFiles([...sources, ...made]) : []) {
      const madeHelper = createdText(file, cwd, command, opts);
      if (madeHelper) made.push(madeHelper);
      const r = inspectScript(file, "script carregado por exec");
      if (r) return r;
    }
    // #16464: script que este mesmo comando criou (ainda não está no disco).
    const createdKind = made.length ? createdScriptFinding([...sources, ...made].join("\n"), cwd, kind === "python") : null;
    if (createdKind) {
      return found({ kind: `${head} (${createdKind})`, path: protectedRefIn([...sources, ...made]) ?? cwd, source: INTERPRETER_CODE_SOURCE });
    }
    const joined = sources.length > before ? [sources.join("\n")] : [];
    if ([...sources, ...joined].some((code) => codeWritesProtectedPath(code, cwd))) {
      return found({ kind: `${head} (código)`, path: protectedRefIn(sources) ?? cwd, source: INTERPRETER_CODE_SOURCE });
    }
  }
  return {};
}

/**
 * `git apply`/`git am`/`patch`: o alvo está no próprio patch — stdin
 * (heredoc), arquivo (dentro ou fora do projeto: patch não é script
 * versionado), `< x.patch` ou `cat x.patch |` no mesmo pipeline.
 *
 * Patch que não dá para ler (criado no mesmo comando, `git diff | git apply`,
 * `$VAR`) bloqueia quando o texto do comando cita caminho protegido
 * (`git diff -- <protegido> > p; git apply p`); sem citação, passa — bloquear
 * todo patch ilegível pegaria `git diff A B | git apply` e `gh pr diff N |
 * git apply`, usos de portar mudança entre worktrees (review da PR #12846).
 */
function patchWrite(head, s, cmd, cmds, command, cwd, opts) {
  const texts = [...cmd.stdin];
  const files = [...s.patchFiles];
  let unreadable = false;
  const unreadableFiles = [];
  // `patch -p1 < /tmp/x.diff`: o patch chega por redirecionamento de entrada.
  if (!files.length) files.push(...cmd.redirects.filter((r) => r.op === "<").map((r) => r.target));
  if (!files.length && !texts.length) {
    for (const c of cmds) {
      if (c === cmd || c.pipeline !== cmd.pipeline) continue;
      const ci = headIndex(c.words);
      if (ci !== -1 && basename(c.words[ci]) === "cat") files.push(...operands(c.words.slice(ci + 1)));
      else unreadable = true; // produtor que não é `cat` (`git diff |`)
    }
  }
  for (const f of files) {
    const text = readPatchFile(f, s.dir, opts.readFile);
    if (text == null) {
      unreadable = true;
      unreadableFiles.push(toPosix(f));
    } else texts.push(text);
  }
  for (const t of texts) {
    const p = patchTargets(t).find((x) => isProtectedPath(x, s.dir));
    if (p) return { kind: `${head} (patch)`, path: p };
  }
  if (unreadable) {
    // #12812 (re-review da PR #12846): a citação só conta no pipeline do
    // `apply` e nos comandos que gravam o arquivo do patch (`git diff --
    // <protegido> > p`, `--output=p`). Varrer o comando inteiro bloqueava
    // `gh pr diff N | git apply && git commit -m '... .claude/hooks ...'`.
    const words = cmdsWritingPatch(cmd, cmds, unreadableFiles).flatMap((c) => [...c.words, ...c.redirects.map((r) => r.target)]);
    const ref = words.find((w) => isProtectedPath(w, cwd)) ?? protectedRefIn([words.join(" ")]);
    if (ref) return { kind: `${head} (patch ilegível; o comando cita caminho protegido)`, path: ref };
  }
  return null;
}

/** Comandos do pipeline do `apply` e os que citam (gravam) um dos arquivos de patch. */
function cmdsWritingPatch(cmd, cmds, files) {
  const mentions = (w) => {
    const p = toPosix(w);
    return files.some((f) => p === f || p.endsWith(`=${f}`) || (f.length > 1 && p.endsWith(`/${f.replace(/^\.\//, "")}`)) || f.endsWith(`/${p}`));
  };
  return cmds.filter((c) => c.pipeline === cmd.pipeline || (files.length && [...c.words, ...c.redirects.map((r) => r.target)].some(mentions)));
}

/**
 * Texto de um patch em arquivo, esteja onde estiver; `null` se ilegível. A
 * leitura é a `readFile` injetada (no hook, `readScript`, que só lê arquivo
 * regular: FIFO e `/dev/zero` não travam o hook).
 */
function readPatchFile(file, dir, readFile) {
  if (typeof readFile !== "function") return null;
  const p = toPosix(file);
  if (p.startsWith("$") || p === "-") return null;
  const abs = isAnchored(p) || !dir ? p : `${toPosix(dir)}/${p}`;
  try {
    const text = readFile(abs);
    return typeof text === "string" ? text : null;
  } catch {
    return null;
  }
}

function shellQuote(w) {
  return /^[A-Za-z0-9_./=:@%+,-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`;
}

function protectedRefIn(sources) {
  for (const code of sources) {
    for (const re of PROTECTED_IN_TEXT_RES) {
      const m = code.match(re);
      if (m) return m[0].replace(/^[^.'"]/, "");
    }
  }
  return null;
}

/**
 * Diretório temporário (scratchpad da sessão, `/tmp`, `%TEMP%`)? Cwd assim
 * não é raiz de projeto (#15541): `cd <scratchpad> && node rep.cjs` tratava o
 * script como versionado e não o lia.
 */
function isTempDir(dir) {
  const d = `${normalizePosix(toPosix(dir))}/`;
  return /\/scratchpad\//i.test(d) || /^\/(?:tmp|var\/tmp)\//.test(d) || /\/(?:AppData\/Local\/)?Temp\//i.test(d);
}

/**
 * Cwd de onde um caminho relativo alcança o `.claude/` de outro checkout
 * (#15541): o próprio `.claude/` ou `.claude/worktrees/` (pai dos worktrees),
 * ou cwd já protegido. DENTRO de um worktree (`.claude/worktrees/X/...`) não
 * conta: é o cwd normal dos subagentes.
 */
function cwdReachesClaudeTree(cwd) {
  if (!cwd) return false;
  if (isProtectedPath(".", cwd)) return true;
  const segs = normalizePosix(toPosix(cwd)).split("/").filter(Boolean);
  const idx = segs.lastIndexOf(".claude");
  return idx !== -1 && idx >= segs.length - 2 && (segs[idx + 1] ?? "worktrees") === "worktrees";
}

/** Nome de segmento que marca diretório temporário (`scratchpad`, `Temp`, `tmp`). */
const TEMP_SEGMENT_RE = /^(?:scratchpad|temp|tmp)$/i;

/**
 * Teto da busca de `.git` num cwd temporário: índice do segmento temporário
 * MAIS EXTERNO (#15548), ou -1. O `scratchpad` da sessão tem precedência: com
 * ele no caminho, a busca nunca sobe acima dele (no Windows ele fica dentro de
 * `AppData/Local/Temp`, e subir até o `Temp` abriria o resto do temporário).
 * Sem scratchpad, vale o `Temp`/`temp` mais externo ou o `/tmp`/`/var/tmp` da
 * raiz. Mais externo, e não mais interno: um subdiretório do clone chamado
 * `temp` ou `scratchpad` (`<scratchpad>/clone/test/temp`) não pode esconder o
 * `.git` do clone acima dele.
 */
function tempCeilingIndex(segs, abs) {
  const scratch = segs.findIndex((s) => /^scratchpad$/i.test(s));
  if (scratch !== -1) return scratch;
  if (abs && segs[0] === "tmp") return 0;
  if (abs && segs[0] === "var" && segs[1] === "tmp") return 1;
  return segs.findIndex((s) => /^temp$/i.test(s));
}

/** Chama `fn` em cada forma do caminho (Git Bash e Windows); 1º resultado não nulo/verdadeiro. */
function firstCandidate(path, fn) {
  for (const candidate of readCandidates(path)) {
    try {
      const r = fn(candidate);
      if (r) return r;
    } catch {
      // tenta a próxima forma do caminho
    }
  }
  return null;
}

/** Texto de um arquivo pela `readFile` injetada, em qualquer forma do caminho; `null` se ilegível. */
function readAny(path, readFile) {
  if (typeof readFile !== "function") return null;
  return firstCandidate(path, (c) => {
    const t = readFile(c);
    return typeof t === "string" ? t : null;
  });
}

/**
 * Diretório git de verdade sob `dir` (#15548), ou `null`: um `.git` que é só
 * diretório vazio (`mkdir -p x/.git`) não faz de `x` um repositório. Aceita
 * `.git/` com `HEAD` válido (`ref: refs/...` ou hash) e `objects/`, ou arquivo
 * `.git` com `gitdir: <caminho>` apontando para um diretório com `HEAD` válido
 * (worktree/submódulo). Devolve o caminho do gitdir (onde fica o `index`).
 */
function realGitDir(dir, exists, readFile) {
  const dotGit = `${dir}/.git`;
  if (!firstCandidate(dotGit, exists)) return null;
  const validHead = (gd) => {
    const head = readAny(`${gd}/HEAD`, readFile);
    return head != null && /^(?:ref: refs\/\S+|[0-9a-f]{40}(?:[0-9a-f]{24})?)\s*$/.test(head);
  };
  const asFile = readAny(dotGit, readFile);
  if (asFile != null) {
    const m = /^gitdir:\s*(\S.*?)\s*$/m.exec(asFile);
    if (!m) return null;
    const target = toPosix(m[1]);
    const gd = isAnchored(target) ? normalizePosix(target) : normalizePosix(`${dir}/${target}`);
    return validHead(gd) ? gd : null;
  }
  return validHead(dotGit) && firstCandidate(`${dotGit}/objects`, exists) ? dotGit : null;
}

/**
 * O arquivo `rel` (relativo à raiz do clone) está no índice do git (#15548)?
 * Sem `index` (`git init` sem `git add`), não está. Índice v2/v3 guarda o
 * caminho inteiro terminado em NUL; o v4 comprime o prefixo e não dá para
 * conferir assim, então conta como não versionado (o script é lido: mais
 * bloqueio, nunca menos). Índice que existe mas a leitura recusa (acima do
 * teto de 512 KB do `readScript` do hook, como o do diaria-studio) não dá para
 * conferir: aceita, que é o caso do clone de verdade do fallback (#15546).
 */
function trackedInIndex(gitDir, rel, exists, readFile) {
  const indexPath = `${gitDir}/index`;
  if (!firstCandidate(indexPath, exists)) return false;
  const text = readAny(indexPath, readFile);
  if (text == null) return true;
  if (!text.startsWith("DIRC") || text.charCodeAt(7) === 4) return false;
  const needle = `${rel}\u0000`;
  for (let pos = text.indexOf(needle); pos !== -1; pos = text.indexOf(needle, pos + 1)) {
    // `dir/rep.cjs` no índice não versiona `rep.cjs` da raiz.
    if (pos === 0 || text[pos - 1] !== "/") return true;
  }
  return false;
}

/**
 * Raiz de repositório git que contém `cwd` DENTRO do diretório temporário
 * (#15546): o próprio cwd ou um ancestral abaixo do teto temporário
 * (`tempCeilingIndex`), com um `.git` de verdade (`realGitDir`, #15548). É o
 * clone do fallback de worktree disputado (`git clone` no scratchpad). O
 * diretório temporário em si nunca conta, nem nada acima dele, nem um
 * diretório com nome de temporário dentro dele. `exists(path)` vem do hook;
 * sem ele (testes puros, filtro do despachante) não há raiz. Devolve
 * `{ root, gitDir }` ou `null`.
 */
function tempGitRoot(cwd, exists, readFile) {
  if (typeof exists !== "function") return null;
  const norm = normalizePosix(toPosix(cwd));
  const abs = norm.startsWith("/");
  const segs = norm.split("/").filter(Boolean);
  const tempIdx = tempCeilingIndex(segs, abs);
  if (tempIdx === -1) return null;
  for (let i = segs.length; i > tempIdx + 1; i--) {
    if (TEMP_SEGMENT_RE.test(segs[i - 1])) continue;
    const dir = (abs ? "/" : "") + segs.slice(0, i).join("/");
    const gitDir = realGitDir(dir, exists, readFile);
    if (gitDir) return { root: dir, gitDir };
  }
  return null;
}

/**
 * Raiz git (`.git` de verdade, #15548) mais próxima de `abs`, subindo a
 * partir do diretório do arquivo (#15814). `{ root, gitDir }` ou `null`.
 */
function gitRootOf(abs, exists, readFile) {
  if (typeof exists !== "function") return null;
  const segs = normalizePosix(toPosix(abs)).split("/").filter(Boolean);
  const lead = abs.startsWith("/") ? "/" : "";
  for (let i = segs.length - 1; i > 0; i--) {
    const dir = lead + segs.slice(0, i).join("/");
    const gitDir = realGitDir(dir, exists, readFile);
    if (gitDir) return { root: dir, gitDir };
  }
  return null;
}

/**
 * O índice inteiro como Buffer (#15814). O `readFile` do hook recusa arquivo
 * acima de 512 KB e o índice do repositório real passa disso, então, com
 * `exists` (processo do hook, nunca o filtro do despachante nem os testes
 * puros), lê direto do disco. `null` se não der.
 */
function readIndexBuffer(indexPath, opts) {
  if (typeof opts.exists === "function") {
    for (const candidate of readCandidates(indexPath)) {
      try {
        if (statSync(candidate).size > INDEX_MAX_BYTES) return null;
        return readFileSync(candidate);
      } catch {
        // tenta a próxima forma do caminho
      }
    }
  }
  const injected = readAny(indexPath, opts.readFile);
  // O `readFile` injetado decodifica como UTF-8: byte >= 0x80 do índice
  // (flags de nome longo, sha) vira U+FFFD e já não é o índice. Sem como
  // reconstituir, não afirma nada (`null`).
  if (injected == null || injected.includes("�")) return null;
  return Buffer.from(injected, "utf8");
}

const INDEX_MAX_BYTES = 256 * 1024 * 1024;

/**
 * `rel` está no índice `gitDir/index`? `true`/`false`, ou `null` quando não
 * dá para afirmar (índice ilegível ou v4, que comprime o prefixo do caminho).
 * Sem `index` (`git init` sem `git add`) é `false`.
 */
function indexHasPath(gitDir, rel, opts) {
  const indexPath = `${gitDir}/index`;
  if (!firstCandidate(indexPath, opts.exists)) return false;
  const buf = readIndexBuffer(indexPath, opts);
  if (buf == null || buf.length < 12 || buf.toString("latin1", 0, 4) !== "DIRC") return null;
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3) return null;
  const want = Buffer.from(rel, "utf8");
  // #15885: percorre as entradas (62 bytes fixos, +2 com o extended flag do
  // v3, o caminho até o NUL e o preenchimento até múltiplo de 8). Comparar o
  // caminho da entrada inteira não casa o fim de outro nome (`fix.cjs` em
  // `scripts/hotfix.cjs`) nem depende do comprimento no campo flags.
  const count = buf.readUInt32BE(8);
  let pos = 12;
  for (let n = 0; n < count; n++) {
    if (pos + 62 > buf.length) return null;
    const flags = buf.readUInt16BE(pos + 60);
    const nameAt = pos + 62 + (version === 3 && (flags & 0x4000) !== 0 ? 2 : 0);
    const end = buf.indexOf(0, nameAt);
    if (end === -1) return null;
    if (end - nameAt === want.length && buf.compare(want, 0, want.length, nameAt, end) === 0) return true;
    pos += Math.ceil((end + 1 - pos) / 8) * 8;
  }
  return false;
}

/**
 * Script sob uma raiz do projeto: é versionado (#15814)? Só um arquivo que o
 * git de fato desconhece (`false`) deixa de ser "do projeto"; sem como saber
 * (sem `exists`, sem `.git`, índice ilegível ou v4) segue valendo como do
 * projeto, que era o comportamento anterior. No filtro do despachante (sem
 * `exists`) o `readFile` é chamado uma vez como sonda, para o hook rodar de
 * verdade e conferir o índice (custo: um processo do hook por interpretador
 * com arquivo de script dentro do projeto).
 */
function versionedInProject(abs, cwd, opts) {
  if (typeof opts.exists !== "function") {
    if (typeof opts.readFile === "function") {
      try {
        opts.readFile(abs);
      } catch {
        // sonda: só avisa que o hook precisa decidir
      }
    }
    return true;
  }
  const root = gitRootOf(abs, opts.exists, opts.readFile);
  if (!root) return true;
  const rootNorm = normalizePosix(toPosix(root.root)).replace(/\/+$/, "");
  const rel = normalizePosix(toPosix(abs)).slice(rootNorm.length + 1);
  return indexHasPath(root.gitDir, rel, opts) !== false;
}

/** `file` (relativo a `cwd`) mora dentro de uma raiz do projeto ou do cwd? */
function insideProject(file, cwd, projectDirs, opts = {}) {
  const env = opts.env ?? process.env;
  cwd = expandEnvPath(cwd, env);
  const p = toPosix(expandEnvPath(file, env));
  // `$S/fix.py`: onde mora só se sabe ao rodar; não prova que é do projeto
  // (0 usos com argumento protegido nos transcripts, #12812).
  if (p.startsWith("$")) return false;
  // #15731: a expansão serve só para LER o script e acrescentar bloqueio, nunca
  // para provar que ele é do projeto: `$HOME/...` e `~/...` seguem "fora".
  if (/^[$~]/.test(file)) return false;
  const abs = isAnchored(p) ? p : `${toPosix(cwd)}/${p}`;
  // #15814: sob uma raiz do projeto, "do projeto" só vale para script
  // versionado; arquivo que o git não conhece (`fix.cjs` solto na raiz do
  // worktree, `.claude/worktrees/rep.cjs`) não passou por review e é lido como
  // os de fora.
  if (projectDirs.filter(Boolean).some((r) => isInside(r, abs))) return versionedInProject(abs, cwd, opts);
  if (!cwd) return false;
  // O cwd conta como raiz (clone fora do CLAUDE_PROJECT_DIR, item 33), salvo
  // diretório temporário: lá mora script solto, não versionado (#15541). Num
  // clone git dentro do temporário (#15546), a raiz é a do clone, e só o
  // script que está no índice dele conta como versionado (#15548).
  if (!isTempDir(cwd)) return isInside(cwd, abs) && versionedInProject(abs, cwd, opts);
  const clone = tempGitRoot(cwd, opts.exists, opts.readFile);
  if (!clone || !isInside(clone.root, abs)) return false;
  const rel = normalizePosix(toPosix(abs)).slice(normalizePosix(toPosix(clone.root)).replace(/\/+$/, "").length + 1);
  return trackedInIndex(clone.gitDir, rel, opts.exists, opts.readFile);
}

/**
 * Caminho no formato do Git Bash (`/c/Users/...`) também na forma do Windows
 * (`C:/Users/...`), que o `node` nativo do hook consegue abrir (#15541).
 */
function readCandidates(abs, platform = process.platform) {
  const out = [];
  const addForms = (p) => {
    out.push(p);
    const m = /^\/([A-Za-z])\/(.*)$/.exec(p);
    if (m) out.push(`${m[1].toUpperCase()}:/${m[2]}`);
  };
  addForms(abs);
  // #15731: `/tmp` e `/var/tmp` do Git Bash são o `%TEMP%` do Windows, que o
  // `node` nativo do hook não sabe: lá `/tmp/x.mjs` vira `C:\tmp\x.mjs`, que
  // não existe, e o script passava sem ser lido. Tenta também sob os
  // diretórios temporários do ambiente (no Linux o 1º candidato já serve).
  // Só no Windows: em Linux/macOS `/tmp` é o próprio `/tmp` (sem mudança).
  const t = platform === "win32" ? /^\/(?:var\/)?tmp(\/.*)?$/.exec(abs) : null;
  if (t) {
    for (const v of TEMP_ENV_VARS) {
      const dir = process.env[v];
      if (dir) addForms(`${toPosix(dir).replace(/\/+$/, "")}${t[1] ?? ""}`);
    }
  }
  return [...new Set(out)];
}

/**
 * Token de script cujo caminho só o shell resolveria: `$VAR/..`, `${VAR}/..`,
 * `~/..` (#15731). O hook lê o arquivo
 * por expansão própria, mas esse caminho continua "não verificável": onde o
 * script ficava ilegível e bloqueava, segue bloqueando.
 */
function isUnresolvedPathToken(file) {
  if (typeof file !== "string") return false;
  if (/^[$~]/.test(file)) return true;
  return false;
}

/** Variáveis que apontam para o diretório temporário (#15731). */
const TEMP_ENV_VARS = Object.freeze(["TMPDIR", "TEMP", "TMP"]);

/** Variáveis expandidas num caminho iniciado por `$VAR`, `${VAR}` ou `~` (#15731). */
const EXPANDABLE_ENV_VARS = Object.freeze([...TEMP_ENV_VARS, "HOME", "USERPROFILE", "LOCALAPPDATA"]);

/**
 * `$TEMP/ed.mjs`, `${TMPDIR}/ed.mjs`, `~/ed.mjs` → caminho real (#15731). No
 * Windows o hábito é gravar o script em `$TEMP`; o hook roda sem shell e via
 * `$` no início o caminho nunca era resolvido, então o script não era lido.
 * Só variáveis de diretório temporário e de home (nunca `CLAUDE_PROJECT_DIR`:
 * script do projeto segue opaco, passa por review). Variável não definida
 * deixa o caminho como está.
 */
function expandEnvPath(p, env) {
  if (typeof p !== "string" || !env) return p;
  const m = /^(?:\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|(~))(?=[\\/]|$)/.exec(p);
  if (!m) return p;
  const name = m[1] ?? m[2];
  const value = name ? (EXPANDABLE_ENV_VARS.includes(name) ? env[name] : undefined) : env.HOME ?? env.USERPROFILE;
  if (!value) return p;
  return `${toPosix(value).replace(/\/+$/, "")}${toPosix(p.slice(m[0].length))}`;
}

/**
 * #15731: o script só foi lido por causa do remapeamento `/tmp` -> `%TEMP%`
 * do Windows (nenhuma forma literal do caminho existe)? Então, para o gate de
 * argumento protegido, segue "não verificável", como era antes: bloqueia.
 */
function readViaTempMap(file, cwd, projectDirs, opts) {
  return readOutsideScriptEx(file, cwd, projectDirs, opts).viaTemp;
}

/**
 * #15731: o script relativo só foi achado porque o CWD (`$TEMP/..`, `~/..`) foi
 * expandido? O cwd original é "não verificável" (no master caía em temp dir e
 * script ilegível bloqueava): a expansão só acrescenta bloqueio, nunca libera.
 */
function readViaCwdExpansion(file, cwd, projectDirs, opts) {
  return readOutsideScriptEx(file, cwd, projectDirs, opts).viaCwd;
}

/** Texto de um script em arquivo FORA das raízes do projeto, ou `null`. */
function readOutsideScript(file, cwd, projectDirs, opts) {
  return readOutsideScriptEx(file, cwd, projectDirs, opts).text;
}

function readOutsideScriptEx(file, cwd, projectDirs, opts) {
  const none = { text: null, viaTemp: false, viaCwd: false };
  const readFile = opts?.readFile;
  if (typeof readFile !== "function") return none;
  const env = opts.env ?? process.env;
  const p = toPosix(expandEnvPath(file, env));
  if (p.startsWith("$")) return none;
  const abs = isAnchored(p) ? p : `${toPosix(expandEnvPath(cwd, env))}/${p}`;
  const viaCwd = !isAnchored(p) && typeof cwd === "string" && expandEnvPath(cwd, env) !== cwd;
  if (insideProject(file, cwd, projectDirs, opts)) return none;
  const target = isAnchored(p) ? abs : normalizePosix(abs);
  const literal = new Set(readCandidates(target, "linux"));
  for (const candidate of readCandidates(target, opts.platform ?? process.platform)) {
    try {
      const text = readFile(candidate);
      if (typeof text === "string") return { text, viaTemp: !literal.has(candidate), viaCwd };
    } catch {
      // tenta a próxima forma do caminho
    }
  }
  return none;
}

/** Decisão completa do hook: achado ou `null`. */
export function shouldBlockProtectedPathWrite(payload, opts = {}) {
  if (!payload || (payload.tool_name && payload.tool_name !== "Bash")) return null;
  const command = payload.tool_input?.command;
  return findProtectedPathWrite(command, { ...opts, cwd: opts.cwd ?? payload.cwd ?? "" });
}

/** O achado veio de código de interpretador (`node -e`, `python -c`, heredoc, script em /tmp)? */
export function isInterpreterCodeFinding(finding) {
  return finding?.source === INTERPRETER_CODE_SOURCE;
}

/**
 * #12780 (decisão do editor, 11/11/2026): o guard não afrouxa para texto
 * citado dentro do código — duas revisões acharam bypass ao descartar prosa.
 * A mensagem passa a dizer o contorno: o caminho sai do CÓDIGO e vai para um
 * arquivo de dados que o script lê.
 */
export const INTERPRETER_TEXT_WORKAROUND =
  "Se o alvo da escrita NÃO é um caminho protegido e o caminho só aparece como texto dentro do dado " +
  "(uma nota, o corpo de uma mensagem gravada em `plan.json`), o bloqueio dispara mesmo assim: o guard " +
  "lê o código inteiro e não separa alvo de texto (#12780, decisão de manter o guard). Contorno: grave o " +
  "script num arquivo no scratchpad da sessão e rode-o (`node <scratchpad>/x.cjs`), com o texto que cita o " +
  "caminho num arquivo de dados à parte (escrito pelo Write) que o script lê; o guard também lê scripts " +
  "fora do projeto, então o caminho não pode estar no código do script. Para um JSON pequeno, o próprio " +
  "Write/Edit no arquivo-alvo dispensa o script.";

/**
 * #16799: achados de exclusão, em que o Edit/Write não serve (nenhum dos dois
 * apaga). A mensagem não monta comando: o alvo que o detector lê pode vir
 * cortado por substituição de comando ou ser relativo, e apagaria outra coisa.
 */
const DELETE_KINDS = new Set(["rm", "unlink", "rmdir", "git rm"]);

function protectedPathDeleteReason(finding) {
  return (
    `Exclusão via Bash em caminho protegido bloqueada (#12009): \`${finding.path}\` como alvo de ${finding.kind}. ` +
    "A exclusão é do editor: o Edit/Write não apaga, e a liberação no chat não muda este bloqueio. " +
    "Peça a ele informando o alvo completo, conferido por você (o trecho acima pode estar cortado ou ser " +
    "relativo), e nunca apague por outro caminho: o subagente entrega o resto com `REFS #N, NÃO CLOSES` e " +
    "reporta o pedido ao coordenador (item 34 de context/overnight-dispatch-rules.md)."
  );
}

export function protectedPathWriteReason(finding) {
  if (DELETE_KINDS.has(finding.kind)) return protectedPathDeleteReason(finding);
  return (
    `Escrita via Bash em caminho protegido bloqueada (#12009): \`${finding.path}\` como alvo de ${finding.kind}. ` +
    "`.claude/{skills,agents,hooks,commands,rules,output-styles}`, `.claude/settings*.json`, `.mcp.json`, `.git/hooks` e `.git/config` " +
    "só se alteram pelo Edit/Write, que passam pela checagem de caminho protegido do Claude Code (prompt ao " +
    "editor; no modo agendado, negação). Use o Edit/Write. Se o Edit/Write foi negado, não contorne por " +
    "Bash/Python: entregue o resto com `REFS #N, NÃO CLOSES` e reporte ao coordenador os arquivos de `.claude/` " +
    "que faltaram (item 34 de context/overnight-dispatch-rules.md). Leitura (cat, grep, git diff/show) segue livre." +
    (isInterpreterCodeFinding(finding) ? ` ${INTERPRETER_TEXT_WORKAROUND}` : "")
  );
}
