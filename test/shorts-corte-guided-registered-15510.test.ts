/**
 * #15510: a marca de Instagram "agendado à mão" do corte guiado (#15451)
 * ignorava o Reel já registrado no `published.json` do corte.
 *
 * 1. `corteGuidedSchedulePublishRefusal` recusava o republish (troca de vídeo)
 *    mandando excluir em instagram.com/scheduled_content/ um Reel que o timer já
 *    tinha registrado no ar. Com a entrada `instagram` viva no registro, a marca
 *    não diz mais nada: não recusa.
 * 2. O `--cancel` com a marca presente e o Instagram ainda sem registro punha o
 *    `instagram` no plano como `corte_timer` E como `manual`: o `cancelled_destinations`
 *    do corte.json afirmava o Instagram cancelado com o Reel ainda programado.
 *    Com a marca, o Instagram fica só como `manual`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ShortPublishedEntry } from "../scripts/lib/diaria/short-video.ts";
import { planCorteLifecycle } from "../scripts/lib/diaria/short-corte-lifecycle.ts";
import type { CorteSpec } from "../scripts/lib/diaria/short-corte.ts";
import { corteGuidedSchedulePublishRefusal } from "../scripts/lib/diaria/corte-guided-instagram.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SHA_V1 = createHash("sha256").update("v1").digest("hex");
const SHA_V2 = createHash("sha256").update("v2").digest("hex");
const AT = "2026-12-12T21:00:00.000Z"; // 18:00 BRT de 261212
const NOW = new Date("2026-12-12T15:00:00.000Z");
const GUIDED = { scheduled_at: AT, account: "@vjpixel", video_sha256: SHA_V1, marked_at: "2026-12-11T20:00:00.000Z" };
const SPEC: CorteSpec = {
  slug: "quiz-e-dica-2",
  date: "261212",
  hhmm: "18:00",
  title: "Quiz e dica 2",
  hook: "Um gancho.",
  video: "corte-quiz-e-dica-2.mp4",
  publish_confirmed_at: "2026-12-11T20:00:00.000Z",
  publish_confirmed_destinations: ["youtube_shorts", "facebook:diaria", "instagram", "linkedin_profile"],
  publish_confirmed_content: { video_sha256: SHA_V1, cover_sha256: null },
  instagram_guided_scheduled: GUIDED,
};
const IG_LIVE: ShortPublishedEntry = { destination: "instagram", status: "published", id: "ig1", url: "https://www.instagram.com/reel/x", at: "t" };
const ENTRIES: ShortPublishedEntry[] = [
  { destination: "youtube_shorts", status: "scheduled", id: "yt1", scheduled_at: AT, at: "t" },
  { destination: "facebook:diaria", status: "scheduled", id: "fb1", scheduled_at: AT, at: "t" },
];

describe("#15510 recusa do republish com o Reel guiado já registrado", () => {
  const dests = ["facebook:diaria", "instagram"];

  it("o timer registrou o Reel: trocar o vídeo e republicar sem --only não recusa (antes: exit 2 mandando excluir um post no ar)", () => {
    assert.equal(corteGuidedSchedulePublishRefusal({ spec: SPEC, destinations: dests, instagramVideoSha256: SHA_V2, entries: [...ENTRIES, IG_LIVE] }), null);
  });

  it("sem o Instagram no registro, a troca de vídeo segue recusada", () => {
    assert.match(corteGuidedSchedulePublishRefusal({ spec: SPEC, destinations: dests, instagramVideoSha256: SHA_V2, entries: ENTRIES }) ?? "", /não é o que foi agendado à mão/);
  });

  it("entrada do Instagram cancelada não conta como viva: a recusa vale", () => {
    const cancelled = { ...IG_LIVE, cancelled_at: "2026-12-12T14:00:00.000Z" };
    assert.match(corteGuidedSchedulePublishRefusal({ spec: SPEC, destinations: dests, instagramVideoSha256: SHA_V2, entries: [...ENTRIES, cancelled] }) ?? "", /instagram=unscheduled/);
  });

  it("fiação: as duas chamadas (dry-run e --publish) passam o registro do corte", () => {
    const run = readFileSync(resolve(ROOT, "scripts/publish-shorts/run.ts"), "utf8");
    const i = run.indexOf("corteGuidedSchedulePublishRefusal({");
    assert.match(run.slice(i, i + 300), /entries: published\.entries/);
    assert.match(run, /publishedEntries: published\.entries/);
    const runCorte = readFileSync(resolve(ROOT, "scripts/publish-shorts/run-corte.ts"), "utf8");
    const j = runCorte.indexOf("corteGuidedSchedulePublishRefusal({");
    assert.match(runCorte.slice(j, j + 300), /entries: input\.publishedEntries/);
  });
});

describe("#15510 --cancel com a marca: o Instagram é só passo manual", () => {
  it("o instagram sai do corte_timer (e por isso do cancelled_destinations) e fica só como manual", () => {
    const plan = planCorteLifecycle({ op: { kind: "cancel" }, spec: SPEC, entries: ENTRIES, openMarks: [], now: NOW });
    const ig = plan.items.filter((i) => i.destination === "instagram");
    assert.deepEqual(ig.map((i) => i.action), ["manual"], "uma vez só, como manual (antes: corte_timer + manual)");
    // O `timerDests` do --cancel (corte.ts) é exatamente isto; é dele que sai o cancelled_destinations.
    const timerDests = plan.items.filter((i) => i.action === "corte_timer").map((i) => i.destination);
    assert.equal(timerDests.includes("instagram"), false);
    assert.ok(timerDests.includes("linkedin_profile"), "os outros destinos do timer seguem cancelados");
  });

  it("sem a marca, o instagram pendente segue como destino do timer (o cancelamento o tira do pode-publicar)", () => {
    const { instagram_guided_scheduled: _g, ...noMark } = SPEC;
    const plan = planCorteLifecycle({ op: { kind: "cancel" }, spec: noMark, entries: ENTRIES, openMarks: [], now: NOW });
    assert.deepEqual(plan.items.filter((i) => i.destination === "instagram").map((i) => i.action), ["corte_timer"]);
  });

  it("o --reschedule com a marca também lista o instagram só como manual", () => {
    const plan = planCorteLifecycle({ op: { kind: "reschedule", date: "261213", hhmm: "12:00" }, spec: SPEC, entries: ENTRIES, openMarks: [], now: NOW });
    assert.deepEqual(plan.items.filter((i) => i.destination === "instagram").map((i) => i.action), ["manual"]);
  });
});
