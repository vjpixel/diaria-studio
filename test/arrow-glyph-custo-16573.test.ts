/**
 * #16573: tag de abertura sem o `>` (e sequência longa de espaços) não pode
 * custar tempo quadrático. Compara o crescimento entre dois tamanhos: a CI é
 * lenta e um teto fixo seria instável.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeArrowsForSite, stripCtaArrows, stripUnambiguousCtaArrows } from "../scripts/lib/shared/arrow-glyph.ts";

/** 8x a entrada: custo linear dá ~8x o tempo, quadrático ~64x. */
function assertLinear(fn: (s: string) => string, unit: string, chars: number): void {
  const time = (size: number): number => {
    const texto = `${unit.repeat(Math.ceil(size / unit.length))}x →`;
    const inicio = performance.now();
    fn(texto);
    return performance.now() - inicio;
  };
  const base = Math.max(time(chars), 20);
  const grande = time(chars * 8);
  assert.ok(grande < 30 * base, `${JSON.stringify(unit)}: ${base.toFixed(0)}ms -> ${grande.toFixed(0)}ms`);
}

describe("setas: custo linear (#16573)", () => {
  for (const unit of ["<a ", "<button ", "<x ", " "]) {
    it(`cresce sem explodir com ${JSON.stringify(unit)} repetido`, () => {
      assertLinear(stripCtaArrows, unit, 10_000);
      assertLinear(stripUnambiguousCtaArrows, unit, 10_000);
      assertLinear(normalizeArrowsForSite, unit, 10_000);
    });
  }

  it('cresce sem explodir com <a rel="prev"/"next" repetido no backstop do site', () => {
    assertLinear(normalizeArrowsForSite, '<a rel="prev" ', 2_500);
    assertLinear(normalizeArrowsForSite, '<a rel="next" ', 2_500);
  });

  it("cresce sem explodir com espaços depois da seta", () => {
    const time = (espacos: number): number => {
      const texto = `1→${" ".repeat(espacos)}x e a →${" ".repeat(espacos)}x`;
      const inicio = performance.now();
      stripCtaArrows(texto);
      normalizeArrowsForSite(texto);
      return performance.now() - inicio;
    };
    // cúbico daria ~512x para 8x a entrada
    const base = Math.max(time(250), 20);
    const grande = time(2_000);
    assert.ok(grande < 30 * base, `${base.toFixed(0)}ms -> ${grande.toFixed(0)}ms`);
  });

  it("tags bem formadas e espaços seguem tratados como antes", () => {
    assert.equal(stripCtaArrows('<p class="x">→ <a href="/u">Ver  →</a></p>'), '<p class="x"><a href="/u">Ver</a></p>');
    assert.equal(stripCtaArrows("Veja o ranking   →   [aqui](u)"), "Veja o ranking: [aqui](u)");
    assert.equal(stripCtaArrows("5,4%   →   [18%](u)"), "5,4%   →   [18%](u)");
    assert.equal(normalizeArrowsForSite("A   →   B"), "A – B");
    assert.equal(normalizeArrowsForSite('<a href="/a" rel="prev">← A</a>'), '<a href="/a" rel="prev">← A</a>');
  });
});
