#!/usr/bin/env tsx
/**
 * undo-destaque-change.ts (#17637)
 *
 * Desfaz a última troca ou reordenação de destaque (`swap-destaque`, inclusive
 * `--restore`, `swap-destaques`, `reorder-destaques`). Repetir desfaz a
 * anterior. Arquivo que mudou depois da operação faz parar sem gravar;
 * `--force` prossegue e guarda a versão atual (`saved_current_to`).
 *
 * Uso: undo-destaque-change.ts (--edition-dir DIR | --edition AAMMDD) [--list] [--dry-run] [--force]
 * Exit 1: recusado, nada a desfazer ou falha; 2: uso.
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, isMainModule, parseArgs, refuseDryRunValue, type CliSpec } from "./lib/cli-args.ts";
import { listUndoEntries, undoLastDestaqueChange } from "./lib/destaque-undo-journal.ts";
import { resolveEditionDir } from "./lib/find-current-edition.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE =
  "Uso: undo-destaque-change.ts (--edition-dir DIR | --edition AAMMDD) [--list] [--dry-run] [--force]";

export const CLI_SPEC: CliSpec = {
  script: "scripts/undo-destaque-change.ts",
  values: ["edition-dir", "edition"],
  booleans: ["list", "dry-run", "force"],
  usage: USAGE,
  errorExit: 2,
};

function main(): void {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  if (refuseDryRunValue(argv, "undo-destaque-change")) {
    process.exitCode = 2;
    return;
  }
  const { values, flags } = parseArgs(argv);
  const dir = values["edition-dir"]
    ? resolve(values["edition-dir"])
    : values.edition
      ? resolveEditionDir(resolve(ROOT, "data", "editions"), values.edition)
      : "";
  if (!dir || !existsSync(dir)) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (flags.has("list")) {
    const entries = listUndoEntries(dir).map((e) => ({
      seq: e.seq,
      op: e.op,
      args: e.args,
      created_at: e.created_at,
      undone_at: e.undone_at ?? null,
      files: e.files.map((f) => f.path),
    }));
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  const r = undoLastDestaqueChange(dir, { force: flags.has("force"), dryRun: flags.has("dry-run") });
  console.log(JSON.stringify(r, null, 2));
  if (r.status === "nothing") {
    console.error("Nada a desfazer: nenhuma troca ou reordenação registrada nesta edição.");
    process.exitCode = 1;
  } else if (r.status === "refused") {
    console.error(
      `Nada foi gravado. Estes arquivos mudaram depois do ${r.op} e voltariam à versão anterior:\n  ` +
        `${r.changed_since.join("\n  ")}\n` +
        "Confira com o editor. --force desfaz assim mesmo e guarda a versão atual deles.",
    );
    process.exitCode = 1;
  } else if (r.saved_current_to) {
    console.error(`AVISO: a versão atual de ${r.changed_since.join(", ")} ficou em ${r.saved_current_to}.`);
  }
  if (r.status !== "refused" && r.left_as_is.length > 0) {
    console.error(
      `AVISO: mudaram depois do ${r.op} e NÃO são desfeitos (conferir se ainda falam do destaque que saiu): ` +
        r.left_as_is.join(", "),
    );
  }
}

if (isMainModule(import.meta.url)) main();
