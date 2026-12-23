/**
 * scripts/check-published-event-dates.ts (#16404)
 *
 * Lê as páginas publicadas de `/evento/*`, `/produto/*` e `/quiz/*` e abre uma
 * issue de alarme (uma por oferta) quando há data de evento visível já vencida.
 * A lista de páginas sai de `workers/site/public` (o task runner sincroniza o
 * código antes); o conteúdo vem de `https://diar.ia.br` (GET público).
 *
 * Passo `event-dates` da task `Diaria-Home-Meta-Check` (diária).
 * Exceções (com motivo) em `scripts/lib/published-event-dates.ts`.
 *
 * Uso:
 *   npx tsx scripts/check-published-event-dates.ts            # checa + issues
 *   npx tsx scripts/check-published-event-dates.ts --dry-run  # só lê e imprime
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, hasFlag, isMainModule, type CliSpec } from "./lib/cli-args.ts";
import {
  alarmIssueStateKey,
  applyAlarmReconciliation,
  loadAlarmIssuesState,
  saveAlarmIssuesState,
  saveState,
  type AlarmFinding,
} from "./lib/alarm-issues.ts";
import {
  EVENT_DATE_EXCEPTIONS,
  EVENT_PAGE_DIRS,
  findExpiredEventDates,
  pageGroup,
  todayBrt,
  type DateMention,
} from "./lib/published-event-dates.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = resolve(ROOT, "workers", "site", "public");
const STATE_PATH = resolve(ROOT, "data", "published-event-dates", "alarm-issues.json");
const ACCUSED_PATH = resolve(ROOT, "data", "published-event-dates", "accused.json");
const SITE = "https://diar.ia.br";
const CHECK = "event-date-past";
const LOG_PREFIX = "[event-dates]";
const CLOSE_AFTER_RUNS = 2;

export const CLI_SPEC: CliSpec = {
  script: "scripts/check-published-event-dates.ts",
  booleans: ["dry-run"],
};

export function listEventPages(publicDir: string = PUBLIC_DIR): string[] {
  const walk = (rel: string): string[] => {
    const dir = join(publicDir, rel);
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(`${rel}/${e.name}`) : e.name === "index.html" ? [`/${rel}`] : [],
    );
  };
  return EVENT_PAGE_DIRS.flatMap(walk).sort();
}

export type FetchPage = (path: string) => Promise<{ status: number; body: string }>;

const fetchPublished: FetchPage = async (path) => {
  // Redirect não é seguido: a página de destino está na lista e é checada lá.
  const res = await fetch(`${SITE}${path}`, {
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
    headers: { "User-Agent": "Mozilla/5.0 (compatible; diaria-event-date-check)" },
  });
  return { status: res.status, body: res.status === 200 ? await res.text() : "" };
};

export interface EventDateScan {
  /** Oferta (`/evento/x`) → linhas `página: datas`. */
  expired: Map<string, { path: string; dates: DateMention[] }[]>;
  /** Ofertas com alguma página não lida: ausência de achado não resolve a issue. */
  unmeasured: Set<string>;
  errors: string[];
}

/** Página → datas acusadas na última rodada que a leu. */
export type AccusedDates = Record<string, string[]>;

function loadAccused(): AccusedDates {
  // Arquivo corrompido lança: seguir sem ele poderia fechar a issue.
  return existsSync(ACCUSED_PATH) ? (JSON.parse(readFileSync(ACCUSED_PATH, "utf8")) as AccusedDates) : {};
}

/** Página não lida mantém o registro anterior; página lida e limpa sai. */
export function nextAccused(previous: AccusedDates, scan: EventDateScan): AccusedDates {
  const kept = Object.entries(previous).filter(([path]) => scan.unmeasured.has(pageGroup(path)));
  const current = [...scan.expired.values()].flat().map((p) => [p.path, p.dates.map((d) => d.date)] as const);
  return Object.fromEntries([...kept, ...current]);
}

/** Falha de gravação vira erro da rodada, sem impedir a reconciliação das issues. */
export function saveAccused(previous: AccusedDates, scan: EventDateScan, path: string = ACCUSED_PATH): void {
  try {
    saveState(nextAccused(previous, scan), path);
  } catch (e) {
    console.error(`${LOG_PREFIX} datas acusadas não gravadas: ${(e as Error).message}`);
    scan.errors.push(`accused.json: ${(e as Error).message}`);
  }
}

export async function scanEventPages(
  paths: readonly string[],
  today: string,
  fetchPage: FetchPage,
  accused: AccusedDates = {},
): Promise<EventDateScan> {
  const scan: EventDateScan = { expired: new Map(), unmeasured: new Set(), errors: [] };
  const read = async (path: string): Promise<string | undefined> => {
    try {
      const { status, body } = await fetchPage(path);
      if (status >= 300 && status < 400) return undefined;
      // 200 vazio ou cortado não é "sem data": fecharia a issue.
      const complete = path.endsWith(".js") ? body.trim() !== "" : /<\/html\s*>/i.test(body);
      if (status === 200 && complete) return body;
      scan.errors.push(`${path}: HTTP ${status}${status === 200 ? " com corpo vazio ou incompleto" : ""}`);
    } catch (e) {
      scan.errors.push(`${path}: ${(e as Error).message}`);
    }
    scan.unmeasured.add(pageGroup(path));
    return undefined;
  };

  const sources = new Map<string, string>();
  const unreadOffers = new Set<string>();
  for (const e of EVENT_DATE_EXCEPTIONS) {
    if (!e.escondido) continue;
    const body = await read(e.escondido.requer.path);
    if (body !== undefined) sources.set(e.escondido.requer.path, body);
    // Sem o arquivo que confirma a exceção, checar a oferta acusaria data já escondida.
    else if (scan.unmeasured.has(pageGroup(e.escondido.requer.path))) unreadOffers.add(e.page);
  }

  for (const path of paths) {
    if (unreadOffers.has(pageGroup(path))) continue;
    const html = sources.get(path) ?? (await read(path));
    if (html === undefined) continue;
    const dates = findExpiredEventDates({ path, html, today, sources, accused: accused[path] });
    if (dates.length === 0) continue;
    const group = pageGroup(path);
    scan.expired.set(group, [...(scan.expired.get(group) ?? []), { path, dates }]);
  }
  return scan;
}

export function toAlarmFindings(scan: EventDateScan): AlarmFinding[] {
  return [...scan.expired].map(([group, pages]) => ({
    check: CHECK,
    fingerprint: group,
    family: "estado",
    priority: "P2",
    labels: ["bug"],
    title: `[diar.ia.br] data de evento vencida em ${group}`,
    contentSignature: pages.map((p) => `${p.path}=${p.dates.map((d) => d.date).join(",")}`).join(";"),
    body: [
      "Achado automático de `scripts/check-published-event-dates.ts` (task `Diaria-Home-Meta-Check`).",
      "",
      "Páginas publicadas com data já vencida visível ao leitor:",
      "",
      ...pages.flatMap((p) => [
        `- ${SITE}${p.path}`,
        ...p.dates.map((d) => `  - ${d.date}: \`${d.context.slice(0, 120).replace(/`/g, "'")}\``),
      ]),
      "",
      "Corrigir a página (ou tirá-la do ar). Ao reutilizar o mesmo dia e mês em outro",
      "ano, escreva o ano na página: sem ele, a data continua lida como a já acusada.",
      "Data histórica legítima: declarar em",
      "`EVENT_DATE_EXCEPTIONS` (`scripts/lib/published-event-dates.ts`), com motivo.",
      "A issue fecha sozinha quando o achado some.",
    ].join("\n"),
  }));
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) return cliExit;
  const dryRun = hasFlag(argv, "dry-run");
  const today = todayBrt(new Date());
  const paths = listEventPages();
  const accused = loadAccused();
  const scan = await scanEventPages(paths, today, fetchPublished, accused);

  console.log(`${LOG_PREFIX} ${paths.length} página(s), hoje ${today} (BRT).`);
  for (const pages of scan.expired.values()) {
    for (const p of pages) console.log(`${LOG_PREFIX} vencida em ${p.path}: ${p.dates.map((d) => d.date).join(", ")}`);
  }
  if (scan.expired.size === 0) console.log(`${LOG_PREFIX} nenhuma data vencida.`);
  for (const error of scan.errors) console.error(`${LOG_PREFIX} não lida: ${error}`);

  if (!dryRun) {
    saveAccused(accused, scan);
    const unmeasuredKeys = new Set([...scan.unmeasured].map((g) => alarmIssueStateKey(CHECK, g)));
    // Oferta com página não lida e sem achado: a issue aberta fica como está.
    const { nextState, findingOutcomes } = applyAlarmReconciliation(toAlarmFindings(scan), loadAlarmIssuesState(STATE_PATH), {
      cwd: ROOT,
      closeAfterRuns: CLOSE_AFTER_RUNS,
      isAbsenceUnmeasured: (key) => unmeasuredKeys.has(key),
    });
    saveAlarmIssuesState(nextState, STATE_PATH);
    for (const o of findingOutcomes) {
      if (o.action === "failed") {
        console.error(`${LOG_PREFIX} issue não criada para ${o.fingerprint}: ${o.error}`);
        scan.errors.push(o.fingerprint);
      } else {
        console.log(`${LOG_PREFIX} ${o.fingerprint}: issue #${o.issueNumber} (${o.action})`);
      }
    }
  }
  return scan.errors.length > 0 ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(`${LOG_PREFIX} erro:`, e);
      process.exitCode = 1;
    },
  );
}
