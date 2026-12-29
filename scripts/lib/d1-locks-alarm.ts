/**
 * d1-locks-alarm.ts (#14953)
 *
 * Alarme do lock no D1 que caiu no fallback LOCAL por ERRO PERMANENTE
 * (credencial, banco ou tabela: HTTP 401/403/404, `no such table`, réplica).
 * Até aqui o fallback só avisava no stderr e gravava `d1_locks_permanent_error`
 * no run-log, sem ninguém ler: na sessão 261206 o Zen mergeou 3 PRs com o
 * lock só-local (HTTP 403 7403, `CLOUDFLARE_D1_TOKEN` ausente do `.env`), sem
 * exclusão entre máquinas (#6182), e só se viu pelo terminal.
 *
 * Agora o erro permanente abre (ou reusa/reabre) uma issue de alarme via
 * `ensureAlarmIssue` (`scripts/lib/alarm-issues.ts`), uma por máquina
 * (fingerprint = hostname): a credencial é por máquina, e o Zen quebrado não
 * diz nada sobre o 300. Família `estado` + `alarm-acao`: a condição só
 * normaliza por ação (corrigir o token/config), então a issue cai no track
 * overnight e não em `fora-de-rodada`.
 *
 * #14983: o mesmo alarme cobre o D1 que nem chega a ser consultado —
 * credencial ausente com banco configurado ou `platform.config.json`
 * ilegível (`reportD1Unavailable` em `d1-locks.ts`).
 *
 * Fail-soft, sempre: o fallback local continua permitido (nunca bloqueia merge
 * legítimo por falha do D1). Falha do `gh` vira um evento `warn` no run-log,
 * nunca exceção. Erro TRANSITÓRIO (rede, timeout, 5xx, 429) não chega aqui:
 * `reportD1Failure` só chama o alarme com `permanent === true`.
 *
 * Throttle: o mesmo processo e as chamadas seguintes de `session-registry`
 * (acquire, release, renew, presença) repetiriam o `gh issue list` a cada
 * falha. Um carimbo em `data/.d1-locks-alarm.json` limita a uma tentativa por
 * máquina a cada `D1_LOCKS_ALARM_THROTTLE_MS`. Sob `node --test` o alarme
 * default não roda (os testes injetam o `gh`).
 *
 * #14977: os hooks de merge (`.claude/hooks/lib/d1-locks.mjs`) rodam em `node`
 * puro e não importam este `.ts`; eles disparam este arquivo como CLI, num
 * processo destacado (`--repo-root=… --what=… --error=…`), e o alarme é o
 * mesmo — mesma issue por máquina, mesmo carimbo de throttle.
 */
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { getMachineId } from "./machine-id.ts";
import { defaultAlarmGhRun, ensureAlarmIssue, ALARM_ACTION_LABEL, type AlarmFinding, type AlarmIssueResult, type GhRunFn } from "./alarm-issues.ts";
import { writeFileAtomic } from "./atomic-write.ts";
import { isMainModule, parseArgs, refuseDryRunEntrypoint } from "./cli-args.ts";
import { logEvent } from "./run-log.ts";
import { isNodeTestContext } from "./test-context-guard.ts";
refuseDryRunEntrypoint(import.meta.url, "lib/d1-locks-alarm.ts"); // #17821

export const D1_LOCKS_ALARM_CHECK = "d1-locks-fallback-permanente";

/** Uma tentativa de abrir/reusar a issue por máquina por hora. */
export const D1_LOCKS_ALARM_THROTTLE_MS = 60 * 60 * 1000;

export interface D1PermanentFailure {
  host: string;
  /** Operação que falhou (ex.: `merge-lock-acquire`). */
  what: string;
  error: string;
  /** ISO do momento da falha. */
  at: string;
}

/** Pura — o achado de alarme de uma falha permanente do D1 nesta máquina. */
export function buildD1LocksPermanentFinding(f: D1PermanentFailure): AlarmFinding {
  const host = f.host.trim() || "desconhecida";
  return {
    check: D1_LOCKS_ALARM_CHECK,
    fingerprint: `host:${host.toLowerCase()}`,
    family: "estado",
    priority: "P2",
    labels: ["bug", ALARM_ACTION_LABEL],
    title: `Lock no D1 caiu no fallback local por erro permanente na máquina ${host} (#14953)`,
    body: [
      "## Achado",
      "",
      `Na máquina \`${host}\`, o lock no D1 (#12842) recebeu ERRO PERMANENTE em \`${f.what}\` (${f.at}):`,
      "",
      "```",
      f.error,
      "```",
      "",
      "O código seguiu com o lock LOCAL de `data/`, que NÃO exclui entre máquinas (#6182): uma rodada noutra máquina pode mergear ao mesmo tempo sem perceber.",
      "",
      "## O que fazer",
      "",
      `- Rodar \`npx tsx scripts/d1-locks-setup.ts --check\` em \`${host}\`.`,
      "- HTTP 403 7403 costuma ser `CLOUDFLARE_D1_TOKEN` ausente do `.env` (cai no `CLOUDFLARE_API_TOKEN`): `npm run sync-env` traz do Doppler (#14953).",
      "- Credencial ausente (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_D1_TOKEN`/`CLOUDFLARE_API_TOKEN`) com o banco configurado, ou `platform.config.json` ilegível, também caem aqui: o D1 nem é consultado (#14983). Mesmo remédio: `npm run sync-env` ou corrigir o JSON.",
      "- Enquanto não corrigir, mergear com `gh pr merge --match-head-commit` depois de `git fetch origin master`.",
      "",
      "A issue é reaberta se o erro voltar depois de fechada. Eventos no run-log: `d1_locks_permanent_error`.",
    ].join("\n"),
  };
}

export function d1LocksAlarmStampPath(repoRoot: string): string {
  return join(repoRoot, "data", ".d1-locks-alarm.json");
}

type Stamp = Record<string, string>;

function readStamp(path: string): Stamp {
  try {
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Stamp;
  } catch {
    // Carimbo ilegível = sem throttle: pior caso é uma busca `gh` a mais.
  }
  return {};
}

export type D1LocksAlarmOutcome =
  | { status: "skipped"; reason: "test-context" | "throttled" }
  | { status: "done"; result: AlarmIssueResult };

export interface OpenD1LocksAlarmOptions {
  host?: string;
  now?: number;
  /** `gh` injetável (teste). Sem ele, sob `node --test` o alarme não roda. */
  run?: GhRunFn;
  env?: NodeJS.ProcessEnv;
}

/**
 * Abre/reusa/reabre a issue de alarme da falha permanente. Nunca lança.
 * Grava o resultado no run-log (`d1_locks_permanent_alarm`).
 */
export function openD1LocksPermanentAlarm(
  repoRoot: string,
  what: string,
  error: string,
  opts: OpenD1LocksAlarmOptions = {},
): D1LocksAlarmOutcome {
  if (!opts.run && isNodeTestContext(opts.env ?? process.env)) return { status: "skipped", reason: "test-context" };
  const now = opts.now ?? Date.now();
  const finding = buildD1LocksPermanentFinding({
    host: opts.host ?? hostname(),
    what,
    error,
    at: new Date(now).toISOString(),
  });

  const stampPath = d1LocksAlarmStampPath(repoRoot);
  const stamp = readStamp(stampPath);
  const last = Date.parse(stamp[finding.fingerprint] ?? "");
  if (Number.isFinite(last) && now - last >= 0 && now - last < D1_LOCKS_ALARM_THROTTLE_MS) {
    return { status: "skipped", reason: "throttled" };
  }
  try {
    writeFileAtomic(stampPath, JSON.stringify({ ...stamp, [finding.fingerprint]: new Date(now).toISOString() }, null, 2) + "\n");
  } catch {
    // Sem carimbo, o throttle só não vale nesta vez; o alarme segue.
  }

  let result: AlarmIssueResult;
  try {
    result = ensureAlarmIssue(finding, undefined, repoRoot, opts.run ?? defaultAlarmGhRun);
  } catch (e) {
    result = { issueNumber: null, url: null, action: "failed", error: e instanceof Error ? e.message : String(e) };
  }
  logEvent(
    {
      edition: null,
      stage: null,
      agent: "d1-locks",
      level: result.action === "failed" ? "warn" : "info",
      message: "d1_locks_permanent_alarm",
      details: { what, fingerprint: finding.fingerprint, action: result.action, issue: result.issueNumber, error: result.error ?? null },
    },
    repoRoot,
  );
  return { status: "done", result };
}

/** Segmento do hostname no nome do log do filho: minúsculo, só `[a-z0-9._-]` (espelho do hook). */
export function d1LocksAlarmChildLogHost(host: string | null | undefined): string {
  const h = String(host ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return h || "desconhecida";
}

/**
 * Caminho do log do filho destacado (#15011) — mesmo valor de
 * `d1LocksAlarmChildLogPath` do hook. Um arquivo por máquina
 * (`data/.d1-locks-alarm-child.<host>.log`): `data/` sincroniza entre as
 * máquinas, e um nome só faria duas delas disputarem o arquivo.
 */
export function d1LocksAlarmChildLogPath(repoRoot: string, host: string = getMachineId()): string {
  return join(repoRoot, "data", `.d1-locks-alarm-child.${d1LocksAlarmChildLogHost(host)}.log`);
}

/** Linha de rastro do CLI (#15011): vai ao stdout, que o hook liga ao log do filho. */
export function d1LocksAlarmChildLine(text: string, now: Date = new Date()): string {
  return `${now.toISOString()} child pid=${process.pid} ${text.replace(/[\r\n]+/g, " ")}\n`;
}

/** Resumo do desfecho para a linha `done` do log do filho (#15011). */
export function describeD1LocksAlarmOutcome(out: D1LocksAlarmOutcome | null): string {
  if (out === null) return "done status=sem-argumentos";
  if (out.status === "skipped") return `done status=skipped reason=${out.reason}`;
  const r = out.result;
  return `done status=done action=${r.action} issue=${r.issueNumber ?? "-"}${r.error ? ` error=${r.error}` : ""}`;
}

/**
 * CLI (#14977) — chamado pelos hooks de merge num processo destacado:
 * `node --import tsx scripts/lib/d1-locks-alarm.ts --repo-root=R --what=W --error=E`.
 * Sempre sai 0 (fail-soft): ninguém espera por ele, e o resultado vai ao run-log.
 * #15011: escreve `start`/`done` (e a exceção, em stderr) no stdout herdado,
 * que o hook liga a `data/.d1-locks-alarm-child.<host>.log`.
 */
export function runD1LocksAlarmCli(argv: string[], opts: OpenD1LocksAlarmOptions = {}): D1LocksAlarmOutcome | null {
  const { values } = parseArgs(argv);
  const repoRoot = (values["repo-root"] ?? "").trim();
  const what = (values.what ?? "").trim();
  const error = values.error ?? "";
  if (!repoRoot || !what) return null;
  return openD1LocksPermanentAlarm(repoRoot, what, error, opts);
}

if (isMainModule(import.meta.url)) {
  try {
    process.stdout.write(d1LocksAlarmChildLine("start"));
    process.stdout.write(d1LocksAlarmChildLine(describeD1LocksAlarmOutcome(runD1LocksAlarmCli(process.argv.slice(2)))));
  } catch (e) {
    // Fail-soft (sai 0), mas com rastro: o stderr vai ao log do filho (#15011).
    process.stderr.write(d1LocksAlarmChildLine(`crash ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`));
  }
}
