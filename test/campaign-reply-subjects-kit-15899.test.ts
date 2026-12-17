/**
 * campaign-reply-subjects-kit-15899.test.ts (#15899)
 *
 * Respostas a broadcasts do Kit fora da edição diária caíam em droppedByTo
 * porque o assunto do broadcast não entrava em `campaignSubjects`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { listAllBroadcasts } from "../scripts/lib/kit-client.ts";
import { KIT_SUBJECTS_MAX_PAGES, collectKitBroadcastSubjects } from "../scripts/lib/campaign-reply-subjects.ts";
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

  // #15922: mais de 3 páginas, ordem antigo primeiro. Fixture offline, sem rede:
  // `listFn` do kit-client injetado com paginação por cursor (forma de
  // `pagination` conforme KitPagination do kit-client).
  const paged = (total: number, recentFrom: number) => async (o: { after?: string }) => {
    const start = o.after ? Number(o.after) : 0;
    const items = Array.from({ length: Math.min(100, total - start) }, (_, i) => {
      const n = start + i;
      return {
        id: n,
        subject: `Assunto ${n}`,
        send_at: n >= recentFrom ? "2026-12-15T10:00:00Z" : "2025-01-10T10:00:00Z",
        published_at: null,
        created_at: "2025-01-01T00:00:00Z",
      };
    });
    const next = start + items.length;
    return {
      broadcasts: items,
      pagination: { has_next_page: next < total, end_cursor: next < total ? String(next) : null },
    } as never;
  };

  it("regressão #15922: 450 broadcasts, antigo primeiro, os recentes ficam na 5ª página e são lidos", async () => {
    const r = await collectKitBroadcastSubjects({
      now,
      hasKey: true,
      listFn: () => listAllBroadcasts({ status: "completed", maxPages: KIT_SUBJECTS_MAX_PAGES }, paged(450, 440) as never),
    });
    assert.equal(r.subjects.length, 10);
    assert.ok(r.subjects.includes("Assunto 449"));
    assert.equal(r.skippedReason, null);
  });

  it("lista truncada no teto vira skippedReason (não silêncio)", async () => {
    const r = await collectKitBroadcastSubjects({
      now,
      hasKey: true,
      listFn: () => listAllBroadcasts({ status: "completed", maxPages: 3 }, paged(450, 440) as never),
    });
    assert.deepEqual(r.subjects, []);
    assert.match(r.skippedReason ?? "", /truncada/);
  });
});
