#!/usr/bin/env node
/**
 * scripts/pull-master.ts (#15573, recorrência do #12223)
 *
 * Atualiza o checkout principal em `master` como um `git pull --ff-only`, mas
 * sem travar nas cópias locais do snapshot de audiência que o master acabou
 * de receber.
 *
 * Causa (#12223, #15573): o Stage 0 (passo 0i) regrava
 * `context/audience-profile.md` e cria `docs/audience-history/AAAA-MM-DD.md`
 * no checkout onde a edição roda, e `commit-audience-snapshot.ts` leva o
 * snapshot ao master por uma PR própria, sem limpar o checkout: a edição do
 * dia lê o profile nas Etapas 1-2 (docstring de
 * `scripts/lib/audience-snapshot-pr.ts`). Mergeada essa PR, as cópias locais
 * (idênticas ao master) colidem com o pull. Só dois caminhos as descartavam:
 * o `sync-code.ts` (#11562/#13852) e o pull do trem
 * (`syncLocalCheckoutAfterMerge`, #12223). O sync da Fase 0 e o pull
 * pós-merge de `/diaria-develop` e `/diaria-overnight` eram `git pull` cru:
 * foi esse o pull que recusou na rodada 261213b (Neo), com o snapshot de
 * 13/12 idêntico ao de origin/master.
 *
 * Este script é o mesmo `syncLocalCheckoutAfterMerge` do trem, exposto como
 * CLI para esses passos: `git fetch origin master`; com o checkout em
 * `master`, `git pull --ff-only origin master`; recusado por colisão, descarta
 * só as cópias com bytes IDÊNTICOS a origin/master (tudo-ou-nada, sem perda:
 * o pull escreveria os mesmos bytes) e repete o pull uma vez. Cópia que
 * difere do master, ou qualquer outra sujeira, fica intocada e o pull segue
 * recusado (exit 1). Fora de `master` não faz checkout nem pull (a branch é
 * de outra sessão): imprime o aviso e sai 1. Nunca stash, nunca force.
 *
 * Uso: npx tsx scripts/pull-master.ts [--root DIR]
 * Saída: exit 0 + `pull-master: ok (HEAD {sha})`; exit 1 + o aviso em stderr.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { createRealTrainRunner, syncLocalCheckoutAfterMerge, type TrainRunner } from "./lib/merge-train-live.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

export interface PullMasterResult {
  ok: boolean;
  /** Linha a imprimir: `ok (HEAD …)` ou o aviso do pull. */
  message: string;
}

export function pullMaster(runner: TrainRunner): PullMasterResult {
  const note = syncLocalCheckoutAfterMerge(runner);
  if (note !== null) return { ok: false, message: note };
  const head = runner.exec("git", ["rev-parse", "HEAD"]);
  return { ok: true, message: `ok (HEAD ${head.ok ? head.stdout.trim() : "ilegível"})` };
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "pull-master.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  const root = resolve(getStringArg(process.argv.slice(2), "root") ?? resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  const result = pullMaster(createRealTrainRunner(root));
  if (result.ok) {
    console.log(`pull-master: ${result.message}`);
  } else {
    console.error(`pull-master: ${result.message}`);
    process.exit(1);
  }
}
