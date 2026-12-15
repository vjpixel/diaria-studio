/**
 * test/stack-preview-n8n-cross-field-15639.test.ts
 *
 * #15639 (resto do #15605): o n8n da Stack apaga o trecho entre `<` e `>` no
 * `payload.corpo` INTEIRO, não campo a campo. Um `<` num item e um `>` num item
 * posterior apagam tudo no meio; a prévia HTML tem que mostrar esse apagão.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderCircleStackPreviewHtml } from "../scripts/lib/circle-stack-preview-html.ts";
import { renderCircleStackPost, type CircleStackSelection } from "../scripts/lib/circle-stack-render.ts";
import { buildStackPostPayload, stackN8nVisibleSegments, stackN8nVisibleText } from "../scripts/lib/stack-webhook.ts";

const sel = (): CircleStackSelection => ({
  cycle: "26w50",
  contentWindow: ["261207", "261208", "261209", "261210", "261211"],
  opening: "Abertura da semana.",
  destaques: [{ editionDate: "261209", url: "https://ex.com/d1", title: "Destaque um", body: "Corpo do destaque.", why: "", destaqueN: 1 }],
  lancamentos: [
    { editionDate: "261209", url: "https://ex.com/l1", title: "Item um", body: "Antes do menor < depois do menor no item um.", why: "" },
    { editionDate: "261209", url: "https://ex.com/l2", title: "Item dois do meio", body: "Descrição intermediária some.", why: "" },
    { editionDate: "261210", url: "https://ex.com/l3", title: "Item três", body: "Começo do três > fim visível do três.", why: "" },
  ],
  useMelhor: [],
  radar: [],
  weeklyEditions: [],
});

const render = (s: CircleStackSelection, closing?: string) =>
  renderCircleStackPreviewHtml({
    selection: s,
    previewTitle: "Título",
    publishMonday: "261214",
    publishState: "draft",
    warnings: [],
    closing,
    mdPath: "x.md",
  });

describe("#15639 — prévia HTML da Stack reproduz o apagão do n8n entre campos", () => {
  it("< no item 1 e > no item 3: a prévia não mostra o trecho intermediário", () => {
    const html = render(sel());
    assert.match(html, /Antes do menor/);
    assert.match(html, /fim visível do três\./);
    for (const gone of ["depois do menor", "Item dois do meio", "Descrição intermediária", "Item três", "Começo do três"]) {
      assert.doesNotMatch(html, new RegExp(gone), `"${gone}" apareceu na prévia, mas o n8n o apaga`);
    }
  });

  it("a prévia concorda com o corpo real: o que some do payload.corpo some da prévia", () => {
    const s = sel();
    const payload = buildStackPostPayload("Título", renderCircleStackPost(s).markdown);
    const corpoVisivel = stackN8nVisibleText(payload.corpo).text;
    assert.doesNotMatch(corpoVisivel, /Item dois do meio/);
    assert.match(corpoVisivel, /fim visível do três/);
  });

  it("um > no fecho (--closing-file) fecha o < deixado num item acima", () => {
    const s = sel();
    s.lancamentos = [{ editionDate: "261209", url: "https://ex.com/l1", title: "Item um", body: "Visível < some até o fecho.", why: "" }];
    assert.match(render(s), /some até o fecho/);
    const html = render(s, "Fecho com > no meio.");
    assert.match(html, /Visível/);
    assert.doesNotMatch(html, /some até o fecho/);
  });
});

describe("#15639 — stackN8nVisibleSegments", () => {
  it("aplica a remoção sobre os trechos unidos e devolve o resto de cada um", () => {
    assert.deepEqual(stackN8nVisibleSegments(["a <b", "c", "d> e"]), ["a ", "", " e"]);
  });

  it("sem par entre trechos, é o mesmo que stackN8nVisibleText campo a campo", () => {
    const segs = ["x <tag> y", "< sozinho", "z"];
    assert.deepEqual(stackN8nVisibleSegments(segs), ["x  y", "< sozinho", "z"]);
  });

  it("<script> atravessando trechos some inteiro, como no corpo unido", () => {
    const segs = ["a <script>x", "meio", "y</script> b"];
    const joined = stackN8nVisibleText(segs.join("\n\n")).text;
    assert.equal(stackN8nVisibleSegments(segs).join("\n\n").replace(/\n+/g, ""), joined.replace(/\n+/g, ""));
    assert.deepEqual(stackN8nVisibleSegments(segs), ["a ", "", " b"]);
  });
});
