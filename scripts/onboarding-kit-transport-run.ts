#!/usr/bin/env npx tsx
/**
 * onboarding-kit-transport-run.ts (#7922 fatia 1/N)
 *
 * Executor do TRANSPORTE Kit do onboarding — cria/agenda/consulta/cancela
 * broadcasts segmentados por tag via `kit-broadcasts.ts` (reusado, não
 * reconstruído). A camada de DECISÃO pura vive em
 * `scripts/lib/onboarding-kit-transport.ts`; cadência/estado/elegibilidade
 * continuam 100% em `onboarding-state.ts`/`onboarding-store.ts`
 * (`buildRunPlan`, `selectCandidatesNeedingRefresh` — reusados sem
 * modificação de comportamento, mesmo store `data/onboarding/store.json`).
 *
 * **Cutover ligado em 20/10/2026** (`onboarding.kit_transport.enabled: true`,
 * editor na #7922). Roda como 2º passo da task `Diaria-Onboarding-Welcome-Run`,
 * DEPOIS da rodada Brevo (`onboarding-welcome-run.ts`, que detecta as
 * entradas novas), sobre o MESMO store. Entradas novas são do Kit (e-mails
 * 1, 2 e 3); escadas iniciadas na Brevo terminam lá (`ownerTransportFor`).
 * Nunca escreve nos campos que só o script Brevo possui
 * (`email{1,2}_brevo_id`, `email3_campaign_id` continuam exclusivos do
 * caminho Brevo). O estado dos lotes vive em
 * `store.kit_transport.lots`, um namespace próprio dentro do MESMO
 * arquivo (issue: "sem criar outra fonte de verdade"). **Exceção desde
 * #9014:** quando o broadcast de um lote de e-mail 1/2 é confirmado, este
 * script grava `email{1,2}_sent_at` + `email{1,2}_kit_lot_id` (e
 * `email1_transport = "kit"`, #9015) nas entries do lote, sob o mesmo lock
 * (`persistLotUpdate` → `applyKitLotToEntries`) — sem isso `buildRunPlan`
 * replanejava o e-mail 1 da mesma pessoa todo dia. Desde #9059 o mesmo vale
 * pro e-mail 3: lote confirmado grava `email3_state = "campaign_created"` +
 * `email3_kit_lot_id` (`email3_campaign_id`, id Brevo, segue intocado).
 * Desde #9060, `--reconcile` também faz backfill local das entries de lotes
 * já terminais (`backfillTerminalLotEntries`) — cobre lotes concluídos antes
 * do #9058. Também grava a decisão terminal do e-mail 3 (`skipped_*`) das
 * entradas DELE (`persistKitEmail3Decisions`) — a rodada Brevo não toca o
 * e-mail 3 de entrada do Kit. Procedimento de corte e rollback:
 * docs/onboarding-kit-cutover.md.
 *
 * SEGURANÇA (ver docstring de `scripts/lib/onboarding-kit-transport.ts` para
 * os guards estruturais — este script só os invoca, não os reimplementa):
 *   - Default é DRY-RUN: sem `--send`, NENHUMA chamada de escrita ao Kit
 *     acontece (sem criar tag, sem taguear, sem criar broadcast, sem gravar
 *     store) — só imprime o plano. Leituras (refresh de status/stats,
 *     reconciliação) sempre acontecem, mesmo em dry-run, pro plano refletir
 *     estado real.
 *   - Kill switch DEDICADO: `onboarding.kit_transport.enabled` precisa ser
 *     `true` em `platform.config.json` — ausente/`false` = aborta antes de
 *     qualquer chamada, mesmo com `--send` (ligado desde 20/10/2026; com
 *     `--skip-if-disabled`, o passo agendado sai 0 no rollback).
 *     **Exceto com `--pilot`** (#7922): o modo piloto ignora o kill switch
 *     porque só opera sobre um store ISOLADO e destinatários em allowlist
 *     (ver "MODO PILOTO" abaixo) — nunca toca o store nem a base real.
 *   - Backend precisa ser "kit" (`publishing.newsletter.subscriber_backend`).
 *   - E-mail 3 (D+10) sai AUTOMÁTICO no `--send` desde 20/10/2026 (decisão
 *     do editor na #7922): criado rascunho, audiência conferida (tag +
 *     `subscriber_filter` relido), só então agendado e relido de novo
 *     (`runProductionKitLot`), igual aos e-mails 1/2. A elegibilidade
 *     (abriu ≥1 edição até D+10) segue em `buildRunPlan`. `--approve-email3-lot`
 *     fica como comando MANUAL opcional (agendar um rascunho legado de antes
 *     da mudança, ou reagendar à mão) — o fluxo diário não depende dele.
 *
 * Uso:
 *   npx tsx scripts/onboarding-kit-transport-run.ts                    # dry-run (plano)
 *   npx tsx scripts/onboarding-kit-transport-run.ts --send              # cria/tageia/agenda lotes vencidos (email1/email2/email3)
 *   npx tsx scripts/onboarding-kit-transport-run.ts --reconcile         # só releitura de status dos lotes já criados
 *   npx tsx scripts/onboarding-kit-transport-run.ts --cancel-lot <id>   # apaga (draft/scheduled) um lote
 *   npx tsx scripts/onboarding-kit-transport-run.ts --approve-email3-lot <id> --send-at <iso>   # manual, opcional
 *
 * MODO PILOTO (#7922, seção 4 de docs/onboarding-kit-cutover.md):
 *   npx tsx scripts/onboarding-kit-transport-run.ts --pilot --pilot-recipients <email> --store <isolado> [--send]
 *   Store isolado obrigatório (recusa o real), entries sintéticas só dos
 *   destinatários, os 3 kinds no mesmo dia (sem cadência), kill switch de
 *   produção ignorado SÓ aqui, guards de audiência duros — ver
 *   `scripts/lib/onboarding-kit-pilot.ts`. `--cancel-lot`/`--reconcile`/
 *   `--approve-email3-lot` também aceitam `--pilot` (mesmo store isolado).
 *
 * Flags auxiliares (testes/operações): --store <path>, --snippets-dir <path>,
 * --config <path>, --env-root <path>.
 */

import { readFileSync, existsSync, writeFileSync, renameSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { resolveKitConfig, type KitConfig } from "./lib/kit-config.ts";
import { getBroadcast, kitFetch, KitApiError, type KitBroadcastSummary } from "./lib/kit-client.ts";
import { withFileLock } from "./lib/file-lock.ts";
import {
  createBroadcast,
  updateBroadcast,
  deleteBroadcast,
  tagSubscriber,
  findTagIdByName,
  createTag,
} from "./lib/kit-broadcasts.ts";
import { resolveNewsletterSubscriberBackend } from "./lib/shared/newsletter-subscriber-source.ts";
import { unixSecondsToBrtDate } from "./lib/beehiiv-publish-date.ts";
import { readStore, writeStore, DEFAULT_STORE_PATH, type OnboardingStore } from "./lib/onboarding-store.ts";
import {
  parseOnboardingSnippet,
  buildRunPlan,
  selectCandidatesNeedingRefresh,
  filterKitPlanForBrevoInFlight,
  ownerTransportFor,
  refreshOwnerFor,
  type RunAction,
} from "./lib/onboarding-state.ts";
import {
  planLot,
  selectEligibleKitRecipients,
  buildOnboardingBroadcastInput,
  buildOnboardingLotFilter,
  decideLotReconciliation,
  reconcileLotWithKit,
  rebuildLotPlanForRecreate,
  findLatestLotForKindDate,
  applyKitLotToEntries,
  recordKitSendRun,
  shouldExitNonZeroForKitSendRun,
  countKitContentSkips,
  refreshKitCandidates,
  selectEmail3InactiveExclusions,
  markSupersededPendingLots,
  lotLastActivityMs,
  isLotInFlight,
  LOT_STALE_AFTER_MS,
  type RefreshKitCandidatesOpts,
  type KitSendRunRecord,
  type OnboardingKitCandidate,
  type OnboardingKitLot,
  type OnboardingKitLotKind,
  type OnboardingKitLotPlan,
  type LotReconciliationDecision,
  type KitBroadcastLot,
} from "./lib/onboarding-kit-transport.ts";
import { loadOnboardingConfig, fetchSubscriptionByIdKit } from "./onboarding-welcome-run.ts";
import { kitIdForEntry } from "./lib/onboarding-followup.ts";
import { isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { notifyEditor } from "./lib/editor-notify.ts";
import { listAllTagSubscriberEmails } from "./lib/kit-broadcasts.ts";
import {
  parsePilotRecipients,
  assertPilotStoreIsolated,
  seedPilotStore,
  selectPilotEntriesForKind,
  runPilotLot,
  approvePilotEmail3Lot,
  assertPilotTagAudience,
  PilotTagAudienceRetryableError,
  rereadPilotFilter,
  assertPilotCancelable,
  buildPilotLotTagName,
  redactEmails,
  type PilotKitDeps,
} from "./lib/onboarding-kit-pilot.ts";
import type { OnboardingEntry } from "./lib/onboarding-store.ts";
import { assertNoneForgotten, splitForgotten, type ForgetGuard } from "./lib/lgpd-forget-ledger.ts";
import { readTopVideoRecord, TOP_VIDEO_RECORD_RELPATH } from "./lib/onboarding-top-video.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

interface CliArgs {
  send: boolean;
  reconcileOnly: boolean;
  cancelLotId?: string;
  approveEmail3LotId?: string;
  sendAt?: string;
  storePath?: string;
  snippetsDir?: string;
  configPath?: string;
  envRoot?: string;
  pilot: boolean;
  pilotRecipientsRaw?: string;
  pilotAllowUnechoedFilter: boolean;
  /** Task agendada (2º passo de `Diaria-Onboarding-Welcome-Run`): com o kill
   *  switch desligado (rollback), sai 0 sem fazer nada em vez de exit 2 — o
   *  rollback não pode virar unit `failed` todo dia. */
  skipIfDisabled: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { send: false, reconcileOnly: false, pilot: false, pilotAllowUnechoedFilter: false, skipIfDisabled: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--send") args.send = true;
    else if (a === "--reconcile") args.reconcileOnly = true;
    else if (a === "--cancel-lot") args.cancelLotId = argv[++i];
    else if (a === "--approve-email3-lot") args.approveEmail3LotId = argv[++i];
    else if (a === "--send-at") args.sendAt = argv[++i];
    else if (a === "--store") args.storePath = argv[++i];
    else if (a === "--snippets-dir") args.snippetsDir = argv[++i];
    else if (a === "--config") args.configPath = argv[++i];
    else if (a === "--env-root") args.envRoot = argv[++i];
    else if (a === "--pilot") args.pilot = true;
    else if (a === "--pilot-recipients") args.pilotRecipientsRaw = argv[++i];
    else if (a === "--pilot-allow-unechoed-filter") args.pilotAllowUnechoedFilter = true;
    else if (a === "--skip-if-disabled") args.skipIfDisabled = true;
    else if (a === "--show-emails") continue; // lida por maskForLog (#17274)
    else {
      process.stderr.write(`[onboarding-kit-transport] flag desconhecida: ${a}\n`);
      process.exit(2);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Snippets (mesmo formato/arquivos do caminho Brevo — data/snippets/onboarding-{1,2,3}.md)
// ---------------------------------------------------------------------------

function loadSnippet(dirAbs: string, numero: 1 | 2 | 3): ReturnType<typeof parseOnboardingSnippet> {
  const p = resolve(dirAbs, `onboarding-${numero}.md`);
  if (!existsSync(p)) return null;
  // #12542: vídeo mais assistido medido pela task semanal (fail-soft: sem
  // registro, o parse usa o último valor conhecido).
  const topVideo = readTopVideoRecord(resolve(ROOT, TOP_VIDEO_RECORD_RELPATH));
  return parseOnboardingSnippet(readFileSync(p, "utf8"), numero, topVideo);
}

const KIND_TO_SNIPPET_NUM: Record<OnboardingKitLotKind, 1 | 2 | 3> = { email1: 1, email2: 2, email3: 3 };

// ---------------------------------------------------------------------------
// Kill switch dedicado — #7922: nasceu OFF; ligado pelo editor em 20/10/2026
// ---------------------------------------------------------------------------

interface KitTransportConfig {
  enabled?: boolean;
}

function loadKitTransportConfig(configPathAbs: string): KitTransportConfig {
  const raw = JSON.parse(readFileSync(configPathAbs, "utf8")) as {
    onboarding?: { kit_transport?: KitTransportConfig };
  };
  return raw.onboarding?.kit_transport ?? { enabled: false };
}

// ---------------------------------------------------------------------------
// Reivindicação de lote — exclusão mútua entre rodadas/processos concorrentes
// ---------------------------------------------------------------------------

export interface ClaimLotResult {
  decision: LotReconciliationDecision;
  /** `null` só quando `decision.action === "blocked_concurrent"`. */
  lot: OnboardingKitLot | null;
}

/**
 * Decide + (se for o caso) persiste um lote `pending` — ATOMICAMENTE entre
 * PROCESSOS, não só entre chamadas de função (#7922, achado do self-review:
 * a versão anterior decidia sobre uma cópia do store capturada em memória no
 * início de `main()` — duas invocações concorrentes deste script podiam
 * ambas concluir "nenhum lote existe" sem nunca ver o que a outra acabou de
 * criar, duplicando o broadcast; `decideLotReconciliation` sozinha é pura e
 * não fecha essa corrida, só decide dado um snapshot).
 *
 * O lock (`file-lock.ts`, mesmo padrão de `social-published-store.ts`) força
 * as chamadas concorrentes a serializar aqui: quem entra primeiro RELÊ o
 * store do DISCO (nunca a cópia em memória do caller, que pode já estar
 * desatualizada), decide, e — se for criar — já persiste o `pending` antes
 * de soltar o lock. A 2ª chamada, ao adquirir o lock, relê o disco e agora
 * VÊ o `pending` recém-criado (idade < `LOT_STALE_AFTER_MS`) →
 * `blocked_concurrent`. Exportado (não só usado inline em `main()`) pra ser
 * testável sem depender de dois processos OS reais — ver
 * `test/onboarding-kit-transport-run-lock-7922.test.ts`.
 */
export function claimLot(
  storePath: string,
  lotPlan: OnboardingKitLotPlan,
  nowMs: number = Date.now(),
  /** #7922 piloto: nome de tag alternativo (`onboarding-pilot-{lot_id}`) —
   *  aplicado DEPOIS de `rebuildLotPlanForRecreate`, que sempre regera o
   *  nome de produção. */
  tagNameFor?: (lotId: string) => string,
): ClaimLotResult {
  const lockPath = `${storePath}.lock`;
  return withFileLock(
    lockPath,
    () => {
      // #7922 (gap #2, audit pós-merge da fatia 1/N): `readStore` devolve
      // `{ store: emptyStore(), corrupted: true }` em SILÊNCIO — sem lançar —
      // quando o JSON do disco está ilegível. Destructurar só `{ store }`
      // (como a versão anterior fazia) tratava um store CORROMPIDO como se
      // fosse um store vazio legítimo — e como esta função é quem ESCREVE de
      // volta (`writeStore` abaixo), seguir adiante persistiria esse vazio
      // por cima do arquivo bom, apagando todo `kit_transport.lots`
      // existente. Abortar alto aqui em vez de proceder.
      const { store: freshStore, corrupted } = readStore(storePath);
      if (corrupted) {
        throw new Error(
          `[onboarding-kit-transport] store em "${storePath}" está CORROMPIDO (JSON ilegível) — recusando decidir/persistir ` +
            `kit_transport.lots sobre um snapshot que "readStore" já esvaziou silenciosamente. Escrever agora sobrescreveria o ` +
            `arquivo bom com um vazio. Repare/restaure o store antes de rodar --send/--reconcile de novo.`,
        );
      }
      freshStore.kit_transport ??= { lots: {} };
      // #7922 (gap #4, audit pós-merge): olha pro lote MAIS NOVO da chave
      // kind+dateIso (`findLatestLotForKindDate`), nunca fixo em
      // `lotPlan.lot_id` (sempre seq=1, como o caller — `main()` abaixo —
      // sempre constrói). Sem isto, depois de uma 1ª recriação (seq=2), toda
      // chamada seguinte continuaria checando o slot velho (seq=1, morto
      // pra sempre) e recriaria de novo indefinidamente — nunca veria que o
      // lote recriado já teve seu broadcast confirmado.
      const existingLot = findLatestLotForKindDate(freshStore.kit_transport.lots, lotPlan.kind, lotPlan.dateIso);
      const decision = decideLotReconciliation(existingLot, nowMs);
      if (decision.action === "blocked_concurrent") return { decision, lot: null };
      if (decision.action === "reuse") return { decision, lot: decision.lot };
      // action === "create" | "recreate_after_timeout" — seguro criar.
      //
      // #7922 (gap #4, audit pós-merge da fatia 1/N): NUNCA reusar lot_id/
      // tag_name de um lote velho quando EXISTE um lote velho pra esta chave
      // — precisa de identidade NOVA (`rebuildLotPlanForRecreate`, seq
      // incrementado via `nextLotSeq`) pra (a) nunca sobrescrever/perder o
      // registro do lote velho no store (evidência de auditoria de um
      // possível broadcast órfão no Kit) e (b) nunca reusar uma tag que
      // possa já estar amarrada a um broadcast que a tentativa anterior de
      // fato criou, mas cujo response se perdeu antes de `broadcast_id` ser
      // persistido localmente — risco residual documentado na docstring de
      // `decideLotReconciliation`/gap #1 (mesmo audit).
      //
      // Fleet review pré-merge (4 achados independentes convergindo no
      // mesmo bug): a 1ª versão deste fix só rebuildava em
      // `recreate_after_timeout`, deixando "create" sempre com `lotPlan`
      // (seq=1 fixo, vindo de `main()`). Isso reabre o buraco quando um
      // lote seq≥2 (já recriado uma vez) é CANCELADO via `--cancel-lot`:
      // `decideLotReconciliation` trata "cancelled" como `{action: "create"}`
      // pra reabrir a chave — mas o `lotPlan` do caller ainda é seq=1, então
      // a escrita ia pro `lot_id`/`tag_name` do lote seq=1 ORIGINAL (o que
      // nunca teve `broadcast_id` confirmado), sobrescrevendo esse registro
      // de auditoria e reusando exatamente a tag que o mecanismo de seq-bump
      // existe pra evitar reusar. Fix: rebuildar sempre que EXISTE algum
      // lote pra esta chave (`existingLot != null`), não só quando a decisão
      // foi "recreate_after_timeout" — "create" sem `existingLot` (nenhum
      // lote pra esta chave, o caso comum de 1ª rodada do dia) continua
      // usando `lotPlan` tal como veio, sem identidade velha a evitar.
      const basePlan = existingLot != null ? rebuildLotPlanForRecreate(lotPlan, freshStore.kit_transport.lots) : lotPlan;
      const effectivePlan = tagNameFor ? { ...basePlan, tag_name: tagNameFor(basePlan.lot_id) } : basePlan;
      const pending: OnboardingKitLot = {
        lot_id: effectivePlan.lot_id,
        kind: effectivePlan.kind,
        tag_name: effectivePlan.tag_name,
        tag_id: null,
        broadcast_id: null,
        recipient_subscription_ids: effectivePlan.recipient_subscription_ids,
        recipient_emails: effectivePlan.recipient_emails,
        status: "pending",
        created_at: new Date(nowMs).toISOString(),
        send_at: null,
        last_reconciled_at: null,
        last_error: null,
      };
      freshStore.kit_transport.lots[pending.lot_id] = pending;
      writeStore(freshStore, storePath);
      return { decision, lot: pending };
    },
    30_000,
  );
}

/** Persiste um lote JÁ REIVINDICADO (via `claimLot`) de volta no store, sob o
 *  mesmo lock — usado depois de `createBroadcast`/erro atualizar o `lot` em
 *  memória com `broadcast_id`/`status`/`last_error`. Relê o disco fresco
 *  antes de escrever (nunca sobrescreve `kit_transport.lots` de outra chave
 *  que uma reconciliação concorrente possa ter tocado nesse meio-tempo). */
export function persistLotUpdate(storePath: string, lot: OnboardingKitLot, nowMs: number = Date.now()): number {
  const lockPath = `${storePath}.lock`;
  let touched = 0;
  withFileLock(
    lockPath,
    () => {
      // #7922 (gap #2, mesma classe do guard em `claimLot` acima): um store
      // corrompido nunca deve ser tratado como "vazio, seguro escrever por
      // cima" — faria este `writeStore` apagar todo `kit_transport.lots`
      // (e todo o resto do store) que estivesse bom no disco.
      const { store: freshStore, corrupted } = readStore(storePath);
      if (corrupted) {
        throw new Error(
          `[onboarding-kit-transport] store em "${storePath}" está CORROMPIDO (JSON ilegível) — recusando persistir a ` +
            `atualização do lote "${lot.lot_id}" sobre um snapshot que "readStore" já esvaziou silenciosamente. Repare/restaure ` +
            `o store antes de rodar --send/--reconcile de novo.`,
        );
      }
      freshStore.kit_transport ??= { lots: {} };
      freshStore.kit_transport.lots[lot.lot_id] = lot;
      // #16113: lote abandonado pelo guard de audiência e já reenviado num lote
      // novo deixa de parecer aberto (`superseded_by`).
      markSupersededPendingLots(freshStore.kit_transport.lots);
      // #9014: broadcast confirmado → marca `email{1,2}_sent_at` nas entries
      // do lote (lote cancelado → desfaz). Mesmo lock/snapshot fresco da
      // escrita do lote, então lote e entries nunca divergem no disco. Cobre
      // os 3 caminhos que chegam aqui: criação no --send, --reconcile (lote
      // cuja confirmação só foi vista depois) e --cancel-lot.
      touched = applyKitLotToEntries(freshStore.entries, lot, new Date(nowMs).toISOString());
      writeStore(freshStore, storePath);
    },
    30_000,
  );
  return touched;
}

/**
 * #7922 (fleet review da PR #10607): grava, sob o lock do store, a decisão
 * terminal do e-mail 3 que ESTE executor tomou pras entradas do Kit — só em
 * entry que no disco ainda está `pending` (nunca sobrescreve um
 * `campaign_created` nem uma decisão gravada por outra rodada). Devolve
 * quantas foram gravadas.
 */
export function persistKitEmail3Decisions(
  storePath: string,
  decisions: readonly { subscription_id: string; email3_state: OnboardingEntry["email3_state"]; email3_decided_at: string | null }[],
): number {
  let n = 0;
  withFileLock(
    `${storePath}.lock`,
    () => {
      const { store: fresh, corrupted } = readStore(storePath);
      if (corrupted) {
        throw new Error(`[onboarding-kit-transport] store em "${storePath}" está CORROMPIDO — recusando gravar decisões do e-mail 3.`);
      }
      for (const d of decisions) {
        const entry = fresh.entries[d.subscription_id];
        if (!entry || entry.email3_state !== "pending") continue;
        entry.email3_state = d.email3_state;
        entry.email3_decided_at = d.email3_decided_at;
        n++;
      }
      if (n > 0) writeStore(fresh, storePath);
    },
    30_000,
  );
  return n;
}

/** #16132: persiste só os campos confirmados pelo refresh, antes dos lotes.
 * Relê sob o mesmo lock das demais escritas para preservar envios/decisões
 * concorrentes. Consultas falhas não entram neste mapa; dry-run não chama. */
export function persistKitRefreshes(
  storePath: string,
  freshById: ReadonlyMap<string, { status?: string; resolvedKitId?: number }>,
): void {
  if (freshById.size === 0) return;
  withFileLock(`${storePath}.lock`, () => {
    const { store: freshStore, corrupted } = readStore(storePath);
    if (corrupted) {
      throw new Error(`[onboarding-kit-transport] store em "${storePath}" está CORROMPIDO — recusando gravar refreshes do Kit.`);
    }
    for (const [id, fresh] of freshById) {
      const entry = freshStore.entries[id];
      if (!entry) continue;
      entry.status_detectado = fresh.status ?? entry.status_detectado;
      if (typeof fresh.resolvedKitId === "number") entry.kit_subscriber_id = fresh.resolvedKitId;
    }
    writeStore(freshStore, storePath);
  }, 30_000);
}

/**
 * #9060 item 1: backfill LOCAL (sem rede) das entries de lotes JÁ TERMINAIS
 * (`completed`/`cancelled`) — o `--reconcile` pula esses lotes na releitura
 * do Kit (status terminal não muda), então um lote concluído ANTES do #9058
 * (que introduziu `applyKitLotToEntries`) nunca teria gravado
 * `email{1,2}_sent_at`/`email3_state` nas suas entries. Reaplica
 * `applyKitLotToEntries` sob o mesmo lock + releitura fresca de
 * `persistLotUpdate`, e só escreve no disco quando algo de fato muda
 * (idempotente: rodadas seguintes são no-op e não reescrevem o store).
 * O registro do lote em si é preservado byte a byte (nunca reescrito aqui).
 *
 * Devolve quantas entries foram tocadas.
 */
export function backfillTerminalLotEntries(storePath: string, lotId: string, nowMs: number = Date.now()): number {
  const lockPath = `${storePath}.lock`;
  let touched = 0;
  withFileLock(
    lockPath,
    () => {
      const { store: freshStore, corrupted } = readStore(storePath);
      if (corrupted) {
        throw new Error(
          `[onboarding-kit-transport] store em "${storePath}" está CORROMPIDO (JSON ilegível) — recusando o backfill ` +
            `do lote "${lotId}". Repare/restaure o store antes de rodar --reconcile de novo.`,
        );
      }
      const lot = freshStore.kit_transport?.lots[lotId];
      if (lot == null || (lot.status !== "completed" && lot.status !== "cancelled")) return;
      touched = applyKitLotToEntries(freshStore.entries, lot, new Date(nowMs).toISOString());
      if (touched > 0) writeStore(freshStore, storePath);
    },
    30_000,
  );
  return touched;
}

/** Linha do resultado de `reconcileOpenLots` (mesmo formato que `--reconcile`
 *  sempre imprimiu, mais `recovered` quando o lote era `unverified`). */
export interface OpenLotReconcileRow {
  lot_id: string;
  before: string;
  after: string;
  error?: string;
  backfilled?: number;
  /** #16159: lote `created` com atividade recente, deixado pra rodada seguinte. */
  in_flight?: boolean;
  /** Só pra lote `unverified` (qualquer kind, desde o e-mail 3 automático) relido com limpeza permitida. */
  recovered?: "scheduled" | "unscheduled" | "unverified";
}

export interface ReconcileOpenLotsDeps {
  getBroadcast(id: number): Promise<{ status: KitBroadcastSummary["status"]; send_at?: string | null }>;
  /**
   * Presente = a releitura pode APAGAR o broadcast de um lote (e-mail 1/2/3)
   * `unverified` que o Kit mostra não-agendado (mesma regra do `--send` em
   * `confirmOrCleanUpScheduledLot`). Ausente = só leitura (`--reconcile`,
   * dry-run): nunca escreve no Kit.
   */
  deleteBroadcast?(id: number): Promise<void>;
  /**
   * #9484/#9487: id da conta Kit ATUAL (`GET /account` → `account.id`). Um
   * 404 na releitura só conta como "broadcast apagado" se este id for IGUAL
   * ao `kit_account_id` gravado no lote na criação — `GET /account` 200 sozinho
   * só prova que a chave funciona, não que é a conta DONA do lote. Ausente,
   * lançando, id diferente ou lote sem id gravado → `unverified`. Ver
   * `confirmOrCleanUpScheduledLot`.
   */
  getAccountId?(): Promise<string>;
}

/**
 * #9367 item 1: o laço de releitura dos lotes — compartilhado entre
 * `--reconcile` e o INÍCIO de cada `--send`.
 *
 * O buraco que fecha: um `--send` cria o broadcast agendado de e-mail 1/2,
 * mas a releitura de confirmação falha (rede) → lote `created`
 * (`unverified`). Sem `email1_sent_at` gravado, a régua não ancora (e-mail
 * 2/3 nunca planejados); e como `hasConfirmedKitLotForEntry` conta `created`
 * como confirmado, a entrada também nunca entra num lote novo — presa em
 * silêncio. Nada em produção agenda `--reconcile`, e a streak do alarme
 * zerava na rodada seguinte. Rodando este laço antes de planejar, a rodada
 * `--send` seguinte relê o lote: agendado/enviado → grava o envio nas
 * entries; não agendado → apaga e cancela (entradas voltam ao plano); ainda
 * ilegível → conta em `stillUnverified` (o caller soma em `lots_unverified`,
 * a streak não zera).
 *
 * Para cada lote:
 *   - terminal (`completed`/`cancelled`): backfill local das entries (#9060).
 *   - sem `broadcast_id` (`pending`): nada a reler (`claimLot` decide).
 *   - lote `unverified` (`created`, sem `schedule_failed` — e-mail 1/2 e,
 *     desde 20/10/2026, também o 3) com
 *     `deps.deleteBroadcast`: `confirmOrCleanUpScheduledLot`.
 *   - resto: `reconcileLotWithKit` (só leitura); falha vira `last_error`.
 *
 * Sempre aplica o resultado no `store` EM MEMÓRIA (o plano que vem depois
 * enxerga as entries atualizadas); com `persist`, também grava cada lote no
 * disco (`persistLotUpdate`/`backfillTerminalLotEntries`, sob lock — nunca
 * um `writeStore` de lote-múltiplo fora do lock, #8136).
 */
export async function reconcileOpenLots(
  opts: { storePath: string; store: OnboardingStore; persist: boolean; nowMs?: number },
  deps: ReconcileOpenLotsDeps,
): Promise<{ results: OpenLotReconcileRow[]; stillUnverified: number; orphanDrafts: number }> {
  const { storePath, store, persist } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  store.kit_transport ??= { lots: {} };
  const results: OpenLotReconcileRow[] = [];
  let stillUnverified = 0;
  let orphanDrafts = 0;
  for (const lot of Object.values(store.kit_transport.lots)) {
    if (lot.status === "completed" || lot.status === "cancelled") {
      // #9060 item 1: terminal não é relido no Kit, mas as entries de um
      // lote concluído antes do #9058 podem nunca ter sido marcadas.
      const inMemory = applyKitLotToEntries(store.entries, lot, nowIso);
      const backfilled = persist ? backfillTerminalLotEntries(storePath, lot.lot_id, nowMs) : inMemory;
      if (backfilled > 0) results.push({ lot_id: lot.lot_id, before: lot.status, after: lot.status, backfilled });
      continue;
    }
    if (lot.broadcast_id == null) continue;
    // #16159: lote gravado logo depois do `createBroadcast` por uma rodada que
    // pode ainda estar conferindo/agendando o rascunho: não apagar nem marcar
    // enquanto a atividade for recente (a mesma janela do `blocked_concurrent`).
    // `schedule_failed` nunca é "em andamento" (a rodada já encerrou o trabalho
    // nele; as entradas voltaram ao plano): sempre relido, senão um broadcast
    // "PODE ESTAR AGENDADO" passaria despercebido e o lote novo duplicaria o e-mail.
    // Vale também pro lote restaurado do registro (o `patch` traz `last_attempt_at`).
    // A rodada seguinte, já com o lote velho, decide pela releitura.
    if (isLotInFlight(lot, nowMs)) {
      results.push({ lot_id: lot.lot_id, before: lot.status, after: lot.status, in_flight: true });
      continue;
    }
    const before = lot.status;
    // Desde 20/10/2026 (#7922) o e-mail 3 também nasce agendado, então um
    // lote de e-mail 3 `created` é agendamento não confirmado, igual ao 1/2.
    // Rascunho LEGADO de e-mail 3 (anterior à mudança, nunca aprovado) cai
    // aqui também: a releitura o vê não-agendado, apaga e cancela, e as
    // entries voltam ao plano automático (dentro da janela de graça).
    const isUnverified = lot.status === "created" && lot.schedule_failed !== true;
    // #10610 item 1: rascunho órfão de lote `schedule_failed` (o DELETE de
    // limpeza falhou numa rodada anterior). As entradas já foram pra um lote
    // novo — um envio manual desse rascunho pela UI do Kit mandaria o e-mail
    // em dobro. Com limpeza permitida, retenta o DELETE (mesma releitura de
    // `confirmOrCleanUpScheduledLot`: agendado à mão → vira agendado; 404 da
    // conta dona → cancelado); se o rascunho continuar lá, conta em
    // `orphanDrafts` (falha da rodada enquanto existir).
    const isOrphanDraft = lot.status === "created" && lot.schedule_failed === true;
    let updated: OnboardingKitLot;
    const row: OpenLotReconcileRow = { lot_id: lot.lot_id, before, after: before };
    if ((isUnverified || isOrphanDraft) && deps.deleteBroadcast) {
      updated = { ...lot };
      const outcome = await confirmOrCleanUpScheduledLot(updated, {
        getBroadcast: deps.getBroadcast,
        deleteBroadcast: deps.deleteBroadcast,
        ...(deps.getAccountId ? { getAccountId: deps.getAccountId } : {}),
      });
      updated.last_reconciled_at = nowIso;
      row.recovered = outcome;
      if (isOrphanDraft) {
        // Releitura falha (`unverified`) ou DELETE falho de novo: o marcador
        // segue no lote (copiado acima) e o rascunho pode seguir no Kit.
        if (updated.status === "created" && updated.schedule_failed === true) {
          orphanDrafts++;
          row.error = updated.last_error ?? undefined;
        }
      } else if (outcome === "unverified") {
        stillUnverified++;
        row.error = updated.last_error ?? undefined;
      }
    } else {
      // #10610 item 2: no `--reconcile` (só leitura) a releitura é capturada
      // pra detectar o lote `created` que o Kit mostra como RASCUNHO.
      let remoteStatus: string | null | undefined;
      const getBroadcastSpy = async (id: number) => {
        const r = await deps.getBroadcast(id);
        remoteStatus = r.status;
        return r;
      };
      try {
        updated = await reconcileLotWithKit(lot, getBroadcastSpy, nowIso);
        if (isUnverified && shouldMarkStaleDraftScheduleFailed(lot, remoteStatus, nowMs)) {
          // Rollback (switch desligado): nada mais roda o `--send` do Kit, e o
          // lote `created` prendia as entradas (contam como confirmadas, e no
          // e-mail 3 ficam `campaign_created`) sem e-mail nenhum. Marcar
          // `schedule_failed` devolve as entradas ao plano (a Brevo assume no
          // rollback) e, com o switch ligado, o próximo `--send` retenta o
          // DELETE (item 1). Só lote velho (> LOT_STALE_AFTER_MS): um `--send`
          // concorrente pode estar entre criar e agendar o broadcast.
          updated = {
            ...updated,
            schedule_failed: true,
            last_error: `releitura (--reconcile) viu o broadcast ${lot.broadcast_id} ainda em rascunho — e-mail não sai sozinho; lote marcado schedule_failed (entradas voltam ao plano; o rascunho fica no Kit até o próximo --send apagar) (#10610)`,
          };
        }
      } catch (e) {
        updated = { ...lot, last_error: (e as Error).message };
        row.error = (e as Error).message;
        if (isUnverified) stillUnverified++;
      }
    }
    row.after = updated.status;
    store.kit_transport.lots[lot.lot_id] = updated;
    applyKitLotToEntries(store.entries, updated, nowIso);
    if (persist) persistLotUpdate(storePath, updated, nowMs);
    results.push(row);
  }
  return { results, stillUnverified, orphanDrafts };
}

/**
 * #10610 item 2: no `--reconcile` só-leitura, um lote `created` (sem
 * `schedule_failed`) cujo broadcast o Kit mostra EXATAMENTE como `draft`, e
 * cujo registro local tem mais de `LOT_STALE_AFTER_MS`, nunca vai sair
 * sozinho — vira `schedule_failed`. Status remoto ausente/desconhecido NÃO
 * marca (o `created` default de `mapKitBroadcastStatusToLocal` não prova
 * rascunho); data ilegível também não (fail-safe: tratado como recente). @pure
 */
export function shouldMarkStaleDraftScheduleFailed(
  lot: Pick<OnboardingKitLot, "created_at" | "last_attempt_at">,
  remoteStatus: string | null | undefined,
  nowMs: number,
): boolean {
  if (remoteStatus !== "draft") return false;
  const createdMs = lotLastActivityMs(lot); // #16159: conta a atividade recente, não só o nascimento
  if (!Number.isFinite(createdMs)) return false;
  return nowMs - createdMs > LOT_STALE_AFTER_MS;
}

/**
 * #7922 (pré-requisito do corte, §3 de docs/onboarding-kit-cutover.md):
 * registra o resultado de uma rodada `--send` NÃO-piloto em
 * `store.kit_transport.last_send_run` + `consecutive_failed_send_runs`
 * (`recordKitSendRun`), sob o MESMO lock + releitura fresca de
 * `persistLotUpdate` — é o sinal que o alarme de continuidade
 * (`onboarding-continuity-alarm.ts`) lê quando o transporte Kit está ativo.
 * Store corrompido lança (mesma classe de `claimLot`/`persistLotUpdate`:
 * nunca regravar um vazio por cima do arquivo bom).
 */
export function stampKitSendRun(storePath: string, run: KitSendRunRecord): void {
  const lockPath = `${storePath}.lock`;
  withFileLock(
    lockPath,
    () => {
      const { store: freshStore, corrupted } = readStore(storePath);
      if (corrupted) {
        throw new Error(
          `[onboarding-kit-transport] store em "${storePath}" está CORROMPIDO (JSON ilegível) — recusando registrar a ` +
            `rodada --send (last_send_run). Repare/restaure o store antes de rodar --send de novo.`,
        );
      }
      freshStore.kit_transport ??= { lots: {} };
      recordKitSendRun(freshStore.kit_transport, run);
      writeStore(freshStore, storePath);
    },
    30_000,
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * #16167: lote sem `broadcast_id` no store cujo broadcast está no registro de
 * último recurso (`<store>.pending-broadcasts.json`, #16159). `--cancel-lot` e
 * `--approve-email3-lot` leem o store direto e diriam "nada a apagar"/"rode
 * --send" sobre um broadcast que existe no Kit: aqui recusam com a causa real.
 * Registro ilegível lança (nunca vale como "sem pendência").
 */
function refuseIfBroadcastIsOnlyInSidecar(storePath: string, lotId: string, flag: string): void {
  const rec = readPendingBroadcastSidecar(storePath).find((r) => r.lot_id === lotId);
  if (rec == null) return;
  process.stderr.write(
    `[onboarding-kit-transport] lote "${lotId}" não tem broadcast_id no store, mas o broadcast ${rec.broadcast_id} existe no Kit e está em ${pendingBroadcastSidecarPath(storePath)} (#16159). ` +
      `${flag} não age sobre ele daqui: rode --send para o registro ser devolvido ao store (ou grave o lote à mão) e repita.\n`,
  );
  process.exit(2);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  loadProjectEnv(args.envRoot);

  const configPathAbs = args.configPath ?? resolve(ROOT, "platform.config.json");
  const kitTransportCfg = loadKitTransportConfig(configPathAbs);
  if (args.skipIfDisabled && !args.pilot && kitTransportCfg.enabled !== true) {
    // Rollback (§6 de docs/onboarding-kit-cutover.md): nada a fazer, e não é
    // falha. Sem a flag, `--send` com o switch desligado segue saindo 2.
    console.log(JSON.stringify({ mode: "skip", reason: "onboarding.kit_transport.enabled não é true — transporte Kit desligado (rollback)" }));
    return;
  }
  const onboardingCfg = loadOnboardingConfig(configPathAbs);
  const realStorePath = resolve(ROOT, onboardingCfg.store_path ?? DEFAULT_STORE_PATH);
  let pilotRecipients: string[] = [];
  let storePath: string;
  if (args.pilot) {
    // #7922 piloto — camada 1: store isolado obrigatório, ANTES de ler qualquer store.
    try {
      pilotRecipients = parsePilotRecipients(args.pilotRecipientsRaw);
      storePath = assertPilotStoreIsolated(args.storePath, [realStorePath, DEFAULT_STORE_PATH]);
    } catch (e) {
      process.stderr.write(`${(e as Error).message}\n`);
      process.exit(2);
    }
  } else {
    if (args.pilotRecipientsRaw != null || args.pilotAllowUnechoedFilter) {
      process.stderr.write("[onboarding-kit-transport] --pilot-recipients/--pilot-allow-unechoed-filter só valem com --pilot.\n");
      process.exit(2);
    }
    storePath = args.storePath ?? realStorePath;
  }

  // #7922 (alarme de continuidade do transporte Kit): com o kill switch
  // LIGADO, uma rodada `--send` de produção que aborta antes de processar os
  // lotes (backend errado, config Kit ausente) é e-mail que não sai —
  // registra a rodada como abortada. Store CORROMPIDO não tem como ser
  // registrado (a gravação também falha) e o alarme NÃO cobre esse caso:
  // ele lê o mesmo store ilegível e responde `cannot-verify`, sem issue nem
  // e-mail — quem sinaliza é o exit != 0 desta rodada.
  const isProductionSend =
    args.send && !args.pilot && args.cancelLotId == null && args.approveEmail3LotId == null && !args.reconcileOnly && kitTransportCfg.enabled === true;
  const abortSend: (reason: string) => never = (reason) => {
    if (isProductionSend) {
      recordKitSendRunSafely(storePath, {
        lots_created: 0,
        lots_failed: 0,
        lots_unverified: 0,
        blocked_concurrent: 0,
        refresh_candidates: 0,
        refresh_failed: 0,
        content_skipped: 0,
        aborted: true,
        error: redactEmails(reason),
      });
    }
    process.exit(2);
  };

  const backend = resolveNewsletterSubscriberBackend(configPathAbs);
  if (backend !== "kit") {
    process.stderr.write(
      `[onboarding-kit-transport] backend de assinante atual é "${backend}", não "kit" — nada a taguear/enviar. Abortando.\n`,
    );
    abortSend(`backend de assinante "${backend}", não "kit"`);
  }

  const kitResult = resolveKitConfig();
  if (!kitResult.ok) {
    process.stderr.write(`[onboarding-kit-transport] ${kitResult.reason}\n`);
    abortSend(`config Kit: ${kitResult.reason}`);
  }
  const kitCfg = kitResult.config;

  // #7922 (gap #2, mesma classe do guard em `claimLot`/`persistLotUpdate`
  // abaixo): sem checar `corrupted`, um JSON ilegível vira silenciosamente
  // um store vazio, e `--cancel-lot`/`--approve-email3-lot`/`--reconcile`
  // (que leem `store.kit_transport.lots` desta cópia) reportariam "lote não
  // encontrado" — nunca "store corrompido" — mascarando a causa real.
  const { store, corrupted } = readStore(storePath);
  if (corrupted) {
    process.stderr.write(
      `[onboarding-kit-transport] store em "${storePath}" está CORROMPIDO (JSON ilegível) — abortando antes de decidir/tocar ` +
        `qualquer lote sobre um snapshot que "readStore" já esvaziou silenciosamente. Repare/restaure o store antes de rodar de novo.\n`,
    );
    abortSend("store corrompido");
  }
  store.kit_transport ??= { lots: {} };

  // --- Kill switch dedicado — checado ANTES de qualquer ação de escrita.
  // Leituras (--reconcile, dry-run de plano) não dependem dele: consultar o
  // Kit não é "armar" o transporte. ---
  const writeRequested = args.send || args.cancelLotId != null || args.approveEmail3LotId != null;
  if (isWriteBlockedByKillSwitch(writeRequested, kitTransportCfg.enabled, args.pilot)) {
    process.stderr.write(
      "[onboarding-kit-transport] ⏸️  onboarding.kit_transport.enabled não é `true` em platform.config.json — " +
        "nenhuma escrita ao Kit é permitida (kill switch dedicado, #7922). Ligar é decisão do editor.\n",
    );
    process.exit(2);
  }

  // --- Modos dedicados: --cancel-lot / --approve-email3-lot (não recomputam plano) ---
  if (args.cancelLotId) {
    const lot = store.kit_transport.lots[args.cancelLotId];
    if (!lot) {
      process.stderr.write(`[onboarding-kit-transport] lote "${args.cancelLotId}" não encontrado no store.\n`);
      process.exit(2);
    }
    if (lot.broadcast_id == null) {
      // #16167: o store sem `broadcast_id` pode ser só a gravação que falhou; o broadcast
      // existe no Kit e está no registro de último recurso. "Nada a apagar" seria falso.
      refuseIfBroadcastIsOnlyInSidecar(storePath, args.cancelLotId, "--cancel-lot");
      process.stderr.write(`[onboarding-kit-transport] lote "${args.cancelLotId}" não tem broadcast criado — nada a apagar.\n`);
      process.exit(2);
    }
    if (args.pilot) {
      // #7922 piloto: só cancela lote do piloto (prefixo da tag) com destinatários da allowlist.
      try {
        assertPilotCancelable(lot, pilotRecipients);
      } catch (e) {
        process.stderr.write(`${(e as Error).message}\n`);
        process.exit(2);
      }
    }
    try {
      const outcome = await cancelKitLot(lot, (id) => deleteBroadcast(id, kitCfg), memoizedKitAccountId(kitCfg));
      persistLotUpdate(storePath, lot);
      console.log(JSON.stringify({ mode: "cancel-lot", lot_id: lot.lot_id, broadcast_id: lot.broadcast_id, ok: true, ...(outcome === "already_gone" ? { note: "broadcast já não existia no Kit (404)" } : {}) }, null, 2));
    } catch (e) {
      // #7922: 422 "Broadcast has already been sent." é esperado quando o
      // envio já começou entre a leitura do store e esta chamada — não é bug
      // do cancelamento, é o Kit confirmando que não há mais o que cancelar.
      lot.last_error = (e as Error).message;
      persistLotUpdate(storePath, lot);
      console.log(JSON.stringify({ mode: "cancel-lot", lot_id: lot.lot_id, broadcast_id: lot.broadcast_id, ok: false, error: redactEmails((e as Error).message) }, null, 2));
      process.exitCode = 1;
    }
    return;
  }

  if (args.approveEmail3LotId) {
    const lot = store.kit_transport.lots[args.approveEmail3LotId];
    if (!lot) {
      process.stderr.write(`[onboarding-kit-transport] lote "${args.approveEmail3LotId}" não encontrado no store.\n`);
      process.exit(2);
    }
    if (!args.sendAt) {
      process.stderr.write("[onboarding-kit-transport] --approve-email3-lot exige --send-at <iso>.\n");
      process.exit(2);
    }
    if (lot.broadcast_id == null) {
      refuseIfBroadcastIsOnlyInSidecar(storePath, args.approveEmail3LotId, "--approve-email3-lot"); // #16167
      process.stderr.write(`[onboarding-kit-transport] lote "${args.approveEmail3LotId}" não tem broadcast criado ainda — rode --send primeiro.\n`);
      process.exit(2);
    }
    // #8136 fleet review (code-reviewer, P3): sem este check explícito,
    // `--approve-email3-lot` aceitaria um lot_id de email1/email2 e
    // reagendaria aquele broadcast silenciosamente. Desde 20/10/2026 o
    // comando é MANUAL e opcional (o `--send` diário já agenda o e-mail 3).
    if (lot.kind !== "email3") {
      process.stderr.write(
        `[onboarding-kit-transport] lote "${args.approveEmail3LotId}" é kind="${lot.kind}", não "email3" — --approve-email3-lot só se aplica a lotes de e-mail 3.\n`,
      );
      process.exit(2);
    }
    if (args.pilot) {
      // #7922 piloto: repete prefixo + allowlist + tag + filtro e agenda pelo
      // caminho verificado (PATCH com filtro + releitura pós-PATCH).
      const sendAt = args.sendAt;
      try {
        const res = await approvePilotEmail3Lot(buildPilotKitDeps(kitCfg), lot, {
          recipients: pilotRecipients,
          sendAtFn: () => sendAt,
          allowUnechoedFilter: args.pilotAllowUnechoedFilter,
        });
        console.log(
          JSON.stringify(
            { mode: "PILOT-approve-email3-lot", lot_id: lot.lot_id, broadcast_id: lot.broadcast_id, status: res.status, send_at: res.send_at, filter_verification: res.verification.status },
            null,
            2,
          ),
        );
      } catch (e) {
        lot.last_error = redactEmails((e as Error).message);
        process.stderr.write(`${lot.last_error}\n`);
        process.exitCode = 1;
      } finally {
        try {
          persistLotUpdate(storePath, lot);
        } catch (pe) {
          process.stderr.write(`${recordUnpersistedLot(storePath, lot, pe)}\n`);
          process.exitCode = 1;
        }
      }
      return;
    }
    // Mesma confirmação do `runProductionKitLot` (#7922, re-review da PR
    // #10607): tag + filtro relido antes do PATCH, filtro + `scheduled` com
    // `send_at` ecoado depois; senão o rascunho é apagado.
    try {
      await approveProductionEmail3Lot(buildPilotKitDeps(kitCfg), lot, { sendAt: args.sendAt, alert: productionOrphanAlert() });
      console.log(JSON.stringify({ mode: "approve-email3-lot", lot_id: lot.lot_id, broadcast_id: lot.broadcast_id, status: lot.status, send_at: lot.send_at }, null, 2));
    } catch (e) {
      process.stderr.write(`${redactEmails((e as Error).message)}\n`);
      process.exitCode = 1;
    } finally {
      persistLotUpdate(storePath, lot);
    }
    return;
  }

  // --- --reconcile: só releitura de status dos lotes não-terminais ---
  if (args.reconcileOnly) {
    // #8136 fleet review (comment-analyzer, alta/P2): a versão anterior lia
    // `store` uma vez no topo de `main()`, mutava vários lotes em memória
    // durante o loop (com chamadas de rede `await` entre cada um) e só
    // escrevia tudo de volta com UM `writeStore` não-locked no fim — sem
    // passar pelo mesmo lock/re-leitura fresca que `claimLot`/
    // `persistLotUpdate` já usam. Um `--send` concorrente que reivindicasse/
    // persistisse um lote NESSA janela seria sobrescrito pelo `writeStore`
    // deste bloco, que carrega um snapshot desatualizado daquele lote. Fix:
    // persistir CADA lote individualmente via `persistLotUpdate` (mesmo
    // lock + re-leitura fresca de `claimLot`) assim que ele é reconciliado —
    // nunca um `writeStore` de lote-múltiplo fora do lock. A chamada de rede
    // (`reconcileLotWithKit`) continua fora do lock, de propósito (não
    // segurar o lock por 30s através de N round-trips de rede).
    //
    // #9367 item 1: o laço vive em `reconcileOpenLots` (compartilhado com o
    // início de cada `--send`). Aqui SEM `deleteBroadcast` — `--reconcile` é
    // só leitura e roda até com o kill switch desligado.
    const { results } = await reconcileOpenLots({ storePath, store, persist: true }, { getBroadcast: (id) => getBroadcast(id, kitCfg) });
    // #16167: lote que só existe no registro de último recurso não aparece em `results`
    // (o store não tem o `broadcast_id`); listar evita ler "nada pendente" por engano.
    let pendingBroadcasts: Array<{ lot_id: string; kind: string; broadcast_id: number }> | undefined;
    let pendingBroadcastsError: string | undefined;
    try {
      const recs = readPendingBroadcastSidecar(storePath);
      if (recs.length > 0) pendingBroadcasts = recs.map((r) => ({ lot_id: r.lot_id, kind: r.kind, broadcast_id: r.broadcast_id }));
    } catch (e) {
      pendingBroadcastsError = (e as Error).message;
    }
    console.log(
      JSON.stringify(
        { mode: "reconcile", results, ...(pendingBroadcasts ? { pending_broadcasts_not_in_store: pendingBroadcasts } : {}), ...(pendingBroadcastsError ? { pending_broadcasts_error: pendingBroadcastsError } : {}) },
        null,
        2,
      ),
    );
    return;
  }

  if (args.pilot) {
    const snippetsDirPilot = resolve(ROOT, args.snippetsDir ?? onboardingCfg.snippets_dir ?? "data/snippets");
    let result: PilotPlanResult;
    try {
      result = await runPilotPlan(
        { send: args.send, allowUnechoedFilter: args.pilotAllowUnechoedFilter, storePath, store, recipients: pilotRecipients },
        {
          kit: buildPilotKitDeps(kitCfg),
          fetchSubscription: (e) =>
            fetchSubscriptionByIdKit(kitCfg, e.kit_subscriber_id != null ? String(e.kit_subscriber_id) : e.subscription_id, e.email),
          loadSnippet: (n) => loadSnippet(snippetsDirPilot, n),
          claimLot,
          persistLotUpdate,
          now: () => Date.now(),
        },
      );
    } catch (e) {
      process.stderr.write(`${redactEmails((e as Error).message)}\n`);
      process.exit(2);
    }
    console.log(JSON.stringify(result.summary, null, 2));
    if (result.failed) process.exitCode = 1;
    return;
  }

  // --- Plano normal: candidatos devidos → lotes por kind ---
  // #7922 (alarme de continuidade do transporte Kit): a rodada `--send` é
  // SEMPRE registrada — inclusive quando morre no meio (claimLot/
  // persistLotUpdate lançando): o registro sai com `aborted: true` e os
  // contadores parciais, e o erro segue propagando (exit != 0).
  const counters: SendRunCounters = {
    lots_created: 0,
    lots_failed: 0,
    lots_unverified: 0,
    blocked_concurrent: 0,
    refresh_candidates: 0,
    refresh_failed: 0,
    content_skipped: 0,
  };
  const summary = await runAndRecordSendRun(storePath, args.send, counters, () =>
    runNormalPlan({ args, onboardingCfg, store, kitCfg, kitTransportEnabled: kitTransportCfg.enabled === true, storePath }, counters),
  );
  console.log(JSON.stringify(summary, null, 2));
  // #7922 (fleet review da PR #10607, lição do #10603): rodada que FALHOU em
  // entregar sai != 0 — nunca exit 0 com ERRO no log. Só abort ou lote falho
  // (inclui `schedule_failed` novo): um 429 transitório no refresh, um snippet
  // ausente ou um lote ainda `unverified` contam na streak do alarme de
  // continuidade (`isFailedKitSendRun`), mas não derrubam a unit no dia.
  // #11340: idem lote cuja tag só estava atrasada (`lots_failed_retryable`).
  const run = summary.send_run as KitSendRunRecord | undefined;
  if (run != null && shouldExitNonZeroForKitSendRun(run)) process.exitCode = 1;
}

/**
 * Roda o plano normal e REGISTRA a rodada `--send` (`stampKitSendRun`) —
 * sempre: rodada que lança no meio sai como `aborted: true` com os contadores
 * parciais e o erro segue propagando (exit != 0 via `main().catch`). Falha
 * ao registrar não desfaz o que a rodada fez; vira exit != 0 visível.
 * Exportado pra teste (o caminho de exceção não é reproduzível por
 * subprocesso sem corromper o próprio store onde o registro é gravado).
 */
export async function runAndRecordSendRun(
  storePath: string,
  send: boolean,
  counters: SendRunCounters,
  run: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  let summary: Record<string, unknown>;
  try {
    summary = await run();
  } catch (e) {
    if (send) recordKitSendRunSafely(storePath, { ...counters, aborted: true, error: redactEmails((e as Error).message) });
    throw e;
  }
  if (send) summary.send_run = recordKitSendRunSafely(storePath, { ...counters });
  return summary;
}

/**
 * #7922: confirma o agendamento de um broadcast de onboarding recém-criado
 * (e-mail 1/2 e, desde 20/10/2026, também o 3)
 * pela RELEITURA no Kit (mesma regra de `schedule-newsletter-kit.ts`: 2xx do
 * POST não é prova; o que vale é o `send_at` ecoado no GET — `status` é só
 * diagnóstico). Muta `lot`.
 *   - `"scheduled"`: releitura com status `scheduled` + `send_at` válido
 *     ecoado, OU status `sending`/`completed` (o envio já começou — #9367
 *     item 2: nesse caso o `send_at` pode nem vir ecoado, e mesmo assim é
 *     ENVIADO; nunca apagar). Lote `scheduled`/`completed`.
 *   - `"unscheduled"`: qualquer outra releitura — sem `send_at`, ou status
 *     fora de {scheduled, sending, completed} (#9367 item 3: `aborted` com
 *     `send_at` ecoado NÃO é agendado). O e-mail não sai sozinho. Apaga o
 *     broadcast e marca o lote `cancelled` (as entradas voltam ao plano na
 *     rodada seguinte); se o DELETE falhar, o lote fica `created` com
 *     `schedule_failed: true`, que tira dele o status de "confirmado"
 *     (`hasConfirmedKitLotForEntry`) — nunca prende as entradas. Exceção
 *     (#9367 item 2): DELETE que devolve 422 "already been sent" é o Kit
 *     dizendo que o broadcast JÁ SAIU (releitura atrasada além do `send_at`)
 *     — vira `"scheduled"` com lote `completed`, nunca volta ao plano (seria
 *     o e-mail 1 em dobro).
 *   - `"unverified"`: a releitura falhou (rede/API). Não se declara falha de
 *     ENTREGA sem leitura: o lote fica `created` (dedup preservada — não
 *     cria 2º broadcast pra quem pode já estar agendado), e a rodada conta
 *     como falha de transporte (`lots_unverified`). A rodada `--send`
 *     seguinte relê o lote ANTES de planejar (`reconcileOpenLots`, #9367
 *     item 1) — sem depender de um `--reconcile` agendado.
 */
export async function confirmOrCleanUpScheduledLot(
  // #10628: `KitBroadcastLot` (não só `OnboardingKitLot`) — o executor das
  // sequências de apoio/formulário relê os lotes dele com esta MESMA regra.
  lot: KitBroadcastLot,
  deps: {
    getBroadcast: (id: number) => Promise<{ status?: string | null; send_at?: string | null }>;
    deleteBroadcast: (id: number) => Promise<void>;
    /** #9484/#9487: ver `ReconcileOpenLotsDeps.getAccountId`. Ausente = 404 na releitura nunca cancela. */
    getAccountId?: () => Promise<string>;
  },
): Promise<"scheduled" | "unscheduled" | "unverified"> {
  const id = lot.broadcast_id as number;
  let reread: { status?: string | null; send_at?: string | null };
  try {
    reread = await deps.getBroadcast(id);
  } catch (e) {
    if (isKitNotFoundError(e)) {
      // #9484/#9487: 404 só prova deleção se a conta ATUAL é a dona do lote.
      // Com a chave de OUTRA conta Kit (credencial trocada, `.env` de outra
      // máquina) TODO broadcast dá 404 e `GET /account` ainda dá 200 —
      // cancelar aqui devolveria as entradas ao plano e a rodada seguinte
      // criaria outro broadcast na conta real (e-mail em dobro). Sem prova
      // (lote legado sem id, probe ausente/falhando, id diferente), o lado
      // seguro é `unverified`.
      const accountError = await verifyLotAccount(lot, deps.getAccountId);
      if (accountError != null) {
        lot.status = "created";
        lot.last_error = `releitura do broadcast ${id} deu 404, mas não há prova de que a conta Kit atual é a dona do lote (${accountError}) — 404 NÃO tratado como deleção; agendamento NÃO confirmado`;
        return "unverified";
      }
      // #9460: 404 permanente = broadcast apagado (ex.: à mão na UI do Kit).
      // Não existe, logo não está agendado — mesma saída do "unscheduled"
      // com DELETE ok: lote `cancelled`, entradas voltam ao plano. Mantê-lo
      // `created` prenderia as entradas (contam como confirmadas) e o streak
      // de `lots_unverified` nunca zeraria.
      lot.status = "cancelled";
      lot.send_at = null;
      delete lot.schedule_failed;
      lot.last_error = `broadcast ${id} não existe mais no Kit (404 na releitura) — lote cancelado (entradas voltam ao plano)`;
      return "unscheduled";
    }
    lot.status = "created";
    lot.last_error = `releitura do broadcast ${id} falhou — agendamento NÃO confirmado: ${redactEmails((e as Error).message)}`;
    return "unverified";
  }
  const sendAt = reread.send_at ?? null;
  const sendAtValid = sendAt != null && !Number.isNaN(Date.parse(sendAt));
  if (reread.status === "sending" || reread.status === "completed") {
    // #9367 item 2: já saiu (ou está saindo) — enviado, com ou sem `send_at`.
    if (sendAtValid) lot.send_at = sendAt;
    lot.status = "completed";
    lot.last_error = null;
    delete lot.schedule_failed;
    return "scheduled";
  }
  if (reread.status === "scheduled" && sendAtValid) {
    lot.send_at = sendAt;
    lot.status = "scheduled";
    lot.last_error = null;
    delete lot.schedule_failed;
    return "scheduled";
  }
  const why = `broadcast ${id} sem agendamento na releitura (send_at ${JSON.stringify(reread.send_at ?? null)}, status Kit "${reread.status ?? "?"}") — e-mail não sai sozinho`;
  try {
    await deps.deleteBroadcast(id);
    lot.status = "cancelled";
    lot.send_at = null;
    lot.last_error = `${why}; broadcast apagado, lote cancelado (entradas voltam ao plano)`;
  } catch (e) {
    if (isKitAlreadySentError(e)) {
      // #9367 item 2: o Kit recusou apagar porque o broadcast já foi enviado.
      lot.status = "completed";
      delete lot.schedule_failed;
      lot.last_error = `${why}; DELETE recusado com 422 "already been sent" — broadcast JÁ ENVIADO, lote marcado completed`;
      return "scheduled";
    }
    if (isKitNotFoundError(e)) {
      // #9460: sumiu entre a releitura e o DELETE — o efeito desejado (não
      // existir broadcast) já vale. #9484: aqui não precisa de probe — a
      // releitura logo acima achou ESTE broadcast nesta mesma conta (200),
      // o que já prova que a credencial é a certa.
      lot.status = "cancelled";
      lot.send_at = null;
      delete lot.schedule_failed;
      lot.last_error = `${why}; DELETE devolveu 404 — broadcast já não existe, lote cancelado (entradas voltam ao plano)`;
      return "unscheduled";
    }
    lot.status = "created";
    lot.schedule_failed = true;
    lot.last_error = `${why}; DELETE falhou (${redactEmails((e as Error).message)}) — rascunho ficou no Kit, lote marcado schedule_failed`;
  }
  return "unscheduled";
}

/** #9487: confere, sem lançar, que a conta Kit atual é a que criou o lote.
 *  `null` = mesma conta (404 pode ser tratado como deleção); string = motivo
 *  de NÃO confiar no 404. Lote sem `kit_account_id` (legado) nem consulta a
 *  conta — não há com o que comparar. */
async function verifyLotAccount(lot: KitBroadcastLot, getAccountId: (() => Promise<string>) | undefined): Promise<string | null> {
  const saved = lot.kit_account_id;
  if (saved == null || saved === "") return "lote sem id de conta Kit gravado (legado)";
  if (!getAccountId) return "probe de conta ausente";
  let current: string;
  try {
    current = await getAccountId();
  } catch (e) {
    return `GET /account falhou: ${redactEmails((e as Error).message)}`;
  }
  if (current !== saved) return `conta Kit atual (${current}) difere da que criou o lote (${saved})`;
  return null;
}

/** #9487: id da conta Kit da credencial em uso — `GET /account` →
 *  `account.id` (aceita também o objeto flat na raiz), normalizado pra
 *  string. Usa `kitFetch` cru (não `getKitAccount`, que exige
 *  `subscriber_limit` e lançaria por forma de envelope, não por conta).
 *  Resposta sem id → lança (sem id não há como provar a conta). */
export async function fetchKitAccountId(kitCfg: KitConfig): Promise<string> {
  const data = await kitFetch<Record<string, unknown> | undefined>("/account", { config: kitCfg });
  return extractKitAccountId(data);
}

/** #9487: parte pura de `fetchKitAccountId`. */
export function extractKitAccountId(data: unknown): string {
  const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
  const raw =
    obj && typeof obj.account === "object" && obj.account !== null ? (obj.account as Record<string, unknown>) : obj;
  const id = raw?.id;
  if ((typeof id === "number" && Number.isFinite(id)) || (typeof id === "string" && id.trim() !== "")) return String(id).trim();
  throw new Error(`GET /account sem "account.id" utilizável — não dá pra provar qual conta Kit está em uso`);
}

/** #9487: memoiza `fetchKitAccountId` por rodada (a chave não muda dentro do
 *  processo). #9489: só o SUCESSO fica memoizado — uma rejeição transitória
 *  (5xx) limpa o memo, senão todo lote criado depois na rodada sairia sem
 *  `kit_account_id`. */
export function memoizeAccountId(fetchId: () => Promise<string>): () => Promise<string> {
  let p: Promise<string> | null = null;
  return () => {
    if (!p) {
      const cur: Promise<string> = fetchId().catch((e) => {
        if (p === cur) p = null;
        throw e;
      });
      p = cur;
    }
    return p;
  };
}

function memoizedKitAccountId(kitCfg: KitConfig): () => Promise<string> {
  return memoizeAccountId(() => fetchKitAccountId(kitCfg));
}

/** #9367 item 2: `DELETE /broadcasts/{id}` de um broadcast que já saiu
 *  devolve 422 `"Broadcast has already been sent."` (confirmado ao vivo —
 *  docstring de `kit-broadcasts.ts`). É o Kit confirmando o ENVIO, não uma
 *  falha do DELETE. */
export function isKitAlreadySentError(e: unknown): boolean {
  return e instanceof KitApiError && e.status === 422 && /already been sent/i.test(e.body);
}

/** #9460: 404 do Kit num broadcast = ele não existe (apagado na UI). Pra
 *  releitura/DELETE de lote, equivale a "não agendado". */
export function isKitNotFoundError(e: unknown): boolean {
  return e instanceof KitApiError && e.status === 404;
}

/** `--cancel-lot`: apaga o broadcast e marca o lote `cancelled`. #9460: 404 no
 *  DELETE (broadcast já apagado à mão) também cancela — antes o lote ficava
 *  `created` pra sempre e só editar o store resolvia. Outros erros propagam
 *  (o caller grava `last_error` e sai != 0). Muta `lot`. */
export async function cancelKitLot(
  lot: OnboardingKitLot,
  deleteFn: (id: number) => Promise<void>,
  /** #9512: 404 só prova deleção se a conta ATUAL é a dona do lote (ver `verifyLotAccount`). Ausente = 404 nunca cancela. */
  getAccountId?: () => Promise<string>,
): Promise<"deleted" | "already_gone"> {
  const id = lot.broadcast_id as number;
  // Review PR #9478: lote já enviado nunca volta ao plano (e-mail em dobro).
  if (lot.status === "completed") {
    throw new Error(`[onboarding-kit-transport] lote ${lot.lot_id} já está completed (enviado) — nada a cancelar.`);
  }
  let outcome: "deleted" | "already_gone" = "deleted";
  try {
    await deleteFn(id);
  } catch (e) {
    if (!isKitNotFoundError(e)) throw e;
    // #9512: com a key de OUTRA conta todo DELETE dá 404 — cancelar devolveria
    // as entradas ao plano enquanto o broadcast real segue agendado (e-mail em dobro).
    const accountError = await verifyLotAccount(lot, getAccountId);
    if (accountError != null) {
      throw new Error(`--cancel-lot: DELETE do broadcast ${id} deu 404, mas não há prova de que a conta Kit atual é a dona do lote (${accountError}) — lote NÃO cancelado`);
    }
    outcome = "already_gone";
  }
  lot.status = "cancelled";
  lot.send_at = null;
  delete lot.schedule_failed;
  lot.last_error = outcome === "already_gone" ? `--cancel-lot: broadcast ${id} já não existia no Kit (404) — lote cancelado` : null;
  return outcome;
}

/** Contadores de uma rodada `--send` (tudo de `KitSendRunRecord` menos o carimbo). */
type SendRunCounters = Omit<KitSendRunRecord, "at" | "aborted" | "error">;

/** Carimba a rodada (`stampKitSendRun`) sem nunca lançar — falha de
 *  registro vira stderr + exit != 0. Devolve o registro montado. */
function recordKitSendRunSafely(storePath: string, run: Omit<KitSendRunRecord, "at">): KitSendRunRecord {
  const record: KitSendRunRecord = { at: new Date().toISOString(), ...run };
  try {
    stampKitSendRun(storePath, record);
  } catch (e) {
    process.stderr.write(`[onboarding-kit-transport] falha ao registrar last_send_run: ${(e as Error).message}\n`);
    process.exitCode = 1;
  }
  return record;
}

/** Alerta imediato de broadcast que PODE ESTAR AGENDADO sem audiência
 *  confirmada e não pôde ser apagado (#7922, re-review do fleet review da PR
 *  #10607). Em produção: `notifyEditor` severidade `"urgente"` (issue + e-mail). */
export type OrphanBroadcastAlert = (info: { lot_id: string; broadcast_id: number; reason: string }) => Promise<void>;

/** Estado de segurança de UM lote enquanto é agendado — decide o que a
 *  limpeza pode afirmar sobre o broadcast quando algo falha. */
interface LotScheduleSafety {
  /** Releitura PRÉ-PATCH confirmou o filtro só com a tag do lote. */
  audienceVerified: boolean;
  /** O PATCH de agendamento foi tentado (pode ter sido aplicado mesmo se lançou). */
  patchAttempted: boolean;
  /** A releitura pós-PATCH funcionou, confirmou o filtro e viu `draft`. */
  knownDraft: boolean;
}

function newLotScheduleSafety(): LotScheduleSafety {
  return { audienceVerified: false, patchAttempted: false, knownDraft: false };
}

/**
 * Relê o RASCUNHO (filtro só com a tag do lote), agenda por PATCH (filtro +
 * `send_at`, #8208) e relê de novo exigindo filtro verificado e `scheduled`
 * com `send_at` ecoado (ou `sending`/`completed`, que já saiu). Lança se não
 * confirmar; `st` registra o que se sabe pro `cleanupUnconfirmedLot`. Muta `lot`.
 */
async function verifyDraftAndSchedule(
  deps: PilotKitDeps,
  lot: KitBroadcastLot,
  tagId: number,
  sendAtFn: () => string,
  st: LotScheduleSafety,
): Promise<void> {
  const broadcastId = lot.broadcast_id as number;
  const { verification: pre } = await rereadPilotFilter(deps, broadcastId, tagId);
  if (pre.status !== "verified") {
    throw new Error(`[onboarding-kit-transport] audiência do broadcast ${broadcastId} NÃO confirmada antes de agendar (${pre.status}): ${"reason" in pre ? pre.reason : ""}`);
  }
  st.audienceVerified = true;

  // PATCH que lança pode ter sido aplicado: a releitura decide, nunca o retorno.
  const sendAt = sendAtFn();
  let patchError: string | null = null;
  st.patchAttempted = true;
  try {
    await deps.updateBroadcast(broadcastId, { send_at: sendAt, subscriber_filter: buildOnboardingLotFilter(tagId) });
  } catch (e) {
    patchError = redactEmails((e as Error).message);
  }
  const { verification: post, reread } = await rereadPilotFilter(deps, broadcastId, tagId);
  if (post.status !== "verified") {
    st.audienceVerified = false;
    throw new Error(`[onboarding-kit-transport] audiência do broadcast ${broadcastId} NÃO confirmada depois do PATCH (${post.status}): ${"reason" in post ? post.reason : ""}`);
  }
  const status = reread?.status ?? null;
  const echoed = reread?.send_at ?? null;
  if (status === "sending" || status === "completed") {
    lot.status = "completed";
    lot.send_at = echoed ?? sendAt;
  } else if (status === "scheduled" && echoed != null && !Number.isNaN(Date.parse(echoed))) {
    lot.status = "scheduled";
    lot.send_at = echoed;
  } else {
    if (status === "draft") st.knownDraft = true;
    throw new Error(
      `[onboarding-kit-transport] broadcast ${broadcastId} sem agendamento na releitura (status "${status ?? "?"}", send_at ${JSON.stringify(echoed)})` +
        (patchError ? `; o PATCH lançou: ${patchError}` : "") +
        " — e-mail não sai sozinho",
    );
  }
  lot.last_error = null;
  delete lot.schedule_failed;
}

/**
 * Limpa um lote cujo agendamento NÃO foi confirmado e RELANÇA (exceto DELETE
 * 422 "already sent" com audiência confirmada, que é entrega: devolve sem
 * lançar). Broadcast apagado → `cancelled`; DELETE falho → `schedule_failed`.
 * Se o PATCH chegou a ser tentado e não há prova de que o broadcast seguiu
 * rascunho, ele PODE ESTAR AGENDADO com audiência não confirmada: tenta
 * desagendar (PATCH `send_at: null` + filtro) e apagar de novo; falhando
 * tudo, a mensagem manda apagar no painel do Kit AGORA e o `alert` dispara.
 */
async function cleanupUnconfirmedLot(
  deps: PilotKitDeps,
  lot: KitBroadcastLot,
  msg: string,
  st: LotScheduleSafety,
  alert?: OrphanBroadcastAlert,
): Promise<void> {
  lot.last_error = msg;
  if (lot.broadcast_id == null || lot.status !== "created") throw new Error(msg);
  const id = lot.broadcast_id;
  const tryDelete = async (): Promise<"deleted" | "gone" | "sent" | { error: string }> => {
    try {
      await deps.deleteBroadcast(id);
      return "deleted";
    } catch (de) {
      if (isKitNotFoundError(de)) return "gone";
      if (isKitAlreadySentError(de)) return "sent";
      return { error: redactEmails((de as Error).message) };
    }
  };
  let del = await tryDelete();
  let unscheduled = false;
  const maybeScheduled = st.patchAttempted && !st.knownDraft;
  if (typeof del === "object" && maybeScheduled && lot.tag_id != null) {
    try {
      await deps.updateBroadcast(id, { send_at: null, subscriber_filter: buildOnboardingLotFilter(lot.tag_id) });
      unscheduled = true;
    } catch {
      // segue pro alerta abaixo
    }
    if (unscheduled) del = await tryDelete();
  }
  if (del === "deleted" || del === "gone") {
    lot.status = "cancelled";
    lot.send_at = null;
    lot.last_error = `${msg}; broadcast ${id} ${del === "gone" ? "já não existia (DELETE 404)" : "apagado"}, lote cancelado (entradas voltam ao plano)`;
    throw new Error(lot.last_error);
  }
  if (del === "sent") {
    // O Kit diz que já saiu: nunca devolver as entradas ao plano (seria o
    // e-mail em dobro). Com a audiência confirmada antes do PATCH, é entrega.
    lot.status = "completed";
    delete lot.schedule_failed;
    lot.last_error = `${msg}; DELETE recusado com 422 "already been sent" — broadcast JÁ ENVIADO, lote marcado completed`;
    if (st.audienceVerified) return;
    throw new Error(lot.last_error);
  }
  lot.schedule_failed = true;
  if (maybeScheduled && !unscheduled) {
    lot.last_error =
      `[onboarding-kit-transport] ${msg} E o broadcast ${id} NÃO pôde ser apagado nem desagendado (${del.error}) — ` +
      `ele PODE ESTAR AGENDADO com audiência não confirmada. APAGUE NO PAINEL DO KIT AGORA, antes que saia.`;
    try {
      await alert?.({ lot_id: lot.lot_id, broadcast_id: id, reason: lot.last_error });
    } catch (ae) {
      process.stderr.write(`[onboarding-kit-transport] alerta do broadcast ${id} falhou: ${redactEmails((ae as Error).message)}\n`);
    }
    process.stderr.write(`${lot.last_error}\n`);
  } else {
    lot.last_error = `${msg}; DELETE falhou (${del.error}) — rascunho do broadcast ${id} ficou no Kit${unscheduled ? " (desagendado)" : ""}, lote marcado schedule_failed`;
  }
  throw new Error(lot.last_error);
}

/**
 * #7922 (fleet review da PR #10607, P1): cria e agenda UM lote de PRODUÇÃO
 * pela mesma sequência segura do piloto — `subscriber_filter` não resolvido
 * no Kit é a BASE INTEIRA (#6126) e 2xx não prova nada (#6582):
 *   1. tag do lote (achada por nome ou criada) + tagueia os destinatários;
 *   2. confere que a tag resolve pro id do lote e tem EXATAMENTE os
 *      destinatários (`assertPilotTagAudience`, retry de propagação);
 *   3. cria o broadcast como RASCUNHO;
 *   4-5. `verifyDraftAndSchedule`: relê o filtro, agenda por PATCH e relê.
 * Qualquer passo que não confirma LANÇA, depois de `cleanupUnconfirmedLot`
 * (apaga; desagenda se preciso; alerta se não conseguir). O caller conta a
 * falha (`lots_failed`) e persiste o lote. Vale pros 3 kinds. Muta `lot`.
 */
export async function runProductionKitLot(
  deps: PilotKitDeps,
  lot: KitBroadcastLot,
  opts: {
    kitIdBySubscription: Record<string, number | null | undefined>;
    subject: string;
    content: string;
    previewText?: string;
    sendAtFn: () => string;
    tagCheckAttempts?: number;
    tagCheckDelayMs?: number;
    tagRetryDelayMs?: number;
    beforeCreate?: () => Promise<void>;
    /** #16159: chamado assim que `createBroadcast` devolve o id (lote em
     *  memória já `created` com `broadcast_id`), ANTES de conferir e agendar.
     *  É onde o caller grava o lote: sem isso o id só chega ao store depois
     *  desta função, e uma falha de gravação (ou a morte do processo) nessa
     *  janela faz a rodada seguinte recriar o lote — boas-vindas em dobro.
     *  Se lançar, cai no mesmo `catch` da falha de agendamento: o rascunho é
     *  apagado (`cleanupUnconfirmedLot`) em vez de ficar sem registro. */
    afterCreate?: (lot: KitBroadcastLot) => void | Promise<void>;
    alert?: OrphanBroadcastAlert;
    /** #16499: registro de exclusão (LGPD); ausente ⇒ o de `data/lgpd/`. */
    forgetGuard?: () => ForgetGuard;
  },
): Promise<void> {
  // #16499: antes da tag e do `try`, para não tocar em nada no Kit.
  assertNoneForgotten(lot.recipient_emails, `[onboarding-kit-transport] lote ${lot.lot_id}`, opts.forgetGuard);
  const st = newLotScheduleSafety();
  try {
    if (lot.tag_id == null) {
      lot.tag_id = (await deps.findTagIdByName(lot.tag_name)) ?? (await deps.createTag(lot.tag_name)).id;
    }
    const tagId = lot.tag_id;
    const missing = lot.recipient_subscription_ids.filter((id) => opts.kitIdBySubscription[id] == null);
    if (missing.length > 0) {
      throw new Error(`[onboarding-kit-transport] ${missing.length} destinatário(s) do lote ${lot.lot_id} sem kit_subscriber_id — abortando antes de criar o broadcast.`);
    }
    for (const id of lot.recipient_subscription_ids) {
      // #13801: 429 do Kit no meio da marcação não derruba o lote — backoff e
      // nova tentativa (tagSubscriber é idempotente); esgotado, o lote segue
      // `pending` e a próxima rodada o retoma.
      for (let attempt = 0; ; attempt++) {
        try {
          await deps.tagSubscriber(tagId, opts.kitIdBySubscription[id] as number);
          break;
        } catch (err) {
          if (attempt >= 3 || !/\b429\b/.test((err as Error).message)) throw err;
          await new Promise((r) => setTimeout(r, (opts.tagRetryDelayMs ?? 5_000) * 2 ** attempt));
        }
      }
    }
    await assertPilotTagAudience(deps, lot, lot.recipient_emails, opts.tagCheckAttempts, opts.tagCheckDelayMs);

    await opts.beforeCreate?.();
    const created = await deps.createBroadcast(
      buildOnboardingBroadcastInput({ kind: lot.kind, subject: opts.subject, content: opts.content, previewText: opts.previewText, tagId, sendAt: null }),
    );
    lot.broadcast_id = created.id;
    lot.status = "created";
    lot.send_at = null;
    await opts.afterCreate?.(lot);
    await verifyDraftAndSchedule(deps, lot, tagId, opts.sendAtFn, st);
  } catch (e) {
    const msg = redactEmails((e as Error).message);
    // #11340: tag ainda atrasada depois de todas as releituras, sem broadcast
    // criado — nada a limpar; preserva a classe pro caller não derrubar a unit.
    if (e instanceof PilotTagAudienceRetryableError && lot.broadcast_id == null) {
      lot.last_error = msg;
      throw new PilotTagAudienceRetryableError(msg);
    }
    await cleanupUnconfirmedLot(deps, lot, msg, st, opts.alert);
  }
}

/** #16113: retentativa do lote barrado pelo guard de audiência (tag ainda
 *  vazia). Os 3 kinds são processados primeiro; só depois os barrados são
 *  refeitos, juntos, a cada `TAG_RETRY_INTERVAL_MS`, até `TAG_RETRY_ROUNDS`
 *  rodadas ou até o orçamento total da rodada (`TAG_RETRY_BUDGET_MS`, 45 min desde o início
 *  da rodada, releituras incluídas) — a task roda às 09:05 e o alarme de continuidade às 09:58 BRT.
 *  Cada passo grava `last_attempt_at` nos lotes ainda abertos; o intervalo
 *  entre duas gravações (espera de 4 min ou uma tentativa de até 5 min) cabe
 *  na janela de stale (`LOT_STALE_AFTER_MS`, 15 min). */
export const TAG_RETRY_ROUNDS = 3;
export const TAG_RETRY_INTERVAL_MS = 4 * 60_000;
export const TAG_RETRY_BUDGET_MS = 45 * 60_000;
/** Pior caso de uma tentativa: 8 releituras x 30 s do guard + marcação (folga). */
export const TAG_ATTEMPT_WORST_MS = 5 * 60_000;

export interface TagRetryItem {
  lot: KitBroadcastLot;
  /** Refaz a sequência do lote (idempotente: tag e `tagSubscriber`). */
  run: () => Promise<void>;
}

export interface TagRetryOutcome {
  succeeded: TagRetryItem[];
  /** Esgotou rodadas/orçamento com a tag ainda atrasada. */
  exhausted: Array<{ item: TagRetryItem; error: Error }>;
  /** Falhou por outro motivo (não retentável). */
  failed: Array<{ item: TagRetryItem; error: Error }>;
  /** #16154: lotes de `succeeded` cujo `onSuccess` lançou — o broadcast existe
   *  no Kit mas o store NÃO o tem. O caller precisa regravá-los e alarmar. */
  unpersisted: Array<{ item: TagRetryItem; error: Error }>;
  /** #16154: o `stamp`/`onSuccess`/`sleep` lançou e a fila PAROU (não criamos
   *  mais broadcasts sem conseguir gravar). Os lotes ainda abertos vão para
   *  `exhausted`, sem nova tentativa nesta rodada. */
  aborted?: Error;
}

/**
 * #16113: refaz, depois dos 3 kinds, os lotes barrados pela tag atrasada.
 * `stamp` grava `last_attempt_at` (sob lock) — chamado em todos os lotes ainda
 * abertos antes e depois de cada espera e de cada tentativa.
 */
export async function drainTagRetryQueue(
  queue: TagRetryItem[],
  deps: {
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    stamp: (lot: KitBroadcastLot) => void;
    /** #16154: chamado assim que o `run()` de um lote resolve com sucesso,
     *  ANTES de qualquer espera ou `stamp` de outro lote — o broadcast já está
     *  agendado no Kit e o sucesso precisa chegar ao store já. Se lançar, a
     *  fila para (ver `TagRetryOutcome.aborted`/`unpersisted`). */
    onSuccess?: (item: TagRetryItem) => void;
    /** #16159: chamado assim que o `run()` de um lote falha de forma NÃO
     *  retentável, ANTES de qualquer espera ou `stamp` seguinte. O lote pode
     *  ter broadcast vivo no Kit (`schedule_failed` "PODE ESTAR AGENDADO", DELETE
     *  422 "already sent"): o status final precisa chegar ao store já, não ao
     *  fim da fila. Não deve lançar (o caller usa `persistLotTracked`); se lançar
     *  a fila para como no `onSuccess`. */
    onFailure?: (item: TagRetryItem, error: Error) => void;
    budgetEndMs: number;
    rounds?: number;
    intervalMs?: number;
    attemptWorstMs?: number;
  },
): Promise<TagRetryOutcome> {
  const rounds = deps.rounds ?? TAG_RETRY_ROUNDS;
  const intervalMs = deps.intervalMs ?? TAG_RETRY_INTERVAL_MS;
  const worst = deps.attemptWorstMs ?? TAG_ATTEMPT_WORST_MS;
  const out: TagRetryOutcome = { succeeded: [], exhausted: [], failed: [], unpersisted: [] };
  let open = [...queue];
  const stampAll = () => open.forEach((i) => deps.stamp(i.lot));
  const lastErr = new Map<TagRetryItem, Error>();
  try {
    for (let round = 1; round <= rounds && open.length > 0; round++) {
      // Cabe a espera + UMA tentativa no pior caso antes do fim do orçamento?
      if (deps.now() + intervalMs + worst > deps.budgetEndMs) break;
      stampAll();
      await deps.sleep(intervalMs);
      stampAll();
      for (const item of [...open]) {
        // A tentativa deste lote ainda cabe? Senão ele fica para `exhausted`
        // (a fila põe email1 primeiro, o que mais importa).
        if (deps.now() + worst > deps.budgetEndMs) break;
        let ok = false;
        try {
          await item.run();
          ok = true;
        } catch (e) {
          if (isRetryableLotFailure(e)) {
            lastErr.set(item, e as Error);
          } else {
            open = open.filter((i) => i !== item);
            out.failed.push({ item, error: e as Error });
            deps.onFailure?.(item, e as Error);
          }
        }
        if (ok) {
          // #16154: o sucesso entra no outcome ANTES de gravar, então uma
          // exceção do `onSuccess` nunca o esconde do caller.
          open = open.filter((i) => i !== item);
          out.succeeded.push(item);
          try {
            deps.onSuccess?.(item);
          } catch (e) {
            out.unpersisted.push({ item, error: e as Error });
            throw e;
          }
        }
        stampAll();
      }
    }
  } catch (e) {
    // #16154: falha de gravação (lock, store corrompido) ou da espera: parar é
    // melhor que seguir criando broadcasts que o store não consegue registrar.
    // O que já foi gravado fica como está; o resto sai como `exhausted`.
    out.aborted = e as Error;
  }
  for (const item of open) out.exhausted.push({ item, error: lastErr.get(item) ?? new PilotTagAudienceRetryableError("retentativa não executada (orçamento da rodada)") });
  return out;
}

/** #16113: fingerprint do alarme por conjunto de lotes (nunca por contagem). */
export function tagRetryExhaustedFingerprint(lotIds: string[]): string {
  return `onboarding-kit-tag-retry-exhausted-${[...lotIds].sort().join("+")}`;
}

/** #11340: a falha do lote foi só a tag ainda atrasada (nenhum broadcast
 *  criado, lote segue `pending`)? Conta em `lots_failed_retryable`. */
export function isRetryableLotFailure(e: unknown): boolean {
  return e instanceof PilotTagAudienceRetryableError;
}

/**
 * `--approve-email3-lot` em produção (#7922, re-review da PR #10607): agenda
 * à mão um lote de e-mail 3 que ficou RASCUNHO, pela mesma confirmação do
 * `runProductionKitLot` — confere a tag (exatamente os destinatários),
 * relê o filtro do rascunho, agenda por PATCH (filtro + `send_at`) e relê
 * exigindo `scheduled` com `send_at` ecoado e filtro verificado; senão,
 * apaga (`cleanupUnconfirmedLot`). Lança em qualquer falha. Muta `lot`.
 */
export async function approveProductionEmail3Lot(
  deps: PilotKitDeps,
  lot: OnboardingKitLot,
  opts: { sendAt: string; tagCheckAttempts?: number; tagCheckDelayMs?: number; alert?: OrphanBroadcastAlert; forgetGuard?: () => ForgetGuard },
): Promise<void> {
  if (lot.kind !== "email3") throw new Error(`[onboarding-kit-transport] lote "${lot.lot_id}" é kind="${lot.kind}", não "email3".`);
  if (lot.broadcast_id == null) throw new Error(`[onboarding-kit-transport] lote "${lot.lot_id}" sem broadcast — nada a agendar.`);
  if (lot.tag_id == null) throw new Error(`[onboarding-kit-transport] lote "${lot.lot_id}" sem tag_id — recusando agendar sem poder conferir/reenviar o filtro.`);
  if (lot.status !== "created") throw new Error(`[onboarding-kit-transport] lote "${lot.lot_id}" está "${lot.status}" — só um rascunho ("created") pode ser aprovado.`);
  if (Number.isNaN(Date.parse(opts.sendAt))) throw new Error(`[onboarding-kit-transport] --send-at "${opts.sendAt}" não é um ISO válido.`);
  // #16499
  assertNoneForgotten(
    lot.recipient_emails,
    `[onboarding-kit-transport] lote ${lot.lot_id}`,
    opts.forgetGuard,
    `O próximo --send apaga este rascunho e replaneja sem a pessoa (quem ainda estiver na janela); para cancelar já: --cancel-lot ${lot.lot_id}`,
  );
  const st = newLotScheduleSafety();
  try {
    await assertPilotTagAudience(deps, lot, lot.recipient_emails, opts.tagCheckAttempts, opts.tagCheckDelayMs);
    await verifyDraftAndSchedule(deps, lot, lot.tag_id, () => opts.sendAt, st);
  } catch (e) {
    await cleanupUnconfirmedLot(deps, lot, redactEmails((e as Error).message), st, opts.alert);
  }
}

/** Alerta de produção: `notifyEditor` "urgente" (issue + e-mail na criação).
 *  Exportado pro executor das sequências de apoio/formulário (#10604/#10605). */
export function productionOrphanAlert(notify: typeof notifyEditor = notifyEditor): OrphanBroadcastAlert {
  return async ({ lot_id, broadcast_id, reason }) => {
    await notify({
      check: "onboarding-kit-transport-orphan-broadcast",
      fingerprint: `onboarding-kit-orphan-broadcast-${broadcast_id}`,
      severity: "urgente",
      priority: "P1",
      subject: `[diar.ia.br] URGENTE: broadcast Kit ${broadcast_id} do onboarding pode estar agendado sem audiência confirmada`,
      body:
        `Lote ${lot_id} (#7922). ${reason}\n\n` +
        `Apague o broadcast ${broadcast_id} no painel do Kit (Broadcasts) agora. Depois, rode ` +
        `\`npx tsx scripts/onboarding-kit-transport-run.ts --reconcile\` para o lote refletir o estado real.`,
    }, { cwd: ROOT });
  };
}

export interface NormalPlanCtx {
  args: CliArgs;
  onboardingCfg: ReturnType<typeof loadOnboardingConfig>;
  store: OnboardingStore;
  kitCfg: KitConfig;
  kitTransportEnabled: boolean;
  storePath: string;
  /** #10616: espaçamento/cooldown do refresh — injetável só pra teste. */
  refreshOpts?: RefreshKitCandidatesOpts;
  /** #16167: dependências externas do plano, injetáveis só pra teste (o default
   *  é o transporte real: Kit, alerta ao editor, snippets em disco). */
  deps?: Partial<NormalPlanDeps>;
}

/** #16167: tudo que `runNormalPlan` toca fora do store, pra o teste percorrer a
 *  ordem real da produção (guard, releitura, reconciliação, plano, lotes) sem
 *  rede. O default de cada campo é exatamente o que a produção chamava antes. */
export interface NormalPlanDeps {
  /** #16499: registro de exclusão (LGPD); ausente ⇒ o de `data/lgpd/`. */
  forgetGuard?: () => ForgetGuard;
  getBroadcast: ReconcileOpenLotsDeps["getBroadcast"];
  deleteBroadcast: (id: number) => Promise<void>;
  getAccountId: () => Promise<string>;
  fetchSubscription: (e: OnboardingEntry, diag?: Parameters<typeof fetchSubscriptionByIdKit>[3]) => ReturnType<typeof fetchSubscriptionByIdKit>;
  kit: PilotKitDeps;
  notify: typeof notifyEditor;
  /** Persistência do lote no caminho de criação (default `persistLotUpdate`). */
  persistLot?: (storePath: string, lot: KitBroadcastLot) => unknown;
}

function realNormalPlanDeps(kitCfg: KitConfig): NormalPlanDeps {
  return {
    getBroadcast: (id) => getBroadcast(id, kitCfg),
    deleteBroadcast: (id) => deleteBroadcast(id, kitCfg),
    getAccountId: memoizedKitAccountId(kitCfg),
    fetchSubscription: (e, diag) => fetchSubscriptionByIdKit(kitCfg, e.kit_subscriber_id != null ? String(e.kit_subscriber_id) : e.subscription_id, e.email, diag),
    kit: buildPilotKitDeps(kitCfg),
    notify: notifyEditor,
  };
}

/** Store com `kit_transport` garantido (o narrowing não sobrevive a `let`). */
export type StoreWithKitLots = OnboardingStore & { kit_transport: NonNullable<OnboardingStore["kit_transport"]> };

/**
 * #16167: relê o store DEPOIS de `guardPendingBroadcasts`. O guard devolve o
 * lote do registro de último recurso só ao DISCO (`persistLotUpdate`, que
 * também marca `email{1,2}_sent_at` nas entradas); a cópia que `main()` leu
 * antes continua com o lote `pending` sem `broadcast_id` e as entradas sem o
 * envio — e dela saíam `reconcileOpenLots`, o plano e o `claimLot` do dia
 * seguinte, que não achava o lote do dia anterior e criava outro: boas-vindas
 * em dobro. Ilegível LANÇA (a rodada aborta, nunca segue sobre um store vazio).
 */
export function rereadStoreAfterGuard(storePath: string): StoreWithKitLots {
  const { store, corrupted } = readStore(storePath);
  if (corrupted) {
    throw new Error(
      `[onboarding-kit-transport] store em "${storePath}" está CORROMPIDO (JSON ilegível) na releitura depois do registro de broadcasts pendentes (#16167) — ` +
        `abortando antes de reconciliar ou planejar sobre uma cópia velha. Repare/restaure o store antes de rodar de novo.`,
    );
  }
  store.kit_transport ??= { lots: {} };
  return store as StoreWithKitLots;
}

/**
 * Plano normal (não-piloto): candidatos devidos → lotes por kind. Atualiza
 * `counters` À MEDIDA que a rodada avança (o caller registra os parciais se
 * algo lançar no meio). Devolve o resumo impresso.
 */
export async function runNormalPlan(ctx: NormalPlanCtx, counters: SendRunCounters): Promise<Record<string, unknown>> {
  const { args, onboardingCfg, kitCfg, storePath } = ctx;
  const deps: NormalPlanDeps = { ...realNormalPlanDeps(kitCfg), ...ctx.deps };
  // `store` é `let` de propósito (#16167): depois do guard ele é RELIDO e a cópia
  // que veio do caller nunca mais é usada nem regravada.
  ctx.store.kit_transport ??= { lots: {} };
  let store = ctx.store as StoreWithKitLots;
  const email2Days = onboardingCfg.email2_days ?? 3;
  const email3Days = onboardingCfg.email3_days ?? 10;
  const graceDays = onboardingCfg.email3_grace_days ?? 10;
  const nowSec = Math.floor(Date.now() / 1000);
  const runStartMs = Date.now(); // #16113: início do orçamento de retentativas
  // #9487: id da conta Kit desta rodada — gravado em cada lote criado e
  // comparado com o gravado quando uma releitura dá 404.
  const getAccountId = deps.getAccountId;

  // #16159: broadcast criado numa rodada cujo store não o gravou fica no
  // registro de último recurso. Consultado ANTES de reler e planejar: com
  // `--send` tenta devolver o lote ao store (a releitura logo abaixo decide o
  // destino dele); o que não se resolve barra o kind (recriar = e-mail em
  // dobro). Registro ilegível lança: a rodada aborta (visível), nunca segue
  // como "sem pendência".
  const pendingGuard = guardPendingBroadcasts(storePath, { restore: args.send });
  if (pendingGuard.unresolved.length > 0 && args.send) {
    const ids = pendingGuard.unresolved.map((u) => u.lot_id).sort();
    process.stderr.write(
      `[onboarding-kit-transport] ALERTA (#16159): ${ids.length} broadcast(s) criado(s) no Kit sem registro no store; kinds barrados: ${[...pendingGuard.blockedKinds].join(", ")}. ` +
        `Motivos: ${pendingGuard.unresolved.map((u) => `${u.lot_id}: ${u.reason}`).join(" | ")}\n`,
    );
    try {
      await deps.notify({
        check: "onboarding-kit-pending-broadcast",
        fingerprint: `onboarding-kit-pending-broadcast-${ids.join("+")}`,
        severity: "urgente",
        priority: "P1",
        subject: `[diar.ia.br] Onboarding Kit: ${ids.length} broadcast(s) no Kit sem registro no store`,
        body:
          `O store não aceitou a gravação de broadcast(s) já criado(s) no Kit e o registro de último recurso (${pendingBroadcastSidecarPath(storePath)}) não pôde ser devolvido ao store (#16159). ` +
          `O kind fica barrado: criar outro lote duplicaria o e-mail. Grave o lote no store à mão (ou apague o registro depois de conferir o broadcast no painel do Kit):\n\n` +
          pendingGuard.unresolved.map((u) => `- ${u.lot_id} (broadcast ${u.broadcast_id}): ${u.reason}`).join("\n"),
      }, { cwd: ROOT });
    } catch (e) {
      process.stderr.write(`[onboarding-kit-transport] alarme de broadcast pendente falhou: ${redactEmails((e as Error).message)}\n`);
    }
  }
  // #16167: o guard acima pode ter devolvido lotes ao DISCO; relê antes de qualquer
  // decisão (reconciliação, plano, `store.kit_transport.lots` em memória).
  store = rereadStoreAfterGuard(storePath);
  const ledger = newProductionLotLedger();

  // #9367 item 1: reler os lotes abertos ANTES de planejar — um lote
  // `unverified` de uma rodada anterior (releitura de confirmação falhou)
  // prendia as entradas em silêncio até alguém rodar `--reconcile`, que nada
  // agenda em produção. No `--send` a releitura pode limpar (apagar broadcast
  // não agendado) e persiste; no dry-run é só leitura, em memória.
  const preSend = await reconcileOpenLots(
    { storePath, store, persist: args.send },
    {
      getBroadcast: deps.getBroadcast,
      ...(args.send ? { deleteBroadcast: deps.deleteBroadcast, getAccountId } : {}),
    },
  );
  counters.lots_unverified += preSend.stillUnverified;
  counters.lots_orphan_draft = (counters.lots_orphan_draft ?? 0) + preSend.orphanDrafts;

  // #7922 (fleet review da PR #10607, P2): só refresca entrada cujo próximo
  // passo é DESTE executor — as escadas da Brevo já são refrescadas pela
  // rodada Brevo, e repetir ~800 consultas aqui gerava 429 nos dois lados.
  // #10677: `refreshOwnerFor` é a mesma regra usada pelo lado Brevo.
  const kitOwns = (e: OnboardingEntry) => refreshOwnerFor(e, ctx.kitTransportEnabled) === "kit";
  const candidates = selectCandidatesNeedingRefresh(Object.values(store.entries), nowSec, email2Days, email3Days).filter(kitOwns);
  const statsById: Record<string, { total_unique_opened?: number | null; total_clicked?: number | null } | null> = {};
  // #8136 fleet review (silent-failure-hunter, alta/P1): antes, um lookup
  // falho deixava `e.status_detectado` intocado — como esse campo é o
  // ESTADO PERSISTIDO no store (populado na última vez que o refresh deu
  // certo, tipicamente "active"), `kit_state: e.status_detectado ?? null`
  // (abaixo) nunca virava `null` num refresh falho, e a exclusão
  // `status_nao_confirmado` de `selectEligibleKitRecipients` nunca disparava
  // — exatamente o oposto do requisito da issue ("Falha de consulta não
  // autoriza envio", já testado no módulo puro, nunca exercitado aqui).
  // Fix: rastrear falha de refresh NESTA rodada separado do campo
  // persistido — nunca mutar `status_detectado` numa falha (preserva o
  // último estado bom conhecido pro store), mas forçar `kit_state: null`
  // só na hora de montar `rawCandidates` (abaixo) pra quem falhou agora.
  counters.refresh_candidates = candidates.length;
  // #10616: retry NA RODADA (1ª passada espaçada + passada extra após
  // cooldown só sobre erro de consulta) antes de contar `refresh_failed` —
  // um 429 transitório que passa no retry não marca a rodada como falha.
  // #7922: só erro de TRANSPORTE (rede/auth/429/5xx) conta no alarme —
  // "assinante não existe mais no Kit" é crônico por pessoa, não apagão.
  const refreshed = await refreshKitCandidates(
    candidates,
    (e, diag) => deps.fetchSubscription(e, diag),
    ctx.refreshOpts,
  );
  const refreshFailedThisRun = refreshed.failed;
  counters.refresh_failed += refreshed.transportFailed;
  if (args.send) persistKitRefreshes(storePath, refreshed.fresh);
  for (const e of candidates) {
    const fresh = refreshed.fresh.get(e.subscription_id);
    if (fresh) {
      e.status_detectado = fresh.status ?? e.status_detectado;
      statsById[e.subscription_id] = fresh.stats ?? null;
      if (typeof fresh.resolvedKitId === "number") e.kit_subscriber_id = fresh.resolvedKitId;
    } else {
      process.stderr.write(`[onboarding-kit-transport] refresh falhou pra ${e.subscription_id} — status NÃO CONFIRMADO nesta rodada, excluído da seleção (fail-safe)\n`);
    }
  }

  const snippetsDirAbs = resolve(ROOT, args.snippetsDir ?? onboardingCfg.snippets_dir ?? "data/snippets");
  const email3Before = new Map(Object.values(store.entries).map((e) => [e.subscription_id, e.email3_state]));
  // #8966: espelho do guard aplicado do lado Brevo (`onboarding-welcome-run.ts`)
  // — sem isto, uma entrada cujo e-mail 1 já saiu pela Brevo seria planejada
  // pelos DOIS executores no mesmo e-mail 2. Ver docstring de
  // `filterKitPlanForBrevoInFlight` (onboarding-state.ts).
  const plan = filterKitPlanForBrevoInFlight(
    buildRunPlan({
      entries: Object.values(store.entries),
      statsById,
      nowSec,
      email2Days,
      email3Days,
      email3GraceDays: graceDays,
      snippets: {
        1: loadSnippet(snippetsDirAbs, 1),
        2: loadSnippet(snippetsDirAbs, 2),
        3: loadSnippet(snippetsDirAbs, 3),
      },
      // #7922: só o dono decide (e grava) o e-mail 3 da entrada.
      ownsEmail3: (e) => ownerTransportFor(e, "email3", ctx.kitTransportEnabled) === "kit",
      // #10620: stats não LIDOS por erro de consulta nunca viram `skipped_sem_dados`.
      statsUnavailable: (e) => refreshed.statsUnavailable.has(e.subscription_id),
    }),
    ctx.kitTransportEnabled,
    // #9014: defesa em profundidade — entrada já presente num lote Kit
    // confirmado de QUALQUER dia anterior nunca entra num lote novo.
    Object.values(store.kit_transport.lots),
  );

  // #7922: a decisão terminal do e-mail 3 (`skipped_no_open`/`skipped_sem_dados`)
  // das entradas do Kit é gravada AQUI — a rodada Brevo não as toca mais
  // (`ownsEmail3`). Sem isto a entrada ficaria `pending` e seria refrescada
  // e reavaliada todo dia.
  // #10610 item 4: inclui `skipped_backlog_descartado` (#10603) — antes ele
  // só mudava em memória e a entrada voltava `pending` (e ao refresh) toda rodada.
  const email3Decisions = Object.values(store.entries)
    .filter(
      (e) =>
        email3Before.get(e.subscription_id) === "pending" &&
        (e.email3_state === "skipped_no_open" || e.email3_state === "skipped_sem_dados" || e.email3_state === "skipped_backlog_descartado"),
    )
    .map((e) => ({ subscription_id: e.subscription_id, email3_state: e.email3_state, email3_decided_at: e.email3_decided_at }));
  if (args.send && email3Decisions.length > 0) persistKitEmail3Decisions(storePath, email3Decisions);

  const dateIso = unixSecondsToBrtDate(nowSec);
  const summary: Record<string, unknown> = { mode: args.send ? "SEND" : "dry-run", now: new Date(nowSec * 1000).toISOString(), lots: [] as unknown[] };
  if (preSend.results.length > 0) summary.reconciled_before_send = preSend.results;
  if (pendingGuard.restored.length > 0) summary.pending_broadcasts_restored = pendingGuard.restored;
  if (pendingGuard.unresolved.length > 0) summary.pending_broadcasts_unresolved = pendingGuard.unresolved.map((u) => ({ lot_id: u.lot_id, kind: u.kind, broadcast_id: u.broadcast_id, reason: u.reason }));
  // #7922 (gap #3, audit pós-merge da fatia 1/N): `plan.skips` (candidatos
  // barrados por elegibilidade/guard de conteúdo — snippet ausente/pendente,
  // idade mínima, sem abertura, etc.) nunca aparecia no output deste
  // executor, diferente do irmão `onboarding-welcome-run.ts`
  // (`summary.skips = plan.skips.map(...)`, adicionado depois do #7670: um
  // skip silencioso fez o e-mail 3 nunca disparar pra ninguém, por meses,
  // com o script saindo exit 0 o tempo todo). Mesma forma/convenção do
  // irmão — nunca inclui `entry` bruta (PII) no resumo impresso.
  summary.skips = plan.skips.map((s) => ({ etapa: s.etapa, motivo: s.motivo, detalhe: s.detalhe }));
  // #7922: ação devida a ESTE executor barrada por guard de conteúdo
  // (snippet ausente/pendente/inválido) é e-mail que não sai — conta como
  // falha da rodada (`isFailedKitSendRun`), senão "0 lotes, 0 falhas" = ok
  // indefinidamente.
  counters.content_skipped = countKitContentSkips(
    plan.skips,
    (entry, etapa) => ownerTransportFor(entry, etapa, ctx.kitTransportEnabled) === "kit",
  );

  // #16113: lotes que esgotaram as retentativas da rodada (tag ainda vazia).
  const retryQueue: Array<TagRetryItem & { kind: OnboardingKitLotKind }> = [];
  const retryBudgetEndMs = runStartMs + TAG_RETRY_BUDGET_MS;
  for (const kind of ["email1", "email2", "email3"] as OnboardingKitLotKind[]) {
    const actionsOfKind: RunAction[] =
      kind === "email3" ? plan.actions.filter((a) => a.kind === "email3_campaign") : plan.actions.filter((a) => a.kind === kind);
    if (actionsOfKind.length === 0) continue;

    const planned = kind === "email3" ? (actionsOfKind[0] as Extract<RunAction, { kind: "email3_campaign" }>).entries : actionsOfKind.map((a) => (a as Extract<RunAction, { kind: "email1" | "email2" }>).entry);
    // #16499: consultado antes de tag ou broadcast. Registro ilegível lança e a rodada para.
    const lgpd = splitForgotten(planned, (e) => e.email, deps.forgetGuard);
    const entries = lgpd.kept;
    if (lgpd.forgotten.length > 0) {
      process.stderr.write(`[onboarding-kit-transport] ${lgpd.forgotten.length} pulado(s) por LGPD no ${kind}\n`);
      summary[`${kind}_skipped_lgpd`] = lgpd.forgotten.length;
      if (kind === "email3") {
        // Mesmo desfecho terminal da rodada Brevo; e-mails 1 e 2 são pulados a cada rodada.
        const decidedAt = new Date(nowSec * 1000).toISOString();
        for (const e of lgpd.forgotten) {
          e.email3_state = "skipped_inactive";
          e.email3_decided_at = decidedAt;
        }
        if (args.send) {
          persistKitEmail3Decisions(
            storePath,
            lgpd.forgotten.map((e) => ({ subscription_id: e.subscription_id, email3_state: "skipped_inactive" as const, email3_decided_at: decidedAt })),
          );
        }
      }
    }

    const rawCandidates: OnboardingKitCandidate[] = entries.map((e) => ({
      subscription_id: e.subscription_id,
      email: e.email,
      // #10610 item 4: entrada nascida no Kit guarda o id em `subscription_id`
      // (sem `kit_subscriber_id`) — `kitIdForEntry` cobre os dois casos; só
      // `kit_subscriber_id` excluía toda entrada Kit como `sem_kit_subscriber_id`.
      kit_subscriber_id: kitIdForEntry(e),
      // #8136 fleet review, achado acima: refresh falho nesta rodada força
      // null (não-confirmado), mesmo que `status_detectado` persistido
      // ainda carregue um valor antigo "active" de uma checagem anterior.
      kit_state: refreshFailedThisRun.has(e.subscription_id) ? null : (e.status_detectado ?? null),
      seeded_by: e.seeded_by ?? null,
    }));
    const { eligible, excluded } = selectEligibleKitRecipients(rawCandidates);
    if (kind === "email3") {
      // #10610 item 4: excluída do lote de e-mail 3 com status Kit LIDO nesta
      // rodada e ≠ active (saiu, bounce, reclamação) ficava `pending` pra
      // sempre, refrescada todo dia, sem contar em lugar nenhum. Vira
      // `skipped_inactive` (terminal). Falha de consulta (`kit_state: null`)
      // NÃO — essa já conta em `refresh_failed` e retenta amanhã.
      const inactive = selectEmail3InactiveExclusions(excluded);
      const decidedAt = new Date(nowSec * 1000).toISOString();
      for (const x of inactive) {
        const entry = store.entries[x.subscription_id];
        if (entry?.email3_state === "pending") {
          entry.email3_state = "skipped_inactive";
          entry.email3_decided_at = decidedAt;
        }
      }
      if (inactive.length > 0) {
        summary.email3_skipped_inactive = inactive.length;
        if (args.send) {
          persistKitEmail3Decisions(
            storePath,
            inactive.map((x) => ({ subscription_id: x.subscription_id, email3_state: "skipped_inactive" as const, email3_decided_at: decidedAt })),
          );
        }
      }
    }
    if (eligible.length === 0) {
      // `excluded` fica como contagem (compat com o formato anterior do
      // resumo) — o MOTIVO de cada exclusão (ex: "falha de consulta" nunca
      // autoriza envio) vai em `excludedReasons`, nunca só implícito na
      // contagem. Achado do fleet review da PR #8967: sem este campo, o
      // teste de regressão de "falha de consulta" não tinha como verificar
      // a RAZÃO da exclusão neste ramo (só o `eligible.length === 0`),
      // deixando a asserção mais importante do teste sem nunca rodar.
      (summary.lots as unknown[]).push({
        kind,
        eligible: 0,
        excluded: excluded.length,
        excludedReasons: excluded.map((x) => ({ email: x.candidate.email, reason: x.reason })),
        note: "nenhum destinatário elegível — nada a fazer",
      });
      continue;
    }

    const lotPlan = planLot({ kind, dateIso, seq: 1, eligible });

    if (!args.send) {
      // #16167: o dry-run não restaura o registro; o preview mostra o kind barrado em vez de
      // "recreate_after_timeout" sobre um lote cujo broadcast já existe no Kit.
      if (pendingGuard.blockedKinds.has(kind)) {
        (summary.lots as unknown[]).push({
          kind,
          eligible: eligible.length,
          skipped: "pending-broadcasts — há broadcast deste kind criado no Kit sem registro no store; um --send tenta devolvê-lo ao store antes de planejar (#16159, #16167)",
        });
        continue;
      }
      // #7922 (gap #4): mesma fonte de verdade de `claimLot` — o lote MAIS
      // NOVO da chave, nunca fixo no slot seq=1 — senão o preview de
      // dry-run mentiria "reconciliation: recreate_after_timeout" pra
      // sempre depois da 1ª recriação, mesmo já existindo um lote seq=2+
      // com broadcast confirmado.
      const existingLot = findLatestLotForKindDate(store.kit_transport.lots, kind, dateIso);
      const decision = decideLotReconciliation(existingLot, Date.now());
      // Fleet review pré-merge: espelha o `effectivePlan` real de `claimLot`
      // (mesma correção do achado acima) — "reuse" mostra o lote reusado de
      // verdade; qualquer caso com `existingLot` (recreate OU create-após-
      // cancelamento) mostra a identidade NOVA que `rebuildLotPlanForRecreate`
      // de fato geraria; só "create" sem `existingLot` mostra `lotPlan.lot_id`
      // cru. Sem isso o preview de dry-run mentia o `lot_id` real em 2 dos 3
      // casos não-reuse.
      const previewLotId =
        decision.action === "reuse"
          ? decision.lot.lot_id
          : existingLot != null
            ? rebuildLotPlanForRecreate(lotPlan, store.kit_transport.lots).lot_id
            : lotPlan.lot_id;
      (summary.lots as unknown[]).push({
        kind,
        lot_id: previewLotId,
        eligible: eligible.length,
        excluded: excluded.map((x) => ({ email: x.candidate.email, reason: x.reason })),
        reconciliation: decision.action,
      });
      continue;
    }

    // #7922 (self-review): decidir "existe lote?" + persistir o `pending`
    // precisa ser UMA operação atômica entre PROCESSOS, não só entre
    // chamadas de função (issue: "exclusão mútua para impedir duplicação
    // entre rodadas") — `claimLot` faz isso sob lock de arquivo, relendo o
    // disco fresco em vez da cópia em memória capturada no início de
    // `main()`. Ver docstring de `claimLot`.
    // #16159: kind com broadcast criado e sem registro no store: nunca recriar.
    if (pendingGuard.blockedKinds.has(kind)) {
      counters.lots_failed++;
      (summary.lots as unknown[]).push({
        kind,
        failed: true,
        skipped: "pending-broadcasts — há broadcast deste kind criado no Kit sem registro no store; resolva o registro antes de recriar (#16159)",
      });
      continue;
    }
    const claim = claimLot(storePath, lotPlan);

    // #7922 (gap #4): `lot_id` no resumo reflete o lote de fato encontrado
    // (`claim.decision.lot`/`claim.lot`), nunca `lotPlan.lot_id` (sempre
    // seq=1 fixo) — desde que a reconciliação passou a olhar pro lote MAIS
    // NOVO da chave, os dois podem divergir depois de uma recriação.
    if (claim.decision.action === "blocked_concurrent") {
      // NÃO conta falha: um `pending` com `last_error` dentro da janela de
      // stale (15 min, `LOT_STALE_AFTER_MS`) é a falha de uma rodada
      // ANTERIOR, que já entrou no contador dela — contar de novo aqui
      // dobraria a streak (que é por rodada) com uma única falha real. Conta
      // só como `blocked_concurrent`, que deixa a rodada NEUTRA na streak.
      counters.blocked_concurrent++;
      (summary.lots as unknown[]).push({
        kind,
        lot_id: claim.decision.lot.lot_id,
        skipped: "blocked_concurrent — outra rodada pode estar processando este lote",
      });
      continue;
    }
    if (claim.decision.action === "reuse") {
      (summary.lots as unknown[]).push({
        kind,
        lot_id: claim.lot?.lot_id ?? lotPlan.lot_id,
        skipped: "reuse — broadcast já existe",
        broadcast_id: claim.lot?.broadcast_id ?? null,
      });
      continue;
    }

    const lot = claim.lot as OnboardingKitLot; // "create"/"recreate_after_timeout" sempre devolve um lote pending
    store.kit_transport.lots[lot.lot_id] = lot; // mantém a cópia em memória coerente pro restante deste processo

    // #7922 (gap #4, audit pós-merge da fatia 1/N): daqui pra baixo, usar
    // `lot.*` — NUNCA `lotPlan.*` — pra tag/destinatários/lot_id. Num
    // "recreate_after_timeout", `claimLot` já reconstruiu a identidade
    // (`rebuildLotPlanForRecreate`, seq incrementado — `lot.lot_id`/
    // `lot.tag_name` diferem de `lotPlan.lot_id`/`lotPlan.tag_name`, que
    // continuam apontando pra identidade VELHA). Taguear/criar o broadcast
    // com `lotPlan.tag_name` aqui reintroduziria exatamente o problema que a
    // identidade nova existe pra evitar.
    try {
      const snippet = loadSnippet(snippetsDirAbs, KIND_TO_SNIPPET_NUM[kind]);
      const kitIdBySubscription = Object.fromEntries(
        lot.recipient_subscription_ids.map((id) => [id, store.entries[id] != null ? kitIdForEntry(store.entries[id]) : null]),
      );
      const runLot = () => runProductionKitLot(deps.kit, lot, {
        alert: productionOrphanAlert(deps.notify),
        kitIdBySubscription,
        subject: snippet?.assunto ?? "",
        content: snippet?.body ?? "",
        previewText: snippet?.previewText ?? undefined,
        // #16159: grava o lote assim que o Kit devolve o id (direto e retentativa).
        afterCreate: makeProductionAfterCreate(ledger, storePath, deps.persistLot),
        // E-mail 3 automático desde 20/10/2026 (#7922): os 3 kinds agendam
        // igual. 5 min de folga: o agendamento é relido depois do PATCH, e o
        // broadcast não pode estar "sending" nessa releitura.
        sendAtFn: () => new Date(Date.now() + 5 * 60_000).toISOString(),
        // #9487: grava a conta dona ANTES de criar — se `/account` falhar, o
        // lote nasce sem id (404 numa releitura futura nunca cancela).
        beforeCreate: async () => {
          try {
            lot.kit_account_id = await getAccountId();
          } catch (e) {
            process.stderr.write(`[onboarding-kit-transport] GET /account falhou ao criar o lote ${lot.lot_id} — lote sem id de conta (404 numa releitura futura não será tratado como deleção): ${redactEmails((e as Error).message)}\n`);
          }
        },
      });
      try {
        await runLot();
      } catch (e) {
        if (!isRetryableLotFailure(e)) throw e;
        // #16113: tag ainda atrasada — a retentativa vem depois dos 3 kinds.
        lot.last_attempt_at = new Date().toISOString();
        persistLotUpdate(storePath, lot);
        retryQueue.push({
          kind,
          lot,
          run: async () => {
            lot.last_error = null;
            await runLot();
          },
        });
        continue;
      }
      // #16159: nunca lança — falha de gravação vira registro de último recurso.
      const saved = persistLotTracked(ledger, storePath, lot, deps.persistLot);
      counters.lots_created++;
      (summary.lots as unknown[]).push({ kind, lot_id: lot.lot_id, created: true, broadcast_id: lot.broadcast_id, recipients: lot.recipient_emails.length, send_at: lot.send_at, ...(saved.persisted ? {} : { persisted: false, recorded_in_sidecar: saved.recorded }) });
    } catch (e) {
      counters.lots_failed++;
      lot.last_error = lot.last_error ?? redactEmails((e as Error).message);
      // #16159: falha dupla de gravação não esconde o resumo nem os outros lotes.
      const saved = persistLotTracked(ledger, storePath, lot, deps.persistLot);
      (summary.lots as unknown[]).push({ kind, lot_id: lot.lot_id, created: false, broadcast_id: lot.broadcast_id, status: lot.status, error: lot.last_error, ...(saved.persisted ? {} : { persisted: false, recorded_in_sidecar: saved.recorded }) });
    }
  }

  // #16113: retentativa dos lotes barrados pela tag atrasada, depois dos 3 kinds.
  const exhaustedIds: string[] = [];
  if (retryQueue.length > 0) {
    const kindOf = new Map(retryQueue.map((i) => [i.lot.lot_id, i.kind]));
    const sleep = deps.kit.sleep;
    const outcome = await drainTagRetryQueue(retryQueue, {
      sleep,
      now: () => Date.now(),
      budgetEndMs: retryBudgetEndMs,
      stamp: (l) => {
        l.last_attempt_at = new Date().toISOString();
        persistLotUpdate(storePath, l as OnboardingKitLot);
      },
      // #16154: grava o lote no instante em que o broadcast fica agendado,
      // não no fim da fila (que pode levar ~45 min e perder o sucesso).
      // #16159: falha de gravação vira registro de último recurso; só a falha
      // DUPLA lança (a fila para: nenhum broadcast novo sem como registrá-lo).
      onSuccess: (item) => {
        const r = persistLotTracked(ledger, storePath, item.lot as OnboardingKitLot, deps.persistLot);
        const e = ledger.entries.get(item.lot.lot_id);
        if (!r.persisted && e?.level === "unprotected") throw new Error(r.error ?? "gravação do lote falhou");
      },
      // #16159: lote que falhou sem retentativa pode ter broadcast vivo no Kit
      // (schedule_failed, 422 "already sent"): grava o status final já, não ao fim da fila.
      onFailure: (item, error) => {
        item.lot.last_error = item.lot.last_error ?? redactEmails(error.message);
        persistLotTracked(ledger, storePath, item.lot as OnboardingKitLot, deps.persistLot);
      },
    });
    // #16154: o `onSuccess` já gravou os lotes de `succeeded`; regravar aqui
    // sobrescreveria o que o Studio escreveu no store depois. Só regrava os
    // que o `onSuccess` não conseguiu gravar (a falha entra no ledger/alarme).
    for (const { item } of outcome.unpersisted) persistLotTracked(ledger, storePath, item.lot as OnboardingKitLot, deps.persistLot);
    if (outcome.aborted) {
      summary.tag_retry_aborted = redactEmails(outcome.aborted.message);
      process.stderr.write(`[onboarding-kit-transport] retentativa interrompida (#16154): ${redactEmails(outcome.aborted.message)}\n`);
    }
    for (const { lot: l } of outcome.succeeded) {
      counters.lots_created++;
      (summary.lots as unknown[]).push({ kind: kindOf.get(l.lot_id), lot_id: l.lot_id, created: true, broadcast_id: l.broadcast_id, recipients: l.recipient_emails.length, send_at: l.send_at, retried: true });
    }
    for (const { item, error } of [...outcome.exhausted, ...outcome.failed]) {
      const l = item.lot;
      counters.lots_failed++;
      if (outcome.exhausted.some((x) => x.item === item) && !outcome.aborted) {
        counters.lots_failed_retryable = (counters.lots_failed_retryable ?? 0) + 1;
        exhaustedIds.push(l.lot_id);
      }
      l.last_error = l.last_error ?? redactEmails(error.message);
      // #16159: nunca lança (nem com a fila abortada): o resumo e o alarme saem.
      persistLotTracked(ledger, storePath, l as OnboardingKitLot, deps.persistLot);
      (summary.lots as unknown[]).push({ kind: kindOf.get(l.lot_id), lot_id: l.lot_id, created: false, broadcast_id: l.broadcast_id, status: l.status, error: l.last_error });
    }
  }

  // #16159: lotes com broadcast no Kit que o store não tem como está (caminho
  // direto e retentativa). `recorded` = no registro de último recurso (a
  // próxima rodada restaura); `unprotected` = em lugar nenhum, só o alarme.
  const alarming = [...ledger.entries.values()].filter((x) => x.level !== "stale_status");
  const stale = [...ledger.entries.values()].filter((x) => x.level === "stale_status");
  if (stale.length > 0) summary.lots_status_stale = stale.map((x) => x.lot_id);
  if (alarming.length > 0) {
    const ids = alarming.map((x) => x.lot_id).sort();
    const unprotected = alarming.some((x) => x.level === "unprotected");
    summary.lots_unpersisted = ids;
    if (unprotected) counters.lots_failed++;
    for (const x of alarming) {
      process.stderr.write(
        `[onboarding-kit-transport] ALERTA: lote ${x.lot_id} tem broadcast ${x.broadcast_id} no Kit mas NÃO foi gravado no store (${x.error}). ` +
          (x.level === "recorded"
            ? `Registrado em ${pendingBroadcastSidecarPath(storePath)}; a próxima rodada o restaura e não recria o kind enquanto isso.\n`
            : "Sem registro de último recurso: gravar o lote à mão antes da próxima rodada, ou ela o recria e duplica o e-mail.\n"),
      );
    }
    try {
      await deps.notify({
        check: "onboarding-kit-lot-unpersisted",
        fingerprint: `onboarding-kit-lot-unpersisted-${ids.join("+")}${unprotected ? "-sem-registro" : ""}`,
        severity: unprotected ? "urgente" : "acao",
        priority: unprotected ? "P1" : "P2",
        subject: `[diar.ia.br] Onboarding Kit: ${ids.length} lote(s) criado(s) no Kit sem gravação no store`,
        body:
          `O broadcast existe no Kit, mas o store não aceitou a gravação (#16154, #16159). ` +
          (unprotected
            ? `Sem registro de último recurso, a próxima rodada recria o lote e duplica o e-mail se ele não for gravado à mão:\n\n`
            : `Ficou no registro de último recurso: a próxima rodada o devolve ao store sozinha se o store voltar; se não, o kind fica barrado e o alarme se repete:\n\n`) +
          alarming.map((x) => `- ${x.lot_id} (broadcast ${x.broadcast_id}, ${x.level})`).join("\n"),
      }, { cwd: ROOT });
    } catch (e) {
      process.stderr.write(`[onboarding-kit-transport] alarme de lote não gravado falhou: ${redactEmails((e as Error).message)}\n`);
    }
  }

  // Lote que esgotou as retentativas abre alarme com a lista (só `--send`; a
  // falha de notificação nunca derruba a rodada).
  if (exhaustedIds.length > 0) {
    summary.tag_retry_exhausted = exhaustedIds;
    try {
      await deps.notify({
        check: "onboarding-kit-tag-retry-exhausted",
        fingerprint: tagRetryExhaustedFingerprint(exhaustedIds),
        severity: "acao",
        priority: "P2",
        subject: `[diar.ia.br] Onboarding Kit: ${exhaustedIds.length} lote(s) com a tag ainda vazia depois das retentativas`,
        body:
          `A releitura da tag no Kit continuou vazia depois das retentativas da rodada (#16113). ` +
          `Os lotes seguem pending e a próxima rodada tenta de novo:\n\n- ${exhaustedIds.join("\n- ")}`,
      }, { cwd: ROOT });
    } catch (e) {
      process.stderr.write(`[onboarding-kit-transport] alarme de retentativa esgotada falhou: ${redactEmails((e as Error).message)}\n`);
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Modo piloto (#7922, seção 4 de docs/onboarding-kit-cutover.md)
// ---------------------------------------------------------------------------

/** Kill switch de produção: escrita bloqueada se não está ligado — EXCETO
 *  com `--pilot` (store isolado + allowlist já garantidos antes). */
export function isWriteBlockedByKillSwitch(writeRequested: boolean, enabled: boolean | undefined, pilot: boolean): boolean {
  return writeRequested && enabled !== true && !pilot;
}

/** Deps reais do Kit pra `runProductionKitLot` — exportado pro executor das
 *  sequências de apoio/formulário (#10604/#10605). */
export function buildPilotKitDeps(kitCfg: KitConfig): PilotKitDeps {
  return {
    findTagIdByName: (name) => findTagIdByName(name, kitCfg),
    createTag: (name) => createTag(name, kitCfg),
    tagSubscriber: (tagId, subId) => tagSubscriber(tagId, subId, kitCfg),
    listTagMemberEmails: (tagId) => listAllTagSubscriberEmails(tagId, kitCfg),
    createBroadcast: (input) => createBroadcast(input, kitCfg),
    getBroadcast: (id) => getBroadcast(id, kitCfg),
    updateBroadcast: (id, patch) => updateBroadcast(id, patch, kitCfg),
    deleteBroadcast: (id) => deleteBroadcast(id, kitCfg),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    warn: (msg) => {
      process.stderr.write(`${msg}\n`);
    },
  };
}

/** Semeia (sob lock) o store isolado com as entries sintéticas do piloto. */
export function seedPilotStoreOnDisk(storePath: string, recipients: string[], nowIso: string = new Date().toISOString()): number {
  let created = 0;
  withFileLock(
    `${storePath}.lock`,
    () => {
      const { store, corrupted } = readStore(storePath);
      if (corrupted) throw new Error(`[onboarding-kit-pilot] store isolado "${storePath}" está CORROMPIDO — abortando.`);
      created = seedPilotStore(store, recipients, nowIso);
      if (created > 0) writeStore(store, storePath);
    },
    30_000,
  );
  return created;
}

// ---------------------------------------------------------------------------
// Sidecar de broadcasts não persistidos (#7922 piloto)
// ---------------------------------------------------------------------------

/** #16159: campos do lote que não estão no registro básico e que o `restore`
 *  precisa pra devolver o lote ao store. SEM e-mail de assinante: o lote
 *  completo (destinatários) continua no placeholder `pending` que o `claimLot`
 *  gravou, e o restore só mescla estes campos em cima dele. */
export type PendingBroadcastPatch = Partial<
  Pick<OnboardingKitLot, "tag_id" | "send_at" | "kit_account_id" | "schedule_failed" | "last_error" | "last_attempt_at">
>;

export interface PendingBroadcastRecord {
  lot_id: string;
  /** `email1|2|3` no registro do onboarding; a etapa (`FollowupStepKind`) no das sequências de apoio/formulário (#16168). */
  kind: string;
  broadcast_id: number;
  status: string;
  recorded_at: string;
  /** #16159 (produção): o piloto não grava; o registro dele só bloqueia o kind. */
  patch?: PendingBroadcastPatch;
}

/** #16168: o executor das sequências de apoio/formulário usa o MESMO mecanismo,
 *  num arquivo à parte (`<store>.followup-pending-broadcasts.json`): os lotes dele
 *  vivem em `store.followup.lots`, não em `kit_transport.lots`, e o guard da
 *  escada trataria um registro dele como "lote ausente" e barraria um kind que
 *  não é dele. `kit` é o default de todo chamador anterior. */
export type PendingBroadcastScope = "kit" | "followup";

/** `<store>.pending-broadcasts.json` — registro de último recurso quando o
 *  `persistLotUpdate` falha DEPOIS de um broadcast existir no Kit. Piloto e
 *  produção o usam igual: o piloto exige store isolado (`assertPilotStoreIsolated`),
 *  então cada store tem o seu registro e os dois nunca se misturam (#16159). */
export function pendingBroadcastSidecarPath(storePath: string, scope: PendingBroadcastScope = "kit"): string {
  return scope === "followup" ? `${storePath}.followup-pending-broadcasts.json` : `${storePath}.pending-broadcasts.json`;
}

const SIDECAR_KINDS: ReadonlySet<string> = new Set(["email1", "email2", "email3"]);

/** Lê o registro. Ausente = `[]`. ILEGÍVEL (JSON inválido, não-array, item sem
 *  `lot_id`/`kind`/`broadcast_id`) LANÇA: nunca é "sem pendência" (#16159) —
 *  quem chama aborta a rodada em vez de recriar um lote às cegas. */
export function readPendingBroadcastSidecar(storePath: string, scope: PendingBroadcastScope = "kit"): PendingBroadcastRecord[] {
  const p = pendingBroadcastSidecarPath(storePath, scope);
  if (!existsSync(p)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new Error(`[onboarding-kit-transport] registro "${p}" ilegível (${(e as Error).message}) — há broadcast criado no Kit sem registro no store? Confira à mão antes de rodar de novo.`);
  }
  if (!Array.isArray(parsed)) throw new Error(`[onboarding-kit-transport] registro "${p}" ilegível (não é array) — confira à mão.`);
  parsed.forEach((r, i) => {
    const x = r as Partial<PendingBroadcastRecord> | null;
    const kindOk = scope === "followup" ? typeof x?.kind === "string" && x.kind !== "" : SIDECAR_KINDS.has(String(x?.kind));
    if (x == null || typeof x.lot_id !== "string" || !kindOk || typeof x.broadcast_id !== "number") {
      throw new Error(`[onboarding-kit-transport] registro "${p}" ilegível (item ${i} sem lot_id/kind/broadcast_id) — confira à mão.`);
    }
  });
  return parsed as PendingBroadcastRecord[];
}

function writePendingBroadcastSidecar(storePath: string, records: PendingBroadcastRecord[], scope: PendingBroadcastScope = "kit"): void {
  const p = pendingBroadcastSidecarPath(storePath, scope);
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(records, null, 2) + "\n");
  renameSync(tmp, p);
}

/** Grava o registro (lê + regrava o array), sob um lock PRÓPRIO — o do store é
 *  justamente o que pode ter falhado. O mesmo `lot_id` é substituído (vale o
 *  estado mais recente). Registro existente e ILEGÍVEL lança: nunca é
 *  sobrescrito (apagaria o que ele guarda; #16159). */
export function appendPendingBroadcastSidecar(storePath: string, rec: PendingBroadcastRecord, scope: PendingBroadcastScope = "kit"): void {
  withFileLock(
    `${pendingBroadcastSidecarPath(storePath, scope)}.lock`,
    () => {
      const existing = readPendingBroadcastSidecar(storePath, scope).filter((r) => r.lot_id !== rec.lot_id);
      existing.push(rec);
      writePendingBroadcastSidecar(storePath, existing, scope);
    },
    5_000,
  );
}

/** Tira do registro os itens que `drop` aceita. Sem arquivo, não cria nada. */
export function removePendingBroadcastRecords(storePath: string, drop: (r: PendingBroadcastRecord) => boolean, scope: PendingBroadcastScope = "kit"): number {
  if (!existsSync(pendingBroadcastSidecarPath(storePath, scope))) return 0;
  return withFileLock(
    `${pendingBroadcastSidecarPath(storePath, scope)}.lock`,
    () => {
      const all = readPendingBroadcastSidecar(storePath, scope);
      const keep = all.filter((r) => !drop(r));
      if (keep.length !== all.length) writePendingBroadcastSidecar(storePath, keep, scope);
      return all.length - keep.length;
    },
    5_000,
  );
}

function sidecarRecordOf(lot: KitBroadcastLot): PendingBroadcastRecord {
  const patch: PendingBroadcastPatch = {};
  if (lot.tag_id != null) patch.tag_id = lot.tag_id;
  if (lot.send_at != null) patch.send_at = lot.send_at;
  if (lot.kit_account_id != null) patch.kit_account_id = lot.kit_account_id;
  if (lot.schedule_failed != null) patch.schedule_failed = lot.schedule_failed;
  if (lot.last_error != null) patch.last_error = redactEmails(lot.last_error);
  if (lot.last_attempt_at != null) patch.last_attempt_at = lot.last_attempt_at;
  return {
    lot_id: lot.lot_id,
    kind: lot.kind,
    broadcast_id: lot.broadcast_id as number,
    status: lot.status,
    recorded_at: new Date().toISOString(),
    patch,
  };
}

/** Registra no sidecar (se houver broadcast) e devolve a mensagem de aviso. */
function recordUnpersistedLot(storePath: string, lot: OnboardingKitLot, err: unknown): string {
  const base =
    `[onboarding-kit-pilot] FALHA ao persistir lote ${lot.lot_id} (broadcast_id=${lot.broadcast_id ?? "null"}, status=${lot.status}): ` +
    `${redactEmails((err as Error).message)}`;
  if (lot.broadcast_id == null) return `${base} — nenhum broadcast criado, nada a proteger.`;
  try {
    appendPendingBroadcastSidecar(storePath, sidecarRecordOf(lot));
    return `${base} — registrado em ${pendingBroadcastSidecarPath(storePath)}; o piloto não recria este kind enquanto o registro existir.`;
  } catch (se) {
    return `${base} — E o sidecar também falhou (${(se as Error).message}). REGISTRE O broadcast_id À MÃO antes de re-rodar (risco de 2º envio).`;
  }
}

// ---------------------------------------------------------------------------
// #16159 — gravação do lote da PRODUÇÃO logo depois do `createBroadcast`
// ---------------------------------------------------------------------------

export interface PersistOrRecordResult {
  /** O store tem o lote como está agora. */
  persisted: boolean;
  /** O store falhou, mas o broadcast ficou no registro de último recurso. */
  recorded: boolean;
  error?: string;
}

/**
 * Grava o lote no store; se falhar COM broadcast no Kit, registra no sidecar
 * (último recurso). NUNCA lança: a falha dupla volta como `{persisted:false,
 * recorded:false}` pra o caller decidir sem perder o resumo nem os outros lotes.
 * Gravação ok limpa o registro do mesmo lote (melhor esforço: se a limpeza
 * falhar, o próximo `guardPendingBroadcasts` vê o store com o mesmo
 * `broadcast_id` e descarta o registro).
 */
export function persistLotOrRecord(
  storePath: string,
  lot: KitBroadcastLot,
  persist: (storePath: string, lot: KitBroadcastLot) => unknown = persistLotUpdate as (storePath: string, lot: KitBroadcastLot) => unknown,
  scope: PendingBroadcastScope = "kit",
): PersistOrRecordResult {
  try {
    persist(storePath, lot);
  } catch (pe) {
    const error = redactEmails((pe as Error).message);
    if (lot.broadcast_id == null) return { persisted: false, recorded: false, error }; // nada a proteger: o `pending` do claimLot segue no store
    try {
      appendPendingBroadcastSidecar(storePath, sidecarRecordOf(lot), scope);
      return { persisted: false, recorded: true, error };
    } catch (se) {
      return { persisted: false, recorded: false, error: `${error}; registro de último recurso também falhou: ${redactEmails((se as Error).message)}` };
    }
  }
  if (lot.broadcast_id != null) {
    try {
      removePendingBroadcastRecords(storePath, (r) => r.lot_id === lot.lot_id, scope);
    } catch {
      // melhor esforço — ver docstring
    }
  }
  return { persisted: true, recorded: false };
}

/** Lote com broadcast no Kit que o store não tem como está agora. */
export interface UnpersistedLotEntry {
  lot_id: string;
  kind: string;
  broadcast_id: number;
  /** `recorded`: está no registro de último recurso (a próxima rodada restaura).
   *  `unprotected`: não está em lugar nenhum. `stale_status`: o store já tem o
   *  `broadcast_id` (gravado logo depois do create); só o status ficou velho e a
   *  releitura da rodada seguinte o acerta. */
  level: "recorded" | "unprotected" | "stale_status";
  error: string;
}

export interface ProductionLotLedger {
  entries: Map<string, UnpersistedLotEntry>;
  /** `lot_id`s cujo `broadcast_id` o store já tem. */
  savedWithBroadcast: Set<string>;
}

export function newProductionLotLedger(): ProductionLotLedger {
  return { entries: new Map(), savedWithBroadcast: new Set() };
}

/** `persistLotOrRecord` + atualiza o ledger da rodada (alerta e resumo). */
export function persistLotTracked(
  ledger: ProductionLotLedger,
  storePath: string,
  lot: KitBroadcastLot,
  persist?: (storePath: string, lot: KitBroadcastLot) => unknown,
  scope: PendingBroadcastScope = "kit",
): PersistOrRecordResult {
  const res = persistLotOrRecord(storePath, lot, persist, scope);
  if (res.persisted) {
    ledger.entries.delete(lot.lot_id);
    if (lot.broadcast_id != null) ledger.savedWithBroadcast.add(lot.lot_id);
  } else if (lot.broadcast_id != null) {
    const level = res.recorded ? "recorded" : ledger.savedWithBroadcast.has(lot.lot_id) ? "stale_status" : "unprotected";
    ledger.entries.set(lot.lot_id, { lot_id: lot.lot_id, kind: lot.kind, broadcast_id: lot.broadcast_id, level, error: res.error ?? "" });
  }
  return res;
}

/**
 * Hook `afterCreate` de `runProductionKitLot` pra produção (#16159): grava o
 * lote (`created`, com `broadcast_id`) no instante em que o Kit devolve o id.
 * Falha de gravação → registro de último recurso e o fluxo segue (agenda; o
 * registro impede recriar o lote). Falha DUPLA → lança: o `catch` do
 * `runProductionKitLot` apaga o rascunho, que nunca chega a existir sem dono.
 * `last_attempt_at` marca o lote como "em andamento" pra uma rodada
 * concorrente não apagar o rascunho antes do agendamento (`reconcileOpenLots`).
 */
export function makeProductionAfterCreate(
  ledger: ProductionLotLedger,
  storePath: string,
  persist?: (storePath: string, lot: KitBroadcastLot) => unknown,
  scope: PendingBroadcastScope = "kit",
): (lot: KitBroadcastLot) => void {
  return (lot) => {
    lot.last_attempt_at = new Date().toISOString();
    const res = persistLotTracked(ledger, storePath, lot, persist, scope);
    if (!res.persisted && !res.recorded) {
      throw new Error(
        `[onboarding-kit-transport] broadcast ${lot.broadcast_id} do lote ${lot.lot_id} criado no Kit mas NÃO gravado no store nem no registro de último recurso (${res.error}); ` +
          `apagando o rascunho em vez de deixá-lo sem dono`,
      );
    }
    if (!res.persisted) {
      process.stderr.write(
        `[onboarding-kit-transport] ALERTA: lote ${lot.lot_id} (broadcast ${lot.broadcast_id}) não gravado no store (${res.error}); ` +
          `registrado em ${pendingBroadcastSidecarPath(storePath, scope)} — a próxima rodada o restaura e não recria o kind enquanto isso.\n`,
      );
    }
  };
}

export interface PendingBroadcastGuardResult {
  /** `lot_id`s devolvidos ao store nesta chamada. */
  restored: string[];
  /** Registros já resolvidos (o store tem o mesmo `broadcast_id`). */
  resolved: string[];
  /** Registros que seguem de pé — o kind fica barrado enquanto existirem. */
  unresolved: Array<PendingBroadcastRecord & { reason: string }>;
  blockedKinds: Set<string>;
}

/**
 * Onde o guard acha o lote e como o devolve ao store (#16168): o onboarding
 * guarda os lotes em `kit_transport.lots` (`persistLotUpdate`); as sequências de
 * apoio/formulário, em `followup.lots` (`persistFollowupLot`, definido no
 * executor delas). A lógica de decidir — resolvido, restaurar, barrar — é uma só.
 */
export interface PendingBroadcastTarget {
  scope: PendingBroadcastScope;
  lotOf(store: OnboardingStore, lotId: string): KitBroadcastLot | undefined;
  persist(storePath: string, lot: KitBroadcastLot, nowMs?: number): unknown;
}

export const KIT_PENDING_BROADCAST_TARGET: PendingBroadcastTarget = {
  scope: "kit",
  lotOf: (store, lotId) => store.kit_transport?.lots?.[lotId],
  persist: (storePath, lot, nowMs) => persistLotUpdate(storePath, lot as OnboardingKitLot, nowMs),
};

const SIDECAR_RESTORABLE_STATUS: ReadonlySet<string> = new Set(["created", "scheduled", "completed", "cancelled"]);

/**
 * #16159: consulta o registro de último recurso ANTES de planejar. Com
 * `restore` (rodada `--send`), tenta devolver cada lote ao store — mescla o
 * `patch` em cima do placeholder `pending` sem `broadcast_id` que o `claimLot`
 * gravou — e, dando certo, tira o registro: a releitura do `reconcileOpenLots`
 * que vem logo depois decide o destino do broadcast (agendado, apagado...).
 * O registro some também quando o store já tem o mesmo `broadcast_id` (gravação
 * à mão, ou a limpeza de `persistLotOrRecord` que falhou). O que não se
 * resolve fica em `unresolved` e barra o kind: criar outro lote seria
 * boas-vindas em dobro. Registro ilegível LANÇA.
 */
export function guardPendingBroadcasts(
  storePath: string,
  opts: { restore: boolean; nowMs?: number; target?: PendingBroadcastTarget } = { restore: false },
): PendingBroadcastGuardResult {
  const target = opts.target ?? KIT_PENDING_BROADCAST_TARGET;
  const records = readPendingBroadcastSidecar(storePath, target.scope);
  const out: PendingBroadcastGuardResult = { restored: [], resolved: [], unresolved: [], blockedKinds: new Set() };
  const done = new Set<string>();
  for (const rec of records) {
    const { store, corrupted } = readStore(storePath);
    if (corrupted) {
      out.unresolved.push({ ...rec, reason: "store ilegível" });
      continue;
    }
    const disk = target.lotOf(store, rec.lot_id);
    if (disk != null && disk.broadcast_id === rec.broadcast_id) {
      out.resolved.push(rec.lot_id);
      done.add(rec.lot_id);
      continue;
    }
    if (!opts.restore) {
      out.unresolved.push({ ...rec, reason: "ainda não restaurado (dry-run)" });
      continue;
    }
    if (rec.patch == null) {
      out.unresolved.push({ ...rec, reason: "registro sem dados do lote (piloto/manual): grave o lote no store à mão" });
      continue;
    }
    if (disk == null || disk.broadcast_id != null || disk.status !== "pending") {
      out.unresolved.push({ ...rec, reason: `o store tem o lote ${disk == null ? "ausente" : `com broadcast_id=${disk.broadcast_id ?? "null"} e status "${disk.status}"`}, diferente do registro` });
      continue;
    }
    if (!SIDECAR_RESTORABLE_STATUS.has(rec.status)) {
      out.unresolved.push({ ...rec, reason: `status "${rec.status}" do registro desconhecido` });
      continue;
    }
    try {
      target.persist(
        storePath,
        { ...disk, ...rec.patch, broadcast_id: rec.broadcast_id, status: rec.status as OnboardingKitLot["status"] },
        opts.nowMs,
      );
      out.restored.push(rec.lot_id);
      done.add(rec.lot_id);
    } catch (e) {
      out.unresolved.push({ ...rec, reason: `restauração falhou: ${redactEmails((e as Error).message)}` });
    }
  }
  if (done.size > 0) {
    try {
      removePendingBroadcastRecords(storePath, (r) => done.has(r.lot_id), target.scope);
    } catch (e) {
      // Não desfaz a restauração: a próxima chamada vê o store com o mesmo broadcast_id e descarta.
      process.stderr.write(`[onboarding-kit-transport] limpeza do registro de broadcasts pendentes falhou: ${redactEmails((e as Error).message)}\n`);
    }
  }
  for (const u of out.unresolved) out.blockedKinds.add(u.kind);
  return out;
}

/** Tudo que `runPilotPlan` toca fora de si — injetável nos testes. */
export interface PilotPlanDeps {
  kit: PilotKitDeps;
  /** Refresh do estado Kit de uma entry (pelo e-mail); `null` = falhou. */
  fetchSubscription(entry: OnboardingEntry): Promise<{ status?: string; resolvedKitId?: number } | null>;
  loadSnippet(numero: 1 | 2 | 3): ReturnType<typeof parseOnboardingSnippet>;
  claimLot: typeof claimLot;
  persistLotUpdate: typeof persistLotUpdate;
  now(): number;
}

export interface PilotPlanResult {
  summary: {
    mode: "PILOT-SEND" | "PILOT-dry-run";
    now: string;
    pilot_recipients: number;
    seeded_entries: number;
    refresh_failed: number;
    lots: Record<string, unknown>[];
  };
  failed: boolean;
}

/**
 * Plano do piloto — substitui `buildRunPlan` (sem cadência). Dry-run semeia
 * só em memória e nunca grava o store. Toda falha de lote marca `failed`
 * (o caller sai 1); o lote é SEMPRE persistido (mesmo se `runPilotLot`
 * lançar) e, se a própria persistência falhar, o erro vai pro stderr com
 * lot_id/broadcast_id/status — nunca esconde o erro original.
 */
export async function runPilotPlan(
  ctx: { send: boolean; allowUnechoedFilter: boolean; storePath: string; store: OnboardingStore; recipients: string[] },
  deps: PilotPlanDeps,
): Promise<PilotPlanResult> {
  const { storePath, recipients } = ctx;
  let store = ctx.store;
  let seeded: number;
  if (ctx.send) {
    seeded = seedPilotStoreOnDisk(storePath, recipients, new Date(deps.now()).toISOString());
    const reread = readStore(storePath);
    if (reread.corrupted) throw new Error(`[onboarding-kit-pilot] store isolado "${storePath}" ilegível após a semeadura — abortando.`);
    store = reread.store;
  } else {
    seeded = seedPilotStore(store, recipients, new Date(deps.now()).toISOString());
  }
  store.kit_transport ??= { lots: {} };

  const refreshFailed = new Set<string>();
  for (const e of Object.values(store.entries)) {
    const fresh = await deps.fetchSubscription(e);
    if (fresh) {
      e.status_detectado = fresh.status ?? e.status_detectado;
      if (typeof fresh.resolvedKitId === "number") e.kit_subscriber_id = fresh.resolvedKitId;
    } else {
      refreshFailed.add(e.subscription_id);
    }
  }

  const dateIso = unixSecondsToBrtDate(Math.floor(deps.now() / 1000));
  const summary: PilotPlanResult["summary"] = {
    mode: ctx.send ? "PILOT-SEND" : "PILOT-dry-run",
    now: new Date(deps.now()).toISOString(),
    pilot_recipients: recipients.length,
    seeded_entries: seeded,
    refresh_failed: refreshFailed.size,
    lots: [],
  };
  let failed = false;

  for (const kind of ["email1", "email2", "email3"] as OnboardingKitLotKind[]) {
    const entries = selectPilotEntriesForKind(store, kind, recipients);
    if (entries.length === 0) {
      summary.lots.push({ kind, note: "todos os destinatários já têm lote confirmado deste kind — nada a fazer" });
      continue;
    }
    const { eligible, excluded } = selectEligibleKitRecipients(
      entries.map((e) => ({
        subscription_id: e.subscription_id,
        email: e.email,
        kit_subscriber_id: e.kit_subscriber_id ?? null,
        kit_state: refreshFailed.has(e.subscription_id) ? null : (e.status_detectado ?? null),
        seeded_by: e.seeded_by ?? null,
      })),
    );
    const excludedReasons = excluded.map((x) => x.reason);
    if (eligible.length === 0) {
      summary.lots.push({ kind, eligible: 0, excluded: excluded.length, excludedReasons, note: "nenhum destinatário elegível" });
      continue;
    }
    const snippet = deps.loadSnippet(KIND_TO_SNIPPET_NUM[kind]);
    if (!snippet?.assunto || !snippet.body || snippet.hasPendingMarker) {
      summary.lots.push({ kind, eligible: eligible.length, failed: true, error: `snippet onboarding-${KIND_TO_SNIPPET_NUM[kind]}.md ausente/vazio/pendente` });
      failed = true;
      continue;
    }
    const lotPlan = planLot({ kind, dateIso, seq: 1, eligible });
    if (!ctx.send) {
      summary.lots.push({ kind, lot_id: lotPlan.lot_id, tag_name: buildPilotLotTagName(lotPlan.lot_id), eligible: eligible.length, excluded: excluded.length, excludedReasons });
      continue;
    }

    // Broadcast criado numa rodada cujo store não persistiu: nunca recriar.
    const sidecarHit = readPendingBroadcastSidecar(storePath).find((r) => r.kind === kind && r.broadcast_id != null);
    if (sidecarHit) {
      summary.lots.push({ kind, lot_id: sidecarHit.lot_id, broadcast_id: sidecarHit.broadcast_id, skipped: "reuse (pending-broadcasts sidecar)" });
      continue;
    }
    const claim = deps.claimLot(storePath, lotPlan, deps.now(), buildPilotLotTagName);
    if (claim.decision.action === "reuse") {
      summary.lots.push({ kind, lot_id: claim.decision.lot.lot_id, skipped: "reuse" });
      continue;
    }
    if (claim.decision.action === "blocked_concurrent") {
      const blocked = claim.decision.lot;
      if (blocked.last_error) {
        // Lote pendente que FALHOU há pouco (janela de stale) — é falha, não "outra rodada em curso".
        failed = true;
        summary.lots.push({ kind, lot_id: blocked.lot_id, failed: true, error: `lote pendente com erro recente: ${redactEmails(blocked.last_error)}` });
      } else {
        summary.lots.push({ kind, lot_id: blocked.lot_id, skipped: "blocked_concurrent" });
      }
      continue;
    }
    const lot = claim.lot as OnboardingKitLot;
    const kitIdBySubscription: Record<string, number | undefined> = {};
    for (const subId of lot.recipient_subscription_ids) kitIdBySubscription[subId] = store.entries[subId]?.kit_subscriber_id;
    try {
      const res = await runPilotLot(deps.kit, lot, {
        recipients,
        kitIdBySubscription,
        subject: snippet.assunto,
        content: snippet.body,
        previewText: snippet.previewText ?? undefined,
        sendAtFn: () => new Date(deps.now() + 5 * 60_000).toISOString(),
        allowUnechoedFilter: ctx.allowUnechoedFilter,
      });
      lot.last_error = null;
      summary.lots.push({
        kind,
        lot_id: lot.lot_id,
        broadcast_id: res.broadcast_id,
        status: res.status,
        send_at: res.send_at,
        filter_verification: res.filter_verification,
        filter_echoed: res.filter_echoed ?? null,
        recipients: lot.recipient_emails.length,
      });
    } catch (e) {
      lot.last_error = redactEmails((e as Error).message);
      failed = true;
      summary.lots.push({ kind, lot_id: lot.lot_id, broadcast_id: lot.broadcast_id, status: lot.status, failed: true, error: lot.last_error });
    } finally {
      // Nunca perder o registro de um broadcast já criado — e nunca deixar a
      // falha de persistência engolir o erro original.
      try {
        deps.persistLotUpdate(storePath, lot);
      } catch (pe) {
        failed = true;
        deps.kit.warn(recordUnpersistedLot(storePath, lot, pe));
        summary.lots.push({ kind, lot_id: lot.lot_id, broadcast_id: lot.broadcast_id, failed: true, error: "persistência do lote falhou — ver stderr" });
      }
    }
  }

  return { summary, failed };
}


if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "onboarding-kit-transport-run.ts", ["send"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(`[onboarding-kit-transport] fatal: ${(e as Error).stack ?? e}\n`);
    process.exit(1);
  });
}
