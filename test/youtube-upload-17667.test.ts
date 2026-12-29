/**
 * #17667 (causa do `fetch failed`; vídeo incompleto no canal não conta como
 * agendado) e #17668 (releitura do reagendamento). Fetch falso, sem rede.
 * Campos do recurso `video` (`status.uploadStatus`, `contentDetails.duration`,
 * `snippet.publishedAt`): https://developers.google.com/youtube/v3/docs/videos
 * A combinação `uploaded` + `P0D` é a observada no canal na 261229 (#17667).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  describeFetchError,
  matchEditionVideo,
  putVideoBytes,
  rescheduleScheduledVideo,
  RESCHEDULE_REREAD_ATTEMPTS,
  INCOMPLETE_VIDEO_MIN_AGE_MS,
  YouTubeUploadError,
  type YouTubeUploadDeps,
} from "../scripts/lib/diaria/youtube-upload.ts";
import { publishYouTubeShort } from "../scripts/publish-shorts/youtube.ts";

const NOW = new Date("2026-12-29T03:00:00Z");
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const creds = { clientId: "i", clientSecret: "s", refreshToken: "r", channelId: "UCx" };
const env = { GOOGLE_CLIENT_ID: "i", GOOGLE_CLIENT_SECRET: "s", YOUTUBE_REFRESH_TOKEN: "r", YOUTUBE_CHANNEL_ID: "UCx" };

describe("#17667 causa da falha de rede", () => {
  it("a mensagem leva o error.cause do envio e da consulta, sem a query da sessão", async () => {
    let n = 0;
    const deps: YouTubeUploadDeps = {
      now: () => NOW,
      fetch: async () => {
        const cause = n++ === 0 ? Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) : new Error("connect para https://x.example/up?upload_id=segredo falhou");
        throw new TypeError("fetch failed", { cause });
      },
    };
    await assert.rejects(putVideoBytes(deps, "tok", "https://x.example/up?upload_id=segredo", Buffer.alloc(4), "video/mp4"), (e: unknown) => {
      assert.ok(e instanceof YouTubeUploadError);
      assert.match(e.message, /consulta da sessão.*fetch failed <- causa: connect para https:\/\/x\.example\/up\?…/);
      assert.match(e.message, /1ª falha de envio: .*UND_ERR_SOCKET other side closed/);
      assert.doesNotMatch(e.message, /segredo/);
      return true;
    });
  });

  it("AggregateError aninhado e erro sem cause", () => {
    const agg = new AggregateError([Object.assign(new Error(""), { code: "ENETUNREACH" })], "");
    assert.equal(describeFetchError(new TypeError("fetch failed", { cause: agg })), "fetch failed <- causa: ENETUNREACH");
    assert.equal(describeFetchError(new Error("x")), "x");
  });
});

const video = (id: string, ageMs: number, duration: string, uploadStatus = "uploaded") => ({
  id,
  snippet: { title: "Título", description: "#Shorts", tags: ["261229"], publishedAt: new Date(NOW.getTime() - ageMs).toISOString() },
  status: { uploadStatus, privacyStatus: "private", publishAt: "2026-12-29T15:00:00Z" },
  contentDetails: { duration },
});

/** Canal com `videos`; qualquer chamada de upload conta em `inserts`. */
function channel(videos: ReturnType<typeof video>[]) {
  const seen = { inserts: 0 };
  const deps: YouTubeUploadDeps = {
    now: () => NOW,
    fetch: async (url) => {
      if (url.includes("oauth2")) return json({ access_token: "tok" });
      if (url.includes("/channels")) return json({ items: [{ id: "UCx" }] });
      if (url.includes("/playlistItems")) return json({ items: videos.map((v) => ({ contentDetails: { videoId: v.id } })) });
      if (url.includes("/videos?part=snippet,status,contentDetails")) return json({ items: videos });
      seen.inserts++;
      return json({}, 400);
    },
  };
  const run = () =>
    publishYouTubeShort({ deps, env, aammdd: "261229", title: "Título", description: "#Shorts", scheduledAt: "2026-12-29T15:00:00Z", file: Buffer.from("x"), force: false });
  return { run, seen };
}

describe("#17667 vídeo incompleto já no canal", () => {
  it("antigo: não registra agendado nem reenvia; o erro diz o que há no canal", async () => {
    const c = channel([video("velho", INCOMPLETE_VIDEO_MIN_AGE_MS + 60_000, "P0D")]);
    await assert.rejects(c.run(), /youtu\.be\/velho.*P0D, enviado há 31 min.*nada foi enviado.*envio interrompido/);
    assert.equal(c.seen.inserts, 0);
  });

  it("recente: também não registra, mas diz que pode estar processando (sem mandar apagar)", async () => {
    const c = channel([video("novo", 2 * 60_000, "P0D")]);
    await assert.rejects(c.run(), (e: Error) => {
      assert.match(e.message, /youtu\.be\/novo.*pode ainda estar processando/);
      assert.doesNotMatch(e.message, /apague/);
      return true;
    });
    assert.equal(c.seen.inserts, 0);
  });

  it("com duração (ou já processed) segue reconhecido como agendado", async () => {
    for (const v of [video("ok", INCOMPLETE_VIDEO_MIN_AGE_MS * 2, "PT58S"), video("ok", INCOMPLETE_VIDEO_MIN_AGE_MS * 2, "P0D", "processed")]) {
      const { entry } = await channel([v]).run();
      assert.equal(entry.status, "scheduled");
      assert.equal(entry.id, "ok");
    }
  });

  it("sobra incompleta não esconde o envio bom do mesmo vídeo", () => {
    const vids = [video("sobra", 3_600_000, "P0D"), video("bom", 3_600_000, "PT58S")];
    const found = matchEditionVideo(vids, { aammdd: "261229", title: "Título", kind: "short" });
    assert.equal(found?.videoId, "bom");
    assert.equal(found?.incomplete, undefined);
  });
});

describe("#17668 releitura do reagendamento", () => {
  const before = { privacyStatus: "private", publishAt: "2026-12-29T15:00:00Z" };
  const after = { ...before, publishAt: "2026-12-30T15:00:00Z" };
  function fake(statuses: Array<Record<string, unknown>>) {
    const seen = { reads: 0, sleeps: [] as number[] };
    const deps: YouTubeUploadDeps = {
      now: () => NOW,
      sleep: async (ms) => void seen.sleeps.push(ms),
      fetch: async (url, init) => {
        if (url.includes("oauth2")) return json({ access_token: "tok" });
        if (url.includes("/channels")) return json({ items: [{ id: "UCx" }] });
        if (init?.method === "PUT") return json({});
        return json({ items: [{ id: "yt1", status: statuses[Math.min(seen.reads++, statuses.length - 1)] }] });
      },
    };
    return { run: () => rescheduleScheduledVideo(deps, creds, "yt1", after.publishAt, 60_000), seen };
  }

  it("1ª releitura defasada, 2ª correta: sucesso", async () => {
    const f = fake([before, before, after]);
    assert.equal((await f.run()).publishAt, after.publishAt);
    assert.equal(f.seen.sleeps.length, 1);
  });

  it("releitura que falha depois do PUT é repetida", async () => {
    const f = fake([before, undefined as never, after]);
    assert.equal((await f.run()).publishAt, after.publishAt);
    assert.equal(f.seen.sleeps.length, 1);
  });

  it("sempre defasada: falha depois das tentativas", async () => {
    const f = fake([before]);
    await assert.rejects(f.run(), /releitura/);
    assert.equal(f.seen.reads, 1 + RESCHEDULE_REREAD_ATTEMPTS);
    assert.equal(f.seen.sleeps.length, RESCHEDULE_REREAD_ATTEMPTS - 1);
  });
});
