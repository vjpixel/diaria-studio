#!/usr/bin/env node
/**
 * scripts/route-marker-staleness-alarm.ts (#7270 Parte 2, #7288 Parte B)
 *
 * Task semanal (Parte 2 do #7270 + Parte B do #7288 — mesmo alarme, ver
 * docblock de `scripts/lib/route-marker-staleness.ts` pro porquê de ser um
 * só): lista TODAS as issues abertas via `gh issue list`, avalia cada uma
 * contra as 5 categorias de achado do módulo puro, e envia 1 e-mail-digest
 * ao editor quando há pelo menos 1 achado. **Nunca remove label, nunca
 * reroteia** — só avisa, mesma disciplina de `on-hold-vencimento-alarm.ts`
 * (#5317): "revisar é decisão de quem tem contexto".
 *
 * Uso:
 *   npx tsx scripts/route-marker-staleness-alarm.ts               # avalia + alarma se necessário
 *   npx tsx scripts/route-marker-staleness-alarm.ts --dry-run      # avalia + imprime, NÃO envia e-mail
 *   npx tsx scripts/route-marker-staleness-alarm.ts --to email@x   # override do destinatário
 *
 * Sem estado/idempotência LOCAL — mesmo racional de
 * `on-hold-vencimento-alarm.ts`: um achado pendente continua pendente até
 * o editor agir. **#7960:** a dedup passou a viver no GitHub via
 * `notifyEditor`/`ensureAlarmIssue` — o fingerprint é derivado do CONJUNTO
 * de achados (issue+categoria), então o mesmo conjunto reusa a issue
 * aberta e um conjunto novo abre/atualiza.
 *
 * **#10062:** "sem estado local" não significa "nunca fecha". O script FECHA
 * a própria issue de alarme (`closeSupersededAlarmIssues`) quando a rodada
 * não tem achado nenhum, ou quando o conjunto de achados mudou (a issue do
 * conjunto antigo é fechada e a do conjunto novo abre/atualiza).
 *
 * **#16399:** com cobertura parcial também fecha, sem perder achado: o que
 * estava numa issue aberta e não pôde ser relido (a consulta daquela issue
 * voltou `"UNKNOWN"`) é levado para a nova. Se a listagem das issues abertas
 * falhar, nada é fechado em cobertura parcial.
 *
 * Env: `gh` autenticado + `~/.config/diaria/.credentials.json` com `gmail.send` (só
 * necessário pra ENVIAR, sob `email_policy: "legacy"`).
 *
 * @see scripts/lib/route-marker-staleness.ts (lógica pura)
 * @see scripts/on-hold-vencimento-alarm.ts (mesmo padrão de CLI/e-mail)
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import { notifyEditor, type NotifyEditorDeps } from "./lib/editor-notify.ts";
import {
  closeSupersededAlarmIssues,
  listOpenAlarmIssuesForCheck,
  defaultAlarmGhRun,
  type GhRunFn,
} from "./lib/alarm-issues.ts";
import { spawnGhSync, GH_SPAWN_TIMEOUT_MS, type GhSpawnResult } from "./lib/shared/gh-run.ts";
import { trustedCommentBodies } from "./lib/trusted-comment-author.ts";
import {
  findRouteMarkerStaleness,
  describeConsultorCoverage,
  type RouteMarkerFinding,
  type RouteMarkerStalenessConsultor,
  type RouteMarkerStalenessIssueInput,
  type IssueLookupState,
  type ConsultorCoverage,
} from "./lib/route-marker-staleness.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[route-marker-staleness-alarm]";
const CHECK = "route-marker-staleness-alarm";

/** #10062 — fecha a(s) issue(s) deste alarme que não descrevem mais o
 * estado atual (`null` = nenhum achado). Mesmo defeito do
 * `on-hold-vencimento-alarm.ts` (#9555): o caminho "nenhum achado" dava
 * `return` sem tocar o GitHub e um conjunto novo abria issue nova sem fechar
 * a anterior. */
function closeSuperseded(
  fingerprint: string | null,
  cwd: string,
  run: GhRunFn,
  currentIssueNumber?: number | null,
): void {
  const res = closeSupersededAlarmIssues(CHECK, fingerprint, cwd, run, currentIssueNumber);
  if (!res.listed) {
    console.warn(`${LOG_PREFIX} não foi possível listar issues de alarme abertas — fechamento automático adiado.`);
    return;
  }
  for (const n of res.closed) console.log(`${LOG_PREFIX} issue #${n} fechada (superada).`);
  for (const n of res.failed) console.error(`${LOG_PREFIX} falha ao fechar #${n} — retry na próxima execução.`);
}

interface GhIssueListEntry {
  number: number;
  labels?: Array<{ name?: string }>;
  body: string | null;
  state?: string;
  comments?: Array<{ body?: string; authorAssociation?: string }>;
  url?: string;
  title?: string;
}

interface FetchedIssue extends RouteMarkerStalenessIssueInput {
  url: string;
  title: string;
}

/** Pure: converte o stdout de `gh issue list --json ...,comments,...` nas
 * entradas avaliadas pelo módulo puro. `null` em JSON inválido.
 *
 * #9775: `comments` só carrega corpos de autor CONFIÁVEL
 * (`trustedCommentBodies`, #9632) — o repo é público, e um marcador
 * `bloqueio-execucao`/de rota postado por conta externa como comentário
 * mais recente faria o alarme sumir ou disparar falso. Exportado pra teste. */
export function parseOpenIssuesForStaleness(stdout: string): FetchedIssue[] | null {
  try {
    const entries = JSON.parse(stdout) as GhIssueListEntry[];
    return entries.map((e) => ({
      number: e.number,
      labels: (e.labels ?? []).map((l) => l.name ?? "").filter((n) => n.length > 0),
      body: e.body ?? "",
      state: (e.state ?? "OPEN").toUpperCase() === "CLOSED" ? "CLOSED" : "OPEN",
      comments: trustedCommentBodies(e.comments) ?? [],
      url: e.url ?? "",
      title: e.title ?? "",
    }));
  } catch {
    return null;
  }
}

/** #15553 — tentativas por chamada ao `gh` (1 + 2 retries). */
export const GH_RETRY_ATTEMPTS = 3;

/** #15553 — teto da listagem. O default de `spawnGhSync` (10s) é curto pra
 * `gh issue list` de ~300 issues com `body` e `comments`: quando o GraphQL
 * demora, o processo é morto (`status: null`, stderr vazio) e a unit cai
 * com "'gh issue list' falhou". 60s por tentativa mantém o teto finito. */
export const LIST_GH_TIMEOUT_MS = 60_000;

/** Linhas do stderr do `gh` levadas ao log quando a chamada falha. */
const STDERR_LOG_LINES = 5;

type GhSpawnFn = (args: string[], cwd: string, timeoutMs?: number) => GhSpawnResult;

/** Dependências injetáveis do retry (#15553) — produção usa os defaults;
 * o teste injeta `spawn` falhando N vezes e `sleep` que não dorme. */
export interface GhRetryDeps {
  spawn?: GhSpawnFn;
  sleep?: (ms: number) => void;
  attempts?: number;
  /** Espera antes da tentativa `attempt + 1` (attempt começa em 1). */
  backoffMs?: (attempt: number) => number;
  log?: (msg: string) => void;
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const defaultBackoffMs = (attempt: number): number => 2_000 * attempt;

/** Falha que repetir não resolve: a issue/PR citada não existe, ou a saída
 * passou do `maxBuffer` (#16210: o mesmo backlog estoura de novo). */
function isPermanentGhFailure(res: GhSpawnResult): boolean {
  if (res.errorCode === "ENOBUFS") return true;
  return /could not resolve to an? (issue|pull ?request)/i.test(res.stderr);
}

/** Pure: resume uma falha do `gh` pro log — status (ou morte por
 * `ENOBUFS`, timeout ou sinal) e as primeiras linhas do stderr. Exportado pra teste. */
export function describeGhFailure(res: GhSpawnResult, timeoutMs: number | undefined): string {
  const status =
    res.errorCode === "ENOBUFS"
      ? "processo morto (ENOBUFS: stdout acima do limite de maxBuffer)"
      : res.status === null
        ? `processo morto (timeout de ${timeoutMs ?? "?"}ms ou sinal)`
        : `exit ${res.status}`;
  const stderrLines = res.stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, STDERR_LOG_LINES);
  return stderrLines.length > 0 ? `${status}; stderr: ${stderrLines.join(" | ")}` : `${status}; stderr vazio`;
}

/** #15553 — `spawnGhSync` com até `attempts` tentativas e backoff entre
 * elas. Devolve o resultado da última tentativa (sucesso ou a última
 * falha) e quantas tentativas foram feitas. Exportado pra teste. */
export function spawnGhWithRetry(
  args: string[],
  cwd: string,
  timeoutMs: number | undefined,
  deps: GhRetryDeps = {},
): { result: GhSpawnResult; attempts: number } {
  const spawn = deps.spawn ?? spawnGhSync;
  const sleep = deps.sleep ?? sleepSync;
  const attempts = Math.max(1, deps.attempts ?? GH_RETRY_ATTEMPTS);
  const backoffMs = deps.backoffMs ?? defaultBackoffMs;
  let result: GhSpawnResult = { status: null, stdout: "", stderr: "" };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    result = spawn(args, cwd, timeoutMs);
    if (result.status === 0) return { result, attempts: attempt };
    if (isPermanentGhFailure(result) || attempt === attempts) return { result, attempts: attempt };
    sleep(backoffMs(attempt));
  }
  return { result, attempts };
}

/** Lista TODAS as issues abertas (labels/body/state/comments/url/title) via
 * `gh issue list`, com retry (#15553). `null` em falha do `gh` depois das
 * tentativas (o motivo, com o stderr, vai pro `log`) — caller nunca inventa
 * achado a partir de um `gh` que não respondeu. */
export function listOpenIssuesForStaleness(cwd: string = ROOT, deps: GhRetryDeps = {}): FetchedIssue[] | null {
  const log = deps.log ?? ((m: string) => console.error(m));
  const { result, attempts } = spawnGhWithRetry(
    ["issue", "list", "--state", "open", "--json", "number,labels,body,state,comments,url,title", "--limit", "300"],
    cwd,
    LIST_GH_TIMEOUT_MS,
    deps,
  );
  if (result.status !== 0) {
    log(`${LOG_PREFIX} 'gh issue list' falhou após ${attempts} tentativa(s): ${describeGhFailure(result, LIST_GH_TIMEOUT_MS)}`);
    return null;
  }
  const parsed = parseOpenIssuesForStaleness(result.stdout);
  if (parsed === null) log(`${LOG_PREFIX} 'gh issue list' respondeu JSON inválido (${result.stdout.length} bytes).`);
  return parsed;
}

/** Consultor real — memoiza `gh issue view --json state,url` por issue (várias
 * categorias podem consultar a MESMA issue citada — ex: 2 issues `agendada`
 * citando a mesma dependência já fechada). Fail-soft: qualquer falha vira
 * `"UNKNOWN"`, nunca lança.
 *
 * #7316 review — instrumenta cobertura (`ConsultorCoverage`, contadores de
 * issues DISTINTAS consultadas/`"UNKNOWN"`) em vez de engolir a falha em
 * silêncio: o `caller` (`main()`) usa isso pra logar sempre e, quando a
 * fração de `"UNKNOWN"` é alta, tratar o resultado como varredura PARCIAL
 * — ver `describeConsultorCoverage`.
 *
 * #15553 — cada consulta passa por `spawnGhWithRetry` (falha transitória do
 * GitHub deixava 29% a 43% das consultas em `"UNKNOWN"`), e a falha que
 * sobra depois das tentativas é logada com o stderr. Exportado pra teste. */
export function buildRealConsultor(
  cwd: string,
  deps: GhRetryDeps = {},
): { consultor: RouteMarkerStalenessConsultor; coverage: ConsultorCoverage } {
  const log = deps.log ?? ((m: string) => console.warn(m));
  const cache = new Map<number, IssueLookupState>();
  const coverage: ConsultorCoverage = { queried: 0, unknown: 0 };
  // #17222 — `gh issue view` também responde por PR; a `url` (`/pull/N`) é o
  // que separa as duas.
  const pullRequests = new Set<number>();
  const consultor: RouteMarkerStalenessConsultor = {
    getIssueState(issueNumber: number): IssueLookupState {
      const cached = cache.get(issueNumber);
      if (cached) return cached;
      coverage.queried++;
      const { result: res, attempts } = spawnGhWithRetry(
        ["issue", "view", String(issueNumber), "--json", "state,url"],
        cwd,
        GH_SPAWN_TIMEOUT_MS,
        deps,
      );
      let value: IssueLookupState = "UNKNOWN";
      if (res.status === 0 && res.stdout) {
        try {
          const parsed = JSON.parse(res.stdout) as { state?: string; url?: string };
          if (/\/pull\/\d+$/.test(parsed.url ?? "")) pullRequests.add(issueNumber);
          const state = (parsed.state ?? "").toUpperCase();
          if (state === "OPEN" || state === "CLOSED") value = state;
          // #16226: o número citado pode ser de uma PR, e `gh issue view`
          // responde `MERGED` — terminal como `CLOSED`, não é falha do gh.
          else if (state === "MERGED") value = "CLOSED";
          // #16399: resposta com exit 0 e estado inesperado virava UNKNOWN sem
          // nenhuma linha no log (foi o que escondeu o caso MERGED).
          else log(`${LOG_PREFIX} 'gh issue view ${issueNumber}' devolveu estado inesperado: ${res.stdout.slice(0, 200)}`);
        } catch {
          log(`${LOG_PREFIX} 'gh issue view ${issueNumber}' respondeu JSON inválido.`);
          value = "UNKNOWN";
        }
      } else {
        log(`${LOG_PREFIX} 'gh issue view ${issueNumber}' falhou após ${attempts} tentativa(s): ${describeGhFailure(res, GH_SPAWN_TIMEOUT_MS)}`);
      }
      if (value === "UNKNOWN") coverage.unknown++;
      cache.set(issueNumber, value);
      return value;
    },
    isPullRequest(issueNumber: number): boolean {
      consultor.getIssueState(issueNumber);
      return pullRequests.has(issueNumber);
    },
  };
  return { consultor, coverage };
}

const CATEGORY_LABEL: Record<RouteMarkerFinding["category"], string> = {
  "bloqueada-sem-marcador": "bloqueada SEM marcador bloqueio-execucao (#7270)",
  "bloqueada-depends-on-fechada": "bloqueada por dependência já fechada — reconcile-issue-dependencies.ts está atrasado?",
  "bloqueada-externa-sem-atualizacao": "bloqueada por condição externa sem atualização recente",
  "agendada-motivo-cita-issue-fechada": "agendada cuja razão cita issue já fechada (#7288)",
  "agendada-renovada-multiplas-vezes": "agendada renovada múltiplas vezes — provável estacionamento (#7288)",
};

/** Pure: monta assunto + corpo do e-mail-digest. Exportado pra teste.
 * `coverageNote` (#7316 review) — quando não-nula, vira um bloco de aviso
 * NO TOPO do e-mail e no assunto (prefixo "[PARCIAL]") — a varredura não
 * pôde confirmar cobertura completa nas 2 categorias que dependem de
 * `consultor.getIssueState` (ver `describeConsultorCoverage`). */
export function buildRouteMarkerStalenessEmail(
  findings: readonly RouteMarkerFinding[],
  issuesByNumber: ReadonlyMap<number, { url: string; title: string }>,
  coverageNote?: string | null,
): { subject: string; body: string } {
  const partialPrefix = coverageNote ? "[PARCIAL] " : "";
  const subject = `⚠️ ${partialPrefix}${findings.length} issue(ns) com marcador de roteamento desatualizado`;
  const lines: string[] = [
    "As issues abaixo têm um marcador de bloqueio/agendamento (route-issue.ts)",
    "que precisa de revisão — o alarme só REPORTA, nunca remove label nem",
    "reroteia sozinho (#7270/#7288). Decidir o que fazer é sempre do editor.",
    "",
  ];
  if (coverageNote) {
    lines.push(`⚠️ COBERTURA: ${coverageNote}`, "");
  }
  for (const f of findings) {
    const meta = issuesByNumber.get(f.number);
    lines.push(`#${f.number}${meta?.title ? ` — ${meta.title}` : ""} (${CATEGORY_LABEL[f.category]})`);
    lines.push(`  ${f.detail}`);
    if (meta?.url) lines.push(`  ${meta.url}`);
  }
  if (findings.length === 0) {
    lines.push("(nenhum achado nas categorias que não dependem do consultor degradado — ver aviso de cobertura acima.)");
  }
  return { subject, body: lines.join("\n") };
}

/** Issues cuja avaliação dependeu de alguma consulta `"UNKNOWN"` — o que
 * não está nos achados delas pode só não ter sido visto. Roda o módulo puro
 * issue a issue (o consultor real memoiza, não há chamada nova). */
export function findUnverifiedIssueNumbers(
  issues: readonly RouteMarkerStalenessIssueInput[],
  consultor: RouteMarkerStalenessConsultor,
  now: Date,
): Set<number> {
  const unverified = new Set<number>();
  for (const issue of issues) {
    findRouteMarkerStaleness(
      [issue],
      {
        getIssueState(n: number): IssueLookupState {
          const state = consultor.getIssueState(n);
          if (state === "UNKNOWN") unverified.add(issue.number);
          return state;
        },
        isPullRequest: (n: number) => consultor.isPullRequest?.(n) ?? false,
      },
      now,
    );
  }
  return unverified;
}

/** Categorias que consultam o GitHub — só elas podem ficar sem releitura. */
const CONSULTOR_CATEGORIES: ReadonlySet<RouteMarkerFinding["category"]> = new Set([
  "bloqueada-depends-on-fechada",
  "agendada-motivo-cita-issue-fechada",
]);

const CARRIED_NOTE = " [não reconferido: consulta ao GitHub falhou; herdado da #";

/** Pure: achados das issues de alarme abertas que esta execução não pôde
 * reconferir (#16399). Quando a mesma chave está em mais de uma, vale a
 * issue mais nova. Exportado pra teste. */
export function carryOverUnverifiedFindings(
  previous: readonly { number: number; fingerprint: string; body: string }[],
  current: readonly RouteMarkerFinding[],
  unverified: ReadonlySet<number>,
): RouteMarkerFinding[] {
  const seen = new Set(current.map((f) => `${f.number}:${f.category}`));
  const carried: RouteMarkerFinding[] = [];
  for (const issue of [...previous].sort((a, b) => b.number - a.number)) {
    const lines = issue.body.split(/\r?\n/);
    for (const key of issue.fingerprint.split(",")) {
      const match = key.match(/^(\d+):([a-z-]+)$/);
      if (!match || seen.has(key)) continue;
      const number = Number(match[1]);
      const category = match[2] as RouteMarkerFinding["category"];
      if (!CONSULTOR_CATEGORIES.has(category) || !unverified.has(number)) continue;
      seen.add(key);
      const header = lines.findIndex((l) => l.startsWith(`#${number} `) && l.endsWith(`(${CATEGORY_LABEL[category]})`));
      const old = header === -1 ? "" : (lines[header + 1] ?? "").trim();
      // Já herdado antes: mantém a nota original (aponta pra primeira origem).
      const detail = old.includes(CARRIED_NOTE)
        ? old
        : `${old || CATEGORY_LABEL[category]}${CARRIED_NOTE}${issue.number}]`;
      carried.push({ number, category, detail });
    }
  }
  return carried;
}

export interface ReportDeps {
  issues: readonly FetchedIssue[];
  consultor: RouteMarkerStalenessConsultor;
  coverage: ConsultorCoverage;
  now: Date;
  dryRun?: boolean;
  emailTo?: string;
  cwd?: string;
  /** `gh` das issues de alarme (produção: `defaultAlarmGhRun`). */
  ghRun?: GhRunFn;
  notify?: NotifyEditorDeps;
}

/** Avalia os achados, registra o alarme e fecha as issues superadas. */
export async function reportRouteMarkerStaleness(deps: ReportDeps): Promise<void> {
  const { issues, consultor, coverage, now, dryRun: isDryRun = false, cwd = ROOT } = deps;
  const ghRun = deps.ghRun ?? defaultAlarmGhRun;
  const current = findRouteMarkerStaleness(issues, consultor, now);
  console.log(`${LOG_PREFIX} issues abertas: ${issues.length}, achados: ${current.length}`);
  // #7316 review — SEMPRE loga a cobertura do consultor (0 falhas inclusive
  // — "consultas: N, UNKNOWN: 0" é o estado feliz, não silêncio) em vez de
  // só saber disso quando algo dá errado o bastante pra chamar atenção.
  console.log(`${LOG_PREFIX} consultas de estado ao GitHub (depends_on/#N citado): ${coverage.queried}, UNKNOWN (gh falhou): ${coverage.unknown}`);

  const coverageInfo = describeConsultorCoverage(coverage);
  if (coverageInfo) {
    console.warn(`${LOG_PREFIX} ${coverageInfo.message}`);
  }

  // #16399 — com cobertura parcial, lê as issues abertas ANTES de fechar
  // qualquer uma, pra levar adiante o que não pôde ser relido.
  let carried: RouteMarkerFinding[] = [];
  let canClose = true;
  if (coverageInfo) {
    const previous = listOpenAlarmIssuesForCheck(CHECK, cwd, ghRun);
    if (previous === null) {
      canClose = false;
      console.warn(`${LOG_PREFIX} cobertura incompleta e não foi possível listar as issues de alarme abertas — nenhuma será fechada.`);
    } else {
      carried = carryOverUnverifiedFindings(previous, current, findUnverifiedIssueNumbers(issues, consultor, now));
      if (carried.length > 0) console.log(`${LOG_PREFIX} achados herdados sem reconferência: ${carried.length}`);
    }
  }
  const findings = [...current, ...carried].sort((a, b) => a.number - b.number || a.category.localeCompare(b.category));

  // #7316 review — o defeito original: 0 achados com consultor degradado
  // reportava "tudo limpo" indistinguível de um estado genuinamente limpo.
  // Agora só sai em silêncio quando a cobertura não tem NENHUM problema —
  // achado normal (>0) sempre email; achado zero + cobertura degradada
  // (severa) TAMBÉM email, com o aviso de varredura parcial; achado zero +
  // sem degradação (ou degradação leve, abaixo do limiar) segue silencioso
  // — sinal isolado de rede não deveria virar e-mail toda semana.
  const mustReport = findings.length > 0 || coverageInfo?.severe === true;
  if (!mustReport) {
    console.log(`${LOG_PREFIX} nenhum achado — todos os marcadores de roteamento estão em dia.`);
    if (isDryRun) {
      console.log(`${LOG_PREFIX} --dry-run: fecharia a(s) issue(s) abertas deste alarme — gh NÃO chamado.`);
    } else if (canClose) {
      closeSuperseded(null, cwd, ghRun);
    }
    return;
  }

  const issuesByNumber = new Map(issues.map((i) => [i.number, { url: i.url, title: i.title }]));
  const { subject, body } = buildRouteMarkerStalenessEmail(
    findings,
    issuesByNumber,
    coverageInfo?.severe ? coverageInfo.message : null,
  );
  if (isDryRun) {
    console.log(`${LOG_PREFIX} --dry-run: registraria alarme:\n--- subject ---\n${subject}\n--- body ---\n${body}`);
    return;
  }
  // #7960: migrado de sendGmailMessage direto pro portão notifyEditor —
  // severidade "acao", issue sem e-mail sob `email_policy: "urgent_only"`.
  // Fingerprint DERIVADO do conjunto de achados (não uma string fixa) —
  // este alarme documentava resend-toda-semana como intencional (sem
  // idempotência local); um fingerprint estático faria `ensureAlarmIssue`
  // reusar a MESMA issue pra sempre sem nunca atualizar o corpo quando o
  // conjunto de marcadores stale mudar (achado do self-review do #7965).
  // Cobertura degradada com 0 achados (mustReport via coverageInfo.severe)
  // ainda precisa de um fingerprint não-vazio — cai no literal abaixo.
  const fingerprint =
    findings.length > 0 ? findings.map((f) => `${f.number}:${f.category}`).sort().join(",") : "cobertura-degradada";
  const result = await notifyEditor(
    { check: CHECK, fingerprint, severity: "acao", subject, body },
    { ghRun, ...deps.notify, cwd, emailTo: deps.emailTo },
  );
  if (result.issue?.action === "failed") {
    throw new Error(`ensureAlarmIssue falhou: ${result.issue.error}`);
  }
  console.log(`${LOG_PREFIX} alarme registrado (issue #${result.issue?.issueNumber ?? "?"}, ${findings.length} achado(s)).`);
  // Conjunto mudou: fecha a issue do conjunto anterior (#16399: também em
  // cobertura parcial, porque o não reconferido já está na nova).
  if (canClose) closeSuperseded(fingerprint, cwd, ghRun, result.issue?.issueNumber);
}

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/route-marker-staleness-alarm.ts",
  booleans: ["dry-run"],
  values: ["to"],
};

async function main(): Promise<void> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv(ROOT);
  const argv = process.argv.slice(2);
  const isDryRun = hasFlag(argv, "dry-run");
  const toOverride = getArg(argv, "to");

  const issues = listOpenIssuesForStaleness();
  if (issues === null) {
    // #15553: o motivo (status + stderr do gh) já foi logado por
    // `listOpenIssuesForStaleness`; a dica fixa de `gh auth status` saiu.
    console.error(`${LOG_PREFIX} sem a lista de issues abertas — não avalia, não alarma.`);
    process.exit(1);
  }

  const { consultor, coverage } = buildRealConsultor(ROOT);
  await reportRouteMarkerStaleness({ issues, consultor, coverage, now: new Date(), dryRun: isDryRun, emailTo: toOverride });
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exit(1);
  });
}
