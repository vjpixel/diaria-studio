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
import { resolve } from "node:path";
import { getArg, isMainModule } from "./lib/cli-args.ts";
import { clariceSegmentsDir } from "./lib/clarice-paths.ts";
import { resolveNovosKey } from "./lib/clarice-novos-state.ts";
import { readGroupCampaignsVersions, type GroupCampaignsIo } from "./lib/clarice-group-campaigns-store.ts";

/**
 * Keys de `campaignsPath` mais as das cópias de conflito dele. Lança se algo
 * não puder ser lido.
 */
export function readExistingNovosKeys(campaignsPath: string, io?: GroupCampaignsIo): string[] {
  const keys: string[] = [];
  for (const v of readGroupCampaignsVersions(campaignsPath, io)) {
    if (v.problem) {
      const remedy = v.original
        ? "é o registro das ondas: restaure ou corrija o arquivo, não mova nem apague"
        : "cópia de conflito: confira as keys que só existam nela e corrija-a ou mova-a para _conflitos-AAMMDD/";
      throw new Error(
        v.problem === "unreadable"
          ? `${v.path} ilegível ou com JSON inválido (${remedy}): ${v.detail}`
          : `${v.path} não é uma lista de campanhas (${remedy}).`,
      );
    }
    for (const c of v.entries as Array<{ key?: string } | null>) if (c?.key) keys.push(c.key);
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
