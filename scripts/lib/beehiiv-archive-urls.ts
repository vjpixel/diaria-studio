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
 * Só o dedup do Stage 1 (`scripts/dedup.ts`) consome: lá a lista comparada é
 * de CANDIDATOS a notícia, e um link de rodapé/CTA do HTML antigo nunca casa
 * com um. Consumidores que conferem os links do próprio `02-reviewed.md`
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

/** Pure: URLs canônicas dos links de um post do arquivo (sem os hosts próprios). */
export function readBeehiivPostUrls(post: BeehiivArchivePost): string[] {
  const html = post.content?.free?.web ?? post.content?.free?.email ?? "";
  if (!html) return [];
  const out = new Set<string>();
  for (const m of html.matchAll(/href="(https?:\/\/[^"]+)"/g)) {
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
