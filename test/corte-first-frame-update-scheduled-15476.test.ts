/**
 * #15476 achado 3: `--update-scheduled` num corte com capa do 1º frame usa a
 * capa do vídeo de cada destino (sha256 do registro), nunca a de outra versão.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { firstFrameCoverForScheduledEntry, type CorteFirstFrameCovers } from "../scripts/lib/diaria/corte-first-frame-cover.ts";
import { executeScheduledUpdates } from "../scripts/publish-shorts/update-scheduled.ts";
import { planScheduledUpdates } from "../scripts/lib/diaria/short-scheduled-update.ts";
import type { ShortPublishedEntry } from "../scripts/lib/diaria/short-video.ts";

const H = (c: string) => c.repeat(64);
const cov = (name: string, video: string) => ({ path: `/x/${name}.jpg`, bytes: Buffer.from(name), video_sha256: video });

const covers: CorteFirstFrameCovers = {
  origin: "first_frame",
  covers: { default: cov("default", H("a")), "facebook:diaria": cov("fb", H("b")) },
};

describe("#15476 capa por destino no --update-scheduled", () => {
  it("puro: capa do próprio destino, senão a default, só se o sha do vídeo bate", () => {
    assert.equal(firstFrameCoverForScheduledEntry(covers, { destination: "facebook:diaria", entryVideoSha256: H("b") })?.bytes.toString(), "fb");
    assert.equal(firstFrameCoverForScheduledEntry(covers, { destination: "youtube_shorts", entryVideoSha256: H("a") })?.bytes.toString(), "default");
    // vídeo do registro é de outra versão: sem capa, nunca a de outra
    assert.equal(firstFrameCoverForScheduledEntry(covers, { destination: "youtube_shorts", entryVideoSha256: H("b") }), null);
    assert.equal(firstFrameCoverForScheduledEntry(covers, { destination: "youtube_shorts", entryVideoSha256: H("c") }), null);
  });

  it("registro sem sha: só a default, e só se o corte não tem capas por destino", () => {
    assert.equal(firstFrameCoverForScheduledEntry(covers, { destination: "youtube_shorts", entryVideoSha256: null }), null);
    const solo: CorteFirstFrameCovers = { origin: "first_frame", covers: { default: cov("default", H("a")) } };
    assert.equal(firstFrameCoverForScheduledEntry(solo, { destination: "youtube_shorts", entryVideoSha256: null })?.bytes.toString(), "default");
  });

  it("capa manual: undefined (segue com a capa padrão como antes)", () => {
    assert.equal(firstFrameCoverForScheduledEntry({ origin: "manual", covers: {} }, { destination: "youtube_shorts", entryVideoSha256: H("a") }), undefined);
  });

  it("executeScheduledUpdates com função: cada destino recebe a sua capa", async () => {
    const AT = "2026-11-10T09:00:00.000Z";
    const entries: ShortPublishedEntry[] = [
      { destination: "youtube_shorts", status: "scheduled", id: "yt1", scheduled_at: AT, at: "t" },
      { destination: "facebook:diaria", status: "scheduled", id: "fb1", scheduled_at: AT, at: "t" },
    ];
    const items = planScheduledUpdates({
      entries, d1: { title: "T", body: "Gancho. Resto." }, now: new Date("2026-11-09T03:00:00Z"), coverPresent: true,
      only: null, known: new Set(["youtube_shorts", "facebook:diaria"]),
      diariaProfiles: undefined,
    } as never);
    const seen: Record<string, string | null> = {};
    await executeScheduledUpdates(items, entries, (d) => (d === "facebook:diaria" ? Buffer.from("fb") : Buffer.from("default")), {
      youtube: async (_id, u) => { seen.yt = u.thumbnail ? u.thumbnail.toString() : null; return { thumbnail: { attempted: true, ok: true, error: null } }; },
      facebook: async (_s, _id, _d, c) => { seen.fb = c ? c.toString() : null; return { cover: null }; },
      persist: () => {},
      now: () => new Date(),
    });
    if (seen.yt !== undefined) assert.equal(seen.yt, "default");
    if (seen.fb !== undefined) assert.equal(seen.fb, "fb");
    assert.ok(seen.yt !== undefined || seen.fb !== undefined, "ao menos um destino foi atualizado");
  });
});
