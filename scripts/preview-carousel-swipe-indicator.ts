/**
 * preview-carousel-swipe-indicator.ts (#14861)
 *
 * Prévia LOCAL do indicador de deslize, para o editor aprovar antes de ligar
 * `publishing.social.carousel_swipe_indicator.enabled` no `platform.config.json`
 * (critério de aceite da issue). Renderiza com o indicador forçado, sem ler
 * nem mexer no flag, e com texto de exemplo fixo:
 *
 *   - `swipe-p1.jpg`  — slide de parágrafo do carrossel diário (fundo claro);
 *   - `swipe-cta.jpg` — slide de CTA, que NUNCA leva o indicador (referência);
 *   - `swipe-overlay.jpg` — card de notícia do carrossel semanal, sobre uma
 *     base escura lisa no lugar da arte (o gradiente real é o mesmo).
 *
 * Não publica nem sobe nada; só grava JPEGs em `--out`.
 *
 * Uso: npx tsx scripts/preview-carousel-swipe-indicator.ts --out /caminho/da/previa
 */

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import sharp from "sharp";
import { parseArgs as parseCliArgs, isMainModule } from "./lib/cli-args.ts";
import { buildCarouselSlideTexts, DAILY_CAROUSEL_LAYOUT } from "./lib/daily-carousel-card.ts";
import { renderFlatCard } from "./lib/weekly-flat-card.ts";
import { buildOverlaySvg } from "./lib/social-card-4x5.ts";

const SAMPLE_CARDS = [
  "Exemplo de prévia: o primeiro parágrafo do carrossel fica aqui, no tamanho fixo de sempre.",
  "Segundo parágrafo de exemplo. O indicador de deslize fica no canto de baixo, fora do texto.",
  "Terceiro parágrafo de exemplo, o último antes do slide de CTA.",
].join("\n\n");

export async function renderSwipePreview(outDir: string): Promise<string[]> {
  mkdirSync(outDir, { recursive: true });
  const texts = buildCarouselSlideTexts(SAMPLE_CARDS, null, true);
  const p1 = await renderFlatCard(texts.p1, resolve(outDir, "swipe-p1.jpg"), DAILY_CAROUSEL_LAYOUT);
  const cta = await renderFlatCard(texts.cta, resolve(outDir, "swipe-cta.jpg"), DAILY_CAROUSEL_LAYOUT);
  const overlayPath = resolve(outDir, "swipe-overlay.jpg");
  await sharp({ create: { width: 1080, height: 1350, channels: 3, background: "#5a6470" } })
    .composite([
      {
        input: Buffer.from(buildOverlaySvg("Título de exemplo de um destaque da semana", "10 AGO 2026", undefined, 62, "", undefined, true)),
        top: 0,
        left: 0,
      },
    ])
    .jpeg({ quality: 88 })
    .toFile(overlayPath);
  return [p1, cta, overlayPath];
}

if (isMainModule(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2));
  const out = args.values.out;
  if (!out) {
    console.error("uso: preview-carousel-swipe-indicator.ts --out <dir>");
    process.exit(1);
  }
  renderSwipePreview(resolve(out))
    .then((files) => console.log(JSON.stringify({ files }, null, 2)))
    .catch((e) => {
      console.error("[preview-carousel-swipe-indicator] ERRO:", e);
      process.exit(1);
    });
}
