/**
 * tiktok-carousel-cta.ts (#14859)
 *
 * Slide de CTA do carrossel na variante do TikTok. Decisão do editor de
 * 06/12/2026: a bio do TikTok não tem link (#13709), então o último slide
 * troca "Assine pelo link no perfil @diar.ia.br" por "Assine em diar.ia.br"
 * (`DAILY_CAROUSEL_CTA_TITLE_TIKTOK`). Instagram, Facebook e LinkedIn seguem
 * com o slide de sempre.
 *
 * UM arquivo por edição (`TIKTOK_CAROUSEL_CTA_FILENAME`), compartilhado por
 * D1/D2/D3: o texto não depende do destaque. Gerado no Stage 3 por
 * `gen-carousel-cards.ts` e, se faltar (edição cujo Stage 3 rodou antes desta
 * mudança), no upload do Stage 5c-pre (`uploadPublicImages`), que o sobe
 * como `TIKTOK_CAROUSEL_CTA_IMAGE_KEY`. Fail-soft nos dois pontos: sem o
 * slide, `prep-tiktok-posts.ts` pula o TikTok com o motivo (tudo-ou-nada),
 * e os outros canais não mudam.
 *
 * Idempotência por conteúdo: carimbo do texto + layout em
 * `_internal/.carousel-cta-tiktok-hash.json`, como o `.carousel-source-hash.json`
 * dos slides de D1/D2/D3 (#6064). Mudar a frase ou o layout regera a arte.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildTikTokCarouselCtaText,
  DAILY_CAROUSEL_LAYOUT,
  TIKTOK_CAROUSEL_CTA_FILENAME,
} from "./daily-carousel-card.ts";
import { measureFlatCardBody, renderFlatCard, type FlatCardLayout, type FlatCardText } from "./weekly-flat-card.ts";

export type RenderTikTokCtaFn = (text: FlatCardText, outPath: string, layout: FlatCardLayout) => Promise<string>;

/** Kill switch do TikTok (`publishing.social.tiktok.enabled`; ausente = ligado, como no prep). */
export function tiktokCarouselEnabled(config: unknown): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (config as any)?.publishing?.social?.tiktok?.enabled !== false;
}

export function tiktokCtaStampPath(editionDir: string): string {
  return resolve(editionDir, "_internal", ".carousel-cta-tiktok-hash.json");
}

/** Pure: carimbo do que o slide rasteriza (texto + layout). */
export function hashTikTokCtaSlide(): string {
  return createHash("sha256")
    .update(JSON.stringify({ text: buildTikTokCarouselCtaText(), layout: DAILY_CAROUSEL_LAYOUT }))
    .digest("hex")
    .slice(0, 16);
}

function readStamp(editionDir: string): string | null {
  const p = tiktokCtaStampPath(editionDir);
  if (!existsSync(p)) return null;
  try {
    return (JSON.parse(readFileSync(p, "utf8")) as { hash?: string }).hash ?? null;
  } catch {
    return null; // carimbo ilegível = divergente: regera (barato), nunca publica arte velha
  }
}

export interface TikTokCtaSlideResult {
  status: "generated" | "fresh" | "failed";
  path: string;
  reason?: string;
  cause?: "font_missing" | "overflow" | "render";
}

/**
 * Garante o slide de CTA do TikTok no disco. Nunca lança: falha vira
 * `status: "failed"` com o motivo (quem chama decide se avisa). Na falha, um
 * arquivo antigo com carimbo divergente sai do disco: sem isso o upload
 * subiria a arte velha como se fosse a atual.
 */
export async function ensureTikTokCarouselCtaSlide(
  editionDir: string,
  opts: { force?: boolean; render?: RenderTikTokCtaFn; assertFont?: (scriptName: string) => Promise<void> } = {},
): Promise<TikTokCtaSlideResult> {
  const path = resolve(editionDir, TIKTOK_CAROUSEL_CTA_FILENAME);
  const hash = hashTikTokCtaSlide();
  if (!opts.force && existsSync(path) && readStamp(editionDir) === hash) return { status: "fresh", path };

  const failed = (cause: NonNullable<TikTokCtaSlideResult["cause"]>, reason: string): TikTokCtaSlideResult => {
    rmSync(path, { force: true });
    rmSync(tiktokCtaStampPath(editionDir), { force: true });
    return { status: "failed", path, cause, reason };
  };
  const text = buildTikTokCarouselCtaText();
  const m = measureFlatCardBody(text.title, DAILY_CAROUSEL_LAYOUT);
  if (m.overflows) {
    return failed("overflow", `CTA do TikTok não cabe no card (${m.blockHeight - m.availableHeight}px além)`);
  }
  if (opts.assertFont) {
    try {
      await opts.assertFont("tiktok-carousel-cta (#14859)");
    } catch (e) {
      return failed("font_missing", (e as Error).message);
    }
  }
  try {
    await (opts.render ?? renderFlatCard)(text, path, DAILY_CAROUSEL_LAYOUT);
    mkdirSync(resolve(editionDir, "_internal"), { recursive: true });
    writeFileSync(tiktokCtaStampPath(editionDir), JSON.stringify({ hash, generated_at: new Date().toISOString() }, null, 2) + "\n", "utf8");
    return { status: "generated", path };
  } catch (e) {
    return failed("render", (e as Error).message);
  }
}
