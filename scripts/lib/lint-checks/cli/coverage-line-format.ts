/**
 * lib/lint-checks/cli/coverage-line-format.ts
 *
 * CLI handler pro check `--check coverage-line-format` de lint-newsletter-md.ts.
 * Extraído de main() (#5895, motion puro — mesma leitura de args, mesma
 * chamada de check, mesma formatação de erro/exit code de antes).
 */

import { readMdArg } from "./_shared.ts";
import { checkCoverageLine } from "../coverage-line-format.ts";

// Modo --check coverage-line-format (#1207) — valida formato canônico da
// linha de cobertura via checkCoverageLine (existing helper, #592/#609)
export function runCli(args: Record<string, string>, root: string): void {
  const { md } = readMdArg(args, root, "coverage-line-format");
  const result = checkCoverageLine(md);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    console.error(`\n❌ coverage-line-format: texto na introdução que não vai para o e-mail (#15721).`);
    console.error(
      `   Esperado: nota do dia gravada por set-editor-note.ts (marcador <!-- nota -->) ou nenhuma abertura.`,
    );
    console.error(`   Encontrado: "${result.firstLine.slice(0, 120)}"`);
    process.exit(1);
  }
  return;
}
