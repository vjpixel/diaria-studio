/**
 * scripts/aula-delegue/atualizar.ts (#15346)
 *
 * Atualiza os dois artefatos de uma aula (a próxima; #16346) num comando, só com leitura.
 * Aula com data grava os nomes abaixo com o sufixo -AAAA-MM-DD:
 *   1. página de inscritos  → data/aula-delegue/inscritos.html (inscritos.ts)
 *   2. dados dos anúncios   → data/aula-delegue/ads.json       (ads-coleta.ts)
 *   3. ranking              → data/aula-delegue/ranking.txt    (ads-calc.ts)
 * Todos com os defaults documentados em cada script e em docs/aula-delegue.md.
 * Não pausa nem mexe em orçamento (isso é pausar.ts / orcamento.ts, à mão).
 *
 * Uso (raiz do diaria-studio):
 *   doppler run -- npx tsx scripts/aula-delegue/atualizar.ts [--so inscritos|anuncios]
 *
 * Exit: 0 ok; 1 erro; 2 argumento inválido.
 */

import { isMainModule, refuseDryRunEntrypoint } from "../lib/cli-args.ts";
import { loadProjectEnv } from "../lib/env-loader.ts";
import { DEFAULTS, flagValue } from "../lib/aula-delegue.ts";
import { comTurma, turmaAtualDoRepo } from "../lib/aula-inscritos-atualizacao.ts";
import { runAdsCalc } from "./ads-calc.ts";
import { runAdsColeta } from "./ads-coleta.ts";
import { ROOT, runInscritos } from "./inscritos.ts";
refuseDryRunEntrypoint(import.meta.url, "aula-delegue/atualizar.ts"); // #17821

export type Parte = "inscritos" | "anuncios";

/** @pure */
export function parseAtualizarArgs(argv: readonly string[]): Parte[] {
  const extra = argv.filter((a, i) => a !== "--so" && !a.startsWith("--so=") && argv[i - 1] !== "--so");
  if (extra.length > 0) throw new Error(`argumento não aceito: ${extra.join(" ")} (só --so inscritos|anuncios)`);
  const so = flagValue(argv, "--so");
  if (so === undefined) return ["inscritos", "anuncios"];
  if (so !== "inscritos" && so !== "anuncios") throw new Error(`--so deve ser inscritos ou anuncios (recebido: ${so})`);
  return [so];
}

async function main(): Promise<void> {
  let partes: Parte[];
  try {
    partes = parseAtualizarArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`[aula-delegue/atualizar] ${(e as Error).message}\n`);
    process.exitCode = 2;
    return;
  }
  loadProjectEnv();
  const turma = turmaAtualDoRepo(ROOT);
  if (partes.includes("inscritos")) await runInscritos({ turma, semGrupo: false, agendado: false, help: false });
  if (partes.includes("anuncios")) {
    await runAdsColeta({ turma, semEquipe: false, help: false });
    runAdsCalc({ turma, out: comTurma(DEFAULTS.rankingTxt, turma), help: false });
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[aula-delegue/atualizar] ERRO: ${(err as Error).message ?? String(err)}\n`);
    process.exitCode = 1;
  });
}
