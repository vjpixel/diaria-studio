/**
 * edition-destaque-reschedule.ts (#15225) — muda o horário de um destaque já
 * agendado: fila do Worker (LinkedIn, inclusive documento PDF, Instagram,
 * Threads) e post agendado do Facebook.
 *
 * Invariante (#6702): o agendamento antigo só é removido depois de o novo
 * estar confirmado. Se a remoção do antigo falhar com ele comprovadamente
 * vivo, o novo é desfeito. Em estado ambíguo nada é apagado.
 *
 * O payload do novo enqueue é a PRÓPRIA entry lida do `GET /list` (preserva
 * `document_url`, `webhook_target`, `first_comment` etc.). Posts recebem uma
 * `idempotency_key` NOVA: com a original o Worker apagaria a entry antiga
 * antes de gravar a nova (#10992). Comentários mantêm a original (re-rodar
 * `link-video-d1.ts` não pode criar um 2º comentário); nesse caminho a ordem
 * é a do Worker, e uma falha é conferida na fila e reportada com o payload.
 */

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
  fbPublish: (page: string, destaque: string, message: string, at: string) => Promise<FbPublishResult>;
  /** `false` só quando a Graph API confirma que o post não existe; lança se não der pra saber. */
  fbExists: (page: string, postId: string) => Promise<boolean>;
  fbDelete: (page: string, postId: string) => Promise<unknown>;
  /** Regrava UMA entry do registro (identidade: platform/destaque/subtype/page). */
  record: (entry: PostEntry) => void;
  now: () => Date;
  log: (line: string) => void;
}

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
    if (BUFFER_PLATFORMS.includes(p.platform)) {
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
    // Só desfaz o novo se o antigo comprovadamente segue vivo (listQueue lança se não der pra saber).
    let alive: boolean;
    try {
      alive = (await deps.listQueue()).some((i) => i.key === oldKey && isLive(i));
    } catch (e) {
      throw new Error(
        `ATENÇÃO ${label(m.entry)}: cancel do antigo sem confirmação (${res.outcome}) e /list falhou (${(e as Error).message}). ` +
          `Podem existir 2 entries: antiga ${oldKey}, nova ${newKey}.`,
      );
    }
    if (alive) {
      const undo = await deps.cancel(newKey);
      throw new Error(
        `${label(m.entry)}: não deu pra remover o agendamento antigo (${res.outcome}). ` +
          (undo.outcome === "cancelled"
            ? `O novo foi desfeito; confira no GET /list se o antigo (${oldKey}) segue na fila.`
            : `ATENÇÃO: o novo (${newKey}) NÃO foi desfeito (${undo.outcome}) — há 2 entries, remover uma à mão (antiga: ${oldKey}).`),
      );
    }
  }
  deps.record({ ...m.entry, scheduled_at: m.newAt, worker_queue_key: newKey });
}

async function moveFacebook(m: Move, deps: RescheduleDeps): Promise<void> {
  const page = resolvePostPage(m.entry);
  const oldId = m.entry.fb_post_id as string;
  const message = await deps.fbMessage(page, oldId);
  assertStillSafe(m, deps.now());
  const created = await deps.fbPublish(page, m.entry.destaque, message, m.newAt);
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
  let why: string;
  try {
    assertStillSafe(m, deps.now());
    await deps.fbDelete(page, oldId);
    return done();
  } catch (e) {
    why = (e as Error).message;
  }
  try {
    if (!(await deps.fbExists(page, oldId))) return done(); // o DELETE passou, a resposta é que se perdeu
    await deps.fbDelete(page, created.id);
  } catch (e) {
    throw hold(`falha ao remover o antigo (${why}) e ao desfazer o novo (${(e as Error).message}); conferir: antigo ${oldId}, novo ${created.id}.`);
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
  for (const m of moves) {
    const item = queued.get(m);
    const parent = moves.find((o) => isMainOf(o.entry, m.entry));
    if (item) await moveWorker(m, item, parent?.newAt, deps);
    else await moveFacebook(m, deps);
    deps.log(`OK ${label(m.entry)}: ${m.entry.scheduled_at} => ${m.newAt}`);
  }
  if (videoComment) await moveVideoComment(videoComment, deps);
}
