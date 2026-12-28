/**
 * publish-threads.ts (#2479)
 *
 * Publica posts no Threads (d1, d2 — ou d1, d2, d3) via Threads API oficial da Meta.
 * A Threads API é separada da Graph API do Instagram/Facebook: app próprio + token
 * de longa duração + Threads user ID.
 *
 * Fluxo de 2 passos da Threads API:
 *   (1) POST /{threads-user-id}/threads      → cria media container (text + image_url)
 *   (2) POST /{threads-user-id}/threads_publish → publica o container
 *
 * Limite do Threads: 500 chars por post. Sem `--schedule`, se o texto exceder
 * 500 chars, o post é publicado como cadeia (thread): o primeiro post contém
 * os primeiros 500 chars, e os subsequentes encadeiam via reply_to_id —
 * análogo a um thread no Twitter/X.
 *
 * Fonte do texto (#4294, substitui o fallback do #3992): SÓ a seção
 * `# Curto` de 03-social.md (texto único compartilhado com X/Twitter, ≤280
 * chars, escrito por `social-curto`) — cabe inteiro nos 500 chars do Threads
 * sem truncar. **Sem fallback** — mesmo contrato de `prep-twitter-posts.ts`
 * (#3994): destaque ausente ou incompleto em `# Curto` vira skip, nunca um
 * post improvisado a partir de `# Social`/`# Facebook`. O fallback antigo já
 * estava quebrado na prática: procurava `# Facebook`, seção que o #3991
 * colapsou em `# Social`, então o último degrau nem casava mais — e o texto
 * de `# Social`/`# Facebook` nunca carrega o CTA `{edition_url}` do #4285
 * (só `# Curto`, escrito por `social-curto`, tem o placeholder), então o
 * fallback sairia sem link nenhum quando de fato disparasse.
 *
 * Guard não-fatal de conteúdo (#4294, mesmo padrão do #3277): se o texto do
 * post não contiver a URL da edição resolvida (`_internal/05-edition-url.txt`),
 * loga um warn em `data/run-log.jsonl` — nunca bloqueia o dispatch.
 *
 * AGENDAMENTO (#3944 Parte B): a Threads API NÃO tem agendamento nativo —
 * `threads_publish` sempre publica no instante da chamada. `--schedule`
 * enfileira o post no Worker `diaria-linkedin-cron` (mesmo Worker do
 * LinkedIn/Instagram, estendido pra `channel: "threads"`), que dispara no
 * horário exato via Durable Object alarm. **Suporta só posts de 1 chunk
 * (≤500 chars)** — chunking agendado (thread multi-post) não é implementado
 * no Worker: um retry automático no meio do encadeamento duplicaria posts já
 * publicados. Textos maiores falham no enqueue com motivo claro; publique
 * manualmente sem `--schedule` ou encurte o texto.
 *
 * Sem `--schedule` (default): publica imediato, sem passar pelo Worker —
 * comportamento inalterado, com chunking normal pra textos longos.
 *
 * Credenciais (runtime-only):
 *   THREADS_ACCESS_TOKEN — token de longa duração do app Threads da Meta
 *   THREADS_USER_ID      — Threads user ID da conta @diar.ia.br
 *
 * Se as env vars estiverem ausentes, o script encerra com exit 0 (skip gracioso) —
 * Threads é best-effort, não bloqueia outros canais (análogo a publish-instagram.ts).
 *
 * Uso:
 *   npx tsx scripts/publish-threads.ts \
 *     --edition-dir data/editions/260624/ \
 *     [--schedule]          # enfileira no Worker em vez de publicar imediato (#3944 Parte B)
 *     [--skip-existing]     # pula posts já em 06-social-published.json (default: true)
 *     [--no-skip-existing]  # força re-publicação de TODOS (global)
 *     [--retry d2[,um]]     # re-tenta SÓ esses posts (failed/send_unknown; recusa os já publicados/agendados) — #11105
 *     [--partial-root-completed dN] # registra conclusão manual, sem publicar nem agendar (#11146)
 *     [--partial-root-deleted] # com --retry: libera thread multi-chunk parcial cuja raiz o editor apagou — #11131
 *
 * `--schedule` requer o MESMO Worker já usado pelo LinkedIn/Instagram:
 *   DIARIA_LINKEDIN_CRON_URL / DIARIA_LINKEDIN_CRON_TOKEN no env, OU
 *   publishing.social.linkedin.cloudflare_worker_url em platform.config.json
 *   (mesma instância de Worker — não é um Worker separado pro Threads).
 *
 * Resume-aware: lê 06-social-published.json e pula posts threads já publicados.
 * Append imediato após cada post para proteger contra crash.
 *
 * Output: appends em {edition-dir}/_internal/06-social-published.json
 */

import { loadProjectEnv } from "./lib/env-loader.ts";
loadProjectEnv(); // carrega .env antes de process.env access

import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { appendSocialPosts, PostEntry, RESUME_SKIP_STATUSES, readSocialPublished, resolveSubtype } from "./lib/social-published-store.ts";
// #6095/#6104 — leitura best-effort de 06-public-images.json; mora na lib
// desde o #14125 e segue exportada daqui (testes e callers antigos).
import { loadPublicImagesFile } from "./lib/public-images-file.ts";
export { loadPublicImagesFile };
import { formatRetryOutsideDispatch, parseRetryIdList, RETRYABLE_STATUSES, retryIdsOutsideDispatch } from "./lib/social-retry.ts"; // #13076; #13089 id fora do envio
import { parseDestaqueHeaders } from "./lint-social-md.ts";
import { extractSection, extractDestaqueBlock, assertNoScaffolding } from "./lib/extract-section.ts"; // #2834 fonte única (era duplicada aqui/publish-instagram.ts/lint-social-md.ts); #4309 — extração do `## dN` + guard de scaffolding
import { toSocialPostText } from "./lib/social-post-text.ts"; // #6862 — Threads não renderiza markdown; #10441 ponto único do texto de post
import { parseArgs, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts"; // #2834 — substitui parseArgs local
import { runCli } from "./lib/cli-exit.ts";
import { computeScheduledAt } from "./compute-social-schedule.ts"; // #3944 Parte B — mesmo fallback_schedule usado por LinkedIn/Facebook/Instagram
import { isNoVideoEdition } from "./lib/diaria/d1-no-video.ts"; // #15025: sem vídeo, sem desvio do vertical
import { destaqueScheduledIn, recordDailyRotationFailSoft, useMelhorScheduledIn } from "./lib/social-schedule-rotation-record.ts"; // #10305, #10541
import {
  dailyWorkerEnqueueFailure,
  dailyWorkerQueueIdempotencyKey,
  enqueueDailyWorkerPost,
  type DailyWorkerEnqueueResult,
  isRetryOverFiredKey,
  isWorkerSendUnknownEntry,
  workerRetryAlreadyFiredFailure,
  workerSendUnknownManualHint,
} from "./lib/daily-worker-enqueue.ts"; // #14010, #14243, #14252, #14300
import { logEvent } from "./lib/run-log.ts"; // #4294 — guard não-fatal de edition_url ausente
import { injectVideoLinkWithinLimit } from "./lib/diaria/d1-video-link.ts"; // #10772
import { readD1VideoUrlForPosts as readD1VideoUrl } from "./lib/diaria/d1-video-link-file.ts"; // #10772; no-video.json vence a URL (#12588)
import { chooseThreadsTopicTag } from "./lib/threads-topic-tag.ts"; // #11664 — 1ª hashtag = topic tag escolhido
import { tagEditionUrlInText } from "./lib/edition-url.ts"; // #4295 — UTM per-channel na URL já resolvida
import { THREADS_EDITION_UTM } from "./lib/shared/utm-registry.ts"; // #4295
import {
  finalizeUseMelhorPostText,
  planUseMelhorDispatch,
  reportUseMelhorImageFallback,
  reportUseMelhorPlan,
  reportUseMelhorSkip,
  resolveUseMelhorImages,
  summarizeUseMelhor,
  useMelhorDispatchIds,
  type UseMelhorReadyPlan,
} from "./lib/use-melhor-dispatch.ts"; // #9568 — 4º post (USE MELHOR)
import { resolveNarrativeVideo, resolveSocialCarousel, withNetworkCta } from "./lib/narrative-carousel.ts"; // #16582
import { resolveCarouselImageUrls } from "./lib/daily-carousel-card.ts"; // #6095 — carrossel diário reusado (Instagram já usa este helper)
import { isCarouselSwipeIndicatorEnabled } from "./lib/carousel-swipe-indicator.ts"; // #14893 — capa do carrossel com o indicador
import { resolveEditionDirArgOrExit } from "./lib/resolve-edition-dir-arg.ts"; // #9427
import {
  THREADS_API_VERSION,
  THREADS_TEXT_MAX_CHARS,
  createThreadsContainer as createContainer,
  fetchThreadsPermalink as fetchPermalink,
  publishThreadsContainer as publishContainer,
  waitForThreadsContainer,
  ThreadsApiError,
} from "./lib/threads-api.ts"; // #10772 — cliente compartilhado com o vertical do perfil pessoal
import { resolveSocialWorkerToken, resolveSocialWorkerUrl, WorkerQueueError, type WorkerQueuePayload } from "./lib/worker-queue-client.ts"; // #14062

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Threads API (graph.threads.net): cliente compartilhado em scripts/lib/threads-api.ts (#10772).

/** Limite de caracteres por post no Threads. */
export const THREADS_CHAR_LIMIT = THREADS_TEXT_MAX_CHARS;

/**
 * Extrai a lista de destaques da seção `# Curto` do 03-social.md.
 * Sem fallback (#4294, mesmo contrato de `extractDestaquesFromCurto` em
 * `prep-twitter-posts.ts` #3994): se a seção `# Curto` não existe, retorna
 * `[]` — nunca cai pra `# Threads`/`# Facebook`/`# Social`.
 */
export function extractDestaquesFromSocialMd(socialMd: string): string[] {
  const section = extractSection(socialMd, "Curto");
  if (section === null) return [];
  return parseDestaqueHeaders(section);
}

/**
 * Extrai o texto do post `# Curto` para um destaque específico.
 * Retorna `null` se a seção `# Curto` ou o destaque dentro dela não existir
 * — nunca lança nem cai pra outra seção (#4294, mesmo contrato de
 * `extractCurtoText` em `prep-twitter-posts.ts` #3994).
 */
export function extractPostText(
  socialMd: string,
  destaque: string,
  editionUrl: string | null = null,
): string | null {
  // Normalizar CRLF → LF
  const normalized = socialMd.replace(/\r\n/g, "\n");

  const section = extractSection(normalized, "Curto");
  if (section === null) return null;

  // #4309: terminador corrigido via helper compartilhado (era `\n## d\d+\b`,
  // vazaria seções irmãs não-`## dN` — latente aqui hoje, mas mesma classe do
  // bug ativado em publish-instagram.ts/publish-facebook.ts).
  const dText = extractDestaqueBlock(section, destaque);
  if (dText === null) return null;
  // #8758: `social-curto` escreve `{edition_url}` literal por design; ele só
  // some do 03-social.md se `resolve-edition-url.ts --validate-social` rodou.
  // Substituir aqui (a partir de _internal/05-edition-url.txt) ANTES do guard —
  // senão o guard trata o estado esperado como erro e bloqueia todo o canal.
  // Sem editionUrl, o placeholder segue sendo recusado (genuinamente não resolvido).
  const text = editionUrl ? dText.trim().replaceAll("{edition_url}", editionUrl) : dText.trim();
  assertNoScaffolding(text, `destaque '${destaque}' (threads)`);
  // #6862: Threads não renderiza markdown — ver docstring de
  // lib/strip-markdown-emphasis.ts (nunca fazer isso na fonte).
  return toSocialPostText(text);
}

/**
 * Guard não-fatal (#4294, mesmo padrão do guard anti-placeholder #3277): true
 * quando `text` contém `editionUrl` literal. Pure — só string match, exposta
 * pra ser testável sem fixture em disco.
 */
export function textContainsEditionUrl(text: string, editionUrl: string): boolean {
  return text.includes(editionUrl);
}

/**
 * Emite o warning não-fatal (#4294) quando o texto de um post Threads não
 * contém a URL da edição resolvida — stderr + `data/run-log.jsonl` (nível
 * warn, via `logEvent`). NUNCA bloqueia o dispatch — o caller publica o texto
 * mesmo assim. Extraída de `main()` pra ser testável isoladamente, mesmo
 * padrão de `warnUnresolvedPlaceholders` (`resolve-edition-url.ts`, #3277).
 *
 * `rootDir` é repassado a `logEvent` (default `undefined` → cai pro
 * `process.cwd()` de `logEvent`). `main()` sempre passa um root explícito
 * (`ROOT` do repo, ou `--log-root-dir` em teste) pelo mesmo motivo de
 * `resolve-edition-url.ts`: sem isso, testes que spawnam o CLI poluiriam
 * `data/run-log.jsonl` real com edições fictícias.
 */
export function warnMissingEditionUrl(
  destaque: string,
  text: string,
  editionUrl: string,
  editionId: string | null,
  rootDir?: string,
): void {
  console.warn(
    `AVISO (#4294 guard edition_url — não-fatal): texto do Threads (destaque ${destaque}) ` +
      `não contém a URL da edição resolvida (${editionUrl}). O post será publicado mesmo assim.`,
  );
  logEvent(
    {
      edition: editionId,
      stage: 5,
      agent: "publish-threads",
      level: "warn",
      message: `#4294: texto do Threads (destaque ${destaque}) não contém a URL da edição resolvida — dispatch NÃO bloqueado`,
      details: { destaque, edition_url: editionUrl, text_preview: text.slice(0, 120) },
    },
    rootDir,
  );
}

/**
 * Divide um texto longo em chunks de no máximo `maxLen` chars,
 * quebrando em espaços (não no meio de palavras).
 * Retorna lista com 1+ chunks. Se o texto cabe em um único post,
 * retorna `[text]` sem modificação.
 */
export function splitIntoThreadChunks(text: string, maxLen = THREADS_CHAR_LIMIT): string[] {
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLen) {
    // Procurar o último espaço antes do limite
    let cut = remaining.lastIndexOf(" ", maxLen - 1);
    if (cut <= 0) {
      // Sem espaço (ou espaço na posição 0) — cortar no limite duro para
      // evitar chunk vazio quando cut=0.
      cut = maxLen;
    }
    const chunk = remaining.slice(0, cut).trim();
    if (chunk.length > 0) {
      chunks.push(chunk);
    }
    remaining = remaining.slice(cut).trim();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

/**
 * Passo 1: cria media container de TEXTO no Threads (`media_type=TEXT`,
 * `reply_to_id` opcional pro encadeamento). Cliente em `scripts/lib/threads-api.ts`
 * (#10772), compartilhado com o vertical do perfil pessoal.
 */
async function createThreadsContainer(
  userId: string,
  accessToken: string,
  text: string,
  replyToId: string | null,
  apiVersion: string,
): Promise<string> {
  return createContainer(userId, accessToken, { mediaType: "TEXT", text, replyToId }, apiVersion);
}

/** Intervalo entre polls de status do container, em ms (#3995). */
export const CONTAINER_POLL_INTERVAL_MS = 1000;
/** Máximo de polls antes de desistir e tentar publicar mesmo assim (#3995). */
export const CONTAINER_POLL_MAX_ATTEMPTS = 10;

/**
 * Aguarda o container ficar pronto (`status: FINISHED`) antes de publicar
 * (#3995). Achado na investigação: em 260724, 2 de 3 destaques falharam com
 * `HTTP 400 code=24 subcode=4279009 "Media not found"` no `/threads_publish`
 * chamado LOGO APÓS `createThreadsContainer` retornar um `container_id` —
 * propagação assíncrona do lado da Meta, não problema de token/permissão.
 *
 * Timeout limitado ({@link CONTAINER_POLL_MAX_ATTEMPTS} × {@link CONTAINER_POLL_INTERVAL_MS}
 * ≈ 10s) — se esgotar sem `FINISHED`, segue pra `publishThreadsContainer`
 * mesmo assim (best-effort). `status: ERROR`/`EXPIRED` abortam cedo com a
 * mensagem da API; 401 (ou 400 com code 190, token inválido) num poll também.
 * Token no header Authorization, nunca na query string (#7779).
 */
export async function waitForContainerReady(
  containerId: string,
  accessToken: string,
  apiVersion: string,
  sleepFn: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<void> {
  await waitForThreadsContainer(containerId, accessToken, apiVersion, {
    maxAttempts: CONTAINER_POLL_MAX_ATTEMPTS,
    intervalMs: CONTAINER_POLL_INTERVAL_MS,
    onTimeout: "continue",
    sleep: sleepFn,
  });
}

/**
 * Passo 2: publica o container criado no passo 1 (`creation_id`).
 * Retorna o media_id do post publicado.
 */
async function publishThreadsContainer(
  userId: string,
  accessToken: string,
  containerId: string,
  apiVersion: string,
): Promise<string> {
  return publishContainer(userId, accessToken, containerId, apiVersion);
}

/**
 * #11076 — o `threads_publish` terminou sem resposta conclusiva (rede/timeout,
 * 5xx, 2xx sem `id` usável): a Meta pode já ter publicado. Quem recebe isto
 * NÃO deve refazer o envio — refazer duplica o post público.
 */
export class ThreadsAmbiguousSendError extends Error {
  /** #11131 — a raiz já estava no ar quando um chunk seguinte ficou ambíguo. */
  readonly partial?: ThreadPartialPublish;
  constructor(message: string, partial?: ThreadPartialPublish) {
    super(message);
    this.name = "ThreadsAmbiguousSendError";
    if (partial) this.partial = partial;
  }
}

/**
 * #11131 — thread multi-chunk que parou no meio: a raiz (chunk 1) e as
 * respostas até `chunksPublished` estão confirmadas no ar. Refazer a thread
 * inteira duplicaria a raiz, então o id vai pro store e o `--retry` recusa.
 */
export interface ThreadPartialPublish {
  rootMediaId: string;
  /** Chunks com `threads_publish` confirmado (>= 1: a raiz). */
  chunksPublished: number;
}

/** #11131 — falha DEFINITIVA num chunk >= 2: a raiz já está no ar. */
export class ThreadsPartialThreadError extends Error {
  readonly partial: ThreadPartialPublish;
  constructor(message: string, partial: ThreadPartialPublish) {
    super(message);
    this.name = "ThreadsPartialThreadError";
    this.partial = partial;
  }
}

export type ThreadsTextPublishOutcome =
  | { kind: "published"; rootMediaId: string; attempts: number }
  | { kind: "send_unknown"; reason: string; attempts: number; partial?: ThreadPartialPublish }
  | { kind: "failed"; reason: string; attempts: number; partial?: ThreadPartialPublish };

function partialOf(e: unknown): ThreadPartialPublish | undefined {
  return e instanceof ThreadsAmbiguousSendError || e instanceof ThreadsPartialThreadError ? e.partial : undefined;
}

/**
 * #11076 — retry do post de texto. Falha definitiva (4xx, container
 * ERROR/EXPIRED, timeout do processamento — nada saiu) segue com backoff até
 * `maxAttempts`; envio ambíguo (`ThreadsAmbiguousSendError`) PARA na hora e vira
 * `send_unknown`. Multi-chunk nunca refaz (o chunk 1 pode estar no ar).
 */
export async function publishTextWithRetry(
  publishFn: () => Promise<string>,
  opts: { multiChunk: boolean; sleep?: (ms: number) => Promise<void>; log?: (m: string) => void },
): Promise<ThreadsTextPublishOutcome> {
  const maxAttempts = opts.multiChunk ? 1 : 3;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = opts.log ?? (() => {});
  let lastError = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return { kind: "published", rootMediaId: await publishFn(), attempts: attempt };
    } catch (e: any) {
      lastError = e?.message ?? String(e);
      log(`Attempt ${attempt}/${maxAttempts} failed: ${lastError}`);
      const partial = partialOf(e);
      if (e instanceof ThreadsAmbiguousSendError) {
        return { kind: "send_unknown", reason: lastError, attempts: attempt, ...(partial && { partial }) };
      }
      // #11131 — raiz no ar: nunca refazer, nem com maxAttempts > 1.
      if (partial) return { kind: "failed", reason: lastError, attempts: attempt, partial };
      if (attempt < maxAttempts) await sleep(Math.pow(2, attempt - 1) * 1000); // 1s, 2s
    }
  }
  return { kind: "failed", reason: lastError, attempts: maxAttempts };
}

/** #11131 — passos de rede de um chunk, injetáveis pra testar o encadeamento sem fetch. */
export interface ThreadChunkSteps {
  createContainer: (text: string, replyToId: string | null) => Promise<string>;
  waitReady: (containerId: string) => Promise<void>;
  publishContainer: (containerId: string) => Promise<string>;
}

/**
 * Encadeia os chunks: publica o primeiro e responde cada seguinte ao anterior
 * (`reply_to_id`). Retorna o media_id da raiz.
 *
 * #11131 — falha num chunk >= 2 sai com a raiz já no ar: o erro carrega
 * `partial` (id da raiz + chunks confirmados) — `ThreadsAmbiguousSendError` se
 * o `threads_publish` ficou ambíguo, `ThreadsPartialThreadError` se falhou de vez.
 */
export async function publishThreadChunks(chunks: string[], steps: ThreadChunkSteps): Promise<string> {
  let rootMediaId: string | null = null;
  let replyToId: string | null = null;

  for (let i = 0; i < chunks.length; i++) {
    try {
      const containerId = await steps.createContainer(chunks[i], replyToId);
      await steps.waitReady(containerId); // #3995
      const mediaId = await steps.publishContainer(containerId);
      if (i === 0) rootMediaId = mediaId;
      replyToId = mediaId; // próximo post encadeia a partir deste
    } catch (e: any) {
      if (rootMediaId === null) throw e;
      const partial: ThreadPartialPublish = { rootMediaId, chunksPublished: i };
      const msg = `chunk ${i + 1}/${chunks.length}: ${e?.message ?? String(e)}`;
      if (e instanceof ThreadsAmbiguousSendError) throw new ThreadsAmbiguousSendError(msg, partial);
      throw new ThreadsPartialThreadError(msg, partial);
    }
  }

  if (rootMediaId === null) {
    throw new Error("publishThread: chunks array vazio — texto do post não pode ser vazio");
  }
  return rootMediaId;
}

/** Publica um post (possivelmente encadeado) no Threads. Retorna o media_id da raiz. */
async function publishThread(
  userId: string,
  accessToken: string,
  chunks: string[],
  apiVersion: string,
): Promise<string> {
  return publishThreadChunks(chunks, {
    createContainer: (text, replyToId) => createThreadsContainer(userId, accessToken, text, replyToId, apiVersion),
    waitReady: (containerId) => waitForContainerReady(containerId, accessToken, apiVersion),
    publishContainer: async (containerId) => {
      try {
        return await publishThreadsContainer(userId, accessToken, containerId, apiVersion);
      } catch (e) {
        // #11076 — só o threads_publish é ambíguo: criar container/poll não publica nada.
        if (e instanceof ThreadsApiError && e.sendMayHaveSucceeded) throw new ThreadsAmbiguousSendError(e.message);
        throw e;
      }
    },
  });
}

/**
 * #16582 — enfileira o vídeo aprovado do destaque, com as pinturas paradas de
 * reserva na mesma entry. 400 do Worker (versão sem `media_type: "VIDEO"`, ou
 * URL recusada) é recusa antes de gravar: a reserva é enfileirada na mesma
 * chave. Qualquer outro erro propaga (pode ter gravado).
 */
export async function enqueueThreadsPost<P extends WorkerQueuePayload>(
  payload: P,
  video: { url: string } | null,
  send: (p: P) => Promise<DailyWorkerEnqueueResult>,
): Promise<{ response: DailyWorkerEnqueueResult; format: "video" | "video_parado" | null }> {
  if (!video) return { response: await send(payload), format: null };
  try {
    return { response: await send({ ...payload, media_type: "VIDEO", video_url: video.url }), format: "video" };
  } catch (e) {
    if (!(e instanceof WorkerQueueError) || e.status !== 400) throw e;
    console.warn(`AVISO threads/${payload.destaque}: Worker recusou o vídeo (${e.message}) — enfileirando a reserva (#16582)`);
    return { response: await send(payload), format: "video_parado" };
  }
}

/** #11105 — ids aceitos por `--retry` (destaques + 4º post USE MELHOR). */
export const THREADS_RETRY_IDS = ["d1", "d2", "d3", "um"] as const;

/**
 * #11105 — `--retry d2[,d3]`: re-tenta SÓ esses posts. Antes, a única saída
 * de um `send_unknown` era `--no-skip-existing`, que é global e republicava
 * todos os destaques já `published`. `null` = flag ausente (comportamento de
 * sempre). Flag sem valor ou id fora de `THREADS_RETRY_IDS` = erro.
 */
export function parseRetryIds(
  raw: string | undefined,
  flagWithoutValue: boolean,
): { ok: true; ids: Set<string> | null } | { ok: false; error: string } {
  // #13076 — regra compartilhada com o Instagram e o carrossel semanal.
  return parseRetryIdList(raw, flagWithoutValue, THREADS_RETRY_IDS, { noun: "os posts", example: "--retry d2 ou --retry d2,um" });
}

// Status que o resume trata como "já tentado, não refazer" (#11076): RESUME_SKIP_STATUSES, compartilhado (#13074).
// #11105 — o que `--retry` aceita refazer: RETRYABLE_STATUSES, compartilhado (#13076).

export type ThreadsDispatchDecision =
  | { action: "dispatch" }
  /** Pula e reporta o post existente (resume normal). */
  | { action: "skip-existing"; existing: PostEntry }
  /** Fora do `--retry`: não é tocado nesta execução. */
  | { action: "not-selected" }
  /** Pedido em `--retry`, mas o post já saiu/está agendado: refazer duplicaria. */
  | { action: "retry-refused"; existing: PostEntry }
  /** #11131 — thread multi-chunk parcial (raiz no ar): refazer duplicaria a raiz. */
  | { action: "retry-refused-partial"; existing: PostEntry; rootMediaId: string }
  /**
   * #11131 — resume (sem `--retry`) diante de thread parcial: pula SEMPRE,
   * qualquer status e mesmo com `--no-skip-existing` — re-despachar duplicaria a raiz.
   */
  | { action: "skip-partial"; existing: PostEntry; rootMediaId: string };

/** #11131 — id da raiz já no ar, gravado numa entrada `failed`/`send_unknown` multi-chunk. */
export function partialRootMediaId(entry: PostEntry | undefined): string | null {
  const id = entry?.threads_partial_root_media_id;
  return typeof id === "string" && id ? id : null;
}

/** #11146 — registra a conclusão manual sem perder a identidade da raiz. */
export function completePartialThread(entry: PostEntry | undefined): PostEntry {
  const root = partialRootMediaId(entry);
  if (!entry || entry.platform !== "threads" || resolveSubtype(entry) !== "main" ||
      !RETRYABLE_STATUSES.has(entry.status) || !root?.trim()) {
    throw new Error("--partial-root-completed exige uma entrada Threads principal failed/send_unknown com threads_partial_root_media_id válido.");
  }
  const completed: PostEntry = { ...entry, status: "published", threads_media_id: root };
  delete completed.threads_partial_root_media_id;
  delete completed.reason;
  return completed;
}

/**
 * #11105 — decide se um post entra nesta execução. Puro (testável sem rede).
 * `--retry` restringe aos ids pedidos e só refaz `failed`/`send_unknown`;
 * fora dele, o resume de sempre (`--no-skip-existing` continua global), exceto
 * thread parcial com a raiz no ar, que é sempre pulada (#11131).
 */
export function decideThreadsDispatch(
  d: string,
  existing: PostEntry | undefined,
  opts: { skipExisting: boolean; retryIds: Set<string> | null; partialRootDeleted?: boolean },
): ThreadsDispatchDecision {
  if (opts.retryIds) {
    if (!opts.retryIds.has(d)) return { action: "not-selected" };
    if (existing && !RETRYABLE_STATUSES.has(existing.status)) return { action: "retry-refused", existing };
    // #11131 — raiz da thread no ar: só refaz com o editor declarando que a apagou.
    const root = partialRootMediaId(existing);
    if (existing && root && !opts.partialRootDeleted) return { action: "retry-refused-partial", existing, rootMediaId: root };
    return { action: "dispatch" };
  }
  // #11131 — `failed` parcial não está em RESUME_SKIP_STATUSES: sem este guard o resume refazia a thread.
  const partialRoot = partialRootMediaId(existing);
  if (existing && partialRoot) return { action: "skip-partial", existing, rootMediaId: partialRoot };
  if (opts.skipExisting && existing && RESUME_SKIP_STATUSES.has(existing.status)) {
    return { action: "skip-existing", existing };
  }
  return { action: "dispatch" };
}

/** #11105 — resumo do JSON de saída; `send_unknown` tem contador próprio (antes sumia: `published: 0, failed: 0`). */
export function summarizeThreadsResults(results: PostEntry[], skippedCount: number) {
  return {
    total: results.length,
    published: results.filter((r) => r.status === "published").length,
    failed: results.filter((r) => r.status === "failed").length,
    send_unknown: results.filter((r) => r.status === "send_unknown").length,
    skipped: skippedCount, // contador dedicado (não tautologia de results)
  };
}

/**
 * #11105 — aviso final dos `send_unknown`: o que não saiu se refaz com `--retry`.
 * #11131 — thread parcial (raiz no ar) nunca entra na sugestão de `--retry` puro.
 * #14252 — o `send_unknown` do 409 do Worker também não: `--retry` devolve o
 * mesmo 409, então a dica é conferir o perfil e postar à mão.
 */
export function threadsSendUnknownWarnings(results: PostEntry[]): string[] {
  const out: string[] = [];
  const ambiguous = results.filter((r) => r.status === "send_unknown" && !partialRootMediaId(r));
  const retryIds = ambiguous.filter((r) => !isWorkerSendUnknownEntry(r)).map((r) => r.destaque);
  if (retryIds.length > 0) {
    out.push(
      `ATENÇÃO threads: ${retryIds.length} post(s) com envio ambíguo (${retryIds.join(", ")}) — ` +
        `conferir o perfil do Threads; o que não saiu se refaz com --retry ${retryIds.join(",")}.`,
    );
  }
  for (const r of ambiguous.filter((x) => isWorkerSendUnknownEntry(x))) out.push(workerSendUnknownManualHint(`threads/${r.destaque}`));
  return out;
}

/** #11105 — instrução de recuperação de um `send_unknown`: re-tenta só aquele post. */
export function sendUnknownRecoveryHint(d: string): string {
  return `Conferir o perfil do Threads; se o post não saiu, rodar com --retry ${d} (re-tenta só este post).`;
}

/**
 * #11131 — instrução de recuperação de uma thread parcial: a raiz está no ar,
 * então `--retry` puro duplicaria. Registrar conclusão manual ou remover todos os chunks antes.
 */
export function partialThreadRecoveryHint(d: string, partial: ThreadPartialPublish, totalChunks: number): string {
  return (
    `A raiz da thread (media_id ${partial.rootMediaId}) já está no ar com ${partial.chunksPublished} de ${totalChunks} chunk(s) confirmados. ` +
    `NÃO rodar --retry ${d} sozinho (duplicaria a raiz): completar a thread respondendo à raiz no Threads e registrar com --partial-root-completed ${d}, ` +
    `ou conferir e apagar também as respostas dos chunks (apagar só a raiz pode deixar respostas órfãs e visíveis), apagar a raiz e rodar --retry ${d} --partial-root-deleted.`
  );
}

/**
 * Busca o permalink público do post recém-publicado no Threads.
 * Best-effort: se falhar, retorna null (o post foi publicado com sucesso,
 * só não temos o link canônico). Implementação em `scripts/lib/threads-api.ts`.
 */
export async function fetchThreadsPermalink(
  mediaId: string,
  accessToken: string,
  apiVersion: string,
): Promise<string | null> {
  return fetchPermalink(mediaId, accessToken, apiVersion);
}

/**
 * #9568: peças do 4º post (item USE MELHOR) pro Threads. Pure. Texto = `## um`
 * de `# Curto` (mesmo texto curto do X), com `{edition_url}` resolvido, UTM
 * do canal (`utm_source=threads`, igual aos destaques) e `utm_content=usemelhor`.
 * Imagens: carrossel tipográfico de N slides quando completo, senão post só
 * texto (mesmo comportamento dos destaques no Threads). Sem `## um` em
 * `# Curto` → `{ ok: false }` (o caller pula só o 4º post).
 */
export function buildUseMelhorThreadsPost(input: {
  socialMd: string;
  plan: UseMelhorReadyPlan;
  images: Record<string, { url?: string }> | undefined;
  editionUrl: string | null;
}): { ok: true; text: string; carouselUrls: string[] | null } | { ok: false; reason: string } {
  let text: string | null;
  try {
    text = extractPostText(input.socialMd, "um", input.editionUrl);
  } catch (e) {
    return { ok: false, reason: `texto '## um' de '# Curto' inválido: ${(e as Error).message}` };
  }
  if (!text) return { ok: false, reason: "'## um' ausente ou vazio em '# Curto'" };
  // Mesmo guard não-fatal dos destaques (#4294): texto sem o link da edição
  // sai assim mesmo, mas avisa (a checagem usa o texto ainda sem UTM).
  if (input.editionUrl && !textContainsEditionUrl(text, input.editionUrl)) {
    console.warn(
      `AVISO (#4294 guard edition_url — não-fatal): texto do Threads (4º post 'um') não contém a URL da edição resolvida (${input.editionUrl}).`,
    );
  }
  if (input.editionUrl) text = tagEditionUrlInText(text, input.editionUrl, THREADS_EDITION_UTM);
  text = finalizeUseMelhorPostText(text);
  const { carouselUrls } = resolveUseMelhorImages(input.images, input.plan);
  return { ok: true, text, carouselUrls };
}

async function main(): Promise<number | void> {
  if (refuseDryRunValue(process.argv.slice(2), "publish-threads")) return 1;
  const { flags, values } = parseArgs(process.argv.slice(2));
  const editionDirArg = values["edition-dir"];
  if (!editionDirArg) {
    console.error("ERRO: --edition-dir é obrigatório.");
    return 1;
  }
  const editionDir = resolveEditionDirArgOrExit(editionDirArg, { root: ROOT }); // #9427
  // Operação apenas local: não depende de texto, credenciais ou canal habilitado.
  if (values["partial-root-completed"] !== undefined || flags.has("partial-root-completed")) {
    const id = values["partial-root-completed"];
    if (!id || !/^(d[123]|um)$/.test(id)) {
      console.error("ERRO: --partial-root-completed exige um único id: d1, d2, d3 ou um.");
      return 1;
    }
    if (["retry", "partial-root-deleted", "no-skip-existing", "schedule", "dry-run", "test-mode"].some(
      (key) => flags.has(key) || values[key] !== undefined,
    )) {
      console.error("ERRO: --partial-root-completed não pode ser combinado com opções de dispatch, retry ou simulação.");
      return 1;
    }
    const publishedPath = resolve(editionDir, "_internal/06-social-published.json");
    try {
      const state = readSocialPublished(publishedPath);
      const entries = state.posts.filter((p) => p.platform === "threads" && p.destaque === id && resolveSubtype(p) === "main");
      if (entries.length !== 1) throw new Error("Exige exatamente uma entrada Threads principal existente para o id informado.");
      appendSocialPosts(publishedPath, [completePartialThread(entries[0])]);
      console.log(`Threads ${id}: conclusão manual registrada como published, preservando o id da raiz.`);
      return 0;
    } catch (error) {
      console.error(`ERRO: ${(error as Error).message}`);
      return 1;
    }
  }
  const skipExisting = !flags.has("no-skip-existing");
  // #11105 — `--retry d2[,d3]`: re-tenta só esses posts (recuperação de send_unknown).
  const retryParsed = parseRetryIds(values["retry"], flags.has("retry"));
  if (!retryParsed.ok) {
    console.error(`ERRO: ${retryParsed.error}`);
    return 1;
  }
  const retryIds = retryParsed.ids;
  // #11131 — o editor apagou a raiz de uma thread parcial: libera o --retry dela.
  const partialRootDeleted = flags.has("partial-root-deleted");
  if (partialRootDeleted && !retryIds) {
    console.warn("AVISO: --partial-root-deleted só tem efeito junto com --retry dN — ignorado nesta execução (#11131).");
  }
  const isTest = flags.has("test-mode");
  const isDryRun = flags.has("dry-run");
  const doSchedule = flags.has("schedule"); // #3944 Parte B
  // #4294 code-review (#3277 pattern): --log-root-dir é override SÓ pra
  // teste — sem ela, o guard de edition_url ausente sempre grava em
  // `{ROOT}/data/run-log.jsonl` (ROOT = raiz do repo, cwd-independente).
  // Testes que spawnam o CLI via subprocess apontam pro próprio tmpdir pra
  // não poluir o log real com warns fabricados.
  const logRootDirArg = values["log-root-dir"];
  const logRootDir = logRootDirArg ? resolve(ROOT, logRootDirArg) : ROOT;

  // #3944 Parte B — mesmo guard de platform.config.json que publish-instagram.ts
  // já tinha: permite ao editor desligar o canal via config (decisão editorial),
  // sem mexer em credenciais. Checar ANTES delas — o canal fica bloqueado até
  // o editor reativar, mesmo com env vars válidas.
  const gateConfig = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
  const threadsGateConfig = gateConfig?.publishing?.social?.threads;
  if (threadsGateConfig?.enabled === false) {
    console.warn(
      `SKIP: Threads bloqueado via platform.config.json (publishing.social.threads.enabled=false).\n` +
        `Motivo: ${threadsGateConfig.disabled_reason || "não especificado"}\n` +
        "Reative setando publishing.social.threads.enabled:true quando pronto.",
    );
    return 0;
  }

  // #3944 Parte B — Resolver Worker URL/token quando --schedule é passado.
  // Reusa o MESMO Worker do LinkedIn/Instagram (`diaria-linkedin-cron`,
  // generalizado em #3817 e estendido pra `channel: "threads"` aqui) — mesma
  // fila KV, mesmo endpoint /queue, mesmos env vars.
  let workerUrl = "";
  let workerToken = "";
  const platformConfig = gateConfig; // já lido acima pro gate de enabled:false
  if (doSchedule) {
    workerUrl = resolveSocialWorkerUrl(platformConfig, { preferSlot: "threads" });
    workerToken = resolveSocialWorkerToken();
    // Mesmo fail-fast de publish-instagram.ts (#3817): sem Worker configurado,
    // --schedule não tem pra onde ir — a Threads API não agenda nativo, então
    // não existe fallback de fire-now "que ao menos publica"; abortar é mais
    // seguro que publicar às cegas.
    if (!workerUrl || !workerToken) {
      console.error(
        [
          "ERRO: --schedule passado mas o Cloudflare Worker não está configurado.",
          "  DIARIA_LINKEDIN_CRON_URL: " + (workerUrl ? "set" : "MISSING"),
          "  DIARIA_LINKEDIN_CRON_TOKEN: " + (workerToken ? "set (length=" + workerToken.length + ")" : "MISSING"),
          "",
          "A Threads API não agenda nativamente (#3944 Parte B) — sem o Worker",
          "não há como agendar. Resolução:",
          "  1. Confirmar .env com DIARIA_LINKEDIN_CRON_TOKEN",
          "  2. Confirmar platform.config.json (ou env DIARIA_LINKEDIN_CRON_URL)",
          "     com cloudflare_worker_url em publishing.social.linkedin (ou .threads)",
          "  3. OU rodar SEM --schedule pra publicar imediatamente conscientemente",
        ].join("\n"),
      );
      return 2;
    }
  }

  // Carregar credenciais — env vars obrigatórias em runtime
  const threadsUserId = process.env.THREADS_USER_ID || "";
  const accessToken = process.env.THREADS_ACCESS_TOKEN || "";
  const apiVersion = process.env.THREADS_API_VERSION || THREADS_API_VERSION;

  // Best-effort: se creds ausentes, skip gracioso (exit 0, não exit 1).
  // Threads é dispatch best-effort — análogo a publish-instagram.ts (#2486).
  // Exit 1 mascararia violations de consent de LinkedIn/Facebook nos outros canais.
  if (!threadsUserId || !accessToken) {
    const missing = [
      !threadsUserId && "THREADS_USER_ID",
      !accessToken && "THREADS_ACCESS_TOKEN",
    ]
      .filter(Boolean)
      .join(", ");
    console.warn(
      `SKIP: ${missing} ausente(s) — Threads não publicado nesta edição.\n` +
        "Configure em .env para habilitar o Threads.\n" +
        "  THREADS_USER_ID: Threads user ID da conta @diar.ia.br\n" +
        "  THREADS_ACCESS_TOKEN: token de longa duração do app Threads da Meta",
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

  // Extrair data da edição do nome do diretório (#3944 Parte B — mesmo
  // padrão de publish-instagram.ts, usado por computeScheduledAt no modo --schedule).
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

  // #6095 — carrossel diário (capa + 3 parágrafos + CTA): lido best-effort,
  // igual ao Facebook (Threads daily não exigia imagem antes, então ausência
  // do arquivo/slides nunca é erro — só significa "sem carrossel", mesmo
  // comportamento de hoje). Resolvido 1x fora do loop (não muda por destaque).
  const publicImagesPath = resolve(editionDir, "06-public-images.json");
  const publicImages = loadPublicImagesFile(publicImagesPath);

  // Extrair destaques da seção '# Curto' — sem fallback (#4294)
  const destaques = extractDestaquesFromSocialMd(socialMd);
  const results: PostEntry[] = [];
  let skippedCount = 0;
  // #4294 — destaques que viraram skip por ausência/incompletude em '# Curto'
  // (distinto de skippedCount, que também conta "já publicado" via resume).
  const skippedNoCurto: Array<{ destaque: string; reason: string }> = [];
  // #4294 — guard não-fatal de edition_url ausente no texto (ver loop abaixo).
  const editionUrlFile = resolve(editionDir, "_internal", "05-edition-url.txt");
  // #8758: lido 1x — usado pra resolver `{edition_url}` antes do guard de scaffolding.
  const resolvedEditionUrl = existsSync(editionUrlFile)
    ? readFileSync(editionUrlFile, "utf8").trim() || null
    : null;
  // #10772: URL do vídeo do dia (opcional) pro texto do D1.
  const d1Video = readD1VideoUrl(editionDir);
  if (d1Video.warning) console.warn(`AVISO threads/d1: ${d1Video.warning}`);

  const tagAndAppend = (entry: PostEntry): void => {
    if (isTest) entry.is_test = true;
    appendSocialPosts(publishedPath, [entry]);
  };

  // #9568: 4º post (USE MELHOR) — entra no MESMO loop como id "um", depois
  // dos destaques. Plano não-pronto ou texto faltando = nada adicionado
  // (motivo logado), D1/D2/D3 seguem idênticos.
  const umPlan = planUseMelhorDispatch(editionDir, platformConfig);
  reportUseMelhorPlan("threads", umPlan, { editionId: editionDate, rootDir: logRootDir });
  const umPost =
    umPlan.status === "ready"
      ? buildUseMelhorThreadsPost({ socialMd, plan: umPlan, images: publicImages.images, editionUrl: resolvedEditionUrl })
      : null;
  if (umPost && !umPost.ok) reportUseMelhorSkip("threads", umPost.reason, { editionId: editionDate, rootDir: logRootDir });
  if (umPlan.status === "ready" && umPost?.ok) {
    reportUseMelhorImageFallback("threads", umPlan, resolveUseMelhorImages(publicImages.images, umPlan), {
      editionId: editionDate,
      rootDir: logRootDir,
      usesCarousel: true,
    });
  }
  const useMelhorSummary = summarizeUseMelhor(umPlan, umPost);
  const dispatchIds = [...destaques, ...(umPost?.ok ? useMelhorDispatchIds(umPlan) : [])];
  // #13089: id pedido em --retry fora do envio (`um` sem post USE MELHOR, `d3`
  // em edição de 2 destaques) sairia calado com exit 0. Falha antes de enviar.
  const retryMissing = retryIdsOutsideDispatch(retryIds, dispatchIds);
  if (retryMissing.length > 0) {
    console.error(formatRetryOutsideDispatch("threads", retryMissing, dispatchIds));
    return 1;
  }

  for (const d of dispatchIds) {
    const umReady = d === "um" && umPost?.ok ? umPost : null; // #9568
    // Releitura a cada iteração para detectar entradas concorrentes
    const published = readSocialPublished(publishedPath);

    // #11076 resume (send_unknown não é refeito) + #11105 `--retry`.
    // Só a entry `main` (a que este script grava; o upsert do store é por subtype).
    const existingPost = published.posts.find((p) => p.platform === "threads" && p.destaque === d && resolveSubtype(p) === "main");
    const decision = decideThreadsDispatch(d, existingPost, { skipExisting, retryIds, partialRootDeleted });
    if (decision.action === "not-selected") continue;
    if (decision.action === "skip-existing") {
      console.log(`SKIP threads/${d} — already ${decision.existing.status}`);
      results.push(decision.existing);
      skippedCount += 1;
      continue;
    }
    if (decision.action === "retry-refused") {
      console.error(
        `SKIP threads/${d}: --retry recusado — o post já está ${decision.existing.status}; refazer duplicaria. ` +
          `--retry só refaz posts failed/send_unknown.`,
      );
      results.push(decision.existing);
      skippedCount += 1;
      continue;
    }
    if (decision.action === "retry-refused-partial" || decision.action === "skip-partial") {
      const what = decision.action === "skip-partial" ? `thread parcial (${decision.existing.status})` : "--retry recusado";
      console.error(
        `SKIP threads/${d}: ${what} — a raiz da thread (media_id ${decision.rootMediaId}) já está no ar; ` +
          `refazer duplicaria a raiz (#11131). Se completou à mão, registre com --partial-root-completed ${d}. Para refazer, confira e apague também as respostas dos chunks (apagar só a raiz pode deixar respostas órfãs e visíveis), apague a raiz no Threads e rode --retry ${d} --partial-root-deleted.`,
      );
      results.push(decision.existing);
      skippedCount += 1;
      continue;
    }

    // Extrair texto do post — SÓ a seção '# Curto' (#4294, mesmo contrato de
    // prep-twitter-posts.ts #3994): nunca cai pra outra seção. `!text` cobre
    // tanto ausência (null) quanto conteúdo vazio após strip de comentários
    // HTML (ex: destaque com só `<!-- comentario -->`) — ambos "incompleto".
    // Diferente do comportamento antigo (fail-fast com status "failed"),
    // isso é um skip: nada foi tentado, então nada é persistido em
    // 06-social-published.json — o destaque simplesmente não sai neste run.
    // #4309 finding 2 (self-review #2038): extractPostText pode lançar via
    // assertNoScaffolding (guard de scaffolding vazado/placeholder não
    // resolvido) — try/catch por destaque evita que 1 destaque ruim derrube
    // o main() inteiro; grava "failed" e segue com os demais destaques,
    // mesmo padrão de status:"failed" já usado no resto deste arquivo.
    let text: string | null;
    try {
      // #9568: 4º post já vem resolvido/taggeado do builder (UTM + usemelhor).
      text = umReady ? umReady.text : extractPostText(socialMd, d, resolvedEditionUrl);
    } catch (e: any) {
      console.error(`ERROR extracting text for threads/${d}: ${e.message}`);
      const entry: PostEntry = {
        platform: "threads",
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
    if (!text) {
      const reason = "destaque ausente ou incompleto na seção '# Curto' — sem fallback (#4294)";
      console.warn(`SKIP threads/${d}: ${reason}`);
      skippedNoCurto.push({ destaque: d, reason });
      skippedCount += 1;
      continue;
    }

    // Guard não-fatal (#4294, mesmo padrão do #3277): se o texto não contiver
    // a URL da edição resolvida, avisa em stderr + data/run-log.jsonl mas
    // NUNCA bloqueia o dispatch — o post sai mesmo assim. A checagem usa o
    // texto AINDA SEM tag (#4295) — a tag muda a URL literal, então rodar a
    // checagem depois dela sempre acusaria falso-positivo.
    if (!umReady && existsSync(editionUrlFile)) {
      const editionUrl = readFileSync(editionUrlFile, "utf8").trim();
      if (editionUrl) {
        if (!textContainsEditionUrl(text, editionUrl)) {
          const editionId = /^\d{6}$/.test(editionDate) ? editionDate : null;
          warnMissingEditionUrl(d, text, editionUrl, editionId, logRootDir);
        }
        // #4295: tag UTM per-channel (utm_source=threads) na URL já resolvida.
        text = tagEditionUrlInText(text, editionUrl, THREADS_EDITION_UTM);
      }
    }

    // #10772: link do vídeo do dia no texto curto do D1 — só se couber em 1
    // chunk (o agendamento recusa mais de 1); senão o texto fica como está.
    if (d === "d1" && d1Video.url) {
      const inj = injectVideoLinkWithinLimit(text, d1Video.url, THREADS_CHAR_LIMIT);
      if (inj.injected) {
        text = inj.text;
        if (inj.droppedHashtags) console.warn(`AVISO threads/d1: hashtags removidas para o link do vídeo caber em ${THREADS_CHAR_LIMIT} (#11402)`);
      } else console.warn(`AVISO threads/d1: link do vídeo não entrou no texto — ${inj.reason}`);
    }

    // #11664: a 1ª hashtag vira o topic tag do Threads (sem `#`, no
    // cabeçalho). Escolhe de propósito qual ocupa essa posição; só reordena o
    // bloco final, nunca acrescenta tag. Depois do link do vídeo, que pode
    // tirar as hashtags (#11402).
    const topic = chooseThreadsTopicTag(text);
    if (topic.inlineHashtag) {
      console.warn(`AVISO threads/${d}: hashtag no meio do texto vira o topic tag antes do bloco final (#11664)`);
    } else if (topic.reordered) {
      console.log(`threads/${d}: topic tag = ${topic.topicTag} (hashtags reordenadas, #11664)`);
    }
    text = topic.text;

    // Dividir em chunks de 500 chars se necessário
    const chunks = splitIntoThreadChunks(text, THREADS_CHAR_LIMIT);
    if (chunks.length > 1) {
      console.log(`threads/${d}: texto longo (${text.length} chars) → ${chunks.length} posts encadeados`);
    }

    // --dry-run guard: do NOT call fetch. Print what would be published and skip.
    // This is a real guard (unlike --test-mode which only skips sleep).
    if (isDryRun) {
      console.log(
        `DRY-RUN threads/${d}: ${chunks.length} chunk(s), ${text.length} chars total\n` +
        chunks.map((c, i) => `  chunk ${i + 1}: ${c.slice(0, 80)}${c.length > 80 ? "…" : ""}`).join("\n"),
      );
      const entry: PostEntry = {
        platform: "threads",
        destaque: d,
        url: null,
        status: "draft",
        scheduled_at: null,
        reason: "dry-run — não publicado",
      };
      results.push(entry);
      continue;
    }

    // #3944 Parte B — modo --schedule: enfileira no Worker em vez de publicar
    // agora. Só suporta post de 1 chunk (≤500 chars) — chunking agendado
    // (thread multi-post via reply_to_id) não é implementado no Worker: um
    // retry automático de falha no meio do encadeamento duplicaria posts já
    // publicados. Textos maiores falham aqui com motivo claro (publique
    // manualmente sem --schedule ou encurte o texto) em vez de publicar só o
    // primeiro chunk silenciosamente. scheduled_at vem da MESMA fonte usada
    // por LinkedIn/Facebook/Instagram (fallback_schedule — compute-social-schedule.ts).
    if (doSchedule) {
      if (chunks.length > 1) {
        console.error(
          `SKIP threads/${d}: texto de ${text.length} chars excede o limite de 1 chunk (500) suportado ` +
          `por --schedule (#3944 Parte B). Publique manualmente sem --schedule ou encurte o texto.`,
        );
        const entry: PostEntry = {
          platform: "threads",
          destaque: d,
          url: null,
          status: "failed",
          scheduled_at: null,
          reason: `texto de ${text.length} chars excede 500 — chunking agendado não suportado`,
        };
        tagAndAppend(entry);
        results.push(entry);
        continue;
      }

      let scheduledIso: string;
      try {
        scheduledIso = computeScheduledAt({
          config: platformConfig,
          editionDate,
          destaque: d as "d1" | "d2" | "d3" | "um",
          platform: "threads",
          noVideo: isNoVideoEdition(editionDir), // #15025
        });
      } catch (e: any) {
        console.error(`SKIP threads/${d}: schedule_error: ${e.message}`);
        const entry: PostEntry = {
          platform: "threads",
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

      // #6095 — carrossel diário (capa + 3 parágrafos + CTA) quando os 5
      // slides existem em 06-public-images.json; senão cai pro comportamento
      // de sempre (image_url: null, post só-texto — Threads daily nunca
      // suportou imagem única, só o carrossel muda aqui). Tudo-ou-nada via
      // resolveCarouselImageUrls (mesmo helper que o Instagram já usa).
      // #9568: 4º post — carrossel tipográfico de N slides (ou só texto).
      // #14893: o carrossel do Threads desliza — capa com o indicador quando o flag está ligado.
      const normal = umReady ? null : resolveCarouselImageUrls(publicImages.images, d, { swipeCover: isCarouselSwipeIndicatorEnabled() });
      const video = umReady ? null : resolveNarrativeVideo(editionDir, d); // #16582
      const carousel = umReady
        ? { urls: umReady.carouselUrls, format: null }
        : video
          ? { urls: withNetworkCta(video.stills, normal), format: null }
          : resolveSocialCarousel(editionDir, d, normal); // #16582
      const carouselImageUrls = carousel.urls;

      try {
        // #14010 — chave fixa por edição/canal/destaque (ver publish-instagram.ts).
        const idempotencyKey = dailyWorkerQueueIdempotencyKey("threads", editionDate, d, { isTest, editionDir });
        const { response, format: videoFormat } = await enqueueThreadsPost(
          {
            idempotency_key: idempotencyKey,
            text: chunks[0],
            image_url: null,
            ...(carouselImageUrls && { image_urls: carouselImageUrls }),
            scheduled_at: scheduledIso,
            destaque: d,
            channel: "threads",
          },
          video,
          (p) => enqueueDailyWorkerPost(workerUrl, workerToken, p, { logPrefix: "publish-threads" }),
        );
        // #14300 — `--retry` sobre chave já disparada: nada novo enfileirado (ver publish-instagram.ts).
        if (isRetryOverFiredKey(response, retryIds?.has(d) ?? false)) {
          const failure = workerRetryAlreadyFiredFailure(idempotencyKey, response.key);
          console.error(`SEND_UNKNOWN threads/${d}: ${failure.reason}`);
          const entry: PostEntry = { platform: "threads", destaque: d, url: null, scheduled_at: null, ...failure };
          tagAndAppend(entry);
          results.push(entry);
        } else {
          const entry: PostEntry = {
            platform: "threads",
            destaque: d,
            url: null,
            status: "scheduled",
            scheduled_at: scheduledIso,
            worker_queue_key: response.key,
            // #16582: no vídeo é o PEDIDO; reserva no disparo aparece em /video-fallbacks.
            ...((videoFormat ?? carousel.format) && { carousel_format: videoFormat ?? carousel.format }),
          };
          tagAndAppend(entry);
          results.push(entry);
          console.log(`OK threads/${d} — scheduled at ${scheduledIso} (worker_queue_key=${response.key})`);
        }
      } catch (e: any) {
        // #14243: 409 `send_unknown` (disparo anterior ambíguo) é estado
        // desconhecido, nunca `failed`: o post pode estar no ar.
        const failure = dailyWorkerEnqueueFailure(e);
        console.error(`${failure.status === "send_unknown" ? "SEND_UNKNOWN" : "FAILED"} threads/${d}: ${failure.reason}`);
        const entry: PostEntry = {
          platform: "threads",
          destaque: d,
          url: null,
          scheduled_at: null,
          ...failure,
        };
        tagAndAppend(entry);
        results.push(entry);
      }
      continue;
    }

    // Publicar com retry + exponential backoff (análogo a publish-instagram.ts).
    //
    // ATOMICIDADE: retry só é seguro para posts de chunk único (1 container →
    // threads_publish). Quando há múltiplos chunks, publishThread publica o
    // chunk 1 antes de tentar o chunk 2. Se o chunk 2 falha, o chunk 1 já está
    // ao vivo no Threads — um retry recomeça do zero e cria um segundo post
    // raiz independente (post órfão). Para evitar isso, não fazemos retry em
    // falhas de multi-chunk: a primeira exceção é registrada como "failed" e
    // o editor resolve manualmente.
    //
    // #11076 — envio AMBÍGUO no threads_publish (rede, 5xx, 2xx sem id): a Meta
    // pode ter publicado; refazer duplica o post. Registra `send_unknown` e para.
    const isMultiChunk = chunks.length > 1;
    const outcome = await publishTextWithRetry(
      async () => {
        const rootMediaId = await publishThread(threadsUserId, accessToken, chunks, apiVersion);
        console.log(`  Publicado: ${rootMediaId}`);
        return rootMediaId;
      },
      {
        multiChunk: isMultiChunk,
        sleep: isTest ? async () => {} : undefined,
        log: (m) => console.error(`${m} (threads/${d}, ${chunks.length} chunk(s))`),
      },
    );

    if (outcome.kind === "published") {
      // Buscar permalink real (best-effort)
      const postUrl = await fetchThreadsPermalink(outcome.rootMediaId, accessToken, apiVersion);
      const entry: PostEntry = {
        platform: "threads",
        destaque: d,
        url: postUrl,
        status: "published",
        scheduled_at: null,
        threads_media_id: outcome.rootMediaId,
        threads_chunks: chunks.length,
      };
      tagAndAppend(entry);
      results.push(entry);
      console.log(`OK threads/${d} — published — ${postUrl ?? `(media_id ${outcome.rootMediaId})`}`);
    } else {
      if (isMultiChunk) {
        console.warn(
          `threads/${d}: post multi-chunk — sem retry para evitar posts órfãos. ` +
          `Chunk 1 pode ter sido publicado. Verificar manualmente no Threads.`,
        );
      }
      if (outcome.partial) {
        console.warn(`threads/${d}: thread parcial. ${partialThreadRecoveryHint(d, outcome.partial, chunks.length)}`);
      } else if (outcome.kind === "send_unknown") {
        console.warn(
          `threads/${d}: envio ambíguo no threads_publish — NÃO refeito (risco de post duplicado). ` +
          sendUnknownRecoveryHint(d),
        );
      }
      const entry: PostEntry = {
        platform: "threads",
        destaque: d,
        url: null,
        status: outcome.kind === "send_unknown" ? "send_unknown" : "failed",
        scheduled_at: null,
        reason: outcome.reason,
        // #11131 — raiz no ar: o --retry lê este campo e recusa refazer.
        ...(outcome.partial && {
          threads_partial_root_media_id: outcome.partial.rootMediaId,
          threads_chunks_published: outcome.partial.chunksPublished,
          threads_chunks: chunks.length,
        }),
      };
      tagAndAppend(entry);
      results.push(entry);
    }
  }

  const summary = summarizeThreadsResults(results, skippedCount);
  for (const line of threadsSendUnknownWarnings(results)) console.warn(line);
  const partialIds = results.filter((r) => partialRootMediaId(r)).map((r) => r.destaque);
  if (partialIds.length > 0) {
    console.warn(
      `ATENÇÃO threads: thread(s) parcial(is) com a raiz no ar (${partialIds.join(", ")}) — completar à mão e registrar cada post com --partial-root-completed dN; ` +
        `ou conferir e apagar também as respostas dos chunks (apagar só a raiz pode deixar respostas órfãs e visíveis), apagar a raiz e rodar --retry ${partialIds.join(",")} --partial-root-deleted (#11131).`,
    );
  }

  // #10305 (self-review #10417 finding 3): registro do teste rotativo gravado pelo próprio
  // agendamento, não só pelo passo 5c-3d do playbook. Idempotente entre os 4 publicadores; nunca lança.
  // #10427: `um` só entra no registro se este publicador o agendou.
  if (doSchedule) recordDailyRotationFailSoft(ROOT, editionDate, { useMelhorScheduled: useMelhorScheduledIn(results), d3Scheduled: destaqueScheduledIn(results, "d3") });
  console.log(
    JSON.stringify(
      { out_path: publishedPath, summary, posts: results, skipped_no_curto: skippedNoCurto, use_melhor: useMelhorSummary },
      null,
      2,
    ),
  );
}

if (isMainModule(import.meta.url)) {
  // #9911: grava process.exitCode em vez de process.exit — no Windows (Node 24) o exit logo após um fetch sai 127.
  runCli(main, { onError: (e) => console.error("Fatal error:", e) });
}
