/**
 * scripts/aula-delegue/pausar.ts (#15346)
 *
 * Pausa o ad set de um anúncio da aula, como nos pausados anteriores
 * (`ADSET_PAUSED`). Sem `--aplicar` é dry-run: mostra o anúncio e o
 * conjunto que seriam pausados. Com `--aplicar`, grava AO VIVO no Meta e
 * relê o status.
 *
 * Uso (raiz do diaria-studio):
 *   doppler run -- npx tsx scripts/aula-delegue/pausar.ts --ad ID [--aplicar]
 *
 * Exit: 0 ok; 1 erro (API, releitura divergente); 2 argumento inválido.
 */

import { isMainModule } from "../lib/cli-args.ts";
import { loadProjectEnv } from "../lib/env-loader.ts";
import { parsePausarArgs, type PausarArgs } from "../lib/aula-delegue.ts";
import { graphGet, graphPost } from "./meta-graph.ts";

async function run(args: PausarArgs): Promise<void> {
  const ad = await graphGet(args.ad, "name,effective_status,adset{id,name,status,daily_budget}");
  if (!ad.adset?.id) throw new Error(`anúncio ${args.ad} sem ad set na resposta do Meta`);
  console.log("anúncio:", ad.name, ad.effective_status, "| conjunto:", ad.adset.id, ad.adset.name, ad.adset.status, ad.adset.daily_budget);
  if (!args.aplicar) {
    console.log(`dry-run: pausaria o conjunto ${ad.adset.id}. Rode de novo com --aplicar para pausar.`);
    return;
  }
  await graphPost(ad.adset.id, { status: "PAUSED" });
  const depois = await graphGet(ad.adset.id, "status");
  const adDepois = await graphGet(args.ad, "effective_status");
  console.log("depois: conjunto", depois.status, "| anúncio", adDepois.effective_status);
  if (depois.status !== "PAUSED") throw new Error(`releitura devolveu status=${depois.status}, esperado PAUSED`);
}

async function main(): Promise<void> {
  let args: PausarArgs;
  try {
    args = parsePausarArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`[aula-delegue/pausar] ${(e as Error).message}\n`);
    process.exitCode = 2;
    return;
  }
  loadProjectEnv();
  await run(args);
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[aula-delegue/pausar] ERRO: ${(err as Error).message ?? String(err)}\n`);
    process.exitCode = 1;
  });
}
