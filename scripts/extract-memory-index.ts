#!/usr/bin/env tsx
/**
 * extract-memory-index.ts (#7533)
 *
 * CLI fino: lê um `MEMORY.md` existente e escreve o manifesto de curadoria
 * extraído (`_index.json`) — o "extrator one-shot" mencionado na issue,
 * agora versionado. Fecha o round-trip com `regenerate-memory-index.ts`.
 *
 * O diretório de memória (`~/.claude/projects/{slug}/memory/`) fica FORA
 * deste repo git e o caminho varia por máquina/usuário (o slug deriva do
 * caminho do projeto, o nome de usuário do Windows muda entre máquinas —
 * ver issue #7533, achado da unificação manual 260906). Por isso o path é
 * sempre um argumento explícito ou variável de ambiente, nunca hardcoded.
 *
 * Uso:
 *   npx tsx scripts/extract-memory-index.ts --memory-dir <dir> [--out <path>]
 *   # ou
 *   MEMORY_DIR=<dir> npx tsx scripts/extract-memory-index.ts
 *
 * --dry-run mostra o diff do manifesto sem escrever. É o caminho para um
 * `_index.json` defasado voltar a refletir o `MEMORY.md` (#17939).
 *
 * Default de --out: <memory-dir>/_index.json
 *
 * Exit codes:
 *   0 — ok
 *   1 — recusado: o manifesto não preservaria alguma linha do MEMORY.md
 *   2 — argumento/ambiente inválido (memory-dir ausente ou sem MEMORY.md)
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { parseArgs, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { diffIndex, findLostLines, generateMemoryMd, parseCuration } from "./lib/memory-index.ts";

export function resolveMemoryDir(values: Record<string, string>): string | undefined {
  return values["memory-dir"] ?? process.env.MEMORY_DIR;
}

export function runExtract(argv: string[]): number {
  if (refuseDryRunValue(argv, "extract-memory-index.ts")) return 2;
  const { values, flags } = parseArgs(argv);
  const memoryDir = resolveMemoryDir(values);
  if (!memoryDir) {
    console.error("Uso: extract-memory-index.ts --memory-dir <dir> [--out <path>] (ou env MEMORY_DIR)");
    return 2;
  }
  const memoryMdPath = join(memoryDir, "MEMORY.md");
  if (!existsSync(memoryMdPath)) {
    console.error(`MEMORY.md não encontrado em ${memoryMdPath}`);
    return 2;
  }
  const raw = readFileSync(memoryMdPath, "utf-8");
  let manifest;
  try {
    // #7845: sem o cabeçalho gerado no título, senão ele cresce a cada ciclo.
    manifest = parseCuration(raw);
  } catch (e) {
    // #7601: a mensagem de `extractManifest` já traz linha + o que era
    // esperado — só prefixamos o arquivo real (o erro em si é agnóstico de
    // caminho, puro) em vez de deixar a stack trace crua até o console.
    console.error(`Falha ao extrair ${memoryMdPath}: ${(e as Error).message}`);
    return 2;
  }
  const lost = findLostLines(raw, generateMemoryMd(manifest));
  if (lost.length > 0) {
    console.error(`Recusado: o manifesto não preservaria ${lost.length} linha(s) de ${memoryMdPath}:`);
    for (const line of lost) console.error(`  ${line}`);
    return 1;
  }
  const outPath = resolve(values.out ?? join(memoryDir, "_index.json"));
  if (flags.has("dry-run")) {
    const saved = existsSync(outPath) ? generateMemoryMd(JSON.parse(readFileSync(outPath, "utf-8"))) : "";
    console.log(`[dry-run] ${outPath}:`);
    for (const line of diffIndex(saved, generateMemoryMd(manifest))) console.log(line);
    console.log("[dry-run] nada foi escrito.");
    return 0;
  }
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  console.log(`Manifesto extraído: ${manifest.blocks.length} blocos → ${outPath}`);
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exit(runExtract(process.argv.slice(2)));
}
