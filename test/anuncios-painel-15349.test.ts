/**
 * test/anuncios-painel-15349.test.ts (#15349) — painel de anúncios dos
 * produtos (`/painel/anuncios`): configuração, snapshot com fail-soft por
 * seção, coleta (fakes, nunca rede), núcleo puro e a página montada.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { campanhaDoProduto, loadAnunciosConfig, parseAnunciosConfig, type AnunciosConfig } from "../scripts/lib/anuncios-produtos-config.ts";
import {
  gravarSnapshot,
  lerSnapshot,
  mesclarColeta,
  parseSnapshot,
  snapshotVazio,
  type AnunciosSnapshot,
  type ColetaAnuncios,
} from "../scripts/lib/anuncios-snapshot.ts";
import {
  agregarInscricoes,
  agregarInsightsMeta,
  agregarVendas,
  coletarAnuncios,
  coletarMeta,
  periodoDeColeta,
  semToken,
  type FontesColeta,
} from "../scripts/lib/anuncios-coleta.ts";
import {
  classificarSrc,
  faixaDoCusto,
  fmtDiaHoraBrt,
  linhaDeFrescor,
  parsePeriodoId,
  progressoDoTeste,
  resolverPeriodo,
  resumirProduto,
} from "../scripts/lib/anuncios-painel-core.ts";
import { _resetAnunciosColeta, buildAnunciosPage } from "../scripts/studio-ui/studio-anuncios.ts";
import type { VendaRecord } from "../scripts/lib/shared/hotmart-vendas.ts";

const CONFIG_RAW = {
  conta_meta: "act_123",
  produtos: [
    {
      id: "conteudo-autentico",
      nome: "Conteúdo Autêntico",
      preco: 97,
      resultado: "venda_hotmart",
      hotmart: { produto_id: 555, ofertas: [] },
      campanhas: { prefixo_nome: "Conteúdo Autêntico", excluir: ["999"] },
      meta_cpr: 50,
      teto_cpr: 97,
      estrutura: "A",
      teste: { inicio: "2026-12-01", orcamento: 1500 },
    },
    {
      id: "aula-delegue",
      nome: "Aula Delegue ao Claude",
      resultado: "inscricao_kit",
      kit: { form_id: 777, tag_equipe_id: 888 },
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

function venda(over: Partial<VendaRecord>): VendaRecord {
  return {
    v: 1,
    evento: "aprovada",
    evento_id: "e",
    transacao: "T1",
    criado_em: "2026-12-10T12:00:00Z",
    criado_em_origem: "hotmart",
    dia: "2026-12-10",
    produto_id: 555,
    oferta: null,
    valor_liquido: 80,
    moeda_liquido: "BRL",
    valor_bruto: 97,
    moeda_bruto: "BRL",
    email_hash: null,
    src: "meta",
    sck: "AD01",
    afiliado: false,
    ...over,
  } as VendaRecord;
}

function snapshotFixture(): AnunciosSnapshot {
  const coleta: ColetaAnuncios = {
    meta: {
      ok: true,
      dados: {
        de: "2026-11-13",
        ate: "2026-12-12",
        linhas: [
          { campanhaId: "1", campanhaNome: "Conteúdo Autêntico | Vendas", dia: "2026-12-10", gasto: 60, impressoes: 5000, cliquesLink: 80 },
          { campanhaId: "1", campanhaNome: "Conteúdo Autêntico | Vendas", dia: "2026-12-12", gasto: 40, impressoes: 3000, cliquesLink: 50 },
          { campanhaId: "999", campanhaNome: "Conteúdo Autêntico | excluída", dia: "2026-12-12", gasto: 500, impressoes: 1, cliquesLink: 1 },
          { campanhaId: "2", campanhaNome: "delegue ao claude | Inscrição", dia: "2026-12-11", gasto: 300, impressoes: 9000, cliquesLink: 400 },
        ],
      },
    },
    hotmart: {
      ok: true,
      dados: {
        de: "2026-11-13",
        ate: "2026-12-12",
        linhas: [
          { produtoId: 555, oferta: null, dia: "2026-12-10", src: "meta", sck: "AD01", vendas: 2 },
          { produtoId: 555, oferta: null, dia: "2026-12-11", src: "newsletter", sck: null, vendas: 3 },
          { produtoId: 555, oferta: null, dia: "2026-12-11", src: "linkedin&amp;utm_medium=x", sck: null, vendas: 1 },
        ],
      },
    },
    kit: {
      ok: true,
      dados: { de: "2026-11-13", ate: "2026-12-12", criterio: "origem-anuncio", linhas: [{ formId: 777, dia: "2026-12-11", inscricoes: 120, organicas: 0 }], equipeDescontada: 2 },
    },
  };
  return mesclarColeta(null, coleta, "2026-12-12T12:41:00Z");
}

// ── configuração ─────────────────────────────────────────────────────────

describe("anuncios-produtos-config (#15349)", () => {
  it("aceita o formato aprovado e tira o prefixo act_ da conta", () => {
    const r = parseAnunciosConfig(CONFIG_RAW);
    assert.deepEqual(r.avisos, []);
    assert.equal(r.config?.contaMeta, "123");
    assert.equal(r.config?.produtos.length, 2);
    assert.equal(r.config?.produtos[1].kit?.tagEquipeId, 888);
    assert.equal(r.config?.produtos[1].teste?.metaResultados, 650);
  });

  it("descarta só o produto inválido, com aviso, e mantém os outros", () => {
    const raw = {
      produtos: [
        CONFIG_RAW.produtos[0],
        { id: "sem-form", nome: "X", resultado: "inscricao_kit", kit: {}, campanhas: { prefixo_nome: "X" } },
        { ...CONFIG_RAW.produtos[0] },
        { id: "sem-campanha", nome: "Y", resultado: "venda_hotmart", hotmart: { produto_id: 1 } },
      ],
    };
    const r = parseAnunciosConfig(raw);
    assert.deepEqual(r.config?.produtos.map((p) => p.id), ["conteudo-autentico"]);
    assert.equal(r.avisos.length, 3);
    assert.match(r.avisos.join("\n"), /kit\.form_id/);
    assert.match(r.avisos.join("\n"), /repetido/);
    assert.match(r.avisos.join("\n"), /prefixo_nome ou campanhas\.incluir/);
  });

  it("topo malformado vira config null com aviso, nunca exceção", () => {
    assert.equal(parseAnunciosConfig([]).config, null);
    assert.equal(parseAnunciosConfig({ produtos: "x" }).config, null);
  });

  it("arquivo ausente ou JSON quebrado é fail-soft", () => {
    const root = mkdtempSync(join(tmpdir(), "anuncios-cfg-"));
    try {
      const ausente = loadAnunciosConfig(root);
      assert.equal(ausente.config, null);
      assert.match(ausente.avisos[0], /configuração ausente/);
      mkdirSync(join(root, "data", "anuncios"), { recursive: true });
      writeFileSync(join(root, "data", "anuncios", "produtos.json"), "{ quebrado");
      const quebrado = loadAnunciosConfig(root);
      assert.equal(quebrado.config, null);
      assert.match(quebrado.avisos[0], /falha ao ler/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("campanhaDoProduto: prefixo sem diferenciar maiúsculas, exclusão vence, inclusão por id", () => {
    const [ca, aula] = config().produtos;
    assert.equal(campanhaDoProduto(ca, { id: "1", nome: "conteúdo autêntico | vendas" }), true);
    assert.equal(campanhaDoProduto(ca, { id: "999", nome: "Conteúdo Autêntico | x" }), false);
    assert.equal(campanhaDoProduto(aula, { id: "3", nome: "Outra campanha" }), false);
    const comIncluir = { campanhas: { prefixoNome: null, incluir: ["42"], excluir: [] } };
    assert.equal(campanhaDoProduto(comIncluir, { id: "42", nome: "qualquer" }), true);
  });
});

// ── snapshot ─────────────────────────────────────────────────────────────

describe("anuncios-snapshot (#15349)", () => {
  it("falha numa fonte preserva o último dado bom dela e registra o erro", () => {
    const primeiro = snapshotFixture();
    const segunda: ColetaAnuncios = {
      meta: { ok: false, erro: "Meta: HTTP 500 (boom)" },
      hotmart: { ok: true, dados: { de: "2026-12-01", ate: "2026-12-12", linhas: [] } },
      kit: { ok: false, erro: "Kit: timeout" },
    };
    const s = mesclarColeta(primeiro, segunda, "2026-12-12T20:00:00Z");
    assert.equal(s.meta.dados, primeiro.meta.dados);
    assert.equal(s.meta.coletadoEm, "2026-12-12T12:41:00Z");
    assert.equal(s.meta.tentativaEm, "2026-12-12T20:00:00Z");
    assert.equal(s.meta.erro, "Meta: HTTP 500 (boom)");
    assert.equal(s.hotmart.coletadoEm, "2026-12-12T20:00:00Z");
    assert.equal(s.hotmart.erro, null);
    assert.deepEqual(s.hotmart.dados?.linhas, []);
    assert.equal(s.kit.dados, primeiro.kit.dados);
  });

  it("parseSnapshot descarta linha malformada e recusa versão desconhecida", () => {
    const raw = JSON.parse(JSON.stringify(snapshotFixture()));
    raw.meta.dados.linhas.push({ campanhaId: 1, dia: "ontem" });
    const s = parseSnapshot(raw);
    assert.equal(s?.meta.dados?.linhas.length, 4);
    assert.equal(parseSnapshot({ ...raw, v: 2 }), null);
    assert.deepEqual(parseSnapshot({ v: 1 }), snapshotVazio());
  });

  it("gravarSnapshot e lerSnapshot fazem o caminho de ida e volta", () => {
    const root = mkdtempSync(join(tmpdir(), "anuncios-snap-"));
    try {
      assert.deepEqual(lerSnapshot(root), { snapshot: null, aviso: null });
      gravarSnapshot(root, snapshotFixture());
      assert.deepEqual(lerSnapshot(root).snapshot, snapshotFixture());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── coleta ───────────────────────────────────────────────────────────────

describe("anuncios-coleta (#15349)", () => {
  it("agregarVendas conta aprovadas, tira reembolso/chargeback e fica no período", () => {
    const linhas = agregarVendas(
      [
        venda({ transacao: "A" }),
        venda({ transacao: "B", src: "Meta" }),
        venda({ transacao: "C" }),
        venda({ transacao: "C", evento: "reembolsada" }),
        venda({ transacao: "D", evento: "chargeback" }),
        venda({ transacao: "E", dia: "2026-11-01" }),
        venda({ transacao: "F", src: null, sck: null }),
      ],
      { de: "2026-12-01", ate: "2026-12-12" },
    );
    assert.deepEqual(
      linhas.map((l) => [l.src, l.sck, l.vendas]),
      [
        ["meta", "AD01", 2],
        [null, null, 1],
      ],
    );
  });

  it("agregarInscricoes desconta a equipe e agrupa por dia de Brasília", () => {
    const meta = { referrer_utm_parameters: { source: "meta", medium: "paid" } };
    const r = agregarInscricoes(
      777,
      [
        { email_address: "a@x.com", added_at: "2026-12-11T02:30:00Z", ...meta }, // 10/12 23h30 em Brasília
        { email_address: "b@x.com", added_at: "2026-12-11T15:00:00Z", ...meta },
        { email_address: "Equipe@X.com", added_at: "2026-12-11T15:00:00Z", ...meta },
        { email_address: "c@x.com", created_at: "2026-12-11T16:00:00Z", ...meta },
        { email_address: "d@x.com", added_at: "2026-10-01T16:00:00Z", ...meta },
      ],
      { emails: new Set(["equipe@x.com"]), ids: new Set() },
      { de: "2026-12-01", ate: "2026-12-12" },
    );
    assert.deepEqual(r.linhas, [
      { formId: 777, dia: "2026-12-10", inscricoes: 1, organicas: 0 },
      { formId: 777, dia: "2026-12-11", inscricoes: 2, organicas: 0 },
    ]);
    assert.equal(r.equipeDescontada, 1);
  });

  it("agregarInsightsMeta converte strings da Graph API e pula linha sem campanha/dia", () => {
    const l = agregarInsightsMeta([
      { campaign_id: "1", campaign_name: "C", date_start: "2026-12-10", spend: "12.34", impressions: "100", inline_link_clicks: "7" },
      { campaign_name: "sem id", date_start: "2026-12-10" },
    ]);
    assert.deepEqual(l, [{ campanhaId: "1", campanhaNome: "C", dia: "2026-12-10", gasto: 12.34, impressoes: 100, cliquesLink: 7 }]);
  });

  it("coletarMeta pagina, manda o token no header e nunca na URL", async () => {
    const urls: string[] = [];
    const auths: string[] = [];
    const respostas = [
      { data: [{ campaign_id: "1", campaign_name: "C", date_start: "2026-12-10", spend: "1" }], paging: { next: "https://graph.example/next" } },
      { data: [{ campaign_id: "1", campaign_name: "C", date_start: "2026-12-11", spend: "2" }] },
    ];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      urls.push(url);
      auths.push(String((init?.headers as Record<string, string>).Authorization));
      return new Response(JSON.stringify(respostas.shift()), { status: 200 });
    };
    const r = await coletarMeta({ fetchImpl, accessToken: "SEGREDO", contaId: "123", apiBase: "https://graph.example/v21.0" }, { de: "2026-12-01", ate: "2026-12-12" });
    assert.ok(r.ok);
    assert.equal(r.dados.linhas.length, 2);
    assert.match(urls[0], /act_123\/insights\?level=campaign&time_increment=1/);
    assert.ok(urls.every((u) => !u.includes("SEGREDO")));
    assert.deepEqual(auths, ["Bearer SEGREDO", "Bearer SEGREDO"]);
  });

  it("coletarMeta devolve erro legível sem token quando a Graph API recusa", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ error: { message: "token ABC123 expired" } }), { status: 400 });
    const r = await coletarMeta({ fetchImpl, accessToken: "ABC123", contaId: "1" }, { de: "2026-12-01", ate: "2026-12-02" });
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.erro.includes("HTTP 400") && !r.erro.includes("ABC123"));
    assert.equal(semToken("a ABC b ABC", "ABC"), "a *** b ***");
  });

  it("coletarAnuncios: uma fonte lançando não derruba as outras", async () => {
    const fontes: FontesColeta = {
      meta: { indisponivel: "META_ADS_ACCESS_TOKEN ausente" },
      hotmart: {
        buscarJanela: async () => {
          throw new Error("HTTP 503");
        },
      },
      kit: {
        listarFormulario: async () => [{ email_address: "a@x.com", added_at: "2026-12-11T15:00:00Z", referrer_utm_parameters: { source: "instagram", medium: "paid" } }],
        listarEmailsDaTag: async () => [],
      },
    };
    const c = await coletarAnuncios(config(), fontes, new Date("2026-12-12T15:00:00Z"));
    assert.deepEqual(c.meta, { ok: false, erro: "META_ADS_ACCESS_TOKEN ausente" });
    assert.equal(c.hotmart.ok, false);
    assert.ok(!c.hotmart.ok && /Hotmart: HTTP 503/.test(c.hotmart.erro));
    assert.ok(c.kit.ok && c.kit.dados.linhas[0].inscricoes === 1);
  });

  it("periodoDeColeta começa no teste mais antigo, com teto de 90 dias", () => {
    assert.deepEqual(periodoDeColeta(config(), "2026-12-12"), { de: "2026-11-13", ate: "2026-12-12" });
    const antigo = config();
    antigo.produtos[0].teste = { inicio: "2025-01-01", fim: null, orcamento: null, metaResultados: null };
    assert.deepEqual(periodoDeColeta(antigo, "2026-12-12"), { de: "2026-09-14", ate: "2026-12-12" });
  });
});

// ── núcleo puro ──────────────────────────────────────────────────────────

describe("anuncios-painel-core (#15349)", () => {
  it("classificarSrc: Meta, newsletter, LinkedIn com &amp; quebrado, sem origem", () => {
    assert.deepEqual(classificarSrc("Meta"), { origem: "meta", quebrado: false });
    assert.deepEqual(classificarSrc("instagram"), { origem: "meta", quebrado: false });
    assert.deepEqual(classificarSrc("newsletter"), { origem: "newsletter", quebrado: false });
    assert.deepEqual(classificarSrc("linkedin&amp;utm_medium=social"), { origem: "linkedin", quebrado: true });
    assert.deepEqual(classificarSrc(null), { origem: "sem_origem", quebrado: false });
    assert.deepEqual(classificarSrc("youtube"), { origem: "outros", quebrado: false });
  });

  it("faixaDoCusto: dentro, acima, teto, e gasto sem resultado contra o teto", () => {
    assert.equal(faixaDoCusto(100, 2, 50, 97), "dentro");
    assert.equal(faixaDoCusto(120, 2, 50, 97), "acima");
    assert.equal(faixaDoCusto(200, 2, 50, 97), "teto");
    assert.equal(faixaDoCusto(30, 0, 50, 97), "dentro");
    assert.equal(faixaDoCusto(98, 0, 50, 97), "teto");
    assert.equal(faixaDoCusto(null, 2, 50, 97), "sem-dado");
    assert.equal(faixaDoCusto(10, 1, null, null), "sem-meta");
  });

  it("resolverPeriodo e parsePeriodoId", () => {
    const [ca, aula] = config().produtos;
    assert.deepEqual(resolverPeriodo("7d", ca, "2026-12-12"), { de: "2026-12-06", ate: "2026-12-12" });
    assert.deepEqual(resolverPeriodo("teste", aula, "2026-12-20"), { de: "2026-12-08", ate: "2026-12-17" });
    assert.equal(resolverPeriodo("teste", { teste: null }, "2026-12-12"), null);
    assert.equal(parsePeriodoId("x"), "7d");
    assert.equal(parsePeriodoId("teste"), "teste");
  });

  it("resumirProduto pago: só vendas com src=meta, campanha excluída fora do gasto", () => {
    const r = resumirProduto(config().produtos[0], snapshotFixture(), "7d", "2026-12-12");
    assert.equal(r.gasto, 100);
    assert.equal(r.resultados, 2);
    assert.equal(r.custoPorResultado, 50);
    assert.equal(r.faixa, "dentro");
    assert.deepEqual(r.campanhas, ["Conteúdo Autêntico | Vendas"]);
    assert.match(r.avisos.join("\n"), /src quebrado/);
  });

  it("resumirProduto aula: inscrições do Kit e progresso do teste com ritmo", () => {
    const aula = config().produtos[1];
    const r = resumirProduto(aula, snapshotFixture(), "teste", "2026-12-12");
    assert.equal(r.gasto, 300);
    assert.equal(r.resultados, 120);
    assert.equal(r.custoPorResultado, 2.5);
    assert.equal(r.faixa, "dentro");
    const t = progressoDoTeste(aula, snapshotFixture(), "2026-12-12");
    assert.equal(t?.diasDecorridos, 5);
    assert.equal(t?.diasRestantes, 6);
    assert.equal(t?.ritmoGastoDia, 60);
    assert.equal(t?.ritmoNecessarioDia, 283.33);
    assert.equal(t?.resultados, 120);
  });

  it("resumirProduto sem a seção da fonte mostra 'sem dado', não zero", () => {
    const s = snapshotFixture();
    s.hotmart = { dados: null, coletadoEm: null, tentativaEm: null, erro: "x" };
    const r = resumirProduto(config().produtos[0], s, "7d", "2026-12-12");
    assert.equal(r.resultados, null);
    assert.equal(r.faixa, "sem-dado");
  });

  it("linhaDeFrescor e fmtDiaHoraBrt em Brasília", () => {
    assert.equal(fmtDiaHoraBrt("2026-12-12T12:41:00Z"), "12/12 às 09h41");
    assert.equal(
      linhaDeFrescor(snapshotFixture()),
      "dados da Meta de 12/12 às 09h41, vendas da Hotmart de 12/12 às 09h41, inscrições do Kit de 12/12 às 09h41",
    );
    assert.equal(linhaDeFrescor(null, ["meta"]), "dados da Meta: ainda sem coleta");
  });
});

// ── página ───────────────────────────────────────────────────────────────

describe("buildAnunciosPage (#15349)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "anuncios-page-"));
    _resetAnunciosColeta();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function comConfig(): void {
    mkdirSync(join(root, "data", "anuncios"), { recursive: true });
    writeFileSync(join(root, "data", "anuncios", "produtos.json"), JSON.stringify(CONFIG_RAW));
  }

  const nuncaChamar = (): FontesColeta => {
    throw new Error("abrir o painel não pode coletar");
  };

  it("sessão sem data/ renderiza 'sem dados' e nunca coleta, nem com fresh", async () => {
    const html = await buildAnunciosPage({ rootDir: root, fresh: true, fontes: nuncaChamar });
    assert.match(html, /id="anuncios-nodata"/);
    assert.match(html, /window\.STUDIO_PAGE = "anuncios";/);
    assert.match(html, /id="app-nav"/);
    assert.ok(!existsSync(join(root, "data")));
  });

  it("abrir sem fresh só lê o snapshot: banner de frescor e cards, zero coleta", async () => {
    comConfig();
    gravarSnapshot(root, snapshotFixture());
    const html = await buildAnunciosPage({ rootDir: root, fontes: nuncaChamar, agora: new Date("2026-12-12T15:00:00Z") });
    assert.match(html, /dados da Meta de 12\/12 às 09h41/);
    assert.match(html, /Atualizar agora/);
    assert.match(html, /href="\?fresh=1&amp;periodo=7d"/);
    assert.match(html, /data-produto="conteudo-autentico"/);
    assert.match(html, /data-produto="aula-delegue"/);
    assert.match(html, /an-faixa-dentro/);
  });

  it("fresh grava o snapshot; fonte com falha vira aviso só na seção dela", async () => {
    comConfig();
    gravarSnapshot(root, snapshotFixture());
    let chamadas = 0;
    const fontes = (): FontesColeta => {
      chamadas++;
      return {
        meta: { indisponivel: "META_ADS_ACCESS_TOKEN ausente" },
        hotmart: { buscarJanela: async () => [venda({ transacao: "Z", dia: "2026-12-12" })] },
        kit: { listarFormulario: async () => [], listarEmailsDaTag: async () => [] },
      };
    };
    const agora = new Date("2026-12-12T23:00:00Z");
    const html = await buildAnunciosPage({ rootDir: root, fresh: true, fontes, agora });
    assert.equal(chamadas, 1);
    assert.match(html, /falha em: dados da Meta/);
    assert.match(html, /dados da Meta: a última coleta em 12\/12 às 20h00 falhou \(META_ADS_ACCESS_TOKEN ausente\); mostrando o último dado bom, de 12\/12 às 09h41/);
    const gravado = JSON.parse(readFileSync(join(root, "data", "anuncios", "snapshot.json"), "utf8"));
    assert.equal(gravado.meta.coletadoEm, "2026-12-12T12:41:00Z");
    assert.equal(gravado.hotmart.coletadoEm, agora.toISOString());
    assert.equal(gravado.hotmart.dados.linhas[0].vendas, 1);

    // Segundo clique dentro de 5 minutos: não coleta de novo.
    const html2 = await buildAnunciosPage({ rootDir: root, fresh: true, fontes, agora: new Date(agora.getTime() + 60_000) });
    assert.equal(chamadas, 1);
    assert.match(html2, /nova coleta só depois de 5 minutos/);
  });

  it("cliques simultâneos esperam a mesma coleta", async () => {
    comConfig();
    let chamadas = 0;
    let liberar!: () => void;
    const portao = new Promise<void>((r) => (liberar = r));
    const fontes = (): FontesColeta => {
      chamadas++;
      return {
        meta: { indisponivel: "x" },
        hotmart: {
          buscarJanela: async () => {
            await portao;
            return [];
          },
        },
        kit: { indisponivel: "y" },
      };
    };
    const agora = new Date("2026-12-12T23:00:00Z");
    const a = buildAnunciosPage({ rootDir: root, fresh: true, fontes, agora });
    const b = buildAnunciosPage({ rootDir: root, fresh: true, fontes, agora });
    liberar();
    const [, htmlB] = await Promise.all([a, b]);
    assert.equal(chamadas, 1);
    assert.match(htmlB, /Outra coleta já estava em andamento/);
  });

  it("sem produtos.json: aviso de configuração no topo, página não quebra", async () => {
    mkdirSync(join(root, "data"), { recursive: true });
    const html = await buildAnunciosPage({ rootDir: root, fresh: true, fontes: nuncaChamar });
    assert.match(html, /configuração ausente/);
    assert.match(html, /Sem configuração de produtos: nada foi coletado/);
  });
});
