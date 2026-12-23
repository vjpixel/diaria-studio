/**
 * scripts/lib/meta-capi-staleness.ts (#7776, follow-up do #5504)
 *
 * Lógica PURA + I/O de rede injetável do alarme periódico que confere se a
 * Meta Conversions API segue entregando eventos de servidor ao dataset
 * (pixel). A CAPI é fail-soft por design (`scripts/lib/shared/meta-capi.ts`),
 * então sem este alarme nada no projeto enxerga um envio parado.
 *
 * ## Fonte da leitura (#16625)
 *
 * `GET {dataset_id}/stats?aggregation=event&event_source=SERVER_ONLY`. O campo
 * usado antes (`server_last_fired_time`) não consta da referência do AdsPixel.
 * Referências conferidas em 23/12/2026:
 *   - https://developers.facebook.com/docs/marketing-api/reference/ads-pixel/stats/
 *     (`event_source` = `SERVER_ONLY`, `start_time`/`end_time`, dados de até
 *     7 dias, erros 100/190/200/368/80004);
 *   - https://developers.facebook.com/docs/marketing-api/reference/ads-pixel-stats-result/
 *     (linha `{aggregation, start_time, data}`, `start_time` = início da hora);
 *   - SDK oficial, `adobjects/adspixelstats.py` (item de `data`: `value`,
 *     `count`).
 * A documentação não traz exemplo de resposta. O formato foi conferido num GET
 * real em 23/12/2026 (v27.0, token com `ads_read`): uma linha por hora COM
 * evento, `start_time` como `2026-12-23T19:00:00+0000`, `count` numérico,
 * `paging.cursors.after` + `paging.next`, e cerca de 1 h de atraso na última
 * hora. Formato fora disso vira `cannot-verify`.
 *
 * O "último evento de servidor" é o maior `start_time` com `count > 0`
 * (precisão de hora). Como a borda só cobre 7 dias, lista vazia NÃO prova que
 * nunca houve disparo: é `cannot-verify`, nunca `stale`.
 *
 * ## Fail-soft do PRÓPRIO alarme
 *
 * Leitura que não aconteceu nunca vira alarme de envio parado. Ela é contada
 * à parte: `CANNOT_VERIFY_ALARM_THRESHOLD` execuções seguidas abrem issue
 * própria (#16625, `scripts/meta-capi-staleness-alarm.ts`).
 *
 * @module
 */

import { META_ADS_GRAPH_VERSION } from "./shared/meta-graph.ts"; // #14124

/** Dias sem evento de servidor antes de considerar "parado". O uso normal
 * (dezenas de cadastros/dia) faz este threshold generoso. */
export const DEFAULT_CAPI_STALENESS_THRESHOLD_DAYS = 2;

/** Execuções seguidas sem conseguir verificar que abrem issue (#16625). */
export const CANNOT_VERIFY_ALARM_THRESHOLD = 3;

// ---------------------------------------------------------------------------
// Staleness pura
// ---------------------------------------------------------------------------

export interface CapiStalenessCheck {
  isStale: boolean;
  daysSinceLastFired: number;
}

/**
 * Avalia se o último evento de servidor está STALE em relação a `now`.
 *
 * @pure
 */
export function computeCapiStaleness(
  serverLastFiredTime: string,
  now: Date,
  thresholdDays: number = DEFAULT_CAPI_STALENESS_THRESHOLD_DAYS,
): CapiStalenessCheck {
  const daysSinceLastFired = Math.floor((now.getTime() - new Date(serverLastFiredTime).getTime()) / 86_400_000);
  return { isStale: daysSinceLastFired > thresholdDays, daysSinceLastFired };
}

// ---------------------------------------------------------------------------
// Token e motivo de falha
// ---------------------------------------------------------------------------

/** #16625 — token de leitura, o primeiro preenchido: a variável própria
 * (opcional), o de anúncios (`ads_read`, lê o `/stats`) e, por último, o de
 * envio (que responde 400 "Missing Permission"). */
export function resolveCapiReadToken(env: Record<string, string | undefined>): string | undefined {
  return (
    env.META_CAPI_READ_TOKEN?.trim() ||
    env.META_ADS_ACCESS_TOKEN?.trim() ||
    env.META_CAPI_ACCESS_TOKEN?.trim() ||
    undefined
  );
}

export type CannotVerifyReason = "not_configured" | "meta_error" | "network_error" | "no_data" | "unexpected_response";

/** `transient` passa sozinha; `permanent` exige mexer em permissão/token;
 * `inconclusive` = a Meta respondeu 200 sem nada que permita concluir. */
export type CannotVerifyClass = "transient" | "permanent" | "inconclusive";

export interface MetaErrorDetail {
  status?: number;
  code?: number;
  subcode?: number;
  /** Já sanitizada (`sanitizeMetaMessage`). */
  message?: string;
}

/** Códigos de falha passageira da Graph API (indisponibilidade e limite de
 * uso): https://developers.facebook.com/docs/graph-api/guides/error-handling/
 * (1, 2, 4, 17, 341, 368) e a referência do `/stats` (80004); 32 e 613 são os
 * demais limites de uso da Graph API. */
const TRANSIENT_META_CODES = new Set([1, 2, 4, 17, 32, 341, 368, 613, 80004]);

export function classifyCannotVerify(reason: CannotVerifyReason, detail: MetaErrorDetail = {}): CannotVerifyClass {
  if (reason === "network_error") return "transient";
  if (reason === "no_data" || reason === "unexpected_response") return "inconclusive";
  if (reason === "not_configured") return "permanent";
  if (detail.code !== undefined && TRANSIENT_META_CODES.has(detail.code)) return "transient";
  if (detail.status !== undefined && (detail.status >= 500 || detail.status === 429)) return "transient";
  return "permanent";
}

/** A mensagem vai para log e para issue em repositório PÚBLICO: tira token,
 * URL, e-mail, ids longos, menções e quebras de linha. */
export function sanitizeMetaMessage(raw: string, token?: string): string {
  let out = raw;
  if (token) out = out.split(token).join("[token]");
  return out
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\b(access_token|input_token)=[^\s&"']+/gi, "$1=[token]")
    .replace(/\bEA[A-Za-z0-9_-]{20,}/g, "[token]")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
    .replace(/\d{9,}/g, "[id]")
    .replace(/[`@<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/** Uma linha com motivo, HTTP, código e mensagem da Meta. */
export function describeCannotVerify(reason: CannotVerifyReason, detail: MetaErrorDetail = {}): string {
  const parts: string[] = [reason];
  if (detail.status !== undefined) parts.push(`HTTP ${detail.status}`);
  if (detail.code !== undefined) {
    parts.push(`código ${detail.code}${detail.subcode !== undefined ? `/${detail.subcode}` : ""}`);
  }
  if (detail.message) parts.push(`"${detail.message}"`);
  return parts.join(", ");
}

/** O que dizer ao editor, por motivo, classe e erro da Meta. */
export function cannotVerifyGuidance(
  reason: CannotVerifyReason,
  failureClass: CannotVerifyClass,
  detail: MetaErrorDetail = {},
): string {
  if (reason === "not_configured") {
    return "Falha permanente: não há token no .env da máquina da task. Preencha META_ADS_ACCESS_TOKEN ou META_CAPI_READ_TOKEN (permissão ads_read e acesso ao pixel no Gerenciador de Negócios).";
  }
  if (reason === "no_data") {
    return "A Meta respondeu sem nenhum evento de servidor nos últimos 7 dias. O envio pode estar parado (ou o token não enxerga os eventos): confira no Events Manager a data do último evento de servidor.";
  }
  if (reason === "unexpected_response") {
    return "A Meta respondeu num formato que o alarme não reconhece: conferir scripts/lib/meta-capi-staleness.ts contra a referência do /stats.";
  }
  if (failureClass === "transient") {
    return "Falha passageira (rede, erro 5xx ou limite de uso): costuma passar sozinha. Se esta issue não fechar em alguns dias, confira a rede da máquina e o status da Meta.";
  }
  // O código 100 também é "parâmetro inválido": aí trocar o token não resolve.
  if (detail.code === 100 && !/missing permission/i.test(detail.message ?? "")) {
    return "Falha permanente (parâmetro inválido no pedido): conferir a consulta em scripts/lib/meta-capi-staleness.ts contra a referência do /stats. Não é caso de trocar o token.";
  }
  return "Falha permanente (permissão ou token): o alarme usa META_CAPI_READ_TOKEN, META_ADS_ACCESS_TOKEN ou META_CAPI_ACCESS_TOKEN, nessa ordem, do .env da máquina da task. O primeiro preenchido precisa de ads_read e acesso ao pixel no Gerenciador de Negócios.";
}

// ---------------------------------------------------------------------------
// Leitura do dataset — rede injetável, nunca lança
// ---------------------------------------------------------------------------

export type MetaCapiDatasetReadResult =
  | { ok: true; serverLastFiredTime: string }
  | { ok: false; reason: CannotVerifyReason; detail: MetaErrorDetail };

export interface FetchDatasetStalenessOptions {
  /** Ver `resolveCapiReadToken`; `undefined`/`""` é "não configurado". */
  accessToken: string | undefined;
  datasetId?: string;
  apiVersion?: string;
  /** Override do host base — só pra teste. */
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** Mesmo dataset de `META_CAPI_DEFAULT_DATASET_ID`
 * (`scripts/lib/shared/meta-capi.ts`), duplicado de propósito: este módulo só
 * roda em Node e não precisa seguir o `shared/` do Worker. Não é secret. */
export const META_CAPI_STALENESS_DEFAULT_DATASET_ID = "1285191740325112";

const DEFAULT_API_VERSION = META_ADS_GRAPH_VERSION;
const DEFAULT_FETCH_TIMEOUT_MS = 8000;
/** A referência limita os dados a 7 dias; 1h de folga para não cair fora. */
const STATS_WINDOW_MS = 7 * 86_400_000 - 3_600_000;
const STATS_MAX_PAGES = 30;

interface StatsPage {
  data?: unknown;
  paging?: { next?: unknown; cursors?: { after?: unknown } };
}

/** `latest`: `start_time` (ms) mais recente com `count > 0`. `unreadable`:
 * alguma linha sem os campos esperados (linha legível zerada não é isso). */
function scanRows(rows: unknown[]): { latest: number | null; unreadable: boolean } {
  let latest: number | null = null;
  let unreadable = false;
  for (const row of rows as Array<{ start_time?: unknown; data?: unknown } | null>) {
    const ms = typeof row?.start_time === "string" ? Date.parse(row.start_time) : NaN;
    const items = row?.data;
    if (isNaN(ms) || !Array.isArray(items)) {
      unreadable = true;
      continue;
    }
    const counts = (items as Array<{ count?: unknown } | null>).map((s) => s?.count);
    if (counts.some((c) => typeof c !== "number")) unreadable = true;
    if (counts.some((c) => typeof c === "number" && c > 0) && (latest === null || ms > latest)) latest = ms;
  }
  return { latest, unreadable };
}

async function readMetaError(res: Response, token: string): Promise<MetaErrorDetail> {
  const detail: MetaErrorDetail = { status: res.status };
  try {
    const body = (await res.json()) as { error?: { message?: unknown; code?: unknown; error_subcode?: unknown } };
    const error = body?.error;
    if (typeof error?.code === "number") detail.code = error.code;
    if (typeof error?.error_subcode === "number") detail.subcode = error.error_subcode;
    if (typeof error?.message === "string") detail.message = sanitizeMetaMessage(error.message, token);
  } catch {
    // corpo não-JSON: o status HTTP já classifica a falha.
  }
  return detail;
}

/**
 * Lê o último evento SERVER-SIDE do dataset. Nunca lança: falha de rede, de
 * HTTP ou de formato volta como `ok: false`.
 */
export async function fetchDatasetServerLastFiredTime(
  options: FetchDatasetStalenessOptions,
  now: Date,
  thresholdDays: number = DEFAULT_CAPI_STALENESS_THRESHOLD_DAYS,
): Promise<MetaCapiDatasetReadResult> {
  const token = options.accessToken;
  if (!token) return { ok: false, reason: "not_configured", detail: {} };

  const datasetId = options.datasetId ?? META_CAPI_STALENESS_DEFAULT_DATASET_ID;
  const apiVersion = options.apiVersion ?? DEFAULT_API_VERSION;
  const base = options.apiBaseUrl ?? `https://graph.facebook.com/${apiVersion}`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const query = new URLSearchParams({
    aggregation: "event",
    event_source: "SERVER_ONLY",
    start_time: String(Math.floor((now.getTime() - STATS_WINDOW_MS) / 1000)),
  });

  let latest: number | null = null;
  let unreadable = false;
  let truncated = false;
  for (let page = 1; ; page++) {
    let res: Response;
    try {
      // Token no header Authorization, nunca na query string (#7893). Por isso
      // a paginação segue o cursor, nunca a URL de `paging.next`.
      res = await fetchImpl(`${base}/${datasetId}/stats?${query}`, {
        signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      return { ok: false, reason: "network_error", detail: {} };
    }
    if (!res.ok) return { ok: false, reason: "meta_error", detail: await readMetaError(res, token) };

    let body: StatsPage;
    try {
      body = (await res.json()) as StatsPage;
    } catch {
      return { ok: false, reason: "unexpected_response", detail: { status: res.status } };
    }
    if (!Array.isArray(body?.data)) return { ok: false, reason: "unexpected_response", detail: { status: res.status } };
    const scan = scanRows(body.data);
    unreadable ||= scan.unreadable;
    if (scan.latest !== null && (latest === null || scan.latest > latest)) latest = scan.latest;

    if (!body.paging?.next) break;
    const after = body.paging.cursors?.after;
    if (typeof after !== "string" || page >= STATS_MAX_PAGES) {
      truncated = true;
      break;
    }
    query.set("after", after);
  }

  // Leitura parcial só serve para afirmar que há evento recente.
  if (truncated && (latest === null || computeCapiStaleness(new Date(latest).toISOString(), now, thresholdDays).isStale)) {
    return { ok: false, reason: "unexpected_response", detail: { message: "paginação incompleta" } };
  }
  if (latest === null) return { ok: false, reason: unreadable ? "unexpected_response" : "no_data", detail: {} };
  return { ok: true, serverLastFiredTime: new Date(latest).toISOString() };
}

// ---------------------------------------------------------------------------
// Veredito consolidado — junta leitura + staleness numa única classificação
// ---------------------------------------------------------------------------

export type MetaCapiStalenessVerdict = "ok" | "stale" | "cannot-verify";

export interface MetaCapiStalenessEvaluation {
  verdict: MetaCapiStalenessVerdict;
  /** `null` quando `verdict === "cannot-verify"`. */
  check: CapiStalenessCheck | null;
  serverLastFiredTime: string | null;
  /** `null` nos outros vereditos. */
  cannotVerifyReason: CannotVerifyReason | null;
  cannotVerifyDetail?: MetaErrorDetail;
}

/**
 * Combina `fetchDatasetServerLastFiredTime` + `computeCapiStaleness` num
 * único veredito. Nunca lança — herda o fail-soft da leitura.
 */
export async function evaluateMetaCapiStaleness(
  options: FetchDatasetStalenessOptions,
  now: Date,
  thresholdDays: number = DEFAULT_CAPI_STALENESS_THRESHOLD_DAYS,
): Promise<MetaCapiStalenessEvaluation> {
  const read = await fetchDatasetServerLastFiredTime(options, now, thresholdDays);
  if (!read.ok) {
    return {
      verdict: "cannot-verify",
      check: null,
      serverLastFiredTime: null,
      cannotVerifyReason: read.reason,
      cannotVerifyDetail: read.detail,
    };
  }
  const check = computeCapiStaleness(read.serverLastFiredTime, now, thresholdDays);
  return {
    verdict: check.isStale ? "stale" : "ok",
    check,
    serverLastFiredTime: read.serverLastFiredTime,
    cannotVerifyReason: null,
  };
}

// ---------------------------------------------------------------------------
// Contagem de "não foi possível verificar" (#16625)
// ---------------------------------------------------------------------------

export interface CannotVerifyStreak {
  streak: number;
  /** O diagnóstico vigente: o da última falha, exceto que uma `transient` não
   * apaga um diagnóstico anterior que não era passageiro. */
  diagnosis: {
    reason: CannotVerifyReason;
    failureClass: CannotVerifyClass;
    description: string;
    guidance: string;
    /** Motivo + código: quando muda, a issue aberta recebe comentário. */
    signature: string;
  } | null;
}

export function emptyCannotVerifyStreak(): CannotVerifyStreak {
  return { streak: 0, diagnosis: null };
}

export function advanceCannotVerifyStreak(
  previous: CannotVerifyStreak,
  reason: CannotVerifyReason,
  detail: MetaErrorDetail = {},
): CannotVerifyStreak {
  const failureClass = classifyCannotVerify(reason, detail);
  const current = {
    reason,
    failureClass,
    description: describeCannotVerify(reason, detail),
    guidance: cannotVerifyGuidance(reason, failureClass, detail),
    signature: `${reason}:${detail.code ?? ""}`,
  };
  const keep = failureClass === "transient" && previous.diagnosis && previous.diagnosis.failureClass !== "transient";
  return { streak: previous.streak + 1, diagnosis: keep ? previous.diagnosis : current };
}

// ---------------------------------------------------------------------------
// Idempotência do e-mail — 1 alarme por dia-calendário UTC (mesmo padrão de
// `ads-spend-ingest-alarm.ts`/`lib/ads-spend-ingest-alarm.ts`)
// ---------------------------------------------------------------------------

export interface MetaCapiStalenessAlarmState {
  lastAlarmedDay: string | null;
}

export function emptyMetaCapiStalenessAlarmState(): MetaCapiStalenessAlarmState {
  return { lastAlarmedDay: null };
}

export function shouldSendMetaCapiStalenessAlarm(
  evaluation: MetaCapiStalenessEvaluation,
  state: MetaCapiStalenessAlarmState,
  now: Date,
): boolean {
  if (evaluation.verdict !== "stale") return false;
  const today = now.toISOString().slice(0, 10);
  return state.lastAlarmedDay !== today;
}

export function markMetaCapiStalenessAlarmed(now: Date): MetaCapiStalenessAlarmState {
  return { lastAlarmedDay: now.toISOString().slice(0, 10) };
}

// ---------------------------------------------------------------------------
// E-mail
// ---------------------------------------------------------------------------

export function buildMetaCapiStalenessAlarmEmail(
  evaluation: MetaCapiStalenessEvaluation,
  issueLines: string,
): { subject: string; body: string } {
  const detail = `o último evento server-side foi há ${evaluation.check?.daysSinceLastFired} dia(s) (${evaluation.serverLastFiredTime}).`;
  return {
    subject: "⚠️ Diaria-Meta-Capi-Staleness-Alarm: CompleteRegistration server-side parado",
    body:
      `A Meta Conversions API (#5504) não está entregando eventos — ${detail}\n\n` +
      `Confira se META_CAPI_ACCESS_TOKEN segue setado e válido nos 3 workers (poll, cursos, reativar):\n\n` +
      `  cd workers/poll && npx wrangler secret list\n` +
      `  cd workers/cursos && npx wrangler secret list\n` +
      `  cd workers/reativar && npx wrangler secret list\n\n` +
      `Setar o secret é ação de credencial do editor (wrangler secret put META_CAPI_ACCESS_TOKEN em cada ` +
      `worker) — este alarme só detecta, não corrige.` +
      issueLines,
  };
}
