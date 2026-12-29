// PostToolUse hook — consome AUTOMATICAMENTE uma concessão de janela de merge
// viva (#6296) assim que um comando Bash com `gh pr merge` sai com status 0
// (#6303 fleet review, Finding T; o que isso prova ou não, ver #8793 abaixo).
//
// Wired em .claude/settings.json sob hooks.PostToolUse:
//   matcher "Bash", SEM filtro `if` desde o #10681 (o portão é
//   `isGhPrMergeCommand`, checado antes de qualquer I/O).
//
// ─────────────────────────────────────────────────────────────────────────
// POR QUE ISTO EXISTE
// ─────────────────────────────────────────────────────────────────────────
//
// `grantMergeWindow` (session-registry.ts, #6296) documenta a concessão como
// "uso único" (campo `consumedAt`), mas até este hook NADA no caminho quente
// chamava `session-registry.ts consume-merge-grant` de fato — a única
// "garantia" vivia em prosa nas SKILL.md ("a sessão beneficiada confirma com
// check-merge-grant e chama consume-merge-grant logo após o merge").
//
// O problema real: a sessão beneficiada é tipicamente uma sessão INTERATIVA
// comum, que nunca leu SKILL.md nenhuma — ela só recebeu um `SendMessage`
// pedindo pra esperar a janela (Parte F do #6168). Não há motivo nenhum pra
// ela saber que precisa rodar `consume-merge-grant` depois. Combinado com o
// Finding S (concessão agora escopada por PR — ver `block-gh-pr-merge-
// subagent.mjs`), uma concessão nunca consumida continuava válida pelos 10
// minutos inteiros do TTL — mesmo escopada, ainda era uma janela aberta bem
// maior que o necessário.
//
// Isto contradiz o próprio argumento de desenho central desta issue —
// "o que depende de skill lembrar, não acontece" (ver docblock de
// `session-beacon.mjs`) — bem na peça que mais precisava de mecanismo em vez
// de prosa. Este hook fecha isso: `PostToolUse` roda depois que o comando
// Bash sai com 0 (uma saída não-zero vai pra `PostToolUseFailure`, nunca
// aqui, mesmo padrão documentado em `pr-create-review.mjs` — mas exit 0 do
// comando não prova que o `gh pr merge` sucedeu, ver #8793 abaixo), e se a
// sessão que rodou o comando tem uma
// concessão viva, ela é consumida ali mesmo — nenhuma skill precisa lembrar
// de nada, mesmo argumento que justifica o beacon inteiro.
//
// #8793: "sucesso" aqui é o exit 0 do comando Bash INTEIRO, não do `gh pr
// merge` — `gh pr merge N | tail` sai 0 mesmo com o merge recusado. E o
// filtro `if` do settings era a única coisa que restringia o hook a `gh pr
// merge`. Regra atual (`decideConsumeAfterBash`): consome quando o comando
// tem um `gh pr merge` real E a sessão tem concessão viva candidata — salvo
// quando essa concessão é ESCOPADA ao PR alvo e o GitHub mostra o PR ainda
// aberto sem auto-merge/fila, ou fechado. Concessão genérica (sem `--pr`),
// PR indeterminado ou GitHub inacessível: consome, como antes.
//
// Limitação conhecida: `gh pr merge` SEM número (infere o PR pela branch)
// + pipe com merge recusado ainda consome — sem número não há PR pra
// consultar, e o caminho seguro aqui é fechar a janela (pr-undetermined).
//
// ─────────────────────────────────────────────────────────────────────────
// FAIL-OPEN TOTAL, E POR QUÊ
// ─────────────────────────────────────────────────────────────────────────
//
// Este hook NUNCA emite `hookSpecificOutput` nenhum — não há decisão pra
// tomar em `PostToolUse` aqui (o comando Bash já saiu com status 0), só um efeito colateral
// em disco (marcar `consumedAt`). Qualquer exceção é engolida em silêncio: um
// hook quebrado aqui pode, na pior hipótese, deixar uma concessão sem marcar
// como consumida (ela expira pelo TTL de qualquer forma, 10 min) — nunca pode
// impedir ou alterar o resultado de um `gh pr merge` que já rodou.
//
// No-op silencioso no caso comum: uma coordenadora mergeando normalmente
// nunca teve concessão nenhuma pra consumir — `findLiveMergeGrantFile`
// retorna `null` e o hook não escreve nada.
//
// ─────────────────────────────────────────────────────────────────────────
// SELF-CONTAINED
// ─────────────────────────────────────────────────────────────────────────
//
// Nenhum import de `scripts/*.ts` — mesma razão dos hooks irmãos
// (`pr-create-review.mjs`, `block-gh-pr-merge-subagent.mjs`,
// `session-beacon.mjs`): um import estático de `.ts` quebra o hook inteiro,
// silenciosamente, num Node sem type-stripping nativo. A leitura de
// `merge_grant` é DUPLICADA (não importada) de
// `scripts/lib/session-registry.ts` (`findLiveMergeGrant`/`isMergeGrantLive`)
// e de `.claude/hooks/block-gh-pr-merge-subagent.mjs`
// (`readLiveMergeGrantFor`) — mesmos invariantes (só coordenadora concede,
// nunca a si mesma, uso único, TTL, tolerância de clock skew), mas esta cópia
// PRECISA saber ONDE a concessão mora (o path do arquivo da coordenadora),
// porque ao contrário das duas irmãs ela vai ESCREVER de volta
// (`merge_grant.consumedAt`) — as duas irmãs só respondem "existe uma viva?".
//
// ─────────────────────────────────────────────────────────────────────────
// #8188 — CONSUMIR TAMBÉM PRECISA SABER QUAL PR
// ─────────────────────────────────────────────────────────────────────────
//
// Até o #8188, `findLiveMergeGrantFile` casava só por `grant.grantedTo ===
// sessionId` — nunca comparava `grant.pr` contra a PR que o `gh pr merge`
// que disparou este `PostToolUse` de fato mergeou. Sessão com múltiplas PRs
// em voo (comum no modelo de onda/lote, #6299) que mergeia QUALQUER uma
// delas enquanto segura uma concessão viva pra OUTRA PR tinha essa
// concessão consumida por engano — a PR que ela realmente cobria nunca foi
// tocada, mas a janela morria mesmo assim.
//
// `block-gh-pr-merge-subagent.mjs` já resolvia isso como DIAGNÓSTICO
// (`extractGhPrMergeTargetPr`/`resolveGrantWasConsumed`/`grantCoversTarget`)
// — mostrando que o critério já era conhecido — mas quem de fato ESCREVE
// `consumedAt` (este arquivo) nunca usava o mesmo critério pra decidir SE
// deveria consumir. `extractGhPrMergeTargetPr`/`stripQuotedSpans` abaixo são
// a MESMA implementação duplicada aqui pela mesma razão "self-contained" do
// resto do arquivo (ver bloco acima) — mantidas em paridade manual com as
// de `block-gh-pr-merge-subagent.mjs`, travada por
// `test/session-conflicts-and-merge-grant.test.ts`.
//
// Mesmo critério de `resolveGrantWasConsumed`: uma concessão SEM `pr`
// (retrocompat/genérica) continua consumível por qualquer merge da sessão;
// uma concessão COM `pr` só é consumida quando `targetPr` bate exatamente.
// `targetPr` indeterminado (comando sem número, `gh pr merge` que infere a
// PR pela branch corrente, payload sem `tool_input.command`) preserva o
// comportamento pré-#8188: casa só por sessão, fail-open na direção "ainda
// consome" — não trocar a fricção de over-consumo (mitigada por `--force`)
// pela fricção pior de nunca liberar automaticamente uma concessão genuína
// nesse caso ambíguo.

import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { breakStaleLock, isDeletePendingExhausted, tryAcquireOwnedLock } from "./lib/registry-lock.mjs";
import { appendHookRunLog } from "./lib/hook-run-log.mjs";
import { isEndedSessionRecord } from "./lib/session-ended.mjs";
import {
  MERGE_GRANT_CONSUMED_D1_TTL_MS,
  d1ClaimOnce,
  d1HookFailureNotice,
  d1HookPermanentAlarm,
  d1LocksClientForHook,
  d1ReadMergeGrant,
  mergeGrantConsumedD1Name,
} from "./lib/d1-locks.mjs";
import { execFileSync } from "node:child_process";
import { stripQuotedSpans } from "./lib/shell-quote-strip.mjs";
import { extractGhPrMergeTargetPr, isGhPrMergeCommand } from "./lib/gh-pr-merge-command.mjs";
import { DIARIA_STUDIO_REPO, normalizeRepoSlug, resolveMergeTargets } from "./lib/gh-target-repo.mjs";
import { hostname } from "node:os";
import {
  ledgerConsumedAt,
  readMergeGrantConsumptions,
  recordMergeGrantConsumption,
  sessionFileIsLocal,
} from "./lib/merge-grant-ledger.mjs";
import { warnHookFailure } from "./lib/hook-failure-warning.mjs";

/** Duplicado de `MERGE_GRANT_TTL_MS` — ver session-registry.ts e
 * block-gh-pr-merge-subagent.mjs pro racional (10min: cobre a janela da
 * conversa + o gate de 2 condições que quem recebe ainda vai rodar). */
const MERGE_GRANT_TTL_MS = 10 * 60 * 1000;

/** Duplicado de `CLOCK_SKEW_TOLERANCE_MS` — ver block-gh-pr-merge-subagent.mjs
 * Finding A pro racional completo (relógios não sincronizados entre `Neo` e
 * `300` podem fazer uma concessão genuinamente recente parecer "no
 * futuro"). */
const CLOCK_SKEW_TOLERANCE_MS = 60 * 1000;

/** Só os 3 kinds coordenadores concedem — mesmo conjunto de
 * `COORDINATOR_KINDS` em `block-gh-pr-merge-subagent.mjs`/
 * `session-registry.ts`. */
const COORDINATOR_KINDS = new Set(["overnight", "develop", "continuo"]);

/**
 * Resolve a raiz do checkout PRINCIPAL — nunca a de um worktree vinculado.
 * Mesma implementação/racional dos hooks irmãos: `data/sessions/` mora na
 * junction compartilhada, só visível a partir da raiz principal.
 */
export function resolveMainRepoRoot(
  execFn = execFileSync,
  looksLikeStudioRoot = looksLikeDiariaStudioRoot,
  hookDir = dirname(fileURLToPath(import.meta.url)),
) {
  // #10618: mesmos candidatos de `block-gh-pr-merge-subagent.mjs` — checkout
  // do cwd, checkout principal de onde o hook foi carregado, raiz relativa ao
  // arquivo. Com o cwd num checkout de OUTRO repo, `data/sessions/` não
  // existe lá e a concessão nunca seria consumida. `null` = nenhum serve.
  const commonRoot = (cwd) => {
    try {
      // windowsHide (#8017, mesma classe do #7952/#7959): via função injetada,
      // invisível ao guard estático que só casa o nome literal do child_process.
      const gitDir = execFn("git", ["rev-parse", "--git-common-dir"], {
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
        ...(cwd ? { cwd } : {}),
      }).trim();
      return dirname(resolvePath(cwd ?? process.cwd(), gitDir));
    } catch {
      return null;
    }
  };
  for (const candidate of [commonRoot(undefined), commonRoot(hookDir), join(hookDir, "..", "..")]) {
    if (candidate && looksLikeStudioRoot(candidate)) return candidate;
  }
  return null;
}

/** Espelho de `looksLikeDiariaStudioRoot` em `block-gh-pr-merge-subagent.mjs`. */
export function looksLikeDiariaStudioRoot(dir) {
  try {
    if (existsSync(join(dir, "data", "sessions"))) return true;
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return pkg?.name === "diaria-studio";
  } catch {
    return false;
  }
}

export function sessionsDir(repoRoot) {
  return join(repoRoot, "data", "sessions");
}

/**
 * Remove o CONTEÚDO de spans entre aspas (simples ou duplas), preservando
 * tudo fora deles — inclusive newlines. Duplicado de
 * `block-gh-pr-merge-subagent.mjs` (`stripQuotedSpans`) pela mesma razão
 * "self-contained" do resto deste arquivo — ver #8188 no topo. Mesmo
 * comportamento: aspa simples sem escape interno, aspa dupla respeita `\"`,
 * aspa não fechada trata o resto da string como dentro do span.
 */
export { stripQuotedSpans };

/**
 * `extractGhPrMergeTargetPr` e `isGhPrMergeCommand` (#8793) vêm de
 * `./lib/gh-pr-merge-command.mjs` desde o #10681 — o MESMO detector do guard
 * `block-gh-pr-merge-subagent.mjs` (antes era uma cópia do regex, com
 * paridade travada por teste).
 *
 * `isGhPrMergeCommand` é o portão local deste hook. #8793: sem ele,
 * `extractGhPrMergeTargetPr` devolve `undefined` também pra comando SEM
 * `gh pr merge` nenhum, e `undefined` casa com qualquer concessão — um
 * `check-merge-grant` ou `merge-lock-acquire` consumia a janela antes do
 * merge.
 *
 * #10681: o settings não filtra mais este hook por `if: "Bash(gh pr
 * merge*)"`. O filtro só casava comando que COMEÇA com `gh pr merge`, e
 * `GH_REPO=x gh pr merge 5`, `env ... gh pr merge`, `/usr/bin/gh pr merge` ou
 * `gh pr -R x merge` mergeavam com a concessão sem consumi-la. O portão é
 * este detector, checado antes de qualquer I/O no `main`.
 */
export { extractGhPrMergeTargetPr, isGhPrMergeCommand };

/** Consulta GraphQL do estado de merge (#8793). `gh pr view --json` não expõe
 * `mergeQueueEntry` (medido no gh 2.92: "Unknown JSON field"); `gh api
 * graphql` expõe, e resolve `{owner}`/`{repo}` pelo repositório do cwd. */
const MERGE_STATE_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name)" +
  "{pullRequest(number:$number){state autoMergeRequest{enabledAt} mergeQueueEntry{id}}}}";

/**
 * Prazo da consulta ao `gh` (#8793).
 *
 * #17142: o hook é `async` no settings, porque no Windows o processo pode sair
 * e nunca ser dado como encerrado, e a sessão esperava por ele durante horas.
 * No modo async o harness não aplica o `timeout`, então não há teto total. Cada
 * chamada tem o seu: git 10s, `gh` 2s, D1 3s, lock 2s por tentativa. O I/O de
 * arquivo em `data/` não tem prazo nenhum.
 *
 * O consumo pode sair depois de a sessão seguir: até lá, uma concessão SEM
 * `--pr` ainda vale para um segundo merge, e uma concessão genérica nova pode
 * ser consumida no lugar da antiga. Conceder com `--pr` evita os dois casos.
 */
const GH_MERGE_STATE_TIMEOUT_MS = 2_000;

/**
 * #8793: estado do merge de `targetPr` segundo o GitHub, em 4 valores:
 *   - `"merged"`      — `state: MERGED`;
 *   - `"auto-queued"` — `OPEN` com `autoMergeRequest` ou `mergeQueueEntry`
 *                       (o `--auto` ou a fila de merge já comprometeram o merge);
 *   - `"not-merged"`  — `OPEN` sem nenhum dos dois, ou `CLOSED`;
 *   - `"unknown"`     — `targetPr` não inteiro, `gh` ausente/offline/timeout,
 *                       resposta ilegível ou sem `pullRequest`.
 *
 * Por que é preciso: `PostToolUse` dispara quando o comando Bash sai com 0,
 * não quando o merge acontece. `gh pr merge 123 --squash 2>&1 | tail -5`
 * sai com o status do `tail` — um merge recusado ("base branch policy
 * prohibits the merge", threads de review não resolvidas) chegava aqui como
 * sucesso, a janela era queimada, e o retry era bloqueado pelo guard do
 * #5716 com "concessão já consumida".
 *
 * `log(level, message, details)` opcional: falha da consulta sai como
 * `warn merge_state_check_failed {pr, code}`. Devolve `{ state, raw }`.
 */
export function resolveMergeState(targetPr, execFn = execFileSync, log = () => {}, repo = undefined) {
  if (!Number.isInteger(targetPr)) return { state: "unknown", raw: undefined };
  // #10618: PR de outro repo (`gh pr merge -R owner/name N`) é consultado
  // naquele repo — `{owner}`/`{repo}` resolveria o repo do cwd, que pode ser
  // o diaria-studio e ter um PR de mesmo número.
  const slug = normalizeRepoSlug(repo ?? "");
  const [owner, name] = slug ? slug.split("/") : ["{owner}", "{repo}"];
  let pr;
  try {
    const out = execFn(
      "gh",
      [
        "api", "graphql",
        "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${targetPr}`,
        "-f", `query=${MERGE_STATE_QUERY}`,
        "-q", ".data.repository.pullRequest",
      ],
      { encoding: "utf8", timeout: GH_MERGE_STATE_TIMEOUT_MS, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    pr = JSON.parse(String(out));
  } catch (e) {
    const code = typeof e?.code === "string" && e.code ? e.code : e instanceof SyntaxError ? "JSON_PARSE" : "UNKNOWN";
    log("warn", "merge_state_check_failed", { pr: targetPr, code });
    return { state: "unknown", raw: undefined };
  }
  const raw = pr?.state;
  if (raw === "MERGED") return { state: "merged", raw };
  if (raw === "OPEN" && (pr.autoMergeRequest || pr.mergeQueueEntry)) return { state: "auto-queued", raw };
  if (raw === "OPEN" || raw === "CLOSED") return { state: "not-merged", raw };
  log("warn", "merge_state_check_failed", { pr: targetPr, code: "UNEXPECTED_RESPONSE" });
  return { state: "unknown", raw };
}

/**
 * Decisão do corpo do hook (#8793). Devolve `{ consume, targetPr, reason }`.
 *
 * `findLiveGrant(targetPr)` é OBRIGATÓRIO: devolve a concessão viva
 * candidata (ou `null`), checada em disco ANTES de qualquer rede — a
 * coordenadora mergeando sem concessão nunca paga uma consulta.
 *
 * Não consome (`consume: false`):
 *   - `not-a-merge-command` — o comando não tem `gh pr merge` real (o filtro
 *     `if` do settings deixou de ser o único portão);
 *   - `no-live-grant` — não há concessão viva candidata;
 *   - `merge-not-happened` — concessão ESCOPADA ao PR alvo
 *     (`grant.pr === targetPr`) e estado `not-merged`. Só neste ramo a
 *     janela fica viva — é o retry legítimo depois de um merge recusado, e
 *     o escopo por PR limita o que ela ainda autoriza. Loga
 *     `info merge_grant_kept {pr, state, reason}`.
 *
 * Consome (`consume: true`):
 *   - `pr-undetermined` — `gh pr merge` sem número. Limitação conhecida:
 *     com pipe e merge recusado, ainda consome;
 *   - `generic-grant` — concessão sem `pr` (grant-merge sem `--pr`): segue
 *     consumida como antes, sem consulta — ela autoriza qualquer PR, então
 *     deixá-la viva seria o lado perigoso;
 *   - `merged` — estado `merged`;
 *   - `auto-merge-queued` — estado `auto-queued`;
 *   - `unverified-fail-open` — estado `unknown` (direção pré-#8793).
 *
 * `targetPr` (opcional, #10681): o nº da PR já lido por `resolveMergeTargets`
 * na whitelist/forma simples — o MESMO que o guard usou pra aceitar a
 * concessão (inclusive o de uma URL canônica, que `extractGhPrMergeTargetPr`
 * não lê). Ausente, o nº vem do detector.
 */
export function decideConsumeAfterBash(
  command,
  { findLiveGrant, execFn = execFileSync, log = () => {}, repo = undefined, targetPr: resolvedPr = undefined },
) {
  if (typeof findLiveGrant !== "function") throw new TypeError("decideConsumeAfterBash: findLiveGrant é obrigatório");
  if (!isGhPrMergeCommand(command)) return { consume: false, targetPr: undefined, reason: "not-a-merge-command" };
  const targetPr = Number.isSafeInteger(resolvedPr) ? resolvedPr : extractGhPrMergeTargetPr(command);
  const grant = findLiveGrant(targetPr);
  if (!grant) return { consume: false, targetPr, reason: "no-live-grant" };
  if (targetPr === undefined) return { consume: true, targetPr, reason: "pr-undetermined" };
  if (grant.pr !== targetPr) return { consume: true, targetPr, reason: "generic-grant" };
  const { state, raw } = resolveMergeState(targetPr, execFn, log, repo);
  if (state === "merged") return { consume: true, targetPr, reason: "merged" };
  if (state === "auto-queued") return { consume: true, targetPr, reason: "auto-merge-queued" };
  if (state === "not-merged") {
    log("info", "merge_grant_kept", { pr: targetPr, state: raw, reason: "merge-not-happened" });
    return { consume: false, targetPr, reason: "merge-not-happened" };
  }
  return { consume: true, targetPr, reason: "unverified-fail-open" };
}

/**
 * Acha, entre os arquivos de sessão COORDENADORA, o que contém uma concessão
 * viva emitida pra `sessionId` — e devolve `{ path, record, grant }` (não só
 * o grant, como as irmãs de leitura) porque este hook precisa saber ONDE
 * escrever `consumedAt` de volta.
 *
 * Mesmos invariantes de `readLiveMergeGrantFor`/`findLiveMergeGrant`: só
 * coordenadora concede, nunca a si mesma, uso único (`consumedAt` já
 * presente = não vale), dentro do TTL com tolerância de clock skew. `null`
 * em qualquer estado onde não dá pra confirmar uma concessão viva — nunca
 * lança.
 *
 * `targetPr` (#8188, opcional/`undefined` por padrão — retrocompat total
 * pra quem chama sem saber o PR): quando informado, uma concessão ESCOPADA
 * a outro PR (`grant.pr !== undefined && grant.pr !== targetPr`) é ignorada
 * — mesmo critério de `resolveGrantWasConsumed` em
 * `block-gh-pr-merge-subagent.mjs`. Concessão sem `pr` (genérica) continua
 * casando com qualquer `targetPr`, inclusive `undefined`.
 */
/** `{nome}.json.conflictN` — cópia de conflito do rclone bisync de um
 * arquivo de sessão (#12357). Espelho de `RCLONE_CONFLICT_SUFFIX_RE` +
 * `rcloneConflictOriginalName` (`scripts/lib/sync-conflict-copy.ts`),
 * restrito a original `.json` com nome não vazio. */
export const RCLONE_SESSION_CONFLICT_RE = /^.+\.json\.conflict\d+$/;

export function findLiveMergeGrantFile(repoRoot, sessionId, now = Date.now(), includeBackups = false, targetPr = undefined, repo = undefined) {
  if (typeof sessionId !== "string" || sessionId === "") return null;
  const dir = sessionsDir(repoRoot);
  let entries;
  try {
    if (!existsSync(dir)) return null;
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const ledger = readMergeGrantConsumptions(repoRoot); // #11113
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    // #12357: a cópia de conflito do rclone bisync (Google Drive) é
    // `{sessão}.json.conflictN` — não termina em `.json`. Entra no mesmo
    // caminho das `-safeBackup-` (só com `includeBackups`), espelhando
    // `rcloneConflictOriginalName` de `scripts/lib/sync-conflict-copy.ts`.
    const isRcloneConflictCopy = RCLONE_SESSION_CONFLICT_RE.test(name);
    if (!name.endsWith(".json") && !isRcloneConflictCopy) continue;
    // #6952: as cópias de conflito do sync entram só quando quem chama
    // pede — ver `consumeGrantUnderLock`. O default segue excluindo, pra não
    // mudar em silêncio o que o resto do arquivo considera "o registro".
    if (!includeBackups && (name.includes("-safeBackup-") || isRcloneConflictCopy)) continue;
    const path = join(dir, name);
    let record;
    try {
      record = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue; // entrada corrompida/ilegível — ignora só ela, segue as demais
    }
    if (!record || !COORDINATOR_KINDS.has(record.kind)) continue;
    // #16786: o guard ignora concessão de sessão encerrada; aqui também.
    if (isEndedSessionRecord(dir, record, entries)) continue;
    const grant = record.merge_grant;
    if (!grant || grant.grantedTo !== sessionId) continue;
    if (repo !== undefined && !grantMatchesRepo(grant, repo)) continue; // #10618: só o repo do merge
    if (grant.consumedAt) continue; // já consumida — uso único
    if (ledgerConsumedAt(ledger, grant)) continue; // #11113: consumida no registro da beneficiária
    if (grant.grantedTo === grant.grantedBy) continue; // auto-concessão nunca vale
    // #8188: concessão escopada a OUTRO PR nunca é a candidata deste merge.
    if (grant.pr !== undefined && targetPr !== undefined && grant.pr !== targetPr) continue;
    const grantedMs = Date.parse(grant.grantedAt);
    if (!Number.isFinite(grantedMs)) continue;
    const ageMs = now - grantedMs;
    if (ageMs < -CLOCK_SKEW_TOLERANCE_MS || ageMs > MERGE_GRANT_TTL_MS) continue;
    return { path, record, grant };
  }
  return null;
}

/**
 * #10618 — repo a passar explícito pra `resolveMergeState`, a partir da
 * resolução de `resolveMergeTargets`: o repo de fora da whitelist, ou o
 * diaria-studio quando ele veio explícito (`-R`/URL, inclusive a partir do
 * cwd de outro repo). Sem repo explícito → `undefined` (a consulta segue com
 * `{owner}/{repo}` do cwd, como antes).
 */
export function stateQueryRepo(resolution) {
  if (!resolution || resolution.grantRepo === null) return undefined;
  return resolution.explicitRepo ?? undefined;
}

/**
 * #10618 — espelho de `grantMatchesRepo` em `block-gh-pr-merge-subagent.mjs`:
 * a concessão vale só pro repo em que foi emitida (sem `repo` = diaria-studio).
 */
export function grantMatchesRepo(grant, targetRepo) {
  if (!grant) return false;
  // Repo presente mas ilegível não casa com repo nenhum (nunca vira o default).
  const grantRepo = grant.repo === undefined ? DIARIA_STUDIO_REPO : normalizeRepoSlug(grant.repo);
  if (grantRepo === null) return false;
  const target = normalizeRepoSlug(targetRepo ?? "") ?? DIARIA_STUDIO_REPO;
  return grantRepo === target;
}

/**
 * Devolve o record da coordenadora com `merge_grant.consumedAt` marcado —
 * função pura, sem I/O, pra ser testável isoladamente do write real.
 */
export function buildConsumedRecord(found, nowIso) {
  return { ...found.record, merge_grant: { ...found.grant, consumedAt: nowIso } };
}

/** Write atômico (write-then-rename) — mesmo padrão de `session-beacon.mjs`. */
function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value), "utf8");
  renameSync(tmp, path);
}

// ───────────────────────────────────────────────────────────────────────────
// #6952 — este hook é o TERCEIRO escritor do registro de sessão
// ───────────────────────────────────────────────────────────────────────────
//
// O #6952 fechou o lost update em `scripts/lib/session-registry.ts` e em
// `session-beacon.mjs`, serializando os dois sobre `{path}.lock`. Este arquivo
// tinha ficado de fora — e ele é justamente quem grava `merge_grant.consumedAt`
// no caminho quente de produção (o `consume-merge-grant` do CLI quase nunca é
// chamado de fato; ver "POR QUE ISTO EXISTE" no topo).
//
// Sem participar do lock, ele continua fazendo read-modify-write solto:
// `findLiveMergeGrantFile` lê o record, e o `writeJsonAtomic` grava
// `{...found.record, merge_grant:{...consumedAt}}` depois — apagando qualquer
// coisa que o beacon ou a skill tenham gravado nesse meio (um `claimed_issues`
// novo, um `touched_paths`). Dois escritores serializados e um terceiro solto
// não é exclusão mútua: é o mesmo bug com uma testemunha a menos.
//
// Pior: o que este hook perde é o `consumedAt`. Perdê-lo deixa uma concessão
// JÁ USADA viva pelo resto do TTL — uso duplo, que é o dano que o #6952
// classifica como pior que a perda.
//
// Orçamento de bloqueio pequeno pelo mesmo motivo do beacon: isto é um
// PostToolUse que roda logo depois de um comando Bash com `gh pr merge` que
// saiu com status 0, e não
// pode segurar o editor. Fail-open igual ao resto do arquivo.

// #9203: `breakStaleLock`/`tryAcquireOwnedLock` vêm de ./lib/registry-lock.mjs
// — mesma política de `scripts/lib/session-registry.ts` (dono vivo nunca é
// quebrado por idade; releitura sob `.steal` antes do unlink).
const LOCK_TIMEOUT_MS = 2_000;
const CAS_ATTEMPTS = 3;

/**
 * Marca a concessão viva de `sessionId` como consumida, sob o MESMO
 * `{path}.lock` que os outros dois escritores usam, relendo o record fresco
 * DENTRO do lock (nunca o snapshot que `findLiveMergeGrantFile` leu antes).
 *
 * Devolve `true` se gravou. `false` cobre tanto "não havia concessão viva"
 * quanto "não consegui gravar" — este hook é fail-open total e não tem canal
 * de saída (PostToolUse é side-effect puro), então a distinção não teria onde
 * aparecer; quem precisa dela é o CLI, não aqui.
 *
 * `targetPr` (#8188): repassado a `findLiveMergeGrantFile` — só concessões
 * escopadas a ESTE PR (ou sem escopo de PR nenhum) são candidatas. Sem isto,
 * o loop abaixo consumia INDISCRIMINADAMENTE toda concessão viva da sessão
 * em `data/sessions/` a cada merge — inclusive a de um PR completamente
 * diferente que a mesma sessão também tinha em voo (cenário de onda/lote,
 * #6299) — porque cada iteração faz uma busca nova, sem lembrar QUAL PR
 * disparou o hook.
 */
export function consumeGrantUnderLock(
  repoRoot,
  sessionId,
  nowIso = new Date().toISOString(),
  // Só pra teste: o caso "lock retido é respeitado" precisa esperar o
  // orçamento estourar, e os 3×2s de produção custavam 6s de wall-clock na
  // suíte — o bastante, somado aos outros testes de lock, pra estourar o
  // orçamento de 300s do batch do runner paralelo. Produção nunca passa isto.
  attempts = CAS_ATTEMPTS,
  lockTimeoutMs = LOCK_TIMEOUT_MS,
  targetPr = undefined,
  // @internal Seam de teste (#9280): `acquire` substitui `tryAcquireOwnedLock`.
  opts = {},
) {
  // #6952 (achado do review independente): varre o GRUPO inteiro — arquivo
  // real E cópias `-safeBackup-*`. Desde que `mergeSessionRecords` passou a
  // UNIR o `merge_grant`, uma concessão que vive só numa cópia de conflito é
  // ENCONTRADA por `findLiveMergeGrant`; se este hook (que é quem consome no
  // caminho quente) continuasse cego a backup, essa concessão seria
  // encontrável e inconsumível — viva o TTL inteiro. Consumir de mais nunca é
  // o lado perigoso: fecha janela, não abre.
  let consumedAny = false;
  for (;;) {
    // #10618: `opts.repo` restringe ao repo do merge (ausente = qualquer, comportamento anterior).
    const initial = findLiveMergeGrantFile(repoRoot, sessionId, Date.now(), true, targetPr, opts.repo);
    if (!initial) return consumedAny;
    // #11113: arquivo de OUTRA máquina nunca é escrito daqui. O write
    // concorria (via OneDrive) com o heartbeat/`grant-merge` da coordenadora,
    // virava cópia de conflito a cada merge e deixava a cópia local sem as
    // concessões seguintes. O consumo vai pro registro da própria
    // beneficiária, que todos os leitores consultam.
    const localTag = opts.localTag ?? machineTag();
    if (!sessionFileIsLocal(basename(initial.path), initial.record.kind, localTag)) {
      if (!recordMergeGrantConsumption(repoRoot, initial.grant, nowIso)) {
        logGrantNotConsumed(repoRoot, Object.assign(new Error("ledger write failed"), { code: "LEDGER_WRITE_FAILED" }), initial.path, 1);
        return consumedAny;
      }
      consumedAny = true;
      opts.onConsumed?.(initial.grant);
      continue;
    }
    if (!consumeOneUnderLock(initial, nowIso, attempts, lockTimeoutMs, repoRoot, opts)) return consumedAny;
    consumedAny = true;
    // #12842: cada concessão consumida no laço, não só a 1ª, ganha a marca no D1.
    opts.onConsumed?.(initial.grant);
  }
}

/**
 * #14977: dispara o alarme da máquina (erro permanente do D1) e registra o
 * desfecho no run-log (`d1_hook_permanent_alarm`). Nunca lança.
 */
function alarmD1PermanentFromConsumeHook(repoRoot, what, error, env, alarmFn) {
  let alarm;
  try {
    alarm = alarmFn(repoRoot, what, error, { env });
  } catch (e) {
    alarm = { status: "failed", reason: String(e?.message ?? e) };
  }
  appendHookRunLog(repoRoot, "consume-merge-grant", alarm?.status === "failed" ? "warn" : "info", "d1_hook_permanent_alarm", {
    what,
    ...alarm,
  });
}

/**
 * #12842: marca no D1 o consumo de cada concessão em `grants` — visível a
 * toda máquina sem esperar o sync de data/sessions/. O guard
 * (`block-gh-pr-merge-subagent.mjs`) trata a concessão marcada como
 * consumida. Best-effort: D1 fora do ar deixa rastro (run-log + stderr) e o
 * consumo local continua valendo. `"already"` = a marca já existia, ou seja
 * CONSUMO DUPLO da mesma concessão: alarme `error` no run-log e stderr.
 * `env`/`fetchFn` são seams de teste (mesma resolução de `d1LocksClientForHook`).
 * #14977: a 1ª escrita com erro PERMANENTE abre a issue de alarme da máquina
 * (`d1HookPermanentAlarm`), uma vez por chamada; `alarmFn` é seam de teste.
 */
export async function markConsumedGrantsInD1(
  repoRoot,
  sessionId,
  grants,
  env = process.env,
  fetchFn = undefined,
  alarmFn = d1HookPermanentAlarm,
) {
  if (grants.length === 0) return;
  let alarmed = false;
  const d1 = d1LocksClientForHook(repoRoot, env, fetchFn);
  if (!d1.client) {
    if (d1.reason) {
      appendHookRunLog(repoRoot, "consume-merge-grant", "warn", "d1_locks_unavailable", { reason: d1.reason });
      process.stderr.write(`d1-locks (#12842): marca de consumo não gravada no D1 (${d1.reason}).\n`);
    }
    return;
  }
  for (const g of grants) {
    const r = await d1ClaimOnce(d1.client, mergeGrantConsumedD1Name(g), sessionId, MERGE_GRANT_CONSUMED_D1_TTL_MS);
    const identity = { grantedBy: g.grantedBy, grantedTo: g.grantedTo, grantedAt: g.grantedAt };
    if (!r.ok) {
      appendHookRunLog(repoRoot, "consume-merge-grant", r.permanent ? "error" : "warn", "d1_grant_marker_write_failed", {
        ...identity,
        error: r.error,
        permanent: r.permanent,
      });
      process.stderr.write(`${d1HookFailureNotice("marca de consumo da concessão", r.error, r.permanent)}\n`);
      if (r.permanent && !alarmed) {
        alarmed = true;
        alarmD1PermanentFromConsumeHook(repoRoot, "consume-merge-grant: marca de consumo da concessão", r.error, env, alarmFn);
      }
    } else if (r.value === "already") {
      appendHookRunLog(repoRoot, "consume-merge-grant", "error", "merge_grant_double_consumed", { ...identity, sessionId });
      process.stderr.write(
        `d1-locks (#12842): concessão de ${g.grantedBy} a ${g.grantedTo} (${g.grantedAt}) já constava como ` +
          "CONSUMIDA no D1 — consumo duplo.\n",
      );
    }
  }
}

/**
 * #13242: concessão viva para `sessionId` que só o D1 conhece (o `grant-merge`
 * da coordenadora de outra máquina gravou lá e o arquivo dela ainda não
 * sincronizou). Consumir só FECHA janela, então aqui não se exige que a
 * concedente esteja na varredura (o guard exige, antes do merge): basta a
 * linha válida (`d1ReadMergeGrant`), dentro do TTL, sem consumo no registro da
 * beneficiária. `null` = nenhuma, ou o D1 não respondeu (rastro no run-log).
 * `env`/`fetchFn` são seams de teste. #14977: leitura com erro PERMANENTE abre
 * a issue de alarme da máquina (`alarmFn`, seam de teste).
 */
export async function findLiveMergeGrantInD1ForHook(
  repoRoot,
  sessionId,
  repo,
  now = Date.now(),
  env = process.env,
  fetchFn = undefined,
  alarmFn = d1HookPermanentAlarm,
) {
  const d1 = d1LocksClientForHook(repoRoot, env, fetchFn);
  if (!d1.client) return null;
  const r = await d1ReadMergeGrant(d1.client, sessionId, repo);
  if (!r.ok) {
    appendHookRunLog(repoRoot, "consume-merge-grant", r.permanent ? "error" : "warn", "d1_grant_read_failed", {
      error: r.error,
      permanent: r.permanent,
    });
    if (r.permanent) {
      alarmD1PermanentFromConsumeHook(repoRoot, "consume-merge-grant: concessão de merge", r.error, env, alarmFn);
    }
    return null;
  }
  const grant = r.value;
  if (!grant) return null;
  if (ledgerConsumedAt(readMergeGrantConsumptions(repoRoot), grant)) return null;
  const grantedMs = Date.parse(grant.grantedAt);
  if (!Number.isFinite(grantedMs)) return null;
  const ageMs = now - grantedMs;
  if (ageMs < -CLOCK_SKEW_TOLERANCE_MS || ageMs > MERGE_GRANT_TTL_MS) return null;
  return grant;
}

/** Espelho de `machineTag()` de session-registry.ts / block-gh-pr-merge-subagent.mjs. */
export function machineTag() {
  try {
    return (hostname() || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
  } catch {
    return "unknown";
  }
}

/** Marca `consumedAt` num único arquivo do grupo, sob o lock dele. */
function consumeOneUnderLock(initial, nowIso, attempts = CAS_ATTEMPTS, lockTimeoutMs = LOCK_TIMEOUT_MS, repoRoot = undefined, opts = {}) {
  const lockPath = `${initial.path}.lock`;
  const acquire = opts.acquire ?? tryAcquireOwnedLock;
  let lastErr = null;

  for (let i = 0; i < attempts; i++) {
    let acquired = false;
    try {
      breakStaleLock(lockPath);
      const deadline = Date.now() + lockTimeoutMs;
      for (;;) {
        if (acquire(lockPath)) { acquired = true; break; }
        if (Date.now() >= deadline) throw Object.assign(new Error(`lock timeout: ${lockPath}`), { code: "LOCK_TIMEOUT" });
        // Espera 50ms DORMINDO, não em busy wait (#6952/#6969, #7031).
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }

      // Relê ESTE arquivo dentro do lock — nunca o snapshot de fora, e nunca
      // uma busca global nova (que poderia cair noutro arquivo do grupo e
      // gravar no lugar errado, com o lock do arquivo errado na mão).
      const record = JSON.parse(readFileSync(initial.path, "utf8"));
      const grant = record?.merge_grant;
      // Sumiu, virou outra concessão, ou já foi consumida por outro caminho
      // entre a busca e o lock: nada a fazer, e forçar ressuscitaria o velho.
      if (
        !grant ||
        grant.grantedTo !== initial.grant.grantedTo ||
        grant.grantedBy !== initial.grant.grantedBy ||
        grant.grantedAt !== initial.grant.grantedAt ||
        grant.consumedAt
      ) {
        return false;
      }

      writeJsonAtomic(initial.path, buildConsumedRecord({ record, grant }, nowIso));

      const onDisk = JSON.parse(readFileSync(initial.path, "utf8"));
      if (onDisk?.merge_grant?.consumedAt !== nowIso) {
        throw Object.assign(new Error("CAS verify failed: outro escritor sobrescreveu o consumedAt"), { code: "CAS_VERIFY_FAILED" });
      }
      return true;
    } catch (e) {
      // Retry: contenção de lock, ou verify perdido pro caminho advisory
      // cross-máquina do sync (#6182). O rastro sai UMA vez, depois do laço.
      lastErr = e;
    } finally {
      if (acquired) { try { unlinkSync(lockPath); } catch { /* ignore */ } }
    }
  }
  // #9280: esgotou as tentativas — o grant fica sem consumir até o TTL. Deixa
  // rastro (stderr + data/run-log.jsonl) pra QUALQUER causa, classificada.
  logGrantNotConsumed(repoRoot, lastErr, initial.path, attempts);
  return false;
}

/**
 * Classe estável da falha que impediu o consumo (#9280). Lê só propriedades
 * estruturadas (`code`, marcador de delete-pending), nunca a mensagem.
 */
export function classifyConsumeError(e) {
  if (isDeletePendingExhausted(e)) return "DELETE_PENDING_EXHAUSTED";
  if (typeof e?.code === "string" && e.code) return e.code;
  if (e instanceof SyntaxError) return "JSON_PARSE";
  return "UNKNOWN";
}

/** Aviso único de grant não consumido: stderr + run-log, sem conteúdo do registro (#9280). */
export function logGrantNotConsumed(repoRoot, err, path, attempts, deps = {}) {
  const code = classifyConsumeError(err);
  const file = basename(path);
  try {
    process.stderr.write(`[consume-merge-grant] concessão não consumida em ${file} após ${attempts} tentativas (${code})\n`);
  } catch { /* ignore */ }
  appendHookRunLog(repoRoot, "consume-merge-grant", "warn", "merge_grant_not_consumed", { code, file, attempts }, deps);
}

// #2019-style CLI guard — só roda o corpo do hook quando este arquivo é o
// entrypoint (nunca ao ser importado por test/session-conflicts-and-merge-grant.test.ts).
const _argv1 = process.argv[1]?.replaceAll("\\", "/") ?? "";
if (
  // #9214: path com espaço/não-ASCII chega percent-encoded em import.meta.url
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) ||
  import.meta.url === `file://${_argv1}` ||
  import.meta.url === `file:///${_argv1.replace(/^\//, "")}`
) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", async () => {
    try {
      const payload = JSON.parse(data || "{}");
      const sessionId = payload.session_id;
      if (!sessionId) return; // sem identidade não há concessão pra procurar
      // #10681: sem o filtro `if` do settings este hook roda depois de TODO
      // Bash — o portão vem antes do `git rev-parse` de `resolveMainRepoRoot`.
      if (!isGhPrMergeCommand(payload.tool_input?.command)) return;
      const repoRoot = resolveMainRepoRoot();
      if (repoRoot === null) return; // sem registro localizável: a concessão expira pelo TTL
      // #8793: só consome depois de um `gh pr merge` REAL (nunca de um
      // `check-merge-grant`/`merge-lock-acquire` que chegue aqui por falha
      // do filtro `if` do settings) e sem evidência de que o merge falhou
      // (pipe pro `tail` mascarando o exit code). `targetPr` (#8188) é o PR
      // que este `gh pr merge` mergeou — `undefined` quando o comando não
      // traz número, preservando o comportamento pré-#8188 nesse caso (ver
      // docblock de `consumeGrantUnderLock`).
      // #10618: a concessão só é consumida pelo merge do MESMO repo em que
      // foi emitida (ausente = diaria-studio) — ver `grantMatchesRepo`.
      const command = payload.tool_input?.command;
      // Mesma resolução do guard (`resolveMergeTargets`): os dois hooks
      // concordam sobre quando uma concessão foi de fato usada.
      const resolution = resolveMergeTargets(command, payload.cwd);
      appendHookRunLog(repoRoot, "consume-merge-grant", resolution.mode === "strict" ? "warn" : "info", "merge_target_repo", {
        mode: resolution.mode,
        targets: resolution.targets,
        grantRepo: resolution.grantRepo,
      });
      // Fora da whitelist/forma simples o guard não aceitou concessão — não há o que consumir.
      if (resolution.grantRepo === null) return;
      const targetRepo = resolution.grantRepo;
      // O repo vai explícito pra consulta do estado sempre que foi
      // DETERMINADO (inclusive o diaria-studio via -R de um cwd de outro repo);
      // indeterminado/ilegível/fora da allowlist segue com `{owner}/{repo}` do cwd.
      // #13242: sem concessão em arquivo, a do D1 (concedente de outra máquina).
      const d1Grant = findLiveMergeGrantFile(repoRoot, sessionId, Date.now(), true, resolution.pr ?? undefined, targetRepo)
        ? null
        : await findLiveMergeGrantInD1ForHook(repoRoot, sessionId, targetRepo);
      const d1GrantCovers = (pr) =>
        d1Grant !== null && (d1Grant.pr === undefined || pr === undefined || d1Grant.pr === pr) ? d1Grant : null;
      const decision = decideConsumeAfterBash(command, {
        repo: stateQueryRepo(resolution),
        // Mesmo nº de PR que o guard usou pra aceitar a concessão (#10681).
        targetPr: resolution.pr ?? undefined,
        findLiveGrant: (pr) =>
          findLiveMergeGrantFile(repoRoot, sessionId, Date.now(), true, pr, targetRepo)?.grant ?? d1GrantCovers(pr),
        log: (level, message, details) => appendHookRunLog(repoRoot, "consume-merge-grant", level, message, details),
      });
      if (!decision.consume) return;
      const targetPr = decision.targetPr;
      // #6952: sob o lock compartilhado, relendo fresco lá dentro — nunca o
      // read-modify-write solto que apagava a escrita concorrente do beacon.
      // #12842: `onConsumed` recolhe CADA concessão consumida no laço, para a
      // marca de uso único no D1 (abaixo).
      const consumedGrants = [];
      consumeGrantUnderLock(repoRoot, sessionId, new Date().toISOString(), CAS_ATTEMPTS, LOCK_TIMEOUT_MS, targetPr, {
        repo: targetRepo,
        onConsumed: (g) => consumedGrants.push(g),
      });
      // #13242: a concessão só do D1 não tem arquivo a carimbar — o consumo é
      // o registro da beneficiária + a marca de uso único no D1.
      const d1Covered = d1GrantCovers(targetPr);
      if (consumedGrants.length === 0 && d1Covered !== null) {
        recordMergeGrantConsumption(repoRoot, d1Covered, new Date().toISOString());
        consumedGrants.push(d1Covered);
      }
      await markConsumedGrantsInD1(repoRoot, sessionId, consumedGrants);
      // Nunca emitir saída — PostToolUse aqui é side-effect puro, nunca decisão.
    } catch (err) {
      // Fail-open total — ver "FAIL-OPEN TOTAL" no topo do arquivo. Avisa (#17625).
      warnHookFailure("consume-merge-grant-on-merge", err, { effect: "a concessão de merge não foi consumida" });
    }
  });
}
