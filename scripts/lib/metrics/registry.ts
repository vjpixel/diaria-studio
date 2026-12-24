/**
 * scripts/lib/metrics/registry.ts (#7172, fatias 3 e 4 — #7175, #7176)
 *
 * A definição operacional de cada métrica do negócio, num lugar só, legível
 * por máquina. Fonte única que #7177 (metas), #7178 (painel) e #7180
 * (alarme) consomem — nenhum redefine fórmula.
 *
 * ## `MetricDef` — o contrato (#7175)
 *
 * Resolve a colisão medida no repo: CTR significa clique ÷ ABERTURA em
 * `scripts/build-link-ctr.ts` e clique ÷ RECEBIDAS em `leitor-v1`
 * (`scripts/lib/leitor.ts`) — mesma palavra, ~7× de diferença. Toda métrica
 * de razão/percentual declara o denominador na própria `definicao`
 * (`assertRegistryValido` recusa quem não o fizer).
 *
 * ## Módulo SEM I/O
 *
 * Nenhuma função deste arquivo lê disco, SQLite ou rede. Todo insumo entra
 * por `args.deps` — os leitores concretos (store do #6464, snapshot Beehiiv,
 * chamada viva do Kit) moram no CHAMADOR (scripts/metrics-*.ts, a rota do
 * Studio de #7178), nunca aqui. É o mesmo par canônico já usado no repo:
 * `buildCacReport` (puro) × `scripts/cac-report.ts` (I/O), ou
 * `scripts/lib/acquisition-health.ts` (puro) × `scripts/check-acquisition-health.ts`
 * (I/O). Sem essa separação, testar as métricas exigiria mock de rede.
 *
 * ## O ponto central desta fatia (leia antes de tocar em qualquer métrica)
 *
 * `subscription` — a dimensão do store do #6464 que carrega `entered_at` e
 * a atribuição do cadastro — está POPULADA NO CÓDIGO (#7229) mas o store
 * REAL ainda não foi reingerido: hoje ela tem zero (ou poucas) linhas. Uma
 * métrica que dependa dela e devolva `0` quando a dimensão está vazia
 * recria, no lugar mais visível do produto, o mesmo defeito que #7182/#7229/
 * #7198 corrigiram em outras camadas nesta mesma rodada: "zero por dado
 * ausente é indistinguível de zero legítimo, e nada no resultado sinaliza".
 *
 * Por isso `MetricResult.qualidade` é obrigatório e `MetricResult.motivo` é
 * obrigatório (e não-vazio) sempre que `valor === null` ou
 * `qualidade !== 'exato'`. Métrica cujo insumo não existe, ou cuja cobertura
 * está baixa demais para confiar (`subscriptionCoverageLow`/
 * `subscriptions_coverage_low`/`subscription_data_coverage_low` do
 * #7229/#7198), devolve `valor: null` + `qualidade: 'indeterminado'` +
 * `motivo` — NUNCA `0` com `qualidade: 'exato'`.
 *
 * ## As 8 métricas (#7176) + 2 de ativação por coorte (#7183)
 *
 * `cadastros-dia`, `cadastros-nao-pago-nao-reativacao-dia` (o placar da meta
 * de 5/dia), `cadastros-organicos-dia` (orgânico estrito, saúde própria),
 * `cadastros-indeterminados-dia` (barra de erro do placar),
 * `doi-confirmacao-dia`, `doi-orfaos`, `base-ativa`, `leitor-v1`,
 * `abertura-1a-edicao`, `primeiro-clique-14d` (#7183 — ativação de latência
 * curta por safra de cadastro, ver `ativacao-coorte.ts`).
 *
 * `doi-confirmacao-dia` (#8552) calcula uma taxa real quando o CHAMADOR
 * resolve `DoiConfirmacaoDiaDeps.cohort` a partir de ≥2 snapshots diários do
 * Kit (`scripts/lib/subscriber-state-snapshot.ts`,
 * `buildDoiConfirmationCohort`) — sem cohort resolvido (snapshots
 * insuficientes, ou o dia ainda não maturou 48h), continua `indeterminado`,
 * mesmo comportamento de antes desta fatia. Uma limitação segue aberta,
 * declarada na própria issue: a cohort ainda não cruza com participação no
 * form `KIT_DOI_FORM_ID` (3º insumo da #8552) — ver docstring de
 * `buildDoiConfirmationCohort`.
 *
 * ## Valor — receita, ARPU, churn, conversão em apoiador, LTV, LTV÷CAC (#8423)
 *
 * `receita-mensal`, `arpu-ativo`, `churn-mensal`, `conversao-apoiador`,
 * `ltv-caixa`, `ltv-por-origem`, `ltv-cac-ratio` — o núcleo de cálculo puro
 * vive em `scripts/lib/ltv.ts` (mesmo par canônico de `cac.ts`), este
 * arquivo só adapta pro contrato `MetricDef`. Formaliza o cálculo manual de
 * LTV feito em sessão de 19/09/2026 (issue #8423) pra não se perder — os
 * números de referência da issue servem de sanity check, não de meta exata.
 *
 * ## Fronteira `scripts/lib/` (#2747)
 *
 * `scripts/lib/metrics/` é um domínio NOVO — `test/lib-boundary.test.ts`
 * ganhou a entrada `metrics` (mesma regra de `shared/`: não importa de
 * `diaria/` nem `mensal/`, cruzamento só via `shared/`).
 */

import {
  classifyAcquisition,
  emptyAcquisitionClassCounts,
  NAO_PAGO_NAO_REATIVACAO,
  type AcquisitionClass,
  type AcquisitionClassInput,
} from "./acquisition-class.ts";
import {
  computeAberturaPrimeiraEdicao,
  computePrimeiroClique14d,
  applyCrossPlatformFloor,
  type AtivacaoCoorteSubscriberInput,
  type AtivacaoCoorteResult,
} from "./ativacao-coorte.ts";
import { hasCaptureOnDay, type CapturaLogEntry } from "./captura-log.ts";
import { filterInternalAndTestSubscribers } from "../cac.ts";
import {
  summarizeLeitores,
  LEITOR_V1_THRESHOLDS,
  MISSING_STATS_WARN_FRACTION,
  type BeehiivSubscriberStatsShape,
} from "../leitor.ts";
import {
  findKitDoiOrphans,
  ORPHAN_THRESHOLD_HOURS,
  type KitDoiOrphan,
} from "../kit-doi-orphan-guard.ts";
import type { KitSubscriberSummary } from "../kit-subscribers.ts";
import { isMainModule } from "../cli-args.ts";
import {
  GA4_HOSTNAME_ALLOWLIST,
  filterByHostAllowlist,
  aggregateGa4SessionsByClasse,
  computeConversaoPorClasse,
} from "./ga4-channel.ts";
import {
  LTV_DEFAULT_HORIZON_MONTHS,
  sumRevenueBySource,
  computeArpu,
  computeChurnRate,
  computeLtvCaixaFaixa,
  computeConversaoApoiador,
  computeLtvPorOrigem,
  computeLtvCacRatio,
  type ChurnExitEvent,
} from "../ltv.ts";
import { ABERTURA_DEFINICAO_DESDE } from "../primeira-abertura.ts";

// ---------------------------------------------------------------------------
// O contrato (#7175)
// ---------------------------------------------------------------------------

/**
 * `todos` é somatório declarado, nunca um 5º produto. Não existe valor
 * `vigilia` — Vigil.ia.br é a organização guarda-chuva
 * (`docs/lean-canvas-vigil-ia.md`), não um produto; tratá-la como um faria a
 * soma por produto contar duas vezes.
 */
export type Produto = "diaria" | "clarice" | "apoio" | "cursos-livros" | "todos";

export type Etapa = "aquisicao" | "ativacao" | "retencao" | "receita" | "indicacao" | "saude";

/** `percentual` é 0..100 e renderiza com `%`; `razao` é 0..1 e renderiza sem
 *  `%` — a escolha é pela RENDERIZAÇÃO, não pelo gosto. */
export type Unidade = "contagem" | "percentual" | "brl" | "dias" | "razao";

/** `neutro` para decomposição pura, onde "melhor" não significa nada. */
export type Direcao = "maior-melhor" | "menor-melhor" | "neutro";

export type Qualidade = "exato" | "piso" | "faixa" | "indeterminado";

/** `de`/`ate` em `AAAA-MM-DD`, INCLUSIVOS, fronteira de dia em BRT (decisão
 *  do épico #7172 — BRT move 1-2 cadastros/dia, 20-40% de uma meta de 5). */
export interface Janela {
  de: string;
  ate: string;
  granularidade: "dia" | "semana" | "mes";
  fuso: "BRT";
}

export interface MetricLimites {
  min: number;
  max: number;
  /** O que o TETO (`max`) significa pra ESTA métrica, curto o bastante pra
   *  caber em "(até {max} {rotuloMax})" na UI (#9023). Cada métrica de faixa
   *  tem semântica própria de teto — aquisição = "com não-atribuídos", churn
   *  = "com limpeza manual", LTV = "com churn orgânico" — e a UI nunca deve
   *  inventar um sufixo fixo. */
  rotuloMax: string;
}

export interface MetricSeriesPoint {
  chave: string;
  valor: number | null;
}

export interface MetricResult {
  valor: number | null;
  janela: Janela;
  /** ISO 8601 de quando o insumo foi coletado. `null` quando não houve
   *  coleta (`qualidade: 'indeterminado'` por falta de captura). */
  frescor: string | null;
  qualidade: Qualidade;
  /** Obrigatório e NÃO-VAZIO sempre que `valor === null` ou
   *  `qualidade !== 'exato'`. */
  motivo: string | null;
  /** Presente só quando `qualidade === 'faixa'`. */
  limites?: MetricLimites;
  /** Presente quando `args.decomposicao` foi pedida e é válida. */
  series?: MetricSeriesPoint[];
  /** Métrica de razão (#16189): numerador e denominador do período que deram
   *  `valor`. Vem da origem (a contagem que já existe ao calcular), nunca
   *  inferido de volta a partir da razão. `denominador === 0` = período sem
   *  base: `valor` é 0 por convenção, não uma medição. */
  razao?: MetricRazaoBase;
}

/** Numerador e denominador por trás de uma razão (#16189). */
export interface MetricRazaoBase {
  numerador: number;
  denominador: number;
}

export type MetricDeps = Record<string, unknown>;

export interface MetricComputeArgs<D extends MetricDeps = MetricDeps> {
  janela: Janela;
  decomposicao?: string;
  deps: D;
}

export interface MetricDef<D extends MetricDeps = MetricDeps> {
  id: string;
  nome: string;
  produto: Produto;
  etapa: Etapa;
  /** A fórmula em TEXTO, sem ambiguidade — o painel exibe isto junto do
   *  número. Métrica de razão/percentual DECLARA o denominador no texto
   *  (a colisão de CTR é o caso vivo que motivou esta exigência). */
  definicao: string;
  unidade: Unidade;
  direcao: Direcao;
  /** De onde o dado vem — path/endpoint concreto. */
  fonte: string;
  /** As dimensões em que a métrica pode ser destrinchada. */
  decomposicoes: readonly string[];
  computar(args: MetricComputeArgs<D>): Promise<MetricResult>;
}

// ---------------------------------------------------------------------------
// Guard de validade — mesmo padrão de assertValidChannelKeySpecs (cac.ts)
// ---------------------------------------------------------------------------

const RAZAO_UNIDADES: readonly Unidade[] = ["razao", "percentual"];

function definitionNamesDenominator(definicao: string): boolean {
  // Exige que ALGO seja nomeado como denominador (`denominador = ...`),
  // não só a substring "denominador" em qualquer lugar do texto — um texto
  // que literalmente NEGA ter denominador claro ("sem denominador
  // definido") continha a substring e passava no guard sem nomear nada.
  return /denominador\s*=/i.test(definicao);
}

/**
 * Lança se algum `MetricDef` do array estiver malformado — `id` vazio ou
 * duplicado, `definicao` vazia, ou métrica de razão/percentual cuja
 * `definicao` não nomeia o denominador. Roda sobre `METRICAS` no load do
 * módulo (aceita array como parâmetro pelo mesmo motivo de
 * `assertValidChannelKeySpecs(specs)`: testável com fixture inválida sem
 * quebrar o import do módulo real).
 */
export function assertRegistryValido(metrics: readonly MetricDef[] = METRICAS): void {
  const seen = new Set<string>();
  for (const m of metrics) {
    if (!m.id || !m.id.trim()) {
      throw new Error("[metrics/registry] métrica com id vazio");
    }
    if (seen.has(m.id)) {
      throw new Error(`[metrics/registry] id duplicado: "${m.id}"`);
    }
    seen.add(m.id);
    if (!m.definicao || !m.definicao.trim()) {
      throw new Error(`[metrics/registry] "${m.id}": definicao vazia`);
    }
    if (RAZAO_UNIDADES.includes(m.unidade) && !definitionNamesDenominator(m.definicao)) {
      throw new Error(
        `[metrics/registry] "${m.id}": métrica ${m.unidade} precisa nomear o denominador na definicao`,
      );
    }
    const decompSeen = new Set<string>();
    for (const key of m.decomposicoes) {
      if (!key || !key.trim()) {
        throw new Error(`[metrics/registry] "${m.id}": decomposicao vazia declarada`);
      }
      if (decompSeen.has(key)) {
        throw new Error(`[metrics/registry] "${m.id}": decomposicao "${key}" declarada duas vezes`);
      }
      decompSeen.add(key);
    }
  }
}

/** Lança se `decomposicao` for pedida mas não estiver em `def.decomposicoes`
 *  — "erro em tempo de carga", nunca resultado agregado silenciosamente. */
export function validarDecomposicao(def: Pick<MetricDef, "id" | "decomposicoes">, decomposicao: string | undefined): void {
  if (decomposicao === undefined) return;
  if (!def.decomposicoes.includes(decomposicao)) {
    throw new Error(
      `[metrics/registry] "${def.id}": decomposicao "${decomposicao}" não declarada — válidas: ${def.decomposicoes.join(", ") || "(nenhuma)"}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Superfície de consumo
// ---------------------------------------------------------------------------

export function getMetric(id: string): MetricDef | undefined {
  return METRICAS.find((m) => m.id === id);
}

// ---------------------------------------------------------------------------
// Helpers de resultado
// ---------------------------------------------------------------------------

function indeterminado(janela: Janela, motivo: string, frescor: string | null = null): MetricResult {
  return { valor: null, janela, frescor, qualidade: "indeterminado", motivo };
}

function exato(valor: number, janela: Janela, frescor: string | null, series?: MetricSeriesPoint[]): MetricResult {
  return { valor, janela, frescor, qualidade: "exato", motivo: null, ...(series ? { series } : {}) };
}

function faixa(
  min: number,
  max: number,
  janela: Janela,
  frescor: string | null,
  motivo: string,
  rotuloMax: string,
): MetricResult {
  return { valor: min, janela, frescor, qualidade: "faixa", motivo, limites: { min, max, rotuloMax } };
}

function piso(valor: number, janela: Janela, frescor: string | null, motivo: string): MetricResult {
  return { valor, janela, frescor, qualidade: "piso", motivo };
}

// ---------------------------------------------------------------------------
// Fuso/dia — enumeração AAAA-MM-DD inclusiva (strings já em BRT)
// ---------------------------------------------------------------------------

function addDaysToYmd(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

/** @pure */
export function enumerarDiasInclusive(de: string, ate: string): string[] {
  const dias: string[] = [];
  let cur = de;
  let guard = 0;
  while (cur <= ate && guard < 10000) {
    dias.push(cur);
    cur = addDaysToYmd(cur, 1);
    guard++;
  }
  return dias;
}

function latestCapturedAtForDays(entries: readonly CapturaLogEntry[], dias: readonly string[]): string | null {
  let latest: string | null = null;
  const diaSet = new Set(dias);
  for (const e of entries) {
    const day = e.captured_at.slice(0, 10);
    if (!diaSet.has(day)) continue;
    if (!latest || e.captured_at > latest) latest = e.captured_at;
  }
  return latest;
}

// ---------------------------------------------------------------------------
// Aquisição — 4 métricas compartilham a mesma agregação (#7176)
// ---------------------------------------------------------------------------

/** Import em massa vindo da Beehiiv (24/08/2026, 590 de 649 registros do
 *  Kit) — excluído de propósito, nunca contado como cadastro do dia. */
export const KIT_IMPORT_DAY = "2026-08-24";

/** Piso da série instrumentada do Kit — antes disso a fonte é o snapshot
 *  Beehiiv (F7, fora desta fatia). Documentado no `motivo`, não um filtro
 *  silencioso: o CHAMADOR decide quais registros passa para `registros()`. */
export const KIT_SERIES_FLOOR = "2026-08-25";

export interface AcquisitionRecordInput {
  email: string;
  /** Dia BRT (`AAAA-MM-DD`) já resolvido pelo chamador — `brtDayKey`
   *  (`clarice-envio-policy.ts`) ou `unixSecondsToBrtDate`
   *  (`beehiiv-publish-date.ts`), nunca `toISOString().slice(0,10)`. */
  dia: string;
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_channel?: string | null;
  referring_site?: string | null;
  /** Epoch em segundos — exigido por `classifyAcquisition` (specs
   *  `ambigua: true` precisam da data pra respeitar a janela). */
  created: number;
}

export interface AcquisitionMetricDeps extends MetricDeps {
  /** Registros do(s) dia(s) pedidos — o chamador resolve a fonte (store do
   *  #6464 via F2, snapshot Beehiiv, leitura viva do Kit). SEM I/O aqui. */
  registros(janela: Janela): AcquisitionRecordInput[] | Promise<AcquisitionRecordInput[]>;
  /** Linhas de `data/metrics/captura-log.jsonl` (F2) — usadas só para
   *  decidir INDETERMINADO por dia sem coleta, nunca para contar cadastro. */
  capturaLog: readonly CapturaLogEntry[];
  /** `true` quando a dimensão `subscription` do store está pouco populada
   *  demais para confiar (`subscriptions_coverage_low`/
   *  `subscription_data_coverage_low`, #7229/#7198). Vem do CHAMADOR — este
   *  módulo nunca infere cobertura sozinho, só reage ao sinal. */
  subscriptionCoverageLow?: boolean;
  subscriptionCoverageMotivo?: string;
}

interface AcquisitionAggregate {
  total: number;
  porClasse: Record<AcquisitionClass, number>;
  frescor: string | null;
}

/** Núcleo compartilhado pelas 4 métricas de aquisição: 2 exclusões (email +
 *  dia de import em massa) + classificação via `classifyAcquisition`. Nunca
 *  por subtração — é exatamente o erro que F1 existe para impedir. */
async function aggregateAcquisition(
  janela: Janela,
  deps: AcquisitionMetricDeps,
): Promise<{ aggregate: AcquisitionAggregate } | { indeterminado: MetricResult }> {
  const dias = enumerarDiasInclusive(janela.de, janela.ate);
  const diasFaltando = dias.filter((d) => !hasCaptureOnDay(deps.capturaLog, d));
  if (diasFaltando.length > 0) {
    return {
      indeterminado: indeterminado(janela, `sem coleta em ${diasFaltando.join(", ")}`),
    };
  }
  if (deps.subscriptionCoverageLow) {
    return {
      indeterminado: indeterminado(
        janela,
        deps.subscriptionCoverageMotivo ??
          "dimensão subscription do store pouco populada (subscriptionCoverageLow) — cadastros não confiáveis",
      ),
    };
  }
  const raw = await deps.registros(janela);
  const { kept } = filterInternalAndTestSubscribers(raw);
  const filtered = kept.filter((r) => r.dia !== KIT_IMPORT_DAY);
  const porClasse: Record<AcquisitionClass, number> = emptyAcquisitionClassCounts();
  for (const r of filtered) {
    const input: AcquisitionClassInput = {
      utm_source: r.utm_source,
      utm_medium: r.utm_medium,
      utm_channel: r.utm_channel,
      referring_site: r.referring_site,
      created: r.created,
    };
    porClasse[classifyAcquisition(input)]++;
  }
  return {
    aggregate: { total: filtered.length, porClasse, frescor: latestCapturedAtForDays(deps.capturaLog, dias) },
  };
}

function classeSeries(porClasse: Record<AcquisitionClass, number>): MetricSeriesPoint[] {
  return (Object.keys(porClasse) as AcquisitionClass[]).map((chave) => ({ chave, valor: porClasse[chave] }));
}

const cadastrosDiaDef: MetricDef<AcquisitionMetricDeps> = {
  id: "cadastros-dia",
  nome: "Cadastros por dia",
  produto: "diaria",
  etapa: "aquisicao",
  definicao:
    "COUNT(DISTINCT assinante) com created_at no dia D em BRT, excluindo conta interna/teste " +
    "(filterInternalAndTestSubscribers) e excluindo created_at no dia " +
    KIT_IMPORT_DAY +
    " BRT (import em massa vindo da Beehiiv). Série instrumentada do Kit começa em " +
    KIT_SERIES_FLOOR +
    " — dias anteriores vêm do snapshot Beehiiv (F7, fora desta fatia); o CHAMADOR decide quais " +
    "registros passa para registros(), este texto só documenta o piso, nunca filtra sozinho. " +
    "decomposicao 'classe' devolve as 6 classes de #7173.",
  unidade: "contagem",
  direcao: "maior-melhor",
  fonte: "store do #6464 (data/diaria-subscribers/diaria-subscribers.db, subscriber/subscription) + data/metrics/captura-log.jsonl (F2)",
  decomposicoes: ["classe"],
  async computar(args) {
    validarDecomposicao(cadastrosDiaDef, args.decomposicao);
    const result = await aggregateAcquisition(args.janela, args.deps);
    if ("indeterminado" in result) return result.indeterminado;
    const { total, porClasse, frescor } = result.aggregate;
    if (args.decomposicao === "classe") {
      return exato(total, args.janela, frescor, classeSeries(porClasse));
    }
    return exato(total, args.janela, frescor);
  },
};

const cadastrosNaoPagoNaoReativacaoDiaDef: MetricDef<AcquisitionMetricDeps> = {
  id: "cadastros-nao-pago-nao-reativacao-dia",
  nome: "Placar da meta de ativação (não-pago e não-reativação)",
  produto: "diaria",
  etapa: "aquisicao",
  definicao:
    "cadastros-dia restrito às classes organico + iniciativa + rede de #7173/#10735 (o placar da meta de 5/dia). " +
    "Piso = organico + iniciativa + rede; teto = piso + indeterminado do dia (não distribuído entre classes). " +
    "Nunca por subtração do total.",
  unidade: "contagem",
  direcao: "maior-melhor",
  fonte: "mesma fonte de cadastros-dia",
  decomposicoes: [],
  async computar(args) {
    validarDecomposicao(cadastrosNaoPagoNaoReativacaoDiaDef, args.decomposicao);
    const result = await aggregateAcquisition(args.janela, args.deps);
    if ("indeterminado" in result) return result.indeterminado;
    const { porClasse, frescor } = result.aggregate;
    // #10735: soma as classes de NAO_PAGO_NAO_REATIVACAO (organico +
    // iniciativa + rede) — fonte única da definição do placar.
    const min = NAO_PAGO_NAO_REATIVACAO.reduce((acc, c) => acc + porClasse[c], 0);
    const max = min + porClasse.indeterminado;
    return faixa(
      min,
      max,
      args.janela,
      frescor,
      "faixa: piso = organico+iniciativa+rede; teto soma os cadastros indeterminados do período, nunca distribuídos entre classes",
      "com não-atribuídos",
    );
  },
};

const cadastrosOrganicosDiaDef: MetricDef<AcquisitionMetricDeps> = {
  id: "cadastros-organicos-dia",
  nome: "Cadastros orgânicos (estrito)",
  produto: "diaria",
  etapa: "aquisicao",
  definicao:
    "cadastros-dia restrito à classe organico ESTRITA de #7173 (SEO, social orgânico recorrente, indicação " +
    "de leitor; sem a rede do editor — direct/import/linkedin são a classe rede desde #10735) — métrica de saúde de descoberta pura, exibida ao lado do placar, " +
    "nunca no lugar dele. Piso = organico; teto = organico + indeterminado do período.",
  unidade: "contagem",
  direcao: "maior-melhor",
  fonte: "mesma fonte de cadastros-dia",
  decomposicoes: [],
  async computar(args) {
    validarDecomposicao(cadastrosOrganicosDiaDef, args.decomposicao);
    const result = await aggregateAcquisition(args.janela, args.deps);
    if ("indeterminado" in result) return result.indeterminado;
    const { porClasse, frescor } = result.aggregate;
    const min = porClasse.organico;
    const max = min + porClasse.indeterminado;
    return faixa(
      min,
      max,
      args.janela,
      frescor,
      "faixa: piso = organico estrito; teto soma os cadastros indeterminados do período",
      "com não-atribuídos",
    );
  },
};

const cadastrosIndeterminadosDiaDef: MetricDef<AcquisitionMetricDeps> = {
  id: "cadastros-indeterminados-dia",
  nome: "Fração de cadastros indeterminados",
  produto: "diaria",
  etapa: "aquisicao",
  definicao:
    "razão: cadastros classificados 'indeterminado' por #7173 ÷ cadastros-dia (denominador = cadastros-dia, " +
    "já com as 2 exclusões aplicadas) — a barra de erro do placar da meta, sempre exibida ao lado dele.",
  unidade: "razao",
  direcao: "menor-melhor",
  fonte: "mesma fonte de cadastros-dia",
  decomposicoes: [],
  async computar(args) {
    validarDecomposicao(cadastrosIndeterminadosDiaDef, args.decomposicao);
    const result = await aggregateAcquisition(args.janela, args.deps);
    if ("indeterminado" in result) return result.indeterminado;
    const { total, porClasse, frescor } = result.aggregate;
    const razao: MetricRazaoBase = { numerador: porClasse.indeterminado, denominador: Math.max(total, 0) };
    if (total <= 0) return { ...exato(0, args.janela, frescor), razao };
    return { ...exato(porClasse.indeterminado / total, args.janela, frescor), razao };
  },
};

// ---------------------------------------------------------------------------
// doi-confirmacao-dia — cohort de confirmação via snapshot diário (#8552)
// ---------------------------------------------------------------------------

/** Mínimo de membros na safra pra a métrica renderizar — mesma regra
 *  descrita na `definicao` ("nunca renderiza com n<5"), evita que 1-2
 *  cadastros isolados produzam uma "taxa" de 0% ou 100% enganosa. */
const DOI_CONFIRMACAO_MIN_N = 5;

/** Membro resolvido da safra do dia — o CHAMADOR (`check-metrics-health.ts`,
 *  via `buildDoiConfirmationCohort` em `subscriber-state-snapshot.ts`)
 *  resolve isto comparando snapshots diários; este módulo continua SEM I/O,
 *  só recebe o resultado já pronto. */
export interface DoiConfirmacaoCohortMember {
  id: number;
  confirmed: boolean;
  /** #8548 — canal pago do cadastro (`resolveCohortCanal`). Ausente = canal
   *  desconhecido na decomposição `canal`, nunca orgânico. */
  canal?: string;
}

/** Rótulo da decomposição `canal` pra membro sem canal resolvido — o mesmo
 *  texto de `CANAL_PAGO_UNKNOWN_LABEL` no relatório de confirmação. */
const DOI_CANAL_DESCONHECIDO = "(utm_source desconhecido)";

/** Taxa por canal da safra (#8548). Canal com menos de
 *  `DOI_CONFIRMACAO_MIN_N` membros sai com `valor: null` — mesma regra do
 *  total ("nunca renderiza com n<5"). Ordem: maior safra primeiro. @pure */
export function doiConfirmacaoPorCanal(cohort: readonly DoiConfirmacaoCohortMember[]): MetricSeriesPoint[] {
  const porCanal = new Map<string, { n: number; confirmados: number }>();
  for (const m of cohort) {
    const chave = m.canal || DOI_CANAL_DESCONHECIDO;
    const acc = porCanal.get(chave) ?? { n: 0, confirmados: 0 };
    acc.n++;
    if (m.confirmed) acc.confirmados++;
    porCanal.set(chave, acc);
  }
  return [...porCanal.entries()]
    .sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
    .map(([chave, { n, confirmados }]) => ({ chave, valor: n >= DOI_CONFIRMACAO_MIN_N ? confirmados / n : null }));
}

export interface DoiConfirmacaoDiaDeps extends MetricDeps {
  /** Ausente/vazio quando a safra do dia não pôde ser resolvida (menos de 2
   *  snapshots, safra ainda imatura, etc.) — a métrica cai pra
   *  `indeterminado` usando `motivoIndeterminado` como motivo. Presente e
   *  não-vazio: a métrica calcula a taxa real. */
  cohort?: DoiConfirmacaoCohortMember[];
  /** Obrigatório sempre que `cohort` está ausente/vazio — mesmo contrato de
   *  `MetricResult.motivo`. */
  motivoIndeterminado?: string;
  /** #8552: safra sem filtro do form DOI (inclui órfãos) — taxa vira piso. */
  semFiltroDoi?: boolean;
  /** #16571: presente = safra medida por primeira abertura (safras desde
   *  `ABERTURA_DEFINICAO_DESDE`); os campos de confirmação são ignorados. O
   *  CHAMADOR decide pela data da safra. */
  abertura?: AberturaDiaDeps;
}

export interface AberturaSafraDeps {
  cohort: ReadonlyArray<{ id: number; abriu: boolean; canal?: string }>;
  semDado: number;
  motivoIndeterminado?: string;
}

export interface AberturaDiaDeps {
  /** Safra do dia da janela, abertura em até 7 dias: é o `valor`. */
  d7: AberturaSafraDeps;
  /** Safra madura de 30 dias (outra data), só para a decomposição `canal`. */
  d30?: AberturaSafraDeps & { safra: string };
}

/** Taxa por canal de uma safra de abertura, com o mesmo piso de n<5. */
function aberturaPorCanal(safra: AberturaSafraDeps, sufixo: string): MetricSeriesPoint[] {
  return doiConfirmacaoPorCanal(safra.cohort.map((m) => ({ id: m.id, confirmed: m.abriu, canal: m.canal }))).map((p) => ({
    chave: `${p.chave} · ${sufixo}`,
    valor: p.valor,
  }));
}

function computarAbertura(args: { janela: Janela; decomposicao?: string }, abertura: AberturaDiaDeps): MetricResult {
  const { d7, d30 } = abertura;
  const prefixo = `primeira abertura (safras desde ${ABERTURA_DEFINICAO_DESDE}; antes: confirmação do double opt-in)`;
  if (d7.cohort.length === 0) {
    return indeterminado(args.janela, `${prefixo}: ${d7.motivoIndeterminado ?? "sem dado de abertura"}`);
  }
  if (d7.cohort.length < DOI_CONFIRMACAO_MIN_N) {
    return indeterminado(
      args.janela,
      `${prefixo}: ${d7.cohort.length} cadastro(s) com dado de abertura — abaixo do piso de n=${DOI_CONFIRMACAO_MIN_N}`,
    );
  }
  const abriram = d7.cohort.filter((m) => m.abriu).length;
  const r = piso(
    abriram / d7.cohort.length,
    args.janela,
    null,
    `${prefixo}: abriu alguma edição em até 7 dias; ${d7.semDado} cadastro(s) sem dado fora do denominador; ` +
      "aberturas lidas uma vez, na ingestão seguinte ao envio",
  );
  r.razao = { numerador: abriram, denominador: d7.cohort.length };
  if (args.decomposicao === "canal") {
    r.series = [...aberturaPorCanal(d7, "7d"), ...(d30 ? aberturaPorCanal(d30, `30d (safra ${d30.safra})`) : [])];
  }
  return r;
}

const doiConfirmacaoDiaDef: MetricDef<DoiConfirmacaoDiaDeps> = {
  id: "doi-confirmacao-dia",
  nome: "Primeira abertura em 7 dias (até 22/12/2026: confirmação DOI)",
  produto: "diaria",
  etapa: "ativacao",
  definicao:
    `DEFINIÇÃO MUDA em ${ABERTURA_DEFINICAO_DESDE} (#16571, cadastro do Brasil passa a nascer ativo). ` +
    "Safras desde essa data — razão: quantos da safra de D abriram alguma edição enviada em até 7 dias do cadastro ÷ " +
    "cadastros da safra com dado de abertura (denominador sem os sem dado; 30 dias na decomposicao 'canal'); só entra " +
    "com a janela inteira passada. Safras anteriores — " +
    "razão: quantos da safra de D (created com state inactive no snapshot diário de D) " +
    "registraram confirmação (state=active) até a maturação de 48h ÷ tamanho da safra (denominador = safra " +
    "do dia D, fixado no snapshot de criação, nunca encolhe). Nunca renderiza com n<5. " +
    "decomposicao 'canal' devolve a taxa por canal pago do cadastro (utm_source do Kit: google-ads/meta-ads/" +
    "microsoft-ads/orgânico/desconhecido, #8548), com o mesmo piso de n<5 por canal.",
  unidade: "razao",
  direcao: "maior-melhor",
  fonte:
    "scripts/subscriber-state-snapshot.ts (snapshot diário id/state/created_at do Kit) — " +
    "buildDoiConfirmationCohort compara o snapshot do dia D com o snapshot de maturação (D+48h)",
  decomposicoes: ["canal"],
  async computar(args) {
    validarDecomposicao(doiConfirmacaoDiaDef, args.decomposicao);
    const { cohort, motivoIndeterminado, semFiltroDoi, abertura } = args.deps;
    if (abertura) return computarAbertura(args, abertura);
    // #8552 (a): quando o snapshot do dia carrega `doi_form` (participação em
    // KIT_DOI_FORM_ID), `buildDoiConfirmationCohort` já restringe a safra a
    // quem estava vinculado ao form; sem esse dado (snapshots antigos) a safra
    // é "todo inactive criado no dia". Sem `cohort` resolvido (snapshots
    // insuficientes — a safra de D precisa do snapshot de D e de um snapshot
    // >= D+48h), segue `indeterminado` com o motivo específico do chamador.
    if (!cohort || cohort.length === 0) {
      return indeterminado(
        args.janela,
        motivoIndeterminado ??
          "safra de confirmação DOI não resolvida (sem snapshots suficientes — ver scripts/subscriber-state-snapshot.ts)",
      );
    }
    if (cohort.length < DOI_CONFIRMACAO_MIN_N) {
      return indeterminado(
        args.janela,
        `safra de ${cohort.length} assinante(s) — abaixo do piso de n=${DOI_CONFIRMACAO_MIN_N}, nunca renderiza`,
      );
    }
    const confirmados = cohort.filter((m) => m.confirmed).length;
    const series = args.decomposicao === "canal" ? doiConfirmacaoPorCanal(cohort) : undefined;
    if (semFiltroDoi) {
      const r = piso(
        confirmados / cohort.length,
        args.janela,
        null,
        "sem-filtro-doi: snapshot do dia sem participação no form DOI — a safra inclui quem nunca foi vinculado (órfãos), então a taxa é um piso",
      );
      return series ? { ...r, series } : r;
    }
    return exato(confirmados / cohort.length, args.janela, null, series);
  },
};

// ---------------------------------------------------------------------------
// doi-orfaos — reusa findKitDoiOrphans, zero reimplementação do predicado
// ---------------------------------------------------------------------------

export interface DoiOrfaosDeps extends MetricDeps {
  inactiveSubscribers: readonly Pick<KitSubscriberSummary, "id" | "email_address" | "state" | "created_at">[];
  formSubscriberIds: ReadonlySet<number>;
  /** ISO 8601 — instante da checagem, injetável para teste determinístico. */
  now: string;
}

const doiOrfaosDef: MetricDef<DoiOrfaosDeps> = {
  id: "doi-orfaos",
  nome: "Órfãos do double opt-in",
  produto: "diaria",
  etapa: "ativacao",
  definicao:
    `Kit subscribers em state='inactive' com created_at com idade >= ${ORPHAN_THRESHOLD_HOURS}h e ausentes ` +
    "do form KIT_DOI_FORM_ID (findKitDoiOrphans) — perda de ativação por defeito, nunca somada a desinteresse.",
  unidade: "contagem",
  direcao: "menor-melhor",
  fonte: "listAllKitSubscribers({status:'inactive'}) + listAllFormSubscribers(doiFormId, {status:'all'})",
  decomposicoes: [],
  async computar(args) {
    validarDecomposicao(doiOrfaosDef, args.decomposicao);
    const now = new Date(args.deps.now);
    if (Number.isNaN(now.getTime())) {
      return indeterminado(args.janela, `deps.now inválido: "${args.deps.now}"`);
    }
    const orphans: KitDoiOrphan[] = findKitDoiOrphans(args.deps.inactiveSubscribers, args.deps.formSubscriberIds, now);
    return exato(orphans.length, args.janela, args.deps.now);
  },
};

// ---------------------------------------------------------------------------
// base-ativa
// ---------------------------------------------------------------------------

export interface BaseAtivaDeps extends MetricDeps {
  /** Snapshot mais recente da Beehiiv (`data/beehiiv-backup/{data}/`),
   *  `null` quando não há nenhum. */
  beehiiv: { date: string; active: number } | null;
  /** Contagem viva do Kit (`state='active'`), `null` quando indisponível. */
  kitActive: number | null;
  /** `AAAA-MM-DD` BRT — "hoje" injetado pelo chamador (testável). */
  hoje: string;
  /** Contagem DEDUPLICADA cross-plataforma (#7916, fatia 4/N —
   *  `getCrossPlatformActiveSummary`, `diaria-subscribers-db.ts`):
   *  `COUNT(DISTINCT subscriber_id)` ativo em qualquer plataforma coberta
   *  pelo store `diaria-subscribers` (#6464), já deduplicado por
   *  `diaria-subscribers-identity-resolve.ts` (#6589) quando a identidade
   *  cross-plataforma foi resolvida. `undefined`/`null` (opcional, pra não
   *  quebrar chamador que ainda não abriu o store) faz `computar` cair no
   *  caminho legado (`beehiiv.active + kitActive`, soma ingênua que DOBRA a
   *  contagem de qualquer assinante ativo em 2+ plataformas — ex: alguém
   *  migrado de Beehiiv pro Kit ainda aparecendo "active" nas duas fontes
   *  durante a janela de transição, #7922). Quando presente, SEMPRE
   *  preferido sobre a soma ingênua — é estritamente mais correto, nunca
   *  pior, mesmo quando igual (nenhum assinante multi-plataforma na base). */
  crossPlatformActive?: number | null;
  /** `MAX(updated_at)` das linhas que compõem `crossPlatformActive` — ver
   *  docstring de `CrossPlatformActiveSummary.asOf`. Só relevante quando
   *  `crossPlatformActive != null`; `undefined`/`null` faz o `frescor` do
   *  resultado cair pro `beehiiv.date`/`hoje` de sempre. */
  crossPlatformAsOf?: string | null;
}

const baseAtivaDef: MetricDef<BaseAtivaDeps> = {
  id: "base-ativa",
  nome: "Base ativa",
  produto: "diaria",
  etapa: "saude",
  definicao:
    "Preferencial (#7916, fatia 4/N), quando deps.crossPlatformActive está presente: COUNT(DISTINCT subscriber_id) " +
    "ativo em qualquer plataforma coberta pelo store diaria-subscribers (#6464), já deduplicado por identidade " +
    "cross-plataforma — 1 assinante ativo em 2+ plataformas conta 1, nunca 2. Fallback (sem o dado do store): " +
    "Beehiiv COUNT(status='active') no snapshot mais recente (frescor = data do snapshot) SOMADO a Kit " +
    "COUNT(state='active') via leitura viva — enums diferentes, predicado NÃO compartilhado — soma que PODE " +
    "dobrar assinante multi-plataforma, por isso é só fallback. decomposicao 'plataforma' sempre devolve as " +
    "contagens Beehiiv/Kit separadas (não deduplicadas entre si), mesmo quando o total usado é o deduplicado.",
  unidade: "contagem",
  direcao: "maior-melhor",
  fonte: "data/diaria-subscribers/diaria-subscribers.db (preferencial) ou data/beehiiv-backup/{YYYY-MM-DD}/subscribers.jsonl + leitura viva do Kit (fallback)",
  decomposicoes: ["plataforma"],
  async computar(args) {
    validarDecomposicao(baseAtivaDef, args.decomposicao);
    const { beehiiv, kitActive, hoje, crossPlatformActive, crossPlatformAsOf } = args.deps;
    if (beehiiv === null && kitActive === null && crossPlatformActive == null) {
      return indeterminado(args.janela, "nenhum snapshot Beehiiv, leitura Kit nem store diaria-subscribers disponível");
    }
    const series: MetricSeriesPoint[] | undefined =
      args.decomposicao === "plataforma"
        ? [
            { chave: "beehiiv", valor: beehiiv?.active ?? null },
            { chave: "kit", valor: kitActive },
          ]
        : undefined;
    // Caminho DEDUPLICADO (#7916, fatia 4/N) — sempre preferido quando
    // disponível, independente do que beehiiv/kitActive dizem: é
    // estritamente mais correto que a soma ingênua abaixo (nunca pior,
    // mesmo quando o resultado numérico coincide). PISO, nunca exato — ver
    // docstring de `CrossPlatformActiveSummary` (`diaria-subscribers-db.ts`):
    // identidade cross-plataforma ainda não resolvida conta 2x, do mesmo
    // jeito que a soma ingênua contaria.
    if (crossPlatformActive != null) {
      const result = piso(
        crossPlatformActive,
        args.janela,
        crossPlatformAsOf ?? beehiiv?.date ?? hoje,
        "contagem deduplicada cross-plataforma (#7916): COUNT(DISTINCT subscriber_id) ativo via identity resolution " +
          "do store diaria-subscribers (#6464/#6589) — PISO, não exato, porque identidade ainda não resolvida entre " +
          "plataformas conta como 2 subscribers distintos (mesma ressalva de leitor-v1 cross-plataforma). A soma " +
          "ingênua beehiiv+kit não é usada aqui por poder dobrar assinante ativo em 2+ plataformas.",
      );
      if (series) result.series = series;
      return result;
    }
    // Fallback legado — soma ingênua, sem dedup de identidade (comportamento
    // de antes da fatia 4/N, mantido pra chamador que ainda não abriu o
    // store diaria-subscribers).
    const total = (beehiiv?.active ?? 0) + (kitActive ?? 0);
    if (beehiiv && beehiiv.date !== hoje) {
      const result = piso(
        total,
        args.janela,
        beehiiv.date,
        `snapshot Beehiiv de ${beehiiv.date}, "hoje" é ${hoje} — a base só cai entre snapshots, este número é um PISO`,
      );
      if (series) result.series = series;
      return result;
    }
    const result = exato(total, args.janela, beehiiv?.date ?? hoje);
    if (series) result.series = series;
    return result;
  },
};

// ---------------------------------------------------------------------------
// leitor-v1 — só Beehiiv (docstring de leitor.ts proíbe somar com Kit)
// ---------------------------------------------------------------------------

export interface LeitorV1Deps extends MetricDeps {
  subscribers: readonly BeehiivSubscriberStatsShape[];
  snapshotDate: string;
}

const leitorV1Def: MetricDef<LeitorV1Deps> = {
  id: "leitor-v1",
  nome: "Leitores (v1)",
  produto: "diaria",
  etapa: "saude",
  definicao:
    "summarizeLeitores sobre o snapshot Beehiiv mais recente: status=active AND total_received>=20 AND " +
    "(total_unique_clicked / total_received) >= 2% (denominador = total_received, NUNCA stats.click_rate, " +
    "que é clique÷abertura). Só Beehiiv — Kit fica de fora (contadores zeram no cutover, decisão do editor).",
  unidade: "contagem",
  direcao: "maior-melhor",
  fonte: "data/beehiiv-backup/{YYYY-MM-DD}/subscribers.jsonl",
  decomposicoes: [],
  async computar(args) {
    validarDecomposicao(leitorV1Def, args.decomposicao);
    const { subscribers, snapshotDate } = args.deps;
    if (subscribers.length === 0) {
      return indeterminado(args.janela, `snapshot ${snapshotDate} sem subscribers`);
    }
    const summary = summarizeLeitores(
      subscribers as unknown as Parameters<typeof summarizeLeitores>[0],
      LEITOR_V1_THRESHOLDS,
      snapshotDate,
    );
    if (summary.subscribers_missing_stats / summary.total_subscribers >= MISSING_STATS_WARN_FRACTION) {
      return indeterminado(
        args.janela,
        `snapshot ${snapshotDate}: ${summary.subscribers_missing_stats}/${summary.total_subscribers} sem "stats" — sem dado de engajamento confiável`,
        snapshotDate,
      );
    }
    return exato(summary.leitores_v1, args.janela, snapshotDate);
  },
};

// ---------------------------------------------------------------------------
// abertura-1a-edicao / primeiro-clique-14d — ativação por coorte (#7183)
// ---------------------------------------------------------------------------

export interface AtivacaoCoorteMetricDeps extends MetricDeps {
  /** Registros já resolvidos (identidade, `created` mais antigo entre
   *  snapshots, denominador, abertura/clique) — o chamador resolve a fonte
   *  (store do #6464). SEM I/O aqui. */
  registros(janela: Janela): AtivacaoCoorteSubscriberInput[] | Promise<AtivacaoCoorteSubscriberInput[]>;
  /** Epoch seconds UTC — "agora" injetado (testável), usado só pra maturação
   *  de `primeiro-clique-14d`. */
  now: number;
  /** `true` quando o resultado depende de casamento de identidade
   *  cross-plataforma do store (#6464) ainda incerto — rebaixa a
   *  `qualidade` pra `piso` com `CROSS_PLATFORM_FLOOR_NOTE`. */
  crossPlatformFloor?: boolean;
}

function toMetricResult(r: AtivacaoCoorteResult, janela: Janela, frescor: string | null): MetricResult {
  if (r.qualidade === "indeterminado") {
    return indeterminado(janela, r.motivo ?? "indeterminado", frescor);
  }
  const result: MetricResult =
    r.qualidade === "piso"
      ? piso(r.valor as number, janela, frescor, r.motivo ?? "piso")
      : exato(r.valor as number, janela, frescor);
  return result;
}

function porClasseSeries(r: AtivacaoCoorteResult): MetricSeriesPoint[] {
  return (Object.keys(r.porClasse) as AcquisitionClass[]).map((chave) => {
    const c = r.porClasse[chave];
    return { chave, valor: c.denom > 0 ? c.numeradorResolvido / c.denom : null };
  });
}

const aberturaPrimeiraEdicaoDef: MetricDef<AtivacaoCoorteMetricDeps> = {
  id: "abertura-1a-edicao",
  nome: "Abertura da 1ª edição recebida (por coorte)",
  produto: "diaria",
  etapa: "ativacao",
  definicao:
    "razão: safra de cadastro D que abriu a 1ª edição recebida (status ∈ {opened,clicked} OU total_opened>0, " +
    "deriveBeehiivEventTypes) ÷ safra de D que recebeu ≥1 edição (denominador = recebeuAoMenosUma, mesmo " +
    "denominador de primeiro-clique-14d). Membro com 1º post 100% stub (#7181 F9) fica fora do numerador " +
    "resolvido mas dentro do denominador — qualidade cai pra piso (algum não-resolvido) ou indeterminado " +
    "(todos não-resolvidos). decomposicao 'classe' devolve a taxa por classe de aquisição de #7173.",
  unidade: "razao",
  direcao: "maior-melhor",
  fonte: "store do #6464 (subscriber/subscription/event, platform=beehiiv) via deriveBeehiivEventTypes",
  decomposicoes: ["classe"],
  async computar(args) {
    validarDecomposicao(aberturaPrimeiraEdicaoDef, args.decomposicao);
    const registros = await args.deps.registros(args.janela);
    let r = computeAberturaPrimeiraEdicao(registros);
    if (args.deps.crossPlatformFloor) r = applyCrossPlatformFloor(r);
    const result = toMetricResult(r, args.janela, null);
    if (args.decomposicao === "classe" && result.qualidade !== "indeterminado") {
      result.series = porClasseSeries(r);
    }
    return result;
  },
};

const primeiroClique14dDef: MetricDef<AtivacaoCoorteMetricDeps> = {
  id: "primeiro-clique-14d",
  nome: "1º clique em até 14 dias (por coorte)",
  produto: "diaria",
  etapa: "ativacao",
  definicao:
    "razão: safra de cadastro D com ≥1 clique (status='clicked' OU total_clicked>0, deriveBeehiivEventTypes) " +
    "com ts ≤ created + 14 dias ÷ safra de D que recebeu ≥1 edição (denominador = recebeuAoMenosUma, mesmo " +
    "denominador de abertura-1a-edicao). Coorte com qualquer membro do denominador ainda a menos de 14 dias " +
    "de casa devolve indeterminado — nunca uma taxa parcial que sobe sozinha. decomposicao 'classe' devolve " +
    "a taxa por classe de aquisição de #7173.",
  unidade: "razao",
  direcao: "maior-melhor",
  fonte: "store do #6464 (subscriber/subscription/event, platform=beehiiv) via deriveBeehiivEventTypes",
  decomposicoes: ["classe"],
  async computar(args) {
    validarDecomposicao(primeiroClique14dDef, args.decomposicao);
    const registros = await args.deps.registros(args.janela);
    let r = computePrimeiroClique14d(registros, args.deps.now);
    if (args.deps.crossPlatformFloor) r = applyCrossPlatformFloor(r);
    const result = toMetricResult(r, args.janela, null);
    if (args.decomposicao === "classe" && result.qualidade !== "indeterminado") {
      result.series = porClasseSeries(r);
    }
    return result;
  },
};

// ---------------------------------------------------------------------------
// Topo de funil GA4 — sessoes-dia, sessoes-por-classe-dia,
// conversao-visita-cadastro (#7184, fatia 12 do épico #7172)
// ---------------------------------------------------------------------------

/** Fuso de relatório da propriedade GA4 516813959 — confirmar em Admin >
 *  Property Settings > Reporting time zone. Documentado aqui, não só em
 *  prosa solta, porque a fronteira de dia BRT do épico (#7172) vale tanto
 *  para o numerador (cadastros) quanto para o denominador (sessões) — uma
 *  razão entre agregados só é válida com janelas iguais. Se a propriedade
 *  não estiver em `America/Sao_Paulo`, quem monta `Ga4SessionInput.dia`
 *  precisa converter a partir da dimensão `date` do GA4 (UTC ou o fuso
 *  configurado) antes de agregar — este módulo não faz I/O nem sabe ler
 *  Admin da propriedade, só documenta a exigência para o CHAMADOR. */
const GA4_REPORT_TIMEZONE_ASSUMED = "America/Sao_Paulo";
void GA4_REPORT_TIMEZONE_ASSUMED; // documentação p/ o chamador (ga4-sync.ts) — ainda não consumida (#7184)

export interface Ga4SessionInput {
  /** Dia BRT (`AAAA-MM-DD`) já resolvido pelo chamador — mesma disciplina
   *  de `AcquisitionRecordInput.dia`. */
  dia: string;
  sessionSource?: string | null;
  sessionMedium?: string | null;
  hostName?: string | null;
  /** Sessões da linha (a API devolve como string). */
  sessions: number;
}

export interface Ga4TrafficMetricDeps extends MetricDeps {
  /** Linhas do relatório fino (`channel`, `ga4-sync.ts`) do(s) dia(s)
   *  pedidos — o CHAMADOR resolve a fonte (`data/ga4-cache/*.json`). SEM
   *  I/O aqui, mesmo padrão de `AcquisitionMetricDeps.registros`. **O
   *  glob deve excluir `*.partial-*.json`** (#8015 — nome reservado pro
   *  snapshot de um `--end` != "yesterday" do `ga4-sync.ts`; nunca é a
   *  janela completa do dia e não é autoritativo pra série histórica). */
  sessoes(janela: Janela): Ga4SessionInput[] | Promise<Ga4SessionInput[]>;
  /** `data/metrics/captura-log.jsonl` (F2) — mesmo uso de
   *  `AcquisitionMetricDeps.capturaLog`: decide INDETERMINADO por dia sem
   *  coleta GA4, nunca conta sessão. Fonte separada de `AcquisitionMetricDeps`
   *  porque a coleta GA4 (`Diaria-GA4-Sync`) e a de cadastro têm cadências e
   *  falhas independentes. */
  capturaLogGa4: readonly CapturaLogEntry[];
}

/** Núcleo compartilhado por `sessoes-dia`/`sessoes-por-classe-dia`: aplica a
 *  allowlist de `hostName` e classifica cada linha nas 6 classes de F1.
 *  Nunca soma host fora da allowlist — linhas descartadas ficam em
 *  `unclassifiedHosts`, disponíveis para quem quiser expor a conferência
 *  (não incluído no `MetricResult` desta fatia, ver "Fora de escopo" da
 *  issue). */
async function aggregateGa4Sessions(
  janela: Janela,
  deps: Ga4TrafficMetricDeps,
): Promise<{ aggregate: { total: number; porClasse: Record<AcquisitionClass, number>; frescor: string | null } } | { indeterminado: MetricResult }> {
  const dias = enumerarDiasInclusive(janela.de, janela.ate);
  const diasFaltando = dias.filter((d) => !hasCaptureOnDay(deps.capturaLogGa4, d));
  if (diasFaltando.length > 0) {
    return { indeterminado: indeterminado(janela, `sem coleta GA4 em ${diasFaltando.join(", ")}`) };
  }
  const raw = await deps.sessoes(janela);
  const { included } = filterByHostAllowlist(
    raw.map((r) => ({ sessionSource: r.sessionSource ?? undefined, sessionMedium: r.sessionMedium ?? undefined, hostName: r.hostName ?? undefined, sessions: String(r.sessions ?? 0) })),
  );
  const porClasse = aggregateGa4SessionsByClasse(included);
  const total = (Object.values(porClasse) as number[]).reduce((a, b) => a + b, 0);
  return {
    aggregate: { total, porClasse, frescor: latestCapturedAtForDays(deps.capturaLogGa4, dias) },
  };
}

const sessoesDiaDef: MetricDef<Ga4TrafficMetricDeps> = {
  id: "sessoes-dia",
  nome: "Sessões por dia (topo de funil)",
  produto: "diaria",
  etapa: "aquisicao",
  definicao:
    "SUM(sessions) do relatório fino GA4 (date,sessionSource,sessionMedium,sessionCampaignName,hostName) " +
    `restrito à allowlist de hostName [${GA4_HOSTNAME_ALLOWLIST.join(", ")}] (host fora da allowlist nunca ` +
    "entra, mesmo que a propriedade GA4 516813959 cubra o Vigil.ia.br inteiro). decomposicao 'classe' " +
    "devolve as 6 classes de #7173, classificadas por GA4_SOURCE_MEDIUM_CLASSE_TABLE (ga4-channel.ts) — " +
    "NUNCA sessionDefaultChannelGroup, que é só coluna de conferência.",
  unidade: "contagem",
  direcao: "maior-melhor",
  fonte: "data/ga4-cache/*.json, exceto *.partial-*.json (#8015) (relatório 'channel') + data/metrics/captura-log.jsonl (F2)",
  decomposicoes: ["classe"],
  async computar(args) {
    validarDecomposicao(sessoesDiaDef, args.decomposicao);
    const result = await aggregateGa4Sessions(args.janela, args.deps);
    if ("indeterminado" in result) return result.indeterminado;
    const { total, porClasse, frescor } = result.aggregate;
    if (args.decomposicao === "classe") {
      return exato(total, args.janela, frescor, classeSeries(porClasse));
    }
    return exato(total, args.janela, frescor);
  },
};

const sessoesPorClasseDiaDef: MetricDef<Ga4TrafficMetricDeps> = {
  id: "sessoes-por-classe-dia",
  nome: "Sessões por classe de aquisição, por dia",
  produto: "diaria",
  etapa: "aquisicao",
  definicao:
    "sessoes-dia SEMPRE decomposto por classe (série obrigatória) — mesma agregação, apresentação " +
    "dedicada para o painel de topo de funil não depender de pedir decomposicao='classe' explicitamente.",
  unidade: "contagem",
  direcao: "maior-melhor",
  fonte: "mesma fonte de sessoes-dia",
  decomposicoes: ["classe"],
  async computar(args) {
    validarDecomposicao(sessoesPorClasseDiaDef, args.decomposicao);
    const result = await aggregateGa4Sessions(args.janela, args.deps);
    if ("indeterminado" in result) return result.indeterminado;
    const { total, porClasse, frescor } = result.aggregate;
    return exato(total, args.janela, frescor, classeSeries(porClasse));
  },
};

/** Piso da janela de `conversao-visita-cadastro` — herdado do numerador
 *  (KIT_SERIES_FLOOR, a série instrumentada do Kit começa em 25/08/2026).
 *  Uma razão entre agregados só é válida com janelas iguais; o numerador
 *  não existe antes disso, então a razão também não.
 *
 *  **Aviso do #6980 (PR #7035, mergeado 01/09/2026):** até essa data,
 *  `CLIENT_UTM_SOURCE_ALLOWED_PREFIXES` aceitava o prefixo `ads-*`, que os 3
 *  `utm_source` reais (`google-ads`/`microsoft-ads`/`meta-ads`) nunca
 *  batiam — todo cadastro de campanha paga caía no default em silêncio. O
 *  NUMERADOR da classe `pago` (cadastros-dia) antes de 01/09/2026 é
 *  subestimado enquanto o DENOMINADOR GA4 (`sessionMedium=cpc`) não é —
 *  `conversao-visita-cadastro` da classe `pago` anterior a essa data sai
 *  artificialmente baixa e não deve ser lida como sinal. */
const CONVERSAO_VISITA_CADASTRO_WINDOW_FLOOR = KIT_SERIES_FLOOR;

export interface ConversaoVisitaCadastroDeps extends Ga4TrafficMetricDeps, AcquisitionMetricDeps {}

const conversaoVisitaCadastroDef: MetricDef<ConversaoVisitaCadastroDeps> = {
  id: "conversao-visita-cadastro",
  nome: "Conversão visita → cadastro, por classe",
  produto: "diaria",
  etapa: "aquisicao",
  definicao:
    "razão POR CLASSE: cadastros-dia (F4, decomposicao 'classe') ÷ sessoes-por-classe-dia (denominador = " +
    "sessões GA4 da classe, allowlist de hostName aplicada). NÃO é funil rastreado — não existe join por " +
    "pessoa entre visita e cadastro (o worker de cadastro não captura client_id/_ga/gclid); é razão entre " +
    "dois agregados independentes. Classe com só um dos dois lados sai como sem-par (nunca 0% nem Infinity). " +
    `Janela mínima = ${KIT_SERIES_FLOOR} (piso do numerador, série do Kit).`,
  unidade: "razao",
  direcao: "maior-melhor",
  fonte: "sessoes-por-classe-dia (GA4) + cadastros-dia decomposicao 'classe' (F4) — nunca recomputado aqui",
  decomposicoes: ["classe"],
  async computar(args) {
    validarDecomposicao(conversaoVisitaCadastroDef, args.decomposicao);
    if (args.janela.de < CONVERSAO_VISITA_CADASTRO_WINDOW_FLOOR) {
      return indeterminado(
        args.janela,
        `janela começa antes de ${CONVERSAO_VISITA_CADASTRO_WINDOW_FLOOR} — numerador (cadastros-dia) não ` +
          "existe antes do piso da série instrumentada do Kit",
      );
    }
    const sessoesResult = await aggregateGa4Sessions(args.janela, args.deps);
    if ("indeterminado" in sessoesResult) return sessoesResult.indeterminado;
    const cadastrosResult = await aggregateAcquisition(args.janela, args.deps);
    if ("indeterminado" in cadastrosResult) return cadastrosResult.indeterminado;

    const rows = computeConversaoPorClasse(sessoesResult.aggregate.porClasse, cadastrosResult.aggregate.porClasse);
    const frescor = [sessoesResult.aggregate.frescor, cadastrosResult.aggregate.frescor].sort().pop() ?? null;
    const okRows = rows.filter((r) => r.status === "ok");
    const totalSessoes = sessoesResult.aggregate.total;
    const totalCadastros = cadastrosResult.aggregate.total;
    const valorAgregado = totalSessoes > 0 ? totalCadastros / totalSessoes : null;
    const series: MetricSeriesPoint[] = rows.map((r) => ({ chave: r.classe, valor: r.conversao }));
    const semParClasses = rows.filter((r) => r.status !== "ok").map((r) => r.classe);
    const motivo =
      "razão entre agregados sem join por pessoa (nenhum client_id/_ga/gclid capturado no cadastro)" +
      (semParClasses.length > 0 ? ` — classes sem par: ${semParClasses.join(", ")}` : "") +
      (okRows.length === 0 ? " — nenhuma classe com os dois lados presentes nesta janela" : "");
    if (okRows.length === 0 || valorAgregado === null) {
      return { valor: null, janela: args.janela, frescor, qualidade: "indeterminado", motivo, series };
    }
    // Faixa degenerada (min === max) — a UI mostra só o valor; o rótulo só
    // existiria se o teto divergisse do piso.
    const result = faixa(valorAgregado, valorAgregado, args.janela, frescor, motivo, "sem join por pessoa");
    result.series = series;
    return result;
  },
};

// ---------------------------------------------------------------------------
// Valor — receita, ARPU, churn, conversão em apoiador, LTV e LTV÷CAC (#8423)
//
// Núcleo de cálculo em `scripts/lib/ltv.ts` (par canônico com este arquivo,
// mesmo padrão de `cac.ts`) — aqui só a adaptação pro contrato `MetricDef`
// (janela, qualidade, series). Todo insumo chega já resolvido em `deps`
// (cache da apoia.se, snapshots Beehiiv, config da Amazon, CAC por canal) —
// o CHAMADOR (`studio-metrics.ts`) faz o I/O, nunca este módulo.
// ---------------------------------------------------------------------------

export interface ReceitaMensalDeps extends MetricDeps {
  /** BRL por fonte no período — `null` EXPLÍCITO quando a fonte não tem
   *  dado confiável (cache congelado #4490, fonte nunca consultada).
   *  NUNCA `0` fabricado por ausência. */
  porFonte: Readonly<Record<string, number | null>>;
}

const receitaMensalDef: MetricDef<ReceitaMensalDeps> = {
  id: "receita-mensal",
  nome: "Receita mensal (bruta, por fonte)",
  produto: "diaria",
  etapa: "receita",
  definicao:
    "SOMA da receita BRUTA mensal das fontes com dado em deps.porFonte (ex: apoia.se, Amazon afiliado) — " +
    "só CAIXA, sem valor indireto de indicação/parceria (decisão do editor, #8423). Fonte com valor null é " +
    "EXCLUÍDA da soma (nunca tratada como R$0); decomposicao 'fonte' sempre lista o valor bruto de cada fonte " +
    "declarada (null incluso, pra a ausência ficar visível).",
  unidade: "brl",
  direcao: "maior-melhor",
  fonte: "data/apoia-se/{campanha}/{YYYY-MM}.json (apoia.se, via readMonthCache) + config manual da Amazon (sem fonte automatizada, #8423)",
  decomposicoes: ["fonte"],
  async computar(args) {
    validarDecomposicao(receitaMensalDef, args.decomposicao);
    const { totalRevenueBrl, fontesComDado, fontesSemDado } = sumRevenueBySource(args.deps.porFonte);
    const series: MetricSeriesPoint[] | undefined =
      args.decomposicao === "fonte"
        ? Object.entries(args.deps.porFonte).map(([chave, valor]) => ({ chave, valor }))
        : undefined;
    if (fontesComDado.length === 0) {
      const result = indeterminado(
        args.janela,
        `nenhuma fonte de receita com dado no período (${fontesSemDado.join(", ") || "nenhuma fonte declarada"})`,
      );
      if (series) result.series = series;
      return result;
    }
    if (fontesSemDado.length > 0) {
      const result = piso(
        totalRevenueBrl as number,
        args.janela,
        null,
        `PISO — fonte(s) sem dado no período, excluída(s) da soma: ${fontesSemDado.join(", ")}`,
      );
      if (series) result.series = series;
      return result;
    }
    const result = exato(totalRevenueBrl as number, args.janela, null);
    if (series) result.series = series;
    return result;
  },
};

export interface ArpuAtivoDeps extends MetricDeps {
  /** Mesma forma de `ReceitaMensalDeps.porFonte` — o chamador resolve UMA
   *  vez e passa pras duas métricas (`receita-mensal` e esta). */
  porFonte: Readonly<Record<string, number | null>>;
  /** Base ativa do período — mesma fonte de `base-ativa`. */
  baseAtiva: number | null;
}

const arpuAtivoDef: MetricDef<ArpuAtivoDeps> = {
  id: "arpu-ativo",
  nome: "ARPU (receita por ativo)",
  produto: "diaria",
  etapa: "receita",
  definicao:
    "receita-mensal (soma das fontes com dado) ÷ base ativa do período (denominador = base ativa, mesma fonte " +
    "de base-ativa). PISO quando alguma fonte de receita está sem dado no período (nunca 0 fabricado); " +
    "indeterminado quando a base ativa ou TODAS as fontes de receita estão ausentes.",
  unidade: "brl",
  direcao: "maior-melhor",
  fonte: "receita-mensal (mesmos deps.porFonte) + base-ativa",
  decomposicoes: [],
  async computar(args) {
    validarDecomposicao(arpuAtivoDef, args.decomposicao);
    const r = computeArpu({ revenueBySource: args.deps.porFonte, activeBase: args.deps.baseAtiva });
    if (r.valor == null) return indeterminado(args.janela, r.motivo ?? "ARPU indisponível");
    if (r.fontesSemDado.length > 0) return piso(r.valor, args.janela, null, r.motivo ?? "PISO");
    return exato(r.valor, args.janela, null);
  },
};

export interface ChurnMensalDeps extends MetricDeps {
  /** TODAS as saídas observadas no período (inclui limpeza manual). */
  exits: readonly ChurnExitEvent[];
  /** E-mails normalizados de limpeza manual conhecida (ex:
   *  `data/analysis/descadastrados-manuais-2607.json`) — NUNCA desinteresse
   *  orgânico. */
  manualCleanupEmails: ReadonlySet<string>;
  /** Duração do período observado, em meses (pode ser fracionário). */
  periodMonths: number;
  /** Base ativa média do período — denominador. */
  avgActiveBase: number | null;
}

const churnMensalDef: MetricDef<ChurnMensalDeps> = {
  id: "churn-mensal",
  nome: "Churn mensal (orgânico × com limpeza manual)",
  produto: "diaria",
  etapa: "retencao",
  definicao:
    "razão: saídas no período ÷ (base ativa média × duração do período em meses) (denominador = base ativa " +
    "média × período). Devolvida como FAIXA — piso = churn ORGÂNICO (exclui e-mails de deps.manualCleanupEmails, " +
    "sempre <= o outro lado); teto = churn 'com limpeza' (TODAS as saídas, inclusive limpeza manual do editor). " +
    "decomposicao 'variante' devolve as duas leituras nomeadas ('organico', 'com_limpeza').",
  unidade: "razao",
  direcao: "menor-melhor",
  fonte: "diff de 2 snapshots Beehiiv (exits) + data/analysis/descadastrados-manuais-2607.json (limpeza manual conhecida)",
  decomposicoes: ["variante"],
  async computar(args) {
    validarDecomposicao(churnMensalDef, args.decomposicao);
    const r = computeChurnRate({
      exits: args.deps.exits,
      manualCleanupEmails: args.deps.manualCleanupEmails,
      periodMonths: args.deps.periodMonths,
      avgActiveBase: args.deps.avgActiveBase,
    });
    if (r.monthly == null) {
      return indeterminado(args.janela, r.motivo ?? "churn indisponível");
    }
    const series: MetricSeriesPoint[] | undefined =
      args.decomposicao === "variante"
        ? [
            { chave: "organico", valor: r.monthly.organico },
            { chave: "com_limpeza", valor: r.monthly.comLimpeza },
          ]
        : undefined;
    const result = faixa(
      r.monthly.organico,
      r.monthly.comLimpeza,
      args.janela,
      null,
      `faixa: piso = churn orgânico; teto = churn com limpeza manual (${r.manualCleanupExits} de ${r.totalExits} saída(s))`,
      "com limpeza manual",
    );
    if (series) result.series = series;
    return result;
  },
};

export interface ConversaoApoiadorDeps extends MetricDeps {
  apoiadores: number;
  /** Denominador — assinantes confirmados no grupo. */
  confirmados: number;
}

const conversaoApoiadorDef: MetricDef<ConversaoApoiadorDeps> = {
  id: "conversao-apoiador",
  nome: "Conversão em apoiador",
  produto: "apoio",
  etapa: "receita",
  definicao:
    "razão: apoiadores confirmados (vínculo por e-mail com a apoia.se) ÷ assinantes confirmados do grupo " +
    "(denominador = confirmados). Amostra minúscula (n de apoiadores < 5, #8423) nunca sai como número seco — " +
    "qualidade 'piso' com o n visível ao lado (1 apoiador a mais/menos move a taxa em dezenas de %).",
  unidade: "razao",
  direcao: "maior-melhor",
  fonte: "data/apoia-se/{campanha}/{YYYY-MM}.json (apoia.se) vinculado por e-mail ao grupo de assinantes",
  decomposicoes: [],
  async computar(args) {
    validarDecomposicao(conversaoApoiadorDef, args.decomposicao);
    const r = computeConversaoApoiador({ apoiadores: args.deps.apoiadores, confirmados: args.deps.confirmados });
    if (r.valor == null) return indeterminado(args.janela, r.motivo ?? "conversão em apoiador indisponível");
    if (r.qualidadeAmostra === "pequena") return piso(r.valor, args.janela, null, r.motivo ?? "amostra pequena");
    return exato(r.valor, args.janela, null);
  },
};

export interface LtvCaixaDeps extends MetricDeps {
  arpuMensal: number | null;
  churnMensalOrganico: number | null;
  churnMensalComLimpeza: number | null;
  /** Default `LTV_DEFAULT_HORIZON_MONTHS` (24) — só há ~12 meses de
   *  história, extrapolar além do horizonte é chute (#8423). */
  horizonMonths?: number;
}

const ltvCaixaDef: MetricDef<LtvCaixaDeps> = {
  id: "ltv-caixa",
  nome: "LTV de caixa (blended)",
  produto: "diaria",
  etapa: "receita",
  definicao:
    `LTV = ARPU_mensal × min(1/churn_mensal, horizonte em meses; default ${LTV_DEFAULT_HORIZON_MONTHS}). Devolvida ` +
    "como FAIXA — piso usa o churn 'com limpeza' (vida útil menor), teto usa o churn orgânico (vida útil maior, " +
    "mesmo truncamento de horizonte). Receita BRUTA, só caixa, uso principal é contexto de ranqueamento de CAC " +
    "(nunca gate de gasto — não reabre o teto revogado em #5235/#5236).",
  unidade: "brl",
  direcao: "maior-melhor",
  fonte: "arpu-ativo + churn-mensal (ambos já resolvidos pelo chamador)",
  decomposicoes: [],
  async computar(args) {
    validarDecomposicao(ltvCaixaDef, args.decomposicao);
    const horizonMonths = args.deps.horizonMonths ?? LTV_DEFAULT_HORIZON_MONTHS;
    const r = computeLtvCaixaFaixa({
      arpuMonthlyBrl: args.deps.arpuMensal,
      churnOrganicoMonthly: args.deps.churnMensalOrganico,
      churnComLimpezaMonthly: args.deps.churnMensalComLimpeza,
      horizonMonths,
    });
    if (r.faixa == null) return indeterminado(args.janela, r.motivo ?? "LTV indisponível");
    return faixa(
      r.faixa.min,
      r.faixa.max,
      args.janela,
      null,
      `faixa de LTV — horizonte de ${horizonMonths} meses`,
      "com churn orgânico",
    );
  },
};

export interface LtvPorOrigemClasseInput {
  conversaoApoiador: number | null;
  valorMedioApoiadorMensal: number | null;
  outrasFontesPerAtivoMensal?: number | null;
  /** Apoiadores confirmados desta classe — usado só como peso do "valor"
   *  blended (média ponderada entre classes), nunca recalcula a conversão. */
  n: number;
}

export interface LtvPorOrigemDeps extends MetricDeps {
  /** Uma entrada por classe de aquisição observada (#7173) — classe
   *  ausente do mapa é tratada como "sem dado nesta classe", nunca 0. */
  porClasse: Readonly<Partial<Record<AcquisitionClass, LtvPorOrigemClasseInput>>>;
  horizonMonths?: number;
}

const ltvPorOrigemDef: MetricDef<LtvPorOrigemDeps> = {
  id: "ltv-por-origem",
  nome: "LTV de caixa por origem de aquisição",
  produto: "diaria",
  etapa: "receita",
  definicao:
    "por classe de aquisição (#7173): LTV = (conversaoApoiador × valorMedioApoiadorMensal + " +
    "outrasFontesPerAtivoMensal) × horizonte em meses — bottom-up, sem depender de churn (a coorte é jovem " +
    "demais pra medir retenção própria). É o número que de fato serve de teto de CAC (a média da base engana: " +
    "quase todo apoiador vem da rede pessoal do editor, #8423). 'valor' é a média ponderada (peso = n de " +
    "apoiadores) entre as classes com LTV computável; decomposicao 'classe' sempre devolve o detalhe por classe.",
  unidade: "brl",
  direcao: "maior-melhor",
  fonte: "conversao-apoiador + apoiador-link.ts (vínculo por e-mail) por classe de acquisition-class.ts",
  decomposicoes: ["classe"],
  async computar(args) {
    validarDecomposicao(ltvPorOrigemDef, args.decomposicao);
    const horizonMonths = args.deps.horizonMonths ?? LTV_DEFAULT_HORIZON_MONTHS;
    const entries = Object.entries(args.deps.porClasse) as [AcquisitionClass, LtvPorOrigemClasseInput][];
    const perClasse = entries.map(([classe, input]) => ({
      classe,
      n: input.n,
      resultado: computeLtvPorOrigem({
        conversaoApoiador: input.conversaoApoiador,
        valorMedioApoiadorMensal: input.valorMedioApoiadorMensal,
        outrasFontesPerAtivoMensal: input.outrasFontesPerAtivoMensal,
        horizonMonths,
      }),
    }));
    const series: MetricSeriesPoint[] | undefined =
      args.decomposicao === "classe"
        ? perClasse.map(({ classe, resultado }) => ({ chave: classe, valor: resultado.valor }))
        : undefined;
    const comValor = perClasse.filter((c) => c.resultado.valor != null && c.n > 0);
    if (comValor.length === 0) {
      const result = indeterminado(
        args.janela,
        entries.length === 0
          ? "nenhuma classe informada em deps.porClasse"
          : "nenhuma classe com LTV computável (ver decomposicao='classe' pros motivos individuais)",
      );
      if (series) result.series = series;
      return result;
    }
    const pesoTotal = comValor.reduce((acc, c) => acc + c.n, 0);
    const blended = comValor.reduce((acc, c) => acc + (c.resultado.valor as number) * c.n, 0) / pesoTotal;
    const result = pesoTotal > 0
      ? exato(blended, args.janela, null, series)
      : piso(blended, args.janela, null, "peso (n de apoiadores) zero em todas as classes com LTV computável");
    return result;
  },
};

export interface LtvCacRatioDeps extends MetricDeps {
  /** LTV (BRL) por canal — já resolvido pelo chamador (ex: ltv-caixa ou
   *  ltv-por-origem mapeado pra classe do canal). */
  ltvPorCanal: Readonly<Record<string, number | null>>;
  /** Custo por assinante ATIVO por canal (gasto ÷ ativos do `CacRow`, via
   *  `computeCustoPorAtivo`) — mesma unidade do LTV, que é por ativo (#9023).
   *  Nunca `CacRow.custoPorLeitor`: leitor-v1 é população menor e a razão
   *  sairia subestimada por ~ativos/leitores. */
  custoPorCanal: Readonly<Record<string, number | null>>;
}

const ltvCacRatioDef: MetricDef<LtvCacRatioDeps> = {
  id: "ltv-cac-ratio",
  nome: "LTV ÷ CAC por canal",
  produto: "diaria",
  etapa: "receita",
  definicao:
    "razão por canal: LTV por ativo (deps.ltvPorCanal) ÷ custo por ATIVO do canal (denominador = " +
    "deps.custoPorCanal[canal] = gasto ÷ ativos do CacRow — mesma unidade do numerador, #9023; nunca o " +
    "custo por leitor, que é população menor). Contexto de ranqueamento de CAC, " +
    "NUNCA gate de gasto (não reabre o teto revogado em #5235/#5236, #8423). decomposicao 'canal' sempre " +
    "devolve a razão por canal; canal presente só de um lado (LTV sem CAC ou vice-versa) sai com valor null " +
    "na série, nunca 0/Infinity.",
  unidade: "razao",
  direcao: "maior-melhor",
  fonte: "ltv-caixa/ltv-por-origem + cac-report.ts (CacRow.spend ÷ CacRow.ativos)",
  decomposicoes: ["canal"],
  async computar(args) {
    validarDecomposicao(ltvCacRatioDef, args.decomposicao);
    const canais = new Set([...Object.keys(args.deps.ltvPorCanal), ...Object.keys(args.deps.custoPorCanal)]);
    const porCanal = [...canais].map((canal) => ({
      canal,
      resultado: computeLtvCacRatio({
        ltvBrl: args.deps.ltvPorCanal[canal] ?? null,
        custoPorAtivoBrl: args.deps.custoPorCanal[canal] ?? null,
      }),
    }));
    const series: MetricSeriesPoint[] | undefined =
      args.decomposicao === "canal" ? porCanal.map(({ canal, resultado }) => ({ chave: canal, valor: resultado.valor })) : undefined;
    const comValor = porCanal.filter((c) => c.resultado.valor != null);
    if (comValor.length === 0) {
      const result = indeterminado(
        args.janela,
        canais.size === 0 ? "nenhum canal informado" : "nenhum canal com LTV e CAC simultaneamente disponíveis",
      );
      if (series) result.series = series;
      return result;
    }
    const media = comValor.reduce((acc, c) => acc + (c.resultado.valor as number), 0) / comValor.length;
    return exato(media, args.janela, null, series);
  },
};

// ---------------------------------------------------------------------------
// O registry
// ---------------------------------------------------------------------------

/**
 * Fonte única — nasce com as 8 métricas de #7176 + as 2 de ativação por
 * coorte de #7183. `getMetric`/`METRICAS` são a superfície que F5 (#7177),
 * F6 (#7178) e F8 (#7180) importam.
 */
export const METRICAS: readonly MetricDef[] = [
  cadastrosDiaDef as MetricDef,
  cadastrosNaoPagoNaoReativacaoDiaDef as MetricDef,
  cadastrosOrganicosDiaDef as MetricDef,
  cadastrosIndeterminadosDiaDef as MetricDef,
  doiConfirmacaoDiaDef as MetricDef,
  doiOrfaosDef as MetricDef,
  baseAtivaDef as MetricDef,
  leitorV1Def as MetricDef,
  aberturaPrimeiraEdicaoDef as MetricDef,
  primeiroClique14dDef as MetricDef,
  sessoesDiaDef as MetricDef,
  sessoesPorClasseDiaDef as MetricDef,
  conversaoVisitaCadastroDef as MetricDef,
  receitaMensalDef as MetricDef,
  arpuAtivoDef as MetricDef,
  churnMensalDef as MetricDef,
  conversaoApoiadorDef as MetricDef,
  ltvCaixaDef as MetricDef,
  ltvPorOrigemDef as MetricDef,
  ltvCacRatioDef as MetricDef,
];

assertRegistryValido(METRICAS);

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printTable(): void {
  const rows = METRICAS.map((m) => ({
    id: m.id,
    produto: m.produto,
    etapa: m.etapa,
    unidade: m.unidade,
    direcao: m.direcao,
  }));
  console.table(rows);
}

export function main(argv: string[] = process.argv.slice(2)): void {
  if (argv.includes("--json")) {
    console.log(JSON.stringify(METRICAS.map(({ computar: _computar, ...rest }) => rest), null, 2));
    return;
  }
  printTable();
}

if (isMainModule(import.meta.url)) {
  main();
}
