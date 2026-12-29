/**
 * #16582 — Short do vídeo do destaque: agendado 1 vez por edição, registrado em
 * 06-social-published.json.
 *
 * Formatos das respostas do YouTube nos stubs: recurso `video` de
 * `videos.insert`/`videos.list` (`id`, `status.uploadStatus|privacyStatus|publishAt`,
 * https://developers.google.com/youtube/v3/docs/videos) e sessão resumable pelo
 * header `Location`
 * (https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol).
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishDestaqueShort } from "../scripts/publish-destaque-short.ts";
import { matchEditionVideo, type EditionVideoCriteria } from "../scripts/lib/diaria/youtube-upload.ts";
import { destaqueShortIds } from "../scripts/lib/social-published-store.ts";
import { planRetraction } from "../scripts/retract-social-destaque.ts";
import { planDestaqueReschedule } from "../scripts/lib/edition-destaque-reschedule.ts";
import type { PostEntry } from "../scripts/lib/social-published-store.ts";

// A edição é a 261229: com o relógio real, o horário calculado vira "daqui a
// pouco" depois que ele passa, e os testes caem a partir daquela manhã.
mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-29T06:00:00-03:00") });

function edition(t: { after: (fn: () => void) => void }, video = true) {
  const root = mkdtempSync(join(tmpdir(), "short-16582-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "261229");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  const w = (f: string, v: string) => writeFileSync(join(dir, f), v);
  w("_internal/01-approved.json", JSON.stringify({ highlights: [1, 2, 3].map((n) => ({ url: `https://n.example/${n}` })) }));
  const img = (i: number) => `https://img.example/${i}.jpg`;
  if (video) {
    const stills = [1, 2, 3, 4, 5, 6].map(img);
    w("_internal/carrossel-narrativo.json", JSON.stringify([{
      source_url: "https://n.example/2", stills, media: stills.map((url) => ({ type: "image", url })),
      video: { url: "https://img.example/v.mp4", cover: img(1) },
    }]));
  }
  w("_internal/05-edition-url.txt", "https://diar.ia.br/p/x\n");
  w("02-reviewed.md", [1, 2, 3].map((n) => `**DESTAQUE ${n} | 🚀 LANÇAMENTO**\n\n**[Título ${n}](https://n.example/${n})**\n\nCorpo.\n\nPor que isso importa:\n\nPorque sim.\n`).join("\n---\n\n"));
  w("03-social.md", "# Curto\n\n## d1\n\nUm {edition_url}\n\n## d2\n\nDois {edition_url}\n\n## d3\n\nTrês {edition_url}\n");
  return { dir, published: join(dir, "_internal", "06-social-published.json") };
}

const config = { publishing: { social: { timezone: "America/Sao_Paulo", fallback_schedule: { d1_time: "18:00", d2_time: "12:00", d3_time: "21:00", day_offset: 0 } } } };
const env = { GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "b", YOUTUBE_REFRESH_TOKEN: "c", YOUTUBE_CHANNEL_ID: "d" };
const posts = (p: string) => (JSON.parse(readFileSync(p, "utf8")) as { posts: PostEntry[] }).posts;

test("sem vídeo aprovado não faz nada", async (t) => {
  const e = edition(t, false);
  const r = await publishDestaqueShort({ editionDir: e.dir, publishedPath: e.published, config, env });
  assert.equal(r.status, "skip");
});

test("plano: destaque do vídeo, horário dele e link da edição com UTM do YouTube", async (t) => {
  const e = edition(t);
  const r = await publishDestaqueShort({ editionDir: e.dir, publishedPath: e.published, config, env, dryRun: true });
  assert.ok(r.status === "dry_run");
  assert.equal(r.destaque, "d2");
  assert.equal(r.title, "Título 2");
  assert.match(r.description, /utm_source=youtube.*utm_campaign=destaque-261229/);
  assert.match(r.description, /#Shorts$/);
});

test("falha antes do envio vira failed, e retry não fica travado", async (t) => {
  const e = edition(t);
  const deps = { now: () => new Date(), fetch: async () => new Response('{"error":"invalid_grant"}', { status: 400 }) };
  const run = () => publishDestaqueShort({ editionDir: e.dir, publishedPath: e.published, config, env, deps, fetchVideo: async () => Buffer.from("x") });
  const r = await run();
  assert.ok(r.status === "done" && r.entry.status === "failed");
  assert.equal(posts(e.published)[0].status, "failed");
  assert.equal((await run()).status, "done");
  assert.equal(posts(e.published).length, 1);
});

test("registro já reivindicado não sobe um segundo Short", async (t) => {
  const e = edition(t);
  writeFileSync(e.published, JSON.stringify({ posts: [{ platform: "youtube", destaque: "d3", status: "send_unknown", url: null, scheduled_at: null }] }));
  let calls = 0;
  const deps = { now: () => new Date(), fetch: async () => (calls++, new Response("{}")) };
  const r = await publishDestaqueShort({ editionDir: e.dir, publishedPath: e.published, config, env, deps });
  assert.ok(r.status === "done" && r.entry.status === "send_unknown");
  assert.equal(calls, 0);
});

test("trocar ou reagendar o destaque trata o Short como passo manual", () => {
  const entry: PostEntry = { platform: "youtube", destaque: "d2", status: "scheduled", url: "https://youtube.com/shorts/a", scheduled_at: "2099-01-01T12:00:00-03:00" };
  assert.equal(planRetraction([entry], "d2", ["youtube"])[0].action, "manual");
  const plan = planDestaqueReschedule([entry], "d2", "15:00", new Date("2026-12-28T00:00:00Z"));
  assert.deepEqual(plan.manual, [entry]);
  assert.equal(plan.moves.length, 0);
});

test("os três vídeos no canal, em qualquer ordem: cada busca acha só o seu", async (t) => {
  const e = edition(t);
  const r = await publishDestaqueShort({ editionDir: e.dir, publishedPath: e.published, config, env, dryRun: true });
  assert.ok(r.status === "dry_run");
  const publishAt = "2026-12-29T15:00:00Z";
  const video = (id: string, title: string, description: string) => ({ id, snippet: { title, description }, status: { publishAt } });
  // d2 com o mesmo título e o mesmo dia dos outros dois: só a descrição separa.
  const channel = [
    video("horizontal", "Título 2", "https://diar.ia.br/?utm_source=youtube&utm_medium=video&utm_campaign=261229"),
    video("vertical", "Título 2", "Gancho. #Shorts"), // sem link (#11617)
    video("destaque", r.title, r.description),
  ];
  const base = { aammdd: "261229", title: "Título 2" };
  const searches: Array<[EditionVideoCriteria, string]> = [
    [{ ...base, kind: "long" }, "horizontal"],
    [{ ...base, kind: "short" }, "vertical"],
    [{ ...base, kind: "short", destaqueShort: true }, "destaque"],
  ];
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  for (const order of orders) {
    for (const [criteria, id] of searches) assert.equal(matchEditionVideo(order.map((i) => channel[i]), criteria)?.videoId, id);
  }
  for (const [criteria] of searches.slice(0, 2)) assert.equal(matchEditionVideo([channel[2]], criteria), null);
  assert.equal(matchEditionVideo(channel.slice(0, 2), searches[2][0]), null);
});

test("sem credencial: registra failed; send_unknown continua saindo como resultado", async (t) => {
  const e = edition(t);
  const r = await publishDestaqueShort({ editionDir: e.dir, publishedPath: e.published, config, env: {} });
  assert.ok(r.status === "done" && r.entry.status === "failed");
  assert.match(String(posts(e.published)[0].reason), /credenciais/);
  writeFileSync(e.published, JSON.stringify({ posts: [{ platform: "youtube", destaque: "d2", status: "send_unknown", url: null, scheduled_at: null }] }));
  const again = await publishDestaqueShort({ editionDir: e.dir, publishedPath: e.published, config, env });
  assert.ok(again.status === "done" && again.entry.status === "send_unknown");
  assert.deepEqual(destaqueShortIds(e.dir), []);
  writeFileSync(e.published, JSON.stringify({ posts: [{ platform: "youtube", destaque: "d2", status: "scheduled", url: null, scheduled_at: null, youtube_video_id: "abc" }] }));
  assert.deepEqual(destaqueShortIds(e.dir), ["abc"]);
});

test("#17664: sem vídeo na edição o Short fica no horário do destaque; com vídeo desvia do vertical", async (t) => {
  const real = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8")) as { publishing: { shorts: unknown } };
  const withShorts = { publishing: { ...config.publishing, shorts: real.publishing.shorts } } as typeof config;
  const e = edition(t);
  const at = async () => {
    const r = await publishDestaqueShort({ editionDir: e.dir, publishedPath: e.published, config: withShorts, env, dryRun: true });
    assert.ok(r.status === "dry_run");
    return r.scheduledAt;
  };
  // d2 às 12:00 cai em cima do vertical das 12:00 (#12748).
  assert.match(await at(), /T10:00/);
  writeFileSync(join(e.dir, "_internal", "no-video.json"), JSON.stringify({ no_video: true }));
  assert.match(await at(), /T12:00/);
});
