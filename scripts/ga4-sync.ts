#!/usr/bin/env node
/**
 * scripts/ga4-sync.ts (#5248)
 *
 * Ingestão da Google Analytics Data API (GA4) — a única fonte de
 * comportamento PÓS-CLIQUE na home hospedada `diar.ia.br` (custom hostname
 * da Beehiiv, fora da zona Cloudflare — `scripts/lib/shared/ai-referrer-log.ts`
 * cobre citação por IA via header Referer nos Workers de curadoria, mas não
 * alcança a home). Decisão do editor (14/08/2026, #5248): consertar e
 * ingerir, não aposentar.
 *
 * Puxa 4 relatórios da propriedade configurada em `GA4_PROPERTY_ID`:
 *   - `overview`: sessions, screenPageViews, engagedSessions, averageSessionDuration
 *     por dia (dimension `date`), sobre a janela `--days`.
 *   - `top-pages`: screenPageViews por `pagePath` (top N por pageviews) na
 *     mesma janela — é o relatório que dá comportamento pós-clique de fato
 *     (o que o visitante lê depois de chegar).
 *   - `channel` (#7184, fatia 12 do épico #7172): sessions por
 *     `date`/`sessionSource`/`sessionMedium`/`sessionCampaignName`/`hostName`
 *     — o TOPO de funil (visita) que estava sendo descartado na coleta.
 *     `hostName` é obrigatório: a propriedade cobre o Vigil.ia.br inteiro
 *     (eia./livros./cursos./arquivo./especial./poll.diaria.workers.dev), e
 *     sem ele a `/` do apex funde com a `/` dos outros Workers. A allowlist
 *     de host que serve o cadastro da diária é aplicada NA LEITURA, por
 *     `scripts/lib/metrics/ga4-channel.ts` — este script só coleta.
 *   - `channel-group`: sessions por `date`/`sessionDefaultChannelGroup` — o
 *     agrupamento heurístico do próprio Google, coluna de CONFERÊNCIA ao
 *     lado da classificação de `channel` (nunca a fonte da classificação —
 *     ver docstring de `ga4-channel.ts` pro porquê ele diverge da taxonomia
 *     de 6 classes do projeto).
 *
 * Salva snapshot em `data/ga4-cache/{YYYY-MM-DD}.json` (timestamp da
 * execução) + `data/ga4-cache/latest.json` (ponteiro pro snapshot mais
 * recente, mesmo padrão de `data/beehiiv-cache/`) — **exceto quando o
 * snapshot é parcial** (`--end` != "yesterday", #8000): nesse caso o
 * arquivo datado grava sob um nome DIFERENTE, `{YYYY-MM-DD}.partial-{end}.json`
 * (#8015 — nunca colide com o datado completo do mesmo dia), e `latest.json`
 * fica intocado.
 *
 * FAIL-SOFT explícito (a credencial/propriedade ainda não existe nesta
 * sessão — configuração é ação de painel do editor, ver
 * docs/ga4-data-api-setup.md): `GA4_PROPERTY_ID` ausente ou credencial OAuth
 * ausente/sem o scope `analytics.readonly` terminam com mensagem que aponta
 * pro doc de setup, nunca uma stack trace genérica. Exit codes:
 *   0 = sucesso
 *   1 = erro de API/IO (rede, resposta inesperada)
 *   2 = config ausente (property ID ou credencial OAuth) OU flag CLI
 *       inválida (`--days`/`--end` malformados — ver `resolveEndDate`)
 *
 * Uso:
 *   npx tsx scripts/ga4-sync.ts                  # janela padrão (7 dias), endDate "yesterday"
 *   npx tsx scripts/ga4-sync.ts --days 30
 *   npx tsx scripts/ga4-sync.ts --end today       # inclui o dia corrente (parcial — ver abaixo)
 *   npx tsx scripts/ga4-sync.ts --end 2026-09-10  # data absoluta
 *   npx tsx scripts/ga4-sync.ts --dry-run         # monta os relatórios, não chama a API
 *
 * `--end <yesterday|today|YYYY-MM-DD>` (#8000): default `yesterday` — o
 * comportamento sem a flag é preservado byte a byte. O dia corrente no GA4 é
 * parcial e ainda sofre reprocessamento; por isso o default nunca muda. Só
 * serve como saída de emergência pra leitura ad-hoc ("como está o tráfego
 * hoje?"). Quando `--end` resolve pra algo != "yesterday", o snapshot salvo
 * carrega `partial: true` e `data/ga4-cache/latest.json` (o ponteiro pra
 * série confiável que outros consumidores leem) NUNCA é sobrescrito com um
 * snapshot parcial — o arquivo datado grava sob um nome próprio
 * (`{YYYY-MM-DD}.partial-{end}.json`, #8015), nunca `{YYYY-MM-DD}.json`,
 * pra nunca colidir com o snapshot completo do mesmo dia.
 *
 * Env:
 *   GA4_PROPERTY_ID   obrigatório — Property ID NUMÉRICO (ex: 123456789),
 *                     não o Measurement ID (G-XXXXXXX). Ver docs/ga4-data-api-setup.md.
 *   ~/.config/diaria/.credentials.json  com o scope `analytics.readonly` — ver scripts/oauth-setup.ts.
 */

import { writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { gFetch, GoogleAuthError } from "./google-auth.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, getIntArg, getStringArg, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import {
  resolveGa4PropertyId,
  runGa4Report,
  extractReportRows,
  Ga4ConfigError,
  type Ga4RunReportRequest,
  type Ga4FlatRow,
  type Ga4FetchImpl,
} from "./lib/ga4-client.ts";

loadProjectEnv();

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_DIR = resolve(ROOT, "data/ga4-cache");
const DEFAULT_WINDOW_DAYS = 7;
const TOP_PAGES_LIMIT = 25;

/**
 * Teto de linhas do relatório FINO (`channel` — #7184, fatia 12 do épico
 * #7172): 5 dimensões (`date`,`sessionSource`,`sessionMedium`,
 * `sessionCampaignName`,`hostName`), cardinalidade bem mais alta que
 * `topPages` (1 dimensão). 10k cobre folgado a combinatória real da
 * propriedade — efeito de cota: cada `runReport` conta 1 contra o teto
 * diário de `properties.runReport` da Data API (cota gratuita generosa,
 * ver `describeGa4Failure` 429); o custo por chamada não escala com
 * `limit`, só o tamanho da resposta.
 */
const CHANNEL_REPORT_LIMIT = 10_000;

/**
 * Teto de linhas do relatório de CONFERÊNCIA (`channelGroup` —
 * `sessionDefaultChannelGroup`, ~10 grupos possíveis × dias da janela).
 * Bem menor que `CHANNEL_REPORT_LIMIT` porque a cardinalidade é baixa por
 * desenho (é o agrupamento heurístico do próprio Google).
 */
const CHANNEL_GROUP_REPORT_LIMIT = 1_000;

/** Default de `--end` (#8000) — comportamento preservado byte a byte quando a flag é omitida. */
export const DEFAULT_END_DATE = "yesterday";

/**
 * Valida `--end` (#8000): "yesterday" (default), "today", ou data absoluta
 * `YYYY-MM-DD`. Nunca lança silenciosamente — a mensagem nomeia os 3
 * formatos aceitos. Puro, sem I/O.
 */
export function resolveEndDate(rawEnd: string | undefined): string {
  if (rawEnd === undefined) return DEFAULT_END_DATE;
  if (rawEnd === "yesterday" || rawEnd === "today") return rawEnd;
  if (isValidCalendarDate(rawEnd)) return rawEnd;
  throw new Error(
    `--end inválido: "${rawEnd}". Use "yesterday" (default), "today", ou uma data absoluta "YYYY-MM-DD".`,
  );
}

/**
 * Valida "YYYY-MM-DD" como data de calendário REAL, não só o formato — a
 * regex sozinha (`/^\d{4}-\d{2}-\d{2}$/`) aceita "2026-13-40", que o `Date`
 * do JS normaliza em silêncio (rola pro mês/dia seguinte) em vez de rejeitar
 * (achado P3 do fleet review da #8000). `Date.UTC` + reconferência dos 3
 * componentes contra o que foi digitado pega esse overflow.
 */
function isValidCalendarDate(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return false;
  const [, yearStr, monthStr, dayStr] = match;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

export interface Ga4Snapshot {
  fetched_at: string;
  property_id: string;
  window_days: number;
  end_date: string;
  /** `true` quando `--end` != "yesterday" (dia corrente incluído, ainda
   *  sujeito a reprocessamento no GA4) — ausente/`false` no caminho default.
   *  `saveSnapshot` usa este campo pra NUNCA sobrescrever `latest.json` com
   *  um snapshot parcial (#8000). */
  partial?: boolean;
  overview: Ga4FlatRow[];
  top_pages: Ga4FlatRow[];
  /** Relatório FINO — o que classifica sessões nas 6 classes de F1 via
   *  `scripts/lib/metrics/ga4-channel.ts` (#7184). */
  channel: Ga4FlatRow[];
  /** Relatório de CONFERÊNCIA (`sessionDefaultChannelGroup`, agrupamento
   *  heurístico do Google) — exibido ao lado, NUNCA usado para classificar
   *  (#7184, ver docstring de `ga4-channel.ts` pro porquê ele diverge). */
  channel_group: Ga4FlatRow[];
}

/** Monta os 4 requests desta ingestão (puro — testável sem rede). `endDate`
 *  default "yesterday" preserva o comportamento anterior byte a byte (#8000). */
export function buildSyncRequests(
  propertyId: string,
  windowDays: number,
  endDate: string = DEFAULT_END_DATE,
): Record<"overview" | "topPages" | "channel" | "channelGroup", Ga4RunReportRequest> {
  const dateRanges = [{ startDate: `${windowDays}daysAgo`, endDate }];
  return {
    overview: {
      propertyId,
      dimensions: ["date"],
      metrics: ["sessions", "screenPageViews", "engagedSessions", "averageSessionDuration"],
      dateRanges,
    },
    topPages: {
      propertyId,
      dimensions: ["pagePath"],
      metrics: ["screenPageViews", "averageSessionDuration"],
      dateRanges,
      limit: TOP_PAGES_LIMIT,
    },
    // #7184 — relatório fino: o que classifica sessões nas 6 classes de F1
    // (scripts/lib/metrics/ga4-channel.ts). hostName é obrigatório aqui —
    // sem ele a `/` do apex funde com a `/` de todos os outros Workers da
    // mesma propriedade GA4 (516813959 cobre o Vigil.ia.br inteiro).
    channel: {
      propertyId,
      dimensions: ["date", "sessionSource", "sessionMedium", "sessionCampaignName", "hostName"],
      metrics: ["sessions"],
      dateRanges,
      limit: CHANNEL_REPORT_LIMIT,
    },
    // #7184 — relatório de conferência, exibido ao lado (nunca usado para
    // classificar — ver docstring de ga4-channel.ts).
    channelGroup: {
      propertyId,
      dimensions: ["date", "sessionDefaultChannelGroup"],
      metrics: ["sessions"],
      dateRanges,
      limit: CHANNEL_GROUP_REPORT_LIMIT,
    },
  };
}

async function fetchSnapshot(
  propertyId: string,
  windowDays: number,
  endDate: string,
  fetchImpl: Ga4FetchImpl,
): Promise<Ga4Snapshot> {
  const requests = buildSyncRequests(propertyId, windowDays, endDate);
  const [overviewRes, topPagesRes, channelRes, channelGroupRes] = await Promise.all([
    runGa4Report(requests.overview, fetchImpl),
    runGa4Report(requests.topPages, fetchImpl),
    runGa4Report(requests.channel, fetchImpl),
    runGa4Report(requests.channelGroup, fetchImpl),
  ]);
  return {
    fetched_at: new Date().toISOString(),
    property_id: propertyId,
    window_days: windowDays,
    end_date: endDate,
    ...(endDate !== DEFAULT_END_DATE ? { partial: true as const } : {}),
    overview: extractReportRows(overviewRes),
    top_pages: extractReportRows(topPagesRes),
    channel: extractReportRows(channelRes),
    channel_group: extractReportRows(channelGroupRes),
  };
}

/**
 * Salva o snapshot datado sempre; só sobrescreve `latest.json` (o ponteiro
 * pra série confiável que outros consumidores leem) quando o snapshot NÃO é
 * parcial (#8000) — um `--end today`/data absoluta nunca deve envenenar
 * `latest.json` com um dia ainda incompleto/sujeito a reprocessamento.
 *
 * "É parcial" é DERIVADO de `end_date`, nunca só do campo `partial` do
 * objeto recebido (achado do fleet review da #8000): o único produtor de
 * hoje (`fetchSnapshot`) mantém os dois sincronizados, mas nada além dessa
 * convenção impede um chamador futuro de montar um `Ga4Snapshot` com
 * `end_date: "today"` e esquecer `partial: true` — o que reintroduziria em
 * silêncio o bug que esta issue existe pra prevenir. `snapshot.partial ===
 * true` continua valendo como sinal adicional (ex: um chamador que queira
 * forçar não-overwrite mesmo com `end_date` default), mas `end_date !==
 * DEFAULT_END_DATE` sozinho já basta pra recusar o overwrite.
 *
 * **Nome do arquivo DATADO também é derivado de "é parcial" (#8015).** O
 * `#8000` protegeu `latest.json` de um snapshot parcial, mas o datado
 * continuava nomeado só por `fetched_at.slice(0,10)` — um `--end today`
 * ad-hoc rodado no MESMO dia do sync agendado (default `yesterday`)
 * sobrescrevia `data/ga4-cache/{YYYY-MM-DD}.json` completo com a janela
 * parcial (e vice-versa), o mesmo envenenamento que o `#8000` evitou, só
 * que pelo outro arquivo. Snapshot parcial grava em
 * `{date}.partial-{end_date}.json` (`end_date` sempre "today" ou uma data
 * absoluta `YYYY-MM-DD` — nunca contém caractere inseguro pra nome de
 * arquivo, `resolveEndDate` já validou o formato antes de chegar aqui) —
 * nunca no mesmo nome do datado completo, os dois convivem. Consumidores
 * (`scripts/lib/metrics/registry.ts`) devem tratar `*.partial-*.json` como
 * NÃO-autoritativo e excluí-lo do glob normal de `data/ga4-cache/*.json`.
 */
export function saveSnapshot(
  snapshot: Ga4Snapshot,
  cacheDir: string = CACHE_DIR,
): { datedPath: string; latestPath: string | null } {
  mkdirSync(cacheDir, { recursive: true });
  const dateStr = snapshot.fetched_at.slice(0, 10);
  const isPartial = snapshot.partial === true || snapshot.end_date !== DEFAULT_END_DATE;
  const datedPath = isPartial
    ? resolve(cacheDir, `${dateStr}.partial-${snapshot.end_date}.json`)
    : resolve(cacheDir, `${dateStr}.json`);
  const json = JSON.stringify(snapshot, null, 2);
  writeFileSync(datedPath, json, "utf8");
  if (isPartial) {
    return { datedPath, latestPath: null };
  }
  const latestPath = resolve(cacheDir, "latest.json");
  writeFileSync(latestPath, json, "utf8");
  return { datedPath, latestPath };
}

async function main(): Promise<void> {
  if (refuseDryRunValue(process.argv.slice(2), "ga4-sync")) { process.exitCode = 2; return; } // #17711
  const argv = process.argv.slice(2);
  const dryRun = hasFlag(argv, "dry-run");
  let days: number;
  let endDate: string;
  try {
    days = getIntArg(argv, "days", { min: 1 }) ?? DEFAULT_WINDOW_DAYS;
    endDate = resolveEndDate(getStringArg(argv, "end", { example: "today" }));
  } catch (e) {
    console.error(`[ga4-sync] ${e instanceof Error ? e.message : e}`);
    process.exit(2);
  }

  let propertyId: string;
  try {
    propertyId = resolveGa4PropertyId();
  } catch (e) {
    if (e instanceof Ga4ConfigError) {
      console.error(e.message);
      process.exit(2);
    }
    throw e;
  }

  if (dryRun) {
    const requests = buildSyncRequests(propertyId, days, endDate);
    console.log(
      JSON.stringify(
        { dry_run: true, property_id: propertyId, window_days: days, end_date: endDate, requests },
        null,
        2,
      ),
    );
    return;
  }

  let snapshot: Ga4Snapshot;
  try {
    snapshot = await fetchSnapshot(propertyId, days, endDate, gFetch);
  } catch (e) {
    if (e instanceof GoogleAuthError) {
      console.error(`[ga4-sync] ${e.message}`);
      process.exit(2);
    }
    console.error(`[ga4-sync] falha na ingestão: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }

  const { datedPath, latestPath } = saveSnapshot(snapshot);
  console.log(
    JSON.stringify(
      {
        ok: true,
        property_id: propertyId,
        window_days: days,
        end_date: endDate,
        partial: snapshot.partial ?? false,
        overview_rows: snapshot.overview.length,
        top_pages_rows: snapshot.top_pages.length,
        channel_rows: snapshot.channel.length,
        channel_group_rows: snapshot.channel_group.length,
        saved_to: latestPath ? [datedPath, latestPath] : [datedPath],
      },
      null,
      2,
    ),
  );
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[ga4-sync] erro fatal: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
