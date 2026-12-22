/**
 * #16275: a turma "Delegue ao Claude sem programar" foi adiada em uma semana, e
 * a página de vendas e o e-mail de boas-vindas continuaram com 11 a 14/01.
 *
 * As datas vivem em dois arquivos sem fonte comum: este teste trava as duas
 * superfícies na mesma turma (segunda a quinta, 18 a 21/01/2027) e impede que
 * uma mude sem a outra. #16285: a mesma trava vale para as janelas da conversa de
 * planejamento e da sessão final, e para quem ganha cada uma.
 * Novo adiamento em janeiro: mudar as datas das constantes abaixo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { montarMensagem } from "../scripts/lib/shared/hotmart-boas-vindas.ts";

const INICIO = 18;
const FIM = 21;
/** Janelas das conversas individuais, em [dia, mês]: decisões do editor em 22/12/2026. */
const CONVERSA = [[21, 12], [13, 1]];
const SESSAO = [[24, 1], [4, 2]];
/** Fim do grupo da turma no WhatsApp: um mês depois do último encontro. */
const FIM_GRUPO = "21/02";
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

  it("as janelas da conversa e da sessão são as decididas, na página e no e-mail (#16285)", () => {
    // A página escreve "24/1" e o e-mail, "24/01": compara os números.
    const janela = (texto: string, antes: string) => {
      const m = texto.split(antes)[1]?.match(/^entre (\d{1,2})\/(\d{1,2}) e (\d{1,2})\/(\d{1,2})/);
      assert.ok(m, `sem janela depois de "${antes}"`);
      return [[Number(m[1]), Number(m[2])], [Number(m[3]), Number(m[4])]];
    };
    assert.deepEqual(janela(pagina, "ajustar o seu projeto ("), CONVERSA);
    assert.deepEqual(janela(emails[0].texto, "30 minutos comigo, "), CONVERSA);
    assert.deepEqual(janela(pagina, "depois do curso ("), SESSAO);
    assert.deepEqual(janela(emails[0].texto, "depois do curso, "), SESSAO);
    assert.deepEqual(janela(emails[1].texto, "depois do curso, "), SESSAO);
  });

  it("a conversa acaba antes do primeiro encontro; a sessão começa depois do último", () => {
    // Dezembro é 2026; os outros meses, 2027.
    const ms = ([d, m]: number[]) => Date.UTC(m === 12 ? 2026 : 2027, m - 1, d);
    const [turmaDe, turmaAte] = [ms([INICIO, 1]), ms([FIM, 1])];
    assert.ok(ms(CONVERSA[0]) < ms(CONVERSA[1]) && ms(CONVERSA[1]) < turmaDe);
    assert.ok(turmaAte < ms(SESSAO[0]) && ms(SESSAO[0]) < ms(SESSAO[1]));
  });

  it("o grupo da turma vai até um mês depois do último encontro (#16285)", () => {
    const prazos = [...pagina.matchAll(/Grupo da turma no WhatsApp, da compra até (\d{1,2}\/\d{2})/g)].map((m) => m[1]);
    assert.deepEqual(prazos, [FIM_GRUPO]);
    assert.equal(FIM_GRUPO, `${FIM}/02`);
  });

  it("a conversa de planejamento é das 20 primeiras compras; a sessão final, de toda a 1ª onda (#16285)", () => {
    const itens = [...pagina.matchAll(/<li class="bonus" data-bonus>([\s\S]*?)<\/li>/g)].map((m) => m[1]);
    const conversa = itens.filter((t) => t.includes("conversa individual"));
    const sessao = itens.filter((t) => t.includes("sessão individual"));
    assert.equal(conversa.length, 1);
    assert.equal(sessao.length, 1);
    assert.ok(conversa[0].includes("<b>Bônus até 21/12, para as 20 primeiras compras:</b>"));
    assert.ok(sessao[0].includes("<b>Bônus até 21/12:</b>"));
    assert.match(pagina, /A conversa individual de 30 minutos [^.<]*vale para as 20 primeiras compras até 21\/12/);
    assert.ok(!emails[1].texto.includes("conversa individual") && emails[1].texto.includes("sessão individual"));
  });
});
