/** #16582 — LinkedIn: o carrossel só sai da fila com cancelamento confirmado pelo Worker. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmLinkedInVideo, linkedinEntryToSwap } from "../scripts/linkedin-video-guiado.ts";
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

test("cancelamento recusado pelo Worker (409): registro intacto", async (t) => {
  const s = store(t);
  const r = await confirmLinkedInVideo({ publishedPath: s.path, destaque: "d2", cancel: async (k) => classifyConditionalCancel(k, 409, '{"reason":"already_fired"}') });
  assert.equal(r.ok, false);
  assert.deepEqual(s.first(), entry);
});

test("cancelamento confirmado: registro vira vídeo, sem key, e não troca duas vezes", async (t) => {
  const s = store(t);
  const body = JSON.stringify({ deleted: true, conditional: true, do_alarm_cancelled: true, kv_deleted: true });
  const run = () => confirmLinkedInVideo({ publishedPath: s.path, destaque: "d2", cancel: async (k) => classifyConditionalCancel(k, 200, body) });
  assert.equal((await run()).ok, true);
  assert.equal(s.first().carousel_format, "video");
  assert.equal(s.first().worker_queue_key, undefined);
  await assert.rejects(run(), /já trocado/);
});

test("em cima da hora não começa a troca, mas a confirmação ainda tenta cancelar", async (t) => {
  assert.throws(() => linkedinEntryToSwap([entry], "d2", new Date("2099-12-29T11:50:00-03:00")), /menos de 15 min/);
  const s = store(t);
  writeFileSync(s.path, JSON.stringify({ posts: [{ ...entry, scheduled_at: "2020-01-01T12:00:00-03:00" }] }));
  let tried = 0;
  const r = await confirmLinkedInVideo({ publishedPath: s.path, destaque: "d2", cancel: async (k) => (tried++, classifyConditionalCancel(k, 409, "{}")) });
  assert.equal(tried, 1);
  assert.equal(r.ok, false);
});
