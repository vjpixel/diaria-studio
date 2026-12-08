/**
 * tiktok-carousel.ts (#14859)
 *
 * Partes puras do carrossel diário no TikTok (photo mode), publicado pela
 * Buffer no mesmo canal do vertical (`publishing.shorts.tiktok_buffer_channel_id`,
 * #11515). Como o X (#3994), a Buffer só é alcançável pelo MCP da sessão de
 * agente: `scripts/prep-tiktok-posts.ts` monta a lista determinística, o
 * orchestrator (Stage 5, §5c-3e) chama `create_post` e grava o resultado com
 * `scripts/append-tiktok-published.ts`.
 *
 * ## Fase 0 (comentários da #14859, 05/12/2026)
 *
 * - A Buffer aceitou 7 imagens JPEG 1080×1350 (4:5) num post do canal TikTok
 *   (`assets[].image`), e o post saiu. O carrossel diário tem 5 slides 4:5.
 * - `metadata.tiktok.isAiGenerated` só vale para vídeo na API da Buffer; o
 *   post de imagens leva só o `title`.
 * - O `status` da Buffer ficou em `sending` por mais de 2 min com o post já
 *   publicado: `classifyTikTokBufferPost` nunca conclui "publicado" só por ele.
 *
 * ## Quebras de linha (nota do editor, comentário 4 da #14859)
 *
 * O post feito à mão saiu "em um bloco só". Documentação de terceiros que
 * publicam pela mesma API de conteúdo do TikTok diz que a API ignora `\n` no
 * texto do post (Ayrshare, "TikTok does not currently support line breaks in
 * the post text"; Publer e SocialBee dizem o mesmo). Nenhuma doc da Buffer
 * fala do assunto, então a hipótese é que a Buffer repassa o `\n` e o TikTok o
 * descarta; não dá para confirmar sem um post real (guard de publicação desta
 * PR). Por isso `buildTikTokCarouselCaption`:
 *
 * 1. mantém as quebras (`\n` entre linhas, linha em branco entre blocos), sem
 *    espaço no fim de linha (espaço antes do `\n` é a causa mais citada de o
 *    app do TikTok juntar as linhas);
 * 2. garante pontuação final em cada linha de texto, para que, se o TikTok
 *    juntar tudo, a legenda continue legível como prosa ("título. corpo.");
 * 3. concentra o separador em `TIKTOK_BLOCK_SEPARATOR`/`TIKTOK_LINE_SEPARATOR`:
 *    se o post real mostrar que o TikTok respeita outro separador (linha com
 *    caractere invisível, por exemplo), a troca é de uma constante.
 *
 * Conferido em 07/12/2026 (#15003, `docs/tiktok-carrossel-buffer.md`): a Buffer
 * guarda o `\n` até o envio e, depois dele, regrava o texto sem quebras; a
 * legenda no TikTok sai num bloco só. Limitação da plataforma, sem formato
 * conhecido que a contorne; a pontuação do item 2 é o que mantém a leitura.
 *
 * ## Fila do plano free da Buffer (10 posts agendados por canal)
 *
 * Por edição o canal recebe até 4 carrosséis (D1, D2, D3 e o 4º post do Use
 * Melhor) mais o vertical: 5. A fila só cabe se nunca houver mais de uma
 * edição à frente, e rodar a Etapa 5 na véspera NÃO garante isso sozinho: às
 * 08:00 BRT da véspera o D3 (21:00 do dia da edição) já fica a 37 h. Por isso
 * `TIKTOK_MAX_LEAD_HOURS` adia (não descarta) qualquer carrossel agendado a
 * mais de 36 h do dispatch: o prep grava uma entry `skipped` com
 * `reason: "deferred_lead: ..."` (que a retomada refaz, porque `skipped` não
 * está em `RESUME_SKIP_STATUSES`), loga WARN no run-log e diz a partir de
 * quando rodar de novo (`dueAt − 36 h`, `tiktokDeferredUntil`).
 */
import { carouselImageKeys, swipeCoverFallbackMessage, TIKTOK_CAROUSEL_CTA_IMAGE_KEY } from "./daily-carousel-card.ts";
import { splitBodyAndTags } from "./social-cta-lines.ts";
import { toSocialPostText } from "./social-post-text.ts";
import { TIKTOK_CAPTION_MAX_CHARS, TIKTOK_TITLE_MAX_CHARS } from "./diaria/short-video.ts";

export { TIKTOK_CAPTION_MAX_CHARS, TIKTOK_TITLE_MAX_CHARS };

/** Separador entre blocos (parágrafos) da legenda. Ver docstring do módulo. */
export const TIKTOK_BLOCK_SEPARATOR = "\n\n";
/** Separador entre linhas do mesmo bloco (itens de lista do `## um`). */
export const TIKTOK_LINE_SEPARATOR = "\n";

/**
 * Linha de canal do TikTok (#13709): a bio do TikTok não tem link, então a
 * legenda nunca diz "link da bio"; aponta o site em texto. Sem `@` e sem URL
 * clicável (a legenda do TikTok não linka).
 */
export const TIKTOK_CAROUSEL_CTA_LINE = "Edição completa em diar.ia.br.";

/** Máximo de imagens por post de fotos no TikTok (o carrossel diário tem 5; o do Use Melhor, N). */
export const TIKTOK_PHOTO_MAX_IMAGES = 35;

/** Ver "Fila do plano free" na docstring do módulo. */
export const TIKTOK_MAX_LEAD_HOURS = 36;

const BIO_LINK_RE = /\bno link (?:da|na) bio\b|\bpelo link (?:da|na|no) (?:bio|perfil)\b|\blink (?:da|na) bio\b/gi;
/** Sobra de "bio"/"link no perfil" na legenda semanal depois de `replaceBioLink`. */
const WEEKLY_BIO_LEFTOVER_RE = /\b(bio|link no perfil)\b/i;
const TERMINAL_PUNCT_RE = /[.!?…:;)"”»]$/u;
/** Linha que termina em hashtag, URL ou emoji não ganha ponto (ponto colado quebra o link/a tag). */
const NO_PUNCT_ENDING_RE = /(?:#[\p{L}\w-]+|https?:\/\/\S+|www\.\S+|\p{Extended_Pictographic}[\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}\p{Extended_Pictographic}]*)$/u;
const HASHTAG_LINE_RE = /^(#[\p{L}\w-]+)(\s+#[\p{L}\w-]+)*$/u;

/** Pure: troca "link da bio" (e variantes) por "em diar.ia.br" (#13709). */
export function replaceBioLink(text: string): string {
  return text.replace(BIO_LINK_RE, "em diar.ia.br");
}

/**
 * Pure: pontuação final numa linha de texto. Linha vazia, só de hashtags, ou
 * que termina em hashtag, URL ou emoji fica como está.
 */
export function ensureTerminalPunctuation(line: string): string {
  const t = line.trim();
  if (!t || HASHTAG_LINE_RE.test(t) || TERMINAL_PUNCT_RE.test(t) || NO_PUNCT_ENDING_RE.test(t)) return t;
  return `${t}.`;
}

/**
 * Pure: legenda do carrossel no TikTok a partir do bloco `## dN` (ou `## um`)
 * da seção `# Social` de `03-social.md`. Remove markdown (`toSocialPostText`),
 * troca "link da bio", acrescenta `TIKTOK_CAROUSEL_CTA_LINE` entre o corpo e
 * as hashtags e normaliza as quebras de linha (ver docstring do módulo).
 * Lança quando o corpo fica vazio ou a legenda passa do teto do TikTok: nunca
 * corta em silêncio.
 */
export function buildTikTokCarouselCaption(rawBlock: string, opts: { titleLine?: string | null } = {}): string {
  const plain = replaceBioLink(toSocialPostText(rawBlock.replace(/\r\n/g, "\n")));
  const { body, tags } = splitBodyAndTags(plain);
  if (!body.trim()) throw new Error("corpo da legenda vazio");
  const blocks: string[] = [];
  const title = opts.titleLine ? toSocialPostText(opts.titleLine).replace(/\s+/g, " ").trim() : "";
  if (title && !body.trimStart().startsWith(title)) blocks.push(ensureTerminalPunctuation(title));
  for (const para of body.split(/\n\s*\n/)) {
    const lines = para.split("\n").map(ensureTerminalPunctuation).filter(Boolean);
    if (lines.length) blocks.push(lines.join(TIKTOK_LINE_SEPARATOR));
  }
  blocks.push(TIKTOK_CAROUSEL_CTA_LINE);
  if (tags) blocks.push(tags.split("\n").map((l) => l.trim()).filter(Boolean).join(" "));
  const caption = blocks.join(TIKTOK_BLOCK_SEPARATOR);
  if (Array.from(caption).length > TIKTOK_CAPTION_MAX_CHARS) {
    throw new Error(`legenda com ${Array.from(caption).length} caracteres passa do teto do TikTok (${TIKTOK_CAPTION_MAX_CHARS}) — sem corte silencioso`);
  }
  return caption;
}

/**
 * Pure (#14859): legenda do carrossel SEMANAL no TikTok a partir da legenda do
 * Instagram semanal (`formatInstagramWeekly`), como no post feito à mão em
 * 05/12/2026: "link da bio" vira "em diar.ia.br" (#13709) e as quebras de
 * linha seguem a mesma normalização da diária (pontuação final por linha,
 * linha em branco entre blocos). Sem `TIKTOK_CAROUSEL_CTA_LINE`: a última
 * linha da legenda semanal já aponta o site depois da troca. Lança se o
 * corpo ficar vazio ou passar do teto: nunca corta em silêncio.
 */
export function buildTikTokWeeklyCaption(instagramCaption: string): string {
  const plain = replaceBioLink(toSocialPostText(instagramCaption.replace(/\r\n/g, "\n")));
  // Variante de "link da bio" que `BIO_LINK_RE` não cobre (ex.: copy nova do
  // Instagram) mandaria o leitor a uma bio sem link (#13709): erro, nunca post.
  const leftover = WEEKLY_BIO_LEFTOVER_RE.exec(plain);
  if (leftover) throw new Error(`legenda semanal ainda cita "${leftover[0]}" depois da troca — a bio do TikTok não tem link (#13709)`);
  const blocks: string[] = [];
  for (const para of plain.split(/\n\s*\n/)) {
    const lines = para.split("\n").map(ensureTerminalPunctuation).filter(Boolean);
    if (lines.length) blocks.push(lines.join(TIKTOK_LINE_SEPARATOR));
  }
  if (blocks.length === 0) throw new Error("legenda semanal vazia");
  const caption = blocks.join(TIKTOK_BLOCK_SEPARATOR);
  if (Array.from(caption).length > TIKTOK_CAPTION_MAX_CHARS) {
    throw new Error(`legenda semanal com ${Array.from(caption).length} caracteres passa do teto do TikTok (${TIKTOK_CAPTION_MAX_CHARS}) — sem corte silencioso`);
  }
  return caption;
}

/** Pure: `metadata.tiktok.title` (≤ 90 caracteres, corta em palavra com "…"). */
export function buildTikTokTitle(title: string): string {
  const clean = toSocialPostText(title).replace(/\s+/g, " ").trim();
  if (!clean) throw new Error("título vazio");
  const chars = Array.from(clean);
  if (chars.length <= TIKTOK_TITLE_MAX_CHARS) return clean;
  const cut = chars.slice(0, TIKTOK_TITLE_MAX_CHARS - 1).join("");
  const space = cut.lastIndexOf(" ");
  return `${(space > 40 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * Pure, tudo-ou-nada: os 5 slides do destaque em `06-public-images.json`, na
 * ordem capa → p1 → p2 → p3 → CTA. O CTA é o da variante do TikTok
 * (`TIKTOK_CAROUSEL_CTA_IMAGE_KEY`, "Assine em diar.ia.br", decisão do editor
 * de 06/12/2026, #13709), nunca o `{d}_carousel_cta` do Instagram, que manda
 * para o "link no perfil" que a bio do TikTok não tem. Faltando qualquer um,
 * devolve o motivo com as chaves ausentes: o TikTok é pulado (sem fallback de
 * imagem única nem de CTA do Instagram).
 */
export function resolveTikTokCarouselImages(
  images: Record<string, { url?: string }> | undefined,
  destaque: string,
  /** #14893: capa com o indicador de deslize (`{d}_carousel_cover`, fallback `{d}_4x5`). */
  opts: { swipeCover?: boolean; warn?: (msg: string) => void } = {},
): { ok: true; urls: string[] } | { ok: false; reason: string } {
  const { cover, swipeCover, slides } = carouselImageKeys(destaque);
  // #14893: com a flag ligada, a capa com o indicador de deslize entra no lugar
  // da capa normal quando existe; sem ela, cai em `{d}_4x5` (mesma regra de
  // `resolveCarouselImageUrls`). O slide final segue o CTA próprio do TikTok (#14859).
  const coverKey = opts.swipeCover && images?.[swipeCover]?.url ? swipeCover : cover;
  const keys = [coverKey, slides.p1, slides.p2, slides.p3, TIKTOK_CAROUSEL_CTA_IMAGE_KEY];
  const missing = keys.filter((k) => !images?.[k]?.url);
  if (missing.length === 0) {
    // #15052 item 1: a queda para a capa sem seta é avisada, nunca silenciosa.
    // #15086: só com o carrossel completo — incompleto, o TikTok é pulado e o
    // aviso de capa sem seta descreveria um post que não saiu.
    if (coverKey !== swipeCover && opts.swipeCover) {
      (opts.warn ?? ((m: string) => console.warn(m)))(swipeCoverFallbackMessage(destaque));
    }
    return { ok: true, urls: keys.map((k) => images![k].url as string) };
  }
  const ctaHint = missing.includes(TIKTOK_CAROUSEL_CTA_IMAGE_KEY)
    ? "; o slide de CTA do TikTok sai de gen-carousel-cards.ts/upload-images-public.ts --mode social"
    : "";
  return {
    ok: false,
    reason: `carrossel incompleto em 06-public-images.json (faltam ${missing.join(", ")}${ctaHint}): TikTok pulado, sem fallback de imagem única (#14859)`,
  };
}

/** Pure: a partir de quando o post adiado cabe na fila (`dueAt − maxLeadHours`, ISO UTC). */
export function tiktokDeferredUntil(dueAt: string, maxLeadHours = TIKTOK_MAX_LEAD_HOURS): string {
  return new Date(Date.parse(dueAt) - maxLeadHours * 3_600_000).toISOString();
}

/** Pure: o `dueAt` passa do horizonte da fila do plano free? */
export function exceedsTikTokLead(dueAt: string, now: number, maxLeadHours = TIKTOK_MAX_LEAD_HOURS): boolean {
  const due = Date.parse(dueAt);
  return !Number.isNaN(due) && due - now > maxLeadHours * 3_600_000;
}

/** O que a conferência da Buffer (`get_post`) devolve e importa aqui. */
export interface BufferPostSnapshot {
  status: string;
  externalLink?: string | null;
  dueAt?: string | null;
  error?: string | null;
}

export type TikTokPostVerdict =
  | { status: "published"; url: string }
  | { status: "scheduled"; note?: string }
  | { status: "failed"; reason: string };

/**
 * Link de POST do TikTok: `tiktok.com/@conta/photo|video/<id>` ou o curto
 * `vm.tiktok.com/<código>`. Link de perfil (`tiktok.com/@conta`) não conta.
 */
const TIKTOK_POST_URL_RE =
  /^https:\/\/(?:(?:www\.|m\.)?tiktok\.com\/@[^/\s?#]+\/(?:photo|video)\/\d+(?:[/?#]\S*)?|vm\.tiktok\.com\/[A-Za-z0-9]+\/?)$/i;

/**
 * Pure (#573, Fase 0 da #14859): estado do post a partir do `get_post` da
 * Buffer. Só é "published" com o link público do TikTok (`externalLink`); o
 * `status` sozinho não basta, porque fica em `sending` com o post já no ar.
 * `sending` sem link vira `scheduled` com nota para conferir na conta.
 */
export function classifyTikTokBufferPost(post: BufferPostSnapshot): TikTokPostVerdict {
  const link = post.externalLink?.trim();
  if (link && isTikTokPostUrl(link)) return { status: "published", url: link };
  const s = post.status.toLowerCase();
  if (s === "error" || s === "failed") return { status: "failed", reason: post.error?.trim() || `Buffer status ${post.status}` };
  if (s === "sending" || s === "sent") {
    return { status: "scheduled", note: `Buffer em '${post.status}' sem link público: conferir o post na conta @diar.ia.br do TikTok antes de afirmar publicado` };
  }
  return { status: "scheduled" };
}

/** Pure: aceita só link real de POST do TikTok (nunca perfil nem placeholder). */
export function isTikTokPostUrl(url: string): boolean {
  return TIKTOK_POST_URL_RE.test(url) && !/pending|placeholder/i.test(url);
}
