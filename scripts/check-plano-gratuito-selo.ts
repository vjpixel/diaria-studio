#!/usr/bin/env node
/**
 * scripts/check-plano-gratuito-selo.ts (#14538)
 *
 * Lint do selo de plano num guia do Manual de Bolso em Markdown (fonte do
 * PDF, `data/manual-de-bolso/{AAMM}-{slug}/*.md`): `Plano gratuito: sim` ou,
 * no lugar de "não", os planos em que o recurso vale, `Planos: Pro, Max e
 * Team` / `Plano: Enterprise` (#15501, mesmo formato do Claude em Dia e do
 * Atualiza AI, #15399; a linha antiga `Plano gratuito: não` é recusada). Cada
 * selo precisa:
 *   - citar o link oficial que o sustenta, na mesma linha ou numa linha
 *     "Fonte:" logo abaixo (`isPlanoGratuitoSourceUrl`: site do fabricante ou
 *     página da Anthropic/Claude);
 *   - trazer, entre aspas, o trecho literal da fonte, que fala do plano na
 *     direção do valor ("sim" cita o gratuito, a lista cita plano pago e
 *     NOMEIA cada plano listado);
 *   - e esse trecho tem de estar na página do link (o lint busca a página).
 * A lista sai em ordem de preço, com "Plano:" no singular para um só.
 * "Alternativa gratuita" num passo só entra com o próprio selo "sim" e fonte.
 * Regra: `context/selo-plano-gratuito.md`.
 *
 * O mesmo lint roda dentro de `publish-manual-de-bolso.ts` (dry-run e
 * `--push`), que recusa publicar o guia com selo sem fonte. Este comando é
 * para conferir o `.md` durante a escrita, antes de gerar o PDF.
 *
 * Uso:
 *   npx tsx scripts/check-plano-gratuito-selo.ts --file data/manual-de-bolso/2612-guia-de-prompts/guia-de-prompts.md
 *   npx tsx scripts/check-plano-gratuito-selo.ts --file guia.md --offline   # sem buscar as páginas
 *
 * `--offline` pula só a conferência do trecho contra a página (e avisa); as
 * outras travas rodam igual.
 *
 * Saída: exit 0 sem problema (imprime quantos selos conferiu e avisa se o guia
 * não diz no topo se roda no plano gratuito), exit 1 com a lista de problemas,
 * exit 2 em uso errado ou arquivo ilegível.
 */
import { readFileSync } from "node:fs";
import { getStringArg, hasFlag, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { checkGuideSelos, defaultFetchSourceHtml, type FetchSourceHtml } from "./lib/plano-gratuito-guia.ts";
import { countGuideSelos } from "./lib/plano-gratuito-selo.ts";
refuseDryRunEntrypoint(import.meta.url, "check-plano-gratuito-selo.ts"); // #17821

export { countGuideSelos };

export async function main(
  argv: string[] = process.argv.slice(2),
  fetchHtml: FetchSourceHtml = defaultFetchSourceHtml,
): Promise<number> {
  let file: string | undefined;
  try {
    file = getStringArg(argv, "file", { example: "guia.md" });
  } catch (e) {
    console.error(`ERRO: ${(e as Error).message}`);
    return 2;
  }
  if (!file) {
    console.error("Uso: npx tsx scripts/check-plano-gratuito-selo.ts --file guia.md [--offline]");
    return 2;
  }
  let md: string;
  try {
    md = readFileSync(file, "utf8");
  } catch (e) {
    console.error(`ERRO: não consegui ler ${file}: ${(e as Error).message}`);
    return 2;
  }
  const offline = hasFlag(argv, "offline");
  const { problems, semSeloNoTopo, verificadoNaFonte } = await checkGuideSelos(md, offline ? "offline" : fetchHtml);
  if (problems.length > 0) {
    console.error(`Selo de plano gratuito recusado em ${file}:`);
    for (const p of problems) console.error(`  - ${p}`);
    return 1;
  }
  if (semSeloNoTopo) {
    console.error(`AVISO: o guia não diz no topo se roda no plano gratuito. Sem fonte oficial que confirme, fica sem selo (#14538).`);
  }
  if (!verificadoNaFonte && countGuideSelos(md) > 0) {
    console.error("AVISO: --offline: o trecho de cada selo NÃO foi conferido contra a página da fonte.");
  }
  console.log(`OK: ${countGuideSelos(md)} selo(s) de plano gratuito com fonte oficial em ${file}.`);
  return 0;
}

if (isMainModule(import.meta.url)) main().then((code) => process.exit(code));
