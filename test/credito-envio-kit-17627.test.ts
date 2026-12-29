/**
 * #17627 — o rodapé passa a dizer "enviei via Kit" na origem. O snippet de
 * `data/` é atualizado depois do merge: os dois textos (antigo e novo) têm de
 * funcionar nos canais Kit e Brevo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  aplicarCreditoBrevo,
  aplicarCreditoKit,
  contemResiduoBeehiiv,
} from "../scripts/lib/shared/sending-platform-credit.ts";
import { buildKitHtml } from "../scripts/publish-newsletter-kit.ts";
import { buildDailyBrevoHtml } from "../scripts/publish-daily-brevo.ts";
import { checkMonthlySendingCredit } from "../scripts/lint-monthly-draft.ts";
import type { NewsletterContent } from "../scripts/lib/newsletter-parse.ts";

const ROOT = resolve(import.meta.dirname, "..");
const frase = (credito: string) => `Nesta edição da **diar.ia.br**, usei Claude Code, dei o toque final e ${credito}.`;
const ANTIGO = frase(
  "enviei via Beehiiv ([ganhe um mês grátis e 20% de desconto por 3 meses](https://www.beehiiv.com?via=Diaria))",
);
const NOVO = frase("enviei via Kit");
const COM_OFERTA = frase("enviei via Kit ([oferta](https://k.example))");
const AFILIADO = { kitAffiliateUrl: "https://k.example", kitOfferText: "oferta" };

function content(encerrar: string): NewsletterContent {
  return {
    title: "T",
    subtitle: "S",
    coverImage: "04-d1-2x1.jpg",
    destaques: [],
    eia: { credit: "c", imageA: "a.jpg", imageB: "b.jpg", edition: "260999" },
    sections: [],
    encerrar,
  } as unknown as NewsletterContent;
}

describe("#17627 canal Kit", () => {
  it("sem affiliate_url: texto antigo e novo saem 'enviei via Kit', sem link", () => {
    for (const md of [ANTIGO, NOVO]) {
      const r = buildKitHtml(content(md), {}, {});
      assert.match(r.html, /enviei via Kit\./);
      assert.equal(r.residuoBeehiiv, false);
    }
    assert.equal(aplicarCreditoKit(NOVO).markdown, NOVO);
  });

  it("com affiliate_url: os dois textos ganham a oferta, sem duplicar", () => {
    for (const md of [ANTIGO, NOVO, COM_OFERTA]) {
      const r = aplicarCreditoKit(md, AFILIADO);
      assert.equal(r.markdown, COM_OFERTA);
      assert.equal(aplicarCreditoKit(r.markdown, AFILIADO).markdown, COM_OFERTA);
    }
  });

  it("não mexe em Kit.com nem em menção sem 'enviei'", () => {
    const md = "Saiba mais no Kit.com e no nosso Kit de estudo.";
    assert.equal(aplicarCreditoKit(md, AFILIADO).markdown, md);
  });
});

describe("#17627 canal Brevo nunca credita Kit nem Beehiiv", () => {
  it("troca texto antigo, novo e com oferta", () => {
    for (const md of [ANTIGO, NOVO, COM_OFERTA]) {
      assert.equal(aplicarCreditoBrevo(md).markdown, frase("enviei via Brevo"));
    }
  });

  it("buildDailyBrevoHtml aplica a troca no rodapé", () => {
    for (const md of [ANTIGO, NOVO]) {
      const { html } = buildDailyBrevoHtml(content(md), {}, "<p>intro</p>");
      assert.match(html, /enviei via Brevo\./);
      assert.doesNotMatch(html, /enviei via Kit/);
      assert.equal(contemResiduoBeehiiv(html.slice(html.indexOf("toque final"))), false);
    }
  });

  it("mensal: lint reprova 'via Kit' no PARA ENCERRAR e aceita Brevo", () => {
    const draft = (c: string) => `**PARA ENCERRAR**\n\n${frase(c)}\n`;
    assert.equal(checkMonthlySendingCredit(draft("enviei via Kit")).ok, false);
    assert.equal(checkMonthlySendingCredit(draft("enviei via Brevo")).ok, true);
  });
});

describe("#17627 origem versionada", () => {
  it("stitch e template dizem 'enviei via Kit', sem link da Beehiiv", () => {
    for (const f of ["scripts/stitch-newsletter.ts", "context/templates/newsletter.md"]) {
      const text = readFileSync(join(ROOT, f), "utf8");
      assert.match(text, /dei o toque final e enviei via Kit\./, f);
      assert.doesNotMatch(text, /beehiiv\.com\?via/, f);
    }
  });
});
