/**
 * test/metrics-health-baseline-zero-16189.test.ts (#16189)
 *
 * Em 22/12/2026 o alarme reabriu a #8226 com "moveu na direção ruim Infinity%
 * (delta absoluto 0.11 razao, baseline=0.00, atual=0.1111111111111111)":
 * baseline zero dava `deltaPct = Infinity`, a mensagem saía com "Infinity%" e
 * não dizia quantos cadastros havia por trás da razão (era 1 de 9).
 *
 * Cobre: a mensagem diz "baseline zero" e traz numerador/denominador do dia; a
 * razão sobre denominador pequeno (movimento de 1 cadastro) não alarma; queda
 * real passa em qualquer tamanho de dia; baseline zero com atual zero não
 * alarma; e a métrica leva numerador/denominador da origem.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getMetric,
  type AcquisitionMetricDeps,
  type Janela,
  type MetricDef,
} from "../scripts/lib/metrics/registry.ts";
import { evaluateQueda, tipoDiaEdicao, type MedicaoDia } from "../scripts/lib/metrics/health.ts";

function janelaDia(dia: string): Janela {
  return { de: dia, ate: dia, granularidade: "dia", fuso: "BRT" };
}

const INDET_DEF: Pick<MetricDef, "id" | "nome" | "direcao" | "unidade"> = {
  id: "cadastros-indeterminados-dia",
  nome: "Fração de cadastros indeterminados",
  direcao: "menor-melhor",
  unidade: "razao",
};

function dia(i: number): string {
  return new Date(Date.UTC(2026, 11, 1 + i)).toISOString().slice(0, 10);
}

/** Série de 13 pontos: 12 de baseline (numerador/denominador por dia) e o atual. */
function serie(
  baseline: Array<[number, number]>,
  atual: [number, number] | null,
  comBase = true,
): MedicaoDia[] {
  const pares = atual ? [...baseline, atual] : baseline;
  return pares.map(([num, den], i) => ({
    chave: dia(i),
    resultado: {
      valor: den > 0 ? num / den : 0,
      janela: janelaDia(dia(i)),
      frescor: dia(i),
      qualidade: "exato",
      motivo: null,
      ...(comBase ? { razao: { numerador: num, denominador: den } } : {}),
    },
  }));
}

const DIAS_COM_INSUMO = Array.from({ length: 14 }, (_, i) => dia(i));
const BASELINE_ZERO: Array<[number, number]> = Array.from({ length: 12 }, () => [0, 5]);

describe("evaluateQueda — baseline zero (#16189)", () => {
  it("mensagem diz 'baseline zero' e traz numerador/denominador do dia, nunca Infinity", () => {
    // 4 de 4 indeterminados contra 12 dias de zero: o caso de 09/11/2026.
    const { finding } = evaluateQueda(INDET_DEF, serie(BASELINE_ZERO, [4, 4]), DIAS_COM_INSUMO);
    assert.ok(finding, "4 cadastros indeterminados contra baseline zero é queda real");
    assert.match(finding.motivo, /baseline zero/);
    assert.match(finding.motivo, /4\/4 do dia/);
    assert.doesNotMatch(finding.motivo, /Infinity|NaN/);
    assert.match(finding.motivo, /baseline=0\.00/);
  });

  it("o caso de 21/12/2026 (1 de 9 contra baseline zero) não alarma: movimento de 1 cadastro", () => {
    const r = evaluateQueda(INDET_DEF, serie(BASELINE_ZERO, [1, 9]), DIAS_COM_INSUMO);
    assert.equal(r.finding, null);
    assert.equal(r.skipMotivo, null, "foi avaliada e ficou abaixo do piso: não é skip (skip congelaria a issue)");
  });

  it("2 cadastros além do esperado já alarmam, mesmo em dia pequeno (2 de 6)", () => {
    const { finding } = evaluateQueda(INDET_DEF, serie(BASELINE_ZERO, [2, 6]), DIAS_COM_INSUMO);
    assert.ok(finding);
    assert.match(finding.motivo, /2\/6 do dia/);
  });

  it("baseline zero com atual zero não alarma", () => {
    const r = evaluateQueda(INDET_DEF, serie(BASELINE_ZERO, [0, 7]), DIAS_COM_INSUMO);
    assert.equal(r.finding, null);
    assert.equal(r.skipMotivo, null);
  });

  it("baseline zero com atual zero e denominador zero também não alarma", () => {
    const r = evaluateQueda(INDET_DEF, serie(BASELINE_ZERO, [0, 0]), DIAS_COM_INSUMO);
    assert.equal(r.finding, null);
  });

  it("sem numerador/denominador no ponto (série antiga) o piso de contagem não se aplica, mas a mensagem segue sem Infinity", () => {
    const { finding } = evaluateQueda(INDET_DEF, serie(BASELINE_ZERO, [1, 9], false), DIAS_COM_INSUMO);
    assert.ok(finding, "sem base não há como saber o tamanho do dia: mantém o comportamento anterior");
    assert.match(finding.motivo, /baseline zero/);
    assert.doesNotMatch(finding.motivo, /Infinity/);
    assert.doesNotMatch(finding.motivo, /do dia/);
  });

  it("queda real em dia grande passa: 0,02 para 0,20 com 10 de 50", () => {
    const baseline: Array<[number, number]> = Array.from({ length: 12 }, () => [1, 50]);
    const { finding } = evaluateQueda(INDET_DEF, serie(baseline, [10, 50]), DIAS_COM_INSUMO);
    assert.ok(finding);
    assert.match(finding.motivo, /moveu na direção ruim 900\.0%/);
    assert.match(finding.motivo, /10\/50 do dia/);
    assert.doesNotMatch(finding.motivo, /baseline zero/);
  });

  it("baseline não zero em dia pequeno: 1 cadastro acima do esperado não alarma, 3 alarmam", () => {
    const baseline: Array<[number, number]> = Array.from({ length: 12 }, () => [1, 10]); // 0,10
    // 4 de 10: esperado 1, excesso 3.
    assert.ok(evaluateQueda(INDET_DEF, serie(baseline, [4, 10]), DIAS_COM_INSUMO).finding);
    // 2 de 10: esperado 1, excesso 1 (e +100%, passa os dois pisos antigos).
    assert.equal(evaluateQueda(INDET_DEF, serie(baseline, [2, 10]), DIAS_COM_INSUMO).finding, null);
  });

  it("direção maior-melhor com razão: perda de 2+ confirmações alarma, de 1 não", () => {
    const def = { ...INDET_DEF, id: "doi-confirmacao-dia", nome: "Confirmação", direcao: "maior-melhor" as const };
    const baseline: Array<[number, number]> = Array.from({ length: 12 }, () => [8, 10]); // 0,80
    // 4 de 10: esperado 8, perda 4.
    assert.ok(evaluateQueda(def, serie(baseline, [4, 10]), DIAS_COM_INSUMO).finding);
    // 7 de 10: queda de 12,5% e perda de 1 confirmação: nem passa o piso relativo.
    assert.equal(evaluateQueda(def, serie(baseline, [7, 10]), DIAS_COM_INSUMO).finding, null);
  });

  it("a baseline de mesmo tipo de dia (#12475) também aceita baseline zero", () => {
    // 2026-12-21 é segunda; baseline = dias úteis de 2026-12-01..18.
    const dias: string[] = [];
    for (let i = 0; i < 21; i++) dias.push(new Date(Date.UTC(2026, 11, 1 + i)).toISOString().slice(0, 10));
    const uteis = dias.filter((d) => tipoDiaEdicao(d) === "util").slice(-13);
    const med: MedicaoDia[] = uteis.map((d, i) => {
      const [num, den] = i === uteis.length - 1 ? [5, 8] : [0, 6];
      return {
        chave: d,
        resultado: {
          valor: num / den,
          janela: janelaDia(d),
          frescor: d,
          qualidade: "exato",
          motivo: null,
          razao: { numerador: num, denominador: den },
        },
      };
    });
    const { finding } = evaluateQueda(INDET_DEF, med, DIAS_COM_INSUMO, undefined, { baselineMesmoTipoDia: tipoDiaEdicao });
    assert.ok(finding);
    assert.match(finding.motivo, /baseline zero/);
  });
});

describe("evaluateQueda — piso em cadastros e ponto flutuante (#16189)", () => {
  it("excesso exato de 2 cadastros alarma mesmo quando baseline*denominador arredonda para cima", () => {
    // baseline 0,7 (7/10 em 12 dias): 0,7 * 10 = 7,000000000000001 e 9 - 7,000000000000001 < 2.
    const baseline: Array<[number, number]> = Array.from({ length: 12 }, () => [7, 10]);
    const esperado = (baseline.reduce((a, [n, d]) => a + n / d, 0) / baseline.length) * 10;
    assert.ok(9 - esperado < 2, "pré-condição: o ponto flutuante de fato cai abaixo de 2");
    const { finding } = evaluateQueda(INDET_DEF, serie(baseline, [9, 10]), DIAS_COM_INSUMO);
    assert.ok(finding, "9/10 contra 0,7 é excesso de 2 cadastros");
  });

  it("baseline 0,4: 3/3 (excesso 1,8, abaixo do piso de 2) fica calado; 4/4 (excesso 2,4) alarma (#16206)", () => {
    const baseline: Array<[number, number]> = Array.from({ length: 12 }, () => [2, 5]);
    const calado = evaluateQueda(INDET_DEF, serie(baseline, [3, 3]), DIAS_COM_INSUMO);
    assert.equal(calado.finding, null);
    assert.equal(calado.skipMotivo, null, "avaliada e abaixo do piso, não é skip");
    // Sem a razão do dia o mesmo ponto passa os dois pisos antigos: quem cala é o piso em cadastros.
    assert.ok(evaluateQueda(INDET_DEF, serie(baseline, [3, 3], false), DIAS_COM_INSUMO).finding);
    assert.ok(evaluateQueda(INDET_DEF, serie(baseline, [4, 4]), DIAS_COM_INSUMO).finding);
  });

  it("baseline 0,1 e atual 3/10: excesso de 2 alarma", () => {
    const baseline: Array<[number, number]> = Array.from({ length: 12 }, () => [1, 10]);
    assert.ok(evaluateQueda(INDET_DEF, serie(baseline, [3, 10]), DIAS_COM_INSUMO).finding);
  });
});

describe("evaluateQueda — dia 0/0 não é medição (#16194)", () => {
  it("atual 0/0: skip com motivo visível, nunca finding nem 'sem achado' silencioso", () => {
    const r = evaluateQueda(INDET_DEF, serie(BASELINE_ZERO, [0, 0]), DIAS_COM_INSUMO);
    assert.equal(r.finding, null);
    assert.match(r.skipMotivo ?? "", /0\/0/);
    assert.match(r.skipMotivo ?? "", /#16194/);
  });

  it("dias 0/0 saem da baseline: a média é só dos dias medidos", () => {
    // 6 dias 0/0 (valor 0 por convenção) + 6 dias 2/10 (0,2). Com o 0/0 a média seria 0,10.
    const baseline: Array<[number, number]> = [
      ...Array.from({ length: 6 }, () => [0, 0] as [number, number]),
      ...Array.from({ length: 6 }, () => [2, 10] as [number, number]),
    ];
    const { finding } = evaluateQueda(INDET_DEF, serie(baseline, [8, 10]), DIAS_COM_INSUMO);
    assert.ok(finding);
    assert.match(finding.motivo, /baseline=0\.20/);
    assert.match(finding.motivo, /6 dia\(s\) 0\/0 sem medição/);
  });

  it("sobram menos dias que MIN_DIAS_BASELINE: skip com o motivo, nunca média de poucos pontos", () => {
    const baseline: Array<[number, number]> = [
      ...Array.from({ length: 9 }, () => [0, 0] as [number, number]),
      ...Array.from({ length: 3 }, () => [0, 6] as [number, number]),
    ];
    const r = evaluateQueda(INDET_DEF, serie(baseline, [4, 6]), DIAS_COM_INSUMO);
    assert.equal(r.finding, null);
    assert.match(r.skipMotivo ?? "", /baseline curta depois de tirar 9 dia\(s\) 0\/0/);
    assert.match(r.skipMotivo ?? "", /3\/5/);
  });

  it("queda real com baseline medida suficiente alarma mesmo com dias 0/0 no meio", () => {
    const baseline: Array<[number, number]> = [
      ...Array.from({ length: 4 }, () => [0, 0] as [number, number]),
      ...Array.from({ length: 8 }, () => [0, 5] as [number, number]),
    ];
    assert.ok(evaluateQueda(INDET_DEF, serie(baseline, [4, 4]), DIAS_COM_INSUMO).finding);
  });

  it("série sem `razao` (outras métricas) segue igual: 0 é valor, não 0/0", () => {
    const r = evaluateQueda(INDET_DEF, serie(BASELINE_ZERO, [0, 0], false), DIAS_COM_INSUMO);
    assert.equal(r.finding, null);
    assert.equal(r.skipMotivo, null);
  });
});

describe("cadastros-indeterminados-dia leva numerador e denominador da origem (#16189)", () => {
  const def = getMetric("cadastros-indeterminados-dia")!;
  const CAPTURA = {
    captura_id: "kit-2026-12-21T07:25:08.000Z",
    captured_at: "2026-12-21T07:25:08.000Z",
    total_retornado_api: 1,
    novos_gravados: 1,
    eventos_estado: 0,
    exit: 0,
  };
  function registro(utm_source: string | null, n: number) {
    return Array.from({ length: n }, (_, i) => ({
      email: `leitor-${utm_source ?? "x"}-${i}@example.com`,
      dia: "2026-12-21",
      utm_source,
      utm_medium: null,
      utm_channel: null,
      referring_site: null,
      created: Math.floor(Date.parse("2026-12-21T12:00:00Z") / 1000),
    }));
  }

  it("1 indeterminado em 9 cadastros", async () => {
    const deps: AcquisitionMetricDeps = {
      registros: () => [...registro("meta-ads", 8), ...registro(null, 1)],
      capturaLog: [CAPTURA],
    };
    const r = await def.computar({ janela: janelaDia("2026-12-21"), deps });
    assert.deepEqual(r.razao, { numerador: 1, denominador: 9 });
    assert.equal(r.valor, 1 / 9);
  });

  it("dia sem cadastro: 0/0 declarado, valor 0 por convenção", async () => {
    const deps: AcquisitionMetricDeps = { registros: () => [], capturaLog: [CAPTURA] };
    const r = await def.computar({ janela: janelaDia("2026-12-21"), deps });
    assert.deepEqual(r.razao, { numerador: 0, denominador: 0 });
    assert.equal(r.valor, 0);
  });

  it("dia sem coleta (indeterminado) não carrega razão", async () => {
    const deps: AcquisitionMetricDeps = { registros: () => [], capturaLog: [] };
    const r = await def.computar({ janela: janelaDia("2026-12-21"), deps });
    assert.equal(r.qualidade, "indeterminado");
    assert.equal(r.razao, undefined);
  });

  it("o resultado serializa em JSON sem perder numerador/denominador", async () => {
    const deps: AcquisitionMetricDeps = { registros: () => registro(null, 2), capturaLog: [CAPTURA] };
    const r = await def.computar({ janela: janelaDia("2026-12-21"), deps });
    const volta = JSON.parse(JSON.stringify(r));
    assert.deepEqual(volta.razao, { numerador: 2, denominador: 2 });
  });
});
