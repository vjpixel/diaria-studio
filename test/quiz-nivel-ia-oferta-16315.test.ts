/**
 * #16315, #16322: o resultado do quiz continuou convidando para a aula gratuita de
 * 17/12 depois que ela passou. Agora a oferta muda pela data: até o fim da aula
 * de 14/01/2027, convida para ela; depois, para a turma paga. Cada oferta tem de
 * citar as datas, o horário e o preço da página para onde o botão leva.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DELEGUE_AULA_FIM } from "../workers/site/src/index.ts";

const ler = (p: string) => readFileSync(new URL(`../workers/site/public/${p}`, import.meta.url), "utf8");
const quiz = ler("quiz/nivel-ia/index.html");
const curso = ler("produto/delegueclaude/index.html");
const inscricao = ler("evento/delegueclaude/index.html");

function entre(ini: string, fim: string): string {
  const i = quiz.indexOf(ini);
  assert.ok(i >= 0, `trecho não encontrado: ${ini}`);
  const j = quiz.indexOf(fim, i);
  assert.ok(j > i, `fim do trecho não encontrado: ${fim}`);
  return quiz.slice(i, j);
}

/** Roda a parte da oferta em `resultado()` com o relógio em `agora`, para os três níveis. */
function ofertas(agora: number): Record<1 | 2 | 3, string> {
  const links = entre("const NIVEL_NOME", "const ORIGEM");
  // A linha real de resultado(), para o teste cair se ela deixar de passar o nível.
  const link = quiz.match(/LINK_AULA = (linkAula\([^)]*\));/);
  assert.ok(link, "LINK_AULA não encontrado em resultado()");
  const cartoes = entre("  const aula = `", "  if (nivel === 1){");
  const niveis = entre("  if (nivel === 1){", "  registrar(nivel, n, total);");
  const roda = new Function(
    "Date", "location", "auto", "sessao", "nivel",
    `${links}
     const foco = nivel < 3 ? {t: 1} : null, AREAS_TXT = {1: "pedido"}, ganho = "", LINK_AULA = ${link[1]};
     let titulo, texto, oferta;
     ${cartoes}
     ${niveis}
     return oferta;`,
  );
  const Relogio = { now: () => agora, parse: Date.parse };
  const um = (nivel: number) => roda(Relogio, { search: "?utm_source=meta&utm_medium=paid&utm_campaign=c1&utm_content=AD1&fbclid=fb1" }, 2, "abc12345", nivel) as string;
  return { 1: um(1), 2: um(2), 3: um(3) };
}

it("o quiz e o Worker encerram a inscrição na mesma hora", () => {
  const m = quiz.match(/const AULA_FIM = Date\.parse\("([^"]+)"\)/);
  assert.ok(m);
  assert.equal(Date.parse(m[1]), DELEGUE_AULA_FIM);
});

it("o link leva UTMs, fbclid, nível, autoavaliação e sessão, antes e depois da aula", () => {
  const NOMES = { 1: "basico", 2: "intermediario", 3: "avancado" } as const;
  for (const agora of [DELEGUE_AULA_FIM - 1, DELEGUE_AULA_FIM]) {
    const todas = ofertas(agora);
    for (const nivel of [1, 2, 3] as const) {
      const href = todas[nivel].match(/href="([^"]+)"/)?.[1].replace(/&amp;/g, "&");
      assert.ok(href, todas[nivel]);
      assert.deepEqual(Object.fromEntries(new URL(href, "https://diar.ia.br").searchParams), {
        utm_source: "meta", utm_medium: "paid", utm_campaign: "c1", fbclid: "fb1", utm_content: "AD1-quiz-nivel",
        quiz_nivel: NOMES[nivel], quiz_auto: "intermediario", quiz_sessao: "abc12345",
      });
    }
  }
});

it("até o fim da aula, os três níveis convidam para a aula gratuita da página de inscrição", () => {
  const pagina = inscricao.match(/Quinta, (\d{2})\/01, às (\d{2}h)/);
  assert.ok(pagina, "a página de inscrição não traz a data no formato esperado");
  const dia = new Intl.DateTimeFormat("pt-BR", { weekday: "long", timeZone: "America/Sao_Paulo" })
    .format(DELEGUE_AULA_FIM - 1).replace("-feira", "");
  assert.ok(ofertas(DELEGUE_AULA_FIM - 1)[1].includes(`${dia}, ${pagina[1]} de janeiro`), `dia da semana: ${dia}`);
  for (const html of Object.values(ofertas(DELEGUE_AULA_FIM - 1))) {
    assert.match(html, /href="\/evento\/delegueclaude\?utm_source=meta&amp;/);
    assert.ok(html.includes(`${pagina[1]} de janeiro, às ${pagina[2]}`), html);
    assert.match(html, /gratuita/i);
    assert.doesNotMatch(html, /R\$|dezembro|undefined|\/produto\//);
  }
});

it("depois da aula, os três níveis oferecem a turma com as datas e o preço da página do curso", () => {
  const pagina = curso.match(/de (\d{2}) a (\d{2})\/01, das (\d{2}h) às (\d{2}h)/);
  assert.ok(pagina, "a página do curso não traz as datas no formato esperado");
  const [, inicio, fim, das, as] = pagina;
  assert.match(curso, /<p class="preco">R\$ 297 /);
  assert.match(curso, /R\$ 297 ou em até 12x · 30 dias de garantia/);
  for (const html of Object.values(ofertas(DELEGUE_AULA_FIM))) {
    assert.match(html, /href="\/produto\/delegueclaude\/\?utm_source=meta&amp;/);
    assert.ok(html.includes(`de ${inicio} a ${fim} de janeiro, das ${das} às ${as}`), html);
    assert.ok(html.includes("R$ 297, com 30 dias de garantia."), html);
    assert.doesNotMatch(html, /gratuit|grátis|dezembro|inscri|inscrev|undefined|\/evento\//i);
  }
});
