/**
 * test/shorts-corte-video-destino-ausente-15322.test.ts (#15322)
 *
 * Vídeo por destino do corte (#15310): o arquivo próprio ausente de QUALQUER
 * destino barrava todos. Cenário da issue: corte com `_Youtube_V1.mp4` e
 * `_Instagram_V1.mp4`, publicado no Neo; o OneDrive não traz o mp4 do YouTube
 * ao 300 e o timer (Instagram, LinkedIn e Threads pessoais) alarmava
 * `missing-video` por um arquivo que não é dele. E a rede do R2 (#12473) não
 * baixava o `_Instagram_V1`, que está em `shorts/cortes/{slug}--instagram.mp4`.
 * Sem rede (R2 falso), sem publicar nada.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCorteTimerFor, type CorteTimerAlarmKey } from "../scripts/shorts-corte-timer.ts";
import {
  CORTE_SPEC_FILE,
  corteContentCheck,
  corteDestinationVideoR2Key,
  corteR2Key,
  parseCorteSpec,
  withCortePublishAuthorization,
  type CorteSpec,
} from "../scripts/lib/diaria/short-corte.ts";
import { corteContentFingerprint } from "../scripts/lib/diaria/corte-content.ts";
import { corteHasMissingApprovedFiles, recoverCorteFilesFromR2, type CorteR2RecoverDeps } from "../scripts/lib/diaria/corte-r2-recover.ts";
import { corteRunAuthorizationError, prepareCorteRun, recordCortePublishAuthorization } from "../scripts/publish-shorts/corte.ts";
import { corteMissingDestinationVideos } from "../scripts/publish-shorts/run.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const AT = "2026-12-11T21:00:00.000Z"; // 18:00 BRT
const at = (ms: number) => new Date(Date.parse(AT) + ms);
const BASE: CorteSpec = { slug: "ia-em-1-minuto-2", date: "261211", hhmm: "18:00", title: "IA em 1 minuto #2", hook: "Gancho.", video: "tiktok.mp4" };
const KNOWN = new Set(["youtube_shorts", "facebook:diaria", "instagram", "linkedin_profile", "threads_profile", "tiktok", "x"]);
const CONFIG = {
  publishing: {
    shorts: {
      facebook_pages: ["diaria"],
      instagram: true,
      linkedin_profile: true,
      linkedin_page_repost: false,
      x: false,
      threads_profile: true,
      linkedin_profile_via_timer: true,
      threads_profile_via_timer: true,
      instagram_backend: "timer-300",
      instagram_api_max_seconds_by_account: { diaria: null },
      corte_via_timer: true,
    },
  },
};
const readSpec = (dir: string) => parseCorteSpec(readFileSync(join(dir, CORTE_SPEC_FILE), "utf8"), "corte.json");

describe("#15322 conferência de conteúdo só com os destinos da execução", () => {
  const CONTENT = { video_sha256: sha("tiktok"), cover_sha256: null };
  const VIDEOS = { youtube_shorts: sha("yt"), instagram: sha("ig") };
  const approved = withCortePublishAuthorization(BASE, ["instagram", "youtube_shorts", "threads_profile"], { ...CONTENT, videos_sha256: VIDEOS }, AT).spec;

  it("corteContentCheck: ausente fora do escopo não é missing; dentro do escopo é; sem escopo, todos contam", () => {
    const semYt = { ...CONTENT, videos_sha256: { ...VIDEOS, youtube_shorts: null } };
    assert.equal(corteContentCheck(approved.publish_confirmed_content, semYt, ["instagram", "threads_profile"]).kind, "ok");
    assert.equal(corteContentCheck(approved.publish_confirmed_content, semYt, ["youtube_shorts"]).kind, "missing");
    assert.equal(corteContentCheck(approved.publish_confirmed_content, semYt).kind, "missing", "sem escopo: o comportamento do #15310");
    // Vídeo do destino do escopo trocado segue changed.
    const igNovo = { ...CONTENT, videos_sha256: { youtube_shorts: null, instagram: sha("ig-v2") } };
    assert.equal(corteContentCheck(approved.publish_confirmed_content, igNovo, ["instagram"]).kind, "changed");
    // #15668: escopo só com vídeo próprio não confere o vídeo comum (nenhum deles o publica).
    assert.equal(corteContentCheck(approved.publish_confirmed_content, { ...semYt, video_sha256: sha("outro") }, ["instagram"]).kind, "ok");
  });

  it("filho do timer: --only sem o YouTube publica com o mp4 do YouTube ausente nesta máquina", () => {
    const semYt = { ...CONTENT, videos_sha256: { ...VIDEOS, youtube_shorts: null } };
    assert.equal(corteRunAuthorizationError(approved, ["instagram", "threads_profile"], semYt), null);
    assert.equal(corteRunAuthorizationError(approved, ["youtube_shorts"], semYt)?.refused, "missing-content");
  });

  it("recordCortePublishAuthorization: --only x grava com o vídeo do tiktok ausente (fora da impressão digital); o do x ausente recusa", () => {
    const root = mkdtempSync(join(tmpdir(), "corte-15322-"));
    const dir = join(root, BASE.slug);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify({ ...BASE, videos: { tiktok: "sumiu.mp4", x: "x.mp4" } }, null, 2));
    try {
      const content = { ...CONTENT, videos_sha256: { tiktok: null, x: sha("x") } };
      recordCortePublishAuthorization(dir, "x", KNOWN, content, AT, () => {});
      const spec = readSpec(dir); // o parse recusa sha null: gravar null quebraria o corte.json
      assert.deepEqual(spec.publish_confirmed_destinations, ["x"]);
      assert.deepEqual(spec.publish_confirmed_content?.videos_sha256, { x: sha("x") });
      assert.throws(() => recordCortePublishAuthorization(dir, "x", KNOWN, { ...CONTENT, videos_sha256: { tiktok: sha("t"), x: null } }, AT, () => {}), /vídeo próprio ausente para x/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("corteMissingDestinationVideos: só destinos que o plano envia; fora do plano ou skip_* não contam", () => {
    const videos = new Map([
      ["youtube_shorts", { path: "/yt.mp4", file: null }],
      ["tiktok", { path: "/tt.mp4", file: null }],
      ["instagram", { path: "/ig.mp4", file: Buffer.from("ig") }],
      ["x", { path: "/x.mp4", file: null }],
    ]);
    const items = [
      { destination: "instagram", action: "publish" as const },
      { destination: "youtube_shorts", action: "skip_done" as const },
      { destination: "x", action: "guided" as const },
    ];
    assert.deepEqual(corteMissingDestinationVideos(videos, items).map(([d]) => d), ["x"]);
  });
});

/** R2 falso: responde o GET assinado pela chave do objeto. */
function fakeR2(objects: Record<string, string>): { deps: CorteR2RecoverDeps; keys: string[] } {
  const keys: string[] = [];
  const deps: CorteR2RecoverDeps = {
    config: { accountId: "acc", accessKeyId: "k", secretAccessKey: "s", bucket: "diaria-shorts" },
    now: () => new Date(AT),
    fetch: async (url) => {
      const key = decodeURIComponent(new URL(url).pathname.replace(/^\/diaria-shorts\//, ""));
      keys.push(key);
      const obj = objects[key];
      return obj === undefined ? new Response("NoSuchKey", { status: 404 }) : new Response(obj, { status: 200 });
    },
  };
  return { deps, keys };
}

/** Corte do episódio com YouTube e Instagram próprios, autorizado no Neo; depois o OneDrive não traz os mp4 próprios. */
function corteEpisodio(): string {
  const root = mkdtempSync(join(tmpdir(), "corte-15322-timer-"));
  const dir = join(root, BASE.slug);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, BASE.video), "mp4-tiktok");
  writeFileSync(join(dir, "yt.mp4"), "mp4-yt");
  writeFileSync(join(dir, "ig.mp4"), "mp4-ig");
  prepareCorteRun({
    slug: BASE.slug,
    dir,
    values: { date: BASE.date, at: BASE.hhmm, title: BASE.title, hook: BASE.hook, video: join(dir, BASE.video), "video-for": `youtube_shorts=${join(dir, "yt.mp4")},instagram=${join(dir, "ig.mp4")}` },
    positionalDate: "",
    log: () => {},
  });
  recordCortePublishAuthorization(dir, "youtube_shorts,instagram,threads_profile", KNOWN, corteContentFingerprint(dir, readSpec(dir)), "2026-12-11T20:54:00.000Z", () => {});
  rmSync(join(dir, "yt.mp4"));
  rmSync(join(dir, "ig.mp4"));
  return dir;
}

type Alarm = { destination: string; key: CorteTimerAlarmKey; reason: string };
const runDeps = (r2: CorteR2RecoverDeps | { missing: string[] } | null, calls: string[][], alarms: Alarm[]) => ({
  config: CONFIG,
  now: at(10 * 60_000),
  runScript: (args: string[]) => {
    calls.push(args);
    const only = args[args.indexOf("--only") + 1].split(",");
    const results = only.map((destination) => ({ destination, ok: true, entry: { destination, status: "published", id: "p", at: AT } }));
    return { status: 0, stdout: JSON.stringify({ results }), stderr: "" };
  },
  notify: { cwd: "/nao-usado" },
  alarm: async (_d: string, _s: CorteSpec, destination: string, key: CorteTimerAlarmKey, reason: string) => {
    alarms.push({ destination, key, reason });
    return true;
  },
  r2,
});

describe("#15322 timer do corte: vídeo por destino e a rede do R2", () => {
  it("cenário da issue: mp4 do YouTube e do Instagram ausentes; o do Instagram volta do R2, o do YouTube nem é pedido, e o timer publica", async () => {
    const dir = corteEpisodio();
    try {
      const spec = readSpec(dir);
      const igKey = corteDestinationVideoR2Key(spec, "instagram");
      assert.equal(igKey, `shorts/cortes/${BASE.slug}--instagram.mp4`);
      const { deps, keys } = fakeR2({ [igKey]: "mp4-ig", [corteDestinationVideoR2Key(spec, "youtube_shorts")]: "mp4-yt" });
      const calls: string[][] = [];
      const alarms: Alarm[] = [];
      const code = await runCorteTimerFor(dir, false, runDeps(deps, calls, alarms));
      assert.deepEqual(alarms, []);
      assert.equal(calls.length, 1, "publica depois de recuperar o vídeo do Instagram");
      assert.equal(readFileSync(join(dir, "ig.mp4"), "utf8"), "mp4-ig");
      assert.deepEqual(keys, [igKey], "o vídeo do YouTube (fora desta execução) não é baixado");
      assert.equal(code, 0);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("só o mp4 do YouTube ausente e execução sem os R2_*: não é 'mal configurada', publica", async () => {
    const dir = corteEpisodio();
    try {
      writeFileSync(join(dir, "ig.mp4"), "mp4-ig");
      const calls: string[][] = [];
      const alarms: Alarm[] = [];
      const code = await runCorteTimerFor(dir, false, runDeps({ missing: ["R2_ACCOUNT_ID"] }, calls, alarms));
      assert.deepEqual(alarms, []);
      assert.equal(calls.length, 1);
      assert.equal(code, 0);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("recoverCorteFilesFromR2: o vídeo do destino vem da chave dele, conferido pelo sha aprovado; escopo filtra", async () => {
    const dir = corteEpisodio();
    try {
      const spec = readSpec(dir);
      assert.equal(corteHasMissingApprovedFiles(dir, spec, ["threads_profile"]), false, "o comum e a capa estão; os próprios são de outros destinos");
      assert.equal(corteHasMissingApprovedFiles(dir, spec, ["instagram"]), true);
      assert.equal(corteHasMissingApprovedFiles(dir, spec), true);
      const { deps, keys } = fakeR2({ [corteDestinationVideoR2Key(spec, "instagram")]: "mp4-de-outro-export", [corteR2Key(spec.slug, "video")]: "mp4-tiktok" });
      const out = await recoverCorteFilesFromR2(dir, spec, deps);
      assert.deepEqual(
        out.map((o) => [o.destination, o.kind]),
        [["instagram", "failed"], ["youtube_shorts", "failed"]],
      );
      assert.match(out[0].kind === "failed" ? out[0].reason : "", /não é o arquivo aprovado/);
      assert.match(out[1].kind === "failed" ? out[1].reason : "", /objeto não está no R2/);
      assert.deepEqual(keys, [corteDestinationVideoR2Key(spec, "instagram"), corteDestinationVideoR2Key(spec, "youtube_shorts")]);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });
});
