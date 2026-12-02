#!/usr/bin/env node
/**
 * scripts/check-plano-gratuito-selo.ts (#14538)
 *
 * Lint do selo "Plano gratuito: sim/não" num guia do Manual de Bolso em
 * Markdown (fonte do PDF, `data/manual-de-bolso/{AAMM}-{slug}/*.md`). Cada
 * linha com o selo precisa citar o link oficial que o sustenta, na mesma linha
 * ou numa linha "Fonte:" logo abaixo, e todo link citado ali precisa ser
 * oficial (`isPlanoGratuitoSourceUrl`: site do fabricante ou página da
 * Anthropic/Claude). Regra:
 * `context/selo-plano-gratuito.md`.
 *
 * O Claude em Dia e o Atualiza AI têm a trava dentro do próprio pipeline
 * (`publish-claude-semanal-kit.ts` e `circle-stack-copy.ts`); o Manual de Bolso
 * ainda não tem rotina versionada (#14545), então a trava é este comando,
 * rodado antes de gerar o PDF.
 *
 * Uso:
 *   npx tsx scripts/check-plano-gratuito-selo.ts --file data/manual-de-bolso/2612-guia-de-prompts/guia-de-prompts.md
 *
 * Saída: exit 0 sem problema (imprime quantos selos conferiu), exit 1 com a
 * lista de problemas, exit 2 em uso errado ou arquivo ilegível.
 */
import { readFileSync } from "node:fs";
import { getStringArg, isMainModule } from "./lib/cli-args.ts";
import { isPlanoGratuitoSourceUrl } from "./lib/plano-gratuito-fontes.ts";
import { guideSeloProblems } from "./lib/plano-gratuito-selo.ts";

/** Pure: quantas linhas do guia levam o selo. */
export function countGuideSelos(markdown: string): number {
  return markdown.split(/\r?\n/).filter((l) => /\bplano\s+gratuito\s*:\s*(sim|n[ãa]o)\b/i.test(l)).length;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let file: string | undefined;
  try {
    file = getStringArg(argv, "file", { example: "guia.md" });
  } catch (e) {
    console.error(`ERRO: ${(e as Error).message}`);
    return 2;
  }
  if (!file) {
    console.error("Uso: npx tsx scripts/check-plano-gratuito-selo.ts --file guia.md");
    return 2;
  }
  let md: string;
  try {
    md = readFileSync(file, "utf8");
  } catch (e) {
    console.error(`ERRO: não consegui ler ${file}: ${(e as Error).message}`);
    return 2;
  }
  const problems = guideSeloProblems(md, isPlanoGratuitoSourceUrl);
  if (problems.length > 0) {
    console.error(`Selo de plano gratuito recusado em ${file}:`);
    for (const p of problems) console.error(`  - ${p}`);
    return 1;
  }
  console.log(`OK: ${countGuideSelos(md)} selo(s) de plano gratuito com fonte oficial em ${file}.`);
  return 0;
}

if (isMainModule(import.meta.url)) process.exit(main());
