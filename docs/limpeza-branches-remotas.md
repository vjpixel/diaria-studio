# Limpeza de branches remotas (#15729)

Em 15/12/2026 o repo tinha 3.249 branches remotas: o merge é squash e não usa
`--delete-branch`, `delete_branch_on_merge` está desligado, e a task
`Diaria-Branch-Cleanup` (#6802) só apaga branch LOCAL. Branch velha no remoto
também faz uma 2ª PR com o mesmo nome abrir no commit antigo (#11566).

Três peças, na ordem em que o editor as aciona:

1. **Trem de merge (código, já neste PR).** Quando `mergeTrainBatch` fecha a PR
   original de uma unidade como incluída no PR-trem, apaga também a branch dela
   (`deleteTrainUnitBranch`, `scripts/lib/merge-train-branch-delete.ts`).
   Best-effort e fail-closed: só apaga com a PR `CLOSED`, do próprio repo, sem
   outra PR aberta no mesmo nome, fora das branches protegidas, com o comentário
   de fechamento gravado, e com `--force-with-lease` no SHA da PR. O lease sozinho
   não basta (usa o head lido no fechamento): o trem registra o SHA de
   `FETCH_HEAD` que integrou de cada PR e só apaga se o head relido for IGUAL a
   ele e ancestral do head do PR-trem (compare da API). Unidade que andou depois
   da integração, SHA não registrado ou compare não verificável: a branch fica e
   o motivo vai nos avisos do lote (`detail` do relatório), não só no log.
2. **Limpeza única do acumulado:** `scripts/cleanup-merged-branches.ts`.
3. **`delete_branch_on_merge` no GitHub:** resolve as próximas mergeadas fora do
   trem (merge solo, merge manual).

## 1. Limpeza única (ação do editor)

O script decide pelo ESTADO DA PR, nunca por ancestralidade, com uma consulta
paginada de todas as PRs (não uma por branch). Dry-run é o padrão.

```
npx tsx scripts/cleanup-merged-branches.ts --report-file <caminho-fora-do-repo>.json
```

Mostra, por categoria: a apagar (mergeadas; fechadas pelo trem) e as que ficam,
cada uma com o motivo (PR aberta, protegida, commit novo depois da PR, fechada
sem merge, sem PR). `--report-file` grava a lista inteira com SHA e motivo.
Conferir o resumo e uma amostra antes de apagar.

```
npx tsx scripts/cleanup-merged-branches.ts --push
```

Apaga em lotes de 20 refs por `git push`, com pausa de 2 s entre lotes e teto de
500 por execução (`--batch-size`, `--pause-ms`, `--max-delete`). Com ~2.600
candidatas, rode `--push` até o resumo mostrar `0 adiada(s)`. Cada ref leva
`--force-with-lease` no SHA lido: branch que andou depois da consulta não é
apagada.

O que nunca é apagado: branch com PR aberta (inclusive nome reaproveitado de uma
PR antiga mergeada), `master`/`main`, a branch padrão e as protegidas (lidas do
GitHub; sem essa leitura o `--push` recusa), branch cujo tip não é o head da PR
mergeada (commit novo = trabalho não mergeado), PR de fork. PR fechada SEM
merge e sem a marca do trem, e branch sem PR, só aparecem no relatório (decisão
do #4706: pode ser o único registro de um trabalho suspenso).

Branches antigas do trem: a PR original fechada leva o comentário "Mergeado via
trem de merge (#6300) — PR-trem #N ...". Esse texto (`TRAIN_CLOSED_MARKER`) é a
marca que torna a branch candidata, com duas condições (repo público, qualquer
conta comenta):

- o comentário é da conta do trem (padrão: a conta autenticada no `gh`;
  `--train-author a,b` troca) e a marca está no INÍCIO do corpo. Sem conta
  conhecida, a categoria fica desligada;
- ancestralidade: o tip da branch tem de ser ancestral do head do PR-trem `#N`
  citado no comentário (compare da API). O `headRefOid` da PR fechada pode ter
  andado entre a integração e o `gh pr close` (ex.: um fixer), então só "o tip
  é o head da PR" não prova que o commit entrou no master. O PR-trem também tem
  de estar MERGEADO (`state === "MERGED"` e `mergedAt` presente, lidos na mesma
  `gh pr view`): aberto ou fechado sem merge, o código não está no master. Sem a
  prova (PR-trem ilegível ou não mergeado, compare falhou, não ancestral) a branch fica, categoria
  `train-unverified` no relatório.

`isCrossRepository` ausente na PR conta como fork (não apaga). O `git push` em
lote é `--atomic`; se falhar, a retentativa é branch a branch e "remote ref does
not exist" vale como já apagada.

`--no-train-closed` devolve a categoria ao relatório.

Prefixos cobertos por padrão: `overnight/`, `continuo/`, `develop/`, `fix/`,
`site/`, `site-publish/`, `feat/`, `chore/` (`--prefix a/,b/` troca a lista).
Restaurar uma apagada: botão "Restore branch" na PR mergeada.

## 2. Ligar `delete_branch_on_merge` (ação do editor)

GitHub, repo `vjpixel/diaria-studio`: Settings, General, Pull Requests,
"Automatically delete head branches". Equivalente por CLI:
`gh repo edit vjpixel/diaria-studio --delete-branch-on-merge`.

Isto apaga no servidor, depois do merge. NÃO é o `gh pr merge --delete-branch`:
aquele também apaga a branch LOCAL e troca o checkout (por isso o repo evita a
flag, `publish-edition-site-page.ts`, `gh-pr-safe-edit.ts`); a configuração do
repo não toca nenhum checkout.

## 3. Verificação: nenhum fluxo lê a branch remota depois do merge

Conferido no código em 15/12/2026 (`git grep` por `fetch origin <branch>`,
`origin/<branch>`, `ls-remote`, `--head`, `headRefName`, e leitura dos
workflows). Nada depende da branch existir depois que a PR foi mergeada:

- **Trem de merge** (`scripts/lib/merge-train-live.ts`): o único `git fetch
  origin <branch-da-PR>` é `buildIntegrationBranch`, ANTES do merge. PR já
  mergeada com a branch apagada (merge à mão com `--delete-branch`) é tratada
  antes desse fetch (`mergedOutside`, #13684), terminal ok. Depois do merge só
  se fala em PR por número.
- **Site** (`scripts/publish-edition-site-page.ts`): a branch é
  `site-publish/{slug}`. O estado vem de `gh pr list --head ... --state merged`
  e `gh pr view` (API, não a branch). `dropStaleTrackingRef` já trata remoto
  ausente (#10266), e o `git fetch` é só de `master`. Republicar depois do merge
  recria a branch por `push --force-with-lease` (com a ref de tracking
  limpa).
- **Workflows** (`.github/workflows/*`): só `regen-home.yml` e
  `weekly-bug-heatmap.yml` criam branch e já mergeiam com `--delete-branch`;
  o `regen-home.yml` não tem job de deploy, e ao fechar PR antiga da home
  também apaga a branch dela. O merge é um push em master, que dispara o
  `deploy-site.yml` (`github.ref_name`).
- **Scripts de estado de PR** (`check-pr-terminal-state`, `plan-record-merge`,
  `session-close-check`, `bot-pr`): usam `headRefName`/`--head` vindos da API
  de PRs, não leem a ref remota.
- **`check-fixer-pushed.ts`** faz `git fetch origin <branch>`, mas para PR
  ABERTA em correção (o fixer ainda empurra); nunca roda em PR mergeada.
- **Worktrees das unidades** (#15809): `cleanup-merged-worktrees.ts` reconhecia o
  worktree de uma unidade pela branch remota (PR mergeada, HEAD contido no remoto),
  e a deleção do #15729 a tira. O seletor `selectTrainClosedForRemoval` recupera o
  caso pelo mesmo critério `train-closed` da limpeza de branches: PR fechada com o
  comentário-marcador do trem, head da PR == HEAD do worktree, PR-trem mergeado e
  HEAD ancestral dele. Commit novo no worktree, PR aberta no nome ou qualquer
  dúvida preservam (o guard de sujeira segue como último filtro).
- **Base de PR empilhada** (#15816): a branch que é `baseRefName` de uma PR ABERTA
  não é apagada (categoria `base-of-open`, no cleanup em lote e no trem); apagá-la
  por `git push :ref` fecha a PR dependente. Uma recusa `(stale info)` do
  `--force-with-lease` só conta como "já apagada" com `git ls-remote` provando a
  ref ausente.
- **`branch-cleanup.ts`** (#6802) limpa só branch local, e já usa o estado da
  PR (`gh pr list --state all`), com a mesma lógica de squash.

Risco residual aceito: quem rodar `git fetch origin <branch>` à mão numa PR já
mergeada recebe "couldn't find remote ref"; a PR guarda o diff e o botão
Restore.
