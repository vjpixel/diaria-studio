/**
 * #17907: o PARA ENCERRAR cita a ferramenta que conduziu a edição e não afirma
 * um gerador de imagem que pode não ter sido o usado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildParaEncerrar } from "../scripts/stitch-newsletter.ts";
import { EDITION_BACKEND_ENV } from "../scripts/lib/shared/edition-tool-name.ts";
import { BACKEND_ENV } from "../scripts/lib/agy-stage-exec.ts";
import { renderHTML } from "../scripts/lib/newsletter-render-html.ts";
import type { NewsletterContent } from "../scripts/lib/newsletter-parse.ts";

const texto = (tool: string, image: string) =>
  `Nesta edição da **diar.ia.br**, usei ${tool} para automatizar parte da pesquisa e criar resumos, ${image} para criar imagens.`;

// Texto atual do snippet de produção e a forma com placeholders.
const SNIPPETS = {
  "texto atual": texto("Claude Code", "Gemini"),
  placeholders: texto("{{EDITION_TOOL}}", "{{IMAGE_TOOL}}"),
};

describe("#17907 — crédito das ferramentas no encerramento", () => {
  it("lê a mesma variável que o runner das etapas grava", () => {
    assert.equal(EDITION_BACKEND_ENV, BACKEND_ENV);
  });

  for (const [nome, slotA] of Object.entries(SNIPPETS)) {
    const build = (env: NodeJS.ProcessEnv) => buildParaEncerrar({ slotA }, null, undefined, env);

    it(`${nome}: edição no agy cita Antigravity`, () => {
      const out = build({ DIARIA_EDITION_BACKEND: "agy" });
      assert.ok(out.includes(texto("Antigravity", "IA")), out);
      assert.doesNotMatch(out, /Claude Code/);
    });

    it(`${nome}: sem sinal ou com backend claude cita Claude Code`, () => {
      for (const env of [{}, { DIARIA_EDITION_BACKEND: "claude" }]) {
        assert.ok(build(env).includes(texto("Claude Code", "IA")), build(env));
      }
    });
  }

  it("menção a Claude Code fora de 'para automatizar' fica como está", () => {
    const out = buildParaEncerrar(
      { slotA: "Curso de Claude Code na semana que vem." },
      null,
      undefined,
      { DIARIA_EDITION_BACKEND: "agy" },
    );
    assert.ok(out.includes("Curso de Claude Code na semana que vem."), out);
  });
});

describe("#17949 — o render não reescreve o nome escrito no 02-reviewed.md", () => {
  const render = (encerrar: string) =>
    renderHTML({
      title: "Edição teste",
      subtitle: "Teste",
      coverImage: "04-d1-2x1.jpg",
      destaques: [],
      eia: { credit: "", imageA: "01-eia-A.jpg", imageB: "01-eia-B.jpg", edition: "261230" },
      sections: [],
      encerrar,
    } satisfies NewsletterContent);

  for (const nomes of ["Codex e Gemini", "Gemini"]) {
    it(`"${nomes} para criar imagens" sai igual`, () => {
      const html = render(`Usei ${nomes} para criar imagens.`);
      assert.ok(html.includes(`Usei ${nomes} para criar imagens.`), html);
    });
  }

  it("marcadores crus são resolvidos e nunca chegam ao leitor", () => {
    const html = render("Usei {{EDITION_TOOL}} para automatizar e {{IMAGE_TOOL}} para criar imagens.");
    assert.ok(html.includes("IA para criar imagens"), html);
    assert.match(html, /Usei (Claude Code|Antigravity) para automatizar/);
    assert.doesNotMatch(html, /\{\{(IMAGE|EDITION)_TOOL\}\}/);
  });
});
