/**
 * #15691: a passada de leitura do pedido de dedup do gate 4 lista os pares que
 * o preset `dedup` do check-invariants não pega (EN x PT, pool x destaque
 * passado, pool x pool). Casos reais da 261216.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  readEditionItems,
  readPastItems,
  findCandidatePairs,
  formatTable,
  conceptsOf,
  slugText,
} from "../scripts/dedup-candidate-pairs.ts";

const REVIEWED = `TÍTULO

Título da edição

---

**DESTAQUE 1 | 🚀 LANÇAMENTO**

**[OpenAI lança modelo de código aberto](https://openai.com/index/open-model/)**

A OpenAI liberou os pesos de um modelo novo para pesquisadores.

Por que isso importa:

Muda o acesso.

---

**🚀 LANÇAMENTOS**

**[Claude agora cria widgets interativos nas conversas](https://claude.com/resources/articles/make-widgets)**
A Anthropic liberou widgets para os usuários do Claude montarem painéis dentro do chat.

---

**📡 RADAR**

**[A fresh wave of AI-led hacks hit dozens of US government websites](https://techcrunch.com/2026/12/15/a-fresh-wave-of-ai-led-hacks-hit-dozens-of-us-government-websites/)**
Hackers usaram IA para invadir sites de agências americanas.

**[Claude agora consegue criar widgets e gráficos dentro do chat](https://canaltech.com.br/inteligencia-artificial/claude-widgets/)**
O assistente da Anthropic passa a gerar widgets nas respostas.

**[Itaú compra startup de dados](https://forbes.com.br/itau-compra-startup/)**
Negócio de R$ 2 bi.

---
`;

const PAST = `# Passadas

## 2026-12-15 — "Falha da Microsoft abriu 80 sites dos EUA a hackers"

Links usados:
- https://example.com/microsoft-falha-sites-eua — Falha da Microsoft abriu 80 sites dos EUA a hackers
- https://example.com/outro — Um assunto sem relação alguma com o resto

## 2026-12-14 — "Outra"

Links usados:
- https://example.com/x — Banco central regula stablecoins no Brasil
`;

describe("dedup-candidate-pairs (#15691)", () => {
  const edition = readEditionItems(REVIEWED);
  const past = readPastItems(PAST, "261216", 5);
  const pairs = findCandidatePairs(edition, past);
  const table = formatTable(pairs);

  it("lê destaques e itens do pool da edição final", () => {
    const labels = edition.map((i) => i.label);
    assert.ok(labels.includes("D1"));
    assert.ok(labels.includes("RADAR"));
    assert.ok(labels.some((l) => l.startsWith("LAN")));
  });

  it("caso 261216 A: RADAR TechCrunch (EN) x D3 de 261215 (PT)", () => {
    const hit = pairs.find(
      (p) => p.scope === "past" && /AI-led hacks/.test(p.a.title) && /Microsoft abriu 80 sites/.test(p.b.title),
    );
    assert.ok(hit, `par ausente. Tabela:\n${table}`);
    assert.equal(hit.b.edition, "261215");
  });

  it("caso 261216 B: widgets do Claude em LANÇAMENTOS x RADAR Canaltech", () => {
    const hit = pairs.find(
      (p) =>
        p.scope === "edition" &&
        [p.a.url, p.b.url].some((u) => u.includes("claude.com/resources/articles/make-widgets")) &&
        [p.a.url, p.b.url].some((u) => u.includes("canaltech.com.br")),
    );
    assert.ok(hit, `par ausente. Tabela:\n${table}`);
  });

  it("não lista pares sem assunto em comum", () => {
    assert.ok(!pairs.some((p) => /Itaú/.test(p.a.title + p.b.title)));
    assert.ok(!pairs.some((p) => /stablecoins/.test(p.b.title)));
  });

  it("só olha edições anteriores à corrente e dentro da janela", () => {
    assert.equal(readPastItems(PAST, "261215", 5).length, 1);
    assert.equal(readPastItems(PAST, "261216", 1).length, 2);
  });
});

describe("dedup-candidate-pairs: ruído de slug/host (#15703)", () => {
  it("slugText: só o último segmento, sem host nem seções do caminho", () => {
    assert.equal(
      slugText("https://exame.com/inteligencia-artificial/claude-ganha-widgets/"),
      "claude ganha widgets",
    );
    assert.equal(slugText("https://blog.google/innovation-and-ai/products/gemini-app-update.html"), "gemini app update");
    assert.equal(slugText("https://example.com/12345"), "");
    assert.equal(slugText("não é url"), "");
  });

  it("host e seção do caminho não viram conceito", () => {
    const c = conceptsOf({
      title: "Itaú compra startup de dados",
      url: "https://exame.com/inteligencia-artificial/itau-compra-startup/",
    });
    for (const w of ["exame", "inteligencia", "artificial"]) assert.ok(!c.has(w), `${w} não devia entrar`);
    assert.ok(c.has("itau"));
  });

  it("duas matérias sem relação sob /inteligencia-artificial/ do mesmo veículo não formam par", () => {
    const a = {
      label: "RADAR",
      title: "Itaú compra startup de dados",
      url: "https://exame.com/inteligencia-artificial/itau-compra-startup/",
    };
    const b = {
      label: "RADAR",
      title: "Governo lança plano de chips",
      url: "https://exame.com/inteligencia-artificial/governo-plano-chips/",
    };
    assert.deepEqual(findCandidatePairs([a, b], []), []);
  });
});
