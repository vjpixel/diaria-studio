/**
 * #13994: transporte Brevo (`brevoFetch`/`brevoFetchWithApiKey`, erros de
 * rate-limit/upstream, observador de cota da família `/v3/emailCampaigns*`,
 * retry com backoff) e o backfill/arquivo de campanhas além da janela ao vivo
 * (#8115). Moravam em `workers/brevo-dashboard/src/brevo-api.ts`; vieram para
 * `shared/` porque o pipeline (`clarice-backfill-campaigns.ts`,
 * `verify-clarice-monthly-coverage.ts`) também os usa, e `scripts/**` não
 * importa `workers/{nome}/src/**` (regra 7 de `test/lib-boundary.test.ts`).
 * O Worker segue importando de `brevo-api.ts`, que reexporta tudo daqui.
 *
 * Roda dentro do Worker Cloudflare: nada de `node:*` aqui (o estado de cota
 * em disco do Studio entra pelo observador, #6029). Rate limit da Brevo
 * (100 RPH na família de campanhas, #5215): ver o topo de `brevo-api.ts` e
 * `docs/brevo-rate-limits.md`.
 */

import type { Env, BrevoCampaign, BrevoGlobalStats, MonthlyTotalsArchive } from "./brevo-dashboard-types.ts";

export async function mapLimit<T, R>(
  arr: T[],
  n: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(arr.length);
  let idx = 0;
  let aborted = false;

  async function worker(): Promise<void> {
    while (idx < arr.length && !aborted) {
      const i = idx++;
      try {
        results[i] = await fn(arr[i]);
      } catch (err) {
        aborted = true; // Para todos os workers ao primeiro erro fatal
        throw err;
      }
    }
  }

  const workers = Array.from({ length: Math.min(n, arr.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * isImmutableCampaign: campanha com `sentDate` há mais de 7 dias tem
 * stats imutáveis — não muda mais no Brevo. Usada para decidir se devemos
 * tentar ler/escrever no KV.
 *
 * @param sentDate - ISO string da data de envio (null = campanha recente)
 * @param nowMs    - timestamp de referência (mockável em testes)
 */
export function isImmutableCampaign(sentDate: string | null, nowMs = Date.now()): boolean {
  if (!sentDate) return false;
  const sent = Date.parse(sentDate);
  if (isNaN(sent)) return false;
  const sevenDaysMs = 7 * 24 * 3600 * 1000;
  return nowMs - sent > sevenDaysMs;
}

/**
 * #3080: janela de campanhas ENVIADAS buscada nas agregações do dashboard
 * ("Totais por mês", "Volume no ciclo", "Open rate por dia da semana", saúde
 * da Rampa). Pré-#3079 este fetch era SÍNCRONO na rota `/` — 50 mantinha a
 * latência do request baixa. #3079 moveu o fetch pesado pro Cron Trigger
 * (fora do request-time — #3256 subiu a cadência de 10min pra 3h): o custo
 * de uma janela maior agora é absorvido pelo cron, não pelo usuário que
 * carrega a página.
 *
 * Subimos de 50 → 100 (INCIDENTE 260710: #3080 originalmente subiu pra 150,
 * mas a API da Brevo rejeita `limit` acima de 100 em `/v3/emailCampaigns`
 * — `{"code":"out_of_range","message":"Limit exceeds max value"}`. Esse bug
 * nunca tinha rodado em produção (o commit do #3080 foi mergeado ~21min
 * DEPOIS do último deploy real do worker, então só foi exposto quando o
 * deploy defasado de #3268 foi corrigido nesta mesma madrugada — derrubou a
 * dashboard inteira, sem fallback pro KV stale porque o erro 400 não é
 * `BrevoRateLimitError`). 100 é o teto real da Brevo — não dá pra subir mais
 * sem paginar múltiplas chamadas, o que reintroduziria o custo de latência
 * que #3079 mitigou.
 *
 * Com cadência de até 3 campanhas/dia (células A/B/C em teste), 100 ainda
 * cobre ~1 ciclo de cobrança completo (~30 dias) na maioria dos meses,
 * reduzindo bastante a chance de "Totais por mês"/"Volume no ciclo" ficarem
 * parciais silenciosamente (#3080). Campanhas imutáveis (>7d) ficam
 * cacheadas no KV SEM TTL (`isImmutableCampaign`) — o custo extra de GETs só
 * se paga 1x por campanha nova que entra na janela, não a cada tick.
 *
 * NÃO usado pelo clamp de `/api/campaigns` (`index.ts`) — essa rota ainda
 * busca SÍNCRONO em request-time (não passou pelo #3079), então seu limite
 * permanece conservador (50) para não reintroduzir a latência que o #2144
 * já havia mitigado. Ver defesa em profundidade complementar (aviso de
 * "janela parcial") em `renderMonthlyTotalsSection`/`renderVolumeSection`.
 */
export const CAMPAIGNS_FETCH_LIMIT = 100;

/** Erro especial para 429 — carrega o header Retry-After da Brevo. */
export class BrevoRateLimitError extends Error {
  /**
   * @param retryAfterSecs valor inteiro (segundos) honrado pelo cliente E
   *   ecoado no header HTTP `Retry-After` (RFC 7231: precisa ser inteiro).
   * @param floorMs #2337 fix 1: piso opcional (em ms) aplicado SÓ ao backoff de
   *   retry interno (computeRetryDelayMs), nunca ao header HTTP. Usado quando o
   *   `x-sib-ratelimit-reset` é um epoch já expirado (delta→0): o header reporta
   *   0s (janela esgotada), mas o backoff interno usa ≥250ms pra não disparar as
   *   3 re-tentativas em microsegundos. Distinto de `retry-after: 0` literal
   *   (RFC 7231 retry imediato), que não recebe piso.
   */
  constructor(
    public readonly retryAfterSecs: number | null,
    public readonly floorMs = 0,
  ) {
    super(`Brevo rate limit (retry-after: ${retryAfterSecs ?? "?"}s)`);
    this.name = "BrevoRateLimitError";
  }
}

/**
 * #4251: erro especial para respostas de erro HTTP da Brevo que NÃO são
 * rate-limit (429, que já tem `BrevoRateLimitError` com seu próprio fallback
 * stale desde #2280/#2733). Carrega o `status` HTTP pra o caller decidir se o
 * caso justifica o mesmo tratamento de "servir último dado bom" — hoje isso
 * cobre 403 (ex: incidente 260728, `token-manager.brevo.com` fora do ar e a
 * Brevo devolvendo 403 pra qualquer chamada autenticada) e 5xx (Brevo com
 * problema de infra do lado deles). Ver `isBrevoOutageStatus`.
 */
export class BrevoUpstreamError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "BrevoUpstreamError";
  }
}

/**
 * #4251: `true` quando o status HTTP indica uma indisponibilidade da Brevo
 * que justifica servir o último dado bom (stale) em vez de simplesmente
 * falhar — 403 (ex: falha de infra do lado deles impedindo até a validação
 * de auth, incidente 260728) ou qualquer 5xx. Deliberadamente NÃO cobre 4xx
 * "normais" (400 bad request, 404, etc.) — esses são bugs nossos (payload/URL
 * errados), não indisponibilidade externa, e mascarar com dado stale
 * esconderia a regressão em vez de expô-la.
 */
export function isBrevoOutageStatus(status: number): boolean {
  return status === 403 || status >= 500;
}

/**
 * #4533: `true` quando `e` é um erro de rede/timeout CRU do `fetch()` nativo
 * pra `api.brevo.com` -- TypeError com uma mensagem batendo um padrão
 * conhecido de falha de rede (`NETWORK_ERROR_MESSAGE_PATTERNS` abaixo -- ex:
 * "Network connection lost.", confirmada como mensagem real do runtime
 * Cloudflare Workers; "fetch failed"/"Failed to fetch" são variantes
 * equivalentes de outros runtimes de fetch) -- ou AbortError/TimeoutError
 * (timeout via `AbortSignal`/`AbortController`, mesmo `.name` já usado em
 * `workers/linkedin-cron/src/dispatch.ts`). Esta classe de erro NUNCA carrega
 * `.status` HTTP -- nenhuma Response chegou a existir -- então por
 * construção não é (nem pode ser) `BrevoUpstreamError`/`BrevoRateLimitError`
 * (que só são lançados DEPOIS de uma resposta HTTP chegar, ver `brevoFetch`
 * abaixo). Antes deste guard, uma falha de rede/timeout intermitente caía
 * direto no 502 genérico de `buildCampaignsResponse` (index.ts) mesmo com um
 * stale bom disponível no KV -- issue #4533: ~90% de 502 no guard
 * determinístico `clarice-check-semaphore.ts` numa janela em que `curl`
 * direto pra este mesmo endpoint respondia 200 o tempo todo -- consistente
 * com esta lacuna (não confirmado por log direto até este PR, ver
 * `console.error` em `buildCampaignsResponse`). Mesma categoria "não sabemos
 * se é nosso bug, serve o stale se tiver" que `isBrevoOutageStatus` já cobre
 * pra 403/5xx estruturado (#4251).
 *
 * **NÃO casa `TypeError` genérico** (achado CRITICAL do fleet review
 * pré-merge da PR #4540, confirmado em severidade menor por
 * `type-design-analyzer`/`code-reviewer`): `TypeError` é a classe de erro JS
 * mais comum e também cobre bugs de programação sem relação nenhuma com rede
 * -- `null`/`undefined` inesperado num acesso encadeado (ex: um elemento
 * `null` dentro do `.map()` de `fetchRecentCampaigns`), `Response.json()`
 * chamado 2x ("Body has already been used"), etc. Casar QUALQUER `TypeError`
 * mascararia esses bugs como "erro de rede", servindo o stale silenciosamente
 * (200, zero log) até o bug ser corrigido por outro motivo ou o KV expirar
 * (`LASTGOOD_TTL`, até 24h) -- o oposto do racional "não sabemos se é nosso
 * bug" acima, que só se aplica quando de fato não sabemos. Por isso só
 * `TypeError` com mensagem batendo um padrão conhecido de falha de rede
 * conta; qualquer outro `TypeError` cai no 502 genérico (que sempre loga o
 * erro cru, ver `buildCampaignsResponse`).
 *
 * **AbortError/TimeoutError são código morto hoje** -- `brevoFetch` (abaixo)
 * não usa `AbortSignal`/timeout nenhum, então esses branches nunca disparam
 * na prática; mantidos por precaução caso um timeout seja adicionado no
 * futuro (mesmo padrão já usado em `workers/linkedin-cron/src/dispatch.ts`).
 * Não confundir alcançabilidade teórica com proteção de fato existente.
 */
const NETWORK_ERROR_MESSAGE_PATTERNS = [
  /fetch failed/i, // Node/undici (miniflare dev e outros runtimes de fetch) -- mensagem original do #4533
  /network connection lost/i, // Cloudflare Workers runtime -- confirmada em incidentes reais (community.cloudflare.com)
  /failed to fetch/i, // fetch() de browser / algumas implementações de Workers -- variante equivalente
  /the operation was aborted/i, // timeout/abort que eventualmente chega como TypeError em vez de AbortError
];

export function isNetworkOrTimeoutError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.name === "AbortError" || e.name === "TimeoutError") return true;
  if (e.name !== "TypeError") return false;
  return NETWORK_ERROR_MESSAGE_PATTERNS.some((re) => re.test(e.message));
}

// #2337 fix 1: exportado para teste direto do parse de headers de rate-limit
// (epoch-elapsed → retryAfterSecs inteiro 0 + floorMs 250).
export async function brevoFetch<T>(path: string, env: Env): Promise<T> {
  return brevoFetchWithApiKey<T>(path, env.BREVO_API_KEY);
}

// ---------------------------------------------------------------------------
// #6029: observador OPCIONAL de cota (`x-sib-ratelimit-remaining`) da família
// /v3/emailCampaigns*. Este módulo roda TAMBÉM dentro do Worker Cloudflare
// (sem node:fs), então NÃO pode importar `brevo-rate-state.ts` direto — o
// consumidor local (Studio, processo node) registra um callback via
// `setCampaignQuotaStateObserver` e o brevoFetch o invoca fail-soft em toda
// resposta dessa família. No Worker ninguém registra → zero mudança de
// comportamento (o observer é `null` por default).
// ---------------------------------------------------------------------------

/** Pura: decide se o path é da família com quota horária apertada (100 RPH). */
export function isCampaignsFamilyPath(path: string): boolean {
  return path.startsWith("/v3/emailCampaigns");
}

type CampaignQuotaStateObserver = (remaining: number | null, limit: number | null) => void;

let campaignQuotaStateObserver: CampaignQuotaStateObserver | null = null;

/** Registra o observador de cota (chamado pelo Studio local, #6029). Retorna
 * unobserver pra teste. Idempotente na prática: registrar 2× sobrescreve. */
export function setCampaignQuotaStateObserver(
  fn: CampaignQuotaStateObserver | null,
): () => void {
  campaignQuotaStateObserver = fn;
  return () => {
    campaignQuotaStateObserver = null;
  };
}

/** Fail-soft: erro no observer (disco cheio etc.) NUNCA derruba a chamada real. */
function notifyCampaignQuotaState(path: string, headers: { get(name: string): string | null }): void {
  if (!campaignQuotaStateObserver) return;
  if (!isCampaignsFamilyPath(path)) return;
  try {
    campaignQuotaStateObserver(
      parseRateLimitRemaining(headers.get("x-sib-ratelimit-remaining")),
      parseRateLimitRemaining(headers.get("x-sib-ratelimit-limit")),
    );
  } catch {
    // fail-soft (#6029)
  }
}

/**
 * #4515: núcleo de `brevoFetch`, parametrizado por API key EXPLÍCITA em vez
 * de `Env` — permite chamar a API Brevo em nome de uma conta diferente da
 * Clarice (`env.BREVO_API_KEY`) sem duplicar o parsing de rate-limit/erro
 * abaixo. `brevoFetch` (acima) delega pra cá; a aba `brevo_diaria`
 * (`brevo-diaria.ts`, conta SEPARADA — `env.BREVO_DIARIA_API_KEY`) chama esta
 * função diretamente. Mesmo tratamento de 429/erro para as duas contas —
 * nenhuma duplicação de lógica.
 *
 * #5219 (registro, não reabrir): `BREVO_API_KEY` (Clarice) e
 * `BREVO_DIARIA_API_KEY` (canal `brevo_diaria` do editor) têm quota
 * INDEPENDENTE porque são credenciais de CONTAS Brevo distintas (tenants
 * diferentes) — o rate limit da Brevo é por conta, então isso não é o mesmo
 * caso de "criar uma 2ª key pra não competir com o resto": uma 2ª key da
 * MESMA conta somaria no MESMO balde de 100/36.000 RPH (ver o bloco no topo
 * do arquivo). Não confundir as duas situações.
 */
export async function brevoFetchWithApiKey<T>(path: string, apiKey: string): Promise<T> {
  const res = await fetch(`https://api.brevo.com${path}`, {
    headers: { "api-key": apiKey, accept: "application/json" },
  });
  if (res.status === 429) {
    // Semantica observada 2026-06-10 em chamada real: x-sib-ratelimit-reset
    // retornou "256" -- um DELTA em segundos, nao epoch Unix. Aplicamos clamp
    // defensivo: se o valor for < 1e9 (< 31 anos), tratamos como delta direto;
    // se for formato epoch (>= 1e9), convertemos via Math.ceil(v - Date.now()/1000).
    // Standard retry-after (RFC 7231) e lido como delta direto quando presente.
    let retryAfter: number | null = null;
    // #2337 fix 1: piso aplicado SÓ ao backoff interno (não ao header HTTP),
    // quando o epoch-reset já expirou (delta arredonda a 0). 0 = sem piso.
    let floorMs = 0;
    const retryAfterHeader = res.headers.get("retry-after");
    const resetHeader = res.headers.get("x-sib-ratelimit-reset");
    if (retryAfterHeader != null) {
      const v = Number(retryAfterHeader);
      if (!isNaN(v) && v >= 0) retryAfter = v; // F3 fix: v>=0 aceita retry-after:0 (RFC 7231: retry imediato)
    } else if (resetHeader != null) {
      const v = Number(resetHeader);
      if (!isNaN(v)) {
        // Delta direto (ex: 256s) ou epoch Unix (ex: ~1.7e9)?
        // #2337 fix 1: épocas já expiradas (Math.ceil → 0) recebem floor de 250ms
        // NO BACKOFF INTERNO (não no header). Um epoch-reset já passado indica que a
        // janela se esgotou neste segundo, não que Brevo pediu retry imediato. Sem o
        // floor, `computeRetryDelayMs(0) = 0ms` e as 3 re-tentativas disparam em
        // microsegundos, pressionando a janela seguinte. O header continua reportando
        // 0s (inteiro, RFC 7231-válido). Distinto de `retry-after: 0` literal (acima),
        // que é retry imediato e não recebe floor.
        if (v >= 1e9) {
          retryAfter = Math.max(0, Math.ceil(v - Date.now() / 1000));
          if (retryAfter === 0) floorMs = 250; // elapsed epoch → piso só no backoff
        } else {
          retryAfter = v >= 0 ? v : null;
        }
      }
    }
    // #6029: 429 TAMBÉM observa o header (é o sinal mais importante de todos
    // — a cota acabou de esgotar; grava remaining≈0 no estado).
    notifyCampaignQuotaState(path, res.headers);
    throw new BrevoRateLimitError(retryAfter, floorMs);
  }
  if (!res.ok) {
    // #4251: status carregado num campo estruturado (não só embutido na
    // mensagem) — o caller (buildDashboardResponse/buildCampaignsResponse em
    // index.ts) precisa do `status` pra decidir se serve o fallback stale
    // (403/5xx, ver isBrevoOutageStatus) sem parsear a string de mensagem.
    throw new BrevoUpstreamError(res.status, `Brevo API ${path} failed (${res.status}): ${await res.text()}`);
  }
  // #6029: caminho de SUCESSO alimenta o observador de cota (Studio grava
  // data/brevo-rate-state.json; Worker não registra observer → no-op).
  notifyCampaignQuotaState(path, res.headers);
  // #5215 item 4: `x-sib-ratelimit-remaining` já era lido no ramo 429 acima
  // (pro backoff) mas nunca no caminho de SUCESSO — sem isso, o primeiro
  // sinal de que o orçamento horário está acabando é o 429 em si. Log
  // proativo (não recusa a resposta) quando o restante fica baixo, pra dar
  // alguma visibilidade nos logs do Worker ANTES de bater o teto.
  logIfRateLimitRunningLow(res.headers.get("x-sib-ratelimit-remaining"), path);
  return res.json() as Promise<T>;
}

/** Pura: extrai um inteiro não-negativo do header, ou `null` se ausente/inválido. Exportada pra teste. */
export function parseRateLimitRemaining(header: string | null): number | null {
  if (header == null) return null;
  const v = Number(header);
  return Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * Pura: `true` quando o restante conhecido está no ou abaixo do threshold
 * (default 10 — ~10% do teto de 100 RPH da família "todos os outros
 * endpoints", #5215). `null` (header ausente) nunca soa o alarme —
 * ausência de dado não é sinal de escassez.
 */
export function shouldWarnLowRateLimitRemaining(remaining: number | null, threshold = 10): boolean {
  return remaining != null && remaining <= threshold;
}

function logIfRateLimitRunningLow(remainingHeader: string | null, path: string): void {
  const remaining = parseRateLimitRemaining(remainingHeader);
  if (shouldWarnLowRateLimitRemaining(remaining)) {
    console.warn(`[#5215] Brevo rate limit quase no teto: ${remaining} restantes (endpoint ${path})`);
  }
}


// ---------------------------------------------------------------------------
// #8115: paginação por `offset` + backfill THROTTLED/RETOMÁVEL de campanhas
// além da janela de `CAMPAIGNS_FETCH_LIMIT` (as 100 mais recentes). "Totais
// por mês" (sections-kv.ts) só agrega a janela ao vivo — meses mais antigos
// que ~3 semanas ficam incompletos ou somem da tabela (#3080 avisa, não
// recupera). Este bloco é a Fatia B do #6720 (ficou pendente quando o #6720
// fechou por acidente via squash de outra PR — ver #8115 comentário 1).
//
// Design: 2 estruturas persistidas no MESMO KV `STATS_CACHE` que
// `fetchRecentCampaigns` já usa —
//   1. `stats:{id}` (chave JÁ existente, #2314) — reusada tal-e-qual pra
//      campanhas históricas: o backfill grava `{ gs }` pra qualquer
//      campanha imutável (`isImmutableCampaign`) que ainda não tenha essa
//      chave, custando 1 GET por campanha, 1 única vez.
//   2. `CAMPAIGNS_ARCHIVE_INDEX_KV_KEY` (NOVA) — índice leve (id, nome,
//      sentDate, listas) de toda campanha que o backfill já visitou, fora
//      da janela ao vivo. Sem este índice, "Totais por mês" não teria como
//      saber QUAIS ids buscar no histórico — `stats:{id}` sozinho não lista
//      nada, só responde por id já conhecido.
//
// O CURSOR (`CAMPAIGNS_BACKFILL_CURSOR_KV_KEY`) é o que torna o processo
// retomável: cada chamada de `runCampaignsBackfillBatch` processa um lote
// pequeno a partir do offset salvo e escreve o offset seguinte de volta —
// nunca uma varredura completa numa invocação só (issue #8115, restrição
// explícita: "sem varredura única obrigatória").
//
// Gating de rate limit: este módulo roda TAMBÉM no Worker Cloudflare (sem
// node:fs, ver o bloco do observador de cota, #6029, logo acima) — por isso
// `runCampaignsBackfillBatch` NÃO decide sozinho se deve rodar. Quem chama
// (hoje: `scripts/clarice-backfill-campaigns.ts`, um script Node) é
// responsável por checar `assertCampaignQuotaHeadroom` de
// `scripts/lib/brevo-rate-state.ts` ANTES de invocar isto — mesmo padrão já
// usado por `dashboard-clarice.ts` (`CAMPAIGNS_FETCH_RESERVE`, #5697/#6029).
// `withRateLimitRetry` (já usado nas 2 chamadas HTTP abaixo) cobre só o
// backoff de um 429 pontual, não a decisão de "vale a pena começar".
// ---------------------------------------------------------------------------

/** Metadado mínimo de uma campanha fora da janela ao vivo — NÃO inclui
 * stats (essas ficam em `stats:{id}`, chave compartilhada com
 * `fetchRecentCampaigns`). Persistido em `CAMPAIGNS_ARCHIVE_INDEX_KV_KEY`. */
export interface ArchivedCampaignMeta {
  id: number;
  name: string;
  sentDate: string | null;
  listIds: number[];
}

/** Chave KV do índice de campanhas arquivadas — array de `ArchivedCampaignMeta`,
 * SEM TTL (histórico imutável; só recebe campanhas `isImmutableCampaign`). */
export const CAMPAIGNS_ARCHIVE_INDEX_KV_KEY = "dash:campaigns:archive-index";

/** Chave KV do cursor de progresso do backfill — ver `CampaignsBackfillCursor`. */
export const CAMPAIGNS_BACKFILL_CURSOR_KV_KEY = "dash:campaigns:backfill-cursor";

export interface CampaignsBackfillCursor {
  /** Próximo offset a buscar em `/v3/emailCampaigns?status=sent`. Começa em
   * `CAMPAIGNS_FETCH_LIMIT` — a janela ao vivo já cobre `[0, 100)`. */
  offset: number;
  /** `count` total de campanhas `sent` na conta na última gravação do
   * cursor — as `gaps` estão nas coordenadas DESTE total. `null` até a 1ª
   * medição. #9837: remedido no início de toda chamada. */
  totalCount: number | null;
  /** `true` quando não há lacuna pendente — nada mais a backfillar até
   * chegar campanha nova (#9837: com `done`, cada chamada remede o total e
   * reabre o cursor só pras que saíram da janela ao vivo). */
  done: boolean;
  /** LEGADO (#9841, só leitura): lacuna única `[offset, resumeAt)`. Um
   * cursor gravado nesse formato é migrado pra `gaps` na leitura
   * (`backfillGapsFromCursor`) e nunca mais é escrito — o formato de 1
   * lacuna só não deixava buraco quando nenhuma campanha nova chegava no
   * meio da varredura (#9837, resíduo). */
  resumeAt?: number;
  /** #9837: faixas de offset AINDA NÃO varridas, nas coordenadas do
   * `totalCount` gravado (`[start, end)`, ordenadas, sem sobreposição).
   * Presente só enquanto `done` é `false`. Cada campanha nova empurra tudo
   * `+1` — `advanceBackfillGaps` desloca as faixas pendentes e abre a faixa
   * `[LIMIT, LIMIT + s)` das `s` que saíram da janela ao vivo. Ausente num
   * cursor sem `version` = formato antigo, relido inteiro (#9851, ver
   * `backfillGapsFromCursor`). */
  gaps?: BackfillGap[];
  /** #9851: formato do cursor. Todo cursor gravado a partir do #9851 leva
   * `CAMPAIGNS_BACKFILL_CURSOR_VERSION`. Ausente E sem `gaps` = cursor
   * ANTIGO (#8115/#9841), cujo `offset`/`resumeAt`/`done` não são confiáveis
   * — ver `backfillGapsFromCursor`. */
  version?: number;
  /** #9858: id da campanha → nº de rodadas em que o GET de stats dela falhou
   * com 403/5xx (`isBrevoOutageStatus`) DEPOIS de a listagem da mesma rodada
   * ter passado (indisponibilidade geral da Brevo derruba a listagem antes,
   * e aí nada é contado). Ao atingir `BACKFILL_MAX_STATS_ATTEMPTS`, a
   * posição deixa de voltar às lacunas: a campanha fica no índice sem stats
   * e aparece em `archivedWithoutStats` de
   * `scripts/verify-clarice-monthly-coverage.ts`. Ausente = nenhuma falha. */
  statsAttempts?: Record<string, number>;
  updatedAt: string;
}

/** #9858: rodadas com 403/5xx no GET de stats de UMA campanha antes de o
 * backfill desistir dela (ver `CampaignsBackfillCursor.statsAttempts`). */
export const BACKFILL_MAX_STATS_ATTEMPTS = 5;

/** #9851: versão atual do formato do cursor (`CampaignsBackfillCursor.version`). */
export const CAMPAIGNS_BACKFILL_CURSOR_VERSION = 2;

/** #9837: teto de páginas de listagem por chamada de
 * `runCampaignsBackfillBatch` (1 por lacuna pendente). O orçamento de
 * campanhas continua sendo `batchSize`; isto só limita quantas requests de
 * listagem uma chamada gasta quando as lacunas estão fragmentadas. */
export const BACKFILL_MAX_PAGES_PER_CALL = 4;

/** #9837: faixa `[start, end)` de offsets de `/v3/emailCampaigns?status=sent`
 * ainda por varrer. */
export interface BackfillGap {
  start: number;
  end: number;
}

/**
 * Pura (#9837): avança o conjunto de lacunas pendentes depois de 1 página do
 * backfill. Tudo em coordenadas do total NOVO:
 *
 *   1. `shift = totalNovo − totalVelho` campanhas chegaram (ou, negativo,
 *      sumiram) desde a última gravação do cursor — cada lacuna pendente anda
 *      `shift` posições (nunca pra dentro da janela ao vivo); com `shift < 0`
 *      só o `start` recua e o `end` fica (a remoção pode ter sido mais antiga
 *      que a lacuna, e então as posições reais não mudaram — #9853);
 *   2. se `shift > 0`, as `shift` campanhas que estavam no fim da janela ao
 *      vivo agora ocupam `[liveWindow, liveWindow + shift)` e nunca foram
 *      varridas — entram como lacuna nova (é o buraco de setembro da issue);
 *   3. o trecho lido nesta chamada (`[processedStart, processedStart +
 *      processedCount)`, já nas coordenadas novas porque a página foi pedida
 *      depois das chegadas) sai do conjunto;
 *   4. tudo é cortado em `total` e faixas que se tocam são fundidas.
 *
 * Varrer de novo uma faixa já arquivada é inofensivo (o índice deduplica por
 * id e `stats:{id}` cacheado não gera GET); deixar de varrer é o que vira
 * buraco permanente, então na dúvida o conjunto cresce, nunca encolhe.
 */
export function advanceBackfillGaps(
  gaps: readonly BackfillGap[],
  opts: { shift: number; processedStart: number; processedCount: number; total: number; liveWindow: number },
): BackfillGap[] {
  const { shift, processedStart, processedCount, total, liveWindow } = opts;
  const shifted: BackfillGap[] = gaps.map((g) => ({ start: Math.max(liveWindow, g.start + shift), end: shift > 0 ? g.end + shift : g.end }));
  if (shift > 0) shifted.push({ start: liveWindow, end: liveWindow + shift });
  const pEnd = processedStart + processedCount;
  const cut: BackfillGap[] = [];
  for (const g of shifted) {
    const end = Math.min(g.end, total);
    if (end <= g.start) continue;
    if (processedCount <= 0 || pEnd <= g.start || processedStart >= end) {
      cut.push({ start: g.start, end });
      continue;
    }
    if (g.start < processedStart) cut.push({ start: g.start, end: processedStart });
    if (pEnd < end) cut.push({ start: pEnd, end });
  }
  cut.sort((a, b) => a.start - b.start);
  const merged: BackfillGap[] = [];
  for (const g of cut) {
    const last = merged[merged.length - 1];
    if (last && g.start <= last.end) last.end = Math.max(last.end, g.end);
    else merged.push({ ...g });
  }
  return merged;
}

/** Pura (#9851): cursor gravado antes do #9851 SEM `gaps` — `offset`
 * (#8115) ou `resumeAt` (#9841), `done` ou não. */
export function isLegacyBackfillCursor(cursor: CampaignsBackfillCursor): boolean {
  return cursor.version !== CAMPAIGNS_BACKFILL_CURSOR_VERSION && !cursor.gaps;
}

/** Pura (#9837): lacunas pendentes de um cursor, nas coordenadas do
 * `totalCount` gravado. `done` (formato atual) → nenhuma.
 *
 * #9851: cursor ANTIGO (`isLegacyBackfillCursor`) vira a lacuna inteira
 * `[CAMPAIGNS_FETCH_LIMIT, totalCount)`, `done` ou não. O #8115/#9841 nunca
 * atualizava `totalCount` durante a varredura (fixava a 1ª medição) e lia
 * cada página no offset ATUAL da conta, então `offset`/`resumeAt` ficam em
 * coordenadas misturadas: deslocá-los por `fresh − totalCount` passa do
 * ponto e pula as campanhas que chegaram no meio da varredura antiga (e um
 * `done` antigo nunca leu o rabo empurrado além do total velho). Reler tudo
 * custa só listagem — `stats:{id}` já cacheado não gera GET e o índice
 * deduplica por id. */
export function backfillGapsFromCursor(cursor: CampaignsBackfillCursor): BackfillGap[] {
  if (cursor.totalCount == null) return [];
  const legacy = isLegacyBackfillCursor(cursor);
  if (cursor.done && !legacy) return [];
  const raw: BackfillGap[] = legacy
    ? [{ start: CAMPAIGNS_FETCH_LIMIT, end: cursor.totalCount }]
    : cursor.gaps ?? [{ start: cursor.offset, end: cursor.resumeAt ?? cursor.totalCount }];
  return advanceBackfillGaps(raw, {
    shift: 0, processedStart: 0, processedCount: 0, total: cursor.totalCount, liveWindow: CAMPAIGNS_FETCH_LIMIT,
  });
}

function defaultCampaignsBackfillCursor(nowMs: number): CampaignsBackfillCursor {
  return {
    offset: CAMPAIGNS_FETCH_LIMIT, totalCount: null, done: false,
    version: CAMPAIGNS_BACKFILL_CURSOR_VERSION, updatedAt: new Date(nowMs).toISOString(),
  };
}

/** Pura: normaliza um cursor lido do KV. `null` se ausente/shape inválido —
 * caller cai no default (`defaultCampaignsBackfillCursor`). Exportada pra teste. */
export function normalizeCampaignsBackfillCursor(raw: unknown): CampaignsBackfillCursor | null {
  if (raw == null || typeof raw !== "object") return null;
  const r = raw as Partial<CampaignsBackfillCursor>;
  if (typeof r.offset !== "number" || typeof r.done !== "boolean" || typeof r.updatedAt !== "string") return null;
  const totalCount = typeof r.totalCount === "number" ? r.totalCount : null;
  const base: CampaignsBackfillCursor = { offset: r.offset, totalCount, done: r.done, updatedAt: r.updatedAt };
  if (typeof r.resumeAt === "number") base.resumeAt = r.resumeAt;
  if (typeof r.version === "number") base.version = r.version;
  if (Array.isArray(r.gaps)) {
    const gaps = r.gaps.filter(
      (g): g is BackfillGap =>
        g != null && typeof g === "object" && Number.isFinite((g as BackfillGap).start) && Number.isFinite((g as BackfillGap).end),
    );
    // Entrada malformada descarta `gaps` inteiro (cai em `[offset, total)`,
    // que re-varre mais) em vez de ficar só com as válidas (perderia faixa).
    if (gaps.length === r.gaps.length) base.gaps = gaps.map((g) => ({ start: g.start, end: g.end }));
  }
  if (r.statsAttempts != null && typeof r.statsAttempts === "object" && !Array.isArray(r.statsAttempts)) {
    const attempts: Record<string, number> = {};
    for (const [id, n] of Object.entries(r.statsAttempts)) {
      if (typeof n === "number" && Number.isFinite(n) && n > 0) attempts[id] = n;
    }
    if (Object.keys(attempts).length > 0) base.statsAttempts = attempts;
  }
  return base;
}

/** Pura: extrai o campo `count` (total de campanhas na conta, presente em
 * toda resposta de listagem da Brevo — não só na página) de forma
 * defensiva. `null` se ausente/inválido. Exportada pra teste. */
export function parseCampaignsCount(raw: unknown): number | null {
  const count = (raw as { count?: unknown } | null | undefined)?.count;
  return typeof count === "number" && Number.isFinite(count) && count >= 0 ? count : null;
}

/**
 * Mede o total de campanhas `sent` da conta com 1 GET barato (`limit=1`) —
 * passo 1 da issue #8115 ("medir antes de varrer"). Não usa cache: desde o
 * #9837 é chamado 1x por invocação de `runCampaignsBackfillBatch` (toda
 * chamada remede, pra deslocar as lacunas pelas campanhas novas).
 */
export async function fetchCampaignsCount(
  env: Env,
  _fetchFn: typeof brevoFetch = brevoFetch,
): Promise<number | null> {
  const data = await withRateLimitRetry(() =>
    _fetchFn<{ campaigns: BrevoCampaign[]; count?: number }>(
      `/v3/emailCampaigns?status=sent&limit=1&sort=desc`,
      env,
    ),
  );
  return parseCampaignsCount(data);
}

/**
 * Busca UMA página da listagem de campanhas `sent`, com `offset` — SEM
 * enriquecimento de stats/lista (1 GET, barato). Distinta de
 * `fetchRecentCampaigns` (que sempre começa em offset 0 e enriquece cada
 * campanha com 1-2 GETs adicionais) — o backfill só precisa saber QUAIS
 * campanhas existem além da janela antes de decidir, campanha a campanha,
 * se vale buscar stats (`runCampaignsBackfillBatch` abaixo).
 */
export async function fetchCampaignsListPage(
  env: Env,
  opts: { limit: number; offset: number },
  _fetchFn: typeof brevoFetch = brevoFetch,
): Promise<{ campaigns: BrevoCampaign[]; count: number | null }> {
  const data = await withRateLimitRetry(() =>
    _fetchFn<{ campaigns: BrevoCampaign[]; count?: number }>(
      `/v3/emailCampaigns?status=sent&limit=${opts.limit}&offset=${opts.offset}&sort=desc`,
      env,
    ),
  );
  return { campaigns: data.campaigns ?? [], count: parseCampaignsCount(data) };
}

/** Fail-soft: `env.STATS_CACHE` ausente (dev local sem KV) devolve array
 * vazio em vez de lançar — mesmo padrão do resto do arquivo. Só pra LEITURA
 * (render); quem regrava o índice usa `readCampaignsArchiveIndexStrict`
 * (#9856). */
export async function readCampaignsArchiveIndex(
  env: Pick<Env, "STATS_CACHE">,
): Promise<ArchivedCampaignMeta[]> {
  if (!env.STATS_CACHE) return [];
  try {
    const raw = await env.STATS_CACHE.get(CAMPAIGNS_ARCHIVE_INDEX_KV_KEY, "json");
    return Array.isArray(raw) ? (raw as ArchivedCampaignMeta[]) : [];
  } catch {
    return [];
  }
}

/** #9856: falha de LEITURA do índice de arquivo — distinta de "chave ausente". */
export class CampaignsArchiveIndexReadError extends Error {
  constructor(message: string, readonly kvError?: unknown) {
    super(message);
    this.name = "CampaignsArchiveIndexReadError";
  }
}

/**
 * #9856: leitura ESTRITA do índice, usada pelo backfill (o único caminho que
 * REGRAVA o índice). A variante fail-soft acima serve o render, onde `[]` só
 * esconde histórico na tela; aqui `[]` numa falha transitória fazia o
 * backfill gravar `[...[], ...lote]` por cima das 147+ entradas — o índice
 * inteiro trocado pelas ~20 do lote, com o cursor avançando e nunca relendo
 * o que sumiu.
 *
 * Contrato: chave ausente (`null`) = índice vazio legítimo (1ª execução) →
 * `[]`. Qualquer outra coisa que não seja array — exceção do KV (rede, 5xx,
 * timeout) ou valor de shape inválido — LANÇA `CampaignsArchiveIndexReadError`.
 * O KV real do Worker já lança em falha; no Node, o backfill usa
 * `createRemoteKvNamespace(..., { strictReads: true })`, que deixa a falha
 * subir em vez de virar `null`. `env.STATS_CACHE` ausente segue `[]` (sem KV
 * não há índice a destruir: `writeCampaignsArchiveIndex` também é no-op).
 */
export async function readCampaignsArchiveIndexStrict(
  env: Pick<Env, "STATS_CACHE">,
): Promise<ArchivedCampaignMeta[]> {
  if (!env.STATS_CACHE) return [];
  let raw: unknown;
  try {
    raw = await env.STATS_CACHE.get(CAMPAIGNS_ARCHIVE_INDEX_KV_KEY, "json");
  } catch (e) {
    throw new CampaignsArchiveIndexReadError(
      `leitura de '${CAMPAIGNS_ARCHIVE_INDEX_KV_KEY}' falhou — backfill abortado sem gravar índice nem cursor: ` +
        (e instanceof Error ? e.message : String(e)),
      e,
    );
  }
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    throw new CampaignsArchiveIndexReadError(
      `'${CAMPAIGNS_ARCHIVE_INDEX_KV_KEY}' não é um array (${typeof raw}) — backfill abortado sem sobrescrever`,
    );
  }
  return raw as ArchivedCampaignMeta[];
}

/** #9861: falha de ESCRITA do índice de arquivo. */
export class CampaignsArchiveIndexWriteError extends Error {
  constructor(message: string, readonly kvError?: unknown) {
    super(message);
    this.name = "CampaignsArchiveIndexWriteError";
  }
}

/** #9861: LANÇA em falha (antes era fail-soft). É chamada antes da gravação
 * do cursor em `runCampaignsBackfillBatch`: se o índice não foi gravado, o
 * cursor também não anda, e a próxima rodada relê a mesma faixa (as entradas
 * do lote voltam pro índice; `stats:{id}` já gravado não gera GET). No
 * fail-soft antigo, índice falhando + cursor passando deixava o lote fora do
 * índice — e do agregado mensal — pra sempre. */
async function writeCampaignsArchiveIndex(
  env: Pick<Env, "STATS_CACHE">,
  entries: ArchivedCampaignMeta[],
): Promise<void> {
  if (!env.STATS_CACHE) return;
  try {
    // Sem TTL — mesmo racional de `stats:{id}` imutável: histórico não muda.
    await env.STATS_CACHE.put(CAMPAIGNS_ARCHIVE_INDEX_KV_KEY, JSON.stringify(entries));
  } catch (e) {
    throw new CampaignsArchiveIndexWriteError(
      `gravação de '${CAMPAIGNS_ARCHIVE_INDEX_KV_KEY}' falhou — backfill abortado sem avançar o cursor: ` +
        (e instanceof Error ? e.message : String(e)),
      e,
    );
  }
}

/** Fail-soft: qualquer falha de leitura devolve o cursor padrão. O backfill
 * usa `readCampaignsBackfillCursorStrict` (#9863). */
export async function readCampaignsBackfillCursor(
  env: Pick<Env, "STATS_CACHE">,
  nowMs: number = Date.now(),
): Promise<CampaignsBackfillCursor> {
  const fallback = defaultCampaignsBackfillCursor(nowMs);
  if (!env.STATS_CACHE) return fallback;
  try {
    const raw = await env.STATS_CACHE.get(CAMPAIGNS_BACKFILL_CURSOR_KV_KEY, "json");
    return normalizeCampaignsBackfillCursor(raw) ?? fallback;
  } catch {
    return fallback;
  }
}

/** #9863: falha de LEITURA do cursor do backfill — distinta de "chave ausente". */
export class CampaignsBackfillCursorReadError extends Error {
  constructor(message: string, readonly kvError?: unknown) {
    super(message);
    this.name = "CampaignsBackfillCursorReadError";
  }
}

/**
 * #9863: leitura ESTRITA do cursor, usada por `runCampaignsBackfillBatch`.
 * A fail-soft acima devolve o cursor padrão numa falha transitória do KV: o
 * lote recomeçava do início e GRAVAVA esse cursor por cima do salvo, perdendo
 * `gaps`/`done` — sem perda de dado (o índice deduplica e a revarredura é
 * completa), mas gastando listagens do balde de 100/h da Brevo.
 *
 * Contrato: chave ausente (`null`) → cursor padrão (1ª execução). Exceção do
 * KV → LANÇA `CampaignsBackfillCursorReadError` (o cron falha alto, nada é
 * gravado, a próxima rodada relê o cursor salvo). Valor de shape inválido →
 * cursor padrão, como antes: não há o que preservar num cursor ilegível.
 */
export async function readCampaignsBackfillCursorStrict(
  env: Pick<Env, "STATS_CACHE">,
  nowMs: number = Date.now(),
): Promise<CampaignsBackfillCursor> {
  const fallback = defaultCampaignsBackfillCursor(nowMs);
  if (!env.STATS_CACHE) return fallback;
  let raw: unknown;
  try {
    raw = await env.STATS_CACHE.get(CAMPAIGNS_BACKFILL_CURSOR_KV_KEY, "json");
  } catch (e) {
    throw new CampaignsBackfillCursorReadError(
      `leitura de '${CAMPAIGNS_BACKFILL_CURSOR_KV_KEY}' falhou — backfill abortado sem gravar nada: ` +
        (e instanceof Error ? e.message : String(e)),
      e,
    );
  }
  return normalizeCampaignsBackfillCursor(raw) ?? fallback;
}

/** #9918: falha de ESCRITA do cursor do backfill. */
export class CampaignsBackfillCursorWriteError extends Error {
  constructor(message: string, readonly kvError?: unknown) {
    super(message);
    this.name = "CampaignsBackfillCursorWriteError";
  }
}

/** #9918: LANÇA em falha (antes era `catch {}` vazio). Com o KV estrito do
 * backfill (`BACKFILL_KV_OPTS.strictWrites`, #9861) o `put` lança, e o catch
 * vazio fazia o CLI imprimir `offset=… done=…` e "backfill completo" a partir
 * do cursor em memória e sair com 0 sem nada persistido — `statsAttempts`
 * (#9858) nunca era salvo e uma campanha com 5xx persistente nunca chegava ao
 * teto de desistência, sem uma linha de log. Lançar não perde dado: o índice
 * e os `stats:{id}` já gravados ficam, e a próxima rodada relê a mesma faixa
 * a partir do cursor anterior (o índice deduplica, stats em cache não geram
 * GET). O único chamador é o CLI `scripts/clarice-backfill-campaigns.ts`, que
 * já converte a exceção em `exitCode = 1`. */
async function writeCampaignsBackfillCursor(
  env: Pick<Env, "STATS_CACHE">,
  cursor: CampaignsBackfillCursor,
): Promise<void> {
  if (!env.STATS_CACHE) return;
  try {
    await env.STATS_CACHE.put(CAMPAIGNS_BACKFILL_CURSOR_KV_KEY, JSON.stringify(cursor));
  } catch (e) {
    throw new CampaignsBackfillCursorWriteError(
      `gravação de '${CAMPAIGNS_BACKFILL_CURSOR_KV_KEY}' falhou — progresso desta rodada não persistido ` +
        `(a próxima relê a mesma faixa): ` +
        (e instanceof Error ? e.message : String(e)),
      e,
    );
  }
}

export interface CampaignsBackfillBatchResult {
  /** Campanhas de fato INSPECIONADAS nesta chamada — pode ser menor que a
   * página lida da API se o loop `break`ou cedo por rate-limit real (ver
   * `runCampaignsBackfillBatch`); nesse caso as campanhas restantes da
   * página serão examinadas numa invocação futura, nunca puladas. */
  scanned: number;
  /** Novas entradas gravadas em `stats:{id}` (custo pago pela 1ª vez). */
  statsFetched: number;
  /** Campanhas puladas por já terem `stats:{id}` em cache — 0 GET extra. */
  alreadyCached: number;
  /** Campanhas puladas por ainda serem mutáveis (<7d, `isImmutableCampaign`
   * = false) — o backfill só persiste imutáveis; essas continuam cobertas
   * pela janela ao vivo até completarem 7 dias. */
  skippedMutable: number;
  /** Requests HTTP à Brevo gastos nesta chamada (1 medição de `count` + 1
   * listagem por lacuna lida, até `BACKFILL_MAX_PAGES_PER_CALL`, + até N
   * stats) — pra log/observabilidade do
   * caller, que é quem decide quando parar de chamar (orçamento próprio). */
  requestsUsed: number;
  /** #9858: campanhas das quais o backfill desistiu nesta chamada (GET de
   * stats com 403/5xx pela `BACKFILL_MAX_STATS_ATTEMPTS`-ésima rodada) —
   * ficam no índice sem stats. */
  statsGivenUp: number;
  cursor: CampaignsBackfillCursor;
}

/**
 * Passo incremental único do backfill (issue #8115). Lê o cursor, mede
 * `totalCount` (#9837: em toda chamada, pra deslocar as lacunas pendentes
 * pelas campanhas novas), busca até `batchSize` campanhas das lacunas
 * pendentes, e para cada uma IMUTÁVEL sem
 * `stats:{id}` ainda cacheado, faz 1 GET de `globalStats` e grava
 * permanentemente. Avança e persiste o cursor antes de retornar — chamar de
 * novo continua exatamente de onde parou (idempotente: campanha já
 * cacheada nunca gera 2º GET, mesmo que o batch seja re-processado).
 *
 * NÃO decide sozinho quando é seguro rodar em relação ao rate limit da
 * conta — ver o bloco de comentário no topo desta seção. O caller
 * (`scripts/clarice-backfill-campaigns.ts`) gate via
 * `assertCampaignQuotaHeadroom` antes de chamar isto.
 */
export async function runCampaignsBackfillBatch(
  env: Env,
  opts: {
    /** Campanhas a processar por chamada. Default 20 — pequeno de propósito
     * (issue #8115: "N campanhas por invocação, nunca varredura completa"). */
    batchSize?: number;
    _fetchFn?: typeof brevoFetch;
    nowMs?: number;
  } = {},
): Promise<CampaignsBackfillBatchResult> {
  const batchSize = opts.batchSize ?? 20;
  const _fetchFn = opts._fetchFn ?? brevoFetch;
  const nowMs = opts.nowMs ?? Date.now();

  // #9863: leitura ESTRITA — falha do KV lança aqui, antes de qualquer
  // request ou gravação (um cursor de fallback gravado por cima do salvo
  // perdia `gaps`/`done`).
  let cursor = await readCampaignsBackfillCursorStrict(env, nowMs);
  let requestsUsed = 0;

  let gaps: BackfillGap[];
  if (cursor.totalCount == null) {
    const totalCount = await fetchCampaignsCount(env, _fetchFn);
    requestsUsed++;
    if (totalCount == null) {
      // #9859: a Brevo não devolveu `count` — não dá pra saber onde a varredura
      // termina. Antes, isto gravava `done: true` com `version: 2` e
      // `totalCount: null`: na rodada seguinte o total era medido, mas o
      // cursor `done` não-legado não gerava lacuna nenhuma e `[LIMIT, total)`
      // nunca era varrido. Agora não grava nada: a próxima rodada mede de novo.
      return {
        scanned: 0, statsFetched: 0, alreadyCached: 0, skippedMutable: 0, requestsUsed, statsGivenUp: 0, cursor,
      };
    }
    cursor = { ...cursor, totalCount, updatedAt: new Date(nowMs).toISOString() };
    // #9859: cursor sem `totalCount` nunca mediu, então nunca varreu nada — a
    // lacuna é o histórico inteiro, mesmo num cursor `done` gravado pelo bug
    // acima (esse `done` não significa nada).
    gaps = advanceBackfillGaps([{ start: CAMPAIGNS_FETCH_LIMIT, end: totalCount }], {
      shift: 0, processedStart: 0, processedCount: 0, total: totalCount, liveWindow: CAMPAIGNS_FETCH_LIMIT,
    });
  } else {
    // #9837: TODA chamada com total já conhecido remede antes de ler a
    // página (1 GET barato). Campanhas novas empurram as antigas pra offsets
    // maiores: as `delta` que saíram da janela ao vivo (`[LIMIT, LIMIT +
    // delta)`) nunca foram varridas, e as lacunas pendentes andaram `delta`
    // posições. Com o cursor `done` isso reabre só a faixa nova (o resto,
    // deslocado, já está no arquivo); no meio de uma varredura, desloca o
    // que falta. Medir DEPOIS de ler a página (só pelo `count` dela) não
    // basta: a página já teria sido pedida no offset velho, lendo campanhas
    // da janela no lugar das da lacuna — com ~3 envios/dia e lacunas
    // pequenas, a varredura nunca avançava.
    gaps = backfillGapsFromCursor(cursor);
    const fresh = await fetchCampaignsCount(env, _fetchFn);
    requestsUsed++;
    if (fresh != null && fresh !== cursor.totalCount) {
      gaps = advanceBackfillGaps(gaps, {
        shift: fresh - cursor.totalCount, processedStart: 0, processedCount: 0, total: fresh, liveWindow: CAMPAIGNS_FETCH_LIMIT,
      });
      cursor = { ...cursor, totalCount: fresh };
    }
  }

  if (gaps.length === 0 || cursor.totalCount == null) {
    const { resumeAt: _drop, gaps: _dropGaps, ...rest } = cursor;
    const doneCursor: CampaignsBackfillCursor = {
      ...rest, done: true, version: CAMPAIGNS_BACKFILL_CURSOR_VERSION, updatedAt: new Date(nowMs).toISOString(),
    };
    await writeCampaignsBackfillCursor(env, doneCursor);
    return { scanned: 0, statsFetched: 0, alreadyCached: 0, skippedMutable: 0, requestsUsed, statsGivenUp: 0, cursor: doneCursor };
  }

  // #9856: leitura ESTRITA — falha do KV lança aqui, antes de qualquer
  // gravação de índice ou cursor nesta chamada (o cron falha alto e a próxima
  // rodada recomeça do mesmo ponto). Nunca a variante fail-soft: `[]` numa
  // falha transitória sobrescrevia o índice inteiro pelo lote.
  const archive = await readCampaignsArchiveIndexStrict(env);
  const archiveIds = new Set(archive.map((a) => a.id));
  const newArchiveEntries: ArchivedCampaignMeta[] = [];

  let statsFetched = 0;
  let alreadyCached = 0;
  let skippedMutable = 0;
  let scannedTotal = 0;
  let totalCount: number = cursor.totalCount;
  let rateLimited = false;
  let lastEnd = 0;
  /** #9858: tentativas de stats por id — cópia mutável da do cursor. */
  const statsAttempts: Record<string, number> = { ...(cursor.statsAttempts ?? {}) };
  let statsGivenUp = 0;

  // #9837: o orçamento `batchSize` é repartido entre as lacunas pendentes,
  // da menor offset pra maior, 1 página por lacuna (teto
  // `BACKFILL_MAX_PAGES_PER_CALL`). Uma página só por chamada travava a
  // varredura: a faixa das que saíram da janela ao vivo (`[LIMIT, LIMIT+s)`,
  // tipicamente ~3/dia) consumia a chamada inteira e a lacuna grande nunca
  // andava.
  for (let pageNo = 0; pageNo < BACKFILL_MAX_PAGES_PER_CALL && scannedTotal < batchSize && !rateLimited; pageNo++) {
    // `lastEnd`: fim do trecho já lido NESTA chamada — nunca relê o mesmo
    // trecho (as posições mutáveis que voltaram pro conjunto ficam pra
    // próxima chamada).
    const gap = gaps.find((g) => g.end > lastEnd);
    if (!gap) break;
    const gapStart = Math.max(gap.start, lastEnd);
    const pageLimit = Math.min(batchSize - scannedTotal, Math.max(1, gap.end - gapStart));
    const page = await fetchCampaignsListPage(env, { limit: pageLimit, offset: gapStart }, _fetchFn);
    requestsUsed++;

    // #8115 (achado de self-review): conta só as campanhas de fato
    // INSPECIONADAS neste loop — distinto de `page.campaigns.length`, que é
    // quanto a API devolveu na página. Divergem quando o loop `break`a cedo
    // (rate-limit real esgotado no meio do batch, ver o `catch` abaixo): as
    // campanhas restantes da página NUNCA foram examinadas, então o offset
    // não pode avançar por cima delas — senão a próxima invocação pularia
    // campanhas que jamais tiveram nome/data registrados no índice de
    // arquivo, um buraco permanente (o cursor só anda pra frente).
    let processedCount = 0;
    /** #9837: offsets (desta página) de campanhas ainda mutáveis — voltam pro
     * conjunto de lacunas em vez de serem dadas como varridas. */
    const stillMutable: number[] = [];
    /** #9852: offsets (desta página) de campanhas imutáveis cujo GET de
     * stats falhou por 429 esgotado ou indisponibilidade — voltam pro
     * conjunto de lacunas pelo mesmo caminho das mutáveis. Sem isso a
     * campanha ficava no índice SEM `stats:{id}`, e `loadMonthlyTotalsArchive`
     * a descarta: fora de "Totais por mês" pra sempre. */
    const statsPending: number[] = [];

    for (const c of page.campaigns) {
      processedCount++;
      if (!isImmutableCampaign(c.sentDate, nowMs)) {
        // Mutável: nem entra no índice de arquivo (a janela ao vivo já cobre
        // seu período). #9837: a posição volta a ser lacuna pendente — antes
        // ela era dada como varrida e a campanha nunca entrava no arquivo
        // (o comentário prometia "entra quando o backfill re-passar", mas o
        // cursor só andava pra frente). `sentDate` ausente/inválido não é
        // "ainda mutável", é dado ruim: não fica pendente pra sempre.
        if (c.sentDate && !Number.isNaN(Date.parse(c.sentDate))) stillMutable.push(gapStart + processedCount - 1);
        skippedMutable++;
        continue;
      }
      if (!archiveIds.has(c.id)) {
        newArchiveEntries.push({ id: c.id, name: c.name, sentDate: c.sentDate, listIds: c.recipients?.lists ?? [] });
      }
      const kvKey = `stats:${c.id}`;
      const cached = env.STATS_CACHE ? await env.STATS_CACHE.get(kvKey, "json").catch(() => null) : null;
      if (cached) {
        alreadyCached++;
        delete statsAttempts[String(c.id)];
        continue;
      }
      try {
        const detail = await withRateLimitRetry(() =>
          _fetchFn<BrevoCampaign>(`/v3/emailCampaigns/${c.id}?statistics=globalStats`, env),
        );
        requestsUsed++;
        const gs = detail.statistics?.globalStats;
        // #1141: mesmo guard de `fetchRecentCampaigns` — Brevo pode devolver
        // globalStats zerado; persistir isso sem TTL criaria entrada
        // permanente e errada, impossível de recuperar sem intervenção manual.
        if (gs && gs.sent > 0 && env.STATS_CACHE) {
          // #9857: falha de escrita conta como stats não obtidos — a posição
          // volta pras lacunas (`statsPending`). Antes, `.catch(() => {})`
          // engolia a falha, a campanha contava como `statsFetched`, o cursor
          // passava por ela e ela ficava no índice sem stats, fora de "Totais
          // por mês" pra sempre. Exige um KV que LANCE em falha: o nativo do
          // Worker lança; no Node, `RemoteKvNamespace` com `strictWrites`.
          try {
            await env.STATS_CACHE.put(kvKey, JSON.stringify({ gs }));
          } catch {
            statsPending.push(gapStart + processedCount - 1);
            continue;
          }
          statsFetched++;
          delete statsAttempts[String(c.id)];
        }
      } catch (e) {
        const offsetHere = gapStart + processedCount - 1;
        if (e instanceof BrevoRateLimitError) {
          // #8115 (achado de self-review): a cota REAL se esgotou no meio do
          // batch (`withRateLimitRetry` já tentou 3x e desistiu) — mesmo que
          // `assertCampaignQuotaHeadroom` tivesse dado sinal verde no início
          // desta chamada (ex: outra sessão/cron consumiu a cota em paralelo
          // entre o assert e agora). Continuar o loop bateria 429 de novo em
          // CADA campanha restante do batch (até `batchSize`, cada uma com
          // seu próprio backoff de até 3 tentativas) — puro desperdício de
          // tempo e pressão adicional sobre uma janela que já está no teto.
          // Para o loop AQUI: o índice de arquivo já registrou nome+data desta
          // campanha acima, mas ela segue sem `stats:{id}` — #9852: a posição
          // dela volta pras lacunas pendentes (`statsPending`), e a próxima
          // chamada a relê e busca os stats. `processedCount` inclui ESTA
          // campanha mas NÃO as seguintes na página — essas nunca foram
          // examinadas e continuam pendentes (ver `advanceBackfillGaps`
          // abaixo).
          statsPending.push(offsetHere);
          rateLimited = true;
          break;
        }
        // #9852: erro de rede/timeout REAL (`isNetworkOrTimeoutError` — só
        // TypeError com mensagem de falha de rede conhecida, ou
        // AbortError/TimeoutError) ou indisponibilidade da Brevo (403/5xx,
        // `isBrevoOutageStatus`) — a posição volta pras lacunas pendentes e a
        // próxima chamada tenta de novo. 4xx "normal" (400/404) não é
        // transitório: re-tentar seguraria o cursor aberto pra sempre; a
        // campanha fica no índice sem stats e aparece em
        // `archivedWithoutStats` de `scripts/verify-clarice-monthly-coverage.ts`.
        // Qualquer OUTRA exceção (SyntaxError de JSON malformado, TypeError de
        // bug nosso) é re-lançada (self-review da PR #9854): tratá-la como
        // transitória seguraria o cursor aberto pra sempre, sem teto e sem
        // log. Re-lançar é o mesmo caminho de um erro na listagem da página
        // (`fetchCampaignsListPage` acima) — o cursor não é gravado, o cron
        // falha alto e a próxima chamada recomeça do mesmo ponto.
        if (e instanceof BrevoUpstreamError && isBrevoOutageStatus(e.status)) {
          // #9858: 403/5xx NESTA campanha com a listagem da mesma rodada tendo
          // passado — conta 1 tentativa. Sem teto, um 500 persistente numa
          // campanha mantinha `done=false` pra sempre e gastava 1 listagem +
          // 1 GET por rodada. No teto, a posição não volta às lacunas: a
          // campanha fica no índice sem stats (`archivedWithoutStats` no
          // verify-clarice-monthly-coverage).
          const id = String(c.id);
          const attempts = (statsAttempts[id] ?? 0) + 1;
          if (attempts >= BACKFILL_MAX_STATS_ATTEMPTS) {
            delete statsAttempts[id];
            statsGivenUp++;
            console.warn(
              `[campaigns-backfill] campanha ${c.id}: GET de stats falhou (${e.status}) em ` +
                `${attempts} rodadas — desistindo; fica no índice sem stats.`,
            );
          } else {
            statsAttempts[id] = attempts;
            statsPending.push(offsetHere);
          }
        } else if (isNetworkOrTimeoutError(e)) {
          // Rede/timeout não é específico da campanha: volta às lacunas sem
          // contar tentativa (#9858).
          statsPending.push(offsetHere);
        } else if (!(e instanceof BrevoUpstreamError)) {
          throw e;
        }
      }
    }

    // #8115: avança só pelas campanhas de fato INSPECIONADAS (`processedCount`)
    // — nunca por `page.campaigns.length` bruto, que sobre-avançaria por cima
    // de campanhas nunca examinadas quando o loop `break`ou cedo por
    // rate-limit real (ver o `catch` acima). Nos casos comuns (sem break),
    // `processedCount === page.campaigns.length` — comportamento idêntico ao
    // de antes desta correção.
    //
    // #9837: o `count` desta página é o total NO MOMENTO da leitura. Normalmente
    // bate com o recém-medido acima; se uma campanha chegou entre as duas
    // requests, `advanceBackfillGaps` desloca as lacunas pendentes, abre a
    // faixa das que saíram da janela ao vivo e estende o rabo até o total novo
    // (antes do #9837, o rabo além do `totalCount` velho e essas saídas viravam
    // buraco permanente). A página já foi pedida nas coordenadas do `count`
    // dela, então o trecho processado é `[gapStart, gapStart +
    // processedCount)` sem ajuste.
    const prevTotal = totalCount;
    totalCount = page.count ?? prevTotal;
    const shift = totalCount - prevTotal;
    gaps = advanceBackfillGaps(gaps, {
      shift,
      processedStart: gapStart,
      processedCount,
      total: totalCount,
      liveWindow: CAMPAIGNS_FETCH_LIMIT,
    });
    // Página vazia = não existe nada a partir de `gapStart` (contagem
    // defasada ou ausente) — descarta essa faixa e as seguintes.
    if (page.campaigns.length === 0) {
      gaps = gaps.filter((g) => g.start < gapStart);
      break;
    }
    const requeue = [...stillMutable, ...statsPending];
    if (requeue.length > 0) {
      gaps = advanceBackfillGaps([...gaps, ...requeue.map((o) => ({ start: o, end: o + 1 }))], {
        shift: 0, processedStart: 0, processedCount: 0, total: totalCount, liveWindow: CAMPAIGNS_FETCH_LIMIT,
      });
    }
    scannedTotal += processedCount;
    lastEnd = gapStart + processedCount;
  }

  // #9861: lança em falha — antes da gravação do cursor, que então não anda.
  if (newArchiveEntries.length > 0) {
    await writeCampaignsArchiveIndex(env, [...archive, ...newArchiveEntries]);
  }

  const done = gaps.length === 0;
  const nextCursor: CampaignsBackfillCursor = {
    offset: done ? Math.max(lastEnd, cursor.offset) : gaps[0].start,
    totalCount,
    done,
    version: CAMPAIGNS_BACKFILL_CURSOR_VERSION,
    updatedAt: new Date(nowMs).toISOString(),
  };
  if (!done) nextCursor.gaps = gaps;
  if (Object.keys(statsAttempts).length > 0) nextCursor.statsAttempts = statsAttempts;
  await writeCampaignsBackfillCursor(env, nextCursor);

  return { scanned: scannedTotal, statsFetched, alreadyCached, skippedMutable, requestsUsed, statsGivenUp, cursor: nextCursor };
}

/**
 * #8115 (integração do backfill no render — o resíduo que o commit 171ab9a0
 * deixou pendente): reconstrói as campanhas HISTÓRICAS já persistidas pelo
 * backfill (`CAMPAIGNS_ARCHIVE_INDEX_KV_KEY` + `stats:{id}`), pra concatenar
 * com a janela ao vivo antes de `aggregateByMonth` (sections-core.ts) — é
 * isso que faz "Totais por mês" enxergar além dos ~3 semanas atuais.
 *
 * ZERO chamadas de rede à Brevo — só leitura do MESMO KV (`env.STATS_CACHE`)
 * que os 5 call sites de `renderDashboardHtml` já usam (inclusive os 4
 * caminhos de fallback — rate-limit, upstream-error, fatal-error,
 * inflight-coalesced — que por design nunca podem chamar a Brevo; ver a
 * seção "Guard de publicação" em `context/overnight-dispatch-rules.md`).
 * `readCampaignsArchiveIndex`/`readCampaignsBackfillCursor` já são fail-soft
 * (env.STATS_CACHE ausente → `[]` / cursor default) — este helper herda o
 * mesmo comportamento (nunca lança).
 *
 * Só entram campanhas cujo `stats:{id}` já está cacheado (globalStats
 * gravado) — uma entrada do índice sem stats ainda (429/erro de rede
 * DURANTE o backfill, ver comentário no `catch` de `runCampaignsBackfillBatch`)
 * fica de fora até a próxima chamada do backfill relê-la (#9852: a posição
 * volta pras lacunas pendentes); não
 * corrompe a agregação com um globalStats ausente.
 */
export async function loadMonthlyTotalsArchive(
  env: Pick<Env, "STATS_CACHE">,
): Promise<MonthlyTotalsArchive> {
  const [archive, cursor] = await Promise.all([
    readCampaignsArchiveIndex(env),
    readCampaignsBackfillCursor(env),
  ]);
  const backfillIncomplete = !cursor.done;
  if (archive.length === 0 || !env.STATS_CACHE) {
    return { campaigns: [], backfillIncomplete, knownOffset: backfillScannedFrontier(cursor) };
  }
  const cache = env.STATS_CACHE;
  const entries = await Promise.all(
    archive.map(async (meta): Promise<(BrevoCampaign & { listName?: string; listSize?: number }) | null> => {
      const cached = (await cache.get(`stats:${meta.id}`, "json").catch(() => null)) as { gs?: BrevoGlobalStats } | null;
      if (!cached?.gs) return null;
      return {
        id: meta.id,
        name: meta.name,
        subject: "",
        status: "sent",
        sentDate: meta.sentDate,
        scheduledAt: null,
        createdAt: meta.sentDate ?? "",
        recipients: { lists: meta.listIds },
        statistics: { globalStats: cached.gs },
      };
    }),
  );
  const campaigns = entries.filter(
    (c): c is BrevoCampaign & { listName?: string; listSize?: number } => c != null,
  );
  return { campaigns, backfillIncomplete, knownOffset: backfillScannedFrontier(cursor) };
}

/**
 * Pura (#9837, achado de self-review): o "N" do aviso de janela parcial —
 * até onde (mais recente → mais antiga) o backfill já varreu. Com lacunas
 * (`gaps`), `cursor.offset` é o início da 1ª lacuna pendente: depois de um
 * `done` reaberto por campanha nova (ou de uma campanha mutável pendente),
 * isso é tipicamente 100, e o aviso diria "janela de 100 campanhas" com o
 * arquivo cobrindo centenas. A fronteira é o início da lacuna do RABO (a que
 * vai até `totalCount`, o trecho mais antigo ainda não varrido); sem rabo
 * pendente, só restam lacunas internas pequenas e o histórico inteiro
 * (`totalCount`) já foi alcançado. Nunca menor que `cursor.offset`.
 */
export function backfillScannedFrontier(cursor: CampaignsBackfillCursor): number {
  if (cursor.done || cursor.totalCount == null) return cursor.offset;
  const gaps = backfillGapsFromCursor(cursor);
  if (gaps.length === 0) return Math.max(cursor.offset, cursor.totalCount);
  const tail = gaps[gaps.length - 1];
  const frontier = tail.end >= cursor.totalCount ? tail.start : cursor.totalCount;
  return Math.max(cursor.offset, frontier);
}

/**
 * #2307: helper puro que converte `retryAfterSecs` (campo de BrevoRateLimitError)
 * em milissegundos de espera. Extraído de withRateLimitRetry para:
 *   (a) ser testável isoladamente;
 *   (b) uniformizar a semântica: retryAfterSecs=0 → 0ms (retry imediato,
 *       RFC 7231), não mais clampeado para 1s (regressão anterior).
 *
 * Lógica: cap máximo de 5s (protege dashboard contra throttle sustentado).
 * Mínimo: 0ms (aceita retry imediato quando Brevo sinaliza reset:0).
 * Fallback: 2s quando retryAfterSecs é null (header ausente).
 *
 * #2337 fix 1: `floorMs` é um piso opcional aplicado ao RESULTADO (não ao header).
 * Usado quando o `x-sib-ratelimit-reset` é um epoch já expirado (retryAfterSecs=0
 * mas a janela se esgotou neste segundo): o backoff interno usa ≥floorMs pra não
 * disparar as 3 re-tentativas em microsegundos. Default 0 (sem piso) preserva o
 * comportamento de `retry-after: 0` literal (RFC 7231 retry imediato).
 */
export function computeRetryDelayMs(retryAfterSecs: number | null, floorMs = 0): number {
  const s = retryAfterSecs ?? 2; // null = header ausente = fallback 2s
  // Finding #3 (#2323): Math.max(0, ...) garante mínimo 0ms para inputs negativos
  // (ex: Brevo enviando header negativo por bug). Math.min cap de 5s protege
  // contra throttle sustentado (Brevo pode mandar Retry-After: 256s — clampamos).
  const baseMs = Math.max(0, Math.min(s, 5)) * 1000;
  return Math.max(baseMs, floorMs); // #2337: piso de epoch-elapsed (não afeta header)
}

/**
 * #2268: retry com backoff em chamada que pode 429. O fetch de enviadas tolera
 * 429 por-campanha (fallback campaignStats), mas a listagem de agendadas não tem
 * fallback — sem retry, um 429 some com a seção inteira. Retenta respeitando o
 * `Retry-After`, até `attempts`. `_sleep` injetável p/ teste.
 *
 * Cap 5s por chamada: cobre o caso comum (429 de BURST no início do fetch pesado
 * de enviadas). NÃO sobrevive a um throttle SUSTENTADO (a Brevo já mandou
 * Retry-After de 256s — clampamos pra não pendurar o request da dashboard 4min);
 * nesse caso esgota as tentativas → o chamador cai no `.catch` (seção oculta + log).
 * A mitigação primária do caso comum é o REORDER (buscar agendadas ANTES das
 * enviadas, com a janela de rate-limit fresca) — ver a rota `/`.
 *
 * #2307: retryAfterSecs=0 → retry imediato (sem clamp inferior). Usa computeRetryDelayMs.
 * #2337 fix 1: honra `floorMs` da BrevoRateLimitError (piso de epoch-elapsed) no sleep.
 */
export async function withRateLimitRetry<T>(
  fn: () => Promise<T>,
  attempts = 3,
  _sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts - 1 || !(e instanceof BrevoRateLimitError)) throw e;
      await _sleep(computeRetryDelayMs(e.retryAfterSecs, e.floorMs));
    }
  }
}

