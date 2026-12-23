#!/usr/bin/env node
/** #11077: consulta o vault, mesmo sem token local. Não renova credenciais nem
 * arma tasks. Uso: npx tsx scripts/doppler-token-expiry-alarm.ts [--dry-run].
 * Campos *_EXPIRES_AT presentes são monitorados; o do Threads pessoal também é
 * exigido quando o access token existe no vault. O do LinkedIn pessoal fica de
 * fora: tem alarme dedicado (`linkedin-personal-token-alarm.ts`, #11435).
 * Token nunca configurado não gera falso alarme.
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";
import { defaultDopplerRunner, type DopplerRunner } from "./sync-env.ts";
import { applyCliAction, type CliSpec, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { LINKEDIN_PAGE_ENV } from "./lib/linkedin-page-oauth.ts";
import { RENEWAL_RECORD_REL, renewalRecordNote } from "./lib/linkedin-page-renewal-record.ts";
import { RENEW_COMMAND } from "./lib/linkedin-page-worker-secrets.ts";
import { LINKEDIN_PERSONAL_ENV } from "./lib/linkedin-personal.ts";
import { applyAlarmReconciliation, loadAlarmIssuesState, planAlarmReconciliation, saveAlarmIssuesState, type AlarmFinding } from "./lib/alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE = resolve(ROOT, "data/doppler-token-expiry-alarm-issues.json");
const CHECK = "doppler-token-expiry";
const DAY = 86_400_000;

/** #11435: campos com alarme de vencimento DEDICADO, com as mesmas faixas.
 * Alarmá-los aqui também abria duas issues por vencimento (check e título
 * diferentes, `alarm-issues` não deduplica entre eles). O LinkedIn pessoal fica
 * com `linkedin-personal-token-alarm.ts` (task diária `Diaria-LinkedIn-Personal`),
 * que além do vencimento checa 401/403 na API. O Threads pessoal não tem alarme
 * de issue próprio (a task de refresh só renova), então segue aqui. */
export const DEDICATED_EXPIRY_ALARM_KEYS: ReadonlySet<string> = new Set([LINKEDIN_PERSONAL_ENV.expiresAt]);

/** Comando exato de renovação por campo, quando existe um (#16112). */
export const RENEWAL_COMMANDS: Readonly<Record<string, string>> = {
  LINKEDIN_TOKEN_EXPIRES_AT:
    `Renove com um comando só, no Neo, logado como admin da página: \`${RENEW_COMMAND}\` ` +
    "(grava Doppler, .env e os secrets do Worker linkedin-cron e confere no fim; só falta aprovar o consentimento no navegador). " +
    "Com o refresh_token gravado, a task Diaria-LinkedIn-Page-Token renova sozinha: se este alarme abriu, veja o log dela. ",
  [LINKEDIN_PAGE_ENV.refreshExpiresAt]:
    `O refresh_token da página não se renova: a validade conta do consentimento. Rode no Neo, logado como admin da página: \`${RENEW_COMMAND}\`. `,
};

/** `pageRenewalNote` (#16242): o que o registro das renovações da página diz, citado no corpo do campo dela. */
export function evaluateDopplerExpiries(
  env: Record<string, string | undefined>,
  now: Date,
  pageRenewalNote = `Registro das renovações: \`${RENEWAL_RECORD_REL}\`. `,
): AlarmFinding[] {
  const keys = new Set(Object.keys(env).filter((key) => /^[A-Z][A-Z0-9_]*_EXPIRES_AT$/.test(key)));
  if (env.THREADS_PERSONAL_ACCESS_TOKEN?.trim()) keys.add("THREADS_PERSONAL_TOKEN_EXPIRES_AT");
  // #16245: o refresh_token só é vigiado depois de existir no vault.
  if (env[LINKEDIN_PAGE_ENV.refreshToken]?.trim()) keys.add(LINKEDIN_PAGE_ENV.refreshExpiresAt);
  else if (!env[LINKEDIN_PAGE_ENV.refreshExpiresAt]?.trim()) keys.delete(LINKEDIN_PAGE_ENV.refreshExpiresAt);
  for (const key of DEDICATED_EXPIRY_ALARM_KEYS) keys.delete(key);
  return [...keys].sort().flatMap((key): AlarmFinding[] => {
    const raw = env[key]?.trim();
    const timestamp = raw && /^\d{4}-\d{2}-\d{2}T/.test(raw) ? Date.parse(raw) : NaN;
    const remaining = timestamp - now.getTime();
    if (Number.isFinite(timestamp) && remaining > 14 * DAY) return [];
    const band = !Number.isFinite(timestamp) ? "unknown" : remaining <= 0 ? "expired" : remaining <= 3 * DAY ? "critical" : "warn";
    const status = band === "unknown" ? "vencimento ausente ou ilegível" : band === "expired" ? "token vencido" : `vence em ${Math.floor(remaining / DAY)} dia(s)`;
    return [{
      check: CHECK, fingerprint: key, family: "estado", labels: ["bug"],
      priority: band === "critical" || band === "expired" ? "P1" : "P2",
      title: `Doppler: ${key} — ${status}`,
      body: `O campo \`${key}\` em \`diaria-studio/dev\` indica: ${status}. ` +
        (RENEWAL_COMMANDS[key] ?? "Verifique a renovação pelo procedimento OAuth da plataforma e a persistência no Doppler. ") +
        (key === LINKEDIN_PAGE_ENV.expiresAt ? pageRenewalNote : "") +
        "O alarme consulta o vault independentemente da presença do token nesta máquina. " +
        "Nenhum valor de secret é registrado. Esta issue fecha quando o vault indicar mais de 14 dias de validade. " +
        "Este alarme não arma tasks nem renova tokens (o Threads pessoal renova pela task Diaria-Threads-Personal-Token, #10772).",
      contentSignature: band,
    }];
  });
}

/** Falha de leitura aborta ANTES da reconciliação: nunca fecha issues por falta
 * de acesso ao vault. Não propaga stdout/stderr/erro que possa conter secrets. */
export function readDopplerExpiries(runner: DopplerRunner = defaultDopplerRunner): Record<string, string> {
  try {
    const snapshot = runner(["secrets", "download", "--no-file", "--format", "env", "--project", "diaria-studio", "--config", "dev"]);
    const parsed = parse(snapshot);
    if (Object.keys(parsed).length === 0) throw new Error();
    return parsed;
  } catch {
    throw new Error("Não foi possível ler o Doppler diaria-studio/dev; alarmes preservados. Verifique CLI, autenticação e acesso ao vault.");
  }
}

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/doppler-token-expiry-alarm.ts",
  booleans: ["dry-run"],
};

async function main(): Promise<number> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) return cliExit;
  const note = renewalRecordNote(resolve(ROOT, RENEWAL_RECORD_REL));
  const findings = evaluateDopplerExpiries(readDopplerExpiries(), new Date(), note);
  console.log(`[doppler-token-expiry-alarm] ${findings.map((f) => `${f.priority}: ${f.title}`).join(" | ") || "nada a alarmar"}`);
  const state = loadAlarmIssuesState(STATE);
  if (hasFlag(process.argv, "dry-run")) {
    console.log(`--dry-run: ${planAlarmReconciliation(findings, state, 1).map((a) => a.kind).join(", ") || "nenhuma ação"}; gh não chamado.`);
    return 0;
  }
  const result = applyAlarmReconciliation(findings, state, { cwd: ROOT, closeAfterRuns: 1 });
  saveAlarmIssuesState(result.nextState, STATE);
  return result.findingOutcomes.some((o) => o.action === "failed") ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: () => console.error("[doppler-token-expiry-alarm] Falha na execução; verifique Doppler e reconciliação de alarmes. Valores de secrets omitidos.") });
}
