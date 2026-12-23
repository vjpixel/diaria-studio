/** #16351 — o alarme do documento PDF fecha só com publicação completa. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { allDailyDocumentsPublished } from "../scripts/lib/linkedin-daily-document.ts";
import { closeLinkedInDocumentFallbackAlarm } from "../scripts/lib/linkedin-document-alarm.ts";
import { alarmFindingMarker, type GhRunFn } from "../scripts/lib/alarm-issues.ts";

const post = (destaque: string, extra: Record<string, unknown> = {}) => ({
  platform: "linkedin",
  destaque,
  subtype: "main",
  status: "scheduled",
  format: "document",
  ...extra,
});
const none = new Set<ReturnType<typeof post>>();

describe("allDailyDocumentsPublished (#16351)", () => {
  const ids = ["d1", "d2", "um"];

  it("todos com documento", () => {
    assert.equal(allDailyDocumentsPublished(ids.map((d) => post(d)), ids, none), true);
  });

  it("parcial, falho, fallback ou só releitura do store não contam", () => {
    const all = ids.map((d) => post(d));
    assert.equal(allDailyDocumentsPublished(all.slice(0, 2), ids, none), false);
    assert.equal(allDailyDocumentsPublished([post("d1"), post("d2", { status: "failed" }), post("um")], ids, none), false);
    assert.equal(allDailyDocumentsPublished([post("d1"), post("d2", { status: "send_unknown" }), post("um")], ids, none), false);
    assert.equal(allDailyDocumentsPublished([post("d1"), post("d2", { format: "carousel" }), post("um")], ids, none), false);
    assert.equal(allDailyDocumentsPublished(all, ids, new Set(all)), false);
  });
});

describe("closeLinkedInDocumentFallbackAlarm (#16351)", () => {
  const check = "linkedin-daily-document-fallback";
  const body = alarmFindingMarker(check, `${check}:pdf_failed`);

  it("fecha a issue aberta deste alarme", () => {
    const calls: string[][] = [];
    const run: GhRunFn = (args) => {
      calls.push(args);
      return { status: 0, stdout: args[1] === "list" ? JSON.stringify([{ number: 5, body }]) : "", stderr: "" };
    };
    closeLinkedInDocumentFallbackAlarm(check, run);
    assert.deepEqual(calls.find((c) => c[1] === "close")?.slice(0, 3), ["issue", "close", "5"]);
  });

  it("falha de leitura não fecha nem lança", () => {
    const calls: string[][] = [];
    const run: GhRunFn = (args) => {
      calls.push(args);
      return { status: 1, stdout: "", stderr: "offline" };
    };
    closeLinkedInDocumentFallbackAlarm(check, run);
    assert.ok(!calls.some((c) => c[1] === "close"));
  });
});
