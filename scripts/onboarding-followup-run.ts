#!/usr/bin/env npx tsx
/**
 * onboarding-followup-run.ts (#10604, #10605)
 *
 * Executor diário das sequências DEPOIS da escada de boas-vindas:
 *  - 4 pedidos de apoio (mínimo D+30/90/180/360 da assinatura original e 60
 *    dias entre eles, sem prazo de validade, #12569), só pra quem não apoia;
 *  - formulário de perfil/interesses em D+6 + lembrete 30 dias depois do
 *    último e-mail do formulário, até 3 lembretes por pessoa (decisão do
 *    editor de 08/11/2026). O lembrete vale também para quem recebeu o
 *    e-mail único da base (`onboarding-form-base-prep.ts`, `form_base`).
 *
 * Regras (janela "nunca atrasada", idempotência, espaçamento, só ativo/não
 * apoia, teto de lote, gates de texto) vivem PURAS em
 * `scripts/lib/onboarding-followup.ts`. O transporte é o MESMO da escada no
 * Kit: lote por etapa/dia, tag própria do lote, broadcast criado como
 * rascunho, audiência relida, agendado por PATCH e relido de novo
 * (`runProductionKitLot` de `onboarding-kit-transport-run.ts`, reusado). O
 * estado vive em `data/onboarding/store.json` → `followup` (por pessoa e com
 * data — o painel `/assinantes` conta daqui, #10606).
 *
 * ## Envio travado até os textos serem aprovados
 *
 * Sem os 4 textos de apoio aprovados (`data/snippets/apoio-{30,90,180,360}.md`
 * sem o marcador `ONBOARDING-CORPO-PENDENTE`) a sequência de apoio não sai; sem
 * os 2 do formulário + o Worker publicado (`onboarding.followup.form_url`/
 * `form_responses_url`) a de formulário não sai. Com as duas travadas a rodada
 * NÃO chama a API do Kit (zero leitura da base) e só registra o bloqueio
 * (`followup.last_run`), que o painel mostra. `--init-snippets` cria os
 * arquivos que faltam já com o marcador (nunca sobrescreve texto editado).
 * Quando existe rascunho versionado da etapa em
 * `context/templates/onboarding-followup/` (#10605: os 2 do formulário), é
 * ele que vira o arquivo, com o marcador pendente intacto; um arquivo que
 * ainda é o modelo vazio de antes do rascunho é trocado pelo rascunho.
 *
 * SEGURANÇA:
 *  - Default é DRY-RUN: sem `--send` nada é criado no Kit nem gravado no store.
 *  - Kill switch `onboarding.followup.enabled` (com `--skip-if-disabled` o
 *    passo agendado sai 0 quando desligado).
 *  - Backend de assinante precisa ser "kit".
 *
 * Uso:
 *   npx tsx scripts/onboarding-followup-run.ts                 # dry-run
 *   npx tsx scripts/onboarding-followup-run.ts --send          # cria/agenda os lotes devidos
 *   npx tsx scripts/onboarding-followup-run.ts --init-snippets # cria os textos faltantes com o marcador (rascunho versionado quando há)
 *   npx tsx scripts/onboarding-followup-run.ts --status        # só leitura: respostas por versão + tempo de preenchimento (mediana, p75)
 *   npx tsx scripts/onboarding-followup-run.ts --tag-respondents          # dry-run: quem ganharia a tag formulario-respondeu
 *   npx tsx scripts/onboarding-followup-run.ts --tag-respondents --apply  # aplica a tag no Kit (a tag precisa existir)
 *
 * `--tag-respondents` (#10605, para a #12495): lê as respostas do Worker e
 * aplica no Kit a tag `formulario-respondeu` (`FORM_RESPONDENT_TAG`) em quem
 * respondeu e ainda não a tem. Dry-run por padrão; `--apply` grava e relê a
 * tag para confirmar (2xx do Kit não é prova). A tag NÃO é criada aqui: se ela
 * não existir, o comando avisa e sai 2. Para criar: no Kit, Grow > Subscribers
 * > Tags > "Create a tag", nome exato `formulario-respondeu` (ou a tool
 * `create_tag` do conector do Kit), e rodar de novo.
 * Flags auxiliares: --store <path>, --snippets-dir <path>, --config <path>, --env-root <path>, --skip-if-disabled.
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { resolveKitConfig, type KitConfig } from "./lib/kit-config.ts";
import { listAllKitSubscribers, getSubscriberById, updateSubscriberFields, getKitSubscriberByEmail, KitDiscardedFieldsError } from "./lib/kit-subscribers.ts";
import { DEFAULT_DB_PATH } from "./lib/diaria-subscribers-db.ts";
import { KIT_APOIO_NIVEL_FIELD_KEY } from "./lib/apoio-segments-canonical-kit.ts";
import { splitForgotten, type ForgetGuard } from "./lib/lgpd-forget-ledger.ts";
import { findTagIdByName, listAllTagSubscriberEmails, listSubscriberTags, deleteBroadcast, tagSubscriber } from "./lib/kit-broadcasts.ts";
import { getBroadcast } from "./lib/kit-client.ts";
import { notifyEditor } from "./lib/editor-notify.ts";
import { KIT_ENVIO_BREVO_TAG_NAME } from "./lib/kit-diaria-audience.ts";
import { withFileLock } from "./lib/file-lock.ts";
import { resolveNewsletterSubscriberBackend } from "./lib/shared/newsletter-subscriber-source.ts";
import { unixSecondsToBrtDate } from "./lib/beehiiv-publish-date.ts";
import { readStore, writeStore, DEFAULT_STORE_PATH, type OnboardingStore } from "./lib/onboarding-store.ts";
import { buildOnboardingLotFilter, decideLotReconciliation, LOT_STALE_AFTER_MS, isLotInFlight, refreshKitCandidates, type RefreshKitCandidatesOpts, type KitBroadcastLot } from "./lib/onboarding-kit-transport.ts";
import { isKitTransientError } from "./onboarding-welcome-run.ts";
import { PilotTagAudienceRetryableError, redactEmails, verifyPilotBroadcastFilter } from "./lib/onboarding-kit-pilot.ts";
import {
  fetchAllFormDrafts,
  fetchAllFormResponses,
  normalizeFormEmail,
  summarizeFormDrafts,
  summarizeFormResponses,
  unsentFormDrafts,
  type FormDraft,
  type FormResponse,
} from "./lib/onboarding-form-contract.ts";
import { FORM_PAGE_MARKER, FORM_SIG_KIT_FIELD, ONBOARDING_FORM_LINK_SECRET_ENV, isReusableFormSig, signFormEmail } from "./lib/onboarding-form-link-sig.ts";
import { PENDING_BODY_MARKER } from "./lib/onboarding-state.ts";
import {
  ALL_FOLLOWUP_STEPS,
  FORM_REMINDER_DRAFT_VARIANTS,
  FORM_RESPONDENT_TAG,
  isFormReminder,
  reminderDraftVariantGate,
  splitReminderRecipientsByDraft,
  type FollowupLotVariant,
  type FormReminderKind,
  type ReminderDraftSnippets,
  resolveRespondentIds,
  applyBaseInviteToPeople,
  baseInviteRecipientIds,
  baseInviteDraftStale,
  decideBaseInviteConfirm,
  type BaseInviteConfirmDecision,
  apoioContentGate,
  applyOriginalSignups,
  groupByTempo,
  renderTempo,
  usesTempo,
  applyFollowupLotToPeople,
  applyFormResponses,
  askContextFromEntries,
  isAskDeferred,
  recordAskDeferrals,
  buildFollowupLotId,
  filterDueByLiveCheck,
  isConcreteKitState,
  findLatestFollowupLot,
  formCandidatesFromEntries,
  formBaseCandidatesFromPeople,
  formContentGate,
  formAnnualContentGate,
  formResultsContentGate,
  pickAnnualMonthBatch,
  renderStepBody,
  buildFormLink,
  FORM_LINK_PROBE_EMAIL,
  idsInConfirmedFollowupLots,
  idsInUnresolvedFollowupLots,
  isApoioStep,
  isFormAnnualStep,
  isFormStep,
  isoToSec,
  isUnresolvedFollowupLot,
  normalizeEmail,
  parseFollowupSnippet,
  planFollowup,
  recordLiveCheckSkips,
  recordLiveCheckFailures,
  hasLiveFailure,
  consecutiveLiveFailures,
  isCapDemoted,
  refreshPeopleEmailsFromChecks,
  resolveFollowupExitCode,
  recordApoioChecks,
  recordFollowupRun,
  splitDueByCap,
  capWindowOverflows,
  classifyLookupFailures,
  resolveFollowupConfig,
  snippetFileFor,
  snippetTemplate,
  type ApoioCandidate,
  type FollowupBaseInvite,
  type FollowupBlock,
  type FollowupBlockReason,
  type FollowupConfig,
  type FollowupConfigRaw,
  type FollowupDue,
  type FollowupLot,
  type FollowupRunRecord,
  type FollowupSnippets,
  type FollowupStepKind,
  type FormCandidate,
  type FormResponseRecord,
  type LiveSubscriberCheck,
  type LookupFailure,
} from "./lib/onboarding-followup.ts";
import { isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { CliExit, runCli } from "./lib/cli-exit.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG = "[onboarding-followup]";

// ---------------------------------------------------------------------------
// Store sob lock (mesmo lock `${store}.lock` dos executores Brevo/Kit)
// ---------------------------------------------------------------------------

function readStoreOrThrow(storePath: string, what: string): OnboardingStore {
  const { store, corrupted } = readStore(storePath);
  if (corrupted) {
    throw new Error(`${LOG} store em "${storePath}" está CORROMPIDO — recusando ${what} sobre um snapshot esvaziado.`);
  }
  store.followup ??= { people: {}, lots: {} };
  return store;
}

function withStore<T>(storePath: string, what: string, fn: (store: OnboardingStore, block: FollowupBlock) => { result: T; write: boolean }): T {
  return withFileLock(
    `${storePath}.lock`,
    () => {
      const store = readStoreOrThrow(storePath, what);
      const { result, write } = fn(store, store.followup!);
      if (write) writeStore(store, storePath);
      return result;
    },
    30_000,
  );
}

export interface ClaimFollowupLotResult {
  action: "create" | "recreate_after_timeout" | "reuse" | "blocked_concurrent";
  lot: FollowupLot | null;
}

/** #13801: lote mais recente `pending` sem broadcast da etapa (qualquer dia). */
export function findResumablePendingLot(
  lots: Readonly<Record<string, FollowupLot>>,
  kind: FollowupStepKind,
  variant?: FollowupLotVariant,
): FollowupLot | null {
  let best: FollowupLot | null = null;
  for (const lot of Object.values(lots)) {
    if (lot.kind !== kind || (lot.variant ?? null) !== (variant ?? null)) continue;
    if (lot.status !== "pending" || lot.broadcast_id != null || lot.schedule_failed === true) continue;
    if (best == null || lot.created_at > best.created_at) best = lot;
  }
  return best;
}

/**
 * Decide + persiste o lote `pending` da etapa/dia ATOMICAMENTE (lock + releitura
 * do disco), mesma disciplina de `claimLot` da escada: duas rodadas
 * concorrentes nunca criam dois broadcasts da mesma etapa no mesmo dia.
 */
export function claimFollowupLot(
  storePath: string,
  kind: FollowupStepKind,
  dateIso: string,
  recipients: readonly FollowupDue[],
  nowMs: number = Date.now(),
  variant?: FollowupLotVariant,
): ClaimFollowupLotResult {
  return withStore<ClaimFollowupLotResult>(storePath, "reivindicar lote", (_store, block) => {
    // #12569: duas rodadas simultâneas podem pôr a mesma pessoa em tempos diferentes
    // (`t3`/`t4`), e a checagem abaixo só compara lotes da mesma variante.
    if (isApoioStep(kind)) {
      const ids = new Set(recipients.map((r) => String(r.kit_subscriber_id)));
      const other = Object.values(block.lots).find((l) => {
        if (l.kind !== kind || (l.variant ?? null) === (variant ?? null) || l.status === "cancelled") return false;
        const emCurso = l.broadcast_id != null || nowMs - Date.parse(l.created_at) < LOT_STALE_AFTER_MS;
        return emCurso && l.schedule_failed !== true && l.recipient_subscription_ids.some((id) => ids.has(id));
      });
      if (other) return { result: { action: "blocked_concurrent", lot: other }, write: false };
    }
    // #13801: lote `pending` sem broadcast de OUTRO dia (marcação de tags
    // interrompida por 429) é retomado — mesma tag, mesmo lote — em vez de
    // criar tag/lote novos com o mesmo público a cada rodada.
    const resumable = findResumablePendingLot(block.lots, kind, variant);
    if (resumable && !findLatestFollowupLot(block.lots, kind, dateIso, variant)) {
      const ageMs = nowMs - Date.parse(resumable.created_at);
      if (Number.isFinite(ageMs) && ageMs < LOT_STALE_AFTER_MS) {
        return { result: { action: "blocked_concurrent", lot: resumable }, write: false };
      }
      // #13804: a tag do lote pode ter qualquer um dos destinatários antigos
      // (marcados antes do 429). Só retoma quando a lista de hoje contém
      // todos eles; senão o guard de audiência acharia na tag um membro fora
      // do lote e abortaria todo dia. Nesse caso o lote antigo é cancelado
      // (tag dele nunca vira broadcast) e a rodada cria um lote/tag novos.
      const today = new Set(recipients.map((r) => String(r.kit_subscriber_id)));
      const dropped = resumable.recipient_subscription_ids.filter((id) => !today.has(id));
      if (dropped.length === 0) {
        resumable.recipient_subscription_ids = recipients.map((r) => String(r.kit_subscriber_id));
        resumable.recipient_emails = recipients.map((r) => r.email);
        return { result: { action: "recreate_after_timeout", lot: resumable }, write: true };
      }
      resumable.status = "cancelled";
      resumable.last_error =
        `lote pending não retomado em ${dateIso}: ${dropped.length} destinatário(s) da tag ${resumable.tag_name} ` +
        `saíram da lista do dia; lote cancelado e substituído por um novo (#13804)`;
    }
    const latest = findLatestFollowupLot(block.lots, kind, dateIso, variant);
    const decision = decideLotReconciliation<FollowupLot>(latest?.lot ?? null, nowMs, LOT_STALE_AFTER_MS);
    if (decision.action === "blocked_concurrent") return { result: { action: "blocked_concurrent", lot: decision.lot }, write: false };
    if (decision.action === "reuse") return { result: { action: "reuse", lot: decision.lot }, write: false };
    const seq = latest == null ? 1 : latest.seq + 1;
    const lotId = buildFollowupLotId(kind, dateIso, seq, variant);
    const lot: FollowupLot = {
      lot_id: lotId,
      kind,
      ...(variant ? { variant } : {}),
      tag_name: `onboarding-${lotId}`,
      tag_id: null,
      broadcast_id: null,
      recipient_subscription_ids: recipients.map((r) => String(r.kit_subscriber_id)),
      recipient_emails: recipients.map((r) => r.email),
      status: "pending",
      created_at: new Date(nowMs).toISOString(),
      send_at: null,
      last_reconciled_at: null,
      last_error: null,
    };
    block.lots[lotId] = lot;
    return { result: { action: decision.action, lot }, write: true };
  });
}

/** Persiste o lote e, se confirmado, os envios por pessoa — mesmo lock/snapshot. */
export function persistFollowupLot(storePath: string, lot: FollowupLot, cadastroById: ReadonlyMap<number, string | null>, nowMs = Date.now()): number {
  return withStore(storePath, "persistir lote", (_store, block) => {
    block.lots[lot.lot_id] = lot;
    const n = applyFollowupLotToPeople(block.people, lot, new Date(nowMs).toISOString(), cadastroById);
    return { result: n, write: true };
  });
}

/** #16168: como o guard do registro de último recurso (#16159) acha e devolve um lote das sequências. */
export const FOLLOWUP_PENDING_BROADCAST_TARGET = {
  scope: "followup" as const,
  lotOf: (store: OnboardingStore, lotId: string): KitBroadcastLot | undefined => store.followup?.lots?.[lotId],
  persist: (storePath: string, lot: KitBroadcastLot, nowMs?: number): number => persistFollowupLot(storePath, lot as FollowupLot, new Map(), nowMs),
};

/** Aplica uma mutação nas pessoas sob lock (respostas do formulário, pulos `apoia`/`nao_ativo`). */
export function persistFollowupPeople(storePath: string, mutate: (people: FollowupBlock["people"]) => void): void {
  withStore(storePath, "gravar pessoas", (_store, block) => {
    mutate(block.people);
    return { result: undefined, write: true };
  });
}

export function stampFollowupRun(storePath: string, run: FollowupRunRecord): void {
  withStore(storePath, "registrar a rodada", (_store, block) => {
    recordFollowupRun(block, run);
    return { result: undefined, write: true };
  });
}

// ---------------------------------------------------------------------------
// Textos
// ---------------------------------------------------------------------------

export function loadFollowupSnippets(dirAbs: string): FollowupSnippets {
  const out: FollowupSnippets = {};
  for (const kind of ALL_FOLLOWUP_STEPS) {
    const p = resolve(dirAbs, snippetFileFor(kind));
    out[kind] = existsSync(p) ? parseFollowupSnippet(readFileSync(p, "utf8")) : null;
  }
  return out;
}

/** #12504: textos da variante "rascunho" dos lembretes (ausente = `null`). */
export function loadReminderDraftSnippets(dirAbs: string): ReminderDraftSnippets {
  const out: ReminderDraftSnippets = {};
  for (const v of FORM_REMINDER_DRAFT_VARIANTS) {
    const p = resolve(dirAbs, v.snippetFile);
    out[v.kind] = existsSync(p) ? parseFollowupSnippet(readFileSync(p, "utf8")) : null;
  }
  return out;
}

/** Rascunhos versionados dos textos (#10605) — semente do `--init-snippets`. */
export const FOLLOWUP_DRAFTS_DIR = resolve(ROOT, "context/templates/onboarding-followup");

/**
 * Cria os textos que faltam já com o marcador pendente: o rascunho versionado
 * da etapa quando existe (`draftsDirAbs`), senão o modelo vazio. Nunca
 * sobrescreve texto editado; só troca um arquivo que ainda é EXATAMENTE o
 * modelo vazio (`snippetTemplate`) pelo rascunho, caso de quem rodou
 * `--init-snippets` antes de o rascunho existir. Rascunho sem o marcador
 * pendente é recusado (lança): a semente nunca pode destravar envio sozinha.
 * A validação de TODOS os rascunhos acontece antes de qualquer escrita, então
 * uma recusa não deixa o diretório pela metade.
 * Devolve os caminhos gravados (`written`) e os que ficaram como estavam
 * (`skipped`, com o motivo).
 */
export interface InitSnippetsResult {
  written: string[];
  skipped: { path: string; reason: "texto_existente" | "ja_e_o_rascunho" }[];
}

export function initFollowupSnippets(dirAbs: string, draftsDirAbs: string = FOLLOWUP_DRAFTS_DIR): InitSnippetsResult {
  // #12504: as variantes "rascunho" dos lembretes entram junto, com o modelo
  // vazio do lembrete correspondente (mesmo marcador) quando falta o rascunho.
  const entries: { file: string; template: string }[] = [
    ...ALL_FOLLOWUP_STEPS.map((kind) => ({ file: snippetFileFor(kind), template: snippetTemplate(kind) })),
    ...FORM_REMINDER_DRAFT_VARIANTS.map((v) => ({ file: v.snippetFile, template: snippetTemplate(v.kind) })),
  ];
  const drafts = new Map<string, string | null>();
  for (const { file } of entries) {
    const draftPath = resolve(draftsDirAbs, file);
    const draft = existsSync(draftPath) ? readFileSync(draftPath, "utf8") : null;
    if (draft != null && !draft.includes(PENDING_BODY_MARKER)) {
      throw new Error(`[onboarding-followup] rascunho ${draftPath} sem ${PENDING_BODY_MARKER}: a semente nunca pode sair já aprovada`);
    }
    drafts.set(file, draft);
  }
  mkdirSync(dirAbs, { recursive: true });
  const out: InitSnippetsResult = { written: [], skipped: [] };
  for (const { file, template } of entries) {
    const p = resolve(dirAbs, file);
    const draft = drafts.get(file) ?? null;
    if (existsSync(p)) {
      const current = readFileSync(p, "utf8");
      if (draft != null && current === template) {
        writeFileSync(p, draft);
        out.written.push(p);
      } else {
        out.skipped.push({ path: p, reason: draft != null && current === draft ? "ja_e_o_rascunho" : "texto_existente" });
      }
      continue;
    }
    writeFileSync(p, draft ?? template, { flag: "wx" });
    out.written.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rodada (deps injetáveis — testável sem rede)
// ---------------------------------------------------------------------------

export interface FollowupRoundDeps {
  /** #16499: registro de exclusão (LGPD); ausente ⇒ o de `data/lgpd/`. */
  forgetGuard?: () => ForgetGuard;
  listActiveSubscribers(): Promise<ApoioCandidate[]>;
  /**
   * #12569: data original de assinatura (ISO) por id Kit, do registro unificado
   * (`data/diaria-subscribers/`). Lançando = pedido de apoio travado na rodada.
   * Ausente = só o `created_at` do Kit (testes).
   */
  loadOriginalSignups?(): Promise<ReadonlyMap<number, string>>;
  getSubscriber(kitId: number): Promise<LiveSubscriberCheck>;
  /** E-mails com a tag `envio-brevo` (#10437). Lança se a tag não existir ou a leitura falhar (a rodada trava). */
  listEnvioBrevoEmails(): Promise<string[]>;
  fetchFormResponses(): Promise<FormResponseRecord[]>;
  /**
   * #12504: rascunhos do formulário (`GET /api/respostas?rascunhos=1`), para
   * a variante "rascunho" dos lembretes. Ausente ou lançando = sem variante
   * nesta rodada (todos no texto padrão), nunca trava o lembrete.
   */
  fetchFormDrafts?(): Promise<FormDraft[]>;
  /** Cria/agenda o lote no Kit (muta `lot`; lança se não confirmar).
   *  `hooks.afterCreate` (#16168) roda assim que o Kit devolve o `broadcast_id`,
   *  antes de conferir e agendar: é onde o executor grava o lote. */
  runLot(lot: FollowupLot, content: { subject: string; body: string; previewText?: string }, hooks?: { afterCreate?: (lot: FollowupLot) => void | Promise<void> }): Promise<void>;
  /**
   * #16168: alerta ao editor (issue + e-mail) para registro de último recurso que
   * não se resolve e lote sem proteção em lugar nenhum — o mesmo `notifyEditor` da
   * escada (#16159). Ausente = só stderr e exit != 0 (testes). Sem dado de assinante no texto.
   */
  notify?: typeof notifyEditor;
  /**
   * #10628: releitura (e limpeza) dos lotes não resolvidos no início do
   * `--send`, pela mesma regra da escada (`confirmOrCleanUpScheduledLot`).
   * Ausentes = o lote segue não resolvido: destinatários fora de `due` e a
   * rodada conta como falha (`lots_unresolved`).
   */
  getBroadcast?(id: number): Promise<{ status?: string | null; send_at?: string | null; subscriber_filter?: unknown }>;
  deleteBroadcast?(id: number): Promise<void>;
  /**
   * #10633 (follow-up do #10628): id da conta Kit da credencial em uso
   * (`GET /account`). Gravado em `lot.kit_account_id` antes de criar o lote e
   * usado na releitura — 404 só cancela o lote quando a conta atual é a dona
   * (`verifyLotAccount`). Ausente = lote nasce sem id e 404 nunca cancela.
   */
  getAccountId?(): Promise<string>;
  /**
   * #10676: espera entre as leituras singulares e antes da passada de retry
   * (espaçamento/cooldown de `refreshKitCandidates`, #10616). Ausente = não
   * espera (testes); o executor real passa `setTimeout`.
   */
  sleep?(ms: number): Promise<void>;
  /** #10676: o erro da leitura singular é retentável mais tarde (429/5xx/rede).
   *  Ausente = todo erro conta como transitório. */
  isTransientLookupError?(err: unknown): boolean;
  /**
   * #10657: grava a assinatura do link do formulário no custom field
   * `form_sig` da pessoa (PATCH) e diz o que a RESPOSTA mostra do campo (o
   * Kit descarta campo inexistente com 2xx, #9663). Ausente = nenhuma
   * assinatura gravável: quem ainda não tem a assinatura certa fica fora do
   * lote do formulário.
   */
  setFormSig?(kitId: number, sig: string): Promise<FormSigWriteResult>;
  /**
   * #10657: sonda de ponta a ponta do link — `GET` no link do formulário
   * assinado para `FORM_LINK_PROBE_EMAIL`, sem efeito colateral. Devolve o
   * status HTTP e se o corpo é a página REAL do formulário
   * (`FORM_PAGE_MARKER`); lança em erro de rede/timeout. Ausente = formulário
   * travado (`link_rejeitado_pelo_worker`): sem a sonda ninguém sabe se o
   * Worker aceita o link. O executor real usa `fetchFormProbe`.
   */
  probeFormLink?(url: string): Promise<FormProbeResult>;
}

export interface FormProbeResult {
  status: number;
  /** O corpo traz `FORM_PAGE_MARKER` — 200 sem ele (página de desafio da
   *  Cloudflare, "Link inválido" servido com 200 por algum proxy) não vale. */
  bodyHasForm: boolean;
}

/** User-Agent de navegador na sonda: sem ele a Cloudflare pode responder com
 *  página de desafio em vez do Worker. */
export const FORM_PROBE_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
export const FORM_PROBE_TIMEOUT_MS = 15_000;

/** #10657: o GET real da sonda — User-Agent de navegador, sem seguir
 *  redirect, com timeout (lança no abort; o chamador trava o formulário). */
export async function fetchFormProbe(
  url: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = FORM_PROBE_TIMEOUT_MS,
): Promise<FormProbeResult> {
  const res = await fetchFn(url, {
    redirect: "manual",
    headers: { "user-agent": FORM_PROBE_USER_AGENT, accept: "text/html" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.text();
  return { status: res.status, bodyHasForm: body.includes(FORM_PAGE_MARKER) };
}

/** O que a resposta do PATCH mostra do `form_sig`:
 *  - `stored`: `fields` traz o campo com este valor;
 *  - `absent`: `fields` veio sem o campo (o Kit descartou a chave);
 *  - `unknown`: a resposta veio sem `fields` — não prova nada, relê pelo GET singular. */
export type FormSigWriteResult = { kind: "stored"; value: string } | { kind: "absent" } | { kind: "unknown" };

/** Por que uma pessoa ficou fora do lote do formulário (vira contagem por etapa). */
export type FormSigFailureReason =
  /** Erro na gravação (depois do retry, ou não transitório). */
  | "assinatura_falhou"
  /** A releitura trouxe OUTRO valor (concorrência, ou Kit mexendo no valor) — por pessoa. */
  | "assinatura_divergente_pos_escrita"
  /** Releitura sem o campo: `form_sig` não existe no Kit — trava o formulário inteiro. */
  | "campo_assinatura_ausente";

export interface FormSigProvisionResult {
  /** Devidos do formulário com a assinatura certa gravada no Kit. */
  ok: FollowupDue[];
  /** Fora do lote nesta rodada (volta na próxima). `ok` + `failed` cobrem todos os devidos. */
  failed: { due: FollowupDue; motivo: FormSigFailureReason; error: string }[];
  /** A releitura (resposta do PATCH, ou GET singular quando ela veio sem
   *  `fields`) não trouxe o `form_sig`: o campo não existe na conta. Todo o
   *  resto do formulário fica fora (não adianta tentar pessoa a pessoa). */
  fieldMissing: string | null;
  /** Gravações (PATCH) tentadas nesta rodada, contando as de retry. */
  written: number;
}

/** Espaçamento/cooldown/passadas da gravação — mesmos defaults das leituras
 *  singulares (`refreshKitCandidates`, #10616/#10676): 350ms, 60s, 1 passada. */
export type FormSigWriteOpts = Pick<RefreshKitCandidatesOpts, "spacingMs" | "retryDelayMs" | "retryPasses">;

/**
 * #10657: garante, pessoa a pessoa, que o custom field `form_sig` do Kit
 * guarda a assinatura do e-mail ATUAL dela (o da leitura singular, que é o
 * mesmo que a merge tag `{{ subscriber.email_address }}` vai pôr no link; sem
 * ele, o e-mail do store). Quem já tem o valor certo não gera escrita; o
 * lembrete reaproveita. A mesma pessoa devida em `form` e `form_lembrete`
 * gera UMA escrita e as duas entram em `ok`. Nunca deixa passar alguém sem
 * assinatura confirmada: o link dela seria recusado pelo Worker.
 *
 * Mesmo regime das leituras (#10676): 1ª passada espaçada, depois passada(s)
 * extra(s) só sobre erro transitório (429/5xx/rede) após cooldown; erro não
 * transitório (401/403) não é retentado.
 *
 * Confirmação pós-escrita: o que a resposta do PATCH mostra; se ela vier sem
 * `fields`, relê pelo GET singular (autoritativo — a LISTAGEM do Kit serve
 * `fields` defasado, o GET singular não). Releitura SEM o campo = campo
 * ausente no Kit (`fieldMissing`, trava tudo); releitura com OUTRO valor =
 * falha só daquela pessoa (`assinatura_divergente_pos_escrita`).
 * `secret` é o segredo já validado por `formContentGate`.
 */
export async function provisionFormSigs(
  due: readonly FollowupDue[],
  checks: ReadonlyMap<number, LiveSubscriberCheck | null>,
  secret: string,
  deps: Pick<FollowupRoundDeps, "setFormSig" | "sleep" | "isTransientLookupError" | "getSubscriber">,
  opts: FormSigWriteOpts = {},
): Promise<FormSigProvisionResult> {
  const spacingMs = opts.spacingMs ?? 350;
  const retryDelayMs = opts.retryDelayMs ?? 60_000;
  const retryPasses = opts.retryPasses ?? 1;
  const sleep = deps.sleep ?? noSleep;
  const isTransient = deps.isTransientLookupError ?? (() => true);
  const out: FormSigProvisionResult = { ok: [], failed: [], fieldMissing: null, written: 0 };

  // Assinatura esperada por pessoa e quem precisa de escrita (1 escrita por
  // pessoa, mesmo com duas etapas do formulário devidas).
  const expectedById = new Map<number, string>();
  const dueById = new Map<number, FollowupDue[]>();
  for (const d of due) {
    const id = d.kit_subscriber_id;
    if (!expectedById.has(id)) {
      const check = checks.get(id);
      // #16371: a assinatura tem validade — a gravada vale enquanto recente.
      const email = check?.email || d.email;
      const stored = check?.formSig;
      expectedById.set(id, stored && (await isReusableFormSig(stored, email, secret)) ? stored : await signFormEmail(email, secret));
    }
    const list = dueById.get(id) ?? [];
    list.push(d);
    dueById.set(id, list);
  }
  const accept = (id: number) => out.ok.push(...dueById.get(id)!);
  const reject = (id: number, motivo: FormSigFailureReason, error: string) => {
    for (const d of dueById.get(id)!) out.failed.push({ due: d, motivo, error });
  };

  let pending: number[] = [];
  for (const id of dueById.keys()) {
    if (checks.get(id)?.formSig === expectedById.get(id)) accept(id);
    else pending.push(id);
  }
  if (pending.length > 0 && !deps.setFormSig) {
    for (const id of pending) reject(id, "assinatura_falhou", "sem gravação de form_sig configurada");
    return out;
  }

  const missingMsg = `${FORM_SIG_KIT_FIELD} não foi gravado apesar do PATCH 2xx — criar o custom field "${FORM_SIG_KIT_FIELD}" no Kit (#10657)`;
  const skippedMsg = `não tentado: ${FORM_SIG_KIT_FIELD} ausente no Kit`;
  for (let pass = 0; pass <= retryPasses && pending.length > 0; pass++) {
    if (pass > 0) await sleep(retryDelayMs);
    const retry: number[] = [];
    let first = true;
    for (const id of pending) {
      if (out.fieldMissing) {
        reject(id, "campo_assinatura_ausente", skippedMsg);
        continue;
      }
      if (!first) await sleep(spacingMs);
      first = false;
      const expected = expectedById.get(id)!;
      try {
        out.written++;
        let res = await deps.setFormSig!(id, expected);
        if (res.kind === "unknown") {
          // Resposta sem `fields`: não prova nada — relê pelo GET singular.
          await sleep(spacingMs);
          const reread = (await deps.getSubscriber(id)).formSig;
          res = typeof reread === "string" && reread !== "" ? { kind: "stored", value: reread } : { kind: "absent" };
        }
        if (res.kind === "stored" && res.value === expected) {
          accept(id);
          continue;
        }
        if (res.kind === "stored") {
          reject(
            id,
            "assinatura_divergente_pos_escrita",
            `releitura do ${FORM_SIG_KIT_FIELD} com outro valor (${res.value.length} caracteres, esperado ${expected.length})`,
          );
          continue;
        }
        out.fieldMissing = missingMsg;
        reject(id, "campo_assinatura_ausente", missingMsg);
      } catch (e) {
        const msg = redactEmails((e as Error)?.message ?? String(e));
        // #18207: o PATCH só leva `form_sig`; descarte = campo ausente, trava o
        // formulário inteiro em vez de falhar pessoa a pessoa.
        if (e instanceof KitDiscardedFieldsError) {
          out.fieldMissing = missingMsg;
          reject(id, "campo_assinatura_ausente", msg);
        } else if (isTransient(e) && pass < retryPasses) {
          retry.push(id);
        } else {
          reject(id, "assinatura_falhou", msg);
        }
      }
    }
    if (out.fieldMissing) {
      for (const id of retry) reject(id, "campo_assinatura_ausente", skippedMsg);
      break;
    }
    pending = retry;
  }
  return out;
}

export interface FollowupLotReconcileRow {
  lot_id: string;
  kind: FollowupStepKind;
  before: FollowupLot["status"];
  after: FollowupLot["status"];
  reconciled: "scheduled" | "unscheduled" | "unverified" | "not_attempted" | "in_flight";
  /** Pessoas que ganharam registro de envio com esta releitura. */
  marked: number;
  error?: string | null;
}

/**
 * #10628: relê os lotes `created` (releitura pós-PATCH falhou ou limpeza
 * falhou → `schedule_failed`) com `confirmOrCleanUpScheduledLot` — a MESMA
 * regra que `reconcileOpenLots` aplica aos lotes da escada no início do
 * `--send`. Agendado/enviado → grava os envios por pessoa
 * (`applyFollowupLotToPeople`); não agendado e apagado → `cancelled` (as
 * pessoas voltam ao plano); releitura/DELETE falhando de novo → segue não
 * resolvido (conta em `unresolved`; o caller tira os destinatários de `due`).
 *
 * Sem `persist` (dry-run) ou sem as deps de releitura, não chama o Kit: só
 * conta. Atualiza `block` EM MEMÓRIA (o plano que vem depois enxerga) e, com
 * `persist`, grava cada lote no disco sob lock (`persistFollowupLot`).
 *
 * Sem corrida com rodada concorrente: um lote só chega ao disco como
 * `created` DEPOIS de `runLot` terminar (antes disso ele é `pending`, sem
 * broadcast), então um `created` no disco é sempre resultado final de rodada.
 */
export async function reconcileFollowupLots(
  opts: { storePath: string; block: FollowupBlock; persist: boolean; nowMs: number },
  deps: Pick<FollowupRoundDeps, "getBroadcast" | "deleteBroadcast" | "getAccountId">,
): Promise<{ results: FollowupLotReconcileRow[]; unresolved: number }> {
  const { storePath, block, persist, nowMs } = opts;
  const nowIso = new Date(nowMs).toISOString();
  const results: FollowupLotReconcileRow[] = [];
  let unresolved = 0;
  // #16168: lote gravado logo após o `createBroadcast` por uma rodada que ainda confere/agenda
  // (mesma regra da escada, #16159): não relê nem apaga, e não conta como não resolvido.
  // Os destinatários seguem fora do plano (`idsInUnresolvedFollowupLots`, qualquer dia).
  const unresolvedLots = Object.values(block.lots).filter(isUnresolvedFollowupLot);
  for (const lot of unresolvedLots) {
    if (isLotInFlight(lot, nowMs)) results.push({ lot_id: lot.lot_id, kind: lot.kind, before: lot.status, after: lot.status, reconciled: "in_flight", marked: 0, error: null });
  }
  const open = unresolvedLots.filter((l) => !isLotInFlight(l, nowMs));
  if (open.length === 0) return { results, unresolved };
  const getB = deps.getBroadcast;
  const delB = deps.deleteBroadcast;
  if (!persist || !getB || !delB) {
    for (const lot of open) {
      unresolved++;
      results.push({ lot_id: lot.lot_id, kind: lot.kind, before: lot.status, after: lot.status, reconciled: "not_attempted", marked: 0, error: lot.last_error });
    }
    return { results, unresolved };
  }
  // Import tardio, como em `runLot`: o executor da escada carrega o transporte Kit inteiro.
  const { confirmOrCleanUpScheduledLot } = await import("./onboarding-kit-transport-run.ts");
  for (const lot of open) {
    const updated: FollowupLot = { ...lot };
    const outcome = await confirmOrCleanUpScheduledLot(updated, {
      getBroadcast: (id) => getB(id),
      deleteBroadcast: (id) => delB(id),
      // #10633: sem isto um 404 (broadcast apagado à mão na UI) nunca
      // cancelava o lote e o alarme tocava toda rodada.
      getAccountId: deps.getAccountId ? () => deps.getAccountId!() : undefined,
    });
    updated.last_reconciled_at = nowIso;
    block.lots[updated.lot_id] = updated;
    applyFollowupLotToPeople(block.people, updated, nowIso);
    const marked = persistFollowupLot(storePath, updated, new Map(), nowMs);
    const still = isUnresolvedFollowupLot(updated);
    if (still) unresolved++;
    results.push({ lot_id: updated.lot_id, kind: updated.kind, before: lot.status, after: updated.status, reconciled: outcome, marked, error: still ? updated.last_error : null });
  }
  return { results, unresolved };
}

export interface BaseInviteConfirmOutcome {
  lot_id: string;
  /** `unscheduled` = estava `scheduled` e o Kit mostra rascunho de novo;
   *  `filter_unverified` = filtro relido divergente/não ecoado;
   *  `refused` = convite em `divergent`. */
  decision: BaseInviteConfirmDecision["action"] | "unscheduled" | "filter_unverified" | "refused";
  marked: number;
  /** Conta como falha da rodada (`base_invite_failed`) / exit 1 do `--step confirm`. */
  failed: boolean;
  error?: string;
}

/**
 * #10605: relê o broadcast do e-mail da base (`followup.base_invite`, status
 * `draft` ou `scheduled`) e decide, sob lock e sobre o store do disco
 * (espelhado em `block`, que o plano que vem depois enxerga):
 *  - `draft` no Kit: segue rascunho (um `scheduled` desagendado volta a `draft`);
 *  - `scheduled` com `send_at`: vira `scheduled`, SEM registro por pessoa
 *    (relido de novo na rodada seguinte);
 *  - `sending`/`completed`: grava o envio `form_base` de cada destinatário e
 *    marca `sent` (é o que libera o lembrete 30 dias depois);
 *  - agendado/enviado só conta com o `subscriber_filter` relido igual ao
 *    filtro da tag do lote (`buildOnboardingLotFilter`); divergente ou não
 *    ecoado nunca marca `sent` e é falha;
 *  - releitura que lança (404, rede), `aborted` ou status desconhecido: falha
 *    (o alarme toca), nada gravado;
 *  - convite em `divergent`, ou `pending` com `createBroadcast` sem resposta:
 *    recusa sempre (falha), até `--step reset` (`--mark-sent-unverified`
 *    quando o Kit mostra que saiu);
 *  - `sent`/`sent_unverified`: terminal, nada a fazer.
 * `null` = nada a fazer (sem convite em rascunho/agendado, ou sem
 * `getBroadcast`). Usado pelo executor diário e por
 * `onboarding-form-base-prep.ts --step confirm --apply`.
 */
export async function confirmBaseInviteIfSent(
  storePath: string,
  block: FollowupBlock,
  deps: Pick<FollowupRoundDeps, "getBroadcast">,
  nowMs: number,
): Promise<BaseInviteConfirmOutcome | null> {
  const invite = block.base_invite;
  if (!invite) return null;
  const nowIso = new Date(nowMs).toISOString();
  if (invite.status === "divergent") {
    return {
      lot_id: invite.lot_id,
      decision: "refused",
      marked: 0,
      failed: true,
      error: `e-mail da base em "divergent" (${invite.last_error ?? "sem detalhe"}) — nada é marcado como enviado; apagar o broadcast ${invite.broadcast_id ?? "-"} no painel do Kit e rodar onboarding-form-base-prep.ts --step reset`,
    };
  }
  if (invite.status === "pending" && invite.broadcast_id == null && invite.create_attempted_at != null) {
    // createBroadcast sem resposta: o Kit pode ter criado o rascunho, e o D+6
    // dos destinatários segue suspenso — sem isto, ficaria assim calado.
    return {
      lot_id: invite.lot_id,
      decision: "refused",
      marked: 0,
      failed: true,
      error: `e-mail da base: createBroadcast chamado em ${invite.create_attempted_at} sem broadcast gravado — conferir o painel do Kit (tag ${invite.tag_name}) e rodar \`--step reset --apply --force\``,
    };
  }
  if ((invite.status !== "draft" && invite.status !== "scheduled") || invite.broadcast_id == null || !deps.getBroadcast) return null;
  const broadcastId = invite.broadcast_id;
  // Grava no disco (se o convite ainda é o mesmo e está em draft/scheduled) e espelha em `block`.
  const update = (patch: Partial<FollowupBaseInvite>, apply?: (people: FollowupBlock["people"], cur: FollowupBaseInvite) => number): number => {
    const marked = withStore(storePath, "confirmar o e-mail da base", (_store, disk) => {
      const cur = disk.base_invite;
      if (!cur || cur.lot_id !== invite.lot_id || (cur.status !== "draft" && cur.status !== "scheduled")) return { result: 0, write: false };
      const n = apply ? apply(disk.people, cur) : 0;
      disk.base_invite = { ...cur, ...patch };
      return { result: n, write: true };
    });
    if (apply) apply(block.people, invite);
    block.base_invite = { ...invite, ...patch };
    return marked;
  };
  const fail = (decision: BaseInviteConfirmOutcome["decision"], error: string): BaseInviteConfirmOutcome => {
    update({ last_error: error });
    return { lot_id: invite.lot_id, decision, marked: 0, failed: true, error };
  };

  let reread: { status?: string | null; send_at?: string | null; subscriber_filter?: unknown };
  try {
    reread = await deps.getBroadcast(broadcastId);
  } catch (e) {
    return fail("unknown", `releitura do broadcast ${broadcastId} do e-mail da base falhou: ${redactEmails((e as Error).message)}`);
  }
  const decision = decideBaseInviteConfirm(reread, nowIso);
  if (decision.action === "unknown") return fail("unknown", `broadcast ${broadcastId} do e-mail da base: ${decision.reason}`);
  if (decision.action === "still_draft") {
    if (invite.status === "scheduled") {
      update({ status: "draft", send_at: null, last_error: null });
      return { lot_id: invite.lot_id, decision: "unscheduled", marked: 0, failed: false };
    }
    return { lot_id: invite.lot_id, decision: "still_draft", marked: 0, failed: false };
  }
  // Agendado ou saindo: a audiência tem de ser a tag do lote.
  const v =
    invite.tag_id == null
      ? { status: "divergent" as const, reason: "convite sem tag_id gravado" }
      : verifyPilotBroadcastFilter(reread.subscriber_filter, buildOnboardingLotFilter(invite.tag_id));
  if (v.status !== "verified") {
    return fail(
      "filter_unverified",
      `broadcast ${broadcastId} do e-mail da base ${decision.action === "sent" ? "saindo/saído" : "agendado"} com audiência NÃO confirmada (${v.status}): ${"reason" in v ? v.reason : ""} Conferir no painel do Kit AGORA; nada marcado como enviado.`,
    );
  }
  const sendAt = decision.sendAt;
  if (decision.action === "scheduled") {
    update({ status: "scheduled", send_at: sendAt, last_error: null });
    return { lot_id: invite.lot_id, decision: "scheduled", marked: 0, failed: false };
  }
  const marked = update({ status: "sent", send_at: sendAt, confirmed_at: nowIso, last_error: null }, (people, cur) =>
    applyBaseInviteToPeople(people, cur, sendAt, nowIso),
  );
  return { lot_id: invite.lot_id, decision: "sent", marked, failed: false };
}

export interface FollowupRoundOpts {
  storePath: string;
  send: boolean;
  cfg: FollowupConfig;
  snippets: FollowupSnippets;
  /** #12504: textos da variante "rascunho" dos lembretes. Ausente = sem variante. */
  reminderDraftSnippets?: ReminderDraftSnippets;
  nowMs?: number;
  /** #10676: espaçamento/cooldown/passadas das leituras singulares (defaults
   *  de `refreshKitCandidates`: 350ms, 60s, 1 passada extra). A espera em si
   *  vem de `deps.sleep`. */
  lookupOpts?: Omit<RefreshKitCandidatesOpts, "sleep">;
  /** #10657: `ONBOARDING_FORM_LINK_SECRET`. Ausente/vazio TRAVA o envio do
   *  formulário (`assinatura_nao_configurada`), nunca sai link sem assinatura. */
  formLinkSecret?: string | null;
}

const noSleep = () => Promise.resolve();

export interface LiveCheckOutcome {
  /** Leitura por id — `null` = falhou (nunca autoriza envio). */
  results: Map<number, LiveSubscriberCheck | null>;
  /** Ids que seguiram falhando depois do retry, com o devido, se o erro era
   *  transitório e a mensagem (já sem e-mail) para o log. */
  failed: Map<number, { due: FollowupDue; transient: boolean; error: string }>;
  /** Leituras distintas tentadas. */
  total: number;
}

/**
 * #10676: leitura singular dos devidos (1 por pessoa) via `refreshKitCandidates`
 * (#10616) — 1ª passada espaçada, depois passada(s) extra(s) só sobre erro
 * transitório após cooldown. Erro não transitório (401/403) não é retentado.
 */
class MissingStateError extends Error {
  constructor(id: number) {
    super(`GET /subscribers/${id} sem state`);
    this.name = "MissingStateError";
  }
}

export async function liveCheckDue(
  due: readonly FollowupDue[],
  opts: Pick<FollowupRoundOpts, "lookupOpts">,
  deps: Pick<FollowupRoundDeps, "getSubscriber" | "sleep" | "isTransientLookupError">,
): Promise<LiveCheckOutcome> {
  const byId = new Map<number, FollowupDue>();
  for (const d of due) if (!byId.has(d.kit_subscriber_id)) byId.set(d.kit_subscriber_id, d);
  const isTransient = deps.isTransientLookupError ?? (() => true);
  const reads = new Map<number, LiveSubscriberCheck>();
  const lastError = new Map<number, { transient: boolean; error: string }>();
  const list = [...byId.keys()].map((id) => ({ subscription_id: String(id), id }));
  const refreshed = await refreshKitCandidates(
    list,
    async (c, diag) => {
      try {
        const r = await deps.getSubscriber(c.id);
        // #10685: resposta sem `state` concreto não prova saída — é leitura
        // falha (transitória, entra no retry), nunca pulo terminal `nao_ativo`.
        if (!isConcreteKitState(r.state)) throw new MissingStateError(c.id);
        reads.set(c.id, r);
        lastError.delete(c.id);
        return { status: r.state ?? undefined, stats: null };
      } catch (e) {
        diag.transportError = true;
        diag.transient = e instanceof MissingStateError ? true : isTransient(e);
        lastError.set(c.id, { transient: diag.transient, error: redactEmails((e as Error)?.message ?? String(e)) });
        return null;
      }
    },
    { ...opts.lookupOpts, sleep: deps.sleep ?? noSleep },
  );
  const results = new Map<number, LiveSubscriberCheck | null>();
  const failed: LiveCheckOutcome["failed"] = new Map();
  for (const { id } of list) {
    const ok = reads.get(id);
    if (ok && !refreshed.failed.has(String(id))) {
      results.set(id, ok);
      continue;
    }
    results.set(id, null);
    const err = lastError.get(id) ?? { transient: true, error: "leitura sem resultado" };
    failed.set(id, { due: byId.get(id)!, ...err });
  }
  return { results, failed, total: list.length };
}

function gateReason(g: { blocked: false } | { blocked: true; motivo: FollowupBlockReason; detalhe: string }): { motivo: FollowupBlockReason; detalhe: string } | null {
  return g.blocked ? { motivo: g.motivo, detalhe: g.detalhe } : null;
}

/**
 * #10657: sonda de ponta a ponta antes do 1º lote do formulário da rodada —
 * assina `FORM_LINK_PROBE_EMAIL` com o segredo do executor e faz `GET` no
 * link (montado igual ao do e-mail, com o e-mail cru). Pega segredo diferente
 * do Worker, Worker defasado e `form_url` errado ANTES de alguém receber um
 * link que daria "Link inválido". `null` = Worker aceitou (200 com a página
 * real do formulário).
 */
export async function probeFormLinkEndToEnd(
  formUrl: string,
  secret: string,
  deps: Pick<FollowupRoundDeps, "probeFormLink">,
): Promise<{ motivo: "link_rejeitado_pelo_worker"; detalhe: string } | null> {
  if (!deps.probeFormLink) {
    return { motivo: "link_rejeitado_pelo_worker", detalhe: "sonda do link não configurada no executor — sem ela não há como saber se o Worker aceita o link" };
  }
  const url = buildFormLink(formUrl, FORM_LINK_PROBE_EMAIL, await signFormEmail(FORM_LINK_PROBE_EMAIL, secret));
  try {
    const { status, bodyHasForm } = await deps.probeFormLink(url);
    if (status === 200 && bodyHasForm) return null;
    const what = status === 200 ? "HTTP 200 sem a página do formulário (desafio da Cloudflare ou página errada)" : `HTTP ${status} (esperado 200)`;
    return {
      motivo: "link_rejeitado_pelo_worker",
      detalhe: `GET do link assinado de sonda respondeu ${what} — conferir ONBOARDING_FORM_LINK_SECRET igual no Worker e no executor, Worker publicado e onboarding.followup.form_url`,
    };
  } catch (e) {
    return { motivo: "link_rejeitado_pelo_worker", detalhe: `GET do link assinado de sonda falhou: ${redactEmails((e as Error)?.message ?? String(e))}` };
  }
}

/** #16168: alerta ao editor; falha do alerta nunca derruba a rodada (o exit != 0 e o stderr já falam). */
async function notifyFollowup(deps: Pick<FollowupRoundDeps, "notify">, finding: Parameters<typeof notifyEditor>[0]): Promise<void> {
  if (!deps.notify) return;
  try {
    await deps.notify(finding);
  } catch (e) {
    process.stderr.write(`${LOG} alerta ao editor falhou: ${redactEmails((e as Error).message)}\n`);
  }
}

/**
 * Uma rodada inteira. Devolve o registro da rodada (gravado no store só com
 * `send`). Lança só em erro inesperado (store corrompido etc.) — o caller
 * registra como `aborted`.
 */
export async function runFollowupRound(opts: FollowupRoundOpts, deps: FollowupRoundDeps): Promise<{ run: FollowupRunRecord; lots: unknown[] }> {
  const nowMs = opts.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const nowIso = new Date(nowMs).toISOString();
  const { cfg, snippets, storePath, send } = opts;
  let apoioBlocked = gateReason(apoioContentGate(snippets));
  const formGate = formContentGate(snippets, cfg, opts.formLinkSecret);
  // Segredo já validado (trim + tamanho) — é o que assina; nunca o valor cru.
  const linkSecret = formGate.blocked ? null : formGate.linkSecret;
  let formBlocked = gateReason(formGate);
  // #12490: o convite anual leva o mesmo link assinado do formulário — trava
  // quando o formulário trava, e também com os textos dele pendentes.
  const annualTextBlocked = gateReason(formAnnualContentGate(snippets));
  // #12495: com os resultados não publicados (`cfg.results` nulo) nada muda:
  // nem avalia, nem conta. Publicados, o gate é o texto do e-mail.
  let resultsBlocked = cfg.results != null ? gateReason(formResultsContentGate(snippets, cfg)) : null;
  const resultsOn = cfg.results != null;
  const resultsLive = () => resultsOn && resultsBlocked == null;
  const run: FollowupRunRecord = {
    at: nowIso,
    apoio_blocked: apoioBlocked,
    form_blocked: formBlocked,
    form_annual_blocked: formBlocked ?? annualTextBlocked,
    ...(resultsOn ? { form_results_blocked: resultsBlocked } : {}),
    lots_created: 0,
    lots_failed: 0,
    over_cap: 0,
    lookups_failed: 0,
    counts: {},
  };
  const blockResults = (b: { motivo: FollowupBlockReason; detalhe: string }) => {
    if (!resultsOn || resultsBlocked) return;
    resultsBlocked = b;
    run.form_results_blocked = b;
  };
  const lotsOut: unknown[] = [];
  // Com todas travadas: nenhuma chamada ao Kit — só o registro do bloqueio.
  if (apoioBlocked && formBlocked && !resultsLive()) return { run, lots: lotsOut };

  // #16168: broadcast criado numa rodada cujo store não o gravou fica no registro de
  // último recurso (mesmo mecanismo da escada, #16159). Consultado ANTES de ler o
  // store pra planejar: com `--send` tenta devolver o lote ao store (a leitura logo
  // abaixo já o vê, e `reconcileFollowupLots` decide o destino do broadcast); o que
  // não se resolve barra a etapa (recriar = e-mail em dobro). Ilegível lança.
  // #16175: o dry-run roda o mesmo guard com `restore: false` (não devolve lote
  // nenhum ao store) para a prévia mostrar a etapa como barrada, sem alerta ao editor.
  const transport = await import("./onboarding-kit-transport-run.ts");
  const pendingGuard = transport.guardPendingBroadcasts(storePath, { restore: send, target: FOLLOWUP_PENDING_BROADCAST_TARGET });
  const ledger = send ? transport.newProductionLotLedger() : null;
  if (!send && pendingGuard.unresolved.length > 0) {
    run.lots_unresolved = (run.lots_unresolved ?? 0) + pendingGuard.unresolved.length;
    process.stderr.write(
      `${LOG} dry-run (#16175): ${pendingGuard.unresolved.length} broadcast(s) criado(s) no Kit sem registro no store; etapas barradas: ${[...pendingGuard.blockedKinds].join(", ")}. ` +
        `Motivos: ${pendingGuard.unresolved.map((u) => `${u.lot_id}: ${u.reason}`).join(" | ")}. Um --send tenta devolver o lote ao store antes de planejar; não apague o registro (${transport.pendingBroadcastSidecarPath(storePath, "followup")}) com base só nesta prévia.\n`,
    );
  }
  if (send && pendingGuard.unresolved.length > 0) {
    process.stderr.write(
      `${LOG} ALERTA (#16168): ${pendingGuard.unresolved.length} broadcast(s) criado(s) no Kit sem registro no store; etapas barradas: ${[...pendingGuard.blockedKinds].join(", ")}. ` +
        `Motivos: ${pendingGuard.unresolved.map((u) => `${u.lot_id}: ${u.reason}`).join(" | ")}. Grave o lote no store à mão, ou apague o registro (${transport.pendingBroadcastSidecarPath(storePath, "followup")}) depois de conferir o broadcast no painel do Kit.\n`,
    );
    // Falha da rodada enquanto o registro não se resolver, haja ou não destinatário devido hoje
    // (exit 1 e streak do alarme de continuidade): sem isto só o stderr falava.
    run.lots_unresolved = (run.lots_unresolved ?? 0) + pendingGuard.unresolved.length;
    const ids = pendingGuard.unresolved.map((u) => u.lot_id).sort();
    await notifyFollowup(deps, {
      check: "onboarding-followup-pending-broadcast",
      fingerprint: `onboarding-followup-pending-broadcast-${ids.join("+")}`,
      severity: "urgente",
      priority: "P1",
      subject: `[diar.ia.br] Onboarding sequências: ${ids.length} broadcast(s) no Kit sem registro no store`,
      body:
        `O store não aceitou a gravação de broadcast(s) já criado(s) no Kit e o registro de último recurso (${transport.pendingBroadcastSidecarPath(storePath, "followup")}) não pôde ser devolvido ao store (#16168). ` +
        `A etapa fica barrada: criar outro lote duplicaria o e-mail. Grave o lote no store à mão (ou apague o registro depois de conferir o broadcast no painel do Kit):\n\n` +
        pendingGuard.unresolved.map((u) => `- ${u.lot_id} (broadcast ${u.broadcast_id}): ${u.reason}`).join("\n"),
    });
  }

  const store = readStoreOrThrow(storePath, "planejar");
  const block = store.followup!;

  // #10628: relê os lotes que ficaram sem confirmação numa rodada anterior
  // ANTES de planejar — senão a pessoa segue na janela, entra num lote novo e
  // recebe o mesmo e-mail duas vezes.
  const rec = await reconcileFollowupLots({ storePath, block, persist: send, nowMs }, deps);
  run.lots_unresolved = (run.lots_unresolved ?? 0) + rec.unresolved;
  for (const r of rec.results) lotsOut.push({ reconcile: true, ...r });

  // #10605: o e-mail da base é rascunho até o editor agendar no Kit. Quando a
  // releitura mostra saindo/saído, grava `form_base` por pessoa ANTES de
  // planejar (é o que libera o lembrete 30 dias depois). Releitura falhando,
  // `aborted`/desconhecido, filtro não confirmado ou convite `divergent`:
  // nada é gravado e a rodada conta como falha (alarme).
  if (send) {
    const out = await confirmBaseInviteIfSent(storePath, block, deps, nowMs);
    if (out) {
      lotsOut.push({ base_invite: true, ...out });
      if (out.failed) {
        run.base_invite_failed = 1;
        process.stderr.write(`${LOG} e-mail da base: ${out.error ?? out.decision}\n`);
      }
    }
  }

  // Formulário: quem preencheu sai dos lembretes ANTES de planejar. #12490:
  // resposta nova de quem já tinha respondido atualiza a data (reenvio anual).
  // #12495: o e-mail dos resultados depende da mesma leitura (quem respondeu
  // depois do envio da edição especial).
  if (!formBlocked || resultsLive()) {
    try {
      const responses = await deps.fetchFormResponses();
      const apply = (people: FollowupBlock["people"]) => applyFormResponses(people, responses);
      apply(block.people);
      if (send) persistFollowupPeople(storePath, apply);
    } catch (e) {
      // Sem saber quem preencheu, lembrete poderia ir pra quem já respondeu: trava.
      const b = { motivo: "respostas_indisponiveis" as const, detalhe: redactEmails((e as Error).message) };
      if (!formBlocked) {
        formBlocked = b;
        run.form_blocked = formBlocked;
      }
      blockResults(b);
    }
  }

  // #12504: variante "rascunho" dos lembretes — só os lembretes com o texto
  // da variante aprovado, e só lendo os rascunhos com sucesso. Falha aqui não
  // trava nada: quem tem rascunho recebe o texto padrão, que segue correto.
  const liveVariants = new Set(
    FORM_REMINDER_DRAFT_VARIANTS.filter((v) => !reminderDraftVariantGate(v.kind, opts.reminderDraftSnippets ?? {}).blocked).map((v) => v.kind),
  );
  let draftEmails: Set<string> | null = null;
  if (!formBlocked && liveVariants.size > 0 && deps.fetchFormDrafts) {
    try {
      const drafts = await deps.fetchFormDrafts();
      draftEmails = new Set(drafts.filter((d) => Object.keys(d.answers).length > 0).map((d) => normalizeFormEmail(d.email)));
    } catch (e) {
      run.form_drafts_unavailable = redactEmails((e as Error).message);
      process.stderr.write(`${LOG} rascunhos do formulário ilegíveis — lembretes saem no texto padrão nesta rodada: ${run.form_drafts_unavailable}\n`);
    }
  }

  // #10437: quem tem a tag `envio-brevo` foi movido pra Brevo — nada de pedido
  // de apoio/formulário pelo Kit (review #10623). Sem conseguir ler a tag,
  // trava os dois lados: enviar às cegas mandaria pra quem saiu do Kit.
  let envioBrevoEmails = new Set<string>();
  if (!apoioBlocked || !formBlocked || resultsLive()) {
    try {
      envioBrevoEmails = new Set((await deps.listEnvioBrevoEmails()).map(normalizeEmail));
    } catch (e) {
      run.lookups_failed++;
      const detalhe = `tag envio-brevo ilegível: ${redactEmails((e as Error).message)}`;
      if (!apoioBlocked) run.apoio_blocked = apoioBlocked = { motivo: "kit_indisponivel", detalhe };
      if (!formBlocked) run.form_blocked = formBlocked = { motivo: "kit_indisponivel", detalhe };
      blockResults({ motivo: "kit_indisponivel", detalhe });
    }
  }
  // #12490: estado final do formulário (respostas e tag envio-brevo já lidas).
  const annualBlocked = formBlocked ?? annualTextBlocked;
  run.form_annual_blocked = annualBlocked;

  let apoioCandidates: ApoioCandidate[] = [];
  if (!apoioBlocked) {
    try {
      apoioCandidates = await deps.listActiveSubscribers();
    } catch (e) {
      run.lookups_failed++;
      apoioBlocked = { motivo: "kit_indisponivel", detalhe: `listagem do Kit falhou: ${redactEmails((e as Error).message)}` };
      run.apoio_blocked = apoioBlocked;
    }
  }
  // #12569: sem a data original, a base importada em agosto receberia o e-mail
  // com o tempo errado. Nada vence no apoio, então travar só adia.
  if (!apoioBlocked && deps.loadOriginalSignups) {
    try {
      apoioCandidates = applyOriginalSignups(apoioCandidates, await deps.loadOriginalSignups());
    } catch (e) {
      run.lookups_failed++;
      apoioBlocked = { motivo: "registro_indisponivel", detalhe: `registro unificado de assinantes ilegível: ${redactEmails((e as Error).message)}` };
      run.apoio_blocked = apoioBlocked;
      process.stderr.write(`${LOG} apoio travado: ${apoioBlocked.detalhe}\n`);
    }
  }
  // #10605 regra A: candidatos da escada + quem recebeu o e-mail da base (só lembrete).
  const formCandidates: FormCandidate[] = [];
  if (!formBlocked) {
    formCandidates.push(...formCandidatesFromEntries(Object.values(store.entries)).candidates);
    formCandidates.push(...formBaseCandidatesFromPeople(block.people, new Set(formCandidates.map((c) => c.kit_subscriber_id))));
  }

  const plan = planFollowup({
    apoioCandidates,
    formCandidates,
    people: block.people,
    nowSec,
    cfg,
    apoioBlocked: apoioBlocked?.motivo ?? null,
    formBlocked: formBlocked?.motivo ?? null,
    excludedEmails: envioBrevoEmails,
    // #10605: destinatários do e-mail da base ainda não saído não recebem o D+6.
    baseInviteRecipientIds: baseInviteRecipientIds(block.base_invite),
    // Regra de pedidos (09/11/2026): âncora da escada + e-mail 3 como pedido anterior.
    askContext: askContextFromEntries(Object.values(store.entries)),
    // #12490/#12495: reenvio anual e link dos resultados (quem já respondeu).
    annualBlocked: annualBlocked?.motivo ?? null,
    resultsBlocked: resultsOn ? (resultsBlocked?.motivo ?? null) : undefined,
  });
  run.counts = plan.counts;
  // #12517: o rascunho do e-mail da base parado segura o D+6 de quem já devia
  // recebê-lo (quem confirmou depois de o rascunho ser montado) — sem isto,
  // calado até vencer. Conta como falha (alarme), exit 3.
  const staleDraft = baseInviteDraftStale(block.base_invite, plan.counts.form?.email_da_base_pendente ?? 0, nowMs);
  run.base_invite_draft_stale = staleDraft?.suspended ?? 0;
  if (staleDraft) {
    lotsOut.push({ base_invite: true, decision: "draft_stale", ...staleDraft });
    process.stderr.write(
      `${LOG} e-mail da base em rascunho há ${staleDraft.days} dias (broadcast ${staleDraft.broadcast_id ?? "-"}, lote ${staleDraft.lot_id}): ${staleDraft.suspended} destinatário(s) com o D+6 suspenso — agendar no painel do Kit, ou apagar o rascunho lá e rodar onboarding-form-base-prep.ts --step reset --apply\n`,
    );
  }
  // O pedido adiado pela regra de pedidos espera, nunca é descartado pela janela:
  // grava `ask_deferred` na 1ª rodada `--send` que adiou.
  if (send && plan.askDeferred.length > 0) {
    const cadastroAtById = new Map(apoioCandidates.map((c) => [c.kit_subscriber_id, c.cadastro_at] as const));
    const deferred = plan.askDeferred;
    persistFollowupPeople(storePath, (people) => {
      recordAskDeferrals(people, deferred, nowIso, cadastroAtById);
    });
    recordAskDeferrals(block.people, deferred, nowIso, cadastroAtById);
  }
  const bump = (kind: FollowupStepKind, motivo: string, n = 1) => {
    const k = (run.counts[kind] ??= {});
    k[motivo] = (k[motivo] ?? 0) + n;
  };

  // #10628: num lote ainda não resolvido (de qualquer etapa) o broadcast pode
  // ter saído — fica fora até a releitura resolver o lote.
  const unresolvedIds = idsInUnresolvedFollowupLots(block.lots);
  // Defesa em profundidade: já num lote confirmado desta etapa (registro perdido).
  const dueRaw = plan.due.filter((d) => {
    const id = String(d.kit_subscriber_id);
    if (unresolvedIds.has(id)) {
      bump(d.kind, "lote_nao_confirmado");
      return false;
    }
    if (!idsInConfirmedFollowupLots(block.lots, d.kind).has(id)) return true;
    bump(d.kind, "ja_em_lote");
    return false;
  });
  // #16499: quem pediu exclusão sai antes de qualquer leitura ou escrita no Kit
  // (a assinatura do formulário gravaria dado dela). Registro ilegível lança.
  const lgpd = splitForgotten(dueRaw, (d) => d.email, deps.forgetGuard);
  for (const d of lgpd.forgotten) bump(d.kind, "lgpd");
  if (lgpd.forgotten.length > 0) process.stderr.write(`${LOG} ${lgpd.forgotten.length} envio(s) pulado(s) por LGPD\n`);
  // #12490: o convite anual diz "você respondeu em {mês/ano}" e o corpo é um
  // só pro lote — sai um mês de resposta por vez; o resto fica para amanhã.
  const monthPick = pickAnnualMonthBatch(lgpd.kept, block.people);
  for (const d of monthPick.deferred) bump(d.kind, "adiado_mes");
  const due = monthPick.keep;

  // Teto de lote ANTES das leituras singulares (review #10623), em lote PARCIAL
  // (#10631): saem até o teto, cadastro mais antigo primeiro (a janela dele
  // fecha antes); o excedente fica sem registro e volta a ser devido na rodada
  // seguinte, dentro da janela da etapa.
  const capOverflowMsg = `acima do teto (${cfg.maxRecipientsPerLot}) — nada enviado; conferir com o editor e subir onboarding.followup.max_recipients_per_lot`;
  const cadastroSecById = new Map(apoioCandidates.map((c) => [c.kit_subscriber_id, isoToSec(c.cadastro_at)] as const));
  const anchorSecById = new Map(formCandidates.map((c) => [c.kit_subscriber_id, c.anchorSec] as const));
  const orderSec = (d: { kit_subscriber_id: number; kind: FollowupStepKind }) =>
    (isApoioStep(d.kind) ? cadastroSecById.get(d.kit_subscriber_id) : anchorSecById.get(d.kit_subscriber_id)) ?? null;
  // #10763 rodízio; #10773: o rebaixamento cede no último dia da janela, e a
  // projeção do teto (`capWindowOverflows`) aplica a mesma regra.
  const failedLastRound = (d: FollowupDue) => hasLiveFailure(block.people[String(d.kit_subscriber_id)], d.kind);
  // Etapa adiada pela regra de pedidos não tem mais prazo de janela: para o
  // rodízio, a projeção do teto e a classificação de falhas ela é "sem janela".
  const windowAnchor = (d: FollowupDue) =>
    isAskDeferred(block.people[String(d.kit_subscriber_id)], d.kind, nowSec, cfg.askMinGapDays) ? null : orderSec(d);
  const demoted = (d: FollowupDue) => isCapDemoted(d, failedLastRound(d), windowAnchor(d), nowSec, cfg);
  const { within: dueWithinCap, deferred: capDeferred } = splitDueByCap(due, cfg.maxRecipientsPerLot, orderSec, demoted);
  for (const o of capDeferred) {
    bump(o.kind, "adiado_teto", o.deferred);
    lotsOut.push({ kind: o.kind, eligible: o.eligible, deferred: o.deferred, cap: cfg.maxRecipientsPerLot });
  }
  // #10652: excedente que não cabe na janela vira `vencida` sem receber —
  // a decisão de lote parcial (#10631) fica, mas isso não pode passar calado.
  // #10660: capacidade por pessoa (dias que restam da janela de cada um), na
  // mesma ordem do corte acima. A projeção usa todos os devidos; o corte
  // precede o filtro ao vivo: exclusões ocupam vaga sem reposição hoje; falhas de
  // consulta podem voltar amanhã. Estimativa, sem limite garantido de perdas
  // e com imprecisão de ~1h na fronteira diária (ver capWindowOverflows).
  const windowOverflows = capWindowOverflows(due, cfg.maxRecipientsPerLot, nowSec, cfg, windowAnchor, failedLastRound);
  run.cap_window_overflow = windowOverflows.length;
  for (const w of windowOverflows) {
    bump(w.kind, "excede_janela", w.projected_vencidas);
    lotsOut.push({ kind: w.kind, cap_window_overflow: true, eligible: w.eligible, capacity: w.capacity, projected_vencidas: w.projected_vencidas });
    process.stderr.write(
      `${LOG} ${w.kind}: ${w.eligible} elegíveis, só ${w.capacity} cabem nos dias que restam das janelas (${cfg.maxRecipientsPerLot}/lote/dia) — estimativa de ${w.projected_vencidas} vencimentos sem envio; conferir com o editor (subir onboarding.followup.max_recipients_per_lot ou grace_days)\n`,
    );
  }

  // Checagem perto do envio: ativo + não apoia (leitura singular, nunca a listagem).
  // #10676: até `max_recipients_per_lot` GETs por etapa — mesmo espaçamento e
  // passada de retry após cooldown do refresh da escada (#10616), senão uma
  // coorte enchendo o teto toma 429 e um GET esgotado derrubava a rodada.
  const checks = await liveCheckDue(dueWithinCap, opts, deps);
  const failures: LookupFailure[] = [];
  for (const f of checks.failed.values()) {
    const previousFailures = consecutiveLiveFailures(block.people[String(f.due.kit_subscriber_id)], f.due.kind, block.last_run?.at);
    failures.push({ due: f.due, transient: f.transient, anchorSec: windowAnchor(f.due), previousFailures });
  }
  const lookupSplit = classifyLookupFailures(failures, checks.total, nowSec, cfg);
  run.lookups_failed += lookupSplit.blocking;
  if (lookupSplit.deferred > 0) run.lookups_deferred = lookupSplit.deferred;
  for (const [id, f] of checks.failed) {
    process.stderr.write(`${LOG} leitura de ${id} (${f.due.kind}) falhou depois do retry — fora do envio de hoje: ${f.error}\n`);
  }
  if (failures.length > 0) {
    process.stderr.write(`${LOG} leituras singulares falhas: ${failures.length}/${checks.total} — ${lookupSplit.deferred} adiadas para amanhã, ${lookupSplit.blocking} contam como falha da rodada\n`);
  }
  const { send: liveOk, excluded } = filterDueByLiveCheck(dueWithinCap, checks.results);
  for (const x of excluded) bump(x.due.kind, x.motivo);
  if (send) {
    persistFollowupPeople(storePath, (people) => {
      recordLiveCheckSkips(people, excluded, nowIso);
      recordLiveCheckFailures(people, excluded, liveOk, nowIso, block.last_run?.at);
      recordApoioChecks(people, liveOk, nowIso);
      // #10774: o link do formulário é assinado com o e-mail ATUAL do Kit;
      // a resposta tem de casar com ele, não com o e-mail da 1ª gravação.
      refreshPeopleEmailsFromChecks(people, checks.results);
    });
  }

  // #10657: assinatura do link do formulário. Só com `--send` (o dry-run
  // nunca escreve no Kit nem chama o Worker). 1º a sonda de ponta a ponta
  // (o Worker aceita um link assinado por este executor?), depois a
  // assinatura pessoa a pessoa no custom field do Kit. Quem não ficou com a
  // assinatura confirmada sai do lote: o link dela seria recusado.
  let toSend = liveOk;
  const formDue = liveOk.filter((d) => isFormStep(d.kind));
  if (send && formDue.length > 0 && linkSecret != null && cfg.formUrl != null) {
    const probe = await probeFormLinkEndToEnd(cfg.formUrl, linkSecret, deps);
    if (probe) {
      formBlocked = probe;
      run.form_blocked = formBlocked;
      for (const d of formDue) bump(d.kind, "link_rejeitado");
      toSend = liveOk.filter((d) => !isFormStep(d.kind));
      process.stderr.write(`${LOG} formulário travado: ${probe.detalhe}\n`);
    } else {
      const prov = await provisionFormSigs(formDue, checks.results, linkSecret, deps, opts.lookupOpts);
      const okSet = new Set(prov.ok);
      toSend = liveOk.filter((d) => !isFormStep(d.kind) || okSet.has(d));
      for (const f of prov.failed) {
        bump(f.due.kind, f.motivo);
        process.stderr.write(`${LOG} assinatura do formulário de ${f.due.kit_subscriber_id} (${f.due.kind}) não confirmada — fora do envio de hoje: ${f.motivo}: ${f.error}\n`);
      }
      // Falhas por pessoa contam como falha da rodada (alarme); o campo
      // ausente já conta pelo `form_blocked`.
      run.lookups_failed += prov.failed.filter((f) => f.motivo !== "campo_assinatura_ausente").length;
      if (prov.fieldMissing) {
        formBlocked = { motivo: "campo_assinatura_ausente", detalhe: prov.fieldMissing };
        run.form_blocked = formBlocked;
        process.stderr.write(`${LOG} formulário travado: ${prov.fieldMissing}\n`);
      }
    }
  }

  const cadastroById = new Map(apoioCandidates.map((c) => [c.kit_subscriber_id, c.cadastro_at] as const));
  const dateIso = unixSecondsToBrtDate(nowSec);
  // #12504: lembrete com a variante "rascunho" valendo sai em DOIS lotes
  // (padrão e variante): o corpo do broadcast é um só por lote.
  // #12569: apoio com o tempo no texto sai em um lote por tempo de assinatura.
  const lotGroups: { kind: FollowupStepKind; variant?: FollowupLotVariant; tempoDias?: number; recipients: FollowupDue[] }[] = [];
  for (const kind of ALL_FOLLOWUP_STEPS) {
    const all = toSend.filter((d) => d.kind === kind);
    if (all.length === 0) continue;
    if (isFormReminder(kind) && liveVariants.has(kind)) {
      const split = splitReminderRecipientsByDraft(all, draftEmails, block.people);
      if (split.padrao.length > 0) lotGroups.push({ kind, recipients: split.padrao });
      if (split.rascunho.length > 0) lotGroups.push({ kind, variant: "rascunho", recipients: split.rascunho });
    } else if (isApoioStep(kind) && usesTempo(snippets[kind]!)) {
      for (const g of groupByTempo(all, (id) => cadastroSecById.get(id) ?? null, nowSec)) {
        lotGroups.push({ kind, variant: g.variant, tempoDias: g.dias, recipients: g.recipients });
      }
    } else lotGroups.push({ kind, recipients: all });
  }
  for (const { kind, variant, tempoDias, recipients } of lotGroups) {
    const tagVariant = variant ? { variant } : {};
    // Redundante com o corte acima (a checagem só remove gente), mantido como
    // defesa em profundidade caso a ordem mude.
    if (recipients.length > cfg.maxRecipientsPerLot) {
      run.over_cap++;
      bump(kind, "acima_do_teto", recipients.length);
      lotsOut.push({ kind, ...tagVariant, eligible: recipients.length, skipped: capOverflowMsg });
      continue;
    }
    if (!send) {
      // #16175: a prévia marca a etapa como barrada (o --send não a criaria).
      const barred = pendingGuard.blockedKinds.has(kind)
        ? { skipped: "pending-broadcasts — há broadcast desta etapa criado no Kit sem registro no store; um --send tenta devolvê-lo ao store antes de planejar (#16175)" }
        : {};
      lotsOut.push({ kind, ...tagVariant, eligible: recipients.length, dry_run: true, ...barred });
      continue;
    }
    // #16168: etapa com broadcast criado no Kit e sem registro no store: nunca recriar.
    if (pendingGuard.blockedKinds.has(kind)) {
      run.lots_failed++;
      bump(kind, "falhou", recipients.length);
      lotsOut.push({ kind, ...tagVariant, eligible: recipients.length, failed: true, skipped: "pending-broadcasts — há broadcast desta etapa criado no Kit sem registro no store; resolva o registro antes de recriar (#16168)" });
      continue;
    }
    const claim = claimFollowupLot(storePath, kind, dateIso, recipients, nowMs, variant);
    if (claim.action === "blocked_concurrent" || claim.action === "reuse") {
      lotsOut.push({ kind, ...tagVariant, lot_id: claim.lot?.lot_id ?? null, skipped: claim.action });
      continue;
    }
    const lot = claim.lot!;
    // A variante só entra no grupo com o texto dela aprovado (`liveVariants`).
    const tempo = (t: string) => (tempoDias == null ? t : renderTempo(t, tempoDias));
    const snip = variant === "rascunho" ? opts.reminderDraftSnippets![kind as FormReminderKind]! : snippets[kind]!;
    // #10633: grava a conta Kit dona ANTES de criar o broadcast (mesma regra
    // do `beforeCreate` da escada, #9487). Falha não trava o envio: o lote
    // nasce sem id e um 404 numa releitura futura só não cancela (lado seguro).
    if (deps.getAccountId) {
      try {
        lot.kit_account_id = await deps.getAccountId();
      } catch (e) {
        process.stderr.write(`${LOG} GET /account falhou ao criar o lote ${lot.lot_id} — lote sem id de conta (404 numa releitura futura não será tratado como deleção): ${redactEmails((e as Error).message)}\n`);
      }
    }
    // #16168: nunca lança — falha de gravação vira registro de último recurso. `marked`
    // é o que o último `persistFollowupLot` gravou (o resumo conta as pessoas marcadas).
    let marked = 0;
    const persistLot = (sp: string, l: KitBroadcastLot) => (marked = persistFollowupLot(sp, l as FollowupLot, cadastroById, nowMs));
    const track = () => {
      marked = 0;
      return transport!.persistLotTracked(ledger!, storePath, lot, persistLot, "followup");
    };
    try {
      await deps.runLot(
        lot,
        {
          subject: tempo(snip.assunto ?? ""),
          // {{FORM_URL}} só existe nas etapas do formulário; num texto de apoio
          // o `apoioContentGate` já travou (#10657). #12490: {{RESPONDEU_EM}} no
          // anual; #12495: {{RESULTADOS_URL}} nos resultados.
          body: renderStepBody(kind, tempo(snip.body), {
            formUrl: cfg.formUrl,
            results: cfg.results,
            respondeuEm: isFormAnnualStep(kind) ? monthPick.labels[kind] ?? null : null,
          }),
          previewText: snip.previewText == null ? undefined : tempo(snip.previewText),
        },
        // #16168: grava o lote assim que o Kit devolve o id (antes de conferir e agendar).
        { afterCreate: transport!.makeProductionAfterCreate(ledger!, storePath, persistLot, "followup") as (l: FollowupLot) => void },
      );
      const saved = track();
      run.lots_created++;
      bump(kind, "enviado", marked);
      if (variant === "rascunho") bump(kind, "enviado_rascunho", marked);
      lotsOut.push({ kind, ...tagVariant, lot_id: lot.lot_id, created: true, broadcast_id: lot.broadcast_id, recipients: recipients.length, send_at: lot.send_at, ...(saved.persisted ? {} : { persisted: false, recorded_in_sidecar: saved.recorded }) });
    } catch (e) {
      run.lots_failed++;
      // #14338: tag ainda atrasada depois de todas as releituras do guard de
      // audiência (`runProductionKitLot` já espera entre elas), nenhum
      // broadcast criado. O lote segue `pending` e a próxima rodada o retoma
      // (#13801); conta em `lots_failed_retryable`, que não vira exit 1.
      const retryable = e instanceof PilotTagAudienceRetryableError && lot.broadcast_id == null && lot.status === "pending";
      if (retryable) run.lots_failed_retryable = (run.lots_failed_retryable ?? 0) + 1;
      lot.last_error = lot.last_error ?? redactEmails((e as Error).message);
      // #16168: falha dupla de gravação não esconde o resumo nem os outros lotes.
      const saved = track();
      bump(kind, "falhou", recipients.length);
      if (retryable) process.stderr.write(`${LOG} lote ${lot.lot_id} adiado: tag ainda sem os destinatários depois das releituras; fica pending para a próxima rodada.\n`);
      lotsOut.push({ kind, ...tagVariant, lot_id: lot.lot_id, created: false, status: lot.status, error: lot.last_error, ...(retryable ? { retryable: true } : {}), ...(saved.persisted ? {} : { persisted: false, recorded_in_sidecar: saved.recorded }) });
    }
  }
  // #16168: lotes com broadcast no Kit que o store não tem como está. `recorded` = no
  // registro de último recurso (a próxima rodada restaura); `unprotected` = em lugar
  // nenhum, só o alarme (conta como falha da rodada).
  if (ledger) {
    const alarming = [...ledger.entries.values()].filter((x) => x.level !== "stale_status");
    const unprotected = alarming.some((x) => x.level === "unprotected");
    if (unprotected) run.lots_failed++;
    for (const x of alarming) {
      process.stderr.write(
        `${LOG} ALERTA: lote ${x.lot_id} tem broadcast ${x.broadcast_id} no Kit mas NÃO foi gravado no store (${x.error}). ` +
          (x.level === "recorded"
            ? `Registrado em ${transport!.pendingBroadcastSidecarPath(storePath, "followup")}; a próxima rodada o restaura e não recria a etapa enquanto isso.\n`
            : "Sem registro de último recurso: gravar o lote à mão antes da próxima rodada, ou ela o recria e duplica o e-mail.\n"),
      );
    }
    if (alarming.length > 0) {
      const ids = alarming.map((x) => x.lot_id).sort();
      await notifyFollowup(deps, {
        check: "onboarding-followup-lot-unpersisted",
        fingerprint: `onboarding-followup-lot-unpersisted-${ids.join("+")}${unprotected ? "-sem-registro" : ""}`,
        severity: unprotected ? "urgente" : "acao",
        priority: unprotected ? "P1" : "P2",
        subject: `[diar.ia.br] Onboarding sequências: ${ids.length} lote(s) criado(s) no Kit sem gravação no store`,
        body:
          `O broadcast existe no Kit, mas o store não aceitou a gravação (#16168). ` +
          (unprotected
            ? `Sem registro de último recurso, a próxima rodada recria o lote e duplica o e-mail se ele não for gravado à mão:\n\n`
            : `Ficou no registro de último recurso: a próxima rodada o devolve ao store sozinha se o store voltar; se não, a etapa fica barrada e o alerta se repete:\n\n`) +
          alarming.map((x) => `- ${x.lot_id} (broadcast ${x.broadcast_id}, ${x.level})`).join("\n"),
      });
    }
  }
  // #10774: quem entrou no store agora (1º envio) nasceu com o e-mail do
  // plano; alinha ao e-mail atual do Kit, o mesmo que assinou o link.
  if (send && run.lots_created > 0) persistFollowupPeople(storePath, (people) => refreshPeopleEmailsFromChecks(people, checks.results));
  return { run, lots: lotsOut };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

interface CliArgs {
  send: boolean;
  initSnippets: boolean;
  status: boolean;
  tagRespondents: boolean;
  apply: boolean;
  skipIfDisabled: boolean;
  storePath?: string;
  snippetsDir?: string;
  configPath?: string;
  envRoot?: string;
}

export function parseArgs(argv: string[]): CliArgs {
  const a: CliArgs = { send: false, initSnippets: false, status: false, tagRespondents: false, apply: false, skipIfDisabled: false };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    if (f === "--send") a.send = true;
    else if (f === "--init-snippets") a.initSnippets = true;
    else if (f === "--status") a.status = true;
    else if (f === "--tag-respondents") a.tagRespondents = true;
    else if (f === "--apply") a.apply = true;
    else if (f === "--skip-if-disabled") a.skipIfDisabled = true;
    else if (f === "--store") a.storePath = argv[++i];
    else if (f === "--snippets-dir") a.snippetsDir = argv[++i];
    else if (f === "--config") a.configPath = argv[++i];
    else if (f === "--env-root") a.envRoot = argv[++i];
    else {
      process.stderr.write(`${LOG} flag desconhecida: ${f}\n`);
      throw new CliExit(2);
    }
  }
  const conflict =
    a.apply && !a.tagRespondents
      ? "--apply só vale com --tag-respondents (a rodada grava com --send)"
      : (a.status || a.tagRespondents) && a.send
        ? "--status/--tag-respondents não combinam com --send"
        : a.status && a.tagRespondents
          ? "--status e --tag-respondents são modos separados"
          : null;
  if (conflict) {
    process.stderr.write(`${LOG} ${conflict}\n`);
    throw new CliExit(2);
  }
  return a;
}

/** @pure — #12530: a URL do histórico (`?historico=1`) a partir da URL de respostas configurada. */
export function formResponsesHistoryUrl(responsesUrl: string): string {
  const u = new URL(responsesUrl);
  u.searchParams.set("historico", "1");
  return u.toString();
}

/** @pure — #12530: junta as listas sem repetir o mesmo envio (mesmo e-mail e `submitted_at`). */
export function mergeFormResponseLists(...lists: readonly (readonly FormResponse[])[]): FormResponse[] {
  const seen = new Set<string>();
  const out: FormResponse[] = [];
  for (const list of lists) {
    for (const r of list) {
      const k = `${normalizeEmail(r.email)}\n${r.submitted_at}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(r);
    }
  }
  return out;
}

/**
 * `GET form_responses_url` com o token de `form_responses_token_env`. Lança em qualquer falha.
 * #12509: segue as páginas (`next_cursor`) até a última via `fetchAllFormResponses`.
 * #12530: lê também o histórico (`?historico=1`, um registro por envio) para
 * `applyFormResponses` achar a 1ª resposta de cada pessoa. A lista sem
 * histórico continua sendo lida: resposta única de antes do histórico existir
 * só está nela. Falha em qualquer das duas lança (nunca lista parcial).
 */
export async function fetchFormResponsesReal(cfg: FollowupConfig, fetchImpl: typeof fetch = fetch): Promise<FormResponse[]> {
  const token = process.env[cfg.formResponsesTokenEnv];
  if (!cfg.formResponsesUrl || !token) throw new Error(`endpoint de respostas ou ${cfg.formResponsesTokenEnv} ausente`);
  const latest = await fetchAllFormResponses(cfg.formResponsesUrl, token, { fetchImpl });
  const history = await fetchAllFormResponses(formResponsesHistoryUrl(cfg.formResponsesUrl), token, { fetchImpl });
  return mergeFormResponseLists(latest, history);
}

/** #12504: rascunhos com os mesmos endpoint e token das respostas. Lança em qualquer falha. */
export async function fetchFormDraftsReal(cfg: FollowupConfig, fetchImpl: typeof fetch = fetch): Promise<FormDraft[]> {
  const token = process.env[cfg.formResponsesTokenEnv];
  if (!cfg.formResponsesUrl || !token) throw new Error(`endpoint de respostas ou ${cfg.formResponsesTokenEnv} ausente`);
  return fetchAllFormDrafts(cfg.formResponsesUrl, token, { fetchImpl });
}

/**
 * `--status` (#10605 v3): só leitura, sem Kit. Respostas por versão e o tempo
 * de preenchimento. #12504: com os rascunhos (`drafts`), também o abandono —
 * quantos começaram e não enviaram, e em que pergunta pararam (a última
 * respondida). `drafts` como string = a leitura falhou (o motivo aparece no
 * relatório, o resto sai normal).
 */
export function formStatusReport(responses: readonly FormResponse[], drafts?: readonly FormDraft[] | string): Record<string, unknown> {
  const sum = summarizeFormResponses(responses);
  const min = (sec: number | null) => (sec == null ? null : Math.round((sec / 60) * 10) / 10);
  const out: Record<string, unknown> = {
    mode: "status",
    respondentes: Object.values(sum.by_version).reduce((a, b) => a + b, 0),
    envios: sum.submissions,
    por_versao: sum.by_version,
    tempo_de_preenchimento: { respostas_com_tempo: sum.with_duration, mediana_s: sum.median_s, p75_s: sum.p75_s, mediana_min: min(sum.median_s), p75_min: min(sum.p75_s) },
  };
  if (typeof drafts === "string") out.abandono = { erro: drafts };
  else if (drafts) out.abandono = summarizeFormDrafts(unsentFormDrafts(drafts, responses));
  return out;
}

export interface TagRespondentsDeps {
  findTagId(name: string): Promise<number | null>;
  fetchFormResponses(): Promise<FormResponseRecord[]>;
  /** Assinante pelo e-mail (`null` = não existe no Kit). Pode lançar. */
  lookupByEmail(email: string): Promise<{ id: number; state: string | null } | null>;
  /** Estado atual do assinante (`GET /subscribers/{id}`). Pode lançar. */
  getState(kitId: number): Promise<string | null>;
  /** Ids das tags do assinante (`GET /subscribers/{id}/tags`, sem o atraso da listagem por tag). Pode lançar. */
  listSubscriberTagIds(kitId: number): Promise<number[]>;
  tag(tagId: number, kitId: number): Promise<void>;
}

/**
 * `--tag-respondents` (#10605, para a #12495). Dry-run por padrão: só
 * planeja. Tag inexistente: `tag_ausente`, sai 2, nada lido nem gravado além
 * da busca da tag. Cada respondente vira um id Kit (store, ou leitura por
 * e-mail em try/catch: falha = `lookup_falhou`, segue com os outros); a
 * comparação é por id. Fora de `active` no Kit fica em `nao_ativo` (não
 * recebe a tag). Quem já tem a tag sai pela leitura das tags DO ASSINANTE
 * (`GET /subscribers/{id}/tags`): a listagem por tag
 * (`GET /tags/{id}/subscribers`) atrasa uns 180 s (armadilha 5 de
 * `kit-client.ts`). Com `apply`, aplica a tag e confirma pessoa a pessoa pela
 * mesma leitura; leitura que falha = `nao_confirmados` (ainda). Exit 1 quando
 * alguma leitura falhou, alguma marcação falhou ou não se confirmou. Sem
 * assinante no Kit e fora de `active` só são contados (nada a fazer).
 */
export async function runTagRespondents(
  people: Readonly<Record<string, FollowupBlock["people"][string]>>,
  apply: boolean,
  deps: TagRespondentsDeps,
): Promise<{ code: 0 | 1 | 2; report: Record<string, unknown> }> {
  const tagId = await deps.findTagId(FORM_RESPONDENT_TAG);
  if (tagId == null) {
    return {
      code: 2,
      report: {
        mode: "tag-respondents",
        error: "tag_ausente",
        detalhe: `a tag "${FORM_RESPONDENT_TAG}" não existe no Kit e este comando não a cria. Crie no Kit (Grow > Subscribers > Tags > "Create a tag", nome exato "${FORM_RESPONDENT_TAG}", ou a tool create_tag do conector do Kit) e rode de novo.`,
      },
    };
  }
  const ids = resolveRespondentIds(await deps.fetchFormResponses(), people);
  const err = (e: unknown) => redactEmails((e as Error).message);
  let lookupFalhou = 0;
  let semAssinante = 0;
  let naoAtivo = 0;
  let alreadyTagged = 0;
  const candidates = new Map<number, string | null>(); // id → estado (null = ainda não lido)
  for (const r of ids.resolved) candidates.set(r.kit_subscriber_id, null);
  for (const email of ids.unresolved) {
    try {
      const s = await deps.lookupByEmail(email);
      if (s == null) semAssinante++;
      else if (!candidates.has(s.id) || candidates.get(s.id) == null) candidates.set(s.id, s.state ?? "");
    } catch (e) {
      lookupFalhou++;
      process.stderr.write(`${LOG} leitura por e-mail falhou: ${err(e)}\n`);
    }
  }
  const toTag: number[] = [];
  for (const [id, known] of candidates) {
    try {
      const state = known ?? (await deps.getState(id));
      if (state !== "active") {
        naoAtivo++;
        continue;
      }
      if ((await deps.listSubscriberTagIds(id)).includes(tagId)) alreadyTagged++;
      else toTag.push(id);
    } catch (e) {
      lookupFalhou++;
      process.stderr.write(`${LOG} leitura de ${id} falhou: ${err(e)}\n`);
    }
  }
  const report: Record<string, unknown> = {
    mode: apply ? "tag-respondents --apply" : "tag-respondents (dry-run)",
    tag: FORM_RESPONDENT_TAG,
    respondentes: ids.respondents,
    ja_com_tag: alreadyTagged,
    a_marcar: toTag.length,
    nao_ativo: naoAtivo,
    sem_assinante_no_kit: semAssinante,
    lookup_falhou: lookupFalhou,
  };
  if (!apply) return { code: lookupFalhou > 0 ? 1 : 0, report };
  let falhas = 0;
  let confirmados = 0;
  let naoConfirmados = 0;
  for (const id of toTag) {
    try {
      await deps.tag(tagId, id);
    } catch (e) {
      falhas++;
      process.stderr.write(`${LOG} tag em ${id} falhou: ${err(e)}\n`);
      continue;
    }
    try {
      if ((await deps.listSubscriberTagIds(id)).includes(tagId)) confirmados++;
      else naoConfirmados++;
    } catch (e) {
      naoConfirmados++;
      process.stderr.write(`${LOG} releitura das tags de ${id} falhou (ainda não confirmado): ${err(e)}\n`);
    }
  }
  Object.assign(report, { marcados_confirmados: confirmados, nao_confirmados: naoConfirmados, falhas });
  return { code: falhas === 0 && naoConfirmados === 0 && lookupFalhou === 0 ? 0 : 1, report };
}

/** Pessoas do store para o `--tag-respondents`: store ausente ou corrompido sai 2 (nunca `{}`). */
export function loadPeopleForTagging(storePath: string): FollowupBlock["people"] {
  if (!existsSync(storePath)) {
    process.stderr.write(`${LOG} store "${storePath}" não existe — sem ele quem respondeu com e-mail antigo não casa; recusando.\n`);
    throw new CliExit(2);
  }
  try {
    return readStoreOrThrow(storePath, "marcar quem respondeu").followup!.people;
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    throw new CliExit(2);
  }
}

/** Piso do registro: eram 633 em 27/12/2026, e a Beehiiv não recebe mais ninguém. */
const ORIGINAL_SIGNUPS_MIN_ROWS = 500;

/**
 * #12569: 1º evento da Beehiiv (a plataforma anterior) por id Kit. O registro não
 * tem linha de cadastro da Beehiiv; o 1º envio recebido fica a até 7 dias da
 * data de cadastro do backup em 97% dos casos (medido em 27/12/2026). Banco
 * ausente, ilegível ou com menos de `minRows` pessoas lança: com o registro pela
 * metade a base antiga passaria por recente. Só leitura: o helper comum criaria
 * um banco vazio em `data/` quando o arquivo falta.
 */
export function readOriginalSignups(dbPath: string = DEFAULT_DB_PATH, minRows: number = ORIGINAL_SIGNUPS_MIN_ROWS): Map<number, string> {
  if (!existsSync(dbPath)) throw new Error("diaria-subscribers.db não existe");
  // Import tardio: `node:sqlite` no topo quebraria o módulo num Node sem o builtin (#4823).
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT a.external_id AS kit_id, MIN(e.ts) AS first_ts
           FROM identity_alias a
           JOIN event e ON e.subscriber_id = a.subscriber_id AND e.platform = 'beehiiv' AND e.ts GLOB '20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'
          WHERE a.platform = 'kit' AND a.external_id IS NOT NULL
          GROUP BY a.external_id`,
      )
      .all() as { kit_id: string; first_ts: string }[];
    if (rows.length < minRows) throw new Error(`registro com ${rows.length} assinante(s) anteriores ao Kit; esperados ao menos ${minRows}`);
    return new Map(rows.map((r) => [Number(r.kit_id), r.first_ts] as const));
  } finally {
    db.close();
  }
}

function buildRealDeps(kitCfg: KitConfig, cfg: FollowupConfig): FollowupRoundDeps {
  // #10633: `GET /account` memoizado por rodada (só o sucesso; ver `memoizeAccountId`).
  let accountIdMemo: (() => Promise<string>) | null = null;
  return {
    async listActiveSubscribers() {
      const subs = await listAllKitSubscribers(kitCfg, { status: "active" });
      return subs.map((s) => ({ kit_subscriber_id: s.id, email: s.email_address, cadastro_at: s.created_at ?? null }));
    },
    loadOriginalSignups: async () => readOriginalSignups(),
    async getSubscriber(kitId) {
      const s = await getSubscriberById(kitId, kitCfg);
      const nivel = s.fields?.[KIT_APOIO_NIVEL_FIELD_KEY];
      const sig = s.fields?.[FORM_SIG_KIT_FIELD];
      return {
        state: s.state ?? null,
        apoioNivel: typeof nivel === "string" ? nivel : "",
        email: s.email_address ?? null,
        formSig: typeof sig === "string" ? sig : null,
      };
    },
    // GET sem efeito colateral: o Worker só renderiza a página.
    probeFormLink: (url) => fetchFormProbe(url),
    async setFormSig(kitId, sig) {
      // #10657: o PATCH devolve o assinante; o valor relido prova que o
      // campo existe (o Kit descarta chave desconhecida com 2xx, #9663).
      const s = await updateSubscriberFields(kitId, { [FORM_SIG_KIT_FIELD]: sig }, kitCfg);
      // Sem `fields` na resposta: `unknown` faz o executor reler pelo GET singular.
      if (s.fields == null || typeof s.fields !== "object") return { kind: "unknown" };
      const stored = s.fields[FORM_SIG_KIT_FIELD];
      return typeof stored === "string" && stored !== "" ? { kind: "stored", value: stored } : { kind: "absent" };
    },
    async listEnvioBrevoEmails() {
      // Tag ausente lança (trava a rodada): um rename no painel do Kit não pode
      // virar "ninguém foi movido" e mandar pedido pra quem está na Brevo.
      const tagId = await findTagIdByName(KIT_ENVIO_BREVO_TAG_NAME, kitCfg);
      if (tagId == null) throw new Error(`tag ${KIT_ENVIO_BREVO_TAG_NAME} não existe no Kit`);
      return listAllTagSubscriberEmails(tagId, kitCfg);
    },
    // #12509: `fetchFormResponsesReal` segue as páginas (`next_cursor`) até a última.
    fetchFormResponses: () => fetchFormResponsesReal(cfg),
    fetchFormDrafts: () => fetchFormDraftsReal(cfg),
    async runLot(lot, content, hooks) {
      // Import tardio: o executor da escada carrega o resto do transporte Kit.
      const { runProductionKitLot, buildPilotKitDeps, productionOrphanAlert } = await import("./onboarding-kit-transport-run.ts");
      const kitIdBySubscription = Object.fromEntries(lot.recipient_subscription_ids.map((id) => [id, Number(id)]));
      await runProductionKitLot(buildPilotKitDeps(kitCfg), lot, {
        alert: productionOrphanAlert(),
        kitIdBySubscription,
        subject: content.subject,
        content: content.body,
        previewText: content.previewText,
        sendAtFn: () => new Date(Date.now() + 5 * 60_000).toISOString(),
        // #16168: grava o lote assim que o Kit devolve o id (mesmo hook da escada, #16159).
        ...(hooks?.afterCreate ? { afterCreate: (l: KitBroadcastLot) => hooks.afterCreate!(l as FollowupLot) } : {}),
      });
    },
    getBroadcast: (id) => getBroadcast(id, kitCfg),
    deleteBroadcast: (id) => deleteBroadcast(id, kitCfg),
    notify: (finding, nd) => notifyEditor(finding, { cwd: ROOT, ...nd }),
    // #10676: espaçamento/cooldown reais das leituras singulares (#10616).
    sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
    isTransientLookupError: isKitTransientError,
    async getAccountId() {
      if (!accountIdMemo) {
        const { memoizeAccountId, fetchKitAccountId } = await import("./onboarding-kit-transport-run.ts");
        accountIdMemo = memoizeAccountId(() => fetchKitAccountId(kitCfg));
      }
      return accountIdMemo();
    },
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  loadProjectEnv(args.envRoot);
  const configPathAbs = args.configPath ?? resolve(ROOT, "platform.config.json");
  const rawCfg = JSON.parse(readFileSync(configPathAbs, "utf8")) as {
    onboarding?: { store_path?: string; snippets_dir?: string; followup?: FollowupConfigRaw };
  };
  const cfg = resolveFollowupConfig(rawCfg.onboarding?.followup, (m) => process.stderr.write(`${LOG} ⚠ ${m}\n`));
  const snippetsDirAbs = resolve(ROOT, args.snippetsDir ?? rawCfg.onboarding?.snippets_dir ?? "data/snippets");

  if (args.initSnippets) {
    // JSON: `written` = caminhos gravados (criados, ou modelo vazio trocado pelo
    // rascunho); `skipped` = {path, reason} dos que ficaram como estavam.
    // (Antes do #10605 a chave única era `created`.)
    const { written, skipped } = initFollowupSnippets(snippetsDirAbs);
    console.log(JSON.stringify({ mode: "init-snippets", written, skipped }));
    return;
  }
  if (args.status) {
    const responses = await fetchFormResponsesReal(cfg);
    let drafts: FormDraft[] | string;
    try {
      drafts = await fetchFormDraftsReal(cfg);
    } catch (e) {
      drafts = `rascunhos ilegíveis: ${redactEmails((e as Error).message)}`;
    }
    console.log(JSON.stringify(formStatusReport(responses, drafts), null, 2));
    return;
  }
  if (args.tagRespondents) {
    const kitResult = resolveKitConfig();
    if (!kitResult.ok) {
      process.stderr.write(`${LOG} config Kit: ${kitResult.reason}\n`);
      throw new CliExit(2);
    }
    const kitCfg = kitResult.config;
    const storePathT = args.storePath ?? resolve(ROOT, rawCfg.onboarding?.store_path ?? DEFAULT_STORE_PATH);
    const people = loadPeopleForTagging(storePathT);
    const out = await runTagRespondents(people, args.apply, {
      findTagId: (name) => findTagIdByName(name, kitCfg),
      fetchFormResponses: () => fetchFormResponsesReal(cfg),
      async lookupByEmail(email) {
        const s = await getKitSubscriberByEmail(email, kitCfg);
        return s ? { id: s.id, state: s.state ?? null } : null;
      },
      getState: async (id) => (await getSubscriberById(id, kitCfg)).state ?? null,
      listSubscriberTagIds: async (id) => (await listSubscriberTags(id, kitCfg)).map((t) => t.id),
      tag: (tagId, kitId) => tagSubscriber(tagId, kitId, kitCfg),
    });
    console.log(JSON.stringify(out.report, null, 2));
    if (out.code !== 0) throw new CliExit(out.code);
    return;
  }
  if (!cfg.enabled) {
    const msg = "onboarding.followup.enabled não é true — sequências de apoio/formulário desligadas";
    if (args.skipIfDisabled || !args.send) {
      console.log(JSON.stringify({ mode: "skip", reason: msg }));
      return;
    }
    process.stderr.write(`${LOG} ${msg}; recusando --send.\n`);
    throw new CliExit(2);
  }
  const storePath = args.storePath ?? resolve(ROOT, rawCfg.onboarding?.store_path ?? DEFAULT_STORE_PATH);
  const snippets = loadFollowupSnippets(snippetsDirAbs);
  const reminderDraftSnippets = loadReminderDraftSnippets(snippetsDirAbs);

  const record = (run: FollowupRunRecord) => {
    if (!args.send) return;
    try {
      stampFollowupRun(storePath, run);
    } catch (e) {
      process.stderr.write(`${LOG} falha ao registrar a rodada: ${(e as Error).message}\n`);
      process.exitCode = 1;
    }
  };
  const abortRun = (reason: string): never => {
    record({ at: new Date().toISOString(), apoio_blocked: null, form_blocked: null, lots_created: 0, lots_failed: 0, over_cap: 0, lookups_failed: 0, counts: {}, aborted: true, error: reason });
    process.stderr.write(`${LOG} ${reason}\n`);
    // #9911: CliExit em vez de process.exit — o script usa fetch, e no
    // Windows process.exit depois de fetch sai 127. Chamado fora do try/catch
    // de runFollowupRound, então nada engole a exceção até o runCli.
    throw new CliExit(2);
  };

  const apoioGate = apoioContentGate(snippets);
  // Cru: a normalização (trim + tamanho mínimo) é do `formContentGate`/`checkLinkSecret`.
  const formLinkSecret = process.env[ONBOARDING_FORM_LINK_SECRET_ENV] ?? null;
  const formGate = formContentGate(snippets, cfg, formLinkSecret);
  // #12495: o link dos resultados é independente dos dois (só com eles publicados).
  const resultsLive = cfg.results != null && !formResultsContentGate(snippets, cfg).blocked;
  // Travado por todos os lados: nem precisa de credencial do Kit.
  let deps: FollowupRoundDeps;
  if (apoioGate.blocked && formGate.blocked && !resultsLive) {
    deps = {
      listActiveSubscribers: () => Promise.reject(new Error("não chamado")),
      getSubscriber: () => Promise.reject(new Error("não chamado")),
      listEnvioBrevoEmails: () => Promise.reject(new Error("não chamado")),
      fetchFormResponses: () => Promise.reject(new Error("não chamado")),
      runLot: () => Promise.reject(new Error("não chamado")),
    };
  } else {
    const backend = resolveNewsletterSubscriberBackend(configPathAbs);
    if (backend !== "kit") abortRun(`backend de assinante "${backend}", não "kit"`);
    const kitResult = resolveKitConfig();
    if (!kitResult.ok) abortRun(`config Kit: ${kitResult.reason}`);
    deps = buildRealDeps((kitResult as { ok: true; config: KitConfig }).config, cfg);
  }

  let out: { run: FollowupRunRecord; lots: unknown[] };
  try {
    out = await runFollowupRound({ storePath, send: args.send, cfg, snippets, reminderDraftSnippets, formLinkSecret }, deps);
  } catch (e) {
    const msg = redactEmails((e as Error).message);
    record({ at: new Date().toISOString(), apoio_blocked: null, form_blocked: null, lots_created: 0, lots_failed: 0, over_cap: 0, lookups_failed: 0, counts: {}, aborted: true, error: msg });
    throw e;
  }
  record(out.run);
  console.log(JSON.stringify({ mode: args.send ? "SEND" : "dry-run", ...out.run, lots: out.lots }, null, 2));
  // #10661: excedente do teto sozinho sai 3 (`successExitCodes: [3]` na task);
  // nunca rebaixa um exit 1 já posto (ex.: falha ao registrar a rodada).
  const code = resolveFollowupExitCode(out.run);
  if (code !== 0 && (process.exitCode ?? 0) === 0) process.exitCode = code;
  else if (code === 1) process.exitCode = 1;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "onboarding-followup-run.ts", ["send", "apply", "init-snippets"])) process.exitCode = 2; // #17730 (sem process.exit: #9911)
else if (isMainModule(import.meta.url)) {
  void runCli(main, {
    onError: (e) => process.stderr.write(`${LOG} erro: ${redactEmails((e as Error).message)}\n`),
  });
}
