/**
 * #16315: o resultado do quiz continuou convidando para a aula gratuita de
 * 17/12 depois que ela passou. A oferta tem de citar a mesma turma, no mesmo
 * horário e preço, da página para onde o botão leva.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ler = (p: string) => readFileSync(new URL(`../workers/site/public/${p}`, import.meta.url), "utf8");
const quiz = ler("quiz/nivel-ia/index.html");
const curso = ler("produto/delegueclaude/index.html");
const resultado = quiz.slice(quiz.indexOf("function resultado()"), quiz.indexOf("registrar(nivel, n, total);"));

it("a oferta do quiz não cita a aula gratuita que já aconteceu (#16315)", () => {
  assert.ok(resultado.length > 500, "trecho da função resultado() não encontrado");
  assert.doesNotMatch(resultado, /gratuita|de dezembro|me inscrever/i);
});

it("datas, horário, preço e garantia do quiz são os da página do curso (#16315)", () => {
  const pagina = curso.match(/de (\d{2}) a (\d{2})\/01, das (\d{2}h) às (\d{2}h)/);
  assert.ok(pagina, "a página do curso não traz as datas no formato esperado");
  const [, inicio, fim, das, as] = pagina;
  const turma = `de ${inicio} a ${fim} de janeiro, das ${das} às ${as}`;
  assert.equal(resultado.split(turma).length - 1, 2, `o quiz deveria citar "${turma}" no cartão e no nível avançado`);
  assert.ok(resultado.includes("R$ 297, com 30 dias de garantia."));
  assert.match(curso, /R\$ 297 ou em até 12x · 30 dias de garantia/);
});
