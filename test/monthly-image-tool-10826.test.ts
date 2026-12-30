/**
 * #10826 — o rodapé (PARA ENCERRAR) da edição mensal citava "Gemini para criar
 * imagens" mesmo com as imagens saindo do ChatGPT, e o mapa de legendas do
 * mensal divergia do helper da diária (`shared/image-tool-name.ts`) em
 * `openai`/`cloudflare`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  IMAGE_TOOL_NAMES,
  imageCreditCaption,
  imageToolNameFromCaption,
} from "../scripts/lib/shared/image-tool-name.ts";
import {
  captionForGenerator,
  draftToEmail,
  resolveMonthlyCreditMarkers,
  CLARICE_UTM_PROFILE,
} from "../scripts/lib/mensal/monthly-render.ts";
import { applyImageToolToMonthlyDraft } from "../scripts/lib/mensal/monthly-image-tool-draft.ts";
import { draftToWebArticle } from "../scripts/lib/mensal/monthly-web-render.ts";

const TOOLS =
  "Nesta edição da **diar.ia.br**, usei Claude Code para automatizar parte da pesquisa e criar resumos, Gemini para criar imagens e Wispr Flow para ganhar velocidade com comandos de voz.";

const DRAFT = `**ASSUNTO**\nAssunto\n\n**PREVIEW**\nPreview\n\n**PARA ENCERRAR**\n\n${TOOLS}\n`;

describe("#10826 — legenda do mensal usa o mapa compartilhado da diária", () => {
  for (const gen of Object.keys(IMAGE_TOOL_NAMES)) {
    it(`${gen}: captionForGenerator === imageCreditCaption`, () => {
      assert.equal(captionForGenerator(gen), imageCreditCaption(gen));
    });
  }
  it("gerador desconhecido cai em 'Criada com IA'", () => {
    assert.equal(captionForGenerator("nao-existe"), "Criada com IA");
  });
});

describe("#10826 — imageToolNameFromCaption", () => {
  it("extrai o nome de 'Criada com X' e devolve null fora desse formato", () => {
    assert.equal(imageToolNameFromCaption("Criada com ChatGPT"), "ChatGPT");
    assert.equal(imageToolNameFromCaption("Criada com Cloudflare FLUX"), "Cloudflare FLUX");
    assert.equal(imageToolNameFromCaption(undefined), null);
    assert.equal(imageToolNameFromCaption("Foto: Reuters"), null);
  });
});

const email = (draft: string) =>
  draftToEmail(draft, null, "2610", undefined, undefined, undefined, undefined, captionForGenerator("codex")).html;
const web = (draft: string) =>
  draftToWebArticle({
    draft,
    yymm: "2610",
    utmProfile: CLARICE_UTM_PROFILE,
    leaderboardBrand: "clarice",
    destaqueImageCaption: captionForGenerator("codex"),
  }).bodyHtml;

for (const [superficie, render] of [["e-mail", email], ["página", web]] as const) {
  describe(`#10826/#17957 — rodapé do mensal no ${superficie}`, () => {
    it("#10826: texto gerado, alinhado pelo passo, chega com o gerador real", () => {
      const html = render(applyImageToolToMonthlyDraft(DRAFT, "codex", {}).draft);
      assert.match(html, /ChatGPT para criar imagens/);
      assert.doesNotMatch(html, /Gemini para criar imagens/);
    });

    for (const nomes of ["Gemini", "Codex e Gemini"]) {
      it(`#17957: "${nomes} para criar imagens" sai como está no draft`, () => {
        const html = render(DRAFT.replace("Gemini para criar", `${nomes} para criar`));
        assert.ok(html.includes(`resumos, ${nomes} para criar imagens`), html);
      });
    }

    it("#17957: marcadores crus são resolvidos e não chegam ao leitor", () => {
      const html = render(
        DRAFT.replace("Claude Code", "{{EDITION_TOOL}}").replace("Gemini para criar", "{{IMAGE_TOOL}} para criar"),
      );
      assert.match(html, /ChatGPT para criar imagens/);
      assert.match(html, /usei (Claude Code|Antigravity) para automatizar/);
      assert.doesNotMatch(html, /\{\{(IMAGE|EDITION)_TOOL\}\}/);
    });
  });
}

describe("#17957 — resolveMonthlyCreditMarkers sem legenda", () => {
  it("texto sem marcador sai intacto; marcador vira 'IA'", () => {
    assert.equal(resolveMonthlyCreditMarkers(TOOLS, undefined), TOOLS);
    assert.equal(resolveMonthlyCreditMarkers("{{IMAGE_TOOL}}", undefined), "IA");
  });
});
