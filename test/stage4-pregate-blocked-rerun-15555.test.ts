/**
 * test/stage4-pregate-blocked-rerun-15555.test.ts (#15555)
 *
 * Edição 261214: o pré-gate da Etapa 4 terminou BLOQUEADO
 * (`image-starry-night-detected`, Clarice indisponível). O editor decidiu e
 * reexecutou `run-edition-stages.ts --stage4-pre-gate`, e o runner pulou o
 * Stage 4 como "pré-gate já concluído": o marcador bloqueado (`completed:
 * true`, `usable: false`) valia como pronto, e o resumo nunca chegava a
 * `usable: true`. Workaround foi mover o marcador à mão.
 *
 * Regra protegida: só marcador USÁVEL pula o spawn. Marcador bloqueado
 * re-spawna o pré-gate; a pós-condição continua aceitando um spawn que
 * termina bloqueado (o spawn fez o trabalho dele, quem decide é o editor).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEditionStages, stage4PregateState } from "../scripts/lib/edition-stage-runner.ts";
import {
  checkStage4Pregate,
  snapshotStage4Pregate,
  writeStage4Pregate,
  type CheckRunner,
  PREGATE_SUMMARY_REL,
} from "../scripts/lib/stage4-pregate.ts";

const CLEAN: CheckRunner = (script) =>
  script === "lint-newsletter-md.ts"
    ? { status: 0, stdout: JSON.stringify({ stage: 4, passed: true, checks: [] }), stderr: "" }
    : { status: 0, stdout: "", stderr: "" };

function tmpEdition(): string {
  const dir = mkdtempSync(join(tmpdir(), "pregate-15555-"));
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), "# edição\nD1 texto\n");
  writeFileSync(join(dir, "03-social.md"), "## d1\npost\n");
  writeFileSync(join(dir, PREGATE_SUMMARY_REL), "## fact_check_block\n✅ ok\n");
  return dir;
}

function seal(dir: string, blocking: string[] = []): void {
  snapshotStage4Pregate(dir);
  writeStage4Pregate(dir, { runCheck: CLEAN, blocking });
}

function baseOpts(dir: string, execFn: unknown, progress: string[] = []) {
  return {
    aammdd: "261214",
    editionDir: dir,
    repoRootAbs: dir,
    resolveClaudeBin: () => "/fake/bin/claude",
    env: {} as NodeJS.ProcessEnv,
    plan: [{ stage: 4, skill: "diaria-4-revisao" }],
    stage4PreGate: true,
    execFn: execFn as typeof import("node:child_process").execFileSync,
    nowMs: () => 0,
    readEditionLockFn: () => null,
    onProgress: (m: string) => progress.push(m),
  };
}

describe("run-edition-stages --stage4-pre-gate: marcador bloqueado não conta como pronto (#15555)", () => {
  it("stage4PregateState separa concluído (blocked) de usável", () => {
    const dir = tmpEdition();
    try {
      seal(dir, ["image-starry-night-detected em D1 e D2"]);
      const st = stage4PregateState(dir, () => ({ ok: false, reason: "sentinel_missing" }) as never, checkStage4Pregate);
      assert.equal(st.pregateDone, true);
      assert.equal(st.pregateUsable, false);
      assert.equal(st.reason, "blocked");
      assert.deepEqual(st.blocking, ["image-starry-night-detected em D1 e D2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marcador com usable:false (bloqueado) + re-run = o pré-gate é re-executado e sai usável", () => {
    const dir = tmpEdition();
    try {
      seal(dir, ["image-starry-night-detected em D1 e D2", "Clarice indisponível"]);
      assert.equal(checkStage4Pregate(dir).reason, "blocked");

      const prompts: string[] = [];
      const progress: string[] = [];
      // O editor decidiu (falso positivo + aprovar sem Clarice): o re-spawn
      // grava o marcador sem bloqueio.
      const execFn = (_c: string, args: string[]) => {
        prompts.push(args[args.length - 1]);
        seal(dir);
        return "";
      };
      const r = runEditionStages(baseOpts(dir, execFn, progress));
      assert.equal(prompts.length, 1, "marcador bloqueado não pode pular o spawn do pré-gate");
      assert.equal(r.exitCode, 0);
      assert.equal(r.outcomes[0].status, "ok");
      assert.equal(checkStage4Pregate(dir).usable, true);
      assert.ok(
        progress.some((m) => /marcador anterior BLOQUEADO.*image-starry-night-detected.*reexecutando/.test(m)),
        progress.join(" | "),
      );
      assert.ok(!progress.some((m) => /SKIP stage 4/.test(m)), progress.join(" | "));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spawn que termina bloqueado de novo continua sendo ok (a pós-condição aceita o marcador bloqueado)", () => {
    const dir = tmpEdition();
    try {
      seal(dir, ["Clarice indisponível"]);
      const prompts: string[] = [];
      const execFn = (_c: string, args: string[]) => {
        prompts.push(args[args.length - 1]);
        seal(dir, ["Clarice indisponível"]);
        return "";
      };
      const r = runEditionStages(baseOpts(dir, execFn));
      assert.equal(prompts.length, 1);
      assert.equal(r.exitCode, 0);
      assert.equal(r.outcomes[0].status, "ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marcador usável para o conteúdo atual continua pulando o spawn", () => {
    const dir = tmpEdition();
    try {
      seal(dir);
      const prompts: string[] = [];
      const execFn = (_c: string, args: string[]) => {
        prompts.push(args[args.length - 1]);
        return "";
      };
      const r = runEditionStages(baseOpts(dir, execFn));
      assert.equal(prompts.length, 0);
      assert.equal(r.outcomes[0].status, "skipped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
