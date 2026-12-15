/**
 * filter-subscriber-replies-dropped-relevantes-9167.test.ts (#9167)
 *
 * O alerta de `droppedByTo` no resumo do gate só vale para assinante ou
 * respondente anterior; suporte de fornecedor fica só no stderr.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { filterSubscriberReplies, isRelevantDroppedSender } from "../scripts/filter-subscriber-replies.ts";

const to = "vjpixel@gmail.com";
const mk = (from: string, id: string) => ({
  thread_id: id,
  from,
  subject: "Re: chamado 123",
  date: "2026-12-14T10:00:00Z",
  to,
});
const threads = [mk("Suporte <help@contabilizei.com.br>", "t1"), mk("Ana <ana@leitora.com>", "t2")];

describe("droppedByTo relevantes (#9167)", () => {
  it("fornecedor fora da base não gera alerta; assinante endereçado à caixa pessoal gera", () => {
    const r = filterSubscriberReplies(threads, { isKnownSubscriber: (e) => e === "ana@leitora.com" });
    assert.equal(r.droppedByToCount, 2);
    assert.equal(r.droppedByToRelevantCount, 1);
    assert.deepEqual(r.droppedByToRelevantSenders, ["ana@leitora.com"]);
  });

  it("respondente anterior gera alerta mesmo sem ser assinante", () => {
    const r = filterSubscriberReplies(threads, {
      isKnownSubscriber: () => false,
      knownResponders: ["Help@Contabilizei.com.br"],
    });
    assert.deepEqual(r.droppedByToRelevantSenders, ["help@contabilizei.com.br"]);
  });

  it("nenhum relevante: contagem 0 (a linha do gate some), total preservado", () => {
    const r = filterSubscriberReplies(threads, { isKnownSubscriber: () => false, knownResponders: [] });
    assert.equal(r.droppedByToCount, 2);
    assert.equal(r.droppedByToRelevantCount, 0);
    assert.deepEqual(r.droppedByToRelevantSenders, []);
  });

  it("lookup que lança: fail-open, todos relevantes", () => {
    const r = filterSubscriberReplies(threads, {
      isKnownSubscriber: () => {
        throw new Error("db fora");
      },
    });
    assert.equal(r.droppedByToRelevantCount, 2);
  });

  it("sem fonte nenhuma: fail-open como antes", () => {
    const r = filterSubscriberReplies(threads);
    assert.equal(r.droppedByToRelevantCount, 2);
    assert.equal(isRelevantDroppedSender("x@y.com"), true);
  });

  it("gmail com ponto/plus casa a forma canônica", () => {
    assert.equal(
      isRelevantDroppedSender("a.na+x@gmail.com", (e) => e === "ana@gmail.com"),
      true,
    );
  });
  it("#15702: sem store + knownResponders vazio (combinação do main): todos relevantes", () => {
    const r = filterSubscriberReplies(threads, { isKnownSubscriber: undefined, knownResponders: [] });
    assert.equal(r.droppedByToRelevantCount, 2);
    assert.equal(isRelevantDroppedSender("x@y.com", undefined, []), true);
  });

  it("#15702: com store, knownResponders vazio segue filtrando", () => {
    assert.equal(isRelevantDroppedSender("x@y.com", () => false, []), false);
  });

  it("#15702: knownResponders canonicaliza os dois lados (john.doe x johndoe)", () => {
    assert.equal(isRelevantDroppedSender("john.doe@gmail.com", () => false, ["johndoe@gmail.com"]), true);
    assert.equal(isRelevantDroppedSender("johndoe@gmail.com", () => false, ["John.Doe@gmail.com"]), true);
  });
});
