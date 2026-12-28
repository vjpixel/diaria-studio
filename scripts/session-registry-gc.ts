#!/usr/bin/env node
/**
 * scripts/session-registry-gc.ts (#6130)
 *
 * Task periódica — GC de registros ENCERRADOS de `data/sessions/` (arquivo
 * de sessão real + suas cópias de conflito do OneDrive, e backups órfãos
 * sem arquivo real correspondente — "Defeito 1" da issue #6130). Wrapper
 * fino: toda a árvore de decisão vive em `garbageCollectSessions`/
 * `planSessionGc` (`scripts/lib/session-registry.ts`) — **nunca remove por
 * staleness de heartbeat sozinha** (ressalva do #6130: um registro
 * `stale: true` pode corresponder a uma sessão VIVA que só parou de bater
 * heartbeat; ver docstring de `decideSessionGc` pra árvore completa —
 * checagem de PID vivo na mesma máquina, janela conservadora de 7 dias
 * quando não há sinal de processo verificável).
 *
 * Uso:
 *   npx tsx scripts/session-registry-gc.ts                       # avalia + remove
 *   npx tsx scripts/session-registry-gc.ts --dry-run              # avalia + imprime, NÃO remove nada
 *   npx tsx scripts/session-registry-gc.ts --max-age-days 14      # override da janela conservadora (default 7)
 *
 * Antes do GC (#16848), move para `data/sessions/_conflitos-{AAMMDD}/` as
 * cópias `.conflictN` deste host que o original já supera (só `rename`), para
 * que o GC não apague o que dá para arquivar.
 *
 * Guard de máquina sem `data/` (sessão cloud, clone fresco): pulado
 * inteiramente — `planSessionGc`/`garbageCollectSessions` já são fail-soft
 * (diretório ausente → plano vazio), mas o guard evita até a tentativa.
 */
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, hasFlag, getIntArg, isMainModule, type CliSpec } from "./lib/cli-args.ts";
import {
  planSessionGc,
  garbageCollectSessions,
  clearPresenceForGcRemovals,
  planArchiveSupersededConflictCopies,
  archiveSupersededConflictCopies,
  type ArchiveConflictEntry,
} from "./lib/session-registry.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[session-registry-gc]";

const CLI_SPEC: CliSpec = {
  script: "scripts/session-registry-gc.ts",
  booleans: ["dry-run"],
  values: ["max-age-days"],
  numeric: ["max-age-days"],
  usage: [
    "uso: npx tsx scripts/session-registry-gc.ts [--dry-run] [--max-age-days <dias>] [--help | -h]",
    "Sem --dry-run REMOVE registros encerrados de data/sessions/.",
  ].join("\n"),
};

/** Linhas do log da etapa de cópias de conflito; a última é o resumo. @pure */
export function archiveLogLines(conflicts: readonly ArchiveConflictEntry[], isDryRun: boolean): string[] {
  const lines = conflicts.map((c) => {
    const verb =
      c.action === "kept"
        ? "conflito-mantido"
        : c.action === "failed"
          ? "conflito-falhou"
          : isDryRun
            ? "would-archive"
            : "conflito-arquivado";
    return `${LOG_PREFIX} ${verb} ${c.copy} — ${c.reason}`;
  });
  const archived = conflicts.filter((c) => c.action === "archived").length;
  const failed = conflicts.filter((c) => c.action === "failed").length;
  lines.push(
    `${LOG_PREFIX} ${isDryRun ? "--dry-run: " : ""}${archived}/${conflicts.length} cópia(s) de conflito ${isDryRun ? "seriam arquivadas" : "arquivadas"}${failed ? `, ${failed} falha(s) ao mover` : ""}.`,
  );
  return lines;
}

/** `root` só é parâmetro para o teste usar um `data/sessions/` temporário. */
export async function main(argv: string[] = process.argv.slice(2), root: string = ROOT): Promise<void> {
  const exit = applyCliAction(argv, CLI_SPEC);
  if (exit !== null) {
    process.exitCode = exit;
    return;
  }
  loadProjectEnv(root);
  const isDryRun = hasFlag(argv, "dry-run");
  const maxAgeDays = getIntArg(argv, "max-age-days", { min: 1 });
  const opts = maxAgeDays !== undefined ? { conservativeMaxAgeMs: maxAgeDays * 24 * 60 * 60 * 1000 } : {};

  if (!existsSync(resolve(root, "data"))) {
    console.log(`${LOG_PREFIX} data/ ausente nesta máquina (sessão cloud/clone fresco) — nada a fazer.`);
    return;
  }

  const conflicts = (isDryRun ? planArchiveSupersededConflictCopies : archiveSupersededConflictCopies)(root);
  for (const line of archiveLogLines(conflicts, isDryRun)) console.log(line);

  const plan = isDryRun ? planSessionGc(root, opts) : garbageCollectSessions(root, opts);
  for (const entry of plan) {
    const verb = isDryRun && entry.action === "removed" ? "would-remove" : entry.action;
    console.log(`${LOG_PREFIX} ${verb} ${entry.identity} (${entry.files.length} arquivo(s)) — ${entry.reason}`);
  }
  const removedCount = plan.filter((e) => e.action === "removed").length;
  console.log(
    `${LOG_PREFIX} ${isDryRun ? "--dry-run: " : ""}${removedCount}/${plan.length} identidade(s) ${isDryRun ? "seriam removidas" : "removidas"}.`,
  );
  // #13596: coordenadora removida pelo GC não deixa a presença no D1 viva
  // (fail-soft: falha do D1 vira aviso no stderr).
  if (!isDryRun) await clearPresenceForGcRemovals(root, plan);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
