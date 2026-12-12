/**
 * test/shorts-corte-cancelado-vigia-15461.test.ts (#15461)
 *
 * Depois do #15445, o `--cancel` de um corte deixa no registro a entrada do
 * destino com `cancelled_at`, e o republicar no mesmo slug reenvia esse
 * destino. Mas o timer do corte (`scripts/shorts-corte-timer.ts`) e a vigia de
 * destino faltante (`scripts/lib/diaria/corte-owner-watch.ts`) ainda contavam a
 * entrada cancelada como feita: um destino cancelado e ainda não republicado
 * não alarmava nem era publicado pelo timer. Aqui: cancelado sem republicar
 * segue pendente (e alarma); republicado (entrada viva) não alarma.
 *
 * Sem rede, sem publicar nada: só as funções puras de decisão.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findCortesWithoutOwner, findCortesWithStaleTimer } from "../scripts/lib/diaria/corte-owner-watch.ts";
import { decideCorteTimerRun } from "../scripts/shorts-corte-timer.ts";
import type { CorteSpec } from "../scripts/lib/diaria/short-corte.ts";
import { MAX_FIRE_LATENESS_MS } from "../scripts/lib/linkedin-personal.ts";

const SHORTS = {
  facebook_pages: ["diaria"],
  instagram: true,
  instagram_collaborators: ["vjpixel"],
  instagram_api_max_seconds_by_account: { diaria: null },
  linkedin_profile: true,
  linkedin_page_repost: false,
  x: false,
  threads_profile: true,
  linkedin_profile_via_timer: true,
  threads_profile_via_timer: true,
  instagram_backend: "timer-300",
  corte_via_timer: false,
};
const CFG_NO_TIMER = { publishing: { shorts: SHORTS } };
const CFG_TIMER = { publishing: { shorts: { ...SHORTS, corte_via_timer: true } } };

// Republicado para 261215 08:00 BRT (11:00Z): o "pode publicar" voltou com o --publish --confirm-publish novo.
const AT = Date.parse("2026-12-15T11:00:00.000Z");
const H = 3_600_000;
const SPEC: CorteSpec = {
  slug: "corte-cancelado",
  date: "261215",
  hhmm: "08:00",
  title: "Título do corte",
  hook: "Gancho do corte.",
  video: "corte-novo.mp4",
  publish_confirmed_at: "2026-12-14T20:00:00.000Z",
  publish_confirmed_destinations: ["youtube_shorts", "instagram", "threads_profile", "linkedin_profile"],
  publish_confirmed_content: { video_sha256: "a".repeat(64), cover_sha256: null },
};

/** Registro com o destino cancelado pelo `--cancel` (#13000) e os demais vivos. */
const registry = (cancelled: string, live: string[]) =>
  JSON.stringify({
    aammdd: "261212",
    entries: [
      { destination: cancelled, id: "old-1", at: "2026-12-11T20:00:00.000Z", status: "scheduled", scheduled_at: "2026-12-12T11:00:00.000Z", cancelled_at: "2026-12-11T22:00:00.000Z" },
      ...live.map((d, i) => ({ destination: d, id: `live-${i}`, at: "2026-12-15T11:05:00.000Z", status: "published", scheduled_at: null })),
    ],
  });
/** Registro depois do republicar: o upsert troca a entrada cancelada por uma viva. */
const republished = (dests: string[]) =>
  JSON.stringify({ aammdd: "261215", entries: dests.map((d, i) => ({ destination: d, id: `new-${i}`, at: "2026-12-15T11:05:00.000Z", status: "published", scheduled_at: null })) });

const input = (raws: string[]) => ({ dir: "/c", spec: SPEC, registryRaws: raws.map((raw, i) => ({ path: `/c/_internal/r${i}.json`, raw })) });

describe("#15461 vigia de destino faltante: entrada cancelada não conta como feita", () => {
  it("destino cancelado e não republicado, 3 h depois do horário: alarma (sem dono)", () => {
    const f = findCortesWithoutOwner({ config: CFG_NO_TIMER, destination: "instagram", cortes: [input([registry("instagram", ["youtube_shorts", "threads_profile", "linkedin_profile"])])], now: new Date(AT + MAX_FIRE_LATENESS_MS + H) });
    assert.equal(f.length, 1);
    assert.equal(f[0]!.destination, "instagram");
  });

  it("destino republicado (entrada viva): não alarma", () => {
    const f = findCortesWithoutOwner({ config: CFG_NO_TIMER, destination: "instagram", cortes: [input([republished(["instagram", "youtube_shorts", "threads_profile", "linkedin_profile"])])], now: new Date(AT + MAX_FIRE_LATENESS_MS + H) });
    assert.deepEqual(f, []);
  });

  it("entrada cancelada num arquivo e viva em outro (cópia do registro): a viva vence, não alarma", () => {
    const f = findCortesWithoutOwner({ config: CFG_NO_TIMER, destination: "instagram", cortes: [input([registry("instagram", []), republished(["instagram"])])], now: new Date(AT + MAX_FIRE_LATENESS_MS + H) });
    assert.deepEqual(f, []);
  });

  it("timer do corte parado (heartbeat velho): destino cancelado e não republicado alarma timer-stale; republicado não", () => {
    const base = { config: CFG_TIMER, destination: "linkedin_profile", heartbeat: { ranAt: null }, now: new Date(AT + 20 * 60_000) };
    const f = findCortesWithStaleTimer({ ...base, cortes: [input([registry("linkedin_profile", [])])] });
    assert.equal(f.length, 1);
    assert.equal(f[0]!.kind, "timer-stale");
    assert.deepEqual(findCortesWithStaleTimer({ ...base, cortes: [input([republished(["linkedin_profile"])])] }), []);
  });
});

describe("#15461 timer do corte: entrada cancelada segue pendente", () => {
  it("no horário, destino do timer cancelado e não republicado: o timer publica", () => {
    const d = decideCorteTimerRun({ config: CFG_TIMER, spec: SPEC, registryRaws: input([registry("threads_profile", ["linkedin_profile"])]).registryRaws, now: new Date(AT + 10 * 60_000) });
    if (d.kind !== "publish") assert.fail(`${d.kind}: ${"reason" in d ? d.reason : ""}`);
    assert.deepEqual([...d.pending].sort(), ["instagram", "threads_profile"]);
  });

  it("passadas 3 h, destino do timer cancelado e não republicado: late com ele pendente", () => {
    const d = decideCorteTimerRun({ config: CFG_TIMER, spec: SPEC, registryRaws: input([registry("threads_profile", ["linkedin_profile", "instagram"])]).registryRaws, now: new Date(AT + MAX_FIRE_LATENESS_MS + H) });
    if (d.kind !== "late") assert.fail(d.kind);
    assert.deepEqual(d.pending, ["threads_profile"]);
  });

  it("passadas 3 h, destino fora do timer (youtube_shorts agendado pela API) cancelado e não republicado: alarme unregistered", () => {
    const d = decideCorteTimerRun({ config: CFG_TIMER, spec: SPEC, registryRaws: input([registry("youtube_shorts", ["linkedin_profile", "instagram", "threads_profile"])]).registryRaws, now: new Date(AT + MAX_FIRE_LATENESS_MS + H) });
    if (d.kind === "wait") assert.fail(d.reason);
    assert.ok(d.alarms?.some((a) => a.destination === "youtube_shorts" && a.key === "unregistered"), JSON.stringify(d));
  });

  it("tudo republicado: nada pendente e nenhum alarme", () => {
    const d = decideCorteTimerRun({ config: CFG_TIMER, spec: SPEC, registryRaws: input([republished(["youtube_shorts", "instagram", "threads_profile", "linkedin_profile"])]).registryRaws, now: new Date(AT + MAX_FIRE_LATENESS_MS + H) });
    if (d.kind !== "skip") assert.fail(d.kind);
    assert.equal(d.alarms, undefined);
  });
});
