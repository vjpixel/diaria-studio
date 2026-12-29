#!/usr/bin/env node
/**
 * clarice-novos-resolve-key.ts (#4347 Etapa 4)
 *
 * Resolve a `--key` idempotente pra `clarice-schedule-group.ts` na rodada de
 * hoje da skill `/diaria-clarice-novos`: `novos-{AAMMDD}`, com sufixo
 * `-2`/`-3`… se a skill já rodou (e criou campanha) mais de uma vez no
 * mesmo dia — lê as keys já existentes em `{ciclo}/segments/group-campaigns.json`
 * (mesmo arquivo que `clarice-schedule-group.ts --create` escreve) e nas cópias
 * de conflito dele ao lado (#17687). Arquivo ou cópia ilegível/inválido = exit 1
 * sem key: num envio, na dúvida não se reusa key.
 *
 * Uso:
 *   npx tsx scripts/clarice-novos-resolve-key.ts --cycle 2606-07 --date 260730
 */
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { getArg, isMainModule } from "./lib/cli-args.ts";
import { clariceSegmentsDir } from "./lib/clarice-paths.ts";
import { resolveNovosKey } from "./lib/clarice-novos-state.ts";
import { conflictChainOriginalName, conflictCopyBelongsToStem } from "./lib/sync-conflict-copy.ts";

/** Leitura do disco, injetável nos testes. */
export interface NovosKeysIo {
  readdir(dir: string): string[];
  readFile(path: string): string;
}

const NODE_IO: NovosKeysIo = { readdir: (d) => readdirSync(d), readFile: (p) => readFileSync(p, "utf8") };

/**
 * Keys de `campaignsPath` mais as das cópias de conflito dele. O bisync pode
 * renomear as DUAS versões (#13404), então as cópias contam mesmo sem o
 * original. `_conflitos-*` não é lido. Lança se algo não puder ser lido; um
 * arquivo que some entre listar e ler (bisync em curso) relista a pasta 1 vez.
 */
export function readExistingNovosKeys(campaignsPath: string, io: NovosKeysIo = NODE_IO, relist = true): string[] {
  const dir = dirname(campaignsPath);
  const base = basename(campaignsPath);
  const ext = extname(base);
  const stem = base.slice(0, base.length - ext.length);
  let names: string[];
  try {
    names = io.readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`não consegui listar ${dir}: ${String(e)}`);
  }
  const keys: string[] = [];
  for (const name of names) {
    const original = conflictChainOriginalName(name) ?? name;
    // A extensão é conferida aqui: o helper aceita `-safeBackup-` de qualquer uma (.csv, .json.tmp).
    if (original !== base && !(original.endsWith(ext) && conflictCopyBelongsToStem(original, stem, ext))) continue;
    const path = join(dir, name);
    const remedy =
      name === base
        ? "é o registro das ondas: restaure ou corrija o arquivo, não mova nem apague"
        : "cópia de conflito: confira as keys que só existam nela e corrija-a ou mova-a para _conflitos-AAMMDD/";
    let parsed: unknown;
    try {
      parsed = JSON.parse(io.readFile(path));
    } catch (e) {
      if (relist && (e as NodeJS.ErrnoException).code === "ENOENT") return readExistingNovosKeys(campaignsPath, io, false);
      throw new Error(`${path} ilegível ou com JSON inválido (${remedy}): ${String(e)}`);
    }
    if (!Array.isArray(parsed)) throw new Error(`${path} não é uma lista de campanhas (${remedy}).`);
    for (const c of parsed as Array<{ key?: string } | null>) if (c?.key) keys.push(c.key);
  }
  return keys;
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const cycle = getArg(argv, "cycle");
  const date = getArg(argv, "date");
  if (!cycle || !date) {
    console.error("--cycle {conteúdo}-{envio} e --date {AAMMDD} são obrigatórios.");
    process.exit(1);
  }
  const dataRootArg = getArg(argv, "data-root") || undefined;
  const campaignsPath = resolve(clariceSegmentsDir(cycle, dataRootArg), "group-campaigns.json");
  let existingKeys: string[];
  try {
    existingKeys = readExistingNovosKeys(campaignsPath);
  } catch (e) {
    console.error(`❌ key não resolvida (nada de reusar key às cegas, #17687): ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }
  const key = resolveNovosKey(existingKeys, date);
  console.error(`✓ key resolvida: ${key}`);
  console.log(JSON.stringify({ key }, null, 2));
}

if (isMainModule(import.meta.url)) {
  main();
}
