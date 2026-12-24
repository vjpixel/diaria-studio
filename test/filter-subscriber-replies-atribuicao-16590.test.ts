import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { filterSubscriberReplies, stripQuotedAndSignature } from "../scripts/filter-subscriber-replies.ts";

const quote = "\n\n> conteúdo citado da edição\n> mais uma linha";
const ATRIBUICOES = [
  "Pada Sel, 23 Des 2026 pukul 10.00 Pixel <news@example.com> menulis:",
  "Pada Sel, 23 Des 2026 pukul 10.00 Pixel <\nnews@example.com> menulis:",
  "Pada Sel, 23 Des 2026 pukul 10.00 Pixel <news@example.com>\nmenulis:",
  "Le mer 23 déc 2026 à 10:00, Pixel <news@example.com> a écrit :",
  "El mié, 23 dic 2026 a las 10:00, Pixel (<news@example.com>) escribió:",
  "2026年12月23日(水) 10:00 Pixel <news@example.com>:",
];

describe("#16590 — atribuição de citação em outro idioma", () => {
  for (const atribuicao of ATRIBUICOES) {
    it(`só emoji + citação é trivial: ${JSON.stringify(atribuicao)}`, () => {
      const body = `👍🙏\n\n${atribuicao}${quote}`;
      assert.equal(stripQuotedAndSignature(body), "👍🙏");
      const r = filterSubscriberReplies([{ thread_id: "t", from: "L <leitor@example.com>", subject: "Re: edição", body }]);
      assert.equal(r.replies[0]?.trivial, true);
    });
  }

  it("texto do leitor abaixo da citação não é perdido", () => {
    const body = `${ATRIBUICOES[0]}${quote}\n\nqueria saber o preço`;
    assert.match(stripQuotedAndSignature(body), /queria saber o preço/);
  });

  for (const [caso, texto] of [
    ["sem data nem endereço", "Minha dúvida é esta:"],
    ["só endereço", "Escreva para Ana <ana@example.com>:"],
    ["só data e hora", "A reunião de 23/12/2026 às 10:00 ficou assim:"],
    ["data e endereço sem hora", "Falei com Ana <ana@example.com> em 2026, segue:"],
  ] as const) {
    it(`mensagem do leitor terminada em ':' é mantida (${caso})`, () => {
      assert.equal(stripQuotedAndSignature(`${texto}${quote}`), texto);
    });
  }

  for (const texto of [
    "Mandei para Ana <ana@example.com> em 23/12/2026 às 10:00 e ela não respondeu, veja:",
    "Mandei para Ana <ana@example.com> em 23/12/2026 às 10h30:",
    "Obrigado! Pada Rab, 23 Des 2026 pukul 10.00 x <news@example.com> menulis:",
    "Em 23/12/2026 10:00 Ana <ana@example.com> me disse que não ia mais, veja:",
    // Limite aceito: abreviação com ponto antes da data fica (na dúvida, mantém).
    "Am Mi., 23. Dez. 2026 um 10:00 Uhr schrieb Pixel <news@example.com>:",
  ]) {
    it(`frase do leitor não é apagada: ${texto}`, () => {
      assert.equal(stripQuotedAndSignature(`${texto}${quote}`), texto);
      assert.equal(stripQuotedAndSignature(`Oi!\n\n${texto}${quote}`), `Oi!\n\n${texto}`);
    });
  }

  it("linha completa sem citação `>` abaixo é mantida", () => {
    const body = `${ATRIBUICOES[0]}\nisto é meu`;
    assert.equal(stripQuotedAndSignature(body), body);
  });

  it("linha do leitor colada acima não entra numa atribuição de 2 linhas", () => {
    const body = `em 2026 às 10:00 te escrevi\nAna <ana@example.com> disse:${quote}`;
    assert.match(stripQuotedAndSignature(`oi\n${body}`), /te escrevi\nAna/);
  });
});
