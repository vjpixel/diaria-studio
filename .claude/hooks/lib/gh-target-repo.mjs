// De qual repositório é o PR de um `gh pr create`/`gh pr merge`? (#10618)
//
// Desde que as rodadas passaram a trabalhar issues do `vjpixel/diaria-design`,
// os hooks de `.claude/hooks/` disparavam também em PR do outro repo: o guard
// do snapshot procurou `test/orchestrator-prompt.test.ts` dentro do
// diaria-design e bloqueou (vjpixel/diaria-design#23), e o merge do
// diaria-design esperou o merge lock do diaria-studio. Decisão do editor
// (20/10/2026, #10618) e do coordenador (review da PR #10668):
//
//   - PULAM PR de outro repo (regra específica do diaria-studio):
//     snapshot do orchestrator, tsc e test-runner deste repo, e o conserto
//     de `Closes #N` do `pr-create-review.mjs`;
//   - POR REPO (lido no repo do PR): merge lock, concessão de janela
//     (`merge_grant`) e auto-autorização (`self_authorized_merge`);
//   - VALEM EM TODO REPO: o review automatizado, a identidade do guard do
//     #5716 (quem é coordenadora) e o guard de PII/artefato de runtime.
//
// Resolução, por SEGMENTO `gh pr <sub>` do comando (todos, não só o último —
// um `gh pr merge 1 && gh pr merge 2 -R outro` mexe em dois repos):
//   1. `-R`/`--repo`, URL de PR como argumento e `GH_REPO=` no prefixo. Valor
//      presente mas ilegível (`$REPO`, `ghe.host/o/r`, conflito entre -R e
//      URL) → ESTRITO: diaria-studio, nunca cai pro cwd.
//   2. Sem nada explícito: `origin` do diretório de um `cd X` anterior no
//      comando, senão do cwd. É HEURÍSTICA — o `gh` também respeita
//      `gh repo set-default` e remote `upstream`, que este helper ignora.
//      Quando o comando tem `cd` (o guard de merge passa `cdStrict`), o lock
//      do diaria-studio também entra na conta.
//   3. ALLOWLIST: um repo só é tratado como "de fora" se estiver em
//      `platform.config.json → issue_repos`. Qualquer outro (typo, fork,
//      origin renomeado) recebe as regras do diaria-studio. EXCEÇÃO (#11482):
//      os hooks de `gh pr create` (`isForeignRepoGhCommand`, `isForeignRepoPrUrl`)
//      pulam QUALQUER repo determinado que não seja o diaria-studio — sem lock
//      em jogo, a allowlist só forçava o escape hatch em PR de outro projeto
//      (`gh pr create -R vjpixel/fluxo-criativo`, #11467).
//
// MERGE — ÔNUS DA PROVA INVERTIDO (re-verificação da PR #10668): os hooks de
// merge usam `resolveMergeTargets`, não `resolveGhTargets`. O lock do
// diaria-studio entra SEMPRE, salvo quando o comando inteiro casa a whitelist
// estrita de `parseStrictMerge` (um único `gh pr merge N|<URL canônica>` com
// flags booleanas conhecidas e `-R`/`--repo` canônico, opcionalmente
// `cd /abs && ` e `2>&1 | tail -N`). Fora dela, concessão nenhuma conta.
// As regras abaixo (`resolveGhTargets`) seguem valendo pros hooks de create.
//
// FAIL-CLOSED (verificação da PR #10668): o resolver só confia num comando
// em FORMA SIMPLES — palavras + separadores `&&` `;` `||` `|` newline, `cd X`
// opcional, `-R`/`--repo`/URL. Qualquer `&` solto, `|&`, `#`, `(` `)` `{` `}`,
// `$(`, crase, `<<`, pushd/popd, eval, `bash -c`/`sh -c`, xargs, ou prefixo
// antes do `gh` (atribuição de env, `env`, `command`, caminho até o gh, flag
// global antes de `pr merge`) torna o comando COMPLEXO: o alvo vira o
// diaria-studio + todo repo permitido que o comando possa mencionar (texto,
// `origin` do cwd e de cada `cd`/`pushd`), e quem chama confere TODOS os locks
// e ignora concessão/auto-autorização. Detectar SE o comando é um merge é
// outra função (`isGhPrMergeCommand`, #10681/#10688) — aqui só se decide QUAL
// repo ele toca.
//
// Self-contained (só `node:*`), como os outros módulos de `hooks/lib/`. A
// constante do repo default, `normalizeRepoSlug` e o nome do arquivo de lock
// são espelho de `scripts/lib/issue-repos.ts`, paridade travada por
// `test/issue-repos-10618.test.ts`.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, posix, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { findGhPrMergeInvocations, mergeTargetHints, requiresStrict } from "./gh-pr-merge-command.mjs";

export const DIARIA_STUDIO_REPO = "vjpixel/diaria-studio";

const REPO_SLUG_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)$/;

/** Mesmo contrato de `normalizeRepoSlug` em `scripts/lib/issue-repos.ts`:
 * `OWNER/REPO` ou `github.com/OWNER/REPO` (URL https e `.git` aceitos). Owner
 * com `--` interno é recusado (o GitHub não aceita). */
export function normalizeRepoSlug(input) {
  if (typeof input !== "string") return null;
  let s = input.trim();
  if (s === "") return null;
  s = s.replace(/^https?:\/\//i, "").replace(/^(?:www\.)?github\.com\//i, "");
  s = s.replace(/\.git$/i, "").replace(/\/+$/, "");
  const m = REPO_SLUG_RE.exec(s);
  if (!m || m[1].includes("--")) return null;
  return `${m[1]}/${m[2]}`.toLowerCase();
}

/** Owner/repo de uma URL de remote git (https, ou ssh com usuário `git` no host github.com). */
export function repoFromRemoteUrl(url) {
  if (typeof url !== "string") return null;
  const s = url.trim();
  // Montado em partes: o literal usuário+arroba+host casa o guard de PII do #6753.
  // `ssh://git@github.com[:porta]/o/r` e `ssh://git@ssh.github.com:443/o/r`.
  const sshUrl = new RegExp("^ssh://git" + "@" + "(?:ssh\\.)?github\\.com(?::\\d+)?/(.+)$", "i").exec(s);
  if (sshUrl) return normalizeRepoSlug(sshUrl[1]);
  // Forma scp: `git` + arroba + `github.com:o/r` ou `ssh.github.com:o/r`.
  const scp = new RegExp("^git" + "@" + "(?:ssh\\.)?github\\.com:(.+)$", "i").exec(s);
  if (scp) return normalizeRepoSlug(scp[1]);
  const https = /^https?:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/(.+)$/i.exec(s);
  if (https) return normalizeRepoSlug(https[1]);
  // Alias de host (`github-work:o/r` do ~/.ssh/config) ou qualquer outro: null
  // — quem decide trata origin desconhecido como NÃO provado (estrito).
  return null;
}

/** Espelho de `mergeLockFileName` (`scripts/lib/issue-repos.ts`). */
export function mergeLockFileName(repo = DIARIA_STUDIO_REPO) {
  const slug = normalizeRepoSlug(repo ?? "") ?? DIARIA_STUDIO_REPO;
  if (slug === DIARIA_STUDIO_REPO) return ".merge-lock.json";
  return `.merge-lock--${slug.replace("/", "--")}.json`;
}

/** Raiz do checkout do diaria-studio de onde este arquivo foi carregado. */
const HOOK_REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const allowedCache = new Map();

/**
 * Repos de FORA que as rodadas atendem: `platform.config.json → issue_repos`
 * menos o default. Config ausente/ilegível → conjunto vazio (tudo vira
 * diaria-studio, que é o lado estrito). Cacheado por raiz.
 */
export function loadAllowedForeignRepos(root = HOOK_REPO_ROOT) {
  if (allowedCache.has(root)) return allowedCache.get(root);
  const out = new Set();
  try {
    const cfg = JSON.parse(readFileSync(join(root, "platform.config.json"), "utf8"));
    for (const item of Array.isArray(cfg?.issue_repos) ? cfg.issue_repos : []) {
      const slug = normalizeRepoSlug(typeof item === "string" ? item : "");
      if (slug && slug !== DIARIA_STUDIO_REPO) out.add(slug);
    }
  } catch {
    // sem config: nenhum repo de fora
  }
  allowedCache.set(root, out);
  return out;
}

/** #14431: quoted stdin heredocs for message/data commands are opaque.
 * Keep commands after the closing delimiter; never strip shell consumers or
 * unquoted delimiters (whose bodies can execute substitutions).
 */
export function withoutMessageHeredocs(command) {
  if (typeof command !== "string") return command;
  const lines = command.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i];
    const m = /^(.*?)<<(-?)[ \t]*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)")[ \t]*$/.exec(header);
    if (!m) continue;
    const words = splitShellWords(m[1]);
    // Only a direct gh message command or cat writing a file. No pipeline,
    // chained consumer, or shell wrapper can reinterpret the body here.
    if (words.some((w) => SEPARATORS.has(w))) continue;
    const ghMessage = words[0] === "gh" && ["pr", "issue"].includes(words[1]) && words[2] === "create";
    const catFile = words[0] === "cat" && /^cat\s+>\s*[^|;&<>]+$/.test(m[1].trim());
    if (!ghMessage && !catFile) continue;
    if (ghMessage && !words.some((w, k) => (w === "--body-file" || w === "-F") && words[k + 1] === "-" || w === "--body-file=-")) continue;
    const delim = m[3] ?? m[4];
    let end = i + 1;
    while (end < lines.length && (m[2] ? lines[end].replace(/^\t+/, "") : lines[end]) !== delim) end++;
    if (end === lines.length) continue;
    // #14449: o arquivo escrito pelo `cat` pode ser EXECUTADO depois
    // (`bash F`, `source F`, `sh < F`, `F`) — aí o corpo é comando, não dado.
    // Só vira dado quando toda menção posterior ao arquivo é valor de flag de
    // mensagem (`--body-file F`, `-F F`); qualquer outra menção mantém o corpo.
    if (catFile && !fileOnlyUsedAsMessage(catTarget(m[1]), lines.slice(end + 1).join("\n"))) continue;
    lines[i] = m[1];
    lines.splice(i + 1, end - i);
  }
  return lines.join("\n");
}

/** Caminho de `cat > F` (aspas simples/duplas em volta tiradas). */
function catTarget(prefix) {
  const raw = prefix.trim().replace(/^cat\s+>\s*/, "").trim();
  return raw.replace(/^(['"])(.*)\1$/, "$2");
}

const MESSAGE_FILE_FLAG_BEFORE = /(?:--body-file[= ]|(?:^|\s)-F[= ]?)\s*$/;

/**
 * #14449: `true` quando toda menção a `file` (caminho inteiro ou só o nome
 * do arquivo, como palavra própria) em `rest` é valor de `--body-file`/`-F`.
 * Sem menção nenhuma também é `true` (o arquivo não é lido no comando).
 * Na dúvida (nome vazio, menção em outra posição), `false`: o corpo segue
 * sendo lido como comando, o lado conservador.
 */
function fileOnlyUsedAsMessage(file, rest) {
  if (typeof file !== "string" || file === "") return false;
  const base = file.split("/").pop();
  if (!base) return false;
  const token = /[^\s"'`<>;|&()=]+/g;
  for (let t = token.exec(rest); t !== null; t = token.exec(rest)) {
    const w = t[0];
    if (w !== file && w !== base && !w.endsWith(`/${base}`)) continue;
    const before = rest.slice(0, t.index).replace(/["']$/, "");
    if (!MESSAGE_FILE_FLAG_BEFORE.test(before)) return false;
  }
  return true;
}

const SEPARATORS = new Set(["&&", "||", ";", "|", "\n", "&", "|&"]);

/** Fim (índice depois da aspa de fecho) de um trecho entre aspas duplas que
 * começa em `from` (logo depois da aspa de abertura). `$(…)` e crase lá
 * dentro são pulados inteiros — uma `"` dentro deles não fecha a aspa (#10776). */
function doubleQuoteEnd(s, from) {
  let j = from;
  while (j < s.length) {
    const c = s[j];
    if (c === "\\") j += 2;
    else if (c === '"') return j + 1;
    else if (c === "$" && s[j + 1] === "(") j = substitutionEnd(s, j + 2);
    else if (c === "`") j = backtickEnd(s, j + 1);
    else j++;
  }
  return s.length;
}

/** Fim (índice depois da crase de fecho) de uma substituição por crase. */
function backtickEnd(s, from) {
  let j = from;
  while (j < s.length) {
    if (s[j] === "\\") j += 2;
    else if (s[j] === "`") return j + 1;
    else j++;
  }
  return s.length;
}

/**
 * #10776 — fim (índice depois do `)` de fecho) de uma substituição `$(…)` que
 * começa em `from` (logo depois do `$(`). Respeita aspas, crase, `$(…)`
 * aninhado, comentário e CORPO DE HEREDOC: no corpo, aspas e parênteses são
 * texto (`Monitor de 27"` num `$(cat <<'EOF' … EOF)` não abre aspa nenhuma).
 * Como no bash, dentro de `$(…)` o heredoc também fecha numa linha `D)`/`D )`.
 * Sem fecho (entrada truncada, `case … )` desbalanceado): o resto todo.
 */
function substitutionEnd(s, from) {
  const n = s.length;
  let depth = 1;
  let i = from;
  let atWordStart = true;
  const pending = []; // heredocs abertos nesta linha: { delim, strip }
  while (i < n) {
    const ch = s[i];
    if (ch === "\\") {
      i += 2;
      atWordStart = false;
      continue;
    }
    if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      i = end === -1 ? n : end + 1;
      atWordStart = false;
      continue;
    }
    if (ch === '"') {
      i = doubleQuoteEnd(s, i + 1);
      atWordStart = false;
      continue;
    }
    if (ch === "`") {
      i = backtickEnd(s, i + 1);
      atWordStart = false;
      continue;
    }
    if (ch === "$" && s[i + 1] === "(") {
      i = substitutionEnd(s, i + 2);
      atWordStart = false;
      continue;
    }
    if (ch === "#" && atWordStart) {
      while (i < n && s[i] !== "\n") i++;
      continue;
    }
    if (ch === "<" && s[i + 1] === "<" && s[i + 2] !== "<") {
      i += 2;
      const strip = s[i] === "-";
      if (strip) i++;
      while (s[i] === " " || s[i] === "\t") i++;
      let delim = "";
      while (i < n && !" \t\n;|&<>()".includes(s[i])) {
        if (s[i] === "'" || s[i] === '"') {
          const q = s[i];
          const end = s.indexOf(q, i + 1);
          const stop = end === -1 ? n : end;
          delim += s.slice(i + 1, stop);
          i = stop + 1;
        } else if (s[i] === "\\" && i + 1 < n) {
          delim += s[i + 1];
          i += 2;
        } else {
          delim += s[i];
          i++;
        }
      }
      if (delim !== "") pending.push({ delim, strip });
      atWordStart = false;
      continue;
    }
    if (ch === "\n") {
      i++;
      atWordStart = true;
      while (pending.length > 0) {
        const { delim, strip } = pending.shift();
        let closedByParen = false;
        while (i < n) {
          const nl = s.indexOf("\n", i);
          const lineEnd = nl === -1 ? n : nl;
          const raw = s.slice(i, lineEnd);
          const lead = strip ? /^\t*/.exec(raw)[0].length : 0;
          const line = raw.slice(lead);
          if (line === delim) {
            i = nl === -1 ? n : nl + 1;
            break;
          }
          const gap = line.startsWith(delim) ? /^[ \t]*\)/.exec(line.slice(delim.length)) : null;
          if (gap) {
            // `D)`: fecha o heredoc E volta a ler a partir do `)`.
            i += lead + delim.length + gap[0].length - 1;
            closedByParen = true;
            break;
          }
          i = nl === -1 ? n : nl + 1;
        }
        if (closedByParen) {
          pending.length = 0;
          break;
        }
      }
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")" && --depth === 0) return i + 1;
    atWordStart = " \t;|&(".includes(ch);
    i++;
  }
  return n;
}

/** A palavra tem algo que o shell EXECUTA ao expandir (`$(…)` ou crase). */
function hasCommandSubstitution(w) {
  return typeof w === "string" && (w.includes("$(") || w.includes("`"));
}

/**
 * #10776 — valor de `--body`/`--title` que é só TEXTO: sem `$(…)`/crase, ou
 * exatamente `$(cat <<'D' … D)` com delimitador aspado (o corpo é literal e
 * nada mais roda na substituição). Qualquer outra substituição pode executar
 * comando — não é "só texto" e segue contando.
 */
export function isInertMessageValue(w) {
  if (typeof w !== "string") return false;
  if (!hasCommandSubstitution(w)) return true;
  const head = /^\$\(cat <<(-?)[ \t]*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)")[ \t]*\n/.exec(w);
  if (!head) return false;
  const delim = head[2] ?? head[3];
  const lines = w.slice(head[0].length).split("\n");
  const early = new RegExp(`^${delim}[ \\t]*\\)`);
  for (let k = 0; k < lines.length; k++) {
    const line = head[1] ? lines[k].replace(/^\t+/, "") : lines[k];
    if (line === delim) return /^\s*\)$/.test(lines.slice(k + 1).join("\n"));
    const m = early.exec(line);
    if (m) return k === lines.length - 1 && line.slice(m[0].length) === "";
  }
  return false;
}

/**
 * Quebra um comando shell em palavras, respeitando aspas simples/duplas e
 * escapes, e emitindo os separadores de comando (`&&`, `||`, `;`, `|`,
 * newline) como tokens próprios — só fora de aspas. Não expande variável:
 * `$REPO` fica literal (e é recusado como slug). Não é um parser de shell
 * completo: basta pra achar `gh pr <sub>` e as flags do mesmo segmento.
 *
 * #10776: `$(…)` e crase (dentro ou fora de aspas duplas) entram CRUS e
 * inteiros na palavra corrente — inclusive heredoc dentro deles. Antes, a 1ª
 * `"` do corpo de um `--body "$(cat <<'EOF' … EOF)"` fechava a aspa e o resto
 * do corpo virava argumento do `gh pr create`.
 */
export function splitShellWords(command) {
  const out = [];
  if (typeof command !== "string") return out;
  command = withoutMessageHeredocs(command);
  let cur = "";
  let has = false;
  const flush = () => {
    if (has) out.push(cur);
    cur = "";
    has = false;
  };
  let i = 0;
  const n = command.length;
  while (i < n) {
    const ch = command[i];
    if (ch === "\\" && i + 1 < n) {
      if (command[i + 1] !== "\n") {
        cur += command[i + 1];
        has = true;
      }
      i += 2;
      continue;
    }
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end === -1 ? n : end;
      cur += command.slice(i + 1, stop);
      has = true;
      i = stop + 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < n && command[j] !== '"') {
        // Como no bash: dentro de aspas duplas a barra só escapa $ ` " \ e
        // newline — `"C:\Users\x"` (path do Windows) fica intacto.
        if (command[j] === "\\" && j + 1 < n && '$`"\\\n'.includes(command[j + 1])) {
          cur += command[j + 1];
          j += 2;
          continue;
        }
        if (command[j] === "$" && command[j + 1] === "(") {
          const end = substitutionEnd(command, j + 2);
          cur += command.slice(j, end);
          j = end;
          continue;
        }
        if (command[j] === "`") {
          const end = backtickEnd(command, j + 1);
          cur += command.slice(j, end);
          j = end;
          continue;
        }
        cur += command[j];
        j++;
      }
      has = true;
      i = j + 1;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      const end = substitutionEnd(command, i + 2);
      cur += command.slice(i, end);
      has = true;
      i = end;
      continue;
    }
    if (ch === "`") {
      const end = backtickEnd(command, i + 1);
      cur += command.slice(i, end);
      has = true;
      i = end;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      flush();
      out.push(ch);
      i++;
      continue;
    }
    if (ch === "&" && (command[i - 1] === ">" || command[i - 1] === "<" || command[i + 1] === ">")) {
      // Redirecionamento (`2>&1`, `<&3`, `&>arq`), não background: fica na palavra.
      cur += ch;
      has = true;
      i++;
      continue;
    }
    if (ch === "&") {
      // `&&`, ou `&` solto (background) — os dois separam comandos.
      flush();
      if (command[i + 1] === "&") {
        out.push("&&");
        i += 2;
      } else {
        out.push("&");
        i++;
      }
      continue;
    }
    if (ch === "|") {
      flush();
      if (command[i + 1] === "&") {
        out.push("|&");
        i += 2;
      } else if (command[i + 1] === "|") {
        out.push("||");
        i += 2;
      } else {
        out.push("|");
        i++;
      }
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flush();
      i++;
      continue;
    }
    cur += ch;
    has = true;
    i++;
  }
  flush();
  return out;
}

const PR_URL_RE = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/pull\/\d+(?:[/?#].*)?$/i;

/** Flags que consomem o token seguinte como VALOR, POR SUBCOMANDO — o valor
 * delas nunca é lido como `-R`/URL (ex: `--body "veja -R x/y"`). No `merge`,
 * `-m`/`-r`/`-s` são booleanos (--merge/--rebase/--squash), no `create` não. */
const VALUE_FLAGS = {
  merge: new Set(["-b", "--body", "-F", "--body-file", "-t", "--subject", "-A", "--author-email", "--match-head-commit"]),
  create: new Set([
    "-b", "--body", "-F", "--body-file", "-t", "--title", "-H", "--head", "-B", "--base", "-l", "--label",
    "-a", "--assignee", "-r", "--reviewer", "-m", "--milestone", "-p", "--project", "-T", "--template", "--recover",
  ]),
};

/**
 * Lê os segmentos `gh pr <sub>` do comando. Pra cada um: `{ repo, source,
 * cd }` — `source` ∈ `flag`|`pr-url`|`gh-repo-env` (repo explícito),
 * `unparseable` (havia valor explícito mas ilegível, ou -R e URL
 * discordam: `repo: null`) ou `null` (nada explícito). `cd` é o alvo cru do
 * último `cd X` anterior no comando (ou `null`).
 */
export function ghPrSegments(command, subcommands = ["create", "merge"]) {
  const words = splitShellWords(command);
  const out = [];
  let lastCd = null;
  let segStart = 0;
  for (let i = 0; i <= words.length; i++) {
    if (i < words.length && !SEPARATORS.has(words[i])) continue;
    const seg = words.slice(segStart, i);
    segStart = i + 1;
    if (seg[0] === "cd") {
      lastCd = seg[1] ?? null;
      continue;
    }
    const ghAt = seg.findIndex((w, k) => w === "gh" && seg[k + 1] === "pr" && subcommands.includes(seg[k + 2]));
    if (ghAt === -1) continue;
    let flagRepo = null;
    let urlRepo = null;
    let envRepo = null;
    let bad = false;
    const take = (current, raw) => {
      const slug = normalizeRepoSlug(raw ?? "");
      if (!slug) {
        bad = true;
        return current;
      }
      if (current !== null && current !== slug) bad = true;
      return slug;
    };
    const valueFlags = VALUE_FLAGS[seg[ghAt + 2]] ?? VALUE_FLAGS.create;
    for (let k = ghAt + 3; k < seg.length; k++) {
      const w = seg[k];
      if (valueFlags.has(w)) {
        k++;
        continue;
      }
      // `--body=…`: o valor vem colado — também nunca é lido como -R/URL.
      const glued = /^(--[A-Za-z-]+)=/.exec(w);
      if (glued && valueFlags.has(glued[1])) continue;
      // #10776: `$(…)`/crase fora do valor de uma flag de texto pode render
      // `-R x/y` ou uma URL em execução — o repo alvo é ilegível (estrito).
      if (hasCommandSubstitution(w)) {
        bad = true;
        continue;
      }
      if (w === "-R" || w === "--repo") {
        flagRepo = take(flagRepo, seg[k + 1]);
        k++;
        continue;
      }
      const eq = /^(?:-R|--repo)=(.*)$/.exec(w) ?? /^-R(.+)$/.exec(w);
      if (eq) {
        flagRepo = take(flagRepo, eq[1]);
        continue;
      }
      const url = PR_URL_RE.exec(w);
      if (url) urlRepo = take(urlRepo, url[1]);
    }
    for (let k = 0; k < ghAt; k++) {
      const env = /^GH_REPO=(.*)$/s.exec(seg[k]);
      if (env) envRepo = take(envRepo, env[1]);
    }
    if (flagRepo !== null && urlRepo !== null && flagRepo !== urlRepo) bad = true;
    if (bad) {
      out.push({ repo: null, source: "unparseable", cd: lastCd });
      continue;
    }
    if (urlRepo) out.push({ repo: urlRepo, source: "pr-url", cd: lastCd });
    else if (flagRepo) out.push({ repo: flagRepo, source: "flag", cd: lastCd });
    else if (envRepo) out.push({ repo: envRepo, source: "gh-repo-env", cd: lastCd });
    else out.push({ repo: null, source: null, cd: lastCd });
  }
  return out;
}

/** Palavras que, em posição de comando, tiram o `gh` da forma simples. */
const COMPLEX_COMMAND_WORDS = new Set(["pushd", "popd", "eval", "xargs", "env", "command", "exec", "sudo", "nohup", "time", "timeout", "source", "."]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

/**
 * Motivos pelos quais o comando NÃO está na forma simples (lista vazia =
 * simples). Varre fora de aspas simples; dentro de aspas duplas só `$(` e
 * crase contam (são executados ali também).
 */
export function commandComplexity(command) {
  command = withoutMessageHeredocs(command);
  const reasons = new Set();
  if (typeof command !== "string") return [];
  let i = 0;
  const n = command.length;
  let atWordStart = true;
  while (i < n) {
    const ch = command[i];
    if (ch === "\\" && i + 1 < n) {
      i += 2;
      atWordStart = false;
      continue;
    }
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      i = end === -1 ? n : end + 1;
      atWordStart = false;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < n && command[j] !== '"') {
        if (command[j] === "\\") j++;
        else if (command[j] === "`") reasons.add("crase");
        else if (command[j] === "$" && command[j + 1] === "(") reasons.add("$(");
        j++;
      }
      i = j + 1;
      atWordStart = false;
      continue;
    }
    if (ch === "&" && (command[i - 1] === ">" || command[i - 1] === "<" || command[i + 1] === ">")) {
      i++; // redirecionamento (`2>&1`, `&>arq`), não background
      atWordStart = false;
      continue;
    }
    if (ch === "&") {
      if (command[i + 1] === "&") i += 2;
      else {
        reasons.add("& solto");
        i++;
      }
      atWordStart = true;
      continue;
    }
    if (ch === "|" && command[i + 1] === "&") reasons.add("|&");
    if (ch === "#" && atWordStart) reasons.add("#");
    if ("(){}".includes(ch)) reasons.add(ch);
    if (ch === "`") reasons.add("crase");
    if (ch === "$" && command[i + 1] === "(") reasons.add("$(");
    if (ch === "<" && command[i + 1] === "<") reasons.add("<<");
    atWordStart = ch === " " || ch === "\t" || ch === "\n" || ch === ";" || ch === "|";
    i++;
  }
  const words = splitShellWords(command);
  let segStart = 0;
  for (let k = 0; k <= words.length; k++) {
    if (k < words.length && !SEPARATORS.has(words[k])) continue;
    const seg = words.slice(segStart, k);
    segStart = k + 1;
    if (seg.length === 0) continue;
    const first = seg[0];
    if (COMPLEX_COMMAND_WORDS.has(first)) reasons.add(first);
    if (SHELLS.has(first.replace(/^.*[\\/]/, "").replace(/\.exe$/i, ""))) reasons.add("shell");
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) reasons.add("env=");
    seg.forEach((w, idx) => {
      const isGhWord = w === "gh" || /[\\/]gh(?:\.exe)?$/i.test(w) || /^gh\.exe$/i.test(w);
      if (!isGhWord) return;
      if (idx !== 0 || w !== "gh") reasons.add("prefixo antes do gh");
      else if (seg[1] !== "pr" || (seg[2] ?? "").startsWith("-")) reasons.add("flag global do gh");
    });
  }
  return [...reasons];
}

const SLUG_IN_TEXT_RE = /(?:github\.com[/:])?([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+)/g;
const API_REPOS_PATH_RE = /\brepos\/([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+)/gi;

/** Repos PERMITIDOS que aparecem em qualquer lugar do texto do comando. */
export function reposMentioned(command, allowed = loadAllowedForeignRepos()) {
  const out = new Set();
  if (typeof command !== "string") return out;
  const add = (raw) => {
    const slug = normalizeRepoSlug(raw);
    if (slug && (slug === DIARIA_STUDIO_REPO || allowed.has(slug))) out.add(slug);
  };
  for (const m of command.matchAll(SLUG_IN_TEXT_RE)) add(m[1]);
  // #10689: caminho da API (`gh api -X PUT repos/o/r/pulls/5/merge`) — o
  // regex acima consome `repos/o` e nunca enxerga o `o/r` que vem depois.
  for (const m of command.matchAll(API_REPOS_PATH_RE)) add(m[1]);
  return out;
}

/**
 * Caminho MSYS/Git Bash (`/c/Users/...`) → caminho nativo do Windows
 * (`C:\\Users\\...`), só em win32 — o Node leria `/c/...` como `C:\\c\\...`
 * e o `origin` sairia indeterminado. Em outra plataforma (ou outro formato)
 * devolve o próprio caminho.
 */
export function toNativePath(path, platform = process.platform) {
  if (platform !== "win32" || typeof path !== "string") return path;
  const m = /^\/([A-Za-z])(?:\/(.*))?$/.exec(path);
  if (!m) return path;
  return `${m[1].toUpperCase()}:\\${(m[2] ?? "").replaceAll("/", "\\")}`;
}

/** `origin` do repo git em `cwd`. `null` quando indeterminado (sem cwd, git falhou). */
export function repoFromCwdOrigin(cwd, execFn = execFileSync) {
  if (typeof cwd !== "string" || cwd.trim() === "") return null;
  try {
    const url = execFn("git", ["remote", "get-url", "origin"], {
      cwd: toNativePath(cwd),
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return repoFromRemoteUrl(String(url));
  } catch {
    return null;
  }
}

/**
 * Repos afetados por um comando `gh pr <sub>`, já com a allowlist aplicada:
 * lista de `{ repo, source }` (deduplicada por repo), sempre com `repo`
 * preenchido — o que não dá pra afirmar que é de fora vira o diaria-studio.
 *
 * Opções: `execFn` (teste), `subcommands`, `allowed` (Set de repos de fora;
 * default = `issue_repos` do config), `cdStrict` (guard de merge: com `cd` e
 * sem repo explícito, inclui o diaria-studio além do origin do diretório) e
 * `cwdAlreadyResolved` (hooks de `gh pr create`, que já passam como `cwd` a
 * raiz do alvo do `cd` — aí o `cd` não é reaplicado).
 */
export function resolveGhTargets(command, cwd, opts = {}) {
  const { execFn = execFileSync, subcommands, allowed = loadAllowedForeignRepos(), cdStrict = false, cwdAlreadyResolved = false } = opts;
  const targets = [];
  const complexReasons = commandComplexity(command);
  if (complexReasons.length > 0) {
    // FAIL-CLOSED: diaria-studio + tudo que o comando possa tocar. Quem chama
    // confere todos os locks e ignora concessões (ver `isComplexTarget`).
    const source = `complex:${complexReasons.join(",")}`;
    const repos = new Set([DIARIA_STUDIO_REPO, ...reposMentioned(command, allowed)]);
    const base = typeof cwd === "string" && cwd !== "" ? cwd : process.cwd();
    const dirs = [cwd];
    const words = splitShellWords(command).map((w) => w.replace(/^[({]+|[)}]+$/g, ""));
    words.forEach((w, k) => {
      if ((w === "cd" || w === "pushd") && words[k + 1]) {
        try {
          dirs.push(resolvePath(toNativePath(base), toNativePath(words[k + 1])));
        } catch {
          // diretório ilegível: o studio já está no conjunto
        }
      }
    });
    for (const d of dirs) {
      const origin = repoFromCwdOrigin(d, execFn);
      if (origin && allowed.has(origin)) repos.add(origin);
    }
    return [...repos].map((repo) => ({ repo, source }));
  }
  const add = (repo, source) => {
    const slug = normalizeRepoSlug(repo ?? "");
    const isForeign = slug !== null && slug !== DIARIA_STUDIO_REPO && allowed.has(slug);
    const final = isForeign ? slug : DIARIA_STUDIO_REPO;
    const why = isForeign || slug === DIARIA_STUDIO_REPO || slug === null ? source : `${source}:fora-da-allowlist`;
    if (!targets.some((t) => t.repo === final)) targets.push({ repo: final, source: why });
  };
  for (const seg of ghPrSegments(command, subcommands)) {
    if (seg.source === "unparseable") {
      add(DIARIA_STUDIO_REPO, "unparseable");
      continue;
    }
    if (seg.repo) {
      add(seg.repo, seg.source);
      continue;
    }
    const useCd = seg.cd !== null && !cwdAlreadyResolved;
    let dir = cwd;
    if (useCd) {
      try {
        dir = resolvePath(toNativePath(typeof cwd === "string" && cwd !== "" ? cwd : process.cwd()), toNativePath(seg.cd));
      } catch {
        dir = null;
      }
    }
    const origin = repoFromCwdOrigin(dir, execFn);
    add(origin, origin ? (useCd ? "cd-origin" : "cwd-origin") : null);
    if (useCd && cdStrict) add(DIARIA_STUDIO_REPO, "cd-strict");
  }
  return targets;
}

// ─── Merge: ônus da prova invertido (re-verificação da PR #10668) ──────────
//
// Pra `gh pr merge`, o diaria-studio está SEMPRE no conjunto de alvos — e a
// concessão só conta pro diaria-studio — a menos que o comando inteiro case
// uma WHITELIST estrita que PROVA ser um único merge de outro repo. Nada de
// tokenizar shell aqui: a whitelist é uma regex por token sobre o texto cru,
// e qualquer coisa fora dela (aspas, `$`, controle, clusters de flag, `--`,
// URL não canônica, outro separador...) cai no modo ESTRITO.

const PIPE_SUFFIX_RE = /^(.*?)(?: 2>&1)? \| (?:tail|head)(?: -\d+)?$/s;
// Caminho absoluto sem aspas, espaço, `$`, `~` nem metacaractere (Windows ou POSIX).
const CD_PREFIX_RE = /^cd ((?:[A-Za-z]:)?[\\/][A-Za-z0-9_.\\/:-]*) && (.*)$/s;
const CANONICAL_PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)$/;
const SLUG_TOKEN_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/** Slug só vale na forma CANÔNICA literal (minúsculo, sem sufixo de remote):
 * qualquer variação que o gh normalizaria sozinho fica fora da whitelist. */
function canonicalSlugToken(v) {
  if (!SLUG_TOKEN_RE.test(v)) return null;
  const slug = normalizeRepoSlug(v);
  return slug === v ? slug : null;
}
const MERGE_BOOL_FLAGS = new Set(["--squash", "--merge", "--rebase", "-s", "-m", "-r", "--delete-branch", "-d", "--auto", "--admin"]);

// #10716: `--subject`/`--body` (e `-t`/`-b`) com argumento ENTRE ASPAS — a
// forma que `.claude/skills/diaria-overnight/SKILL.md` manda usar no merge.
// O valor é só texto da mensagem de commit: não muda o repo-alvo do gh, então
// sai do comando ANTES da whitelist por token (e não entra na varredura de
// repos citados). Só a forma cujo quoting é inequívoco:
//   - aspas duplas sem `"`, `$`, crase nem `\` seguido de `"$\`\\` (sem
//     expansão, sem fechar a aspa antes do que a regex enxerga — `\n` literal
//     passa, como no SKILL.md);
//   - aspas simples sem `'`;
//   - em ambas, sem `;`, `&` nem `|` — defesa em profundidade: valor que
//     parece encadear outro comando (caso "J && entre aspas" do
//     test/issue-repos-10618.test.ts) segue estrito, mesmo com o quoting
//     correto.
// Precedido por espaço e seguido de espaço/fim. Qualquer outra forma (`=`,
// sem aspas, `$(...)`, aspas aninhadas) fica no texto e cai no modo ESTRITO.
// Prova de que a remoção não muda o parsing do shell: depois de remover, o
// restante não pode ter aspa nenhuma (a whitelist por token recusa), então
// toda aspa do comando estava num trecho removido — e cada trecho abre e
// fecha a aspa exatamente onde o shell abre e fecha.
const MERGE_MESSAGE_FLAG_RE = / (?:--subject|--body|-t|-b) (?:"(?:[^"$`\\;&|]|\\[^"$`\\;&|])*"|'[^';&|]*')(?= |$)/g;

// #13287: `--match-head-commit` com o SHA LITERAL (40 hex minúsculos) — a forma
// que o SKILL do overnight manda usar no merge. O SHA não muda o repo-alvo; só
// trava o commit avaliado. `$H`, `"$H"`, SHA abreviado ou maiúsculo seguem
// fora da whitelist (a expansão de variável é justamente o que o guard não
// consegue provar).
const HEAD_SHA_RE = /^[0-9a-f]{40}$/;

// #16227: `--body-file <caminho>` é a forma que grava quebra de linha REAL no
// commit do squash (`--body "…\n…"` grava os dois caracteres, e o git não
// reconhece o trailer). O arquivo só vira mensagem de commit: não muda o
// repo-alvo. Só caminho LITERAL e absoluto, com `/` (sem aspas, espaço, `$`,
// `~`, `\` nem metacaractere); exigir a raiz exclui `-` (stdin) e flags.
const BODY_FILE_PATH_RE = /^(?:[A-Za-z]:)?\/[A-Za-z0-9_./-]*[A-Za-z0-9_.-]$/;
// `/dev/stdin`, `/proc/self/fd/0` e afins são stdin ou estado de processo com
// cara de caminho: o conteúdo não é um arquivo que o hook de segredo consiga
// conferir. Comparado depois de normalizar (`//dev`, `/tmp/../dev`). Com letra
// de drive (`C:/dev/…`) é um diretório comum do Windows e segue aceito.
const PSEUDO_FS_PATH_RE = /^\/(?:dev|proc)(?:\/|$)/;
const isBodyFilePath = (v) => BODY_FILE_PATH_RE.test(v) && !PSEUDO_FS_PATH_RE.test(posix.normalize(v));

/**
 * Lê `gh pr merge` na forma EXATA da whitelist. Devolve `{ repo, pr, cd }`
 * (`repo` = do -R/--repo ou da URL canônica; `null` se nenhum dos dois) ou
 * `null` quando QUALQUER token foge do formato. O motivo da recusa sai em
 * `explainStrictMergeRejection` (#13287).
 */
export function parseStrictMerge(command) {
  return parseStrictMergeDetailed(command).result;
}

/**
 * #13287: o critério da whitelist que o comando NÃO cumpriu, em texto curto
 * para a mensagem do guard; `null` quando o comando está na forma aceita.
 */
export function explainStrictMergeRejection(command) {
  return parseStrictMergeDetailed(command).reason;
}

function describeBadToken(t) {
  if (t === "") return "espaço duplo ou espaço no fim (token vazio)";
  if (t === "--match-head-commit" || t.startsWith("--match-head-commit=")) {
    return "`--match-head-commit` sem SHA literal de 40 hex minúsculos (variável como `$H` não é aceita: cole o SHA)";
  }
  if (/^(?:--subject|--body|-t|-b)(?:=|$)/.test(t)) {
    return (
      `\`${t.replace(/=.*$/s, "")}\` fora da forma aceita: valor entre aspas, separado por espaço, sem \`"\` interno, ` +
      "`$`, crase, `;`, `&`, `|` nem `\\` antes deles"
    );
  }
  if (t === "--body-file" || t.startsWith("--body-file=")) {
    return (
      "`--body-file` sem caminho literal e absoluto (com `/`; sem `$`, aspas, espaço, `~` nem `\\`; " +
      "stdin `-` não é aceito, nem caminho sob `/dev/` ou `/proc/`)"
    );
  }
  if (t.includes("$")) return `\`${t}\` usa \`$\` (variável/expansão): use o valor literal`;
  if (t.includes('"') || t.includes("'")) {
    return `\`${t}\` tem aspas fora de \`--subject "…"\`/\`--body "…"\` (o texto não pode ter \`"\`, \`$\`, crase, \`;\`, \`&\` nem \`|\`)`;
  }
  return `token \`${t}\` fora da whitelist`;
}

function parseStrictMergeDetailed(command) {
  const fail = (reason) => ({ result: null, reason });
  if (typeof command !== "string") return fail("comando ausente");
  if (command.length > 2000) return fail("comando com mais de 2000 caracteres");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(command)) {
    return fail("caractere de controle (quebra de linha real, tab, \\r) — corpo de várias linhas vai em `--body-file /caminho/absoluto`");
  }
  let core = command;
  const pipe = PIPE_SUFFIX_RE.exec(core);
  if (pipe) core = pipe[1];
  let cd = null;
  const cdm = CD_PREFIX_RE.exec(core);
  if (cdm) {
    cd = cdm[1];
    core = cdm[2];
  }
  // #10716: remove `--subject "…"`/`--body "…"` (ver MERGE_MESSAGE_FLAG_RE) só
  // do trecho do `gh` — depois do `cd`, cujo caminho aceita `\` e poderia
  // escapar o espaço antes do flag. O restante segue pela whitelist por token,
  // que recusa qualquer aspa ou `\` que tenha sobrado.
  core = core.replace(MERGE_MESSAGE_FLAG_RE, "");
  const tokens = core.split(" ");
  if (tokens[0] !== "gh" || tokens[1] !== "pr" || tokens[2] !== "merge") {
    return fail(
      "o comando não começa por `gh pr merge` (só `cd /caminho/absoluto && ` antes; nada de prefixo, `env`, " +
        "variável ou outro comando encadeado)",
    );
  }
  let pr = null;
  let urlRepo = null;
  let flagRepo = null;
  let headSha = null;
  let bodyFile = null;
  for (let k = 3; k < tokens.length; k++) {
    const t = tokens[k];
    if (/^\d+$/.test(t)) {
      if (pr !== null) return fail("mais de um número de PR no comando");
      pr = Number(t);
      continue;
    }
    const url = CANONICAL_PR_URL_RE.exec(t);
    if (url) {
      if (pr !== null) return fail("mais de um número de PR no comando");
      pr = Number(url[2]);
      urlRepo = canonicalSlugToken(url[1]);
      if (!urlRepo) return fail(`URL de PR fora da forma canônica (\`${t}\`)`);
      continue;
    }
    if (MERGE_BOOL_FLAGS.has(t)) continue;
    if (t === "-R" || t === "--repo") {
      const v = tokens[k + 1] ?? "";
      if (flagRepo !== null) return fail("`-R`/`--repo` repetido");
      flagRepo = canonicalSlugToken(v);
      if (!flagRepo) return fail(`\`${t}\` sem slug canônico literal (\`owner/name\` minúsculo)`);
      k++;
      continue;
    }
    const eq = /^--repo=(.+)$/.exec(t);
    if (eq) {
      if (flagRepo !== null) return fail("`-R`/`--repo` repetido");
      flagRepo = canonicalSlugToken(eq[1]);
      if (!flagRepo) return fail(`\`${t}\` sem slug canônico literal (\`owner/name\` minúsculo)`);
      continue;
    }
    // #13287: `--match-head-commit <sha>` / `--match-head-commit=<sha>`, SHA literal.
    const shaEq = /^--match-head-commit=(.*)$/.exec(t);
    if (t === "--match-head-commit" || shaEq) {
      const v = shaEq ? shaEq[1] : (tokens[k + 1] ?? "");
      if (headSha !== null) return fail("`--match-head-commit` repetido");
      if (!HEAD_SHA_RE.test(v)) return fail(describeBadToken(shaEq ? t : "--match-head-commit"));
      headSha = v;
      if (!shaEq) k++;
      continue;
    }
    // #16227: `--body-file <caminho>` / `--body-file=<caminho>`, caminho literal.
    const fileEq = /^--body-file=(.*)$/.exec(t);
    if (t === "--body-file" || fileEq) {
      const v = fileEq ? fileEq[1] : (tokens[k + 1] ?? "");
      if (bodyFile !== null) return fail("`--body-file` repetido");
      if (!isBodyFilePath(v)) return fail(describeBadToken(fileEq ? t : "--body-file"));
      bodyFile = v;
      if (!fileEq) k++;
      continue;
    }
    return fail(describeBadToken(t)); // vazio = espaço duplo, cluster, --, aspas...
  }
  if (pr === null) return fail("sem número de PR literal (`gh pr merge N` ou a URL canônica)");
  if (urlRepo && flagRepo && urlRepo !== flagRepo) return fail("repo da URL difere do `-R`/`--repo`");
  return { result: { repo: flagRepo ?? urlRepo, pr, cd }, reason: null };
}

/**
 * Alvos de um `gh pr merge` (ônus da prova invertido). Devolve
 * `{ mode, targets, grantRepo, pr }`:
 *   - `foreign-whitelist`: o comando PROVA ser um único merge de um repo de
 *     fora permitido → `targets = [esse repo]`, concessão desse repo conta;
 *   - `studio-plain`: forma estrita com `-R`/URL do studio, ou sem repo e com
 *     o `origin` do cwd (ou do `cd`) PROVADAMENTE o diaria-studio (e sem
 *     `GH_REPO` herdado) → `targets = [diaria-studio]`, concessão do studio conta;
 *   - `strict`: qualquer outra coisa → diaria-studio + todo repo permitido
 *     que o comando possa tocar; NENHUMA concessão conta (`grantRepo: null`).
 *     Com o alvo do merge indeterminado (`indeterminate: true` — GraphQL,
 *     caminho/PR/repo opaco, alias ilegível; ver `mergeTargetHints`), TODO
 *     repo de `issue_repos` entra (#10689 M).
 * `opts.aliases` (testes): Map de aliases do gh repassado ao detector.
 */
export function resolveMergeTargets(command, cwd, opts = {}) {
  const { execFn = execFileSync, allowed = loadAllowedForeignRepos(), env = process.env } = opts;
  const { result: parsed, reason: parseReason } = parseStrictMergeDetailed(command);
  // #13287: o critério que derrubou o comando no modo estrito, para a mensagem.
  let strictReason = parseReason;
  // #11501: merge provado de um repo FORA de `issue_repos` (ex.:
  // vjpixel/fluxo-criativo). Segue estrito — o lock do diaria-studio é o que
  // vale (#10618 D: typo, fork ou nome antigo de repo renomeado, que o GitHub
  // redireciona, podem cair no studio) —, mas o guard passa a dizer isso em
  // vez da mensagem genérica de "forma que o guard não consegue provar".
  let unlistedRepo = null;
  // #10751: a whitelist textual SÓ vale se o detector concordar que todas as
  // invocações são `gh pr merge` literal — o invariante deixa de depender só
  // de `parseStrictMerge` reler o comando cru (defesa em profundidade; com a
  // whitelist de hoje as duas leituras sempre concordam).
  if (parsed && !detectorConfirmsPlainMerge(command, opts)) {
    strictReason =
      "o detector de merge não confirmou um único `gh pr merge` literal (alias do gh, variável ou outra invocação)";
  } else if (parsed) {
    const { repo, cd, pr } = parsed;
    if (repo !== null && repo !== DIARIA_STUDIO_REPO && !allowed.has(repo)) {
      unlistedRepo = repo;
      strictReason = `${repo} está fora de issue_repos`;
    } else if (repo !== null && repo !== DIARIA_STUDIO_REPO) {
      // Repo de fora permitido: com `cd`, só vale se o diretório é dele.
      if (cd === null || repoFromCwdOrigin(cd, execFn) === repo) {
        return { mode: "foreign-whitelist", targets: [repo], grantRepo: repo, pr, explicitRepo: repo };
      }
      strictReason = `o \`cd ${cd}\` não é um checkout de ${repo}`;
    } else if (repo === DIARIA_STUDIO_REPO) {
      return { mode: "studio-plain", targets: [DIARIA_STUDIO_REPO], grantRepo: DIARIA_STUDIO_REPO, pr, explicitRepo: repo };
    } else if (!(typeof env?.GH_REPO === "string" && env.GH_REPO !== "")) {
      // Sem -R/URL o gh mira o repo do DIRETÓRIO (ou o `GH_REPO` herdado do
      // ambiente — aí não há prova, estrito). Forma simples do studio só com
      // PROVA POSITIVA: o `origin` do diretório tem que ser o diaria-studio.
      // Indeterminado (sem cwd, git falhou, alias de host, caminho ilegível)
      // NUNCA conta como "não é de fora".
      const o = repoFromCwdOrigin(cd ?? cwd, execFn);
      if (o === DIARIA_STUDIO_REPO) {
        return { mode: "studio-plain", targets: [DIARIA_STUDIO_REPO], grantRepo: DIARIA_STUDIO_REPO, pr, explicitRepo: repo };
      }
      strictReason =
        `sem \`-R\`, o origin do diretório não é provadamente o ${DIARIA_STUDIO_REPO} ` +
        `(lido: ${o ?? "indeterminado"}) — acrescente \`-R ${DIARIA_STUDIO_REPO}\``;
    } else {
      strictReason = `\`GH_REPO\` herdado do ambiente sem \`-R\` explícito — acrescente \`-R ${DIARIA_STUDIO_REPO}\``;
    }
  }
  // ESTRITO: studio + tudo que o comando possa tocar.
  const repos = new Set([DIARIA_STUDIO_REPO, ...reposMentioned(command, allowed)]);
  // #10689 M: o repo que o merge mira pode não estar no TEXTO (alias do gh
  // vindo do config.yml, `-R` dentro da expansão) ou ser indeterminado
  // (GraphQL por `pullRequestId`, caminho opaco, `-R "$R"`). Indeterminado →
  // o lock de todo repo permitido entra. Exceção na leitura → indeterminado.
  let hints = { repos: [], unknown: true };
  try {
    hints = mergeTargetHints(command, opts.aliases !== undefined ? { aliases: opts.aliases } : {});
  } catch {
    // fica indeterminado (fail-closed)
  }
  for (const r of hints.repos) {
    const slug = normalizeRepoSlug(r);
    if (slug && allowed.has(slug)) repos.add(slug);
  }
  if (hints.unknown) for (const a of allowed) repos.add(a);
  const base = typeof cwd === "string" && cwd !== "" ? cwd : process.cwd();
  const dirs = [cwd];
  for (const m of String(command).matchAll(/(?:^|[\s;&|(){}!])(?:cd|pushd)\s+([^\s;&|()]+)/g)) {
    try {
      dirs.push(resolvePath(toNativePath(base), toNativePath(m[1].replace(/^['"]|['"]$/g, ""))));
    } catch {
      // diretório ilegível: o studio já está no conjunto
    }
  }
  for (const d of dirs) {
    const o = repoFromCwdOrigin(d, execFn);
    if (o && allowed.has(o)) repos.add(o);
  }
  return {
    mode: "strict",
    targets: [...repos],
    grantRepo: null,
    pr: parsed?.pr ?? null,
    explicitRepo: null,
    indeterminate: hints.unknown,
    unlistedRepo,
    strictReason,
  };
}

/**
 * `true` quando o detector acha ao menos um merge e NENHUMA invocação exige o
 * modo estrito (`requiresStrict`, #10751). Exceção na leitura, ou detector sem
 * merge nenhum → `false` (fail-closed: cai no estrito).
 */
export function detectorConfirmsPlainMerge(command, opts = {}) {
  try {
    const invocations = findGhPrMergeInvocations(command, opts.aliases !== undefined ? { aliases: opts.aliases } : {});
    return invocations.length > 0 && !invocations.some(requiresStrict);
  } catch {
    return false;
  }
}

/** `true` quando a resolução caiu no modo COMPLEXO (fail-closed). */
export function isComplexTarget(targets) {
  return Array.isArray(targets) && targets.some((t) => typeof t.source === "string" && t.source.startsWith("complex:"));
}

/**
 * Compat: um único `{ repo, source }`. Mais de um repo envolvido →
 * `{ repo: null, source: "mixed" }`; nenhum segmento → indeterminado.
 */
export function resolveGhTargetRepo(command, cwd, opts = {}) {
  const targets = resolveGhTargets(command, cwd, opts);
  if (targets.length === 0) return { repo: null, source: null };
  if (targets.length > 1) return { repo: null, source: "mixed" };
  return targets[0];
}

/**
 * `true` só quando `repo` é um repo de FORA permitido (`issue_repos`, não o
 * default). Indeterminado, typo, fork → `false` (regras do diaria-studio).
 */
export function isForeignRepo(repo, allowed = loadAllowedForeignRepos()) {
  const slug = normalizeRepoSlug(repo ?? "");
  return slug !== null && slug !== DIARIA_STUDIO_REPO && allowed.has(slug);
}

/** Flags de `gh pr|issue <sub>` cujo valor é TEXTO livre (corpo/título). */
const MESSAGE_FLAGS = new Set(["-b", "--body", "-t", "--title"]);

/**
 * #10776 — as palavras do comando (juntas por espaço) SEM o valor inerte de
 * `--body`/`--title` dos segmentos `gh pr …`/`gh issue …`. Serve só pra procurar menção
 * a repo: valor que pode executar algo (`$(…)` que não seja um `cat <<'D'`)
 * fica no texto (lado estrito).
 */
export function commandWithoutMessageText(command) {
  const words = splitShellWords(command);
  const kept = [];
  let inGh = false;
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    if (SEPARATORS.has(w)) {
      inGh = false;
      kept.push(w);
      continue;
    }
    if (w === "gh" && (words[k + 1] === "pr" || words[k + 1] === "issue")) inGh = true;
    if (inGh && MESSAGE_FLAGS.has(w) && k + 1 < words.length && !SEPARATORS.has(words[k + 1]) && isInertMessageValue(words[k + 1])) {
      kept.push(w);
      k++;
      continue;
    }
    const glued = /^(--body|--title)=([\s\S]*)$/.exec(w);
    if (inGh && glued && isInertMessageValue(glued[2])) {
      kept.push(glued[1]);
      continue;
    }
    kept.push(w);
  }
  return kept.join(" ");
}

/**
 * #11482 — "conjunto" que aceita QUALQUER repo: usado como `allowed` pelos
 * hooks de `gh pr create`. Ali não há lock em jogo (a allowlist de
 * `issue_repos` existe pra o merge não escapar do lock do diaria-studio por
 * typo/fork); a regra de create é só "o alvo não é o diaria-studio". Um
 * `gh pr create -R vjpixel/fluxo-criativo` (fora de `issue_repos`) caía nas
 * regras do diaria-studio e o guard do snapshot bloqueava por não achar
 * `test/orchestrator-prompt.test.ts` lá (#11467), forçando o escape hatch.
 * Alvo INDETERMINADO (`-R $REPO`, origin ilegível, comando não parseável)
 * continua sendo o diaria-studio — `normalizeRepoSlug` devolve `null` e o
 * lado estrito vale.
 */
export const ANY_NON_STUDIO_REPO = Object.freeze({ has: (slug) => typeof slug === "string" && slug !== DIARIA_STUDIO_REPO });

/**
 * Hooks de `gh pr create`: `true` quando TODO segmento do comando mira um
 * repo determinado que NÃO é o diaria-studio (#11482: qualquer repo, não só
 * os de `issue_repos`; `opts.allowed` restringe, ex.: testes). `cwd` é a raiz
 * já resolvida pelo hook (inclui o alvo de `cd`).
 */
export function isForeignRepoGhCommand(command, cwd, opts = {}) {
  opts = { ...opts, allowed: opts.allowed ?? ANY_NON_STUDIO_REPO };
  // Comando COMPLEXO (ex: o habitual `--body "$(cat <<'EOF' ...)"`): decide
  // pelo checkout em `cwd` — de onde o `gh pr create` sai — e só pula se ele
  // é um repo de fora permitido E o comando não menciona o diaria-studio.
  // Tratar todo create complexo como diaria-studio reabriria o bloqueio do
  // vjpixel/diaria-design#23; sem lock em jogo aqui, o checkout basta.
  // #10776: a menção é procurada FORA do texto de `--body`/`--title` (só
  // quando esse texto é inerte, ver `isInertMessageValue`) — PR do design cujo
  // corpo cita `vjpixel/diaria-studio#N` é o caso comum, não um alvo.
  if (commandComplexity(command).length > 0) {
    const allowed = opts.allowed;
    const origin = repoFromCwdOrigin(cwd, opts.execFn ?? execFileSync);
    return isForeignRepo(origin, allowed) && !reposMentioned(commandWithoutMessageText(command), allowed).has(DIARIA_STUDIO_REPO);
  }
  const targets = resolveGhTargets(command, cwd, { cwdAlreadyResolved: true, ...opts });
  return targets.length > 0 && targets.every((t) => t.repo !== DIARIA_STUDIO_REPO);
}
