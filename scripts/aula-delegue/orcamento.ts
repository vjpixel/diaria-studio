/**
 * scripts/aula-delegue/orcamento.ts (#15346)
 *
 * Lê o `daily_budget` de um ad set da aula e, só com `--aplicar`, grava um
 * valor novo AO VIVO no Meta (relendo depois para confirmar). Sem
 * `--aplicar` é dry-run: mostra o valor atual e o que seria gravado.
 *
 * Uso (raiz do diaria-studio):
 *   doppler run -- npx tsx scripts/aula-delegue/orcamento.ts --adset ID [--centavos N] [--aplicar]
 *
 * Exit: 0 ok; 1 erro (API, releitura divergente); 2 argumento inválido.
 */

import { isMainModule } from "../lib/cli-args.ts";
import { loadProjectEnv } from "../lib/env-loader.ts";
import { parseOrcamentoArgs, type OrcamentoArgs } from "../lib/aula-delegue.ts";
import { graphGet, graphPost } from "./meta-graph.ts";

async function run(args: OrcamentoArgs): Promise<void> {
  const antes = await graphGet(args.adset, "name,status,daily_budget,campaign_id");
  console.log("antes:", antes.name, antes.status, antes.daily_budget);
  if (antes.daily_budget == null) {
    const msg = `ad set ${args.adset} sem daily_budget: o orçamento provavelmente é da campanha (CBO, campanha ${antes.campaign_id ?? "?"}). Altere o daily_budget da campanha, não do ad set.`;
    if (args.centavos !== undefined && args.aplicar) throw new Error(msg);
    console.log(`AVISO: ${msg}`);
  }
  if (args.centavos === undefined) return;
  if (!args.aplicar) {
    console.log(`dry-run: gravaria daily_budget=${args.centavos}. Rode de novo com --aplicar para gravar.`);
    return;
  }
  await graphPost(args.adset, { daily_budget: String(args.centavos) });
  const depois = await graphGet(args.adset, "daily_budget");
  console.log("depois:", depois.daily_budget);
  if (String(depois.daily_budget) !== String(args.centavos)) {
    throw new Error(`releitura devolveu daily_budget=${depois.daily_budget}, esperado ${args.centavos}`);
  }
}

async function main(): Promise<void> {
  let args: OrcamentoArgs;
  try {
    args = parseOrcamentoArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`[aula-delegue/orcamento] ${(e as Error).message}\n`);
    process.exitCode = 2;
    return;
  }
  loadProjectEnv();
  await run(args);
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[aula-delegue/orcamento] ERRO: ${(err as Error).message ?? String(err)}\n`);
    process.exitCode = 1;
  });
}
