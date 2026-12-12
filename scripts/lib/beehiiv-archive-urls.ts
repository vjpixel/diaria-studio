/**
 * lib/beehiiv-archive-urls.ts (#15183)
 *
 * URLs dos itens publicados nas edições do ARQUIVO Beehiiv
 * (`data/beehiiv-cache/posts/post_*.json`), antes da janela de URL repetida.
 *
 * Decisão do editor (briefing do overnight 261210c): dedup de URL contra TODO
 * o histórico publicado. O `extractPublishedUrlsBeforeWindow` (#15234) cobre
 * as seções de `past-editions.md` (35 edições) e o `02-reviewed.md` das pastas
 * locais, que começam em 260417. As edições anteriores (desde 2025) só existem
 * no arquivo Beehiiv; este módulo fecha esse buraco para o dedup do Stage 1.
 *
 * Só o dedup do Stage 1 (`scripts/dedup.ts`) consome, e lá o match REMOVE o
 * candidato. Por isso só entra o link que é o ITEM publicado (manchete, item
 * de lista, card), nunca link citado no meio de uma frase (#15352): uma
 * referência de passagem a `github.com/openai/codex` numa edição de 2025 não
 * pode tirar do pool o lançamento novo que aponta para a mesma URL. Consumidores que conferem os links do próprio `02-reviewed.md`
 * (invariante de repetição do Stage 4) NÃO devem usar este conjunto: o
 * rodapé da edição corrente casaria com o rodapé arquivado.
 *
 * Data da edição: `resolvePublishDate` (override por slug das edições
 * importadas, #4796, senão `publish_date` em BRT). Post sem data, fora de
 * `confirmed` ou ilegível é pulado (fail-soft, igual aos demais extratores).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolvePublishDate } from "./beehiiv-publish-date.ts";
import { cutoffAammdd, DEDUP_URL_WINDOW_DAYS } from "./past-editions-extract.ts";
import { canonicalize } from "./url-utils.ts";

/**
 * Hosts do próprio projeto e da plataforma: navegação, autor, CTA, apoio.
 * Nunca são o item publicado.
 */
const OWN_HOST_RE = /(^|\.)(beehiiv\.com|diar\.ia\.br|kit\.com|ck\.page|convertkit\.com|apoia\.se)$/i;

export interface BeehiivArchivePost {
  slug?: string | null;
  status?: string | null;
  publish_date?: number | null;
  content?: { free?: { web?: string | null; email?: string | null } | null } | null;
}

/**
 * Fronteira de bloco do HTML do post: o texto visível entre a última delas e
 * o `<a` é o que precede o link DENTRO do mesmo parágrafo/célula/item.
 */
const BLOCK_BOUNDARY_RE = /<\/?(?:p|li|ul|ol|td|tr|table|tbody|div|h[1-6]|blockquote)\b[^>]*>|<br\s*\/?>/gi;

/**
 * Texto antes do link que ainda o faz ser o item, nos formatos antigos do
 * arquivo: rótulo curto com dois-pontos ("Saiba mais:", "Pesquisa:", "Fonte:")
 * ou título do item seguido de hífen e do link da fonte ("OpenAI adquire
 * Statsig - <a>OpenAI</a>", formato de 2025, caso real do #15183). O travessão
 * "—" fica de fora: é o separador do crédito de foto ("Cartagena — <a>").
 *
 * O rótulo curto aceita parênteses fechados ("Pesquisa (PDF):", #15375); um
 * "(" solto antes do link segue de fora ("(<a>ganhe um mês</a>)").
 */
const ITEM_LABEL_MAX = 40;
const ITEM_LABEL_RE = /^[^.,;!?()]+(?:\([^.,;!?()]+\)[^.,;!?()]*)*:$/;
const ITEM_SOURCE_SEPARATOR_RE = /\s[-–]$/;

/**
 * Formato de lista de 2025 (#15375): o título inteiro do item como rótulo,
 * "UCLA desenvolve interface ... paralisados:<a>link</a>", com vírgula e
 * aspas no título. Só vale DENTRO de um item de lista (`<li>`): num parágrafo
 * corrido, "No fim do mês, a empresa esteve em três frentes: <a>" é citação
 * (#15352). Ponto final, "!", "?" ou ";" seguido de espaço no meio = frase
 * corrida, não título.
 */
const LONG_ITEM_LABEL_MAX = 200;
const LONG_ITEM_LABEL_RE = /^[^\s(][^()]*:$/;
const SENTENCE_BREAK_RE = /[.!?;]\s/;

/** O `<a` em `at` está dentro de um `<li>` ainda aberto? */
function isInsideListItem(html: string, at: number): boolean {
  const before = html.slice(0, at);
  let open = -1;
  for (const m of before.matchAll(/<li\b/gi)) open = m.index!;
  if (open < 0) return false;
  return !/<\/li\s*>/i.test(before.slice(open));
}

function decodeTextEntities(s: string): string {
  return s
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&quot;|&#34;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * O `<a>` que começa em `anchorIndex` é o link do ITEM publicado (#15352)?
 * Sim quando é a manchete (`class="headline"`) ou quando abre o próprio bloco
 * (título em `<h1>`, item de lista, célula do card, parágrafo que é só o
 * link), sem texto antes dele no bloco além de um rótulo como "Saiba mais:".
 * Link no meio de uma frase ("Um par de <a>cegonhas</a>", crédito de foto,
 * "(<a>ganhe um mês</a>)", referência no corpo do destaque) é citação, não o
 * item: ele nunca entra no dedup, que REMOVE o candidato que casa.
 */
function isItemAnchor(html: string, anchorIndex: number, blockStart: number): boolean {
  const tagEnd = html.indexOf(">", anchorIndex);
  const openTag = html.slice(anchorIndex, tagEnd < 0 ? undefined : tagEnd + 1);
  if (/\bclass="[^"]*\bheadline\b/.test(openTag)) return true;
  const text = decodeTextEntities(html.slice(blockStart, anchorIndex).replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  if (text === "" || ITEM_SOURCE_SEPARATOR_RE.test(text)) return true;
  if (text.length <= ITEM_LABEL_MAX && ITEM_LABEL_RE.test(text)) return true;
  return (
    text.length <= LONG_ITEM_LABEL_MAX &&
    LONG_ITEM_LABEL_RE.test(text) &&
    !SENTENCE_BREAK_RE.test(text) &&
    isInsideListItem(html, anchorIndex)
  );
}

/**
 * Pure: URLs canônicas dos links de ITEM de um post do arquivo (sem os hosts
 * próprios). Só a âncora que é o item publicado entra (`isItemAnchor`, #15352):
 * link de referência no corpo de um destaque (repositório, página de modelo,
 * produto citado de passagem) não é o item e, se entrasse, removeria do pool
 * um lançamento legítimo que aponta para a mesma URL oficial.
 */
export function readBeehiivPostUrls(post: BeehiivArchivePost): string[] {
  const html = post.content?.free?.web ?? post.content?.free?.email ?? "";
  if (!html) return [];
  const out = new Set<string>();
  // Fim de cada fronteira de bloco, em ordem; os links vêm em ordem também,
  // então um ponteiro só acha a última fronteira antes de cada `<a`.
  const boundaryEnds = [...html.matchAll(BLOCK_BOUNDARY_RE)].map((b) => b.index! + b[0].length);
  let bi = 0;
  let blockStart = 0;
  for (const m of html.matchAll(/<a\b[^>]*?\bhref="(https?:\/\/[^"]+)"/g)) {
    const at = m.index!;
    while (bi < boundaryEnds.length && boundaryEnds[bi] <= at) blockStart = boundaryEnds[bi++];
    if (!isItemAnchor(html, at, blockStart)) continue;
    const raw = m[1].replace(/&amp;/g, "&");
    let host: string;
    try {
      host = new URL(raw).hostname;
    } catch {
      continue;
    }
    if (OWN_HOST_RE.test(host)) continue;
    out.add(canonicalize(raw));
  }
  return [...out];
}

/** AAMMDD da edição do post, ou `null` sem data utilizável. */
export function beehiivPostAammdd(post: BeehiivArchivePost, overrides?: Record<string, string>): string | null {
  const iso = overrides
    ? resolvePublishDate(post.slug, post.publish_date, overrides)
    : resolvePublishDate(post.slug, post.publish_date);
  if (!iso) return null;
  return `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
}

/**
 * Mapa URL canônica → AAMMDD (publicação mais recente) dos posts do arquivo
 * Beehiiv ANTES da janela de `days` dias de `referenceAammdd`. Sem
 * `referenceAammdd` válido ou sem diretório, devolve vazio.
 */
export function extractBeehiivArchiveUrlsBeforeWindow(
  postsDir: string,
  days: number = DEDUP_URL_WINDOW_DAYS,
  referenceAammdd?: string,
  overrides?: Record<string, string>,
): Map<string, string> {
  const out = new Map<string, string>();
  if (!referenceAammdd || !existsSync(postsDir)) return out;
  const cutoff = cutoffAammdd(referenceAammdd, days);
  if (!cutoff) return out;
  let files: string[];
  try {
    files = readdirSync(postsDir).filter((f) => /^post_.*\.json$/.test(f));
  } catch {
    return out;
  }
  for (const f of files) {
    let post: BeehiivArchivePost;
    try {
      const raw = JSON.parse(readFileSync(resolve(postsDir, f), "utf8"));
      post = (raw?.data ?? raw) as BeehiivArchivePost;
    } catch {
      continue; // arquivo ilegível — fail-soft
    }
    if (post.status && post.status !== "confirmed") continue;
    const aammdd = beehiivPostAammdd(post, overrides);
    if (!aammdd || aammdd >= cutoff) continue;
    for (const url of readBeehiivPostUrls(post)) {
      const prev = out.get(url);
      if (!prev || aammdd > prev) out.set(url, aammdd);
    }
  }
  return out;
}
