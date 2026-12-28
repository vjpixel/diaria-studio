/**
 * edition-destaque-reschedule.ts (#15225) — muda o horário de um destaque já
 * agendado: fila do Worker (LinkedIn, inclusive documento PDF, Instagram,
 * Threads) e post agendado do Facebook.
 *
 * Invariante (#6702): o agendamento antigo só é removido depois de o novo
 * estar confirmado. Na fila do Worker, se a remoção do antigo não for
 * confirmada e não houver prova de que ele foi cancelado sem disparar
 * (tombstone), o novo é desfeito (#15275): publicar duas vezes é pior que
 * reagendar à mão. No Facebook, em estado ambíguo nada é apagado.
 *
 * O payload do novo enqueue é a PRÓPRIA entry lida do `GET /list` (preserva
 * `document_url`, `webhook_target`, `first_comment` etc.). Posts recebem uma
 * `idempotency_key` NOVA: com a original o Worker apagaria a entry antiga
 * antes de gravar a nova (#10992). Comentários mantêm a original (re-rodar
 * `link-video-d1.ts` não pode criar um 2º comentário); nesse caminho a ordem
 * é a do Worker, e uma falha é conferida na fila e reportada com o payload.
 */

import type { FacebookPostPresence } from "./facebook-publish-retry.ts";
import type { PostEntry } from "./social-published-store.ts";
import { resolvePostPage, resolveSubtype } from "./social-published-store.ts";
import type { ConditionalCancelResult, WorkerQueuePayload } from "./worker-queue-client.ts";

/** Margem mínima até o disparo (antigo e novo). O Facebook exige ≥10 min. */
export const MIN_LEAD_MS = 15 * 60 * 1000;

const WORKER_PLATFORMS = ["linkedin", "instagram", "threads"];
/** Agendados no Buffer: este módulo não os move, só atualiza o registro. */
const BUFFER_PLATFORMS = ["twitter", "tiktok"];

export type QueueListItem = Record<string, unknown> & { key: string };

export interface RescheduleDeps {
  listQueue: () => Promise<QueueListItem[]>;
  enqueue: (payload: WorkerQueuePayload) => Promise<{ key: string }>;
  cancel: (key: string) => Promise<ConditionalCancelResult>;
  fbMessage: (page: string, postId: string) => Promise<string>;
  /** Mídia do post a recriar, decidida pelo registro original (#16582). Lança se o formato não puder ser repetido. */
  fbMedia: (entry: PostEntry) => FbRepostMedia;
  fbPublish: (page: string, destaque: string, message: string, at: string, media: FbRepostMedia) => Promise<FbPublishResult>;
  /** #16582: lança se o vídeo não está agendado com folga. Só lê. */
  fbCheckVideo: (page: string, videoId: string) => Promise<void>;
  /** #16582: vídeo muda de horário no próprio nó; lança se não confirmar. */
  fbRescheduleVideo: (page: string, videoId: string, at: string) => Promise<void>;
  /** #16470: `absent` só com a ausência provada (`lookupFacebookPostPresence`). */
  fbPresence: (page: string, postId: string, scheduledAt: string) => Promise<FacebookPostPresence>;
  /** Lança quando o apagamento não é confirmado. */
  fbDelete: (page: string, postId: string, scheduledAt: string) => Promise<unknown>;
  /** Regrava UMA entry do registro (identidade: platform/destaque/subtype/page). */
  record: (entry: PostEntry) => void;
  now: () => Date;
  log: (line: string) => void;
}

export type FbRepostMedia = { format: "carousel"; urls: string[] } | { format: "photo" } | { format: "video" };

export type FbPublishResult =
  | { kind: "created"; id: string; url: string }
  | { kind: "failed"; reason: string }
  | { kind: "send_unknown"; reason: string };

export interface Move {
  entry: PostEntry;
  newAt: string;
}

/** Mesmos intervalos do publish-linkedin. */
const DEFAULT_GAP_MIN: Record<string, number> = { comment_diaria: 3, comment_pixel: 8 };

const isMainOf = (main: PostEntry, p: PostEntry): boolean =>
  main.platform === p.platform && resolveSubtype(main) === "main" && resolvePostPage(main) === resolvePostPage(p);

/** ISO em BRT (`-03:00`) para um epoch ms. */
export function toBrtIso(ms: number): string {
  return `${new Date(ms - 3 * 3600_000).toISOString().slice(0, 19)}-03:00`;
}

const label = (p: PostEntry): string =>
  `${p.platform}${p.platform === "facebook" ? `:${resolvePostPage(p)}` : ""}/${p.destaque}/${resolveSubtype(p)}`;

/**
 * Pure: o que mover. `main` vai para `at` (HH:MM BRT, no dia em que já estava);
 * comentários/post_pixel andam o mesmo delta do `main` da plataforma.
 * Lança antes de qualquer escrita se algo não puder ser movido com segurança.
 */
export function planDestaqueReschedule(
  posts: readonly PostEntry[],
  destaque: string,
  at: string,
  now: Date,
): { moves: Move[]; manual: PostEntry[]; linkedinParentAt: string | null } {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new Error(`--at inválido: ${at} (esperado HH:MM)`);
  const mine = posts.filter((p) => p.destaque === destaque);
  for (const p of mine) {
    if (["published", "send_unknown", "cancelling"].includes(p.status)) {
      throw new Error(`${label(p)} está "${p.status}" — conferir à mão antes de reagendar. Nada foi alterado.`);
    }
  }
  const scheduled = mine.filter((p) => p.status === "scheduled");
  const targetFor = (scheduledAt: string): number =>
    Date.parse(`${toBrtIso(Date.parse(scheduledAt)).slice(0, 10)}T${at}:00-03:00`);

  const moves: Move[] = [];
  const manual: PostEntry[] = [];
  for (const p of scheduled) {
    const oldMs = Date.parse(p.scheduled_at ?? "");
    if (Number.isNaN(oldMs)) throw new Error(`${label(p)} sem scheduled_at legível.`);
    // #16582: o Short do destaque (`youtube`) também se move à mão, no Studio.
    if (BUFFER_PLATFORMS.includes(p.platform) || p.platform === "youtube" || p.route === "linkedin_guiado") {
      manual.push(p);
      continue;
    }
    let newMs = targetFor(p.scheduled_at as string);
    if (resolveSubtype(p) !== "main") {
      const main = scheduled.find((m) => isMainOf(m, p));
      if (!main?.scheduled_at) throw new Error(`${label(p)} sem o post principal agendado — mover à mão.`);
      // Intervalo até o main; se o main já foi movido (rodada anterior parou no
      // meio), o intervalo fica fora da faixa e vale o do publish-linkedin.
      let gap = oldMs - Date.parse(main.scheduled_at);
      if (gap < 0 || gap > 3600_000) {
        const fallback = DEFAULT_GAP_MIN[resolveSubtype(p)];
        if (!fallback) throw new Error(`${label(p)} com intervalo inesperado até o post principal — mover à mão.`);
        gap = fallback * 60_000;
      }
      newMs = targetFor(main.scheduled_at) + gap;
    }
    if (newMs === oldMs) continue;
    if (p.platform === "facebook") {
      if (typeof p.fb_post_id !== "string" || !p.fb_post_id) throw new Error(`${label(p)} sem fb_post_id.`);
    } else if (!WORKER_PLATFORMS.includes(p.platform) || typeof p.worker_queue_key !== "string") {
      throw new Error(`${label(p)} sem worker_queue_key/caminho de reagendamento.`);
    }
    if (oldMs - now.getTime() < MIN_LEAD_MS) throw new Error(`${label(p)} já disparou ou dispara em menos de 15 min.`);
    if (newMs - now.getTime() < MIN_LEAD_MS) throw new Error(`--at ${at} está no passado ou a menos de 15 min (${label(p)}).`);
    moves.push({ entry: p, newAt: toBrtIso(newMs) });
  }
  const li = scheduled.find((p) => p.platform === "linkedin" && resolveSubtype(p) === "main");
  const linkedinParentAt = li?.scheduled_at ? toBrtIso(targetFor(li.scheduled_at)) : null;
  return { moves, manual, linkedinParentAt };
}

function assertStillSafe(m: Move, now: Date): void {
  for (const at of [m.entry.scheduled_at as string, m.newAt]) {
    if (Date.parse(at) - now.getTime() < MIN_LEAD_MS) {
      throw new Error(`${label(m.entry)}: margem até ${at} venceu durante a execução.`);
    }
  }
}

/** O `GET /list` devolve tombstones (`cancelled: true`): contam como ausentes. */
const isLive = (i: QueueListItem): boolean => i.cancelled !== true;

/**
 * Estado do antigo depois de um cancel sem `cancelled` (#15275). Só
 * `cancelled_without_firing` (tombstone no /list) autoriza manter o novo.
 */
async function describeOldAfterRefusedCancel(
  res: ConditionalCancelResult,
  oldKey: string,
  deps: RescheduleDeps,
): Promise<string> {
  if (res.outcome === "refused") {
    return `recusado pelo Worker (${res.reason}): já disparou, está disparando ou terminou ambíguo`;
  }
  let item: QueueListItem | undefined;
  try {
    item = (await deps.listQueue()).find((i) => i.key === oldKey);
  } catch (e) {
    return `em estado desconhecido (/list falhou: ${(e as Error).message})`;
  }
  if (!item) return "fora da fila sem tombstone (pode ter disparado)";
  return isLive(item) ? "segue na fila" : "cancelled_without_firing";
}

async function moveWorker(m: Move, queued: QueueListItem, parentAt: string | undefined, deps: RescheduleDeps): Promise<void> {
  const oldKey = queued.key;
  const { key: _k, created_at: _c, retry_count: _r, cancelled: _x, ...rest } = queued;
  const payload = {
    ...rest,
    scheduled_at: m.newAt,
    ...(rest.parent_scheduled_at !== undefined && parentAt !== undefined && { parent_scheduled_at: parentAt }),
    // Chave determinística: o retry do enqueue nunca cria uma 2ª entry.
    idempotency_key:
      rest.action === "comment" && rest.idempotency_key
        ? rest.idempotency_key
        : `rs:${oldKey.split(":").pop()}:${Date.parse(m.newAt)}`,
  } as unknown as WorkerQueuePayload;

  assertStillSafe(m, deps.now());
  let newKey: string;
  try {
    ({ key: newKey } = await deps.enqueue(payload));
  } catch (e) {
    throw new Error(
      `${label(m.entry)}: enqueue falhou (${(e as Error).message}). Confira no GET /list se ${oldKey} segue na fila ` +
        `e se há uma entry nova; payload para re-enfileirar à mão: ${JSON.stringify(payload)}`,
    );
  }

  const res = await deps.cancel(oldKey);
  // Comentário reusa a chave, então o próprio Worker remove o antigo: `not_found` é o esperado.
  // Em post, `not_found` é ambíguo (ver worker-queue-client.ts) e vale o que o /list disser.
  const removed = res.outcome === "cancelled" || (res.outcome === "not_found" && rest.action === "comment");
  if (!removed) {
    // #15275: o novo só fica se o antigo comprovadamente NÃO disparou, e a única
    // prova disso é o tombstone (`cancelled: true`) no /list. `refused` quer dizer
    // que o DO já disparou, está disparando ou terminou ambíguo; entry ausente é o
    // que o cron deixa depois de disparar (fire.ts apaga o KV). Nos dois casos,
    // e quando o /list falha, manter o novo pode publicar o mesmo post duas vezes.
    const oldState = await describeOldAfterRefusedCancel(res, oldKey, deps);
    if (oldState !== "cancelled_without_firing") {
      const undo = await deps.cancel(newKey);
      if (undo.outcome !== "cancelled") {
        // `send_unknown` no registro barra a re-execução (planDestaqueReschedule).
        const reason =
          `cancel do antigo sem confirmação (${res.outcome}; antigo ${oldState}) e o novo (${newKey}) ` +
          `NÃO foi desfeito (${undo.outcome}); conferir a fila e remover uma das entries à mão (antiga: ${oldKey}).`;
        deps.record({ ...m.entry, status: "send_unknown", reason });
        throw new Error(`ATENÇÃO ${label(m.entry)}: ${reason}`);
      }
      throw new Error(
        `${label(m.entry)}: não deu pra confirmar a remoção do agendamento antigo (${res.outcome}; antigo ${oldState}). ` +
          `O novo foi desfeito para não publicar duas vezes. Conferir à mão se o antigo (${oldKey}) saiu ou segue ` +
          `na fila; se não saiu nem está na fila, reagendar à mão.`,
      );
    }
  }
  deps.record({ ...m.entry, scheduled_at: m.newAt, worker_queue_key: newKey });
}

async function moveFacebook(m: Move, message: string, media: FbRepostMedia, deps: RescheduleDeps): Promise<void> {
  const page = resolvePostPage(m.entry);
  const oldId = m.entry.fb_post_id as string;
  assertStillSafe(m, deps.now());
  if (media.format === "video") {
    await deps.fbRescheduleVideo(page, oldId, m.newAt);
    deps.record({ ...m.entry, scheduled_at: m.newAt });
    return;
  }
  const created = await deps.fbPublish(page, m.entry.destaque, message, m.newAt, media);
  if (created.kind === "failed") {
    throw new Error(`${label(m.entry)}: novo post não criado (${created.reason}). O antigo segue agendado.`);
  }
  // `send_unknown` no registro barra a re-execução, que criaria mais um post.
  const hold = (reason: string): Error => {
    deps.record({ ...m.entry, status: "send_unknown", reason });
    return new Error(`ATENÇÃO ${label(m.entry)}: ${reason}`);
  };
  if (created.kind === "send_unknown") {
    throw hold(`envio do novo post sem confirmação (${created.reason}); conferir a página: antigo ${oldId}, e pode haver outro em ${m.newAt}.`);
  }
  const done = (): void => deps.record({ ...m.entry, scheduled_at: m.newAt, fb_post_id: created.id, url: created.url });
  const oldAt = m.entry.scheduled_at as string;
  let why: string;
  try {
    assertStillSafe(m, deps.now());
    await deps.fbDelete(page, oldId, oldAt);
    return done();
  } catch (e) {
    why = (e as Error).message;
  }
  const both = `conferir: antigo ${oldId}, novo ${created.id}.`;
  try {
    const presence = await deps.fbPresence(page, oldId, oldAt);
    if (presence.status === "absent") return done(); // o DELETE passou, a resposta é que se perdeu
    // #16470: sem saber se o antigo existe, nada é apagado nem republicado.
    if (presence.status === "inconclusive") {
      throw new Error(`consulta do antigo inconclusiva (${presence.error})`);
    }
    await deps.fbDelete(page, created.id, m.newAt);
  } catch (e) {
    throw hold(`falha ao remover o antigo (${why}) e ao desfazer o novo (${(e as Error).message}); ${both}`);
  }
  throw new Error(`${label(m.entry)}: não deu pra remover o antigo (${why}). O novo foi desfeito.`);
}

export interface VideoCommentTarget {
  /** `d1-video-comment-{AAMMDD}-` (`d1VideoCommentIdempotencyKey`). */
  keyPrefix: string;
  parentAt: string;
}

/** Comentário do link do vídeo no D1: vive só na fila, não no registro. */
async function moveVideoComment(target: VideoCommentTarget, deps: RescheduleDeps): Promise<void> {
  const item = (await deps.listQueue()).find(
    (i) => isLive(i) && String(i.idempotency_key ?? "").startsWith(target.keyPrefix),
  );
  if (!item) return;
  const parentMs = Date.parse(target.parentAt);
  const oldParentMs = Date.parse(String(item.parent_scheduled_at));
  if (Number.isNaN(oldParentMs) || oldParentMs === parentMs) return;
  const oldAt = String(item.scheduled_at);
  const gap = Date.parse(oldAt) - oldParentMs;
  const newAt = toBrtIso(parentMs + (gap > 0 && gap <= 3600_000 ? gap : 5 * 60_000));
  const entry: PostEntry = { platform: "linkedin", destaque: "d1", subtype: "comment_diaria", status: "scheduled", scheduled_at: oldAt, url: null };
  await moveWorker({ entry, newAt }, item, target.parentAt, { ...deps, record: () => {} });
  deps.log(`OK comentário do vídeo no D1: ${oldAt} => ${newAt}`);
}

/** Executa o plano; para na primeira falha. Re-rodar pula o que já foi movido. */
export async function executeDestaqueReschedule(
  moves: readonly Move[],
  deps: RescheduleDeps,
  videoComment?: VideoCommentTarget,
): Promise<void> {
  const queue = moves.some((m) => m.entry.platform !== "facebook") ? await deps.listQueue() : [];
  const queued = new Map<Move, QueueListItem>();
  // Preflight: tudo precisa estar na fila antes da 1ª escrita.
  for (const m of moves) {
    if (m.entry.platform === "facebook") continue;
    const item = queue.find((i) => i.key === m.entry.worker_queue_key);
    if (!item || !isLive(item)) {
      throw new Error(`${label(m.entry)}: key ${String(m.entry.worker_queue_key)} não está na fila (já disparou ou foi cancelada?). Nada foi alterado.`);
    }
    queued.set(m, item);
  }
  // #16600: a legenda do Facebook também é lida antes, para uma leitura que
  // falhe não deixar o destaque com os outros canais já movidos.
  // #16582: o mesmo vale para a mídia (carrossel ilustrado sem manifesto).
  const messages = new Map<Move, string>();
  const media = new Map<Move, FbRepostMedia>();
  for (const m of moves) {
    if (m.entry.platform !== "facebook") continue;
    try {
      media.set(m, deps.fbMedia(m.entry));
      // #16582: vídeo não tem repost nem legenda; o que se lê antes é o próprio nó.
      if (media.get(m)?.format === "video") {
        await deps.fbCheckVideo(resolvePostPage(m.entry), m.entry.fb_post_id as string);
        continue;
      }
      messages.set(m, await deps.fbMessage(resolvePostPage(m.entry), m.entry.fb_post_id as string));
    } catch (e) {
      throw new Error(`${label(m.entry)}: ${(e as Error).message} Nada foi alterado.`);
    }
  }
  for (const m of moves) {
    const item = queued.get(m);
    const parent = moves.find((o) => isMainOf(o.entry, m.entry));
    if (item) await moveWorker(m, item, parent?.newAt, deps);
    else await moveFacebook(m, messages.get(m) as string, media.get(m) as FbRepostMedia, deps);
    deps.log(`OK ${label(m.entry)}: ${m.entry.scheduled_at} => ${m.newAt}`);
  }
  if (videoComment) await moveVideoComment(videoComment, deps);
}
