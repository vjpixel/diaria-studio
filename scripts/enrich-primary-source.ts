/**
 * enrich-primary-source.ts (#487)
 *
 * Pós-processa o output do `categorize.ts`: detecta artigos da bucket "noticia"
 * que provavelmente são lançamentos (verbo + empresa conhecida no título) e
 * adiciona flags `launch_candidate: true` + `suggested_primary_domain` para
 * o editor revisar e (manualmente, por enquanto) substituir pela fonte oficial.
 *
 * Não faz fetch / web search — só sinaliza. A regra editorial #160 fica
 * responsabilidade do editor com base na flag. Versão futura pode integrar
 * `WebSearch` via agente.
 *
 * Uso:
 *   npx tsx scripts/enrich-primary-source.ts \
 *     --in data/editions/{AAMMDD}/_internal/tmp-categorized.json \
 *     --out data/editions/{AAMMDD}/_internal/tmp-categorized.json
 *
 * In-place também é seguro (input == output).
 *
 * Output: mesmo shape do input, com campos extras nos artigos da bucket
 * `radar` (#1629: ex-noticias) que casarem o detector. Imprime resumo no stderr.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { detectLaunchCandidate } from "./lib/launch-detect.ts";
import { parseArgsSimple, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
refuseDryRunEntrypoint(import.meta.url, "enrich-primary-source.ts"); // #17821

interface Article {
  url?: string;
  title?: string;
  summary?: string | null;
  category?: string;
  launch_candidate?: boolean;
  suggested_primary_domain?: string;
  matched_launch_keyword?: string;
  matched_company?: string;
  [key: string]: unknown;
}

interface Categorized {
  lancamento?: Article[];
  // #1629: buckets renomeados
  radar?: Article[];
  use_melhor?: Article[];
  video?: Article[];
  [key: string]: unknown;
}

export function enrichPrimarySource(
  input: Categorized,
): { output: Categorized; flagged: number } {
  if (!input.radar) return { output: input, flagged: 0 };
  let flagged = 0;
  const enriched = input.radar.map((a) => {
    // #1629: só artigos com category=noticias (excluir pesquisa do enrichment).
    // Pré-#1629 a bucket `noticias` só tinha articles de category=noticias,
    // mantém esse filtro semântico.
    if (a.category && a.category !== "noticias") return a;
    const det = detectLaunchCandidate(a);
    if (!det.is_candidate) return a;
    flagged++;
    return {
      ...a,
      launch_candidate: true,
      suggested_primary_domain: det.suggested_domain,
      matched_launch_keyword: det.matched_keyword,
      matched_company: det.matched_company,
    };
  });
  return { output: { ...input, radar: enriched }, flagged };
}

function parseCliArgs(argv: string[]) {
  const args = parseArgsSimple(argv);
  const inputPath = args.in ?? "";
  const outputPath = args.out ?? "";
  if (!inputPath) {
    console.error(
      "Uso: enrich-primary-source.ts --in <categorized.json> [--out <out.json>]",
    );
    process.exit(1);
  }
  return { inputPath, outputPath: outputPath || inputPath };
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const { inputPath, outputPath } = parseCliArgs(argv);
  const input: Categorized = JSON.parse(readFileSync(inputPath, "utf8"));
  const { output, flagged } = enrichPrimarySource(input);
  writeFileSync(outputPath, JSON.stringify(output, null, 2), "utf8");
  const total = (output.radar ?? []).length;
  console.error(
    `enrich-primary-source: ${flagged}/${total} notícia(s) sinalizadas como launch_candidate`,
  );
  if (flagged > 0) {
    for (const a of output.radar ?? []) {
      if (a.launch_candidate) {
        console.error(
          `  - ${a.title?.slice(0, 80)} → suggested: ${a.suggested_primary_domain}`,
        );
      }
    }
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
