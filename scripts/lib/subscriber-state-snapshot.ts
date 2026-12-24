/**
 * scripts/lib/subscriber-state-snapshot.ts (#8552)
 *
 * O Kit não preserva o estado de CRIAÇÃO de um assinante — a linha em
 * `subscription` (`scripts/lib/diaria-subscribers-db.ts`) é sobrescrita a
 * cada reingestão (`ON CONFLICT DO UPDATE`), então nada no store responde
 * "esta pessoa nasceu `active` ou nasceu `inactive` e confirmou depois?".
 * Sem esse dado, `doi-confirmacao-dia` (`scripts/lib/metrics/registry.ts`)
 * nunca sai de `indeterminado` — e o escopo 1 da #8543 ("quem virou `active`
 * desde a última rodada") também não tem como ser resolvido sem alguma
 * memória do estado ANTERIOR.
 *
 * O caminho provável descrito na issue (#8552): um SNAPSHOT DIÁRIO de
 * `(id, state, created_at)` de todos os assinantes do Kit. Comparar dois
 * snapshots consecutivos deriva as transições de estado sem depender de o
 * Kit expor histórico algum — o histórico passa a existir aqui, gravado
 * localmente, dia a dia. `created_at` é imutável no Kit, então é seguro
 * gravar em qualquer snapshot e ler de qualquer um.
 *
 * ## Formato: 1 diretório por data, mesmo padrão de
 * `beehiiv-backup-snapshots.ts` (`data/beehiiv-backup/{YYYY-MM-DD}/`)
 *
 * `data/subscriber-state-snapshots/kit/{YYYY-MM-DD}/subscribers.jsonl` — um
 * dump COMPLETO do roster naquele dia, 1 linha JSON por assinante. Não é um
 * único arquivo que cresce por append (isso obrigaria reler o arquivo
 * inteiro pra saber "o que mudou desde ontem" e cresceria sem limite ao
 * longo dos anos) — é 1 arquivo NOVO por dia, imutável depois de escrito,
 * que é o sentido prático de "append-only" aqui: dias novos se ACRESCENTAM
 * como arquivos novos, nenhum dia existente é reescrito.
 *
 * ## Leitura aqui, escrita no CLI — mesmo padrão de `beehiiv-backup-snapshots.ts`
 *
 * Este módulo faz LEITURA de disco (`readSubscriberStateSnapshotFile`,
 * mesmo padrão fail-soft de `readSnapshotSubscribers`), mas nunca ESCRITA —
 * quem grava o snapshot de verdade (e faz a chamada de rede ao Kit) é
 * `scripts/subscriber-state-snapshot.ts` (o CLI). As funções de comparação/
 * derivação de cohort abaixo são puras (`@pure`), operando só sobre
 * snapshots já carregados em memória.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { REATIVAR_CONFIRMOU_VIA_FIELD_NAME } from "./shared/reativar-confirmou-via.ts";
import { KIT_ORIGEM_CADASTRO_FIELD_NAME } from "./shared/kit-signup-origin.ts";
import { classifyCanalPago } from "./subscriber-confirmation-report.ts";
import {
  ABERTURA_DEFINICAO_DESDE,
  fimJanelaSafraMs,
  statusAbertura,
  lacunaNaJanela,
  type AberturaData,
} from "./primeira-abertura.ts";

/** Nome de diretório de snapshot: `YYYY-MM-DD` — mesmo regex de
 *  `beehiiv-backup-snapshots.ts`. */
const SNAPSHOT_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Custom field do Kit com o `utm_source` do cadastro (#8548) — o mesmo
 *  `fields.utm_source` que `ingestKitRoster` grava no store (#7174: a UTM
 *  vive em `fields`, nunca no bloco `attribution`). */
export const KIT_UTM_SOURCE_FIELD_NAME = "utm_source";

/** Subconjunto mínimo do Kit subscriber que este domínio precisa: os 3
 *  campos obrigatórios da issue #8552 (`(id, state, created_at)`, que NÃO
 *  dependem de custom field e portanto escapam da armadilha de `fields`
 *  defasado do endpoint de LISTA, ver `listAllKitSubscribers`) mais 2
 *  opcionais lidos de `fields` (`confirmou_via`, `origem`), usados só pelo
 *  relatório de confirmação — esses SIM sofrem o lag de `fields` e por isso
 *  o relatório lê o valor mais recente entre snapshots. Nunca `attribution`. */
export interface SubscriberStateRecord {
  id: number;
  state: string;
  /** ISO 8601 — imutável no Kit, seguro ler de qualquer snapshot. */
  created_at: string;
  /** #8552 (relatório de confirmação) — custom field `confirmou_via`
   *  (`REATIVAR_CONFIRMOU_VIA_FIELD_NAME`, #8438), OPCIONAL: ausente em
   *  snapshots antigos e em quem nunca clicou no botão da reativação. O
   *  field é escrito UMA vez, no instante da confirmação — o lag de
   *  `fields` no endpoint de lista só atrasa o aparecimento. */
  confirmou_via?: string;
  /** #8552 — custom field `origem_cadastro` (canal de entrada), OPCIONAL,
   *  mesma disciplina de `confirmou_via`. */
  origem?: string;
  /** #8548 — custom field `utm_source` (canal pago: `google-ads`/`meta-ads`/
   *  …), OPCIONAL, mesma disciplina de `confirmou_via`. Ausente em snapshots
   *  anteriores ao #8548 — o relatório cruza com o store de assinantes pra
   *  cobrir esses. O reativar pode sobrescrever o `utm_source` do Kit
   *  (#8235), então o relatório usa o PRIMEIRO valor visto, não o último.
   *
   *  #10507 — string VAZIA (`""`) é diferente de ausente: `""` = o Kit
   *  devolveu `fields` e o `utm_source` estava vazio NESTE snapshot (prova de
   *  campo vazio, base do "orgânico" no relatório); ausente = snapshot antigo
   *  (pré-#8548) ou resposta sem `fields` (cobertura desconhecida). Só os
   *  snapshots gravados a partir do #10507 carregam o `""`. */
  utm_source?: string;
  /** #8552 (a) — `true` quando o id estava vinculado ao form DOI
   *  (`KIT_DOI_FORM_ID`, `GET /v4/forms/{id}/subscribers?status=all`) NO
   *  MOMENTO deste snapshot. Ausente = snapshot antigo / sem form configurado
   *  (cobertura desconhecida, NÃO "não vinculado"). */
  doi_form?: boolean;
}

/** Marca `doi_form: true` nos records cujo id está em `formIds`. Puro. */
export function markDoiFormMembership(
  records: readonly SubscriberStateRecord[],
  formIds: ReadonlySet<number>,
): SubscriberStateRecord[] {
  return records.map((r) => (formIds.has(r.id) ? { ...r, doi_form: true } : r));
}

/** Mapeia um subscriber do Kit pro record do snapshot (#8552). `fields`
 *  ausente ou campos vazios → só os 3 obrigatórios, EXCETO `utm_source`:
 *  com `fields` presente e o `utm_source` vazio/nulo, grava `utm_source: ""`
 *  (#10507) — o snapshot passa a provar campo vazio em vez de omiti-lo, e o
 *  relatório consegue separar orgânico de snapshot antigo. Puro. */
export function toSubscriberStateRecord(s: {
  id: number;
  state: string;
  created_at: string;
  fields?: Record<string, string>;
}): SubscriberStateRecord {
  const rec: SubscriberStateRecord = { id: s.id, state: s.state, created_at: s.created_at };
  const via = s.fields?.[REATIVAR_CONFIRMOU_VIA_FIELD_NAME];
  const origem = s.fields?.[KIT_ORIGEM_CADASTRO_FIELD_NAME];
  const utmSource = s.fields?.[KIT_UTM_SOURCE_FIELD_NAME];
  if (via) rec.confirmou_via = via;
  if (origem) rec.origem = origem;
  if (utmSource) rec.utm_source = utmSource;
  else if (s.fields !== undefined && s.fields !== null) rec.utm_source = "";
  return rec;
}

export interface SnapshotFieldCoverage {
  total: number;
  /** Subscribers com `fields` presente na resposta da lista. */
  comFields: number;
  comOrigem: number;
  comConfirmouVia: number;
}

/** Cobertura dos campos opcionais no roster — pra logar e detectar `fields`
 *  ausente em todos (resposta da lista sem custom fields). Puro. */
export function summarizeFieldCoverage(
  subs: readonly { fields?: Record<string, string> }[],
  records: readonly SubscriberStateRecord[],
): SnapshotFieldCoverage {
  return {
    total: records.length,
    comFields: subs.filter((s) => s.fields !== undefined).length,
    comOrigem: records.filter((r) => r.origem).length,
    comConfirmouVia: records.filter((r) => r.confirmou_via).length,
  };
}

export function snapshotRootDefault(dataRoot: string): string {
  return join(dataRoot, "subscriber-state-snapshots", "kit");
}

export function snapshotDirPath(root: string, date: string): string {
  return join(root, date);
}

export function snapshotJsonlPath(root: string, date: string): string {
  return join(root, date, "subscribers.jsonl");
}

/** Lista as datas de snapshot disponíveis sob `root`, ordem ASCENDENTE
 *  (mais antigo primeiro). `root` ausente retorna `[]` — mesmo fail-soft de
 *  `listSnapshotDates` em `beehiiv-backup-snapshots.ts`. */
export function listSubscriberStateSnapshotDates(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && SNAPSHOT_DIR_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/** Serializa 1 record como 1 linha JSONL (com o `\n` final). @pure */
export function serializeSubscriberStateRecord(record: SubscriberStateRecord): string {
  return JSON.stringify(record) + "\n";
}

/** Serializa uma lista inteira de records — 1 chamada de write por
 *  snapshot, não 1 por linha. @pure */
export function serializeSubscriberStateRecords(records: readonly SubscriberStateRecord[]): string {
  return records.map(serializeSubscriberStateRecord).join("");
}

/** Parseia o conteúdo bruto de `subscribers.jsonl` — linhas vazias ou
 *  corrompidas são ignoradas, nunca lançam (mesmo padrão de
 *  `parseSubscribersJsonl`, `beehiiv-backup-snapshots.ts`). @pure */
export function parseSubscriberStateJsonl(content: string): SubscriberStateRecord[] {
  const out: SubscriberStateRecord[] = [];
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<SubscriberStateRecord>;
      if (
        typeof parsed.id === "number" &&
        typeof parsed.state === "string" &&
        typeof parsed.created_at === "string"
      ) {
        const rec: SubscriberStateRecord = { id: parsed.id, state: parsed.state, created_at: parsed.created_at };
        if (typeof parsed.confirmou_via === "string" && parsed.confirmou_via) rec.confirmou_via = parsed.confirmou_via;
        if (typeof parsed.origem === "string" && parsed.origem) rec.origem = parsed.origem;
        // #10507: `""` é preservado (prova de campo vazio), ausente segue ausente.
        if (typeof parsed.utm_source === "string") rec.utm_source = parsed.utm_source;
        if (parsed.doi_form === true) rec.doi_form = true;
        out.push(rec);
      }
    } catch {
      continue; // linha corrompida — skip, resto do arquivo sobrevive
    }
  }
  return out;
}

/**
 * Lê e parsifica `subscribers.jsonl` de um snapshot. Arquivo/diretório
 * ausente retorna `[]` — mesmo fail-soft de `readSnapshotSubscribers`
 * (`beehiiv-backup-snapshots.ts`). Única função de LEITURA de disco deste
 * módulo — mantida aqui (e não no CLI) porque `check-metrics-health.ts`
 * (e qualquer outro leitor read-only) precisa dela sem reimplementar o
 * parse, e ela não é I/O de ESCRITA (a linha que separa este módulo do CLI,
 * ver docstring do topo).
 */
export function readSubscriberStateSnapshotFile(root: string, date: string): SubscriberStateRecord[] {
  const path = snapshotJsonlPath(root, date);
  if (!existsSync(path)) return [];
  return parseSubscriberStateJsonl(readFileSync(path, "utf8"));
}

/**
 * Carrega TODOS os snapshots sob `root` (ou só as `dates` pedidas, quando
 * informadas) num `Map<data, records>` pronto pra `buildDoiConfirmationCohort`.
 */
export function loadAllSubscriberStateSnapshots(
  root: string,
  dates?: readonly string[],
): Map<string, SubscriberStateRecord[]> {
  const wanted = dates ?? listSubscriberStateSnapshotDates(root);
  const out = new Map<string, SubscriberStateRecord[]>();
  for (const date of wanted) {
    out.set(date, readSubscriberStateSnapshotFile(root, date));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Comparação de 2 snapshots — o mecanismo que destrava #8543 escopo 1 e a
// cohort de confirmação DOI abaixo.
// ---------------------------------------------------------------------------

export interface SubscriberStateTransition {
  id: number;
  /** `null` quando o id não existia no snapshot anterior (assinante novo). */
  from: string | null;
  to: string;
  created_at: string;
}

/**
 * Compara dois snapshots consecutivos e devolve toda transição de estado
 * (inclusive "apareceu pela 1ª vez", `from: null`). Assinante presente em
 * `prev` e ausente em `curr` NÃO gera transição — o Kit não expõe DELETE de
 * subscriber (ver `unsubscribeKitSubscriber`), então "sumiu da lista" é
 * ambiguidade de paginação/filtro, não um estado real; ignorado de
 * propósito em vez de fabricar uma transição. @pure
 */
export function diffSubscriberStateSnapshots(
  prev: readonly SubscriberStateRecord[],
  curr: readonly SubscriberStateRecord[],
): SubscriberStateTransition[] {
  const prevById = new Map(prev.map((r) => [r.id, r]));
  const transitions: SubscriberStateTransition[] = [];
  for (const r of curr) {
    const p = prevById.get(r.id);
    if (!p || p.state !== r.state) {
      transitions.push({ id: r.id, from: p?.state ?? null, to: r.state, created_at: r.created_at });
    }
  }
  return transitions;
}

/**
 * Filtra as transições que viraram `active` desde o snapshot anterior — o
 * insumo direto do escopo 1 da #8543 ("quem virou `active` desde a última
 * rodada"). `from !== "active"` também cobre `from: null` (assinante novo já
 * nascendo `active`). @pure
 */
export function newlyActiveSince(transitions: readonly SubscriberStateTransition[]): SubscriberStateTransition[] {
  return transitions.filter((t) => t.to === "active" && t.from !== "active");
}

// ---------------------------------------------------------------------------
// Cohort de confirmação DOI — o insumo de `doi-confirmacao-dia`
// ---------------------------------------------------------------------------

/** Mesma fórmula de `brtDayKey` (`scripts/lib/metrics/acquisition-store-deps.ts`)
 *  — reimplementada aqui, não importada, pela mesma razão documentada lá:
 *  evitar acoplar este domínio a `metrics/` só por uma conversão de fuso de
 *  3 linhas. */
function brtDayKey(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
}

/** Soma horas a uma data-chave `AAAA-MM-DD`, devolvendo a data-chave (BRT)
 *  do instante resultante — usado pra achar o snapshot mais antigo que já
 *  cobre a maturação de N horas depois do dia da safra. @pure */
function addHoursToDateKey(dateKey: string, hours: number): string {
  const base = new Date(`${dateKey}T00:00:00-03:00`); // meia-noite BRT do dia da safra
  const shifted = new Date(base.getTime() + hours * 60 * 60 * 1000);
  return shifted.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
}

/** Lê `{date}/doi-form-status.json` (ausente/corrompido = sem entrada). */
export function readDoiFormStatus(root: string, date: string): { ok: boolean } | null {
  try {
    const p = join(dirname(snapshotJsonlPath(root, date)), "doi-form-status.json");
    const parsed = JSON.parse(readFileSync(p, "utf8")) as { ok?: unknown };
    return typeof parsed.ok === "boolean" ? { ok: parsed.ok } : null;
  } catch {
    return null;
  }
}

export function loadDoiFormStatuses(root: string, dates: readonly string[]): Map<string, { ok: boolean }> {
  const out = new Map<string, { ok: boolean }>();
  for (const d of dates) {
    const st = readDoiFormStatus(root, d);
    if (st) out.set(d, st);
  }
  return out;
}

export interface DoiConfirmationCohortMember {
  id: number;
  /** `true` quando o snapshot de maturação encontrou este id com
   *  `state === "active"`; `false` quando o id segue não-active (ou não
   *  reapareceu no snapshot de maturação, mesmo padrão fail-soft de
   *  "ausência não é confirmação"). */
  confirmed: boolean;
  /** #8548 — canal pago do cadastro (`google-ads`/`meta-ads`/`microsoft-ads`/
   *  `orgânico`/desconhecido), via `resolveCohortCanal`. Alimenta a
   *  decomposição `canal` de `doi-confirmacao-dia`. */
  canal: string;
}

/**
 * Canal pago de um membro da safra (#8548), só a partir dos snapshots — a
 * mesma ordem de `buildConfirmationReport` sem a fonte do store (que este
 * módulo não abre): (1) `utm_source` não vazio no snapshot de nascimento;
 * (2) o primeiro `utm_source` não vazio de um snapshot POSTERIOR (o endpoint
 * de lista do Kit serve `fields` com atraso); (3) `""` no nascimento (#10507,
 * campo comprovadamente vazio) → orgânico; (4) nenhum dado → desconhecido,
 * nunca orgânico. O PRIMEIRO valor vence o último porque o reativar pode
 * sobrescrever o `utm_source` no Kit (#8235). @pure
 */
export function resolveCohortCanal(
  id: number,
  birth: SubscriberStateRecord,
  laterSnapshotsAsc: readonly ReadonlyMap<number, SubscriberStateRecord>[],
): string {
  if (birth.utm_source) return classifyCanalPago(birth.utm_source, true);
  for (const byId of laterSnapshotsAsc) {
    const r = byId.get(id);
    if (r?.utm_source) return classifyCanalPago(r.utm_source, true);
  }
  if (birth.utm_source === "") return classifyCanalPago("", true);
  return classifyCanalPago(undefined, false);
}

export interface DoiConfirmationCohortResult {
  /** Vazio quando a safra não pôde ser resolvida — ver `motivoIndeterminado`. */
  cohort: DoiConfirmationCohortMember[];
  /** Presente sempre que `cohort` está vazio — motivo elegível pra virar o
   *  `motivo` de um `MetricResult.qualidade === 'indeterminado'`. */
  motivoIndeterminado?: string;
  /** `true` quando a safra foi montada SEM o filtro do form DOI (snapshot do
   *  dia sem `doi_form`) — inclui órfãos, a taxa é um PISO. */
  semFiltroDoi?: boolean;
}

/**
 * Reconstrói a safra de confirmação DOI do dia `cohortDate` a partir de
 * snapshots já carregados (`snapshotsByDate`, chave = data `AAAA-MM-DD`).
 *
 * Definição operacional (mesma da issue #7176/`doiConfirmacaoDiaDef`):
 * safra = assinantes cujo `created_at` cai em `cohortDate` E que estavam
 * `inactive` NO SNAPSHOT DESSE DIA (o único jeito de saber "nasceu inactive"
 * — o estado de criação não sobrevive fora do snapshot do próprio dia, essa
 * é a lacuna que este mecanismo existe pra fechar). Confirmado = o mesmo id
 * aparece `active` num snapshot tirado ≥ `maturationHours` depois.
 *
 * **Cruzamento com o form DOI (#8552 a):** o snapshot do dia pode carregar
 * `doi_form: true` (participação em `KIT_DOI_FORM_ID`, gravada pelo CLI).
 * Havendo esse dado no snapshot do dia D, a safra é só quem estava vinculado
 * ao form; sem ele (snapshots anteriores a esta fatia, ou `kit.doiFormId`
 * ausente), cai no comportamento antigo — "todo `inactive` criado no dia".
 *
 * @pure — todos os snapshots já vêm carregados; nenhuma leitura de disco.
 */
export function buildDoiConfirmationCohort(
  snapshotsByDate: ReadonlyMap<string, readonly SubscriberStateRecord[]>,
  cohortDate: string,
  maturationHours = 48,
  doiStatusByDate?: ReadonlyMap<string, { ok: boolean }>,
): DoiConfirmationCohortResult {
  const dates = [...snapshotsByDate.keys()].sort();
  if (dates.length < 2) {
    return {
      cohort: [],
      motivoIndeterminado: `menos de 2 snapshots diários disponíveis (${dates.length}) — sem histórico suficiente pra reconstruir a safra`,
    };
  }
  const dayRecords = snapshotsByDate.get(cohortDate);
  if (!dayRecords) {
    return {
      cohort: [],
      motivoIndeterminado: `sem snapshot do próprio dia ${cohortDate} — o estado de criação (inactive) só é observável no snapshot tirado naquele dia`,
    };
  }
  const bornInactive = dayRecords.filter((r) => r.state === "inactive" && brtDayKey(r.created_at) === cohortDate);
  // #8552 (a): quando o snapshot do dia trouxe a participação no form DOI
  // (qualquer record com `doi_form`), a safra é só quem estava vinculado ao
  // form — quem nunca foi vinculado (órfão, `kit-doi-orphan-guard`) nunca
  // recebeu o e-mail e não teve chance de confirmar; ele é perda de ativação
  // por defeito, medida à parte, não desinteresse. Sem cobertura (snapshot
  // antigo ou form não configurado), mantém "todo inactive criado no dia".
  // `doi-form-status.json` (gravado pelo CLI diário) distingue "leitura do
  // form falhou" (ok:false -> sem filtro, piso) de "form lido ok mas ninguém
  // do dia vinculado" (ok:true -> filtra; safra vazia, motivo próprio). Sem
  // status (snapshot antigo), cai na heurística por `doi_form` presente.
  const status = doiStatusByDate?.get(cohortDate);
  const formCoverage = status ? status.ok : dayRecords.some((r) => r.doi_form === true);
  const cohortBirths = formCoverage ? bornInactive.filter((r) => r.doi_form === true) : bornInactive;
  if (cohortBirths.length === 0) {
    return {
      cohort: [],
      motivoIndeterminado: `nenhum assinante inactive criado em ${cohortDate}${formCoverage ? " e vinculado ao form DOI" : ""} no snapshot desse dia`,
    };
  }
  const maturationDateKey = addHoursToDateKey(cohortDate, maturationHours);
  const maturedSnapshotDate = dates.find((d) => d >= maturationDateKey);
  if (!maturedSnapshotDate) {
    return {
      cohort: [],
      motivoIndeterminado: `safra de ${cohortDate} ainda não maturou (precisa de snapshot >= ${maturationDateKey}; mais recente disponível é ${dates[dates.length - 1]})`,
    };
  }
  const maturedRecords = snapshotsByDate.get(maturedSnapshotDate)!;
  const maturedById = new Map(maturedRecords.map((r) => [r.id, r]));
  // Snapshots posteriores ao dia da safra, indexados por id — só pra achar o
  // canal de quem nasceu com `fields` ainda defasado (`resolveCohortCanal`).
  const laterById = dates
    .filter((d) => d > cohortDate)
    .map((d) => (d === maturedSnapshotDate ? maturedById : new Map(snapshotsByDate.get(d)!.map((r) => [r.id, r]))));
  const cohort: DoiConfirmationCohortMember[] = cohortBirths.map((birth) => ({
    id: birth.id,
    confirmed: maturedById.get(birth.id)?.state === "active",
    canal: resolveCohortCanal(birth.id, birth, laterById),
  }));
  return { cohort, ...(formCoverage ? {} : { semFiltroDoi: true }) };
}

/**
 * A safra mais recente que já resolve (#8548): anda para trás a partir do
 * snapshot mais novo, no máximo `maxLookbackDays` datas de snapshot, e
 * devolve o primeiro dia cuja safra de `buildDoiConfirmationCohort` saiu não
 * vazia. Existe porque a safra de HOJE nunca resolve (precisa de 48h de
 * maturação): um painel que pedisse a métrica só para "hoje" ficaria
 * eternamente `indeterminado`, que é o defeito que esta função fecha no
 * Studio (`studio-metrics.ts`).
 *
 * `cohortDate: null` quando nenhum dia da janela resolve — o chamador mostra
 * `motivoIndeterminado`. @pure
 */
export function findLatestResolvedDoiCohort(
  snapshotsByDate: ReadonlyMap<string, readonly SubscriberStateRecord[]>,
  doiStatusByDate?: ReadonlyMap<string, { ok: boolean }>,
  maxLookbackDays = 14,
  maturationHours = 48,
): { cohortDate: string; result: DoiConfirmationCohortResult } | { cohortDate: null; motivoIndeterminado: string } {
  const dates = [...snapshotsByDate.keys()].sort();
  if (dates.length === 0) {
    return {
      cohortDate: null,
      motivoIndeterminado: "nenhum snapshot diário do Kit disponível (scripts/subscriber-state-snapshot.ts)",
    };
  }
  let motivoMaisRecente: string | null = null;
  for (const date of dates.slice(-maxLookbackDays).reverse()) {
    const result = buildDoiConfirmationCohort(snapshotsByDate, date, maturationHours, doiStatusByDate);
    if (result.cohort.length > 0) return { cohortDate: date, result };
    motivoMaisRecente ??= result.motivoIndeterminado ?? null;
  }
  return {
    cohortDate: null,
    motivoIndeterminado:
      `nenhuma safra resolvida nas últimas ${maxLookbackDays} datas de snapshot` +
      (motivoMaisRecente ? ` (mais recente: ${motivoMaisRecente})` : ""),
  };
}

// ---------------------------------------------------------------------------
// Safra de primeira abertura (#16571) — substitui a de confirmação a partir de
// ABERTURA_DEFINICAO_DESDE
// ---------------------------------------------------------------------------

export interface AberturaCohortResult {
  /** Só quem tem dado de abertura na janela. Vazio = ver `motivoIndeterminado`. */
  cohort: Array<{ id: number; abriu: boolean; canal: string }>;
  /** Cadastros da safra sem dado de abertura (fora do denominador). */
  semDado: number;
  motivoIndeterminado?: string;
}

interface IndiceNascimentos {
  snapshots: Array<Map<number, SubscriberStateRecord>>;
  /** Dia BRT do cadastro -> primeira aparição de cada id (snapshots em ordem). */
  births: Map<string, Map<number, { rec: SubscriberStateRecord; snapshot: number }>>;
}

const indices = new WeakMap<object, IndiceNascimentos>();

/**
 * Uma passada só por carga de snapshots: o painel testa uma safra por data, e
 * converter fuso por assinante e por snapshot a cada safra custava segundos.
 * Cacheado pela identidade do mapa (que os chamadores não mutam depois).
 */
function indiceNascimentos(snapshotsByDate: ReadonlyMap<string, readonly SubscriberStateRecord[]>): IndiceNascimentos {
  let indice = indices.get(snapshotsByDate);
  if (indice) return indice;
  const dates = [...snapshotsByDate.keys()].sort();
  const snapshots = dates.map((d) => new Map(snapshotsByDate.get(d)!.map((r) => [r.id, r])));
  const births: IndiceNascimentos["births"] = new Map();
  const vistos = new Set<number>();
  snapshots.forEach((byId, i) => {
    for (const r of byId.values()) {
      if (vistos.has(r.id)) continue;
      const criado = Date.parse(r.created_at);
      if (Number.isNaN(criado)) continue;
      vistos.add(r.id);
      // BRT = UTC-3, sem horário de verão.
      const dia = new Date(criado - 3 * 3_600_000).toISOString().slice(0, 10);
      let doDia = births.get(dia);
      if (!doDia) births.set(dia, (doDia = new Map()));
      doDia.set(r.id, { rec: r, snapshot: i });
    }
  });
  indice = { snapshots, births };
  indices.set(snapshotsByDate, indice);
  return indice;
}

/**
 * Safra = TODOS os cadastros do dia `cohortDate` (BRT), vistos em qualquer
 * snapshot desse dia em diante; o canal sai do primeiro em que aparecem
 * (`resolveCohortCanal`). Só resolve quando o store já alcançou o fim da
 * janela do último cadastro possível do dia. @pure
 */
export function buildAberturaCohort(
  snapshotsByDate: ReadonlyMap<string, readonly SubscriberStateRecord[]>,
  cohortDate: string,
  data: AberturaData | null,
  dias: number,
): AberturaCohortResult {
  const vazio = (motivoIndeterminado: string, semDado = 0): AberturaCohortResult => ({ cohort: [], semDado, motivoIndeterminado });
  if (!data || data.alcanceMs === null) {
    return vazio("sem dado de abertura: store de assinantes ausente ou sem aberturas do Kit ingeridas");
  }
  if (data.alcanceMs < fimJanelaSafraMs(cohortDate, dias)) {
    return vazio(`janela de ${dias} dias da safra de ${cohortDate} ainda não passou (ou as aberturas dela não foram ingeridas)`);
  }
  const inicioDia = Date.parse(`${cohortDate}T00:00:00-03:00`);
  const lacuna = lacunaNaJanela(data, inicioDia, fimJanelaSafraMs(cohortDate, dias));
  if (lacuna) return vazio(`safra de ${cohortDate}: ${lacuna}`);
  const { snapshots, births: porDia } = indiceNascimentos(snapshotsByDate);
  const births = porDia.get(cohortDate);
  if (!births) return vazio(`nenhum cadastro de ${cohortDate} nos snapshots do Kit`);
  const cohort: AberturaCohortResult["cohort"] = [];
  let semDado = 0;
  for (const [id, { rec, snapshot }] of births) {
    const status = statusAbertura(data, id, rec.created_at, dias);
    if (status !== "abriu" && status !== "nao-abriu") {
      semDado++;
      continue;
    }
    cohort.push({ id, abriu: status === "abriu", canal: resolveCohortCanal(id, rec, snapshots.slice(snapshot + 1)) });
  }
  if (cohort.length === 0) return vazio(`safra de ${cohortDate}: nenhum dos ${births.size} cadastro(s) tem dado de abertura`, semDado);
  return { cohort, semDado };
}

/**
 * A safra de abertura mais recente que resolve (painel), só a partir de
 * ABERTURA_DEFINICAO_DESDE, andando para trás nas datas de snapshot. @pure
 */
export function findLatestAberturaCohort(
  snapshotsByDate: ReadonlyMap<string, readonly SubscriberStateRecord[]>,
  data: AberturaData | null,
  dias: number,
): { cohortDate: string | null; result: AberturaCohortResult } {
  const dates = [...snapshotsByDate.keys()].filter((d) => d >= ABERTURA_DEFINICAO_DESDE).sort();
  let motivo: string | undefined;
  for (const date of dates.reverse()) {
    const result = buildAberturaCohort(snapshotsByDate, date, data, dias);
    if (result.cohort.length > 0) return { cohortDate: date, result };
    motivo = result.motivoIndeterminado;
  }
  return {
    cohortDate: null,
    result: { cohort: [], semDado: 0, motivoIndeterminado: motivo ?? `nenhuma safra desde ${ABERTURA_DEFINICAO_DESDE} nos snapshots` },
  };
}
