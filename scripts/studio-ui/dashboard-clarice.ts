/**
 * dashboard-clarice.ts (#3563 — fatia 9 do epic #3554 "Studio UI", endereça #3553-A)
 *
 * Modo LOCAL do dashboard mensal (Clarice/Brevo) — reusa `renderDashboardHtml`
 * de `scripts/lib/shared/brevo-dashboard-sections-core.ts`, o mesmo módulo que o
 * Worker `brevo-dashboard` reexporta (zero fork de template; #13994).
 *
 * #4206 (inverte a direção do #4186): o render DEFAULT (`buildClariceDashboardHtml()`,
 * sem `fresh`) agora é 100% KV-only — ZERO chamadas Brevo ao abrir o painel.
 * Studio = consumidor read-only do KV; o Worker `clarice-dashboard` (que tem
 * cache, retry de 429 e last-good, `dash:lastgood:campaigns`) e o push diário
 * das 08:30 (`clarice-db-summary.ts` → `contacts:summary`) são os ÚNICOS
 * escritores. `renderClariceDashboardKvOnlyUncached()` lê
 * `dash:lastgood:campaigns` + `readKvTabs(env, "kv-only")` +
 * `fetchPlanCredits(env, "kv-only")` (nenhum dos três chama a Brevo em modo
 * "kv-only" — só o KV) e injeta um banner mostrando o `fetchedAt` real da
 * última coleta (`generatedAt` do payload `dash:lastgood:campaigns`) — a
 * defasagem fica VISÍVEL, não suposta (#4187 pediu o mesmo banner; ver
 * `injectKvOnlyBanner` abaixo, que reusa o padrão dos banners de
 * `buildRateLimitFallback`/`buildFatalErrorFallback` em brevo-api.ts sem
 * reusar a wording de erro — aqui não há nenhum erro, é o comportamento NOVO
 * do painel). Fresqueza vira ação EXPLÍCITA do editor: o botão "Atualizar
 * agora" do banner é um link `?fresh=1` (mesmo mecanismo de bypass de cache
 * já usado pelo Worker e pelo `PAGE_CACHE_TTL_MS` abaixo) que dispara
 * `renderClariceDashboardLiveUncached()` — o fetch ao vivo de sempre (com
 * `skipKvCache: true` nas 3 chamadas, #4186), inalterado.
 *
 * Documentação original (ainda válida para o caminho AO VIVO, `?fresh=1`):
 * monta os inputs a partir de fontes LOCAIS em vez do KV do Worker quando o
 * editor pede dado fresco:
 *
 *   - campanhas enviadas/agendadas → Brevo API direto (`fetchRecentCampaigns`/
 *     `fetchScheduledCampaigns`/`fetchPlanCredits` de brevo-api.ts, com
 *     `BREVO_CLARICE_API_KEY` do `.env`) — dado vivo, não snapshot KV.
 *   - `contactsSummary` (aba Contatos) → store SQLite LOCAL direto
 *     (`scripts/lib/clarice-db.ts` + `computeStoreSummary` de
 *     `scripts/clarice-db-summary.ts`) — MELHOR que o snapshot KV (#3553): não
 *     depende do push diário das 08:30, sempre fresco.
 *   - coortes de engajamento / cupons Stripe / engajamento É IA?
 *     (`cohorts`/`couponUsage`/`eiaEngagement`, via `readKvTabs`) → #4165/#4173:
 *     agora lidas do namespace KV REAL do Worker `clarice-dashboard`
 *     (`STATS_CACHE`, id `2f87d65d735c499ab8f465774d0167e2`) via
 *     `RemoteKvNamespace` (`scripts/lib/cloudflare-kv-upload.ts`), não mais de
 *     um `MemoryKv` em processo sempre vazio. Fail-soft por construção: sem
 *     `CLOUDFLARE_ACCOUNT_ID`/`CLOUDFLARE_WORKERS_TOKEN` no env, ou com
 *     qualquer falha de rede, `buildEnv()` degrada pro `MemoryKv` de antes —
 *     o painel NUNCA passa a depender de rede pra carregar. Quando um desses
 *     3 payloads vem `null` mesmo assim (credenciais ausentes, KV
 *     inalcançável, ou genuinamente nunca populado), `renderDashboardHtml`
 *     recebe `{ studioMode: true }` e cada seção mostra um aviso
 *     "indisponível no painel local" com link pro dashboard Cloudflare real,
 *     em vez de instruir "rode o script X" (que fazia sentido no Worker, não
 *     necessariamente aqui) ou — no caso da aba Cupons — sumir sem
 *     explicação (#4173).
 *   - `mvStatus` (status MillionVerifier por grupo): permanece `null` aqui,
 *     mas isso NÃO é o gap desta issue — a seção correspondente
 *     (`renderMvStatusSection`) foi deliberadamente removida da composição de
 *     `renderDashboardHtml` no #2736 (ruído, decisão do editor) e não tem
 *     mais nenhum ponto de render, no Worker OU no Studio. `readKvTabs`
 *     continua lendo a chave (custo desprezível, paralelo às outras) só
 *     porque reverter a leitura seria mais cirurgia do que o #2736 pediu.
 *
 * Cache de página de 5min (mesmo TTL do edge cache do Worker, #2144) —
 * protege contra o limite HORÁRIO da Brevo em reloads repetidos do editor
 * (incidente documentado: investigação manual em loop já quebrou o
 * clarice-dashboard remoto). `fresh: true` bypassa (mesmo espírito do
 * `?fresh=1` do Worker).
 */

import { loadProjectEnv } from "../lib/env-loader.ts";
loadProjectEnv();

// #14649: nada de import de VALOR de node:sqlite aqui — num Node sem o builtin
// o módulo quebraria ao carregar; `openClariceDbReadOnly` checa a versão antes.
import { DEFAULT_DB_PATH, openClariceDbReadOnly } from "../lib/clarice-db.ts";
import { computeStoreSummary } from "../clarice-db-summary.ts";
import {
  fetchRecentCampaigns,
  fetchScheduledCampaigns,
  resolvePlanTotal, // #6394: substitui fetchPlanCredits no caminho kv-only — entrega o total já snapshot-consistente
  fetchPlanCredits, // #6394: mantido pro caminho AO VIVO (skipKvCache=true) — combinado com cumulativeSent AO VIVO logo abaixo, nunca via KV
  readKvTabs,
  CAMPAIGNS_FETCH_LIMIT,
  BrevoRateLimitError,
  buildRateLimitFallbackWith, // #4187: reusa o fallback last-good+banner do Worker (usado só no caminho AO VIVO, ver #4206); #13994: render injetado abaixo
  LASTGOOD_CAMPAIGNS_KEY, // #4206: chave do último payload de campanhas bom conhecido — fonte do render default (KV-only)
  setCampaignQuotaStateObserver, // #6029: alimenta data/brevo-rate-state.json no processo local do Studio
  loadMonthlyTotalsArchive, // #8115: histórico backfillado pra "Totais por mês" — lê o KV real de produção (buildEnv() abaixo), nunca a Brevo
} from "../lib/shared/brevo-dashboard-api.ts"; // #13994: núcleo do brevo-api do Worker, movido para shared/
// #6029: estado de cota da família /v3/emailCampaigns* — leitura (guard do
// fresh) e escrita (observer registrado abaixo). node-only, nunca importado
// pelo Worker (a ponte é o observer em brevo-api.ts).
import {
  assertCampaignQuotaHeadroom,
  BrevoCampaignQuotaLowError,
  recordCampaignQuotaRemaining,
  refreshCampaignQuotaStateFromKv, // #12841
} from "../lib/brevo-rate-state.ts";
import { renderDashboardHtml } from "../lib/shared/brevo-dashboard-sections-core.ts"; // #13994: render do painel em shared/, o Worker reexporta
import { escHtml, collectMonthlyLinkCycles, calcCumulativeSentInBillingWindow } from "../lib/shared/brevo-dashboard-cycles.ts"; // #6394: calcCumulativeSentInBillingWindow; #13994: helpers puros em shared/
import { billingCycleWindow } from "../lib/shared/brevo-billing-cycle.ts"; // #6394: pareia credits+cumulativeSent no caminho AO VIVO
import { fmtTimeBRT } from "../lib/shared/brt.ts"; // #4206: label do banner de fetchedAt
import type { Env, ContactsSummary, LinkSectionMap } from "../lib/shared/brevo-dashboard-types.ts";
import { createRemoteKvNamespace } from "../lib/cloudflare-kv-upload.ts";

/**
 * #13994: o fallback de rate-limit mora em shared/ e recebe o render por
 * parâmetro (o núcleo não importa o Worker); aqui o render é o mesmo
 * `renderDashboardHtml` que o Worker injeta em `buildRateLimitFallback`.
 */
function buildRateLimitFallback(
  env: Env,
  retryAfterSecs: number | null,
  planCreditsOverride?: number | null,
): Promise<Response> {
  return buildRateLimitFallbackWith(renderDashboardHtml, env, retryAfterSecs, planCreditsOverride);
}
import { loadLinkSectionMapForCycle, loadLinkTitleMapForCycle } from "../lib/mensal/monthly-link-sections.ts"; // #4184 / #4198
import { createLocalFileCampaignCache } from "../lib/clarice-studio-campaign-cache.ts"; // #6720 Fatia A

// ─── Shim de KVNamespace em memória (processo local, sem Cloudflare) ────────
//
// `brevo-api.ts` só usa 2 métodos de KVNamespace em todos os call sites
// relevantes aqui: `get(key, "json"|"text")` e `put(key, value, {expirationTtl})`
// (confirmado por grep no arquivo-fonte) — implementar só esses 2 é suficiente
// e evita depender de `@cloudflare/workers-types` além da assinatura. Vive
// pela duração do processo do studio-server: TTLs (7d pra nomes de lista, sem
// TTL pra stats imutáveis >7d) funcionam como cache "morno" entre requests —
// não persiste entre reinícios do servidor, o que é aceitável (mesmo
// trade-off que o cold-start do Worker já aceita antes do 1º tick do cron).
interface MemoryKvEntry {
  value: string;
  expiresAt: number | null;
}

class MemoryKv {
  private store = new Map<string, MemoryKvEntry>();

  async get(key: string, type?: "json" | "text"): Promise<unknown> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt < Date.now()) {
      this.store.delete(key);
      return null;
    }
    if (type === "json") {
      try {
        return JSON.parse(entry.value);
      } catch {
        return null;
      }
    }
    return entry.value;
  }

  async put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> {
    const expiresAt = opts?.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : null;
    this.store.set(key, { value, expiresAt });
  }

  /** #4186: fecha o gap dormente de `MinimalKvNamespace.delete` — em memória,
   * não há como falhar, então não precisa de try/catch. */
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

const memoryKv = new MemoryKv();

// #6720 Fatia A: cache LOCAL (arquivo por chave, imune a WAL/Google Drive-sync —
// ver docstring de clarice-studio-campaign-cache.ts) usado SÓ no caminho
// AO VIVO (`?fresh=1`) para as 3 chamadas que hoje desligam o cache-aside via
// `skipKvCache=true` (fetchRecentCampaigns/fetchScheduledCampaigns/
// fetchPlanCredits) — nunca para o KV COMPARTILHADO de produção
// (`CLARICE_STATS_CACHE_KV_NAMESPACE_ID` acima, usado por readKvTabs/cohorts/
// couponUsage/eiaEngagement, que continua intocado). 1 instância por processo
// (mesmo padrão de `memoryKv`) — o Map interno de itens com TTL só faz
// sentido persistir pela vida do processo, e a persistência em disco (itens
// imutáveis) já é idempotente entre chamadas.
const localCampaignCache = createLocalFileCampaignCache();

// #4165/#4173: id do namespace `STATS_CACHE` do Worker `clarice-dashboard`
// (`workers/brevo-dashboard/wrangler.toml` `[[kv_namespaces]] id = ...`) —
// hardcoded como default (mesmo padrão de `POLL_KV_NAMESPACE_ID` em
// scripts/lib/poll-kv.ts), com override por env pra flexibilidade/teste.
// NÃO confundir com `DASHBOARD_KV_NAMESPACE_ID` (usado por
// build-diaria-dashboard-data.ts/studio-snapshot-push.ts) — é o namespace do
// Worker `diaria-dashboard`, um KV DIFERENTE.
const CLARICE_STATS_CACHE_KV_NAMESPACE_ID =
  process.env.CLARICE_DASHBOARD_KV_NAMESPACE_ID ?? "2f87d65d735c499ab8f465774d0167e2";

function buildEnv(): Env {
  // #4165/#4173: adaptador de KV real — lê/escreve o namespace `STATS_CACHE`
  // de verdade via API HTTP Cloudflare (CLOUDFLARE_ACCOUNT_ID +
  // CLOUDFLARE_WORKERS_TOKEN, mesmas credenciais já usadas por outros scripts
  // de push pro KV, ex: clarice-engagement-cohorts-v2.ts --push). `createRemoteKvNamespace`
  // retorna `null` quando as credenciais faltam — fail-soft: degrada pro
  // `MemoryKv` de sempre (todas as abas KV-dependentes voltam a ficar `null`,
  // mas o painel carrega normalmente, sem tentar rede nenhuma). Com falha de
  // REDE (não de credencial), o `RemoteKvNamespace` já é fail-soft por dentro
  // (nunca lança — ver docstring em cloudflare-kv-upload.ts), então não há
  // caminho em que este `buildEnv()` trava ou derruba o render.
  const statsCache =
    createRemoteKvNamespace(CLARICE_STATS_CACHE_KV_NAMESPACE_ID) ?? memoryKv;

  return {
    BREVO_API_KEY: process.env.BREVO_CLARICE_API_KEY ?? "",
    // KVNamespace real tem mais métodos (list/delete/getWithMetadata) que
    // nenhum call site usado aqui invoca (confirmado por grep) — cast direto
    // em vez de implementar a interface inteira, mesmo padrão já usado nos
    // testes do worker (ex: test/dashboard-coupons-tab.test.ts, `as any`).
    STATS_CACHE: statsCache as unknown as Env["STATS_CACHE"],
    STRIPE_API_KEY: undefined,
    // #4165/#4173: antes ficava `undefined` — "evita depender de credenciais
    // Stripe locais" (comentário do #3553). Mas `getCouponUsage` checa esta
    // flag ANTES de sequer olhar o KV (`if (env.COUPONS_TAB_ENABLED !== "true")
    // return null`) — com a flag off, o adaptador de KV real acima nunca
    // teria chance de servir o cache, mesmo populado. A causa real do gap
    // sempre foi a ausência de KV, não a de Stripe (achado do #4173) — com
    // "true", `getCouponUsage(env, "cached")` serve o KV quando presente e só
    // cairia pro fetch Stripe ao vivo em KV MISS + STRIPE_API_KEY presente
    // (nunca o caso aqui, já que ela continua undefined).
    COUPONS_TAB_ENABLED: "true",
    AUTH_TOKEN: undefined,
  };
}

/** Exportado só para teste (#4165/#4173) — mesmo padrão de
 * `_resetClariceDashboardCache` abaixo. Permite inspecionar se `buildEnv()`
 * escolheu `RemoteKvNamespace` (creds presentes) ou `MemoryKv` (fallback
 * fail-soft) sem precisar montar o resto do pipeline (Brevo API, SQLite). */
export function _buildEnvForTest(): Env {
  return buildEnv();
}

/** Lê o store SQLite local direto — mesma lógica de `clarice-db-summary.ts`
 * `main()`, sem o passo de push pro KV. Fail-soft: `data/` ausente (sessão
 * cloud, sem o junction do Google Drive — label `local`, #2643) ou store corrompido
 * degradam para `null` (aba "Contatos" mostra "sem dados"), nunca lançam.
 * O path explícito permite testes isolados com fixtures temporárias. */
export function buildContactsSummaryLocal(dbPath: string = DEFAULT_DB_PATH): ContactsSummary | null {
  try {
    // Studio must not initialize/migrate the store or switch its journal mode (#14559);
    // the read-only opener keeps busy_timeout and the Node version check (#14649).
    const db = openClariceDbReadOnly(dbPath);
    try {
      const summary = computeStoreSummary(db);
      return { generated_at: new Date().toISOString(), ...summary };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/**
 * #4184: monta o mapa de seção (Destaques/Use Melhor/Radar) por ciclo mensal
 * LOCALMENTE, direto do `prioritized.md` em disco (`data/monthly/{ciclo}/`)
 * — SEM KV, ao contrário do Worker (que lê `secao:{ciclo}` via
 * `readLinkSectionsByCycle`, brevo-api.ts). Decisão do editor (#4184): o
 * painel Studio nunca deve depender do script de push nem tocar o KV pra
 * este recurso (mesmo espírito do #4186 — não agravar o padrão de escrita
 * "demais" no KV de produção que abrir o painel já causa). Fail-soft por
 * ciclo: `loadLinkSectionMapForCycle` retorna `null` quando o
 * `prioritized.md` daquele ciclo não existe (ou `data/` está inacessível —
 * sessão cloud sem o junction do Google Drive, #2643) — o ciclo simplesmente não
 * entra no resultado, sem quebrar o render.
 */
function buildLinkSectionsByCycleLocal(
  campaignsAndScheduled: Array<{ name: string }>,
): Record<string, LinkSectionMap> {
  const cycles = collectMonthlyLinkCycles(campaignsAndScheduled);
  const result: Record<string, LinkSectionMap> = {};
  for (const cycle of cycles) {
    const map = loadLinkSectionMapForCycle(cycle);
    if (map) result[cycle] = map;
  }
  return result;
}

/**
 * #4198: sibling de `buildLinkSectionsByCycleLocal` acima — monta o mapa de
 * TÍTULO editorial por ciclo mensal LOCALMENTE, direto do `prioritized.md`
 * em disco, mesmo racional (sem KV, painel Studio nunca depende do script de
 * push nem toca o KV pra este recurso). Fail-soft por ciclo:
 * `loadLinkTitleMapForCycle` retorna `null` quando o ciclo não tem
 * `prioritized.md` (ou `data/` está inacessível) — o ciclo simplesmente não
 * entra no resultado, sem quebrar o render.
 */
function buildLinkTitlesByCycleLocal(
  campaignsAndScheduled: Array<{ name: string }>,
): Record<string, Record<string, string>> {
  const cycles = collectMonthlyLinkCycles(campaignsAndScheduled);
  const result: Record<string, Record<string, string>> = {};
  for (const cycle of cycles) {
    const map = loadLinkTitleMapForCycle(cycle);
    if (map) result[cycle] = map;
  }
  return result;
}

function notConfiguredHtml(): string {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head><meta charset="utf-8"><title>Painel Clarice — não configurado</title></head>
<body style="font-family:sans-serif;max-width:640px;margin:60px auto;padding:0 20px">
<h1>Painel Clarice (local)</h1>
<p>Requer <code>BREVO_CLARICE_API_KEY</code> no ambiente ou em <code>.env</code> — sem ela, este painel não faz nenhuma chamada à Brevo API.</p>
<p>Ver <code>CLAUDE.md</code> §Setup, passo 1.</p>
</body></html>`;
}

function errorHtml(message: string): string {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head><meta charset="utf-8"><title>Painel Clarice — erro</title></head>
<body style="font-family:sans-serif;max-width:640px;margin:60px auto;padding:0 20px">
<h1>Painel Clarice (local) — erro</h1>
<p>${escHtml(message)}</p>
</body></html>`;
}

/**
 * #4206: banner do render DEFAULT (KV-only) — distinto de `injectStaleBanner`
 * (#2733/#2280, presume Brevo em rate-limit) e de `injectFatalErrorBanner`
 * (#4187, presume erro inesperado): aqui NÃO há erro nenhum, é o
 * comportamento normal e intencional do painel (Studio nunca chama a Brevo
 * ao abrir). `fetchedAt` é o `generatedAt` de `dash:lastgood:campaigns` — o
 * instante do último fetch ao vivo bem-sucedido que populou o KV (produzido
 * pelo Worker `clarice-dashboard`, ou por uma sessão Studio anterior que
 * clicou "Atualizar agora" — ver nota em `renderClariceDashboardKvOnlyUncached`
 * abaixo sobre por que este render NUNCA escreve essa chave). `null` quando o
 * KV nunca foi populado (painel local recém-configurado, ou sessão sem
 * `CLOUDFLARE_ACCOUNT_ID`/`CLOUDFLARE_WORKERS_TOKEN` — `buildEnv()` degrada
 * pro `MemoryKv`, que nunca tem esta chave) — mensagem honesta em vez de
 * inventar um horário.
 */
export function injectKvOnlyBanner(html: string, fetchedAt: string | null): string {
  const fetchedLabel = fetchedAt != null ? `${fmtTimeBRT(fetchedAt)} BRT` : "nunca (ainda sem coleta)";
  const banner =
    `<div style="background:#DCEEFB;color:#0b4a6f;padding:10px 16px;text-align:center;` +
    `font-family:system-ui,sans-serif;font-size:14px;border-bottom:1px solid #A9D6F5;">` +
    `📋 Mostrando a última coleta salva no KV — ${escHtml(fetchedLabel)}. Zero chamadas à Brevo nesta abertura. ` +
    `<a href="?fresh=1" style="font-weight:600;">Atualizar agora</a> busca dados recentes da Brevo ao vivo (usa quota da Brevo) — campanhas antigas (&gt;7 dias) vêm de um cache local, não mudam mais. Cupons usam cache e não são renovados por este botão.</div>`;
  if (/<body[^>]*>/i.test(html)) {
    return html.replace(/<body[^>]*>/i, (m) => m + banner);
  }
  return banner + html;
}

/**
 * #4206: render DEFAULT do painel Studio — 100% a partir do KV, ZERO
 * chamadas Brevo. Reusa a MESMA composição de dado que `buildRateLimitFallback`
 * (brevo-api.ts): `dash:lastgood:campaigns` (campanhas enviadas/agendadas) +
 * `readKvTabs(env, "kv-only")` (cohorts/couponUsage/eiaEngagement/
 * postmasterSpam — nunca cai pro fetch Stripe ao vivo em modo kv-only) +
 * `fetchPlanCredits(env, "kv-only")` (nunca faz `GET /v3/account`). Não
 * reusa `buildRateLimitFallback` diretamente porque a semântica é diferente
 * (aqui não é um fallback de ERRO — é o caminho feliz e default do painel) e
 * a wording do banner precisa refletir isso (`injectKvOnlyBanner`, não
 * `injectStaleBanner`).
 *
 * Nunca escreve em `dash:lastgood:campaigns`/`brevo:plan-credits`/etc — só
 * lê. Mantém o invariante do #4186/#4206 (Studio = consumidor read-only;
 * Worker = único escritor) mesmo neste caminho.
 *
 * `contactsSummary` continua vindo do store SQLite LOCAL (não do KV) — é
 * MELHOR fidelidade (não depende do push das 08:30) e não tem custo Brevo
 * nenhum (#3553), então não há razão pra downgradar isso pro KV só porque
 * este é o caminho "sem Brevo".
 */
async function renderClariceDashboardKvOnlyUncached(): Promise<string> {
  const env = buildEnv();

  if (!env.BREVO_API_KEY) {
    return notConfiguredHtml();
  }

  try {
    const staleCampaignsRaw = (await env.STATS_CACHE
      .get(LASTGOOD_CAMPAIGNS_KEY, "json")
      .catch(() => null)) as { campaigns?: unknown[]; scheduled?: unknown[]; campaignsLimit?: unknown; generatedAt?: unknown } | null;
    const staleCampaignsLimit =
      typeof staleCampaignsRaw?.campaignsLimit === "number" ? staleCampaignsRaw.campaignsLimit : null;
    const fetchedAt = typeof staleCampaignsRaw?.generatedAt === "string" ? staleCampaignsRaw.generatedAt : null;

    const { cohorts, mvStatus, couponUsage, eiaEngagement, postmasterSpam, hourTestState, couponClariceClass } = await readKvTabs(env, "kv-only"); // #5189 / #9617
    const contactsSummary = buildContactsSummaryLocal();
    // #6394: `resolvePlanTotal` serve o `planTotal` já snapshot-consistente do
    // KV direto — antes, `fetchPlanCredits(env, "kv-only")` devolvia o
    // restante cru (podendo ter até 24h de idade) e o render abaixo o
    // recombinava com o `cumulativeSent` das campanhas frescas do KV
    // (`LASTGOOD_CAMPAIGNS_KEY`), inflando o denominador (162.010 vs 150.000
    // real — ver corpo da issue #6394).
    const planCredits = await resolvePlanTotal(env, "kv-only").catch(() => null);

    const rawCampaigns = staleCampaignsRaw?.campaigns;
    const rawScheduled = staleCampaignsRaw?.scheduled;
    const campaigns = (Array.isArray(rawCampaigns) ? rawCampaigns : []) as Parameters<typeof renderDashboardHtml>[0];
    const scheduled = (Array.isArray(rawScheduled) ? rawScheduled : []) as Parameters<typeof renderDashboardHtml>[1];
    // #4184/#4206: `scheduled` é `Parameters<typeof renderDashboardHtml>[1]`, que
    // o TS resolve com `| undefined` por causa do default value na assinatura
    // (nunca o valor real em runtime — sempre um array via Array.isArray acima —
    // mas o TS não sabe disso na origem do cast, mesmo padrão de
    // buildLinkSectionsByCycleForFallback em brevo-api.ts). `?? []` só satisfaz o
    // compilador.
    const linkSectionsByCycle = buildLinkSectionsByCycleLocal([...campaigns, ...(scheduled ?? [])]);
    const linkTitlesByCycle = buildLinkTitlesByCycleLocal([...campaigns, ...(scheduled ?? [])]); // #4198
    // #8115: histórico backfillado pra "Totais por mês" — `env` aqui é o KV
    // REAL de produção (buildEnv(), ver docstring do módulo), o mesmo que
    // `readKvTabs` acima já lê; nunca chama a Brevo.
    const monthlyArchive = await loadMonthlyTotalsArchive(env).catch(() => null);

    // #4206: ao contrário de `buildRateLimitFallback` (que passa `null` de
    // propósito — ver comentário lá), aqui passamos o `fetchedAt` REAL: o
    // objetivo explícito da issue é "defasagem visível, não suposta" — um
    // `null` faria `renderDashboardHtml` cair no `now` local (mascarando a
    // idade real do dado nesta linha específica, mesmo com o banner acima
    // mostrando o horário certo). Redundância deliberada entre banner e
    // sub-header, não contradição.
    const html = renderDashboardHtml(
      campaigns,
      scheduled,
      cohorts,
      mvStatus,
      contactsSummary,
      couponUsage,
      eiaEngagement,
      planCredits,
      fetchedAt,
      staleCampaignsLimit,
      postmasterSpam,
      { studioMode: true, linkSectionsByCycle, linkTitlesByCycle, hourTestState, monthlyArchive, couponClariceClass }, // #5189 / #8115 / #9617
    );
    return injectKvOnlyBanner(html, fetchedAt);
  } catch (e) {
    // Fail-soft: qualquer falha de leitura do KV/SQLite vira página de erro
    // amigável, nunca lança pro caller (mesmo padrão do caminho ao vivo
    // abaixo). Não há fetch Brevo neste caminho, então BrevoRateLimitError
    // nunca é a causa aqui.
    return errorHtml(e instanceof Error ? e.message : String(e));
  }
}

// ---------------------------------------------------------------------------
// #6029: reserva de cota + ponte do observador de rate-limit
// ---------------------------------------------------------------------------

/** Reserva de cota exigida pro caminho fresh (mesmo valor da #5697). */
const CAMPAIGNS_FETCH_RESERVE = 30;

/** Pura: segundos até o próximo topo de hora — estimativa conservadora de
 * retry-after quando recusamos por cota baixa sem header `reset` (a janela
 * RPH da Brevo é horária, #5215). Exportada pra teste. */
export function secsUntilTopOfHour(nowMs: number = Date.now()): number {
  const secOfDay = Math.floor(nowMs / 1000) % 3600;
  return 3600 - secOfDay;
}

// Ponte brevoFetch → data/brevo-rate-state.json (item 2 do #6029): no processo
// local do Studio, TODA resposta da família /emailCampaigns* passa a gravar o
// `x-sib-ratelimit-remaining` observado — senão o guard do fresh só enxerga o
// que o brevo-client.ts (scripts de automação) viu. No Worker ninguém registra
// observer, então este módulo nunca é carregado lá. `remaining === null`
// (header ausente) não grava — não há estado novo a registrar.
setCampaignQuotaStateObserver((remaining, limit) => {
  if (remaining == null) return;
  recordCampaignQuotaRemaining(remaining, limit ?? undefined);
});

async function renderClariceDashboardLiveUncached(): Promise<string> {
  const env = buildEnv();

  if (!env.BREVO_API_KEY) {
    return notConfiguredHtml();
  }

  // #6029 (item 1): curto-circuito ANTES de qualquer fetch ao vivo. O caminho
  // fresh gasta ~100+ GETs da família /v3/emailCampaigns* (100 RPH por CONTA,
  // #5215) — um único clique com a cota baixa esgotava a hora inteira dos
  // scripts de automação e pendurava até o 502 do incidente 260824. Sem
  // headroom ≥ reserva (#5697: 30), cai DIRETO no fallback last-good+banner
  // (~1s, zero GET de campanha) em vez de descobrir o 429 no meio do sweep.
  await refreshCampaignQuotaStateFromKv(); // #12841: última observação de qualquer máquina
  try {
    assertCampaignQuotaHeadroom(CAMPAIGNS_FETCH_RESERVE);
  } catch (e) {
    if (e instanceof BrevoCampaignQuotaLowError) {
      console.warn(
        `[dashboard-clarice] #6029: fresh recusado por cota Brevo baixa ` +
          `(remaining=${e.remaining} < ${e.minRemaining}) — servindo fallback sem gastar quota.`,
      );
      const retryAfterSecs = secsUntilTopOfHour();
      const response = await buildRateLimitFallback(env, retryAfterSecs, null);
      return response.text();
    }
    throw e;
  }

  // #4187: declarado FORA do try (não `const` lá dentro) para que o catch de
  // BrevoRateLimitError abaixo consiga repassar o último valor conhecido pro
  // fallback (mesmo padrão de `planCredits` em buildDashboardResponse,
  // index.ts) -- sem isso, o fallback cairia sempre no "kv-only" mesmo
  // quando um fetch fresco já tinha sucedido nesta própria chamada.
  let planCredits: number | null = null;
  try {
    // Mesma ordem sequencial (não paralela) do fetch ao vivo do Worker
    // (index.ts): créditos (barato) → agendadas (barato) → enviadas (caro,
    // ~100+ GETs) — preserva o mesmo perfil de concorrência contra a janela
    // de rate-limit da Brevo que a produção já assume como seguro.
    //
    // #4186 (KV de produção) + #6720 Fatia A (cache local): as 3 chamadas
    // abaixo recebem um `env` sombreado com `STATS_CACHE` = cache LOCAL em
    // arquivo (`localCampaignCache`, ver docstring de
    // clarice-studio-campaign-cache.ts) e `skipKvCache: false` — o painel
    // Studio segue NUNCA lendo/escrevendo `list:{id}`/`stats:{id}`/
    // `brevo:plan-credits` no KV COMPARTILHADO de produção (mesmo namespace
    // desde #4165/#4173 — isso não mudou, é o que #4186 pediu), mas agora o
    // cache-aside de brevo-api.ts RODA de verdade contra um KV local em vez
    // de ser desligado inteiro: campanha imutável (>7d, `isImmutableCampaign`)
    // grava em `data/clarice-studio-cache/campaigns/` e nunca mais precisa de
    // um GET na Brevo; só campanhas recentes (<7d) continuam ao vivo em todo
    // reload. `readKvTabs` abaixo continua usando o KV real (`env`, sem
    // sombra) normalmente -- isso não muda.
    // #6394: `fetchPlanCredits` (restante cru), não `resolvePlanTotal` — este
    // caminho é sempre AO VIVO em relação à Brevo (o cache local acima só
    // evita re-fetch de campanha imutável; créditos do plano continuam
    // buscados na hora), então `resolvePlanTotal` não teria como parear um
    // snapshot. Combinado abaixo com o `cumulativeSent` das campanhas
    // buscadas NESTA MESMA chamada (também ao vivo) — os dois operandos são
    // do mesmo instante, então recombinar aqui não reintroduz o bug do #6394.
    const campaignCacheEnv: Env = { ...env, STATS_CACHE: localCampaignCache as unknown as Env["STATS_CACHE"] };
    const liveCredits = await fetchPlanCredits(campaignCacheEnv, "cached", false).catch(() => null);
    const scheduled = await fetchScheduledCampaigns(campaignCacheEnv, 50, false, undefined, false).catch((e) => {
      console.error("[dashboard-clarice] fetchScheduledCampaigns falhou — seção de agendadas oculta:", e instanceof Error ? e.message : e);
      return [];
    });
    const campaigns = await fetchRecentCampaigns(campaignCacheEnv, CAMPAIGNS_FETCH_LIMIT, false, undefined, false);
    planCredits =
      liveCredits === null
        ? null
        : liveCredits + calcCumulativeSentInBillingWindow(campaigns, billingCycleWindow());

    // #4165/#4173: cohorts/couponUsage/eiaEngagement agora vêm do namespace KV
    // REAL (ver `buildEnv()`/docstring do módulo) — só ficam `null` quando as
    // credenciais Cloudflare faltam, a rede falha, ou a chave genuinamente
    // nunca foi populada; nesses 3 casos, `{ studioMode: true }` abaixo troca
    // o texto/ação de cada seção pro aviso "indisponível no painel local".
    // `mvStatus` segue sempre `null` aqui — não é o gap desta issue (#2736
    // removeu a seção correspondente da composição, ver docstring do módulo).
    // contactsSummary é sobrescrito pela leitura local do store SQLite
    // (melhor fidelidade que o KV, #3553).
    const { cohorts, mvStatus, couponUsage, eiaEngagement, postmasterSpam, hourTestState, couponClariceClass } = await readKvTabs(env, "cached"); // #5189 / #9617
    const contactsSummary = buildContactsSummaryLocal();
    // #4184: mapa de seção montado localmente (sem KV) a partir do
    // prioritized.md em disco — ver docstring de buildLinkSectionsByCycleLocal.
    const linkSectionsByCycle = buildLinkSectionsByCycleLocal([...campaigns, ...scheduled]);
    // #4198: idem pro mapa de título editorial.
    const linkTitlesByCycle = buildLinkTitlesByCycleLocal([...campaigns, ...scheduled]);
    // #8115: histórico backfillado pra "Totais por mês" — `env` aqui (NÃO
    // `campaignCacheEnv`, que é o cache local de campanhas recentes) é o KV
    // REAL de produção, onde `clarice-backfill-campaigns.ts` escreve.
    const monthlyArchive = await loadMonthlyTotalsArchive(env).catch(() => null);

    const dataGeneratedAt = new Date().toISOString();
    return renderDashboardHtml(
      campaigns,
      scheduled,
      cohorts,
      mvStatus,
      contactsSummary,
      couponUsage,
      eiaEngagement,
      planCredits,
      dataGeneratedAt,
      CAMPAIGNS_FETCH_LIMIT,
      postmasterSpam,
      { studioMode: true, linkSectionsByCycle, linkTitlesByCycle, hourTestState, monthlyArchive, couponClariceClass }, // #5189 / #8115 / #9617
    );
  } catch (e) {
    if (e instanceof BrevoRateLimitError) {
      // #4187: antes retornava uma tela de erro em branco (`rateLimitedHtml`,
      // ver docstring removida) sem nenhum dado -- exatamente o sintoma
      // observado pelo editor. Reusa o MESMO fallback do Worker
      // (`buildRateLimitFallback`, banner + campanhas stale do KV
      // `dash:lastgood:campaigns` + abas de KV frescas via readKvTabs) em vez
      // de duplicar a lógica aqui. `env.STATS_CACHE` aqui é o namespace KV
      // REAL (RemoteKvNamespace, #4165/#4173) quando as credenciais
      // Cloudflare estão presentes -- então o mesmo `dash:lastgood:campaigns`
      // que o Worker de produção grava fica disponível pro Studio também.
      const response = await buildRateLimitFallback(env, e.retryAfterSecs, planCredits);
      return response.text();
    }
    return errorHtml(e instanceof Error ? e.message : String(e));
  }
}

let cachedHtml: { html: string; expiresAt: number } | null = null;
const PAGE_CACHE_TTL_MS = 5 * 60 * 1000; // 5min — mesmo TTL do edge cache do Worker (#2144)

/**
 * Monta o painel Clarice local completo. Cacheado em memória por 5min
 * (mesmo espírito do `Cache-Control: private, max-age=300` do Worker) —
 * chamadas repetidas (reload da página) dentro da janela reusam o mesmo HTML.
 *
 * #4206: `opts.fresh` agora decide QUAL caminho renderiza, não só se bypassa
 * o cache de página — `false`/omitido (default, todo load normal do painel)
 * → `renderClariceDashboardKvOnlyUncached()` (ZERO chamadas Brevo, só KV);
 * `true` (clique em "Atualizar agora" no banner, `?fresh=1`) →
 * `renderClariceDashboardLiveUncached()` (fetch ao vivo de sempre, com
 * `skipKvCache: true` nas 3 chamadas — #4186, inalterado). O bypass do cache
 * de página em `fresh` continua necessário pelo mesmo motivo de antes: sem
 * ele, um clique em "Atualizar agora" dentro da janela de 5min serviria o
 * HTML KV-only cacheado, nunca disparando o fetch ao vivo pedido.
 *
 * #4226: `cachedHtml` só é populado pelo caminho KV-only (não
 * `fresh`). O resultado de `?fresh=1` NUNCA é escrito no cache — é uma ação
 * explícita e pontual do editor, não precisa de cache, e antes desse fix
 * sobrescrevia o slot único (sem chave por modo) fazendo QUALQUER load normal
 * subsequente dentro do TTL servir o HTML ao vivo sem o banner "KV-only",
 * quebrando silenciosamente o invariante central do #4206 ("Studio =
 * consumidor read-only, zero chamadas Brevo ao abrir").
 */
export async function buildClariceDashboardHtml(opts: { fresh?: boolean } = {}): Promise<string> {
  if (!opts.fresh && cachedHtml && cachedHtml.expiresAt > Date.now()) {
    return cachedHtml.html;
  }
  if (opts.fresh) {
    return renderClariceDashboardLiveUncached();
  }
  const html = await renderClariceDashboardKvOnlyUncached();
  cachedHtml = { html, expiresAt: Date.now() + PAGE_CACHE_TTL_MS };
  return html;
}

/** Exportado só para teste — permite resetar o cache de página entre casos. */
export function _resetClariceDashboardCache(): void {
  cachedHtml = null;
}
