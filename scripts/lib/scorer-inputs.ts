/**
 * scripts/lib/scorer-inputs.ts (#16233)
 *
 * Registro enxuto do que entrou no scoring do Stage 1, para auditoria e
 * calibração depois que a edição fecha: `_internal/scorer-inputs.json`.
 * A marca `primary_source:true` só existia em `tmp-scoring-pool.json` e os
 * finalistas do `scorer-select` em `tmp-finalists.json`, ambos apagados pelo GC
 * (`data-dir-gc-policy.ts`). O nome não começa com `tmp-`, então é preservado.
 *
 * `pool[].primary_source` é a MARCA recebida pelo scorer; o bônus aplicado
 * segue em `scoring-features.json`. `finalists` ausente = `scorer-select` não
 * recebeu finalistas (pool pequeno ou merge catastrófico: scorer single-call).
 *
 * Escrito por `split-articles-for-scoring.ts` (pool) e `merge-scored-chunks.ts`
 * (finalistas). Falha de escrita é aviso, nunca derruba o Stage 1. Edição
 * antiga sem o arquivo segue válida.
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SCORER_INPUTS_FILENAME = "scorer-inputs.json";

/** `unknown`: o merge não achou o registro do split para saber. */
export type PrimarySourceAnnotation = "ok" | "failed" | "unknown";

export interface ScorerInputs {
  primary_source_annotation: PrimarySourceAnnotation;
  pool: Array<{ url: string; primary_source: boolean }>;
  finalists?: Array<{ url: string; score: number; bucket: string }>;
}

interface MarkedArticle {
  url: string;
  audience_affinity?: unknown;
}

function poolMarks(articles: readonly MarkedArticle[]): ScorerInputs["pool"] {
  return articles.map((a) => {
    const matched = (a.audience_affinity as { matched?: unknown } | null | undefined)?.matched;
    return { url: a.url, primary_source: Array.isArray(matched) && matched.includes("primary_source:true") };
  });
}

function write(dir: string, data: ScorerInputs): void {
  writeFileSync(join(dir, SCORER_INPUTS_FILENAME), JSON.stringify(data) + "\n", "utf8");
}

function warn(err: unknown): void {
  console.error(
    `[scorer-inputs] WARN: não gravei ${SCORER_INPUTS_FILENAME} (${(err as Error).message}) — seguindo (#16233)`,
  );
}

/** Do split: grava o pool do zero (o registro de um run anterior não sobrevive). */
export function recordScorerPool(
  dir: string,
  articles: readonly MarkedArticle[],
  annotation: PrimarySourceAnnotation,
): void {
  try {
    rmSync(join(dir, SCORER_INPUTS_FILENAME), { force: true });
    write(dir, { primary_source_annotation: annotation, pool: poolMarks(articles) });
  } catch (err) {
    warn(err);
  }
}

/**
 * Do merge: acrescenta os finalistas. `finalists: null` (merge catastrófico)
 * grava sem eles. O pool vem do `--categorized` do merge, que é o distribuído
 * nos chunks; do registro do split só se aproveita o status da anotação.
 */
export function recordScorerFinalists(
  dir: string,
  articles: readonly MarkedArticle[],
  finalists: ReadonlyArray<{ url: string; score: number; bucket: string }> | null,
): void {
  try {
    let annotation: PrimarySourceAnnotation = "unknown";
    try {
      const prev = JSON.parse(readFileSync(join(dir, SCORER_INPUTS_FILENAME), "utf8")) as Partial<ScorerInputs>;
      annotation = prev.primary_source_annotation ?? "unknown";
    } catch {
      // ausente ou ilegível: o status fica "unknown"
    }
    write(dir, {
      primary_source_annotation: annotation,
      pool: poolMarks(articles),
      ...(finalists
        ? { finalists: finalists.map(({ url, score, bucket }) => ({ url, score, bucket })) }
        : {}),
    });
  } catch (err) {
    warn(err);
  }
}
