/**
 * publish-linkedin.ts (#506)
 *
 * #3627 (260716): `### comment_diaria`/`### comment_pixel` deixaram de ser
 * gerados pelo `social-linkedin` agent (decisão do editor — postagem manual
 * de comentários auxiliares não compensava mais o atrito). O código de
 * extração/dispatch desses 2 subtypes (`extractCommentDiaria`,
 * `extractCommentPixel`, o bloco "COMMENT_DIARIA"/"COMMENT_PIXEL" em `main()`,
 * `webhookTarget: "pixel"`) permanece por 2 motivos: (1) já tratava ausência
 * de forma graceful (backward-compat com `03-social.md` pré-#595 — ver
 * "schema pré-#595, skip" abaixo), então nunca bloqueou o dispatch; (2) ainda
 * lê `06-social-published.json` histórico que pode conter entries desses
 * subtypes. Daqui pra frente, `03-social.md` novo nunca mais tem essas
 * subseções — os 2 blocos ficam permanentemente inertes (extraem `null`,
 * fazem log e `continue`), mas não são mais alcançáveis com efeito prático.
 *
 * Posta no LinkedIn company page (Diar.ia). 2 caminhos de fire:
 *   - "fire-now": POSTa direto no webhook Make.com (Scenario A "Integration LinkedIn")
 *     que executa o post imediatamente via módulo LinkedIn.
 *   - "queue": POSTa pro Cloudflare Worker `diaria-linkedin-cron` que enfileira em KV
 *     e fira o webhook Make automaticamente quando `scheduled_at` chega.
 *     Usado quando `--schedule` é passado E `scheduled_at` é futuro.
 *
 * Pré-requisitos:
 *   - MAKE_LINKEDIN_WEBHOOK_URL no env OU `publishing.social.linkedin.make_webhook_url` no config
 *   - (opcional) MAKE_WEBHOOK_API_KEY no env (#3903) — enviado como header `x-make-apikey`
 *     no POST ao webhook Make. Migração incremental: ausente = POST sem o header (warning,
 *     não bloqueia) — comportamento de hoje, até o scenario Make ter auth habilitada.
 *   - (opcional) DIARIA_LINKEDIN_CRON_URL no env OU `publishing.social.linkedin.cloudflare_worker_url`
 *   - (opcional) DIARIA_LINKEDIN_CRON_TOKEN no env (header X-Diaria-Token pro Worker)
 *   Sem o Worker configurado, fallback é fire-now (mesmo se scheduled_at futuro) — mas
 *   nesse caso o Make.com posta imediatamente, ignorando o scheduled_at.
 *
 * Fallback Worker → Make (#887):
 *   Se Worker estiver configurado mas falhar todos os retries (503, KV down, deploy
 *   quebrado, etc.), o script cai gracefully em `postToMakeWebhook` (post imediato,
 *   ignora `scheduled_at`). Entry recebe `fallback_used = true` + `fallback_reason`
 *   para auditoria. Razão: post real é melhor que post falhado; editor revê no gate.
 *   Post da diária (com `idempotency_key`, #12661) procura a chave na fila
 *   (`GET /list`) antes do Make (#12664): achou = `scheduled`, sem Make; fila
 *   ilegível = `failed`, sem Make; ausente em todas as leituras = Make.
 *
 * Uso:
 *   npx tsx scripts/publish-linkedin.ts \
 *     --edition-dir data/editions/260504 \
 *     [--fire-now]          # #1101: opt-in pra post imediato (default = agendar via Worker queue)
 *     [--schedule]          # no-op (default já é agendar). Mantido pra compat.
 *     [--skip-existing]     # pula posts já em 06-social-published.json (default: true)
 *     [--only d1,d2,d3]     # subset de posts (default: todos)
 *     [--day-offset N]      # override de day_offset do config
 *     [--linkedin-format document|image]  # #12584: default `document` (PDF dos 5
 *                           # slides do carrossel, fallback carrossel → imagem única);
 *                           # `image` = imagem única de sempre (opt-out)
 *
 * Output: appends em {edition-dir}/_internal/06-social-published.json
 * (mesmo arquivo do publish-facebook.ts, mesmo formato, plataforma "linkedin")
 *
 * Resume-aware: re-rodar pula posts já com status "scheduled" ou "draft".
 * Posts com status "failed" são retentados.
 */

import { loadProjectEnv } from "./lib/env-loader.ts";
loadProjectEnv(); // #923 — carregar .env antes de qualquer process.env access

import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { computeScheduledAt } from "./compute-social-schedule.ts";
import { isNoVideoEdition } from "./lib/diaria/d1-no-video.ts"; // #15025: sem vídeo, sem desvio do vertical
import { destaqueScheduledIn, recordDailyRotationFailSoft, useMelhorScheduledIn } from "./lib/social-schedule-rotation-record.ts"; // #10305, #10541
import { CONFIG } from "./lib/config.ts";
import { isAmbiguousHttpStatus, isPreSendNetworkError } from "./lib/facebook-publish-retry.ts"; // #16427 — mesma classificação de falha certa x ambígua
import { logEvent } from "./lib/run-log.ts";
import { outrosCount as _outrosCount, resolveOutrosCountFromEditionDir } from "./lib/outros-count.ts";
import { extractPlatformSection, parseDestaqueHeaders } from "./lint-social-md.ts"; // #2343: reuso de section split + parse de ## dN
import { extractSection, extractDestaqueBlock as extractDestaqueBlockShared, assertNoScaffolding } from "./lib/extract-section.ts"; // #3991 — resolve a seção nova `# Social`; #4309 — extração do `## dN` compartilhada + guard de scaffolding
import { toSocialPostText } from "./lib/social-post-text.ts"; // #6862 — LinkedIn não renderiza markdown; #10441 ponto único do texto de post
import { injectChannelLine } from "./lib/social-cta-lines.ts"; // #3991 — injeção determinística da linha de canal no publish
import { USE_MELHOR_POST_ID } from "./lib/use-melhor-post.ts"; // #10451 — linha própria do 4º post, como no Instagram
import { BEEHIIV_BASE_URL } from "./lib/edition-url.ts"; // #2454: constante centralizada da URL base
import { parseArgs, isMainModule, refuseDryRun } from "./lib/cli-args.ts"; // #2834 — substitui parseArgs local
import { runCli } from "./lib/cli-exit.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ── Tipos ─────────────────────────────────────────────────────────────

// #650 Tier C: PostEntry/SocialPublished vêm de lib/social-published-store.ts.
// `make_request_id` entra via escape hatch `[key: string]: unknown`.
// #918: appendSocialPosts/readSocialPublished são atomic + locked, prevenindo
// race condition com publish-facebook.ts em paralelo (incidente 2026-05-07
// onde FB d2/d3 sumiram do JSON quando LinkedIn sobrescreveu).
import {
  appendSocialPosts,
  readSocialPublished,
  resolveSubtype,
  RESUME_SKIP_STATUSES,
} from "./lib/social-published-store.ts";
import type { PostEntry, PostSubtype } from "./lib/social-published-store.ts";

// #595 — webhook_target + action types (espelham linkedin-payload.ts)
type WebhookTarget = "diaria" | "pixel";
type QueueAction = "post" | "comment";

// #1032: types movidos pra scripts/lib/schemas/linkedin-payload.ts
import {
  type MakeWebhookPayload,
  type MakeWebhookResponse,
  type WorkerQueueResponse,
  parseMakeWebhookPayload,
} from "./lib/schemas/linkedin-payload.ts";
// #8311 — cópia local de postToWorkerQueue colapsada no cliente compartilhado
// (era duplicação de scripts/lib/worker-queue-client.ts sem o guard de 4xx
// do #8303; publish-instagram.ts já delegava assim desde #3944 Parte B).
import {
  postToWorkerQueue as sharedPostToWorkerQueue,
  findWorkerQueueEntryByIdempotencyKey,
  idempotentConflictKey,
  resolveSocialWorkerToken,
  resolveSocialWorkerUrl,
  type IdempotencyLookupOptions,
} from "./lib/worker-queue-client.ts";
import { resolveEditionDirArgOrExit } from "./lib/resolve-edition-dir-arg.ts"; // #9427
import {
  finalizeUseMelhorTextChannelPostText, // #9999
  prependUseMelhorCaptionTitle, // #10201
  findExistingUseMelhorEntry,
  planUseMelhorDispatch,
  reportUseMelhorImageFallback,
  reportUseMelhorPlan,
  reportUseMelhorSkip,
  resolveUseMelhorImages,
  summarizeUseMelhor,
  type UseMelhorDispatchSummary,
  type UseMelhorReadyPlan,
} from "./lib/use-melhor-dispatch.ts"; // #9568 — 4º post (USE MELHOR)
import { resolveSocialCarousel, type SocialCarousel } from "./lib/narrative-carousel.ts"; // #16582
import { resolveCarouselImageUrls } from "./lib/daily-carousel-card.ts"; // #12584 — slides do carrossel diário (#6005)
import { isCarouselSwipeIndicatorEnabled } from "./lib/carousel-swipe-indicator.ts"; // #14893 — capa do carrossel com o indicador
import {
  enqueueLinkedInDocumentOrCarousel,
  linkedInDailyIdempotencyKey,
  linkedInIdempotencyNamespaceForDir,
  isAlarmingDocumentFallback,
  linkedInDailyDocumentFallbackFingerprint,
  allDailyDocumentsPublished, // #16351
  prepareDailyLinkedInDocument,
  resolveLinkedInDocumentTitle,
  clampLinkedInDocumentTitle, // #13847 — título do documento do 4º post
  LINKEDIN_DAILY_DOCUMENT_FALLBACK_CHECK,
  type LinkedInDailyFormat,
  type LinkedInDocument,
  type LinkedInPdfUploader,
} from "./lib/linkedin-daily-document.ts"; // #12584 — documento PDF como padrão do LinkedIn
import { uploadImageToWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { archiveUploadedFileToR2 } from "./lib/public-images-archive.ts";
import { DIARIA_EIA_URL } from "./lib/canonical-urls.ts";
import { notifyEditor } from "./lib/editor-notify.ts";
import { closeLinkedInDocumentFallbackAlarm } from "./lib/linkedin-document-alarm.ts"; // #16351
import { isNodeTestContext } from "./lib/test-context-guard.ts";

// ── Helpers ───────────────────────────────────────────────────────────

/**
 * Isola o bloco completo `## d{N}` dentro de `# Social` (formato pós-#3991) —
 * ou, como fallback de compat, dentro de `# LinkedIn` (formato legado,
 * incluindo eventuais subseções `### comment_diaria`/`### comment_pixel`,
 * #595, aposentadas desde #3627 mas ainda presentes em edições antigas).
 * Normaliza CRLF → LF (arquivo pode vir do Drive com Windows line endings).
 */
function extractDestaqueBlock(socialMd: string, destaque: string): string {
  // Normalizar CRLF → LF
  socialMd = socialMd.replace(/\r\n/g, "\n");

  // #3991: seção nova `# Social` tem precedência; fallback pra `# LinkedIn`
  // legado (edições publicadas antes deste merge, nunca serão re-geradas).
  const socialRe = /(?:^|\n)# Social\n([\s\S]*?)(?=\n# |$)/i;
  const socialMatch = socialMd.match(socialRe);
  let sectionBody: string;
  if (socialMatch) {
    sectionBody = socialMatch[1];
  } else {
    const platRe = /(?:^|\n)# LinkedIn\n([\s\S]*?)(?=\n# |$)/i;
    const platMatch = socialMd.match(platRe);
    if (!platMatch) throw new Error("Seção 'Social' (ou legado 'LinkedIn') não encontrada em 03-social.md");
    sectionBody = platMatch[1];
  }

  // Extrair subseção ## dN
  // #725 bug #3: `\d+\b` em vez de `\d` — evita `## d10` bater como `## d1`+`0`
  // #1690: termina em QUALQUER sibling `## ` (não só `## dN`) — senão o último
  // bloco (d3) absorve a seção `## post_pixel`. `\n## ` não casa `\n### comment_*`.
  // #4309: extração movida pra `lib/extract-section.ts` (`extractDestaqueBlock`)
  // — mesmo terminador, agora compartilhado com os outros 4 publishers que
  // tinham o terminador ERRADO (`\n## d\d+\b`, vazava `## eia`/`## post_pixel`).
  // Sem guard de scaffolding aqui: este bloco CRU ainda pode conter
  // `### comment_diaria`/`### comment_pixel` com placeholders não resolvidos —
  // contrato próprio de `extractCommentDiaria`/`extractCommentPixel` abaixo.
  // O guard entra em `extractPostText` (texto final, pós-corte dos comments).
  const text = extractDestaqueBlockShared(sectionBody, destaque);
  if (text === null) throw new Error(`Destaque '${destaque}' não encontrado em Social/LinkedIn`);

  return text;
}

/**
 * #2343: Extrai a lista de destaques presentes na seção Social/LinkedIn do
 * 03-social.md. Retorna ["d1","d2"] ou ["d1","d2","d3"] conforme a edição.
 * Fallback para [] se a seção não for encontrada (caller usa ["d1","d2","d3"]).
 * #3991: tenta `# Social` (formato novo) antes de `# LinkedIn` (legado).
 */
export function extractDestaquesFromLinkedInMd(socialMd: string): string[] {
  const section = extractSection(socialMd, "Social") ?? extractPlatformSection(socialMd, "linkedin");
  if (section === null) return [];
  return parseDestaqueHeaders(section);
}

/**
 * Extrai o texto do **post principal** (sem `### comment_*` subsections — #595,
 * inertes desde #3627, mas ainda tratadas como boundary por compat com edições
 * antigas). Backward-compat: se o destaque não tem subseções, retorna o bloco
 * inteiro.
 *
 * #3991: injeta a linha de CTA/canal do LinkedIn no momento do publish, via
 * `injectChannelLine` (`scripts/lib/social-cta-lines.ts`). Hoje `LINKEDIN_CTA_LINE`
 * é `null` — preserva o invariante #595/#3627 (sem URL/menção no corpo do post
 * principal) — então esta chamada é um no-op de conteúdo (só normaliza
 * corpo/tags via `splitBodyAndTags`). Ver JSDoc de `social-cta-lines.ts` para a
 * interpretação adotada e a ambiguidade a confirmar com o editor.
 */
export function extractPostText(socialMd: string, destaque: string): string {
  const block = extractDestaqueBlock(socialMd, destaque);
  // Cortar no primeiro `### comment_diaria` ou `### comment_pixel` se houver
  const commentRe = /\n### comment_(diaria|pixel)\b/;
  const cut = block.search(commentRe);
  const mainOnly = cut >= 0 ? block.slice(0, cut) : block;
  const text = injectChannelLine(mainOnly.trim(), "linkedin", { useMelhor: destaque === USE_MELHOR_POST_ID });
  // #4309: guard no ponto de saída do texto FINAL (pós-corte dos comments) —
  // este é o texto que de fato vai pro post principal do LinkedIn.
  assertNoScaffolding(text, `destaque '${destaque}' (linkedin, post principal)`);
  // #6862: LinkedIn não renderiza markdown — achado ao vivo (editor viu `**`
  // literal no post real). Ver docstring de lib/strip-markdown-emphasis.ts
  // (nunca fazer isso na fonte — 03-social.md alimenta o carrossel também).
  return toSocialPostText(text);
}

/**
 * #9568: monta o 4º post (item USE MELHOR, `## um`) pra página do LinkedIn.
 * Pure (sem I/O) — o `main()` despacha o resultado pelo MESMO `dispatchEntry`
 * dos destaques (Worker queue → Make, mesmo payload). Tudo-ou-nada: sem texto
 * ou sem capa tipográfica pública → `{ ok: false, reason }` (o Make scenario
 * da página exige Image URL, mesmo motivo do fail-fast #1275), e o caller
 * pula SÓ o 4º post — D1/D2/D3 nunca são afetados.
 *
 * Imagem: a CAPA do carrossel tipográfico (single-image, mesmo formato dos
 * destaques no LinkedIn — o carrossel por API direta exige credenciais que o
 * dispatch diário não usa). Texto: o mesmo `## um` de `# Social`, sem markdown,
 * com `utm_content=usemelhor` em qualquer link do projeto.
 */
export function buildUseMelhorLinkedInPost(input: {
  socialMd: string;
  plan: UseMelhorReadyPlan;
  images: Record<string, { url?: string }> | undefined;
}):
  | {
      ok: true;
      text: string;
      imageUrl: string;
      /** #13847 — slides do carrossel do 4º post (capa → p1..pN → CTA), base
       *  do documento PDF; `null` quando algum slide falta (tudo-ou-nada). */
      carouselUrls: string[] | null;
    }
  | { ok: false; reason: string } {
  let text: string;
  try {
    // #10201: título do item como 1ª linha — no LinkedIn não há capa que abra o post.
    text = prependUseMelhorCaptionTitle(
      finalizeUseMelhorTextChannelPostText(extractPostText(input.socialMd, "um")),
      input.plan.captionTitle,
    );
  } catch (e) {
    return { ok: false, reason: `texto '## um' indisponível em '# Social': ${(e as Error).message}` };
  }
  if (!text.trim()) return { ok: false, reason: "'## um' vazio em '# Social'" };
  const { coverUrl, carouselUrls } = resolveUseMelhorImages(input.images, input.plan);
  if (!coverUrl) {
    return {
      ok: false,
      reason: input.plan.imageWarning ?? "capa do carrossel do 4º post (um_carousel_cover) ausente em 06-public-images.json",
    };
  }
  return { ok: true, text, imageUrl: coverUrl, carouselUrls };
}

/**
 * #13847 — plano do documento PDF do 4º post (USE MELHOR) no LinkedIn, o
 * mesmo formato padrão dos destaques desde o #12584: `ready` tenta documento
 * → carrossel → imagem única (com `format` no store e a chave idempotente
 * `linkedin-daily:{AAMMDD}:um:main`); `skip` vai na imagem única gravando o
 * motivo. Antes o ramo do `um` despachava só `imageUrl`, sem plano, e o post
 * saía sempre como imagem única.
 *
 * Título do documento: o mesmo título que abre a legenda (`captionTitle`, o
 * da capa); sem ele, o genérico com a data da edição.
 */
export function useMelhorLinkedInDocumentPlan(input: {
  carouselUrls: string[] | null;
  optOut: boolean;
  captionTitle: string | undefined;
  editionDir: string;
  editionDate: string;
  upload: LinkedInPdfUploader;
  buildPdf?: (urls: readonly string[]) => Promise<Uint8Array>;
}): LinkedInDocumentPlan {
  if (input.optOut) return { status: "skip", reason: "opt_out" };
  const slides = input.carouselUrls;
  if (!slides) return { status: "skip", reason: "carousel_incomplete" };
  // `clampLinkedInDocumentTitle` tira negrito markdown: um título só de `**`
  // sairia vazio e o Worker recusa `document_title` vazio, então o genérico
  // entra DEPOIS do clamp, não antes.
  const title =
    clampLinkedInDocumentTitle(input.captionTitle ?? "") ||
    clampLinkedInDocumentTitle(`diar.ia.br ${input.editionDate} — Use melhor`);
  return {
    status: "ready",
    carouselImageUrls: slides,
    prepareDocument: () =>
      prepareDailyLinkedInDocument({
        editionDir: input.editionDir,
        destaque: USE_MELHOR_POST_ID,
        carouselImageUrls: slides,
        title,
        upload: input.upload,
        buildPdf: input.buildPdf,
      }),
  };
}

/**
 * #13847 — `DispatchInput` do 4º post (página diar.ia.br), com o plano do
 * documento PDF. É o que `main()` despacha: o plano sai junto da entrada, e
 * não como campo opcional que o chamador pode esquecer (foi o que aconteceu
 * no #12584, quando só o loop dos destaques ganhou o plano).
 */
export function useMelhorLinkedInDispatchInput(input: {
  built: { text: string; imageUrl: string; carouselUrls: string[] | null };
  scheduledAt: string | null;
  optOut: boolean;
  captionTitle: string | undefined;
  editionDir: string;
  editionDate: string;
  upload: LinkedInPdfUploader;
  buildPdf?: (urls: readonly string[]) => Promise<Uint8Array>;
}): DispatchInput {
  return {
    destaque: USE_MELHOR_POST_ID,
    subtype: "main",
    text: input.built.text,
    imageUrl: input.built.imageUrl,
    scheduledAt: input.scheduledAt,
    webhookTarget: "diaria",
    action: "post",
    linkedInDocument: useMelhorLinkedInDocumentPlan({
      carouselUrls: input.built.carouselUrls,
      optOut: input.optOut,
      captionTitle: input.captionTitle,
      editionDir: input.editionDir,
      editionDate: input.editionDate,
      upload: input.upload,
      buildPdf: input.buildPdf,
    }),
  };
}

/**
 * Calcula o total de itens não-destaque da edição a partir do approved JSON:
 *   lancamento + radar + use_melhor + video
 * Esse é o número correto pra "mais N destaques" no comment_diaria (#2319).
 * Resolvido no Stage 5 (publish-linkedin) a partir do estado FINAL da edição
 * — não no Stage 2 (writer), evitando staleness quando a edição é editada
 * entre os dois stages (highlights trocados, Use Melhor re-curado, etc).
 *
 * #2331/F4: Delegado a scripts/lib/outros-count.ts (shared com lint-social-numbers.ts).
 */
export function resolveOutrosCount(approved: {
  lancamento?: unknown[];
  radar?: unknown[];
  use_melhor?: unknown[];
  video?: unknown[];
}): number {
  return _outrosCount(approved);
}

/**
 * Extrai o texto do `### comment_diaria` de um destaque (#595).
 * Substitui `{edition_url}` pelo URL da edição se passado.
 * Substitui `{outros_count}` pela contagem final se passado (#2319).
 *
 * Retorna `null` se a subseção não existe (backward-compat com 03-social.md
 * gerados antes do schema #595 — main only).
 */
export function extractCommentDiaria(
  socialMd: string,
  destaque: string,
  editionUrl: string | null = null,
  outrosCount: number | null = null,
): string | null {
  const block = extractDestaqueBlock(socialMd, destaque);
  // Match `### comment_diaria\n...` até `### comment_pixel` ou fim
  const re = /\n### comment_diaria\b\s*\n([\s\S]*?)(?=\n### comment_(pixel|diaria)\b|$)/;
  const m = block.match(re);
  if (!m) return null;
  let text = m[1].trim();
  if (editionUrl) {
    text = text.replaceAll("{edition_url}", editionUrl);
  }
  if (outrosCount !== null) {
    text = text.replaceAll("{outros_count}", String(outrosCount));
  }
  return text;
}

/**
 * Extrai o texto do `### comment_pixel` de um destaque (#595).
 * Retorna `null` se a subseção não existe.
 */
export function extractCommentPixel(socialMd: string, destaque: string): string | null {
  const block = extractDestaqueBlock(socialMd, destaque);
  const re = /\n### comment_pixel\b\s*\n([\s\S]*?)(?=\n### comment_(diaria|pixel)\b|$)/;
  const m = block.match(re);
  if (!m) return null;
  return m[1].trim();
}

/**
 * Sanitiza fallback_reason antes de gravar no entry. Worker pode retornar
 * HTML 500 longo com stack trace + paths internos; mesmo com `wmsg` truncado
 * em 300 chars (per `postToWorkerQueue` retorno error message), pode vazar
 * info irrelevante / sensível. Estratégia:
 *   - Se a mensagem contém um HTTP status (`HTTP NNN`), extrai o status code
 *     + a primeira linha (sem o status), max 100 chars.
 *   - Senão, usa só a primeira linha truncada em 100 chars.
 * Exposed para tests.
 */
export function sanitizeFallbackReason(raw: string): string {
  const httpMatch = raw.match(/HTTP \d{3}/);
  const firstLine = raw.split("\n")[0].slice(0, 150);
  return httpMatch
    ? `${httpMatch[0]}: ${firstLine.replace(httpMatch[0], "").trim().slice(0, 100)}`
    : firstLine.slice(0, 100);
}

// #6015: detecta erros 4xx do Worker (validação do payload — nunca deve cair
// no fallback que publica imediatamente, ignorando scheduled_at).
export function isClientError(workerMsg: string): boolean {
  const match = workerMsg.match(/HTTP (\d{3})/);
  if (!match) return false;
  const code = parseInt(match[1], 10);
  if (isNaN(code)) return false;
  return code >= 400 && code < 500;
}

// #3385 — shape mínimo de 06-public-images.json lido por este script.
export interface ImageCacheEntry {
  url?: string;
  /** #3385: marcador explícito de que o destaque genuinamente não tem imagem
   * associada (não é falha de upload). Setado por quem gera o cache — hoje
   * nenhum produtor emite isso (todo destaque sempre gera imagem), mas o
   * consumidor (este script) já honra o marcador pra quando isso mudar. */
  no_image?: boolean;
}
export interface ImageCacheFile {
  images?: Record<string, ImageCacheEntry>;
}

export interface ImageCacheState {
  /** Destaques com URL válida — post normal com imagem. */
  destaques_with_url: string[];
  /** #3385: destaques SEM url mas marcados `no_image: true` — genuinamente
   * sem imagem associada. Não é falha; dispatch prossegue com image_url: null. */
  destaques_no_image: string[];
  /** Nem URL nem marcador `no_image` — falha real (upload nunca rodou ou
   * falhou). Dispara o fail-fast #999/#1275. */
  missing: string[];
}

/**
 * #4293: resolve a URL de imagem pública pra um destaque, aplicando a mesma
 * precedência já usada por publish-instagram.ts (~L488) e prep-twitter-posts.ts
 * (resolveTwitterImage, #4264): card 4:5 (`{destaque}_4x5`, com título
 * embutido, #4114/#4090) quando presente no cache, senão o hero 2:1
 * (`cover` pra d1, `{destaque}_2x1` pra d2/d3 — #7399, substitui o 1:1 legado
 * que deixou de ser uploadado por não ter consumidor real). A chave `_4x5` é
 * `optional` em upload-images-public.ts — sua ausência (edição legada,
 * geração pulada) cai silenciosamente pro hero 2:1, nunca é tratada como
 * falha.
 *
 * O marcador `no_image` (#3385) NÃO é lido aqui — quem chama esta função
 * continua consultando `imgCache.images?.[destaque]?.no_image` na chave BASE,
 * nunca na `_4x5`/hero (a variante 4:5 sendo opcional, sua ausência não é
 * sinal de "sem imagem"). `classifyImageCache` abaixo usa esta mesma função
 * pra classificar `destaques_with_url` (#7427 — antes lia só a chave base,
 * divergindo desta precedência e arriscando fail-fast #999/#1275 falso-positivo
 * se o 1:1 legado deixasse de ser gerado/subido — o que de fato aconteceu no
 * #7399).
 */
export function resolvePublicCardImageUrl(
  imgCache: ImageCacheFile | null,
  destaque: string,
): string | null {
  const cardUrl = imgCache?.images?.[`${destaque}_4x5`]?.url;
  const heroKey = destaque === "d1" ? "cover" : `${destaque}_2x1`;
  const heroUrl = imgCache?.images?.[heroKey]?.url;
  return cardUrl ?? heroUrl ?? null;
}

/**
 * #3385: classifica cada destaque em 3 buckets a partir de 06-public-images.json,
 * distinguindo "genuinamente sem imagem" (no_image: true, dispatch OK) de
 * "falha real" (nem URL nem marcador, dispara fail-fast #999/#1275).
 *
 * Exported pra teste direto (evita precisar spawnar o CLI só pra cobrir a
 * classificação — #633 regression coverage do bug original + do novo caso).
 */
export function classifyImageCache(
  destaques: string[],
  imgCache: ImageCacheFile | null,
): ImageCacheState {
  const destaques_with_url = destaques.filter((d) => {
    const url = resolvePublicCardImageUrl(imgCache, d);
    return typeof url === "string" && url.length > 0;
  });
  const destaques_no_image = destaques.filter(
    (d) => !destaques_with_url.includes(d) && imgCache?.images?.[d]?.no_image === true,
  );
  const missing = destaques.filter(
    (d) => !destaques_with_url.includes(d) && !destaques_no_image.includes(d),
  );
  return { destaques_with_url, destaques_no_image, missing };
}

/**
 * #16427 — o POST ao Make pode ter sido aceito (timeout, conexão caída, 5xx ou
 * corpo ilegível): não há consulta possível, então nunca repetir sozinho.
 */
export class MakeWebhookAmbiguousError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MakeWebhookAmbiguousError";
  }
}

/**
 * Envia payload ao webhook Make.com. Retorna a resposta parseada ou lança.
 *
 * #16427: só repete (até `maxAttempts`) a falha CERTA — erro anterior ao envio
 * (DNS, conexão recusada) ou 4xx. Resposta perdida lança
 * `MakeWebhookAmbiguousError` na hora, sem 2º POST.
 *
 * `apiKey` (#3903): quando presente, enviado como header `x-make-apikey` —
 * reativa o `authenticationMethod` que o scenario Make ANTERIOR (2270381) já
 * tinha configurado. Quando ausente (undefined/vazio), o header é OMITIDO —
 * nunca enviamos `x-make-apikey: undefined`/vazio — mantendo o comportamento
 * atual (POST sem auth) até o scenario novo ter a key configurada.
 */
export async function postToMakeWebhook(
  webhookUrl: string,
  payload: MakeWebhookPayload,
  maxAttempts = 2,
  apiKey?: string,
): Promise<MakeWebhookResponse> {
  // URL vazia/inválida: nada sai da máquina (a Retrospectiva passa "" de propósito).
  if (!URL.canParse(webhookUrl)) throw new Error("make_webhook_failed: URL do webhook ausente ou inválida");
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ambiguous = (why: string) =>
      new MakeWebhookAmbiguousError(
        `send_unknown: ${why} — o Make pode ter recebido o post. Conferir o LinkedIn e o histórico do cenário ` +
          "antes de refazer (#16427).",
      );
    try {
      let res: Response;
      try {
        res = await fetch(webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(apiKey ? { "x-make-apikey": apiKey } : {}),
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(CONFIG.timeouts.makeWebhook),
        });
      } catch (e) {
        if (isPreSendNetworkError(e)) throw e;
        throw ambiguous(e instanceof Error ? e.message : String(e));
      }
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        const msg = `Make webhook HTTP ${res.status}: ${body.slice(0, 300)}`;
        if (isAmbiguousHttpStatus(res.status)) throw ambiguous(msg);
        throw new Error(msg);
      }
      // Make.com pode retornar 200 com body vazio ou JSON
      let text: string;
      try {
        text = await res.text();
      } catch (e) {
        throw ambiguous(`resposta ${res.status} ilegível (${e instanceof Error ? e.message : String(e)})`);
      }
      if (!text.trim()) return { accepted: true };
      try {
        return JSON.parse(text) as MakeWebhookResponse;
      } catch {
        // Resposta não-JSON mas HTTP 200 → aceitar como sucesso
        return { accepted: true };
      }
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
      console.error(`[publish-linkedin] attempt ${attempt} failed: ${lastError.message}`);
      if (lastError instanceof MakeWebhookAmbiguousError) break;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }
  throw lastError ?? new Error("make_webhook_failed");
}

/**
 * Enfileira o post no Cloudflare Worker `diaria-linkedin-cron` (KV-backed).
 * Worker fira o webhook Make automaticamente quando `scheduled_at` chega.
 *
 * O cliente HTTP em si mora em `scripts/lib/worker-queue-client.ts` (#8311 —
 * colapsa a cópia local que existia aqui desde antes do #3944 Parte B, e que
 * não herdava o guard de #8303: `WorkerQueueError{status,code}` + parar de
 * retentar em 4xx, já que reenviar o MESMO payload — inclusive o MESMO
 * `X-Diaria-Token`, capturado fora do loop, sem refresh entre tentativas —
 * não muda um erro de validação). Reexportado aqui por compat com callers
 * (`dispatchEntry` abaixo) e testes existentes; mesmo padrão de wrapper fino
 * que `publish-instagram.ts` já usa desde #3944 Parte B.
 *
 * `channel: "linkedin"` é explícito no payload repassado ao cliente
 * compartilhado — o Worker já assumia esse default quando `channel` vinha
 * ausente (`dispatch.ts`: `entry.channel ?? "linkedin"`), então isto nomeia
 * no payload o que já era implícito, sem mudar o que o Worker recebe.
 *
 * MUDANÇA DE COMPORTAMENTO (ver corpo da PR #8311 para detalhes): em erro
 * 4xx do Worker, esta função agora faz 1 tentativa em vez de 2 — o `wmsg`
 * de erro segue no mesmo formato ("Worker queue HTTP NNN: ..."), então
 * `isClientError`/`dispatchEntry` continuam classificando e propagando a
 * falha exatamente como antes; só o número de POSTs reais ao Worker muda.
 *
 * Retorna a resposta do Worker (com `key` da fila) ou lança em falha.
 */
export async function postToWorkerQueue(
  workerUrl: string,
  token: string,
  payload: MakeWebhookPayload,
  maxAttempts = 2,
): Promise<WorkerQueueResponse> {
  // `scheduled_at` nunca é null neste call site (dispatchEntry só chama esta
  // função quando `route === "worker_queue"`, que exige scheduledAt futuro
  // não-null) — o `as string` é só pra tipo, não coage o valor em runtime.
  const queuePayload = {
    ...payload,
    scheduled_at: payload.scheduled_at as string,
    channel: "linkedin" as const,
  };
  return sharedPostToWorkerQueue(workerUrl, token, queuePayload, maxAttempts, "publish-linkedin");
}

// ── Dispatch helper (#595) ────────────────────────────────────────────

/**
 * Input pra um item de fila — main post OU comment (Diar.ia / Pixel).
 * Comments têm `subtype: "comment_diaria" | "comment_pixel"`, `webhookTarget`
 * pode ser "pixel", e `action: "comment"`. Main usa defaults `"main" / "diaria" / "post"`.
 */
export interface DispatchInput {
  destaque: string;
  subtype: PostSubtype;
  text: string;
  imageUrl: string | null;
  scheduledAt: string | null;
  webhookTarget: WebhookTarget;
  action: QueueAction;
  parentDestaque?: string;
  /** #6015: quando false, NUNCA faz fallback Make→imediato mesmo em 5xx/timeout —
   * falha hard com entry `failed` + motivo claro. Pra chamadores em que
   * publicar-agora é pior que não-publicar (ex: artigo especial agendado).
   * Default true preserva o comportamento legado (fallback worker→make). */
  allowImmediateFallback?: boolean;
  /** #12584 — documento PDF, o formato padrão do LinkedIn na diária
   * (D1/D2/D3 main e, desde o #13847, o 4º post USE MELHOR). `ready` tenta documento → carrossel → imagem única;
   * `skip` vai direto na imagem única e grava o motivo. Ausente (comments,
   * artigo especial): imagem única, sem `format` no store — mesmo
   * comportamento de antes do #12584. */
  linkedInDocument?: LinkedInDocumentPlan;
  /** #12584 item 5 — chave idempotente do post na fila do Worker. Ausente,
   * com plano de documento: a da diária (`linkedInDailyIdempotencyKey`, com
   * `ctx.idempotencyNamespace`); num comentário da diária, a mesma chave com o
   * `subtype` no lugar de `main` (#14011). String: esta chave (Retrospectiva mensal, uma
   * por história). `null`: sem chave, como antes do #12661 — só com plano
   * `skip` (artigo especial, que só registra o formato no store); um plano
   * `ready` sem chave vira `failed`, porque o documento depende dela pra não
   * duplicar o post entre os degraus. */
  idempotencyKey?: string | null;
}

/** #12584 — plano do documento PDF de um post (ver `DispatchInput.linkedInDocument`). */
export type LinkedInDocumentPlan =
  | {
      status: "ready";
      /** Os 5 slides (capa → p1 → p2 → p3 → CTA), na ordem do carrossel. */
      carouselImageUrls: string[];
      /** #16582: qual carrossel virou o documento. */
      carouselFormat?: SocialCarousel["format"];
      /** Gera e hospeda o PDF; chamado só na rota do Worker. */
      prepareDocument: () => Promise<LinkedInDocument>;
    }
  | {
      status: "skip";
      /** `carousel_incomplete` (faltou slide, tudo-ou-nada como no Instagram)
       *  ou `opt_out` (`--linkedin-format image`). */
      reason: string;
    };

export interface DispatchContext {
  publishedPath: string;
  webhookUrl: string;
  /** #3903 — MAKE_WEBHOOK_API_KEY, repassado como header `x-make-apikey` em
   * todo POST direto ao webhook Make (fire-now e fallback worker→make).
   * Undefined = header omitido (migração incremental, sem auth configurada). */
  apiKey?: string;
  workerUrl: string;
  workerToken: string;
  useWorkerForScheduled: boolean;
  editionDate: string;
  /** #1056 — quando true, todas as entries gravadas em 06-social-published.json
   * recebem `is_test: true`. Usado pelo `delete-test-schedules.ts --require-is-test`
   * pra cleanup seguro só de artefatos de teste, sem deletar produção. */
  isTest?: boolean;
  /** #3311: override SÓ pra isolamento de teste — repassado ao `logEvent` de
   * auditoria em `dispatchEntry`. Sem isso, `logEvent` cai no default
   * `process.cwd()` — inofensivo em produção (roda da raiz do repo), mas
   * testes que chamam `dispatchEntry` diretamente (in-process, não spawnado)
   * gravavam entries fabricadas (edition: "260999") direto em
   * `data/run-log.jsonl` REAL do worktree a cada test run. `main()` sempre
   * passa `ROOT` explicitamente (nunca confia em `process.cwd()` implícito).
   */
  rootDir?: string;
  /** #12664 — leituras da fila (`GET /list`) antes do fallback Make do post
   *  com `idempotency_key`. Só testes passam (backoff 0). */
  queueLookup?: IdempotencyLookupOptions;
  /** #12584 item 5 — namespace da chave idempotente derivada (default
   * `linkedin-daily`). O lote da anual passa o seu
   * (`linkedInIdempotencyNamespaceForDir`) pra não colidir com a diária do
   * mesmo dia. */
  idempotencyNamespace?: string;
}

/**
 * Despacha um item LinkedIn (main, comment_diaria ou comment_pixel) — extrai
 * a lógica que era inline no loop de destaques (#595, refactor pra suportar 9
 * items por edição em vez de 3).
 *
 * Decide route (worker_queue se scheduled futuro + worker configurado, senão
 * make_now), monta payload, dispara, e grava entry em 06-social-published.json.
 * Em failure, grava entry com status="failed" + reason.
 *
 * Exported pra testes (#595 review) — caller principal é main() inline.
 */
export async function dispatchEntry(
  input: DispatchInput,
  ctx: DispatchContext,
): Promise<PostEntry> {
  const { destaque: d, subtype, text, imageUrl, scheduledAt } = input;
  const tag = `linkedin/${d}/${subtype}`;

  // Schema-validated payload (#1032)
  const payload: MakeWebhookPayload = parseMakeWebhookPayload({
    text,
    image_url: imageUrl,
    scheduled_at: scheduledAt,
    destaque: d,
    webhook_target: input.webhookTarget,
    action: input.action,
    ...(input.parentDestaque !== undefined && { parent_destaque: input.parentDestaque }),
  });

  // Route decision: comments precisam de worker queue (timing relativo ao main).
  // Main pode usar make_now se scheduled é passado.
  const isFutureSchedule = scheduledAt !== null && Date.parse(scheduledAt) > Date.now();
  const route: "worker_queue" | "make_now" =
    ctx.useWorkerForScheduled && isFutureSchedule ? "worker_queue" : "make_now";

  logEvent({
    edition: ctx.editionDate,
    stage: 4,
    agent: "publish-linkedin",
    level: "info",
    message: `${tag} dispatched via ${route}`,
    details: { route, scheduled_at: scheduledAt, destaque: d, subtype, webhook_target: input.webhookTarget, action: input.action },
  }, ctx.rootDir);

  // #12584 — campos de formato gravados no store quando o post tem plano de
  // documento. Ficam vazios sem plano (comments, artigo especial). O 4º post
  // (USE MELHOR) tem plano desde o #13847.
  const docPlan = input.linkedInDocument;
  const formatTag = (format: LinkedInDailyFormat, extra: Record<string, string | undefined> = {}): Record<string, string> => {
    if (!docPlan) return {};
    const out: Record<string, string> = { format };
    // #16582: imagem única não é carrossel nenhum.
    if (format !== "single_image" && docPlan.status === "ready" && docPlan.carouselFormat) out.carousel_format = docPlan.carouselFormat;
    for (const [k, v] of Object.entries(extra)) if (v !== undefined) out[k] = v;
    return out;
  };
  // Motivo do fallback pra imagem única quando o documento não chega a ser tentado.
  let singleImageReasons: Record<string, string | undefined> =
    docPlan?.status === "skip" ? { document_fallback_reason: docPlan.reason } : {};
  // #12661 — mesma chave nos três degraus (documento → carrossel → imagem
  // única na fila do Worker): retry depois de resposta perdida e degrau por
  // cima de entry gravada sem resposta caem na MESMA entry, um post só.
  // #14011 — os comentários da diária (`comment_diaria`, `comment_pixel`) também
  // levam chave, com o `subtype` no lugar de `main`: sem ela, um 5xx/timeout
  // depois do commit duplicava a entry no retry e pulava o lookup do #12664,
  // e o fallback Make publicava o comentário na hora, por cima do agendado.
  const isDailyComment = subtype === "comment_diaria" || subtype === "comment_pixel";
  const dailyIdempotencyKey =
    input.idempotencyKey === null
      ? undefined
      : (input.idempotencyKey ??
        (docPlan || isDailyComment
          ? linkedInDailyIdempotencyKey(ctx.editionDate, d, {
              isTest: ctx.isTest === true,
              namespace: ctx.idempotencyNamespace,
              slot: isDailyComment ? subtype : "main",
            })
          : undefined));

  try {
    let entry: PostEntry | null = null;
    if (docPlan?.status === "ready" && dailyIdempotencyKey === undefined) {
      throw new Error("plano de documento PDF sem idempotency_key (idempotencyKey: null só vale com plano skip, #12584)");
    }
    if (route === "worker_queue" && docPlan?.status === "ready") {
      // #12584 — degraus 1 e 2 (documento → carrossel). Erro ambíguo
      // (5xx/timeout) propaga para o catch externo e vira `failed`, SEM o
      // fallback Make imediato do #887: a entry pode ter sido gravada no
      // Worker, e publicar a imagem única por cima duplicaria o post (#11106).
      console.log(`Queuing ${tag} as LinkedIn document via Cloudflare Worker (fire at ${scheduledAt})...`);
      let rich;
      try {
        rich = await enqueueLinkedInDocumentOrCarousel(
          ctx.workerUrl,
          ctx.workerToken,
          { text, scheduled_at: scheduledAt as string, destaque: d, idempotency_key: dailyIdempotencyKey as string },
          { carouselImageUrls: docPlan.carouselImageUrls, prepareDocument: docPlan.prepareDocument },
        );
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        throw new Error(
          `${m} (documento/carrossel do LinkedIn: falha ambígua, o post pode estar na fila — sem fallback por cima, #11106; confira a fila do Worker antes de re-rodar)`,
        );
      }
      if (rich.queued) {
        entry = {
          platform: "linkedin",
          destaque: d,
          subtype,
          url: null,
          status: "scheduled",
          scheduled_at: scheduledAt,
          route,
          worker_queue_key: rich.key,
          webhook_target: input.webhookTarget,
          action: input.action,
          ...formatTag(rich.format, {
            document_url: rich.document_url,
            document_fallback_reason: rich.document_fallback_reason,
          }),
        };
      } else {
        singleImageReasons = {
          document_fallback_reason: rich.document_fallback_reason,
          carousel_fallback_reason: rich.carousel_fallback_reason,
        };
      }
    } else if (route === "make_now" && docPlan?.status === "ready") {
      // #12584 — o webhook Make não publica documento: imagem única com aviso.
      console.warn(
        `WARN ${tag} — rota make_now (fire-now ou horário passado) não publica documento PDF; fallback: imagem única.`,
      );
      singleImageReasons = { document_fallback_reason: "make_now_route" };
    }
    if (entry) {
      // já enfileirado como documento ou carrossel
    } else if (route === "worker_queue") {
      console.log(`Queuing ${tag} via Cloudflare Worker (fire at ${scheduledAt})...`);
      try {
        const response = await postToWorkerQueue(
          ctx.workerUrl,
          ctx.workerToken,
          dailyIdempotencyKey ? { ...payload, idempotency_key: dailyIdempotencyKey } : payload,
        );
        entry = {
          platform: "linkedin",
          destaque: d,
          subtype,
          url: null,
          status: "scheduled",
          scheduled_at: scheduledAt,
          route,
          worker_queue_key: response.key,
          webhook_target: input.webhookTarget,
          action: input.action,
          ...formatTag("single_image", singleImageReasons),
        };
      } catch (workerError: unknown) {
        // #887 fallback: Worker falhou → tenta Make direto. Mas Pixel comments
        // SÓ tem URL no Worker (Diar.ia webhookUrl não é Pixel) — fallback
        // não-aplicável pra webhook_target=pixel; falha entry com reason claro.
        const wmsg = workerError instanceof Error ? workerError.message : String(workerError);
        // #12802 — 409 `already_fired`/`fire_in_progress` da chave idempotente:
        // o post desta chave já saiu ou está saindo. É sucesso, como nos degraus
        // documento/carrossel (`linkedin-daily-document.ts`) e no semanal —
        // antes o `isClientError` abaixo lia o 409 como 4xx de validação e a
        // entry virava `failed`, empurrando o editor a repostar à mão.
        const firedKey = dailyIdempotencyKey ? idempotentConflictKey(workerError) : null;
        if (firedKey !== null) {
          console.warn(
            `WARN ${tag} — a fila do Worker já tem este post disparado ou disparando (${dailyIdempotencyKey}); nada novo enfileirado (#12802).`,
          );
          entry = {
            platform: "linkedin",
            destaque: d,
            subtype,
            url: null,
            status: "scheduled",
            scheduled_at: scheduledAt,
            route,
            worker_queue_key: firedKey,
            webhook_target: input.webhookTarget,
            action: input.action,
            ...formatTag("single_image", singleImageReasons),
          };
        }
        // #6015: 4xx do Worker (validação do payload) NÃO deve cair no fallback
        // que publica imediatamente — isso trocaria "não publicou" por
        // "publicou na hora errada, publicamente" (bug real #6015, 23/08).
        // Só faz fallback (post imediato via Make) para 5xx / timeout / rede.
        // Quando `allowImmediateFallback` é explicitamente false (ex: artigo
        // especial agendado), propaga como falha dura (entry failed).
        if (!entry && input.webhookTarget === "pixel") {
          throw new Error(
            `${wmsg} (fallback worker→make não disponível pra webhook_target=pixel — Make scenario Pixel não tem URL local)`,
          );
        }
        const is4xx = isClientError(wmsg);
        const shouldPropagateAsFailure = !entry && (is4xx || input.allowImmediateFallback === false);
        if (shouldPropagateAsFailure) {
          const reasonSuffix = is4xx ? " (Worker 4xx — validação do payload; fallback imediato não é aceitável)" : " (fallback desativado: allowImmediateFallback=false)";
          throw new Error(`${wmsg}${reasonSuffix}`);
        }
        // #12664 — post com `idempotency_key` (a diária): o 5xx/timeout pode ter
        // vindo DEPOIS de o Worker gravar a entry. Antes do Make (que publica na
        // hora), procurar a chave na fila: achou = o post já está agendado;
        // fila ilegível = ausência não provada, `failed` sem Make por cima.
        if (!entry && dailyIdempotencyKey) {
          const lookup = await findWorkerQueueEntryByIdempotencyKey(
            ctx.workerUrl,
            ctx.workerToken,
            dailyIdempotencyKey,
            ctx.queueLookup,
          );
          if (lookup.status === "found") {
            console.warn(
              `[publish-linkedin] Worker falhou (${wmsg}), mas a fila já tem ${lookup.key} com a idempotency_key ${dailyIdempotencyKey} — agendado, sem fallback Make (#12664)`,
            );
            entry = {
              platform: "linkedin",
              destaque: d,
              subtype,
              url: null,
              status: "scheduled",
              scheduled_at: scheduledAt,
              route,
              worker_queue_key: lookup.key,
              webhook_target: input.webhookTarget,
              action: input.action,
              ...formatTag("single_image", singleImageReasons),
            };
          } else if (lookup.status === "error") {
            throw new Error(
              `${wmsg} (fila do Worker ilegível depois da falha: ${lookup.error} — o post pode estar na fila; sem fallback Make por cima, #12664. Confira a fila do Worker antes de re-rodar)`,
            );
          }
        }
        // Fallback Make (#887): 5xx/timeout sem chave, ou com a chave ausente
        // da fila em todas as leituras (#12664).
        if (!entry) {
          console.warn(
            `[publish-linkedin] Worker falhou (${wmsg}), fallback pra Make direto (post imediato, ignora scheduled_at)`,
          );
          const response = await postToMakeWebhook(ctx.webhookUrl, payload, 2, ctx.apiKey);
          entry = {
            platform: "linkedin",
            destaque: d,
            subtype,
            url: null,
            status: "draft",
            scheduled_at: scheduledAt,
            route,
            make_request_id: response.request_id,
            fallback_used: true,
            fallback_reason: sanitizeFallbackReason(wmsg),
            webhook_target: input.webhookTarget,
            action: input.action,
            ...formatTag("single_image", singleImageReasons),
          };
        }
      }
    } else {
      // route === "make_now"
      // Pixel não tem fallback make_now (URL é só no Worker). Falha early.
      if (input.webhookTarget === "pixel") {
        throw new Error(
          `webhook_target=pixel exige Worker configurado — make_now não suportado (Pixel webhook URL fica só no Worker secret)`,
        );
      }
      console.log(`Publishing ${tag} via Make.com (fire-now)...`);
      const response = await postToMakeWebhook(ctx.webhookUrl, payload, 2, ctx.apiKey);
      entry = {
        platform: "linkedin",
        destaque: d,
        subtype,
        url: null,
        status: "draft",
        scheduled_at: scheduledAt,
        route,
        make_request_id: response.request_id,
        webhook_target: input.webhookTarget,
        action: input.action,
        ...formatTag("single_image", singleImageReasons),
      };
    }
    if (!entry) throw new Error("dispatchEntry: entry não montada (bug de fluxo)");
    if (ctx.isTest) entry.is_test = true; // #1056
    appendSocialPosts(ctx.publishedPath, [entry]);
    const fallbackTag = entry.fallback_used ? " (fallback worker→make)" : "";
    const formatNote = typeof entry.format === "string" ? ` [${entry.format}]` : "";
    console.log(
      `OK ${tag} — ${entry.status} via ${route}${formatNote}${fallbackTag}${scheduledAt ? ` at ${scheduledAt}` : ""}`,
    );
    return entry;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`FAILED ${tag}: ${msg}`);
    const entry: PostEntry = {
      platform: "linkedin",
      destaque: d,
      subtype,
      url: null,
      // #16427: resposta perdida do Make é `send_unknown` (a retomada pula).
      status: e instanceof MakeWebhookAmbiguousError ? "send_unknown" : "failed",
      scheduled_at: scheduledAt,
      route,
      reason: msg,
      webhook_target: input.webhookTarget,
      action: input.action,
    };
    if (ctx.isTest) entry.is_test = true; // #1056
    appendSocialPosts(ctx.publishedPath, [entry]);
    return entry;
  }
}

/**
 * Calcula scheduled_at de comment relativo ao main (#595).
 * - mainAt no futuro → comment fica em mainAt + offsetMin
 * - mainAt no passado (ou null/make_now) → comment fica em now + offsetMin
 *
 * Razão: se main fira agora (make_now ou já-passou), o comment ainda precisa
 * esperar o LinkedIn aceitar o post pra ele aparecer no "Get Latest" do Make.
 * 3min/8min de buffer de now é suficiente.
 */
export function computeCommentScheduledAt(
  mainAtIso: string | null,
  offsetMinutes: number,
  now: number = Date.now(),
): string {
  const mainMs = mainAtIso ? Date.parse(mainAtIso) : NaN;
  const baseMs = !isNaN(mainMs) && mainMs > now ? mainMs : now;
  return new Date(baseMs + offsetMinutes * 60_000).toISOString();
}

// ── Documento PDF (#12584) ────────────────────────────────────────────

/** Fatia do platform.config.json lida pelo uploader do PDF. */
export interface LinkedInPdfUploaderConfig {
  poll?: { kv_namespace_id?: string; worker_url?: string };
}

/** Uploader default do PDF: KV `POLL` servido em `/img/{key}` (mesmo caminho
 *  do PDF semanal, #12371) + cópia durável no R2 (nunca lança). */
export function defaultLinkedInPdfUploader(config: LinkedInPdfUploaderConfig): LinkedInPdfUploader {
  return async (filePath, kvKey) => {
    const kvNamespaceId = config.poll?.kv_namespace_id;
    const workerUrl = config.poll?.worker_url ?? DIARIA_EIA_URL;
    if (!kvNamespaceId) throw new Error("platform.config.json → poll.kv_namespace_id não configurado (PDF do LinkedIn)");
    const url = await uploadImageToWorkerKV(filePath, kvKey, { kvNamespaceId, workerUrl });
    await archiveUploadedFileToR2(filePath, kvKey);
    return url;
  };
}

/**
 * #12584 — avisa o editor (alarme `acao`) quando um post da diária tentou o
 * documento PDF e caiu no fallback (`pdf_failed:*`/`document_rejected:*`).
 * Um alarme por motivo distinto. Sob o test runner sem `notify` injetado, não
 * faz nada (#8290). Nunca lança.
 */
export async function alarmLinkedInDocumentFallbacks(
  results: readonly PostEntry[],
  editionDate: string,
  notify: typeof notifyEditor | null = isNodeTestContext() ? null : notifyEditor,
  /** #12584 item 5 — superfície no assunto/corpo e onde fica o store. */
  surface: { label: string; store: string } = { label: "diária", store: "_internal/06-social-published.json" },
): Promise<number> {
  if (!notify) return 0;
  const byFingerprint = new Map<string, PostEntry[]>();
  for (const r of results) {
    const reason = typeof r.document_fallback_reason === "string" ? r.document_fallback_reason : undefined;
    if (r.platform !== "linkedin" || !isAlarmingDocumentFallback(reason)) continue;
    const fp = linkedInDailyDocumentFallbackFingerprint(reason as string);
    byFingerprint.set(fp, [...(byFingerprint.get(fp) ?? []), r]);
  }
  let sent = 0;
  for (const [fingerprint, entries] of byFingerprint) {
    const lines = entries.map(
      (e) => `- ${e.destaque}: ${String(e.format ?? e.status)} (${String(e.document_fallback_reason)})`,
    );
    try {
      await notify(
        {
          check: LINKEDIN_DAILY_DOCUMENT_FALLBACK_CHECK,
          fingerprint,
          severity: "acao",
          subject: `LinkedIn da ${surface.label} ${editionDate} saiu sem o documento PDF (${fingerprint.slice(LINKEDIN_DAILY_DOCUMENT_FALLBACK_CHECK.length + 1)})`,
          body:
            `Posts da ${surface.label} ${editionDate} que tentaram o documento PDF (#12584) e caíram no fallback:\n\n${lines.join("\n")}\n\n` +
            `Os posts não se perderam (seguem na fila no formato do fallback). O registro fica em ` +
            `\`${surface.store}\` (\`format\`, \`document_fallback_reason\`).`,
        },
        { cwd: ROOT },
      );
      sent++;
    } catch (e) {
      console.error(`AVISO linkedin: alarme do fallback do documento falhou (${(e as Error).message}) — os posts seguem agendados.`);
    }
  }
  return sent;
}

// ── Main ──────────────────────────────────────────────────────────────

async function main(): Promise<number | void> {
  const { flags, values } = parseArgs(process.argv.slice(2));
  const editionDirRaw = values["edition-dir"];
  if (!editionDirRaw) {
    console.error(
      "Erro: --edition-dir obrigatório.\n" +
        "Uso: npx tsx scripts/publish-linkedin.ts --edition-dir data/editions/260504 [--fire-now]",
    );
    return 1;
  }
  const editionDir = resolveEditionDirArgOrExit(editionDirRaw, { root: ROOT }); // #9427
  // #3311: override SÓ pra isolamento de teste — repassado a todo logEvent
  // deste arquivo. Produção nunca passa essa flag (logRootDir === ROOT em
  // todo uso real, cwd-independente). Mesmo padrão de --log-root-dir em
  // resolve-edition-url.ts (#3310) e verify-accessibility.ts (#3311).
  const logRootDir = values["log-root-dir"] ? resolve(ROOT, values["log-root-dir"]) : ROOT;
  // #1101: default = agendar. `--schedule` continua aceito (no-op se default já é true).
  // Pra forçar post imediato, usar `--fire-now` (opt-in explícito).
  const fireNow = flags.has("fire-now");
  const doSchedule = !fireNow;
  const isTest = flags.has("test-mode"); // #1056 — tag is_test:true em entries
  // #1310 — comments skipped por DEFAULT. Make.com LinkedIn module não suporta
  // `Create Comment` (nem company nem personal). Enfileirar items com
  // action:"comment" gera "Missing value of required parameter 'url'" no Make,
  // 5 retries, DLQ, e spam de email pro editor. Posts comments manualmente
  // pelo Pixel (~T+3min e T+8min após main). Use `--with-comments` pra forçar
  // se Make adicionar suporte futuro. Legacy `--no-comments` ainda aceito por
  // back-compat (no-op — comments já são skip default).
  const noComments = !flags.has("with-comments"); // inverteu em #1310
  if (flags.has("no-comments")) {
    console.warn("AVISO: --no-comments é no-op em #1310+ (comments já são skip default). Use --with-comments pra forçar.");
  }
  if (flags.has("skip-existing")) {
    console.warn("AVISO: --skip-existing não tem efeito (flag legada). Use --no-skip-existing pra desligar o skip.");
  }
  const skipExisting = !flags.has("no-skip-existing"); // default true (#725 bug #2)
  // #12584 — documento PDF é o formato padrão do LinkedIn na diária; `image` é o opt-out.
  const linkedInFormatArg = values["linkedin-format"] ?? "document";
  if (linkedInFormatArg !== "document" && linkedInFormatArg !== "image") {
    console.error(`Erro: --linkedin-format deve ser "document" (default) ou "image" (recebido: "${linkedInFormatArg}").`);
    return 1;
  }
  const documentOptOut = linkedInFormatArg === "image";
  const dayOffsetOverride = values["day-offset"]
    ? parseInt(values["day-offset"], 10)
    : undefined;
  // #595 — URL pública da edição Beehiiv pra substituir `{edition_url}` em
  // comment_diaria. Precedência: --edition-url flag > _internal/05-edition-url.txt
  // > fallback `https://diar.ia.br` (raiz) com warn.
  const editionUrlFlag = values["edition-url"] || undefined;

  // Subset de destaques (--only d1,d2 → ["d1","d2"])
  // #2343: quando --only não fornecido, derivar da seção LinkedIn do 03-social.md
  // para suportar edições com 2 destaques (sem D3).
  const onlyArg = values["only"] || undefined;
  let destaques: string[];
  let includeUseMelhor = true; // #9568 — sem --only, o 4º post entra (se pronto)
  if (onlyArg) {
    const onlyIds = onlyArg
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^(d[123]|um)$/.test(s));
    // #9568: `um` (4º post) é aceito em --only mas não entra em `destaques`
    // (que alimenta o fail-fast de imagem e o loop dos destaques).
    includeUseMelhor = onlyIds.includes("um");
    destaques = onlyIds.filter((s) => s !== "um");
    if (destaques.length === 0 && !includeUseMelhor) {
      console.error("Erro: --only deve conter d1, d2, d3 e/ou um (ex: --only d1,d2).");
      return 1;
    }
  } else {
    // Derive from social MD after it's loaded (set to default for now; refined below after load).
    destaques = ["d1", "d2", "d3"]; // placeholder — overridden after socialMd is loaded
  }

  // Resolver webhook URL: env tem precedência
  const config = JSON.parse(
    readFileSync(resolve(ROOT, "platform.config.json"), "utf8"),
  ) as {
    publishing?: {
      social?: {
        linkedin?: {
          make_webhook_url?: string;
          cloudflare_worker_url?: string;
        };
        [k: string]: unknown;
      };
    };
    [k: string]: unknown;
  };

  const webhookUrl =
    process.env.MAKE_LINKEDIN_WEBHOOK_URL ??
    config.publishing?.social?.linkedin?.make_webhook_url ??
    "";

  if (!webhookUrl) {
    console.error(
      "Erro: webhook Make.com não configurado.\n" +
        "Opções:\n" +
        "  1. Variável de env: MAKE_LINKEDIN_WEBHOOK_URL=https://hook.eu2.make.com/...\n" +
        '  2. platform.config.json → publishing.social.linkedin.make_webhook_url: "..."',
    );
    return 1;
  }

  // #3903 — header x-make-apikey opcional (migração incremental: reativa o
  // authenticationMethod que o scenario Make ANTERIOR já tinha). Ausente =
  // POST sem o header (warning discreto, não bloqueia — comportamento atual).
  const webhookApiKey = process.env.MAKE_WEBHOOK_API_KEY || undefined;
  if (!webhookApiKey) {
    console.warn(
      "[publish-linkedin] AVISO: MAKE_WEBHOOK_API_KEY não configurado — POST ao webhook Make " +
        "sai sem o header x-make-apikey (#3903, migração incremental). Configure quando o " +
        "scenario Make tiver auth habilitada.",
    );
  }

  // Worker URL + token: opcionais. Sem eles, fallback é fire-now via Make webhook
  // (mas posts agendados pra futuro vão postar IMEDIATAMENTE — Make.com não respeita
  // scheduled_at do payload). Configurar pra agendamento real.
  const workerUrl = resolveSocialWorkerUrl(config);
  const workerToken = resolveSocialWorkerToken();
  const useWorkerForScheduled = workerUrl !== "" && workerToken !== "";

  // #923 fail-fast: --schedule sem Worker = silent fire-now bug. Aborta.
  // Bug histórico (2026-05-07): .env não carregava → workerToken="" →
  // useWorkerForScheduled=false → fallback pra Make.com fire-now → 3 posts
  // postados imediatamente em vez de agendados. Pra evitar repetição, qualquer
  // --schedule sem Worker config aborta com mensagem clara.
  if (doSchedule && !useWorkerForScheduled) {
    const lines = [
      "ERRO: --schedule passado mas Cloudflare Worker não está configurado.",
      "  DIARIA_LINKEDIN_CRON_URL: " + (workerUrl ? "set" : "MISSING"),
      "  DIARIA_LINKEDIN_CRON_TOKEN: " +
        (workerToken
          ? "set (length=" + workerToken.length + ")"
          : "MISSING — provavelmente .env não carregado"),
      "",
      "Sem o Worker, --schedule cairia em fire-now via Make.com (publica",
      "IMEDIATAMENTE, ignora scheduled_at). Pra evitar publicação acidental,",
      "este script aborta.",
      "",
      "Resolução:",
      "  1. Confirmar que .env existe e contém DIARIA_LINKEDIN_CRON_TOKEN",
      "  2. Confirmar platform.config.json (ou env DIARIA_LINKEDIN_CRON_URL)",
      "     com cloudflare_worker_url",
      "  3. OU rodar SEM --schedule pra postar imediatamente conscientemente",
    ];
    console.error(lines.join("\n"));
    return 2;
  }

  // Carregar 03-social.md
  const socialMdPath = resolve(editionDir, "03-social.md");
  if (!existsSync(socialMdPath)) {
    console.error("Erro: 03-social.md não encontrado. Rode a Etapa 2 primeiro.");
    return 1;
  }
  const socialMd = readFileSync(socialMdPath, "utf8");

  // #2343: override destaques list from actual social MD when --only not supplied.
  if (!onlyArg) {
    destaques = extractDestaquesFromLinkedInMd(socialMd);
    if (destaques.length === 0) {
      destaques = ["d1", "d2", "d3"]; // fallback
    }
  }

  // #595 — Resolver edition_url pra substituir {edition_url} em comment_diaria.
  // Ordem: --edition-url flag > _internal/05-edition-url.txt > fallback raiz.
  let editionUrl: string;
  if (editionUrlFlag) {
    editionUrl = editionUrlFlag;
    console.log(`#595: edition_url via flag → ${editionUrl}`);
  } else {
    const editionUrlFile = resolve(editionDir, "_internal", "05-edition-url.txt");
    if (existsSync(editionUrlFile)) {
      editionUrl = readFileSync(editionUrlFile, "utf8").trim();
      console.log(`#595: edition_url via 05-edition-url.txt → ${editionUrl}`);
    } else {
      editionUrl = BEEHIIV_BASE_URL;
      console.warn(
        `#595: edition_url não fornecido (sem --edition-url nem 05-edition-url.txt) — fallback ${editionUrl}. ` +
        `#3646: comment_diaria está inerte desde #3627 (03-social.md novo nunca gera essa subseção) — ` +
        `o consumidor real remanescente é resolve-post-pixel.ts no Stage 6, que cairia no mesmo ` +
        `fallback pro \`## post_pixel\` em vez do link direto da edição.`,
      );
    }
  }

  // #2319/#2331: outros_count é resolvido abaixo (após o image-cache fail-fast),
  // pois a resolução pode fail-fast (F3) e deve ocorrer DEPOIS dos guards mais
  // críticos (Worker config e 06-public-images). Declarar aqui pra que o bloco
  // downstream o enxergue no mesmo escopo de main().
  let outrosCount: number | null = null;

  // Extrair edition date (últimos 6 chars do caminho)
  const editionDate = editionDir.replace(/[/\\]+$/, "").split(/[/\\]/).pop()!;
  if (!/^\d{6}$/.test(editionDate)) {
    console.error(
      `Erro: não foi possível extrair AAMMDD do caminho '${editionDir}'.`,
    );
    return 1;
  }

  // Carregar / inicializar estado publicado (mesmo arquivo do facebook)
  const internalDir = resolve(editionDir, "_internal");
  mkdirSync(internalDir, { recursive: true });
  const internalPath = resolve(internalDir, "06-social-published.json");
  const rootPath = resolve(editionDir, "06-social-published.json");
  let publishedPath: string;
  if (existsSync(internalPath)) {
    publishedPath = internalPath;
  } else if (existsSync(rootPath)) {
    publishedPath = rootPath; // backward compat — gravará no root
  } else {
    publishedPath = internalPath; // nova edição
  }
  // #918: Estado lido fresh-on-read em cada iteração via readSocialPublished
  // (evita race com publish-facebook.ts paralelo). appendSocialPosts faz upsert
  // por platform+destaque sob .lock — não precisamos de buffer local.

  // #999/#1275 fail-fast: se 06-public-images.json não existe ou tem destaque
  // sem URL E sem marcador `no_image` explícito, abortar SEMPRE. Make scenario
  // LinkedIn (tanto main quanto comments) exige Image URL — sem ela, post
  // falha 5× e vai pra DLQ silenciosamente.
  //
  // Histórico:
  // - #999 (260508): primeira incidência, fail-fast adicionado mas só ativo com --schedule
  // - #1275 (260513+260514): regressão — 12 comments foram pra DLQ. Cache tinha apenas
  //   {cover, eia_a, eia_b} (mode newsletter) sem {d1, d2, d3} (mode social). Provável
  //   causa: orchestrator pulou 4c-pre OU --fire-now bypass acidental. Fix: remover o
  //   `if (doSchedule)` guard — fail-fast roda SEMPRE, inclusive em --fire-now.
  //   Rationale: post sem imagem cria post LinkedIn quebrado (text-only mas Make scenario
  //   espera image post) → erro do Make → editor recebe spam de email. Safety net pior
  //   que abort claro.
  // - #3385: distingue "genuinamente sem imagem" (destaque marcado `no_image: true`
  //   em 06-public-images.json) de "falha real" (nem URL nem marcador). Só o segundo
  //   caso ainda dispara o fail-fast — o primeiro prossegue com image_url: null no
  //   payload (schema já aceita null explícito desde #1032/#974). Preparação de código
  //   pro Make.com scenario ganhar um branch condicional sem-imagem (bloqueio externo,
  //   só o editor mexe — até lá, nenhum produtor emite `no_image`, então o comportamento
  //   default pra edições reais não muda).
  {
    const imgCachePath = resolve(editionDir, "06-public-images.json");
    let imgCache: ImageCacheFile | null = null;
    let cacheExists = false;
    let cacheParseError = false;

    if (existsSync(imgCachePath)) {
      cacheExists = true;
      try {
        imgCache = JSON.parse(readFileSync(imgCachePath, "utf8")) as ImageCacheFile;
      } catch {
        cacheParseError = true;
      }
    }

    const imgCacheState = classifyImageCache(destaques, cacheParseError ? null : imgCache);
    const keys = Object.keys(imgCache?.images ?? {});

    // Logar SEMPRE o state do cache (audit pra debug futuro de regressões #1275)
    logEvent({
      edition: editionDate,
      stage: 4,
      agent: "publish-linkedin",
      level: imgCacheState.missing.length === 0 ? "info" : "warn",
      message: `image_cache_state: ${imgCacheState.destaques_with_url.length}/${destaques.length} destaques com URL` +
        (imgCacheState.destaques_no_image.length > 0
          ? `, ${imgCacheState.destaques_no_image.length} sem imagem (no_image marcado, #3385)`
          : ""),
      details: { ...imgCacheState, exists: cacheExists, keys, cache_path: imgCachePath },
    }, logRootDir);

    if (imgCacheState.destaques_no_image.length > 0) {
      console.log(
        `#3385: destaque(s) marcado(s) genuinamente sem imagem (no_image: true): ${imgCacheState.destaques_no_image.join(", ")} — dispatch prossegue com image_url: null.`,
      );
    }

    if (imgCacheState.missing.length > 0) {
      console.error(
        [
          `ERRO (#1275 fail-fast): 06-public-images.json não tem URL pra destaque(s): ${imgCacheState.missing.join(", ")}`,
          `  Path: ${imgCachePath}`,
          `  Keys presentes: ${keys.join(", ") || "<arquivo ausente>"}`,
          "  Make scenario LinkedIn (Create Company Image Post) exige Image URL — sem ela,",
          "  webhook retorna BundleValidationError e post entra em retry loop até DLQ.",
          "  Comments (comment_diaria + comment_pixel) também falham mesmo herdando URL do main.",
          "",
          "  Se o destaque genuinamente não tem imagem (não é falha de upload), marque",
          `  images.${imgCacheState.missing[0]}.no_image: true em 06-public-images.json (#3385).`,
          "",
          "Resolução (caso a imagem seja esperada): rodar antes do dispatch:",
          "  npx tsx scripts/upload-images-public.ts --edition-dir " + editionDir + " --mode social",
          "",
          "  (--mode all também serve — uploada cover/eai_a/eia_b + d1/d2/d3 em uma chamada)",
        ].join("\n"),
      );
      return 2;
    }
  }

  // #2319 — Resolver outros_count pra substituir {outros_count} em comment_diaria.
  // Lido do 01-approved-capped.json no Stage 5 (estado FINAL da edição),
  // não do valor injetado no Stage 2, evitando staleness.
  //
  // Colocado APÓS o image-cache fail-fast (#999/#1275) para que os guards mais críticos
  // (Worker config e imagens faltando) tenham prioridade no stderr do editor.
  //
  // #2331/F1-F2-F3: lógica de fallback + fail-fast extraída para
  // resolveOutrosCountFromEditionDir() (#3052) — reusada por resolve-post-pixel.ts,
  // que precisa da mesma resolução pro `## post_pixel` (nunca dispatchado por
  // este script, ver scripts/resolve-post-pixel.ts).
  {
    outrosCount = resolveOutrosCountFromEditionDir(editionDir);

    // F3: se nenhum arquivo foi legível, FAIL LOUD — nunca despachar literal
    if (outrosCount === null) {
      console.error(
        "#2331/F3: ERRO — outros_count não pôde ser resolvido (nenhum approved JSON legível em " +
        resolve(editionDir, "_internal") +
        "). Abortando para não postar literal {outros_count} no LinkedIn.",
      );
      return 2;
    }
  }

  const results: PostEntry[] = [];
  // #16351 — entries só relidas do store nesta rodada (não provam publicação nova).
  const reused = new Set<PostEntry>();
  const ctx: DispatchContext = {
    publishedPath,
    webhookUrl,
    apiKey: webhookApiKey,
    workerUrl,
    workerToken,
    useWorkerForScheduled,
    editionDate,
    isTest,
    rootDir: logRootDir,
    // #12584 item 5 — lote da anual (`data/annual/{slug}/social/{AAMMDD}`):
    // chave própria, senão colide com a diária do mesmo dia.
    idempotencyNamespace: linkedInIdempotencyNamespaceForDir(resolve(editionDir)),
  };

  // #595 — pre-carregar imageUrl por destaque (mesmo source pra todos os
  // subtypes; comments não usam imagem mas o helper aceita null).
  const imageUrlByDestaque: Record<string, string | null> = {};
  // #12584 — os 5 slides do carrossel diário (tudo-ou-nada), base do documento PDF.
  const carouselUrlsByDestaque: Record<string, string[] | null> = {};
  const carouselFormatByDestaque: Record<string, SocialCarousel["format"]> = {};
  for (const d of destaques) {
    let imageUrl: string | null = null;
    carouselUrlsByDestaque[d] = null;
    const imgCachePath = resolve(editionDir, "06-public-images.json");
    if (existsSync(imgCachePath)) {
      try {
        const imgCache = JSON.parse(readFileSync(imgCachePath, "utf8")) as ImageCacheFile;
        // #14893: o documento PDF desliza — capa com o indicador quando o flag
        // está ligado. A imagem única (`imageUrl`, abaixo) segue o `d{N}_4x5` sem seta.
        // #16582: o carrossel ilustrado aprovado vira o documento.
        const carousel = resolveSocialCarousel(editionDir, d, resolveCarouselImageUrls(imgCache.images, d, { swipeCover: isCarouselSwipeIndicatorEnabled(), ctaNetwork: "linkedin" })); // #16031: CTA "Assine em diar.ia.br."
        carouselUrlsByDestaque[d] = carousel.urls;
        carouselFormatByDestaque[d] = carousel.format;
        const entry = imgCache.images?.[d];
        // #4293: card 4:5 (com título) > 1:1 legado — mesma precedência do
        // Instagram/Twitter-X. no_image continua lido da chave base (entry) abaixo.
        const url = resolvePublicCardImageUrl(imgCache, d);
        if (url) {
          imageUrl = url;
          console.log(`linkedin/${d}: imagem → ${url}`);
        } else if (entry?.no_image === true) {
          // #3385: marcador explícito — não é falha, destaque genuinamente sem imagem.
          console.log(`linkedin/${d}: sem imagem (no_image marcado explicitamente, #3385) — post text-only`);
        } else {
          console.warn(`linkedin/${d}: chave '${d}' ausente em 06-public-images.json — post sem imagem`);
        }
      } catch (e) {
        console.warn(`linkedin/${d}: 06-public-images.json inválido — ${(e as Error).message}`);
      }
    } else {
      console.warn(`linkedin/${d}: 06-public-images.json não existe — rodar upload-images-public.ts antes. Post sem imagem.`);
    }
    imageUrlByDestaque[d] = imageUrl;
  }

  // #12584 — título do documento = título escolhido do destaque em 02-reviewed.md.
  const reviewedPath = resolve(editionDir, "02-reviewed.md");
  const reviewedMd = existsSync(reviewedPath) ? readFileSync(reviewedPath, "utf8") : null;
  const pdfUploader = defaultLinkedInPdfUploader(config as LinkedInPdfUploaderConfig);
  const documentPlanFor = (d: string): LinkedInDocumentPlan => {
    if (documentOptOut) return { status: "skip", reason: "opt_out" };
    const slides = carouselUrlsByDestaque[d];
    if (!slides) {
      console.warn(`linkedin/${d}: carrossel incompleto em 06-public-images.json (faltou slide) — imagem única, sem documento PDF.`);
      return { status: "skip", reason: "carousel_incomplete" };
    }
    return {
      status: "ready",
      carouselImageUrls: slides,
      carouselFormat: carouselFormatByDestaque[d],
      prepareDocument: () =>
        prepareDailyLinkedInDocument({
          editionDir,
          destaque: d,
          carouselImageUrls: slides,
          title: resolveLinkedInDocumentTitle(reviewedMd, d, editionDate),
          upload: pdfUploader,
        }),
    };
  };

  for (const d of destaques) {
    // #918: re-ler estado em cada iteração (publish-facebook pode estar
    // gravando em paralelo). appendSocialPosts faz upsert por
    // (platform, destaque, subtype) sob .lock — failed entries são
    // naturalmente substituídas no próximo append (#595 ajusta upsert).
    const currentState = readSocialPublished(publishedPath);

    // Helper: skip se já temos um entry final pra (linkedin, d, subtype).
    const alreadyDone = (subtype: PostSubtype): PostEntry | undefined =>
      currentState.posts.find(
        (p) =>
          p.platform === "linkedin" &&
          p.destaque === d &&
          resolveSubtype(p) === subtype &&
          // #13074: `published` (Worker/Make, sem url) e `send_unknown`
          // (ausente do feed, #13009) também: redespachar duplica o post.
          RESUME_SKIP_STATUSES.has(p.status),
      );

    // ── Calcular mainAt (1× por destaque, reusado pelos comments) ──
    let mainAt: string | null = null;
    if (doSchedule) {
      try {
        mainAt = computeScheduledAt({
          config: config as Parameters<typeof computeScheduledAt>[0]["config"],
          editionDate,
          destaque: d as "d1" | "d2" | "d3",
          platform: "linkedin",
          dayOffsetOverride,
          noVideo: isNoVideoEdition(editionDir), // #15025
        });
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`SKIP linkedin/${d}: schedule_error: ${msg}`);
        // Falha de schedule afeta os 3 subtypes — gravar 3 entries failed
        for (const sub of ["main", "comment_diaria", "comment_pixel"] as const) {
          const entry: PostEntry = {
            platform: "linkedin",
            destaque: d,
            subtype: sub,
            url: null,
            status: "failed",
            scheduled_at: null,
            reason: `schedule_error: ${msg}`,
          };
          if (isTest) entry.is_test = true; // #1056
          appendSocialPosts(publishedPath, [entry]);
          results.push(entry);
        }
        continue;
      }
    }

    // ── 1. MAIN ────────────────────────────────────────────────────
    {
      const existing = skipExisting ? alreadyDone("main") : undefined;
      if (existing) {
        console.log(`SKIP linkedin/${d}/main — already ${existing.status}`);
        results.push(existing);
        reused.add(existing);
      } else {
        let text: string;
        try {
          text = extractPostText(socialMd, d);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`ERROR extracting text for linkedin/${d}/main: ${msg}`);
          const entry: PostEntry = {
            platform: "linkedin",
            destaque: d,
            subtype: "main",
            url: null,
            status: "failed",
            scheduled_at: null,
            reason: msg,
          };
          if (isTest) entry.is_test = true; // #1056
          appendSocialPosts(publishedPath, [entry]);
          results.push(entry);
          continue; // sem main, comments não fazem sentido
        }

        results.push(await dispatchEntry({
          destaque: d,
          subtype: "main",
          text,
          imageUrl: imageUrlByDestaque[d],
          scheduledAt: mainAt,
          webhookTarget: "diaria",
          action: "post",
          linkedInDocument: documentPlanFor(d),
        }, ctx));
      }
    }

    // ── 2-3. COMMENTS (T+3min / T+8min) — só com --schedule (#595 review)
    // Sem --schedule (fire-now mode), comments seriam route=make_now e
    // comment_pixel jogaria erro (Pixel exige Worker). Para preservar backward-
    // compat com `publish-linkedin` ad-hoc fire-now (debug, recovery, retry
    // isolado), pulamos comments quando !doSchedule. Pra editor que quer 9
    // items (3 main + 6 comments), basta passar --schedule.
    if (!doSchedule) {
      console.log(
        `linkedin/${d}: comments pulados (fire-now mode sem --schedule). ` +
          `Pra agendar 9 items por edição (main + comment_diaria + comment_pixel), passe --schedule.`,
      );
      continue;
    }

    // #1075 — Make não suporta CreateCompanyComment nem CreateComment via API
    // pessoal. Editor pode pular comments via --no-comments até Make adicionar
    // suporte ou pivotarmos pra outra plataforma.
    if (noComments) {
      console.log(`linkedin/${d}: comments pulados (--no-comments, #1075)`);
      continue;
    }

    // ── 2. COMMENT_DIARIA (T+3min) ─────────────────────────────────
    {
      const cdText = extractCommentDiaria(socialMd, d, editionUrl, outrosCount);
      if (cdText === null) {
        // Schema antigo (sem subseção comment_diaria) — backward-compat: skip.
        console.log(`linkedin/${d}/comment_diaria: subseção ausente em 03-social.md — schema pré-#595, skip`);
      } else {
        const existing = skipExisting ? alreadyDone("comment_diaria") : undefined;
        if (existing) {
          console.log(`SKIP linkedin/${d}/comment_diaria — already ${existing.status}`);
          results.push(existing);
        } else {
          const cdAt = computeCommentScheduledAt(mainAt, 3);
          results.push(await dispatchEntry({
            destaque: d,
            subtype: "comment_diaria",
            text: cdText,
            imageUrl: null, // comments não levam imagem
            scheduledAt: cdAt,
            webhookTarget: "diaria",
            action: "comment",
            parentDestaque: d,
          }, ctx));
        }
      }
    }

    // ── 3. COMMENT_PIXEL (T+8min) ──────────────────────────────────
    {
      const cpText = extractCommentPixel(socialMd, d);
      if (cpText === null) {
        console.log(`linkedin/${d}/comment_pixel: subseção ausente em 03-social.md — schema pré-#595, skip`);
      } else {
        const existing = skipExisting ? alreadyDone("comment_pixel") : undefined;
        if (existing) {
          console.log(`SKIP linkedin/${d}/comment_pixel — already ${existing.status}`);
          results.push(existing);
        } else {
          const cpAt = computeCommentScheduledAt(mainAt, 8);
          results.push(await dispatchEntry({
            destaque: d,
            subtype: "comment_pixel",
            text: cpText,
            imageUrl: null,
            scheduledAt: cpAt,
            webhookTarget: "pixel",
            action: "comment",
            parentDestaque: d,
          }, ctx));
        }
      }
    }
  }

  // ── 4º post (USE MELHOR, #9568) — página diar.ia.br, slot use_melhor_time.
  // Fail-soft: qualquer peça faltando pula SÓ este post (warning), nunca
  // grava `failed` por ausência nem afeta D1/D2/D3 acima. Erro de agendamento
  // grava `failed`, igual aos destaques. O perfil PESSOAL (vjpixel) não sai
  // daqui nem de lugar nenhum desde a #11398 (post pessoal aposentado).
  let useMelhorSummary: UseMelhorDispatchSummary = { status: "off", reason: "--only sem 'um'" };
  if (includeUseMelhor) {
    const umPlan = planUseMelhorDispatch(editionDir, config);
    reportUseMelhorPlan("linkedin", umPlan, { editionId: editionDate, rootDir: logRootDir });
    useMelhorSummary = summarizeUseMelhor(umPlan, null);
    if (umPlan.status === "ready") {
      const existing = skipExisting
        ? findExistingUseMelhorEntry(readSocialPublished(publishedPath).posts, "linkedin")
        : undefined;
      if (existing) {
        console.log(`SKIP linkedin/um/main — already ${existing.status}`);
        results.push(existing);
        reused.add(existing);
      } else {
        let umImages: Record<string, { url?: string }> | undefined;
        try {
          umImages = (JSON.parse(readFileSync(resolve(editionDir, "06-public-images.json"), "utf8")) as ImageCacheFile)
            .images as Record<string, { url?: string }> | undefined;
        } catch {
          umImages = undefined;
        }
        const built = buildUseMelhorLinkedInPost({ socialMd, plan: umPlan, images: umImages });
        useMelhorSummary = summarizeUseMelhor(umPlan, built);
        if (!built.ok) {
          reportUseMelhorSkip("linkedin", built.reason, { editionId: editionDate, rootDir: logRootDir });
        } else {
          reportUseMelhorImageFallback("linkedin", umPlan, resolveUseMelhorImages(umImages, umPlan), {
            editionId: editionDate,
            rootDir: logRootDir,
            usesCarousel: true, // #13847 — o 4º post também sai como documento/carrossel
          });
          let umAt: string | null = null;
          let scheduleError: string | null = null;
          if (doSchedule) {
            try {
              umAt = computeScheduledAt({
                config: config as Parameters<typeof computeScheduledAt>[0]["config"],
                editionDate,
                destaque: "um",
                platform: "linkedin",
                dayOffsetOverride,
                noVideo: isNoVideoEdition(editionDir), // #15025
              });
            } catch (e) {
              scheduleError = e instanceof Error ? e.message : String(e);
            }
          }
          if (scheduleError !== null) {
            // Mesmo tratamento dos destaques: erro de agendamento é falha real.
            console.error(`SKIP linkedin/um: schedule_error: ${scheduleError}`);
            const entry: PostEntry = {
              platform: "linkedin",
              destaque: "um",
              subtype: "main",
              url: null,
              status: "failed",
              scheduled_at: null,
              reason: `schedule_error: ${scheduleError}`,
            };
            if (isTest) entry.is_test = true;
            appendSocialPosts(publishedPath, [entry]);
            results.push(entry);
          } else {
            // #13847 — documento PDF → carrossel → imagem única, como D1-D3.
            results.push(await dispatchEntry(useMelhorLinkedInDispatchInput({
              built,
              scheduledAt: umAt,
              optOut: documentOptOut,
              captionTitle: umPlan.captionTitle,
              editionDir,
              editionDate,
              upload: pdfUploader,
            }), ctx));
          }
        }
      }
    }
  }

  // #12584 (#12372 item 2) — alarme ao editor quando o documento foi tentado e
  // não saiu. Um por motivo (fingerprint pelo código, reusa a mesma issue).
  // Fail-soft: o post já está na fila no formato do fallback.
  if (!isTest) await alarmLinkedInDocumentFallbacks(results, editionDate);

  // #16351 — publicação completa (sem --only) e real, com todos os documentos
  // aceitos: o alarme não reproduz mais. 4º post com `skip` conta como parcial.
  if (!isTest && !onlyArg && doSchedule && !documentOptOut && useMelhorSummary.status !== "skip") {
    const expected = useMelhorSummary.status === "ready" ? [...destaques, "um"] : destaques;
    if (destaques.length >= 2 && allDailyDocumentsPublished(results, expected, reused)) {
      closeLinkedInDocumentFallbackAlarm(LINKEDIN_DAILY_DOCUMENT_FALLBACK_CHECK);
    }
  }

  // Sumário final
  const summary = {
    total: results.length,
    draft: results.filter((r) => r.status === "draft").length,
    scheduled: results.filter((r) => r.status === "scheduled").length,
    failed: results.filter((r) => r.status === "failed").length,
    send_unknown: results.filter((r) => r.status === "send_unknown").length, // #16427
  };
  for (const r of results.filter((x) => x.status === "send_unknown")) {
    console.warn(
      `AVISO linkedin/${r.destaque}/${resolveSubtype(r)}: envio não confirmado (send_unknown). Conferir o LinkedIn; se o ` +
        "post não saiu, trocar o status desta entry para failed em 06-social-published.json e re-rodar.",
    );
  }

  // #10305 (self-review #10417 finding 3): registro do teste rotativo gravado pelo próprio
  // agendamento, não só pelo passo 5c-3d do playbook. Idempotente entre os 4 publicadores; nunca lança.
  // #10427: `um` só entra no registro se este publicador o agendou.
  if (doSchedule) recordDailyRotationFailSoft(ROOT, editionDate, { useMelhorScheduled: useMelhorScheduledIn(results), d3Scheduled: destaqueScheduledIn(results, "d3"), dayOffsetOverride });
  console.log(JSON.stringify({ out_path: publishedPath, summary, posts: results, use_melhor: useMelhorSummary }, null, 2));
}

if (isMainModule(import.meta.url)) {
  if (refuseDryRun(process.argv.slice(2), "publish-linkedin.ts")) process.exitCode = 1; // #17292
  // #9911: grava process.exitCode em vez de process.exit — no Windows (Node 24) o exit logo após um fetch sai 127.
  else runCli(main, { onError: (e) => console.error("Fatal error:", e) });
}
