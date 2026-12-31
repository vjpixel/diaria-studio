/** #13927: troca explícita do 4º post no gate. Textos continuam sob revisão editorial.
 * Uso: npx tsx scripts/swap-use-melhor-post.ts --edition-dir data/editions/AAMMDD --url <url>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { loadUseMelhorPostConfigState } from "./lib/use-melhor-post.ts";
import { runSelectionWithSteps } from "./select-use-melhor-post.ts";
import { useMelhorUmShapeInstruction } from "./lib/use-melhor-isca.ts";
import { genUseMelhorCarousel } from "./gen-carousel-cards.ts";
import { renderUseMelhorSlides } from "./lib/use-melhor-carousel.ts";
import { assertBrandSerifAvailable } from "./lib/shared/assert-brand-font.ts";
import {
  agentUseMelhorCoverTitleTranslator,
  describeEnsureCoverTitlePt,
  ensureUseMelhorCoverTitlePt,
} from "./lib/use-melhor-cover-title-pt.ts"; // #14720
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "swap-use-melhor-post.ts"); // #17821

export async function swapUseMelhorPost(editionDir: string, url: string) {
  const config = loadUseMelhorPostConfigState(resolve(import.meta.dirname, ".."), basename(resolve(editionDir)));
  if (!config.enabled) throw new Error("4º post desligado — nada gravado");
  const selected = await runSelectionWithSteps(editionDir, config, { useReviewed: true, pickUrl: url });
  // Persistir antes das etapas derivadas: falha no render não pode apagar a pendência editorial.
  writeFileSync(resolve(editionDir, "_internal/use-melhor-refresh-pending.json"), JSON.stringify({ url: selected.state.item!.url }));
  console.log(
    "Reescreva # Social ## um e # Curto ## um para a nova fonte (tmps em _internal/03-social.tmp.md e 03-curto.tmp.md) e encaixe com `npx tsx scripts/splice-social-sections.ts --edition-dir <dir> --destaque um` (#15706); depois regenere carrossel e preview e rode refresh-use-melhor-post.ts --done. " +
      useMelhorUmShapeInstruction(selected.state.item, basename(resolve(editionDir))),
  );
  await assertBrandSerifAvailable("swap-use-melhor-post");
  // #14720: capa do 4º post sempre em português (item novo, título novo).
  const coverPt = ensureUseMelhorCoverTitlePt(editionDir, agentUseMelhorCoverTitleTranslator({ rootDir: resolve(import.meta.dirname, "..") }));
  const coverLine = describeEnsureCoverTitlePt(coverPt);
  if (coverLine) console.error(`swap-use-melhor-post: ${coverLine}`);
  const carousel = await genUseMelhorCarousel(editionDir, readFileSync(resolve(editionDir, "03-social.md"), "utf8"), {
    force: true, render: renderUseMelhorSlides,
  });
  return { selected: selected.state, cover_title_pt: coverPt, carousel };
}

if (isMainModule(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const dir = args.values["edition-dir"], url = args.values.url;
  if (!dir || !url) {
    console.error("Uso: swap-use-melhor-post.ts --edition-dir <dir> --url <item do USE MELHOR>");
    process.exitCode = 2;
  } else {
    swapUseMelhorPost(dir, url).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
      console.error(`swap-use-melhor-post: ${error.message}`);
      process.exitCode = 1;
    });
  }
}
