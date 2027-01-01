/**
 * test/annual-relink-utm-18172.test.ts (#18172)
 *
 * Link `diar.ia.br/p/` já pronto no draft ficava com o UTM da chamada de apoio.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { relinkAnnualEditionHtml } from "../scripts/lib/anual/annual-relink.ts";

const relink = (href: string) =>
  relinkAnnualEditionHtml(`<a href="${href}">x</a>`, [], [], "anual-2026-janeiro", "retrospectiva-anual-edicoes", {
    medium: "web",
  });

const CANAL = "utm_source=retrospectiva-anual-edicoes&amp;utm_medium=web&amp;utm_campaign=anual-2026-janeiro";

describe("relink da anual — UTM de link de edição já pronto (#18172)", () => {
  it("sem UTM: recebe os três", () => {
    const r = relink("https://diar.ia.br/p/edicao-x");
    assert.equal(r.html, `<a href="https://diar.ia.br/p/edicao-x?${CANAL}">x</a>`);
    assert.equal(r.retagged, 1);
  });

  it("UTM antigo: troca os três, mantém os demais parâmetros e a âncora", () => {
    const r = relink(
      "https://diar.ia.br/p/edicao-x?utm_source=retrospectiva-anual&amp;utm_medium=web&amp;utm_campaign=retrospectiva-anual-2026&amp;utm_term=a%20b&amp;x=1#meio",
    );
    assert.equal(r.html, `<a href="https://diar.ia.br/p/edicao-x?${CANAL}&amp;utm_term=a%20b&amp;x=1#meio">x</a>`);
  });

  it("chamada de apoio e demais links do domínio não são tocados", () => {
    for (const href of [
      "https://apoia.se/diaria?utm_source=retrospectiva-anual",
      "https://diar.ia.br/apoie?utm_source=retrospectiva-anual",
      "https://retrospectiva.diar.ia.br/2026",
    ]) {
      const r = relink(href);
      assert.equal(r.html, `<a href="${href}">x</a>`);
      assert.equal(r.retagged, 0);
    }
  });
});
