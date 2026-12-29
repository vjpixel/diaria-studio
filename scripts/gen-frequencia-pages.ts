/** Grava as três páginas de resposta da pergunta de frequência (#16510). */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { buildFrequenciaPageHtml, frequenciaPagePath, FREQUENCIA_OPCOES } from "./lib/pergunta-frequencia.ts";
refuseDryRunEntrypoint(import.meta.url, "gen-frequencia-pages.ts"); // #17821

const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "workers", "site", "public");

if (isMainModule(import.meta.url)) {
  for (const { slug } of FREQUENCIA_OPCOES) {
    const out = resolve(PUBLIC_DIR, frequenciaPagePath(slug));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, buildFrequenciaPageHtml(slug), "utf8");
    console.log(`gen-frequencia-pages: ${out} escrito`);
  }
}
