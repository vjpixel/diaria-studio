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
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { getStringArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { runKitApoioTagSync } from "./lib/kit-apoio-tag-sync.ts";
import { loadSyncOptOut } from "./lib/apoio-preferencias-store.ts";
import {
  MANUAL_DE_BOLSO_PUBLICO_NIVEIS,
  ManualDeBolsoGuardError,
  parseManualDeBolsoPublico,
  readManualDeBolsoConfig,
  resolveManualDeBolsoTagName,
} from "./lib/manual-de-bolso-channel.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[sync-apoio-manual-de-bolso-tag-kit]";

const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);

export async function main(rootDir: string = ROOT): Promise<void> {
  loadProjectEnv(rootDir);
  const argv = process.argv.slice(2);
  const publico = parseManualDeBolsoPublico(getStringArg(argv, "publico", { example: "guia" }));

  const tag = resolveManualDeBolsoTagName(readManualDeBolsoConfig(rootDir), publico);
  if (!tag.ok) throw new ManualDeBolsoGuardError(tag.reason);

  const kitConfigResult = resolveKitConfig();
  if (!kitConfigResult.ok) {
    log(`ERRO: ${kitConfigResult.reason}`);
    process.exit(1);
    return;
  }

  // #14537: o aviso do guia é o kind "guia" da central de preferências do
  // apoio (só lido com o piloto ligado). O convite da Hora Prática não é um
  // kind da central, então não há opt-out para ele.
  const optOut = publico === "guia" ? await loadSyncOptOut(rootDir, "guia", log) : undefined;

  const niveis = MANUAL_DE_BOLSO_PUBLICO_NIVEIS[publico];
  log(`público ${publico}: tag "${tag.tagName}" ← apoio_nivel ${niveis.join("/")}`);
  const result = await runKitApoioTagSync({
    tagName: tag.tagName,
    niveis,
    push: hasFlag(argv, "push"),
    forceBlastRadius: hasFlag(argv, "force-blast-radius"),
    config: kitConfigResult.config,
    log,
    optOut,
  });

  if (result.blastRadiusBlocked || result.failed > 0) process.exit(1);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    const guard = e instanceof ManualDeBolsoGuardError;
    process.stderr.write(`${LOG_PREFIX} ${guard ? "ERRO" : "erro fatal"}: ${(e as Error).message}\n`);
    process.exit(guard ? 2 : 1);
  });
}
