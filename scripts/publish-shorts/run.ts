/**
 * Execução da rodada: `main` (lock da substituição) e `mainUnlocked`, que orquestra
 * a rodada e o laço de envio. O envio de cada destino é uma etapa no módulo dele
 * (#14204), escolhida por `sendDestinationItem`; o laço guarda a releitura do
 * registro, o marcador de envio, a recusa e o pós-envio comum.
 * #14327: as fases que não são destino saíram para `run-args.ts` (argumentos,
 * corte avulso, confirmação, pasta e escritor), `run-drive.ts` (`--from-drive`),
 * `run-plan.ts` (config, credenciais e o plano), `run-replace.ts` (lock, alvos
 * e fase destrutiva da troca), `run-authorize.ts` (manifesto do dry-run,
 * consumo da autorização do plano, KV do /video) e `run-corte.ts`
 * (autorização e lock do timer do corte); as condições e a ordem de cada uma
 * seguem aqui, travadas por `test/publish-shorts-run-phases-14327.test.ts`.
 *
 * Parte de `scripts/publish-shorts.ts` (#14054); a entrada reexporta o que os
 * testes e os outros scripts importam.
 */
import { cleanupPublishedVideo, recordCredentialSkips } from "../lib/diaria/published-video-cleanup.ts";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PAGE_REPOST_DESTINATION, sha256Hex } from "../lib/diaria/video-publish-plan.ts";
import {
  afterCancelMessage,
  replacementUploadRefusal,
  type ReplacementCancelResult,
  type ShortReplacementTarget,
} from "../lib/diaria/short-scheduled-replace.ts";
import { CORTE_SPEC_FILE, corteDestinationVideoR2Key, corteR2Key, corteVideosProblems, resolveCorteVideo, parseCorteSpec, corteTimerDestinationsFor, type CorteSpec } from "../lib/diaria/short-corte.ts";
import {
  facebookUploadRoute,
  knownDestinationIds,
  loadShortsConfig,
  mp4DurationSeconds,
  shortVideoFileName,
  type ShortPublishedEntry,
  type ShortsPublishedFile,
} from "../lib/diaria/short-video.ts";
import { alarmYouTubeAudioDegraded, notifyYouTubeAudioDegraded, type YouTubeAudioAlarmFn } from "../lib/diaria/youtube-audio-check.ts";
import {
  unconfirmedShortDestinations,
  instagramTimerScopeError,
  linkedinTimerScopeError,
  threadsTimerScopeError,
  persistShortEntry,
  readShortsRegistry,
  shortsRegistryPath,
} from "../lib/diaria/shorts-published-store.ts";
import { clearShortSending, markShortSending } from "../lib/diaria/shorts-sending-marker.ts";
import { reuseOrUploadToR2 } from "../lib/r2-object-upload.ts";
import { postToWorkerQueue } from "../lib/worker-queue-client.ts";
import { resolveShortEntryState } from "../lib/publish-state.ts";
import { withCoverOriginEntry, withMissingCoverRecord } from "../lib/diaria/short-cover.ts";
import { corteCoverRejectedWarning, firstFrameCoverForDestination, firstFrameCoverR2Key, readCorteFirstFrameCovers, type CorteFirstFrameCovers } from "../lib/diaria/corte-first-frame-cover.ts";
import { THREADS_PROFILE_DESTINATION, ThreadsTimerGateError } from "../lib/threads-personal-video.ts";
import { ROOT, shouldUpdateLatestVideoOnPublish, assignShortsDestinationOwners, ownersContextAfterPublish, type ShortsPlanItem } from "./_shared.ts";
import { uploadCoverOrFallback, type ReelCoverUpload, prepareInstagramChromeStep } from "./instagram.ts";
import { blockRepostOnProfileFailure, sendLinkedInProfileItem, sendPageRepostStep } from "./linkedin.ts";
import { defaultGraphDeps, type PublishOutcome, sendFacebookItem } from "./facebook.ts";
import { InstagramTimerGateError } from "./instagram-confirm.ts";
import { youtubeShortUploadFile, youtubeShortsPrepareBeforeMarker, youtubeShortUrl, sendYouTubeShortItem } from "./youtube.ts";
import { sendThreadsProfileItem } from "./threads.ts";
import { sendInstagramQueueItem, sendInstagramReelItem } from "./instagram-send.ts";
import { type ShortsEnqueueItem, type ShortsPublishItem, type ShortsRunResult, type ShortsSendContext, type ShortsSendStep, linkedInSendCreds, shortsResult, shortsResultEntry } from "./send-context.ts";
import { recheckBeforePublish } from "./run-checks.ts";
import { sendBufferItem } from "./buffer.ts";
import { runUpdateScheduled } from "./update-scheduled.ts";
import { runMark, runMarkNotSent, runMarkReplaced } from "./mark.ts";
import { configuredThreadsViaTimer, configuredInstagramBackend } from "./cli.ts";
import { syncCorteAgendamento, syncCorteAgendamentoFailSoft } from "./corte.ts";
import { runUpdatePublished } from "./update-published.ts";
import { credentialSkippedItems, confirmInstagram } from "./confirm.ts";
import { consumeShortsPlanAuthorization, shortsPlanDryRunManifest, updateShortVideoRedirects } from "./run-authorize.ts";
import { runShortsReplacePhase, selectShortsReplacement, takeShortsReplaceLock, type ShortsReplaceSelection } from "./run-replace.ts";
import { resolveShortsRunTarget } from "./run-args.ts";
import { fetchShortsVideoFromDrive } from "./run-drive.ts";
import { buildShortsRunPlan } from "./run-plan.ts";
import { authorizeCortePublish, ensureCorteTimerVideosInR2, takeCorteManualLock } from "./run-corte.ts";
import { corteGuidedSchedulePublishRefusal } from "../lib/diaria/corte-guided-instagram.ts";

// #14204: a etapa do YouTube mora em youtube.ts; a entrada reexporta daqui.
export { replacedYouTubeIds } from "./youtube.ts";

// #14327: o manifesto, o consumo da autorização do plano e o KV do /video moram em
// run-authorize.ts; o lock e as fases da substituição, em run-replace.ts.
export { buildShortsPlanManifest, shortsMainPublishCommand, shortsRunDestinations } from "./run-authorize.ts";
export { replaceLockBusy } from "./run-replace.ts";

let releaseReplaceLock: () => void = () => {};

/**
 * #14422: as fases que o `mainUnlocked` chama em ordem, injetáveis para o teste
 * de execução (`test/publish-shorts-main-sequence-14422.test.ts`) trocar cada
 * uma por um fake e medir a ordem em que RODAM, em vez da posição do texto. O
 * `mainUnlocked` desestrutura este objeto com os nomes dos módulos de cada fase,
 * então a chamada no corpo continua a mesma que os guards de texto (#14327) leem.
 * A rodada real usa sempre `defaultShortsRunPhases`.
 */
export interface ShortsRunPhases {
  resolveShortsRunTarget: typeof resolveShortsRunTarget;
  takeShortsReplaceLock: typeof takeShortsReplaceLock;
  fetchShortsVideoFromDrive: typeof fetchShortsVideoFromDrive;
  buildShortsRunPlan: typeof buildShortsRunPlan;
  consumeShortsPlanAuthorization: typeof consumeShortsPlanAuthorization;
  updateShortVideoRedirects: typeof updateShortVideoRedirects;
  authorizeCortePublish: typeof authorizeCortePublish;
  ensureCorteTimerVideosInR2: typeof ensureCorteTimerVideosInR2;
  takeCorteManualLock: typeof takeCorteManualLock;
  sendDestinationItem: typeof sendDestinationItem;
  syncCorteAgendamento: typeof syncCorteAgendamento;
}

export const defaultShortsRunPhases: ShortsRunPhases = {
  resolveShortsRunTarget,
  takeShortsReplaceLock,
  fetchShortsVideoFromDrive,
  buildShortsRunPlan,
  consumeShortsPlanAuthorization,
  updateShortVideoRedirects,
  authorizeCortePublish,
  ensureCorteTimerVideosInR2,
  takeCorteManualLock,
  sendDestinationItem,
  syncCorteAgendamento,
};

/** #15310: o vídeo que um destino sobe nesta rodada (o vídeo próprio do corte, `corte.json` → `videos`). */
export interface ShortsDestinationVideo {
  path: string;
  /** `null` = arquivo ausente nesta máquina. */
  file: Buffer | null;
  hash: string | null;
  duration: number | null;
}

/**
 * #15310: lê o vídeo próprio de cada destino do corte (`videos`), uma vez por
 * rodada. Sem `videos`, mapa vazio (todo destino sobe o `video`).
 */
export function readCorteDestinationVideos(dir: string, corte: Pick<CorteSpec, "videos"> | null): Map<string, ShortsDestinationVideo> {
  const out = new Map<string, ShortsDestinationVideo>();
  for (const [dest, ref] of Object.entries(corte?.videos ?? {})) {
    const path = resolveCorteVideo(dir, ref);
    const file = existsSync(path) ? readFileSync(path) : null;
    out.set(dest, { path, file, hash: file ? sha256Hex(file) : null, duration: file ? mp4DurationSeconds(file) : null });
  }
  return out;
}

/**
 * Puro (#15322): os vídeos próprios AUSENTES dos destinos que o plano desta
 * rodada envia. Destino fora do plano (fora do `--only`) ou que o plano pula
 * (`skip_*`: já publicado, sem credencial, atrasado, delegado ao timer) não
 * entra: o arquivo dele, que o Google Drive pode não ter trazido, não barra os
 * demais.
 */
export function corteMissingDestinationVideos(
  videos: ReadonlyMap<string, Pick<ShortsDestinationVideo, "path" | "file">>,
  items: readonly Pick<ShortsPlanItem, "destination" | "action">[],
): Array<[string, Pick<ShortsDestinationVideo, "path" | "file">]> {
  const sending = new Set(items.filter((i) => !i.action.startsWith("skip_")).map((i) => i.destination));
  return [...videos].filter(([d, v]) => !v.file && sending.has(d));
}

/**
 * #15310: o contexto de envio de um destino com vídeo próprio — os bytes, o
 * caminho, o hash e o upload ao R2 (na chave própria do destino) são os dele;
 * o resto (registro, credenciais, plano) é o da rodada. Destino sem vídeo
 * próprio recebe o contexto da rodada como está.
 */
export function shortsSendContextForDestination(
  base: ShortsSendContext,
  destination: string,
  videos: ReadonlyMap<string, ShortsDestinationVideo>,
  uploadBytesAt: (key: string, bytes: Buffer) => Promise<string>,
): ShortsSendContext {
  const v = videos.get(destination);
  if (!v || !v.file || !base.corte) return base;
  const bytes = v.file;
  const key = corteDestinationVideoR2Key(base.corte, destination);
  return {
    ...base,
    file: bytes,
    videoPath: v.path,
    videoHash: v.hash,
    uploadVideo: () => uploadBytesAt(key, bytes),
    uploadVideoAt: (k) => uploadBytesAt(k, bytes),
  };
}

/**
 * #15442: o contexto de envio de um destino com a capa do 1º frame (corte sem
 * `--cover`). Destino com vídeo próprio (`ownVideo`) usa a capa do 1º frame da
 * versão dele; os outros, a do `video`. A capa só vale se saiu do vídeo que
 * este destino sobe (sha256): senão, nenhuma capa (frame automático), nunca a
 * de outra versão. O TikTok (Buffer) recebe `thumbnailOffset: 0`, que é o
 * 1º frame por definição, mesmo sem o JPEG. Capa manual (`--cover`) ou rodada
 * fora do corte: o contexto passa igual.
 */
export function shortsSendContextWithFirstFrameCover(
  ctx: ShortsSendContext,
  destination: string,
  covers: CorteFirstFrameCovers | null,
  ownVideo: boolean,
  uploadCoverAt: (key: string, bytes: Buffer) => Promise<ReelCoverUpload>,
): ShortsSendContext {
  if (!covers || !ctx.corte) return ctx;
  const pick = firstFrameCoverForDestination(covers, { destination, ownVideo, videoSha256: ctx.videoHash });
  if (pick === undefined) return ctx;
  const c = pick.cover;
  const r2Key = firstFrameCoverR2Key(ctx.corte.slug, pick.key);
  return {
    ...ctx,
    shortCover: c ? { path: c.path, bytes: c.bytes, bufferOffsetMs: 0 } : { path: null, bytes: null, bufferOffsetMs: 0 },
    bufferOffsetMs: 0,
    ...(c ? { coverOrigin: "first_frame" as const } : {}),
    uploadCover: c ? () => uploadCoverAt(r2Key, c.bytes) : async () => undefined,
  };
}

/**
 * Pure (#15478): acrescenta o aviso da capa do 1º frame recusada (o JPEG
 * trocado à mão depois da geração) ao resultado `sent` do destino. O post saiu
 * com o frame automático; o aviso no `results[]` é o que o timer do corte lê
 * para alarmar (`cover-rejected`), em vez de o destino sair `done` em silêncio.
 */
export function withCoverRejectedWarnings(results: readonly ShortsRunResult[], rejected: ReadonlyMap<string, string>): ShortsRunResult[] {
  return results.map((r) => {
    const w = rejected.get(r.destination);
    return w !== undefined && r.status === "sent" ? { ...r, warnings: [...(r.warnings ?? []), w] } : r;
  });
}

export async function main(argv: string[] = process.argv.slice(2), phases: ShortsRunPhases = defaultShortsRunPhases): Promise<number> {
  try {
    return await mainUnlocked(argv, phases);
  } finally {
    // #12279: o lock da substituição vive a rodada inteira (do consumo da autorização ao último envio).
    // #14422: zerado ao soltar, para uma 2ª chamada no mesmo processo (o teste) não soltar o lock da 1ª.
    const release = releaseReplaceLock;
    releaseReplaceLock = () => {};
    release();
  }
}

/**
 * #14204: a etapa de cada destino de API do laço do `--publish` (o item já
 * passou pela releitura do registro e tem o marcador de envio gravado). A
 * ordem das condições é a do laço inline de antes: `enqueue` (fila do Worker
 * do Instagram) primeiro, Facebook por último (todo destino de API que sobra é
 * uma página). Exceção = recusa, tratada pelo laço. #14327: o marcador de
 * envio é do laço (`settled.marker`); a etapa não o recebe.
 */
export async function sendDestinationItem(
  ctx: ShortsSendContext,
  item: ShortsPublishItem | ShortsEnqueueItem,
  ytUpload: { file: Buffer; firstFrame: { ms: number } | null } | null,
): Promise<ShortsSendStep> {
  if (item.action === "enqueue") return sendInstagramQueueItem(ctx, item);
  if (item.destination === "linkedin_profile") return sendLinkedInProfileItem(ctx, item);
  if (item.destination === "youtube_shorts") return sendYouTubeShortItem(ctx, item, ytUpload);
  if (item.destination === THREADS_PROFILE_DESTINATION) return sendThreadsProfileItem(ctx, item);
  if (item.destination === "instagram") return sendInstagramReelItem(ctx, item);
  return sendFacebookItem(ctx, item);
}

async function mainUnlocked(argv: string[], phases: ShortsRunPhases): Promise<number> {
  // #14422: as fases vêm do objeto injetável, com os nomes dos módulos (a rodada real usa os módulos).
  const {
    resolveShortsRunTarget, takeShortsReplaceLock, fetchShortsVideoFromDrive, buildShortsRunPlan, consumeShortsPlanAuthorization,
    updateShortVideoRedirects, authorizeCortePublish, ensureCorteTimerVideosInR2, takeCorteManualLock, sendDestinationItem, syncCorteAgendamento,
  } = phases;
  // #14327: argumentos, corte avulso, confirmação do --publish, pasta e escritor em run-args.ts.
  const target = await resolveShortsRunTarget(argv);
  if (typeof target === "number") return target;
  const { flags, values, aammdd, corteOutside, corteRevocations, requireCorteAuth, replaceRun, dir, editionDirOverride, unwatchedEditionWarning, linkedinTimer, instagramTimer, threadsTimer, writer } = target;
  let corte = target.corte;
  const revokedOut = () => (corteRevocations.length ? { corte_authorization_revoked: corteRevocations } : {});
  // #13403: alarme do áudio degradado do youtube_shorts (disparado depois de gravar o registro).
  const notifyAudioDegraded: YouTubeAudioAlarmFn = (check, ctx) => notifyYouTubeAudioDegraded(check, ctx, { cwd: ROOT });
  const publishedPath = shortsRegistryPath(dir, writer);
  let published = readShortsRegistry(dir, aammdd);
  // #11795: o vídeo do corte é do editor (ou da pasta de cortes) — a limpeza do vertical da edição nunca o apaga.
  const cleanup = () => {
    if (corte) return;
    cleanupPublishedVideo({ dir, edition: aammdd, kind: "vertical",
      config: () => loadShortsConfig(JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"))),
      keepVideo: flags.has("keep-video"), log: console.error });
  };
  const persist = (entry: ShortPublishedEntry): ShortsPublishedFile => persistShortEntry(dir, aammdd, writer, entry);

  // #12279: a substituição segura o lock a rodada inteira, e o lock vale para qualquer --publish
  // da rodada principal (inclusive o --update-scheduled): nenhuma flag o contorna.
  if (flags.has("publish") && !corte && writer === "main") {
    const lock = takeShortsReplaceLock(dir, replaceRun); // #14327: run-replace.ts
    if (typeof lock === "number") return lock;
    if (lock.release) {
      releaseReplaceLock = lock.release;
      // Relido sob o lock: a leitura do início pode estar velha.
      published = readShortsRegistry(dir, aammdd);
    }
  }

  // #14327: --mark-replaced, --mark e --mark-not-sent moram em mark.ts.
  if (values["mark-not-sent"] !== undefined) return runMarkNotSent({ dir, aammdd, destination: values["mark-not-sent"] });
  if (values["mark-replaced"] !== undefined) return runMarkReplaced({ dir, aammdd, markReplaced: values["mark-replaced"] });
  if (values["mark"]) {
    return runMark({ dir, aammdd, markArg: values["mark"], values, corte, linkedinTimer, instagramTimer, threadsTimer, published, persist, cleanup });
  }

  // #11159/#11265: a rodada de um timer só toca o destino dele — checado antes
  // de qualquer download, chamada de API ou gravação.
  const onlyList = values["only"] ? values["only"].split(",").map((s) => s.trim()).filter(Boolean) : null;
  const scopeErr =
    linkedinTimerScopeError({ linkedinTimer, only: onlyList, confirmInstagram: flags.has("confirm-instagram") }) ??
    instagramTimerScopeError({ instagramTimer, backend: configuredInstagramBackend(), linkedinTimer, only: onlyList, confirmInstagram: flags.has("confirm-instagram") }) ??
    threadsTimerScopeError({ threadsTimer, viaTimer: configuredThreadsViaTimer(), only: onlyList, confirmInstagram: flags.has("confirm-instagram") });
  if (scopeErr) {
    console.error(`publish-shorts: ${scopeErr}`);
    return 2;
  }

  if (flags.has("update-published")) return runUpdatePublished({ dir, aammdd, corteSlug: null, values, only: onlyList });

  if (flags.has("update-scheduled")) {
    if (linkedinTimer || instagramTimer || threadsTimer || flags.has("confirm-instagram")) {
      console.error("publish-shorts: --update-scheduled não combina com os timers nem com --confirm-instagram");
      return 2;
    }
    return runUpdateScheduled({ dir, aammdd, corte, publish: flags.has("publish"), only: onlyList, published, persist, corteRevocations });
  }

  if (flags.has("confirm-instagram")) {
    const result = await confirmInstagram(aammdd, dir, persist, published, values["since"], values["media-id"], values["edition-url"], values["url"]);
    if (result === 0) cleanup();
    return result;
  }

  const reviewedPath = join(dir, "02-reviewed.md");
  if (!corte && !existsSync(reviewedPath)) {
    console.error(`publish-shorts: ${reviewedPath} não existe`);
    return 1;
  }
  const videoPath = corte ? resolveCorteVideo(dir, corte.video) : resolve(values["video"] ?? join(dir, shortVideoFileName(aammdd)));
  if (values["from-drive"]) {
    // #14327: download protegido e reconferência do "pode publicar" do corte, em run-drive.ts.
    const drive = await fetchShortsVideoFromDrive({
      driveId: values["from-drive"], dir, aammdd, videoPath, replaceRun, corte, requireCorteAuth, cleanup,
      onRevoked: (r) => corteRevocations.push(r),
    });
    if (typeof drive === "number") return drive;
    corte = drive.corte;
  }
  const videoExists = existsSync(videoPath);
  // #10893: a duração decide já no plano (dry-run incluso) se o Instagram vai pela API ou vira passo guiado.
  const file = videoExists ? readFileSync(videoPath) : null;
  const duration = file ? mp4DurationSeconds(file) : null;
  // #12279: hash dos bytes de origem (o que o plano aprova e o registro guarda por destino).
  const videoHash = file ? sha256Hex(file) : null;
  // #15310: o vídeo próprio de cada destino do corte (série com uma versão por rede).
  const destinationVideos = readCorteDestinationVideos(dir, corte);
  for (const [dest, v] of destinationVideos) {
    console.error(`[premissa] ${dest}: vídeo próprio do corte ${v.path}${v.hash ? ` (sha256 ${v.hash.slice(0, 12)})` : " (AUSENTE)"} (#15310)`);
  }
  const instagramVideo = destinationVideos.get("instagram");
  // #12279: a substituição escolhe os alvos no registro e planeja como se eles não estivessem
  // registrados (o envio novo é planejado; o post antigo só sai depois do consumo da autorização).
  let replaceTargets: ShortReplacementTarget[] = [];
  let replaceSkipped: ShortsReplaceSelection["skipped"] = [];
  let planPublished = published;
  let planOnly = onlyList;
  if (replaceRun) {
    const selection = selectShortsReplacement({ dir, aammdd, published, onlyList, videoPath, file, videoHash, duration, publish: flags.has("publish") }); // #14327: run-replace.ts
    if (typeof selection === "number") return selection;
    ({ targets: replaceTargets, skipped: replaceSkipped, planPublished, planOnly } = selection);
  }
  // #14327: config, credenciais, grade, capa e o plano (com premissas e avisos impressos), em run-plan.ts.
  const planned = await buildShortsRunPlan({
    aammdd, dir, corte, corteOutside, requireCorteAuth, editionDirOverride, unwatchedEditionWarning, writer, replaceRun,
    editionUrlArg: values["edition-url"], forceNow: flags.has("now"), reviewedPath, videoPath, videoExists, duration, videoHash,
    published, planPublished, planOnly,
    // #15310: o teto do Reels pela API vale para o vídeo que o Instagram sobe.
    ...(instagramVideo ? { instagramDuration: instagramVideo.duration } : {}),
  });
  if (typeof planned === "number") return planned;
  const { config, pages, apiVersion, igApiVersion, shortsCfg, igAuthor, workerUrl, workerToken, r2, liCreds, liApiVersion, threadsCreds, ytMissing, shortCover, bufferOffsetMs } = planned;
  let plan = planned.plan;
  // #15442: capas do 1º frame do corte (por versão de vídeo), quando a capa não é manual.
  const firstFrameCovers = corte ? readCorteFirstFrameCovers(dir, shortCover.bytes, (l) => console.error(l)) : null;
  const firstFrameOut = firstFrameCovers
    ? {
        corte_cover: {
          origin: firstFrameCovers.origin,
          first_frame: Object.fromEntries(Object.entries(firstFrameCovers.covers).map(([k, c]) => [k, { path: c.path, video_sha256: c.video_sha256 }])),
          // #15478: capa do 1º frame recusada (sha256 fora do sidecar): o destino sai com o frame automático.
          ...(firstFrameCovers.rejected ? { rejected: firstFrameCovers.rejected } : {}),
        },
      }
    : {};
  // #15310: vídeo por destino com destino desconhecido (ou que não sobe vídeo) recusa a rodada.
  const videosProblems = corte ? corteVideosProblems(corte.videos, knownDestinationIds(shortsCfg)) : [];
  if (videosProblems.length) {
    console.error(`publish-shorts: ${videosProblems.join("; ")}`);
    return 2;
  }
  const corteVideosOut = destinationVideos.size
    ? { corte_videos: Object.fromEntries([...destinationVideos].map(([d, v]) => [d, { path: v.path, exists: v.file !== null, sha256: v.hash }])) }
    : {};

  // #12279: a substituição — plano com o horário PRESERVADO de cada post antigo, manifesto
  // próprio (o grant --replace-scheduled), e a fase destrutiva só depois do consumo.
  let replaceResults: ReplacementCancelResult[] = [];
  if (replaceRun) {
    // #14327: dry-run da troca (sai aqui) ou consumo + cancelamento dos posts antigos, em run-replace.ts.
    const phase = await runShortsReplacePhase({
      plan, dir, aammdd, publish: flags.has("publish"), videoArg: values["video"], videoPath, file, videoHash,
      coverBytes: shortCover.bytes, replaceTargets, replaceSkipped, ytMissing, pages, apiVersion,
    });
    if (typeof phase === "number") return phase;
    ({ plan, results: replaceResults } = phase);
  }

  // #12654: o plano da edição (fora do corte e dos timers do 300) passa pela autorização por hash.
  // #12279: a substituição já consumiu a autorização dela acima (no mesmo processo, sob o lock).
  const planGated = !corte && writer === "main";
  // #15451: o dry-run do corte já avisa o que o --publish recusaria (Reel agendado à mão com outro vídeo ou corte cancelado).
  if (corte && !flags.has("publish")) {
    const guidedRefusal = corteGuidedSchedulePublishRefusal({
      spec: corte,
      destinations: onlyList ?? [...knownDestinationIds(shortsCfg)],
      instagramVideoSha256: instagramVideo ? instagramVideo.hash : videoHash,
      entries: published.entries,
    });
    if (guidedRefusal) console.error(`[aviso] o --publish recusaria: ${guidedRefusal}`);
  }
  if (!flags.has("publish")) {
    // #14327: o manifesto e o plan_sha256 do dry-run vêm de run-authorize.ts; a impressão fica aqui.
    const planOut = shortsPlanDryRunManifest({ plan, dir, aammdd, planGated, partial: onlyList !== null, file, coverBytes: shortCover.bytes });
    console.log(JSON.stringify({ dry_run: true, ...plan, ...revokedOut(), ...corteVideosOut, ...firstFrameOut, ...planOut }, null, 2));
    return 0;
  }
  if (!file) {
    console.error(`publish-shorts: vídeo curto ausente em ${videoPath}`);
    return 1;
  }
  // #15310: vídeo próprio de destino ausente não publica (nem cai no vídeo padrão em silêncio).
  // #15322: só os destinos que esta rodada envia (plano já com o --only); o arquivo de outro destino não segura os demais.
  const missingDestVideos = corteMissingDestinationVideos(destinationVideos, plan.items);
  if (missingDestVideos.length) {
    console.error(`publish-shorts: vídeo próprio ausente: ${missingDestVideos.map(([d, v]) => `${d} (${v.path})`).join(", ")}`);
    return 1;
  }
  // #12654: destinos com escrita externa nesta rodada. Fora do plano com autorização (corte, timers) vale tudo como antes.
  let gatedActing: string[] | null = null;
  if (planGated && !replaceRun) {
    // #14327: consumo (uso único) antes da 1ª escrita externa, em run-authorize.ts.
    const auth = await consumeShortsPlanAuthorization({
      plan, dir, aammdd, file, coverBytes: shortCover.bytes, published,
      repostViaWorker: Boolean(workerUrl && workerToken),
      forceNow: flags.has("now"),
    });
    if (typeof auth === "number") return auth;
    gatedActing = auth.acting;
  }
  if (shouldUpdateLatestVideoOnPublish({ corte: !!corte, writer }) && !replaceRun && (gatedActing === null || gatedActing.length > 0)) {
    // #12735/#12786/#13709: link fixo da bio e link por edição, fail-soft, em run-authorize.ts.
    await updateShortVideoRedirects(dir, aammdd);
  }
  // Sobe o vertical no máximo uma vez por rodada (Instagram agendado, X e Threads pessoal usam).
  // #11410/#11432: objeto do dia já no bucket com o mesmo conteúdo (tamanho e ETag) é reaproveitado (sem novo PUT).
  // #11355: memo por chave, porque o corte do Instagram tem objeto próprio.
  const uploadedByKey = new Map<string, Promise<string>>();
  // #11774: chaves do R2 que esta rodada usa (capa e vertical); a poda de retenção
  // de `shorts/` no upload seguinte não as apaga, mesmo de edição com mais de 7 dias.
  const r2KeysInUse = new Set<string>();
  // #15310: os bytes vêm de quem chama (o vídeo próprio do destino sobe na chave dele).
  const uploadBytesAt = (key: string, bytes: Buffer) => {
    if (!r2.ready) throw new Error(`R2 não configurado (${r2.missing.join(", ")})`);
    let uploaded = uploadedByKey.get(key);
    if (!uploaded) {
      r2KeysInUse.add(key);
      uploaded = reuseOrUploadToR2({ fetch: (u, i) => fetch(u, i), now: () => new Date() }, r2.config, key, bytes, "video/mp4", { keep: [...r2KeysInUse] }).then((r) => {
        console.error(`[ok] vertical no R2 ${r.reused ? "reaproveitado (mesmo conteúdo, sem novo upload)" : "enviado"}: ${r.url}`);
        return r.url;
      });
      uploadedByKey.set(key, uploaded);
    }
    return uploaded;
  };
  if (corte) {
    // #15477: o vídeo de cada destino que fica com o timer do 300 sobe ao R2 antes do "pode publicar":
    // o mp4 não chega ao 300 pelo data/, e o upload preguiçoso abaixo só roda para destino desta rodada.
    const r2Refused = await ensureCorteTimerVideosInR2({
      corte, requireCorteAuth, owners: plan.owners, file, destinationVideos, upload: uploadBytesAt, log: (l) => console.error(l),
    });
    if (r2Refused !== null) return r2Refused;
  }
  // #11912: só o --publish confirmado do corte grava o "pode publicar" (e o --only usado) no
  // corte.json; o timer do 300 não publica sem ele. Dry-run, --mark e --update-scheduled já
  // saíram acima. Fica DEPOIS de todas as validações que abortam (confirmação, escopo dos
  // timers, plano com o --only, vídeo) e ANTES do 1º envio.
  // #15310: o sha do vídeo próprio de cada destino entra no "pode publicar" (ausente = sem vídeo por destino).
  const destinationVideoHashes = destinationVideos.size ? Object.fromEntries([...destinationVideos].map(([d, v]) => [d, v.hash])) : undefined;
  if (corte) {
    // #14327: conferência (filho do timer) ou gravação da autorização, em run-corte.ts.
    const refused = authorizeCortePublish({
      corte, dir, file, coverBytes: shortCover.bytes, coverUnreadable: shortCover.unreadable, requireCorteAuth,
      onlyArg: values["only"], onlyList, known: knownDestinationIds(shortsCfg),
      destinationVideoHashes, publishedEntries: published.entries,
      // #15491: a duração do vídeo do Instagram (o próprio, senão o comum), para o timer decidir o guiado sem o mp4.
      instagramDurationSeconds: instagramVideo ? instagramVideo.duration : duration,
    });
    if (refused !== null) return refused;
  }
  console.error(`[premissa] duração ${duration === null ? "desconhecida" : `${duration.toFixed(1)} s`} → Facebook via ${facebookUploadRoute(duration)}`);
  const deps = defaultGraphDeps;
  const results: ShortsRunResult[] = [];
  // #15478: destino → aviso da capa do 1º frame recusada (vai para o resultado `sent` no fim).
  const coverRejected = new Map<string, string>();
  // #12279 (F1 do review da PR #13107): falha ou incerteza do cancelamento entra no resultado e no exit code.
  for (const r of replaceResults) {
    if (r.outcome === "failed" || r.outcome === "uncertain") {
      results.push(shortsResult.failed(r.target.destination, r.error, { phase: r.phase, ...(r.outcome === "uncertain" ? { uncertain: true as const } : {}) }));
    }
  }
  const uploadVideoAt = (key: string) => uploadBytesAt(key, file);
  // #12279: o vídeo novo da substituição vai para uma chave PRÓPRIA no R2: sobrescrever a do dia
  // trocaria os bytes por trás de um post que ainda aponta para ela (Reels na fila, X agendado).
  const uploadVideo = () =>
    uploadVideoAt(corte ? corteR2Key(corte.slug, "video") : replaceRun && videoHash ? `shorts/${aammdd}-replace-${videoHash.slice(0, 12)}.mp4` : `shorts/${shortVideoFileName(aammdd)}`);
  // #12279: o post antigo de cada alvo (o recheck e a mensagem de falha o citam).
  const replaceTargetOf = (dest: string) => (replaceRun ? replaceTargets.find((t) => t.destination === dest) : undefined);
  const uploadCover = async (): Promise<ReelCoverUpload> => {
    // #11912: sobe os bytes já lidos (os mesmos da impressão digital do corte), sem reler o disco.
    const coverBytes = shortCover.bytes;
    if (!plan.cover.path || !coverBytes) return undefined;
    return uploadCoverAt(corte ? corteR2Key(corte.slug, "cover") : `shorts/${aammdd}-cover.jpg`, coverBytes);
  };
  // #15442: memo por chave (a capa do 1º frame de cada versão de vídeo tem objeto próprio).
  const uploadedCovers = new Map<string, Promise<ReelCoverUpload>>();
  const uploadCoverAt = async (coverKey: string, coverBytes: Buffer): Promise<ReelCoverUpload> => {
    // #11679: capa local presente e R2 indisponível também fica no registro (`cover.ok: false`).
    if (!r2.ready) return { error: `capa não enviada ao R2: R2 não configurado (${r2.missing.join(", ")})` };
    r2KeysInUse.add(coverKey);
    let uploaded = uploadedCovers.get(coverKey);
    if (!uploaded) {
      uploaded = uploadCoverOrFallback(
        () => reuseOrUploadToR2({ fetch: (u, i) => fetch(u, i), now: () => new Date() }, r2.config,
          coverKey, coverBytes, "image/jpeg", { keep: [...r2KeysInUse] }).then((r) => r.url),
        (line) => console.error(line),
      );
      uploadedCovers.set(coverKey, uploaded);
    }
    return uploaded;
  };
  // #12001: lock do timer do corte para os destinos dele que esta rodada manual publica (run-corte.ts).
  const { dests: corteLockDests, busy: corteLockBusy, release: releaseCorteLock } = takeCorteManualLock(plan.items, dir, corte, requireCorteAuth, corteTimerDestinationsFor(shortsCfg));
  // #14204: o que é fixo na rodada e cada etapa de destino lê. O registro (`published`) passa por
  // `registry`, que lê e grava a variável desta função: cada etapa vê a versão mais recente.
  const baseSendCtx: ShortsSendContext = {
    aammdd,
    dir,
    file,
    videoPath,
    videoHash,
    corte,
    ...(corteOutside ? { corteOutside } : {}),
    writer,
    plan,
    config,
    shortsCfg,
    pages,
    apiVersion,
    igApiVersion,
    shortCover,
    deps,
    replaceRun,
    replaceTargetOf,
    bufferOffsetMs,
    forceYouTube: flags.has("force-youtube"),
    editionUrlArg: values["edition-url"],
    r2,
    r2KeysInUse,
    uploadVideo,
    uploadVideoAt,
    uploadCover,
    workerUrl,
    workerToken,
    igAuthor,
    liCreds: linkedInSendCreds(liCreds),
    liApiVersion,
    threadsCreds,
    registry: {
      current: () => published,
      replace: (fresh) => {
        published = fresh;
      },
      persist: (entry) => {
        published = persist(entry);
      },
    },
  };
  for (const item of plan.items) {
    if (corteLockBusy && corteLockDests.includes(item.destination)) {
      const busy = afterCancelMessage(replaceTargetOf(item.destination), corteLockBusy); // #12279
      results.push(shortsResult.failed(item.destination, busy));
      console.error(`[erro] ${item.destination}: ${busy}`);
      continue;
    }
    // #15310: o destino com vídeo próprio do corte envia os bytes dele (o resto do contexto é o da rodada).
    const videoCtx = shortsSendContextForDestination(baseSendCtx, item.destination, destinationVideos, uploadBytesAt);
    const ownVideo = videoCtx !== baseSendCtx;
    // #15442: a capa do 1º frame da versão que este destino sobe (corte sem --cover).
    const sendCtx = shortsSendContextWithFirstFrameCover(videoCtx, item.destination, firstFrameCovers, ownVideo, uploadCoverAt);
    // #12279: depois do cancelamento, toda saída sem envio cita o post antigo já cancelado.
    const afterCancel = (msg: string) => afterCancelMessage(replaceTargetOf(item.destination), msg);
    if (item.action === "buffer" || item.action === "publish" || item.action === "enqueue") {
      // #11157: reconfere no disco antes de publicar — outro escritor pode ter
      // registrado o destino depois da leitura do início da rodada.
      const recheck = recheckBeforePublish(dir, aammdd, item.destination);
      // #12279: na Buffer o post antigo segue no registro até a skill apagá-lo e rodar o --mark --replaces.
      const bufferTarget = item.action === "buffer" ? replaceTargetOf(item.destination) : undefined;
      if (bufferTarget && recheck.kind === "already" && recheck.entry.id !== bufferTarget.old_id) {
        const msg = `o registro de ${item.destination} mudou durante a troca (agora ${recheck.entry.id}, não ${bufferTarget.old_id}): nada enviado`;
        results.push(shortsResult.failed(item.destination, msg));
        console.error(`[erro] ${item.destination}: ${msg}`);
        continue;
      }
      if (recheck.kind === "unreadable") {
        results.push(shortsResult.failed(item.destination, afterCancel(recheck.error)));
        console.error(`[erro] ${item.destination}: ${afterCancel(recheck.error)}`);
        continue;
      }
      // #12279: alvo de API com entrada no registro depois do cancelamento: o V2 não sobe e isso é falha, nunca "ok".
      const apiTarget = replaceTargetOf(item.destination);
      if (apiTarget?.kind === "api" && recheck.kind === "already") {
        const msg = afterCancel(`o registro ainda tem ${recheck.entry.id} (${recheck.entry.status}) em ${item.destination} depois do cancelamento: V2 não enviado`);
        results.push(shortsResult.failed(item.destination, msg));
        console.error(`[erro] ${item.destination}: ${msg}`);
        continue;
      }
      if (recheck.kind === "already" && !bufferTarget) {
        const already = recheck.entry;
        published = recheck.fresh;
        results.push(shortsResult.already(item.destination, already));
        console.error(`[aviso] ${item.destination}: registrado por outro processo durante esta rodada (${already.status}${already.url ? `, ${already.url}` : ""}) — não publica de novo`);
        continue;
      }
    }
    if (item.action === "buffer") {
      results.push((await sendBufferItem(sendCtx, item)).result); // #14204: buffer.ts
      continue;
    }
    if (item.action !== "publish" && item.action !== "enqueue") continue;
    // #15478: só os destinos de API sobem a capa (na Buffer, acima, o TikTok usa o offset 0 e o X não tem capa, #15734): a recusa vale para eles.
    const rejectedWarning = corteCoverRejectedWarning(firstFrameCovers, { destination: item.destination, ownVideo });
    if (rejectedWarning) coverRejected.set(item.destination, rejectedWarning);
    // #12100 opção 2 (review da PR #12844): o encode da capa no 1º frame roda ANTES do
    // marcador de envio — um processo morto no ffmpeg (até minutos) não deixa o marcador
    // "pode ter saído" preso — e só com a credencial do canal presente (sem ela,
    // `publishYouTubeShort` recusa e o encode seria jogado fora).
    // #15442: com a capa do 1º frame, o vídeo já começa nela: nada a pôr na frente.
    let ytUpload: { file: Buffer; firstFrame: { ms: number } | null } | null = null;
    if (youtubeShortsPrepareBeforeMarker(item, process.env)) {
      if (sendCtx.coverOrigin === "first_frame") {
        console.error("[premissa] youtube_shorts: a capa é o 1º frame do próprio vertical; sobe o vertical original, sem capa na frente (#15442)");
        ytUpload = { file: sendCtx.file, firstFrame: null };
      } else {
        ytUpload = youtubeShortUploadFile({
          file: sendCtx.file,
          videoPath: sendCtx.videoPath,
          cover: sendCtx.shortCover.bytes,
          coverUnreadable: sendCtx.shortCover.unreadable,
          leadMs: shortsCfg.youtubeFirstFrameCoverMs,
          log: (l) => console.error(l),
        });
      }
    }
    // #11741 (finding P2 da PR #11827): marca "envio em curso" ANTES de publicar.
    // O registro só recebe o destino depois do aceite; sem a marca, a releitura
    // logo após uma interrupção (processo ainda vivo) sairia `nothing-since`.
    // A marca só fica quando o processo morre no meio ou o aceite não foi registrado.
    try {
      markShortSending(dir, aammdd, writer, { destination: item.destination, started_at: new Date().toISOString(), pid: process.pid });
    } catch (e) {
      const msg = afterCancel(`marcador de envio não gravado (${(e as Error).message}) — não publica sem ele`);
      results.push(shortsResult.failed(item.destination, msg));
      console.error(`[erro] ${item.destination}: ${msg}`);
      continue;
    }
    const clearSending = () => {
      try {
        clearShortSending(dir, aammdd, writer, item.destination);
      } catch (e) {
        console.error(`[aviso] ${item.destination}: marcador de envio não apagado (${(e as Error).message}) — a releitura vai acusá-lo como "pode ter saído"`);
      }
    };
    let outcome: PublishOutcome;
    try {
      // #12279: o envio novo da troca sai no horário preservado ou não sai (nunca "na hora").
      if (replaceRun) {
        const refusal = replacementUploadRefusal("scheduledAt" in item ? item.scheduledAt : null, new Date());
        if (refusal) throw new Error(refusal);
      }
      // #14204: uma etapa por destino (fila do Worker, LinkedIn, YouTube, Threads, Instagram, Facebook).
      // O texto desta chamada é âncora dos guards #12100 e #11827 (ordem: preparo → marcador → envio); mudou aqui, mude lá.
      const step = await sendDestinationItem(sendCtx, item, ytUpload);
      if (step.kind === "settled") {
        // #14327: o marcador é do laço; `keep` = a plataforma tem o post e o registro não diz.
        if (step.marker === "clear") clearSending();
        results.push(step.result);
        continue;
      }
      outcome = step.outcome;
    } catch (e) {
      // Recusa da plataforma/gate: o destino não saiu por esta rodada (envio
      // ambíguo vira `send_unknown` no registro, não exceção).
      clearSending();
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof InstagramTimerGateError) {
        // #11265: o gate não deixou publicar — o timer não pode tratar isso como "o publish falhou".
        // #14327: com `entry`, o gate achou o Reels no ar e o registro falhou (`persist-failed`): não reenviar.
        results.push(
          e.entry
            ? shortsResult.sentUnrecorded(item.destination, e.entry, msg, { cause: "preflight", preflight: e.failure })
            : shortsResult.failed(item.destination, msg, { cause: "preflight", preflight: e.failure }),
        );
      } else if (e instanceof ThreadsTimerGateError) {
        // #11410: idem pro Threads pessoal (perfil ilegível ou vídeo do dia sem marcador).
        results.push(shortsResult.failed(item.destination, msg, { cause: "preflight", preflight: e.failure }));
      } else {
        // #12279: na troca o post antigo já saiu: a falha diz isso, com a causa e o caminho de volta.
        const full = afterCancel(msg);
        results.push(shortsResult.failed(item.destination, full));
        console.error(`[erro] ${item.destination}: ${full}`);
        continue;
      }
      console.error(`[erro] ${item.destination}: ${msg}`);
      continue;
    }
    if (outcome.alreadyRegistered) {
      clearSending();
      results.push(shortsResult.already(item.destination, outcome.entry));
      console.error(`[aviso] ${item.destination}: registrado por outro processo antes do publish (${outcome.entry.status}${outcome.entry.url ? `, ${outcome.entry.url}` : ""}) — não publica de novo`);
      continue;
    }
    const { unconfirmed } = outcome;
    // #12279: YouTube e Facebook sobem `file` tal como está: o registro guarda o hash dos bytes de origem.
    // #15310: o destino com vídeo próprio do corte guarda o hash do vídeo dele (qualquer destino).
    const sha = sendCtx.videoHash && (ownVideo || item.destination === "youtube_shorts" || item.destination.startsWith("facebook:")) ? { video_sha256: sendCtx.videoHash } : {};
    // #11660; #15442: a capa é a deste destino (1º frame da versão dele, quando não há --cover), com a origem no registro.
    const entry = { ...withCoverOriginEntry(withMissingCoverRecord(outcome.entry, sendCtx.shortCover.path !== null), sendCtx.coverOrigin), ...sha };
    // #573: o status do registro é o que o script fez; o estado normalizado é o que se relata.
    const state = resolveShortEntryState(entry, new Date());
    try {
      published = persist(entry); // grava a cada destino — reduz a janela de duplicação num crash
    } catch (e) {
      // A plataforma JÁ aceitou: não pode virar "falhou" (a próxima rodada duplicaria).
      console.error(
        `[erro] ${item.destination}: ${entry.status === "scheduled" ? "AGENDADO" : "PUBLICADO"} (${entry.url ?? entry.id}) mas o registro não foi gravado: ${(e as Error).message}. ` +
          `NÃO rode --publish de novo para este destino sem antes registrá-lo em ${publishedPath}.`,
      );
      results.push(shortsResult.sentUnrecorded(item.destination, entry, `registro não gravado: ${(e as Error).message}`));
      continue; // marca de envio fica: a plataforma aceitou e o registro não diz
    }
    clearSending();
    results.push(shortsResult.sent(item.destination, entry, { unconfirmed, ...(outcome.warnings?.length ? { warnings: outcome.warnings } : {}) }));
    const where = item.action === "enqueue" ? `na fila do Worker para ${entry.scheduled_at} (key ${entry.id})` : (entry.url ?? entry.id);
    console.error(`[ok] ${item.destination}: ${entry.status} (estado ${state}) ${where}${unconfirmed ? " (processamento não confirmado em 5 min — confira)" : ""}`);
    for (const w of outcome.warnings ?? []) console.error(`[aviso] ${item.destination}: ${w}`);
    // #13403: alarme do áudio degradado só depois de o registro estar gravado.
    if (item.destination === "youtube_shorts") {
      await alarmYouTubeAudioDegraded(
        entry.audio_check,
        { videoId: entry.id, url: entry.url ?? youtubeShortUrl(entry.id), label: corte ? `vertical (Short) do corte ${corte.slug}` : `vertical (Short) da edição ${aammdd}` },
        notifyAudioDegraded,
        (l) => console.error(l),
      );
    }
  }
  releaseCorteLock();
  const finalItems = blockRepostOnProfileFailure(plan.items, results);
  if (finalItems !== plan.items) {
    console.error("[aviso] linkedin_page_repost: o vídeo do perfil falhou ou ficou em send_unknown nesta rodada — repost não oferecido");
    plan = { ...plan, items: finalItems };
  }
  // #11121: repost da página pela fila do Worker (como página, API direta).
  // Sem os segredos da página no Worker (#8816), o passo guiado fica.
  // #12654: na rodada com autorização, o repost só vai à fila do Worker se consumiu a autorização dele no início.
  const repostAuthorized = !replaceRun && (gatedActing === null || gatedActing.includes(PAGE_REPOST_DESTINATION));
  if (repostAuthorized && plan.items.some((i) => i.destination === "linkedin_page_repost" && i.action === "guided")) {
    const repost = await sendPageRepostStep({
      aammdd,
      items: plan.items,
      results,
      registry: baseSendCtx.registry,
      enqueue: workerUrl && workerToken ? (p) => postToWorkerQueue(workerUrl, workerToken, p, 2, "publish-shorts") : null,
      now: new Date(),
      ...(corte ? { corteSlug: corte.slug } : {}),
    });
    if (repost.result) results.push(repost.result);
    plan = { ...plan, items: repost.items };
  }
  // #10915/#14204: Instagram acima do teto vira passo guiado no Chrome; a compressão roda DEPOIS das APIs.
  // #15310: com vídeo próprio do Instagram, o passo do Chrome sobe esse arquivo.
  plan = prepareInstagramChromeStep(
    plan,
    instagramVideo?.file
      ? { aammdd, dir, videoPath: instagramVideo.path, fileSizeBytes: instagramVideo.file.length, durationSeconds: instagramVideo.duration }
      : { aammdd, dir, videoPath, fileSizeBytes: file.length, durationSeconds: duration },
  );
  // #11550: os itens podem ter mudado depois do plano (repost bloqueado, upload do Chrome) — os donos acompanham.
  plan = {
    ...plan,
    owners: assignShortsDestinationOwners(
      plan.items,
      ownersContextAfterPublish({
        aammdd,
        now: new Date(),
        instagramBackend: shortsCfg.instagramBackend,
        corteViaTimer: shortsCfg.corteViaTimer,
        corteTimerDestinations: corteTimerDestinationsFor(shortsCfg),
        writer,
        ...(corte ? { corteSlug: corte.slug } : {}),
        ...(corteOutside ? { corteOutsideDir: corteOutside.dir } : {}),
        ...(editionDirOverride !== undefined ? { editionDirOverride } : {}),
      }),
    ),
  };
  if (corte) {
    syncCorteAgendamentoFailSoft(() =>
      syncCorteAgendamento(
        ROOT, parseCorteSpec(readFileSync(join(dir, CORTE_SPEC_FILE), "utf8"), dir), published.entries,
        plan.owners.filter(o => o.by === "timer-300").map(o => o.destination), new Date(),
      ),
    );
  }
  if (coverRejected.size) {
    const annotated = withCoverRejectedWarnings(results, coverRejected);
    results.splice(0, results.length, ...annotated);
    for (const r of annotated) if (r.status === "sent" && coverRejected.has(r.destination)) console.error(`[alarme] ${r.destination}: ${coverRejected.get(r.destination)}`);
  }
  const summary = {
    published: results.filter((r) => r.ok && shortsResultEntry(r)?.status === "published").length,
    scheduled: results.filter((r) => r.ok && shortsResultEntry(r)?.status === "scheduled").length,
    failed: results.filter((r) => !r.ok).length,
    /** #10772: envio ambíguo — conferir na rede antes de dizer "publicado". */
    unknown: results.filter((r) => r.ok && shortsResultEntry(r)?.status === "send_unknown").length,
    buffer: results.filter((r) => r.status === "handoff").length,
    pending: plan.items.filter((i) => i.action === "pending_schedule").length,
    skipped: plan.items.filter((i) => i.action.startsWith("skip_") && i.action !== "skip_done").length,
    guided: plan.items.filter((i) => i.action === "guided").length,
  };
  // #17820: inclui os ambíguos de rodadas anteriores, que no plano viram `skip_done`.
  const sendUnknown = unconfirmedShortDestinations(published);
  for (const d of sendUnknown) console.error(`[alarme] ${d}: send_unknown no registro — pode ter saído ou não; conferir na rede e dizer ao editor; NÃO reenviar`);
  console.log(JSON.stringify({ dry_run: false, ...plan, results, summary, ...revokedOut(), send_unknown: sendUnknown, ...corteVideosOut }, null, 2));
  // #11240: pulo por credencial é terminal pra limpeza (decisão do editor). Só a
  // rodada principal grava; as dos timers do 300 só planejam o próprio destino.
  if (writer === "main") {
    try {
      recordCredentialSkips(
        dir,
        aammdd,
        plan.items.map((i) => i.destination),
        credentialSkippedItems(plan.items),
        new Date().toISOString(),
      );
    } catch (e) {
      console.error(`[aviso] não foi possível registrar os destinos pulados por credencial: ${(e as Error).message}`);
    }
  }
  cleanup();
  return summary.failed > 0 ? 1 : 0;
}
