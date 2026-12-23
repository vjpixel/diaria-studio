#!/usr/bin/env node
/**
 * scripts/on-hold-vencimento-alarm.ts (#5317)
 *
 * Task semanal: lista as issues abertas com label `on-hold` via `gh issue
 * list`, avalia cada uma contra a linha `Vencimento: AAAA-MM-DD` do corpo
 * (`scripts/lib/on-hold-vencimento-alarm.ts` — lógica pura), e envia 1
 * e-mail-digest ao editor quando há pelo menos 1 achado (vencida, sem data
 * declarada, ou sem a linha `Vencimento:` de propósito). **NUNCA remove a
 * label on-hold** — só avisa; decidir se a issue volta pra fila é sempre
 * ação do editor.
 *
 * Sem estado/idempotência LOCAL — o alarme reavalia o digest completo toda
 * vez que a task roda (ver docstring do módulo puro pro porquê disso ser o
 * comportamento CORRETO aqui, não um bug). **#7960:** a dedup passou a
 * viver no GitHub via `notifyEditor`/`ensureAlarmIssue` — o fingerprint é
 * derivado do CONJUNTO de achados (não um digest genérico), então o mesmo
 * conjunto reusa a issue aberta (sem e-mail repetido) e um conjunto novo
 * abre/atualiza. Sob `email_policy: "urgent_only"`, isso é intencional: só
 * a criação/mudança do achado emite sinal, não toda execução.
 *
 * **#10062:** "sem estado local" não significa "nunca fecha". O script FECHA
 * a própria issue de alarme (`closeSupersededAlarmIssues`) quando a rodada
 * não tem achado nenhum, ou quando o conjunto de achados mudou (a issue do
 * conjunto antigo é fechada e a do conjunto novo abre/atualiza).
 *
 * Uso:
 *   npx tsx scripts/on-hold-vencimento-alarm.ts               # avalia + alarma se necessário
 *   npx tsx scripts/on-hold-vencimento-alarm.ts --dry-run      # avalia + imprime, NÃO envia e-mail
 *   npx tsx scripts/on-hold-vencimento-alarm.ts --to email@x   # override do destinatário
 *
 * Env: `gh` autenticado (mesmo requisito de `alarm-issues.ts`/`check-pr-bugfix.ts`)
 * + `~/.config/diaria/.credentials.json` com o scope `gmail.send` (mesmo requisito dos
 * outros alarmes locais deste repo) — só necessário pra ENVIAR; a checagem
 * em si não precisa de credencial nenhuma além do `gh`.
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import { notifyEditor } from "./lib/editor-notify.ts";
import { closeSupersededAlarmIssues } from "./lib/alarm-issues.ts";
import { spawnGhSync } from "./lib/shared/gh-run.ts";
import {
  evaluateOnHoldIssues,
  shouldSendOnHoldVencimentoAlarm,
  buildOnHoldVencimentoAlarmEmail,
  type OnHoldIssueInput,
} from "./lib/on-hold-vencimento-alarm.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[on-hold-vencimento-alarm]";
const CHECK = "on-hold-vencimento-alarm";

/** #10062 item 5 — fecha a(s) issue(s) deste alarme que não descrevem mais
 * o estado atual (`null` = nenhum achado). Causa raiz da #9555 ficar 6 dias
 * aberta depois de cumprida: o caminho "nenhum achado" dava `return` sem
 * tocar o GitHub, e nada mais no script fechava issue. */
function closeSuperseded(fingerprint: string | null): void {
  const res = closeSupersededAlarmIssues(CHECK, fingerprint, ROOT);
  if (!res.listed) {
    console.warn(`${LOG_PREFIX} não foi possível listar issues de alarme abertas — fechamento automático adiado.`);
    return;
  }
  for (const n of res.closed) console.log(`${LOG_PREFIX} issue #${n} fechada (achado não reproduz mais).`);
  for (const n of res.failed) console.error(`${LOG_PREFIX} falha ao fechar #${n} — retry na próxima execução.`);
}

/** Pura — fingerprint do CONJUNTO de achados (ver comentário no call site). */
export function onHoldAlarmFingerprint(findings: readonly { number: number; reason: string; vencimento?: string | null }[]): string {
  return findings
    .map((f) => `${f.number}:${f.reason}:${f.vencimento ?? ""}`)
    .sort()
    .join(",");
}

interface GhIssueListEntry {
  number: number;
  title: string;
  url: string;
  body: string | null;
}

/** Lista issues abertas com label `on-hold` via `gh issue list`. `null` em
 * falha do `gh` (não autenticado, offline, rate limit) — caller decide como
 * tratar (fail-fast, este script nunca inventa achados a partir de um `gh`
 * que não respondeu). */
export function listOpenOnHoldIssues(cwd: string = ROOT): OnHoldIssueInput[] | null {
  const res = spawnGhSync(
    ["issue", "list", "--label", "on-hold", "--state", "open", "--json", "number,title,body,url", "--limit", "100"],
    cwd,
  );
  if (res.status !== 0) return null;
  try {
    const entries = JSON.parse(res.stdout) as GhIssueListEntry[];
    return entries.map((e) => ({ number: e.number, title: e.title, url: e.url, body: e.body ?? "" }));
  } catch {
    return null;
  }
}

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/on-hold-vencimento-alarm.ts",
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

  const issues = listOpenOnHoldIssues();
  if (issues === null) {
    console.error(`${LOG_PREFIX} 'gh issue list' falhou — não avalia, não alarma. Checar 'gh auth status'.`);
    process.exit(1);
  }

  const now = new Date();
  const findings = evaluateOnHoldIssues(issues, now);
  console.log(`${LOG_PREFIX} on-hold abertas: ${issues.length}, achados: ${findings.length}`);

  if (!shouldSendOnHoldVencimentoAlarm(findings)) {
    console.log(`${LOG_PREFIX} nenhum achado — todas as on-hold têm vencimento futuro declarado.`);
    if (isDryRun) {
      console.log(`${LOG_PREFIX} --dry-run: fecharia a(s) issue(s) abertas deste alarme — gh NÃO chamado.`);
    } else {
      closeSuperseded(null);
    }
    return;
  }

  const { subject, body } = buildOnHoldVencimentoAlarmEmail(findings);
  if (isDryRun) {
    console.log(`${LOG_PREFIX} --dry-run: registraria alarme:\n--- subject ---\n${subject}\n--- body ---\n${body}`);
    return;
  }
  // #7960: migrado de sendGmailMessage direto pro portão notifyEditor —
  // severidade "acao" (drift/vencimento, sem envio/dinheiro em risco),
  // issue sem e-mail sob `email_policy: "urgent_only"`. Fingerprint
  // DERIVADO do conjunto de achados (não uma string fixa) — este alarme
  // documentava resend-toda-semana como comportamento intencional (sem
  // idempotência local); um fingerprint estático faria `ensureAlarmIssue`
  // reusar a MESMA issue pra sempre sem nunca atualizar o corpo quando o
  // conjunto de on-hold vencidas mudar (achado do self-review do #7965).
  const fingerprint = onHoldAlarmFingerprint(findings);
  const result = await notifyEditor(
    { check: CHECK, fingerprint, severity: "acao", subject, body },
    { cwd: ROOT, emailTo: toOverride },
  );
  if (result.issue?.action === "failed") {
    throw new Error(`ensureAlarmIssue falhou: ${result.issue.error}`);
  }
  console.log(`${LOG_PREFIX} alarme registrado (issue #${result.issue?.issueNumber ?? "?"}, ${findings.length} achado(s)).`);
  // Conjunto mudou: a issue do conjunto anterior descreve estado que não
  // existe mais (#10062 item 5).
  closeSuperseded(fingerprint);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exit(1);
  });
}
