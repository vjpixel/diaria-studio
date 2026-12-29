#!/usr/bin/env node
/**
 * scripts/apoio-preferencias-relatorio.ts (#14537, fatia 2)
 *
 * A medição pedida na issue: quantas pessoas deixaram de receber cada e-mail
 * do apoio, para saber qual recompensa não serve a quem paga. Lê as escolhas
 * gravadas pela página de preferências no KV `POLL` (`apoiopref:*`) e imprime
 * a contagem por e-mail. Só leitura: não grava nada no KV nem no Kit.
 *
 * Uso:
 *   npx tsx scripts/apoio-preferencias-relatorio.ts          # tabela
 *   npx tsx scripts/apoio-preferencias-relatorio.ts --json
 *
 * Env: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_WORKERS_TOKEN (leitura do KV).
 * Exit: 0 ok · 1 falha ao ler o KV.
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { defaultPrefStoreDeps, readOptOutReport, type PrefStoreDeps } from "./lib/apoio-preferencias-store.ts";
import { APOIO_EMAIL_KINDS, APOIO_EMAIL_KIND_INFO, isApoioOptInKind, type ApoioEmailKind } from "./lib/shared/apoio-preferencias.ts";
refuseDryRunEntrypoint(import.meta.url, "apoio-preferencias-relatorio.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Pure: a tabela que o CLI imprime. */
export function formatOptOutReport(report: {
  total: number;
  porEmail: Record<ApoioEmailKind, number>;
  invalid: readonly string[];
  /** #17315: quem marcou o resumo semanal (opt-in). */
  optinsSemanal?: number;
}): string {
  const lines = [`Preferências gravadas: ${report.total}`, "", "E-mail | deixaram de receber"];
  for (const k of APOIO_EMAIL_KINDS) {
    if (!isApoioOptInKind(k)) lines.push(`${APOIO_EMAIL_KIND_INFO[k].label} | ${report.porEmail[k]}`);
  }
  if (report.optinsSemanal) lines.push("", `Marcaram o ${APOIO_EMAIL_KIND_INFO.semanal.label} (opt-in): ${report.optinsSemanal}`);
  if (report.invalid.length > 0) {
    lines.push("", `Registros ilegíveis (com valor gravado, contam como opt-out nos syncs; conferir): ${report.invalid.length}`);
  }
  return lines.join("\n");
}

export async function main(argv: string[] = process.argv.slice(2), deps?: PrefStoreDeps): Promise<string> {
  if (!deps) loadProjectEnv(ROOT);
  const report = await readOptOutReport(deps ?? defaultPrefStoreDeps());
  return hasFlag(argv, "json") ? JSON.stringify(report, null, 2) : formatOptOutReport(report);
}

if (isMainModule(import.meta.url)) {
  main()
    .then((out) => console.log(out))
    .catch((e) => {
      process.stderr.write(`[apoio-preferencias-relatorio] erro: ${(e as Error).message}\n`);
      process.exit(1);
    });
}
