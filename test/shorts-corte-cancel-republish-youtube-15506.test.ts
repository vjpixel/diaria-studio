/**
 * #15506: a troca de vídeo do corte (`--cancel`, depois republicar, #15445)
 * sobe o vídeo novo no YouTube Shorts mesmo com o título igual. O `--cancel`
 * deixa o Short antigo `private` sem `publishAt` no canal; a conferência do
 * canal no corte casa só por título (`matchTitleOnly`) e, sem ignorar o ID
 * cancelado, lançava `ExistingEditionVideoError` e nada subia.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancelledYouTubeIds, sendYouTubeShortItem } from "../scripts/publish-shorts/youtube.ts";
import type { YouTubeUploadDeps } from "../scripts/lib/diaria/youtube-upload.ts";
import type { ShortsRunRegistry, ShortsYouTubeSendContext } from "../scripts/publish-shorts/send-context.ts";
import type { ShortPublishedEntry, ShortsPublishedFile } from "../scripts/lib/diaria/short-video.ts";
import type { ShortsPlanItem } from "../scripts/publish-shorts/_shared.ts";

const TITLE = "Título do corte";
const SLOT = "2026-12-14T21:00:00.000Z";
const ENV = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s", YOUTUBE_REFRESH_TOKEN: "r", YOUTUBE_CHANNEL_ID: "UC1" };

const cancelledEntry: ShortPublishedEntry = {
  destination: "youtube_shorts",
  status: "scheduled",
  id: "ytOLD",
  url: "https://youtube.com/shorts/ytOLD",
  scheduled_at: SLOT,
  at: "2026-12-13T10:00:00.000Z",
  cancelled_at: "2026-12-13T11:00:00.000Z",
} as ShortPublishedEntry;

function memoryRegistry(entries: ShortPublishedEntry[]): ShortsRunRegistry & { persisted: ShortPublishedEntry[] } {
  let file: ShortsPublishedFile = { aammdd: "261214", entries } as ShortsPublishedFile;
  const persisted: ShortPublishedEntry[] = [];
  return {
    persisted,
    current: () => file,
    replace: (fresh) => {
      file = fresh;
    },
    persist: (entry) => {
      persisted.push(entry);
      file = { ...file, entries: [...file.entries.filter((e) => e.destination !== entry.destination), entry] };
    },
  };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Canal com o Short cancelado (private, sem publishAt, mesmo título). */
function channelDeps(calls: string[]): YouTubeUploadDeps {
  return {
    now: () => new Date("2026-12-13T12:00:00Z"),
    fetch: async (url) => {
      calls.push(url);
      if (url === "https://oauth2.googleapis.com/token") return json(200, { access_token: "tok" });
      if (url.includes("/youtube/v3/channels")) return json(200, { items: [{ id: "UC1" }] });
      if (url.includes("/youtube/v3/playlistItems")) return json(200, { items: [{ contentDetails: { videoId: "ytOLD" } }] });
      if (url.includes("/youtube/v3/videos?part=snippet,status")) {
        return json(200, {
          items: [{ id: "ytOLD", snippet: { title: TITLE, description: "#Shorts", tags: ["shorts"], publishedAt: "2026-12-13T10:00:00Z" }, status: { uploadStatus: "processed", privacyStatus: "private" } }],
        });
      }
      if (url.includes("uploadType=resumable")) return new Response(null, { status: 200, headers: { Location: "https://up/sess" } });
      if (url === "https://up/sess") return json(200, { id: "ytNEW", status: { uploadStatus: "uploaded", privacyStatus: "private", publishAt: SLOT } });
      if (url.includes("/youtube/v3/videos?part=status")) return json(200, { items: [{ id: "ytNEW", status: { uploadStatus: "uploaded", privacyStatus: "private", publishAt: SLOT } }] });
      throw new Error(`rota não mockada: ${url}`);
    },
  };
}

const item: Extract<ShortsPlanItem, { action: "publish" }> = {
  destination: "youtube_shorts",
  mode: "api",
  action: "publish",
  caption: "Gancho do corte.",
  scheduledAt: SLOT,
  title: TITLE,
} as Extract<ShortsPlanItem, { action: "publish" }>;

async function withEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = ENV[k as keyof typeof ENV];
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function ctx(dir: string, registry: ShortsRunRegistry): ShortsYouTubeSendContext {
  return {
    aammdd: "261214",
    dir,
    file: Buffer.from("mp4-novo"),
    videoHash: "b".repeat(64),
    corte: { slug: "corte-x", date: "261214", hhmm: "18:00", title: TITLE, hook: "Gancho.", video: "v2.mp4" } as never,
    plan: { youtube: { title: TITLE, description: "" }, horizontalLinks: {} } as never,
    shortCover: { path: null, bytes: null, bufferOffsetMs: null },
    forceYouTube: false,
    registry,
  };
}

describe("#15506 cancelledYouTubeIds", () => {
  it("lista só o youtube_shorts com cancelled_at", () => {
    const file = {
      aammdd: "261214",
      entries: [cancelledEntry, { ...cancelledEntry, destination: "facebook:diaria", id: "fb1" }, { ...cancelledEntry, id: "ytLIVE", cancelled_at: undefined }],
    } as ShortsPublishedFile;
    assert.deepEqual(cancelledYouTubeIds(file), ["ytOLD"]);
  });
});

describe("#15506 republicar o corte depois do --cancel, mesmo título", () => {
  it("o Short cancelado no canal não barra o upload do vídeo novo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "diaria-15506-"));
    try {
      const calls: string[] = [];
      const reg = memoryRegistry([cancelledEntry]);
      const step = await withEnv(() => sendYouTubeShortItem(ctx(dir, reg), item, null, channelDeps(calls)));
      assert.equal(step.kind, "outcome");
      assert.ok(calls.some((u) => u.includes("/youtube/v3/playlistItems")), "conferiu o canal (sem --force-youtube)");
      assert.ok(calls.includes("https://up/sess"), "subiu os bytes do vídeo novo");
      assert.equal(reg.persisted[0]?.status, "send_unknown", "o marcador do envio novo substitui a entrada cancelada");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sem a entrada cancelada no registro, o mesmo canal ainda casa o Short antigo (a conferência segue armada)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "diaria-15506-"));
    try {
      const calls: string[] = [];
      const reg = memoryRegistry([]);
      const step = await withEnv(() => sendYouTubeShortItem(ctx(dir, reg), item, null, channelDeps(calls)));
      assert.ok(!calls.includes("https://up/sess"), "nada subiu");
      // O sintoma do #15506: o registro volta a apontar para o vídeo ANTIGO, send_unknown.
      assert.ok(step.kind === "outcome" && "entry" in step.outcome);
      const entry = (step.outcome as { entry: ShortPublishedEntry }).entry;
      assert.equal(entry.id, "ytOLD");
      assert.equal(entry.status, "send_unknown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
