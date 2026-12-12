/**
 * test/publish-shorts-corte-video-por-destino-15310.test.ts (#15310)
 *
 * Série "IA em 1 minuto" (episódio #2, 11/12/2026): três versões editadas por
 * episódio, com finais diferentes (`_Youtube_V1` "o link tá nos comentários",
 * `_Instagram_V1` "Comenta AULA", `_Tiktok_V1` sem CTA). A rota `--corte`
 * usava um vídeo só para todos os destinos: o corte saiu com a versão TikTok
 * em todo lugar e o Short do YouTube precisou de script avulso, fora do
 * registro do corte. Estes testes travam o vídeo próprio por destino
 * (`--video-for`, `corte.json` → `videos`), o sha de cada um no "pode
 * publicar" e no registro, e o envio de cada destino com os bytes dele.
 * Sem rede: o envio de cada destino é fake.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CORTE_SPEC_FILE,
  corteApprovalCheck,
  corteContentCheck,
  corteDestinationVideoR2Key,
  corteR2Key,
  corteVideosProblems,
  mergeCorteSpec,
  mergeCorteVideos,
  parseCorteSpec,
  parseCorteVideoForFlag,
  withCortePublishAuthorization,
  type CorteSpec,
} from "../scripts/lib/diaria/short-corte.ts";
import { corteContentFingerprint, withDestinationVideoHashes } from "../scripts/lib/diaria/corte-content.ts";
import {
  corteRequireAuthArgsError,
  corteRunAuthorizationError,
  corteRunSpecDrift,
  prepareCorteRun,
  recordCortePublishAuthorization,
  type CorteRevocation,
} from "../scripts/publish-shorts/corte.ts";
import { main, shortsSendContextForDestination, type ShortsRunPhases } from "../scripts/publish-shorts/run.ts";
import type { ShortsRunTarget } from "../scripts/publish-shorts/run-args.ts";
import { shortsResult, type ShortsSendContext } from "../scripts/publish-shorts/send-context.ts";
import type { ShortsPlan, ShortsPlanItem } from "../scripts/publish-shorts/_shared.ts";
import { knownDestinationIds, loadShortsConfig } from "../scripts/lib/diaria/short-video.ts";
import { readShortsRegistry } from "../scripts/lib/diaria/shorts-published-store.ts";

const ROOT = join(import.meta.dirname, "..");
const SHORTS_CFG = loadShortsConfig(JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")));
const KNOWN = knownDestinationIds(SHORTS_CFG);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const SLUG = "ia-em-1-minuto-2";
const AT = "2026-12-11T20:00:00.000Z";
const BASE: CorteSpec = { slug: SLUG, date: "261212", hhmm: "12:00", title: "IA em 1 minuto #2", hook: "Gancho do episódio. Segunda frase.", video: "tiktok.mp4" };

function corteDir(spec: CorteSpec = BASE, files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "corte-15310-"));
  const dir = join(root, spec.slug);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(spec, null, 2));
  writeFileSync(join(dir, "tiktok.mp4"), "mp4-tiktok");
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}
const readSpec = (dir: string) => parseCorteSpec(readFileSync(join(dir, CORTE_SPEC_FILE), "utf8"), "corte.json");

describe("#15310 --video-for e o campo videos do corte.json", () => {
  it("parseCorteVideoForFlag: DESTINO=ARQUIVO separados por vírgula; default remove; formato errado recusa", () => {
    assert.deepEqual(parseCorteVideoForFlag("youtube_shorts=a.mp4, instagram=b.mp4", (p) => `ref:${p}`), { youtube_shorts: "ref:a.mp4", instagram: "ref:b.mp4" });
    assert.deepEqual(parseCorteVideoForFlag("instagram=default", (p) => p), { instagram: null });
    assert.throws(() => parseCorteVideoForFlag("instagram", (p) => p), /DESTINO=ARQUIVO/);
    assert.throws(() => parseCorteVideoForFlag("Instagram=a.mp4", (p) => p), /id de destino/);
    assert.throws(() => parseCorteVideoForFlag("x=a.mp4,x=b.mp4", (p) => p), /repetido/);
    assert.throws(() => parseCorteVideoForFlag(" , ", (p) => p), /vazio/);
  });

  it("mergeCorteVideos: a flag vence por destino, o resto herda; tudo removido some do corte.json", () => {
    assert.deepEqual(mergeCorteVideos({ instagram: "a.mp4", x: "b.mp4" }, { instagram: "c.mp4" }), { instagram: "c.mp4", x: "b.mp4" });
    assert.deepEqual(mergeCorteVideos({ instagram: "a.mp4" }, undefined), { instagram: "a.mp4" });
    assert.equal(mergeCorteVideos({ instagram: "a.mp4" }, { instagram: null }), undefined);
  });

  it("mergeCorteSpec: videos novo ou trocado entra no changed; sem flag, herda sem mudar", () => {
    const withVideos: CorteSpec = { ...BASE, videos: { instagram: "ig.mp4" } };
    const m1 = mergeCorteSpec(SLUG, BASE, { videos: { instagram: "ig.mp4" } });
    assert.ok(m1.ok && m1.changed.includes("videos") && m1.spec.videos?.instagram === "ig.mp4");
    const m2 = mergeCorteSpec(SLUG, withVideos, {});
    assert.ok(m2.ok && !m2.changed.includes("videos") && m2.spec.videos?.instagram === "ig.mp4");
    const m3 = mergeCorteSpec(SLUG, withVideos, { videos: { instagram: null } });
    assert.ok(m3.ok && m3.changed.includes("videos") && m3.spec.videos === undefined);
  });

  it("parseCorteSpec recusa videos malformado (nunca vira vídeo padrão em silêncio)", () => {
    const bad = (videos: unknown) => () => parseCorteSpec(JSON.stringify({ ...BASE, videos }), "corte.json");
    assert.throws(bad({}), /videos vazio/);
    assert.throws(bad(["a.mp4"]), /videos precisa ser um objeto/);
    assert.throws(bad({ instagram: "" }), /videos\.instagram precisa ser o caminho/);
    assert.throws(bad({ "Instagram!": "a.mp4" }), /não é um id de destino/);
    assert.doesNotThrow(bad({ instagram: "ig.mp4", youtube_shorts: "/abs/yt.mp4" }));
  });

  it("corteVideosProblems: destino fora da config ou o repost da página recusam", () => {
    assert.deepEqual(corteVideosProblems({ instagram: "a" }, KNOWN), []);
    assert.match(corteVideosProblems({ youtube: "a" }, KNOWN).join(";"), /destino desconhecido: youtube/);
    assert.match(corteVideosProblems({ linkedin_page_repost: "a" }, KNOWN).join(";"), /não sobe vídeo/);
  });

  it("chave do R2: destino com vídeo próprio tem objeto próprio; o resto usa a chave do corte", () => {
    const spec = { slug: SLUG, videos: { instagram: "ig.mp4", "facebook:diaria": "fb.mp4" } };
    assert.equal(corteDestinationVideoR2Key(spec, "instagram"), `shorts/cortes/${SLUG}--instagram.mp4`);
    assert.equal(corteDestinationVideoR2Key(spec, "facebook:diaria"), `shorts/cortes/${SLUG}--facebook-diaria.mp4`);
    assert.equal(corteDestinationVideoR2Key(spec, "x"), corteR2Key(SLUG, "video"));
    assert.equal(corteDestinationVideoR2Key({ slug: SLUG }, "instagram"), corteR2Key(SLUG, "video"));
  });

  it("--video-for só com --corte e nunca no filho do timer", () => {
    assert.match(corteRequireAuthArgsError(new Set(["require-corte-authorization", "publish"]), { corte: SLUG, "video-for": "instagram=a.mp4" }) ?? "", /--video-for/);
  });
});

describe("#15310 sha de cada vídeo no \"pode publicar\"", () => {
  const CONTENT = { video_sha256: sha("tiktok"), cover_sha256: null };
  const VIDEOS = { youtube_shorts: sha("yt"), instagram: sha("ig") };

  it("a autorização grava videos_sha256; o mesmo conteúdo confere ok, outro vídeo de destino é changed, ausente é missing", () => {
    const approved = withCortePublishAuthorization(BASE, ["instagram", "youtube_shorts"], { ...CONTENT, videos_sha256: VIDEOS }, AT).spec;
    assert.deepEqual(approved.publish_confirmed_content?.videos_sha256, VIDEOS);
    // Round-trip pelo parse (a forma gravada é válida).
    const parsed = parseCorteSpec(JSON.stringify(approved), "corte.json");
    assert.equal(corteApprovalCheck(parsed, { ...CONTENT, videos_sha256: VIDEOS }).kind, "ok");
    const changed = corteContentCheck(parsed.publish_confirmed_content, { ...CONTENT, videos_sha256: { ...VIDEOS, instagram: sha("ig-v2") } });
    assert.equal(changed.kind, "changed");
    assert.match((changed as { reason: string }).reason, /o vídeo de instagram/);
    const missing = corteContentCheck(parsed.publish_confirmed_content, { ...CONTENT, videos_sha256: { ...VIDEOS, youtube_shorts: null } });
    assert.equal(missing.kind, "missing");
    assert.match((missing as { reason: string }).reason, /youtube_shorts ausente/);
  });

  it("autorização sem vídeo por destino não cobre um destino que ganhou vídeo próprio depois (e vice-versa)", () => {
    const plain = withCortePublishAuthorization(BASE, ["instagram"], CONTENT, AT).spec;
    assert.equal(plain.publish_confirmed_content?.videos_sha256, undefined, "corte sem videos mantém a forma antiga");
    assert.equal(corteContentCheck(plain.publish_confirmed_content, CONTENT).kind, "ok");
    assert.equal(corteContentCheck(plain.publish_confirmed_content, { ...CONTENT, videos_sha256: { instagram: sha("ig") } }).kind, "changed");
    const own = withCortePublishAuthorization(BASE, ["instagram"], { ...CONTENT, videos_sha256: { instagram: sha("ig") } }, AT).spec;
    assert.equal(corteContentCheck(own.publish_confirmed_content, CONTENT).kind, "changed");
  });

  it("parseCorteSpec recusa videos_sha256 malformado na autorização", () => {
    const approved = withCortePublishAuthorization(BASE, ["instagram"], { ...CONTENT, videos_sha256: { instagram: sha("ig") } }, AT).spec;
    const bad = { ...approved, publish_confirmed_content: { ...approved.publish_confirmed_content, videos_sha256: { instagram: null } } };
    assert.throws(() => parseCorteSpec(JSON.stringify(bad), "corte.json"), /publish_confirmed_content obrigatório/);
  });

  it("filho do timer: vídeo do Instagram trocado depois do \"pode publicar\" recusa content-changed", () => {
    const approved = withCortePublishAuthorization(BASE, ["instagram"], { ...CONTENT, videos_sha256: { instagram: sha("ig") } }, AT).spec;
    assert.equal(corteRunAuthorizationError(approved, ["instagram"], { ...CONTENT, videos_sha256: { instagram: sha("ig") } }), null);
    assert.equal(corteRunAuthorizationError(approved, ["instagram"], { ...CONTENT, videos_sha256: { instagram: sha("ig-v2") } })?.refused, "content-changed");
    assert.equal(corteRunAuthorizationError(approved, ["instagram"], { ...CONTENT, videos_sha256: { instagram: null } })?.refused, "missing-content");
  });

  it("corteContentFingerprint lê do disco o vídeo de cada destino; sem videos, a forma antiga", () => {
    const dir = corteDir(BASE, { "ig.mp4": "mp4-ig" });
    try {
      assert.deepEqual(corteContentFingerprint(dir, BASE), { video_sha256: sha("mp4-tiktok"), cover_sha256: null });
      assert.deepEqual(corteContentFingerprint(dir, { ...BASE, videos: { instagram: "ig.mp4", x: "sumiu.mp4" } }), {
        video_sha256: sha("mp4-tiktok"),
        cover_sha256: null,
        videos_sha256: { instagram: sha("mp4-ig"), x: null },
      });
      assert.deepEqual(withDestinationVideoHashes({ video_sha256: "a", cover_sha256: null }, {}), { video_sha256: "a", cover_sha256: null });
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("recordCortePublishAuthorization recusa vídeo próprio ausente", () => {
    const dir = corteDir({ ...BASE, videos: { instagram: "sumiu.mp4" } });
    try {
      assert.throws(
        () => recordCortePublishAuthorization(dir, "instagram", KNOWN, { ...CONTENT, videos_sha256: { instagram: null } }, AT, () => {}),
        /vídeo próprio ausente para instagram/,
      );
      assert.equal(readSpec(dir).publish_confirmed_at, undefined);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("prepareCorteRun: --video-for grava videos (relativo à pasta do corte) e derruba o \"pode publicar\" por conteúdo", () => {
    const approved = withCortePublishAuthorization(BASE, ["instagram"], { video_sha256: sha("mp4-tiktok"), cover_sha256: null }, AT).spec;
    const dir = corteDir(approved, { "ig.mp4": "mp4-ig" });
    const revs: CorteRevocation[] = [];
    try {
      const spec = prepareCorteRun({ slug: SLUG, dir, values: { "video-for": `instagram=${join(dir, "ig.mp4")}` }, positionalDate: "", log: () => {}, onRevoked: (r) => revs.push(r) });
      assert.deepEqual(spec.videos, { instagram: "ig.mp4" });
      assert.deepEqual(readSpec(dir).videos, { instagram: "ig.mp4" });
      assert.equal(readSpec(dir).publish_confirmed_at, undefined);
      assert.equal(revs[0]?.reason_kind, "content");
      // DESTINO=default tira a entrada, e o campo some do corte.json.
      const back = prepareCorteRun({ slug: SLUG, dir, values: { "video-for": "instagram=default" }, positionalDate: "", log: () => {} });
      assert.equal(back.videos, undefined);
      assert.equal("videos" in readSpec(dir), false);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("corteRunSpecDrift vê videos trocado no meio da rodada", () => {
    assert.deepEqual(corteRunSpecDrift({ ...BASE, videos: { instagram: "b.mp4" } }, { ...BASE, videos: { instagram: "a.mp4" } }), ["videos"]);
    assert.deepEqual(corteRunSpecDrift({ ...BASE, videos: { a: "1", b: "2" } as Record<string, string> }, { ...BASE, videos: { b: "2", a: "1" } as Record<string, string> }), []);
  });
});

describe("#15310 envio: cada destino sobe os bytes dele", () => {
  const ENV_KEYS = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "YOUTUBE_REFRESH_TOKEN", "YOUTUBE_CHANNEL_ID"];

  // #15322: `planItems` troca o plano (só os destinos do --only, ou um destino pulado).
  async function run(spec: CorteSpec, files: Record<string, string>, planItems?: ShortsPlanItem[]) {
    const dir = corteDir(spec, files);
    const items: ShortsPlanItem[] = planItems ?? ["facebook:diaria", "instagram", "youtube_shorts"].map(
      (destination) => ({ destination, mode: "api", action: "publish", caption: "legenda", scheduledAt: null }) as ShortsPlanItem,
    );
    const sent: Record<string, { file: string; hash: string | null; path: string }> = {};
    const seen: { auth?: Readonly<Record<string, string | null>>; instagramDuration?: number | null | "unset" } = {};
    const target: ShortsRunTarget = {
      flags: new Set(["publish"]),
      values: {},
      aammdd: spec.date,
      corte: spec,
      corteOutside: undefined,
      corteRevocations: [],
      requireCorteAuth: false,
      replaceRun: false,
      dir,
      editionDirOverride: undefined,
      unwatchedEditionWarning: undefined,
      linkedinTimer: false,
      instagramTimer: false,
      threadsTimer: false,
      writer: "main",
    };
    const phases: ShortsRunPhases = {
      resolveShortsRunTarget: async () => target,
      takeShortsReplaceLock: () => ({ release: () => {} }),
      fetchShortsVideoFromDrive: async () => ({ corte: spec }),
      buildShortsRunPlan: async (input) => {
        seen.instagramDuration = "instagramDuration" in input ? input.instagramDuration : "unset";
        const plan = { aammdd: spec.date, items, owners: [], premises: [], warnings: [], cover: { path: null, destinations: {} } } as unknown as ShortsPlan;
        return {
          plan, config: {}, pages: [], apiVersion: "v1", igApiVersion: "v1", shortsCfg: SHORTS_CFG, igAuthor: null,
          workerUrl: "", workerToken: "", r2: { ready: false, missing: ["R2_*"] }, liCreds: { ok: false, reason: "fake" },
          liApiVersion: "", threadsCreds: null, ytMissing: [], shortCover: { bytes: null, path: null, unreadable: undefined }, bufferOffsetMs: 0,
        } as unknown as Exclude<Awaited<ReturnType<ShortsRunPhases["buildShortsRunPlan"]>>, number>;
      },
      consumeShortsPlanAuthorization: async () => ({ acting: [] }),
      updateShortVideoRedirects: async () => {},
      authorizeCortePublish: (input) => {
        seen.auth = input.destinationVideoHashes;
        return null;
      },
      ensureCorteTimerVideosInR2: async () => null,
      takeCorteManualLock: () => ({ dests: [], busy: null, release: () => {} }),
      sendDestinationItem: async (ctx, it) => {
        sent[it.destination] = { file: ctx.file.toString(), hash: ctx.videoHash, path: ctx.videoPath };
        const entry = { destination: it.destination, status: "scheduled" as const, id: it.destination === "youtube_shorts" ? "FFg5zDZEIeo" : `id-${it.destination}`, scheduled_at: "2026-12-12T15:00:00.000Z", at: AT };
        return { kind: "outcome", outcome: { entry } };
      },
      syncCorteAgendamento: () => undefined as unknown as ReturnType<ShortsRunPhases["syncCorteAgendamento"]>,
    };
    const env = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    const out: string[] = [];
    const [err, log] = [console.error, console.log];
    console.error = (...a: unknown[]) => out.push(a.join(" "));
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    try {
      const code = await main(["ignorado-pelo-fake"], phases);
      const registry = readShortsRegistry(dir, spec.date);
      return { code, sent, seen, out, registry, dir };
    } finally {
      console.error = err;
      console.log = log;
      for (const k of ENV_KEYS) if (env[k] !== undefined) process.env[k] = env[k];
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  }

  it("episódio #2: YouTube e Instagram com a versão deles, Facebook com o vídeo padrão; sha de cada um na autorização e no registro", async () => {
    const spec: CorteSpec = { ...BASE, videos: { youtube_shorts: "yt.mp4", instagram: "ig.mp4" } };
    const r = await run(spec, { "yt.mp4": "mp4-yt", "ig.mp4": "mp4-ig" });
    assert.equal(r.code, 0, r.out.join("\n"));
    assert.equal(r.sent["youtube_shorts"].file, "mp4-yt");
    assert.equal(r.sent["instagram"].file, "mp4-ig");
    assert.equal(r.sent["facebook:diaria"].file, "mp4-tiktok");
    assert.equal(r.sent["instagram"].hash, sha("mp4-ig"));
    assert.ok(r.sent["instagram"].path.endsWith("ig.mp4"));
    assert.deepEqual(r.seen.auth, { youtube_shorts: sha("mp4-yt"), instagram: sha("mp4-ig") });
    assert.equal(r.seen.instagramDuration, null, "o plano recebe a duração do vídeo do Instagram (MP4 fake: ilegível)");
    const byDest = Object.fromEntries(r.registry.entries.map((e) => [e.destination, e]));
    assert.equal(byDest["youtube_shorts"].video_sha256, sha("mp4-yt"));
    assert.equal(byDest["instagram"].video_sha256, sha("mp4-ig"));
    assert.equal(byDest["facebook:diaria"].video_sha256, sha("mp4-tiktok"));
    const json = JSON.parse(r.out.find((l) => l.startsWith("{") && l.includes('"dry_run": false'))!);
    assert.deepEqual(Object.keys(json.corte_videos).sort(), ["instagram", "youtube_shorts"]);
  });

  it("sem videos no corte: todo destino sobe o vídeo padrão e o plano não recebe duração própria", async () => {
    const r = await run(BASE, {});
    assert.equal(r.code, 0, r.out.join("\n"));
    for (const d of ["facebook:diaria", "instagram", "youtube_shorts"]) assert.equal(r.sent[d].file, "mp4-tiktok", d);
    assert.equal(r.seen.auth, undefined);
    assert.equal(r.seen.instagramDuration, "unset");
  });

  it("vídeo próprio ausente: nada é enviado e a rodada sai 1 (nunca cai no vídeo padrão)", async () => {
    const r = await run({ ...BASE, videos: { instagram: "sumiu.mp4" } }, {});
    assert.equal(r.code, 1);
    assert.deepEqual(r.sent, {});
    assert.match(r.out.join("\n"), /vídeo próprio ausente: instagram/);
  });

  it("#15322: vídeo próprio ausente de destino fora do plano (--only) ou pulado não segura os demais", async () => {
    const spec: CorteSpec = { ...BASE, videos: { youtube_shorts: "sumiu-yt.mp4", tiktok: "sumiu-tt.mp4", instagram: "ig.mp4" } };
    const publish = (destination: string) => ({ destination, mode: "api", action: "publish", caption: "legenda", scheduledAt: null }) as ShortsPlanItem;
    const items: ShortsPlanItem[] = [publish("instagram"), { destination: "youtube_shorts", mode: "api", action: "skip_done" }];
    const r = await run(spec, { "ig.mp4": "mp4-ig" }, items);
    assert.equal(r.code, 0, r.out.join("\n"));
    assert.deepEqual(Object.keys(r.sent), ["instagram"]);
    assert.equal(r.sent["instagram"].file, "mp4-ig");
    assert.doesNotMatch(r.out.join("\n"), /vídeo próprio ausente/);
    // O destino do plano com o arquivo ausente continua recusando.
    const r2 = await run(spec, { "ig.mp4": "mp4-ig" }, [publish("instagram"), publish("tiktok")]);
    assert.equal(r2.code, 1);
    assert.deepEqual(r2.sent, {});
    assert.match(r2.out.join("\n"), /vídeo próprio ausente: tiktok/);
  });

  it("destino desconhecido em videos recusa a rodada antes do envio", async () => {
    const r = await run({ ...BASE, videos: { youtube: "yt.mp4" } }, { "yt.mp4": "mp4-yt" });
    assert.equal(r.code, 2);
    assert.deepEqual(r.sent, {});
  });

  it("shortsSendContextForDestination: o upload do destino com vídeo próprio vai na chave e com os bytes dele", async () => {
    const uploads: string[] = [];
    const base = { corte: { ...BASE, videos: { instagram: "ig.mp4" } }, file: Buffer.from("padrão"), videoPath: "/p", videoHash: "h" } as unknown as ShortsSendContext;
    const videos = new Map([["instagram", { path: "/ig.mp4", file: Buffer.from("ig"), hash: sha("ig"), duration: 30 }]]);
    const up = async (key: string, bytes: Buffer) => {
      uploads.push(`${key}:${bytes.toString()}`);
      return key;
    };
    const ig = shortsSendContextForDestination(base, "instagram", videos, up);
    await ig.uploadVideo();
    await ig.uploadVideoAt("outra");
    assert.deepEqual(uploads, [`shorts/cortes/${SLUG}--instagram.mp4:ig`, "outra:ig"]);
    assert.equal(shortsSendContextForDestination(base, "x", videos, up), base, "destino sem vídeo próprio recebe o contexto da rodada");
  });
});
