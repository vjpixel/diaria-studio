/**
 * lib/lint-checks/cli/use-melhor-tempo.ts
 *
 * CLI handler pro check `--check use-melhor-sem-tempo` de lint-newsletter-md.ts
 * (`--check use-melhor-tempo` segue como alias, #14777). Desde o #14718 o check
 * acusa o item do USE MELHOR que AINDA mostra o tempo estimado ("(N min)") — o
 * tempo saiu da newsletter por pedido do editor.
 */

import { readMdArg } from "./_shared.ts";
import { checkUseMelhorSemTempo } from "../use-melhor-tempo.ts";

export function runCli(args: Record<string, string>, root: string): void {
  const { md } = readMdArg(args, root, "use-melhor-sem-tempo");
  const result = checkUseMelhorSemTempo(md);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    console.error(
      `\n❌ use-melhor-sem-tempo: ${result.errors.length} item(ns) USE MELHOR ainda mostram o tempo estimado (#14718):`,
    );
    for (const e of result.errors) {
      console.error(`  item ${e.item} (linha ${e.titleLine}): descrição "${e.excerpt}"`);
    }
    console.error(`\nFix: tire o "(N min)" / "— N min" do fim da descrição de cada item.`);
    process.exit(1);
  }
  return;
}
