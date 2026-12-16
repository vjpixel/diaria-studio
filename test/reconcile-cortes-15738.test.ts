import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bufferVideoObservation, corteVideoRegistryPaths, reconcileVideoFile } from "../scripts/reconcile-published-videos.ts";
import { parseShortsPublishedFile } from "../scripts/lib/diaria/short-video.ts";
const now = new Date("2026-12-15T22:00:00Z");
const due = "2026-12-14T15:00:00Z";
test("#15738 overdue cut: Buffer/TikTok + Facebook published, missing failed + alarm", async () => {
  const root = mkdtempSync(join(tmpdir(), "cut-reconcile-"));
  const dir = join(root, "cortes", "quiz-e-dica-3-v3", "_internal");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "06-shorts-published.json");
  const entries = [
    { destination: "tiktok", id: "buffer:abc" },
    { destination: "facebook:diaria", id: "123" },
    { destination: "facebook:outra", id: "456" },
    { destination: "tiktok", id: "buffer:inconclusive" },
    { destination: "tiktok", id: "buffer:future", scheduled_at: "2026-12-16T15:00:00Z" },
    { destination: "tiktok", id: "buffer:cancelled", cancelled_at: due },
  ].map(e => ({ status: "scheduled", scheduled_at: due, ...e }));
  writeFileSync(path, JSON.stringify({ aammdd: "261214", entries, metadata: "keep" }));
  const alarms: string[] = [];
  const original = console.error;
  console.error = (message: string) => alarms.push(message);
  try {
    assert.deepEqual(corteVideoRegistryPaths(root), [path]);
    const queried: string[] = [];
    assert.equal(await reconcileVideoFile(path, async e => {
      queried.push(e.id);
      if (e.id === "buffer:abc") return bufferVideoObservation({ status: "sent", externalLink: "https://www.tiktok.com/@diar.ia.br/video/1", sentAt: due });
      if (e.id === "123") return { published: true, url: "https://www.facebook.com/reel/123" };
      if (e.id === "456") return { published: false };
      return bufferVideoObservation({ queryError: "HTTP 401" });
    }, now, false, true), 3);
    assert.deepEqual(queried, ["buffer:abc", "123", "456", "buffer:inconclusive"]);
    const result = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(result.entries[0].status, "published");
    assert.equal(result.entries[0].url, "https://www.tiktok.com/@diar.ia.br/video/1");
    assert.equal(result.entries[0].published_at, due);
    assert.equal(result.entries[1].status, "published");
    assert.equal(result.entries[1].url, "https://www.facebook.com/reel/123");
    assert.equal(result.entries[2].status, "failed");
    assert.equal(parseShortsPublishedFile(JSON.stringify(result), "261214", path, { corte: true }).entries[2].status, "failed");
    assert.equal(result.entries[2].failure_reason, "video_not_public_after_schedule");
    assert.deepEqual(result.entries.slice(3), entries.slice(3));
    assert.equal(result.metadata, "keep");
    assert.equal(alarms.length, 1);
    assert.match(alarms[0], /456.*video_not_public_after_schedule/);
  } finally {
    console.error = original;
    rmSync(root, { recursive: true, force: true });
  }
});
test("Buffer inconclusive reads and sent without URL never prove absence", () => {
  assert.equal(bufferVideoObservation({ status: "sent" }), null);
  assert.equal(bufferVideoObservation({ queryError: "Post not found" }), null);
  assert.equal(bufferVideoObservation({}), null);
  assert.deepEqual(bufferVideoObservation({ status: "error", error: { message: "rejected" } }), { published: false, failureReason: "rejected" });
  assert.equal(bufferVideoObservation({ status: "sending", externalLink: "https://www.tiktok.com/@diar.ia.br/video/1" })?.published, true);
});
