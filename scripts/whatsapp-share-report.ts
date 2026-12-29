/**
 * whatsapp-share-report.ts (#16231) — por edição, cruza cliques no botão
 * "Compartilhar no WhatsApp", prévias montadas, visitas de pessoas e
 * cadastros. Só leitura.
 *
 * Fontes: `data/link-ctr-table.csv` (cliques), KV `CURSOS_SUBSCRIBERS`
 * prefixo `counter:wa-share:` (visitas, gravadas pelo Worker `site`) e
 * `data/diaria-subscribers/diaria-subscribers.db` (cadastros no Kit).
 *
 * Uso:
 *   npx tsx scripts/whatsapp-share-report.ts [--desde AAMMDD] [--csv PATH] [--db PATH] [--json]
 *
 *   --desde  1ª edição considerada medida (default: dia do 1º contador no KV).
 *
 * A contagem de visitas é um piso: o Worker faz get+put no KV sem atomicidade,
 * então visitas simultâneas podem se perder. Cada contador expira
 * `SHARE_VISIT_TTL_SECONDS` depois da última gravação: `--desde` anterior a
 * isso mostra visitas a menos.
 *
 * Env: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_WORKERS_TOKEN, CURSOS_KV_NAMESPACE_ID.
 * Exit: 0 ok; 1 sem leitura do KV; 2 tabela parcial (CSV ou store ausente, "?").
 *
 * @uso-manual: leitura dos compartilhamentos por WhatsApp (#16231)
 */
import { descontarCsv } from "./lib/desconto-cliques-automaticos.ts";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import Papa from "papaparse";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { createKvRestOps, kvRestBulkGet, KV_BULK_GET_MAX_KEYS, type KvRestConfig } from "./lib/cloudflare-kv-rest.ts";
import { DEFAULT_DB_PATH, openDiariaSubscribersDbSafe } from "./lib/diaria-subscribers-db.ts";
import { isInternalOrTestEmail } from "./lib/cac.ts";
import { WHATSAPP_SHARE_UTM } from "./lib/shared/utm-registry.ts";
import { parseShareVisitKey, SHARE_VISIT_KEY_PREFIX, type ShareVisitClass } from "./lib/shared/whatsapp-share-visits.ts";
refuseDryRunEntrypoint(import.meta.url, "whatsapp-share-report.ts"); // #17821

/** Amostra mínima antes de ler o resultado, e o corte de visitas por clique
 * (premissa inicial da issue, não número medido). */
export const EDICOES_PARA_LER = 20;
export const CORTE_VISITAS_POR_CLIQUE = 0.5;

/** Cliques únicos verificados por edição. `null` = clique ainda não coletado. */
export function clicksByEdition(csv: string): Map<string, number | null> {
  const { data } = Papa.parse<Record<string, string>>(csv, { header: true, skipEmptyLines: true });
  const out = new Map<string, number | null>();
  for (const row of data) {
    if (!row.base_url?.startsWith("https://wa.me") || row.post_title?.startsWith("[teste]")) continue;
    const params = new URL(row.base_url).searchParams;
    const edition = params.get("utm_campaign") ?? "";
    if (params.get("utm_medium") !== WHATSAPP_SHARE_UTM.medium || !/^\d{6}$/.test(edition)) continue;
    const n = row.enrichment_state === "never_enriched" ? null : Number.parseInt(row.unique_verified_clicks, 10);
    const prev = out.get(edition);
    if (n === null || !Number.isFinite(n) || prev === null) out.set(edition, null);
    else out.set(edition, (prev ?? 0) + n);
  }
  return out;
}

/** Cliques por edição, com o desconto (#17332) na janela do relatório. */
export function cliquesDoArquivo(csvPath: string, desde?: string): Map<string, number | null> {
  return clicksByEdition(descontarCsv(readFileSync(csvPath, "utf8"), { dataDir: dirname(csvPath), desde }));
}

export interface VisitCounter {
  key: string;
  value: string | null;
}

export interface Visits {
  byEdition: Map<string, Record<ShareVisitClass, number>>;
  /** 1º dia BRT com contador (`AAAA-MM-DD`), ou `null` sem medição. */
  firstDay: string | null;
}

export function visitsByEdition(counters: VisitCounter[]): Visits {
  const byEdition: Visits["byEdition"] = new Map();
  let firstDay: string | null = null;
  for (const { key, value } of counters) {
    const parsed = parseShareVisitKey(key);
    if (!parsed) continue;
    const row = byEdition.get(parsed.edition) ?? { pessoa: 0, previa: 0, outro: 0 };
    row[parsed.visitClass] += Number.parseInt(value ?? "", 10) || 0;
    byEdition.set(parsed.edition, row);
    if (!firstDay || parsed.day < firstDay) firstDay = parsed.day;
  }
  return { byEdition, firstDay };
}

export interface SignupRow {
  subscriberId: number;
  edition: string | null;
  email: string | null;
}

/** Cadastros por edição, sem contas internas/teste. Chave `""` = sem edição. */
export function signupsByEdition(
  rows: SignupRow[],
  isInternal: (email: string) => boolean = isInternalOrTestEmail,
): Map<string, number> {
  const internal = new Set(rows.filter((r) => r.email && isInternal(r.email)).map((r) => r.subscriberId));
  const seen = new Set<number>();
  const out = new Map<string, number>();
  for (const r of rows) {
    if (internal.has(r.subscriberId) || seen.has(r.subscriberId)) continue;
    seen.add(r.subscriberId);
    const edition = /^\d{6}$/.test(r.edition ?? "") ? (r.edition as string) : "";
    out.set(edition, (out.get(edition) ?? 0) + 1);
  }
  return out;
}

export interface ReportRow {
  edition: string;
  /** `null` = desconhecido (fonte ausente ou dado não coletado), nunca zero. */
  clicks: number | null;
  previa: number;
  pessoa: number;
  outro: number;
  signups: number | null;
  /** Publicada a partir do início da medição (entra nos totais). */
  measured: boolean;
}

export interface Report {
  rows: ReportRow[];
  totals: { editions: number; clicks: number; previa: number; pessoa: number; signups: number | null; ratio: number | null };
}

/**
 * Totais só das edições medidas com cliques conhecidos: edição anterior ao
 * contador teria visitas parciais e puxaria a razão para baixo.
 */
export function buildReport(
  clicks: Map<string, number | null> | null,
  visits: Visits,
  signups: Map<string, number> | null,
  desde?: string,
): Report {
  const start = desde ?? (visits.firstDay ? visits.firstDay.slice(2).replaceAll("-", "") : null);
  const editions = new Set<string>([...(clicks?.keys() ?? []), ...visits.byEdition.keys(), ...(signups?.keys() ?? [])]);
  editions.delete("");
  const rows = [...editions].sort().map((edition): ReportRow => {
    const v = visits.byEdition.get(edition) ?? { pessoa: 0, previa: 0, outro: 0 };
    return {
      edition,
      clicks: clicks ? (clicks.get(edition) ?? null) : null,
      ...v,
      signups: signups ? (signups.get(edition) ?? 0) : null,
      measured: start !== null && edition >= start,
    };
  });
  const counted = rows.filter((r) => r.measured && r.clicks !== null);
  const sum = (f: (r: ReportRow) => number) => counted.reduce((acc, r) => acc + f(r), 0);
  const totalClicks = sum((r) => r.clicks ?? 0);
  const pessoa = sum((r) => r.pessoa);
  return {
    rows: rows.filter((r) => r.measured || visits.byEdition.has(r.edition)),
    totals: {
      editions: counted.length,
      clicks: totalClicks,
      previa: sum((r) => r.previa),
      pessoa,
      signups: signups ? sum((r) => r.signups ?? 0) : null,
      ratio: totalClicks > 0 ? pessoa / totalClicks : null,
    },
  };
}

export function formatReport({ rows, totals }: Report): string {
  if (rows.length === 0) return "Sem medição ainda: nenhum contador de visita no KV (o Worker `site` já foi publicado?).";
  const q = (n: number | null) => (n === null ? "?" : String(n));
  const line = (cells: string[]) => cells.map((c, i) => c.padStart(i === 0 ? 8 : 9)).join(" ");
  const out = [line(["edição", "cliques", "prévias", "pessoas", "outro", "cadastros"])];
  for (const r of rows) {
    out.push(
      line([r.edition, q(r.clicks), String(r.previa), String(r.pessoa), String(r.outro), q(r.signups)]) +
        (r.measured ? "" : "  (parcial, fora dos totais)"),
    );
  }
  out.push(
    "",
    `Medidas: ${totals.editions} edições, ${totals.clicks} cliques, ${totals.previa} prévias, ` +
      `${totals.pessoa} visitas de pessoas, ${q(totals.signups)} cadastros.`,
    `Visitas de pessoas por clique: ${totals.ratio === null ? "?" : totals.ratio.toFixed(2)}`,
  );
  if (totals.editions < EDICOES_PARA_LER) {
    out.push(`Ler o resultado a partir de ${EDICOES_PARA_LER} edições medidas.`);
  } else if (totals.ratio !== null && totals.ratio < CORTE_VISITAS_POR_CLIQUE) {
    out.push("Abaixo de 1 visita a cada 2 cliques: a perda está antes da página (revisar o texto enviado).");
  } else if (totals.ratio !== null && totals.signups === 0) {
    out.push("1 visita ou mais a cada 2 cliques, sem cadastro: a perda está na página.");
  }
  return out.join("\n");
}

export async function fetchVisitCounters(cfg: KvRestConfig): Promise<VisitCounter[]> {
  const keys = await createKvRestOps(cfg).list(SHARE_VISIT_KEY_PREFIX);
  const out: VisitCounter[] = [];
  for (let i = 0; i < keys.length; i += KV_BULK_GET_MAX_KEYS) {
    const values = await kvRestBulkGet(cfg, keys.slice(i, i + KV_BULK_GET_MAX_KEYS));
    for (const [key, value] of values) out.push({ key, value });
  }
  return out;
}

/** `null` = store ausente ou ilegível. */
function readSignups(dbPath: string): { rows: SignupRow[]; updatedAt: string | null } | null {
  if (!existsSync(dbPath)) return null;
  const db = openDiariaSubscribersDbSafe(dbPath);
  if (!db) return null;
  try {
    const rows = db
      .prepare(
        `SELECT s.subscriber_id AS subscriberId, s.utm_campaign AS edition, a.email AS email
           FROM subscription s
           LEFT JOIN identity_alias a ON a.subscriber_id = s.subscriber_id AND a.email IS NOT NULL
          WHERE s.platform = 'kit'
            AND lower(coalesce(s.utm_source, s.source)) = ?
            AND lower(s.utm_medium) = ?`,
      )
      .all(WHATSAPP_SHARE_UTM.source, WHATSAPP_SHARE_UTM.medium) as unknown as SignupRow[];
    const last = db.prepare("SELECT max(updated_at) AS u FROM subscription WHERE platform = 'kit'").get() as
      | { u: string | null }
      | undefined;
    return { rows, updatedAt: last?.u ?? null };
  } finally {
    db.close();
  }
}

/** Mensagem de erro de uso, ou `null`. Flag sem valor nunca cai no padrão. */
export function argError(argv: string[]): string | null {
  const { values, flags } = parseArgs(argv);
  for (const key of ["csv", "db"]) {
    if (flags.has(key) || values[key] === "") return `--${key} espera um caminho.`;
  }
  const desde = values["desde"];
  if (flags.has("desde") || (desde !== undefined && !/^\d{6}$/.test(desde))) return "--desde espera AAMMDD.";
  return null;
}

async function main(): Promise<number> {
  loadProjectEnv();
  const { values, flags } = parseArgs(process.argv.slice(2));
  const usage = argError(process.argv.slice(2));
  if (usage) {
    console.error(`[whatsapp-share-report] ${usage}`);
    return 1;
  }
  const desde = values["desde"];
  const cfg = {
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID ?? "",
    token: process.env.CLOUDFLARE_WORKERS_TOKEN ?? "",
    namespaceId: process.env.CURSOS_KV_NAMESPACE_ID ?? "",
  };
  if (!cfg.accountId || !cfg.token || !cfg.namespaceId) {
    console.error("[whatsapp-share-report] defina CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_WORKERS_TOKEN e CURSOS_KV_NAMESPACE_ID.");
    return 1;
  }
  let counters: VisitCounter[];
  try {
    counters = await fetchVisitCounters(cfg);
  } catch (err) {
    console.error(`[whatsapp-share-report] falha ao ler o KV: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const root = resolve(import.meta.dirname, "..");
  const csvPath = values["csv"] ?? resolve(root, "data/link-ctr-table.csv");
  const visits = visitsByEdition(counters);
  const inicio = desde ? `20${desde.slice(0, 2)}-${desde.slice(2, 4)}-${desde.slice(4)}` : (visits.firstDay ?? undefined);
  const clicks = existsSync(csvPath) ? cliquesDoArquivo(csvPath, inicio) : null;
  if (!clicks) console.error(`[whatsapp-share-report] ${csvPath} ausente: cliques como "?".`);
  const store = readSignups(values["db"] ?? DEFAULT_DB_PATH);
  if (!store) console.error('[whatsapp-share-report] store de assinantes ausente ou ilegível: cadastros como "?".');

  const signups = store ? signupsByEdition(store.rows) : null;
  const report = buildReport(clicks, visits, signups, desde);
  if (flags.has("json")) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(formatReport(report));
    if (store) console.log(`Cadastros: store do Kit atualizado em ${store.updatedAt ?? "?"}.`);
    const semEdicao = signups?.get("");
    if (semEdicao) console.log(`Cadastros pelo botão sem edição na UTM: ${semEdicao}.`);
  }
  return clicks && store ? 0 : 2;
}

if (isMainModule(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((e) => {
      console.error("[whatsapp-share-report] erro:", e);
      // #9911: exitCode, não process.exit (Windows).
      process.exitCode = 1;
    });
}
