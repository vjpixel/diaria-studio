#!/usr/bin/env npx tsx
/**
 * Append um evento ao log estruturado de execução.
 *
 * Uso:
 *   npx tsx scripts/log-event.ts \
 *     --edition 260418 \
 *     --stage 1 \
 *     --agent source-researcher \
 *     --level error \
 *     --message "fonte X retornou 403" \
 *     --details '{"url":"...","status":403}'
 *
 * Níveis: info | warn | error
 *
 * Flag opcional `--informational` (#565): marca o warn como por-design /
 * informativo (não é regressão). Injeta `informational: true` no details.
 * O `auto-reporter` filtra esses warns automaticamente, evitando issues
 * GitHub falsas em /diaria-test ou /diaria-edicao com warns conhecidos.
 * Substituí o tag textual `(informativo)` no message (acoplamento frágil).
 *
 * Grava em `data/run-log.jsonl` (ou no path definido em platform.config.json > logging.path).
 * Formato: 1 linha JSON por evento. Append-only.
 *
 * `data/` é resolvido contra a raiz do checkout PRINCIPAL, não contra o cwd
 * (#15121): rodado de dentro de um worktree de agente, o evento vai para o
 * run-log real em vez de um `data/` solto no worktree.
 *
 * Marco de timeline (`--agent overnight|develop`, `details.issues`) também é
 * gravado no `plan.json` da PRÓPRIA sessão (#15120): o plano do dia cujo
 * `session_id` bate com `--session-id` (default: `CLAUDE_CODE_SESSION_ID`),
 * inclusive numa rodada sufixada (`261208b`) chamada com `--edition 261208`.
 * `--plan data/{agent}/{rodada}/plan.json` fixa o arquivo. Nunca grava no plano
 * de outra sessão; sem alvo seguro, avisa em stderr e só o run-log recebe o
 * evento (`scripts/lib/timeline-plan-target.ts`).
 */

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdirSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { appendFileWithRetry } from "./lib/source-runs.ts";
import { rotateRunLogIfNeeded } from "./lib/run-log-segments.ts";
import { isTimelineEvent, recordUnitTimeline, unitsNotRetracted } from "./lib/overnight-unit-timeline.ts";
import { readPlanJson } from "./lib/plan-safe-backup.ts";
import { writePlanJsonAtomic } from "./lib/plan-local-shadow.ts";
import { expandFileArgs, parseArgs as parseCliArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { resolveMainCheckoutRoot } from "./lib/main-checkout-root.ts";
import { resolveTimelinePlanTarget } from "./lib/timeline-plan-target.ts";
import { currentSessionId } from "./lib/session-transcript.ts";
refuseDryRunEntrypoint(import.meta.url, "log-event.ts"); // #17821

type Level = "info" | "warn" | "error";

interface LogEvent {
  timestamp: string;
  edition: string | null;
  stage: number | null;
  agent: string | null;
  level: Level;
  message: string;
  details: unknown;
}

/**
 * `--key valor` → valor; `--key` no fim ou seguido de outra `--flag` → "true"
 * (é assim que `--informational` chega). Desde o #14128 delega a
 * `cli-args.ts#parseArgs`, com a mesma regra de consumo do parser próprio que
 * existia aqui (valor que começa com um só `-` e valor vazio `""` são
 * consumidos como valor). Aditivo: `--key=valor` passa a ser reconhecido.
 * Caracterização: `test/log-event-cli-args-14128.test.ts`.
 */
function parseArgs(argv: string[]): Record<string, string> {
  const parsed = parseCliArgs(argv);
  const out: Record<string, string> = { ...parsed.values };
  for (const flag of parsed.flags) if (!(flag in out)) out[flag] = "true";
  return out;
}

// #15121: `data/` mora no checkout PRINCIPAL. Com o cwd preso num worktree de
// agente, resolver contra o cwd criava um `data/` solto ali e gravava o
// run-log e o timeline nele, sem erro.
const ROOT = resolveMainCheckoutRoot();

function getLogPath(): string {
  const cfgPath = resolve(ROOT, "platform.config.json");
  if (!existsSync(cfgPath)) return resolve(ROOT, "data/run-log.jsonl");
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    return resolve(ROOT, cfg?.logging?.path ?? "data/run-log.jsonl");
  } catch {
    return resolve(ROOT, "data/run-log.jsonl");
  }
}

/** `session_id` gravado no plano; `null` se ausente ou ilegível. */
function readPlanSessionId(planPath: string): string | null {
  const read = readPlanJson(planPath);
  if (read.status !== "ok") return null;
  const sid = (read.plan as Record<string, unknown>).session_id;
  return typeof sid === "string" && sid.trim() ? sid.trim() : null;
}

function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

const args = parseArgs(expandFileArgs(process.argv.slice(2), ["details"]));

const level = (args.level ?? "info") as Level;
if (!["info", "warn", "error"].includes(level)) {
  console.error(`level inválido: ${level}. Use info|warn|error.`);
  process.exit(2);
}

if (!args.message) {
  console.error("--message é obrigatório");
  process.exit(2);
}

let details: unknown = null;
if (args.details) {
  try {
    details = JSON.parse(args.details);
  } catch {
    details = args.details;
  }
}

// #565 — `--informational` injeta flag estruturada em details.
if (args.informational === "true") {
  if (details && typeof details === "object" && !Array.isArray(details)) {
    (details as Record<string, unknown>).informational = true;
  } else {
    details = { informational: true };
  }
}

// #16070: do not trust a coordinator-provided verdict or stale HEAD.
if (args.message === "ci_green") {
  try {
    const d = details && typeof details === "object" && !Array.isArray(details)
      ? details as Record<string, unknown> : {};
    const pr = String(d.pr ?? "");
    if (!/^[1-9]\d*$/.test(pr)) throw new Error("details.pr deve ser o número da PR");
    const repoArgs = args.repo ? ["--repo", args.repo] : [];
    const options = { cwd: ROOT, encoding: "utf8" as const, timeout: 45_000 };
    const head = () => {
      const sha = execFileSync("gh", ["pr", "view", pr, ...repoArgs,
        "--json", "headRefOid", "--jq", ".headRefOid"], options).trim();
      if (!/^[a-f0-9]{40}$/i.test(sha)) throw new Error("HEAD da PR ilegível");
      return sha;
    };
    const before = head();
    if (d.head_sha !== undefined && d.head_sha !== before) throw new Error("details.head_sha não é o HEAD atual");
    execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"),
      fileURLToPath(new URL("./check-pr-checks-gate.ts", import.meta.url)),
      "--pr", pr, ...repoArgs], options);
    if (head() !== before) throw new Error("HEAD mudou durante o gate; execute novamente");
    details = { ...d, head_sha: before };
  } catch (err) {
    console.error(`[log-event] ci_green recusado: check-pr-checks-gate deve sair 0 sobre o HEAD atual: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const event: LogEvent = {
  timestamp: new Date().toISOString(),
  edition: args.edition ?? null,
  stage: args.stage ? Number(args.stage) : null,
  agent: args.agent ?? null,
  level,
  message: args.message,
  details,
};

const logPath = getLogPath();
// #16089: retratação que não chega ao plano nunca sai 0 em silêncio.
if (event.message === "ci_green_retratado") {
  const dd = details && typeof details === "object" && !Array.isArray(details) ? details as Record<string, unknown> : null;
  const reason = event.agent !== "overnight" && event.agent !== "develop" ? "--agent deve ser overnight ou develop"
    : !event.edition || !/^\d{6}[a-z0-9-]*$/i.test(event.edition) ? "--edition de rodada válida é obrigatória"
    : !dd || !Array.isArray(dd.issues) || dd.issues.length === 0 ||
      !dd.issues.every((id) => typeof id === "number" || typeof id === "string") ? "details.issues (lista não vazia) é obrigatório"
    : null;
  if (reason) {
    console.error(`[log-event] retratação não persistida: ${reason}`);
    process.exit(1);
  }
}
// Lifecycle events already emitted by the coordinator also persist the timeline.
// Never create a plan or infer the round from the current date (#12011).
if ((event.agent === "overnight" || event.agent === "develop") &&
    event.edition && /^\d{6}[a-z0-9-]*$/i.test(event.edition) &&
    details && typeof details === "object" && !Array.isArray(details)) {
  const d = details as Record<string, unknown>;
  const name = event.message === "fix_iteration" && Number.isInteger(d.tentativa) && Number(d.tentativa) > 0
    ? `fix_iteration_${d.tentativa}` : event.message;
  if (isTimelineEvent(name) &&
      Array.isArray(d.issues) && d.issues.every((id) => typeof id === "number" || typeof id === "string")) {
    // #15120: o plano é o da PRÓPRIA sessão (pelo `session_id`), inclusive em
    // rodada sufixada (`261208b`) chamada com `--edition 261208`; nunca o de
    // outra sessão do dia.
    const target = resolveTimelinePlanTarget({
      root: ROOT,
      agent: event.agent,
      edition: event.edition,
      sessionId: args["session-id"] ?? currentSessionId(process.env),
      plan: args.plan ?? null,
    }, { listDirs, exists: existsSync, readSessionId: readPlanSessionId });
    try {
      if (!target.ok) throw new Error(target.reason);
      const planPath = target.planPath;
      const read = readPlanJson(planPath);
      if (read.status !== "ok") throw new Error(read.message);
      const next = recordUnitTimeline(read.plan as Record<string, unknown>, d.issues, name, event.timestamp);
      // #16095: tudo ou nada. Confere ANTES de gravar; unidade que não casa
      // (ausente, ou sem ci_green e sem retratação anterior) aborta sem tocar o plano.
      // Parte já retratada antes + resto retratado agora segue exit 0.
      if (event.message === "ci_green_retratado") {
        const missing = unitsNotRetracted(next, d.issues);
        if (missing.length > 0) {
          throw new Error(`unidades sem ci_green a retratar no plano (e sem retratação anterior): ${missing.map((m) => (m.startsWith("#") ? m : "#" + m)).join(", ")}`);
        }
      }
      if (JSON.stringify(next) !== JSON.stringify(read.plan)) writePlanJsonAtomic(planPath, JSON.stringify(next, null, 2) + "\n");
    } catch (err) {
      if (event.message === "ci_green_retratado") {
        console.error(`[log-event] retratação não persistida: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
      console.warn(`[log-event] timeline não persistida: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
mkdirSync(dirname(logPath), { recursive: true });
// #8634: retry curto com backoff (3x) no append — arquivo sob demanda do cliente de sync
// pode retornar UNKNOWN (errno=-4094)/EPERM/EBUSY/EACCES quando o sync agent
// tem o arquivo locked. Se persistir, degrada pra warn no stderr sem lançar
// (log nunca deve derrutar o stage).
try {
  const line = JSON.stringify(event) + "\n";
  // #14560: mesmo teto de ~2 MB do `logEvent` (scripts/lib/run-log.ts).
  rotateRunLogIfNeeded(logPath, Buffer.byteLength(line, "utf8"));
  appendFileWithRetry(logPath, line);
} catch (err) {
  console.warn(`[log-event] falha persistente ao gravar em ${logPath}: ${err instanceof Error ? err.message : String(err)} — evento perdido (não bloqueia stage)`);
}

console.log(`logged ${level} → ${logPath}`);
