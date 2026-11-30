/**
 * #13994: o núcleo deste módulo (transporte Brevo, cache KV, créditos do plano,
 * leitura das abas, respostas de erro) mora em
 * `scripts/lib/shared/brevo-dashboard-api.ts`, compartilhado com o Studio, e é
 * reexportado aqui por inteiro para os imports do Worker e dos testes seguirem
 * iguais. Ficam aqui só o que re-renderiza o painel com o `renderDashboardHtml`
 * do Worker: o wrapper `buildRateLimitFallback` e os fallbacks de
 * indisponibilidade, erro fatal e coalescing.
 */
import type { Env } from "./types.ts";
import { renderDashboardHtml } from "./sections-core.ts";
import {
  LASTGOOD_CAMPAIGNS_KEY,
  readKvTabs,
  resolvePlanTotal,
  loadMonthlyTotalsArchive,
  upstreamErrorResponse,
  buildUpstreamErrorStaleResponse,
  genericFatalErrorResponse,
  injectFatalErrorBanner,
  injectInflightBanner,
  buildLinkSectionsByCycleForFallback,
  buildLinkTitlesByCycleForFallback,
  buildRateLimitFallbackWith,
} from "../../../scripts/lib/shared/brevo-dashboard-api.ts";
export * from "../../../scripts/lib/shared/brevo-dashboard-api.ts";

/**
 * #2733: monta a resposta de fallback quando o Brevo está em rate-limit (429).
 * Serve o dashboard com campanhas STALE (do KV `dash:lastgood:campaigns`) + as
 * abas de KV FRESCAS (Cupons/Contatos/coortes/MV via readKvTabs) + banner — em
 * vez do HTML inteiro congelado, que escondia dado KV recém-publicado.
 *
 * `mode="kv-only"` sempre (#2779): no caminho de erro nunca fazemos chamada
 * externa ao vivo (getCouponUsage) — honramos o KV, e um KV miss de cupons
 * vira tab oculta em vez de fetch Stripe. `Array.isArray` guarda contra KV
 * corrompido. Se o re-render lançar, degrada pro 503 amigável (nunca 500).
 *
 * Exported for unit tests (#2733).
 */
export function buildRateLimitFallback(
  env: Env,
  retryAfterSecs: number | null,
  planCreditsOverride?: number | null,
): Promise<Response> {
  return buildRateLimitFallbackWith(renderDashboardHtml, env, retryAfterSecs, planCreditsOverride);
}

/**
 * #4251: irmã de `buildRateLimitFallback` — mesma composição (campanhas
 * STALE do KV `dash:lastgood:campaigns` + abas de KV FRESCAS via
 * `readKvTabs`), mas pro caso de indisponibilidade genérica da Brevo (403 ou
 * 5xx, ver `isBrevoOutageStatus`) em vez de rate-limit (429). Banner honesto
 * distinto (`injectUpstreamErrorBanner`, com "defasado desde {timestamp}"
 * quando `generatedAt` estiver no payload stale) — não afirma "rate limit"
 * quando a causa real é outra.
 *
 * `mode="kv-only"` (#2779) e `Array.isArray` guard seguem o mesmo racional de
 * `buildRateLimitFallback`. Sem STATS_CACHE ou sem stale bom pra servir →
 * `upstreamErrorResponse` (erro explícito, nunca página em branco nem dado
 * inventado — critério do #4251).
 *
 * Exported for unit tests (#4251).
 */
export async function buildUpstreamErrorFallback(
  env: Env,
  status: number,
  planCreditsOverride?: number | null,
): Promise<Response> {
  if (!env.STATS_CACHE) return upstreamErrorResponse(status, true);
  const staleCampaignsRaw = (await env.STATS_CACHE
    .get(LASTGOOD_CAMPAIGNS_KEY, "json")
    .catch(() => null)) as
    | { campaigns?: unknown[]; scheduled?: unknown[]; campaignsLimit?: unknown; generatedAt?: unknown }
    | null;
  if (!staleCampaignsRaw) return upstreamErrorResponse(status, true);
  const staleCampaignsLimit =
    typeof staleCampaignsRaw.campaignsLimit === "number" ? staleCampaignsRaw.campaignsLimit : null;
  const staleGeneratedAt = typeof staleCampaignsRaw.generatedAt === "string" ? staleCampaignsRaw.generatedAt : null;
  const { cohorts, mvStatus, contactsSummary, couponUsage, eiaEngagement, postmasterSpam, hourTestState, couponClariceClass } = await readKvTabs(env, "kv-only");
  const planCredits =
    typeof planCreditsOverride === "number"
      ? planCreditsOverride
      : await resolvePlanTotal(env, "kv-only").catch(() => null);
  const rawCampaigns = staleCampaignsRaw.campaigns;
  const rawScheduled = staleCampaignsRaw.scheduled;
  const staleCampaigns = (Array.isArray(rawCampaigns) ? rawCampaigns : []) as Parameters<
    typeof renderDashboardHtml
  >[0];
  const staleScheduled = (Array.isArray(rawScheduled) ? rawScheduled : []) as Parameters<
    typeof renderDashboardHtml
  >[1];
  try {
    const [linkSectionsByCycle, linkTitlesByCycle, monthlyArchive] = await Promise.all([
      buildLinkSectionsByCycleForFallback(env, staleCampaigns, staleScheduled),
      buildLinkTitlesByCycleForFallback(env, staleCampaigns, staleScheduled),
      loadMonthlyTotalsArchive(env).catch(() => null), // #8115: só KV, nunca Brevo
    ]);
    const html = renderDashboardHtml(
      staleCampaigns,
      staleScheduled,
      cohorts,
      mvStatus,
      contactsSummary,
      couponUsage,
      eiaEngagement,
      planCredits,
      null, // dataGeneratedAt: KV stale payload não tem timestamp de render fiável aqui (o banner usa staleGeneratedAt à parte)
      staleCampaignsLimit,
      postmasterSpam,
      { linkSectionsByCycle, linkTitlesByCycle, hourTestState, monthlyArchive, couponClariceClass }, // #5189 / #8115 / #9617
    );
    return buildUpstreamErrorStaleResponse(html, status, staleGeneratedAt);
  } catch (renderErr) {
    console.error(
      "[#4251] re-render no fallback de indisponibilidade da Brevo falhou — degradando p/ 503:",
      renderErr instanceof Error ? renderErr.message : renderErr,
    );
    return upstreamErrorResponse(status, true);
  }
}

/**
 * #4187: catch de ÚLTIMA INSTÂNCIA do render autenticado (`/`) -- Cloudflare
 * `Error 1101` é sempre uma exceção JS não-tratada escapando do `fetch()`
 * handler, seja qual for a causa raiz (Brevo, KV, um bug de render ainda não
 * catalogado). Chamada pelo `catch` mais externo em `index.ts`, quando algo
 * ESCAPOU de todos os catches específicos já existentes (BrevoRateLimitError,
 * o catch genérico de `buildDashboardResponse`, etc.) -- ou seja, é
 * literalmente o caso "não sabemos o que lançou".
 *
 * Reusa a MESMA composição de dado stale que `buildRateLimitFallback` (KV
 * `dash:lastgood:campaigns` + abas de KV frescas via `readKvTabs` + créditos
 * do plano), mas com banner honesto sobre erro inesperado -- não presume
 * rate-limit. Estruturalmente idêntica a `buildRateLimitFallback` no quesito
 * que importa aqui: NUNCA lança. Qualquer falha no meio do caminho degrada
 * pra `genericFatalErrorResponse()` (zero I/O, piso absoluto).
 *
 * `cause` é só logado (nunca exposto ao cliente) -- é a exceção que o
 * `catch` externo capturou antes de chamar esta função.
 */
export async function buildFatalErrorFallback(env: Env, cause: unknown): Promise<Response> {
  console.error(
    "[#4187] catch de última instância — exceção não-tratada no render autenticado:",
    cause instanceof Error ? (cause.stack ?? cause.message) : cause,
  );
  try {
    if (!env.STATS_CACHE) return genericFatalErrorResponse();
    const staleCampaignsRaw = (await env.STATS_CACHE
      .get(LASTGOOD_CAMPAIGNS_KEY, "json")
      .catch(() => null)) as { campaigns?: unknown[]; scheduled?: unknown[]; campaignsLimit?: unknown } | null;
    if (!staleCampaignsRaw) return genericFatalErrorResponse();
    const staleCampaignsLimit =
      typeof staleCampaignsRaw.campaignsLimit === "number" ? staleCampaignsRaw.campaignsLimit : null;
    const { cohorts, mvStatus, contactsSummary, couponUsage, eiaEngagement, postmasterSpam, hourTestState, couponClariceClass } =
      await readKvTabs(env, "kv-only");
    const planCredits = await resolvePlanTotal(env, "kv-only").catch(() => null);
    const rawCampaigns = staleCampaignsRaw.campaigns;
    const rawScheduled = staleCampaignsRaw.scheduled;
    const staleCampaigns = (Array.isArray(rawCampaigns) ? rawCampaigns : []) as Parameters<
      typeof renderDashboardHtml
    >[0];
    const staleScheduled = (Array.isArray(rawScheduled) ? rawScheduled : []) as Parameters<
      typeof renderDashboardHtml
    >[1];
    // #4184: coluna "Seção" também populada aqui — mesmo racional de
    // buildRateLimitFallback (custo é só KV, nunca Brevo).
    // #4198: idem pro título editorial da coluna "Conteúdo".
    // #8115: histórico backfillado pra "Totais por mês" — idem, só KV.
    const [linkSectionsByCycle, linkTitlesByCycle, monthlyArchive] = await Promise.all([
      buildLinkSectionsByCycleForFallback(env, staleCampaigns, staleScheduled),
      buildLinkTitlesByCycleForFallback(env, staleCampaigns, staleScheduled),
      loadMonthlyTotalsArchive(env).catch(() => null),
    ]);
    const html = renderDashboardHtml(
      staleCampaigns,
      staleScheduled,
      cohorts,
      mvStatus,
      contactsSummary,
      couponUsage,
      eiaEngagement,
      planCredits,
      null,
      staleCampaignsLimit,
      postmasterSpam,
      { linkSectionsByCycle, linkTitlesByCycle, hourTestState, monthlyArchive, couponClariceClass }, // #4184 / #4198 / #5189 / #8115 / #9617
    );
    return new Response(injectFatalErrorBanner(html), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Dashboard-Stale": "fatal-error",
      },
    });
  } catch (renderErr) {
    console.error(
      "[#4187] fallback de última instância TAMBÉM falhou — degradando pro estado mínimo absoluto:",
      renderErr instanceof Error ? renderErr.message : renderErr,
    );
    return genericFatalErrorResponse();
  }
}

/**
 * #3644: fallback servido pela rota `/` quando `tryAcquireRefreshLock` sinaliza
 * que outra request já está no meio do live-fetch. Reusa o mesmo payload STALE
 * (`dash:lastgood:campaigns`) + abas de KV frescas que `buildRateLimitFallback`
 * usa pro caso de 429 -- mas com banner honesto (não é rate-limit da Brevo) e
 * sem `Retry-After` (a janela é de segundos, não o reset da Brevo).
 *
 * Retorna `null` quando não há stale bom pra servir (KV ausente/vazio, ou o
 * re-render falhar) -- nesse caso o caller deve prosseguir com o live-fetch
 * mesmo sem o lock (fail-open: pior caso é idêntico ao comportamento
 * pré-#3644, nunca pior).
 */
export async function buildInflightCoalescedFallback(
  env: Env,
  planCreditsOverride?: number | null,
): Promise<Response | null> {
  if (!env.STATS_CACHE) return null;
  const staleCampaignsRaw = (await env.STATS_CACHE
    .get(LASTGOOD_CAMPAIGNS_KEY, "json")
    .catch(() => null)) as { campaigns?: unknown[]; scheduled?: unknown[]; campaignsLimit?: unknown } | null;
  if (!staleCampaignsRaw) return null;
  const staleCampaignsLimit =
    typeof staleCampaignsRaw.campaignsLimit === "number" ? staleCampaignsRaw.campaignsLimit : null;
  const { cohorts, mvStatus, contactsSummary, couponUsage, eiaEngagement, postmasterSpam, hourTestState, couponClariceClass } =
    await readKvTabs(env, "kv-only");
  const planCredits =
    typeof planCreditsOverride === "number"
      ? planCreditsOverride
      : await resolvePlanTotal(env, "kv-only").catch(() => null);
  const rawCampaigns = staleCampaignsRaw.campaigns;
  const rawScheduled = staleCampaignsRaw.scheduled;
  const staleCampaigns = (Array.isArray(rawCampaigns) ? rawCampaigns : []) as Parameters<
    typeof renderDashboardHtml
  >[0];
  const staleScheduled = (Array.isArray(rawScheduled) ? rawScheduled : []) as Parameters<
    typeof renderDashboardHtml
  >[1];
  try {
    // #8115: histórico backfillado pra "Totais por mês" — só KV, nunca Brevo
    // (seguro neste caminho de coalescing, que por design não chama a Brevo).
    const monthlyArchive = await loadMonthlyTotalsArchive(env).catch(() => null);
    const html = renderDashboardHtml(
      staleCampaigns,
      staleScheduled,
      cohorts,
      mvStatus,
      contactsSummary,
      couponUsage,
      eiaEngagement,
      planCredits,
      null,
      staleCampaignsLimit,
      postmasterSpam, // #4063
      { hourTestState, monthlyArchive, couponClariceClass }, // #5189 / #8115 / #9617 self-review: fallback de coalescing também escopa (linkSectionsByCycle/linkTitlesByCycle seguem fora — gap pré-existente, não fechado aqui)
    );
    return new Response(injectInflightBanner(html), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Dashboard-Stale": "inflight-coalesced",
      },
    });
  } catch (renderErr) {
    console.error(
      "[#3644] fallback de coalescing (/) falhou ao re-renderizar -- caller deve prosseguir com o live-fetch:",
      renderErr instanceof Error ? renderErr.message : renderErr,
    );
    return null;
  }
}
