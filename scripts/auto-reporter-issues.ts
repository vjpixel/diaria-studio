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
 * Opcional: `--repo owner/name`.
 *
 * Decisões:
 *   { "plan_id": "...", "decisions": [
 *       { "index": 0, "action": "create", "track": "bloqueada", "motivo": "..." },
 *       { "index": 1, "action": "comment", "issue": 39 },
 *       { "index": 2, "action": "ignore", "reason": "..." } ] }
 * `track`/`motivo` são opcionais; `issue` tem de ser um dos `matches` do índice.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadEnvSecrets } from "../.claude/hooks/lib/env-secrets.mjs";
import { routeIssueForCreate } from "./route-issue.ts";
import { defaultAlarmGhRun, maskingGhRun, type GhRunFn } from "./lib/alarm-issues.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { consolidateSignals, dedupKey, type DraftFile, type Signal } from "./lib/auto-reporter-dedup.ts";
import { isMainModule, parseArgs } from "./lib/cli-args.ts";
import { ROUTE_TRACKS, type RouteMotivo, type RouteTrack } from "./lib/issue-route.ts";
import { logEvent } from "./lib/run-log.ts";
import { sanitizePublic as sanitize, type EnvSecrets } from "./lib/public-sanitize.ts";
import { maskPersonalForPublic } from "./lib/shared/email-mask.ts";

const DEFAULT_REPO = "vjpixel/diaria-studio";
const PLAN_FILE = "auto-reporter-plan.json";
const DECISIONS_FILE = "auto-reporter-decisions.json";
const REPORT_FILE = "issues-reported.json";
const FALLBACK_FILE = "issues-draft-report.md";
const ERROR_LOG_KIND = "editor_error_log";

type AnySignal = Omit<Signal, "kind"> & { kind: string };

export interface IssueMatch {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  closedAt: string | null;
}

export interface PlanItem {
  index: number;
  signal: AnySignal;
  /** Quantos sinais de cada draft este item cobre (`find-pending-issue-drafts.ts` conta entradas). */
  covers: Record<string, number>;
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

interface ReportEntry {
  index: number;
  signal_kind: string;
  action?: "created" | "commented" | "failed";
  issue_url?: string;
  comment_url?: string;
  reason?: string;
  error?: string;
}

interface Report {
  reported_at: string;
  edition: string;
  plan_id: string;
  signals_id: string;
  signals_total: number;
  reported: ReportEntry[];
  skipped: ReportEntry[];
  failed: ReportEntry[];
  /** Fora de `reported`/`skipped`: `error.md` não é sinal do draft. */
  error_md: ReportEntry[];
}

export interface Deps {
  run?: GhRunFn;
  cwd?: string;
  envSecrets?: EnvSecrets;
  warn?: (message: string) => void;
  /** `apply`: repo esperado; o `repo` do plano em disco tem de bater. */
  repo?: string;
}

/** Cobre o que o `apply` usa do plano: recusa arquivo alterado depois do `plan`. */
export function planHash(repo: string, items: PlanItem[]): string {
  const content = { repo, items: items.map(({ signal, matches, covers }) => ({ signal, matches, covers })) };
  return createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 16);
}

/** Identidade dos sinais, sem os `matches`: estável quando o `plan` é refeito
 *  e a issue recém-criada aparece na busca. Usada no relatório e no marcador. */
export function signalsHash(items: PlanItem[]): string {
  return createHash("sha256").update(JSON.stringify(items.map((i) => i.signal))).digest("hex").slice(0, 16);
}

function loadSecretsOrThrow(): EnvSecrets {
  const unreadable: string[] = [];
  const secrets = loadEnvSecrets(undefined, { onUnreadable: (f) => unreadable.push(f) });
  if (unreadable.length > 0) throw new Error(`não li ${unreadable.join(", ")}; nada foi enviado ao GitHub`);
  return secrets;
}

const internal = (dir: string, file: string) => join(dir, "_internal", file);

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function writeJson(path: string, data: unknown): void {
  writeFileAtomic(path, JSON.stringify(data, null, 2) + "\n");
}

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
}

function toMatch(i: GhIssueJson, envSecrets: EnvSecrets): IssueMatch {
  const state = String(i.state).toUpperCase() === "CLOSED" ? "CLOSED" : "OPEN";
  // Issue aberta vem com `closedAt` zero-value: nunca citar.
  return { number: i.number, title: sanitize(i.title, envSecrets), state, closedAt: state === "CLOSED" ? (i.closedAt ?? null) : null };
}

/** Abertas E fechadas (#4177): sem `--state`. Falha do `gh` = zero matches + aviso. */
function findMatches(
  signal: AnySignal,
  repo: string,
  run: GhRunFn,
  cwd: string,
  envSecrets: EnvSecrets,
  warn: (m: string) => void,
): { matches: IssueMatch[]; failed: boolean } {
  const found = new Map<number, IssueMatch>();
  let failed = false;
  const collect = (args: string[], single: boolean): void => {
    const res = run(args, cwd);
    try {
      if (res.status !== 0) throw new Error(res.stderr.trim() || `status ${res.status}`);
      const parsed = JSON.parse(res.stdout) as GhIssueJson | GhIssueJson[];
      for (const issue of single ? [parsed as GhIssueJson] : (parsed as GhIssueJson[])) {
        found.set(issue.number, toMatch(issue, envSecrets));
      }
    } catch (err) {
      failed = true;
      warn(`busca de duplicata falhou (tratada como zero matches): ${maskPersonalForPublic((err as Error).message)}`);
    }
  };
  const related = signal.related_issue?.match(/^#?(\d+)$/)?.[1];
  if (related) collect(["issue", "view", related, "--repo", repo, "--json", "number,title,state,closedAt"], true);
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
  const raw = drafts.flatMap(({ draft }) => draft.signals.map((s) => ({ edition: draft.edition, key: dedupKey(s), s })));
  const signals: AnySignal[] = multi
    ? consolidateSignals(drafts.map((d) => d.draft))
    : drafts[0].draft.signals.map((s) => ({ ...s, _edition: drafts[0].draft.edition }));

  const covered = signals.map((signal) => {
    const key = multi ? dedupKey(signal as Signal) : null;
    const covers: Record<string, number> = {};
    if (key === null) covers[signal._edition ?? drafts[0].draft.edition] = 1;
    else for (const r of raw) if (r.key === key) covers[r.edition] = (covers[r.edition] ?? 0) + 1;
    return { signal, covers };
  });

  for (const { dir, draft } of drafts) {
    const errorMd = join(dir, "error.md");
    const content = existsSync(errorMd) ? readFileSync(errorMd, "utf8").trim() : "";
    if (!content) continue;
    covered.push({
      covers: { [draft.edition]: 1 },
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

  const items: PlanItem[] = covered.map(({ signal, covers }, index) => {
    const safe = sanitize(signal, envSecrets);
    if (typeof safe.details?.content === "string") safe.details.content = safe.details.content.slice(0, 8000);
    const { matches, failed } = findMatches(safe, repo, run, cwd, envSecrets, warn);
    return { index, signal: safe, covers, matches, ...(failed ? { search_failed: true } : {}) };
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
  const text = JSON.stringify(signal.details ?? {}, null, 2)
    .replace(/\\n/g, "\n")
    .replace(/<!--/g, "<! --")
    .slice(0, 20_000);
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

const editionsOf = (item: PlanItem): string[] => Object.keys(item.covers).sort();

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

const issueMarker = (signalsId: string, index: number): string => `<!-- auto-reporter: ${signalsId}:${index} -->`;

/** Procura a issue pelo marcador, na listagem (a busca do GitHub indexa com atraso). */
function findCreated(marker: string, repo: string, run: GhRunFn, cwd: string): { url: string | null } | { error: string } {
  const res = run(
    ["issue", "list", "--repo", repo, "--state", "all", "--label", "post-mortem", "--limit", "50", "--json", "number,url,body"],
    cwd,
  );
  try {
    if (res.status !== 0) throw new Error(res.stderr.trim() || `status ${res.status}`);
    const issues = JSON.parse(res.stdout) as { url: string; body?: string }[];
    return { url: issues.find((i) => i.body?.includes(marker))?.url ?? null };
  } catch (err) {
    return { error: `não deu para conferir se a issue já existe: ${(err as Error).message}` };
  }
}

function createIssue(
  item: PlanItem,
  d: Decision,
  repo: string,
  marker: string,
  run: GhRunFn,
  cwd: string,
): { url: string } | { error: string } {
  const labels = ["post-mortem"];
  const latest = editionsOf(item).pop();
  if (latest && /^\d{6}$/.test(latest)) labels.push(`from-edition-${latest}`);
  labels.push(PRIORITY[item.signal.severity] ?? "P2");
  if (item.signal.kind === ERROR_LOG_KIND) labels.push("editor-reported");
  let body = issueBody(item);
  if (d.track) {
    if (!ROUTE_TRACKS.includes(d.track as RouteTrack)) return { error: `track desconhecido: ${d.track}` };
    const routed = routeIssueForCreate({ track: d.track as RouteTrack, motivo: d.motivo as RouteMotivo | undefined, body });
    if (!routed.ok) return { error: routed.error ?? "track inválido" };
    labels.push(...routed.labels);
    body = routed.body;
  }
  body = `${body}\n\n${marker}`;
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
    // `post-mortem` nunca sai: é por ela que `findCreated` acha a issue.
    const lost = missing.filter((l) => {
      const creatable = /^(post-mortem|from-edition-\d{6}|editor-reported)$/.test(l);
      const createdNow = creatable && run(["label", "create", l, "--repo", repo], cwd).status === 0;
      return !createdNow && l !== "post-mortem";
    });
    current = current.filter((l) => !lost.includes(l));
    res = create(current);
  }
  // Sem status (timeout): o GitHub pode ter criado a issue.
  if (res.status === null) {
    const found = findCreated(marker, repo, run, cwd);
    if ("url" in found && found.url) return { url: found.url };
  }
  if (res.status !== 0) return { error: res.stderr.trim() || `gh issue create falhou (status ${res.status})` };
  const url = lastLine(res.stdout);
  if (!/\/issues\/\d+$/.test(url)) return { error: `saída de 'gh issue create' sem URL de issue: ${url}` };
  return { url };
}

export function applyDecisions(editionDirs: string[], deps: Deps = {}) {
  const cwd = deps.cwd ?? process.cwd();
  const envSecrets = deps.envSecrets ?? loadSecretsOrThrow();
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

  // Retomada: o que já saiu para os mesmos sinais não é enviado de novo, mesmo
  // com o `plan` refeito. Recalculado dos itens, não lido do disco.
  const signalsId = signalsHash(plan.items);
  const failedBefore = new Set<number>();
  const reports = editionDirs.map((dir, i) => {
    const edition = plan.editions[i];
    const path = internal(dir, REPORT_FILE);
    let previous: Partial<Report> = {};
    if (existsSync(path)) {
      const parsed = readJson<Partial<Report>>(path);
      if (parsed.signals_id === signalsId) previous = parsed;
    }
    const report: Report = {
      reported_at: new Date().toISOString(),
      edition,
      plan_id: plan.plan_id,
      signals_id: signalsId,
      signals_total: plan.items.filter((it) => it.covers[edition]).length,
      reported: previous.reported ?? [],
      skipped: previous.skipped ?? [],
      failed: previous.failed ?? [],
      error_md: previous.error_md ?? [],
    };
    for (const e of report.failed) failedBefore.add(e.index);
    return { path, report };
  });
  const done = new Set(reports.flatMap(({ report: r }) => [...r.reported, ...r.skipped, ...r.error_md].map((e) => e.index)));

  const record = (item: PlanItem, bucket: "reported" | "skipped" | "failed", entry: Omit<ReportEntry, "index" | "signal_kind">) => {
    for (const { path, report } of reports) {
      const n = item.covers[report.edition] ?? 0;
      if (n === 0) continue;
      const full: ReportEntry = { index: item.index, signal_kind: item.signal.kind, ...entry };
      const target = item.signal.kind === ERROR_LOG_KIND && bucket !== "failed" ? report.error_md : report[bucket];
      for (let k = 0; k < n; k++) target.push(full);
      writeJson(path, report);
    }
  };

  const created: string[] = [];
  const commented: string[] = [];
  const failures: { index: number; error: string }[] = [];
  for (const item of plan.items) {
    if (done.has(item.index)) continue;
    const d = decisions.get(item.index);
    for (const { report } of reports) report.failed = report.failed.filter((e) => e.index !== item.index);
    const fail = (error: string) => {
      const safe = sanitize(error, envSecrets);
      failures.push({ index: item.index, error: safe });
      record(item, "failed", { action: "failed", error: safe });
    };
    if (!d) fail("sem decisão para este índice");
    else if (d.action === "ignore") {
      // Só o `error.md` pode ser descartado; sinal do draft nunca some calado.
      if (item.signal.kind !== ERROR_LOG_KIND) fail(`ignore não vale para sinal ${item.signal.kind}`);
      else record(item, "skipped", { reason: sanitize(d.reason ?? "ignorado", envSecrets) });
    } else if (d.action === "create") {
      const marker = issueMarker(signalsId, item.index);
      // Falha anterior pode ter criado a issue: conferir antes de criar outra.
      const found = failedBefore.has(item.index) ? findCreated(marker, plan.repo, run, cwd) : { url: null };
      const res =
        "error" in found ? found : found.url ? { url: found.url } : createIssue(item, d, plan.repo, marker, run, cwd);
      if ("error" in res) fail(res.error);
      else {
        created.push(`#${res.url.split("/").pop()}`);
        record(item, "reported", { action: "created", issue_url: res.url });
      }
    } else if (d.action === "comment") {
      // Só issue que o plano encontrou: texto de sinal não escolhe o alvo.
      const match = item.matches.find((m) => m.number === d.issue);
      if (!match) fail(`#${d.issue} não está nos matches deste índice`);
      else {
        const res = run(
          ["issue", "comment", String(match.number), "--repo", plan.repo, "--body", commentBody(item, match)],
          cwd,
        );
        if (res.status !== 0) fail(res.stderr.trim() || `gh issue comment falhou (status ${res.status})`);
        else {
          commented.push(`#${match.number}`);
          record(item, "reported", {
            action: "commented",
            issue_url: `https://github.com/${plan.repo}/issues/${match.number}`,
            comment_url: lastLine(res.stdout),
          });
        }
      }
    } else fail(`ação desconhecida: ${String(d.action)}`);
  }
  for (const { path, report } of reports) writeJson(path, report);

  let fallback: string | undefined;
  if (failures.length > 0) {
    fallback = internal(editionDirs[0], FALLBACK_FILE);
    const sections = failures.map(
      (f) => `# ${inline(plan.items[f.index].signal.title)}\n\nFalha: ${inline(f.error)}\n\n${issueBody(plan.items[f.index])}`,
    );
    writeFileAtomic(fallback, sanitize(sections.join("\n\n"), envSecrets) + "\n");
  }

  return {
    action: plan.items.length === 0 ? "none" : "reported",
    signals_total: plan.items.length,
    reported_count: created.length + commented.length,
    skipped_count: [...decisions.values()].filter((d) => d.action === "ignore" && plan.items[d.index].signal.kind === ERROR_LOG_KIND).length,
    issues_created: created,
    issues_commented: commented,
    failed: failures,
    ...(fallback ? { md_path: fallback } : {}),
  };
}

// ─── CLI ────────────────────────────────────────────────────────────────────

function main(): void {
  const { positional, values } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  const dirs = (values["edition-dirs"] || values["edition-dir"] || "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => resolve(p));
  const repo = values["repo"] || DEFAULT_REPO;
  if ((command !== "plan" && command !== "apply") || dirs.length === 0 || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    console.error("Uso: auto-reporter-issues.ts plan|apply (--edition-dir DIR | --edition-dirs A,B) [--repo owner/name]");
    process.exit(2);
  }
  if (command === "apply") {
    const out = applyDecisions(dirs, { repo });
    console.log(JSON.stringify(out, null, 2));
    if (out.failed.length > 0) process.exit(1);
    return;
  }
  const plan = buildPlan(dirs, repo, {
    warn: (message) => {
      console.error(`[auto-reporter-issues] ${message}`);
      logEvent({ edition: null, stage: 6, agent: "auto-reporter", level: "warn", message });
    },
  });
  console.log(
    JSON.stringify({ plan_path: internal(dirs[0], PLAN_FILE), plan_id: plan.plan_id, signals_total: plan.signals_total }, null, 2),
  );
}

if (isMainModule(import.meta.url)) {
  main();
}
