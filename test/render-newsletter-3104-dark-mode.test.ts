/**
 * test/render-newsletter-3104-dark-mode.test.ts
 *
 * #3104 — paridade de dark mode com o mensal (#2645) no caminho
 * `fullDocument` (Worker-hosted, usado no preview/test-email) da diária.
 *
 * Antes deste fix, só a MENSAL emitia `<meta name="color-scheme">` +
 * `@media (prefers-color-scheme: dark)` (via buildMensalStyleBlock, #2645).
 * A diária não tinha nenhum dos dois no seu `fullDocument`.
 *
 * Fix: `renderHTML(content, { fullDocument: true })` agora emite:
 *   - `<meta name="color-scheme" content="light">` no <head>
 *   - um `<style>` adicional (buildDarkCanvasStyleBlock) com a regra
 *     `@media (prefers-color-scheme: dark) { body, .ds-canvas { background:... } }`
 *   - a classe `.ds-canvas` no wrapper mais externo do fullDocument
 *
 * Escopo deliberado (#3104): o fragmento colado no Beehiiv (`fullDocument`
 * omitido/false) NÃO recebe nenhuma dessas 3 mudanças — o Beehiiv às vezes
 * remove o `<style>` do htmlSnippet (#260629), então qualquer media query lá
 * já é best-effort de qualquer jeito; e mexer no bloco <style> compartilhado
 * (DS_STYLE_BLOCK, usado por AMBOS os caminhos) arriscaria regressão no
 * fragmento por um ganho que não se sustenta lá. Por isso a asserção negativa
 * abaixo é tão importante quanto a positiva.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderHTML } from "../scripts/lib/newsletter-render-html.ts";
import type { NewsletterContent } from "../scripts/lib/newsletter-parse.ts";
import { EMAIL_DARK_MODE_ENABLED } from "../scripts/lib/shared/email-dark-mode.ts";

const SKIP_OFF = EMAIL_DARK_MODE_ENABLED ? false : "modo escuro desligado (#14834)";

const FIXTURE: NewsletterContent = {
  title: "Edição teste",
  subtitle: "Teste",
  coverImage: "04-d1-2x1.jpg",
  destaques: [
    {
      n: 1,
      category: "RISCO",
      title: "Modelos se replicam sozinhos",
      body: "Parágrafo 1.\nParágrafo 2.",
      why: "Por que importa.",
      url: "https://example.com/d1",
      emoji: "⚠️",
      imageFile: "04-d1-2x1.jpg",
    },
  ],
  eia: { credit: "Foto: x.", imageA: "01-eia-A.jpg", imageB: "01-eia-B.jpg", edition: "260999" },
  sections: [],
};

describe("#3104 — dark mode: fullDocument ganha paridade com o mensal (#2645)", () => {
  // #14834: o modo escuro dos e-mails foi desligado a pedido do editor — o
  // fullDocument declara `light only` e não emite mais a regra de dark-canvas.
  // Estes dois testes valem só com `EMAIL_DARK_MODE_ENABLED` ligado; o estado
  // desligado é travado por test/email-light-only-14834.test.ts.
  it("fullDocument: true emite meta color-scheme + supported-color-schemes com 'light dark' (não só 'light')", { skip: SKIP_OFF }, () => {
    // #3104 self-review: "light" sozinho faz o Apple Mail tratar o e-mail como
    // "só suporta claro" e IGNORAR a regra @media (prefers-color-scheme: dark)
    // autoral abaixo — teria zerado a paridade que esta issue pede. "light dark"
    // (igual ao mensal, #2645) é o que garante que a regra realmente é honrada.
    const full = renderHTML(FIXTURE, { fullDocument: true });
    assert.match(full, /<meta name="color-scheme" content="light dark" \/>/);
    assert.match(full, /<meta name="supported-color-schemes" content="light dark" \/>/);
    assert.doesNotMatch(full, /content="light" \/>/, "não deve regredir pro valor single-scheme");
  });

  it("fullDocument: true emite a regra de dark-canvas (@media prefers-color-scheme: dark)", { skip: SKIP_OFF }, () => {
    const full = renderHTML(FIXTURE, { fullDocument: true });
    assert.match(full, /@media \(prefers-color-scheme: dark\)/);
    assert.match(full, /body, \.ds-canvas \{ background:#171411 !important; \}/);
  });

  it("fullDocument: true aplica a classe .ds-canvas no wrapper mais externo", () => {
    const full = renderHTML(FIXTURE, { fullDocument: true });
    assert.match(full, /<table role="presentation" class="ds-canvas"/);
  });

  it("fragmento (fullDocument omitido/false) NÃO recebe meta color-scheme nem dark-canvas", () => {
    const frag = renderHTML(FIXTURE); // fullDocument: false (default)
    assert.doesNotMatch(frag, /color-scheme/);
    assert.doesNotMatch(frag, /prefers-color-scheme/);
    assert.doesNotMatch(frag, /ds-canvas/);
  });

  it("fragmento continua byte-idêntico em estrutura — DS_STYLE_BLOCK inalterado", () => {
    // Guard indireto: o fragmento não deve ganhar NENHUM <style> extra além do
    // bloco DS_STYLE_BLOCK único já existente (buildDiariaStyleBlock).
    const frag = renderHTML(FIXTURE);
    const styleTagCount = (frag.match(/<style>/g) || []).length;
    assert.equal(styleTagCount, 1, "fragmento deve ter exatamente 1 <style> (DS_STYLE_BLOCK)");
  });

  it("fullDocument tem 2 <style> — DS_STYLE_BLOCK + dark-canvas standalone", () => {
    const full = renderHTML(FIXTURE, { fullDocument: true });
    const styleTagCount = (full.match(/<style>/g) || []).length;
    assert.equal(styleTagCount, 2, "fullDocument deve ter DS_STYLE_BLOCK + o <style> de color-scheme (dark-canvas, ou light only desde o #14834)");
  });
});
