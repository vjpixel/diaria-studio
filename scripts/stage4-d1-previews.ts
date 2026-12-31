#!/usr/bin/env tsx
/**
 * stage4-d1-previews.ts (#15195)
 *
 * CLI dos passos §4c.1b (URL prevista do bloco WhatsApp) e §4c.1c (sugestão de
 * meta description) de `.claude/agents/orchestrator-stage-4.md`: lê o D1 de
 * `{edition-dir}/02-reviewed.md` (`parseDestaques`) e imprime UMA linha JSON
 * com os dois valores.
 *
 * Existe porque o playbook mandava computar os dois num `npx tsx -e "…"` de
 * várias linhas, e no Windows (Git Bash, `npx.cmd`) essa forma sai com exit 0
 * sem executar nada (261210, #15195): o gate saía sem a URL e sem a sugestão,
 * sem erro. O §4c.1c ainda pedia ao agente colar o corpo do D1 como JSON dentro
 * do código, outra fonte de quebra. Aqui o D1 sai do arquivo, e toda execução
 * bem-sucedida imprime a linha; ausência de saída nunca é "valor vazio".
 *
 * A persistência continua com `scripts/lib/stage4-capture-state.ts` (#5414):
 * este script só computa.
 *
 * Uso:
 *   npx tsx scripts/stage4-d1-previews.ts --edition-dir DIR [--edition AAMMDD]
 *
 * `--edition` default: o nome da pasta (`.../2612/261212` → `261212`).
 *
 * Saída (stdout): {"edition","d1_title","whatsapp_url","meta_description_suggestion"}
 * — `meta_description_suggestion` é `""` quando o corpo do D1 não tem prosa
 * aproveitável (mesmo contrato do §4c.1c).
 *
 * Exit codes:
 *   0  valores emitidos
 *   1  `02-reviewed.md` ausente/ilegível ou sem DESTAQUE 1
 *   2  argumento inválido
 */

import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isMainModule, parseArgs } from "./lib/cli-args.ts";
import { parseDestaques } from "./lib/destaques-parse.ts";
import { buildMetaDescriptionSuggestion } from "./lib/meta-description.ts";
import { buildWhatsappEditionUrl } from "./lib/newsletter-render-html.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

export interface D1Previews {
  edition: string;
  d1_title: string;
  whatsapp_url: string;
  meta_description_suggestion: string;
}

/** Pure: computa os 2 valores a partir do markdown revisado. `null` = sem D1. */
export function computeD1Previews(reviewedMd: string, edition: string): D1Previews | null {
  const destaques = parseDestaques(reviewedMd);
  const d1 = destaques.find((d) => d.n === 1) ?? null;
  if (!d1) return null;
  return {
    edition,
    d1_title: d1.title,
    whatsapp_url: buildWhatsappEditionUrl(edition, d1.title),
    meta_description_suggestion: buildMetaDescriptionSuggestion({ body: d1.body }) ?? "",
  };
}

const USAGE = "Uso: stage4-d1-previews.ts --edition-dir DIR [--edition AAMMDD]";

export function main(argv: string[] = process.argv.slice(2)): void {
  const { values } = parseArgs(argv);
  const editionDir = values["edition-dir"];
  if (!editionDir) {
    console.error(USAGE);
    process.exit(2);
  }
  const edition = values.edition ?? basename(resolve(editionDir));
  if (!/^\d{6}$/.test(edition)) {
    console.error(`stage4-d1-previews: edição inválida "${edition}" — passe --edition AAMMDD. ${USAGE}`);
    process.exit(2);
  }
  const mdPath = join(editionDir, "02-reviewed.md");
  let md: string;
  try {
    md = readFileSync(mdPath, "utf8");
  } catch (err) {
    console.error(`stage4-d1-previews: falha ao ler ${mdPath} — ${(err as Error).message}`);
    process.exit(1);
  }
  const out = computeD1Previews(md, edition);
  if (!out) {
    console.error(`stage4-d1-previews: ${mdPath} sem DESTAQUE 1`);
    process.exit(1);
  }
  console.log(JSON.stringify(out));
}

if (isMainModule(import.meta.url)) main();
