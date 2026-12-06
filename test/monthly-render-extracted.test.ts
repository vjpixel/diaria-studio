/**
 * test/monthly-render-extracted.test.ts (#1844)
 *
 * Guarda a extração da camada de render de publish-monthly.ts pro módulo
 * scripts/lib/mensal/monthly-render.ts: (a) módulo auto-contido importável direto,
 * (b) o re-export de back-compat de publish-monthly.ts aponta pra MESMA função.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  escHtml as escDirect,
  draftToEmail as d2eDirect,
  splitByLabels as sblDirect,
  renderDestaque,
  normalizeKnownUrl,
  renderInline,
  wrapEmail,
  renderCobrandHeader,
  renderSocialFooter,
} from "../scripts/lib/mensal/monthly-render.ts";
import {
  escHtml as escReexport,
  draftToEmail as d2eReexport,
  splitByLabels as sblReexport,
} from "../scripts/publish-monthly.ts";

describe("monthly-render extraído (#1844)", () => {
  it("re-export de publish-monthly é a MESMA função do módulo", () => {
    assert.strictEqual(escReexport, escDirect);
    assert.strictEqual(d2eReexport, d2eDirect);
    assert.strictEqual(sblReexport, sblDirect);
  });

  it("módulo auto-contido funciona standalone", () => {
    assert.equal(escDirect("a & b < c"), "a &amp; b &lt; c");
    // draftToEmail é puro: draft → { subject, previewText, html }
    const out = d2eDirect("REMETENTE\ndiar.ia.br\n", "Assunto X", "2606");
    assert.equal(out.subject, "Assunto X");
    assert.ok(typeof out.html === "string" && out.html.length > 0);
  });

  // #2018: caption parametrizada por gerador — antes hardcoded "Criada com Gemini"
  it("#2018: renderDestaque usa caption default 'Criada com IA' quando imageCaption omitido", () => {
    const chunk = "DESTAQUE 1 TECH\nTítulo do destaque\nCorpo do destaque.";
    const html = renderDestaque(chunk, undefined, "https://example.com/img.jpg");
    assert.ok(html.includes("Criada com IA"), `default caption deve ser 'Criada com IA', obtido: ${html.slice(0, 200)}`);
  });

  it("#2018: renderDestaque usa imageCaption passado explicitamente", () => {
    const chunk = "DESTAQUE 1 TECH\nTítulo do destaque\nCorpo do destaque.";
    const html = renderDestaque(chunk, undefined, "https://example.com/img.jpg", "Criada com Gemini");
    assert.ok(html.includes("Criada com Gemini"), `caption explícito deve aparecer, obtido: ${html.slice(0, 200)}`);
    assert.ok(!html.includes("Criada com IA"), "default não deve aparecer quando caption explícito");
  });

  it("#2018: draftToEmail propaga destaqueImageCaption para renderDestaque", () => {
    // isSectionLabel exige **LABEL** (bold markdown) — formato do export do Drive.
    const draft = [
      "**REMETENTE**",
      "Clarice News",
      "",
      "**DESTAQUE 1 | TECH**",
      "Título tech",
      "Parágrafo de análise.",
      "",
      "O fio condutor: Conclusão final.",
    ].join("\n");
    const imageUrls = { 1: "https://example.com/d1.jpg" };
    const out = d2eDirect(draft, "Assunto", "2606", undefined, undefined, undefined, imageUrls, "Criada com ComfyUI");
    assert.ok(out.html.includes("Criada com ComfyUI"), `caption customizado deve aparecer no HTML: ${out.html.slice(0, 400)}`);
  });
});

describe("wrapEmail — shell de marca co-brand Clarice × diar.ia.br (#2645)", () => {
  it("renderCobrandHeader emite o nome 'Clarice' + indicação de parceria com diar.ia.br (textual, sem logo)", () => {
    const html = renderCobrandHeader();
    assert.ok(html.includes("Clarice"), `nome Clarice ausente no header: ${html}`);
    assert.ok(/Clarice\s*(&times;|×)\s*diar\.ia\.br/.test(html), `indicação de parceria Clarice × diar.ia.br ausente: ${html}`);
    assert.ok(!html.includes("<img"), "sem asset de logo ainda — header deve ser textual, não <img> (decisão do editor 260701)");
  });

  it("renderSocialFooter emite os 6 canais sociais configurados (LinkedIn/Instagram/Threads/Facebook/X/YouTube)", () => {
    const html = renderSocialFooter();
    for (const label of ["LinkedIn", "Instagram", "Threads", "Facebook", "X", "YouTube"]) {
      assert.ok(html.includes(label), `canal ${label} ausente no footer: ${html}`);
    }
    assert.ok(html.includes("facebook.com/diar.ia.br"), "URL do Facebook ausente/incorreta");
    assert.ok(html.includes("linkedin.com/company/diar.ia.br"), "URL do LinkedIn ausente/incorreta");
    assert.ok(html.includes("instagram.com/diar.ia.br"), "URL do Instagram ausente/incorreta");
    assert.ok(html.includes("threads.net/@diar.ia.br"), "URL do Threads ausente/incorreta");
    assert.ok(html.includes("x.com/diariabr"), "URL do X ausente/incorreta");
    assert.ok(html.includes("youtube.com/@diariabr"), "URL do YouTube ausente/incorreta");
  });

  // #4829: reordenação pedida na issue (rodapé do Beehiiv da diária) — não
  // muda nenhum e-mail enviado (renderSocialFooter não é chamada no
  // wrapEmail hoje, ver teste "wrapEmail NÃO inclui..." abaixo), mas trava a
  // ordem de SOCIAL_LINKS pra quando a função voltar a ser usada.
  it("#4829: renderSocialFooter emite os pills na ordem LinkedIn → Instagram → Threads → Facebook → X → YouTube", () => {
    const html = renderSocialFooter();
    const order = ["LinkedIn", "Instagram", "Threads", "Facebook", "X", "YouTube"];
    const positions = order.map((label) => html.indexOf(`>${label}<`));
    for (const [i, pos] of positions.entries()) {
      assert.notEqual(pos, -1, `pill "${order[i]}" não encontrado no HTML: ${html}`);
    }
    for (let i = 1; i < positions.length; i++) {
      assert.ok(
        positions[i] > positions[i - 1],
        `ordem incorreta: "${order[i]}" (pos ${positions[i]}) deveria vir depois de "${order[i - 1]}" (pos ${positions[i - 1]})`,
      );
    }
  });

  it("wrapEmail NÃO inclui header co-brand nem footer social (removidos a pedido do editor 260703)", () => {
    const { html } = d2eDirect("**ASSUNTO**\nTeste\n**INTRO**\nCorpo do mês.\n", null, "2605");
    // masthead co-brand ("Clarice × diar.ia.br") removido do topo
    assert.ok(!html.includes("Clarice &times; diar.ia.br"), "header co-brand não deve aparecer");
    // footer social ("Siga a Clarice" + pills) removido do rodapé
    assert.ok(!html.includes("Siga a Clarice"), "heading do footer social não deve aparecer");
    assert.doesNotMatch(html, /Facebook|Instagram|Threads/, "pills sociais do footer não devem aparecer");
  });

  it("wrapEmail declara color-scheme (metas) e, desde o #14834, fica só claro (light only, sem @media dark)", () => {
    const html = wrapEmail("Assunto teste", ["<p>corpo</p>"]);
    assert.ok(html.includes('name="color-scheme" content="light only"'), "meta color-scheme light only ausente");
    assert.ok(html.includes('name="supported-color-schemes" content="light only"'), "meta supported-color-schemes light only ausente");
    assert.ok(!html.includes("prefers-color-scheme"), "#14834: nenhuma media query de dark theme");
    assert.ok(html.includes('class="ds-canvas"'), "classe ds-canvas no canvas externo");
  });

  it("dark theme escurece só o canvas — card (#FFFFFF) e conteúdo interno preservados (sem regressão #1955)", () => {
    const draft = [
      "**ASSUNTO**",
      "Teste #2645",
      "",
      "**DESTAQUE 1 | TECH**",
      "Título tech",
      "Corpo do destaque.",
      "",
      "O fio condutor: Conclusão.",
    ].join("\n");
    const { html } = d2eDirect(draft, null, "2605");
    assert.match(html, /#FFFFFF/i, "card branco deve seguir presente (canvas escurece, card não)");
    assert.doesNotMatch(html, /#FBFAF6/i, "#FBFAF6 (paper token web) não deve aparecer no email mensal");
    assert.match(html, /#EBE5D0/i, "bege de contraste (boxes internos) deve seguir presente e intocado");
  });
});

describe("normalizeKnownUrl — links de curadoria migrados (#2261, #3698)", () => {
  it("reescreve cursos-gratuitos-de-ia (Beehiiv 404) → cursos.diar.ia.br (domínio de marca, #3698)", () => {
    assert.equal(
      normalizeKnownUrl("https://diaria.beehiiv.com/cursos-gratuitos-de-ia"),
      "https://cursos.diar.ia.br",
    );
  });
  it("reescreve livros-sobre-ia (Beehiiv 404) → livros.diar.ia.br (domínio de marca, #3698), ignorando ?utm", () => {
    assert.equal(
      normalizeKnownUrl("https://diaria.beehiiv.com/livros-sobre-ia?utm_source=x"),
      "https://livros.diar.ia.br",
    );
  });
  // #3698: o próprio Worker (cursos/livros.diaria.workers.dev) agora também é
  // reescrito pro domínio de marca — conteúdo antigo/cacheado que ainda
  // referencia o subdomínio legado sai correto no render mensal.
  it("reescreve cursos.diaria.workers.dev (legado do Worker) → cursos.diar.ia.br (#3698)", () => {
    assert.equal(
      normalizeKnownUrl("https://cursos.diaria.workers.dev"),
      "https://cursos.diar.ia.br",
    );
  });
  it("#3730: cursos.diaria.workers.dev com query string preserva o path/query no domínio novo (não trunca)", () => {
    // Bug: as entradas do Worker casam só o domínio (lookahead), mas
    // substituíam a URL INTEIRA por uma string fixa — ?theme=mcp sumia.
    assert.equal(
      normalizeKnownUrl("https://cursos.diaria.workers.dev/?theme=mcp"),
      "https://cursos.diar.ia.br/?theme=mcp",
    );
  });
  it("#3730: livros.diaria.workers.dev com path + query também preserva o resto da URL", () => {
    assert.equal(
      normalizeKnownUrl("https://livros.diaria.workers.dev/catalogo?ref=x"),
      "https://livros.diar.ia.br/catalogo?ref=x",
    );
  });
  it("não toca URLs não-migradas nem o domínio de marca já-terminal (idempotente)", () => {
    assert.equal(normalizeKnownUrl("https://exame.com/ia/x"), "https://exame.com/ia/x");
    assert.equal(normalizeKnownUrl("https://cursos.diar.ia.br"), "https://cursos.diar.ia.br");
  });
  it("não faz over-match em sufixo com hífen (ex: -de-ia-2024)", () => {
    // #4059: o host `diaria.beehiiv.com` passou a ser normalizado pro host de
    // marca (com o path preservado), mas a página continua sendo OUTRA — o que
    // esta regressão trava é que ela NÃO vira `cursos.diar.ia.br`.
    const other = "https://diaria.beehiiv.com/cursos-gratuitos-de-ia-2024";
    assert.equal(
      normalizeKnownUrl(other),
      "https://diar.ia.br/cursos-gratuitos-de-ia-2024",
      "página diferente não deve cair na regra de cursos",
    );
  });
  it("aceita fim de segmento: trailing slash, ?query, #hash", () => {
    assert.equal(normalizeKnownUrl("https://diaria.beehiiv.com/cursos-gratuitos-de-ia/"), "https://cursos.diar.ia.br");
    assert.equal(normalizeKnownUrl("https://diaria.beehiiv.com/cursos-gratuitos-de-ia#x"), "https://cursos.diar.ia.br");
  });
  it("renderInline aplica a normalização no href do link de curadoria", () => {
    const html = renderInline("[Cursos gratuitos](https://diaria.beehiiv.com/cursos-gratuitos-de-ia)");
    assert.match(html, /href="https:\/\/cursos\.diar\.ia\.br"/);
    assert.doesNotMatch(html, /beehiiv\.com\/cursos/);
  });
});

// #2913: o render mensal passou a aplicar o wordmark da marca (applyBrandWordmark)
// no texto — "diar.ia.br" vira o wordmark com pontos teal, igual à diária.
describe("brand wordmark no render mensal (#2913)", () => {
  it("estiliza 'diar.ia.br' como wordmark (pontos teal #00A0A0)", () => {
    const html = renderInline("em parceria com a diar.ia.br: curadoria");
    assert.match(
      html,
      /<strong>diar<span style="color:#00A0A0">\.<\/span>ia<span style="color:#00A0A0">\.br<\/span><\/strong>/,
    );
  });

  it("estiliza 'diar.ia' (sem .br) também", () => {
    assert.match(renderInline("acesse diar.ia hoje"), /<strong>diar<span style="color:#00A0A0">\./);
  });

  it("NÃO toca a URL dentro de um link (wordmark só em texto fora de link)", () => {
    const html = renderInline("[aqui](http://diar.ia.br)");
    assert.match(html, /href="http:\/\/diar\.ia\.br"/); // href intacto, sem <span> teal
    assert.doesNotMatch(html, /href="[^"]*<span/);
  });

  it("NÃO estiliza 'diaria.*' (sem ponto em diar.ia) — domínios comuns do corpo mensal", () => {
    // A regex exige o ponto literal diar\.ia; "diaria" não tem → impossível casar.
    // Estes domínios aparecem MUITO no corpo mensal e não podem virar wordmark.
    for (const s of ["diaria.beehiiv.com", "cursos.diaria.workers.dev", "livros.diaria.workers.dev"]) {
      assert.doesNotMatch(renderInline(`veja ${s} agora`), /<span style="color:#00A0A0">/);
    }
  });
});

// Regressão 2606-07: o corpo da seção É IA? começava com a pergunta ("É IA? do
// mês: duas versões…"), e o detector não-bold tratava isso como um 2º marcador
// de seção → renderEia rodava 2× (card duplicado).
describe("É IA? não duplica quando o corpo começa com a pergunta (regressão 2606-07)", () => {
  const draftEia = [
    "**ASSUNTO**", "T", "",
    "**É IA? — DESTAQUE DO MÊS**", "",
    "É IA? do mês: duas versões da mesma paisagem — uma é foto, a outra é IA.", "",
  ].join("\n");

  const firstLineStartsEia = (c: string): boolean =>
    c.split("\n")[0].trim().replace(/^\*+|\*+$/g, "").startsWith("É IA?");

  it("splitByLabels: prosa começando com 'É IA?' NÃO abre um 2º chunk de seção", () => {
    assert.equal(sblDirect(draftEia).filter(firstLineStartsEia).length, 1);
  });

  it("draftToEmail: o card É IA? renderiza UMA vez (não duas)", () => {
    const { html } = d2eDirect(draftEia, null, "2606", "urlA", "urlB");
    assert.equal((html.match(/Clique na imagem que foi gerada por IA/g) || []).length, 1);
  });

  it("a forma-seção 'É IA?' (exata, não-bold) segue detectada como label", () => {
    // INTRO seguido de 'É IA?' exato → 2 chunks (INTRO + É IA): fix não quebrou a forma curta.
    const chunks = sblDirect("**INTRO**\ntexto do mês\n\nÉ IA?\ncorpo do card");
    assert.equal(chunks.filter(firstLineStartsEia).length, 1);
  });
});
