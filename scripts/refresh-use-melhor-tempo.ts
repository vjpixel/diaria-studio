/**
 * refresh-use-melhor-tempo.ts — APOSENTADO no #14718.
 *
 * Media o tempo de leitura dos itens do USE MELHOR e gravava "(N min)" em
 * 02-reviewed.md (#10765). Pedido do editor (03/12/2026, edição 261204): o
 * USE MELHOR não mostra mais o tempo estimado. O script fica como no-op
 * (exit 0) porque o playbook do Stage 4 e receitas antigas ainda podem
 * chamá-lo; não mede, não grava nada.
 *
 * Uso (compat): npx tsx scripts/refresh-use-melhor-tempo.ts --edition-dir <dir> [--write]
 */
import { isMainModule } from "./lib/cli-args.ts";

export const REFRESH_USE_MELHOR_TEMPO_RETIRED_MESSAGE =
  "refresh-use-melhor-tempo: aposentado (#14718) — o USE MELHOR não mostra mais o tempo estimado; nada a fazer.";

if (isMainModule(import.meta.url)) {
  console.log(JSON.stringify({ retired: true, issue: "#14718" }));
  console.error(REFRESH_USE_MELHOR_TEMPO_RETIRED_MESSAGE);
}
