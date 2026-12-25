/**
 * #17016 — no Kit o D2|D3 chega em `preview_text` (`subtitle` vem de
 * `description`, `null` na edição diária), e o hub só enxergava o D1.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collectHubSources, HUB_KEYWORD_PATTERNS } from "../scripts/lib/hub-sources.ts";
import { normalizeKitBroadcast } from "../scripts/lib/shared/edition-cache-reader.ts";
import { getOpenaiChatgptHub } from "../scripts/lib/hubs/openai-chatgpt.ts";

// Shape de um broadcast real do cache Kit (GET /v4/broadcasts/{id}), edição de 19/11/2026.
const broadcast = {
  id: 27153192,
  subject: "OpenAI lança GPT-6.2 e corta preço em 20%",
  preview_text: "Califórnia processa OpenAI por agentes descontrolados | Gemini agora liga e faz compras por você",
  description: null,
  status: "completed",
  public: true,
  published_at: "2026-11-19T09:01:51Z",
  public_url: "https://diariabr.kit.com/posts/openai-lanca-gpt-6-2-e-corta-preco-em-20",
} as unknown as Parameters<typeof normalizeKitBroadcast>[0];

describe("#17016 — destaques 2 e 3 de edição do Kit entram no hub", () => {
  it("broadcast Kit casa o D2 vindo de preview_text", () => {
    const { rows } = collectHubSources([normalizeKitBroadcast(broadcast)], HUB_KEYWORD_PATTERNS["openai-chatgpt"], {
      overrides: {},
      discarded: [],
    });
    assert.deepEqual(rows[0]?.matchedHeadlines, [
      "OpenAI lança GPT-6.2 e corta preço em 20%",
      "Califórnia processa OpenAI por agentes descontrolados",
    ]);
  });

  it("o hub publicado cita e conta o processo da Califórnia", () => {
    const hub = getOpenaiChatgptHub();
    assert.match(hub.sections.flatMap((s) => s.paragraphs).join("\n"), /Califórnia processar a empresa/);
    const faq = hub.faq.find((f) => /processada judicialmente/.test(f.question));
    assert.match(faq!.answer, /^Sim, 5 processos/);
    assert.match(faq!.answer, /Califórnia/);
    const hack = hub.faq.find((f) => /invadindo sistemas/.test(f.question));
    assert.match(hack!.answer, /^Sim, 4 episódios/);
  });
});
