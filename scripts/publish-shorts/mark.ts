/**
 * #14327: `--mark-replaced` e `--mark` (registro à mão de destino guiado, da
 * Buffer e da troca agendada), extraídos de `mainUnlocked` (`run.ts`), e o
 * `--mark-not-sent` (#17879). Cada um é uma rodada inteira: grava, imprime o JSON e
 * devolve o exit code.
 */
import { bufferIgnoresThumbnailOffset } from "../lib/diaria/short-cover.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readAuthorizationStore } from "../lib/diaria/video-publish-authorization.ts";
import { CORTE_SPEC_FILE, parseCorteSpec, type CorteSpec } from "../lib/diaria/short-corte.ts";
import type { ShortPublishedEntry, ShortsPublishedFile } from "../lib/diaria/short-video.ts";
import {
  instagramTimerScopeError,
  linkedinTimerScopeError,
  threadsTimerScopeError,
  readShortsRegistry,
  readShortReplacements,
  recordShortReplacement,
  removeUnconfirmedShortEntry,
} from "../lib/diaria/shorts-published-store.ts";
import { clearShortSendingAll, readShortsSending } from "../lib/diaria/shorts-sending-marker.ts";
import { carryOverCover } from "../lib/diaria/short-cover.ts";
import { SHORTS_TIMER_LOCK_STALE_MS } from "../lib/diaria/vertical-download-guard.ts";
import { ROOT } from "./_shared.ts";
import { parseMarkArg, buildMarkEntry, coverSourceForMark, parseThumbnailOffsetArg } from "./run-checks.ts";
import { type ReplacementStoreArg, bufferDeletedRefusal, bufferReplacementMarkRefusal, applyBufferReplacementMark } from "./buffer.ts";
import { configuredThreadsViaTimer, configuredInstagramBackend } from "./cli.ts";
import { syncCorteAgendamento, syncCorteAgendamentoFailSoft } from "./corte.ts";
import { readInstagramManualFirstCommentReminder } from "./confirm.ts";

/** #12279: `--mark-replaced DEST=ID`, logo depois do delete_post do post antigo na Buffer. */
export function runMarkReplaced(input: { dir: string; aammdd: string; markReplaced: string }): number {
  const { dir, aammdd, markReplaced } = input;
  // #12279: logo depois do delete_post do post antigo na Buffer: o registro deixa de apontá-lo.
  let entries: ShortPublishedEntry[];
  try {
    entries = readShortsRegistry(dir, aammdd).entries;
  } catch (e) {
    console.error(`publish-shorts: ${(e as Error).message}`);
    return 2;
  }
  let store: ReplacementStoreArg;
  try {
    store = readAuthorizationStore(dir, aammdd);
  } catch (e) {
    store = (e as Error).message;
  }
  const r = bufferDeletedRefusal({ mark: markReplaced, entries, store });
  if (!r.ok) {
    console.error(`publish-shorts: ${r.error}`);
    return 2;
  }
  try {
    recordShortReplacement(dir, { destination: r.entry.destination, id: r.entry.id, scheduled_at: r.entry.scheduled_at ?? null, replaced_at: new Date().toISOString(), new_video_sha256: null });
  } catch (e) {
    console.error(`publish-shorts: histórico não gravado (${(e as Error).message}): o registro ainda aponta ${r.entry.id}; repita o --mark-replaced (#12279)`);
    return 2;
  }
  console.log(JSON.stringify({ mark_replaced: r.entry.destination, id: r.entry.id, scheduled_at: r.entry.scheduled_at ?? null }));
  return 0;
}

/** `--mark DEST=URL` (e `--replaces`, `--scheduled-at`, `--thumbnail-offset`, `--video-sha256`). */
export function runMark(input: {
  dir: string;
  aammdd: string;
  markArg: string;
  values: Readonly<Record<string, string>>;
  corte: CorteSpec | null;
  linkedinTimer: boolean;
  instagramTimer: boolean;
  threadsTimer: boolean;
  published: ShortsPublishedFile;
  persist: (entry: ShortPublishedEntry) => ShortsPublishedFile;
  cleanup: () => void;
}): number {
  const { dir, aammdd, markArg, values, corte, linkedinTimer, instagramTimer, threadsTimer, persist, cleanup } = input;
  let { published } = input;
  let mark: ReturnType<typeof parseMarkArg>;
  try {
    mark = parseMarkArg(markArg);
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  const facebookUnknown = mark.destination.startsWith("facebook:") ? published.entries.find((e) => e.destination === mark.destination && e.status === "send_unknown") : undefined;
  if (mark.destination.startsWith("facebook:") && !facebookUnknown) {
    console.error(`publish-shorts: --mark ${mark.destination} só resolve um envio sem confirmação (send_unknown) já no registro; a Página é publicada pelo script`);
    return 2;
  }
  const markScopeErr =
    linkedinTimerScopeError({ linkedinTimer, only: null, markDestination: mark.destination }) ??
    instagramTimerScopeError({ instagramTimer, backend: configuredInstagramBackend(), linkedinTimer, only: null, markDestination: mark.destination }) ??
    threadsTimerScopeError({ threadsTimer, viaTimer: configuredThreadsViaTimer(), only: null, markDestination: mark.destination });
  if (markScopeErr) {
    console.error(`publish-shorts: ${markScopeErr}`);
    return 2;
  }
  // #11547: a capa só entra no registro com o offset que a skill DE FATO passou à Buffer.
  const offset = parseThumbnailOffsetArg(values["thumbnail-offset"], Boolean(mark.bufferId));
  if (!offset.ok) {
    console.error(offset.error);
    return 2;
  }
  if (offset.value !== null && bufferIgnoresThumbnailOffset(mark.destination)) {
    console.error(`[aviso] ${mark.destination}: --thumbnail-offset ignorado, o X não usa o campo (#15734); nenhuma capa registrada`);
  }
  const previous = published.entries.find((e) => e.destination === mark.destination);
  const built = buildMarkEntry(mark, values["scheduled-at"], new Date().toISOString(), offset.value, previous);
  if (!built.ok) {
    console.error(built.error);
    return 2;
  }
  const videoSha = values["video-sha256"];
  if (videoSha !== undefined && !/^[a-f0-9]{64}$/.test(videoSha)) {
    console.error("publish-shorts: --video-sha256 espera o hash hexadecimal de 64 caracteres (o `video_sha256` do preparo da Buffer)");
    return 2;
  }
  const readStore = (): ReplacementStoreArg => {
    try {
      return readAuthorizationStore(dir, aammdd);
    } catch (e) {
      return (e as Error).message;
    }
  };
  // #11547: a confirmação (`x=URL`) mantém o registro da capa do agendamento.
  const markEntry = carryOverCover(built.entry, values["replaces"] !== undefined ? undefined : coverSourceForMark(previous, built.entry));
  const newEntry = videoSha ? { ...markEntry, video_sha256: videoSha } : markEntry;
  if (values["replaces"] !== undefined) {
    // #12279: o post novo da Buffer que troca o agendado antigo (criado pela skill depois da rodada de troca).
    let replaced: ReturnType<typeof readShortReplacements>;
    try {
      replaced = readShortReplacements(dir);
    } catch (e) {
      console.error(`publish-shorts: ${(e as Error).message}`);
      return 2;
    }
    const refusal = bufferReplacementMarkRefusal({
      destination: mark.destination,
      bufferId: mark.bufferId ?? null,
      replaces: values["replaces"],
      scheduledAt: values["scheduled-at"],
      videoSha256: videoSha,
      entries: published.entries,
      replaced,
      store: readStore(),
    });
    if (refusal) {
      console.error(`publish-shorts: ${refusal}`);
      return 2;
    }
    const old = published.entries.find((e) => e.destination === mark.destination) ?? replaced.find((r) => r.destination === mark.destination && r.id === values["replaces"])!;
    const applied = applyBufferReplacementMark({
      persist: () => {
        published = persist(newEntry);
      },
      record: () =>
        recordShortReplacement(dir, { destination: mark.destination, id: values["replaces"], scheduled_at: old.scheduled_at ?? null, replaced_at: new Date().toISOString(), new_video_sha256: videoSha ?? null }),
      warn: (m) => console.error(`[aviso] ${mark.destination}: ${m}`),
    });
    if (!applied.ok) {
      console.error(`publish-shorts: ${applied.error}`);
      return 2;
    }
  } else {
    published = persist(newEntry);
  }
  if (corte) {
    syncCorteAgendamentoFailSoft(() =>
      syncCorteAgendamento(ROOT, parseCorteSpec(readFileSync(join(dir, CORTE_SPEC_FILE), "utf8"), dir), published.entries, [], new Date()),
    );
  }
  // #13781: o Reels registrado à mão não ganha o 1º comentário sozinho; lembra o editor.
  const firstCommentReminder = mark.destination === "instagram" && !corte ? readInstagramManualFirstCommentReminder(dir, aammdd) : null;
  if (firstCommentReminder) console.error(`[aviso] instagram: ${firstCommentReminder}`);
  console.log(JSON.stringify({ marked: mark.destination, url: mark.url, ...(mark.bufferId ? { buffer_id: mark.bufferId } : {}), ...(firstCommentReminder ? { first_comment_reminder: firstCommentReminder } : {}) }));
  cleanup();
  return 0;
}

/**
 * #17879: `--mark-not-sent DEST`, depois de conferir na rede que o envio
 * ambíguo (`send_unknown`) NÃO saiu: tira a entrada do registro (todos os
 * arquivos) e a marca de envio, e o destino volta a poder ser enviado.
 */
export function runMarkNotSent(input: { dir: string; aammdd: string; destination: string; now?: Date }): number {
  const { dir, aammdd, destination } = input;
  const now = input.now ?? new Date();
  try {
    // O YouTube grava `send_unknown` ANTES do upload: marca recente pode ser envio vivo, não ambíguo.
    const live = readShortsSending(dir, aammdd).some((m) => {
      if (m.destination !== destination) return false;
      const age = now.getTime() - Date.parse(m.started_at);
      return Number.isNaN(age) || age <= SHORTS_TIMER_LOCK_STALE_MS;
    });
    if (live) {
      console.error(`publish-shorts: ${destination} tem envio iniciado há menos de ${SHORTS_TIMER_LOCK_STALE_MS / 60_000} min e pode ainda estar em curso: nada feito; repita depois (#17879)`);
      return 2;
    }
    const removed = removeUnconfirmedShortEntry(dir, aammdd, destination, now.toISOString());
    if (!removed.ok) {
      console.error(`publish-shorts: ${removed.error}`);
      return 2;
    }
    clearShortSendingAll(dir, aammdd, destination);
  } catch (e) {
    console.error(`publish-shorts: ${(e as Error).message}`);
    return 2;
  }
  console.error(`[aviso] ${destination}: liberado para reenvio. Se o destino é de um timer do 300 e o horário ainda está na janela dele, o timer pode publicar sozinho.`);
  console.log(JSON.stringify({ marked_not_sent: destination }));
  return 0;
}
