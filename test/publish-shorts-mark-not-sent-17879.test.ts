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
import { buildMarkEntry, coverSourceForMark, parseMarkArg } from "../scripts/publish-shorts/run-checks.ts";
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
  const VID = "AbCdEfGhIjK";
  const OTHER = "ZyXwVuTsRqP";
  const scheduled = (d: string, id: string, at: string, url?: string): ShortPublishedEntry => ({ destination: d, status: "scheduled", id, scheduled_at: at, at: PAST, ...(url ? { url } : {}) });
  const fields = (e: ShortPublishedEntry) => [e.status, e.scheduled_at, e.id];

  for (const d of ["linkedin_profile", "x", "threads_profile", "instagram"]) {
    const url = "https://example.com/p";
    it(`${d}: agendado no futuro segue scheduled, com horário e o id do mesmo post`, () => {
      const e = build(`${d}=${url}/`, scheduled(d, "plat-1", FUTURE, url));
      assert.deepEqual([...fields(e), e.url], ["scheduled", FUTURE, "plat-1", `${url}/`]);
    });
    it(`${d}: horário passado vira published e mantém o horário`, () => {
      const e = build(`${d}=${url}`, scheduled(d, "plat-1", PAST, url));
      assert.deepEqual(fields(e), ["published", PAST, url]);
    });
    it(`#17899 ${d}: id anterior que não é do post da URL não é herdado`, () => {
      const e = build(`${d}=${url}`, scheduled(d, "plat-1", FUTURE));
      assert.deepEqual(fields(e), ["scheduled", FUTURE, url]);
    });
  }
  it("#17899: id presente na URL (URN do LinkedIn) fica", () => {
    const e = build("linkedin_profile=https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A123/", scheduled("linkedin_profile", "urn:li:share:123", FUTURE));
    assert.equal(e.id, "urn:li:share:123");
  });
  it("#17899: youtube_shorts grava o videoId da URL, também depois de send_unknown", () => {
    const unknown: ShortPublishedEntry = { destination: "youtube_shorts", status: "send_unknown", id: `send_unknown-${PAST}`, scheduled_at: FUTURE, at: PAST };
    for (const url of [`https://youtu.be/${VID}`, `https://youtube.com/shorts/${VID}`, `https://www.youtube.com/watch?v=${VID}`]) {
      assert.deepEqual(fields(build(`youtube_shorts=${url}`, unknown)), ["scheduled", FUTURE, VID], url);
    }
  });
  it("#17899: URL de outro vídeo não mistura o id nem a capa do anterior", () => {
    const previous: ShortPublishedEntry = { ...scheduled("youtube_shorts", VID, FUTURE, `https://youtube.com/shorts/${VID}`), cover: { method: "thumbnails_set", ok: true } };
    const e = build(`youtube_shorts=https://youtu.be/${OTHER}`, previous);
    assert.deepEqual(fields(e), ["scheduled", FUTURE, OTHER]);
    assert.equal(coverSourceForMark(previous, e), undefined);
    assert.equal(coverSourceForMark(previous, build(`youtube_shorts=https://youtu.be/${VID}`, previous)), previous);
  });
  it("#17899: URL do YouTube sem videoId é recusada, sem gravar id falso", () => {
    for (const url of ["https://youtube.com/@diariabr", `https://studio.youtube.com/video/${VID}/edit`]) {
      const r = buildMarkEntry(parseMarkArg(`youtube_shorts=${url}`), undefined, AT);
      assert.equal(r.ok, false, url);
    }
  });
  for (const d of ["x", "x_profile", "tiktok"]) {
    it(`#17899 ${d}: agendado na Buffer e confirmado com a URL antes do horário vira published`, () => {
      const url = "https://example.com/p";
      const e = build(`${d}=${url}`, scheduled(d, "buffer:abc", FUTURE));
      assert.deepEqual(fields(e), ["published", FUTURE, url]);
    });
  }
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
