/**
 * #16275: a turma "Delegue ao Claude sem programar" foi adiada em uma semana, e
 * a página de vendas e o e-mail de boas-vindas continuaram com 11 a 14/01.
 *
 * As datas vivem em dois arquivos sem fonte comum: este teste trava as duas
 * superfícies na mesma turma (segunda a quinta, 18 a 21/01/2027) e impede que
 * uma mude sem a outra. Novo adiamento em janeiro: mudar `INICIO` e `FIM` aqui.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { montarMensagem } from "../scripts/lib/shared/hotmart-boas-vindas.ts";

const INICIO = 18;
const FIM = 21;
const pagina = readFileSync(resolve(import.meta.dirname, "../workers/site/public/produto/delegueclaude/index.html"), "utf8");
const emails = [montarMensagem("Maria", 1, true), montarMensagem("Maria", 1, false), montarMensagem("Maria", 2, false)];

describe("delegueclaude: datas da turma na página e no e-mail (#16275)", () => {
  it("a turma vai de segunda a quinta", () => {
    assert.equal(new Date(Date.UTC(2027, 0, INICIO)).getUTCDay(), 1);
    assert.equal(new Date(Date.UTC(2027, 0, FIM)).getUTCDay(), 4);
  });

  it("a página anuncia só as datas da turma, inclusive noite a noite", () => {
    const periodos = [...pagina.matchAll(/(\d{1,2}) a (\d{1,2})\/01/g)].map((m) => `${m[1]}-${m[2]}`);
    assert.ok(periodos.length > 0);
    assert.deepEqual([...new Set(periodos)], [`${INICIO}-${FIM}`]);
    const noites = [...pagina.matchAll(/class="quando">(\S+), (\d{1,2})\/01/g)].map((m) => `${m[1]} ${m[2]}`);
    assert.deepEqual(noites, [`Segunda ${INICIO}`, `Terça ${INICIO + 1}`, `Quarta ${INICIO + 2}`, `Quinta ${FIM}`]);
    assert.ok(pagina.includes(`em ${FIM}/01`) && pagina.includes(`antes de ${INICIO}/01`));
    const soltas = [...pagina.matchAll(/\b(\d{1,2})\/01\b/g)].map((m) => Number(m[1]));
    assert.deepEqual(soltas.filter((d) => d < INICIO || d > FIM), [], "a página cita data de janeiro fora da turma");
  });

  it("o e-mail traz as mesmas datas, nas duas ondas", () => {
    for (const { texto, html } of emails) {
      for (const corpo of [texto, html]) {
        assert.ok(corpo.includes(`de segunda, ${INICIO}/01, a quinta, ${FIM}/01`));
        assert.ok(corpo.includes(`Antes de ${INICIO}/01`) && corpo.includes(`Até ${INICIO}/01`));
        // As janelas das conversas individuais ("entre X e Y") não são datas da turma.
        const semJanelas = corpo.replace(/entre \d{1,2}\/\d{2} e \d{1,2}\/\d{2}/g, "");
        const datas = [...semJanelas.matchAll(/\b(\d{1,2})\/01\b/g)].map((m) => Number(m[1]));
        assert.deepEqual(datas.filter((d) => d !== INICIO && d !== FIM), [], "o e-mail cita data de janeiro fora da turma");
      }
    }
  });

  it("a sessão individual fica depois do último encontro, igual na página e no e-mail", () => {
    const naPagina = pagina.match(/depois do curso \(entre (\d{1,2})\/1 e (\d{1,2})\/1\)/);
    const noEmail = emails[0].texto.match(/depois do curso, entre (\d{1,2})\/01 e (\d{1,2})\/01/);
    assert.ok(naPagina && noEmail);
    assert.deepEqual(naPagina.slice(1), noEmail.slice(1));
    assert.ok(Number(naPagina[1]) > FIM);
  });
});
