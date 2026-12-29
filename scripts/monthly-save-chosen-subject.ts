/**
 * monthly-save-chosen-subject.ts (#16362) — grava o assunto escolhido do
 * `draft.md` do mensal em `_internal/02-chosen-subject.txt`. Era um `node -e`
 * no SKILL.md do `/diaria-mensal`.
 *
 * Uso: npx tsx scripts/monthly-save-chosen-subject.ts --dir data/monthly/{ciclo}
 * Sem linha de assunto: não grava nada e sai 0 (o mesmo de antes), com aviso.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
refuseDryRunEntrypoint(import.meta.url, "monthly-save-chosen-subject.ts"); // #17821

export function extractChosenSubject(draft: string): string | null {
  const m = draft.match(/^\**ASSUNTO[^\n]*\n+\s*(?:\d+\.\s+)?(.+)/m);
  return m ? m[1].trim() : null;
}

if (isMainModule(import.meta.url)) {
  const dir = parseArgs(process.argv.slice(2)).values.dir;
  if (!dir) {
    console.error("uso: monthly-save-chosen-subject.ts --dir data/monthly/{ciclo}");
    process.exit(1);
  }
  const subject = extractChosenSubject(readFileSync(join(dir, "draft.md"), "utf8"));
  if (!subject) {
    console.error("[monthly-save-chosen-subject] draft.md sem linha de ASSUNTO — nada gravado.");
  } else {
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "_internal", "02-chosen-subject.txt"), subject, "utf8");
    console.log(subject);
  }
}
