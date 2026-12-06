/**
 * test/linkedin-paste-audit-domain-autolink-14850.test.ts (#14850)
 *
 * Regressão do artigo semanal 26w49 (05/12/2026): o corpo citava "muse.ai" e
 * "Keeper.AI" em texto puro, o editor do LinkedIn criou um link em cada um ao
 * colar, e `auditLinkedinPaste` reprovou a contagem (11 âncoras coladas contra
 * 9 da fonte) com o conteúdo correto. Agora esses auto-links são descontados
 * e reportados em `warnings` com a instrução de remoção; âncora a mais que
 * não é auto-link de domínio da fonte continua reprovando.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderLinkedinWeeklyHtml, type WeeklyLinkedinRenderInput } from "../scripts/lib/weekly-linkedin-render.ts";
import {
  auditLinkedinPaste,
  countUnlinkedDomainMentions,
  domainAutoLinkDomain,
  extractAnchorsFromHtml,
  stripHtmlToText,
} from "../scripts/lib/linkedin-paste-audit.ts";

function input(body1: string): WeeklyLinkedinRenderInput {
  return {
    cycle: "26w49",
    headlines: [
      { title: "Vídeo com IA", body: body1, why: "Porque 1.", editionDate: "261201" },
      { title: "Google paga para sair", body: "Corpo 2.", why: "Porque 2.", editionDate: "261202" },
      { title: "Multa no STF", body: "Corpo 3.", why: "Porque 3.", editionDate: "261203" },
    ],
    weeklyEditions: [
      { editionDate: "261201", url: "https://diar.ia.br/p/a", destaques: ["Vídeo com IA", "Outro A"] },
      { editionDate: "261202", url: "https://diar.ia.br/p/b", destaques: ["Google paga para sair", "Outro B"] },
      { editionDate: "261203", url: "https://diar.ia.br/p/c", destaques: ["Multa no STF", "Outro C"] },
    ],
    opening: "Desde o ano passado, escrevo a diar.ia.br, newsletter de IA.",
    closing: "Fecho.",
  };
}

const sourceHtml = renderLinkedinWeeklyHtml(
  input("A muse.ai lançou um editor de vídeo, e a Keeper.AI respondeu no mesmo dia."),
).html;
const sourceAnchors = extractAnchorsFromHtml(sourceHtml);
const textLen = stripHtmlToText(sourceHtml).length;
const asPasted = () => sourceAnchors.map((a) => ({ href: a.href, text: a.text }));

describe("#14850 — auto-link do LinkedIn sobre domínio em texto puro", () => {
  it("caso real 26w49: muse.ai e Keeper.AI auto-linkados não reprovam, viram aviso com instrução de remoção", () => {
    const pasted = [...asPasted(), { href: "http://muse.ai/", text: "muse.ai" }, { href: "http://Keeper.AI", text: "Keeper.AI" }];
    const r = auditLinkedinPaste({ sourceHtml, pastedAnchors: pasted, pastedTextLength: textLen });
    assert.deepEqual(r.issues, []);
    assert.ok(r.ok);
    assert.equal(r.warnings.length, 2);
    assert.match(r.warnings[0], /muse\.ai/);
    assert.match(r.warnings[1], /Keeper\.AI/);
    for (const w of r.warnings) assert.match(w, /remover só o link/);
  });

  it("sem auto-link, nenhum aviso", () => {
    const r = auditLinkedinPaste({ sourceHtml, pastedAnchors: asPasted(), pastedTextLength: textLen });
    assert.ok(r.ok);
    assert.deepEqual(r.warnings, []);
  });

  it("domínio que NÃO está em texto puro na fonte continua reprovando a contagem", () => {
    const pasted = [...asPasted(), { href: "http://openai.com/", text: "openai.com" }];
    const r = auditLinkedinPaste({ sourceHtml, pastedAnchors: pasted, pastedTextLength: textLen });
    assert.equal(r.ok, false);
    assert.ok(r.issues.some((i) => /Contagem de âncoras diverge/.test(i)));
    assert.deepEqual(r.warnings, []);
  });

  it("texto de domínio com href pra outro lugar não é auto-link: reprova", () => {
    const pasted = [...asPasted(), { href: "https://evil.example/", text: "muse.ai" }];
    const r = auditLinkedinPaste({ sourceHtml, pastedAnchors: pasted, pastedTextLength: textLen });
    assert.equal(r.ok, false);
    assert.ok(r.issues.some((i) => /Contagem de âncoras diverge/.test(i)));
  });

  it("dois auto-links do mesmo domínio com uma menção só: o segundo reprova", () => {
    const extra = { href: "http://muse.ai/", text: "muse.ai" };
    const pasted = [...asPasted(), extra, extra];
    const r = auditLinkedinPaste({ sourceHtml, pastedAnchors: pasted, pastedTextLength: textLen });
    assert.equal(r.ok, false);
    assert.equal(r.warnings.length, 1);
  });

  it("perda de âncora da fonte não é mascarada pelo auto-link (contagem bate, mas a âncora some)", () => {
    const pasted = [...asPasted().slice(1), { href: "http://muse.ai/", text: "muse.ai" }];
    const r = auditLinkedinPaste({ sourceHtml, pastedAnchors: pasted, pastedTextLength: textLen });
    assert.equal(r.ok, false);
    assert.ok(r.issues.some((i) => /não foi encontrada no colado/.test(i)));
  });

  it("domainAutoLinkDomain: só texto-domínio + href na raiz do mesmo host", () => {
    assert.equal(domainAutoLinkDomain({ href: "http://muse.ai", text: "muse.ai" }), "muse.ai");
    assert.equal(domainAutoLinkDomain({ href: "https://www.keeper.ai/", text: " Keeper.AI " }), "keeper.ai");
    assert.equal(domainAutoLinkDomain({ href: "http://muse.ai/x", text: "muse.ai" }), null, "com caminho");
    assert.equal(domainAutoLinkDomain({ href: "http://muse.ai/?utm_source=x", text: "muse.ai" }), null, "com query");
    assert.equal(domainAutoLinkDomain({ href: "http://other.ai/", text: "muse.ai" }), null, "host diferente");
    assert.equal(domainAutoLinkDomain({ href: "http://muse.ai/", text: "a muse.ai" }), null, "texto não é só domínio");
    assert.equal(domainAutoLinkDomain({ href: "http://diar.ia.br/", text: "diar.ia.br" }), null, "wordmark é do #12777");
    assert.equal(domainAutoLinkDomain({ href: "mailto:x@muse.ai", text: "muse.ai" }), null);
  });

  it("countUnlinkedDomainMentions: texto puro, sem diferenciar caixa, fora de âncora, URL e e-mail", () => {
    assert.equal(countUnlinkedDomainMentions(sourceHtml, "muse.ai"), 1);
    assert.equal(countUnlinkedDomainMentions(sourceHtml, "keeper.ai"), 1);
    assert.equal(countUnlinkedDomainMentions("<p>Fim em muse.ai.</p>", "muse.ai"), 1, "ponto final da frase");
    assert.equal(countUnlinkedDomainMentions('<p><a href="https://muse.ai">muse.ai</a></p>', "muse.ai"), 0);
    assert.equal(countUnlinkedDomainMentions("<p>veja muse.ai/x</p>", "muse.ai"), 0);
    assert.equal(countUnlinkedDomainMentions("<p>x@muse.ai</p>", "muse.ai"), 0);
    assert.equal(countUnlinkedDomainMentions("<p>keeper.ai.com</p>", "keeper.ai"), 0);
  });
});
