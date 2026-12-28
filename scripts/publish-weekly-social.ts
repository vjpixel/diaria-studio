/**
 * publish-weekly-social.ts (#4101, restrito ao Instagram + seleção por
 * clique pelo #4483)
 *
 * Post semanal do Instagram — os itens mais clicados da semana (segunda a
 * sexta), produzido no sábado e AGENDADO. **#4483 substitui as duas decisões
 * anteriores do #4101:**
 *
 *   1. Canal: era LinkedIn + Facebook + Instagram + Threads (+ X à parte) —
 *      agora é SÓ Instagram. O recap semanal do LinkedIn passou a ser
 *      coberto por `/diaria-linkedin-semanal` (#4456, artigo de newsletter
 *      nativa, publicado segunda) — manter o post de sábado no LinkedIn
 *      duplicaria o recap com 2 dias de distância. Facebook/Threads/X saíram
 *      de escopo junto (nenhuma decisão do editor os resgatou).
 *   2. Seleção: era "os 5 D1, sem ranking por clique" — agora é "os N mais
 *      clicados da semana, de qualquer posição elegível (D1/D2/D3, e desde
 *      o #4513 também RADAR/USE MELHOR)". Ver
 *      `scripts/lib/weekly-instagram-select.ts` pra metodologia completa.
 *
 * Quantidade de itens: a issue deixou em aberto, decisão do editor
 * (comentário 260802 do #4483): continua 5 — muda a DEFINIÇÃO ("os 5 mais
 * clicados", não "1 por edição"), não o número. `WEEKLY_EXPECTED_ITEMS`
 * abaixo é o parâmetro fácil de ajustar se isso mudar depois.
 *
 * GUARD DE PUBLICAÇÃO: este script SEMPRE agenda (nunca publica imediato).
 * Sem `--schedule`, o script só IMPRIME o preview (seleção + caption +
 * horário planejado) e retorna — nenhuma chamada de rede é feita. Com
 * `--schedule`, despacha pelo MESMO caminho agendado que os publishers
 * diários já usam: Worker queue `diaria-linkedin-cron`
 * (`scripts/lib/worker-queue-client.ts`, endpoint `/queue`, `channel:
 * "instagram"`).
 *
 * Carrossel (#4146, redesenhado pelo #4483): 1 card 4:5 por item
 * selecionado, na mesma ordem numerada da caption — mas desde o #4483 cada
 * card vem da imagem PRÓPRIA do destaque selecionado (`d{n}_4x5` da edição
 * de origem, `n` = número do destaque), não mais "1 card por dia da
 * semana". Desde o #4513, um item de RADAR/USE MELHOR (sem card
 * pré-gerado) tem o card gerado SOB DEMANDA nesse momento — ver
 * `scripts/lib/weekly-instagram-ondemand-card.ts`. Se QUALQUER item não
 * resolver imagem (falha de leitura OU de geração sob demanda), o post
 * inteiro FALHA (não publica um carrossel parcial) — ver
 * `resolveWeeklyImageUrls` abaixo.
 *
 * `--manifest-only`: só resolve a janela + candidatos + cruza com o cache
 * de cliques pra emitir o manifest de posts que precisam de enriquecimento
 * via MCP (mesmo padrão de `select-linkedin-weekly.ts --manifest-only`,
 * #4456) — NÃO calcula seleção nem agenda. O gate de 7 dias de
 * `identifyPostsNeedingClicks` (`scripts/beehiiv-sync.ts`) nunca enriquece
 * posts com menos de 7 dias, e os posts desta janela têm entre 2 e 6 dias
 * de idade no momento em que a skill roda — sem este passo explícito, a
 * seleção rodaria com clicks zerados pra semana inteira.
 *
 * Horário — `--time` (default "19:00", ver DEFAULT_WEEKLY_TIME abaixo), sábado
 * e domingo: decisão do editor de 25/11/2026, ao fim do teste rotativo do
 * #10305 (antes, 11:00, assunção herdada do #4101). Durante o teste, sem
 * `--time` e dentro da janela de `publishing.social.rotation`, sábado e
 * domingo alternavam candidatos semana a semana (`resolveWeeklyTime`); com a
 * rotação desligada (`enabled: false`, 25/11/2026) vale sempre o default.
 * Timezone vem de `platform.config.json` (`publishing.social.timezone`,
 * leitura apenas — nunca escrito por este script).
 *
 * Uso:
 *   npx tsx scripts/publish-weekly-social.ts --saturday 260801 [--schedule]
 *     [--editions-root data/editions] [--time 19:00]
 *     [--no-skip-existing] [--force-incomplete-week]
 *     [--force-incomplete-click-data] [--manifest-only]
 *     [--force-urls url1,url2,...] [--force-font-size N]
 *     [--show-ranking] [--check-slot] [--reschedule] [--shared-selection PATH]
 *     [--retry instagram[,facebook,threads]]
 *
 * `--retry linkedin` é recusado (#13088): a chave do Worker é fixa por
 * carrossel e o retry pela mesma chave recebe 409 `already_fired` sem postar
 * nada. LinkedIn `failed` se refaz com a retomada normal; `send_unknown` se
 * confere na página e, se o carrossel não saiu, se posta à mão.
 *
 * `--retry {canal}` (#13076, exige `--schedule`): re-tenta SÓ esses canais,
 * e só os que estão `failed`/`send_unknown` (ou sem entrada). Canal já
 * publicado/agendado é recusado; os outros canais não são tocados. Antes a
 * única saída de um `send_unknown` era `--no-skip-existing`, que redespachava
 * o carrossel em TODOS os canais. `facebook` cobre as páginas habilitadas.
 *
 * `--reschedule` (#12375, exige `--schedule` e um modo só): muda o horário de
 * um carrossel JÁ agendado. Cancela as entradas `scheduled` do modo (fila do
 * Worker pra Instagram/Threads/LinkedIn, post agendado do Facebook na Graph
 * API), tira do `06-weekly-published.json` as entradas do modo e do
 * `data/social-schedule-rotation.jsonl` a linha de fim de semana do dia, e
 * reagenda pelo fluxo normal. Aborta sem cancelar nada se o horário antigo já
 * passou (ou falta menos de 5 min), e para no 1º DELETE que devolver 404
 * (post já disparou) sem reagendar. Miolo em `scripts/lib/weekly-social-reschedule.ts`.
 * #12417: antes do 1º DELETE os alvos viram `cancelling` no registro; se a
 * limpeza falhar (lock ocupado) ou o processo cair no meio, a próxima rodada
 * com `--schedule` (com ou sem `--reschedule`) retoma o cancelamento e reagenda.
 *
 * `--show-ranking` (#10388, só `clicked`): imprime o ranking elegível
 * completo por taxa + os excluídos. Os grupos de empate (vencedor e quem
 * perdeu cada vaga) saem SEMPRE no preview do `clicked`, sem flag.
 *
 * `--check-slot` (#10389): só calcula o horário de agendamento de cada modo
 * (`--mode both` checa os 2) contra o relógio atual e imprime 1 JSON
 * `{saturday, now, slots: [{mode, scheduledAt, status, minutesFromNow,
 * advice}]}` — sem ler edição nem cache. Sai 0 com todos os slots `ok`, 2 com
 * algum `expired`/`too-soon` (a skill roda isto antes do Passo 1).
 *
 * `--saturday` é OBRIGATÓRIO e explícito (mesmo invariante de CLAUDE.md pras
 * skills `/diaria-*`: nunca inferir data de `today()`).
 *
 * **LinkedIn (#8052, wiring real — mecanismo já existia desde #8083):** o
 * carrossel semanal despacha também pro LinkedIn, mesmo `channel: "linkedin"`
 * + `image_urls` do Worker `diaria-linkedin-cron` (que publica via API
 * direta do LinkedIn quando `image_urls.length > 1` — `fireLinkedInCarousel`,
 * ver dispatch.ts). **Decisão do editor (briefing 260913b): reusa o MESMO
 * texto/seleção dos outros 3 canais — NUNCA um formatter dedicado.** Reusa
 * literalmente `fbCaption` (já computado pro Facebook), não uma 4ª chamada
 * de formatação. Limitação conhecida e aceita: o publisher DIÁRIO do
 * LinkedIn (`publish-linkedin.ts`) segue a convenção de nunca colocar URL no
 * corpo do post (`LINKEDIN_CTA_LINE = null` em `social-cta-lines.ts`, link
 * vai como comentário separado) — `fbCaption` inclui um link clicável no
 * corpo, então o post semanal do LinkedIn diverge dessa convenção. Decisão
 * explícita do editor foi aceitar essa divergência em vez de criar
 * `formatLinkedInWeekly` só pra omitir a URL. #14846: o texto é o do
 * Facebook, mas o UTM do link de arquivo é trocado pelo do LinkedIn
 * (`toLinkedInWeeklyCaption`) — senão o clique do LinkedIn conta como Facebook.
 *
 * **LinkedIn como DOCUMENTO PDF (#8055):** no LinkedIn o carrossel sai como
 * documento (visualizador paginado no feed), não como post de imagens
 * múltiplas — premissa do editor, item 3 da issue. O PDF encaderna os MESMOS
 * slides (`buildWeeklyCarouselPdf`), sobe pro KV em `/img/{key}`
 * (`prepareWeeklyLinkedInDocument`) e vai pro Worker como `document_url`, com
 * o carrossel em `image_urls` de fallback. Falha do PDF ou recusa 4xx do
 * Worker cai no carrossel de imagens (`enqueueWeeklyLinkedIn`), com warning e
 * `document_fallback_reason` no store. Instagram/Facebook/Threads não mudam.
 *
 * `--force-font-size N` (override manual, ad-hoc — #7571): substitui
 * `WEEKLY_CAROUSEL_NEWS_CARD_SIZE` (#8480, 260919 — piso fixo de 62px pra
 * TODOS os cards internos, sucede `computeCarouselTitleFontSize`, que
 * calculava o menor tamanho que coubesse os 5 títulos DESTA rodada e
 * oscilava 62-88 conforme o conjunto — achado real, semana 260831-260904:
 * 72px vs 52-54px entre `highlights`/`clicked` da MESMA semana) por um valor
 * fixo. Título que não couber no valor forçado ainda transborda o guard de
 * overflow (`overlayTitleOverflows`, abaixo) e ABORTA — não renderiza
 * cortado; o piso automático (62) é o tamanho em que o título de D1/D2/D3 já
 * foi validado no card diário (#11254), então um valor forçado maior é
 * responsabilidade de quem passou a flag.
 *
 * `--force-urls` (override manual, ad-hoc — #5903 sessão 260821): lista de
 * URLs separadas por vírgula, na ordem desejada do carrossel, substituindo a
 * seleção algorítmica (`selectInstagramWeekly`/`selectInstagramHighlights`)
 * por uma escolha explícita do editor. Cada URL precisa casar (via
 * `normalizeUrl`) com um candidato do pool elegível da semana (`ranked`) —
 * URL fora do pool aborta com erro nomeando qual não foi encontrada. Todo o
 * resto do pipeline (resolução de imagem, caption, agendamento,
 * persistência) roda igual, sem saber que a seleção foi manual — só `items`
 * muda. Uso típico: o editor revisou o ranking completo (fora deste script)
 * e discorda do desempate por ruído (`withinClickNoise`/
 * `editorialTiebreakScore`) da seleção automática pra esta rodada.
 *
 * `--shared-selection PATH` (#13022, `/diaria-pacote-semanal`): o modo
 * `clicked` usa o recorte `clicked` de `shared-selection.json`
 * (`weekly-shared-selection.ts`, ranking único com o LinkedIn semanal) no
 * lugar de `selectInstagramWeekly`; `highlights` ignora a flag (compõe com
 * `--mode both`). Mesma validação de pool do `--force-urls`, com o qual é
 * excludente. A intro "mais lidas" só vira a neutra quando houve troca no
 * gate. Sem a flag, nada muda. Com `--schedule`, sai com exit 2 se o
 * replay da seleção (cache de agora + decisões gravadas) der outra seleção
 * (kit-sync depois do gate que mexeu nos itens; taxa que mudou sem mexer na
 * seleção é só aviso), se as URLs não baterem com o hash da aprovação, se o
 * arquivo não tiver aprovação gravada (#13035: `--pick`/`--swap` depois do
 * `--confirm-suggestions` a zeram), ou se o empate do clicked ainda for só
 * sugestão — estas duas últimas só passam com `--allow-suggested-ties`,
 * que o pacote usa apenas no caminho `--no-gates`.
 *
 * `--force-incomplete-week`: se menos de `WEEKLY_MIN_ITEMS` itens forem
 * selecionados (pool insuficiente de candidatos elegíveis — poucas edições
 * na semana e/ou muita exclusão comercial), o script imprime um aviso
 * impossível de ignorar e ABORTA — a menos que esta flag seja passada,
 * confirmando que a semana curta é legítima (feriado etc.).
 *
 * `--force-incomplete-click-data` (#4511 fleet review ALTO): se alguma
 * edição da janela estiver ausente do cache local de cliques OU algum post
 * da janela ainda não tiver sido enriquecido por link (`stats.clicks`
 * vazio apesar de `email.clicks>0`), o script imprime um aviso impossível
 * de ignorar e ABORTA — a menos que esta flag seja passada. Sem este gate,
 * um post não-enriquecido entra no ranking com `ratePct: 0` E
 * `hasClickData: true`, indistinguível de "genuinamente zero cliques" — a
 * seleção por clique silenciosamente deixa de competir de verdade pra esses
 * itens. Desde o #11225 o `beehiiv-clicks-enricher` foi aposentado: post
 * antigo da Beehiiv sem clicks por link não é mais enriquecido, e a flag é
 * a única saída quando a janela pega um deles.
 *
 * **Origem Beehiiv/Kit (#6185):** a SELEÇÃO por clique (ranking dos
 * candidatos, `windowPostsUnified` abaixo) lê o cache unificado Beehiiv+Kit
 * via `loadUnifiedPostsForRanking` (mesmo padrão que `select-linkedin-weekly.ts`
 * já aplica desde o mesmo PR) — a mesma partição por origem que o #6048
 * aplicou à verificação de assinante. O manifest de enriquecimento via MCP
 * (`--manifest-only`, `identifyInstagramPostsNeedingClicks`) continua
 * Beehiiv-only DE PROPÓSITO — "precisa de enriquecimento via MCP
 * `list_post_clicks`" só existe do lado Beehiiv (Kit é REST comum, sem
 * enriquecimento assíncrono a esperar). Sem `kit-sync.ts`/escritor do cache
 * Kit ainda, `data/kit-cache/broadcasts/` fica vazio na prática — o
 * comportamento observável não muda até esse escritor existir, mas a
 * camada já fica pronta.
 *
 * Output: appends em `data/weekly/{saturday}/06-weekly-published.json`.
 */

import { criarDesconto } from "./lib/desconto-cliques-automaticos.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
loadProjectEnv();

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { logEvent } from "./lib/run-log.ts"; // #15052
import { resolveWeeklyEditionDirs } from "./lib/select-weekly-d1.ts";
import { resolveEditionDir } from "./lib/find-current-edition.ts";
import {
  findScopedIntentionalErrorLeaks,
  formatIntentionalErrorAdvisory,
  formatIntentionalErrorLeaks,
  loadWindowIntentionalErrors,
  readReviewedMdScrubbed,
  segmentTextByEdition,
} from "./lib/intentional-error-scrub.ts";
import {
  extractInstagramCandidates,
  matchPostsToWindow,
  identifyInstagramPostsNeedingClicks,
  clickCountsForUrl,
  uniqueOpensOf,
  toRankedCandidate,
  selectInstagramWeekly,
  selectInstagramHighlights,
  hasSuspiciousCommercialLanguage,
  normalizeUrl,
  detectPostCutoverBeehiivDates,
  detectDualOriginDates,
  KIT_SEND_CUTOVER_AAMMDD,
  formatTieGroupsForPreview,
  formatRankingForPreview,
  type BeehiivCachePost,
  type InstagramRankedCandidate,
} from "./lib/weekly-instagram-select.ts";
import { checkWeeklySlot, formatSlotAdvice } from "./lib/weekly-slot-check.ts";
import { buildSharedCandidates, checkSharedFileForProduct, validateOverrides } from "./lib/weekly-shared-ranking.ts";
import {
  filterPublicEditionsWithWarning,
  loadBeehiivCache as loadUnifiedBeehiivCache,
  loadKitCache,
  mergeEditionsByDate,
} from "./lib/shared/edition-cache-reader.ts";
import {
  resolveOrGenerateSectionCardUrl,
  defaultSectionCardGenerator,
  type SectionCardGenerator,
} from "./lib/weekly-instagram-ondemand-card.ts";
import { resolveOrGenerateFlatCardUrl, WEEKLY_FLAT_CARD_LAYOUT, type FlatCardGenerator, type FlatCardText } from "./lib/weekly-flat-card.ts";
import { buildDailyCarouselCtaText, buildTikTokCarouselCtaText, DAILY_CAROUSEL_LAYOUT } from "./lib/daily-carousel-card.ts";
import { tiktokCarouselEnabled } from "./lib/tiktok-carousel-cta.ts"; // #14859
import { buildTikTokTitle, buildTikTokWeeklyCaption } from "./lib/tiktok-carousel.ts"; // #14859
import { resolveOrGenerateNewsCardUrl, type NewsCardGenerator } from "./lib/weekly-carousel-news-card.ts";
import { isCarouselSwipeIndicatorEnabled } from "./lib/carousel-swipe-indicator.ts"; // #14861
import { WEEKLY_CAROUSEL_NEWS_CARD_SIZE } from "./lib/weekly-carousel-font-size.ts";
import { WEEKLY_OVERLAY_WRAP, overlayTitleOverflows } from "./gen-social-card-4x5.ts";
import { formatInstagramWeekly, formatFacebookWeekly, formatThreadsWeekly, toLinkedInWeeklyCaption, type WeeklyInstagramMode } from "./lib/format-weekly-social.ts";
import {
  readWeeklySummaries,
  readWeeklySummaryPasses,
  resolveWeeklySummaries,
  weeklySummariesPath,
  weeklySummaryPassWarnings,
} from "./lib/weekly-summaries.ts";
import { appendSocialPosts, readSocialPublished, rewriteSocialPosts, PostEntry } from "./lib/social-published-store.ts";
import { decideResumeOrRetry, formatRetryOutsideDispatch, parseRetryIdList, retryIdsOutsideDispatch, type ResumeRetryDecision } from "./lib/social-retry.ts"; // #13076; #13089
import { notifyEditor } from "./lib/editor-notify.ts";
import { closeLinkedInDocumentFallbackAlarm } from "./lib/linkedin-document-alarm.ts"; // #16351
import { isNodeTestContext } from "./lib/test-context-guard.ts";
import {
  deleteFromWorkerQueue,
  idempotentConflictKey,
  postToWorkerQueue,
  resolveSocialWorkerToken,
  resolveSocialWorkerUrl,
  WorkerQueueError,
} from "./lib/worker-queue-client.ts";
import {
  dailyWorkerEnqueueFailure,
  enqueueDailyWorkerPost,
  isRetryOverFiredKey,
  isWorkerSendUnknownEntry,
  workerRetryAlreadyFiredFailure,
  workerSendUnknownManualHint,
  type DailyWorkerEnqueueOptions,
  type DailyWorkerEnqueueResult,
  type WorkerSendUnknownEntryLike,
} from "./lib/daily-worker-enqueue.ts"; // #14242 — mesmo tratamento da diária (#14010); #14251, #14252, #14300
import {
  cancelAndRecordReschedule,
  deleteFacebookScheduledPost,
  dropWeekendRotationLines,
  outOfScopeRescheduleWarning,
  planWeeklyReschedule,
  targetLabel,
  type RescheduleTarget,
} from "./lib/weekly-social-reschedule.ts";
import { createHash } from "node:crypto";
import { buildWeeklyCarouselPdf } from "./gen-weekly-carousel-pdf.ts";
import { cloudflareKvKey } from "./upload-images-public.ts";
import { uploadImageToWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { archiveUploadedFileToR2 } from "./lib/public-images-archive.ts";
import { DIARIA_EIA_URL } from "./lib/canonical-urls.ts";
import { parseEditionDate, timezoneOffsetIso } from "./compute-social-schedule.ts";
import { DEFAULT_WEEKLY_CAROUSEL_TIME, readSocialRotation, weekendRotationSlot } from "./lib/social-schedule-rotation.ts";
import { validateScheduledTime, dispatchFacebookCarousel, facebookOutcomeEntry } from "./publish-facebook.ts"; // #14170
import {
  applyFacebookPageUtm,
  enabledFacebookPages,
  facebookPageLabel,
  loadFacebookPagesConfig,
  resolveFacebookPages,
  resolvePostPage,
  type ResolvedFacebookPage,
} from "./lib/facebook-pages.ts"; // #10458 — carrossel semanal em cada página habilitada
import { META_GRAPH_VERSION } from "./lib/shared/meta-graph.ts"; // #14124

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Horário fixo de sábado e domingo (#10305) — ver nota no cabeçalho. Override via `--time`. */
export const DEFAULT_WEEKLY_TIME = DEFAULT_WEEKLY_CAROUSEL_TIME;

/**
 * Pure (#10305): horário efetivo do carrossel semanal. Ordem: `--time`
 * explícito > teste rotativo de fim de semana (`publishing.social.rotation`,
 * sábado e domingo alternam candidatos semana a semana —
 * `scripts/lib/social-schedule-rotation.ts`) > `DEFAULT_WEEKLY_TIME`. A data
 * que decide é a de PUBLICAÇÃO (`saturday` + `dayOffset`): o modo "clicked"
 * sai no domingo e usa o candidato do domingo.
 */
export function resolveWeeklyTime(opts: {
  explicitTime?: string;
  social: { rotation?: unknown } | null | undefined;
  saturday: string;
  dayOffset: number;
}): string {
  if (opts.explicitTime) return opts.explicitTime;
  const { target, slot } = weekendSlotFor(opts.social, opts.saturday, opts.dayOffset);
  if (slot) {
    console.error(
      `[publish-weekly-social] rotação #10305: ${target.toISOString().slice(0, 10)} → ${slot.time} ` +
        `(fixo ${DEFAULT_WEEKLY_TIME}; semana #${slot.weekIndex})`,
    );
    return slot.time;
  }
  return DEFAULT_WEEKLY_TIME;
}

function weekendSlotFor(social: { rotation?: unknown } | null | undefined, saturday: string, dayOffset: number) {
  const { year, month, day } = parseEditionDate(saturday);
  const target = new Date(Date.UTC(year, month - 1, day + dayOffset));
  const slot = weekendRotationSlot(readSocialRotation(social), {
    year: target.getUTCFullYear(),
    month: target.getUTCMonth() + 1,
    day: target.getUTCDate(),
  });
  return { target, slot };
}

/**
 * Pure (#10541): horário que `--day-offset dayOffset+1` SEM `--time`
 * produziria — o conselho de slot vencido (`formatSlotAdvice`) precisa dele
 * pra não chamar de "mesmo horário" o slot que a rotação #10305 recalcula pro
 * dia novo. Sem log (ao contrário de `resolveWeeklyTime`).
 */
export function weeklyNextDayTime(
  social: { rotation?: unknown } | null | undefined,
  saturday: string,
  dayOffset: number,
): { time: string; fromRotation: boolean } {
  const { slot } = weekendSlotFor(social, saturday, dayOffset + 1);
  return slot ? { time: slot.time, fromRotation: true } : { time: DEFAULT_WEEKLY_TIME, fromRotation: false };
}

/**
 * Dois carrosséis semanais (#5330, decisão do editor 260815): "highlights"
 * (os 5 D1 da semana, sem ranking por clique) publica no PRÓPRIO sábado
 * (`--saturday`); "clicked" (ranking por clique, comportamento original do
 * #4483) publica no domingo seguinte — dias separados pra não competir pelo
 * mesmo slot de feed. `DEFAULT_MODE_DAY_OFFSET` é dias somados à data de
 * `--saturday` pra chegar na data de agendamento de cada modo; `--day-offset`
 * sobrescreve pra quem quiser testar/ajustar sem editar código.
 */
export const DEFAULT_MODE_DAY_OFFSET: Record<WeeklyInstagramMode, number> = {
  highlights: 0,
  clicked: 1,
};

/**
 * Limiar de "seleção materialmente incompleta" (herdado do #4101, semântica
 * ajustada pelo #4483): antes media "quantas das 5 EDIÇÕES tinham D1
 * parseável"; agora mede "quantos itens a seleção por clique de fato
 * preencheu" (`selectInstagramWeekly(...).selected.length`) — com o pool não
 * sendo mais 1-por-edição, poucas edições ainda podem preencher 5 itens (2+
 * destaques por dia), e muitas edições podem preencher menos de 5 se a
 * exclusão comercial/própria cortar candidatos demais. Abaixo de
 * `WEEKLY_MIN_ITEMS` exige `--force-incomplete-week` explícito.
 */
export const WEEKLY_MIN_ITEMS = 4;
export const WEEKLY_EXPECTED_ITEMS = 5;

/**
 * Pure: calcula o ISO datetime do agendamento do post semanal — sempre
 * baseado em `saturday` (AAMMDD), nunca `Date.now()` (mesmo invariante de
 * `computeScheduledAt` em compute-social-schedule.ts, #270).
 */
export function computeWeeklyScheduledAt(opts: {
  saturday: string;
  time?: string;
  timezone: string;
  /** Dias somados a `saturday` antes de aplicar `time` — ver `DEFAULT_MODE_DAY_OFFSET` (#5330). Default 0 (o próprio sábado). */
  dayOffset?: number;
}): string {
  const time = opts.time ?? DEFAULT_WEEKLY_TIME;
  if (!/^\d{1,2}:\d{2}$/.test(time)) {
    throw new Error(`--time inválido: '${time}' (esperado HH:MM).`);
  }
  const { year, month, day } = parseEditionDate(opts.saturday);
  const target = new Date(year, month - 1, day + (opts.dayOffset ?? 0));
  const dateStr =
    `${target.getFullYear()}-` +
    String(target.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(target.getDate()).padStart(2, "0");
  const [h, m] = time.split(":");
  const offsetStr = timezoneOffsetIso(target, opts.timezone);
  return `${dateStr}T${h.padStart(2, "0")}:${m}:00${offsetStr}`;
}

/** Pure: parse de `--allow-own-editions` ("260914,260915") — separa válidos (AAMMDD) de inválidos. */
export function parseAllowOwnEditions(raw: string | undefined): { editions: string[]; invalid: string[] } {
  const parts = (raw ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return { editions: parts.filter((x) => /^\d{6}$/.test(x)), invalid: parts.filter((x) => !/^\d{6}$/.test(x)) };
}

/** Pure, não muta: devolve cópia com `excluded=false` nos D1 das edições permitidas. */
export function applyOwnEditionAllowance(ranked: InstagramRankedCandidate[], editions: string[]): InstagramRankedCandidate[] {
  if (editions.length === 0) return ranked;
  const allow = new Set(editions);
  return ranked.map((c) => (c.kind === "destaque" && c.destaqueNumber === 1 && allow.has(c.editionDate) ? { ...c, excluded: false } : c));
}

const MESES_ABREV = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

/** Pure: `["260810", ..., "260814"]` → `"10–14 ago"` (rodapé do card capa/CTA). */
export function weekRangeLabel(contentWindow: string[]): string {
  if (contentWindow.length === 0) return "";
  const first = contentWindow[0];
  const last = contentWindow[contentWindow.length - 1];
  const { month: m1, day: d1 } = parseEditionDate(first);
  const { month: m2, day: d2 } = parseEditionDate(last);
  // Semana pode cruzar mês (ex: seg 260831 → sex 260904) — rotular só com o
  // mês do ÚLTIMO dia mislabelava o primeiro (achado do review do #5330:
  // "31–4 set" pra uma janela que começa em 31 de AGOSTO).
  if (m1 === m2) return `${d1}–${d2} ${MESES_ABREV[m1 - 1]}`;
  return `${d1} ${MESES_ABREV[m1 - 1]}–${d2} ${MESES_ABREV[m2 - 1]}`;
}

/** Pure: texto dos slides sem foto (capa + CTA), por modo (#5330). */
export function buildFlatCardTexts(
  mode: WeeklyInstagramMode,
  contentWindow: string[],
  /** #14861: indicador de deslize na capa (nunca no CTA, o último slide). Omitido = flag de `platform.config.json`. */
  swipeIndicator: boolean = isCarouselSwipeIndicatorEnabled(),
): { cover: FlatCardText; cta: FlatCardText } {
  const range = weekRangeLabel(contentWindow);
  // #7571: "Os mais clicados da semana" nomeava a metodologia (clique) em vez
  // do resultado — pouco convidativo pra quem não conhece a diar.ia.br e não
  // sabe o que "mais clicado" quer dizer aqui. "Mais lidas" comunica
  // popularidade de forma natural, sem soar a jargão de analytics, e ainda
  // deixa implícito que a seleção não foi editorial (contraste com "Os
  // principais destaques", que soa a escolha nossa) — decisão do editor,
  // entre 6 alternativas propostas.
  const coverTitle = mode === "highlights" ? "Os principais destaques de IA da semana" : "As notícias de IA mais lidas da semana";
  return {
    cover: {
      kicker: "Resumo semanal",
      title: coverTitle,
      footer: range ? `${range} · diar.ia.br` : "diar.ia.br",
      // #14861: só quando ligado — `flatCardStamp` hasheia o objeto, e o campo ausente mantém o carimbo de antes.
      ...(swipeIndicator ? { swipeIndicator: true } : {}),
    },
    // 25/10/2026, pedido do editor: o CTA final da retro é o MESMO card do
    // carrossel diário (texto, kicker e tamanho 62px) — `buildDailyCarouselCtaText`
    // é a fonte única. Substitui o texto próprio do #8055 ("A edição completa
    // chega no seu e-mail. Assine em diar.ia.br.", 84px), que evitava "link da
    // bio" porque o JPEG vai pros 4 canais; o carrossel diário já tem a mesma
    // característica, e o editor preferiu a consistência entre os dois.
    // Sem override: o teste A/B do CTA diário (#8681, `instagram-test.json`) é
    // por edição e não se aplica à retro — ela usa sempre o CTA padrão.
    cta: buildDailyCarouselCtaText(),
  };
}

/**
 * Variante detalhada de `resolveDestaqueImageUrl` (#4511 fleet review MÉDIO,
 * silent-failure-hunter): diferencia "JSON corrompido" de "chave/arquivo
 * genuinamente ausente" — o `catch { return null }` original tratava os dois
 * casos como idênticos, e a mensagem downstream ("ausente/sem d{n}") engana
 * o operador no cenário de corrupção (ele re-roda `upload-images-public.ts`
 * achando que resolve; o problema real pode ser uma race de escrita
 * concorrente, que re-rodar não conserta).
 */
function resolveDestaqueImageDetailed(
  editionDir: string,
  n: 1 | 2 | 3,
): { url: string | null; corruptError?: string } {
  const publicImagesPath = resolve(editionDir, "06-public-images.json");
  if (!existsSync(publicImagesPath)) return { url: null };
  try {
    const data = JSON.parse(readFileSync(publicImagesPath, "utf8")) as {
      images?: Record<string, { url?: string }>;
    };
    return { url: data.images?.[`d${n}_4x5`]?.url ?? data.images?.[`d${n}`]?.url ?? null };
  } catch (e: any) {
    return { url: null, corruptError: e.message };
  }
}

/**
 * Lê a URL pública 4x5 (fallback 1x1) do destaque `n` de uma edição, pro
 * card do carrossel. Diferente do `resolvePublicImageUrl` pré-#4483 (que só
 * sabia ler D1), esta versão é paramétrica em `n` porque a seleção por
 * clique pode escolher D1, D2 OU D3 de uma mesma edição.
 *
 * Wrapper fino sobre `resolveDestaqueImageDetailed` — mantém a assinatura
 * `string | null` pros callers que não precisam diferenciar corrupt vs.
 * missing (ex: chamada direta em teste). `resolveWeeklyImageUrls` abaixo usa
 * a variante detalhada pra poder distinguir a causa no `reason` reportado.
 */
export function resolveDestaqueImageUrl(editionDir: string, n: 1 | 2 | 3): string | null {
  return resolveDestaqueImageDetailed(editionDir, n).url;
}

/**
 * Resultado de `resolveWeeklyImageUrls` — discriminado por `ok`.
 * `missingDestaqueNumber` só existe pra falha de destaque D1/D2/D3
 * pré-gerado; falha de card sob demanda (RADAR/USE MELHOR, #4513) reporta
 * `onDemandError` em vez disso — os 2 nunca coexistem.
 */
export type WeeklyImageResolution =
  | {
      ok: true;
      urls: string[];
      /**
       * #15052 item 4: cards sob demanda que saíram SEM o indicador de deslize
       * (indicador ligado, arte nativa fora do disco). Uma linha por item;
       * ausente quando não houve nenhum. O chamador leva ao run-log.
       */
      swipeFallbacks?: string[];
    }
  | {
      ok: false;
      missingEditionDate: string;
      missingDestaqueNumber?: 1 | 2 | 3;
      corruptError?: string;
      onDemandError?: string;
    };

/**
 * Resolve 1 URL pública por item selecionado (#4146 — carrossel Instagram,
 * redesenhado pelo #4483 pra resolver por destaque/edição de origem de CADA
 * item em vez de 1 por dia da semana). Falha o post inteiro se QUALQUER
 * item não resolver imagem (mesmo racional do #4153: carrossel incompleto é
 * pior que não publicar, porque o texto promete N itens). Retorna qual
 * item (por edição+destaque) falhou, pra auditoria — `corruptError` presente
 * quando a causa raiz foi JSON corrompido, em vez de chave genuinamente
 * ausente (#4511 fleet review MÉDIO).
 *
 * #4513: itens sem `destaqueNumber` (RADAR/USE MELHOR, `kind === "section"`)
 * não têm card pré-gerado — a URL é resolvida via
 * `resolveOrGenerateSectionCardUrl` (cache hit em `06-public-images.json`
 * OU geração sob demanda + upload). `opts.sectionCardGenerator` é seam de
 * teste (default `defaultSectionCardGenerator`, que chama a API de imagem
 * de verdade — NUNCA invocado em teste, ver docstring de
 * `weekly-instagram-ondemand-card.ts`).
 */
export async function resolveWeeklyImageUrls(
  items: InstagramRankedCandidate[],
  editionsRoot: string,
  opts: {
    sectionCardGenerator?: SectionCardGenerator;
    /**
     * Tamanho de fonte único do carrossel (#5330, ver
     * `weekly-carousel-font-size.ts`). Quando presente (junto de `dataRoot` +
     * `carouselKey`), itens de DESTAQUE (D1/D2/D3) são RECOMPOSTOS com esse
     * tamanho (via `resolveOrGenerateNewsCardUrl`) em vez de reusar o card
     * `04-{destaque}-4x5.jpg` já publicado no feed diário tal como está —
     * standardiza visualmente o carrossel sem tocar no card diário original.
     * Omitido (comportamento pré-#5330, ainda usado por chamadores/testes
     * que só querem ler o card diário): lê `04-{destaque}-4x5.jpg` direto.
     */
    fontSize?: number;
    dataRoot?: string;
    carouselKey?: string;
    newsCardGenerator?: NewsCardGenerator;
  } = {},
): Promise<WeeklyImageResolution> {
  const sectionCardGenerator = opts.sectionCardGenerator ?? defaultSectionCardGenerator;
  const urls: string[] = [];
  const swipeFallbacks: string[] = [];
  for (const item of items) {
    // resolveEditionDir (dual flat/nested, #2463) em vez de resolve() cru —
    // mesmo fix de resolveWeeklyEditionDirs em select-weekly-d1.ts, ver docstring lá.
    const dir = resolveEditionDir(editionsRoot, item.editionDate);
    if (item.destaqueNumber != null) {
      if (opts.fontSize != null && opts.dataRoot && opts.carouselKey) {
        const recomposed = await resolveOrGenerateNewsCardUrl(
          opts.dataRoot,
          opts.carouselKey,
          {
            editionDate: item.editionDate,
            editionDir: dir,
            destaque: `d${item.destaqueNumber}`,
            title: item.title,
            category: item.category,
            fontSize: opts.fontSize,
            // #14861: o card recomposto é slide do MEIO (a capa vem antes, o CTA depois).
            ...(isCarouselSwipeIndicatorEnabled() ? { swipeIndicator: true } : {}),
          },
          opts.newsCardGenerator,
        );
        if (!recomposed.url) {
          return {
            ok: false,
            missingEditionDate: item.editionDate,
            missingDestaqueNumber: item.destaqueNumber,
            onDemandError: recomposed.error ?? "recomposição do card de notícia não retornou URL nem erro",
          };
        }
        urls.push(recomposed.url);
        continue;
      }
      const resolved = resolveDestaqueImageDetailed(dir, item.destaqueNumber);
      if (!resolved.url) {
        return {
          ok: false,
          missingEditionDate: item.editionDate,
          missingDestaqueNumber: item.destaqueNumber,
          ...(resolved.corruptError ? { corruptError: resolved.corruptError } : {}),
        };
      }
      urls.push(resolved.url);
      continue;
    }
    // RADAR/USE MELHOR — card 4:5 sob demanda (#4513), tamanho fixo do
    // carrossel repassado (#5330) quando disponível.
    // #14893: slide do meio do carrossel — indicador de deslize com o flag ligado, sem regerar arte paga.
    const resolved = await resolveOrGenerateSectionCardUrl(item, dir, sectionCardGenerator, opts.fontSize, {
      swipeIndicator: isCarouselSwipeIndicatorEnabled(),
    });
    if (!resolved.url) {
      return {
        ok: false,
        missingEditionDate: item.editionDate,
        onDemandError: resolved.error ?? "geração sob demanda não retornou URL nem erro",
      };
    }
    if (resolved.swipeFallback) {
      const msg =
        `card sob demanda de ${item.url} (${item.editionDate}) sai SEM o indicador de deslize — ` +
        `a arte nativa não está no disco e recompor pediria arte paga nova (#14893).`;
      console.warn(`publish-weekly-social: ${msg}`);
      swipeFallbacks.push(msg);
    }
    urls.push(resolved.url);
  }
  return swipeFallbacks.length > 0 ? { ok: true, urls, swipeFallbacks } : { ok: true, urls };
}

/**
 * Wrapper fail-soft de leitura unificada Beehiiv+Kit (#6185, mesma função
 * de `select-linkedin-weekly.ts::loadUnifiedPostsForRanking`) — diretório
 * Beehiiv ausente vira `[]` em vez de lançar (`loadUnifiedEditionCache` cru
 * trata Beehiiv como fonte PRIMÁRIA obrigatória; este script roda em
 * qualquer semana, inclusive em tmpdir de teste sem `data/beehiiv-cache/`).
 * `loadKitCache` já é fail-soft. Usada só pra SELEÇÃO por clique (ranking)
 * — o manifest de enriquecimento via MCP (`identifyInstagramPostsNeedingClicks`)
 * continua Beehiiv-only de propósito e usa `loadBeehiivCache` (abaixo).
 *
 * **Superfície PÚBLICA (#8233): filtra por `isPublicEdition`.** O resultado
 * ranqueia candidatos a POST PÚBLICO de Instagram/Facebook — mesma
 * justificativa de `select-linkedin-weekly.ts::loadUnifiedPostsForRanking`:
 * um envio de teste (`teste-*`) ou a variante Patronos (`*-patronos`,
 * duplicata da mesma matéria já presente sob o slug canônico) nunca pode
 * virar candidato a ranking/publicação real.
 */
export function loadUnifiedPostsForRanking(beehiivPostsDir: string, kitBroadcastsDir: string) {
  const beehiiv = existsSync(beehiivPostsDir) ? loadUnifiedBeehiivCache(beehiivPostsDir) : [];
  const kit = loadKitCache(kitBroadcastsDir);
  const desconto = criarDesconto();
  const posts = desconto.posts(filterPublicEditionsWithWarning(mergeEditionsByDate(beehiiv, kit), "publish-weekly-social"));
  console.error(desconto.resumo());
  return posts;
}

/** Lê `data/beehiiv-cache/posts/*.json` (cache local, populado por `scripts/beehiiv-sync.ts` + MCP `list_post_clicks`). Beehiiv-only de propósito — ver docstring de `loadUnifiedPostsForRanking` acima. */
function loadBeehiivCache(beehiivPostsDir: string): BeehiivCachePost[] {
  if (!existsSync(beehiivPostsDir)) return [];
  const out: BeehiivCachePost[] = [];
  for (const f of readdirSync(beehiivPostsDir)) {
    if (f === "index.json" || !f.endsWith(".json")) continue;
    const filePath = resolve(beehiivPostsDir, f);
    try {
      out.push(JSON.parse(readFileSync(filePath, "utf8")));
    } catch (e: any) {
      // cache corrompido — ignora (mesmo comportamento de monthly-click-sections.ts / select-linkedin-weekly.ts),
      // mas nomeia o arquivo específico (#4511 fleet review MÉDIO) — sem isso, um cache
      // corrompido some em silêncio e o operador não sabe qual arquivo investigar.
      console.warn(`[publish-weekly-social] SKIP cache corrompido: ${filePath} — ${e.message}`);
    }
  }
  return out;
}

/**
 * Enfileira o post semanal do LinkedIn no Worker (#8052), com o fallback de
 * capa única (decisão do editor, 261011): quando o Worker recusa o carrossel
 * com `linkedin_creds_missing` (sem credencial da API direta, #8055), reenvia
 * só a CAPA como imagem única pelo webhook Make — o mesmo caminho do post
 * diário. A legenda (`text`) já leva o link.
 *
 * Retorna `degraded: "cover_only"` quando foi o fallback que entrou (#10103),
 * pra o store marcar o downgrade — sem isso, a entrada fica `scheduled` igual
 * a um carrossel e não dá pra auditar nem reenviar o carrossel depois.
 *
 * Qualquer falha propaga (inclusive a do próprio fallback): quem chama decide
 * o bookkeeping (`skipped` pra `linkedin_creds_missing`, `failed` pro resto).
 *
 * #12372 item 3 — `idempotencyKey` (`linkedInWeeklyIdempotencyKey`) vai nos
 * três degraus, a mesma chave (mesma premissa da diária, #12661): o retry do
 * `postToWorkerQueue` depois de uma resposta perdida cai na mesma entry do
 * Worker (#10906), e um degrau seguinte por cima de uma entry gravada a
 * substitui na mesma key (conteúdo mudou, #10917) em vez de somar um 2º post.
 * 409 `already_fired`/`fire_in_progress` (o post desta chave já saiu ou está
 * saindo) é sucesso, sem enfileirar nada; `send_unknown` e 409 ilegível
 * propagam (ambíguo, nenhum degrau publica por cima).
 */
export async function enqueueWeeklyLinkedIn(
  workerUrl: string,
  workerToken: string,
  opts: {
    text: string;
    carouselImageUrls: string[];
    scheduledAt: string;
    destaque: string;
    /** #8055 — gera + hospeda o PDF do carrossel e devolve a URL pública e o
     *  título. Ausente = só carrossel (comportamento anterior). */
    prepareDocument?: () => Promise<WeeklyLinkedInDocument>;
    /** #12372 item 3 — chave idempotente do post na fila do Worker. Ausente = sem chave (comportamento anterior). */
    idempotencyKey?: string;
  },
): Promise<WeeklyLinkedInEnqueueResult> {
  const { text, carouselImageUrls, scheduledAt, destaque, prepareDocument, idempotencyKey } = opts;
  const keyTag = idempotencyKey ? { idempotency_key: idempotencyKey } : {};
  const alreadyQueued = (e: unknown): string | null => {
    const key = idempotencyKey ? idempotentConflictKey(e) : null;
    if (key !== null) {
      console.log(`WARN linkedin/${destaque} — a fila do Worker já tem este post disparado ou disparando (${idempotencyKey}); nada novo enfileirado (#12372).`);
    }
    return key;
  };

  // #8055 — o documento PDF SUBSTITUI o carrossel de imagens no LinkedIn
  // (premissa do editor). Falha na geração/upload do PDF, ou rejeição
  // DEFINITIVA do Worker (HTTP 4xx: nada foi gravado), cai no carrossel de
  // sempre com warning — nunca perde o post. Falha AMBÍGUA do enqueue (rede,
  // 5xx depois dos retries do cliente) propaga: a entry pode ter sido gravada,
  // e enfileirar o carrossel por cima publicaria duas vezes.
  let documentFallbackReason: string | undefined;
  if (prepareDocument) {
    let doc: WeeklyLinkedInDocument | null = null;
    try {
      doc = await prepareDocument();
    } catch (e) {
      documentFallbackReason = `pdf_failed:${(e as Error).message}`;
    }
    if (doc) {
      try {
        const response = await postToWorkerQueue(workerUrl, workerToken, {
          text,
          image_url: null,
          // Fallback do próprio Worker: se o documento falhar no disparo antes
          // de o post existir, ele publica este carrossel (fireLinkedInDocument).
          image_urls: carouselImageUrls.length > 0 ? carouselImageUrls : undefined,
          document_url: doc.url,
          document_title: doc.title,
          scheduled_at: scheduledAt,
          destaque,
          channel: "linkedin",
          ...keyTag,
        });
        return { key: response.key, format: "document", document_url: doc.url };
      } catch (e) {
        const firedKey = alreadyQueued(e);
        if (firedKey !== null) return { key: firedKey, format: "document", document_url: doc.url };
        // 409 fica de fora da "rejeição definitiva": com chave, é a entry já
        // disparada/ambígua (acima ou propagando); sem chave o Worker não devolve 409.
        if (!(e instanceof WorkerQueueError && e.status >= 400 && e.status < 500 && e.status !== 409)) throw e;
        documentFallbackReason = `document_rejected:${e.code ?? e.status}`;
      }
    }
    console.log(`WARN linkedin/${destaque} — documento PDF indisponível (${documentFallbackReason}); fallback: carrossel de imagens.`);
  }

  const fallbackTag = documentFallbackReason ? { document_fallback_reason: documentFallbackReason } : {};
  try {
    const response = await postToWorkerQueue(workerUrl, workerToken, {
      text,
      image_url: null,
      image_urls: carouselImageUrls,
      scheduled_at: scheduledAt,
      destaque,
      channel: "linkedin",
      ...keyTag,
    });
    return { key: response.key, format: "carousel", ...fallbackTag };
  } catch (e) {
    const firedKey = alreadyQueued(e);
    if (firedKey !== null) return { key: firedKey, format: "carousel", ...fallbackTag };
    if (!(e instanceof WorkerQueueError && e.code === "linkedin_creds_missing" && carouselImageUrls.length > 0)) {
      throw e;
    }
  }
  console.log(`WARN linkedin/${destaque} — sem credencial da API direta; fallback: capa como imagem única via Make.`);
  let response: { key: string };
  try {
    response = await postToWorkerQueue(workerUrl, workerToken, {
      text,
      image_url: carouselImageUrls[0],
      scheduled_at: scheduledAt,
      destaque,
      channel: "linkedin",
      ...keyTag,
    });
  } catch (e) {
    const firedKey = alreadyQueued(e);
    if (firedKey === null) throw e;
    response = { key: firedKey };
  }
  return { key: response.key, degraded: "cover_only", format: "cover_only", ...fallbackTag };
}

/**
 * #12372 item 3 — chave idempotente do post semanal do LinkedIn na fila do
 * Worker: `linkedin-weekly:{AAMMDD do sábado}-{mode}:main`. Fixa por ciclo e
 * modo (`highlights`/`clicked`), então re-rodar o script (retry de entry
 * `failed`, `--reschedule`) cai na mesma entry: o Worker devolve a duplicata,
 * troca o conteúdo ou o horário na mesma key (#10917/#10992), ou responde 409
 * se o post já saiu. Formato aceito: `[A-Za-z0-9._:-]{1,128}`.
 */
export function linkedInWeeklyIdempotencyKey(carouselKey: string): string {
  const key = `linkedin-weekly:${carouselKey}:main`;
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(key)) throw new Error(`idempotency_key inválida para o Worker: ${JSON.stringify(key)}`);
  return key;
}

/**
 * #14242 — chave idempotente do carrossel semanal de Instagram/Threads na fila
 * do Worker: `{canal}-weekly:{AAMMDD do sábado}-{mode}:main`. Mesmo desenho do
 * LinkedIn semanal (acima) e da diária (#14010): o retry do `postToWorkerQueue`
 * depois de uma resposta perdida e o re-run do script caem na mesma entry, em
 * vez de criar outra (uuid novo no Worker = segundo post público). O canal
 * entra no namespace: o carrossel do Instagram e o do Threads são posts
 * diferentes. Formato aceito: `[A-Za-z0-9._:-]{1,128}`.
 */
export function weeklyWorkerQueueIdempotencyKey(channel: "instagram" | "threads", carouselKey: string): string {
  const key = `${channel}-weekly:${carouselKey}:main`;
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(key)) throw new Error(`idempotency_key inválida para o Worker: ${JSON.stringify(key)}`);
  return key;
}

/**
 * #14242 — enfileira o carrossel semanal de Instagram/Threads com a chave
 * idempotente e o tratamento de falha da diária (`enqueueDailyWorkerPost`,
 * #14010): 409 `already_fired`/`fire_in_progress` da chave = sucesso sem post
 * novo; 4xx de validação propaga; 5xx/timeout/rede consulta a fila pela chave
 * antes de o caller gravar `failed`. `deps` só existe pra teste.
 */
export async function enqueueWeeklyWorkerCarousel(
  workerUrl: string,
  workerToken: string,
  o: {
    channel: "instagram" | "threads";
    carouselKey: string;
    text: string;
    carouselImageUrls: string[];
    scheduledAt: string;
    destaque: string;
  },
  deps: Pick<DailyWorkerEnqueueOptions, "post" | "lookup" | "lookupOptions" | "log"> = {},
): Promise<DailyWorkerEnqueueResult> {
  return enqueueDailyWorkerPost(
    workerUrl,
    workerToken,
    {
      idempotency_key: weeklyWorkerQueueIdempotencyKey(o.channel, o.carouselKey),
      text: o.text,
      image_url: null,
      image_urls: o.carouselImageUrls,
      scheduled_at: o.scheduledAt,
      destaque: o.destaque,
      channel: o.channel,
    },
    { logPrefix: `publish-weekly-social/${o.channel}`, ...deps },
  );
}

/**
 * #14251 — entry que o semanal grava quando `enqueueWeeklyWorkerCarousel`
 * lança: o 409 `send_unknown` do Worker (o disparo anterior desta chave
 * terminou ambíguo; o carrossel pode estar no ar) vira `send_unknown`, que a
 * retomada pula; o resto segue `failed`. Mesma regra da diária (#14243).
 */
export function weeklyWorkerEnqueueFailureEntry(
  platform: "instagram" | "threads",
  destaque: string,
  e: unknown,
): PostEntry {
  return { platform, destaque, url: null, scheduled_at: null, ...dailyWorkerEnqueueFailure(e) };
}

/**
 * #14300 — entry que o semanal grava no `--retry instagram|threads` quando o
 * Worker responde 409 `already_fired` à chave do carrossel: nada novo foi
 * enfileirado, então `send_unknown` com a instrução de postar à mão, nunca
 * `scheduled` (mesmo defeito que o #13088 fechou para o LinkedIn).
 */
export function weeklyWorkerRetryAlreadyFiredEntry(
  platform: "instagram" | "threads",
  destaque: string,
  carouselKey: string,
  workerKey: string,
): PostEntry {
  return {
    platform,
    destaque,
    url: null,
    scheduled_at: null,
    ...workerRetryAlreadyFiredFailure(weeklyWorkerQueueIdempotencyKey(platform, carouselKey), workerKey),
  };
}

/** #12394 — `check` do alarme de fallback do documento no lado do script. */
export const LINKEDIN_DOCUMENT_FALLBACK_CHECK = "linkedin-document-fallback";

/**
 * Pure (#12394): fingerprint do alarme pelo CÓDIGO do motivo, nunca pela
 * mensagem livre — o mesmo motivo recorrente reusa a MESMA issue de alarme
 * toda semana. `pdf_failed:<mensagem>` → `…:pdf_failed`;
 * `document_rejected:<código ou HTTP>` → `…:document_rejected:<código>`.
 */
export function linkedInDocumentFallbackFingerprint(reason: string): string {
  const sep = reason.indexOf(":");
  const kind = (sep >= 0 ? reason.slice(0, sep) : reason).trim() || "unknown";
  const detail = sep >= 0 ? reason.slice(sep + 1).trim() : "";
  const code = kind === "document_rejected" ? `document_rejected:${detail || "unknown"}` : kind;
  return `${LINKEDIN_DOCUMENT_FALLBACK_CHECK}:${code}`;
}

/** #8055 — PDF do carrossel já hospedado, pronto pro Worker baixar. */
export interface WeeklyLinkedInDocument {
  url: string;
  title: string;
}

export interface WeeklyLinkedInEnqueueResult {
  key: string;
  /** #10103 — capa única via Make em vez do carrossel. */
  degraded?: "cover_only";
  /** #8055 — formato que de fato foi enfileirado. */
  format: "document" | "carousel" | "cover_only";
  document_url?: string;
  /** #8055 — por que o documento não foi usado, quando foi tentado. */
  document_fallback_reason?: string;
}

/** #8055 — uploader do PDF (seam de teste); default `uploadImageToWorkerKV`. */
export type WeeklyPdfUploader = (filePath: string, kvKey: string) => Promise<string>;

/**
 * #8055 — gera o PDF do carrossel semanal a partir das URLs JÁ publicadas
 * (`buildWeeklyCarouselPdf`, mesma ordem do carrossel), grava em
 * `_internal/06-carousel.pdf` e sobe pro KV `POLL`, servido em `/img/{key}`.
 * A chave segue a allowlist `^img-[^:]+$` e leva o md5 dos bytes
 * (content-addressed: `Cache-Control: immutable`, e um PDF regenerado nunca
 * reaproveita a URL do anterior). O Worker do LinkedIn baixa essa URL no disparo.
 */
export async function prepareWeeklyLinkedInDocument(opts: {
  dataRoot: string;
  carouselKey: string;
  carouselImageUrls: string[];
  title: string;
  buildPdf?: (urls: readonly string[]) => Promise<Uint8Array>;
  upload?: WeeklyPdfUploader;
}): Promise<WeeklyLinkedInDocument> {
  const { dataRoot, carouselKey, carouselImageUrls, title } = opts;
  const pdf = await (opts.buildPdf ?? ((urls) => buildWeeklyCarouselPdf(urls)))(carouselImageUrls);
  const pdfPath = resolve(dataRoot, "weekly", carouselKey, "_internal", "06-carousel.pdf");
  mkdirSync(dirname(pdfPath), { recursive: true });
  writeFileSync(pdfPath, pdf);
  const md5 = createHash("md5").update(pdf).digest("hex");
  const kvKey = cloudflareKvKey(carouselKey, `weekly-${carouselKey}-carousel.pdf`, md5);
  const upload = opts.upload ?? defaultWeeklyPdfUploader;
  const url = await upload(pdfPath, kvKey);
  if (!/^https:\/\//.test(url)) throw new Error(`URL do PDF não é https: ${url}`);
  return { url, title };
}

const defaultWeeklyPdfUploader: WeeklyPdfUploader = async (filePath, kvKey) => {
  const platformCfg = readPlatformConfig();
  const kvNamespaceId = platformCfg?.poll?.kv_namespace_id;
  const workerUrl = platformCfg?.poll?.worker_url ?? DIARIA_EIA_URL;
  if (!kvNamespaceId) throw new Error("platform.config.json → poll.kv_namespace_id não configurado (PDF do LinkedIn)");
  const url = await uploadImageToWorkerKV(filePath, kvKey, { kvNamespaceId, workerUrl });
  await archiveUploadedFileToR2(filePath, kvKey); // #11412 fatia 3: cópia durável do PDF no R2, nunca lança
  return url;
};

/**
 * `dataRoot` é injetável (default `{ROOT}/data`, #4101 finding 7) — permite
 * testes de dispatch redirecionarem `data/weekly/{saturday}/` E
 * `data/beehiiv-cache/posts/` pra um tmpdir em vez de escrever no `data/`
 * real do projeto. `sectionCardGenerator` (#4513) é a mesma seam pro card
 * sob demanda de RADAR/USE MELHOR — testes injetam um fake em vez do
 * gerador real (custo de API paga).
 */
/** #13076 — canais aceitos por `--retry` no carrossel semanal (o X é do prep-weekly-twitter.ts). */
export const WEEKLY_RETRY_CHANNELS = ["instagram", "facebook", "threads", "linkedin"] as const;

/**
 * #13088 — `--retry linkedin` é recusado. A chave do Worker é fixa por
 * carrossel (`linkedInWeeklyIdempotencyKey`): depois que ela disparou, o
 * retry devolve 409 `already_fired`, que `enqueueWeeklyLinkedIn` trata como
 * sucesso, e o store passaria de `send_unknown` a `scheduled` sem post novo.
 * `failed` não precisa de `--retry`: a retomada normal já o refaz.
 */
export const WEEKLY_LINKEDIN_RETRY_REFUSAL =
  "--retry linkedin não é aceito (#13088): a chave do Worker deste carrossel já disparou e o retry pela mesma chave não posta nada novo. " +
  "LinkedIn failed: rode --schedule sem --retry (a retomada refaz failed). " +
  "LinkedIn send_unknown: confira a página no LinkedIn; se o carrossel não saiu, poste à mão.";

/**
 * #13088 — aviso de `send_unknown` na retomada, por canal (o LinkedIn não tem --retry).
 * #14252 — o `send_unknown` do 409 do Worker (`entry`) também não aceita
 * `--retry` (devolve o mesmo 409): a dica é conferir o perfil e postar à mão.
 */
export function weeklySendUnknownHint(channel: string, label: string, entry?: WorkerSendUnknownEntryLike | null): string {
  if (channel !== "linkedin" && isWorkerSendUnknownEntry(entry)) return workerSendUnknownManualHint(label);
  if (channel === "linkedin") {
    return `AVISO ${label}: envio não confirmado (send_unknown). Conferir a página no LinkedIn; se o carrossel não saiu, postar à mão — --retry linkedin não reposta (a chave do Worker já disparou, #13088).`;
  }
  return `AVISO ${label}: envio não confirmado (send_unknown). Conferir o perfil; se o carrossel não saiu, rodar com --schedule --retry ${channel} (re-tenta só este canal, #13076).`;
}

/**
 * #14170 — carrossel semanal numa página do Facebook, com o retry sem
 * duplicar do publicador diário (`dispatchFacebookCarousel`, #14131): falha
 * ambígua (5xx/timeout) consulta `/scheduled_posts` antes de repetir o POST;
 * achou, adota o id; leitura falhou, `send_unknown` (a retomada pula). Devolve
 * a entry do store (sem `mode`/tag, que o caller acrescenta). Nunca lança.
 */
export async function dispatchWeeklyFacebookPage(opts: {
  page: Pick<ResolvedFacebookPage, "slug" | "pageId" | "token">;
  apiVersion: string;
  caption: string;
  imageUrls: string[];
  scheduledAt: string;
  destaque: string;
  sleep?: (ms: number) => Promise<void>;
  lookupDelayMs?: number;
}): Promise<PostEntry> {
  const { page, scheduledAt, destaque } = opts;
  const label = facebookPageLabel(page.slug, destaque);
  const outcome = await dispatchFacebookCarousel({
    pageId: page.pageId,
    pageToken: page.token,
    apiVersion: opts.apiVersion,
    caption: opts.caption,
    scheduledAt,
    imageUrls: opts.imageUrls,
    label,
    sleep: opts.sleep,
    lookupDelayMs: opts.lookupDelayMs,
  });
  const entry = facebookOutcomeEntry(outcome, { pageId: page.pageId, pageSlug: page.slug, destaque, scheduledAt });
  if (outcome.kind === "created") {
    console.log(`OK ${label} — scheduled at ${scheduledAt} — ${entry.url}`);
  } else if (outcome.kind === "send_unknown") {
    console.error(`SEND_UNKNOWN ${label}: ${outcome.reason}`);
    console.warn(weeklySendUnknownHint("facebook", label));
  } else {
    console.error(`FAILED ${label}: ${outcome.reason}`);
  }
  return entry;
}

/** #13076 — `--retry instagram[,threads]`: `null` = flag ausente. */
export function parseWeeklyRetryChannels(
  raw: string | undefined,
  flagWithoutValue: boolean,
): { ok: true; ids: Set<string> | null } | { ok: false; error: string } {
  return parseRetryIdList(raw, flagWithoutValue, WEEKLY_RETRY_CHANNELS, {
    noun: "os canais",
    example: "--retry instagram ou --retry instagram,threads",
  });
}

/**
 * #13076 — decide, por canal (e por página do Facebook), o que esta rodada
 * despacha. Puro. Retomada (#13074): `published`/`send_unknown`/`scheduled`/
 * `draft` e `cancelling` (#12419) são pulados. Com `--retry`, só os canais
 * pedidos, e só se a entrada for `failed`/`send_unknown` (ou não existir).
 */
export function decideWeeklyChannelDispatch(
  posts: readonly PostEntry[],
  destaqueKey: string,
  fbPageSlugs: readonly string[],
  opts: { skipExisting: boolean; retryChannels: ReadonlySet<string> | null },
): {
  instagram: ResumeRetryDecision;
  threads: ResumeRetryDecision;
  linkedin: ResumeRetryDecision;
  facebook: Array<{ slug: string; decision: ResumeRetryDecision }>;
} {
  const entriesOf = (platform: string, pageSlug?: string) =>
    posts.filter((p) => p.platform === platform && p.destaque === destaqueKey && (pageSlug === undefined || resolvePostPage(p) === pageSlug));
  const decide = (channel: string, entries: PostEntry[]): ResumeRetryDecision => {
    // #12419: `cancelling` conta como existente na retomada (ver o caller).
    const cancelling = entries.find((p) => p.status === "cancelling");
    if (!opts.retryChannels && opts.skipExisting && cancelling) return { action: "skip-existing", existing: cancelling };
    return decideResumeOrRetry(channel, entries, { skipExisting: opts.skipExisting, retryIds: opts.retryChannels });
  };
  return {
    instagram: decide("instagram", entriesOf("instagram")),
    threads: decide("threads", entriesOf("threads")),
    linkedin: decide("linkedin", entriesOf("linkedin")),
    facebook: fbPageSlugs.map((slug) => ({ slug, decision: decide("facebook", entriesOf("facebook", slug)) })),
  };
}

export async function main(
  argv: string[] = process.argv.slice(2),
  opts: {
    dataRoot?: string;
    sectionCardGenerator?: SectionCardGenerator;
    flatCardGenerator?: FlatCardGenerator;
    newsCardGenerator?: NewsCardGenerator;
    /** #8055 — seams do PDF do LinkedIn (teste); default: download real + upload pro KV. */
    weeklyPdfBuilder?: (urls: readonly string[]) => Promise<Uint8Array>;
    weeklyPdfUploader?: WeeklyPdfUploader;
    /** Relógio injetável (#10389) — checagem de slot vencido e `validateScheduledTime`. */
    now?: Date;
    /**
     * #12397 — relógio lido imediatamente antes de cada DELETE do
     * `--reschedule` (teste); default: `now` se injetado, senão o relógio real.
     */
    clock?: () => Date;
    /** #10458 — config com `publishing.social.facebook.pages` (teste); default: `platform.config.json`. */
    facebookPagesConfig?: unknown;
    /** #12394 — alarme ao editor no fallback do documento do LinkedIn (teste); default: `notifyEditor`. */
    notify?: typeof notifyEditor;
    /** #16351 — `gh` do fechamento do alarme do documento (teste); default: o real, nunca sob o test runner. */
    alarmGhRun?: Parameters<typeof closeLinkedInDocumentFallbackAlarm>[1];
  } = {},
) {
  // #16351 — posts do LinkedIn enfileirados nesta invocação (os 2 modos).
  const documentTally: WeeklyDocumentTally = { document: 0, other: 0 };
  const closeDocumentAlarm = () => {
    if (documentTally.document > 0 && documentTally.other === 0) {
      closeLinkedInDocumentFallbackAlarm(LINKEDIN_DOCUMENT_FALLBACK_CHECK, opts.alarmGhRun);
    }
  };
  const dataRoot = opts.dataRoot ?? resolve(ROOT, "data");
  const { flags, values } = parseArgs(argv);
  const saturday = values["saturday"];
  if (!saturday) {
    console.error("ERRO: --saturday AAMMDD é obrigatório (data explícita, nunca inferida de today()).");
    process.exit(1);
    return;
  }
  // Valida formato/existência da data cedo (fail-fast, mensagem clara).
  try {
    parseEditionDate(saturday);
  } catch (e: any) {
    console.error(`ERRO: ${e.message}`);
    process.exit(1);
    return;
  }

  // #5330: dois carrosséis, "clicked" (comportamento original do #4483,
  // default — back-compat com quem já chama sem --mode) ou "highlights" (os
  // 5 D1 da semana, sem ranking por clique). Ver DEFAULT_MODE_DAY_OFFSET.
  const modeArg = values["mode"] ?? "clicked";
  if (modeArg !== "clicked" && modeArg !== "highlights" && modeArg !== "both") {
    console.error(`ERRO: --mode inválido: '${modeArg}' (esperado 'clicked', 'highlights' ou 'both').`);
    process.exit(1);
    return;
  }

  // #10389: --check-slot — só a checagem de horário, antes de qualquer
  // leitura de edição/cache. Aceita --mode both (checa os 2 modos).
  if (flags.has("check-slot")) {
    const code = runCheckSlot(modeArg, saturday, values, opts.now ?? new Date());
    if (code !== 0) process.exit(code);
    return;
  }

  // #5349: --mode both dispara os 2 modos em sequência, cada um reportando
  // sucesso/falha independente (falha em um NÃO impede o outro) — reusa a
  // mesma lógica de runOneMode, chamada 2x DENTRO do mesmo processo (nunca
  // spawna 2 processos filhos — perderia os seams de teste injetados em
  // `opts`, ex: dataRoot/sectionCardGenerator/flatCardGenerator). --day-offset
  // (override manual de agendamento) não compõe com --mode both — cada modo
  // usa seu próprio offset padrão (DEFAULT_MODE_DAY_OFFSET); quem precisar
  // sobrescrever roda os modos separadamente.
  // #12375: --reschedule cancela o agendamento existente DE UM modo e reagenda.
  // Só faz sentido agendando, num modo só, com o skip-existing ligado (é ele
  // que acha as entradas a cancelar).
  if (flags.has("reschedule")) {
    const clash = [
      modeArg === "both" ? "--mode both" : null,
      !flags.has("schedule") ? "ausência de --schedule" : null,
      flags.has("no-skip-existing") ? "--no-skip-existing" : null,
      flags.has("images-only") ? "--images-only" : null,
      flags.has("manifest-only") ? "--manifest-only" : null,
      flags.has("summary-manifest") ? "--summary-manifest" : null,
    ].filter((x): x is string => x !== null);
    if (clash.length > 0) {
      console.error(
        `ERRO: --reschedule não combina com ${clash.join(", ")}. Uso: --mode clicked|highlights --schedule --reschedule [--time HH:MM].`,
      );
      process.exit(1);
      return;
    }
  }

  // #13076: --retry refaz só os canais pedidos; precisa agendar e não compõe
  // com os modos que redespacham tudo ou não despacham nada.
  {
    const retryParsed = parseWeeklyRetryChannels(values["retry"], flags.has("retry"));
    if (!retryParsed.ok) {
      console.error(`ERRO: ${retryParsed.error}`);
      process.exit(1);
      return;
    }
    if (retryParsed.ids) {
      const clash = [
        !flags.has("schedule") ? "ausência de --schedule" : null,
        flags.has("no-skip-existing") ? "--no-skip-existing" : null,
        flags.has("reschedule") ? "--reschedule" : null,
        flags.has("images-only") ? "--images-only" : null,
        flags.has("manifest-only") ? "--manifest-only" : null,
        flags.has("summary-manifest") ? "--summary-manifest" : null,
      ].filter((x): x is string => x !== null);
      if (clash.length > 0) {
        console.error(`ERRO: --retry não combina com ${clash.join(", ")}. Uso: --schedule --retry instagram[,threads].`);
        process.exit(1);
        return;
      }
      // #13088: o LinkedIn sai pelo Worker com chave fixa por carrossel; o
      // retry reenviaria a mesma chave, o Worker responde 409 already_fired e
      // o 409 conta como sucesso: grava `scheduled` por cima do send_unknown
      // sem nenhum post novo. Recusado antes de qualquer envio.
      if (retryParsed.ids.has("linkedin")) {
        console.error(`ERRO: ${WEEKLY_LINKEDIN_RETRY_REFUSAL}`);
        process.exit(1);
        return;
      }
    }
  }

  // #13022: duas seleções explícitas ao mesmo tempo não têm leitura única.
  if ((values["force-urls"] != null || flags.has("force-urls")) && (values["shared-selection"] != null || flags.has("shared-selection"))) {
    console.error("ERRO: --force-urls e --shared-selection são excludentes (no pacote semanal, troque o item no gate: weekly-shared-selection.ts --swap).");
    process.exit(1);
    return;
  }

  if (modeArg === "both") {
    if (values["day-offset"] != null) {
      console.error(
        "ERRO: --day-offset não é compatível com --mode both (cada modo usa seu próprio offset padrão). Rode cada modo separadamente para sobrescrever.",
      );
      process.exit(1);
      return;
    }
    // #5905: mesmo motivo do --day-offset acima — "highlights" e "clicked"
    // têm pools de candidatos DIFERENTES (highlights só D1s da semana), então
    // a MESMA lista de URLs forçada não faz sentido aplicada aos 2 modos
    // simultaneamente. Quem precisar forçar os 2, roda os modos separados.
    if (values["force-urls"] != null || flags.has("force-urls")) {
      console.error(
        "ERRO: --force-urls não é compatível com --mode both (highlights e clicked têm pools de candidatos diferentes). Rode cada modo separadamente.",
      );
      process.exit(1);
      return;
    }
    // #5349: --manifest-only espera 1 objeto JSON puro no stdout (o caller —
    // Passo 1 do SKILL.md — faz JSON.parse direto) — "both" emitiria 2
    // objetos em sequência, quebrando esse contrato. "highlights" também
    // sempre devolve manifest vazio (não ranqueia por clique, #5330), então
    // não há ganho real em rodar os 2 nesse modo mesmo se o parse não fosse
    // um problema — direciona pro uso single-mode explícito.
    if (flags.has("manifest-only")) {
      console.error(
        "ERRO: --manifest-only não é compatível com --mode both (emitiria 2 JSONs em sequência). Rode --mode clicked --manifest-only — 'highlights' não ranqueia por clique, não tem nada pra enriquecer.",
      );
      process.exit(1);
      return;
    }
    // #11062: --summary-manifest também imprime 1 objeto JSON por modo.
    if (flags.has("summary-manifest")) {
      console.error(
        "ERRO: --summary-manifest não é compatível com --mode both (emitiria 2 JSONs em sequência). Rode cada modo separadamente (--mode clicked --summary-manifest / --mode highlights --summary-manifest).",
      );
      process.exit(1);
      return;
    }
    // #8385: mesmo motivo do --manifest-only acima — --images-only imprime 1
    // objeto JSON puro no stdout, "both" emitiria 2 em sequência quebrando o
    // parse do caller. Rode cada modo separadamente.
    if (flags.has("images-only")) {
      console.error(
        "ERRO: --images-only não é compatível com --mode both (emitiria 2 JSONs em sequência). Rode cada modo separadamente (--mode clicked --images-only / --mode highlights --images-only).",
      );
      process.exit(1);
      return;
    }
    console.log(
      '[publish-weekly-social] --mode both — rodando "highlights" e "clicked" em sequência (falha em um não impede o outro).',
    );
    const okHighlights = await runOneMode("highlights", saturday, flags, values, dataRoot, opts, documentTally);
    const okClicked = await runOneMode("clicked", saturday, flags, values, dataRoot, opts, documentTally);
    if (!okHighlights || !okClicked) {
      process.exit(1);
      return;
    }
    closeDocumentAlarm();
    return;
  }

  const mode = modeArg as WeeklyInstagramMode;
  // #11062: --summary-manifest só emite o insumo do agente — nunca agenda,
  // nem resolve imagens, nem é o manifest de cliques. Combinar calaria uma
  // das duas coisas sem aviso; recusa explícita.
  if (flags.has("summary-manifest")) {
    const clash = ["schedule", "images-only", "manifest-only"].filter((f) => flags.has(f));
    if (clash.length > 0) {
      console.error(`ERRO: --summary-manifest não combina com ${clash.map((f) => `--${f}`).join(", ")} (rode cada passo separado).`);
      process.exit(1);
      return;
    }
    // stdout só com o JSON (o Passo 2c redireciona pra arquivo).
    const okManifest = await withJsonOnlyStdout(() => runOneMode(mode, saturday, flags, values, dataRoot, opts));
    if (!okManifest) process.exit(1);
    return;
  }
  // #11738: --images-only também é consumido via JSON.parse(stdout) — a
  // narrativa da seleção (e qualquer console.log dos geradores de card) vai
  // pro stderr, stdout fica só com o objeto JSON final.
  if (flags.has("images-only")) {
    const okImages = await withJsonOnlyStdout(() => runOneMode(mode, saturday, flags, values, dataRoot, opts));
    if (!okImages) process.exit(1);
    return;
  }
  const ok = await runOneMode(mode, saturday, flags, values, dataRoot, opts, documentTally);
  if (!ok) {
    process.exit(1);
    return;
  }
  closeDocumentAlarm();
}

/** #16351 — desfecho dos posts do LinkedIn tentados: com o documento PDF ou não. */
export interface WeeklyDocumentTally {
  document: number;
  other: number;
}

/**
 * Saída de JSON puro no stdout em `--summary-manifest` (#11062) e
 * `--images-only` (#11738) — o resto do log vai pro stderr nesses modos.
 */
let emitJson: (text: string) => void = (text) => console.log(text);

/**
 * Roda `fn` com `console.log` redirecionado pro stderr; só `emitJson` escreve
 * no stdout (pelo `console.log` original). Restaura os dois no fim, mesmo em
 * exceção.
 */
async function withJsonOnlyStdout<T>(fn: () => Promise<T>): Promise<T> {
  const originalLog = console.log;
  emitJson = (text) => originalLog(text);
  console.log = (...args: unknown[]) => console.error(...args);
  try {
    return await fn();
  } finally {
    console.log = originalLog;
    emitJson = (text) => console.log(text);
  }
}

/** `platform.config.json` — leitura apenas, nunca escrito por este script. */
function readPlatformConfig(): any {
  return JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
}

/** Timezone do agendamento (`publishing.social.timezone`). */
function socialTimezoneOf(platformConfig: any): string {
  return platformConfig?.publishing?.social?.timezone ?? "America/Sao_Paulo";
}

/** Valida `--day-offset` (inteiro) — `null` quando inválido (erro já impresso). */
function parseDayOffsetArg(raw: string | undefined, fallback: number): number | null {
  if (raw == null) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    console.error(`ERRO: --day-offset inválido: '${raw}' (esperado inteiro, ex: 0, 1, -1).`);
    return null;
  }
  return parsed;
}

/**
 * `--check-slot` (#10389): calcula o slot de cada modo pedido e classifica
 * contra `now`. Retorna o exit code (0 = todos ok, 2 = algum vencido/perto
 * demais, 1 = argumento inválido).
 */
function runCheckSlot(modeArg: string, saturday: string, values: Record<string, string>, now: Date): number {
  const modes: WeeklyInstagramMode[] = modeArg === "both" ? ["highlights", "clicked"] : [modeArg as WeeklyInstagramMode];
  if (modeArg === "both" && values["day-offset"] != null) {
    console.error("ERRO: --day-offset não é compatível com --mode both (cada modo usa seu próprio offset padrão). Rode cada modo separadamente para sobrescrever.");
    return 1;
  }
  const platformConfig = readPlatformConfig();
  const timezone = socialTimezoneOf(platformConfig);
  const slots = [];
  for (const mode of modes) {
    const dayOffset = parseDayOffsetArg(values["day-offset"], DEFAULT_MODE_DAY_OFFSET[mode]);
    if (dayOffset == null) return 1;
    // #10305: mesmo horário que `--schedule` usaria (rotação de fim de
    // semana quando ativa) — senão o check classificaria outro slot.
    const time = resolveWeeklyTime({ explicitTime: values["time"], social: platformConfig?.publishing?.social, saturday, dayOffset });
    let scheduledAt: string;
    try {
      scheduledAt = computeWeeklyScheduledAt({ saturday, time, timezone, dayOffset });
    } catch (e: any) {
      console.error(`ERRO: ${e.message}`);
      return 1;
    }
    const check = checkWeeklySlot(scheduledAt, now);
    const nextDay = weeklyNextDayTime(platformConfig?.publishing?.social, saturday, dayOffset);
    const advice = formatSlotAdvice({ mode, saturday, check, now, dayOffset, nextDay });
    for (const line of advice) console.error(line);
    slots.push({ mode, ...check, advice });
  }
  console.log(JSON.stringify({ saturday, now: now.toISOString(), slots }, null, 2));
  return slots.every((s) => s.status === "ok") ? 0 : 2;
}

/**
 * Corpo do processamento de UM modo (#5349) — extraído de `main()` pra
 * permitir `--mode both` rodar os 2 modos em sequência dentro do MESMO
 * processo (preservando os seams de teste injetados via `opts`). Retorna
 * `false` em todo caminho que antes chamava `process.exit(1)` diretamente —
 * quem decide se aborta o PROCESSO é o caller (`main()` solo aborta na
 * hora; `--mode both` só aborta depois de tentar os 2 modos, e só se pelo
 * menos 1 falhou). `true` cobre sucesso real E os no-ops legítimos que já
 * saíam com código 0 antes do #5349 (preview sem `--schedule`, nenhum
 * candidato na semana, `--manifest-only`, skip-existing).
 */
/**
 * Casa URLs (ordem preservada) contra os candidatos ELEGÍVEIS da semana —
 * `--force-urls` (#5903) e `--shared-selection` (#13022). Casar contra
 * `ranked` cru deixaria passar URL comercial/afiliada/própria (#5905 fleet
 * review ALTO): ela é recusada pela mesma exclusão da seleção automática.
 * `null` = erro já impresso no stderr.
 */
export function resolveUrlsAgainstEligiblePool(
  ranked: InstagramRankedCandidate[],
  wantedUrls: string[],
  label: string,
): InstagramRankedCandidate[] | null {
  const eligible = ranked.filter((c) => !c.excluded);
  const byNormUrl = new Map(eligible.map((c) => [normalizeUrl(c.url), c] as const));
  const excludedByNormUrl = new Map(ranked.filter((c) => c.excluded).map((c) => [normalizeUrl(c.url), c] as const));
  const forced: InstagramRankedCandidate[] = [];
  const notFound: string[] = [];
  const commercial: string[] = [];
  for (const u of wantedUrls) {
    const c = byNormUrl.get(normalizeUrl(u));
    if (c) {
      forced.push(c);
    } else if (excludedByNormUrl.has(normalizeUrl(u))) {
      commercial.push(u);
    } else {
      notFound.push(u);
    }
  }
  if (commercial.length > 0) {
    console.error(
      `ERRO: ${label} contém URL(s) comercial/afiliada/própria (bloqueada pela mesma exclusão da seleção automática): ${commercial.join(", ")}`,
    );
    return null;
  }
  if (notFound.length > 0) {
    console.error(`ERRO: ${label} contém URL(s) fora do pool de candidatos elegíveis da semana: ${notFound.join(", ")}`);
    return null;
  }
  return forced;
}

/**
 * #13022: lê o recorte `clicked` de `shared-selection.json`
 * (`weekly-shared-selection.ts`). Recusa arquivo de outro sábado, ilegível ou
 * sem `clicked.urls`.
 */
export function readSharedClickedSelection(
  path: string,
  saturday: string,
):
  | { urls: string[]; manual: boolean; warnings: string[]; file: Parameters<typeof checkSharedFileForProduct>[1] }
  | { error: string } {
  if (!existsSync(path)) return { error: `${path} não existe — rode weekly-shared-selection.ts antes.` };
  let shared: any;
  try {
    shared = JSON.parse(readFileSync(path, "utf8"));
  } catch (e: any) {
    return { error: `${path} ilegível: ${e.message}` };
  }
  if (shared?.version !== 1 || !Array.isArray(shared.clicked?.urls) || !Array.isArray(shared.linkedin?.urls) || !Array.isArray(shared.ranking)) {
    return { error: `${path} não é uma seleção compartilhada válida (version 1, com clicked, linkedin e ranking).` };
  }
  if (shared.saturday !== saturday) return { error: `${path} é do sábado ${shared.saturday}, não de ${saturday}.` };
  const badOverrides = validateOverrides(shared.overrides);
  if (badOverrides) return { error: `${path}: ${badOverrides} — re-rode weekly-shared-selection.ts (--reset-overrides).` };
  // Empate já escolhido pelo editor, ou zerado por uma troca depois da escolha
  // (#13035: `pending: null`): o aviso de "escolha manual necessária" não vale
  // mais (mesmo filtro do select-linkedin-weekly.ts).
  const unresolved = Boolean(shared.clicked.pending) && shared.clicked.pending.resolution !== "editor";
  const warnings: string[] = (shared.clicked.warnings ?? []).filter(
    (w: string) => unresolved || !w.includes("escolha manual necessária no gate"),
  );
  if (unresolved) {
    warnings.push("Empate (#5109) do clicked ainda com a SUGESTÃO do pacote (desempate editorial) — confirme ou troque no gate consolidado.");
  }
  return { urls: shared.clicked.urls, manual: Boolean(shared.clicked.manual), warnings, file: shared };
}

async function runOneMode(
  mode: WeeklyInstagramMode,
  saturday: string,
  flags: Set<string>,
  values: Record<string, string>,
  dataRoot: string,
  opts: {
    dataRoot?: string;
    sectionCardGenerator?: SectionCardGenerator;
    flatCardGenerator?: FlatCardGenerator;
    newsCardGenerator?: NewsCardGenerator;
    weeklyPdfBuilder?: (urls: readonly string[]) => Promise<Uint8Array>;
    weeklyPdfUploader?: WeeklyPdfUploader;
    now?: Date;
    clock?: () => Date;
    facebookPagesConfig?: unknown;
    notify?: typeof notifyEditor;
  },
  documentTally?: WeeklyDocumentTally,
): Promise<boolean> {
  const editionsRoot = resolve(ROOT, values["editions-root"] ?? "data/editions");
  const beehiivPostsDir = resolve(dataRoot, "beehiiv-cache/posts");
  // #6185: dir Kit relativo ao MESMO dataRoot injetável de teste (nunca o
  // repo real) — mesmo padrão de `beehiivPostsDir` acima (equivale a
  // `DEFAULT_KIT_BROADCASTS_DIR` quando `dataRoot` é o default).
  const kitBroadcastsDir = resolve(dataRoot, "kit-cache/broadcasts");
  // #10305: sem `--time`, o horário vem da rotação semanal (resolvido mais
  // abaixo, com o config já lido) ou cai em DEFAULT_WEEKLY_TIME.
  const explicitTime: string | undefined = values["time"];
  const now = opts.now ?? new Date();
  const dayOffset = parseDayOffsetArg(values["day-offset"], DEFAULT_MODE_DAY_OFFSET[mode]);
  if (dayOffset == null) return false;
  const doSchedule = flags.has("schedule");
  // #8385: resolve/gera as imagens do carrossel (mesma pipeline de
  // `--schedule`) e imprime as URLs em JSON — sem despachar pra nenhum
  // canal. Incompatível com `--schedule` (a resolução de imagem já faz
  // parte desse fluxo).
  const imagesOnly = flags.has("images-only");
  if (imagesOnly && doSchedule) {
    console.error(
      "ERRO: --images-only não é compatível com --schedule (a resolução de imagem já acontece dentro do fluxo de --schedule; --images-only existe pra resolvê-la SEM despachar pros canais).",
    );
    return false;
  }
  const skipExisting = !flags.has("no-skip-existing");
  // #13076 — validado em main(); aqui só relido.
  const retryParsed = parseWeeklyRetryChannels(values["retry"], flags.has("retry"));
  const retryChannels = retryParsed.ok ? retryParsed.ids : null;
  const forceIncompleteWeek = flags.has("force-incomplete-week"); // herdado do #4101 finding 6
  // #4511 fleet review ALTO: confirmação explícita pra prosseguir com dado
  // de clique incompleto (post ausente do cache OU não-enriquecido por
  // link) — ver gate abaixo, logo após montar `warnings`. Só se aplica ao
  // modo "clicked" — "highlights" não ranqueia por clique (#5330).
  const forceIncompleteClickData = flags.has("force-incomplete-click-data");
  const manifestOnly = flags.has("manifest-only");

  const { year, month, day } = parseEditionDate(saturday);
  const saturdayDate = new Date(year, month - 1, day);
  const weekCandidates = resolveWeeklyEditionDirs(saturdayDate, editionsRoot);
  const contentWindow = weekCandidates.map((c) => c.date);
  const missingEditions = weekCandidates.filter((c) => !c.exists);
  const existingCandidates = weekCandidates.filter((c) => c.exists);

  // Manifest de enriquecimento via MCP — Beehiiv-only de propósito (ver
  // docstring de `loadUnifiedPostsForRanking`/`loadBeehiivCache` acima).
  const cachePosts = loadBeehiivCache(beehiivPostsDir);
  const windowPosts = matchPostsToWindow(cachePosts, contentWindow);

  // #6185: seleção por clique lê Beehiiv+Kit unificado — mesma partição por
  // origem que o #6048 aplicou à verificação de assinante e que
  // `select-linkedin-weekly.ts` já aplica desde o mesmo PR. **O cache Kit é
  // real desde o #7570** (`kit-sync.ts` roda no Stage 0 diário) — a ressalva
  // original ("`loadKitCache` devolve `[]`, comportamento não muda") caducou,
  // e foi o que mascarou o defeito de fusão corrigido no #7637: com as duas
  // origens populadas, quem vence a vaga da data passou a importar.
  const unifiedPosts = loadUnifiedPostsForRanking(beehiivPostsDir, kitBroadcastsDir);
  const windowPostsUnified = matchPostsToWindow(unifiedPosts, contentWindow);

  // #4456-style manifest mode (mesmo padrão de `select-linkedin-weekly.ts
  // --manifest-only`): resolvido ANTES de qualquer console.log narrativo,
  // pra stdout ficar JSON puro e parseável pelo caller (diagnóstico desde o
  // #11225, que aposentou o `beehiiv-clicks-enricher` que consumia isto).
  if (manifestOnly) {
    // #5330: "highlights" não ranqueia por clique — não há nada pra
    // enriquecer, o manifest sai sempre vazio.
    const manifest = mode === "highlights" ? [] : identifyInstagramPostsNeedingClicks(windowPosts);
    console.log(
      JSON.stringify(
        { saturday, mode, contentWindow, editionsFound: existingCandidates.map((c) => c.date), posts_needing_clicks: manifest },
        null,
        2,
      ),
    );
    return true;
  }

  if (missingEditions.length > 0) {
    console.log(
      `[publish-weekly-social] ${missingEditions.length} edição(ões) da semana sem 02-reviewed.md — ` +
        `fora do pool de candidatos: ${missingEditions.map((c) => c.date).join(", ")}`,
    );
  }

  const rawCandidates = existingCandidates.flatMap((c) => {
    try {
      // #13051: o erro intencional da edição nunca sai dela (títulos/corpo dos cards, manifest de resumos).
      return extractInstagramCandidates(readReviewedMdScrubbed(c.dir, c.date), c.date);
    } catch (e: any) {
      console.warn(`[publish-weekly-social] SKIP ${c.dir} — falha ao ler/parsear 02-reviewed.md: ${e.message}`);
      return [];
    }
  });

  if (rawCandidates.length === 0) {
    if (flags.has("summary-manifest")) {
      const carouselKey = `${saturday}-${mode}`;
      emitJson(JSON.stringify({ saturday, mode, carouselKey, summariesPath: weeklySummariesPath(dataRoot, carouselKey), items: [] }, null, 2));
    }
    console.log(
      `[publish-weekly-social] Nenhum candidato (DESTAQUE 1/2/3 com URL) na semana anterior a ${saturday} — ` +
        `post semanal NÃO será publicado (nenhum publisher chamado).`,
    );
    return true;
  }

  const ranked: InstagramRankedCandidate[] = rawCandidates.map((c) => {
    const post = windowPostsUnified.get(c.editionDate);
    const clicks = clickCountsForUrl(c.url, post?.stats?.clicks);
    const opens = uniqueOpensOf(post);
    return toRankedCandidate(c, clicks, opens, windowPostsUnified.has(c.editionDate));
  });

  // #5330: "highlights" pega os 5 D1 em ordem cronológica, sem ranking por
  // clique — dado de clique não entra na conta, então nem carrega os
  // warnings/gates de completude de clique abaixo (só fazem sentido pra
  // "clicked").
  // `--allow-own-editions 260914,...` (editor, 260919): D1 de edição cujo
  // destaque é conteúdo próprio (ex: lançamento do editor) entra no highlights
  // apesar da exclusão comercial/própria. Só afeta o modo highlights.
  const allowOwnRaw = values["allow-own-editions"];
  if (flags.has("allow-own-editions") && !allowOwnRaw) {
    console.error('ERRO: --allow-own-editions foi passado sem valor (ex: "--allow-own-editions 260914"). Omita a flag pra não usá-la.');
    return false;
  }
  if (allowOwnRaw && mode !== "highlights") {
    console.log(`[publish-weekly-social] --allow-own-editions ignorado no modo ${mode} (só vale em highlights).`);
  }
  const allowOwn = parseAllowOwnEditions(allowOwnRaw);
  if (allowOwn.invalid.length > 0) {
    console.error(`ERRO: --allow-own-editions inválido: ${allowOwn.invalid.join(", ")} (esperado AAMMDD separados por vírgula).`);
    return false;
  }
  const rankedForSelection = mode === "highlights" ? applyOwnEditionAllowance(ranked, allowOwn.editions) : ranked;
  if (mode === "highlights") {
    for (const ed of allowOwn.editions) {
      if (!rankedForSelection.some((c) => c.kind === "destaque" && c.destaqueNumber === 1 && c.editionDate === ed)) {
        console.warn(`[publish-weekly-social] AVISO: --allow-own-editions ${ed} não casa nenhum D1 da janela.`);
      }
    }
  }
  const selection = mode === "highlights" ? selectInstagramHighlights(rankedForSelection) : selectInstagramWeekly(ranked, WEEKLY_EXPECTED_ITEMS);
  let items = selection.selected;
  let selectionWarnings = selection.warnings;

  // --force-urls (override manual, ad-hoc): substitui a seleção algorítmica
  // por uma lista explícita de URLs, na ordem dada — pedido direto do editor
  // depois de revisar o ranking completo, quando o desempate por ruído da
  // seleção automática (`withinClickNoise`/`editorialTiebreakScore`) não bate
  // com o julgamento editorial no momento. Reusa TODO o resto do pipeline
  // (imagem, caption, agendamento, persistência) sem alteração — só troca
  // QUAIS candidatos entram em `items` e em que ordem.
  //
  let manualOverride = false;
  // `--force-urls` sem valor (fim do argv, ou seguido de outra `--flag`)
  // cai em `flags`, não em `values` — sem este guard, o script silenciosamente
  // ignorava a intenção do editor e voltava pra seleção algorítmica sem
  // nenhum aviso (#5905 fleet review ALTO).
  if (flags.has("force-urls")) {
    console.error(
      `ERRO: --force-urls foi passado sem valor (ex: "--force-urls url1,url2,url3"). Omita a flag pra não usá-la.`,
    );
    return false;
  }
  const forceUrlsArg = values["force-urls"];
  if (forceUrlsArg) {
    const wantedUrls = [...new Set(forceUrlsArg.split(",").map((u) => u.trim()).filter(Boolean))];
    const forced = resolveUrlsAgainstEligiblePool(ranked, wantedUrls, "--force-urls");
    if (!forced) return false;
    items = forced;
    manualOverride = true;
    selectionWarnings = [
      `SELEÇÃO MANUAL (--force-urls): ${forced.length} item(ns) escolhidos explicitamente pelo editor, substituindo a seleção algorítmica.`,
    ];
  }

  // #13022: `--shared-selection` (pacote semanal) — o carrossel clicked usa
  // o recorte `clicked` do ranking compartilhado com o LinkedIn
  // (`weekly-shared-selection.ts`). Mesma validação de pool do --force-urls;
  // a intro "mais lidas" só troca pela neutra quando houve troca no gate
  // (`clicked.manual`), porque sem ela a ordem ainda é a do clique.
  let sharedOverride = false;
  if (flags.has("shared-selection")) {
    console.error("ERRO: --shared-selection foi passado sem valor (caminho do shared-selection.json).");
    return false;
  }
  const sharedSelectionArg = values["shared-selection"];
  if (sharedSelectionArg && mode === "highlights") {
    console.log("[publish-weekly-social] --shared-selection ignorado no modo highlights (os D1 da semana não vêm do ranking).");
  } else if (sharedSelectionArg) {
    const shared = readSharedClickedSelection(sharedSelectionArg, saturday);
    if ("error" in shared) {
      console.error(`ERRO: --shared-selection inválido: ${shared.error}`);
      return false;
    }
    // Revisão da PR #13026: refaz a seleção com o cache de agora e as decisões
    // gravadas. Se ela mudou (ou o hash da aprovação não bate), ou se o empate
    // do clicked não foi decidido, agendar publicaria o que o editor não viu:
    // exit 2. Taxa que mudou sem mudar a seleção é só aviso. Na prévia, tudo avisa.
    const sharedCandidates = buildSharedCandidates(
      existingCandidates.map((c) => ({ date: c.date, md: readReviewedMdScrubbed(c.dir, c.date) })),
      windowPostsUnified,
    );
    const check = checkSharedFileForProduct("clicked", shared.file, {
      editionsFound: existingCandidates.map((c) => c.date),
      candidates: sharedCandidates,
    });
    // #13035: sem aprovação gravada (nunca aprovado, ou --pick/--swap depois
    // da aprovação, que zeram o campo) o hash não tem com que comparar, então
    // agendar exige `approved`. Só o caminho --no-gates (--allow-suggested-ties)
    // agenda sem aprovação, por definição.
    const allowUnapproved = flags.has("allow-suggested-ties");
    const blockers = [
      ...check.blocking.map((d) => `seleção compartilhada desatualizada: ${d}`),
      ...(check.pendingUnresolved && !allowUnapproved
        ? ["empate (#5109) do clicked ainda só com a sugestão — confirme no gate (weekly-shared-selection.ts --confirm-suggestions) ou, só no caminho --no-gates, passe --allow-suggested-ties"]
        : []),
      ...(!check.approved && !allowUnapproved
        ? ["seleção compartilhada sem aprovação do gate (nunca aprovada, ou --pick/--swap depois da aprovação) — grave a aprovação com weekly-shared-selection.ts --confirm-suggestions ou, só no caminho --no-gates, passe --allow-suggested-ties"]
        : []),
    ];
    if (blockers.length > 0 && doSchedule) {
      console.error(`ERRO: --shared-selection recusado no --schedule:\n  - ${blockers.join("\n  - ")}`);
      process.exit(2);
      return false;
    }
    const resolved = resolveUrlsAgainstEligiblePool(ranked, shared.urls, "--shared-selection");
    if (!resolved) return false;
    items = resolved;
    sharedOverride = true;
    manualOverride = shared.manual;
    selectionWarnings = [
      `SELEÇÃO COMPARTILHADA (#13022, ${sharedSelectionArg}): ${resolved.length} item(ns) do ranking único do pacote semanal${shared.manual ? ", com troca feita no gate" : ""}.`,
      ...shared.warnings,
      ...check.warnings,
      ...blockers.map((b) => `Antes do --schedule: ${b}.`),
    ];
  }

  const editionsMissingClickData =
    mode === "clicked" ? existingCandidates.filter((c) => !windowPostsUnified.has(c.date)).map((c) => c.date) : [];
  const warnings = [...selectionWarnings];
  for (const date of editionsMissingClickData) {
    warnings.push(
      `Sem dados de clique pra edição ${date} — post não encontrado/confirmado no cache Beehiiv/Kit; candidatos dessa edição não competiram por clique real.`,
    );
  }
  // #7637: mesma checagem de `select-linkedin-weekly.ts` — data pós-cutover
  // de envio (#7388/#7386) que resolveu pro cache BEEHIIV. `matchPostsToWindow`
  // já prefere Kit quando os dois existem, então isto só acontece quando o
  // Kit não tem post cacheado pro dia. Só faz sentido no modo "clicked"
  // (o modo "highlights" não ranqueia por clique, ver #5330).
  if (mode === "clicked") {
    for (const date of detectPostCutoverBeehiivDates(windowPostsUnified)) {
      warnings.push(
        `Edição ${date} resolveu pro cache BEEHIIV mesmo sendo pós-cutover de envio (${KIT_SEND_CUTOVER_AAMMDD}, #7388) — a Beehiiv tem 0 assinantes ativos, então esses cliques não medem entrega real. Rode \`npx tsx scripts/kit-sync.ts\` e re-rode antes de confiar na seleção.`,
      );
    }
    const dualOrigin = detectDualOriginDates(unifiedPosts, contentWindow);
    if (dualOrigin.length > 0) {
      warnings.push(
        `${dualOrigin.length} edição(ões) da janela saíram pelos DOIS canais (rampa Kit + base Beehiiv): ${dualOrigin.join(", ")} — o ranking usou só os cliques do Kit (lado que venceu o desempate), então o número de cada candidato desses dias cobre um canal só — a proporção entre os dois lados varia por dia, não é meio a meio.`,
      );
    }
  }

  const manifest = mode === "clicked" ? identifyInstagramPostsNeedingClicks(windowPosts) : [];
  if (manifest.length > 0) {
    warnings.push(
      `${manifest.length} post(s) da janela ainda sem clicks enriquecidos no cache (posts antigos da Beehiiv; o beehiiv-clicks-enricher foi aposentado no #11225, então eles não serão mais enriquecidos).`,
    );
  }
  const suspiciousPicks = items.filter((c) => hasSuspiciousCommercialLanguage(`${c.title} ${c.body}`));
  for (const c of suspiciousPicks) {
    warnings.push(
      `"${c.title}" (${c.editionDate}) contém linguagem comercial (parceria/patrocinado/divulgação/cupom/desconto) apesar de não estar na blocklist de domínio — confira antes de aprovar.`,
    );
  }

  // #4511 fleet review ALTO (silent-failure-hunter): dado de clique
  // NÃO-enriquecido é indistinguível de "genuinamente zero cliques" —
  // `toRankedCandidate` marca `hasClickData:true` baseado em "o post existe
  // no cache local" (`windowPostsUnified.has(...)`, #6185), não em "o clique
  // POR LINK foi de fato enriquecido" (`stats.clicks` preenchido). Um post presente mas
  // não-enriquecido entra no ranking com `ratePct: 0` E `hasClickData: true`
  // — igual a um post que genuinamente teve zero cliques. Os warnings acima
  // (`editionsMissingClickData`/`manifest`) documentavam isso mas nunca
  // bloqueavam — só `WEEKLY_MIN_ITEMS` (contagem) tinha `process.exit(1)` —
  // e em `--no-gates` ninguém via o warning antes do `--schedule` disparar.
  // Mesmo rigor (banner + exit(1) a menos de flag explícita) do bloco
  // WEEKLY_MIN_ITEMS logo abaixo.
  if (editionsMissingClickData.length > 0 || manifest.length > 0) {
    const banner = [
      "",
      "=".repeat(72),
      `ATENÇÃO: dado de clique INCOMPLETO para o post semanal de ${saturday}.`,
      ...(editionsMissingClickData.length > 0
        ? [`${editionsMissingClickData.length} edição(ões) sem post confirmado no cache Beehiiv/Kit: ${editionsMissingClickData.join(", ")}.`]
        : []),
      ...(manifest.length > 0
        ? [
            `${manifest.length} post(s) da janela ainda sem clicks enriquecidos por link (stats.clicks vazio, ` +
              `apesar de email.clicks>0): ${manifest.map((m) => m.title || m.id).join(", ")}.`,
          ]
        : []),
      "",
      "Candidatos dessas edições entram no ranking com ratePct=0 e hasClickData=true —",
      "indistinguível de 'genuinamente zero cliques'. A seleção por clique NÃO está",
      "competindo de verdade pra esses itens.",
      "",
      forceIncompleteClickData
        ? "--force-incomplete-click-data presente: prosseguindo mesmo assim (confirmação explícita do editor)."
        : "Edição sem post no cache: rode `npx tsx scripts/kit-sync.ts` e re-rode. Post antigo da Beehiiv sem clicks por link não tem mais como ser enriquecido (o beehiiv-clicks-enricher foi aposentado no #11225). Se esta incompletude for aceitável, rode de novo com --force-incomplete-click-data para confirmar e publicar assim mesmo. Sem a flag, o script aborta.",
      "=".repeat(72),
      "",
    ].join("\n");
    console.error(banner);
    if (!forceIncompleteClickData) {
      return false;
    }
  }

  // #4101 self-review finding 6 (semântica ajustada pelo #4483 — ver
  // WEEKLY_MIN_ITEMS acima): a seleção preencheu menos que o mínimo aceito
  // sem confirmação explícita.
  if (items.length < WEEKLY_MIN_ITEMS) {
    const banner = [
      "",
      "=".repeat(72),
      `ATENÇÃO: seleção MATERIALMENTE INCOMPLETA para o post semanal de ${saturday}.`,
      `Selecionados ${items.length} de ${WEEKLY_EXPECTED_ITEMS} itens esperados (mínimo aceito sem confirmação: ${WEEKLY_MIN_ITEMS}).`,
      `Edições ausentes no disco: ${missingEditions.map((c) => c.date).join(", ") || "(nenhuma — o pool ficou pequeno por exclusão comercial/própria ou falta de candidatos elegíveis)"}`,
      "",
      mode === "highlights"
        ? "O valor do post semanal é 'os principais destaques da semana' — publicar"
        : "O valor do post semanal é 'os itens mais clicados da semana' — publicar",
      "menos que isso entrega ao leitor algo diferente do prometido.",
      "",
      forceIncompleteWeek
        ? "--force-incomplete-week presente: prosseguindo mesmo assim (confirmação explícita do editor)."
        : "Se esta for uma semana curta LEGÍTIMA (feriado, etc.), rode de novo com --force-incomplete-week para confirmar e publicar assim mesmo. Sem a flag, o script aborta.",
      "=".repeat(72),
      "",
    ].join("\n");
    console.error(banner);
    if (!forceIncompleteWeek) {
      return false;
    }
  }

  const modeLabel = mode === "highlights" ? "destaque(s)" : "item(ns) selecionado(s) por clique";
  console.log(
    `[publish-weekly-social] modo=${mode} — ${items.length} ${modeLabel}: ` +
      items.map((i) => (mode === "highlights" ? `${i.title} (${i.editionDate})` : `[${i.ratePct.toFixed(2)}%] ${i.title} (${i.editionDate})`)).join("; "),
  );
  if (warnings.length > 0) {
    console.log("\nWarnings:");
    for (const w of warnings) console.log(`  - ${w}`);
  }
  // #10388: grupo de cada empate (vencedor + quem perdeu a vaga) sempre no
  // `clicked` algorítmico; ranking completo sob `--show-ranking`. Com
  // `--force-urls` a seleção não vem do ranking, então nada disso se aplica.
  if (mode === "clicked" && !manualOverride && !sharedOverride) {
    const tieLines = formatTieGroupsForPreview(selection.ties);
    if (tieLines.length > 0) console.log(`\n${tieLines.join("\n")}`);
    if (flags.has("show-ranking")) console.log(`\n${formatRankingForPreview(selection).join("\n")}`);
  } else if (flags.has("show-ranking")) {
    console.log(
      `\n[publish-weekly-social] --show-ranking ignorado no modo ${mode}${sharedOverride ? " com --shared-selection" : manualOverride ? " com --force-urls" : ""} (só vale na seleção por clique própria).`,
    );
  }

  const platformConfig = readPlatformConfig();
  const timezone = socialTimezoneOf(platformConfig);
  const time = resolveWeeklyTime({ explicitTime, social: platformConfig?.publishing?.social, saturday, dayOffset });
  const scheduledAt = computeWeeklyScheduledAt({ saturday, time, timezone, dayOffset });
  // #10389: slot vencido/perto demais avisado JÁ no preview (Passo 2 da
  // skill), com as opções — antes só aparecia como erro no --images-only.
  const slotAdvice = formatSlotAdvice({
    mode,
    saturday,
    check: checkWeeklySlot(scheduledAt, now),
    now,
    dayOffset,
    nextDay: weeklyNextDayTime(platformConfig?.publishing?.social, saturday, dayOffset),
  });
  // #5905: seleção manual (--force-urls) torna a intro padrão de "clicked"
  // ("As notícias de IA mais lidas da semana", #7571) factualmente incorreta
  // — a ordem não vem mais do ranking. `introOverride` troca por uma frase
  // neutra nesse caso;
  // `undefined` preserva a intro de sempre pro caminho algorítmico.
  const introOverride = manualOverride ? "Os destaques da semana na diar.ia.br:" : undefined;
  // #11062: resumo por item escrito pelo `weekly-summary-writer` (skill,
  // Passo 2) no lugar do "Por que isso importa" cru. `--summary-manifest`
  // emite o insumo do agente e para; nos demais caminhos, o arquivo
  // `06-summaries.json` é lido e validado aqui.
  const summariesPath = weeklySummariesPath(dataRoot, `${saturday}-${mode}`);
  if (flags.has("summary-manifest")) {
    emitJson(
      JSON.stringify(
        {
          saturday,
          mode,
          carouselKey: `${saturday}-${mode}`,
          summariesPath,
          items: items.map((item, i) => ({
            index: i + 1,
            url: item.url,
            title: item.title,
            editionDate: item.editionDate,
            body: item.body,
            why: item.why,
          })),
        },
        null,
        2,
      ),
    );
    return true;
  }
  let summaryResolution: ReturnType<typeof resolveWeeklySummaries>;
  try {
    summaryResolution = resolveWeeklySummaries(items, readWeeklySummaries(summariesPath, `${saturday}-${mode}`));
  } catch (e: any) {
    // Arquivo corrompido/malformado nunca vira "sem resumo" em silêncio, mas
    // também não derruba o outro modo de um --mode both (falha só este).
    console.error(`ERRO ${mode}: ${e.message} — corrija ou apague o arquivo e rode o Passo 2c de novo.`);
    return false;
  }
  const summaryProblems = [
    ...summaryResolution.missing.map((x) => `sem resumo: "${x.title}"`),
    ...summaryResolution.invalid.map((x) => `resumo inválido em "${x.title}": ${x.problems.join("; ")}`),
  ];
  const allowWhyFallback = flags.has("allow-why-fallback");
  if (summaryProblems.length > 0) {
    console.error(
      `\n[publish-weekly-social] resumos (#11062, ${summariesPath}):\n  - ${summaryProblems.join("\n  - ")}\n` +
        (allowWhyFallback
          ? "  --allow-why-fallback: esses itens usam o \"Por que isso importa\" cru na legenda."
          : "  Na legenda abaixo, esses itens aparecem com o \"Por que isso importa\" cru. Rode --summary-manifest, dispatche o agente " +
            "weekly-summary-writer (Passo 2c do SKILL.md) e re-rode. Sem resumo válido para todos os itens, --schedule aborta " +
            "(--allow-why-fallback aceita o texto antigo)."),
    );
  }
  for (const w of summaryResolution.warnings) {
    console.error(`[publish-weekly-social] aviso de resumo em "${w.title}": ${w.warnings.join("; ")}`);
  }
  // #11065: Humanizador + Clarice sobre os resumos (Passo 2c). Aviso, nunca
  // barra: com a Clarice fora segue o texto humanizado e o editor decide no gate.
  const passWarnings = weeklySummaryPassWarnings(readWeeklySummaryPasses(summariesPath));
  for (const w of passWarnings) console.error(`[publish-weekly-social] aviso: ${w}`);
  for (const o of summaryResolution.orphans) {
    console.error(`[publish-weekly-social] aviso: 06-summaries.json tem resumo para URL fora da seleção atual (${o}) — seleção mudou desde o Passo 2c?`);
  }
  const captionItems = items.map((item) => ({ ...item, summary: summaryResolution.ok.get(item.url) }));
  const caption = formatInstagramWeekly(captionItems, mode, introOverride);
  // #5348: MESMO carrossel/itens/ordem — só a linha final de CTA difere
  // (Facebook aceita link clicável no corpo, Instagram não). Mesmo
  // `scheduledAt`/`carouselImageUrls` que o Instagram — ver dispatch abaixo.
  const fbCaption = formatFacebookWeekly(captionItems, mode, introOverride);
  // #14846: LinkedIn reusa o texto do Facebook (#8052), mas com o UTM do
  // link de arquivo trocado pelo do LinkedIn (`utm_source=linkedin`).
  const linkedInCaption = toLinkedInWeeklyCaption(fbCaption);
  // #5348 (unidade Threads): MESMO carrossel/itens/ordem, caption compacta
  // (orçamento de 500 chars da Threads API, ver format-weekly-social.ts) —
  // mesmo `scheduledAt`/`carouselImageUrls` dos outros 2 canais.
  const threadsCaption = formatThreadsWeekly(captionItems, mode, introOverride);
  // #13051: guard — o erro intencional de qualquer edição da semana não sai na
  // legenda nem nos cards (títulos dos itens). Pega texto que não veio do scrub
  // (resumo do agente, seleção compartilhada antiga). Prévia avisa; agendar aborta.
  // #13105: escopado — o erro de cada edição só conta no item DAQUELA edição
  // (e no texto sem origem, como a abertura); número/palavra curta só avisa.
  const { blocking: intentionalErrorLeaks, advisory: intentionalErrorAdvisory } = findScopedIntentionalErrorLeaks(
    segmentTextByEdition(
      [caption, fbCaption, threadsCaption, ...items.map((it) => it.title)].join("\n"),
      captionItems.map((it) => ({ edition: it.editionDate, texts: [it.title, it.summary] })),
    ),
    loadWindowIntentionalErrors(editionsRoot, existingCandidates.map((c) => c.date)),
  );
  if (intentionalErrorAdvisory.length > 0) {
    console.error(`[publish-weekly-social] AVISO: ${formatIntentionalErrorAdvisory(intentionalErrorAdvisory, `Carrossel semanal ${saturday} (${mode})`)}`);
  }
  if (intentionalErrorLeaks.length > 0) {
    const leakMsg = formatIntentionalErrorLeaks(intentionalErrorLeaks, `Carrossel semanal ${saturday} (${mode})`);
    if (!doSchedule && !imagesOnly) {
      console.error(`[publish-weekly-social] AVISO: ${leakMsg}`);
    } else {
      console.error(`ERRO ${mode}: ${leakMsg}`);
      return false;
    }
  }
  // Chave do carrossel (#5330) — "highlights" e "clicked" do MESMO sábado
  // nunca colidem em cache de card sem foto, persisted store, nem
  // skip-existing (destaqueKey abaixo).
  const carouselKey = `${saturday}-${mode}`;
  const destaqueKey = `weekly-${mode}`;

  if (!doSchedule && !imagesOnly) {
    console.log(`\n[publish-weekly-social] PREVIEW (--schedule ausente — nenhuma chamada de rede feita).`);
    console.log(`Agendamento planejado: ${scheduledAt}\n`);
    if (slotAdvice.length > 0) console.error(`${slotAdvice.join("\n")}\n`);
    console.log(`── instagram (${mode}) ──\n${caption}\n`);
    console.log(`── facebook (${mode}) ──\n${fbCaption}\n`);
    console.log(`── threads (${mode}) ──\n${threadsCaption}\n`);
    // #8052: LinkedIn reusa fbCaption (mesmo texto, sem formatter dedicado) —
    // ver nota no cabeçalho do arquivo.
    console.log(`── linkedin (${mode}) ──\n${linkedInCaption}\n`);
    // #11062: status de cada resumo no stdout também (o Artifact do Passo 2b
    // é montado daqui) — item sem resumo válido sai marcado.
    console.log(`── resumos (${mode}) ──`);
    items.forEach((it, i) => {
      const status = summaryResolution.ok.has(it.url) ? "ok" : "SEM RESUMO VÁLIDO (legenda usa o \"Por que isso importa\" cru)";
      console.log(`${i + 1}. ${it.title} — ${status}`);
    });
    for (const w of passWarnings) console.log(`aviso: ${w}`);
    console.log("");
    return true;
  }

  mkdirSync(resolve(dataRoot, "weekly", saturday), { recursive: true });
  const publishedPath = resolve(dataRoot, "weekly", saturday, "06-weekly-published.json");

  const tagAndAppend = (entry: PostEntry): void => appendSocialPosts(publishedPath, [entry]);

  // #5348/#8052: skip-existing agora é POR CANAL (4 canais desde a unidade
  // LinkedIn) — um já publicado (re-run parcial após uma falha anterior) não
  // deveria impedir os outros de tentar.
  let skipInstagram = false;
  let skipThreads = false;
  // #10458: Facebook percorre as páginas HABILITADAS de
  // publishing.social.facebook.pages (só env var, como antes — sem o
  // fallback legado data/.fb-credentials.json). Skip-existing é POR PÁGINA
  // (chave platform+page+destaque): a página já agendada é pulada, a outra
  // ainda tenta. `skipFacebook` = nenhuma página pendente.
  let fbPendingPages: ResolvedFacebookPage[] = enabledFacebookPages(
    resolveFacebookPages(loadFacebookPagesConfig(opts.facebookPagesConfig ?? platformConfig), process.env),
  );
  let skipLinkedIn = false;
  // #8385: --images-only nunca lê/escreve `06-weekly-published.json` (não
  // despacha, não tem status de canal pra pular) — skip-existing não se
  // aplica: mesmo já agendado, o editor ainda pode querer ver o carrossel.
  if ((skipExisting || retryChannels) && !imagesOnly) {
    // #13089: `--retry facebook` sem página habilitada sairia calado com exit 0.
    if (retryChannels) {
      const dispatchChannels = ["instagram", "threads", "linkedin", ...(fbPendingPages.length > 0 ? ["facebook"] : [])];
      const retryMissing = retryIdsOutsideDispatch(retryChannels, dispatchChannels);
      if (retryMissing.length > 0) {
        console.error(formatRetryOutsideDispatch(`semanal ${destaqueKey}`, retryMissing, dispatchChannels));
        return false;
      }
    }
    const published = readSocialPublished(publishedPath);
    // #12419: `cancelling` conta como existente. Até o bloco de cancelamento
    // (abaixo) zerar os skips, o canal fica pulado: uma falha no caminho
    // (horário inválido, título que estoura o card, imagem) não grava `failed`
    // por cima da entrada, o que apagaria a chave e o `fb_post_id` dela pelo
    // upsert e tiraria da próxima rodada a retomada do cancelamento.
    // #13074: `published` (sem url, o Worker não devolve o permalink) e
    // `send_unknown` (envio ambíguo ou ausente do feed, #13009) também contam:
    // redespachar o carrossel sem conferir o perfil o duplica.
    // #13076: `--retry {canal}` refaz só o canal pedido (failed/send_unknown).
    const plan = decideWeeklyChannelDispatch(published.posts, destaqueKey, fbPendingPages.map((pg) => pg.slug), { skipExisting, retryChannels });
    const skipFor = (channel: string, label: string, decision: ResumeRetryDecision): boolean => {
      if (decision.action === "dispatch") return false;
      if (decision.action === "skip-existing") {
        console.log(`SKIP ${label} — already ${decision.existing.status}`);
        if (decision.existing.status === "send_unknown") console.warn(weeklySendUnknownHint(channel, label, decision.existing));
      } else if (decision.action === "retry-refused") {
        console.error(`SKIP ${label}: --retry recusado — já está ${decision.existing.status}; refazer duplicaria. --retry só refaz failed/send_unknown.`);
      }
      return true;
    };
    skipInstagram = skipFor("instagram", `instagram/${destaqueKey}`, plan.instagram);
    const fbSkip = new Map(plan.facebook.map(({ slug, decision }) => [slug, decision]));
    fbPendingPages = fbPendingPages.filter((pg) => !skipFor("facebook", facebookPageLabel(pg.slug, destaqueKey), fbSkip.get(pg.slug) ?? { action: "dispatch" }));
    skipThreads = skipFor("threads", `threads/${destaqueKey}`, plan.threads);
    skipLinkedIn = skipFor("linkedin", `linkedin/${destaqueKey}`, plan.linkedin);
  }
  // #12375: --reschedule — o PLANO (puro, sem rede) sai aqui, antes da
  // resolução de imagem, pra abortar cedo quando não é seguro cancelar (post
  // já disparou, entrada sem id de cancelamento). Os DELETEs só acontecem
  // logo antes do dispatch (abaixo), depois de toda checagem que pode falhar:
  // até lá os canais já agendados seguem com skip=true, então uma falha no
  // caminho não grava `failed` por cima da entrada agendada (o upsert de
  // `appendSocialPosts` apagaria a chave dela).
  // #12417: entrada `cancelling` = um --reschedule anterior gravou a intenção
  // e parou no meio (lock ocupado, kill, OOM). Redespachar direto duplicaria
  // o post se o DELETE dela não chegou a acontecer: a rodada agendada retoma
  // o cancelamento (404 conta como cancelado) e só então reagenda. O
  // skip-existing acima a pula (#12419) até o bloco de cancelamento zerar os
  // skips depois dos DELETEs.
  // `--no-skip-existing` é a escolha explícita de redespachar tudo sem ler o
  // registro (mesma fronteira do skip-existing acima) e não entra aqui.
  // #13076: com `--retry` a retomada do cancelamento não roda (ela zera os
  // skips e redespacharia todos os canais): o canal `cancelling` é recusado
  // pelo --retry e a retomada sem --retry fica para a rodada seguinte.
  const resumeCancelling =
    doSchedule &&
    skipExisting &&
    !retryChannels &&
    !imagesOnly &&
    !flags.has("reschedule") &&
    !flags.has("manifest-only") &&
    !flags.has("summary-manifest") &&
    readSocialPublished(publishedPath).posts.some((p) => p.destaque === destaqueKey && p.status === "cancelling");
  if (resumeCancelling) {
    console.warn(
      `AVISO ${destaqueKey}: o registro tem entrada(s) "cancelling" — um --reschedule anterior parou no meio (#12417). ` +
        `Esta rodada retoma o cancelamento antes de reagendar.`,
    );
  }
  const reschedule = doSchedule && (flags.has("reschedule") || resumeCancelling);
  let rescheduleTargets: RescheduleTarget[] = [];
  if (reschedule) {
    const plan = planWeeklyReschedule(readSocialPublished(publishedPath).posts, destaqueKey, now);
    if (!plan.ok) {
      console.error(`ERRO ${destaqueKey}: --reschedule abortado antes de cancelar qualquer coisa — ${plan.reason}`);
      return false;
    }
    rescheduleTargets = plan.targets;
    console.log(
      rescheduleTargets.length > 0
        ? `[publish-weekly-social] --reschedule ${destaqueKey}: vai cancelar ${rescheduleTargets.map((t) => `${targetLabel(t)} (${t.scheduledAt})`).join(", ")} e reagendar para ${scheduledAt}.`
        : `[publish-weekly-social] --reschedule ${destaqueKey}: nada agendado neste modo — segue como agendamento normal para ${scheduledAt}.`,
    );
    // #12397: o X grava no mesmo registro, mas quem o agenda é
    // prep-weekly-twitter.ts — o --reschedule não toca na entrada dele.
    const outOfScopeWarning = outOfScopeRescheduleWarning(destaqueKey, plan.outOfScope);
    if (outOfScopeWarning) console.warn(outOfScopeWarning);
  }
  const skipFacebook = fbPendingPages.length === 0;
  // #10458: entrada de falha do Facebook = uma por página pendente.
  const failFacebook = (fields: { scheduled_at: string | null; reason: string }): void => {
    for (const pg of fbPendingPages) {
      tagAndAppend({ platform: "facebook", page: pg.slug, destaque: destaqueKey, url: null, status: "failed", ...fields });
    }
  };
  if ((skipExisting || retryChannels) && !imagesOnly && !reschedule && skipInstagram && skipFacebook && skipThreads && skipLinkedIn) return true;
  // #11062: trava dos resumos DEPOIS do skip-existing — re-run sem nada
  // pendente (ou só o Threads, cuja legenda não usa resumo) não é barrado.
  // #12375: no --reschedule todo canal volta a ser despachado.
  const captionChannelsPending = reschedule || !skipInstagram || !skipFacebook || !skipLinkedIn;
  if (doSchedule && !allowWhyFallback && summaryProblems.length > 0 && captionChannelsPending) {
    console.error(`ERRO ${mode}: agendamento abortado — resumo ausente ou inválido em ${summaryProblems.length} item(ns) (ver acima).`);
    return false;
  }

  // #4101 self-review finding 10: valida scheduled_at ANTES de qualquer
  // chamada de rede — agendar pro passado falharia mais adiante no
  // Worker/Graph API, ou pior, publicaria imediato. #5348: mesmo horário
  // pros 2 canais, então 1 validação basta — mas cada canal grava sua
  // PRÓPRIA entry de falha (se não foi pulado por skip-existing).
  try {
    validateScheduledTime(scheduledAt, now);
  } catch (e: any) {
    console.error(`ERRO: scheduled_at "${scheduledAt}" inválido para o post semanal: ${e.message}`);
    for (const line of slotAdvice) console.error(line);
    // #8385 fleet review P1: --images-only NUNCA toca em
    // 06-weekly-published.json (nem em sucesso, nem em falha) — só resolve
    // imagem, não despacha pra canal nenhum. Sem este guard, os 4
    // tagAndAppend abaixo gravariam status:"failed" pra Instagram/Facebook/
    // Threads/LinkedIn mesmo numa invocação que nunca tentou publicar em
    // nenhum deles.
    if (imagesOnly) return false;
    if (!skipInstagram) {
      tagAndAppend({
        platform: "instagram",
        destaque: destaqueKey,
        url: null,
        status: "failed",
        scheduled_at: scheduledAt,
        reason: `scheduled_time_invalid: ${e.message}`,
      });
    }
    failFacebook({ scheduled_at: scheduledAt, reason: `scheduled_time_invalid: ${e.message}` });
    if (!skipThreads) {
      tagAndAppend({
        platform: "threads",
        destaque: destaqueKey,
        url: null,
        status: "failed",
        scheduled_at: scheduledAt,
        reason: `scheduled_time_invalid: ${e.message}`,
      });
    }
    if (!skipLinkedIn) {
      tagAndAppend({
        platform: "linkedin",
        destaque: destaqueKey,
        url: null,
        status: "failed",
        scheduled_at: scheduledAt,
        reason: `scheduled_time_invalid: ${e.message}`,
      });
    }
    return false;
  }

  // #5330: capa/CTA (texto) calculado ANTES da resolução de imagem. O
  // tamanho de fonte único (abaixo) padroniza só os 5 títulos de NOTÍCIA
  // entre si — capa/CTA usam o tamanho FIXO próprio de
  // `WEEKLY_FLAT_CARD_LAYOUT` (84px, #8480 — antes era auto-size via
  // `fillingFontSize`), não precisa bater com o tamanho das notícias: são um
  // tipo de slide visualmente diferente de propósito, decisão do editor
  // 260815 2ª rodada).
  const flatTexts = buildFlatCardTexts(mode, contentWindow);
  // #7571/#8480: `--force-font-size <n>` sobrescreve o piso fixo
  // (`WEEKLY_CAROUSEL_NEWS_CARD_SIZE`, 62px) — ad-hoc pra padronizar
  // manualmente com o tamanho de outro modo/rodada, ou testar um valor
  // maior. Título que não couber no tamanho forçado é pego pelo mesmo guard
  // de overflow (`overlayTitleOverflows`, abaixo) que se aplica ao piso
  // automático — aborta, nunca renderiza cortado.
  // Mesmo guard de `--force-urls` acima (#5905 fleet review ALTO):
  // `parseArgs` põe uma flag sem valor (ou seguida de outra `--flag`) em
  // `flags`, não em `values` — sem isto, `--force-font-size` sozinho
  // silenciosamente caía no cálculo automático, sem erro nenhum (achado do
  // review do PR #7573, confirmado por 3 agentes independentes).
  if (flags.has("force-font-size")) {
    console.error(
      `ERRO: --force-font-size foi passado sem valor (ex: "--force-font-size 72"). Omita a flag pra não usá-la.`,
    );
    return false;
  }
  const forceFontSizeArg = values["force-font-size"];
  let carouselFontSize: number;
  if (forceFontSizeArg != null) {
    const parsed = Number(forceFontSizeArg);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
      console.error(`ERRO: --force-font-size inválido: '${forceFontSizeArg}' (esperado inteiro positivo, ex: 72).`);
      return false;
    }
    carouselFontSize = parsed;
    console.log(`[publish-weekly-social] --force-font-size ${carouselFontSize} — ignorando o piso fixo (WEEKLY_CAROUSEL_NEWS_CARD_SIZE).`);
  } else {
    carouselFontSize = WEEKLY_CAROUSEL_NEWS_CARD_SIZE;
  }

  // #8480 (260919): cards internos SEMPRE no mesmo tamanho — sem overflow
  // detectável, um título que não coubesse sairia cortado em silêncio
  // (mesma classe de falha que o carrossel diário já corrige, #6078).
  // Título de D1/D2/D3 já passou pelo check do card diário (3 linhas a 62px,
  // #11254 — não há mais teto fixo de 52 chars), mas o wrap SEMANAL é mais
  // estreito, então este guard vale também para ele; RADAR/USE MELHOR é o
  // caso mais comum de transbordar; `--force-font-size` maior que o piso também passa
  // por este guard. `WEEKLY_OVERLAY_WRAP` (#8485) precisa ser o MESMO wrap
  // que `weekly-carousel-news-card.ts`/`weekly-instagram-ondemand-card.ts`
  // passam pro render real — usar o wrap DIÁRIO aqui (default de
  // `overlayTitleOverflows`) sub/superestimaria o overflow e divergiria do
  // que sai na tela.
  const overflowingTitles = items.filter((i) => overlayTitleOverflows(i.title, carouselFontSize, undefined, WEEKLY_OVERLAY_WRAP)).map((i) => i.title);
  if (overflowingTitles.length > 0) {
    const reason = `overlay_title_overflow_${carouselFontSize}px:${overflowingTitles.length}`;
    console.error(
      `ERRO ${destaqueKey}: ${overflowingTitles.length} título(s) não cabem no card de notícia em ${carouselFontSize}px:\n` +
        overflowingTitles.map((t) => `  · "${t}"`).join("\n") +
        `\n\nFix: REESCREVER/encurtar o(s) título(s) acima e rodar de novo. O tamanho da fonte é fixo de propósito ` +
        `(#8480) — encolher só este card traria de volta a variação de métrica entre os cards do mesmo carrossel. ` +
        `Carrossel de ${items.length} itens cancelado inteiro (Instagram + Facebook + Threads + LinkedIn), não publica parcial.`,
    );
    if (imagesOnly) return false;
    if (!skipInstagram) tagAndAppend({ platform: "instagram", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason });
    failFacebook({ scheduled_at: null, reason });
    if (!skipThreads) tagAndAppend({ platform: "threads", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason });
    if (!skipLinkedIn) tagAndAppend({ platform: "linkedin", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason });
    // #12397 item 4: no --reschedule nada foi cancelado nem reagendado —
    // exit 0 faria quem orquestra pelo exit code achar que reagendou.
    return !reschedule;
  }

  // Carrossel: 1 imagem por item selecionado (#4146/#4483) — ver
  // resolveWeeklyImageUrls acima; falha o post inteiro se qualquer item não
  // resolver imagem (não publica carrossel parcial). #4513: itens de
  // RADAR/USE MELHOR sem card pré-gerado passam pela geração sob demanda
  // (assíncrona) dentro de resolveWeeklyImageUrls. #5330: `fontSize` +
  // `dataRoot` + `carouselKey` acionam a RECOMPOSIÇÃO do título de D1/D2/D3
  // com o tamanho único do carrossel (nunca sobrescreve o card diário
  // publicado — ver `weekly-carousel-news-card.ts`). #5348: computado ANTES
  // do check de credenciais de qualquer canal — Facebook e Instagram usam o
  // MESMO `carouselImageUrls`, resolvido 1x só.
  const resolvedImages = await resolveWeeklyImageUrls(items, editionsRoot, {
    sectionCardGenerator: opts.sectionCardGenerator,
    newsCardGenerator: opts.newsCardGenerator,
    fontSize: carouselFontSize,
    dataRoot,
    carouselKey,
  });
  if (!resolvedImages.ok) {
    // #4511 fleet review MÉDIO: distingue JSON corrompido (re-rodar
    // upload-images-public.ts NÃO resolve — investigar race de escrita
    // concorrente/corrupção de disco) de chave genuinamente ausente
    // (re-rodar upload-images-public.ts resolve). #4513: distingue também
    // falha de GERAÇÃO SOB DEMANDA (RADAR/USE MELHOR) das duas anteriores
    // (exclusivas de destaque D1/D2/D3 pré-gerado).
    const reason = resolvedImages.onDemandError
      ? `on_demand_card_generation_failed:${resolvedImages.missingEditionDate}:${resolvedImages.onDemandError}`
      : resolvedImages.corruptError
        ? `public_image_json_corrupt:${resolvedImages.missingEditionDate}:${resolvedImages.corruptError}`
        : `public_image_url_missing:${resolvedImages.missingEditionDate}:d${resolvedImages.missingDestaqueNumber}`;
    console.error(
      resolvedImages.onDemandError
        ? `ERRO ${destaqueKey}: geração SOB DEMANDA do card 4:5 (item RADAR/USE MELHOR da edição ${resolvedImages.missingEditionDate}) falhou: ` +
            `${resolvedImages.onDemandError} — carrossel de ${items.length} itens cancelado inteiro (Instagram + Facebook + Threads + LinkedIn), não publica parcial.`
        : resolvedImages.corruptError
          ? `ERRO ${destaqueKey}: 06-public-images.json da edição ${resolvedImages.missingEditionDate} ESTÁ CORROMPIDO ` +
              `(${resolveEditionDir(editionsRoot, resolvedImages.missingEditionDate)}): ${resolvedImages.corruptError} — re-rodar upload-images-public.ts ` +
              `NÃO resolve isso; investigue escrita concorrente/corrupção de disco antes. Carrossel de ${items.length} itens cancelado inteiro (Instagram + Facebook + Threads + LinkedIn), não publica parcial.`
          : `ERRO ${destaqueKey}: 06-public-images.json ausente/sem d${resolvedImages.missingDestaqueNumber} pra edição ${resolvedImages.missingEditionDate} ` +
              `(${resolveEditionDir(editionsRoot, resolvedImages.missingEditionDate)}) — carrossel de ${items.length} itens cancelado inteiro (Instagram + Facebook + Threads + LinkedIn), não publica parcial.`,
    );
    // #8385 fleet review P1: mesmo guard do bloco de scheduled_at acima —
    // --images-only nunca escreve em 06-weekly-published.json, e uma falha
    // de resolução de imagem é uma falha REAL (retorna false, não true) pro
    // caller ter sinal mecânico via exit code.
    if (imagesOnly) return false;
    if (!skipInstagram) tagAndAppend({ platform: "instagram", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason });
    failFacebook({ scheduled_at: null, reason });
    if (!skipThreads) tagAndAppend({ platform: "threads", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason });
    if (!skipLinkedIn) tagAndAppend({ platform: "linkedin", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason });
    return !reschedule; // #12397 item 4
  }
  // #15052 item 4: card sem a seta no meio do carrossel não fica só no
  // console — vai ao run-log como warn, onde o relatório da rodada o lê.
  if (resolvedImages.swipeFallbacks?.length) {
    logEvent({
      edition: null,
      stage: null,
      agent: "publish-weekly-social",
      level: "warn",
      message: `carrossel ${destaqueKey}: ${resolvedImages.swipeFallbacks.length} card(s) sob demanda sem o indicador de deslize (#15052)`,
      details: { carousel: destaqueKey, items: resolvedImages.swipeFallbacks },
    });
  }

  // #5330: capa (sem foto, kicker+título de apresentação) e CTA final (sem
  // foto, convite pra assinar) — envolvem os itens de notícia no carrossel.
  // Sem cache hit em `data/weekly/{saturday}-{mode}/_internal/06-flat-cards.json`,
  // renderiza + faz upload agora (nunca custa API paga — é composição local,
  // só o upload pro KV é rede). #5330 fleet review (test-coverage): falha
  // aqui (fonte de marca ausente, platform.config.json sem kv_namespace_id,
  // erro de rede no upload, OU — #8480 — texto que não coubesse em
  // `WEEKLY_FLAT_CARD_LAYOUT` fixo, 84px) precisa do MESMO bookkeeping de
  // falha que `resolveWeeklyImageUrls` acima — sem isso, a exceção
  // propagava sem gravar status:"failed", e um re-run bem-intencionado não
  // tinha como saber que a tentativa anterior não chegou a publicar nada.
  // #5348: cache compartilhado (`carouselKey`) — o mesmo capa/CTA serve os
  // 2 canais.
  let coverUrl: string;
  let ctaUrl: string;
  try {
    coverUrl = await resolveOrGenerateFlatCardUrl(dataRoot, carouselKey, "cover", flatTexts.cover, opts.flatCardGenerator, WEEKLY_FLAT_CARD_LAYOUT);
    ctaUrl = await resolveOrGenerateFlatCardUrl(dataRoot, carouselKey, "cta", flatTexts.cta, opts.flatCardGenerator, DAILY_CAROUSEL_LAYOUT);
  } catch (e: any) {
    console.error(
      `ERRO ${destaqueKey}: geração do card sem foto (capa/CTA) falhou: ${e.message} — ` +
        `carrossel de ${items.length} itens cancelado inteiro (Instagram + Facebook + Threads + LinkedIn), não publica parcial.`,
    );
    const reason = `flat_card_generation_failed:${e.message}`;
    // #8385 fleet review P1: mesmo guard dos 2 blocos acima.
    if (imagesOnly) return false;
    if (!skipInstagram) tagAndAppend({ platform: "instagram", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason });
    failFacebook({ scheduled_at: null, reason });
    if (!skipThreads) tagAndAppend({ platform: "threads", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason });
    if (!skipLinkedIn) tagAndAppend({ platform: "linkedin", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason });
    return !reschedule; // #12397 item 4
  }
  const carouselImageUrls = [coverUrl, ...resolvedImages.urls, ctaUrl];

  // #14859: variante do carrossel para o TikTok (`prep-weekly-tiktok.ts`): os
  // mesmos slides com o CTA "Assine em diar.ia.br" no lugar do "link no
  // perfil" (a bio do TikTok não tem link, #13709) e a legenda do Instagram
  // com "link da bio" trocado. Fail-soft: falha aqui só tira o TikTok, nunca
  // derruba Instagram/Facebook/Threads/LinkedIn. Vai para o manifesto
  // `06-carousel-urls.json` abaixo, de onde o prep lê.
  const tiktokVariant = await buildWeeklyTikTokVariant({
    enabled: tiktokCarouselEnabled(platformConfig),
    generateCta: () =>
      resolveOrGenerateFlatCardUrl(dataRoot, carouselKey, "cta_tiktok", buildTikTokCarouselCtaText(), opts.flatCardGenerator, DAILY_CAROUSEL_LAYOUT),
    coverUrl,
    itemUrls: resolvedImages.urls,
    instagramCaption: caption,
    coverTitle: flatTexts.cover.title,
    scheduledAt,
  });
  if ("error" in tiktokVariant) console.error(`AVISO ${destaqueKey}: variante do TikTok indisponível (${tiktokVariant.error}) — só o TikTok fica de fora (#14859).`);

  // #8055: registra a ORDEM REAL do carrossel. Sem isto, quem for reusar
  // estes slides depois (ex: `gen-weekly-carousel-pdf.ts`, que encaderna o
  // carrossel num PDF) só tem os caches `06-flat-cards.json`/
  // `06-news-cards.json` pra reconstruir a sequência — e a chave do cache de
  // notícia (`{data}-{destaque}-{fontSize}`) descarta justamente a ordem: ela
  // permite recuperar ordem CRONOLÓGICA, que é a do modo `highlights`, mas
  // NÃO a do modo `clicked` (ranqueado por clique) nem a de `--force-urls`
  // (ordem explícita do editor). Reconstruir por ordenação de chave daria,
  // nesses dois casos, um documento com a sequência trocada — estruturalmente
  // perfeito e narrativamente errado, o tipo de falha que ninguém pega
  // revisando o arquivo. Achado pelo review do PR #8305.
  //
  // Fail-soft de propósito: isto é um registro auxiliar, não um passo da
  // publicação. Disco cheio ou permissão não pode derrubar um carrossel que
  // já foi renderizado — quem consome o manifesto falha alto por conta
  // própria quando ele não existe.
  try {
    const orderPath = resolve(dataRoot, "weekly", carouselKey, "_internal", "06-carousel-urls.json");
    mkdirSync(dirname(orderPath), { recursive: true });
    writeFileSync(
      orderPath,
      JSON.stringify({ carouselKey, mode, generated_at: new Date().toISOString(), urls: carouselImageUrls, tiktok: tiktokVariant }, null, 2),
      "utf8",
    );
  } catch (e) {
    console.error(`AVISO: não consegui gravar 06-carousel-urls.json (${(e as Error).message}) — publicação segue normal.`);
  }

  // #8385: imagens resolvidas — para aqui, sem despachar pra nenhum canal e
  // sem tocar em `06-weekly-published.json`. 1 objeto JSON puro no stdout
  // (mesmo contrato de `--manifest-only`, pra caller fazer JSON.parse
  // direto): ordem = capa, item 1..N na ordem de publicação, CTA.
  if (imagesOnly) {
    emitJson(
      JSON.stringify(
        {
          saturday,
          mode,
          carouselKey,
          scheduledAt,
          cover: coverUrl,
          cta: ctaUrl,
          items: items.map((item, i) => ({
            index: i + 1,
            title: item.title,
            url: item.url,
            editionDate: item.editionDate,
            imageUrl: resolvedImages.urls[i],
          })),
          carouselImageUrls,
        },
        null,
        2,
      ),
    );
    return true;
  }

  // ── #12375: --reschedule — cancela, limpa o registro e a rotação, e só então
  // deixa o dispatch abaixo reagendar todos os canais. ──
  if (reschedule) {
    const redispatchFbPages = enabledFacebookPages(
      resolveFacebookPages(loadFacebookPagesConfig(opts.facebookPagesConfig ?? platformConfig), process.env),
    );
    const frozenNow = opts.now;
    const ok = await cancelForReschedule({
      targets: rescheduleTargets,
      destaqueKey,
      publishedPath,
      rotationLogPath: resolve(ROOT, process.env.DIARIA_SOCIAL_ROTATION_LOG ?? resolve(dataRoot, "social-schedule-rotation.jsonl")),
      publishIsoDate: publishIsoDateOf(saturday, dayOffset),
      platformConfig,
      facebookPagesConfig: opts.facebookPagesConfig,
      // #12397: a margem é reavaliada com este relógio logo antes de cada DELETE.
      clock: opts.clock ?? (frozenNow ? () => frozenNow : () => new Date()),
      redispatchFacebookPages: redispatchFbPages.map((pg) => pg.slug),
      // #12417: mesma regra do alarme do LinkedIn (#8290) — sob o test runner
      // sem `opts.notify`, nunca abre issue de verdade.
      notify: opts.notify ?? (isNodeTestContext() ? null : notifyEditor),
    });
    if (!ok) return false;
    skipInstagram = false;
    skipThreads = false;
    skipLinkedIn = false;
    fbPendingPages = redispatchFbPages;
  }

  // ── Instagram (#4146/#4483/#5330) ──
  //
  // #4511 fleet review CRÍTICO (silent-failure-hunter): o bookkeeping de
  // SUCESSO (`tagAndAppend` com status:"scheduled") vive num try/catch
  // SEPARADO do publish em si. `postToWorkerQueue` falhando é uma falha REAL
  // de publish (nada foi agendado) — `status:"failed"` é correto. Mas
  // `tagAndAppend`/`appendSocialPosts` pode lançar por conta própria (lock,
  // disco cheio, JSON corrompido) DEPOIS do post já ter sido agendado com
  // sucesso no Worker — nesse caso rotular como "failed" seria FALSO (o post
  // real não falhou) e escondería do editor que o Instagram já tem o
  // carrossel na fila. Pior: sem a entrada `status:"scheduled"` em disco, o
  // guard `skipExisting` (acima) não detecta o sucesso anterior, e um re-run
  // bem-intencionado agenda um SEGUNDO carrossel duplicado na conta real.
  if (!skipInstagram) {
    const workerUrl =
      resolveSocialWorkerUrl(platformConfig, { preferSlot: "instagram" });
    const workerToken = resolveSocialWorkerToken();
    if (!workerUrl || !workerToken) {
      console.error(`ERRO instagram/${destaqueKey}: Worker não configurado (DIARIA_LINKEDIN_CRON_URL/DIARIA_LINKEDIN_CRON_TOKEN).`);
      tagAndAppend({ platform: "instagram", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason: "worker_not_configured" });
    } else {
      let response: DailyWorkerEnqueueResult | null = null;
      try {
        // #14242: chave idempotente — o retry e o re-run caem na mesma entry.
        response = await enqueueWeeklyWorkerCarousel(workerUrl, workerToken, {
          channel: "instagram",
          carouselKey,
          text: caption,
          carouselImageUrls,
          scheduledAt,
          destaque: destaqueKey,
        });
      } catch (e: any) {
        // #14251: 409 `send_unknown` do Worker é estado desconhecido, nunca `failed`.
        const entry = weeklyWorkerEnqueueFailureEntry("instagram", destaqueKey, e);
        console.error(`${entry.status === "send_unknown" ? "SEND_UNKNOWN" : "FAILED"} instagram/${destaqueKey}: ${entry.reason}`);
        tagAndAppend(entry);
      }
      if (response && isRetryOverFiredKey(response, retryChannels?.has("instagram") ?? false)) {
        // #14300 — `--retry instagram` sobre chave já disparada: nada novo na fila.
        const entry = weeklyWorkerRetryAlreadyFiredEntry("instagram", destaqueKey, carouselKey, response.key);
        console.error(`SEND_UNKNOWN instagram/${destaqueKey}: ${entry.reason}`);
        tagAndAppend(entry);
      } else if (response) {
        console.log(`OK instagram/${destaqueKey} — scheduled at ${scheduledAt} (worker_queue_key=${response.key})`);
        try {
          tagAndAppend({
            platform: "instagram",
            destaque: destaqueKey,
            url: null,
            status: "scheduled",
            scheduled_at: scheduledAt,
            worker_queue_key: response.key,
          });
        } catch (e: any) {
          // NUNCA mascarar como falha de publish — o post JÁ está agendado
          // no Worker. Propaga como erro FATAL (não mascarado) pra garantir
          // que o operador veja isso e não simplesmente re-rode o script —
          // mesmo em `--mode both`, isso interrompe o dispatch do Facebook
          // (ainda não tentado nesta rodada) e do 2º modo (highlights/clicked):
          // estado bom demais raro pra valer a pena mascarar (#4511 CRÍTICO).
          console.error(
            `\nSCHEDULED mas falhou ao persistir localmente (worker_queue_key=${response.key}): ${e.message} — ` +
              `NÃO re-rode, isso duplicaria o post.`,
          );
          throw e;
        }
      }
    }
  }

  // ── Facebook (#5348) ──
  //
  // Diferente do Instagram, a Graph API do Facebook agenda nativamente
  // (`scheduled_publish_time`) — não precisa do Worker queue nem de cron
  // externo pra disparar no horário certo; o publish acontece 1x, agora,
  // direto na Graph API (mesmo padrão de `publish-facebook.ts` no publisher
  // diário). Mesmo racional de bookkeeping do Instagram acima: sucesso e
  // gravação local são passos separados por design, mas aqui não há
  // `SCHEDULED-mas-falhou-ao-persistir` fatal separado — `tagAndAppend`
  // roda sempre dentro do MESMO try/catch (consistente com o padrão do
  // publisher diário, `publishPhoto`/`main()` em publish-facebook.ts).
  //
  // #10458: uma publicação por página pendente (habilitada e ainda não
  // agendada). Página sem credencial falha SÓ ela (`facebook_not_configured`);
  // a tag `utm_content` da página entra nos links do projeto (a `diaria` vem
  // com `utm_content: null` no config — caption idêntica à de antes).
  const fbApiVersion = process.env.FACEBOOK_API_VERSION || META_GRAPH_VERSION;
  for (const pg of fbPendingPages) {
    const label = facebookPageLabel(pg.slug, destaqueKey);
    if (pg.missing.length > 0) {
      console.error(`ERRO ${label}: Facebook não configurado (${pg.missing.join("/")}).`);
      tagAndAppend({ platform: "facebook", page: pg.slug, destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason: "facebook_not_configured" });
      continue;
    }
    try {
      // #14170: 5xx/timeout não repete o POST cego (ver dispatchWeeklyFacebookPage).
      tagAndAppend(
        await dispatchWeeklyFacebookPage({
          page: pg,
          apiVersion: fbApiVersion,
          caption: applyFacebookPageUtm(fbCaption, pg),
          imageUrls: carouselImageUrls,
          scheduledAt,
          destaque: destaqueKey,
        }),
      );
    } catch (e: any) {
      console.error(`FAILED ${label}: ${e.message}`);
      tagAndAppend({ platform: "facebook", page: pg.slug, destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason: e.message });
    }
  }

  // ── Threads (#5348, unidade dedicada de carrossel de imagem) ──
  //
  // Mesmo caminho do Instagram — Worker queue (`channel: "threads"`), que já
  // suporta `image_urls` (validado de forma genérica pelo enqueue, ver
  // index.ts::handleEnqueue) e agora dispatcha o carrossel de imagem com
  // polling obrigatório de status (`fireThreadsCarousel` em
  // `workers/linkedin-cron/src/dispatch.ts`) — a publicação real (e o poll)
  // acontece no MOMENTO do disparo agendado, não aqui no enqueue. Mesmo
  // racional de bookkeeping do Instagram: sucesso vs falha de persistência
  // local são passos separados, e uma falha de `appendSocialPosts` DEPOIS de
  // um enqueue bem-sucedido é FATAL (propaga) — nunca mascarada como
  // "failed" (o post já está na fila do Worker).
  if (!skipThreads) {
    const workerUrl =
      resolveSocialWorkerUrl(platformConfig, { preferSlot: "instagram" });
    const workerToken = resolveSocialWorkerToken();
    if (!workerUrl || !workerToken) {
      console.error(`ERRO threads/${destaqueKey}: Worker não configurado (DIARIA_LINKEDIN_CRON_URL/DIARIA_LINKEDIN_CRON_TOKEN).`);
      tagAndAppend({ platform: "threads", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason: "worker_not_configured" });
    } else {
      let response: DailyWorkerEnqueueResult | null = null;
      try {
        // #14242: chave idempotente — o retry e o re-run caem na mesma entry.
        response = await enqueueWeeklyWorkerCarousel(workerUrl, workerToken, {
          channel: "threads",
          carouselKey,
          text: threadsCaption,
          carouselImageUrls,
          scheduledAt,
          destaque: destaqueKey,
        });
      } catch (e: any) {
        // #14251: 409 `send_unknown` do Worker é estado desconhecido, nunca `failed`.
        const entry = weeklyWorkerEnqueueFailureEntry("threads", destaqueKey, e);
        console.error(`${entry.status === "send_unknown" ? "SEND_UNKNOWN" : "FAILED"} threads/${destaqueKey}: ${entry.reason}`);
        tagAndAppend(entry);
      }
      if (response && isRetryOverFiredKey(response, retryChannels?.has("threads") ?? false)) {
        // #14300 — `--retry threads` sobre chave já disparada: nada novo na fila.
        const entry = weeklyWorkerRetryAlreadyFiredEntry("threads", destaqueKey, carouselKey, response.key);
        console.error(`SEND_UNKNOWN threads/${destaqueKey}: ${entry.reason}`);
        tagAndAppend(entry);
      } else if (response) {
        console.log(`OK threads/${destaqueKey} — scheduled at ${scheduledAt} (worker_queue_key=${response.key})`);
        try {
          tagAndAppend({
            platform: "threads",
            destaque: destaqueKey,
            url: null,
            status: "scheduled",
            scheduled_at: scheduledAt,
            worker_queue_key: response.key,
          });
        } catch (e: any) {
          console.error(
            `\nSCHEDULED mas falhou ao persistir localmente (worker_queue_key=${response.key}): ${e.message} — ` +
              `NÃO re-rode, isso duplicaria o post.`,
          );
          throw e;
        }
      }
    }
  }

  // ── LinkedIn (#8052, wiring real — mecanismo `fireLinkedInCarousel` já
  // existia desde o #8083) ──
  //
  // Mesmo caminho de Instagram/Threads — Worker queue (`channel: "linkedin"`),
  // que publica via API DIRETA do LinkedIn (Images API + Posts API) quando
  // `image_urls.length > 1` (`fireLinkedInCarousel` em
  // `workers/linkedin-cron/src/dispatch.ts`). **Decisão do editor: reusa
  // `fbCaption` (MESMO texto do Facebook) — nunca um formatter próprio.**
  // #14846: só o UTM do link de arquivo muda (`linkedInCaption`).
  // Ver nota no cabeçalho do arquivo sobre a divergência aceita da convenção
  // de "sem URL no corpo" que o publisher DIÁRIO do LinkedIn segue. Mesmo
  // racional de bookkeeping do Instagram/Threads: sucesso vs falha de
  // persistência local são passos separados, e uma falha de
  // `appendSocialPosts` DEPOIS de um enqueue bem-sucedido é FATAL (propaga)
  // — nunca mascarada como "failed" (o post já está na fila do Worker).
  if (!skipLinkedIn) {
    const workerUrl =
      resolveSocialWorkerUrl(platformConfig, { preferSlot: "instagram" });
    const workerToken = resolveSocialWorkerToken();
    if (!workerUrl || !workerToken) {
      console.error(`ERRO linkedin/${destaqueKey}: Worker não configurado (DIARIA_LINKEDIN_CRON_URL/DIARIA_LINKEDIN_CRON_TOKEN).`);
      tagAndAppend({ platform: "linkedin", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason: "worker_not_configured" });
    } else {
      let response: WeeklyLinkedInEnqueueResult | null = null;
      try {
        // #8055: documento PDF (substitui o carrossel no LinkedIn); fallback
        // pro carrossel e, sem credencial da API direta, pra capa única
        // (helper `enqueueWeeklyLinkedIn`, #10103).
        const range = weekRangeLabel(contentWindow);
        response = await enqueueWeeklyLinkedIn(workerUrl, workerToken, {
          text: linkedInCaption,
          carouselImageUrls,
          scheduledAt,
          destaque: destaqueKey,
          idempotencyKey: linkedInWeeklyIdempotencyKey(carouselKey),
          prepareDocument: () =>
            prepareWeeklyLinkedInDocument({
              dataRoot,
              carouselKey,
              carouselImageUrls,
              title: range ? `${flatTexts.cover.title} (${range})` : flatTexts.cover.title,
              buildPdf: opts.weeklyPdfBuilder,
              upload: opts.weeklyPdfUploader,
            }),
        });
      } catch (e: any) {
        // #8303 — o Worker (workers/linkedin-cron/src/index.ts::handleEnqueue)
        // rejeita o enqueue ANTES de aceitar, quando channel=linkedin carrega
        // carrossel (image_urls) e LINKEDIN_ACCESS_TOKEN/LINKEDIN_AUTHOR_URN
        // não estão configurados nele — quem tem a credencial é o Worker,
        // não este processo, então a fonte de verdade sobre "está
        // configurado?" é a resposta do Worker, não uma leitura local de
        // process.env (que não veria a config do Worker de qualquer forma).
        // ANTES desta mudança, o Worker aceitava o POST sem validar, este
        // script gravava status:"scheduled", e só no disparo (minutos/horas
        // depois) é que caía no DLQ em silêncio — o store local afirmava um
        // envio que nunca sairia. `WorkerQueueError.code` distingue essa
        // rejeição específica (não-retriable, config ausente) de qualquer
        // outra falha real (rede, timeout, 5xx) — só a primeira vira
        // "skipped"; o resto continua "failed" como antes.
        // Defensivo: o fallback de capa única (`enqueueWeeklyLinkedIn`) já trata essa rejeição do
        // carrossel; este ramo só alcança o código se o próprio fallback for
        // recusado igual (Worker mudou de regra).
        if (e instanceof WorkerQueueError && e.code === "linkedin_creds_missing") {
          console.log(
            `SKIP linkedin/${destaqueKey} — credencial da API direta do LinkedIn ausente no Worker ` +
              `(LINKEDIN_ACCESS_TOKEN/LINKEDIN_AUTHOR_URN, #8052/#8303). Nada foi enfileirado; ` +
              `demais canais seguem normalmente.`,
          );
          tagAndAppend({
            platform: "linkedin",
            destaque: destaqueKey,
            url: null,
            status: "skipped",
            scheduled_at: null,
            reason: "linkedin_creds_missing",
          });
        } else {
          console.error(`FAILED linkedin/${destaqueKey}: ${e.message}`);
          tagAndAppend({ platform: "linkedin", destaque: destaqueKey, url: null, status: "failed", scheduled_at: null, reason: e.message });
        }
      }
      if (documentTally) {
        if (response?.format === "document") documentTally.document++;
        else documentTally.other++;
      }
      if (response) {
        console.log(
          `OK linkedin/${destaqueKey} — ${response.format} scheduled at ${scheduledAt} (worker_queue_key=${response.key})`,
        );
        try {
          tagAndAppend({
            platform: "linkedin",
            destaque: destaqueKey,
            url: null,
            status: "scheduled",
            scheduled_at: scheduledAt,
            worker_queue_key: response.key,
            // #10103 — marca o downgrade (capa única via Make em vez do
            // carrossel) pra auditoria e pro reenvio do carrossel quando a
            // API direta for aprovada (#8055). Ausente = carrossel normal.
            ...(response.degraded ? { degraded: response.degraded } : {}),
            // #8055 — formato enfileirado + motivo do fallback, quando o PDF não foi usado.
            format: response.format,
            ...(response.document_url ? { document_url: response.document_url } : {}),
            ...(response.document_fallback_reason ? { document_fallback_reason: response.document_fallback_reason } : {}),
          });
        } catch (e: any) {
          console.error(
            `\nSCHEDULED mas falhou ao persistir localmente (worker_queue_key=${response.key}): ${e.message} — ` +
              `NÃO re-rode, isso duplicaria o post.`,
          );
          throw e;
        }
        // #12394 item 2: o fallback no ENQUEUE (`pdf_failed:*`/`document_rejected:*`)
        // tinha só o WARN no console. Alarme `acao` com fingerprint pelo código
        // do motivo: o mesmo motivo recorrente reusa a mesma issue. Fail-soft —
        // o carrossel já está na fila e o registro gravado.
        // Sob o test runner sem `opts.notify` injetado, nem tenta: os testes
        // que sobem `main()` sem `weeklyPdfBuilder` caem em `pdf_failed` (rede
        // desligada) e não podem abrir issue nem gravar run-log (#8290).
        const notify = opts.notify ?? (isNodeTestContext() ? null : notifyEditor);
        if (response.document_fallback_reason && notify) {
          const reason = response.document_fallback_reason;
          const fingerprint = linkedInDocumentFallbackFingerprint(reason);
          try {
            await notify(
              {
                check: LINKEDIN_DOCUMENT_FALLBACK_CHECK,
                fingerprint,
                severity: "acao",
                subject: `LinkedIn semanal saiu sem o documento PDF (${fingerprint.slice(LINKEDIN_DOCUMENT_FALLBACK_CHECK.length + 1)})`,
                body:
                  `O post semanal ${destaqueKey} (agendado para ${scheduledAt}, worker_queue_key=${response.key}) foi enfileirado ` +
                  `como ${response.format}, sem o documento PDF (#8055).\n\nMotivo: \`${reason}\`\n\n` +
                  `O post não se perdeu. Confira o motivo antes do próximo retro semanal; o registro fica em ` +
                  `\`06-weekly-published.json\` (\`document_fallback_reason\`).`,
              },
              { cwd: ROOT },
            );
          } catch (e) {
            console.error(`AVISO linkedin/${destaqueKey}: alarme do fallback do documento falhou (${(e as Error).message}) — o post segue agendado.`);
          }
        }
      }
    }
  }

  console.log(`\n[publish-weekly-social] out_path: ${publishedPath}`);
  return true;
}

/**
 * #14859: variante do carrossel semanal para o TikTok, gravada em
 * `06-carousel-urls.json` → `tiktok` e lida por `prep-weekly-tiktok.ts`.
 * Mesmos slides do Instagram com o CTA próprio do TikTok no fim, legenda do
 * Instagram adaptada (`buildTikTokWeeklyCaption`) e o título da capa como
 * `metadata.tiktok.title`. Nunca lança: falha vira `{ error }`.
 */
export type WeeklyTikTokVariant =
  | { urls: string[]; caption: string; title: string; scheduled_at: string }
  | { error: string };

export async function buildWeeklyTikTokVariant(o: {
  enabled: boolean;
  generateCta: () => Promise<string>;
  coverUrl: string;
  itemUrls: readonly string[];
  instagramCaption: string;
  coverTitle: string;
  scheduledAt: string;
}): Promise<WeeklyTikTokVariant> {
  if (!o.enabled) return { error: "publishing.social.tiktok.enabled=false" };
  try {
    const ctaUrl = await o.generateCta();
    return {
      urls: [o.coverUrl, ...o.itemUrls, ctaUrl],
      caption: buildTikTokWeeklyCaption(o.instagramCaption),
      title: buildTikTokTitle(o.coverTitle),
      scheduled_at: o.scheduledAt,
    };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** Pure (#12375): data de publicação do modo (AAAA-MM-DD) = `saturday` + `dayOffset`. */
export function publishIsoDateOf(saturday: string, dayOffset: number): string {
  const { year, month, day } = parseEditionDate(saturday);
  return new Date(Date.UTC(year, month - 1, day + dayOffset)).toISOString().slice(0, 10);
}

/**
 * #12375: passo de cancelamento do `--reschedule`. Confere as credenciais de
 * TODOS os alvos antes do 1º DELETE, cancela em sequência
 * (`executeWeeklyReschedule`) e, só com tudo cancelado, tira do registro as
 * entradas do modo e do JSONL de rotação a linha do dia. `false` = abortou
 * (mensagem já impressa) e o dispatch não pode seguir.
 */
async function cancelForReschedule(args: {
  targets: RescheduleTarget[];
  destaqueKey: string;
  publishedPath: string;
  rotationLogPath: string;
  publishIsoDate: string;
  platformConfig: any;
  facebookPagesConfig?: unknown;
  clock: () => Date;
  redispatchFacebookPages: readonly string[];
  /** #12417 — alarme `acao` se o registro não regravar depois dos DELETEs; `null` = sem alarme. */
  notify: typeof notifyEditor | null;
}): Promise<boolean> {
  const { targets, destaqueKey, publishedPath } = args;
  const workerUrl =
    resolveSocialWorkerUrl(args.platformConfig, { preferSlot: "instagram" });
  const workerToken = resolveSocialWorkerToken();
  const pages = resolveFacebookPages(loadFacebookPagesConfig(args.facebookPagesConfig ?? args.platformConfig), process.env);
  const missing: string[] = [];
  if (targets.some((t) => t.kind === "worker_queue") && (!workerUrl || !workerToken)) {
    missing.push("Worker (DIARIA_LINKEDIN_CRON_URL/DIARIA_LINKEDIN_CRON_TOKEN)");
  }
  for (const t of targets) {
    if (t.kind !== "facebook") continue;
    const pg = pages.find((p) => p.slug === t.page);
    if (!pg || pg.missing.length > 0 || !pg.token) missing.push(`token da página ${t.page} do Facebook`);
  }
  if (missing.length > 0) {
    console.error(`ERRO ${destaqueKey}: --reschedule abortado antes de cancelar qualquer coisa — falta ${missing.join(", ")}.`);
    return false;
  }

  const fbApiVersion = process.env.FACEBOOK_API_VERSION || META_GRAPH_VERSION;
  // #12417: intenção `cancelling` antes do 1º DELETE e regravações protegidas
  // (lock ocupado depois dos DELETEs não perde mais o post em silêncio).
  // #12397: na limpeza só sai o que o redespacho vai regravar —
  // `published`/`send_unknown` (barrados no plano) e o X nunca são apagados.
  const notify = args.notify;
  const ok = await cancelAndRecordReschedule(targets, destaqueKey, args.redispatchFacebookPages, {
    deleteQueueKey: async (key) => {
      const r = await deleteFromWorkerQueue(workerUrl, workerToken, key, "publish-weekly-social");
      return { alreadyGone: r.alreadyGone };
    },
    deleteFacebookPost: async (page, fbPostId, scheduledAt) => {
      const pg = pages.find((p) => p.slug === page)!;
      const otherPostIds = readSocialPublished(publishedPath)
        .posts.map((p) => p.fb_post_id)
        .filter((id): id is string => typeof id === "string" && id !== fbPostId);
      return deleteFacebookScheduledPost(fbPostId, pg.token, fbApiVersion, { pageId: pg.pageId, scheduledAt, otherPostIds });
    },
    now: args.clock,
    rewrite: (transform) => rewriteSocialPosts(publishedPath, transform),
    notify: notify
      ? async (alert) => {
          await notify(alert, { cwd: ROOT });
        }
      : null,
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  });
  if (!ok) return false;
  // Registro auxiliar da medição (#10305): falha aqui não pode impedir o
  // reagendamento — os posts já foram cancelados.
  try {
    if (existsSync(args.rotationLogPath)) {
      const { content, removed } = dropWeekendRotationLines(readFileSync(args.rotationLogPath, "utf8"), args.publishIsoDate);
      if (removed > 0) {
        writeFileSync(args.rotationLogPath, content, "utf8");
        console.log(
          `[publish-weekly-social] --reschedule: ${removed} linha(s) de rotação de ${args.publishIsoDate} removida(s) de ${args.rotationLogPath} ` +
            `— grave de novo com social-schedule-rotation.ts --record (--time se o horário novo fugir do plano).`,
        );
      }
    }
  } catch (e) {
    console.error(
      `AVISO: --reschedule não conseguiu limpar a linha de rotação de ${args.publishIsoDate} em ${args.rotationLogPath} ` +
        `(${(e as Error).message}) — apague à mão; o reagendamento segue.`,
    );
  }
  return true;
}

if (isMainModule(import.meta.url)) {
  if (refuseDryRun(process.argv.slice(2), "publish-weekly-social.ts")) process.exit(1); // #17292
  main().catch((e) => {
    console.error("Fatal error:", e);
    process.exit(1);
  });
}
