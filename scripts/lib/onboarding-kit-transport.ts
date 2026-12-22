/**
 * onboarding-kit-transport.ts (#7922)
 *
 * Núcleo PURO da fatia 1/N da migração do TRANSPORTE do onboarding
 * (Brevo → Kit broadcasts segmentados). Decisão do editor (#7922, 10/09/2026):
 * o cadastro/cadência/estado continuam no servidor (`onboarding-state.ts`,
 * `onboarding-store.ts`, ambos reusados sem modificação de comportamento —
 * só ganharam `selectCandidatesNeedingRefresh` exportada, extração 1:1 de
 * `onboarding-welcome-run.ts`); o que muda é COMO o e-mail sai: em vez de
 * `POST /smtp/email` (Brevo transacional) ou `POST /emailCampaigns` (Brevo
 * campanha), este módulo monta LOTES segmentados por tag do Kit e cria
 * broadcasts via `kit-broadcasts.ts` (`createBroadcast`/`updateBroadcast`/
 * `deleteBroadcast`, já existentes — não reconstrói a integração).
 *
 * Este arquivo é só DECISÃO — zero I/O direto. O único ponto que toca rede é
 * `reconcileLotWithKit`, e mesmo esse recebe a chamada de rede INJETADA
 * (`fetchBroadcast`), pelo mesmo motivo de todo o resto do módulo: testável
 * sem mockar `fetch`. O executor (`scripts/onboarding-kit-transport-run.ts`)
 * é quem chama a API de verdade e persiste o resultado no store.
 *
 * ## Por que "lote", não "1 broadcast por assinante" (issue, "Envio
 * segmentado e segurança")
 *
 * Ao contrário do Brevo transacional (que despacha 1 e-mail por assinante,
 * imediatamente), o Kit não tem endpoint de envio individual — só broadcasts
 * segmentados por `subscriber_filter` (tag/segment). A issue já antecipa
 * isso: "criar público dedicado e estável por etapa/lote". Este módulo
 * agrupa TODOS os destinatários que venceram uma etapa (email1/email2/email3)
 * NUMA RODADA num único lote, tageado com um nome DETERMINÍSTICO e ESTÁVEL
 * (`onboarding-{kind}-{data}-{seq}`) — nunca reusa uma tag mutável entre
 * campanhas pendentes (issue, "Não reutilizar uma tag mutável entre
 * campanhas pendentes"): cada lote nasce com a SUA tag, criada uma vez.
 *
 * ## Guards de segurança que este módulo TORNA ESTRUTURAIS (não só prosa)
 *
 * - **Filtro vazio/base inteira**: `buildOnboardingLotFilter` só aceita um
 *   `tagId` numérico válido e devolve `KitSubscriberFilter` (a tupla
 *   NÃO-VAZIA de `kit-broadcasts.ts`, #7651) — nunca `KitAudienceFilter`
 *   (que também aceitaria `AllSubscribersFilter`). Um caller deste módulo
 *   não consegue, nem por acidente de tipo, montar um broadcast de
 *   onboarding que mire a base inteira.
 * - **`public: false`**: `buildOnboardingBroadcastInput` embute o campo
 *   incondicionalmente — não é parâmetro, não há como um caller pedir
 *   `public: true` por engano (issue: "não publicar onboarding no arquivo
 *   público da Kit").
 * - **E-mail 3 (D+10) sai automático desde 20/10/2026** (decisão do editor
 *   na #7922, que revoga o "e-mail 3 permanece rascunho com aprovação humana"
 *   do corpo original da issue): `buildOnboardingBroadcastInput` trata os 3
 *   kinds igual — o `send_at` do caller vale também pro e-mail 3, e o lote é
 *   confirmado pela mesma releitura dos e-mails 1/2. A elegibilidade (abriu
 *   pelo menos 1 edição até D+10, #7599) continua em `buildRunPlan`, e a
 *   exclusão de `seeded_by` em `selectEligibleKitRecipients`.
 * - **Coortes #7665/#7675 excluídas da seleção automática**: `seeded_by`
 *   (campo que `onboarding-store.ts`/o modo dirigido #7674 já gravam pra
 *   essas duas recuperações manuais) é motivo de exclusão em
 *   `selectEligibleKitRecipients` — nunca entram num lote automático desta
 *   migração (issue: "Excluir essas coortes da seleção automática").
 * - **Idempotência/reconciliação**: `decideLotReconciliation` nunca deixa
 *   recriar um lote com broadcast já criado — só permite recriar quando o
 *   lote anterior travou ANTES de criar o broadcast (crash entre tag e
 *   broadcast) E já passou da janela de stale. Um lookup que FALHA
 *   (`reconcileLotWithKit` propaga o erro do `fetchBroadcast` injetado)
 *   nunca é tratado como "não existe, pode recriar" — o broadcast_id
 *   persistido continua lá, e a próxima chamada de `decideLotReconciliation`
 *   volta a ver "reuse", nunca "create".
 *
 *   **Risco residual CONHECIDO, não fechado (gap #1 do #7922, achado em
 *   auditoria pós-merge da fatia 1/N — ver `recreate_after_timeout` abaixo
 *   e `test/onboarding-kit-transport-run-lock-7922.test.ts`):**
 *   `recreate_after_timeout` só sabe que "o registro LOCAL não tem
 *   `broadcast_id`" — nunca "o Kit também não tem o broadcast". Se o
 *   `POST /broadcasts` anterior teve SUCESSO no servidor do Kit mas o
 *   PROCESSO local morreu (crash, timeout de rede, container reciclado)
 *   antes de `broadcast_id` ser persistido, não existe hoje nenhuma forma de
 *   descobrir isso: `kit-broadcasts.ts`/`kit-client.ts` não expõem busca de
 *   broadcast por nome/tag (`listBroadcasts` só filtra por `status`/paginação;
 *   `getBroadcast` devolve `subscriber_filter` como campo OPCIONAL cujo eco
 *   pelo `GET /broadcasts/{id}` nunca foi confirmado ao vivo — ver a
 *   docstring de `KitBroadcastDetail.subscriber_filter`). Sem essa
 *   capacidade, `claimLot` (`scripts/onboarding-kit-transport-run.ts`) NUNCA
 *   tenta reconciliar por nome/tag antes de recriar — só troca a identidade
 *   do lote (`rebuildLotPlanForRecreate`, seq incrementado) pra pelo menos
 *   nunca reusar a MESMA tag de um possível broadcast órfão, e preserva o
 *   registro velho no store (nunca sobrescrito) como evidência de auditoria.
 *   Isso reduz a chance de colisão de tag mas **não elimina o risco de
 *   e-mail duplicado** nesse cenário específico (resposta perdida
 *   pós-sucesso) — fechar de verdade exigiria uma capacidade de busca por
 *   nome/tag que a API do Kit, tal como hoje coberta neste repo, não tem.
 */

import { buildTagFilter, type CreateBroadcastInput, type KitSubscriberFilter } from "./kit-broadcasts.ts";
import type { KitBroadcastSummary } from "./kit-client.ts";
import type { OnboardingEntry } from "./onboarding-store.ts";
import { KIT_ONBOARDING_DESCRIPTION_PREFIX } from "./shared/kit-extra-send.ts"; // #15087

// ---------------------------------------------------------------------------
// Lotes — identidade e tipos
// ---------------------------------------------------------------------------

export type OnboardingKitLotKind = "email1" | "email2" | "email3";

/**
 * Estado local do lote. Espelha (mas não é idêntico a) `KitBroadcastSummary["status"]`
 * — ver `mapKitBroadcastStatusToLocal` para a tradução. `pending` é um
 * estado LOCAL sem equivalente no Kit: existe entre "decidimos criar este
 * lote" e "o broadcast foi confirmado criado" — é justamente a janela onde
 * um crash pode deixar a tag criada sem o broadcast (ou vice-versa), o
 * cenário que a reconciliação existe para fechar.
 */
export type OnboardingKitLotStatus =
  | "pending"
  | "created"
  | "scheduled"
  | "completed"
  | "cancelled";

export interface OnboardingKitLot {
  lot_id: string;
  kind: OnboardingKitLotKind;
  tag_name: string;
  tag_id: number | null;
  broadcast_id: number | null;
  recipient_subscription_ids: string[];
  recipient_emails: string[];
  status: OnboardingKitLotStatus;
  /** ISO — quando este REGISTRO local nasceu (não quando o broadcast foi
   *  confirmado criado no Kit) — base da janela de stale em `decideLotReconciliation`. */
  created_at: string;
  send_at: string | null;
  last_reconciled_at: string | null;
  last_error: string | null;
  /**
   * #7922 (fleet review do alarme de continuidade): `true` quando o broadcast
   * de e-mail 1/2 foi criado mas a RELEITURA no Kit não confirmou o
   * agendamento (sem `send_at` ecoado) E o `deleteBroadcast` de limpeza
   * falhou — o rascunho ficou no Kit, mas nunca vai sair sozinho. Um lote
   * assim NÃO conta como confirmado (`hasConfirmedKitLotForEntry`) nem
   * bloqueia a Brevo no rollback (`filterBrevoPlanForKitCutover`): as
   * entradas voltam ao plano em vez de ficarem presas. Some quando um
   * `--reconcile` vir o broadcast agendado/enviado (`reconcileLotWithKit`).
   * Ausente = comportamento anterior.
   */
  schedule_failed?: boolean;
  /**
   * #9487: id da conta Kit (`GET /account` → `account.id`, normalizado pra
   * string) que criou o broadcast deste lote, gravado na criação. Um 404 na
   * releitura só prova "broadcast apagado" se a conta ATUAL for esta — com a
   * chave de OUTRA conta, todo broadcast dá 404 e cancelar o lote mandaria o
   * e-mail em dobro. Ausente (lote legado, ou `/account` falhou na criação) =
   * 404 nunca cancela (`confirmOrCleanUpScheduledLot` → `unverified`).
   */
  kit_account_id?: string;
  /**
   * #16113: `lot_id` do lote CONFIRMADO (com broadcast) que passou a cobrir
   * todos os destinatários deste lote `pending` abandonado (guard de audiência
   * barrou, a rodada seguinte reenviou as pessoas num lote novo). Só marca: o
   * `status` não muda (`cancelled` desfaria `email{N}_sent_at` do lote novo em
   * `applyKitLotToEntries`). Ausente = lote ainda aberto.
   */
  superseded_by?: string;
  /**
   * #16113: ISO da última tentativa/retentativa do lote ainda `pending` na
   * rodada em curso, gravada sob o lock a cada passo. `decideLotReconciliation`
   * mede a idade pelo mais recente entre `created_at` e este campo, então uma
   * rodada que ainda está retentando o lote nunca parece "parada" (senão uma
   * rodada concorrente o recriaria com as mesmas pessoas). `created_at` não
   * muda: `markSupersededPendingLots` compara por ele.
   */
  last_attempt_at?: string;
}

/** #16113: instante da última atividade do lote (o mais recente entre
 *  `created_at` e `last_attempt_at`); NaN se nenhum é legível. @pure */
export function lotLastActivityMs(lot: Pick<OnboardingKitLot, "created_at" | "last_attempt_at">): number {
  const created = Date.parse(lot.created_at);
  const attempt = lot.last_attempt_at != null ? Date.parse(lot.last_attempt_at) : NaN;
  if (Number.isFinite(created) && Number.isFinite(attempt)) return Math.max(created, attempt);
  return Number.isFinite(created) ? created : NaN;
}

/**
 * #16159/#16168: lote gravado logo depois do `createBroadcast` por uma rodada que
 * pode ainda estar conferindo/agendando o rascunho: `created` (sem
 * `schedule_failed`) com atividade (`last_attempt_at`) há menos de
 * `LOT_STALE_AFTER_MS`. A releitura (que pode APAGAR o rascunho) não o toca
 * enquanto isso. `schedule_failed` nunca é "em andamento" (a rodada já encerrou o
 * trabalho nele; o rascunho órfão é sempre relido). Fonte única da escada
 * (`reconcileOpenLots`) e das sequências de apoio/formulário. @pure
 */
export function isLotInFlight(
  lot: Pick<OnboardingKitLot, "status" | "schedule_failed" | "last_attempt_at">,
  nowMs: number,
  staleAfterMs: number = LOT_STALE_AFTER_MS,
): boolean {
  if (lot.status !== "created" || lot.schedule_failed === true || lot.last_attempt_at == null) return false;
  const at = Date.parse(lot.last_attempt_at);
  return Number.isFinite(at) && nowMs - at < staleAfterMs;
}

/**
 * #10604/#10605: forma de um lote cujo `kind` não é necessariamente uma etapa
 * da escada de boas-vindas — as sequências de apoio (D+30/90/180/360) e de
 * formulário (`onboarding-followup.ts`) reusam a mesma maquinaria segura de
 * criação/agendamento (`runProductionKitLot`), que nunca lê `kind` para
 * decidir nada (só tag, destinatários e broadcast). `OnboardingKitLot` é
 * atribuível a este tipo.
 */
export type KitBroadcastLot = Omit<OnboardingKitLot, "kind"> & { kind: string };

/** `yyyy-mm-dd` (dia BRT do run) + kind + sequência dentro do dia — 1 lote
 *  por etapa por dia é o caso normal (todos os vencidos da rodada entram
 *  juntos); `seq` existe só para o raro caso de precisar mais de 1 lote no
 *  mesmo dia/etapa (ex: reconciliação abriu um novo após stale — o único
 *  produtor de `seq > 1` é `rebuildLotPlanForRecreate`/`nextLotSeq` abaixo,
 *  chamado por `claimLot` em `onboarding-kit-transport-run.ts` quando
 *  `decideLotReconciliation` decide `recreate_after_timeout`). */
export function buildLotId(kind: OnboardingKitLotKind, dateIso: string, seq: number): string {
  return `${kind}-${dateIso}-${String(seq).padStart(2, "0")}`;
}

/** Lote Kit mais recente (`created_at` mais alto) que inclui esta
 *  `subscriptionId` pra este `kind` — pode haver mais de 1 histórico após
 *  um `recreate_after_timeout` (#7922); só o mais recente representa o
 *  estado atual, os anteriores ficam como evidência de auditoria no store.
 *
 *  Movido de `onboarding-funnel-report.ts` pro módulo dono do tipo
 *  `OnboardingKitLot` (#8979) — `onboarding-state.ts` (leitura+escrita) e
 *  `onboarding-funnel-report.ts` (só leitura) usam o mesmo, e
 *  `onboarding-funnel-report.ts` já importa de `onboarding-state.ts`;
 *  deixar `findKitLotForEntry` lá criaria import circular quando
 *  `onboarding-state.ts` precisasse dele. `onboarding-funnel-report.ts`
 *  re-exporta o símbolo pra não quebrar os importadores existentes. */
export function findKitLotForEntry(
  lots: readonly OnboardingKitLot[],
  kind: OnboardingKitLotKind,
  subscriptionId: string,
): OnboardingKitLot | null {
  let latest: OnboardingKitLot | null = null;
  for (const lot of lots) {
    if (lot.kind !== kind) continue;
    if (!lot.recipient_subscription_ids.includes(subscriptionId)) continue;
    if (latest == null || lot.created_at > latest.created_at) latest = lot;
  }
  return latest;
}

// ---------------------------------------------------------------------------
// #9014/#9059: gravar de volta na entry o que um lote Kit enviou/preparou
// ---------------------------------------------------------------------------

/** Status de lote que conta como "broadcast confirmado no Kit" para fins de
 *  DEDUP (`hasConfirmedKitLotForEntry` usa `broadcast_id != null` e não
 *  cancelado — inclui `created`). */
const CONFIRMED_LOT_STATUSES: ReadonlySet<OnboardingKitLotStatus> = new Set(["created", "scheduled", "completed"]);

/**
 * #9060 item 3: status que autorizam gravar `email{1,2}_sent_at`. `created`
 * (broadcast em RASCUNHO no Kit — `mapKitBroadcastStatusToLocal("draft")`)
 * NÃO conta: o e-mail não vai sair sozinho, e ancorar a régua
 * (`reguaAnchorSec` = `email1_sent_at`) num rascunho faria o e-mail 2/3 sair
 * pra quem nunca recebeu o 1. Fail-closed: a entrada continua sem
 * `sent_at`, mas também não entra num lote novo — `hasConfirmedKitLotForEntry`
 * (dedup) segue contando `created` —, e o próximo `--reconcile` que vir o
 * broadcast `scheduled`/`completed` grava o envio.
 */
const SENT_LOT_STATUSES: ReadonlySet<OnboardingKitLotStatus> = new Set(["scheduled", "completed"]);

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * #9060 item 2: `true` só para timestamp ISO 8601 completo (data + hora +
 * fuso) que `Date.parse` aceita. `send_at` vem do Kit sem validação; um valor
 * não-ISO (ou vazio) gravado em `email1_sent_at` quebraria a âncora da régua
 * (`reguaAnchorSec` devolve `null` → e-mail 2/3 nunca saem) ou, pior, seria
 * aceito por `Date.parse` num formato ambíguo dependente de locale.
 *
 * @pure
 */
export function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && ISO_TIMESTAMP_RE.test(value) && Number.isFinite(Date.parse(value));
}

/**
 * Existe algum lote Kit (de QUALQUER dia) desta etapa, com broadcast já
 * confirmado (`broadcast_id` gravado) e não cancelado, que contém esta
 * entrada? Defesa em profundidade do #9014 sobre o plano Kit: mesmo que a
 * marcação de `email{1,2}_sent_at` falhe (crash entre `createBroadcast` e a
 * escrita), a entrada nunca entra num lote novo no dia seguinte.
 *
 * Diferente de `findKitLotForEntry` (que devolve só o MAIS RECENTE), varre
 * todos — um lote recriado/cancelado mais novo não pode esconder um lote
 * anterior que de fato enviou. Lote `pending` sem `broadcast_id` não conta:
 * é a janela de retry do mesmo dia (`decideLotReconciliation`), e contá-lo
 * aqui prenderia a entrada pra sempre depois de uma falha de criação.
 *
 * @pure
 */
export function hasConfirmedKitLotForEntry(
  lots: readonly OnboardingKitLot[],
  kind: OnboardingKitLotKind,
  subscriptionId: string,
): OnboardingKitLot | null {
  for (const lot of lots) {
    if (lot.kind !== kind) continue;
    if (lot.broadcast_id == null || lot.status === "cancelled") continue;
    // #7922: broadcast que nunca foi agendado (e cuja limpeza falhou) não
    // confirma nada — senão as entradas ficariam presas pra sempre.
    if (lot.schedule_failed === true) continue;
    if (!lot.recipient_subscription_ids.includes(subscriptionId)) continue;
    return lot;
  }
  return null;
}

/**
 * #16113: marca `superseded_by` nos lotes `pending` sem broadcast cujos
 * destinatários já estão TODOS num lote confirmado do mesmo kind, criado depois
 * deles. Devolve os `lot_id` marcados. Idempotente; muta `lots`.
 *
 * @pure
 */
export function markSupersededPendingLots(lots: Record<string, OnboardingKitLot>): string[] {
  const all = Object.values(lots);
  const marked: string[] = [];
  for (const old of all) {
    if (old.status !== "pending" || old.broadcast_id != null || old.superseded_by != null) continue;
    if (old.recipient_subscription_ids.length === 0) continue;
    const newer = all.find(
      (l) =>
        l.lot_id !== old.lot_id &&
        l.kind === old.kind &&
        l.created_at > old.created_at &&
        old.recipient_subscription_ids.every((id) => hasConfirmedKitLotForEntry([l], old.kind, id) != null),
    );
    if (newer == null) continue;
    old.superseded_by = newer.lot_id;
    marked.push(old.lot_id);
  }
  return marked;
}

/**
 * #9014/#9059: aplica o estado de um lote Kit nas entries do store — a peça
 * que faltava pra `buildRunPlan` enxergar o que o Kit já enviou/preparou. Sem
 * isto a mesma pessoa entrava num lote NOVO todo dia (e-mail 1/2 por
 * `email{N}_sent_at == null`; e-mail 3 por `email3_state === "pending"`), e a
 * régua (`reguaAnchorSec` = `email1_sent_at`) nunca ancorava.
 *
 * E-mail 1/2:
 *   - Lote `scheduled`/`completed` com `broadcast_id` (#9060 item 3: `created`
 *     = rascunho não conta): grava `email{N}_sent_at` (= `send_at` do
 *     broadcast se for ISO válido — #9060 item 2 —, senão `nowIso`) e
 *     `email{N}_kit_lot_id` em cada destinatário cujo campo ainda é `null` —
 *     nunca sobrescreve um envio já registrado (idempotente em reconcile). No
 *     e-mail 1 grava também `email1_transport = "kit"` (#9015).
 *   - Lote `cancelled`: desfaz a marcação SÓ nas entries cujo
 *     `email{N}_kit_lot_id` aponta pra este lote — a entrada volta a ser
 *     devida e é replanejada (mesma semântica de #8979: cancelado não conta).
 *
 * E-mail 3 (#9059):
 *   - Lote `created`/`scheduled`/`completed` com `broadcast_id`: grava
 *     `email3_state = "campaign_created"` + `email3_decided_at` (= `nowIso`,
 *     a decisão, não o envio) + `email3_kit_lot_id` SÓ em entries ainda
 *     `pending` — nunca sobrescreve uma decisão terminal (`skipped_*`) nem uma
 *     campanha Brevo. `created` segue contando (conservador): desde que o
 *     e-mail 3 passou a sair automático (20/10/2026) um lote `created` é um
 *     agendamento ainda não confirmado pela releitura (`unverified`), relido
 *     pela rodada `--send` seguinte (`reconcileOpenLots`) — ou um rascunho
 *     legado de antes da mudança. Marcar já evita um 2º lote pra mesma
 *     pessoa enquanto a releitura não decide.
 *     `email3_campaign_id` (id de campanha BREVO) fica intocado — o broadcast
 *     Kit mora no lote (`findKitLotForEntry`), e gravar um id Kit ali faria o
 *     Studio consultar a Brevo com um id que não é dela.
 *   - Lote `cancelled`, OU `created` com `schedule_failed` (broadcast que a
 *     releitura viu não-agendado e cujo DELETE falhou — o e-mail não sai): volta
 *     `email3_state` a `pending` (e zera `email3_decided_at`) SÓ nas entries
 *     cujo `email3_kit_lot_id` aponta pra este lote. Sem o caso
 *     `schedule_failed`, a entrada marcada quando o lote ainda era `created`
 *     ficaria presa em `campaign_created` sem e-mail nenhum.
 *
 * `pending` (sem broadcast confirmado): no-op em qualquer etapa.
 *
 * Muta `entries` e devolve quantas foram tocadas.
 *
 * @pure (sem I/O — só muta o objeto recebido)
 */
export function applyKitLotToEntries(
  entries: Record<string, OnboardingEntry>,
  lot: OnboardingKitLot,
  nowIso: string,
): number {
  if (lot.kind === "email3") return applyKitEmail3LotToEntries(entries, lot, nowIso);
  const sentField = lot.kind === "email1" ? "email1_sent_at" : "email2_sent_at";
  const lotField = lot.kind === "email1" ? "email1_kit_lot_id" : "email2_kit_lot_id";
  let touched = 0;

  if (lot.status === "cancelled") {
    for (const subId of lot.recipient_subscription_ids) {
      const entry = entries[subId];
      if (!entry || entry[lotField] !== lot.lot_id) continue;
      entry[sentField] = null;
      delete entry[lotField];
      if (lot.kind === "email1" && entry.email1_transport === "kit") delete entry.email1_transport;
      touched++;
    }
    return touched;
  }

  if (!SENT_LOT_STATUSES.has(lot.status) || lot.broadcast_id == null) return 0;
  const sentAt = isIsoTimestamp(lot.send_at) ? lot.send_at : nowIso;
  for (const subId of lot.recipient_subscription_ids) {
    const entry = entries[subId];
    if (!entry || entry[sentField] != null) continue;
    entry[sentField] = sentAt;
    entry[lotField] = lot.lot_id;
    if (lot.kind === "email1") entry.email1_transport = "kit";
    touched++;
  }
  return touched;
}

function applyKitEmail3LotToEntries(
  entries: Record<string, OnboardingEntry>,
  lot: OnboardingKitLot,
  nowIso: string,
): number {
  let touched = 0;
  // `schedule_failed` só reabre junto com `created` (broadcast rascunho que
  // não pôde ser apagado). Um lote contraditório `scheduled`/`completed` com
  // a flag ainda ligada NUNCA reabre — seria o e-mail 3 em dobro.
  if (lot.status === "cancelled" || (lot.status === "created" && lot.schedule_failed === true)) {
    for (const subId of lot.recipient_subscription_ids) {
      const entry = entries[subId];
      if (!entry || entry.email3_kit_lot_id !== lot.lot_id) continue;
      entry.email3_state = "pending";
      entry.email3_decided_at = null;
      delete entry.email3_kit_lot_id;
      touched++;
    }
    return touched;
  }

  if (!CONFIRMED_LOT_STATUSES.has(lot.status) || lot.broadcast_id == null) return 0;
  for (const subId of lot.recipient_subscription_ids) {
    const entry = entries[subId];
    if (!entry || entry.email3_state !== "pending") continue;
    entry.email3_state = "campaign_created";
    entry.email3_decided_at = nowIso;
    entry.email3_kit_lot_id = lot.lot_id;
    touched++;
  }
  return touched;
}

/** Nome da tag Kit dedicada ao lote — 1:1 com `lot_id`, nunca reusada. */
export function buildLotTagName(lotId: string): string {
  return `onboarding-${lotId}`;
}

// ---------------------------------------------------------------------------
// Seleção de destinatários — "wrong recipient"/"unsubscribe"/"failed lookup"
// ---------------------------------------------------------------------------

export type OnboardingKitIneligibleReason =
  /** Status Kit fresco ≠ "active" no momento da seleção — cobre não
   *  confirmado, cancelado, descadastrado, bounced, complained, e também
   *  "não sei" (lookup falhou e o caller passou `null`, ver docstring de
   *  `kit_state` abaixo — falha de consulta NUNCA autoriza envio). */
  | "status_nao_confirmado"
  /** Sem id numérico do Kit resolvido — não dá pra taguear (nem enviar) sem ele. */
  | "sem_kit_subscriber_id"
  /** `seeded_by` presente — entrada é recuperação manual #7665/#7675,
   *  explicitamente excluída da seleção automática desta migração. */
  | "cohort_excluida_manual";

export interface OnboardingKitCandidate {
  subscription_id: string;
  email: string;
  kit_subscriber_id: number | null;
  /**
   * Estado Kit FRESCO (não cacheado) no momento da seleção — `null` quando o
   * lookup mais recente falhou. `null` é tratado como "não confirmado" (fail
   * -safe): esta é a materialização do requisito da issue "Falha de consulta
   * não autoriza envio" — o candidato some do lote, nunca some do log.
   */
  kit_state: string | null;
  /** Rótulo de recuperação manual (#7674) — presença exclui, ver
   *  `OnboardingKitIneligibleReason.cohort_excluida_manual`. */
  seeded_by?: string | null;
}

/** Único estado Kit que autoriza inclusão num lote de onboarding. */
export const KIT_SENDABLE_STATE = "active";

export interface OnboardingKitSelectionResult {
  eligible: OnboardingKitCandidate[];
  excluded: { candidate: OnboardingKitCandidate; reason: OnboardingKitIneligibleReason }[];
}

/**
 * Filtra candidatos pra um lote — primeira regra que casa vence (ordem
 * importa só para o motivo reportado, nunca para o resultado: um candidato
 * com múltiplos problemas é excluído de qualquer forma).
 */
export function selectEligibleKitRecipients(candidates: OnboardingKitCandidate[]): OnboardingKitSelectionResult {
  const eligible: OnboardingKitCandidate[] = [];
  const excluded: OnboardingKitSelectionResult["excluded"] = [];
  for (const candidate of candidates) {
    if (candidate.seeded_by) {
      excluded.push({ candidate, reason: "cohort_excluida_manual" });
      continue;
    }
    if (candidate.kit_subscriber_id == null) {
      excluded.push({ candidate, reason: "sem_kit_subscriber_id" });
      continue;
    }
    if (candidate.kit_state !== KIT_SENDABLE_STATE) {
      excluded.push({ candidate, reason: "status_nao_confirmado" });
      continue;
    }
    eligible.push(candidate);
  }
  return { eligible, excluded };
}

/**
 * #10610 item 4: exclusões do lote de e-mail 3 que são decisão TERMINAL
 * (`skipped_inactive`): status Kit lido nesta rodada e diferente de `active`.
 * `kit_state: null` (consulta falhou) fica de fora de propósito — é
 * retentável, não "a pessoa saiu". @pure
 */
export function selectEmail3InactiveExclusions(
  excluded: OnboardingKitSelectionResult["excluded"],
): OnboardingKitCandidate[] {
  return excluded
    .filter((x) => x.reason === "status_nao_confirmado" && x.candidate.kit_state != null && x.candidate.kit_state !== KIT_SENDABLE_STATE)
    .map((x) => x.candidate);
}

// ---------------------------------------------------------------------------
// Plano do lote
// ---------------------------------------------------------------------------

export interface OnboardingKitLotPlan {
  lot_id: string;
  kind: OnboardingKitLotKind;
  /** `yyyy-mm-dd` (dia BRT do run) que gerou `lot_id` — mantido explícito
   *  (não só embutido na string `lot_id`) pra `rebuildLotPlanForRecreate`
   *  nunca precisar reconstruir a data por parsing de string. */
  dateIso: string;
  tag_name: string;
  recipient_subscription_ids: string[];
  recipient_emails: string[];
}

/** Monta o PLANO de um lote a partir dos elegíveis já filtrados — não cria
 *  nada, é puro. Lote vazio (0 elegíveis) é um plano válido — o caller
 *  decide se vale a pena materializar (normalmente não: nada a enviar). */
export function planLot(opts: {
  kind: OnboardingKitLotKind;
  dateIso: string;
  seq: number;
  eligible: OnboardingKitCandidate[];
}): OnboardingKitLotPlan {
  const lot_id = buildLotId(opts.kind, opts.dateIso, opts.seq);
  return {
    lot_id,
    kind: opts.kind,
    dateIso: opts.dateIso,
    tag_name: buildLotTagName(lot_id),
    recipient_subscription_ids: opts.eligible.map((c) => c.subscription_id),
    recipient_emails: opts.eligible.map((c) => c.email),
  };
}

/**
 * Lote com o MAIOR `seq` já persistido para `kind`+`dateIso` — o estado
 * "atual" dessa chave pra fins de reconciliação (#7922, gap #4 do audit
 * pós-merge). Existe porque, depois de uma `recreate_after_timeout`, o lote
 * antigo (seq=1, digamos) fica pra trás como registro histórico — quem
 * decide se a PRÓXIMA chamada reusa/bloqueia/recria precisa olhar pro lote
 * MAIS NOVO da chave (seq=2, 3, ...), nunca sempre pro seq=1 fixo. Sem isto,
 * `claimLot` recriaria um lote novo A CADA execução indefinidamente — a
 * reconciliação nunca "veria" que o lote recriado já teve seu broadcast
 * confirmado, porque continuaria checando o slot velho, sempre stale.
 * Nenhum lote pra essa chave → `null`.
 */
export function findLatestLotForKindDate(
  existingLots: Record<string, OnboardingKitLot>,
  kind: OnboardingKitLotKind,
  dateIso: string,
): OnboardingKitLot | null {
  const prefix = `${kind}-${dateIso}-`;
  let latest: OnboardingKitLot | null = null;
  let latestSeq = -1;
  for (const lotEntry of Object.values(existingLots)) {
    if (lotEntry.kind !== kind) continue;
    if (!lotEntry.lot_id.startsWith(prefix)) continue;
    const seq = Number.parseInt(lotEntry.lot_id.slice(prefix.length), 10);
    if (!Number.isFinite(seq)) continue;
    if (seq > latestSeq) {
      latestSeq = seq;
      latest = lotEntry;
    }
  }
  return latest;
}

/**
 * Próximo `seq` livre para `kind`+`dateIso`, dado o mapa de lotes JÁ
 * PERSISTIDOS (`OnboardingStore["kit_transport"]["lots"]`) — 1 + o `seq` do
 * lote mais novo (`findLatestLotForKindDate`; nunca só o lote que originou a
 * decisão de recriar — cobre o caso de 2+ recriações em sequência no mesmo
 * dia/etapa). Nenhum lote existente para a chave → `1` (o caso normal, `seq`
 * nunca usado por nenhum lote real até hoje).
 */
export function nextLotSeq(
  kind: OnboardingKitLotKind,
  dateIso: string,
  existingLots: Record<string, OnboardingKitLot>,
): number {
  const latest = findLatestLotForKindDate(existingLots, kind, dateIso);
  if (latest == null) return 1;
  const prefix = `${kind}-${dateIso}-`;
  const seq = Number.parseInt(latest.lot_id.slice(prefix.length), 10);
  return Number.isFinite(seq) ? seq + 1 : 1;
}

/**
 * Reconstrói o plano de um lote para o caso `recreate_after_timeout` de
 * `decideLotReconciliation` — NUNCA reusa `lot_id`/`tag_name` do lote velho
 * (#7922, gaps #1 e #4 do audit pós-merge da fatia 1/N): a docstring do
 * módulo, seção "Idempotência/reconciliação", explica o porquê — reusar a
 * MESMA tag arrisca colidir com um broadcast que o Kit já tenha criado de
 * verdade para uma tentativa anterior cujo `broadcast_id` nunca chegou a ser
 * persistido localmente (resposta perdida pós-sucesso). `recipient_*`
 * continuam os do plano ORIGINAL (mesmos elegíveis — recriar não muda quem
 * recebe, só a identidade lot_id/tag do lote).
 */
export function rebuildLotPlanForRecreate(
  originalPlan: OnboardingKitLotPlan,
  existingLots: Record<string, OnboardingKitLot>,
): OnboardingKitLotPlan {
  const seq = nextLotSeq(originalPlan.kind, originalPlan.dateIso, existingLots);
  const lot_id = buildLotId(originalPlan.kind, originalPlan.dateIso, seq);
  return {
    ...originalPlan,
    lot_id,
    tag_name: buildLotTagName(lot_id),
  };
}

// ---------------------------------------------------------------------------
// Filtro de audiência — "empty filter"
// ---------------------------------------------------------------------------

/**
 * `subscriber_filter` de um lote de onboarding — só aceita um `tagId`
 * numérico válido, e o tipo de retorno (`KitSubscriberFilter`, a tupla
 * NÃO-VAZIA de `kit-broadcasts.ts`) exclui `AllSubscribersFilter` em tempo
 * de compilação. O `throw` em runtime é defesa em profundidade para quando
 * `tagId` chega como `number` mas inválido (0, negativo, `NaN` por um
 * `resolveTestSendTagId`/criação de tag que falhou silenciosamente) — o
 * tipo por si só não barra esses valores.
 */
export function buildOnboardingLotFilter(tagId: number): KitSubscriberFilter {
  if (!Number.isInteger(tagId) || tagId <= 0) {
    throw new Error(
      `[onboarding-kit-transport] tagId inválido (${tagId}) — recusando montar subscriber_filter de onboarding ` +
        `(#7922: nunca vazio/base inteira).`,
    );
  }
  return buildTagFilter(tagId);
}

// ---------------------------------------------------------------------------
// Payload do broadcast — "public: false" + filtro por tag do lote
// ---------------------------------------------------------------------------

export interface BuildOnboardingBroadcastInputOpts {
  /** Etapa do lote — só entra na `description` (#15087), não muda envio nem filtro; #10604 aceita kinds das sequências de apoio/formulário. */
  kind: string;
  subject: string;
  content: string;
  previewText?: string;
  tagId: number;
  /** ISO — quando agendar o envio. `null` = rascunho. Vale pros 3 kinds
   *  (e-mail 3 automático desde 20/10/2026, ver docstring do módulo). */
  sendAt: string | null;
}

/** Monta o payload de `createBroadcast` (kit-broadcasts.ts) para um lote de
 *  onboarding — `public: false` e o filtro por tag são incondicionais,
 *  nunca dependem de o caller lembrar de passá-los certo. A `description`
 *  (#15087) marca o envio como extra para `isKnownKitExtraSend`: sem ela, o
 *  lote com assunto que case um hub dispara o aviso de edição sem página em
 *  `generate-hub-sources`. */
export function buildOnboardingBroadcastInput(opts: BuildOnboardingBroadcastInputOpts): CreateBroadcastInput {
  return {
    subject: opts.subject,
    content: opts.content,
    preview_text: opts.previewText,
    description: `${KIT_ONBOARDING_DESCRIPTION_PREFIX}${opts.kind}`,
    public: false,
    send_at: opts.sendAt,
    subscriber_filter: buildOnboardingLotFilter(opts.tagId),
  };
}

// ---------------------------------------------------------------------------
// Idempotência / reconciliação — "duas rodadas concorrentes", "timeout após
// criação", "reexecução"
// ---------------------------------------------------------------------------

/** Janela em que um lote SEM broadcast confirmado ainda é considerado "outra
 *  rodada pode estar processando agora" — generosa o bastante para cobrir
 *  criar a tag + taguear N destinatários + criar o broadcast numa conexão
 *  lenta, sem ser tão longa a ponto de travar retry legítimo por muito tempo
 *  depois de um crash real. */
export const LOT_STALE_AFTER_MS = 15 * 60_000;

export type LotReconciliationDecision<L extends KitBroadcastLot = OnboardingKitLot> =
  /** Existe um lote com broadcast já confirmado (criado/agendado/concluído)
   *  — reusa, nunca recria. */
  | { action: "reuse"; lot: L }
  /** Nenhum lote local para esta chave — seguro criar do zero. */
  | { action: "create" }
  /**
   * Lote local sem broadcast confirmado, mas VELHO o bastante (> `LOT_STALE_AFTER_MS`)
   * para presumir que a rodada que o criou morreu antes de terminar.
   *
   * **Correção (#7922, gap #1 do audit pós-merge da fatia 1/N): este
   * comentário antes afirmava que "o executor deve, antes, tentar
   * reconciliar contra o Kit via `reconcileLotWithKit`; só cai aqui se isso
   * também não achar nada" — isso OVERCLAIMA o que de fato acontece.**
   * `reconcileLotWithKit` só tem o que fazer quando `broadcast_id != null`
   * (ver a docstring dela); neste ramo o `staleLot` NUNCA tem `broadcast_id`
   * (se tivesse, o `if` acima já teria devolvido `reuse`) — não há nada pra
   * `reconcileLotWithKit` consultar, e o executor (`claimLot`,
   * `scripts/onboarding-kit-transport-run.ts`) de fato não chama essa
   * função antes de decidir recriar. Ou seja: "seguro recriar" aqui é uma
   * INFERÊNCIA LOCAL sobre idade do registro, nunca uma confirmação de que
   * o Kit também não tem o broadcast — ver o risco residual documentado na
   * docstring do módulo, seção "Idempotência/reconciliação".
   */
  | { action: "recreate_after_timeout"; staleLot: L }
  /** Lote local sem broadcast confirmado e DENTRO da janela de stale — outra
   *  rodada pode estar no meio do processamento agora. Nunca criar em cima. */
  | { action: "blocked_concurrent"; lot: L };

/**
 * Decide o que fazer para uma chave de lote (`lot_id`) dado o registro local
 * existente (ou `null`, se nunca criado). Pura — não consulta o Kit; é o
 * passo ANTES de `reconcileLotWithKit` no fluxo do executor (reconciliar
 * primeiro quando há broadcast_id; só recorrer a este timeout quando não há
 * broadcast_id para reconciliar contra).
 */
export function decideLotReconciliation<L extends KitBroadcastLot = OnboardingKitLot>(
  existingLot: L | null,
  nowMs: number,
  staleAfterMs: number = LOT_STALE_AFTER_MS,
): LotReconciliationDecision<L> {
  if (existingLot == null) return { action: "create" };
  if (existingLot.status === "cancelled") return { action: "create" };
  // #7922: broadcast que nunca foi agendado (releitura sem `send_at` e DELETE
  // falho) não pode ser "reusado" — o e-mail não sairia. Recria com
  // identidade nova (o `claimLot` rebuilda o seq quando há lote existente).
  if (existingLot.schedule_failed === true) return { action: "create" };
  if (
    existingLot.broadcast_id != null &&
    (existingLot.status === "created" || existingLot.status === "scheduled" || existingLot.status === "completed")
  ) {
    return { action: "reuse", lot: existingLot };
  }
  // Sem broadcast confirmado — decide por idade do registro local. Data
  // ilegível é tratada como "recente" (fail-safe cauteloso: nunca recria por
  // engano quando não dá pra medir a idade).
  // #16113: a idade conta desde a última atividade (retentativa em curso).
  const lastActivityMs = lotLastActivityMs(existingLot);
  const ageMs = Number.isFinite(lastActivityMs) ? nowMs - lastActivityMs : 0;
  if (ageMs < staleAfterMs) return { action: "blocked_concurrent", lot: existingLot };
  return { action: "recreate_after_timeout", staleLot: existingLot };
}

/** Traduz o `status` do Kit (`KitBroadcastSummary`) para o estado LOCAL do
 *  lote. `sending` vira `completed` — uma vez que o envio começou, o lote é
 *  terminal para fins de reconciliação (nunca recriar em cima de um
 *  broadcast que já começou a sair, mesmo que ainda não tenha terminado). */
export function mapKitBroadcastStatusToLocal(
  status: KitBroadcastSummary["status"] | string | null | undefined,
): OnboardingKitLotStatus {
  switch (status) {
    case "draft":
      return "created";
    case "scheduled":
      return "scheduled";
    case "sending":
    case "completed":
      return "completed";
    case "aborted":
      return "cancelled";
    default:
      // #7922: campo ausente/fora do enum (resposta inesperada do Kit) —
      // conservador: "criado, não confirmado como enviado". Nunca `undefined`
      // no store, nunca promove a enviado sem confirmação.
      return "created";
  }
}

/**
 * Reconcilia UM lote contra o estado real do Kit — `fetchBroadcast` é
 * injetado de propósito (nunca `getBroadcast` de `kit-client.ts` chamado
 * direto aqui) para o módulo continuar 100% testável sem mockar `fetch`.
 *
 * **Contrato de falha, o ponto central do requisito "failed lookup nunca
 * autoriza envio/recriação":** se `fetchBroadcast` REJEITA (rede, 404, rate
 * limit, o que for), o erro PROPAGA sem ser capturado aqui — o `lot`
 * original volta intocado para quem chamou. `broadcast_id` continua
 * presente no registro local, então a PRÓXIMA chamada de
 * `decideLotReconciliation` (sem sequer chegar a reconciliar de novo) ainda
 * vê `broadcast_id != null` com o `status` local antigo e decide "reuse" —
 * nunca "create". Um lookup que falha nunca abre a porta para duplicar.
 *
 * Lote sem `broadcast_id` (ainda não confirmado criado) não tem o que
 * reconciliar — devolve o lote intocado sem chamar `fetchBroadcast`.
 */
export async function reconcileLotWithKit(
  lot: OnboardingKitLot,
  fetchBroadcast: (broadcastId: number) => Promise<{ status: KitBroadcastSummary["status"] }>,
  nowIso: string = new Date().toISOString(),
): Promise<OnboardingKitLot> {
  if (lot.broadcast_id == null) return lot;
  const remote = await fetchBroadcast(lot.broadcast_id);
  const status = mapKitBroadcastStatusToLocal(remote.status);
  const reconciled: OnboardingKitLot = { ...lot, status, last_reconciled_at: nowIso, last_error: null };
  // #7922: o marcador só sai quando o Kit mostra o broadcast de fato
  // agendado/enviado (alguém agendou à mão) — um rascunho continua falho.
  if (status === "scheduled" || status === "completed") delete reconciled.schedule_failed;
  else if (lot.schedule_failed === true) reconciled.last_error = lot.last_error;
  return reconciled;
}

// ---------------------------------------------------------------------------
// Saúde do executor Kit (#7922, pré-requisito do corte — §3 do doc)
// ---------------------------------------------------------------------------

/** Registro da última rodada `--send` NÃO-piloto do executor Kit, persistido
 *  em `store.kit_transport.last_send_run` (ver docstring do campo em
 *  `onboarding-store.ts`). Consumido pelo alarme de continuidade
 *  (`onboarding-continuity-alarm.ts`) quando o transporte Kit está ativo. */
export interface KitSendRunRecord {
  /** ISO de quando a rodada terminou (ou abortou). */
  at: string;
  /** Lotes cujo broadcast foi criado — e, pra e-mail 1/2, AGENDADO — nesta rodada. */
  lots_created: number;
  /** Lotes que falharam nesta rodada: tag/criação lançou, ou (e-mail 1/2) a
   *  RELEITURA do broadcast no Kit não ecoou `send_at` (não sai sozinho — o
   *  broadcast é apagado e o lote cancelado, ou marcado `schedule_failed`). */
  lots_failed: number;
  /** #11340: SUBCONJUNTO de `lots_failed` — lotes que falharam só porque a
   *  releitura da tag ainda não refletia os destinatários depois de todas as
   *  tentativas (`PilotTagAudienceRetryableError`: atraso de consistência do
   *  Kit, nunca membro estranho). Nenhum broadcast foi criado; o lote fica
   *  `pending` e a rodada seguinte refaz. Conta na streak do alarme de
   *  continuidade (via `lots_failed`), mas não no exit code. Ausente =
   *  registro anterior ao campo (0). */
  lots_failed_retryable?: number;
  /** E-mail 1/2 criados cuja releitura de confirmação FALHOU (rede/API): o
   *  lote fica `created` (não se declara falha de entrega sem leitura), mas a
   *  rodada conta como falha de transporte. Inclui (#9367 item 1) lote de
   *  rodada ANTERIOR ainda `unverified` cuja releitura no início deste
   *  `--send` (`reconcileOpenLots`) também falhou — senão a streak zerava
   *  com o lote ainda preso. */
  lots_unverified: number;
  /** Kinds pulados por `blocked_concurrent` (outra rodada, ou o `pending` de
   *  uma falha anterior há < 15 min). Rodada só com isso (nenhum lote criado)
   *  é NEUTRA na streak (#9367 item 4). */
  blocked_concurrent: number;
  /** Candidatos que precisaram de refresh de status/stats no Kit — só as
   *  entradas cujo próximo passo é do Kit (#7922, fleet review da PR #10607). */
  refresh_candidates: number;
  /** Refreshes que falharam por erro de CONSULTA (rede, ou qualquer erro HTTP
   *  exceto 404/422 — ver `isKitTransportError` em `onboarding-welcome-run.ts`) —
   *  NÃO conta "assinante não encontrado" (ausência real, crônica pra quem
   *  saiu do Kit). Candidato com refresh falho é excluído da seleção
   *  (fail-safe do #8136). */
  refresh_failed: number;
  /** Ações devidas DESTE executor barradas por guard de conteúdo
   *  (`snippet_ausente`/`corpo_pendente`/`snippet_invalido`) — o e-mail não
   *  sai enquanto o snippet não for corrigido. */
  content_skipped: number;
  /** #10610 item 1: lotes `schedule_failed` cujo rascunho continua no Kit
   *  depois de o DELETE ser retentado no início desta rodada. As entradas já
   *  foram pra um lote novo, então um envio manual desse rascunho pela UI
   *  mandaria o e-mail em dobro — conta como falha enquanto existir.
   *  Ausente = registro anterior ao campo (0). */
  lots_orphan_draft?: number;
  /** `true` quando a rodada `--send` morreu antes de terminar (exceção,
   *  backend/config/store inválido) — os contadores acima são parciais. */
  aborted?: boolean;
  /** Motivo do aborto (sem PII). */
  error?: string | null;
}

/** Bloco de saúde do executor Kit dentro de `store.kit_transport` — mesmo
 *  formato lido pelo store, pelo alarme e pelo painel do Studio. */
export interface KitTransportHealthBlock {
  last_send_run?: KitSendRunRecord | null;
  /** Rodadas `--send` CONSECUTIVAS (por rodada, não por dia — premissa de
   *  operação: 1 rodada `--send` por dia) em que `isFailedKitSendRun`. */
  consecutive_failed_send_runs?: number;
}

/** Motivos de skip de conteúdo do `buildRunPlan` (`onboarding-state.ts`). */
export const CONTENT_SKIP_REASONS: ReadonlySet<string> = new Set(["snippet_ausente", "corpo_pendente", "snippet_invalido"]);

/**
 * Rodada `--send` que falhou em ENTREGAR:
 *   - abortou antes de terminar; ou
 *   - ≥1 lote falho; ou
 *   - ≥1 releitura de confirmação de agendamento que falhou
 *     (`lots_unverified` — falha de transporte, não de entrega); ou
 *   - ≥1 ação devida barrada por guard de conteúdo (sem isto, snippet
 *     ausente/pendente produziria "0 lotes, 0 falhas" indefinidamente); ou
 *   - ≥1 lote `schedule_failed` com rascunho órfão ainda no Kit
 *     (`lots_orphan_draft`, #10610 item 1); ou
 *   - ≥1 refresh falhou por erro de transporte DEPOIS do retry da rodada
 *     (`refreshKitCandidates`, #10616 — um 429 que passa na 2ª passada não
 *     conta) (#7922, fleet review da PR
 *     #10607 — antes só contava quando TODOS falhavam). Desde então o
 *     refresh cobre só as entradas cujo próximo passo é do Kit; a que
 *     falha fica fora da seleção nesta rodada (e-mail que não sai). O limiar
 *     de 2 rodadas seguidas do alarme absorve o erro pontual, e o exit code
 *     da rodada não olha pra isto (`shouldExitNonZeroForKitSendRun`).
 *
 * @pure
 */
export function isFailedKitSendRun(run: KitSendRunRecord): boolean {
  if (run.aborted === true) return true;
  if (run.lots_failed > 0) return true;
  if ((run.lots_unverified ?? 0) > 0) return true;
  if ((run.content_skipped ?? 0) > 0) return true;
  if ((run.lots_orphan_draft ?? 0) > 0) return true;
  // #7922 (fleet review da PR #10607): desde que o refresh só cobre entradas
  // do Kit devidas nesta rodada, QUALQUER falha de transporte (rede, auth,
  // 429/5xx) é e-mail que pode não sair — não só "todas falharam".
  return (run.refresh_failed ?? 0) > 0;
}

/**
 * #7922 (re-review do fleet review da PR #10607): o exit code da rodada
 * `--send` é mais estreito que `isFailedKitSendRun`. Sai != 0 só quando a
 * rodada abortou ou ≥1 lote falhou (inclui lote que virou `schedule_failed`
 * nesta rodada) — falha de entrega concreta. `refresh_failed`,
 * `content_skipped` e `lots_unverified` sozinhos contam na streak do alarme
 * de continuidade (2 rodadas seguidas abrem issue), mas não deixam a unit
 * `failed` no dia: um 429 transitório não é incidente.
 *
 * #11340: lote que falhou só pela releitura da tag ainda atrasada
 * (`lots_failed_retryable`, subconjunto de `lots_failed`) também não derruba
 * a unit — nada foi criado, o lote é refeito na rodada seguinte, e a unit
 * `failed` abria o alarme P1 #6787 por uma falha que se resolve sozinha.
 * Segue em `lots_failed` (relatório + streak: se persistir, o alarme de
 * continuidade abre em 2 rodadas).
 *
 * @pure
 */
export function shouldExitNonZeroForKitSendRun(run: KitSendRunRecord): boolean {
  if (run.aborted === true) return true;
  const retryable = Math.min(run.lots_failed, Math.max(0, run.lots_failed_retryable ?? 0));
  return run.lots_failed - retryable > 0;
}

/**
 * Aplica o resultado de uma rodada `--send` ao bloco `kit_transport` —
 * atualiza `last_send_run` e a streak `consecutive_failed_send_runs`
 * (incrementa quando `isFailedKitSendRun`, zera caso contrário). Mesma forma
 * de `updateZeroDetectionStreak` (`onboarding-state.ts`), só que pro executor
 * Kit. A streak conta RODADAS: duas rodadas no mesmo dia contam 2.
 *
 * @pure — muta e devolve o bloco recebido (sem I/O).
 */
export function recordKitSendRun<T extends KitTransportHealthBlock>(kitTransport: T, run: KitSendRunRecord): T {
  kitTransport.last_send_run = run;
  const prev = kitTransport.consecutive_failed_send_runs ?? 0;
  if (isFailedKitSendRun(run)) kitTransport.consecutive_failed_send_runs = prev + 1;
  // NEUTRA: rodada sem falha mas com kind barrado por `blocked_concurrent`
  // não prova que o transporte voltou a entregar — não zera (nem incrementa:
  // a falha que deixou o `pending` já foi contada na rodada dela). #9367
  // item 4: só é neutra se NADA foi entregue — um lote criado e agendado na
  // mesma rodada (outro kind) prova que o transporte entrega, então zera.
  else if ((run.blocked_concurrent ?? 0) > 0 && run.lots_created === 0) kitTransport.consecutive_failed_send_runs = prev;
  else kitTransport.consecutive_failed_send_runs = 0;
  return kitTransport;
}

/** Conta as ações devidas a ESTE executor barradas por guard de conteúdo.
 *  E-mail 1/2 só conta se o dono da entrada for o Kit (`isKitOwned`). O
 *  e-mail 3 conta sempre, e é exato: `buildRunPlan` registra UM skip pro
 *  cohort inteiro (com a 1ª entry), mas o executor Kit passa `ownsEmail3`,
 *  então o cohort só tem entradas do Kit — nunca mistura com a Brevo
 *  (#10610 item 3, travado em `test/onboarding-kit-robustez-10616-10620-10610.test.ts`).
 *  A unidade é a AÇÃO barrada (1 lote de e-mail 3), não o número de pessoas.
 *  @pure */
export function countKitContentSkips(
  skips: readonly { etapa: "email1" | "email2" | "email3"; motivo: string; entry: OnboardingEntry }[],
  isKitOwned: (entry: OnboardingEntry, etapa: "email1" | "email2") => boolean,
): number {
  let n = 0;
  for (const s of skips) {
    if (!CONTENT_SKIP_REASONS.has(s.motivo)) continue;
    if (s.etapa === "email3" || isKitOwned(s.entry, s.etapa)) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Refresh dos candidatos com retry da rodada (#10616)
// ---------------------------------------------------------------------------

/** Resultado de UM refresh (status + stats) — forma de `fetchSubscriptionByIdKit`. */
export interface KitRefreshOutcome {
  status?: string;
  stats: { total_unique_opened?: number | null; total_clicked?: number | null } | null;
  resolvedKitId?: number;
}

/** Diagnóstico preenchido pelo fetcher: `transportError` = `null` por erro de
 *  consulta (não ausência); `statsTransportError` = status veio, stats não. */
export interface KitRefreshDiag {
  transportError: boolean;
  statsTransportError?: boolean;
  /** O erro de consulta é retentável mais tarde (429, 5xx, rede). Só esses
   *  entram na passada de retry — 401/403 não passam com o tempo. */
  transient?: boolean;
}

export interface RefreshKitCandidatesOpts {
  /** Espera entre consultas, ms. Default 350 — o espaçamento que o import do
   *  #6047 mediu como seguro nos endpoints singulares do Kit (ver docstring de
   *  `kit-client.ts`, "Rate limit"). */
  spacingMs?: number;
  /** Cooldown antes de cada passada de retry, ms. Default 60000. */
  retryDelayMs?: number;
  /** Passadas extras só sobre quem falhou por erro de consulta. Default 1. */
  retryPasses?: number;
  /** Injetável pra teste — nunca espera de verdade fora de produção. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RefreshKitCandidatesResult {
  /** Refresh que trouxe status (com ou sem stats), por `subscription_id`. */
  fresh: Map<string, KitRefreshOutcome>;
  /** Sem status nesta rodada (qualquer causa) — excluídos da seleção (#8136). */
  failed: Set<string>;
  /** Stats NÃO lidos por erro de consulta (status ou stats) depois do retry —
   *  `buildRunPlan` nunca os marca `skipped_sem_dados` (#10620). */
  statsUnavailable: Set<string>;
  /** Consultas que seguiram falhando por erro de transporte depois do retry
   *  (status OU stats) — é o número que vai pra `refresh_failed`. */
  transportFailed: number;
  /** Quantos candidatos entraram em alguma passada de retry. */
  retried: number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * #10616: refresca os candidatos com retry NA RODADA antes de declarar falha.
 *
 * `kitFetch` já retenta cada chamada (4 tentativas, `Retry-After` respeitado
 * até 20s, #9291) — isso cobre o blip isolado, não a janela de rate limit de
 * ~400 consultas sequenciais: na 1ª rodada real (20/10/2026) 5 candidatos
 * esgotaram o retry por chamada e a rodada inteira contou como FALHA no
 * alarme. Aqui: 1ª passada espaçada (`spacingMs`), depois `retryPasses`
 * passadas só sobre quem falhou por erro de consulta, cada uma depois de
 * `retryDelayMs` de cooldown. Só o que segue falhando conta em
 * `transportFailed`. Ausência real (404, sem match por e-mail) não é
 * retentada — é crônica por pessoa, não blip — e erro de consulta não
 * transitório (401/403) também não: conta na hora, sem pagar o cooldown.
 */
export async function refreshKitCandidates<E extends { subscription_id: string }>(
  candidates: readonly E[],
  fetchOne: (entry: E, diag: KitRefreshDiag) => Promise<KitRefreshOutcome | null>,
  opts: RefreshKitCandidatesOpts = {},
): Promise<RefreshKitCandidatesResult> {
  const spacingMs = opts.spacingMs ?? 350;
  const retryDelayMs = opts.retryDelayMs ?? 60_000;
  const retryPasses = opts.retryPasses ?? 1;
  const sleep = opts.sleep ?? defaultSleep;

  const last = new Map<string, { out: KitRefreshOutcome | null; transport: boolean }>();
  /** Devolve `true` quando vale retentar (erro de consulta transitório). */
  const attempt = async (e: E): Promise<boolean> => {
    const diag: KitRefreshDiag = { transportError: false, statsTransportError: false, transient: false };
    const out = await fetchOne(e, diag);
    const transport = out == null ? diag.transportError : diag.statsTransportError === true;
    last.set(e.subscription_id, { out, transport });
    return transport && diag.transient === true;
  };
  const runPass = async (list: readonly E[]): Promise<E[]> => {
    const failedAgain: E[] = [];
    for (let i = 0; i < list.length; i++) {
      if (i > 0 && spacingMs > 0) await sleep(spacingMs);
      if (await attempt(list[i])) failedAgain.push(list[i]);
    }
    return failedAgain;
  };

  let pending = await runPass(candidates);
  const retried = pending.length;
  for (let pass = 0; pass < retryPasses && pending.length > 0; pass++) {
    await sleep(retryDelayMs);
    pending = await runPass(pending);
  }

  const result: RefreshKitCandidatesResult = {
    fresh: new Map(),
    failed: new Set(),
    statsUnavailable: new Set(),
    transportFailed: 0,
    retried,
  };
  for (const e of candidates) {
    const r = last.get(e.subscription_id);
    if (r == null) continue;
    if (r.out != null) result.fresh.set(e.subscription_id, r.out);
    else result.failed.add(e.subscription_id);
    if (r.transport) {
      result.statsUnavailable.add(e.subscription_id);
      result.transportFailed++;
    }
  }
  return result;
}
