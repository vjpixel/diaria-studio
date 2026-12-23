/**
 * date-calc.ts (#16362) — contas de data dos playbooks, no lugar dos `node -e`
 * (fora do allow list desde o #16362). Para o AAMMDD default (D+1) usar
 * `edition-date.ts`.
 *
 *   npx tsx scripts/date-calc.ts --iso 260423            → 2026-04-23
 *   npx tsx scripts/date-calc.ts --today                 → data UTC de hoje
 *   npx tsx scripts/date-calc.ts --base-date 2026-05-05 --minus-days 3
 *   npx tsx scripts/date-calc.ts --launch-id brevo       → brevo-{timestamp ISO}
 *   npx tsx scripts/date-calc.ts --now                  → timestamp ISO UTC
 */

import { parseArgs, isMainModule } from "./lib/cli-args.ts";

export function aammddToIso(value: string): string {
  if (!/^\d{6}$/.test(value)) throw new Error(`AAMMDD inválido: ${value}`);
  return minusDays(`20${value.slice(0, 2)}-${value.slice(2, 4)}-${value.slice(4, 6)}`, 0);
}

export function minusDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(d.getTime())) throw new Error(`data inválida: ${iso}`);
  if (!Number.isInteger(days)) throw new Error(`dias inválidos: ${days}`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

export function dateCalc(argv: string[], now: Date = new Date()): string {
  const { values, flags } = parseArgs(argv);
  if (values.iso) return aammddToIso(values.iso);
  if (flags.has("today")) return now.toISOString().slice(0, 10);
  if (values["base-date"] && values["minus-days"] !== undefined) return minusDays(values["base-date"], Number(values["minus-days"]));
  if (flags.has("now")) return now.toISOString();
  if (values["launch-id"]) return `${values["launch-id"]}-${now.toISOString()}`;
  throw new Error("uso: date-calc.ts --iso AAMMDD | --today | --base-date ISO --minus-days N | --now | --launch-id PREFIXO");
}

if (isMainModule(import.meta.url)) {
  try {
    process.stdout.write(dateCalc(process.argv.slice(2)));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
