#!/usr/bin/env node
import { alarmDelivery, alreadyAlarmed, emailPending, nextAlarmState, parseAlarmState } from "./lib/diaria/shorts-timer-alarm-state.ts";
/**
 * scripts/shorts-instagram-timer.ts (#11265, #10940)
 *
 * Passo do timer do `300` (`Diaria-Shorts-Instagram` e o `-Catchup`,
 * `scripts/lib/scheduled-tasks.ts`) que publica o Reels do vertical no
 * Instagram no horário do vertical, sem tarefa manual por edição: o Instagram
 * não agenda Reels pela API, então alguém precisa rodar o `--publish` depois do
 * horário (decisão do editor 27/10/2026: timer no 300; o túnel #11307 caiu pelo
 * risco de ToS da Cloudflare e o R2 ainda não estava habilitado. Ele foi
 * habilitado depois, em 27/10/2026, #10772, e o editor manteve o timer, #11411).
 * Desde o #11355 o publish sobe o vídeo pro R2 e cria o container da @diar.ia.br
 * por `video_url`; sem os secrets do R2 o Reels não sai e o timer alarma.
 *
 *   1. edição = hoje em BRT (o vertical sai no dia da própria edição);
 *   2. `decideInstagramTimerRun` (puro): Instagram desligado, backend que não
 *      é `timer-300`, dia sem `02-reviewed.md` ou `instagram` já registrado
 *      em qualquer arquivo do registro (inclusive `send_unknown` e as cópias
 *      de conflito do OneDrive) → nada a fazer; antes do horário do vertical
 *      (`resolveShortTime` — com `timer-300` o plano do publish-shorts usa o
 *      MESMO horário pro Instagram, fora da grade, `instagramTimerSlot`) →
 *      espera; até 3 h depois → publica; depois → não publica, e alarma só se
 *      o dia teve vertical (`videoSeen`);
 *   3. o vídeo (`chooseInstagramVideo`): o Drive é SEMPRE consultado pelo
 *      vertical único da pasta `Final/` (fallback: `_Outras redes_`, `_Instagram_`) (#11222, `fetch-drive-video.ts
 *      --target instagram`); o corte vai pra
 *      `diaria-comentada-{AAMMDD}-short-instagram.mp4` e é rebaixado quando
 *      o id ou o `modifiedTime` mudam (`_internal/.shorts-instagram-cut.json`).
 *      Drive ambíguo (`needs-editor`) espera e alarma (proporção ainda
 *      desconhecida no Drive: espera, e só alarma 1 h depois), nunca cai no genérico;
 *      o vertical genérico só entra quando o Drive diz que NÃO há corte, e só
 *      se já estiver no disco (quem o baixa é o timer do LinkedIn);
 *   4. `publish-shorts.ts AAMMDD --only instagram --publish --instagram-timer
 *      --video P [--from-drive ID]`. A rodada do timer confere a conta antes
 *      de publicar (`instagramTimerGate`) e grava no registro próprio (#11157);
 *   5. `interpretInstagramTimerOutput` (puro, tipado contra o `ShortsPlanItem`)
 *      lê o JSON do publish-shorts e, quando o editor precisa agir, abre um
 *      alarme por MOTIVO (`InstagramTimerAlarmKey`, fingerprint
 *      `{AAMMDD}:{motivo}`, família `evento`; `urgente` quando o Reels não saiu
 *      no dia, então o e-mail sai mesmo com `email_policy: urgent_only`). O
 *      mesmo motivo não repete a cada hora (`_internal/.shorts-instagram-timer-alarm.json`);
 *      e-mail devido que não saiu fica pendente ali e é reenviado na execução
 *      seguinte (`forceEmail`), mesmo com a issue já aberta.
 *
 * #11368: motivos que juntam causas (`publish-failed`, `crash`, `no-output`,
 * `drive-error`) deduplicam por motivo + hash curto da causa (`alarmId`); aviso
 * do publish (collab descartado) vira alarme `acao`; corte do disco que sumiu
 * do Drive não é reaproveitado; o publish recebe `--now` (o timer já decidiu
 * dentro da janela); depois do teto o Drive é consultado uma vez por edição
 * (`INSTAGRAM_TIMER_LATE_DRIVE_CHECK_FILE`); erro do Drive nunca vira "dia sem
 * vertical". I/O injetável em `runInstagramTimer` (testes de ponta a ponta).
 *
 * #11389: vertical acima do teto de duração da API na conta autora
 * (`instagram_api_max_seconds_by_account`, #10916; a @diar.ia.br não tem teto
 * desde o #11355, então isto só vale com outra autora) é limite CONHECIDO, não
 * falha: o Reels sai pelo Chrome (Passo B3b, @diar.ia.br autora com a @vjpixel
 * em collab, #11794). O timer manda um lembrete (`guided`, uma vez por
 * edição) já antes do horário quando o corte do Instagram está no disco, e
 * depois do teto de 3 h troca o `late` pelo mesmo lembrete
 * (`instagramOverApiCap`). Cortar uma versão ≤ teto (opção b da issue) fica
 * de fora: muda o conteúdo e é decisão editorial.
 *
 * #15411: depois do lembrete `guided` (ou com o vídeo acima do teto depois das
 * 3 h), o timer não depende mais do `--confirm-instagram` à mão: a cada
 * execução depois do horário ele lê as mídias recentes da conta AUTORA
 * (`instagram_author_page`, `null` = a @diar.ia.br do env) e registra sozinho
 * o ÚNICO Reels que casa com a edição, com as mesmas regras conservadoras do
 * corte (`decideCorteGuidedInstagram`: vídeo, a até 90 min do horário do
 * vertical, legenda começando pelo título do D1, com permalink). Nenhum: tenta
 * de novo na hora seguinte e, passadas 3 h, alarma `guided-unregistered` (uma
 * vez); dois ou mais: `guided-ambiguous`, sem gravar. Só leitura da conta:
 * nunca publica (`runInstagramGuidedRegister`).
 *
 * Lock O_EXCL em `_internal/.shorts-instagram-timer.lock` (o mesmo
 * `acquireTimerLock` do timer do LinkedIn): a task diária e a de hora em hora
 * nunca publicam juntas.
 *
 * Fica de fora (premissa registrada na #11265): X (Buffer) e Threads pessoal
 * recebem o vídeo só por URL pública; saem pelo `/diaria-publica` com o
 * vertical no R2 (habilitado em 27/10/2026, #10772), e só numa máquina sem os
 * secrets do R2 ficam pulados com aviso e PENDENTES (#11478/#11498): o
 * `-short.mp4` fica no disco e uma máquina com os secrets publica.
 *
 * Uso: npx tsx scripts/shorts-instagram-timer.ts [--edition AAMMDD] [--dry-run]
 *   --dry-run: decide e imprime os comandos, sem publicar e sem alarme (lê o Drive).
 *
 * Exit: 0 = feito, nada a fazer, esperando ou avisado; 1 = falha (Drive,
 * publish, alarme não aberto, exceção); 2 = uso.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, parseArgs, refuseDryRunValue } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { hhmmBrt } from "./lib/shared/brt.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { editionDir as editionDirFor } from "./lib/edition-paths.ts";
import { resolveEditionScheduledAt } from "./lib/edition-scheduled-at.ts";
import {
  notifyEditor,
  type NotifySeverity,
} from "./lib/editor-notify.ts";
import { type ShortsTimerNotifyDeps, withEmailCredentialPreflight } from "./lib/diaria/shorts-timer-email-preflight.ts";
import { aammddBrt, MAX_FIRE_LATENESS_MS } from "./lib/linkedin-personal.ts";
import {
  INSTAGRAM_CHROME_ROUTE,
  instagramChromeRouteText,
  instagramReelsApiFit,
  loadInstagramApiMaxSeconds,
  loadShortScheduleConfig,
  loadShortsConfig,
  mp4DurationSeconds,
  parseShortsPublishedFile,
  resolveShortTime,
  shortInstagramVideoFileName,
  shortVideoFileName,
  type ShortPublishedEntry,
} from "./lib/diaria/short-video.ts";
import { persistShortEntry, readShortsRegistry, readShortsRegistryRaws } from "./lib/diaria/shorts-published-store.ts";
import { CORTE_GUIDED_IG_WINDOW_MS, decideCorteGuidedInstagram, formatCorteGuidedCandidates } from "./lib/diaria/corte-guided-instagram.ts";
import { parseDestaques } from "./lib/destaques-parse.ts";
import { stripInlineMarkdown } from "./lib/diaria/youtube-video.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { firstCommentRetryState, INSTAGRAM_FIRST_COMMENT_MAX_ATTEMPTS, type FirstCommentRetryState } from "./lib/diaria/instagram-first-comment-retry.ts";
import { watchCortesWithoutOwner } from "./lib/diaria/corte-owner-watch.ts";
import { CORTES_REL_DIR } from "./lib/diaria/short-corte.ts";
import { acquireTimerLock } from "./shorts-linkedin-profile-timer.ts";
import { driveNotReadyWait } from "./lib/diaria/vertical-download-guard.ts";
// Só tipo: importar o publish-shorts em runtime carregaria o .env no import.
import type { ShortsPlanItem } from "./publish-shorts.ts";
import { publishConfirmArgs, publishConfirmSuffix } from "./lib/diaria/publish-confirm.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[shorts-instagram-timer]";
export const INSTAGRAM_TIMER_LOCK_FILE = "_internal/.shorts-instagram-timer.lock";
/** Motivos já avisados ao editor nesta edição (não repete o mesmo a cada hora). */
export const INSTAGRAM_TIMER_ALARM_STATE_FILE = "_internal/.shorts-instagram-timer-alarm.json";
/** Id e `modifiedTime` do corte do Instagram baixado (rebaixa quando mudam). */
export const INSTAGRAM_CUT_SIDECAR_FILE = "_internal/.shorts-instagram-cut.json";
/** Sem vídeo para o Instagram 1 h depois do horário do vertical: alarma cedo, com o motivo real. */
export const MISSING_VIDEO_ALARM_AFTER_MS = 60 * 60_000;
/**
 * #11368: sem corte do Instagram, mas com o vertical genérico (`_Outras redes_`)
 * no Drive e ainda fora do disco — quem o baixa é o timer do LinkedIn. Dá mais
 * 1 h antes do e-mail urgente.
 */
export const GENERIC_PENDING_ALARM_AFTER_MS = 2 * 60 * 60_000;
/**
 * #11368: depois de `horário + 3 h`, num dia sem vertical no disco, o Drive é
 * consultado UMA vez por edição; a resposta "sem vertical" fica aqui e as
 * execuções seguintes (de hora em hora) não voltam ao Drive.
 */
export const INSTAGRAM_TIMER_LATE_DRIVE_CHECK_FILE = "_internal/.shorts-instagram-timer-late-drive.json";

/**
 * Motivo do alarme — chave estável (vira o fingerprint `{AAMMDD}:{motivo}` e a
 * dedup local), nunca texto variável.
 */
export type InstagramTimerAlarmKey =
  | "late"
  | "guided"
  | "missing-video"
  | "drive-needs-editor"
  | "drive-error"
  | "credentials"
  | "publish-failed"
  | "published-unregistered"
  | "check-permalink"
  /** #11355: o `media_publish` falhou e a consulta do container também: o Reels pode estar no ar. */
  | "send-unknown"
  /** A conferência da conta não deixou publicar: pode já haver Reels da edição na conta. */
  | "preflight-blocked"
  /** A leitura da conta falhou (token expirado, 5xx no `/media`): o Reels não sai até a conta voltar a responder. */
  | "preflight-read-failed"
  /**
   * #11421: nada na conta da API, mas o perfil da autora da rota do Chrome, sendo
   * outra conta (só com `instagram_author_page` em outra página, #11794), não pôde
   * ser conferido por falta da credencial da página: o timer não publica (fail-closed).
   */
  | "author-unchecked"
  | "no-output"
  | "crash"
  /** #11368: o Reels saiu, mas o publish devolveu aviso (o Instagram descartou o convite de collab). */
  | "collab"
  /** #11368: o Drive não respondeu e o timer publicou o corte já baixado, sem conferir se ainda é o do Drive. */
  | "cut-unverified"
  /** #13759: o Reels saiu, mas o 1º comentário com o link por edição falhou; o timer retenta. */
  | "first-comment"
  /** #13759: o 1º comentário não sai sozinho (tentativas esgotadas, resposta sem id ou registro ilegível): o editor resolve. */
  | "first-comment-stuck"
  /**
   * #15411: Reels guiado (acima do teto da API, postado à mão): mais de um Reels
   * na conta autora casa com a edição perto do horário. O timer não escolhe nem
   * registra.
   */
  | "guided-ambiguous"
  /**
   * #15411: Reels guiado sem registro 3 h depois do horário do vertical (nenhum
   * Reels casou, ou a leitura da conta falhou): pode ter saído com outra legenda
   * ou fora da janela, ou não saiu.
   */
  | "guided-unregistered";

/** O Reels ainda está no ar? Esses avisam com `acao`; o resto é "não saiu hoje" (`urgente`). */
const PUBLISHED_KEYS: ReadonlySet<InstagramTimerAlarmKey> = new Set(["published-unregistered", "check-permalink", "send-unknown"]);

/**
 * Motivos em que publicar pela API resolve (o comando manual com `--publish`
 * só aparece nestes). Acima do teto (`guided`), sem credencial, sem vídeo ou
 * com o Drive ambíguo, a API não resolve.
 */
const API_OPTION_KEYS: ReadonlySet<InstagramTimerAlarmKey> = new Set(["late", "publish-failed", "no-output", "crash"]);

/** Motivos em que a próxima execução (de hora em hora, até `horário + 3 h`) tenta de novo sozinha. */
const RETRY_KEYS: ReadonlySet<InstagramTimerAlarmKey> = new Set(["publish-failed", "credentials", "no-output", "crash", "drive-error", "preflight-read-failed"]);

/**
 * Motivos que dizem "não reposte" (o Reels pode estar no ar): depois de um
 * deles, `late` não sai — o corpo dele manda publicar.
 */
const LATE_BLOCKER_KEYS: ReadonlyArray<InstagramTimerAlarmKey> = [
  "guided",
  "guided-ambiguous",
  "guided-unregistered",
  "preflight-blocked",
  "author-unchecked",
  "published-unregistered",
  "check-permalink",
  "send-unknown",
];

/**
 * O Reels saiu (ou pode ter saído) e o editor só confere: `acao`, nunca `urgente`.
 * `guided-ambiguous` (#15411): há Reels da edição na conta, só falta escolher qual registrar.
 */
const ACAO_KEYS: ReadonlySet<InstagramTimerAlarmKey> = new Set([
  "preflight-blocked",
  "author-unchecked",
  "collab",
  "cut-unverified",
  "first-comment",
  "first-comment-stuck",
  "guided-ambiguous",
]);

export function alarmSeverity(key: InstagramTimerAlarmKey): NotifySeverity {
  return PUBLISHED_KEYS.has(key) || ACAO_KEYS.has(key) ? "acao" : "urgente";
}

/**
 * Motivos que juntam causas diferentes (#11368): a dedup deles leva também um
 * hash curto do detalhe, senão uma 2ª falha com OUTRA causa na mesma edição
 * (ex.: `ProcessingFailedError` depois de um erro transitório) não avisaria.
 */
const MULTI_CAUSE_KEYS: ReadonlySet<InstagramTimerAlarmKey> = new Set(["publish-failed", "crash", "no-output", "drive-error"]);

/**
 * Puro (#11368): identidade do alarme na dedup local e no fingerprint
 * (`{AAMMDD}:{id}`). Motivo de causa única = a própria chave; motivo que junta
 * causas = `chave#hash8` da 1ª linha do detalhe, com dígitos normalizados (o
 * mesmo erro com outro exit code, request id ou minuto não vira alarme novo a
 * cada hora; a cauda do stderr do `no-output` fica fora do hash).
 */
export function alarmId(key: InstagramTimerAlarmKey, detail: string): string {
  if (!MULTI_CAUSE_KEYS.has(key)) return key;
  const firstLine = detail.split("\n")[0] ?? "";
  const norm = firstLine.toLowerCase().replace(/\d+/g, "0").replace(/\s+/g, " ").trim().slice(0, 200);
  return `${key}#${createHash("sha256").update(norm).digest("hex").slice(0, 8)}`;
}

/** Puro: a chave de um id do estado (`publish-failed#ab12cd34` → `publish-failed`). */
export function alarmKeyOf(id: string): string {
  return id.split("#")[0] ?? id;
}

/** Puro: `HH:MM` BRT do fim da janela do timer (`horário do vertical + 3 h`). */
export function instagramTimerDeadlineHhmm(at: string): string {
  return hhmmBrt(Date.parse(at) + MAX_FIRE_LATENESS_MS);
}

/**
 * Puro (#11389): o vídeo do Instagram já no disco passa do teto de duração da
 * API na conta autora (`publishing.shorts.instagram_api_max_seconds_by_account`,
 * #10916)? Mesma regra do plano do publish-shorts (`instagramReelsApiFit`):
 * duração ilegível ou teto desligado = cabe (a API decide). Acima do teto o
 * Reels sai pelo Chrome (Passo B3b) e o timer não tenta publicar nem manda
 * `late` por isso: manda um lembrete (`guided`), uma vez por edição.
 */
export function instagramOverApiCap(config: unknown, durationSeconds: number | null): { over: true; reason: string } | { over: false } {
  const cfg = loadShortsConfig(config);
  const label = cfg.instagramAuthorPage === null ? "da diar.ia.br (env)" : `vinculada à página ${cfg.instagramAuthorPage}`;
  const fit = instagramReelsApiFit(durationSeconds, loadInstagramApiMaxSeconds(config, cfg.instagramAuthorPage), label);
  return fit.fits ? { over: false } : { over: true, reason: fit.reason };
}

export type InstagramTimerDecision =
  /** `unseenLate`: passou de 3 h e só não alarma porque nada LOCAL mostra o vertical (o Drive ainda pode mostrar). */
  | { kind: "skip"; reason: string; unseenLate?: true }
  /**
   * #13759: o Reels está registrado com o 1º comentário pendente. `retry` roda
   * a retentativa; os outros estados só alarmam (`first-comment-stuck`).
   */
  | { kind: "first-comment"; reason: string; state: Exclude<FirstCommentRetryState, { kind: "none" }> }
  | { kind: "wait"; reason: string; at: string; hhmm: string }
  | { kind: "late"; reason: string; at: string; hhmm: string }
  | { kind: "publish"; at: string; hhmm: string };

/** Puro: o que fazer nesta execução, antes de tocar no Drive ou na API. */
export function decideInstagramTimerRun(input: {
  config: unknown;
  reviewedExists: boolean;
  /** Todos os arquivos do registro da edição (`readShortsRegistryRaws`). */
  registryRaws: ReadonlyArray<{ path: string; raw: string }>;
  aammdd: string;
  now: Date;
  /**
   * O dia teve vertical? (corte ou genérico no disco, corte já baixado, ou o
   * `/diaria-publica` já registrou outro destino; ou o Drive mostra o
   * vertical em `Final/`, `driveShowsVertical`). Sem isso, passar do horário
   * não alarma: a Etapa 5 pode seguir sem vídeo.
   */
  videoSeen: boolean;
}): InstagramTimerDecision {
  const cfg = loadShortsConfig(input.config);
  if (!cfg.instagram) return { kind: "skip", reason: "publishing.shorts.instagram = false" };
  if (cfg.instagramBackend !== "timer-300") {
    return { kind: "skip", reason: `publishing.shorts.instagram_backend = ${cfg.instagramBackend} (o timer só age com timer-300)` };
  }
  if (!input.reviewedExists) return { kind: "skip", reason: `sem 02-reviewed.md da edição ${input.aammdd} (dia sem edição)` };
  const registered: Array<{ path: string; entry: ShortPublishedEntry }> = [];
  for (const { path, raw } of input.registryRaws) {
    // Registro ilegível lança: nunca vira "nada publicado" (duplicaria o Reels).
    const entry = parseShortsPublishedFile(raw, input.aammdd, path).entries.find((e) => e.destination === "instagram");
    if (entry) registered.push({ path, entry });
  }
  if (registered.length) {
    const { path, entry } = registered[0];
    const skip: InstagramTimerDecision = { kind: "skip", reason: `instagram já registrado (${entry.status}${entry.url ? `, ${entry.url}` : ""} em ${basename(path)})` };
    // #13759: comentário já registrado em qualquer arquivo vence a pendência de outro.
    if (registered.some((r) => r.entry.first_comment_id)) return skip;
    const pending = registered.find((r) => r.entry.first_comment_pending !== undefined);
    if (!pending) return skip;
    const state = firstCommentRetryState(pending.entry);
    if (state.kind === "none") return skip;
    return { kind: "first-comment", reason: `instagram registrado (${basename(pending.path)}) com o 1º comentário pendente: ${state.kind}`, state };
  }
  const { hhmm } = resolveShortTime(loadShortScheduleConfig(input.config), input.aammdd, "instagram");
  const at = resolveEditionScheduledAt(input.aammdd, hhmm);
  const deltaMs = input.now.getTime() - Date.parse(at);
  if (deltaMs < 0) return { kind: "wait", reason: `antes do horário do vertical (${hhmm} BRT)`, at, hhmm };
  if (deltaMs > MAX_FIRE_LATENESS_MS) {
    if (!input.videoSeen) return { kind: "skip", reason: `${hhmm} BRT passou há mais de 3 h e o dia não teve vertical — nada a avisar`, unseenLate: true };
    return {
      kind: "late",
      at,
      hhmm,
      reason: `${hhmm} BRT passou há ${Math.round(deltaMs / 60_000)} min (teto ${MAX_FIRE_LATENESS_MS / 3_600_000} h) e o Reels não está registrado`,
    };
  }
  return { kind: "publish", at, hhmm };
}

/** Puro: sem vídeo pro Instagram até `horário + 1 h`, num dia que teve vertical, alarma. */
export function shouldAlarmMissingVideo(now: Date, at: string, videoSeen: boolean): boolean {
  return videoSeen && now.getTime() - Date.parse(at) >= MISSING_VIDEO_ALARM_AFTER_MS;
}

export type InstagramCutLookup =
  | { kind: "found"; fileId: string; name: string; modifiedTime: string | null }
  /** O Drive diz que não há corte do Instagram (ou não tem nada a dizer sobre ele). */
  | { kind: "none"; reason: string }
  /**
   * Ambíguo, pasta duplicada: o editor escolhe (`immediate`: alarma já). Sem
   * proporção (`orientation-unknown`, o Drive ainda processando o metadado):
   * espera, e só alarma depois de `MISSING_VIDEO_ALARM_AFTER_MS`.
   */
  | { kind: "needs-editor"; reason: string; immediate: boolean; selection?: string }
  | { kind: "error"; reason: string };

/** Puro: o Drive mostra um vertical da edição em `Final/` (achado ou ambíguo)? */
export function driveShowsVertical(lookup: InstagramCutLookup): boolean {
  return lookup.kind === "found" || lookup.kind === "needs-editor";
}

/** Puro: lê a saída do `fetch-drive-video.ts --orientation vertical --target instagram`. */
export function interpretInstagramCutLookup(exitCode: number | null, stdout: string): InstagramCutLookup {
  let out: any;
  try {
    out = JSON.parse(stdout);
  } catch {
    return { kind: "error", reason: `fetch-drive-video.ts sem JSON (exit ${exitCode})` };
  }
  const action = out?.action;
  if (action === "print-id" && typeof out.file?.id === "string" && out.file.id) {
    return { kind: "found", fileId: out.file.id, name: String(out.file.name ?? ""), modifiedTime: typeof out.file.modifiedTime === "string" ? out.file.modifiedTime : null };
  }
  if (action === "none") return { kind: "none", reason: `nenhum vertical no Drive (${out.reason ?? "sem motivo"})` };
  // `exists`/`already-published` não vêm com --target instagram (o corte não é
  // o arquivo local que o fetch confere); se vierem, não dizem nada do corte.
  if (action === "exists" || action === "already-published") return { kind: "none", reason: `fetch-drive-video.ts: ${action} (nada sobre o corte do Instagram)` };
  if (action === "needs-editor") {
    if (out.selection === "orientation-unknown") {
      return {
        kind: "needs-editor",
        immediate: false,
        reason: "o Drive ainda não mostra a proporção do vídeo final (metadado processando, orientation-unknown) — se continuar assim, confira o arquivo em Final/ (Passo B1 do /diaria-publica)",
      };
    }
    if (out.selection === "orientation-mismatch") {
      // #13389: o vertical subiu com a proporção errada; o editor reexporta.
      return {
        kind: "needs-editor",
        immediate: true,
        selection: "orientation-mismatch",
        reason: `vertical no Drive com a proporção errada: ${out.reason ?? "sem motivo"} (Passo B1 do /diaria-publica)`,
      };
    }
    return {
      kind: "needs-editor",
      immediate: true,
      reason: `o Drive tem mais de um candidato ou um arquivo ambíguo (${out.selection ?? "?"}) — o editor escolhe (Passo B1 do /diaria-publica); o timer não escolhe`,
    };
  }
  return { kind: "error", reason: `fetch-drive-video.ts: ${action ?? "sem action"} (exit ${exitCode})${out?.error ? ` — ${out.error}` : ""}` };
}

export interface InstagramCutSidecar {
  fileId: string;
  modifiedTime: string | null;
}

export type InstagramVideoChoice =
  /**
   * `unverified`: o Drive não respondeu e o corte do disco vai sem conferência
   * (#11368); se o Reels sair, o timer avisa (`cut-unverified`).
   */
  | { kind: "use-local"; path: string; source: "instagram-cut" | "generic"; note?: string; unverified?: true }
  | { kind: "download"; path: string; fileId: string; name: string; modifiedTime: string | null }
  /** `alarmNow`: avisa já; senão só depois de `MISSING_VIDEO_ALARM_AFTER_MS` (`shouldAlarmMissingVideo`). */
  /** `selection`: o do `needs-editor` do fetch (#13389: `orientation-mismatch` muda a instrução do alarme). */
  | { kind: "wait"; reason: string; alarm: "missing-video" | "drive-needs-editor"; alarmNow: boolean; selection?: string }
  | { kind: "error"; reason: string };

/**
 * Puro: qual arquivo o timer publica. O corte do Instagram vence (é o recorte
 * para o teto de duração dele, #11222) e é rebaixado quando o Drive mostra
 * outro id ou `modifiedTime`. O genérico só quando o Drive diz que não há
 * corte, e só se já estiver no disco. Ambíguo nunca cai no genérico.
 * Corte do disco que veio do Drive (sidecar com `fileId`) e sumiu de lá: o
 * editor apagou ou trocou o `_Instagram_`, e ele não é reaproveitado (#11368).
 */
export function chooseInstagramVideo(input: {
  instagramCutPath: string;
  instagramCutExists: boolean;
  /** O que foi baixado da última vez (`INSTAGRAM_CUT_SIDECAR_FILE`); null = desconhecido. */
  cutSidecar: InstagramCutSidecar | null;
  genericPath: string;
  genericExists: boolean;
  lookup: InstagramCutLookup;
}): InstagramVideoChoice {
  const { lookup } = input;
  switch (lookup.kind) {
    case "found": {
      const same = input.instagramCutExists && input.cutSidecar?.fileId === lookup.fileId && input.cutSidecar.modifiedTime === lookup.modifiedTime;
      if (same) return { kind: "use-local", path: input.instagramCutPath, source: "instagram-cut" };
      return { kind: "download", path: input.instagramCutPath, fileId: lookup.fileId, name: lookup.name, modifiedTime: lookup.modifiedTime };
    }
    case "needs-editor":
      return { kind: "wait", reason: lookup.reason, alarm: "drive-needs-editor", alarmNow: lookup.immediate, ...(lookup.selection ? { selection: lookup.selection } : {}) };
    case "none": {
      // Sem sidecar o corte não veio do Drive pelo timer (posto à mão): segue valendo.
      const staleId = input.instagramCutExists && input.cutSidecar?.fileId ? input.cutSidecar.fileId : null;
      if (input.instagramCutExists && !staleId) return { kind: "use-local", path: input.instagramCutPath, source: "instagram-cut", note: `${lookup.reason}; usando o corte já baixado` };
      const stale = staleId ? `; o corte já baixado (${staleId}) não está mais no Drive e não é reaproveitado` : "";
      if (input.genericExists) return { kind: "use-local", path: input.genericPath, source: "generic", note: `${lookup.reason}${stale}` };
      return { kind: "wait", reason: `${lookup.reason}${stale} e sem o vertical genérico no disco`, alarm: "missing-video", alarmNow: false };
    }
    case "error":
      // Fail-soft só com o corte já no disco; sem ele, nunca cai no genérico em silêncio.
      if (input.instagramCutExists) {
        return { kind: "use-local", path: input.instagramCutPath, source: "instagram-cut", note: `Drive indisponível (${lookup.reason}); usando o corte já baixado`, unverified: true };
      }
      return { kind: "error", reason: lookup.reason };
  }
}

export type InstagramTimerOutcome =
  | { kind: "done"; detail: string }
  | { kind: "wait"; detail: string }
  /**
   * `failed`: sai exit 1 (unit `failed`) além do alarme. `unrecorded` (#13799,
   * #13803): retentativa do 1º comentário que não gravou nada nem postou; o
   * timer conta as seguidas e escala (`escalateUnrecordedFirstComment`).
   */
  | { kind: "alarm"; key: InstagramTimerAlarmKey; detail: string; failed: boolean; unrecorded?: true };

type PlanAction = ShortsPlanItem["action"];

/** Puro: lê a saída do `publish-shorts.ts --only instagram --publish --instagram-timer`. */
export function interpretInstagramTimerOutput(exitCode: number | null, stdout: string, stderrTail = ""): InstagramTimerOutcome {
  let out: any;
  try {
    out = JSON.parse(stdout);
  } catch {
    return { kind: "alarm", key: "no-output", failed: true, detail: `publish-shorts.ts sem JSON (exit ${exitCode})${stderrTail ? `. Fim do stderr:\n${stderrTail}` : ""}` };
  }
  const result = Array.isArray(out?.results) ? out.results.find((r: any) => r?.destination === "instagram") : undefined;
  if (result) {
    const e = result.entry;
    const where = e ? (e.url ?? e.id) : "";
    if (result.ok && e) {
      if (result.alreadyRegistered && result.matchedBy === "time-window") {
        return { kind: "alarm", key: "check-permalink", failed: false, detail: `Reels sem o marcador da edição achado só pelo horário e registrado (${where}) — confira o permalink` };
      }
      // #11368: aviso do publish (convite de collab descartado) não fica só no journal.
      const warnings: string[] = Array.isArray(result.warnings) ? result.warnings.filter((w: unknown): w is string => typeof w === "string" && w.length > 0) : [];
      const warned = warnings.length ? `: ${warnings.join("; ")}` : "";
      // #11355: registro que não diz onde o Reels está nunca vira `done` em silêncio.
      if (e.status === "send_unknown") {
        return { kind: "alarm", key: "send-unknown", failed: false, detail: `envio sem confirmação (${where})${warned}` };
      }
      if (e.status === "published" && !e.url) {
        return { kind: "alarm", key: "check-permalink", failed: false, detail: `Reels registrado sem permalink (id ${e.id})${warned}` };
      }
      // #13759: o 1º comentário falhou no publish; vira alarme próprio (o timer retenta), não "collab".
      if (!result.alreadyRegistered && e.first_comment_pending) {
        const key: InstagramTimerAlarmKey = e.first_comment_pending.uncertain ? "first-comment-stuck" : "first-comment";
        return { kind: "alarm", key, failed: false, detail: `Reels publicado (${e.status} ${where}), 1º comentário pendente: ${e.first_comment_pending.error ?? "?"}${warned}` };
      }
      if (!result.alreadyRegistered && warnings.length) {
        return { kind: "alarm", key: "collab", failed: false, detail: `Reels publicado (${e.status} ${where}) com aviso: ${warnings.join("; ")}` };
      }
      // #11828: Reels feito à mão registrado sem o collab esperado — o aviso sai no detalhe, sem alarme (o registro vale).
      return { kind: "done", detail: `${result.alreadyRegistered ? "já estava na conta/registro" : "publicado"}: ${e.status} ${where}${result.alreadyRegistered ? warned : ""}` };
    }
    if (e) {
      // Inclui o gate que ACHOU o Reels na conta e não conseguiu gravar (cause "preflight", persist-failed).
      return { kind: "alarm", key: "published-unregistered", failed: true, detail: `o Reels ESTÁ NO AR (${where}), mas o registro não foi gravado: ${result.error ?? "?"}. Não reposte; registre com --mark instagram=${e.url ?? "URL"}` };
    }
    if (result.cause === "preflight") {
      // A conferência da conta não deixou publicar: nunca "o publish falhou" (o corpo mandaria repostar).
      // `read-failed`: a conta não respondeu (credencial, 5xx) — urgente, o Reels não sai;
      // o resto (`blocked`, ou motivo desconhecido) pode ter Reels na conta.
      // `author-unchecked` (#11421): o perfil da autora à mão não foi conferido (sem credencial) — pode ter o Reels.
      const key: InstagramTimerAlarmKey =
        result.preflight === "read-failed" ? "preflight-read-failed" : result.preflight === "author-unchecked" ? "author-unchecked" : "preflight-blocked";
      return { kind: "alarm", key, failed: true, detail: `conferência da conta (${result.preflight ?? "?"}): ${result.error ?? "sem mensagem"}` };
    }
    return { kind: "alarm", key: "publish-failed", failed: true, detail: String(result.error ?? "falha sem mensagem") };
  }
  const item = Array.isArray(out?.items) ? out.items.find((i: any) => i?.destination === "instagram") : undefined;
  if (!item) return { kind: "alarm", key: "publish-failed", failed: true, detail: `plano sem o destino instagram (exit ${exitCode})` };
  const detail = String(item.detail ?? "");
  const action = item.action as PlanAction;
  switch (action) {
    case "skip_done":
      return { kind: "done", detail: "já registrado" };
    case "pending_schedule":
      return { kind: "wait", detail: detail || "antes do horário" };
    case "guided":
      return { kind: "alarm", key: "guided", failed: false, detail: `acima do teto de duração da API: ${detail || "passo guiado"}` };
    case "skip_late":
      return { kind: "alarm", key: "late", failed: false, detail };
    case "skip_missing_credentials":
      // #11355: sem R2 o Reels da @diar.ia.br não sobe, e o token do Instagram não tem culpa.
      if (item.cause === "public_video") return { kind: "alarm", key: "credentials", failed: true, detail: `sem R2 no 300: ${detail}` };
      return { kind: "alarm", key: "credentials", failed: true, detail: `sem credencial do Instagram no 300: ${detail}` };
    case "skip_invalid":
      return { kind: "alarm", key: "publish-failed", failed: true, detail: `legenda/plano inválido: ${detail}` };
    case "skip_delegated":
      return { kind: "alarm", key: "publish-failed", failed: true, detail: `a rodada do timer recebeu skip_delegated (backend do Instagram mudou?): ${detail}` };
    case "publish":
    case "enqueue":
    case "buffer":
      return { kind: "alarm", key: "publish-failed", failed: true, detail: `plano com ${action} e sem resultado do instagram (exit ${exitCode})` };
    default: {
      const unknown: never = action;
      return { kind: "alarm", key: "publish-failed", failed: true, detail: `ação inesperada do plano: ${String(unknown)} (exit ${exitCode})` };
    }
  }
}

/**
 * Puro (#13759): lê a saída do `retry-instagram-first-comment.ts`. Sucesso ou
 * nada pendente = `done`; falha com tentativa sobrando = `first-comment`;
 * esgotado, resposta sem id ou registro ilegível = `first-comment-stuck`.
 *
 * #13803: filho sem JSON (crash no import, `.env` quebrado) e `error` (exceção
 * da rodada) são falha de infraestrutura com a pendência retentável: viram
 * `first-comment` com `unrecorded`, nunca stuck ("comente à mão") — o editor
 * comentaria e a hora seguinte postaria outro. Se o POST chegou a rodar, a
 * marca de envio (#13791) ficou gravada e a execução seguinte só alarma.
 */
export function interpretFirstCommentRetryOutput(exitCode: number | null, stdout: string, stderrTail = ""): InstagramTimerOutcome {
  let out: any;
  try {
    out = JSON.parse(stdout.trim().split("\n").pop() ?? "");
  } catch {
    return {
      kind: "alarm",
      key: "first-comment",
      failed: false,
      unrecorded: true,
      detail: `retry-instagram-first-comment.ts sem JSON (exit ${exitCode})${stderrTail ? `. Fim do stderr:\n${stderrTail}` : ""}`,
    };
  }
  const attempts = typeof out?.attempts === "number" ? ` (tentativa ${out.attempts} de ${out.max_attempts ?? "?"})` : "";
  switch (out?.action) {
    case "none":
      return { kind: "done", detail: `1º comentário: nada pendente (${out.reason ?? "?"})` };
    case "commented":
      return { kind: "done", detail: `1º comentário publicado na retentativa: ${out.comment_id} no Reels ${out.media_id}` };
    case "failed":
      if (out.exhausted || out.uncertain) {
        return {
          kind: "alarm",
          key: "first-comment-stuck",
          failed: false,
          detail: `1º comentário do Reels ${out.media_id} ${out.uncertain ? "com resposta sem id (pode existir)" : "não saiu e as tentativas acabaram"}${attempts}: ${out.error}. Texto: ${out.message}`,
        };
      }
      return {
        kind: "alarm",
        key: "first-comment",
        failed: false,
        ...(out.not_recorded === true ? { unrecorded: true as const } : {}),
        detail: `1º comentário do Reels ${out.media_id} falhou de novo${attempts}: ${out.error}. Texto: ${out.message}`,
      };
    case "error":
      return { kind: "alarm", key: "first-comment", failed: false, unrecorded: true, detail: `retentativa do 1º comentário falhou com exceção: ${out.reason ?? "?"}` };
    case "exhausted":
    case "uncertain":
      return {
        kind: "alarm",
        key: "first-comment-stuck",
        failed: false,
        detail: `1º comentário do Reels ${out.media_id} ${out.action === "uncertain" ? "em estado incerto (pode existir)" : "sem tentativa sobrando"}${attempts}: ${out.error}. Texto: ${out.message}`,
      };
    case "invalid":
      return { kind: "alarm", key: "first-comment-stuck", failed: false, detail: `1º comentário pendente sem retentativa possível: ${out.reason ?? "?"}` };
    default:
      return { kind: "alarm", key: "first-comment-stuck", failed: false, detail: `retry-instagram-first-comment.ts com action inesperada (${String(out?.action)}, exit ${exitCode})` };
  }
}

/** Puro (#13759): motivo do alarme para uma pendência que o timer nem tenta (esgotada, incerta, ilegível). */
export function firstCommentStuckDetail(state: Exclude<FirstCommentRetryState, { kind: "none" | "retry" }>): string {
  if (state.kind === "invalid") return `1º comentário pendente sem retentativa possível: ${state.reason}`;
  // #13791: a marca de envio que ficou (o registro não gravou depois do POST) também é incerta.
  const what = state.kind === "uncertain" ? (state.pending.sending ? "com uma tentativa sem resultado gravado (pode existir)" : "com resposta sem id (pode existir)") : "sem tentativa sobrando";
  return `1º comentário do Reels ${state.mediaId} ${what} (tentativa ${state.pending.attempts}): ${state.pending.error}. Texto: ${state.pending.message}`;
}

/**
 * #13799: execuções SEGUIDAS da retentativa que não gravaram nada no registro
 * (marca de envio que não grava, filho sem JSON, exceção). Essas não somam
 * `attempts` no registro, então sem este contador o `first-comment-stuck` nunca
 * sairia e o Reels terminaria o dia sem comentário e sem aviso.
 */
export const INSTAGRAM_FIRST_COMMENT_UNRECORDED_FILE = "_internal/.shorts-instagram-first-comment-unrecorded.json";

/** #13799: a partir de quantas execuções seguidas sem gravar o timer escala para `first-comment-stuck`. */
export const INSTAGRAM_FIRST_COMMENT_UNRECORDED_ESCALATE_AFTER = 3;

/** Puro (#13799): o contador lido; ilegível ou de outra edição = 0. */
export function parseFirstCommentUnrecordedCount(raw: string | null, aammdd: string): number {
  if (!raw) return 0;
  try {
    const o = JSON.parse(raw);
    return o?.aammdd === aammdd && Number.isInteger(o?.count) && o.count > 0 ? o.count : 0;
  } catch {
    return 0;
  }
}

/**
 * Puro (#13799): a saída escalada. `first-comment` sem nada gravado pela
 * `count`-ésima vez seguida vira `first-comment-stuck`; o resto passa igual.
 */
export function escalateUnrecordedFirstComment(outcome: InstagramTimerOutcome, count: number, message: string): InstagramTimerOutcome {
  if (outcome.kind !== "alarm" || outcome.key !== "first-comment" || !outcome.unrecorded) return outcome;
  if (count < INSTAGRAM_FIRST_COMMENT_UNRECORDED_ESCALATE_AFTER) return outcome;
  // O editor comenta à mão com o texto: sem JSON e exceção não o trazem no detalhe.
  const text = outcome.detail.includes("Texto: ") ? "" : `. Texto: ${message}`;
  return {
    kind: "alarm",
    key: "first-comment-stuck",
    failed: false,
    detail: `a retentativa do 1º comentário rodou ${count} vezes seguidas sem gravar nada no registro (a gravação ou o próprio script falham, não a Graph): o timer para de tentar nesta edição. Última: ${outcome.detail}${text}`,
  };
}

/** Puro: corpo do alarme, por motivo, com os comandos já com a edição e o arquivo. */
export function buildInstagramTimerAlarm(input: {
  aammdd: string;
  key: InstagramTimerAlarmKey;
  reason: string;
  /**
   * `--video` do comando manual: caminho RELATIVO à raiz do repo (o comando
   * roda no 300, cwd no checkout), nunca o absoluto da máquina. null = não há
   * vídeo no disco nem id do corte no Drive (#11368): o comando pela API sai
   * do corpo, que diz por quê.
   */
  videoArg: string | null;
  /** Id do corte no Drive, quando conhecido (vira `--from-drive ID`). */
  driveFileId?: string | null;
  /** `HH:MM` BRT do fim da janela (`instagramTimerDeadlineHhmm`); null = desconhecido. */
  deadlineHhmm?: string | null;
  /** #11389: `HH:MM` BRT do horário do vertical (o lembrete `guided` diz quando postar); null = desconhecido. */
  verticalHhmm?: string | null;
  /** #13389: `selection` do `needs-editor` do fetch; `orientation-mismatch` pede reexportar. */
  selection?: string;
}): { subject: string; body: string } {
  const { aammdd, key, reason, videoArg, driveFileId, deadlineHhmm, verticalHhmm, selection } = input;
  const published = PUBLISHED_KEYS.has(key);
  const lines = [
    "Achado automático da task `Diaria-Shorts-Instagram`",
    "(`scripts/shorts-instagram-timer.ts`, #11265).",
    "",
    `Motivo (${key}): ${reason}`,
    "",
  ];
  const confirm = `\`npx tsx scripts/publish-shorts.ts ${aammdd} --confirm-instagram\``;
  const manual = videoArg
    ? `\`npx tsx scripts/publish-shorts.ts ${aammdd} --only instagram --instagram-timer --publish --now --video ${videoArg}${driveFileId ? ` --from-drive ${driveFileId}` : ""} ${publishConfirmSuffix(aammdd)}\``
    : null;
  let subject: string;
  if (key === "guided") {
    // #11389: limite conhecido da API, não falha: lembrete único por edição, nunca `late`.
    lines.push(
      "Lembrete, não é falha: o vertical desta edição passa do teto de duração da API do Instagram nesta conta, então o timer do 300 não publica o Reels. Ele sai pelo Chrome.",
      "O que fazer:",
      `- Postar pelo instagram.com no Chrome (Passo B3b do \`/diaria-publica\`)${verticalHhmm ? ` às ${verticalHhmm} BRT` : " no horário do vertical"}, ${instagramChromeRouteText()}.`,
      `- Não precisa registrar à mão (#15411): depois do horário o timer lê a conta autora de hora em hora e registra sozinho o único Reels com o título do D1 na legenda a até ${CORTE_GUIDED_IG_WINDOW_MS / 60_000} min do horário. Se ele não achar (legenda trocada, post fora da janela), sai outro aviso; aí registre com ${confirm} ou com \`--confirm-instagram --url URL\`.`,
      "Este lembrete sai uma vez por edição, e o timer não manda o alarme de atraso (`late`) por esse motivo.",
    );
    subject = `[diar.ia.br] Reels do Instagram de ${aammdd}: postar pelo Chrome${verticalHhmm ? ` às ${verticalHhmm}` : ""} (acima do teto da API, lembrete)`;
  } else if (key === "guided-ambiguous" || key === "guided-unregistered") {
    // #15411: o Reels guiado nunca sai pelo timer; ele só registra o único Reels achado na conta autora.
    lines.push(
      "O Reels desta edição sai pelo passo guiado (vídeo acima do teto da API, postado pelo Chrome): o timer não publica, só registra sozinho quando acha UM Reels na conta autora com o título do D1 na legenda perto do horário do vertical.",
      "Confira a conta antes de qualquer coisa; NÃO reposte sem conferir.",
      `- Se o Reels da edição está lá: registre com ${confirm} (com \`--media-id ID\` quando houver mais de um candidato) ou com \`--confirm-instagram --url URL\`.`,
      `- Se não está: poste pelo instagram.com no Chrome (Passo B3b do \`/diaria-publica\`), ${instagramChromeRouteText()}, e registre do mesmo jeito.`,
      key === "guided-ambiguous"
        ? "O timer não registra enquanto houver mais de um candidato; registrado o certo, ele para de procurar. Este aviso sai uma vez por edição."
        : "O timer segue procurando a cada hora até o fim do dia e registra sozinho se o Reels aparecer; este aviso sai uma vez por edição.",
    );
    subject =
      key === "guided-ambiguous"
        ? `[diar.ia.br] Reels do Instagram de ${aammdd}: mais de um Reels candidato na conta (registro guiado)`
        : `[diar.ia.br] Reels do Instagram de ${aammdd}: Reels guiado sem registro 3 h depois do horário`;
  } else if (key === "collab") {
    lines.push(
      "O Reels está no ar e registrado; NÃO reposte.",
      "O Instagram devolveu um aviso depois de publicar (ex.: o convite de collab descartado). Confira o Reels no app e, se o collab sumiu, convide a conta de novo editando o post.",
    );
    subject = `[diar.ia.br] Reels do Instagram de ${aammdd}: publicado com aviso (${key})`;
  } else if (key === "first-comment") {
    lines.push(
      "O Reels está no ar e registrado; NÃO reposte.",
      "A legenda diz que o link do vídeo completo está no 1º comentário, mas o comentário não saiu (ex.: token sem `instagram_manage_comments`).",
      `O timer do 300 tenta de novo sozinho a cada execução (de hora em hora), até ${INSTAGRAM_FIRST_COMMENT_MAX_ATTEMPTS} tentativas no total; se acabarem, ou se ${INSTAGRAM_FIRST_COMMENT_UNRECORDED_ESCALATE_AFTER} execuções seguidas falharem sem gravar nada no registro, sai outro alarme (\`first-comment-stuck\`) e o timer para de tentar.`,
      "Não comente à mão enquanto o timer tenta: sairiam dois comentários. Para tentar já: " +
        `\`npx tsx scripts/retry-instagram-first-comment.ts ${aammdd}\` (no 300).`,
    );
    subject = `[diar.ia.br] Reels do Instagram de ${aammdd}: 1º comentário com o link não saiu (${key}, o timer retenta)`;
  } else if (key === "first-comment-stuck") {
    lines.push(
      "O Reels está no ar e registrado; NÃO reposte.",
      "O 1º comentário com o link por edição não sai sozinho: as tentativas acabaram, a Graph respondeu sem id ou não respondeu, uma tentativa ficou sem resultado gravado (nos três casos o comentário pode existir, #13791), a retentativa falhou várias vezes seguidas sem gravar nada (#13799) ou o registro não permite retentar.",
      "O que fazer: confira os comentários do Reels no app. Se o link não está lá, comente à mão com o texto do motivo acima.",
      "Depois deste alarme o timer não comenta mais nesta edição (#13803), então comentar à mão não duplica.",
      "Este alarme sai uma vez por edição.",
    );
    subject = `[diar.ia.br] Reels do Instagram de ${aammdd}: comentar o link à mão (${key})`;
  } else if (key === "cut-unverified") {
    lines.push(
      "O Drive não respondeu e o timer publicou o corte `_Instagram_` já baixado, sem conferir se ele ainda é o que está no Drive.",
      "Se você trocou ou apagou o corte no Drive depois do download, confira o Reels publicado; o timer não reposta sozinho.",
    );
    subject = `[diar.ia.br] Reels do Instagram de ${aammdd}: publicado sem conferir o corte no Drive (${key})`;
  } else if (key === "send-unknown") {
    lines.push(
      "O Reels PODE estar no ar: o `media_publish` falhou e a consulta do container também, então o timer não repete o envio e não volta a tentar.",
      `- Se está na conta: registre com ${confirm} ou \`--mark instagram=URL\`.`,
      "- Se não está: poste pelo Chrome (Passo B3b do `/diaria-publica`) e registre do mesmo jeito.",
    );
    subject = `[diar.ia.br] Reels do Instagram de ${aammdd}: conferir se saiu (${key})`;
  } else if (published) {
    lines.push(
      key === "check-permalink"
        ? "O Reels está registrado. Confira se o permalink é mesmo o desta edição (ou, se o registro saiu sem permalink, ache o Reels na conta); se não for, ou se faltar, corrija o registro com `--mark instagram=URL`."
        : `O Reels está no ar. NÃO reposte: registre com \`npx tsx scripts/publish-shorts.ts ${aammdd} --mark instagram=URL\` (ou ${confirm}).`,
    );
    subject = `[diar.ia.br] Reels do Instagram de ${aammdd}: conferir registro (${key})`;
  } else if (key === "preflight-blocked") {
    // Nunca sugerir publicar: a conta pode já ter o Reels da edição.
    lines.push(
      "Confira a conta antes; não reposte. O timer não publicou porque não conseguiu afirmar que o Reels da edição ainda não está na conta.",
      `- Se o Reels da edição está lá: registre com ${confirm} (com \`--media-id ID\` quando houver mais de um candidato).`,
    );
    subject = `[diar.ia.br] Reels do Instagram de ${aammdd}: conferir a conta (${key})`;
  } else if (key === "author-unchecked") {
    // #11421: o Reels pode estar no perfil da autora à mão — nunca sugerir publicar pela API.
    lines.push(
      `O timer não publicou: a conta da API não tem o Reels da edição, mas o perfil do @${INSTAGRAM_CHROME_ROUTE.authorUsername} (onde fica o Reels postado à mão) não pôde ser conferido por falta da credencial da página ${INSTAGRAM_CHROME_ROUTE.authorPage} no 300. Publicar sem conferir poderia duplicar o Reels em conta pública.`,
      "O que fazer (uma das duas):",
      `- Postar pelo instagram.com no Chrome (Passo B3b do \`/diaria-publica\`), ${instagramChromeRouteText()}, e registrar com ${confirm} ou com \`--confirm-instagram --url URL\`. Se já postou, só registre.`,
      `- Ou fornecer a credencial da página ${INSTAGRAM_CHROME_ROUTE.authorPage} no 300; a próxima execução (de hora em hora${deadlineHhmm ? `, até ${deadlineHhmm} BRT` : ""}) confere o perfil e publica se o Reels não estiver lá.`,
      "Este alarme sai uma vez por edição.",
    );
    subject = `[diar.ia.br] Reels do Instagram de ${aammdd}: postar pelo Chrome ou fornecer a credencial do @${INSTAGRAM_CHROME_ROUTE.authorUsername} (${key})`;
  } else if (key === "preflight-read-failed") {
    // A conta não respondeu: o Reels não sai, mas nada diz que ele não está lá — nunca sugerir publicar.
    lines.push(
      "O timer não conseguiu ler a conta do Instagram (token expirado, permissão ou erro da API) e não publicou: o Reels não sai enquanto a leitura falhar.",
      `A próxima execução (de hora em hora${deadlineHhmm ? `, até ${deadlineHhmm} BRT` : ""}) confere a conta de novo sozinha.`,
      "O que fazer: confira a conta e a credencial do Instagram no 300 antes de qualquer repost.",
      `- Se o Reels da edição já está na conta: registre com ${confirm}.`,
      "- Se não está: renove a credencial; a próxima execução publica dentro da janela.",
    );
    subject = `[diar.ia.br] Reels do Instagram de ${aammdd} não saiu: a leitura da conta falhou (${key})`;
  } else {
    if (key === "late") lines.push("Passadas 3 h do horário do vertical o timer NÃO publica mais sozinho.");
    if (key === "missing-video") {
      lines.push(`Suba o vertical \`_Vertical_\` em \`${aammdd}/Final/\` no Drive; até 3 h depois do horário do vertical${deadlineHhmm ? ` (${deadlineHhmm} BRT)` : ""} a próxima execução (de hora em hora) publica.`);
    }
    if (key === "drive-needs-editor" && selection === "orientation-mismatch") {
      lines.push(`Reexporte o vertical na proporção vertical (1080x1920) em \`${aammdd}/Final/\` (ou \`Editados/\`) no Drive; a próxima execução publica.`);
    } else if (key === "drive-needs-editor") {
      lines.push(
        `Deixe um só \`_Vertical_\` em \`${aammdd}/Final/\` no Drive (ou uma só pasta \`${aammdd}\`; se o Drive ainda não mostra a proporção do arquivo, confira se ele terminou de processar); a próxima execução publica.`,
      );
    }
    if (RETRY_KEYS.has(key)) {
      lines.push(
        `O timer volta a tentar sozinho de hora em hora${deadlineHhmm ? ` até ${deadlineHhmm} BRT (3 h depois do horário do vertical)` : " até 3 h depois do horário do vertical"}; resolvida a causa, não precisa fazer nada.`,
      );
    }
    lines.push("O que fazer:", `- Postar no instagram.com (Passo B3b do \`/diaria-publica\`), ${instagramChromeRouteText()}, e registrar com ${confirm}.`);
    if (key !== "late") {
      // #11794: a próxima rodada ainda pode publicar, e o Reel à mão leva 30 a 60 s para aparecer na conta.
      lines.push("  Cuidado: postar à mão perto da hora cheia pode duplicar o Reels. O timer tenta de novo de hora em hora e o Reel leva de 30 a 60 s para aparecer na conta. Afaste o post da hora cheia e registre logo depois.");
    }
    if (API_OPTION_KEYS.has(key) && !manual) {
      lines.push("- Pela API, daqui não: não há vídeo do Instagram no disco do 300 nem o id do corte no Drive (baixe antes, Passo B1 do `/diaria-publica`).");
    } else if (API_OPTION_KEYS.has(key)) {
      lines.push(
        `- Ou publicar pela API, conferindo antes que o Reels não está na conta: ${manual}. ` +
          "Rode SÓ NO 300: de outra máquina o comando vira um segundo escritor (o lock do timer não cruza máquina) e o Reels sai duplicado.",
      );
    }
    subject = `[diar.ia.br] Reels do Instagram de ${aammdd} não saiu pelo timer do 300 (${key})`;
  }
  return { subject, body: lines.join("\n") };
}

/**
 * Puro: este alarme já está coberto pelo estado da edição? O mesmo alarme
 * (`alarmId`: motivo, e a causa nos motivos que juntam causas) não repete
 * (salvo com o e-mail pendente: aí reenvia); e `late` não sai depois de um
 * motivo que diz "não reposte" (`guided`, `preflight-blocked`,
 * `published-unregistered`, `check-permalink` — entregue ou pendente): o corpo
 * do `late` manda publicar e o Reels pode estar no ar (ou, no `guided`, é o
 * mesmo problema e seria um 2º e-mail urgente).
 */
export function alarmSuppressed(stateRaw: string | null, key: InstagramTimerAlarmKey, id: string = key): boolean {
  const state = parseAlarmState(stateRaw);
  const seen = [...state.alarmed, ...state.emailPending].map(alarmKeyOf);
  if (key === "late" && LATE_BLOCKER_KEYS.some((k) => seen.includes(k))) return true;
  if (state.emailPending.includes(id)) return false;
  return state.alarmed.includes(id);
}

/** Puro: lê o sidecar do corte; ilegível = desconhecido (rebaixa). */
export function parseCutSidecar(raw: string | null): InstagramCutSidecar | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    if (typeof o?.fileId !== "string") return null;
    return { fileId: o.fileId, modifiedTime: typeof o.modifiedTime === "string" ? o.modifiedTime : null };
  } catch {
    return null;
  }
}

export type DriveVerticalCheck = { kind: "yes" } | { kind: "no" } | { kind: "error"; reason: string };

/**
 * Puro (#11368): o Drive mostra o vertical da edição em `Final/`? O corte do
 * Instagram (achado ou ambíguo) já basta, sem a 2ª consulta; senão o vertical
 * genérico (`_Outras redes_`). Num dia em que só o `_Instagram_` existe no
 * Drive o genérico não acharia nada. Erro de qualquer das consultas sem
 * resposta positiva da outra = `error`, nunca "sem vertical" (esconderia
 * `late`/`missing-video`).
 */
export function driveVerticalCheck(instagram: InstagramCutLookup, generic: () => InstagramCutLookup): DriveVerticalCheck {
  if (driveShowsVertical(instagram)) return { kind: "yes" };
  const g = generic();
  if (driveShowsVertical(g)) return { kind: "yes" };
  if (instagram.kind === "error") return { kind: "error", reason: instagram.reason };
  if (g.kind === "error") return { kind: "error", reason: g.reason };
  return { kind: "no" };
}

/** Puro: argumentos do publish-shorts da rodada do timer. */
export function instagramPublishArgs(aammdd: string, choice: Extract<InstagramVideoChoice, { kind: "use-local" | "download" }>): string[] {
  // `--now` (#11368): o timer já decidiu publicar dentro da janela; o publish-shorts
  // não recalcula o teto de 3 h depois do download (a 2h58 viraria skip_late).
  const args = ["scripts/publish-shorts.ts", aammdd, "--only", "instagram", "--publish", "--instagram-timer", "--now", ...publishConfirmArgs(aammdd), "--video", choice.path]; // #11741: a autorização do timer é a decisão do editor que o ligou (config), não uma pergunta por execução.
  if (choice.kind === "download") args.push("--from-drive", choice.fileId);
  return args;
}

/**
 * #11774: teto de cada filho (download do Drive, publish-shorts). Fica abaixo da
 * idade de lock velho (`SHORTS_TIMER_LOCK_STALE_MS`, 90 min): sem ele, um filho
 * travado segurava o lock e, passados os 90 min, outra rodada tomava o lock e
 * podia publicar junto com ele.
 */
export const INSTAGRAM_TIMER_CHILD_TIMEOUT_MS = 75 * 60_000;

function runTsx(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ["--import", "tsx", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
    timeout: INSTAGRAM_TIMER_CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (r.error) {
    if ((r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      throw new Error(`${args[0]} passou de ${INSTAGRAM_TIMER_CHILD_TIMEOUT_MS / 60_000} min e foi encerrado (#11774) — confira a conta antes de rodar o publish de novo`);
    }
    throw r.error;
  }
  if (r.stderr) process.stderr.write(r.stderr);
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function tail(text: string, lines = 15): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** Contexto do comando manual do alarme. */
interface AlarmContext {
  /**
   * Vídeo do `--video` (absoluto aqui; o corpo leva relativo à raiz do repo).
   * Ausente = o que houver no disco (`manualVideoFor`); null = nenhum.
   */
  videoPath?: string | null;
  driveFileId?: string | null;
  /** Horário do vertical (ISO) → `HH:MM` BRT do fim da janela. */
  at?: string | null;
  /** #13389: `selection` do `needs-editor` do fetch, para a instrução do alarme. */
  selection?: string;
}

/**
 * Vídeo do comando manual quando o chamador não sabe qual (#11368): o corte
 * do disco; sem ele, o corte pelo id do último download (`--from-drive`);
 * sem os dois, o genérico do disco; sem nada, null (o corpo não oferece a API
 * com um `--video` que não existe).
 */
function manualVideoFor(dir: string, aammdd: string): { videoPath: string | null; driveFileId: string | null } {
  const cut = join(dir, shortInstagramVideoFileName(aammdd));
  if (existsSync(cut)) return { videoPath: cut, driveFileId: null };
  const sidecarPath = join(dir, INSTAGRAM_CUT_SIDECAR_FILE);
  const sidecar = parseCutSidecar(existsSync(sidecarPath) ? readFileSync(sidecarPath, "utf8") : null);
  if (sidecar?.fileId) return { videoPath: cut, driveFileId: sidecar.fileId };
  const generic = join(dir, shortVideoFileName(aammdd));
  if (existsSync(generic)) return { videoPath: generic, driveFileId: null };
  return { videoPath: null, driveFileId: null };
}

/** `--video` do comando manual: relativo à raiz do repo (o comando roda no checkout do 300). */
function videoArgFor(path: string): string {
  const rel = relative(ROOT, path);
  return (rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path).split(sep).join("/");
}

/**
 * Abre (ou reaproveita) a issue do alarme, manda o e-mail e grava o estado.
 * `notifyDeps` é injetável (testes: `gh` e envio falsos); produção usa `{ cwd: ROOT }`.
 */
export async function alarm(
  dir: string,
  aammdd: string,
  key: InstagramTimerAlarmKey,
  reason: string,
  ctx: AlarmContext = {},
  notifyDeps: ShortsTimerNotifyDeps = { cwd: ROOT },
): Promise<boolean> {
  const statePath = join(dir, INSTAGRAM_TIMER_ALARM_STATE_FILE);
  const stateRaw = existsSync(statePath) ? readFileSync(statePath, "utf8") : null;
  const id = alarmId(key, reason);
  if (alarmSuppressed(stateRaw, key, id)) {
    console.log(`${LOG_PREFIX} ${aammdd}: alarme "${id}" já coberto nesta edição${key === "late" && !alreadyAlarmed(stateRaw, id) ? " (por um motivo que diz para não repostar)" : ""} — não repete`);
    return true;
  }
  // E-mail devido que falhou numa execução anterior: a issue já existe (volta
  // `reused` e a política não mandaria de novo) — força o reenvio.
  const forceEmail = emailPending(stateRaw, id);
  const fallback = ctx.videoPath === undefined ? manualVideoFor(dir, aammdd) : null;
  const videoPath = fallback ? fallback.videoPath : (ctx.videoPath ?? null);
  const driveFileId = ctx.driveFileId !== undefined ? ctx.driveFileId : (fallback?.driveFileId ?? null);
  const { subject, body } = buildInstagramTimerAlarm({
    aammdd,
    key,
    reason,
    videoArg: videoPath ? videoArgFor(videoPath) : null,
    driveFileId,
    deadlineHhmm: ctx.at ? instagramTimerDeadlineHhmm(ctx.at) : null,
    verticalHhmm: ctx.at ? hhmmBrt(Date.parse(ctx.at)) : null,
    ...(ctx.selection ? { selection: ctx.selection } : {}),
  });
  const res = await notifyEditor(
    withEmailCredentialPreflight(
      { check: "shorts-instagram-timer", fingerprint: `${aammdd}:${id}`, severity: alarmSeverity(key), family: "evento", subject, body, forceEmail },
      notifyDeps,
    ),
    notifyDeps,
  );
  const delivery = alarmDelivery(res);
  const next = nextAlarmState(stateRaw, aammdd, id, delivery);
  if (next !== null) {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileAtomic(statePath, next);
  }
  if (delivery.kind !== "delivered") {
    console.error(`${LOG_PREFIX} ${aammdd}: alarme "${id}" NÃO entregue — ${delivery.error}; tenta de novo na próxima execução`);
    return false;
  }
  console.log(`${LOG_PREFIX} ${aammdd}: alarme "${id}" ${res.issue?.action ?? "registrado"}${res.issue?.url ? ` ${res.issue.url}` : ""}${res.emailSent ? " (e-mail enviado)" : ""}`);
  return true;
}

/** I/O da execução do timer, injetável nos testes (#11368: ligação do `run()` testada de ponta a ponta). */
export interface InstagramTimerRunDeps {
  config: unknown;
  now: Date;
  /** Corte `_Instagram_` da pasta `Final/` (`fetch-drive-video.ts --target instagram`, só imprime o id). */
  lookupInstagramCut: () => InstagramCutLookup;
  /** Vertical genérico (`_Outras redes_`, target default, também só imprime o id). */
  lookupGenericVertical: () => InstagramCutLookup;
  /** Roda `npx tsx <args>` (o publish-shorts). */
  runScript: (args: string[]) => { status: number | null; stdout: string; stderr: string };
  notify: ShortsTimerNotifyDeps;
  /** #11389: duração (s) de um MP4 do disco; null = ilegível. Ausente = lê o arquivo (`mp4DurationSeconds`). */
  videoDurationSeconds?: (path: string) => number | null;
  /**
   * #11911: `data/cortes` do repo. Presente = toda execução também vigia os
   * cortes avulsos sem dono deste destino (`watchCortesWithoutOwner`). Ausente
   * (testes que não a exercitam) = sem vigia.
   */
  cortesDir?: string;
  /**
   * #15411: leitura das mídias recentes da conta autora do Reels guiado.
   * Ausente (testes antigos) = passo desligado: o Reels guiado segue dependendo
   * do `--confirm-instagram` à mão, como antes.
   */
  guidedInstagram?: InstagramGuidedRegisterDeps;
}

/** #15411: I/O do registro automático do Reels guiado da edição (só leitura da conta; nunca publica). */
export interface InstagramGuidedRegisterDeps {
  /**
   * Lê as mídias recentes da conta autora (`authorPage`: slug da página com o
   * Instagram vinculado, ou `null` = a conta da diar.ia.br do env), da mais
   * nova para a mais velha, até `sinceIso`. Lança se a conta não puder ser lida.
   */
  readMedia: (authorPage: string | null, sinceIso: string) => Promise<{ data: unknown[]; windowCovered: boolean; account: string }>;
}

/** #15411: título do D1 da edição (abre a legenda do Reels, `buildReelsCaption`); `null` = sem D1 legível. */
export function instagramGuidedD1Title(dir: string): string | null {
  const reviewedPath = join(dir, "02-reviewed.md");
  if (!existsSync(reviewedPath)) return null;
  const d1 = parseDestaques(readFileSync(reviewedPath, "utf8")).find((d) => d.n === 1);
  const title = d1?.title ? stripInlineMarkdown(d1.title).replace(/\s+/g, " ").trim() : "";
  return title || null;
}

/**
 * #15411: registra sozinho o Reels guiado da edição (acima do teto da API,
 * postado à mão pelo Chrome). Lê as mídias recentes da conta AUTORA e, com um
 * único Reels casando (`decideCorteGuidedInstagram`, as mesmas regras do corte:
 * vídeo, a até 90 min do horário do vertical, legenda começando pelo título do
 * D1, com permalink), grava no registro do timer como o `--confirm-instagram`
 * grava (permalink + id). Nenhum (ou leitura que falhou / incompleta): tenta na
 * próxima execução e, com `afterCap` (passadas 3 h do horário), alarma
 * `guided-unregistered` (uma vez). Dois ou mais: alarma `guided-ambiguous` e
 * não grava. Só leitura da conta: nunca publica. Devolve o exit code (0/1).
 */
export async function runInstagramGuidedRegister(
  aammdd: string,
  dir: string,
  dryRun: boolean,
  deps: InstagramTimerRunDeps,
  gi: InstagramGuidedRegisterDeps,
  input: { at: string; afterCap: boolean },
): Promise<number> {
  const dest = "instagram";
  if (dryRun) {
    console.log(`${LOG_PREFIX} ${aammdd}: dry-run: Reels guiado — seria procurado na conta autora para registrar (#15411)`);
    return 0;
  }
  const release = acquireTimerLock(join(dir, INSTAGRAM_TIMER_LOCK_FILE));
  if (!release) {
    console.log(`${LOG_PREFIX} ${aammdd}: registro do Reels guiado fica para a próxima execução (${INSTAGRAM_TIMER_LOCK_FILE} de pé)`);
    return 0;
  }
  const deltaMs = deps.now.getTime() - Date.parse(input.at);
  const ctx: AlarmContext = { at: input.at };
  const unregistered = async (reason: string): Promise<number> => {
    if (!input.afterCap) {
      console.log(`${LOG_PREFIX} ${aammdd}: Reels guiado ainda sem registro — ${reason}; tenta de novo na próxima execução`);
      return 0;
    }
    const full = `${hhmmBrt(Date.parse(input.at))} BRT passou há ${Math.round(deltaMs / 60_000)} min e o Reels guiado não foi registrado: ${reason}`;
    console.log(`${LOG_PREFIX} ${aammdd}: guided-unregistered — ${full}`);
    return (await alarm(dir, aammdd, "guided-unregistered", full, ctx, deps.notify)) ? 0 : 1;
  };
  try {
    // Relido sob o lock: um --confirm-instagram (ou outra execução) pode ter registrado no meio.
    if (readShortsRegistry(dir, aammdd).entries.some((e) => e.destination === dest)) return 0;
    const author = loadShortsConfig(deps.config).instagramAuthorPage;
    const sinceIso = new Date(Date.parse(input.at) - CORTE_GUIDED_IG_WINDOW_MS).toISOString();
    const title = instagramGuidedD1Title(dir);
    if (!title) return await unregistered("sem título do D1 em 02-reviewed.md: o timer não tem com o que casar a legenda");
    let media: Awaited<ReturnType<InstagramGuidedRegisterDeps["readMedia"]>>;
    try {
      media = await gi.readMedia(author, sinceIso);
    } catch (e) {
      return await unregistered(`a leitura da conta autora (${author ?? "diar.ia.br do env"}) falhou: ${e instanceof Error ? e.message : String(e)}`);
    }
    const decision = decideCorteGuidedInstagram({ media, expected: { caption: null, title }, atIso: input.at });
    if (decision.kind === "register") {
      persistShortEntry(dir, aammdd, "instagram-timer", decision.entry);
      console.log(`${LOG_PREFIX} ${aammdd}: Reels guiado registrado sozinho (${media.account}): ${decision.entry.url} (id ${decision.entry.id}, ${decision.candidate.timestamp})`);
      return 0;
    }
    const withCandidates = `${decision.reason}. Candidatos: ${formatCorteGuidedCandidates(decision.candidates)} (conta ${media.account})`;
    if (decision.kind === "ambiguous") {
      console.log(`${LOG_PREFIX} ${aammdd}: guided-ambiguous — ${withCandidates}`);
      return (await alarm(dir, aammdd, "guided-ambiguous", withCandidates, ctx, deps.notify)) ? 0 : 1;
    }
    return await unregistered(withCandidates);
  } finally {
    release();
  }
}

/**
 * #15411: a leitura de verdade (só GET), a mesma do timer do corte
 * (`readGuidedInstagramMedia`). Import dinâmico: o módulo do publish-shorts só
 * carrega quando há Reels guiado; o `.env` só é lido aí (o publish-shorts filho
 * lê o dele sozinho).
 */
export function defaultInstagramGuidedRegisterDeps(config: unknown): InstagramGuidedRegisterDeps {
  return {
    readMedia: async (authorPage, sinceIso) => {
      loadProjectEnv();
      const { readGuidedInstagramMedia } = await import("./publish-shorts/instagram-guided-read.ts");
      return readGuidedInstagramMedia(ROOT, config, authorPage, sinceIso);
    },
  };
}

function readMp4Duration(path: string): number | null {
  try {
    return mp4DurationSeconds(readFileSync(path));
  } catch {
    return null;
  }
}

function defaultRunDeps(aammdd: string, dir: string): InstagramTimerRunDeps {
  const lookup = (target: string[]) => () => {
    const f = runTsx(["scripts/fetch-drive-video.ts", "--edition", aammdd, "--orientation", "vertical", ...target, "--edition-dir", dir]);
    return interpretInstagramCutLookup(f.status, f.stdout);
  };
  const config: unknown = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
  return {
    config,
    now: new Date(),
    lookupInstagramCut: lookup(["--target", "instagram"]),
    lookupGenericVertical: lookup([]),
    runScript: runTsx,
    notify: { cwd: ROOT },
    cortesDir: join(ROOT, CORTES_REL_DIR),
    guidedInstagram: defaultInstagramGuidedRegisterDeps(config),
  };
}

/**
 * Uma execução do timer: a vigia dos cortes avulsos sem dono (#11911) e o
 * Reels da edição do dia. A vigia roda antes e em todo dia, com ou sem edição:
 * o "dia sem edição" não pode mais esconder um corte cujo Reels não saiu.
 */
export async function runInstagramTimer(aammdd: string, dir: string, dryRun: boolean, deps: InstagramTimerRunDeps = defaultRunDeps(aammdd, dir)): Promise<number> {
  const watchOk = deps.cortesDir
    ? await watchCortesWithoutOwner("instagram", dryRun, { config: deps.config, now: deps.now, cortesDir: deps.cortesDir, notify: deps.notify, checkTask: "Diaria-Shorts-Instagram" })
    : true;
  // #15312: o `youtube_shorts` do corte (#15227) é do timer do corte; sem esta vigia externa, o `Diaria-Shorts-Cortes`
  // parado com o Short pendente não alarmava (a vigia por destino só existia nos timers de Instagram, LinkedIn e Threads).
  // Estado de alarme próprio por destino (`corteWatchAlarmStateFile`): não colide com o do Instagram.
  const watchYoutubeOk = deps.cortesDir
    ? await watchCortesWithoutOwner("youtube_shorts", dryRun, { config: deps.config, now: deps.now, cortesDir: deps.cortesDir, notify: deps.notify, checkTask: "Diaria-Shorts-Instagram" })
    : true;
  const code = await runInstagramTimerEdition(aammdd, dir, dryRun, deps);
  return watchOk && watchYoutubeOk ? code : Math.max(code, 1);
}

async function runInstagramTimerEdition(aammdd: string, dir: string, dryRun: boolean, deps: InstagramTimerRunDeps): Promise<number> {
  const { config, now } = deps;
  const instagramCutPath = join(dir, shortInstagramVideoFileName(aammdd));
  const genericPath = join(dir, shortVideoFileName(aammdd));
  const sidecarPath = join(dir, INSTAGRAM_CUT_SIDECAR_FILE);
  const registryRaws = readShortsRegistryRaws(dir);
  let videoSeen =
    existsSync(instagramCutPath) ||
    existsSync(genericPath) ||
    existsSync(sidecarPath) ||
    registryRaws.some(({ path, raw }) => parseShortsPublishedFile(raw, aammdd, path).entries.length > 0);
  const decideWith = (seen: boolean) => decideInstagramTimerRun({ config, reviewedExists: existsSync(join(dir, "02-reviewed.md")), registryRaws, aammdd, now, videoSeen: seen });
  let decision = decideWith(videoSeen);
  let lateNote = "";
  // Passou de 3 h e nada local mostra o vertical: o Drive ainda pode mostrar (o
  // vertical nunca baixado). Consultado uma vez por edição (#11368): "sem
  // vertical" fica gravado e as execuções seguintes não voltam ao Drive.
  if (decision.kind === "skip" && decision.unseenLate) {
    const checkPath = join(dir, INSTAGRAM_TIMER_LATE_DRIVE_CHECK_FILE);
    if (existsSync(checkPath)) {
      console.log(`${LOG_PREFIX} ${aammdd}: nada a fazer — ${decision.reason} (Drive já conferido depois do teto: sem vertical)`);
      return 0;
    }
    const check = driveVerticalCheck(deps.lookupInstagramCut(), deps.lookupGenericVertical);
    if (check.kind === "no") {
      if (!dryRun) {
        mkdirSync(dirname(checkPath), { recursive: true });
        writeFileAtomic(checkPath, JSON.stringify({ aammdd, checkedAt: now.toISOString(), vertical: false }, null, 2) + "\n");
      }
    } else {
      videoSeen = true;
      decision = decideWith(true);
      // Drive sem resposta não vira "sem vertical" (esconderia o late): avisa dizendo que não deu pra conferir.
      if (check.kind === "error") lateNote = ` (o Drive não respondeu ao conferir se o dia teve vertical: ${check.reason} — se a edição saiu sem vídeo, ignore)`;
    }
  }
  // #13759: Reels registrado com o 1º comentário pendente — retenta (ou alarma), sem tocar no vídeo.
  if (decision.kind === "first-comment") return runFirstCommentRetry(aammdd, dir, dryRun, decision, deps);
  // #11389: o vídeo do Instagram já no disco passa do teto da API da conta? O
  // primeiro arquivo existente da lista decide (o corte vence o genérico).
  const durationOf = deps.videoDurationSeconds ?? readMp4Duration;
  const overCapOnDisk = (paths: string[]): { over: true; reason: string; path: string } | null => {
    const path = paths.find((p) => existsSync(p));
    if (!path) return null;
    const r = instagramOverApiCap(config, durationOf(path));
    return r.over ? { ...r, path } : null;
  };
  if (decision.kind === "wait") {
    console.log(`${LOG_PREFIX} ${aammdd}: esperando — ${decision.reason}`);
    // #11389: lembrete ANTECIPADO. Só o corte do Instagram conta aqui: o genérico
    // acima do teto pode ainda ganhar um corte que cabe, e o lembrete mandaria
    // postar à mão o que o timer publicaria.
    // Lembrete já entregue: não relê o vídeo a cada hora.
    const statePath = join(dir, INSTAGRAM_TIMER_ALARM_STATE_FILE);
    if (alreadyAlarmed(existsSync(statePath) ? readFileSync(statePath, "utf8") : null, "guided")) return 0;
    const over = overCapOnDisk([instagramCutPath]);
    if (!over || dryRun) return 0;
    return (await alarm(dir, aammdd, "guided", over.reason, { at: decision.at, videoPath: over.path, driveFileId: null }, deps.notify)) ? 0 : 1;
  }
  if (decision.kind === "skip") {
    console.log(`${LOG_PREFIX} ${aammdd}: nada a fazer — ${decision.reason}`);
    return 0;
  }
  const sidecar = parseCutSidecar(existsSync(sidecarPath) ? readFileSync(sidecarPath, "utf8") : null);
  if (decision.kind === "late") {
    // #11389: acima do teto conhecido da API não é atraso: o Reels sai pelo
    // Chrome. Vira o lembrete `guided` (uma vez por edição), nunca `late`.
    const over = overCapOnDisk([instagramCutPath, genericPath]);
    // #15411: Reels guiado (acima do teto, ou o lembrete já saiu): o timer procura o Reels na conta e registra;
    // sem achar, `guided-unregistered` (uma vez) no lugar do lembrete e do `late`.
    const guidedAlarmed = alreadyAlarmed(existsSync(join(dir, INSTAGRAM_TIMER_ALARM_STATE_FILE)) ? readFileSync(join(dir, INSTAGRAM_TIMER_ALARM_STATE_FILE), "utf8") : null, "guided");
    if ((over || guidedAlarmed) && deps.guidedInstagram) {
      console.log(`${LOG_PREFIX} ${aammdd}: ${decision.reason}, mas o Reels é guiado (${over ? "acima do teto da API" : "lembrete do Passo B3b já saiu"}) — procura o Reels na conta para registrar`);
      return runInstagramGuidedRegister(aammdd, dir, dryRun, deps, deps.guidedInstagram, { at: decision.at, afterCap: true });
    }
    if (over) {
      console.log(`${LOG_PREFIX} ${aammdd}: ${decision.reason}, mas o vídeo passa do teto da API — lembrete do Passo B3b, sem late`);
      if (dryRun) return 0;
      return (await alarm(dir, aammdd, "guided", over.reason, { at: decision.at, videoPath: over.path, driveFileId: null }, deps.notify)) ? 0 : 1;
    }
    const reason = `${decision.reason}${lateNote}`;
    console.log(`${LOG_PREFIX} ${aammdd}: ${reason}`);
    if (dryRun) return 0;
    // Vídeo do comando manual: o que houver no disco (`manualVideoFor`), nunca um --video inexistente.
    return (await alarm(dir, aammdd, "late", reason, { at: decision.at }, deps.notify)) ? 0 : 1;
  }

  // Fix do review do PR #11395: lembrete `guided` entregue nesta edição = o
  // editor foi mandado postar pelo Chrome. O timer nunca publica pela API
  // depois disso, mesmo que o corte no disco passe a caber (troca de corte):
  // o post à mão pode já existir e o gate não o enxerga com certeza.
  const guidedStatePath = join(dir, INSTAGRAM_TIMER_ALARM_STATE_FILE);
  if (alreadyAlarmed(existsSync(guidedStatePath) ? readFileSync(guidedStatePath, "utf8") : null, "guided")) {
    if (deps.guidedInstagram) {
      // #15411: o timer procura o Reels postado à mão na conta autora e registra sozinho.
      console.log(`${LOG_PREFIX} ${aammdd}: o lembrete do Passo B3b (guided) já saiu nesta edição — não publica pela API; procura o Reels na conta para registrar`);
      return runInstagramGuidedRegister(aammdd, dir, dryRun, deps, deps.guidedInstagram, { at: decision.at, afterCap: false });
    }
    console.log(`${LOG_PREFIX} ${aammdd}: o lembrete do Passo B3b (guided) já saiu nesta edição — não publica pela API (registre o Reels com --confirm-instagram)`);
    return 0;
  }

  const release = dryRun ? () => {} : acquireTimerLock(join(dir, INSTAGRAM_TIMER_LOCK_FILE));
  if (!release) {
    console.log(`${LOG_PREFIX} ${aammdd}: outra execução está no meio (${INSTAGRAM_TIMER_LOCK_FILE}) — sai sem publicar`);
    return 0;
  }
  const at = decision.at;
  try {
    const lookup = deps.lookupInstagramCut();
    const choice = chooseInstagramVideo({
      instagramCutPath,
      instagramCutExists: existsSync(instagramCutPath),
      cutSidecar: sidecar,
      genericPath,
      genericExists: existsSync(genericPath),
      lookup,
    });
    if (choice.kind === "wait") {
      console.log(`${LOG_PREFIX} ${aammdd}: ${choice.reason} — tenta de novo na próxima execução`);
      if (dryRun) return 0;
      // Ambíguo alarma já (o editor precisa escolher); corte faltando ou proporção
      // ainda desconhecida, 1 h depois do horário — num dia que teve vertical,
      // inclusive só no Drive.
      if (choice.alarmNow) return (await alarm(dir, aammdd, choice.alarm, choice.reason, { at, ...(choice.selection ? { selection: choice.selection } : {}) }, deps.notify)) ? 0 : 1;
      if (!shouldAlarmMissingVideo(now, at, true)) return 0;
      let seen = videoSeen;
      let reason = choice.reason;
      let after = MISSING_VIDEO_ALARM_AFTER_MS;
      if (driveShowsVertical(lookup)) {
        seen = true;
      } else {
        const g = deps.lookupGenericVertical();
        if (g.kind === "found") {
          // O genérico está no Drive e ainda não no disco: quem baixa é o timer do LinkedIn (#11368).
          seen = true;
          after = GENERIC_PENDING_ALARM_AFTER_MS;
          reason += "; o vertical genérico (_Outras redes_) está no Drive e ainda não chegou ao disco do 300 (quem baixa é o timer do LinkedIn)";
        } else if (g.kind === "needs-editor") {
          seen = true;
        } else if (g.kind === "error") {
          // Erro do Drive não vira "dia sem vertical" (esconderia o alarme).
          seen = true;
          reason += `; o Drive não respondeu ao conferir o vertical genérico (${g.reason})`;
        }
      }
      if (seen && now.getTime() - Date.parse(at) >= after) return (await alarm(dir, aammdd, choice.alarm, reason, { at }, deps.notify)) ? 0 : 1;
      return 0;
    }
    if (choice.kind === "error") {
      console.error(`${LOG_PREFIX} ${aammdd}: ${choice.reason}`);
      if (!dryRun) await alarm(dir, aammdd, "drive-error", `Drive: ${choice.reason}`, { at }, deps.notify);
      return 1;
    }
    const publishArgs = instagramPublishArgs(aammdd, choice);
    if (choice.kind === "download") {
      console.log(`${LOG_PREFIX} ${aammdd}: corte do Instagram no Drive: ${choice.name} (${choice.fileId}, ${choice.modifiedTime ?? "sem data"}) → ${choice.path}`);
    } else {
      console.log(`${LOG_PREFIX} ${aammdd}: vídeo = ${choice.source === "instagram-cut" ? "corte do Instagram" : "vertical genérico"} no disco (${choice.path})${choice.note ? ` — ${choice.note}` : ""}`);
    }
    if (dryRun) {
      console.log(`${LOG_PREFIX} dry-run: npx tsx ${publishArgs.join(" ")}`);
      return 0;
    }
    const before = choice.kind === "download" ? mtimeOf(choice.path) : null;
    const r = deps.runScript(publishArgs);
    if (r.stdout) process.stdout.write(r.stdout.endsWith("\n") ? r.stdout : `${r.stdout}\n`);
    let downloaded = false;
    if (choice.kind === "download") {
      const after = mtimeOf(choice.path);
      // Só grava o que baixou de fato (o download falho deixa o arquivo antigo intacto).
      if (after !== null && after !== before) {
        downloaded = true;
        mkdirSync(dirname(sidecarPath), { recursive: true });
        writeFileAtomic(sidecarPath, JSON.stringify({ fileId: choice.fileId, modifiedTime: choice.modifiedTime, name: choice.name }, null, 2) + "\n");
      }
    }
    // #13541: corte ainda subindo para o Drive (download vazio) — espera a próxima hora, sem alarme.
    const notReady = driveNotReadyWait({ exitCode: r.status, stdout: r.stdout, nowMs: now.getTime(), at });
    if (notReady) {
      console.log(`${LOG_PREFIX} ${aammdd}: ${notReady} — tenta de novo na próxima execução`);
      return 0;
    }
    const outcome = interpretInstagramTimerOutput(r.status, r.stdout, tail(r.stderr));
    console.log(`${LOG_PREFIX} ${aammdd}: ${outcome.kind}${outcome.kind === "alarm" ? ` (${outcome.key})` : ""} — ${outcome.detail}`);
    // #11368: o Reels saiu com o corte do disco sem conferir o Drive — avisa (acao), sem mudar o exit.
    const reelOut = outcome.kind === "done" || (outcome.kind === "alarm" && (outcome.key === "collab" || outcome.key === "first-comment" || outcome.key === "first-comment-stuck"));
    if (reelOut && choice.kind === "use-local" && choice.unverified) {
      await alarm(dir, aammdd, "cut-unverified", `${choice.note ?? "Drive indisponível"}; ${outcome.detail}`, { at, videoPath: choice.path, driveFileId: null }, deps.notify);
    }
    if (outcome.kind !== "alarm") return 0;
    // Corte que não chegou ao disco: o comando manual baixa de novo (`--from-drive`).
    const driveFileId = choice.kind === "download" && !downloaded ? choice.fileId : null;
    const alarmed = await alarm(dir, aammdd, outcome.key, outcome.detail, { at, videoPath: choice.path, driveFileId }, deps.notify);
    return outcome.failed || !alarmed ? 1 : 0;
  } finally {
    release();
  }
}

/**
 * Puro (#13803): o `first-comment-stuck` desta edição já saiu (entregue) ou
 * está com o e-mail pendente? Nos dois casos o editor foi (ou vai ser) mandado
 * comentar à mão, e o timer não pode mais comentar sozinho.
 */
export function firstCommentStuckAlreadyRaised(stateRaw: string | null): boolean {
  const state = parseAlarmState(stateRaw);
  return [...state.alarmed, ...state.emailPending].some((id) => alarmKeyOf(id) === "first-comment-stuck");
}

/**
 * #13799: grava o contador de execuções seguidas sem nada gravado e devolve o
 * valor novo. Qualquer outro desfecho zera. Falha de gravação do contador só
 * avisa no journal (o mesmo disco que recusou o registro pode recusar aqui) e
 * devolve o valor calculado, que ainda escala nesta execução.
 */
function recordFirstCommentUnrecorded(dir: string, aammdd: string, outcome: InstagramTimerOutcome): number {
  const path = join(dir, INSTAGRAM_FIRST_COMMENT_UNRECORDED_FILE);
  const unrecorded = outcome.kind === "alarm" && outcome.unrecorded === true;
  let prev = 0;
  try {
    prev = parseFirstCommentUnrecordedCount(existsSync(path) ? readFileSync(path, "utf8") : null, aammdd);
  } catch (e) {
    console.error(`${LOG_PREFIX} ${aammdd}: contador de retentativas sem gravação ilegível (${(e as Error).message}); recomeça do zero`);
  }
  const count = unrecorded ? prev + 1 : 0;
  if (count === prev) return count;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, JSON.stringify({ aammdd, count }, null, 2) + "\n");
  } catch (e) {
    console.error(`${LOG_PREFIX} ${aammdd}: contador de retentativas sem gravação não gravou (${(e as Error).message}); vale ${count} só nesta execução`);
  }
  return count;
}

/** Argumentos da retentativa do 1º comentário (#13759). */
export function firstCommentRetryArgs(aammdd: string, dir: string): string[] {
  return ["scripts/retry-instagram-first-comment.ts", aammdd, "--edition-dir", dir];
}

/**
 * #13759: o Reels está no ar com o 1º comentário pendente. Com tentativa
 * sobrando, roda a retentativa sob o lock do timer (duas execuções juntas
 * postariam dois comentários); sem, só alarma (`first-comment-stuck`, uma vez).
 * O exit fica 0: o Reels saiu, o alarme é `acao`.
 */
async function runFirstCommentRetry(
  aammdd: string,
  dir: string,
  dryRun: boolean,
  decision: Extract<InstagramTimerDecision, { kind: "first-comment" }>,
  deps: InstagramTimerRunDeps,
): Promise<number> {
  const { state } = decision;
  if (state.kind !== "retry") {
    const detail = firstCommentStuckDetail(state);
    console.log(`${LOG_PREFIX} ${aammdd}: ${detail}`);
    if (dryRun) return 0;
    return (await alarm(dir, aammdd, "first-comment-stuck", detail, { videoPath: null }, deps.notify)) ? 0 : 1;
  }
  const args = firstCommentRetryArgs(aammdd, dir);
  if (dryRun) {
    console.log(`${LOG_PREFIX} dry-run: 1º comentário pendente (tentativa ${state.pending.attempts}); npx tsx ${args.join(" ")}`);
    return 0;
  }
  const release = acquireTimerLock(join(dir, INSTAGRAM_TIMER_LOCK_FILE));
  if (!release) {
    console.log(`${LOG_PREFIX} ${aammdd}: outra execução está no meio (${INSTAGRAM_TIMER_LOCK_FILE}) — o 1º comentário fica para a próxima`);
    return 0;
  }
  try {
    // #13803: o editor já recebeu "comente à mão" nesta edição (entregue ou com o
    // e-mail pendente): retentar postaria um 2º comentário depois do dele. Só
    // reenvia o e-mail pendente (ou o `alarm` reconhece como já avisado).
    const statePath = join(dir, INSTAGRAM_TIMER_ALARM_STATE_FILE);
    if (firstCommentStuckAlreadyRaised(existsSync(statePath) ? readFileSync(statePath, "utf8") : null)) {
      const detail = `o editor já foi avisado para comentar à mão (first-comment-stuck): o timer não retenta mais o 1º comentário do Reels ${state.mediaId} nesta edição (#13803). Último erro (tentativa ${state.pending.attempts}): ${state.pending.error}. Texto: ${state.pending.message}`;
      console.log(`${LOG_PREFIX} ${aammdd}: ${detail}`);
      return (await alarm(dir, aammdd, "first-comment-stuck", detail, { videoPath: null }, deps.notify)) ? 0 : 1;
    }
    const r = deps.runScript(args);
    if (r.stdout) process.stdout.write(r.stdout.endsWith("\n") ? r.stdout : `${r.stdout}\n`);
    const raw = interpretFirstCommentRetryOutput(r.status, r.stdout, tail(r.stderr));
    const count = recordFirstCommentUnrecorded(dir, aammdd, raw);
    const outcome = escalateUnrecordedFirstComment(raw, count, state.pending.message);
    console.log(`${LOG_PREFIX} ${aammdd}: ${outcome.kind}${outcome.kind === "alarm" ? ` (${outcome.key})` : ""} — ${outcome.detail}`);
    if (outcome.kind !== "alarm") return 0;
    return (await alarm(dir, aammdd, outcome.key, outcome.detail, { videoPath: null }, deps.notify)) ? 0 : 1;
  } finally {
    release();
  }
}

async function main(): Promise<number> {
  if (refuseDryRunValue(process.argv.slice(2), "shorts-instagram-timer")) return 2; // #17711
  const { flags, values } = parseArgs(process.argv.slice(2));
  const aammdd = values["edition"] ?? aammddBrt(new Date());
  if (!/^\d{6}$/.test(aammdd)) {
    console.error("uso: shorts-instagram-timer.ts [--edition AAMMDD] [--dry-run]");
    return 2;
  }
  const dryRun = flags.has("dry-run");
  const dir = editionDirFor(aammdd);
  try {
    return await runInstagramTimer(aammdd, dir, dryRun);
  } catch (e) {
    // Exceção (registro ilegível, config, spawn): o Reels do dia fica sem dono — alarme próprio.
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`${LOG_PREFIX} ${aammdd}: erro: ${msg}`);
    if (!dryRun) {
      try {
        await alarm(dir, aammdd, "crash", `o timer falhou com exceção: ${msg}`, {});
      } catch (e2) {
        console.error(`${LOG_PREFIX} ${aammdd}: nem o alarme saiu: ${e2 instanceof Error ? e2.message : e2}`);
      }
    }
    return 1;
  }
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error("shorts-instagram-timer:", e instanceof Error ? e.message : e) });
}

export { alarmDelivery, alreadyAlarmed, emailPending, nextAlarmState, parseAlarmState, type AlarmDelivery, type ShortsTimerAlarmState as InstagramTimerAlarmState } from "./lib/diaria/shorts-timer-alarm-state.ts";
