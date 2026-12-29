/**
 * update-stage-status.ts (#960)
 *
 * CLI de `scripts/lib/stage-status.ts` (#14001): a lógica (render/parse do
 * `stage-status.md`, `applyUpdate`, reconciliação de stages órfãos, gates de
 * `done`, load/save do sidecar JSON) mora na lib, com a documentação do
 * módulo. Este arquivo só lê os argumentos e chama a lib, e reexporta tudo
 * dela para os importadores de sempre.
 *
 * Uso:
 *   # Inicializar (todos stages = pending) — chamado pelo orchestrator no Stage 0:
 *   npx tsx scripts/update-stage-status.ts --edition-dir data/editions/260508 --init
 *
 *   # Atualizar uma linha — chamado pelo orchestrator ao terminar cada stage:
 *   npx tsx scripts/update-stage-status.ts --edition-dir data/editions/260508 \
 *     --stage 1 --status done \
 *     [--start "2026-05-08T08:30:00Z"] [--end "2026-05-08T08:48:00Z"] \
 *     [--duration-ms 1080000] [--cost-usd 0.45] \
 *     [--tokens-in 1200000] [--tokens-out 85000] \
 *     [--models "haiku-4-5,opus-4-7"]
 *
 * Output: JSON `{ path, stage_updated, totals }` em stdout.
 */

import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runUpdateStageStatus } from "./lib/stage-status-cli.ts";
refuseDryRunEntrypoint(import.meta.url, "update-stage-status.ts"); // #17821

export * from "./lib/stage-status.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// CLI — o corpo vive em `scripts/lib/stage-status-cli.ts` (#14599)
// ---------------------------------------------------------------------------

export { runUpdateStageStatus, type UpdateStageStatusResult } from "./lib/stage-status-cli.ts";

async function main(): Promise<void> {
  const r = runUpdateStageStatus(process.argv.slice(2), ROOT);
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.code !== 0) process.exit(r.code);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(1);
  });
}
