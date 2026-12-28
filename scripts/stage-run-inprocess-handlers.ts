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
 *   `test/stage-run-inprocess-stage2-cli-14599.test.ts`.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runCliInProcess } from "./lib/cli-in-process.ts";
import { recordScriptUsage } from "./lib/script-usage.ts";
import { registerInProcessHandler } from "./lib/stage-run-inprocess.ts";
import { main as applyStage2CapsMain } from "./apply-stage2-caps.ts";
import { main as checkHumanizerSocialMain } from "./check-humanizer-social.ts";
import { runFindLastEditionWithFbCli } from "./find-last-edition-with-fb.ts";
import { runHaltBannerSync } from "./render-halt-banner.ts";
import { runInsertTituloSubtituloCli } from "./insert-titulo-subtitulo.ts";
import { main as lintSocialMdMain } from "./lint-social-md.ts";
import { main as lintSocialNumbersMain } from "./lint-social-numbers.ts";
import { runMeasureHighlightsCli } from "./measure-highlights.ts";
import { main as mergeSocialMdMain } from "./merge-social-md.ts";
import { runNormalizeNewsletterCli } from "./normalize-newsletter.ts";
import { runResolveClariceInputCli } from "./resolve-clarice-input.ts";
import { runSingularizeMdSectionsCli } from "./singularize-md-sections.ts";
import { runStripEmdashesReviewedCli } from "./strip-emdashes-reviewed.ts";
import { main as syncCoverageLineMain } from "./sync-coverage-line.ts";
import { runSyncEiaBlockCli } from "./sync-eia-block.ts";
import { main as validateDomainsMain } from "./validate-domains.ts";
import { runValidateFrontmatterYamlCli } from "./validate-frontmatter-yaml.ts";
import { main as validateLancamentosMain } from "./validate-lancamentos.ts";
import { runValidateSectionStructureCli } from "./validate-section-structure.ts";
import { runValidateStage2OutputsCli } from "./validate-stage-2-outputs.ts";
import { runVerifyAgentOutputsCli } from "./verify-agent-outputs.ts";
import { runVerifyClariceCouponsCli } from "./verify-clarice-coupons.ts";
import { runVerifyClariceUrlStabilityCli } from "./verify-clarice-url-stability.ts";

export const HALT_BANNER_SCRIPT = "scripts/render-halt-banner.ts";
export const SENTINEL_SCRIPT = "scripts/pipeline-sentinel.ts";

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
  "scripts/insert-titulo-subtitulo.ts": runInsertTituloSubtituloCli,
  "scripts/lint-social-md.ts": lintSocialMdMain,
  "scripts/lint-social-numbers.ts": lintSocialNumbersMain,
  "scripts/measure-highlights.ts": runMeasureHighlightsCli,
  "scripts/merge-social-md.ts": mergeSocialMdMain,
  "scripts/normalize-newsletter.ts": runNormalizeNewsletterCli,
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

/** `record`: a execução in-process não passa por `isMainModule`, que é quem
 * anota o uso do script (#16535). */
export function registerStage2LocalClisInProcess(record: (moduleUrl: string) => void = recordScriptUsage): void {
  for (const [script, cli] of Object.entries(STAGE2_LOCAL_CLIS)) {
    registerInProcessHandler(script, (argv, rootDir) => {
      if (resolve(rootDir) !== REPO_ROOT || resolve(process.cwd()) !== REPO_ROOT) return undefined;
      record(pathToFileURL(resolve(REPO_ROOT, script)).href);
      return runCliInProcess(() => cli(argv));
    });
  }
}
