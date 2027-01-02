/**
 * Handlers in-process de `render-halt-banner.ts` e `pipeline-sentinel.ts` para
 * os runners de etapa (#14599, resíduo). Mora em `scripts/` porque
 * `scripts/lib/**` não pode importar CLI de topo (regra 5 de
 * `test/lib-boundary.test.ts`); os runners registram aqui o que querem rodar
 * sem um `node --import tsx` novo (`registerInProcessHandler`,
 * `scripts/lib/stage-run-inprocess.ts`).
 *
 * - Halt banner: só o banner em texto (`--warning`, `--no-push` ou
 *   `notifications.email_policy = urgent_only`); o halt que manda e-mail
 *   (política `legacy`) tem rede assíncrona e segue pelo spawn.
 *   Import leve, registrado na carga do runner.
 * - Sentinel: `assert`, `exists`, `assert-marker`, `write-marker` e `write`,
 *   só quando o `cwd` do processo é o root do runner (libs do sentinel leem
 *   `process.cwd()`). O módulo é pesado (o grafo de invariantes custa ~1-2 s de
 *   import), então o runner só o carrega, com `enableSentinelInProcess()`, nas
 *   fases que o chamam; `refresh-hashes` e `--wait-seconds` (dorme de verdade)
 *   ficam no spawn.
 * - CLIs locais da Etapa 2 (`STAGE2_LOCAL_CLIS`): `main` síncrono, só disco,
 *   chamado com o mesmo argv do spawn. Só quando o `cwd` e o root do runner são
 *   o root deste checkout (os scripts resolvem path relativo por um ou outro).
 *   Cada entrada tem um teste de equivalência em
 *   `test/stage-run-inprocess-stage2-cli-14599.test.ts` (os dos lints, do erro
 *   intencional, do diff da Clarice e dos pedidos do editor em
 *   `test/stage-run-inprocess-editorial-cli-14599.test.ts`).
 * - CLIs locais da Etapa 1 (`STAGE1_LOCAL_CLIS`): mesma condição; testes em
 *   `test/stage-run-inprocess-stage1-cli-14599.test.ts`.
 * - `check-invariants --stage 1`: como o sentinel, import pesado só nas fases
 *   que o chamam (`enableStage1InvariantsInProcess()`); as outras etapas seguem
 *   por spawn.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "./lib/cli-args.ts";
import { asRunMain, fatalAsExit2, runCliInProcess } from "./lib/cli-in-process.ts";
import { recordScriptUsage } from "./lib/script-usage.ts";
import { registerInProcessHandler } from "./lib/stage-run-inprocess.ts";
import { main as applyGateEditsMain } from "./apply-gate-edits.ts";
import { runApplySameFactRemovalCli } from "./apply-same-fact-removal.ts";
import { main as dedupEvergreenBucketsMain } from "./dedup-evergreen-buckets.ts";
import { main as dedupIntraEditionMain } from "./dedup-intra-edition.ts";
import { main as applyStage2CapsMain } from "./apply-stage2-caps.ts";
import { main as assembleResearchPoolMain } from "./assemble-research-pool.ts";
import { main as checkPromotedDedupMain } from "./check-promoted-dedup.ts";
import { main as checkSourceBlocklistMain } from "./check-source-blocklist.ts";
import { main as enrichPrimarySourceMain } from "./enrich-primary-source.ts";
import { main as filterDateWindowMain } from "./filter-date-window.ts";
import { main as reviewHighlightSourceMain } from "./review-highlight-source.ts";
import { main as clariceDiffMain } from "./clarice-diff.ts";
import { main as checkHumanizerSocialMain } from "./check-humanizer-social.ts";
import { main as deriveEditorRequestsMain } from "./derive-editor-requests.ts";
import { runFindLastEditionWithFbCli } from "./find-last-edition-with-fb.ts";
import { runHaltBannerSync } from "./render-halt-banner.ts";
import { runInsertTituloSubtituloCli } from "./insert-titulo-subtitulo.ts";
import { runListActiveSourcesCli } from "./list-active-sources.ts";
import { main as lintNewsletterMdMain } from "./lint-newsletter-md.ts";
import { main as lintSocialMdMain } from "./lint-social-md.ts";
import { main as lintSocialNumbersMain } from "./lint-social-numbers.ts";
import { runMeasureHighlightsCli } from "./measure-highlights.ts";
import { main as mergeScoredChunksMain } from "./merge-scored-chunks.ts";
import { main as mergeSocialMdMain } from "./merge-social-md.ts";
import { runNormalizeNewsletterCli } from "./normalize-newsletter.ts";
import { main as plantIntentionalErrorMain } from "./plant-intentional-error.ts";
import { main as renderCategorizedMdMain } from "./render-categorized-md.ts";
import { main as renderErroIntencionalMain } from "./render-erro-intencional.ts";
import { runResolveClariceInputCli } from "./resolve-clarice-input.ts";
import { runSingularizeMdSectionsCli } from "./singularize-md-sections.ts";
import { main as splitArticlesForScoringMain } from "./split-articles-for-scoring.ts";
import { runStripEmdashesReviewedCli } from "./strip-emdashes-reviewed.ts";
import { main as syncCoverageLineMain } from "./sync-coverage-line.ts";
import { runSyncEiaBlockCli } from "./sync-eia-block.ts";
import { main as validateDomainsMain } from "./validate-domains.ts";
import { runValidateFrontmatterYamlCli } from "./validate-frontmatter-yaml.ts";
import { main as validateLancamentosMain } from "./validate-lancamentos.ts";
import { main as validateStage1CompletenessMain } from "./validate-stage-1-completeness.ts";
import { main as validateStage1InjectionMain } from "./validate-stage-1-injection.ts";
import { runValidateSectionStructureCli } from "./validate-section-structure.ts";
import { runValidateStage2OutputsCli } from "./validate-stage-2-outputs.ts";
import { runVerifyAgentOutputsCli } from "./verify-agent-outputs.ts";
import { runVerifyClariceCouponsCli } from "./verify-clarice-coupons.ts";
import { runVerifyClariceUrlStabilityCli } from "./verify-clarice-url-stability.ts";
import { main as verifySummaryIntegrityMain } from "./verify-summary-integrity.ts";

export const HALT_BANNER_SCRIPT = "scripts/render-halt-banner.ts";
export const SENTINEL_SCRIPT = "scripts/pipeline-sentinel.ts";
export const INVARIANTS_SCRIPT = "scripts/check-invariants.ts";

export type SentinelCli = (argv: string[], cwd: string) => void;

const SENTINEL_SUBCMDS = new Set(["assert", "exists", "assert-marker", "write-marker", "write"]);

/** Handler do banner: o runner chama uma vez, na carga do módulo. */
export function registerHaltBannerInProcess(): void {
  registerInProcessHandler(HALT_BANNER_SCRIPT, (argv, rootDir) => runHaltBannerSync(argv, { rootDir }));
}

export function sentinelHandler(cli: SentinelCli) {
  return (argv: string[], rootDir: string) => {
    if (!SENTINEL_SUBCMDS.has(argv[0] ?? "")) return undefined;
    if (argv.some((a) => a === "--wait-seconds" || a.startsWith("--wait-seconds=") || a === "--poll-seconds" || a.startsWith("--poll-seconds="))) {
      return undefined;
    }
    if (resolve(process.cwd()) !== resolve(rootDir)) return undefined;
    return runCliInProcess(() => cli(argv, rootDir));
  };
}

/** Carrega `pipeline-sentinel.ts` (import pesado) e liga o handler. Falha de
 * import deixa tudo no spawn, nunca derruba o runner. */
export async function enableSentinelInProcess(): Promise<void> {
  try {
    const mod = await import("./pipeline-sentinel.ts");
    registerInProcessHandler(SENTINEL_SCRIPT, sentinelHandler(mod.runSentinelCli));
  } catch {
    registerInProcessHandler(SENTINEL_SCRIPT, undefined);
  }
}

/** Desliga o handler do sentinel (testes). */
export function disableSentinelInProcess(): void {
  registerInProcessHandler(SENTINEL_SCRIPT, undefined);
}

/** Consulta local do Stage 0; flags fora do contrato seguem por spawn. */
export function registerFbLookupInProcess(): void {
  registerInProcessHandler("scripts/find-last-edition-with-fb.ts", (argv, rootDir) => {
    if (argv.length !== 2 || argv[0] !== "--current" || !/^\d{6}$/.test(argv[1])) return undefined;
    return runFindLastEditionWithFbCli(argv, rootDir);
  });
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const STAGE2_LOCAL_CLIS: Record<string, (argv: string[]) => void> = {
  "scripts/apply-stage2-caps.ts": applyStage2CapsMain,
  "scripts/check-humanizer-social.ts": checkHumanizerSocialMain,
  "scripts/clarice-diff.ts": clariceDiffMain,
  "scripts/derive-editor-requests.ts": deriveEditorRequestsMain,
  "scripts/insert-titulo-subtitulo.ts": runInsertTituloSubtituloCli,
  "scripts/lint-newsletter-md.ts": lintNewsletterMdMain,
  "scripts/lint-social-md.ts": lintSocialMdMain,
  "scripts/lint-social-numbers.ts": lintSocialNumbersMain,
  "scripts/measure-highlights.ts": runMeasureHighlightsCli,
  "scripts/merge-social-md.ts": mergeSocialMdMain,
  "scripts/normalize-newsletter.ts": runNormalizeNewsletterCli,
  // o `main` devolve o exit code; o CLI faz `process.exit(main())`
  "scripts/plant-intentional-error.ts": (argv) => process.exit(plantIntentionalErrorMain(argv)),
  "scripts/render-erro-intencional.ts": renderErroIntencionalMain,
  "scripts/resolve-clarice-input.ts": runResolveClariceInputCli,
  "scripts/singularize-md-sections.ts": runSingularizeMdSectionsCli,
  "scripts/strip-emdashes-reviewed.ts": runStripEmdashesReviewedCli,
  "scripts/sync-coverage-line.ts": syncCoverageLineMain,
  "scripts/sync-eia-block.ts": runSyncEiaBlockCli,
  "scripts/validate-domains.ts": validateDomainsMain,
  "scripts/validate-frontmatter-yaml.ts": runValidateFrontmatterYamlCli,
  "scripts/validate-lancamentos.ts": validateLancamentosMain,
  "scripts/validate-section-structure.ts": runValidateSectionStructureCli,
  "scripts/validate-stage-2-outputs.ts": runValidateStage2OutputsCli,
  "scripts/verify-agent-outputs.ts": runVerifyAgentOutputsCli,
  "scripts/verify-clarice-coupons.ts": runVerifyClariceCouponsCli,
  "scripts/verify-clarice-url-stability.ts": runVerifyClariceUrlStabilityCli,
};

export const STAGE1_LOCAL_CLIS: Record<string, (argv: string[]) => unknown> = {
  "scripts/apply-gate-edits.ts": applyGateEditsMain,
  "scripts/apply-same-fact-removal.ts": asRunMain(runApplySameFactRemovalCli),
  "scripts/assemble-research-pool.ts": assembleResearchPoolMain,
  "scripts/check-promoted-dedup.ts": checkPromotedDedupMain,
  "scripts/check-source-blocklist.ts": checkSourceBlocklistMain,
  "scripts/enrich-primary-source.ts": enrichPrimarySourceMain,
  "scripts/filter-date-window.ts": filterDateWindowMain,
  "scripts/review-highlight-source.ts": reviewHighlightSourceMain,
  "scripts/dedup-evergreen-buckets.ts": dedupEvergreenBucketsMain,
  "scripts/dedup-intra-edition.ts": dedupIntraEditionMain,
  "scripts/derive-editor-requests.ts": deriveEditorRequestsMain,
  "scripts/list-active-sources.ts": asRunMain(runListActiveSourcesCli),
  "scripts/merge-scored-chunks.ts": mergeScoredChunksMain,
  "scripts/render-categorized-md.ts": renderCategorizedMdMain,
  "scripts/split-articles-for-scoring.ts": splitArticlesForScoringMain,
  "scripts/validate-lancamentos.ts": validateLancamentosMain,
  "scripts/validate-stage-1-completeness.ts": validateStage1CompletenessMain,
  "scripts/validate-stage-1-injection.ts": validateStage1InjectionMain,
  "scripts/verify-summary-integrity.ts": verifySummaryIntegrityMain,
};

/** `record`: a execução in-process não passa por `isMainModule`, que é quem
 * anota o uso do script (#16535). */
function localCliHandler(script: string, cli: (argv: string[]) => unknown, record: (moduleUrl: string) => void) {
  return (argv: string[], rootDir: string) => {
    if (resolve(rootDir) !== REPO_ROOT || resolve(process.cwd()) !== REPO_ROOT) return undefined;
    record(pathToFileURL(resolve(REPO_ROOT, script)).href);
    return runCliInProcess(() => cli(argv));
  };
}

export function registerStage2LocalClisInProcess(record: (moduleUrl: string) => void = recordScriptUsage): void {
  for (const [script, cli] of Object.entries(STAGE2_LOCAL_CLIS)) {
    registerInProcessHandler(script, localCliHandler(script, cli, record));
  }
}

export function registerStage1LocalClisInProcess(record: (moduleUrl: string) => void = recordScriptUsage): void {
  for (const [script, cli] of Object.entries(STAGE1_LOCAL_CLIS)) {
    const handler = localCliHandler(script, cli, record);
    // sem `--in` o blocklist lê o stdin, que in-process é o do runner
    registerInProcessHandler(script, script === "scripts/check-source-blocklist.ts"
      ? (argv, rootDir) => (parseArgs(argv).values["in"] ? handler(argv, rootDir) : undefined)
      : handler);
  }
}

/** Carrega `check-invariants.ts` (grafo pesado) e liga o handler, só para
 * `--stage 1`. Falha de import deixa tudo no spawn, nunca derruba o runner. */
export async function enableStage1InvariantsInProcess(record: (moduleUrl: string) => void = recordScriptUsage): Promise<void> {
  try {
    const mod = await import("./check-invariants.ts");
    const handler = localCliHandler(INVARIANTS_SCRIPT, fatalAsExit2(mod.main), record);
    registerInProcessHandler(INVARIANTS_SCRIPT, (argv, rootDir) =>
      argv[0] === "--stage" && argv[1] === "1" ? handler(argv, rootDir) : undefined,
    );
  } catch {
    registerInProcessHandler(INVARIANTS_SCRIPT, undefined);
  }
}

/** Desliga o handler do check-invariants (testes). */
export function disableStage1InvariantsInProcess(): void {
  registerInProcessHandler(INVARIANTS_SCRIPT, undefined);
}
