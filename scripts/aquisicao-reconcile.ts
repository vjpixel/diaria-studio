#!/usr/bin/env node
/**
 * aquisicao-reconcile.ts (#5734)
 *
 * Preparatório da reconciliação "conversão reportada por painel × cadastros
 * reais" do teste de 3 canais (#5524). Método decidido pelo editor em
 * 21/08/2026 (comentário na issue): **expand[]=stats na API oficial da
 * Beehiiv — coorte real por assinante, sem segmentos novos**.
 *
 * Dois subcomandos:
 *
 *   baseline --from AAAA-MM-DD --to AAAA-MM-DD [--out <path>]
 *     Drena TODAS as subscriptions da publicação via `fetchAllSubscribers`
 *     (cohort-engagement.ts — já usa `expand[]=stats&expand[]=utm_params`,
 *     paginação + guard anti-truncamento #2457) e agrega a coorte real de
 *     cadastros cujo `created` cai na janela [from, to] (to EXCLUSIVO),
 *     agrupados pelo mesmo group key do projeto (`resolveGroupKey`:
 *     utm_source normalizado, fallback referring_site). Grava JSON e imprime
 *     resumo. NUNCA imprime a API key; NUNCA grava PII além do que o próprio
 *     store da Beehiiv já contém (aqui: só contagens agregadas).
 *
 *   factor --baseline <path> --panel <path> [--out <path>]
 *     Puro (sem rede): cruza a coorte real com o input dos painéis
 *     (template: docs/aquisicao-reconcile-panel-template.json) e calcula o
 *     FATOR DE SUPERESTIMAÇÃO por canal = reported_conversions / coorte_real.
 *     Canal sem coorte na janela → fator null + status "sem-coorte"
 *     (nunca divisão por zero, nunca 0 silencioso).
 *
 * A janela só tem dado depois do D0 da campanha (≤24/08, marcador
 * aguardando-ate 2026-08-28 na issue). Este script existe para o dia 28/08
 * ser um comando, não um projeto.
 *
 * @pure aggregateBaseline/computeFactor — I/O só nos subcomandos CLI.
 */
import "dotenv/config";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadBeehiivConfig } from "./lib/beehiiv-config.ts";
import { isMainModule, parseArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { brtDateOf } from "./lib/ads-rolling-window.ts";
import { BRT_MINUS_UTC_HOURS } from "./lib/shared/brt.ts";
import {
  fetchAllSubscribers,
  resolveGroupKey,
  type EngagementSubscriber,
} from "./cohort-engagement.ts";
import { listAllKitSubscribers, type KitSubscriberSummary } from "./lib/kit-subscribers.ts";
import {
  resolveNewsletterSubscriberBackend,
  type NewsletterSubscriberBackend,
} from "./lib/shared/newsletter-subscriber-source.ts";
refuseDryRunEntrypoint(import.meta.url, "aquisicao-reconcile.ts"); // #17821

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * "AAAA-MM-DD" (dia BRT) → epoch segundos do início desse dia em BRT
 * (00:00 BRT = 03:00 UTC, já que BRT = UTC{@link BRT_MINUS_UTC_HOURS}).
 * Idempotente ao parser do cohort-engagement (#4556: valida ida-e-volta
 * contra rolagem de mês/dia).
 *
 * **Fronteira BRT, não UTC (#8947).** Antes calculava meia-noite UTC — um
 * cadastro às 22:30 BRT de D caía no "dia UTC D+1" (01:30 UTC), desalinhado
 * do painel de ads (dia da conta, GMT-03:00) e do resto do teste de canais
 * pagos, que já usa BRT dos dois lados (ver docstring de
 * `scripts/lib/ads-rolling-window.ts`, "Fuso"). Vale para os DOIS chamadores
 * de `aggregateBaseline` (subcomando `baseline` manual e o wrapper
 * `aquisicao-reconcile-daily.ts`) — os dois alimentam o mesmo `factor` contra
 * o mesmo painel BRT, então um `--from`/`--to` manual em fronteira UTC
 * produziria o mesmo desalinhamento que motivou esta issue.
 */
export function dayToEpochSeconds(day: string, flag: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? "").trim());
  if (!m) throw new Error(`${flag} inválido: "${day}" (esperado AAAA-MM-DD)`);
  const [, y, mo, d] = m;
  const utcMidnight = Date.UTC(Number(y), Number(mo) - 1, Number(d), 0, 0, 0, 0);
  const dt = new Date(utcMidnight);
  if (dt.getUTCFullYear() !== Number(y) || dt.getUTCMonth() !== Number(mo) - 1 || dt.getUTCDate() !== Number(d)) {
    throw new Error(`${flag} inválido: "${day}" (data não existe)`);
  }
  // Meia-noite BRT do dia civil = `utcMidnight` menos o offset (offset é
  // negativo, então isto SOMA 3h em UTC).
  const brtMidnight = utcMidnight - BRT_MINUS_UTC_HOURS * 3600_000;
  return Math.floor(brtMidnight / 1000);
}

export interface BaselineFile {
  generated_at: string;
  window: { from: string; to: string };
  /** Janela efetiva em epoch (to EXCLUSIVO). */
  window_epoch: { from: number; to_exclusive: number };
  total: number;
  /** Coorte real por canal (group key = utm_source/referring_site normalizado). */
  per_channel: Record<string, number>;
  /** Cadastros por dia BRT (YYYY-MM-DD) — ver `dayToEpochSeconds` (#8947). */
  per_day: Record<string, number>;
  method: string;
}

/** Agrega a coorte real de cadastros na janela [from, to) agrupada por canal.
 *
 * @pure
 */
export function aggregateBaseline(subs: EngagementSubscriber[], fromIso: string, toIso: string): BaselineFile {
  const from = dayToEpochSeconds(fromIso, "--from");
  // `--to` é o ÚLTIMO dia da janela (inclusivo no discurso do editor), então o
  // corte exclusivo é o início do dia SEGUINTE.
  const toDate = new Date(dayToEpochSeconds(toIso, "--to") * 1000);
  const toExclusive = Math.floor(toDate.getTime() / 1000) + 86_400;

  const per_channel: Record<string, number> = {};
  const per_day: Record<string, number> = {};
  let total = 0;
  for (const sub of subs) {
    // #5734: Number.isFinite e não só typeof — NaN/Infinity passam pelo typeof
    // "number" e explodiriam no toISOString() abaixo (achado do próprio teste).
    if (typeof sub.created !== "number" || !Number.isFinite(sub.created)) continue;
    if (sub.created < from || sub.created >= toExclusive) continue;
    const key = resolveGroupKey(sub) || "__none__";
    per_channel[key] = (per_channel[key] ?? 0) + 1;
    // #8947 — dia BRT, não UTC (mesma razão de `dayToEpochSeconds` acima).
    const day = brtDateOf(new Date(sub.created * 1000));
    per_day[day] = (per_day[day] ?? 0) + 1;
    total++;
  }
  return {
    generated_at: new Date().toISOString(),
    window: { from: fromIso, to: toIso },
    window_epoch: { from, to_exclusive: toExclusive },
    total,
    per_channel,
    per_day,
    method: "beehiv-api expand[]=stats+utm_params, coorte real por assinante (decisão editor 21/08/2026, #5734)",
  };
}

// ---------------------------------------------------------------------------
// Kit backend (#7561) — cadastro migrou pra Kit em 04/09/2026 (#7388), Beehiiv
// zerada. Espelha `fetchByBackend`/`fetchAndAggregateKit` de
// count-subscriptions-by-utm.ts: fonte primária é o custom field
// `fields.utm_source`, `attribution.utm_source` só como fallback nativo
// (#7359 — `attribution` vem sempre presente mas com UTM nulo pra quem se
// cadastrou via POST /v4/subscribers, que é a maioria real do cadastro).
// ---------------------------------------------------------------------------

/**
 * Projeta um `KitSubscriberSummary` no mesmo shape de `EngagementSubscriber`
 * que `aggregateBaseline` já consome — permite reusar `aggregateBaseline`/
 * `resolveGroupKey` sem nenhuma mudança nesses dois, backend-agnósticos.
 *
 * `created_at` do Kit é ISO string; `EngagementSubscriber.created` é epoch
 * em segundos (mesma unidade que a Beehiiv usa) — convertido aqui.
 * `referring_site` recebe `attribution.referrer` como fallback de
 * agrupamento quando não há `utm_source` (mesmo papel que cumpre pro lado
 * Beehiiv em `resolveGroupKey`).
 *
 * @pure
 */
export function kitSubscriberToEngagementSubscriber(s: KitSubscriberSummary): EngagementSubscriber {
  const createdMs = Date.parse(s.created_at);
  return {
    id: String(s.id),
    status: s.state ?? null,
    created: Number.isFinite(createdMs) ? Math.floor(createdMs / 1000) : null,
    utm_source: s.fields?.utm_source ?? s.attribution?.utm_source ?? null,
    referring_site: s.attribution?.referrer ?? null,
  };
}

/**
 * Drena todos os subscribers do Kit (`status: "all"` — cadastro pendente de
 * double opt-in ainda conta pra coorte de aquisição) e projeta pro shape de
 * `EngagementSubscriber`.
 */
async function fetchAllKitAsEngagementSubscribers(): Promise<EngagementSubscriber[]> {
  const subs = await listAllKitSubscribers(undefined, { status: "all", includeAttribution: true });
  return subs.map(kitSubscriberToEngagementSubscriber);
}

/**
 * Dispatch por `publishing.newsletter.subscriber_backend` (mesmo mecanismo
 * de `fetchByBackend` em `count-subscriptions-by-utm.ts`, #7561) — fetchers
 * injetáveis pra ser testável sem rede.
 */
export function fetchSubscribersByBackend(
  backend: NewsletterSubscriberBackend,
  fetchers: {
    fetchBeehiiv?: () => Promise<EngagementSubscriber[]>;
    fetchKit?: () => Promise<EngagementSubscriber[]>;
  } = {},
): Promise<EngagementSubscriber[]> {
  if (backend === "kit") return (fetchers.fetchKit ?? fetchAllKitAsEngagementSubscribers)();
  const fetchBeehiiv =
    fetchers.fetchBeehiiv ??
    (() => {
      const cfg = loadBeehiivConfig();
      return fetchAllSubscribers(cfg.publicationId, cfg.apiKey);
    });
  return fetchBeehiiv();
}

export interface PanelInput {
  window?: { from?: string; to?: string };
  channels: Record<string, { reported_conversions: number; cohort_key?: string }>;
}

export interface FactorRow {
  channel: string;
  cohort_key: string;
  reported_conversions: number;
  coorte_real: number;
  /** reported / coorte — null quando coorte 0 (sem dado, nunca infinito). */
  fator_superestimacao: number | null;
  status: "ok" | "sem-coorte";
}

export interface FactorResult {
  rows: FactorRow[];
  /** Canais presentes na coorte mas ausentes no painel — para auditoria. */
  canais_coorte_sem_painel: string[];
}

/** Cruza baseline × painel e calcula o fator por canal.
 *
 * @pure
 */
export function computeFactor(baseline: BaselineFile, panel: PanelInput): FactorResult {
  const channels = panel.channels ?? {};
  const rows: FactorRow[] = [];
  for (const [channel, spec] of Object.entries(channels)) {
    const cohortKey = spec.cohort_key ?? channel;
    const real = baseline.per_channel[cohortKey] ?? 0;
    const reported = Number(spec.reported_conversions);
    if (!Number.isFinite(reported)) {
      throw new Error(`panel.channels.${channel}.reported_conversions deve ser número (recebido: ${spec.reported_conversions})`);
    }
    rows.push({
      channel,
      cohort_key: cohortKey,
      reported_conversions: reported,
      coorte_real: real,
      fator_superestimacao: real > 0 ? reported / real : null,
      status: real > 0 ? "ok" : "sem-coorte",
    });
  }
  const panelKeys = new Set(rows.map((r) => r.cohort_key));
  const canais_coorte_sem_painel = Object.keys(baseline.per_channel).filter((k) => !panelKeys.has(k));
  return { rows, canais_coorte_sem_painel };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage(): string {
  return [
    "Uso:",
    "  npx tsx scripts/aquisicao-reconcile.ts baseline --from AAAA-MM-DD --to AAAA-MM-DD [--out <path>]",
    "  npx tsx scripts/aquisicao-reconcile.ts factor --baseline <path> --panel <path> [--out <path>]",
    "",
    "Template do painel: docs/aquisicao-reconcile-panel-template.json",
  ].join("\n");
}

async function main(argv: string[]): Promise<number> {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    return 0;
  }
  const cmd = argv[0];

  if (cmd === "baseline") {
    const args = parseArgs(argv.slice(1)).values;
    const from = String(args.from ?? "");
    const to = String(args.to ?? "");
    if (!from || !to) {
      console.error("baseline exige --from AAAA-MM-DD --to AAAA-MM-DD");
      return 1;
    }
    const backend = resolveNewsletterSubscriberBackend();
    process.stderr.write(
      backend === "kit"
        ? "[aquisicao-reconcile] backend=kit — drenando /v4/subscribers (fields.utm_source primário, #7561)...\n"
        : "[aquisicao-reconcile] backend=beehiiv — drenando subscriptions (expand[]=stats&expand[]=utm_params)...\n",
    );
    const subs = await fetchSubscribersByBackend(backend);
    const baseline = aggregateBaseline(subs, from, to);
    if (backend === "kit") {
      baseline.method = "kit-api /v4/subscribers, fields.utm_source primário + attribution fallback (#7561)";
    }
    const outPath = resolve(
      typeof args.out === "string" && args.out
        ? args.out
        : `data/aquisicao/reconcile-baseline-${from}_${to}.json`,
    );
    writeFileSync(outPath, JSON.stringify(baseline, null, 2) + "\n");
    process.stderr.write(`[aquisicao-reconcile] coorte real ${from}..${to}: ${baseline.total} cadastros\n`);
    for (const [k, v] of Object.entries(baseline.per_channel).sort((a, b) => b[1] - a[1])) {
      process.stderr.write(`  ${k}: ${v}\n`);
    }
    console.log(JSON.stringify({ ok: true, out: outPath, total: baseline.total }, null, 2));
    return 0;
  }

  if (cmd === "factor") {
    const args = parseArgs(argv.slice(1)).values;
    const baselinePath = typeof args.baseline === "string" ? args.baseline : "";
    const panelPath = typeof args.panel === "string" ? args.panel : "";
    if (!baselinePath || !panelPath || !existsSync(baselinePath) || !existsSync(panelPath)) {
      console.error("factor exige --baseline <path> e --panel <path> (arquivos existentes)");
      return 1;
    }
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as BaselineFile;
    const panel = JSON.parse(readFileSync(panelPath, "utf8")) as PanelInput;
    const result = computeFactor(baseline, panel);
    process.stderr.write("\n=== FATOR DE SUPERESTIMAÇÃO POR CANAL (#5734) ===\n");
    for (const r of result.rows) {
      const fator = r.fator_superestimacao == null ? "SEM COORTE" : `${r.fator_superestimacao.toFixed(2)}×`;
      process.stderr.write(`  ${r.channel.padEnd(12)} painel=${r.reported_conversions} real=${r.coorte_real} fator=${fator}\n`);
    }
    if (result.canais_coorte_sem_painel.length > 0) {
      process.stderr.write(`  (coorte sem painel correspondente: ${result.canais_coorte_sem_painel.join(", ")})\n`);
    }
    const outPath = resolve(typeof args.out === "string" && args.out ? args.out : panelPath.replace(/\.json$/, ".fator.json"));
    writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify({ ok: true, out: outPath, rows: result.rows.length }, null, 2));
    return 0;
  }

  console.error(`Subcomando desconhecido: "${cmd}"\n${usage()}`);
  return 1;
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    });
}
