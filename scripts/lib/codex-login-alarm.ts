/**
 * scripts/lib/codex-login-alarm.ts (#17286)
 *
 * Login recusado de um provedor que o projeto usa sem ninguém olhando: o
 * Codex CLI (`~/.codex/auth.json`, imagens, carrossel e monitor GEO) e, no
 * monitor GEO, qualquer provedor com a rodada inteira em erro de
 * autenticação.
 *
 * Três sinais, e só dois mudam o estado:
 *   - `refused`    — o provedor recusou o login: avisa o editor UMA vez por queda;
 *   - `ok`         — uma chamada real respondeu: desarma (fecha a issue);
 *   - `unverified` — rede, timeout, limite de uso, CLI ausente: não avisa e
 *                    nunca desarma.
 *
 * O aviso é `notifyEditor` com severidade `urgente` (issue + e-mail). O
 * `forceEmail` existe porque, na 2ª queda, a issue volta `reopened` e a
 * política `urgent_only` só manda e-mail em `created`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { closeAlarmIssue, type GhRunFn } from "./alarm-issues.ts";
import { notifyEditor, type NotifyEditorDeps, type NotifyEditorResult, type NotifyEditorFinding } from "./editor-notify.ts";
import {
  classifyCodexFailure,
  defaultCodexRunner,
  parseCodexExecJsonl,
  type CodexRunner,
  type CodexRunResult,
} from "./geo-codex-provider.ts";

export const CODEX_LOGIN_CHECK = "codex-login";
/** Sondas seguidas sem veredito antes de a task sair 1 (sweep de units `failed`). */
export const UNVERIFIED_STREAK_LIMIT = 3;
export const CODEX_LOGIN_PROBE_TIMEOUT_MS = 180_000;

export type AuthSignal = "refused" | "ok" | "unverified";

export interface LoginProbe {
  status: AuthSignal;
  /** Trecho redigido da falha; vazio em `ok`. */
  detail: string;
}

/** A issue é pública: tira tokens, ids longos e e-mails do texto do CLI. */
export function redactFailureDetail(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
    .replace(/[A-Za-z0-9_\-.]{24,}/g, "<redigido>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(-300);
}

/** Recusa dita pelo servidor ou pelo CLI: vale mesmo com ruído de rede junto. */
const DEFINITIVE_REFUSAL_RE =
  /already (?:been )?used|\b401\b|unauthorized|not logged in|log ?in again|sign ?in again|codex login|token[\s\S]{0,40}(?:revoked|invalidated)|(?:api key|chatgpt) login is disabled/i;

const NETWORK_RE =
  /error sending request|stream disconnected|timed? ?out|connection (?:refused|reset|closed|error)|dns|network|ENOTFOUND|ECONN|EAI_AGAIN|\b50[234]\b/i;

const MODEL_UNAVAILABLE_RE = /model_not_found/i;

/**
 * Pure: veredito de uma chamada mínima do `codex exec --json`.
 *
 * Um `model_not_found` nos eventos diz que o servidor aceitou o login e
 * recusou o modelo: o stderr vira ruído, e só outro evento de erro com recusa
 * de login conta como `refused` (#17986).
 */
export function classifyLoginProbe(r: CodexRunResult): LoginProbe {
  if (r.error) {
    const why = r.error.code === "ETIMEDOUT" ? "timeout" : `falha ao iniciar o codex (${r.error.code ?? "?"})`;
    return { status: "unverified", detail: why };
  }
  const events = parseCodexExecJsonl(r.stdout);
  if (r.status === 0 && events.agentMessages.length > 0) return { status: "ok", detail: "" };
  const modelErrors = events.errors.filter((e) => MODEL_UNAVAILABLE_RE.test(e));
  const failure = (
    modelErrors.length
      ? events.errors.filter((e) => !MODEL_UNAVAILABLE_RE.test(e))
      : [...events.errors, String(r.stderr || "")]
  ).join("\n");
  const detail = redactFailureDetail(events.errors.join(" | ") || String(r.stderr || "")) || `exit ${r.status}, sem resposta`;
  // Saída 0 sem resposta não é recusa nem prova de login.
  if (r.status === 0) return { status: "unverified", detail };
  const kind = classifyCodexFailure(failure);
  const refused = kind === "auth" && (DEFINITIVE_REFUSAL_RE.test(failure) || !NETWORK_RE.test(failure));
  return { status: refused ? "refused" : "unverified", detail };
}

export function buildCodexProbeArgs(workDir: string): string[] {
  return [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--sandbox",
    "read-only",
    "-C",
    workDir,
    "-c",
    'forced_login_method="chatgpt"',
    "-c",
    "project_doc_max_bytes=0",
    "-c",
    'model_reasoning_effort="low"',
    "-",
  ];
}

/** Chamada REAL mínima: `codex login status` diz "Logged in" com o token morto. Nunca lança. */
export async function probeCodexLogin(
  run: CodexRunner = defaultCodexRunner,
  timeoutMs: number = CODEX_LOGIN_PROBE_TIMEOUT_MS,
): Promise<LoginProbe> {
  let workDir: string | undefined;
  try {
    workDir = mkdtempSync(join(tmpdir(), "codex-login-probe-"));
    return classifyLoginProbe(await run(buildCodexProbeArgs(workDir), "Responda apenas: OK", workDir, timeoutMs));
  } catch (e) {
    return { status: "unverified", detail: redactFailureDetail(e instanceof Error ? e.message : String(e)) };
  } finally {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }
}

export interface AuthDropState {
  down: boolean;
  /** `true` quando o e-mail desta queda já saiu. */
  notified: boolean;
  down_since: string | null;
  /** Mantida depois de fechada, para a próxima queda reabrir a mesma issue. */
  issue: { issueNumber: number; url: string; closedAt: string | null } | null;
  unverified_streak: number;
}

const EMPTY_STATE: AuthDropState = { down: false, notified: false, down_since: null, issue: null, unverified_streak: 0 };

export function readAuthDropState(path: string): AuthDropState {
  if (!existsSync(path)) return { ...EMPTY_STATE };
  try {
    return { ...EMPTY_STATE, ...(JSON.parse(readFileSync(path, "utf8")) as Partial<AuthDropState>) };
  } catch {
    // Ilegível vira vazio: o pior caso é aviso repetido, nunca suprimido.
    return { ...EMPTY_STATE };
  }
}

function writeAuthDropState(path: string, state: AuthDropState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, `${JSON.stringify(state, null, 2)}\n`);
}

export interface AuthDropTarget {
  check: string;
  fingerprint: string;
  statePath: string;
  subject: string;
  body: string;
}

export interface AuthDropDeps {
  cwd: string;
  now?: Date;
  ghRun?: GhRunFn;
  notify?: (finding: NotifyEditorFinding, deps: NotifyEditorDeps) => Promise<NotifyEditorResult>;
}

export interface AuthDropOutcome {
  action: "notified" | "already-notified" | "notify-failed" | "recovered" | "close-failed" | "ok" | "unverified";
  state: AuthDropState;
}

export async function applyAuthSignal(signal: AuthSignal, target: AuthDropTarget, deps: AuthDropDeps): Promise<AuthDropOutcome> {
  const now = (deps.now ?? new Date()).toISOString();
  const state = readAuthDropState(target.statePath);
  const done = (action: AuthDropOutcome["action"], next: AuthDropState): AuthDropOutcome => {
    writeAuthDropState(target.statePath, next);
    return { action, state: next };
  };

  if (signal === "unverified") return done("unverified", { ...state, unverified_streak: state.unverified_streak + 1 });

  if (signal === "ok") {
    const next: AuthDropState = { ...state, down: false, notified: false, down_since: null, unverified_streak: 0 };
    if (next.issue && !next.issue.closedAt) {
      // Falha ao fechar fica pendente (`closedAt: null`) e é tentada de novo.
      if (!closeAlarmIssue(next.issue.issueNumber, 1, deps.cwd, deps.ghRun)) return done("close-failed", next);
      return done("recovered", { ...next, issue: { ...next.issue, closedAt: now } });
    }
    return done("ok", next);
  }

  // Recusado. Issue de uma queda anterior que não fechou é reusada/reaberta.
  const notifiedBefore = state.down && state.notified;
  if (notifiedBefore && state.issue) return done("already-notified", { ...state, unverified_streak: 0 });

  const result = await (deps.notify ?? notifyEditor)(
    {
      check: target.check,
      fingerprint: target.fingerprint,
      // Já avisado e faltando só a issue: `acao` abre sem 2º e-mail.
      severity: notifiedBefore ? "acao" : "urgente",
      forceEmail: !notifiedBefore,
      legacyResendIntent: "dedupe-new-occurrences-only",
      subject: target.subject,
      body: target.body,
      labels: ["bug"],
      priority: "P2",
    },
    { cwd: deps.cwd, ghRun: deps.ghRun, cachedEntry: state.issue ?? undefined },
  );
  const issue =
    result.issue && result.issue.action !== "failed" && result.issue.issueNumber !== null && result.issue.url !== null
      ? { issueNumber: result.issue.issueNumber, url: result.issue.url, closedAt: null }
      : state.issue;
  const notified = notifiedBefore || result.emailSent;
  return done(notified ? (notifiedBefore ? "already-notified" : "notified") : "notify-failed", {
    down: true,
    notified,
    down_since: state.down ? state.down_since : now,
    issue,
    unverified_streak: 0,
  });
}

export function codexLoginTarget(repoRoot: string, host: string, detail: string): AuthDropTarget {
  return {
    check: CODEX_LOGIN_CHECK,
    fingerprint: `${CODEX_LOGIN_CHECK}:${host}`,
    statePath: join(repoRoot, "data", "codex-login-alarm", `state-${host}.json`),
    subject: `Login do Codex recusado no ${host}: rodar codex login`,
    body: [
      `Uma chamada real ao Codex CLI no \`${host}\` (\`~/.codex/auth.json\`) teve o login recusado.`,
      "Sem ele ficam parados: imagens da Etapa 3, carrossel e o provedor `codex` do monitor GEO.",
      "",
      `**O que rodar no \`${host}\`:** \`codex login --device-auth\` (conta ChatGPT, nunca API key).`,
      "",
      "Se o Hermes usa `openai-codex` nesta máquina, dar a ele um login próprio (`hermes auth add openai-codex`): " +
        "ao adotar a credencial do CLI ele renova o token e o CLI fica com um token já usado (causa da queda de 27/12/2026, #17286).",
      "",
      `Falha: ${detail || "sem detalhe"}`,
      "",
      "A issue fecha sozinha quando uma chamada voltar a responder.",
    ].join("\n"),
  };
}

export function geoProviderAuthTarget(repoRoot: string, host: string, provider: string, detail: string): AuthDropTarget {
  return {
    check: "geo-provider-auth",
    fingerprint: `geo-provider-auth:${provider}`,
    statePath: join(repoRoot, "data", "geo-citations", `auth-alarm-${provider}.json`),
    subject: `Monitor GEO: ${provider} recusou a autenticação em 100% da rodada`,
    body: [
      `Todas as consultas do provedor \`${provider}\` numa rodada do monitor GEO no \`${host}\` falharam por autenticação. A série dele não está sendo medida.`,
      "",
      "**O que fazer:** conferir a chave desse provedor no `.env`/Doppler e no painel da conta.",
      "",
      `Falha: ${redactFailureDetail(detail) || "sem detalhe"}`,
      "",
      "A issue fecha sozinha quando o provedor voltar a responder.",
    ].join("\n"),
  };
}
