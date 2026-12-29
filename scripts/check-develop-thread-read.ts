#!/usr/bin/env npx tsx
/**
 * check-develop-thread-read.ts (#17883) — gate de fechamento do develop: recusa
 * encerrar com issue de track `develop` do alvo `pulada` sem a thread lida nesta
 * sessão. Lógica em `scripts/lib/develop-thread-read.ts`.
 *
 * Uso:
 *   npx tsx scripts/check-develop-thread-read.ts --plan data/develop/{AAMMDD}/plan.json
 *
 * Exit: 0 = ok, ou plano legado (diz "NÃO avaliado"); 1 = issue sem leitura;
 * 2 = uso inválido ou plano ausente/ilegível.
 */
import { isMainModule, parseArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { readPlanJson } from "./lib/plan-safe-backup.ts";
import { checkThreadReadFromPlan, THREAD_READ_SINCE } from "./lib/develop-thread-read.ts";
refuseDryRunEntrypoint(import.meta.url, "check-develop-thread-read.ts"); // #17821

if (isMainModule(import.meta.url)) {
  const tag = "[check-develop-thread-read]";
  const { values } = parseArgs(process.argv.slice(2));
  if (!values.plan) {
    console.error(`${tag} uso: --plan {path}`);
    process.exit(2);
  }
  const read = readPlanJson(values.plan);
  if (read.status !== "ok") {
    console.error(`${tag} ${read.message}`);
    process.exit(2);
  }
  const result = checkThreadReadFromPlan(read.plan);
  if (result.status === "ok") {
    console.log("ok — toda issue develop pulada teve a thread lida nesta sessão");
    process.exit(0);
  }
  if (result.status === "legacy") {
    console.log(`${tag} NÃO avaliado — plano legado (iniciado antes de ${THREAD_READ_SINCE}, sem threads_lidas; #17883)`);
    process.exit(0);
  }
  console.error(`${tag} issue(s) develop pulada(s) sem leitura da thread nesta sessão: ${result.issues.join(", ")}`);
  console.error(
    "  → pra cada uma: npx tsx scripts/read-issue-thread.ts --issue N [--repo owner/name] --plan {plano}, " +
      "reavaliar o dispatch e só então manter pulada. Triagem de outro plano ou relatório não conta.",
  );
  process.exit(1);
}
