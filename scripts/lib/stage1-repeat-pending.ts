/**
 * #18004: o Stage 1 `--auto` só termina depois de `stage-1-run.ts --phase
 * post-judge`. `apply` grava o marcador; `prepare` o apaga.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const REPEAT_PAIRS_REL = "_internal/01-repeat-pairs.json";
export const REPEAT_APPLIED_REL = "_internal/01-repeat-judge-applied.json";

/** true = há pares sem `apply`. Gate 1 humano (`auto_approved: false`) dispensa o julgamento. */
export function repeatJudgePending(editionDir: string): boolean {
  const pairsPath = resolve(editionDir, REPEAT_PAIRS_REL);
  if (!existsSync(pairsPath) || existsSync(resolve(editionDir, REPEAT_APPLIED_REL))) return false;
  const gatePath = resolve(editionDir, "_internal/.step-1-gate.json");
  if (existsSync(gatePath) && JSON.parse(readFileSync(gatePath, "utf8")).auto_approved === false) return false;
  const pairs = JSON.parse(readFileSync(pairsPath, "utf8")).pairs;
  return Array.isArray(pairs) && pairs.length > 0;
}
