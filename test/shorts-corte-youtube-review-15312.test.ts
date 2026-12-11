/**
 * test/shorts-corte-youtube-review-15312.test.ts (#15227, review da PR #15312)
 *
 * Findings do review pré-merge do comentário do Short e do YouTube do corte pelo
 * timer do 300: registro unido (A), Short não público (B), id ilegível (C),
 * bloqueios com aviso único (D), estado ilegível (E), credenciais (F), aviso do
 * `--youtube-comment-file` sem timer (G), plano sem credencial local (H) e a
 * vigia externa do `Diaria-Shorts-Cortes` (I). Sem rede.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCorteTimerAlarm,
  corteAlarmSeverity,
  corteCommentMissingCredentials,
  defaultCorteYoutubeCommentDeps,
  interpretCorteTimerOutput,
  runCorteYoutubeCommentFor,
  type CorteTimerRunDeps,
} from "../scripts/shorts-corte-timer.ts";
import { planShortsPublish } from "../scripts/publish-shorts/plan.ts";
import { prepareCorteRun } from "../scripts/publish-shorts/corte.ts";
import { CORTE_SPEC_FILE, type CorteSpec } from "../scripts/lib/diaria/short-corte.ts";
import {
  CORTE_YT_COMMENT_STATE_FILE,
  CorteYoutubeCommentStateError,
  decideCorteYoutubeComment,
  runCorteYoutubeCommentStep,
  youtubeVideoIdFromEntry,
  type CorteYoutubeCommentDeps,
} from "../scripts/lib/diaria/corte-youtube-comment.ts";
import { corteWatchAlarmStateFile } from "../scripts/lib/diaria/corte-owner-watch.ts";
import { runInstagramTimer, type InstagramTimerRunDeps } from "../scripts/shorts-instagram-timer.ts";
import { YOUTUBE_STATE_REREAD_WARNING } from "../scripts/lib/diaria/youtube-upload.ts";
import type { ShortPublishedEntry } from "../scripts/lib/diaria/short-video.ts";
import type { CommentAttempt, YouTubeCommentNotice } from "../scripts/lib/diaria/youtube-comment.ts";
import type { GhSpawnResult } from "../scripts/lib/shared/gh-run.ts";

const SLUG = "ia-em-1-minuto-4";
const AT = "2026-12-12T15:00:00.000Z"; // 12:00 BRT de 261212
const at = (ms: number) => new Date(Date.parse(AT) + ms);
const MIN = 60_000;
const H = 3_600_000;
const OLD_ID = "OLDvideo_01";
const NEW_ID = "NEWvideo_02";
const COMMENT = "Link da aula: https://diar.ia.br/aula";

const shorts = {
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
  corte_youtube_via_timer: true,
};
const CONFIG = { publishing: { shorts } };
const SPEC: CorteSpec = {
  slug: SLUG, date: "261212", hhmm: "12:00", title: "IA em 1 minuto #4", hook: "O que muda quando a IA lembra de você.", video: `corte-${SLUG}.mp4`,
  publish_confirmed_at: "2026-12-11T20:00:00.000Z",
  publish_confirmed_destinations: ["youtube_shorts", "instagram"],
  publish_confirmed_content: { video_sha256: createHash("sha256").update("mp4").digest("hex"), cover_sha256: null },
  youtube_comment: COMMENT,
};
const ytEntry = (over: Partial<ShortPublishedEntry> = {}): ShortPublishedEntry => ({
  destination: "youtube_shorts", status: "published", id: NEW_ID, url: `https://youtube.com/shorts/${NEW_ID}`, at: at(5 * MIN).toISOString(), scheduled_at: null, ...over,
});

function corteDir(files: Record<string, unknown> = { "06-shorts-published.json": { aammdd: SPEC.date, entries: [ytEntry()] } }, spec: CorteSpec = SPEC): string {
  const root = mkdtempSync(join(tmpdir(), "corte-yt-15312-"));
  const dir = join(root, SLUG);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(spec));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, "_internal", name), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
}
function fakeDeps(now: Date, attempts: CommentAttempt[] = [], deliverOk: boolean[] = []) {
  const calls = { attempt: [] as string[], deliver: [] as YouTubeCommentNotice[] };
  const deps: CorteYoutubeCommentDeps = {
    now: () => now,
    attempt: async (videoId) => {
      calls.attempt.push(videoId);
      return attempts.shift() ?? { kind: "wait", reason: "sem mais respostas no teste" };
    },
    deliver: async (n) => {
      calls.deliver.push(n);
      return deliverOk.shift() ?? true;
    },
  };
  return { deps, calls };
}
const runFor = (dir: string, now: Date, yt: CorteYoutubeCommentDeps, extra: Partial<CorteTimerRunDeps> = {}) =>
  runCorteYoutubeCommentFor(dir, false, { config: CONFIG, now, runScript: () => ({ status: 0, stdout: "{}", stderr: "" }), notify: { cwd: dir }, ...extra }, yt);

describe("#15312 A: o comentário usa o registro unido e filtrado", () => {
  it("cópia de conflito com o Short mais novo: comenta no vídeo do registro unido, não no primeiro arquivo", async () => {
    const dir = corteDir({
      "06-shorts-published.json": { aammdd: SPEC.date, entries: [ytEntry({ id: OLD_ID, url: `https://youtube.com/shorts/${OLD_ID}`, at: at(2 * MIN).toISOString() })] },
      "06-shorts-published.conflito-Neo-2.json": { aammdd: SPEC.date, entries: [ytEntry({ at: at(9 * MIN).toISOString() })] },
    });
    const { deps, calls } = fakeDeps(at(20 * MIN), [{ kind: "posted", commentId: "c1" }]);
    assert.equal(await runFor(dir, at(20 * MIN), deps), 0);
    assert.deepEqual(calls.attempt, [NEW_ID]);
  });

  it("Short agendado trocado pelo --replace-scheduled (06-shorts-replaced.json) não é comentado", async () => {
    const dir = corteDir({
      "06-shorts-published.json": { aammdd: SPEC.date, entries: [ytEntry({ id: OLD_ID, url: undefined, status: "scheduled", scheduled_at: AT })] },
      "06-shorts-replaced.json": { replaced: [{ destination: "youtube_shorts", id: OLD_ID, old_id: OLD_ID, at: AT }] },
    });
    const { deps, calls } = fakeDeps(at(20 * MIN));
    assert.equal(await runFor(dir, at(20 * MIN), deps), 0);
    assert.deepEqual(calls.attempt, []);
  });
});

describe("#15312 B: Short enviado mas não público", () => {
  const entry = ytEntry();
  const warn = `${YOUTUBE_STATE_REREAD_WARNING} draft: privado sem agendamento`;
  const out = (warnings?: string[]) => JSON.stringify({ results: [{ destination: "youtube_shorts", ok: true, entry, ...(warnings ? { warnings } : {}) }] });

  it("estado relido diferente de público vira alarme próprio (nunca done), sem retry", () => {
    const [o] = interpretCorteTimerOutput(0, out([warn]), ["youtube_shorts"]);
    assert.equal(o.kind, "alarm");
    assert.equal(o.kind === "alarm" && o.key, "published-not-public");
    const [ok] = interpretCorteTimerOutput(0, out(), ["youtube_shorts"]);
    assert.equal(ok.kind, "done");
    // Outros avisos (capa, áudio) não alarmam.
    const [capa] = interpretCorteTimerOutput(0, out(["capa não aplicada (x)"]), ["youtube_shorts"]);
    assert.equal(capa.kind, "done");
  });

  it("o alarme manda conferir e publicar no Studio, sem mandar postar de novo", () => {
    const { subject, body } = buildCorteTimerAlarm({ spec: SPEC, destination: "youtube_shorts", key: "published-not-public", reason: "x" });
    assert.match(subject, /published-not-public/);
    assert.match(body, /YouTube Studio/);
    assert.match(body, /NÃO é para postar de novo/);
    assert.equal(corteAlarmSeverity("published-not-public"), "urgente");
  });
});

describe("#15312 C: id do Short ilegível", () => {
  it("aceita o id da URL do Studio", () => {
    assert.equal(youtubeVideoIdFromEntry({ id: "x", url: `https://studio.youtube.com/video/${NEW_ID}/edit` }), NEW_ID);
    assert.equal(youtubeVideoIdFromEntry({ id: `https://studio.youtube.com/video/${NEW_ID}/edit` }), NEW_ID);
  });

  it("id ilegível: alarme urgente com o texto, gravado no estado; a 2ª execução não repete; aviso que não chegou é reentregue", async () => {
    const bad = ytEntry({ id: "abc", url: "https://exemplo.com/x" });
    const dir = corteDir({ "06-shorts-published.json": { aammdd: SPEC.date, entries: [bad] } });
    const { deps, calls } = fakeDeps(at(20 * MIN), [], [false, true]);
    assert.equal(await runFor(dir, at(20 * MIN), deps), 1);
    assert.equal(calls.attempt.length, 0);
    assert.equal(calls.deliver[0].channel, "urgente");
    assert.ok(calls.deliver[0].body.includes(COMMENT), "texto para postar à mão");
    const state = JSON.parse(readFileSync(join(dir, CORTE_YT_COMMENT_STATE_FILE), "utf8"));
    assert.equal(state.blocked, "unreadable-id");
    assert.equal(state.notice_delivered, false);
    // Reentrega, sem novo estado nem tentativa.
    assert.equal(await runFor(dir, at(80 * MIN), deps), 0);
    assert.equal(calls.deliver.length, 2);
    assert.equal(JSON.parse(readFileSync(join(dir, CORTE_YT_COMMENT_STATE_FILE), "utf8")).notice_delivered, true);
    // Entregue: silêncio.
    assert.equal(await runFor(dir, at(140 * MIN), deps), 0);
    assert.equal(calls.deliver.length, 2);
  });
});

describe("#15312 D: send_unknown e horizonte de 48 h não saem calados", () => {
  it("send_unknown com comentário pendente: aviso urgente único; depois do --mark o timer comenta", async () => {
    const dir = corteDir({ "06-shorts-published.json": { aammdd: SPEC.date, entries: [ytEntry({ status: "send_unknown", id: "send_unknown-2026-12-12T15:01:00Z", url: undefined })] } });
    const { deps, calls } = fakeDeps(at(20 * MIN), [{ kind: "posted", commentId: "c2" }]);
    assert.equal(await runFor(dir, at(20 * MIN), deps), 0);
    assert.equal(calls.deliver.length, 1);
    assert.equal(calls.deliver[0].channel, "urgente");
    assert.match(calls.deliver[0].body, /--mark youtube_shorts=URL/);
    assert.ok(calls.deliver[0].body.includes(COMMENT));
    assert.equal(await runFor(dir, at(80 * MIN), deps), 0);
    assert.equal(calls.deliver.length, 1, "uma vez só");
    assert.equal(calls.attempt.length, 0);
    // O editor registra o Short (--mark): a entrada muda e o timer volta a comentar.
    writeFileSync(join(dir, "_internal", "06-shorts-published.json"), JSON.stringify({ aammdd: SPEC.date, entries: [ytEntry({ at: at(90 * MIN).toISOString() })] }));
    assert.equal(await runFor(dir, at(100 * MIN), deps), 0);
    assert.deepEqual(calls.attempt, [NEW_ID]);
    assert.equal(calls.deliver.at(-1)!.channel, "email");
  });

  it("passou das 48 h sem estado: aviso urgente único com o texto (nada de skip calado)", async () => {
    const dir = corteDir();
    const now = at(5 * MIN + 49 * H);
    const { deps, calls } = fakeDeps(now);
    assert.equal(await runFor(dir, now, deps), 0);
    assert.equal(calls.attempt.length, 0);
    assert.equal(calls.deliver.length, 1);
    assert.equal(calls.deliver[0].channel, "urgente");
    assert.ok(calls.deliver[0].body.includes(COMMENT));
    assert.equal(JSON.parse(readFileSync(join(dir, CORTE_YT_COMMENT_STATE_FILE), "utf8")).blocked, "horizon");
    assert.equal(await runFor(dir, new Date(now.getTime() + H), deps), 0);
    assert.equal(calls.deliver.length, 1);
  });

  it("decide: com estado em andamento, o horizonte não bloqueia (a janela de 3 h é que alarma)", () => {
    const d = decideCorteYoutubeComment({ spec: SPEC, entries: [ytEntry()], state: null, now: at(10 * MIN) });
    assert.equal(d.kind, "attempt");
  });

  it("o alarme send-unknown do youtube_shorts cita o comentário pendente", () => {
    const a = buildCorteTimerAlarm({ spec: SPEC, destination: "youtube_shorts", key: "send-unknown", reason: "x" });
    assert.match(a.body, /comentário pendente/);
    const { youtube_comment: _c, ...semComentario } = SPEC;
    assert.doesNotMatch(buildCorteTimerAlarm({ spec: semComentario, destination: "youtube_shorts", key: "send-unknown", reason: "x" }).body, /comentário pendente/);
    assert.doesNotMatch(buildCorteTimerAlarm({ spec: SPEC, destination: "instagram", key: "send-unknown", reason: "x" }).body, /comentário pendente/);
  });
});

describe("#15312 E: estado do comentário ilegível", () => {
  it("o passo lança o erro próprio; o timer alarma com chave própria, sem crash e sem retry", async () => {
    const dir = corteDir();
    writeFileSync(join(dir, CORTE_YT_COMMENT_STATE_FILE), "{");
    const { deps, calls } = fakeDeps(at(20 * MIN));
    await assert.rejects(() => runCorteYoutubeCommentStep(dir, SPEC, [ytEntry()], deps), CorteYoutubeCommentStateError);
    const alarms: Array<{ dest: string; key: string; reason: string }> = [];
    const code = await runFor(dir, at(20 * MIN), deps, { alarm: async (_d, _s, dest, key, reason) => { alarms.push({ dest, key, reason }); return true; } });
    assert.equal(code, 0);
    assert.equal(calls.attempt.length, 0);
    assert.equal(alarms.length, 1);
    assert.equal(alarms[0].key, "comment-state-unreadable");
    assert.equal(alarms[0].dest, "youtube_shorts");
    // Alarme não entregue: exit 1 (a próxima execução tenta de novo).
    assert.equal(await runFor(dir, at(20 * MIN), deps, { alarm: async () => false }), 1);
  });

  it("o corpo manda conferir se o comentário existe e consertar ou apagar o arquivo", () => {
    const { body, subject } = buildCorteTimerAlarm({ spec: SPEC, destination: "youtube_shorts", key: "comment-state-unreadable", reason: "x" });
    assert.match(subject, /comment-state-unreadable/);
    assert.match(body, /Confira no vídeo do Short se o comentário já está lá/);
    assert.match(body, /conserte o JSON ou apague o arquivo/);
    assert.ok(body.includes("06-youtube-comment.json"));
  });
});

describe("#15312 F: credenciais YOUTUBE_* ausentes", () => {
  it("comentário: fatal (alarme na hora), nunca wait", async () => {
    const r = corteCommentMissingCredentials({});
    assert.equal(r?.kind, "fatal");
    assert.match((r as { reason: string }).reason, /GOOGLE_CLIENT_ID.*YOUTUBE_CHANNEL_ID/);
    assert.equal(corteCommentMissingCredentials({ GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "b", YOUTUBE_REFRESH_TOKEN: "c", YOUTUBE_CHANNEL_ID: "d" }), null);
    const saved: Record<string, string | undefined> = {};
    for (const k of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "YOUTUBE_REFRESH_TOKEN", "YOUTUBE_CHANNEL_ID"]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    try {
      assert.equal((await defaultCorteYoutubeCommentDeps().attempt(NEW_ID, "t")).kind, "fatal");
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    }
  });

  it("timer: guided no youtube_shorts vira credentials; em outro destino segue publish-failed", () => {
    const items = (d: string) => JSON.stringify({ items: [{ destination: d, action: "guided", detail: "YouTube Studio no Chrome (sem credencial)" }] });
    const [yt] = interpretCorteTimerOutput(0, items("youtube_shorts"), ["youtube_shorts"]);
    assert.equal(yt.kind === "alarm" && yt.key, "credentials");
    const [other] = interpretCorteTimerOutput(0, items("instagram"), ["instagram"]);
    assert.equal(other.kind === "alarm" && other.key, "publish-failed");
  });

  it("a dica de credenciais lista as 4 variáveis do YouTube", () => {
    const { body } = buildCorteTimerAlarm({ spec: SPEC, destination: "youtube_shorts", key: "credentials", reason: "x" });
    for (const v of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "YOUTUBE_REFRESH_TOKEN", "YOUTUBE_CHANNEL_ID"]) assert.ok(body.includes(v), v);
  });
});

describe("#15312 G: --youtube-comment-file sem corte_via_timer", () => {
  function run(corteViaTimer: boolean | undefined): string[] {
    const dir = corteDir();
    const file = join(dir, "comentario.txt");
    writeFileSync(file, "Novo texto\n");
    const logs: string[] = [];
    prepareCorteRun({ slug: SLUG, dir, values: { "youtube-comment-file": file }, positionalDate: SPEC.date, log: (l) => logs.push(l), ...(corteViaTimer === undefined ? {} : { corteViaTimer }) });
    return logs;
  }
  it("avisa que nada vai postar o comentário", () => {
    assert.ok(run(false).some((l) => l.startsWith("[aviso]") && /nada vai postar o comentário/.test(l)));
  });
  it("com o timer ligado (ou config não lida) não avisa", () => {
    assert.ok(!run(true).some((l) => /nada vai postar/.test(l)));
    assert.ok(!run(undefined).some((l) => /nada vai postar/.test(l)));
  });
});

describe("#15312 H: plano do corte sem credencial YOUTUBE_* nesta máquina", () => {
  const base = {
    aammdd: "261212",
    reviewedMd: "",
    config: CONFIG,
    pages: [{ slug: "diaria", enabled: true, pageId: "id-diaria", token: "tok", missing: [], utmContent: null }],
    instagramReady: true,
    published: { aammdd: "261212", entries: [] },
    video: { path: "/videos/corte.mp4", exists: true, sizeBytes: 10 },
    videoDurationSeconds: 55,
    threadsPersonal: { ready: true } as const,
    linkedinPersonal: { ready: true } as const,
    publicVideo: { ready: true } as const,
    corte: { slug: SLUG, hhmm: "12:00", title: SPEC.title, hook: SPEC.hook },
    now: at(-20 * H),
  };
  it("com o Short delegado ao timer, o plano manda pending_schedule (nunca o passo guiado, que sairia em dobro)", () => {
    const p = planShortsPublish({ ...base, youtubeApi: { ready: false, reason: "faltam YOUTUBE_REFRESH_TOKEN" } });
    const yt = p.items.find((i) => i.destination === "youtube_shorts")!;
    assert.equal(yt.action, "pending_schedule");
    assert.ok(!p.warnings.some((w) => /youtube_shorts.*passo guiado/.test(w)), p.warnings.join("\n"));
    assert.equal(p.owners.find((o) => o.destination === "youtube_shorts")?.by, "timer-300");
  });
  it("sem o timer do YouTube (flag desligada), continua guiado", () => {
    const off = { publishing: { shorts: { ...shorts, corte_youtube_via_timer: false } } };
    const p = planShortsPublish({ ...base, config: off, youtubeApi: { ready: false, reason: "faltam YOUTUBE_REFRESH_TOKEN" } });
    assert.equal(p.items.find((i) => i.destination === "youtube_shorts")!.action, "guided");
  });
});

describe("#15312 I: vigia externa do Diaria-Shorts-Cortes", () => {
  function fakeNotify() {
    const issues: { number: number; url: string; title: string; body: string; state: string }[] = [];
    const emails: string[] = [];
    const ghRun = (args: string[]): GhSpawnResult => {
      if (args[0] === "issue" && args[1] === "list") return { status: 0, stdout: JSON.stringify(issues), stderr: "" };
      if (args[0] === "issue" && args[1] === "create") {
        const n = 900 + issues.length;
        issues.push({ number: n, url: `https://github.com/vjpixel/diaria-studio/issues/${n}`, title: args[args.indexOf("--title") + 1] ?? "", body: args[args.indexOf("--body") + 1] ?? "", state: "OPEN" });
        return { status: 0, stdout: `${issues.at(-1)!.url}\n`, stderr: "" };
      }
      if (args[0] === "issue" && (args[1] === "comment" || args[1] === "edit" || args[1] === "reopen")) return { status: 0, stdout: "", stderr: "" };
      throw new Error(`gh inesperado: ${args.join(" ")}`);
    };
    const sendPush = async (m: { subject: string }) => {
      emails.push(m.subject);
      return { ok: true };
    };
    return { issues, emails, deps: { ghRun, sendPush, emailPolicy: "urgent_only" as const, log: () => true } };
  }

  it("timer do corte parado (sem heartbeat) com o Short autorizado e sem registro: o timer do Instagram alarma o youtube_shorts, uma vez", async () => {
    const cortesDir = mkdtempSync(join(tmpdir(), "cortes-15312-"));
    const dir = join(cortesDir, SLUG);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(SPEC));
    const notify = fakeNotify();
    const deps: InstagramTimerRunDeps = {
      config: CONFIG,
      now: at(2 * H),
      lookupInstagramCut: () => ({ kind: "none", reason: "nada" }),
      lookupGenericVertical: () => ({ kind: "none", reason: "nada" }),
      runScript: () => {
        throw new Error("publish inesperado");
      },
      notify: notify.deps,
      cortesDir,
    };
    const edition = mkdtempSync(join(tmpdir(), "edicao-vazia-15312-"));
    assert.equal(await runInstagramTimer("261212", edition, false, deps), 0);
    assert.ok(notify.issues.some((i) => /youtube_shorts/.test(i.title)), notify.issues.map((i) => i.title).join("\n"));
    assert.ok(existsSync(join(dir, corteWatchAlarmStateFile("youtube_shorts"))));
    const before = notify.issues.length;
    assert.equal(await runInstagramTimer("261212", edition, false, deps), 0);
    assert.equal(notify.issues.length, before, "não repete a cada hora");
  });
});
