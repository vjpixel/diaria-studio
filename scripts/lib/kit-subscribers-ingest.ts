/**
 * kit-subscribers-ingest.ts (#6464 fatia 3 — #6586)
 *
 * Miolo PURO da ingestão Kit → store unificado `diaria-subscribers-db.ts`.
 * Mapeamento eixo→tipo de evento, construção da chave natural determinística
 * (`external_event_id`), o guard anti-fabricação (#6496) e a escrita
 * idempotente por eixo — tudo testável sem rede, injetando `DatabaseSync`
 * `:memory:` e listas de e-mail já resolvidas (o fetch real via
 * `fetchAudience`/`drainPages` — já endurecido, `scripts/kit-provider-split.ts`
 * — fica no CLI `diaria-subscribers-ingest-kit.ts`, que é a única camada com
 * I/O deste par).
 *
 * ## Por que "delivered" é eixo de 1ª classe (não detalhe)
 *
 * `sent − delivered` é o sinal que abertura sozinha esconde — achado #6504
 * (edição 260827: Gmail recusou 72% do 1º envio em massa, e a métrica
 * agregada de abertura, sozinha, não dizia por quê). Por isso o Kit ingere
 * os 4 eixos (`sent`/`delivered`/`opens`/`clicks`), nunca só engajamento.
 *
 * ## Bounce é DERIVADO, nunca gravado como evento sintético
 *
 * `/broadcasts/{id}/stats` do Kit não expõe bounce (ver docstring de
 * `scripts/kit-provider-split.ts`) — só a AUSÊNCIA em `delivered` de quem
 * está em `sent` prova bounce, e essa é uma pergunta de LEITURA sobre a
 * timeline (`sent` sem `delivered` correspondente pro mesmo broadcast),
 * nunca um evento `bounce` que a fonte nunca confirmou individualmente.
 *
 * ## `event.url` no eixo "clicks" — refinamento por-link (#7206)
 *
 * `ingestBroadcastAudience` grava o eixo "clicks" sem `url` (só sabe QUEM
 * clicou, nunca EM QUÊ) — permanece assim de propósito, é o mesmo shape que
 * `sent`/`delivered`/`opens` usam. `ingestBroadcastUrlClicks` abaixo é o
 * REFINAMENTO: 1 chamada por LINK do broadcast (`POST /subscribers/filter`,
 * `type: "clicks"` + escopo de URL — "quais URLs perguntar" resolvido pela
 * camada de I/O em `kit-provider-split.ts`/`diaria-subscribers-ingest-kit.ts`
 * usando os links que `GET /broadcasts/{id}/clicks` já lista, endpoint
 * confirmado ao vivo em #6185) grava 1 evento "click" adicional COM a `url`.
 * A chave natural inclui a url (`buildKitUrlClickExternalId`), então nunca
 * colide com o "click" sem-url do eixo genérico — os dois convivem, mesmo
 * padrão de `buildBeehiivClickExternalId` vs. `buildBeehiivEventExternalId`
 * em `beehiiv-subscribers-ingest.ts`.
 *
 * **Shape da chamada `type:"clicks"` + filtro de URL ainda não confirmado ao
 * vivo** (guard do repo proíbe rede ao vivo em sessão automatizada) — o
 * corpo montado em `kit-provider-split.ts::buildUrlClickFilterBody` é
 * best-effort a partir da descrição da MCP ("optionally scoped to specific
 * broadcasts or URLs") e do corpo da issue #7206, seguindo o padrão exato de
 * `buildAudienceFilterBody`. Mesma disciplina da sonda de clicks (#6185)
 * (sonda que confirma nome/tipo de campo contra um clique real): quando
 * alguém rodar isto contra a API de verdade, comparar a resposta contra esta
 * suposição antes de confiar no resultado em produção. `ingestOneBroadcast`
 * trata a ausência/falha desta camada como fail-soft — nunca derruba os 4
 * eixos principais, que já fecham a issue #6586.
 */

import type { DatabaseSync } from "node:sqlite";
import type { BroadcastAudience } from "../kit-provider-split.ts";
import {
  ensureSubscriber,
  hasOpenKitUnsub,
  closeKitUnsubs,
  recordEvent,
  upsertSubscription,
  upsertAttribute,
  coerceAttributeValue,
  runInTransaction,
  type EventType,
} from "./diaria-subscribers-db.ts";
import type { KitSubscriberSummary } from "./kit-subscribers.ts";
import {
  diffSubscriberStateSnapshots,
  listSubscriberStateSnapshotDates,
  readSubscriberStateSnapshotFile,
  type SubscriberStateTransition,
} from "./subscriber-state-snapshot.ts";
import { REATIVACAO_UTM_SOURCES } from "./metrics/acquisition-class.ts"; // #8235
import { normalizeKey } from "./shared/attribution-keys.ts"; // #8235

/** Eixo do Kit → tipo de evento do store. `opens`/`clicks` (plural, vocabulário
 *  da API) viram `open`/`click` (singular, vocabulário do store) de propósito
 *  — mesma distinção documentada em `kit-provider-split.ts` (evento vs pessoa). */
export function mapAudienceToEventType(axis: BroadcastAudience): EventType {
  const map: Record<BroadcastAudience, EventType> = {
    sent: "sent",
    delivered: "delivered",
    opens: "open",
    clicks: "click",
  };
  return map[axis];
}

/**
 * Chave natural determinística do evento — o Kit não expõe um id de evento
 * nativo por (assinante × broadcast × eixo), então construímos uma string
 * estável (mesmo padrão documentado em `SubscriberEvent.externalEventId`,
 * `diaria-subscribers-db.ts`). `platform` já escopa "kit" na chave natural
 * do `event` (UNIQUE(platform, type, external_event_id)), então não precisa
 * repetir aqui. E-mail normalizado (trim + lowercase) — mesma normalização
 * de `ensureSubscriber`, pra nunca divergir da chave de identidade.
 */
export function buildKitEventExternalId(email: string, broadcastId: number, axis: BroadcastAudience): string {
  return `${email.trim().toLowerCase()}:${broadcastId}:${axis}`;
}

export interface KitIngestionGuardResult {
  ok: boolean;
  reason?: string;
}

/**
 * Guard anti-fabricação (#6586 critério de pronto, lição #6496: um agente
 * reportou "ok, 0 registros" sem de fato ter chamado a API). Compara a
 * contagem ingerida no eixo `sent` contra `stats.recipients` do próprio Kit
 * — confirmado ao vivo (`kit-provider-split.ts`) que os dois batem
 * exatamente quando a coleta é completa (594 == 594, broadcast 25622689).
 * Divergência não aborta a ingestão (o que já foi coletado é gravado —
 * idempotente, uma re-rodada completa depois), só impede marcar o broadcast
 * como `ok` no manifest — ele volta em `pendingManifestEntries` até bater, ou
 * até a ingestão aceitar uma falta pequena e estável (#16666).
 */
export function verifyKitIngestion(sentCount: number, statsRecipients: number): KitIngestionGuardResult {
  if (sentCount === statsRecipients) return { ok: true };
  return {
    ok: false,
    reason:
      `eixo "sent" ingerido (${sentCount}) != stats.recipients do Kit (${statsRecipients}) — ` +
      `cobertura truncada ou resposta divergente; não marcando "ok" (guard anti-fabricação, #6496).`,
  };
}

export interface KitIngestAxisResult {
  newEvents: number;
  alreadyKnown: number;
  subscribersTouched: number;
}

/**
 * Ingerir 1 eixo (sent/delivered/opens/clicks) de 1 broadcast: para cada
 * e-mail, resolve/cria o `subscriber` (`ensureSubscriber`, platform "kit",
 * sem `external_id` nativo — o Kit não devolve id de assinante em
 * `/subscribers/filter`, só `email_address`) e grava 1 `event` idempotente.
 * Dedup de e-mails repetidos na MESMA página/eixo (defensivo — a API não
 * deveria repetir, mas `recordEvent` já é idempotente mesmo se repetir).
 *
 * `ts` é o timestamp do BROADCAST (`published_at`/`send_at`), não do evento
 * individual — `/subscribers/filter` não devolve timestamp por assinante,
 * só a lista de quem está no eixo. Precisão de "quando" fica no nível do
 * broadcast, não do evento — mesma granularidade que a fonte oferece.
 */
export function ingestBroadcastAudience(
  db: DatabaseSync,
  broadcastId: number,
  axis: BroadcastAudience,
  emails: string[],
  ts: string,
  now: string = new Date().toISOString(),
): KitIngestAxisResult {
  const type = mapAudienceToEventType(axis);
  const seen = new Set<string>();
  let newEvents = 0;
  let alreadyKnown = 0;
  let subscribersTouched = 0;

  // #13268: numa transação só (1 fsync por chamada, não 1 por linha).
  runInTransaction(db, () => {
    for (const rawEmail of emails) {
      const email = rawEmail.trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);

      const subscriberId = ensureSubscriber(db, "kit", null, email, now);
      subscribersTouched++;
      const { inserted } = recordEvent(db, {
        subscriberId,
        platform: "kit",
        type,
        externalEventId: buildKitEventExternalId(email, broadcastId, axis),
        // #6591: `edicao` = o broadcast — o Kit já grava exatamente 1 evento
        // "click" por (assinante × broadcast) (a chave natural acima não tem
        // eixo de link), então `edicao` aqui é redundante com a chave natural
        // pra ESTE eixo, mas populá-lo sempre (não só em "click") é o que
        // permite `leitor-store.ts` contar "recebidas"/"únicas clicadas" por
        // `COUNT(DISTINCT edicao)` de forma simétrica entre plataformas, sem
        // um caso especial pro Kit.
        edicao: String(broadcastId),
        ts,
      });
      if (inserted) newEvents++;
      else alreadyKnown++;
    }
  });

  return { newEvents, alreadyKnown, subscribersTouched };
}

// ---------------------------------------------------------------------------
// ingestBroadcastUrlClicks (#7206) — refinamento por-link do eixo "clicks"
// ---------------------------------------------------------------------------

/**
 * Chave natural de 1 clique POR LINK do Kit (#7206) — inclui a `url` (2
 * links diferentes do mesmo broadcast não podem colidir na mesma chave,
 * mesmo padrão de `buildBeehiivClickExternalId` em
 * `beehiiv-subscribers-ingest.ts`). Deliberadamente DIFERENTE de
 * `buildKitEventExternalId(email, broadcastId, "clicks")` (sem sufixo de
 * url, gravado por `ingestBroadcastAudience` pro eixo genérico) — as duas
 * chaves nunca colidem, então um broadcast que tem TANTO o eixo "clicks"
 * genérico (sem url) QUANTO o refinamento por-link grava 2 eventos "click"
 * (1 sem url, 1 com) em vez de um sobrescrever o outro — aceito, mesma
 * disciplina da contraparte Beehiiv.
 */
export function buildKitUrlClickExternalId(email: string, broadcastId: number, url: string): string {
  return `${email.trim().toLowerCase()}:${broadcastId}:click:${url}`;
}

export interface KitUrlClickIngestResult {
  newEvents: number;
  alreadyKnown: number;
  subscribersTouched: number;
}

/**
 * Ingerir os cliques de 1 LINK específico de 1 broadcast (#7206) — grava 1
 * evento "click" por e-mail COM a `url` populada. Molde de
 * `ingestBroadcastAudience` (mesmo `ensureSubscriber`, mesmo dedup de
 * e-mail repetido na página), só que sempre eixo "click" e sempre com `url`.
 *
 * `ts` é o timestamp do BROADCAST (mesma limitação do eixo genérico — o Kit
 * não devolve timestamp por clique em `/subscribers/filter`).
 */
export function ingestBroadcastUrlClicks(
  db: DatabaseSync,
  broadcastId: number,
  url: string,
  emails: string[],
  ts: string,
  now: string = new Date().toISOString(),
): KitUrlClickIngestResult {
  const seen = new Set<string>();
  let newEvents = 0;
  let alreadyKnown = 0;
  let subscribersTouched = 0;

  // #13268: numa transação só (1 fsync por chamada, não 1 por linha).
  runInTransaction(db, () => {
    for (const rawEmail of emails) {
      const email = rawEmail.trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);

      const subscriberId = ensureSubscriber(db, "kit", null, email, now);
      subscribersTouched++;
      const { inserted } = recordEvent(db, {
        subscriberId,
        platform: "kit",
        type: "click",
        externalEventId: buildKitUrlClickExternalId(email, broadcastId, url),
        edicao: String(broadcastId),
        url,
        ts,
      });
      if (inserted) newEvents++;
      else alreadyKnown++;
    }
  });

  return { newEvents, alreadyKnown, subscribersTouched };
}

// ---------------------------------------------------------------------------
// Ingestão de ROSTER (#7174, F2 do épico #7172) — 1º passo de
// diaria-subscribers-ingest-kit.ts, ao LADO da ingestão de audiência por
// broadcast acima (não no lugar dela). Popula a dimensão `subscription`,
// que a ingestão de audiência nunca tocava — só `ensureSubscriber`/
// `recordEvent`.
// ---------------------------------------------------------------------------

export interface KitRosterIngestResult {
  processed: number;
  subscriptionsWritten: number;
  subscribeEvents: { newEvents: number; alreadyKnown: number };
  unsubEvents: { newEvents: number; alreadyKnown: number };
  attributesWritten: number;
}

/**
 * Extrai `(key, value)` de `sub.fields` — TODO o custom field do assinante,
 * não só o subconjunto de UTM que `ingestKitRoster` já grava em
 * `subscription` (#7202). Inclui `apoio_nivel` (linha de receita) e
 * qualquer outro campo configurado na conta Kit. Chave/valor genérico, não
 * lista fixa — o conjunto de campos muda sem aviso (mesma decisão de
 * `extractBeehiivCustomFieldAttributes`). `value` passa por
 * `coerceAttributeValue` — string vazia/`null`/`undefined` viram "atributo
 * ausente" (entry omitida), nunca gravados como resposta em branco.
 */
export function extractKitFieldAttributes(
  sub: Pick<KitSubscriberSummary, "fields">,
): Array<{ key: string; value: string }> {
  const fields = sub.fields ?? {};
  const out: Array<{ key: string; value: string }> = [];
  for (const [key, raw] of Object.entries(fields)) {
    if (!key) continue;
    const value = coerceAttributeValue(raw);
    if (value === null) continue;
    out.push({ key, value });
  }
  return out;
}

/**
 * Estados do Kit que representam "não mais na base" — o CREATE do worker
 * `reativar`/`poll` nasce `active`, e a transição pra qualquer um destes é
 * quando `upsertSubscription` grava `exitedAt`. `active`/`inactive` (double
 * opt-in pendente) permanecem SEM `exitedAt` — `inactive` ainda é membro da
 * base, só não confirmou o opt-in.
 *
 * `"bounced"` (#7203 checklist — já coberto, nenhuma mudança nova aqui):
 * diferente da Brevo (`hardBounces`/`softBounces` por-contato, com dureza)
 * e da Beehiiv (bounce só agregado por-post, nunca por-assinante — ver
 * `beehiiv-subscribers-ingest.ts`), o Kit expõe bounce como ESTADO do
 * assinante em `sub.state` — já persistido cru em `subscription.status`
 * (`upsertSubscription` abaixo) e já classificado como saída aqui. Não há
 * eixo `hard`/`soft` no Kit pra distinguir (a fonte não expõe essa dureza),
 * então não há `event.subtype` a gravar pra esta plataforma.
 */
const KIT_EXITED_STATES: ReadonlySet<string> = new Set(["cancelled", "bounced", "complained"]);

/** #8235 — bundle de origem de uma linha `subscription` do Kit (colunas cruas). */
export interface KitOrigemBundle {
  source: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_channel: string | null;
  utm_term: string | null;
  utm_content: string | null;
  referring_site: string | null;
  origem_cadastro: string | null;
}

/** #8235 — linha anterior lida do store (inclui `reativado` como 0/1/null). */
export type KitPreviousOrigem = KitOrigemBundle & { reativado: number | null };

/**
 * #8235 — decide que bundle de origem gravar numa reingestão do Kit.
 *
 * O worker `reativar` sobrescrevia `fields.utm_*` com a UTM de reativação
 * (`brevo-diaria`) no clique do Confirmar, e a ingestão diária copiava isso
 * pro store — a origem paga do teste 2608 sumia um dia depois do clique.
 *
 * Regra: se a linha anterior tem `utm_source` (ou `source`, linhas pré-#7207)
 * FORA de `REATIVACAO_UTM_SOURCES` e o valor novo está DENTRO, mantém o
 * bundle anterior inteiro (utm_*, source, referring_site, origem_cadastro —
 * todos vieram juntos no mesmo upsert do worker) e marca `reativado = true`.
 *
 * `reativado` é pegajoso: uma vez `1`, continua `true` nas rodadas seguintes
 * (o `ON CONFLICT` do `upsertSubscription` gravaria `null` por cima, já que a
 * ingestão do Kit não tem outro sinal pra esse campo). Como a linha
 * preservada fica com a origem original, a regra acima também volta a casar
 * em toda rodada enquanto o Kit seguir com `brevo-diaria`. Sem reativação,
 * `reativado` fica `null` (comportamento anterior). @pure
 */
export function resolveKitOrigemOnReativacao(
  previous: KitPreviousOrigem | null,
  incoming: KitOrigemBundle,
): { fields: KitOrigemBundle; reativado: boolean | null } {
  const reativacao = new Set(REATIVACAO_UTM_SOURCES.map(normalizeKey));
  const prevSource = normalizeKey(previous?.utm_source ?? previous?.source);
  const newSource = normalizeKey(incoming.utm_source);
  const jaReativado = previous?.reativado === 1;

  if (previous && prevSource !== "__none__" && !reativacao.has(prevSource) && reativacao.has(newSource)) {
    return {
      fields: {
        source: previous.source ?? previous.utm_source,
        utm_source: previous.utm_source ?? previous.source,
        utm_medium: previous.utm_medium,
        utm_campaign: previous.utm_campaign,
        utm_channel: previous.utm_channel,
        utm_term: previous.utm_term,
        utm_content: previous.utm_content,
        referring_site: previous.referring_site,
        origem_cadastro: previous.origem_cadastro,
      },
      reativado: true,
    };
  }
  return { fields: incoming, reativado: jaReativado ? true : null };
}

/** #17829: menor = fala pela pessoa. Ativo, depois saído, depois o resto: só
 *  um cadastro ativo desfaz uma saída, grafia nova `inactive` não. */
function kitRosterStateRank(state: string | null | undefined): number {
  if (state === "active") return 0;
  return state != null && KIT_EXITED_STATES.has(state) ? 1 : 2;
}

/** `created_at` como número; ausente ou ilegível vai para o fim. */
function kitCreatedAtMs(sub: KitSubscriberSummary): number {
  const ms = Date.parse(sub.created_at ?? "");
  return Number.isNaN(ms) ? Number.MAX_SAFE_INTEGER : ms;
}

/** Ordem entre ids do Kit da mesma pessoa: estado, cadastro mais antigo, id. */
function compareKitRosterEntries(a: KitSubscriberSummary, b: KitSubscriberSummary): number {
  return (
    kitRosterStateRank(a.state) - kitRosterStateRank(b.state) ||
    kitCreatedAtMs(a) - kitCreatedAtMs(b) ||
    a.id - b.id
  );
}

/**
 * Ingerir o ROSTER completo do Kit — 1 `subscriber` + 1 `subscription` +
 * (no mínimo) 1 evento `subscribe` por assinante, gravados via
 * `upsertSubscription`/`recordEvent`. Não classifica (F1/F4 fazem isso na
 * leitura); grava a atribuição CRUA como veio do Kit.
 *
 * **De onde sai cada campo (contrato explícito, #7174; `utm_source`/
 * `utm_term`/`utm_content` somados em #7207):**
 * - `external_id` ← `id`; `status` ← `state`; `entered_at` ← `created_at`;
 *   identidade ← `email_address`.
 * - `utm_source`/`utm_medium`/`utm_campaign`/`utm_channel`/`utm_term`/
 *   `utm_content`/`referring_site`/`origem_cadastro` ← **`fields` (custom
 *   fields), NUNCA `attribution`** (o bloco `attribution` vem sempre mas
 *   com UTM nulo — ver a docstring corrigida de `KitSubscriberAttribution`
 *   em `kit-subscribers.ts`). `source` (legado, #7174) continua gravando o
 *   mesmo `fields.utm_source` que `utmSource` (coluna nova, #7207) —
 *   duplicado de propósito, ver docstring de `SubscriptionFields.utmSource`
 *   em `diaria-subscribers-db.ts` pra por que as 2 colunas coexistem.
 *
 * Idempotente: `upsertSubscription` faz `ON CONFLICT DO UPDATE` (nunca
 * duplica linha), `recordEvent` faz `INSERT OR IGNORE` sobre a chave
 * natural `email:subscribe:{created_at}` (nunca duplica evento).
 *
 * Vários ids do Kit no mesmo `subscriber_id` (variantes de Gmail, #17829): a
 * linha única de `subscription` sai de um só (`compareKitRosterEntries`), com
 * `entered_at` do cadastro mais antigo. Eventos (`subscribe`, `unsub`) e
 * atributos saem de cada id; `unsub` não se repete enquanto o anterior daquela
 * grafia estiver aberto (`hasOpenKitUnsub`; ela fecha ao ser vista `active` ou
 * `inactive`). O roster é processado por ordem de
 * cadastro, então o agrupamento não depende da ordem em que a API o devolve.
 *
 * Não classifica interno/teste — mesma disciplina do resto do épico: quem
 * agrega filtra (`filterInternalAndTestSubscribers`), a captura grava todo
 * mundo.
 */
export function ingestKitRoster(
  db: DatabaseSync,
  subscribers: readonly KitSubscriberSummary[],
  now: string = new Date().toISOString(),
): KitRosterIngestResult {
  let subscriptionsWritten = 0;
  let subscribeNew = 0;
  let subscribeKnown = 0;
  let unsubNew = 0;
  let unsubKnown = 0;
  let attributesWritten = 0;

  // #13268: numa transação só (1 fsync por chamada, não 1 por linha).
  runInTransaction(db, () => {
    const entries: Array<{ sub: KitSubscriberSummary; email: string; subscriberId: number }> = [];
    const representative = new Map<number, KitSubscriberSummary>();
    const enteredAt = new Map<number, string>();
    const oldestFirst = [...subscribers].sort((a, b) => kitCreatedAtMs(a) - kitCreatedAtMs(b) || a.id - b.id);
    for (const sub of oldestFirst) {
      const email = sub.email_address.trim().toLowerCase();
      if (!email) continue;

      const subscriberId = ensureSubscriber(db, "kit", String(sub.id), email, now);
      entries.push({ sub, email, subscriberId });
      if (sub.created_at && !enteredAt.has(subscriberId)) enteredAt.set(subscriberId, sub.created_at);
      const current = representative.get(subscriberId);
      if (!current || compareKitRosterEntries(sub, current) < 0) representative.set(subscriberId, sub);
    }
    // O representante vai por último: nos atributos repetidos, o dele vence.
    const speaks = (e: (typeof entries)[number]) => representative.get(e.subscriberId) === e.sub;
    entries.sort((a, b) => Number(speaks(a)) - Number(speaks(b)));
    // Saída registrada sem evento (linha reconstruída por backfill): nesta
    // rodada nenhum id do subscriber grava `unsub`, pra não datar de hoje uma
    // saída antiga. A linha não diz qual id saiu: se outro id estiver ativo, o
    // upsert a reescreve como ativa e, da rodada seguinte em diante, um id
    // ainda saído grava `unsub` com a data daquela captura.
    // Lido antes de qualquer upsert desta rodada.
    const exitedWithoutEvent = new Set<number>();
    const silentExit = db.prepare(
      `SELECT 1 FROM subscription s
        WHERE s.subscriber_id = ? AND s.platform = 'kit' AND s.exited_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM event e
                           WHERE e.subscriber_id = s.subscriber_id AND e.platform = 'kit' AND e.type = 'unsub')`,
    );
    for (const id of representative.keys()) {
      if (silentExit.get(id) !== undefined) exitedWithoutEvent.add(id);
    }

    for (const entry of entries) {
      const { sub, email, subscriberId } = entry;
      if (sub.created_at) {
        const { inserted } = recordEvent(db, {
          subscriberId,
          platform: "kit",
          type: "subscribe",
          externalEventId: `${email}:subscribe:${sub.created_at}`,
          ts: sub.created_at,
        });
        if (inserted) subscribeNew++;
        else subscribeKnown++;
      }
      for (const attr of extractKitFieldAttributes(sub)) {
        upsertAttribute(db, subscriberId, "kit", attr.key, attr.value, now);
        attributesWritten++;
      }
      const status = sub.state ?? null;
      const exited = status != null && KIT_EXITED_STATES.has(status);

      // O Kit não expõe quando a pessoa saiu, só o estado atual, repetido em
      // toda rodada; a chave do evento leva o dia da captura, então sem este
      // teste haveria um `unsub` novo por dia (#7222 finding 1).
      // Fecha só o evento da própria grafia: uma grafia nova `inactive` não
      // mexe na saída de outra.
      if (status === "active" || status === "inactive") closeKitUnsubs(db, subscriberId, email);
      else if (exited) {
        if (exitedWithoutEvent.has(subscriberId) || hasOpenKitUnsub(db, subscriberId, email, sub.created_at ?? null)) {
          unsubKnown++;
        } else {
          const { inserted } = recordEvent(db, {
            subscriberId,
            platform: "kit",
            type: "unsub",
            externalEventId: `${email}:unsub:${status}:${now.slice(0, 10)}`,
            ts: now,
          });
          if (inserted) unsubNew++;
          else unsubKnown++;
        }
      }
      if (!speaks(entry)) continue;

      const fields = sub.fields ?? {};

      const previousSubscription = db
        .prepare(
          `SELECT source, utm_source, utm_medium, utm_campaign, utm_channel,
                  utm_term, utm_content, referring_site, origem_cadastro, reativado
           FROM subscription WHERE subscriber_id = ? AND platform = 'kit'`,
        )
        .get(subscriberId) as KitPreviousOrigem | undefined;

      // #8235: rede de segurança do store — sobrescrita de origem pelo
      // reativar que tenha escapado do worker não apaga a origem gravada aqui.
      const origem = resolveKitOrigemOnReativacao(previousSubscription ?? null, {
        source: fields.utm_source ?? null,
        utm_source: fields.utm_source ?? null,
        utm_medium: fields.utm_medium ?? null,
        utm_campaign: fields.utm_campaign ?? null,
        utm_channel: fields.utm_channel ?? null,
        utm_term: fields.utm_term ?? null,
        utm_content: fields.utm_content ?? null,
        referring_site: fields.referring_site ?? null,
        origem_cadastro: fields.origem_cadastro ?? null,
      });

      upsertSubscription(
        db,
        subscriberId,
        "kit",
        {
          status,
          enteredAt: enteredAt.get(subscriberId) ?? null,
          exitedAt: exited ? now : null,
          source: origem.fields.source,
          utmMedium: origem.fields.utm_medium,
          utmCampaign: origem.fields.utm_campaign,
          utmChannel: origem.fields.utm_channel,
          referringSite: origem.fields.referring_site,
          origemCadastro: origem.fields.origem_cadastro,
          utmSource: origem.fields.utm_source,
          utmTerm: origem.fields.utm_term,
          utmContent: origem.fields.utm_content,
          reativado: origem.reativado,
          // #7179 (F7): série viva do Kit — distingue de "backfill-beehiiv"/
          // "seed-kit" nas linhas reconstruídas pelo backfill histórico.
          origemSerie: "kit-vivo",
        },
        now,
      );
      subscriptionsWritten++;

    }
  });

  return {
    processed: subscribers.length,
    subscriptionsWritten,
    subscribeEvents: { newEvents: subscribeNew, alreadyKnown: subscribeKnown },
    unsubEvents: { newEvents: unsubNew, alreadyKnown: unsubKnown },
    attributesWritten,
  };
}

// ---------------------------------------------------------------------------
// Evento `confirm` (#11846, resíduo da #8543/#8552) — produtor a partir da
// comparação de 2 snapshots diários de estado (`subscriber-state-snapshot.ts`).
// ---------------------------------------------------------------------------

export interface KitConfirmation {
  subscriberId: number;
  platform: "kit";
  externalEventId: string;
  ts: string;
}

/**
 * Transições `inactive -> active` entre 2 snapshots viram confirmação de
 * double opt-in. Só essa direção conta: `cancelled`/`bounced`/`complained ->
 * active` é reativação (outro evento) e `from: null` é cadastro novo, sem
 * estado anterior pra provar que esteve `inactive`.
 *
 * `ts` = dia do snapshot em que a transição APARECEU (`snapshotDate`,
 * `AAAA-MM-DD`, às 12:00Z — meio-dia UTC, 09:00 BRT, cai no mesmo dia
 * civil em UTC e em BRT, então consulta por janela de dia não erra a
 * fronteira; #11973) — aproximação com erro de no máximo 1 dia; o
 * `created_at` do cadastro NÃO serve (é o instante da inscrição, não da
 * confirmação). Chave natural `${email}:confirm:${snapshotDate}`, idempotente
 * com o `INSERT OR IGNORE` de `recordEvent`. Sem e-mail resolvido em
 * `emailById`, o id é pulado (a chave precisa dele). Pura, não escreve.
 */
export function detectKitConfirmations(
  transitions: readonly SubscriberStateTransition[],
  emailById: ReadonlyMap<number, string>,
  snapshotDate: string,
): Array<KitConfirmation & { email: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(snapshotDate)) {
    throw new Error(`detectKitConfirmations: snapshotDate inválido (${snapshotDate}), esperado AAAA-MM-DD`);
  }
  const out: Array<KitConfirmation & { email: string }> = [];
  for (const t of transitions) {
    if (t.from !== "inactive" || t.to !== "active") continue;
    const email = emailById.get(t.id)?.trim().toLowerCase();
    if (!email) continue;
    out.push({
      subscriberId: t.id,
      email,
      platform: "kit",
      externalEventId: `${email}:confirm:${snapshotDate}`,
      ts: `${snapshotDate}T12:00:00.000Z`,
    });
  }
  return out;
}

/** Grava os eventos `confirm` de `detectKitConfirmations` no store.
 *  Idempotente: reexecutar o mesmo dia não duplica. */
export function ingestKitConfirmations(
  db: DatabaseSync,
  transitions: readonly SubscriberStateTransition[],
  emailById: ReadonlyMap<number, string>,
  snapshotDate: string,
  now: string = new Date().toISOString(),
): { newEvents: number; alreadyKnown: number } {
  let newEvents = 0;
  let alreadyKnown = 0;
  // #13268: numa transação só (1 fsync por chamada, não 1 por linha).
  runInTransaction(db, () => {
    for (const c of detectKitConfirmations(transitions, emailById, snapshotDate)) {
      const subscriberId = ensureSubscriber(db, "kit", String(c.subscriberId), c.email, now);
      const { inserted } = recordEvent(db, {
        subscriberId,
        platform: "kit",
        type: "confirm",
        externalEventId: c.externalEventId,
        ts: c.ts,
      });
      if (inserted) newEvents++;
      else alreadyKnown++;
    }
  });
  return { newEvents, alreadyKnown };
}

/** Quantos pares de snapshots consecutivos `ingestKitConfirmationsFromSnapshots`
 *  relê por execução (#11846). 7 pares = 8 dias de snapshot: cobre uma semana
 *  de ingestão perdida sem reler o histórico inteiro todo dia. */
export const CONFIRM_SNAPSHOT_PAIRS_DEFAULT = 7;

export interface KitConfirmationsFromSnapshotsResult {
  /** Datas (do snapshot MAIS NOVO de cada par) efetivamente comparadas. */
  datesProcessed: string[];
  newEvents: number;
  alreadyKnown: number;
  /** Transições `inactive -> active` puladas por falta de e-mail em
   *  `emailById` — visível pro chamador em vez de sumir em silêncio. */
  skippedNoEmail: number;
}

/**
 * Liga o produtor do evento `confirm` (#11846) aos snapshots diários gravados
 * por `scripts/subscriber-state-snapshot.ts`: compara os `maxPairs` últimos
 * pares de snapshots consecutivos sob `root` e grava, via
 * `ingestKitConfirmations`, cada transição `inactive -> active` com `ts` no
 * dia do snapshot mais novo do par. Reler pares já processados é inofensivo
 * (chave natural + `INSERT OR IGNORE`), então uma execução perdida é
 * recuperada na seguinte, dentro da janela. `root` ausente ou com menos de 2
 * snapshots = nada a fazer (zeros), nunca erro. Lê só disco local e escreve
 * só no `db`.
 */
export function ingestKitConfirmationsFromSnapshots(
  db: DatabaseSync,
  root: string,
  emailById: ReadonlyMap<number, string>,
  opts: { maxPairs?: number; now?: string } = {},
): KitConfirmationsFromSnapshotsResult {
  const maxPairs = opts.maxPairs ?? CONFIRM_SNAPSHOT_PAIRS_DEFAULT;
  const now = opts.now ?? new Date().toISOString();
  const dates = listSubscriberStateSnapshotDates(root);
  const window = dates.slice(Math.max(0, dates.length - (maxPairs + 1)));
  const result: KitConfirmationsFromSnapshotsResult = { datesProcessed: [], newEvents: 0, alreadyKnown: 0, skippedNoEmail: 0 };
  if (window.length < 2) return result;
  let prev = readSubscriberStateSnapshotFile(root, window[0]);
  for (let i = 1; i < window.length; i++) {
    const date = window[i];
    const curr = readSubscriberStateSnapshotFile(root, date);
    // Snapshot vazio (arquivo ausente/corrompido) não serve de base nem de
    // alvo: comparar contra ele faria todo mundo "aparecer" (from: null) ou
    // esconderia a transição. Pula o par e mantém o último snapshot válido.
    if (curr.length === 0) continue;
    if (prev.length > 0) {
      const transitions = diffSubscriberStateSnapshots(prev, curr);
      const r = ingestKitConfirmations(db, transitions, emailById, date, now);
      const confirmTransitions = transitions.filter((t) => t.from === "inactive" && t.to === "active").length;
      result.datesProcessed.push(date);
      result.newEvents += r.newEvents;
      result.alreadyKnown += r.alreadyKnown;
      result.skippedNoEmail += confirmTransitions - r.newEvents - r.alreadyKnown;
    }
    prev = curr;
  }
  return result;
}
