#!/usr/bin/env npx tsx
/**
 * onboarding-welcome-run.ts (#5908)
 *
 * Script DIÁRIO de onboarding fora da automação Beehiiv — mecanismo 1 da
 * decisão do editor (22/08/2026 ~11:08 BRT): Brevo transacional + detecção
 * de novos assinantes.
 *
 *   E-mail 1 (transacional)  → imediato na detecção (só status/state `active`)
 *   E-mail 2 (transacional)  → D+3
 *   E-mail 3 (CAMPANHA Brevo, marketing) → D+10, copy de apoio (apoia.se) —
 *     condição INVERTIDA em #7599 (08/09/2026, decisão do editor): dispara
 *     só pra quem ABRIU pelo menos 1 edição até D+10 (não mais "zero
 *     aberturas+cliques", a condição de reengajamento original da #5808/
 *     #5908 — o pedido de apoio só faz sentido pra quem já leu algo). Quem
 *     tem zero aberturas em D+10 não recebe e-mail 3 nenhum por ora
 *     (`skipped_no_open`, terminal). A campanha é criada SEMPRE como
 *     RASCUNHO mirando a lista dedicada do cohort — agendamento/envio é
 *     ação humana explícita (mesma disciplina de rascunho-por-padrão dos
 *     outros publicadores Brevo do projeto).
 *
 * DETECÇÃO (#7599, 08/09/2026): o backend segue
 * `publishing.newsletter.subscriber_backend` (`scripts/lib/shared/
 * newsletter-subscriber-source.ts`, mesma chave já usada por
 * `count-subscriptions-by-utm.ts`/Studio) — Beehiiv (`GET /publications/
 * {id}/subscriptions`, API pública v2, `created`) ou Kit (`GET /v4/
 * subscribers`, `created_at`). O cadastro migrou pra Kit em 04/09/2026
 * (#7388); detectar contra a Beehiiv depois disso mirava uma base zerada e
 * a rodada saía "verde" (exit 0, `detected_new: 0`) sem detectar ninguém,
 * em silêncio — daí o alarme de detecção zerada abaixo (item 4 da #7599) e
 * o guard de troca de backend (`shouldResetCursorForBackendSwitch`, nunca
 * reusa um cursor calculado sob a fonte antiga — mesma disciplina que
 * evitou repetir o #6043).
 *
 * SEGURANÇA:
 *   - Default é DRY-RUN: sem `--send` nada é escrito (nem store, nem Brevo,
 *     nem cursor) — só imprime o plano.
 *   - GUARD DURO DE CONTEÚDO: enquanto `data/snippets/onboarding-{N}.md`
 *     carregar o marcador ONBOARDING-CORPO-PENDENTE (corpo definitivo ainda
 *     não exportado da automação `Onboarding — Boas-vindas`, #5808), a ação
 *     vira skip e NENHUM envio acontece. Ver `onboarding-state.ts`.
 *   - Nunca e-mail para assinante com status ≠ `active` na Beehiiv.
 *
 * Uso:
 *   npx tsx scripts/onboarding-welcome-run.ts             # dry-run (plano)
 *   npx tsx scripts/onboarding-welcome-run.ts --send      # executa de verdade
 *   npx tsx scripts/onboarding-welcome-run.ts --cancel-pending  # cancela e-mails 1/2 ainda agendados (#6158)
 *
 * #6158 (24/08/2026, incidente #6042 — 585 e-mails indevidos e IMPOSSÍVEIS
 * de cancelar): o envio real (`--send`) agora sempre vai com `scheduledAt`
 * mínimo (60s à frente, `computeMinScheduledAt`) em vez de imediato — só
 * assim a Brevo devolve um `messageId`/`batchId` formato UUIDv4, o único
 * formato que `DELETE /v3/smtp/email/{id}` aceita. O id é persistido em
 * `email1_brevo_id`/`email2_brevo_id` no store; `--cancel-pending` lê o
 * store e cancela tudo que ainda tiver id gravado.
 *
 * #6176 (self-review Finding 1 do #6158): `--cancel-pending` roda ANTES do
 * kill switch `onboarding.enabled: false` e do check de `resolveBeehiivConfig()`
 * — cancelamento não detecta assinante nem chama a Beehiiv, e travar o
 * cancelamento atrás da pausa da automação seria o oposto do desejado numa
 * emergência. Único requisito: a credencial Brevo (`BREVO_DIARIA_API_KEY`).
 *
 * Flags auxiliares (testes/operações): --store <path>, --snippets-dir <path>,
 * --skip-email1 --skip-email2 --skip-email3 (desliga etapas pontualmente).
 */

import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { resolveBeehiivConfig, beehiivApiBase, type BeehiivConfig } from "./lib/beehiiv-config.ts";
import { resolveKitConfig, type KitConfig } from "./lib/kit-config.ts";
import { kitFetch, KitApiError } from "./lib/kit-client.ts";
import {
  listAllKitSubscribers,
  getSubscriberById as getKitSubscriberById,
  getKitSubscriberByEmail,
} from "./lib/kit-subscribers.ts";
import {
  planSeed,
  renderSeedPlan,
  type SeedKitSubscriber,
  type SeedExistingEntry,
} from "./lib/onboarding-seed.ts";
import { resolveNewsletterSubscriberBackend, type NewsletterSubscriberBackend } from "./lib/shared/newsletter-subscriber-source.ts";
import {
  emptyStore,
  readStore,
  cloneStore,
  persistStoreDelta,
  readStoreUnderLock,
  DEFAULT_STORE_PATH,
  type OnboardingEntry,
  type OnboardingStore,
} from "./lib/onboarding-store.ts";
import {
  parseOnboardingSnippet,
  buildRunPlan,
  classifyNewSubscribers,
  selectCandidatesNeedingRefresh,
  shouldResetCursorForBackendSwitch,
  buildBackendSwitchNote,
  BOOTSTRAP_GAP_COUNT_UNKNOWN,
  updateZeroDetectionStreak,
  nextEmail3FailureStreak,
  hasReachableBrevoEmail3,
  email3FailureAlarm,
  zeroDetectionAlarm,
  filterBrevoPlanForKitCutover,
  dropActionsCoveredOnDisk,
  ownerTransportFor,
  refreshOwnerFor,
  stripForeignEmail3Delta,
  type DetectedSubscription,
  type OpenStats,
  type RunAction,
} from "./lib/onboarding-state.ts";
import { brevoPost, brevoGet, brevoDelete, resolveOrCreateBrevoFolder, BrevoRateLimitError } from "./lib/brevo-client.ts";
import { assertBrevoCampaignPayloadTemplateValid } from "./lib/brevo-template-lint.ts";
import { isPreSendNetworkError } from "./lib/facebook-publish-retry.ts"; // #16427
import { isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { maskForLog } from "./lib/shared/email-mask.ts";
import { loadForgetGuard, type ForgetGuard } from "./lib/lgpd-forget-ledger.ts"; // #16499
import { CliExit, runCli } from "./lib/cli-exit.ts";
import { readTopVideoRecord, TOP_VIDEO_RECORD_RELPATH } from "./lib/onboarding-top-video.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface OnboardingConfig {
  enabled?: boolean;
  /** Nome da var de ambiente com a key da conta Brevo (default BREVO_DIARIA_API_KEY — mesma conta, custo zero). */
  api_key_env?: string;
  sender_email?: string;
  sender_name?: string;
  reply_to?: string;
  snippets_dir?: string;
  store_path?: string;
  email2_days?: number;
  email3_days?: number;
  /** Dias extras além do D+10 pra esperar stats antes de desistir (`skipped_sem_dados`). */
  email3_grace_days?: number;
  /** Nome da lista Brevo dedicada ao cohort D+10 (criada sob demanda). */
  d10_list_name?: string;
  /** #10603: id da pasta Brevo da lista D+10 (a Brevo exige `folderId` ao criar lista). Ausente → resolve/cria a pasta `d10_folder_name`. */
  d10_folder_id?: number;
  /** #10603: nome da pasta resolvida/criada quando `d10_folder_id` falta (default "Onboarding"). */
  d10_folder_name?: string;
  /**
   * #8966: kill switch dedicado do transporte Kit (#7922) — lido daqui SÓ
   * pra decidir se o guard de mútua-exclusão (`filterBrevoPlanForKitCutover`)
   * entra em ação. `onboarding-kit-transport-run.ts` é quem de fato consome
   * este bloco pra armar/desarmar o próprio envio; não duplicar essa
   * responsabilidade aqui — nunca `true` sem o corte real ter sido feito
   * (ver docs/onboarding-kit-cutover.md).
   */
  kit_transport?: { enabled?: boolean };
}

export function loadOnboardingConfig(configPathAbs?: string): OnboardingConfig {
  const raw = JSON.parse(readFileSync(configPathAbs ?? resolve(ROOT, "platform.config.json"), "utf8")) as {
    onboarding?: OnboardingConfig;
  };
  return (
    raw.onboarding ?? {
      // Defaults seguros se o bloco sumir do config — o script continua
      // funcionando em dry-run; envio real exige sender explícito.
      api_key_env: "BREVO_DIARIA_API_KEY",
      sender_email: undefined,
      sender_name: "diar.ia.br",
      snippets_dir: "data/snippets",
      store_path: "data/onboarding/store.json",
      email2_days: 3,
      email3_days: 10,
      email3_grace_days: 10,
      d10_list_name: "Onboarding D10 sem abertura",
    }
  );
}

// ---------------------------------------------------------------------------
// Beehiiv HTTP (padrão cohort-engagement: retry em 429 honrando Retry-After)
// ---------------------------------------------------------------------------

interface BeehiivPage<T> {
  data?: T[];
  total_results?: number;
  limit?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function beehiivFetch<T>(path: string, apiKey: string, retries = 0): Promise<{ ok: boolean; status: number; body: T | null }> {
  // #5908 fix: respeita BEEHIIV_API_URL (override de teste documentado em
  // beehiiv-config.ts) — hardcodar o host aqui fazia dry-runs de teste
  // baterem na API REAL com rate limit de verdade.
  const base = beehiivApiBase();
  const res = await fetch(`${base}${path}`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
  });
  if (res.status === 429 && retries < 3) {
    // #9991: libera o socket antes de esperar/retentar (runCli só sai com o loop vazio).
    await res.body?.cancel().catch(() => {});
    const retryAfter = parseInt(res.headers.get("Retry-After") ?? "60", 10);
    const wait = Math.max(retryAfter * 1000, 30_000);
    process.stderr.write(`[onboarding] rate-limited Beehiiv — esperando ${Math.round(wait / 1000)}s\n`);
    await sleep(wait);
    return beehiivFetch<T>(path, apiKey, retries + 1);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, status: res.status, body: null };
  }
  return { ok: true, status: res.status, body: (await res.json()) as T };
}

interface RawSubscription extends Record<string, unknown> {
  id?: string;
  email?: string;
  status?: string | null;
  created?: number | null;
  stats?: OpenStats | null;
}

/**
 * Drena as páginas de subscriptions criadas depois de `gteSec`.
 *
 * #6043 (260824): `created_at__gte` (e variantes testadas ao vivo —
 * `created__gte`, `created_after`, `min_created`, `since`, `created_at_gte`)
 * NÃO é honrado pela API pública v2 da Beehiiv — o parâmetro é
 * silenciosamente ignorado e o endpoint devolve a página 1 na ordem padrão
 * (created ASC, ou seja o assinante MAIS ANTIGO primeiro). A run de
 * 24/08/2026 12:05 UTC confiou nesse filtro inexistente e tratou boa parte
 * da base histórica como "novos assinantes" — 585 e-mails de boas-vindas
 * indevidos, ver #6043.
 *
 * Fix: `order_by=created&direction=desc` (confirmado funcional ao vivo)
 * devolve o MAIS RECENTE primeiro — pagina nessa ordem e para assim que
 * encontrar (ou passar de) `gteSec`, filtrando client-side. Como a ordem é
 * decrescente, o primeiro item com `created < gteSec` garante que TODO
 * item seguinte também é `< gteSec` — não há risco de faltar alguém mais
 * novo que ainda esteja numa página futura.
 *
 * Corte é `<` (estrito), não `<=` — mantém a semântica INCLUSIVA do
 * `created_at__gte` original (>= cursor conta como novo). Isso importa
 * porque `main()` avança o cursor pro maior `created` visto no run: um
 * `<=` excluiria PERMANENTEMENTE qualquer assinante futuro que caia
 * exatamente nesse mesmo segundo (import em lote, corrida de paginação) —
 * dropado aqui dentro de `fetchSubscriptionsSince`, antes até de chegar no
 * dedup por id de `classifyNewSubscribers`. Com `<`, um item empatado no
 * cursor é reincluído e o dedup por `subscription_id` cuida de não
 * duplicar entrada pra quem já é conhecido — reprocessar um id já visto é
 * inofensivo, perder um novo de vez não é (achado do review de #6054).
 */
async function fetchSubscriptionsSince(
  publicationId: string,
  apiKey: string,
  gteSec: number,
): Promise<DetectedSubscription[]> {
  const all: DetectedSubscription[] = [];
  let page = 1;
  let more = true;
  while (more) {
    const path =
      `/publications/${publicationId}/subscriptions` +
      `?expand[]=stats&limit=100&page=${page}&order_by=created&direction=desc`;
    const res = await beehiivFetch<BeehiivPage<RawSubscription>>(path, apiKey);
    if (!res.ok || !res.body) {
      throw new Error(`[onboarding] Beehiiv API ${res.status} em subscriptions página ${page}`);
    }
    const chunk = res.body.data ?? [];
    if (chunk.length === 0) break;
    for (const s of chunk) {
      if (s.created != null && s.created < gteSec) {
        // Página ordenada desc: a partir daqui tudo é < gteSec. Para.
        // (estrito — ver docstring: empate no cursor conta como novo)
        more = false;
        break;
      }
      if (!s.id || !s.email) continue;
      all.push({ id: s.id, email: s.email, status: s.status ?? "unknown", created: s.created ?? null });
    }
    if (more) {
      const apiLimit = typeof res.body.limit === "number" && res.body.limit > 0 ? res.body.limit : 100;
      more = chunk.length >= apiLimit;
    }
    page++;
  }
  return all;
}

/** GET individual de subscription (refresh de status + stats antes da decisão). */
async function fetchSubscriptionById(
  publicationId: string,
  apiKey: string,
  subscriptionId: string,
): Promise<(Pick<RawSubscription, "status" | "stats"> & Record<string, unknown>) | null> {
  const res = await beehiivFetch<RawSubscription>(
    `/publications/${publicationId}/subscriptions/${subscriptionId}?expand[]=stats`,
    apiKey,
  );
  if (!res.ok || !res.body) return null;
  return res.body;
}

// ---------------------------------------------------------------------------
// Detecção via Kit (#7599 — cadastro migrado da Beehiiv pro Kit em 04/09/2026,
// #7388; a detecção lendo `resolveBeehiivConfig`/`beehiivFetch` acima ficou
// mirando uma base zerada e saía "verde" sem detectar ninguém, ver #7599)
// ---------------------------------------------------------------------------

/** ISO 8601 (`created_at` do Kit) → epoch SEGUNDOS, mesma unidade do campo
 *  `created` da Beehiiv usada pelo resto do módulo (cursor, D+3/D+10). */
function isoToEpochSec(iso: string): number {
  return Math.floor(new Date(iso).getTime() / 1000);
}

/**
 * Drena TODOS os assinantes do Kit (`status: "all"` — precisa enxergar quem
 * ainda não confirmou double opt-in, mesmo racional do `status !== "active"`
 * já tratado pelo resto do módulo) e filtra client-side por `created_at >=
 * gteSec`. Diferente de `fetchSubscriptionsSince` (Beehiiv), o Kit não
 * documenta `order_by`/`direction` pra `/v4/subscribers` — sem um jeito
 * confirmado de pedir "mais recente primeiro" e parar cedo, este helper
 * pagina a base inteira (mesmo padrão de `fetchAndAggregateKit` em
 * `count-subscriptions-by-utm.ts`, volume esperado "algumas centenas a ~2
 * mil", aceitável pra 1 rodada/dia).
 */
async function fetchSubscriptionsSinceKit(config: KitConfig, gteSec: number): Promise<DetectedSubscription[]> {
  const subs = await listAllKitSubscribers(config, { status: "all" });
  const result: DetectedSubscription[] = [];
  for (const s of subs) {
    const created = isoToEpochSec(s.created_at);
    if (created >= gteSec) {
      result.push({ id: String(s.id), email: s.email_address, status: s.state, created });
    }
  }
  return result;
}

/**
 * #7599: leitura de engajamento (aberturas) por assinante do Kit.
 * `GET /v4/subscribers/{id}/stats`.
 *
 * Fail-safe por desenho: qualquer erro (404, shape inesperado, campo
 * ausente sob os nomes tentados) devolve `null`. O caller (`email3Eligibility`
 * em `onboarding-state.ts`) trata `null` como `stats_ausentes` — dentro da
 * janela de tolerância mantém o candidato pendente pra próxima rodada; fora
 * dela desiste terminalmente (`skipped_sem_dados`). Em NENHUM caso um erro
 * ou shape desconhecido vira "elegível" por acidente — o e-mail 3 nunca
 * sai adivinhando.
 *
 * #8100: shape CONFIRMADO contra a doc pública (developers.kit.com/
 * api-reference/subscribers/list-stats-for-a-subscriber) — `{ subscriber:
 * { stats: { opened, clicked, ... } } }`. Os 4 nomes chutados antes
 * (`total_unique_opens`/`total_opens`/`unique_opens`/`opens`) eram lidos no
 * nível ERRADO (direto em `subscriber`, não em `subscriber.stats`), então
 * NUNCA batiam — `opens` saía sempre `undefined`, o e-mail 3 nunca via uma
 * abertura de verdade e nunca disparou pra ninguém desde a migração pro Kit
 * (medido em 14/09/2026: 930 entradas, 0 `email3_state: sent`).
 *
 * #7922 (28/09/2026): shape CONFIRMADO AO VIVO contra a conta Free real
 * (chamada de leitura única, `GET /subscribers/{id}/stats` sobre 1
 * assinante real, sem escrita nenhuma) — bate exatamente com o que a doc
 * pública dizia e com o que este código já lê: `{ subscriber: { id, stats:
 * { sent, opened, clicked, bounced, open_rate, click_rate, last_sent,
 * last_opened, last_clicked, sends_since_last_open, sends_since_last_click
 * } } }`, com `opened` como `number`. A ressalva "não confirmado ao vivo"
 * do #7599 (acima, removida) e o "não validado ao vivo" citado na issue
 * #7922 deixam de se aplicar — a única coisa que a doc pública não podia
 * garantir (se o plano Free devolve exatamente este shape, sem campo a
 * menos) foi verificada e bate.
 */
export async function fetchSubscriberStatsKit(
  id: number,
  config: KitConfig,
  /** #10620: preenchido com `true` quando o `null` veio de erro de CONSULTA
   *  (`isKitTransportError`: rede, 429, 5xx, auth) — não de shape/ausência.
   *  Sem isto, um 429 na leitura de stats era indistinguível de "assinante
   *  sem dado" e, passada a janela de tolerância, virava `skipped_sem_dados`
   *  terminal. */
  diag?: { transportError: boolean; transient?: boolean },
): Promise<OpenStats | null> {
  if (diag) {
    diag.transportError = false;
    diag.transient = false;
  }
  try {
    const data = await kitFetch<Record<string, unknown> | undefined>(`/subscribers/${id}/stats`, { config });
    if (!data) return null;
    const subscriber = (data as { subscriber?: Record<string, unknown> }).subscriber ?? data;
    const stats = (subscriber as { stats?: Record<string, unknown> }).stats ?? subscriber;
    const opens = stats["opened"] ?? null;
    if (typeof opens !== "number") return null;
    return { total_unique_opened: opens, total_clicked: null };
  } catch (err) {
    if (diag) {
      diag.transportError = isKitTransportError(err);
      diag.transient = isKitTransientError(err);
    }
    return null;
  }
}

/**
 * #7922 (alarme de continuidade do transporte Kit): falha de CONSULTA que não
 * é ausência do assinante. Conta: erro de rede (qualquer erro não-HTTP), e
 * TODO `KitApiError` exceto 404/422 — inclusive 400/401/403/409, não só
 * auth e 429/5xx. Escolha deliberada: qualquer desses impede a consulta de
 * TODOS os candidatos do mesmo jeito (key revogada, request malformado por
 * mudança de API), e nenhum é crônico de UMA pessoa. Não conta: 404 e lista
 * vazia na busca por e-mail (assinante saiu do Kit), 422, e a integridade de
 * dado da busca por e-mail sem match exato (#7373) — esses são crônicos por
 * assinante e não podem virar alarme de transporte.
 */
export function isKitTransportError(err: unknown): boolean {
  if (err instanceof KitApiError) return err.status !== 404 && err.status !== 422;
  if (err instanceof Error && err.message.startsWith("getKitSubscriberByEmail(")) return false;
  return true;
}

/**
 * #10616: subconjunto de `isKitTransportError` que vale RETENTAR mais tarde na
 * mesma rodada (`refreshKitCandidates`): 429, 5xx e erro de rede. 401/403/400
 * não passam com o tempo (chave revogada, request malformado) — retentá-los só
 * alongaria a rodada.
 */
export function isKitTransientError(err: unknown): boolean {
  if (!isKitTransportError(err)) return false;
  if (err instanceof KitApiError) return err.status === 429 || err.status >= 500;
  return true;
}

/**
 * Equivalente Kit de `fetchSubscriptionById` (refresh de status + stats antes
 * da decisão).
 *
 * ## Por que existe o caminho por E-MAIL (#7670)
 *
 * `subscription_id` é a chave do store, e a semântica dela MUDA conforme o
 * backend vigente na época em que a entrada nasceu: entradas criadas sob a
 * Beehiiv guardam `sub_c32a8dc4-...`, as criadas sob o Kit guardam o id
 * numérico. Nada no tipo distingue as duas.
 *
 * Com o backend em `kit` desde o #7599, `Number("sub_c32a8dc4-...")` é `NaN`
 * e este helper devolvia `null` na primeira linha — sem tentar nada, sem
 * sinal. Consequência medida em 08/09/2026: o e-mail 3 NUNCA disparou pra
 * ninguém (585 `skipped_sem_dados`, 19 `pending`, zero enviados), com 5
 * entradas já vencidas do D+10 e `email3_decided_at: null`. A decisão do
 * e-mail 3 depende de stats de abertura frescos; sem refresh, ela nunca
 * decide. E desde a decisão registrada na #7599 o e-mail 3 passou a ser o
 * PEDIDO DE APOIO — ou seja, a única conversão de receita do onboarding
 * estava atrás de um degrau que nunca disparou.
 *
 * O e-mail, que o store sempre guardou, é a chave estável entre os dois
 * mundos. `getKitSubscriberByEmail` já faz match EXATO e lança em
 * ambiguidade (#7373), então não há risco de refrescar o assinante errado.
 *
 * Devolve `resolvedKitId` quando a resolução veio pelo e-mail, para o caller
 * gravar em `kit_subscriber_id` e não repetir a busca toda rodada.
 */
export async function fetchSubscriptionByIdKit(
  config: KitConfig,
  subscriptionId: string,
  emailFallback?: string,
  /** #7922: preenchido quando o resultado é `null` POR erro de transporte
   *  (`isKitTransportError`) — `null` por "não encontrado" deixa `false`.
   *  #10620: `statsTransportError` = o status veio, mas a leitura de stats
   *  falhou por erro de consulta (o `stats: null` devolvido NÃO é falta de
   *  dado do assinante). #10616: `transient` = o erro que preencheu um dos
   *  dois campos é retentável mais tarde na rodada (`isKitTransientError`). */
  diag?: { transportError: boolean; statsTransportError?: boolean; transient?: boolean },
): Promise<{ status: string; stats: OpenStats | null; resolvedKitId?: number } | null> {
  if (diag) {
    diag.transportError = false;
    diag.statsTransportError = false;
    diag.transient = false;
  }
  const statsDiag: { transportError: boolean; transient?: boolean } = { transportError: false };
  const copyStatsDiag = () => {
    if (!diag) return;
    diag.statsTransportError = statsDiag.transportError;
    diag.transient = statsDiag.transportError && statsDiag.transient === true;
  };
  const id = Number(subscriptionId);
  if (Number.isFinite(id)) {
    try {
      const subscriber = await getKitSubscriberById(id, config);
      const stats = await fetchSubscriberStatsKit(id, config, statsDiag);
      copyStatsDiag();
      // #10610 item 4: `resolvedKitId` também no caminho numérico. Entrada
      // nascida no Kit guarda o id em `subscription_id` e nunca tinha
      // `kit_subscriber_id` gravado — o executor Kit monta o candidato com
      // `kit_subscriber_id`, e sem isto a excluía como `sem_kit_subscriber_id`.
      return { status: subscriber.state, stats, resolvedKitId: id };
    } catch (err) {
      // NÃO devolve `null` aqui quando há e-mail disponível (achado do review
      // da PR #7693, confiança 82): o id numérico pode ser um
      // `kit_subscriber_id` CACHEADO, que a docstring do campo já declara não
      // ser fonte de verdade. Se ele envelhecer — assinante removido e
      // recadastrado no Kit, por exemplo, que é um caso REAL observado em
      // 09/09/2026 — desistir aqui recria exatamente o loop permanente de
      // "refresh falhou" que este PR existe pra fechar, só que atrás de um
      // gatilho mais raro. O e-mail é a identidade estável da entrada; se o
      // id falhou, vale tentar por ele antes de desistir.
      if (!emailFallback) {
        if (diag) {
          diag.transportError = isKitTransportError(err);
          diag.transient = isKitTransientError(err);
        }
        return null;
      }
    }
  }

  // Chega aqui em dois casos: id não-numérico (entrada legada da Beehiiv) ou
  // id numérico que falhou e temos e-mail pra tentar.
  if (!emailFallback) return null;
  try {
    const subscriber = await getKitSubscriberByEmail(emailFallback, config);
    // Ausência real na busca por e-mail: o Kit respondeu (alcançável), então
    // não é erro de transporte mesmo que o id numérico antes tenha falhado.
    if (!subscriber) return null;
    const stats = await fetchSubscriberStatsKit(subscriber.id, config, statsDiag);
    copyStatsDiag();
    return { status: subscriber.state, stats, resolvedKitId: subscriber.id };
  } catch (err) {
    // `getKitSubscriberByEmail` LANÇA quando a API devolve assinantes mas
    // nenhum bate o e-mail exato (#7373) — nunca escolhe o primeiro. Isso é
    // integridade de dado, não blip de rede, e some se cair no mesmo
    // "refresh falhou" genérico (achado 2 do mesmo review). Distingue no log.
    process.stderr.write(
      maskForLog(`[onboarding] resolução por e-mail falhou para ${emailFallback}: ${err instanceof Error ? err.message : String(err)}\n`),
    );
    if (diag) {
      diag.transportError = isKitTransportError(err);
      diag.transient = isKitTransientError(err);
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// Executor Brevo
// ---------------------------------------------------------------------------

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * #6158: janela mínima antes de "agora" pra tornar o envio CANCELÁVEL.
 * Envio SEM `scheduledAt` sai imediato e recebe um messageId formato SMTP
 * (`...@smtp-relay.mailin.fr`) que o endpoint `DELETE /v3/smtp/email/{id}`
 * não aceita — já causou dano real (#6042, 585 e-mails indevidos
 * disparados, impossíveis de interromper). Com `scheduledAt`, a Brevo
 * devolve um `messageId`/`batchId` formato UUIDv4, que É cancelável. 60s é
 * o mínimo pedido pela issue — não confirmado ao vivo contra a API real
 * (ninguém pode executar este script pra validar, ver guard de publicação);
 * se a Brevo rejeitar por ser curto demais, o erro aparece via HTTP na
 * chamada normal (branch de catch em `main()`) — não é um caminho silencioso.
 */
export const TRANSACTIONAL_SCHEDULE_LEAD_MS = 60_000;

/** ISO 8601, `TRANSACTIONAL_SCHEDULE_LEAD_MS` à frente de `nowMs` (default: agora). */
export function computeMinScheduledAt(nowMs: number = Date.now()): string {
  return new Date(nowMs + TRANSACTIONAL_SCHEDULE_LEAD_MS).toISOString();
}

/**
 * Envio transacional real (POST /v3/smtp/email) — SEMPRE com `scheduledAt`
 * mínimo (#6158), nunca imediato. Retorna o `messageId`/`batchId` UUID
 * quando a Brevo devolve (formato cancelável — ver
 * `computeMinScheduledAt`/`TRANSACTIONAL_SCHEDULE_LEAD_MS` acima).
 */
export async function sendTransactionalEmail(opts: {
  apiKey: string;
  sender: { email: string; name: string };
  replyTo?: string;
  to: string;
  subject: string;
  htmlContent: string;
}): Promise<string | null> {
  const res = (await brevoPost(opts.apiKey, "/smtp/email", {
    sender: opts.sender,
    ...(opts.replyTo ? { replyTo: { email: opts.replyTo } } : {}),
    to: [{ email: opts.to }],
    subject: opts.subject,
    htmlContent: opts.htmlContent,
    textContent: stripHtml(opts.htmlContent),
    scheduledAt: computeMinScheduledAt(),
  })) as { messageId?: string; batchId?: string };
  return res?.messageId ?? res?.batchId ?? null;
}

/**
 * #6158: aplica o resultado de um envio transacional (email1/email2) numa
 * entry do store — função pura, extraída pra ser testável sem precisar
 * rodar `main()` inteiro (que faz chamadas de rede reais). O ID persistido
 * aqui é o que `runCancelPending` usa depois pra cancelar via DELETE.
 */
export function applySendResult(
  entry: OnboardingEntry,
  kind: "email1" | "email2",
  brevoId: string | null,
  isoNow: string,
): void {
  if (kind === "email1") {
    entry.email1_sent_at = isoNow;
    entry.email1_brevo_id = brevoId;
    // #9015: proveniência explícita — `brevoId` pode vir null (resposta sem
    // messageId/batchId) ou ser zerado depois por `--cancel-pending`; o dono
    // do e-mail 2 não pode depender dele.
    entry.email1_transport = "brevo";
  } else {
    entry.email2_sent_at = isoNow;
    entry.email2_brevo_id = brevoId;
  }
}

/**
 * #6158 (`--cancel-pending`): varre o store por entries com um id Brevo
 * ainda gravado (`email1_brevo_id`/`email2_brevo_id` != null) e tenta
 * cancelar via `DELETE /v3/smtp/email/{id}`. Sucesso limpa o id do store
 * (nada mais a cancelar); falha preserva o id (retry na próxima invocação —
 * mesma semântica "skip forever só em sucesso" já usada em
 * `verify-emails-mv.ts`, ver CLAUDE.md).
 *
 * Não distingue "ainda não saiu" de "já saiu" — a Brevo é quem sabe: um
 * DELETE tarde demais simplesmente falha (a API não deixa cancelar o que já
 * foi processado), e o resultado individual reporta isso sem abortar o lote.
 */
export interface CancelPendingResult {
  subscription_id: string;
  email: string;
  field: "email1_brevo_id" | "email2_brevo_id";
  id: string;
  ok: boolean;
  error?: string;
}

/** stdout do `--cancel-pending`: endereço mascarado, salvo `--show-emails` (#17274). */
export function formatCancelPendingOutput(results: CancelPendingResult[], argv?: readonly string[]): string {
  return JSON.stringify(
    { mode: "cancel-pending", attempted: results.length, cancelled: results.filter((r) => r.ok).length, results },
    (_k, v) => (typeof v === "string" ? maskForLog(v, argv) : v),
    2,
  );
}

export async function runCancelPending(opts: {
  apiKey: string;
  storePath: string;
}): Promise<CancelPendingResult[]> {
  const { store } = readStore(opts.storePath);
  const baseline = cloneStore(store);
  const results: CancelPendingResult[] = [];
  for (const entry of Object.values(store.entries)) {
    for (const field of ["email1_brevo_id", "email2_brevo_id"] as const) {
      const id = entry[field];
      if (!id) continue;
      try {
        await brevoDelete(opts.apiKey, `/smtp/email/${encodeURIComponent(id)}`);
        entry[field] = null;
        results.push({ subscription_id: entry.subscription_id, email: entry.email, field, id, ok: true });
      } catch (e) {
        results.push({
          subscription_id: entry.subscription_id,
          email: entry.email,
          field,
          id,
          ok: false,
          error: (e as Error).message,
        });
      }
    }
  }
  // #9151: mesmo lock do executor Kit + merge por delta (ver persistBrevoStore).
  persistBrevoStore(opts.storePath, baseline, store);
  return results;
}

/**
 * #9151: toda escrita do executor Brevo passa por aqui — sob
 * `withFileLock(${storePath}.lock)` (o mesmo do executor Kit), relendo o
 * disco e aplicando só o que ESTA rodada mudou em relação ao `baseline`
 * (snapshot do início). Antes era uma escrita do snapshot inteiro sem lock,
 * que apagava `kit_transport.lots` + `email{1,2}_sent_at` gravados por um
 * `--send` Kit concorrente → e-mail 1/2 duplicado no `--send` seguinte.
 */
export function persistBrevoStore(storePath: string, baseline: OnboardingStore, updated: OnboardingStore): void {
  let conflicts;
  try {
    conflicts = persistStoreDelta(storePath, baseline, updated);
  } catch (err) {
    // Review da PR #9181, achado 1: a gravação pode falhar DEPOIS dos envios
    // (lock timeout, store corrompido). Sem socorro, o que foi enviado some e
    // o próximo `--send` reenvia. Salva baseline+updated ao lado do store pra
    // reconciliação manual antes de relançar.
    const rescue = `${storePath}.pending-${Date.now()}.json`;
    try {
      writeFileSync(rescue, JSON.stringify({ baseline, updated }, null, 2) + "\n");
      process.stderr.write(`[onboarding] #9151: gravação do store FALHOU — rodada salva em ${rescue}; reconcilie antes do próximo --send\n`);
    } catch (e2) {
      process.stderr.write(`[onboarding] #9151: gravação do store FALHOU e o socorro também (${(e2 as Error).message})\n`);
    }
    throw err;
  }
  for (const c of conflicts) {
    process.stderr.write(
      `[onboarding] #9151: conflito de escrita concorrente em ${c.subscription_id}.${c.field} — ` +
        `outro processo mudou o campo durante esta rodada; valor desta rodada prevaleceu\n`,
    );
  }
}

/** Garante contato Brevo no cohort (cria/atualiza já adicionando à lista D+10). */
async function upsertContactInList(opts: { apiKey: string; email: string; listId: number }): Promise<void> {
  await brevoPost(opts.apiKey, "/contacts", {
    email: opts.email,
    updateEnabled: true,
    listIds: [opts.listId],
  });
}

/** Acha (ou cria) a lista Brevo dedicada ao cohort D+10 pelo nome configurado. */
export async function ensureD10List(opts: {
  apiKey: string;
  listName: string;
  folderId?: number;
  folderName?: string;
}): Promise<number> {
  const { status, body } = await brevoGet(opts.apiKey, `/contacts/lists?limit=50&offset=0`);
  if (status === 200) {
    const lists = (body as { lists?: { id: number; name: string }[] }).lists ?? [];
    const found = lists.find((l) => l.name === opts.listName);
    if (found) return assertBrevoListId(found.id, `GET /contacts/lists ("${opts.listName}")`);
  }
  // #10603: a Brevo recusa POST /contacts/lists sem `folderId` ("Folder id is missing").
  const folderId =
    opts.folderId ?? (await resolveOrCreateBrevoFolder(opts.apiKey, opts.folderName ?? "Onboarding"));
  const created = (await brevoPost(opts.apiKey, "/contacts/lists", { name: opts.listName, folderId })) as {
    id?: unknown;
  };
  // #10870: id ausente/inválido na resposta vira erro AQUI, nomeando a lista —
  // nunca segue adiante como `undefined` até a campanha.
  return assertBrevoListId(created?.id, `POST /contacts/lists ("${opts.listName}")`);
}

/**
 * #10870: valida um id de lista Brevo (inteiro positivo). Lança com a origem
 * do id quando não é — a falha de resolução do destinatário fica explícita em
 * vez de virar uma campanha sem lista.
 */
export function assertBrevoListId(id: unknown, origem: string): number {
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
    throw new Error(`e-mail 3: lista D+10 não resolvida — ${origem} devolveu id inválido (${JSON.stringify(id)})`);
  }
  return id;
}

/**
 * #10870: `recipients` do POST /emailCampaigns do e-mail 3. A Brevo exige
 * `listIds` (ou `segmentIds`) na CRIAÇÃO — `lists` é o nome do campo na
 * LEITURA (GET /emailCampaigns/{id}) e na criação é ignorado, gerando o 400
 * `Either the listIds or segmentIds are mandatory in recipients`.
 */
export function buildEmail3Recipients(listId: number): { listIds: number[] } {
  return { listIds: [assertBrevoListId(listId, "recipients do e-mail 3")] };
}

/**
 * #10629: nome da lista D+10 de UMA campanha. Leva data E hora (UTC, até o
 * segundo) da rodada, não só a data: `ensureD10List` reusa lista pelo nome, e
 * com o nome só por dia uma 2ª rodada `--send` no mesmo dia (reexecução após
 * falha, rodada manual) punha o cohort novo na lista do cohort anterior — a
 * campanha 2, mirando a lista inteira, reenviava o e-mail 3 ao cohort 1.
 * Premissa: duas rodadas `--send` no mesmo segundo não acontecem (a task é
 * diária e o store é gravado sob lock).
 */
export function d10ListNameFor(baseName: string | undefined, nowSec: number): string {
  const stamp = new Date(nowSec * 1000).toISOString().slice(0, 19).replace("T", " ");
  return `${baseName ?? "Onboarding D10 sem abertura"} ${stamp}`;
}

/**
 * Executa o ramo `email3_campaign` do lado Brevo: lista dedicada a ESTA
 * campanha → contatos do cohort → campanha agendada mirando só essa lista.
 * Marca as entradas como `campaign_created`. Lança em qualquer falha HTTP
 * (o chamador registra o streak/alarme do #10603).
 */
export async function scheduleEmail3Campaign(opts: {
  apiKey: string;
  cfg: Pick<OnboardingConfig, "d10_list_name" | "d10_folder_id" | "d10_folder_name" | "reply_to">;
  sender: { email: string; name: string };
  snippet: { assunto?: string | null; body: string };
  entries: OnboardingEntry[];
  nowSec: number;
  isoNow: string;
  /** #16427: chamado imediatamente antes do POST que cria/agenda a campanha. */
  beforeSend?: () => void;
}): Promise<{ campaignId: number; listId: number }> {
  const { apiKey, cfg, entries } = opts;
  // #10870: cohort vazio criaria lista vazia e uma campanha sem ninguém.
  if (entries.length === 0) throw new Error("e-mail 3: cohort vazio — nenhuma campanha criada");
  const listId = await ensureD10List({
    apiKey,
    listName: d10ListNameFor(cfg.d10_list_name, opts.nowSec),
    folderId: cfg.d10_folder_id,
    folderName: cfg.d10_folder_name,
  });
  for (const e of entries) {
    await upsertContactInList({ apiKey, email: e.email, listId });
  }
  const dateTag = new Date(opts.nowSec * 1000).toISOString().slice(0, 10);
  const payload = {
    name: `Onboarding D10 ${dateTag}`,
    subject: opts.snippet.assunto ?? "",
    sender: opts.sender,
    ...(cfg.reply_to ? { replyTo: cfg.reply_to } : {}),
    htmlContent: opts.snippet.body,
    recipients: buildEmail3Recipients(listId),
    // #10603: decisão do editor (20/10/2026) — e-mail 3 sai automático,
    // sem aprovação manual por lote. Mesmo lead mínimo do transacional.
    scheduledAt: computeMinScheduledAt(),
  };
  // Recusa local do payload antes da marca: não é envio sem confirmação.
  assertBrevoCampaignPayloadTemplateValid("/emailCampaigns", payload);
  opts.beforeSend?.();
  const campaign = (await brevoPost(apiKey, "/emailCampaigns", payload)) as { id: number };
  for (const e of entries) {
    e.email3_state = "campaign_created";
    e.email3_campaign_id = campaign.id;
    // #10623: prova de que esta campanha saiu AGENDADA (não rascunho pré-#10603).
    e.email3_scheduled_at = opts.isoNow;
    e.email3_decided_at = opts.isoNow;
  }
  return { campaignId: campaign.id, listId };
}

/**
 * #16427: o POST com certeza não foi aceito (erro anterior ao envio ou 4xx).
 * O resto (timeout, conexão caída, 5xx, corpo ilegível) é desconhecido.
 */
export function isCertainBrevoSendFailure(e: unknown): boolean {
  if (e instanceof BrevoRateLimitError) return e.status === 429;
  return isPreSendNetworkError(e) || /falhou \(4\d\d\)/.test((e as Error)?.message ?? "");
}

/**
 * Loop de envio Brevo. `persist` é chamado antes de cada POST (com a marca
 * `emailN_unconfirmed_at`) e depois de cada desfecho: um processo morto ou uma
 * resposta perdida nunca viram reenvio. Falha de `persist` aborta a rodada.
 */
export async function executeBrevoSends(opts: {
  actions: RunAction[];
  snippets: Record<1 | 2 | 3, { assunto?: string | null; body: string } | null>;
  apiKey: string;
  cfg: Parameters<typeof scheduleEmail3Campaign>[0]["cfg"]; sender: { email: string; name: string };
  nowSec: number;
  isoNow: string;
  notes: string[];
  persist: () => void;
  /** #16499 — registro de exclusão (LGPD); ausente ⇒ o de `data/lgpd/`. Lança se ilegível. */
  forgetGuard?: () => ForgetGuard;
}): Promise<{ email3Ok: boolean; email3Failed: string | null; unconfirmed: number }> {
  const { snippets, apiKey, cfg, sender, nowSec, isoNow, notes, persist } = opts;
  let email3Ok = false;
  let email3Failed: string | null = null;
  let unconfirmed = 0;
  let forgetRegistry: ForgetGuard | undefined;
  for (const action of opts.actions) {
    let targets = action.kind === "email3_campaign" ? action.entries : [action.entry];
    const step = action.kind === "email3_campaign" ? "email3" : action.kind;
    const snip = snippets[step === "email1" ? 1 : step === "email2" ? 2 : 3];
    if (!snip) continue;
    // #16499: consultado antes de qualquer envio. Registro ilegível lança e a rodada para.
    const guard = (forgetRegistry ??= (opts.forgetGuard ?? loadForgetGuard)());
    const forgotten = targets.filter((e) => guard.isForgotten(e.email));
    if (forgotten.length > 0) {
      // E-mails 1 e 2 não têm estado terminal próprio: ficam pendentes e são pulados a cada rodada.
      if (action.kind === "email3_campaign") {
        for (const e of forgotten) {
          e.email3_state = "skipped_inactive";
          e.email3_decided_at = isoNow;
        }
      }
      notes.push(`${forgotten.length} pulado(s) por LGPD no ${step.replace("email", "e-mail ")}`);
      targets = targets.filter((e) => !forgotten.includes(e));
      if (targets.length === 0) continue;
    }
    const clearMark = (): void => {
      for (const e of targets) e[`${step}_unconfirmed_at`] = null;
    };
    let attempted = false;
    let persistError: unknown = null;
    const beforeSend = (): void => {
      for (const e of targets) e[`${step}_unconfirmed_at`] = isoNow;
      try {
        persist();
      } catch (e) {
        // Nada saiu: tira a marca e aborta a rodada.
        persistError = e;
        clearMark();
        throw e;
      }
      attempted = true;
    };
    let failure: unknown = null;
    if (action.kind !== "email3_campaign") beforeSend();
    try {
      if (action.kind !== "email3_campaign") {
        const brevoId = await sendTransactionalEmail({
          apiKey,
          sender,
          replyTo: cfg.reply_to,
          to: action.entry.email,
          subject: snip.assunto ?? "",
          htmlContent: snip.body,
        });
        clearMark();
        applySendResult(action.entry, action.kind, brevoId, isoNow);
        process.stderr.write(maskForLog(`[onboarding] ${action.kind} → ${action.entry.email}${brevoId ? ` (${brevoId})` : ""}\n`));
      } else {
        // #10603 (review) + #10629: UMA lista por CAMPANHA (data+hora da
        // rodada). Lista reusada acumula membros e a campanha nova alcançaria
        // os cohorts anteriores — ver `d10ListNameFor`.
        const { campaignId, listId } = await scheduleEmail3Campaign({
          apiKey,
          cfg,
          sender,
          snippet: snip,
          entries: targets,
          nowSec,
          isoNow,
          beforeSend,
        });
        clearMark();
        process.stderr.write(
          `[onboarding] email3 CAMPANHA AGENDADA id=${campaignId} lista=${listId} cohort=${targets.length}\n`,
        );
        notes.push(`campanha ${campaignId} agendada (lista ${listId}) — envio automático (#10603)`);
        email3Ok = true;
      }
    } catch (e) {
      failure = e;
    }
    if (persistError !== null) throw persistError;
    if (failure !== null) {
      const msg = (failure as Error).message;
      // Antes do POST (lista/contatos do e-mail 3) nada foi enviado.
      const unknown = attempted && !isCertainBrevoSendFailure(failure);
      if (!unknown && attempted) clearMark();
      else if (unknown) unconfirmed += targets.length;
      const nota = `erro em ${action.kind}: ${msg}${unknown ? " — SEM CONFIRMAÇÃO: pode ter saído, não será reenviado" : ""}`;
      process.stderr.write(`[onboarding] ERRO executando ${action.kind}: ${nota}\n`);
      notes.push(nota);
      if (action.kind === "email3_campaign") email3Failed = msg;
    }
    // Fora do try: falha de gravação aborta antes do próximo envio.
    if (attempted) persist();
  }
  return { email3Ok, email3Failed, unconfirmed };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

interface CliArgs {
  send: boolean;
  storePath?: string;
  snippetsDir?: string;
  /** Override de teste — path absoluto pro platform.config.json (default: raiz do repo). */
  configPath?: string;
  /** Override de teste — path absoluto pra raiz de onde `.env` é carregado (default: raiz real do repo, ver env-loader.ts). #5966. */
  envRoot?: string;
  skip: Set<"email1" | "email2" | "email3">;
  /** #6158: modo dedicado — cancela via DELETE tudo que o store ainda tem como pendente, e sai. Não faz detecção nem envio nessa invocação. */
  cancelPending: boolean;
  /**
   * #7674 — modo DIRIGIDO: lista explícita de e-mails a semear no store,
   * de `--emails` e/ou `--emails-file`. Presente ⇒ a rodada NÃO detecta e
   * NÃO envia; só escreve entradas (ver `scripts/lib/onboarding-seed.ts`).
   */
  seedEmails?: string[];
  /** #7674 — ISO; marca `email1_sent_at` sem enviar (coorte que já recebeu o e-mail 1 por outro canal, #7675). */
  seedEmail1SentAt?: string;
  /** #7674 — rótulo de origem gravado em `seeded_by`. Obrigatório no modo dirigido. */
  seededBy?: string;
}

/** Resumo JSON impresso no fim da rodada (stdout — consumível por alarmes/logs). */
interface RunSummary {
  mode: "SEND" | "dry-run";
  now: string;
  detected_new: number;
  actions: ({ kind: "email1" | "email2"; email: string } | { kind: "email3_campaign"; cohort: string[] })[];
  skips: { etapa: string; motivo: string; detalhe?: string }[];
  notes: string[];
}

/** stdout vai para o log da task: endereço mascarado (#16392). */
function printSummary(summary: RunSummary): void {
  console.log(JSON.stringify(summary, (_k, v) => (typeof v === "string" ? maskForLog(v) : v), 2));
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { send: false, skip: new Set(), cancelPending: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--send") args.send = true;
    else if (a === "--cancel-pending") args.cancelPending = true;
    else if (a === "--store") args.storePath = argv[++i];
    else if (a === "--snippets-dir") args.snippetsDir = argv[++i];
    else if (a === "--config") args.configPath = argv[++i];
    else if (a === "--env-root") args.envRoot = argv[++i];
    else if (a === "--emails") (args.seedEmails ??= []).push(...argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    else if (a === "--emails-file") {
      const p = argv[++i];
      if (!existsSync(p)) {
        process.stderr.write(`[onboarding] --emails-file não encontrado: ${p}\n`);
        throw new CliExit(2);
      }
      // Uma linha por e-mail; `#` inicia comentário para o operador anotar a
      // origem da lista. O `#` só conta como comentário no INÍCIO da linha ou
      // depois de espaço — `#` é caractere válido em local-part (RFC 5322), e
      // um `/#.*$/` cru truncaria `user#tag@x.com` para `user`, perdendo o
      // domínio inteiro (achado do review da PR #7683).
      const linhas = readFileSync(p, "utf8")
        .split(/\r?\n/)
        .map((l) => l.replace(/(^|\s)#.*$/, "").trim())
        .filter(Boolean);
      (args.seedEmails ??= []).push(...linhas);
    } else if (a === "--seed-email1-sent-at") args.seedEmail1SentAt = argv[++i];
    else if (a === "--seeded-by") args.seededBy = argv[++i];
    else if (a === "--skip-email1") args.skip.add("email1");
    else if (a === "--skip-email2") args.skip.add("email2");
    else if (a === "--skip-email3") args.skip.add("email3");
    else if (a === "--show-emails") continue; // lida por maskForLog (#16392)
    else {
      process.stderr.write(`[onboarding] flag desconhecida: ${a}\n`);
      throw new CliExit(2);
    }
  }
  return args;
}

function loadSnippets(dirAbs: string): { 1: ReturnType<typeof parseOnboardingSnippet>; 2: ReturnType<typeof parseOnboardingSnippet>; 3: ReturnType<typeof parseOnboardingSnippet> } {
  // #12542: vídeo mais assistido medido pela task semanal (fail-soft: sem
  // registro, o parse usa o último valor conhecido).
  const topVideo = readTopVideoRecord(resolve(ROOT, TOP_VIDEO_RECORD_RELPATH));
  const load = (n: 1 | 2 | 3) => {
    const p = resolve(dirAbs, `onboarding-${n}.md`);
    if (!existsSync(p)) return null;
    return parseOnboardingSnippet(readFileSync(p, "utf8"), n, topVideo);
  };
  return { 1: load(1), 2: load(2), 3: load(3) };
}

async function main(): Promise<number | void> {
  const args = parseArgs(process.argv.slice(2));
  // #5966: `--env-root` precisa ser resolvido ANTES do loadProjectEnv() pra
  // valer — parseArgs() não lê env, então essa reordenação é segura.
  loadProjectEnv(args.envRoot);
  const cfg = loadOnboardingConfig(args.configPath);
  const apiKeyEnv = cfg.api_key_env ?? "BREVO_DIARIA_API_KEY";
  const brevoKey = process.env[apiKeyEnv];

  // --- #6176 (self-review Finding 1 do #6158): `--cancel-pending` roda ANTES
  // do kill switch (`onboarding.enabled: false`) e do check de
  // `resolveBeehiivConfig()` — cancelar não detecta assinante nem chama a
  // Beehiiv, então nenhum dos dois é estritamente necessário. Travar
  // `--cancel-pending` atrás do kill switch é o oposto do desejado numa
  // emergência: é justamente quando alguém pausa a automação por causa de um
  // incidente (#6042/#6043) que precisa poder cancelar o que já está na
  // fila. Único requisito real deste modo: a credencial Brevo (usada pelo
  // DELETE). ---
  if (args.cancelPending) {
    if (!brevoKey) {
      process.stderr.write(`[onboarding] ${apiKeyEnv} ausente no env.\n`);
      return 2;
    }
    const storePath = args.storePath ?? resolve(ROOT, cfg.store_path ?? DEFAULT_STORE_PATH);
    const results = await runCancelPending({ apiKey: brevoKey, storePath });
    console.log(formatCancelPendingOutput(results));
    return;
  }

  // --- Kill switch (#5957) — ANTES de qualquer chamada externa, mesmo padrão
  // do guard `data/clarice-novos-enabled.json` em `clarice-novos-run.ts`.
  // Não se aplica a `--cancel-pending` (tratado acima, antes deste ponto). ---
  if (cfg.enabled === false) {
    process.stdout.write(
      "[onboarding] ⏸️  automação PAUSADA (platform.config.json → onboarding.enabled: false) — " +
        "nenhuma chamada Beehiiv/Brevo feita.\n",
    );
    return;
  }

  const nowSec = Math.floor(Date.now() / 1000);

  // #7599: backend de DETECÇÃO segue `publishing.newsletter.subscriber_backend`
  // (mesma chave já usada por `count-subscriptions-by-utm.ts`/Studio) — o
  // cadastro migrou pra Kit em 04/09/2026 (#7388) e a detecção lendo a
  // Beehiiv ficava mirando uma base zerada, saindo "verde" sem detectar
  // ninguém.
  const configPathAbs = args.configPath ?? resolve(ROOT, "platform.config.json");
  const backend: NewsletterSubscriberBackend = resolveNewsletterSubscriberBackend(configPathAbs);

  // #7674: o modo dirigido resolve assinante por e-mail contra a API do Kit,
  // então recusa qualquer outro backend. Fica ANTES da resolução de
  // credencial de propósito: no caminho Beehiiv o script morreria primeiro
  // com "BEEHIIV_API_KEY não definida", que manda o operador procurar uma
  // credencial quando o problema real é o backend estar errado pra este modo.
  if (args.seedEmails && args.seedEmails.length > 0 && backend !== "kit") {
    process.stderr.write(
      `[onboarding] modo dirigido exige backend de assinante "kit" (atual: "${backend}") — a resolução por e-mail é da API do Kit.\n`,
    );
    return 2;
  }

  let beeCfg: { ok: true; config: BeehiivConfig } | null = null;
  let kitCfg: KitConfig | null = null;
  if (backend === "kit") {
    const kitResult = resolveKitConfig();
    if (!kitResult.ok) {
      process.stderr.write(`[onboarding] ${kitResult.reason}\n`);
      return 2;
    }
    kitCfg = kitResult.config;
  } else {
    const beeResult = resolveBeehiivConfig();
    if (!beeResult.ok) {
      process.stderr.write(`[onboarding] ${beeResult.reason}\n`);
      return 2;
    }
    beeCfg = beeResult;
  }
  if (!brevoKey) {
    process.stderr.write(`[onboarding] ${apiKeyEnv} ausente no env.\n`);
    return 2;
  }

  const storePath = args.storePath ?? resolve(ROOT, cfg.store_path ?? DEFAULT_STORE_PATH);

  const snippetsDirAbs = resolve(ROOT, args.snippetsDir ?? cfg.snippets_dir ?? "data/snippets");
  const snippets = loadSnippets(snippetsDirAbs);

  const { store } = readStore(storePath);
  // #9151: baseline pra persistir só o delta desta rodada (persistBrevoStore).
  const baseline = cloneStore(store);

  const summary: RunSummary = {
    mode: args.send ? "SEND" : "dry-run",
    now: new Date(nowSec * 1000).toISOString(),
    detected_new: 0,
    actions: [],
    skips: [],
    notes: [],
  };

  // --- #7674: MODO DIRIGIDO (semeadura) -------------------------------------
  // Vem ANTES do bootstrap e da troca de backend de propósito: as duas
  // coortes que este modo existe pra recuperar (#7665, #7675) só ficaram
  // órfãs PORQUE o cursor foi remarcado à frente delas. Se a semeadura
  // caísse depois desses early-returns, ela seria inalcançável justamente
  // no estado em que é necessária.
  //
  // Não detecta e não envia: escreve entradas e sai. O envio continua sendo
  // do caminho normal, que já tem todos os guards (#6043).
  if (args.seedEmails && args.seedEmails.length > 0) {
    // O guard de backend já rodou lá em cima, antes da resolução de
    // credencial — aqui `backend === "kit"` e `kitCfg` está preenchido.
    const kitSubs = await listAllKitSubscribers(kitCfg!, { status: "all" });
    const kitByEmail = new Map<string, SeedKitSubscriber>();
    for (const s of kitSubs) {
      kitByEmail.set(s.email_address.toLowerCase(), {
        id: s.id,
        email: s.email_address,
        state: s.state,
        created_at: s.created_at,
      });
    }
    const existingByEmail = new Map<string, SeedExistingEntry>();
    const existingById = new Map<string, SeedExistingEntry>();
    for (const [chave, e] of Object.entries(store.entries)) {
      const resumo: SeedExistingEntry = {
        subscription_id: e.subscription_id,
        email: e.email,
        email1_sent_at: e.email1_sent_at,
      };
      existingByEmail.set(e.email.toLowerCase(), resumo);
      // Indexa pela CHAVE do mapa, não por `e.subscription_id`: são iguais
      // no caminho normal, mas é a chave que o write vai sobrescrever.
      existingById.set(chave, resumo);
    }

    const plan = planSeed({
      emails: args.seedEmails,
      kitByEmail,
      existingByEmail,
      existingById,
      seedEmail1SentAt: args.seedEmail1SentAt ?? null,
      seededBy: args.seededBy ?? "",
    });
    process.stdout.write(`${renderSeedPlan(plan, { send: args.send, seededBy: args.seededBy ?? "" })}\n`);
    if (!plan.ok) return 1;

    if (args.send) {
      for (const p of plan.entries) {
        store.entries[p.key] = {
          subscription_id: p.subscription_id,
          email: p.email,
          status_detectado: p.status_detectado,
          created_at: p.created_at,
          detected_at: new Date(nowSec * 1000).toISOString(),
          email1_sent_at: p.email1_sent_at,
          email1_brevo_id: null,
          email2_sent_at: null,
          email2_brevo_id: null,
          email3_state: "pending",
          email3_campaign_id: null,
          email3_decided_at: null,
          seeded_by: p.seeded_by,
          // #9015: seed é continuação da escada Brevo — o e-mail 2 é dela.
          email1_transport: "brevo",
        };
      }
      persistBrevoStore(storePath, baseline, store);
      summary.notes.push(`#7674 modo dirigido: ${plan.entries.length} entrada(s) semeada(s), origem ${args.seededBy}`);
    } else {
      summary.notes.push(`#7674 modo dirigido (dry-run): ${plan.entries.length} entrada(s) seriam semeada(s) — nada escrito`);
    }
    printSummary(summary);
    return;
  }

  // --- BOOTSTRAP: primeira execução marca cursor e NÃO onboarda a base existente ---
  if (store.last_detection_cursor == null) {
    store.last_detection_cursor = nowSec;
    store.last_detection_backend = backend;
    if (args.send) {
      persistBrevoStore(storePath, baseline, store);
      summary.notes.push("bootstrap: cursor marcado em now; nenhuma entrada adicionada (base existente não recebe onboarding retroativo)");
      printSummary(summary);
      return;
    }
    summary.notes.push("bootstrap pendente: 1ª execução com --send marcará o cursor em now (base existente fora do escopo)");
    printSummary(summary);
    return;
  }

  // --- #7599: troca de backend de detecção — cursor NUNCA é reusado sob a
  // fonte nova (Beehiiv `created` epoch vs. Kit `created_at` ISO convertido
  // não são garantidamente comparáveis). Re-bootstrapa exatamente como a
  // 1ª execução: cursor em now, zero entradas retroativas — mesma
  // disciplina que evitou repetir o #6043. ---
  if (shouldResetCursorForBackendSwitch(store.last_detection_backend, backend)) {
    const backendAnterior = store.last_detection_backend;
    // #7665 (residual): contar cadastros na janela entre cursor antigo e now
    // (decisão do editor: REPORTAR — nunca executa reinscrição automática).
    //
    // Só quando houve troca REAL de backend (`backendAnterior` conhecido e
    // diferente). `shouldResetCursorForBackendSwitch` também dispara com o
    // campo AUSENTE (null/undefined ⇒ desconhecido, #7599), e ali contar
    // seria errado por duas razões: não existe "janela entre cursor antigo e
    // bootstrap" quando nunca houve backend registrado, e o cursor legado
    // pode ser antigo o bastante pra fazer o fetch paginar a base INTEIRA —
    // custo de API real por um número que não significa nada. Isso também é
    // o que preserva o invariante do #7599 ("re-bootstrap por campo ausente
    // não chama o Kit"), que não é sobre reenvio e sim sobre não gastar
    // chamada num caminho que não tem o que reportar.
    const houveTrocaReal = backendAnterior === "beehiiv" || backendAnterior === "kit";
    let gapCount = 0;
    try {
      if (!houveTrocaReal) {
        gapCount = 0;
      } else {
        const gapFetch = backend === "kit"
          ? await fetchSubscriptionsSinceKit(kitCfg!, store.last_detection_cursor)
          : await fetchSubscriptionsSince(beeCfg!.config.publicationId, beeCfg!.config.apiKey, store.last_detection_cursor);
        gapCount = gapFetch.length;
      }
    } catch (err) {
      // O relato degrada pra "não foi possível contar" (a nota já diz isso
      // ao editor), mas o MOTIVO ia embora com o `catch (_)` mudo — e é ele
      // que distingue "backend fora do ar nesta rodada" de "auth quebrada,
      // vai falhar em toda rodada daqui pra frente".
      gapCount = BOOTSTRAP_GAP_COUNT_UNKNOWN;
      process.stderr.write(
        `[onboarding-welcome-run] #7665: falha ao contar a coorte órfã do bootstrap ` +
          `(${backendAnterior} → ${backend}): ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
    store.last_detection_cursor = nowSec;
    store.last_detection_backend = backend;
    const nota = buildBackendSwitchNote(backendAnterior, backend, gapCount, houveTrocaReal);
    if (args.send) {
      persistBrevoStore(storePath, baseline, store);
      summary.notes.push(nota);
      printSummary(summary);
      return;
    }
    summary.notes.push(`${nota} — pendente, só grava com --send`);
    printSummary(summary);
    return;
  }
  store.last_detection_backend = backend;

  // --- 1. Detecção ---
  const fetched =
    backend === "kit"
      ? await fetchSubscriptionsSinceKit(kitCfg!, store.last_detection_cursor)
      : await fetchSubscriptionsSince(beeCfg!.config.publicationId, beeCfg!.config.apiKey, store.last_detection_cursor);
  const knownIds = new Set(Object.keys(store.entries));
  const { novos } = classifyNewSubscribers(fetched, knownIds);
  summary.detected_new = novos.length;

  // #7599 item 4: alarme de detecção zerada — atualiza o streak em memória;
  // só persiste (junto do resto do store) quando a rodada é `--send` real.
  store.consecutive_zero_detections = updateZeroDetectionStreak(
    store.consecutive_zero_detections ?? 0,
    summary.detected_new,
  );
  // #7665: carimba QUANDO a streak foi atualizada. É o que permite ao alarme
  // de continuidade distinguir "rodou e detectou zero" de "parou de rodar" —
  // sem isso a streak congela quando o run morre, e congelada abaixo do
  // limiar o alarme diria `ok` indefinidamente (achado P1 do review da
  // PR #7805).
  store.last_zero_detection_run_at = new Date().toISOString();
  const alarm = zeroDetectionAlarm(store.consecutive_zero_detections);
  if (alarm) {
    summary.notes.push(alarm);
    process.stderr.write(`[onboarding] ${alarm}\n`);
  }

  const detectedAt = new Date(nowSec * 1000).toISOString();
  for (const s of novos) {
    const entry: OnboardingEntry = {
      subscription_id: s.id,
      email: s.email,
      status_detectado: s.status,
      created_at: s.created,
      detected_at: detectedAt,
      email1_sent_at: null,
      email1_brevo_id: null,
      email2_sent_at: null,
      email2_brevo_id: null,
      email3_state: "pending",
      email3_campaign_id: null,
      email3_decided_at: null,
    };
    store.entries[s.id] = entry;
  }

  // Cursor avança pro maior `created` visto (mesmo sem novos, mantém janela limpa).
  const maxCreated = fetched.reduce((m, s) => Math.max(m, s.created ?? 0), store.last_detection_cursor);
  if (maxCreated > store.last_detection_cursor) store.last_detection_cursor = maxCreated;

  // --- 2. Refresh de status/stats pros candidatos ---
  const email2Days = cfg.email2_days ?? 3;
  const email3Days = cfg.email3_days ?? 10;
  const graceDays = cfg.email3_grace_days ?? 10;

  // #7922 residual: filtro extraído para `selectCandidatesNeedingRefresh`
  // (onboarding-state.ts) — mesmo critério, agora reusável pelo executor de
  // transporte Kit sem duplicar a lógica. Comportamento preservado, exceto o #17275 (ver
  // docstring da função extraída para o racional original do #7741).
  // #10677: espelho do filtro do executor Kit (fix P2 da PR #10607) — só
  // refresca entrada cujo próximo passo é da BREVO. As do transporte Kit são
  // refrescadas pelo executor Kit e aqui seriam descartadas depois
  // (`kit_transport_ativo` / `ownsEmail3` falso); consultá-las gastava o balde
  // de rate limit do Kit logo antes do passo `kit`.
  const kitTransportEnabled = cfg.kit_transport?.enabled === true;
  const candidates = selectCandidatesNeedingRefresh(Object.values(store.entries), nowSec, email2Days, email3Days).filter(
    (e) => refreshOwnerFor(e, kitTransportEnabled) === "brevo",
  );
  const statsById: Record<string, OpenStats | null> = {};
  /** #7670: entradas cujo refresh falhou E que estão vencidas no e-mail 3 —
   *  pra essas o fallback "usa o estado do store" NÃO resolve nada, porque a
   *  decisão do e-mail 3 depende de stats de abertura que o store não guarda.
   *  Contadas à parte pra virarem aviso explícito no sumário. */
  const refreshFalhouEmail3: string[] = [];
  /** #10620: entradas cujos stats não foram LIDOS nesta rodada (refresh
   *  falho, ou erro de consulta só na leitura de stats) — `buildRunPlan`
   *  nunca as marca `skipped_sem_dados`; ficam pendentes pra próxima rodada. */
  const statsUnavailableIds = new Set<string>();
  for (const e of candidates) {
    const kitDiag = { transportError: false, statsTransportError: false };
    const fresh =
      backend === "kit"
        ? await fetchSubscriptionByIdKit(
            kitCfg!,
            // #7670: id do Kit já resolvido numa rodada anterior entra pelo
            // caminho numérico direto, sem repetir o lookup por e-mail.
            e.kit_subscriber_id != null ? String(e.kit_subscriber_id) : e.subscription_id,
            e.email,
            kitDiag,
          )
        : await fetchSubscriptionById(beeCfg!.config.publicationId, beeCfg!.config.apiKey, e.subscription_id);
    // Kit: só erro de CONSULTA (404/"saiu do Kit" é ausência real e pode virar
    // terminal). Beehiiv (legado, sem diagnóstico): qualquer `null`.
    const consultaFalhou =
      backend === "kit" ? (fresh == null && kitDiag.transportError) || kitDiag.statsTransportError : fresh == null;
    if (consultaFalhou) statsUnavailableIds.add(e.subscription_id);
    if (fresh) {
      e.status_detectado = fresh.status ?? e.status_detectado;
      statsById[e.subscription_id] = fresh.stats ?? null;
      // #7670: id do Kit resolvido pelo e-mail (entrada legada da Beehiiv) —
      // grava pra não repetir a busca em toda rodada. NÃO mexe em
      // `subscription_id` nem na chave do mapa: rekeyar o store é migração,
      // não efeito colateral de um refresh.
      const resolvido = "resolvedKitId" in fresh ? fresh.resolvedKitId : undefined;
      if (backend === "kit" && typeof resolvido === "number") {
        e.kit_subscriber_id = resolvido;
      }
    } else {
      const vencidoNoEmail3 =
        e.email3_state === "pending" && e.created_at != null && nowSec >= e.created_at + email3Days * 86_400;
      if (vencidoNoEmail3) refreshFalhouEmail3.push(e.email);
      process.stderr.write(`[onboarding] refresh falhou pra ${e.subscription_id} — usando estado do store\n`);
    }
  }

  // #7670: para status, "usa o estado do store" é degradação aceitável. Para
  // o e-mail 3 NÃO é: a elegibilidade depende de aberturas, que o store não
  // guarda, então a entrada fica `pending` para sempre e ninguém recebe — foi
  // exatamente assim que o e-mail 3 nunca disparou pra ninguém até 08/09/2026,
  // com o run saindo exit 0 e um `stderr.write` solto no meio do log.
  if (refreshFalhouEmail3.length > 0) {
    const aviso =
      `#7670: ${refreshFalhouEmail3.length} entrada(s) VENCIDA(S) no e-mail 3 ficaram sem stats frescos ` +
      `(refresh falhou) — a decisão do e-mail 3 não roda pra elas: ${refreshFalhouEmail3.join(", ")}`;
    summary.notes.push(aviso);
    process.stderr.write(maskForLog(`[onboarding] ${aviso}\n`));
  }

  // --- 3. Plano ---
  // #8966: guard de mútua-exclusão Brevo x Kit (#7922 §2.4) — com o kill
  // switch do transporte Kit ligado, candidato NOVO de e-mail 1/2 é sempre
  // do Kit; a Brevo só termina escadas que já começaram nela. Ver docstring
  // de `filterBrevoPlanForKitCutover` (onboarding-state.ts). #8979: o guard
  // de lote Kit existente dentro dela roda mesmo com o switch desligado
  // (rollback) — por isso `kitLots` do store é sempre passado, não só
  // quando `kitTransportEnabled`.
  const kitLots = Object.values(store.kit_transport?.lots ?? {});
  const plan = filterBrevoPlanForKitCutover(
    buildRunPlan({
      entries: Object.values(store.entries),
      statsById,
      nowSec,
      email2Days,
      email3Days,
      email3GraceDays: graceDays,
      snippets: {
        1: args.skip.has("email1") ? null : snippets[1],
        2: args.skip.has("email2") ? null : snippets[2],
        3: args.skip.has("email3") ? null : snippets[3],
      },
      // #7922: o e-mail 3 de entrada do Kit é decidido SÓ pelo executor Kit —
      // a Brevo nem avalia a elegibilidade nem grava skipped_* nela.
      ownsEmail3: (e) => ownerTransportFor(e, "email3", kitTransportEnabled) === "brevo",
      statsUnavailable: (e) => statsUnavailableIds.has(e.subscription_id),
    }),
    kitTransportEnabled,
    kitLots,
  );

  summary.actions = plan.actions.map((a) =>
    a.kind === "email3_campaign"
      ? { kind: a.kind, cohort: a.entries.map((e) => e.email) }
      : { kind: a.kind, email: a.entry.email },
  );
  summary.skips = plan.skips.map((s) => ({ etapa: s.etapa, motivo: s.motivo, detalhe: s.detalhe }));

  if (!args.send) {
    printSummary(summary);
    return;
  }

  // --- 4. Execução (só com --send) ---
  const sender = { email: cfg.sender_email ?? "", name: cfg.sender_name ?? "diar.ia.br" };
  if (!sender.email) {
    process.stderr.write(`[onboarding] platform.config.json sem onboarding.sender_email — abortando antes de qualquer envio.\n`);
    return 2;
  }
  const isoNow = new Date(nowSec * 1000).toISOString();

  // #9151 (review da PR #9181): relê o disco sob o lock antes de enviar —
  // descarta o que o Kit gravou durante a rodada e falha antes de enviar se
  // o lock estiver preso ou o store corrompido.
  const execPlan = dropActionsCoveredOnDisk(plan, readStoreUnderLock(storePath));
  summary.skips = execPlan.skips.map((s) => ({ etapa: s.etapa, motivo: s.motivo, detalhe: s.detalhe }));

  // #16427: grava a cada envio (e antes dele, a marca de "sem confirmação").
  let savedBaseline = baseline;
  const persist = (): void => {
    stripForeignEmail3Delta(savedBaseline, store, (e) => ownerTransportFor(e, "email3", kitTransportEnabled) !== "brevo");
    persistBrevoStore(storePath, savedBaseline, store);
    savedBaseline = cloneStore(store);
  };
  const { email3Ok, email3Failed, unconfirmed } = await executeBrevoSends({
    actions: execPlan.actions as RunAction[],
    snippets,
    apiKey: brevoKey,
    cfg, sender,
    nowSec,
    isoNow,
    notes: summary.notes,
    persist,
  });
  const semConfirmacao = Object.values(store.entries).filter(
    (e) => e.email1_unconfirmed_at || e.email2_unconfirmed_at || e.email3_unconfirmed_at,
  ).length;
  if (semConfirmacao > 0) {
    const aviso =
      `#16427: ${semConfirmacao} entrada(s) com envio SEM CONFIRMAÇÃO — não serão reenviadas. Conferir na Brevo e ` +
      "resolver os campos emailN_unconfirmed_at no store (ver os skips envio_nao_confirmado).";
    summary.notes.push(aviso);
    process.stderr.write(`[onboarding] ${aviso}\n`);
  }

  // #10603: streak de falha do e-mail 3 — atualiza em rodada que tentou.
  // #10678: rodada SEM tentativa zera o streak quando não sobra e-mail 3 da
  // Brevo alcançável (escadas esgotadas depois do flip pro Kit) — senão ele
  // congelava em ≥2 e a issue do `EMAIL3_CHECK` nunca fechava. Com e-mail 3
  // Brevo ainda pendente, mantém: a próxima tentativa decide.
  const prevEmail3Streak = store.consecutive_email3_failures ?? 0;
  const email3Outcome = email3Failed != null ? "failed" : email3Ok ? "ok" : "no_attempt";
  if (email3Outcome !== "no_attempt") {
    store.consecutive_email3_failures = nextEmail3FailureStreak(prevEmail3Streak, email3Outcome, true);
    store.last_email3_error = email3Failed;
    const email3Alarm = email3FailureAlarm(store.consecutive_email3_failures, email3Failed);
    if (email3Alarm) {
      summary.notes.push(email3Alarm);
      process.stderr.write(`[onboarding] ${email3Alarm}\n`);
    }
  } else if (prevEmail3Streak > 0) {
    const stillPossible = hasReachableBrevoEmail3(Object.values(store.entries), kitTransportEnabled);
    const next = nextEmail3FailureStreak(prevEmail3Streak, "no_attempt", stillPossible);
    if (next !== prevEmail3Streak) {
      store.consecutive_email3_failures = next;
      store.last_email3_error = null;
      summary.notes.push(
        `streak de falha do e-mail 3 zerado (${prevEmail3Streak} → 0): nenhum e-mail 3 da Brevo pendente — sem tentativa possível (#10678)`,
      );
    }
  }

  // --- 5. Persistência ---
  // #7922: a rodada Brevo nunca sobrescreve o estado do e-mail 3 de entrada
  // do Kit — nem num conflito com um `campaign_created` que o Kit gravou.
  persist();
  printSummary(summary);
  // #16427: exit != 0 na rodada em que um envio ficou sem confirmação.
  return unconfirmed > 0 ? 1 : undefined;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "onboarding-welcome-run.ts", ["send"])) process.exitCode = 2; // #17730 (sem process.exit: #9911)
// #6158: guard de import — testes unitários novos importam `sendTransactionalEmail`/
// `applySendResult`/`runCancelPending` diretamente deste módulo (pra mockar
// `fetch` em vez de spawnar subprocesso); sem este guard, `main()` disparava
// no próprio `import` do teste (achado ao vivo escrevendo os testes desta
// issue — falhava tentando ler credenciais Beehiiv/Brevo do ambiente real).
//
// #9911: main() devolve o código (2 uso/config/credencial, 1 plano de
// semeadura inválido) e `parseArgs` lança `CliExit(2)`; runCli grava
// process.exitCode — process.exit() depois do fetch Brevo/Kit sai 127 no
// Windows.
else if (isMainModule(import.meta.url)) {
  runCli(main, {
    onError: (e) => process.stderr.write(`[onboarding] fatal: ${(e as Error).stack ?? e}\n`),
  });
}
