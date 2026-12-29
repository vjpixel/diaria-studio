#!/usr/bin/env node
/**
 * scripts/sync-apoio-diaria-optout-tag-kit.ts (#15389)
 *
 * A edição diária na central de preferências do apoio (#14537). A diária não
 * sai por tag de audiência como os e-mails do apoio: sai para o segmento
 * `kit.diaria_exclusion_segment` (599796). Por isso a projeção é o INVERSO das
 * outras: a tag `apoio_preferencias.diaria.optout_tag` (`optout-diaria`) reúne
 * quem está num nível do piloto E pediu para não receber a diária, e o
 * segmento exclui a tag (editado no painel do Kit, como o `frio`; a API não
 * edita segmento).
 *
 * Mesmo runner dos outros syncs (`runKitApoioTagSync`, `optOutMode: "only"`),
 * então a escolha é durável do mesmo jeito: quem volta a querer a diária sai
 * da tag pelo diff normal. Com `apoio_preferencias.diaria.enabled = false` (ou
 * o piloto desligado) o conjunto desejado é vazio: ninguém fica fora da diária
 * por uma preferência que não está valendo.
 *
 * Roda no Passo 3f de `scripts/brevo-diaria-run.ts` (Etapa 5), fail-soft:
 * falha aqui vira aviso e nunca trava a publicação da diária. O pior caso é a
 * pessoa receber uma diária a mais, não a edição deixar de sair.
 *
 * Uso:
 *   npx tsx scripts/sync-apoio-diaria-optout-tag-kit.ts                 # dry-run
 *   npx tsx scripts/sync-apoio-diaria-optout-tag-kit.ts --push
 *   npx tsx scripts/sync-apoio-diaria-optout-tag-kit.ts --push --force-blast-radius
 */
import { maskForLog } from "./lib/shared/email-mask.ts";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { runKitApoioTagSync } from "./lib/kit-apoio-tag-sync.ts";
import { ApoioPreferenciasError, loadApoioPreferenciasConfig, loadSyncOptOut } from "./lib/apoio-preferencias-store.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[sync-apoio-diaria-optout-tag-kit]";

const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);

export async function main(rootDir: string = ROOT): Promise<void> {
  loadProjectEnv(rootDir);
  const argv = process.argv.slice(2);
  const push = hasFlag(argv, "push");
  const forceBlastRadius = hasFlag(argv, "force-blast-radius");

  const prefConfig = loadApoioPreferenciasConfig(rootDir);

  const kitConfigResult = resolveKitConfig();
  if (!kitConfigResult.ok) {
    log(`ERRO: ${kitConfigResult.reason}`);
    process.exit(1);
    return;
  }

  // Desligada, nenhuma preferência da diária vale: optOut ausente esvazia a tag.
  const optOut = prefConfig.diaria.enabled ? await loadSyncOptOut(rootDir, "diaria", log) : undefined;
  if (!prefConfig.diaria.enabled) {
    log(`diária fora da central (apoio_preferencias.diaria.enabled = false): a tag deve ficar vazia.`);
  }

  const result = await runKitApoioTagSync({
    tagName: prefConfig.diaria.optoutTag,
    niveis: prefConfig.pilotoNiveis,
    push,
    forceBlastRadius,
    config: kitConfigResult.config,
    log,
    optOut,
    optOutMode: "only",
  });

  if (result.blastRadiusBlocked || result.failed > 0) process.exit(1);
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "sync-apoio-diaria-optout-tag-kit.ts", ["push"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    const guard = e instanceof ApoioPreferenciasError;
    process.stderr.write(maskForLog(`${LOG_PREFIX} ${guard ? "ERRO" : "erro fatal"}: ${(e as Error).message}\n`));
    process.exit(guard ? 2 : 1);
  });
}
