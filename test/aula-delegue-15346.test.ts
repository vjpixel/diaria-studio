/**
 * test/aula-delegue-15346.test.ts (#15346)
 *
 * Trava a lógica pura dos scripts da aula de 17/12 (`scripts/lib/aula-delegue.ts`):
 *  - ranking: Poisson 85% no custo por inscrição, Wilson 85% no CTR, cortes
 *    de R$ 5/10/25 e os três grupos;
 *  - atribuição das inscrições pagas aos anúncios;
 *  - parsing dos argumentos (os scripts antigos eram posicionais; os de
 *    escrita no Meta são dry-run sem `--aplicar`);
 *  - config `aula_delegue`, mapa do grupo do WhatsApp e página de inscritos.
 * Dados todos fictícios. Nenhum teste toca rede nem `data/`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  CORTES,
  atribuirPagos,
  brl,
  chavesOrfasDoGrupo,
  confDoEstado,
  ehMediumPago,
  porTeto,
  verificarColetaKit,
  corCtr,
  corCusto,
  fmtBrt,
  grupoDoAnuncio,
  parseAdsCalcArgs,
  parseAdsColetaArgs,
  parseAulaDelegueConfig,
  parseEquipeIds,
  parseGrupoWhatsapp,
  parseInscritosArgs,
  parseOrcamentoArgs,
  parsePausarArgs,
  pct,
  poissonInterval85,
  ranquearAnuncio,
  renderInscritosHtml,
  renderRanking,
  toContatos,
  wilson85,
  type AdLido,
} from "../scripts/lib/aula-delegue.ts";
import { poissonCdf } from "../scripts/lib/anuncios-ranking.ts";
import { parseAtualizarArgs } from "../scripts/aula-delegue/atualizar.ts";
import type { InscritosPayload } from "../scripts/lib/kit-cursos-inscritos.ts";

const close = (a: number, b: number, eps = 1e-6): void => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

function ad(over: Partial<AdLido>): AdLido {
  return { id: "1", nome: "AD1 · Teste", gasto: 0, imp: 0, alc: 0, freq: 0, cli: 0, cpm: 0, lpv: 0, meta: 0, nP: 0, cP: 0, kit: 0, ...over };
}

describe("#15346 Poisson 85%", () => {
  it("k=0: limite inferior 0 e superior -ln(0,075)", () => {
    const [lo, hi] = poissonInterval85(0);
    assert.equal(lo, 0);
    close(hi, -Math.log(0.075));
  });

  it("limites batem com as caudas de 7,5% (valores da qui-quadrado)", () => {
    const [lo1, hi1] = poissonInterval85(1);
    close(lo1, -Math.log(0.925)); // P(X≤0) = 0,925
    close(hi1, 4.2481, 1e-3); // χ²(0,925; 4)/2
    const [lo10, hi10] = poissonInterval85(10);
    close(lo10, 5.8659, 1e-3);
    close(hi10, 16.0712, 1e-3);
    close(poissonCdf(10, hi10), 0.075);
    close(poissonCdf(9, lo10), 0.925);
  });
});

describe("#15346 Wilson 85%", () => {
  it("sem amostra devolve [0, 1]", () => {
    assert.deepEqual(wilson85(0, 0), [0, 1]);
  });

  it("15 cliques em 1000 impressões", () => {
    // z exato de 85% (1,43953, o do painel, #15427), não o 1,44 arredondado.
    const [lo, hi] = wilson85(15, 1000);
    close(lo, 0.0103851, 1e-6);
    close(hi, 0.0216208, 1e-6);
  });

  it("fica dentro de [0, 1] nos extremos", () => {
    assert.equal(wilson85(0, 50)[0], 0);
    assert.ok(wilson85(50, 50)[1] <= 1);
  });
});

describe("#15346 cortes e grupos", () => {
  it("cortes de R$ 5, R$ 10 e R$ 25", () => {
    assert.deepEqual(CORTES, { bom: 5, limite: 10, gastoParaArquivar: 25 });
    assert.equal(corCusto(4.99), "good");
    assert.equal(corCusto(5), "mid");
    assert.equal(corCusto(10), "mid");
    assert.equal(corCusto(10.01), "bad");
    assert.equal(corCusto(Infinity), "bad");
  });

  it("cor do CTR: acima de 1,5% verde, de 1% a 1,5% amarelo", () => {
    assert.equal(corCtr(0.016), "good");
    assert.equal(corCtr(0.015), "mid");
    assert.equal(corCtr(0.01), "mid");
    assert.equal(corCtr(0.0099), "bad");
  });

  it("Excelente: teto abaixo de R$ 5", () => {
    const r = ranquearAnuncio(ad({ gasto: 40, kit: 20 }));
    assert.equal(r.custo, 2);
    assert.ok(r.teto < 5);
    assert.equal(r.grupo, "Excelente");
  });

  it("Arquivado: piso acima de R$ 5 com gasto de pelo menos R$ 25", () => {
    assert.equal(ranquearAnuncio(ad({ gasto: 60, kit: 2 })).grupo, "Arquivado");
    assert.equal(ranquearAnuncio(ad({ gasto: 30, kit: 0 })).grupo, "Arquivado");
    assert.equal(grupoDoAnuncio({ piso: 6, teto: 50, gasto: 24.99 }), "Em teste");
  });

  it("Em teste: sem inscrição e gasto pequeno (piso abaixo de R$ 5 não basta para arquivar)", () => {
    const r = ranquearAnuncio(ad({ gasto: 20, kit: 0 }));
    assert.equal(r.custo, Infinity);
    assert.equal(r.teto, Infinity);
    assert.equal(r.grupo, "Em teste");
  });

  it("CTR e Wilson vêm dos posicionamentos principais; rótulo sobrepõe o nome", () => {
    const r = ranquearAnuncio(ad({ id: "77", nP: 1000, cP: 15 }), { "77": "AD77 · Rótulo" });
    assert.equal(r.ctr, 0.015);
    close(r.lo, 0.0103851, 1e-6);
    assert.equal(r.rot, "AD77 · Rótulo");
  });

  it("formatação em reais e porcentagem", () => {
    assert.equal(brl(1234.5), "R$ 1.234,50");
    assert.equal(pct(0.01234), "1,23%");
  });
});

describe("#15346 renderRanking", () => {
  const ads = [
    ad({ id: "1", nome: "AD1 · Bom", gasto: 40, kit: 20, imp: 4000, cli: 60, lpv: 50, nP: 3000, cP: 60 }),
    ad({ id: "2", nome: "AD2 · Ruim", gasto: 60, kit: 2, imp: 6000, cli: 30, lpv: 10, nP: 5000, cP: 30 }),
    ad({ id: "3", nome: "AD3 · Engajamento <b>", gasto: 10, kit: 0 }),
  ];

  it("agrupa, escapa o rótulo e soma o total principal sem os excluídos", () => {
    const t = renderRanking(ads, { foraDoPrincipal: ["3"] });
    assert.match(t, /=== Excelente \(1\)/);
    assert.match(t, /=== Em teste \(1\)/);
    assert.match(t, /=== Arquivado \(1\)/);
    assert.match(t, /AD3 · Engajamento &lt;b&gt;/);
    assert.doesNotMatch(t, /<b>/);
    // principal = anúncios 1 e 2: R$ 100 para 22 inscrições
    assert.match(t, /principal R\$ 100,00 22 R\$ 4,55/);
    assert.match(t, /"kit":22/);
  });

  it("anúncio sem impressão nem clique não gera NaN", () => {
    assert.doesNotMatch(renderRanking([ad({ gasto: 5 })]), /NaN/);
  });
});

describe("#15346 atribuirPagos", () => {
  it("casa pelo ad set; o código ADnn só vale sem utm_term", () => {
    const lista = [ad({ id: "a", nome: "AD41 · Pare", conjunto: "111" }), ad({ id: "b", nome: "AD 39 · Prova", conjunto: "222" })];
    const semDono = atribuirPagos(lista, [
      { conjunto: "111", anuncio: "", medium: "paid" },
      { conjunto: "", anuncio: "ad-39", medium: "nextags" },
      { conjunto: "999", anuncio: "ad-39", medium: "paid" }, // utm_term de outra campanha: não credita
      { conjunto: "", anuncio: "AD50", medium: "paid" },
      { conjunto: "", anuncio: "sem-codigo", medium: "paid" },
    ]);
    assert.equal(lista[0].kit, 1);
    assert.equal(lista[1].kit, 1);
    assert.equal(semDono.length, 3);
  });

  it("ad set com mais de um anúncio desempata pelo código; sem código fica sem dono e ambíguo", () => {
    const lista = [ad({ id: "a", nome: "AD41", conjunto: "111" }), ad({ id: "b", nome: "AD42", conjunto: "111" })];
    const ambiguas: { conjunto: string; anuncio: string; medium: string }[] = [];
    const semDono = atribuirPagos(
      lista,
      [
        { conjunto: "111", anuncio: "ad-42", medium: "paid" },
        { conjunto: "111", anuncio: "", medium: "paid" },
      ],
      ambiguas,
    );
    assert.deepEqual(lista.map((x) => x.kit), [0, 1]);
    assert.equal(semDono.length, 1);
    assert.equal(ambiguas.length, 1);
  });

  it("utm_medium paid/nextags sem diferenciar caixa", () => {
    assert.equal(ehMediumPago(" Paid "), true);
    assert.equal(ehMediumPago("NEXTAGS"), true);
    assert.equal(ehMediumPago("organic"), false);
    assert.equal(ehMediumPago(null), false);
  });

  it("verificarColetaKit: falha alto sem atribuição ou com gasto e zero pagos", () => {
    assert.throws(() => verificarColetaKit({ comAtribuicao: 0, pagos: 0, gasto: 0 }), /attribution/);
    assert.throws(() => verificarColetaKit({ comAtribuicao: 10, pagos: 0, gasto: 5 }), /zero inscrições pagas/);
    verificarColetaKit({ comAtribuicao: 10, pagos: 0, gasto: 0 });
    verificarColetaKit({ comAtribuicao: 10, pagos: 3, gasto: 50 });
  });
});

describe("#15346 ordenação por teto", () => {
  it("menor teto primeiro, sem teto por último, piso desempata", () => {
    const xs = [
      { n: "sem", piso: 0, teto: Infinity },
      { n: "b", piso: 2, teto: 4 },
      { n: "a", piso: 1, teto: 4 },
      { n: "c", piso: 0.5, teto: 3 },
    ].sort(porTeto);
    assert.deepEqual(xs.map((x) => x.n), ["c", "a", "b", "sem"]);
  });

  it("no ranking, anúncio pouco testado (piso 0, sem teto) não fica no topo", () => {
    const t = renderRanking([
      ad({ id: "1", nome: "POUCO", gasto: 1, kit: 0 }),
      ad({ id: "2", nome: "TESTADO", gasto: 30, kit: 4 }),
    ]);
    assert.ok(t.indexOf("TESTADO") < t.indexOf("POUCO"));
  });

  it("totais mostram inscrições pagas sem anúncio", () => {
    const t = renderRanking([ad({ gasto: 5 })], { totalPagos: 10, semDono: 2 });
    assert.match(t, /SEM ANÚNCIO 2 inscrições pagas sem anúncio \(de 10 pagas no Kit\)/);
  });
});

describe("#15346 situação e grupo", () => {
  it("cancelled/complained têm rótulo próprio; desconhecido vira não confirmado", () => {
    assert.equal(confDoEstado("cancelled"), "cancelado");
    assert.equal(confDoEstado("complained"), "cancelado");
    assert.equal(confDoEstado("inactive"), "nao");
    assert.equal(confDoEstado("active"), "sim");
  });

  it("chaves do grupo sem inscrito correspondente", () => {
    assert.deepEqual(chavesOrfasDoGrupo({ "1": true, "2": true }, [{ id: "1" }]), ["2"]);
  });

  it("toContatos aceita kit_id ausente (JSON antigo)", () => {
    const base = { nome: null, email: "x@e.com", whatsapp: null, inscrito_em: null, origem: {}, estado: "active" };
    const c = toContatos({ inscritos: [base] } as unknown as InscritosPayload);
    assert.equal(c[0].id, "");
  });
});

describe("#15346 argumentos", () => {
  it("inscritos: defaults e flags", () => {
    assert.deepEqual(parseInscritosArgs([]), {
      formId: undefined, grupo: undefined, semGrupo: false, template: undefined, out: undefined, deJson: undefined, agendado: false, help: false,
    });
    const a = parseInscritosArgs(["--form", "123", "--grupo=data/x.json", "--out", "data/y.html"]);
    assert.equal(a.formId, 123);
    assert.equal(a.grupo, "data/x.json");
    assert.equal(a.out, "data/y.html");
  });

  it("recusa flag desconhecida, posicional, valor ausente e combinação excludente", () => {
    assert.throws(() => parseInscritosArgs(["--formulario", "1"]), /flag desconhecida/);
    assert.throws(() => parseInscritosArgs(["form.json"]), /posicional/);
    assert.throws(() => parseInscritosArgs(["--out"]), /exige um valor/);
    assert.throws(() => parseInscritosArgs(["--form", "abc"]), /id numérico/);
    assert.throws(() => parseInscritosArgs(["--grupo", "x.json", "--sem-grupo"]), /excludentes/);
    assert.throws(() => parseAdsColetaArgs(["--equipe", "x.py", "--sem-equipe"]), /excludentes/);
  });

  it("ads-coleta e ads-calc: listas de ids", () => {
    assert.deepEqual(parseAdsColetaArgs(["--campanhas", "11, 22"]).campanhas, ["11", "22"]);
    assert.throws(() => parseAdsColetaArgs(["--campanhas", "11,abc"]), /ids numéricos/);
    assert.deepEqual(parseAdsCalcArgs(["--fora-do-principal=5"]).foraDoPrincipal, ["5"]);
    assert.equal(parseAdsCalcArgs(["--in", "data/a.json"]).entrada, "data/a.json");
  });

  it("orcamento: sem --aplicar é leitura; --aplicar exige --centavos", () => {
    assert.deepEqual(parseOrcamentoArgs(["--adset", "42"]), { adset: "42", centavos: undefined, aplicar: false });
    assert.deepEqual(parseOrcamentoArgs(["--adset", "42", "--centavos", "5000"]), { adset: "42", centavos: 5000, aplicar: false });
    assert.equal(parseOrcamentoArgs(["--adset", "42", "--centavos", "5000", "--aplicar"]).aplicar, true);
    assert.throws(() => parseOrcamentoArgs(["--adset", "42", "--aplicar"]), /sem --centavos/);
    assert.throws(() => parseOrcamentoArgs(["--centavos", "5000"]), /--adset ID é obrigatório/);
    assert.throws(() => parseOrcamentoArgs(["42", "5000"]), /posicional/);
    assert.throws(() => parseOrcamentoArgs(["--adset", "42", "--centavos", "50.5"]), /inteiro positivo/);
  });

  it("pausar: sem --aplicar é leitura; o formato antigo posicional é recusado", () => {
    assert.deepEqual(parsePausarArgs(["--ad", "7"]), { ad: "7", aplicar: false });
    assert.deepEqual(parsePausarArgs(["--ad", "7", "--aplicar"]), { ad: "7", aplicar: true });
    assert.throws(() => parsePausarArgs(["7", "--aplicar"]), /posicional/);
    assert.throws(() => parsePausarArgs(["--aplicar"]), /--ad ID é obrigatório/);
  });

  it("atualizar: as duas partes por default, --so escolhe uma", () => {
    assert.deepEqual(parseAtualizarArgs([]), ["inscritos", "anuncios"]);
    assert.deepEqual(parseAtualizarArgs(["--so", "anuncios"]), ["anuncios"]);
    assert.throws(() => parseAtualizarArgs(["--so", "tudo"]), /inscritos ou anuncios/);
    assert.throws(() => parseAtualizarArgs(["--aplicar"]), /não aceito/);
  });
});

describe("#15346 config, grupo e equipe", () => {
  it("o platform.config.json versionado tem aula_delegue válido", () => {
    const raw = JSON.parse(readFileSync("platform.config.json", "utf8")) as Record<string, unknown>;
    const cfg = parseAulaDelegueConfig(raw.aula_delegue);
    assert.ok(cfg.campanhas["sem-campo"].length > 0);
    assert.deepEqual(cfg.campanhas["2027-01-14"], ["52556121275198"]);
    assert.match(cfg.conversaoMeta, /\S/);
  });

  it("config inválida nomeia o campo", () => {
    assert.throws(() => parseAulaDelegueConfig(undefined), /aula_delegue ausente/);
    assert.throws(() => parseAulaDelegueConfig({ campanhas: {}, conversao_meta: "x", fora_do_principal: [] }), /campanhas/);
    assert.throws(() => parseAulaDelegueConfig({ campanhas: { "sem-campo": [1] }, conversao_meta: "x", fora_do_principal: [] }), /campanhas/);
    assert.throws(() => parseAulaDelegueConfig({ campanhas: { "sem-campo": ["1"] }, fora_do_principal: [] }), /conversao_meta/);
  });

  it("mapa do grupo: só ids numéricos com booleano; false sai do mapa", () => {
    assert.deepEqual(parseGrupoWhatsapp({ "900001": true, "900002": false }), { "900001": true });
    assert.throws(() => parseGrupoWhatsapp([]), /objeto/);
    assert.throws(() => parseGrupoWhatsapp({ fulano: true }), /não é id numérico/);
    assert.throws(() => parseGrupoWhatsapp({ "1": "sim" }), /true ou false/);
  });

  it("o exemplo versionado é válido e fictício", () => {
    const ex = JSON.parse(readFileSync("scripts/aula-delegue/grupo-whatsapp.example.json", "utf8"));
    assert.deepEqual(Object.keys(parseGrupoWhatsapp(ex)), ["900001", "900002"]);
  });

  it("equipe: lê a linha EQUIPE do relatorio_quiz.py", () => {
    assert.deepEqual([...parseEquipeIds("x = 1\nEQUIPE = {11, 22,33}\n")], [11, 22, 33]);
    assert.throws(() => parseEquipeIds("nada aqui"), /EQUIPE/);
  });
});

describe("#15346 página de inscritos", () => {
  const payload: InscritosPayload = {
    account: "kit-cursos",
    form_id: 1,
    label: "Aula",
    fetched_at: "2026-12-12T00:00:00Z",
    total: 3,
    por_estado: {},
    inscritos: [
      {
        kit_id: 900001, nome: "Fulana Teste", email: "fulana@exemplo.com", whatsapp: "5511900000001", inscrito_em: "2026-12-09T01:30:00Z",
        origem: { utm_source: "instagram", utm_medium: null, utm_campaign: null, utm_content: null, referrer: null }, estado: "active",
      },
      {
        kit_id: 900002, nome: null, email: "b@exemplo.com", whatsapp: null, inscrito_em: "2026-12-10T12:00:00Z",
        origem: { utm_source: null, utm_medium: null, utm_campaign: null, utm_content: null, referrer: null }, estado: "bounced",
      },
      {
        kit_id: null, nome: "C", email: "c@exemplo.com", whatsapp: null, inscrito_em: null,
        origem: { utm_source: null, utm_medium: null, utm_campaign: null, utm_content: null, referrer: null }, estado: "inactive",
      },
    ],
  };

  it("toContatos: mais recente primeiro, horário de Brasília, origem e situação", () => {
    const c = toContatos(payload);
    assert.deepEqual(c.map((x) => x.email), ["b@exemplo.com", "fulana@exemplo.com", "c@exemplo.com"]);
    assert.equal(c[1].id, "900001");
    assert.equal(c[1].data, "08/12 22:30");
    assert.equal(c[1].origem, "instagram");
    assert.equal(c[0].origem, "direto");
    assert.deepEqual(c.map((x) => x.conf), ["invalido", "sim", "nao"]);
    assert.equal(c[2].id, "");
    assert.equal(fmtBrt("2026-12-17T23:00:00Z"), "17/12 20:00");
  });

  it("renderInscritosHtml preenche os marcadores sem abrir tag", () => {
    const tpl = '<script id="d">__DADOS__</script><script id="g">__GRUPO__</script>';
    const html = renderInscritosHtml(tpl, [{ ...toContatos(payload)[1], nome: "</script>" }], { "900001": true }, new Date("2026-12-12T15:05:00Z"));
    assert.doesNotMatch(html, /__DADOS__|__GRUPO__/);
    assert.match(html, /"atualizado":"12\/12\/2026, 12h05"/);
    assert.match(html, /\\u003c\/script>/);
    assert.match(html, /\{"900001":true\}/);
    assert.throws(() => renderInscritosHtml("sem marcadores", [], {}, new Date()), /__DADOS__/);
  });

  it("o template versionado tem os dois marcadores", () => {
    const tpl = readFileSync("scripts/aula-delegue/template.html", "utf8");
    assert.ok(tpl.includes("__DADOS__") && tpl.includes("__GRUPO__"));
  });
});
