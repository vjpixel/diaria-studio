#!/usr/bin/env npx tsx
/**
 * scripts/branch-cleanup.ts (#6802)
 *
 * CLI de GC de branches locais + worktrees — ver `scripts/lib/branch-cleanup.ts`
 * pro critério puro/docs completas do POR QUÊ (o achado central: neste
 * repo o merge é sempre SQUASH, então `merge-base --is-ancestor` sozinho
 * classifica branch integrada como "não mergeada" — 51 de 61 no lote
 * medido — e apagaria trabalho se usado como único critério de segurança
 * ao contrário; usado aqui só como sinal SECUNDÁRIO, nunca substitui o
 * estado real da PR via `gh`).
 *
 * Uso:
 *   npx tsx scripts/branch-cleanup.ts                # dry-run (default) — relatório, gh NÃO apaga nada
 *   npx tsx scripts/branch-cleanup.ts --push          # apaga as safe-delete/safe-remove de verdade
 *   npx tsx scripts/branch-cleanup.ts --skip-worktrees # só branches, não mexe em worktree nenhum
 *   npx tsx scripts/branch-cleanup.ts --push --confirm-shared # prossegue mesmo com sessão coordenadora ativa
 *
 * ## Guard de sessão compartilhada (#7044, P0 do review da PR #7044)
 *
 * Este script roda diariamente e desassistido (task `Diaria-Branch-Cleanup`,
 * `--push`) num checkout compartilhado por overnight/develop/contínuo
 * simultâneos — remove o MESMO tipo de recurso (worktree + branch) que
 * `scripts/cleanup-merged-worktrees.ts`, que já resolvia este problema desde
 * o #5156 item 9 e nunca era consultado aqui. Passo 0, ANTES de qualquer
 * outro passo: `shouldSkipForSharedSession` (`scripts/lib/shared-session-guard.ts`)
 * pula a varredura inteira quando há sessão COORDENADORA ativa não-stale,
 * salvo `--confirm-shared`. Mesmo com `--confirm-shared`, um worktree cujo
 * path consta em `worktrees` de QUALQUER sessão ativa (`activeSessionWorktreePaths`)
 * nunca é `safe-remove` — ver `registeredBySession` em
 * `classifyWorktreeForCleanup` (`scripts/lib/branch-cleanup.ts`).
 *
 * Passos (nesta ordem):
 *   1. `git worktree prune` — sempre roda, mesmo em dry-run (é uma operação
 *      do PRÓPRIO git que só remove metadado de worktree cujo diretório no
 *      disco já não existe mais — nunca toca um diretório que ainda existe,
 *      então não tem "modo apagar" a proteger com --push).
 *   2. `git fetch origin master --quiet` — `isAncestorOfMaster` (passo 4)
 *      compara contra `origin/master`, não o `master` local: sem fetch, um
 *      checkout desatualizado só produziria falso NEGATIVO (branch que já
 *      é ancestral de verdade cai em `needs-review` por engano) — direção
 *      seguraça, mas o fetch fecha a lacuna de qualquer jeito. Falha do
 *      fetch é fail-soft aqui (loga e segue com o `origin/master` que já
 *      existir localmente) — diferente do `gh pr list` do passo 3, que é
 *      o critério PRIMÁRIO e aborta o script inteiro se falhar.
 *   3. Lista branches locais (`git for-each-ref refs/heads`), exclui
 *      `master`/`main` e qualquer branch checked-out em algum worktree
 *      (`git branch -D` recusaria de qualquer forma — filtrar antes evita
 *      erro ruidoso no meio do lote).
 *   4. 1 chamada `gh pr list --state all --json headRefName,state --limit
 *      N` pra TODAS as branches de uma vez (não 1 chamada por branch —
 *      745 branches locais medidas na issue, uma chamada por branch
 *      estouraria rate limit em minutos). Um PR de uma branch antiga
 *      demais pra caber no limite conta como "nenhuma PR encontrada" —
 *      cai em `needs-review`, direção fail-closed (nunca vira
 *      `safe-delete` por engano de paginação). Falha desta chamada ABORTA
 *      o script inteiro (fail-closed — sem `gh`, nada pode ser classificado
 *      com segurança).
 *   5. Classifica cada branch (`classifyBranchForCleanup`) e cada worktree
 *      restante (`classifyWorktreeForCleanup`, cruzando com a decisão da
 *      branch dele).
 *   6. Sem `--push`: imprime relatório (contagens + listas) e para — gh
 *      NUNCA é chamado com efeito, git NUNCA apaga nada.
 *   7. Com `--push`: **worktrees primeiro** (`git worktree remove --force`
 *      nas `safe-remove` — remover o worktree libera a branch dele pro
 *      passo seguinte, se ela também for `safe-delete`), **depois**
 *      branches (`git branch -D` nas `safe-delete` restantes). `--force`
 *      só é seguro aqui porque o passo 5 já confirmou porcelain limpo E
 *      não-locked — nunca sobre diff sujo, status desconhecido, ou
 *      worktree explicitamente travado. Re-confirma `git status
 *      --porcelain` IMEDIATAMENTE antes de cada remoção (não só na
 *      classificação) — fecha a janela de corrida entre classificar e
 *      apagar, onde outra sessão poderia ter sujado o worktree nesse
 *      meio-tempo (review da PR #6852, P2/P3 — checkout compartilhado é
 *      padrão conhecido deste repo). `needs-review` NUNCA é tocado por
 *      este script, com ou sem --push — fica só no relatório, pra decisão
 *      humana.
 *
 * ## Exit code (#17878)
 *
 * 3 (`EXIT_REGISTRY_UNREADABLE`): varredura pulada porque o registro de
 * sessões (ou um arquivo dele) está ilegível; nada foi limpo. 1: remoção ou
 * listagem falhou. 0: rodou, ou pulou por sessão coordenadora ativa.
 *
 * ## Fail-closed em erro de LISTAGEM (review da PR #6852, P2)
 *
 * `git worktree list`/`git for-each-ref` que FALHAM (não "saída vazia",
 * FALHAM — erro de processo) nunca são tratados como "0 candidatos, nada a
 * fazer": um erro estrutural (cwd não é repo git, permissão) reportado como
 * sucesso vazio esconderia que a varredura simplesmente não rodou. Esses 2
 * comandos abortam o script (mesma disciplina do `gh pr list`) se falharem
 * — só `git worktree prune` é best-effort (puramente informativo, nunca
 * decide segurança de nada).
 */

import { execFileSync } from "node:child_process";
import { applyCliAction, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { resolveWorktreeRemoval } from "./lib/worktree-remove.ts"; // #8209
import { findCwdHolder, listCwdHolders } from "./lib/worktree-cwd-guard.ts"; // #17815
import { resolveMainCheckoutRoot } from "./lib/main-checkout-root.ts"; // #17815
import { citeOwnDataFiles, rescueOwnData } from "./lib/orphan-rescue.ts"; // #17815
import { listProcessesStrict } from "./lib/list-processes.ts"; // #14335
import { describeRescue, makeOrphanRescuer } from "./lib/orphan-rescue.ts"; // #14335
import {
  EXIT_REGISTRY_UNREADABLE, // #17878
  classifyBranchForCleanup,
  classifyWorktreeForCleanup,
  hasRemovalFailure,
  parseWorktreeListPorcelain,
  type CleanupDecision,
  type PorcelainStatus,
  type PrState,
  type WorktreeCleanupDecision,
} from "./lib/branch-cleanup.ts";
import { isCoordinatorKind } from "./lib/session-registry.ts";
import {
  activeSessionWorktreePaths,
  listActiveSessionsSafe,
  requireSessionRegistryRoot,
  normalizeWorktreePath,
  shouldSkipForSharedSession,
  skippedSessionFilesReason,
} from "./lib/shared-session-guard.ts";

const LOG_PREFIX = "[branch-cleanup]";
/** Generoso o bastante pra cobrir o volume medido na issue (745 branches
 * locais) sem paginar — `gh pr list` aceita limites grandes num único
 * request. PR mais velha que isso cai em `needs-review` (fail-closed),
 * nunca em `safe-delete` por engano de paginação — o sinal secundário
 * (`isAncestorOfMaster`) ainda cobre branch fora da janela que de fato foi
 * integrada, então "sem PR encontrada por paginação" nunca é, sozinho, o
 * que decide `needs-review` — precisa TAMBÉM não ser ancestral. */
const GH_PR_LIST_LIMIT = 3000;

/** #6802, review da PR #6852 (P2, confiança alta) — todo `catch` deste
 * arquivo agora LOGA antes de engolir o erro. Um `gitOrNull` mudo (comportamento
 * pré-review) deixava "comando falhou" e "saída legitimamente vazia"
 * indistinguíveis nos 3 caminhos de listagem — exatamente o padrão "null
 * confundido com sinal negativo confirmado" que este fix fecha. */
function logGitFailure(args: string[], e: unknown): void {
  console.error(`${LOG_PREFIX} git ${args.join(" ")} falhou: ${(e as Error).message}`);
}

function git(args: string[], cwd = process.cwd()): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Best-effort de verdade — só pra comandos cujo resultado NUNCA decide
 * segurança de apagar nada (`git worktree prune`). Loga a falha, nunca
 * lança. NÃO usar para nenhum comando cujo resultado alimenta
 * classificação — ver `gitRequired` abaixo. */
function gitBestEffort(args: string[], cwd = process.cwd()): string | null {
  try {
    return git(args, cwd);
  } catch (e) {
    logGitFailure(args, e);
    return null;
  }
}

/** Resultado de um comando cujo resultado ALIMENTA classificação/segurança
 * — nunca colapsa erro e vazio no mesmo valor. `ok: false` é sempre
 * fail-closed no chamador (aborta, ou trata como "sujo"/"desconhecido"),
 * nunca como "lista vazia legítima". */
type GitRequiredResult = { ok: true; stdout: string } | { ok: false; error: string };

function gitRequired(args: string[], cwd = process.cwd()): GitRequiredResult {
  try {
    return { ok: true, stdout: git(args, cwd) };
  } catch (e) {
    logGitFailure(args, e);
    return { ok: false, error: (e as Error).message };
  }
}

/** Commit da branch local; `null` quando não deu pra ler (fail-closed). */
function localBranchSha(branch: string, cwd: string): string | null {
  const r = gitRequired(["rev-parse", "--verify", `refs/heads/${branch}`], cwd);
  return r.ok && r.stdout ? r.stdout : null;
}

function isAncestorOfMaster(branch: string, cwd: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", branch, "origin/master"], { cwd, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** `git status --porcelain` num worktree específico — nunca retorna
 * `"clean"` quando o comando falhou (ver `PorcelainStatus`). */
function checkPorcelainStatus(path: string, cwd: string): PorcelainStatus {
  try {
    const out = git(["-C", path, "status", "--porcelain"], cwd);
    return out.length === 0 ? "clean" : "dirty";
  } catch (e) {
    console.error(`${LOG_PREFIX} git status --porcelain falhou em ${path}: ${(e as Error).message} — tratando como desconhecido (fail-closed)`);
    return "unknown";
  }
}

interface PrRecord {
  headRefName: string;
  state: string;
  headRefOid?: string;
  isCrossRepository?: boolean;
}

const KNOWN_PR_STATES: ReadonlySet<string> = new Set<PrState>(["OPEN", "CLOSED", "MERGED"]);

interface BranchPrs {
  states: PrState[];
  /** #16431: head de cada PR MERGED — o único commit que autoriza apagar a branch. */
  mergedHeadOids: string[];
}

function fetchAllPrStates(cwd: string): Map<string, BranchPrs> {
  const out = execFileSync(
    "gh",
    ["pr", "list", "--state", "all", "--json", "headRefName,state,headRefOid,isCrossRepository", "--limit", String(GH_PR_LIST_LIMIT)],
    { cwd, encoding: "utf8" },
  );
  const records = JSON.parse(out) as PrRecord[];
  const map = new Map<string, BranchPrs>();
  for (const r of records) {
    // Estado fora do vocabulário conhecido (typo do lado do gh, ou um
    // valor futuro do GitHub) nunca vira "MERGED" por acidente — só é
    // adicionado se bater EXATAMENTE um dos 3 literais reconhecidos;
    // fora disso, a branch correspondente simplesmente não ganha esse
    // sinal (equivalente a "PR não encontrada" pra fins de classificação,
    // fail-closed).
    if (!KNOWN_PR_STATES.has(r.state)) continue;
    // #16481: PR de fork (ou sem o campo) não decide o destino de branch nossa.
    if (r.isCrossRepository !== false) continue;
    const prs = map.get(r.headRefName) ?? { states: [], mergedHeadOids: [] };
    prs.states.push(r.state as PrState);
    if (r.state === "MERGED" && r.headRefOid) prs.mergedHeadOids.push(r.headRefOid);
    map.set(r.headRefName, prs);
  }
  return map;
}

interface WorktreeDecisionRow extends WorktreeCleanupDecision {
  readonly path: string;
  readonly branch: string | null;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // #17443: `--push --help` apagava em vez de mostrar o uso.
  const exit = applyCliAction(argv, {
    script: "scripts/branch-cleanup.ts",
    booleans: ["push", "skip-worktrees", "confirm-shared", "dry-run"],
    usage: "uso: npx tsx scripts/branch-cleanup.ts [--push] [--skip-worktrees] [--confirm-shared] [--dry-run] [--help | -h]\nSó com --push apaga branches e worktrees.",
  });
  if (exit !== null || refuseDryRun(argv, "branch-cleanup", ["push"])) {
    process.exitCode = exit ?? 1;
    return;
  }
  const push = hasFlag(argv, "push");
  const skipWorktrees = hasFlag(argv, "skip-worktrees");
  const confirmShared = hasFlag(argv, "confirm-shared");
  const cwd = process.cwd();

  // Passo 0 — guard de sessão compartilhada (#7044, P0 do review da PR
  // #7044). Pula a varredura INTEIRA (nem prune, nem relatório) quando há
  // ≥1 sessão coordenadora ativa não-stale, salvo --confirm-shared — mesmo
  // desenho conservador de scripts/cleanup-merged-worktrees.ts (#5156 item
  // 9): este script remove o MESMO tipo de recurso no MESMO checkout
  // compartilhado.
  // #17864: registro do checkout principal; ilegível não é "ninguém".
  let registryRoot = resolveMainCheckoutRoot(cwd);
  let unreadable: string | null;
  try {
    registryRoot = requireSessionRegistryRoot(cwd);
    unreadable = skippedSessionFilesReason(registryRoot); // #17878
  } catch (e) {
    unreadable = (e as Error).message;
  }
  if (unreadable) {
    console.warn(`${LOG_PREFIX} ${unreadable}`);
    if (!confirmShared) {
      console.warn(
        `${LOG_PREFIX} pulando a varredura inteira (#17864), saindo com ${EXIT_REGISTRY_UNREADABLE}. ` +
          "--confirm-shared prossegue mesmo assim.",
      );
      process.exitCode = EXIT_REGISTRY_UNREADABLE;
      return;
    }
  }
  const activeSessions = listActiveSessionsSafe(registryRoot, LOG_PREFIX);
  if (shouldSkipForSharedSession(activeSessions, confirmShared)) {
    const live = activeSessions.filter((s) => isCoordinatorKind(s.kind) && !s.stale);
    const who = live.map((s) => `${s.kind}:${s.sessionId}`).join(", ");
    console.warn(
      `${LOG_PREFIX} ${live.length} sessão(ões) coordenadora(s) ativa(s) (não-stale) detectada(s) em ` +
        `data/sessions/ (${who}) — pulando a varredura inteira (#5156 item 9, portado pro #7044): um worktree ` +
        "ou branch ainda em uso por outra sessão poderia ser removido no meio do trabalho dela. Rode de novo com " +
        "--confirm-shared se já confirmou que é seguro prosseguir mesmo assim.",
    );
    return;
  }
  // Worktrees de QUALQUER sessão ativa (não só coordenadora) — proteção
  // aplicada mesmo com --confirm-shared, ver docstring do módulo (item 2).
  const registeredWorktreePaths = activeSessionWorktreePaths(activeSessions);

  // Passo 1 — best-effort de verdade (nunca decide segurança de nada).
  const pruneOut = gitBestEffort(["worktree", "prune", "-v"], cwd);
  console.log(`${LOG_PREFIX} git worktree prune: ${pruneOut || "(nada a podar)"}`);

  // Passo 2 — fetch antes de checar ancestralidade contra origin/master.
  // Fail-soft de propósito (ver docstring do módulo) — só warning, nunca aborta.
  const fetchResult = gitRequired(["fetch", "origin", "master", "--quiet"], cwd);
  if (!fetchResult.ok) {
    console.error(`${LOG_PREFIX} AVISO: git fetch origin master falhou (${fetchResult.error}) — ancestralidade vai usar o origin/master local, possivelmente desatualizado (só reduz sinal, nunca aumenta risco de apagar errado).`);
  }

  // Worktrees restantes (pós-prune) + branches checked-out em algum deles.
  // FAIL-CLOSED: erro real aqui aborta o script — "nada listado" != "nada existe".
  const worktreeListResult = gitRequired(["worktree", "list", "--porcelain"], cwd);
  if (!worktreeListResult.ok) {
    console.error(`${LOG_PREFIX} git worktree list falhou — abortando (fail-closed, sem essa listagem não dá pra saber o que está checked-out).`);
    process.exitCode = 1;
    return;
  }
  const worktrees = parseWorktreeListPorcelain(worktreeListResult.stdout);
  const checkedOutBranches = new Set(worktrees.map((w) => w.branch).filter((b): b is string => b !== null));

  // Passo 3 — branches locais candidatas. Inclui as checked-out em worktree
  // (precisam de decisão pra classificar o WORKTREE correspondente, passo
  // 5b abaixo) — só EXCLUI master/main. `git branch -D` numa branch
  // checked-out falharia de qualquer forma; o passo de apagar (só com
  // --push) filtra checkedOutBranches de novo antes de deletar.
  const allBranchesResult = gitRequired(["for-each-ref", "refs/heads", "--format=%(refname:short)"], cwd);
  if (!allBranchesResult.ok) {
    console.error(`${LOG_PREFIX} git for-each-ref falhou — abortando (fail-closed).`);
    process.exitCode = 1;
    return;
  }
  const allBranches = allBranchesResult.stdout
    .split("\n")
    .map((b) => b.trim())
    .filter(Boolean)
    .filter((b) => b !== "master" && b !== "main");

  console.log(
    `${LOG_PREFIX} branches locais candidatas (excl. master/main): ${allBranches.length} ` +
      `(${checkedOutBranches.size} checked-out em worktree)`,
  );

  // Passo 4 — 1 chamada gh pra todas.
  let prStatesByBranch: Map<string, BranchPrs>;
  try {
    prStatesByBranch = fetchAllPrStates(cwd);
  } catch (e) {
    console.error(`${LOG_PREFIX} gh pr list falhou: ${(e as Error).message} — abortando (fail-closed, sem gh não classifica nada)`);
    process.exitCode = 1;
    return;
  }

  // Passo 5 — classifica branches.
  const branchDecisions = new Map<string, CleanupDecision>();
  const classifiedShas = new Map<string, string | null>();
  for (const branch of allBranches) {
    const localSha = localBranchSha(branch, cwd);
    classifiedShas.set(branch, localSha);
    const decision = classifyBranchForCleanup({
      branch,
      prStates: prStatesByBranch.get(branch)?.states ?? [],
      mergedHeadOids: prStatesByBranch.get(branch)?.mergedHeadOids ?? [],
      localSha,
      isAncestorOfMaster: isAncestorOfMaster(branch, cwd),
    });
    branchDecisions.set(branch, decision);
  }

  // Relatório/delete de BRANCH só sobre as NÃO checked-out — as checked-out
  // são tratadas pelo caminho de worktree (removê-lo primeiro libera a
  // branch; se sobrar sem worktree, uma rodada seguinte deste script já
  // classifica normalmente).
  const deletableBranchEntries = [...branchDecisions.entries()].filter(([b]) => !checkedOutBranches.has(b));
  const safeDelete = deletableBranchEntries.filter(([, d]) => d.verdict === "safe-delete");
  const needsReview = deletableBranchEntries.filter(([, d]) => d.verdict === "needs-review");

  console.log(`${LOG_PREFIX} branches: ${safeDelete.length} safe-delete, ${needsReview.length} needs-review`);
  for (const [branch, d] of needsReview) {
    console.log(`${LOG_PREFIX}   needs-review: ${branch} — ${d.reason}`);
  }

  // Worktrees existentes (excl. o principal, que não tem como remover).
  const mainWorktreePath = worktrees[0]?.path;
  const worktreeDecisions: WorktreeDecisionRow[] = [];
  if (!skipWorktrees) {
    const cwdHolders = listCwdHolders(); // #17815: uma leitura de /proc e dos transcripts
    for (const wt of worktrees) {
      if (wt.path === mainWorktreePath) continue;
      if (wt.prunable) continue; // já coberto pelo passo 1, não deveria sobrar, mas defesa em profundidade
      const porcelainStatus = checkPorcelainStatus(wt.path, cwd);
      const branchDecision = wt.branch ? (branchDecisions.get(wt.branch) ?? null) : null;
      // #17815: diretório atual de processo ou sessão viva conta como registrado.
      const registeredBySession =
        registeredWorktreePaths.has(normalizeWorktreePath(wt.path)) || !!findCwdHolder(wt.path, cwdHolders);
      const decision = classifyWorktreeForCleanup({
        path: wt.path,
        branch: wt.branch,
        porcelainStatus,
        locked: wt.locked,
        branchDecision,
        registeredBySession,
      });
      worktreeDecisions.push({ path: wt.path, branch: wt.branch, ...decision });
    }
    const safeRemoveWt = worktreeDecisions.filter((w) => w.verdict === "safe-remove");
    const needsReviewWt = worktreeDecisions.filter((w) => w.verdict === "needs-review");
    console.log(`${LOG_PREFIX} worktrees: ${safeRemoveWt.length} safe-remove, ${needsReviewWt.length} needs-review`);
    for (const w of needsReviewWt) {
      console.log(`${LOG_PREFIX}   needs-review: ${w.path} (branch: ${w.branch ?? "detached"}) — ${w.reason}`);
    }
  }

  if (!push) {
    console.log(`${LOG_PREFIX} dry-run (default) — nada apagado. Rode com --push pra aplicar as safe-delete/safe-remove acima.`);
    return;
  }

  // Resultados de TODA remoção tentada (worktree + branch) — alimenta
  // hasRemovalFailure (#7044 item 3) pro exitCode no fim. "Nada a remover"
  // e "pulei por sessão ativa" (retorno antecipado acima) nunca empurram
  // nada aqui, então continuam saindo exitCode 0 sem caso especial.
  const removalResults: { ok: boolean }[] = [];

  // Worktrees primeiro (remover o worktree libera a branch pra --push do
  // passo seguinte, se ela também for safe-delete — ordem importa aqui).
  let removedWt = 0;
  if (!skipWorktrees) {
    for (const w of worktreeDecisions) {
      if (w.verdict !== "safe-remove") continue;
      // Re-checagem IMEDIATAMENTE antes da remoção — fecha a janela de
      // corrida entre a classificação (acima) e agora: outra sessão pode
      // ter sujado o worktree, OU passado a registrá-lo em session-registry.ts
      // (#7044 item 2), nesse meio-tempo (checkout compartilhado é padrão
      // conhecido deste repo). --force só é seguro com este recheck.
      if (registeredWorktreePaths.has(normalizeWorktreePath(w.path))) {
        console.error(
          `${LOG_PREFIX} pulando remoção de ${w.path}: passou a constar em session-registry.ts entre classificação e remoção — provável sessão nova concorrente, needs-review nesta rodada.`,
        );
        continue;
      }
      const recheckedStatus = checkPorcelainStatus(w.path, cwd);
      if (recheckedStatus !== "clean") {
        console.error(
          `${LOG_PREFIX} pulando remoção de ${w.path}: estava limpo na classificação mas não está mais agora (${recheckedStatus}) — provável escrita concorrente, needs-review nesta rodada.`,
        );
        continue;
      }
      // #17815: `data/` própria é ignorada pelo git; sem cópia íntegra, não remove.
      // Destino no checkout principal, mesmo com o script rodando de um worktree.
      const ownData = rescueOwnData(w.path, resolveMainCheckoutRoot(cwd));
      if (!ownData.ok) {
        console.error(
          `${LOG_PREFIX} pulando remoção de ${w.path}: não deu para copiar ${citeOwnDataFiles(ownData.files)} (${ownData.error}).`,
        );
        continue;
      }
      if (ownData.files.length > 0) {
        console.log(`${LOG_PREFIX} ${w.path}: ${citeOwnDataFiles(ownData.files)}; cópia em ${ownData.rescueDir ?? "(nada fora do repo)"}.`);
      }
      const removeResult = execFileSyncCaptured(["worktree", "remove", "--force", w.path], cwd);
      // Limpeza pós-git em resolveWorktreeRemoval, helper único com
      // cleanup-merged-worktrees.ts e merge-train-live.ts: casca de junction
      // depois de git ok (#8209); remoção parcial (git falhou depois de apagar
      // o .git, #14335) só é limpa com um snapshot novo e estrito de
      // processos, sem processo vivo no caminho, e depois do resgate. Git
      // falho com o .git presente não é tocado.
      const finalResult = resolveWorktreeRemoval(removeResult, w.path, {
        getLiveProcesses: () => listProcessesStrict(),
        rescue: makeOrphanRescuer(resolveMainCheckoutRoot(cwd)), // #17864
      });
      removalResults.push(finalResult);
      if (finalResult.ok) {
        removedWt++;
        console.log(
          `${LOG_PREFIX} worktree removido: ${w.path}` +
            (finalResult.outcome === "partial-cleaned"
              ? ` (remoção parcial limpa, #14335; ${describeRescue(finalResult.rescueDir, finalResult.rescued)})`
              : ""),
        );
      } else {
        console.error(`${LOG_PREFIX} falha ao remover worktree ${w.path}: ${finalResult.error}`);
      }
    }
  }

  let removedBranches = 0;
  for (const [branch, d] of deletableBranchEntries) {
    if (d.verdict !== "safe-delete") continue;
    // #16431: commit novo entre a classificação e aqui → não apaga.
    if (localBranchSha(branch, cwd) !== classifiedShas.get(branch)) {
      console.error(`${LOG_PREFIX} pulando ${branch}: mudou desde a classificação.`);
      continue;
    }
    const deleteResult = execFileSyncCaptured(["branch", "-D", branch], cwd);
    removalResults.push(deleteResult);
    if (deleteResult.ok) {
      removedBranches++;
    } else {
      console.error(`${LOG_PREFIX} falha ao apagar branch ${branch}: ${deleteResult.error}`);
    }
  }

  // #7044 item 3 — falha REAL de remoção agora propaga pro exitCode (antes
  // só ia pro console.error, e a unit systemd sempre saía 0). "Nada a
  // remover" e "pulei por sessão ativa" nunca chegam aqui com resultado
  // algum, então continuam saindo 0 — só remoção que de fato falhou marca
  // a execução.
  if (hasRemovalFailure(removalResults)) {
    process.exitCode = 1;
  }

  console.log(`${LOG_PREFIX} --push aplicado: ${removedBranches} branch(es) apagada(s), ${removedWt} worktree(s) removido(s).`);
}

/** `execFileSync` com `stdio: "ignore"` descarta o stderr real do git — o
 * catch acabava logando só "Command failed: ..." sem o motivo (review da
 * PR #6852, P3). Captura stderr via pipe pra diagnóstico útil, mantendo o
 * mesmo contrato de nunca lançar pro chamador. */
function execFileSyncCaptured(args: string[], cwd: string): { ok: true } | { ok: false; error: string } {
  try {
    execFileSync("git", args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
    return { ok: true };
  } catch (e) {
    const stderr = (e as { stderr?: Buffer }).stderr?.toString().trim();
    return { ok: false, error: stderr || (e as Error).message };
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exitCode = 1;
  });
}
