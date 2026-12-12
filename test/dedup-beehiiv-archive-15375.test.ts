/**
 * test/dedup-beehiiv-archive-15375.test.ts (#15375, follow-up do #15352)
 *
 * Regressão: o rótulo antes do link de item só valia com até 40 caracteres e
 * sem parênteses. No formato de lista de 2025 o rótulo é o título inteiro do
 * item ("UCLA desenvolve ...:<a>"), e "Pesquisa (PDF):" caía pelos
 * parênteses; os 4 links saíam do dedup do arquivo. Fixtures sintéticas
 * recortadas dos posts reais (edição 250902 e o item do publications.iadb.org).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readBeehiivPostUrls } from "../scripts/lib/beehiiv-archive-urls.ts";
import { canonicalize } from "../scripts/lib/url-utils.ts";

const UTM = "?utm_source=diar.ia.br&amp;utm_medium=newsletter";
const LI = `<li class="listItem ultext"><p style="mso-line-height-alt:150.0%;padding:0px;text-align:left;">`;

function post(web: string) {
  return { slug: "x", status: "confirmed", publish_date: 1756800000, content: { free: { web, email: "" } } };
}

const CASES = [
  {
    url: "https://samueli.ucla.edu/ai-co-pilot-boosts-noninvasive-brain-computer-interface-by-interpreting-user-intent/",
    label: " UCLA desenvolve interface cérebro-computador não invasiva com IA para pacientes paralisados:",
  },
  {
    url: "https://www.cnbc.com/2025/09/01/sco-summit-xi-ai-cooperation-reject-cold-war-mentality-putin-modi-china-india-russia.html",
    label: " Xi Jinping pede cooperação global em IA e rejeita &quot;mentalidade de Guerra Fria&quot;:",
  },
  {
    url: "https://ainews.net.br/sao-paulo-recebe-o-ai-summit-brasil-2025-maior-evento-de-inteligencia-artificial-da-america-latina/",
    label: " AI Summit Brasil 2025 acontecerá nos dias 3 e 4 de setembro, em São Paulo:",
  },
  {
    url: "https://publications.iadb.org/publications/english/document/The-Effects-of-AI-on-the-Working-Lives-of-Women.pdf",
    label: " Pesquisa (PDF): ",
  },
];

describe("#15375 — rótulo longo e rótulo com parênteses", () => {
  for (const c of CASES) {
    it(`entra: ${c.label.trim().slice(0, 40)}`, () => {
      const html = `<ul>${LI}${c.label}<a class="link" href="${c.url}${UTM}">${c.url}</a></p></li></ul>`;
      assert.deepEqual(readBeehiivPostUrls(post(html)), [canonicalize(c.url)]);
    });
  }

  it("'Pesquisa (PDF):' vale também fora de lista (rótulo curto)", () => {
    const html = `<p>Pesquisa (PDF): <a href="https://c.example/pdf">t</a></p>`;
    assert.deepEqual(readBeehiivPostUrls(post(html)), [canonicalize("https://c.example/pdf")]);
  });

  it("citações seguem de fora: frase com dois-pontos em parágrafo, frase com ponto em item, parêntese solto", () => {
    const html = [
      // mesmo texto longo de um item, mas num parágrafo corrido: citação (#15352)
      `<p>No fim do mês, a empresa esteve em três frentes: <a href="https://d.example/frentes">levou um agente</a></p>`,
      `<p>AI Summit Brasil 2025 acontecerá nos dias 3 e 4 de setembro, em São Paulo: <a href="https://d.example/p">x</a></p>`,
      // dentro de lista, mas é frase corrida (ponto final no meio)
      `<ul><li><p>A empresa lançou o modelo. Segundo o anúncio, o acesso é pago: <a href="https://d.example/frase">x</a></p></li></ul>`,
      // parêntese aberto antes do link (afiliado)
      `<ul><li><p>Wispr Flow para ganhar velocidade (veja: <a href="https://d.example/afiliado">ganhe um mês</a>)</p></li></ul>`,
      // lista já fechada: o parágrafo seguinte não herda o <li>
      `<ul><li><p>item</p></li></ul><p>Um título qualquer sem ponto, com vírgula e longo o bastante:<a href="https://d.example/fora">x</a></p>`,
      // crédito de foto em item de lista
      `<ul><li><p>Interior do Grande Teatro de Shandong, na China — <a href="https://d.example/credito">Ermell</a></p></li></ul>`,
    ].join("\n");
    assert.deepEqual(readBeehiivPostUrls(post(html)), []);
  });
});
