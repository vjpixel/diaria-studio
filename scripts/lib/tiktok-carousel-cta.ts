/**
 * tiktok-carousel-cta.ts (#14859)
 *
 * Slide de CTA do carrossel na variante do TikTok ("Assine em diar.ia.br",
 * decisão do editor de 06/12/2026: a bio do TikTok não tem link, #13709).
 * Desde o #16031 o mecanismo é genérico por rede (`carousel-cta-variants.ts`);
 * este módulo mantém a API do TikTok (o kill switch e os nomes de antes) como
 * casca fina sobre ele. Arquivo, chave e carimbo do TikTok não mudaram.
 */
import {
  carouselCtaStampPath,
  ensureCarouselCtaVariantSlide,
  hashCarouselCtaVariant,
  type CarouselCtaVariantResult,
  type RenderCtaVariantFn,
} from "./carousel-cta-variants.ts";

export type RenderTikTokCtaFn = RenderCtaVariantFn;

/** Kill switch do TikTok (`publishing.social.tiktok.enabled`; ausente = ligado, como no prep). */
export function tiktokCarouselEnabled(config: unknown): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (config as any)?.publishing?.social?.tiktok?.enabled !== false;
}

export function tiktokCtaStampPath(editionDir: string): string {
  return carouselCtaStampPath(editionDir, "tiktok");
}

/** Pure: carimbo do que o slide rasteriza (texto + layout). */
export function hashTikTokCtaSlide(): string {
  return hashCarouselCtaVariant("tiktok");
}

export type TikTokCtaSlideResult = CarouselCtaVariantResult;

/** Garante o slide de CTA do TikTok no disco. Nunca lança (ver `ensureCarouselCtaVariantSlide`). */
export async function ensureTikTokCarouselCtaSlide(
  editionDir: string,
  opts: { force?: boolean; render?: RenderTikTokCtaFn; assertFont?: (scriptName: string) => Promise<void> } = {},
): Promise<TikTokCtaSlideResult> {
  return ensureCarouselCtaVariantSlide(editionDir, "tiktok", opts);
}
