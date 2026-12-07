import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openClariceDb } from "../scripts/lib/clarice-db.ts";
import { recordQueroOptins } from "../scripts/clarice-quero-optin.ts";
import {
  capturedReplyKey,
  filterSubscriberReplies,
  formatClariceRepliesReport,
  priorityOptinChecker,
} from "../scripts/filter-subscriber-replies.ts";

const capture = (thread: string, from: string, body: string) => ({
  thread_id: thread,
  message_id: `m-${thread}`,
  from,
  to: "pixel@diar.ia.br",
  subject: "Re: Notícias do mês sobre IA: Anthropic vai à bolsa",
  date: "2026-12-07T15:53:00Z",
  body,
});

describe("#15038 'quero' com opt-in gravado pelo clarice-quero-optin não gera aviso falso", () => {
  const quero = capture("t-quero", "Gilberto <gilberto@example.com>", "Quero");
  const outro = capture("t-outro", "Ana <ana@example.com>", "Quero");

  it("opt-in gravado no store apaga o aviso só desse remetente (rascunho novo)", () => {
    const db = openClariceDb(":memory:");
    try {
      const rec = recordQueroOptins(db, [quero], ["t-quero"], "2026-12-07T16:00:00Z");
      assert.equal(rec.recorded.length, 1);
      const r = filterSubscriberReplies([quero, outro], { isClariceOptedIn: priorityOptinChecker(db) });
      const byThread = new Map(r.clariceReplies.map((c) => [c.thread_id, c]));
      assert.equal(byThread.get("t-quero")?.priority_optin_recorded, true);
      assert.equal(byThread.get("t-outro")?.priority_optin_recorded, undefined);
      const report = formatClariceRepliesReport(r.clariceReplies).join("\n");
      assert.doesNotMatch(report, /gilberto@example\.com: priority_optin não confirmado/);
      assert.match(report, /ana@example\.com: priority_optin não confirmado/);
    } finally {
      db.close();
    }
  });

  it("linha de 'já rascunhado' não conta como sem opt-in quem já está no store", () => {
    const db = openClariceDb(":memory:");
    try {
      recordQueroOptins(db, [quero], ["t-quero"], "2026-12-07T16:00:00Z");
      const keys = [quero, outro].map((t) => capturedReplyKey(t)!);
      const r = filterSubscriberReplies([quero, outro], {
        isClariceOptedIn: priorityOptinChecker(db),
        clariceDraftedKeys: keys,
      });
      assert.equal(r.clariceReplies.filter((c) => c.alreadyDrafted).length, 2);
      const report = formatClariceRepliesReport(r.clariceReplies).join("\n");
      assert.match(report, /2 "quero" com confirmação já rascunhada/);
      assert.match(report, /— 1 sem priority_optin confirmado/);
    } finally {
      db.close();
    }
  });

  it("sem consulta ao store o comportamento antigo (aviso) se mantém", () => {
    const report = formatClariceRepliesReport(filterSubscriberReplies([quero]).clariceReplies).join("\n");
    assert.match(report, /gilberto@example\.com: priority_optin não confirmado/);
  });

  it("checker consulta a tabela priority_optin", () => {
    const db = openClariceDb(":memory:");
    try {
      db.prepare("INSERT INTO priority_optin (email, added_at) VALUES (?, ?)").run("joao@example.com", "2026-12-07");
      const check = priorityOptinChecker(db);
      assert.equal(check("joao@example.com"), true);
      assert.equal(check("maria@example.com"), false);
    } finally {
      db.close();
    }
  });
});
