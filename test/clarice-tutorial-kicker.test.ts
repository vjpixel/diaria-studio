import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifySection, renderClariceTutorial, renderClarice, renderVideoDoMes } from "../scripts/lib/mensal/monthly-render.ts";

const chunk = [
  "Diagnosticar o estado do texto antes de revisar",
  "",
  "Antes de pedir melhorias, vale ver o que está acontecendo agora.",
  "",
  "1. Clique em Detalhes no topo da tela.",
].join("\n");

describe("box CLARICE — TUTORIAL: kicker Clarice Lab", () => {
  it("classifica CLARICE — TUTORIAL como clarice-tutorial e DIVULGAÇÃO segue clarice", () => {
    assert.deepEqual(classifySection("CLARICE — TUTORIAL"), { kind: "clarice-tutorial" });
    assert.deepEqual(classifySection("CLARICE — DIVULGAÇÃO"), { kind: "clarice" });
  });

  it("tutorial mostra 'Clarice Lab' e não 'Desconto exclusivo'", () => {
    const out = renderClariceTutorial(chunk);
    assert.match(out, /Clarice Lab/);
    assert.ok(!out.includes("Desconto exclusivo"));
  });

  it("divulgação continua com 'Desconto exclusivo'", () => {
    assert.match(renderClarice(chunk), /Desconto exclusivo/);
  });
});

describe("seção VÍDEO DO MÊS (#14708)", () => {
  it("classifica e renderiza com kicker próprio", () => {
    assert.deepEqual(classifySection("VÍDEO DO MÊS"), { kind: "video-do-mes" });
    const out = renderVideoDoMes("[Título](https://youtu.be/x)\n\nDescrição.");
    assert.match(out, /Vídeo do mês/);
    assert.match(out, /href="https:\/\/youtu\.be\/x/);
  });
});
