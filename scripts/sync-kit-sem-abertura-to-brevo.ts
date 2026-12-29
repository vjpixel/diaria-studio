#!/usr/bin/env node
/**
 * scripts/sync-kit-sem-abertura-to-brevo.ts (#10437)
 *
 * Move pra Brevo (lista `brevo_diaria.list_id`) quem está `active` no Kit e
 * recebeu `min_mature_sends` edições da diária sem abrir nem clicar. Saída do
 * Kit por TAG de exclusão `envio-brevo`, nunca descadastro (decisão do editor,
 * 19/10/2026; armadilha 4 da issue: descadastro no Kit não tem volta, e a
 * promoção de volta travaria). Critério e exclusões:
 * `scripts/lib/kit-sem-abertura.ts`.
 *
 * ## Duas flags (default do código: desligadas; LIGADAS no
 * `platform.config.json` desde 19/10/2026, PR #10532 — #10537)
 *
 * - `brevo_diaria.kit_sem_abertura.enabled` — liga ESTE script. Desligada ⇒
 *   sai 0 sem nenhuma chamada de rede (e `brevo-diaria-run.ts` nem o invoca).
 * - `kit.diaria_exclusion_segment.enabled` — troca o `subscriber_filter` do
 *   broadcast da diária pra o segmento "ativos sem a tag". Este script EXIGE
 *   as duas pra mover alguém: tag sem o segmento no envio é edição em dobro
 *   pra todo movido, todo dia. Com a 1ª ligada e a 2ª não, só faz dry-run. A
 *   config do segmento é lida pelo MESMO parser do publish/schedule
 *   (`parseDiariaExclusionSegment`): `segment_id` inválido não move ninguém.
 *
 * ## Ordem por contato (corpo da issue)
 *
 * 1. Ingere na lista com o atributo `ORIGEM_DIARIA = kit_sem_abertura`
 *    (intro própria na Brevo, decisão do editor de 19/10) e RELÊ: lista E
 *    atributo precisam conferir.
 * 2. Aplica a tag `envio-brevo` no Kit e relê (`listSubscriberTags`, a
 *    direção sem atraso de propagação).
 * 3. Upsert no store com origem própria `kit-sem-abertura:{id}` (armadilha 5:
 *    o Passo 1 de `evaluate-brevo-diaria.ts` tira da Brevo todo `kit:` ativo
 *    no Kit; estes continuam ativos lá de propósito).
 * 4. Uma linha em `data/brevo-diaria/kit-sem-abertura-log.jsonl`.
 *
 * ## O que o código garante (nunca uma pessoa sem canal)
 *
 * - Falha no passo 1 ⇒ nada tocado no Kit; a próxima rodada seleciona de novo.
 * - Falha no passo 2 (a tag pode ou não ter pegado) ⇒ o store é gravado
 *   MESMO ASSIM, com `kit_tag_pending: true`. Sem isso o contato com a tag
 *   aplicada ficaria fora do store: o seletor o exclui por ter a tag, e o guard
 *   #6485 o tira da Brevo por estar `active` no Kit, sem canal pra sempre. Com
 *   o marcador, o guard o isenta, o seletor o pula, e cada rodada retenta a
 *   tag até a releitura confirmar. Até lá ele pode receber em dobro (visível,
 *   reversível).
 * - Falha no passo 3 (escrita do store) ⇒ contada como falha; o contato tem a
 *   tag e não está no store. A rodada seguinte o encontra como ÓRFÃO
 *   ("tem a tag `envio-brevo` e não está no store"), re-ingere (idempotente) e
 *   grava o store — nunca o exclui em silêncio.
 * - O store é gravado a cada contato, então uma queda no meio não perde quem
 *   já foi movido.
 * - #16442: blacklisted por pedido da própria pessoa, sem inscrição confirmada
 *   no Kit depois, é descadastrado no Kit em vez de ficar ou voltar pra lá.
 * - Órfão já `emailBlacklisted` na Brevo (#10557) não é re-ingerido: a tag
 *   `envio-brevo` é removida no Kit (com releitura) e ele volta a receber por
 *   lá. O par no `evaluate-brevo-diaria.ts` (Passo 0) desfaz do mesmo jeito a
 *   movimentação de quem entrou no store já bloqueado na Brevo.
 *
 * ## Onda
 *
 * Cadastros novos (até `new_signup_window_days`, default 30) entram antes do
 * backlog, mas só se couberem na cota da CONTA Brevo no dia do ENVIO
 * (`checkNewSignupsFitAccountQuota`): não cabendo, o Passo 3c inteiro aborta
 * sem mover ninguém. O backlog entra limitado pela fila (`daily_send_cap`) e
 * pela mesma cota. Circuit breaker pausado zera a rodada. `--max-add N`
 * limita a rodada inteira deste passo (novos inclusive). Contato do backlog
 * pulado na confirmação (blacklisted na Brevo, apoiador pelo GET singular)
 * cede a vaga ao próximo da fila (#10664) — senão os mais antigos pulados
 * ocupariam as mesmas vagas toda rodada e o backlog pararia.
 *
 * Sem MillionVerifier: são contatos que confirmaram o double opt-in (mesmo
 * raciocínio do #5807).
 *
 * ## Uso
 *
 *   npx tsx scripts/sync-kit-sem-abertura-to-brevo.ts            # dry-run
 *   npx tsx scripts/sync-kit-sem-abertura-to-brevo.ts --push     # exige as 2 flags
 *   npx tsx scripts/sync-kit-sem-abertura-to-brevo.ts --push --max-add 5
 *   npx tsx scripts/sync-kit-sem-abertura-to-brevo.ts --send-day 2026-10-21   # dia UTC do envio (default: amanhã em BRT)
 *
 * Exit: 0 ok/desligado; 1 falha em algum contato (os demais seguem), ou cota
 * da conta sem espaço pros cadastros novos; 2 precondição (config, chave,
 * store ausente, tag `envio-brevo` inexistente, registro de broadcasts
 * ilegível).
 */
import { assertNotForgotten, loadForgetGuard, type ForgetGuard } from "./lib/lgpd-forget-ledger.ts";
import { maskForLog } from "./lib/shared/email-mask.ts";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, isMainModule, getIntArg, getStringArg, refuseDryRun } from "./lib/cli-args.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { listSubscribers, KitApiError } from "./lib/kit-client.ts";
import { getSubscriberById } from "./lib/kit-subscribers.ts";
import { findTagIdByName, tagSubscriber, untagSubscriber, listSubscriberTags } from "./lib/kit-broadcasts.ts";
import { brevoPost, brevoGet } from "./lib/brevo-client.ts";
import { readRolloutGuardrailState } from "./lib/brevo-diaria-guardrail.ts";
import {
  readStore,
  writeStore,
  upsertIngested,
  normalizeEmail,
  DEFAULT_STORE_PATH,
  type BrevoDiariaStore,
} from "./lib/brevo-diaria-store.ts";
import { computeCurrentActiveCount, assertStoreFileGuard } from "./sync-pending-to-brevo.ts";
import { buildOrigin, ORIGIN_PREFIX } from "./lib/shared/brevo-diaria-origin.ts";
import { EDITOR_SEED_EMAILS } from "./lib/editor-copy.ts";
import { fetchAccountQuotaSnapshot, resolveAccountDailyLimit } from "./lib/brevo-account-quota.ts";
import { appendFileWithRetry } from "./lib/source-runs.ts";
import { editionsRoot } from "./lib/edition-paths.ts";
import { enumerateEditionDirs } from "./lib/find-current-edition.ts";
import { createRequestPacer, fetchAudience, kitDiariaPublishedPath, newsletterKitPublishedPath } from "./kit-provider-split.ts";
import { parseDiariaExclusionSegment, KIT_ENVIO_BREVO_TAG_NAME, type DiariaExclusionSegmentConfig } from "./lib/kit-diaria-audience.ts";
import { KIT_APOIO_NIVEL_FIELD_KEY } from "./lib/apoio-segments-canonical-kit.ts";
import {
  avisoApoiosIndisponiveis,
  loadApoiadoresAtivos,
  motivoProtecaoApoio,
  type ProtecaoApoio,
} from "./lib/apoiador-ativo.ts"; // #16244
import {
  BREVO_ORIGEM_ATTRIBUTE,
  BREVO_ORIGEM_KIT_SEM_ABERTURA,
  DEFAULT_KIT_SEM_ABERTURA_LOG_PATH,
  buildEngagementIndex,
  checkNewSignupsFitAccountQuota,
  classifyDiariaBroadcasts,
  computeBacklogSlots,
  dedupeBroadcastRecords,
  diariaSendDayUtc,
  formatKitSemAberturaLogLine,
  isKitSemAberturaEnabled,
  KIT_SEM_ABERTURA_MAX_BACKLOG_REPLACEMENTS,
  parseDiariaBroadcastState,
  parseKitSemAberturaNumbers,
  partitionIndexedEngagement,
  planKitSemAberturaWave,
  selectKitSemAbertura,
  type BroadcastEngagement,
  type DiariaBroadcastRecord,
  type KitActiveCandidate,
  type KitSemAberturaConfig,
  type KitSemAberturaLogEntry,
} from "./lib/kit-sem-abertura.ts";
import {
  DEFAULT_KIT_ENGAGEMENT_CACHE_PATH,
  extendKitEngagementCache,
  mergeEngagementIndexes,
  planKitEngagementFetch,
  type KitEngagementCache,
} from "./lib/kit-engagement-cache.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { conferirInscricaoAposSaida, kitActivationsFromStore, kitCancellationsFromStore, MAX_KIT_UNSUBSCRIBES_PER_RUN, capExceededMessage, parseMaxUnsubs, parseOnlyIds, selectExits, onlyIdsMessage, retidosMessage, retencaoStore, type RetencaoStore, type RegistrarAmbiguo, type AmbiguidadeMotivo } from "./lib/reinscricao-apos-saida.ts"; // #16442
import { registrarEAvisarAmbiguo } from "./lib/reinscricao-ambigua-alarm.ts"; // #16998
import { blacklistHasExplanation, fetchBrevoContactState, unsubscribeKitSemAbertura } from "./evaluate-brevo-diaria.ts";
import { logEvent } from "./lib/run-log.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export { DEFAULT_KIT_SEM_ABERTURA_LOG_PATH };
/** #10701 — `message` da entrada do run-log quando o teto de reposições é atingido. */
export const KIT_SEM_ABERTURA_CAP_HIT_RUN_LOG_MESSAGE = "kit_sem_abertura_backlog_replacement_cap_hit";
const DEFAULT_QUEUE_CAP = 300;

export interface KitSemAberturaPlatformConfig {
  brevo_diaria?: {
    api_key_env: string;
    list_id: number | null;
    daily_send_cap?: number;
    account_daily_limit?: number;
    kit_sem_abertura?: KitSemAberturaConfig;
  };
  kit?: { diaria_exclusion_segment?: DiariaExclusionSegmentConfig };
}

/** Tudo que toca rede/disco — injetável em teste. */
export interface KitSemAberturaDeps {
  nowMs: number;
  log: (msg: string) => void;
  /** Lança se algum arquivo do registro estiver ilegível (o Passo 3c aborta). */
  readRegistry: () => DiariaBroadcastRecord[];
  listKitActive: () => Promise<KitActiveCandidate[]>;
  fetchEngagement: (broadcastId: number) => Promise<BroadcastEngagement>;
  /**
   * Cache do engajamento de broadcasts com >= 7 dias (#10514,
   * `lib/kit-engagement-cache.ts`). Ausente ⇒ relê todo o registro (como
   * antes). `read` devolve o JSON cru ou `null`; erro em `read`/`write` é
   * fail-soft (aviso + releitura completa).
   */
  engagementCache?: { read: () => unknown; write: (cache: KitEngagementCache) => void };
  findEnvioBrevoTagId: () => Promise<number | null>;
  readStore: () => BrevoDiariaStore;
  writeStore: (store: BrevoDiariaStore) => void;
  rolloutPaused: () => boolean;
  /** Consumo transacional no dia UTC do ENVIO; `null` = não lido (falha). */
  transactionalOnSendDay: (sendDay: string) => Promise<number | null>;
  /**
   * `apoio_nivel` pelo GET SINGULAR do assinante (a listagem serve `fields`
   * defasado). `null`/vazio = não é apoiador. Lança se a leitura falhar.
   */
  getApoioNivel: (subscriberId: number) => Promise<string | null>;
  /** #16499 — registro de exclusão (LGPD); ausente ⇒ o de `data/lgpd/`. Lança se ilegível. */
  forgetGuard?: () => ForgetGuard;
  /** #16244 — apoiadores que este passo não move (produção sempre passa). */
  apoiadores: () => ProtecaoApoio;
  /**
   * #10536 — o e-mail já está `emailBlacklisted` na conta Brevo da diária?
   * 404 (contato inexistente) = `false`. Lança se a leitura falhar (o contato
   * é adiado, nunca movido às cegas).
   */
  isBrevoBlacklisted: (email: string) => Promise<boolean>;
  /**
   * #16442 — só chamado pra quem está blacklisted: a PESSOA se descadastrou ou
   * marcou spam na Brevo e não confirmou a inscrição no Kit depois? Lança se
   * não der pra saber (nada é decidido nesta rodada). texto = sem como
   * decidir: nada é escrito no contato.
   */
  optOutStands: (email: string, subscriberId: number) => Promise<OptOutVerdict>;
  /** #16442 — descadastra no Kit (irreversível) e relê; lança sem confirmação. */
  unsubscribeKit: (subscriberId: number) => Promise<void>;
  /** #16442 — lista local de quem ficou sem decisão. */
  registrarAmbiguo?: RegistrarAmbiguo;
  /** #17284 — quem ficou fora de uma liberação por lista. */
  retencao?: RetencaoStore;
  ingestBrevo: (email: string) => Promise<void>;
  tagKit: (tagId: number, subscriberId: number) => Promise<void>;
  /**
   * #10557 — remove a tag do assinante no Kit e RELÊ (`listSubscriberTags`):
   * lança se a releitura ainda mostrar a tag (o 2xx do DELETE não é prova).
   * Tag já ausente (404 no DELETE) conta como removida se a releitura
   * confirmar.
   */
  untagKit: (tagId: number, subscriberId: number) => Promise<void>;
  appendLog: (line: string) => void;
  /**
   * #10701 — teto de reposições do backlog por rodada. Ausente ⇒
   * `KIT_SEM_ABERTURA_MAX_BACKLOG_REPLACEMENTS`; injetável pra testar o caso
   * em que o teto é atingido sem montar mil contatos.
   */
  maxBacklogReplacements?: number;
  /**
   * #10701 — registro DURÁVEL do teto atingido (`data/run-log.jsonl`, warn
   * `kit_sem_abertura_backlog_replacement_cap_hit`). O aviso antes ia só pro
   * stderr, e a condição de "registrar os pulados" (2ª opção da #10664) não
   * tinha onde ser conferida depois. Ausente ⇒ só o aviso no log. Chamado só
   * com `--push` (dry-run não é rodada real). Erro é fail-soft.
   */
  recordBacklogReplacementCapHit?: (details: { maxReplacements: number; replacements: number; deferred: number; skippedBlacklisted: number }) => void;
}

export interface KitSemAberturaRunResult {
  code: 0 | 1 | 2;
  disabled?: boolean;
  dryRun: boolean;
  selected: number;
  moved: number;
  failed: number;
  deferred: number;
  /** Órfãos reconciliados (tag `envio-brevo` sem store) + tags pendentes confirmadas. */
  reconciled?: number;
  /** #10536 — selecionados que já estavam `emailBlacklisted` na Brevo: ficam no Kit. */
  skippedBlacklisted?: number;
  /** #16499 — ativos no Kit que pediram exclusão (LGPD): fora da rodada antes da seleção, não são falha. */
  skippedForgotten?: number;
  /**
   * #10557 — órfãos (tag `envio-brevo` sem store) já `emailBlacklisted` na
   * Brevo: em vez de re-ingeridos, tiveram a tag removida no Kit (releitura
   * confirmou) e voltam a receber a diária por lá. Nunca gravados no store.
   */
  orphansReturnedToKit?: number;
  /** #16442 — pedido de saída na Brevo sem inscrição posterior: descadastrados no Kit (dry-run: seriam). */
  optedOutExited?: number;
  /** #16442 — pulados: o store não diz se houve reinscrição depois da saída. */
  optOutAmbiguous?: number;
  /**
   * #10701 — o teto de reposições do backlog (`KIT_SEM_ABERTURA_MAX_BACKLOG_REPLACEMENTS`)
   * foi atingido: vagas ficaram vazias com gente ainda na fila. Se aparecer em
   * produção, é o gatilho pra registrar os pulados (2ª opção da #10664).
   */
  backlogReplacementCapHit?: boolean;
  summary: string;
}

/** Pura — id do subscriber Kit de uma origem `kit-sem-abertura:`; `null` se malformada. */
function kitIdFromOrigin(origin: string): number | null {
  const raw = origin.slice(ORIGIN_PREFIX.KIT_SEM_ABERTURA.length);
  return /^[0-9]+$/.test(raw) && Number(raw) > 0 ? Number(raw) : null;
}

/**
 * Pura o bastante pra teste (todo I/O em `deps`). Ver docstring do módulo pra
 * ordem, garantias e flags.
 */
export async function runKitSemAberturaSync(
  cfg: KitSemAberturaPlatformConfig,
  opts: { push: boolean; maxAdd?: number; sendDay?: string; maxUnsubs?: number; onlyIds?: ReadonlySet<number> },
  deps: KitSemAberturaDeps,
): Promise<KitSemAberturaRunResult> {
  const { log } = deps;
  const base: { selected: number; moved: number; failed: number; deferred: number; skippedForgotten?: number } = {
    selected: 0,
    moved: 0,
    failed: 0,
    deferred: 0,
  };
  const brevo = cfg.brevo_diaria;
  if (!isKitSemAberturaEnabled(brevo?.kit_sem_abertura)) {
    return { code: 0, disabled: true, dryRun: true, ...base, summary: "brevo_diaria.kit_sem_abertura.enabled = false — nada a fazer (#10437)." };
  }
  if (!brevo || brevo.list_id == null) {
    return { code: 2, dryRun: true, ...base, summary: "brevo_diaria.list_id não configurado." };
  }
  const listId = brevo.list_id;
  const numbers = parseKitSemAberturaNumbers(brevo.kit_sem_abertura);
  if (!numbers.ok) return { code: 2, dryRun: true, ...base, summary: numbers.reason };
  const segment = parseDiariaExclusionSegment(cfg.kit?.diaria_exclusion_segment);
  if ("error" in segment) {
    return { code: 2, dryRun: true, ...base, summary: `${segment.error} Ninguém é movido com a config do segmento inválida.` };
  }
  let push = opts.push;
  if (push && !segment.enabled) {
    log(
      "AVISO: kit.diaria_exclusion_segment.enabled = false — sem o segmento no broadcast do Kit, todo movido " +
        "receberia a edição em dobro. Rodando em dry-run (#10437).",
    );
    push = false;
  }

  let records: DiariaBroadcastRecord[];
  try {
    records = deps.readRegistry();
  } catch (e) {
    return {
      code: 2,
      dryRun: !push,
      ...base,
      summary:
        `registro de broadcasts da diária com lacuna (${(e as Error).message}) — abortando o Passo 3c: o broadcast ` +
        "que falta poderia ter a abertura que tira alguém da seleção.",
    };
  }
  const { sentIds, matureIds } = classifyDiariaBroadcasts(records, deps.nowMs);
  log(`registro da diária: ${records.length} broadcast(s), ${sentIds.length} enviado(s), ${matureIds.length} maduro(s) (>=48h).`);

  let forgetGuard: ForgetGuard;
  try {
    forgetGuard = (deps.forgetGuard ?? loadForgetGuard)();
  } catch (e) {
    return { code: 2, dryRun: !push, ...base, summary: `registro de exclusões (LGPD) ilegível (${(e as Error).message}) — ninguém movido.` };
  }
  const store = deps.readStore();
  const listed = await deps.listKitActive();
  // #16499: fora antes de órfãos e seleção; a recusa na ingestão contaria como falha todo dia.
  const actives = listed.filter((a) => !forgetGuard.isForgotten(a.email));
  const skippedForgotten = listed.length - actives.length;
  if (skippedForgotten > 0) {
    base.skippedForgotten = skippedForgotten;
    log(`${skippedForgotten} pulado(s) por LGPD.`);
  }
  const nowIso = new Date(deps.nowMs).toISOString();
  let current = store;
  let failed = 0;
  let reconciled = 0;
  let storeWriteFailed = false;
  const persist = (s: BrevoDiariaStore, email: string): boolean => {
    try {
      deps.writeStore(s);
      storeWriteFailed = false;
      return true;
    } catch (e) {
      storeWriteFailed = true;
      log(
        `FALHA ao gravar o store depois de mover ${email} (${(e as Error).message}) — a próxima rodada o reconcilia ` +
          `como órfão (tag ${KIT_ENVIO_BREVO_TAG_NAME} sem store).`,
      );
      return false;
    }
  };
  const appendLogSafe = (entry: KitSemAberturaLogEntry) => {
    try {
      deps.appendLog(formatKitSemAberturaLogLine(entry));
    } catch (e) {
      log(`aviso: falha ao gravar o log de ${entry.email} (${(e as Error).message}).`);
    }
  };

  let tagId: number | null | undefined;
  const resolveTag = async (): Promise<number | null> => {
    if (tagId === undefined) tagId = await deps.findEnvioBrevoTagId();
    return tagId;
  };

  // ── reconciliação: órfãos e tags pendentes (antes de qualquer seleção) ──
  const storeEmails = new Set(store.contacts.map((c) => normalizeEmail(c.email)));
  const orphans = actives.filter((a) => a.tagNames.includes(KIT_ENVIO_BREVO_TAG_NAME) && !storeEmails.has(normalizeEmail(a.email)));
  const pending = store.contacts.filter(
    (c) => c.status === "in_brevo" && c.kit_tag_pending === true && c.beehiiv_subscription_id.startsWith(ORIGIN_PREFIX.KIT_SEM_ABERTURA),
  );
  if (orphans.length > 0) {
    log(`${orphans.length} órfão(s): tag ${KIT_ENVIO_BREVO_TAG_NAME} no Kit e fora do store — ${push ? "reconciliando" : "seriam reconciliados"}.`);
  }
  if (pending.length > 0) log(`${pending.length} contato(s) com a tag ${KIT_ENVIO_BREVO_TAG_NAME} pendente de confirmação.`);
  let orphansReturnedToKit = 0;
  let optedOutExited = 0;
  let optOutAmbiguous = 0;
  const skipAmbiguous = (id: number, motivo: AmbiguidadeMotivo) => {
    optOutAmbiguous++;
    if (push) deps.registrarAmbiguo?.(id, motivo);
  };
  // #16442 — saídas acumuladas: o teto é conferido sobre o total antes de escrever.
  const maxUnsubs = opts.maxUnsubs ?? MAX_KIT_UNSUBSCRIBES_PER_RUN;
  const pendingExits: { email: string; subscriberId: number }[] = [];
  let exitBlocked: string | undefined;
  let onlyIdsLogged = false;
  const flushExits = async (): Promise<void> => {
    const exits = pendingExits.splice(0);
    const { release, eligible, capExceeded, retidos, erroRetencao } = selectExits(exits, (x) => x.subscriberId, maxUnsubs, opts.onlyIds, { store: deps.retencao, push });
    // `finish` esvazia de novo a fila já vazia: repetir diria "0 liberado(s)".
    if (opts.onlyIds && (!onlyIdsLogged || exits.length > 0)) {
      onlyIdsLogged = true;
      log(onlyIdsMessage(exits.map((x) => x.subscriberId), opts.onlyIds, "only-ids", push));
    }
    if (retidos.length > 0) log(`warn: ${retidosMessage(retidos, "sync-kit-sem-abertura-to-brevo.ts")}`);
    if (erroRetencao) {
      exitBlocked = "retenção de descadastros indisponível, nenhum feito";
      log(`ERRO: ${erroRetencao}`);
      return;
    }
    if (capExceeded) {
      exitBlocked = `teto de ${maxUnsubs} descadastros excedido, nenhum feito`;
      log(`ERRO: ${capExceededMessage(eligible.map((x) => x.subscriberId), maxUnsubs, "sync-kit-sem-abertura-to-brevo.ts")}`);
      return;
    }
    for (const { email, subscriberId } of release) {
      if (push) {
        try {
          await deps.unsubscribeKit(subscriberId);
        } catch (e) {
          failed++;
          log(`FALHA: ${email} pediu pra sair na Brevo e o descadastro no Kit não foi confirmado (${(e as Error).message}) — retenta na próxima rodada (#16442).`);
          continue;
        }
        try {
          deps.appendLog(
            formatKitSemAberturaLogLine({
              ts: nowIso,
              event: "kit_unsubscribed",
              email: normalizeEmail(email),
              kit_subscriber_id: subscriberId,
              brevo_exit: "opt_out_before_move",
            }),
          );
        } catch (e) {
          log(`aviso: falha ao gravar o log de ${email} (${(e as Error).message}).`);
        }
      }
      optedOutExited++;
      log(`  ${email}: pediu pra sair na Brevo, sem inscrição posterior no Kit — ${push ? "descadastrado no Kit" : "seria descadastrado no Kit"} (#16442).`);
    }
  };
  // Todo retorno daqui em diante passa por aqui; `build` roda depois do flush.
  const finish = async (build: () => KitSemAberturaRunResult): Promise<KitSemAberturaRunResult> => {
    await flushExits();
    const r = build();
    if (!exitBlocked) return r;
    return { ...r, code: 2, summary: `${exitBlocked}. ${r.summary}` };
  };
  if (push) {
    for (const o of orphans) {
      // #10557 — órfão já `emailBlacklisted` na Brevo: re-ingerir o deixaria
      // `in_brevo` sem canal (a Brevo não envia, a tag o tira do segmento da
      // diária no Kit). Desfaz a movimentação: tira a tag no Kit com
      // releitura e não grava o store. Sem confirmação (leitura do blacklist
      // ou remoção da tag), conta falha e a próxima rodada retenta — o
      // contato segue órfão, nunca é ingerido às cegas.
      // Limite conhecido: o órfão não tem `added_at` (o store nunca foi
      // gravado), então não dá pra distinguir um blacklist anterior à
      // movimentação de um descadastro feito numa campanha entre a
      // movimentação e esta rodada (janela de ~1 dia). Os dois caem aqui;
      // remover a tag nunca descadastra ninguém, e o Kit segue honrando o
      // descadastro feito no próprio Kit.
      let orphanBlacklisted: boolean;
      try {
        orphanBlacklisted = await deps.isBrevoBlacklisted(o.email);
      } catch (e) {
        failed++;
        log(`FALHA ao reconciliar o órfão ${o.email} (blacklist na Brevo não lido: ${(e as Error).message}) — fica pra próxima rodada.`);
        continue;
      }
      if (orphanBlacklisted) {
        let optOut: OptOutVerdict;
        try {
          optOut = await deps.optOutStands(o.email, o.id);
        } catch (e) {
          failed++;
          log(`FALHA ao reconciliar o órfão ${o.email} (pedido de saída não conferido: ${(e as Error).message}) — fica pra próxima rodada.`);
          continue;
        }
        if (typeof optOut === "string") {
          skipAmbiguous(o.id, optOut);
          log(`  órfão ${o.email}: sem como decidir (${optOut}) — nada escrito (#16442).`);
          continue;
        }
        if (optOut) {
          pendingExits.push({ email: o.email, subscriberId: o.id });
          continue;
        }
        const id = await resolveTag();
        if (id === null) {
          failed++;
          log(`FALHA: órfão ${o.email} blacklisted na Brevo, mas a tag "${KIT_ENVIO_BREVO_TAG_NAME}" não foi achada no Kit — fica pra próxima rodada.`);
          continue;
        }
        try {
          await deps.untagKit(id, o.id);
        } catch (e) {
          failed++;
          log(`FALHA: órfão ${o.email} blacklisted na Brevo — tag ${KIT_ENVIO_BREVO_TAG_NAME} NÃO removida no Kit (${(e as Error).message}) — retenta na próxima rodada (#10557).`);
          continue;
        }
        orphansReturnedToKit++;
        log(`  ${o.email}: órfão já emailBlacklisted na Brevo — tag ${KIT_ENVIO_BREVO_TAG_NAME} removida, volta a receber pelo Kit (#10557).`);
        try {
          deps.appendLog(
            formatKitSemAberturaLogLine({
              ts: nowIso,
              event: "kit_tag_removed_preexisting_blacklist",
              email: normalizeEmail(o.email),
              kit_subscriber_id: o.id,
              step: "sync_orphan",
            }),
          );
        } catch (e) {
          log(`aviso: falha ao gravar o log de ${o.email} (${(e as Error).message}).`);
        }
        continue;
      }
      try {
        await deps.ingestBrevo(o.email);
      } catch (e) {
        failed++;
        log(`FALHA ao reconciliar o órfão ${o.email} (Brevo: ${(e as Error).message}) — fica pra próxima rodada.`);
        continue;
      }
      const origin = buildOrigin("kit-sem-abertura", String(o.id));
      current = upsertIngested(current, { email: o.email, beehiiv_subscription_id: origin }, nowIso);
      if (!persist(current, o.email)) {
        failed++;
        continue;
      }
      reconciled++;
      appendLogSafe({
        ts: nowIso,
        email: normalizeEmail(o.email),
        kit_subscriber_id: o.id,
        origin,
        wave: "reconcile",
        mature_sends: 0,
        brevo_list_id: listId,
        kit_tag: KIT_ENVIO_BREVO_TAG_NAME,
      });
    }
  }

  if (push && pending.length > 0) {
    const id = await resolveTag();
    if (id === null) {
      return finish(() => ({
        code: 2,
        dryRun: false,
        ...base,
        failed,
        reconciled,
        orphansReturnedToKit,
        optedOutExited,
        optOutAmbiguous,
        summary: `tag "${KIT_ENVIO_BREVO_TAG_NAME}" não existe no Kit — crie-a (Gate B do #10437) antes de ligar a flag.`,
      }));
    }
    for (const p of pending) {
      const kitId = kitIdFromOrigin(p.beehiiv_subscription_id);
      if (kitId === null) {
        failed++;
        log(`FALHA: ${p.email} com origem malformada (${p.beehiiv_subscription_id}) — tag pendente não retentada.`);
        continue;
      }
      try {
        await deps.tagKit(id, kitId);
      } catch (e) {
        failed++;
        log(`tag ainda não confirmada em ${p.email} (${(e as Error).message}) — retenta na próxima rodada.`);
        continue;
      }
      current = { contacts: current.contacts.map((c) => (c.email === p.email ? { ...c, kit_tag_pending: undefined } : c)) };
      if (persist(current, p.email)) reconciled++;
      else failed++;
    }
  }

  const minSends = numbers.minMatureSends;
  if (matureIds.length < minSends) {
    return finish(() => ({
      code: failed > 0 ? 1 : 0,
      dryRun: !push,
      ...base,
      failed,
      reconciled,
      orphansReturnedToKit,
      optedOutExited,
      optOutAmbiguous,
      summary: `menos de ${minSends} broadcast(s) maduro(s) no registro — ninguém pode qualificar ainda.`,
    }));
  }

  let cacheRaw: unknown = null;
  if (deps.engagementCache) {
    try {
      cacheRaw = deps.engagementCache.read();
    } catch (e) {
      log(`aviso: cache de engajamento ilegível (${(e as Error).message}) — relendo todos os broadcasts.`);
    }
  }
  const plan = planKitEngagementFetch({ records, sentIds, nowMs: deps.nowMs, cacheRaw });
  if (plan.discarded) log(`aviso: cache de engajamento descartado (${plan.discarded}) — relendo todos os broadcasts.`);
  const perBroadcast: BroadcastEngagement[] = [];
  for (const id of plan.toFetch) perBroadcast.push(await deps.fetchEngagement(id));
  log(`engajamento: ${plan.toFetch.length} broadcast(s) relido(s) do Kit, ${sentIds.length - plan.toFetch.length} do cache.`);
  // #10787: broadcast que o filtro do Kit ainda não indexou (0 entregues, ou
  // entregues sem nenhuma abertura/clique) não soma envio a ninguém e não
  // congela no cache — é relido na próxima rodada.
  const { usable, unindexedIds } = partitionIndexedEngagement(perBroadcast);
  if (unindexedIds.length > 0) {
    log(
      `aviso: ${unindexedIds.length} broadcast(s) ainda não indexado(s) pelo /subscribers/filter (${unindexedIds.join(", ")}) — ` +
        `não contam envio nesta rodada e não entram no cache.`,
    );
  }
  const unindexed = new Set(unindexedIds);
  const engagement = mergeEngagementIndexes(plan.cachedIndex, buildEngagementIndex(usable, new Set(matureIds)));
  const nextCache = deps.engagementCache
    ? extendKitEngagementCache(plan, perBroadcast.filter((b) => !unindexed.has(b.broadcastId)))
    : null;
  if (nextCache) {
    try {
      deps.engagementCache!.write(nextCache);
    } catch (e) {
      log(`aviso: falha ao gravar o cache de engajamento (${(e as Error).message}) — a próxima rodada relê mais.`);
    }
  }

  const selection = selectKitSemAbertura({
    subscribers: actives,
    engagement,
    storeEmails: current.contacts.map((c) => c.email),
    seedEmails: EDITOR_SEED_EMAILS,
    minMatureSends: minSends,
  });
  // #16244 — 2ª régua além do `apoio_nivel`/tag do Kit: o cache de apoios.
  const apoiadores = deps.apoiadores();
  if (apoiadores !== "sem-protecao") {
    if (!apoiadores.ok) log(avisoApoiosIndisponiveis(apoiadores.reason));
    const before = selection.selected.length;
    selection.selected = selection.selected.filter((c) => motivoProtecaoApoio(apoiadores, c.email) === null);
    const out = before - selection.selected.length;
    if (out > 0) log(`${out} fora da seleção: ${apoiadores.ok ? "apoiador ativo" : "apoios indisponíveis"} (#16244).`);
  }
  log(
    `${actives.length} ativo(s) no Kit → ${selection.selected.length} selecionado(s). Fora: ` +
      Object.entries(selection.excluded)
        .map(([k, v]) => `${k}=${v}`)
        .join(", "),
  );

  const queueCap = brevo.daily_send_cap ?? DEFAULT_QUEUE_CAP;
  const currentActiveCount = computeCurrentActiveCount(current.contacts);
  const dailyLimit = resolveAccountDailyLimit(brevo);
  const sendDay = opts.sendDay ?? diariaSendDayUtc(deps.nowMs);
  let transactional: number | null = null;
  try {
    transactional = await deps.transactionalOnSendDay(sendDay);
  } catch (e) {
    log(`aviso: cota da conta Brevo (dia de envio ${sendDay}) não lida (${(e as Error).message}).`);
  }
  const backlogSlots = (newCount: number): number => {
    const slots = computeBacklogSlots({
      queueCap,
      currentActiveCount,
      seedCount: EDITOR_SEED_EMAILS.length,
      newCount,
      dailyLimit,
      transactionalToday: transactional,
    });
    return opts.maxAdd !== undefined ? Math.min(slots, Math.max(0, opts.maxAdd - newCount)) : slots;
  };
  const wave = planKitSemAberturaWave({
    selected: selection.selected,
    nowMs: deps.nowMs,
    newSignupWindowDays: numbers.newSignupWindowDays,
    rolloutPaused: deps.rolloutPaused(),
    backlogSlots,
  });
  // `--max-add N` é teto explícito do operador sobre a rodada INTEIRA deste
  // passo, inclusive cadastros novos (`--max-add 0` = ninguém).
  const capped = opts.maxAdd !== undefined ? wave.toMove.slice(0, opts.maxAdd) : wave.toMove;
  const cappedNew = capped.filter((c) => c.wave === "novo").length;
  const quotaNew = checkNewSignupsFitAccountQuota({
    currentActiveCount,
    seedCount: EDITOR_SEED_EMAILS.length,
    newCount: cappedNew,
    dailyLimit,
    transactionalOnSendDay: transactional,
  });
  if (!quotaNew.ok) {
    const summary = `${quotaNew.reason} (dia de envio ${sendDay}) — Passo 3c abortado, ninguém movido nesta rodada.`;
    return finish(() => ({
      code: push ? 1 : 0,
      dryRun: !push,
      ...base,
      selected: selection.selected.length,
      deferred: selection.selected.length,
      failed,
      reconciled,
      orphansReturnedToKit,
      optedOutExited,
      optOutAmbiguous,
      summary,
    }));
  }
  let deferred = wave.deferred + (wave.toMove.length - capped.length);
  log(`onda: ${wave.newCount} cadastro(s) novo(s) + ${wave.backlogCount} do backlog; ${capped.length} nesta rodada, ${deferred} adiado(s).`);

  // #10664 — contato do BACKLOG pulado na confirmação (blacklisted na Brevo,
  // apoiador pelo GET singular) libera a vaga pro próximo da fila. Sem isso
  // ele, que não fica registrado em lugar nenhum, volta a ser selecionado
  // amanhã e, sendo o mais antigo, ocupa a mesma vaga todo dia: com os N mais
  // antigos blacklisted, o backlog nunca anda. Reposição só em pulo
  // DEFINITIVO; falha de leitura adia sem repor (transitória — repor
  // queimaria a fila numa instabilidade da API). Os cortados pelo
  // `--max-add` vêm primeiro (são os mais antigos fora da rodada).
  // #10701 — cadastro NOVO pulado também cede a vaga, mas só até o nº de
  // vagas do backlog que os novos tiraram (`novoDisplacedSlots`): o novo
  // entra sem o teto da fila, o backlog não, então com a fila já cheia trocar
  // um novo por um do backlog estouraria `daily_send_cap`. Sem isso, com
  // `--max-add` cortando o backlog, um novo blacklisted deixava a rodada
  // abaixo do teto pedido pelo operador.
  const reserve: typeof capped = [
    ...wave.toMove.slice(capped.length).filter((c) => c.wave === "backlog"),
    ...wave.backlogReserve.map((s) => ({ ...s, wave: "backlog" as const })),
  ];
  const maxReplacements = deps.maxBacklogReplacements ?? KIT_SEM_ABERTURA_MAX_BACKLOG_REPLACEMENTS;
  let novoDisplacedSlots = wave.newCount > 0 ? Math.max(0, backlogSlots(0) - backlogSlots(wave.newCount)) : 0;
  let replacements = 0;
  let replacementCapHit = false;
  const queue: typeof capped = [...capped];
  const replace = (c: (typeof capped)[number]) => {
    if (reserve.length === 0) return;
    if (c.wave === "novo" && novoDisplacedSlots === 0) return;
    if (replacements >= maxReplacements) {
      replacementCapHit = true;
      return;
    }
    if (c.wave === "novo") novoDisplacedSlots--;
    queue.push(reserve.shift()!);
    replacements++;
    deferred--;
  };
  const toMove: typeof capped = [];
  let skippedBlacklisted = 0;
  for (let i = 0; i < queue.length; i++) {
    const c = queue[i];
    // #10536 — já `emailBlacklisted` na conta Brevo da diária (bloqueio no
    // onboarding transacional #6042, hard bounce antigo, contato anterior ao
    // store): a campanha nunca chegaria, a tag a tiraria do envio do Kit, e o
    // Passo 0 do evaluate leria o blacklist como saída nova. Fica no Kit.
    // Checado ANTES do GET singular no Kit (#10664): a leitura na Brevo não
    // passa pelo pacer de 750ms do Kit, então um bloco de blacklisted na
    // cabeça do backlog custa só leituras baratas.
    let blacklisted: boolean;
    try {
      blacklisted = await deps.isBrevoBlacklisted(c.email);
    } catch (e) {
      deferred++;
      log(`  ${c.email}: estado de blacklist na Brevo não lido (${(e as Error).message}) — adiado.`);
      continue;
    }
    if (blacklisted) {
      // #16442 — pedido da pessoa não "fica no Kit"; bloqueio técnico segue o #10536.
      let optOut: OptOutVerdict;
      try {
        optOut = await deps.optOutStands(c.email, c.id);
      } catch (e) {
        deferred++;
        log(`  ${c.email}: pedido de saída na Brevo não conferido (${(e as Error).message}) — adiado.`);
        continue;
      }
      if (typeof optOut === "string") {
        skipAmbiguous(c.id, optOut);
        log(`  ${c.email}: sem como decidir (${optOut}) — não movido, nada escrito (#16442).`);
        replace(c);
        continue;
      }
      if (optOut) {
        pendingExits.push({ email: c.email, subscriberId: c.id });
        replace(c);
        continue;
      }
      skippedBlacklisted++;
      log(`  ${c.email}: já emailBlacklisted na Brevo diária — fica no Kit, não é movido (#10536).`);
      replace(c);
      continue;
    }
    // Apoiador confirmado pelo GET singular (a listagem serve `fields` defasado).
    let nivel: string | null;
    try {
      nivel = await deps.getApoioNivel(c.id);
    } catch (e) {
      deferred++;
      log(`  ${c.email}: apoio_nivel não confirmado pelo GET singular (${(e as Error).message}) — adiado.`);
      continue;
    }
    if (typeof nivel === "string" && nivel.trim() !== "") {
      log(`  ${c.email}: apoiador (${KIT_APOIO_NIVEL_FIELD_KEY}=${nivel} no GET singular) — fora.`);
      replace(c);
      continue;
    }
    toMove.push(c);
  }
  if (skippedBlacklisted > 0) {
    log(`${skippedBlacklisted} selecionado(s) já blacklisted na Brevo — mantido(s) no Kit (#10536).`);
  }
  if (replacements > 0) {
    log(`${replacements} vaga(s) do backlog repostas com o próximo da fila (pulados na confirmação, #10664).`);
  }
  if (replacementCapHit) {
    log(
      `AVISO: teto de ${maxReplacements} reposições do backlog atingido nesta rodada — ` +
        "vagas ficaram sem preencher; se repetir, a cabeça do backlog está dominada por pulados (#10664).",
    );
    if (push && deps.recordBacklogReplacementCapHit) {
      try {
        deps.recordBacklogReplacementCapHit({ maxReplacements, replacements, deferred, skippedBlacklisted });
      } catch (e) {
        log(`aviso: teto de reposições não registrado no run-log (${(e as Error).message}).`);
      }
    }
  }
  await flushExits();
  if (exitBlocked) {
    return finish(() => ({ code: 2, dryRun: !push, ...base, failed, reconciled, orphansReturnedToKit, optedOutExited, optOutAmbiguous, summary: "ninguém movido." }));
  }
  const counts = {
    selected: selection.selected.length,
    deferred,
    skippedBlacklisted,
    orphansReturnedToKit,
    optedOutExited,
    optOutAmbiguous,
    ...(skippedForgotten > 0 ? { skippedForgotten } : {}),
    ...(replacementCapHit ? { backlogReplacementCapHit: true } : {}),
  };

  const lgpdNote = skippedForgotten > 0 ? ` ${skippedForgotten} pulado(s) por LGPD.` : "";
  if (!push) {
    for (const c of toMove) log(`  + ${c.email} (kit ${c.id}, ${c.matureSends} envio(s) maduro(s), ${c.wave})`);
    return finish(() => ({ code: 0, dryRun: true, moved: 0, failed: 0, reconciled, ...counts, summary: `dry-run — nenhuma mutação.${lgpdNote}` }));
  }
  if (toMove.length === 0) {
    return finish(() => ({ code: failed > 0 ? 1 : 0, dryRun: false, moved: 0, failed, reconciled, ...counts, summary: `nada a mover nesta rodada.${lgpdNote}` }));
  }

  const id = await resolveTag();
  if (id === null) {
    return finish(() => ({
      code: 2,
      dryRun: false,
      moved: 0,
      failed,
      reconciled,
      ...counts,
      summary: `tag "${KIT_ENVIO_BREVO_TAG_NAME}" não existe no Kit — crie-a (Gate B do #10437) antes de ligar a flag.`,
    }));
  }

  let moved = 0;
  for (const c of toMove) {
    try {
      await deps.ingestBrevo(c.email);
    } catch (e) {
      failed++;
      log(`FALHA (Brevo) em ${c.email}: ${(e as Error).message} — nada tocado no Kit.`);
      continue;
    }
    let tagPending = false;
    try {
      await deps.tagKit(id, c.id);
    } catch (e) {
      failed++;
      tagPending = true;
      log(
        `FALHA (tag no Kit) em ${c.email}: ${(e as Error).message} — já está na lista da Brevo; store gravado com ` +
          "kit_tag_pending (a próxima rodada retenta a tag; até lá pode receber em dobro, nunca sem canal).",
      );
    }
    const origin = buildOrigin("kit-sem-abertura", String(c.id));
    current = upsertIngested(current, { email: c.email, beehiiv_subscription_id: origin }, nowIso);
    if (tagPending) {
      current = { contacts: current.contacts.map((x) => (x.email === normalizeEmail(c.email) ? { ...x, kit_tag_pending: true } : x)) };
    }
    if (!persist(current, c.email)) {
      if (!tagPending) failed++;
      continue;
    }
    appendLogSafe({
      ts: nowIso,
      email: c.email,
      kit_subscriber_id: c.id,
      origin,
      wave: c.wave,
      mature_sends: c.matureSends,
      brevo_list_id: listId,
      kit_tag: KIT_ENVIO_BREVO_TAG_NAME,
      ...(tagPending ? { kit_tag_pending: true } : {}),
    });
    if (!tagPending) moved++;
  }
  if (storeWriteFailed) {
    // Última tentativa: o `current` acumulado tem todo mundo desta rodada.
    persist(current, "(rodada)");
  }
  return finish(() => ({
    code: failed > 0 ? 1 : 0,
    dryRun: false,
    moved,
    failed,
    reconciled,
    ...counts,
    summary:
      `${moved} movido(s) pra Brevo, ${reconciled} reconciliado(s), ${skippedBlacklisted} já blacklisted na Brevo (mantido(s) no Kit), ` +
      `${orphansReturnedToKit} órfão(s) blacklisted devolvido(s) ao Kit, ${failed} falha(s).${lgpdNote}`,
  }));
}

// ── I/O de produção ──────────────────────────────────────────────────────

/**
 * Lê o registro de broadcasts da diária das edições (ver
 * `parseDiariaBroadcastState`). Arquivo ilegível LANÇA: um broadcast faltando
 * tira envios da contagem (direção segura) mas também tira ABERTURAS
 * (direção perigosa: quem abriu justamente aquele seria movido).
 */
export function readDiariaBroadcastRegistry(editionsRootAbs: string): DiariaBroadcastRecord[] {
  const out: DiariaBroadcastRecord[] = [];
  const unreadable: string[] = [];
  for (const [edition, dir] of enumerateEditionDirs(editionsRootAbs)) {
    for (const path of [newsletterKitPublishedPath(dir), kitDiariaPublishedPath(dir)]) {
      if (!existsSync(path)) continue;
      try {
        const rec = parseDiariaBroadcastState(JSON.parse(readFileSync(path, "utf8")), edition);
        if (rec) out.push(rec);
      } catch (e) {
        unreadable.push(`${path} (${(e as Error).message})`);
      }
    }
  }
  if (unreadable.length > 0) throw new Error(`${unreadable.length} arquivo(s) ilegível(is): ${unreadable.join("; ")}`);
  return dedupeBroadcastRecords(out);
}

export async function listKitActiveCandidates(
  log: (msg: string) => void,
  pace: () => Promise<void>,
): Promise<KitActiveCandidate[]> {
  const out: KitActiveCandidate[] = [];
  let semEmail = 0;
  let after: string | undefined;
  for (let page = 0; page < 200; page++) {
    await pace();
    const res = await listSubscribers({ status: "active", include: ["tags"], perPage: 500, after });
    for (const s of res.subscribers as (typeof res.subscribers[number] & { fields?: Record<string, string | null> })[]) {
      if (typeof s.email_address !== "string" || s.email_address.trim() === "") {
        semEmail++;
        continue;
      }
      out.push({
        id: s.id,
        email: s.email_address,
        created_at: s.created_at,
        fields: s.fields,
        tagNames: (s.tags ?? []).map((t) => t.name),
      });
    }
    if (!res.pagination.has_next_page || !res.pagination.end_cursor) {
      if (semEmail > 0) log(`aviso: ${semEmail} ativo(s) do Kit sem email_address descartado(s) da listagem.`);
      return out;
    }
    after = res.pagination.end_cursor;
  }
  throw new Error("listagem de ativos do Kit não terminou em 200 páginas");
}

/** #10536 — `emailBlacklisted` do contato na conta Brevo da diária; 404 = não existe = `false`. */
export async function readBrevoBlacklisted(apiKey: string, email: string): Promise<boolean> {
  const res = await brevoGet(apiKey, `/contacts/${encodeURIComponent(email)}`);
  if (res.status === 404) return false;
  if (res.status !== 200) throw new Error(`GET /contacts falhou (HTTP ${res.status})`);
  return (res.body as { emailBlacklisted?: unknown } | undefined)?.emailBlacklisted === true;
}

/** Ingest com o atributo de origem + releitura de lista E atributo. */
async function ingestWithOrigin(apiKey: string, listId: number, email: string): Promise<void> {
  assertNotForgotten(email, "sync-kit-sem-abertura"); // #16384: o chamador conta a falha só deste contato
  await brevoPost(apiKey, "/contacts", {
    email,
    listIds: [listId],
    updateEnabled: true,
    attributes: { [BREVO_ORIGEM_ATTRIBUTE]: BREVO_ORIGEM_KIT_SEM_ABERTURA },
  });
  const check = await brevoGet(apiKey, `/contacts/${encodeURIComponent(email)}`);
  if (check.status !== 200) throw new Error(`releitura falhou (HTTP ${check.status})`);
  const body = check.body as { listIds?: unknown; attributes?: Record<string, unknown> } | undefined;
  if (!Array.isArray(body?.listIds) || !body!.listIds.includes(listId)) {
    throw new Error(`releitura sem a lista ${listId}: listIds=${JSON.stringify(body?.listIds)}`);
  }
  if (body?.attributes?.[BREVO_ORIGEM_ATTRIBUTE] !== BREVO_ORIGEM_KIT_SEM_ABERTURA) {
    throw new Error(
      `releitura sem ${BREVO_ORIGEM_ATTRIBUTE}=${BREVO_ORIGEM_KIT_SEM_ABERTURA} (o atributo existe na conta Brevo? Gate B do #10437)`,
    );
  }
}

export async function tagAndConfirm(tagId: number, subscriberId: number, pace: () => Promise<void>): Promise<void> {
  await pace();
  await tagSubscriber(tagId, subscriberId);
  await pace();
  const tags = await listSubscriberTags(subscriberId);
  if (!tags.some((t) => t.id === tagId)) throw new Error(`releitura das tags não mostra a tag ${tagId} (2xx não é prova)`);
}

/** #10557 — remove a tag e confirma pela releitura (404 no DELETE = já ausente; a releitura decide). */
export async function untagAndConfirm(tagId: number, subscriberId: number, pace: () => Promise<void>): Promise<void> {
  await pace();
  try {
    await untagSubscriber(tagId, subscriberId);
  } catch (e) {
    if (!(e instanceof KitApiError && e.status === 404)) throw e;
  }
  await pace();
  const tags = await listSubscriberTags(subscriberId);
  if (tags.some((t) => t.id === tagId)) throw new Error(`releitura das tags ainda mostra a tag ${tagId} (2xx não é prova)`);
}

/**
 * Intervalo mínimo entre TODAS as requisições ao Kit deste processo (listagem
 * de ativos, releitura de engajamento, GET singular, tag + releitura). O Kit
 * limita a ~120 req/60s por chave; a releitura percorre todo broadcast maduro
 * (3 eixos, paginados), e sem espaçamento a 1ª rodada real estourou 429 após o
 * retry padrão do kitFetch (dry-run de 19/10, 36 broadcasts). 750ms dá ~80
 * req/min: folga para outra task na mesma chave (o pacer é por processo).
 */
export const KIT_MIN_INTERVAL_MS = 750;

export async function fetchDeliveredEngagement(
  id: number,
  log: (msg: string) => void,
  beforeRequest: () => Promise<void>,
): Promise<BroadcastEngagement> {
  const delivered = await fetchAudience(id, "delivered", { beforeRequest });
  const opens = await fetchAudience(id, "opens", { beforeRequest });
  const clicks = await fetchAudience(id, "clicks", { beforeRequest });
  const descartadas = delivered.descartadas + opens.descartadas + clicks.descartadas;
  if (descartadas > 0) log(`aviso: broadcast ${id}: ${descartadas} linha(s) sem e-mail descartada(s) do /subscribers/filter.`);
  return { broadcastId: id, delivered: delivered.emails, opens: opens.emails, clicks: clicks.emails };
}

/** `true` = o pedido vale; `false` = não há pedido ou houve reinscrição; texto = sem como decidir. */
export type OptOutVerdict = boolean | AmbiguidadeMotivo;

/**
 * #16442 — ligação de produção de `optOutStands`/`unsubscribeKit`, comum ao 3c
 * e à varredura de órfãos (#11431). `dbPath` só muda em teste.
 */
export function productionOptOutDeps(
  brevoApiKey: string,
  kitApiKey: string,
  pace: () => Promise<void>,
  dbPath?: string,
): Pick<KitSemAberturaDeps, "optOutStands" | "unsubscribeKit"> {
  const readActivations = kitActivationsFromStore(dbPath);
  const readCancellations = kitCancellationsFromStore(dbPath);
  return {
    optOutStands: async (email, id) => {
      const state = await fetchBrevoContactState(brevoApiKey, email);
      if (!state.userUnsubscribed && state.spamComplained !== true) {
        return state.emailBlacklisted && !blacklistHasExplanation(state) ? "blacklist_sem_evento" : false;
      }
      if (!state.opt_out_latest_at) return "pedido_sem_data";
      await pace();
      const conferencia = await conferirInscricaoAposSaida(
        Date.parse(state.opt_out_latest_at),
        await getSubscriberById(id, { apiKey: kitApiKey }),
        readActivations,
        readCancellations,
      );
      return conferencia === "ambigua" ? "automacao_pos_saida" : conferencia === "nao_confirmada";
    },
    unsubscribeKit: async (id) => {
      await pace();
      const r = await unsubscribeKitSemAbertura({ subscriberId: id, kitApiKey });
      if (!r.ok) throw new Error(r.reason);
    },
  };
}

async function main(): Promise<void> {
  loadProjectEnv(ROOT);
  const argv = process.argv.slice(2);
  const push = hasFlag(argv, "push");
  const log = (msg: string) => process.stderr.write(`[sync-kit-sem-abertura-to-brevo] ${maskForLog(msg)}\n`);

  let cfg: KitSemAberturaPlatformConfig;
  try {
    cfg = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")) as KitSemAberturaPlatformConfig;
  } catch (e) {
    log(`ERRO: platform.config.json ilegível (${(e as Error).message}).`);
    process.exitCode = 2;
    return;
  }
  if (!isKitSemAberturaEnabled(cfg.brevo_diaria?.kit_sem_abertura)) {
    log("brevo_diaria.kit_sem_abertura.enabled = false — nada a fazer (#10437).");
    return;
  }
  try {
    assertStoreFileGuard(existsSync(DEFAULT_STORE_PATH), argv, DEFAULT_STORE_PATH);
  } catch (e) {
    log(`ERRO: ${(e as Error).message}`);
    process.exitCode = 2;
    return;
  }
  let maxAdd: number | undefined;
  let sendDay: string | undefined;
  try {
    maxAdd = getIntArg(argv, "max-add", { min: 0 });
    sendDay = getStringArg(argv, "send-day", { example: "2026-10-21" });
  } catch (e) {
    log(`ERRO: ${(e as Error).message}`);
    process.exitCode = 2;
    return;
  }
  if (sendDay !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(sendDay)) {
    log(`ERRO: --send-day precisa ser YYYY-MM-DD (veio ${JSON.stringify(sendDay)}).`);
    process.exitCode = 2;
    return;
  }
  const kitCfg = resolveKitConfig();
  if (!kitCfg.ok) {
    log(`ERRO: ${kitCfg.reason}`);
    process.exitCode = 2;
    return;
  }
  const brevo = cfg.brevo_diaria!;
  const apiKey = process.env[brevo.api_key_env];
  if (!apiKey) {
    log(`ERRO: ${brevo.api_key_env} não definido no ambiente.`);
    process.exitCode = 2;
    return;
  }
  const listId = brevo.list_id as number;

  const kitPacer = createRequestPacer(KIT_MIN_INTERVAL_MS);
  let maxUnsubs: number;
  let onlyIds: Set<number> | undefined;
  try {
    maxUnsubs = parseMaxUnsubs(argv);
    onlyIds = parseOnlyIds(argv, ["only-ids"])["only-ids"];
  } catch (e) {
    log(`ERRO: ${(e as Error).message}`);
    process.exitCode = 2;
    return;
  }
  const result = await runKitSemAberturaSync(cfg, { push, maxAdd, sendDay, maxUnsubs, onlyIds }, {
    apoiadores: () => loadApoiadoresAtivos(ROOT), // #16244
    nowMs: Date.now(),
    log,
    readRegistry: () => readDiariaBroadcastRegistry(resolve(ROOT, editionsRoot())),
    listKitActive: () => listKitActiveCandidates(log, kitPacer),
    fetchEngagement: (id) => fetchDeliveredEngagement(id, log, kitPacer),
    engagementCache: {
      read: () => (existsSync(DEFAULT_KIT_ENGAGEMENT_CACHE_PATH) ? JSON.parse(readFileSync(DEFAULT_KIT_ENGAGEMENT_CACHE_PATH, "utf8")) : null),
      write: (c) => {
        mkdirSync(dirname(DEFAULT_KIT_ENGAGEMENT_CACHE_PATH), { recursive: true });
        writeFileAtomic(DEFAULT_KIT_ENGAGEMENT_CACHE_PATH, JSON.stringify(c) + "\n");
      },
    },
    findEnvioBrevoTagId: async () => {
      await kitPacer();
      return findTagIdByName(KIT_ENVIO_BREVO_TAG_NAME);
    },
    readStore: () => readStore(DEFAULT_STORE_PATH),
    writeStore: (s) => writeStore(s, DEFAULT_STORE_PATH),
    rolloutPaused: () => readRolloutGuardrailState(undefined, log).rollout_paused,
    transactionalOnSendDay: async (day) => (await fetchAccountQuotaSnapshot(apiKey, day)).transactionalRequestsOnSendDay,
    getApoioNivel: async (id) => {
      await kitPacer();
      const s = await getSubscriberById(id);
      return s.fields?.[KIT_APOIO_NIVEL_FIELD_KEY] ?? null;
    },
    isBrevoBlacklisted: (email) => readBrevoBlacklisted(apiKey, email),
    ...productionOptOutDeps(apiKey, kitCfg.config.apiKey, kitPacer), // #16442
    registrarAmbiguo: (id, motivo) => registrarEAvisarAmbiguo("sync-kit-sem-abertura", id, motivo),
    retencao: retencaoStore(),
    ingestBrevo: (email) => ingestWithOrigin(apiKey, listId, email),
    tagKit: (tagId, id) => tagAndConfirm(tagId, id, kitPacer),
    untagKit: (tagId, id) => untagAndConfirm(tagId, id, kitPacer),
    appendLog: (line) => appendFileWithRetry(DEFAULT_KIT_SEM_ABERTURA_LOG_PATH, line),
    recordBacklogReplacementCapHit: (details) => {
      logEvent(
        { edition: null, stage: null, agent: "sync-kit-sem-abertura-to-brevo", level: "warn", message: KIT_SEM_ABERTURA_CAP_HIT_RUN_LOG_MESSAGE, details },
        ROOT,
      );
    },
  });
  log(result.summary);
  console.log(JSON.stringify(result));
  process.exitCode = result.code;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "sync-kit-sem-abertura-to-brevo.ts", ["push"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(maskForLog(`[sync-kit-sem-abertura-to-brevo] erro fatal: ${(e as Error).message}\n`));
    process.exitCode = 1;
  });
}
