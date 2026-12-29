#!/usr/bin/env node
/**
 * scripts/sync-apoio-manual-de-bolso-tag-kit.ts (#14545)
 *
 * Converge a membresia das TAGS da rotina do Manual de Bolso com `apoio_nivel`
 * no Kit — mesmo runner genérico (`runKitApoioTagSync`) dos outros syncs de
 * tag de apoio (racional em `scripts/lib/shared/kit-apoio-tag.ts`):
 *
 *   --publico guia          → kit_manual_de_bolso.audience_tag (Conselho + Núcleo)
 *   --publico hora-pratica  → kit_manual_de_bolso.hora_pratica_audience_tag (Núcleo)
 *
 * Ordem de execução (importa):
 *   1. npx tsx scripts/sync-apoio-nivel-kit.ts --push
 *   2. npx tsx scripts/sync-apoio-manual-de-bolso-tag-kit.ts --publico guia --push
 *   3. npx tsx scripts/publish-manual-de-bolso-kit.ts --aamm AAMM --publico guia ... (dry-run)
 *
 * Uso:
 *   npx tsx scripts/sync-apoio-manual-de-bolso-tag-kit.ts --publico guia            # dry-run
 *   npx tsx scripts/sync-apoio-manual-de-bolso-tag-kit.ts --publico guia --push
 *   npx tsx scripts/sync-apoio-manual-de-bolso-tag-kit.ts --publico hora-pratica --push --force-blast-radius
 */
import { maskForLog } from "./lib/shared/email-mask.ts";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { getStringArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { resolveKitConfig, type KitConfig } from "./lib/kit-config.ts";
import { runKitApoioTagSync, type KitApoioTagSyncOptions } from "./lib/kit-apoio-tag-sync.ts";
import { loadSyncOptOut, type PrefStoreDeps } from "./lib/apoio-preferencias-store.ts";
import {
  MANUAL_DE_BOLSO_PUBLICO_NIVEIS,
  ManualDeBolsoGuardError,
  parseManualDeBolsoPublico,
  readManualDeBolsoConfig,
  resolveManualDeBolsoTagName,
  type ManualDeBolsoPublico,
} from "./lib/manual-de-bolso-channel.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[sync-apoio-manual-de-bolso-tag-kit]";

const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);

/**
 * Monta as opções do runner para um público (#14579): exportada para o teste
 * verificar o opt-out pelo comportamento, não pelo texto do fonte. `prefStore`
 * só serve aos testes (default: o KV real, lido só com o piloto ligado).
 */
export async function buildManualDeBolsoTagSyncOptions(args: {
  rootDir: string;
  publico: ManualDeBolsoPublico;
  push: boolean;
  forceBlastRadius: boolean;
  config?: KitConfig;
  log: (msg: string) => void;
  prefStore?: PrefStoreDeps;
}): Promise<KitApoioTagSyncOptions> {
  const { rootDir, publico, log } = args;
  const tag = resolveManualDeBolsoTagName(readManualDeBolsoConfig(rootDir), publico);
  if (!tag.ok) throw new ManualDeBolsoGuardError(tag.reason);

  // #14537: cada público é um kind da central de preferências do apoio (o
  // aviso do guia é "guia"; o convite da Hora Prática, "hora-pratica", desde
  // 02/12/2026), lido só com o piloto ligado. As duas chamadas ficam com o
  // kind literal de propósito: o teste do #14537 confere que o sync de cada
  // kind lê o opt-out DAQUELE kind. O switch é exaustivo (#14679 item 6): um
  // terceiro público quebra o `tsc` aqui, em vez de ler o kind "hora-pratica".
  let optOut: Awaited<ReturnType<typeof loadSyncOptOut>>;
  switch (publico) {
    case "guia":
      optOut = await loadSyncOptOut(rootDir, "guia", log, args.prefStore);
      break;
    case "hora-pratica":
      optOut = await loadSyncOptOut(rootDir, "hora-pratica", log, args.prefStore);
      break;
    default: {
      const semKind: never = publico;
      throw new ManualDeBolsoGuardError(`público ${JSON.stringify(semKind)} sem kind na central de preferências.`);
    }
  }

  return {
    tagName: tag.tagName,
    niveis: MANUAL_DE_BOLSO_PUBLICO_NIVEIS[publico],
    push: args.push,
    forceBlastRadius: args.forceBlastRadius,
    config: args.config,
    log,
    optOut,
  };
}

export async function main(rootDir: string = ROOT): Promise<void> {
  loadProjectEnv(rootDir);
  const argv = process.argv.slice(2);
  const publico = parseManualDeBolsoPublico(getStringArg(argv, "publico", { example: "guia" }));

  // Tag ausente no config recusa antes de exigir a credencial do Kit.
  const tag = resolveManualDeBolsoTagName(readManualDeBolsoConfig(rootDir), publico);
  if (!tag.ok) throw new ManualDeBolsoGuardError(tag.reason);

  const kitConfigResult = resolveKitConfig();
  if (!kitConfigResult.ok) {
    log(`ERRO: ${kitConfigResult.reason}`);
    process.exit(1);
    return;
  }

  const options = await buildManualDeBolsoTagSyncOptions({
    rootDir,
    publico,
    push: hasFlag(argv, "push"),
    forceBlastRadius: hasFlag(argv, "force-blast-radius"),
    config: kitConfigResult.config,
    log,
  });
  log(`público ${publico}: tag "${options.tagName}" ← apoio_nivel ${options.niveis.join("/")}`);
  const result = await runKitApoioTagSync(options);

  if (result.blastRadiusBlocked || result.failed > 0) process.exit(1);
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "sync-apoio-manual-de-bolso-tag-kit.ts", ["push"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    const guard = e instanceof ManualDeBolsoGuardError;
    process.stderr.write(maskForLog(`${LOG_PREFIX} ${guard ? "ERRO" : "erro fatal"}: ${(e as Error).message}\n`));
    process.exit(guard ? 2 : 1);
  });
}
