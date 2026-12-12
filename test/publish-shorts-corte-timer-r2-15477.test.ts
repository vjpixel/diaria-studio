/**
 * test/publish-shorts-corte-timer-r2-15477.test.ts (#15477)
 *
 * 12/12/2026: `quiz-e-dica-1-v2` saiu com `publish-shorts.ts --corte ...
 * --publish`. A rodada manual publicou só o Facebook (vídeo direto na Graph
 * API, sem R2); YouTube, Instagram, LinkedIn e Threads ficaram com o timer
 * `Diaria-Shorts-Cortes` do 300. O upload ao R2 da rodada é preguiçoso (só
 * quando um destino DESTA rodada usa a URL), então nada subiu; às 18:00 o
 * timer não achou os mp4 (não chegam pelo `data/`), foi ao R2 e recebeu
 * "objeto não está no R2" para `shorts/cortes/quiz-e-dica-1-v2.mp4`,
 * `--instagram.mp4` e `--youtube_shorts.mp4`: 4 alarmes `missing-video`.
 *
 * Estes testes travam: a rodada manual do corte sobe ao R2, ANTES do "pode
 * publicar", o vídeo comum e o vídeo próprio de cada destino do timer, e
 * recusa a rodada (nada publicado, nada autorizado) se o upload falhar.
 * Sem rede nem R2 real: o upload é fake.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CORTE_SPEC_FILE, CORTE_TIMER_TASK, corteDestinationVideoR2Key, corteR2Key, type CorteSpec } from "../scripts/lib/diaria/short-corte.ts";
import { corteTimerR2Uploads, ensureCorteTimerVideosInR2 } from "../scripts/publish-shorts/run-corte.ts";
import { main, type ShortsRunPhases } from "../scripts/publish-shorts/run.ts";
import type { ShortsRunTarget } from "../scripts/publish-shorts/run-args.ts";
import { shortsResult } from "../scripts/publish-shorts/send-context.ts";
import type { ShortsDestinationOwner, ShortsPlan, ShortsPlanItem } from "../scripts/publish-shorts/_shared.ts";
import { loadShortsConfig } from "../scripts/lib/diaria/short-video.ts";

const ROOT = join(import.meta.dirname, "..");
const SHORTS_CFG = loadShortsConfig(JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")));
const SLUG = "quiz-e-dica-1-v2";
const SPEC: CorteSpec = {
  slug: SLUG, date: "261212", hhmm: "18:00", title: "Quiz e dica #1", hook: "Gancho. Segunda frase.",
  video: "tiktok.mp4", videos: { youtube_shorts: "yt.mp4", instagram: "ig.mp4" },
};
const TIMER_DESTS = ["youtube_shorts", "instagram", "linkedin_profile", "threads_profile", "linkedin_page_repost"];
const timerOwner = (destination: string): ShortsDestinationOwner => ({
  destination, action: "skip_delegated", by: "timer-300", task: CORTE_TIMER_TASK, note: "timer do corte",
});
const OWNERS = TIMER_DESTS.map(timerOwner);
const VIDEOS = new Map<string, { file: Buffer | null }>([
  ["youtube_shorts", { file: Buffer.from("mp4-yt") }],
  ["instagram", { file: Buffer.from("mp4-ig") }],
]);
const COMMON = Buffer.from("mp4-tiktok");

describe("#15477 corteTimerR2Uploads (puro)", () => {
  it("só Facebook manual + destinos do timer: vídeo comum e o vídeo próprio de cada versão, uma entrada por chave", () => {
    const ups = corteTimerR2Uploads({ corte: SPEC, owners: OWNERS, file: COMMON, destinationVideos: VIDEOS });
    const byKey = Object.fromEntries(ups.map((u) => [u.key, { bytes: u.bytes.toString(), destinations: u.destinations }]));
    assert.deepEqual(byKey, {
      [corteR2Key(SLUG, "video")]: { bytes: "mp4-tiktok", destinations: ["linkedin_profile", "threads_profile", "linkedin_page_repost"] },
      [corteDestinationVideoR2Key(SPEC, "youtube_shorts")]: { bytes: "mp4-yt", destinations: ["youtube_shorts"] },
      [corteDestinationVideoR2Key(SPEC, "instagram")]: { bytes: "mp4-ig", destinations: ["instagram"] },
    });
    // As chaves exatas do alarme da issue.
    assert.deepEqual(ups.map((u) => u.key).sort(), [
      "shorts/cortes/quiz-e-dica-1-v2--instagram.mp4",
      "shorts/cortes/quiz-e-dica-1-v2--youtube_shorts.mp4",
      "shorts/cortes/quiz-e-dica-1-v2.mp4",
    ]);
  });

  it("nenhum destino com o timer do corte: nada a subir", () => {
    const owners: ShortsDestinationOwner[] = [
      { destination: "instagram", action: "pending_schedule", by: "agent-scheduled-task", note: "skill" },
      { destination: "linkedin_profile", action: "skip_delegated", by: "timer-300", task: "Diaria-Shorts-LinkedIn-Profile", note: "timer da edição" },
    ];
    assert.deepEqual(corteTimerR2Uploads({ corte: SPEC, owners, file: COMMON, destinationVideos: VIDEOS }), []);
  });

  it("corte sem vídeo por destino: só a chave comum", () => {
    const spec: CorteSpec = { ...SPEC, videos: undefined };
    const ups = corteTimerR2Uploads({ corte: spec, owners: OWNERS, file: COMMON, destinationVideos: new Map() });
    assert.deepEqual(ups.map((u) => [u.key, u.bytes.toString()]), [[corteR2Key(SLUG, "video"), "mp4-tiktok"]]);
  });

  it("vídeo próprio ausente: não sobe o vídeo comum na chave do destino (a autorização recusa depois)", () => {
    const videos = new Map<string, { file: Buffer | null }>([["youtube_shorts", { file: null }], ["instagram", { file: Buffer.from("mp4-ig") }]]);
    const ups = corteTimerR2Uploads({ corte: SPEC, owners: OWNERS, file: COMMON, destinationVideos: videos });
    assert.ok(!ups.some((u) => u.key === corteDestinationVideoR2Key(SPEC, "youtube_shorts")));
  });
});

describe("#15477 ensureCorteTimerVideosInR2", () => {
  const base = { corte: SPEC, owners: OWNERS, file: COMMON, destinationVideos: VIDEOS, log: () => {} };

  it("sobe cada chave com os bytes dela e segue (null)", async () => {
    const put: Record<string, string> = {};
    const r = await ensureCorteTimerVideosInR2({ ...base, requireCorteAuth: false, upload: async (k, b) => ((put[k] = b.toString()), `https://r2/${k}`) });
    assert.equal(r, null);
    assert.deepEqual(put, {
      "shorts/cortes/quiz-e-dica-1-v2.mp4": "mp4-tiktok",
      "shorts/cortes/quiz-e-dica-1-v2--youtube_shorts.mp4": "mp4-yt",
      "shorts/cortes/quiz-e-dica-1-v2--instagram.mp4": "mp4-ig",
    });
  });

  it("upload falha (inclusive R2 não configurado, que lança na hora): recusa com 1 e a mensagem cita a chave", async () => {
    const lines: string[] = [];
    const r = await ensureCorteTimerVideosInR2({
      ...base, requireCorteAuth: false, log: (l) => lines.push(l),
      upload: () => {
        throw new Error("R2 não configurado (R2_ACCOUNT_ID)");
      },
    });
    assert.equal(r, 1);
    assert.match(lines.join("\n"), /shorts\/cortes\/quiz-e-dica-1-v2\.mp4.*não subiu ao R2.*nada publicado/);
  });

  it("filho do timer (--require-corte-authorization): não sobe nada", async () => {
    let calls = 0;
    const r = await ensureCorteTimerVideosInR2({ ...base, requireCorteAuth: true, upload: async () => (calls++, "") });
    assert.equal(r, null);
    assert.equal(calls, 0);
  });
});

describe("#15477 main: rodada manual do corte que só publica o Facebook", () => {
  async function run(opts: { failUpload?: boolean } = {}) {
    const root = mkdtempSync(join(tmpdir(), "corte-15477-"));
    const dir = join(root, SLUG);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(SPEC, null, 2));
    writeFileSync(join(dir, "tiktok.mp4"), "mp4-tiktok");
    writeFileSync(join(dir, "yt.mp4"), "mp4-yt");
    writeFileSync(join(dir, "ig.mp4"), "mp4-ig");
    const items: ShortsPlanItem[] = [
      { destination: "facebook:diaria", mode: "api", action: "publish", caption: "legenda", scheduledAt: "2026-12-12T21:00:00.000Z" } as ShortsPlanItem,
      ...TIMER_DESTS.map((destination) => ({ destination, mode: "api", action: "skip_delegated", detail: "timer do corte" }) as unknown as ShortsPlanItem),
    ];
    const calls: string[] = [];
    const put: Record<string, string> = {};
    const target: ShortsRunTarget = {
      flags: new Set(["publish"]), values: {}, aammdd: SPEC.date, corte: SPEC, corteOutside: undefined, corteRevocations: [],
      requireCorteAuth: false, replaceRun: false, dir, editionDirOverride: undefined, unwatchedEditionWarning: undefined,
      linkedinTimer: false, instagramTimer: false, threadsTimer: false, writer: "main",
    };
    const phases: ShortsRunPhases = {
      resolveShortsRunTarget: async () => target,
      takeShortsReplaceLock: () => ({ release: () => {} }),
      fetchShortsVideoFromDrive: async () => ({ corte: SPEC }),
      buildShortsRunPlan: async () => {
        const plan = { aammdd: SPEC.date, items, owners: OWNERS, premises: [], warnings: [], cover: { path: null, destinations: {} } } as unknown as ShortsPlan;
        return {
          plan, config: {}, pages: [], apiVersion: "v1", igApiVersion: "v1", shortsCfg: SHORTS_CFG, igAuthor: null,
          workerUrl: "", workerToken: "", r2: { ready: false, missing: ["R2_*"] }, liCreds: { ok: false, reason: "fake" },
          liApiVersion: "", threadsCreds: null, ytMissing: [], shortCover: { bytes: null, path: null, unreadable: undefined }, bufferOffsetMs: 0,
        } as unknown as Exclude<Awaited<ReturnType<ShortsRunPhases["buildShortsRunPlan"]>>, number>;
      },
      consumeShortsPlanAuthorization: async () => ({ acting: [] }),
      updateShortVideoRedirects: async () => {},
      // A fase REAL, com o upload trocado por um fake (o da rodada exige R2 configurado e rede).
      ensureCorteTimerVideosInR2: async (input) => {
        calls.push("r2-timer");
        return ensureCorteTimerVideosInR2({
          ...input,
          upload: async (k, b) => {
            if (opts.failUpload) throw new Error("HTTP 500");
            put[k] = b.toString();
            return `https://r2/${k}`;
          },
        });
      },
      authorizeCortePublish: () => {
        calls.push("authorize");
        return null;
      },
      takeCorteManualLock: () => ({ dests: [], busy: null, release: () => {} }),
      sendDestinationItem: async (_ctx, it) => {
        calls.push(`send:${it.destination}`);
        return { kind: "settled", marker: "clear", result: shortsResult.sent(it.destination, { destination: it.destination, status: "scheduled", id: "FB1", scheduled_at: "2026-12-12T21:00:00.000Z", at: new Date().toISOString() }) };
      },
      syncCorteAgendamento: () => undefined as unknown as ReturnType<ShortsRunPhases["syncCorteAgendamento"]>,
    };
    const out: string[] = [];
    const [err, log] = [console.error, console.log];
    console.error = (...a: unknown[]) => out.push(a.join(" "));
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    try {
      const code = await main(["ignorado-pelo-fake"], phases);
      return { code, calls, put, out };
    } finally {
      console.error = err;
      console.log = log;
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("sobe os mp4 de cada versão para o timer ANTES do \"pode publicar\" e do envio do Facebook", async () => {
    const r = await run();
    assert.equal(r.code, 0, r.out.join("\n"));
    assert.deepEqual(r.put, {
      "shorts/cortes/quiz-e-dica-1-v2.mp4": "mp4-tiktok",
      "shorts/cortes/quiz-e-dica-1-v2--youtube_shorts.mp4": "mp4-yt",
      "shorts/cortes/quiz-e-dica-1-v2--instagram.mp4": "mp4-ig",
    });
    assert.deepEqual(r.calls, ["r2-timer", "authorize", "send:facebook:diaria"]);
  });

  it("upload falha: a rodada sai 1 sem gravar o \"pode publicar\" nem publicar o Facebook", async () => {
    const r = await run({ failUpload: true });
    assert.equal(r.code, 1);
    assert.deepEqual(r.calls, ["r2-timer"]);
  });
});
