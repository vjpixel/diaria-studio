import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  filterSubscriberReplies, selectClariceDraftReplies, formatClariceRepliesReport,
  type ClariceNewsReply,
} from "../scripts/filter-subscriber-replies.ts";

describe("#14713 confirmação do quero", () => {
  it("seleciona só quero não respondido, mesmo se o opt-in já foi triado", () => {
    const base: ClariceNewsReply = {
      from: "leitor@example.com", subject: "Re: Notícias do mês sobre IA",
      kind: "quero", reason: "", data_deletion: false,
    };
    const pending = { ...base, thread_id: "pending" };
    const triaged = { ...base, thread_id: "triaged", triaged_in: "lote" };
    assert.deepEqual(selectClariceDraftReplies([
      pending, triaged, { ...base, alreadyRepliedByEditor: true },
      ...(["saida", "suporte", "ambiguo", "ruido"] as const).map(kind => ({ ...base, kind })),
    ]), [pending, triaged]);
    assert.match(formatClariceRepliesReport([pending]).join("\n"), /priority_optin.*antes de enviar/);
    assert.doesNotMatch(formatClariceRepliesReport([triaged]).join("\n"), /não confirmado/);
  });

  it("preserva ID da mensagem e SENT da captura até a seleção", () => {
    const capture = {
      thread_id: "thread", message_id: "message", from: "Ana <ana@example.com>",
      to: "pixel@diar.ia.br", subject: "Re: Notícias do mês sobre IA: novidades",
      body: "quero",
    };
    const result = filterSubscriberReplies([capture]);
    assert.equal(result.clariceDraftReplies.length, 1);
    assert.equal(result.clariceDraftReplies[0].message_id, "message");
    assert.equal(result.clariceDraftReplies[0].displayFrom, capture.from);
    assert.equal(filterSubscriberReplies([{ ...capture, alreadyRepliedByEditor: true }]).clariceDraftReplies.length, 0);
    assert.equal(filterSubscriberReplies([capture], { previouslyCaptured: [capture] }).clariceDraftReplies.length, 0);
  });

  it("playbook usa template aprovado, replyToMessageId e gate sem envio automático", () => {
    const playbook = readFileSync(".claude/agents/orchestrator-stage-0-replies.md", "utf8");
    const template = readFileSync("context/templates/clarice-quero-reply.md", "utf8");
    const procedure = readFileSync("context/templates/clarice-quero-reply-procedure.md", "utf8");
    assert.match(playbook, /ler e executar `context\/templates\/clarice-quero-reply-procedure.md` antes do passo 4/);
    assert.match(procedure, /reutilizar e listar no gate, sem duplicar/);
    assert.match(procedure, /priority_optin não verificado/);
    assert.match(playbook, /result\.clariceDraftReplies/);
    assert.match(procedure, /replyToMessageId: item.message_id/);
    assert.match(procedure, /context\/templates\/clarice-quero-reply.md/);
    assert.match(playbook, /Nunca `send`/);
    assert.match(template, /Olá\{nome\}!/);
    assert.match(template, /utm_source=clarice&utm_campaign=prioridade/);
    assert.match(template, /Você já está na lista e não precisa responder de novo/);
  });
});
