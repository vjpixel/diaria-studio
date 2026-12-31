#!/usr/bin/env node
/**
 * SHIM de compatibilidade (#14121). O runner da edição agendada mudou para
 * `scripts/edicao-agendada/run-scheduled-edicao.ts`; este caminho continua
 * funcionando para units systemd, tasks e wrappers já instalados que o citam.
 * Re-exporta tudo e, rodado como script, executa o mesmo CLI. Código novo
 * importa e invoca o caminho novo. Trava: `test/edicao-agendada-shims-14121.test.ts`.
 */
import { isMainModule, refuseDryRun } from "../lib/cli-args.ts";
import { runCli } from "../edicao-agendada/run-scheduled-edicao.ts";
import { loadProjectEnvForCli } from "../lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

export * from "../edicao-agendada/run-scheduled-edicao.ts";

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "overnight/run-scheduled-edicao.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) runCli();
