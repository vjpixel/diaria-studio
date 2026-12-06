/**
 * test/linkedin-paste-audit.test.ts (#5988)
 *
 * Cobre `scripts/lib/linkedin-paste-audit.ts`: contagem de âncoras, UTM
 * preservada/divergente/ausente, `textContent.length` dentro/fora da
 * tolerância, o padrão específico do bug de split de âncora "diar.ia.br"
 * nu (achado 260823, PR #5987), e o caso "tudo ok".
 *
 * Fixtures de href usam `&amp;` entre os params de query (o que
 * `renderLinkedinWeeklyHtml`/`escapeHtml` realmente produz em
 * `ln-{cycle}.html` — confirmado rodando o renderer de verdade) em vez de
 * `&` cru — sem isso a suíte não pegaria a regressão de decodificação de
 * entidades no `href` que o review desta PR encontrou (achado real: `getUtm`
 * nunca detectava UTM em âncoras reais porque `new URL()` via o `&amp;`
 * literal como separador de query, não como entidade).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  auditLinkedinPaste,
  extractAnchorsFromHtml,
  stripHtmlToText,
  looksLikeBareDomainAnchorText,
  isWordmarkAnchorText,
  WORDMARK_HREF_REWRITE_HINT,
  TEXT_LENGTH_TOLERANCE_RATIO,
  type LinkedinPasteAuditInput,
} from "../scripts/lib/linkedin-paste-audit.ts";
import { renderLinkedinWeeklyHtml, type WeeklyLinkedinRenderInput } from "../scripts/lib/weekly-linkedin-render.ts";

// Hrefs com `&amp;` (não `&` cru) entre params — exatamente o que `escapeHtml`
// produz no HTML fonte real.
const CTA_ABERTURA = `<a href="https://diar.ia.br/?utm_source=linkedin&amp;utm_medium=newsletter&amp;utm_campaign=ln-26w34&amp;utm_content=cta-abertura">Assinar a edição diária grátis</a>`;
const CTA_FIM = `<a href="https://diar.ia.br/?utm_source=linkedin&amp;utm_medium=newsletter&amp;utm_campaign=ln-26w34&amp;utm_content=cta-fim">Assine grátis, é rapidinho →</a>`;
const MENCAO = `<a href="https://diar.ia.br/?utm_source=linkedin&amp;utm_medium=newsletter&amp;utm_campaign=ln-26w34&amp;utm_content=mencao-abertura">diar.ia.br, newsletter de IA</a>`;

function sourceHtmlWith(...anchorsHtml: string[]): string {
  return `<p>Abertura com uma menção a ${anchorsHtml[0] ?? ""} no meio da frase.</p>\n<h2>1. Título</h2>\n<p>Corpo do destaque.</p>\n<p>${anchorsHtml.slice(1).join("</p>\n<p>")}</p>`;
}

// Fixture "real": HTML gerado pelo módulo de render de verdade (não uma
// aproximação escrita à mão) — usado nos testes que precisam da garantia
// mais forte de que a auditoria funciona contra o artefato de produção.
const REAL_RENDER_INPUT: WeeklyLinkedinRenderInput = {
  cycle: "26w34",
  headlines: [{ title: "Título real", body: "Corpo do destaque real.", why: "" }],
  useMelhor: undefined,
  weeklyEditions: [],
  opening: "Abertura de teste com diar.ia.br, newsletter de IA no meio.",
  closing: "Fecho de teste.",
};

// Fixture "real, artefato completo" (#5988 fleet review, pr-test-analyzer):
// REAL_RENDER_INPUT só exercita 3 dos 5 formatos de âncora que o renderer
// produz (os 3 CTAs de assinatura + a menção) — `useMelhor: undefined` e
// `weeklyEditions: []` deixam o link Use Melhor (SEM UTM — a âncora que
// motivou o achado P1 acima) e as âncoras de "Edições da semana" (dentro de
// `<li>`, formato estrutural diferente de todo resto) só cobertos por
// fixture sintética em outros describes, nunca pelo renderer de verdade.
// `useMelhor`/`weeklyEditions` são o caso COMUM (populados toda semana com
// candidato elegível), não edge case — por isso este fixture separado.
const REAL_RENDER_INPUT_FULL: WeeklyLinkedinRenderInput = {
  cycle: "26w34",
  headlines: [{ title: "Título real", body: "Corpo do destaque real.", why: "" }],
  useMelhor: {
    title: "Um Use Melhor de teste",
    url: "https://exemplo-externo.com/use-melhor-de-teste",
    description: "Descrição do Use Melhor de teste.",
    editorComment: "Comentário pessoal do editor sobre o Use Melhor.",
  },
  weeklyEditions: [
    { editionDate: "2026-08-18", url: "https://diar.ia.br/p/260818", destaques: ["Título D1", "Título D2"] },
    { editionDate: "2026-08-19", url: "https://diar.ia.br/p/260819", destaques: ["Título D1 de outro dia"] },
  ],
  opening: "Abertura de teste com diar.ia.br, newsletter de IA no meio.",
  closing: "Fecho de teste.",
};

describe("extractAnchorsFromHtml", () => {
  it("extrai href + texto de cada âncora, decodificando entidades em AMBOS", () => {
    const html = `<p>Veja <a href="https://exemplo.com/?a=1&amp;b=2">o link &quot;especial&quot;</a> aqui.</p>`;
    const anchors = extractAnchorsFromHtml(html);
    assert.equal(anchors.length, 1);
    assert.equal(anchors[0].href, "https://exemplo.com/?a=1&b=2"); // href decodificado — corrige a regressão do review
    assert.equal(anchors[0].text, 'o link "especial"');
  });

  it("retorna [] quando não há âncoras", () => {
    assert.deepEqual(extractAnchorsFromHtml("<p>Sem links aqui.</p>"), []);
  });
});

describe("stripHtmlToText", () => {
  it("remove tags e decodifica entidades comuns", () => {
    assert.equal(stripHtmlToText("<p>Foo &amp; Bar</p>\n<p>Baz&nbsp;Qux</p>"), "Foo & Bar\nBaz Qux");
  });

  it("decodifica &lt; &gt; &#39; e entidades numéricas/hex", () => {
    assert.equal(stripHtmlToText("&lt;tag&gt; it&#39;s &#65;&#x42;"), "<tag> it's AB");
  });

  it("decodifica &amp; por ÚLTIMO — não produz dupla-decodificação de '&amp;lt;'", () => {
    // Se &amp; decodificasse ANTES de &lt;, "&amp;lt;" viraria "&lt;" e então
    // "<" (dupla decodificação, errado). Decodificando por último, o "&amp;"
    // sobra como "&" e o restante "lt;" fica texto puro.
    assert.equal(stripHtmlToText("&amp;lt;"), "&lt;");
  });
});

describe("looksLikeBareDomainAnchorText", () => {
  it("#8819: wordmark EXATO (sem continuação) não dispara mais — é o formato intencional da âncora desde a correção", () => {
    assert.ok(!looksLikeBareDomainAnchorText("diar.ia.br"));
    assert.ok(!looksLikeBareDomainAnchorText("  diar.ia.br "));
    assert.ok(!looksLikeBareDomainAnchorText("DIAR.IA.BR"));
  });

  it("detecta o wordmark seguido de continuação (o padrão do bug PR #5987 — âncora estendida, formato antigo)", () => {
    assert.ok(looksLikeBareDomainAnchorText("diar.ia.br, newsletter de IA"));
    assert.ok(looksLikeBareDomainAnchorText("DIAR.IA.BR."));
  });

  it("cobre pontuação além de vírgula/ponto (regex, não enumeração) — dois-pontos, travessão, exclamação", () => {
    assert.ok(looksLikeBareDomainAnchorText("diar.ia.br: a newsletter diária"));
    assert.ok(looksLikeBareDomainAnchorText("diar.ia.br — 5 minutos por dia"));
    assert.ok(looksLikeBareDomainAnchorText("diar.ia.br!"));
    assert.ok(looksLikeBareDomainAnchorText("diar.ia.br?"));
  });

  it("não marca texto que não começa com o wordmark", () => {
    assert.ok(!looksLikeBareDomainAnchorText("Assine em diar.ia.br"));
    assert.ok(!looksLikeBareDomainAnchorText("Assine grátis →"));
    assert.ok(!looksLikeBareDomainAnchorText("diariabrasil.com"));
  });

  it("não marca quando o próximo caractere estende o token (não é fronteira de domínio)", () => {
    assert.ok(!looksLikeBareDomainAnchorText("diar.ia.br2")); // continuação alfanumérica — não é o wordmark isolado
  });
});

describe("auditLinkedinPaste — caso tudo ok", () => {
  it("ok:true, issues:[] quando âncoras e texto batem", () => {
    const sourceHtml = sourceHtmlWith(MENCAO, CTA_ABERTURA, CTA_FIM);
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml); // simula paste perfeito
    const input: LinkedinPasteAuditInput = {
      sourceHtml,
      pastedAnchors,
      pastedTextLength: stripHtmlToText(sourceHtml).length,
    };
    const result = auditLinkedinPaste(input);
    assert.deepEqual(result, { ok: true, issues: [], warnings: [] });
  });

  it("ok:true contra o HTML gerado pelo renderer DE VERDADE (renderLinkedinWeeklyHtml), não uma fixture escrita à mão", () => {
    const sourceHtml = renderLinkedinWeeklyHtml(REAL_RENDER_INPUT).html;
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml);
    const result = auditLinkedinPaste({
      sourceHtml,
      pastedAnchors,
      pastedTextLength: stripHtmlToText(sourceHtml).length,
    });
    assert.deepEqual(result, { ok: true, issues: [], warnings: [] });
  });

  it("ok:true contra o artefato COMPLETO do renderer de verdade (useMelhor + weeklyEditions populados — #5988 fleet review)", () => {
    // Cobre as 2 âncoras que REAL_RENDER_INPUT (acima) nunca exercita: o
    // link Use Melhor (sem UTM) e as âncoras de "Edições da semana" (dentro
    // de <li>, seguidas de texto não-âncora antes de </li>) — ambas comuns,
    // não edge case, em qualquer ciclo com candidato/edições elegíveis.
    const sourceHtml = renderLinkedinWeeklyHtml(REAL_RENDER_INPUT_FULL).html;
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml);
    const result = auditLinkedinPaste({
      sourceHtml,
      pastedAnchors,
      pastedTextLength: stripHtmlToText(sourceHtml).length,
    });
    assert.deepEqual(result, { ok: true, issues: [], warnings: [] });
  });
});

describe("auditLinkedinPaste — âncora SEM UTM (link Use Melhor) contra o renderer de verdade (#5988 fleet review, achado P1)", () => {
  it("detecta href corrompido no link Use Melhor mesmo sem UTM pra comparar (a lacuna que o fleet review achou)", () => {
    const sourceHtml = renderLinkedinWeeklyHtml(REAL_RENDER_INPUT_FULL).html;
    const sourceAnchors = extractAnchorsFromHtml(sourceHtml);
    // Simula o LinkedIn reescrevendo o href do link Use Melhor no paste (o
    // mesmo mecanismo de auto-linkificação que causou o bug do PR #5987) —
    // texto preservado, só o href muda.
    const pastedAnchors = sourceAnchors.map((a) =>
      a.text === "Um Use Melhor de teste" ? { ...a, href: "https://exemplo-externo.com/link-trocado" } : a,
    );
    const result = auditLinkedinPaste({
      sourceHtml,
      pastedAnchors,
      pastedTextLength: stripHtmlToText(sourceHtml).length,
    });
    assert.equal(result.ok, false);
    assert.ok(
      result.issues.some((i) => /href colado diverge do esperado/.test(i) && i.includes("Um Use Melhor de teste")),
      result.issues.join("\n"),
    );
  });

  it("detecta href corrompido numa âncora de 'Edições da semana' (formato <li>, âncora seguida de texto solto)", () => {
    const sourceHtml = renderLinkedinWeeklyHtml(REAL_RENDER_INPUT_FULL).html;
    const sourceAnchors = extractAnchorsFromHtml(sourceHtml);
    const pastedAnchors = sourceAnchors.map((a) => (a.href.includes("/p/260818") ? { ...a, href: "https://diar.ia.br/p/errado" } : a));
    const result = auditLinkedinPaste({
      sourceHtml,
      pastedAnchors,
      pastedTextLength: stripHtmlToText(sourceHtml).length,
    });
    assert.equal(result.ok, false, "esperava flag no href trocado da lista de edições da semana");
  });
});

describe("auditLinkedinPaste — regressão: UTM perdida em href real (escapeHtml), não só em fixture sintética", () => {
  it("detecta UTM perdida quando o href COLADO vira link cru, usando o HTML do renderer de verdade", () => {
    const sourceHtml = renderLinkedinWeeklyHtml(REAL_RENDER_INPUT).html;
    const sourceAnchors = extractAnchorsFromHtml(sourceHtml);
    // Simula o dano real: a âncora do CTA de abertura perde a query inteira no paste.
    const pastedAnchors = sourceAnchors.map((a) => (a.text === "Assinar a edição diária grátis" ? { ...a, href: "https://diar.ia.br/" } : a));
    const result = auditLinkedinPaste({
      sourceHtml,
      pastedAnchors,
      pastedTextLength: stripHtmlToText(sourceHtml).length,
    });
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /utm_campaign divergente/.test(i) && i.includes("Assinar a edição diária grátis")), result.issues.join("\n"));
  });
});

describe("auditLinkedinPaste — nenhuma âncora na fonte (guard de input degenerado)", () => {
  it("flags mesmo com pastedAnchors também vazio (não retorna ok:true por coincidência de nada-a-verificar)", () => {
    const result = auditLinkedinPaste({ sourceHtml: "<p>Sem links.</p>", pastedAnchors: [], pastedTextLength: 10 });
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /Nenhuma âncora encontrada em sourceHtml/.test(i)), result.issues.join("\n"));
  });
});

describe("auditLinkedinPaste — contagem de âncoras divergente", () => {
  it("flags quando o colado tem menos âncoras que a fonte", () => {
    const sourceHtml = sourceHtmlWith(MENCAO, CTA_ABERTURA, CTA_FIM);
    const allAnchors = extractAnchorsFromHtml(sourceHtml);
    const input: LinkedinPasteAuditInput = {
      sourceHtml,
      pastedAnchors: allAnchors.slice(0, 2), // perdeu 1
      pastedTextLength: stripHtmlToText(sourceHtml).length,
    };
    const result = auditLinkedinPaste(input);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /Contagem de âncoras diverge/.test(i)), result.issues.join("\n"));
  });

  it("flags quando o colado tem MAIS âncoras que a fonte (ex: split criou uma extra)", () => {
    const sourceHtml = sourceHtmlWith(MENCAO, CTA_ABERTURA);
    const allAnchors = extractAnchorsFromHtml(sourceHtml);
    const input: LinkedinPasteAuditInput = {
      sourceHtml,
      pastedAnchors: [...allAnchors, { href: "http://diar.ia.br/", text: "diar.ia.br" }],
      pastedTextLength: stripHtmlToText(sourceHtml).length,
    };
    const result = auditLinkedinPaste(input);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /Contagem de âncoras diverge/.test(i)), result.issues.join("\n"));
  });
});

describe("auditLinkedinPaste — UTM ausente/divergente numa âncora preservada", () => {
  it("flags utm_campaign divergente mesmo com contagem e texto batendo", () => {
    const sourceHtml = sourceHtmlWith(CTA_ABERTURA, CTA_FIM);
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml).map((a) => ({
      ...a,
      href: a.href.includes("cta-abertura") ? a.href.replace("ln-26w34", "ln-26w33") : a.href,
    }));
    const input: LinkedinPasteAuditInput = { sourceHtml, pastedAnchors, pastedTextLength: stripHtmlToText(sourceHtml).length };
    const result = auditLinkedinPaste(input);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /utm_campaign divergente/.test(i)), result.issues.join("\n"));
  });

  it("flags UTM ausente (href virou link cru sem query) numa âncora com texto preservado", () => {
    const sourceHtml = sourceHtmlWith(CTA_ABERTURA, CTA_FIM);
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml).map((a) => (a.text === "Assinar a edição diária grátis" ? { ...a, href: "https://diar.ia.br/" } : a));
    const input: LinkedinPasteAuditInput = { sourceHtml, pastedAnchors, pastedTextLength: stripHtmlToText(sourceHtml).length };
    const result = auditLinkedinPaste(input);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /utm_campaign divergente/.test(i) && i.includes("Assinar a edição diária grátis")), result.issues.join("\n"));
  });

  it("âncora da fonte SEM UTM: href colado batendo (mesmo sem UTM pra comparar) -> ok:true", () => {
    const sourceHtml = `<p>Veja <a href="https://exemplo-externo.com/artigo">a fonte</a> original.</p>`;
    const pastedAnchors = [{ href: "https://exemplo-externo.com/artigo", text: "a fonte" }];
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors, pastedTextLength: stripHtmlToText(sourceHtml).length });
    assert.equal(result.ok, true, result.issues.join("\n"));
  });

  it("#5988 review: âncora da fonte SEM UTM (ex: link Use Melhor) com href COLADO divergente -> flags, não passa mais batido", () => {
    // Achado do fleet review desta PR: antes desta correção, âncoras sem UTM
    // na fonte (o link do bloco Use Melhor, que nunca carrega UTM) ficavam
    // TOTALMENTE fora das checagens 2-3 — um href corrompido nessa âncora
    // específica passava como ok:true. Agora compara o href bruto.
    const sourceHtml = `<p>Veja <a href="https://exemplo-externo.com/artigo">a fonte</a> original.</p>`;
    const pastedAnchors = [{ href: "https://exemplo-externo.com/artigo-diferente", text: "a fonte" }];
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors, pastedTextLength: stripHtmlToText(sourceHtml).length });
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /href colado diverge do esperado/.test(i) && i.includes("a fonte")), result.issues.join("\n"));
  });

  it("flags href da FONTE malformado como issue distinta de 'sem UTM'", () => {
    const sourceHtml = `<p>Veja <a href="not a valid url">o link</a> aqui.</p>`;
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors: [{ href: "not a valid url", text: "o link" }], pastedTextLength: stripHtmlToText(sourceHtml).length });
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /href da FONTE não é uma URL válida/.test(i)), result.issues.join("\n"));
  });

  it("flags href COLADO malformado (texto preservado, mas link virou algo não-parseável) como issue distinta", () => {
    const sourceHtml = sourceHtmlWith(CTA_ABERTURA, CTA_FIM);
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml).map((a) => (a.text === "Assinar a edição diária grátis" ? { ...a, href: "not a valid url" } : a));
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors, pastedTextLength: stripHtmlToText(sourceHtml).length });
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /href COLADO não é uma URL válida/.test(i) && i.includes("Assinar a edição diária grátis")), result.issues.join("\n"));
  });
});

describe("auditLinkedinPaste — textContent.length muito menor que o esperado (perda de conteúdo)", () => {
  it("flags quando a diferença excede a tolerância", () => {
    const sourceHtml = sourceHtmlWith(MENCAO, CTA_ABERTURA, CTA_FIM);
    const expected = stripHtmlToText(sourceHtml).length;
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml);
    const result = auditLinkedinPaste({
      sourceHtml,
      pastedAnchors,
      pastedTextLength: Math.floor(expected * (1 - TEXT_LENGTH_TOLERANCE_RATIO - 0.05)), // bem abaixo da tolerância
    });
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /Tamanho do texto colado diverge/.test(i) && /menor/.test(i)), result.issues.join("\n"));
  });

  it("NÃO flags quando a diferença está dentro da tolerância (ruído de normalização de espaçamento)", () => {
    const sourceHtml = sourceHtmlWith(MENCAO, CTA_ABERTURA, CTA_FIM);
    const expected = stripHtmlToText(sourceHtml).length;
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml);
    const result = auditLinkedinPaste({
      sourceHtml,
      pastedAnchors,
      pastedTextLength: Math.floor(expected * (1 - TEXT_LENGTH_TOLERANCE_RATIO / 2)), // metade da tolerância
    });
    assert.equal(
      result.issues.some((i) => /Tamanho do texto colado diverge/.test(i)),
      false,
      result.issues.join("\n"),
    );
  });

  it("flags também quando o colado é MAIOR que o esperado (indício de paste duplicado)", () => {
    const sourceHtml = sourceHtmlWith(MENCAO, CTA_ABERTURA, CTA_FIM);
    const expected = stripHtmlToText(sourceHtml).length;
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml);
    const result = auditLinkedinPaste({
      sourceHtml,
      pastedAnchors,
      pastedTextLength: Math.ceil(expected * 2), // dobrou — cenário de duplicação
    });
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /Tamanho do texto colado diverge/.test(i) && /maior/.test(i)), result.issues.join("\n"));
  });

  // As 2 checagens de boundary abaixo usam um HTML sintético com tamanho de
  // texto EXATO e controlado (200 caracteres, múltiplo de 1/tolerância) —
  // as fixtures CTA/MENCAO acima têm tamanho "quebrado" (ex: 154), onde
  // `expected * 5%` não é inteiro e a fronteira exata não é representável
  // por um `pastedTextLength` inteiro (achado ao rodar a suíte: o boundary
  // "exato" caía em 5.2%, não 5.0%, por causa do arredondamento).
  const BOUNDARY_SOURCE_HTML = `<p>${"A".repeat(200)}</p>`;
  const BOUNDARY_EXPECTED_LENGTH = 200; // stripHtmlToText(BOUNDARY_SOURCE_HTML).length
  const BOUNDARY_DELTA = BOUNDARY_EXPECTED_LENGTH * TEXT_LENGTH_TOLERANCE_RATIO; // 10, inteiro por construção

  it("boundary: diffRatio exatamente na tolerância NÃO dispara (checagem é estritamente >)", () => {
    assert.equal(stripHtmlToText(BOUNDARY_SOURCE_HTML).length, BOUNDARY_EXPECTED_LENGTH); // sanity da fixture
    const result = auditLinkedinPaste({
      sourceHtml: BOUNDARY_SOURCE_HTML,
      pastedAnchors: [],
      pastedTextLength: BOUNDARY_EXPECTED_LENGTH - BOUNDARY_DELTA, // diffRatio === TEXT_LENGTH_TOLERANCE_RATIO exatamente
    });
    assert.equal(
      result.issues.some((i) => /Tamanho do texto colado diverge/.test(i)),
      false,
      result.issues.join("\n"),
    );
  });

  it("boundary: 1 caractere além da tolerância dispara", () => {
    const result = auditLinkedinPaste({
      sourceHtml: BOUNDARY_SOURCE_HTML,
      pastedAnchors: [],
      pastedTextLength: BOUNDARY_EXPECTED_LENGTH - BOUNDARY_DELTA - 1,
    });
    assert.ok(result.issues.some((i) => /Tamanho do texto colado diverge/.test(i)), result.issues.join("\n"));
  });

  it("flags pastedTextLength NaN/inválido em vez de deixar a checagem passar em silêncio", () => {
    const sourceHtml = sourceHtmlWith(MENCAO, CTA_ABERTURA, CTA_FIM);
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml);
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors, pastedTextLength: Number.NaN });
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /pastedTextLength inválido/.test(i)), result.issues.join("\n"));
  });

  it("flags pastedTextLength negativo", () => {
    const sourceHtml = sourceHtmlWith(MENCAO, CTA_ABERTURA, CTA_FIM);
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml);
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors, pastedTextLength: -1 });
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => /pastedTextLength inválido/.test(i)), result.issues.join("\n"));
  });
});

describe("auditLinkedinPaste — bug de split de âncora 'diar.ia.br' nu (PR #5987)", () => {
  it("detecta a âncora dividida em duas (fragmento sem UTM + fragmento com UTM) e cita o padrão conhecido", () => {
    const sourceHtml = sourceHtmlWith(MENCAO, CTA_ABERTURA);
    // Simula o split real: "diar.ia.br, newsletter de IA" virou 2 âncoras —
    // "diar.ia.br" (sem UTM, href cru) + ", newsletter de IA" (com a UTM original).
    const pastedAnchors = [
      { href: "http://diar.ia.br/", text: "diar.ia.br" },
      {
        href: "https://diar.ia.br/?utm_source=linkedin&utm_medium=newsletter&utm_campaign=ln-26w34&utm_content=mencao-abertura",
        text: ", newsletter de IA",
      },
      ...extractAnchorsFromHtml(sourceHtml).filter((a) => a.text !== "diar.ia.br, newsletter de IA"),
    ];
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors, pastedTextLength: stripHtmlToText(sourceHtml).length });
    assert.equal(result.ok, false);
    assert.ok(
      result.issues.some((i) => i.includes("diar.ia.br, newsletter de IA") && /PR #5987/.test(i) && /NUNCA clicar direto sobre o link colado/i.test(i)),
      result.issues.join("\n"),
    );
  });

  it("não emite o hint do PR #5987 quando a âncora perdida não começa com o wordmark", () => {
    const sourceHtml = sourceHtmlWith(CTA_ABERTURA, CTA_FIM);
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml).filter((a) => a.text !== "Assinar a edição diária grátis");
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors, pastedTextLength: stripHtmlToText(sourceHtml).length });
    assert.equal(result.ok, false);
    const anchorIssue = result.issues.find((i) => i.includes("Assinar a edição diária grátis"));
    assert.ok(anchorIssue, result.issues.join("\n"));
    assert.ok(!/PR #5987/.test(anchorIssue!), anchorIssue);
  });

  it("#8819: formato ATUAL da fonte (âncora só com o wordmark, sem continuação) bate exato no paste sem split — sem hint do PR #5987", () => {
    const mencaoAtual = `<a href="https://diar.ia.br/?utm_source=linkedin&amp;utm_medium=newsletter&amp;utm_campaign=ln-26w39&amp;utm_content=mencao-abertura">diar.ia.br</a>`;
    const sourceHtml = sourceHtmlWith(mencaoAtual, CTA_ABERTURA);
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml); // paste íntegro, sem split
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors, pastedTextLength: stripHtmlToText(sourceHtml).length });
    assert.equal(result.ok, true, result.issues.join("\n"));
  });

  it("#8819/#10385: se a âncora ATUAL (só wordmark) sumir no paste, o hint do PR #5987 NÃO dispara (não há continuação pra 'dividir'), mas o do #10385 sim", () => {
    const mencaoAtual = `<a href="https://diar.ia.br/?utm_source=linkedin&amp;utm_medium=newsletter&amp;utm_campaign=ln-26w39&amp;utm_content=mencao-abertura">diar.ia.br</a>`;
    const sourceHtml = sourceHtmlWith(mencaoAtual, CTA_ABERTURA);
    // Simula perda total da âncora do wordmark no paste (sem substituto de mesmo texto).
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml).filter((a) => a.text !== "diar.ia.br");
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors, pastedTextLength: stripHtmlToText(sourceHtml).length });
    assert.equal(result.ok, false);
    const anchorIssue = result.issues.find((i) => i.startsWith('Âncora "diar.ia.br"'));
    assert.ok(anchorIssue, result.issues.join("\n"));
    assert.ok(!/PR #5987/.test(anchorIssue!), anchorIssue);
    assert.ok(anchorIssue!.includes(WORDMARK_HREF_REWRITE_HINT), anchorIssue);
  });
});

describe("isWordmarkAnchorText (#10385)", () => {
  it("casa o wordmark exato E com continuação, ao contrário de looksLikeBareDomainAnchorText", () => {
    assert.ok(isWordmarkAnchorText("diar.ia.br"));
    assert.ok(isWordmarkAnchorText("  DIAR.IA.BR "));
    assert.ok(isWordmarkAnchorText("diar.ia.br, newsletter de IA"));
  });

  it("não casa texto que não começa no wordmark nem continuação alfanumérica", () => {
    assert.ok(!isWordmarkAnchorText("Assine em diar.ia.br"));
    assert.ok(!isWordmarkAnchorText("diar.ia.br2"));
    assert.ok(!isWordmarkAnchorText("Assinar a edição diária grátis"));
  });
});

describe("auditLinkedinPaste — #10385: âncora só com o wordmark tem o href reescrito pra http://diar.ia.br (caso real 26w42)", () => {
  const mencaoAtual = `<a href="https://diar.ia.br/?utm_source=linkedin&amp;utm_medium=newsletter&amp;utm_campaign=ln-26w42&amp;utm_content=mencao-abertura">diar.ia.br</a>`;

  it("acusa a UTM perdida COM o hint do #10385, mesmo sem continuação após o wordmark", () => {
    const sourceHtml = sourceHtmlWith(mencaoAtual, CTA_ABERTURA, CTA_FIM);
    // Reprodução do ciclo 26w42: texto da âncora intacto, href reescrito
    // pelo editor do LinkedIn pra home crua, sem query string.
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml).map((a) => (a.text === "diar.ia.br" ? { ...a, href: "http://diar.ia.br" } : a));
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors, pastedTextLength: stripHtmlToText(sourceHtml).length });
    assert.equal(result.ok, false);
    const wordmarkIssues = result.issues.filter((i) => i.startsWith('Âncora "diar.ia.br"'));
    assert.ok(wordmarkIssues.some((i) => /utm_campaign divergente/.test(i) && /\(ausente\)/.test(i)), result.issues.join("\n"));
    // Hint aparece exatamente 1 vez (só na 1ª mensagem da âncora, não repetido em utm_content).
    assert.equal(wordmarkIssues.filter((i) => i.includes(WORDMARK_HREF_REWRITE_HINT)).length, 1, result.issues.join("\n"));
    assert.ok(!result.issues.some((i) => /PR #5987/.test(i)), result.issues.join("\n"));
  });

  it("CTA comum (texto não-wordmark) com UTM perdida NÃO recebe o hint do #10385", () => {
    const sourceHtml = sourceHtmlWith(mencaoAtual, CTA_ABERTURA, CTA_FIM);
    const pastedAnchors = extractAnchorsFromHtml(sourceHtml).map((a) => (a.text === "Assinar a edição diária grátis" ? { ...a, href: "https://diar.ia.br/" } : a));
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors, pastedTextLength: stripHtmlToText(sourceHtml).length });
    assert.equal(result.ok, false);
    assert.ok(!result.issues.some((i) => i.includes(WORDMARK_HREF_REWRITE_HINT)), result.issues.join("\n"));
  });

  it("âncora do wordmark com UTM intacta continua ok:true", () => {
    const sourceHtml = sourceHtmlWith(mencaoAtual, CTA_ABERTURA, CTA_FIM);
    const result = auditLinkedinPaste({ sourceHtml, pastedAnchors: extractAnchorsFromHtml(sourceHtml), pastedTextLength: stripHtmlToText(sourceHtml).length });
    assert.equal(result.ok, true, result.issues.join("\n"));
  });
});
