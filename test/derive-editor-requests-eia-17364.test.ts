/**
 * #17364: `eia-choice` disparava por mudança feita por script (placar da edição
 * anterior, bloco preenchido pela Etapa 3), e a descrição mostrava o começo do
 * bloco, igual dos dois lados.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyNewsletterDiff } from "../scripts/derive-editor-requests.ts";

const LEGENDA =
  "[Chital](https://pt.wikipedia.org/wiki/Axis%20axis) (Axis axis) no Parque Nacional de Keoladeo, Rajastão, Índia, " +
  "[Autora Exemplo](https://commons.wikimedia.org/wiki/User:Exemplo) / CC BY-SA 4.0.";

const md = (eia: string[]) =>
  ["**🚀 DESTAQUE 1 | LANÇAMENTO**", "", "Texto do destaque.", "", "---", "", ...eia, "", "---", "", "**📡 RADAR**", ""].join("\n");

const bloco = (legenda: string, pct: number) =>
  md(["**É IA?**", "", legenda, "", `Resultado da última edição: ${pct}% das pessoas acertaram.`]);

const eia = (a: string, b: string) => classifyNewsletterDiff(a, b).filter((r) => r.target === "eia");

test("só o placar atualizado por script não é pedido do editor", () => {
  assert.deepEqual(eia(bloco(LEGENDA, 46), bloco(LEGENDA, 44)), []);
});

test("placeholder preenchido pela Etapa 3 não é pedido do editor", () => {
  const placeholder = md(["É IA?", "", "[É IA? ainda processando, bloco será inserido na Etapa 3]"]);
  assert.deepEqual(eia(placeholder, bloco(LEGENDA, 59)), []);
  const emNegrito = md(["**É IA?**", "", "[É IA? ainda processando, bloco será inserido na Etapa 3]"]);
  assert.deepEqual(eia(emNegrito, bloco(LEGENDA, 59)), []);
});

test("legenda editada depois do caractere 100 aparece na descrição", () => {
  const nova = LEGENDA.replace("Autora Exemplo", "Outra Pessoa");
  const [pedido, ...resto] = eia(bloco(LEGENDA, 46), bloco(nova, 44));
  assert.equal(resto.length, 0);
  assert.equal(pedido.request_type, "eia-choice");
  const [antes, depois] = pedido.description.split(" → ");
  assert.match(antes, /Autora Exemplo/);
  assert.match(depois, /Outra Pessoa/);
  assert.doesNotMatch(pedido.description, /Resultado da última/);
});
