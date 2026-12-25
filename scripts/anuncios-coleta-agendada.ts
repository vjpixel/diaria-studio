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
 *     o aviso no painel e o stderr do log lista a falha). Falha isolada não
 *     vira alarme (decisão do editor de 12/12/2026);
 *   - 1: sem `data/` (junction não montada), sem configuração de produtos
 *     válida, TODAS as fontes tentadas falharam (credencial errada, rede
 *     fora), ou uma fonte falhou em `RODADAS_PARA_AVISAR` rodadas seguidas
 *     (#16948). Aí o `Diaria-Systemd-Failed-Units-Alarm` avisa.
 *
 * A sequência de falhas fica em `data/anuncios/coleta-falhas.json`, e não no
 * snapshot, que o "Atualizar agora" também regrava: só esta coleta conta.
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
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { applyCliAction, hasFlag, isMainModule, type CliSpec } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { loadAnunciosConfig } from "./lib/anuncios-produtos-config.ts";
import { ROTULO_FONTE } from "./lib/anuncios-painel-core.ts";
import { FONTES_ANUNCIOS, lerSnapshot, type AnunciosSnapshot, type FonteAnuncios } from "./lib/anuncios-snapshot.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { coletarEGravar, fontesReais } from "./lib/anuncios-atualizacao.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG = "[anuncios-coleta-agendada]";
const CLI_SPEC: CliSpec = { script: "scripts/anuncios-coleta-agendada.ts", booleans: ["dry-run"] };

/** Rodadas agendadas seguidas com falha na mesma fonte para avisar: 4 = 2 dias. */
export const RODADAS_PARA_AVISAR = 4;

export interface FalhasSeguidas {
  /** ISO da última rodada agendada contada; `null` antes da primeira. */
  em: string | null;
  porFonte: Partial<Record<FonteAnuncios, number>>;
}

/**
 * Soma esta rodada à sequência: fonte que falhou avança, as demais saem.
 * Coleta boa posterior à última rodada contada (`coletadoEm`, na prática o
 * "Atualizar agora") quebra a sequência. @pure
 */
export function contarFalhas(
  anterior: FalhasSeguidas,
  falhas: readonly FonteAnuncios[],
  snapshotAntes: AnunciosSnapshot | null,
  agora: Date,
): FalhasSeguidas {
  const porFonte: FalhasSeguidas["porFonte"] = {};
  for (const f of falhas) {
    const boa = snapshotAntes?.[f].coletadoEm;
    const recuperou = !!boa && !!anterior.em && Date.parse(boa) > Date.parse(anterior.em);
    porFonte[f] = (recuperou ? 0 : (anterior.porFonte[f] ?? 0)) + 1;
  }
  return { em: agora.toISOString(), porFonte };
}

const falhasPath = (rootDir: string): string => resolve(rootDir, "data", "anuncios", "coleta-falhas.json");

/** Arquivo ausente = começo; ilegível recomeça do zero, com aviso no log. */
function lerFalhas(rootDir: string, log: (l: string) => void): FalhasSeguidas {
  const vazio: FalhasSeguidas = { em: null, porFonte: {} };
  const path = falhasPath(rootDir);
  if (!existsSync(path)) return vazio;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    const porFonte: FalhasSeguidas["porFonte"] = {};
    for (const f of FONTES_ANUNCIOS) {
      const n = raw.porFonte[f];
      if (Number.isInteger(n) && n > 0) porFonte[f] = n;
    }
    return { em: typeof raw.em === "string" ? raw.em : null, porFonte };
  } catch (e) {
    log(`aviso: data/anuncios/coleta-falhas.json ilegível (${e instanceof Error ? e.message : String(e)}): contagem de falhas recomeça do zero.`);
    return vazio;
  }
}

/**
 * Código de saída da rodada: 1 quando nenhuma fonte tentada trouxe dado (ou
 * nenhuma foi tentada) ou quando há fonte com falha persistente; falha
 * parcial isolada sai 0. @pure
 */
export function exitDaColeta(r: {
  tentadas: readonly FonteAnuncios[];
  falhas: readonly FonteAnuncios[];
  persistentes?: readonly FonteAnuncios[];
}): 0 | 1 {
  if (r.tentadas.length === 0 || r.persistentes?.length) return 1;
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
    const antes = lerSnapshot(d.rootDir).snapshot; // antes de a coleta regravar
    const r = await (d.coletar ?? coletarEGravar)(d.rootDir, config, fontes, d.agora);
    for (const f of r.falhas) log(`falha em ${ROTULO_FONTE[f]}: ${r.erros[f] ?? "sem detalhe"} (o snapshot mantém o último dado bom)`);
    const ok = r.tentadas.filter((f) => !r.falhas.includes(f));
    log(`snapshot gravado: ${ok.length} de ${r.tentadas.length} fonte(s) com dado novo${ok.length ? ` (${ok.map((f) => ROTULO_FONTE[f]).join(", ")})` : ""}.`);
    const seguidas = contarFalhas(lerFalhas(d.rootDir, log), r.falhas, antes, d.agora);
    writeFileAtomic(falhasPath(d.rootDir), JSON.stringify(seguidas, null, 2) + "\n");
    const persistentes = r.falhas.filter((f) => seguidas.porFonte[f]! >= RODADAS_PARA_AVISAR);
    for (const f of persistentes) log(`AVISO: ${ROTULO_FONTE[f]} falhando há ${seguidas.porFonte[f]} rodadas seguidas (${r.erros[f] ?? "sem detalhe"}). Saída 1 para o alarme de units falhas.`);
    return exitDaColeta({ ...r, persistentes });
  } catch (e) {
    log(`ERRO: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

/** `hasFlag` recebe o nome sem os hífens. @pure */
export const querDryRun = (argv: string[]): boolean => hasFlag(argv, "dry-run");

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv();
  process.exitCode = await runColetaAgendada({ rootDir: ROOT, agora: new Date(), dryRun: querDryRun(argv), env: process.env });
}

if (isMainModule(import.meta.url)) {
  void main();
}
