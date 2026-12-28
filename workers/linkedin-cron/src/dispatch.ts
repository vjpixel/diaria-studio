import type { Env, QueueEntry, WebhookTarget, QueueAction, ReelsContainerRef, CarouselMediaItem } from "./index";
import { FETCH_TIMEOUT_MS, CAROUSEL_MAX_ITEMS, LINKEDIN_DOCUMENT_MAX_BYTES } from "./index";
import { isUnsupportedCommentTarget, isPageApiAction } from "./guards";
import { defaultLinkedInApiVersion } from "./linkedin-api-version";
import { META_GRAPH_VERSION } from "../../../scripts/lib/shared/meta-graph.ts"; // #14124

// ── Dispatch compartilhado entre fire.ts (cron) e durable-object.ts (alarm) ──
//
// (#3817) Antes desta extração, a lógica de "disparar o webhook e interpretar
// o resultado" vivia duplicada em fire.ts e durable-object.ts — cada um com
// sua própria cópia do fetch + interpretação de erro. Ao adicionar o canal
// Instagram, duplicar o branch de novo (2 cópias de fireInstagram) repetiria
// o mesmo problema. fireQueueEntry() é chamado por AMBOS os caminhos — cada
// caller só resolve o `FireConfig` a partir do seu próprio contexto (env do
// Worker no cron; payload persistido no DO storage no alarm) e delega a
// decisão "linkedin vs instagram" + o fetch em si pra cá.
//
// A MECÂNICA de mover pra DLQ/incrementar retry continua local a cada
// caller (fire.ts tem acesso a KV; durable-object.ts só libera o claim e
// deixa o cron aplicar o mesmo guard puro na próxima rodada — mesmo padrão
// já usado por isUnsupportedCommentTarget, ver guards.ts).

export interface InstagramCreds {
  igUserId: string;
  accessToken: string;
  apiVersion: string;
}

// #3944 Parte B
export interface ThreadsCreds {
  userId: string;
  accessToken: string;
  apiVersion: string;
}

/**
 * #8052 — credenciais da API DIRETA do LinkedIn (Images API + Posts API),
 * usadas só pelo caminho carrossel (`fireLinkedInCarousel`). O post
 * single-image continua indo pelo webhook Make (`fireLinkedIn`) — estas
 * credenciais NÃO substituem `MAKE_WEBHOOK_URL`, só habilitam o caminho
 * novo quando a entry carrega `image_urls` com mais de 1 item (ver #8050,
 * que documentou o gap, e #8052, que decide resolvê-lo via API direta em
 * vez de módulo multi-imagem no Make).
 */
export interface LinkedInCreds {
  accessToken: string;
  /** URN do autor do post — página da empresa (`urn:li:organization:{id}`)
   * ou perfil pessoal (`urn:li:person:{id}`). Mesmo URN serve de `owner` no
   * upload de imagem (Images API) e de `author` no post (Posts API). */
  authorUrn: string;
  /** Header `LinkedIn-Version` (formato YYYYMM) exigido por toda chamada às
   * APIs REST versionadas do LinkedIn (Images API + Posts API). */
  apiVersion: string;
}

/** Credenciais/URLs resolvidas pelo caller (fire.ts via env; durable-object.ts via DO payload). */
export interface FireConfig {
  webhookUrl: string;
  pixelWebhookUrl?: string;
  /** #3903 — MAKE_WEBHOOK_API_KEY, enviado como header `x-make-apikey` em todo
   * POST ao webhook Make (diaria ou pixel). Obrigatória (#16388): undefined =
   * a entry vai pra DLQ sem POST. */
  apiKey?: string;
  instagram?: InstagramCreds;
  /** #10823 — 2ª conta do Instagram (vinculada à página VJ pixel), usada por
   * entries com `ig_account: "vjpixel"`. */
  instagramVjpixel?: InstagramCreds;
  threads?: ThreadsCreds;
  /** #8052 — credenciais da API direta do LinkedIn, só pro caminho carrossel. */
  linkedin?: LinkedInCreds;
  /** #10823 — intervalo entre polls do container de Reels (ms). Só os testes
   * passam; produção usa `REELS_POLL_INTERVAL_MS`. */
  reelsPollIntervalMs?: number;
  /** #10856 — teto total do poll do Reels (ms). Só os testes passam;
   * produção usa `REELS_POLL_DEADLINE_MS`. */
  reelsPollDeadlineMs?: number;
  /** #14219 — teto da fase pré-publish do carrossel (IG e Threads, ms); desde o
   * #14301 vale também para a imagem única do Threads e para o documento e o
   * carrossel do LinkedIn. Só os testes passam; produção usa
   * `CAROUSEL_PREPUBLISH_DEADLINE_MS`. */
  carouselDeadlineMs?: number;
  /** #16511 — container pai do carrossel com vídeo, montado antes do horário
   * (`carousel-prep.ts`). Ausente = o disparo monta tudo na hora. */
  carouselContainer?: PreparedCarousel;
}

/** #16511 — `interrupted`: um disparo anterior começou e não registrou desfecho
 * (caiu), então o publish pode ter saído. `note`: o que travou a montagem. */
export interface PreparedCarousel {
  id?: string;
  interrupted?: boolean;
  note?: string;
}

export type DispatchMetadata = {
  postId?: string;
  containerId?: string;
  httpStatus?: number;
  /** #16273 — `code` do erro da Graph no `media_publish` recusado com 4xx. */
  publishErrorCode?: number;
  /** #16511 — `code` do erro da Graph na criação de um container do carrossel do Instagram. */
  createErrorCode?: number;
};

export type FireOutcome = (
  /** `documentFallback` (#12372 item 2): o post de DOCUMENTO falhou e o
   *  carrossel de imagens de fallback foi publicado no lugar — o caller
   *  (cron e alarm) manda o alerta, com o motivo. Ausente = disparo normal. */
  /** `videoFallback` (#16273): os vídeos do carrossel do Instagram falharam e
   *  os slides parados saíram no lugar — mesmo tratamento, alerta próprio. */
  | { status: "fired"; documentFallback?: string; videoFallback?: string }
  /** Falha transitória — caller deve incrementar retry_count (ou, no caso do
   *  DO, apenas liberar o claim pro cron tentar de novo). */
  /** `reelsContainer` (#10922): container de Reels a retomar na próxima volta
   *  — o caller grava na entry (`reels_container`). Ausente numa falha de Reels
   *  = não há container retomável (a próxima volta cria outro). */
  | { status: "failed"; reason: string; reelsContainer?: ReelsContainerRef }
  /** Falha de configuração/guard — não adianta re-tentar. Caller escreve DLQ
   *  direto (fire.ts) ou libera o claim sem postar (durable-object.ts, que
   *  não tem acesso a KV — o cron aplica o MESMO guard puro na próxima volta
   *  e escreve o DLQ). */
  | { status: "dlq"; reason: string }
  /** #11106 — resposta AMBÍGUA do passo que publica (`threads_publish`:
   *  timeout/rede, 5xx, 2xx sem `id` ou com corpo ilegível): a Meta pode ter
   *  publicado. Nunca volta à fila — nem pelo `retry_count` do cron, nem pelo
   *  release do claim do alarm (que deixaria o cron refazer). Os dois caminhos
   *  marcam o DO como disparado (o alarm não refaz) e a entry vai pra DLQ com
   *  `last_error` começando por `send_unknown:` — o editor confere o perfil. */
  | { status: "send_unknown"; reason: string }) & DispatchMetadata;

/** #11106 — prefixo do `last_error` na DLQ para envio ambíguo. */
export const SEND_UNKNOWN_PREFIX = "send_unknown:";

/**
 * Resolve o `Env` do Worker pras credenciais Instagram, com default de
 * apiVersion (#3817). Retorna `undefined` se qualquer credencial obrigatória
 * estiver ausente — chamado tanto no enqueue (pra persistir no DO payload)
 * quanto no fire (cron path, que lê direto do env).
 */
export function resolveInstagramCreds(env: Env): InstagramCreds | undefined {
  if (!env.INSTAGRAM_BUSINESS_ACCOUNT_ID || !env.INSTAGRAM_ACCESS_TOKEN) return undefined;
  return {
    igUserId: env.INSTAGRAM_BUSINESS_ACCOUNT_ID,
    accessToken: env.INSTAGRAM_ACCESS_TOKEN,
    apiVersion: env.INSTAGRAM_API_VERSION || META_GRAPH_VERSION,
  };
}

/**
 * #10823 — credenciais da 2ª conta do Instagram (a vinculada à página VJ
 * pixel, publicando com o token dessa página). Mesma versão de API da conta
 * da diar.ia.br. `undefined` se qualquer uma faltar — o enqueue recusa
 * entries `ig_account: "vjpixel"` nesse caso, e o disparo cai em DLQ.
 */
export function resolveInstagramVjpixelCreds(env: Env): InstagramCreds | undefined {
  if (!env.INSTAGRAM_VJPIXEL_ACCOUNT_ID || !env.INSTAGRAM_VJPIXEL_ACCESS_TOKEN) return undefined;
  return {
    igUserId: env.INSTAGRAM_VJPIXEL_ACCOUNT_ID,
    accessToken: env.INSTAGRAM_VJPIXEL_ACCESS_TOKEN,
    apiVersion: env.INSTAGRAM_API_VERSION || META_GRAPH_VERSION,
  };
}

/**
 * Resolve o `Env` do Worker pras credenciais Threads, com default de
 * apiVersion (#3944 Parte B). Retorna `undefined` se qualquer credencial
 * obrigatória estiver ausente — mesmo padrão de resolveInstagramCreds acima.
 */
export function resolveThreadsCreds(env: Env): ThreadsCreds | undefined {
  if (!env.THREADS_ACCESS_TOKEN || !env.THREADS_USER_ID) return undefined;
  return {
    userId: env.THREADS_USER_ID,
    accessToken: env.THREADS_ACCESS_TOKEN,
    apiVersion: env.THREADS_API_VERSION || "v1.0",
  };
}

/**
 * Resolve o `Env` do Worker pras credenciais da API direta do LinkedIn
 * (#8052), com default de apiVersion (dinâmico, #12171). Retorna `undefined` se qualquer
 * credencial obrigatória estiver ausente — mesmo padrão de
 * resolveInstagramCreds/resolveThreadsCreds acima. Ausência não afeta o
 * caminho single-image (webhook Make, `fireLinkedIn`) — só desabilita o
 * carrossel, que cai em `dlq` com motivo claro (ver `fireQueueEntry`).
 */
export function resolveLinkedInCreds(env: Env, now: Date = new Date()): LinkedInCreds | undefined {
  if (!env.LINKEDIN_ACCESS_TOKEN || !env.LINKEDIN_AUTHOR_URN) return undefined;
  return {
    accessToken: env.LINKEDIN_ACCESS_TOKEN,
    authorUrn: env.LINKEDIN_AUTHOR_URN,
    // #12171: default dinâmico (2 meses atrás), nunca uma versão pinada que
    // sai da janela de suporte. LINKEDIN_API_VERSION só sobrescreve.
    apiVersion: env.LINKEDIN_API_VERSION?.trim() || defaultLinkedInApiVersion(now),
  };
}

/**
 * Dispara o post do LinkedIn via webhook Make.com (lógica idêntica à que
 * existia inline em fire.ts/durable-object.ts antes da extração #3817).
 *
 * `apiKey` (#3903): enviado como header `x-make-apikey`. #16388: obrigatória.
 * Sem ela a entry vai pra DLQ sem nenhum `fetch` (a migração incremental acabou).
 */
async function fireLinkedIn(entry: QueueEntry, webhookUrl: string, apiKey?: string): Promise<FireOutcome> {
  const action: QueueAction = entry.action ?? "post";
  if (!apiKey) {
    return { status: "dlq", reason: "config: MAKE_WEBHOOK_API_KEY ausente no Worker; webhook do Make não chamado sem autenticação (#16388)" };
  }
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-make-apikey": apiKey,
      },
      body: JSON.stringify({
        text: entry.text,
        image_url: entry.image_url,
        scheduled_at: entry.scheduled_at,
        destaque: entry.destaque,
        action,
        ...(entry.parent_destaque !== undefined && { parent_destaque: entry.parent_destaque }),
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.ok) return { status: "fired", httpStatus: res.status, postId: res.headers.get("x-restli-id") ?? undefined };
    const body = await res.text();
    return { status: "failed", httpStatus: res.status, reason: `Make webhook HTTP ${res.status}: ${body.slice(0, 200)}` };
  } catch (e) {
    const err = e as Error;
    if (err.name === "AbortError" || err.name === "TimeoutError") {
      return { status: "failed", reason: `fetch timeout after ${FETCH_TIMEOUT_MS}ms` };
    }
    return { status: "failed", reason: `fetch failed: ${err.message}` };
  }
}

/**
 * (#4153) Resolve a lista de imagens efetiva de uma entry: `image_urls` tem
 * prioridade quando presente e não-vazia (carrossel OU single-via-lista);
 * cai pra `image_url` singular quando `image_urls` está ausente (entries
 * legadas — mesma disciplina de backward-compat do `channel` ausente,
 * #3817). Array vazio nunca é gravado pelo enqueue (handleEnqueue rejeita),
 * mas o fallback pra `image_url` cobre esse edge case defensivamente mesmo
 * assim.
 */
function resolveImageUrls(entry: QueueEntry): string[] {
  if (entry.image_urls && entry.image_urls.length > 0) return entry.image_urls;
  if (entry.image_url) return [entry.image_url];
  return [];
}

/**
 * Dispara um carrossel no LinkedIn via API DIRETA (Images API + Posts API,
 * `api.linkedin.com/rest/*`) — #8052, resolve o gap identificado no #8050
 * (`fireLinkedIn` só encaminha `image_url` singular ao Make.com, nunca leu
 * `image_urls`). Decisão do editor: API direta, sem depender de um módulo
 * multi-imagem no scenario Make (opção 2 do #8050, descartada).
 *
 * Fluxo de 2 fases da API REST do LinkedIn:
 *   1. Por imagem (N vezes, na ordem da lista):
 *      a. `POST /rest/images?action=initializeUpload` com `owner=authorUrn`
 *         → devolve `{ value: { uploadUrl, image } }` (`image` é o URN da
 *         imagem, usado no post; `uploadUrl` é uma URL pré-assinada,
 *         válida por tempo limitado).
 *      b. Buscar os BYTES da imagem hospedada (`imageUrl`, já pública —
 *         mesmo asset servido pro Instagram/Facebook/Threads) e fazer PUT
 *         pra `uploadUrl` — diferente da Graph API do Instagram/Facebook
 *         (que aceita `image_url` direto), a Images API do LinkedIn exige
 *         upload de bytes, não uma URL de origem.
 *   2. `POST /rest/posts` com `author=authorUrn`, `commentary=caption` e
 *      `content.multiImage.images[]` (1 entry por URN de imagem, na MESMA
 *      ordem em que foram enviadas) — publica direto (`lifecycleState:
 *      "PUBLISHED"`), sem rascunho intermediário.
 *
 * Falha parcial: mesma política do carrossel Instagram (`fireInstagramCarousel`)
 * — qualquer passo que falhar aborta o post inteiro, outcome "dlq", nunca
 * "failed"/retriable. Publicar um carrossel incompleto (ou reprocessar do
 * zero a cada ciclo de retry, recriando uploads já feitos) é pior que não
 * publicar. Exceção (#12372): 5xx ou timeout/rede no `POST /rest/posts` é
 * `send_unknown` — o post pode ter saído.
 *
 * Headers exigidos em toda chamada REST do LinkedIn: `Authorization: Bearer
 * {token}`, `LinkedIn-Version: {apiVersion}` (formato YYYYMM) e
 * `X-Restli-Protocol-Version: 2.0.0`.
 *
 * #14301 — a fase antes do `POST /rest/posts` (N × initializeUpload + fetch
 * dos bytes + PUT, até 30 s cada) corre sob o mesmo teto do carrossel da Meta
 * (`CAROUSEL_PREPUBLISH_DEADLINE_MS`): sem ele, 10 imagens passavam de 15 min,
 * muito acima do `CLAIM_TTL_MS` da fila, e outra volta publicava o mesmo
 * carrossel. Estourar o teto acontece antes do post (nada saiu): `dlq`.
 * `budget` vem do documento quando este carrossel é o fallback dele (o teto
 * é um só para os dois).
 */
async function fireLinkedInCarousel(
  imageUrls: string[],
  caption: string,
  creds: LinkedInCreds,
  budget: PrepublishBudget = carouselBudget(CAROUSEL_PREPUBLISH_DEADLINE_MS),
): Promise<FireOutcome> {
  // Defesa em profundidade — mesmo padrão de fireInstagramCarousel: o enqueue
  // (handleEnqueue) já barra >CAROUSEL_MAX_ITEMS, isto cobre entries
  // legacy/inseridas fora do caminho normal.
  if (imageUrls.length > CAROUSEL_MAX_ITEMS) {
    return {
      status: "dlq",
      reason: `LinkedIn carrossel: ${imageUrls.length} imagens excede o máximo de ${CAROUSEL_MAX_ITEMS} itens`,
    };
  }

  const restHeaders = {
    Authorization: `Bearer ${creds.accessToken}`,
    "Content-Type": "application/json",
    "LinkedIn-Version": creds.apiVersion,
    "X-Restli-Protocol-Version": "2.0.0",
  };

  const imageUrns: string[] = [];

  // Fase 1: por imagem — initializeUpload, buscar bytes, PUT pra uploadUrl.
  for (let i = 0; i < imageUrls.length; i++) {
    const imageUrl = imageUrls[i];

    let uploadUrl: string;
    let imageUrn: string;
    if (budget.exceeded()) {
      return { status: "dlq", reason: budget.reason(`LinkedIn carrossel: initializeUpload ${i + 1}/${imageUrls.length}`, imageUrns.length) };
    }
    try {
      const initRes = await fetch("https://api.linkedin.com/rest/images?action=initializeUpload", {
        method: "POST",
        headers: restHeaders,
        body: JSON.stringify({ initializeUploadRequest: { owner: creds.authorUrn } }),
        signal: budget.fetchSignal(),
      });
      const text = await initRes.text();
      let data: { value?: { uploadUrl?: string; image?: string }; message?: string };
      try {
        data = JSON.parse(text);
      } catch {
        return {
          status: "dlq",
          reason: `LinkedIn carrossel: initializeUpload ${i + 1}/${imageUrls.length} resposta não-JSON: HTTP ${initRes.status}: ${text.slice(0, 200)} (URNs já obtidos: ${imageUrns.length})`,
        };
      }
      if (!initRes.ok || !data.value?.uploadUrl || !data.value?.image) {
        return {
          status: "dlq",
          reason: `LinkedIn carrossel: initializeUpload ${i + 1}/${imageUrls.length} falhou: HTTP ${initRes.status}: ${data.message ?? text.slice(0, 200)} (URNs já obtidos: ${imageUrns.length})`,
        };
      }
      uploadUrl = data.value.uploadUrl;
      imageUrn = data.value.image;
    } catch (e) {
      const err = e as Error;
      const timeout = err.name === "AbortError" || err.name === "TimeoutError";
      return {
        status: "dlq",
        reason: `LinkedIn carrossel: initializeUpload ${i + 1}/${imageUrls.length} fetch ${timeout ? "timeout" : "failed"}: ${err.message} (URNs já obtidos: ${imageUrns.length})`,
      };
    }

    let imageBytes: ArrayBuffer;
    if (budget.exceeded()) {
      return { status: "dlq", reason: budget.reason(`LinkedIn carrossel: fetch da imagem ${i + 1}/${imageUrls.length}`, imageUrns.length) };
    }
    try {
      const imgRes = await fetch(imageUrl, { signal: budget.fetchSignal() });
      if (!imgRes.ok) {
        return {
          status: "dlq",
          reason: `LinkedIn carrossel: fetch da imagem ${i + 1}/${imageUrls.length} (${imageUrl}) falhou: HTTP ${imgRes.status} (URNs já obtidos: ${imageUrns.length})`,
        };
      }
      imageBytes = await imgRes.arrayBuffer();
    } catch (e) {
      const err = e as Error;
      const timeout = err.name === "AbortError" || err.name === "TimeoutError";
      return {
        status: "dlq",
        reason: `LinkedIn carrossel: fetch da imagem ${i + 1}/${imageUrls.length} (${imageUrl}) ${timeout ? "timeout" : "failed"}: ${err.message} (URNs já obtidos: ${imageUrns.length})`,
      };
    }

    if (budget.exceeded()) {
      return { status: "dlq", reason: budget.reason(`LinkedIn carrossel: upload da imagem ${i + 1}/${imageUrls.length}`, imageUrns.length) };
    }
    try {
      const putRes = await fetch(uploadUrl, {
        method: "PUT",
        headers: { Authorization: `Bearer ${creds.accessToken}` },
        body: imageBytes,
        signal: budget.fetchSignal(),
      });
      if (!putRes.ok) {
        const body = await putRes.text();
        return {
          status: "dlq",
          reason: `LinkedIn carrossel: upload da imagem ${i + 1}/${imageUrls.length} falhou: HTTP ${putRes.status}: ${body.slice(0, 200)} (URNs já obtidos: ${imageUrns.length})`,
        };
      }
    } catch (e) {
      const err = e as Error;
      const timeout = err.name === "AbortError" || err.name === "TimeoutError";
      return {
        status: "dlq",
        reason: `LinkedIn carrossel: upload da imagem ${i + 1}/${imageUrls.length} fetch ${timeout ? "timeout" : "failed"}: ${err.message} (URNs já obtidos: ${imageUrns.length})`,
      };
    }

    imageUrns.push(imageUrn);
  }

  // Fase 2: criar o post com content.multiImage.images (ordem preservada).
  if (budget.exceeded()) {
    return { status: "dlq", reason: budget.reason("LinkedIn carrossel: POST /rest/posts", imageUrns.length) };
  }
  try {
    const postRes = await fetch("https://api.linkedin.com/rest/posts", {
      method: "POST",
      headers: restHeaders,
      body: JSON.stringify({
        author: creds.authorUrn,
        commentary: escapeLinkedInCommentary(caption),
        visibility: "PUBLIC",
        distribution: {
          feedDistribution: "MAIN_FEED",
          targetEntities: [],
          thirdPartyDistributionChannels: [],
        },
        content: {
          multiImage: {
            images: imageUrns.map((id) => ({ id })),
          },
        },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (postRes.status === 201 || postRes.ok) return { status: "fired", httpStatus: postRes.status, postId: postRes.headers.get("x-restli-id") ?? undefined };
    const body = await postRes.text();
    const why = `POST /rest/posts falhou: HTTP ${postRes.status}: ${body.slice(0, 200)} (images=${imageUrns.join(",")})`;
    // #12372 item 1 — 4xx é rejeição definitiva (nada publicado): dlq. 5xx é
    // ambíguo (o LinkedIn pode ter criado o post antes de errar): send_unknown,
    // que nenhum dos dois caminhos (cron e alarm) refaz — mesmo critério do
    // `fireLinkedInDocument`. Com `dlq`, o alarm só liberava o claim e o cron
    // refazia o disparo, podendo duplicar o post.
    if (postRes.status >= 400 && postRes.status < 500) {
      return { status: "dlq", reason: `LinkedIn carrossel: ${why}` };
    }
    return {
      status: "send_unknown",
      reason: `${SEND_UNKNOWN_PREFIX} LinkedIn carrossel: ${why} — o post pode ter saído; confira a página antes de republicar`,
    };
  } catch (e) {
    // #12372 item 1 — timeout/rede no POST que publica: o pedido pode ter
    // chegado ao LinkedIn. Ambíguo → send_unknown, nunca refeito.
    return {
      status: "send_unknown",
      reason: `${SEND_UNKNOWN_PREFIX} LinkedIn carrossel: POST /rest/posts fetch ${fetchFailure(e as Error)} (images=${imageUrns.join(",")}) — o post pode ter saído; confira a página antes de republicar`,
    };
  }
}

/**
 * Erro de um passo do documento que NÃO criou post nenhum — é o que autoriza
 * o fallback pro carrossel de imagens em `fireLinkedInDocument`.
 */
class DocumentStepError extends Error {}

function fetchFailure(err: Error): string {
  return err.name === "AbortError" || err.name === "TimeoutError" ? "timeout" : `failed: ${err.message}`;
}

/**
 * #12372 item 4 — lê o corpo parando assim que passar de `maxBytes`. Sem
 * `content-length` (ou com um header mentindo), `arrayBuffer()` carregaria o
 * corpo inteiro antes de qualquer checagem de tamanho, e o isolate do Worker
 * tem ~128 MB. Estourou o teto: cancela o stream e lança `DocumentStepError`
 * (nenhum post foi criado, o fallback do carrossel vale).
 */
async function readBodyCapped(res: Response, maxBytes: number): Promise<ArrayBuffer> {
  if (!res.body) return new ArrayBuffer(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new DocumentStepError(`PDF passou de ${maxBytes} bytes (teto do Worker) durante o download`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out.buffer;
}

/**
 * Sobe o PDF pro LinkedIn (Documents API) e devolve o URN do documento.
 * Ordem: baixa o PDF primeiro (sem efeito colateral no LinkedIn), confere
 * tamanho e assinatura `%PDF-`, depois `initializeUpload` + PUT. Toda falha
 * aqui lança `DocumentStepError` — nenhum post foi criado ainda.
 */
async function uploadLinkedInDocument(
  documentUrl: string,
  creds: LinkedInCreds,
  restHeaders: Record<string, string>,
  budget: PrepublishBudget,
): Promise<string> {
  // #14301 — teto da fase antes do post (ver `fireLinkedInDocument`).
  const checkBudget = (step: string) => {
    if (budget.exceeded()) throw new DocumentStepError(budget.reason(step, 0));
  };
  let pdfBytes: ArrayBuffer;
  checkBudget("fetch do PDF");
  try {
    const docRes = await fetch(documentUrl, { signal: budget.fetchSignal() });
    if (!docRes.ok) {
      await docRes.body?.cancel().catch(() => {});
      throw new DocumentStepError(`fetch do PDF (${documentUrl}) falhou: HTTP ${docRes.status}`);
    }
    const declared = Number(docRes.headers.get("content-length") ?? "0");
    if (declared > LINKEDIN_DOCUMENT_MAX_BYTES) {
      await docRes.body?.cancel().catch(() => {});
      throw new DocumentStepError(`PDF com ${declared} bytes excede o teto de ${LINKEDIN_DOCUMENT_MAX_BYTES} do Worker`);
    }
    pdfBytes = await readBodyCapped(docRes, LINKEDIN_DOCUMENT_MAX_BYTES);
  } catch (e) {
    if (e instanceof DocumentStepError) throw e;
    throw new DocumentStepError(`fetch do PDF (${documentUrl}) ${fetchFailure(e as Error)}`);
  }
  if (pdfBytes.byteLength === 0 || pdfBytes.byteLength > LINKEDIN_DOCUMENT_MAX_BYTES) {
    throw new DocumentStepError(`PDF com ${pdfBytes.byteLength} bytes fora do intervalo aceito (1..${LINKEDIN_DOCUMENT_MAX_BYTES})`);
  }
  // Assinatura: uma página de erro HTML servida com 200 viraria um documento
  // quebrado no feed. Conferir aqui custa 5 bytes.
  const magic = new TextDecoder().decode(new Uint8Array(pdfBytes, 0, Math.min(5, pdfBytes.byteLength)));
  if (magic !== "%PDF-") {
    throw new DocumentStepError(`conteúdo de ${documentUrl} não é PDF (começa com ${JSON.stringify(magic)})`);
  }

  let uploadUrl: string;
  let documentUrn: string;
  checkBudget("initializeUpload");
  try {
    const initRes = await fetch("https://api.linkedin.com/rest/documents?action=initializeUpload", {
      method: "POST",
      headers: restHeaders,
      body: JSON.stringify({ initializeUploadRequest: { owner: creds.authorUrn } }),
      signal: budget.fetchSignal(),
    });
    const text = await initRes.text();
    let data: { value?: { uploadUrl?: string; document?: string }; message?: string };
    try {
      data = JSON.parse(text);
    } catch {
      throw new DocumentStepError(`initializeUpload resposta não-JSON: HTTP ${initRes.status}: ${text.slice(0, 200)}`);
    }
    if (!initRes.ok || !data.value?.uploadUrl || !data.value?.document) {
      throw new DocumentStepError(`initializeUpload falhou: HTTP ${initRes.status}: ${data.message ?? text.slice(0, 200)}`);
    }
    uploadUrl = data.value.uploadUrl;
    documentUrn = data.value.document;
  } catch (e) {
    if (e instanceof DocumentStepError) throw e;
    throw new DocumentStepError(`initializeUpload fetch ${fetchFailure(e as Error)}`);
  }

  checkBudget("upload do PDF");
  try {
    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { Authorization: `Bearer ${creds.accessToken}` },
      body: pdfBytes,
      signal: budget.fetchSignal(),
    });
    if (!putRes.ok) {
      const body = await putRes.text();
      throw new DocumentStepError(`upload do PDF falhou: HTTP ${putRes.status}: ${body.slice(0, 200)} (document=${documentUrn})`);
    }
  } catch (e) {
    if (e instanceof DocumentStepError) throw e;
    throw new DocumentStepError(`upload do PDF fetch ${fetchFailure(e as Error)} (document=${documentUrn})`);
  }
  return documentUrn;
}

/**
 * Dispara um post de DOCUMENTO (PDF) no LinkedIn via API direta (#8055) — o
 * formato que o LinkedIn renderiza como visualizador paginado no feed.
 * Análogo a `fireLinkedInCarousel`: mesmos headers REST, mesma versão, mesma
 * política de outcome (`dlq`, nunca retriable — reprocessar do zero a cada
 * retry recriaria uploads).
 *
 * Fluxo: (1) baixa o PDF de `documentUrl`; (2) `POST
 * /rest/documents?action=initializeUpload` com `owner=authorUrn` → `{ value:
 * { uploadUrl, document } }`; (3) PUT dos bytes no `uploadUrl`; (4) `POST
 * /rest/posts` com `content.media = { title, id: documentUrn }`.
 *
 * Fallback (premissa do editor: nunca perder o post): se um passo ANTERIOR à
 * criação do post falhar, ou se `POST /rest/posts` responder 4xx (rejeição
 * definitiva, nada publicado), e a entry trouxer `fallbackImageUrls` com
 * mais de 1 item, publica o carrossel de imagens de sempre. 5xx/timeout do
 * `POST /rest/posts` NÃO cai no fallback — o post pode ter saído, e o
 * carrossel em cima seria duplicado: vira `send_unknown` (#11106), que
 * nenhum dos dois caminhos (cron e alarm) refaz.
 *
 * #14301 — teto de tempo: o download do PDF, o initializeUpload e o PUT (até
 * 30 s cada) e, no fallback, a fase de upload do carrossel inteira correm sob
 * UM só orçamento (`CAROUSEL_PREPUBLISH_DEADLINE_MS`). Somados aos dois
 * `POST /rest/posts` possíveis (documento e carrossel), o disparo fica em
 * ≤ 260 s, abaixo do `CLAIM_TTL_MS`. Estourar antes do post do documento cai
 * no fallback, que já encontra o teto estourado e termina em `dlq` sem
 * publicar nada.
 */
async function fireLinkedInDocument(
  documentUrl: string,
  title: string,
  caption: string,
  creds: LinkedInCreds,
  fallbackImageUrls: string[],
  deadlineMs: number = CAROUSEL_PREPUBLISH_DEADLINE_MS,
): Promise<FireOutcome> {
  const budget = carouselBudget(deadlineMs);
  const restHeaders = {
    Authorization: `Bearer ${creds.accessToken}`,
    "Content-Type": "application/json",
    "LinkedIn-Version": creds.apiVersion,
    "X-Restli-Protocol-Version": "2.0.0",
  };

  const fallback = async (why: string): Promise<FireOutcome> => {
    if (fallbackImageUrls.length <= 1) {
      return { status: "dlq", reason: `LinkedIn documento: ${why} (sem carrossel de fallback)` };
    }
    console.warn(`[dispatch] LinkedIn documento: ${why} — fallback: carrossel de ${fallbackImageUrls.length} imagens`);
    const outcome = await fireLinkedInCarousel(fallbackImageUrls, caption, creds, budget);
    // #12372 item 2 — o fallback publicou, mas o documento não: o caller
    // alarma (`documentFallback`), senão um motivo recorrente fica invisível.
    if (outcome.status === "fired") return { ...outcome, documentFallback: `LinkedIn documento: ${why}` };
    // #12372 item 1 — POST do carrossel ambíguo: preservar `send_unknown`
    // (virar `dlq` aqui deixaria o alarm liberar o claim e o cron refazer).
    if (outcome.status === "send_unknown") {
      return {
        status: "send_unknown",
        reason: `${SEND_UNKNOWN_PREFIX} LinkedIn documento: ${why}; fallback carrossel: ${outcome.reason.replace(SEND_UNKNOWN_PREFIX, "").trim()}`,
      };
    }
    return { status: "dlq", reason: `LinkedIn documento: ${why}; fallback carrossel também falhou: ${outcome.reason}` };
  };

  let documentUrn: string;
  try {
    documentUrn = await uploadLinkedInDocument(documentUrl, creds, restHeaders, budget);
  } catch (e) {
    return fallback((e as Error).message);
  }
  if (budget.exceeded()) return fallback(budget.reason("POST /rest/posts", 0));

  let postRes: Response;
  try {
    postRes = await fetch("https://api.linkedin.com/rest/posts", {
      method: "POST",
      headers: restHeaders,
      body: JSON.stringify({
        author: creds.authorUrn,
        commentary: escapeLinkedInCommentary(caption),
        visibility: "PUBLIC",
        distribution: {
          feedDistribution: "MAIN_FEED",
          targetEntities: [],
          thirdPartyDistributionChannels: [],
        },
        content: {
          media: { title, id: documentUrn },
        },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    return {
      status: "send_unknown",
      reason: `${SEND_UNKNOWN_PREFIX} LinkedIn documento: POST /rest/posts fetch ${fetchFailure(e as Error)} (document=${documentUrn}) — o post pode ter saído; confira a página antes de republicar`,
    };
  }
  if (postRes.ok) return { status: "fired", httpStatus: postRes.status, postId: postRes.headers.get("x-restli-id") ?? undefined };
  const body = await postRes.text();
  const why = `POST /rest/posts falhou: HTTP ${postRes.status}: ${body.slice(0, 200)} (document=${documentUrn})`;
  if (postRes.status >= 400 && postRes.status < 500) return fallback(why);
  return {
    status: "send_unknown",
    reason: `${SEND_UNKNOWN_PREFIX} LinkedIn documento: ${why} — o post pode ter saído; confira a página antes de republicar`,
  };
}

// ── Repost e comentário como página (#11121, #10983) ─────────────────────

function linkedInRestHeaders(creds: LinkedInCreds): Record<string, string> {
  return {
    Authorization: `Bearer ${creds.accessToken}`,
    "Content-Type": "application/json",
    "LinkedIn-Version": creds.apiVersion,
    "X-Restli-Protocol-Version": "2.0.0",
  };
}

/**
 * #13101 — headers do endpoint legado `/v2` (comentário da página): mesmos do
 * `/rest`, SEM `LinkedIn-Version`. O `/rest/socialActions` exige o produto
 * Community Management API, que o app da página não tem.
 */
function linkedInV2Headers(creds: LinkedInCreds): Record<string, string> {
  return {
    Authorization: `Bearer ${creds.accessToken}`,
    "Content-Type": "application/json",
    "X-Restli-Protocol-Version": "2.0.0",
  };
}

/** #13101 — base do comentário da página (ver `linkedInV2Headers`). */
export const LINKEDIN_PAGE_COMMENT_BASE = "https://api.linkedin.com/v2/socialActions";

/** #13101 — aviso anexado ao `send_unknown` de um 5xx do comentário pelo `/v2`. */
export const V2_COMMENT_5XX_HINT =
  "o /v2 devolve 500 também para corpo inválido; se o post não tiver o comentário, foi rejeição, não falha de rede";

/**
 * Classifica a resposta de um POST que CRIA algo no LinkedIn (post de repost,
 * comentário): 2xx = `fired`; 4xx = rejeição definitiva, nada criado = `dlq`;
 * 5xx = ambíguo (pode ter criado) = `send_unknown`, que nenhum caminho refaz
 * (#11106, mesmo critério de `fireLinkedInCarousel`, #12372).
 */
async function classifyLinkedInCreate(res: Response, label: string): Promise<FireOutcome> {
  if (res.ok) return { status: "fired", httpStatus: res.status, postId: res.headers.get("x-restli-id") ?? undefined };
  const body = await res.text();
  const why = `${label}: HTTP ${res.status}: ${body.slice(0, 200)}`;
  if (res.status >= 400 && res.status < 500) return { status: "dlq", reason: why };
  return {
    status: "send_unknown",
    reason: `${SEND_UNKNOWN_PREFIX} ${why} — pode ter saído; confira a página antes de refazer`,
  };
}

/**
 * #15603: `commentary` da Posts API usa o "little text format"; caracteres
 * reservados sem escape truncam o texto no primeiro ocorrido (ex.: `1)`).
 * Hashtag `#Palavra` vira `{hashtag|\#|Palavra}`; tag sem letra (`#1`) só
 * ganha `\#` (#15654); demais reservados ganham `\`.
 * Idempotente: `\X` já escapado e `{hashtag|...}` pronto passam intactos.
 */
export function escapeLinkedInCommentary(text: string): string {
  const reserved = "()[]{}<>@|*_~\\#";
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && i + 1 < text.length && reserved.includes(text[i + 1])) {
      out += c + text[++i];
      continue;
    }
    if (c === "{") {
      const m = /^\{hashtag\|\\#\|[^{}|]*\}/.exec(text.slice(i));
      if (m) { out += m[0]; i += m[0].length - 1; continue; }
    }
    if (c === "#") {
      const m = /^#([\p{L}\p{N}_]+)/u.exec(text.slice(i));
      // #15654: tag sem nenhuma letra (`#1`, `#2026`) não é hashtag no LinkedIn
      // e não vira template (mesma regra de `toLittleText`, #15648): cai no
      // escape `\#` abaixo e os dígitos seguem como texto.
      if (m && /\p{L}/u.test(m[1]) && (i === 0 || !/[\p{L}\p{N}_]/u.test(text[i - 1]))) {
        out += `{hashtag|\\#|${m[1]}}`; i += m[0].length - 1; continue;
      }
    }
    out += reserved.includes(c) ? "\\" + c : c;
  }
  return out;
}

/**
 * #11121 — a página reposta um post existente (o vídeo vertical do perfil do
 * editor). Posts API: `POST /rest/posts` com `author` = página e
 * `reshareContext.parent` = URN do post original; `commentary` é o texto da
 * entry (vazio = repost sem comentário, o que o editor fazia à mão).
 */
async function fireLinkedInRepost(targetUrn: string, commentary: string, creds: LinkedInCreds): Promise<FireOutcome> {
  try {
    const res = await fetch("https://api.linkedin.com/rest/posts", {
      method: "POST",
      headers: linkedInRestHeaders(creds),
      body: JSON.stringify({
        author: creds.authorUrn,
        commentary: escapeLinkedInCommentary(commentary),
        visibility: "PUBLIC",
        distribution: {
          feedDistribution: "MAIN_FEED",
          targetEntities: [],
          thirdPartyDistributionChannels: [],
        },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false,
        reshareContext: { parent: targetUrn },
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    return classifyLinkedInCreate(res, `LinkedIn repost de ${targetUrn}: POST /rest/posts`);
  } catch (e) {
    return {
      status: "send_unknown",
      reason: `${SEND_UNKNOWN_PREFIX} LinkedIn repost de ${targetUrn}: POST /rest/posts fetch ${fetchFailure(e as Error)} — o repost pode ter saído; confira a página antes de refazer`,
    };
  }
}

/**
 * #10983 — janela, em torno de `parent_scheduled_at`, em que o post da página é
 * procurado. 60 min depois (não 3 h, review do PR #12407): os posts da rotação
 * da página ficam a ~2 h uns dos outros, e uma janela larga deixava o
 * comentário cair em OUTRO post quando o do D1 falhou ou não existe.
 */
export const PAGE_POST_LOOKUP_BEFORE_MS = 10 * 60 * 1000;
export const PAGE_POST_LOOKUP_AFTER_MS = 60 * 60 * 1000;
/** #10983 — quantos posts recentes da página a busca lê (finder `author`). */
export const PAGE_POST_LOOKUP_COUNT = 20;
/** #10983 — teto do `parent_text_hint` (validado no enqueue). */
export const PAGE_POST_TEXT_HINT_MAX = 300;

export type PagePostLookup =
  | { kind: "found"; urn: string }
  /** Nenhum post na janela: o webhook Make pode ainda não ter publicado — retentável. */
  | { kind: "not_found"; reason: string }
  /** Resposta que não adianta repetir (401/403/400): credencial ou escopo. */
  | { kind: "rejected"; reason: string }
  | { kind: "error"; reason: string };

/**
 * Normaliza texto pra comparar o trecho do D1 com o `commentary` do post: a
 * Posts API devolve o texto em "little text format" (parênteses, `#`, `*` etc.
 * escapados com `\`) e o publisher tira o markdown — então só letras e
 * dígitos (Unicode, minúsculos, NFC) e espaço simples sobrevivem. Pura.
 */
export function normalizePostTextForMatch(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Complemento da mensagem de `not_found` quando a busca exigiu o texto do D1. */
function pagePostPickReason(textHint?: string | null): string {
  return textHint && normalizePostTextForMatch(textHint) ? " com o texto do D1" : "";
}

/**
 * Escolhe, entre os posts devolvidos pelo finder `author`, o post ORIGINAL
 * (sem `reshareContext`) publicado mais perto de `parentAtMs`, dentro da
 * janela [parent − 10 min, parent + 60 min]. Com `textHint` (abertura do D1),
 * o post também precisa conter esse trecho no `commentary` — sem post que
 * case, `null` (o caller não comenta: retenta e depois DLQ, nunca comenta no
 * post errado). Pura (exportada pro teste).
 */
export function pickPagePostNear(elements: unknown, parentAtMs: number, textHint?: string | null): string | null {
  if (!Array.isArray(elements)) return null;
  const hint = textHint ? normalizePostTextForMatch(textHint) : "";
  let best: { urn: string; dist: number } | null = null;
  for (const raw of elements as Array<Record<string, unknown>>) {
    if (!raw || typeof raw !== "object") continue;
    const urn = typeof raw.id === "string" ? raw.id : null;
    if (!urn || !/^urn:li:(share|ugcPost):\d+$/.test(urn)) continue;
    if (raw.reshareContext) continue; // repost da página não é o post do D1
    if (raw.lifecycleState !== undefined && raw.lifecycleState !== "PUBLISHED") continue;
    const at = typeof raw.publishedAt === "number" ? raw.publishedAt : typeof raw.createdAt === "number" ? raw.createdAt : NaN;
    if (!Number.isFinite(at)) continue;
    if (at < parentAtMs - PAGE_POST_LOOKUP_BEFORE_MS || at > parentAtMs + PAGE_POST_LOOKUP_AFTER_MS) continue;
    if (hint) {
      const commentary = typeof raw.commentary === "string" ? normalizePostTextForMatch(raw.commentary) : "";
      if (!commentary.includes(hint)) continue; // outro post da página na mesma janela
    }
    const dist = Math.abs(at - parentAtMs);
    if (!best || dist < best.dist) best = { urn, dist };
  }
  return best?.urn ?? null;
}

/**
 * #10983 — acha a URN do post da página agendado em `parentScheduledAt`. O
 * post do D1 sai pelo webhook Make, que não devolve a URN; a Posts API lista
 * os posts recentes do autor (`GET /rest/posts?q=author`, finder, exige
 * `r_organization_social`, pedido junto com o `w_organization_social` no #8055).
 */
export async function findPagePostNear(
  parentScheduledAt: string,
  creds: LinkedInCreds,
  textHint?: string | null,
): Promise<PagePostLookup> {
  const parentAtMs = Date.parse(parentScheduledAt);
  if (!Number.isFinite(parentAtMs)) return { kind: "rejected", reason: `parent_scheduled_at inválido: ${parentScheduledAt}` };
  const url =
    `https://api.linkedin.com/rest/posts?author=${encodeURIComponent(creds.authorUrn)}` +
    `&q=author&count=${PAGE_POST_LOOKUP_COUNT}&sortBy=CREATED`;
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { ...linkedInRestHeaders(creds), "X-RestLi-Method": "FINDER" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) {
      const reason = `GET /rest/posts?q=author: HTTP ${res.status}: ${text.slice(0, 200)}`;
      return res.status >= 400 && res.status < 500 && res.status !== 429 ? { kind: "rejected", reason } : { kind: "error", reason };
    }
    let data: { elements?: unknown };
    try {
      data = JSON.parse(text);
    } catch {
      return { kind: "error", reason: `GET /rest/posts?q=author: resposta não-JSON: ${text.slice(0, 200)}` };
    }
    const urn = pickPagePostNear(data.elements, parentAtMs, textHint);
    if (urn) return { kind: "found", urn };
    return {
      kind: "not_found",
      reason: `nenhum post da página${pagePostPickReason(textHint)} entre ${new Date(parentAtMs - PAGE_POST_LOOKUP_BEFORE_MS).toISOString()} e ${new Date(parentAtMs + PAGE_POST_LOOKUP_AFTER_MS).toISOString()} nos ${PAGE_POST_LOOKUP_COUNT} mais recentes`,
    };
  } catch (e) {
    return { kind: "error", reason: `GET /rest/posts?q=author fetch ${fetchFailure(e as Error)}` };
  }
}

/**
 * #10983 — comentário da PÁGINA num post da página (o link do vídeo no 1º
 * comentário do D1). Alvo: `target_post_urn` explícito ou, sem ele, o post
 * achado por `findPagePostNear(parent_scheduled_at, parent_text_hint)`. Post ainda não achado =
 * `failed` (retentável: o cron re-tenta até `MAX_RETRIES`, depois DLQ).
 * Comentário: `POST /v2/socialActions/{urn}/comments` com `actor` = página.
 *
 * #13101 — endpoint LEGADO `/v2`, não o `/rest` versionado: o app da página
 * não tem o produto Community Management API, e o `/rest/socialActions` exige
 * esse produto (403 `partnerApiSocialActions.CREATE.20260901`, medido em
 * 17/11/2026; nenhum comentário saiu de 07/11 a 17/11). O mesmo token passa
 * na permissão do `/v2` (GET 200; POST com corpo inválido devolve 500, não
 * 403). Por isso sem `LinkedIn-Version`: o header é do `/rest`.
 */
async function fireLinkedInPageComment(entry: QueueEntry, creds: LinkedInCreds): Promise<FireOutcome> {
  let target = entry.target_post_urn ?? null;
  if (!target) {
    const lookup = await findPagePostNear(entry.parent_scheduled_at ?? "", creds, entry.parent_text_hint);
    if (lookup.kind === "rejected") return { status: "dlq", reason: `LinkedIn comentário da página: ${lookup.reason}` };
    if (lookup.kind !== "found") return { status: "failed", reason: `LinkedIn comentário da página: ${lookup.reason}` };
    target = lookup.urn;
  }
  try {
    const res = await fetch(`${LINKEDIN_PAGE_COMMENT_BASE}/${encodeURIComponent(target)}/comments`, {
      method: "POST",
      headers: linkedInV2Headers(creds),
      body: JSON.stringify({ actor: creds.authorUrn, object: target, message: { text: entry.text } }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const out = await classifyLinkedInCreate(res, `LinkedIn comentário da página em ${target}: POST /v2/socialActions/comments`);
    // #13101 — o /v2 devolve 500 até para corpo inválido (medido em 17/11), então
    // o 5xx daqui é ambíguo de verdade: segue send_unknown, mas a razão avisa.
    if (out.status === "send_unknown" && res.status >= 500) {
      return { ...out, reason: `${out.reason}; ${V2_COMMENT_5XX_HINT}` };
    }
    return out;
  } catch (e) {
    return {
      status: "send_unknown",
      reason: `${SEND_UNKNOWN_PREFIX} LinkedIn comentário da página em ${target}: POST /v2/socialActions/comments fetch ${fetchFailure(e as Error)} — o comentário pode ter saído; confira o post antes de refazer`,
    };
  }
}

/**
 * Dispara o post do Instagram via Graph API direta (#3817 — sem Make, a API
 * do Instagram é aberta e o Make não agregaria nada, só herdaria limitações
 * de conector). Ponto de entrada único do canal Instagram — despacha pro
 * caminho single-image (#3817, inalterado) ou carrossel (#4153) conforme a
 * contagem de imagens resolvida por `resolveImageUrls`.
 */
async function fireInstagram(
  entry: QueueEntry,
  creds: InstagramCreds,
  reelsPollIntervalMs?: number,
  reelsPollDeadlineMs?: number,
  carouselDeadlineMs?: number,
  carouselContainer?: PreparedCarousel,
): Promise<FireOutcome> {
  if (entry.media_type === "REELS") {
    return fireInstagramReels(
      entry,
      creds,
      reelsPollIntervalMs ?? REELS_POLL_INTERVAL_MS,
      reelsPollDeadlineMs ?? REELS_POLL_DEADLINE_MS,
    );
  }
  const images = resolveImageUrls(entry);
  if (images.length === 0) {
    return { status: "dlq", reason: "image_url ausente — Instagram Graph API exige imagem" };
  }
  if (images.length === 1) {
    return fireInstagramSingle(images[0], entry.text, creds, entry.first_comment);
  }
  if (entry.carousel_media && entry.carousel_media.length > 1) {
    return fireInstagramMediaCarousel(entry.carousel_media, images, entry.text, creds, entry.first_comment, carouselDeadlineMs, carouselContainer);
  }
  return fireInstagramCarousel(images, entry.text, creds, entry.first_comment, carouselBudget(carouselDeadlineMs ?? CAROUSEL_PREPUBLISH_DEADLINE_MS));
}

/**
 * #11724 — publica `message` como comentário no post recém-publicado
 * (`POST /{ig-media-id}/comments`). Hoje: o permalink da edição no 4º post
 * (USE MELHOR). Exige a permissão de comentário no token do Worker
 * (`instagram_manage_comments`, fluxo Facebook Login de `graph.facebook.com`).
 * Não fixa (a Graph API não tem endpoint para isso).
 *
 * Fail-soft: NUNCA lança e nunca muda o outcome do disparo — o post já saiu,
 * e refazer o disparo por causa do comentário duplicaria o post. Falha vira
 * `console.warn` (Workers Logs). Devolve o motivo (ou `null` no sucesso) pra
 * teste.
 */
export async function postInstagramFirstComment(
  base: string,
  mediaId: string,
  message: string,
  creds: InstagramCreds,
): Promise<string | null> {
  let reason: string | null = null;
  try {
    const res = await fetch(`${base}/${mediaId}/comments`, {
      method: "POST",
      // Token no header Authorization, nunca na query string (#7779).
      headers: { Authorization: `Bearer ${creds.accessToken}` },
      body: new URLSearchParams({ message }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const text = await res.text();
    let data: { id?: string; error?: { message?: string } } = {};
    try {
      data = JSON.parse(text);
    } catch {
      reason = `resposta não-JSON HTTP ${res.status}: ${text.slice(0, 200)}`;
    }
    if (reason === null && (!res.ok || data.error)) {
      reason = `HTTP ${res.status}: ${data.error?.message ?? text.slice(0, 200)}`;
    } else if (reason === null && !data.id) {
      reason = `resposta sem id: ${text.slice(0, 200)}`;
    }
  } catch (e) {
    reason = `fetch falhou: ${(e as Error).message}`;
  }
  if (reason !== null) {
    console.warn(`[instagram] #11724: post ${mediaId} publicado, mas o comentário com o link falhou — ${reason}`);
  }
  return reason;
}

/**
 * #11750 — permissões que autorizam `POST /{ig-media-id}/comments`. Mesma
 * lista de `INSTAGRAM_COMMENT_PERMISSIONS` em `scripts/publish-instagram.ts`
 * (o Worker não importa de `scripts/`): Facebook Login usa
 * `instagram_manage_comments`, Instagram Login usaria
 * `instagram_business_manage_comments`. Qualquer uma basta.
 */
export const INSTAGRAM_COMMENT_PERMISSIONS: readonly string[] = [
  "instagram_manage_comments",
  "instagram_business_manage_comments",
];

export type InstagramCommentScope = { ok: true; granted: boolean } | { ok: false; reason: string };

/**
 * #11750 — sonda (só leitura, `GET /me/permissions`) se o token DO WORKER
 * pode comentar. É o token que publica o 1º comentário no `--schedule`, e
 * pode ter escopo diferente do `.env` local. NUNCA lança: falha de rede,
 * HTTP de erro ou JSON inválido voltam como `{ ok: false, reason }` — o
 * publish trata como "sem prova do escopo" (linha da bio, sem comentário).
 */
export async function probeInstagramCommentScope(creds: InstagramCreds): Promise<InstagramCommentScope> {
  try {
    const res = await fetch(`https://graph.facebook.com/${creds.apiVersion}/me/permissions`, {
      method: "GET",
      // Token no header Authorization, nunca na query string (#7779).
      headers: { Authorization: `Bearer ${creds.accessToken}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const text = await res.text();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, reason: `permissões: resposta não-JSON HTTP ${res.status}` };
    }
    const apiError = (data as { error?: { message?: unknown } } | null)?.error;
    if (!res.ok || apiError) {
      const msg = typeof apiError?.message === "string" ? apiError.message : `HTTP ${res.status}`;
      return { ok: false, reason: `permissões: ${msg}` };
    }
    const list = (data as { data?: unknown } | null)?.data;
    // Formato inesperado = sem prova do escopo (fail-closed).
    const granted =
      Array.isArray(list) &&
      list.some((p) => {
        if (!p || typeof p !== "object") return false;
        const { permission, status } = p as { permission?: unknown; status?: unknown };
        return typeof permission === "string" && INSTAGRAM_COMMENT_PERMISSIONS.includes(permission) && status === "granted";
      });
    return { ok: true, granted };
  } catch (e) {
    return { ok: false, reason: `permissões: fetch falhou: ${(e as Error).message}` };
  }
}

/**
 * Sequência de 2 passos (idêntica a scripts/publish-instagram.ts):
 *   (1) POST /{ig-user-id}/media          → cria media container
 *   (2) POST /{ig-user-id}/media_publish   → publica o container
 *
 * O container expira em 24h — por isso os 2 passos rodam INTEIROS no momento
 * do disparo (nunca no momento do agendamento). Entre os 2 passos, faz um
 * poll best-effort e limitado do `status_code` do container (imagem única
 * normalmente fica FINISHED de imediato; o poll é só uma rede de segurança
 * contra o raro IN_PROGRESS — nunca bloqueia mais que ~3s).
 *
 * (#4153) Extraída de `fireInstagram` sem alteração de lógica — só passou a
 * receber `imageUrl`/`caption` como parâmetros em vez de ler `entry.image_url`/
 * `entry.text` diretamente, pra ser reusável tanto pro caminho `image_url`
 * legado quanto pro caminho `image_urls` com 1 item só.
 */
async function fireInstagramSingle(
  imageUrl: string,
  caption: string,
  creds: InstagramCreds,
  firstComment?: string,
): Promise<FireOutcome> {
  const base = `https://graph.facebook.com/${creds.apiVersion}`;

  // Passo 1: criar media container
  let containerId: string;
  try {
    const params = new URLSearchParams({
      image_url: imageUrl,
      caption,
      access_token: creds.accessToken,
    });
    const res = await fetch(`${base}/${creds.igUserId}/media`, {
      method: "POST",
      body: params,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const text = await res.text();
    let data: { id?: string; error?: { message?: string } };
    try {
      data = JSON.parse(text);
    } catch {
      return { status: "failed", reason: `Instagram /media resposta não-JSON: HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    if (!res.ok || data.error) {
      return {
        status: "failed",
        reason: `Instagram /media HTTP ${res.status}: ${data.error?.message ?? text.slice(0, 200)}`,
      };
    }
    if (!data.id) {
      return { status: "failed", reason: `Instagram /media sem id: ${text.slice(0, 200)}` };
    }
    containerId = data.id;
  } catch (e) {
    const err = e as Error;
    const timeout = err.name === "AbortError" || err.name === "TimeoutError";
    return { status: "failed", reason: `Instagram /media fetch ${timeout ? "timeout" : "failed"}: ${err.message}` };
  }

  // Passo 1.5: poll best-effort do status_code — até 2 tentativas extras,
  // 1.5s de intervalo (nunca bloqueia mais que ~3s). Imagem única costuma
  // ficar FINISHED de imediato; isto é rede de segurança, não o caminho comum.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // Token vai no header Authorization, nunca na query string (#7779).
      const statusRes = await fetch(`${base}/${containerId}?fields=status_code`, {
        headers: { Authorization: `Bearer ${creds.accessToken}` },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (statusRes.ok) {
        const statusData = (await statusRes.json()) as { status_code?: string };
        if (statusData.status_code === "FINISHED") break;
        if (statusData.status_code === "ERROR") {
          return { status: "failed", reason: `Instagram container status_code=ERROR (container_id=${containerId})` };
        }
      }
    } catch {
      // best-effort — segue pro publish mesmo sem confirmar o status
      break;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }

  // Passo 2: publicar o container (#14217: resposta ambígua vira send_unknown,
  // nunca `failed` — o retry criaria outro container e duplicaria o post).
  return publishInstagramContainer(base, creds, containerId, {
    label: "Instagram /media_publish",
    idSuffix: `(container_id=${containerId})`,
    definiteFailure: "failed",
    firstComment,
  });
}

/**
 * #14217/#14218 — passo `media_publish` do Instagram de imagem única e do
 * carrossel. Mesma classificação de `publishThreadsCreation` (#11106), mais a
 * consulta do container que o Reels já faz (`containerWasPublished`, #10877):
 *
 * - **Publicado** → `fired`: 2xx com `id`, ou resposta ambígua com o container
 *   `PUBLISHED` (a Meta publicou e a resposta se perdeu). Sem o `id` da mídia
 *   nesse 2º caso, o 1º comentário (#11724) não sai — fica no log.
 * - **Ambíguo → `send_unknown`** (a Meta pode ter publicado; refazer duplica o
 *   post público): fetch lançou (timeout/rede), HTTP 5xx, 2xx sem `id`, 2xx ou
 *   5xx com corpo ilegível, e o container não confirmou `PUBLISHED`.
 * - **Falha definitiva → `definiteFailure`**: HTTP 4xx (ou `error` no corpo de
 *   um 2xx), resposta 4xx ilegível. Nada saiu: a imagem única segue retriable
 *   (`failed`), o carrossel segue `dlq`.
 */
async function publishInstagramContainer(
  base: string,
  creds: InstagramCreds,
  containerId: string,
  opts: {
    label: string;
    idSuffix: string;
    definiteFailure: "failed" | "dlq";
    firstComment?: string;
    /** #14860 — carrossel: repete o publish no 400 "Media ID is not
     * available" dentro do que resta deste orçamento. Ausente = 1 tentativa. */
    notReadyBudget?: PrepublishBudget;
  },
): Promise<FireOutcome> {
  const { label, idSuffix, definiteFailure, firstComment, notReadyBudget } = opts;
  const failures: string[] = [];
  for (let attempt = 1; ; attempt++) {
    const r = await publishInstagramContainerOnce(base, creds, containerId, {
      label,
      idSuffix,
      definiteFailure,
      firstComment,
      // A 1ª tentativa mantém o timeout de sempre; as repetições cabem no teto.
      signal: attempt === 1 || !notReadyBudget ? undefined : notReadyBudget.fetchSignal(),
    });
    if (!r.notReady || !notReadyBudget) return withEarlierFailures(r.outcome, failures);
    failures.push(`tentativa ${attempt}: ${r.notReady}`);
    if (!canRetryNotReadyPublish(attempt, notReadyBudget)) {
      return withEarlierFailures(r.outcome, failures.slice(0, -1));
    }
    console.warn(
      `[instagram-carousel] media_publish ainda sem a mídia (tentativa ${attempt}/${CAROUSEL_PUBLISH_NOT_READY_MAX_ATTEMPTS}): ` +
        `${r.notReady} ${idSuffix} — espera ${CAROUSEL_PUBLISH_NOT_READY_RETRY_MS} ms e repete (#14860).`,
    );
    await new Promise((res) => setTimeout(res, CAROUSEL_PUBLISH_NOT_READY_RETRY_MS));
  }
}

/** Uma chamada de `media_publish` — o corpo de `publishInstagramContainer`
 * antes do #14860. `notReady` vem preenchido (com o erro curto) quando a
 * falha definitiva foi o 400 "Media ID is not available" (`isInstagramMediaNotReadyError`). */
async function publishInstagramContainerOnce(
  base: string,
  creds: InstagramCreds,
  containerId: string,
  opts: { label: string; idSuffix: string; definiteFailure: "failed" | "dlq"; firstComment?: string; signal?: AbortSignal },
): Promise<{ outcome: FireOutcome; notReady?: string }> {
  const { label, idSuffix, definiteFailure, firstComment } = opts;
  const ambiguous = async (reason: string, httpStatus?: number): Promise<FireOutcome> => {
    if (await containerWasPublished(base, containerId, creds.accessToken)) {
      console.warn(
        `[instagram] ${label} falhou na resposta (${reason}) mas o container ${containerId} está PUBLISHED — ` +
          `tratado como disparado, sem republicar (#14217).` +
          (firstComment ? " O 1º comentário (#11724) não sai: falta o id da mídia." : ""),
      );
      return { status: "fired", containerId, ...(httpStatus !== undefined && { httpStatus }) };
    }
    return {
      status: "send_unknown",
      containerId,
      ...(httpStatus !== undefined && { httpStatus }),
      reason: `${SEND_UNKNOWN_PREFIX} ${reason}`,
    };
  };
  let res: Response;
  let text: string;
  try {
    const params = new URLSearchParams({ creation_id: containerId, access_token: creds.accessToken });
    res = await fetch(`${base}/${creds.igUserId}/media_publish`, {
      method: "POST",
      body: params,
      signal: opts.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (e) {
    const err = e as Error;
    const timeout = err.name === "AbortError" || err.name === "TimeoutError";
    return { outcome: await ambiguous(`${label} fetch ${timeout ? "timeout" : "failed"}: ${err.message} ${idSuffix}`) };
  }
  const serverError = res.status >= 500;
  let data: { id?: string; error?: GraphErrorBody } | null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!data || typeof data !== "object") {
    const reason = `${label} resposta não-JSON: HTTP ${res.status}: ${text.slice(0, 200)} ${idSuffix}`;
    return {
      outcome: res.ok || serverError
        ? await ambiguous(reason, res.status)
        : { status: definiteFailure, containerId, httpStatus: res.status, reason },
    };
  }
  if (!res.ok || data.error) {
    const message = data.error?.message ?? text.slice(0, 200);
    const reason = `${label} HTTP ${res.status}: ${message} ${idSuffix}`;
    if (serverError) return { outcome: await ambiguous(reason, res.status) };
    return {
      outcome: {
        status: definiteFailure, containerId, httpStatus: res.status, reason,
        ...(typeof data.error?.code === "number" && { publishErrorCode: data.error.code }),
      },
      ...(isInstagramMediaNotReadyError(data.error) && { notReady: summarizeThreadsHttpError(res.status, data.error) }),
    };
  }
  if (!data.id) return { outcome: await ambiguous(`${label} sem id: ${text.slice(0, 200)} ${idSuffix}`, res.status) };
  // #11724 — fail-soft: o outcome é `fired` com ou sem o comentário.
  if (firstComment) await postInstagramFirstComment(base, data.id, firstComment, creds);
  return { outcome: { status: "fired", postId: data.id, containerId, httpStatus: res.status } };
}

/**
 * #14860/#14862 — repetições do publish do CARROSSEL (Instagram e Threads)
 * quando a Meta responde que o container ainda não está disponível, mesmo com
 * o poll de status (#7630, #5348) já tendo devolvido `FINISHED` para os filhos
 * e o pai. Foi o que levou à DLQ o `um` de 27/11 e o D1 da retrospectiva de
 * 05/12 no Instagram (`media_publish HTTP 400: Media ID is not available`) e o
 * `um` de 03/12 no Threads (`threads_publish HTTP 400 ... code=24 "The
 * requested resource does not exist"`): o `FINISHED` do endpoint de status
 * chega antes de o container ficar visível para o endpoint de publish. O 400
 * é falha definitiva (nada saiu), então repetir o MESMO container não duplica
 * o post — diferente de refazer o carrossel do zero, que o #4153 evita.
 */
export const CAROUSEL_PUBLISH_NOT_READY_MAX_ATTEMPTS = 4;
/** #14860/#14862 — espera entre as tentativas de publish (ms). A doc do
 * Threads recomenda ~30 s entre criar e publicar; com 3 esperas de 10 s a
 * janela total chega a ~30 s depois do `FINISHED`. */
export const CAROUSEL_PUBLISH_NOT_READY_RETRY_MS = 10_000;
/** #14860/#14862 — tempo mínimo que precisa restar do teto pré-publish
 * (`CAROUSEL_PREPUBLISH_DEADLINE_MS`) depois da espera para valer outra
 * tentativa: o fetch da repetição é limitado ao que resta, e o disparo
 * inteiro continua abaixo do `CLAIM_TTL_MS` (#14219). */
const CAROUSEL_PUBLISH_RETRY_MIN_FETCH_MS = 10_000;

function canRetryNotReadyPublish(attempt: number, budget: PrepublishBudget): boolean {
  return (
    attempt < CAROUSEL_PUBLISH_NOT_READY_MAX_ATTEMPTS &&
    budget.left() >= CAROUSEL_PUBLISH_NOT_READY_RETRY_MS + CAROUSEL_PUBLISH_RETRY_MIN_FETCH_MS
  );
}

/** Acrescenta ao `reason` da falha final as tentativas anteriores (#14860). */
function withEarlierFailures(outcome: FireOutcome, earlier: string[]): FireOutcome {
  if (earlier.length === 0 || !("reason" in outcome) || typeof outcome.reason !== "string") return outcome;
  return { ...outcome, reason: `${outcome.reason} [após ${earlier.length + 1} tentativas; antes: ${earlier.join(" | ")}]` };
}

/**
 * #14860 — o 400 do `media_publish` que significa "container ainda não
 * disponível": code 9007 / subcode 2207027, ou a mensagem "Media ID is not
 * available" (a DLQ guarda só a mensagem, sem code).
 */
export function isInstagramMediaNotReadyError(error: GraphErrorBody | undefined | null): boolean {
  if (!error || typeof error !== "object") return false;
  if (error.code === 9007 || error.error_subcode === 2207027) return true;
  return typeof error.message === "string" && /media id is not available/i.test(error.message);
}

/**
 * #14862 — o 400 do `threads_publish` que significa "container ainda não
 * visível para o publish": code 24 ("The requested resource does not exist").
 * Fora do carrossel (sem orçamento) segue falha definitiva sem repetição, como
 * no #3995.
 */
export function isThreadsResourceNotReadyError(error: GraphErrorBody | undefined | null): boolean {
  if (!error || typeof error !== "object") return false;
  if (error.code === 24) return true;
  return typeof error.message === "string" && /requested resource does not exist/i.test(error.message);
}

/**
 * #14219 — teto de tempo de parede da fase do carrossel (Instagram e Threads)
 * ANTES do publish: os POSTs dos containers filhos e do pai e os polls de
 * status. Sem ele, o pior caso (até 11 polls de 10 tentativas × (30 s de fetch
 * + 2 s), mais os POSTs de até 30 s cada) passava de 30 min, e o `CLAIM_TTL_MS`
 * (5 min) da fila vencia com o disparo em andamento: outra volta tomava o
 * claim e publicava o mesmo carrossel. Somado ao publish (`FETCH_TIMEOUT_MS`),
 * à consulta do container depois de uma resposta ambígua
 * (`REELS_VERIFY_FETCH_TIMEOUT_MS`) ou ao 1º comentário (`FETCH_TIMEOUT_MS`),
 * o disparo inteiro fica em ≤ 260 s, abaixo do TTL. Estourar o teto acontece
 * sempre antes do publish (nada saiu): o desfecho é `dlq`, que nunca volta a
 * disparar (#14218). Desde o #14860/#14862 o que sobra do teto depois do 1º
 * publish também limita as repetições do publish no 400 "ainda não
 * disponível" (`CAROUSEL_PUBLISH_NOT_READY_MAX_ATTEMPTS`): o fetch de cada
 * repetição termina até o teto, então o total segue abaixo do TTL.
 */
export const CAROUSEL_PREPUBLISH_DEADLINE_MS = 200_000;

/** #14219 — orçamento de tempo da fase pré-publish de um carrossel (e, desde
 * o #14301, da imagem única do Threads e do documento do LinkedIn). */
type PrepublishBudget = ReturnType<typeof carouselBudget>;
function carouselBudget(deadlineMs: number) {
  const deadlineAt = Date.now() + deadlineMs;
  const left = () => Math.max(0, deadlineAt - Date.now());
  return {
    /** ms restantes (0 = estourou). */
    left,
    exceeded: () => left() <= 0,
    /** Timeout do POST: nunca passa do que resta do teto. */
    fetchSignal: () => AbortSignal.timeout(Math.max(1, Math.min(FETCH_TIMEOUT_MS, left()))),
    reason: (step: string, created: number) =>
      `${step}: teto de ${Math.round(deadlineMs / 1000)}s antes do publish estourado (#14219) — ` +
      `não publica (containers já criados: ${created}).`,
  };
}

/** Nº máximo de tentativas de poll do status de um container Instagram
 * (carrossel) antes de desistir (fail-closed) — #7630. Mesmos valores do
 * poll OBRIGATÓRIO de Threads (`THREADS_POLL_MAX_ATTEMPTS`, #5348) — mantido
 * como constante separada (não reaproveitada) pra permitir ajuste
 * independente por plataforma sem risco de efeito colateral cruzado. */
const IG_POLL_MAX_ATTEMPTS = 10;
/** Intervalo entre tentativas de poll (ms) — #7630. Mesmo racional de
 * `THREADS_POLL_INTERVAL_MS`. */
const IG_POLL_INTERVAL_MS = 2000;

/**
 * Faz polling do status de UM container Instagram (filho de carrossel ou
 * pai) até `status_code=FINISHED`, `ERROR`, ou esgotar `IG_POLL_MAX_ATTEMPTS`
 * — #7630, causa raiz confirmada da #7626.
 *
 * Mesmo padrão de `pollThreadsContainerStatus` acima (#5348) — a diferença
 * de campo é só nomenclatura da Graph API: Instagram usa `status_code`
 * (`FINISHED`/`IN_PROGRESS`/`ERROR`/`EXPIRED`), Threads usa `status`. Falha
 * TRANSITÓRIA (fetch/HTTP/parse) consome o orçamento de tentativas em vez de
 * abortar na 1ª (mesma correção do #5348 self-review); só `ERROR`/`EXPIRED`
 * — sinal real e informativo da própria API — aborta imediato como
 * `permanent: true`.
 *
 * Motivado por erro real capturado ao vivo (reprocessamento manual, achado
 * #7630): `HTTP 400 code=9007 subcode=2207027 "Media ID is not available...
 * please wait for a moment"` — o carrossel criava os N containers filhos e
 * chamava `media_publish` do pai IMEDIATAMENTE, sem esperar a Graph API
 * terminar de processar a mídia (transcodificação assíncrona) — uma race
 * condition transitória que o desenho anterior tratava como falha permanente
 * (`dlq` instantâneo, #4153, sem nenhum retry), matando o carrossel inteiro
 * por um blip que se resolveria sozinho em poucos segundos.
 */
async function pollInstagramContainerStatus(
  base: string,
  containerId: string,
  accessToken: string,
  // #10823 — Reels transcodifica por minutos, não segundos: o caminho de
  // vídeo passa um orçamento maior. Defaults = comportamento do carrossel.
  maxAttempts: number = IG_POLL_MAX_ATTEMPTS,
  intervalMs: number = IG_POLL_INTERVAL_MS,
  // #10856 self-review — teto TOTAL de tempo de parede do poll (ms). Contar
  // tentativas não basta: cada fetch pode levar até FETCH_TIMEOUT_MS, e o pior
  // caso do Reels (36 × (30 s + 5 s)) passaria de 20 min, muito acima do
  // CLAIM_TTL_MS da fila — com o claim expirado, outra volta re-dispararia a
  // mesma entry e o Reels sairia em dobro. O carrossel (IG e Threads) passa o
  // que resta de `CAROUSEL_PREPUBLISH_DEADLINE_MS` (#14219: sem teto, o pior
  // caso dele passava de 30 min). Undefined = sem teto.
  deadlineMs?: number,
  // #10954 self-review — container RETOMADO de uma volta anterior: a Graph
  // recusando a consulta com 4xx não transitório N vezes seguidas significa
  // container desconhecido/inválido, não blip. O poll para e devolve
  // `unknownContainer: true` pra o caller descartar o container. Undefined =
  // 4xx segue transitório (container recém-criado, carrossel).
  abortAfterConsecutiveClientErrors?: number,
): Promise<
  | { ok: true }
  | { ok: false; reason: string; permanent: boolean; statusCode?: "ERROR" | "EXPIRED"; unknownContainer?: true }
> {
  let consecutiveClientErrors = 0;
  const deadline = deadlineMs === undefined ? Infinity : Date.now() + deadlineMs;
  const remaining = () => deadline - Date.now();
  const deadlineExceeded = () => ({
    ok: false as const,
    permanent: false,
    reason:
      `Instagram container não ficou FINISHED dentro do teto total de ` +
      `${Math.round((deadlineMs ?? 0) / 1000)}s do poll — container_id=${containerId}, ` +
      `fail-closed (não publica).`,
  });
  const waitBeforeNext = async (attempt: number) => {
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, Math.max(0, Math.min(intervalMs, remaining()))));
    }
  };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (remaining() <= 0) return deadlineExceeded();
    try {
      // Token vai no header Authorization, nunca na query string (#7779).
      const res = await fetch(`${base}/${containerId}?fields=status_code`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        // O timeout do fetch nunca passa do que resta do teto total.
        signal: AbortSignal.timeout(Math.max(1, Math.min(FETCH_TIMEOUT_MS, remaining()))),
      });
      const text = await res.text();
      let data: { status_code?: string; error?: GraphErrorBody };
      try {
        data = JSON.parse(text);
      } catch {
        console.warn(
          `[instagram-poll] resposta não-JSON na tentativa ${attempt}/${maxAttempts} (container_id=${containerId}): HTTP ${res.status}: ${text.slice(0, 200)} — tratado como transitório, tentando de novo.`,
        );
        await waitBeforeNext(attempt);
        continue;
      }
      if (!res.ok || data.error) {
        const clientError = res.status >= 400 && res.status < 500 && res.status !== 429
          && !isGraphTransientError(data.error);
        consecutiveClientErrors = clientError ? consecutiveClientErrors + 1 : 0;
        if (
          clientError &&
          abortAfterConsecutiveClientErrors !== undefined &&
          consecutiveClientErrors >= abortAfterConsecutiveClientErrors
        ) {
          return {
            ok: false,
            permanent: false,
            unknownContainer: true,
            reason:
              `Instagram container recusado pela Graph (HTTP ${res.status} em ${consecutiveClientErrors} consultas seguidas): ` +
              `${data.error?.message ?? text.slice(0, 200)} (container_id=${containerId})`,
          };
        }
        console.warn(
          `[instagram-poll] HTTP ${res.status} na tentativa ${attempt}/${maxAttempts} (container_id=${containerId}): ${data.error?.message ?? text.slice(0, 200)} — tratado como transitório, tentando de novo.`,
        );
        await waitBeforeNext(attempt);
        continue;
      }
      consecutiveClientErrors = 0;
      if (data.status_code === "FINISHED") return { ok: true };
      if (data.status_code === "ERROR" || data.status_code === "EXPIRED") {
        return {
          ok: false,
          permanent: true,
          statusCode: data.status_code,
          reason: `Instagram container status_code=${data.status_code} (container_id=${containerId})`,
        };
      }
      // IN_PROGRESS (ou estado transitório desconhecido) — segue tentando.
    } catch (e) {
      const err = e as Error;
      const timeout = err.name === "AbortError" || err.name === "TimeoutError";
      console.warn(
        `[instagram-poll] fetch ${timeout ? "timeout" : "failed"} na tentativa ${attempt}/${maxAttempts} (container_id=${containerId}): ${err.message} — tratado como transitório, tentando de novo.`,
      );
    }
    await waitBeforeNext(attempt);
  }
  if (remaining() <= 0) return deadlineExceeded();
  return {
    ok: false,
    permanent: false,
    reason:
      `Instagram container nunca ficou FINISHED após ${maxAttempts} tentativas ` +
      `(~${Math.round((maxAttempts * intervalMs) / 1000)}s) — ` +
      `container_id=${containerId}, fail-closed (não publica).`,
  };
}

/** #10823 — orçamento do poll do container de Reels: 36 × 5s = 3 min. O
 * vídeo é transcodificado de forma assíncrona pela Graph API (minutos, não os
 * segundos de uma imagem). Cabe no limite de tempo de parede do alarm do DO e
 * do cron. Esgotar NÃO é DLQ: vira `failed` e o retry normal cria um container
 * novo na próxima volta (container não publicado não aparece pra ninguém). */
export const REELS_POLL_MAX_ATTEMPTS = 36;

/** #10954 self-review — consultas de status do container RETOMADO que a Graph
 * recusa com 4xx (exceto 429) em sequência antes de o container ser dado como
 * desconhecido e descartado. 3, e não 1, pra um 400 isolado não jogar fora um
 * container que ainda processava. */
export const REELS_RESUMED_CONTAINER_MAX_CLIENT_ERRORS = 3;
export const REELS_POLL_INTERVAL_MS = 5000;
/** #10856 self-review — teto TOTAL de tempo de parede do poll do Reels.
 * Somado ao fetch de criação do container e ao de `media_publish` (até
 * `FETCH_TIMEOUT_MS` cada) e às 2 consultas de dedup do #10877 (até
 * `REELS_VERIFY_FETCH_TIMEOUT_MS` cada), o disparo inteiro fica em ≤4,5 min,
 * abaixo do `CLAIM_TTL_MS` (5 min) da fila — o claim nunca expira com o 1º
 * disparo ainda em andamento, então outra volta não re-dispara o mesmo Reels.
 * Estouro = `failed` sem publicar (retry normal cria container novo).
 * #10877: baixou de 210 s pra 190 s pra abrir espaço às consultas de dedup. */
export const REELS_POLL_DEADLINE_MS = 190_000;

/** #10877 — timeout de cada consulta de dedup (lista de mídias da conta antes
 * de criar o container; `status_code` do container depois de um
 * `media_publish` que falhou). Menor que `FETCH_TIMEOUT_MS` pra caber no
 * `CLAIM_TTL_MS` junto com o resto do disparo. */
export const REELS_VERIFY_FETCH_TIMEOUT_MS = 10_000;

/** #10877 — janela da busca por Reels já publicado: mídias da conta com
 * legenda idêntica publicadas a partir de `scheduled_at - 24h`. */
export const REELS_DEDUP_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** #10877 — quantas mídias recentes da conta a busca de dedup lê. */
const REELS_DEDUP_MEDIA_LIMIT = 25;

/** Corpo de `error` da Graph API (só os campos que a classificação usa). */
export interface GraphErrorBody {
  message?: string;
  code?: number;
  error_subcode?: number;
  is_transient?: boolean;
}

/**
 * #10992 — códigos de limite de taxa da Graph API (doc "Rate Limiting" /
 * "Error codes" da Meta): 4 (app), 17 (usuário), 32 (página), 613 (limite
 * customizado) e 80000-80014 (Business Use Case — 80002 é o do Instagram).
 * Chegam com HTTP 400/403, não 429.
 */
export const GRAPH_RATE_LIMIT_CODES: ReadonlySet<number> = new Set([
  4, 17, 32, 613,
  ...Array.from({ length: 15 }, (_, i) => 80000 + i),
]);

/**
 * #10992 — erro da Graph que passa sozinho: limite de taxa
 * (`GRAPH_RATE_LIMIT_CODES`) ou `is_transient: true` declarado pela própria
 * Meta. Independe do status HTTP (os limites vêm como 400/403).
 */
export function isGraphTransientError(error: GraphErrorBody | undefined | null): boolean {
  if (!error || typeof error !== "object") return false;
  if (error.is_transient === true) return true;
  return typeof error.code === "number" && GRAPH_RATE_LIMIT_CODES.has(error.code);
}

export type ReelLookup =
  | { kind: "found"; mediaId: string }
  | { kind: "absent" }
  /** Não deu pra consultar. `transient` = vale tentar de novo na próxima volta
   * (5xx, 429, limite de taxa da Graph em 400/403, timeout, resposta
   * ilegível — #10992); `false` = recusa definitiva da Graph (demais 4xx). */
  | { kind: "unverifiable"; reason: string; transient: boolean };

/**
 * #10877 — procura, entre as mídias recentes da conta, um Reels com a MESMA
 * legenda publicado a partir de `sinceMs`. É a defesa contra o Reels em dobro:
 * se uma volta anterior chamou `/media_publish`, estourou o tempo (ou caiu) e
 * a Meta publicou mesmo assim, o resultado foi `failed` e a fila re-tenta. O
 * id do container daquela volta não sobrevive (o caminho do alarm do DO não
 * grava nada no KV), então a prova de "já saiu" tem que vir da própria conta.
 *
 * Legenda idêntica é a identidade: a do Reels diário carrega o link da edição
 * com UTM, e um Reels manual com a mesma legenda (ex.: `publish-shorts.ts
 * --now`) também é duplicata. Timestamp ilegível conta como dentro da janela
 * (na dúvida, não publica de novo).
 */
export async function findPublishedReel(
  base: string,
  creds: InstagramCreds,
  caption: string,
  sinceMs: number,
): Promise<ReelLookup> {
  try {
    const fields = "id,caption,timestamp,media_product_type";
    // Token no header Authorization, nunca na query string (#7779).
    const res = await fetch(`${base}/${creds.igUserId}/media?fields=${fields}&limit=${REELS_DEDUP_MEDIA_LIMIT}`, {
      headers: { Authorization: `Bearer ${creds.accessToken}` },
      signal: AbortSignal.timeout(REELS_VERIFY_FETCH_TIMEOUT_MS),
    });
    const text = await res.text();
    let data: {
      data?: Array<{ id?: string; caption?: string; timestamp?: string; media_product_type?: string }>;
      error?: GraphErrorBody;
    };
    try {
      data = JSON.parse(text);
    } catch {
      return { kind: "unverifiable", transient: true, reason: `lista de mídias resposta não-JSON: HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    if (!res.ok || data.error) {
      return {
        kind: "unverifiable",
        // #10992 item 3: limite de taxa da Graph chega como 400/403 com
        // `error.code` 4/17/32/613/80000-80014 — é transitório (passa sozinho),
        // não recusa definitiva; tratar como 4xx fazia publicar SEM a busca
        // prévia justo na volta de retry, quando o dedup importa.
        transient: res.status >= 500 || res.status === 429 || isGraphTransientError(data.error),
        reason: `lista de mídias HTTP ${res.status}: ${data.error?.message ?? text.slice(0, 200)}`,
      };
    }
    if (!Array.isArray(data.data)) {
      return { kind: "unverifiable", transient: true, reason: `lista de mídias sem \`data\`: ${text.slice(0, 200)}` };
    }
    const want = caption.trim();
    for (const m of data.data) {
      if (!m?.id || (m.caption ?? "").trim() !== want) continue;
      if (m.media_product_type && m.media_product_type !== "REELS") continue;
      const ts = Date.parse(m.timestamp ?? "");
      if (!Number.isNaN(ts) && ts < sinceMs) continue;
      return { kind: "found", mediaId: m.id };
    }
    return { kind: "absent" };
  } catch (e) {
    const err = e as Error;
    const timeout = err.name === "AbortError" || err.name === "TimeoutError";
    return { kind: "unverifiable", transient: true, reason: `lista de mídias fetch ${timeout ? "timeout" : "failed"}: ${err.message}` };
  }
}

/**
 * #10877 — depois de um `/media_publish` que falhou (timeout, queda, resposta
 * ilegível, erro), confere o `status_code` do container: `PUBLISHED` quer dizer
 * que a Meta publicou apesar da falha — é sucesso, não retry. Qualquer outra
 * resposta (inclusive erro na consulta) devolve `false` e o caller segue com o
 * `failed`; a busca por legenda no início da próxima volta é a 2ª rede.
 */
async function containerWasPublished(base: string, containerId: string, accessToken: string): Promise<boolean> {
  return (await readContainerStatus(base, containerId, accessToken)) === "PUBLISHED";
}

/** `status_code` do container, ou `null` quando a consulta não respondeu (≠ "não publicado"). */
async function readContainerStatus(base: string, containerId: string, accessToken: string): Promise<string | null> {
  try {
    const res = await fetch(`${base}/${containerId}?fields=status_code`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(REELS_VERIFY_FETCH_TIMEOUT_MS),
    });
    const data = JSON.parse(await res.text()) as { status_code?: string };
    return res.ok && typeof data.status_code === "string" ? data.status_code : null;
  } catch {
    return null;
  }
}

/**
 * Dispara um Reels agendado (#10823) — fluxo da Graph API com vídeo por URL:
 *   1. POST /{ig-user-id}/media com `media_type=REELS`, `video_url` (público,
 *      a Graph baixa), `caption`, `share_to_feed=true` e, se houver,
 *      `collaborators` (lista JSON — cada conta aceita o convite no app).
 *   2. Poll OBRIGATÓRIO do `status_code` até FINISHED (mesmo helper do
 *      carrossel, #7630, com orçamento de vídeo). ERROR/EXPIRED = DLQ (o vídeo
 *      não serve; re-tentar com o mesmo arquivo dá o mesmo erro).
 *   3. POST /{ig-user-id}/media_publish.
 *
 * Diferente de `publish-shorts.ts` (upload resumable do binário local), aqui o
 * vídeo já precisa estar numa URL pública no disparo — o Worker não tem o
 * arquivo. Falhas transitórias (HTTP/fetch/poll esgotado) são `failed`
 * (retry normal); nada é publicado até o passo 3.
 */
async function fireInstagramReels(
  entry: QueueEntry,
  creds: InstagramCreds,
  pollIntervalMs: number,
  pollDeadlineMs: number,
): Promise<FireOutcome> {
  if (!entry.video_url) {
    return { status: "dlq", reason: "Instagram Reels: video_url ausente" };
  }
  const base = `https://graph.facebook.com/${creds.apiVersion}`;
  // #10922 — container de uma volta anterior que ainda serve: a volta retoma o
  // processamento dele em vez de criar outro. Toda falha desta volta devolve o
  // container em uso (`reelsContainer`) pra próxima volta seguir dele.
  let container: ReelsContainerRef | null = resumableReelsContainer(entry.reels_container, Date.now());
  const fail = (reason: string): FireOutcome =>
    container ? { status: "failed", reason, reelsContainer: container } : { status: "failed", reason };

  // #10877 — antes de criar container novo, confere se uma volta anterior já
  // publicou este Reels (media_publish que estourou o tempo mas saiu). Roda em
  // toda volta, não só em retry: o caminho do alarm do DO não incrementa
  // `retry_count`, então "1ª tentativa" não é distinguível de forma confiável.
  const scheduledMs = Date.parse(entry.scheduled_at);
  const prior = await findPublishedReel(
    base,
    creds,
    entry.text,
    (Number.isNaN(scheduledMs) ? Date.now() : scheduledMs) - REELS_DEDUP_LOOKBACK_MS,
  );
  if (prior.kind === "found") {
    console.warn(
      `[instagram-reels] Reels com a mesma legenda já publicado (media_id=${prior.mediaId}) — ` +
        `tratado como disparado, sem criar container novo (#10877).`,
    );
    return { status: "fired", postId: prior.mediaId };
  }
  if (prior.kind === "unverifiable") {
    if (prior.transient) {
      // Sem saber se já saiu, não publica: falha transitória na consulta vira
      // retry normal (custa uma volta do cron; o Reels em dobro não tem desfazer).
      return fail(`Instagram Reels: dedup inconclusivo, não publica nesta volta — ${prior.reason}`);
    }
    // Recusa da Graph (4xx, ex.: token sem permissão de leitura): repetir dá o
    // mesmo erro e travaria todo Reels na DLQ. Segue sem a 1ª rede; a conferência
    // do container depois do media_publish continua valendo.
    console.warn(`[instagram-reels] dedup indisponível (${prior.reason}) — publicando sem a busca prévia (#10877).`);
  }

  const resumed = container !== null;
  if (container) {
    console.log(
      `[instagram-reels] retomando o container ${container.id} criado em ${container.created_at}, sem criar outro (#10922).`,
    );
  } else {
    try {
      const params = new URLSearchParams({
        media_type: "REELS",
        video_url: entry.video_url,
        caption: entry.text,
        share_to_feed: "true",
        access_token: creds.accessToken,
      });
      if (entry.cover_url) params.set("cover_url", entry.cover_url);
      if (entry.collaborators && entry.collaborators.length > 0) {
        params.set("collaborators", JSON.stringify(entry.collaborators));
      }
      const res = await fetch(`${base}/${creds.igUserId}/media`, {
        method: "POST",
        body: params,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const text = await res.text();
      let data: { id?: string; error?: { message?: string } };
      try {
        data = JSON.parse(text);
      } catch {
        return { status: "failed", reason: `Instagram Reels /media resposta não-JSON: HTTP ${res.status}: ${text.slice(0, 200)}` };
      }
      if (!res.ok || data.error) {
        return {
          status: "failed",
          reason: `Instagram Reels /media HTTP ${res.status}: ${data.error?.message ?? text.slice(0, 200)}`,
        };
      }
      if (!data.id) {
        return { status: "failed", reason: `Instagram Reels /media sem id: ${text.slice(0, 200)}` };
      }
      container = { id: data.id, created_at: new Date().toISOString() };
    } catch (e) {
      const err = e as Error;
      const timeout = err.name === "AbortError" || err.name === "TimeoutError";
      return { status: "failed", reason: `Instagram Reels /media fetch ${timeout ? "timeout" : "failed"}: ${err.message}` };
    }
  }
  const containerId = container.id;

  const poll = await pollInstagramContainerStatus(
    base,
    containerId,
    creds.accessToken,
    REELS_POLL_MAX_ATTEMPTS,
    pollIntervalMs,
    pollDeadlineMs,
    resumed ? REELS_RESUMED_CONTAINER_MAX_CLIENT_ERRORS : undefined,
  );
  if (!poll.ok) {
    // #10922 — container retomado que expirou não condena o vídeo: a próxima
    // volta cria outro (sem `reelsContainer`). ERROR segue DLQ (o arquivo não serve).
    if (poll.permanent && resumed && poll.statusCode === "EXPIRED") {
      return { status: "failed", reason: `Instagram Reels: container retomado expirou, a próxima volta cria outro — ${poll.reason}` };
    }
    // #10954 self-review — container retomado que a Graph não reconhece mais
    // (4xx seguidos): descartá-lo, senão toda volta insiste nele até a DLQ.
    if (resumed && poll.unknownContainer) {
      return { status: "failed", reason: `Instagram Reels: container retomado recusado, a próxima volta cria outro — ${poll.reason}` };
    }
    if (poll.permanent) return { status: "dlq", reason: `Instagram Reels: ${poll.reason}` };
    return fail(`Instagram Reels: ${poll.reason}`);
  }
  // #10922 — medição do tempo real de processamento da Meta (`wrangler tail`).
  const processedMs = Date.now() - Date.parse(container.created_at);
  if (!Number.isNaN(processedMs)) {
    console.log(
      `[instagram-reels] container ${containerId} FINISHED ${Math.round(processedMs / 1000)} s depois de criado` +
        `${resumed ? " (retomado de volta anterior)" : ""} (#10922).`,
    );
  }

  const publishFailure = await publishReelsContainer(base, creds, containerId);
  if (typeof publishFailure !== "string") return publishFailure;
  // #10877 — falha no media_publish não prova que o Reels não saiu (timeout com
  // a Meta publicando do outro lado). Container PUBLISHED = sucesso, nunca retry.
  if (await containerWasPublished(base, containerId, creds.accessToken)) {
    console.warn(
      `[instagram-reels] media_publish falhou (${publishFailure}) mas o container ${containerId} ` +
        `está PUBLISHED — tratado como disparado (#10877).`,
    );
    return { status: "fired", containerId };
  }
  // #10922 — o container FINISHED segue valendo: a próxima volta só publica.
  return fail(`Instagram Reels /media_publish ${publishFailure} (container_id=${containerId})`);
}

/** #10922 — idade máxima do container retomado. A Graph expira o container em
 * 24 h; com 1 h de folga a volta nunca aposta num container prestes a expirar. */
export const REELS_CONTAINER_RESUME_MAX_AGE_MS = 23 * 60 * 60 * 1000;

/**
 * #10922 — o container gravado na entry ainda pode ser retomado? Formato
 * inválido, data ilegível, no futuro (relógio) ou mais velho que
 * `REELS_CONTAINER_RESUME_MAX_AGE_MS` → `null` (a volta cria outro).
 */
export function resumableReelsContainer(ref: unknown, nowMs: number): ReelsContainerRef | null {
  if (!ref || typeof ref !== "object") return null;
  const { id, created_at } = ref as Partial<ReelsContainerRef>;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || typeof created_at !== "string") return null;
  const t = Date.parse(created_at);
  if (Number.isNaN(t)) return null;
  const age = nowMs - t;
  if (age < -5 * 60_000 || age > REELS_CONTAINER_RESUME_MAX_AGE_MS) return null;
  return { id, created_at };
}

/**
 * #10922 — junta o container da entry do KV com o guardado no DO (o alarm
 * grava lá; o cron lê a entry do KV). O mais recente vence: depois de um
 * container expirado o cron cria outro e o do DO fica para trás.
 */
export function pickReelsContainer(a: unknown, b: unknown, nowMs: number): ReelsContainerRef | null {
  const ra = resumableReelsContainer(a, nowMs);
  const rb = resumableReelsContainer(b, nowMs);
  if (!ra) return rb;
  if (!rb) return ra;
  return Date.parse(rb.created_at) > Date.parse(ra.created_at) ? rb : ra;
}

/** POST /media_publish do container de Reels. FireOutcome = publicado (com id);
 * string = o motivo da falha, sem o container_id (o caller acrescenta). */
async function publishReelsContainer(base: string, creds: InstagramCreds, containerId: string): Promise<string | FireOutcome> {
  try {
    const params = new URLSearchParams({ creation_id: containerId, access_token: creds.accessToken });
    const res = await fetch(`${base}/${creds.igUserId}/media_publish`, {
      method: "POST",
      body: params,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const text = await res.text();
    let data: { id?: string; error?: { message?: string } };
    try {
      data = JSON.parse(text);
    } catch {
      return `resposta não-JSON: HTTP ${res.status}: ${text.slice(0, 200)}`;
    }
    if (!res.ok || data.error) return `HTTP ${res.status}: ${data.error?.message ?? text.slice(0, 200)}`;
    if (!data.id) return `sem id: ${text.slice(0, 200)}`;
    return { status: "fired", postId: data.id, containerId, httpStatus: res.status };
  } catch (e) {
    const err = e as Error;
    const timeout = err.name === "AbortError" || err.name === "TimeoutError";
    return `fetch ${timeout ? "timeout" : "failed"}: ${err.message}`;
  }
}

/**
 * Dispara um carrossel Instagram (#4153) — fluxo de 3 passos da Graph API:
 *   1. N containers filhos (`is_carousel_item=true`), 1 POST por imagem, na
 *      ordem da lista — cada um devolve um `creation_id`, seguido de poll
 *      OBRIGATÓRIO até `FINISHED` (#7630 — ver `pollInstagramContainerStatus`
 *      acima; antes não havia poll aqui, só no caminho single-image).
 *   2. 1 container pai (`media_type=CAROUSEL`, `children=[ids]`, `caption`),
 *      seguido do MESMO poll obrigatório.
 *   3. `media_publish` do container pai.
 *
 * Falha parcial (decisão de escopo #4153, mantida pelo #7630): se QUALQUER
 * passo falhar — inclusive o poll de um único container filho — o post
 * inteiro é abortado e o outcome é SEMPRE "dlq", nunca "failed"/retriable.
 * Isto é DELIBERADAMENTE diferente do caminho single-image
 * (`fireInstagramSingle`), que deixa falhas transitórias serem re-tentadas
 * pelo `retry_count` normal (#880): publicar um carrossel incompleto é pior
 * que não publicar (o texto do post promete N dias), e re-tentar do zero
 * recriaria N containers a cada ciclo do cron sem garantia de sucesso — a
 * fila de retry padrão foi desenhada pra 1 chamada isolada, não pra uma
 * cadeia de até 7 chamadas interdependentes. O que o #7630 muda NÃO é essa
 * política de retry externo — é que agora o poll interno (dentro da MESMA
 * invocação, antes de decidir dlq) dá à Graph API a chance de terminar de
 * processar a mídia antes do próximo passo depender dela, eliminando a race
 * condition que antes gerava um `dlq` para um erro puramente transitório.
 * Motivo real (não só "cron", crash mid-flight — inclui `alarm()` do DO) é
 * preservado no `reason`, junto com quantos containers já tinham sido
 * criados até o ponto da falha (auditoria manual pelo editor).
 */
async function fireInstagramCarousel(
  slides: Array<string | CarouselMediaItem>,
  caption: string,
  creds: InstagramCreds,
  firstComment: string | undefined,
  // #14219 — teto da fase antes do publish (POSTs dos containers + polls).
  budget: PrepublishBudget,
  // #16273 — cria todos os filhos e só depois espera (a Meta processa em
  // paralelo). Sempre com vídeo; os slides parados usam quando sobra pouco tempo.
  createFirst = false,
): Promise<FireOutcome> {
  const items = slides.map((s): CarouselMediaItem => (typeof s === "string" ? { type: "image", url: s } : s));
  const hasVideo = items.some((i) => i.type === "video");
  const pollAfterAll = hasVideo || createFirst;
  // Defesa em profundidade: handleEnqueue já barra >CAROUSEL_MAX_ITEMS no
  // enqueue (#4153) — isto cobre entries legacy/inseridas fora do caminho
  // normal (mesmo padrão de fireThreads guardando texto >500 chars, ver acima).
  if (items.length > CAROUSEL_MAX_ITEMS) {
    return {
      status: "dlq",
      reason: `Instagram carrossel: ${items.length} slides excede o máximo de ${CAROUSEL_MAX_ITEMS} da Graph API`,
    };
  }

  const base = `https://graph.facebook.com/${creds.apiVersion}`;
  const childIds: string[] = [];

  const pollChild = async (i: number): Promise<FireOutcome | null> => {
    // Vídeo transcodifica: só o teto de tempo limita, não a contagem de tentativas.
    const poll = await pollInstagramContainerStatus(
      base, childIds[i], creds.accessToken, hasVideo ? Infinity : undefined, undefined, budget.left(),
    );
    if (poll.ok) return null;
    return {
      status: "dlq",
      reason: `Instagram carrossel: child container ${i + 1}/${items.length} (id=${childIds[i]}) — ${poll.reason} (containers já criados: ${childIds.length})`,
    };
  };

  // Passo 1: N containers filhos — 1 POST por slide, na ordem da lista.
  // `is_carousel_item=true` e SEM caption (a Graph API só aceita caption no
  // container pai — colocar caption num filho é rejeitado pela API).
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (budget.exceeded()) {
      return { status: "dlq", reason: budget.reason(`Instagram carrossel: child container ${i + 1}/${items.length}`, childIds.length) };
    }
    try {
      const params = new URLSearchParams({
        ...(item.type === "video" ? { media_type: "VIDEO", video_url: item.url } : { image_url: item.url }),
        is_carousel_item: "true",
        access_token: creds.accessToken,
      });
      const res = await fetch(`${base}/${creds.igUserId}/media`, {
        method: "POST",
        body: params,
        signal: budget.fetchSignal(),
      });
      const text = await res.text();
      let data: { id?: string; error?: GraphErrorBody };
      try {
        data = JSON.parse(text);
      } catch {
        return {
          status: "dlq",
          reason: `Instagram carrossel: child container ${i + 1}/${items.length} resposta não-JSON: HTTP ${res.status}: ${text.slice(0, 200)} (containers já criados: ${childIds.length})`,
        };
      }
      if (!res.ok || data.error) {
        return {
          status: "dlq",
          reason: `Instagram carrossel: child container ${i + 1}/${items.length} falhou: HTTP ${res.status}: ${data.error?.message ?? text.slice(0, 200)} (containers já criados: ${childIds.length})`,
          createErrorCode: data.error?.code,
        };
      }
      if (!data.id) {
        return {
          status: "dlq",
          reason: `Instagram carrossel: child container ${i + 1}/${items.length} sem id: ${text.slice(0, 200)} (containers já criados: ${childIds.length})`,
        };
      }
      childIds.push(data.id);
    } catch (e) {
      const err = e as Error;
      const timeout = err.name === "AbortError" || err.name === "TimeoutError";
      return {
        status: "dlq",
        reason: `Instagram carrossel: child container ${i + 1}/${items.length} fetch ${timeout ? "timeout" : "failed"}: ${err.message} (containers já criados: ${childIds.length})`,
      };
    }

    // Poll OBRIGATÓRIO (#7630) — sem isto, um filho ainda `IN_PROGRESS`
    // (transcodificação assíncrona da Graph API) referenciado pelo container
    // pai no passo seguinte causa o erro 9007 "Media ID is not available"
    // capturado ao vivo na investigação da #7626 — uma race condition
    // transitória que o `dlq` instantâneo tratava como permanente.
    if (!pollAfterAll) {
      const failed = await pollChild(i);
      if (failed) return failed;
    }
  }
  if (pollAfterAll) {
    for (let i = 0; i < childIds.length; i++) {
      const failed = await pollChild(i);
      if (failed) return failed;
    }
  }

  // Passo 2: container pai — media_type=CAROUSEL + children (ordem
  // preservada, mesma ordem dos POSTs do passo 1) + caption.
  let parentId: string;
  if (budget.exceeded()) {
    return { status: "dlq", reason: budget.reason("Instagram carrossel: container pai", childIds.length) };
  }
  try {
    const params = new URLSearchParams({
      media_type: "CAROUSEL",
      children: childIds.join(","),
      caption,
      access_token: creds.accessToken,
    });
    const res = await fetch(`${base}/${creds.igUserId}/media`, {
      method: "POST",
      body: params,
      signal: budget.fetchSignal(),
    });
    const text = await res.text();
    let data: { id?: string; error?: GraphErrorBody };
    try {
      data = JSON.parse(text);
    } catch {
      return {
        status: "dlq",
        reason: `Instagram carrossel: container pai resposta não-JSON: HTTP ${res.status}: ${text.slice(0, 200)} (children=${childIds.join(",")})`,
      };
    }
    if (!res.ok || data.error) {
      return {
        status: "dlq",
        reason: `Instagram carrossel: container pai falhou: HTTP ${res.status}: ${data.error?.message ?? text.slice(0, 200)} (children=${childIds.join(",")})`,
        createErrorCode: data.error?.code,
      };
    }
    if (!data.id) {
      return {
        status: "dlq",
        reason: `Instagram carrossel: container pai sem id: ${text.slice(0, 200)} (children=${childIds.join(",")})`,
      };
    }
    parentId = data.id;
  } catch (e) {
    const err = e as Error;
    const timeout = err.name === "AbortError" || err.name === "TimeoutError";
    return {
      status: "dlq",
      reason: `Instagram carrossel: container pai fetch ${timeout ? "timeout" : "failed"}: ${err.message} (children=${childIds.join(",")})`,
    };
  }

  // Poll OBRIGATÓRIO do container pai (#7630) — mesmo racional dos filhos:
  // o container CAROUSEL também processa antes de ficar publicável.
  const parentPoll = await pollInstagramContainerStatus(
    base, parentId, creds.accessToken, hasVideo ? Infinity : undefined, undefined, budget.left(),
  );
  if (!parentPoll.ok) {
    return { status: "dlq", reason: `Instagram carrossel: container pai (id=${parentId}) — ${parentPoll.reason}` };
  }

  // Passo 3: publicar o container pai — NENHUMA chamada aqui acontece se
  // qualquer passo acima retornou cedo. #14218: resposta ambígua (timeout,
  // 5xx, 2xx sem id, corpo ilegível) vira `send_unknown`, nunca `dlq` — o
  // `dlq` deixava o cron redisparar o carrossel inteiro e duplicar o post.
  // #14860: o 400 "Media ID is not available" repete o publish do MESMO pai.
  return publishInstagramContainer(base, creds, parentId, {
    label: "Instagram carrossel: media_publish",
    idSuffix: `(parent_id=${parentId})`,
    definiteFailure: "dlq",
    firstComment,
    notReadyBudget: budget,
  });
}

/** #16273 — códigos da Graph para erro do lado da Meta, que chegam com HTTP 400. */
export const GRAPH_SERVER_ERROR_CODES: ReadonlySet<number> = new Set([-1, 1, 2]);
/** #16273 — `status_code` que prova que o container não foi ao ar. */
const CONTAINER_NOT_PUBLISHED = new Set(["FINISHED", "ERROR", "EXPIRED"]);

/** #16273 — fatia do teto do carrossel reservada aos vídeos; o resto fica para os slides parados. */
export const CAROUSEL_VIDEO_BUDGET_SHARE = 0.65;
/** #16511 — espera entre consultas do container pai que chegou ao disparo sem estar pronto. */
const PREPARED_POLL_INTERVAL_MS = 10_000;

/**
 * #16273 — carrossel do Instagram com vídeo. Usa o mesmo fluxo de
 * `fireInstagramCarousel`; falha DEFINITIVA antes de o post existir (`dlq`)
 * cai no carrossel de `staticUrls`, os mesmos slides parados. Resposta ambígua
 * do publish (`send_unknown`) nunca cai: o post pode estar no ar.
 *
 * Um 4xx do próprio publish também não basta: a Meta usa HTTP 400 para erro
 * interno dela (`-1/2207001`, "Instagram server error"), e o guia manda
 * consultar o `status_code` do container quando o publish não devolve id
 * (developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/error-codes/
 * e .../content-publishing/). Sem essa confirmação, sair com a versão parada
 * poderia pôr dois posts no ar.
 *
 * Tempo: as duas tentativas dividem UM teto (`CAROUSEL_PREPUBLISH_DEADLINE_MS`),
 * então o disparo segue abaixo do `CLAIM_TTL_MS` da fila (#14219).
 */
async function fireInstagramMediaCarousel(
  media: CarouselMediaItem[],
  staticUrls: string[],
  caption: string,
  creds: InstagramCreds,
  firstComment?: string,
  deadlineMs: number = CAROUSEL_PREPUBLISH_DEADLINE_MS,
  prepared?: PreparedCarousel,
): Promise<FireOutcome> {
  const total = carouselBudget(deadlineMs);
  const videoBudget = carouselBudget(deadlineMs * CAROUSEL_VIDEO_BUDGET_SHARE);
  // #16511 — container já montado: só publica (sem resposta de status, tenta
  // publicar). Vencido ou recusado pela Meta (ERROR/EXPIRED), monta de novo.
  const base = `https://graph.facebook.com/${creds.apiVersion}`;
  const parent = prepared?.id;
  const parentStatus = parent ? await readContainerStatus(base, parent, creds.accessToken) : null;
  if (parent && parentStatus === "PUBLISHED") {
    console.warn(`[instagram-carousel] container ${parent} já estava PUBLISHED: tratado como disparado, sem republicar (#16511).${firstComment ? " O 1º comentário não sai: falta o id da mídia." : ""}`);
    return { status: "fired", containerId: parent };
  }
  let outcome: FireOutcome;
  if (!parent || parentStatus === "ERROR" || parentStatus === "EXPIRED") {
    outcome = await fireInstagramCarousel(media, caption, creds, firstComment, videoBudget);
  } else if (parentStatus === "IN_PROGRESS" && prepared.interrupted) {
    // Pode ser a publicação da volta que caiu, ainda em andamento. Montar outro
    // carrossel duplicaria o post.
    return {
      status: "send_unknown",
      containerId: parent,
      reason: `${SEND_UNKNOWN_PREFIX} container ${parent} IN_PROGRESS depois de um disparo interrompido: a publicação pode estar em andamento`,
    };
  } else {
    const waited = parentStatus === "IN_PROGRESS"
      ? await pollInstagramContainerStatus(base, parent, creds.accessToken, 20, PREPARED_POLL_INTERVAL_MS, videoBudget.left())
      : { ok: true as const };
    outcome = waited.ok
      ? await publishInstagramContainer(base, creds, parent, {
          label: "Instagram carrossel: media_publish",
          idSuffix: `(parent_id=${parent}, montado antes)`,
          definiteFailure: "dlq",
          firstComment,
          notReadyBudget: videoBudget,
        })
      : { status: "dlq", reason: `Instagram carrossel: container pai montado antes (id=${parent}) — ${waited.reason}` };
    // Limite de chamadas: a Meta recusou sem publicar e o container vale 24 h.
    // `failed` deixa o cron repetir o publish do MESMO container.
    if (outcome.status === "dlq" && outcome.publishErrorCode !== undefined && GRAPH_RATE_LIMIT_CODES.has(outcome.publishErrorCode)) {
      return { ...outcome, status: "failed" };
    }
  }
  if (outcome.status !== "dlq") return outcome;
  if (prepared?.note) outcome = { ...outcome, reason: `${outcome.reason} | montagem antecipada: ${prepared.note}` };
  if (outcome.containerId) {
    // O publish foi chamado: só segue com prova de que o post não saiu.
    const status = await readContainerStatus(base, outcome.containerId, creds.accessToken);
    if (status === "PUBLISHED") return { status: "fired", containerId: outcome.containerId, httpStatus: outcome.httpStatus };
    const serverSide = outcome.publishErrorCode !== undefined && GRAPH_SERVER_ERROR_CODES.has(outcome.publishErrorCode);
    // IN_PROGRESS é "ainda publicando" no guia da Meta; só o 9007 (mídia ainda
    // não disponível) o devolve sem nada ter sido publicado.
    const notPublished = CONTAINER_NOT_PUBLISHED.has(status ?? "") || (status === "IN_PROGRESS" && outcome.publishErrorCode === 9007);
    if (!notPublished || serverSide) {
      return {
        status: "send_unknown",
        containerId: outcome.containerId,
        httpStatus: outcome.httpStatus,
        reason: `${SEND_UNKNOWN_PREFIX} ${outcome.reason} (status do container: ${status ?? "não respondeu"})`,
      };
    }
  }
  console.error(`[instagram-carousel] carrossel com vídeo falhou antes de publicar, saindo com os slides parados (#16273): ${outcome.reason}`);
  const still = await fireInstagramCarousel(staticUrls, caption, creds, firstComment, total, true);
  if (still.status === "fired") return { ...still, videoFallback: outcome.reason };
  const reason = `${still.reason} | antes, com vídeo: ${outcome.reason}`;
  // Limite de chamadas já na criação: nada saiu, o cron tenta de novo (até MAX_RETRIES).
  if (still.status === "dlq" && still.createErrorCode !== undefined && GRAPH_RATE_LIMIT_CODES.has(still.createErrorCode)) {
    return { ...still, status: "failed", reason };
  }
  return { ...still, reason };
}

/**
 * Dispara um post no Threads via Threads API oficial da Meta (#3944 Parte B,
 * carrossel de imagem #5348).
 *
 * Ponto único de entrada do canal Threads — despacha pro caminho TEXT-only
 * (`fireThreadsText`, inalterado desde #3944 Parte B), imagem única
 * (`fireThreadsSingleImage`, #5348) ou carrossel (`fireThreadsCarousel`,
 * #5348) conforme a contagem de imagens resolvida por `resolveImageUrls` —
 * mesmo padrão de `fireInstagram` acima. Guard de tamanho (≤500 chars)
 * roda ANTES de qualquer dispatch, pros 3 caminhos: chunking agendado
 * (thread multi-post via reply_to_id) não é suportado aqui — encadear
 * chunks com retry automático arriscaria duplicar posts já publicados.
 * Textos >500 chars são rejeitados já no enqueue (index.ts::handleEnqueue);
 * este guard aqui é defesa em profundidade pra items legacy/inseridos fora
 * do enqueue normal.
 */
async function fireThreads(entry: QueueEntry, creds: ThreadsCreds, carouselDeadlineMs?: number): Promise<FireOutcome> {
  if (entry.text.length > 500) {
    return {
      status: "dlq",
      reason: "texto excede 500 chars — chunking agendado não suportado, ver #3944 Parte B",
    };
  }
  if (entry.media_type === "VIDEO") return fireThreadsVideo(entry, creds, carouselDeadlineMs);
  const images = resolveImageUrls(entry);
  if (images.length === 0) return fireThreadsText(entry.text, creds);
  if (images.length === 1) return fireThreadsSingleImage(images[0], entry.text, creds, carouselDeadlineMs);
  return fireThreadsCarousel(images, entry.text, creds, carouselDeadlineMs);
}

/** #16582 — intervalo entre consultas do container de vídeo do Threads. */
const THREADS_VIDEO_POLL_INTERVAL_MS = 5000;

/**
 * #16582 — vídeo do Threads com reserva na MESMA entry: falha definitiva antes
 * de o post existir sai como o carrossel (ou imagem/texto) da entry, nunca os
 * dois. Publish ambíguo, ou recusado sem prova de que o post não saiu, vira
 * `send_unknown` e a reserva não sai.
 *
 * Fluxo oficial: container `media_type=VIDEO` + `video_url`, consulta de
 * `status` até `FINISHED` e `threads_publish`
 * (https://developers.facebook.com/docs/threads/posts e /troubleshooting).
 *
 * As duas tentativas dividem um teto (`CAROUSEL_PREPUBLISH_DEADLINE_MS`), pelo
 * mesmo motivo do `CLAIM_TTL_MS` (#14219).
 */
async function fireThreadsVideo(
  entry: QueueEntry,
  creds: ThreadsCreds,
  deadlineMs: number = CAROUSEL_PREPUBLISH_DEADLINE_MS,
): Promise<FireOutcome> {
  const total = carouselBudget(deadlineMs);
  const video = carouselBudget(deadlineMs * CAROUSEL_VIDEO_BUDGET_SHARE);
  const base = `https://graph.threads.net/${creds.apiVersion}`;
  const outcome = await tryThreadsVideo(base, entry, creds, video);
  if (outcome.status !== "dlq") return outcome;
  console.error(`[threads-video] vídeo falhou antes de publicar, saindo com a reserva (#16582): ${outcome.reason}`);
  const { media_type: _m, video_url: _v, ...reserve } = entry;
  const still = await fireThreads(reserve, creds, total.left());
  if (still.status === "fired") return { ...still, videoFallback: outcome.reason };
  return { ...still, reason: `${still.reason} | antes, com vídeo: ${outcome.reason}` };
}

/** `dlq` = prova de que o vídeo não foi ao ar (a reserva pode sair). */
async function tryThreadsVideo(
  base: string,
  entry: QueueEntry,
  creds: ThreadsCreds,
  budget: PrepublishBudget,
): Promise<FireOutcome> {
  let containerId: string;
  try {
    const params = new URLSearchParams({
      media_type: "VIDEO",
      video_url: entry.video_url ?? "",
      text: entry.text,
      access_token: creds.accessToken,
    });
    const res = await fetch(`${base}/${creds.userId}/threads`, { method: "POST", body: params, signal: budget.fetchSignal() });
    const text = await res.text();
    let data: { id?: string; error?: ThreadsGraphError } | null = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (!res.ok || !data?.id) {
      return { status: "dlq", reason: `Threads /threads (VIDEO) HTTP ${res.status}: ${describeThreadsError(data?.error, text)}` };
    }
    containerId = data.id;
  } catch (e) {
    // Criar o container não publica nada: seguro cair na reserva.
    return { status: "dlq", reason: `Threads /threads (VIDEO) fetch falhou: ${(e as Error).message}` };
  }

  const poll = await pollThreadsContainerStatus(
    base, containerId, creds.accessToken, budget.left(), Number.MAX_SAFE_INTEGER, THREADS_VIDEO_POLL_INTERVAL_MS,
  );
  if (!poll.ok) return { status: "dlq", reason: poll.reason };

  const published = await publishThreadsCreation(base, creds, containerId, {
    label: "Threads vídeo: threads_publish",
    idSuffix: `(container_id=${containerId})`,
    definiteFailure: "dlq",
    notReadyBudget: budget,
  });
  if (published.status !== "dlq") return published;
  // A Meta usa 4xx também para erro interno dela (ver `fireInstagramMediaCarousel`):
  // a reserva só sai com o container provadamente não publicado.
  const status = await readThreadsContainerStatus(base, containerId, creds.accessToken);
  if (status === "PUBLISHED") return { status: "fired", containerId };
  const serverSide = published.publishErrorCode !== undefined && GRAPH_SERVER_ERROR_CODES.has(published.publishErrorCode);
  // 24 = "resource does not exist" (#14862): o publish não achou o container.
  const notPublished = CONTAINER_NOT_PUBLISHED.has(status ?? "") || (status === "IN_PROGRESS" && published.publishErrorCode === 24);
  if (serverSide || !notPublished) {
    return {
      status: "send_unknown",
      containerId,
      reason: `${SEND_UNKNOWN_PREFIX} ${published.reason} (status do container: ${status ?? "não respondeu"})`,
    };
  }
  return published;
}

/** `status` do container, ou `null` quando a Threads API não respondeu. */
async function readThreadsContainerStatus(base: string, containerId: string, accessToken: string): Promise<string | null> {
  try {
    const res = await fetch(`${base}/${containerId}?fields=status,error_message`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(REELS_VERIFY_FETCH_TIMEOUT_MS),
    });
    const data = (await res.json()) as { status?: unknown };
    return res.ok && typeof data.status === "string" ? data.status : null;
  } catch {
    return null;
  }
}

/**
 * Caminho TEXT-only original (#3944 Parte B, extraído sem alteração de
 * lógica pra `fireThreads` poder despachar por contagem de imagem, #5348).
 *
 * Sequência de 2 passos (idêntica a scripts/publish-threads.ts, modo imediato):
 *   (1) POST /{threads-user-id}/threads         → cria media container (media_type=TEXT)
 *   (2) POST /{threads-user-id}/threads_publish  → publica o container
 *
 * Sem poll de status — a Threads API não documenta/precisa desse passo pra
 * containers TEXT (publish-threads.ts local também não faz). Diferente dos
 * 2 caminhos com imagem abaixo, onde o poll é OBRIGATÓRIO (ver doc-comment
 * de `pollThreadsContainerStatus`).
 */
async function fireThreadsText(text: string, creds: ThreadsCreds): Promise<FireOutcome> {
  const base = `https://graph.threads.net/${creds.apiVersion}`;

  // Passo 1: criar media container
  let containerId: string;
  try {
    const params = new URLSearchParams({
      media_type: "TEXT",
      text,
      access_token: creds.accessToken,
    });
    const res = await fetch(`${base}/${creds.userId}/threads`, {
      method: "POST",
      body: params,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const resText = await res.text();
    let data: { id?: string; error?: { message?: string } };
    try {
      data = JSON.parse(resText);
    } catch {
      return { status: "failed", reason: `Threads /threads resposta não-JSON: HTTP ${res.status}: ${resText.slice(0, 200)}` };
    }
    if (!res.ok || data.error) {
      return {
        status: "failed",
        reason: `Threads /threads HTTP ${res.status}: ${data.error?.message ?? resText.slice(0, 200)}`,
      };
    }
    if (!data.id) {
      return { status: "failed", reason: `Threads /threads sem id: ${resText.slice(0, 200)}` };
    }
    containerId = data.id;
  } catch (e) {
    const err = e as Error;
    const timeout = err.name === "AbortError" || err.name === "TimeoutError";
    return { status: "failed", reason: `Threads /threads fetch ${timeout ? "timeout" : "failed"}: ${err.message}` };
  }

  // Passo 2: publicar o container
  return publishThreadsCreation(base, creds, containerId, {
    label: "Threads /threads_publish",
    idSuffix: `(container_id=${containerId})`,
    definiteFailure: "failed",
  });
}

/**
 * #11106 — passo `threads_publish`, compartilhado pelos 3 caminhos Threads
 * (texto, imagem única, carrossel). Mesma classificação do modo imediato do
 * `scripts/publish-threads.ts` (#11076, `publishThreadsContainer`):
 *
 * - **Ambíguo → `send_unknown`** (a Meta pode ter publicado, refazer duplica o
 *   post): fetch lançou (timeout/rede), HTTP 5xx, 2xx sem `id`, 2xx com corpo
 *   ilegível.
 * - **Falha definitiva → `definiteFailure`**: HTTP 4xx (ou `error` no corpo de
 *   um 2xx), resposta 4xx ilegível. Nada saiu; texto e imagem única seguem
 *   retriable (`failed`), o carrossel segue `dlq` como antes.
 */
async function publishThreadsCreation(
  base: string,
  creds: ThreadsCreds,
  creationId: string,
  opts: {
    label: string;
    idSuffix: string;
    definiteFailure: "failed" | "dlq";
    /** #14862 — carrossel: repete o publish no 400 code 24 dentro do que
     * resta deste orçamento. Ausente = 1 tentativa (texto, imagem única). */
    notReadyBudget?: PrepublishBudget;
  },
): Promise<FireOutcome> {
  const { notReadyBudget } = opts;
  const failures: string[] = [];
  for (let attempt = 1; ; attempt++) {
    const r = await publishThreadsCreationOnce(base, creds, creationId, {
      ...opts,
      signal: attempt === 1 || !notReadyBudget ? undefined : notReadyBudget.fetchSignal(),
    });
    if (!r.notReady || !notReadyBudget) return withEarlierFailures(r.outcome, failures);
    failures.push(`tentativa ${attempt}: ${r.notReady}`);
    if (!canRetryNotReadyPublish(attempt, notReadyBudget)) {
      return withEarlierFailures(r.outcome, failures.slice(0, -1));
    }
    console.warn(
      `[threads-carousel] threads_publish ainda sem o container (tentativa ${attempt}/${CAROUSEL_PUBLISH_NOT_READY_MAX_ATTEMPTS}): ` +
        `${r.notReady} ${opts.idSuffix} — espera ${CAROUSEL_PUBLISH_NOT_READY_RETRY_MS} ms e repete (#14862).`,
    );
    await new Promise((res) => setTimeout(res, CAROUSEL_PUBLISH_NOT_READY_RETRY_MS));
  }
}

/** Uma chamada de `threads_publish` — o corpo de `publishThreadsCreation`
 * antes do #14862. `notReady` vem preenchido quando a falha definitiva foi o
 * 400 code 24 (`isThreadsResourceNotReadyError`). */
async function publishThreadsCreationOnce(
  base: string,
  creds: ThreadsCreds,
  creationId: string,
  opts: { label: string; idSuffix: string; definiteFailure: "failed" | "dlq"; signal?: AbortSignal },
): Promise<{ outcome: FireOutcome; notReady?: string }> {
  const { label, idSuffix, definiteFailure } = opts;
  const ambiguous = (reason: string): { outcome: FireOutcome } => ({
    outcome: { status: "send_unknown", reason: `${SEND_UNKNOWN_PREFIX} ${reason}` },
  });
  let res: Response;
  let text: string;
  try {
    const params = new URLSearchParams({ creation_id: creationId, access_token: creds.accessToken });
    res = await fetch(`${base}/${creds.userId}/threads_publish`, {
      method: "POST",
      body: params,
      signal: opts.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (e) {
    const err = e as Error;
    const timeout = err.name === "AbortError" || err.name === "TimeoutError";
    return ambiguous(`${label} fetch ${timeout ? "timeout" : "failed"}: ${err.message} ${idSuffix}`);
  }
  const serverError = res.status >= 500;
  let data: { id?: string; error?: ThreadsGraphError } | null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  // #13193 — corpo `null` (ou outro valor não-objeto) é JSON válido, mas
  // `data.error` lançaria TypeError e a falha sairia como exceção genérica.
  // Trata como corpo sem JSON útil, igual ao laço do container pai.
  if (!data || typeof data !== "object") {
    const reason = `${label} resposta não-JSON: HTTP ${res.status}: ${text.slice(0, 200)} ${idSuffix}`;
    return res.ok || serverError ? ambiguous(reason) : { outcome: { status: definiteFailure, reason } };
  }
  if (!res.ok || data.error) {
    const reason = `${label} HTTP ${res.status}: ${describeThreadsError(data.error, text)} ${idSuffix}`;
    if (serverError) return ambiguous(reason);
    return {
      outcome: { status: definiteFailure, reason, ...(typeof data.error?.code === "number" && { publishErrorCode: data.error.code }) },
      ...(isThreadsResourceNotReadyError(data.error) && { notReady: summarizeThreadsHttpError(res.status, data.error) }),
    };
  }
  if (!data.id) return ambiguous(`${label} sem id: ${text.slice(0, 200)} ${idSuffix}`);
  return { outcome: { status: "fired", postId: data.id, httpStatus: res.status } };
}

/** Nº máximo de tentativas de poll do status de um container Threads antes
 * de desistir (fail-closed) — #5348. */
const THREADS_POLL_MAX_ATTEMPTS = 10;
/** Intervalo entre tentativas de poll (ms) — #5348. Total no pior caso:
 * ~9 × 2s = 18s de espera + até 10 fetches de ~30s cada só se cada um
 * travar no timeout (limite superior raro, não o caminho comum). */
const THREADS_POLL_INTERVAL_MS = 2000;

/**
 * #13100 — tentativas de criar o container PAI do carrossel Threads com os
 * MESMOS filhos já `FINISHED`. Na retro semanal de 261114 (`weekly-clicked`,
 * 7 filhos todos `FINISHED`) a criação do pai devolveu um único HTTP 400
 * "Invalid parameter" e o post foi direto pra DLQ, sem 2ª tentativa — com o
 * mesmo formato (7 filhos 1080x1350, legenda de ~430 chars, 1 link) saindo
 * normalmente no post `weekly-highlights` 16h antes e nas 15 semanas
 * anteriores. Criar o pai não publica nada (container não publicado expira
 * em 24h), então repetir a criação reaproveitando os filhos é seguro e
 * barato (1 POST por tentativa, nenhum filho recriado) — ao contrário de
 * re-tentar o carrossel inteiro no próximo ciclo do cron, que a decisão do
 * #5348 evita.
 */
export const THREADS_CAROUSEL_PARENT_MAX_ATTEMPTS = 3;
/** #13100 — espera entre tentativas de criação do pai (ms). */
export const THREADS_CAROUSEL_PARENT_RETRY_MS = 5000;

/** Corpo de `error` da Graph/Threads API com os campos de diagnóstico (#13100). */
export interface ThreadsGraphError extends GraphErrorBody {
  type?: string;
  error_user_title?: string;
  error_user_msg?: string;
  fbtrace_id?: string;
}

/**
 * #13100 — descreve o erro da Threads API com TUDO que a Meta manda, não só
 * `message`. "Invalid parameter" (code 100) é genérico; o motivo concreto
 * vem em `error_subcode`/`error_user_msg`, e o `fbtrace_id` é o que o
 * suporte da Meta pede. Antes só `message` ia pro `last_error` da DLQ, e a
 * falha da #13100 ficou sem como ser diagnosticada depois.
 */
export function describeThreadsError(error: ThreadsGraphError | undefined, rawText: string): string {
  if (!error || typeof error !== "object") return rawText.slice(0, 200);
  const head = error.message || rawText.slice(0, 200);
  const parts: string[] = head ? [head] : [];
  const meta: string[] = [];
  if (error.type) meta.push(`type=${error.type}`);
  if (typeof error.code === "number") meta.push(`code=${error.code}`);
  if (typeof error.error_subcode === "number") meta.push(`subcode=${error.error_subcode}`);
  if (error.is_transient === true) meta.push("is_transient=true");
  if (meta.length) parts.push(`(${meta.join(", ")})`);
  const user = [error.error_user_title, error.error_user_msg].filter((s) => typeof s === "string" && s.trim()).join(": ");
  if (user) parts.push(`— ${user}`);
  if (error.fbtrace_id) parts.push(`[fbtrace_id=${error.fbtrace_id}]`);
  return parts.join(" ");
}

/**
 * #13100 — códigos da Graph que não passam em 5 s: token inválido/expirado
 * (190) e permissão (10, 200). Repetir só gasta subrequest antes da DLQ.
 */
export const THREADS_PARENT_NON_RETRYABLE_CODES: ReadonlySet<number> = new Set([190, 10, 200]);

/**
 * #13100 — a falha HTTP na criação do pai merece outra tentativa? Sim quando
 * a Meta declara `is_transient: true`; não para auth/permissão
 * (`THREADS_PARENT_NON_RETRYABLE_CODES`) nem limite de taxa
 * (`GRAPH_RATE_LIMIT_CODES`, #10992 — não zera em segundos); sim para o resto
 * (code 100 "Invalid parameter" do incidente, 5xx, corpo não-JSON, sem id).
 */
export function isThreadsParentRetryable(error: ThreadsGraphError | undefined | null): boolean {
  if (!error || typeof error !== "object") return true;
  if (error.is_transient === true) return true;
  if (typeof error.code !== "number") return true;
  return !THREADS_PARENT_NON_RETRYABLE_CODES.has(error.code) && !GRAPH_RATE_LIMIT_CODES.has(error.code);
}

/**
 * #13100 — cria o container pai do carrossel (`media_type=CAROUSEL`), com até
 * `THREADS_CAROUSEL_PARENT_MAX_ATTEMPTS` tentativas sobre os mesmos filhos.
 * Só repete resposta HTTP com cara de passageira (`isThreadsParentRetryable`);
 * timeout/abort ou outra exceção do fetch para o laço na hora, para o pior
 * caso ficar perto do de antes da #13100 frente ao TTL do claim
 * (`CLAIM_TTL_MS`). O `reason` final lista o erro de CADA tentativa.
 */
async function createThreadsCarouselParent(
  base: string,
  creds: ThreadsCreds,
  childIds: string[],
  caption: string,
  budget?: ReturnType<typeof carouselBudget>,
): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  // #13193 — `errors` guarda o detalhe completo (vai pro console a cada
  // tentativa); `summaries` só `HTTP status + code/subcode`, para o `reason`
  // da DLQ não juntar 3 erros completos da Meta (~1-1,5 KB no e-mail de alerta).
  const errors: string[] = [];
  const summaries: string[] = [];
  for (let attempt = 1; attempt <= THREADS_CAROUSEL_PARENT_MAX_ATTEMPTS; attempt++) {
    // #14219 — sem tempo para outra tentativa: para com o que já falhou.
    if (budget?.exceeded()) {
      if (errors.length === 0) return { ok: false, reason: budget.reason("Threads carrossel: container pai", childIds.length) };
      break;
    }
    let failure: string;
    let summary: string;
    let retryable = true;
    try {
      const params = new URLSearchParams({
        media_type: "CAROUSEL",
        children: childIds.join(","),
        text: caption,
        access_token: creds.accessToken,
      });
      const res = await fetch(`${base}/${creds.userId}/threads`, {
        method: "POST",
        body: params,
        signal: budget ? budget.fetchSignal() : AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const text = await res.text();
      let data: { id?: string; error?: ThreadsGraphError } | null = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      if (!data || typeof data !== "object") {
        failure = `resposta não-JSON: HTTP ${res.status}: ${text.slice(0, 200)}`;
        summary = `HTTP ${res.status} resposta não-JSON`;
      } else if (!res.ok || data.error) {
        failure = `HTTP ${res.status}: ${describeThreadsError(data.error, text)}`;
        summary = summarizeThreadsHttpError(res.status, data.error);
        retryable = isThreadsParentRetryable(data.error);
      } else if (!data.id) {
        failure = `sem id: ${text.slice(0, 200)}`;
        summary = `HTTP ${res.status} sem id`;
      } else {
        if (attempt > 1) {
          console.warn(
            `[threads-carousel] container pai criado na tentativa ${attempt}/${THREADS_CAROUSEL_PARENT_MAX_ATTEMPTS} (antes: ${errors.join(" | ")})`,
          );
        }
        return { ok: true, id: data.id };
      }
    } catch (e) {
      const err = e as Error;
      const timeout = err.name === "AbortError" || err.name === "TimeoutError";
      failure = `fetch ${timeout ? "timeout" : "failed"}: ${err.message}`;
      summary = `fetch ${timeout ? "timeout" : "failed"}`;
      retryable = false;
    }
    errors.push(`tentativa ${attempt}: ${failure}`);
    summaries.push(`tentativa ${attempt}: ${summary}`);
    console.warn(
      `[threads-carousel] container pai falhou na tentativa ${attempt}/${THREADS_CAROUSEL_PARENT_MAX_ATTEMPTS}: ${failure} (children=${childIds.join(",")})`,
    );
    if (!retryable) break;
    if (attempt < THREADS_CAROUSEL_PARENT_MAX_ATTEMPTS) {
      const wait = budget ? Math.min(THREADS_CAROUSEL_PARENT_RETRY_MS, budget.left()) : THREADS_CAROUSEL_PARENT_RETRY_MS;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  const n = errors.length;
  // Anteriores resumidas, a última com o detalhe completo (#13193).
  const detail = [...summaries.slice(0, -1), errors[n - 1]].join(" | ");
  return {
    ok: false,
    reason: `Threads carrossel: container pai falhou após ${n} ${n === 1 ? "tentativa" : "tentativas"}: ${detail} (children=${childIds.join(",")})`,
  };
}

/**
 * #13193 — resumo curto de um erro HTTP da Threads API para as tentativas
 * anteriores à última no `reason` da DLQ: só status, code e subcode.
 */
export function summarizeThreadsHttpError(status: number, error: ThreadsGraphError | undefined): string {
  const meta: string[] = [];
  if (error && typeof error === "object") {
    if (typeof error.code === "number") meta.push(`code=${error.code}`);
    if (typeof error.error_subcode === "number") meta.push(`subcode=${error.error_subcode}`);
  }
  return meta.length ? `HTTP ${status} (${meta.join(", ")})` : `HTTP ${status}`;
}

/**
 * Faz polling do status de UM container Threads (imagem ou carrossel pai)
 * até `FINISHED`, `ERROR`/`EXPIRED`, ou esgotar `THREADS_POLL_MAX_ATTEMPTS`
 * — #5348.
 *
 * Diferente do poll BEST-EFFORT que `fireInstagramSingle` já faz pro
 * Instagram (2 tentativas, ~3s, segue pro publish mesmo sem confirmar): a
 * Threads API não garante `FINISHED` imediato pra containers de imagem
 * (achado da investigação da issue #5348) — publicar um `creation_id` cujo
 * container ainda está `IN_PROGRESS` falha na API. Este poll é portanto
 * OBRIGATÓRIO e FAIL-CLOSED: qualquer resultado que não seja `FINISHED`
 * dentro do orçamento de tentativas retorna falha em vez de seguir pro
 * publish às cegas. Nunca poll infinito: o teto de tentativas é fixo
 * (`THREADS_POLL_MAX_ATTEMPTS`), não recursivo/sem limite.
 *
 * #5348 self-review (silent-failure-hunter): a 1ª versão abortava no
 * PRIMEIRO erro transitório (timeout de fetch, HTTP não-2xx, resposta
 * não-JSON) em vez de consumir o orçamento de tentativas — um único blip de
 * rede em QUALQUER das até 10 tentativas derrubava o post inteiro pra DLQ,
 * mesmo com 9 tentativas ainda disponíveis. Corrigido pra reservar o abort
 * IMEDIATO só pro sinal REAL e informativo da própria Threads API
 * (`status: "ERROR"`/`"EXPIRED"` — o container está de fato quebrado,
 * re-tentar o poll não muda isso) — mesmo padrão que o script local
 * `scripts/publish-threads.ts::waitForContainerReady` já usava pra esse
 * mesmo endpoint. Erro transitório (fetch/HTTP/parse) loga um warning e cai
 * pro mesmo sleep-and-retry do `IN_PROGRESS`, só falhando de fato quando as
 * tentativas se esgotam de verdade.
 *
 * `permanent: true` no retorno de falha (só no branch `ERROR`/`EXPIRED`)
 * sinaliza ao caller que re-tentar a chamada NÃO vai ajudar — usado por
 * `fireThreadsSingleImage` pra decidir `dlq` (não-retriable) vs `failed`
 * (retriable via `retry_count`) sem duplicar essa lógica de classificação.
 */
async function pollThreadsContainerStatus(
  base: string,
  containerId: string,
  accessToken: string,
  // #14219 — teto total de tempo de parede (ms), passado pelo carrossel e,
  // desde o #14301, pela imagem única, com o que resta de
  // `CAROUSEL_PREPUBLISH_DEADLINE_MS`. Undefined = sem teto.
  deadlineMs?: number,
  // #16582 — vídeo transcodifica por mais tempo: o teto passa a ser só o de tempo.
  maxAttempts: number = THREADS_POLL_MAX_ATTEMPTS,
  intervalMs: number = THREADS_POLL_INTERVAL_MS,
): Promise<{ ok: true } | { ok: false; reason: string; permanent: boolean }> {
  const deadline = deadlineMs === undefined ? Infinity : Date.now() + deadlineMs;
  const remaining = () => deadline - Date.now();
  const sleep = () => new Promise((r) => setTimeout(r, Math.max(0, Math.min(intervalMs, remaining()))));
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (remaining() <= 0) {
      return {
        ok: false,
        permanent: false,
        reason:
          `Threads container não ficou FINISHED dentro do teto total de ` +
          `${Math.round((deadlineMs ?? 0) / 1000)}s do poll — container_id=${containerId}, fail-closed (não publica).`,
      };
    }
    try {
      // Token vai no header Authorization, nunca na query string (#7779).
      const res = await fetch(`${base}/${containerId}?fields=status,error_message`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        // O timeout do fetch nunca passa do que resta do teto total.
        signal: AbortSignal.timeout(Math.max(1, Math.min(FETCH_TIMEOUT_MS, remaining()))),
      });
      const text = await res.text();
      let data: { status?: string; error_message?: string; error?: { message?: string } };
      try {
        data = JSON.parse(text);
      } catch {
        console.warn(
          `[threads-poll] resposta não-JSON na tentativa ${attempt}/${maxAttempts} (container_id=${containerId}): HTTP ${res.status}: ${text.slice(0, 200)} — tratado como transitório, tentando de novo.`,
        );
        if (attempt < maxAttempts) await sleep();
        continue;
      }
      if (!res.ok || data.error) {
        console.warn(
          `[threads-poll] HTTP ${res.status} na tentativa ${attempt}/${maxAttempts} (container_id=${containerId}): ${data.error?.message ?? text.slice(0, 200)} — tratado como transitório, tentando de novo.`,
        );
        if (attempt < maxAttempts) await sleep();
        continue;
      }
      if (data.status === "FINISHED") return { ok: true };
      if (data.status === "ERROR" || data.status === "EXPIRED") {
        return {
          ok: false,
          permanent: true,
          reason: `Threads container status=${data.status} (container_id=${containerId})${data.error_message ? `: ${data.error_message}` : ""}`,
        };
      }
      // IN_PROGRESS (ou estado transitório desconhecido) — segue tentando.
    } catch (e) {
      const err = e as Error;
      const timeout = err.name === "AbortError" || err.name === "TimeoutError";
      console.warn(
        `[threads-poll] fetch ${timeout ? "timeout" : "failed"} na tentativa ${attempt}/${maxAttempts} (container_id=${containerId}): ${err.message} — tratado como transitório, tentando de novo.`,
      );
    }
    if (attempt < maxAttempts) {
      await sleep();
    }
  }
  return {
    ok: false,
    permanent: false,
    reason:
      `Threads container nunca ficou FINISHED após ${THREADS_POLL_MAX_ATTEMPTS} tentativas ` +
      `(~${Math.round((THREADS_POLL_MAX_ATTEMPTS * THREADS_POLL_INTERVAL_MS) / 1000)}s) — ` +
      `container_id=${containerId}, fail-closed (não publica).`,
  };
}

/**
 * Dispara um post Threads com UMA imagem (#5348) — container `media_type:
 * "IMAGE"` + poll OBRIGATÓRIO (ver `pollThreadsContainerStatus`) + publish.
 * Extraído de `fireThreadsCarousel` como caso N=1 explícito porque a Graph
 * API do Threads não aceita `media_type: "CAROUSEL"` com um único child —
 * imagem única usa o container `IMAGE` direto, sem container pai.
 *
 * #5348 self-review (code-reviewer + silent-failure-hunter, independentes):
 * diferente de `fireThreadsCarousel` (N containers interdependentes — um
 * re-try do zero recriaria todos, daí `dlq` sempre), este é estruturalmente
 * uma chamada ISOLADA de 2-3 passos, o mesmo formato de `fireInstagramSingle`
 * (que usa `status:"failed"`/retriable pro passo 1 E pro passo 2 — nunca
 * `dlq`). Falha na CRIAÇÃO do container (antes de qualquer efeito colateral
 * publicado) e falha DEFINITIVA no PUBLISH (4xx) são `"failed"`, retriable via
 * `retry_count` normal, igual ao Instagram. Resposta AMBÍGUA do publish
 * (timeout, 5xx, 2xx sem id) é `send_unknown`, nunca refeita (#11106 — a
 * premissa antiga "`threads_publish` só publica quando bem-sucedido" não vale
 * quando a resposta se perde: a Meta pode ter publicado).
 * Só a falha do POLL usa `poll.permanent` pra decidir: `ERROR`/`EXPIRED`
 * (container genuinamente quebrado, re-tentar não muda o resultado) vira
 * `dlq`; timeout de tentativas esgotadas (`permanent:false` — pode ter sido
 * só lentidão do lado da Meta) vira `failed`, retriable.
 */
async function fireThreadsSingleImage(
  imageUrl: string,
  caption: string,
  creds: ThreadsCreds,
  deadlineMs: number = CAROUSEL_PREPUBLISH_DEADLINE_MS,
): Promise<FireOutcome> {
  const base = `https://graph.threads.net/${creds.apiVersion}`;
  // #14301 — mesmo teto do carrossel (#14219) na fase antes do publish (POST
  // do container + poll). Sem ele, o pior caso (30 s de POST + 10 polls de até
  // 30 s + 9 × 2 s + 30 s de publish, cerca de 378 s) passava do
  // `CLAIM_TTL_MS` (300 s): outra volta tomava o claim vencido e o post saía 2
  // vezes. Teto estourado = nada publicado: `failed` (retriable), como o poll
  // esgotado.
  const budget = carouselBudget(deadlineMs);

  let containerId: string;
  try {
    const params = new URLSearchParams({
      media_type: "IMAGE",
      image_url: imageUrl,
      text: caption,
      access_token: creds.accessToken,
    });
    const res = await fetch(`${base}/${creds.userId}/threads`, {
      method: "POST",
      body: params,
      signal: budget.fetchSignal(),
    });
    const text = await res.text();
    let data: { id?: string; error?: { message?: string } };
    try {
      data = JSON.parse(text);
    } catch {
      return { status: "failed", reason: `Threads /threads (IMAGE) resposta não-JSON: HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    if (!res.ok || data.error) {
      return { status: "failed", reason: `Threads /threads (IMAGE) HTTP ${res.status}: ${data.error?.message ?? text.slice(0, 200)}` };
    }
    if (!data.id) {
      return { status: "failed", reason: `Threads /threads (IMAGE) sem id: ${text.slice(0, 200)}` };
    }
    containerId = data.id;
  } catch (e) {
    const err = e as Error;
    const timeout = err.name === "AbortError" || err.name === "TimeoutError";
    return { status: "failed", reason: `Threads /threads (IMAGE) fetch ${timeout ? "timeout" : "failed"}: ${err.message}` };
  }

  const poll = await pollThreadsContainerStatus(base, containerId, creds.accessToken, budget.left());
  if (!poll.ok) return { status: poll.permanent ? "dlq" : "failed", reason: poll.reason };

  return publishThreadsCreation(base, creds, containerId, {
    label: "Threads /threads_publish",
    idSuffix: `(container_id=${containerId})`,
    definiteFailure: "failed",
  });
}

/**
 * Dispara um carrossel Threads (#5348) — fluxo de 3 passos da Threads API,
 * mesmo padrão de `fireInstagramCarousel` acima, com UMA diferença
 * estrutural: poll de status é OBRIGATÓRIO em CADA container (filhos E o
 * pai), não best-effort:
 *   1. N containers filhos (`media_type: "IMAGE"`, `is_carousel_item: true`),
 *      1 POST por imagem na ordem da lista — cada um seguido de poll
 *      obrigatório até `FINISHED` antes do próximo passo poder usá-lo.
 *   2. 1 container pai (`media_type: "CAROUSEL"`, `children=[ids]`, `text`
 *      = caption) — seguido do MESMO poll obrigatório. A criação do pai tem
 *      até `THREADS_CAROUSEL_PARENT_MAX_ATTEMPTS` tentativas sobre os mesmos
 *      filhos (#13100) — é a única repetição dentro do carrossel.
 *   3. `threads_publish` do container pai.
 *
 * Falha parcial (mesma decisão de escopo do #4153/Instagram): se QUALQUER
 * passo falhar — inclusive o poll de um único container filho — o post
 * inteiro é abortado e o outcome é SEMPRE "dlq", nunca "failed"/retriable:
 * publicar um carrossel incompleto é pior que não publicar (o texto do post
 * promete N itens), e re-tentar do zero recriaria N containers a cada ciclo
 * do cron sem garantia de sucesso.
 */
async function fireThreadsCarousel(
  imageUrls: string[],
  caption: string,
  creds: ThreadsCreds,
  deadlineMs: number = CAROUSEL_PREPUBLISH_DEADLINE_MS,
): Promise<FireOutcome> {
  // Defesa em profundidade — mesmo padrão de fireInstagramCarousel: o enqueue
  // (index.ts::handleEnqueue) já barra >CAROUSEL_MAX_ITEMS, isto cobre
  // entries legacy/inseridas fora do caminho normal.
  if (imageUrls.length > CAROUSEL_MAX_ITEMS) {
    return {
      status: "dlq",
      reason: `Threads carrossel: ${imageUrls.length} imagens excede o máximo de ${CAROUSEL_MAX_ITEMS} da Graph API`,
    };
  }

  const base = `https://graph.threads.net/${creds.apiVersion}`;
  const childIds: string[] = [];
  // #14219 — teto da fase antes do publish (POSTs dos containers + polls).
  const budget = carouselBudget(deadlineMs);

  for (let i = 0; i < imageUrls.length; i++) {
    const imageUrl = imageUrls[i];
    let childId: string;
    if (budget.exceeded()) {
      return { status: "dlq", reason: budget.reason(`Threads carrossel: child container ${i + 1}/${imageUrls.length}`, childIds.length) };
    }
    try {
      const params = new URLSearchParams({
        media_type: "IMAGE",
        image_url: imageUrl,
        is_carousel_item: "true",
        access_token: creds.accessToken,
      });
      const res = await fetch(`${base}/${creds.userId}/threads`, {
        method: "POST",
        body: params,
        signal: budget.fetchSignal(),
      });
      const text = await res.text();
      let data: { id?: string; error?: ThreadsGraphError };
      try {
        data = JSON.parse(text);
      } catch {
        return {
          status: "dlq",
          reason: `Threads carrossel: child container ${i + 1}/${imageUrls.length} resposta não-JSON: HTTP ${res.status}: ${text.slice(0, 200)} (containers já criados: ${childIds.length})`,
        };
      }
      if (!res.ok || data.error) {
        return {
          status: "dlq",
          reason: `Threads carrossel: child container ${i + 1}/${imageUrls.length} falhou: HTTP ${res.status}: ${describeThreadsError(data.error, text)} (containers já criados: ${childIds.length})`,
        };
      }
      if (!data.id) {
        return {
          status: "dlq",
          reason: `Threads carrossel: child container ${i + 1}/${imageUrls.length} sem id: ${text.slice(0, 200)} (containers já criados: ${childIds.length})`,
        };
      }
      childId = data.id;
    } catch (e) {
      const err = e as Error;
      const timeout = err.name === "AbortError" || err.name === "TimeoutError";
      return {
        status: "dlq",
        reason: `Threads carrossel: child container ${i + 1}/${imageUrls.length} fetch ${timeout ? "timeout" : "failed"}: ${err.message} (containers já criados: ${childIds.length})`,
      };
    }

    // Poll OBRIGATÓRIO — o próximo passo (container pai) referencia este
    // filho por id; usá-lo antes de FINISHED falha na API.
    const childPoll = await pollThreadsContainerStatus(base, childId, creds.accessToken, budget.left());
    if (!childPoll.ok) {
      return {
        status: "dlq",
        reason: `Threads carrossel: child container ${i + 1}/${imageUrls.length} (id=${childId}) — ${childPoll.reason} (containers já criados: ${childIds.length + 1})`,
      };
    }
    childIds.push(childId);
  }

  // Passo 2: container pai — media_type=CAROUSEL + children (ordem
  // preservada) + text (caption só entra no pai, mesmo padrão do Instagram).
  // #13100: até THREADS_CAROUSEL_PARENT_MAX_ATTEMPTS tentativas com os mesmos
  // filhos, e o erro completo da Meta (code/subcode/user_msg/fbtrace_id).
  const parent = await createThreadsCarouselParent(base, creds, childIds, caption, budget);
  if (!parent.ok) return { status: "dlq", reason: parent.reason };
  const parentId = parent.id;

  // Poll OBRIGATÓRIO do container pai — mesmo racional dos filhos.
  const parentPoll = await pollThreadsContainerStatus(base, parentId, creds.accessToken, budget.left());
  if (!parentPoll.ok) {
    return { status: "dlq", reason: `Threads carrossel: container pai (id=${parentId}) — ${parentPoll.reason}` };
  }

  // Passo 3: publicar o container pai (#11106: resposta ambígua vira send_unknown).
  // #14862: o 400 code 24 repete o publish do MESMO pai.
  return publishThreadsCreation(base, creds, parentId, {
    label: "Threads carrossel: threads_publish",
    idSuffix: `(parent_id=${parentId})`,
    definiteFailure: "dlq",
    notReadyBudget: budget,
  });
}

/**
 * Ponto único de dispatch — branch por `entry.channel` (default "linkedin"
 * pra backward-compat com entries no KV de produção anteriores a #3817, que
 * nunca tinham esse campo).
 */
export async function fireQueueEntry(entry: QueueEntry, config: FireConfig): Promise<FireOutcome> {
  const channel = entry.channel ?? "linkedin";

  if (channel === "instagram") {
    // #10823 — conta por entry; ausente = diar.ia.br (backward-compat).
    if (entry.ig_account === "vjpixel") {
      if (!config.instagramVjpixel) {
        return {
          status: "dlq",
          reason:
            "channel=instagram, ig_account=vjpixel mas credenciais (INSTAGRAM_VJPIXEL_ACCOUNT_ID/INSTAGRAM_VJPIXEL_ACCESS_TOKEN) não configuradas",
        };
      }
      return fireInstagram(entry, config.instagramVjpixel, config.reelsPollIntervalMs, config.reelsPollDeadlineMs, config.carouselDeadlineMs, config.carouselContainer);
    }
    if (!config.instagram) {
      return {
        status: "dlq",
        reason:
          "channel=instagram mas credenciais Instagram (INSTAGRAM_BUSINESS_ACCOUNT_ID/INSTAGRAM_ACCESS_TOKEN) não configuradas",
      };
    }
    return fireInstagram(entry, config.instagram, config.reelsPollIntervalMs, config.reelsPollDeadlineMs, config.carouselDeadlineMs, config.carouselContainer);
  }

  if (channel === "threads") {
    if (!config.threads) {
      return {
        status: "dlq",
        reason: "channel=threads mas credenciais Threads (THREADS_ACCESS_TOKEN/THREADS_USER_ID) não configuradas",
      };
    }
    return fireThreads(entry, config.threads, config.carouselDeadlineMs);
  }

  // channel === "linkedin" (ou ausente — default de backward-compat)

  // #11121/#10983 — repost e comentário como página: API direta, nunca Make.
  if (isPageApiAction(entry)) {
    if (!config.linkedin) {
      return {
        status: "dlq",
        reason: `channel=linkedin action=${entry.action} como página mas credenciais da API direta do LinkedIn (LINKEDIN_ACCESS_TOKEN/LINKEDIN_AUTHOR_URN) não configuradas — ver #8816`,
      };
    }
    if (entry.action === "repost") {
      if (!entry.target_post_urn) return { status: "dlq", reason: "action=repost sem target_post_urn" };
      return fireLinkedInRepost(entry.target_post_urn, entry.text, config.linkedin);
    }
    return fireLinkedInPageComment(entry, config.linkedin);
  }

  // #8052 (reverte o guard fail-fast do #8050): `image_urls` com mais de 1
  // item agora publica via API DIRETA do LinkedIn (`fireLinkedInCarousel`),
  // em vez do webhook Make (que só encaminha `image_url` singular e nunca
  // leu `image_urls`) — mesmo padrão de ramificação de `fireInstagram`/
  // `fireThreads` (Instagram/Threads: > 1 imagem = carrossel, Graph/Threads
  // API direta, sem Make).
  const linkedInImages = resolveImageUrls(entry);

  // #8055 — documento PDF (carrossel semanal). Vem antes do carrossel de
  // imagens: `image_urls`, quando presente junto, é o fallback dele.
  if (entry.document_url) {
    if (!config.linkedin) {
      return {
        status: "dlq",
        reason:
          "channel=linkedin com documento (document_url) mas credenciais da API direta do LinkedIn (LINKEDIN_ACCESS_TOKEN/LINKEDIN_AUTHOR_URN) não configuradas — ver #8055",
      };
    }
    return fireLinkedInDocument(entry.document_url, entry.document_title ?? "", entry.text, config.linkedin, linkedInImages, config.carouselDeadlineMs);
  }

  if (linkedInImages.length > 1) {
    if (!config.linkedin) {
      return {
        status: "dlq",
        reason:
          "channel=linkedin com carrossel (image_urls) mas credenciais da API direta do LinkedIn (LINKEDIN_ACCESS_TOKEN/LINKEDIN_AUTHOR_URN) não configuradas — ver #8052",
      };
    }
    return fireLinkedInCarousel(
      linkedInImages,
      entry.text,
      config.linkedin,
      carouselBudget(config.carouselDeadlineMs ?? CAROUSEL_PREPUBLISH_DEADLINE_MS),
    );
  }

  const webhookTarget: WebhookTarget = entry.webhook_target ?? "diaria";
  const action: QueueAction = entry.action ?? "post";

  // (#3662/#3667) guard compartilhado — action=comment só é suportado por
  // webhookTarget=pixel. Ver guards.ts pro histórico completo do bug.
  if (isUnsupportedCommentTarget(action, webhookTarget)) {
    return {
      status: "dlq",
      reason: `action=comment mas webhook_target=${webhookTarget} (só "pixel" suporta comment)`,
    };
  }

  let webhookUrl: string;
  if (webhookTarget === "pixel") {
    if (!config.pixelWebhookUrl) {
      return { status: "dlq", reason: "webhook_target=pixel mas MAKE_PIXEL_WEBHOOK_URL não configurado" };
    }
    webhookUrl = config.pixelWebhookUrl;
  } else {
    webhookUrl = config.webhookUrl;
  }

  return fireLinkedIn(entry, webhookUrl, config.apiKey);
}
