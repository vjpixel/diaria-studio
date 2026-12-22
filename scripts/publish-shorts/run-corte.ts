/**
 * Fases do corte avulso no `--publish` (#14327 item 5): a autorização
 * ("pode publicar", #11912) entre as validações que abortam e o 1º envio, e o
 * lock do timer do corte que a rodada manual toma antes de publicar destinos
 * do timer (#12001).
 *
 * Movido de `mainUnlocked` (`run.ts`) sem mudança de comportamento; as
 * condições (`corte`) e a posição de cada chamada seguem lá.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CORTE_SPEC_FILE, CORTE_TIMER_LOCK_FILE, CORTE_TIMER_TASK, corteDestinationVideoR2Key, corteR2Key, parseCorteSpec, type CorteSpec,
} from "../lib/diaria/short-corte.ts";
import { corteContentFingerprintFromBytes, withDestinationVideoHashes } from "../lib/diaria/corte-content.ts";
import { acquireTimerLock, TIMER_LOCK_HEARTBEAT_MS } from "../lib/diaria/timer-lock.ts";
import type { ShortsDestinationOwner, ShortsPlanItem } from "./_shared.ts";
import { corteManualTimerDestinations, registerCorteLockCleanup, corteTimerLockBusyError } from "./run-checks.ts";
import { type CorteAuthorizationRefusal, corteTimerChildRefusal, recordCortePublishAuthorization } from "./corte.ts";
import { corteGuidedSchedulePublishRefusal } from "../lib/diaria/corte-guided-instagram.ts";
import type { ShortPublishedEntry } from "../lib/diaria/short-video.ts";

/**
 * #11912: só o `--publish` confirmado do corte grava o "pode publicar" (e o
 * `--only` usado) no corte.json; o filho do timer (`--require-corte-authorization`)
 * só confere. Devolve `2` (recusa ou gravação falha) ou `null` (segue para o envio).
 */
export function authorizeCortePublish(input: {
  corte: CorteSpec;
  dir: string;
  /** Bytes do vídeo que esta rodada sobe. */
  file: Buffer;
  /** Bytes da capa já lidos (`readShortCover`), os mesmos que sobem. */
  coverBytes: Buffer | null;
  /** #15310: sha256 dos bytes do vídeo próprio de cada destino (`corte.json` → `videos`); `null` = ausente. */
  destinationVideoHashes?: Readonly<Record<string, string | null>>;
  /**
   * #15491: duração (s) do vídeo que o Instagram do corte sobe (o próprio do destino, senão o
   * `video`); `null`/ausente = ilegível. A autorização a grava para o timer do 300 decidir o passo
   * guiado sem o mp4 do Instagram na máquina.
   */
  instagramDurationSeconds?: number | null;
  coverUnreadable: string | undefined;
  requireCorteAuth: boolean;
  /** `--only` como veio (o que a autorização grava). */
  onlyArg: string | undefined;
  onlyList: string[] | null;
  known: ReadonlySet<string>;
  /** #15510: o registro do corte (`published.json`), para a recusa do Reel guiado enxergar o Instagram já registrado. */
  publishedEntries: readonly ShortPublishedEntry[];
}): number | null {
  const { corte, dir } = input;
  // #11912: a impressão digital é dos bytes que esta rodada sobe (o vídeo já lido, a capa do readShortCover).
  const corteContent = corteContentFingerprintFromBytes(input.file, input.coverBytes);
  // #15310: e o vídeo próprio de cada destino, também dos bytes que a rodada sobe.
  Object.assign(corteContent, withDestinationVideoHashes(corteContent, input.destinationVideoHashes));
  if (input.requireCorteAuth) {
    // #11912: o filho do timer só confere (autorização presente, cobre o --only, o mesmo plano com que montou
    // título e gancho, vídeo/capa iguais aos aprovados). A recusa sai em JSON: o timer alarma o motivo certo.
    const specPath = join(dir, CORTE_SPEC_FILE);
    let refusal: { refused: CorteAuthorizationRefusal; reason: string } | null;
    try {
      refusal = corteTimerChildRefusal(parseCorteSpec(readFileSync(specPath, "utf8"), specPath), corte, input.onlyList, corteContent);
    } catch (e) {
      // #11923: falha ao reler o corte.json (EBUSY do Google Drive, JSON pela metade) não é revogação.
      refusal = { refused: "spec-unreadable", reason: `corte.json ilegível nesta rodada: ${(e as Error).message}` };
    }
    if (refusal) {
      console.error(`publish-shorts: --require-corte-authorization: ${refusal.reason} — nada publicado`);
      console.log(JSON.stringify({ dry_run: false, authorization_refused: refusal.refused, reason: refusal.reason }, null, 2));
      return 2;
    }
  } else {
    // #15451/#15445: Reel do Instagram agendado à mão (passo guiado) e esta rodada levaria o Instagram de novo
    // com outro vídeo, ou depois do --cancel: sairia em dobro ou com a versão errada. Recusa antes de gravar.
    const guidedRefusal = corteGuidedSchedulePublishRefusal({
      spec: input.corte,
      destinations: input.onlyList ?? [...input.known],
      instagramVideoSha256: corteContent.videos_sha256?.instagram ?? corteContent.video_sha256,
      entries: input.publishedEntries,
    });
    if (guidedRefusal) {
      console.error(`publish-shorts: ${guidedRefusal} — nada publicado`);
      return 2;
    }
    // #15491: a duração do vídeo do Instagram vai junto da impressão digital aprovada (só na gravação).
    const igDuration = input.instagramDurationSeconds;
    if (typeof igDuration === "number" && Number.isFinite(igDuration) && igDuration > 0) corteContent.instagram_duration_seconds = igDuration;
    try {
      recordCortePublishAuthorization(dir, input.onlyArg, input.known, corteContent, new Date().toISOString(), (l) => console.error(l), input.coverUnreadable);
    } catch (e) {
      console.error(`publish-shorts: ${(e as Error).message}`);
      return 2;
    }
  }
  return null;
}

/** #15477: um objeto do R2 que o timer do corte vai precisar baixar (chave, bytes e os destinos dele). */
export interface CorteTimerR2Upload {
  key: string;
  bytes: Buffer;
  destinations: string[];
}

/**
 * Puro (#15477): os vídeos que o timer do corte (`Diaria-Shorts-Cortes`, no
 * 300) vai baixar do R2 para os destinos que esta rodada deixa com ele (os
 * donos `timer-300` do plano, já com o `--only`). O mp4 não chega ao 300 pelo
 * `data/` e o timer recupera do R2 (`corte-r2-recover.ts`): o `video` comum
 * (`corteR2Key`, que ele confere sempre) e o vídeo próprio de cada destino
 * dele (`corteDestinationVideoR2Key`). Uma entrada por chave; destino sem
 * vídeo próprio cai na chave comum. Sem dono do timer: lista vazia.
 */
export function corteTimerR2Uploads(input: {
  corte: Pick<CorteSpec, "slug" | "videos">;
  owners: readonly Pick<ShortsDestinationOwner, "destination" | "by" | "task">[];
  /** Bytes do `video` comum do corte (os que a rodada aprova). */
  file: Buffer;
  /** #15310: bytes do vídeo próprio de cada destino (`null` = ausente nesta máquina). */
  destinationVideos: ReadonlyMap<string, { file: Buffer | null }>;
}): CorteTimerR2Upload[] {
  const timerDests = input.owners.filter((o) => o.by === "timer-300" && o.task === CORTE_TIMER_TASK).map((o) => o.destination);
  if (!timerDests.length) return [];
  const commonKey = corteR2Key(input.corte.slug, "video");
  const byKey = new Map<string, CorteTimerR2Upload>([[commonKey, { key: commonKey, bytes: input.file, destinations: [] }]]);
  for (const dest of timerDests) {
    const key = corteDestinationVideoR2Key(input.corte, dest);
    const own = input.corte.videos?.[dest] ? input.destinationVideos.get(dest)?.file : undefined;
    // Vídeo próprio ausente: nada a subir; a autorização logo depois recusa o destino
    // (`recordCortePublishAuthorization`, #15310), a única fonte dessa recusa.
    if (key !== commonKey && !own) continue;
    const entry = byKey.get(key) ?? { key, bytes: own ?? input.file, destinations: [] };
    entry.destinations.push(dest);
    byKey.set(key, entry);
  }
  return [...byKey.values()];
}

/**
 * #15477: a rodada manual do corte que deixa destinos com o timer do 300 sobe
 * ao R2, ANTES de gravar o "pode publicar", o vídeo que cada um deles vai
 * buscar. O upload do resto da rodada é preguiçoso (só quando um destino
 * DESTA rodada usa a URL): com só o Facebook manual (vídeo direto na Graph
 * API), nada subia, e o timer alarmava `missing-video` em todos os destinos
 * dele. O filho do timer (`--require-corte-authorization`) não sobe nada.
 * Falha no upload recusa a rodada (`1`, nada publicado, "pode publicar" não
 * gravado); `null` segue.
 */
export async function ensureCorteTimerVideosInR2(input: {
  corte: CorteSpec;
  requireCorteAuth: boolean;
  owners: readonly Pick<ShortsDestinationOwner, "destination" | "by" | "task">[];
  file: Buffer;
  destinationVideos: ReadonlyMap<string, { file: Buffer | null }>;
  /** O upload da rodada (`reuseOrUploadToR2` com memo por chave): devolve a URL pública. */
  upload: (key: string, bytes: Buffer) => Promise<string>;
  log: (line: string) => void;
}): Promise<number | null> {
  if (input.requireCorteAuth) return null;
  for (const u of corteTimerR2Uploads(input)) {
    try {
      await input.upload(u.key, u.bytes);
    } catch (e) {
      input.log(
        `publish-shorts: o vídeo que o timer do corte baixa (${u.key}${u.destinations.length ? `, para ${u.destinations.join(", ")}` : ""}) não subiu ao R2: ` +
        `${(e as Error).message} — nada publicado, "pode publicar" não gravado; o timer do 300 não acharia o mp4 (#15477)`,
      );
      return 1;
    }
    input.log(`[ok] corte "${input.corte.slug}": ${u.key} no R2 para o timer do 300${u.destinations.length ? ` (${u.destinations.join(", ")})` : " (vídeo comum)"} (#15477)`);
  }
  return null;
}

/**
 * #12001: a rodada manual que publica destinos do timer do corte (a última hora antes do teto,
 * #11996) toma o MESMO lock do timer: o timer que passar junto acha o lock e sai sem publicar,
 * e se o timer já está com ele, esses destinos não saem por aqui. Falha ao tomar = recusa
 * (`busy` com o motivo, que o laço dá a cada destino do lock).
 */
export function takeCorteManualLock(
  items: readonly ShortsPlanItem[],
  dir: string,
  corte: CorteSpec | null,
  requireCorteAuth: boolean,
  timerDestinations?: readonly string[],
): { dests: string[]; busy: string | null; release: () => void } {
  const dests = corteManualTimerDestinations(items, corte ? { timerRun: requireCorteAuth } : null, timerDestinations);
  let busy: string | null = null;
  let release = () => {};
  if (corte && dests.length) {
    let rel: (() => void) | null = null;
    try {
      rel = acquireTimerLock(join(dir, CORTE_TIMER_LOCK_FILE), Date.now(), { heartbeatMs: TIMER_LOCK_HEARTBEAT_MS }); // #12005: rodada sem teto renova o lock
    } catch (e) {
      busy = `lock do timer do corte não tomado (${(e as Error).message}): nada enviado neste destino para não duplicar o post com o timer (#12001)`;
    }
    if (rel) {
      release = registerCorteLockCleanup(rel);
    } else if (!busy) {
      busy = corteTimerLockBusyError(corte.slug);
    }
  }
  return { dests, busy, release };
}
