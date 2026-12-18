import { test } from "node:test";
import assert from "node:assert/strict";
import { isRelevantResearchVideo } from "../scripts/lib/diaria/youtube-title-research.ts";

// #15879: IA/AI, stopwords sem acento e números soltos não contam como termo em comum.
const noisePairs = [
  { d1: "Câmara aprova urgência do Marco Legal da IA", video: "Câmara fria: como a IA ajuda o frigorífico" },
  { d1: "Gemini Decision 2 muda decisões com IA", video: "Gemini tarot com IA" },
  { d1: "OpenAI não divulga dados de treino da IA", video: "Por que não usar IA no trabalho" },
];

for (const { d1, video } of noisePairs) {
  test(`ruído com IA/stopword/número solto é recusado: ${video}`, () => {
    assert.equal(isRelevantResearchVideo(video, { title: d1, url: "https://example.com/x" }), false);
  });
}

test("vídeo realmente do assunto continua passando", () => {
  assert.equal(
    isRelevantResearchVideo("Marco Legal da Inteligência Artificial: Câmara aprova urgência", {
      title: "Câmara aprova urgência do Marco Legal da IA",
      url: "https://example.com/x",
    }),
    true,
  );
  assert.equal(
    isRelevantResearchVideo("Gemini Decision 2: novo modelo de AI", {
      title: "Gemini Decision 2 muda decisões com IA",
      url: "https://example.com/x",
    }),
    true,
  );
});

// Nome + versão de 1 dígito é um termo (#15879, finding do review da PR #15882).
const launchPairs = [
  { d1: "Anthropic lança Claude 4", url: "https://example.com/anthropic-lanca-claude-4", video: "Anthropic Claude 4 review: is it good?" },
  { d1: "OpenAI lança GPT-5", url: "https://example.com/openai-gpt-5", video: "OpenAI GPT 5 hands-on" },
  { d1: "Meta libera Llama 3", url: "https://example.com/meta-llama-3", video: "Meta Llama 3 explained" },
  { d1: "Sora 2 chega ao Brasil", url: "https://example.com/x", video: "Sora 2 chega ao Brasil, testado" },
  { d1: "EU AI Act entra em vigor", url: "https://example.com/x", video: "EU AI Act entra em vigor: what changes" },
];

for (const { d1, url, video } of launchPairs) {
  test(`lançamento com versão de 1 dígito não é rejeitado: ${video}`, () => {
    assert.equal(isRelevantResearchVideo(video, { title: d1, url }), true);
  });
}

test("número solto sem nome ao lado segue não contando", () => {
  assert.equal(
    isRelevantResearchVideo("Resumo de 2026 em 2 minutos", { title: "Balanço de 2026 em 2 passos", url: "https://example.com/x" }),
    false,
  );
});
