import { test } from "node:test";
import assert from "node:assert/strict";
import { isRelevantResearchVideo } from "../scripts/lib/diaria/youtube-title-research.ts";

const url = "https://example.com/x";

// #15884: nome + versão não conta como 2 termos.
test("produto com versão sozinho não passa (#15884)", () => {
  assert.equal(isRelevantResearchVideo("Gemini 3 faz tarot com IA", { title: "Google lança Gemini 3 com IA", url }), false);
  assert.equal(isRelevantResearchVideo("Claude 4 para tarot", { title: "Anthropic é processada por causa do Claude 4", url }), false);
  assert.equal(isRelevantResearchVideo("EU AI Act", { title: "EU AI Act entra em vigor", url }), false);
});

test("produto com versão mais um termo comum passa (#15884)", () => {
  assert.equal(isRelevantResearchVideo("Google Gemini 3 com IA: lançamento e testes", { title: "Google lança Gemini 3 com IA", url }), true);
});

test("pares independentes valem 1 termo cada; par com componente em comum vale 1 só (#15884)", () => {
  assert.equal(isRelevantResearchVideo("GPT-5 vs Claude 4 comparado", { title: "GPT-5 contra Claude 4 no teste", url }), true);
  // "eu ai" e "ai act" dividem "ai": um grupo, 1 termo, insuficiente.
  assert.equal(isRelevantResearchVideo("EU AI Act", { title: "EU AI Act vira lei", url }), false);
});

test("marca de IA com versão colada ('gpt4o') vale como contexto de IA (#15880)", () => {
  assert.equal(isRelevantResearchVideo("gpt4o muda tudo no mercado", { title: "Novo gpt4o muda tudo no mercado com IA", url }), true);
});

test("par sozinho em comum é recusado, por premissa conservadora (#15884)", () => {
  assert.equal(isRelevantResearchVideo("Claude 4 review", { title: "Anthropic lança Claude 4", url }), false);
});

// #15883: título NFD não parte palavras nos acentos.
test("título NFD casa como NFC (#15883)", () => {
  const d1 = { title: "Câmara aprova urgência do Marco Legal da IA", url };
  const video = "Decisões da Câmara sobre IA: urgência";
  assert.equal(isRelevantResearchVideo(video, d1), true);
  assert.equal(isRelevantResearchVideo(video.normalize("NFD"), d1), true);
});

// #15880: marca de IA no vídeo vale como contexto de IA.
test("vídeo com OpenAI/ChatGPT sem 'IA' solta passa (#15880)", () => {
  assert.equal(
    isRelevantResearchVideo("GPT-6 chegou: OpenAI mostra o novo ChatGPT", { title: "OpenAI lança GPT-6 e muda o ChatGPT com IA", url }),
    true,
  );
});

test("vídeo sem IA nem marca segue descartado (#15880)", () => {
  assert.equal(isRelevantResearchVideo("Câmara fria: urgência no frigorífico", { title: "Câmara aprova urgência do Marco Legal da IA", url }), false);
});
