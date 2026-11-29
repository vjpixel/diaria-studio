/**
 * #14420 — post semanal da Stack: no Circle o título não linka a fonte e a
 * linha "Edição de DD/MM" leva à edição da diar.ia.br (com #dN e UTM
 * stack/circle); destaques levam só o 1º parágrafo, sem "Por que isso
 * importa" (Circle e e-mail); o e-mail aos apoiadores mantém o link da fonte
 * nos títulos.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildCircleStackUrl,
  circleStackEditionUrl,
  firstParagraph,
  renderCircleStackPost,
  type CircleStackItem,
  type CircleStackSelection,
} from "../scripts/lib/circle-stack-render.ts";
import { buildStackPostPayload, escapeLooseAngleBrackets } from "../scripts/lib/stack-webhook.ts";
import { buildCircleStackApproval, checkCircleStackApproval, sha256Hex } from "../scripts/lib/circle-stack-schedule.ts";
import { buildStackWriterInput } from "../scripts/lib/circle-stack-copy.ts";
import { scoreCandidate } from "../scripts/lib/circle-stack-select.ts";
import { renderStackEmail } from "../scripts/lib/circle-stack-email-render.ts";
import { renderCircleStackPreviewHtml } from "../scripts/lib/circle-stack-preview-html.ts";

const SOURCE_D = "https://openai.com/index/anuncio";
const SOURCE_R = "https://exemplo.com.br/noticia";
const EDITION = "https://diar.ia.br/p/edicao-261102";

const item = (over: Partial<CircleStackItem>): CircleStackItem => ({
  editionDate: "261102", url: "https://ex.com/x", title: "T", body: "Corpo.", why: "", ...over,
});

function selection(extra: Partial<CircleStackSelection> = {}): CircleStackSelection {
  return {
    cycle: "26w45",
    contentWindow: ["261102", "261103", "261104", "261105", "261106"],
    destaques: [
      item({
        url: SOURCE_D,
        title: "Modelo novo chega com preço menor",
        body: "Primeiro parágrafo do destaque.\n\nSegundo parágrafo que não sai.",
        why: "Razão que não sai mais.",
        destaqueN: 2,
      }),
    ],
    lancamentos: [],
    useMelhor: [],
    radar: [item({ url: SOURCE_R, title: "Cursor ganha agentes", body: "Descrição do radar." })],
    weeklyEditions: [{ editionDate: "261102", url: EDITION, destaques: ["Modelo novo chega com preço menor"] }],
    ...extra,
  };
}

const editionHref = (destaqueN?: number) => {
  const u = new URL(EDITION);
  if (destaqueN) u.hash = `d${destaqueN}`;
  return buildCircleStackUrl(u.toString(), "26w45", "edicao");
};

describe("#14420 — Circle", () => {
  const md = renderCircleStackPost(selection()).markdown;

  it("(a) título do destaque sem link da fonte; 'Edição de DD/MM' leva à edição com #dN e UTM", () => {
    assert.ok(md.includes("### Modelo novo chega com preço menor\n\n"));
    assert.ok(!md.includes(SOURCE_D), "link da fonte do destaque vazou no Circle");
    const href = editionHref(2);
    assert.ok(md.includes(`### Modelo novo chega com preço menor\n\n[Edição de 02/11](${href})`), md);
    const u = new URL(href);
    assert.equal(u.hash, "#d2");
    assert.equal(u.searchParams.get("utm_source"), "stack");
    assert.equal(u.searchParams.get("utm_medium"), "circle");
    assert.equal(u.searchParams.get("utm_content"), "edicao");
    assert.equal(u.searchParams.get("utm_campaign"), "stack-26w45");
  });

  it("(b) destaque com só o 1º parágrafo e sem 'Por que isso importa'", () => {
    assert.ok(md.includes("Primeiro parágrafo do destaque."));
    assert.ok(!md.includes("Segundo parágrafo que não sai."));
    assert.ok(!md.includes("Por que isso importa"));
    assert.ok(!md.includes("Razão que não sai mais."));
    assert.equal(firstParagraph("A.\n\nB."), "A.");
    assert.equal(firstParagraph("  \n\n"), "");
  });

  it("(c) item de lista sem link da fonte; a data linka a edição (sem #dN)", () => {
    assert.ok(!md.includes(SOURCE_R), "link da fonte do item vazou no Circle");
    assert.ok(md.includes(`- **Cursor ganha agentes**: Descrição do radar. [Edição de 02/11](${editionHref()})`), md);
  });

  it("(e) edição ausente em weeklyEditions: data sem link e sem link da fonte", () => {
    const sel = selection({ weeklyEditions: [{ editionDate: "261199", url: "https://diar.ia.br/p/outra", destaques: [] }] });
    const out = renderCircleStackPost(sel).markdown;
    assert.equal(circleStackEditionUrl(sel, "261102"), null);
    assert.ok(out.includes("### Modelo novo chega com preço menor\n\nEdição de 02/11\n\n"), out);
    assert.ok(out.includes("- **Cursor ganha agentes**: Descrição do radar. Edição de 02/11"), out);
    assert.ok(!out.includes(SOURCE_D) && !out.includes(SOURCE_R));
    assert.ok(!out.includes("[Edição de"));
  });
});

describe("#14420 — e-mail aos apoiadores", () => {
  const { html } = renderStackEmail(selection());

  it("(d) títulos de destaque e de item mantêm o link da fonte", () => {
    assert.match(html, new RegExp(`<h3 [^>]*><a href="${SOURCE_D.replace(/[.]/g, "\\.")}"`));
    assert.ok(html.includes(`href="${SOURCE_R}"`));
    assert.ok(!html.includes("Edição de 02/11"));
  });

  it("(b) só o 1º parágrafo e sem 'Por que isso importa'", () => {
    assert.ok(html.includes("Primeiro parágrafo do destaque."));
    assert.ok(!html.includes("Segundo par"));
    assert.ok(!html.includes("Por que isso importa"));
    assert.ok(!html.includes("Raz&atilde;o que n&atilde;o sai") && !html.includes("Razão que não sai"));
  });
});

describe("#14420 — prévia HTML", () => {
  const html = renderCircleStackPreviewHtml({
    selection: selection(),
    previewTitle: "Modelo novo chega com preço menor",
    publishMonday: "261109",
    publishState: "draft",
    warnings: [],
    mdPath: "data/weekly/26w45/circle-stack-26w45.md",
  });

  it("(f) título sem link e link 'Edição de' para a edição", () => {
    assert.ok(html.includes("<h3>Modelo novo chega com preço menor</h3>"));
    assert.ok(!html.includes(`<h3><a href="${SOURCE_D}"`));
    const href = editionHref(2).replace(/&/g, "&amp;");
    assert.ok(html.includes(`<a href="${href}">Edição de 02/11</a>`), "link da edição do destaque");
    assert.ok(html.includes(`<a href="${editionHref().replace(/&/g, "&amp;")}">Edição de 02/11</a>`), "link da edição do item");
    assert.ok(!html.includes("Segundo parágrafo que não sai."));
    assert.ok(!html.includes("Por que isso importa"));
  });
});


describe("#14428 — follow-ups", () => {
  it("firstParagraph reconhece quebra simples e CRLF", () => {
    assert.equal(firstParagraph(" A.\nB. "), "A.");
    assert.equal(firstParagraph(" A.\r\nB. "), "A.");
  });
  it("Markdown do Circle preserva títulos, negrito e links no payload", () => {
    const post = renderCircleStackPost(selection());
    assert.equal(escapeLooseAngleBrackets(post.markdown), post.markdown);
    assert.deepEqual(buildStackPostPayload(post.title, post.markdown), { titulo: post.title, corpo: post.markdown });
  });
  it("payload escapa sinais soltos sem danificar os links da edição", () => {
    const sel = selection();
    sel.destaques[0].body = "Modelo < 1B e custo > US$ 1.\nTrecho omitido.";
    const post = renderCircleStackPost(sel);
    const payload = buildStackPostPayload(post.title, post.markdown);
    assert.equal(payload.corpo, escapeLooseAngleBrackets(post.markdown));
    assert.ok(payload.corpo.includes("Modelo \\< 1B e custo > US$ 1."));
    assert.ok(payload.corpo.includes(`[Edição de 02/11](${editionHref(2)})`));
    assert.ok(!payload.corpo.includes("Trecho omitido"));
  });
  it("aprovação exige hash do Markdown atual e recusa registros antigos", () => {
    const raw = JSON.stringify(selection());
    const approval = buildCircleStackApproval("26w45", raw, new Date());
    assert.equal(approval.markdown_sha256, sha256Hex(renderCircleStackPost(selection()).markdown));
    assert.equal(checkCircleStackApproval(JSON.stringify(approval), raw, "26w45").ok, true);
    assert.equal(checkCircleStackApproval(JSON.stringify({ ...approval, markdown_sha256: "render antigo" }), raw, "26w45").ok, false);
    const { markdown_sha256, ...legacy } = approval;
    assert.equal(checkCircleStackApproval(JSON.stringify(legacy), raw, "26w45").ok, false);
  });
  it("aprovação acompanha a URL de assinatura usada no envio", () => {
    const raw = JSON.stringify(selection());
    const opts = { subscribeUrl: "https://diar.ia.br/assine" };
    const approval = JSON.stringify(buildCircleStackApproval("26w45", raw, new Date(), opts));
    assert.equal(checkCircleStackApproval(approval, raw, "26w45", opts).ok, true);
    assert.equal(checkCircleStackApproval(approval, raw, "26w45").ok, false);
  });
  it("abertura e afinidade dos destaques ignoram texto que não sai", () => {
    const sel = selection();
    const d = sel.destaques[0];
    d.body = "Primeiro parágrafo.\nCursor e agentes no segundo.";
    d.why = "Cursor e agentes na justificativa.";
    const input = buildStackWriterInput(sel, "copy.json");
    assert.equal(input.destaques[0].body, firstParagraph(d.body));
    assert.equal("why" in input.destaques[0], false);
    const candidate = { ...d, destaqueN: 2 as const, kind: "destaque" as const, category: "", section: "destaque" as const };
    const cut = scoreCandidate({ ...candidate, body: firstParagraph(d.body), why: "" });
    assert.equal(scoreCandidate(candidate).score, cut.score);
    assert.deepEqual(scoreCandidate(candidate).matchedTerms, cut.matchedTerms);
  });
});
