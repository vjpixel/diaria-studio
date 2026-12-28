#!/usr/bin/env node
/**
 * scripts/signup-spike-alarm.ts (#16560)
 *
 * Alarma pico de cadastros `inactive` ou `complained` num dia. Só LÊ o Kit;
 * abre uma issue por dia e estado, e manda e-mail conforme
 * `notifications.email_policy`. Limites e critério em
 * `scripts/lib/signup-spike-alarm.ts`.
 *
 * Uso:
 *   npx tsx scripts/signup-spike-alarm.ts             # avalia, abre issue, persiste
 *   npx tsx scripts/signup-spike-alarm.ts --dry-run   # só imprime os picos
 *
 * Env: `KIT_API_KEY`.
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { listAllKitSubscribers } from "./lib/kit-subscribers.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { detectSignupSpikes, toSignupSpikeFindings, SIGNUP_SPIKE_STATES } from "./lib/signup-spike-alarm.ts";
import { notifyEditorForOutcomes } from "./lib/editor-notify.ts";
import { applyAlarmReconciliation, loadAlarmIssuesState, saveAlarmIssuesState } from "./lib/alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = resolve(ROOT, "data", "signup-spike-alarm", "alarm-issues.json");
const LOG = "[signup-spike-alarm]";

export const CLI_SPEC: CliSpec = {
  script: "scripts/signup-spike-alarm.ts",
  booleans: ["dry-run"],
};

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv(ROOT);
  const kit = resolveKitConfig();
  // Sem chave é falha, nunca "sem pico": a task ficaria verde sem checar nada.
  if (!kit.ok) throw new Error(kit.reason);

  const subs = [];
  for (const status of SIGNUP_SPIKE_STATES) {
    subs.push(...(await listAllKitSubscribers(kit.config, { status })));
  }
  const spikes = detectSignupSpikes(subs);
  console.log(`${LOG} ${spikes.length} pico(s): ${spikes.map((s) => `${s.day} ${s.state}=${s.count}`).join(", ") || "nenhum"}`);
  if (hasFlag(argv, "dry-run")) return;

  const { nextState, findingOutcomes } = applyAlarmReconciliation(
    toSignupSpikeFindings(spikes),
    loadAlarmIssuesState(STATE_PATH),
    { cwd: ROOT, closeAfterRuns: 2 },
  );
  saveAlarmIssuesState(nextState, STATE_PATH);
  for (const o of findingOutcomes) {
    if (o.action === "failed") {
      console.error(`${LOG} issue não criada/reusada: ${o.error}`);
      process.exitCode = 1;
    } else {
      console.log(`${LOG} issue #${o.issueNumber} (${o.action})`);
    }
  }

  const result = await notifyEditorForOutcomes(
    findingOutcomes,
    "acao",
    (qualifying) => ({
      subject: "[diar.ia.br] Kit: pico de cadastros inactive/complained",
      body: qualifying.map((q) => `${q.fingerprint}: ${q.url ?? q.error}`).join("\n"),
    }),
    {
      cwd: ROOT,
      platformConfigPath: resolve(ROOT, "platform.config.json"),
      legacyResendIntent: "dedupe-new-occurrences-only",
    },
  );
  if (result.qualifying.length > 0 && !result.emailSent) {
    console.error(`${LOG} falha ao enviar e-mail: ${result.emailError}`);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG} erro:`, e);
    process.exitCode = 1;
  });
}
