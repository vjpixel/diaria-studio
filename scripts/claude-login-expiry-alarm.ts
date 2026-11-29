#!/usr/bin/env node
/**
 * Alarme diário da data de FIM do login claude.ai do CLI nesta máquina (#14435).
 *
 * Lê `claudeAiOauth.refreshTokenExpiresAt` do `.credentials.json` do CLI (sem
 * rodar `claude -p`, sem tokens, sem API, #5608) e abre issue P1 quando o
 * início estimado da janela de fim está a ≤ 7 dias; P2 quando a validade não
 * dá para ler. Com `CLAUDE_CODE_OAUTH_TOKEN` no ambiente (token do
 * `claude setup-token`), o login interativo não é o que o CLI usa e nada
 * alarma. A issue fecha sozinha quando a validade volta a passar de 7 dias.
 * Se um runner gravou a janela do aviso do stderr do CLI
 * (`data/claude-login-expiry-stderr-window-{host}.json`), ela vence a
 * estimativa do arquivo, para runner e task calcularem a mesma faixa na mesma
 * issue (#14454; regras em `loginWindowForDailyTask`).
 * Lógica e parser do aviso do stderr: `scripts/lib/claude-login-expiry.ts`.
 *
 * Uso: npx tsx scripts/claude-login-expiry-alarm.ts [--dry-run]
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, type CliSpec, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { applyAlarmReconciliation, loadAlarmIssuesState, planAlarmReconciliation, saveAlarmIssuesState } from "./lib/alarm-issues.ts";
import {
  claudeCredentialsPath,
  claudeLoginAlarmStatePath,
  claudeLoginStderrWindowPath,
  evaluateClaudeLoginExpiry,
  loginWindowForDailyTask,
  normalizeHost,
  readCredentialsWindow,
  readStderrWindowRecord,
} from "./lib/claude-login-expiry.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/claude-login-expiry-alarm.ts",
  booleans: ["dry-run"],
};

async function main(): Promise<number> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) return cliExit;
  const host = normalizeHost();
  const now = new Date();
  const setupTokenInEnv = Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim());
  const findings = evaluateClaudeLoginExpiry({
    window: loginWindowForDailyTask({
      credentials: readCredentialsWindow(claudeCredentialsPath(process.env)),
      stderrRecord: readStderrWindowRecord(claudeLoginStderrWindowPath(ROOT, host)),
      setupTokenInEnv,
      now,
    }),
    host,
    now,
    setupTokenInEnv,
  });
  console.log(`[claude-login-expiry-alarm] ${findings.map((f) => `${f.priority}: ${f.title}`).join(" | ") || "nada a alarmar"}`);
  const statePath = claudeLoginAlarmStatePath(ROOT, host);
  const state = loadAlarmIssuesState(statePath);
  if (hasFlag(process.argv, "dry-run")) {
    console.log(`--dry-run: ${planAlarmReconciliation(findings, state, 1).map((a) => a.kind).join(", ") || "nenhuma ação"}; gh não chamado.`);
    return 0;
  }
  const result = applyAlarmReconciliation(findings, state, { cwd: ROOT, closeAfterRuns: 1 });
  saveAlarmIssuesState(result.nextState, statePath);
  return result.findingOutcomes.some((o) => o.action === "failed") ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: () => console.error("[claude-login-expiry-alarm] Falha na execução; verifique o .credentials.json do CLI e a reconciliação de alarmes. Nenhum token registrado.") });
}
