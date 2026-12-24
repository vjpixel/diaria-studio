import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { filterSubscriberReplies, stripQuotedAndSignature } from "../scripts/filter-subscriber-replies.ts";
import { DEDICATED_SUBSCRIBER_REPLY_ADDRESSES } from "../scripts/lib/newsletter-reply-addresses.ts";

const quote = "\n\n> conteúdo citado da edição\n> mais uma linha";
/** Remetente do projeto: o que de fato aparece na atribuição de uma resposta. */
const NEWS = DEDICATED_SUBSCRIBER_REPLY_ADDRESSES[0];
const ATRIBUICOES = [
  `Pada Sel, 23 Des 2026 pukul 10.00 Pixel <${NEWS}> menulis:`,
  `Pada Sel, 23 Des 2026 pukul 10.00 Pixel <\n${NEWS}> menulis:`,
  `Pada Sel, 23 Des 2026 pukul 10.00 Pixel <${NEWS}>\nmenulis:`,
  `Le mer. 23 déc. 2026 à 10:00, Pixel <${NEWS}> a écrit :`,
  `Am Mi., 23. Dez. 2026 um 10:00 Uhr schrieb Pixel <${NEWS}>:`,
  `El mié, 23 dic 2026 a las 10:00, Pixel (<${NEWS}>) escribió:`,
  `2026年12月23日(水) 10:00 Pixel <${NEWS}>:`,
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
    "Em 23/12/2026 às 10:00 mandei a dúvida para Ana <ana@example.com>:",
    // Remetente do projeto: aqui quem segura é o limite de palavras antes do endereço.
    `Em 23/12/2026 às 10:00 mandei a dúvida para Ana <${NEWS}>:`,
    // 3 palavras antes do endereço: quem segura é o remetente ser de terceiro.
    "Em 23/12/2026 às 10:00 mandei para Ana <ana@example.com>:",
  ]) {
    it(`frase do leitor não é apagada: ${texto}`, () => {
      assert.equal(stripQuotedAndSignature(`${texto}${quote}`), texto);
      assert.equal(stripQuotedAndSignature(`Oi!\n\n${texto}${quote}`), `Oi!\n\n${texto}`);
    });
  }

  it("remetente de terceiro: a linha sai só quando o resto tem conteúdo", () => {
    const atribuicao = "Em 23/12/2026 às 10:00, Ana <ana@example.com> disse:";
    assert.equal(stripQuotedAndSignature(`qual é o preço?\n\n${atribuicao}${quote}`), "qual é o preço?");
    assert.equal(stripQuotedAndSignature(`👍\n\n${atribuicao}${quote}`), `👍\n\n${atribuicao}`);
  });

  it("linha completa sem citação `>` abaixo é mantida", () => {
    const body = `${ATRIBUICOES[0]}\nisto é meu`;
    assert.equal(stripQuotedAndSignature(body), body);
  });

  it("linha do leitor colada acima não entra numa atribuição de 2 linhas", () => {
    const body = `em 2026 às 10:00 te escrevi\nAna <ana@example.com> disse:${quote}`;
    assert.match(stripQuotedAndSignature(`oi\n${body}`), /te escrevi\nAna/);
  });
});
