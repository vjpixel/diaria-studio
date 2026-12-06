/**
 * test/email-light-only-14834.test.ts
 *
 * #14834 — a Retrospectiva de novembro (Kit, apoiadores) chegou com card
 * marrom-escuro no Mail do iOS em modo escuro, enquanto a diária do Kit chega
 * sempre branca. Causa: os documentos que passam por `email-dark-mode.ts`
 * (#13525) declaravam `color-scheme: light dark` e emitiam
 * `@media (prefers-color-scheme: dark)` com fundo de card escuro (#211D19).
 *
 * A pedido do editor, todos os e-mails ficam brancos. Regressão: o HTML final
 * de `wrapEmail` (mensal Clarice + Retrospectiva Kit), do fullDocument da
 * diária (Brevo diária), da intro injetada e do rodapé de preferências declara
 * `light only` e não emite nenhuma regra de modo escuro nem classe `dm-*`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  EMAIL_DARK_MODE_ENABLED,
  emailColorScheme,
  emailColorSchemeMetaTags,
  emailDarkModeRules,
  emailLightOnlyRootRule,
  markEmailDarkMode,
} from "../scripts/lib/shared/email-dark-mode.ts";
import { buildMensalStyleBlock } from "../scripts/lib/shared/newsletter-styles.ts";
import { draftToEmail, wrapEmail } from "../scripts/lib/mensal/monthly-render.ts";
import { draftToEmailApoiadoresKit } from "../scripts/lib/mensal/monthly-apoiadores-kit-render.ts";
import { renderHTML } from "../scripts/lib/newsletter-render-html.ts";
import { injectPendingIntro } from "../scripts/lib/brevo-diaria-intro.ts";
import { buildApoioPrefFooterHtml } from "../scripts/lib/shared/apoio-preferencias.ts";
import type { NewsletterContent } from "../scripts/lib/newsletter-parse.ts";

const DIR = resolve(import.meta.dirname, "fixtures/retrospectiva-web-9872");
const DRAFT = readFileSync(resolve(DIR, "draft.md"), "utf8");
const IMGS = { 1: "https://img/d1.jpg", 2: "https://img/d2.jpg", 3: "https://img/d3.jpg" };

const DAILY: NewsletterContent = {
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
    },
  ],
  eia: { credit: "Foto: x.", imageA: "01-eia-A.jpg", imageB: "01-eia-B.jpg", edition: "260999" },
  sections: [],
};

/** O documento declara só claro e não traz nada de modo escuro. */
function assertLightOnly(html: string, label: string): void {
  assert.match(html, /<meta name="color-scheme" content="light only" \/>/, `${label}: meta color-scheme`);
  assert.match(html, /<meta name="supported-color-schemes" content="light only" \/>/, `${label}: meta supported-color-schemes`);
  assert.match(html, /:root \{ color-scheme: light only; \}/, `${label}: :root color-scheme`);
  assert.doesNotMatch(html, /light dark/, `${label}: sobrou declaração light dark`);
  assert.doesNotMatch(html, /prefers-color-scheme/, `${label}: sobrou @media (prefers-color-scheme: dark)`);
  assert.doesNotMatch(html, /#211D19/i, `${label}: sobrou o fundo de card escuro`);
  assert.doesNotMatch(html, /data-og(sc|sb)/, `${label}: sobrou regra do modo escuro do Outlook`);
  assert.doesNotMatch(html, /\bdm-(c|bg|bd)-[0-9a-f]{6}\b/, `${label}: sobrou classe dm-*`);
  assert.doesNotMatch(html, /dm-icon-ink/, `${label}: sobrou a plaqueta dos ícones`);
}

describe("#14834 — e-mails só claros (modo escuro desligado)", () => {
  it("o flag está desligado e os helpers devolvem o estado claro", () => {
    assert.equal(EMAIL_DARK_MODE_ENABLED, false);
    assert.equal(emailColorScheme(), "light only");
    assert.equal(emailDarkModeRules(), "");
    assert.equal(emailLightOnlyRootRule(), ":root { color-scheme: light only; }");
    const html = `<td style="color:#171411;background:#FFFFFF;">x</td>`;
    assert.equal(markEmailDarkMode(html), html);
  });

  it("ligar o flag devolve o comportamento do #13525 (reversível)", () => {
    assert.equal(emailColorScheme(true), "light dark");
    assert.match(emailColorSchemeMetaTags("", true), /content="light dark"/);
    assert.match(emailDarkModeRules(true), /@media \(prefers-color-scheme: dark\)/);
    assert.equal(emailLightOnlyRootRule(true), "");
    assert.match(markEmailDarkMode(`<td style="color:#171411;">x</td>`, true), /class="dm-c-171411"/);
  });

  it("buildMensalStyleBlock com darkCanvasBg null não emite regra de dark mode", () => {
    const style = buildMensalStyleBlock("#FFFFFF", null);
    assert.match(style, /\.mob-stack/);
    assert.doesNotMatch(style, /prefers-color-scheme/);
  });

  it("wrapEmail (mensal Clarice/Brevo)", () => {
    assertLightOnly(wrapEmail("Assunto", ["<p style=\"color:#171411\">corpo</p>"]), "wrapEmail");
  });

  it("mensal Clarice completa (draftToEmail), com fixture real", () => {
    const html = draftToEmail(DRAFT, null, "2609", "https://img/a.jpg", "https://img/b.jpg", "Crédito.", IMGS, "Criada com ChatGPT", "https://img/livros.jpg").html;
    assertLightOnly(html, "draftToEmail");
    assert.match(html, /<table [^>]*width="600"[^>]*background:#FFFFFF/i, "card segue branco");
  });

  it("Retrospectiva dos apoiadores no Kit (o e-mail do relato)", () => {
    const html = draftToEmailApoiadoresKit(DRAFT, null, "2609", "https://img/a.jpg", "https://img/b.jpg", "Crédito.", IMGS, "Criada com ChatGPT", "https://img/livros.jpg").html;
    assertLightOnly(html, "draftToEmailApoiadoresKit");
  });

  it("diária fullDocument (Brevo diária) e a intro injetada", () => {
    const full = renderHTML(DAILY, { fullDocument: true });
    assertLightOnly(full, "fullDocument");
    const withIntro = injectPendingIntro(full, `<table style="background:#FFFFFF;"><tr><td style="color:#171411;">Oi</td></tr></table>`);
    assertLightOnly(withIntro, "injectPendingIntro");
    assert.match(withIntro, /<table style="background:#FFFFFF;"><tr><td style="color:#171411;">Oi<\/td>/);
  });

  it("fragmento da diária no Kit segue sem declaração nenhuma (já era branco)", () => {
    const frag = renderHTML(DAILY);
    assert.doesNotMatch(frag, /color-scheme/);
    assert.doesNotMatch(frag, /\bdm-(c|bg|bd)-/);
  });

  it("rodapé de preferências de apoio sai sem classes dm-*", () => {
    assert.doesNotMatch(buildApoioPrefFooterHtml(), /\bdm-(c|bg|bd)-/);
  });
});
