#!/usr/bin/env tsx
/**
 * regenerate-memory-index.ts (#7533, #17939)
 *
 * CLI fino: regrava `MEMORY.md` e acrescenta, num bloco final
 * `## Recentes (não classificadas)`, toda memória `*.md` do diretório que o
 * índice ainda não cita (lógica pura em `scripts/lib/memory-index.ts`).
 *
 * A curadoria é o que está no `MEMORY.md`: ele é relido antes de regravar e o
 * manifesto (`_index.json`) passa a espelhá-lo. O manifesto só vale sozinho
 * quando não há `MEMORY.md`; para aplicar uma reorganização feita nele,
 * renomeie o `MEMORY.md` antes. Se alguma linha do `MEMORY.md` não puder ser
 * preservada na mesma seção (formato ilegível, texto solto), nada é escrito.
 *
 * Uso:
 *   npx tsx scripts/regenerate-memory-index.ts --memory-dir <dir> [--dry-run] \
 *     [--manifest <path>] [--out <path>] [--discarded <arquivo1,arquivo2>] [--allow-dead-links]
 *
 * Defaults: --manifest = <memory-dir>/_index.json, --out = <memory-dir>/MEMORY.md.
 * Com --out em outro caminho, é uma prévia: a curadoria segue vindo do
 * MEMORY.md, o arquivo de saída é regravado e o manifesto não muda.
 * --dry-run mostra o diff do índice e do manifesto sem escrever.
 * --discarded lista arquivos a NUNCA colocar em "Recentes" mesmo quando não
 * classificados (memória descartada de propósito — sem essa lista, remoção não
 * é um fato sincronizável e o arquivo reaparece a cada regeneração, #7533).
 *
 * Exit codes:
 *   0 — ok
 *   1 — recusado: regravar perderia linha do índice atual (nada é escrito)
 *   2 — argumento/ambiente inválido, ou o índice aponta para arquivo que não
 *       existe (sem `--allow-dead-links`; nada é escrito)
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, join, basename } from "node:path";
import { parseArgs, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import {
  buildMemoryMd,
  diffIndex,
  findDeadRefs,
  findLostLines,
  generateMemoryMd,
  parseCuration,
  parseMemoryFrontmatter,
  type MemoryFileEntry,
  type MemoryManifest,
} from "./lib/memory-index.ts";

const GENERATED_HEADER =
  "<!-- GERADO AUTOMATICAMENTE por scripts/regenerate-memory-index.ts (#7533).\n" +
  "     Linha editada à mão é relida na próxima regeneração e copiada para o _index.json (#17939). -->\n";

function loadMemoryFiles(memoryDir: string, manifestFilename: string): MemoryFileEntry[] {
  const entries: MemoryFileEntry[] = [];
  for (const filename of readdirSync(memoryDir)) {
    if (!filename.endsWith(".md")) continue;
    if (filename === "MEMORY.md") continue;
    const content = readFileSync(join(memoryDir, filename), "utf-8");
    entries.push({ filename, frontmatter: parseMemoryFrontmatter(content) });
  }
  return entries.filter((e) => e.filename !== manifestFilename);
}

export function runRegenerate(argv: string[]): number {
  if (refuseDryRunValue(argv, "regenerate-memory-index.ts")) return 2;
  const { values, flags } = parseArgs(argv);
  const memoryDir = values["memory-dir"] ?? process.env.MEMORY_DIR;
  if (!memoryDir) {
    console.error("Uso: regenerate-memory-index.ts --memory-dir <dir> [--manifest <path>] [--out <path>] [--discarded a,b] [--dry-run]");
    return 2;
  }
  const manifestPath = resolve(values.manifest ?? join(memoryDir, "_index.json"));
  if (!existsSync(manifestPath)) {
    console.error(`Manifesto não encontrado em ${manifestPath} — rode extract-memory-index.ts primeiro`);
    return 2;
  }
  const saved: MemoryManifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
  const files = loadMemoryFiles(memoryDir, basename(manifestPath));
  const discardedFilenames = values.discarded
    ? values.discarded.split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  const indexPath = resolve(join(memoryDir, "MEMORY.md"));
  const outPath = resolve(values.out ?? indexPath);
  const current = existsSync(indexPath) ? readFileSync(indexPath, "utf-8") : "";
  let manifest = saved;
  if (current.trim()) {
    try {
      manifest = parseCuration(current);
    } catch (e) {
      console.error(`Recusado: não consigo reler ${indexPath} como curadoria. ${(e as Error).message}`);
      const lost = findLostLines(current, buildMemoryMd(saved, files, { discardedFilenames }));
      if (lost.length > 0) printLost(lost);
      else console.error("Nada foi escrito. Ajuste o MEMORY.md (#17939).");
      return 1;
    }
  }

  const dead = findDeadRefs(manifest, (file) => existsSync(join(memoryDir, file)));
  if (dead.length > 0) {
    console.error(`O índice (${current.trim() ? indexPath : manifestPath}) aponta para ${dead.length} arquivo(s) que não existem:`);
    for (const file of dead) console.error(`  ${file}`);
    if (!flags.has("allow-dead-links")) {
      console.error("Nada foi escrito. Corrija o índice, ou passe --allow-dead-links (#16525).");
      return 2;
    }
  }

  const output = `${GENERATED_HEADER}${buildMemoryMd(manifest, files, { discardedFilenames })}\n`;
  const lost = findLostLines(current, output);
  if (lost.length > 0) {
    console.error(`Recusado: regravar ${outPath} não preservaria o índice atual.`);
    printLost(lost);
    return 1;
  }

  const replaced = findLostLines(generateMemoryMd(saved), output);
  if (replaced.length > 0) {
    console.log(`${replaced.length} linha(s) do manifesto diferem do MEMORY.md, que prevalece (#17939):`);
    for (const line of replaced) console.log(`  ${line}`);
  }
  const writeManifest = outPath === indexPath && JSON.stringify(manifest) !== JSON.stringify(saved);

  if (flags.has("dry-run")) {
    console.log(`[dry-run] ${outPath}:`);
    for (const line of diffIndex(current, output)) console.log(line);
    if (writeManifest) {
      console.log(`[dry-run] ${manifestPath}:`);
      for (const line of diffIndex(generateMemoryMd(saved), generateMemoryMd(manifest))) console.log(line);
    }
    console.log("[dry-run] nada foi escrito.");
    return 0;
  }

  if (writeManifest) writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  writeFileSync(outPath, output, "utf-8");
  console.log(`MEMORY.md regenerado: ${manifest.blocks.length} blocos curados, ${files.length} arquivos no diretório → ${outPath}`);
  return 0;
}

function printLost(lost: string[]): void {
  console.error(`Seriam perdidas ou mudariam de seção ${lost.length} linha(s):`);
  for (const line of lost) console.error(`  ${line}`);
  console.error("Nada foi escrito. Ajuste essas linhas no MEMORY.md (#17939).");
}

if (isMainModule(import.meta.url)) {
  process.exit(runRegenerate(process.argv.slice(2)));
}
