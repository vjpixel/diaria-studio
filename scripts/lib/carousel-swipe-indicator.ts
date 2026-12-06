/**
 * carousel-swipe-indicator.ts (#14861)
 *
 * Indicador de deslize dos carrosséis: um chevron duplo DESENHADO no SVG do
 * card (dois `<path>` com traço), no canto inferior direito, em todos os
 * slides menos o último (o CTA). Pedido do editor (05/12/2026) depois de ver o
 * carrossel semanal no TikTok: quem vê só o 1º slide precisa entender que há
 * mais cards.
 *
 * Por que forma e não caractere: a regra da seta (#9721/#9723, CLAUDE.md)
 * proíbe o glifo de seta em botão, link, CTA ou copy que chega ao leitor. O
 * indicador é pista de direção da interface, como a nav do site (#9743), e a
 * exceção está registrada no CLAUDE.md ao lado da do #9743. Mesmo assim ele
 * nunca é texto: nenhum `<text>` com glifo de seta sai daqui (teste em
 * `test/carousel-swipe-indicator-14861.test.ts`).
 *
 * Por que não empurra o texto: o indicador fica na LINHA DO RODAPÉ (a mesma
 * linha de base do handle e do micro-CTA), abaixo de `TITLE_BOTTOM` de
 * `weekly-flat-card.ts`. A área do corpo (Georgia 62px ancorado no topo,
 * #6078) e o limite do invariante `carousel-text-overflow` (#6439) não mudam.
 *
 * Ligado por `platform.config.json` → `publishing.social.carousel_swipe_indicator.enabled`
 * (default desligado): a issue pede prévia aprovada pelo editor antes de
 * ligar em produção. Com o flag desligado, nenhum carimbo/cache muda (os
 * chamadores só acrescentam a marca ao carimbo quando o indicador está ligado).
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Largura de um chevron (px). */
const CHEVRON_W = 13;
/** Altura do chevron (px) — próxima da altura de maiúscula do rodapé (34px serif). */
export const SWIPE_INDICATOR_HEIGHT = 26;
/** Distância entre os dois chevrons (px). */
const CHEVRON_GAP = 14;
/** Espessura do traço (px). */
const STROKE = 4;
/** Largura total ocupada pelo indicador, incluindo a meia espessura do traço nas bordas. */
export const SWIPE_INDICATOR_WIDTH = CHEVRON_W + CHEVRON_GAP + STROKE;
/** Respiro entre o indicador e o texto à esquerda dele na mesma linha (micro-CTA ou data). */
export const SWIPE_INDICATOR_TEXT_GAP = 18;

/**
 * Pure: `<g>` do indicador, com a borda direita em `right` e a base do
 * desenho alinhada à linha de base `baselineY` do rodapé (o desenho sobe
 * `SWIPE_INDICATOR_HEIGHT` px a partir dela, como uma maiúscula).
 */
export function swipeIndicatorSvg(o: { right: number; baselineY: number; color: string; opacity?: number }): string {
  const half = STROKE / 2;
  const bottom = o.baselineY - half;
  const top = bottom - (SWIPE_INDICATOR_HEIGHT - STROKE);
  const mid = (top + bottom) / 2;
  const x2 = o.right - half; // ponta do 2º chevron
  const x1 = x2 - CHEVRON_GAP; // ponta do 1º chevron
  const chevron = (tip: number) => `M ${tip - CHEVRON_W} ${top} L ${tip} ${mid} L ${tip - CHEVRON_W} ${bottom}`;
  const opacity = o.opacity != null ? ` stroke-opacity="${o.opacity}"` : "";
  return (
    `<g data-swipe-indicator="1" fill="none" stroke="${o.color}"${opacity} stroke-width="${STROKE}" stroke-linecap="round" stroke-linejoin="round">` +
    `<path d="${chevron(x1)}"/><path d="${chevron(x2)}"/></g>`
  );
}

/**
 * Pure: posição `x` (âncora `end`) do texto que divide a linha do rodapé com
 * o indicador. Sem indicador, o texto fica na margem direita de sempre.
 */
export function rightTextAnchorX(right: number, withIndicator: boolean): number {
  return withIndicator ? right - SWIPE_INDICATOR_WIDTH - SWIPE_INDICATOR_TEXT_GAP : right;
}

/** Pure: lê o flag de um `platform.config.json` já parseado. Ausente/malformado = desligado. */
export function swipeIndicatorEnabledFromConfig(cfg: unknown): boolean {
  const v = (cfg as { publishing?: { social?: { carousel_swipe_indicator?: { enabled?: unknown } } } } | null)?.publishing
    ?.social?.carousel_swipe_indicator?.enabled;
  return v === true;
}

/**
 * Pure: o valor do flag para um processo. Dentro do runner do `node:test`
 * (`NODE_TEST_CONTEXT` presente, herdado por todo arquivo de teste rodado com
 * `--test`) o flag é SEMPRE desligado e `readConfig` nem é chamado: os testes
 * que comparam texto/carimbo de slide (daily-carousel-card, use-melhor,
 * buildFlatCardTexts) não podem mudar de veredito no dia em que o editor
 * ligar o flag no `platform.config.json` versionado. Teste que quer o
 * indicador passa `true` explícito ao builder.
 */
export function resolveSwipeIndicatorEnabled(env: NodeJS.ProcessEnv, readConfig: () => unknown): boolean {
  if (env.NODE_TEST_CONTEXT) return false;
  return swipeIndicatorEnabledFromConfig(readConfig());
}

let cached: boolean | undefined;

/**
 * O indicador está ligado nesta máquina? Lê `platform.config.json` uma vez
 * por processo e guarda em cache: mudar o flag só vale para processos novos.
 * Os geradores de carrossel rodam como CLI de vida curta (o Studio os dispara
 * em subprocesso), então na prática a mudança vale na próxima geração.
 * Config ilegível = desligado (o card sai como antes do #14861, nunca quebra
 * o render por causa de um enfeite).
 */
export function isCarouselSwipeIndicatorEnabled(): boolean {
  if (cached !== undefined) return cached;
  try {
    cached = resolveSwipeIndicatorEnabled(process.env, () =>
      JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")),
    );
  } catch (err) {
    console.warn(
      `carousel-swipe-indicator: warn — platform.config.json não leu (${(err as Error).message}); indicador de deslize desligado (#14861).`,
    );
    cached = false;
  }
  return cached;
}
