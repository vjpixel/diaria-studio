#!/usr/bin/env node
/**
 * clarice-novos-html-state.ts (#4347 Etapa 4 D12; agendamento #4670)
 *
 * CLI fina sobre `scripts/lib/clarice-novos-state.ts` — calcula o SHA-256 do
 * `cloudflare-preview.html` do ciclo resolvido e decide se `--send-test`
 * deve rodar nesta invocação de `clarice-schedule-group.ts` (D12: pular
 * quando idêntico ao da última rodada — o digest mensal muda ~1x/mês, a
 * skill roda ~4×/semana).
 *
 * #4670: o `--finalize` original assumia disparo SEMPRE imediato. Quando o
 * envio do grupo `novos` é AGENDADO (não `--send-now`), `--finalize-scheduled`
 * grava o SHA (mata o `--send-test` redundante) e registra `pendingSend` —
 * SEM somar `sentCount`, porque o disparo ainda não aconteceu. `--reconcile`
 * consulta a Brevo (ao vivo, fora de teste) e resolve `pendingSend` sozinho:
 * confirmado → finaliza; ainda na fila → nada muda; cancelado/status
 * inesperado → limpa sem contar como enviado.
 *
 * Uso:
 *   npx tsx scripts/clarice-novos-html-state.ts --cycle 2606-07
 *     # imprime { htmlSha256, shouldSendTest, previousState }
 *   npx tsx scripts/clarice-novos-html-state.ts --cycle 2606-07 --finalize \
 *     --list-id 123 --campaign-id 456 [--sent-count 87]
 *     # disparo CONFIRMADO — grava o state (lastRunAt=agora, lastHtmlSha256=sha
 *     # atual, sentCount ACUMULADO); limpa pendingSend se o campaignId bater
 *   npx tsx scripts/clarice-novos-html-state.ts --cycle 2606-07 --finalize-scheduled \
 *     --list-id 123 --campaign-id 456 --scheduled-at 2026-08-06T10:00:00-03:00 --sent-count 70
 *     # campanha AGENDADA, disparo ainda não confirmado — grava SHA +
 *     # pendingSend; NÃO soma sentCount
 *   npx tsx scripts/clarice-novos-html-state.ts --reconcile
 *     # consulta a Brevo pro pendingSend (se houver) e resolve sozinho —
 *     # requer BREVO_CLARICE_API_KEY/BREVO_API_KEY; nunca rodado nos testes
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { getArg, getIntArg, getStringArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { monthlyDir } from "./lib/mensal/monthly-paths.ts";
import { brevoGetCampaign, brevoGet, BrevoRateLimitError } from "./lib/brevo-client.ts";
import {
  readNovosState,
  writeNovosState,
  sha256Hex,
  shouldSendTest,
  buildFinalizeScheduledState,
  buildFinalizeState,
  reconcilePendingSend,
  reconcileNovosSentCount,
  NOVOS_CAMPAIGN_NAME_PREFIX,
  readNovosSentStatsCache,
  writeNovosSentStatsCache,
  type NovosCampaignSentCount,
  type NovosSentStatsCache,
} from "./lib/clarice-novos-state.ts";
import { groupKeyFromCampaignName } from "./lib/clarice-wave-plan.ts";

interface BrevoCampaignListItem {
  id: number;
  name: string;
}
interface BrevoCampaignsListResponse {
  campaigns?: BrevoCampaignListItem[];
}
interface BrevoCampaignDetail {
  statistics?: { globalStats?: Record<string, number> };
}

/** Resultado de `fetchSentCampaignsByPrefix` (#14961). */
export interface SentCampaignsFetchResult {
  campaigns: NovosCampaignSentCount[];
  /** Campanhas do grupo que ficaram sem `sent` nesta rodada por causa do teto de GETs de detalhe. */
  missing: number;
  /** GETs de detalhe feitos nesta rodada (a listagem paginada não conta aqui). */
  detailFetches: number;
}

/**
 * Busca (paginado, `GET /v3/emailCampaigns?status=sent`) todas as campanhas
 * JÁ ENVIADAS cuja KEY (extraída do nome REAL via `groupKeyFromCampaignName`
 * — `Clarice {yymm} grupo:{key}`, `campaignNameFor` em
 * `clarice-schedule-group.ts`) começa com `prefix`, com o `sent` de cada uma
 * (`statistics.globalStats.sent` — mesmo campo/endpoint que
 * `clarice-guardrail-alarm.ts` já usa pra este mesmo API key).
 *
 * **Não** compara `prefix` contra o nome inteiro — nenhuma campanha real
 * começa literalmente com `"novos-"` (esse é o nome da KEY, não da
 * campanha); comparar o nome inteiro faz este filtro nunca casar nada,
 * mesmo bug de raiz do #4082 em `clarice-reapply-scheduled-html.ts`, já
 * corrigido lá com o mesmo helper. Campanha cujo nome não tem o sufixo
 * `grupo:...` reconhecível (`groupKeyFromCampaignName` retorna `null`) é
 * ignorada. Uma campanha sem stats ainda (`status === 404` no detalhe, raro)
 * entra com `sent: 0` em vez de quebrar a paginação inteira — a soma final
 * só fica levemente baixa, nunca lança.
 *
 * #14961 — com `opts.cache`, campanha cujo id já está no cache NÃO gera GET
 * de detalhe (o `sent` de campanha já enviada não muda), e o detalhe buscado
 * com `sent > 0` entra no cache (o objeto é MUTADO no lugar, então o que foi
 * buscado antes de um 429 no meio da rodada não se perde: o caller grava o
 * cache num `finally`). `opts.maxDetailFetches` limita os GETs de detalhe da
 * rodada: o que passar do teto conta em `missing` e fica para a próxima, em
 * vez de gastar a cota horária da conta (100 req/h, compartilhada com as
 * outras tasks da Clarice) de uma vez.
 */
export async function fetchSentCampaignsByPrefix(
  apiKey: string,
  prefix: string,
  opts: { cache?: NovosSentStatsCache; maxDetailFetches?: number } = {},
): Promise<SentCampaignsFetchResult> {
  const out: NovosCampaignSentCount[] = [];
  const cache = opts.cache;
  const maxDetailFetches = opts.maxDetailFetches ?? Number.POSITIVE_INFINITY;
  let missing = 0;
  let detailFetches = 0;
  let offset = 0;
  const limit = 50;
  for (;;) {
    const { body } = await brevoGet(apiKey, `/emailCampaigns?status=sent&limit=${limit}&offset=${offset}&sort=desc`);
    const campaigns = (body as BrevoCampaignsListResponse)?.campaigns ?? [];
    for (const c of campaigns) {
      const key = groupKeyFromCampaignName(c.name);
      if (key == null || !key.startsWith(prefix)) continue;
      const cached = cache?.campaigns[String(c.id)];
      if (cached) {
        out.push({ name: c.name, sent: cached.sent });
        continue;
      }
      if (detailFetches >= maxDetailFetches) {
        missing++;
        continue;
      }
      detailFetches++;
      const { status, body: detailBody } = await brevoGet(apiKey, `/emailCampaigns/${c.id}?statistics=globalStats`);
      const gs = status === 404 ? undefined : (detailBody as BrevoCampaignDetail)?.statistics?.globalStats;
      const sent = gs?.sent ?? 0;
      out.push({ name: c.name, sent });
      // `sent: 0` não entra no cache: pode ser stats ainda não populadas
      // (404 raro, ou globalStats vazio), e cachear o zero o tornaria eterno.
      if (cache && sent > 0) cache.campaigns[String(c.id)] = { name: c.name, sent };
    }
    if (campaigns.length < limit) break;
    offset += limit;
  }
  return { campaigns: out, missing, detailFetches };
}

/**
 * #14961 — teto de GETs de detalhe por rodada. Com o cache morno a rodada
 * típica busca 1 ou 2 campanhas novas; o teto só morde na 1ª rodada depois
 * do deploy (cache frio, centenas de campanhas no histórico), que então
 * aquece o cache ao longo de algumas rodadas sem estourar a cota de 100
 * req/h da conta.
 */
export const MAX_DETAIL_FETCHES_PER_RUN = 15;

/**
 * #4788 — reconcilia `sentCount` (já gravado no state por `--finalize`)
 * contra a soma real das campanhas `novos-*` na Brevo. Best-effort e
 * FAIL-SOFT por inteiro: sem API key configurada, ou qualquer falha de rede,
 * só avisa (nunca lança, nunca chama `process.exit`) — `--finalize` já
 * terminou com sucesso no momento em que esta função roda, e o contador que
 * ela audita não é lido por nenhum gate/decisão de volume hoje (issue #4788,
 * seção "Prioridade").
 *
 * #14961 — usa o cache de stats por campanha (`novos-sent-stats-cache.json`)
 * e grava o cache no `finally`, inclusive quando a rodada para num 429 ou
 * numa queda de conexão (`TypeError: terminated`/`fetch failed` do undici):
 * o que já foi buscado vale para a próxima rodada. 429 com `Retry-After`
 * longo não é re-tentado (o `brevoGet` desiste na hora, #6288); a rodada só
 * registra quanto a Brevo pediu para esperar. Com campanhas ainda sem stats
 * (teto de GETs atingido), a comparação fica para a próxima rodada em vez de
 * reportar uma divergência que é só falta de dado.
 */
export async function reconcileSentCountAgainstBrevo(
  expected: number,
  opts: { dataRoot?: string; maxDetailFetches?: number } = {},
): Promise<void> {
  const apiKey = process.env.BREVO_CLARICE_API_KEY ?? process.env.BREVO_API_KEY ?? "";
  if (!apiKey) {
    console.error("↷ reconciliação de sentCount (#4788) pulada — BREVO_CLARICE_API_KEY/BREVO_API_KEY não definido.");
    return;
  }
  const cache = readNovosSentStatsCache(opts.dataRoot);
  const cachedBefore = Object.keys(cache.campaigns).length;
  try {
    const fetched = await fetchSentCampaignsByPrefix(apiKey, NOVOS_CAMPAIGN_NAME_PREFIX, {
      cache,
      maxDetailFetches: opts.maxDetailFetches ?? MAX_DETAIL_FETCHES_PER_RUN,
    });
    if (fetched.missing > 0) {
      console.error(
        `↷ reconciliação de sentCount (#4788) parcial — ${fetched.missing} campanha(s) "${NOVOS_CAMPAIGN_NAME_PREFIX}*" ainda sem stats no cache ` +
          `(teto de ${opts.maxDetailFetches ?? MAX_DETAIL_FETCHES_PER_RUN} GETs por rodada, #14961); comparação adiada para a próxima rodada.`,
      );
      return;
    }
    const result = reconcileNovosSentCount(expected, fetched.campaigns);
    console.error(result.detail);
  } catch (e) {
    const err = e as Error;
    const retryAfter =
      e instanceof BrevoRateLimitError && e.retryAfterSecs != null ? ` (Brevo pediu ${e.retryAfterSecs}s de espera; sem retry)` : "";
    console.error(
      `↷ reconciliação de sentCount (#4788) falhou — não bloqueia --finalize: ${err.name ?? "Error"}: ${err.message}${retryAfter}`,
    );
  } finally {
    const cachedAfter = Object.keys(cache.campaigns).length;
    if (cachedAfter !== cachedBefore) {
      try {
        writeNovosSentStatsCache(cache, opts.dataRoot);
      } catch (e) {
        console.error(`↷ cache de stats do novos (#14961) não gravado: ${(e as Error).message}`);
      }
    }
  }
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const cycle = getArg(argv, "cycle");
  if (!cycle) {
    console.error("--cycle {conteúdo}-{envio} é obrigatório (ex: --cycle 2606-07).");
    process.exit(1);
  }
  // #4347: --data-root é OPCIONAL, uso interno de teste (mesmo padrão do
  // resto do projeto) — substitui a raiz de produção na leitura/escrita do
  // state file (não afeta a resolução do HTML, que segue `monthlyDir`).
  const dataRootArg = getArg(argv, "data-root") || undefined;
  const htmlPath = resolve(monthlyDir(cycle, { allowLegacyFallback: false }), "_internal", "cloudflare-preview.html");
  if (!existsSync(htmlPath)) {
    console.error(`❌ HTML não encontrado: ${htmlPath}`);
    process.exit(1);
  }
  const sha = sha256Hex(readFileSync(htmlPath, "utf8"));

  if (hasFlag(argv, "finalize-scheduled")) {
    let listId: number | undefined;
    let campaignId: number | undefined;
    let scheduledAt: string | undefined;
    let contactCount: number;
    try {
      listId = getIntArg(argv, "list-id", { min: 1 });
      campaignId = getIntArg(argv, "campaign-id", { min: 1 });
      scheduledAt = getStringArg(argv, "scheduled-at", { example: "2026-08-06T10:00:00-03:00" });
      contactCount = getIntArg(argv, "sent-count") ?? 0;
    } catch (e) {
      console.error(`❌ ${(e as Error).message}`);
      process.exit(1);
    }
    if (listId === undefined || campaignId === undefined || !scheduledAt) {
      console.error("--finalize-scheduled requer --list-id, --campaign-id e --scheduled-at.");
      process.exit(1);
    }
    const prev = readNovosState(dataRootArg);
    const state = buildFinalizeScheduledState(prev, {
      htmlSha256: sha,
      cycle,
      listId,
      campaignId,
      scheduledAt,
      contactCount,
    });
    writeNovosState(state, dataRootArg);
    console.error(
      `✓ state gravado (AGENDADO, pendente de confirmação) — campaignId=${campaignId} listId=${listId} ` +
        `scheduledAt=${scheduledAt} contactCount=${contactCount}. Rode --reconcile ou --finalize depois de confirmar o disparo.`,
    );
    console.log(JSON.stringify(state, null, 2));
    return;
  }

  if (hasFlag(argv, "finalize")) {
    let listIdRaw: number | undefined;
    let campaignIdRaw: number | undefined;
    let sentCountDelta: number;
    try {
      listIdRaw = getIntArg(argv, "list-id", { min: 1 });
      campaignIdRaw = getIntArg(argv, "campaign-id", { min: 1 });
      sentCountDelta = getIntArg(argv, "sent-count") ?? 0;
    } catch (e) {
      console.error(`❌ ${(e as Error).message}`);
      process.exit(1);
    }
    const prev = readNovosState(dataRootArg);
    const state = buildFinalizeState(prev, {
      htmlSha256: sha,
      cycle,
      listId: listIdRaw ?? null,
      campaignId: campaignIdRaw ?? null,
      sentCountDelta,
    });
    writeNovosState(state, dataRootArg);
    console.error(`✓ state gravado — lastCycle=${state.lastCycle} sentCount=${state.sentCount}`);
    console.log(JSON.stringify(state, null, 2));
    // #4788: reconciliação contra a Brevo é ASSÍNCRONA e disparada em
    // background (não `await`ada) — `main()` continua síncrona de propósito
    // (mesma razão do `runReconcile` separado: os testes existentes chamam
    // `main()` via captureAll SÍNCRONO, e um throw dentro de função `async`
    // nunca propaga sincronamente pro caller — ver docstring de
    // `captureAllAsync` em test/clarice-novos-html-state-4347.test.ts). O
    // processo Node não termina até essa promise assentar (fetch pendente =
    // handle ativo), então o log da reconciliação ainda sai antes do CLI
    // encerrar — só não bloqueia o `return` síncrono de `main()`.
    void reconcileSentCountAgainstBrevo(state.sentCount, { dataRoot: dataRootArg });
    return;
  }

  const prev = readNovosState(dataRootArg);
  const send = shouldSendTest(sha, prev);
  console.error(send ? "✓ SHA mudou (ou 1ª rodada) — --send-test deve rodar." : "↷ SHA idêntico à última rodada (D12) — pulando --send-test.");
  console.log(JSON.stringify({ htmlSha256: sha, shouldSendTest: send, previousState: prev }, null, 2));
}

/**
 * `--reconcile` (#4670): consulta a Brevo AO VIVO pro `pendingSend` (se
 * houver) e resolve sozinho — nunca chamado pelos testes deste módulo (só a
 * lógica pura `reconcilePendingSend`, com `fetchStatus` mockado, é testada).
 * Não precisa de `--cycle`/HTML — reconciliação é sobre o estado de ENVIO,
 * não de conteúdo.
 */
export async function runReconcile(argv: string[]): Promise<void> {
  const dataRootArg = getArg(argv, "data-root") || undefined;
  const prev = readNovosState(dataRootArg);
  if (!prev?.pendingSend) {
    console.error("↷ nenhum envio agendado pendente — nada a reconciliar.");
    console.log(JSON.stringify({ action: "no-pending" }, null, 2));
    return;
  }

  const apiKey = process.env.BREVO_CLARICE_API_KEY ?? process.env.BREVO_API_KEY ?? "";
  if (!apiKey) {
    console.error("❌ BREVO_CLARICE_API_KEY (ou BREVO_API_KEY) não definido — não é possível reconciliar.");
    process.exit(1);
  }

  const result = await reconcilePendingSend(prev, async (campaignId) => {
    const c = await brevoGetCampaign(apiKey, campaignId);
    return { status: c.status };
  });

  if (result.action !== "no-pending") writeNovosState(result.state, dataRootArg);

  const icon =
    result.action === "finalized"
      ? "✓"
      : result.action === "cancelled"
        ? "⚠"
        : result.action === "uncertain"
          ? "❓"
          : "↷";
  console.error(`${icon} ${result.detail}`);
  console.log(JSON.stringify({ action: result.action, state: result.state }, null, 2));

  // #4788: `--finalize` (main()) não é o ÚNICO caminho que incrementa
  // `sentCount` — `--reconcile` também soma quando o disparo agendado é
  // confirmado (branch "finalized" acima). Sem esta chamada, uma rodada que
  // SEMPRE agenda (`--finalize-scheduled` -> `--reconcile`, nunca
  // `--finalize` direto) nunca disparava a auditoria — mitigado na prática
  // porque a comparação é all-time (a próxima `--finalize` regular de
  // qualquer rodada pega a mesma divergência), mas cobrir os 2 caminhos que
  // incrementam `sentCount` fecha o gap sem esperar por essa outra rodada.
  // Mesmo padrão fire-and-forget do branch `--finalize` de `main()` acima —
  // best-effort, nunca bloqueia o retorno de `runReconcile`.
  if (result.action === "finalized") void reconcileSentCountAgainstBrevo(result.state.sentCount, { dataRoot: dataRootArg });
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "clarice-novos-html-state.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  loadProjectEnv();
  if (hasFlag(process.argv.slice(2), "reconcile")) {
    runReconcile(process.argv.slice(2)).catch((e) => {
      console.error("[clarice-novos-html-state] erro na reconciliação:", e);
      process.exit(1);
    });
  } else {
    main();
  }
}
