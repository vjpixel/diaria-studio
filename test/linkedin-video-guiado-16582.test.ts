/** #16582 — LinkedIn: o carrossel só sai da fila com cancelamento confirmado pelo Worker. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmLinkedInVideo, linkedinEntryToSwap } from "../scripts/linkedin-video-guiado.ts";
import { analyzePrevSocial } from "../scripts/lib/prev-social-status.ts";
import { classifyConditionalCancel } from "../scripts/lib/worker-queue-client.ts";
import type { PostEntry } from "../scripts/lib/social-published-store.ts";

const entry: PostEntry = {
  platform: "linkedin", destaque: "d2", status: "scheduled", url: null,
  scheduled_at: "2099-12-29T12:00:00-03:00", worker_queue_key: "queue:x", carousel_format: "atual",
};

function store(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "li-16582-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "06-social-published.json");
  writeFileSync(path, JSON.stringify({ posts: [entry] }));
  return { path, first: () => (JSON.parse(readFileSync(path, "utf8")) as { posts: PostEntry[] }).posts[0] };
}

const cancelled = JSON.stringify({ deleted: true, conditional: true, do_alarm_cancelled: true, kv_deleted: true });
/** Cancelamento com a resposta `status`/`body` e a fila/registro de disparo do Worker simulados. */
function swap(path: string, status: number, body: string, worker: { fired?: string[] | null; queued?: { cancelled?: boolean } | "absent" | null; now?: Date } = {}) {
  return confirmLinkedInVideo({
    publishedPath: path,
    destaque: "d2",
    cancel: async (k) => classifyConditionalCancel(k, status, body),
    firedStatuses: async () => (worker.fired === undefined ? [] : worker.fired),
    queueEntry: async () => (worker.queued === undefined ? "absent" : worker.queued),
    ...(worker.now && { now: worker.now }),
  });
}

test("cancelamento confirmado: registro vira vídeo, sem key, e não troca duas vezes", async (t) => {
  const s = store(t);
  assert.equal((await swap(s.path, 200, cancelled)).action, "registrado");
  assert.equal(s.first().carousel_format, "video");
  assert.equal(s.first().worker_queue_key, undefined);
  await assert.rejects(swap(s.path, 200, cancelled), /já trocado/);
});

test("already_fired manda apagar o vídeo, sem consultar mais nada", async (t) => {
  const s = store(t);
  assert.equal((await swap(s.path, 409, '{"reason":"already_fired"}', { fired: null })).action, "apagar_video");
  assert.deepEqual(s.first(), entry);
});

test("rodada repetida (404): fora da fila, sem disparo e antes do horário = cancelado", async (t) => {
  const s = store(t);
  assert.equal((await swap(s.path, 404, "{}")).action, "registrado");
  assert.equal(s.first().carousel_format, "video");
});

test("resposta perdida: a fila e o registro de disparo decidem; sem prova, não apaga", async (t) => {
  const s = store(t);
  const cases: Array<[Parameters<typeof swap>[3], string]> = [
    [{ fired: ["fired"] }, "apagar_video"],
    [{ fired: ["send_unknown"] }, "conferir_pagina"],
    [{ fired: null }, "conferir_pagina"],
    [{ queued: null }, "conferir_pagina"],
    [{ queued: {} }, "rodar_de_novo"],
    [{ now: new Date("2100-01-01T00:00:00Z") }, "conferir_pagina"],
  ];
  for (const [worker, action] of cases) assert.equal((await swap(s.path, 502, "{}", worker)).action, action, JSON.stringify(worker));
  assert.deepEqual(s.first(), entry);
  assert.equal((await swap(s.path, 502, "{}", { queued: { cancelled: true } })).action, "registrado");
});

test("em cima da hora não começa a troca, mas a confirmação ainda tenta cancelar", async (t) => {
  assert.throws(() => linkedinEntryToSwap([entry], "d2", new Date("2099-12-29T11:50:00-03:00")), /menos de 15 min/);
  const s = store(t);
  writeFileSync(s.path, JSON.stringify({ posts: [{ ...entry, scheduled_at: "2020-01-01T12:00:00-03:00" }] }));
  assert.equal((await swap(s.path, 200, cancelled)).action, "registrado");
});

test("entry trocada não vira alarme de agendado vencido", () => {
  const { worker_queue_key: _k, ...rest } = entry;
  const report = analyzePrevSocial([{ ...rest, route: "linkedin_guiado", scheduled_at: "2020-01-01T12:00:00-03:00" }], new Date());
  assert.deepEqual(report.findings, []);
});
