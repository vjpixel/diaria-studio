/**
 * test/plano-gratuito-selo-manual-bolso-planos-15501.test.ts (#15501)
 *
 * Manual de Bolso com a lista de planos no lugar de "Plano gratuito: não",
 * como o Claude em Dia e o Atualiza AI desde o #15399:
 *   - a linha `Planos: Pro e Max` (`Plano: Enterprise`) é lida como selo "não"
 *     com os planos, e passa pelas mesmas travas (fonte oficial, trecho
 *     literal, cada plano nomeado no trecho);
 *   - a linha antiga `Plano gratuito: não` é recusada no guia;
 *   - rótulo e ordem saem na forma canônica;
 *   - o gate da publicação compara a LISTA entre o `.md` e o HTML.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  guideSeloProblems,
  guideSeloTextos,
  htmlSeloTextos,
  isSeloForaDeLinhaPropria,
  parseGuideSelos,
  planoGratuitoSourceText,
  type GuideSourceText,
} from "../scripts/lib/plano-gratuito-selo.ts";
import { isPlanoGratuitoSourceUrl } from "../scripts/lib/plano-gratuito-fontes.ts";
import { checkManualDeBolsoSelos } from "../scripts/publish-manual-de-bolso.ts";
import type { FetchSourceHtml } from "../scripts/lib/plano-gratuito-guia.ts";

const PRICING = "https://claude.com/pricing";
const PAID_TRECHO = "Projects are available on Pro and Max plans";
const ENT_TRECHO = "Audit logs are available on the Enterprise plan";
const PAGE_HTML = `<p>${PAID_TRECHO}.</p><p>${ENT_TRECHO}.</p>`;
const okFetch: FetchSourceHtml = async () => ({ html: PAGE_HTML });
const pages = new Map<string, GuideSourceText>([[PRICING, { texto: planoGratuitoSourceText(PAGE_HTML) }]]);
const lint = (md: string) => guideSeloProblems(md, isPlanoGratuitoSourceUrl, { sourceTextsByUrl: pages });
const htmlFrom = (md: string) => `<html><body>${md.split("\n").map((l) => `<p>${l}</p>`).join("")}</body></html>`;

describe("Manual de Bolso: lista de planos no selo (#15501)", () => {
  it("lê `Planos: Pro e Max` e `Plano: Enterprise` como selo 'não' com os planos", () => {
    const md = `Planos: Pro e Max\nFonte: ${PRICING} "${PAID_TRECHO}"\n\n- **Plano:** Enterprise\nFonte: ${PRICING} "${ENT_TRECHO}"`;
    const s = parseGuideSelos(md);
    assert.deepEqual(
      s.map((x) => [x.valor, x.planos, x.trecho]),
      [
        ["nao", ["Pro", "Max"], PAID_TRECHO],
        ["nao", ["Enterprise"], ENT_TRECHO],
      ],
    );
    assert.deepEqual(guideSeloTextos(md), ["Planos: Pro e Max", "Plano: Enterprise"]);
    assert.deepEqual(lint(md), []);
  });

  it("a linha antiga `Plano gratuito: não` é recusada no guia, com o formato novo na mensagem", () => {
    const p = lint(`Plano gratuito: não\nFonte: ${PRICING} "${PAID_TRECHO}"`);
    assert.match(p.join("\n"), /não é mais o formato do guia.*Planos: Pro e Max/);
  });

  it("plano que o trecho não nomeia é recusado", () => {
    const p = lint(`Planos: Pro, Max e Team\nFonte: ${PRICING} "${PAID_TRECHO}"`);
    assert.match(p.join("\n"), /plano "Team" não está escrito no trecho/);
  });

  it("rótulo e ordem fora da forma canônica são recusados", () => {
    assert.match(lint(`Planos: Max e Pro\nFonte: ${PRICING} "${PAID_TRECHO}"`).join("\n"), /escreva o selo como "Planos: Pro e Max"/);
    assert.match(lint(`Planos: Enterprise\nFonte: ${PRICING} "${ENT_TRECHO}"`).join("\n"), /escreva o selo como "Plano: Enterprise"/);
  });

  it("lista sem fonte é recusada como qualquer selo", () => {
    assert.match(lint("Planos: Pro e Max\n\nTexto.").join("\n"), /sem fonte/);
  });

  it("texto corrido não vira selo; lista no meio de frase é recusada", () => {
    assert.deepEqual(parseGuideSelos("Plano: assinar o Pro e usar Projects."), []);
    assert.deepEqual(parseGuideSelos("Planos: Projects e Artifacts"), []);
    assert.equal(isSeloForaDeLinhaPropria("Este recurso vale. Planos: Pro e Max"), true);
    assert.equal(isSeloForaDeLinhaPropria("Planos: Pro e Max"), false);
  });

  it("gate: HTML com outra lista de planos que o .md é recusado; a mesma lista passa", async () => {
    const md = `# Guia\n\nPlanos: Pro e Max\nFonte: ${PRICING} "${PAID_TRECHO}"\n`;
    assert.deepEqual(htmlSeloTextos(htmlFrom(md)), ["Planos: Pro e Max"]);
    assert.deepEqual((await checkManualDeBolsoSelos(md, htmlFrom(md), okFetch)).problems, []);
    const outra = await checkManualDeBolsoSelos(md, htmlFrom(md.replace("Planos: Pro e Max", "Planos: Pro, Max e Team")), okFetch);
    assert.match(outra.problems.join("\n"), /HTML \(Planos: Pro, Max e Team\) não batem com os do \.md \(Planos: Pro e Max\)/);
  });
});
