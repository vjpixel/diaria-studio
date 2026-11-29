/**
 * scripts/lib/claude-login-expiry.ts (#14435)
 *
 * Data de FIM do login claude.ai do CLI `claude` numa máquina headless (o
 * `300`). O preflight de `claude-auth-method.ts` (#11887) confere o MÉTODO
 * (assinatura × API), não QUANDO o login acaba: em 28/11/2026 um `claude -p`
 * curto no `300` (CLI 2.1.332) imprimiu no stderr
 *
 *   Warning: this sign-in ends between 2026-11-29 and 2026-12-02 (in 1 day at
 *   the earliest). Renewing it does not move those dates. Run claude auth
 *   login before then, or use claude setup-token for unattended jobs.
 *
 * e nada no repo vigiava isso. Duas fontes, as duas sem gastar tokens nem
 * chamar API (#5608):
 *
 *   1. **stderr do `claude -p`** dos runners (`run-nightly-chain.ts`,
 *      `run-scheduled-edicao.ts`): `parseSignInEndsWarning` lê o aviso acima.
 *      É a fonte autoritativa (o próprio CLI diz a janela).
 *   2. **`~/.claude/.credentials.json`** (task diária
 *      `Diaria-Claude-Login-Expiry-Alarm`): `claudeAiOauth.refreshTokenExpiresAt`
 *      (epoch ms). Conferido no `300` em 28/11/2026: o campo valia
 *      2026-12-02T07:07Z, o fim da janela do aviso. O INÍCIO da janela
 *      (2026-11-29) não está no arquivo; `CREDENTIALS_EARLIEST_MARGIN_DAYS`
 *      o estima de forma conservadora (observado: ~3 dias e 7 h antes).
 *      `auth status` não imprime o aviso (conferido no mesmo dia).
 *
 * **Sem segredo.** Do `.credentials.json` só sai o número
 * `refreshTokenExpiresAt`; tokens, escopos e o resto nunca são lidos para
 * fora de `readRefreshTokenExpiresAt`, nem logados. Do stderr só saem as duas
 * datas.
 *
 * A ação que resolve (`claude setup-token` ou `claude auth login` no `300`) é
 * do editor; este módulo só avisa.
 */
import { existsSync, readFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { join } from "node:path";
import {
  alarmIssueStateKey,
  ensureAlarmIssue,
  loadAlarmIssuesState,
  saveAlarmIssuesState,
  saveState,
  type AlarmFinding,
  type AlarmIssueResult,
  type GhRunFn,
} from "./alarm-issues.ts";

export const CLAUDE_LOGIN_EXPIRY_CHECK = "claude-login-expiry";

/** Faltando ≤ isto até o INÍCIO da janela de fim, alarma (#14435). */
export const CLAUDE_LOGIN_WARN_DAYS = 7;

/** Faltando ≤ isto, o título diz "crítico". */
export const CLAUDE_LOGIN_CRITICAL_DAYS = 2;

/**
 * Margem entre `refreshTokenExpiresAt` (fim da janela) e o início estimado da
 * janela, quando só o arquivo de credenciais está disponível. Observado em
 * 28/11/2026: aviso "between 2026-11-29 and 2026-12-02", campo
 * 2026-12-02T07:07Z, ou seja ~3 dias e 7 h. Arredondado para cima.
 */
export const CREDENTIALS_EARLIEST_MARGIN_DAYS = 4;

const DAY_MS = 86_400_000;

/**
 * Frase fixa do aviso do CLI 2.1.332, ANCORADA no início da linha (#14442):
 * antes dela só espaço, códigos ANSI de cor e o `Warning:` opcional. O stderr
 * do review diário carrega o stream-json inteiro (`tee ... >&2` em
 * `hermes/scripts/opus-daily-diff-review.sh`), e um `git diff`/`Read` deste
 * próprio arquivo trazia a frase citada (no docstring acima, dentro de uma
 * linha de evento JSON que começa com `{`, ou de uma linha de diff com ` *`/`+`).
 * Sem âncora, a citação abria P1 falso "login vencido".
 */
export const SIGN_IN_ENDS_PHRASE = /^(?:[ \t]|\x1b\[[0-9;?]*[A-Za-z])*(?:warning:[ \t]*)?this sign-in ends between/im;

const SIGN_IN_ENDS_DATES = /^[^\n]*?this sign-in ends between\s+(\d{4}-\d{2}-\d{2})\s+and\s+(\d{4}-\d{2}-\d{2})/i;

/**
 * Aviso cuja data final já passou há mais que isto é velho (#14442): foi
 * citado de algum lugar (log antigo, doc), não emitido agora pelo CLI, que só
 * avisa ANTES do fim. Ignorado pelo detector dos runners.
 */
export const STALE_SIGN_IN_WARNING_GRACE_MS = 86_400_000;

export interface SignInEndsWarning {
  /** `YYYY-MM-DD`, ou null se a frase veio sem datas legíveis. */
  earliest: string | null;
  latest: string | null;
}

/**
 * Procura o aviso de fim do login num texto (stderr do CLI). `null` = o aviso
 * não está lá. A frase presente com datas num formato novo devolve as datas
 * `null`: o CLI disse que o login acaba, e isso alarma mesmo sem a data.
 * Só conta a frase em linha própria (`SIGN_IN_ENDS_PHRASE`, #14442): citada
 * dentro de um evento stream-json ou de um trecho de código, não é o aviso.
 */
export function parseSignInEndsWarning(text: string | null | undefined): SignInEndsWarning | null {
  if (!text) return null;
  const hit = SIGN_IN_ENDS_PHRASE.exec(text);
  if (!hit) return null;
  // Datas a partir da linha do aviso (podem quebrar para a linha seguinte).
  const m = SIGN_IN_ENDS_DATES.exec(text.slice(hit.index));
  if (!m) return { earliest: null, latest: null };
  const valid = (d: string) => (Number.isFinite(Date.parse(`${d}T00:00:00Z`)) ? d : null);
  return { earliest: valid(m[1]), latest: valid(m[2]) };
}

/**
 * `claudeAiOauth.refreshTokenExpiresAt` do conteúdo de `.credentials.json`.
 * `null` se o JSON não parseia ou o campo não é número finito. Não devolve
 * nem copia nenhum outro campo.
 */
export function readRefreshTokenExpiresAt(raw: string): number | null {
  try {
    const parsed = JSON.parse(raw) as { claudeAiOauth?: { refreshTokenExpiresAt?: unknown } } | null;
    const v = parsed?.claudeAiOauth?.refreshTokenExpiresAt;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/** Caminho do `.credentials.json` que o CLI usa (respeita `CLAUDE_CONFIG_DIR`). */
export function claudeCredentialsPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const dir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
  return join(dir, ".credentials.json");
}

/** Janela de fim do login, em epoch ms. */
export interface LoginEndWindow {
  source: "stderr" | "credentials";
  earliestMs: number | null;
  latestMs: number | null;
}

export function windowFromWarning(w: SignInEndsWarning): LoginEndWindow {
  return {
    source: "stderr",
    earliestMs: w.earliest ? Date.parse(`${w.earliest}T00:00:00Z`) : null,
    // Fim do dia: a data do aviso é a de vencimento, não a hora.
    latestMs: w.latest ? Date.parse(`${w.latest}T23:59:59Z`) : null,
  };
}

export function windowFromCredentials(refreshTokenExpiresAtMs: number): LoginEndWindow {
  return {
    source: "credentials",
    earliestMs: refreshTokenExpiresAtMs - CREDENTIALS_EARLIEST_MARGIN_DAYS * DAY_MS,
    latestMs: refreshTokenExpiresAtMs,
  };
}

/** Nome de host usado no fingerprint e no caminho do estado (só `[A-Za-z0-9_.-]`). */
export function normalizeHost(raw: string = hostname()): string {
  return raw.trim().replace(/[^A-Za-z0-9_.-]/g, "_") || "host";
}

export interface EvaluateLoginExpiryInput {
  /** Janela conhecida; null = não deu para ler (arquivo ausente/ilegível). */
  window: LoginEndWindow | null;
  host: string;
  now: Date;
  /** `CLAUDE_CODE_OAUTH_TOKEN` no ambiente: o CLI usa o token do `setup-token`, não o login interativo. */
  setupTokenInEnv?: boolean;
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Decide o achado. Regras:
 *   - janela do stderr: sempre autoritativa (o CLI só imprime o aviso perto do
 *     fim), alarma se o início estiver a ≤ `CLAUDE_LOGIN_WARN_DAYS` ou ilegível;
 *   - janela do arquivo com `setupTokenInEnv`: nada (o CLI não usa esse login);
 *   - janela do arquivo: mesmo limiar, sobre o início estimado;
 *   - `window: null` sem `setupTokenInEnv`: achado P2 "validade ilegível".
 */
export function evaluateClaudeLoginExpiry(input: EvaluateLoginExpiryInput): AlarmFinding[] {
  const { window, host, now } = input;
  if (input.setupTokenInEnv && window?.source !== "stderr") return [];
  const nowMs = now.getTime();
  const fingerprint = `${CLAUDE_LOGIN_EXPIRY_CHECK}:${host}`;
  const remedy =
    `No \`${host}\`, o editor roda \`claude setup-token\` (token de assinatura para jobs desassistidos; não é API, compatível com #5608, ` +
    "e `CLAUDE_CODE_OAUTH_TOKEN` já é aceito como `subscription` em `scripts/lib/claude-auth-method.ts`) ou `claude auth login`. " +
    "Sem isso, a cadeia noturna, o contínuo do Hermes e a edição agendada param de autenticar quando o login vencer.";
  const footer =
    "Alarme `scripts/claude-login-expiry-alarm.ts` (task `Diaria-Claude-Login-Expiry-Alarm`) e aviso no stderr dos runners (#14435). " +
    "Nenhum token é lido para fora do arquivo nem registrado. A issue fecha quando a validade voltar a passar de " +
    `${CLAUDE_LOGIN_WARN_DAYS} dias.`;

  if (!window) {
    return [{
      check: CLAUDE_LOGIN_EXPIRY_CHECK, fingerprint, family: "estado", labels: ["bug"], priority: "P2",
      title: `Login do Claude no ${host}: validade ilegível`,
      body: `Não foi possível ler \`claudeAiOauth.refreshTokenExpiresAt\` do \`.credentials.json\` do CLI no \`${host}\` ` +
        "(arquivo ausente, ilegível ou sem o campo), e não há `CLAUDE_CODE_OAUTH_TOKEN` no ambiente. " +
        "Conferir com `claude auth status` se o CLI está logado; se o formato do arquivo mudou numa versão nova do CLI, ajustar `readRefreshTokenExpiresAt`.\n\n" +
        `${remedy}\n\n${footer}`,
      contentSignature: "unknown",
    }];
  }

  const { earliestMs, latestMs } = window;
  const remaining = earliestMs === null ? null : earliestMs - nowMs;
  if (remaining !== null && remaining > CLAUDE_LOGIN_WARN_DAYS * DAY_MS) return [];

  const band =
    remaining === null ? "unknown-dates"
    : latestMs !== null && latestMs <= nowMs ? "expired"
    : remaining <= CLAUDE_LOGIN_CRITICAL_DAYS * DAY_MS ? "critical"
    : "warn";
  const range =
    earliestMs !== null && latestMs !== null ? `entre ${isoDay(earliestMs)} e ${isoDay(latestMs)}`
    : latestMs !== null ? `até ${isoDay(latestMs)}`
    : "em data não informada";
  const status =
    band === "expired" ? "login vencido"
    : band === "unknown-dates" ? "o CLI avisa que o login vai acabar"
    : `vence ${range}${band === "critical" ? " (crítico)" : ""}`;
  const origin =
    window.source === "stderr"
      ? "O próprio CLI avisou no stderr de um `claude -p` dos runners (`this sign-in ends between ...`)."
      : `Lido de \`claudeAiOauth.refreshTokenExpiresAt\` no \`.credentials.json\` (fim da janela ${latestMs !== null ? isoDay(latestMs) : "?"}; ` +
        `início estimado ${CREDENTIALS_EARLIEST_MARGIN_DAYS} dias antes, pela margem observada no aviso do CLI em 28/11/2026).`;
  return [{
    check: CLAUDE_LOGIN_EXPIRY_CHECK, fingerprint, family: "estado", labels: ["bug"], priority: "P1",
    title: `Login do Claude no ${host}: ${status}`,
    body: `O login claude.ai do CLI no \`${host}\` ${band === "expired" ? "já venceu" : `acaba ${range}`}. ${origin}\n\n${remedy}\n\n${footer}`,
    contentSignature: band,
  }];
}

/** Caminho do estado de dedup, um por host (o `data/` é compartilhado entre máquinas). */
export function claudeLoginAlarmStatePath(repoRootAbs: string, host: string): string {
  return join(repoRootAbs, "data", `claude-login-expiry-alarm-issues-${host}.json`);
}

export interface RaiseLoginAlarmOptions {
  repoRootAbs: string;
  host?: string;
  run?: GhRunFn;
}

/**
 * Abre/reusa a issue de UM achado sem reconciliar o resto (os runners só
 * levantam; quem fecha é a task diária). Atualiza a entry no estado do host.
 * Nunca lança: falha vira `action: "failed"`.
 */
export function raiseClaudeLoginAlarm(finding: AlarmFinding, opts: RaiseLoginAlarmOptions): AlarmIssueResult {
  try {
    const host = opts.host ?? normalizeHost();
    const statePath = claudeLoginAlarmStatePath(opts.repoRootAbs, host);
    const state = loadAlarmIssuesState(statePath);
    const key = alarmIssueStateKey(finding.check, finding.fingerprint);
    const result = opts.run
      ? ensureAlarmIssue(finding, state[key], opts.repoRootAbs, opts.run)
      : ensureAlarmIssue(finding, state[key], opts.repoRootAbs);
    if (result.issueNumber !== null && result.url !== null && result.action !== "failed") {
      state[key] = {
        issueNumber: result.issueNumber,
        url: result.url,
        missingStreak: 0,
        closedAt: null,
        family: finding.family,
        contentSignature: finding.contentSignature,
      };
      saveAlarmIssuesState(state, statePath);
    }
    return result;
  } catch (e) {
    return { issueNumber: null, url: null, action: "failed", error: (e as Error).message };
  }
}

/**
 * Aviso com data final passada há mais de `STALE_SIGN_IN_WARNING_GRACE_MS`
 * (#14442). Sem data final legível, nunca é velho (alarma, como antes).
 */
export function isStaleSignInWarning(w: SignInEndsWarning, now: Date): boolean {
  const { latestMs } = windowFromWarning(w);
  return latestMs !== null && Number.isFinite(latestMs) && latestMs + STALE_SIGN_IN_WARNING_GRACE_MS < now.getTime();
}

/**
 * Janela do aviso do stderr gravada pelo runner para a task diária (#14454).
 * Runner e task alimentam a MESMA issue (`claude-login-expiry:{host}`); sem
 * isto cada um calculava a faixa de um jeito (data do aviso × arquivo menos
 * `CREDENTIALS_EARLIEST_MARGIN_DAYS`) e, perto da fronteira de 2 dias, um
 * gravava `critical` e o outro `warn`: a assinatura trocava a cada rodada e a
 * issue ganhava comentário 2 vezes por dia, ou a task fechava (com
 * `closeAfterRuns: 1`) a issue que o runner tinha aberto.
 */
export interface StderrWindowRecord {
  earliest: string | null;
  latest: string;
  /** ISO de quando o runner viu o aviso. Informativo. */
  seenAt: string;
}

/** Caminho do registro da janela do stderr, um por host. */
export function claudeLoginStderrWindowPath(repoRootAbs: string, host: string): string {
  return join(repoRootAbs, "data", `claude-login-expiry-stderr-window-${host}.json`);
}

/** Grava o registro. Aviso sem data final legível não é gravado. Nunca lança. */
export function recordStderrWindow(path: string, w: SignInEndsWarning, now: Date): void {
  if (!w.latest) return;
  try {
    const rec: StderrWindowRecord = { earliest: w.earliest, latest: w.latest, seenAt: now.toISOString() };
    saveState(rec, path);
  } catch { /* best-effort: sem o registro a task cai no arquivo de credenciais */ }
}

/** Lê o registro. `null` = ausente, ilegível ou sem data final válida. */
export function readStderrWindowRecord(path: string): SignInEndsWarning | null {
  if (!existsSync(path)) return null;
  try {
    const rec = JSON.parse(readFileSync(path, "utf8")) as Partial<StderrWindowRecord> | null;
    const ok = (d: unknown): d is string =>
      typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(`${d}T00:00:00Z`));
    if (!rec || !ok(rec.latest)) return null;
    return { earliest: ok(rec.earliest) ? rec.earliest : null, latest: rec.latest };
  } catch {
    return null;
  }
}

/**
 * Janela que a task diária usa (#14454). O aviso do stderr gravado pelo
 * runner vence o arquivo de credenciais, para os dois calcularem a mesma
 * faixa, enquanto:
 *   - não estiver velho (`isStaleSignInWarning`);
 *   - o arquivo não indicar login renovado: `refreshTokenExpiresAt` mais de 1
 *     dia depois do fim da janela do aviso quer dizer `claude auth login` novo,
 *     e o registro é de antes dele;
 *   - não houver `CLAUDE_CODE_OAUTH_TOKEN` no ambiente: com o token do
 *     `setup-token` o login interativo deixa de importar, e um registro antigo
 *     manteria o alarme aberto até vencer. O runner segue alarmando pelo
 *     stderr ao vivo, se o CLI continuar avisando.
 */
export function loginWindowForDailyTask(input: {
  credentials: LoginEndWindow | null;
  stderrRecord: SignInEndsWarning | null;
  setupTokenInEnv?: boolean;
  now: Date;
}): LoginEndWindow | null {
  const { credentials, stderrRecord, now } = input;
  if (input.setupTokenInEnv || !stderrRecord || isStaleSignInWarning(stderrRecord, now)) return credentials;
  const fromStderr = windowFromWarning(stderrRecord);
  if (fromStderr.latestMs === null || !Number.isFinite(fromStderr.latestMs)) return credentials;
  const renewed = credentials?.latestMs != null && credentials.latestMs > fromStderr.latestMs + DAY_MS;
  return renewed ? credentials : fromStderr;
}

export interface HandleStderrDeps {
  repoRootAbs: string;
  host?: string;
  now?: Date;
  /** Warn no run-log (`data/run-log.jsonl`). */
  logWarn: (message: string, details: Record<string, unknown>) => void;
  /** Default `raiseClaudeLoginAlarm`. */
  raise?: (finding: AlarmFinding) => AlarmIssueResult;
  /** Default `recordStderrWindow` em `claudeLoginStderrWindowPath` (#14454). */
  recordWindow?: (w: SignInEndsWarning, now: Date) => void;
}

/**
 * Ponto único dos runners: procura o aviso no stderr do `claude -p`; achou,
 * grava warn no run-log e levanta o alarme (se a janela cair no limiar).
 * Devolve a linha para o log do runner, ou null se não havia aviso. Nunca
 * lança.
 */
export function handleClaudeSignInStderr(stderr: string | null | undefined, deps: HandleStderrDeps): string | null {
  try {
    const warning = parseSignInEndsWarning(stderr);
    if (!warning) return null;
    const now = deps.now ?? new Date();
    if (isStaleSignInWarning(warning, now)) return null;
    const host = deps.host ?? normalizeHost();
    try {
      (deps.recordWindow ?? ((w: SignInEndsWarning, n: Date) => recordStderrWindow(claudeLoginStderrWindowPath(deps.repoRootAbs, host), w, n)))(warning, now);
    } catch { /* o registro nunca derruba o runner */ }
    const findings = evaluateClaudeLoginExpiry({ window: windowFromWarning(warning), host, now });
    const range = `${warning.earliest ?? "?"}..${warning.latest ?? "?"}`;
    let alarm = "fora do limiar";
    if (findings.length > 0) {
      const raise = deps.raise ?? ((f: AlarmFinding) => raiseClaudeLoginAlarm(f, { repoRootAbs: deps.repoRootAbs, host }));
      const r = raise(findings[0]);
      alarm = r.issueNumber !== null ? `issue #${r.issueNumber} (${r.action})` : `falhou (${r.action})`;
    }
    const message = `claude: AVISO — o login claude.ai acaba entre ${range} (stderr do CLI); alarme ${alarm}. Ação do editor: claude setup-token ou claude auth login (#14435)`;
    try {
      deps.logWarn(message, { earliest: warning.earliest, latest: warning.latest, host, alarm });
    } catch { /* logging nunca derruba o runner */ }
    return message;
  } catch {
    return null;
  }
}

/** Lê a janela do arquivo de credenciais (I/O). `null` = ausente/ilegível. */
export function readCredentialsWindow(path: string): LoginEndWindow | null {
  if (!existsSync(path)) return null;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const ms = readRefreshTokenExpiresAt(raw);
  return ms === null ? null : windowFromCredentials(ms);
}
