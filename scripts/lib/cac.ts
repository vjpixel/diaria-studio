/**
 * cac.ts (#5236 Parte 2) — núcleo PURO do relatório de custo por leitor por
 * canal. Nenhuma função deste módulo toca disco/rede — `scripts/cac-report.ts`
 * (CLI) e `scripts/studio-ui/studio-ads.ts` (Studio) são os dois callers que
 * fazem I/O (ler snapshot, ler `spend.csv`, ler mapa de origem) e chamam
 * `buildCacReport` com os dados já carregados. Mesmo padrão de
 * `cohort-engagement.ts`/`leitor.ts`/`build-origem-map.ts` — puro e
 * testável sem fixture em disco.
 *
 * **Reuso, não reimplementação (requisito explícito da issue):** o
 * agrupamento por origem, a mediana/média de recebidas e os qualificadores
 * de amostra (instável/pequena/vazia) vêm DIRETO de
 * `scripts/cohort-engagement.ts` (`computeGroupEngagement`, `resolveGroupKey`,
 * `normalizeKey`) — este módulo não reescreve esse cálculo, só o aplica sobre
 * dados vindos de um SNAPSHOT LOCAL (`beehiiv-backup-snapshots.ts`) em vez de
 * um fetch ao vivo da Beehiiv (guard de publicação: nenhum script aqui toca a
 * API Beehiiv).
 *
 * **`leitor-v1` é uma unidade DIFERENTE de "leitor" no sentido de
 * `cohort-engagement.ts`.** `GroupEngagement.leitores` ali é
 * `open_rate >= threshold` — mas `open_rate` por assinante não existe nos
 * snapshots locais (`BeehiivBackupSubscriber.stats` só tem
 * `total_received`/`total_unique_clicked`/`total_unique_opened`/`click_rate`,
 * ver `beehiiv-backup-snapshots.ts`). Por isso este módulo NUNCA lê
 * `GroupEngagement.leitores` — conta leitor-v1 (CTR real, `scripts/lib/leitor.ts`)
 * separadamente via `isLeitorV1`. `abertura_agregada` (Σabertos ÷ Σrecebidas)
 * continua vindo de `computeGroupEngagement` normalmente — esse cálculo não
 * depende de `open_rate` por assinante.
 *
 * **Filtro de contas internas/teste ANTES de agrupar (nota do self-review de
 * #5235, endereçada aqui).** `build-origem-map.ts` não filtra
 * `INTERNAL_EMAILS`/contas de teste nem normaliza email antes de indexar —
 * este módulo faz as duas coisas antes de qualquer agregação por canal
 * (`filterInternalAndTestSubscribers`, `buildNormalizedOrigemIndex`), pra
 * não distorcer custo por canal com o próprio editor/QA misturado nos
 * dados.
 *
 * **O canal Beehiiv Boosts é ESTIMADO, nunca medido por grupo.** Boost
 * (Recommendations pagas da Beehiiv) não tem uma chave de atribuição estável
 * em `utm_source`/`referring_site` no snapshot — ao contrário de Google Ads
 * (`android.googlequicksearchbox` e afins, confirmado em #5254) e LinkedIn
 * (`utm_source`/`referring_site` contendo "linkedin"). Em vez de arriscar um
 * match ambíguo/silencioso, o custo por leitor do boost é uma FAIXA
 * (mín–máx) derivada da proporção `157 faturados / 233 leads totais`
 * (números da análise #4466/#5236 — 157 faturados historicamente viraram
 * ~80 ativos e ~16 leitores) — nunca soma no total "medido" do relatório,
 * e nunca colapsa pra um ponto único (ver `computeBoostRange`).
 */

import {
  normalizeKey,
  resolveGroupKey,
  computeGroupEngagement,
  filterWindow,
  countMissingCreated,
  type EngagementSubscriber,
  type CohortWindow,
} from "../cohort-engagement.ts";
import { isLeitorV1, LEITOR_V1_THRESHOLDS, type LeitorInput, type LeitorThresholds } from "./leitor.ts";
import type { BeehiivBackupSubscriber } from "./beehiiv-backup-snapshots.ts";
import { INTERNAL_EMAILS, isTestAccount } from "./cohorts.ts";
import type { SpendRow } from "./aquisicao-spend.ts";
import {
  type ChannelKeySpec,
  CHANNEL_KEY_SPECS,
  RESERVED_CHANNEL_NAMES,
  assertValidChannelKeySpecs,
} from "./shared/channel-key-specs.ts";

// `ChannelKeySpec`/`CHANNEL_KEY_SPECS`/`RESERVED_CHANNEL_NAMES`/
// `assertValidChannelKeySpecs` movidas pra `scripts/lib/shared/channel-key-specs.ts`
// (#7173, Passo 1) — re-exportadas aqui, nenhum consumidor existente muda de import.
export { type ChannelKeySpec, CHANNEL_KEY_SPECS, RESERVED_CHANNEL_NAMES, assertValidChannelKeySpecs };

// ---------------------------------------------------------------------------
// Normalização de email + filtro interno/teste (endereça o achado do
// self-review de #5235 — ver docstring do módulo)
// ---------------------------------------------------------------------------

/** @pure */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

const NORMALIZED_INTERNAL_EMAILS = new Set(INTERNAL_EMAILS.map(normalizeEmail));

/** @pure */
export function isInternalOrTestEmail(email: string): boolean {
  if (NORMALIZED_INTERNAL_EMAILS.has(normalizeEmail(email))) return true;
  return isTestAccount(email);
}

/** Remove assinantes internos (editor/equipe, `INTERNAL_EMAILS`) e contas de
 *  teste (`isTestAccount`) ANTES de qualquer agregação por canal. Retorna
 *  também a contagem removida — nunca um filtro silencioso sem rastro.
 *  @pure */
export function filterInternalAndTestSubscribers<T extends { email: string }>(
  subs: T[],
): { kept: T[]; removedCount: number } {
  const kept: T[] = [];
  let removedCount = 0;
  for (const sub of subs) {
    if (isInternalOrTestEmail(sub.email)) {
      removedCount++;
      continue;
    }
    kept.push(sub);
  }
  return { kept, removedCount };
}

// ---------------------------------------------------------------------------
// Mapa de origem recuperada (#5235) — índice normalizado + aplicação
// ---------------------------------------------------------------------------

export interface OrigemEntryFields {
  utm_source: string;
  referring_site: string;
}

/** Índice `email normalizado → origem`, construído 1x a partir do JSON bruto
 *  de `origem-original.json` (que usa email cru, não normalizado — ver
 *  docstring do módulo). @pure */
export function buildNormalizedOrigemIndex(
  origem: Record<string, OrigemEntryFields>,
): Map<string, OrigemEntryFields> {
  const idx = new Map<string, OrigemEntryFields>();
  for (const [email, entry] of Object.entries(origem)) {
    idx.set(normalizeEmail(email), entry);
  }
  return idx;
}

/** Sobrescreve `utm_source`/`referring_site` de cada assinante com a origem
 *  recuperada, quando disponível (match por email normalizado). Assinante
 *  sem entrada no índice mantém os campos do snapshot como estão — o mapa de
 *  origem é aditivo/corretivo, nunca reduz cobertura. @pure */
export function applyOrigemOverride(
  subs: BeehiivBackupSubscriber[],
  origemIndex: Map<string, OrigemEntryFields>,
): BeehiivBackupSubscriber[] {
  if (origemIndex.size === 0) return subs;
  return subs.map((sub) => {
    const entry = origemIndex.get(normalizeEmail(sub.email));
    // `created: 0` = sem data de cadastro (ex.: só na Brevo, #16557): não
    // ganha canal.
    if (!entry || sub.created === 0) return sub;
    return { ...sub, utm_source: entry.utm_source, referring_site: entry.referring_site };
  });
}

// ---------------------------------------------------------------------------
// leitor-v1 por canal (NUNCA GroupEngagement.leitores — ver docstring)
// ---------------------------------------------------------------------------

/** @pure */
export function countLeitoresV1(
  subs: BeehiivBackupSubscriber[],
  thresholds: LeitorThresholds = LEITOR_V1_THRESHOLDS,
): number {
  let n = 0;
  for (const sub of subs) {
    const input: LeitorInput = {
      status: sub.status,
      totalReceived: sub.stats?.total_received ?? 0,
      totalUniqueClicked: sub.stats?.total_unique_clicked ?? 0,
    };
    if (isLeitorV1(input, thresholds)) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Conversão pro shape de `cohort-engagement.ts` (reuso de computeGroupEngagement)
// ---------------------------------------------------------------------------

/** @pure */
export function toEngagementSubscriber(sub: BeehiivBackupSubscriber): EngagementSubscriber {
  return {
    status: sub.status,
    created: sub.created,
    utm_source: sub.utm_source,
    referring_site: sub.referring_site,
    stats: sub.stats
      ? {
          total_received: sub.stats.total_received,
          total_unique_opened: sub.stats.total_unique_opened,
          total_unique_clicked: sub.stats.total_unique_clicked,
        }
      : null,
  };
}

/** open_rate por-assinante não existe no snapshot local — `threshold` é
 *  irrelevante pro que este módulo lê de `computeGroupEngagement` (só
 *  `abertura_agregada`/qualificadores de amostra, nunca `.leitores`), mas a
 *  assinatura da função exige um valor; mantido explícito aqui em vez de
 *  mágico dentro de cada call site. */
const ENGAGEMENT_THRESHOLD_UNUSED = 40;

/**
 * #10729: algum ativo com `stats` traz `total_unique_opened` numérico? A
 * coorte montada a partir do store unificado (`--fonte store`,
 * `buildCacCompatibleSubscribersFromStore`) só tem recebidas/cliques — sem o
 * campo de abertura, `computeGroupEngagement` soma 0 abertos e devolve
 * `abertura_agregada = 0`, um "0.0%" que parece medido e não é. Sem NENHUM
 * ativo com o campo, a abertura é "sem dado" (`null`, renderizado `—`), nunca
 * zero. Cobertura parcial (parte dos ativos com o campo) segue calculada como
 * sempre — o caso real é tudo-ou-nada por fonte. @pure
 */
export function hasOpenData(subs: readonly EngagementSubscriber[]): boolean {
  return subs.some((s) => s.status === "active" && s.stats != null && typeof s.stats.total_unique_opened === "number");
}

/** `abertura` quando a coorte tem dado de abertura; `null` quando não tem
 *  (#10729 — ver `hasOpenData`). @pure */
function aberturaOrNull(abertura: number | null, subs: readonly EngagementSubscriber[]): number | null {
  return hasOpenData(subs) ? abertura : null;
}

// ---------------------------------------------------------------------------
// Chaves de grupo conhecidas por canal (Google Ads, LinkedIn — medidos)
// ---------------------------------------------------------------------------

/**
 * Adaptador de reuso de `filterWindow`/`countMissingCreated`
 * (`cohort-engagement.ts`, #5495) para `BeehiivBackupSubscriber[]`.
 *
 * `filterWindow`/`countMissingCreated` são tipados sobre `EngagementSubscriber[]`
 * (campos opcionais). `BeehiivBackupSubscriber` já satisfaz essa forma
 * estruturalmente em TODOS os campos que essas duas funções de fato leem —
 * só `created` — mas o `stats` de cada tipo tem forma ligeiramente diferente
 * (`click_rate` presente/ausente), então o TS recusa a atribuição direta.
 * O cast é seguro porque nenhuma das duas funções toca `stats`; documentado
 * aqui em vez de reimplementar a lógica de janela (requisito explícito da
 * issue: "reusar `filterWindow`, nunca reimplementar").
 * @pure
 */
function filterSubsByWindow<T extends BeehiivBackupSubscriber>(subs: T[], window: CohortWindow): T[] {
  return filterWindow(subs as unknown as EngagementSubscriber[], window) as unknown as T[];
}

/** Mesmo adaptador acima, para `countMissingCreated`. @pure */
function countSubsMissingCreated(subs: BeehiivBackupSubscriber[], window: CohortWindow): number {
  return countMissingCreated(subs as unknown as EngagementSubscriber[], window);
}

// `ChannelKeySpec`/`CHANNEL_KEY_SPECS`/`RESERVED_CHANNEL_NAMES`/
// `assertValidChannelKeySpecs` movidas pra `scripts/lib/shared/channel-key-specs.ts`
// (#7173, Passo 1) — importadas e re-exportadas no topo deste arquivo.

/** Deriva o mapa legado canal→chaves a partir de `CHANNEL_KEY_SPECS`, EXCLUINDO
 *  specs ambíguas — o caminho sem sub-canal (`spend.subcanal` ausente) precisa
 *  continuar tão conservador quanto hoje (nunca engolir `google.com` sem
 *  janela só porque uma linha de canal inteiro não pediu sub-canal). @pure */
function deriveChannelGroupKeys(specs: readonly ChannelKeySpec[]): Record<string, readonly string[]> {
  const byCanal = new Map<string, string[]>();
  for (const spec of specs) {
    if (spec.ambigua) continue;
    const existing = byCanal.get(spec.canal) ?? [];
    byCanal.set(spec.canal, [...existing, ...spec.keys]);
  }
  return Object.fromEntries(byCanal);
}

/**
 * `utm_source`/`referring_site` (normalizados por `normalizeKey`) que
 * identificam cada canal PAGO MEDIDO no snapshot, união de todos os
 * sub-canais NÃO-ambíguos de `CHANNEL_KEY_SPECS`. Beehiiv Boosts
 * deliberadamente NÃO entra aqui — ver docstring do módulo.
 *
 * DERIVADO — mantido como export próprio (em vez de só `CHANNEL_KEY_SPECS`)
 * para não quebrar `test/cac.test.ts` nem consumidores externos que já
 * indexam por nome de canal (requisito explícito da issue #5496).
 */
export const CHANNEL_GROUP_KEYS: Record<string, readonly string[]> = deriveChannelGroupKeys(CHANNEL_KEY_SPECS);

/** @pure */
function normalizedChannelKeySet(canal: string): Set<string> | null {
  const keys = CHANNEL_GROUP_KEYS[canal];
  if (!keys) return null;
  return new Set(keys.map(normalizeKey));
}

/** @pure */
export function subscribersForChannel(
  subs: BeehiivBackupSubscriber[],
  canal: string,
  window?: CohortWindow,
): BeehiivBackupSubscriber[] {
  const keySet = normalizedChannelKeySet(canal);
  if (!keySet) return [];
  const matched = subs.filter((sub) => keySet.has(resolveGroupKey(toEngagementSubscriber(sub))));
  return window ? filterSubsByWindow(matched, window) : matched;
}

/** Mesmo que `subscribersForChannel`, mas casando contra UMA spec específica
 *  (`canal` + `subcanal` opcional) em vez do mapa legado por canal — é o
 *  caminho usado quando `spend.subcanal` está presente. Nunca aplica
 *  `spec.janela` sozinho (isso é responsabilidade de quem orquestra a janela
 *  efetiva — ver `buildCacReport` — pra poder combinar com a janela global
 *  `--desde/--ate` antes de filtrar uma única vez). @pure */
export function subscribersForChannelSpec(
  subs: BeehiivBackupSubscriber[],
  spec: ChannelKeySpec,
): BeehiivBackupSubscriber[] {
  const keySet = new Set(spec.keys.map(normalizeKey));
  return subs.filter((sub) => keySet.has(resolveGroupKey(toEngagementSubscriber(sub))));
}

// ---------------------------------------------------------------------------
// Estimativa do Beehiiv Boosts — faixa mín/máx, nunca ponto
// ---------------------------------------------------------------------------

export interface BoostEstimateAnchor {
  /** Leads CONFIRMADOS faturados pela Beehiiv (base mais conservadora). */
  billedLeads: number;
  /** Total de leads referidos observados (inclui leads cujo faturamento não
   *  está confirmado — base mais otimista). */
  totalLeads: number;
  /** Ativos observados historicamente entre os `billedLeads` faturados. */
  ativosAnchor: number;
  /** Leitores-v1 observados historicamente entre os `billedLeads` faturados. */
  leitoresAnchor: number;
}

/** Âncoras da análise #4466 (03/ago/2026) + proporção 157/233 citada em
 *  #5236: 157 leads faturados confirmados historicamente viraram ~80 ativos
 *  e ~16 leitores-v1; 233 é o total de leads referidos observados (inclui
 *  leads cujo faturamento não está confirmado). A faixa mín-máx escala os
 *  dois âncoras (ativos, leitores) pela razão `totalLeads / billedLeads` —
 *  o limite MÁXIMO assume que todo lead referido (faturado ou não) se
 *  comporta como os já confirmados; o MÍNIMO usa só o que está confirmado. */
export const BOOST_ESTIMATE_ANCHOR: BoostEstimateAnchor = {
  billedLeads: 157,
  totalLeads: 233,
  ativosAnchor: 80,
  leitoresAnchor: 16,
};

export interface BoostRange {
  ativosMin: number;
  ativosMax: number;
  leitoresMin: number;
  leitoresMax: number;
  /** Custo por leitor no cenário MAIS BARATO (leitoresMax no denominador). */
  custoPorLeitorMin: number | null;
  /** Custo por leitor no cenário MAIS CARO (leitoresMin no denominador). */
  custoPorLeitorMax: number | null;
}

/** @pure */
export function computeBoostRange(
  spendValor: number,
  anchor: BoostEstimateAnchor = BOOST_ESTIMATE_ANCHOR,
): BoostRange {
  const scaleUp = anchor.totalLeads / anchor.billedLeads;
  const ativosMin = anchor.ativosAnchor;
  const ativosMax = Math.round(anchor.ativosAnchor * scaleUp);
  const leitoresMin = anchor.leitoresAnchor;
  const leitoresMax = Math.round(anchor.leitoresAnchor * scaleUp);
  return {
    ativosMin,
    ativosMax,
    leitoresMin,
    leitoresMax,
    custoPorLeitorMin: leitoresMax > 0 ? spendValor / leitoresMax : null,
    custoPorLeitorMax: leitoresMin > 0 ? spendValor / leitoresMin : null,
  };
}

// ---------------------------------------------------------------------------
// Linha do relatório — canal medido
// ---------------------------------------------------------------------------

export interface CacMeasuredRow {
  kind: "measured";
  canal: string;
  spend: SpendRow;
  /**
   * Presente quando esta linha carrega a coorte INTEIRA do canal porque o
   * grupo de gasto (canal+subcanal) tem várias linhas mas não dá pra
   * particionar por mês (`partitionChannelSubsBySpendMonth` → `null`, #10679).
   * Linhas com a mesma chave compartilham os mesmos cadastros/ativos/leitores:
   * quem agrega por canal soma o gasto delas, mas toma a coorte UMA vez
   * (`aggregateMeasuredRowsByCanal`, #10861). Ausente = coorte própria da linha.
   */
  sharedCohortKey?: string;
  cadastros: number;
  ativos: number;
  leitores: number;
  /**
   * Passo 3 do funil da §5 do protocolo do teste 2608 (#8.8). `computeGroupEngagement`
   * sempre calculou estes quatro; até esta issue eles morriam dentro da função e o
   * relatório só via `cadastros`/`ativos`/`leitores` — quem quisesse o funil tinha de
   * rodar `cohort-engagement.ts` por braço à mão e transcrever.
   *
   * `pending` é o mais informativo deste teste: é o cadastro que clicou no anúncio e
   * não confirmou, exatamente o segmento que o canal `brevo_diaria` mira (ver §7.3b).
   */
  pending: number;
  inativos: number;
  invalid: number;
  /** Status fora dos quatro acima (validating, paused, needs_attention…) — nunca descartado em silêncio. */
  outrosStatus: number;
  /** `null` quando `leitores === 0` (sem dado, nunca "custo infinito" silencioso). */
  custoPorLeitor: number | null;
  aberturaAgregada: number | null;
  /** "n" — sempre visível (requisito da issue). */
  amostraConsiderada: number;
  amostraInstavel: boolean;
  amostraVazia: boolean;
  amostraPequena: boolean;
  /** Abertura agregada do MESMO canal num snapshot anterior, quando
   *  disponível — `null` sem histórico suficiente pra comparar. */
  aberturaAgregadaAnterior: number | null;
  /** `true` se a abertura caiu em relação ao snapshot anterior; `null` sem
   *  histórico suficiente pra decidir (nunca `false` por omissão). */
  degradado: boolean | null;
  /** Janela de atribuição EFETIVA aplicada a este canal — combinação da
   *  janela global (`--desde/--ate`, #5495) com a janela própria do
   *  sub-canal ambíguo (`ChannelKeySpec.janela`, #5496), quando houver
   *  qualquer uma das duas. `null` = nenhuma janela aplicada (comportamento
   *  de antes do #5495/#5496, acumulado desde sempre). */
  window: CohortWindow | null;
  /** Quantos assinantes deste canal foram descartados por não terem
   *  `created` sob `window` (#5495 — "descarte nunca silencioso"). `0`
   *  quando `window` é `null`. */
  excludedMissingCreated: number;
}

export interface CacBoostRow {
  kind: "boost-estimate";
  canal: string;
  spend: SpendRow;
  range: BoostRange;
  note: string;
}

export type CacRow = CacMeasuredRow | CacBoostRow;

/** Totais de UM canal somando todas as suas linhas `measured`. */
export interface CacChannelTotals {
  canal: string;
  gasto: number;
  cadastros: number;
  ativos: number;
  leitores: number;
  /** Quantas linhas `measured` foram somadas (≥ 1). */
  linhas: number;
}

/**
 * Agrega as linhas `measured` de `CacReport.rows` por canal (#10775).
 *
 * Desde #10679 um canal pode ter VÁRIAS linhas `measured` — uma por mês de
 * gasto (coorte particionada), e também uma por sub-canal. Consumidor que
 * indexa por `row.canal` com `map.set`/atribuição fica só com a ÚLTIMA linha
 * (ex.: Meta Ads com 418 cadastros em 2026-09 e 2 em 2026-10 virava "2
 * cadastros"). Todo consumidor que quer o valor POR CANAL deve passar por
 * aqui. Linhas `boost-estimate` ficam de fora (não têm cadastros medidos).
 * Ordem de inserção = ordem da 1ª aparição do canal em `rows`.
 *
 * Linhas com o mesmo `sharedCohortKey` (grupo não particionável por mês, cada
 * linha com a coorte inteira) somam o gasto, mas cadastros/ativos/leitores
 * entram uma vez só — senão a mesma coorte era contada N vezes (#10861). @pure
 */
export function aggregateMeasuredRowsByCanal(rows: readonly CacRow[]): Map<string, CacChannelTotals> {
  const byCanal = new Map<string, CacChannelTotals>();
  const seenSharedCohorts = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "measured") continue;
    const acc = byCanal.get(row.canal) ?? { canal: row.canal, gasto: 0, cadastros: 0, ativos: 0, leitores: 0, linhas: 0 };
    // `?.`: linhas montadas à mão (fixtures, callers que só olham cadastros)
    // podem vir sem `spend` — um consumidor de cadastros não pode quebrar por
    // causa de um campo que não usa.
    acc.gasto += row.spend?.valor ?? 0;
    const sharedKey = row.sharedCohortKey == null ? null : `${row.canal}\u0000${row.sharedCohortKey}`;
    if (sharedKey == null || !seenSharedCohorts.has(sharedKey)) {
      if (sharedKey != null) seenSharedCohorts.add(sharedKey);
      acc.cadastros += row.cadastros;
      acc.ativos += row.ativos;
      acc.leitores += row.leitores;
    }
    acc.linhas += 1;
    byCanal.set(row.canal, acc);
  }
  return byCanal;
}

/** Gasto de `spend.csv` cujo canal (ou canal/subcanal) não bateu com nenhuma
 *  spec de `CHANNEL_KEY_SPECS` nem com a string exata `"Beehiiv Boosts"`
 *  (#5860). `label` é o mesmo formato de `spendChannelLabel` (inclui
 *  sub-canal quando presente, ex: `"Google Ads/Display"`). */
export interface UnattributedSpend {
  label: string;
  spend: SpendRow;
}

/** Limiar de queda de abertura (pontos percentuais) a partir do qual um
 *  canal é sinalizado como "degradado" em relação ao snapshot anterior. */
export const DEGRADATION_THRESHOLD_PCT = 5;

/** @pure */
export function computeMeasuredRow(
  spend: SpendRow,
  channelSubs: BeehiivBackupSubscriber[],
  opts: { previousChannelSubs?: BeehiivBackupSubscriber[]; window?: CohortWindow } = {},
): CacMeasuredRow {
  const window = opts.window ?? null;
  const excludedMissingCreated = window ? countSubsMissingCreated(channelSubs, window) : 0;
  const effectiveSubs = window ? filterSubsByWindow(channelSubs, window) : channelSubs;

  const engagementSubs = effectiveSubs.map(toEngagementSubscriber);
  const engagement = computeGroupEngagement(engagementSubs, { threshold: ENGAGEMENT_THRESHOLD_UNUSED });
  const aberturaAgregada = aberturaOrNull(engagement.abertura_agregada, engagementSubs);
  const leitores = countLeitoresV1(effectiveSubs);

  let aberturaAgregadaAnterior: number | null = null;
  let degradado: boolean | null = null;
  if (opts.previousChannelSubs) {
    const previousEffectiveSubs = window ? filterSubsByWindow(opts.previousChannelSubs, window) : opts.previousChannelSubs;
    const prevEngagementSubs = previousEffectiveSubs.map(toEngagementSubscriber);
    const prevEngagement = computeGroupEngagement(prevEngagementSubs, {
      threshold: ENGAGEMENT_THRESHOLD_UNUSED,
    });
    aberturaAgregadaAnterior = aberturaOrNull(prevEngagement.abertura_agregada, prevEngagementSubs);
    if (aberturaAgregada != null && aberturaAgregadaAnterior != null) {
      const deltaPct = (aberturaAgregada - aberturaAgregadaAnterior) * 100;
      degradado = deltaPct <= -DEGRADATION_THRESHOLD_PCT;
    }
  }

  return {
    kind: "measured",
    canal: spend.canal,
    spend,
    cadastros: engagement.cadastros,
    ativos: engagement.ativos,
    leitores,
    pending: engagement.pending,
    inativos: engagement.inativos,
    invalid: engagement.invalid,
    outrosStatus: engagement.outros_status,
    window,
    excludedMissingCreated,
    custoPorLeitor: leitores > 0 ? spend.valor / leitores : null,
    aberturaAgregada,
    amostraConsiderada: engagement.amostra_considerada,
    amostraInstavel: engagement.amostra_instavel,
    amostraVazia: engagement.amostra_vazia,
    amostraPequena: engagement.amostra_pequena,
    aberturaAgregadaAnterior,
    degradado,
  };
}

/** @pure */
export function computeBoostRow(spend: SpendRow): CacBoostRow {
  return {
    kind: "boost-estimate",
    canal: spend.canal,
    spend,
    range: computeBoostRange(spend.valor),
    note:
      "estimado pela proporção 157 leads faturados / 233 leads totais (análise #4466/#5236) — " +
      "não medido diretamente no snapshot (Boosts não tem chave de atribuição estável em " +
      "utm_source/referring_site) e não soma no total medido do relatório.",
  };
}

// ---------------------------------------------------------------------------
// Relatório completo
// ---------------------------------------------------------------------------

export interface CacBaseMetrics {
  aberturaAgregada: number | null;
  amostraConsiderada: number;
}

export interface CacReport {
  /** UMA linha por linha de `spend.csv` cujo canal (ou canal/subcanal) bateu
   *  com uma spec conhecida — NÃO inclui mais canal desconhecido (#5860:
   *  canal desconhecido nunca mais vira uma linha `measured` n=0 fantasma,
   *  vai só em `unattributedSpend`). Ordem = a de `spend.csv` (NÃO
   *  ranqueada — ver `rankedRows`/`noDataRows`/`zeroSpendRows` abaixo, #5859).
   *  Continua a fonte pro funil por canal e pra contagem total exibida no
   *  Studio. */
  rows: CacRow[];
  /** Subconjunto de `rows` com custo por leitor VÁLIDO (não-nulo) e gasto
   *  REAL (> 0) — o único array seguro pra "ranking de eficiência", ordenado
   *  ascendente por custo por leitor (canal mais barato primeiro). Corrige
   *  #5859: antes, `rows` inteiro era ordenado com `custoPorLeitor == null`
   *  virando `+Infinity` (foi pro fim, indistinguível de "caríssimo") e
   *  gasto zero virando `0` (foi pro topo, indistinguível de "eficiente"). */
  rankedRows: CacRow[];
  /** Subconjunto de `rows` SEM dado suficiente pra ranquear — `measured` com
   *  `custoPorLeitor == null` (leitores=0). Nunca aparece em `rankedRows`,
   *  nunca cai silenciosamente no fim de um ranking ordenado (#5859). */
  noDataRows: CacRow[];
  /** Subconjunto de `rows` com custo por leitor CALCULÁVEL mas gasto
   *  registrado = 0 (`spend.valor === 0`, ex: linha placeholder antes da
   *  campanha começar a rodar) — custo zero não é eficiência infinita,
   *  então nunca entra em `rankedRows` mesmo tendo `leitores > 0` (#5859).
   *  Distinto de `noDataRows`: aqui HÁ dado, só não há gasto real ainda. */
  zeroSpendRows: CacRow[];
  base: CacBaseMetrics;
  totalGastoMedido: number;
  internalFiltered: number;
  originApplied: boolean;
  /** Canais (ou `canal/subcanal`) de `spend.csv` que não bateram com nenhuma
   *  spec de `CHANNEL_KEY_SPECS` nem com a string exata `"Beehiiv Boosts"` —
   *  rótulos-only, pra manter compatibilidade com os avisos existentes.
   *  **Desde #5860, a linha correspondente NUNCA mais entra em `rows` como
   *  `measured` n=0** (era indistinguível de "canal medido, zero leitores")
   *  — o dado completo (spend + rótulo) vive em `unattributedSpend` abaixo. */
  unmappedChannels: string[];
  /** Gasto de `spend.csv` cujo canal não bateu com nenhuma spec conhecida
   *  (#5860) — cada entrada carrega a `SpendRow` completa (mês, valor,
   *  fonte) pra a seção "Gasto não atribuído" do `.md` ser acionável (não só
   *  o nome do canal). Nunca vira uma linha `measured`/`boost-estimate` —
   *  gasto não atribuído é uma categoria própria, não um canal medido com
   *  zero de tudo. */
  unattributedSpend: UnattributedSpend[];
  /** Inverso de `unmappedChannels` (#5502 Parte A): canais com assinantes
   *  atribuídos no snapshot mas SEM nenhuma linha em `spend.csv` — a linha
   *  simplesmente não existe no relatório (não há como aparecer "vazia"
   *  como um canal desconhecido aparece), então este é o único sinal de que
   *  o canal foi omitido. Ver `computeChannelsMissingSpend`. */
  channelsMissingSpend: string[];
  /** Janela global aplicada ao relatório inteiro (`--desde/--ate`, #5495) —
   *  `null` = nenhuma (comportamento acumulado desde sempre). Cada linha
   *  `measured` carrega sua PRÓPRIA janela efetiva em `row.window`
   *  (combinação desta com a janela do sub-canal, quando houver) — este
   *  campo é só o insumo global, pra procedência no relatório. */
  window: CohortWindow | null;
  /** Quantos assinantes (de TODA a base, antes de agrupar por canal) foram
   *  descartados por não terem `created` sob `window` — `0` quando `window`
   *  é `null` (#5495, "descarte nunca silencioso"). */
  excludedMissingCreated: number;
}

/** Métricas de abertura/amostra sobre a BASE inteira (todos os ativos com
 *  stats, independente de canal) — o denominador contra o qual cada canal é
 *  comparado ("aprova ou reprova", regra de saída do #4466). @pure */
export function computeBaseMetrics(subs: BeehiivBackupSubscriber[]): CacBaseMetrics {
  const engagementSubs = subs.map(toEngagementSubscriber);
  const engagement = computeGroupEngagement(engagementSubs, {
    threshold: ENGAGEMENT_THRESHOLD_UNUSED,
  });
  return {
    aberturaAgregada: aberturaOrNull(engagement.abertura_agregada, engagementSubs),
    amostraConsiderada: engagement.amostra_considerada,
  };
}

/** Combina duas janelas por INTERSECÇÃO (a mais restritiva de cada borda
 *  vence) — usada quando a janela global (`--desde/--ate`, #5495) e a janela
 *  própria de um sub-canal ambíguo (`ChannelKeySpec.janela`, #5496) estão
 *  ativas ao mesmo tempo. `undefined` em qualquer lado = "sem borda desse
 *  lado", a outra prevalece. @pure */
function intersectWindows(a: CohortWindow | undefined, b: CohortWindow | undefined): CohortWindow | undefined {
  if (!a) return b;
  if (!b) return a;
  const since = a.since == null ? b.since : b.since == null ? a.since : Math.max(a.since, b.since);
  const untilExclusive =
    a.untilExclusive == null ? b.untilExclusive : b.untilExclusive == null ? a.untilExclusive : Math.min(a.untilExclusive, b.untilExclusive);
  return { since, untilExclusive };
}

/** Rótulo de canal pra mensagens (`unmappedChannels`, warnings) — inclui o
 *  sub-canal quando presente (`"Google Ads/PMax"`), igual ao usado pro guard
 *  de dupla-contagem. @pure */
function spendChannelLabel(spend: SpendRow): string {
  return spend.subcanal ? `${spend.canal}/${spend.subcanal}` : spend.canal;
}

/**
 * Inverso de `unmappedChannels` (#5502 Parte A): canal com assinantes
 * ATRIBUÍDOS no snapshot (via `CHANNEL_KEY_SPECS`) mas SEM nenhuma linha
 * correspondente em `spend.csv` — hoje esse canal simplesmente não aparece
 * no relatório (o loop de `buildCacReport` é `spendRows.map`, dirigido pelo
 * CSV), o que é silencioso do jeito ERRADO pra uma comparação onde o gasto é
 * dado manual (#5502).
 *
 * Verificado no nível de CANAL (não canal/subcanal) — um canal com QUALQUER
 * linha em `spend.csv` (canal inteiro OU algum sub-canal) já conta como
 * "tem gasto", mesmo que outro sub-canal específico dele ainda não tenha
 * linha própria; sinalizar sub-canal ausente individualmente seria ruído
 * (ex: campanha nova ainda sem Search rodando não é a mesma classe de
 * problema que o canal inteiro nunca ter sido importado).
 *
 * Usa `subscribersForChannel` (mesmo caminho não-ambíguo de
 * `CHANNEL_GROUP_KEYS`) — canais ambíguos sem sub-canal explícito (ex: a
 * chave `google.com` de "Search") não entram aqui sozinhos, mesma disciplina
 * conservadora do resto do módulo. @pure
 */
export function computeChannelsMissingSpend(spendRows: SpendRow[], subs: BeehiivBackupSubscriber[]): string[] {
  const spendCanais = new Set(spendRows.map((r) => r.canal));
  const knownCanais = [...new Set(CHANNEL_KEY_SPECS.map((s) => s.canal))];
  const missing: string[] = [];
  for (const canal of knownCanais) {
    if (spendCanais.has(canal)) continue;
    if (subscribersForChannel(subs, canal).length > 0) missing.push(canal);
  }
  return missing;
}

/** Resolve os assinantes de UMA linha de `spend.csv` contra `CHANNEL_KEY_SPECS`
 *  (via sub-canal, quando `spend.subcanal` está presente) ou `CHANNEL_GROUP_KEYS`
 *  (canal inteiro, caminho legado). `subsPool` já deve estar filtrado pela
 *  janela GLOBAL quando houver — este helper só faz o match por chave; quem
 *  chama decide se ainda falta aplicar a janela do sub-canal (`specWindow`
 *  no retorno). @pure */
function resolveChannelSubs(
  spend: SpendRow,
  subsPool: BeehiivBackupSubscriber[],
): { subs: BeehiivBackupSubscriber[]; matched: boolean; specWindow?: CohortWindow } {
  if (spend.subcanal) {
    const spec = CHANNEL_KEY_SPECS.find((s) => s.canal === spend.canal && s.subcanal === spend.subcanal);
    if (!spec) return { subs: [], matched: false };
    return { subs: subscribersForChannelSpec(subsPool, spec), matched: true, specWindow: spec.janela };
  }
  if (CHANNEL_GROUP_KEYS[spend.canal]) {
    return { subs: subscribersForChannel(subsPool, spend.canal), matched: true };
  }
  return { subs: [], matched: false };
}

const SPEND_MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** Offset de BRT (America/Sao_Paulo) em horas a somar ao UTC pra chegar à
 *  meia-noite local — fixo em -03:00, sem horário de verão desde 2019 (mesma
 *  premissa de `ads-rolling-window.ts`/`ads-test-pause-window.ts`). */
const BRT_MIDNIGHT_UTC_HOUR = 3;

/** Início (epoch segundos) do mês `AAAA-MM` no fuso da conta de anúncios:
 *  dia 1 às 00:00 BRT = 03:00 UTC (#10695). Os meses de `spend.csv` seguem o
 *  fuso da conta (BRT); com a virada em UTC, um cadastro de 21:00–23:59 BRT
 *  do último dia do mês caía na linha do mês seguinte. `null` quando `mes`
 *  não é um mês único válido (a coluna é livre, ver `SpendRow.mes`). @pure */
export function spendMonthStartEpoch(mes: string): number | null {
  const m = SPEND_MONTH_RE.exec(mes);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, 1, BRT_MIDNIGHT_UTC_HOUR) / 1000;
}

/**
 * Distribui a coorte de UM canal (canal + sub-canal) entre as linhas de
 * gasto desse canal quando ele tem MAIS DE UMA linha em meses diferentes
 * (#10679). Antes, cada linha recebia a coorte INTEIRA do canal — uma linha
 * posterior pequena (Meta Ads, R$ 8,30 em 2026-10) herdava os ~420 cadastros
 * de setembro e mostrava um custo por leitor de R$ 0,19 inexistente, com o
 * canal listado duas vezes com os mesmos leitores (soma duplicada).
 *
 * Regra: cada assinante entra em EXATAMENTE uma linha — a de mês mais
 * recente cujo início é `<= created` (o período de gasto que cobre o
 * cadastro e segue valendo até o mês da linha seguinte). Cadastro anterior
 * ao mês da 1ª linha (ex: clique de teste antes de a campanha começar) e
 * assinante sem `created` ficam na 1ª linha — nunca descartados, nunca
 * duplicados. Com uma linha só, nada muda (retorna a coorte inteira).
 *
 * Retorna `null` (o caller mantém o comportamento antigo, coorte inteira por
 * linha) quando o grupo não dá pra particionar com segurança: algum `mes`
 * que não é `AAAA-MM`, ou dois meses repetidos no mesmo canal. Nesses casos
 * não há período inequívoco pra separar — e o guard de canal duplicado do
 * mês (`detectDuplicateChannelSpend`) já é quem avisa do mês repetido.
 *
 * `rowMonths[i]` corresponde à i-ésima linha do grupo; o retorno tem a mesma
 * ordem. @pure
 */
export function partitionChannelSubsBySpendMonth(
  rowMonths: readonly string[],
  channelSubs: readonly BeehiivBackupSubscriber[],
): BeehiivBackupSubscriber[][] | null {
  if (rowMonths.length <= 1) return [channelSubs.slice()];
  const starts = rowMonths.map(spendMonthStartEpoch);
  if (starts.some((s) => s == null)) return null;
  if (new Set(starts).size !== starts.length) return null;
  // Índices das linhas em ordem cronológica.
  const order = starts.map((s, i) => ({ s: s as number, i })).sort((a, b) => a.s - b.s);
  const buckets: BeehiivBackupSubscriber[][] = rowMonths.map(() => []);
  for (const sub of channelSubs) {
    let target = order[0].i;
    if (typeof sub.created === "number" && Number.isFinite(sub.created)) {
      for (const { s, i } of order) {
        if (sub.created >= s) target = i;
        else break;
      }
    }
    buckets[target].push(sub);
  }
  return buckets;
}

/** Chave de agrupamento de linhas de gasto do MESMO canal resolvido. @pure */
function spendChannelGroupKey(spend: SpendRow): string {
  return `${spend.canal}\u0000${spend.subcanal ?? ""}`;
}

/** Pré-calcula, por índice de `spendRows`, a coorte já particionada por mês
 *  (#10679) — `undefined` no índice = usar a coorte inteira do canal
 *  (grupo de 1 linha, canal não resolvido, ou grupo não particionável).
 *  `sharedCohortKeys[i]` vem preenchido nas linhas de grupo com 2+ linhas
 *  que NÃO deu pra particionar — todas carregam a coorte inteira e a chave
 *  deixa o agregado por canal contá-la uma vez só (#10861). @pure */
function partitionSubsAcrossSpendRows(
  spendRows: readonly SpendRow[],
  subsPool: BeehiivBackupSubscriber[],
): { subs: Array<BeehiivBackupSubscriber[] | undefined>; sharedCohortKeys: Array<string | undefined> } {
  const result: Array<BeehiivBackupSubscriber[] | undefined> = spendRows.map(() => undefined);
  const sharedCohortKeys: Array<string | undefined> = spendRows.map(() => undefined);
  const groups = new Map<string, number[]>();
  spendRows.forEach((row, idx) => {
    const key = spendChannelGroupKey(row);
    const list = groups.get(key) ?? [];
    list.push(idx);
    groups.set(key, list);
  });
  for (const indices of groups.values()) {
    if (indices.length <= 1) continue;
    const resolved = resolveChannelSubs(spendRows[indices[0]], subsPool);
    if (!resolved.matched) continue;
    const buckets = partitionChannelSubsBySpendMonth(
      indices.map((i) => spendRows[i].mes),
      resolved.subs,
    );
    if (!buckets) {
      console.warn(
        `[cac] ${spendChannelLabel(spendRows[indices[0]])}: ${indices.length} linhas de gasto sem mês AAAA-MM único por linha — ` +
          `cada linha recebe a coorte INTEIRA do canal (não dá pra separar por período, #10679); ` +
          `o agregado por canal soma o gasto e conta a coorte uma vez só (#10861).`,
      );
      const key = spendChannelGroupKey(spendRows[indices[0]]);
      for (const rowIdx of indices) sharedCohortKeys[rowIdx] = key;
      continue;
    }
    indices.forEach((rowIdx, k) => {
      result[rowIdx] = buckets[k];
    });
  }
  return { subs: result, sharedCohortKeys };
}

/** Recusa `spendRows` que misturem, no mesmo `(canal, mes)`, uma linha de
 *  CANAL INTEIRO (sem `subcanal`) com linha(s) de SUB-canal — dupla-contagem
 *  em `totalGastoMedido` (o total teria o gasto do canal inteiro E de suas
 *  partes somados). Lança em vez de somar em silêncio (#5496). @pure */
function assertNoMixedSubcanalRows(spendRows: SpendRow[]): void {
  // Guarda `canal`/`mes` como campos separados (nunca concatenados numa
  // unica string a re-splitar depois) - um `canal` com espaco no nome (ex:
  // "Google Ads") faria um `.replace(" ", ...)` ingenuo casar o espaco
  // ERRADO (entre "Google" e "Ads") em vez do separador entre canal e mes.
  const byCanalMes = new Map<string, { canal: string; mes: string; hasSubcanal: boolean; hasWhole: boolean }>();
  for (const row of spendRows) {
    const key = `${row.canal}\u0000${row.mes}`;
    const entry = byCanalMes.get(key) ?? { canal: row.canal, mes: row.mes, hasSubcanal: false, hasWhole: false };
    if (row.subcanal) entry.hasSubcanal = true;
    else entry.hasWhole = true;
    byCanalMes.set(key, entry);
  }
  const violations = [...byCanalMes.values()]
    .filter((v) => v.hasSubcanal && v.hasWhole)
    .map((v) => `${v.canal} / mês ${v.mes}`);
  if (violations.length > 0) {
    throw new Error(
      `[cac] spend.csv mistura linha de canal inteiro com linha(s) de sub-canal no mesmo canal/mês (dupla contagem): ` +
        `${violations.join(", ")}. Escolha um nível só por canal/mês — OU 1 linha do canal inteiro, OU 1+ linhas por sub-canal, nunca os dois.`,
    );
  }
}

/** Custo por leitor "cru" de uma linha, pra fins de ranking — `null` quando
 *  não há dado suficiente (measured com `leitores=0`; nunca acontece pra
 *  boost, cujo `leitoresMin` do âncora é sempre > 0). Boost usa o limite
 *  MÁXIMO/mais caro — decisão conservadora pra não posicionar uma estimativa
 *  otimista acima de um canal medido. @pure */
function rawRankValue(row: CacRow): number | null {
  if (row.kind === "measured") return row.custoPorLeitor;
  return row.range.custoPorLeitorMax;
}

/** `true` quando o gasto registrado da linha é zero — custo zero não é
 *  eficiência infinita, então uma linha assim nunca pode competir no ranking
 *  ordenado por custo, mesmo tendo `leitores > 0` (#5859). @pure */
function isZeroSpendRow(row: CacRow): boolean {
  return row.spend.valor === 0;
}

/**
 * Monta o relatório completo: 1 linha por linha de `spend.csv` cujo canal é
 * reconhecido (`rows`, ordem de `spend.csv` — canal desconhecido vai pra
 * `unattributedSpend`, nunca vira uma linha `measured` n=0, #5860).
 *
 * O RANKING por custo por leitor é um sub-produto de `rows`, particionado em
 * três buckets nunca misturados entre si (#5859 — a versão anterior ordenava
 * `rows` inteiro com `custoPorLeitor == null` virando `+Infinity` (foi pro
 * fim, indistinguível de "canal medido caríssimo") e gasto zero virando `0`
 * (foi pro topo, indistinguível de "canal eficiente")):
 *   - `rankedRows`: custo por leitor válido E gasto > 0 — ordenado ascendente
 *     (canal mais barato primeiro), o único array seguro pra "ranking".
 *   - `noDataRows`: `custoPorLeitor == null` (measured, leitores=0) — "sem
 *     dado suficiente", nunca aparece em `rankedRows`.
 *   - `zeroSpendRows`: custo calculável mas `spend.valor === 0` — nunca
 *     aparece em `rankedRows` mesmo tendo leitores > 0.
 *
 * `subs`/`previousSubs` já devem estar filtrados de internos/teste e com o
 * mapa de origem aplicado — este é o núcleo de composição, não quem faz
 * esse trabalho (ver `filterInternalAndTestSubscribers`/`applyOrigemOverride`
 * acima, chamados pelo caller antes de passar pra cá).
 *
 * `opts.window` (#5495) filtra a base inteira por `created` ANTES de
 * qualquer agregação (base metrics + por canal) — mesma disciplina de
 * `cohort-engagement.ts`: assinante sem `created` é excluído quando a janela
 * está ativa, nunca assumido dentro/fora silenciosamente. Combinada por
 * INTERSECÇÃO com a janela própria de sub-canais ambíguos (`ChannelKeySpec.janela`)
 * quando a linha usa `subcanal` — ver `row.window` em cada `CacMeasuredRow`.
 *
 * @pure
 */
export function buildCacReport(
  spendRows: SpendRow[],
  subs: BeehiivBackupSubscriber[],
  opts: {
    previousSubs?: BeehiivBackupSubscriber[];
    originApplied?: boolean;
    internalFiltered?: number;
    window?: CohortWindow;
  } = {},
): CacReport {
  assertNoMixedSubcanalRows(spendRows);

  const window = opts.window ?? null;
  // Base metrics (comparação "canal vs. base") refletem a janela global —
  // a base inteira é filtrada uma vez aqui. Por CANAL, a filtragem acontece
  // dentro de `computeMeasuredRow` (via `effectiveWindow` abaixo), a partir
  // do pool BRUTO (`subs`, não `windowedSubs`) — assim `row.excludedMissingCreated`
  // reflete o descarte relativo àquele canal especificamente, não já
  // pré-descontado por um filtro global aplicado antes do match por chave.
  const excludedMissingCreated = window ? countSubsMissingCreated(subs, window) : 0;
  const windowedSubs = window ? filterSubsByWindow(subs, window) : subs;

  const unmappedChannels: string[] = [];
  const unattributedSpend: UnattributedSpend[] = [];

  // #10679: canal com várias linhas de gasto (meses diferentes) reparte a
  // coorte entre elas — cada cadastro só entra na linha do período que o
  // cobre, nunca em todas.
  const partitionedSubs = partitionSubsAcrossSpendRows(spendRows, subs);
  const partitionedPrevious = opts.previousSubs ? partitionSubsAcrossSpendRows(spendRows, opts.previousSubs) : undefined;

  const rows: CacRow[] = [];
  for (const [rowIdx, spend] of spendRows.entries()) {
    const resolved = resolveChannelSubs(spend, subs);
    if (resolved.matched) {
      const effectiveWindow = intersectWindows(opts.window, resolved.specWindow);
      const resolvedPrevious = opts.previousSubs
        ? (partitionedPrevious?.subs[rowIdx] ?? resolveChannelSubs(spend, opts.previousSubs).subs)
        : undefined;
      const channelSubs = partitionedSubs.subs[rowIdx] ?? resolved.subs;
      const row = computeMeasuredRow(spend, channelSubs, { previousChannelSubs: resolvedPrevious, window: effectiveWindow });
      const sharedCohortKey = partitionedSubs.sharedCohortKeys[rowIdx];
      if (sharedCohortKey != null) row.sharedCohortKey = sharedCohortKey;
      rows.push(row);
      continue;
    }
    // Canal sem spec conhecida: tratado como boost-estimate SÓ se for
    // literalmente "Beehiiv Boosts".
    if (!spend.subcanal && spend.canal === "Beehiiv Boosts") {
      rows.push(computeBoostRow(spend));
      continue;
    }
    // Nem CHANNEL_KEY_SPECS nem "Beehiiv Boosts" exato: canal (ou
    // canal/subcanal) DESCONHECIDO — ex: typo "Beehiiv Boost" sem "s", ou
    // "Meta"/"Microsoft Advertising" antes da spec entrar (#5493,
    // deliberadamente bloqueado até observação real). **Desde #5860: NUNCA
    // vira uma linha `measured` n=0** (era indistinguível de "canal medido,
    // zero leitores reais") — a linha some de `rows` e o gasto vai pra
    // `unattributedSpend`, onde `cac-report.ts` renderiza a seção própria
    // "Gasto não atribuído" (nunca desaparece do relatório, só muda de
    // bucket). Warning explícito continua — "parser tolerante mas
    // barulhento" (issue #5236) vale pra nome de canal não reconhecido, não
    // só pra coluna faltando.
    const label = spendChannelLabel(spend);
    unmappedChannels.push(label);
    unattributedSpend.push({ label, spend });
    console.warn(
      `[cac] canal desconhecido "${label}" em spend.csv — gasto não atribuído (nunca renderizado como measured n=0, #5860), confira o nome exato ` +
        `(esperado: um de ${Object.keys(CHANNEL_GROUP_KEYS).join(", ")}, um sub-canal de CHANNEL_KEY_SPECS, ou exatamente "Beehiiv Boosts").`,
    );
  }

  // Partição de ranking (#5859) — sobre `rows` já sem os canais
  // desconhecidos (esses nunca competem por não terem `custoPorLeitor` no
  // sentido que este ranking mede).
  const rankedRows: CacRow[] = [];
  const noDataRows: CacRow[] = [];
  const zeroSpendRows: CacRow[] = [];
  for (const row of rows) {
    const value = rawRankValue(row);
    if (value == null) {
      noDataRows.push(row);
    } else if (isZeroSpendRow(row)) {
      zeroSpendRows.push(row);
    } else {
      rankedRows.push(row);
    }
  }
  rankedRows.sort((a, b) => rawRankValue(a)! - rawRankValue(b)!);

  const totalGastoMedido = rows
    .filter((r): r is CacMeasuredRow => r.kind === "measured")
    .reduce((sum, r) => sum + r.spend.valor, 0);

  return {
    rows,
    rankedRows,
    noDataRows,
    zeroSpendRows,
    base: computeBaseMetrics(windowedSubs),
    totalGastoMedido,
    internalFiltered: opts.internalFiltered ?? 0,
    originApplied: opts.originApplied ?? false,
    window,
    excludedMissingCreated,
    unmappedChannels,
    unattributedSpend,
    channelsMissingSpend: computeChannelsMissingSpend(spendRows, subs),
  };
}

// ---------------------------------------------------------------------------
// Orçamento mensal — "quanto do orçamento do mês já foi consumido?"
// ---------------------------------------------------------------------------

/** R$ 4.000/mês+ — piso do orçamento de aquisição (CLAUDE.md, decisão
 *  260814: teto de CAC revogado, "crescer o mais rápido possível dentro do
 *  orçamento"). Mantido como "piso conhecido", não teto rígido — o
 *  orçamento pode crescer; este número nunca deveria reprovar gasto
 *  sozinho (ver issue #5236: "o custo ranqueia, não reprova"). */
export const MONTHLY_BUDGET_FLOOR_BRL = 4000;

/** Nome-base de um canal — remove um sufixo `" (...)"` final (ex: `"Google
 *  Ads (teste 2608)"` → `"Google Ads"`) pra permitir comparar variantes do
 *  MESMO canal/conta que a ingestão automática e a reconciliação manual
 *  gravam com nomes diferentes (#8210 Bug 1). @pure */
function baseChannelName(canal: string): string {
  return canal.replace(/\s*\([^)]*\)\s*$/, "").trim();
}

export interface DuplicateChannelSpendWarning {
  monthKey: string;
  baseChannel: string;
  /** Todos os nomes de canal (ordenados) que colidiram no mesmo mês/base — 2+ sempre. */
  canais: string[];
}

/**
 * Detecta linhas de `spendRows` no MESMO mês cujo nome de canal, depois de
 * remover um sufixo `" (...)"`, é idêntico — sinal de que a MESMA conta/
 * campanha foi gravada 2× sob nomes diferentes (achado ao vivo #8210,
 * 17/09/2026: `"Google Ads"` da ingestão automática + `"Google Ads (teste
 * 2608)"` da reconciliação manual, mesmo gasto do mesmo mês, somados em
 * silêncio no tile "Orçamento"). **Nunca decide sozinho qual linha é a
 * correta nem remove nenhuma** — só torna a colisão VISÍVEL (requisito
 * explícito da issue: "vira aviso visível, nunca soma silenciosa"); o
 * caller (`computeMonthBudgetUsage`/Studio `/ads`) decide como exibir.
 *
 * @pure
 */
export function detectDuplicateChannelSpend(spendRows: SpendRow[]): DuplicateChannelSpendWarning[] {
  const byKey = new Map<string, Set<string>>();
  for (const row of spendRows) {
    const key = `${row.mes}\0${baseChannelName(row.canal)}`;
    let set = byKey.get(key);
    if (!set) {
      set = new Set();
      byKey.set(key, set);
    }
    set.add(row.canal);
  }
  const out: DuplicateChannelSpendWarning[] = [];
  for (const [key, canais] of byKey) {
    if (canais.size < 2) continue;
    const [monthKey, baseChannel] = key.split("\0");
    out.push({ monthKey, baseChannel, canais: [...canais].sort() });
  }
  return out.sort((a, b) => a.monthKey.localeCompare(b.monthKey) || a.baseChannel.localeCompare(b.baseChannel));
}

export interface MonthBudgetUsage {
  monthKey: string;
  spentBrl: number;
  budgetFloorBrl: number;
  /** Fração 0-1+ (pode passar de 1 se o gasto exceder o piso conhecido). */
  fractionUsed: number;
  /** Colisões de canal (ver `detectDuplicateChannelSpend`) restritas a ESTE
   *  mês — `[]` no caso comum. Presença de itens aqui significa que
   *  `spentBrl` pode estar contando o mesmo gasto real 2× (nunca omitido
   *  silenciosamente, mas também nunca auto-corrigido). */
  duplicateWarnings: DuplicateChannelSpendWarning[];
}

/** Soma `valor` de todas as linhas de `spendRows` cujo `mes` bate com
 *  `monthKey` (comparação de string direta — `mes` já é convenção `AAAA-MM`
 *  nas linhas atuais). Moeda não é convertida (assume tudo BRL — as 3 linhas
 *  seed são BRL; um canal em outra moeda exigiria conversão que este helper
 *  não faz, e sinalizar isso é responsabilidade do caller). @pure */
export function computeMonthBudgetUsage(
  spendRows: SpendRow[],
  monthKey: string,
  budgetFloorBrl: number = MONTHLY_BUDGET_FLOOR_BRL,
): MonthBudgetUsage {
  const spentBrl = spendRows.filter((r) => r.mes === monthKey).reduce((sum, r) => sum + r.valor, 0);
  const duplicateWarnings = detectDuplicateChannelSpend(spendRows).filter((w) => w.monthKey === monthKey);
  return {
    monthKey,
    spentBrl,
    budgetFloorBrl,
    fractionUsed: budgetFloorBrl > 0 ? spentBrl / budgetFloorBrl : 0,
    duplicateWarnings,
  };
}
