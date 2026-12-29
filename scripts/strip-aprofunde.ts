/**
 * strip-aprofunde.ts (#14657)
 *
 * Tira o bloco "Aprofunde:" aposentado (#14529) de um draft do
 * `writer-destaque` antes de ele ser colado no `02-reviewed.md`. A Etapa 2
 * passa os drafts pelo `stitch-newsletter.ts`, que já remove o bloco; no
 * swap/promoção do gate 4 o draft vai direto para o `02-reviewed.md`, e é
 * este comando, citado no `next_steps` de `swap-destaque.ts`,
 * `swap-destaques.ts` e `promote-to-destaque.ts`, que faz a mesma limpeza.
 *
 * Uso: npx tsx scripts/strip-aprofunde.ts --file {EDITION_DIR}/_internal/02-d{N}-draft.md
 *
 * Grava no lugar e imprime `{ file, removed }`. Recusa o `02-reviewed.md`
 * (exit 2): ali o editor pode ter mexido, e a remoção é à mão (#7401); o
 * invariante `reviewed-no-aprofunde-block` aponta as linhas. Exit 1 = arquivo
 * ausente.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { isMainModule, parseArgsSimple, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { removeAprofundeBlocksCounted } from "./lib/aprofunde-removal.ts";
refuseDryRunEntrypoint(import.meta.url, "strip-aprofunde.ts"); // #17821

export class StripAprofundeRefused extends Error {}

export function stripAprofundeFile(file: string): { file: string; removed: number } {
  if (basename(file) === "02-reviewed.md") {
    throw new StripAprofundeRefused(
      "recusado no 02-reviewed.md: remover o bloco à mão, nas linhas que o invariante reviewed-no-aprofunde-block aponta (#7401)",
    );
  }
  if (!existsSync(file)) throw new Error(`arquivo ausente: ${file}`);
  const { text, removed } = removeAprofundeBlocksCounted(readFileSync(file, "utf8"));
  if (removed > 0) writeFileSync(file, text, "utf8");
  return { file, removed };
}

if (isMainModule(import.meta.url)) {
  const file = parseArgsSimple(process.argv.slice(2)).file;
  if (!file) {
    console.error("uso: strip-aprofunde.ts --file <draft.md>");
    process.exit(1);
  }
  try {
    console.log(JSON.stringify(stripAprofundeFile(file)));
  } catch (e) {
    console.error(`strip-aprofunde: ${(e as Error).message}`);
    process.exit(e instanceof StripAprofundeRefused ? 2 : 1);
  }
}
