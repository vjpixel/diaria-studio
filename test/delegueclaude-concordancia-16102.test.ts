import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../workers/site/public/produto/delegueclaude/index.html", import.meta.url), "utf8");

it("oferta: 'projeto' concorda com 'usado' (#16102)", () => {
  assert.match(html, /O seu projeto montado durante os encontros e, entre um e outro, usado no seu trabalho/);
  assert.doesNotMatch(html, /usada no seu trabalho/);
});

// Divisão decidida pelo editor em 22/12/2026: "tarefa" é o que a pessoa repete
// toda semana; "projeto" é o que ela monta no curso.
it("'tarefa' no que se repete toda semana, com a concordância certa (#16302)", () => {
  assert.match(html, /<h1>A tarefa que você repete toda semana, <em>pedida em uma linha<\/em>\.<\/h1>/);
  assert.equal(html.match(/a tarefa que você repete toda semana\. Você sai com ela funcionando no Claude, pedida em uma linha\./g)?.length, 2);
  for (const trecho of [
    "a tarefa que mais toma o seu tempo",
    "No fim da turma, ela está funcionando",
    "a tarefa que você quer tirar da sua frente",
    "repetir a mesma tarefa para cada pessoa",
    "a tarefa sai no mesmo padrão sempre",
    "Para quem repete a mesma tarefa",
    "Serve para qualquer tarefa que você repete",
  ]) assert.ok(html.includes(trecho), trecho);
  assert.doesNotMatch(html, /projeto que você repete|repete o mesmo projeto|repetir o mesmo projeto/i);
});

it("'projeto' no que a pessoa monta no curso (#16302)", () => {
  for (const trecho of [
    "O seu projeto montado durante os encontros",
    "Um projeto seu funcionando no Claude",
    "escolher o projeto certo",
    "Ensinar o projeto e testar",
    "o plano do seu segundo projeto",
  ]) assert.ok(html.includes(trecho), trecho);
});
