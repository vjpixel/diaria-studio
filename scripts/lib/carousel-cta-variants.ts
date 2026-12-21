/**
 * carousel-cta-variants.ts (#16031, generaliza o `tiktok-carousel-cta.ts` do #14859)
 *
 * Slide de CTA do carrossel diário com texto PRÓPRIO por rede (tabela em
 * `CAROUSEL_CTA_VARIANTS`, `daily-carousel-card.ts`): TikTok e LinkedIn
 * "Assine em diar.ia.br.", Facebook "O link para assinar está na legenda deste
 * post.". Instagram e Threads seguem com o slide por destaque.
 *
 * UM arquivo por edição e por rede, compartilhado por D1/D2/D3. Gerado no
 * Stage 3 por `gen-carousel-cards.ts` e, se faltar (edição cujo Stage 3 rodou
 * antes da variante), no upload do Stage 5c-pre (`uploadPublicImages`), que o
 * sobe sob a chave `imageKey` da variante. Fail-soft: sem o slide da rede, o
 * LinkedIn/Facebook caem no slide padrão (`resolveCarouselImageUrls`, com
 * aviso) e o TikTok é pulado (tudo-ou-nada, #14859).
 *
 * Idempotência por conteúdo: carimbo do texto + layout em
 * `_internal/.carousel-cta-{rede}-hash.json` (o do TikTok mantém o nome de
 * antes). Mudar a frase ou o layout regera a arte.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildCarouselCtaVariantText,
  CAROUSEL_CTA_VARIANTS,
  DAILY_CAROUSEL_LAYOUT,
  type CarouselCtaVariantNetwork,
} from "./daily-carousel-card.ts";
import { measureFlatCardBody, renderFlatCard, type FlatCardLayout, type FlatCardText } from "./weekly-flat-card.ts";

export type RenderCtaVariantFn = (text: FlatCardText, outPath: string, layout: FlatCardLayout) => Promise<string>;

export function carouselCtaStampPath(editionDir: string, network: CarouselCtaVariantNetwork): string {
  return resolve(editionDir, "_internal", `.carousel-cta-${network}-hash.json`);
}

/** Pure: carimbo do que o slide rasteriza (texto + layout). */
export function hashCarouselCtaVariant(network: CarouselCtaVariantNetwork): string {
  return createHash("sha256")
    .update(JSON.stringify({ text: buildCarouselCtaVariantText(network), layout: DAILY_CAROUSEL_LAYOUT }))
    .digest("hex")
    .slice(0, 16);
}

function readStamp(editionDir: string, network: CarouselCtaVariantNetwork): string | null {
  const p = carouselCtaStampPath(editionDir, network);
  if (!existsSync(p)) return null;
  try {
    return (JSON.parse(readFileSync(p, "utf8")) as { hash?: string }).hash ?? null;
  } catch {
    return null; // carimbo ilegível = divergente: regera (barato), nunca publica arte velha
  }
}

export interface CarouselCtaVariantResult {
  status: "generated" | "fresh" | "failed";
  path: string;
  reason?: string;
  cause?: "font_missing" | "overflow" | "render";
}

/**
 * Garante o slide de CTA da rede no disco. Nunca lança: falha vira
 * `status: "failed"` com o motivo (quem chama decide se avisa). Na falha, um
 * arquivo antigo com carimbo divergente sai do disco: sem isso o upload
 * subiria a arte velha como se fosse a atual.
 */
export async function ensureCarouselCtaVariantSlide(
  editionDir: string,
  network: CarouselCtaVariantNetwork,
  opts: { force?: boolean; render?: RenderCtaVariantFn; assertFont?: (scriptName: string) => Promise<void> } = {},
): Promise<CarouselCtaVariantResult> {
  const path = resolve(editionDir, CAROUSEL_CTA_VARIANTS[network].filename);
  const hash = hashCarouselCtaVariant(network);
  if (!opts.force && existsSync(path) && readStamp(editionDir, network) === hash) return { status: "fresh", path };

  const failed = (cause: NonNullable<CarouselCtaVariantResult["cause"]>, reason: string): CarouselCtaVariantResult => {
    rmSync(path, { force: true });
    rmSync(carouselCtaStampPath(editionDir, network), { force: true });
    return { status: "failed", path, cause, reason };
  };
  const text = buildCarouselCtaVariantText(network);
  const m = measureFlatCardBody(text.title, DAILY_CAROUSEL_LAYOUT);
  if (m.overflows) {
    return failed("overflow", `CTA do ${network} não cabe no card (${m.blockHeight - m.availableHeight}px além)`);
  }
  if (opts.assertFont) {
    try {
      await opts.assertFont(`carousel-cta-${network} (#16031)`);
    } catch (e) {
      return failed("font_missing", (e as Error).message);
    }
  }
  try {
    await (opts.render ?? renderFlatCard)(text, path, DAILY_CAROUSEL_LAYOUT);
    mkdirSync(resolve(editionDir, "_internal"), { recursive: true });
    writeFileSync(
      carouselCtaStampPath(editionDir, network),
      JSON.stringify({ hash, generated_at: new Date().toISOString() }, null, 2) + "\n",
      "utf8",
    );
    return { status: "generated", path };
  } catch (e) {
    return failed("render", (e as Error).message);
  }
}
