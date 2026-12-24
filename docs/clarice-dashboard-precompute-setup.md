# Precompute do dashboard clarice-dashboard, 11:00 e 20:00 BRT (Diaria-Clarice-Dashboard-Precompute e -Noite)

Issues: [#5217](https://github.com/vjpixel/diaria-studio/issues/5217), [#5216](https://github.com/vjpixel/diaria-studio/issues/5216), [#15350](https://github.com/vjpixel/diaria-studio/issues/15350).

**Cadência desde o #15350 (12/12/2026):** só às 11:00 e às 20:00 BRT, por decisão do editor. Era horária (24×/dia) desde o #5217. O painel `/painel/clarice` abre com o retrato das 11h ou das 20h; o "Atualizar agora" (`?fresh=1`) segue buscando ao vivo. São duas entradas `daily` no registro, `Diaria-Clarice-Dashboard-Precompute` (11:00, log `data/clarice-dashboard/.precompute.log`) e `Diaria-Clarice-Dashboard-Precompute-Noite` (20:00, log `data/clarice-dashboard/.precompute-noite.log`), com o mesmo script. O schema só aceita um horário por `daily`, e o par `Diaria-Clarice-Novos`/`-Novos-Tarde` já fazia assim; o motivo completo está no comentário da entrada em `scripts/lib/scheduled-tasks-table.ts`.

## O problema (causa raiz — cache órfão, não rate-limit)

`workers/brevo-dashboard` (o dashboard `clarice-dashboard`) serve `dash:lastgood:campaigns` como fallback quando a Brevo entra em rate-limit ou sai do ar (#2733/#4251). Esse KV é **write-through**: gravado a cada `GET /` bem-sucedido fora de `?fresh=1` — mas até esta unidade, **nada reabastecia esse KV entre visitas humanas**. O Cron Trigger que fazia isso foi removido de propósito (#3553/#3639 — "a dashboard não deve mais se atualizar sozinha, só no reload"), e o clique em "Atualizar agora" (`?fresh=1`) faz fetch ao vivo mas **nunca persiste** (o gate `!isFresh` em `buildDashboardResponse` existe desde o #3079).

Achado ao vivo (13/08/2026): `dash:lastgood:campaigns` estava parado desde 16/07/2026 — mais de 4 semanas sem write. Sem um visitante humano regular carregando a página fora de `?fresh=1`, o fallback de rate-limit degrada pra um snapshot cada vez mais velho, exatamente o cenário que o #2733/#4251 existem pra evitar.

## Por que isso NÃO contraria a decisão do #3553

5 das 6 chaves de KV do painel já são mantidas quentes por job externo agendado (`Diaria-Clarice-Sync`, `Diaria-Clarice-Cohorts-Crawl`, `Diaria-Postmaster-Spam-Sync`, pushes próprios) — só `dash:lastgood:campaigns` não tinha zelador. O editor já abençoou esse padrão na própria #3553: "o push local das 03:40 permanece. O 'não atualizar sozinha' se refere só ao Cron Trigger do Worker". Este script é exatamente esse tipo de push **externo** ao Worker — não reintroduz o Cron Trigger dentro dele.

## O que a task faz

`scripts/clarice-dashboard-precompute.ts` bate `GET https://clarice-dashboard.diaria.workers.dev/` (**sem** `?fresh=1`), autenticado via `Authorization: Bearer <CLARICE_DASHBOARD_AUTH_TOKEN>`. A rota `/` roda o **mesmo caminho de código** que uma visita humana normal (`buildDashboardResponse` → `fetchRecentCampaigns` etc.) — o script não duplica nenhuma lógica de fetch, só aciona o caminho que já existe. Fora de `?fresh=1`, a request é tratada como `!isFresh` e passa pelo write-through de `dash:lastgood:campaigns`, que desde o #5216 é **gated por hash de conteúdo** (`dash:lastgood:campaigns:hash`, djb2) — só grava de fato quando `{ campaigns, scheduled, campaignsLimit }` mudou desde o último write bem-sucedido, então uma execução com o conteúdo estável não vira escrita (o gate foi pensado para as 24 execuções/dia da cadência horária; com 2/dia segue valendo).

## Auth: reusa o AUTH_TOKEN existente — trade-off aceito

Decisão do editor (13/08/2026): **nenhum secret novo**. O Worker já expõe `AUTH_TOKEN` (secret, `wrangler secret put AUTH_TOKEN`) pro login humano via cookie (`isAuthenticated`, `workers/brevo-dashboard/src/index.ts`). O #5217 estende `isAuthenticated` pra também aceitar `Authorization: Bearer <AUTH_TOKEN>` — equivalente ao cookie, checado primeiro só por ser mais barato de extrair (sem split de `Cookie`), sem precedência real quando ambos estão presentes.

**Trade-off registrado explicitamente**: como os dois caminhos (cookie humano, Bearer da task) validam contra o MESMO valor, **rotacionar `AUTH_TOKEN` desloga todo login humano ativo E quebra a task agendada ao mesmo tempo** — não há forma de rotacionar um sem o outro. Aceito porque (a) a rotação deste token é rara e sempre uma ação manual e deliberada do editor, que já sabe reautenticar via `/login`; (b) `CLARICE_DASHBOARD_AUTH_TOKEN` no `.env` local é fácil de atualizar no mesmo momento da rotação; (c) a task falhando por token desatualizado degrada pra "cache stale" (o mesmo estado de antes desta unidade), nunca pra leak de dado nem corrupção.

Desde o #16360, `/api/campaigns` e `/api/postmaster-spam` também passam por `isAuthenticated` (sem credencial: 401, revoga o #3081). Rotacionar `AUTH_TOKEN` passa a parar também os leitores dessas rotas (`scripts/clarice-*`) até o `.env` de cada máquina ser atualizado.

## Custo

Execução morna: ~2 chamadas Brevo (créditos do plano + agendadas, antes das campanhas enviadas — a maior parte do payload vem de KV/cache no caminho comum). Na cadência horária (até o #15350) quase toda execução era morna. Com 9 a 15 horas entre as execuções das 11:00 e das 20:00, o cache `stats:{id}` (TTL de 70min para campanha <48h, 4h para 48h-7d) já venceu, então cada execução tende a ser fria: até ~57 chamadas num render completo, pela medição do #7007, abaixo do teto de 100 req/hora da Brevo (#5215). Nenhuma outra task Clarice/Brevo dispara às 11:00 nem às 20:00; a `Diaria-Clarice-Backfill-Campaigns` (11:20) confere a folga da cota antes de gastar (reserva 30) e pula o dia se faltar.

## Setup (ação local do coordenador/editor, DEPOIS do merge)

Requer `CLARICE_DASHBOARD_AUTH_TOKEN` no `.env` (mesmo valor do secret `AUTH_TOKEN` do Worker — ver `.env.example`). Sem ele, o script aborta com exit 1 antes de tentar qualquer request (fail loud, nunca "sucesso" silencioso sem ter feito nada).

**Esta unidade rodou num worktree isolado** (`.claude/worktrees/...`) — gerar o unit systemd de lá apontaria `WorkingDirectory=`/`ExecStart=` pro worktree, que é apagado no cleanup pós-merge (mesmo padrão documentado pro `Diaria-Clarice-Envio-Guard-Alarm`, #5220). O arme real precisa rodar da checkout compartilhada (`/home/vjpixel/diaria-studio`), depois do merge:

```bash
npx tsx scripts/setup-systemd-timers.ts --task Diaria-Clarice-Dashboard-Precompute
npx tsx scripts/setup-systemd-timers.ts --task Diaria-Clarice-Dashboard-Precompute-Noite
systemctl --user daemon-reload
systemctl --user enable --now diaria-clarice-dashboard-precompute.timer diaria-clarice-dashboard-precompute-noite.timer
```

Confirmar: `systemctl --user is-active` dos dois timers devolve `active`, e `systemctl --user list-timers | grep clarice-dashboard-precompute` mostra só 11:00 e 20:00. Rearmar a entrada de 11:00 reescreve no lugar a unit horária antiga (o nome não mudou), então não sobra timer de hora em hora.

**Deploy do Worker**: `workers/brevo-dashboard` tem deploy automático via `.github/workflows/deploy-brevo-dashboard.yml` — dispara `wrangler deploy` a cada push em `master` que toque `workers/brevo-dashboard/**`. O merge desta PR já aciona esse deploy sozinho; **não é necessário** rodar `wrangler deploy` manualmente.

## Verificação manual (debug/auditoria)

```bash
npx tsx scripts/clarice-dashboard-precompute.ts --dry-run   # imprime o que faria, sem bater a rede
npx tsx scripts/clarice-dashboard-precompute.ts             # GET / real, autenticado
```

Logs das tasks agendadas: `data/clarice-dashboard/.precompute.log` (11:00) e `data/clarice-dashboard/.precompute-noite.log` (20:00).

**Nenhuma execução ao vivo desta task rodou nesta unidade** (worktree isolado, sem `CLARICE_DASHBOARD_AUTH_TOKEN` real configurado nem chamada de rede real permitida pela regra de dispatch overnight #738/#3453) — validado só via testes com a lógica pura + `fetchFn` mockado (`test/clarice-dashboard-precompute-5217.test.ts`, `test/brevo-dashboard-lastgood-hash-gate-5216.test.ts`) e via `test/scheduled-tasks.test.ts` (estrutura do registro), mesma disciplina do #4320/#4382/#4490/#4534/#4723/#4750/#4910/#5005/#5058/#5220.
