/**
 * scripts/aula-delegue/ads-calc.ts (#15346)
 *
 * Ranqueia os anúncios do JSON do `ads-coleta.ts` com as regras de
 * `fluxo-criativo/scripts/email-anuncios-ativos.mts`: intervalo Poisson de
 * 85% no custo por inscrição, Wilson de 85% no CTR dos posicionamentos
 * principais, cortes de R$ 5, R$ 10 e R$ 25 (`scripts/lib/aula-delegue.ts`).
 * Imprime (ou grava) o HTML das linhas da tabela, os `<dl>` de cada anúncio
 * e os totais, que entram no artefato do ranking. Não toca rede.
 *
 * Uso (raiz do diaria-studio):
 *   npx tsx scripts/aula-delegue/ads-calc.ts [flags]
 *
 *   --turma T                 aula cujo JSON entra (default: a próxima)
 *   --in PATH                 default: data/aula-delegue/ads.json (com data: ads-AAAA-MM-DD.json)
 *   --rotulos PATH            `{ "<id do anúncio>": "AD41 · Nome curto" }`; ausente = nome do Meta
 *                             (default: data/aula-delegue/rotulos-anuncios.json, opcional)
 *   --fora-do-principal A,B   default: platform.config.json → aula_delegue.fora_do_principal
 *   --out PATH                grava em PATH em vez do stdout
 *
 * Exit: 0 ok; 1 erro; 2 argumento inválido.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { comTurma, turmaAtualDoRepo } from "../lib/aula-inscritos-atualizacao.ts";
import { isMainModule, refuseDryRunEntrypoint } from "../lib/cli-args.ts";
import { DEFAULTS, parseAdsCalcArgs, parseAulaDelegueConfig, renderRanking, type AdLido, type AdsCalcArgs } from "../lib/aula-delegue.ts";
refuseDryRunEntrypoint(import.meta.url, "aula-delegue/ads-calc.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function loadRotulos(args: AdsCalcArgs, root: string): Record<string, string> {
  const path = resolve(root, args.rotulos ?? DEFAULTS.rotulos);
  if (!existsSync(path)) {
    if (args.rotulos) throw new Error(`arquivo de rótulos não encontrado em ${path}`);
    return {};
  }
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (raw == null || typeof raw !== "object" || Array.isArray(raw) || !Object.values(raw).every((v) => typeof v === "string")) {
    throw new Error(`${path}: rótulos devem ser { "<id do anúncio>": "texto" }`);
  }
  return raw as Record<string, string>;
}

export function runAdsCalc(args: AdsCalcArgs, root = ROOT): string {
  const { ads, totalPagos, semDono } = JSON.parse(readFileSync(resolve(root, args.entrada ?? comTurma(DEFAULTS.adsJson, args.turma ?? turmaAtualDoRepo(root))), "utf8")) as {
    ads: AdLido[];
    totalPagos?: number;
    semDono?: unknown[];
  };
  if (!Array.isArray(ads)) throw new Error("JSON de entrada sem a lista `ads` (gerado pelo ads-coleta.ts?)");
  const foraDoPrincipal =
    args.foraDoPrincipal ??
    parseAulaDelegueConfig((JSON.parse(readFileSync(resolve(root, "platform.config.json"), "utf8")) as Record<string, unknown>).aula_delegue)
      .foraDoPrincipal;
  const texto = renderRanking(ads, {
    rotulos: loadRotulos(args, root),
    foraDoPrincipal,
    totalPagos,
    semDono: Array.isArray(semDono) ? semDono.length : undefined,
  });
  if (args.out) {
    const outPath = resolve(root, args.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, texto);
    process.stderr.write(`[aula-delegue/ads-calc] ${ads.length} anúncios → ${outPath}\n`);
  } else {
    process.stdout.write(texto);
  }
  return texto;
}

function main(): void {
  let args: AdsCalcArgs;
  try {
    args = parseAdsCalcArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`[aula-delegue/ads-calc] ${(e as Error).message}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write("Uso: npx tsx scripts/aula-delegue/ads-calc.ts [--turma T] [--in PATH] [--rotulos PATH] [--fora-do-principal A,B] [--out PATH]\n");
    return;
  }
  try {
    runAdsCalc(args);
  } catch (err) {
    process.stderr.write(`[aula-delegue/ads-calc] ERRO: ${(err as Error).message}\n`);
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) main();
