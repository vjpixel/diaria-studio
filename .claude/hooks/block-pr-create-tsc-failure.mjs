// PreToolUse hook — recusa `gh pr create` quando `npx tsc --noEmit` falha na
// branch atual (#8482).
//
// Incidente de origem: em 19/09/2026 duas PRs abertas pelo `continuo`
// (#8478, #8456) chegaram ao CI com erro de typecheck (`TS2304: Cannot find
// name`) — ambas por usar uma variável fora do escopo onde foi declarada. A
// regra que deveria ter pego isso já existe, mas só como prosa num prompt de
// dispatch (`context/overnight-dispatch-rules.md` item 4, "testes locais =
// npx tsc --noEmit antes de abrir a PR"): nas duas rodadas ela simplesmente
// não foi executada. Esse é o mesmo padrão que motivou os outros guards
// mecânicos deste diretório — uma instrução em prompt é probabilística, um
// `tsc --noEmit` é determinístico e barato (~20s medidos localmente).
//
// Mecanismo: intercepta `gh pr create` (mesmo ponto de extensão de
// `pr-create-review.mjs`/`block-pr-create-pii-runtime-artifacts.mjs`), roda
// `npx tsc --noEmit` (tsconfig raiz — `scripts/**`, o mesmo que `npm run
// typecheck`/CI) no repo/worktree de onde o comando está saindo, e nega a
// criação da PR se o typecheck falhar, imprimindo os erros do `tsc`.
//
// Reusa a resolução de repo-root de `block-pr-create-pii-runtime-artifacts.mjs`
// (`resolveRepoRootCandidates`/`resolveGitRoot`) em vez de duplicá-la — mesmo
// requisito ali (#7241): num worktree, o comando roda de onde o `cd` inline
// ou o `cwd` do payload apontam, nunca do path fixo do hook.
//
// Contrato de fail-direction, deliberadamente ASSIMÉTRICO por tipo de falha:
//   - repo git não resolvido (nenhum candidato é um repo) → fail-OPEN (nada
//     pra checar; mesmo comportamento dos outros guards deste diretório).
//   - `tsc` não resolvível no ambiente (worktree sem bootstrap, `npm ci`
//     nunca rodou, e NENHUM node_modules ancestral tem `typescript`) →
//     fail-CLOSED com mensagem explícita, NUNCA um erro críptico de `tsc`
//     ausente (pedido explícito da issue #8482 — "cuidado com worktree sem
//     node_modules").
//   - sonda de disponibilidade estourou o tempo (máquina sob carga, #15051)
//     → NÃO é "não resolvível": loga `tsc_pr_guard_probe_timeout` e segue
//     para o typecheck, que decide (a saída "could not determine executable"
//     do `npx --no-install` vira a mesma recusa de `tsc` ausente).
//   - `tsc` genuinamente não executou (spawn falhou, binário ausente) →
//     fail-OPEN (infra, não é sinal de erro de tipo real) — mas logado, nunca
//     silencioso.
//   - `tsc` passou do teto (#16726) → NEGA, com o comando para conferir à mão
//     sem teto (`scripts/check-pr-create-typecheck.ts`). Conferência limpa
//     grava um comprovante (mesmo mecanismo do preflight, #16701); com ele
//     válido para o mesmo conteúdo, o hook libera sem repetir o `tsc`.
//   - `tsc --noEmit` executou e devolveu erro de tipo → fail-CLOSED (o caso
//     central da issue).
//
// Escape hatch (#8482 "deve ser explícito e logado, nunca silencioso"):
// `DIARIA_ALLOW_PR_WITH_TSC_ERRORS=1` pula o guard — registrado em
// `data/run-log.jsonl` (`tsc_pr_guard_bypassed`) toda vez que usado, nunca
// sem rastro. Duas formas valem (#13539): no ambiente da sessão (o processo
// do hook herda) OU como atribuição na frente do próprio comando
// (`DIARIA_ALLOW_PR_WITH_TSC_ERRORS=1 gh pr create ...`). A 2ª forma, a que a
// mensagem de recusa ensina, nunca chega ao `process.env` do hook (o hook
// roda no processo do harness, antes do shell do Bash), por isso é lida no
// TEXTO do comando — só como atribuição de ambiente que precede o `gh pr
// create`, nunca dentro de aspas (`--body "..."`) nem de corpo de heredoc.
//
// Antes do #13539 o prefixo nem era reconhecido como `gh pr create`
// (`isGhPrCreateCommand` só aceita o comando no início do segmento), então
// `QUALQUER_VAR=x gh pr create` saía do hook sem typecheck e sem log — o
// escape hatch "funcionava" em silêncio, e qualquer atribuição o imitava.
//
// `--head <branch>` (#16798): a PR é a branch em origin, não o checkout local.
// Com o ref de acompanhamento `origin/<branch>` igual ao remoto (`ls-remote`),
// o diff é medido contra ele. Se ela toca TypeScript e o HEAD local é outro
// commit (ou há .ts/.json modificado), o hook nega e diz onde conferir: nem
// `tsc` nem comprovante desta árvore valem para a PR. Valor dinâmico,
// `owner:branch`, branch sem ref ou comando que pode mover o ref antes do
// `gh pr create` seguem indeterminados (checa o checkout local, sem pular).
//
// Pulos sem typecheck (#14418), com aviso no stderr + `systemMessage` + log,
// nunca em silêncio. Caso de origem: PR só de README no vjpixel/edicao-video,
// que não declara `typescript` nem tem `tsconfig.json` — o guard mandava rodar
// `npm ci` e, depois dele, continuava recusando (o `tsc` nunca resolve ali):
//   - diff da PR (merge-base com a base remota até HEAD) sem nenhum arquivo
//     TypeScript nem `.json` (o `resolveJsonModule` põe JSON importado nos
//     tipos; inclui `tsconfig*.json` e `package*.json`) → nada que o `tsc`
//     julgue mudou.
//     Diff que não deu pra calcular segue o caminho de sempre (checa).
//   - checkout sem `tsconfig.json` na raiz → não há projeto TypeScript para
//     checar (e `tsc --noEmit` sem projeto só imprime a ajuda e sai 1).
// Com `tsconfig.json` presente e `tsc` ausente o bloqueio continua: é o
// worktree do studio sem `npm ci`, o caso que o #8482 pediu para pegar.
//
// Nunca lança / nunca sai com código não-zero fora do processo do hook em
// si — só emite `permissionDecision: "deny"` quando há um motivo real de
// bloquear.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  cdTargetFromCommand,
  isGhPrCreateCommand,
  resolveRepoRootCandidates,
  resolveGitRoot,
} from "./block-pr-create-pii-runtime-artifacts.mjs";
import { stripHeredocSpans } from "./block-handwritten-pr-checks-loop.mjs";
import { isForeignRepoGhCommand as defaultIsForeignRepoGhCommand } from "./lib/gh-target-repo.mjs";
import { stripQuotedSpans } from "./lib/shell-quote-strip.mjs";
import { resolveCommandWords, tokenizeShell } from "../../scripts/lib/protected-path-bash-write.mjs";
import { readReceipt as defaultReadReceipt } from "../../scripts/lib/pr-preflight-receipt.mjs";
import { typecheckReceiptInput } from "../../scripts/lib/pr-typecheck-receipt.mjs";
import { isStudioCheckout as defaultIsStudioCheckout, studioLogRoot } from "./lib/studio-checkout.mjs";
import { warnHookFailure } from "./lib/hook-failure-warning.mjs";

/** Var de ambiente do escape hatch — nome único pra não colidir com nenhum
 * outro guard/flag do repo. */
export const TSC_PR_GUARD_BYPASS_ENV = "DIARIA_ALLOW_PR_WITH_TSC_ERRORS";

// Início de segmento de comando (mesmos separadores de `isGhPrCreateCommand`)
// e uma sequência de atribuições de ambiente `NOME=valor ` (#13539).
const SEGMENT_START = String.raw`(?:^|&&|;|\|\||\||\n)\s*`;
const ENV_ASSIGNMENTS = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*`;
const ENV_PREFIXED_PR_CREATE_RE = new RegExp(
  `${SEGMENT_START}(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)+gh\\s+pr\\s+create\\b`,
);
const PR_CREATE_AT_RE = new RegExp(`\\bgh\\s+pr\\s+create\\b`);
const BYPASS_ASSIGNMENT_RE = new RegExp(
  `${SEGMENT_START}${ENV_ASSIGNMENTS}${TSC_PR_GUARD_BYPASS_ENV}=1\\s+${ENV_ASSIGNMENTS}gh\\s+pr\\s+create\\b`,
);

/** Texto do comando que o shell de fato executa: sem corpo de heredoc, sem
 * conteúdo entre aspas (texto citado nunca é comando nem atribuição), com
 * `\x` neutralizado (`x\;y` é um `;` literal, não separador) e sem
 * comentário de shell (`# ...` até o fim da linha, quando o `#` abre palavra). */
export function liveCommandText(command) {
  return stripQuotedSpans(stripHeredocSpans(command))
    .replace(/\\[\s\S]/g, "__")
    .replace(/(^|[ \t])#[^\n]*/gm, "$1");
}

/**
 * `true` quando o comando roda `gh pr create` precedido de atribuição(ões) de
 * ambiente (`FOO=bar gh pr create`). `isGhPrCreateCommand` (compartilhado com
 * os outros guards de `gh pr create`) não reconhece essa forma (#13539).
 */
export function isEnvPrefixedGhPrCreate(command) {
  if (typeof command !== "string") return false;
  return ENV_PREFIXED_PR_CREATE_RE.test(liveCommandText(command));
}

/** O guard de typecheck se aplica a este comando? */
export function isTscGuardedPrCreate(command) {
  return isGhPrCreateCommand(command) || isEnvPrefixedGhPrCreate(command);
}

/**
 * `true` quando `DIARIA_ALLOW_PR_WITH_TSC_ERRORS=1` aparece como atribuição de
 * ambiente na frente do `gh pr create` (também depois de outras atribuições
 * ou de `&&`/`;`). Ocorrência dentro de aspas ou de corpo de heredoc não conta
 * (#13539). Com mais de um `gh pr create` no mesmo comando, o prefixo em
 * qualquer um deles pula o guard do comando inteiro (o hook decide por comando).
 */
export function commandHasBypassAssignment(command) {
  if (typeof command !== "string") return false;
  return BYPASS_ASSIGNMENT_RE.test(liveCommandText(command));
}

/**
 * De onde veio o pedido de bypass: `"env"` (ambiente do processo do hook),
 * `"inline"` (atribuição no comando) ou `null` (nenhum).
 */
export function bypassSource(command, env = process.env) {
  if (env?.[TSC_PR_GUARD_BYPASS_ENV] === "1") return "env";
  if (commandHasBypassAssignment(command)) return "inline";
  return null;
}

/**
 * Aplica o escape hatch: se pedido, registra `tsc_pr_guard_bypassed` e devolve
 * `true` (o hook sai sem typecheck). `logFn` injetável pros testes.
 */
export function applyTscGuardBypass(command, { env = process.env, logRoot, logFn = logTscGuardEvent } = {}) {
  const source = bypassSource(command, env);
  if (source === null) return false;
  logFn(
    "tsc_pr_guard_bypassed",
    { source, command: typeof command === "string" ? command.slice(0, 500) : null },
    { repoRoot: logRoot },
  );
  return true;
}

/**
 * `true` se `tsc` é resolvível a partir de `cwd` sem precisar instalar nada
 * (`npx --no-install tsc --version`).
 *
 * **Por que NÃO checar `existsSync(cwd/node_modules)` (achado ao vivo ao
 * testar este próprio guard):** um worktree em
 * `.claude/worktrees/{tag}/` não tem `node_modules/` PRÓPRIO até `npm ci`
 * rodar (regra 3 de `context/overnight-dispatch-rules.md`) — mas a
 * resolução de módulo do Node (e por tabela do `npx`) sobe o diretório até
 * achar um `node_modules` ancestral, e o worktree fica ANINHADO dentro do
 * checkout principal. `npx tsc --noEmit` já funciona nesse caso via o
 * `node_modules` do checkout principal, mesmo sem bootstrap local — uma
 * checagem de path só em `cwd` teria produzido um falso positivo (deny)
 * exatamente no cenário legítimo mais comum. `--no-install` é o jeito
 * correto de perguntar "roda sem tocar rede/instalar nada?", que é a
 * pergunta real por trás do pedido da issue.
 *
 * **Timeout não é "não encontrado" (#15051).** No Neo sob carga a sonda de
 * 15 s estourou num worktree com `tsc` instalado e o guard recusou a PR como
 * "tsc não resolvível"; repetir com o cache quente passava. A sonda agora
 * devolve `TSC_PROBE_TIMEOUT` (string, truthy) quando o processo não terminou
 * no prazo: o chamador não recusa e segue para o typecheck de verdade, que tem
 * teto próprio (`TYPECHECK_TIMEOUT_MS`) e decide sozinho (erro de tipo, `tsc` ausente pela
 * saída do `npx`, ou infra). `false` continua sendo só a resposta "o `npx`
 * terminou e não achou o `tsc`" (ou o spawn falhou).
 */
export function checkTscAvailable(cwd, spawnFn = spawnSync) {
  const result = spawnFn("npx", ["--no-install", "tsc", "--version"], {
    cwd,
    encoding: "utf8",
    timeout: TSC_PROBE_TIMEOUT_MS,
    shell: true,
    windowsHide: true,
  });
  if (!result) return false;
  if (isSpawnTimeout(result)) return TSC_PROBE_TIMEOUT;
  if (result.error) return false;
  return result.status === 0;
}

/** Teto da sonda `npx --no-install tsc --version`, em ms. */
export const TSC_PROBE_TIMEOUT_MS = 15_000;

/** Retorno de `checkTscAvailable` quando a sonda estourou o tempo (#15051). */
export const TSC_PROBE_TIMEOUT = "timeout";

/**
 * O `spawnSync` terminou por prazo, e não por saída do processo? O Node marca
 * `error.code === "ETIMEDOUT"` (com `status: null` e o sinal do kill); sem
 * `error`, `status: null` também é processo morto por sinal antes de sair.
 */
export function isSpawnTimeout(result) {
  if (!result) return false;
  if (result.error) return result.error.code === "ETIMEDOUT";
  return result.status === null;
}

/**
 * A saída do typecheck diz que o `npx --no-install` não achou o `tsc` (#15051)?
 * É o caso em que a sonda estourou o tempo e o `tsc` de fato não existe: vira
 * a recusa de "não resolvível", nunca a de erro de tipo.
 */
export function isTscNotFoundOutput(output) {
  return typeof output === "string" && /could not determine executable to run/i.test(output);
}

/** `true` se o checkout em `cwd` tem `tsconfig.json` na raiz (#14418). */
export function hasTsconfig(cwd, exists = existsSync) {
  if (typeof cwd !== "string" || cwd === "") return false;
  try {
    return exists(join(cwd, "tsconfig.json"));
  } catch {
    return false;
  }
}

/**
 * Arquivo cuja mudança pode mudar o veredito do `tsc` (#14418): fonte
 * TypeScript (`.ts`, `.mts`, `.cts`, `.tsx`, `.d.ts` incluso) e QUALQUER
 * `.json`. O `tsconfig.json` raiz liga `resolveJsonModule`, então um JSON
 * importado por um `.ts` (ex.: `platform.config.json`) entra nos tipos;
 * isso inclui `tsconfig*.json`, `package.json` e `package-lock.json`
 * (dependência de tipos nova ou removida). Custo aceito: PR só de dado JSON
 * roda o typecheck.
 */
export function isTypecheckRelevantPath(path) {
  if (typeof path !== "string") return false;
  const p = path.trim().replaceAll("\\", "/");
  if (p === "") return false;
  return /\.(?:ts|mts|cts|tsx|json)$/i.test(p);
}

/**
 * Valor de `--base`/`-B` do `gh pr create`, fora de aspas e heredoc; `null` se
 * ausente. Só lê o segmento que começa no `gh pr create` e vai até o próximo
 * separador (`&&`, `;`, `||`, `|`, newline): o `-B x` de um `git checkout -B x
 * && gh pr create` não é a base da PR.
 */
export function prCreateBaseFlag(command) {
  if (typeof command !== "string") return null;
  const live = liveCommandText(command);
  // Só LOCALIZA o segmento (o comando já foi reconhecido por
  // isTscGuardedPrCreate); a detecção segue sendo a do guard de PII (#13550).
  const start = PR_CREATE_AT_RE.exec(live);
  if (!start) return null;
  const rest = live.slice(start.index + start[0].length);
  const segment = rest.split(/&&|\|\||;|\||\n/)[0];
  const m = /(?:^|\s)(?:--base(?:=|\s+)|-B\s+)([A-Za-z0-9._\/-]+)/.exec(segment);
  return m ? m[1] : null;
}

/** Linhas não vazias da saída de um git; `null` se o git falhou. */
function gitLines(args, cwd, spawnFn) {
  const out = gitOut(["-c", "core.quotePath=false", ...args], cwd, spawnFn);
  if (out === null) return null;
  return out.split(/\r?\n/).filter((l) => l.trim() !== "");
}

function gitOut(args, cwd, spawnFn, timeout = 15_000) {
  const result = spawnFn("git", args, {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (!result || result.error || result.status !== 0) return null;
  return String(result.stdout ?? "");
}

/** O `gh pr create` do comando leva `--head`/`-H`? Fora de aspas e heredoc. */
function mentionsHead(live) {
  const start = PR_CREATE_AT_RE.exec(live);
  const segment = start ? live.slice(start.index + start[0].length).split(/&&|\|\||;|\||\n/)[0] : live;
  return /(?:^|\s)(?:--head(?:=|\s|$)|-H)/.test(segment);
}

// Nome literal de branch: sem expansão de shell, sem `owner:` (fork) e sem
// começar por `-` (viraria flag do git).
const HEAD_BRANCH_RE = /^(?!-)[A-Za-z0-9._/-]+$/;
// `$` ou crase na mesma palavra do shell que o valor de `--head`/`--base`. Lido
// no texto cru: o tokenizer corta `docs$(…)` e sobraria só "docs".
const HEAD_BASE_EXPANSION_RE =
  /(?:^|\s)["']?(?:--(?:head|base)["']?(?:=|\s+)|-[HB]=?\s*)(?:\\.|"[^"$`]*"|'[^']*'|[^\s;&|<>()$`"'\\])*(?:"[^"$`]*)?[$`]/;
/** Programas que podem vir antes do `gh pr create` sem mover ref nenhum. */
const HARMLESS_BEFORE_CREATE = new Set(["cd", "cat", "echo"]);
/** Teto do `git ls-remote` (rede), em ms. */
const LS_REMOTE_TIMEOUT_MS = 10_000;
/** Outras flags do `gh pr create` que levam valor: o valor nunca é lido como flag. */
const OTHER_VALUE_FLAGS = new Set([
  "--title", "-t", "--body", "-b", "--body-file", "-F", "--label", "-l", "--assignee", "-a", "--reviewer", "-r",
  "--milestone", "-m", "--project", "-p", "--template", "-T", "--repo", "-R", "--recover",
]);

/**
 * Valores literais de `--head` e `--base` quando o comando é um único `gh pr
 * create` sem nada antes que possa mover o ref em origin; senão `null`.
 */
export function prCreateHeadFlags(command) {
  if (typeof command !== "string" || !mentionsHead(liveCommandText(command))) return null;
  if (HEAD_BASE_EXPANSION_RE.test(stripHeredocSpans(command).replace(/\\\r?\n/g, ""))) return null;
  const cmds = tokenizeShell(command).map((c) => resolveCommandWords(c.words));
  let found = null;
  for (const [index, words] of cmds.entries()) {
    if (words[0] === "git" && words.includes("push")) return null;
    if (words[0] !== "gh") continue;
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) i += words[i] === "-R" || words[i] === "--repo" ? 2 : 1;
    if (words[i] !== "pr" || words[i + 1] !== "create") continue;
    if (found) return null;
    if (!cmds.slice(0, index).every((w) => HARMLESS_BEFORE_CREATE.has(w[0]))) return null;
    found = words.slice(i + 2);
  }
  if (!found) return null;
  let head = null;
  let base = null;
  for (let k = 0; k < found.length; k++) {
    if (OTHER_VALUE_FLAGS.has(found[k])) {
      k++;
      continue;
    }
    const m = /^(?:(--head|--base)(?:=(.*))?|(-H|-B)=?(.*))$/s.exec(found[k]);
    if (!m) continue;
    const flag = m[1] ?? m[3];
    const value = (m[1] ? m[2] : m[4] || undefined) ?? found[++k] ?? "";
    if (flag === "--head" || flag === "-H") head = value;
    else base = value;
  }
  if (head === null || !HEAD_BRANCH_RE.test(head)) return null;
  if (base !== null && !HEAD_BRANCH_RE.test(base)) return null;
  return { head, base };
}

/**
 * Branch da PR segundo `--head`: `{ head, base, sha, remote }` a partir de
 * `origin/<head>`, ou `null` se não deu para resolver. `remote`: `"same"` (o
 * ref bate com origin), `"moved"` (origin está em outro commit) ou `"unknown"`
 * (`ls-remote` falhou ou a branch não está mais lá).
 */
export function resolvePrHead(cwd, command, spawnFn = spawnSync) {
  const flags = prCreateHeadFlags(command);
  if (!flags) return null;
  const sha = gitOut(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${flags.head}^{commit}`], cwd, spawnFn)?.trim();
  if (!sha) return null;
  const ref = `refs/heads/${flags.head}`;
  const listed = gitOut(["ls-remote", "origin", ref], cwd, spawnFn, LS_REMOTE_TIMEOUT_MS);
  const line = listed?.split("\n").map((l) => l.trim().split("\t")).find(([, name]) => name === ref);
  const remote = !line ? "unknown" : line[0] === sha ? "same" : "moved";
  return { ...flags, sha, remote };
}

/**
 * Por que a árvore do checkout em `cwd` não é a da branch da PR, ou `null` se
 * é. Git que não responde conta como "não é".
 */
export function prHeadMismatch(cwd, prHead, spawnFn = spawnSync) {
  if (prHead.remote === "moved") return `origin já não está no commit do origin/${prHead.head} local; rode git fetch origin`;
  const local = gitOut(["rev-parse", "HEAD"], cwd, spawnFn)?.trim();
  if (!local) return "não deu para ler o HEAD deste checkout";
  if (local !== prHead.sha) return `o HEAD daqui é ${local.slice(0, 9)} e a PR é ${prHead.sha.slice(0, 9)}`;
  const dirty = gitLines(["diff", "--name-only", "--no-renames", "HEAD"], cwd, spawnFn);
  if (dirty === null) return "não deu para ler o estado deste checkout";
  if (dirty.some(isTypecheckRelevantPath)) return "há arquivo TypeScript ou .json modificado e fora do commit";
  return null;
}

/** Checkout (worktree) que tem a branch em HEAD, ou `null`. */
function checkoutOfBranch(cwd, branch, spawnFn = spawnSync) {
  const blocks = gitOut(["worktree", "list", "--porcelain"], cwd, spawnFn)?.split(/\r?\n\r?\n/) ?? [];
  const block = blocks.find((b) => b.split(/\r?\n/).includes(`branch refs/heads/${branch}`));
  return block ? /^worktree (.+?)\r?$/m.exec(block)?.[1] ?? null : null;
}

/** Recusa (#16798): a PR toca TypeScript e este checkout não é o da branch dela. */
export function buildPrHeadMismatchMessage({ cwd, prHead, reason, checkout = null }) {
  const same = checkout !== null && resolve(checkout) === resolve(cwd);
  const where =
    checkout && !same
      ? [`Confira no checkout dessa branch, ${shellPath(checkout)}, com ele em origin/${prHead.head}:`, `  cd ${shellPath(checkout)} && gh pr create ...`]
      : [`Ponha um checkout em origin/${prHead.head} (nesta branch: git push ou git pull --ff-only; senão um worktree dela) e rode o gh pr create a partir dele.`];
  return [
    `gh pr create bloqueado: --head ${prHead.head} não é o que está em ${shellPath(cwd)} (${reason}) (#16798).`,
    "O typecheck e o comprovante deste checkout não valem para a PR.",
    "",
    ...where,
    `Se o typecheck estourar o teto lá, rode no mesmo checkout: npx tsx ${TYPECHECK_SCRIPT}`,
  ].join("\n");
}

/**
 * Arquivos do diff da PR: merge-base(base remota, HEAD)..HEAD, a mesma régua
 * do gate de tamanho do CI (#9403), MAIS o working tree (staged + unstaged,
 * `git diff HEAD`, e não rastreados fora do `.gitignore`): o hook roda antes
 * do comando inteiro, então num `git commit ... && gh pr create` o `.ts` que
 * vai entrar ainda não está no HEAD. Base: `--base` do comando (como
 * `origin/{base}`), senão `origin/HEAD`, senão `origin/main`/`origin/master`.
 * Diffs com `--no-renames` (rename conta as duas pontas) e
 * `core.quotePath=false` (nome não-ASCII sai cru, não entre aspas com escape
 * octal). Com `--head` (#16798) o diff é merge-base..`origin/<head>`, sem o
 * working tree. `null` quando não deu pra calcular (sem remoto, git falhou,
 * `--head` não resolvido) — o chamador segue checando, nunca pula por falta de
 * dado. `prHead`: o resultado de `resolvePrHead`, se o chamador já o tem.
 */
export function prDiffFiles(cwd, command, spawnFn = spawnSync, prHead = undefined) {
  // #14450: o hook roda antes do shell. HEAD local não representa uma
  // --head explícita nem a branch de um switch/checkout ainda não executado.
  const live = liveCommandText(command);
  if (/\bgit\s+(?:switch|checkout)\b/.test(live)) return null;
  const explicitHead = mentionsHead(live);
  const head = !explicitHead ? null : prHead === undefined ? resolvePrHead(cwd, command, spawnFn) : prHead;
  if (explicitHead && head?.remote !== "same") return null;

  const candidates = [];
  const flag = head ? head.base : prCreateBaseFlag(command);
  if (flag) candidates.push(flag.startsWith("origin/") ? flag : `origin/${flag}`);
  // Com --head, um --base que não resolve não cai no default: o diff contra
  // outra base poderia ser menor que o da PR.
  if (!(head && flag)) {
    const originHead = gitOut(["rev-parse", "--abbrev-ref", "origin/HEAD"], cwd, spawnFn)?.trim();
    if (originHead && originHead !== "origin/HEAD") candidates.push(originHead);
    candidates.push("origin/main", "origin/master");
  }
  const tip = head ? head.sha : "HEAD";
  for (const base of candidates) {
    const mb = gitOut(["merge-base", base, tip], cwd, spawnFn)?.trim();
    if (!mb) continue;
    const committed = gitLines(["diff", "--name-only", "--no-renames", mb, tip], cwd, spawnFn);
    if (head) return committed;
    const worktree = gitLines(["diff", "--name-only", "--no-renames", "HEAD"], cwd, spawnFn);
    const untracked = gitLines(["ls-files", "--others", "--exclude-standard"], cwd, spawnFn);
    if (committed === null || worktree === null || untracked === null) return null;
    return [...new Set([...committed, ...worktree, ...untracked])];
  }
  return null;
}

/**
 * O diff da PR toca algo que o `tsc` julga? `true`/`false`; `null` quando o
 * diff não pôde ser calculado (#14418).
 */
export function prDiffTouchesTypecheck(cwd, command, spawnFn = spawnSync, prHead = undefined) {
  const files = prDiffFiles(cwd, command, spawnFn, prHead);
  if (files === null) return null;
  return files.some(isTypecheckRelevantPath);
}

/** Aviso de pulo (#14418): vai pro stderr e pro `systemMessage`, nunca silencioso. */
export function buildTscSkipMessage(reason, cwd) {
  const why =
    reason === "no_ts_in_diff"
      ? "o diff da PR não toca arquivo TypeScript nem .json"
      : "o checkout não tem tsconfig.json (repo sem projeto TypeScript)";
  return `[#8482/#14418] guard de typecheck do gh pr create pulado em "${cwd}": ${why}.`;
}

function skipOutput(reason, cwd, { logFn, logRoot, warnFn }) {
  const message = buildTscSkipMessage(reason, cwd);
  try {
    warnFn(message);
  } catch {
    // stderr indisponível: o aviso ainda vai no systemMessage.
  }
  logFn("tsc_pr_guard_skipped", { reason, cwd }, { repoRoot: logRoot });
  return { systemMessage: message };
}

/**
 * Roda `npx tsc --noEmit` (tsconfig raiz — `scripts/**`, o mesmo que `npm
 * run typecheck` e o job `test` do CI) em `cwd` via `spawnFn` injetável
 * (produção: `spawnSync`; teste: fake sem processo real).
 *
 * Devolve `{ infra, timedOut?, ok, output }`:
 *   - `infra: true` quando o PRÓPRIO `tsc` não rodou (spawn falhou, timeout,
 *     sinal) — não é sinal de erro de tipo, é indisponibilidade de ambiente.
 *     `timedOut: true` separa o estouro do prazo, que o hook nega (#16726);
 *     `ok` some junto (sempre `false`, mas o chamador deve olhar `infra`
 *     primeiro e nunca tratar isso como "typecheck falhou").
 *   - `infra: false, ok: true` — typecheck limpo (exit 0).
 *   - `infra: false, ok: false` — typecheck rodou e encontrou erro(s); `output`
 *     carrega o stdout+stderr combinado do `tsc`.
 */
export function runTypecheck(cwd, spawnFn = spawnSync, uptimeMs = () => process.uptime() * 1000, tscBin = findTscBin(cwd)) {
  // `--no-install` (#15051): depois de uma sonda que estourou o tempo, o `tsc`
  // pode não existir, e sem a flag o `npx` (sem TTY assume `--yes`) baixaria o
  // pacote `tsc` do registry, que não é o TypeScript. Com a sonda ok a flag não
  // muda nada: o `tsc` já resolve sem instalar.
  // #16747: com o `tsc` achado, sem shell. O estouro (ou a morte deste hook)
  // alcança o próprio `tsc`; via `npx` no Windows morria só o `cmd.exe`.
  // #17545: no TypeScript 7 isso vale só fora do Windows (`execve`). No Windows o
  // `bin/tsc` lança o `tsc.exe`, que sobra solto até terminar (segundos): aceito.
  const [cmd, args] = tscBin ? [process.execPath, [tscBin, "--noEmit"]] : ["npx", ["--no-install", "tsc", "--noEmit"]];
  const result = spawnFn(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: typecheckTimeoutMs(uptimeMs()),
    maxBuffer: 16 * 1024 * 1024,
    // Shell só na reserva via `npx`: é um wrapper .cmd no Windows, spawnSync
    // sem shell não resolve (#6777). Args literais, sem risco de injeção.
    shell: !tscBin,
    windowsHide: true,
  });
  if (isSpawnTimeout(result)) {
    return { infra: true, timedOut: true, ok: false, output: "npx tsc --noEmit não terminou (timeout ou sinal)" };
  }
  if (!result || result.error) {
    return { infra: true, ok: false, output: String(result?.error?.message ?? result?.error ?? "spawn falhou") };
  }
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return { infra: false, ok: result.status === 0, output };
}

/** `typescript/bin/tsc` do `node_modules` de `cwd` ou de um ancestral (como o `npx` resolve), ou `null`. */
export function findTscBin(cwd, exists = existsSync) {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const bin = join(dir, "node_modules", "typescript", "bin", "tsc");
    if (exists(bin)) return bin;
    if (dirname(dir) === dir) return null;
  }
}

/** Teto do `tsc` no hook (no Zen leva 100 s ou mais: ali vale a conferência à mão). */
export const TYPECHECK_TIMEOUT_MS = 75_000;
/** Momento, contado da partida do hook, em que o `tsc` já tem de ter saído (o despachante mata o hook aos 90 s). */
export const HOOK_TYPECHECK_DEADLINE_MS = 80_000;

/** Teto do spawn descontando o que o hook já gastou. Inteiro: `spawnSync` recusa fracionário (#15220). */
export function typecheckTimeoutMs(uptimeMs) {
  return Math.floor(Math.max(1_000, Math.min(TYPECHECK_TIMEOUT_MS, HOOK_TYPECHECK_DEADLINE_MS - uptimeMs)));
}

export const TYPECHECK_SCRIPT = "scripts/check-pr-create-typecheck.ts";

const shellPath = (p) => `"${String(p).replaceAll("\\", "/").replace(/["$`]/g, "\\$&")}"`;

/**
 * Recusa por estouro do teto (#16726): como fazer a conferência que não coube.
 * A forma principal vai sem `cd` (comando encadeado pode ser negado no modo
 * agendado). `hookScript`, em branch sem o arquivo, é o do checkout do hook.
 */
export function buildTscTimeoutMessage({ cwd, hookScript = null }) {
  const command = `npx tsx ${TYPECHECK_SCRIPT}`;
  return [
    "gh pr create bloqueado: o `npx tsc --noEmit` passou do teto do hook (máquina lenta ou sob carga) e a PR sairia sem typecheck (#16726).",
    "",
    ...(hookScript
      ? ["Esta branch não tem o script de conferência: antes, traga o master com git fetch origin e git merge origin/master (nunca rebase nem force-push em branch já publicada)."]
      : []),
    `Confira à mão, sem teto, com o cwd em ${shellPath(cwd)} (timeout de 600000 ms na ferramenta Bash):`,
    `  ${command}`,
    `Fora do checkout: cd ${shellPath(cwd)} && ${command}`,
    ...(hookScript ? [`Sem poder trazer o master: com o mesmo cwd, npx tsx ${shellPath(hookScript)}`] : []),
    "",
    'Só repita o gh pr create (sem mudar o HEAD nem arquivo .ts/.json) se a saída disser "comprovante gravado".',
    "Saída 1: corrija os erros de tipo impressos e confira de novo.",
    "Saída 3: o comprovante não foi gravado; resolva o motivo impresso e confira de novo.",
    "O comprovante vale 30 min para este commit e estes arquivos.",
    "",
    `Só depois de uma conferência à mão sem erro de tipo, e sem como obter o comprovante: o escape hatch já existente, ${TSC_PR_GUARD_BYPASS_ENV}=1 gh pr create ... (registrado em data/run-log.jsonl).`,
  ].join("\n");
}

/** Trunca a saída do `tsc` pra não inflar a mensagem de recusa indefinidamente
 * — mesma preocupação de tamanho de `logSuppressedReviewInstruction` em
 * `pr-create-review.mjs`, aplicada aqui à mensagem de deny em vez do log. */
export function truncateTscOutput(output, maxChars = 4000) {
  if (typeof output !== "string") return "";
  if (output.length <= maxChars) return output;
  return `${output.slice(0, maxChars)}\n… (+${output.length - maxChars} chars, truncado)`;
}

/** Monta a mensagem de recusa quando `tsc --noEmit` falhou. */
export function buildTscDenyMessage(output) {
  return [
    "gh pr create bloqueado pelo guard mecânico de typecheck (#8482): `npx tsc --noEmit` falhou nesta branch.",
    "",
    truncateTscOutput(output),
    "",
    "Corrija o(s) erro(s) de tipo acima e rode `npx tsc --noEmit` de novo antes de reabrir `gh pr create`.",
    `Escape hatch (só pra falso positivo comprovado do guard, nunca pra contornar erro real): ${TSC_PR_GUARD_BYPASS_ENV}=1 gh pr create ... — fica registrado em data/run-log.jsonl (tsc_pr_guard_bypassed), nunca silencioso.`,
  ].join("\n");
}

/** Monta a mensagem de recusa quando `tsc` não é resolvível a partir do
 * worktree (nenhum `node_modules` local nem ancestral com `typescript`) —
 * pedido explícito da issue #8482, nunca deixar isso virar um erro críptico
 * de `tsc`/`npx` ausente. */
export function buildTscUnavailableDenyMessage(cwd) {
  return [
    `gh pr create bloqueado: não foi possível resolver \`tsc\` a partir de "${cwd}" — o guard mecânico de typecheck (#8482) precisa dele pra rodar \`npx tsc --noEmit\`.`,
    "Rode `npm ci` neste worktree (context/overnight-dispatch-rules.md item 3) e tente de novo.",
  ].join("\n");
}

/**
 * Loga um evento do guard em `data/run-log.jsonl` (mesmo formato/arquivo de
 * `logEffortDecision`/`logSuppressedReviewInstruction` em
 * `pr-create-review.mjs`). Fail-soft: uma falha ao logar nunca pode
 * propagar nem bloquear o hook.
 */
export function logTscGuardEvent(message, details, { repoRoot, appendFn = appendFileSync, mkdirFn = mkdirSync } = {}) {
  try {
    if (typeof repoRoot !== "string" || repoRoot === "") return;
    const event = {
      timestamp: new Date().toISOString(),
      edition: null,
      stage: null,
      agent: "pr-create-tsc-guard",
      level: "info",
      message,
      details,
    };
    const logPath = join(repoRoot, "data", "run-log.jsonl");
    mkdirFn(dirname(logPath), { recursive: true });
    appendFn(logPath, JSON.stringify(event) + "\n", "utf8");
  } catch {
    // Swallow everything — mesmo contrato do resto deste diretório.
  }
}

function denyOutput(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

/**
 * Primeiro filtro do hook: só Bash com `gh pr create` guardado pelo
 * typecheck. Exportado para o despachante único (#14045), que só spawna este
 * hook quando ele se aplica; `handlePayload` usa a mesma função, então o
 * filtro dos dois é um só.
 */
export function appliesTo(payload) {
  if (payload?.tool_name && payload.tool_name !== "Bash") return false;
  return isTscGuardedPrCreate(payload?.tool_input?.command);
}

/** Teto de cada `git` de um motivo de deny por estouro (#16747), em ms. */
export const DENY_GIT_TIMEOUT_MS = 3_000;

/**
 * `spawnSync` limitado ao prazo que o despachante deu (`deadline`, em ms de
 * `Date.now()`): ele espera o motivo, e a soma tem de caber no teto do hook.
 * Sem tempo, devolve erro sem abrir processo (`timeout: 0` seria sem teto).
 */
export function deadlineSpawn(deadline, spawnFn = spawnSync) {
  return (cmd, args, opts) => {
    const left = Math.floor(Math.min(DENY_GIT_TIMEOUT_MS, deadline - Date.now()));
    if (left < 1) return { status: null, error: new Error("sem tempo para o git") };
    return spawnFn(cmd, args, { encoding: "utf8", windowsHide: true, ...opts, timeout: left });
  };
}

/** Forma `execFileSync` do `deadlineSpawn`, para `isForeignRepoGhCommand`. */
export function deadlineExec(spawn) {
  return (cmd, args, opts) => {
    const r = spawn(cmd, args, { ...opts, windowsHide: true });
    if (r.error || r.status !== 0) throw r.error ?? new Error(`${cmd} saiu com ${r.status}`);
    return r.stdout;
  };
}

/**
 * Raiz do repo do comando, como o `handlePayload` resolve, mas só pelo 1º
 * candidato: um `git` estourado não pode cair no checkout seguinte e aceitar o
 * comprovante de outro.
 */
export function repoRootWithin(payload, hookDir, command, spawn) {
  return resolveGitRoot(resolveRepoRootCandidates(payload?.cwd, hookDir, command).slice(0, 1), (args, cwd) => {
    const r = spawn("git", args, { cwd, windowsHide: true });
    return r.error || r.status !== 0 ? null : String(r.stdout ?? "");
  });
}

/**
 * Motivo do deny quando o despachante mata este hook no teto dele (#16747), ou
 * `null` quando há escape hatch, PR de outro repo ou comprovante válido da
 * conferência à mão. Os outros pulos do `handlePayload` (sem `tsconfig.json`,
 * diff sem `.ts`/`.json`, checkout alheio) NÃO são repetidos: aqui negam.
 * Comprovante que não deu para validar no prazo também nega.
 */
export function timeoutDenyReason(
  payload,
  { env = process.env, deadline = Date.now() + 9_000, spawnFn = spawnSync, readReceiptFn = defaultReadReceipt, exists = existsSync } = {},
) {
  const command = payload?.tool_input?.command;
  const dir = cdTargetFromCommand(command, payload?.cwd) ?? payload?.cwd ?? process.cwd();
  if (bypassSource(command, env) !== null) return null;
  const spawn = deadlineSpawn(deadline, spawnFn);
  if (defaultIsForeignRepoGhCommand(command, dir, { execFn: deadlineExec(spawn) })) return null;
  const hookDir = dirname(fileURLToPath(import.meta.url));
  const root = repoRootWithin(payload, hookDir, command, spawn);
  // #16798: antes do comprovante, que é do HEAD daqui e não da branch da PR.
  const prHead = root ? resolvePrHead(root, command, spawn) : null;
  const mismatch = prHead ? prHeadMismatch(root, prHead, spawn) : null;
  if (mismatch) {
    return buildPrHeadMismatchMessage({ cwd: root, prHead, reason: mismatch, checkout: checkoutOfBranch(root, prHead.head, spawn) });
  }
  const input = root ? typecheckReceiptInput(root, spawn) : null;
  if (input && readReceiptFn(input)) return null;
  const cwd = root ?? dir;
  const hookScript = exists(join(cwd, TYPECHECK_SCRIPT)) ? null : join(hookDir, "..", "..", TYPECHECK_SCRIPT);
  return buildTscTimeoutMessage({ cwd, hookScript });
}

/**
 * Corpo do hook (#13539): decide sobre um payload PreToolUse e devolve o
 * objeto de saída (deny) ou `undefined` (segue o fluxo normal de permissão).
 * Tudo que toca processo, disco ou git é injetável em `deps`, pra que o teste
 * exercite o fluxo real sem spawn nem escrita no `data/run-log.jsonl`. Os
 * nomes locais `isForeignRepoGhCommand`/`isStudioCheckout` são os que os
 * guards de texto de #10618/#12951 procuram neste arquivo.
 */
export function handlePayload(payload, deps = {}) {
  const {
    env = process.env,
    hookDir,
    resolveRepoRoot = (p, dir, cmd) => resolveGitRoot(resolveRepoRootCandidates(p?.cwd, dir, cmd)),
    isForeignRepo: isForeignRepoGhCommand = defaultIsForeignRepoGhCommand,
    isStudio: isStudioCheckout = defaultIsStudioCheckout,
    resolveLogRoot = studioLogRoot,
    checkTscAvailableFn = checkTscAvailable,
    runTypecheckFn = runTypecheck,
    logFn = logTscGuardEvent,
    hasTsconfigFn = hasTsconfig,
    diffTouchesTypecheckFn = prDiffTouchesTypecheck,
    resolvePrHeadFn = resolvePrHead,
    warnFn = (message) => process.stderr.write(`${message}\n`),
    receiptInputFn = typecheckReceiptInput,
    readReceiptFn = defaultReadReceipt,
    exists = existsSync,
  } = deps;

  if (!appliesTo(payload)) return;
  const command = payload?.tool_input?.command;

  const cwd = resolveRepoRoot(payload, hookDir, command);
  if (cwd === null) return; // fail-open: nenhum candidato é repo git
  // #10618: PR de OUTRO repo (ex: vjpixel/diaria-design, `-R` ou cwd num
  // checkout dele) — esta é uma regra do diaria-studio, não se aplica lá.
  // Repo indeterminado segue aplicando a regra (comportamento anterior).
  if (isForeignRepoGhCommand(command, cwd)) return;
  // #12951: log sempre no `data/` do studio, nunca no cwd do comando.
  const logRoot = resolveLogRoot(hookDir);
  // #12951: checkout de outro repo com `origin` indeterminado.
  if (isStudioCheckout(cwd, hookDir, { command }) === false) {
    logFn("tsc_pr_guard_skipped_foreign_checkout", { cwd }, { repoRoot: logRoot });
    return;
  }

  if (applyTscGuardBypass(command, { env, logRoot, logFn })) return;

  // #14418: repo sem projeto TypeScript, ou PR que não toca nada que o tsc
  // julgue → pula com aviso. Diff incalculável (`null`) segue checando.
  const skip = { logFn, logRoot, warnFn };
  if (!hasTsconfigFn(cwd)) return skipOutput("no_tsconfig", cwd, skip);
  const prHead = resolvePrHeadFn(cwd, command);
  const touchesTypecheck = diffTouchesTypecheckFn(cwd, command, undefined, prHead);
  if (touchesTypecheck === false) return skipOutput("no_ts_in_diff", cwd, skip);
  if (touchesTypecheck === null) {
    logFn("tsc_pr_guard_diff_indeterminate", { cwd, reason: "diff indeterminado" }, { repoRoot: logRoot });
  }

  // #16798: a árvore daqui não é a da PR; rodar o tsc ou aceitar o comprovante
  // julgaria outro código.
  const mismatch = prHead ? prHeadMismatch(cwd, prHead) : null;
  if (mismatch) {
    logFn("tsc_pr_guard_head_mismatch", { cwd, head: prHead.head, reason: mismatch }, { repoRoot: logRoot });
    return denyOutput(buildPrHeadMismatchMessage({ cwd, prHead, reason: mismatch, checkout: checkoutOfBranch(cwd, prHead.head) }));
  }

  const available = checkTscAvailableFn(cwd);
  if (available === TSC_PROBE_TIMEOUT) {
    // #15051: sonda lenta não é `tsc` ausente; o typecheck decide.
    logFn("tsc_pr_guard_probe_timeout", { cwd, timeout_ms: TSC_PROBE_TIMEOUT_MS }, { repoRoot: logRoot });
  } else if (!available) {
    return denyOutput(buildTscUnavailableDenyMessage(cwd));
  }

  // Antes do `tsc`, nunca depois: as chamadas git saem do prazo dele pelo
  // `uptimeMs`. Depois do estouro não sobra folga até o despachante matar o hook.
  const input = receiptInputFn(cwd);
  if (input && readReceiptFn(input)) {
    logFn("tsc_pr_guard_receipt_accepted", { head: input.head }, { repoRoot: logRoot });
    return { systemMessage: "[#16726] typecheck do gh pr create não repetido: a conferência à mão deste commit e destes arquivos saiu limpa." };
  }

  const result = runTypecheckFn(cwd);

  if (result.timedOut) {
    logFn("tsc_pr_guard_timeout", { cwd }, { repoRoot: logRoot });
    // Branch anterior ao script: a mensagem ensina a trazê-lo.
    const hookScript = exists(join(cwd, TYPECHECK_SCRIPT)) || !hookDir ? null : join(hookDir, "..", "..", TYPECHECK_SCRIPT);
    return denyOutput(buildTscTimeoutMessage({ cwd, hookScript }));
  }

  if (result.infra) {
    logFn("tsc_pr_guard_infra_error", { output: result.output?.slice?.(0, 500) ?? null }, { repoRoot: logRoot });
    return; // fail-open: tsc não rodou por motivo de ambiente, não bloqueia
  }

  if (!result.ok && isTscNotFoundOutput(result.output)) {
    return denyOutput(buildTscUnavailableDenyMessage(cwd));
  }

  if (!result.ok) {
    logFn(
      "tsc_pr_guard_blocked",
      { command: typeof command === "string" ? command.slice(0, 500) : null },
      { repoRoot: logRoot },
    );
    return denyOutput(buildTscDenyMessage(result.output));
  }
  // ok: true — typecheck limpo, sem output, cai no fluxo normal de permissão.
}

// #2019: CLI guard — só roda o corpo do hook quando este arquivo é o
// entrypoint (nunca ao ser importado por test/block-pr-create-tsc-failure.test.ts).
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
  process.stdin.on("end", () => {
    try {
      const output = handlePayload(JSON.parse(data || "{}"), {
        hookDir: dirname(fileURLToPath(import.meta.url)),
      });
      if (output) process.stdout.write(JSON.stringify(output));
    } catch (err) {
      // Fail-open, sempre: um hook quebrado não pode travar `gh pr create`
      // legítimo. Avisa (#17625).
      warnHookFailure("block-pr-create-tsc-failure", err);
    }
  });
}
