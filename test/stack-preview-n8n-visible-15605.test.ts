/**
 * test/stack-preview-n8n-visible-15605.test.ts
 *
 * #15605: a prévia HTML do `/diaria-stack` monta o corpo item a item a partir
 * da seleção, não do `payload.corpo`. O n8n da Stack apaga todo trecho entre
 * `<` e `>` antes de publicar (#11237); a prévia tem que mostrar o texto como
 * ele sai, igual ao `.md`, ao log e à issue de aviso.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderCircleStackPreviewHtml } from "../scripts/lib/circle-stack-preview-html.ts";
import type { CircleStackSelection } from "../scripts/lib/circle-stack-render.ts";

const sel = (): CircleStackSelection => ({
  cycle: "26w50",
  contentWindow: ["261207", "261208", "261209", "261210", "261211"],
  opening: "Abertura com <tagabertura> no meio.",
  destaques: [
    { editionDate: "261209", url: "https://ex.com/d1", title: "Destaque <tagtitulod1> um", body: "Corpo do <tagcorpod1> destaque.", why: "Porque.", destaqueN: 1 },
  ],
  lancamentos: [
    { editionDate: "261209", url: "https://ex.com/l1", title: "Lança <taglanc> modelo", body: "Descrição com <tagdesc> dentro.", why: "" },
  ],
  useMelhor: [
    { editionDate: "261210", url: "https://ex.com/u1", title: "Dica de uso", body: "Corpo.", why: "", stackNote: "Nota com <tagnota> para quem constrói." },
  ],
  radar: [],
  weeklyEditions: [],
  video: { title: "Vídeo <tagvideo>", url: "https://www.youtube.com/watch?v=abc", editionDate: "261209", description: "Descrição <tagviddesc> do vídeo." },
});

const render = () =>
  renderCircleStackPreviewHtml({
    selection: sel(),
    previewTitle: "Título",
    publishMonday: "261214",
    publishState: "draft",
    warnings: [],
    mdPath: "data/weekly/26w50/circle-stack-26w50.md",
  });

describe("#15605 — prévia HTML da Stack na visão do n8n", () => {
  it("não mostra o trecho entre < e > que o n8n apaga, em nenhum campo do corpo", () => {
    const html = render();
    for (const tag of ["tagabertura", "tagtitulod1", "tagcorpod1", "taglanc", "tagdesc", "tagnota", "tagvideo", "tagviddesc"]) {
      assert.doesNotMatch(html, new RegExp(tag), `${tag} apareceu na prévia`);
    }
    assert.match(html, /Lança  modelo/);
    assert.match(html, /Descrição com  dentro\./);
    assert.match(html, /Nota com  para quem constrói\./);
  });

  it("um < sem > depois continua visível (o n8n não apaga)", () => {
    const s = sel();
    s.radar = [{ editionDate: "261211", url: "https://ex.com/r1", title: "Modelo < 1B supera", body: "Custo < 1 dólar.", why: "" }];
    const html = renderCircleStackPreviewHtml({
      selection: s,
      previewTitle: "Título",
      publishMonday: "261214",
      publishState: "draft",
      warnings: [],
      mdPath: "x.md",
    });
    assert.match(html, /Modelo &lt; 1B supera/);
    assert.match(html, /Custo &lt; 1 dólar\./);
  });
});
