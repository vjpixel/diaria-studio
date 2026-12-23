/**
 * publish-instagram.ts (#49)
 *
 * Publica posts no Instagram (d1, d2 — ou d1, d2, d3) via Instagram Graph API.
 * Análogo a publish-facebook.ts — mesma estrutura, fluxo de 2 passos do IG.
 * #2343: suporta edições com 2 ou 3 destaques.
 *
 * CARROSSEL (#6005 Parte B, 260824): quando os 5 slides do destaque estão em
 * `06-public-images.json` (capa `{d}_4x5` + 4 slides `{d}_carousel_{p1,p2,p3,cta}`
 * gerados por `gen-carousel-cards.ts` no Stage 3), publica um carrossel de 5
 * imagens (`resolveCarouselImageUrls`, `scripts/lib/daily-carousel-card.ts`)
 * em vez do post single-image de sempre. QUALQUER slide ausente faz o
 * destaque cair pro single-image — tudo-ou-nada, nunca um carrossel
 * incompleto. Vale tanto no caminho `--schedule` (Worker `image_urls`, já
 * suportado desde #4153) quanto no imediato (`createPostContainer` local).
 *
 * Fluxo de 2 passos da Instagram Graph API:
 *   (1) POST /{ig-user-id}/media          → cria media container (image_url + caption)
 *   (2) POST /{ig-user-id}/media_publish   → publica o container
 *
 * AGENDAMENTO (#3817): a API de Content Publishing do Instagram NÃO tem
 * agendamento nativo — não existe `scheduled_publish_time`/`published=false`
 * pro Instagram (isso é exclusivo do Facebook); `media_publish` sempre publica
 * no instante da chamada, sem exceção. Não existe "recurso a ser ativado na
 * conta" que mude isso — o comentário antigo desta nota sugeria esperar por
 * tal recurso; essa era a premissa errada corrigida pelo próprio #3817.
 *
 * Agendar exige um scheduler próprio: `--schedule` enfileira o post no Worker
 * `diaria-linkedin-cron` (generalizado em #3817 pra suportar `channel:
 * "instagram"` além de LinkedIn), que dispara no horário exato via Durable
 * Object alarm (fallback cron a cada 5min). Como o media container do Instagram
 * expira em 24h e a edição é sempre D+1, o Worker guarda legenda + URL
 * pública da imagem e roda os 2 passos completos (criar container + publicar)
 * no MOMENTO do disparo — nunca no momento do agendamento, que sempre
 * estaria fora da janela de 24h se o container fosse criado ali.
 *
 * Sem `--schedule` (default): publica imediato, sem passar pelo Worker —
 * comportamento inalterado desde a versão original deste script.
 *
 * Uso:
 *   npx tsx scripts/publish-instagram.ts \
 *     --edition-dir data/editions/260422/ \
 *     [--schedule]          # enfileira no Worker em vez de publicar imediato (#3817)
 *     [--skip-existing]     # pula posts já em 06-social-published.json
 *     [--retry d2[,um]]     # re-tenta SÓ esses posts (failed/send_unknown; recusa os já publicados/agendados) — #13076
 *
 * `--schedule` requer o MESMO Worker já usado pelo LinkedIn:
 *   DIARIA_LINKEDIN_CRON_URL / DIARIA_LINKEDIN_CRON_TOKEN no env, OU
 *   publishing.social.linkedin.cloudflare_worker_url em platform.config.json
 *   (mesma instância de Worker — não é um Worker separado pro Instagram).
 *
 * Resume-aware: lê 06-social-published.json e pula posts instagram já publicados.
 * Append imediato após cada post para proteger contra crash.
 *
 * Output: appends em {edition-dir}/_internal/06-social-published.json
 */

import { loadProjectEnv } from "./lib/env-loader.ts";
loadProjectEnv(); // carrega .env antes de process.env access

import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { appendSocialPosts, PostEntry, readSocialPublished } from "./lib/social-published-store.ts";
import { decideResumeOrRetry, formatRetryOutsideDispatch, parseRetryIdList, retryIdsOutsideDispatch } from "./lib/social-retry.ts"; // #13076 — `--retry dN`, mesma regra do Threads (#11105); #13089 id fora do envio
import { extractPlatformSection, parseDestaqueHeaders } from "./lint-social-md.ts";
import { selectSocialCardImageFile, missingSocialCardReason } from "./lib/select-social-card-image.ts"; // #4090 item 5, #12226
import { resolveCarouselImageUrls } from "./lib/daily-carousel-card.ts"; // #6005 Parte B
import { resolveNarrativeCarousel } from "./lib/narrative-carousel.ts"; // #16273
import { isCarouselSwipeIndicatorEnabled } from "./lib/carousel-swipe-indicator.ts"; // #14893 — capa do carrossel com o indicador
import { extractSection, extractDestaqueBlock, assertNoScaffolding } from "./lib/extract-section.ts"; // #2834 fonte única (era duplicada aqui/publish-threads.ts/lint-social-md.ts); #4309 — extração do `## dN` + guard de scaffolding
import { toSocialPostText } from "./lib/social-post-text.ts"; // #6862 — Instagram não renderiza markdown; #10441 ponto único do texto de post
import {
  injectChannelLine,
  INSTAGRAM_CTA_LINE,
  INSTAGRAM_USE_MELHOR_COMMENT_CTA_LINE, // #11724
  instagramUseMelhorEditionComment, // #11724
} from "./lib/social-cta-lines.ts"; // #3991 — injeção determinística da linha de canal no publish; #4309 — proteger o CTA no truncamento
import { readInstagramTestOverride } from "./lib/instagram-test-override.ts"; // #8681 — override de teste por edição
import { detectCommentDeliveryPromise, commentDeliveryPromiseMessage } from "./lib/comment-delivery-promise.ts"; // #8681 — guard contra promessa de entrega via comentário
import { parseArgs, isMainModule } from "./lib/cli-args.ts"; // #2834 — substitui parseArgs local
import { runCli } from "./lib/cli-exit.ts";
import { resolveEditionDirArgOrExit } from "./lib/resolve-edition-dir-arg.ts"; // #9427
import { readResolvedEditionUrl } from "./lib/edition-url.ts"; // #11724 — permalink da edição no 4º post
import {
  INSTAGRAM_COMMENT_PERMISSIONS,
  probeInstagramCommentPermission,
  probeWorkerInstagramCommentScope,
  resolveInstagramWorkerUrl,
  writeInstagramCommentScopeRecord,
  type InstagramCommentScopeProbe,
} from "./lib/instagram-comment-scope.ts"; // #11731, #11750
// #11731: reexportados daqui por compatibilidade — a fonte mora em lib/ desde o #11750.
export {
  INSTAGRAM_COMMENT_PERMISSIONS,
  hasInstagramCommentPermission,
  probeInstagramCommentPermission,
  type InstagramCommentScopeProbe,
} from "./lib/instagram-comment-scope.ts";
import { computeScheduledAt } from "./compute-social-schedule.ts"; // #3817 — mesmo fallback_schedule usado por LinkedIn/Facebook
import { isNoVideoEdition } from "./lib/diaria/d1-no-video.ts"; // #15025: sem vídeo, sem desvio do vertical
import { destaqueScheduledIn, recordDailyRotationFailSoft, useMelhorScheduledIn } from "./lib/social-schedule-rotation-record.ts"; // #10305, #10541
import { USE_MELHOR_POST_ID } from "./lib/use-melhor-post.ts"; // #10201
import {
  USE_MELHOR_COVER_FILE,
  finalizeUseMelhorTextChannelPostText, // #11499
  prependUseMelhorCaptionTitle, // #10201
  planUseMelhorDispatch,
  reportUseMelhorImageFallback,
  reportUseMelhorPlan,
  reportUseMelhorSkip,
  resolveUseMelhorImages,
  summarizeUseMelhor,
  useMelhorDispatchIds,
  type UseMelhorReadyPlan,
} from "./lib/use-melhor-dispatch.ts"; // #9568 — 4º post (USE MELHOR)
import {
  postToWorkerQueue as sharedPostToWorkerQueue,
  resolveSocialWorkerToken,
  type WorkerQueuePayload,
} from "./lib/worker-queue-client.ts"; // #3944 Parte B — cliente HTTP compartilhado com Threads
import {
  dailyWorkerEnqueueFailure,
  dailyWorkerQueueIdempotencyKey,
  enqueueDailyWorkerPost,
  isRetryOverFiredKey,
  isWorkerSendUnknownEntry,
  workerRetryAlreadyFiredFailure,
  workerSendUnknownManualHint,
  type WorkerSendUnknownEntryLike,
} from "./lib/daily-worker-enqueue.ts"; // #14010, #14243, #14252, #14300
import {
  fetchInstagramContainerStatus,
  findRecentInstagramMediaByCaption,
  publishInstagramImmediate,
} from "./lib/instagram-immediate-publish.ts"; // #14132 — publicação imediata sem republicar
import { META_GRAPH_HOST, META_GRAPH_VERSION } from "./lib/shared/meta-graph.ts"; // #14124

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const INSTAGRAM_API_BASE = META_GRAPH_HOST; // mesma base da Graph API
const INSTAGRAM_API_VERSION = META_GRAPH_VERSION;

/** #13076 — ids aceitos por `--retry` (destaques + 4º post USE MELHOR). */
export const INSTAGRAM_RETRY_IDS = ["d1", "d2", "d3", "um"] as const;

/**
 * #13076 — `--retry d2[,um]`: re-tenta SÓ esses posts. Antes a única saída de
 * um `send_unknown` era `--no-skip-existing`, global, que republicava os
 * destaques já `published`. `null` = flag ausente.
 */
export function parseInstagramRetryIds(
  raw: string | undefined,
  flagWithoutValue: boolean,
): { ok: true; ids: Set<string> | null } | { ok: false; error: string } {
  return parseRetryIdList(raw, flagWithoutValue, INSTAGRAM_RETRY_IDS, { noun: "os posts", example: "--retry d2 ou --retry d2,um" });
}

/**
 * #13076 — instrução de recuperação de um `send_unknown`: re-tenta só aquele post.
 * #14252 — exceto o `send_unknown` do 409 do Worker (`entry`), em que `--retry`
 * devolve o mesmo 409: aí a dica é conferir o perfil e postar à mão.
 */
export function sendUnknownInstagramHint(d: string, entry?: WorkerSendUnknownEntryLike | null): string {
  if (isWorkerSendUnknownEntry(entry)) return workerSendUnknownManualHint(`instagram/${d}`);
  return `AVISO instagram/${d}: envio não confirmado (send_unknown). Conferir o perfil do Instagram; se o post não saiu, rodar com --retry ${d} (re-tenta só este post).`;
}

/** #13076 — resumo do JSON de saída; `send_unknown` tem contador próprio (antes caía só no `skipped`). */
export function summarizeInstagramResults(results: PostEntry[], skippedCount: number) {
  return {
    total: results.length,
    published: results.filter((r) => r.status === "published").length,
    scheduled: results.filter((r) => r.status === "scheduled").length, // #3817 — modo --schedule
    failed: results.filter((r) => r.status === "failed").length,
    send_unknown: results.filter((r) => r.status === "send_unknown").length,
    skipped: skippedCount,
  };
}

/**
 * Extrai a lista de destaques presentes na seção do 03-social.md usada pelo
 * Instagram. #3991: tenta a seção nova `# Social` (texto único pós-unificação)
 * primeiro; fallback legado: `# Instagram` própria, depois `# Facebook`
 * (comportamento pré-#3991, preservado pra edições publicadas antes deste
 * merge). Último fallback: ["d1","d2","d3"] se nenhuma seção for encontrada.
 */
export function extractDestaquesFromSocialMd(socialMd: string, platform: "instagram"): string[] {
  let section = extractSection(socialMd, "Social");
  if (section === null) section = extractSection(socialMd, "Instagram");
  if (section === null) section = extractPlatformSection(socialMd, "facebook");
  if (section === null) return ["d1", "d2", "d3"];
  const valid = parseDestaqueHeaders(section);
  return valid.length >= 2 ? valid : ["d1", "d2", "d3"];
}

/**
 * Extrai o texto do post para o Instagram e injeta a linha de CTA do canal
 * (`INSTAGRAM_CTA_LINE` — "link na bio" + follow, #3486 preservado) no
 * momento do publish, via `injectChannelLine` (#3991,
 * `scripts/lib/social-cta-lines.ts`) — nunca em `03-social.md`.
 *
 * Ordem de preferência da seção-fonte: `# Social` (texto único pós-#3991) →
 * `# Instagram` própria (legado) → `# Facebook` (legado, último recurso).
 * Só a seção `# Social` recebe a injeção da linha de canal — as duas
 * legadas já eram consumidas do jeito antigo (texto/CTA embutidos no próprio
 * agent) e não devem ganhar uma 2ª linha por cima.
 */
export function extractPostText(
  socialMd: string,
  destaque: string,
  /** #11724: permalink da edição — no `## um` a linha aponta o comentário, não a bio. */
  editionUrl: string | null = null,
): string {
  // Normalizar CRLF → LF
  socialMd = socialMd.replace(/\r\n/g, "\n");

  // #3991: seção nova `# Social` tem precedência.
  // #4309: terminador do `## dN` corrigido via helper compartilhado
  // `extractDestaqueBlock` — o anterior (`\n## d\d+\b`) vazava `## eia`/
  // `## post_pixel` pro texto do último destaque (`## d3`) publicado ao vivo.
  const socialRe = /(?:^|\n)# Social\n([\s\S]*?)(?=\n# |$)/i;
  const socialMatch = socialMd.match(socialRe);
  if (socialMatch) {
    const dText = extractDestaqueBlock(socialMatch[1], destaque);
    if (dText !== null) {
      // #10201: `## um` (4º post, USE MELHOR) leva a linha de engajamento própria.
      // #11724: com o permalink, o `## um` aponta o comentário que o publish deixa.
      const text = injectChannelLine(dText.trim(), "instagram", { useMelhor: destaque === USE_MELHOR_POST_ID, editionUrl });
      assertNoScaffolding(text, `destaque '${destaque}' (instagram/Social)`);
      // #6862: Instagram não renderiza markdown — ver docstring de
      // lib/strip-markdown-emphasis.ts (nunca fazer isso na fonte).
      return toSocialPostText(text);
    }
  }

  // Legado (pré-#3991): tentar seção Instagram própria, depois Facebook.
  for (const platTitle of ["Instagram", "Facebook"]) {
    const platRe = new RegExp(`(?:^|\\n)# ${platTitle}\\n([\\s\\S]*?)(?=\\n# |$)`, "i");
    const platMatch = socialMd.match(platRe);
    if (!platMatch) continue;

    const dText = extractDestaqueBlock(platMatch[1], destaque);
    if (dText !== null) {
      const text = dText.trim();
      assertNoScaffolding(text, `destaque '${destaque}' (instagram/${platTitle} legado)`);
      // #6862: idem — mesma sanitização no caminho legado.
      return toSocialPostText(text);
    }
  }

  throw new Error(
    `Destaque '${destaque}' não encontrado em seção Social, Instagram ou Facebook de 03-social.md`,
  );
}

/**
 * Trunca caption para o limite do Instagram (2200 caracteres).
 *
 * #4309: antes cortava cegamente pelo fim, comendo o CTA "Edição completa no
 * link da bio..." (`INSTAGRAM_CTA_LINE`, injetado por `injectChannelLine` ANTES
 * de chegar aqui) no meio de uma frase — visto ao vivo em 2 posts publicados
 * (260727/28). Quando o CTA está presente, preserva-o (+ tudo que vem depois,
 * ex: hashtags) e trunca só o corpo ANTERIOR a ele. Se mesmo o CTA+sufixo já
 * excede `maxLen` sozinho (raro — hashtags gigantes), cai no truncamento cego
 * de antes como último recurso.
 */
export function truncateCaption(caption: string, maxLen = 2200): string {
  if (caption.length <= maxLen) return caption;

  // #11724: o 4º post com permalink troca a linha da bio pela do comentário —
  // as duas são protegidas do corte.
  const ctaIdx = [INSTAGRAM_CTA_LINE, INSTAGRAM_USE_MELHOR_COMMENT_CTA_LINE]
    .map((line) => caption.indexOf(line))
    .find((i) => i >= 0) ?? -1;
  if (ctaIdx >= 0) {
    const ellipsis = "...";
    const separator = "\n\n";
    const suffix = caption.slice(ctaIdx).trimEnd(); // CTA + linhas seguintes (tags), sem espaço à direita
    const budget = maxLen - suffix.length - separator.length - ellipsis.length;
    if (budget > 0) {
      const rawBody = caption.slice(0, ctaIdx).trimEnd();
      // #4309 finding 3 (self-review #2038): só corta (e só anexa "...") se o
      // corpo de fato excede o budget — senão o corpo cabe inteiro e um
      // ellipsis espúrio apareceria mesmo sem nada ter sido cortado.
      if (rawBody.length > budget) {
        const cut = rawBody.lastIndexOf(" ", budget - 1);
        const idx = cut > 0 ? cut : budget;
        const truncatedBody = rawBody.slice(0, idx).trimEnd();
        return `${truncatedBody}${ellipsis}${separator}${suffix}`;
      }
      return `${rawBody}${separator}${suffix}`;
    }
    // CTA+sufixo sozinho já não cabe em maxLen — best-effort, cai no truncamento cego abaixo.
  }

  const cut = caption.lastIndexOf(" ", maxLen - 3);
  const idx = cut > 0 ? cut : maxLen - 3;
  return caption.slice(0, idx) + "...";
}

/**
 * Passo 1: cria media container no Instagram.
 * Retorna o container_id para uso no passo 2 (media_publish).
 */
async function createMediaContainer(
  igUserId: string,
  accessToken: string,
  imageUrl: string,
  caption: string,
  apiVersion: string,
): Promise<string> {
  const url = `${INSTAGRAM_API_BASE}/${apiVersion}/${igUserId}/media`;
  const formData = new FormData();
  formData.append("image_url", imageUrl);
  formData.append("caption", caption);
  formData.append("access_token", accessToken);

  const res = await fetch(url, { method: "POST", body: formData });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Instagram /media HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = (await res.json()) as { id?: string; error?: unknown };
  if (data.error) {
    throw new Error(`Instagram /media API error: ${JSON.stringify(data.error)}`);
  }
  if (!data.id) {
    throw new Error(`Instagram /media response sem id: ${JSON.stringify(data)}`);
  }
  return data.id;
}

/**
 * Passo 2: publica o container criado no passo 1.
 * Retorna o media_id do post publicado.
 */
async function publishMediaContainer(
  igUserId: string,
  accessToken: string,
  containerId: string,
  apiVersion: string,
): Promise<string> {
  const url = `${INSTAGRAM_API_BASE}/${apiVersion}/${igUserId}/media_publish`;
  const formData = new FormData();
  formData.append("creation_id", containerId);
  formData.append("access_token", accessToken);

  const res = await fetch(url, { method: "POST", body: formData });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Instagram /media_publish HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = (await res.json()) as { id?: string; error?: unknown };
  if (data.error) {
    throw new Error(`Instagram /media_publish API error: ${JSON.stringify(data.error)}`);
  }
  if (!data.id) {
    throw new Error(`Instagram /media_publish response sem id: ${JSON.stringify(data)}`);
  }
  return data.id;
}

/**
 * Cria um container FILHO de carrossel (#6005 Parte B — mesmo fluxo de 3
 * passos de `dispatch.ts` no Worker, ver docstring de `publishInstagramPost`
 * abaixo). `is_carousel_item=true`, SEM caption — a Graph API só aceita
 * caption no container PAI.
 */
async function createCarouselChildContainer(
  igUserId: string,
  accessToken: string,
  imageUrl: string,
  apiVersion: string,
): Promise<string> {
  const url = `${INSTAGRAM_API_BASE}/${apiVersion}/${igUserId}/media`;
  const formData = new FormData();
  formData.append("image_url", imageUrl);
  formData.append("is_carousel_item", "true");
  formData.append("access_token", accessToken);

  const res = await fetch(url, { method: "POST", body: formData });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Instagram /media (carousel child) HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = (await res.json()) as { id?: string; error?: unknown };
  if (data.error) {
    throw new Error(`Instagram /media (carousel child) API error: ${JSON.stringify(data.error)}`);
  }
  if (!data.id) {
    throw new Error(`Instagram /media (carousel child) response sem id: ${JSON.stringify(data)}`);
  }
  return data.id;
}

/** Cria o container PAI do carrossel — `media_type=CAROUSEL` + `children` (ordem preservada) + caption. */
async function createCarouselParentContainer(
  igUserId: string,
  accessToken: string,
  childIds: string[],
  caption: string,
  apiVersion: string,
): Promise<string> {
  const url = `${INSTAGRAM_API_BASE}/${apiVersion}/${igUserId}/media`;
  const formData = new FormData();
  formData.append("media_type", "CAROUSEL");
  formData.append("children", childIds.join(","));
  formData.append("caption", caption);
  formData.append("access_token", accessToken);

  const res = await fetch(url, { method: "POST", body: formData });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Instagram /media (carousel parent) HTTP ${res.status}: ${body.slice(0, 300)} (children=${childIds.join(",")})`);
  }
  const data = (await res.json()) as { id?: string; error?: unknown };
  if (data.error) {
    throw new Error(`Instagram /media (carousel parent) API error: ${JSON.stringify(data.error)} (children=${childIds.join(",")})`);
  }
  if (!data.id) {
    throw new Error(`Instagram /media (carousel parent) response sem id: ${JSON.stringify(data)} (children=${childIds.join(",")})`);
  }
  return data.id;
}

/**
 * Cria o container a publicar — despacha pro caminho single-image
 * (`createMediaContainer`, inalterado) ou carrossel (#6005 Parte B: N
 * containers filhos + 1 container pai) conforme a contagem de
 * `imageUrls`. Falha parcial no carrossel (1 filho falha no meio da lista)
 * aborta o post inteiro — publicar um carrossel incompleto é pior que não
 * publicar (mesma decisão de escopo do #4153 no Worker).
 */
async function createPostContainer(
  igUserId: string,
  accessToken: string,
  imageUrls: string[],
  caption: string,
  apiVersion: string,
): Promise<string> {
  if (imageUrls.length === 1) {
    return createMediaContainer(igUserId, accessToken, imageUrls[0], caption, apiVersion);
  }
  const childIds: string[] = [];
  for (const imageUrl of imageUrls) {
    childIds.push(await createCarouselChildContainer(igUserId, accessToken, imageUrl, apiVersion));
  }
  return createCarouselParentContainer(igUserId, accessToken, childIds, caption, apiVersion);
}

/**
 * Busca o permalink público do post recém-publicado.
 *
 * IMPORTANTE: o `media_id` retornado por /media_publish é o ID numérico do
 * Graph API (ex: 17896453961137500), NÃO o shortcode usado nas URLs públicas
 * do Instagram (ex: /p/Cxyz123/). Construir `/p/${mediaId}/` daria um link 404.
 * A URL correta vem do campo `permalink` via GET /{media-id}?fields=permalink.
 *
 * Best-effort: se a chamada falhar, retorna null (o post foi publicado com
 * sucesso de qualquer forma — só não temos o link canônico). O caller registra
 * url: null em vez de um link quebrado.
 */
export async function fetchPermalink(
  mediaId: string,
  accessToken: string,
  apiVersion: string,
): Promise<string | null> {
  try {
    // Token vai no header Authorization, nunca na query string (#7779) —
    // com head_sampling_rate=1 nos Workers e String(err) embutindo a URL em
    // vários runtimes, a query string vaza o segredo pro log sem ninguém
    // logar a URL de propósito.
    const url = `${INSTAGRAM_API_BASE}/${apiVersion}/${mediaId}?fields=permalink`;
    const res = await fetch(url, { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) {
      // #9991: corpo não lido segura o socket e a saída via exitCode.
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const data = (await res.json()) as { permalink?: string; error?: unknown };
    if (data.error || !data.permalink) return null;
    return data.permalink;
  } catch {
    return null;
  }
}

/**
 * #11724: comentário com o permalink da edição no post recém-publicado (4º
 * post, USE MELHOR). `POST /{ig-media-id}/comments` com `message`. Exige a
 * permissão de comentário do token (`instagram_manage_comments` no fluxo
 * Facebook Login, que é o deste repo — `graph.facebook.com`; no fluxo
 * Instagram Login seria `instagram_business_manage_comments`). Não fixa: a
 * Graph API não tem endpoint para fixar comentário.
 *
 * Fail-soft: NUNCA lança. O post já saiu; falha do comentário (permissão
 * ausente, rede, HTTP de erro) volta como `{ ok: false, reason }` para o
 * caller registrar e seguir.
 */
export async function postInstagramComment(
  mediaId: string,
  message: string,
  accessToken: string,
  apiVersion: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  try {
    const url = `${INSTAGRAM_API_BASE}/${apiVersion}/${mediaId}/comments`;
    // Token no header Authorization, nunca na query string (#7779).
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ message }).toString(),
    });
    const text = await res.text();
    let data: { id?: string; error?: { message?: string } } = {};
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, reason: `comentário: resposta não-JSON HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    if (!res.ok || data.error) {
      return { ok: false, reason: `comentário: HTTP ${res.status}: ${data.error?.message ?? text.slice(0, 200)}` };
    }
    if (!data.id) return { ok: false, reason: `comentário: resposta sem id: ${text.slice(0, 200)}` };
    return { ok: true, id: data.id };
  } catch (e) {
    return { ok: false, reason: `comentário: fetch falhou: ${(e as Error).message}` };
  }
}


/**
 * #11731: só deixa o permalink seguir para o 4º post (legenda "Link da edição
 * no primeiro comentário." + `firstComment`) quando o token comprovadamente
 * pode comentar. Sem escopo ou sonda falha → `editionUrl: null` (linha da bio,
 * sem comentário) + aviso. Pure.
 */
export function gateEditionUrlOnCommentScope(
  editionUrl: string | null,
  probe: InstagramCommentScopeProbe | null,
  /** #11750: de quem é o token sondado — muda só o texto do aviso. */
  source: "worker" | "local" = "local",
): { editionUrl: string | null; warning: string | null } {
  if (!editionUrl) return { editionUrl: null, warning: null };
  if (probe?.ok && probe.granted) return { editionUrl, warning: null };
  const tokenLabel = source === "worker" ? "token do Worker" : "token do .env";
  const motivo = !probe
    ? "sonda de permissões não rodou"
    : probe.ok
      ? `${tokenLabel} sem ${INSTAGRAM_COMMENT_PERMISSIONS.join("/")}`
      : `sonda de permissões falhou no ${tokenLabel} (${probe.reason})`;
  const fix =
    source === "worker"
      ? "Renove o secret INSTAGRAM_ACCESS_TOKEN do Worker diaria-linkedin-cron com instagram_manage_comments para reativar o comentário."
      : "Renove o INSTAGRAM_ACCESS_TOKEN do .env com instagram_manage_comments para reativar o comentário.";
  return {
    editionUrl: null,
    warning:
      `[publish-instagram] #11731: ${motivo} — 4º post (USE MELHOR) sai com a linha da bio e sem 1º comentário. ` +
      fix,
  };
}

/**
 * #11750: decide o permalink do 4º post (e, com ele, o 1º comentário).
 *
 * - Legenda de TESTE (`_internal/instagram-test.json` com `caption`): a
 *   legenda gerada nem vai ao ar, então nada de comentário — sem sonda.
 * - `--schedule`: quem comenta é o Worker, com o PRÓPRIO token → sonda no
 *   Worker (`probeWorker`). Publicação imediata → token do `.env` (`probeLocal`).
 * - Sem permalink resolvido: sem sonda, sem comentário.
 *
 * Grava a decisão em `_internal/instagram-comment-scope.json` (fail-soft)
 * para o re-render do preview ler sem rede.
 */
export async function resolveUseMelhorCommentEditionUrl(input: {
  editionDir: string;
  schedule: boolean;
  hasTestCaptionOverride: boolean;
  probeWorker: () => Promise<InstagramCommentScopeProbe>;
  probeLocal: () => Promise<InstagramCommentScopeProbe>;
  readEditionUrl?: (editionDir: string) => string | null;
  writeRecord?: typeof writeInstagramCommentScopeRecord;
}): Promise<{ editionUrl: string | null; warning: string | null }> {
  if (input.hasTestCaptionOverride) return { editionUrl: null, warning: null };
  const resolvedEditionUrl = (input.readEditionUrl ?? readResolvedEditionUrl)(input.editionDir); // #11724
  if (!resolvedEditionUrl) return { editionUrl: null, warning: null };
  const source = input.schedule ? "worker" : "local";
  const probe = input.schedule ? await input.probeWorker() : await input.probeLocal();
  try {
    (input.writeRecord ?? writeInstagramCommentScopeRecord)(input.editionDir, probe, source);
  } catch (e) {
    console.warn(`[publish-instagram] #11750: não gravou o registro de escopo: ${(e as Error).message}`);
  }
  return gateEditionUrlOnCommentScope(resolvedEditionUrl, probe, source);
}

/**
 * Enfileira um post Instagram no Worker `diaria-linkedin-cron` (#3817 — Worker
 * generalizado pra suportar `channel: "instagram"` além de LinkedIn). O
 * cliente HTTP em si mora em `scripts/lib/worker-queue-client.ts` (#3944
 * Parte B — extraído daqui quando o Threads passou a precisar do mesmo
 * endpoint/schema de resposta); reexportado aqui por compatibilidade com
 * callers/testes existentes.
 *
 * O Worker guarda a entry completa (caption + image_url) e roda os 2 passos
 * da Graph API (criar container + publicar) no MOMENTO do disparo — nunca
 * agora, pra não esbarrar na expiração de 24h do container (ver header deste
 * arquivo).
 */
export type InstagramQueuePayload = WorkerQueuePayload;

export async function postToWorkerQueue(
  workerUrl: string,
  token: string,
  payload: InstagramQueuePayload,
  maxAttempts = 2,
): Promise<{ queued: true; key: string; scheduled_at: string; destaque: string }> {
  return sharedPostToWorkerQueue(workerUrl, token, payload, maxAttempts, "publish-instagram");
}

/**
 * #9568: peças do 4º post (item USE MELHOR, `## um`) pro Instagram. Pure —
 * `fileExists` injetável. **Carrossel com quantos slides o conteúdo pedir**
 * (capa → p1..pN → CTA, N variável — decisão do editor), tudo-ou-nada: se
 * QUALQUER slide faltar em `06-public-images.json`, cai pra imagem única com a
 * capa tipográfica (mesmo fallback dos destaques). Sem texto ou sem capa
 * pública/local → `{ ok: false }` (o caller pula só o 4º post).
 */
export function buildUseMelhorInstagramPost(input: {
  socialMd: string;
  plan: UseMelhorReadyPlan;
  images: Record<string, { url?: string }> | undefined;
  editionDir: string;
  /** #11724: permalink da edição (`05-edition-url.txt`); ausente = linha da bio, sem comentário. */
  editionUrl?: string | null;
  fileExists?: (p: string) => boolean;
}):
  | {
      ok: true;
      caption: string;
      imageUrl: string;
      imageUrls: string[];
      imageFile: string;
      /** #11724: comentário com o permalink, publicado logo depois do `media_publish`. `null` sem permalink. */
      firstComment: string | null;
    }
  | { ok: false; reason: string } {
  const editionUrl = input.editionUrl?.trim() || null;
  // Corpo vazio: só sobraria a linha de CTA injetada — não publicar.
  if (!extractDestaqueBlock(extractSection(input.socialMd, "Social") ?? "", "um")?.trim()) {
    return { ok: false, reason: "'## um' vazio ou ausente em '# Social'" };
  }
  let caption: string;
  try {
    // #10201: título do item como 1ª linha da legenda — a capa do carrossel
    // abre o post, mas a legenda sozinha começava no "1)".
    // #11499: itens da lista separados por linha em branco, igual a
    // LinkedIn/Facebook (antes saíam em pares, herdados dos cards).
    caption = truncateCaption(
      prependUseMelhorCaptionTitle(
        finalizeUseMelhorTextChannelPostText(extractPostText(input.socialMd, "um", editionUrl)),
        input.plan.captionTitle,
      ),
    );
  } catch (e) {
    return { ok: false, reason: `texto '## um' indisponível: ${(e as Error).message}` };
  }
  const { carouselUrls, coverUrl } = resolveUseMelhorImages(input.images, input.plan);
  if (!coverUrl) {
    return {
      ok: false,
      reason: input.plan.imageWarning ?? "capa do carrossel do 4º post (um_carousel_cover) ausente em 06-public-images.json",
    };
  }
  const exists = input.fileExists ?? existsSync;
  if (!exists(resolve(input.editionDir, USE_MELHOR_COVER_FILE))) {
    return { ok: false, reason: `${USE_MELHOR_COVER_FILE} não encontrado na edição` };
  }
  return {
    ok: true,
    caption,
    imageUrl: coverUrl,
    imageUrls: carouselUrls ?? [coverUrl],
    imageFile: USE_MELHOR_COVER_FILE,
    // #11724: a legenda só aponta o comentário quando há permalink — os dois andam juntos.
    firstComment: editionUrl ? instagramUseMelhorEditionComment(editionUrl) : null,
  };
}

async function main(): Promise<number | void> {
  const { flags, values } = parseArgs(process.argv.slice(2));
  const editionDirArg = values["edition-dir"];
  if (!editionDirArg) {
    console.error("ERRO: --edition-dir é obrigatório.");
    return 1;
  }
  const editionDir = resolveEditionDirArgOrExit(editionDirArg, { root: ROOT }); // #9427
  const skipExisting = !flags.has("no-skip-existing");
  // #13076 — `--retry d2[,um]`: re-tenta só esses posts (recuperação de send_unknown).
  const retryParsed = parseInstagramRetryIds(values["retry"], flags.has("retry"));
  if (!retryParsed.ok) {
    console.error(`ERRO: ${retryParsed.error}`);
    return 1;
  }
  const retryIds = retryParsed.ids;
  const isTest = flags.has("test-mode");
  // #3817 — --schedule enfileira no Worker em vez de publicar imediato.
  // Default (sem a flag) preserva o comportamento original: publica na hora.
  const doSchedule = flags.has("schedule");

  // #3635: kill-switch manual do editor via platform.config.json — mesmo
  // padrão de graceful-skip (exit 0) das credenciais ausentes abaixo, mas
  // acionado por decisão editorial (ex: formato do Instagram em redesenho),
  // não por configuração incompleta. Checar ANTES das credenciais: mesmo com
  // env vars válidas, o canal fica bloqueado até o editor reativar.
  const platformConfig = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
  const igConfig = platformConfig?.publishing?.social?.instagram;
  if (igConfig?.enabled === false) {
    console.warn(
      `SKIP: Instagram bloqueado via platform.config.json (publishing.social.instagram.enabled=false).\n` +
        `Motivo: ${igConfig.disabled_reason || "não especificado"}\n` +
        "Reative setando publishing.social.instagram.enabled:true quando pronto.",
    );
    return 0;
  }

  // #3817 — Resolver Worker URL/token quando --schedule é passado. Reusa o
  // MESMO Worker do LinkedIn (`diaria-linkedin-cron`, generalizado em #3817
  // pra suportar channel="instagram") — mesma fila KV, mesmo endpoint /queue,
  // mesmos env vars (é literalmente a mesma instância de Worker).
  let workerUrl = "";
  let workerToken = "";
  if (doSchedule) {
    workerUrl = resolveInstagramWorkerUrl(platformConfig); // #11750 — mesma precedência da sonda do Stage 4
    workerToken = resolveSocialWorkerToken();
    // #923-like fail-fast (publish-linkedin.ts): sem Worker configurado,
    // --schedule não tem pra onde ir — a API do Instagram não agenda nativo
    // (ver header deste arquivo), então NÃO existe fallback de fire-now
    // "que ao menos publica"; abortar é mais seguro que publicar às cegas.
    if (!workerUrl || !workerToken) {
      console.error(
        [
          "ERRO: --schedule passado mas o Cloudflare Worker não está configurado.",
          "  DIARIA_LINKEDIN_CRON_URL: " + (workerUrl ? "set" : "MISSING"),
          "  DIARIA_LINKEDIN_CRON_TOKEN: " + (workerToken ? "set (length=" + workerToken.length + ")" : "MISSING"),
          "",
          "A API do Instagram não agenda nativamente (#3817) — sem o Worker",
          "não há como agendar. Resolução:",
          "  1. Confirmar .env com DIARIA_LINKEDIN_CRON_TOKEN",
          "  2. Confirmar platform.config.json (ou env DIARIA_LINKEDIN_CRON_URL)",
          "     com cloudflare_worker_url em publishing.social.linkedin (ou .instagram)",
          "  3. OU rodar SEM --schedule pra publicar imediatamente conscientemente",
        ].join("\n"),
      );
      return 2;
    }
  }

  // Carregar credenciais — env vars obrigatórias em runtime
  const igUserId = process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID || "";
  const accessToken = process.env.INSTAGRAM_ACCESS_TOKEN || "";
  const apiVersion = process.env.INSTAGRAM_API_VERSION || INSTAGRAM_API_VERSION;

  // #2486 finding 2: sair com exit 0 (graceful skip) quando credenciais ausentes,
  // NÃO com exit 1 (erro duro). O invariante checkInstagramCredsSet registra
  // severity=warning (Instagram é best-effort). Se o exit fosse 1, o orchestrator
  // descartaria o payload inteiro do processo junto — incluindo violations reais
  // de consent de LinkedIn/Facebook — mascarando problemas nos canais em produção.
  // Exit 0 + log permite que os outros canais sejam inspecionados corretamente.
  if (!igUserId || !accessToken) {
    const missing = [
      !igUserId && "INSTAGRAM_BUSINESS_ACCOUNT_ID",
      !accessToken && "INSTAGRAM_ACCESS_TOKEN",
    ]
      .filter(Boolean)
      .join(", ");
    console.warn(
      `SKIP: ${missing} ausente(s) — Instagram não publicado nesta edição.\n` +
        "Configure em .env para habilitar o Instagram.\n" +
        "  INSTAGRAM_BUSINESS_ACCOUNT_ID: developers.facebook.com/apps/ → Instagram → Business Account ID\n" +
        "  INSTAGRAM_ACCESS_TOKEN: usuário do sistema (Business Settings, app Vigil.ia.br; com instagram_manage_comments), " +
        "nunca o Graph Explorer (expira em horas). Ver docs/secret-rotation.md (#11804)",
    );
    return 0;
  }

  // Carregar social content
  const socialMdPath = resolve(editionDir, "03-social.md");
  if (!existsSync(socialMdPath)) {
    console.error("ERROR: 03-social.md não encontrado. Rode Stage 2 primeiro.");
    return 1;
  }
  const socialMd = readFileSync(socialMdPath, "utf8");

  // Extrair data da edição do nome do diretório
  const editionDate = editionDir.replace(/[/\\]+$/, "").split(/[/\\]/).pop()!;

  // Resolver path do arquivo de publicações
  const internalPath = resolve(editionDir, "_internal", "06-social-published.json");
  const rootPath = resolve(editionDir, "06-social-published.json");
  let publishedPath: string;
  if (existsSync(internalPath)) {
    publishedPath = internalPath;
  } else if (existsSync(rootPath)) {
    publishedPath = rootPath;
  } else {
    mkdirSync(resolve(editionDir, "_internal"), { recursive: true });
    publishedPath = internalPath;
  }

  // Ler o cache de imagens públicas UMA vez (não muda entre destaques).
  // Para Instagram Graph API, a imagem precisa estar em URL pública acessível —
  // gerado por upload-images-public.ts no Stage 5c-pre.
  const publicImagesPath = resolve(editionDir, "06-public-images.json");
  const publicImagesExists = existsSync(publicImagesPath);
  const publicImages: Record<string, unknown> = publicImagesExists
    ? (JSON.parse(readFileSync(publicImagesPath, "utf8")) as Record<string, unknown>)
    : {};

  // Extrair destaques da seção Instagram (ou fallback para Facebook)
  const destaques = extractDestaquesFromSocialMd(socialMd, "instagram");
  const results: PostEntry[] = [];
  let skippedCount = 0;

  // #8681: override de TESTE por edição (_internal/instagram-test.json). Lança
  // se malformado — instrução editorial explícita não é ignorada em silêncio.
  const testOverride = readInstagramTestOverride(editionDir);
  if (testOverride?.caption) {
    console.warn(`[publish-instagram] #8681: legenda de TESTE de _internal/instagram-test.json — substitui a gerada em todos os destaques.`);
  }

  // #8681: guard contra a promessa de entrega via comentário. Rebaixado de
  // erro duro pra aviso não-bloqueante no #8848 (decisão do editor,
  // 260926) — `detectCommentDeliveryPromise` é heurística de regex com
  // falsos positivos/negativos conhecidos (#8848), e o mesmo invariante do
  // Stage 4 já virou "warning" pelo mesmo motivo: quem decide se a legenda
  // de fato promete entrega é o editor, não o regex. Segue publicando.
  if (testOverride) {
    const candidates: Array<{ label: string; text: string | undefined }> = [
      { label: "caption", text: testOverride.caption },
      { label: "cta_slide.title", text: testOverride.cta_slide?.title },
      { label: "cta_slide.kicker", text: testOverride.cta_slide?.kicker },
    ];
    for (const { label, text } of candidates) {
      const result = detectCommentDeliveryPromise(text);
      if (result.promise) {
        console.warn(
          `[publish-instagram] #8848: ${commentDeliveryPromiseMessage(`_internal/instagram-test.json (${label})`, result.match)} (heurística — publicando mesmo assim, editor decide)`,
        );
      }
    }
  }

  const tagAndAppend = (entry: PostEntry): void => {
    if (isTest) entry.is_test = true;
    if (testOverride) entry.instagram_test_override = true; // #8681 — registra que o post é teste
    appendSocialPosts(publishedPath, [entry]);
  };

  // #9568: 4º post (USE MELHOR) — entra no MESMO loop como id "um", depois
  // dos destaques. Plano não-pronto ou peça faltando = nada adicionado
  // (motivo logado), D1/D2/D3 seguem idênticos.
  const umPlan = planUseMelhorDispatch(editionDir, platformConfig);
  reportUseMelhorPlan("instagram", umPlan, { editionId: editionDate, rootDir: ROOT });
  // #11731: o comentário com o permalink (#11724) só é prometido na legenda
  // quando o token QUE VAI COMENTAR pode comentar. A sonda é só leitura e roda
  // também em --test-mode; só quando há 4º post pronto E permalink (senão não
  // há o que decidir). #11750: no --schedule quem comenta é o Worker, com o
  // PRÓPRIO secret INSTAGRAM_ACCESS_TOKEN — a pergunta vai pra ele
  // (`GET /instagram/comment-scope`), não pro token do .env.
  // #11750: com override de legenda de TESTE, a legenda gerada (e a linha do
  // comentário) nem vai ao ar — nada de 1º comentário nesse caso.
  let umEditionUrl: string | null = null;
  if (umPlan.status === "ready") {
    const decided = await resolveUseMelhorCommentEditionUrl({
      editionDir,
      schedule: doSchedule,
      hasTestCaptionOverride: Boolean(testOverride?.caption),
      probeWorker: () => probeWorkerInstagramCommentScope(workerUrl, workerToken),
      probeLocal: () => probeInstagramCommentPermission(accessToken, apiVersion),
    });
    if (decided.warning) console.warn(decided.warning);
    umEditionUrl = decided.editionUrl;
  }
  const umPost =
    umPlan.status === "ready"
      ? buildUseMelhorInstagramPost({
          socialMd,
          plan: umPlan,
          images: (publicImages as { images?: Record<string, { url?: string }> }).images,
          editionDir,
          editionUrl: umEditionUrl, // #11724, gated por escopo de comentário (#11731)
        })
      : null;
  if (umPost && !umPost.ok) reportUseMelhorSkip("instagram", umPost.reason, { editionId: editionDate, rootDir: ROOT });
  if (umPlan.status === "ready" && umPost?.ok) {
    reportUseMelhorImageFallback(
      "instagram",
      umPlan,
      resolveUseMelhorImages((publicImages as { images?: Record<string, { url?: string }> }).images, umPlan),
      { editionId: editionDate, rootDir: ROOT, usesCarousel: true },
    );
  }
  const useMelhorSummary = summarizeUseMelhor(umPlan, umPost);
  const dispatchIds = [...destaques, ...(umPost?.ok ? useMelhorDispatchIds(umPlan) : [])];
  // #13089: id pedido em --retry fora do envio (`um` sem post USE MELHOR, `d3`
  // em edição de 2 destaques) sairia calado com exit 0. Falha antes de enviar.
  const retryMissing = retryIdsOutsideDispatch(retryIds, dispatchIds);
  if (retryMissing.length > 0) {
    console.error(formatRetryOutsideDispatch("instagram", retryMissing, dispatchIds));
    return 1;
  }

  for (const d of dispatchIds) {
    const umReady = d === "um" && umPost?.ok ? umPost : null; // #9568
    // Releitura a cada iteração para detectar entradas concorrentes
    const published = readSocialPublished(publishedPath);

    // #13074: a retomada pula `send_unknown` (envio ambíguo ou ausente do
    // feed, #13009) — repostar sem conferir o perfil duplica o post.
    // #13076: `--retry dN` refaz só esse post (failed/send_unknown).
    const entries = published.posts.filter((p) => p.platform === "instagram" && p.destaque === d);
    const decision = decideResumeOrRetry(d, entries, { skipExisting, retryIds });
    if (decision.action === "not-selected") continue;
    if (decision.action === "skip-existing") {
      console.log(`SKIP instagram/${d} — already ${decision.existing.status}`);
      if (decision.existing.status === "send_unknown") console.warn(sendUnknownInstagramHint(d, decision.existing));
      results.push(decision.existing);
      skippedCount += 1;
      continue;
    }
    if (decision.action === "retry-refused") {
      console.error(
        `SKIP instagram/${d}: --retry recusado — o post já está ${decision.existing.status}; refazer duplicaria. ` +
          `--retry só refaz posts failed/send_unknown.`,
      );
      results.push(decision.existing);
      skippedCount += 1;
      continue;
    }

    // Extrair caption
    let caption: string;
    try {
      const raw = testOverride?.caption
        ? toSocialPostText(testOverride.caption) // #8681
        : umReady
          ? umReady.caption // #9568 — já truncada, com utm_content=usemelhor
          : extractPostText(socialMd, d);
      caption = truncateCaption(raw);
    } catch (e: any) {
      console.error(`ERROR extracting text for instagram/${d}: ${e.message}`);
      const entry: PostEntry = {
        platform: "instagram",
        destaque: d,
        url: null,
        status: "failed",
        scheduled_at: null,
        reason: e.message,
      };
      tagAndAppend(entry);
      results.push(entry);
      continue;
    }

    // Card 4:5 (1080x1350, título embutido) — é o formato que mais ocupa
    // tela no feed do Instagram. Seletor compartilhado com o Facebook (#4090
    // item 5). #12226: sem fallback pro 1:1 (deixou de ser gerado) — ausente
    // falha alto com o motivo de `missingSocialCardReason`.
    const imageFile = umReady ? umReady.imageFile : selectSocialCardImageFile(editionDir, d);
    const imagePath = resolve(editionDir, imageFile);
    if (!existsSync(imagePath)) {
      const reason = umReady ? `${imageFile} not found` : missingSocialCardReason(d);
      console.error(`ERROR: Imagem ${imageFile} não encontrada em ${editionDir} — ${reason}`);
      const entry: PostEntry = {
        platform: "instagram",
        destaque: d,
        url: null,
        status: "failed",
        scheduled_at: null,
        reason,
      };
      tagAndAppend(entry);
      results.push(entry);
      continue;
    }

    // Para Instagram Graph API, a imagem precisa estar em URL pública acessível.
    // (publicImages já foi lido UMA vez antes do loop — não muda entre destaques.)
    if (!publicImagesExists) {
      console.error(
        `ERROR: 06-public-images.json não encontrado. ` +
          `Rode scripts/upload-images-public.ts antes de publicar no Instagram.`,
      );
      const entry: PostEntry = {
        platform: "instagram",
        destaque: d,
        url: null,
        status: "failed",
        scheduled_at: null,
        reason: "06-public-images.json ausente — rode upload-images-public.ts",
      };
      tagAndAppend(entry);
      results.push(entry);
      continue;
    }

    // Chave esperada: images.{d}_4x5 (card, título embutido) com fallback pro
    // hero 2:1 (`cover` pra d1, `{d}_2x1` pra d2/d3 — #7399: a chave BASE 1:1
    // deixou de ser uploadada, sem consumidor real; ver ImageCacheFile em
    // publish-linkedin.ts / resolvePublicCardImageUrl).
    const images = (publicImages as { images?: Record<string, { url?: string }> }).images;
    const heroKey = d === "d1" ? "cover" : `${d}_2x1`;
    const imageUrl = umReady ? umReady.imageUrl : images?.[`${d}_4x5`]?.url ?? images?.[heroKey]?.url;
    if (!imageUrl) {
      console.error(
        `ERROR: URL pública para ${d} não encontrada em 06-public-images.json.\n` +
          `Chaves disponíveis: ${Object.keys(images ?? {}).join(", ")}`,
      );
      const entry: PostEntry = {
        platform: "instagram",
        destaque: d,
        url: null,
        status: "failed",
        scheduled_at: null,
        reason: `public URL para ${d} ausente em 06-public-images.json`,
      };
      tagAndAppend(entry);
      results.push(entry);
      continue;
    }

    // #6005 Parte B: carrossel (capa + 3 parágrafos + CTA) quando os 4
    // slides sem foto foram gerados e subiram pro KV; senão, fallback pro
    // post single-image de sempre (`[imageUrl]`) — nunca bloqueia o canal
    // por causa do carrossel.
    // #9568: 4º post — carrossel de N slides (capa → p1..pN → CTA) ou [capa].
    // #14893: carrossel desliza — capa com o indicador quando o flag está ligado.
    // #16273: carrossel narrativo pronto para esta notícia vence o de sempre.
    const narrative = umReady ? null : resolveNarrativeCarousel(editionDir, d);
    const imageUrls = umReady
      ? umReady.imageUrls
      : narrative
      ? narrative.stills
      : resolveCarouselImageUrls(images, d, { swipeCover: isCarouselSwipeIndicatorEnabled() }) ?? [imageUrl];

    const animated = narrative?.media.some((m) => m.type === "video") ?? false;
    const single = narrative?.video ?? null; // #16273: formato `video`, sai como Reels
    if ((animated || single) && !doSchedule) console.warn(`[instagram] ${d}: ${single ? "vídeo único" : "carrossel animado"} só sai com --schedule; publicando os slides parados (#16273)`);

    // #3817 — modo --schedule: enfileira no Worker em vez de publicar agora.
    // scheduled_at vem da MESMA fonte usada por Facebook/LinkedIn
    // (fallback_schedule: d1 18:00, d2 12:00, d3 21:00 — compute-social-schedule.ts, #10305).
    if (doSchedule) {
      let scheduledIso: string;
      try {
        scheduledIso = computeScheduledAt({
          config: platformConfig,
          editionDate,
          destaque: d as "d1" | "d2" | "d3" | "um",
          platform: "instagram",
          noVideo: isNoVideoEdition(editionDir), // #15025
        });
      } catch (e: any) {
        console.error(`SKIP instagram/${d}: schedule_error: ${e.message}`);
        const entry: PostEntry = {
          platform: "instagram",
          destaque: d,
          url: null,
          status: "failed",
          scheduled_at: null,
          reason: `schedule_error: ${e.message}`,
        };
        tagAndAppend(entry);
        results.push(entry);
        continue;
      }

      try {
        // #14010 — chave fixa por edição/canal/destaque: o retry do POST e o
        // re-run da Etapa 5 caem na mesma entry, e a falha ambígua consulta a
        // fila antes de gravar `failed` (sem isso, dois posts públicos).
        const idempotencyKey = dailyWorkerQueueIdempotencyKey("instagram", editionDate, d, { isTest, editionDir });
        const response = await enqueueDailyWorkerPost(workerUrl, workerToken, {
          idempotency_key: idempotencyKey,
          text: caption,
          // Reels não leva imagem: o Worker recusa os dois juntos (validateReelsFields).
          ...(single && { media_type: "REELS" as const, video_url: single.url, cover_url: single.cover }),
          image_url: single ? null : imageUrl,
          // #6005 Parte B — omitido (undefined) quando não há carrossel,
          // preservando o payload de sempre; presente (array 2-10) faz o
          // Worker despachar pro caminho `fireInstagramCarousel` (#4153).
          ...(!single && imageUrls.length > 1 && { image_urls: imageUrls }),
          ...(animated && { carousel_media: narrative!.media }), // #16273
          scheduled_at: scheduledIso,
          destaque: d,
          channel: "instagram",
          // #11724: o Worker comenta o permalink logo depois do media_publish (fail-soft lá).
          ...(umReady?.firstComment && { first_comment: umReady.firstComment }),
        }, { logPrefix: "publish-instagram" });
        // #14300 — `--retry` sobre chave já disparada: o 409 `already_fired`
        // não enfileirou nada; gravar `scheduled` diria que o post vai sair.
        if (isRetryOverFiredKey(response, retryIds?.has(d) ?? false)) {
          const failure = workerRetryAlreadyFiredFailure(idempotencyKey, response.key);
          console.error(`SEND_UNKNOWN instagram/${d}: ${failure.reason}`);
          const entry: PostEntry = { platform: "instagram", destaque: d, url: null, scheduled_at: null, ...failure };
          tagAndAppend(entry);
          results.push(entry);
        } else {
          const entry: PostEntry = {
            platform: "instagram",
            destaque: d,
            url: null,
            status: "scheduled",
            scheduled_at: scheduledIso,
            worker_queue_key: response.key,
            // #16273: lido pelo rodízio de formatos (`carrossel-rodizio.ts medir`).
            ...(!umReady && imageUrls.length > 1 && { carousel_format: single ? "video" : animated ? "animado" : narrative ? "desenho" : "atual" }),
            ...(animated && { carousel_requested: "animado" }), // #16273: o pedido; se saiu parado, o Worker registra em /video-fallbacks
            ...(umReady?.firstComment && { first_comment_queued: true }), // #11724
          };
          tagAndAppend(entry);
          results.push(entry);
          console.log(`OK instagram/${d} — scheduled at ${scheduledIso} (worker_queue_key=${response.key})`);
        }
      } catch (e: any) {
        // #14243: 409 `send_unknown` (disparo anterior ambíguo) é estado
        // desconhecido, nunca `failed`: o post pode estar no ar.
        const failure = dailyWorkerEnqueueFailure(e);
        console.error(`${failure.status === "send_unknown" ? "SEND_UNKNOWN" : "FAILED"} instagram/${d}: ${failure.reason}`);
        const entry: PostEntry = {
          platform: "instagram",
          destaque: d,
          url: null,
          scheduled_at: null,
          ...failure,
        };
        tagAndAppend(entry);
        results.push(entry);
      }
      continue; // não cai no fluxo de publicação imediata abaixo
    }

    // Publicar com retry (#14132): o container pode ser recriado, mas o
    // /media_publish só se repete sobre o MESMO container, e depois de uma
    // falha o estado vem do status_code do container, nunca de uma nova
    // publicação (ver scripts/lib/instagram-immediate-publish.ts).
    console.log(`Publishing instagram/${d}...`);
    const outcome = await publishInstagramImmediate({
      label: `instagram/${d}`,
      // #6005 Parte B — single-image ou carrossel, conforme imageUrls.length.
      createContainer: () => createPostContainer(igUserId, accessToken, imageUrls, caption, apiVersion),
      publishContainer: (containerId) => publishMediaContainer(igUserId, accessToken, containerId, apiVersion),
      containerStatus: (containerId) =>
        fetchInstagramContainerStatus({ apiBase: INSTAGRAM_API_BASE, apiVersion, containerId, accessToken }),
      findPublishedMedia: () =>
        findRecentInstagramMediaByCaption({ apiBase: INSTAGRAM_API_BASE, apiVersion, igUserId, accessToken, caption }),
      sleep: isTest ? async () => {} : undefined,
    });

    if (outcome.kind === "published") {
      const mediaId = outcome.mediaId;
      if (mediaId) console.log(`  Publicado: ${mediaId}`);
      // O media_id NÃO é o shortcode da URL pública — buscar o permalink real.
      // Se falhar, registramos url: null em vez de um link 404.
      const postUrl = mediaId ? await fetchPermalink(mediaId, accessToken, apiVersion) : null;
      const entry: PostEntry = {
        platform: "instagram",
        destaque: d,
        url: postUrl,
        status: "published",
        scheduled_at: null,
        ...(mediaId && { ig_media_id: mediaId }),
        ig_container_id: outcome.containerId,
        ...(outcome.recovered && { recovered: outcome.recovered }), // #14132
      };
      // #11724: comentário com o permalink no 4º post. Fail-soft — o post já
      // saiu; falha fica registrada na entry e no log, nunca derruba o canal.
      if (umReady?.firstComment) {
        const comment = mediaId
          ? await postInstagramComment(mediaId, umReady.firstComment, accessToken, apiVersion)
          : { ok: false as const, reason: "comentário não enviado: media_id não localizado (#14132)" };
        if (comment.ok) {
          entry.ig_first_comment_id = comment.id;
        } else {
          entry.first_comment_error = comment.reason;
          console.warn(`WARN instagram/${d}: post publicado, ${comment.reason} (#11724)`);
        }
      }

      tagAndAppend(entry);
      results.push(entry);
      console.log(`OK instagram/${d} — published — ${postUrl ?? (mediaId ? `(media_id ${mediaId})` : `(container ${outcome.containerId})`)}`);
    } else {
      // #14132: `failed` só quando nada foi publicado (provado); `send_unknown`
      // quando o post pode ter saído — a retomada pula este, refaz aquele.
      const entry: PostEntry = {
        platform: "instagram",
        destaque: d,
        url: null,
        status: outcome.kind,
        scheduled_at: null,
        reason: outcome.reason,
        ...(outcome.containerId && { ig_container_id: outcome.containerId }),
      };
      if (outcome.kind === "send_unknown") {
        console.error(`SEND_UNKNOWN instagram/${d}: ${outcome.reason}`);
        console.warn(sendUnknownInstagramHint(d));
      }
      tagAndAppend(entry);
      results.push(entry);
    }
  }

  // Summary. `skipped` conta entradas pré-existentes puladas via skipExisting
  // (já publicadas em rodada anterior) — rastreado por skippedCount, não derivado
  // de status (published cobre both new + skipped, então não dá pra distinguir
  // pós-fato).
  const summary = summarizeInstagramResults(results, skippedCount);

  // #10305 (self-review #10417 finding 3): registro do teste rotativo gravado pelo próprio
  // agendamento, não só pelo passo 5c-3d do playbook. Idempotente entre os 4 publicadores; nunca lança.
  // #10427: `um` só entra no registro se este publicador o agendou.
  if (doSchedule) recordDailyRotationFailSoft(ROOT, editionDate, { useMelhorScheduled: useMelhorScheduledIn(results), d3Scheduled: destaqueScheduledIn(results, "d3") });
  console.log(JSON.stringify({ out_path: publishedPath, summary, posts: results, use_melhor: useMelhorSummary }, null, 2));
}

if (isMainModule(import.meta.url)) {
  // #9911: grava process.exitCode em vez de process.exit — no Windows (Node 24) o exit logo após um fetch sai 127.
  runCli(main, { onError: (e) => console.error("Fatal error:", e) });
}
