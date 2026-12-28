/**
 * #17337: lista de ferramentas que propõe teste ao leitor vai ao USE MELHOR.
 * Títulos e resumos reais (edição 261228 e #3987).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { categorizeWithRule, proposesReaderAction, type Article } from "../scripts/lib/launch-heuristics.ts";

const EXAME_5: Article = {
  url: "https://exame.com/inteligencia-artificial/cinco-ferramentas-de-ia-para-testar-no-recesso-e-voltar-ao-trabalho-com-novas-ideias-em-2027/",
  title: "Cinco ferramentas de IA para testar no recesso e voltar ao trabalho com novas ideias em 2027",
  summary: "Veja como testar Gemini Notebook, Perplexity, Gamma, Lovable e Suno, o que cada um faz e quais cuidados tomar antes de usar",
  type_hint: "noticia",
};

test("261228: cinco ferramentas para testar no recesso vai ao USE MELHOR", () => {
  assert.deepEqual(categorizeWithRule(EXAME_5), { category: "tutorial", rule: "reader-action" });
});

test("cada metade do convite basta, com a lista no título", () => {
  assert.equal(proposesReaderAction({ ...EXAME_5, summary: "" }), true);
  assert.equal(
    proposesReaderAction({ ...EXAME_5, title: "Cinco ferramentas de IA para o recesso" }),
    true,
  );
});

test("261228: cinco prompts mais usados (CNN) e detectores (Exame) seguem no RADAR", () => {
  for (const a of [
    {
      url: "https://www.cnnbrasil.com.br/pop/o-que-os-brasileiros-mais-pediram-para-a-ia-do-google-em-2026-veja-os-cinco-prompts-mais-usados/",
      title: "O que os brasileiros mais pediram para a IA do Google em 2026? Veja os cinco prompts mais usados",
      summary: 'Inteligência Artificial tomou conta da internet e criou "trends" que até famosos não deixaram de participar',
    },
    {
      url: "https://exame.com/tecnologia/examelab/da-para-saber-se-um-texto-foi-feito-por-ia-entenda-os-limites-dos-detectores/",
      title: "Dá para saber se um texto foi feito por IA? Entenda os limites dos detectores",
      summary: "Ferramentas podem confundir texto humano com texto de IA. Histórico de edição, fontes e verificação do processo ajudam mais que um único placar.",
    },
  ]) {
    assert.equal(proposesReaderAction(a), false, a.title);
    assert.equal(categorizeWithRule(a).category, "noticias", a.title);
  }
});

test("#3987: ranking e lista sem ação proposta não casam", () => {
  for (const title of [
    "As 10 melhores ferramentas de IA para produtividade em 2026",
    "As 10 melhores ferramentas de IA para testar em 2026",
    "14 ferramentas de IA para usar no seu negócio e ganhar produtividade",
    "3 ferramentas para testar modelos de linguagem",
    "8 ferramentas para descobrir se texto, foto ou vídeo foram feitos por IA",
    "OpenAI cria ferramentas para testar a segurança de agentes",
  ]) {
    assert.equal(proposesReaderAction({ url: "https://exemplo.com/a", title }), false, title);
  }
  // "veja como testar" sem lista no título não basta.
  assert.equal(
    proposesReaderAction({ url: "https://exemplo.com/a", title: "Google anuncia o Gemini 4", summary: "Veja como testar." }),
    false,
  );
});
