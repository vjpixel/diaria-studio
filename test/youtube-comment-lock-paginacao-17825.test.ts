/**
 * #17825: o timer e o `--run-now` disputam a mesma trava antes de publicar, e a
 * conferência de duplicata pagina até achar o comentário ou acabar. Rede falsa.
 * Formas: `commentThreads.list` (`items[]`, `nextPageToken`, parâmetro `pageToken`):
 * https://developers.google.com/youtube/v3/docs/commentThreads/list
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attemptYouTubeComment,
  buildYouTubeCommentJob,
  runYouTubeCommentJob,
  youtubeCommentPublishLock,
  type YouTubeCommentDeps,
} from "../scripts/lib/diaria/youtube-comment.ts";
import { main, type YouTubeCommentCliDeps } from "../scripts/youtube-post-comment.ts";
import { nextCorteYoutubeCommentState } from "../scripts/lib/diaria/corte-youtube-comment.ts";

const VIDEO = "v1AC7xEk8CY";
const CHANNEL = "UCcanal";
const TEXT = "Aula completa: https://exemplo.invalid/aula";
const NOW = new Date("2030-10-15T12:00:00Z");
const CREDS = { clientId: "id", clientSecret: "s", refreshToken: "r", channelId: CHANNEL };
const job = buildYouTubeCommentJob({ videoId: VIDEO, text: TEXT, at: NOW.toISOString(), now: NOW });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const thread = (id: string, text: string) => ({ id, snippet: { topLevelComment: { snippet: { textOriginal: text, authorChannelId: { value: CHANNEL } } } } });

/** `pages`: corpo (ou status de erro) de cada página da listagem, na ordem. */
function fake(pages: Array<object | number>) {
  const state = { inserts: 0, listed: [] as Array<string | null> };
  const fetch = (async (url: string, init?: { method?: string }) => {
    const u = String(url);
    if (u.includes("oauth2")) return json({ access_token: "t" });
    if (u.includes("/channels")) return json({ items: [{ id: CHANNEL }] });
    if (u.includes("/videos")) return json({ items: [{ id: VIDEO, status: { privacyStatus: "public" } }] });
    if (init?.method === "POST") {
      state.inserts++;
      return json({ id: "Ugx-novo" });
    }
    const page = pages[state.listed.length];
    state.listed.push(new URL(u).searchParams.get("pageToken"));
    return typeof page === "number" ? json({ error: "x" }, page) : json(page);
  }) as YouTubeCommentDeps["fetch"];
  const deps: YouTubeCommentDeps = { fetch, now: () => NOW, sleep: async () => {} };
  return { deps, state };
}

const page = (n: number, next?: string) => ({ items: Array.from({ length: n }, (_, i) => thread(`o${i}`, `outro ${i}`)), ...(next ? { nextPageToken: next } : {}) });

describe("#17825 paginação da conferência", () => {
  it("acha o comentário depois dos 100 primeiros e não publica", async () => {
    const { deps, state } = fake([page(100, "p2"), { items: [thread("meu", TEXT)] }]);
    assert.deepEqual(await attemptYouTubeComment(deps, CREDS, job), { kind: "already", commentId: "meu" });
    assert.deepEqual(state.listed, [null, "p2"]);
    assert.equal(state.inserts, 0);
  });

  it("só publica depois de a listagem acabar", async () => {
    const { deps, state } = fake([page(100, "p2"), page(3)]);
    assert.equal((await attemptYouTubeComment(deps, CREDS, job)).kind, "posted");
    assert.equal(state.listed.length, 2);
    assert.equal(state.inserts, 1);
  });

  it("falha numa página nunca vale como não existe", async () => {
    for (const second of [503, 403, { nada: true }, page(1, "p2")]) {
      const { deps, state } = fake([page(100, "p2"), second]);
      const r = await attemptYouTubeComment(deps, CREDS, job);
      assert.ok(r.kind === "wait" || r.kind === "fatal", JSON.stringify(r));
      assert.equal(state.inserts, 0, JSON.stringify(second));
    }
  });
});

describe("#17825 trava de publicação", () => {
  const tmpRoot = () => mkdtempSync(join(tmpdir(), "diaria-ytc-lock-"));

  it("com a trava de outra execução não lista nem publica; solta, publica e libera", async () => {
    const dir = tmpRoot();
    try {
      const lock = youtubeCommentPublishLock(dir, 0);
      const held = lock(VIDEO);
      const { deps, state } = fake([page(0)]);
      deps.lockPublish = lock;
      assert.equal((await attemptYouTubeComment(deps, CREDS, job)).kind, "wait");
      assert.deepEqual([state.listed.length, state.inserts], [0, 0]);
      held.release();
      assert.equal((await attemptYouTubeComment(deps, CREDS, job)).kind, "posted");
      lock(VIDEO).release(); // a tentativa soltou a trava
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--run-now disputa a trava da pasta de jobs", async () => {
    const dir = tmpRoot();
    try {
      const textFile = join(dir, "texto.txt");
      writeFileSync(textFile, TEXT);
      const { deps: api, state } = fake([page(0)]);
      let t = NOW.getTime();
      const logs: string[] = [];
      const held = youtubeCommentPublishLock(join(dir, "jobs"))(VIDEO);
      const deps = {
        root: dir,
        jobsRoot: join(dir, "jobs"),
        unitsDir: join(dir, "units"),
        log: (l: string) => void logs.push(l),
        now: () => new Date(t),
        sleep: async (ms: number) => void (t += ms),
        fetch: api.fetch,
        pid: 1,
        bootId: () => "b",
        pidAlive: () => false,
        loadEnv: () => {},
        env: { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s", YOUTUBE_REFRESH_TOKEN: "r", YOUTUBE_CHANNEL_ID: CHANNEL },
        enqueuePin: async () => ({ ok: true, action: "created" as const }),
        sendEmail: async () => ({ ok: true }),
        notify: async () => ({ ok: true }),
      } as unknown as YouTubeCommentCliDeps;
      const log = console.log;
      console.log = () => {};
      try {
        // A trava real espera até 1 s por tentativa; o relógio falso esgota a janela de 1 h.
        assert.equal(await main(["--video", VIDEO, "--text-file", textFile, "--run-now"], deps), 1);
      } finally {
        console.log = log;
        held.release();
      }
      assert.equal(state.inserts, 0, logs.join("\n"));
      assert.equal(state.listed.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#17825 marcador de envio (listagem atrasada)", () => {
  const withDir = async (fn: (dir: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), "diaria-ytc-sent-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  /** A listagem nunca mostra o comentário; `insert` decide o que o POST faz. */
  const lagging = (dir: string, insert: () => Response = () => json({ id: "Ugx-novo" })) => {
    const state = { inserts: 0, lists: 0 };
    const fetch = (async (url: string, init?: { method?: string }) => {
      const u = String(url);
      if (u.includes("oauth2")) return json({ access_token: "t" });
      if (u.includes("/channels")) return json({ items: [{ id: CHANNEL }] });
      if (u.includes("/videos")) return json({ items: [{ id: VIDEO, status: { privacyStatus: "public" } }] });
      if (init?.method === "POST") {
        state.inserts++;
        return insert();
      }
      state.lists++;
      return json({ items: [] });
    }) as YouTubeCommentDeps["fetch"];
    let t = NOW.getTime();
    const deps: YouTubeCommentDeps = { fetch, now: () => new Date(t), sleep: async (ms) => void (t += ms), lockPublish: youtubeCommentPublishLock(dir, 0) };
    return { deps, state };
  };

  it("--run-now logo após o timer, com a listagem sem o comentário, não publica de novo", () =>
    withDir(async (dir) => {
      const timer = lagging(dir);
      assert.deepEqual(await attemptYouTubeComment(timer.deps, CREDS, job), { kind: "posted", commentId: "Ugx-novo" });
      const runNow = lagging(dir);
      assert.deepEqual(await attemptYouTubeComment(runNow.deps, CREDS, job), { kind: "already", commentId: "Ugx-novo" });
      assert.equal(runNow.state.inserts, 0);
    }));

  it("queda no meio do insert vira desconhecido, avisa e nunca reenvia", () =>
    withDir(async (dir) => {
      for (const crash of [
        () => {
          throw new Error("conexão caiu");
        },
        () => json({ error: "x" }, 503),
      ]) {
        const sub = mkdtempSync(join(dir, "c-"));
        const first = lagging(sub, crash);
        const r = await runYouTubeCommentJob(first.deps, CREDS, job);
        assert.equal(r.outcome, "failed");
        assert.equal(first.state.inserts, 1);
        assert.match(r.notice.subject, /pode ter saído/);
        const next = lagging(sub);
        assert.equal((await runYouTubeCommentJob(next.deps, CREDS, job)).outcome, "failed");
        assert.equal(next.state.inserts, 0);
      }
    }));

  it("texto trocado depois de insert sem desfecho: não insere o novo", () =>
    withDir(async (dir) => {
      const first = lagging(dir, () => json({ error: "x" }, 503));
      await attemptYouTubeComment(first.deps, CREDS, job);
      const next = lagging(dir);
      const r = await attemptYouTubeComment(next.deps, CREDS, { ...job, text: "outro texto" });
      assert.ok(r.kind === "wait" && r.unknown, JSON.stringify(r));
      assert.equal(next.state.inserts, 0);
      assert.equal(next.state.lists, 1);
    }));

  it("marca `sending` de execução morta: não publica", () =>
    withDir(async (dir) => {
      const guard = youtubeCommentPublishLock(dir)(VIDEO);
      guard.write(TEXT, { state: "sending" });
      guard.release();
      const { deps, state } = lagging(dir);
      const r = await attemptYouTubeComment(deps, CREDS, job);
      assert.equal(r.kind, "wait");
      assert.ok(r.kind === "wait" && r.unknown);
      assert.equal(state.inserts, 0);
    }));

  it("recusa da API (nada saiu) libera a próxima tentativa", () =>
    withDir(async (dir) => {
      const quota = lagging(dir, () => json({ error: { errors: [{ reason: "quotaExceeded" }] } }, 403));
      await attemptYouTubeComment(quota.deps, CREDS, job);
      const next = lagging(dir);
      assert.equal((await attemptYouTubeComment(next.deps, CREDS, job)).kind, "posted");
    }));

  it("timer do corte guarda o desconhecido no estado e no aviso", () => {
    const first = nextCorteYoutubeCommentState(null, job, { kind: "wait", unknown: true, reason: "x" }, NOW);
    assert.equal(first.state.unknown, true);
    const last = nextCorteYoutubeCommentState(first.state, job, { kind: "wait", reason: "trava" }, new Date(Date.parse(job.deadline)));
    assert.equal(last.state.outcome, "failed");
    assert.match(last.notice!.subject, /pode ter saído/);
  });

  it("dono vivo desta máquina não perde a trava por idade", () =>
    withDir(async (dir) => {
      const lock = youtubeCommentPublishLock(dir, 0);
      const held = lock(VIDEO);
      const old = new Date(Date.now() - 3_600_000);
      utimesSync(join(dir, `.publish-${VIDEO}.lock`), old, old);
      assert.throws(() => lock(VIDEO));
      held.release();
    }));
});
