/**
 * scripts/lib/social-card-4x5.ts — lógica de `gen-social-card-4x5.ts`
 *
 * Movida do CLI `scripts/gen-social-card-4x5.ts` em #14001, sem mudança de
 * comportamento: o CLI ficou com o parse de argumentos e o `main()` e
 * reexporta este módulo. Os comandos citados abaixo seguem sendo o CLI.
 *
 * Gera, para cada destaque de uma edição, um card 1080x1350 (proporção 4:5 —
 * o formato de feed que mais ocupa tela no Instagram e no Facebook) com a
 * imagem do destaque em cima e o TÍTULO renderizado embaixo.
 *
 * Existe porque o pipeline só produzia 2:1 (hero do e-mail) e 1:1 (social):
 * nenhum dos dois carrega o título, então o post dependia 100% da legenda pra
 * dizer do que se trata — e no feed a imagem é o que para o scroll.
 *
 * Reusa o DS canônico (COLORS/FONTS de design-tokens.ts), mesmo cuidado de
 * gen-story-card.ts / gen-default-thumbnail.ts: nada de literal de cor/fonte.
 *
 * Uso:
 *   npx tsx scripts/gen-social-card-4x5.ts --edition-dir data/editions/2607/260727/
 *   npx tsx scripts/gen-social-card-4x5.ts --edition-dir ... --destaque d2
 *
 * Saída: `04-d{N}-4x5.jpg` na raiz da edição (junto dos demais assets de
 * imagem). Imprime JSON com os paths gerados.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import sharp from "sharp";
import { writeCardTitleHash } from "./card-title-stamp.ts"; // #15705
import { COLORS, FONTS } from "./shared/design-tokens.ts";
import { computeCarouselTitleFontSize } from "./weekly-carousel-font-size.ts";
import { DAILY_CAROUSEL_BODY_SIZE } from "./daily-carousel-body-size.ts";
import { rightTextAnchorX, swipeIndicatorSvg } from "./carousel-swipe-indicator.ts"; // #14861
import {
  CARD_4X5_PAD as PAD,
  CARD_4X5_WIDTH as W,
  OVERLAY_WIDTH_FIT_RATIO,
  overlayWrapLines,
  wrapTitle,
  type OverlayWrap,
} from "./card-title-wrap.ts";
export { computeCarouselTitleFontSize };
// #11329: o wrap do título e o critério "cabe no card" vivem em
// `lib/card-title-wrap.ts`, sem `sharp` — o lint de título e o painel do
// Studio importam de lá. Re-exportados aqui para os importadores de sempre.
export {
  dailyCardTitleFits,
  OVERLAY_CHARS_PER_LINE_DIVISOR,
  OVERLAY_WIDTH_FIT_RATIO,
  overlayWrapLines,
  WEEKLY_OVERLAY_WRAP,
  wrapTitle,
  type OverlayWrap,
} from "./card-title-wrap.ts";

const H = 1350;
/** Altura da faixa de texto (embaixo). O resto é imagem. */
const TEXT_H = 470;
const IMG_H = H - TEXT_H;

const FONT_SANS = "'Geist', 'Inter', 'Helvetica Neue', Helvetica, Arial, sans-serif";

/** Escapa texto pra dentro de `<text>` do SVG. */
/** Exportada (#5330) — reusada por weekly-flat-card.ts em vez de duplicar. */
export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * O kicker vem como `🚀 LANÇAMENTO` no MD. Emoji em SVG depende de fonte de
 * emoji instalada (varia por plataforma — mesmo problema de raster documentado
 * em diaria-design), então fica só o texto.
 */
export function stripKickerEmoji(category: string): string {
  return category.replace(/[^\p{L}\p{N}\s?!.-]/gu, "").trim();
}

/**
 * Único layout do card 4:5 hoje (#8499 — o layout "band", faixa de papel
 * separada embaixo, foi removido por não ter consumidor: nenhuma chamada real
 * usava `--layout band`, só o teste unitário do `buildCardSvg` que o
 * implementava). Imagem ocupa o card inteiro, título sobreposto na base sobre
 * um gradiente escuro — o contraste é responsabilidade do gradiente, já que
 * texto claro direto sobre pintura a óleo, sem véu, fica ilegível em qualquer
 * região clara.
 *
 * O gradiente vai de transparente (60% da altura) a quase opaco na base: cobre
 * a área do texto sem apagar a imagem inteira.
 */

/**
 * Pure: fórmula de tamanho de fonte do overlay de notícia — wrap via
 * `wrapTitle` (divisor `OVERLAY_CHARS_PER_LINE_DIVISOR`), tamanho
 * `available/(longest*OVERLAY_WIDTH_FIT_RATIO)` clamped
 * DAILY_CAROUSEL_BODY_SIZE-88. Exportada (#5330 fleet review — achado de 2
 * agentes independentes: `weekly-carousel-font-size.ts` duplicava esses 4
 * números mágicos numa cópia separada, risco de drift silencioso se o
 * clamp/divisor mudar aqui e não lá) — único lugar que define a fórmula;
 * `buildOverlaySvg` e `computeCarouselTitleFontSize` chamam esta função em
 * vez de reimplementar.
 *
 * Piso alinhado a `DAILY_CAROUSEL_BODY_SIZE` (62px, achado ao vivo 260914):
 * era 44 — abaixo do corpo fixo do carrossel diário — e título curto (poucas
 * palavras, wrap em 1 linha) caía nesse piso, violando a regra editorial "a
 * fonte do título deve ser sempre igual ou maior que a fonte do texto".
 * Título de destaque tem de caber em 1-3 linhas a 62px (#11254,
 * `dailyCardTitleFits`, que substituiu o antigo teto fixo de 52 chars) — `buildOverlaySvg` ancora o bloco de título na BASE do
 * card (`baseY = CH - 150`) e cresce PRA CIMA conforme o número de linhas,
 * sem um clamp de altura — a imagem inteira dá espaço de sobra. O risco real
 * de overflow do piso é de LARGURA, não altura: coberto pelo teste de
 * regressão de wrap em bold (`test/gen-social-card-4x5.test.ts`).
 *
 * O bold + piso/wrap recalibrados valem pra TODO chamador de
 * `buildOverlaySvg` — carrossel semanal e capa da anual incluídos, não só a
 * capa diária que motivou o achado — de propósito: o problema de contraste
 * (branco sobre foto+gradiente) é do LAYOUT overlay em si, não específico da
 * diária. Sem cobertura visual automatizada pro card semanal/anual pós-fix;
 * se algum dia regredir lá, é aqui que ajustar — não bifurcar o peso por
 * chamador.
 */
export function overlayFittingFontSize(
  title: string,
  availableWidth: number,
  wrap?: OverlayWrap,
): number {
  const { lines } = overlayWrapLines(title, availableWidth, wrap);
  const longest = Math.max(...lines.map((l) => l.length));
  return Math.max(DAILY_CAROUSEL_BODY_SIZE, Math.min(88, Math.floor(availableWidth / (longest * (wrap?.ratio ?? OVERLAY_WIDTH_FIT_RATIO)))));
}

/**
 * Pure: `title` transborda a largura disponível quando renderizado no
 * overlay a `fontSize` FIXO (#8480, carrossel semanal — cards internos
 * passam a usar sempre `WEEKLY_CAROUSEL_NEWS_CARD_SIZE`, ignorando
 * `overlayFittingFontSize`/`computeCarouselTitleFontSize`)?
 *
 * Mesmo upper-bound de largura já usado como asserção de regressão em
 * `test/gen-social-card-4x5.test.ts` ("título wrapado em 1 linha não estoura
 * a largura... em bold"): `line.length * fontSize * wrap.ratio` é a largura
 * estimada da linha mais larga produzida por `wrapTitle` (mesmo divisor de
 * `wrap` que `buildOverlaySvg` usa pra quebrar, independente do tamanho
 * final). Título de D1/D2/D3 é validado no card DIÁRIO (`dailyCardTitleFits`,
 * #11254); um item de RADAR/USE MELHOR (sem esse teto) pode não caber — é
 * esse caso que este guard existe pra pegar ANTES de renderizar, em vez de
 * deixar um card cortado sair em silêncio (mesma política do carrossel
 * diário, #6078: quem não cabe é reescrito, nunca encolhido/cortado).
 *
 * `wrap` (#8485) PRECISA ser o mesmo que o render real usa — o carrossel
 * SEMANAL renderiza com `WEEKLY_OVERLAY_WRAP` (`weekly-carousel-news-card.ts`/
 * `weekly-instagram-ondemand-card.ts`, via `generateCard({ wrap })`), então
 * quem chama este guard pro caminho semanal deve passar `WEEKLY_OVERLAY_WRAP`
 * explicitamente — o default (constantes diárias) serve só o card do feed
 * diário, que nunca chama este guard hoje (usa auto-size, não tamanho fixo).
 */
export function overlayTitleOverflows(
  title: string,
  fontSize: number,
  availableWidth: number = W - PAD * 2,
  wrap?: OverlayWrap,
): boolean {
  const wrapped = overlayWrapLines(title, availableWidth, wrap);
  if (!wrapped.fits) return true;
  const ratio = wrap?.ratio ?? OVERLAY_WIDTH_FIT_RATIO;
  return wrapped.lines.some((line) => line.length * fontSize * ratio > availableWidth);
}

export function buildOverlaySvg(
  title: string,
  dateLabel = "",
  dims: { w: number; h: number } = { w: W, h: H },
  /**
   * Tamanho de fonte fixo (#5330 — carrossel semanal) — pula o clamp
   * dinâmico normal (44-88, escalado pelo comprimento do título) e usa esse
   * valor pra TODOS os títulos. Existe pra padronizar visualmente um grupo
   * de cards que aparecem lado a lado (o clamp por título, sozinho em cada
   * publicação diária, é a intenção original — só incomoda quando vários
   * títulos de comprimento bem diferente ficam juntos no mesmo carrossel).
   */
  fontSizeOverride?: number,
  /**
   * Linha curta acima da régua teal (ex.: "RETROSPECTIVA DE ANIVERSÁRIO"),
   * para posts que são capítulo de uma série. Vazio = card da diária, sem
   * mudança nenhuma.
   */
  kicker = "",
  /** Quebra/razão do carrossel semanal (#8480); omitido = card diário, inalterado. */
  wrap?: OverlayWrap,
  /**
   * (#14861) Indicador de deslize (chevron duplo desenhado, branco sobre o
   * gradiente escuro da base) no canto inferior direito; a data recua para a
   * esquerda dele. Só para card que é slide do MEIO de um carrossel e nunca é
   * publicado sozinho (os cards recompostos do carrossel semanal). O
   * `04-d{N}-4x5.jpg` diário NÃO usa: ele também sai como imagem única (X,
   * Facebook, LinkedIn página), onde a seta mentiria; a capa dos canais em
   * carrossel é a cópia própria `04-d{N}-carousel-cover-4x5.jpg` (#14893,
   * `generateCard({ carouselCover })`).
   */
  swipeIndicator = false,
): string {
  const { w: CW, h: CH } = dims;
  const available = CW - PAD * 2;
  const wrapped = overlayWrapLines(title, available, wrap);
  if (!wrapped.fits) {
    throw new Error(
      `Título não cabe no card a ${DAILY_CAROUSEL_BODY_SIZE}px em nenhuma quebra: "${title}" — reescreva o título (mais curto), não é cortado (#8589/#6078).`,
    );
  }
  const lines = wrapped.lines;
  const size = fontSizeOverride ?? overlayFittingFontSize(title, available, wrap);
  const lineGap = Math.round(size * 1.18);
  // Ancorado na BASE: o bloco cresce pra cima conforme o número de linhas, então
  // a distância até o rodapé é constante.
  const baseY = CH - 150;
  const startY = baseY - (lines.length - 1) * lineGap;
  const titleLines = lines
    .map(
      // font-weight 700 (achado ao vivo 260914): regular tinha o MESMO peso do
      // corpo do carrossel, mas texto branco sobre gradiente/foto tem contraste
      // bem mais fraco que tinta escura sobre papel liso — medição direta (SVG
      // isolado, sem foto) confirmou font-size proporcionalmente maior (78 vs
      // 62px, ~26%), mas a composição real corrói ~23% do tamanho percebido
      // (bandas de glifo medidas em pixel: 56-58px compostas vs 71-75px
      // isoladas). Negrito resolve o CONTRASTE/presença visual que o
      // font-size sozinho não cobre — e é o padrão pra título de capa.
      (line, i) => `<text x="${PAD}" y="${startY + i * lineGap}" font-family="${FONTS.serif}" font-size="${size}" font-weight="700" fill="#FFFFFF">${esc(line)}</text>`,
    )
    .join("\n  ");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${CW}" height="${CH}" viewBox="0 0 ${CW} ${CH}">
  <defs>
    <linearGradient id="scrim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0.35" stop-color="#000000" stop-opacity="0"/>
      <stop offset="0.62" stop-color="#000000" stop-opacity="0.45"/>
      <stop offset="1" stop-color="#000000" stop-opacity="0.88"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="${CW}" height="${CH}" fill="url(#scrim)"/>
  ${kicker ? `<text x="${PAD}" y="${startY - size - 72}" font-family="${FONT_SANS}" font-size="26" font-weight="600" letter-spacing="3" fill="#FFFFFF" fill-opacity="0.92">${esc(kicker.toUpperCase())}</text>` : ""}
  <rect x="${PAD}" y="${startY - size - 46}" width="64" height="6" rx="3" fill="${COLORS.brand}"/>
  ${titleLines}
  <text x="${PAD}" y="${CH - 62}" font-family="${FONTS.serif}" font-size="34" fill="#FFFFFF">diar<tspan fill="${COLORS.brand}">.</tspan>ia<tspan fill="${COLORS.brand}">.</tspan><tspan fill="${COLORS.brand}">br</tspan></text>
  ${dateLabel ? `<text x="${rightTextAnchorX(CW - PAD, swipeIndicator)}" y="${CH - 62}" text-anchor="end" font-family="${FONT_SANS}" font-size="24" font-weight="500" letter-spacing="1" fill="#FFFFFF" fill-opacity="0.75">${esc(dateLabel)}</text>` : ""}${
    swipeIndicator ? `\n  ${swipeIndicatorSvg({ right: CW - PAD, baselineY: CH - 62, color: "#FFFFFF", opacity: 0.92 })}` : ""
  }
</svg>`;
}

/** `260727` → `27 JUL 2026` (rodapé do card). */
export function editionDateLabel(editionDir: string): string {
  const m = /(\d{2})(\d{2})(\d{2})(?:[\\/])?$/.exec(editionDir.replace(/[\\/]+$/, ""));
  if (!m) return "";
  const [, yy, mm, dd] = m;
  const meses = ["JAN", "FEV", "MAR", "ABR", "MAI", "JUN", "JUL", "AGO", "SET", "OUT", "NOV", "DEZ"];
  const mi = Number(mm) - 1;
  if (mi < 0 || mi > 11) return "";
  return `${dd} ${meses[mi]} 20${yy}`;
}

/**
 * `_internal/social-cover.json` → `{ d1: { kicker }, … }`. Ausente = `null`
 * (card da diária). Presente e malformado lança: sair com a capa sem a linha
 * da série, em silêncio, seria pior.
 */
export function readCoverOverride(
  editionDir: string,
  destaque: string,
): { kicker: string; slidePrefix?: string; slideText?: string } | null {
  const path = resolve(editionDir, "_internal", "social-cover.json");
  if (!existsSync(path)) return null;
  const all = JSON.parse(readFileSync(path, "utf8")) as Record<
    string,
    { kicker?: unknown; slide_prefix?: unknown; slide_text?: unknown }
  >;
  const c = all[destaque];
  if (!c) return null;
  if (typeof c.kicker !== "string" || !c.kicker.trim()) {
    throw new Error(`social-cover.json inválido para ${destaque} em ${path}`);
  }
  if (c.slide_prefix !== undefined && typeof c.slide_prefix !== "string") {
    throw new Error(`social-cover.json: slide_prefix inválido para ${destaque} em ${path}`);
  }
  if (c.slide_text !== undefined && typeof c.slide_text !== "string") {
    throw new Error(`social-cover.json: slide_text inválido para ${destaque} em ${path}`);
  }
  return {
    kicker: c.kicker,
    ...(c.slide_prefix ? { slidePrefix: c.slide_prefix } : {}),
    ...(c.slide_text ? { slideText: c.slide_text } : {}),
  };
}

/**
 * Único valor desde #8499 (era `"4x5" | "9x16"` — 9:16/Stories nunca teve
 * consumidor real, só o teste unitário de `RATIOS["9x16"]`; Stories têm
 * gerador próprio, `gen-story-card.ts`, que não importa deste arquivo).
 * Mantido como tipo/record em vez de inlinar as dims em `generateCard` pra
 * preservar o teste direto de dimensões (#4090 item 5).
 */
export type CardRatio = "4x5";

export const RATIOS: Record<CardRatio, { w: number; h: number; textH: number }> = {
  "4x5": { w: 1080, h: 1350, textH: 470 },
};

export async function generateCard(
  editionDir: string,
  destaque: string,
  title: string,
  _category: string,
  ratio: CardRatio = "4x5",
  /**
   * `fontSizeOverride` (#5330): repassado a `buildOverlaySvg`. `outPath`:
   * grava fora do caminho padrão `04-{destaque}-{ratio}.jpg`, pra recompor
   * o título com tamanho fixo pro carrossel semanal SEM sobrescrever o card
   * já publicado no feed diário (mesma arte-base, arquivo de saída diferente).
   */
  /**
   * `kicker` (#9508): linha de série acima do título sem precisar de
   * `_internal/social-cover.json` (capas da Retrospectiva do Mês, geradas a
   * partir do diretório do ciclo mensal). O `social-cover.json`, se houver,
   * vence.
   */
  /** `swipeIndicator` (#14861): ver `buildOverlaySvg`. Só os cards recompostos do carrossel semanal ligam. */
  /**
   * `carouselCover` (#14893): capa PRÓPRIA do carrossel, com o indicador de
   * deslize, gravada da MESMA arte e do MESMO título na mesma chamada (nunca
   * fica defasada do card de imagem única). `enabled: true` grava
   * `outPath` (default `04-{destaque}-carousel-cover-{ratio}.jpg`, ao lado do
   * card); `enabled: false` APAGA a cópia velha desse path, pra que desligar o
   * flag não deixe uma capa com seta no disco. Ausente = nada muda (os cards
   * do semanal não têm capa de carrossel).
   */
  opts: {
    fontSizeOverride?: number;
    outPath?: string;
    wrap?: OverlayWrap;
    kicker?: string;
    swipeIndicator?: boolean;
    carouselCover?: { enabled: boolean; outPath?: string };
  } = {},
): Promise<string | null> {
  // Ordem de preferência da fonte (decisão editorial 260727 — gerar duas vezes):
  //   1. 4:5 NATIVO — arte composta pro card, entra sem recorte nenhum;
  //   2. master 6:5 — recorte lateral (tentativa de arte única pros dois formatos);
  //   3. 2:1 — legado das edições anteriores ao card existir.
  // Servir e-mail e feed com a MESMA arte degradava o hero 2:1, que passava a ser
  // recorte de uma cena mais alta em vez de composição nativa.
  const nativePath = resolve(editionDir, `04-${destaque}-4x5-nativo.jpg`);
  const masterPath = resolve(editionDir, `04-${destaque}-master.jpg`);
  const widePath = resolve(editionDir, `04-${destaque}-2x1.jpg`);
  const src = [nativePath, masterPath, widePath].find((p) => existsSync(p));
  if (!src) return null;
  const dims = RATIOS[ratio];
  // Capa de série (Etapa 6 da anual): `_internal/social-cover.json` dá, por
  // destaque, a linha da série acima do título, e a capa sai SEM data
  // (decisão do editor, 12/09/2026 — e o diretório é um lote de posts de dias
  // diferentes, a data dele mentiria). A diária não tem esse arquivo e segue igual.
  const cover = readCoverOverride(editionDir, destaque);
  const dateLabel = cover ? "" : editionDateLabel(editionDir);
  // Imagem ocupa o card INTEIRO; o texto vem por cima, sobre o gradiente.
  const full = await sharp(src).resize(dims.w, dims.h, { fit: "cover", position: "top" }).toBuffer();
  const outOverlay = opts.outPath ?? resolve(editionDir, `04-${destaque}-${ratio}.jpg`);
  const kicker = cover?.kicker ?? opts.kicker ?? "";
  const overlay = (swipe: boolean) =>
    Buffer.from(buildOverlaySvg(title, dateLabel, dims, opts.fontSizeOverride, kicker, opts.wrap, swipe));
  await sharp(full)
    .composite([{ input: overlay(opts.swipeIndicator === true), top: 0, left: 0 }])
    .jpeg({ quality: 88 })
    .toFile(outOverlay);
  // #15705: carimbo do título só no card DIÁRIO (sem outPath/kicker: o semanal,
  // a anual e a mensal compõem cards que não são o d{N} da edição).
  // #15745: grava também o tamanho de fonte efetivo (compartilhado entre os cards).
  if (!opts.outPath && !kicker) {
    const fontSize = opts.fontSizeOverride ?? overlayFittingFontSize(title, dims.w - PAD * 2, opts.wrap);
    writeCardTitleHash(editionDir, destaque, title, fontSize);
  }
  if (opts.carouselCover) {
    // #14893: capa do carrossel = o mesmo card, com o indicador de deslize.
    const coverPath = opts.carouselCover.outPath ?? resolve(editionDir, carouselSwipeCoverFilename(destaque, ratio));
    if (opts.carouselCover.enabled) {
      await sharp(full).composite([{ input: overlay(true), top: 0, left: 0 }]).jpeg({ quality: 88 }).toFile(coverPath);
    } else {
      removeStaleCarouselCover(coverPath);
    }
  }
  return outOverlay;
}

/**
 * #15052 item 3: apaga a cópia com seta de uma rodada anterior sem abortar o
 * card. Com o flag desligado nenhum canal lê essa cópia (só a leem com o flag
 * ligado, e aí `generateCard` a regrava do título atual), então
 * EPERM/EBUSY (arquivo preso pelo sync do Drive) vira aviso, nunca erro: o card
 * de imagem única já foi gravado. Devolve `false` quando não conseguiu apagar.
 */
export function removeStaleCarouselCover(
  coverPath: string,
  rm: (p: string, o: { force: boolean }) => void = rmSync,
  warn: (msg: string) => void = (m) => console.warn(m),
): boolean {
  try {
    rm(coverPath, { force: true });
    return true;
  } catch (e) {
    warn(
      `[social-card-4x5] não consegui apagar a capa antiga do carrossel ${coverPath} ` +
        `(${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); o card segue; com o indicador desligado nenhum canal publica essa cópia, e ligado ela é regravada (#15052).`,
    );
    return false;
  }
}

/**
 * (#14893) Nome da capa do carrossel com o indicador de deslize, ao lado de
 * `04-{destaque}-{ratio}.jpg`. Mesmo padrão da capa do 4º post
 * (`04-um-carousel-cover-4x5.jpg`, #9568). O card sem sufixo segue sendo a
 * imagem única (X, Facebook, LinkedIn página), sem a seta.
 */
export function carouselSwipeCoverFilename(destaque: string, ratio: CardRatio = "4x5"): string {
  return `04-${destaque}-carousel-cover-${ratio}.jpg`;
}
