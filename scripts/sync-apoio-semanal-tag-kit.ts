#!/usr/bin/env node
/**
 * scripts/sync-apoio-semanal-tag-kit.ts (#17315)
 *
 * Audiência do resumo semanal de domingo: a tag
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
import { applyCliAction, type CliSpec, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import type { KitConfig } from "./lib/kit-config.ts";
import {
  defaultSyncDeps,
  runKitApoioTagSync,
  type KitApoioTagSyncDeps,
  type KitApoioTagSyncResult,
} from "./lib/kit-apoio-tag-sync.ts";
import {
  ApoioPreferenciasError,
  loadApoioPreferenciasConfig,
  loadSyncOptIn,
  type PrefStoreDeps,
} from "./lib/apoio-preferencias-store.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[sync-apoio-semanal-tag-kit]";

/** Abaixo disso, perder metade da tag é variação normal. */
const MIN_TAG_PARA_GUARD = 4;

export interface ApoioSemanalSyncOptions {
  rootDir: string;
  push: boolean;
  log: (msg: string) => void;
  config?: KitConfig;
  deps?: KitApoioTagSyncDeps;
  /** Aceita uma remoção que passe de metade da tag. */
  forceBlastRadius?: boolean;
  prefDeps?: PrefStoreDeps;
}

/** `null` com a chave desligada: nada foi lido nem escrito. */
export async function syncApoioSemanalTag(opts: ApoioSemanalSyncOptions): Promise<KitApoioTagSyncResult | null> {
  const config = loadApoioPreferenciasConfig(opts.rootDir);
  if (!config.semanal.enabled) {
    opts.log("resumo semanal desligado (apoio_preferencias.semanal.enabled = false): nada a fazer.");
    return null;
  }
  const optIn = await loadSyncOptIn("semanal", opts.log, opts.prefDeps);
  // Store sem registro nenhum com a tag povoada é leitura errada (namespace,
  // credencial), não "todo mundo desmarcou": recusa em vez de esvaziar a tag.
  if (optIn.registros === 0) {
    const kit = opts.deps ?? defaultSyncDeps;
    const tagId = await kit.findTagId(config.semanal.tag, opts.config);
    const naTag = tagId === null ? 0 : (await kit.fetchTagMembers(tagId, opts.config)).length;
    if (naTag > 0) {
      throw new ApoioPreferenciasError(
        `a leitura das preferências no KV não trouxe nenhum registro, mas a tag "${config.semanal.tag}" tem ` +
          `${naTag} membro(s). Recusando: confira o namespace e a credencial do KV antes de enviar ou limpar a tag.`,
      );
    }
  }
  const rodar = (push: boolean, log: (msg: string) => void) => runKitApoioTagSync({
    tagName: config.semanal.tag,
    niveis: config.pilotoNiveis,
    push,
    forceBlastRadius: false,
    config: opts.config,
    log,
    deps: opts.deps,
    optOut: optIn,
    // "only": a tag reúne só os hashes dados (aqui, quem marcou).
    optOutMode: "only",
  });
  // O modo "only" pula o guard de blast radius do sync comum. Leitura parcial
  // de `apoio_nivel` no Kit esvaziaria a tag em silêncio, com o envio já agendado.
  if (opts.push && !opts.forceBlastRadius) {
    const { diff } = await rodar(false, () => {});
    const atuais = diff.toRemove.length + diff.unchanged.length;
    if (atuais >= MIN_TAG_PARA_GUARD && diff.toRemove.length * 2 > atuais) {
      throw new ApoioPreferenciasError(
        `o sync tiraria ${diff.toRemove.length} de ${atuais} pessoas da tag "${config.semanal.tag}". Recusando: ` +
          "confira apoio_nivel no Kit; se for isso mesmo, rode com --push --force-blast-radius.",
      );
    }
  }
  return rodar(opts.push, opts.log);
}

export const CLI_SPEC: CliSpec = {
  script: "scripts/sync-apoio-semanal-tag-kit.ts",
  booleans: ["push", "force-blast-radius", "dry-run", "show-emails"],
  usage: [
    "uso: npx tsx scripts/sync-apoio-semanal-tag-kit.ts [--push [--force-blast-radius]] [--show-emails] [--help | -h]",
    "",
    "Sem --push é dry-run. Flag desconhecida sai 2 sem rodar nada.",
  ].join("\n"),
};

export async function main(rootDir: string = ROOT, argv: string[] = process.argv.slice(2)): Promise<number> {
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) return cliExit === 0 ? 0 : 2;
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
  const result = await syncApoioSemanalTag({
    rootDir,
    push: hasFlag(argv, "push"),
    forceBlastRadius: hasFlag(argv, "force-blast-radius"),
    log,
    config: kitConfig,
  });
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
