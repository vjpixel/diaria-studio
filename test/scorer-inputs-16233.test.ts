/**
 * #16233 — a marca `primary_source` recebida pelo scorer e os finalistas do
 * `scorer-select` só existiam em `tmp-*`, apagados pelo GC na edição fechada.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { collectCandidates } from "../scripts/gc-data-dir.ts";
import { recordScorerFinalists, recordScorerPool, SCORER_INPUTS_FILENAME } from "../scripts/lib/scorer-inputs.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PRIMARY = "https://blog.google/technology/ai/post-de-teste";
const OTHER = "https://exemplo.invalid/materia";

function run(script: string, args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts", script), ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

function withEdition(fn: (dataRoot: string, internal: string) => void): void {
  const dataRoot = mkdtempSync(join(tmpdir(), "scorer-inputs-"));
  try {
    const internal = join(dataRoot, "editions", "261001", "_internal");
    mkdirSync(internal, { recursive: true });
    fn(dataRoot, internal);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
}

const read = (dir: string) => JSON.parse(readFileSync(join(dir, SCORER_INPUTS_FILENAME), "utf8"));

describe("scorer-inputs.json (#16233)", () => {
  it("split grava a marca; merge acrescenta os finalistas, separados do bônus", () => {
    withEdition((_dataRoot, internal) => {
      const reviewed = join(internal, "tmp-dates-reviewed.json");
      writeFileSync(
        reviewed,
        JSON.stringify({
          categorized: {
            lancamento: [{ url: PRIMARY, title: "Post oficial", category: "lancamento" }],
            radar: [{ url: OTHER, title: "Matéria", category: "noticias" }],
          },
        }),
      );
      const pool = join(internal, "tmp-scoring-pool.json");
      const split = run("split-articles-for-scoring.ts", [
        "--categorized", reviewed,
        "--out-dir", join(internal, "scoring-chunks"),
        "--pool-out", pool,
      ]);
      assert.equal(split.status, 0, split.stderr);
      const afterSplit = read(internal);
      assert.equal(afterSplit.primary_source_annotation, "ok");
      assert.deepEqual(afterSplit.pool, [
        { url: PRIMARY, primary_source: true },
        { url: OTHER, primary_source: false },
      ]);
      assert.equal(afterSplit.finalists, undefined);

      const chunk = join(internal, "scoring-chunks", "scored-chunk-0.json");
      // O scorer não aplicou bônus nenhum: a marca tem de sobreviver mesmo assim.
      writeFileSync(chunk, JSON.stringify({ all_scored: [{ url: PRIMARY, score: 70 }, { url: OTHER, score: 80 }] }));
      const merge = run("merge-scored-chunks.ts", [
        "--categorized", pool,
        "--chunk-scores", chunk,
        "--allscored-out", join(internal, "tmp-allscored.json"),
        "--finalists-out", join(internal, "tmp-finalists.json"),
      ]);
      assert.equal(merge.status, 0, merge.stderr);
      assert.deepEqual(read(internal), {
        ...afterSplit,
        finalists: [
          { url: OTHER, score: 80, bucket: "radar" },
          { url: PRIMARY, score: 70, bucket: "lancamento" },
        ],
      });
    });
  });

  it("falha de escrita é aviso, sem lançar", () => {
    const missing = join(tmpdir(), "scorer-inputs-dir-inexistente", "x");
    assert.doesNotThrow(() => recordScorerPool(missing, [{ url: OTHER }], "ok"));
    assert.doesNotThrow(() => recordScorerFinalists(missing, [{ url: OTHER }], []));
    assert.equal(existsSync(missing), false);
  });

  it("merge sem registro do split grava anotação 'unknown'; finalists null fica de fora", () => {
    withEdition((_dataRoot, internal) => {
      recordScorerFinalists(internal, [{ url: OTHER }], null);
      assert.deepEqual(read(internal), {
        primary_source_annotation: "unknown",
        pool: [{ url: OTHER, primary_source: false }],
      });
    });
  });

  it("o GC de edição fechada preserva o arquivo e apaga o tmp-finalists", () => {
    withEdition((dataRoot, internal) => {
      writeFileSync(join(internal, ".step-6-done.json"), "{}");
      writeFileSync(join(internal, "tmp-finalists.json"), "{}");
      recordScorerPool(internal, [{ url: OTHER }], "ok");
      const paths = collectCandidates(dataRoot).candidates.map((c) => c.relPath);
      assert.ok(paths.some((p) => p.endsWith("tmp-finalists.json")), "edição tem de contar como fechada");
      assert.ok(!paths.some((p) => p.endsWith(SCORER_INPUTS_FILENAME)));
    });
  });
});
