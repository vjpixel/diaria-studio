/** #15276: "médicos falsos no YouTube" não é caso de uso de IA em saúde. */
import { it } from "node:test";
import assert from "node:assert/strict";
import { getGoogleGeminiHub } from "../scripts/lib/hubs/google-gemini.ts";

it("FAQ de saúde conta só os 2 casos que linka", () => {
  const answers = getGoogleGeminiHub().faq.map((f) => f.answer);
  assert.ok(answers.some((a) => a.startsWith("Sim, 2 casos concretos")));
});
