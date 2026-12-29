#!/usr/bin/env node
/**
 * scripts/shorts-corte-timer.ts (#11795)
 *
 * Passo do timer do `300` (`Diaria-Shorts-Cortes`, de hora em hora,
 * `scripts/lib/scheduled-tasks.ts`) que publica os destinos de um CORTE
 * AVULSO (`publish-shorts.ts --corte SLUG`, `data/cortes/{slug}/`) cuja API
 * não agenda: `linkedin_profile`, `threads_profile` e `instagram` (e, desde o
 * #15227, o `youtube_shorts` com `publishing.shorts.corte_youtube_via_timer`:
 * upload `public` na 1ª execução depois do `--at`, sem `publishAt`, porque o
 * mesmo timer posta o comentário). Os timers da
 * edição (#10982, #11265, #11410) procuram a pasta da edição e não enxergam o
 * corte; em 01/11/2026 o corte "Tratar IA como humano" saiu com um
 * `systemd-run` feito à mão no 300, que não alertava em falha (o resultado só
 * ficava num log e na conferência de uma task do Neo).
 *
 *   1. varre `data/cortes/*\/corte.json`;
 *   2. `decideCorteTimerRun` (puro): `publishing.shorts.corte_via_timer`
 *      desligado, corte sem o "pode publicar" no `corte.json` (#11912: só o
 *      `--publish --confirm-publish` do corte grava `publish_confirmed_at` e os
 *      destinos do `--only`; dry-run nunca, e sem ele nem o `late` sai; se uma
 *      autorização existiu e caiu, `publish_revoked_*`, no horário vira alarme
 *      `revoked` para os destinos que ela cobria e seguem pendentes), ou
 *      nenhum dos três destinos autorizados pendente no registro do corte
 *      (inclusive `send_unknown` e as cópias de conflito do OneDrive) → nada a
 *      fazer; antes do `--at` → espera; até 3 h depois → publica; depois →
 *      alarme `late` (até 48 h depois do horário; corte mais velho é ignorado);
 *   3. `publish-shorts.ts --corte SLUG --only {pendentes} --publish --now
 *      --confirm-publish {data}`: a autorização é o "pode publicar" do editor
 *      gravado no `corte.json` pelo `--publish` confirmado (#11741, #11912), e
 *      os pendentes são só os destinos que ele autorizou. Antes, vídeo e capa
 *      são conferidos contra o sha256 aprovado (diferente → alarme
 *      `content-changed`, nada publicado; vídeo ou capa aprovada ausente →
 *      `missing-video`), e o filho roda com `--require-corte-authorization`:
 *      só confere e nunca grava nada no `corte.json`; a recusa dele sai em
 *      JSON (`authorization_refused`) e vira o alarme do motivo. Destino
 *      derrubado e pendente (mesmo com outros autorizados) alarma `revoked`, e
 *      destino autorizado fora da config, `unknown-destination`;
 *   4. `interpretCorteTimerOutput` (puro) lê o JSON e devolve um desfecho por
 *      destino; cada falha vira um alarme ao editor (`notifyEditor`, issue +
 *      e-mail), um por destino e motivo, sem repetir a cada hora
 *      (`_internal/.shorts-corte-timer-alarm.json` na pasta do corte).
 *
 * Lock O_EXCL por corte em `_internal/.shorts-corte-timer.lock`. O filho tem
 * teto de 75 min (`CORTE_TIMER_CHILD_TIMEOUT_MS`, abaixo dos 90 min de lock
 * velho, #11966): estourado, vira alarme `child-timeout` (conferir a conta).
 * #11964: quem impede a rodada manual de publicar junto é o plano do
 * publish-shorts, que entrega os três destinos ao timer (`skip_delegated`) de
 * 10 min antes do horário até 1 h antes do teto de 3 h (#11996). #12001: na
 * última hora a rodada manual publica sozinha e o timer ainda pode passar;
 * as duas não publicam o mesmo destino porque (1) a rodada manual que publica
 * um destino do timer toma o MESMO lock (`CORTE_TIMER_LOCK_FILE`): o timer
 * que acha o lock de pé sai sem publicar, e a rodada manual que acha o lock do
 * timer não publica esses destinos; (2) a decisão do timer pula o destino com
 * marca "envio em curso" recente (`corteInFlightDestinations`). Entre máquinas
 * as duas proteções dependem de o Google Drive ter sincronizado o lock ou a marca.
 *
 * Conferência da conta antes de publicar (#11795, fecha o limite do review do
 * PR #11894): o `publish-shorts --corte` passa o Instagram pela mesma
 * conferência do timer da edição (`instagramTimerGate`, #11265), com o título
 * e o gancho do corte como marcadores e sem contar o Reels da edição do dia; o
 * Threads pessoal, pela conferência do perfil (`threadsProfilePreflight`,
 * #11742). Achado na conta → registra e não publica; ambíguo → alarme
 * `account-check` (`acao`, nunca manda postar de novo); leitura que falha →
 * `account-read-failed` (tenta de novo na próxima hora).
 *
 * #11985: marca "envio em curso" velha e sem desfecho (o filho morto pelo teto,
 * um crash) num destino que o publish-shorts não confere na conta antes de
 * publicar (`linkedin_profile`) segura o destino: alarme `sending-orphan`, e
 * o timer não publica de novo até o editor conferir a conta e registrar
 * (`--mark`) ou liberar (`--clear-sending`).
 *
 * #11986: toda execução (fora do dry-run) grava o heartbeat
 * `data/cortes/.shorts-corte-timer-heartbeat.json` no início e no fim; a vigia
 * dos cortes (timers da edição) alarma o corte pendente com o timer parado, e a
 * rodada manual avisa ao delegar a um timer parado.
 *
 * #13733: o repost pela página (`linkedin_page_repost`) precisa da URN do vídeo
 * do perfil, que no corte só existe depois que o timer publica o perfil. A
 * execução que publica o `linkedin_profile` leva o repost autorizado junto no
 * `--only` (`companions`), e o publish-shorts o põe na fila do Worker com a URN
 * recém-gravada; se a fila recusar, alarme `repost-failed`.
 *
 * #13731: destino autorizado que não é do timer (API agendada, Buffer, passo
 * guiado, repost) e segue sem registro 3 h depois do horário (até 48 h) vira o
 * alarme `unregistered`, uma vez por corte, destino e plano.
 *
 * #15227: depois da publicação, o comentário do Short (`youtube_comment` do
 * `corte.json`): com o `youtube_shorts` no registro e o vídeo público, posta
 * pela API e deixa o pedido de fixação na fila do Neo (#15549); falha (ou 3 h
 * sem conseguir) vira alarme `urgente`. Estado em `_internal/06-youtube-comment.json`
 * (`scripts/lib/diaria/corte-youtube-comment.ts`): não comenta duas vezes.
 *
 * #15549: no fim de toda execução (com ou sem corte), a rede de segurança da fixação: pedido da
 * fila `data/youtube-pin-queue/` que a task do Neo não resolveu em 30 h (Neo
 * desligado, app fechado), ou falha cujo e-mail o Neo não conseguiu mandar,
 * vira alarme `urgente` (`staleYouTubePinRequests`; o fingerprint deduplica).
 *
 * #15411: o Instagram com o vídeo acima do teto da API na conta autora sai
 * pelo passo guiado (agendado à mão no instagram.com, #15406) e fica fora do
 * filho (antes virava `publish-failed` e, 3 h depois, `late`). Depois do
 * horário o timer lê as mídias recentes da conta AUTORA do corte e registra
 * como o `--mark instagram=URL` (permalink + id) o único Reel que casa
 * (`scripts/lib/diaria/corte-guided-instagram.ts`: vídeo, perto do horário,
 * legenda do corte). Nenhum: tenta na hora seguinte e, passadas 3 h, alarma
 * `guided-unregistered` uma vez; dois ou mais: `guided-ambiguous`, sem gravar.
 *
 * Uso: npx tsx scripts/shorts-corte-timer.ts [--corte SLUG] [--dry-run]
 *      npx tsx scripts/shorts-corte-timer.ts --corte SLUG --clear-sending DESTINO
 *   --dry-run: decide e imprime os comandos, sem publicar e sem alarme.
 *   --clear-sending: apaga a marca de envio do destino (não publica nada).
 *
 * Exit: 0 = feito, nada a fazer, esperando ou avisado; 1 = falha (publish,
 * alarme não entregue, exceção); 2 = uso.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, parseArgs, refuseDryRunValue, refuseDryRun } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { resolveEditionScheduledAt } from "./lib/edition-scheduled-at.ts";
import { notifyEditor, notifyEditorResultReachedEditor, type NotifySeverity } from "./lib/editor-notify.ts";
import { detectDataSyncBackend, type DataSyncBackend } from "./lib/exec-mode.ts";
import { is300Machine } from "./lib/machine-id.ts";
import { type ShortsTimerNotifyDeps, withEmailCredentialPreflight } from "./lib/diaria/shorts-timer-email-preflight.ts";
import { MAX_FIRE_LATENESS_MS } from "./lib/linkedin-personal.ts";
import { isDestinationDone, knownDestinationIds, loadShortsConfig, mp4DurationSeconds, parseShortsPublishedFile, type ShortPublishedEntry } from "./lib/diaria/short-video.ts";
import { CORTE_SPEC_FILE, CORTE_TIMER_LOCK_FILE, corteTimerDestinationsFor, CORTE_TIMER_TASK, CORTES_REL_DIR, corteBaseCommand, parseCorteSpec, resolveCorteVideo, type CorteSpec } from "./lib/diaria/short-corte.ts";
import { clearShortSendingAll, openSendingMarks, readShortsSending, type ShortSendingMark } from "./lib/diaria/shorts-sending-marker.ts";
import { SHORTS_TIMER_LOCK_STALE_MS } from "./lib/diaria/vertical-download-guard.ts";
import { corteApprovalCheck, corteAuthorizedDestinations, corteRevokedDestinations, corteTextSha256, type CorteContentFingerprint } from "./lib/diaria/short-corte.ts";
import { corteContentFingerprint } from "./lib/diaria/corte-content.ts";
import { corteHasMissingApprovedFiles, recoverCorteFilesFromR2, type CorteR2RecoverDeps } from "./lib/diaria/corte-r2-recover.ts";
import { loadR2UploadConfig } from "./lib/r2-object-upload.ts";
import { persistShortEntry, readShortsRegistry, readShortsRegistryRaws } from "./lib/diaria/shorts-published-store.ts";
import {
  CORTE_GUIDED_IG_DESTINATION,
  CORTE_GUIDED_IG_WINDOW_MS,
  corteInstagramAuthorPage,
  corteInstagramGuidedReason,
  corteInstagramVideoRef,
  decideCorteGuidedInstagram,
  formatCorteGuidedCandidates,
} from "./lib/diaria/corte-guided-instagram.ts";
import { corteUnscheduledDestinations } from "./lib/diaria/corte-owner-watch.ts";
import { acquireTimerLock } from "./lib/diaria/timer-lock.ts";
import { writeCorteTimerHeartbeat } from "./lib/diaria/corte-timer-heartbeat.ts";
import { alarmDelivery, emailPending, nextAlarmState, parseAlarmState } from "./lib/diaria/shorts-timer-alarm-state.ts";
import { publishConfirmArgs, publishConfirmSuffix } from "./lib/diaria/publish-confirm.ts";
import { CORTE_YT_COMMENT_STATE_FILE, CorteYoutubeCommentStateError, runCorteYoutubeCommentStep, type CorteYoutubeCommentDeps } from "./lib/diaria/corte-youtube-comment.ts";
import { attemptYouTubeComment, deliverYouTubeCommentNotice, youtubeCommentPublishLock, type CommentAttempt } from "./lib/diaria/youtube-comment.ts";
import { defaultYouTubeUploadDeps, missingYouTubeCredentials, YOUTUBE_STATE_REREAD_WARNING } from "./lib/diaria/youtube-upload.ts";
import { CORTE_COVER_REJECTED_WARNING } from "./lib/diaria/corte-first-frame-cover.ts";
import { sendPushNotification } from "./lib/push-notify.ts";
import {
  YT_PIN_QUEUE_REL_DIR,
  YT_PIN_STALE_ALARMED_FILE,
  YT_PIN_UNREADABLE_RUNS_TO_ALARM,
  enqueueYouTubePinRequest,
  youtubePinQueueLogLine,
  nextYouTubePinStaleAlarmed,
  parseYouTubePinStaleAlarmed,
  readYouTubePinQueue,
  staleYouTubePinRequests,
  type YouTubePinQueueRead,
  type YouTubePinStaleState,
} from "./lib/diaria/youtube-pin-comment.ts";
// Só tipo: importar o publish-shorts em runtime carregaria o .env no import.
import type { ShortsPlanItem } from "./publish-shorts.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[shorts-corte-timer]";
export { CORTES_REL_DIR, CORTE_TIMER_LOCK_FILE };
export const CORTE_TIMER_ALARM_STATE_FILE = "_internal/.shorts-corte-timer-alarm.json";
/** Depois disto o corte não é mais olhado (nem pra alarmar): o `late` já saiu dentro da janela. */
export const CORTE_TIMER_HORIZON_MS = 48 * 3_600_000;

/** Motivo do alarme — chave estável (dedup e fingerprint), nunca texto variável. */
export type CorteTimerAlarmKey =
  | "late"
  | "missing-video"
  | "credentials"
  | "public-video"
  | "invalid"
  | "publish-failed"
  /** Envio ambíguo (`send_unknown`): o post pode estar no ar. */
  | "send-unknown"
  /** O post saiu, mas o registro não foi gravado. */
  | "published-unregistered"
  /** #11795/#11742: a conta pode já ter o vídeo do corte (postado à mão, ou ambíguo): a conferência não deixou publicar. */
  | "account-check"
  /** #11795/#11742: a leitura da conta antes de publicar falhou (fail-closed). */
  | "account-read-failed"
  | "no-output"
  | "crash"
  /** #11912: vídeo ou capa mudou depois do "pode publicar": o timer não publica o arquivo novo. */
  | "content-changed"
  /** #11912: o corte tinha "pode publicar", ele caiu (plano/conteúdo mudou) e o horário chegou com destinos pendentes. */
  | "revoked"
  /** #11912: o "pode publicar" cita um destino que a config atual não conhece: nunca filtrado em silêncio. */
  | "unknown-destination"
  /** #11966: o publish-shorts passou do teto e foi morto: o envio pode ter saído sem registro. */
  | "child-timeout"
  /**
   * #11985: marca "envio em curso" sem desfecho, velha (processo morto no meio,
   * ex.: o filho morto pelo teto), num destino que o publish-shorts não confere
   * na conta (`linkedin_profile`): o timer não publica de novo até o editor liberar.
   */
  | "sending-orphan"
  /**
   * #13731: destino autorizado FORA dos do timer (API agendada, Buffer, passo
   * guiado, repost) ainda sem registro 3 h depois do horário: pode ter saído à
   * mão sem `--mark`, ou não saiu. Ninguém mais alarma esses destinos.
   */
  | "unregistered"
  /**
   * #13733: o vídeo do perfil saiu (ou ficou ambíguo) nesta execução, mas o
   * repost da página não foi para a fila do Worker. O timer não tenta de novo
   * sozinho (o perfil deixou de ser pendente).
   */
  | "repost-failed"
  /**
   * #15312: o Short subiu e foi registrado, mas a releitura do estado não o achou
   * público (privado, travado, não confirmado). O timer não tenta de novo (o
   * destino está registrado): o editor confere e publica no Studio.
   */
  | "published-not-public"
  /**
   * #15312: o estado do comentário do Short (`_internal/06-youtube-comment.json`)
   * está ilegível. Sem retry: o timer não comenta sem ele (duplicaria).
   */
  | "comment-state-unreadable"
  /**
   * #15411: Instagram guiado (vídeo acima do teto da API na conta autora): mais
   * de um Reel na conta casa com o corte. O timer não escolhe nem registra.
   */
  | "guided-ambiguous"
  /**
   * #15411: Instagram guiado sem Reel registrado 3 h depois do horário (nenhum
   * Reel casou, ou a leitura da conta falhou): pode ter saído com outra legenda,
   * ou não saiu.
   */
  | "guided-unregistered"
  /**
   * #15478: o post saiu e está registrado, mas a capa do 1º frame do corte foi
   * recusada no envio (o JPEG não tem o sha256 do sidecar: trocado à mão depois
   * da geração, fora da impressão digital do "pode publicar") e o destino saiu
   * com o frame automático. Sem retry: o destino está registrado.
   */
  | "cover-rejected";

/** O post pode estar (ou está) no ar: `acao`, e o corpo nunca manda publicar de novo. */
const MAYBE_PUBLISHED_KEYS: ReadonlySet<CorteTimerAlarmKey> = new Set([
  "send-unknown",
  "published-unregistered",
  "account-check",
  "child-timeout",
  "sending-orphan",
  "unregistered",
  "guided-ambiguous",
  "guided-unregistered",
]);

/**
 * #11985: destinos em que o publish-shorts confere a conta antes de publicar
 * (Instagram, `instagramTimerGate`; Threads pessoal, `threadsProfilePreflight`;
 * #15227: YouTube Shorts, a conferência do canal pelo título do corte antes do
 * upload, `existingVideoCheck`, e o `send_unknown` gravado antes dos bytes):
 * o post repetido é barrado ali, e a marca velha sem desfecho não segura o
 * destino (#12001). Fora desta lista (hoje só o `linkedin_profile`, e todo
 * destino novo até provar o contrário), marca velha sem desfecho segura.
 */
export const CORTE_ACCOUNT_RECHECK_DESTINATIONS: ReadonlySet<string> = new Set(["instagram", "threads_profile", "youtube_shorts"]);

/** Motivos em que a próxima execução (até 3 h depois do horário) tenta de novo sozinha. */
const RETRY_KEYS: ReadonlySet<CorteTimerAlarmKey> = new Set(["missing-video", "credentials", "public-video", "publish-failed", "account-read-failed", "no-output", "crash"]);

export function corteAlarmSeverity(key: CorteTimerAlarmKey): NotifySeverity {
  // #11912: autorização derrubada ou com destino desconhecido é decisão pendente do editor, não falha: urgência normal.
  // #15478: capa recusada é aviso sobre um post já no ar (com o frame automático), não falha de envio.
  return MAYBE_PUBLISHED_KEYS.has(key) || key === "revoked" || key === "unknown-destination" || key === "cover-rejected" ? "acao" : "urgente";
}

/** Destinos do timer que o config liga (#11911: a mesma lista que a vigia dos timers da edição usa). */
export const corteTimerDestinations = corteUnscheduledDestinations;

/**
 * #11912: alarme que acompanha a decisão, independente de publicar: destino
 * cujo "pode publicar" caiu e segue pendente (`revoked`) ou destino autorizado
 * que a config não conhece (`unknown-destination`). #11985: destino preso por
 * marca de envio sem desfecho (`sending-orphan`). Só no horário (até o
 * horizonte), como o `late`.
 */
export interface CorteTimerSideAlarm {
  destination: string;
  key: "revoked" | "unknown-destination" | "sending-orphan" | "unregistered";
  reason: string;
}

/**
 * #13733: o repost da página (`linkedin_page_repost`) depende da URN do vídeo
 * do perfil, que no corte só existe depois que o timer publica o perfil. Ele vai
 * junto no `--only` da execução que publica o `linkedin_profile`, e o
 * publish-shorts o põe na fila do Worker com a URN recém-gravada (#11121).
 */
export const CORTE_TIMER_REPOST_DESTINATION = "linkedin_page_repost";

/**
 * `guided` (#15411): destinos do timer que saem pelo passo guiado (o Instagram
 * acima do teto da API na conta autora), pendentes e com o horário já chegado
 * (até o horizonte). Ficam fora de `pending` (o filho não publica guiado e não
 * há `late` deles): o timer só procura o Reel na conta e registra.
 */
export type CorteTimerDecision =
  | { kind: "skip"; reason: string; alarms?: CorteTimerSideAlarm[]; guided?: string[] }
  | { kind: "wait"; reason: string; at: string }
  /** `inFlight` (#12001): destinos com envio em curso por outra rodada, fora de `pending` nesta execução. */
  | { kind: "late"; reason: string; at: string; pending: string[]; alarms?: CorteTimerSideAlarm[]; inFlight?: string[]; guided?: string[] }
  /**
   * `companions` (#13733): destinos que vão junto no `--only` porque dependem de um
   * pendente desta execução (o repost da página, do vídeo do perfil). Ficam fora de
   * `pending`: não alarmam `late`/`missing-video`/`content-changed` por conta própria.
   */
  | { kind: "publish"; at: string; pending: string[]; companions?: string[]; alarms?: CorteTimerSideAlarm[]; inFlight?: string[]; guided?: string[] };

/** Puro: o que fazer com um corte nesta execução, antes de tocar em qualquer API. */
export function decideCorteTimerRun(input: {
  config: unknown;
  spec: CorteSpec;
  /** Todos os arquivos do registro do corte (`readShortsRegistryRaws`). */
  registryRaws: ReadonlyArray<{ path: string; raw: string }>;
  /**
   * #12001: marcas "envio em curso" do corte (`readShortsSending`, todos os
   * escritores). Destino com marca aberta e recente (`corteInFlightDestinations`)
   * está sendo publicado por outra rodada agora: o timer não publica nem alarma
   * `late` nele nesta execução.
   */
  sendingMarks?: ReadonlyArray<ShortSendingMark>;
  /**
   * #13807: estado dos alarmes do corte (`CORTE_TIMER_ALARM_STATE_FILE`). O
   * `repost-failed` já entregue cobre o repost sem registro: o `unregistered`
   * dele não sai de novo (era um 2º e-mail sobre o mesmo problema).
   */
  alarmStateRaw?: string | null;
  /**
   * #15411: destinos do timer que, neste corte, saem pelo passo guiado
   * (`corteGuidedTimerDestinations`: o Instagram com o vídeo acima do teto da
   * API na conta autora). Ausente = nenhum.
   */
  guided?: readonly string[];
  now: Date;
}): CorteTimerDecision {
  const cfg = loadShortsConfig(input.config);
  if (!cfg.corteViaTimer) return { kind: "skip", reason: "publishing.shorts.corte_via_timer = false (a skill agenda a re-execução)" };
  const { spec } = input;
  // #11912: sem o "pode publicar" (gravado só pelo --publish --confirm-publish do corte) o
  // timer não publica nem alarma `late`: corte nunca aprovado não está atrasado.
  const authorized = corteAuthorizedDestinations(spec) ?? [];
  const revoked = corteRevokedDestinations(spec);
  const done = new Set<string>();
  const entries: ShortPublishedEntry[] = [];
  for (const { path, raw } of input.registryRaws) {
    // Registro ilegível lança: nunca vira "nada publicado" (duplicaria o post). #12998/#12999: o
    // `aammdd` do arquivo não é comparado com spec.date (o corte reagendado mantém o registro da data anterior).
    for (const e of parseShortsPublishedFile(raw, spec.date, path, { corte: true }).entries) {
      // #15461: a entrada cancelada (`--cancel`, #13000) fica no registro, mas o destino não está
      // no ar: segue pendente (o republicar reenvia, #15445) e o alarme de destino faltante vale.
      if (!e.cancelled_at) done.add(e.destination);
      entries.push(e);
    }
  }
  const inFlight = corteInFlightDestinations(input.sendingMarks ?? [], entries, input.now);
  // #11985: envio interrompido sem desfecho (ex.: filho morto pelo teto) num destino sem conferência da conta.
  const orphans = corteOrphanSendingMarks(input.sendingMarks ?? [], entries, input.now);
  const orphaned = new Set(orphans.map((m) => m.destination));
  const enabled = corteTimerDestinations(input.config);
  const at = resolveEditionScheduledAt(spec.date, spec.hhmm);
  const deltaMs = input.now.getTime() - Date.parse(at);
  const inWindow = deltaMs >= 0 && deltaMs <= CORTE_TIMER_HORIZON_MS;
  // #11912: lidos SEMPRE, mesmo com autorização (um --only menor depois da queda não silencia os outros).
  const alarms: CorteTimerSideAlarm[] = [];
  const known = knownDestinationIds(cfg);
  if (inWindow) {
    for (const d of authorized.filter((x) => !known.has(x))) {
      alarms.push({ destination: d, key: "unknown-destination", reason: `o "pode publicar" do corte cita ${d}, que a config atual não conhece: o timer não publica nada nele` });
    }
    // #11923: destino derrubado e depois renomeado na config também alarma (o `revoked` abaixo só vê os da config).
    for (const d of revoked.filter((x) => !known.has(x) && !authorized.includes(x) && !done.has(x))) {
      alarms.push({ destination: d, key: "unknown-destination", reason: `o "pode publicar" do ${d} caiu em ${spec.publish_revoked_at} e a config atual não conhece ${d}: o timer não publica nada nele` });
    }
    const lost = enabled.filter((d) => revoked.includes(d) && !authorized.includes(d) && !done.has(d));
    for (const d of lost) {
      alarms.push({
        destination: d,
        key: "revoked",
        reason: `o "pode publicar" do ${d} caiu em ${spec.publish_revoked_at} (${spec.publish_revoked_reason_kind === "plan" ? "o plano mudou" : "o vídeo/capa mudou, ou o texto aprovado"}) e ele não saiu: o timer não publica sem um novo --publish --confirm-publish`,
      });
    }
    for (const m of orphans.filter((x) => enabled.includes(x.destination) && authorized.includes(x.destination) && !done.has(x.destination))) {
      alarms.push({
        destination: m.destination,
        key: "sending-orphan",
        reason: `o envio de ${m.destination} começou em ${m.started_at} e ficou sem desfecho (processo encerrado no meio, ex.: o teto do filho): o post pode ter saído, e o timer não publica de novo este destino até a marca ser liberada`,
      });
    }
    // #13731: os destinos autorizados que não são do timer (API agendada, Buffer, passo guiado,
    // repost) saem pela rodada manual; se 3 h depois do horário seguem sem registro, ninguém avisava.
    if (deltaMs > MAX_FIRE_LATENESS_MS) {
      const timerDests = corteTimerDestinationsFor(cfg);
      const repostCovered = corteRepostFailedDelivered(input.alarmStateRaw ?? null, spec);
      for (const d of authorized.filter((x) => known.has(x) && !timerDests.includes(x) && !done.has(x) && !inFlight.has(x))) {
        if (d === CORTE_TIMER_REPOST_DESTINATION && repostCovered) continue;
        alarms.push({ destination: d, key: "unregistered", reason: corteUnregisteredReason(spec, d, deltaMs, done) });
      }
    }
  }
  const withAlarms = alarms.length ? { alarms } : {};
  if (!authorized.length) {
    const noAuth = 'sem o "pode publicar": o corte.json não tem publish_confirmed_at (só o --publish --confirm-publish do corte grava; o dry-run nunca autoriza, #11912)';
    if (!revoked.length) return { kind: "skip", reason: noAuth };
    if (deltaMs < 0) return { kind: "skip", reason: `${noAuth}; a autorização anterior caiu em ${spec.publish_revoked_at}: alarma no horário (${spec.hhmm} BRT) se não vier um novo "pode publicar"` };
    return { kind: "skip", reason: `${noAuth}; a autorização anterior caiu em ${spec.publish_revoked_at}`, ...withAlarms };
  }
  // #11912: só os destinos do --only autorizado; os deixados de fora nunca saem pelo timer.
  const allowed = enabled.filter((d) => authorized.includes(d));
  const unregistered = allowed.filter((d) => !done.has(d));
  if (!unregistered.length) {
    const left = enabled.filter((d) => !allowed.includes(d) && !done.has(d));
    return {
      kind: "skip",
      reason: `nenhum destino do timer pendente (todos registrados ou desligados no config)${left.length ? `; fora do "pode publicar" (--only autorizado): ${left.join(", ")}` : ""}`,
      ...withAlarms,
    };
  }
  // #12001: outra rodada (a manual da última hora antes do teto, #11996, ou um filho anterior do
  // timer) está publicando estes destinos agora: publicar junto duplicaria o post.
  const busy = unregistered.filter((d) => inFlight.has(d));
  // #11985: destino preso pela marca sem desfecho: nunca pendente (republicar duplicaria o post).
  const held = unregistered.filter((d) => !inFlight.has(d) && orphaned.has(d));
  // #15411: o passo guiado (Instagram acima do teto da API) não sai pelo filho: o timer só registra o Reel achado na conta.
  const guidedSet = new Set(input.guided ?? []);
  const guidedPending = unregistered.filter((d) => !inFlight.has(d) && !orphaned.has(d) && guidedSet.has(d));
  const pending = unregistered.filter((d) => !inFlight.has(d) && !orphaned.has(d) && !guidedSet.has(d));
  const withBusy = busy.length ? { inFlight: busy } : {};
  const withGuided = guidedPending.length && deltaMs >= 0 && deltaMs <= CORTE_TIMER_HORIZON_MS ? { guided: guidedPending } : {};
  if (!pending.length) {
    const parts = [
      ...(busy.length ? [`envio em curso por outra rodada (marca em _internal/06-shorts-sending*.json): ${busy.join(", ")}; a próxima execução relê o registro`] : []),
      ...(held.length ? [`envio sem desfecho, pode ter saído (#11985): ${held.join(", ")}; o timer não publica até a marca ser liberada (--clear-sending)`] : []),
      ...(guidedPending.length
        ? [`passo guiado (vídeo acima do teto da API): ${guidedPending.join(", ")}; ${deltaMs < 0 ? `o timer procura o Reel na conta depois das ${spec.hhmm} BRT` : "o timer procura o Reel na conta e registra"} (#15411)`]
        : []),
    ];
    return { kind: "skip", reason: parts.join("; "), ...withAlarms, ...withGuided };
  }
  if (deltaMs < 0) return { kind: "wait", reason: `antes do horário do corte (${spec.hhmm} BRT de ${spec.date})`, at };
  if (deltaMs > CORTE_TIMER_HORIZON_MS) return { kind: "skip", reason: `horário do corte passou há mais de ${CORTE_TIMER_HORIZON_MS / 3_600_000} h` };
  if (deltaMs > MAX_FIRE_LATENESS_MS) {
    return {
      kind: "late",
      at,
      pending,
      reason: `${spec.hhmm} BRT de ${spec.date} passou há ${Math.round(deltaMs / 60_000)} min (teto ${MAX_FIRE_LATENESS_MS / 3_600_000} h) e ${pending.join(", ")} não está registrado`,
      ...withAlarms,
      ...withBusy,
      ...withGuided,
    };
  }
  // #13733: o repost da página vai junto com o vídeo do perfil desta execução (precisa da URN dele).
  const companions =
    pending.includes("linkedin_profile") &&
    authorized.includes(CORTE_TIMER_REPOST_DESTINATION) &&
    known.has(CORTE_TIMER_REPOST_DESTINATION) &&
    !done.has(CORTE_TIMER_REPOST_DESTINATION) &&
    !inFlight.has(CORTE_TIMER_REPOST_DESTINATION)
      ? [CORTE_TIMER_REPOST_DESTINATION]
      : [];
  return { kind: "publish", at, pending, ...(companions.length ? { companions } : {}), ...withAlarms, ...withBusy, ...withGuided };
}

/** Puro (#13731): o motivo do alarme `unregistered`, com o que falta fazer em cada tipo de destino. */
export function corteUnregisteredReason(spec: Pick<CorteSpec, "date" | "hhmm">, destination: string, deltaMs: number, done: ReadonlySet<string>): string {
  const base = `${spec.hhmm} BRT de ${spec.date} passou há ${Math.round(deltaMs / 60_000)} min e ${destination}, autorizado no "pode publicar", não está no registro do corte`;
  if (destination === CORTE_TIMER_REPOST_DESTINATION) {
    return done.has("linkedin_profile")
      ? `${base}: o vídeo do perfil está registrado e o repost pela página não`
      : `${base}: o repost depende do vídeo do perfil (linkedin_profile), que também não está registrado`;
  }
  return `${base}: este destino sai pela rodada manual do corte (API agendada, Buffer ou passo guiado), não pelo timer`;
}

/**
 * Puro (#12001): destinos com envio em curso agora — marca "envio em curso"
 * (`06-shorts-sending*.json`, gravada pelo publish-shorts antes de cada envio,
 * #11741) ainda aberta (sem entrada no registro gravada depois dela,
 * `openSendingMarks`) e com até `SHORTS_TIMER_LOCK_STALE_MS` (90 min, a mesma
 * idade de lock velho). Marca mais velha é de processo que morreu no meio: não
 * conta como "em curso" (data ilegível também não, não há como saber a idade).
 * #11985: nos destinos sem conferência da conta ela segura o destino por outro
 * caminho (`corteOrphanSendingMarks`).
 */
export function corteInFlightDestinations(marks: ReadonlyArray<ShortSendingMark>, entries: ReadonlyArray<ShortPublishedEntry>, now: Date): Set<string> {
  const out = new Set<string>();
  for (const m of openSendingMarks(marks, entries)) {
    const started = Date.parse(m.started_at);
    if (Number.isNaN(started)) continue;
    if (now.getTime() - started <= SHORTS_TIMER_LOCK_STALE_MS) out.add(m.destination);
  }
  return out;
}

/**
 * Puro (#11985): marcas "envio em curso" sem desfecho e fora do "em curso"
 * (`corteInFlightDestinations`: mais velhas que 90 min ou com data ilegível)
 * em destino que o publish-shorts não confere na conta antes de publicar
 * (fora de `CORTE_ACCOUNT_RECHECK_DESTINATIONS`). O processo morreu no meio
 * (o filho morto pelo teto de 75 min, #11966, ou um crash): o post pode ter
 * saído, e republicar duplicaria. O destino fica preso até o editor conferir a
 * conta e registrar (`--mark`) ou liberar (`--clear-sending`).
 */
export function corteOrphanSendingMarks(marks: ReadonlyArray<ShortSendingMark>, entries: ReadonlyArray<ShortPublishedEntry>, now: Date): ShortSendingMark[] {
  const inFlight = corteInFlightDestinations(marks, entries, now);
  return openSendingMarks(marks, entries).filter((m) => !inFlight.has(m.destination) && !CORTE_ACCOUNT_RECHECK_DESTINATIONS.has(m.destination));
}

/**
 * Puro: argumentos do publish-shorts da rodada do timer. #11912:
 * `--require-corte-authorization` faz o filho só CONFERIR o "pode publicar"
 * (presente, cobre o `--only`, vídeo/capa iguais aos aprovados) e recusar com
 * exit 2 sem ele; nunca gravar autorização nova (o `--confirm-publish` do
 * timer não é decisão do editor).
 */
export function cortePublishArgs(spec: CorteSpec, pending: readonly string[]): string[] {
  return ["scripts/publish-shorts.ts", "--corte", spec.slug, "--only", pending.join(","), "--publish", "--now", ...publishConfirmArgs(spec.date), "--require-corte-authorization"];
}

export type CorteDestinationOutcome =
  | { destination: string; kind: "done"; detail: string }
  | { destination: string; kind: "wait"; detail: string }
  | { destination: string; kind: "alarm"; key: CorteTimerAlarmKey; detail: string };

type PlanAction = ShortsPlanItem["action"];

/** Puro: lê a saída do `publish-shorts.ts --corte SLUG --only … --publish` — um desfecho por destino pendente. */
export function interpretCorteTimerOutput(exitCode: number | null, stdout: string, pending: readonly string[], stderrTail = ""): CorteDestinationOutcome[] {
  let out: any;
  try {
    out = JSON.parse(stdout);
  } catch {
    const detail = `publish-shorts.ts sem JSON (exit ${exitCode})${stderrTail ? `. Fim do stderr:\n${stderrTail}` : ""}`;
    return pending.map((destination) => ({ destination, kind: "alarm", key: "no-output", detail }));
  }
  // #11912: o filho (`--require-corte-authorization`) recusou sem publicar nada: o motivo vira o alarme certo.
  if (typeof out?.authorization_refused === "string") {
    // #11923: o plano mudou no meio da rodada e o novo já tem o "pode publicar": a próxima execução publica.
    if (out.authorization_refused === "replanned") {
      const detail = `o plano mudou durante a rodada e o novo já está autorizado; sai na próxima execução: ${String(out.reason ?? "sem motivo")}`;
      return pending.map((destination) => ({ destination, kind: "wait", detail }));
    }
    const refused: Record<string, CorteTimerAlarmKey> = { revoked: "revoked", "content-changed": "content-changed", "missing-content": "missing-video", "spec-unreadable": "crash" };
    // #11923: motivo desconhecido (timer e filho em versões diferentes) não vira "revoked" enganoso.
    const key = refused[out.authorization_refused] ?? "crash";
    const detail = `o publish-shorts recusou sem publicar (${out.authorization_refused}): ${String(out.reason ?? "sem motivo")}`;
    return pending.map((destination) => ({ destination, kind: "alarm", key, detail }));
  }
  return pending.map((destination): CorteDestinationOutcome => {
    const result = Array.isArray(out?.results) ? out.results.find((r: any) => r?.destination === destination) : undefined;
    // #13733: o repost acompanha o perfil; sem resultado próprio, o desfecho depende do que o perfil fez nesta execução.
    if (!result && destination === CORTE_TIMER_REPOST_DESTINATION) {
      const repost = interpretCorteRepostWithoutResult(out, exitCode);
      if (repost) return repost;
    }
    if (result) {
      const e = result.entry;
      const where = e ? (e.url ?? e.id) : "";
      if (result.ok && e) {
        if (e.status === "send_unknown") return { destination, kind: "alarm", key: "send-unknown", detail: `envio ambíguo (${e.id}): ${(result.warnings ?? []).join("; ") || "sem detalhe"}` };
        // #15312: o Short saiu e está registrado, mas a releitura não o achou público: nunca `done` em silêncio.
        const notPublic = destination === "youtube_shorts" ? (result.warnings ?? []).find((w: unknown) => String(w).startsWith(YOUTUBE_STATE_REREAD_WARNING)) : undefined;
        if (notPublic !== undefined) {
          return { destination, kind: "alarm", key: "published-not-public", detail: `o Short foi enviado e registrado (${where}), mas a releitura não o achou público: ${String(notPublic)}` };
        }
        // #15478: a capa do 1º frame foi recusada (sha256 fora do sidecar): o post saiu com o frame automático, nunca `done` em silêncio.
        const coverRejected = (result.warnings ?? []).find((w: unknown) => String(w).startsWith(CORTE_COVER_REJECTED_WARNING));
        if (coverRejected !== undefined) {
          return { destination, kind: "alarm", key: "cover-rejected", detail: `publicado (${e.status} ${where}) com o frame automático: ${String(coverRejected)}` };
        }
        return { destination, kind: "done", detail: `${result.alreadyRegistered ? "já registrado" : "publicado"}: ${e.status} ${where}` };
      }
      if (e) return { destination, kind: "alarm", key: "published-unregistered", detail: `o post SAIU (${where}), mas o registro não foi gravado: ${result.error ?? "?"}` };
      // #11795/#11742: a conferência da conta (Instagram) ou do perfil (Threads) não deixou publicar.
      if (result.cause === "preflight") {
        return result.preflight === "read-failed"
          ? { destination, kind: "alarm", key: "account-read-failed", detail: `a conferência da conta antes de publicar falhou: ${result.error ?? "?"}` }
          : { destination, kind: "alarm", key: "account-check", detail: `a conta pode já ter o vídeo do corte: ${result.error ?? "?"}` };
      }
      return { destination, kind: "alarm", key: "publish-failed", detail: String(result.error ?? "falha sem mensagem") };
    }
    const item = Array.isArray(out?.items) ? out.items.find((i: any) => i?.destination === destination) : undefined;
    if (!item) return { destination, kind: "alarm", key: "publish-failed", detail: `plano sem o destino ${destination} (exit ${exitCode})` };
    const detail = String(item.detail ?? "");
    const action = item.action as PlanAction;
    switch (action) {
      case "skip_done":
        return { destination, kind: "done", detail: "já registrado" };
      case "pending_schedule":
        return { destination, kind: "wait", detail: detail || "antes do horário" };
      case "skip_late":
        return { destination, kind: "alarm", key: "late", detail };
      case "skip_missing_credentials":
        return item.cause === "public_video"
          ? { destination, kind: "alarm", key: "public-video", detail: `sem URL pública do vertical no 300: ${detail}` }
          : { destination, kind: "alarm", key: "credentials", detail: `sem credencial no 300: ${detail}` };
      case "skip_invalid":
        return { destination, kind: "alarm", key: "invalid", detail: `texto/plano inválido: ${detail}` };
      case "guided":
        // #15312: o passo guiado do YouTube Studio só sai do plano sem a credencial YOUTUBE_* do 300.
        if (destination === "youtube_shorts") {
          return { destination, kind: "alarm", key: "credentials", detail: `sem credencial do YouTube no 300 (o plano caiu no passo guiado do Studio): ${detail}` };
        }
        return { destination, kind: "alarm", key: "publish-failed", detail: `plano com ${action} e sem resultado do ${destination} (exit ${exitCode})${detail ? `: ${detail}` : ""}` };
      case "skip_delegated":
      case "publish":
      case "enqueue":
      case "buffer":
        return { destination, kind: "alarm", key: "publish-failed", detail: `plano com ${action} e sem resultado do ${destination} (exit ${exitCode})${detail ? `: ${detail}` : ""}` };
      default: {
        const unknown: never = action;
        return { destination, kind: "alarm", key: "publish-failed", detail: `ação inesperada do plano: ${String(unknown)} (exit ${exitCode})` };
      }
    }
  });
}

/**
 * Puro (#13733): desfecho do repost da página sem resultado próprio na saída do
 * publish-shorts. `null` = segue a regra geral (ex.: `skip_done`).
 *   - `guided`: o perfil saiu, mas a fila do Worker recusou (sem segredo da
 *     página, URN ilegível, falha): alarme `repost-failed` com o motivo, que o
 *     publish-shorts põe no `detail` do item.
 *   - `skip_invalid` com o perfil falhando nesta execução (sem entrada): espera;
 *     a próxima execução publica o perfil e leva o repost de novo.
 *   - `skip_invalid` por outro motivo (perfil em `send_unknown`, cadeia velha):
 *     alarme `repost-failed`; o perfil sai da fila do timer e ninguém mais
 *     levaria o repost.
 */
export function interpretCorteRepostWithoutResult(out: any, exitCode: number | null): CorteDestinationOutcome | null {
  const destination = CORTE_TIMER_REPOST_DESTINATION;
  const item = Array.isArray(out?.items) ? out.items.find((i: any) => i?.destination === destination) : undefined;
  if (!item) return null;
  const detail = String(item.detail ?? "");
  if (item.action === "guided") {
    return { destination, kind: "alarm", key: "repost-failed", detail: `o repost não foi para a fila do Worker (exit ${exitCode}): ${detail || "sem detalhe"}` };
  }
  if (item.action === "skip_invalid") {
    const profile = Array.isArray(out?.results) ? out.results.find((r: any) => r?.destination === "linkedin_profile") : undefined;
    if (profile && !profile.ok && !profile.entry) {
      return { destination, kind: "wait", detail: `o vídeo do perfil falhou nesta execução; o repost vai junto na próxima: ${detail}` };
    }
    return { destination, kind: "alarm", key: "repost-failed", detail: `o repost ficou sem sair: ${detail || "sem detalhe"}` };
  }
  return null;
}

/** Puro: corpo do alarme, por motivo, com os comandos já com o corte. */
export function buildCorteTimerAlarm(input: { spec: CorteSpec; destination: string; key: CorteTimerAlarmKey; reason: string }): { subject: string; body: string } {
  const { spec, destination, key, reason } = input;
  const base = corteBaseCommand(spec.slug);
  const mark = `\`${base} --mark ${destination}=URL\``;
  // #11964: até 3 h depois do horário o publish-shorts manual delega os destinos do timer (não publica
  // em dobro com ele): "publicar agora" é rodar o próprio timer no 300. Depois das 3 h (`late`) o timer
  // não publica mais, e aí sim o publish-shorts com --now.
  const manual =
    key === "late"
      ? `\`${base} --only ${destination} --publish --now ${publishConfirmSuffix(spec.date)}\``
      : `\`npx tsx scripts/shorts-corte-timer.ts --corte ${spec.slug}\``;
  const lines = [
    `Achado automático da task \`${CORTE_TIMER_TASK}\` (\`scripts/shorts-corte-timer.ts\`, #11795).`,
    "",
    `Corte: "${spec.title}" (${spec.slug}), ${spec.hhmm} BRT de ${spec.date}. Destino: ${destination}.`,
    `Motivo (${key}): ${reason}`,
    "",
  ];
  let subject: string;
  if (key === "guided-ambiguous" || key === "guided-unregistered") {
    // #15411: o Instagram guiado nunca sai pelo timer; ele só registra o Reel único achado na conta autora.
    lines.push(
      "O Instagram deste corte sai pelo passo guiado (vídeo acima do teto da API na conta autora): o timer não publica, só registra sozinho o Reel quando acha UM na conta autora com a legenda do corte perto do horário.",
      "Confira a conta autora antes de qualquer coisa; NÃO poste de novo sem conferir.",
      `- Se o Reel do corte está lá: registre com ${mark}.`,
      `- Se não está: poste (ou agende) pelo instagram.com, como no Passo 5 da \`/diaria-serie-vertical\`, e registre com ${mark} depois de ir ao ar.`,
      key === "guided-ambiguous"
        ? "O timer não registra enquanto houver mais de um candidato; registrado o certo, ele para de procurar."
        : `O timer segue procurando a cada hora, até ${CORTE_TIMER_HORIZON_MS / 3_600_000} h depois do horário, e registra sozinho se o Reel aparecer; este aviso sai uma vez.`,
    );
    subject =
      key === "guided-ambiguous"
        ? `[diar.ia.br] Corte "${spec.slug}": mais de um Reel candidato no ${destination} (registro guiado)`
        : `[diar.ia.br] Corte "${spec.slug}": Reel guiado do ${destination} sem registro 3 h depois do horário`;
    return { subject, body: lines.join("\n") };
  }
  if (key === "unregistered") {
    // #13731: destino fora do timer: nem o timer nem rodar o timer publicam.
    const repost = destination === CORTE_TIMER_REPOST_DESTINATION;
    lines.push(
      "Confira a conta antes de qualquer coisa; NÃO poste de novo sem conferir.",
      `- Se o post do corte está lá (saiu à mão, ou pela plataforma, sem registro): registre com ${mark}.`,
      repost
        ? `- Se não está: com o vídeo do perfil já registrado, \`${base} --only ${destination} --publish ${publishConfirmSuffix(spec.date)}\` põe o repost na fila do Worker (#11121); sem a fila, reposte à mão como a página e registre com ${mark}.`
        : `- Se não está e o post ainda deve sair: \`${base} --only ${destination} --publish --now ${publishConfirmSuffix(spec.date)}\` (destino de API) ou o passo guiado do plano, e registre com ${mark}.`,
      "O timer avisa uma vez por corte, destino e plano; ele não publica este destino.",
    );
    subject = `[diar.ia.br] Corte "${spec.slug}" sem registro no ${destination} 3 h depois do horário`;
    return { subject, body: lines.join("\n") };
  }
  if (key === "repost-failed") {
    lines.push(
      "O vídeo do perfil saiu pelo timer (ou ficou em envio ambíguo), mas o repost pela página diar.ia.br não foi para a fila do Worker. O timer não tenta de novo sozinho.",
      "O que fazer:",
      `- Com o vídeo do perfil registrado (confira o perfil; se ambíguo, registre com \`${base} --mark linkedin_profile=URL\`): \`${base} --only ${destination} --publish ${publishConfirmSuffix(spec.date)}\` tenta a fila do Worker de novo.`,
      `- Se a fila recusar de novo (Worker sem o token da página, #8816): reposte à mão como a página e registre com ${mark}.`,
    );
    subject = `[diar.ia.br] Corte "${spec.slug}": repost pela página não saiu (${key})`;
    return { subject, body: lines.join("\n") };
  }
  if (key === "published-not-public") {
    lines.push(
      "O Short subiu pelo timer e está no registro do corte, mas a releitura do YouTube não o achou público (privado, travado ou estado não confirmado). O timer não tenta de novo sozinho e NÃO é para postar de novo.",
      "O que fazer:",
      "- Abra o YouTube Studio, confira o vídeo do Short e, se estiver privado ou travado, publique (Visibilidade: Público).",
      ...(spec.youtube_comment ? ["- O comentário do Short só sai depois de o vídeo ficar público: o timer segue tentando por 3 h depois do horário e avisa se esgotar; passado isso, comente à mão."] : []),
    );
    subject = `[diar.ia.br] Corte "${spec.slug}": o Short subiu, mas não está público (${key})`;
    return { subject, body: lines.join("\n") };
  }
  if (key === "cover-rejected") {
    lines.push(
      "O post saiu pelo timer e está no registro do corte, mas a capa do 1º frame foi recusada no envio: o JPEG no disco não é o que o publish-shorts gerou (sha256 diferente do sidecar `_internal/04-youtube-short-capa.first-frame.json`). O destino saiu com o frame automático. O timer não tenta de novo e NÃO é para postar de novo.",
      "A capa trocada à mão fica fora da impressão digital do \"pode publicar\" (#11912), por isso o envio não a usa.",
      "O que fazer:",
      "- Se o frame automático serve: nada.",
      `- Se a capa importa: troque a capa do post na plataforma, à mão. Para os próximos cortes, a capa própria entra com \`${base} --cover JPG\` antes do --publish (vira capa manual e entra no "pode publicar").`,
    );
    subject = `[diar.ia.br] Corte "${spec.slug}": ${destination} saiu sem a capa (capa do 1º frame recusada)`;
    return { subject, body: lines.join("\n") };
  }
  if (key === "comment-state-unreadable") {
    lines.push(
      `O estado do comentário do Short (data/cortes/${spec.slug}/${CORTE_YT_COMMENT_STATE_FILE}) está ilegível ou inválido, e o timer não comenta sem ele (poderia comentar duas vezes). O timer não tenta de novo sozinho.`,
      "O que fazer:",
      "- Confira no vídeo do Short se o comentário já está lá.",
      "- Se está: conserte o JSON ou apague o arquivo (sem ele o timer relê os comentários do canal, reconhece o seu e só pede a fixação ao Neo, sem comentar de novo).",
      "- Se não está: apague o arquivo e o timer comenta na próxima execução, ou comente à mão e apague o arquivo.",
    );
    subject = `[diar.ia.br] Corte "${spec.slug}": estado do comentário do Short ilegível (${key})`;
    return { subject, body: lines.join("\n") };
  }
  if (MAYBE_PUBLISHED_KEYS.has(key)) {
    lines.push("Confira a conta antes de qualquer coisa; NÃO poste de novo sem conferir.", `- Se o vídeo do corte está lá: registre com ${mark}.`);
    if (key === "sending-orphan") {
      // #11985: enquanto a marca existir o timer não publica este destino; rodar o timer não adianta.
      lines.push(
        `- Se não está: libere o destino com \`${corteClearSendingCommand(spec.slug, destination)}\` (no 300) e o timer publica na próxima execução, até 3 h depois do horário; passadas as 3 h, depois de liberar, com \`${base} --only ${destination} --publish --now ${publishConfirmSuffix(spec.date)}\`.`,
      );
    } else {
      lines.push(
        `- Se não está: publique com ${manual} (no 300; até 3 h depois do horário, passadas as 3 h com \`${base} --only ${destination} --publish --now ${publishConfirmSuffix(spec.date)}\`) e confira.`,
      );
    }
    if (key === "send-unknown" && destination === "youtube_shorts" && spec.youtube_comment) {
      // #15312: o comentário do Short espera o registro; o timer avisa à parte, mas o editor lê isto primeiro.
      lines.push(`- O corte tem comentário pendente (youtube_comment): ele só sai depois de o Short estar registrado (${mark}); depois disso o timer comenta e pede a fixação ao Neo (#15549). Sem registrar, comente e fixe à mão.`);
    }
    if (key === "account-check") {
      lines.push(`- Se o vídeo que a conferência acusou é de outra edição ou outro corte, a publicação pelo script vai parar no mesmo ponto: poste à mão e registre com ${mark}.`);
    }
    subject = `[diar.ia.br] Corte "${spec.slug}" no ${destination}: conferir a conta (${key})`;
  } else {
    if (key === "late") lines.push("Passadas 3 h do horário do corte o timer NÃO publica mais sozinho.");
    if (key === "revoked") {
      lines.push(
        'O corte tinha o "pode publicar", mas ele caiu quando o plano (título, gancho, horário, data, vídeo) ou o conteúdo (vídeo/capa) mudou, e o timer não publica o plano novo sem uma nova confirmação.',
        `Se o plano atual está certo, dê o "pode publicar" de novo: \`${base} --only ${destination} --publish --confirm-publish ${spec.date}\` (publica o que a API publica na hora; o resto fica com o timer, até 3 h depois do horário).`,
        `Passadas 3 h do horário o timer não publica mais, nem com o "pode publicar" novo: publique à mão com \`${base} --only ${destination} --publish --now --confirm-publish ${spec.date}\` (no 300), ou poste à mão e registre com ${mark}.`,
      );
    }
    if (key === "unknown-destination") {
      lines.push(
        `O "pode publicar" do corte cita ${destination}, que não existe na config atual (\`publishing.shorts\`): o timer não publica nada nele.`,
        `Se o destino mudou de nome, dê o "pode publicar" com o nome atual (\`${base} --only {destino} --publish --confirm-publish ${spec.date}\`).`,
      );
    }
    if (key === "content-changed") {
      lines.push(
        'O vídeo ou a capa na pasta do corte não é o arquivo aprovado no "pode publicar" (re-export, outro --from-drive, outra --cover), ou o título, gancho ou legendas foram editados à mão no corte.json. O timer não publica conteúdo que o editor não aprovou.',
        `Confira o arquivo e o corte.json. Se o novo está certo, dê o "pode publicar" de novo: \`${base} --only ${destination} --publish --confirm-publish ${spec.date}\`. Se não, volte o arquivo ou o texto aprovado: o timer confere de novo a cada hora, até 3 h depois do horário.`,
      );
    }
    if (key === "missing-video") lines.push(`O vídeo do corte (${spec.video}) ou a capa aprovada não está nesta máquina (sync do Drive atrasado?): copie para a pasta do corte em data/cortes/${spec.slug}/ ou rode de novo com --from-drive.`);
    if (key === "public-video") lines.push("O destino recebe o vídeo por URL pública: confira os secrets do R2 (`SHORTS_R2_*`) no `.env` do 300.");
    if (key === "credentials") lines.push("Confira a credencial do destino no `.env` do 300 (LINKEDIN_PERSONAL_*, THREADS_PERSONAL_*, INSTAGRAM_*; YouTube: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN, YOUTUBE_CHANNEL_ID).");
    if (RETRY_KEYS.has(key)) lines.push("O timer volta a tentar sozinho de hora em hora até 3 h depois do horário do corte; resolvida a causa, não precisa fazer nada.");
    lines.push("O que fazer:", `- Publicar agora: ${manual} (no 300).`, `- Ou postar à mão e registrar com ${mark}.`);
    subject = `[diar.ia.br] Corte "${spec.slug}" não saiu no ${destination} pelo timer do 300 (${key})`;
  }
  return { subject, body: lines.join("\n") };
}

/** #11985: comando que libera o destino preso por marca de envio sem desfecho. */
export function corteClearSendingCommand(slug: string, destination: string): string {
  return `npx tsx scripts/shorts-corte-timer.ts --corte ${slug} --clear-sending ${destination}`;
}

/**
 * #11985: `--clear-sending DEST` — apaga a marca "envio em curso" de DEST em
 * todos os arquivos de marcas do corte, depois de o editor conferir na conta
 * que o envio interrompido não saiu. Não publica nada. Devolve o exit code.
 */
export function clearCorteSending(dir: string, destination: string, log: (line: string) => void = console.log): number {
  const specPath = join(dir, CORTE_SPEC_FILE);
  const spec = parseCorteSpec(readFileSync(specPath, "utf8"), specPath);
  const removed = clearShortSendingAll(dir, spec.date, destination);
  log(
    removed
      ? `${LOG_PREFIX} ${spec.slug}: ${removed} marca(s) de envio de ${destination} apagada(s); a próxima execução do timer publica o destino se ele seguir pendente e autorizado`
      : `${LOG_PREFIX} ${spec.slug}: nenhuma marca de envio de ${destination} — nada a liberar`,
  );
  return 0;
}

/**
 * #11912 (E): id do alarme (dedup e fingerprint). `revoked` e
 * `content-changed` levam a variante (a data da queda; o sha256 do arquivo
 * atual): uma 2ª queda, ou um 2º arquivo trocado, avisa de novo em vez de
 * cair no "já avisado" da 1ª. #11923: `late` e `missing-video` levam a data e
 * o horário do plano (replanejar o corte para outro dia avisa de novo);
 * `unknown-destination`, a data da autorização (ou da queda) que cita o nome.
 * #11967: todo motivo sem variante própria leva a do plano; o `todos:crash` do
 * `main`, o dia da execução (`corteCrashAlarmVariant`), só até o horizonte
 * de 48 h (#11995; depois, variante fixa).
 */
export function corteAlarmId(destination: string, key: CorteTimerAlarmKey, variant?: string): string {
  return variant ? `${destination}:${key}:${variant}` : `${destination}:${key}`;
}

/** Puro (#11912): a variante do id do alarme por motivo (ver `corteAlarmId`). */
export function corteAlarmVariant(key: CorteTimerAlarmKey, spec: CorteSpec, content: CorteContentFingerprint | null): string | undefined {
  if (key === "revoked") return spec.publish_revoked_at ?? spec.publish_confirmed_at ?? corteAlarmPlanVariant(spec);
  if (key === "content-changed" && content) {
    const files = `${(content.video_sha256 ?? "sem-video").slice(0, 12)}-${(content.cover_sha256 ?? "sem-capa").slice(0, 12)}`;
    // #15245: texto editado à mão: cada texto novo avisa de novo.
    const approved = spec.publish_confirmed_content?.text_sha256;
    const text = corteTextSha256(spec);
    return approved !== undefined && approved !== text ? `${files}-${text.slice(0, 12)}` : files;
  }
  if (key === "unknown-destination") return spec.publish_confirmed_at ?? spec.publish_revoked_at ?? corteAlarmPlanVariant(spec);
  // #11923 (late, missing-video) e #11967 (todos os demais): a data e o horário do plano. O estado
  // dos alarmes fica na pasta do corte (por slug, não por data): sem a variante, o mesmo motivo
  // num corte replanejado para outro dia caía no "já avisado" do plano antigo.
  return corteAlarmPlanVariant(spec);
}

/**
 * Puro (#13807): o `repost-failed` do repost da página, neste plano do corte,
 * já chegou ao editor? Só o entregue conta: com o e-mail pendente o
 * `repost-failed` não volta (o perfil saiu da fila do timer), e o
 * `unregistered` é o que ainda avisa.
 */
export function corteRepostFailedDelivered(stateRaw: string | null, spec: CorteSpec): boolean {
  const state = parseAlarmState(stateRaw);
  const id = corteAlarmId(CORTE_TIMER_REPOST_DESTINATION, "repost-failed", corteAlarmVariant("repost-failed", spec, null));
  return state.alarmed.includes(id) && !state.emailPending.includes(id);
}

/** #11967: variante do plano (`{data}-{hh:mm}`); `undefined` só sem data nem horário (spec sintética). */
function corteAlarmPlanVariant(spec: Pick<CorteSpec, "date" | "hhmm">): string | undefined {
  return spec.date || spec.hhmm ? `${spec.date}-${spec.hhmm}` : undefined;
}

/** #11995: variante fixa do `todos:crash` de corte parado além do horizonte (avisa uma vez só). */
export const CORTE_CRASH_STALE_VARIANT = "alem-do-horizonte";

/**
 * Puro (#11967): variante do alarme `todos:crash` do `main` (exceção antes de
 * ler o corte, sem plano conhecido): o dia UTC da execução. Avisa de novo a
 * cada dia em que o corte segue quebrado, em vez de uma única vez na vida do corte.
 *
 * #11995: só dentro do horizonte do timer (`CORTE_TIMER_HORIZON_MS`, 48 h),
 * contado da última mudança da pasta do corte (`lastChangeMs`, ver
 * `corteLastChangeMs`). Corte antigo quebrado (ex.: `corte.json` de agosto
 * corrompido por conflito do OneDrive) já não publica nada e lançaria em toda
 * execução: com a variante diária, um alarme urgente novo por dia, para sempre.
 * Além do horizonte a variante é fixa e o alarme sai uma vez só. Editar o
 * corte (replanejar, consertar) renova a mtime e volta à variante diária.
 * `lastChangeMs` ausente (stat falhou) mantém a diária: na dúvida, avisa.
 */
export function corteCrashAlarmVariant(now: Date, lastChangeMs?: number | null): string {
  if (typeof lastChangeMs === "number" && Number.isFinite(lastChangeMs) && now.getTime() - lastChangeMs > CORTE_TIMER_HORIZON_MS) {
    return CORTE_CRASH_STALE_VARIANT;
  }
  return now.toISOString().slice(0, 10);
}

/**
 * #11995: instante da última mudança do corte, para o horizonte do
 * `todos:crash`: a mtime do `corte.json` (o arquivo que o editor edita e que o
 * `--publish --confirm-publish` regrava), ou a da pasta se o `corte.json` não
 * responde ao stat. `null` se nenhum dos dois responde.
 */
export function corteLastChangeMs(dir: string): number | null {
  for (const p of [join(dir, CORTE_SPEC_FILE), dir]) {
    try {
      return statSync(p).mtimeMs;
    } catch {
      // tenta o próximo; sem nenhum, `null` (variante diária).
    }
  }
  return null;
}

/** Abre (ou reaproveita) a issue do alarme, manda o e-mail e grava o estado. `true` = entregue (ou já coberto). */
export async function corteAlarm(
  dir: string,
  spec: CorteSpec,
  destination: string,
  key: CorteTimerAlarmKey,
  reason: string,
  notifyDeps: ShortsTimerNotifyDeps,
  variant?: string,
): Promise<boolean> {
  const statePath = join(dir, CORTE_TIMER_ALARM_STATE_FILE);
  const stateRaw = existsSync(statePath) ? readFileSync(statePath, "utf8") : null;
  const id = corteAlarmId(destination, key, variant);
  const state = parseAlarmState(stateRaw);
  if (state.alarmed.includes(id) && !state.emailPending.includes(id)) {
    console.log(`${LOG_PREFIX} ${spec.slug}: alarme "${id}" já avisado — não repete`);
    return true;
  }
  const { subject, body } = buildCorteTimerAlarm({ spec, destination, key, reason });
  const res = await notifyEditor(
    withEmailCredentialPreflight(
      { check: "shorts-corte-timer", fingerprint: `${spec.slug}:${id}`, severity: corteAlarmSeverity(key), family: "evento", subject, body, forceEmail: emailPending(stateRaw, id) },
      notifyDeps,
    ),
    notifyDeps,
  );
  const delivery = alarmDelivery(res);
  const next = nextAlarmState(stateRaw, spec.date, id, delivery);
  if (next !== null) {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileAtomic(statePath, next);
  }
  if (delivery.kind !== "delivered") {
    console.error(`${LOG_PREFIX} ${spec.slug}: alarme "${id}" NÃO entregue — ${delivery.error}; tenta de novo na próxima execução`);
    return false;
  }
  console.log(`${LOG_PREFIX} ${spec.slug}: alarme "${id}" ${res.issue?.action ?? "registrado"}${res.issue?.url ? ` ${res.issue.url}` : ""}${res.emailSent ? " (e-mail enviado)" : ""}`);
  return true;
}

/** I/O da execução, injetável nos testes. */
export interface CorteTimerRunDeps {
  config: unknown;
  now: Date;
  /** Roda `npx tsx <args>` (o publish-shorts). `timedOut` (#11966): morto pelo teto. */
  runScript: (args: string[]) => CorteTimerChildRun;
  notify: ShortsTimerNotifyDeps;
  /** Teste: troca o alarme real (notifyEditor). `variant`: ver `corteAlarmId`. */
  alarm?: (dir: string, spec: CorteSpec, destination: string, key: CorteTimerAlarmKey, reason: string, variant?: string) => Promise<boolean>;
  /**
   * #12473: acesso ao R2 para baixar o vídeo/capa aprovados que faltam nesta
   * máquina (`recoverCorteFilesFromR2`). `null`/ausente = sem recuperação (o
   * `missing-video` de antes); `missing` lista as vars que faltam no `.env`.
   */
  r2?: CorteR2RecoverDeps | { missing: string[] } | null;
  /**
   * #15227: comentário do Short do corte (`youtube_comment` no `corte.json`),
   * depois do passo de publicação. Ausente = passo desligado (testes antigos).
   */
  youtubeComment?: CorteYoutubeCommentDeps;
  /**
   * #15411: leitura das mídias recentes da conta autora do Reel guiado. Ausente
   * = passo desligado (testes antigos): o Instagram guiado só fica fora do filho.
   */
  guidedInstagram?: CorteGuidedInstagramDeps;
  /** #15411: duração (s) de um MP4 do disco; `null` = ilegível. Ausente = lê o arquivo (`mp4DurationSeconds`). */
  videoDurationSeconds?: (path: string) => number | null;
}

/** #15411: I/O do registro automático do Reel guiado (só leitura da conta; nunca publica). */
export interface CorteGuidedInstagramDeps {
  /**
   * Lê as mídias recentes da conta autora (`authorPage`: slug da página com o
   * Instagram vinculado, ou `null` = a conta da diar.ia.br do env), da mais
   * nova para a mais velha, até `sinceIso`. Lança se a conta não puder ser lida.
   */
  readMedia: (authorPage: string | null, sinceIso: string) => Promise<{ data: unknown[]; windowCovered: boolean; account: string }>;
}

function readMp4Duration(path: string): number | null {
  try {
    return mp4DurationSeconds(readFileSync(path));
  } catch {
    return null;
  }
}

/**
 * #15411: destinos do timer que, neste corte e nesta execução, saem pelo passo
 * guiado: o Instagram autorizado, ligado e sem registro, com o vídeo acima do
 * teto da API na conta autora (`corteInstagramGuidedReason`, a regra do plano do
 * publish-shorts). Só lê o vídeo com o horário chegado e dentro do horizonte
 * (antes disso a decisão espera de qualquer jeito). Vídeo ausente nesta
 * máquina (o 300): a duração aprovada no `--publish` (#15491,
 * `publish_confirmed_content.instagram_duration_seconds`). Sem ela, ou com a
 * duração ilegível = não guiado (segue o caminho de sempre: o filho e seus alarmes).
 */
export function corteGuidedTimerDestinations(dir: string, spec: CorteSpec, deps: Pick<CorteTimerRunDeps, "config" | "now" | "videoDurationSeconds">): string[] {
  const deltaMs = deps.now.getTime() - Date.parse(resolveEditionScheduledAt(spec.date, spec.hhmm));
  if (!(deltaMs >= 0 && deltaMs <= CORTE_TIMER_HORIZON_MS)) return [];
  if (!(corteAuthorizedDestinations(spec) ?? []).includes(CORTE_GUIDED_IG_DESTINATION)) return [];
  if (!corteTimerDestinations(deps.config).includes(CORTE_GUIDED_IG_DESTINATION)) return [];
  if (isDestinationDone(readShortsRegistry(dir, spec.date), CORTE_GUIDED_IG_DESTINATION)) return [];
  const path = resolveCorteVideo(dir, corteInstagramVideoRef(spec));
  // #15491: o mp4 do Instagram não chega ao 300 pelo `data/` e o do guiado nem sobe ao R2 (dono `agent`).
  // Sem o arquivo, vale a duração que o `--publish` confirmado mediu; sem ela (autorização antiga), não guiado.
  const duration = existsSync(path) ? (deps.videoDurationSeconds ?? readMp4Duration)(path) : spec.publish_confirmed_content?.instagram_duration_seconds;
  if (duration === undefined) return [];
  return corteInstagramGuidedReason(deps.config, spec, duration) ? [CORTE_GUIDED_IG_DESTINATION] : [];
}

/**
 * #15411: registra sozinho o Reel guiado do corte. Depois do horário, lê as
 * mídias recentes da conta AUTORA do corte e, com um único Reel casando
 * (`decideCorteGuidedInstagram`: vídeo, perto do horário, legenda do corte),
 * grava no registro como o `--mark instagram=URL` (permalink + id). Nenhum:
 * tenta na próxima execução e, passadas 3 h, alarma `guided-unregistered`
 * (uma vez) com os candidatos. Dois ou mais: alarma `guided-ambiguous` e não
 * grava. Só leitura da conta: nunca publica. Devolve o exit code parcial.
 */
export async function runCorteGuidedInstagramFor(dir: string, dryRun: boolean, deps: CorteTimerRunDeps, gi: CorteGuidedInstagramDeps): Promise<number> {
  const specPath = join(dir, CORTE_SPEC_FILE);
  const spec = parseCorteSpec(readFileSync(specPath, "utf8"), specPath);
  const dest = CORTE_GUIDED_IG_DESTINATION;
  if (isDestinationDone(readShortsRegistry(dir, spec.date), dest)) return 0;
  const at = resolveEditionScheduledAt(spec.date, spec.hhmm);
  const deltaMs = deps.now.getTime() - Date.parse(at);
  if (dryRun) {
    console.log(`${LOG_PREFIX} ${spec.slug}: dry-run: ${dest} guiado — o Reel seria procurado na conta autora para registrar`);
    return 0;
  }
  const release = acquireTimerLock(join(dir, CORTE_TIMER_LOCK_FILE), deps.now.getTime());
  if (!release) {
    console.log(`${LOG_PREFIX} ${spec.slug}: registro do ${dest} guiado fica para a próxima execução (${CORTE_TIMER_LOCK_FILE} de pé)`);
    return 0;
  }
  const alarm = deps.alarm ?? ((d, s, dst, key, reason, variant) => corteAlarm(d, s, dst, key, reason, deps.notify, variant));
  const afterCap = deltaMs > MAX_FIRE_LATENESS_MS;
  const alarmUnregistered = async (reason: string): Promise<number> => {
    if (!afterCap) {
      console.log(`${LOG_PREFIX} ${spec.slug}: ${dest} guiado ainda sem registro — ${reason}; tenta de novo na próxima execução`);
      return 0;
    }
    const full = `${spec.hhmm} BRT de ${spec.date} passou há ${Math.round(deltaMs / 60_000)} min e o Reel guiado não foi registrado: ${reason}`;
    console.log(`${LOG_PREFIX} ${spec.slug} ${dest}: guided-unregistered — ${full}`);
    return (await alarm(dir, spec, dest, "guided-unregistered", full, corteAlarmVariant("guided-unregistered", spec, null))) ? 0 : 1;
  };
  try {
    // Relido sob o lock: um --mark (ou outra execução) pode ter registrado no meio.
    if (isDestinationDone(readShortsRegistry(dir, spec.date), dest)) return 0;
    const author = corteInstagramAuthorPage(deps.config, spec);
    const sinceIso = new Date(Date.parse(at) - CORTE_GUIDED_IG_WINDOW_MS).toISOString();
    let media: Awaited<ReturnType<CorteGuidedInstagramDeps["readMedia"]>>;
    try {
      media = await gi.readMedia(author, sinceIso);
    } catch (e) {
      return await alarmUnregistered(`a leitura da conta autora (${author ?? "diar.ia.br do env"}) falhou: ${e instanceof Error ? e.message : String(e)}`);
    }
    const decision = decideCorteGuidedInstagram({ media, expected: { caption: spec.captions?.[dest] ?? null, title: spec.title }, atIso: at });
    if (decision.kind === "register") {
      persistShortEntry(dir, spec.date, "main", decision.entry);
      console.log(`${LOG_PREFIX} ${spec.slug} ${dest}: Reel guiado registrado sozinho (${media.account}): ${decision.entry.url} (id ${decision.entry.id}, ${decision.candidate.timestamp})`);
      return 0;
    }
    const withCandidates = `${decision.reason}. Candidatos: ${formatCorteGuidedCandidates(decision.candidates)}`;
    if (decision.kind === "ambiguous") {
      console.log(`${LOG_PREFIX} ${spec.slug} ${dest}: guided-ambiguous — ${withCandidates}`);
      return (await alarm(dir, spec, dest, "guided-ambiguous", `${withCandidates} (conta ${media.account})`, corteAlarmVariant("guided-ambiguous", spec, null))) ? 0 : 1;
    }
    return await alarmUnregistered(`${withCandidates} (conta ${media.account})`);
  } finally {
    release();
  }
}

/**
 * #15411: a leitura de verdade (só GET), compartilhada com o timer da edição
 * (`readGuidedInstagramMedia`): a conta autora resolvida como o publish-shorts
 * resolve e o `/media` paginado até o início da janela. Import dinâmico: o
 * módulo do publish-shorts só carrega quando há Reel guiado.
 */
export function defaultCorteGuidedInstagramDeps(config: unknown): CorteGuidedInstagramDeps {
  return {
    readMedia: async (authorPage, sinceIso) => {
      const { readGuidedInstagramMedia } = await import("./publish-shorts/instagram-guided-read.ts");
      return readGuidedInstagramMedia(ROOT, config, authorPage, sinceIso);
    },
  };
}

/**
 * #12473: tenta trazer do R2 o que o Google Drive não trouxe e devolve as notas
 * para o motivo do alarme (vazio = nada faltava, ou tudo recuperado).
 *
 * #14325: `misconfigured` = faltava arquivo aprovado e esta execução não tem
 * os `R2_*` (rodada à mão sem o `.env`, ou unit sem `EnvironmentFile`). Aí a
 * ausência não diz nada sobre o vídeo (em 21/11 uma execução assim alarmou
 * `missing-video` nos 3 destinos e outra, segundos depois, recuperou do R2 e
 * publicou): o chamador avisa que a execução está mal configurada e não alarma.
 */
async function recoverMissingFromR2(dir: string, spec: CorteSpec, deps: CorteTimerRunDeps, destinations: readonly string[]): Promise<{ notes: string[]; misconfigured?: string[] }> {
  const r2 = deps.r2;
  if (!r2) return { notes: [] };
  if (!corteHasMissingApprovedFiles(dir, spec, destinations)) return { notes: [] };
  if ("missing" in r2) return { notes: [], misconfigured: r2.missing };
  const notes: string[] = [];
  for (const o of await recoverCorteFilesFromR2(dir, spec, r2, destinations)) {
    const label = o.destination ? `vídeo de ${o.destination}` : o.file; // #15322
    if (o.kind === "recovered") {
      console.log(`${LOG_PREFIX} ${spec.slug}: ${label} ausente nesta máquina recuperado do R2 (${o.key}, ${o.bytes} bytes, sha256 do "pode publicar" confere)`);
    } else {
      const note = `R2 ${o.key}: ${o.reason}`;
      console.error(`${LOG_PREFIX} ${spec.slug}: ${label} não recuperado do R2 — ${o.reason}`);
      notes.push(note);
    }
  }
  return { notes };
}

/** #14325: aviso da execução sem os `R2_*` (nunca alarme ao editor: o vídeo pode estar no R2). */
export function corteTimerMisconfiguredWarning(slug: string, missing: readonly string[]): string {
  return (
    `${LOG_PREFIX} ${slug}: EXECUÇÃO MAL CONFIGURADA — vídeo ou capa aprovados ausentes nesta máquina e sem acesso ao R2 para recuperar ` +
    `(faltam ${missing.join(", ")} no ambiente). Nenhum alarme enviado: rode pelo timer (\`Diaria-Shorts-Cortes\`) ou com o \`.env\` do 300 carregado.`
  );
}

/**
 * #11966: teto do filho (`publish-shorts.ts`). Fica abaixo da idade de lock velho
 * (`SHORTS_TIMER_LOCK_STALE_MS`, 90 min, a do `acquireTimerLock`): sem ele, um
 * filho travado (upload do Reels, leitura do R2) segurava o lock e, passados os
 * 90 min, a execução seguinte tomava o lock como velho e publicava junto com
 * ele. Mesmo teto do timer do Instagram (`INSTAGRAM_TIMER_CHILD_TIMEOUT_MS`, #11774).
 */
export const CORTE_TIMER_CHILD_TIMEOUT_MS = 75 * 60_000;

/** Saída do filho. `timedOut`: passou do teto e foi morto (o envio pode ter saído). */
export interface CorteTimerChildRun {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

function runTsx(args: string[]): CorteTimerChildRun {
  const r = spawnSync(process.execPath, ["--import", "tsx", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
    timeout: CORTE_TIMER_CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  if (r.error && !timedOut) throw r.error;
  if (r.stderr) process.stderr.write(r.stderr);
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(timedOut ? { timedOut: true } : {}) };
}

/**
 * Puro (#11966): o filho morto pelo teto pode ter publicado algum destino sem
 * registrar. Cada pendente vira o alarme `child-timeout` (`acao`: conferir a
 * conta antes de qualquer coisa), nunca "falhou, tenta de novo".
 */
export function corteTimerTimeoutOutcomes(pending: readonly string[], stderrTail = ""): CorteDestinationOutcome[] {
  const detail =
    `o publish-shorts passou de ${CORTE_TIMER_CHILD_TIMEOUT_MS / 60_000} min e foi encerrado (#11966): o envio pode ter saído sem registro` +
    (stderrTail ? `. Fim do stderr:\n${stderrTail}` : "");
  return pending.map((destination) => ({ destination, kind: "alarm", key: "child-timeout", detail }));
}

/**
 * Um corte: decide, publica os pendentes e alarma cada falha; depois, o
 * comentário do Short (#15227). Devolve o exit code parcial (0/1).
 */
export async function runCorteTimerFor(dir: string, dryRun: boolean, deps: CorteTimerRunDeps): Promise<number> {
  const { code: published, guided } = await runCortePublishFor(dir, dryRun, deps);
  let code = published;
  // #15411: o Reel guiado (Instagram acima do teto da API) não sai pelo filho; o timer o procura na conta e registra.
  if (guided.includes(CORTE_GUIDED_IG_DESTINATION) && deps.guidedInstagram) {
    code = Math.max(code, await runCorteGuidedInstagramFor(dir, dryRun, deps, deps.guidedInstagram));
  }
  if (!deps.youtubeComment) return code;
  return Math.max(code, await runCorteYoutubeCommentFor(dir, dryRun, deps, deps.youtubeComment));
}

/**
 * #15227: o comentário do Short do corte, depois da publicação (o Short que
 * esta execução acabou de subir público já é comentado aqui). Só com o timer
 * do corte ligado; sob o mesmo lock da publicação (outra execução no meio =
 * a próxima tenta). Falha do comentário alarma pelo próprio aviso
 * (`urgente`), nunca desfaz o registro do upload.
 */
export async function runCorteYoutubeCommentFor(dir: string, dryRun: boolean, deps: CorteTimerRunDeps, yt: CorteYoutubeCommentDeps): Promise<number> {
  if (!loadShortsConfig(deps.config).corteViaTimer) return 0;
  const specPath = join(dir, CORTE_SPEC_FILE);
  const spec = parseCorteSpec(readFileSync(specPath, "utf8"), specPath);
  if (!spec.youtube_comment) return 0;
  // #15312: o registro UNIDO e filtrado (cópias de conflito, `06-shorts-replaced.json`), uma entrada por destino.
  const entries = readShortsRegistry(dir, spec.date).entries;
  if (dryRun) {
    console.log(`${LOG_PREFIX} ${spec.slug}: dry-run: comentário do Short ${entries.some((e) => e.destination === "youtube_shorts") ? "seria conferido" : "espera o youtube_shorts no registro"}`);
    return 0;
  }
  const release = acquireTimerLock(join(dir, CORTE_TIMER_LOCK_FILE), deps.now.getTime());
  if (!release) {
    console.log(`${LOG_PREFIX} ${spec.slug}: comentário do Short fica para a próxima execução (${CORTE_TIMER_LOCK_FILE} de pé)`);
    return 0;
  }
  try {
    let r;
    try {
      r = await runCorteYoutubeCommentStep(dir, spec, entries, yt, (l) => console.log(`${LOG_PREFIX} ${spec.slug}: ${l}`));
    } catch (e) {
      if (!(e instanceof CorteYoutubeCommentStateError)) throw e;
      // #15312: estado ilegível não é o `todos:crash` genérico: alarme próprio, sem retry (dedup do alarme), com o que conferir.
      console.error(`${LOG_PREFIX} ${spec.slug}: ${e.message}`);
      const alarm = deps.alarm ?? ((d, s, dest, key, reason, variant) => corteAlarm(d, s, dest, key, reason, deps.notify, variant));
      const delivered = await alarm(dir, spec, "youtube_shorts", "comment-state-unreadable", e.message, corteAlarmVariant("comment-state-unreadable", spec, null));
      return delivered ? 0 : 1;
    }
    if (r.decision !== "skip" || r.reason !== "corte sem youtube_comment") {
      console.log(`${LOG_PREFIX} ${spec.slug}: comentário do Short — ${r.decision}${r.outcome ? ` (${r.outcome})` : ""}${r.reason ? `: ${r.reason}` : ""}`);
    }
    return r.code;
  } finally {
    release();
  }
}

/**
 * Publicação do corte: decide, publica os pendentes e alarma cada falha.
 * Devolve o exit code parcial (0/1) e os destinos guiados a registrar (#15411).
 */
async function runCortePublishFor(dir: string, dryRun: boolean, deps: CorteTimerRunDeps): Promise<{ code: number; guided: readonly string[] }> {
  const specPath = join(dir, CORTE_SPEC_FILE);
  const spec = parseCorteSpec(readFileSync(specPath, "utf8"), specPath);
  // #12001: marca ilegível lança (vira o alarme `crash` do main), nunca "nada em curso".
  const alarmStatePath = join(dir, CORTE_TIMER_ALARM_STATE_FILE);
  const decision = decideCorteTimerRun({
    config: deps.config,
    spec,
    registryRaws: readShortsRegistryRaws(dir),
    sendingMarks: readShortsSending(dir, spec.date),
    alarmStateRaw: existsSync(alarmStatePath) ? readFileSync(alarmStatePath, "utf8") : null,
    guided: corteGuidedTimerDestinations(dir, spec, deps),
    now: deps.now,
  });
  const code = await runCortePublishDecided(dir, dryRun, deps, spec, decision);
  return { code, guided: decision.kind === "wait" ? [] : (decision.guided ?? []) };
}

async function runCortePublishDecided(dir: string, dryRun: boolean, deps: CorteTimerRunDeps, spec: CorteSpec, decision: CorteTimerDecision): Promise<number> {
  const alarm = deps.alarm ?? ((d, s, dest, key, reason, variant) => corteAlarm(d, s, dest, key, reason, deps.notify, variant));
  const specPath = join(dir, CORTE_SPEC_FILE);
  if ((decision.kind === "publish" || decision.kind === "late") && decision.inFlight?.length) {
    console.log(`${LOG_PREFIX} ${spec.slug}: envio em curso por outra rodada, fica de fora desta execução: ${decision.inFlight.join(", ")}`);
  }
  if (decision.kind === "wait") {
    console.log(`${LOG_PREFIX} ${spec.slug}: esperando — ${decision.reason}`);
    return 0;
  }
  // #11912: destinos que perderam o "pode publicar" (ou com nome desconhecido) alarmam em toda decisão, nunca silêncio.
  let sideOk = true;
  for (const a of decision.alarms ?? []) {
    console.log(`${LOG_PREFIX} ${spec.slug} ${a.destination}: ${a.key} — ${a.reason}`);
    if (!dryRun) sideOk = (await alarm(dir, spec, a.destination, a.key, a.reason, corteAlarmVariant(a.key, spec, null))) && sideOk;
  }
  if (decision.kind === "skip") {
    console.log(`${LOG_PREFIX} ${spec.slug}: nada a publicar — ${decision.reason}`);
    return sideOk ? 0 : 1;
  }
  if (decision.kind === "late") {
    console.log(`${LOG_PREFIX} ${spec.slug}: ${decision.reason}`);
    if (dryRun) return 0;
    let ok = sideOk;
    for (const d of decision.pending) ok = (await alarm(dir, spec, d, "late", decision.reason, corteAlarmVariant("late", spec, null))) && ok;
    return ok ? 0 : 1;
  }
  const release = dryRun ? () => {} : acquireTimerLock(join(dir, CORTE_TIMER_LOCK_FILE), deps.now.getTime());
  if (!release) {
    console.log(`${LOG_PREFIX} ${spec.slug}: outra execução está no meio (${CORTE_TIMER_LOCK_FILE}) — sai sem publicar`);
    return sideOk ? 0 : 1;
  }
  try {
    const video = resolveCorteVideo(dir, spec.video);
    // #13733: o repost da página vai junto do perfil desta execução (precisa da URN dele).
    const run = [...decision.pending, ...(decision.companions ?? [])];
    // #12473: vídeo/capa aprovados que o Google Drive não trouxe saem do R2 (já subidos pelos destinos da API),
    // conferidos pelo sha256 aprovado antes de gravar; falha vira o motivo do `missing-video` abaixo.
    // #15322: o vídeo próprio por destino entra, mas só o dos destinos desta execução.
    const recovery = dryRun ? { notes: [] as string[] } : await recoverMissingFromR2(dir, spec, deps, run);
    if (recovery.misconfigured) {
      console.error(corteTimerMisconfiguredWarning(spec.slug, recovery.misconfigured));
      return 1;
    }
    const r2Notes = recovery.notes;
    if (!existsSync(video)) {
      const reason = `vídeo do corte ausente nesta máquina: ${video}${r2Notes.length ? ` (${r2Notes.join("; ")})` : ""}`;
      console.error(`${LOG_PREFIX} ${spec.slug}: ${reason}`);
      if (dryRun) return 0;
      let ok = sideOk;
      for (const d of decision.pending) ok = (await alarm(dir, spec, d, "missing-video", reason, corteAlarmVariant("missing-video", spec, null))) && ok;
      return ok ? 0 : 1;
    }
    // #11912: vídeo/capa trocados depois do "pode publicar" não saem (alarme, não silêncio); capa
    // aprovada ausente (cópia do Google Drive atrasada) alarma como o vídeo ausente e tenta de novo.
    const content = corteContentFingerprint(dir, spec);
    // #15322: o vídeo próprio de destino fora desta execução (já publicado em outra máquina) não segura os demais.
    const check = corteApprovalCheck(spec, content, run);
    if (check.kind !== "ok") {
      const key: CorteTimerAlarmKey = check.kind === "missing" ? "missing-video" : "content-changed";
      const reason =
        check.kind === "missing" ? `${check.reason}${r2Notes.length ? ` (${r2Notes.join("; ")})` : ""}` : `${check.reason}: o timer não publica conteúdo que o editor não aprovou`;
      console.error(`${LOG_PREFIX} ${spec.slug}: ${reason}`);
      if (dryRun) return 0;
      let ok = sideOk;
      for (const d of decision.pending) ok = (await alarm(dir, spec, d, key, reason, corteAlarmVariant(key, spec, content))) && ok;
      return ok ? 0 : 1;
    }
    const args = cortePublishArgs(spec, run);
    if (dryRun) {
      console.log(`${LOG_PREFIX} dry-run: npx tsx ${args.join(" ")}`);
      return 0;
    }
    const r = deps.runScript(args);
    if (r.stdout) process.stdout.write(r.stdout.endsWith("\n") ? r.stdout : `${r.stdout}\n`);
    const stderrTail = r.stderr.trimEnd().split("\n").slice(-15).join("\n");
    // #11966: filho morto pelo teto não é "sem JSON, tenta de novo": o envio pode ter saído.
    const outcomes = r.timedOut ? corteTimerTimeoutOutcomes(run, stderrTail) : interpretCorteTimerOutput(r.status, r.stdout, run, stderrTail);
    let failed = !sideOk;
    for (const o of outcomes) {
      console.log(`${LOG_PREFIX} ${spec.slug} ${o.destination}: ${o.kind}${o.kind === "alarm" ? ` (${o.key})` : ""} — ${o.detail}`);
      if (o.kind !== "alarm") continue;
      // A recusa do filho relê o corte: a variante é a da queda/arquivo de agora.
      // #11923: se reler falha (Google Drive), segue com a variante do plano — o alarme não pode se perder por isso.
      // #11923: os demais (late, missing-video) levam a variante do plano desta rodada.
      const rereads = o.key === "revoked" || o.key === "content-changed";
      // #11967: sem a releitura, a variante do plano desta rodada (nunca o id fixo).
      let variant = corteAlarmVariant(o.key, spec, null);
      if (rereads) {
        try {
          variant = corteAlarmVariant(o.key, parseCorteSpec(readFileSync(specPath, "utf8"), specPath), corteContentFingerprint(dir, spec));
        } catch (e) {
          console.error(`${LOG_PREFIX} ${spec.slug}: variante do alarme "${o.key}" indisponível (${(e as Error).message}); segue com a do plano`);
        }
      }
      const delivered = await alarm(dir, spec, o.destination, o.key, o.detail, variant);
      // #15478: a capa recusada acompanha um post que saiu: alarma, mas a rodada não falhou.
      if (!delivered || (o.key !== "late" && o.key !== "cover-rejected")) failed = true;
    }
    return failed ? 1 : 0;
  } finally {
    release();
  }
}

/**
 * #15312: credenciais `YOUTUBE_*` ausentes no ambiente do timer. É `fatal`, não
 * `wait`: esperar não as traz, e o `wait` só alarmava 3 h depois do horário.
 * `null` = todas presentes.
 */
export function corteCommentMissingCredentials(env: Record<string, string | undefined>): CommentAttempt | null {
  const missing = missingYouTubeCredentials(env);
  if (!missing.length) return null;
  return { kind: "fatal", reason: `faltam ${missing.join(", ")} no ambiente do timer (o comentário precisa de GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN e YOUTUBE_CHANNEL_ID no .env do 300)` };
}

/**
 * #15227: o comentário de verdade — as credenciais do `publish-youtube.ts`
 * (sem elas, `fatal`: alarme `urgente` na hora, #15312), o pedido de
 * fixação na fila do Neo (#15549) e o alarme de falha do `youtube-post-comment.ts`.
 */
export function defaultCorteYoutubeCommentDeps(): CorteYoutubeCommentDeps {
  return {
    now: () => new Date(),
    attempt: async (videoId, text) => {
      const noCreds = corteCommentMissingCredentials(process.env);
      if (noCreds) return noCreds;
      const creds = {
        clientId: (process.env.GOOGLE_CLIENT_ID ?? "").trim(),
        clientSecret: (process.env.GOOGLE_CLIENT_SECRET ?? "").trim(),
        refreshToken: (process.env.YOUTUBE_REFRESH_TOKEN ?? "").trim(),
        channelId: (process.env.YOUTUBE_CHANNEL_ID ?? "").trim(),
      };
      const now = () => new Date();
      const job = { version: 1 as const, video_id: videoId, text, at: now().toISOString(), deadline: now().toISOString(), created_at: now().toISOString() };
      return attemptYouTubeComment({ fetch: defaultYouTubeUploadDeps.fetch, now, sleep: async () => {}, lockPublish: youtubeCommentPublishLock() }, creds, job);
    },
    deliver: async (notice) => {
      const d = await deliverYouTubeCommentNotice(notice, {
        enqueuePin: async (t) => enqueueYouTubePinRequest(join(ROOT, YT_PIN_QUEUE_REL_DIR), t, new Date(), { dataBackend: detectDataSyncBackend({ projectRoot: ROOT }) }),
        sendEmail: (m) => sendPushNotification(m, { platformConfigPath: join(ROOT, "platform.config.json") }),
        notify: async (n) => {
          const res = await notifyEditor({ check: "youtube-comment", family: "evento", ...n }, { cwd: ROOT });
          return res.issue?.action === "failed" ? { ok: false, error: res.issue.error } : { ok: true };
        },
      });
      if (d.via === "fila") console.error(`${LOG_PREFIX} ${youtubePinQueueLogLine(d.action)}`);
      if (d.via !== "fila" && d.queueError) console.error(`${LOG_PREFIX} pedido de fixação não gravado (${d.queueError}); o editor recebe o aviso para fixar à mão`);
      return d.via !== "alarme" || d.ok;
    },
  };
}

/** Puro: as pastas de corte com `corte.json` (nome = slug). */
export function listCorteDirs(cortesDir: string): string[] {
  if (!existsSync(cortesDir)) return [];
  return readdirSync(cortesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(cortesDir, d.name, CORTE_SPEC_FILE)))
    .map((d) => join(cortesDir, d.name))
    .sort();
}

async function main(): Promise<number> {
  if (refuseDryRunValue(process.argv.slice(2), "shorts-corte-timer")) return 2; // #17711
  // #14325: toda forma de rodar (a unit do 300 com `EnvironmentFile`, ou à mão,
  // como os alarmes mandam) lê o `.env`: sem ele faltavam os `R2_*` e a
  // recuperação do vídeo (#12473) não rodava. O ambiente já setado vence.
  loadProjectEnv();
  const { flags, values } = parseArgs(process.argv.slice(2));
  const dryRun = flags.has("dry-run");
  const cortesDir = join(ROOT, CORTES_REL_DIR);
  const only = values["corte"];
  const clearDest = values["clear-sending"];
  // `--clear-sending` sem valor vira flag no parseArgs: nunca cai na execução normal (publicaria).
  if (flags.has("clear-sending") || (clearDest !== undefined && (!only || !clearDest))) {
    console.error("uso: shorts-corte-timer.ts --corte SLUG --clear-sending DESTINO — libera o destino preso por marca de envio sem desfecho (#11985)");
    return 2;
  }
  const dirs = listCorteDirs(cortesDir).filter((d) => !only || basename(d) === only);
  if (only && !dirs.length) {
    console.error(`uso: shorts-corte-timer.ts [--corte SLUG] [--dry-run] [--clear-sending DESTINO] — corte "${only}" sem ${CORTE_SPEC_FILE} em ${cortesDir}`);
    return 2;
  }
  // #11985: só apaga a marca (o editor conferiu a conta); não publica, não grava heartbeat.
  if (clearDest !== undefined) return clearCorteSending(dirs[0], clearDest);
  // #11986: sinal de vida no início e no fim; a vigia dos cortes e a rodada manual leem.
  const beat = (phase: "start" | "end") => {
    if (dryRun) return;
    try {
      writeCorteTimerHeartbeat(cortesDir, new Date(), phase);
    } catch (e) {
      console.error(`${LOG_PREFIX} heartbeat (${phase}) não gravado: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  beat("start");
  try {
    return await runCortes(dirs, cortesDir, dryRun);
  } finally {
    beat("end");
  }
}

/**
 * #15549: pedidos de fixação que o Neo não resolveu (ou cuja falha não
 * conseguiu avisar) viram alarme `urgente` (issue + e-mail na criação). Cada
 * fingerprint alarma uma vez: o `300` guarda os já entregues num arquivo só
 * dele na fila (`YT_PIN_STALE_ALARMED_FILE`), escrito só quando o host é o
 * `300` (`isAlarmHost`, escritor único: rodada à mão no Neo não gera cópia de
 * conflito no Drive). Um alarme só conta como entregue com
 * `notifyEditorResultReachedEditor` (issue tratada E e-mail sem falha).
 * Pedido ilegível só alarma na `YT_PIN_UNREADABLE_RUNS_TO_ALARM`-ésima
 * execução seguida (sync parcial do Drive se resolve sozinho); fila
 * inteira ilegível, ou `data/` no Google Drive inacessível (`dataBackend`
 * `gdrive-unreachable`), alarma na hora: nunca vira "fila vazia".
 * Devolve 0/1 (1 = algum alarme não entregue).
 */
export async function runYouTubePinStaleCheck(
  queueDir: string,
  now: Date,
  dryRun: boolean,
  notifyDeps: ShortsTimerNotifyDeps,
  notifyFn: typeof notifyEditor = notifyEditor,
  opts: { isAlarmHost?: boolean; dataBackend?: DataSyncBackend } = {},
): Promise<number> {
  const isAlarmHost = opts.isAlarmHost ?? is300Machine();
  type Finding = { fingerprint: string; subject: string; body: string };
  const findings: Finding[] = [];
  let queue: YouTubePinQueueRead = { requests: [], errors: [], unreadable: [] };
  if (opts.dataBackend === "gdrive-unreachable") {
    findings.push({
      fingerprint: "pin-queue-inaccessible",
      subject: "Fila de fixação do YouTube inacessível",
      body: `O data/ desta máquina aponta para o Google Drive, que está inacessível: o timer não lê ${queueDir} e não sabe se há comentário sem fixar. Confira a montagem do Drive no 300 e os vídeos publicados nas últimas 30 h.`,
    });
  } else {
    try {
      queue = readYouTubePinQueue(queueDir);
    } catch (e) {
      findings.push({
        fingerprint: "pin-queue-inaccessible",
        subject: "Fila de fixação do YouTube inacessível",
        body: `fila ${queueDir} ilegível: ${e instanceof Error ? e.message : String(e)}\n\nO timer não sabe se há comentário sem fixar: confira a pasta e os vídeos publicados nas últimas 30 h.`,
      });
    }
  }
  const alarmedPath = join(queueDir, YT_PIN_STALE_ALARMED_FILE);
  let state: YouTubePinStaleState;
  try {
    state = parseYouTubePinStaleAlarmed(existsSync(alarmedPath) ? readFileSync(alarmedPath, "utf8") : null);
  } catch (e) {
    // Ilegível: alarma de novo (duplicar é melhor que calar) e regrava o arquivo do zero.
    console.error(`${LOG_PREFIX} ${alarmedPath} ilegível (${e instanceof Error ? e.message : String(e)}); os alarmes da fixação podem repetir`);
    state = { fingerprints: [], unreadable_seen: [] };
  }
  findings.push(...staleYouTubePinRequests(queue.requests, now));
  queue.unreadable.forEach((name, i) => {
    if (!state.unreadable_seen.includes(name)) {
      console.error(`${LOG_PREFIX} pedido de fixação ilegível (${name}); alarma se seguir assim na próxima execução: ${queue.errors[i]}`);
      return;
    }
    findings.push({
      fingerprint: `pin-queue-unreadable:${createHash("sha256").update(name).digest("hex").slice(0, 8)}`,
      subject: "Fila de fixação do YouTube com pedido ilegível",
      body: `${queue.errors[i]}\n\nIlegível em ${YT_PIN_UNREADABLE_RUNS_TO_ALARM} execuções seguidas do timer. A task do Neo (#15549) não lê este pedido: confira o arquivo e fixe à mão se for preciso.`,
    });
  });
  let failed = false;
  const delivered: string[] = [];
  for (const f of findings) {
    if (state.fingerprints.includes(f.fingerprint)) continue;
    console.log(`${LOG_PREFIX} fixação do YouTube: ${f.subject}`);
    if (dryRun) continue;
    try {
      const res = await notifyFn(
        withEmailCredentialPreflight({ check: "youtube-pin", family: "evento", severity: "urgente", fingerprint: f.fingerprint, subject: f.subject, body: f.body }, notifyDeps),
        notifyDeps,
      );
      if (notifyEditorResultReachedEditor(res)) delivered.push(f.fingerprint);
      else {
        const why = res.issue?.action === "failed" ? `issue: ${res.issue.error ?? "?"}` : res.emailError ? `e-mail: ${res.emailError}` : "não chegou ao editor";
        console.error(`${LOG_PREFIX} alarme da fixação não entregue (${f.fingerprint}): ${why}; tenta na próxima execução`);
        failed = true;
      }
    } catch (e) {
      console.error(`${LOG_PREFIX} alarme da fixação não saiu (${f.fingerprint}): ${e instanceof Error ? e.message : String(e)}`);
      failed = true;
    }
  }
  const unreadableChanged = queue.unreadable.join("\n") !== state.unreadable_seen.join("\n");
  if (!dryRun && isAlarmHost && opts.dataBackend !== "gdrive-unreachable" && (delivered.length || unreadableChanged)) {
    try {
      writeFileAtomic(alarmedPath, nextYouTubePinStaleAlarmed(state, delivered, queue.unreadable));
    } catch (e) {
      console.error(`${LOG_PREFIX} ${alarmedPath} não gravado (${e instanceof Error ? e.message : String(e)}); os alarmes da fixação podem repetir`);
    }
  } else if (!dryRun && !isAlarmHost && delivered.length) {
    console.error(`${LOG_PREFIX} fora do 300: ${YT_PIN_STALE_ALARMED_FILE} não gravado (escritor único é o 300); o 300 pode repetir estes alarmes`);
  }
  return failed ? 1 : 0;
}

/**
 * #15549: roda os cortes e, aconteça o que acontecer neles (config ilegível,
 * R2, deps que lançam), a rede de segurança da fixação. A exceção dos cortes
 * sobe depois da checagem.
 */
export async function withYouTubePinStaleCheck(run: () => Promise<number>, pinCheck: () => Promise<number>): Promise<number> {
  let exit = 0;
  let crash: { error: unknown } | null = null;
  try {
    exit = await run();
  } catch (e) {
    crash = { error: e };
  }
  let pin = 1;
  try {
    pin = await pinCheck();
  } catch (e) {
    console.error(`${LOG_PREFIX} rede de segurança da fixação falhou: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (crash) throw crash.error;
  return Math.max(exit, pin);
}

async function runCortes(dirs: string[], cortesDir: string, dryRun: boolean): Promise<number> {
  // #15549: a rede de segurança da fixação roda em toda execução, com ou sem corte, mesmo se os cortes lançarem.
  const pinCheck = () =>
    runYouTubePinStaleCheck(join(ROOT, YT_PIN_QUEUE_REL_DIR), new Date(), dryRun, { cwd: ROOT }, notifyEditor, { dataBackend: detectDataSyncBackend({ projectRoot: ROOT }) });
  return withYouTubePinStaleCheck(() => runCortesOnly(dirs, cortesDir, dryRun), pinCheck);
}

async function runCortesOnly(dirs: string[], cortesDir: string, dryRun: boolean): Promise<number> {
  if (!dirs.length) {
    console.log(`${LOG_PREFIX} nenhum corte em ${cortesDir} — nada a fazer`);
    return 0;
  }
  const r2 = loadR2UploadConfig(process.env);
  const deps: CorteTimerRunDeps = {
    config: JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")),
    now: new Date(),
    runScript: runTsx,
    notify: { cwd: ROOT },
    // #12473/#14325: os mesmos `R2_*` do publish-shorts, do `.env` (`loadProjectEnv` no `main`) ou da unit.
    r2: r2.ready ? { config: r2.config, fetch: (u, i) => fetch(u, i), now: () => new Date() } : { missing: r2.missing },
    youtubeComment: defaultCorteYoutubeCommentDeps(),
  };
  // #15411: a mesma config do resto da execução (autora, teto da API e páginas do Facebook).
  deps.guidedInstagram = defaultCorteGuidedInstagramDeps(deps.config);
  let exit = 0;
  for (const dir of dirs) {
    try {
      exit = Math.max(exit, await runCorteTimerFor(dir, dryRun, deps));
    } catch (e) {
      // Exceção (corte.json/registro ilegível, spawn): o corte fica sem dono — alarme próprio.
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`${LOG_PREFIX} ${basename(dir)}: erro: ${msg}`);
      exit = 1;
      if (dryRun) continue;
      const spec: CorteSpec = { slug: basename(dir), date: "", hhmm: "", title: basename(dir), hook: "", video: "" };
      try {
        await corteAlarm(dir, spec, "todos", "crash", `o timer falhou com exceção: ${msg}`, deps.notify, corteCrashAlarmVariant(deps.now, corteLastChangeMs(dir)));
      } catch (e2) {
        console.error(`${LOG_PREFIX} ${basename(dir)}: nem o alarme saiu: ${e2 instanceof Error ? e2.message : e2}`);
      }
    }
  }
  return exit;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "shorts-corte-timer.ts", ["clear-sending"])) process.exitCode = 2; // #17730 (sem process.exit: #9911)
else if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error("shorts-corte-timer:", e instanceof Error ? e.message : e) });
}
