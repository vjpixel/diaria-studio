#!/usr/bin/env node
/**
 * scripts/anuncios-coleta-agendada.ts (#15349)
 *
 * Coleta agendada do painel `/painel/anuncios`: às 8h e às 20h de Brasília
 * (decisão do editor de 12/12/2026), uma task busca Meta, Hotmart e Kit dos
 * cursos (só LEITURA nas três) e grava `data/anuncios/snapshot.json`, o
 * mesmo arquivo que o painel lê ao abrir e que o "Atualizar agora" regrava.
 * Mesmo papel que a `Diaria-Clarice-Dashboard-Precompute` tem para o
 * `/painel/clarice`. Fora desses horários, o botão do painel busca ao vivo.
 *
 * A coleta é a do botão (`coletarEGravar` de `lib/anuncios-atualizacao.ts`, com os
 * clientes reais de `fontesReais`): fail-soft por fonte, e a fonte que falha
 * mantém o último dado bom no snapshot.
 *
 * Saída (decisão conservadora com o alarme de units falhas, `exitDaColeta`):
 *   - 0: snapshot gravado, mesmo com uma fonte falhando (a seção dela mostra
 *     o aviso no painel e o stderr do log lista a falha). Uma fonte fora numa
 *     rodada não vira alarme: o editor pediu poucas rodadas justamente para
 *     não gerar alarme falso, e a próxima rodada é 12h depois;
 *   - 1: sem `data/` (junction não montada), sem configuração de produtos
 *     válida, ou TODAS as fontes tentadas falharam (credencial errada,
 *     rede fora). Aí o `Diaria-Systemd-Failed-Units-Alarm` avisa.
 *
 * Uso:
 *   npx tsx scripts/anuncios-coleta-agendada.ts            # coleta e grava
 *   npx tsx scripts/anuncios-coleta-agendada.ts --dry-run  # só diz o que faria, sem rede
 *
 * Env (`.env`/Doppler, só presença é conferida aqui): `META_ADS_ACCESS_TOKEN`
 * ou `FB_ACCESS_TOKEN_PERMANENTE`, `HOTMART_VENDAS_TOKEN`,
 * `KIT_CURSOS_API_KEY`.
 *
 * Registro: `Diaria-Anuncios-Coleta` (08:25) e `Diaria-Anuncios-Coleta-Noite`
 * (20:25) em `scripts/lib/scheduled-tasks-table.ts`.
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { hasFlag, isMainModule } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { loadAnunciosConfig } from "./lib/anuncios-produtos-config.ts";
import { ROTULO_FONTE } from "./lib/anuncios-painel-core.ts";
import type { FonteAnuncios } from "./lib/anuncios-snapshot.ts";
import { coletarEGravar, fontesReais } from "./lib/anuncios-atualizacao.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG = "[anuncios-coleta-agendada]";

/**
 * Código de saída da rodada: 1 só quando nenhuma fonte tentada trouxe dado
 * (ou nenhuma foi tentada); falha parcial sai 0. @pure
 */
export function exitDaColeta(r: { tentadas: readonly FonteAnuncios[]; falhas: readonly FonteAnuncios[] }): 0 | 1 {
  if (r.tentadas.length === 0) return 1;
  return r.falhas.length >= r.tentadas.length ? 1 : 0;
}

export interface ColetaAgendadaDeps {
  rootDir: string;
  agora: Date;
  dryRun: boolean;
  env: Record<string, string | undefined>;
  /** Injetável para teste; o default liga os clientes reais (rede). */
  coletar?: typeof coletarEGravar;
  fontes?: typeof fontesReais;
  log?: (linha: string) => void;
}

/** Roda uma coleta. Nunca lança: erro inesperado vira exit 1 com a mensagem. */
export async function runColetaAgendada(d: ColetaAgendadaDeps): Promise<0 | 1> {
  const log = d.log ?? ((l: string) => process.stderr.write(`${LOG} ${l}\n`));
  if (!existsSync(resolve(d.rootDir, "data"))) {
    log("ERRO: data/ ausente (junction não montada?): nada coletado.");
    return 1;
  }
  const cfg = loadAnunciosConfig(d.rootDir);
  for (const a of cfg.avisos) log(`aviso de configuração: ${a}`);
  if (!cfg.config) {
    log("ERRO: sem configuração de produtos válida (data/anuncios/produtos.json): nada coletado.");
    return 1;
  }
  const config = cfg.config;
  if (d.dryRun) {
    log(`dry-run: coletaria ${config.produtos.length} produto(s) (Meta, Hotmart, Kit; só leitura) e gravaria data/anuncios/snapshot.json. Nada foi chamado.`);
    return 0;
  }
  try {
    const fontes = (d.fontes ?? fontesReais)(config, d.env);
    const r = await (d.coletar ?? coletarEGravar)(d.rootDir, config, fontes, d.agora);
    for (const f of r.falhas) log(`falha em ${ROTULO_FONTE[f]}: ${r.erros[f] ?? "sem detalhe"} (o snapshot mantém o último dado bom)`);
    const ok = r.tentadas.filter((f) => !r.falhas.includes(f));
    log(`snapshot gravado: ${ok.length} de ${r.tentadas.length} fonte(s) com dado novo${ok.length ? ` (${ok.map((f) => ROTULO_FONTE[f]).join(", ")})` : ""}.`);
    return exitDaColeta(r);
  } catch (e) {
    log(`ERRO: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

async function main(): Promise<void> {
  loadProjectEnv();
  process.exitCode = await runColetaAgendada({ rootDir: ROOT, agora: new Date(), dryRun: hasFlag(process.argv.slice(2), "--dry-run"), env: process.env });
}

if (isMainModule(import.meta.url)) {
  void main();
}
