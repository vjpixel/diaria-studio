/**
 * campaign-reply-subjects-kit-15899.test.ts (#15899)
 *
 * Respostas a broadcasts do Kit fora da edição diária caíam em droppedByTo
 * porque o assunto do broadcast não entrava em `campaignSubjects`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collectKitBroadcastSubjects } from "../scripts/lib/campaign-reply-subjects.ts";
import { filterSubscriberReplies } from "../scripts/filter-subscriber-replies.ts";

const SUBJECT = "Que tarefa você quer ver automatizada no Delegue ao Claude?";
const now = new Date("2026-12-17T12:00:00Z");
const b = (subject: string, send_at: string | null) => ({
  subject,
  send_at,
  published_at: null,
  created_at: "2026-01-01T00:00:00Z",
});

describe("collectKitBroadcastSubjects (#15899)", () => {
  it("coleta assuntos recentes, ignora antigos e vazios", async () => {
    const r = await collectKitBroadcastSubjects({
      now,
      hasKey: true,
      listFn: async () => ({
        broadcasts: [b(SUBJECT, "2026-12-15T10:00:00Z"), b("Velho", "2026-01-10T10:00:00Z"), b("  ", "2026-12-15T10:00:00Z")],
      }),
    });
    assert.deepEqual(r.subjects, [SUBJECT]);
    assert.equal(r.skippedReason, null);
  });

  it("sem chave: não chama a API e informa o motivo", async () => {
    let called = false;
    const r = await collectKitBroadcastSubjects({
      hasKey: false,
      listFn: async () => {
        called = true;
        return { broadcasts: [] };
      },
    });
    assert.equal(called, false);
    assert.deepEqual(r.subjects, []);
    assert.match(r.skippedReason ?? "", /KIT_API_KEY/);
  });

  it("falha de API é fail-soft", async () => {
    const r = await collectKitBroadcastSubjects({
      hasKey: true,
      listFn: async () => {
        throw new Error("boom");
      },
    });
    assert.deepEqual(r.subjects, []);
    assert.match(r.skippedReason ?? "", /boom/);
  });

  it("regressão: resposta a pixel@ com assunto do broadcast do Kit deixa de cair em droppedByTo", async () => {
    const thread = {
      thread_id: "t1",
      from: "Ana <ana@leitora.com>",
      to: "pixel@diar.ia.br",
      subject: `Re: ${SUBJECT}`,
      date: "2026-12-16T10:00:00Z",
    };
    assert.equal(filterSubscriberReplies([thread], { campaignSubjects: [] }).droppedByToCount, 1);
    const { subjects } = await collectKitBroadcastSubjects({
      now,
      hasKey: true,
      listFn: async () => ({ broadcasts: [b(SUBJECT, "2026-12-15T10:00:00Z")] }),
    });
    const r = filterSubscriberReplies([thread], { campaignSubjects: subjects });
    assert.equal(r.droppedByToCount, 0);
    assert.equal(r.replies.length, 1);
  });
});
