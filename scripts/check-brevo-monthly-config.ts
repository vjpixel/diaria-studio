/**
 * check-brevo-monthly-config.ts (#16362) — pré-requisito do envio Brevo do
 * `/diaria-mensal` (§5b): `brevo_monthly.list_id` e `sender_email` preenchidos
 * em platform.config.json. Era um `node -e` no SKILL.md.
 *
 * Exit: 0 `ok` · 1 campo faltando (stderr nomeia).
 */

import { readFileSync } from "node:fs";
import { isMainModule } from "./lib/cli-args.ts";

export function missingBrevoMonthlyFields(config: { brevo_monthly?: { list_id?: unknown; sender_email?: unknown } }): string[] {
  const c = config.brevo_monthly ?? {};
  return (["list_id", "sender_email"] as const).filter((k) => !c[k]);
}

if (isMainModule(import.meta.url)) {
  const missing = missingBrevoMonthlyFields(JSON.parse(readFileSync("platform.config.json", "utf8")));
  if (missing.length > 0) {
    console.error(`ERRO: campos não configurados em platform.config.json → brevo_monthly: ${missing.join(", ")}`);
    console.error("Completar checklist de #653 antes de prosseguir.");
    process.exit(1);
  }
  console.log("ok");
}
