/**
 * test/rodape-utm-16329.test.ts
 *
 * #16329: os links da Clarice e do YouTube no rodapé da diária eram idênticos
 * aos das caixas, e o ranking das caixas contava o clique do rodapé.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderEncerrar } from "../scripts/lib/newsletter-render-html.ts";
import { SOCIAL_INVITE, withRodapeLinkUtm } from "../scripts/lib/shared/encerramento-snippet.ts";
import { sumClicksForUrl } from "../scripts/box-click-report.ts";
import {
  clariceLinkMissingVia,
  DIARIA_CLARICE_PRECOS_URL,
  DIARIA_YOUTUBE_SUBSCRIBE_URL,
} from "../scripts/lib/canonical-urls.ts";

const CREDITO = `A revisão foi feita pelo MCP da Clarice ([ganhe descontos](${DIARIA_CLARICE_PRECOS_URL})).`;
const hrefs = (html: string): string[] =>
  [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replaceAll("&amp;", "&"));

describe("#16329 UTM próprio no rodapé da diária", () => {
  const out = hrefs(renderEncerrar(`${CREDITO}\n\n${SOCIAL_INVITE}`));
  const clarice = out.find((h) => h.includes("clarice.ai"))!;
  const youtube = out.find((h) => h.includes("youtube.com"))!;

  it("Clarice leva clarice-rodape e mantém via=diaria", () => {
    assert.equal(clarice, `${DIARIA_CLARICE_PRECOS_URL}&utm_source=newsletter&utm_medium=email&utm_campaign=clarice-rodape`);
    assert.equal(clariceLinkMissingVia(clarice), false);
  });

  it("YouTube leva youtube-rodape e mantém sub_confirmation=1", () => {
    assert.equal(youtube, `${DIARIA_YOUTUBE_SUBSCRIBE_URL}&utm_source=newsletter&utm_medium=email&utm_campaign=youtube-rodape`);
  });

  it("clique do rodapé não conta para a caixa", () => {
    for (const [caixa, rodape] of [
      [DIARIA_CLARICE_PRECOS_URL, clarice],
      [DIARIA_YOUTUBE_SUBSCRIBE_URL, youtube],
    ]) {
      const clicks = [
        { url: caixa, email: { unique_verified_clicks: 2 } },
        { url: rodape, email: { unique_verified_clicks: 7 } },
      ];
      assert.equal(sumClicksForUrl(caixa, clicks).unique_verified_clicks, 2, caixa);
    }
  });

  it("não toca texto nem link que já tem outro parâmetro", () => {
    const outro = `[x](${DIARIA_CLARICE_PRECOS_URL}&utm_campaign=y) ${DIARIA_CLARICE_PRECOS_URL}`;
    assert.equal(withRodapeLinkUtm(outro), outro);
  });
});
