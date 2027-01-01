/**
 * scripts/cleanup-merged-worktrees.ts (#4335, follow-up do #4326)
 *
 * `.claude/worktrees/` acumula worktrees órfãos ao longo do tempo — sessões
 * overnight/develop que usam `isolation: "worktree"` (praticamente todas) e,
 * por algum motivo (crash, mini-rodada que não chegou no passo de cleanup do
 * SKILL.md, sessão interrompida), não removeram o worktree após o merge do
 * PR. O #4326 (fechado 260729c) encontrou 47 acumulados, removeu 31 manualmente
 * — só os com PR mergeada CONFIRMADA via `gh pr list --head {branch} --state
 * merged` (achado do #4326: `git worktree prune`/`git branch --merged` não
 * servem aqui — os merges do repo são sempre squash [#636], então o commit da
 * branch nunca aparece como ancestral de master via `git branch --merged`, e
 * `prunable` do `git worktree list` só marca um worktree cujo DIRETÓRIO já
 * sumiu do disco, nunca um que ainda existe mas cuja branch já foi mergeada).
 *
 * Este script automatiza a mesma checagem: lista os worktrees sob
 * `.claude/worktrees/`, resolve a branch de cada um, confere via `gh pr list
 * --head {branch} --state merged` se existe PR mergeada pra essa branch, e
 * remove (`git worktree remove --force`) os confirmados.
 *
 * **#7750 review — worktree EXTERNO não tinha como ser protegido como "em
 * uso".** `selectInUseWorktreeNames`/`extractWorktreeNamesFromPaths` extraem
 * o nome do worktree via regex ancorado em `.claude/worktrees/{nome}` — com
 * a fatia 1 (#7650) trazendo worktrees externos pro conjunto de candidatos,
 * um worktree fora dessa árvore **estruturalmente nunca** podia aparecer em
 * `inUseNames`, porque nenhum `touched_paths`/`dirty_paths` casa esse regex
 * pra um path externo. Caso real medido: `C:/Users/vjpix/Projects/wt-model-bench`
 * (branch `chore/model-bench-harness`, PR já mergeada, árvore limpa) — o
 * guard de sujeira (#7304) não protege porque a árvore está limpa, e "branch
 * mergeada" não tem piso de dias, diferente de órfão/abandonado. Uma sessão
 * usando esse worktree pra follow-up pós-merge o perderia sob os pés dela.
 * Correção: `selectInUseWorktreeNames` agora TAMBÉM devolve o conjunto de
 * BRANCHES declaradas por sessão ativa não-stale (`SessionRecord.branch`), e
 * `filterOutInUseWorktrees` exclui um worktree cujo nome OU cuja branch
 * batam — cobre o caso externo sem depender do formato do path, sem tirar a
 * proteção por nome já existente.
 *
 * **Extensão #5418 — worktrees órfãos além do caso "branch mergeada".** A
 * varredura acima cobre só worktrees com branch nomeada E PR já mergeada
 * confirmada via `gh`. Dois casos ficam de fora, achados numa auditoria de
 * disco (2,3 GB acumulados na máquina Neo, #5418):
 *
 * 1. **Detached HEAD** — worktree sem branch associada (`branch: null` no
 *    porcelain) nunca tem uma branch pra consultar no GitHub, então nunca
 *    entra em `selectMergedForRemoval`.
 * 2. **Branch local já deletada** — worktree cujo registro em
 *    `.git/worktrees/` ainda aponta pra um nome de branch, mas o ref local
 *    (`refs/heads/{branch}`) já não existe (ex: branch deletada manualmente,
 *    ou apagada remotamente e o `git fetch --prune` local levou o ref junto).
 *    `gh pr list --head {branch}` não confirma "mergeada" nesse caso (a
 *    branch já não existe pra ninguém dar merge) — fica preso pra sempre.
 *
 * `selectOrphanedForStaleRemoval` cobre os dois: um worktree é "órfão" quando
 * `branch === null` OU o ref local não existe mais (`branchExistsLocally`
 * retorna false), e só entra na remoção se além disso estiver **stale** —
 * mtime do diretório do worktree mais velho que `ORPHAN_STALE_THRESHOLD_MS`
 * (7 dias, mesmo piso usado em outros guards de staleness do repo). O motivo
 * de não remover um órfão imediatamente (sem o gate de idade) é dar folga a
 * um worktree que acabou de ser criado em detached HEAD por algum fluxo
 * legítimo (ex: `EnterWorktree` isolado) antes de checkout de branch — 7 dias
 * é folga generosa pra qualquer rodada overnight/develop real (que tipicamente
 * fecha no mesmo dia, por política "1 PR aberto por vez").
 *
 * **Decisão deliberada de escopo (documentada no PR #5418, não repetir a
 * pergunta em rodada futura): staleness-based removal NUNCA se aplica a um
 * worktree com branch local ainda existente e sem PR mergeada confirmada** —
 * só ao caso órfão (detached ou branch já deletada) acima. Um worktree com
 * branch viva mas PR ainda aberto pode ser trabalho genuinamente bloqueado
 * (categoria "bloqueada" do overnight/develop) esperando desbloqueio externo
 * por mais de 7 dias — apagar o worktree nesse caso destruiria progresso não
 * commitado ainda ou dificultaria retomar a branch. Isso mantém o convite do
 * item 3 óbvio da issue ("NÃO remover worktree de sessão viva") estendido
 * também a "não remover trabalho não confirmado como morto".
 *
 * Invocado no fim de `/diaria-overnight` e `/diaria-develop` (Fase 2, ver
 * SKILL.md de cada skill) — **FAIL-SOFT por design**: qualquer erro (gh
 * indisponível, permissão negada num diretório, rate limit) NUNCA deve
 * travar o encerramento da sessão. Cada worktree é tratado independentemente
 * — falha num não impede a checagem/remoção dos demais.
 *
 * **Guard de sessão compartilhada (#5156 item 9, redesenhado no #7045).**
 * `.claude/worktrees/` pode ter worktrees vivos de OUTRA sessão
 * `/diaria-overnight`/`/diaria-develop`/`/diaria-continuo` (ou interativa
 * comum) rodando em paralelo (mesma máquina) — um `git worktree remove
 * --force` disparado no meio dessa outra sessão remove um diretório que ela
 * ainda está usando. Antes de varrer, o script consulta
 * `scripts/lib/session-registry.ts` (`listActiveSessions`) e exclui, POR
 * WORKTREE (não a varredura inteira), qualquer worktree cujo nome aparece em
 * `touched_paths`/`dirty_paths` de alguma sessão ATIVA e não-stale — os
 * demais (mergeados, órfãos-stale) seguem avaliados normalmente. **Antes do
 * #7045 o skip era da varredura INTEIRA sempre que existia ≥1 coordenadora
 * ativa** — com o contínuo rodando quase 24/7, isso tornava o script um
 * no-op quase incondicional (achado ao vivo: 51 worktrees acumulados, 28
 * com PR já mergeada, nunca limpos). Ver `selectInUseWorktreeNames`/
 * `filterOutInUseWorktrees` pra lógica pura. O skip da varredura INTEIRA
 * continua existindo só como fallback pro caso do registro de sessões estar
 * ILEGÍVEL (`shouldSkipEntireScanForUnreadableRegistry`) — sem saber quais
 * sessões estão ativas, ser conservador com tudo é o lado certo do
 * fail-soft. `--confirm-shared` prossegue mesmo nesse caso (uso em contexto
 * onde o chamador já confirmou que é seguro). Registro de sessão é **opt-in**
 * (rollout novo, #5156) — nenhuma sessão registrada (diretório vazio) =
 * `inUseNames` vazio, nenhum worktree excluído por uso, comportamento
 * idêntico ao pré-#5156 pra esse guard específico.
 *
 * **#7044 — a implementação do guard (`shouldSkipForSharedSession` +
 * `listActiveSessionsSafe`) migrou pra `scripts/lib/shared-session-guard.ts`**,
 * generalizada pra ser reusada também por `scripts/branch-cleanup.ts` (que
 * remove o MESMO tipo de recurso no MESMO checkout compartilhado e não
 * consultava `session-registry.ts` — P0 do review da PR #7044). Este arquivo
 * mantém `shouldSkipForSharedSession` re-exportado com o mesmo nome/contrato
 * pra não quebrar `test/session-beacon-blast-radius.test.ts` e
 * `test/cleanup-merged-worktrees.test.ts`.
 *
 * **Extensão #7650 fatia 1 — varredura deixa de ser ancorada em
 * `.claude/worktrees/`.** Até aqui `main()` só considerava worktrees sob
 * `.claude/worktrees/` (via `filterUnderWorktreesDir`) — qualquer worktree
 * criado em outro lugar (`git worktree add` manual fora dessa árvore, ex:
 * `C:/Users/vjpix/Projects/wt-develop-7406c`) era invisível pra este script,
 * mesmo com PR já mergeada há semanas. Achado ao vivo: 41 worktrees
 * acumulados na máquina Neo, alguns fora de `.claude/worktrees/`. `main()`
 * agora varre a saída INTEIRA de `git worktree list --porcelain` — só o
 * worktree PRINCIPAL do repo fica de fora (`excludeMainWorktree`, mesma
 * técnica de `scripts/branch-cleanup.ts`: o principal é sempre o 1º da
 * listagem, comportamento documentado do git, independente de onde o
 * script foi invocado). Critério de remoção não mudou — só o conjunto de
 * ENTRADA que passa por ele. `filterUnderWorktreesDir` continua exportada
 * (não quebrar `test/cleanup-merged-worktrees.test.ts`), só não é mais
 * usada por `main()`. **Limitação por nome fechada pelo #7750 (ver docblock
 * logo acima) via matching por BRANCH** — `selectInUseWorktreeNames` só
 * enxergava `touched_paths`/`dirty_paths` sob `.claude/worktrees/` (é onde o
 * beacon do harness escreve), então um worktree externo em uso não ganhava
 * proteção nenhuma por nome; agora casa também pela branch que a sessão
 * ativa declara, independente de onde o worktree mora no disco.
 *
 * **Extensão #7650 fatia 2 — `selectAbandonedForRemoval`, terceiro
 * seletor.** `selectOrphanedForStaleRemoval` (acima) nunca remove um
 * worktree com branch local ainda viva — decisão deliberada do #5418,
 * porque branch viva sem PR mergeada pode ser trabalho genuinamente
 * bloqueado. Isso deixa de fora o caso predominante medido: trabalho
 * ABANDONADO — a issue referenciada no NOME da branch (convenção
 * `fix-NNNN[-slug]`/`fix/NNNN[-slug]`, com ou sem prefixo de trilha
 * `overnight/`/`develop/`/`continuo/`) já fechou por outro caminho e o
 * worktree ficou pra trás. `selectAbandonedForRemoval` cobre isso:
 * `extractIssueNumbersFromWorktreeBranch` extrai TODAS as issues (#7750); se a issue está
 * FECHADA (`getIssueClosedAtMs`, via `gh issue view --json state,closedAt`)
 * há mais que `ABANDONED_ISSUE_CLOSED_STALE_THRESHOLD_MS` E a branch não
 * tem PR ABERTA (`hasOpenPr`, via `gh pr list --state open`), o worktree
 * entra na remoção. Piso de 14 dias (2× `ORPHAN_STALE_THRESHOLD_MS`, não o
 * mesmo valor) — decisão deliberada, não a sugestão mínima da issue:
 * diferente do caso "órfão" (que não tem branch viva, logo não tem
 * trabalho local não-sincronizado a perder além do que já está em algum
 * commit alcançável), aqui a branch pode carregar commits que nunca
 * chegaram a nenhum PR — folga extra reduz a chance de apagar durante a
 * janela comum de reabertura/reversão logo após o fechamento. O guard de
 * sujeira (#7304, `filterOutDirtyWorktrees`) continua como último filtro,
 * aplicado depois dos três seletores — nunca remove com working tree suja,
 * mesmo aqui.
 *
 * **Extensão #11446 — `selectPushedCleanForRemoval`, quarto seletor.**
 * Worktree com HEAD inteiro em alguma ref remota, árvore limpa e parado há
 * 3h ou mais sai também, mesmo sem PR mergeada (rodada 261027e: disco do
 * `300` em 100% com 150 worktrees, 108 deles nessa situação). Branch com PR
 * aberta fica de fora, a não ser com `--reclaim-open-pr`, que só o guard de
 * disco (`scripts/check-disk-space-guard.ts`) passa quando falta espaço.
 * No modo normal (sem `--reclaim-open-pr`) o seletor só pega branch de rodada
 * autônoma, `worktree-agent-*` ou `overnight/*` (#11458): worktree parado do
 * editor, de qualquer outra branch, nunca sai por ele fora do guard de disco.
 *
 * **#13283 — merge pela branch remota que contém o HEAD.** Worktree do
 * `dev-fixer` com branch local de outro nome (enviada por refspec) nunca
 * casava no `gh pr list --head`; `selectMergedViaRemoteForRemoval` confere o
 * merge também pelas branches de `origin` que contêm o HEAD.
 *
 * Uso:
 *   npx tsx scripts/cleanup-merged-worktrees.ts [--dry-run] [--root <repoRoot>]
 *       [--confirm-shared] [--session-id <id>] [--reclaim-open-pr]
 *       [--report <data/overnight/AAMMDD/report.md>]
 *
 * `--report` (#15651) grava a tabela da triagem dos preservados (a mesma que
 * sai no stdout ao final) no `report.md` da rodada, numa seção
 * `## Worktrees preservados` entre marcadores: rodar de novo substitui o bloco,
 * nunca duplica. Fail-soft: relatório ausente (não é criado), erro de escrita
 * ou triagem que falhou viram aviso (a falha da triagem vira a linha de aviso
 * da seção); o exit do cleanup não muda. Grava também com `--dry-run`, que só
 * evita remover worktrees.
 *
 * `--session-id` (#7304) é injetado por `.claude/hooks/inject-session-id.mjs`
 * e faz a sessão chamadora não se contar como "outra sessão ativa" ao decidir
 * quais worktrees estão em uso — sem ele, cada rodada preserva os próprios
 * worktrees e só limpa os da rodada anterior.
 *
 * Lógica pura (testável sem git/gh reais):
 *   - parseWorktreePorcelain(output) — parseia `git worktree list --porcelain`.
 *   - excludeMainWorktree(all) — tira só o worktree PRINCIPAL do repo (#7650
 *     fatia 1); tudo mais (dentro ou fora de `.claude/worktrees/`) segue candidato.
 *   - filterUnderWorktreesDir(entries, worktreesDir) — legado, ainda exportada;
 *     `main()` não usa mais (ver fatia 1 acima).
 *   - selectMergedForRemoval(entries, isMerged) — dado um checker injetável
 *     `(branch) => boolean`, retorna só os confirmados como mergeados.
 *   - selectAbandonedForRemoval(entries, alreadySelected, getIssueClosedAtMs,
 *     hasOpenPr, nowMs, thresholdMs) — #7650 fatia 2, ver docblock acima.
 *   - filterOutDirtyWorktrees(entries, isDirty) — #7304: tira os que têm
 *     trabalho não-commitado. "Branch mergeada" não implica "worktree
 *     descartável", e a remoção é `--force`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gitEnv } from "./lib/git-env.ts";
import { parseArgsWithTrueDefault as parseArgs, applyCliAction, isMainModule, type CliSpec, type ParsedArgs } from "./lib/cli-args.ts";
import { listActiveSessions, type SessionRecord } from "./lib/session-registry.ts";
import {
  removeWorktreeDirSafely,
  findWorktreeHusks,
  findPartialRemovalOrphans,
  resolveWorktreeRemoval,
  findLiveProcessesInPath,
  cleanupPartialRemovalLeftover,
  type GitRemovalResult,
} from "./lib/worktree-remove.ts"; // #8209, #8661, #14335
import { checkTrainClosedUnit } from "./lib/merge-train-branch-delete.ts"; // #15809
import { citeOwnDataFiles, describeRescue, listOwnDataFiles, makeOrphanRescuer, rescueOwnData, type OrphanRescueFn } from "./lib/orphan-rescue.ts"; // #14335, #17815
import { resolveAgainstMainCheckout, resolveMainCheckoutRoot } from "./lib/main-checkout-root.ts"; // #17864
import { requireSessionRegistryRoot, skippedSessionFilesReason } from "./lib/shared-session-guard.ts"; // #17864
import {
  annotateLiveSessions,
  describeCwdHolder,
  findCwdHolder,
  listCwdHolders,
  type CwdHolder,
} from "./lib/worktree-cwd-guard.ts"; // #17815
import { listProcessesForWorktreeGuard, listProcessesStrict, type ProcessInfo } from "./lib/list-processes.ts"; // #8661, #14335
// #7044 + #7048: a extração pro módulo compartilhado vale pro guard PURO
// (`shouldSkipForSharedSession`, re-exportado abaixo e reusado por
// `scripts/branch-cleanup.ts`), mas NÃO pro `listActiveSessionsSafe` — o #7048
// passou a precisar distinguir "registro ILEGÍVEL" de "nenhuma sessão ativa"
// (`ActiveSessionsProbe` abaixo), distinção que a versão compartilhada não
// expressa (ela devolve `[]` nos dois casos). `branch-cleanup.ts` continua
// usando a compartilhada; este arquivo tem a própria, mais rica.
//
// `isCoordinatorKind` saiu dos imports junto: era usado só pela implementação
// LOCAL de `shouldSkipForSharedSession`, que o #7044 substituiu pelo
// re-export.

export interface WorktreeEntry {
  /** Path absoluto do worktree (normalizado com `/`). */
  path: string;
  /** Nome da branch (sem `refs/heads/`), ou `null` se detached/bare. */
  branch: string | null;
  /**
   * `true` se `git worktree list --porcelain` emitiu uma linha `locked` pra
   * este worktree (#7048, review do PR #7048). `git worktree lock` — usado
   * pelo harness pra pinar um worktree a um agent ativo, ex: `locked claude
   * agent {nome} (pid {pid})` — é o sinal MAIS DIRETO de "em uso" que existe:
   * não depende do registro em `data/sessions/` ter sido escrito ainda (um
   * agent recém-despachado que ainda não gravou `touched_paths` teria o
   * worktree elegível a remoção pelo critério de `selectInUseWorktreeNames`
   * sozinho). Um worktree `locked` NUNCA é removido, independente de
   * `touched_paths`/`dirty_paths` — ver `filterOutLockedWorktrees`.
   */
  locked: boolean;
  /**
   * #16107 — razão da trava (`locked <razão>`), só quando `locked` e com razão.
   * Opcional para não mexer em quem monta `WorktreeEntry` à mão.
   */
  lockReason?: string;
}

/**
 * Parseia a saída de `git worktree list --porcelain`. Blocos separados por
 * linha em branco; cada bloco tem `worktree <path>`, opcionalmente `HEAD
 * <sha>`, um de `branch refs/heads/<nome>` / `detached` / `bare`, e
 * opcionalmente `locked` (sem razão) ou `locked <razão>` (#7048 — ex: `locked
 * claude agent {nome} (pid {pid})`, emitida pelo harness pra worktree pinado
 * a um agent ativo).
 */
export function parseWorktreePorcelain(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let currentPath: string | null = null;
  let currentBranch: string | null = null;
  let currentLocked = false;
  let currentLockReason: string | undefined;

  const flush = () => {
    if (currentPath !== null) {
      entries.push({
        path: currentPath,
        branch: currentBranch,
        locked: currentLocked,
        ...(currentLockReason !== undefined ? { lockReason: currentLockReason } : {}),
      });
    }
    currentPath = null;
    currentBranch = null;
    currentLocked = false;
    currentLockReason = undefined;
  };

  for (const rawLine of output.split("\n")) {
    const line = rawLine.trimEnd();
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      // Uma nova entrada "worktree" antes de uma linha em branco (não deveria
      // acontecer no formato real, mas defensivo): fecha a anterior primeiro.
      if (currentPath !== null) flush();
      currentPath = line.slice("worktree ".length).trim().replace(/\\/g, "/");
    } else if (line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      currentBranch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    } else if (line === "locked" || line.startsWith("locked ")) {
      currentLocked = true;
      const reason = line.slice("locked".length).trim();
      if (reason !== "") currentLockReason = reason;
    }
    // "HEAD <sha>", "detached", "bare", "prunable[...]" — ignorados (branch
    // fica null se nunca setado).
  }
  flush();

  return entries;
}

/** Mantém só os worktrees cujo path está sob `worktreesDir` (nunca o worktree principal do repo). */
export function filterUnderWorktreesDir(entries: WorktreeEntry[], worktreesDir: string): WorktreeEntry[] {
  const normalizedDir = worktreesDir.replace(/\\/g, "/").replace(/\/+$/, "");
  return entries.filter((e) => e.path.startsWith(normalizedDir + "/"));
}

/**
 * Remove o worktree PRINCIPAL do repo da lista de candidatos (#7650 fatia 1).
 * `git worktree list --porcelain` sempre lista o worktree principal
 * PRIMEIRO — comportamento documentado do git, estável independente de onde
 * o comando foi invocado (mesma técnica usada por `scripts/branch-cleanup.ts`,
 * `worktrees[0]?.path`). Substitui `filterUnderWorktreesDir` como filtro de
 * entrada em `main()`: antes "nunca o principal" vinha de graça (o principal
 * nunca fica sob `.claude/worktrees/`), agora que a varredura cobre TODOS os
 * worktrees do repo esse cuidado precisa ser um filtro explícito.
 *
 * Lista vazia (ex: `git worktree list` falhou e `listWorktreesSafe` já
 * devolveu `[]`) retorna `[]` sem lançar.
 */
export function excludeMainWorktree(all: WorktreeEntry[]): WorktreeEntry[] {
  if (all.length === 0) return [];
  const mainPath = all[0].path;
  return all.slice(1).filter((e) => e.path !== mainPath);
}

/**
 * Seleciona, dentre os worktrees candidatos, os que devem ser removidos —
 * branch não-nula E `isMerged(branch)` retorna true. `isMerged` é injetável
 * pra testar a lógica de seleção sem chamar `gh` de verdade.
 */
export function selectMergedForRemoval(
  entries: WorktreeEntry[],
  isMerged: (branch: string) => boolean,
): WorktreeEntry[] {
  return entries.filter((e) => e.branch !== null && isMerged(e.branch));
}

/**
 * #8792 — remove de `mergedRemoval` os worktrees cuja branch tem PR ABERTA
 * (`hasOpenPr`, injetável), mesmo quando também tem PR mergeada.
 *
 * O defeito: `selectMergedForRemoval` confirma "branch mergeada" via
 * `gh pr list --head {branch} --state merged` não-vazio, e isso é verdade
 * mesmo quando a branch depois ganhou UMA NOVA PR aberta que reusa o nome —
 * ex: branch `continuo/fix-8681-instagram-preview` teve a PR #8774 mergeada
 * e depois a PR #8781 aberta nela mesma. O worktree de trabalho de uma PR
 * viva sumia.
 *
 * `gh pr list --head {branch}` consulta por HEAD de branch, e o GitHub
 * retorna as PRs que já usaram aquele HEAD — merged e open juntas, sem
 * distinção de "a branch foi reaberta". A única forma de saber que há
 * trabalho ativo é perguntar explicitamente pelo estado open.
 *
 * Fail-soft na direção segura, mesma que `checkBranchHasOpenPrViaGh`: um
 * `hasOpenPr` indeterminado (gh ausente, timeout) conta como "tem PR aberta"
 * — nunca remove sem confirmar que não há. `hasOpenPr` é injetável pra
 * testar a lógica pura sem chamar `gh`.
 */
export function filterOutWorktreesWithOpenPr(
  entries: WorktreeEntry[],
  hasOpenPr: (branch: string) => boolean,
): { kept: WorktreeEntry[]; skipped: WorktreeEntry[] } {
  const kept: WorktreeEntry[] = [];
  const skipped: WorktreeEntry[] = [];
  for (const e of entries) {
    if (e.branch !== null && hasOpenPr(e.branch)) skipped.push(e);
    else kept.push(e);
  }
  return { kept, skipped };
}

/** 7 dias — piso de staleness pra worktree órfão (detached ou branch local já deletada). */
export const ORPHAN_STALE_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Seleciona, dentre os worktrees candidatos que NÃO já foram selecionados por
 * `selectMergedForRemoval`, os que são "órfãos e velhos" (#5418):
 *   - órfão = `branch === null` (detached HEAD) OU `branchExistsLocally(branch)`
 *     retorna false (branch local já foi deletada, mas o worktree ainda
 *     referencia o nome antigo);
 *   - velho = `getMtimeMs(path)` mais antigo que `nowMs - thresholdMs`.
 *
 * `getMtimeMs` retornando `null` (stat falhou — diretório sumiu, permissão
 * negada) nunca conta como stale — fail-soft, mesmo princípio de
 * `checkBranchMergedViaGh` (nunca assume o pior caso na ausência de dado).
 * Worktrees com branch local ainda viva (mesmo sem PR mergeada confirmada)
 * NUNCA entram aqui — ver docblock do topo do arquivo, "Decisão deliberada
 * de escopo".
 */
export function selectOrphanedForStaleRemoval(
  entries: WorktreeEntry[],
  alreadySelected: WorktreeEntry[],
  branchExistsLocally: (branch: string) => boolean,
  getMtimeMs: (path: string) => number | null,
  nowMs: number,
  thresholdMs: number = ORPHAN_STALE_THRESHOLD_MS,
): WorktreeEntry[] {
  const alreadyPaths = new Set(alreadySelected.map((e) => e.path));
  return entries.filter((e) => {
    if (alreadyPaths.has(e.path)) return false;
    const isOrphaned = e.branch === null || !branchExistsLocally(e.branch);
    if (!isOrphaned) return false;
    const mtimeMs = getMtimeMs(e.path);
    if (mtimeMs === null) return false;
    return nowMs - mtimeMs > thresholdMs;
  });
}

/**
 * Extrai TODOS os números de issue do NOME de uma branch de worktree (#7650
 * fatia 2, pluralizado no review do #7750), convenção `fix-NNNN[-slug]` /
 * `fix/NNNN[-slug]` — com ou sem prefixo de trilha (`overnight/`,
 * `develop/`, `continuo/fix-NNNN-slug`). Retorna `[]` quando a branch não
 * segue essa convenção (não é erro, só "não aplicável" — mesmo espírito de
 * `extractIssueNumberFromBranch` em `scripts/lib/branch-issue-consistency.ts`,
 * que este módulo NÃO reusa porque aquele é ancorado ao prefixo de trilha no
 * INÍCIO da branch — branch legada sem prefixo, ex: `fix-4306-review-pass3`
 * (achada ao vivo no inventário de worktrees do #7650), também precisa ser
 * detectável aqui).
 *
 * **Plural — #7750, review da PR #7750.** Este repo tem branches reais com
 * VÁRIAS issues no nome, ex: `develop/fix-4121-4160-4161-4054` e
 * `develop/fix-4059-4040-4041-mensal-utm` (confirmado via `git branch
 * --list --all` no achado que motivou a mudança). A versão anterior usava
 * `exec` sem `/g` e extraía só o PRIMEIRO número — se essa 1ª issue
 * estivesse fechada há mais que o piso mas as demais seguissem abertas,
 * `selectAbandonedForRemoval` classificava a branch inteira como
 * "abandonada", destruindo trabalho pendente. `matchAll` com o `g` flag
 * substitui o `exec` único; `selectAbandonedForRemoval` agora exige que
 * TODAS as issues extraídas estejam fechadas há mais que o piso antes de
 * considerar o worktree elegível.
 *
 * Lookbehind negativo (`(?<![a-zA-Z])`) evita falso-positivo em substring
 * tipo `prefix-1234` — o `fix` dentro de `prefix` é precedido por uma
 * letra (`e`), nunca por início-de-string ou separador (`-`/`/`), então
 * não casa. Também rejeita corretamente `fixer-5611-local` (achada no
 * mesmo inventário: `fix` seguido de `er`, não de dígito/separador). Um só
 * `fix[-/]?` no início da sequência de números — `fix-4121-4160-4161-4054`
 * casa os 4 números seguidos porque cada um vira um match próprio via
 * `matchAll` sobre o padrão original repetido por número (ver regex
 * abaixo: cada dígito-run após `fix` OU após um separador `-`/`/` seguido
 * de dígitos é capturado).
 */
export function extractIssueNumbersFromWorktreeBranch(branch: string): number[] {
  const numbers: number[] = [];
  const re = /(?<![a-zA-Z])fix[-/]?(\d+(?:[-/]\d+)*)/i.exec(branch);
  if (!re) return numbers;
  for (const part of re[1].split(/[-/]/)) {
    const n = Number(part);
    if (Number.isInteger(n) && !Number.isNaN(n)) numbers.push(n);
  }
  return numbers;
}

/** @deprecated Alias legado — use `extractIssueNumbersFromWorktreeBranch` (#7750, plural). Devolve só a
 * primeira issue extraída, ou `null` se nenhuma. Mantido só pra não quebrar chamador externo eventual;
 * `selectAbandonedForRemoval` não usa mais este alias. */
export function extractIssueNumberFromWorktreeBranch(branch: string): number | null {
  const all = extractIssueNumbersFromWorktreeBranch(branch);
  return all.length > 0 ? all[0] : null;
}

/** 14 dias — piso de staleness pra worktree "abandonado" (#7650 fatia 2):
 * branch local viva referenciando uma issue já FECHADA. Deliberadamente o
 * DOBRO de `ORPHAN_STALE_THRESHOLD_MS` (não o mesmo valor) — ver docblock
 * do topo do arquivo, "Extensão #7650 fatia 2", para o porquê da folga
 * extra (branch aqui pode carregar commits nunca integrados a nenhum PR,
 * ao contrário do caso órfão). Casos reais medidos ficam em 3-6 semanas de
 * issue fechada, bem acima deste piso. */
export const ABANDONED_ISSUE_CLOSED_STALE_THRESHOLD_MS = 2 * ORPHAN_STALE_THRESHOLD_MS;

/**
 * Seleciona, dentre os worktrees candidatos que NÃO já foram selecionados
 * por `selectMergedForRemoval`/`selectOrphanedForStaleRemoval`, os
 * "abandonados" (#7650 fatia 2): branch local viva referenciando uma issue
 * no nome (`extractIssueNumbersFromWorktreeBranch`, plural — #7750), TODAS já FECHADAS
 * há mais que `thresholdMs` (`getIssueClosedAtMs`, injetável — `null` =
 * issue não fechada OU dado indisponível, fail-soft, nunca seleciona), E
 * sem PR ABERTA pela branch (`hasOpenPr`, injetável — `true` também no caso
 * indeterminado, mesma direção fail-soft: nunca remove sem confirmar que
 * não há PR aberta).
 *
 * Diferente de `selectOrphanedForStaleRemoval`: aquele nunca toca branch
 * local viva (decisão deliberada do #5418, documentada no docblock do
 * topo). Este seletor é o complemento — cobre exatamente o caso de branch
 * viva que aquele exclui de propósito, mas só quando o sinal externo
 * (issue fechada há muito tempo, sem PR aberta) descarta a leitura
 * "trabalho bloqueado esperando desbloqueio".
 *
 * **Multi-issue — #7750, review da PR #7750.** Uma branch pode referenciar
 * VÁRIAS issues no nome (`extractIssueNumbersFromWorktreeBranch`, ex:
 * `develop/fix-4121-4160-4161-4054`). Antes deste fix só a PRIMEIRA issue
 * era considerada — se ela fechou há muito tempo mas as demais seguiam
 * abertas, o worktree era classificado como abandonado mesmo representando
 * trabalho pendente. Agora o worktree só é "abandonado" se **TODAS** as
 * issues extraídas estiverem fechadas há mais que `thresholdMs` — qualquer
 * issue ainda aberta, ou com `getIssueClosedAtMs` indeterminado (fail-soft),
 * preserva o worktree inteiro.
 */
export function selectAbandonedForRemoval(
  entries: WorktreeEntry[],
  alreadySelected: WorktreeEntry[],
  getIssueClosedAtMs: (issueNumber: number) => number | null,
  hasOpenPr: (branch: string) => boolean,
  nowMs: number,
  thresholdMs: number = ABANDONED_ISSUE_CLOSED_STALE_THRESHOLD_MS,
): WorktreeEntry[] {
  const alreadyPaths = new Set(alreadySelected.map((e) => e.path));
  const result: WorktreeEntry[] = [];
  for (const e of entries) {
    if (alreadyPaths.has(e.path)) continue;
    if (e.branch === null) continue; // sem branch = caso órfão, outro seletor
    const issueNumbers = extractIssueNumbersFromWorktreeBranch(e.branch);
    if (issueNumbers.length === 0) continue;
    if (hasOpenPr(e.branch)) continue;
    const allClosedPastThreshold = issueNumbers.every((issueNumber) => {
      const closedAtMs = getIssueClosedAtMs(issueNumber);
      return closedAtMs !== null && nowMs - closedAtMs > thresholdMs;
    });
    if (allClosedPastThreshold) result.push(e);
  }
  return result;
}

/**
 * #11458 — branch de worktree criado por rodada autônoma: `worktree-agent-*`
 * (isolação `worktree` do Agent tool, inclusive o worktree parado em
 * `origin/master` sem PR), `overnight/*`, `continuo/*` (`continuo/fix-*` e
 * `continuo/rescue-*`, loop do Hermes no `300`) ou `merge-train/*` (trem de
 * merge, #6300) — #11463: sem os dois últimos, os worktrees do contínuo e do
 * trem só saíam pelo guard de disco (`--reclaim-open-pr`). Branch nula (HEAD
 * destacado) ou de outra convenção (nome livre do editor) é tratada como
 * possivelmente do editor e fica fora do 4º seletor no modo normal.
 * `develop/*` fica de fora DE PROPÓSITO: o develop roda com o editor
 * presente, que pode estar trabalhando no worktree à mão.
 */
const AUTONOMOUS_WORKTREE_BRANCH_PREFIXES = [
  "worktree-agent-",
  "overnight/",
  "continuo/",
  "merge-train/",
] as const;

export function isAutonomousWorktreeBranch(branch: string | null): boolean {
  if (branch === null) return false;
  return AUTONOMOUS_WORKTREE_BRANCH_PREFIXES.some((p) => branch.startsWith(p));
}

/** 3 horas: idade mínima de um worktree "já enviado" (#11446) antes de virar
 * candidato a remoção. Folga para uma unidade da onda corrente que acabou de
 * dar push e ainda vai receber o fixer no mesmo worktree. */
export const PUSHED_CLEAN_MIN_AGE_MS = 3 * 60 * 60 * 1000;

/**
 * #11446 — quarto seletor: worktree cujo HEAD já está inteiro em alguma ref
 * remota (`isHeadOnRemote`, ou seja, nenhum commit local que não tenha ido
 * para o GitHub) e sem atividade há pelo menos `minAgeMs`.
 *
 * Origem: na rodada 261027e o disco do `300` chegou a 100% com 150 worktrees
 * (54 GB). Os três seletores anteriores liberaram só 4,6 GB; 108 worktrees
 * limpos com HEAD em branch remota tiveram de ser removidos à mão. Nenhum
 * deles cabia nos critérios existentes: a PR ainda não tinha mergeado, ou a
 * branch era um `worktree-agent-*` parado em `origin/master`, sem PR nenhuma.
 *
 * Por que é seguro: tudo que o worktree tem de versionado já existe no
 * remoto, e o guard de sujeira (`filterOutDirtyWorktrees`, #7304) continua
 * como último filtro, então trabalho não commitado nunca é removido. Quem
 * precisar do worktree de novo recria com `git worktree add` a partir da
 * branch remota.
 *
 * `includeOpenPr` (default `false`): branch com PR aberta fica de fora no
 * modo normal, porque o coordenador pode reusar aquele worktree no fixer. O
 * guard de disco (`scripts/check-disk-space-guard.ts`) liga a opção quando o
 * espaço livre está abaixo do limiar: aí o disco cheio custa mais que
 * recriar o worktree do fixer.
 *
 * `autonomousOnly` (default `false` aqui; `main()` liga no modo normal,
 * #11458): só entra worktree cuja branch é de rodada autônoma
 * (`isAutonomousWorktreeBranch`). Sem isso, qualquer fim de overnight/develop
 * removia um worktree parado do editor (limpo, HEAD em `origin/master` ou
 * branch empurrada sem PR, ocioso há 3h), e a proteção de sessão em uso
 * (`selectInUseWorktreeNames`) não cobre sessão interativa `stale` (15 min).
 * Sob `--reclaim-open-pr` (guard de disco) `main()` desliga o filtro: aí o
 * disco cheio custa mais que recriar o worktree.
 *
 * Fail-soft na direção segura: `isHeadOnRemote` indeterminado deve devolver
 * `false`; `getLastActivityMs` indeterminado (`null`) nunca seleciona.
 * Worktree `locked` e em uso por sessão ativa já saíram antes, em `main()`.
 */
export function selectPushedCleanForRemoval(
  entries: WorktreeEntry[],
  alreadySelected: WorktreeEntry[],
  isHeadOnRemote: (path: string) => boolean,
  getLastActivityMs: (path: string) => number | null,
  hasOpenPr: (branch: string) => boolean,
  nowMs: number,
  options: { minAgeMs?: number; includeOpenPr?: boolean; autonomousOnly?: boolean } = {},
): WorktreeEntry[] {
  const minAgeMs = options.minAgeMs ?? PUSHED_CLEAN_MIN_AGE_MS;
  const includeOpenPr = options.includeOpenPr ?? false;
  const autonomousOnly = options.autonomousOnly ?? false;
  const alreadyPaths = new Set(alreadySelected.map((e) => e.path));
  const result: WorktreeEntry[] = [];
  for (const e of entries) {
    if (alreadyPaths.has(e.path)) continue;
    if (autonomousOnly && !isAutonomousWorktreeBranch(e.branch)) continue;
    const lastActivityMs = getLastActivityMs(e.path);
    if (lastActivityMs === null) continue;
    if (nowMs - lastActivityMs < minAgeMs) continue;
    if (!isHeadOnRemote(e.path)) continue;
    if (!includeOpenPr && e.branch !== null && hasOpenPr(e.branch)) continue;
    result.push(e);
  }
  return result;
}

/**
 * #13283 — worktree cuja branch LOCAL tem outro nome que a branch da PR. O
 * `dev-fixer` às vezes não consegue fazer checkout da branch da PR (ela está
 * em uso no worktree do implementador), commita numa branch local própria
 * (`fixer-13239`) e envia com refspec (`git push origin
 * fixer-13239:develop/fix-13239`). O GitHub não conhece `fixer-13239`, então
 * `selectMergedForRemoval` nunca confirma o merge e o worktree fica para trás.
 *
 * Aqui o merge é conferido pelas branches REMOTAS que contêm o HEAD do
 * worktree (`remoteBranchesOf`, injetável): basta uma delas ter PR mergeada.
 * Qualquer uma delas (ou a branch local) com PR aberta preserva o worktree,
 * mesma regra do #8792. `remoteBranchesOf` real devolve `[]` quando o HEAD
 * já está em `origin/master` (worktree recém-criado, sem commit próprio):
 * sem isso, qualquer branch remota criada depois daquele commit "conteria"
 * o HEAD e uma PR mergeada qualquer removeria um worktree que nem começou.
 * Conter o HEAD numa branch remota também garante que nenhum commit do
 * worktree fica só local; o guard de sujeira (#7304) segue como último filtro.
 */
export function selectMergedViaRemoteForRemoval(
  entries: WorktreeEntry[],
  alreadySelected: WorktreeEntry[],
  remoteBranchesOf: (path: string) => string[],
  isMerged: (branch: string) => boolean,
  hasOpenPr: (branch: string) => boolean,
): WorktreeEntry[] {
  const alreadyPaths = new Set(alreadySelected.map((e) => e.path));
  const result: WorktreeEntry[] = [];
  for (const e of entries) {
    if (alreadyPaths.has(e.path)) continue;
    const remotes = remoteBranchesOf(e.path);
    if (remotes.length === 0) continue;
    if (!remotes.some((b) => isMerged(b))) continue;
    if (e.branch !== null && hasOpenPr(e.branch)) continue;
    if (remotes.some((b) => hasOpenPr(b))) continue;
    result.push(e);
  }
  return result;
}

/**
 * #15809 — worktree de unidade que o TREM de merge integrou e fechou. Desde o #15729 o trem apaga a
 * branch remota da unidade; como o squash não põe os commits dela no master, depois disso nenhuma ref
 * remota contém o HEAD do worktree: `selectMergedForRemoval` (a PR está CLOSED, não MERGED),
 * `selectMergedViaRemoteForRemoval` (`remoteBranchesOf` volta vazio) e `selectPushedCleanForRemoval`
 * (`isHeadOnRemote` falha) deixam de pegá-lo, e ele só sairia pelo piso de 14 dias dos abandonados.
 *
 * Aqui o critério é o mesmo `train-closed` da limpeza de branches: `isTrainClosedUnit(branch, headSha)`
 * (injetável) prova PR fechada com o comentário-marcador do trem, head da PR == HEAD do worktree (commit
 * novo no worktree = trabalho que o trem não levou, preservado), PR-trem mergeado e HEAD ancestral dele.
 * Só entra worktree de rodada autônoma (`isAutonomousWorktreeBranch`, #11458) e sem PR aberta na branch.
 * O guard de sujeira (#7304) segue como último filtro. Fail-soft para o lado seguro: HEAD ilegível
 * (`null`) ou checagem falha nunca seleciona.
 */
export function selectTrainClosedForRemoval(
  entries: WorktreeEntry[],
  alreadySelected: WorktreeEntry[],
  headShaOf: (path: string) => string | null,
  isTrainClosedUnit: (branch: string, headSha: string) => boolean,
  hasOpenPr: (branch: string) => boolean,
): WorktreeEntry[] {
  const alreadyPaths = new Set(alreadySelected.map((e) => e.path));
  const result: WorktreeEntry[] = [];
  for (const e of entries) {
    if (alreadyPaths.has(e.path)) continue;
    if (e.branch === null || !isAutonomousWorktreeBranch(e.branch)) continue;
    const sha = headShaOf(e.path);
    if (sha === null) continue;
    if (hasOpenPr(e.branch)) continue;
    if (!isTrainClosedUnit(e.branch, sha)) continue;
    result.push(e);
  }
  return result;
}

// ─── I/O real (fail-soft) ────────────────────────────────────────────────

const GH_TIMEOUT_MS = 10_000;

/**
 * #11446 — `git rev-list -n 1 HEAD --not --remotes` no worktree: saída vazia
 * quer dizer que todo commit alcançável do HEAD já está em alguma ref remota
 * (branch da PR, `origin/master`). Qualquer falha (diretório sumiu, git
 * falhou, timeout) devolve `false`: sem confirmação, não remove.
 */
export function isHeadOnRemoteSafe(path: string): boolean {
  try {
    if (!existsSync(path)) return false;
    const result = spawnSync("git", ["rev-list", "-n", "1", "HEAD", "--not", "--remotes"], {
      cwd: path,
      encoding: "utf8",
      env: gitEnv(),
      timeout: GH_TIMEOUT_MS,
    });
    if (result.status !== 0) return false;
    return (result.stdout ?? "").trim() === "";
  } catch {
    return false;
  }
}

/**
 * #18192 — timestamp (ms) da última entrada de um reflog, lido do CONTEÚDO.
 * Formato da linha: `<old> <new> <nome> <email> <epoch-s> <tz>\t<msg>`.
 * `null` quando o conteúdo está vazio ou a última linha não tem o timestamp.
 */
export function parseLastReflogEntryMs(content: string): number | null {
  const last = content.trimEnd().split("\n").pop() ?? "";
  const match = /> (\d+) [+-]\d{4}$/.exec(last.split("\t")[0].trimEnd());
  return match ? Number(match[1]) * 1000 : null;
}

/**
 * #11446 — última atividade conhecida do worktree, em ms: o maior entre o
 * mtime do diretório, o mtime de `HEAD` no gitdir do worktree, a última
 * entrada do reflog (`logs/HEAD`) e a data do commit do HEAD. Pegar o MAIOR
 * deixa o worktree mais jovem, o lado seguro.
 *
 * Do `logs/HEAD` vale o conteúdo, nunca o mtime (#18192): a manutenção do git
 * (provável `reflog expire --all` do `git gc`) regrava o reflog de todos os
 * worktrees de uma vez. Pelo mesmo tipo de motivo o `index` fica de fora: o
 * `git status` do guard de sujeira o reescreve.
 *
 * `null` (idade indeterminada, quem chama preserva) quando nenhum sinal pôde
 * ser lido, quando o gitdir não resolve, ou quando o `logs/HEAD` existe mas
 * está ilegível, vazio ou sem timestamp. Ausente não conta como sinal.
 */
export function getWorktreeLastActivityMsSafe(path: string): number | null {
  const samples: number[] = [];
  const dirMtime = getWorktreeMtimeMsSafe(path);
  if (dirMtime !== null) samples.push(dirMtime);
  try {
    if (existsSync(path)) {
      const gitDir = spawnSync("git", ["rev-parse", "--absolute-git-dir"], {
        cwd: path,
        encoding: "utf8",
        env: gitEnv(),
        timeout: GH_TIMEOUT_MS,
      });
      if (gitDir.status !== 0) return null;
      const dir = (gitDir.stdout ?? "").trim();
      const headMtime = getWorktreeMtimeMsSafe(join(dir, "HEAD"));
      if (headMtime !== null) samples.push(headMtime);
      let reflog: string | null = null;
      try {
        reflog = readFileSync(join(dir, "logs", "HEAD"), "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
      }
      if (reflog !== null) {
        const entryMs = parseLastReflogEntryMs(reflog);
        if (entryMs === null) {
          const motivo = reflog.trim() === "" ? "vazio (reflog expirado?)" : "sem timestamp na última linha";
          console.warn(`[cleanup-merged-worktrees] idade indeterminada, ${path} preservado: logs/HEAD ${motivo} (#18204).`);
          return null;
        }
        samples.push(entryMs);
      }
      const commit = spawnSync("git", ["log", "-1", "--format=%ct", "HEAD"], {
        cwd: path,
        encoding: "utf8",
        env: gitEnv(),
        timeout: GH_TIMEOUT_MS,
      });
      if (commit.status === 0) {
        const seconds = Number((commit.stdout ?? "").trim());
        if (Number.isFinite(seconds) && seconds > 0) samples.push(seconds * 1000);
      }
    }
  } catch {
    return null;
  }
  return samples.length > 0 ? Math.max(...samples) : null;
}

/**
 * `gh pr list --head {branch} --state merged` — retorna true só se a chamada
 * teve sucesso E encontrou ≥1 PR mergeada. Qualquer falha (gh ausente,
 * timeout, rate limit, JSON inesperado) retorna **false** (fail-soft: never
 * assume merged on error — o pior caso de um falso-negativo aqui é só "não
 * limpou este worktree agora", nunca uma remoção indevida).
 */
export function checkBranchMergedViaGh(branch: string, cwd: string): boolean {
  try {
    const result = spawnSync(
      "gh",
      ["pr", "list", "--head", branch, "--state", "merged", "--json", "number,isCrossRepository", "--limit", "20"],
      { cwd, encoding: "utf8", timeout: GH_TIMEOUT_MS },
    );
    if (result.status !== 0) return false;
    const parsed = JSON.parse(result.stdout ?? "[]") as unknown[];
    // #16481: PR de fork com o mesmo nome não autoriza remover o worktree.
    return Array.isArray(parsed) && parsed.some((p) => (p as { isCrossRepository?: unknown }).isCrossRepository === false);
  } catch {
    return false;
  }
}

/** #15809 — SHA do HEAD do worktree, ou `null` (diretório sumiu, git falhou, saída ilegível). */
export function getWorktreeHeadShaSafe(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    const r = spawnSync("git", ["rev-parse", "HEAD"], { cwd: path, encoding: "utf8", env: gitEnv(), timeout: GH_TIMEOUT_MS });
    if (r.status !== 0) return null;
    const sha = (r.stdout ?? "").trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * #15809 — `checkTrainClosedUnit` com `gh`/`git` reais. A conta do trem (autora do comentário-marcador)
 * é a autenticada no `gh`, lida uma vez; sem ela a categoria inteira fica desligada (fail-closed).
 */
export function makeTrainClosedUnitChecker(cwd: string): (branch: string, headSha: string) => boolean {
  const runner = {
    exec(cmd: string, args: string[]) {
      const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: gitEnv(), timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
      return { ok: r.status === 0, stdout: r.stdout ?? "", stderr: r.stderr ?? r.error?.message ?? "" };
    },
  };
  let authors: string[] | null | undefined;
  return (branch, headSha) => {
    if (authors === undefined) {
      const me = runner.exec("gh", ["api", "user", "--jq", ".login"]);
      const login = me.ok ? me.stdout.trim() : "";
      authors = login ? [login] : null;
    }
    if (authors === null) return false;
    return checkTrainClosedUnit(runner, branch, headSha, authors).ok;
  };
}

/** #13283 — teto de branches remotas conferidas por worktree (cada uma custa um `gh`). */
export const REMOTE_BRANCHES_PER_WORKTREE_MAX = 5;

/**
 * #13283 — parseia a saída de `git for-each-ref --format=%(refname)
 * refs/remotes/origin/`: nomes sem `origin/`, fora `HEAD`, `master` e `main`,
 * no máximo `REMOTE_BRANCHES_PER_WORKTREE_MAX`.
 */
export function parseRemoteBranchesContainingHead(output: string): string[] {
  const names: string[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const ref = raw.trim();
    if (!ref.startsWith("refs/remotes/origin/")) continue;
    const name = ref.slice("refs/remotes/origin/".length);
    if (name === "" || name === "HEAD" || name === "master" || name === "main") continue;
    names.push(name);
  }
  return names.slice(0, REMOTE_BRANCHES_PER_WORKTREE_MAX);
}

/**
 * #13283 — branches de `origin` (sem o prefixo) que contêm o HEAD do
 * worktree. Devolve `[]` se o HEAD já é ancestral de `origin/master`
 * (worktree sem commit próprio; ver `selectMergedViaRemoteForRemoval`) e em
 * qualquer falha (fail-soft: sem branch, nada sai por este seletor).
 */
export function remoteBranchesContainingHeadSafe(path: string): string[] {
  try {
    if (!existsSync(path)) return [];
    const onMaster = spawnSync("git", ["merge-base", "--is-ancestor", "HEAD", "origin/master"], {
      cwd: path,
      encoding: "utf8",
      env: gitEnv(),
      timeout: GH_TIMEOUT_MS,
    });
    // 0 = HEAD já está em origin/master; 1 = não está; outro = erro.
    if (onMaster.status !== 1) return [];
    const result = spawnSync("git", ["for-each-ref", "--contains", "HEAD", "--format=%(refname)", "refs/remotes/origin/"], {
      cwd: path,
      encoding: "utf8",
      env: gitEnv(),
      timeout: GH_TIMEOUT_MS,
    });
    if (result.status !== 0) return [];
    return parseRemoteBranchesContainingHead(result.stdout ?? "");
  } catch {
    return [];
  }
}

/**
 * `gh issue view {issueNumber} --json state,closedAt` — retorna o timestamp
 * (ms) de fechamento só quando a chamada teve sucesso E `state === "CLOSED"`
 * E `closedAt` é uma data válida. Qualquer outro caso (issue aberta, `gh`
 * ausente, timeout, JSON inesperado, `closedAt` nulo/inválido) retorna
 * **null** (fail-soft: `selectAbandonedForRemoval` trata `null` como "não
 * remove" — o pior caso de um falso-negativo aqui é só "não limpou este
 * worktree agora", nunca uma remoção indevida).
 */
export function getIssueClosedAtMsViaGh(issueNumber: number, cwd: string): number | null {
  try {
    const result = spawnSync("gh", ["issue", "view", String(issueNumber), "--json", "state,closedAt"], {
      cwd,
      encoding: "utf8",
      timeout: GH_TIMEOUT_MS,
    });
    if (result.status !== 0) return null;
    const parsed = JSON.parse(result.stdout ?? "{}") as { state?: string; closedAt?: string | null };
    if (parsed.state !== "CLOSED" || !parsed.closedAt) return null;
    const closedAtMs = Date.parse(parsed.closedAt);
    return Number.isNaN(closedAtMs) ? null : closedAtMs;
  } catch {
    return null;
  }
}

/**
 * `gh pr list --head {branch} --state open` — retorna `true` se a chamada
 * teve sucesso E encontrou ≥1 PR aberta, **e também `true`** em qualquer
 * falha (gh ausente, timeout, JSON inesperado) — fail-soft na direção
 * OPOSTA de `checkBranchMergedViaGh`/`getIssueClosedAtMsViaGh`: aqui
 * "indeterminado" precisa contar como "tem PR aberta" (nunca remove),
 * porque `false` incorreto abriria a porta pra remover um worktree com
 * trabalho ativo em review.
 */
export function checkBranchHasOpenPrViaGh(branch: string, cwd: string): boolean {
  try {
    const result = spawnSync(
      "gh",
      ["pr", "list", "--head", branch, "--state", "open", "--json", "number", "--limit", "1"],
      { cwd, encoding: "utf8", timeout: GH_TIMEOUT_MS },
    );
    if (result.status !== 0) return true;
    const parsed = JSON.parse(result.stdout ?? "[]") as unknown[];
    return !Array.isArray(parsed) || parsed.length > 0;
  } catch {
    return true;
  }
}

/**
 * `git rev-parse --verify --quiet refs/heads/{branch}` — true só se o ref
 * local ainda existe. Fail-soft: qualquer erro (git ausente, timeout) retorna
 * **true** (nunca assume "branch deletada" na ausência de dado — o pior caso
 * de um falso-positivo aqui é só "não limpou este worktree órfão agora",
 * nunca uma remoção indevida de branch ainda viva).
 */
export function checkBranchExistsLocally(branch: string, cwd: string): boolean {
  try {
    const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
      cwd,
      encoding: "utf8",
      env: gitEnv(),
      timeout: GH_TIMEOUT_MS,
    });
    return result.status === 0;
  } catch {
    return true;
  }
}

/**
 * mtime (ms) do diretório do worktree, ou `null` se `stat` falhar (sumiu,
 * permissão negada) — fail-soft, nunca lança.
 */
export function getWorktreeMtimeMsSafe(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * `git worktree remove --force {path}` — nunca lança; retorna resultado pro
 * caller logar. **#8209**: no Windows, `git worktree remove` retorna SUCESSO
 * (apaga os arquivos rastreados e a metadata do worktree) mas NÃO remove o
 * diretório quando ele contém junction (`node_modules`/`data`) — sobra uma
 * "casca" sem `.git`. Quando o git reporta SUCESSO e ainda assim o
 * diretório sobrevive, `removeWorktreeDirSafely` faz a limpeza segura de
 * rede (remove os links primeiro, sem seguir pro alvo, só então o resto) —
 * nunca um `rm -rf`/equivalente que seguiria a junction pro `node_modules`
 * do checkout principal ou pro `data/` do Google Drive. Quando o `git` reporta
 * FALHA com o `.git` ainda na pasta (path em uso, lock, motivo alheio), nada
 * é tocado. **#14335:** falha DEPOIS de o git apagar o `.git` é remoção
 * parcial; aí `resolveWorktreeRemoval` tira um snapshot NOVO de processos
 * (`listProcessesStrict`, que lança e preserva se não conseguir listar),
 * resgata o que não está no repositório e só então apaga. Ver o docblock de
 * `resolveWorktreeRemoval` (`scripts/lib/worktree-remove.ts`).
 *
 * **#8661**: ANTES de chamar `git worktree remove` de qualquer forma, checa
 * se algum processo vivo ainda referencia `path` na cmdline
 * (`findLiveProcessesInPath`, `scripts/lib/worktree-remove.ts`). Se sim,
 * **pula a remoção deste ciclo** — nunca mata o processo aqui (mata-lo é
 * trabalho do sweep dedicado, `scripts/orphaned-test-process-sweep.ts`, que
 * decide isso especificamente pro padrão `--test-isolation=process`; este
 * ponto de checagem é genérico e mais conservador: qualquer processo vivo
 * já basta pra adiar). Sem isso, um teste ainda rodando dentro do worktree
 * no momento exato da limpeza pós-merge perde o diretório debaixo de si e
 * vira um neto órfão `PPID=1` vazando RSS pra sempre (mecanismo raiz da
 * issue). `liveProcesses` é injetável só pra teste determinístico — default
 * é a checagem real da máquina via `findLiveProcessesInPath` (que por sua
 * vez usa `listAllProcesses()`, `[]` em plataforma não suportada — mesmo
 * comportamento de antes do #8661 nesse caso, nunca bloqueia a remoção só
 * por não saber checar). **#14335**: o `main()` real passa o snapshot de
 * `listProcessesForWorktreeGuard()`, que no Windows lê o CIM (fail-soft só
 * aqui, no guard antes do git): lá um teste pendurado com DLL do `sharp`
 * carregada de dentro do worktree fazia o `git` parar no meio ("Invalid
 * argument") depois de apagar o `.git`, e a pasta ficava órfã.
 * `opts.getLiveProcesses` e `opts.rescue` são os da remoção parcial
 * (injetáveis para teste; default `listProcessesStrict` e
 * `makeOrphanRescuer(cwd)`).
 *
 * **#12457**: `opts.run` (runner do `git`) e `opts.timeoutMs` são injetáveis
 * só para teste; o default é `spawnSync` com `WORKTREE_REMOVE_TIMEOUT_MS`
 * (30 s por worktree). O `error` devolvido vem de `describeGitRemoveFailure`.
 */
export function removeWorktreeSafe(
  path: string,
  cwd: string,
  liveProcesses?: readonly ProcessInfo[],
  opts: {
    run?: WorktreeRemoveRunner;
    timeoutMs?: number;
    rescue?: OrphanRescueFn;
    getLiveProcesses?: () => readonly ProcessInfo[];
    getCwdHolders?: () => readonly CwdHolder[];
  } = {},
): GitRemovalResult {
  const livePids = findLiveProcessesInPath(path, liveProcesses);
  if (livePids.length > 0) {
    const detail = livePids.map((p) => `PID ${p.pid} (${p.cmd.slice(0, 120)})`).join("; ");
    return {
      ok: false,
      error: `${livePids.length} processo(s) vivo(s) ainda referenciam este worktree — pulando remoção neste ciclo (retry no próximo, #8661): ${detail}`,
    };
  }

  // #17815: relido na hora da remoção, para cobrir também o `--discard` da triagem.
  const holder = findCwdHolder(path, (opts.getCwdHolders ?? listCwdHolders)());
  if (holder) return { ok: false, error: `preservado (#17815): ${describeCwdHolder(holder)}` };

  // #17815: `data/` própria é ignorada pelo git e sumiria junto; sem cópia íntegra, não remove.
  // #17864: resgate sempre no checkout principal; um `cwd` que é worktree pode ser removido depois.
  const rescueRoot = resolveMainCheckoutRoot(cwd);
  const ownData = rescueOwnData(path, rescueRoot);
  if (!ownData.ok) {
    return {
      ok: false,
      error: `preservado (#17815): não deu para copiar ${citeOwnDataFiles(ownData.files)} (${ownData.error})`,
    };
  }
  if (ownData.files.length > 0) {
    console.log(
      `[cleanup-merged-worktrees] ${path} tem ${citeOwnDataFiles(ownData.files)}; ` +
        `${describeRescue(ownData.rescueDir, ownData.files.length)} (#17815).`,
    );
  }

  // #12457: teto POR worktree, próprio (30 s), em vez do `GH_TIMEOUT_MS`
  // (10 s) das consultas — e o motivo da falha sai legível (timeout, sinal,
  // falha de spawn, exit N + stderr), nunca mais `exit null`.
  const timeoutMs = opts.timeoutMs ?? WORKTREE_REMOVE_TIMEOUT_MS;
  const run = opts.run ?? defaultWorktreeRemoveRunner;
  let gitError: string | undefined;
  try {
    const result = run(["worktree", "remove", "--force", path], { cwd, timeoutMs });
    gitError = describeGitRemoveFailure(result, timeoutMs) ?? undefined;
  } catch (e) {
    gitError = `git worktree remove lançou: ${(e as Error).message}`;
  }

  // A limpeza pós-git (casca do #8209, remoção parcial do #14335) mora em
  // resolveWorktreeRemoval, helper único compartilhado com branch-cleanup.ts
  // e merge-train-live.ts. Na remoção parcial o snapshot de processos é
  // NOVO (o `liveProcesses` acima é de antes do git e fail-soft).
  return resolveWorktreeRemoval(gitError ? { ok: false, error: gitError } : { ok: true }, path, {
    getLiveProcesses: opts.getLiveProcesses ?? (() => listProcessesStrict()),
    rescue: opts.rescue ?? makeOrphanRescuer(rescueRoot),
  });
}

/**
 * #12457 — teto de tempo de UM `git worktree remove`. Antes a remoção usava
 * `GH_TIMEOUT_MS` (10 s, pensado para consultas `gh`/`git` de leitura): no
 * Windows, apagar um worktree com `node_modules/` real (dezenas de milhares
 * de arquivos depois do `npm ci` do item 3 das regras de dispatch) passa
 * disso com folga, o `spawnSync` mata o `git` e devolve `status: null`,
 * `signal: "SIGTERM"`, `error.code: "ETIMEDOUT"` e stderr vazio — que o log
 * antigo imprimia como `exit null`. 30 s por worktree dá margem à remoção
 * legítima e ainda limita o pior caso (N worktrees travados = N × 30 s).
 */
export const WORKTREE_REMOVE_TIMEOUT_MS = 30_000;

/** Subconjunto de `SpawnSyncReturns<string>` que o diagnóstico lê. */
export interface WorktreeRemoveRunResult {
  status: number | null;
  signal?: NodeJS.Signals | string | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: (Error & { code?: string }) | undefined;
}

export type WorktreeRemoveRunner = (
  args: string[],
  opts: { cwd: string; timeoutMs: number },
) => WorktreeRemoveRunResult;

const defaultWorktreeRemoveRunner: WorktreeRemoveRunner = (args, { cwd, timeoutMs }) =>
  spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv(), timeout: timeoutMs });

function formatSeconds(ms: number): string {
  const s = ms / 1000;
  return Number.isInteger(s) ? `${s}s` : `${s.toFixed(1)}s`;
}

/**
 * #12457 — motivo legível de um `git worktree remove` que falhou, ou `null`
 * se ele terminou com `status 0`. Puro, para teste com resultado fabricado.
 *
 * `status: null` no `spawnSync` quer dizer que o processo não saiu por conta
 * própria: ou o `timeout` estourou (o Node mata com `killSignal`, default
 * SIGTERM, e põe `error.code = "ETIMEDOUT"`), ou outro agente o matou por
 * sinal, ou o spawn nem começou (`error.code = "ENOENT"` etc.). Cada caso
 * vira uma frase própria; stderr/stdout, quando houver, vão junto.
 */
export function describeGitRemoveFailure(result: WorktreeRemoveRunResult, timeoutMs: number): string | null {
  if (result.status === 0 && !result.error) return null;
  const output = (result.stderr || result.stdout || "").trim();
  const withOutput = (reason: string) => (output ? `${reason} — stderr: ${output}` : `${reason} (sem stderr)`);
  const code = result.error?.code;
  if (code === "ETIMEDOUT") {
    return withOutput(
      `timeout: git worktree remove passou de ${formatSeconds(timeoutMs)} e foi morto` +
        `${result.signal ? ` (${result.signal})` : ""}; o worktree pode ter ficado pela metade e volta na próxima varredura`,
    );
  }
  if (result.status === null && result.signal) {
    return withOutput(`git worktree remove morto pelo sinal ${result.signal}`);
  }
  if (result.error) {
    return withOutput(`git worktree remove não rodou: ${code ? `${code}: ` : ""}${result.error.message}`);
  }
  if (result.status === null) {
    return withOutput("git worktree remove terminou sem código de saída nem sinal");
  }
  return withOutput(`git worktree remove saiu com código ${result.status}`);
}

function listWorktreesSafe(cwd: string): WorktreeEntry[] {
  try {
    const result = spawnSync("git", ["worktree", "list", "--porcelain"], {
      cwd,
      encoding: "utf8",
      env: gitEnv(),
      timeout: GH_TIMEOUT_MS,
    });
    if (result.status !== 0) {
      console.warn(`[cleanup-merged-worktrees] git worktree list falhou (status ${result.status}): ${result.stderr?.trim()}`);
      return [];
    }
    return parseWorktreePorcelain(result.stdout ?? "");
  } catch (e) {
    console.warn(`[cleanup-merged-worktrees] git worktree list lançou: ${(e as Error).message}`);
    return [];
  }
}

/** #7044 — implementação e docstring completa migraram pra
 * `scripts/lib/shared-session-guard.ts` (reusada agora também por
 * `scripts/branch-cleanup.ts`); re-exportado com o mesmo nome/contrato pra
 * não quebrar `test/session-beacon-blast-radius.test.ts` e
 * `test/cleanup-merged-worktrees.test.ts`. */
export { shouldSkipForSharedSession } from "./lib/shared-session-guard.ts";

/**
 * #7045 — `shouldSkipForSharedSession` acima continua correto como FUNÇÃO
 * PURA (testada em `test/cleanup-merged-worktrees.test.ts` e
 * `test/session-beacon-blast-radius.test.ts`), mas `main()` PARA DE USÁ-LA
 * como gate primário: com o contínuo rodando quase 24/7 (uma coordenadora
 * NÃO-stale sempre presente em `data/sessions/`), o skip GLOBAL fazia a
 * varredura inteira nunca rodar de verdade — 51 worktrees acumulados, 28
 * com PR já mergeada (achado ao vivo #7045). E a própria sessão chamadora
 * conta a si mesma nesse cômputo: uma rodada que chama o cleanup no fim de
 * si mesma se auto-bloqueia, então o guard global era um `return` quase
 * incondicional, não uma proteção condicional.
 *
 * A partir daqui, `main()` pula por-WORKTREE (`selectInUseWorktreeNames` +
 * `filterOutInUseWorktrees` abaixo) em vez de pular a varredura toda: só o
 * worktree cujo caminho aparece em `touched_paths`/`dirty_paths` de alguma
 * sessão ATIVA (qualquer kind — não só coordenadora, um worktree aberto à
 * mão por uma sessão interativa também está "em uso") fica de fora da
 * remoção; todos os outros (mergeados, órfãos-stale) são avaliados
 * normalmente mesmo com o contínuo ativo.
 *
 * **O #7045 achou que isso também fechava o item "ignorar a própria sessão".
 * Não fechava (#7304).** O raciocínio era que o worktree já revisado pela
 * própria rodada "não aparece mais nos `touched_paths` recentes de ninguém"
 * — mas `touched_paths` é cumulativo pela vida do registro, não uma janela
 * recente, então tudo que a coordenadora tocou continua lá até ela encerrar.
 * Resultado medido: cada rodada preservava os próprios worktrees e limpava
 * só os da anterior. A exclusão explícita por `session_id` (parâmetro
 * `excludeSessionId`, alimentado pelo `--session-id` que o hook injeta)
 * é o que de fato fecha o item.
 *
 * `shouldSkipForSharedSession`/`isCoordinatorKind` continuam exportados e
 * usados apenas pelo fallback de registro ILEGÍVEL abaixo
 * (`shouldSkipEntireScanForUnreadableRegistry`) — o único caso em que ser
 * conservador com a varredura INTEIRA ainda é a escolha certa (checklist da
 * issue: "manter o skip global só como fallback pra registro ilegível").
 */

/**
 * Extrai o NOME do worktree (basename de `.claude/worktrees/{nome}/...`) de
 * uma lista de caminhos relativos — mesmo formato gravado em
 * `touched_paths`/`dirty_paths` pelo beacon (`.claude/hooks/session-beacon.mjs`).
 * Aceita `/` e `\` como separador (Windows).
 *
 * **Ancorado em `.claude/worktrees` (#7048, review do PR #7048).** O regex
 * anterior (`/[/\\]worktrees[/\\]([^/\\]+)/`) casava qualquer segmento
 * `worktrees/{algo}` em QUALQUER lugar do path — inclusive fora de
 * `.claude/`, ex: um repo secundário clonado em `some/other/worktrees/foo/`
 * dentro de um `touched_paths` legítimo teria seu `foo` tratado como nome de
 * worktree em `.claude/worktrees/`, potencialmente marcando um worktree
 * homônimo (mas não relacionado) como "em uso" — ou, na direção oposta,
 * nunca casando de fato o path real quando `.claude` viesse antes sem
 * `worktrees` logo depois. Ancorar em `\.claude[/\\]worktrees` garante que só
 * o diretório que este script de fato varre (`filterUnderWorktreesDir`)
 * alimenta o conjunto de exclusão.
 */
export function extractWorktreeNamesFromPaths(paths: string[]): Set<string> {
  const names = new Set<string>();
  const re = /(?:^|[/\\])\.claude[/\\]worktrees[/\\]([^/\\]+)/;
  for (const p of paths) {
    const m = re.exec(p);
    if (m) names.add(m[1]);
  }
  return names;
}

/**
 * Nomes de worktree (basename) e branches EM USO por alguma sessão ATIVA e
 * NÃO-stale — nomes vêm da união de `touched_paths`/`dirty_paths` de TODAS
 * as sessões (qualquer `kind`, não só coordenadora: um worktree aberto à mão
 * por uma sessão interativa via `EnterWorktree` também está em uso); branches
 * vêm de `SessionRecord.branch` (#7750 — ver docblock do topo do arquivo,
 * "worktree EXTERNO não tinha como ser protegido"), de `SessionRecord.worktrees`
 * (contrato estreito "desta sessão") e de `known_worktrees` FILTRADO pelo uso
 * desta sessão — path tocado dentro dele ou issue reivindicada na branch
 * (#11317: o campo é a foto global, nunca sinal de uso). Pura, testável sem
 * tocar `data/sessions/` real.
 *
 * **`excludeSessionId` — a própria sessão nunca se protege de si mesma
 * (#7304).** O beacon (`.claude/hooks/session-beacon.mjs`) não emite de
 * dentro de worktree vinculado, então quem grava `.claude/worktrees/{nome}/…`
 * em `touched_paths` é a COORDENADORA rodando no checkout principal: cada
 * Edit/Write dela nos worktrees que ela mesma dispatchou entra no próprio
 * registro. Sem esta exclusão, a rodada que chama o cleanup no fim de si
 * mesma preserva exatamente os worktrees que acabou de terminar de usar —
 * e quem limpa é a rodada SEGUINTE. Medido ao vivo na rodada 260902b: 23
 * removidos no passo 6 (todos de rodadas anteriores), 15 a mais 10min
 * depois, já com o registro encerrado (todos da própria rodada). Mesma
 * exclusão vale pro conjunto de branches.
 *
 * O docblock de `shouldSkipForSharedSession` afirmava que dava pra dispensar
 * o `session_id` porque a sessão não sabe o próprio — isso vale pro processo,
 * mas não pro comando: `.claude/hooks/inject-session-id.mjs` injeta
 * `--session-id` nos alvos de `SESSION_ID_TARGETS`, e este script passou a
 * ser um deles. Quando a flag não vem (invocação manual fora do hook), o
 * parâmetro fica `undefined` e o comportamento é o anterior, byte a byte.
 */
export function selectInUseWorktreeNames(
  activeSessions: SessionRecord[],
  excludeSessionId?: string,
): { names: Set<string>; branches: Set<string> } {
  const names = new Set<string>();
  const branches = new Set<string>();
  for (const s of activeSessions) {
    // #17815: heartbeat velho com o processo da sessão vivo (parada à espera
    // de review, CI ou editor) continua em uso.
    if (s.stale && !(s as { processAlive?: boolean }).processAlive) continue;
    if (excludeSessionId !== undefined && s.sessionId === excludeSessionId) continue;
    const paths = [...(s.touched_paths ?? []), ...(s.dirty_paths ?? [])];
    const touchedNames = extractWorktreeNamesFromPaths(paths);
    for (const name of touchedNames) names.add(name);
    if (s.branch) branches.add(s.branch);
    // `s.worktrees` — contrato ESTREITO (#6168 Parte A): "worktrees abertos
    // POR ESTA SESSÃO". Proteger por ele é exatamente o que o campo promete.
    for (const wt of s.worktrees ?? []) {
      if (wt.branch) branches.add(wt.branch);
      if (wt.path) names.add(worktreeNameFromPath(wt.path));
    }
    // #11317 — `s.known_worktrees` é a foto GLOBAL de todos os worktrees do
    // repo (#7722 item 2: o beacon re-deriva de `.git/worktrees/` a cada
    // chamada). Até aqui TODA entrada dele virava "em uso": bastava 1 sessão
    // viva qualquer (e quase sempre há) pra proteger todos os worktrees, e a
    // limpeza virou no-op em silêncio (medido no 300 em 27/10/2026: 118
    // preservados, 0 removidos, 45 GB em `.claude/worktrees/`). Agora o
    // campo só serve pra MAPEAR path→branch de um worktree que ESTA sessão
    // de fato usa — tocou um path dentro dele, ou reivindicou a issue que a
    // branch dele carrega no nome (`claimed_issues`). O caso que o #7722
    // queria cobrir (worktree externo, onde o nome nunca aparece em
    // `touched_paths`) continua protegido por esses dois sinais.
    const sessionPaths = paths.map(normalizePathForMatch);
    const claimed = new Set(s.claimed_issues ?? []);
    for (const wt of s.known_worktrees ?? []) {
      if (!wt.path) continue;
      const name = worktreeNameFromPath(wt.path);
      const touchedByName = touchedNames.has(name);
      const wtPath = normalizePathForMatch(wt.path);
      const touchedByPath = sessionPaths.some((p) => p === wtPath || p.startsWith(`${wtPath}/`));
      const claimedByIssue =
        wt.branch !== undefined &&
        claimed.size > 0 &&
        extractIssueNumbersFromWorktreeBranch(wt.branch).some((n) => claimed.has(n));
      if (!touchedByName && !touchedByPath && !claimedByIssue) continue;
      names.add(name);
      if (wt.branch) branches.add(wt.branch);
    }
  }
  return { names, branches };
}

/** Normaliza um path pra comparação por prefixo: `\` → `/`, sem barra final. */
function normalizePathForMatch(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** Basename do path do worktree (mesmo formato usado por `extractWorktreeNamesFromPaths`). */
export function worktreeNameFromPath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * Remove de `entries` os worktrees cujo nome está em `inUse.names` OU cuja
 * branch está em `inUse.branches` — pura. O critério por branch (#7750)
 * cobre worktree fora de `.claude/worktrees/`, onde o nome nunca aparece em
 * `touched_paths`/`dirty_paths` (ver docblock do topo do arquivo).
 */
export function filterOutInUseWorktrees(
  entries: WorktreeEntry[],
  inUse: { names: Set<string>; branches: Set<string> },
): WorktreeEntry[] {
  return entries.filter((e) => {
    if (inUse.names.has(worktreeNameFromPath(e.path))) return false;
    if (e.branch !== null && inUse.branches.has(e.branch)) return false;
    return true;
  });
}

/**
 * Remove de `entries` os worktrees com trabalho NÃO-COMMITADO (#7304) —
 * modificação rastreada ou arquivo untracked. Puro: `isDirty` é injetável.
 *
 * **Por que "branch mergeada" não implica "worktree descartável".** Até aqui
 * a elegibilidade olhava só o histórico (`selectMergedForRemoval` = branch
 * com PR mergeada; `selectOrphanedForStaleRemoval` = órfão + velho) e nunca
 * a working tree — e `removeWorktreeSafe` roda `git worktree remove
 * --force`, que descarta modificação e untracked sem perguntar. Um worktree
 * cuja branch já mergeou mas que ganhou trabalho novo por cima (o padrão de
 * quem continua editando depois do merge) era destruído em silêncio.
 *
 * Não é hipotético: no inventário do #7304, 2 dos 3 worktrees de branch
 * mergeada estavam sujos — um deles com 481 inserções não-commitadas e 3
 * arquivos untracked. Nenhum foi selecionado naquele momento só porque o
 * `gh` não achou PR mergeada pras branches; a proteção era acidental.
 *
 * Este guard é pré-requisito da self-exclusion de `selectInUseWorktreeNames`,
 * não um extra: ao parar de preservar os próprios worktrees, a rodada passa
 * a alcançar exatamente os worktrees recém-usados — os mais prováveis de
 * ter trabalho não-commitado em cima. Sem o guard, o fix do #7304 aumentaria
 * a chance de perda em vez de reduzir.
 *
 * Fail-soft na direção segura: `isDirty` retornando `null` (git falhou,
 * diretório sumiu) conta como SUJO e preserva — o custo de errar aqui é
 * assimétrico (não limpar agora é recuperável; apagar trabalho não é).
 */
export function filterOutDirtyWorktrees(
  entries: WorktreeEntry[],
  isDirty: (path: string) => boolean | null,
): { kept: WorktreeEntry[]; skipped: WorktreeEntry[] } {
  const kept: WorktreeEntry[] = [];
  const skipped: WorktreeEntry[] = [];
  for (const e of entries) {
    if (isDirty(e.path) === false) kept.push(e);
    else skipped.push(e);
  }
  return { kept, skipped };
}

/** #16587: corpo de PR esquecido na raiz, como sai no `status --porcelain -z`. */
const DISPOSABLE_UNTRACKED_RE = /^\?\? pr-body[^/]*\.md$/;

/**
 * `git status --porcelain` no worktree — `true` se há qualquer modificação
 * rastreada ou arquivo untracked, `false` se limpo, `null` se o comando
 * falhou (tratado como sujo por `filterOutDirtyWorktrees`). Com
 * `ignorePrBody` (#16587), `pr-body*.md` NÃO rastreado na raiz não conta: só
 * para worktree com a entrega provada (mergeado ou fechado pelo trem).
 *
 * **Diretório INEXISTENTE devolve `false`, não `null` (review do PR #7317).**
 * Worktree cujo diretório sumiu (apagado à mão, criação que abortou no meio)
 * mas cujos metadados o git ainda lista é um caso real — e é justamente o
 * que `selectOrphanedForStaleRemoval` existe pra limpar. Sem esta distinção,
 * o `spawnSync` falharia por `cwd` inválido, o `null` seria lido como "sujo"
 * e a entrada ficaria **impossível de limpar pra sempre** — o guard de
 * sujeira teria criado um vazamento novo justamente no caminho que ele não
 * precisa proteger: não há trabalho a preservar num diretório que não
 * existe. `null` fica reservado ao caso genuinamente ambíguo: o diretório
 * está lá e mesmo assim o git não conseguiu responder (repo corrompido,
 * permissão, timeout) — aí preservar é o certo.
 *
 * **Limite conhecido:** `git status --porcelain` no modo default não lista
 * arquivo ignorado por `.gitignore`. Trabalho real que viva só num caminho
 * ignorado não é detectado como sujo. Aceito: conteúdo ignorado não é
 * produto versionável, e incluir `--ignored` marcaria como sujo todo
 * worktree com `node_modules/`, o que na prática desligaria o cleanup.
 */
export function isWorktreeDirtySafe(path: string, options: { ignorePrBody?: boolean } = {}): boolean | null {
  try {
    if (!existsSync(path)) return false;
    // `-z`: nome sem aspas nem escape, para o casamento do #16587.
    const result = spawnSync("git", ["status", "--porcelain", "-z"], {
      cwd: path,
      encoding: "utf8",
      env: gitEnv(),
      timeout: GH_TIMEOUT_MS,
    });
    if (result.status !== 0) return null;
    return (result.stdout ?? "")
      .split("\0")
      .some((e) => e !== "" && !(options.ignorePrBody && DISPOSABLE_UNTRACKED_RE.test(e)));
  } catch {
    return null;
  }
}

/**
 * Remove de `entries` os worktrees marcados `locked` pelo git (#7048, review
 * do PR #7048) — nunca elegíveis a remoção, independente de
 * `touched_paths`/`dirty_paths`. `git worktree lock` é o sinal mais direto de
 * "em uso" disponível: cobre a janela entre um agent ser despachado e ele
 * escrever seu primeiro `touched_paths` no session-registry, janela em que
 * `selectInUseWorktreeNames` sozinho não protegeria o worktree.
 */
export function filterOutLockedWorktrees(entries: WorktreeEntry[]): WorktreeEntry[] {
  return entries.filter((e) => !e.locked);
}

/**
 * #16107 — razão de trava que o harness grava ao despachar um subagente:
 * `claude agent agent-X (pid N start M)`. Só ela autoriza o exame abaixo; trava
 * com outro motivo (manual, outra ferramenta) fica preservada.
 */
export const HARNESS_AGENT_LOCK_RE = /^claude agent\b/;

export type LockedWorktreeDecision =
  | { release: true; proof: "merged-pr" | "train-closed" }
  | { release: false; reason: string };

export interface LockedWorktreeChecks {
  isDirty: (path: string) => boolean | null;
  headSha: (path: string) => string | null;
  hasOpenPr: (branch: string) => boolean;
  /** `true` se há PR MERGEADA da branch com head == `sha`; `null` se a consulta falhou. */
  mergedPrHeadMatches: (branch: string, sha: string) => boolean | null;
  /** #15809: PR fechada pelo trem, head == `sha`, PR-trem mergeada. */
  isTrainClosedUnit: (branch: string, sha: string) => boolean;
}

/**
 * #16107 — decide se a trava de um worktree de subagente é resto de um agente
 * ENCERRADO. O pid da razão é o da sessão do Claude Code, que fica aberta por
 * dias, então pid vivo não prova que o subagente trabalha, e pid morto não é
 * necessário. A prova é a ENTREGA mergeada: worktree limpo, sem PR aberta, HEAD
 * igual ao head de uma PR mergeada da branch (ou de uma PR fechada pelo trem,
 * #15809). PR só aberta, PR fechada sem o trem, HEAD diferente (agente retomado
 * com commit novo), arquivo sem commit, falha de git/gh ou trava de outro motivo:
 * preserva, com o motivo. Quem chama já tirou os worktrees em uso por sessão.
 */
export function classifyLockedWorktree(entry: WorktreeEntry, checks: LockedWorktreeChecks): LockedWorktreeDecision {
  const keep = (reason: string): LockedWorktreeDecision => ({ release: false, reason });
  if (!entry.locked) return keep("não está travado");
  if (!entry.lockReason || !HARNESS_AGENT_LOCK_RE.test(entry.lockReason)) {
    return keep(`trava com outro motivo (${entry.lockReason ?? "sem razão"})`);
  }
  if (entry.branch === null || !isAutonomousWorktreeBranch(entry.branch)) {
    return keep("branch fora das rodadas autônomas (ou HEAD destacado)");
  }
  const dirty = checks.isDirty(entry.path);
  if (dirty === null) return keep("git status falhou");
  if (dirty) return keep("arquivo sem commit");
  const sha = checks.headSha(entry.path);
  if (sha === null) return keep("HEAD ilegível");
  if (checks.hasOpenPr(entry.branch)) return keep("PR aberta (ou consulta falhou): agente pode ser retomado");
  const merged = checks.mergedPrHeadMatches(entry.branch, sha);
  if (merged === true) return { release: true, proof: "merged-pr" };
  if (checks.isTrainClosedUnit(entry.branch, sha)) return { release: true, proof: "train-closed" };
  return keep(
    merged === null
      ? "consulta das PRs mergeadas falhou"
      : "entrega não provada: nenhuma PR mergeada (nem fechada pelo trem) com head igual ao HEAD",
  );
}

/** #16107 — `gh pr list --state merged` da branch: algum `headRefOid` igual a `sha`? `null` se a consulta falha. */
export function checkMergedPrHeadMatchesViaGh(branch: string, sha: string, cwd: string): boolean | null {
  try {
    const r = spawnSync(
      "gh",
      ["pr", "list", "--head", branch, "--state", "merged", "--json", "number,headRefOid,isCrossRepository", "--limit", "100"],
      { cwd, encoding: "utf8", timeout: GH_TIMEOUT_MS },
    );
    if (r.status !== 0) return null;
    const parsed = JSON.parse(r.stdout ?? "[]") as { headRefOid?: string; isCrossRepository?: boolean }[];
    if (!Array.isArray(parsed)) return null;
    return parsed.some((p) => p.isCrossRepository === false && p.headRefOid === sha);
  } catch {
    return null;
  }
}

/** #16107 — `git worktree unlock`/`lock` reais; `{ ok, error }`, nunca lançam. */
export function gitWorktreeLockOp(
  op: "unlock" | "lock",
  path: string,
  cwd: string,
  reason?: string,
): { ok: boolean; error?: string } {
  try {
    const args = op === "unlock" ? ["worktree", "unlock", path] : ["worktree", "lock", ...(reason ? ["--reason", reason] : []), path];
    const r = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv(), timeout: GH_TIMEOUT_MS });
    return r.status === 0 ? { ok: true } : { ok: false, error: (r.stderr ?? "").trim() || `git worktree ${op} saiu com ${r.status}` };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Worktree travado que o cleanup preservou, com o motivo (vai para o relatório, #16107). */
export interface PreservedLockedWorktree {
  name: string;
  branch: string | null;
  lockReason: string | null;
  reason: string;
}

/** Tabela markdown dos travados preservados, para a seção "Worktrees preservados" do relatório. */
export function renderPreservedLockedTable(rows: PreservedLockedWorktree[]): string {
  if (rows.length === 0) return "";
  const esc = (t: string) => t.replace(/\|/g, "/");
  const lines = [
    "",
    "Travados preservados pelo cleanup (#16107):",
    "",
    "| worktree | branch | trava | motivo da preservação |",
    "|---|---|---|---|",
  ];
  for (const r of rows) {
    lines.push(`| ${r.name} | ${r.branch ?? "(detached)"} | ${esc(r.lockReason ?? "sim")} | ${esc(r.reason)} |`);
  }
  return lines.join("\n");
}

/**
 * Único caso em que pular a varredura INTEIRA continua sendo a escolha
 * certa (#7045 checklist item 3): registro de sessões ILEGÍVEL (exceção não
 * prevista em `listActiveSessions`, distinto de "diretório vazio, nenhuma
 * sessão rodando" — esse caso normal nunca pula nada). Sem saber quais
 * sessões estão ativas, não dá pra calcular `selectInUseWorktreeNames` com
 * segurança — ser conservador aqui é o lado certo do fail-soft (nunca
 * remover worktree às cegas). `confirmShared` prossegue mesmo assim, uso em
 * contexto onde o chamador já confirmou que é seguro.
 */
export function shouldSkipEntireScanForUnreadableRegistry(registryReadable: boolean, confirmShared: boolean): boolean {
  return !registryReadable && !confirmShared;
}

interface ActiveSessionsProbe {
  sessions: SessionRecord[];
  /** `false` quando `listActiveSessions` lançou ou há arquivo de sessão
   *  ilegível (#17878) — nunca quando o
   *  diretório está simplesmente vazio (isso é `sessions: []` normal). */
  readable: boolean;
}

function listActiveSessionsSafe(repoRoot: string): ActiveSessionsProbe {
  try {
    // Sem teto de idade (#17815): sessão parada há mais de 24h com o processo
    // vivo tem de entrar; a sem processo segue fora por `stale`.
    const root = requireSessionRegistryRoot(repoRoot); // #17864
    const skipped = skippedSessionFilesReason(root); // #17878
    if (skipped) console.warn(`[cleanup-merged-worktrees] ${skipped}`);
    return { sessions: annotateLiveSessions(listActiveSessions(root, Date.now(), Infinity)), readable: !skipped };
  } catch (e) {
    console.warn(
      `[cleanup-merged-worktrees] listActiveSessions lançou (registro ILEGÍVEL, tratando como indeterminado — fallback conservador): ${(e as Error).message}`,
    );
    return { sessions: [], readable: false };
  }
}

/**
 * #8792 F2 (review da PR #8797): `main()` é injetável pra cobertura de
 * integração — o defeito que este PR corrige (worktree de branch com PR
 * aberta saindo no `mergedRemovalEffective`) vive no wiring de `main()`, e
 * nenhuma função pura sozinha pode acusá-lo. `runMainWithCheckers` aceita
 * checkers `gh` falsos (sem subprocesso, sem rede) pra simular "branch
 * mergeada" + "branch com PR aberta" sem worktrees reais; `main()` chama
 * ele com os checkers reais.
 *
 * Fail-soft: qualquer checker que lançar é tratado como o lado seguro da
 * mesma forma que os checkers reais já tratam (merged→false, open→true).
 */
export function runMainWithCheckers(
  args: Record<string, string>,
  repoRoot: string,
  checkers: {
    isMerged: (branch: string) => boolean;
    hasOpenPr: (branch: string) => boolean;
    branchExistsLocally: (branch: string) => boolean;
    issueClosedAtMs: (issueNumber: number) => number | null;
    listWorktrees: () => WorktreeEntry[];
    listActiveSessions: () => ActiveSessionsProbe;
    listProcesses: () => ProcessInfo[];
    /** #17815 — opcional: cwd de processos e de sessões vivas. Sem ele o guard
     *  de diretório atual fica desligado. `main()` passa o real. */
    listCwdHolders?: () => CwdHolder[];
    /** #16587: `ignorePrBody` só vem ligado para worktree com a entrega provada. */
    isWorktreeDirty: (path: string, options?: { ignorePrBody?: boolean }) => boolean | null;
    removeWorktree: (path: string, processes: ProcessInfo[]) => GitRemovalResult;
    removeWorktreeDir: (path: string) => { dirRemoved: boolean; errors: string[] };
    findHusks: (worktreesDir: string, tracked: Set<string>) => string[];
    /** #14335 — opcional: pastas de remoção parcial (sem `.git`, fora do
     *  `git worktree list`, com arquivo real). Sem ele a varredura fica
     *  desligada (comportamento anterior). `main()` passa o real. */
    findOrphans?: (worktreesDir: string, tracked: Set<string>) => string[];
    /** #14335 — resgate antes de apagar uma pasta de remoção parcial. Sem
     *  ele, nenhuma pasta da varredura de órfãos é apagada. */
    rescueOrphan?: OrphanRescueFn;
    /** #14335 — snapshot de processos da varredura de órfãos, tirado na hora
     *  e ESTRITO: lança quando não consegue listar, e aí nenhuma pasta é
     *  apagada. Sem ele, a varredura também não apaga nada. `main()` passa
     *  `listProcessesStrict`. */
    listProcessesStrict?: () => ProcessInfo[];
    /** #11446 — opcionais: sem os dois, o seletor de worktree já enviado
     *  fica desligado (comportamento anterior). `main()` passa os reais. */
    isHeadOnRemote?: (path: string) => boolean;
    lastActivityMs?: (path: string) => number | null;
    /** #13283 — opcional: branches remotas que contêm o HEAD do worktree.
     *  Sem ele, o seletor de merge pela branch remota fica desligado. */
    remoteBranchesContainingHead?: (path: string) => string[];
    /** #15809 — opcionais: sem os dois, o seletor de unidade fechada pelo trem
     *  fica desligado (comportamento anterior). `main()` passa os reais. */
    headSha?: (path: string) => string | null;
    isTrainClosedUnit?: (branch: string, headSha: string) => boolean;
    /** #16107 — opcionais: sem `mergedPrHeadMatches`/`unlockWorktree`/`relockWorktree` (e `headSha`),
     *  a trava de subagente encerrado não é examinada (comportamento anterior: todo travado preservado). */
    mergedPrHeadMatches?: (branch: string, headSha: string) => boolean | null;
    unlockWorktree?: (path: string) => { ok: boolean; error?: string };
    relockWorktree?: (path: string, reason: string | undefined) => { ok: boolean; error?: string };
    nowMs?: number;
    /** #12457 — relógio para medir o tempo de cada remoção e o total da
     *  varredura. Injetável só para teste; default `Date.now`. */
    clock?: () => number;
  },
): PreservedLockedWorktree[] {
  const preservedLocked: PreservedLockedWorktree[] = [];
  const clock = checkers.clock ?? Date.now;
  const startedAt = clock();
  const dryRun = args["dry-run"] === "true";
  const confirmShared = args["confirm-shared"] === "true";
  // #11446: `--reclaim-open-pr` inclui no seletor de worktree já enviado as
  // branches com PR aberta. Só o guard de disco passa a flag, com o espaço
  // livre abaixo do limiar.
  const reclaimOpenPr = args["reclaim-open-pr"] === "true";
  // #7304: injetado por `.claude/hooks/inject-session-id.mjs`; ausente numa
  // invocação manual, e aí o comportamento é o de antes (nada é excluído).
  const ownSessionId = args["session-id"] ? String(args["session-id"]) : undefined;

  // Fail-soft de topo: qualquer exceção não prevista aqui é logada como
  // warning e o script sai 0 — este step nunca deve travar o encerramento
  // da sessão overnight/develop que o invoca (#4335, requisito explícito).
  try {
    const probe = checkers.listActiveSessions();
    if (shouldSkipEntireScanForUnreadableRegistry(probe.readable, confirmShared)) {
      console.warn(
        "[cleanup-merged-worktrees] registro de sessões em data/sessions/ ilegível — pulando a varredura INTEIRA de " +
          ".claude/worktrees/ por segurança (fallback conservador, #7045): sem saber quais sessões estão ativas não " +
          "dá pra decidir com segurança quais worktrees estão em uso. Rode de novo com --confirm-shared se já " +
          "confirmou que é seguro prosseguir mesmo assim.",
      );
      return preservedLocked;
    }

    // #7045: pular por-WORKTREE (não a varredura inteira) — só o worktree
    // cujo caminho aparece em touched_paths/dirty_paths de alguma sessão
    // ATIVA e não-stale (qualquer kind) fica de fora da remoção. Ver docblock
    // de `shouldSkipForSharedSession` acima pro porquê do skip global
    // anterior ter virado um no-op quase incondicional com o contínuo ativo.
    // #7304: a própria sessão não se protege de si mesma — ver docblock de
    // `selectInUseWorktreeNames`.
    const inUseNames = selectInUseWorktreeNames(probe.sessions, ownSessionId);

    // #7650 fatia 1: varre TODOS os worktrees do repo (dentro ou fora de
    // `.claude/worktrees/`), excluindo só o principal — ver docblock do
    // topo do arquivo.
    const all = checkers.listWorktrees();
    // #17815: worktree que é o diretório atual de alguém sai antes de tudo,
    // travado ou não, seja qual for o heartbeat.
    const cwdHolders = checkers.listCwdHolders?.() ?? [];
    const candidatesAll = excludeMainWorktree(all).filter((e) => {
      const holder = findCwdHolder(e.path, cwdHolders);
      if (holder) {
        console.log(
          `[cleanup-merged-worktrees] worktree PRESERVADO (#17815): ${worktreeNameFromPath(e.path)} — ${describeCwdHolder(holder)}.`,
        );
      }
      return !holder;
    });
    const isInUse = (e: WorktreeEntry) =>
      inUseNames.names.has(worktreeNameFromPath(e.path)) || (e.branch !== null && inUseNames.branches.has(e.branch));
    const inUse = candidatesAll.filter(isInUse);
    // #7048: worktree `locked` (git worktree lock — pinado a um agent ativo)
    // é excluído independentemente de aparecer em `inUse` — cobre a janela
    // antes do primeiro `touched_paths` do agent chegar ao session-registry.
    const locked = candidatesAll.filter((e) => e.locked && !isInUse(e));
    const candidates = filterOutLockedWorktrees(filterOutInUseWorktrees(candidatesAll, inUseNames));

    if (inUse.length > 0) {
      console.log(
        `[cleanup-merged-worktrees] ${inUse.length} worktree(s) em uso por sessão ativa — preservados sem checar ` +
          `merge/staleness (#7045): ${inUse.map((e) => worktreeNameFromPath(e.path)).join(", ")}.`,
      );
    }

    // #16107: a trava do harness (`claude agent ...`) sobra depois que o subagente termina. Só sai
    // com a entrega provada (ver `classifyLockedWorktree`); sem os checkers opcionais, nada é examinado.
    const lockedReleased: WorktreeEntry[] = [];
    const canExamineLocked = !!(checkers.headSha && checkers.mergedPrHeadMatches && checkers.unlockWorktree && checkers.relockWorktree);
    for (const e of locked) {
      const decision: LockedWorktreeDecision = canExamineLocked
        ? classifyLockedWorktree(e, {
            // #16587: a liberação exige entrega provada, então o pr-body não segura.
            isDirty: (path) => checkers.isWorktreeDirty(path, { ignorePrBody: true }),
            headSha: checkers.headSha!,
            hasOpenPr: checkers.hasOpenPr,
            mergedPrHeadMatches: checkers.mergedPrHeadMatches!,
            isTrainClosedUnit: checkers.isTrainClosedUnit ?? (() => false),
          })
        : { release: false, reason: "exame das travas de subagente desligado neste modo" };
      if (decision.release) {
        lockedReleased.push(e);
      } else {
        preservedLocked.push({
          name: worktreeNameFromPath(e.path),
          branch: e.branch,
          lockReason: e.lockReason ?? null,
          reason: decision.reason,
        });
        console.log(
          `[cleanup-merged-worktrees] worktree locked PRESERVADO (#7048, #16107): ${worktreeNameFromPath(e.path)} — ${decision.reason}.`,
        );
      }
    }

    // #14335: cascas (#8209) e pastas de remoção parcial são varridas também
    // quando não há worktree elegível — antes o `return` de "nada a fazer"
    // pulava as duas varreduras.
    const sweepLeftoverDirs = (): void => {
      // #8209: varredura de CASCAS — diretórios sob `.claude/worktrees/` que
      // sobraram de um `git worktree remove` anterior que não conseguiu
      // apagar o diretório por causa de junction/symlink (Windows), e por
      // isso não são mais listados por `git worktree list` (a checagem acima
      // parte dele). Exclui explicitamente qualquer path que `git worktree
      // list` AINDA reconheça (`all`, antes de `excludeMainWorktree`) — nunca
      // trata um worktree vivo como casca. Diretório com arquivo real (não
      // husk, ex: cópia manual do repo) só é reportado, nunca apagado.
      const worktreesDir = join(repoRoot, ".claude", "worktrees");
      const stillTrackedPaths = new Set(all.map((e) => e.path));
      const husks = checkers.findHusks(worktreesDir, stillTrackedPaths).filter((p) => !findCwdHolder(p, cwdHolders));
      if (husks.length > 0) {
        if (dryRun) {
          console.log(
            `[cleanup-merged-worktrees] (dry-run) ${husks.length} casca(s) de worktree (#8209) seriam removidas: ${husks.join(", ")}.`,
          );
        } else {
          let huskRemoved = 0;
          for (const husk of husks) {
            const result = checkers.removeWorktreeDir(husk);
            if (result.dirRemoved) {
              huskRemoved++;
              console.log(`[cleanup-merged-worktrees] casca removida (#8209): ${husk}`);
            } else {
              console.warn(`[cleanup-merged-worktrees] falha ao remover casca ${husk}: ${result.errors.join("; ")}`);
            }
          }
          console.log(`[cleanup-merged-worktrees] varredura de cascas (#8209): ${huskRemoved}/${husks.length} removida(s).`);
        }
      }

      // #14335: pastas de remoção PARCIAL — `git worktree remove` que parou no
      // meio (no Windows, arquivo travado por processo vivo: "Invalid
      // argument") depois de já ter apagado o `.git` e desregistrado o
      // worktree. Ficam com arquivo real, então não são cascas, e nenhum
      // seletor acima as vê. Pasta que um processo vivo ainda referencia fica
      // para a próxima rodada, com o PID no aviso (matar é decisão de quem lê).
      const orphans = (checkers.findOrphans ? checkers.findOrphans(worktreesDir, stillTrackedPaths) : []).filter(
        (p) => !findCwdHolder(p, cwdHolders),
      );
      if (orphans.length > 0) {
        if (dryRun) {
          console.log(
            `[cleanup-merged-worktrees] (dry-run) ${orphans.length} pasta(s) de remoção parcial (#14335) seriam removidas: ${orphans.join(", ")}.`,
          );
        } else {
          let orphanRemoved = 0;
          // Snapshot NOVO e estrito, um por varredura (nunca o fail-soft do
          // guard antes do git): não conseguir listar preserva todas.
          let liveProcesses: ProcessInfo[] | null = null;
          let listError: string | null = null;
          if (checkers.listProcessesStrict) {
            try {
              liveProcesses = checkers.listProcessesStrict();
            } catch (e) {
              listError = `não deu para listar processos (${(e as Error).message})`;
            }
          } else {
            listError = "sem listagem estrita de processos configurada";
          }
          for (const orphan of orphans) {
            if (!checkers.rescueOrphan || liveProcesses === null) {
              console.warn(
                `[cleanup-merged-worktrees] pasta de remoção parcial preservada (#14335): ${orphan} — ` +
                  `${!checkers.rescueOrphan ? "sem resgate configurado" : listError}, nada é apagado.`,
              );
              continue;
            }
            const snapshot = liveProcesses;
            const result = cleanupPartialRemovalLeftover(orphan, {
              getLiveProcesses: () => snapshot,
              rescue: checkers.rescueOrphan,
              removeDir: checkers.removeWorktreeDir,
            });
            if (result.ok) {
              orphanRemoved++;
              console.log(
                `[cleanup-merged-worktrees] pasta de remoção parcial removida (#14335): ${orphan}` +
                  ` (${describeRescue(result.rescueDir, result.rescued)})`,
              );
            } else {
              console.warn(`[cleanup-merged-worktrees] pasta de remoção parcial preservada (#14335): ${orphan} — ${result.error}`);
            }
          }
          console.log(
            `[cleanup-merged-worktrees] varredura de remoção parcial (#14335): ${orphanRemoved}/${orphans.length} removida(s).`,
          );
        }
      }
    };

    if (candidates.length === 0 && lockedReleased.length === 0) {
      console.log("[cleanup-merged-worktrees] nenhum worktree elegível — nada a fazer.");
      sweepLeftoverDirs();
      return preservedLocked;
    }

    const mergedRemoval = selectMergedForRemoval(candidates, checkers.isMerged);
    // #8792: um worktree cuja branch tem PR mergeada MAS também PR aberta
    // (reuso de branch) é trabalho vivo — preserva. Ver docblock de
    // `filterOutWorktreesWithOpenPr`.
    const mergedOpenPrSkipped = filterOutWorktreesWithOpenPr(mergedRemoval, checkers.hasOpenPr);
    // #13283: branch local com outro nome que a da PR (fixer que envia com
    // refspec) — confere o merge pelas branches remotas que contêm o HEAD.
    // Os preservados por PR aberta (#8792) não voltam por aqui.
    const mergedViaRemoteRemoval = checkers.remoteBranchesContainingHead
      ? selectMergedViaRemoteForRemoval(
          candidates,
          [...mergedRemoval],
          checkers.remoteBranchesContainingHead,
          checkers.isMerged,
          checkers.hasOpenPr,
        )
      : [];
    const mergedRemovalEffective = [...mergedOpenPrSkipped.kept, ...mergedViaRemoteRemoval];
    const orphanedStaleRemoval = selectOrphanedForStaleRemoval(
      candidates,
      mergedRemovalEffective,
      checkers.branchExistsLocally,
      (path) => getWorktreeMtimeMsSafe(path),
      checkers.nowMs ?? Date.now(),
    );
    // #7650 fatia 2: branch local viva referenciando issue já FECHADA e sem
    // PR aberta — ver docblock do topo do arquivo, "Extensão #7650 fatia 2".
    const abandonedRemoval = selectAbandonedForRemoval(
      candidates,
      [...mergedRemovalEffective, ...orphanedStaleRemoval],
      checkers.issueClosedAtMs,
      checkers.hasOpenPr,
      checkers.nowMs ?? Date.now(),
    );
    // #11446: worktree com HEAD inteiro no remoto e parado há >= 3h — ver
    // docblock de `selectPushedCleanForRemoval`.
    const pushedCleanRemoval =
      checkers.isHeadOnRemote && checkers.lastActivityMs
        ? selectPushedCleanForRemoval(
            candidates,
            [...mergedRemovalEffective, ...orphanedStaleRemoval, ...abandonedRemoval],
            checkers.isHeadOnRemote,
            checkers.lastActivityMs,
            checkers.hasOpenPr,
            checkers.nowMs ?? Date.now(),
            // #11458: no modo normal, só worktree de rodada autônoma.
            { includeOpenPr: reclaimOpenPr, autonomousOnly: !reclaimOpenPr },
          )
        : [];
    // #15809: unidade que o trem fechou e cuja branch remota ele apagou (#15729) — ver
    // docblock de `selectTrainClosedForRemoval`.
    const trainClosedRemoval =
      checkers.headSha && checkers.isTrainClosedUnit
        ? selectTrainClosedForRemoval(
            candidates,
            [...mergedRemovalEffective, ...orphanedStaleRemoval, ...abandonedRemoval, ...pushedCleanRemoval],
            checkers.headSha,
            checkers.isTrainClosedUnit,
            checkers.hasOpenPr,
          )
        : [];
    // #7304: último filtro, depois de toda a elegibilidade por histórico —
    // worktree com trabalho não-commitado nunca é removido, mesmo com branch
    // mergeada, mesmo órfão+stale, mesmo abandonado, mesmo já enviado
    // (#11446). Ver docblock de `filterOutDirtyWorktrees`.
    const eligible = [...mergedRemovalEffective, ...orphanedStaleRemoval, ...abandonedRemoval, ...pushedCleanRemoval, ...trainClosedRemoval, ...lockedReleased];
    // #16587: o pr-body esquecido só é ignorado com a entrega provada. Os demais
    // seletores preservam (o autor pode ter morrido antes do `gh pr create`). A
    // unidade fechada pelo trem que outro seletor pegou primeiro é conferida aqui.
    const delivered = new Set([...mergedRemovalEffective, ...trainClosedRemoval, ...lockedReleased].map((e) => e.path));
    const isTrainClosed = (e: WorktreeEntry): boolean =>
      !!(checkers.headSha && checkers.isTrainClosedUnit) &&
      selectTrainClosedForRemoval([e], [], checkers.headSha, checkers.isTrainClosedUnit, checkers.hasOpenPr).length > 0;
    const { kept: toRemove, skipped: dirtySkipped } = filterOutDirtyWorktrees(eligible, (path) => {
      const dirty = checkers.isWorktreeDirty(path);
      if (dirty !== true) return dirty;
      const entry = eligible.find((e) => e.path === path)!;
      if (!delivered.has(path) && !isTrainClosed(entry)) return true;
      return checkers.isWorktreeDirty(path, { ignorePrBody: true });
    });

    console.log(
      `[cleanup-merged-worktrees] ${candidates.length} worktree(s) encontrados, ` +
        `${mergedRemovalEffective.length} com PR mergeada confirmada (sem PR aberta, #8792; ` +
        `${mergedViaRemoteRemoval.length} pela branch remota que contém o HEAD, #13283), ` +
        `${mergedOpenPrSkipped.skipped.length} com PR mergeada MAS PR aberta na branch (preservados, #8792), ` +
        `${orphanedStaleRemoval.length} órfão(s) parado(s) há mais de 7 dias (#5418), ` +
        `${abandonedRemoval.length} abandonado(s) — issue fechada há mais de 14 dias (#7650), ` +
        `${pushedCleanRemoval.length} já enviado(s) — HEAD no remoto, parado há 3h ou mais` +
        `${reclaimOpenPr ? ", incluindo PR aberta e qualquer branch" : ", só worktree-agent-*/overnight/* (#11458)"} (#11446), ` +
        `${trainClosedRemoval.length} unidade(s) fechada(s) pelo trem, HEAD == head da PR (#15809), ` +
        `${lockedReleased.length} travado(s) por subagente encerrado, entrega provada (#16107).`,
    );

    if (mergedOpenPrSkipped.skipped.length > 0) {
      console.log(
        `[cleanup-merged-worktrees] ${mergedOpenPrSkipped.skipped.length} worktree(s) PRESERVADO(s) por ` +
          `ter PR aberta na branch além da mergeada (#8792 — reuso de branch): ` +
          `${mergedOpenPrSkipped.skipped.map((e) => worktreeNameFromPath(e.path)).join(", ")}.`,
      );
    }

    if (dirtySkipped.length > 0) {
      console.log(
        `[cleanup-merged-worktrees] ${dirtySkipped.length} worktree(s) elegível(is) PRESERVADO(s) por ter trabalho ` +
          `não-commitado (#7304) — commite ou descarte à mão antes de limpar: ` +
          `${dirtySkipped.map((e) => worktreeNameFromPath(e.path)).join(", ")}. ` +
          `Triagem (idade, PR, resgate em patch): npx tsx scripts/triage-preserved-worktrees.ts (#12374).`,
      );
    }

    let removed = 0;
    let failed = 0;
    // #8661: um snapshot só de `ps` reusado por TODA a iteração — cada
    // `removeWorktreeSafe` filtra este mesmo snapshot pelo path dele, em vez
    // de rodar `ps` de novo por worktree (o snapshot representar um instante
    // um pouco anterior ao de cada remoção individual é aceitável: o pior
    // caso é um FALSO NEGATIVO raríssimo — processo que nasceu depois do
    // snapshot — não um falso positivo, e a rede de segurança pra esse
    // residual é o sweep dedicado, `scripts/orphaned-test-process-sweep.ts`).
    const liveProcessSnapshot: ProcessInfo[] = dryRun ? [] : checkers.listProcesses();
    const removeLoopStartedAt = clock();
    for (const entry of toRemove) {
      const reason = lockedReleased.includes(entry)
        ? "trava de subagente encerrado, entrega provada (#16107)"
        : mergedViaRemoteRemoval.includes(entry)
        ? "HEAD em branch remota mergeada (#13283)"
        : mergedRemovalEffective.includes(entry)
          ? "branch mergeada"
          : orphanedStaleRemoval.includes(entry)
            ? "órfão + stale (#5418)"
            : abandonedRemoval.includes(entry)
              ? "abandonado + issue fechada (#7650)"
              : trainClosedRemoval.includes(entry)
                ? "unidade fechada pelo trem de merge (#15809)"
                : "já enviado + parado há 3h (#11446)";
      if (dryRun) {
        const own = listOwnDataFiles(entry.path);
        if (own.length > 0) {
          console.log(`[cleanup-merged-worktrees] (dry-run) ${entry.path} tem ${citeOwnDataFiles(own)} (#17815).`);
        }
        console.log(
          `[cleanup-merged-worktrees] (dry-run) ${lockedReleased.includes(entry) ? "destravaria e " : ""}removeria: ${entry.path} (branch ${entry.branch}, motivo: ${reason})`,
        );
        continue;
      }
      const removeStartedAt = clock();
      const wasLocked = lockedReleased.includes(entry);
      if (wasLocked) {
        // #16107: destrava só agora, depois de todos os filtros; falha de unlock preserva.
        const unlock = checkers.unlockWorktree!(entry.path);
        if (!unlock.ok) {
          failed++;
          console.warn(`[cleanup-merged-worktrees] unlock falhou, ${entry.path} preservado (#16107): ${unlock.error ?? "motivo não informado"}`);
          preservedLocked.push({
            name: worktreeNameFromPath(entry.path),
            branch: entry.branch,
            lockReason: entry.lockReason ?? null,
            reason: `unlock falhou: ${unlock.error ?? "motivo não informado"}`,
          });
          continue;
        }
      }
      let result: GitRemovalResult;
      try {
        result = checkers.removeWorktree(entry.path, liveProcessSnapshot);
      } catch (e) {
        // #12457: uma remoção que lança não derruba as seguintes.
        result = { ok: false, error: `removeWorktree lançou: ${(e as Error).message}` };
      }
      if (wasLocked && !result.ok) {
        // Devolve a trava original: destravado e vivo ficaria elegível ao próximo cleanup comum.
        if (existsSync(entry.path)) {
          const relock = checkers.relockWorktree!(entry.path, entry.lockReason);
          if (!relock.ok) console.warn(`[cleanup-merged-worktrees] ATENÇÃO: não deu para restaurar a trava de ${entry.path}: ${relock.error ?? "?"}`);
        }
        preservedLocked.push({
          name: worktreeNameFromPath(entry.path),
          branch: entry.branch,
          lockReason: entry.lockReason ?? null,
          reason: `remoção falhou: ${result.error ?? "motivo não informado"}`,
        });
      }
      const took = formatSeconds(clock() - removeStartedAt);
      if (result.ok) {
        removed++;
        console.log(
          `[cleanup-merged-worktrees] removido: ${entry.path} (branch ${entry.branch}, motivo: ${reason}, ${took})` +
            describeRemovalOutcome(result),
        );
      } else {
        failed++;
        console.warn(
          `[cleanup-merged-worktrees] falha ao remover ${entry.path} (${took}): ${result.error ?? "motivo não informado"}`,
        );
      }
    }

    if (!dryRun) {
      console.log(
        `[cleanup-merged-worktrees] fim: ${removed} removido(s), ${failed} falha(s) em ${formatSeconds(clock() - removeLoopStartedAt)}.`,
      );
    }

    sweepLeftoverDirs();
  } catch (e) {
    console.warn(`[cleanup-merged-worktrees] erro inesperado, pulando cleanup (fail-soft): ${(e as Error).message}`);
  } finally {
    // #12457: tempo total sempre visível, inclusive nas saídas antecipadas.
    console.log(`[cleanup-merged-worktrees] tempo total: ${formatSeconds(clock() - startedAt)}.`);
  }
  return preservedLocked;
}

/** #17443: recusa `--help` e flag desconhecida antes de qualquer remoção. */
const CLI_SPEC: CliSpec = {
  script: "scripts/cleanup-merged-worktrees.ts",
  booleans: ["dry-run", "confirm-shared", "reclaim-open-pr"],
  values: ["root", "session-id", "report"],
  usage: [
    "uso: npx tsx scripts/cleanup-merged-worktrees.ts [--dry-run] [--root <repo>] [--confirm-shared]",
    "       [--session-id <id>] [--reclaim-open-pr] [--report <report.md>] [--help | -h]",
    "Sem --dry-run REMOVE worktrees.",
  ].join("\n"),
};

/**
 * `main()` real — despacha `runMainWithCheckers` com os checkers `gh`/`git`
 * reais. Mantém o mesmo contrato de saída/fail-soft que o `main()` original.
 */
function main(): void {
  const exit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (exit !== null) {
    process.exitCode = exit;
    return;
  }
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = args.root ? resolve(String(args.root)) : ROOT;
  const preservedLocked = runCleanupWithRealCheckers(args, repoRoot);
  // #15004: a triagem somente leitura dos preservados era um 2º comando da
  // Fase 2 e ficou sem rodar; agora sai junto, inclusive quando a varredura é
  // pulada. Só na CLI (o disk-guard usa `runCleanupWithRealCheckers`) e nunca
  // com `--discard`. Import dinâmico: o módulo da triagem importa este.
  const sessionId = args["session-id"];
  // #15651: `--report <report.md>` grava a tabela dos preservados no relatório
  // da rodada (seção `## Worktrees preservados`, idempotente, fail-soft).
  const reportPath = resolveReportArg(args.report);
  if (args.report !== undefined && reportPath === undefined) {
    console.warn("[cleanup-merged-worktrees] aviso: --report sem caminho; seção de preservados não gravada.");
  }
  import("./triage-preserved-worktrees.ts")
    .then((t) => {
      const code = t.runTriageWithReport(
        sessionId ? { "session-id": sessionId } : {},
        repoRoot,
        t.realTriageDeps(repoRoot),
        reportPath,
        undefined,
        renderPreservedLockedTable(preservedLocked), // #16107
      );
      if (code !== 0) console.warn("[cleanup-merged-worktrees] aviso: triagem dos preservados falhou.");
    })
    .catch((e) => console.warn(`[cleanup-merged-worktrees] aviso: triagem dos preservados falhou: ${(e as Error).message}`));
}

/**
 * #15651 — caminho do `--report`. `parseArgsWithTrueDefault` dá `"true"` à
 * flag sem valor: isso não é caminho, vira `undefined` (o chamador avisa).
 * Relativo resolve contra o checkout principal visto de `cwd` (#18113): o
 * relatório mora em `data/`, que um worktree vinculado não tem.
 */
export function resolveReportArg(value: string | undefined, cwd: string = process.cwd()): string | undefined {
  if (value === undefined || value === "true" || value.trim() === "") return undefined;
  return resolveAgainstMainCheckout(value, cwd);
}

/**
 * #11446 — a varredura com os checkers reais, exportada para o guard de disco
 * (`scripts/check-disk-space-guard.ts`) rodar a limpeza no mesmo processo.
 */
export function runCleanupWithRealCheckers(args: Record<string, string>, repoRoot: string): PreservedLockedWorktree[] {
  return runMainWithCheckers(args, repoRoot, buildRealCheckers(repoRoot));
}

/** #14335: sufixo de log de uma remoção que caiu na limpeza da remoção parcial (destino do resgate). */
export function describeRemovalOutcome(result: GitRemovalResult): string {
  if (result.outcome !== "partial-cleaned") return "";
  return `; remoção parcial limpa (#14335), ${describeRescue(result.rescueDir, result.rescued)}`;
}

/** Checkers reais de `runCleanupWithRealCheckers`, exportados para o teste fixar a fiação (#14335). */
export function buildRealCheckers(repoRoot: string): Parameters<typeof runMainWithCheckers>[2] {
  const rescue = makeOrphanRescuer(resolveMainCheckoutRoot(repoRoot)); // #14335, #17864
  return {
    isHeadOnRemote: (path) => isHeadOnRemoteSafe(path),
    lastActivityMs: (path) => getWorktreeLastActivityMsSafe(path),
    remoteBranchesContainingHead: (path) => remoteBranchesContainingHeadSafe(path),
    headSha: (path) => getWorktreeHeadShaSafe(path), // #15809
    isTrainClosedUnit: makeTrainClosedUnitChecker(repoRoot), // #15809
    mergedPrHeadMatches: (branch, sha) => checkMergedPrHeadMatchesViaGh(branch, sha, repoRoot), // #16107
    unlockWorktree: (path) => gitWorktreeLockOp("unlock", path, repoRoot),
    relockWorktree: (path, reason) => gitWorktreeLockOp("lock", path, repoRoot, reason),
    isMerged: (branch) => checkBranchMergedViaGh(branch, repoRoot),
    hasOpenPr: (branch) => checkBranchHasOpenPrViaGh(branch, repoRoot),
    branchExistsLocally: (branch) => checkBranchExistsLocally(branch, repoRoot),
    issueClosedAtMs: (issueNumber) => getIssueClosedAtMsViaGh(issueNumber, repoRoot),
    listWorktrees: () => listWorktreesSafe(repoRoot),
    listActiveSessions: () => listActiveSessionsSafe(repoRoot),
    listCwdHolders: () => listCwdHolders(), // #17815
    listProcesses: listProcessesForWorktreeGuard, // fail-soft: guard antes do git (#8661)
    listProcessesStrict, // #14335: varredura de órfãos
    isWorktreeDirty: (path, options) => isWorktreeDirtySafe(path, options),
    removeWorktree: (path, processes) => removeWorktreeSafe(path, repoRoot, processes, { rescue }),
    removeWorktreeDir: (path) => removeWorktreeDirSafely(path),
    findHusks: (worktreesDir, tracked) => findWorktreeHusks(worktreesDir, tracked),
    findOrphans: (worktreesDir, tracked) => findPartialRemovalOrphans(worktreesDir, tracked),
    rescueOrphan: rescue,
  };
}

if (isMainModule(import.meta.url)) {
  main();
}
