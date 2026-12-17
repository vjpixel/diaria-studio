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
