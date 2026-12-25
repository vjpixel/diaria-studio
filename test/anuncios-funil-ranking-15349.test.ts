/**
 * test/anuncios-funil-ranking-15349.test.ts (#15349, fatia 2) — funil por
 * produto (régua do VTSD, etapa que trava), ranking de anúncios (Wilson e
 * Poisson a 85%), coleta por anúncio (fakes, nunca rede) e as seções na
 * página com fail-soft. Também a regressão do card neutro sem gasto.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseAnunciosConfig, type AnunciosConfig } from "../scripts/lib/anuncios-produtos-config.ts";
import {
  gravarSnapshot,
  mesclarColeta,
  parseSnapshot,
  type AnuncioLinha,
  type AnunciosSnapshot,
  type ColetaAnuncios,
} from "../scripts/lib/anuncios-snapshot.ts";
import { agregarAcoes, agregarAnunciosMeta, coletarAnuncios, coletarAnunciosMeta, type FontesColeta } from "../scripts/lib/anuncios-coleta.ts";
import { faixaDoCusto, resumirProduto } from "../scripts/lib/anuncios-painel-core.ts";
import { FUNIL_BASE_MINIMA, funilDoProduto, julgarEtapa, montarEtapas, REGUA_VTSD } from "../scripts/lib/anuncios-funil.ts";
import {
  classificarAula,
  classificarPago,
  codigoAnuncio,
  corDoCtr,
  poissonFaixa,
  rankingDoProduto,
  wilson,
} from "../scripts/lib/anuncios-ranking.ts";
import { _resetAnunciosColeta, buildAnunciosPage, secaoFailSoft } from "../scripts/studio-ui/studio-anuncios.ts";

const CONFIG_RAW = {
  conta_meta: "123",
  produtos: [
    {
      id: "conteudo-autentico",
      nome: "Conteúdo Autêntico",
      preco: 97,
      resultado: "venda_hotmart",
      hotmart: { produto_id: 555, ofertas: [] },
      campanhas: { prefixo_nome: "Conteúdo Autêntico" },
      meta_cpr: 50,
      teto_cpr: 97,
      estrutura: "A",
      teste: { inicio: "2026-12-01", orcamento: 1500 },
      acoes_meta: { rolagem: "offsite_conversion.custom.42" },
    },
    {
      id: "aula-delegue",
      nome: "Aula Delegue ao Claude",
      resultado: "inscricao_kit",
      kit: { form_id: 777 },
      campanhas: { prefixo_nome: "Delegue ao Claude" },
      meta_cpr: 3.08,
      teto_cpr: 5,
      estrutura: "B",
      teste: { inicio: "2026-12-08", fim: "2026-12-17", orcamento: 2000, meta_resultados: 650 },
    },
  ],
};

function config(): AnunciosConfig {
  const r = parseAnunciosConfig(CONFIG_RAW);
  assert.ok(r.config);
  return r.config;
}

function anuncio(over: Partial<AnuncioLinha>): AnuncioLinha {
  return {
    anuncioId: "a1",
    nome: "AD01",
    campanhaId: "1",
    campanhaNome: "Conteúdo Autêntico | Vendas",
    status: "ACTIVE",
    miniatura: null,
    gasto: 100,
    impressoes: 2000,
    cliquesLink: 40,
    frequencia: 1.4,
    impressoesPrincipais: 1000,
    cliquesPrincipais: 40,
    acoes: {},
    ...over,
  };
}

/** Snapshot com ações do funil e a seção por anúncio. */
function snapshotCompleto(): AnunciosSnapshot {
  const coleta: ColetaAnuncios = {
    meta: {
      ok: true,
      dados: {
        de: "2026-11-13",
        ate: "2026-12-12",
        linhas: [
          {
            campanhaId: "1",
            campanhaNome: "Conteúdo Autêntico | Vendas",
            dia: "2026-12-10",
            gasto: 300,
            impressoes: 60000,
            cliquesLink: 1500,
            acoes: { landing_page_view: 1000, "offsite_conversion.custom.42": 600, omni_initiated_checkout: 100, initiate_checkout: 100 },
          },
          {
            campanhaId: "2",
            campanhaNome: "Delegue ao Claude | Inscrição",
            dia: "2026-12-11",
            gasto: 300,
            impressoes: 9000,
            cliquesLink: 400,
            acoes: { landing_page_view: 300 },
          },
        ],
      },
    },
    hotmart: {
      ok: true,
      dados: {
        de: "2026-11-13",
        ate: "2026-12-12",
        linhas: [
          { produtoId: 555, oferta: null, dia: "2026-12-10", src: "meta", sck: "AD01", vendas: 30 },
          { produtoId: 555, oferta: null, dia: "2026-12-10", src: "meta", sck: "ad-2", vendas: 20 },
          { produtoId: 555, oferta: null, dia: "2026-12-10", src: "newsletter", sck: "AD01", vendas: 9 },
        ],
      },
    },
    kit: { ok: true, dados: { de: "2026-11-13", ate: "2026-12-12", criterio: "origem-anuncio", linhas: [{ formId: 777, dia: "2026-12-11", inscricoes: 120, organicas: 0 }], equipeDescontada: 0 } },
    anuncios: {
      ok: true,
      dados: {
        de: "2026-11-13",
        ate: "2026-12-12",
        linhas: [
          anuncio({ anuncioId: "a1", nome: "AD01 gancho dor", impressoesPrincipais: 1000, cliquesPrincipais: 40, acoes: { omni_initiated_checkout: 12 } }),
          anuncio({ anuncioId: "a2", nome: "AD02 prova", impressoesPrincipais: 4000, cliquesPrincipais: 120 }),
          anuncio({ anuncioId: "a3", nome: "AD03 fraco", impressoesPrincipais: 3000, cliquesPrincipais: 15 }),
          anuncio({ anuncioId: "a4", nome: "AD04 pausado", status: "PAUSED", impressoesPrincipais: 200, cliquesPrincipais: 4 }),
          anuncio({ anuncioId: "b1", nome: "AD10", campanhaId: "2", campanhaNome: "Delegue ao Claude | Inscrição", gasto: 300, acoes: { "offsite_conversion.fb_pixel_lead": 120, lead: 120 } }),
          anuncio({ anuncioId: "b2", nome: "AD11", campanhaId: "2", campanhaNome: "Delegue ao Claude | Inscrição", gasto: 100, acoes: { lead: 5 } }),
          anuncio({ anuncioId: "b3", nome: "AD12", campanhaId: "2", campanhaNome: "Delegue ao Claude | Inscrição", gasto: 20, acoes: {} }),
        ],
      },
    },
  };
  return mesclarColeta(null, coleta, "2026-12-12T12:41:00Z");
}

// ── estatística ──────────────────────────────────────────────────────────

/** Poisson CDF ingênua (só para k pequeno), independente da implementação. */
function cdfPoisson(k: number, l: number): number {
  let termo = Math.exp(-l);
  let soma = termo;
  for (let i = 1; i <= k; i++) {
    termo *= l / i;
    soma += termo;
  }
  return soma;
}

describe("anuncios-ranking: estatística (#15349)", () => {
  it("wilson a 85%: valor conhecido e casos de borda", () => {
    const f = wilson(50, 1000);
    assert.ok(f);
    assert.ok(Math.abs(f.piso - 0.040977) < 1e-4, String(f.piso));
    assert.ok(Math.abs(f.teto - 0.060886) < 1e-4, String(f.teto));
    assert.equal(wilson(0, 0), null);
    assert.equal(wilson(0, 100)?.piso, 0);
  });

  it("poissonFaixa: intervalo exato de Garwood a 85%", () => {
    const z = poissonFaixa(0);
    assert.equal(z.piso, 0);
    assert.ok(Math.abs(z.teto - -Math.log(0.075)) < 1e-6);
    const f = poissonFaixa(10);
    assert.ok(Math.abs(cdfPoisson(10, f.teto) - 0.075) < 1e-6);
    assert.ok(Math.abs(cdfPoisson(9, f.piso) - 0.925) < 1e-6);
    const g = poissonFaixa(2000);
    assert.ok(g.piso > 1900 && g.piso < 2000 && g.teto > 2000 && g.teto < 2100, JSON.stringify(g));
  });

  it("codigoAnuncio lê ADnn do nome e do sck", () => {
    assert.equal(codigoAnuncio("AD07 - gancho dor"), 7);
    assert.equal(codigoAnuncio("Conteúdo | ad-12"), 12);
    assert.equal(codigoAnuncio("ad3"), 3);
    assert.equal(codigoAnuncio("load5"), null);
    assert.equal(codigoAnuncio("Headline"), null);
    assert.equal(codigoAnuncio(null), null);
  });
});

// ── ranking ──────────────────────────────────────────────────────────────

describe("anuncios-ranking: regras dos grupos (#15349)", () => {
  it("pago: Excelente exige 500 impressões e piso ≥ 1,5%; teto < 1,5% arquiva", () => {
    assert.equal(classificarPago(anuncio({ impressoesPrincipais: 1000, cliquesPrincipais: 40 })).grupo, "excelente");
    const poucas = classificarPago(anuncio({ impressoesPrincipais: 300, cliquesPrincipais: 15 }));
    assert.equal(poucas.grupo, "teste");
    assert.match(poucas.motivo, /menos de 500 impressões/);
    assert.equal(classificarPago(anuncio({ impressoesPrincipais: 2000, cliquesPrincipais: 10 })).grupo, "arquivado");
    assert.equal(classificarPago(anuncio({ impressoesPrincipais: 1000, cliquesPrincipais: 15 })).grupo, "teste");
    assert.equal(classificarPago(anuncio({ impressoesPrincipais: 0, cliquesPrincipais: 0 })).grupo, "teste");
  });

  it("pausado fora de Excelentes vai para Arquivados; Excelente pausado fica", () => {
    const t = classificarPago(anuncio({ status: "ADSET_PAUSED", impressoesPrincipais: 1000, cliquesPrincipais: 15 }));
    assert.equal(t.grupo, "arquivado");
    assert.match(t.motivo, /^pausado/);
    assert.equal(classificarPago(anuncio({ status: "PAUSED", impressoesPrincipais: 1000, cliquesPrincipais: 40 })).grupo, "excelente");
    assert.equal(classificarAula(anuncio({ status: "CAMPAIGN_PAUSED", gasto: 10 }), 2, 5).grupo, "arquivado");
  });

  it("aula: faixa de Poisson do custo contra o limite, arquivar só com R$ 25 gastos", () => {
    assert.equal(classificarAula(anuncio({ gasto: 300 }), 120, 5).grupo, "excelente");
    assert.equal(classificarAula(anuncio({ gasto: 100 }), 5, 5).grupo, "arquivado");
    const pouco = classificarAula(anuncio({ gasto: 20 }), 0, 5);
    assert.equal(pouco.grupo, "teste");
    assert.match(pouco.motivo, /menos de R\$ 25/);
    assert.equal(pouco.faixa?.teto, Number.POSITIVE_INFINITY);
    assert.equal(classificarAula(anuncio({ gasto: 0 }), 0, 5).faixa, null);
    // R$ 4 de custo médio com 10 inscrições: a faixa ainda cruza R$ 5.
    assert.equal(classificarAula(anuncio({ gasto: 40 }), 10, 5).grupo, "teste");
  });

  it("rankingDoProduto pago: grupos, ordem pelo piso do CTR e vendas pelo sck só com src=meta", () => {
    const [pago] = config().produtos;
    const r = rankingDoProduto(pago, snapshotCompleto());
    assert.deepEqual(r.periodo, { de: "2026-11-13", ate: "2026-12-12" });
    // a1 (4% em 1000) e a2 (3% em 4000): a2 tem piso maior? Wilson decide.
    const pisos = r.excelentes.map((a) => a.faixa!.piso);
    assert.deepEqual([...pisos].sort((x, y) => y - x), pisos);
    assert.deepEqual(r.excelentes.map((a) => a.linha.anuncioId).sort(), ["a1", "a2"]);
    assert.deepEqual(r.arquivados.map((a) => a.linha.anuncioId).sort(), ["a3", "a4"]);
    const a1 = r.excelentes.find((a) => a.linha.anuncioId === "a1")!;
    assert.equal(a1.resultados, 30, "a venda com src=newsletter não conta");
    assert.equal(a1.custoPorResultado, 3.33);
    assert.equal(a1.checkouts, 12);
    assert.equal(r.excelentes.find((a) => a.linha.anuncioId === "a2")!.resultados, 20, "sck ad-2 casa com AD02");
    assert.equal(a1.cpm, 50);
    assert.equal(a1.cpc, 2.5);
  });

  it("rankingDoProduto aula: inscrições atribuídas pela Meta, ordem pelo teto do custo", () => {
    const aula = config().produtos[1];
    const r = rankingDoProduto(aula, snapshotCompleto());
    assert.deepEqual(r.excelentes.map((a) => a.linha.anuncioId), ["b1"]);
    assert.equal(r.excelentes[0].resultados, 120, "lê só a 1ª forma do evento, sem somar duplicado");
    assert.deepEqual(r.arquivados.map((a) => a.linha.anuncioId), ["b2"]);
    assert.deepEqual(r.emTeste.map((a) => a.linha.anuncioId), ["b3"]);
  });

  it("aula sem nenhuma inscrição atribuída pela Meta: não arquiva por custo (#15349)", () => {
    const aula = config().produtos[1];
    const s = snapshotCompleto();
    s.anuncios.dados!.linhas = s.anuncios.dados!.linhas.map((l) => (l.campanhaId === "2" ? { ...l, acoes: {} } : l));
    const r = rankingDoProduto(aula, s);
    assert.deepEqual(r.arquivados, []);
    assert.deepEqual(r.excelentes, []);
    assert.deepEqual(r.emTeste.map((a) => a.linha.anuncioId).sort(), ["b1", "b2", "b3"]);
    assert.ok(r.emTeste.some((a) => /sem atribuição/.test(a.motivo)));
    assert.match(r.avisos.join(), /acoes_meta\.resultado/);
    assert.equal(classificarAula(anuncio({ gasto: 100 }), 0, 5, true).grupo, "teste");
    assert.equal(classificarAula(anuncio({ gasto: 100 }), 0, 5).grupo, "arquivado");
  });

  it("mesmo ADnn em dois anúncios divide as vendas do sck e avisa (#15349)", () => {
    const [pago] = config().produtos;
    const s = snapshotCompleto();
    s.anuncios.dados!.linhas.push(anuncio({ anuncioId: "a9", nome: "AD01 cópia", impressoesPrincipais: 1000, cliquesPrincipais: 40 }));
    const r = rankingDoProduto(pago, s);
    const todos = [...r.excelentes, ...r.emTeste, ...r.arquivados];
    assert.equal(todos.find((a) => a.linha.anuncioId === "a1")!.resultados, 15);
    assert.equal(todos.find((a) => a.linha.anuncioId === "a9")!.resultados, 15);
    assert.match(r.avisos.join(), /sck compartilhado: AD01 está em 2 anúncios/);
  });

  it("sem a seção por anúncio o ranking avisa e não inventa grupos", () => {
    const s = snapshotCompleto();
    s.anuncios = { dados: null, coletadoEm: null, tentativaEm: "2026-12-12T13:00:00Z", erro: "Meta: HTTP 500" };
    const r = rankingDoProduto(config().produtos[0], s);
    assert.equal(r.excelentes.length + r.emTeste.length + r.arquivados.length, 0);
    assert.match(r.avisos.join(), /sem dado por anúncio/);
  });

  it("corDoCtr", () => {
    assert.equal(corDoCtr(0.005), "ruim");
    assert.equal(corDoCtr(0.012), "atencao");
    assert.equal(corDoCtr(0.02), "bom");
    assert.equal(corDoCtr(null), "sem-dado");
  });
});

// ── funil ────────────────────────────────────────────────────────────────

describe("anuncios-funil (#15349)", () => {
  it("julgarEtapa: abaixo, ok, acima, volume baixo e sem régua", () => {
    const r = REGUA_VTSD.checkout!;
    assert.deepEqual(julgarEtapa(100, 1000, r), { taxaRegua: 0.1, realizadoVsPlano: 0.5, situacao: "abaixo" });
    assert.equal(julgarEtapa(250, 1000, r).situacao, "ok");
    assert.equal(julgarEtapa(100, 1000, REGUA_VTSD.compra!).situacao, "acima");
    assert.equal(julgarEtapa(1, FUNIL_BASE_MINIMA - 1, r).situacao, "volume-baixo");
    assert.equal(julgarEtapa(5, 10, null).situacao, "sem-regua");
    assert.equal(julgarEtapa(null, 10, r).situacao, "sem-dado");
  });

  it("montarEtapas: a trava é a etapa com o pior realizado/plano, pelas taxas", () => {
    const { etapas, trava } = montarEtapas([
      { id: "impressoes", valor: 60000 },
      { id: "cliques", valor: 1500 },
      { id: "pagina", valor: 1000 },
      { id: "rolagem", valor: null, semValor: "sem medição" },
      { id: "checkout", valor: 100 },
      { id: "compra", valor: 50 },
    ]);
    assert.equal(trava?.etapa, "checkout");
    assert.match(trava!.leitura, /muitas visitas e pouco checkout: copy e promessa da página/);
    const porId = Object.fromEntries(etapas.map((e) => [e.id, e]));
    assert.equal(porId.cliques.taxa, 0.025);
    assert.equal(porId.checkout.taxa, 0.1, "a taxa pula a etapa sem medição");
    assert.equal(porId.compra.taxa, 0.5);
    assert.equal(porId.compra.taxaRegua, 0.05, "compra é medida sobre a página carregada");
    assert.equal(porId.compra.situacao, "ok");
    assert.equal(porId.pagina.situacao, "ok");
  });

  it("montarEtapas: volume baixo nunca vira trava", () => {
    const { trava } = montarEtapas([
      { id: "cliques", valor: 20 },
      { id: "pagina", valor: 2 },
    ]);
    assert.equal(trava, null);
  });

  it("funilDoProduto pago a partir do snapshot: rolagem configurada, checkout sem duplicar formas do evento", () => {
    const f = funilDoProduto(config().produtos[0], snapshotCompleto(), "7d", "2026-12-12");
    assert.deepEqual(
      f.etapas.map((e) => [e.id, e.valor]),
      [
        ["impressoes", 60000],
        ["cliques", 1500],
        ["pagina", 1000],
        ["rolagem", 600],
        ["checkout", 100],
        ["compra", 50],
      ],
    );
    assert.equal(f.trava?.etapa, "checkout");
  });

  it("funilDoProduto aula: inscrição do Kit e grupo do WhatsApp sem medição; rolagem sem configuração", () => {
    const f = funilDoProduto(config().produtos[1], snapshotCompleto(), "teste", "2026-12-12");
    const porId = Object.fromEntries(f.etapas.map((e) => [e.id, e]));
    assert.equal(porId.inscricao.valor, 120);
    assert.equal(porId.grupo.valor, null);
    assert.match(porId.grupo.semValor!, /sem medição/);
    assert.match(porId.rolagem.semValor!, /acoes_meta\.rolagem/);
    assert.equal(porId.pagina.situacao, "ok");
  });

  it("snapshot antigo (sem ações) mostra 'sem dado' nas etapas de ação, nunca zero", () => {
    const s = snapshotCompleto();
    for (const l of s.meta.dados!.linhas) delete l.acoes;
    const f = funilDoProduto(config().produtos[0], s, "7d", "2026-12-12");
    const pagina = f.etapas.find((e) => e.id === "pagina")!;
    assert.equal(pagina.valor, null);
    assert.match(pagina.semValor!, /Atualizar agora/);
    assert.equal(f.etapas.find((e) => e.id === "cliques")!.valor, 1500);
  });
});

// ── P3 da fatia 1: produto sem gasto é neutro ────────────────────────────

describe("faixa neutra sem gasto (#15349, regressão)", () => {
  it("faixaDoCusto sem gasto no período é 'sem-gasto', nunca 'dentro'", () => {
    assert.equal(faixaDoCusto(0, 0, 50, 97), "sem-gasto");
    assert.equal(faixaDoCusto(0, 3, 50, 97), "sem-gasto");
    assert.equal(faixaDoCusto(0, 0, null, null), "sem-gasto");
    assert.equal(faixaDoCusto(30, 0, 50, 97), "dentro");
  });

  it("resumirProduto num dia sem campanha nem venda sai neutro", () => {
    const r = resumirProduto(config().produtos[0], snapshotCompleto(), "hoje", "2026-12-12");
    assert.equal(r.gasto, 0);
    assert.equal(r.resultados, 0);
    assert.equal(r.faixa, "sem-gasto");
  });
});

// ── coleta por anúncio ───────────────────────────────────────────────────

describe("anuncios-coleta por anúncio (#15349)", () => {
  it("agregarAcoes guarda só os tipos do funil, as conversões personalizadas e os extras", () => {
    assert.deepEqual(
      agregarAcoes(
        [
          { action_type: "landing_page_view", value: "10" },
          { action_type: "post_engagement", value: "99" },
          { action_type: "offsite_conversion.custom.7", value: "3" },
          { action_type: "meu_evento", value: 2 },
        ],
        new Set(["meu_evento"]),
      ),
      { landing_page_view: 10, "offsite_conversion.custom.7": 3, meu_evento: 2 },
    );
    assert.equal(agregarAcoes(undefined), null);
  });

  it("agregarAnunciosMeta soma só os posicionamentos principais e junta status e miniatura https", () => {
    const linhas = agregarAnunciosMeta(
      [{ ad_id: "9", ad_name: "AD09", campaign_id: "1", campaign_name: "C", spend: "50", impressions: "3000", inline_link_clicks: "60", frequency: "1.8", actions: [{ action_type: "initiate_checkout", value: "4" }] }],
      [
        { ad_id: "9", publisher_platform: "instagram", platform_position: "feed", impressions: "1000", inline_link_clicks: "30" },
        { ad_id: "9", publisher_platform: "facebook", platform_position: "feed", impressions: "500", inline_link_clicks: "10" },
        { ad_id: "9", publisher_platform: "audience_network", platform_position: "classic", impressions: "1500", inline_link_clicks: "20" },
      ],
      [
        { id: "9", effective_status: "ACTIVE", creative: { thumbnail_url: "https://cdn.example/t.jpg" } },
        { id: "8", effective_status: "PAUSED", creative: { thumbnail_url: "http://inseguro/x.jpg" } },
      ],
    );
    assert.deepEqual(linhas, [
      {
        anuncioId: "9",
        nome: "AD09",
        campanhaId: "1",
        campanhaNome: "C",
        status: "ACTIVE",
        miniatura: "https://cdn.example/t.jpg",
        gasto: 50,
        impressoes: 3000,
        cliquesLink: 60,
        frequencia: 1.8,
        impressoesPrincipais: 1500,
        cliquesPrincipais: 40,
        acoes: { initiate_checkout: 4 },
      },
    ]);
  });

  it("coletarAnunciosMeta: três leituras, token só no header; falha dela não derruba a seção por campanha", async () => {
    const urls: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      urls.push(url);
      assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer SEGREDO");
      if (url.includes("level=ad")) return new Response(JSON.stringify({ error: { message: "rate limit SEGREDO" } }), { status: 400 });
      return new Response(JSON.stringify({ data: [{ campaign_id: "1", campaign_name: "Conteúdo Autêntico", date_start: "2026-12-12", spend: "1", actions: [{ action_type: "landing_page_view", value: "5" }] }] }), { status: 200 });
    };
    const fontes: FontesColeta = {
      meta: { fetchImpl, accessToken: "SEGREDO", contaId: "123", apiBase: "https://graph.example/v21.0" },
      hotmart: { indisponivel: "x" },
      kit: { indisponivel: "y" },
    };
    const c = await coletarAnuncios(config(), fontes, new Date("2026-12-12T15:00:00Z"));
    assert.ok(c.meta.ok);
    assert.deepEqual(c.meta.dados.linhas[0].acoes, { landing_page_view: 5 });
    assert.ok(c.anuncios && !c.anuncios.ok);
    assert.ok(!c.anuncios.ok && /HTTP 400/.test(c.anuncios.erro) && !c.anuncios.erro.includes("SEGREDO"));
    assert.ok(urls.every((u) => !u.includes("SEGREDO")));
    assert.ok(urls.some((u) => /fields=campaign_id,campaign_name,spend,impressions,inline_link_clicks,actions/.test(u)));

    const tudoOk = async (url: string) => {
      if (url.includes("/ads?")) return new Response(JSON.stringify({ data: [{ id: "9", effective_status: "PAUSED" }] }));
      if (url.includes("breakdowns=publisher_platform,platform_position")) {
        return new Response(JSON.stringify({ data: [{ ad_id: "9", publisher_platform: "instagram", platform_position: "instagram_reels", impressions: "100", inline_link_clicks: "3" }] }));
      }
      return new Response(JSON.stringify({ data: [{ ad_id: "9", ad_name: "AD09", campaign_id: "1", campaign_name: "C", spend: "5", impressions: "100" }] }));
    };
    const r = await coletarAnunciosMeta({ fetchImpl: tudoOk, accessToken: "T", contaId: "1", apiBase: "https://g.example" }, { de: "2026-12-01", ate: "2026-12-12" });
    assert.ok(r.ok);
    assert.equal(r.dados.linhas[0].status, "PAUSED");
    assert.equal(r.dados.linhas[0].impressoesPrincipais, 100);
  });

  it("#16949: 200 sem `data` é erro, nunca zero linhas; `data: []` segue válido", async () => {
    // Fonte do formato: resposta real da Graph API (25/12/2026), lista vazia = `{"data":[]}`; `{}` é o caso hipotético sem `data`.
    const fonte = (corpo: unknown) => ({ fetchImpl: async () => new Response(JSON.stringify(corpo)), accessToken: "T", contaId: "1", apiBase: "https://g.example" });
    const periodo = { de: "2026-12-01", ate: "2026-12-12" };
    const semData = await coletarAnunciosMeta(fonte({}), periodo);
    assert.ok(!semData.ok && /sem `data`/.test(semData.erro));
    const vazio = await coletarAnunciosMeta(fonte({ data: [] }), periodo);
    assert.ok(vazio.ok && vazio.dados.linhas.length === 0);
  });

  it("snapshot: seção por anúncio faz ida e volta; snapshot antigo sem ela vira seção vazia", () => {
    const s = snapshotCompleto();
    assert.deepEqual(parseSnapshot(JSON.parse(JSON.stringify(s))), s);
    const antigo = JSON.parse(JSON.stringify(s));
    delete antigo.anuncios;
    assert.deepEqual(parseSnapshot(antigo)?.anuncios, { dados: null, coletadoEm: null, tentativaEm: null, erro: null });
    // Coleta sem a fonte por anúncio preserva a seção anterior.
    const m = mesclarColeta(s, { meta: { ok: false, erro: "x" }, hotmart: { ok: false, erro: "y" }, kit: { ok: false, erro: "z" } }, "2026-12-12T20:00:00Z");
    assert.equal(m.anuncios, s.anuncios);
  });
});

// ── página ───────────────────────────────────────────────────────────────

describe("página: funil e ranking com fail-soft por seção (#15349)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "anuncios-f2-"));
    _resetAnunciosColeta();
    mkdirSync(join(root, "data", "anuncios"), { recursive: true });
    writeFileSync(join(root, "data", "anuncios", "produtos.json"), JSON.stringify(CONFIG_RAW));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const nuncaChamar = (): FontesColeta => {
    throw new Error("abrir o painel não pode coletar");
  };

  it("renderiza o funil com a trava e o ranking em três grupos", async () => {
    gravarSnapshot(root, snapshotCompleto());
    const html = await buildAnunciosPage({ rootDir: root, fontes: nuncaChamar, agora: new Date("2026-12-12T15:00:00Z") });
    assert.match(html, /id="an-funil"/);
    assert.match(html, /<tr class="an-etapa-abaixo an-trava" data-etapa="checkout">/);
    assert.match(html, /Etapa que trava: Checkout\.<\/strong> muitas visitas e pouco checkout: copy e promessa da página/);
    assert.match(html, /id="an-ranking"/);
    assert.match(html, /data-grupo="excelente"><h4>Excelentes \(2\)/);
    assert.match(html, /data-grupo="arquivado"><h4>Arquivados \(2\)/);
    assert.match(html, /data-anuncio="a1"/);
  });

  it("seção por anúncio com falha: aviso só no ranking, o funil segue", async () => {
    const s = snapshotCompleto();
    s.anuncios = { dados: null, coletadoEm: null, tentativaEm: "2026-12-12T13:00:00Z", erro: "Meta: HTTP 500 (boom)" };
    gravarSnapshot(root, s);
    const html = await buildAnunciosPage({ rootDir: root, fontes: nuncaChamar, agora: new Date("2026-12-12T15:00:00Z") });
    const ranking = html.slice(html.indexOf('id="an-ranking"'));
    const funil = html.slice(html.indexOf('id="an-funil"'), html.indexOf('id="an-ranking"'));
    assert.match(ranking, /anúncios da Meta: a última coleta em 12\/12 às 10h00 falhou \(Meta: HTTP 500 \(boom\)\)/);
    assert.match(ranking, /sem dado por anúncio da Meta/);
    assert.doesNotMatch(funil, /HTTP 500/);
    assert.match(funil, /data-etapa="checkout"/);
  });

  it("secaoFailSoft: exceção ao montar vira aviso na própria seção", () => {
    const html = secaoFailSoft("x", "Seção X", () => {
      throw new Error("quebrou <aqui>");
    });
    assert.match(html, /<section class="panel an-secao" id="x"><h2>Seção X<\/h2>/);
    assert.match(html, /Esta seção falhou ao montar \(quebrou &lt;aqui&gt;\); as outras seguem/);
    assert.equal(secaoFailSoft("y", "Y", () => "<p>ok</p>"), `<section class="panel an-secao" id="y"><h2>Y</h2><p>ok</p></section>`);
  });

  it("card de produto sem gasto no período sai neutro, não verde", async () => {
    gravarSnapshot(root, snapshotCompleto());
    const html = await buildAnunciosPage({ rootDir: root, periodo: "hoje", fontes: nuncaChamar, agora: new Date("2026-12-12T15:00:00Z") });
    assert.match(html, /an-card an-faixa-sem-gasto" data-produto="conteudo-autentico"/);
    assert.match(html, /sem gasto no período/);
  });
});
