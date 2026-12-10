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
 * `document_url`, `webhook_target`, `first_comment` etc.). Com
 * `idempotency_key`, o Worker substitui a entry antiga sozinho (#10992).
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
  fbPublish: (page: string, destaque: string, message: string, at: string) => Promise<{ id: string; url: string }>;
  fbDelete: (page: string, postId: string) => Promise<unknown>;
  /** Regrava UMA entry do registro (identidade: platform/destaque/subtype/page). */
  record: (entry: PostEntry) => void;
  now: () => Date;
  log: (line: string) => void;
}

export interface Move {
  entry: PostEntry;
  newAt: string;
}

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
): { moves: Move[]; manual: PostEntry[] } {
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
      const main = scheduled.find((m) => m.platform === p.platform && resolveSubtype(m) === "main");
      if (!main?.scheduled_at) throw new Error(`${label(p)} sem o post principal agendado — mover à mão.`);
      newMs = oldMs + targetFor(main.scheduled_at) - Date.parse(main.scheduled_at);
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
  return { moves, manual };
}

function assertStillSafe(m: Move, now: Date): void {
  if (Date.parse(m.entry.scheduled_at as string) - now.getTime() < MIN_LEAD_MS) {
    throw new Error(`${label(m.entry)}: margem até o disparo antigo venceu durante a execução.`);
  }
}

async function moveWorker(m: Move, queued: QueueListItem, parentAt: string | undefined, deps: RescheduleDeps): Promise<void> {
  const oldKey = queued.key;
  const { key: _k, created_at: _c, retry_count: _r, cancelled: _x, ...rest } = queued;
  const payload = {
    ...rest,
    scheduled_at: m.newAt,
    ...(rest.parent_scheduled_at !== undefined && parentAt !== undefined && { parent_scheduled_at: parentAt }),
    // Chave determinística: o retry do enqueue nunca cria uma 2ª entry.
    idempotency_key: rest.idempotency_key ?? `rs:${oldKey.split(":").pop()}:${Date.parse(m.newAt)}`,
  } as unknown as WorkerQueuePayload;

  assertStillSafe(m, deps.now());
  const { key: newKey } = await deps.enqueue(payload);

  const res = await deps.cancel(oldKey);
  // `not_found` com o horário antigo ainda no futuro = removida (pelo Worker), não disparada.
  if (res.outcome !== "cancelled" && res.outcome !== "not_found") {
    // Só desfaz o novo se o antigo comprovadamente segue vivo (listQueue lança se não der pra saber).
    const alive = (await deps.listQueue()).some((i) => i.key === oldKey);
    if (alive) {
      const undo = await deps.cancel(newKey);
      throw new Error(
        `${label(m.entry)}: não deu pra remover o agendamento antigo (${res.outcome}). ` +
          (undo.outcome === "cancelled"
            ? "O novo foi desfeito; nada mudou."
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
  try {
    assertStillSafe(m, deps.now());
    await deps.fbDelete(page, oldId);
  } catch (e) {
    const why = (e as Error).message;
    try {
      await deps.fbDelete(page, created.id);
    } catch (undoErr) {
      throw new Error(
        `ATENÇÃO ${label(m.entry)}: falha ao remover o antigo (${why}) e ao desfazer o novo (${(undoErr as Error).message}). ` +
          `Conferir a página: antigo ${oldId}, novo ${created.id}.`,
      );
    }
    throw new Error(`${label(m.entry)}: não deu pra remover o antigo (${why}). O novo foi desfeito.`);
  }
  deps.record({ ...m.entry, scheduled_at: m.newAt, fb_post_id: created.id, url: created.url });
}

/** Executa o plano; para na primeira falha. Re-rodar pula o que já foi movido. */
export async function executeDestaqueReschedule(moves: readonly Move[], deps: RescheduleDeps): Promise<void> {
  const queue = moves.some((m) => m.entry.platform !== "facebook") ? await deps.listQueue() : [];
  const queued = new Map<Move, QueueListItem>();
  // Preflight: tudo precisa estar na fila antes da 1ª escrita.
  for (const m of moves) {
    if (m.entry.platform === "facebook") continue;
    const item = queue.find((i) => i.key === m.entry.worker_queue_key);
    if (!item) {
      throw new Error(`${label(m.entry)}: key ${String(m.entry.worker_queue_key)} não está na fila (já disparou?). Nada foi alterado.`);
    }
    queued.set(m, item);
  }
  for (const m of moves) {
    const item = queued.get(m);
    const parent = moves.find((o) => o.entry.platform === m.entry.platform && resolveSubtype(o.entry) === "main");
    if (item) await moveWorker(m, item, parent?.newAt, deps);
    else await moveFacebook(m, deps);
    deps.log(`OK ${label(m.entry)}: ${m.entry.scheduled_at} => ${m.newAt}`);
  }
}
