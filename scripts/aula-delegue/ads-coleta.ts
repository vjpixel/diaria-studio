/**
 * scripts/aula-delegue/ads-coleta.ts (#15346)
 *
 * Lê do Meta os anúncios, insights e o breakdown por posicionamento das
 * campanhas da aula, mais as inscrições pagas no Kit dos cursos
 * (`utm_medium` paid/nextags; `utm_term` = ad set), e grava o JSON que o
 * `ads-calc.ts` ranqueia. Só leitura.
 *
 * Uso (raiz do diaria-studio):
 *   doppler run -- npx tsx scripts/aula-delegue/ads-coleta.ts [flags]
 *
 *   --turma T        aula (AAAA-MM-DD ou sem-campo); default: a próxima pelos produtos
 *                    de data/anuncios/produtos.json. Só as inscrições dessa turma contam
 *   --campanhas A,B  campanhas Meta (default: platform.config.json → aula_delegue.campanhas[turma])
 *   --conversao X    action_type da inscrição no Meta (default: aula_delegue.conversao_meta)
 *   --equipe PATH    relatorio_quiz.py com `EQUIPE = {...}` (ids do Kit fora da contagem);
 *                    default: ../fluxo-criativo/scripts/delegue-ao-claude/relatorio_quiz.py
 *   --sem-equipe     não exclui a equipe
 *   --out PATH       default: data/aula-delegue/ads.json (com data: ads-AAAA-MM-DD.json)
 *
 * Conta de anúncios: a mesma do painel `/painel/anuncios` (`contaMetaDaAula`
 * → `resolverContaMeta`, #15588): `conta_meta` de `data/anuncios/produtos.json`
 * e, sem ela, a constante `META_ADS_AD_ACCOUNT_ID` de `meta-ads-ingest.ts`.
 * `META_ADS_AD_ACCOUNT_ID`/`FB_AD_ACCOUNT_ID` no ambiente não decidem a
 * conta; com outro valor, saem como AVISO no stderr. `produtos.json` com
 * problema (ausente, inválido, conta_meta ignorada) também sai como AVISO.
 *
 * Exit: 0 ok; 1 erro; 2 argumento inválido.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadAnunciosConfig } from "../lib/anuncios-produtos-config.ts";
import { isMainModule, refuseDryRunEntrypoint } from "../lib/cli-args.ts";
import { loadProjectEnv } from "../lib/env-loader.ts";
import { comTurma, turmaAtualDoRepo } from "../lib/aula-inscritos-atualizacao.ts";
import { loadKitCursosConfig, resolveKitCursosApiKey, turmaDoInscrito } from "../lib/kit-cursos-utm.ts";
import { listAllKitSubscribers } from "../lib/kit-subscribers.ts";
import { EFFECTIVE_STATUS_LISTAVEIS, ehPosicionamentoPrincipal } from "../lib/meta-posicionamentos.ts";
import {
  DEFAULTS,
  atribuirPagos,
  contaMetaDaAula,
  ehMediumPago,
  parseAdsColetaArgs,
  parseAulaDelegueConfig,
  parseEquipeIds,
  type AdLido,
  type AdsColetaArgs,
  type InscricaoPaga,
  verificarColetaKit,
} from "../lib/aula-delegue.ts";
import { graphList } from "./meta-graph.ts";
refuseDryRunEntrypoint(import.meta.url, "aula-delegue/ads-coleta.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function loadAulaDelegueConfig(root = ROOT) {
  const cfg = JSON.parse(readFileSync(resolve(root, "platform.config.json"), "utf8")) as Record<string, unknown>;
  return parseAulaDelegueConfig(cfg.aula_delegue);
}

function loadEquipe(args: AdsColetaArgs, root: string): Set<number> {
  if (args.semEquipe) return new Set();
  const path = args.equipe ? resolve(root, args.equipe) : resolve(root, "..", DEFAULTS.equipe);
  if (!existsSync(path)) {
    throw new Error(`arquivo da equipe não encontrado em ${path}. Passe --equipe PATH ou --sem-equipe.`);
  }
  return parseEquipeIds(readFileSync(path, "utf8"));
}

async function kitPagos(fora: Set<number>, turma: string): Promise<{ pagos: InscricaoPaga[]; comAtribuicao: number }> {
  const cfg = loadKitCursosConfig();
  const key = resolveKitCursosApiKey(cfg);
  if (!key.ok) throw new Error(key.reason);
  const pagos: InscricaoPaga[] = [];
  let comAtribuicao = 0;
  // status "all": cancelled/complained também contam (paga, gastou no anúncio).
  const subs = await listAllKitSubscribers({ apiKey: key.apiKey }, { status: "all", includeAttribution: true });
  const vistos = new Set<number>();
  for (const s of subs) {
    // utm_term/utm_content vêm no bloco attribution, fora do tipo declarado.
    const at = (s.attribution ?? null) as unknown as Record<string, string | null | undefined> | null;
    if (at && Object.values(at).some((v) => v != null && v !== "")) comAtribuicao++;
    if (!at || turmaDoInscrito(s) !== turma) continue;
    if (fora.has(s.id) || vistos.has(s.id) || !ehMediumPago(at.utm_medium)) continue;
    vistos.add(s.id);
    pagos.push({ conjunto: String(at.utm_term ?? ""), anuncio: String(at.utm_content ?? ""), medium: String(at.utm_medium) });
  }
  return { pagos, comAtribuicao };
}

export async function runAdsColeta(args: AdsColetaArgs, root = ROOT): Promise<string> {
  const cfg = loadAulaDelegueConfig(root);
  const turma = args.turma ?? turmaAtualDoRepo(root);
  const campanhas = args.campanhas ?? cfg.campanhas[turma];
  if (!campanhas) {
    throw new Error(`sem campanhas da turma ${turma} em platform.config.json → aula_delegue.campanhas (ou passe --campanhas)`);
  }
  process.stderr.write(`[aula-delegue/ads-coleta] turma ${turma}, campanhas ${campanhas.join(", ")}\n`);
  const conversao = args.conversao ?? cfg.conversaoMeta;
  const outPath = resolve(root, args.out ?? comTurma(DEFAULTS.adsJson, turma));
  const equipe = loadEquipe(args, root);

  const anuncios = loadAnunciosConfig(root);
  const { conta, origem, avisos } = contaMetaDaAula(process.env, anuncios.config?.contaMeta);
  // Avisos do produtos.json (#15588): um arquivo inválido devolve `config: null`
  // e a conta cai na constante; sem o aviso, a troca de conta passaria calada.
  for (const a of [...anuncios.avisos.map((x) => `data/anuncios/produtos.json: ${x}`), ...avisos]) {
    process.stderr.write(`[aula-delegue/ads-coleta] AVISO: ${a}\n`);
  }
  process.stderr.write(`[aula-delegue/ads-coleta] conta ${conta} (${origem})\n`);
  const filtering = JSON.stringify([{ field: "campaign.id", operator: "IN", value: campanhas }]);
  const ads = await graphList(`${conta}/ads`, {
    fields: "id,name,status,effective_status,adset{id,name,status,daily_budget},campaign{id,status,daily_budget}",
    // A listagem esconde ARCHIVED por padrão, mas o insights traz o gasto deles.
    effective_status: JSON.stringify(EFFECTIVE_STATUS_LISTAVEIS),
    filtering,
    limit: "200",
  });
  const base = await graphList(`${conta}/insights`, {
    level: "ad",
    date_preset: "maximum",
    filtering,
    fields: "ad_id,adset_id,ad_name,spend,impressions,reach,frequency,inline_link_clicks,cpm,actions",
    limit: "500",
  });
  const brk = await graphList(`${conta}/insights`, {
    level: "ad",
    date_preset: "maximum",
    filtering,
    breakdowns: "publisher_platform,platform_position",
    fields: "ad_id,impressions,inline_link_clicks",
    limit: "500",
  });
  const { pagos, comAtribuicao } = await kitPagos(equipe, turma);

  const out: Record<string, AdLido & Record<string, unknown>> = {};
  for (const a of ads) {
    out[a.id] = {
      id: a.id, nome: a.name, status: a.effective_status, conjunto: a.adset?.id, conjStatus: a.adset?.status, orc: a.adset?.daily_budget,
      gasto: 0, imp: 0, alc: 0, freq: 0, cli: 0, cpm: 0, lpv: 0, meta: 0, eng: 0, nP: 0, cP: 0, kit: 0,
    };
  }
  const orfaos: { ad_id: string; nome: string; gasto: number }[] = [];
  for (const l of base) {
    const o = out[l.ad_id];
    if (!o) {
      orfaos.push({ ad_id: String(l.ad_id), nome: String(l.ad_name ?? ""), gasto: +l.spend });
      continue;
    }
    Object.assign(o, { gasto: +l.spend, imp: +l.impressions, alc: +l.reach, freq: +l.frequency, cli: +(l.inline_link_clicks ?? 0), cpm: +(l.cpm ?? 0) });
    for (const x of l.actions ?? []) {
      if (x.action_type === "landing_page_view") o.lpv = +x.value;
      if (x.action_type === conversao) o.meta = +x.value;
      if (x.action_type === "post_engagement") o.eng = +x.value;
      if (x.action_type === "comment") o.coment = +x.value;
    }
  }
  for (const l of brk) {
    const o = out[l.ad_id];
    if (o && ehPosicionamentoPrincipal(l.publisher_platform, l.platform_position)) {
      o.nP += +l.impressions;
      o.cP += +(l.inline_link_clicks ?? 0);
    }
  }
  const lista = Object.values(out).sort((x, y) => x.id.localeCompare(y.id));
  const gastoTotal = base.reduce((t, l) => t + (+l.spend || 0), 0);
  verificarColetaKit({ comAtribuicao, pagos: pagos.length, gasto: gastoTotal });
  const ambiguas: InscricaoPaga[] = [];
  const semDono = atribuirPagos(lista, pagos, ambiguas);
  if (orfaos.length) {
    const g = orfaos.reduce((t, o) => t + o.gasto, 0);
    process.stderr.write(`[aula-delegue/ads-coleta] AVISO: ${orfaos.length} linha(s) de insights sem anúncio na lista, gasto R$ ${g.toFixed(2)}: ${orfaos.map((o) => o.ad_id).join(", ")}\n`);
  }
  if (ambiguas.length) {
    process.stderr.write(`[aula-delegue/ads-coleta] AVISO: ${ambiguas.length} inscrição(ões) em ad set com mais de um anúncio, sem código ADnn que desempate (ficam sem dono)\n`);
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify({ lidoEm: new Date().toISOString(), campanhas, ads: lista, totalPagos: pagos.length, semDono, ambiguas: ambiguas.length, orfaos }, null, 1));
  console.table(lista.map((o) => ({ nome: o.nome, st: o.status, gasto: o.gasto, imp: o.imp, cli: o.cli, lpv: o.lpv, nP: o.nP, cP: o.cP, kit: o.kit, meta: o.meta })));
  process.stderr.write(`[aula-delegue/ads-coleta] pagos no Kit: ${pagos.length}, sem anúncio: ${semDono.length} → ${outPath}\n`);
  return outPath;
}

async function main(): Promise<void> {
  let args: AdsColetaArgs;
  try {
    args = parseAdsColetaArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`[aula-delegue/ads-coleta] ${(e as Error).message}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(
      "Uso: doppler run -- npx tsx scripts/aula-delegue/ads-coleta.ts [--turma T] [--campanhas A,B] [--conversao X] [--equipe PATH | --sem-equipe] [--out PATH]\n",
    );
    return;
  }
  loadProjectEnv();
  await runAdsColeta(args);
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[aula-delegue/ads-coleta] ERRO: ${(err as Error).message ?? String(err)}\n`);
    process.exitCode = 1;
  });
}
