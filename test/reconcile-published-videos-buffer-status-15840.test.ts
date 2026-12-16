import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { bufferVideoObservation, reconcileVideoRecord } from "../scripts/reconcile-published-videos.ts";
import type { BufferPostResponse } from "../scripts/verify-twitter-posts.ts";

describe("#15840 bufferVideoObservation: status não terminal não é falha", () => {
  for (const status of ["scheduled", "draft", "needs_approval", "sending", "sent"] as const) {
    it(`${status} sem permalink é inconclusivo (null)`, () => {
      assert.equal(bufferVideoObservation({ status }), null);
    });
  }

  it("status desconhecido também é inconclusivo", () => {
    assert.equal(bufferVideoObservation({ status: "queued" } as unknown as BufferPostResponse), null);
  });

  it("error é a única falha confirmada, com a mensagem", () => {
    assert.deepEqual(bufferVideoObservation({ status: "error", error: { message: "boom" } }), { published: false, failureReason: "boom" });
  });

  it("permalink https vence qualquer status; queryError e status ausente são null", () => {
    assert.deepEqual(bufferVideoObservation({ status: "sent", externalLink: "https://x.com/a/1", sentAt: "2026-12-16T10:00:00Z" }),
      { published: true, url: "https://x.com/a/1", publishedAt: "2026-12-16T10:00:00Z" });
    assert.equal(bufferVideoObservation({ queryError: "x", status: "scheduled" }), null);
    assert.equal(bufferVideoObservation({}), null);
  });

  it("corte vencido: scheduled não gera observação; só error vira failed", () => {
    const entry = { id: "buffer:1", status: "scheduled", scheduled_at: "2026-12-15T10:00:00Z" };
    assert.equal(bufferVideoObservation({ status: "scheduled" }), null); // o reader lança e o registro é preservado
    const failed = reconcileVideoRecord(entry, bufferVideoObservation({ status: "error", error: { message: "boom" } })!, new Date("2026-12-16T10:00:00Z"), false, true);
    assert.equal(failed.status, "failed");
    assert.equal(failed.failure_reason, "boom");
  });
});
