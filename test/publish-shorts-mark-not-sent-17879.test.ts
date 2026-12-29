/**
 * #17879: `--mark DEST=URL` preserva o `scheduled_at` anterior em qualquer
 * destino, e `--mark-not-sent DEST` libera o reenvio de um `send_unknown`
 * conferido na rede. Só pasta temporária, sem rede.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDestinationDone, type ShortPublishedEntry } from "../scripts/lib/diaria/short-video.ts";
import { persistShortEntry, readShortsRegistry, SHORTS_NOT_SENT_FILE } from "../scripts/lib/diaria/shorts-published-store.ts";
import { markShortSending, readShortsSending } from "../scripts/lib/diaria/shorts-sending-marker.ts";
import { buildMarkEntry, parseMarkArg } from "../scripts/publish-shorts/run-checks.ts";
import { runMarkNotSent } from "../scripts/publish-shorts/mark.ts";
import { markNotSentArgsError, parseShortsCliArgs } from "../scripts/publish-shorts/cli.ts";

const AT = "2026-10-22T10:00:00.000Z";
const FUTURE = "2026-10-22T15:00:00.000Z";
const PAST = "2026-10-22T09:00:00.000Z";

function build(arg: string, previous: ShortPublishedEntry) {
  const r = buildMarkEntry(parseMarkArg(arg), undefined, AT, null, previous);
  assert.ok(r.ok);
  return r.entry;
}

describe("#17879 --mark preserva o scheduled_at anterior", () => {
  for (const d of ["youtube_shorts", "linkedin_profile", "x", "threads_profile", "instagram"]) {
    it(`${d}: agendado no futuro segue scheduled, com horário e id`, () => {
      const e = build(`${d}=https://example.com/p`, { destination: d, status: "scheduled", id: "plat-1", scheduled_at: FUTURE, at: PAST });
      assert.deepEqual([e.status, e.scheduled_at, e.id, e.url], ["scheduled", FUTURE, "plat-1", "https://example.com/p"]);
    });
    it(`${d}: horário passado vira published e mantém o horário`, () => {
      const e = build(`${d}=https://example.com/p`, { destination: d, status: "scheduled", id: "plat-1", scheduled_at: PAST, at: PAST });
      assert.deepEqual([e.status, e.scheduled_at, e.id], ["published", PAST, "https://example.com/p"]);
    });
  }
  it("id de preenchimento do send_unknown não é preservado", () => {
    const e = build("youtube_shorts=https://youtu.be/x", { destination: "youtube_shorts", status: "send_unknown", id: `send_unknown-${PAST}`, scheduled_at: FUTURE, at: PAST });
    assert.deepEqual([e.status, e.id], ["scheduled", "https://youtu.be/x"]);
  });
  it("página do Facebook sem horário mantém o video_id", () => {
    const e = build("facebook:diaria=https://facebook.com/reel/1", { destination: "facebook:diaria", status: "send_unknown", id: "987", scheduled_at: null, at: PAST });
    assert.deepEqual([e.status, e.id, e.scheduled_at], ["published", "987", null]);
  });
  it("registro cancelado não empresta o horário", () => {
    const e = build("x=https://x.com/1", { destination: "x", status: "scheduled", id: "buffer:a", scheduled_at: FUTURE, at: PAST, cancelled_at: PAST });
    assert.equal(e.status, "published");
    assert.equal(e.scheduled_at, undefined);
  });
});

describe("#17879 --mark-not-sent", () => {
  const unknown: ShortPublishedEntry = { destination: "linkedin_profile", status: "send_unknown", id: `send_unknown-${PAST}`, scheduled_at: null, at: PAST };
  const later = new Date("2026-10-22T14:00:00.000Z");
  const tmp = () => mkdtempSync(join(tmpdir(), "shorts-17879-"));

  it("libera o reenvio, inclusive com a entrada também no registro do timer, e guarda o histórico", () => {
    const dir = tmp();
    persistShortEntry(dir, "261022", "main", unknown);
    persistShortEntry(dir, "261022", "linkedin-timer", unknown);
    markShortSending(dir, "261022", "main", { destination: "linkedin_profile", started_at: PAST });
    assert.equal(runMarkNotSent({ dir, aammdd: "261022", destination: "linkedin_profile", now: later }), 0);
    assert.equal(isDestinationDone(readShortsRegistry(dir, "261022"), "linkedin_profile"), false);
    assert.deepEqual(readShortsSending(dir, "261022"), []);
    assert.equal(JSON.parse(readFileSync(join(dir, SHORTS_NOT_SENT_FILE), "utf8")).removed.length, 2);
  });
  it("recusa o que não é send_unknown", () => {
    const dir = tmp();
    persistShortEntry(dir, "261022", "main", { ...unknown, status: "published" });
    assert.equal(runMarkNotSent({ dir, aammdd: "261022", destination: "linkedin_profile", now: later }), 2);
    assert.equal(runMarkNotSent({ dir, aammdd: "261022", destination: "x", now: later }), 2);
    assert.equal(isDestinationDone(readShortsRegistry(dir, "261022"), "linkedin_profile"), true);
    assert.equal(existsSync(join(dir, SHORTS_NOT_SENT_FILE)), false);
  });
  it("recusa quando outro arquivo diz que saiu", () => {
    const dir = tmp();
    persistShortEntry(dir, "261022", "linkedin-timer", { ...unknown, status: "published", at: "2026-10-22T08:00:00.000Z" });
    persistShortEntry(dir, "261022", "main", unknown);
    assert.equal(runMarkNotSent({ dir, aammdd: "261022", destination: "linkedin_profile", now: later }), 2);
  });
  it("recusa com envio possivelmente em curso", () => {
    const dir = tmp();
    persistShortEntry(dir, "261022", "main", unknown);
    markShortSending(dir, "261022", "main", { destination: "linkedin_profile", started_at: PAST });
    assert.equal(runMarkNotSent({ dir, aammdd: "261022", destination: "linkedin_profile", now: new Date(AT) }), 2);
    assert.equal(isDestinationDone(readShortsRegistry(dir, "261022"), "linkedin_profile"), true);
  });
  it("é um passo próprio na CLI", () => {
    const check = (argv: string[]) => {
      const p = parseShortsCliArgs(argv);
      assert.ok(p.ok);
      return markNotSentArgsError(p.flags, p.values);
    };
    assert.equal(check(["261022", "--mark-not-sent", "x"]), null);
    assert.equal(check(["--corte", "slug", "--mark-not-sent", "x"]), null);
    for (const extra of [["--publish"], ["--mark", "x=https://x.com/1"], ["--only", "x"], ["--cancel"]]) {
      assert.match(check(["261022", "--mark-not-sent", "x", ...extra]) ?? "", /passo próprio/);
    }
    assert.match(check(["261022", "--mark-not-sent"]) ?? "", /precisa do destino/);
  });
});
