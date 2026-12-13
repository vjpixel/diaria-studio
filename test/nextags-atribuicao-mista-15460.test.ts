/**
 * test/nextags-atribuicao-mista-15460.test.ts (#15460)
 *
 * Decisão do editor (13/12/2026): os comentários `AULA`/`QUIZ` que disparam a
 * DM da NexTags vêm de post orgânico E de anúncio. A atribuição é mista, e a
 * convenção é contar `utm_medium=nextags` com `utm_source` da Meta como
 * ANÚNCIO no painel. Antes o `utm-registry.ts` descrevia o chatbot só como
 * orgânico, e o painel o contava como pago sem que nada registrasse o porquê.
 *
 * Trava as duas metades: a descrição (o registry declara a origem mista e a
 * convenção) e o comportamento (painel e coleta da aula seguem a convenção).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  NEXTAGS_ATRIBUICAO,
  NEXTAGS_KEYWORD_MEDIUM,
  NEXTAGS_ORIGEM_MISTA_NOTA,
  findUtmEmitter,
} from "../scripts/lib/shared/utm-registry.ts";
import { MEDIUMS_ORGANICOS, origemDaInscricao } from "../scripts/lib/anuncios-coleta.ts";
import { ehMediumPago } from "../scripts/lib/aula-delegue.ts";

describe("#15460: NexTags tem atribuição mista, contada como anúncio", () => {
  it("o registry declara a origem mista e a convenção de contar como anúncio", () => {
    assert.deepEqual(NEXTAGS_ATRIBUICAO, { origem: "mista", contaComo: "anuncio" });
  });

  it("o docblock da DM por palavra-chave documenta a ambiguidade", () => {
    const src = readFileSync(new URL("../scripts/lib/shared/utm-registry.ts", import.meta.url), "utf8");
    const bloco = src.slice(src.indexOf("#15001: palavra-chave"), src.indexOf("export const NEXTAGS_KEYWORD_MEDIUM"));
    assert.match(bloco, /MISTA/);
    assert.match(bloco, /post orgânico/);
    assert.match(bloco, /anúncio/);
  });

  it("os emissores da NexTags disparados por comentário no Instagram descrevem a origem mista", () => {
    for (const id of ["instagram-nextags-captacao-14918", "instagram-nextags-aula-15001", "instagram-nextags-quiz-15001"]) {
      const e = findUtmEmitter(id);
      assert.ok(e, id);
      assert.ok(e.description.includes(NEXTAGS_ORIGEM_MISTA_NOTA), id);
    }
    // DM do TikTok não tem comentário nem anúncio Meta: a nota não se aplica.
    const tiktok = findUtmEmitter("tiktok-nextags-aula-15001");
    assert.ok(tiktok);
    assert.equal(tiktok.description.includes(NEXTAGS_ORIGEM_MISTA_NOTA), false);
  });

  it("`nextags` fica fora de MEDIUMS_ORGANICOS", () => {
    assert.equal(MEDIUMS_ORGANICOS.has(NEXTAGS_KEYWORD_MEDIUM), false);
  });

  it("inscrição com utm_source da Meta e medium nextags conta como anúncio no painel", () => {
    for (const source of ["instagram", "Instagram", "facebook", "ig", "meta"]) {
      assert.equal(
        origemDaInscricao({ referrer_utm_parameters: { source, medium: NEXTAGS_KEYWORD_MEDIUM } }),
        NEXTAGS_ATRIBUICAO.contaComo,
        `source=${source}`,
      );
    }
  });

  it("DM do TikTok (utm_source=tiktok) não é origem Meta e fica orgânica", () => {
    assert.equal(
      origemDaInscricao({ referrer_utm_parameters: { source: "tiktok", medium: NEXTAGS_KEYWORD_MEDIUM } }),
      "organica",
    );
  });

  it("a coleta da aula segue a mesma convenção (ehMediumPago)", () => {
    assert.equal(ehMediumPago(NEXTAGS_KEYWORD_MEDIUM), true);
  });
});
