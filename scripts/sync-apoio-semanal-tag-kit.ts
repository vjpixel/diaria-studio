#!/usr/bin/env node
/**
 * scripts/sync-apoio-semanal-tag-kit.ts (#17315)
 *
 * Audiência do resumo semanal de sábado: a tag
 * `apoio_preferencias.semanal.tag` reúne quem está num nível do apoio E marcou
 * o resumo na página do apoiador (opt-in). Quem deixa de apoiar, desmarca ou
 * nunca escolheu fica fora. A volta à diária é do
 * `sync-apoio-diaria-optout-tag-kit.ts`, que já tira da tag de opt-out quem
 * saiu dos níveis.
 *
 * Com `apoio_preferencias.semanal.enabled = false` sai sem nenhuma chamada ao
 * Kit nem ao KV (a tag não é criada). `publish-apoio-semanal-kit.ts --send`
 * chama este sync antes de criar o broadcast.
 *
 * Uso:
 *   npx tsx scripts/sync-apoio-semanal-tag-kit.ts            # dry-run
 *   npx tsx scripts/sync-apoio-semanal-tag-kit.ts --push
 */
import { maskForLog } from "./lib/shared/email-mask.ts";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import type { KitConfig } from "./lib/kit-config.ts";
import { runKitApoioTagSync, type KitApoioTagSyncDeps, type KitApoioTagSyncResult } from "./lib/kit-apoio-tag-sync.ts";
import {
  ApoioPreferenciasError,
  loadApoioPreferenciasConfig,
  loadSyncOptIn,
  type PrefStoreDeps,
} from "./lib/apoio-preferencias-store.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[sync-apoio-semanal-tag-kit]";

export interface ApoioSemanalSyncOptions {
  rootDir: string;
  push: boolean;
  log: (msg: string) => void;
  config?: KitConfig;
  deps?: KitApoioTagSyncDeps;
  prefDeps?: PrefStoreDeps;
}

/** `null` com a chave desligada: nada foi lido nem escrito. */
export async function syncApoioSemanalTag(opts: ApoioSemanalSyncOptions): Promise<KitApoioTagSyncResult | null> {
  const config = loadApoioPreferenciasConfig(opts.rootDir);
  if (!config.semanal.enabled) {
    opts.log("resumo semanal desligado (apoio_preferencias.semanal.enabled = false): nada a fazer.");
    return null;
  }
  return runKitApoioTagSync({
    tagName: config.semanal.tag,
    niveis: config.pilotoNiveis,
    push: opts.push,
    forceBlastRadius: false,
    config: opts.config,
    log: opts.log,
    deps: opts.deps,
    optOut: await loadSyncOptIn("semanal", opts.log, opts.prefDeps),
    // "only": a tag reúne só os hashes dados (aqui, quem marcou).
    optOutMode: "only",
  });
}

export async function main(rootDir: string = ROOT, argv: string[] = process.argv.slice(2)): Promise<number> {
  loadProjectEnv(rootDir);
  const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);
  let kitConfig: KitConfig | undefined;
  if (loadApoioPreferenciasConfig(rootDir).semanal.enabled) {
    const kit = resolveKitConfig();
    if (!kit.ok) {
      log(`ERRO: ${kit.reason}`);
      return 1;
    }
    kitConfig = kit.config;
  }
  const result = await syncApoioSemanalTag({ rootDir, push: hasFlag(argv, "push"), log, config: kitConfig });
  return result && (result.failed > 0 || result.aborted || result.blastRadiusBlocked) ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  if (refuseDryRun(process.argv.slice(2), "sync-apoio-semanal-tag-kit", ["push"])) process.exit(2);
  main().then(
    (code) => process.exit(code),
    (e) => {
      const guard = e instanceof ApoioPreferenciasError;
      process.stderr.write(maskForLog(`${LOG_PREFIX} ${guard ? "ERRO" : "erro fatal"}: ${(e as Error).message}\n`));
      process.exit(guard ? 2 : 1);
    },
  );
}
