/**
 * test/monthly-draft-filter.test.ts (#4482)
 *
 * Cobre a variante Beehiiv do digest mensal (`scripts/lib/mensal/monthly-draft-filter.ts`):
 *   - `isClariceOnlySection`/`filterDraftForApoiadores` removem APRESENTAÇÃO e
 *     CLARICE — * por inteiro, sem tocar as demais seções.
 *   - `stripRecomendacaoDiariaBlock` remove o box colado manualmente sem
 *     label própria, sem afetar o resto do corpo da seção.
 *   - `draftToEmail` (Clarice, perfil default) continua idêntico — regressão
 *     contra a mudança de assinatura em monthly-render.ts (#633).
 *
 * #7121 (260902): `draftToEmailBeehiiv`/`BEEHIIV_UTM_PROFILE` foram removidos
 * do módulo fonte (sem consumidor de runtime — o canal Beehiiv nunca enviou
 * nada ao vivo). O describe que os testava foi removido daqui; a mesma
 * cobertura (dispatch + UTM) viveu em `test/monthly-apoiadores-brevo-render.test.ts` (apagado no #14049; hoje a do Kit vive em `test/monthly-apoiadores-kit-render.test.ts`)
 * contra `draftToEmailApoiadoresBrevo`/`APOIADORES_BREVO_UTM_PROFILE`, o
 * caminho REALMENTE usado (Brevo). `isClariceOnlySection`/`filterDraftForApoiadores`/
 * `stripRecomendacaoDiariaBlock` continuam testados abaixo — são
 * canal-agnósticas e reusadas sem modificação pelo render Brevo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isClariceOnlySection,
  stripRecomendacaoDiariaBlock,
  filterDraftForApoiadores,
} from "../scripts/lib/mensal/monthly-draft-filter.ts";
import { draftToEmail, splitByLabels, normalizeLabel } from "../scripts/lib/mensal/monthly-render.ts";

const RECOMENDACAO_BLOCK = [
  "Recomendação da equipe da Clarice",
  "",
  "Você recebe esta curadoria uma vez por mês. Se quiser mais, a diar.ia.br publica uma edição diária.",
  "",
  "→ [Assinar a edição diária](https://diar.ia.br/?utm_source=clarice)",
].join("\n\n");

describe("#4482 — isClariceOnlySection", () => {
  it("APRESENTAÇÃO (com e sem acento) é Clarice-only", () => {
    assert.equal(isClariceOnlySection("APRESENTAÇÃO"), true);
    assert.equal(isClariceOnlySection("APRESENTACAO"), true);
  });

  it("CLARICE — DIVULGAÇÃO e CLARICE — TUTORIAL são Clarice-only (em-dash)", () => {
    assert.equal(isClariceOnlySection("CLARICE — DIVULGAÇÃO"), true);
    assert.equal(isClariceOnlySection("CLARICE — TUTORIAL"), true);
  });

  // #14758: mesmo casamento do parser (`CLARICE\s*[—–-]`, sem caixa). Desde a
  // PR #14716 o parser abre seção em `CLARICE - TUTORIAL` com hífen; o filtro
  // que só aceitava travessão (#4510) deixava esse box passar.
  it("CLARICE com meia-risca, hífen ASCII ou caixa mista é Clarice-only (#14758)", () => {
    assert.equal(isClariceOnlySection("CLARICE - TUTORIAL"), true);
    assert.equal(isClariceOnlySection("CLARICE – TUTORIAL"), true);
    assert.equal(isClariceOnlySection("CLARICE-TUTORIAL DO MÊS"), true);
    assert.equal(isClariceOnlySection("Clarice - Tutorial"), true);
    assert.equal(isClariceOnlySection("CLARICE - DIVULGAÇÃO"), true);
    assert.equal(isClariceOnlySection("CLARICE NEWS"), false);
  });

  it("seções normais (DESTAQUE, RADAR, USE MELHOR, PARA ENCERRAR) não são Clarice-only", () => {
    assert.equal(isClariceOnlySection("DESTAQUE 1 | ANTHROPIC"), false);
    assert.equal(isClariceOnlySection("RADAR"), false);
    assert.equal(isClariceOnlySection("USE MELHOR"), false);
    assert.equal(isClariceOnlySection("PARA ENCERRAR"), false);
  });

  // #9496: LABORATÓRIO CLARICE é o nome antigo do `CLARICE — TUTORIAL` (ciclos
  // até 2607-08) — o mesmo tutorial do produto com o CTA "Assine agora e ganhe
  // até 63% de desconto". Ficou fora do #4482 só por escopo; com a página web
  // passando pelo mesmo filtro, ele vazaria para o apoiador.
  it("LABORATÓRIO CLARICE (nome antigo do tutorial) é Clarice-only, nas grafias que o parser aceita", () => {
    assert.equal(isClariceOnlySection("LABORATÓRIO CLARICE"), true);
    assert.equal(isClariceOnlySection("LABORATORIO CLARICE"), true);
    // Mesmo casamento de `isSectionLabel` (prefixo, \s+, sem caixa): o que o
    // parser aceita como seção, o filtro precisa cortar.
    assert.equal(isClariceOnlySection("Laboratório  Clarice"), true);
    assert.equal(isClariceOnlySection("LABORATÓRIO CLARICE — PARAFRASEAR"), true);
    assert.equal(isClariceOnlySection("LABORATÓRIO DE AGENTES"), false);
  });
});

describe("#4482 — stripRecomendacaoDiariaBlock", () => {
  it("remove o bloco (título + corpo + CTA) quando presente", () => {
    const body = ["Parágrafo antes.", "", RECOMENDACAO_BLOCK, "", "Parágrafo depois."].join("\n\n");
    const out = stripRecomendacaoDiariaBlock(body);
    assert.doesNotMatch(out, /Recomendação da equipe da Clarice/);
    assert.doesNotMatch(out, /Assinar a edição diária/);
    assert.match(out, /Parágrafo antes\./);
    assert.match(out, /Parágrafo depois\./);
  });

  it("texto sem o bloco volta intacto (fail-soft)", () => {
    const body = "Parágrafo 1.\n\nParágrafo 2.";
    assert.equal(stripRecomendacaoDiariaBlock(body), body);
  });

  it("idempotente — 2ª chamada não remove nada a mais", () => {
    const body = ["Antes.", "", RECOMENDACAO_BLOCK, "", "Depois."].join("\n\n");
    const once = stripRecomendacaoDiariaBlock(body);
    const twice = stripRecomendacaoDiariaBlock(once);
    assert.equal(once, twice);
  });

  it("remove mesmo com corpo de tamanho diferente do snippet original", () => {
    const custom = [
      "Recomendação da equipe da Clarice",
      "",
      "Um corpo bem mais longo, escrito diferente do snippet canônico, com duas frases. E outra frase aqui.",
      "",
      "→ [Assine já](https://diar.ia.br)",
    ].join("\n\n");
    const body = ["Antes.", "", custom, "", "Depois."].join("\n\n");
    const out = stripRecomendacaoDiariaBlock(body);
    assert.doesNotMatch(out, /Recomendação da equipe/);
    assert.doesNotMatch(out, /Assine já/);
    assert.match(out, /Antes\./);
    assert.match(out, /Depois\./);
  });
});

const FULL_DRAFT = [
  "**ASSUNTO (3 OPÇÕES)**",
  "1. Assunto de teste",
  "",
  "**PREVIEW**",
  "",
  "Preview de teste.",
  "",
  "**APRESENTAÇÃO**",
  "",
  "Esta é a newsletter mensal da Clarice, em parceria com a diar.ia.br. Você está recebendo esse e-mail porque se cadastrou na Clarice.",
  "",
  "**INTRO**",
  "",
  "Resumo do mês.",
  "",
  "**DESTAQUE 1 | BRASIL**",
  "",
  "Título do destaque",
  "",
  "Parágrafo com [link de fonte](https://exemplo.com/artigo).",
  "",
  RECOMENDACAO_BLOCK,
  "",
  "O fio condutor:",
  "Síntese do tema.",
  "",
  "**CLARICE — DIVULGAÇÃO**",
  "",
  "**Subtítulo Clarice**",
  "",
  "Conheça o produto.",
  "",
  "→ [Assine grátis](https://diar.ia.br)",
  "",
  "**DESTAQUE 2 | OPENAI**",
  "",
  "Outro título",
  "",
  "Outro parágrafo.",
  "",
  "O fio condutor:",
  "Outra síntese.",
  "",
  "**CLARICE — TUTORIAL**",
  "",
  "**Tutorial**",
  "",
  "Passo a passo.",
  "",
  "**É IA?**",
  "",
  "[...]",
  "",
  "**RADAR**",
  "",
  "[Assine a diária](https://diar.ia.br)",
  "",
  "Descrição do item do radar.",
  "",
  "**PARA ENCERRAR**",
  "",
  "Até o mês que vem, com a diar.ia.br.",
  "",
  "cadastre-se gratuitamente [aqui](https://diar.ia.br).",
].join("\n");

describe("#4482 — filterDraftForApoiadores", () => {
  it("remove APRESENTAÇÃO e as 2 seções CLARICE — * por inteiro", () => {
    const filtered = filterDraftForApoiadores(FULL_DRAFT);
    const labels = splitByLabels(filtered).map((c) => normalizeLabel(c.split("\n")[0]));
    assert.ok(!labels.includes("APRESENTAÇÃO"), labels.join(","));
    assert.ok(!labels.some((l) => l.startsWith("CLARICE —")), labels.join(","));
    // Seções normais preservadas.
    for (const expected of ["ASSUNTO (3 OPÇÕES)", "PREVIEW", "INTRO", "RADAR", "PARA ENCERRAR"]) {
      assert.ok(labels.includes(expected), `faltou "${expected}" — labels: ${labels.join(", ")}`);
    }
    assert.ok(labels.some((l) => l.startsWith("DESTAQUE 1")), labels.join(","));
    assert.ok(labels.some((l) => l.startsWith("DESTAQUE 2")), labels.join(","));
  });

  it("remove o box de recomendação da diária colado dentro do DESTAQUE 1", () => {
    const filtered = filterDraftForApoiadores(FULL_DRAFT);
    assert.doesNotMatch(filtered, /Recomendação da equipe da Clarice/);
  });

  it("preserva o conteúdo real dos destaques (título, parágrafo, fio condutor)", () => {
    const filtered = filterDraftForApoiadores(FULL_DRAFT);
    assert.match(filtered, /Título do destaque/);
    assert.match(filtered, /Síntese do tema\./);
    assert.match(filtered, /Outro título/);
  });

  it("é idempotente (2ª passada não muda nada)", () => {
    const once = filterDraftForApoiadores(FULL_DRAFT);
    const twice = filterDraftForApoiadores(once);
    assert.equal(once, twice);
  });

  // #4510 (achado comment-analyzer, review pré-merge): teste de INTEGRAÇÃO
  // provando o limite real e documentado de `isClariceOnlySection` — um
  // header `CLARICE - DIVULGAÇÃO` (hífen ASCII) NUNCA vira boundary de seção
  // pro parser real (`splitByLabels`/`isSectionLabel`, que só aceita hífen em
  // `CLARICE - TUTORIAL`, #14758), então o conteúdo Clarice-only é absorvido como corpo da seção
  // ANTERIOR e vaza inteiro no email Beehiiv. Ponta a ponta via
  // `filterDraftForApoiadores`, não a função pura isolada.
  it("header CLARICE — DIVULGAÇÃO com hífen ASCII vaza (limite documentado, não é boundary pro parser real)", () => {
    const draftComHifenAscii = [
      "**DESTAQUE 1 | BRASIL**",
      "",
      "Título do destaque",
      "",
      "Parágrafo com [link de fonte](https://exemplo.com/artigo).",
      "",
      "**CLARICE - DIVULGAÇÃO**",
      "",
      "Você se cadastrou na Clarice e por isso recebe também esta oferta exclusiva.",
      "",
      "→ [Assine grátis](https://diar.ia.br)",
      "",
      "**RADAR**",
      "",
      "[Assine a diária](https://diar.ia.br)",
      "",
      "Descrição do item do radar.",
    ].join("\n");

    const filtered = filterDraftForApoiadores(draftComHifenAscii);
    // Continua presente — a garantia de `isClariceOnlySection` é limitada à
    // forma canônica (em-dash); este é o comportamento real, não o desejável.
    assert.match(filtered, /Você se cadastrou na Clarice/);
    assert.match(filtered, /Assine grátis/);
  });

  // #14758: cenário real da issue. Com a PR #14716 o parser abre seção em
  // `CLARICE - TUTORIAL` (hífen); o box tem que sair inteiro, e o D3 anterior
  // e o RADAR seguinte ficam intactos.
  it("CLARICE - TUTORIAL com hífen vira seção e é cortado inteiro (#14758)", () => {
    const draft = [
      "**DESTAQUE 3 | BRASIL**",
      "",
      "Título do D3",
      "",
      "Parágrafo do D3 com [fonte](https://exemplo.com/d3).",
      "",
      "**CLARICE - TUTORIAL**",
      "",
      "Use a Clarice para revisar seu texto. Cupom CLARICE63.",
      "",
      "[Assine agora e ganhe até 63% de desconto](https://clarice.ai)",
      "",
      "**RADAR**",
      "",
      "Descrição do item do radar.",
    ].join("\n");

    // Pré-condição: o parser de fato separa o tutorial em chunk próprio.
    const labels = splitByLabels(draft).map((c) => normalizeLabel(c.trim().split("\n")[0]));
    assert.ok(labels.includes("CLARICE - TUTORIAL"), labels.join(","));

    const filtered = filterDraftForApoiadores(draft);
    assert.doesNotMatch(filtered, /CLARICE - TUTORIAL/);
    assert.doesNotMatch(filtered, /CLARICE63/);
    assert.doesNotMatch(filtered, /63% de desconto/);
    assert.match(filtered, /Parágrafo do D3/);
    assert.match(filtered, /Descrição do item do radar/);
  });
});

describe("#4482 — regressão: draftToEmail (Clarice, perfil default) inalterado", () => {
  it("continua emitindo utm_source=clarice sem passar utmProfile", () => {
    const { html } = draftToEmail(FULL_DRAFT, "Assunto", "2607");
    const plain = html.replace(/&amp;/g, "&");
    assert.match(plain, /utm_source=clarice/);
    assert.doesNotMatch(plain, /utm_source=mensal-beehiiv/);
  });

  it("continua renderizando APRESENTAÇÃO e as seções CLARICE — * (nada removido pro envio Clarice)", () => {
    const { html } = draftToEmail(FULL_DRAFT, "Assunto", "2607");
    assert.match(html, /se cadastrou na/);
    assert.match(html, /Assine grátis/);
    assert.match(html, /Passo a passo/);
  });

  it("#4510: É IA? continua usando merge tag {{ contact.EMAIL }} e brand=clarice (perfil default)", () => {
    const { html } = draftToEmail(FULL_DRAFT, "Assunto", "2607", "https://img/a.jpg", "https://img/b.jpg");
    assert.match(html, /\/vote\/[^\"]+\/A\?email=\{\{ contact\.EMAIL \}\}/);
    const plain = html.replace(/&amp;/g, "&");
    const brands = [...plain.matchAll(/brand=([a-z0-9_-]+)/gi)].map((m) => m[1]);
    assert.ok(brands.length > 0, "nenhum brand emitido — draft de teste sem seção É IA?/leaderboard?");
    for (const b of brands) assert.equal(b, "clarice", `brand inesperado: ${b}`);
  });
});
