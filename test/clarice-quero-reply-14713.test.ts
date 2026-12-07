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
    assert.match(formatClariceRepliesReport([pending]).join("\n"), /priority_optin.*clarice-quero-optin\.ts antes de rascunhar/);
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
    // #15022: o opt-in é gravado ANTES do rascunho (não mais só lembrado no gate).
    assert.match(procedure, /scripts\/clarice-quero-optin\.ts --in/);
    assert.match(procedure, /Rascunhar \*\*apenas\*\* as threads de `recorded`/);
    assert.ok(procedure.indexOf("clarice-quero-optin.ts") < procedure.indexOf("create_draft"), "opt-in antes do create_draft");
    assert.match(playbook, /result\.clariceDraftReplies/);
    assert.match(procedure, /replyToMessageId: item.message_id/);
    assert.match(procedure, /context\/templates\/clarice-quero-reply.md/);
    assert.match(playbook, /Nunca `send`/);
    assert.match(template, /Olá\{nome\}!/);
    assert.match(template, /utm_source=clarice&utm_campaign=prioridade/);
    assert.match(template, /Você já está na lista e não precisa responder de novo/);
  });

  it("#15020: apresentação do Pixel vem antes da confirmação do quero", () => {
    const template = readFileSync("context/templates/clarice-quero-reply.md", "utf8");
    const paras = template.split(/\n\s*\n/).map((p) => p.trim());
    assert.equal(paras[0], "Olá{nome}!");
    assert.match(paras[1], /^Sou o Pixel, editor da/);
    assert.match(paras[2], /^Recebi seu "quero": a partir de agora/);
    assert.match(paras[3], /^Já que você quer receber nossas notícias primeiro/);
  });
});
