/**
 * test/serie-vertical-ordem-timer-15655.test.ts (#15655)
 *
 * O alerta `ordem_por_conta` da série vertical (#15649) contava como presente
 * só o destino com entrada em `_internal/06-shorts-published.json`. Com o
 * timer do corte ligado, os destinos dele (instagram, linkedin_profile,
 * threads_profile, youtube_shorts e o linkedin_page_repost que vai junto) só
 * ganham registro quando o timer dispara: o episódio anterior autorizado para
 * hoje 12:00 virava `faltando` ao planejar o seguinte para 17:30. E a entrada
 * agendada trocada pelo `--replace-scheduled` (`06-shorts-replaced.json`)
 * seguia contando como presente.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brtSlotIso, serieEpisodeOrderByAccount, serieTimerScheduledEntries } from "../scripts/lib/diaria/serie-vertical.ts";

const TIMER = ["linkedin_profile", "threads_profile", "instagram", "youtube_shorts"];

describe("#15655 serieTimerScheduledEntries", () => {
  it("autorizados ∩ timer, mais o repost quando o perfil sai pelo timer, no slot do corte", () => {
    const r = serieTimerScheduledEntries({ now: new Date("2026-12-15T15:00:00Z"), authorized: ["instagram", "tiktok", "linkedin_profile", "linkedin_page_repost"], timerDestinations: TIMER, date: "261215", hhmm: "12:00" });
    assert.deepEqual(
      r.map((e) => [e.destination, e.scheduled_at]),
      [
        ["instagram", brtSlotIso("261215", "12:00")],
        ["linkedin_profile", brtSlotIso("261215", "12:00")],
        ["linkedin_page_repost", brtSlotIso("261215", "12:00")],
      ],
    );
  });
  it("sem autorização, sem hhmm ou sem o perfil no timer: nada (ou sem o repost)", () => {
    assert.deepEqual(serieTimerScheduledEntries({ now: new Date("2026-12-15T15:00:00Z"), authorized: null, timerDestinations: TIMER, date: "261215", hhmm: "12:00" }), []);
    assert.deepEqual(serieTimerScheduledEntries({ now: new Date("2026-12-15T15:00:00Z"), authorized: ["instagram"], timerDestinations: TIMER, date: "261215", hhmm: null }), []);
    assert.deepEqual(serieTimerScheduledEntries({ now: new Date("2026-12-15T15:00:00Z"), authorized: ["instagram"], timerDestinations: [], date: "261215", hhmm: "12:00" }), []);
    assert.deepEqual(
      serieTimerScheduledEntries({ now: new Date("2026-12-15T15:00:00Z"), authorized: ["linkedin_profile", "linkedin_page_repost"], timerDestinations: ["instagram"], date: "261215", hhmm: "12:00" }),
      [],
    );
  });
});

describe("#15655 ordem por conta com o timer autorizado", () => {
  const slot12 = brtSlotIso("261215", "12:00");
  it("episódio anterior autorizado e sem registro não vira faltando nos destinos do timer", () => {
    const r = serieEpisodeOrderByAccount({
      episodio: 3,
      destinos: ["instagram", "tiktok"],
      plannedAt: brtSlotIso("261215", "17:30"),
      anteriores: [
        { episodio: 1, slugs: ["s-1"], entries: [{ destination: "instagram", status: "published", at: "2026-12-14T15:00:00Z" }, { destination: "tiktok", status: "published", at: "2026-12-14T15:00:00Z" }] },
        { episodio: 2, slugs: ["s-2"], entries: [], timer: [{ destination: "instagram", status: "timer_authorized", scheduled_at: slot12 }] },
      ],
    });
    assert.deepEqual(r.contas, [{ destino: "tiktok", faltando: [2], depois: [] }]);
  });
  it("timer do anterior DEPOIS do planejado vira `depois`, não `faltando`", () => {
    const r = serieEpisodeOrderByAccount({
      episodio: 2,
      destinos: ["instagram"],
      plannedAt: brtSlotIso("261215", "09:00"),
      anteriores: [{ episodio: 1, slugs: ["s-1"], entries: [], timer: [{ destination: "instagram", status: "timer_authorized", scheduled_at: slot12 }] }],
    });
    assert.deepEqual(r.contas, [{ destino: "instagram", faltando: [], depois: [1] }]);
  });
});

describe("#15655 CLI: timer autorizado e 06-shorts-replaced.json", () => {
  let root: string;
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "scripts/serie-vertical.ts", "--raiz-video", join(root, "video"), "--cortes-dir", join(root, "cortes"), ...args], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
    });
  const put = (rel: string, content: string) => {
    const p = join(root, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
  };
  const ALL = ["youtube_shorts", "instagram", "facebook:diaria", "facebook:vjpixel", "linkedin_profile", "threads_profile", "x", "x_profile", "tiktok", "linkedin_page_repost"];
  const published = (aammdd: string, entries: unknown[]) => JSON.stringify({ aammdd, entries });
  before(() => {
    root = mkdtempSync(join(tmpdir(), "ordem-timer-15655-"));
    const q = "video/CONTEÚDOS/Quiz e dica";
    for (const r of ["Youtube", "Instagram", "Tiktok"]) put(`${q}/Dica_${r}_V1.mp4`, `dica-${r}`);
    put(`${q}/quiz-e-dica_3 Dica facil.xml`, "");
    // #1 publicado em tudo; o tiktok saiu agendado e depois foi trocado (--replace-scheduled): o ID antigo não conta.
    put("cortes/quiz-e-dica-1/corte.json", JSON.stringify({ date: "991214", hhmm: "12:00", publish_confirmed_at: "2099-12-13T12:00:00Z", publish_confirmed_destinations: ALL }));
    put("cortes/quiz-e-dica-1/serie-captions.json", "{}");
    put(
      "cortes/quiz-e-dica-1/_internal/06-shorts-published.json",
      published(
        "991214",
        ALL.map((d) => (d === "tiktok" ? { destination: d, status: "scheduled", id: "old-tt", at: "2099-12-13T12:00:00Z", scheduled_at: "2099-12-14T15:00:00Z" } : { destination: d, status: "published", id: `p-${d}`, at: "2099-12-14T15:00:00Z" })),
      ),
    );
    put("cortes/quiz-e-dica-1/_internal/06-shorts-replaced.json", JSON.stringify({ replaced: [{ destination: "tiktok", id: "old-tt", scheduled_at: "2099-12-14T15:00:00Z", replaced_at: "2099-12-13T13:00:00Z", new_video_sha256: null }] }));
    // #2 autorizado para um slot futuro às 12:00 em tudo; o timer ainda não disparou: só os destinos da API agendada
    // (facebook, x, tiktok) já têm registro.
    put("cortes/quiz-e-dica-2/corte.json", JSON.stringify({ date: "991215", hhmm: "12:00", publish_confirmed_at: "2099-12-15T09:00:00Z", publish_confirmed_destinations: ALL }));
    put("cortes/quiz-e-dica-2/serie-captions.json", "{}");
    put(
      "cortes/quiz-e-dica-2/_internal/06-shorts-published.json",
      published(
        "991215",
        ["facebook:diaria", "facebook:vjpixel", "x", "x_profile", "tiktok"].map((d) => ({ destination: d, status: "scheduled", id: `s-${d}`, at: "2099-12-15T09:00:00Z", scheduled_at: "2099-12-15T15:00:00Z" })),
      ),
    );
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("o #3 às 17:30 não acusa o #2 nos destinos do timer; o tiktok do #1 trocado falta", () => {
    const r = cli("--serie", "quiz-e-dica", "--episodio", "3", "--date", "991215", "--at", "17:30");
    assert.equal(r.status === 0 || r.status === 3, true, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.ordem_por_conta, [{ destino: "tiktok", faltando: [1], depois: [] }]);
    assert.doesNotMatch(r.stderr, /instagram sem|linkedin_profile sem|threads_profile sem|youtube_shorts sem|linkedin_page_repost sem/);
  });
});
