#!/usr/bin/env npx tsx
/**
 * compare-plan-copies.ts (#17931)
 *
 * Compara as cópias de conflito de sync (`plan.json.conflictN`,
 * `plan-*-safeBackup-*.json`) com o plano vivo da rodada e lista, campo a
 * campo, o que cada uma tem a mais (`planCopyExtras`). Só leitura por default.
 *
 *   npx tsx scripts/compare-plan-copies.ts --plan data/overnight/{AAMMDD}/plan.json
 *   npx tsx scripts/compare-plan-copies.ts --plan {path} --archive
 *
 * `--archive` move para `_conflitos-{AAMMDD}/` (ao lado do plano) SÓ as cópias
 * sem nada além do vivo. Nada é apagado, e cópia com algo a mais fica.
 *
 * Saída: `0` nenhuma cópia tem algo a mais; `1` alguma tem (ou é ilegível);
 * `2` uso inválido ou plano vivo ausente/ilegível.
 *
 * @one-off-validity: permanente motivo="CLI citada pelo aviso do plan-safe-backup em toda rodada com cópia de conflito"
 */

import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { findUnknownFlags, getStringArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import {
  comparePlanCopies,
  findPlanSafeBackups,
  isRedundantPlanCopy,
  type PlanCopyComparison,
} from "./lib/plan-safe-backup.ts";
import { ARCHIVE_DIR_PREFIX, brtStampAAMMDD } from "./lib/sync-conflict-copy.ts";

function short(v: unknown): string {
  const s = v === undefined ? "(ausente)" : JSON.stringify(v);
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

export function renderComparison(compared: readonly PlanCopyComparison[]): string {
  if (compared.length === 0) return "nenhuma cópia de conflito ao lado do plano";
  const lines: string[] = [];
  for (const c of compared) {
    if (c.liveUnreadable) lines.push(`${c.name}: não comparada (plano vivo ilegível)`);
    else if (c.extras === null) lines.push(`${c.name}: cópia ilegível (não é um objeto JSON)`);
    else if (c.extras.length === 0) lines.push(`${c.name}: nada além do plano vivo`);
    else {
      lines.push(`${c.name}: ${c.extras.length} campo(s) além do plano vivo`);
      for (const e of c.extras) lines.push(`  ${e.path} [${e.kind}] cópia=${short(e.copy)} vivo=${short(e.live)}`);
    }
  }
  return lines.join("\n");
}

export function main(argv: string[], nowMs: number = Date.now()): number {
  const unknown = findUnknownFlags(argv, ["plan", "archive"]);
  let planPath: string | undefined;
  try {
    planPath = getStringArg(argv, "plan");
  } catch {
    planPath = undefined;
  }
  if (unknown.length || !planPath) {
    console.error("uso: compare-plan-copies.ts --plan <plan.json> [--archive]");
    return 2;
  }
  try {
    const live: unknown = JSON.parse(readFileSync(planPath, "utf8"));
    if (live === null || typeof live !== "object" || Array.isArray(live)) throw new Error("não é um objeto JSON");
  } catch (e) {
    console.error(`compare-plan-copies: plano vivo ausente ou ilegível (${planPath}): ${(e as Error).message}`);
    return 2;
  }
  const dir = dirname(planPath);
  const compared = comparePlanCopies(planPath, findPlanSafeBackups(dir).map((b) => b.path));
  console.log(renderComparison(compared));
  if (hasFlag(argv, "archive")) {
    const archiveDir = join(dir, `${ARCHIVE_DIR_PREFIX}${brtStampAAMMDD(nowMs)}`);
    for (const c of compared.filter(isRedundantPlanCopy)) {
      // O sync recria `.conflict1` depois de movida: nunca sobrescrever a arquivada.
      let dest = join(archiveDir, c.name);
      for (let n = 2; existsSync(dest); n++) dest = join(archiveDir, `${n}-${c.name}`);
      // Reconfere logo antes de mover: o plano ou a cópia podem ter mudado.
      if (!comparePlanCopies(planPath, [c.path]).every(isRedundantPlanCopy)) continue;
      mkdirSync(archiveDir, { recursive: true });
      renameSync(c.path, dest);
      console.log(`arquivada: ${c.name} -> ${dest}`);
    }
  }
  return compared.every(isRedundantPlanCopy) ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
