#!/usr/bin/env node
/**
 * scripts/sync-apoio-especial-tag-kit.ts (#7659)
 *
 * Converge a membresia da TAG de audiência do e-mail do Artigo Especial
 * (`platform.config.json` → `kit_artigo_especial.audience_tag`) com quem tem
 * `apoio_nivel` a partir de Apoiador (R$10+) no Kit.
 *
 * CLI fino: toda a lógica está em `scripts/lib/kit-apoio-tag-sync.ts`
 * (I/O genérico) e `scripts/lib/shared/kit-apoio-tag.ts` (decisões puras) —
 * este arquivo só resolve config, credencial e flags.
 *
 * ## Uma tag SEPARADA da `apoio-retrospectiva` (renomeada de `apoio-mensal`
 * no #7867 item 4), de propósito
 *
 * A tag do envio mensal (`kit_apoiadores.audience_tag`, #7633) cobria
 * Mantenedor/Patrono (R$25+); esta cobre R$10+. Desde o redesenho dos níveis
 * (#12613, 01/12/2026) a Retrospectiva também vai a partir do Clube e os dois
 * conjuntos coincidem hoje, mas seguem sendo duas tags: mudam por motivos
 * diferentes (cada recompensa pode mudar de nível sozinha), e colapsar as duas
 * amarraria uma recompensa à outra em silêncio.
 *
 * ## Ordem de execução (importa)
 *
 *   1. `npx tsx scripts/sync-apoio-nivel-kit.ts --push`        (apoia.se → apoio_nivel)
 *   2. `npx tsx scripts/sync-apoio-especial-tag-kit.ts --push` (apoio_nivel → tag)
 *   3. `/diaria-artigo-especial` (canal `email` cria o broadcast pra essa tag)
 *
 * Uso:
 *   npx tsx scripts/sync-apoio-especial-tag-kit.ts                       # dry-run
 *   npx tsx scripts/sync-apoio-especial-tag-kit.ts --push
 *   npx tsx scripts/sync-apoio-especial-tag-kit.ts --push --force-blast-radius
 */
import { maskForLog } from "./lib/shared/email-mask.ts";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, isMainModule } from "./lib/cli-args.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { runKitApoioTagSync } from "./lib/kit-apoio-tag-sync.ts";
import {
  ARTIGO_ESPECIAL_EMAIL_NIVEIS,
  ArtigoEspecialKitGuardError,
  readPlatformConfig,
  resolveArtigoEspecialTagName,
} from "./lib/artigo-especial-kit-channel.ts";
import { exitIfArtigoEspecialDescontinuado } from "./lib/artigo-especial-descontinuado.ts"; // #14533

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[sync-apoio-especial-tag-kit]";

const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);

export async function main(rootDir: string = ROOT): Promise<void> {
  loadProjectEnv(rootDir);
  const argv = process.argv.slice(2);
  exitIfArtigoEspecialDescontinuado("sync-apoio-especial-tag-kit", argv);
  const push = hasFlag(argv, "push");
  const forceBlastRadius = hasFlag(argv, "force-blast-radius");

  const platformConfig = readPlatformConfig(rootDir);
  const tagNameResolution = resolveArtigoEspecialTagName(platformConfig.kit_artigo_especial);
  if (!tagNameResolution.ok) {
    log(`ERRO: ${tagNameResolution.reason}`);
    process.exit(2);
    return;
  }

  const kitConfigResult = resolveKitConfig();
  if (!kitConfigResult.ok) {
    log(`ERRO: ${kitConfigResult.reason}`);
    process.exit(1);
    return;
  }

  const result = await runKitApoioTagSync({
    tagName: tagNameResolution.tagName,
    niveis: ARTIGO_ESPECIAL_EMAIL_NIVEIS,
    push,
    forceBlastRadius,
    config: kitConfigResult.config,
    log,
  });

  if (result.blastRadiusBlocked || result.failed > 0) process.exit(1);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    // Guard (config malformada/ausente) sai com 2, como todo o resto do canal;
    // erro real sai com 1.
    const guard = e instanceof ArtigoEspecialKitGuardError;
    process.stderr.write(maskForLog(`${LOG_PREFIX} ${guard ? "ERRO" : "erro fatal"}: ${(e as Error).message}\n`));
    process.exit(guard ? 2 : 1);
  });
}
