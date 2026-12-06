/**
 * tiktok-carousel.ts (#14859)
 *
 * Partes puras do carrossel diário no TikTok (photo mode), publicado pela
 * Buffer no mesmo canal do vertical (`publishing.shorts.tiktok_buffer_channel_id`,
 * #11515). Como o X (#3994), a Buffer só é alcançável pelo MCP da sessão de
 * agente: `scripts/prep-tiktok-posts.ts` monta a lista determinística, o
 * orchestrator (Stage 5, §5c-3d) chama `create_post` e grava o resultado com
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
 * A conferência no post publicado fica pendente para a primeira edição real.
 *
 * ## Fila do plano free da Buffer (10 posts agendados por canal)
 *
 * Por edição o canal recebe até 4 carrosséis (D1, D2, D3 e o 4º post do Use
 * Melhor) mais o vertical: 5. A Etapa 5 roda na véspera, então a fila só cabe
 * se nunca houver mais de uma edição à frente. `TIKTOK_MAX_LEAD_HOURS` pula
 * (com motivo) qualquer carrossel agendado a mais de 36 h do momento do
 * dispatch: Etapa 5 de uma edição com 2+ dias de antecedência não enche a
 * fila do canal.
 */
import { CAROUSEL_SLIDE_SLOTS, carouselImageKeys, resolveCarouselImageUrls } from "./daily-carousel-card.ts";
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
const TERMINAL_PUNCT_RE = /[.!?…:;)"”»]$/u;
const HASHTAG_LINE_RE = /^(#[\p{L}\w-]+)(\s+#[\p{L}\w-]+)*$/u;

/** Pure: troca "link da bio" (e variantes) por "em diar.ia.br" (#13709). */
export function replaceBioLink(text: string): string {
  return text.replace(BIO_LINK_RE, "em diar.ia.br");
}

/** Pure: pontuação final numa linha de texto (hashtags e linhas vazias ficam como estão). */
export function ensureTerminalPunctuation(line: string): string {
  const t = line.trim();
  if (!t || HASHTAG_LINE_RE.test(t) || TERMINAL_PUNCT_RE.test(t)) return t;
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
 * Pure, tudo-ou-nada: os 5 slides (capa + p1..p3 + cta) do destaque em
 * `06-public-images.json`. Faltando qualquer um, devolve o motivo com as
 * chaves ausentes: o TikTok é pulado (sem fallback de imagem única).
 */
export function resolveTikTokCarouselImages(
  images: Record<string, { url?: string }> | undefined,
  destaque: string,
): { ok: true; urls: string[] } | { ok: false; reason: string } {
  const urls = resolveCarouselImageUrls(images, destaque);
  if (urls) return { ok: true, urls };
  const { cover, slides } = carouselImageKeys(destaque);
  const missing = [cover, ...CAROUSEL_SLIDE_SLOTS.map((s) => slides[s])].filter((k) => !images?.[k]?.url);
  return {
    ok: false,
    reason: `carrossel incompleto em 06-public-images.json (faltam ${missing.join(", ")}): TikTok pulado, sem fallback de imagem única (#14859)`,
  };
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

const TIKTOK_POST_URL_RE = /^https:\/\/(?:www\.|vm\.|m\.)?tiktok\.com\//i;

/**
 * Pure (#573, Fase 0 da #14859): estado do post a partir do `get_post` da
 * Buffer. Só é "published" com o link público do TikTok (`externalLink`); o
 * `status` sozinho não basta, porque fica em `sending` com o post já no ar.
 * `sending` sem link vira `scheduled` com nota para conferir na conta.
 */
export function classifyTikTokBufferPost(post: BufferPostSnapshot): TikTokPostVerdict {
  const link = post.externalLink?.trim();
  if (link && TIKTOK_POST_URL_RE.test(link)) return { status: "published", url: link };
  const s = post.status.toLowerCase();
  if (s === "error" || s === "failed") return { status: "failed", reason: post.error?.trim() || `Buffer status ${post.status}` };
  if (s === "sending" || s === "sent") {
    return { status: "scheduled", note: `Buffer em '${post.status}' sem link público: conferir o post na conta @diar.ia.br do TikTok antes de afirmar publicado` };
  }
  return { status: "scheduled" };
}

/** Pure: aceita só link real de post do TikTok (nunca placeholder). */
export function isTikTokPostUrl(url: string): boolean {
  return TIKTOK_POST_URL_RE.test(url) && !/pending|placeholder/i.test(url);
}
