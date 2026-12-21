/**
 * #16078 — regressão: a lista numerada do FAQ da página (perguntas) venceu os
 * passos reais do guia em `extractUseMelhorSteps` (edição 261222,
 * cursoschatgpt.com.br: `item.steps` saiu com as 6 perguntas e o `## um` virou
 * lista de perguntas). Fixture fiel à estrutura da página, sem dado pessoal.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { enrichUseMelhorItem, extractUseMelhorSteps, useMelhorUmFormat } from "../scripts/lib/use-melhor-post.ts";

const REAL_STEPS = [
  "Abra o ChatGPT e ative o Modo de Voz.",
  "Cole a descrição da vaga e peça que ele faça o papel do recrutador.",
  "Responda em voz alta e peça uma avaliação da resposta.",
  "Repita com as perguntas que mais travaram.",
];

const FAQ_QUESTIONS = [
  "O Modo de Voz do ChatGPT funciona na versão gratuita?",
  "Posso usar o ChatGPT durante a entrevista ao vivo para colar respostas?",
  "Quanto tempo devo treinar antes da entrevista?",
  "O ChatGPT guarda as minhas respostas?",
  "Funciona para entrevistas em inglês?",
  "Preciso informar à empresa que treinei com IA?",
];

function page(faqHeading: string): string {
  return [
    "Como treinar entrevistas de emprego com o ChatGPT em 2027",
    "Guia prático para simular o recrutador e melhorar as respostas.",
    "Passo a passo",
    ...REAL_STEPS.map((s, i) => `${i + 1}. ${s}`),
    "Exemplos de prompts",
    "Use o prompt abaixo para começar a simulação.",
    faqHeading,
    ...FAQ_QUESTIONS.map((q, i) => `${i + 1}. ${q}`),
    "Fontes",
  ].join("\n");
}

describe("extractUseMelhorSteps — FAQ numerado não é tutorial (#16078)", () => {
  it("FAQ mais longo que os passos reais: steps são os passos, não as perguntas", () => {
    const steps = extractUseMelhorSteps(page("Como tirar dúvidas: perguntas frequentes"));
    assert.deepEqual(steps, REAL_STEPS);
    assert.ok(steps.every((s) => !s.endsWith("?")));
  });

  it("FAQ com cabeçalho que casa TUTORIAL_HEADING ('Como ...') é descartado pelas perguntas", () => {
    const steps = extractUseMelhorSteps(page("Como funciona na prática?"));
    assert.deepEqual(steps, REAL_STEPS);
  });

  it("página só com FAQ numerado: sem steps (prosa)", () => {
    const text = [
      "Como treinar entrevistas com o ChatGPT",
      "Como tirar dúvidas: perguntas frequentes",
      ...FAQ_QUESTIONS.map((q, i) => `${i + 1}. ${q}`),
    ].join("\n");
    assert.deepEqual(extractUseMelhorSteps(text), []);
    const item = enrichUseMelhorItem({ url: "https://example.com/x", title: "t", summary: "", score: 60 }, text);
    assert.equal(item.steps, undefined);
    assert.equal(useMelhorUmFormat(item), "prosa");
  });

  it("FAQ de itens sem '?' mas com cabeçalho de FAQ também é descartado", () => {
    const text = ["Como usar", "FAQ", "1. Funciona no plano gratuito, com limite diário.", "2. Sim, a conversa fica no histórico."].join("\n");
    assert.deepEqual(extractUseMelhorSteps(text), []);
  });

  it("tutorial legítimo com um item em forma de pergunta continua valendo", () => {
    const text = ["Como configurar", "1. Abra o painel.", "2. Clique em Integrações.", "3. Tudo certo?"].join("\n");
    assert.equal(extractUseMelhorSteps(text).length, 3);
  });
});
