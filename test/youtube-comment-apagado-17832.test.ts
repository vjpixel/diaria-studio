/**
 * #17832: marcador `sent` antigo é conferido na listagem antes do `already`;
 * comentário sumido avisa e não é reenviado. Rede falsa. Forma do
 * `commentThreads.list` (`items[].id` = id que o insert devolve):
 * https://developers.google.com/youtube/v3/docs/commentThreads
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  YT_COMMENT_LIST_LAG_MARGIN_MS,
  attemptYouTubeComment,
  buildYouTubeCommentJob,
  runYouTubeCommentJob,
  youtubeCommentPublishLock,
  type YouTubeCommentDeps,
} from "../scripts/lib/diaria/youtube-comment.ts";
import { nextCorteYoutubeCommentState, parseCorteYoutubeCommentState } from "../scripts/lib/diaria/corte-youtube-comment.ts";

const VIDEO = "v1AC7xEk8CY";
const CHANNEL = "UCcanal";
const TEXT = "Aula completa: https://exemplo.invalid/aula";
const NOW = new Date("2030-10-15T12:00:00Z");
const CREDS = { clientId: "id", clientSecret: "s", refreshToken: "r", channelId: CHANNEL };
const job = buildYouTubeCommentJob({ videoId: VIDEO, text: TEXT, at: NOW.toISOString(), now: NOW });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const thread = (id: string, text: string) => ({ id, snippet: { topLevelComment: { snippet: { textOriginal: text, authorChannelId: { value: CHANNEL } } } } });
const OLD = YT_COMMENT_LIST_LAG_MARGIN_MS + 60_000;

/** Marcador `sent` gravado `ageMs` antes de NOW; `list` é o corpo (ou status de erro) da listagem. */
async function withSent(ageMs: number, list: object | number, fn: (deps: YouTubeCommentDeps, state: { lists: number; inserts: number }, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "diaria-ytc-gone-"));
  try {
    const guard = youtubeCommentPublishLock(dir)(VIDEO);
    guard.write(TEXT, { state: "sent", commentId: "Ugx-1", at: new Date(NOW.getTime() - ageMs).toISOString() });
    guard.release();
    const state = { lists: 0, inserts: 0 };
    const fetch = (async (url: string, init?: { method?: string }) => {
      const u = String(url);
      if (u.includes("oauth2")) return json({ access_token: "t" });
      if (u.includes("/channels")) return json({ items: [{ id: CHANNEL }] });
      if (u.includes("/videos")) return json({ items: [{ id: VIDEO, status: { privacyStatus: "public" } }] });
      if (init?.method === "POST") {
        state.inserts++;
        return json({ id: "Ugx-2" });
      }
      state.lists++;
      return typeof list === "number" ? json({ error: "x" }, list) : json(list);
    }) as YouTubeCommentDeps["fetch"];
    let t = NOW.getTime();
    await fn({ fetch, now: () => new Date(t), sleep: async (ms) => void (t += ms), lockPublish: youtubeCommentPublishLock(dir, 0) }, state, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#17832 comentário apagado", () => {
  it("marcador antigo e comentário ausente: avisa, não reenvia e continua avisando", () =>
    withSent(OLD, { items: [] }, async (deps, state) => {
      for (let i = 0; i < 2; i++) {
        const r = await runYouTubeCommentJob(deps, CREDS, job);
        assert.equal(r.outcome, "failed");
        assert.equal(r.commentId, "Ugx-1");
        assert.equal(r.attempts, 1);
        assert.equal(r.notice.channel, "urgente");
        assert.equal(r.notice.fingerprint, `${VIDEO}:missing:Ugx-1`);
        assert.match(r.notice.body, /apagado ou oculto/);
      }
      assert.deepEqual(state, { lists: 2, inserts: 0 });
    }));

  it("marcador recente responde `already` sem listar (listagem atrasada)", () =>
    withSent(YT_COMMENT_LIST_LAG_MARGIN_MS - 60_000, { items: [] }, async (deps, state) => {
      assert.deepEqual(await attemptYouTubeComment(deps, CREDS, job), { kind: "already", commentId: "Ugx-1" });
      assert.deepEqual(state, { lists: 0, inserts: 0 });
    }));

  it("marcador antigo com o comentário lá, mesmo de texto editado: `already`", () =>
    withSent(OLD, { items: [thread("Ugx-1", "texto corrigido no Studio")] }, async (deps, state) => {
      assert.deepEqual(await attemptYouTubeComment(deps, CREDS, job), { kind: "already", commentId: "Ugx-1" });
      assert.deepEqual(state, { lists: 1, inserts: 0 });
    }));

  it("erro na listagem não vira apagado nem 'não saiu'", async () => {
    for (const list of [503, 403, { nada: true }]) {
      await withSent(OLD, list, async (deps, state) => {
        const r = await runYouTubeCommentJob(deps, CREDS, job);
        assert.equal(r.outcome, "failed");
        assert.equal(r.notice.fingerprint, `${VIDEO}:unverified:Ugx-1`, JSON.stringify(list));
        assert.match(r.notice.body, /não quer dizer que foi apagado/);
        assert.equal(state.inserts, 0);
      });
    }
  });

  it("marcador sem `at` (gravado antes do #17832) usa o mtime do arquivo", () =>
    withSent(OLD, { items: [] }, async (deps, state, dir) => {
      const file = join(dir, readdirSync(dir).find((n) => n.startsWith(".sent-"))!);
      writeFileSync(file, JSON.stringify({ state: "sent", commentId: "Ugx-1" }));
      utimesSync(file, NOW, NOW);
      assert.equal((await attemptYouTubeComment(deps, CREDS, job)).kind, "already");
      const old = new Date(NOW.getTime() - OLD);
      utimesSync(file, old, old);
      assert.equal((await attemptYouTubeComment(deps, CREDS, job)).kind, "missing");
      assert.equal(state.inserts, 0);
    }));

  it("timer do corte grava o desfecho e reentrega o mesmo aviso", () => {
    const r = nextCorteYoutubeCommentState(null, job, { kind: "missing", commentId: "Ugx-1", reason: "x" }, NOW);
    assert.equal(r.state.outcome, "failed");
    assert.equal(r.notice!.fingerprint, `${VIDEO}:missing:Ugx-1`);
    assert.deepEqual(parseCorteYoutubeCommentState(JSON.stringify(r.state), "s").sent, { commentId: "Ugx-1", missing: true });

    const waiting = nextCorteYoutubeCommentState(null, job, { kind: "wait", sentId: "Ugx-1", reason: "503" }, NOW);
    assert.equal(waiting.state.outcome, "pending");
    const last = nextCorteYoutubeCommentState(waiting.state, job, { kind: "wait", sentId: "Ugx-1", reason: "503" }, new Date(Date.parse(job.deadline)));
    assert.equal(last.notice!.fingerprint, `${VIDEO}:unverified:Ugx-1`);
  });
});
