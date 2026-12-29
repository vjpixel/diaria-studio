/**
 * leitor-store.ts (#6464 fatia 7 — #6591)
 *
 * `leitor-v1` CROSS-PLATAFORMA, calculado sobre o store unificado
 * (`diaria-subscribers-db.ts`) em vez de um snapshot de 1 plataforma só.
 * Módulo IRMÃO de `leitor.ts` (ver "Regra de versionamento" em
 * `docs/definicao-leitor.md`) — MESMA definição v1 (`LEITOR_V1_THRESHOLDS`,
 * `isLeitorV1`, `computeCtrPct`), fonte de dado NOVA. `leitor.ts` continua
 * intocado: este módulo só adiciona um caminho de extração de `LeitorInput`
 * a partir do store, coexistindo com `leitorInputFromBeehiivSubscriber`/
 * `leitorInputFromKitSubscriber`.
 *
 * **Decisão adiada de propósito (#6591): substituir ou coexistir com a
 * definição atual.** "Trade-off real (muda como o projeto se mede) —
 * decidir com o número na mão, não agora" (corpo da issue). Este módulo só
 * entrega o número; a decisão de substituição fica pra quando a base real
 * estiver ingerida (`data/diaria-subscribers/` ainda não existe nesta
 * sessão — nenhuma ingestão real rodou até aqui, só os fixtures de teste).
 *
 * ## Por que `brevo_clarice` fica de fora
 *
 * `PLATFORMS` (diaria-subscribers-db.ts) **nunca** inclui `brevo_clarice`
 * desde #7196 (fatia 1 do épico #7163) — a base de reativação da Clarice
 * News (~435k contatos, `scripts/lib/clarice-db.ts`) tem pipeline PRÓPRIO
 * e nunca ingere neste store. `leitor-v1` é a unidade de qualidade da
 * DIÁRIA (CLAUDE.md, "a unidade é LEITOR" — contexto de CAC/ads da diária,
 * não da Clarice) — somar recebidas/cliques da Clarice ao leitor-v1 da
 * diária inflaria as duas pontas da fração com engajamento de um
 * produto/audiência DIFERENTE, então a exclusão é estrutural (não existe
 * `brevo_clarice` pra excluir) e não mais uma FILTRAGEM em cima de um
 * `PLATFORMS` que a incluísse. `LEITOR_DIARIA_PLATFORMS` continua existindo
 * como alias explícito de `PLATFORMS` — mantido por compatibilidade e
 * clareza de leitura (documenta a intenção "estas são as plataformas da
 * diária" no ponto de uso, mesmo sendo hoje uma identidade); a métrica
 * equivalente pro lado Clarice (se um dia fizer sentido) usa
 * `clarice-db.ts`/`clarice_users` diretamente — fora de escopo aqui.
 *
 * ## Guard de cobertura de `subscription` (#7198)
 *
 * `summarizeStoreLeitores` pode devolver `leitores_v1: 0`/`total_active: 0`
 * de forma legítima (base sem leitor real) OU porque a dimensão
 * `subscription` está pouco populada (nenhuma ingestão de assinatura
 * rodou ainda pra boa parte da base — indistinguível de "zero leitores"
 * olhando só o número). `subscription_data_coverage_low` no summary (e
 * `missingSubscriptionData` por subscriber em `StoreLeitorResult`) sinaliza
 * esse segundo caso explicitamente — mesmo padrão de
 * `MISSING_STATS_WARN_FRACTION` (`leitor.ts`). Guard **companheiro**, não
 * duplicado: o de `diaria-subscribers-db.ts`
 * (`SUBSCRIPTION_COVERAGE_WARN_FRACTION`, #7229) mede a tabela `subscription`
 * BRUTA do store inteiro; este mede só os subscribers que
 * `summarizeStoreLeitores` de fato considera (com alias em alguma
 * plataforma coberta) — denominadores diferentes, por isso um limiar
 * PRÓPRIO (`LEITOR_SUBSCRIPTION_COVERAGE_WARN_FRACTION`) em vez de
 * importado de lá.
 *
 * ## Recebidas: `delivered` explícito, ou `sent − bounce` quando a
 * plataforma não expõe `delivered`
 *
 * Mesma disciplina já documentada em `diaria-subscribers-db.ts`
 * (`EVENT_TYPES`): o Kit ingere `delivered` como eixo de 1ª classe (#6586)
 * — usamos direto quando presente. A API da Brevo NUNCA expõe `delivered`
 * por contato (só `messagesSent`, mapeado pra `"sent"` em
 * `brevo-subscribers-ingest.ts`), mas expõe bounce explícito — então, por
 * simetria com a leitura de bounce do Kit (lá o consumidor deriva
 * `sent − delivered`; aqui derivamos `delivered = sent − bounce`),
 * calculamos "recebidas" da Brevo como `sent − bounce` (nunca negativo).
 * Qual caminho usar é detectado a partir do DADO real — alguma plataforma
 * já gravou pelo menos 1 evento `delivered`? — nunca hardcoded por nome de
 * plataforma (`detectPlatformCapabilities` abaixo): se uma ingestão futura
 * (Beehiiv, fatia 1 do épico) também passar a gravar `delivered`, o
 * caminho certo é escolhido automaticamente, sem editar este módulo.
 *
 * ## "Únicas clicadas": por EDIÇÃO, não por evento de clique
 *
 * `total_unique_clicked` (Beehiiv/Kit) conta EDIÇÕES em que o assinante
 * clicou ao menos 1 link, nunca o total de eventos de clique. O Kit grava
 * exatamente 1 evento `click` por (assinante × broadcast) — contar linhas
 * já é a contagem certa. A Brevo grava 1 evento POR LINK clicado
 * (`brevo-stats.ts`, `extractContactEvents` expande `links[]`) — sem
 * deduplicar por edição, clicar em 2 links da MESMA campanha contaria como
 * 2 "cliques únicos", inflando o CTR real (o mesmo viés que `leitor-v1`
 * inteiro existe pra evitar — ver docstring de `leitor.ts`). Por isso
 * `kit-subscribers-ingest.ts`/`brevo-subscribers-ingest.ts` passaram a
 * gravar `event.edicao` (broadcastId/campaignId — coluna já existia no
 * schema, só não estava populada) e `countDistinctEditions` abaixo conta
 * `COUNT(DISTINCT COALESCE(edicao, external_event_id))` — o fallback pra
 * `external_event_id` é só defensivo (dado legado sem `edicao`, que não
 * existe hoje: `data/diaria-subscribers/` ainda não tem nenhuma ingestão
 * real rodada).
 *
 * ## PISO, nunca exato
 *
 * Herdado de `diaria-subscribers-identity-resolve.ts` (#6589): identidade
 * não-casada aparece como um `subscriber` separado por plataforma —
 * `summarizeStoreLeitores` sempre devolve `note` com
 * `CROSS_PLATFORM_FLOOR_NOTE` ao lado do número, nunca sozinho.
 *
 * ## CLI
 *
 *   npx tsx scripts/lib/leitor-store.ts [--db <path>] [--ctr-min 2] [--received-min 20] [--legacy-per-platform-sum]
 *
 * **Default (#7204, wiring pós-#7249): dedup por edição canônica.** Sem
 * flag, o CLI usa `summarizeStoreLeitoresCanonicalDedup` — a mesma pessoa
 * recebendo a MESMA edição do dia por 2+ plataformas conta 1, não 2 (ver
 * `diaria-subscribers-edicao-canonica.ts`). `--canonical-dedup` continua
 * aceito por compatibilidade (hoje um no-op — é o comportamento default).
 * `--legacy-per-platform-sum` volta ao `summarizeStoreLeitores` antigo
 * (soma por plataforma, infla por assinante multi-plataforma) — só pra
 * comparação/auditoria, nunca deveria ser o número citado como fato.
 *
 * Só leitura local (mesma disciplina de `leitor.ts`) — nunca chama API
 * nenhuma ao vivo. Sem `data/diaria-subscribers/diaria-subscribers.db`
 * (clone fresco, sessão cloud, ou nenhuma ingestão rodada ainda), sai com
 * erro explícito em vez de degradar silenciosamente pra zero.
 */

import type { DatabaseSync } from "node:sqlite";
import { isMainModule, getStringArg, hasFlag, refuseDryRunEntrypoint } from "./cli-args.ts";
import {
  DEFAULT_DB_PATH,
  openDiariaSubscribersDbSafe,
  PLATFORMS,
  getAliasesForSubscriber,
  getSubscriptionsForSubscriber,
  getAllSubscriberPlatforms,
  getAllSubscriptionsBySubscriber,
  acquisitionEnteredAt,
  getAllAliasesBySubscriber,
  getAllEventsBySubscriber,
  resolveSubscriberAttribution,
  computeSubscriptionCoverage,
  type Platform,
  type SubscriberAlias,
  type SubscriptionRecord,
  type SubscriberEventRow,
} from "./diaria-subscribers-db.ts";
import { isLeitorV1, LEITOR_V1_THRESHOLDS, type LeitorInput, type LeitorThresholds } from "./leitor.ts";
import { CROSS_PLATFORM_FLOOR_NOTE } from "./diaria-subscribers-identity-resolve.ts";
import { loadInternalSubscriberEmails } from "./internal-subscribers.ts";
import {
  buildCanonicalEdicaoMapFromEvents,
  nativeEdicaoKey,
  type EdicaoEventEntry,
} from "./diaria-subscribers-edicao-canonica.ts";
import type { BeehiivBackupSubscriber } from "./beehiiv-backup-snapshots.ts";
refuseDryRunEntrypoint(import.meta.url, "lib/leitor-store.ts"); // #17821

/** As plataformas da DIÁRIA — desde #7196, `PLATFORMS` do store já é
 *  exclusivamente diária (`brevo_clarice` nunca entra), então isto é hoje
 *  um alias por identidade — mantido como nome próprio, não removido, pra
 *  documentar a intenção no ponto de uso (ver docstring do módulo, "Por que
 *  brevo_clarice fica de fora"). */
export const LEITOR_DIARIA_PLATFORMS: readonly Platform[] = PLATFORMS;

// ---------------------------------------------------------------------------
// Capacidade por plataforma — detectada do dado, nunca hardcoded
// ---------------------------------------------------------------------------

export interface PlatformCapabilities {
  /** Plataformas com ao menos 1 evento `delivered` gravado no store — usamos
   *  `delivered` explícito pra essas; as demais caem no fallback
   *  `sent − bounce` (ver docstring do módulo). */
  platformsWithDelivered: Set<Platform>;
}

function hasAnyEvent(db: DatabaseSync, platform: Platform, type: string): boolean {
  const row = db
    .prepare("SELECT 1 AS one FROM event WHERE platform = ? AND type = ? LIMIT 1")
    .get(platform, type);
  return row != null;
}

/** Roda 1x por chamada de `summarizeStoreLeitores` (não por subscriber) —
 *  scan pequeno e independente do tamanho da base. */
export function detectPlatformCapabilities(
  db: DatabaseSync,
  platforms: readonly Platform[] = LEITOR_DIARIA_PLATFORMS,
): PlatformCapabilities {
  const platformsWithDelivered = new Set<Platform>();
  for (const platform of platforms) {
    if (hasAnyEvent(db, platform, "delivered")) platformsWithDelivered.add(platform);
  }
  return { platformsWithDelivered };
}

// ---------------------------------------------------------------------------
// Contagem por (subscriber, platform) — a unidade real é a EDIÇÃO
// ---------------------------------------------------------------------------

/** `COUNT(DISTINCT edicao)` pro tipo de evento pedido — `edicao` é a chave
 *  de deduplicação real (1 edição = 1 broadcast/campanha, ver docstring do
 *  módulo); `COALESCE(edicao, external_event_id)` é só o fallback
 *  defensivo pra evento legado sem `edicao` gravado. */
function countDistinctEditions(
  db: DatabaseSync,
  subscriberId: number,
  platform: Platform,
  type: string,
): number {
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT COALESCE(edicao, external_event_id)) AS n
       FROM event WHERE subscriber_id = ? AND platform = ? AND type = ?`,
    )
    .get(subscriberId, platform, type) as { n: number };
  return row.n;
}

/** Recebidas de 1 (subscriber × platform): `delivered` explícito quando a
 *  plataforma o expõe; senão `max(0, sent − bounce)` (nunca negativo — ver
 *  docstring do módulo). */
export function computeReceivedForPlatform(
  db: DatabaseSync,
  subscriberId: number,
  platform: Platform,
  caps: PlatformCapabilities,
): number {
  if (caps.platformsWithDelivered.has(platform)) {
    return countDistinctEditions(db, subscriberId, platform, "delivered");
  }
  const sent = countDistinctEditions(db, subscriberId, platform, "sent");
  const bounce = countDistinctEditions(db, subscriberId, platform, "bounce");
  return Math.max(0, sent - bounce);
}

/** Edições distintas em que o subscriber clicou ao menos 1 link, nesta
 *  plataforma — nunca o total de eventos de clique (ver docstring do
 *  módulo, "Únicas clicadas"). */
export function computeUniqueClickedForPlatform(
  db: DatabaseSync,
  subscriberId: number,
  platform: Platform,
): number {
  return countDistinctEditions(db, subscriberId, platform, "click");
}

// ---------------------------------------------------------------------------
// Deduplicação CROSS-PLATAFORMA pela edição canônica (#7204)
// ---------------------------------------------------------------------------

function fetchEditionEntries(
  db: DatabaseSync,
  subscriberId: number,
  platform: Platform,
  type: string,
): EdicaoEventEntry[] {
  const rows = db
    .prepare(
      `SELECT edicao, external_event_id FROM event
       WHERE subscriber_id = ? AND platform = ? AND type = ?`,
    )
    .all(subscriberId, platform, type) as Array<{ edicao: string | null; external_event_id: string }>;
  return rows.map((r) => ({ platform, edicao: r.edicao, externalEventId: r.external_event_id }));
}

/** Chave canônica de 1 entrada de evento — mesma regra de
 *  `countDistinctCanonicalEditions` (`diaria-subscribers-edicao-canonica.ts`),
 *  repetida aqui em vez de importada porque opera sobre 1 entrada por vez
 *  (o caller precisa das CHAVES pra unir Sets entre plataformas, não só a
 *  contagem final que `countDistinctCanonicalEditions` devolve). */
function canonicalKeyOf(entry: EdicaoEventEntry, canonicalMap: Map<string, string>): string {
  const native = entry.edicao ?? entry.externalEventId;
  const canonical = entry.edicao ? canonicalMap.get(nativeEdicaoKey(entry.platform, entry.edicao)) : undefined;
  return canonical ?? nativeEdicaoKey(entry.platform, native);
}

/** Chaves canônicas de edições RECEBIDAS numa plataforma — mesma regra de
 *  `computeReceivedForPlatform` (`delivered` explícito quando a plataforma o
 *  expõe, senão `sent` menos `bounce`), mas devolvendo as CHAVES (não a
 *  contagem) pra permitir união entre plataformas antes de contar. */
function receivedEditionKeysForPlatform(
  db: DatabaseSync,
  subscriberId: number,
  platform: Platform,
  caps: PlatformCapabilities,
  canonicalMap: Map<string, string>,
): Set<string> {
  if (caps.platformsWithDelivered.has(platform)) {
    return new Set(
      fetchEditionEntries(db, subscriberId, platform, "delivered").map((e) => canonicalKeyOf(e, canonicalMap)),
    );
  }
  const sentKeys = new Set(
    fetchEditionEntries(db, subscriberId, platform, "sent").map((e) => canonicalKeyOf(e, canonicalMap)),
  );
  const bounceKeys = new Set(
    fetchEditionEntries(db, subscriberId, platform, "bounce").map((e) => canonicalKeyOf(e, canonicalMap)),
  );
  for (const k of bounceKeys) sentKeys.delete(k);
  return sentKeys;
}

function clickedEditionKeysForPlatform(
  db: DatabaseSync,
  subscriberId: number,
  platform: Platform,
  canonicalMap: Map<string, string>,
): Set<string> {
  return new Set(
    fetchEditionEntries(db, subscriberId, platform, "click").map((e) => canonicalKeyOf(e, canonicalMap)),
  );
}

/**
 * Mesmo `LeitorInput` que `computeStoreLeitorInput`, mas deduplicando
 * "recebidas"/"únicas clicadas" pela EDIÇÃO CANÔNICA (#7204) em vez de somar
 * por plataforma — a mesma pessoa recebendo a MESMA edição do dia por 2
 * plataformas conta 1, não 2. `canonicalMap` vem de
 * `buildCanonicalEdicaoMapFromEvents` (construído 1x por chamada de
 * `summarizeStoreLeitoresCanonicalDedup`, não por subscriber).
 */
export function computeStoreLeitorInputCanonicalDedup(
  db: DatabaseSync,
  subscriberId: number,
  caps: PlatformCapabilities,
  canonicalMap: Map<string, string>,
  platforms: readonly Platform[] = LEITOR_DIARIA_PLATFORMS,
): LeitorInput {
  const present = new Set(getAliasesForSubscriber(db, subscriberId).map((a) => a.platform));
  const receivedSet = new Set<string>();
  const clickedSet = new Set<string>();
  for (const platform of platforms) {
    if (!present.has(platform)) continue;
    for (const k of receivedEditionKeysForPlatform(db, subscriberId, platform, caps, canonicalMap)) {
      receivedSet.add(k);
    }
    for (const k of clickedEditionKeysForPlatform(db, subscriberId, platform, canonicalMap)) {
      clickedSet.add(k);
    }
  }
  const status = present.size > 0 ? resolveCrossPlatformStatus(db, subscriberId, platforms) : "inactive";
  return { status, totalReceived: receivedSet.size, totalUniqueClicked: clickedSet.size };
}

/** Núcleo puro de `resolveCrossPlatformStatus` — opera sobre `subs` já
 *  carregado (batch ou per-subscriber), sem tocar o DB. Extraído em #8292
 *  pra ser reusável por `computeStoreLeitorInputCanonicalDedupBatched`
 *  (que recebe `subs` de `getAllSubscriptionsBySubscriber`, 1 scan) sem
 *  duplicar a regra "active" se QUALQUER `subscription` coberta estiver
 *  ativa hoje. */
function resolveCrossPlatformStatusFromSubs(
  subs: readonly SubscriptionRecord[],
  platforms: readonly Platform[],
): string {
  const anyActive = subs.some(
    (s) => platforms.includes(s.platform) && s.status === "active",
  );
  return anyActive ? "active" : "inactive";
}

/** Status cross-plataforma: "active" se QUALQUER `subscription` coberta
 *  (dentre `platforms`) estiver ativa hoje — alguém migrado (ex:
 *  `unsubscribed` na Beehiiv, `active` no Kit) continua sendo assinante
 *  corrente; "inactive" só quando NENHUMA plataforma coberta reporta
 *  `status === "active"`. */
function resolveCrossPlatformStatus(
  db: DatabaseSync,
  subscriberId: number,
  platforms: readonly Platform[],
): string {
  const subs = getSubscriptionsForSubscriber(db, subscriberId);
  return resolveCrossPlatformStatusFromSubs(subs, platforms);
}

// ---------------------------------------------------------------------------
// Versão BATCHED de computeStoreLeitorInputCanonicalDedup (#8292) — opera
// só sobre arrays já carregados em memória (1 scan prévio do store inteiro),
// zero query por subscriber. Usada por `buildCacCompatibleSubscribersFromStore`
// pra eliminar o N+1 que fazia 1 leitura completa do store custar 77s para
// 2.018 linhas (~38ms/linha — cada linha disparava várias queries
// `event`/`subscription` por plataforma × tipo).
// ---------------------------------------------------------------------------

function groupEventsByPlatformType(
  events: readonly SubscriberEventRow[],
): Map<Platform, Map<string, EdicaoEventEntry[]>> {
  const byPlatform = new Map<Platform, Map<string, EdicaoEventEntry[]>>();
  for (const e of events) {
    let byType = byPlatform.get(e.platform);
    if (!byType) {
      byType = new Map();
      byPlatform.set(e.platform, byType);
    }
    let list = byType.get(e.type);
    if (!list) {
      list = [];
      byType.set(e.type, list);
    }
    list.push({ platform: e.platform, edicao: e.edicao, externalEventId: e.external_event_id });
  }
  return byPlatform;
}

/** Mesma regra de `receivedEditionKeysForPlatform`, mas lendo de um mapa
 *  `platform -> type -> entries[]` já agrupado em memória, sem query. */
function receivedEditionKeysForPlatformBatched(
  grouped: Map<Platform, Map<string, EdicaoEventEntry[]>>,
  platform: Platform,
  caps: PlatformCapabilities,
  canonicalMap: Map<string, string>,
): Set<string> {
  const byType = grouped.get(platform);
  if (!byType) return new Set();
  if (caps.platformsWithDelivered.has(platform)) {
    return new Set((byType.get("delivered") ?? []).map((e) => canonicalKeyOf(e, canonicalMap)));
  }
  const sentKeys = new Set((byType.get("sent") ?? []).map((e) => canonicalKeyOf(e, canonicalMap)));
  const bounceKeys = new Set((byType.get("bounce") ?? []).map((e) => canonicalKeyOf(e, canonicalMap)));
  for (const k of bounceKeys) sentKeys.delete(k);
  return sentKeys;
}

/** Mesma regra de `clickedEditionKeysForPlatform`, batched. */
function clickedEditionKeysForPlatformBatched(
  grouped: Map<Platform, Map<string, EdicaoEventEntry[]>>,
  platform: Platform,
  canonicalMap: Map<string, string>,
): Set<string> {
  const byType = grouped.get(platform);
  if (!byType) return new Set();
  return new Set((byType.get("click") ?? []).map((e) => canonicalKeyOf(e, canonicalMap)));
}

/**
 * Mesmo `LeitorInput` que `computeStoreLeitorInputCanonicalDedup`, mas
 * recebendo `events`/`aliases`/`subs` JÁ carregados (de
 * `getAllEventsBySubscriber`/`getAllAliasesBySubscriber`/
 * `getAllSubscriptionsBySubscriber`, cada 1 scan do store inteiro) em vez
 * de consultar o DB por subscriber — 0 queries por chamada. Usada por
 * `buildCacCompatibleSubscribersFromStore` (#8292) e por
 * `loadFunnelInputFromStore` (`scripts/lib/metrics/channel-cohort-funnel-store.ts`,
 * #7918 — que passa `events` já sem os broadcasts de onboarding, então
 * mudar o que esta função conta muda as duas leituras); os demais consumidores
 * (ficha de identidade de 1 subscriber no painel, #6590) seguem com a
 * versão não-batched acima, onde 1 lookup pontual não justifica pré-carregar
 * o store inteiro.
 */
export function computeStoreLeitorInputCanonicalDedupBatched(
  events: readonly SubscriberEventRow[],
  aliases: readonly SubscriberAlias[],
  subs: readonly SubscriptionRecord[],
  caps: PlatformCapabilities,
  canonicalMap: Map<string, string>,
  platforms: readonly Platform[] = LEITOR_DIARIA_PLATFORMS,
): LeitorInput {
  const present = new Set(aliases.map((a) => a.platform));
  const grouped = groupEventsByPlatformType(events);
  const receivedSet = new Set<string>();
  const clickedSet = new Set<string>();
  for (const platform of platforms) {
    if (!present.has(platform)) continue;
    for (const k of receivedEditionKeysForPlatformBatched(grouped, platform, caps, canonicalMap)) {
      receivedSet.add(k);
    }
    for (const k of clickedEditionKeysForPlatformBatched(grouped, platform, canonicalMap)) {
      clickedSet.add(k);
    }
  }
  const status = present.size > 0 ? resolveCrossPlatformStatusFromSubs(subs, platforms) : "inactive";
  return { status, totalReceived: receivedSet.size, totalUniqueClicked: clickedSet.size };
}

// ---------------------------------------------------------------------------
// LeitorInput cross-plataforma — 1 subscriber
// ---------------------------------------------------------------------------

/** Monta o `LeitorInput` (mesmo shape que `leitorInputFromBeehiivSubscriber`/
 *  `leitorInputFromKitSubscriber` de `leitor.ts`) somando recebidas/cliques
 *  ao longo de TODAS as `platforms` cobertas em que este subscriber tem
 *  alias — pronto pra passar direto pra `isLeitorV1` de `leitor.ts` (a
 *  definição não muda, só a fonte do dado). Subscriber sem alias em
 *  nenhuma plataforma coberta (só relevante quando o caller RESTRINGE
 *  `platforms` explicitamente — por default toda `PLATFORMS` do store é
 *  coberta desde #7196) devolve `{status: "inactive", totalReceived: 0,
 *  totalUniqueClicked: 0}` — nunca passa em `isLeitorV1` de qualquer forma
 *  (piso `receivedMin` reprova). */
export function computeStoreLeitorInput(
  db: DatabaseSync,
  subscriberId: number,
  caps: PlatformCapabilities,
  platforms: readonly Platform[] = LEITOR_DIARIA_PLATFORMS,
): LeitorInput {
  const present = new Set(getAliasesForSubscriber(db, subscriberId).map((a) => a.platform));
  let totalReceived = 0;
  let totalUniqueClicked = 0;
  for (const platform of platforms) {
    if (!present.has(platform)) continue;
    totalReceived += computeReceivedForPlatform(db, subscriberId, platform, caps);
    totalUniqueClicked += computeUniqueClickedForPlatform(db, subscriberId, platform);
  }
  const status = present.size > 0 ? resolveCrossPlatformStatus(db, subscriberId, platforms) : "inactive";
  return { status, totalReceived, totalUniqueClicked };
}

export interface StoreLeitorResult {
  subscriberId: number;
  input: LeitorInput;
  isLeitor: boolean;
  /** `true` quando este subscriber não tem NENHUMA `subscription` gravada
   *  em nenhuma das `platforms` cobertas (#7198). `isLeitor: false` junto
   *  com isto é "não sei" (dado de assinatura faltando), não "não é
   *  leitor" — o consumidor (ficha do painel, #6590) deve distinguir os
   *  dois casos, nunca tratar como o mesmo `false`. */
  missingSubscriptionData: boolean;
}

/** Conveniência: `computeStoreLeitorInput` + `isLeitorV1` num só resultado
 *  — usado pela ficha de busca por e-mail do painel (#6590), que quer
 *  mostrar "é leitor-v1?" ao lado da timeline sem o caller ter que
 *  encadear as duas chamadas. */
export function computeStoreLeitorResult(
  db: DatabaseSync,
  subscriberId: number,
  caps: PlatformCapabilities,
  thresholds: LeitorThresholds = LEITOR_V1_THRESHOLDS,
  platforms: readonly Platform[] = LEITOR_DIARIA_PLATFORMS,
): StoreLeitorResult {
  const input = computeStoreLeitorInput(db, subscriberId, caps, platforms);
  const subs = getSubscriptionsForSubscriber(db, subscriberId);
  const missingSubscriptionData = !subs.some((s) => platforms.includes(s.platform));
  return { subscriberId, input, isLeitor: isLeitorV1(input, thresholds), missingSubscriptionData };
}

// ---------------------------------------------------------------------------
// Corte determinístico por `event.ts` e K10 (#8238, resíduo da Emenda 17/09)
// ---------------------------------------------------------------------------

/**
 * Corte determinístico da leitura do store (#8238). O store é mutável — sem
 * corte, rodar a mesma apuração uma semana depois conta as entregas das
 * edições novas. Com `eventsBeforeMs`, só entram eventos com `ts` ANTES desse
 * instante e só subscribers com cadastro antes dele.
 *
 * **Limite declarado (não resolvível com a fonte atual):** o Kit grava o `ts`
 * de `delivered` E de `click` como o horário de envio do BROADCAST
 * (`kit-subscribers-ingest.ts`), não o do clique. Clique tardio, feito depois
 * do corte num broadcast enviado antes dele, continua dentro. O corte
 * congela as ENTREGAS (o que move `total_received` e o piso de 20 recebidas
 * do leitor-v1), não o instante de cada clique. O status também é o atual
 * (o store não guarda histórico de status).
 */
export interface StoreEventCutoffOptions {
  /** Instante (epoch ms) exclusivo do corte. `undefined` = sem corte. */
  eventsBeforeMs?: number;
}

/** Evento sem `ts` legível nunca passa num corte (não dá pra afirmar que é
 *  anterior a ele). Sem corte, devolve a mesma lista. @pure */
export function applyEventCutoff<T extends { ts?: string }>(events: readonly T[], cutoffMs: number | null): T[] {
  if (cutoffMs == null) return [...events];
  return events.filter((e) => {
    const ms = e.ts != null ? Date.parse(e.ts) : Number.NaN;
    return Number.isFinite(ms) && ms < cutoffMs;
  });
}

/** Primeiras N edições recebidas que contam para o K10 (#8249, Emenda 17/09). */
export const K10_PRIMEIRAS_RECEBIDAS = 10;

export interface K10Result {
  /** Clicou em >=1 das primeiras {@link K10_PRIMEIRAS_RECEBIDAS} edições recebidas. */
  k10: boolean;
  /** Quantas edições recebidas entraram na janela do K10 (`min(N, recebidas)`).
   *  Abaixo de N, o K10 ainda pode virar `true` em edições futuras. */
  recebidasConsideradas: number;
}

/**
 * K10 de 1 subscriber a partir dos eventos já carregados (#8238). Mesmas
 * regras de "recebida" e "clicada" do leitor-v1 deste módulo (`delivered`
 * quando a plataforma expõe, senão `sent − bounce`; chave = edição canônica,
 * a mesma edição por 2 plataformas conta 1). A ORDEM de entrega é o menor
 * `ts` entre os eventos de recebimento de cada edição; empate pela chave,
 * para duas contagens independentes chegarem ao mesmo n. Recebimento sem `ts`
 * legível vai para o fim. @pure
 */
export function computeK10FromEvents(
  events: readonly SubscriberEventRow[],
  aliases: readonly SubscriberAlias[],
  caps: PlatformCapabilities,
  canonicalMap: Map<string, string>,
  platforms: readonly Platform[] = LEITOR_DIARIA_PLATFORMS,
  n: number = K10_PRIMEIRAS_RECEBIDAS,
): K10Result {
  const present = new Set(aliases.map((a) => a.platform));
  const firstTs = new Map<string, number>();
  const clicked = new Set<string>();
  for (const platform of platforms) {
    if (!present.has(platform)) continue;
    const doPlat = events.filter((e) => e.platform === platform);
    const key = (e: SubscriberEventRow) =>
      canonicalKeyOf({ platform, edicao: e.edicao, externalEventId: e.external_event_id }, canonicalMap);
    const tsOf = (e: SubscriberEventRow) => {
      const ms = e.ts != null ? Date.parse(e.ts) : Number.NaN;
      return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
    };
    let recebidos: SubscriberEventRow[];
    if (caps.platformsWithDelivered.has(platform)) {
      recebidos = doPlat.filter((e) => e.type === "delivered");
    } else {
      const bounced = new Set(doPlat.filter((e) => e.type === "bounce").map(key));
      recebidos = doPlat.filter((e) => e.type === "sent" && !bounced.has(key(e)));
    }
    for (const e of recebidos) {
      const k = key(e);
      const t = tsOf(e);
      const prev = firstTs.get(k);
      if (prev == null || t < prev) firstTs.set(k, t);
    }
    for (const e of doPlat) if (e.type === "click") clicked.add(key(e));
  }
  const primeiras = [...firstTs.entries()]
    .sort((a, b) => (a[1] !== b[1] ? a[1] - b[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, n)
    .map(([k]) => k);
  return { k10: primeiras.some((k) => clicked.has(k)), recebidasConsideradas: primeiras.length };
}

/** Chave de e-mail usada para casar o K10 com a coorte do relatório. @pure */
export function k10EmailKey(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * K10 de todo subscriber do store com alias numa plataforma coberta, por
 * e-mail (mesmo e-mail que `buildCacCompatibleSubscribersFromStore` escolhe,
 * normalizado por {@link k10EmailKey}). Aceita o mesmo corte por `event.ts`.
 * Só leitura; 1 scan por tabela, como o adaptador abaixo.
 */
export function loadK10ByEmailFromStore(
  db: DatabaseSync,
  platforms: readonly Platform[] = LEITOR_DIARIA_PLATFORMS,
  opts: StoreEventCutoffOptions = {},
): Map<string, K10Result> {
  const cutoff = opts.eventsBeforeMs ?? null;
  const caps = detectPlatformCapabilities(db, platforms);
  const canonicalMap = buildCanonicalEdicaoMapFromEvents(db);
  const aliasesBySubscriber = getAllAliasesBySubscriber(db);
  const eventsBySubscriber = getAllEventsBySubscriber(db);
  const internal = loadInternalSubscriberEmails(db);
  const out = new Map<string, K10Result>();
  for (const [subscriberId, platformSet] of getAllSubscriberPlatforms(db)) {
    if (!platforms.some((p) => platformSet.has(p))) continue;
    const aliases = aliasesBySubscriber.get(subscriberId) ?? [];
    const email = internal.get(subscriberId) ?? aliases.find((a) => a.email)?.email;
    if (!email) continue;
    const events = applyEventCutoff(eventsBySubscriber.get(subscriberId) ?? [], cutoff);
    out.set(k10EmailKey(email), computeK10FromEvents(events, aliases, caps, canonicalMap, platforms));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Adaptador pro shape `BeehiivBackupSubscriber` (#8210 Bug 2) — reusa TODO
// o núcleo de `scripts/lib/cac.ts` (agrupamento por canal, CTR/leitor-v1,
// janela, degradação) sem reescrever nada dele: só troca a FONTE dos
// registros de "snapshot Beehiiv" pra "store unificado" (Kit + Beehiiv +
// Brevo diária).
// ---------------------------------------------------------------------------

/**
 * Converte cada subscriber do store unificado (com alias em ao menos 1 das
 * `platforms` cobertas) num registro no MESMO shape que
 * `readSnapshotSubscribers`/`beehiiv-backup-snapshots.ts` produzem — pronto
 * pra passar direto pra `buildCacReport` (`scripts/lib/cac.ts`), que nunca
 * precisa saber que a fonte mudou.
 *
 * **Por que isto existe (#8210 Bug 2, 17/09/2026):** a tela `/ads` (Studio)
 * lia só o snapshot Beehiiv (`loadPreparedSubscribers`) pro "custo por
 * leitor" — com `publishing.newsletter.backend = "kit"`, cadastro novo NÃO
 * passa pela Beehiiv, então os 3 braços de um teste pago apareciam com "0
 * cadastros · vazia" mesmo tendo cadastros REAIS no Kit (achado ao vivo:
 * 221 cadastros na seção "Economia da campanha ao vivo" via Kit API contra
 * 0 no snapshot Beehiiv). Decisão do editor (17/09/2026, comentário da
 * issue): o store unificado (`data/diaria-subscribers/`, Kit + Beehiiv +
 * Brevo diária) substitui o snapshot Beehiiv NESTA TELA — mesma fonte que
 * a contagem de cadastros por braço da #7999 já usa. Não decide a #6591
 * (substituir ou coexistir em TODO o projeto) — vale só aqui.
 *
 * Mapeamento de campos:
 * - `email`/`created` (epoch segundos, MENOR `entered_at` entre as
 *   `subscription` do subscriber — cadastro mais antigo conhecido).
 * - `status`/`stats.{total_received,total_unique_clicked}` vêm de
 *   `computeStoreLeitorInputCanonicalDedup` — MESMA definição `leitor-v1`
 *   cross-plataforma com dedup por edição canônica que `summarizeStoreLeitoresCanonicalDedup`
 *   já usa como caminho DEFAULT (#7204) — não uma 2ª definição.
 * - `utm_source`/`utm_medium`/`utm_campaign`/`referring_site` vêm de
 *   `resolveSubscriberAttribution` (precedência kit > beehiiv >
 *   brevo_diaria, #7207) — o MESMO campo que `subscribersForChannel`/
 *   `resolveGroupKey` (`cac.ts`) já esperam pra casar canal.
 *
 * Subscriber sem NENHUM email em `identity_alias` (nunca deveria acontecer
 * — toda ingestão grava email) é OMITIDO — sem email não dá pra aplicar o
 * filtro de conta interna/teste (`isInternalOrTestEmail`) nem casar
 * identidade, e inventar um placeholder poluiria a base com uma linha
 * incorreta em vez de simplesmente faltar 1 registro.
 *
 * `opts.eventsBeforeMs` (#8238): corte determinístico por `event.ts` — ver
 * {@link StoreEventCutoffOptions} (e o limite declarado do `ts` do Kit).
 *
 * Custo: 1 varredura completa (`getAllSubscriberPlatforms`/
 * `getAllSubscriptionsBySubscriber`/`getAllAliasesBySubscriber`, cada 1
 * scan) + N chamadas a `computeStoreLeitorInputCanonicalDedup` (1 por
 * subscriber coberto) — mesmo padrão de custo que `summarizeStoreLeitores`
 * já paga pra varrer o store inteiro; aceitável no volume atual (dezenas de
 * milhares de subscribers, não milhões).
 */
export function buildCacCompatibleSubscribersFromStore(
  db: DatabaseSync,
  platforms: readonly Platform[] = LEITOR_DIARIA_PLATFORMS,
  opts: StoreEventCutoffOptions = {},
): BeehiivBackupSubscriber[] {
  const cutoff = opts.eventsBeforeMs ?? null;
  const caps = detectPlatformCapabilities(db, platforms);
  const canonicalMap = buildCanonicalEdicaoMapFromEvents(db);
  const allPlatforms = getAllSubscriberPlatforms(db);
  const subscriptionsBySubscriber = getAllSubscriptionsBySubscriber(db);
  const aliasesBySubscriber = getAllAliasesBySubscriber(db);
  // #8292: 1 scan de `event` pro store inteiro, em vez de N queries
  // (1 por subscriber × plataforma × tipo) — era a raiz dos 77s/2.018
  // linhas medidos em produção.
  const eventsBySubscriber = getAllEventsBySubscriber(db);
  const internal = loadInternalSubscriberEmails(db);

  const out: BeehiivBackupSubscriber[] = [];
  for (const [subscriberId, platformSet] of allPlatforms) {
    const coversAny = platforms.some((p) => platformSet.has(p));
    if (!coversAny) continue;

    const aliases = aliasesBySubscriber.get(subscriberId) ?? [];
    // Pessoa com QUALQUER e-mail interno/teste sai com esse (#17849).
    const email = internal.get(subscriberId) ?? aliases.find((a) => a.email)?.email;
    if (!email) continue; // ver docstring — sem email, sem registro.

    const subs = subscriptionsBySubscriber.get(subscriberId) ?? [];
    const attribution = resolveSubscriberAttribution(subs);
    const toMs = (values: Array<string | null>): number[] =>
      values.map((v) => Date.parse(v ?? "")).filter((ms) => Number.isFinite(ms));
    const enteredMs = toMs(acquisitionEnteredAt(subs));
    const created = enteredMs.length > 0 ? Math.floor(Math.min(...enteredMs) / 1000) : 0;
    // #8238: cadastro depois do corte não existia na data de corte.
    // "Existia" vale para qualquer plataforma, Brevo inclusa; só `created` a
    // exclui (#16557).
    const seenMs = toMs(subs.map((s) => s.entered_at));
    if (cutoff != null && seenMs.length > 0 && Math.min(...seenMs) >= cutoff) continue;

    const events = applyEventCutoff(eventsBySubscriber.get(subscriberId) ?? [], cutoff);
    const input = computeStoreLeitorInputCanonicalDedupBatched(
      events,
      aliases,
      subs,
      caps,
      canonicalMap,
      platforms,
    );

    out.push({
      email,
      status: input.status,
      created,
      utm_source: attribution.utmSource ?? "",
      utm_medium: attribution.utmMedium ?? "",
      utm_campaign: attribution.utmCampaign ?? "",
      referring_site: attribution.referringSite ?? "",
      stats: { total_received: input.totalReceived, total_unique_clicked: input.totalUniqueClicked },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Summary batch — store inteiro
// ---------------------------------------------------------------------------

/**
 * Fração mínima de subscribers contados (dentre os que `summarizeStoreLeitores`
 * de fato considera — alias em alguma plataforma coberta) com QUALQUER
 * `subscription` gravada nessas plataformas, abaixo da qual o resultado sai
 * marcado como cobertura BAIXA (#7198) — nunca deixar `leitores_v1: 0`/
 * `total_active: 0` passar como "a base não tem leitor" quando na verdade é
 * "a dimensão `subscription` está pouco populada". Mesmo padrão de
 * `MISSING_STATS_WARN_FRACTION` (`leitor.ts`); limiar PRÓPRIO, não
 * importado de `SUBSCRIPTION_COVERAGE_WARN_FRACTION`
 * (`diaria-subscribers-db.ts`, #7229) — ver "Guard de cobertura de
 * `subscription`" na docstring do módulo pro porquê dos denominadores
 * diferentes.
 */
export const LEITOR_SUBSCRIPTION_COVERAGE_WARN_FRACTION = 0.5;

export interface StoreLeitorSummary {
  generated_at: string;
  thresholds: LeitorThresholds;
  /** Plataformas cobertas por este cálculo — sempre `LEITOR_DIARIA_PLATFORMS`
   *  a menos que o caller restrinja explicitamente. */
  platforms_counted: Platform[];
  /** Subscribers com alias em ao menos 1 plataforma coberta. */
  total_subscribers: number;
  total_active: number;
  leitores_v1: number;
  /** `true` quando a fração de `total_subscribers` SEM nenhuma `subscription`
   *  nas plataformas cobertas está abaixo de
   *  `LEITOR_SUBSCRIPTION_COVERAGE_WARN_FRACTION` (#7198) — `leitores_v1`/
   *  `total_active` NÃO são fato confiável quando isto é `true`; emite
   *  `console.warn` na mesma passada (mesmo padrão de `summarizeLeitores`
   *  em `leitor.ts`). */
  subscription_data_coverage_low: boolean;
  /** Sempre `CROSS_PLATFORM_FLOOR_NOTE` — este número é PISO, nunca exato
   *  (ver docstring do módulo). */
  note: string;
}

/** Varre o store inteiro (via `getAllSubscriberPlatforms`, 1 scan de
 *  `identity_alias`) e calcula `leitor-v1` cross-plataforma pra cada
 *  subscriber com alias em ao menos 1 plataforma coberta. Puro sobre um
 *  `DatabaseSync` já aberto — não abre/fecha o DB (isso é responsabilidade
 *  do caller, mesmo padrão de `getStoreCounts`/`buildUnmatchedReport`). */
export function summarizeStoreLeitores(
  db: DatabaseSync,
  thresholds: LeitorThresholds = LEITOR_V1_THRESHOLDS,
  platforms: readonly Platform[] = LEITOR_DIARIA_PLATFORMS,
  /** Injetável — default é a soma por-plataforma de sempre
   *  (`computeStoreLeitorInput`). `summarizeStoreLeitoresCanonicalDedup`
   *  (#16311) passa o cálculo em lote aqui em vez de
   *  duplicar todo este loop só pra trocar a fonte de `LeitorInput`. */
  computeInput: (
    db: DatabaseSync,
    subscriberId: number,
    caps: PlatformCapabilities,
    platforms: readonly Platform[],
  ) => LeitorInput = computeStoreLeitorInput,
  /** Compartilha a leitura em lote com o cálculo canônico (#16311). */
  subscriptionsBySubscriber = getAllSubscriptionsBySubscriber(db),
): StoreLeitorSummary {
  const caps = detectPlatformCapabilities(db, platforms);
  const allPlatforms = getAllSubscriberPlatforms(db);

  let totalSubscribers = 0;
  let totalActive = 0;
  let leitores = 0;
  let missingSubscription = 0;

  for (const [subscriberId, platformSet] of allPlatforms) {
    const coversAny = platforms.some((p) => platformSet.has(p));
    if (!coversAny) continue; // subscriber sem alias em nenhuma plataforma coberta
    totalSubscribers++;
    const input = computeInput(db, subscriberId, caps, platforms);
    if (input.status === "active") totalActive++;
    if (isLeitorV1(input, thresholds)) leitores++;
    const subs = subscriptionsBySubscriber.get(subscriberId) ?? [];
    if (!subs.some((s) => platforms.includes(s.platform))) missingSubscription++;
  }

  // Fórmula extraída pra `computeSubscriptionCoverage` (#7294) — mesma
  // divisão de sempre (presença por assinante), agora fonte única
  // compartilhada com `getStoreCounts` em vez de reimplementada aqui.
  const coverage = computeSubscriptionCoverage(totalSubscribers, totalSubscribers - missingSubscription);
  const subscription_data_coverage_low =
    totalSubscribers > 0 && coverage < LEITOR_SUBSCRIPTION_COVERAGE_WARN_FRACTION;
  if (subscription_data_coverage_low) {
    console.warn(
      `[leitor-store] aviso: ${missingSubscription}/${totalSubscribers} subscribers sem nenhuma "subscription" ` +
        `gravada nas plataformas cobertas (${(coverage * 100).toFixed(1)}% de cobertura, abaixo de ` +
        `${(LEITOR_SUBSCRIPTION_COVERAGE_WARN_FRACTION * 100).toFixed(0)}%). "leitores_v1: ${leitores}" e ` +
        `"total_active: ${totalActive}" NÃO significam "zero leitores reais" — significam "dado de assinatura ` +
        `pouco populado" (#7198). Não usar estes números como fato sem checar subscription_data_coverage_low.`,
    );
  }

  return {
    generated_at: new Date().toISOString(),
    thresholds,
    platforms_counted: [...platforms],
    total_subscribers: totalSubscribers,
    total_active: totalActive,
    leitores_v1: leitores,
    subscription_data_coverage_low,
    note: CROSS_PLATFORM_FLOOR_NOTE,
  };
}

/**
 * `summarizeStoreLeitores`, mas deduplicando "recebidas"/"únicas clicadas"
 * pela EDIÇÃO CANÔNICA (#7204) — a mesma pessoa recebendo a MESMA edição do
 * dia por 2+ plataformas conta 1, não 2 (ver `diaria-subscribers-edicao-
 * canonica.ts` pro porquê da chave `AAMMDD` e a heurística de derivação).
 * Carrega eventos, aliases e assinaturas em lote (#16311), sem consultas
 * por assinante. Constrói `canonicalMap` 1x e
 * delega o resto pra `summarizeStoreLeitores` via `computeInput` injetável —
 * mesmo shape de retorno (`StoreLeitorSummary`), só a fonte do `LeitorInput`
 * muda.
 *
 * **É o caminho DEFAULT do CLI desde #7204 (pós-#7249)** — `main()` chama
 * esta função sem flag nenhuma; `summarizeStoreLeitores` (soma por-plataforma
 * de sempre, sem dedup) só roda via `--legacy-per-platform-sum`, mantida
 * pra quem quiser comparar/auditar o número antigo. `computeStoreLeitorInput`/
 * `summarizeStoreLeitores` continuam existindo com o comportamento de
 * sempre (nenhuma mudança de assinatura) — só o que o CLI chama por padrão
 * mudou.
 */
export function summarizeStoreLeitoresCanonicalDedup(
  db: DatabaseSync,
  thresholds: LeitorThresholds = LEITOR_V1_THRESHOLDS,
  platforms: readonly Platform[] = LEITOR_DIARIA_PLATFORMS,
): StoreLeitorSummary {
  const canonicalMap = buildCanonicalEdicaoMapFromEvents(db);
  const eventsBySubscriber = getAllEventsBySubscriber(db);
  const aliasesBySubscriber = getAllAliasesBySubscriber(db);
  const subscriptionsBySubscriber = getAllSubscriptionsBySubscriber(db);
  return summarizeStoreLeitores(
    db, thresholds, platforms,
    (_db, subscriberId, caps, plats) => computeStoreLeitorInputCanonicalDedupBatched(
      eventsBySubscriber.get(subscriberId) ?? [],
      aliasesBySubscriber.get(subscriberId) ?? [],
      subscriptionsBySubscriber.get(subscriberId) ?? [],
      caps, canonicalMap, plats,
    ),
    subscriptionsBySubscriber,
  );
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parsePositiveNumber(raw: string | undefined, fallback: number, flag: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`--${flag} deve ser um número ≥ 0, recebido "${raw}".`);
  }
  return n;
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const dbPath = getStringArg(argv, "db") ?? DEFAULT_DB_PATH;
  const thresholds: LeitorThresholds = {
    ctrMinPct: parsePositiveNumber(getStringArg(argv, "ctr-min"), LEITOR_V1_THRESHOLDS.ctrMinPct, "ctr-min"),
    receivedMin: parsePositiveNumber(
      getStringArg(argv, "received-min"),
      LEITOR_V1_THRESHOLDS.receivedMin,
      "received-min",
    ),
  };

  const db = openDiariaSubscribersDbSafe(dbPath);
  if (!db) {
    console.error(
      `[leitor-store] store não encontrado/ilegível em ${dbPath} — rode as ingestões (#6586/#6587) antes, ` +
        `ou passe --db explícito. "data/" é um link para o Google Drive da diaria.editor (ver docs/setup.md, passo 2b).`,
    );
    process.exitCode = 1;
    return;
  }
  try {
    // Default (#7204 pós-#7249): dedup por edição canônica — ver docstring
    // do módulo, seção CLI. `--legacy-per-platform-sum` é o único jeito de
    // voltar à soma antiga (infla por assinante multi-plataforma);
    // `--canonical-dedup` segue aceito por compatibilidade, hoje um no-op.
    const summary = hasFlag(argv, "legacy-per-platform-sum")
      ? summarizeStoreLeitores(db, thresholds)
      : summarizeStoreLeitoresCanonicalDedup(db, thresholds);
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    db.close();
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
