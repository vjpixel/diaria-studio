/**
 * server.ts (#3555) — studio-server: fundação da EPIC "Studio UI" (#3554).
 *
 * Servidor HTTP local, **loopback-only** (`127.0.0.1`, nunca `0.0.0.0`),
 * servindo:
 *   - a SPA de status (HTML/CSS/JS vanilla, `./public/`);
 *   - `GET /api/state` — snapshot read-only (edição corrente, estágio por
 *     edição, gates pendentes) via `studio-state.ts`;
 *   - `GET /api/editions/:aammdd` — detalhe de UMA edição via
 *     `studio-edition-detail.ts`;
 *   - `GET /api/events` — SSE: tail do run-log + push de linhas novas
 *     (`run-log-tail.ts`), mudanças em `plan.json` overnight/develop
 *     (`plan-watch.ts`), e — com `?edition=AAMMDD` — carimbo de versão do
 *     conteúdo dessa edição a cada mudança em disco (`review-file-watch.ts`,
 *     #8123 Fatia 1: preview ao vivo do painel /revisao);
 *   - `GET /tokens.generated.css` — tokens do DS em CSS (`tokens-css.ts`);
 *   - `GET /edicao/:aammdd` — cockpit de UMA edição (#3558): rewrite pra
 *     `public/edicao.html` (SPA shell client-side, sem lógica server nova —
 *     a página consome as mesmas `/api/state` + `/api/editions/:aammdd` +
 *     `/api/events` já existentes). AAMMDD não é validado aqui: a página
 *     cliente delega a validação/404 pras chamadas de API que ela mesma faz.
 *   - `GET /api/issues` — issues abertas + PRs abertos do GitHub (via `gh
 *     issue list` / `gh pr list`, cache+throttle em `studio-issues.ts`) pra a
 *     view de triagem (#3562), agora com classificação
 *     elegível/bloqueada/ambígua por issue + resumo de CI por PR. (#4004:
 *     a composição de onda em preview que rodava sobre este mesmo
 *     snapshot foi removida; o mecanismo de disparo real já tinha sido
 *     descontinuado no #3720/#3985.)
 *   - `GET /triagem` — cockpit de triagem de issues/PRs (#3562): mesma
 *     estratégia de rewrite client-side de `/edicao/:aammdd`, servindo
 *     `public/triagem.html`.
 *   - `GET /revisao/:aammdd` — painel de revisão de conteúdo rica (#3559):
 *     mesma estratégia de rewrite, servindo `public/revisao.html`. Consome
 *     `GET/PUT /api/editions/:aammdd/review/:slug` (`slug` = categorized |
 *     reviewed | social | html-final — #3635, editor de última milha do
 *     `_internal/newsletter-final.html` publicado de verdade pela Etapa 5),
 *     `.../diff`, `.../lint`, `.../reset-baseline`,
 *     `POST .../review/:slug/preview-draft` (#6447 Fatia 3 — split view com
 *     preview reativo por debounce a partir do texto NÃO SALVO do editor;
 *     `slug` = reviewed | social, nunca escreve em disco) e
 *     `GET /api/editions/:aammdd/preview.html` (HTML completo do e-mail,
 *     pra `<iframe>`) + `GET /api/editions/:aammdd/social-preview.html`
 *     (#3663 — HTML legível do `03-social.md`: posts LinkedIn/Facebook/
 *     Instagram com quebras de linha e hashtags como aparecem publicados,
 *     mesmo renderer `render-social-html.ts` que a Etapa 4 real usa)
 *     — ver `studio-review.ts` pro detalhe. #3828: a seção "Ações rápidas"
 *     (swap de destaque via UI + os 2 ganchos de prompt) foi removida do
 *     painel — `POST /api/editions/:aammdd/actions/swap-destaque` não existe
 *     mais; `scripts/swap-destaque.ts` continua disponível via CLI.
 *   - `GET /api/rounds` (#3841 item 2/3) — sequência cronológica de TODAS as
 *     rodadas (overnight + develop), mais recente primeiro — ver
 *     `listRoundSummaries` em `studio-round.ts`.
 *   - `GET /api/round/:kind[?session=AAMMDD[sufixo]]` (#3561, `kind` =
 *     `overnight` | `develop`; `?session=` #3841 item 2/3) — fila
 *     classificada (entram/pendente/fora, com motivo) + timeline por unidade
 *     do `plan.json` daquele kind, pra `/rodada`. Sem `?session=`, usa o
 *     `plan.json` MAIS RECENTE (comportamento pré-#3841). Com `?session=`,
 *     busca o detalhe de uma entrada específica da sequência de
 *     `GET /api/rounds`. Read-only: visualização de uma rodada já em
 *     andamento/resumível, não dispara nenhuma varredura/sessão nova — ver
 *     `studio-round.ts`.
 *   - `GET /rodada` — acompanhamento de rodada overnight/develop (#3561,
 *     redesenhado #3841): mesma estratégia de rewrite, servindo
 *     `public/rodada.html`. Consome `GET /api/rounds` (lista cronológica) +
 *     `GET /api/round/:kind?session=` (detalhe da entrada expandida).
 *   - `GET /apoios` — CRM simples de apoios apoia.se (#3602): mesma
 *     estratégia de rewrite, servindo `public/apoios.html`. Consome
 *     `GET /api/apoios` (contatos + status cruzado via `checkBacker` +
 *     agregação de campanha) e `PUT /api/apoios/contacts/:id` (editar
 *     contato existente) — ver `apoios-data.ts` pro detalhe. Dado pessoal:
 *     só em `data/apoia-se/contacts.jsonl` (junction do Google Drive, nunca no
 *     repo). (#3862: o form manual "Adicionar contato" e a rota
 *     `POST /api/apoios/contacts` que ele chamava foram removidos — contato
 *     passa a existir só via `createContact` chamado in-process pelo drain
 *     de e-mail do #3859, nunca mais via HTTP.)
 *     (#3844: os recursos de follow-up/outreach — incluindo a rota
 *     `POST /api/apoios/contacts/:id/outreach` — foram removidos; a área
 *     refoca em visão por grupo/nível de recompensa, ainda pendente.)
 *     (#3859: `POST /api/apoios/refresh` — botão "Atualizar status".
 *     `refreshApoiosData` em `apoios-data.ts` faz DUAS coisas em sequência:
 *     (metade 1) drena notificações "novo apoio" do Gmail pessoal via REST
 *     não-MCP (`scripts/lib/apoia-se-gmail-drain.ts`, mesmo mecanismo de
 *     `inbox-drain.ts`) e cria contato automaticamente pra apoiador ainda não
 *     cadastrado; (metade 2) força re-consulta do mês corrente na apoia.se
 *     só pra contatos ainda não confirmados como "apoiando" — protege o teto
 *     de 5.000 req/mês. Ambas fail-soft: falha de qualquer uma nunca derruba
 *     a outra nem quebra a rota, só documenta em `error`.)
 *   - `GET /api/reports` (#3714) — lista os relatórios de fim de trabalho
 *     (edição diária, overnight, develop, mensal) registrados no índice
 *     file-based `data/reports/index.jsonl` (`reports-registry.ts::listReports`),
 *     mais recentes primeiro. Substitui o antigo draft de e-mail (decisão do
 *     editor #3714, 260720) — o registro é feito pelos próprios scripts que
 *     geram cada relatório (`send-edition-report.ts`, `register-report.ts`
 *     no fecho de overnight/develop), nunca via chamada HTTP a este server
 *     (que pode estar parado no momento em que o relatório é gerado).
 *   - `GET /relatorios/:id` (#3714) — serve o CONTEÚDO do relatório
 *     resolvido (`resolveReportHtml`): HTML cru se o registro apontar pra um
 *     `.html`, ou um wrap HTML mínimo se apontar pra um `.md` (overnight/
 *     develop ainda geram markdown puro). 404 se o id nunca foi registrado
 *     ou o arquivo referenciado sumiu do disco.
 *   - `GET /relatorios` — cockpit de Relatórios (#3714): mesma estratégia de
 *     rewrite de `/triagem`/`/rodada`/`/apoios`, servindo
 *     `public/relatorios.html`. Consome `GET /api/reports`.
 *   - `GET /api/integrations` (#3848) — status de todas as integrações
 *     (APIs via key/token em `.env` + MCPs): configurada? alcançável? última
 *     checagem? Probe real (fetch de verdade) pras mais críticas (Beehiiv,
 *     Facebook/Instagram Graph, Cloudflare, Clarice cortex REST, Worker
 *     LinkedIn `/health`); as demais só "configurada? sim/não" — ver
 *     `studio-integrations.ts` pro detalhe e o motivo por integração.
 *     `?refresh=1` bypassa o cache de 5min. Nunca expõe valor de secret, só
 *     nome de env var ausente.
 *   - `GET /integracoes` — página de status (#3848): mesma estratégia de
 *     rewrite de `/apoios`/`/relatorios`, servindo `public/integracoes.html`.
 *   - `GET /api/skills` (#4270) — catálogo read-only das skills versionadas
 *     em `.claude/skills/{id}/SKILL.md`, gerado do filesystem a cada request
 *     (sem cache, sem lista paralela) — ver `studio-skills.ts` pro parser.
 *   - `GET /skills` (#4270) — catálogo de skills: mesma estratégia de
 *     rewrite, servindo `public/skills.html`. Consome `GET /api/skills`.
 *   - `GET /api/tasks` (#4799) — status de todas as `SCHEDULED_TASKS`
 *     (`scripts/lib/scheduled-tasks.ts`, registro declarativo #4805): armada
 *     no agendador desta máquina (Windows Task Scheduler ou systemd)?
 *     última execução (quando/duração/resultado/trecho de log, lido de
 *     `data/{logPath}`)? próxima execução prevista? atrasada? Só leitura
 *     (issue #4799 escopo — ações "rodar agora"/habilitar/desabilitar ficam
 *     pra uma 2ª fatia opcional). `?refresh=1` bypassa o cache de 2min. Ver
 *     `studio-tasks.ts`/`scripts/lib/scheduled-task-status.ts` pro detalhe.
 *   - `GET /tarefas` (#4799) — página de tasks agendadas: mesma estratégia
 *     de rewrite, servindo `public/tarefas.html`. Consome `GET /api/tasks`.
 *   - `GET /api/ads` (#5236) — custo por leitor por canal: cruza
 *     `data/aquisicao/spend.csv` (import manual) com o snapshot mais recente
 *     de `data/beehiiv-backup/` (leitor-v1, abertura agregada da coorte vs.
 *     base, degradação desde o snapshot anterior) e o orçamento do mês.
 *     Fail-soft por camada (spend/snapshot/origem) — sessão cloud sem
 *     `data/` nunca lança, só reporta ausência. `?refresh=1` bypassa o cache
 *     de 10min. Ver `studio-ads.ts`/`scripts/lib/cac.ts` pro núcleo puro.
 *   - `GET /ads` (#5236) — página de custo por leitor por canal: mesma
 *     estratégia de rewrite, servindo `public/ads.html`. Consome `GET /api/ads`.
 *   - `POST /api/painel/eia/refresh` (#3861) — botão "Atualizar É IA?" da
 *     dashboard diária embutida (`GET /painel/diaria`, `dashboard-diaria.ts`):
 *     regenera SÓ `data/poll-eia-summary.json` local a partir dos endpoints
 *     públicos do worker poll (`refreshPollEiaSummaryLocal`,
 *     `scripts/build-poll-eia-data.ts`) — nunca dispara o push paralelo pro
 *     KV do clarice-dashboard que o CLI `--push` faz (produção, requer
 *     credenciais Cloudflare). O botão em si (e o `<script>` que o alimenta)
 *     só existem no HTML quando `buildDiariaDashboardHtml` passa
 *     `studioMode: true` pra `renderDashboardHtml` — nunca no Worker de
 *     produção, que renderiza o MESMO módulo sem esse parâmetro. `?force=1`
 *     (#3882, mandado sempre pelo botão) ignora o cache TTL curto de
 *     `refreshPollEiaSummaryLocal` — sem a flag, um refresh repetido dentro do
 *     TTL serve o `poll-eia-summary.json` já em disco sem novo fetch (o fetch
 *     completo percorre N edições × M meses de leaderboard, historicamente >25s).
 *   - `GET /api/subscribers/search?email=...` (#6590) — timeline unificada
 *     das 3 plataformas (Beehiiv/Brevo/Kit) pra 1 e-mail, sobre o store
 *     `diaria-subscribers-db.ts` (épico #6464). `GET /api/subscribers/cohort`
 *     — visão de coorte: subscribers por plataforma, migrações pairwise,
 *     reativação via Brevo, relatório de não-casados (#6589) — toda métrica
 *     cross-plataforma vem com a nota de piso ao lado, nunca sozinha (ver
 *     `studio-subscribers.ts`). `GET /assinantes` — página (#6590): mesma
 *     estratégia de rewrite de `/apoios`/`/ads`, servindo
 *     `public/assinantes.html`. Read-only por construção — decisão do
 *     editor (corpo da issue #6590): sem fusão manual de identidade, sem
 *     edição de assinante, zero endpoint de escrita. Fail-soft sem `data/`
 *     ou sem nenhuma ingestão rodada ainda (mesmo padrão de `/api/ads`).
 *   - `GET /caixas` — seção "Caixas" (#3924): mesma estratégia de rewrite de
 *     `/apoios`/`/relatorios`, servindo `public/caixas.html`. Consome
 *     `GET /api/boxes` (lista dinâmica de `data/snippets/*.md`, exceto
 *     `README.md`, com badge de slot cruzado de `platform.config.json` →
 *     `boxes_divulgacao`) + `GET/PUT /api/boxes/:slug` (conteúdo + save com o
 *     MESMO guard de mtime de `#3729`, ver `studio-boxes.ts`) +
 *     `GET/PUT /api/boxes/slots` (#3937 — atribuição dos 4 slots de
 *     divulgação, slot0/1/2/3 (slot0 desde #4290), pela própria UI, escrita
 *     cirúrgica de `boxes_divulgacao` em `platform.config.json`, mesmo guard
 *     de mtime). Criação de caixa nova está fora de escopo — só edita
 *     conteúdo já existente.
 *   - Notificação push por e-mail (#3564, canal Gmail desde #5341, sem rota
 *     HTTP própria): um watcher em background, subido por `startStudioServer`
 *     e fechado em `close()`, observa `gatesPending`
 *     (mesmo `buildStudioState` de `GET /api/state`) e dispara notificação
 *     com deep-link + dedup quando algo passa a esperar o editor — ver
 *     `studio-push-notify.ts`. Fail-soft total: qualquer falha de
 *     auth/rede, o Studio segue normal.
 *
 * **Read-only por construção, com exceções controladas** (#3555 é a fatia
 * fundação da EPIC — as fatias de AÇÃO vêm depois): nenhuma rota aqui
 * escreve em disco nem dispara nada, EXCETO as rotas de ação de
 * revisão de conteúdo (#3559, detalhadas
 * abaixo). Sem autenticação nesta fatia — acesso remoto é escopo da #3560;
 * aqui o único guard de segurança é o bind loopback. #3558 (cockpit de
 * edição) e #3562 (triagem de issues/PRs) preservam o invariante read-only
 * original: são só mais views. #3562 em particular nunca expõe token do
 * GitHub (o server só invoca o binário `gh`, que resolve auth localmente) e
 * nunca chama subcomando de mutação (`close`/`comment`/`merge`) — só `list`.
 *
 * **Exceção controlada (#3559 — revisão de conteúdo rica):** as rotas
 * `PUT /api/editions/:aammdd/review/:slug` (salvar edição) e
 * `POST /api/editions/:aammdd/review/:slug/reset-baseline` são a 1ª quebra
 * deliberada do invariante read-only — a fatia de AÇÃO que #3555 previa.
 * Escopo estreito e auditável: só escrevem os 3 arquivos gate-facing de
 * revisão (`01-categorized.md`, `02-reviewed.md`, `03-social.md`) e o
 * baseline interno de diff (`_internal/studio-review-baseline/`). Toda a
 * lógica mora em `studio-review.ts` (arquivo próprio desta fatia) — ver o
 * cabeçalho pro detalhe do design. (#3828: a rota de ação
 * `POST /api/editions/:aammdd/actions/swap-destaque`, que invocava
 * `scripts/swap-destaque.ts` como subprocess, foi removida — o script segue
 * disponível via CLI direta.)
 *
 * **Exceção controlada (#3602 — CRM de apoios):** `PUT /api/apoios/contacts/:id`
 * escreve SÓ `data/apoia-se/contacts.jsonl` (dado pessoal, junction do Google Drive,
 * nunca no repo/KV) — nunca toca credenciais nem a API apoia.se em modo de
 * escrita (o cruzamento de status é sempre leitura via `checkBacker`). Toda a
 * lógica mora em `apoios-data.ts`. (#3862: a rota de criação manual,
 * `POST /api/apoios/contacts`, foi removida junto com o form que a chamava —
 * `createContact` segue existindo, mas só é invocado in-process pelo drain
 * de e-mail abaixo, nunca mais via HTTP.)
 * (#3859: `POST /api/apoios/refresh` é a mesma classe de exceção — dispara
 * LEITURAS a mais na apoia.se via `checkBacker`/`forceRefresh` (grava só o
 * cache `data/apoia-se/{campanha}/{YYYY-MM}.json`, já uma superfície de
 * escrita pré-existente de `checkBacker`), e TAMBÉM pode escrever
 * `contacts.jsonl` quando o drain de e-mail (metade 1) encontra um apoiador
 * novo — mesmo dado pessoal, mesma pasta, disparado automaticamente pelo
 * botão "Atualizar status" em vez de por submissão de form.)
 *
 * **Exceção controlada (#3861 — botão "Atualizar É IA?"):**
 * `POST /api/painel/eia/refresh` escreve SÓ `data/poll-eia-summary.json`
 * (`refreshPollEiaSummaryLocal` em `scripts/build-poll-eia-data.ts`) — nunca
 * chama o push pro KV do clarice-dashboard que o CLI `--push` faz (isso
 * exigiria credenciais Cloudflare de produção e não é papel de um botão de
 * painel local). Mesma classe de exceção que #3559/#3602/#3859: escopo
 * estreito, 1 arquivo local, fail-soft total.
 *
 * **Exceção controlada (#3924 — seção "Caixas"):** `PUT /api/boxes/:slug`
 * escreve SÓ o conteúdo de um snippet já existente em `data/snippets/`
 * (junction do Google Drive, gitignored — snippets de caixa migraram do repo git
 * pra lá em #5227, não são mais versionados). Mesma classe
 * de exceção que #3559/#3602: escopo estreito (1 arquivo por vez, slug
 * validado contra traversal/`README.md`), guard de mtime idêntico ao #3729.
 * Toda a lógica mora em `studio-boxes.ts`.
 *
 * **Exceção controlada (#3937 — gestão de slots de divulgação):**
 * `PUT /api/boxes/slots` escreve SÓ a chave `boxes_divulgacao` de
 * `platform.config.json` (regra #495 — nunca o objeto inteiro, ver
 * `replaceBoxesDivulgacaoBlock` em `studio-boxes.ts`) — o arquivo mais
 * sensível desta tela, já que afeta a montagem de TODA edição diária
 * (`stitch-newsletter.ts`). Guards: caixa apontada precisa existir (viva, não
 * arquivada); nenhuma caixa em 2 slots ao mesmo tempo; mesmo guard de mtime
 * do #3729. Fecha o loop com o Arquivar (#3928): uma vez livre o slot aqui, a
 * caixa deixa de estar `blockedBySlot` e pode ser arquivada normalmente.
 *
 * Ver "Decisões de design" no PR body pra rationale completo (framework
 * escolhido, estrutura de diretórios, formato das APIs, pontos de extensão).
 *
 * Uso (CLI):
 *   npx tsx scripts/studio-ui/server.ts [--port N] [--root-dir <dir>]
 *   npm run studio
 *
 * Programmatic (usado por testes e por outros scripts):
 *   import { startStudioServer } from "./server.ts";
 *   const server = await startStudioServer({ port: 0 });
 *   // server.url, server.port
 *   await server.close();
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ACCESS_JWT_HEADER, checkRequest, createAccessVerifier, loadGuardConfig, type GuardConfig } from "./request-guard.ts";
import { PANEL_CSP, PREVIEW_CSP, REPORT_CSP } from "./page-csp.ts";
import { loadProjectEnv } from "../lib/env-loader.ts";
// #3867: chamada explícita — hoje `.env` já carrega de forma
// TRANSITIVA porque `dashboard-clarice.ts` (importado abaixo) chama
// `loadProjectEnv()` no próprio topo (#3563); um lazy-import ou split futuro
// desse módulo quebraria isso em silêncio (`GET/POST /api/apoios*` voltam a
// "sem dados" sem erro óbvio — dependem de `APOIA_SE_*` via
// `readApoiaSeEnv`, scripts/lib/apoia-se.ts). Idempotente (env-loader.ts
// nunca sobrescreve vars já setadas) — chamar de novo não tem custo mesmo
// com o import transitivo ainda existindo. Guard de regressão:
// test/studio-server-env-loading.test.ts.
loadProjectEnv();
import { parseArgs as parseCliArgs, isMainModule, refuseDryRunEntrypoint } from "../lib/cli-args.ts";
import { resolveRunLogPath } from "../lib/run-log.ts";
import { buildStudioState } from "./studio-state.ts";
import { buildEditionDetail } from "./studio-edition-detail.ts";
import { tailJsonl, watchRunLogAppends, type RunLogWatchHandle } from "./run-log-tail.ts";
import { watchPlanFiles, type PlanWatchHandle } from "./plan-watch.ts";
// #8123 Fatia 1: preview ao vivo dirigido por arquivo — usado só quando
// `GET /api/events` carrega `?edition=AAMMDD` (painel /revisao).
import { computeReviewVersion, watchReviewFiles, type ReviewFilesWatchHandle } from "./review-file-watch.ts";
// #3565: espelho read-only do Studio local — push periódico do snapshot pro
// KV do worker diaria-dashboard. Ver studio-snapshot-watcher.ts.
import { watchAndPushStudioSnapshot, type StudioSnapshotWatchHandle } from "./studio-snapshot-watcher.ts";
import { formatSseEvent, formatSseComment } from "./sse.ts";
import { serveStaticFile, mimeFor } from "./static-serve.ts";
import { buildTokensCss } from "./tokens-css.ts";
import { fetchTriageData, type GhRunFn } from "./studio-issues.ts";
// #3561: visualização da fila classificada + timeline ao vivo de uma rodada
// overnight/develop já em andamento/resumível — arquivo próprio desta
// fatia, import isolado (nenhuma outra rota depende dele). Ver studio-round.ts.
import { buildRoundPayload, isRoundKind, listRoundSummaries } from "./studio-round.ts";
// #3714: superfície de Relatórios — lista + serve os relatórios de fim de
// trabalho (edição/overnight/develop/mensal) registrados via
// `scripts/register-report.ts` (overnight/develop) ou direto por
// `send-edition-report.ts` (edição). Read-only: só lê o registry + os
// arquivos de relatório já persistidos por outros scripts — ver reports-registry.ts.
import { listReports, getReportById, resolveReportHtml } from "../lib/reports-registry.ts";
import { buildDiariaDashboardHtml } from "./dashboard-diaria.ts";
import { buildClariceDashboardHtml } from "./dashboard-clarice.ts";
import { handlePainelTokens } from "./dashboard-tokens.ts";
import { handlePainelAnuncios } from "./studio-anuncios.ts"; // #15349
import { handleApiAulaGrupo, handlePainelAulaInscritos } from "./studio-aula-inscritos.ts"; // #15438
import { shutdownWithTimeout } from "../lib/shutdown-with-timeout.ts";
// #3559: painel de revisão de conteúdo rica — arquivos próprios desta fatia,
// import isolado (nenhuma outra rota depende deles). Ver studio-review.ts.
import {
  isReviewSlug,
  readReviewFile,
  saveReviewFile,
  resetBaseline,
  computeReviewDiff,
  runReviewLints,
  buildReviewPreviewHtml,
  buildSocialPreviewHtml,
  buildReviewPreviewDraftHtml, // #6447 Fatia 3 — split view com preview reativo
  resolveReviewImagePath,
  applyDestaqueTitleEdit,
  readHighlightsSummary,
  applyHighlightBlockEdit,
} from "./studio-review.ts";
// #6447 Fatia 1: painel "Gate" — resumo consolidado do Stage 4 (títulos
// original/final, checklist, lints estendidos) lido só de disco. Arquivo
// próprio (`studio-gate.ts`), mesma convenção de import isolado do #3559.
import { buildGateSummary, recordGenericStudyAnswerFromPanel } from "./studio-gate.ts";
// #6447 Fatia 4: galeria de imagens por destaque + regeneração assíncrona
// (achados 6 + 9), e escrita da decisão "aprovado pelo painel" (achado 7).
import { buildImagesGallery, startRegenerateJob } from "./studio-images.ts";
import {
  changedGateContentFiles,
  computeGateContentHashes,
  decideGateApproveAction,
  parseGateContentHashes,
  readStage4Decision,
  writeStage4ApprovedDecision,
} from "../lib/stage4-decision.ts";
import { resolveEditionDir } from "../lib/find-current-edition.ts";
// #3602: CRM simples de apoios apoia.se — arquivo próprio desta fatia, import
// isolado (nenhuma outra rota depende dele). Ver apoios-data.ts.
import {
  buildApoiosData,
  refreshApoiosData,
  updateContactById,
  parseUpdateContactBody,
  type ApoiosMutationResult,
} from "../lib/apoios-data.ts";
import type { DrainApoiaSeResult } from "../lib/apoia-se-gmail-drain.ts";
// #3564/#5341: notificação push por e-mail (gate 4/6 pendente) com dedup —
// arquivo próprio desta fatia, import isolado (nenhuma outra rota depende
// dele). Ver studio-push-notify.ts.
import { startPushNotifyWatcher, type PushNotifyWatchHandle } from "./studio-push-notify.ts";
// #3848: status de todas as integrações (APIs + MCPs) — arquivo próprio
// desta fatia, import isolado (nenhuma outra rota depende dele). Ver
// studio-integrations.ts.
import { buildIntegrationsData } from "./studio-integrations.ts";
// #4041: inventário de UTMs (registry) × conversão real (Beehiiv) × clique
// (Brevo). Ver studio-utms.ts pra fronteira de edição (só metadados).
import { buildUtmsData, saveUtmMetadata } from "./studio-utms.ts";
// #4270: catálogo read-only das skills versionadas (.claude/skills/*/SKILL.md),
// gerado do filesystem — ver studio-skills.ts.
import { buildSkillsData } from "./studio-skills.ts";
// #4799: status de todas as tasks agendadas (registro declarativo
// scripts/lib/scheduled-tasks.ts) — armada? última execução? próxima
// prevista? atraso? Ver studio-tasks.ts.
import { buildTasksData } from "./studio-tasks.ts";
// #3861: botão "Atualizar É IA?" da dashboard diária embutida — reusa a
// função exportada de build-poll-eia-data.ts (mesmo módulo do CLI --push),
// mas SÓ a metade local (nunca o push pro KV do clarice-dashboard). Ver
// docstring de refreshPollEiaSummaryLocal.
import { refreshPollEiaSummaryLocal } from "../build-poll-eia-data.ts";
// #5236: custo por leitor por canal — qual canal traz leitor mais barato,
// abertura da coorte vs. base, orçamento do mês, degradação. Ver studio-ads.ts.
import { buildAdsData, buildAdsCampaignEconomics, makeMemoizedStoreResultProvider } from "./studio-ads.ts";
// #6590: busca por e-mail -> timeline unificada + coorte por migração,
// sobre o store diaria-subscribers-db.ts (épico #6464). Read-only por
// construção — ver studio-subscribers.ts.
import { searchSubscribersByEmail, buildSubscribersCohortData, buildAcquisitionCohortData, buildApoiadorCohortData } from "./studio-subscribers.ts";
// #7178: painel de métricas de negócio — baseline, queda, metas e
// decomposição em 4 zonas, sobre o registry do épico #7172 (F3-F5). Ver
// studio-metrics.ts.
import { buildMetricsData } from "./studio-metrics.ts";
// #7917: visibilidade do funil de onboarding (D0/D+3/D+10) até o convite de
// apoio — snapshot local sobre data/onboarding/store.json (#5908) + refresh
// ao vivo opcional da Brevo (dedup por campanha, nunca por assinante). Ver
// studio-onboarding.ts.
import { buildOnboardingFunnelData, refreshBrevoCampaignStates, listPendingBrevoCampaignIds } from "./studio-onboarding.ts";
// #12583: resultado parcial do formulário (formulario.diar.ia.br) — leitura ao
// vivo do Worker, só quando o editor pede. Ver studio-onboarding-form.ts.
import { buildFormResultsView } from "./studio-onboarding-form.ts";
import { watchStudioSource, type StudioSourceChange, type StudioSourceWatchHandle } from "./studio-source-watch.ts";
// #5894: sendJson + readRequestBody extraídos pra http-utils.ts; handlers de
// Caixas extraídos pra routes/boxes.ts — server.ts encolheu de 2389 → ~1700 linhas.
import { sendJson, readRequestBody } from "./http-utils.ts";
import { recordPageview, type PageviewIo } from "../lib/studio-pageviews.ts"; // #15967
import {
  handleApiBoxesList,
  handleApiBoxGet,
  handleApiBoxSave,
  handleApiBoxCreate,
  handleApiBoxDuplicate,
  handleApiBoxArchive,
  handleApiBoxUnarchive,
  handleApiArchivedBoxesList,
  handleApiBoxSlotsGet,
  handleApiBoxSlotsSave,
  handleApiBoxApplyToEdition,
  handleApiParaEncerrarGet,
  handleApiParaEncerrarSave,
} from "./routes/boxes.ts";
refuseDryRunEntrypoint(import.meta.url, "studio-ui/server.ts"); // #17821

// #3555: SEMPRE loopback — nunca 0.0.0.0. Acesso remoto (Tunnel + Access) é
// escopo de outra fatia (#3560) do epic #3554, com auth explícita.
const HOST = "127.0.0.1";

// Porta default arbitrária, escolhida só pra não colidir com convenções já
// em uso no repo (oauth-setup.ts usa 8765; serve-preview.ts usa porta
// efêmera 0). Sempre sobrescrevível via --port ou STUDIO_PORT.
const DEFAULT_PORT = 4174;
// #6452: quanto o watcher de código server-rendered espera sem NENHUMA
// mudança nova antes de reiniciar o processo — coalesce um burst de writes
// (`git pull` tocando vários arquivos em sequência, às vezes espalhado por
// vários polls) numa única reinicialização, em vez de uma por arquivo
// tocado. Ver `watchStudioSource` (`studio-source-watch.ts`) para o
// mecanismo de debounce.
const DEFAULT_SOURCE_WATCH_DEBOUNCE_MS = 3_000;

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(__dirname, "public");

const AAMMDD_RE = /^[0-9]{6}$/;

export interface StudioServerOptions {
  /** Allowlist de Host e config do Access (#16367); default: variáveis de ambiente. */
  guardConfig?: GuardConfig;
  /** `fetch` do JWKS do Access, injetável em teste. */
  accessFetchImpl?: typeof fetch;
  /** Porta fixa; omitida ou `0` = porta efêmera OS-assigned (útil em testes). */
  port?: number;
  /** Raiz do projeto (onde `data/` mora) — injetável pra testes apontarem pra um tmpdir. */
  rootDir?: string;
  /** Quantas linhas de run-log incluir no tail inicial de `/api/events`. */
  runLogTailSize?: number;
  /** Intervalo de polling (ms) dos watchers — reduzido em testes. */
  pollIntervalMs?: number;
  /** E/S do log de pageviews, injetável em teste (disco lento). */
  pageviewIo?: PageviewIo;
  /** Runner de `gh` injetável pra `/api/issues` (#3562) — testes mockam sem
   * invocar o binário real nem rede; produção usa o default de `studio-issues.ts`. */
  ghRun?: GhRunFn;
  /** Intervalo de polling (ms) do watcher de notificação push (#3564,
   * canal e-mail desde #5341) — default 15s (independente de
   * `pollIntervalMs` acima, que é tunado pra SSE de baixa latência; aqui
   * 1 tick/s seria polling desnecessariamente agressivo pra um evento que
   * só interessa notificar 1x). Reduzido em testes. */
  pushPollIntervalMs?: number;
  /** #3565: liga o watcher de push periódico do snapshot pro KV (espelho
   * read-only externo, `workers/diaria-dashboard` rota `/studio`).
   * DESLIGADO por padrão — inclusive em testes, que criam `StudioServer` sem
   * setar isso; `main()` liga explicitamente pro uso real (`npm run studio`).
   * Fail-soft total mesmo ligado: falha de rede/Cloudflare nunca derruba o
   * Studio local (ver `studio-snapshot-watcher.ts`). */
  enableSnapshotPush?: boolean;
  /** Intervalo (ms) do push periódico — default 5min (`studio-snapshot-watcher.ts`). */
  snapshotPushIntervalMs?: number;
  /** Drain de Gmail injetável pra `POST /api/apoios/refresh` (#3859 metade 1)
   * — sem isso, `handleApiApoiosRefresh` chama `refreshApoiosData` sem
   * `opts.gmailDrain`, caindo no default real (`drainApoiaSeNotifications`),
   * que lê `~/.config/diaria/.credentials.json` por um path fixo (`google-auth.ts`,
   * resolvido a partir do próprio módulo, não de `rootDir`) — um teste com
   * `rootDir` isolado (tmpdir) ainda assim bate no Gmail REAL se a máquina
   * tiver credenciais válidas (achado em produção: `test/studio-apoios-page.test.ts`
   * esperava 1 contato e recebeu 17, vindos de notificações reais da conta).
   * Testes HTTP-level devem injetar um no-op aqui; produção usa o default. */
  apoiosGmailDrain?: () => Promise<DrainApoiaSeResult>;
  /** `fetch` injetável pra `GET /api/integrations` (#3848) — testes SEMPRE
   * passam um mock que nunca bate em rede real (proibido testar os probes
   * ao vivo, ver doc-comment de `studio-integrations.ts`). Produção usa o
   * default (`fetch` global) de `buildIntegrationsData`. */
  integrationsFetchImpl?: typeof fetch;
  /** #5674: observa as árvores importadas pelo server e permite ao processo
   * principal reiniciar quando o código server-rendered mudar. Desligado por
   * padrão para manter testes e consumidores programáticos sob controle. */
  enableSourceWatch?: boolean;
  /** Intervalo do watcher de mtime do código server-rendered. */
  sourceWatchPollIntervalMs?: number;
  /** Debounce (ms) do watcher de mtime (#6452) — só dispara `onSourceChange`
   * depois de `sourceWatchDebounceMs` sem NENHUMA mudança nova, coalescendo
   * um burst de writes (`git pull`/checkout tocando vários arquivos em
   * sequência) numa única notificação. Default 0 (síncrono, comportamento
   * pré-#6452) — `main()` abaixo liga um valor real pro uso em produção. */
  sourceWatchDebounceMs?: number;
  /** Callback injetável para observar uma mudança sem matar o processo (testes). */
  onSourceChange?: (change: StudioSourceChange) => void;
}

export interface StudioServer {
  url: string;
  port: number;
  rootDir: string;
  close: () => Promise<void>;
}

function handleApiState(rootDir: string, res: ServerResponse): void {
  sendJson(res, 200, buildStudioState(rootDir));
}

function handleApiEdition(rootDir: string, aammdd: string, res: ServerResponse): void {
  if (!AAMMDD_RE.test(aammdd)) {
    sendJson(res, 400, { error: "AAMMDD inválido", edition: aammdd });
    return;
  }
  const detail = buildEditionDetail(rootDir, aammdd);
  if (!detail.found) {
    sendJson(res, 404, { error: "edição não encontrada", edition: aammdd });
    return;
  }
  sendJson(res, 200, detail);
}

function handleApiEvents(
  rootDir: string,
  req: IncomingMessage,
  res: ServerResponse,
  opts: { runLogTailSize: number; pollIntervalMs: number },
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    // #3555: loopback-only server — CORS não é necessário (mesma origem), mas
    // deixar explícito documenta a intenção pra próximas fatias que possam
    // servir a SPA de outra origem (ex: dev server com hot-reload).
  });
  res.write(formatSseComment("connected"));

  const logPath = resolveRunLogPath(rootDir);
  res.write(formatSseEvent("state", buildStudioState(rootDir)));
  res.write(formatSseEvent("log-init", tailJsonl(logPath, opts.runLogTailSize)));

  const logWatch: RunLogWatchHandle = watchRunLogAppends(
    logPath,
    (events) => {
      for (const event of events) res.write(formatSseEvent("log", event));
    },
    { pollIntervalMs: opts.pollIntervalMs },
  );

  const planWatch: PlanWatchHandle = watchPlanFiles(
    rootDir,
    (sig) => res.write(formatSseEvent("plan", sig)),
    { pollIntervalMs: opts.pollIntervalMs },
  );

  // #8123 Fatia 1: `?edition=AAMMDD` (painel /revisao) liga o watcher de
  // conteúdo — 02-reviewed.md/03-social.md/imagens/data/snippets dessa
  // edição — e empurra um carimbo de versão a cada mudança no disco, sem
  // depender de nenhuma ação no painel (digitar, trocar de aba, refresh).
  const reviewAammdd = new URL(req.url ?? "/", "http://localhost").searchParams.get("edition");
  let reviewWatch: ReviewFilesWatchHandle | null = null;
  if (reviewAammdd && /^\d{6}$/.test(reviewAammdd)) {
    res.write(formatSseEvent("review", computeReviewVersion(rootDir, reviewAammdd)));
    reviewWatch = watchReviewFiles(
      rootDir,
      reviewAammdd,
      (stamp) => res.write(formatSseEvent("review", stamp)),
      { pollIntervalMs: opts.pollIntervalMs },
    );
  }

  const heartbeat = setInterval(() => {
    res.write(formatSseComment("heartbeat"));
  }, 20_000);

  const cleanup = () => {
    clearInterval(heartbeat);
    logWatch.close();
    planWatch.close();
    reviewWatch?.close();
  };
  req.on("close", cleanup);
  res.on("error", cleanup);
}

/** `GET /api/issues` — issues abertas + PRs abertos do GitHub (#3562). Sempre
 * 200: `fetchTriageData` é fail-soft (nunca lança), erros de `gh` vêm
 * embutidos no campo `error` do payload. */
function handleApiIssues(rootDir: string, res: ServerResponse, ghRun?: GhRunFn): void {
  sendJson(res, 200, fetchTriageData(rootDir, { run: ghRun }));
}

/** `GET /api/round/:kind[?session=AAMMDD[sufixo]]` (#3561, `?session=` #3841
 * item 2/3) — fila classificada (entram/pendente/fora, com motivo) +
 * timeline por unidade do `plan.json` de `kind` ("overnight" | "develop").
 * Sem `?session=`, usa o `plan.json` MAIS RECENTE (comportamento pré-#3841
 * preservado). Com `?session=`, busca o `plan.json` daquela sessão
 * específica — usado pelo painel `/rodada` quando o editor expande uma
 * entrada da sequência cronológica (`GET /api/rounds`) que não é
 * necessariamente a mais recente. Sempre 200 com `found:false` quando não há
 * nenhuma sessão (inclusive `session` inexistente/inválido) — `kind`
 * inválido é o único 400 desta rota. Read-only: `buildRoundPayload` só lê
 * disco, nunca dispara nada (ver studio-round.ts). */
function handleApiRound(rootDir: string, kind: string, req: IncomingMessage, res: ServerResponse): void {
  if (!isRoundKind(kind)) {
    sendJson(res, 400, { error: "kind inválido — use 'overnight' ou 'develop'", kind });
    return;
  }
  const session = new URL(req.url ?? "/", "http://localhost").searchParams.get("session");
  sendJson(res, 200, buildRoundPayload(rootDir, kind, session ?? undefined));
}

/** `GET /api/rounds` (#3841 item 2/3) — sequência cronológica de TODAS as
 * rodadas (overnight + develop), mais recente primeiro. Substitui a antiga
 * UX de "1 rodada por kind" do painel `/rodada`: o editor não escolhe mais
 * um kind pra ver "a rodada corrente" desse kind — vê a sequência inteira e
 * expande a entrada que quiser (`GET /api/round/:kind?session=` busca o
 * detalhe). Sempre 200 — `listRoundSummaries` é fail-soft por construção
 * (entrada com `plan.json` corrompido é só omitida, nunca derruba a rota). */
function handleApiRounds(rootDir: string, res: ServerResponse): void {
  sendJson(res, 200, { rounds: listRoundSummaries(rootDir) });
}

/** `GET /api/reports` (#3714) — lista os relatórios registrados, mais
 * recentes primeiro (`listReports` já ordena). Sempre 200: `listReports` é
 * fail-soft (registry ausente/corrompido vira `[]`, nunca lança). */
function handleApiReports(rootDir: string, res: ServerResponse): void {
  sendJson(res, 200, { reports: listReports(rootDir) });
}

/** `GET /relatorios/:id` (#3714) — serve o CONTEÚDO do relatório (não uma
 * view SPA) resolvido por `resolveReportHtml`: HTML cru se o arquivo
 * registrado for `.html` (edição/mensal), ou um wrap HTML mínimo se for
 * `.md` (overnight/develop, ainda markdown puro). 404 quando o id nunca foi
 * registrado; 404 também quando o arquivo referenciado sumiu do disco
 * (`resolveReportHtml` retorna `ok:false` nesse caso — mesmo status, corpo
 * HTML já explica o motivo). */
function handleReportContent(rootDir: string, id: string, res: ServerResponse): void {
  const entry = getReportById(rootDir, id);
  if (!entry) {
    sendHtml(res, 404, `<!doctype html><p>relatório não encontrado: ${escHtmlLite(id)}</p>`, REPORT_CSP);
    return;
  }
  const rendered = resolveReportHtml(rootDir, entry);
  sendHtml(res, rendered.ok ? 200 : 404, rendered.html, REPORT_CSP);
}

/** Coleta o corpo da request em memória, com um teto de bytes pra evitar que
 * um corpo absurdo (ou um cliente malicioso/travado) segure memória do
 * processo indefinidamente. Rejeita (`reject`) assim que o teto é excedido —
 * não espera o `end` do stream. */
// readRequestBody + sendJson movidos pra ./http-utils.ts (#5894) — ambos usados
// por server.ts e pelos handlers em ./routes/*.ts.

function handleTokensCss(res: ServerResponse): void {
  const css = buildTokensCss();
  res.writeHead(200, {
    "Content-Type": "text/css; charset=utf-8",
    "Content-Length": Buffer.byteLength(css),
  });
  res.end(css);
}

function sendHtml(res: ServerResponse, status: number, html: string, csp: string = PANEL_CSP): void {
  const body = Buffer.from(html, "utf8");
  res.writeHead(status, {
    "Content-Security-Policy": csp,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": body.length,
  });
  res.end(body);
}

// #3563 (self-review): mensagens de erro (ex: exceção de node:sqlite/fetch)
// entram numa página HTML — escapar por padrão, mesmo em servidor
// loopback-only, é mais barato que justificar por que não em toda revisão.
function escHtmlLite(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// #3563 (endereça #3550): painel diária embutido — HTML autocontido, mesmo
// render do Worker (workers/diaria-dashboard), agregado localmente a partir
// de data/ (sempre fresco, sem KV). A aba "É IA?" embutida no MESMO
// documento cobre o pedido de embed do dashboard "poll" (data/poll-eia-summary.json).
function handlePainelDiaria(res: ServerResponse): void {
  buildDiariaDashboardHtml()
    .then((html) => sendHtml(res, 200, html))
    .catch((e) => {
      sendHtml(res, 500, `<!DOCTYPE html><html><body><h1>Painel diária — erro</h1><p>${escHtmlLite((e as Error).message)}</p></body></html>`);
    });
}

// #3563 (endereça #3553-A): painel Clarice/mensal local embutido — Brevo API
// direto + store SQLite local (contactsSummary), sem KV/Cloudflare. Async —
// respondido via promise chain (o handler HTTP síncrono não bloqueia
// aguardando; a resposta chega quando a promise resolve).
function handlePainelClarice(req: IncomingMessage, res: ServerResponse): void {
  const fresh = new URL(req.url ?? "/", "http://localhost").searchParams.get("fresh") === "1";
  buildClariceDashboardHtml({ fresh })
    .then((html) => sendHtml(res, 200, html))
    .catch((e) => {
      // #4187: `e` nem sempre é um Error (fetch nativo/dependência externa
      // pode lançar qualquer valor) -- `(e as Error).message` num não-Error é
      // `undefined`; guard evita que o `.catch()` em si lance de novo (o que
      // viraria unhandled rejection e derrubaria o processo do studio-server,
      // pior que um 500 por request).
      sendHtml(res, 500, `<!DOCTYPE html><html><body><h1>Painel Clarice — erro</h1><p>${escHtmlLite(e instanceof Error ? e.message : String(e))}</p></body></html>`);
    });
}

// ── #3559: painel de revisão de conteúdo rica ──────────────────────────

// #3559: teto de corpo pras rotas de escrita de revisão. Reusa o
// `readRequestBody(req, maxBytes)` do #3556 (mesmo helper) em vez de duplicar.
// 2 MB folga pra o maior 02-reviewed.md (~algumas dezenas de KB), mas ainda
// limita corpo absurdo.
const REVIEW_MAX_BODY_BYTES = 2_000_000;

function editionDirFor(rootDir: string, aammdd: string): string {
  return resolveEditionDir(resolve(rootDir, "data", "editions"), aammdd);
}

// #6447 Fatia 1: painel "Gate" — mesmo padrão fail-soft dos demais handlers
// de revisão (nunca lança; `buildGateSummary` já degrada campo a campo).
function handleGateSummary(rootDir: string, aammdd: string, res: ServerResponse): void {
  // Mesmo guard de formato que handleApiEdition/resolveReviewFile já usam —
  // sem isso, um `aammdd` malformado (ex: contendo `\`, tratado como
  // separador de path no Windows) chegaria direto em `resolveEditionDir`
  // sem essa rede de segurança (#6449 review).
  if (!AAMMDD_RE.test(aammdd)) {
    sendJson(res, 400, { error: "AAMMDD inválido" });
    return;
  }
  const summary = buildGateSummary(rootDir, aammdd);
  sendJson(res, summary.editionExists ? 200 : 404, summary);
}

/** #6447 Fatia 4 (achado 7): `POST /api/editions/:aammdd/gate/approve` —
 * grava a decisão "aprovado pelo painel" (`_internal/.step-4-decision.json`,
 * ver `stage4-decision.ts`). O consumo pelo orchestrator real (§4d de
 * `orchestrator-stage-4.md`, prosa fora deste repo de código) foi fechado
 * no #6444 — o gate lê essa decisão via `resolveStage4DecisionForConsumption`
 * antes de montar o resumo completo. Corpo opcional `{force?: boolean}` —
 * sem `force`, um 2º clique sobre uma decisão já `approved` responde 409
 * (nunca sobrescreve em silêncio); com `force: true` (o editor já confirmou
 * um dialog no client), sobrescreve com novo timestamp.
 *
 * #14134: corpo também leva `content_hashes` — os hashes de `02-reviewed.md`/
 * `03-social.md` que o `GET .../gate` devolveu quando o painel carregou. Se o
 * conteúdo em disco não bate mais (outra sessão escreveu depois, arquivo
 * novo, ou a página é anterior ao #14134 e não manda hashes), responde 409
 * `contentChanged` pedindo recarregar, mesmo com `force` — mesmo padrão do
 * warn-before-save (#3729). A decisão gravada carrega esses hashes, e o
 * consumo no gate (`--content-files`) exige que eles batam na máquina da
 * sessão, o que cobre o painel servindo versão anterior em outra máquina. */
async function handleGateApprove(
  rootDir: string,
  req: IncomingMessage,
  res: ServerResponse,
  aammdd: string,
): Promise<void> {
  if (!AAMMDD_RE.test(aammdd)) {
    sendJson(res, 400, { error: "AAMMDD inválido" });
    return;
  }
  const editionDir = editionDirFor(rootDir, aammdd);
  if (!existsSync(editionDir)) {
    sendJson(res, 404, { error: "edição não encontrada" });
    return;
  }
  let body: unknown;
  try {
    const raw = await readRequestBody(req, REVIEW_MAX_BODY_BYTES);
    body = raw.trim() === "" ? {} : JSON.parse(raw);
  } catch {
    sendJson(res, 400, { error: "corpo da request precisa ser JSON válido" });
    return;
  }
  const force = (body as { force?: unknown } | null)?.force === true;
  const shownHashes = parseGateContentHashes((body as { content_hashes?: unknown } | null)?.content_hashes);
  const currentHashes = computeGateContentHashes(editionDir);
  const changedFiles = changedGateContentFiles(shownHashes, currentHashes);
  const existing = readStage4Decision(editionDir);
  const action = decideGateApproveAction(existing, force, changedFiles);
  if (action.kind === "content_changed") {
    sendJson(res, 409, {
      ok: false,
      contentChanged: true,
      changedFiles: action.files,
      error:
        `O conteúdo mudou em disco desde que o painel carregou (${action.files.join(", ")}). ` +
        "Recarregue o painel e revise a versão atual antes de aprovar.",
    });
    return;
  }
  if (action.kind === "conflict") {
    sendJson(res, 409, { ok: false, conflict: true, decision: action.existing });
    return;
  }
  const decision = writeStage4ApprovedDecision(editionDir, { contentHashes: currentHashes });
  sendJson(res, 200, { ok: true, decision });
}

/** #9673: `POST /api/editions/:aammdd/gate/generic-study` — corpo
 * `{url, resposta: "sim"|"nao"}`; grava a resposta explícita do editor à
 * pergunta 🔎 em `_internal/04-generic-study-feedback.json` (lógica em
 * `recordGenericStudyAnswerFromPanel`). Sem clique, o item segue `nao_lido`. */
async function handleGateGenericStudy(
  rootDir: string,
  req: IncomingMessage,
  res: ServerResponse,
  aammdd: string,
): Promise<void> {
  if (!AAMMDD_RE.test(aammdd)) {
    sendJson(res, 400, { error: "AAMMDD inválido" });
    return;
  }
  const editionDir = editionDirFor(rootDir, aammdd);
  if (!existsSync(editionDir)) {
    sendJson(res, 404, { error: "edição não encontrada" });
    return;
  }
  let body: unknown;
  try {
    const raw = await readRequestBody(req, REVIEW_MAX_BODY_BYTES);
    body = raw.trim() === "" ? {} : JSON.parse(raw);
  } catch {
    sendJson(res, 400, { error: "corpo da request precisa ser JSON válido" });
    return;
  }
  const out = recordGenericStudyAnswerFromPanel(editionDir, body);
  sendJson(res, out.status, out.body);
}

/** #6447 Fatia 4 (achado 9): `GET /api/editions/:aammdd/images` — galeria de
 * imagens por destaque + É IA?, leitura pura de disco (nunca lança, ver
 * `buildImagesGallery`). */
function handleImagesGallery(rootDir: string, aammdd: string, res: ServerResponse): void {
  const gallery = buildImagesGallery(rootDir, aammdd);
  sendJson(res, gallery.available ? 200 : 404, gallery);
}

/** #6447 Fatia 4 (achados 6 + 9): `POST /api/editions/:aammdd/images/:target/regenerate`
 * — dispara a cadeia de regeneração de imagem pra `target` (d1/d2/d3/eia) em
 * BACKGROUND (ver docstring de `startRegenerateJob` — chamada de API paga,
 * pode levar dezenas de segundos; a resposta HTTP retorna assim que o job é
 * disparado, o client faz polling em `GET .../images` pro campo
 * `regenerating`). Duplo-clique enquanto já `running` responde 200 com
 * `alreadyRunning: true` sem disparar um 2º processo. */
function handleImagesRegenerate(rootDir: string, aammdd: string, target: string, res: ServerResponse): void {
  const result = startRegenerateJob(rootDir, aammdd, target);
  if (!result.ok) {
    sendJson(res, 400, { ok: false, error: result.error });
    return;
  }
  sendJson(res, 200, { ok: true, alreadyRunning: result.alreadyRunning, job: result.job });
}

function handleReviewGet(rootDir: string, aammdd: string, slug: string, res: ServerResponse): void {
  if (!isReviewSlug(slug)) {
    sendJson(res, 400, { error: "arquivo de revisão desconhecido", slug });
    return;
  }
  // #3723: pull best-effort do Drive (#494) removido — #3636 aposentou o
  // Drive sync do fluxo diário, então a pasta da edição nunca mais existe lá
  // e a chamada só desperdiçava latência a cada GET (spawnSync + falha
  // silenciosa garantida).
  const state = readReviewFile(rootDir, aammdd, slug);
  sendJson(res, state.ok ? 200 : 400, state);
}

function handleReviewDiff(rootDir: string, aammdd: string, slug: string, res: ServerResponse): void {
  if (!isReviewSlug(slug)) {
    sendJson(res, 400, { error: "arquivo de revisão desconhecido", slug });
    return;
  }
  const diff = computeReviewDiff(rootDir, aammdd, slug);
  sendJson(res, diff.ok ? 200 : 400, diff);
}

function handleReviewLint(rootDir: string, aammdd: string, slug: string, res: ServerResponse): void {
  if (!isReviewSlug(slug)) {
    sendJson(res, 400, { error: "arquivo de revisão desconhecido", slug });
    return;
  }
  const state = readReviewFile(rootDir, aammdd, slug);
  if (!state.ok || !state.exists) {
    sendJson(res, 200, { ok: true, checks: [], skipped: [], note: "arquivo ainda não existe — nada pra lintar" });
    return;
  }
  const report = runReviewLints(rootDir, editionDirFor(rootDir, aammdd), slug, state.content);
  sendJson(res, 200, report);
}

function handleReviewPreview(rootDir: string, aammdd: string, res: ServerResponse): void {
  const preview = buildReviewPreviewHtml(editionDirFor(rootDir, aammdd), aammdd);
  sendHtml(res, preview.ok ? 200 : 422, preview.html, PREVIEW_CSP);
}

/** #3663: preview HTML do conteúdo social (`03-social.md`), análogo ao
 * preview de e-mail acima mas pro card LinkedIn/Facebook/Instagram — pedido
 * da issue: "só markdown cru" não deixava erro de formatação visível antes
 * de aprovar o gate do Stage 4. Mesmo status 200/422 e mesmo tipo de conteúdo
 * (`text/html`) do preview de e-mail. */
function handleReviewSocialPreview(rootDir: string, aammdd: string, res: ServerResponse): void {
  const preview = buildSocialPreviewHtml(editionDirFor(rootDir, aammdd), aammdd);
  sendHtml(res, preview.ok ? 200 : 422, preview.html, PREVIEW_CSP);
}

/** #6447 Fatia 3: `POST /api/editions/:aammdd/review/:slug/preview-draft` —
 * renderiza o preview a partir do texto NO CORPO da request (ainda não salvo
 * em disco), pro split view com re-render por debounce. NUNCA escreve em
 * disco, nunca atualiza `_internal/studio-review-baseline/*`, nunca conta
 * como "salvo" pra fins de conflito (#3729) — é puramente leitura+render,
 * miolo em `buildReviewPreviewDraftHtml` (studio-review.ts). Resposta é JSON
 * (não HTML cru como `.../preview.html`/`.../social-preview.html` acima):
 * o cliente precisa distinguir sucesso/erro pra aplicar o guard de
 * sequência (descartar resposta fora de ordem) antes de tocar o DOM. Corpo
 * malformado (Markdown incompleto no meio da digitação) nunca lança daqui —
 * `buildReviewPreviewDraftHtml`/`extractContent`/`renderHTML` já são
 * fail-soft (viram `{ok:false, html: errorHtml(...)}`), e este handler ainda
 * embrulha a chamada num try/catch por defesa em profundidade. */
async function handleReviewPreviewDraft(
  rootDir: string,
  req: IncomingMessage,
  res: ServerResponse,
  aammdd: string,
  slug: string,
): Promise<void> {
  // #6447 review (code-reviewer F1): mesmo guard de formato que
  // handleGateSummary/handleReviewHighlightsGet já usam (#6449) — sem isso,
  // um `aammdd` malformado (`..`/separador de path) chegaria direto em
  // `resolveEditionDir` antes dessa rede de segurança.
  if (!AAMMDD_RE.test(aammdd)) {
    sendJson(res, 400, { error: "AAMMDD inválido" });
    return;
  }
  if (!isReviewSlug(slug)) {
    sendJson(res, 400, { error: "arquivo de revisão desconhecido", slug });
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(await readRequestBody(req, REVIEW_MAX_BODY_BYTES));
  } catch {
    sendJson(res, 400, { error: "corpo da request precisa ser JSON válido" });
    return;
  }
  const parsed = body as { content?: unknown } | null;
  const content = parsed?.content;
  if (typeof content !== "string") {
    sendJson(res, 400, { error: "campo 'content' (string) é obrigatório no corpo" });
    return;
  }
  try {
    const preview = buildReviewPreviewDraftHtml(editionDirFor(rootDir, aammdd), aammdd, slug, content);
    sendJson(res, preview.ok ? 200 : 422, preview);
  } catch (e) {
    sendJson(res, 500, { ok: false, error: (e as Error).message });
  }
}

/** #achado-260716: as imagens da edição (`04-d1-2x1.jpg` etc, geradas pela
 * Etapa 3) não apareciam no preview do painel de revisão — `renderHTML` do
 * pipeline produz `<img src="{{IMG:filename}}">`, um placeholder que só a
 * pipeline REAL resolve (upload público + substituição). `handleReviewPreview`
 * agora aponta esses placeholders pra esta rota, que serve o arquivo já
 * gerado em disco pela edição — sem subir nada publicamente cedo demais. */
function handleReviewImage(rootDir: string, aammdd: string, filename: string, res: ServerResponse): void {
  const resolved = resolveReviewImagePath(editionDirFor(rootDir, aammdd), filename);
  if (!resolved) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  const body = readFileSync(resolved);
  res.writeHead(200, { "Content-Type": mimeFor(resolved), "Content-Length": body.length, "Cache-Control": "no-store" });
  res.end(body);
}

async function handleReviewSave(
  rootDir: string,
  req: IncomingMessage,
  res: ServerResponse,
  aammdd: string,
  slug: string,
): Promise<void> {
  if (!isReviewSlug(slug)) {
    sendJson(res, 400, { error: "arquivo de revisão desconhecido", slug });
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(await readRequestBody(req, REVIEW_MAX_BODY_BYTES));
  } catch {
    sendJson(res, 400, { error: "corpo da request precisa ser JSON válido" });
    return;
  }
  const parsed = body as { content?: unknown; expectedModifiedAt?: unknown; force?: unknown } | null;
  const content = parsed?.content;
  if (typeof content !== "string") {
    sendJson(res, 400, { error: "campo 'content' (string) é obrigatório no corpo" });
    return;
  }
  // #3729: `expectedModifiedAt` (mtime ISO visto pelo client ao abrir o
  // painel, ou `null` quando o arquivo ainda não existia) é opcional — campo
  // ausente do corpo mantém compat com clients antigos (pula a checagem de
  // divergência, mesmo comportamento de antes). `force: true` ignora
  // divergência detectada (editor já confirmou no dialog de conflito).
  let expectedModifiedAt: string | null | undefined;
  if (parsed && "expectedModifiedAt" in parsed) {
    const raw = parsed.expectedModifiedAt ?? null;
    if (raw !== null && typeof raw !== "string") {
      sendJson(res, 400, { error: "campo 'expectedModifiedAt' precisa ser string ISO ou null" });
      return;
    }
    expectedModifiedAt = raw;
  }
  const force = parsed?.force === true;
  const result = saveReviewFile(rootDir, aammdd, slug, content, { expectedModifiedAt, force });
  const status = result.ok ? 200 : result.conflict ? 409 : 400;
  sendJson(res, status, result);
}

/**
 * #3806 (Opção B spike): `PUT /api/editions/:aammdd/review/reviewed/destaque-title`
 * — edição visual de UM campo (título de destaque) na visão renderizada, sem
 * expor o Markdown cru. Corpo: `{n: 1|2|3, title: string, expectedModifiedAt?,
 * force?}` — mesmo shape de guard de conflito de `handleReviewSave` (#3729),
 * reusado sem duplicação via `applyDestaqueTitleEdit` (que já chama
 * `saveReviewFile` internamente). Resposta inclui `lint` (rede de segurança
 * de sempre, não bloqueia o save — mesmo comportamento do editor de MD: o
 * editor decide o que fazer com um lint vermelho).
 */
async function handleReviewFieldDestaqueTitle(
  rootDir: string,
  req: IncomingMessage,
  res: ServerResponse,
  aammdd: string,
): Promise<void> {
  let body: unknown;
  try {
    body = JSON.parse(await readRequestBody(req, REVIEW_MAX_BODY_BYTES));
  } catch {
    sendJson(res, 400, { error: "corpo da request precisa ser JSON válido" });
    return;
  }
  const parsed = body as { n?: unknown; title?: unknown; expectedModifiedAt?: unknown; force?: unknown } | null;
  const n = parsed?.n;
  if (n !== 1 && n !== 2 && n !== 3) {
    sendJson(res, 400, { error: "campo 'n' (1, 2 ou 3) é obrigatório no corpo" });
    return;
  }
  const title = parsed?.title;
  if (typeof title !== "string" || title.trim() === "") {
    sendJson(res, 400, { error: "campo 'title' (string não-vazia) é obrigatório no corpo" });
    return;
  }
  // #3729: mesmo contrato de expectedModifiedAt/force de handleReviewSave —
  // ver comentário lá pro rationale completo (não duplicado aqui).
  let expectedModifiedAt: string | null | undefined;
  if (parsed && "expectedModifiedAt" in parsed) {
    const raw = parsed.expectedModifiedAt ?? null;
    if (raw !== null && typeof raw !== "string") {
      sendJson(res, 400, { error: "campo 'expectedModifiedAt' precisa ser string ISO ou null" });
      return;
    }
    expectedModifiedAt = raw;
  }
  const force = parsed?.force === true;
  const result = applyDestaqueTitleEdit(rootDir, aammdd, n, title, { expectedModifiedAt, force });
  const status = result.ok ? 200 : result.conflict ? 409 : 400;
  sendJson(res, status, result);
}

/**
 * #6447 Fatia 2: `GET /api/editions/:aammdd/review/reviewed/highlights` —
 * leitura dos blocos DESTAQUE já estruturados (título por opção, corpo,
 * "por que isso importa", URL) pro painel "Editor por destaque". Mesmo
 * padrão fail-soft de `handleGateSummary` — nunca lança, `available: false`
 * com `note` quando `02-reviewed.md` ainda não existe.
 */
function handleReviewHighlightsGet(rootDir: string, aammdd: string, res: ServerResponse): void {
  if (!AAMMDD_RE.test(aammdd)) {
    sendJson(res, 400, { error: "AAMMDD inválido" });
    return;
  }
  const summary = readHighlightsSummary(rootDir, aammdd);
  sendJson(res, 200, summary);
}

/**
 * #6447 Fatia 2: `PUT /api/editions/:aammdd/review/reviewed/highlights/:n` —
 * edição estruturada de UM destaque inteiro (título final + URL + parágrafos
 * do corpo + "por que isso importa"), sem expor o Markdown cru. Corpo:
 * `{title, url, body: string[], whyMatters, expectedModifiedAt?, force?}` —
 * mesmo shape de guard de conflito de `handleReviewFieldDestaqueTitle`
 * (#3729), reusado sem duplicação via `applyHighlightBlockEdit` (que já
 * chama `saveReviewFile` internamente).
 */
async function handleReviewHighlightPut(
  rootDir: string,
  req: IncomingMessage,
  res: ServerResponse,
  aammdd: string,
  nRaw: string,
): Promise<void> {
  const n = parseInt(nRaw, 10);
  if (!Number.isInteger(n) || n < 1) {
    sendJson(res, 400, { error: "número de destaque inválido na URL" });
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(await readRequestBody(req, REVIEW_MAX_BODY_BYTES));
  } catch {
    sendJson(res, 400, { error: "corpo da request precisa ser JSON válido" });
    return;
  }
  const parsed = body as
    | {
        title?: unknown;
        url?: unknown;
        body?: unknown;
        whyMatters?: unknown;
        expectedModifiedAt?: unknown;
        force?: unknown;
      }
    | null;
  const title = parsed?.title;
  if (typeof title !== "string" || title.trim() === "") {
    sendJson(res, 400, { error: "campo 'title' (string não-vazia) é obrigatório no corpo" });
    return;
  }
  const url = parsed?.url;
  if (typeof url !== "string" || url.trim() === "") {
    sendJson(res, 400, { error: "campo 'url' (string não-vazia) é obrigatório no corpo" });
    return;
  }
  const bodyParas = parsed?.body;
  if (!Array.isArray(bodyParas) || !bodyParas.every((p) => typeof p === "string")) {
    sendJson(res, 400, { error: "campo 'body' (array de strings) é obrigatório no corpo" });
    return;
  }
  const whyMatters = parsed?.whyMatters;
  if (typeof whyMatters !== "string" || whyMatters.trim() === "") {
    sendJson(res, 400, { error: "campo 'whyMatters' (string não-vazia) é obrigatório no corpo" });
    return;
  }
  // #3729: mesmo contrato de expectedModifiedAt/force de handleReviewSave —
  // ver comentário lá pro rationale completo (não duplicado aqui).
  let expectedModifiedAt: string | null | undefined;
  if (parsed && "expectedModifiedAt" in parsed) {
    const raw = parsed.expectedModifiedAt ?? null;
    if (raw !== null && typeof raw !== "string") {
      sendJson(res, 400, { error: "campo 'expectedModifiedAt' precisa ser string ISO ou null" });
      return;
    }
    expectedModifiedAt = raw;
  }
  const force = parsed?.force === true;
  const result = applyHighlightBlockEdit(
    rootDir,
    aammdd,
    n,
    { title, url, body: bodyParas as string[], whyMatters },
    { expectedModifiedAt, force },
  );
  const status = result.ok ? 200 : result.conflict ? 409 : 400;
  sendJson(res, status, result);
}

function handleReviewResetBaseline(rootDir: string, aammdd: string, slug: string, res: ServerResponse): void {
  if (!isReviewSlug(slug)) {
    sendJson(res, 400, { error: "arquivo de revisão desconhecido", slug });
    return;
  }
  const result = resetBaseline(rootDir, aammdd, slug);
  sendJson(res, result.ok ? 200 : 400, result);
}

// ── #3602: CRM simples de apoios apoia.se ───────────────────────────────

// Corpo pequeno (nome + emails + notas livres) — 200KB é generoso e mantém o
// mesmo teto de proteção contra corpo absurdo dos outros handlers de escrita.
const APOIOS_MAX_BODY_BYTES = 200_000;

/** `GET /api/apoios` — contatos + status cruzado + campanha (#3602). Sempre
 * 200: `buildApoiosData` é fail-soft (data/ ausente, credenciais ausentes,
 * 401 da apoia.se viram `error` no payload, nunca uma exceção). */
function handleApiApoiosGet(rootDir: string, res: ServerResponse): void {
  buildApoiosData(rootDir)
    .then((data) => sendJson(res, 200, data))
    .catch((e) => sendJson(res, 500, { error: (e as Error).message }));
}

/** `POST /api/apoios/refresh` — botão "Atualizar status" (#3859, as DUAS
 * metades): (1) drena notificações "novo apoio" do Gmail pessoal e importa
 * contato automaticamente pra apoiador ainda não cadastrado; (2) força
 * re-consulta do mês corrente na apoia.se, mas só pra contatos AINDA NÃO
 * confirmados como "apoiando" (protege o teto de 5.000 req/mês) — ver
 * `refreshApoiosData` em `apoios-data.ts`. Sempre 200: fail-soft no mesmo
 * padrão de `handleApiApoiosGet` (falha de qualquer uma das duas etapas vira
 * `error` no payload, nunca derruba a outra nem a rota). */
function handleApiApoiosRefresh(
  rootDir: string,
  res: ServerResponse,
  gmailDrain?: () => Promise<DrainApoiaSeResult>,
): void {
  refreshApoiosData(rootDir, { gmailDrain })
    .then((data) => sendJson(res, 200, data))
    .catch((e) => sendJson(res, 500, { error: (e as Error).message }));
}

/** Único ponto de mapeamento resultado→status HTTP pra mutação que pode
 * alvejar um id inexistente (update) — evita duplicar (e desalinhar) o
 * `result.error.includes("não encontrado") ? 404 : 400` caso outra mutação
 * do mesmo tipo apareça no futuro. (#3844: a outra chamadora, outreach, foi
 * removida.) */
function sendApoiosMutationResult(res: ServerResponse, result: ApoiosMutationResult): void {
  if (result.ok) {
    sendJson(res, 200, result);
    return;
  }
  sendJson(res, result.error.includes("não encontrado") ? 404 : 400, result);
}

async function handleApiApoiosUpdate(
  rootDir: string,
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
): Promise<void> {
  let raw: string;
  try {
    raw = await readRequestBody(req, APOIOS_MAX_BODY_BYTES);
  } catch (e) {
    sendJson(res, 413, { error: (e as Error).message });
    return;
  }
  const parsed = parseUpdateContactBody(raw);
  if (!parsed.ok) {
    sendJson(res, 400, { error: parsed.error });
    return;
  }
  const result = updateContactById(rootDir, id, parsed.value);
  sendApoiosMutationResult(res, result);
}

// #3924: seção "Caixas" — handlers movidos pra ./routes/boxes.ts (#5894).

// ── #3848: status de todas as integrações (APIs + MCPs) ────────────────

/** `GET /api/integrations` — status de todas as integrações (#3848). Sempre
 * 200: `buildIntegrationsData` é fail-soft por design (cada integração é
 * avaliada isoladamente, nenhum probe individual derruba a resposta).
 * `?refresh=1` bypassa o cache de 5min (botão "Atualizar" da UI). */
function handleApiIntegrations(
  rootDir: string,
  req: IncomingMessage,
  res: ServerResponse,
  fetchImpl?: typeof fetch,
): void {
  const forceRefresh = new URL(req.url ?? "/", "http://localhost").searchParams.get("refresh") === "1";
  buildIntegrationsData(rootDir, { forceRefresh, fetchImpl })
    .then((data) => sendJson(res, 200, data))
    .catch((e) => sendJson(res, 500, { error: (e as Error).message }));
}

// ── #4041: inventário de UTMs × conversão × clique ─────────────────────

/** `GET /api/utms` — inventário do registry cruzado com Beehiiv (conversão)
 * e Brevo (clique), mais o drift nos dois sentidos. Sempre 200:
 * `buildUtmsData` é fail-soft por design (cada fonte externa vira campo
 * `error` próprio). `?refresh=1` bypassa o cache de 10min. */
function handleApiUtms(rootDir: string, req: IncomingMessage, res: ServerResponse): void {
  const forceRefresh = new URL(req.url ?? "/", "http://localhost").searchParams.get("refresh") === "1";
  buildUtmsData(rootDir, { forceRefresh })
    .then((data) => sendJson(res, 200, data))
    .catch((e) => sendJson(res, 500, { error: (e as Error).message }));
}

/** `PUT /api/utms/:id` — edita METADADOS editoriais de um emissor
 * (description/status/note). Nunca os VALORES de UTM: `saveUtmMetadata`
 * rejeita (400) qualquer campo fora da allowlist, porque um source/campaign
 * editado pela UI dessincronizaria a página do que o emissor realmente
 * produz (ver header de studio-utms.ts). */
async function handleApiUtmsPut(
  rootDir: string,
  id: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let patch: Record<string, unknown>;
  try {
    const raw = await readRequestBody(req, 64 * 1024);
    patch = JSON.parse(raw || "{}");
  } catch (e) {
    sendJson(res, 400, { ok: false, error: `corpo inválido: ${(e as Error).message}` });
    return;
  }
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    sendJson(res, 400, { ok: false, error: "corpo precisa ser um objeto JSON" });
    return;
  }
  const result = saveUtmMetadata(rootDir, id, patch);
  sendJson(res, result.ok ? 200 : 400, result);
}

// ── #4270: catálogo read-only de skills (.claude/skills/*/SKILL.md) ────

/** `GET /api/skills` — inventário das skills versionadas, gerado do
 * filesystem (`buildSkillsData`). Sempre 200: leitura local só de arquivos
 * pequenos, sem rede/credencial — o único jeito de falhar é `rootDir`
 * inacessível, que já quebraria o server inteiro antes de chegar aqui. */
function handleApiSkills(rootDir: string, res: ServerResponse): void {
  try {
    sendJson(res, 200, buildSkillsData(rootDir));
  } catch (e) {
    sendJson(res, 500, { error: (e as Error).message });
  }
}

// ── #4799: status de todas as tasks agendadas (registro declarativo) ──

/** `GET /api/tasks` — status de TODAS as `SCHEDULED_TASKS` (#4799): armada?
 * última execução (quando/duração/resultado/trecho de log)? próxima
 * prevista? atraso? Sempre 200: `buildTasksData` é fail-soft por task
 * (mesmo padrão de `handleApiIntegrations`/`buildIntegrationsData`).
 * `?refresh=1` bypassa o cache de 2min (botão "Atualizar" da UI). */
function handleApiTasks(rootDir: string, req: IncomingMessage, res: ServerResponse): void {
  try {
    const forceRefresh = new URL(req.url ?? "/", "http://localhost").searchParams.get("refresh") === "1";
    sendJson(res, 200, buildTasksData(rootDir, { forceRefresh }));
  } catch (e) {
    sendJson(res, 500, { error: (e as Error).message });
  }
}

// ── #5236: custo por leitor por canal ──

/** `GET /api/ads` — custo por leitor por canal (#5236): qual canal traz
 * leitor mais barato? abertura da coorte vs. base? orçamento do mês
 * consumido? degradação desde o snapshot anterior? Sempre 200:
 * `buildAdsData` é fail-soft por camada (spend/snapshot/origem — nunca
 * lança, mesmo em sessão cloud sem `data/`). `?refresh=1` bypassa os 2
 * caches (o de `buildAdsData` E o de `buildAdsCampaignEconomics`).
 *
 * **`campaignEconomics` (#7536, "Economia da campanha ao vivo") entra
 * SEMPRE junto** — mesma rota, campo a mais no JSON, não uma rota nova
 * (o payload de `buildAdsData` já é a resposta inteira desta rota há
 * tempo; adicionar um 2º `await` aqui é mais barato que espalhar a tela em
 * 2 fetches do lado do cliente). `buildAdsCampaignEconomics` é assíncrona
 * (bate em Google Ads/Microsoft Ads/Kit ao vivo, cache PRÓPRIO de 10min —
 * ver docstring dela) — por isso este handler virou `.then/.catch`, mesmo
 * padrão de `handleApiMetrics`. */
function handleApiAds(rootDir: string, req: IncomingMessage, res: ServerResponse): void {
  const forceRefresh = new URL(req.url ?? "/", "http://localhost").searchParams.get("refresh") === "1";
  // #8292: 1 provider memoizado compartilhado entre buildAdsData e
  // buildAdsCampaignEconomics — lê o store unificado no MÁXIMO 1 vez por
  // request (só se/quando alguma das duas de fato precisar, nunca eager),
  // em vez de cada função reler do zero (era a causa dos 77s×2 medidos em
  // produção que deixaram `/api/ads` sem responder).
  const storePath = resolve(rootDir, "data", "diaria-subscribers", "diaria-subscribers.db");
  const storeResultProvider = makeMemoizedStoreResultProvider(storePath);
  let adsData: ReturnType<typeof buildAdsData>;
  try {
    adsData = buildAdsData(rootDir, { forceRefresh, storeResultProvider });
  } catch (e) {
    sendJson(res, 500, { error: (e as Error).message });
    return;
  }
  buildAdsCampaignEconomics(rootDir, { forceRefresh, storeResultProvider })
    .then((campaignEconomics) => sendJson(res, 200, { ...adsData, campaignEconomics }))
    .catch((e) => sendJson(res, 500, { error: (e as Error).message }));
}

// ── #7178: painel de métricas de negócio (baseline/queda/metas/decomposição) ──

/** `GET /api/metrics` — as 4 zonas do painel `/metricas` (#7178): baseline
 * das 8 métricas de F4, base-ativa decomposta por plataforma vs. snapshot
 * anterior, placar das metas de F5, e cadastros-dia decomposto por classe.
 * Sempre 200: `buildMetricsData` é fail-soft por camada (captura-log/store
 * diaria-subscribers/snapshot Beehiiv/metas.json — nunca lança, mesmo em
 * sessão cloud sem `data/`). `?refresh=1` bypassa o cache de 10min. */
function handleApiMetrics(rootDir: string, req: IncomingMessage, res: ServerResponse): void {
  const forceRefresh = new URL(req.url ?? "/", "http://localhost").searchParams.get("refresh") === "1";
  buildMetricsData(rootDir, { forceRefresh })
    .then((data) => sendJson(res, 200, data))
    .catch((e) => sendJson(res, 500, { error: (e as Error).message }));
}

// ── #6590: busca por e-mail + coorte por migração (store diaria-subscribers) ──

/** `GET /api/subscribers/search?email=...` — timeline unificada das 3
 * plataformas pra 1 e-mail (#6590). `email` ausente/vazio devolve 200 com
 * `subscribers: []` em vez de 400 — a página em branco (sem busca ainda)
 * é um estado normal da UI, não um erro. Sempre 200: `searchSubscribersByEmail`
 * é fail-soft (mesmo padrão de `handleApiAds`). Read-only — nenhum verbo
 * além de GET nesta rota, de propósito (ver studio-subscribers.ts). */
function handleApiSubscribersSearch(rootDir: string, req: IncomingMessage, res: ServerResponse): void {
  try {
    const email = (new URL(req.url ?? "/", "http://localhost").searchParams.get("email") ?? "").trim();
    if (!email) {
      sendJson(res, 200, { query: "", db: { dbPath: "", hasDataDir: false, available: false, error: null }, subscribers: [], note: "" });
      return;
    }
    sendJson(res, 200, searchSubscribersByEmail(rootDir, email));
  } catch (e) {
    sendJson(res, 500, { error: (e as Error).message });
  }
}

/** `GET /api/subscribers/cohort` — visão de coorte: subscribers por
 * plataforma, migrações pairwise, reativação via Brevo, relatório de
 * não-casados (#6589) — toda métrica cross-plataforma com a nota de piso
 * ao lado (#6590 critério de pronto). Sempre 200, fail-soft. */
function handleApiSubscribersCohort(rootDir: string, res: ServerResponse): void {
  try {
    sendJson(res, 200, buildSubscribersCohortData(rootDir));
  } catch (e) {
    sendJson(res, 500, { error: (e as Error).message });
  }
}

/** `GET /api/subscribers/cohort-origem?from=YYYY-MM-DD&to=YYYY-MM-DD` —
 * coorte de aquisição por dia de cadastro (BRT) × classe de aquisição ×
 * `utm_source`, 1 linha por subscriber resolvido (#7916, fatia 2/N). `from`/
 * `to` opcionais, inclusive, dia BRT. Fail-soft para os casos conhecidos
 * (sem `data/`, store vazio); erro inesperado ainda vira 500. */
function handleApiSubscribersCohortOrigem(rootDir: string, req: IncomingMessage, res: ServerResponse): void {
  try {
    const params = new URL(req.url ?? "/", "http://localhost").searchParams;
    const from = params.get("from")?.trim() || undefined;
    const to = params.get("to")?.trim() || undefined;
    sendJson(res, 200, buildAcquisitionCohortData(rootDir, { from, to }));
  } catch (e) {
    sendJson(res, 500, { error: (e as Error).message });
  }
}

/** `GET /api/subscribers/cohort-apoiadores?from=YYYY-MM-DD&to=YYYY-MM-DD` —
 * mesma coorte de aquisição, com o vínculo assinante↔apoiador por e-mail
 * agregado por bucket (#7916, fatia 5/N). Fail-soft: `data/` ausente, sem
 * ingestão, ou dados de apoio indisponíveis nesta sessão (env ausente,
 * contacts.jsonl corrompido) — `apoiadorDataError` documenta o motivo,
 * nunca vira exceção. Erro inesperado ainda vira 500. */
function handleApiSubscribersCohortApoiadores(rootDir: string, req: IncomingMessage, res: ServerResponse): void {
  try {
    const params = new URL(req.url ?? "/", "http://localhost").searchParams;
    const from = params.get("from")?.trim() || undefined;
    const to = params.get("to")?.trim() || undefined;
    sendJson(res, 200, buildApoiadorCohortData(rootDir, { from, to }));
  } catch (e) {
    sendJson(res, 500, { error: (e as Error).message });
  }
}

/** `GET /api/onboarding/funnel` (#7917) — snapshot do funil de onboarding
 * (detectado → e-mail1 → e-mail2 → e-mail3 D+10: rascunho/agendado/enviado/
 * skip/falha) sobre o estado LOCAL de `data/onboarding/store.json` — NUNCA
 * consulta a Brevo/Kit ao vivo (ver docstring de `studio-onboarding.ts`,
 * motivo é a cota de 100 req/hora da família `/emailCampaigns*`). Fail-soft
 * por construção — `buildOnboardingFunnelData` nunca lança pros casos
 * conhecidos (sem `data/`, sem store ainda, apoia.se indisponível). */
function handleApiOnboardingFunnel(rootDir: string, res: ServerResponse): void {
  try {
    sendJson(res, 200, buildOnboardingFunnelData(rootDir));
  } catch (e) {
    sendJson(res, 500, { error: (e as Error).message });
  }
}

/** `GET /api/onboarding/form-results` (#12583) — resultado parcial do
 * formulário: lê AO VIVO as respostas do Worker (mesmo endpoint e token do
 * executor) + a origem de cada uma no store local. Só leitura. Falha
 * conhecida (endpoint/token ausente, Worker fora) volta 200 com
 * `available: false` e o motivo, para a página mostrar. */
async function handleApiOnboardingFormResults(rootDir: string, res: ServerResponse): Promise<void> {
  try {
    sendJson(res, 200, await buildFormResultsView(rootDir));
  } catch (e) {
    sendJson(res, 500, { error: (e as Error).message });
  }
}

/** `POST /api/onboarding/funnel/refresh-brevo` (#7917) — botão "Atualizar
 * via Brevo": consulta ao vivo SÓ as campanhas `email3_campaign_id`
 * distintas ainda em `campaign_created` (dedup — nunca 1 GET por
 * assinante), reconstrói o snapshot com esse estado sobreposto. Somente
 * observacional (GET puro na Brevo, `brevoGetCampaign`) — nunca cria,
 * agenda ou cancela nada. Sem `BREVO_DIARIA_API_KEY` configurada nesta
 * sessão: 200 com o snapshot LOCAL de qualquer forma (mesmo padrão de
 * `handleApiOnboardingFunnel`) + o campo `refreshWarning` no payload, que o
 * painel /assinantes mostra no topo como item de ação ("Configurar
 * BREVO_DIARIA_API_KEY nesta sessão", #10606) — refresh é um extra, sua
 * ausência não deveria derrubar o painel. Falha de rede por campanha isolada vira
 * `falha_consulta` só pras entradas daquela campanha (`buildOnboardingFunnelData`
 * já trata isso), nunca 500 pro payload inteiro. */
function handleApiOnboardingFunnelRefresh(rootDir: string, res: ServerResponse): void {
  const apiKey = (process.env.BREVO_DIARIA_API_KEY ?? "").trim();
  if (!apiKey) {
    try {
      sendJson(res, 200, {
        ...buildOnboardingFunnelData(rootDir),
        refreshWarning: "BREVO_DIARIA_API_KEY ausente nesta sessão — snapshot local, sem refresh ao vivo.",
      });
    } catch (e) {
      sendJson(res, 500, { error: (e as Error).message });
    }
    return;
  }
  (async () => {
    const campaignIds = listPendingBrevoCampaignIds(rootDir);
    const { states, failed, errors } = await refreshBrevoCampaignStates(apiKey, campaignIds);
    // #7917 item 5 (fleet review PR #8955): antes, `errors`/`attempted` eram
    // descartados aqui — uma falha de rede/API por campanha virava
    // `falha_consulta` silenciosa nas entradas afetadas, mas o editor não
    // tinha como saber POR QUE sem ir direto no log do processo. Loga cada
    // erro no servidor e devolve a lista crua no payload (`refreshErrors`)
    // pra UI mostrar ao lado das linhas afetadas, sem custo extra de
    // requisição.
    for (const err of errors) {
      console.error(`[onboarding-funnel-refresh] campanha ${err.campaignId}: ${err.message}`);
    }
    const data = buildOnboardingFunnelData(rootDir, { brevoCampaignStates: states, brevoFailedCampaignIds: failed });
    return { ...data, refreshErrors: errors };
  })()
    .then((data) => sendJson(res, 200, data))
    .catch((e) => sendJson(res, 500, { error: (e as Error).message }));
}

/** `POST /api/painel/eia/refresh` — botão "Atualizar É IA?" (#3861): regenera
 * SÓ `data/poll-eia-summary.json` local a partir dos endpoints públicos do
 * worker poll (`refreshPollEiaSummaryLocal`) — NUNCA dispara o push paralelo
 * pro KV do clarice-dashboard que o CLI `--push` faz (ver docstring do
 * módulo). Sempre 200: `refreshPollEiaSummaryLocal` é fail-soft por
 * construção (data/editions ausente, sem edições, falha de rede/escrita
 * viram `{ok:false,error}`, nunca uma exceção).
 * `?force=1` (#3882) — o botão sempre manda essa flag — ignora o cache TTL
 * curto de `refreshPollEiaSummaryLocal` e garante um fetch novo ao worker poll. */
function handleApiPainelEiaRefresh(rootDir: string, req: IncomingMessage, res: ServerResponse): void {
  const force = new URL(req.url ?? "/", "http://localhost").searchParams.get("force") === "1";
  refreshPollEiaSummaryLocal({ rootDir, force })
    .then((result) => sendJson(res, 200, result))
    .catch((e) => sendJson(res, 500, { ok: false, error: (e as Error).message }));
}

/** Quanto o `close()` espera as escritas de pageview em andamento (#16814). */
const CLOSE_PAGEVIEW_WAIT_MS = 2000;

/**
 * Sobe o studio-server. `rootDir` default é `process.cwd()` (o repo aberto
 * no Claude Code); injete um tmpdir em testes.
 */
export async function startStudioServer(opts: StudioServerOptions = {}): Promise<StudioServer> {
  const rootDir = resolve(opts.rootDir ?? process.cwd());
  const runLogTailSize = opts.runLogTailSize ?? 50;
  const pollIntervalMs = opts.pollIntervalMs ?? 1000;
  const ghRun = opts.ghRun;
  const apoiosGmailDrain = opts.apoiosGmailDrain;
  const integrationsFetchImpl = opts.integrationsFetchImpl;

  // #16367: allowlist e Access lidos 1x no boot (mudou o .env, reinicie).
  const guard = opts.guardConfig ?? loadGuardConfig();
  const verifyAccess =
    guard.access && guard.access !== "incomplete"
      ? createAccessVerifier(guard.access, { fetchImpl: opts.accessFetchImpl })
      : null;
  let warnedNoAccess = false;
  // #16814: a escrita do pageview não é esperada pela requisição, mas é pelo
  // `close()`: senão ela recria `rootDir/data` depois de o chamador apagá-lo.
  const pendingPageviews = new Set<Promise<unknown>>();

  const route = (req: IncomingMessage, res: ServerResponse): void => {
    try {
      const urlPath = (req.url ?? "/").split("?")[0];
      // #15967/#15998: registra só DEPOIS de a rota resolver (404/405 = rota
      // inexistente, não conta) e sem await: a escrita é assíncrona e fail-soft.
      res.once("finish", () => {
        if (res.statusCode === 404 || res.statusCode === 405) return;
        const write = recordPageview(rootDir, urlPath, undefined, undefined, opts.pageviewIo);
        pendingPageviews.add(write);
        void write.finally(() => pendingPageviews.delete(write));
      });

      // #3559: exceção estreita ao invariante read-only (ver nota no topo do
      // arquivo) — só estas 3 rotas aceitam método de escrita, e só pra
      // AÇÕES do painel de revisão de conteúdo. Checadas ANTES do guard
      // genérico de método, senão cairiam no 405.
      const reviewFileMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/review\/([^/]+)$/);
      if (req.method === "PUT" && reviewFileMatch) {
        handleReviewSave(rootDir, req, res, reviewFileMatch[1], reviewFileMatch[2]).catch((e) =>
          sendJson(res, 500, { error: (e as Error).message }),
        );
        return;
      }
      // #3806 (Opção B spike): edição visual de campo — checada ANTES do
      // `resetBaselineMatch` abaixo por convenção (rotas de escrita mais
      // específicas primeiro), embora os regex não colidam de fato (`/lint`
      // vs `/destaque-title` são sufixos distintos).
      const destaqueTitleMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/review\/reviewed\/destaque-title$/);
      if (req.method === "PUT" && destaqueTitleMatch) {
        handleReviewFieldDestaqueTitle(rootDir, req, res, destaqueTitleMatch[1]).catch((e) =>
          sendJson(res, 500, { error: (e as Error).message }),
        );
        return;
      }
      // #6447 Fatia 2: edição estruturada de destaque inteiro — checada ANTES
      // do `resetBaselineMatch` abaixo, mesma disciplina do `destaqueTitleMatch`
      // acima (rotas de escrita mais específicas primeiro; regex não colide
      // de fato, `/highlights/:n` é sufixo distinto de `/reset-baseline`).
      const highlightPutMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/review\/reviewed\/highlights\/(\d+)$/);
      if (req.method === "PUT" && highlightPutMatch) {
        handleReviewHighlightPut(rootDir, req, res, highlightPutMatch[1], highlightPutMatch[2]).catch((e) =>
          sendJson(res, 500, { error: (e as Error).message }),
        );
        return;
      }
      const resetBaselineMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/review\/([^/]+)\/reset-baseline$/);
      if (req.method === "POST" && resetBaselineMatch) {
        handleReviewResetBaseline(rootDir, resetBaselineMatch[1], resetBaselineMatch[2], res);
        return;
      }
      // #6447 Fatia 3: preview reativo do split view — NUNCA escreve em disco
      // (ver docstring de handleReviewPreviewDraft), mas é POST (corpo com o
      // texto ainda-não-salvo) — mesma exceção estreita ao invariante
      // read-only das rotas de escrita acima, checada na mesma vizinhança por
      // sufixo distinto de `/reset-baseline`.
      const previewDraftMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/review\/([^/]+)\/preview-draft$/);
      if (req.method === "POST" && previewDraftMatch) {
        handleReviewPreviewDraft(rootDir, req, res, previewDraftMatch[1], previewDraftMatch[2]).catch((e) =>
          sendJson(res, 500, { error: (e as Error).message }),
        );
        return;
      }
      // #6447 Fatia 4 (achado 7): grava a decisão "aprovado pelo painel" —
      // exceção estreita ao invariante read-only, mesma vizinhança das
      // demais rotas de escrita de revisão acima.
      const gateApproveMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/gate\/approve$/);
      if (req.method === "POST" && gateApproveMatch) {
        handleGateApprove(rootDir, req, res, gateApproveMatch[1]).catch((e) =>
          sendJson(res, 500, { error: (e as Error).message }),
        );
        return;
      }
      // #9673: resposta sim/não do editor à pergunta 🔎 de estudo genérico.
      const gateGenericStudyMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/gate\/generic-study$/);
      if (req.method === "POST" && gateGenericStudyMatch) {
        handleGateGenericStudy(rootDir, req, res, gateGenericStudyMatch[1]).catch((e) =>
          sendJson(res, 500, { error: (e as Error).message }),
        );
        return;
      }
      // #6447 Fatia 4 (achados 6 + 9): dispara a cadeia de regeneração de
      // imagem em background — ver docstring de `handleImagesRegenerate`.
      const imagesRegenerateMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/images\/([^/]+)\/regenerate$/);
      if (req.method === "POST" && imagesRegenerateMatch) {
        handleImagesRegenerate(rootDir, imagesRegenerateMatch[1], decodeURIComponent(imagesRegenerateMatch[2]), res);
        return;
      }
      // #3602: exceção estreita ao invariante read-only, mesmo padrão do
      // #3559 acima — CRUD do CRM de apoios. Checada ANTES do guard
      // genérico de método. (#3862: a rota de criação manual,
      // `POST /api/apoios/contacts`, foi removida junto com o form — só a
      // edição de contato existente segue como mutação HTTP.)
      const apoiosUpdateMatch = urlPath.match(/^\/api\/apoios\/contacts\/([^/]+)$/);
      if (req.method === "PUT" && apoiosUpdateMatch) {
        handleApiApoiosUpdate(rootDir, req, res, decodeURIComponent(apoiosUpdateMatch[1])).catch((e) =>
          sendJson(res, 500, { error: (e as Error).message }),
        );
        return;
      }
      // #3859 (as duas metades): botão "Atualizar status" — import automático
      // via e-mail apoia.se (metade 1) + force-refresh seletivo do mês
      // corrente na apoia.se (metade 2). Mesmo tratamento das rotas de
      // escrita acima (checada antes do guard genérico de método).
      if (urlPath === "/api/apoios/refresh" && req.method === "POST") {
        handleApiApoiosRefresh(rootDir, res, apoiosGmailDrain);
        return;
      }
      // #3861: botão "Atualizar É IA?" — mesmo tratamento das rotas de
      // escrita acima (checada antes do guard genérico de método).
      if (urlPath === "/api/painel/eia/refresh" && req.method === "POST") {
        handleApiPainelEiaRefresh(rootDir, req, res);
        return;
      }
      // #7917: botão "Atualizar via Brevo" do painel de onboarding — mesmo
      // tratamento das rotas de refresh acima (checada antes do guard
      // genérico de método). Somente observacional, ver handler.
      if (urlPath === "/api/onboarding/funnel/refresh-brevo" && req.method === "POST") {
        handleApiOnboardingFunnelRefresh(rootDir, res);
        return;
      }
      // #3937: salvar a atribuição dos 3 slots de divulgação — checado ANTES
      // do save genérico de caixa logo abaixo (mesmo motivo do #3928 pra
      // "archived": o regex `/api/boxes/:slug` casaria "slots" também, já
      // que não tem barra adicional pra diferenciar).
      if (urlPath === "/api/boxes/slots" && req.method === "PUT") {
        handleApiBoxSlotsSave(rootDir, req, res).catch((e) =>
          sendJson(res, 500, { error: (e as Error).message }),
        );
        return;
      }
      // #8990: aplicar a troca de slot na edição corrente já stitched.
      if (urlPath === "/api/boxes/apply-to-edition" && req.method === "POST") {
        handleApiBoxApplyToEdition(rootDir, req, res).catch((e) => {
          console.error(`[studio-server] POST /api/boxes/apply-to-edition: ${(e as Error).stack ?? (e as Error).message}`);
          sendJson(res, 500, { error: (e as Error).message });
        });
        return;
      }
      // #4274: salvar o conteúdo dos slots A/B do PARA ENCERRAR — mesmo
      // motivo de checagem antecipada do bloco de "slots" acima (o regex
      // `/api/boxes/:slug` casaria "para-encerrar" também).
      if (urlPath === "/api/boxes/para-encerrar" && req.method === "PUT") {
        handleApiParaEncerrarSave(rootDir, req, res).catch((e) =>
          sendJson(res, 500, { error: (e as Error).message }),
        );
        return;
      }
      // #3924: seção "Caixas" — salvar 1 snippet. Mesmo tratamento das rotas
      // de escrita acima (checada antes do guard genérico de método).
      const boxSaveMatch = urlPath.match(/^\/api\/boxes\/([^/]+)$/);
      if (req.method === "PUT" && boxSaveMatch) {
        handleApiBoxSave(rootDir, req, res, decodeURIComponent(boxSaveMatch[1])).catch((e) =>
          sendJson(res, 500, { error: (e as Error).message }),
        );
        return;
      }
      // #4041: editar METADADOS de um emissor de UTM (description/status/note).
      // Antes do guard de método, como as demais rotas de escrita. Os VALORES
      // de UTM continuam read-only pela UI — `saveUtmMetadata` devolve 400.
      const utmMetaMatch = urlPath.match(/^\/api\/utms\/([^/]+)$/);
      if (req.method === "PUT" && utmMetaMatch) {
        handleApiUtmsPut(rootDir, decodeURIComponent(utmMetaMatch[1]), req, res).catch((e) =>
          sendJson(res, 500, { ok: false, error: (e as Error).message }),
        );
        return;
      }
      // #3928: criar caixa nova — POST /api/boxes (bare). Antes do guard de
      // método (mesma disciplina das rotas de escrita acima).
      if (urlPath === "/api/boxes" && req.method === "POST") {
        handleApiBoxCreate(rootDir, req, res).catch((e) =>
          sendJson(res, 500, { error: (e as Error).message }),
        );
        return;
      }
      // #8822: duplicar caixa — POST /api/boxes/:slug/duplicate. Mesmo
      // sufixo-não-colide-com-save do archive/unarchive logo abaixo.
      const boxDuplicateMatch = urlPath.match(/^\/api\/boxes\/([^/]+)\/duplicate$/);
      if (req.method === "POST" && boxDuplicateMatch) {
        handleApiBoxDuplicate(rootDir, decodeURIComponent(boxDuplicateMatch[1]), res);
        return;
      }
      // #3928: arquivar / restaurar caixa — POST /api/boxes/:slug/(archive|
      // unarchive). Regex com sufixo não colide com o save (`.../:slug$`).
      const boxArchiveMatch = urlPath.match(/^\/api\/boxes\/([^/]+)\/archive$/);
      if (req.method === "POST" && boxArchiveMatch) {
        handleApiBoxArchive(rootDir, decodeURIComponent(boxArchiveMatch[1]), res);
        return;
      }
      const boxUnarchiveMatch = urlPath.match(/^\/api\/boxes\/([^/]+)\/unarchive$/);
      if (req.method === "POST" && boxUnarchiveMatch) {
        handleApiBoxUnarchive(rootDir, decodeURIComponent(boxUnarchiveMatch[1]), res);
        return;
      }

      // #15438: marcar quem entrou no grupo do WhatsApp da aula pela página
      // de inscritos. Antes do guard de método, como as demais rotas de escrita.
      if (urlPath === "/api/aula-inscritos/grupo" && req.method === "POST") {
        handleApiAulaGrupo(req, res, rootDir).catch((e) => sendJson(res, 500, { ok: false, error: (e as Error).message }));
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "method not allowed — studio-server é read-only nesta fatia (#3555), exceto as rotas de ação do #3559/#3602/#3806/#3859/#3861/#3924/#3928/#6447" });
        return;
      }

      if (urlPath === "/api/state") {
        handleApiState(rootDir, res);
        return;
      }
      if (urlPath === "/api/events") {
        handleApiEvents(rootDir, req, res, { runLogTailSize, pollIntervalMs });
        return;
      }
      const editionMatch = urlPath.match(/^\/api\/editions\/([^/]+)$/);
      if (editionMatch) {
        handleApiEdition(rootDir, editionMatch[1], res);
        return;
      }
      if (urlPath === "/api/issues") {
        handleApiIssues(rootDir, res, ghRun);
        return;
      }
      // #3841 item 2/3: sequência cronológica de TODAS as rodadas — checada
      // ANTES do regex de `/api/round/:kind` abaixo (não colide, mas mesma
      // disciplina de ordenação das demais rotas de prefixo compartilhado
      // deste arquivo).
      if (urlPath === "/api/rounds") {
        handleApiRounds(rootDir, res);
        return;
      }
      // #3561: fila classificada + timeline de uma rodada overnight/develop.
      const roundMatch = urlPath.match(/^\/api\/round\/([^/]+)$/);
      if (roundMatch) {
        handleApiRound(rootDir, roundMatch[1], req, res);
        return;
      }
      // #3714: superfície de Relatórios — lista (JSON) + conteúdo (HTML).
      if (urlPath === "/api/reports") {
        handleApiReports(rootDir, res);
        return;
      }
      const reportContentMatch = urlPath.match(/^\/relatorios\/([^/]+)$/);
      if (reportContentMatch) {
        handleReportContent(rootDir, decodeURIComponent(reportContentMatch[1]), res);
        return;
      }
      // #3602: CRM de apoios — GET (POST/PUT de mutação já tratados acima,
      // antes do guard de método).
      if (urlPath === "/api/apoios") {
        handleApiApoiosGet(rootDir, res);
        return;
      }
      // #3848: status de todas as integrações (APIs + MCPs).
      if (urlPath === "/api/integrations") {
        handleApiIntegrations(rootDir, req, res, integrationsFetchImpl);
        return;
      }
      // #4041: inventário de UTMs × conversão × clique.
      if (urlPath === "/api/utms") {
        handleApiUtms(rootDir, req, res);
        return;
      }
      // #4270: catálogo read-only de skills.
      if (urlPath === "/api/skills") {
        handleApiSkills(rootDir, res);
        return;
      }
      // #4799: status de todas as tasks agendadas.
      if (urlPath === "/api/tasks") {
        handleApiTasks(rootDir, req, res);
        return;
      }
      // #5236: custo por leitor por canal.
      if (urlPath === "/api/ads") {
        handleApiAds(rootDir, req, res);
        return;
      }
      // #7178: painel de métricas de negócio.
      if (urlPath === "/api/metrics") {
        handleApiMetrics(rootDir, req, res);
        return;
      }
      // #6590: busca por e-mail -> timeline unificada + coorte por migração.
      if (urlPath === "/api/subscribers/search") {
        handleApiSubscribersSearch(rootDir, req, res);
        return;
      }
      if (urlPath === "/api/subscribers/cohort") {
        handleApiSubscribersCohort(rootDir, res);
        return;
      }
      // #7916 fatia 2/N: coorte de aquisição por origem/campanha.
      if (urlPath === "/api/subscribers/cohort-origem") {
        handleApiSubscribersCohortOrigem(rootDir, req, res);
        return;
      }
      // #7916 fatia 5/N: mesma coorte, com vínculo assinante↔apoiador por e-mail.
      if (urlPath === "/api/subscribers/cohort-apoiadores") {
        handleApiSubscribersCohortApoiadores(rootDir, req, res);
        return;
      }
      // #7917: funil de onboarding (D0/D+3/D+10) até o convite de apoio — GET
      // sempre local (sem rede), refresh ao vivo é a rota POST acima (#7917
      // item 6, fleet review PR #8955: era "abaixo" — a rota POST
      // /api/onboarding/funnel/refresh-brevo está definida mais acima neste
      // arquivo, não abaixo).
      if (urlPath === "/api/onboarding/funnel") {
        handleApiOnboardingFunnel(rootDir, res);
        return;
      }
      // #12583: resultado parcial do formulário (leitura ao vivo do Worker).
      if (urlPath === "/api/onboarding/form-results") {
        void handleApiOnboardingFormResults(rootDir, res);
        return;
      }
      // #3924: seção "Caixas" — GET (PUT de save já tratado acima, antes do
      // guard de método). Lista checada antes do get-por-slug pra não colidir
      // (regex de slug `[^/]+` casaria "boxes" também se checado depois, mas
      // "/api/boxes" bare não tem barra final pro regex de slug casar — a
      // ordem aqui é só disciplina de leitura, mesmo padrão do resto do arquivo).
      if (urlPath === "/api/boxes") {
        handleApiBoxesList(rootDir, res);
        return;
      }
      // #3928: lista de caixas ARQUIVADas — checada ANTES do get-por-slug
      // abaixo (o regex `/api/boxes/([^/]+)` casaria "archived" como slug e
      // devolveria 404).
      if (urlPath === "/api/boxes/archived") {
        handleApiArchivedBoxesList(rootDir, res);
        return;
      }
      // #3937: atribuição atual dos 3 slots de divulgação — mesmo motivo de
      // checagem antecipada do bloco acima ("archived"): o regex de
      // get-por-slug casaria "slots" também.
      if (urlPath === "/api/boxes/slots") {
        handleApiBoxSlotsGet(rootDir, req, res);
        return;
      }
      // #4274: conteúdo atual dos slots A/B do PARA ENCERRAR — mesmo motivo
      // de checagem antecipada do bloco de "slots" acima.
      if (urlPath === "/api/boxes/para-encerrar") {
        handleApiParaEncerrarGet(rootDir, res);
        return;
      }
      const boxGetMatch = urlPath.match(/^\/api\/boxes\/([^/]+)$/);
      if (boxGetMatch) {
        handleApiBoxGet(rootDir, decodeURIComponent(boxGetMatch[1]), res);
        return;
      }
      // #3559: painel de revisão de conteúdo rica — leitura (GET) do arquivo,
      // diff contra baseline, lints e preview do e-mail. As rotas de ESCRITA
      // (PUT/POST) já foram tratadas acima, antes do guard de método.
      const reviewLintMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/review\/([^/]+)\/lint$/);
      if (reviewLintMatch) {
        handleReviewLint(rootDir, reviewLintMatch[1], reviewLintMatch[2], res);
        return;
      }
      const reviewDiffMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/review\/([^/]+)\/diff$/);
      if (reviewDiffMatch) {
        handleReviewDiff(rootDir, reviewDiffMatch[1], reviewDiffMatch[2], res);
        return;
      }
      const reviewGetMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/review\/([^/]+)$/);
      if (reviewGetMatch) {
        handleReviewGet(rootDir, reviewGetMatch[1], reviewGetMatch[2], res);
        return;
      }
      // #6447 Fatia 2: leitura estruturada dos destaques — checada ANTES do
      // get-por-slug acima seria redundante (regex distinto, `[^/]+` do slug
      // nunca casa um path com barra), mas mantém a leitura por seção (mesma
      // disciplina do `gateMatch` logo abaixo).
      const highlightsGetMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/review\/reviewed\/highlights$/);
      if (highlightsGetMatch) {
        handleReviewHighlightsGet(rootDir, highlightsGetMatch[1], res);
        return;
      }
      // #6447 Fatia 1: painel "Gate" — checado ANTES do preview genérico
      // abaixo (regex distinto, não colide, mas mantém a leitura por seção).
      const gateMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/gate$/);
      if (gateMatch) {
        handleGateSummary(rootDir, gateMatch[1], res);
        return;
      }
      // #6447 Fatia 4 (achado 9): galeria de imagens por destaque + É IA? —
      // mesma disciplina de leitura por seção do `gateMatch` acima.
      const imagesGetMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/images$/);
      if (imagesGetMatch) {
        handleImagesGallery(rootDir, imagesGetMatch[1], res);
        return;
      }
      const reviewPreviewMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/preview\.html$/);
      if (reviewPreviewMatch) {
        handleReviewPreview(rootDir, reviewPreviewMatch[1], res);
        return;
      }
      // #3663: preview do conteúdo social — checado ANTES do preview de
      // e-mail acima seria redundante (regex distinto, `/social-preview.html`
      // nunca casa `/preview.html`), mas a ordem aqui espelha a leitura
      // natural (e-mail primeiro, social logo depois).
      const socialPreviewMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/social-preview\.html$/);
      if (socialPreviewMatch) {
        handleReviewSocialPreview(rootDir, socialPreviewMatch[1], res);
        return;
      }
      const reviewImageMatch = urlPath.match(/^\/api\/editions\/([^/]+)\/image\/([^/]+)$/);
      if (reviewImageMatch) {
        handleReviewImage(rootDir, reviewImageMatch[1], decodeURIComponent(reviewImageMatch[2]), res);
        return;
      }
      if (urlPath === "/tokens.generated.css") {
        handleTokensCss(res);
        return;
      }
      // #3563: painéis embutidos (diária/poll + Clarice-mensal), servidos
      // localmente a partir dos dados-fonte frescos — ver dashboard-diaria.ts
      // e dashboard-clarice.ts.
      if (urlPath === "/painel/diaria") {
        handlePainelDiaria(res);
        return;
      }
      if (urlPath === "/painel/clarice") {
        handlePainelClarice(req, res);
        return;
      }
      // #6445: painel consolidado de uso de tokens por tipo de sessão
      // (edição/overnight/develop/continuo) — ver dashboard-tokens.ts.
      if (urlPath === "/painel/tokens") {
        handlePainelTokens(req, res);
        return;
      }
      // #15349: anúncios dos produtos (Meta + Hotmart + Kit) — lê o último
      // snapshot bom; `?fresh=1` coleta ao vivo. Ver studio-anuncios.ts.
      if (urlPath === "/painel/anuncios") {
        handlePainelAnuncios(req, res, rootDir);
        return;
      }
      // #15438/#15447: inscritos da aula de 17/12 — lê o último snapshot;
      // `?fresh=1` busca o Kit ao vivo. Ver studio-aula-inscritos.ts.
      if (urlPath === "/painel/anuncios/inscritos") {
        handlePainelAulaInscritos(req, res, rootDir);
        return;
      }
      if (urlPath.startsWith("/api/")) {
        sendJson(res, 404, { error: "rota de API desconhecida", path: urlPath });
        return;
      }
      // #3558: rewrite client-side-routed pra o shell estático — a página
      // valida o AAMMDD e busca dados via /api/editions/:aammdd (mesmo guard
      // de 400/404 já coberto por handleApiEdition).
      if (/^\/edicao\/[^/]+\/?$/.test(urlPath)) {
        const served = serveStaticFile(PUBLIC_DIR, "/edicao.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #3559: mesma estratégia de rewrite — a página busca
      // /api/editions/:aammdd/review/:slug (+ diff/lint/preview.html).
      if (/^\/revisao\/[^/]+\/?$/.test(urlPath)) {
        const served = serveStaticFile(PUBLIC_DIR, "/revisao.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #3562: mesma estratégia de rewrite — a página busca /api/issues.
      if (urlPath === "/triagem" || urlPath === "/triagem/") {
        const served = serveStaticFile(PUBLIC_DIR, "/triagem.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #3561: mesma estratégia de rewrite — a página busca /api/round/:kind.
      if (urlPath === "/rodada" || urlPath === "/rodada/") {
        const served = serveStaticFile(PUBLIC_DIR, "/rodada.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #3602: mesma estratégia de rewrite — a página busca /api/apoios.
      if (urlPath === "/apoios" || urlPath === "/apoios/") {
        const served = serveStaticFile(PUBLIC_DIR, "/apoios.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #3924: mesma estratégia de rewrite — a página busca /api/boxes.
      if (urlPath === "/caixas" || urlPath === "/caixas/") {
        const served = serveStaticFile(PUBLIC_DIR, "/caixas.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #4041: mesma estratégia de rewrite — a página busca /api/utms.
      if (urlPath === "/utms" || urlPath === "/utms/") {
        const served = serveStaticFile(PUBLIC_DIR, "/utms.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #4270: mesma estratégia de rewrite — a página busca /api/skills.
      if (urlPath === "/skills" || urlPath === "/skills/") {
        const served = serveStaticFile(PUBLIC_DIR, "/skills.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #4799: mesma estratégia de rewrite — a página busca /api/tasks.
      if (urlPath === "/tarefas" || urlPath === "/tarefas/") {
        const served = serveStaticFile(PUBLIC_DIR, "/tarefas.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #5236: mesma estratégia de rewrite — a página busca /api/ads.
      if (urlPath === "/ads" || urlPath === "/ads/") {
        const served = serveStaticFile(PUBLIC_DIR, "/ads.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #6590: mesma estratégia de rewrite — a página busca
      // /api/subscribers/search + /api/subscribers/cohort.
      if (urlPath === "/assinantes" || urlPath === "/assinantes/") {
        const served = serveStaticFile(PUBLIC_DIR, "/assinantes.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #7178: mesma estratégia de rewrite — a página busca /api/metrics.
      if (urlPath === "/metricas" || urlPath === "/metricas/") {
        const served = serveStaticFile(PUBLIC_DIR, "/metricas.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #3848: mesma estratégia de rewrite — a página busca /api/integrations.
      if (urlPath === "/integracoes" || urlPath === "/integracoes/") {
        const served = serveStaticFile(PUBLIC_DIR, "/integracoes.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }
      // #3714: mesma estratégia de rewrite — a página busca /api/reports.
      // Só o path BARE (sem id) — `/relatorios/:id` (conteúdo do relatório em
      // si) já foi tratado acima, antes deste bloco.
      if (urlPath === "/relatorios" || urlPath === "/relatorios/") {
        const served = serveStaticFile(PUBLIC_DIR, "/relatorios.html", res, req);
        if (!served) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        }
        return;
      }

      const served = serveStaticFile(PUBLIC_DIR, urlPath, res, req);
      if (!served) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found");
      }
    } catch (e) {
      sendJson(res, 500, { error: (e as Error).message });
    }
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // Padrão de TODA resposta; quem serve HTML sobrescreve a CSP no writeHead.
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");

    const refuse = (error: string): void => {
      console.warn(`[studio-server] 403 ${req.method} ${(req.url ?? "/").split("?")[0]}: ${error}`);
      req.resume();
      sendJson(res, 403, { error });
    };
    const decision = checkRequest(req, guard);
    if (!decision.ok) return refuse(decision.error);
    if (!decision.accessHost) return route(req, res);
    if (guard.access === "incomplete") {
      return refuse("Cloudflare Access configurado pela metade: defina STUDIO_ACCESS_TEAM_DOMAIN e STUDIO_ACCESS_AUD juntos.");
    }
    if (!verifyAccess) {
      if (!warnedNoAccess) {
        warnedNoAccess = true;
        console.warn(
          "[studio-server] host público sem validação do JWT do Access (STUDIO_ACCESS_TEAM_DOMAIN/STUDIO_ACCESS_AUD ausentes); " +
            "o Access na borda segue sendo o único controle.",
        );
      }
      return route(req, res);
    }
    const token = req.headers[ACCESS_JWT_HEADER];
    verifyAccess(Array.isArray(token) ? token[0] : token)
      .then((result) => {
        if (!result.ok) return refuse(`Cloudflare Access não confirmado neste host (${result.reason}).`);
        route(req, res);
      })
      .catch((e) => refuse(`Cloudflare Access não confirmado neste host (${(e as Error).message}).`));
  });

  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? DEFAULT_PORT, HOST, () => resolvePromise());
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : (opts.port ?? DEFAULT_PORT);

  // #3564: watcher independente de qualquer cliente SSE conectado — o
  // cenário-alvo é justamente o editor longe do computador (nenhuma aba do
  // Studio aberta). Fail-soft por construção (ver studio-push-notify.ts).
  const pushNotifyWatch: PushNotifyWatchHandle = startPushNotifyWatcher(rootDir, {
    pollIntervalMs: opts.pushPollIntervalMs,
  });
  // #3565: opt-in (ver StudioServerOptions.enableSnapshotPush) — nunca ativo
  // implicitamente em teste, só quando main() liga pro uso real.
  const snapshotWatch: StudioSnapshotWatchHandle | null = opts.enableSnapshotPush
    ? watchAndPushStudioSnapshot(rootDir, { intervalMs: opts.snapshotPushIntervalMs })
    : null;
  // #5674: módulos server-rendered ficam em cache no processo; o watcher é
  // opt-in para a API programática e ligado pela CLI abaixo. O callback da
  // CLI encerra o processo para que systemd (Restart=always) suba um boot
  // limpo, em vez de tentar invalidar parcialmente o cache ESM.
  const sourceWatch: StudioSourceWatchHandle | null = opts.enableSourceWatch
    ? watchStudioSource(
        rootDir,
        (change) => {
          opts.onSourceChange?.(change);
        },
        { pollIntervalMs: opts.sourceWatchPollIntervalMs, debounceMs: opts.sourceWatchDebounceMs },
      )
    : null;

  let closed = false;
  return {
    url: `http://${HOST}:${port}/`,
    port,
    rootDir,
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        if (closed) {
          resolveClose();
          return;
        }
        closed = true;
        pushNotifyWatch.close();
        snapshotWatch?.close();
        sourceWatch?.close();
        server.close((err) => {
          if (err) return reject(err);
          // Teto: `data/` pode ser mount do Drive que trava (#15998).
          const cap = setTimeout(resolveClose, CLOSE_PAGEVIEW_WAIT_MS);
          void Promise.allSettled(pendingPageviews).then(() => {
            clearTimeout(cap);
            resolveClose();
          });
        });
        // #6452: `server.close()` só resolve depois que TODA conexão aberta
        // termina — mas o painel mantém handles de longa duração de
        // propósito (SSE de `/api/events`, keep-alive), então sem isso
        // `close()` fica pendurado até o timeout de
        // `shutdownWithTimeout` (10s) forçar `process.exit`. Derrubar os
        // sockets explicitamente aqui faz `close()` resolver quase na hora
        // — o cliente (EventSource/fetch) trata isso como uma desconexão
        // normal e reconecta sozinho quando o processo novo sobe, então não
        // há conexão "legítima" que isto quebre de fato: a alternativa era
        // sempre o mesmo socket morrer, só que ~10s mais tarde e via SIGKILL
        // do systemd em vez de um FIN limpo.
        server.closeAllConnections?.();
      }),
  };
}

async function main(): Promise<void> {
  const { values } = parseCliArgs(process.argv.slice(2));
  const portArg = values["port"] ?? process.env.STUDIO_PORT;
  const port = portArg !== undefined ? Number(portArg) : DEFAULT_PORT;
  if (Number.isNaN(port) || port < 0) {
    console.error(`[studio-server] --port inválido: ${portArg}`);
    process.exit(2);
  }
  const rootDir = values["root-dir"] ? resolve(values["root-dir"]) : process.cwd();
  // #3565: espelho read-only ligado por padrão no uso real (`npm run
  // studio`) — `--no-snapshot-push` opta fora (ex: sessão sem credenciais
  // Cloudflare configuradas, editor prefere não tentar o push periódico).
  // Fail-soft mesmo ligado sem credenciais: o watcher só pula o push (ver
  // pushStudioSnapshot's skippedReason="missing-credentials"), nunca lança.
  const enableSnapshotPush = !parseCliArgs(process.argv.slice(2)).flags.has("no-snapshot-push");

  const server = await startStudioServer({
    port,
    rootDir,
    enableSnapshotPush,
    enableSourceWatch: true,
    sourceWatchDebounceMs: DEFAULT_SOURCE_WATCH_DEBOUNCE_MS,
    onSourceChange: (change) => {
      console.warn(`[studio-server] código server-rendered mudou em ${change.path}; reiniciando`);
      process.kill(process.pid, "SIGTERM");
    },
  });
  console.log(`[studio-server] ${server.url} (rootDir=${server.rootDir})`);

  const shutdown = () => {
    // #5737: server.close() pode nunca resolver (conexões penduradas, SSE de
    // /api/events, keep-alive) — sem timeout, o processo fica vivo sem
    // escutar a porta e o Restart=always do systemd nunca dispara porque o
    // PID nunca sai de fato.
    shutdownWithTimeout(() => server.close(), {
      onTimeout: () =>
        console.error(
          "[studio-server] server.close() não completou a tempo; forçando saída para permitir Restart=always",
        ),
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[studio-server] ${(e as Error).message}`);
    process.exit(1);
  });
}
