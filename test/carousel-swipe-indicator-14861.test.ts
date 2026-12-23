/**
 * carousel-swipe-indicator-14861.test.ts (#14861)
 *
 * Indicador de deslize nos slides de carrossel (todos menos o último, o CTA):
 *   - é FORMA desenhada (`<path>`), nunca glifo de seta (regra #9721/#9723);
 *   - fica na linha do rodapé, abaixo da área do corpo — não empurra o texto
 *     nem muda o limite do invariante `carousel-text-overflow` (#6078/#6439);
 *   - nunca vai no slide de CTA;
 *   - desligado, nenhum carimbo/cache muda (arte já gerada segue válida).
 *
 * Nada aqui rasteriza nem publica: só o SVG puro e geradores falsos.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  SWIPE_INDICATOR_HEIGHT,
  SWIPE_INDICATOR_TEXT_GAP,
  SWIPE_INDICATOR_WIDTH,
  isCarouselSwipeIndicatorEnabled,
  resolveSwipeIndicatorEnabled,
  rightTextAnchorX,
  swipeIndicatorEnabledFromConfig,
  swipeIndicatorSvg,
} from "../scripts/lib/carousel-swipe-indicator.ts";
import { buildFlatCardSvg, FLAT_CARD_TITLE_BOTTOM, measureFlatCardBody } from "../scripts/lib/weekly-flat-card.ts";
import {
  buildCarouselSlideTexts,
  CAROUSEL_SLIDE_SLOTS,
  DAILY_CAROUSEL_LAYOUT,
  hashCarouselSlideTexts,
} from "../scripts/lib/daily-carousel-card.ts";
import { buildUseMelhorSlides, hashUseMelhorSlides } from "../scripts/lib/use-melhor-carousel.ts";
import { buildOverlaySvg } from "../scripts/lib/social-card-4x5.ts";
import { resolveOrGenerateNewsCardUrl, type NewsCardGenerator } from "../scripts/lib/weekly-carousel-news-card.ts";
import { buildFlatCardTexts } from "../scripts/publish-weekly-social.ts";

/** Glifos de seta proibidos (#9721/#9723), escritos por código pra este arquivo não cair no scan. */
const ARROW_GLYPHS = ["→", "←", "›", "»", "➜", "➡"];

const W = 1080;
const PAD = 72;
const FOOTER_Y = 1350 - 62;

const CARDS_TEXT = [
  "A OpenAI lançou um modelo novo que resolve tarefas longas sem supervisão. A empresa diz que ele erra menos.",
  "Na prática, o modelo planeja os passos antes de executar. Isso reduz o retrabalho em código e planilhas.",
  "O teste independente ainda não saiu. Até lá, vale usar com revisão humana nas tarefas que importam.",
].join("\n\n");

/** Coordenadas (x, y) de todos os pontos dos `<path d="M x y L x y ...">` do indicador. */
function indicatorPoints(svg: string): { x: number; y: number }[] {
  const g = /<g data-swipe-indicator="1"[^>]*>(.*?)<\/g>/s.exec(svg);
  assert.ok(g, "indicador ausente do SVG");
  const pts: { x: number; y: number }[] = [];
  for (const d of g[1].matchAll(/d="([^"]+)"/g)) {
    for (const m of d[1].matchAll(/[ML] (-?[\d.]+) (-?[\d.]+)/g)) pts.push({ x: Number(m[1]), y: Number(m[2]) });
  }
  return pts;
}

describe("swipeIndicatorSvg (#14861): forma desenhada, nunca glifo", () => {
  const svg = swipeIndicatorSvg({ right: 1008, baselineY: FOOTER_Y, color: "#171411" });

  it("é só <path> com traço — nenhum <text> e nenhum glifo de seta", () => {
    assert.match(svg, /<path d="M /);
    assert.doesNotMatch(svg, /<text/);
    for (const glyph of ARROW_GLYPHS) assert.ok(!svg.includes(glyph), `glifo ${JSON.stringify(glyph)} no indicador`);
  });

  it("cabe na caixa declarada: largura SWIPE_INDICATOR_WIDTH à esquerda de `right`, altura acima da linha de base", () => {
    const pts = indicatorPoints(svg);
    assert.equal(pts.length, 6); // 2 chevrons × 3 pontos
    for (const p of pts) {
      assert.ok(p.x <= 1008 && p.x >= 1008 - SWIPE_INDICATOR_WIDTH, `x=${p.x} fora da caixa`);
      assert.ok(p.y <= FOOTER_Y && p.y >= FOOTER_Y - SWIPE_INDICATOR_HEIGHT, `y=${p.y} fora da caixa`);
    }
  });

  it("rightTextAnchorX recua o texto vizinho só com o indicador", () => {
    assert.equal(rightTextAnchorX(1008, false), 1008);
    assert.equal(rightTextAnchorX(1008, true), 1008 - SWIPE_INDICATOR_WIDTH - SWIPE_INDICATOR_TEXT_GAP);
  });
});

describe("buildFlatCardSvg com swipeIndicator (#14861): rodapé, sem tocar o corpo", () => {
  const base = buildCarouselSlideTexts(CARDS_TEXT, null, false).p1;
  const withSwipe = buildCarouselSlideTexts(CARDS_TEXT, null, true).p1;

  it("o indicador fica inteiro ABAIXO da área do corpo (TITLE_BOTTOM) e dentro do card", () => {
    const pts = indicatorPoints(buildFlatCardSvg(withSwipe, DAILY_CAROUSEL_LAYOUT));
    for (const p of pts) {
      assert.ok(p.y > FLAT_CARD_TITLE_BOTTOM, `y=${p.y} invade a área do corpo (até ${FLAT_CARD_TITLE_BOTTOM})`);
      assert.ok(p.x <= W - PAD, `x=${p.x} passa da margem direita`);
    }
  });

  it("as linhas do corpo saem idênticas com e sem o indicador (o texto não é empurrado)", () => {
    const bodyLines = (svg: string) => [...svg.matchAll(/<text x="72" y="([\d.]+)"[^>]*font-weight="400"[^>]*>(.*?)<\/text>/g)].map((m) => m.slice(1));
    const a = bodyLines(buildFlatCardSvg(base, DAILY_CAROUSEL_LAYOUT));
    const b = bodyLines(buildFlatCardSvg(withSwipe, DAILY_CAROUSEL_LAYOUT));
    assert.ok(a.length > 0);
    assert.deepEqual(b, a);
    // E a medição que o invariante carousel-text-overflow usa não depende do indicador.
    assert.deepEqual(measureFlatCardBody(withSwipe.title, DAILY_CAROUSEL_LAYOUT), measureFlatCardBody(base.title, DAILY_CAROUSEL_LAYOUT));
  });

  it("o micro-CTA recua para a esquerda do indicador; sem o indicador, fica na margem de sempre", () => {
    assert.match(buildFlatCardSvg(base, DAILY_CAROUSEL_LAYOUT), new RegExp(`<text x="${W - PAD}" y="${FOOTER_Y}" text-anchor="end"`));
    assert.match(
      buildFlatCardSvg(withSwipe, DAILY_CAROUSEL_LAYOUT),
      new RegExp(`<text x="${rightTextAnchorX(W - PAD, true)}" y="${FOOTER_Y}" text-anchor="end"`),
    );
  });

  it("sem o flag o SVG não tem indicador (card igual ao de antes do #14861)", () => {
    assert.doesNotMatch(buildFlatCardSvg(base, DAILY_CAROUSEL_LAYOUT), /data-swipe-indicator/);
  });
});

describe("carrossel diário (#14861): parágrafos sim, CTA nunca", () => {
  it("ligado: p1..p3 com indicador, cta sem", () => {
    const t = buildCarouselSlideTexts(CARDS_TEXT, null, true);
    assert.equal(t.p1.swipeIndicator, true);
    assert.equal(t.p2.swipeIndicator, true);
    assert.equal(t.p3.swipeIndicator, true);
    assert.equal(t.cta.swipeIndicator, undefined);
    assert.doesNotMatch(buildFlatCardSvg(t.cta, DAILY_CAROUSEL_LAYOUT), /data-swipe-indicator/);
  });

  it("desligado: nenhum slide ganha o campo (carimbo e arte de antes valem)", () => {
    const t = buildCarouselSlideTexts(CARDS_TEXT, null, false);
    for (const slot of CAROUSEL_SLIDE_SLOTS) assert.ok(!("swipeIndicator" in t[slot]), `${slot} ganhou swipeIndicator`);
  });

  it("o carimbo muda ao ligar (a arte é regerada) e é estável com o flag desligado", () => {
    const off = hashCarouselSlideTexts(CARDS_TEXT, null, false);
    assert.equal(hashCarouselSlideTexts(CARDS_TEXT, null, false), off);
    assert.notEqual(hashCarouselSlideTexts(CARDS_TEXT, null, true), off);
  });
});

describe("Use Melhor (#14861): capa e parágrafos sim, CTA nunca", () => {
  const UM = "Primeiro passo: peça ao modelo um plano antes do código. Isso evita retrabalho.\n\nSegundo passo: revise o plano e só depois mande executar. Fica mais barato.";

  it("ligado: todos menos o último slide", () => {
    const slides = buildUseMelhorSlides(UM, "Como usar o modo de planejamento", null, true);
    assert.ok(slides.length >= 3);
    const last = slides[slides.length - 1];
    assert.equal(last.slot, "cta");
    assert.equal(last.text.swipeIndicator, undefined);
    for (const s of slides.slice(0, -1)) assert.equal(s.text.swipeIndicator, true, `${s.slot} sem indicador`);
  });

  it("desligado: sem campo; o carimbo muda só ao ligar", () => {
    const off = buildUseMelhorSlides(UM, "Título", null, false);
    for (const s of off) assert.ok(!("swipeIndicator" in s.text));
    const on = buildUseMelhorSlides(UM, "Título", null, true);
    assert.notEqual(hashUseMelhorSlides(on), hashUseMelhorSlides(off));
  });
});

describe("overlay (cards de notícia do semanal, #14861)", () => {
  it("ligado: indicador branco no canto inferior direito, data recuada; desligado: card de antes", () => {
    const off = buildOverlaySvg("Título curto do destaque", "10 AGO 2026");
    const on = buildOverlaySvg("Título curto do destaque", "10 AGO 2026", undefined, undefined, "", undefined, true);
    assert.doesNotMatch(off, /data-swipe-indicator/);
    assert.match(on, /data-swipe-indicator="1"[^>]*stroke="#FFFFFF"/);
    assert.match(off, new RegExp(`<text x="${W - PAD}" y="${FOOTER_Y}" text-anchor="end"`));
    assert.match(on, new RegExp(`<text x="${rightTextAnchorX(W - PAD, true)}" y="${FOOTER_Y}" text-anchor="end"`));
    for (const glyph of ARROW_GLYPHS) assert.ok(!on.includes(glyph));
  });

  it("resolveOrGenerateNewsCardUrl repassa o flag ao gerador e separa o cache", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "diaria-swipe-14861-"));
    try {
      const seen: (boolean | undefined)[] = [];
      const generator: NewsCardGenerator = async (input) => {
        seen.push(input.swipeIndicator);
        return { url: `https://cdn.example.com/${input.kvKey}` };
      };
      const input = { editionDate: "260810", editionDir: "/fake", destaque: "d1", title: "T", category: "NOTÍCIAS", fontSize: 62 };
      await resolveOrGenerateNewsCardUrl(dataRoot, "260815-highlights", input, generator);
      await resolveOrGenerateNewsCardUrl(dataRoot, "260815-highlights", { ...input, swipeIndicator: true }, generator);
      assert.deepEqual(seen, [undefined, true]); // 2 misses: o card com indicador não reusa o sem
      const cache = JSON.parse(readFileSync(join(dataRoot, "weekly", "260815-highlights", "_internal", "06-news-cards.json"), "utf8"));
      assert.deepEqual(Object.keys(cache).sort().map((k) => k.replace(/-[0-9a-f]{8}-/, "-")), ["260810-d1-62", "260810-d1-62-swipe"]);
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});

describe("semanal: capa (#14861)", () => {
  it("ligado: capa com indicador, CTA sem; desligado: capa sem o campo (flatCardStamp estável)", () => {
    const on = buildFlatCardTexts("highlights", ["260810", "260814"], true);
    assert.equal(on.cover.swipeIndicator, true);
    assert.equal(on.cta.swipeIndicator, undefined);
    const off = buildFlatCardTexts("highlights", ["260810", "260814"], false);
    assert.ok(!("swipeIndicator" in off.cover));
  });
});

describe("flag de platform.config.json (#14861)", () => {
  it("só `true` literal liga; ausente ou outro valor = desligado", () => {
    assert.equal(swipeIndicatorEnabledFromConfig({ publishing: { social: { carousel_swipe_indicator: { enabled: true } } } }), true);
    assert.equal(swipeIndicatorEnabledFromConfig({ publishing: { social: { carousel_swipe_indicator: { enabled: "true" } } } }), false);
    assert.equal(swipeIndicatorEnabledFromConfig({ publishing: { social: {} } }), false);
    assert.equal(swipeIndicatorEnabledFromConfig(null), false);
  });

  it("dentro do node:test o flag é sempre desligado, sem ler o config (testes alheios não mudam quando o editor ligar)", () => {
    let reads = 0;
    const onCfg = () => {
      reads++;
      return { publishing: { social: { carousel_swipe_indicator: { enabled: true } } } };
    };
    assert.equal(resolveSwipeIndicatorEnabled({ NODE_TEST_CONTEXT: "child-v8" }, onCfg), false);
    assert.equal(reads, 0);
    assert.equal(resolveSwipeIndicatorEnabled({}, onCfg), true);
    assert.equal(reads, 1);
    // este próprio arquivo roda sob o runner: o default dos builders é desligado mesmo se o config ligar
    assert.ok(process.env.NODE_TEST_CONTEXT, "teste roda sob node --test");
    assert.equal(isCarouselSwipeIndicatorEnabled(), false);
  });

  it("a chave existe no platform.config.json versionado, com valor booleano", () => {
    const cfg = JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "platform.config.json"), "utf8"));
    assert.equal(typeof cfg.publishing.social.carousel_swipe_indicator.enabled, "boolean");
  });
});
