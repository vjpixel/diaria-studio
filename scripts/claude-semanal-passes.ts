#!/usr/bin/env node
/**
 * scripts/claude-semanal-passes.ts (#15428)
 *
 * Carimbos do humanizador e da Clarice no rascunho do Claude em Dia
 * (`data/claude-semanal/{AAMMDD}/_internal/02-draft.json`) e a checagem de
 * folga do envio. Lógica pura em `scripts/lib/claude-semanal-passes.ts`.
 *
 *   status     O que já passou sobre o texto atual. Rodar no início do Passo 4
 *              (retomada): `falta` diz o que rodar; carimbo de texto que mudou
 *              depois não vale (`texto_mudou: true`).
 *   humanized  Carimba o fim do humanizador (`humanizado_at`). Zera a Clarice.
 *              No-op se o humanizador já está carimbado sobre o texto atual
 *              (retomada que repete o carimbo, #15532).
 *   clarice    Carimba o fim da Clarice (`clarice_at`). Com `--indisponivel
 *              "motivo"` grava que ela não revisou (exit 6 do REST), para o
 *              gate avisar; a retomada tenta a Clarice de novo.
 *   slot       Folga até o envio configurado (`kit_claude_semanal`, domingo
 *              18:00 BRT): `curto` abaixo de 120 min (`claudeSlotCurto` no
 *              gate do pacote), `late` com o horário já passado. Só informa.
 *
 * Uso:
 *   npx tsx scripts/claude-semanal-passes.ts status    --week 261213
 *   npx tsx scripts/claude-semanal-passes.ts humanized --week 261213
 *   npx tsx scripts/claude-semanal-passes.ts clarice   --week 261213 [--indisponivel "motivo"]
 *   npx tsx scripts/claude-semanal-passes.ts slot      --week 261213 [--now 2026-12-13T09:30:00Z]
 *
 * `--path` troca o rascunho lido (default: o da semana sob `--data-root`, que
 * por padrão é a raiz do repo). Saída: JSON no stdout. Exit 0 ok, 1 rascunho
 * ausente/ilegível, 2 uso errado ou passe fora de ordem.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { getStringArg, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import {
  ClaudeSemanalPassesError,
  claudeSemanalPassesStatus,
  claudeSemanalSlot,
  markClaudeSemanalClarice,
  markClaudeSemanalHumanized,
} from "./lib/claude-semanal-passes.ts";
import { claudeSemanalPaths, loadClaudeSemanalConfig } from "./lib/claude-semanal-store.ts";
refuseDryRunEntrypoint(import.meta.url, "claude-semanal-passes.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USO =
  "Uso: npx tsx scripts/claude-semanal-passes.ts status|humanized|clarice|slot --week AAMMDD [--path 02-draft.json] [--indisponivel motivo] [--now ISO]";

export interface PassesCliDeps {
  rootDir: string;
  now: () => Date;
  out: (s: string) => void;
  err: (s: string) => void;
}

const defaultDeps: PassesCliDeps = {
  rootDir: ROOT,
  now: () => new Date(),
  out: (s) => console.log(s),
  err: (s) => console.error(s),
};

export function main(argv: string[] = process.argv.slice(2), deps: PassesCliDeps = defaultDeps): number {
  const cmd = argv[0];
  const rest = argv.slice(1);
  let week: string | undefined;
  let pathArg: string | undefined;
  let indisponivel: string | undefined;
  let nowArg: string | undefined;
  let dataRoot: string | undefined;
  try {
    week = getStringArg(rest, "week", { example: "261213" });
    pathArg = getStringArg(rest, "path", { example: "02-draft.json" });
    indisponivel = getStringArg(rest, "indisponivel", { example: '"MCP e REST fora"' });
    nowArg = getStringArg(rest, "now", { example: "2026-12-13T09:30:00Z" });
    dataRoot = getStringArg(rest, "data-root", { example: "." });
  } catch (e) {
    deps.err(`ERRO: ${(e as Error).message}`);
    return 2;
  }
  if (!cmd || !["status", "humanized", "clarice", "slot"].includes(cmd) || !week || !/^\d{6}$/.test(week)) {
    deps.err(USO);
    return 2;
  }
  const now = nowArg ? new Date(nowArg) : deps.now();
  if (Number.isNaN(now.getTime())) {
    deps.err(`ERRO: --now inválido: ${nowArg}`);
    return 2;
  }

  if (cmd === "slot") {
    try {
      const { config } = loadClaudeSemanalConfig(deps.rootDir);
      deps.out(JSON.stringify({ week, ...claudeSemanalSlot(week, config.sendTimeBrt, now) }));
      return 0;
    } catch (e) {
      deps.err(`ERRO: ${(e as Error).message}`);
      return 2;
    }
  }

  const path = pathArg ? resolve(pathArg) : claudeSemanalPaths(resolve(dataRoot ?? deps.rootDir), week).draftPath;
  if (!existsSync(path)) {
    deps.err(`ERRO: rascunho ausente: ${path}`);
    return 1;
  }
  let draft: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("não é um objeto JSON");
    draft = parsed as Record<string, unknown>;
  } catch (e) {
    deps.err(`ERRO: ${path} ilegível: ${(e as Error).message}`);
    return 1;
  }
  if (draft.week !== week) {
    deps.err(`ERRO: o rascunho é da semana ${JSON.stringify(draft.week)}, não ${week}`);
    return 2;
  }

  if (cmd === "status") {
    deps.out(JSON.stringify({ week, path, ...claudeSemanalPassesStatus(draft) }));
    return 0;
  }
  try {
    const next =
      cmd === "humanized" ? markClaudeSemanalHumanized(draft, now) : markClaudeSemanalClarice(draft, now, indisponivel);
    writeFileAtomic(path, JSON.stringify(next, null, 2) + "\n");
    deps.out(JSON.stringify({ week, path, ...claudeSemanalPassesStatus(next) }));
    return 0;
  } catch (e) {
    deps.err(`ERRO: ${(e as Error).message}`);
    return e instanceof ClaudeSemanalPassesError ? 2 : 1;
  }
}

if (isMainModule(import.meta.url)) process.exit(main());
