/**
 * lib/lint-checks/cli/use-melhor-tempo.ts
 *
 * CLI handler pro check `--check use-melhor-tempo` de lint-newsletter-md.ts.
 * Desde o #14718 o check acusa o item do USE MELHOR que AINDA mostra o tempo
 * estimado ("(N min)") — o tempo saiu da newsletter por pedido do editor.
 */

import { readMdArg } from "./_shared.ts";
import { checkUseMelhorTempo } from "../use-melhor-tempo.ts";

export function runCli(args: Record<string, string>, root: string): void {
  const { md } = readMdArg(args, root, "use-melhor-tempo");
  const result = checkUseMelhorTempo(md);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    console.error(
      `\n❌ use-melhor-tempo: ${result.errors.length} item(ns) USE MELHOR ainda mostram o tempo estimado (#14718):`,
    );
    for (const e of result.errors) {
      console.error(`  item ${e.item} (linha ${e.titleLine}): descrição "${e.excerpt}"`);
    }
    console.error(`\nFix: tire o "(N min)" / "— N min" do fim da descrição de cada item.`);
    process.exit(1);
  }
  return;
}
