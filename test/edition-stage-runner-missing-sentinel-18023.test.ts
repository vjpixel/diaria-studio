/**
 * #18023: stage que sai 0 sem gravar a sentinela guarda o fim da saída e repete
 * uma vez, sozinho.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEditionStages, STAGE_PLAN } from "../scripts/lib/edition-stage-runner.ts";

describe("#18023 saída 0 sem sentinela", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

  function run(completesOnCall: number) {
    const editionDir = mkdtempSync(join(tmpdir(), "stage-18023-"));
    dirs.push(editionDir);
    let calls = 0;
    const result = runEditionStages({
      aammdd: "261231",
      repoRootAbs: editionDir,
      editionDir,
      env: {},
      resolveClaudeBin: () => "/fake/bin/claude",
      plan: STAGE_PLAN.filter((s) => s.stage === 2),
      execFn: (() => {
        calls++;
        return `parei aguardando inspecao de link-verify-all.json (chamada ${calls})`;
      }) as unknown as typeof import("node:child_process").execFileSync,
      assertSentinelFn: () =>
        calls >= completesOnCall ? { ok: true } : { ok: false, reason: "sentinel_missing" },
      onProgress: () => {},
    });
    const log = readFileSync(join(editionDir, "_internal", "stage-2-sem-sentinela.log"), "utf8");
    return { result, calls, log };
  }

  it("repete uma vez, guarda o fim da 1ª saída e conclui", () => {
    const { result, calls, log } = run(2);
    assert.equal(calls, 2);
    assert.equal(result.exitCode, 0);
    assert.equal(result.outcomes[0].status, "ok");
    assert.match(log, /tentativa 1 ===\nparei aguardando inspecao de link-verify-all\.json \(chamada 1\)/);
    assert.doesNotMatch(log, /chamada 2/);
  });

  it("se a repetição também não conclui, falha como antes", () => {
    const { result, calls, log } = run(Number.POSITIVE_INFINITY);
    assert.equal(calls, 2);
    assert.equal(result.exitCode, 1);
    assert.equal(result.failedStage, 2);
    assert.match(result.outcomes[0].failureTail ?? "", /sentinela não foi escrita/);
    assert.match(log, /chamada 1[\s\S]*chamada 2/);
  });

  for (const reason of ["outputs_missing", "sentinel_malformed"] as const) {
    it(`${reason} (sentinela em disco) não repete nem grava o log`, () => {
      const editionDir = mkdtempSync(join(tmpdir(), "stage-18023-"));
      dirs.push(editionDir);
      let calls = 0;
      const result = runEditionStages({
        aammdd: "261231",
        repoRootAbs: editionDir,
        editionDir,
        env: {},
        resolveClaudeBin: () => "/fake/bin/claude",
        plan: STAGE_PLAN.filter((s) => s.stage === 2),
        execFn: (() => {
          calls++;
          return "fim";
        }) as unknown as typeof import("node:child_process").execFileSync,
        assertSentinelFn: () =>
          reason === "outputs_missing"
            ? { ok: false, reason, missingOutputs: ["02-reviewed.md"] }
            : { ok: false, reason, path: join(editionDir, "_internal", ".step-2-done.json"), detail: "json inválido" },
        onProgress: () => {},
      });
      assert.equal(calls, 1);
      assert.equal(result.exitCode, 1);
      assert.equal(existsSync(join(editionDir, "_internal", "stage-2-sem-sentinela.log")), false);
    });
  }
});
