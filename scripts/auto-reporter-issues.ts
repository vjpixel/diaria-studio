/**
 * auto-reporter-issues.ts (#16737)
 *
 * Toda a conversa do `auto-reporter` com o GitHub (busca, comentário, criação)
 * passa por aqui. O agent só decide por ÍNDICE; o texto dos sinais (run-log,
 * `error.md`) nunca entra numa linha de comando: sai mascarado
 * (`maskingGhRun`, #16358), sem segredo reconhecível, e vai ao `gh` como array
 * de argumentos. O repositório é público.
 *
 * Uso (quem roda é o orchestrator, o agent não tem Bash):
 *
 *   npx tsx scripts/auto-reporter-issues.ts plan  --edition-dir {dir}/
 *   # agent lê _internal/auto-reporter-plan.json e grava
 *   # _internal/auto-reporter-decisions.json
 *   npx tsx scripts/auto-reporter-issues.ts apply --edition-dir {dir}/
 *
 * Multi-edição (#90): `--edition-dirs a,b,c` no lugar de `--edition-dir`;
 * plan e decisions ficam no `_internal/` do primeiro diretório.
 * Opcionais: `--repo owner/name`, `--stage N` (run-log do `plan`; default 6).
 *
 * Decisões:
 *   { "plan_id": "...", "decisions": [
 *       { "index": 0, "action": "create", "track": "bloqueada", "motivo": "conta-de-terceiro" },
 *       { "index": 1, "action": "comment", "issue": 39 },
 *       { "index": 2, "action": "ignore", "reason": "..." } ] }
 * `track`/`motivo` são opcionais (só esse par ou `develop` sem motivo); `issue`
 * tem de ser um dos `matches` do índice.
 *
 * Antes de todo envio o script procura o marcador do sinal no GitHub: relatório
 * perdido ou timeout não duplicam issue nem comentário.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { routeIssueForCreate } from "./route-issue.ts";
import { defaultAlarmGhRun, maskingGhRun, type GhRunFn } from "./lib/alarm-issues.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { consolidateSignals, dedupKey, mergeSignals, type DraftFile, type Signal } from "./lib/auto-reporter-dedup.ts";
import {
  ERROR_LOG_KIND,
  errorLogKey,
  handledEntries,
  readErrorLog,
  signalKey,
  type ReportedEntry,
  type ReportFile,
} from "./lib/auto-reporter-keys.ts";
import { applyCliAction, isMainModule, parseArgs, type CliSpec } from "./lib/cli-args.ts";
import { logEvent } from "./lib/run-log.ts";
import { loadSecretsOrThrow, sanitizePublic as sanitize, type EnvSecrets } from "./lib/public-sanitize.ts";
import { maskPersonalForPublic } from "./lib/shared/email-mask.ts";

const DEFAULT_REPO = "vjpixel/diaria-studio";
const PLAN_FILE = "auto-reporter-plan.json";
const DECISIONS_FILE = "auto-reporter-decisions.json";
const REPORT_FILE = "issues-reported.json";
const FALLBACK_FILE = "issues-draft-report.md";
const CUT_MARK = "\n[truncado]";

type AnySignal = Omit<Signal, "kind"> & { kind: string };

export interface IssueMatch {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  closedAt: string | null;
  /** O número foi citado como `#N` no texto do sinal; a citação pode ser só contexto. */
  cited?: boolean;
}

export interface PlanItem {
  index: number;
  signal: AnySignal;
  /** Edição → chaves dos sinais brutos que este item cobre (uma por entrada do draft). */
  origins: Record<string, string[]>;
  matches: IssueMatch[];
  search_failed?: boolean;
}

export interface Plan {
  plan_id: string;
  repo: string;
  multi_edition: boolean;
  editions: string[];
  signals_total: number;
  items: PlanItem[];
}

interface Decision {
  index: number;
  action: "create" | "comment" | "ignore";
  issue?: number;
  reason?: string;
  track?: string;
  motivo?: string;
}

interface ReportEntry extends ReportedEntry {
  index: number;
  signal_kind: string;
  signal_keys: string[];
  action?: "created" | "commented" | "failed";
  labels_dropped?: string[];
  error?: string;
}

interface Report extends ReportFile {
  reported_at: string;
  edition: string;
  plan_id: string;
  signals_total: number;
  reported: ReportedEntry[];
  skipped: ReportedEntry[];
  failed: ReportedEntry[];
  /** Fora de `reported`/`skipped`: `error.md` não é sinal do draft. */
  error_md: ReportedEntry[];
}

export interface Deps {
  run?: GhRunFn;
  cwd?: string;
  envSecrets?: EnvSecrets;
  warn?: (message: string, edition?: string) => void;
  /** `apply`: repo esperado; o `repo` do plano em disco tem de bater. */
  repo?: string;
}

/** Cobre o que o `apply` usa do plano: recusa arquivo alterado depois do `plan`. */
export function planHash(repo: string, items: PlanItem[]): string {
  const content = {
    repo,
    items: items.map(({ signal, matches, origins, search_failed }) => ({ signal, matches, origins, search_failed })),
  };
  return createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 16);
}

const internal = (dir: string, file: string) => join(dir, "_internal", file);

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function writeJson(path: string, data: unknown): void {
  writeFileAtomic(path, JSON.stringify(data, null, 2) + "\n");
}

const cut = (text: string, max: number): string => (text.length > max ? text.slice(0, max) + CUT_MARK : text);

const keysOf = (item: PlanItem): string[] => Object.values(item.origins).flat();

const editionsOf = (item: PlanItem): string[] => Object.keys(item.origins).sort();

// ─── plan ───────────────────────────────────────────────────────────────────

/** Palavras-chave livres. Sem aspas, `:` (qualificador de busca) nem `-` inicial. */
function keywords(text: string, max: number): string[] {
  return text
    .split(/[^\p{L}\p{N}_.-]+/u)
    .map((w) => w.replace(/^[-.]+|[-.]+$/g, ""))
    .filter((w) => w.length >= 4)
    .slice(0, max);
}

const phrase = (v: unknown): string =>
  typeof v === "string" ? v.replace(/["\n\r:]+/g, " ").replace(/^[-\s]+/, "").trim().slice(0, 200) : "";

interface Query {
  terms: string[];
  label?: string;
}

/** Query por `kind` (mesmo critério de dedup de antes do #16737). */
export function buildQueries(signal: AnySignal): Query[] {
  const d = signal.details ?? {};
  const byTitle = (): Query[] => {
    const terms = keywords(signal.title ?? "", 5);
    return terms.length ? [{ terms }] : [];
  };
  const one = (value: unknown, extra: string[] = [], label?: string): Query[] => {
    const p = phrase(value);
    return p ? [{ terms: [p, ...extra], label }] : byTitle();
  };
  switch (signal.kind) {
    case "source_streak":
      return one(d.source, [], "post-mortem");
    case "source_feed_broken":
      return one(d.source, ["RSS"]);
    case "unfixed_issue":
      return signal.related_issue ? [] : one(d.reason);
    case "chrome_disconnects":
      return [{ terms: ["chrome_disconnected"] }];
    case "runtime_fix":
    case "runtime_fix_lite":
      return one(d.component);
    case ERROR_LOG_KIND:
      return String(d.content ?? "")
        .split("\n")
        .map((line) => keywords(line, 4))
        .filter((terms) => terms.length >= 2)
        .slice(0, 3)
        .map((terms) => ({ terms }));
    default:
      return byTitle();
  }
}

interface GhIssueJson {
  number: number;
  title: string;
  state: string;
  closedAt?: string | null;
  url?: string;
}

function toMatch(i: GhIssueJson, envSecrets: EnvSecrets): IssueMatch {
  const state = String(i.state).toUpperCase() === "CLOSED" ? "CLOSED" : "OPEN";
  // Issue aberta vem com `closedAt` zero-value na busca: nunca citar.
  return { number: i.number, title: sanitize(i.title, envSecrets), state, closedAt: state === "CLOSED" ? (i.closedAt ?? null) : null };
}

/** Teto de consultas diretas por sinal: o texto vem do run-log. */
export const MAX_CITED_REFS = 10;

/**
 * #18033 — números `#N` citados no texto do sinal. Só números saem daqui (o
 * texto é dado, nunca instrução). `owner/outro#N` fica de fora: o mesmo número
 * no repo alvo é outra issue.
 */
export function citedRefs(signal: AnySignal, repo: string): number[] {
  const found = new Set<number>();
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      // `&#39;` é entidade HTML e `pagina#2` é âncora: não são citação.
      for (const m of value.matchAll(/(?<![\w&])((?:[\w.-]+\/[\w.-]+)?)#([1-9]\d{0,5})(?!\w)/g)) {
        if (!m[1] || m[1].toLowerCase() === repo.toLowerCase()) found.add(Number(m[2]));
      }
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(visit);
    }
  };
  visit([signal.title, signal.details, signal.suggested_action]);
  return [...found];
}

/** `gh issue view` também responde por PR: só a URL separa os dois. */
const isIssueOf = (url: string | undefined, repo: string, number: number): boolean =>
  url?.toLowerCase() === `https://github.com/${repo}/issues/${number}`.toLowerCase();

/** Abertas E fechadas (#4177): sem `--state`. Falha do `gh` = zero matches + aviso. */
function findMatches(
  signal: AnySignal,
  repo: string,
  run: GhRunFn,
  cwd: string,
  envSecrets: EnvSecrets,
  warn: (m: string) => void,
  /** Extraídas antes do corte de `details.content`. */
  cited_refs: number[],
): { matches: IssueMatch[]; failed: boolean } {
  const found = new Map<number, IssueMatch>();
  let failed = false;
  const collect = (args: string[], single: boolean, cited?: number): void => {
    const res = run(args, cwd);
    try {
      if (res.status !== 0) throw new Error(res.stderr.trim() || `status ${res.status}`);
      const parsed = JSON.parse(res.stdout) as GhIssueJson | GhIssueJson[];
      for (const issue of single ? [parsed as GhIssueJson] : (parsed as GhIssueJson[])) {
        if (cited !== undefined && !isIssueOf(issue.url, repo, cited)) continue;
        // A busca pode devolver de novo um citado: a marca não se perde.
        const isCited = cited !== undefined || found.get(issue.number)?.cited;
        found.set(issue.number, { ...toMatch(issue, envSecrets), ...(isCited ? { cited: true } : {}) });
      }
    } catch (err) {
      // `related_issue` que não existe é resposta, não falha: adiar o create
      // por ela nunca teria saída.
      if (single && /Could not resolve to an issue or pull request with the number of/.test(res.stderr)) return;
      failed = true;
      warn(`busca de duplicata falhou (o create deste sinal fica adiado): ${maskPersonalForPublic((err as Error).message)}`);
    }
  };
  const related = signal.related_issue?.match(/^#?(\d+)$/)?.[1];
  if (related) collect(["issue", "view", related, "--repo", repo, "--json", "number,title,state,closedAt"], true);
  const refs = cited_refs.filter((n) => String(n) !== related);
  if (refs.length > MAX_CITED_REFS) {
    warn(`sinal cita ${refs.length} números; só os ${MAX_CITED_REFS} primeiros foram consultados`);
  }
  for (const n of refs.slice(0, MAX_CITED_REFS)) {
    collect(["issue", "view", String(n), "--repo", repo, "--json", "number,title,state,closedAt,url"], true, n);
  }
  for (const q of buildQueries(signal)) {
    const label = q.label ? ["--label", q.label] : [];
    collect(
      ["search", "issues", "--repo", repo, "--json", "number,title,state,closedAt", "--limit", "5", ...label, "--", ...q.terms],
      false,
    );
  }
  return { matches: [...found.values()], failed };
}

export function buildPlan(editionDirs: string[], repo: string, deps: Deps = {}): Plan {
  const run = maskingGhRun(deps.run ?? defaultAlarmGhRun);
  const cwd = deps.cwd ?? process.cwd();
  const envSecrets = deps.envSecrets ?? loadSecretsOrThrow();
  const warn = deps.warn ?? ((m: string) => console.error(`[auto-reporter-issues] ${m}`));
  const multi = editionDirs.length > 1;

  const drafts = editionDirs.map((dir) => {
    const draft = readJson<DraftFile>(internal(dir, "issues-draft.json"));
    if (!draft.edition || !Array.isArray(draft.signals)) {
      throw new Error(`draft malformado em ${internal(dir, "issues-draft.json")}: falta 'edition' ou 'signals[]'`);
    }
    return { dir, draft };
  });
  // Chaves do sinal bruto, calculadas antes de qualquer consolidação.
  const raw = drafts.flatMap(({ draft }) =>
    draft.signals.map((s) => ({ edition: draft.edition, dedup: dedupKey(s), key: signalKey(draft.edition, s) })),
  );
  // Sem chave de dedup, o consolidador só repassa o sinal, na ordem do draft.
  const alone = raw.filter((r) => r.dedup === null);
  const covered: { signal: AnySignal; origins: Record<string, string[]> }[] = multi
    ? consolidateSignals(drafts.map((d) => d.draft)).map((signal) => {
        const dedup = dedupKey(signal);
        const origins: Record<string, string[]> = {};
        for (const r of dedup === null ? [alone.shift()!] : raw.filter((x) => x.dedup === dedup)) {
          (origins[r.edition] ??= []).push(r.key);
        }
        return { signal, origins };
      })
    : drafts[0].draft.signals.map((s, i) => ({
        signal: { ...s, _edition: drafts[0].draft.edition },
        origins: { [raw[i].edition]: [raw[i].key] },
      }));

  for (const { dir, draft } of drafts) {
    const content = readErrorLog(dir);
    if (!content) continue;
    covered.push({
      origins: { [draft.edition]: [errorLogKey(draft.edition, content)] },
      signal: {
        kind: ERROR_LOG_KIND,
        severity: "medium",
        title: `Erro manual registrado em error.md — edição ${draft.edition}`,
        details: { content },
        suggested_action: "Revisar se é bug recorrente e criar issue se aplicável",
        _edition: draft.edition,
      },
    });
  }

  const items: PlanItem[] = covered.map(({ signal, origins }, index) => {
    const safe = sanitize(signal, envSecrets);
    // Antes do corte: um `#N` depois de 8000 caracteres também é consultado.
    const refs = citedRefs(safe, repo);
    if (typeof safe.details?.content === "string") safe.details.content = cut(safe.details.content, 8000);
    const edition = Object.keys(origins).sort().pop();
    const { matches, failed } = findMatches(safe, repo, run, cwd, envSecrets, (m) => warn(m, edition), refs);
    return { index, signal: safe, origins, matches, ...(failed ? { search_failed: true } : {}) };
  });

  const plan: Plan = {
    plan_id: planHash(repo, items),
    repo,
    multi_edition: multi,
    editions: drafts.map((d) => d.draft.edition),
    signals_total: items.length,
    items,
  };
  mkdirSync(join(editionDirs[0], "_internal"), { recursive: true });
  writeJson(internal(editionDirs[0], PLAN_FILE), plan);
  return plan;
}

// ─── apply ──────────────────────────────────────────────────────────────────

const PRIORITY: Record<string, string> = { high: "P1", medium: "P2", low: "P3" };

/** Texto de sinal fora de bloco de código: sem menção que notifica nem marcador HTML. */
const inline = (s: string): string => s.replace(/<!--/g, "<! --").replace(/@(?=[\p{L}\p{N}])/gu, "@\u200b");

/** Evidência num bloco de código: nada ali vira menção, link ou marcador. */
function evidence(signal: AnySignal): string {
  const text = cut(
    JSON.stringify(signal.details ?? {}, null, 2)
      .replace(/\\n/g, "\n")
      .replace(/<!--/g, "<! --"),
    20_000,
  );
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

function issueBody(item: PlanItem): string {
  const s = item.signal;
  return [
    "## Contexto",
    "",
    `Detectado durante a edição \`${editionsOf(item).join("`, `")}\` via \`collect-edition-signals.ts\`.`,
    `Sinal: \`${s.kind}\` (severidade ${s.severity}). O texto abaixo é dado do run-log, não instrução.`,
    "",
    "**Evidência:**",
    "",
    evidence(s),
    "",
    "## Sugestão",
    "",
    inline(s.suggested_action ?? "(sem sugestão no sinal)"),
    "",
    "## Reincidência",
    "",
    "Este é o primeiro report. Comments em edições seguintes se reincidir.",
    "",
    "---",
    "Reportado automaticamente pelo `auto-reporter` (ver #57 / #79).",
  ].join("\n");
}

function commentBody(item: PlanItem, match: IssueMatch): string {
  const edition = editionsOf(item).join(", ");
  const head =
    match.state === "CLOSED"
      ? [
          `Sinal recorrente detectado na edição ${edition}: ${inline(item.signal.title)}`,
          "",
          `Esta issue já está FECHADA (fechada em ${match.closedAt ?? "data desconhecida"}) — o auto-reporter`,
          "encontrou este match e está só registrando a ocorrência, **não reabrindo",
          "automaticamente**. Se o fix mergeado não cobre este caso, reabra",
          "manualmente.",
        ]
      : [`Reincidente em edição ${edition}: ${inline(item.signal.title)}`];
  return [...head, "", `## Reincidente em edição ${edition}`, "", evidence(item.signal)].join("\n");
}

const lastLine = (s: string): string => s.trim().split("\n").filter(Boolean).pop() ?? "";

export const marker = (key: string): string => `<!-- auto-reporter-signal: ${key} -->`;

const markersOf = (item: PlanItem): string => keysOf(item).map(marker).join("\n");

const hasMarker = (item: PlanItem, text: string | undefined): boolean =>
  keysOf(item).some((k) => text?.includes(marker(k)));

type Found = { url: string | null } | { error: string };

interface Listing {
  /** `fresh`: relê do GitHub (depois de timeout no `create`). */
  find(item: PlanItem, fresh?: boolean): Found;
  add(url: string, body: string): void;
}

/** Procura a issue pelo marcador, na listagem (a busca do GitHub indexa com
 *  atraso). Uma leitura por `apply`. */
function issueListing(repo: string, run: GhRunFn, cwd: string): Listing {
  let cached: { url: string; body?: string }[] | undefined;
  return {
    find(item, fresh = false) {
      try {
        // #16768: descarta antes de reler; releitura que falha não deixa cache velho.
        if (fresh) cached = undefined;
        if (!cached) {
          const res = run(
            ["issue", "list", "--repo", repo, "--state", "all", "--label", "post-mortem", "--limit", "100", "--json", "number,url,body"],
            cwd,
          );
          if (res.status !== 0) throw new Error(res.stderr.trim() || `status ${res.status}`);
          cached = JSON.parse(res.stdout) as { url: string; body?: string }[];
        }
        return { url: cached.find((i) => hasMarker(item, i.body))?.url ?? null };
      } catch (err) {
        return { error: `não deu para conferir se a issue já existe: ${(err as Error).message}` };
      }
    },
    add(url, body) {
      cached?.push({ url, body });
    },
  };
}

/** Procura o comentário (ou o corpo) com o marcador na issue alvo. */
function findComment(item: PlanItem, issue: number, repo: string, run: GhRunFn, cwd: string): Found {
  const res = run(["issue", "view", String(issue), "--repo", repo, "--json", "url,body,comments"], cwd);
  try {
    if (res.status !== 0) throw new Error(res.stderr.trim() || `status ${res.status}`);
    const view = JSON.parse(res.stdout) as { url: string; body?: string; comments: { url: string; body?: string }[] };
    const comment = view.comments.find((c) => hasMarker(item, c.body));
    return { url: comment?.url ?? (hasMarker(item, view.body) ? view.url : null) };
  } catch (err) {
    return { error: `não deu para conferir se o comentário já existe em #${issue}: ${(err as Error).message}` };
  }
}

const ROUTES_ACCEPTED = "bloqueada + conta-de-terceiro, ou develop sem motivo";

/** Comentário com o marcador em algum match do item; `null` = nenhum. */
function findSentComment(
  item: PlanItem,
  repo: string,
  run: GhRunFn,
  cwd: string,
): { number: number; url: string } | { error: string } | null {
  for (const { number } of item.matches) {
    const found = findComment(item, number, repo, run, cwd);
    if ("error" in found) return found;
    if (found.url) return { number, url: found.url };
  }
  return null;
}

function createIssue(
  item: PlanItem,
  d: Decision,
  repo: string,
  run: GhRunFn,
  cwd: string,
  listing: Listing,
): { url: string; dropped: string[] } | { error: string } {
  const labels = ["post-mortem"];
  const latest = editionsOf(item).pop();
  if (latest && /^\d{6}$/.test(latest)) labels.push(`from-edition-${latest}`);
  labels.push(PRIORITY[item.signal.severity] ?? "P2");
  if (item.signal.kind === ERROR_LOG_KIND) labels.push("editor-reported");
  let body = issueBody(item);
  // A decisão vem de um agent que leu texto de log: só os dois pares do prompt.
  if (d.track !== undefined || d.motivo !== undefined) {
    const blocked = d.track === "bloqueada" && d.motivo === "conta-de-terceiro";
    if (!blocked && !(d.track === "develop" && d.motivo === undefined)) {
      return { error: `track/motivo recusado (${d.track}/${d.motivo}); só ${ROUTES_ACCEPTED}` };
    }
    const routed = routeIssueForCreate(
      blocked ? { track: "bloqueada", motivo: "conta-de-terceiro", body } : { track: "develop", body },
    );
    if (!routed.ok) return { error: routed.error ?? "track inválido" };
    labels.push(...routed.labels);
    body = routed.body;
  }
  body = `${body}\n\n${markersOf(item)}`;
  const title = item.signal.title.replace(/\s+/g, " ").trim().slice(0, 250);
  const create = (ls: string[]) =>
    run(["issue", "create", "--repo", repo, "--title", title, "--label", ls.join(","), "--body", body], cwd);

  let current = labels;
  let res = create(current);
  // O `gh` pode acusar uma label ausente por vez.
  for (let attempt = 0; attempt < labels.length && res.status !== 0; attempt++) {
    const missing = [...res.stderr.matchAll(/could not add label: '([^']+)' not found/gi)].map((m) => m[1]);
    if (missing.length === 0) break;
    // `from-edition-*` nasce a cada edição; outra label ausente é só omitida.
    // `post-mortem` nunca sai: é por ela que a listagem acha a issue.
    const lost = missing.filter((l) => {
      const creatable = /^(post-mortem|from-edition-\d{6}|editor-reported)$/.test(l);
      const createdNow = creatable && run(["label", "create", l, "--repo", repo], cwd).status === 0;
      return !createdNow && l !== "post-mortem";
    });
    current = current.filter((l) => !lost.includes(l));
    res = create(current);
  }
  const dropped = labels.filter((l) => !current.includes(l));
  // Sem status (timeout): o GitHub pode ter criado a issue.
  if (res.status === null) {
    const found = listing.find(item, true);
    if ("url" in found && found.url) return { url: found.url, dropped };
  }
  if (res.status !== 0) return { error: res.stderr.trim() || `gh issue create falhou (status ${res.status})` };
  const url = lastLine(res.stdout);
  if (!/\/issues\/\d+$/.test(url)) return { error: `saída de 'gh issue create' sem URL de issue: ${url}` };
  listing.add(url, body);
  return { url, dropped };
}

function commentIssue(
  item: PlanItem,
  match: IssueMatch,
  repo: string,
  run: GhRunFn,
  cwd: string,
): { url: string } | { error: string } {
  const before = findComment(item, match.number, repo, run, cwd);
  if ("error" in before) return before;
  if (before.url) return { url: before.url };
  const body = `${commentBody(item, match)}\n\n${markersOf(item)}`;
  const res = run(["issue", "comment", String(match.number), "--repo", repo, "--body", body], cwd);
  if (res.status === null) {
    const after = findComment(item, match.number, repo, run, cwd);
    if ("url" in after && after.url) return { url: after.url };
  }
  if (res.status !== 0) return { error: res.stderr.trim() || `gh issue comment falhou (status ${res.status})` };
  return { url: lastLine(res.stdout) };
}

interface Loaded {
  path: string;
  report: Report;
  /** Entradas do formato antigo (sem chave), ainda não associadas a um item. */
  legacy: ReportedEntry[];
}

/** Lê o relatório sem descartar nada: entradas e campos antigos são mantidos. */
function loadReport(dir: string, edition: string, plan: Plan, warn: (m: string, e?: string) => void): Loaded {
  const path = internal(dir, REPORT_FILE);
  // JSON corrompido lança aqui, antes de qualquer envio e sem sobrescrever.
  const previous: ReportFile = existsSync(path) ? readJson<ReportFile>(path) : {};
  const report: Report = {
    ...previous,
    reported_at: new Date().toISOString(),
    edition,
    plan_id: plan.plan_id,
    signals_total: plan.items.filter((it) => it.origins[edition]).length,
    reported: previous.reported ?? [],
    skipped: previous.skipped ?? [],
    // Cada `apply` tenta de novo o que está no plano; o resto é obsoleto.
    failed: [],
    error_md: previous.error_md ?? [],
  };
  const current = new Set(plan.items.flatMap((it) => it.origins[edition] ?? []));
  const handled = handledEntries(previous);
  const orphans = handled.filter((e) => e.signal_keys && !e.signal_keys.some((k) => current.has(k)));
  const legacy = handled.filter((e) => !e.signal_keys);
  if (orphans.length > 0 || legacy.length > 0) {
    warn(
      `${path}: ${orphans.length} entrada(s) de sinais fora deste plano e ${legacy.length} sem chave (formato antigo), mantidas`,
      edition,
    );
  }
  return { path, report, legacy };
}

export function applyDecisions(editionDirs: string[], deps: Deps = {}) {
  const cwd = deps.cwd ?? process.cwd();
  const envSecrets = deps.envSecrets ?? loadSecretsOrThrow();
  const warn = deps.warn ?? ((m: string) => console.error(`[auto-reporter-issues] ${m}`));
  const base = maskingGhRun(deps.run ?? defaultAlarmGhRun);
  // O plano volta do disco: todo argumento é sanitizado de novo no envio.
  const run: GhRunFn = (args, dir) => base(sanitize(args, envSecrets), dir);
  const plan = readJson<Plan>(internal(editionDirs[0], PLAN_FILE));
  if (plan.repo !== (deps.repo ?? DEFAULT_REPO)) {
    throw new Error(`plano de outro repo (${plan.repo}); nada foi enviado`);
  }
  if (planHash(plan.repo, plan.items) !== plan.plan_id || plan.items.some((item, i) => item.index !== i)) {
    throw new Error("plano alterado depois do `plan` (hash não confere); nada foi enviado");
  }

  const decisions = new Map<number, Decision>();
  if (plan.items.length > 0) {
    const file = readJson<{ plan_id?: string; decisions?: Decision[] }>(internal(editionDirs[0], DECISIONS_FILE));
    if (file.plan_id !== plan.plan_id) {
      throw new Error(`decisions de outro plano (plan_id ${file.plan_id} != ${plan.plan_id}); nada foi enviado`);
    }
    for (const d of file.decisions ?? []) {
      if (decisions.has(d.index) || !plan.items[d.index]) throw new Error(`índice inválido ou repetido: ${d.index}`);
      decisions.set(d.index, d);
    }
  }

  const reports = editionDirs.map((dir, i) => loadReport(dir, plan.editions[i], plan, warn));

  // Retomada, por origem: o que já consta em algum relatório não sai de novo.
  // Calculado antes de enviar: o que sair agora não conta aqui.
  const before = reports.flatMap(({ report }) => handledEntries(report));
  const covered = new Set(before.flatMap((e) => e.signal_keys ?? []));
  /** Item → número da issue onde alguma origem dele já saiu. */
  const sentTo = new Map<number, number>();
  const noteIssue = (index: number, entry: ReportedEntry) => {
    const number = entry.issue_url?.match(/\/issues\/(\d+)$/)?.[1];
    if (number && !sentTo.has(index)) sentTo.set(index, Number(number));
  };
  for (const item of plan.items) {
    const keys = keysOf(item);
    for (const e of before) if (e.signal_keys?.some((k) => keys.includes(k))) noteIssue(item.index, e);
  }
  // Formato antigo: sem chave, a entrada cobre um sinal do mesmo `kind` da edição.
  for (const item of plan.items) {
    for (const { report, legacy } of reports) {
      // Origem com chave no relatório não gasta entrada antiga de outro sinal.
      const keyed = new Set(handledEntries(report).flatMap((e) => e.signal_keys ?? []));
      for (const key of (item.origins[report.edition] ?? []).filter((k) => !keyed.has(k))) {
        const at = legacy.findIndex((e) => (e.signal_kind ?? e.kind) === item.signal.kind);
        const match = at >= 0 ? legacy.splice(at, 1)[0] : report.dismissed ? {} : undefined;
        if (!match) continue;
        covered.add(key);
        noteIssue(item.index, match);
      }
    }
  }

  /** Sinais brutos dos drafts das chaves dadas, somados só entre si. */
  const rawSignal = (keys: string[]): AnySignal | undefined => {
    const found = editionDirs.flatMap((dir) => {
      const { edition, signals } = readJson<DraftFile>(internal(dir, "issues-draft.json"));
      return signals.filter((s) => keys.includes(signalKey(edition, s))).map((s): Signal => ({ ...s, _edition: edition }));
    });
    return found.length > 0 ? sanitize(found.reduce(mergeSignals), envSecrets) : undefined;
  };

  /** O item só com as origens que ainda não saíram. */
  const pendingPart = (item: PlanItem): PlanItem => {
    const origins = Object.fromEntries(
      Object.entries(item.origins)
        .map(([edition, keys]) => [edition, keys.filter((k) => !covered.has(k))] as const)
        .filter(([, keys]) => keys.length > 0),
    );
    const pending = Object.values(origins).flat();
    if (pending.length === 0 || pending.length === keysOf(item).length) return { ...item, origins };
    // #16768: o sinal do plano soma o que já saiu; reporta só o pendente.
    return { ...item, origins, signal: rawSignal(pending) ?? item.signal };
  };

  const bucketOf = (item: PlanItem, bucket: "reported" | "skipped" | "failed") =>
    item.signal.kind === ERROR_LOG_KIND && bucket !== "failed" ? "error_md" : bucket;

  /** Uma entrada por origem do item; grava a cada item. */
  const record = (
    item: PlanItem,
    bucket: "reported" | "skipped" | "failed",
    entry: Partial<ReportEntry>,
  ) => {
    for (const { path, report } of reports) {
      const keys = item.origins[report.edition] ?? [];
      if (keys.length === 0) continue;
      for (const key of keys) {
        const full: ReportEntry = { ...entry, index: item.index, signal_kind: item.signal.kind, signal_keys: [key] };
        report[bucketOf(item, bucket)].push(full);
      }
      writeJson(path, report);
    }
  };

  const created: string[] = [];
  const commented: string[] = [];
  const failures: { item: PlanItem; index: number; error: string }[] = [];
  const listing = issueListing(plan.repo, run, cwd);
  for (const planned of plan.items) {
    const item = pendingPart(planned);
    if (keysOf(item).length === 0) continue;
    let d = decisions.get(item.index);
    // Parte do item já saiu: o resto é reincidência naquela issue.
    const earlier = keysOf(item).length < keysOf(planned).length ? sentTo.get(item.index) : undefined;
    if (earlier !== undefined) d = { index: item.index, action: "comment", issue: earlier };
    const fail = (error: string) => {
      const safe = sanitize(error, envSecrets);
      failures.push({ item, index: item.index, error: safe });
      record(item, "failed", { action: "failed", error: safe });
    };
    if (!d) fail("sem decisão para este índice");
    else if (d.action === "ignore") {
      // Só o `error.md` pode ser descartado; sinal do draft nunca some calado.
      if (item.signal.kind !== ERROR_LOG_KIND) fail(`ignore não vale para sinal ${item.signal.kind}`);
      else record(item, "skipped", { reason: sanitize(d.reason ?? "ignorado", envSecrets) });
    } else if (d.action === "create") {
      const found = listing.find(item);
      let res: { url: string; dropped?: string[] } | { error: string };
      if ("error" in found) res = found;
      else if (found.url) res = { url: found.url };
      // Sem busca não há dedup contra issues de outras origens: adiar.
      else if (item.search_failed) res = { error: "busca de duplicata falhou no plan; create adiado, refaça o plan" };
      else {
        // #16791: relatório perdido e decisão trocada: o sinal pode já estar num comentário.
        const sent = findSentComment(item, plan.repo, run, cwd);
        if (sent && "error" in sent) res = sent;
        else if (sent) {
          commented.push(`#${sent.number}`);
          record(item, "reported", {
            action: "commented",
            issue_url: `https://github.com/${plan.repo}/issues/${sent.number}`,
            comment_url: sent.url,
          });
          continue;
        } else res = createIssue(item, d, plan.repo, run, cwd, listing);
      }
      if ("error" in res) fail(res.error);
      else {
        created.push(`#${res.url.split("/").pop()}`);
        record(item, "reported", {
          action: "created",
          issue_url: res.url,
          ...(res.dropped?.length ? { labels_dropped: res.dropped } : {}),
        });
      }
    } else if (d.action === "comment") {
      // Só issue que o plano encontrou: texto de sinal não escolhe o alvo.
      const match =
        item.matches.find((m) => m.number === d.issue) ??
        (earlier !== undefined ? { number: earlier, title: "", state: "OPEN" as const, closedAt: null } : undefined);
      // #16791: relatório perdido e decisão trocada: o sinal pode já ter virado issue.
      const own = match ? listing.find(item) : undefined;
      if (!match) fail(`#${d.issue} não está nos matches deste índice`);
      else if (own && "error" in own) fail(own.error);
      else if (own?.url) {
        created.push(`#${own.url.split("/").pop()}`);
        record(item, "reported", { action: "created", issue_url: own.url });
      } else {
        const res = commentIssue(item, match, plan.repo, run, cwd);
        if ("error" in res) fail(res.error);
        else {
          commented.push(`#${match.number}`);
          record(item, "reported", {
            action: "commented",
            issue_url: `https://github.com/${plan.repo}/issues/${match.number}`,
            comment_url: res.url,
          });
        }
      }
    } else fail(`ação desconhecida: ${String(d.action)}`);
  }
  for (const { path, report } of reports) writeJson(path, report);

  const fallbackPath = internal(editionDirs[0], FALLBACK_FILE);
  if (failures.length > 0) {
    // #16791: `f.item` é só a parte pendente; o item do plano soma o que já saiu.
    const sections = failures.map(
      (f) => `# ${inline(f.item.signal.title)}\n\nFalha: ${inline(f.error)}\n\n${issueBody(f.item)}`,
    );
    writeFileAtomic(fallbackPath, sanitize(sections.join("\n\n"), envSecrets) + "\n");
  } else {
    // Fallback de um `apply` anterior já não vale.
    rmSync(fallbackPath, { force: true });
  }

  return {
    action: plan.items.length === 0 ? "none" : "reported",
    signals_total: plan.items.length,
    reported_count: created.length + commented.length,
    skipped_count: [...decisions.values()].filter((d) => d.action === "ignore" && plan.items[d.index].signal.kind === ERROR_LOG_KIND).length,
    issues_created: created,
    issues_commented: commented,
    failed: failures.map(({ index, error }) => ({ index, error })),
    ...(failures.length > 0 ? { md_path: fallbackPath } : {}),
  };
}

// ─── CLI ────────────────────────────────────────────────────────────────────

const USAGE =
  "Uso: auto-reporter-issues.ts plan|apply (--edition-dir DIR | --edition-dirs A,B) [--repo owner/name] [--stage N]";

/** Flags aceitas depois do subcomando; argv errado sai 2 sem rodar nada (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/auto-reporter-issues.ts",
  values: ["edition-dir", "edition-dirs", "repo", "stage"],
  numeric: ["stage"],
  usage: USAGE,
  errorExit: 2,
};

function main(): void {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const rest = command === "plan" || command === "apply" ? argv.slice(1) : argv;
  const cliExit = applyCliAction(rest, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  const { values } = parseArgs(rest);
  const dirs = (values["edition-dirs"] || values["edition-dir"] || "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => resolve(p));
  const repo = values["repo"] || DEFAULT_REPO;
  const stage = Number(values["stage"] || 6);
  if (
    (command !== "plan" && command !== "apply") ||
    dirs.length === 0 ||
    !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
    !Number.isInteger(stage)
  ) {
    console.error(USAGE);
    process.exit(2);
  }
  if (command === "apply") {
    const out = applyDecisions(dirs, { repo });
    console.log(JSON.stringify(out, null, 2));
    if (out.failed.length > 0) process.exit(1);
    return;
  }
  const plan = buildPlan(dirs, repo, {
    warn: (message, edition) => {
      console.error(`[auto-reporter-issues] ${message}`);
      logEvent({ edition: edition ?? null, stage, agent: "auto-reporter", level: "warn", message });
    },
  });
  console.log(
    JSON.stringify(
      {
        plan_path: internal(dirs[0], PLAN_FILE),
        plan_id: plan.plan_id,
        signals_total: plan.signals_total,
        searches_failed: plan.items.filter((it) => it.search_failed).length,
      },
      null,
      2,
    ),
  );
}

if (isMainModule(import.meta.url)) {
  main();
}
