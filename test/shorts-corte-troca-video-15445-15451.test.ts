/**
 * #15445 e #15451 (12/12/2026): trocar o vídeo de um corte já agendado.
 *
 * #15445: o `--cancel` do corte marcava `cancelled_at` na entrada do registro,
 * mas `isDestinationDone` contava qualquer entrada: o Facebook cancelado saía
 * `skip_done` no republicar e nunca era reenviado, e a mensagem do cancelamento
 * prometia um caminho que o planejador não cumpria. Contorno usado: slug novo
 * (`quiz-e-dica-1-v2`), que a fila da série não contava como o episódio.
 *
 * #15451: o Reel do Instagram agendado à mão no instagram.com (passo guiado)
 * não deixava rastro no corte; o `--cancel` não o mencionava e a V1 sairia junto
 * com a V2. Tudo aqui é puro ou com fakes: nenhuma chamada de rede.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isDestinationDone, type ShortPublishedEntry } from "../scripts/lib/diaria/short-video.ts";
import { planShortsPublish } from "../scripts/publish-shorts/plan.ts";
import { executeCorteLifecycle, planCorteLifecycle, type CorteLifecycleDeps } from "../scripts/lib/diaria/short-corte-lifecycle.ts";
import { parseCorteSpec, withCorteCancellation, type CorteSpec } from "../scripts/lib/diaria/short-corte.ts";
import {
  buildCorteGuidedSchedule,
  corteGuidedAccountLabel,
  corteGuidedInstagramDetail,
  corteGuidedSchedulePublishRefusal,
  parseCorteGuidedMarkArg,
} from "../scripts/lib/diaria/corte-guided-instagram.ts";
import { corteGuidedMarkArgsError, corteLifecycleArgsError } from "../scripts/publish-shorts/corte.ts";
import { replaceScheduledArgsError } from "../scripts/publish-shorts/cli.ts";
import { nextEpisodeNumber } from "../scripts/lib/diaria/serie-vertical.ts";
import type { ResolvedFacebookPage } from "../scripts/lib/facebook-pages.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SHA_V1 = createHash("sha256").update("v1").digest("hex");
const SHA_V2 = createHash("sha256").update("v2").digest("hex");
const AT = "2026-12-12T21:00:00.000Z"; // 18:00 BRT de 261212
const NOW = new Date("2026-12-12T15:00:00.000Z");
const GUIDED = { scheduled_at: AT, account: "@vjpixel", video_sha256: SHA_V1, marked_at: "2026-12-11T20:00:00.000Z" };
const SPEC: CorteSpec = {
  slug: "quiz-e-dica-1",
  date: "261212",
  hhmm: "18:00",
  title: "Quiz e dica 1",
  hook: "Um gancho.",
  video: "corte-quiz-e-dica-1.mp4",
  publish_confirmed_at: "2026-12-11T20:00:00.000Z",
  publish_confirmed_destinations: ["youtube_shorts", "facebook:diaria", "instagram", "linkedin_profile"],
  publish_confirmed_content: { video_sha256: SHA_V1, cover_sha256: null },
};
const ENTRIES: ShortPublishedEntry[] = [
  { destination: "youtube_shorts", status: "scheduled", id: "yt1", scheduled_at: AT, at: "t" },
  { destination: "facebook:diaria", status: "scheduled", id: "fb1", scheduled_at: AT, at: "t" },
];

describe("#15445 entrada cancelada não conta como feita", () => {
  it("isDestinationDone ignora a entrada com cancelled_at; a sem cancelamento segue contando", () => {
    const cancelled = { aammdd: "261212", entries: [{ ...ENTRIES[1], cancelled_at: "2026-12-12T14:00:00.000Z" }] };
    assert.equal(isDestinationDone(cancelled, "facebook:diaria"), false);
    assert.equal(isDestinationDone({ aammdd: "261212", entries: [ENTRIES[1]] }, "facebook:diaria"), true);
    // Publicado e send_unknown seguem feitos (nunca reenviar o que pode estar no ar).
    assert.equal(isDestinationDone({ aammdd: "261212", entries: [{ destination: "x", status: "send_unknown", id: "1", at: "t" }] }, "x"), true);
  });

  it("o plano reenvia o Facebook cancelado (antes: skip_done para sempre)", () => {
    const page = (slug: string): ResolvedFacebookPage => ({ slug, enabled: true, pageId: `id-${slug}`, token: "tok", missing: [], utmContent: `page-${slug}` });
    const base = {
      aammdd: "261022",
      reviewedMd: "DESTAQUE 1 | X\n\n[Título do destaque](https://exemplo.com/a)\n\nCorpo.\n\nPor que isso importa: porque sim.\n",
      config: { publishing: { shorts: { facebook_pages: ["diaria"], instagram: false, schedule: { rotation_times: ["12:00"], rotation_start: "2026-10-22", rotation_end: "2026-11-04", default_time: "12:00" } } } },
      pages: [page("diaria")],
      instagramReady: true,
      video: { path: "v.mp4", exists: true, sizeBytes: 10 },
      editionUrl: "https://diar.ia.br/p/x",
      now: new Date("2026-10-22T03:00:00Z"),
      only: ["facebook:diaria"],
    };
    const fb = { destination: "facebook:diaria", status: "scheduled" as const, id: "fb1", scheduled_at: "2026-10-22T15:00:00.000Z", at: "t" };
    const live = planShortsPublish({ ...base, published: { aammdd: "261022", entries: [fb] } });
    assert.equal(live.items[0].action, "skip_done");
    const cancelled = planShortsPublish({ ...base, published: { aammdd: "261022", entries: [{ ...fb, cancelled_at: "2026-10-22T02:00:00.000Z" }] } });
    assert.equal(cancelled.items[0].action, "publish");
  });

  it("a mensagem do corte cancelado aponta o caminho que agora funciona (republicar, inclusive com --video)", () => {
    const cancelledSpec = withCorteCancellation(SPEC, "2026-12-12T14:00:00.000Z", ["facebook:diaria"]);
    const plan = planCorteLifecycle({ op: { kind: "reschedule", date: "261213", hhmm: "12:00" }, spec: cancelledSpec, entries: [], openMarks: [], now: NOW });
    assert.match(plan.blockers.join(" "), /--publish --confirm-publish.*--video.*reenviados \(#15445\)/);
  });

  it("--replace-scheduled com --corte recusa apontando a rota de troca do corte", () => {
    const err = replaceScheduledArgsError(new Set(["replace-scheduled"]), { corte: "quiz-e-dica-1" }) ?? "";
    assert.match(err, /no corte, troque o vídeo agendado com --corte SLUG --cancel/);
    assert.match(err, /--video NOVO --publish --confirm-publish/);
  });

  it("a fila da série conta {serie}-{N}-v{M} (o contorno do slug novo) como o episódio N", () => {
    const preset = { slug: "quiz-e-dica" };
    assert.equal(nextEpisodeNumber(["quiz-e-dica-2", "quiz-e-dica-1-v2", "quiz-e-dica-3-v3"], preset), 4);
    // Avulso com data segue fora; sufixo que não é -vN também.
    assert.equal(nextEpisodeNumber(["quiz-e-dica-261215", "quiz-e-dica-2-final"], preset), 1);
  });
});

describe("#15451 Reel agendado à mão no passo guiado", () => {
  it("o --mark da marca é reconhecido só nas duas formas, e só com --corte, sem misturar outras flags", () => {
    assert.equal(parseCorteGuidedMarkArg("instagram=scheduled"), "scheduled");
    assert.equal(parseCorteGuidedMarkArg("instagram=unscheduled"), "unscheduled");
    assert.equal(parseCorteGuidedMarkArg("instagram=https://www.instagram.com/reel/x"), null);
    assert.equal(corteGuidedMarkArgsError(new Set(), { mark: "instagram=https://x" }), null);
    assert.match(corteGuidedMarkArgsError(new Set(), { mark: "instagram=scheduled" }) ?? "", /só vale com --corte/);
    assert.equal(corteGuidedMarkArgsError(new Set(), { corte: "s", mark: "instagram=scheduled", "scheduled-at": AT }), null);
    assert.match(corteGuidedMarkArgsError(new Set(["publish"]), { corte: "s", mark: "instagram=scheduled" }) ?? "", /--publish/);
    assert.match(corteGuidedMarkArgsError(new Set(), { corte: "s", mark: "instagram=unscheduled", "scheduled-at": AT }) ?? "", /--scheduled-at/);
    // O --cancel não aceita --mark junto (passo próprio).
    assert.match(corteLifecycleArgsError(new Set(["cancel"]), { corte: "s", mark: "instagram=scheduled" }) ?? "", /--mark/);
  });

  it("a marca grava conta, horário (default: o do corte) e sha; recusa com o Instagram já registrado", () => {
    const ok = buildCorteGuidedSchedule({ spec: SPEC, scheduledAtArg: undefined, account: "@vjpixel", videoSha256: SHA_V1, entries: ENTRIES, nowIso: NOW.toISOString() });
    assert.ok(ok.ok);
    assert.equal(ok.value.scheduled_at, AT);
    assert.equal(ok.assumedCorteTime, true);
    assert.equal(ok.value.video_sha256, SHA_V1);
    const bad = buildCorteGuidedSchedule({ spec: SPEC, scheduledAtArg: "amanhã", account: "@vjpixel", videoSha256: null, entries: [], nowIso: NOW.toISOString() });
    assert.equal(bad.ok, false);
    const done = buildCorteGuidedSchedule({
      spec: SPEC, scheduledAtArg: undefined, account: "@vjpixel", videoSha256: SHA_V1, nowIso: NOW.toISOString(),
      entries: [{ destination: "instagram", status: "published", id: "1", url: "https://www.instagram.com/reel/x", at: "t" }],
    });
    assert.equal(done.ok, false);
    // A marca passa pela validação do corte.json; malformada lança.
    const withMark = { ...SPEC, instagram_guided_scheduled: ok.value };
    assert.deepEqual(parseCorteSpec(JSON.stringify(withMark), "corte.json").instagram_guided_scheduled, ok.value);
    assert.throws(() => parseCorteSpec(JSON.stringify({ ...SPEC, instagram_guided_scheduled: { ...ok.value, scheduled_at: "x" } }), "corte.json"), /instagram_guided_scheduled\.scheduled_at/);
    assert.throws(() => parseCorteSpec(JSON.stringify({ ...SPEC, instagram_guided_scheduled: { ...ok.value, video_sha256: "abc" } }), "corte.json"), /video_sha256/);
  });

  it("o caso de 12/12: o --cancel lista o Reel agendado à mão como passo manual obrigatório (com a conta e o caminho)", () => {
    const plan = planCorteLifecycle({ op: { kind: "cancel" }, spec: { ...SPEC, instagram_guided_scheduled: GUIDED }, entries: ENTRIES, openMarks: [], now: NOW });
    assert.deepEqual(plan.blockers, []);
    const manual = plan.items.find((i) => i.action === "manual");
    assert.ok(manual && manual.action === "manual");
    assert.equal(manual.destination, "instagram");
    assert.match(manual.instruction, /@vjpixel/);
    assert.match(manual.instruction, /instagram\.com\/scheduled_content\//);
    assert.match(manual.instruction, /--corte quiz-e-dica-1 --mark instagram=unscheduled/);
  });

  it("o --reschedule pede o reagendamento à mão e a marca regravada com o horário novo", () => {
    const plan = planCorteLifecycle({ op: { kind: "reschedule", date: "261213", hhmm: "12:00" }, spec: { ...SPEC, instagram_guided_scheduled: GUIDED }, entries: ENTRIES, openMarks: [], now: NOW });
    const manual = plan.items.find((i) => i.action === "manual");
    assert.ok(manual && manual.action === "manual");
    assert.match(manual.instruction, /reagendar.*12:00 BRT de 261213/);
    assert.match(manual.instruction, /--mark instagram=scheduled --scheduled-at 2026-12-13T15:00:00\.000Z/);
  });

  it("sem a marca, o Instagram pendente do timer leva um aviso (o script não vê o Reel programado à mão)", () => {
    const plan = planCorteLifecycle({ op: { kind: "cancel" }, spec: SPEC, entries: ENTRIES, openMarks: [], now: NOW });
    assert.equal(plan.items.some((i) => i.action === "manual"), false);
    assert.match(plan.warnings.join(" "), /instagram: se o Reel foi programado à mão.*scheduled_content/);
  });

  it("Instagram já no registro (o timer registrou o Reel): a marca não vira passo manual", () => {
    const entries = [...ENTRIES, { destination: "instagram", status: "published" as const, id: "ig1", url: "https://www.instagram.com/reel/x", at: "t" }];
    const plan = planCorteLifecycle({ op: { kind: "cancel" }, spec: { ...SPEC, instagram_guided_scheduled: GUIDED }, entries, openMarks: [], now: NOW });
    assert.equal(plan.items.some((i) => i.action === "manual"), false);
  });

  it("o executor não declara o passo manual como feito (outcome manual) e não chama API nenhuma por ele", async () => {
    const calls: string[] = [];
    const deps: CorteLifecycleDeps = {
      youtube: async (id) => void calls.push(`yt ${id}`),
      facebookCancel: async (_s, id) => void calls.push(`fb ${id}`),
      facebookReschedule: async () => void calls.push("fb-r"),
      persist: () => {},
      now: () => NOW,
    };
    const plan = planCorteLifecycle({ op: { kind: "cancel" }, spec: { ...SPEC, instagram_guided_scheduled: GUIDED }, entries: ENTRIES, openMarks: [], now: NOW });
    const results = await executeCorteLifecycle(plan, ENTRIES, deps);
    assert.deepEqual(calls, ["yt yt1", "fb fb1"]);
    const ig = results.find((r) => r.outcome === "manual");
    assert.ok(ig);
    assert.equal(ig.destination, "instagram");
  });

  it("o --publish com o Reel ainda agendado à mão recusa troca de vídeo e republicar depois do --cancel; mesmo vídeo passa", () => {
    const spec = { ...SPEC, instagram_guided_scheduled: GUIDED };
    const dests = ["facebook:diaria", "instagram"];
    assert.equal(corteGuidedSchedulePublishRefusal({ spec, destinations: dests, instagramVideoSha256: SHA_V1, entries: [] }), null);
    assert.match(corteGuidedSchedulePublishRefusal({ spec, destinations: dests, instagramVideoSha256: SHA_V2, entries: [] }) ?? "", /não é o que foi agendado à mão.*instagram=unscheduled/);
    const cancelled = { ...spec, cancelled_at: "2026-12-12T14:00:00.000Z" };
    assert.match(corteGuidedSchedulePublishRefusal({ spec: cancelled, destinations: dests, instagramVideoSha256: SHA_V1, entries: [] }) ?? "", /foi cancelado/);
    // Sem o Instagram na rodada (--only), nada a recusar.
    assert.equal(corteGuidedSchedulePublishRefusal({ spec: cancelled, destinations: ["facebook:diaria"], instagramVideoSha256: SHA_V2, entries: [] }), null);
    // Marca sem sha: não dá para saber se é o mesmo vídeo, recusa.
    assert.match(corteGuidedSchedulePublishRefusal({ spec: { ...SPEC, instagram_guided_scheduled: { ...GUIDED, video_sha256: null } }, destinations: dests, instagramVideoSha256: SHA_V1, entries: [] }) ?? "", /não tem o sha/);
  });

  it("o passo guiado do plano já diz para gravar a marca, e a conta sai como @usuario", () => {
    const d = corteGuidedInstagramDetail({ reason: "r", hhmm: "18:00", authorPage: "vjpixel", collaborators: [], slug: "quiz-e-dica-1" });
    assert.match(d, /--corte quiz-e-dica-1 --mark instagram=scheduled/);
    assert.equal(corteGuidedAccountLabel("vjpixel"), "@vjpixel");
  });

  it("fiação: run-args desvia a marca antes do prepareCorteRun; o --publish do corte confere a marca antes de gravar o pode-publicar", () => {
    const args = readFileSync(resolve(ROOT, "scripts/publish-shorts/run-args.ts"), "utf8");
    const iMark = args.indexOf("runCorteGuidedMark({");
    const iPrep = args.indexOf("corte = prepareCorteRun(");
    assert.ok(iMark > 0 && iMark < iPrep, "a marca sai antes do prepareCorteRun (que gravaria o plano)");
    const runCorte = readFileSync(resolve(ROOT, "scripts/publish-shorts/run-corte.ts"), "utf8");
    assert.ok(runCorte.indexOf("corteGuidedSchedulePublishRefusal(") < runCorte.indexOf("recordCortePublishAuthorization("));
  });
});
