/**
 * #14726 — regressão: guia com várias listas curtas de sub-procedimentos
 * (guia do dot, edição 261204) saía com `steps` = os 3 passos do "Allow
 * access", e o `## um` virava um post de 3 passos sem utilidade. Lista curta
 * num guia com 2+ listas-tutorial agora vira "sem steps" (texto corrido).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  enrichUseMelhorItem,
  extractUseMelhorSteps,
  useMelhorUmFormat,
  USE_MELHOR_SUBSECTION_MAX_STEPS,
} from "../scripts/lib/use-melhor-post.ts";

/** Recorte fiel da estrutura do guia do dot (help.openai.com), edição 261204. */
const DOT_GUIDE = [
  "Getting started with your dot | OpenAI Help Center",
  "Overview",
  "Your dot is a proactive assistant in ChatGPT that can help you take a project from an idea to work you can use.",
  "Getting started",
  "How do I set up my dot?",
  "Open chatgpt.com/dots in a desktop browser to start setup. Follow the prompts to set up your dot.",
  "Texting",
  "How do I text my dot?",
  "You can connect your phone in the ChatGPT mobile app, on desktop web, or in the desktop app:",
  "1. Open your dot’s profile and select Texting .",
  "2. Enter your phone number and select Send confirmation text .",
  "3. Enter the code you receive and select Verify phone number .",
  "How do I stop texts from my dot?",
  "1. Open your dot’s profile.",
  "2. Select Texting > Turn off texting .",
  "Controls and approvals",
  "How do I reset my dot?",
  "1. Open your dot’s profile and select the more options menu (•••) .",
  "2. Select Delete .",
  "3. Select Delete to confirm or Cancel to keep your dot.",
  "Troubleshooting your dot",
  "My dot can’t use my computer or local tools",
  "Enable local access in the ChatGPT desktop app on the computer you want your dot to use:",
  "1. Open your dot’s profile.",
  "2. Under Computers , find Your computer and select Allow access .",
  "3. Review the confirmation and select Allow access again.",
  "Keep that computer online with the ChatGPT app open.",
].join("\n");

describe("extractUseMelhorSteps — lista curta de sub-procedimento (#14726)", () => {
  it("guia do dot (várias listas curtas): sem steps, não os 3 passos do 'Allow access'", () => {
    assert.deepEqual(extractUseMelhorSteps(DOT_GUIDE), []);
  });

  it("enrichUseMelhorItem deixa o item sem `steps` → `## um` em prosa", () => {
    const item = enrichUseMelhorItem({ url: "https://help.openai.com/x", title: "Getting started with your dot", summary: "", score: 68 }, DOT_GUIDE);
    assert.equal(item.steps, undefined);
    assert.equal(useMelhorUmFormat(item), "prosa");
  });

  it("lista curta ÚNICA continua valendo (tutorial de 4 passos)", () => {
    const text = [
      "Como usar o Copilot no Excel",
      "Passo a passo",
      "1. Abra a planilha.",
      "2. Clique em Copilot na faixa de opções.",
      "3. Descreva o que quer calcular.",
      "4. Confira as células novas.",
      "Fontes",
    ].join("\n");
    assert.equal(extractUseMelhorSteps(text).length, 4);
  });

  it("lista LONGA vence mesmo com outra lista curta no guia (é o roteiro)", () => {
    const longRun = Array.from({ length: USE_MELHOR_SUBSECTION_MAX_STEPS + 2 }, (_, i) => `${i + 1}. Abra o passo ${i + 1} do assistente.`);
    const text = ["Passo a passo", ...longRun, "Para desligar", "1. Abra o perfil.", "2. Clique em Desligar."].join("\n");
    assert.equal(extractUseMelhorSteps(text).length, USE_MELHOR_SUBSECTION_MAX_STEPS + 2);
  });

  it("lista não-tutorial (sumário/requisitos) não conta como segunda lista", () => {
    const text = [
      "Requisitos",
      "1. Conta paga no plano Business.",
      "2. Navegador atualizado.",
      "Como configurar",
      "1. Abra o painel de administração.",
      "2. Clique em Integrações.",
      "3. Selecione o app e confirme.",
    ].join("\n");
    assert.deepEqual(extractUseMelhorSteps(text), [
      "Abra o painel de administração.",
      "Clique em Integrações.",
      "Selecione o app e confirme.",
    ]);
  });
});
