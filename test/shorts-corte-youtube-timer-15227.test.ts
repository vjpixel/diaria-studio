/**
 * test/shorts-corte-youtube-timer-15227.test.ts (#15227, #15246 item 5)
 *
 * Série de vídeo ("IA em 1 minuto") sem depender do editor:
 *   1. o `youtube_shorts` do corte avulso sai pelo timer do 300 (upload público
 *      no horário), sem o `publishAt` que o projeto não auditado não provou
 *      (`publishing.shorts.corte_youtube_via_timer`);
 *   2. o comentário do Short (`youtube_comment` do `corte.json`) é postado pelo
 *      mesmo timer quando o vídeo está público, uma vez só, com aviso ao editor.
 * Sem rede: tentativa de comentário, aviso e publish-shorts são injetados.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideCorteTimerRun, runCorteTimerFor, runCorteYoutubeCommentFor } from "../scripts/shorts-corte-timer.ts";
import { planShortsPublish } from "../scripts/publish-shorts/plan.ts";
import { corteManualTimerDestinations } from "../scripts/publish-shorts/run-checks.ts";
import {
  CORTE_SPEC_FILE,
  CORTE_TIMER_DESTINATIONS,
  CORTE_TIMER_TASK,
  corteTextSha256,
  corteTimerDestinationsFor,
  mergeCorteSpec,
  parseCorteSpec,
  type CorteSpec,
} from "../scripts/lib/diaria/short-corte.ts";
import { corteUnscheduledDestinations } from "../scripts/lib/diaria/corte-owner-watch.ts";
import { planCorteLifecycle } from "../scripts/lib/diaria/short-corte-lifecycle.ts";
import {
  CORTE_YT_COMMENT_STATE_FILE,
  decideCorteYoutubeComment,
  nextCorteYoutubeCommentState,
  runCorteYoutubeCommentStep,
  youtubeVideoIdFromEntry,
  type CorteYoutubeCommentDeps,
} from "../scripts/lib/diaria/corte-youtube-comment.ts";
import { loadShortsConfig, type ShortPublishedEntry } from "../scripts/lib/diaria/short-video.ts";
import type { CommentAttempt, YouTubeCommentNotice } from "../scripts/lib/diaria/youtube-comment.ts";
import type { ResolvedFacebookPage } from "../scripts/lib/facebook-pages.ts";

const SLUG = "ia-em-1-minuto-3";
const AT = "2026-12-12T15:00:00.000Z"; // 12:00 BRT de 261212
const at = (ms: number) => new Date(Date.parse(AT) + ms);
const MIN = 60_000;
const VIDEO_ID = "FFg5zDZEIeo";

const page = (slug: string): ResolvedFacebookPage => ({ slug, enabled: true, pageId: `id-${slug}`, token: "tok", missing: [], utmContent: null });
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
const CONFIG_PUBLISHAT = { publishing: { shorts: { ...shorts, corte_youtube_via_timer: false } } };
const base = {
  aammdd: "261212",
  reviewedMd: "",
  config: CONFIG,
  pages: [page("diaria")],
  instagramReady: true,
  published: { aammdd: "261212", entries: [] },
  video: { path: "/videos/corte.mp4", exists: true, sizeBytes: 10 },
  videoDurationSeconds: 55,
  threadsPersonal: { ready: true } as const,
  linkedinPersonal: { ready: true } as const,
  publicVideo: { ready: true } as const,
  youtubeApi: { ready: true } as const,
  corte: { slug: SLUG, hhmm: "12:00", title: "IA em 1 minuto #3", hook: "O que muda quando a IA lembra de você." },
};
const item = (p: ReturnType<typeof planShortsPublish>, d: string) => p.items.find((i) => i.destination === d)!;

const SPEC: CorteSpec = {
  slug: SLUG, date: "261212", hhmm: "12:00", title: "IA em 1 minuto #3", hook: "O que muda quando a IA lembra de você.", video: `corte-${SLUG}.mp4`,
  publish_confirmed_at: "2026-12-11T20:00:00.000Z",
  publish_confirmed_destinations: ["youtube_shorts", "facebook:diaria", "instagram", "linkedin_profile", "threads_profile"],
  publish_confirmed_content: { video_sha256: createHash("sha256").update("mp4").digest("hex"), cover_sha256: null },
  youtube_comment: "Link da aula: https://diar.ia.br/aula",
};
const ytEntry = (over: Partial<ShortPublishedEntry> = {}): ShortPublishedEntry => ({
  destination: "youtube_shorts", status: "published", id: VIDEO_ID, url: `https://youtube.com/shorts/${VIDEO_ID}`, at: at(5 * MIN).toISOString(), scheduled_at: null, ...over,
});

describe("#15227 youtube_shorts do corte pelo timer do 300 (sem publishAt)", () => {
  it("corteTimerDestinationsFor: só com corte_via_timer + corte_youtube_via_timer + youtube_shorts_api", () => {
    const on = { corteViaTimer: true, corteYoutubeViaTimer: true, youtubeShortsApi: true };
    assert.deepEqual(corteTimerDestinationsFor(on), [...CORTE_TIMER_DESTINATIONS, "youtube_shorts"]);
    assert.deepEqual(corteTimerDestinationsFor({ ...on, corteYoutubeViaTimer: false }), CORTE_TIMER_DESTINATIONS);
    assert.deepEqual(corteTimerDestinationsFor({ ...on, corteViaTimer: false }), CORTE_TIMER_DESTINATIONS);
    assert.deepEqual(corteTimerDestinationsFor({ ...on, youtubeShortsApi: false }), CORTE_TIMER_DESTINATIONS);
  });

  it("config: desligado no código, o platform.config.json liga", () => {
    const { corte_youtube_via_timer: _y, ...semChave } = shorts;
    assert.equal(loadShortsConfig({ publishing: { shorts: semChave } }).corteYoutubeViaTimer, false);
    assert.equal(loadShortsConfig(CONFIG).corteYoutubeViaTimer, true);
    const real = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
    assert.equal(real.publishing.shorts.corte_youtube_via_timer, true);
    assert.match(real.publishing.shorts.corte_youtube_via_timer_note, /#15227/);
  });

  it("cenário da issue: --publish confirmado na véspera — o Short fica com o timer, sem upload agendado (publishAt)", () => {
    const p = planShortsPublish({ ...base, now: at(-20 * 3_600_000) });
    const yt = item(p, "youtube_shorts");
    assert.equal(yt.action, "pending_schedule");
    assert.equal((yt as { scheduledAt: string }).scheduledAt, AT);
    const owner = p.owners.find((o) => o.destination === "youtube_shorts")!;
    assert.equal(owner.by, "timer-300");
    assert.equal(owner.task, CORTE_TIMER_TASK);
    assert.ok(p.premises.some((l) => /youtube_shorts: .*sem publishAt.*#15227/.test(l)));
    // O Facebook (que agenda pela API) segue saindo na rodada.
    assert.equal(item(p, "facebook:diaria").action, "publish");
  });

  it("na janela do timer a rodada manual delega (nunca sobe em dobro); o lock da última hora cobre o Short", () => {
    const p = planShortsPublish({ ...base, now: at(20 * MIN), forceNow: true });
    assert.equal(item(p, "youtube_shorts").action, "skip_delegated");
    // Última hora antes do teto: a rodada manual publica, público na hora, e toma o lock do timer.
    const late = planShortsPublish({ ...base, now: at(150 * MIN) });
    const yt = item(late, "youtube_shorts");
    assert.equal(yt.action, "publish");
    assert.equal((yt as { scheduledAt: string | null }).scheduledAt, null);
    const dests = corteTimerDestinationsFor(loadShortsConfig(CONFIG));
    assert.ok(corteManualTimerDestinations(late.items, { timerRun: false }, dests).includes("youtube_shorts"));
    assert.ok(!corteManualTimerDestinations(late.items, { timerRun: false }).includes("youtube_shorts"));
  });

  it("o filho do timer (--now, timerRun) sobe o Short público na hora", () => {
    const p = planShortsPublish({ ...base, corte: { ...base.corte, timerRun: true }, now: at(5 * MIN), forceNow: true, only: ["youtube_shorts"] });
    const yt = item(p, "youtube_shorts");
    assert.equal(yt.action, "publish");
    assert.equal((yt as { scheduledAt: string | null }).scheduledAt, null);
  });

  it("corte_youtube_via_timer false: volta ao upload private + publishAt na rodada do --publish; a edição nunca muda", () => {
    const p = planShortsPublish({ ...base, config: CONFIG_PUBLISHAT, now: at(-20 * 3_600_000) });
    const yt = item(p, "youtube_shorts");
    assert.equal(yt.action, "publish");
    assert.equal((yt as { scheduledAt: string | null }).scheduledAt, AT);
    const { corte: _c, ...edition } = base;
    const reviewedMd = "**DESTAQUE 1 | IA**\n\n# Título do D1\n\nCorpo do destaque.\n\nPor que isso importa: x.\n";
    const ed = planShortsPublish({ ...edition, reviewedMd, now: at(-20 * 3_600_000) });
    assert.equal(item(ed, "youtube_shorts").action, "publish");
    assert.notEqual((item(ed, "youtube_shorts") as { scheduledAt: string | null }).scheduledAt, null);
  });

  it("decideCorteTimerRun: depois do --at o Short autorizado entra nos pendentes do timer", () => {
    const d = decideCorteTimerRun({ config: CONFIG, spec: SPEC, registryRaws: [], now: at(5 * MIN) });
    assert.equal(d.kind, "publish");
    if (d.kind === "publish") assert.deepEqual([...d.pending].sort(), ["instagram", "linkedin_profile", "threads_profile", "youtube_shorts"]);
    const old = decideCorteTimerRun({ config: CONFIG_PUBLISHAT, spec: SPEC, registryRaws: [], now: at(5 * MIN) });
    if (old.kind === "publish") assert.ok(!old.pending.includes("youtube_shorts"));
    // Fora do timer: 3 h sem registro alarma `unregistered` (passou a ser do timer: alarma `late`).
    const late = decideCorteTimerRun({ config: CONFIG, spec: SPEC, registryRaws: [], now: at(4 * 3_600_000) });
    assert.equal(late.kind, "late");
    if (late.kind === "late") {
      assert.ok(late.pending.includes("youtube_shorts"));
      assert.ok(!(late.alarms ?? []).some((a) => a.destination === "youtube_shorts"));
    }
  });

  it("vigia, cancelamento e reagendamento enxergam o Short pendente do timer", () => {
    assert.ok(corteUnscheduledDestinations(CONFIG).includes("youtube_shorts"));
    assert.ok(!corteUnscheduledDestinations(CONFIG_PUBLISHAT).includes("youtube_shorts"));
    const plan = planCorteLifecycle({
      op: { kind: "cancel" }, spec: SPEC, entries: [], openMarks: [], now: at(-5 * 3_600_000),
      timerDestinations: corteTimerDestinationsFor(loadShortsConfig(CONFIG)),
    });
    assert.ok(plan.items.some((i) => i.destination === "youtube_shorts" && i.action === "corte_timer"));
  });
});

describe("#15227 youtube_comment no corte.json", () => {
  it("--youtube-comment-file grava sem derrubar o \"pode publicar\" e sem mudar o sha do texto aprovado", () => {
    const { youtube_comment: _c, ...noComment } = SPEC;
    const r = mergeCorteSpec(SLUG, noComment, { youtube_comment: "Link: https://diar.ia.br/aula" });
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.deepEqual(r.changed, []);
    assert.equal(r.commentChanged, true);
    assert.equal(r.spec.youtube_comment, "Link: https://diar.ia.br/aula");
    // O sha do texto aprovado (#15245) ignora o comentário: corte aprovado antes do #15227 segue valendo.
    assert.equal(corteTextSha256({ ...noComment, youtube_comment: "x" }), corteTextSha256(noComment));
    const same = mergeCorteSpec(SLUG, r.spec, {});
    assert.ok(same.ok && !same.commentChanged && same.spec.youtube_comment === r.spec.youtube_comment);
  });

  it("validação: vazio ou acima de 10 mil caracteres é recusado", () => {
    const raw = (c: unknown) => JSON.stringify({ ...SPEC, youtube_comment: c });
    assert.throws(() => parseCorteSpec(raw("  "), "corte.json"), /youtube_comment/);
    assert.throws(() => parseCorteSpec(raw("a".repeat(10_001)), "corte.json"), /youtube_comment/);
    assert.equal(parseCorteSpec(raw("ok"), "corte.json").youtube_comment, "ok");
  });
});

describe("#15227 comentário do Short pelo timer do corte", () => {
  it("youtubeVideoIdFromEntry: id cru ou URL do --mark", () => {
    assert.equal(youtubeVideoIdFromEntry({ id: VIDEO_ID }), VIDEO_ID);
    assert.equal(youtubeVideoIdFromEntry({ id: `https://youtube.com/shorts/${VIDEO_ID}` }), VIDEO_ID);
    assert.equal(youtubeVideoIdFromEntry({ id: "x", url: `https://www.youtube.com/watch?v=${VIDEO_ID}&t=1` }), VIDEO_ID);
    assert.equal(youtubeVideoIdFromEntry({ id: "send_unknown-2026" }), null);
  });

  it("decide: sem texto, sem Short, cancelado ou antes do horário não tenta; send_unknown bloqueia com aviso (#15312)", () => {
    const now = at(10 * MIN);
    assert.equal(decideCorteYoutubeComment({ spec: { ...SPEC, youtube_comment: undefined }, entries: [ytEntry()], state: null, now }).kind, "skip");
    assert.equal(decideCorteYoutubeComment({ spec: SPEC, entries: [], state: null, now }).kind, "skip");
    assert.equal(decideCorteYoutubeComment({ spec: SPEC, entries: [ytEntry({ status: "send_unknown" })], state: null, now }).kind, "blocked");
    assert.equal(decideCorteYoutubeComment({ spec: { ...SPEC, cancelled_at: AT }, entries: [ytEntry()], state: null, now }).kind, "skip");
    assert.equal(decideCorteYoutubeComment({ spec: SPEC, entries: [ytEntry({ status: "scheduled", scheduled_at: AT })], state: null, now: at(-MIN) }).kind, "skip");
    const d = decideCorteYoutubeComment({ spec: SPEC, entries: [ytEntry()], state: null, now });
    assert.equal(d.kind, "attempt");
    if (d.kind === "attempt") {
      assert.equal(d.job.video_id, VIDEO_ID);
      assert.equal(d.job.deadline, at(5 * MIN + 3 * 3_600_000).toISOString());
    }
  });

  it("estado: espera vira pending; depois da janela, alarme urgente; erro que não melhora alarma na hora", () => {
    const d = decideCorteYoutubeComment({ spec: SPEC, entries: [ytEntry()], state: null, now: at(10 * MIN) });
    assert.equal(d.kind, "attempt");
    if (d.kind !== "attempt") return;
    const wait: CommentAttempt = { kind: "wait", reason: "vídeo ainda não público" };
    const w = nextCorteYoutubeCommentState(null, d.job, wait, at(10 * MIN));
    assert.equal(w.state.outcome, "pending");
    assert.equal(w.notice, null);
    const expired = nextCorteYoutubeCommentState(w.state, d.job, wait, at(4 * 3_600_000));
    assert.equal(expired.state.outcome, "failed");
    assert.equal(expired.state.attempts, 2);
    assert.equal(expired.notice?.channel, "urgente");
    const fatal = nextCorteYoutubeCommentState(null, d.job, { kind: "fatal", reason: "comentários desligados" }, at(10 * MIN));
    assert.equal(fatal.state.outcome, "failed");
    assert.equal(fatal.notice?.channel, "urgente");
    const posted = nextCorteYoutubeCommentState(null, d.job, { kind: "posted", commentId: "Ugz1" }, at(10 * MIN));
    assert.equal(posted.state.outcome, "posted");
    assert.equal(posted.notice?.channel, "pin");
    assert.equal(posted.notice?.pin?.comment_id, "Ugz1");
    assert.match(posted.notice!.subject, /Fixar/);
  });

  function corteDir(spec: CorteSpec = SPEC, entries: ShortPublishedEntry[] = [ytEntry()]): string {
    const root = mkdtempSync(join(tmpdir(), "corte-yt-15227-"));
    const dir = join(root, SLUG);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(spec));
    writeFileSync(join(dir, "_internal", "06-shorts-published.json"), JSON.stringify({ aammdd: spec.date, entries }));
    return dir;
  }
  function fakeDeps(now: Date, attempts: CommentAttempt[], deliverOk: boolean[] = []) {
    const calls = { attempt: 0, deliver: [] as YouTubeCommentNotice[] };
    const deps: CorteYoutubeCommentDeps = {
      now: () => now,
      attempt: async () => {
        calls.attempt++;
        return attempts.shift() ?? { kind: "wait", reason: "sem mais respostas no teste" };
      },
      deliver: async (n) => {
        calls.deliver.push(n);
        return deliverOk.shift() ?? true;
      },
    };
    return { deps, calls };
  }

  it("cenário da issue: Short público → comenta uma vez e avisa para fixar; a 2ª execução não comenta de novo", async () => {
    const dir = corteDir();
    const { deps, calls } = fakeDeps(at(10 * MIN), [{ kind: "posted", commentId: "UgzhqehV_6pQa56GTC94AaABAg" }]);
    const r1 = await runCorteYoutubeCommentStep(dir, SPEC, [ytEntry()], deps);
    assert.equal(r1.code, 0);
    assert.equal(r1.outcome, "posted");
    assert.equal(calls.attempt, 1);
    assert.equal(calls.deliver.length, 1);
    assert.equal(calls.deliver[0].channel, "pin");
    const state = JSON.parse(readFileSync(join(dir, CORTE_YT_COMMENT_STATE_FILE), "utf8"));
    assert.equal(state.comment_id, "UgzhqehV_6pQa56GTC94AaABAg");
    assert.equal(state.notice_delivered, true);
    const r2 = await runCorteYoutubeCommentStep(dir, SPEC, [ytEntry()], deps);
    assert.equal(r2.decision, "skip");
    assert.equal(calls.attempt, 1);
    assert.equal(calls.deliver.length, 1);
  });

  it("aviso que não chega é reentregue na próxima execução, sem postar de novo", async () => {
    const dir = corteDir();
    const { deps, calls } = fakeDeps(at(10 * MIN), [{ kind: "posted", commentId: "c1" }], [false, true]);
    const r1 = await runCorteYoutubeCommentStep(dir, SPEC, [ytEntry()], deps);
    assert.equal(r1.code, 1);
    const r2 = await runCorteYoutubeCommentStep(dir, SPEC, [ytEntry()], deps);
    assert.equal(r2.decision, "notify");
    assert.equal(r2.code, 0);
    assert.equal(calls.attempt, 1);
    assert.equal(calls.deliver.length, 2);
  });

  it("vídeo ainda privado: espera sem alarme; estado ilegível lança (nunca vira 'nada comentado')", async () => {
    const dir = corteDir();
    const { deps, calls } = fakeDeps(at(10 * MIN), [{ kind: "wait", reason: "vídeo ainda não público" }]);
    const r = await runCorteYoutubeCommentStep(dir, SPEC, [ytEntry()], deps);
    assert.equal(r.outcome, "pending");
    assert.equal(calls.deliver.length, 0);
    writeFileSync(join(dir, CORTE_YT_COMMENT_STATE_FILE), "{");
    await assert.rejects(() => runCorteYoutubeCommentStep(dir, SPEC, [ytEntry()], deps), /ilegível/);
  });

  it("timer: o upload registrado segue sucesso mesmo com o comentário falhando (alarme urgente, exit 1 só se o aviso não chegar)", async () => {
    const dir = corteDir();
    const { deps: yt, calls } = fakeDeps(at(10 * MIN), [{ kind: "fatal", reason: "commentThreads.insert: 403 commentsDisabled" }]);
    const code = await runCorteYoutubeCommentFor(dir, false, { config: CONFIG, now: at(10 * MIN), runScript: () => ({ status: 0, stdout: "{}", stderr: "" }), notify: { cwd: dir } }, yt);
    assert.equal(code, 0);
    assert.equal(calls.deliver[0].channel, "urgente");
    // O registro do upload não é tocado.
    const reg = JSON.parse(readFileSync(join(dir, "_internal", "06-shorts-published.json"), "utf8"));
    assert.equal(reg.entries[0].status, "published");
    // Lock do timer solto depois do passo.
    assert.equal(existsSync(join(dir, "_internal", ".shorts-corte-timer.lock")), false);
  });

  it("runCorteTimerFor: o filho publica o Short e, na mesma execução, o comentário sai", async () => {
    const dir = corteDir(SPEC, []);
    writeFileSync(join(dir, SPEC.video), "mp4");
    const regPath = join(dir, "_internal", "06-shorts-published.json");
    const { deps: yt, calls } = fakeDeps(at(10 * MIN), [{ kind: "posted", commentId: "c9" }]);
    let args: string[] = [];
    const code = await runCorteTimerFor(dir, false, {
      config: CONFIG,
      now: at(10 * MIN),
      notify: { cwd: dir },
      alarm: async () => true,
      youtubeComment: yt,
      runScript: (a) => {
        args = a;
        const entries = [ytEntry(), ...["instagram", "linkedin_profile", "threads_profile"].map((d) => ({ destination: d, status: "published", id: `p-${d}`, at: at(6 * MIN).toISOString() }))];
        writeFileSync(regPath, JSON.stringify({ aammdd: SPEC.date, entries }));
        return { status: 0, stdout: JSON.stringify({ results: entries.map((e) => ({ destination: e.destination, ok: true, entry: e })) }), stderr: "" };
      },
    });
    assert.equal(code, 0);
    assert.ok(args.join(" ").includes("youtube_shorts"));
    assert.equal(calls.attempt, 1);
    assert.equal(calls.deliver[0].channel, "pin");
  });

  it("corte_via_timer desligado: o timer não comenta", async () => {
    const dir = corteDir();
    const { deps: yt, calls } = fakeDeps(at(10 * MIN), [{ kind: "posted", commentId: "c1" }]);
    const off = { publishing: { shorts: { ...shorts, corte_via_timer: false } } };
    assert.equal(await runCorteYoutubeCommentFor(dir, false, { config: off, now: at(10 * MIN), runScript: () => ({ status: 0, stdout: "{}", stderr: "" }), notify: { cwd: dir } }, yt), 0);
    assert.equal(calls.attempt, 0);
  });
});
