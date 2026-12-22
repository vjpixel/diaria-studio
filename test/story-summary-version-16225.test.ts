/**
 * test/story-summary-version-16225.test.ts (#16225, #633)
 *
 * Caso real 261223: dois itens do RADAR repetiam fato já publicado e chegaram
 * ao gate 4 sem aviso, porque a manchete não traz a versão (só a descrição) e
 * o hífen do TechTudo era U+2011.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractProductVariants, extractVersionedProducts } from "../scripts/lib/same-fact-check.ts";
import { findStoryTwice, type PastStoryItem, type StoryItem } from "../scripts/lib/story-twice-in-edition.ts";

const techtudo: StoryItem = {
  label: "RADAR",
  title: "ChatGPT agora entende o que você vê e ouve em tempo real",
  url: "https://www.techtudo.com.br/noticias/2026/12/chatgpt-agora-entende-o-que-voce-ve-e-ouve-em-tempo-real-veja-como-edsoftwares.ghtml",
  summary: "A OpenAI lançou o GPT\u2011Live\u20111.2, modelo de voz que processa fala e vídeo da câmera ou da tela do celular durante a conversa.",
};

const g1: StoryItem = {
  label: "RADAR",
  title: "Anthropic, criadora do Claude, lança novos modelos de IA com regras de segurança mais rígidas",
  url: "https://g1.globo.com/tecnologia/noticia/2026/12/21/anthropic-novos-modelos.ghtml",
  summary: "Claude Opus 5.6 e Claude Sonnet 5.6 mantêm os preços dos antecessores e restringem pedidos de criptoanálise.",
};

const past: PastStoryItem[] = [
  {
    aammdd: "261221",
    highlight: false,
    label: "LANÇAMENTOS",
    title: "Introducing GPT-Live-1.2 with full-duplex video",
    url: "https://openai.com/index/introducing-gpt-live-1-2",
  },
  {
    aammdd: "261222",
    highlight: true,
    label: "D2",
    title: "Claude Sonnet 5.6 vira padrão no plano grátis",
    url: "https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6",
  },
];

describe("#16225: versão do produto só no resumo", () => {
  it("TechTudo × 261221 (LANÇAMENTOS) gera aviso", () => {
    const [w, ...rest] = findStoryTwice([], [techtudo], past);
    assert.equal(rest.length, 0);
    assert.equal(w.scope, "past");
    assert.equal(w.matched_edition, "261221");
    assert.equal(w.matched_label, "LANÇAMENTOS");
    assert.equal(w.signal, "produto no resumo: live 1.2");
  });

  it("g1 × 261222 (D2) gera aviso", () => {
    const [w, ...rest] = findStoryTwice([], [g1], past);
    assert.equal(rest.length, 0);
    assert.equal(w.matched_edition, "261222");
    assert.equal(w.matched_label, "D2");
    assert.equal(w.signal, "produto no resumo: sonnet 5.6");
  });

  it("GPT‑Live‑1.2 com U+2010 a U+2013 extrai live 1.2", () => {
    for (const h of ["\u2010", "\u2011", "\u2012", "\u2013"]) {
      assert.deepEqual([...extractVersionedProducts(`GPT${h}Live${h}1.2`)], ["live 1.2"]);
    }
    assert.equal(extractProductVariants("GPT\u20116.1 Astra").get("gpt 6.1"), "astra");
  });

  it("faixa com meia-risca não vira versão de produto", () => {
    assert.equal(extractVersionedProducts("Plano de Investimento 2025\u20132026").size, 0);
    assert.equal(extractVersionedProducts("prazo de 10\u201312 meses").size, 0);
  });

  it("item de USE MELHOR sobre o mesmo produto não gera aviso", () => {
    assert.deepEqual(findStoryTwice([], [{ ...techtudo, label: "USE MELHOR" }], past), []);
  });

  it("passado de USE MELHOR/VÍDEO/PESQUISA não entra na comparação", () => {
    for (const label of ["USE MELHOR", "VÍDEOS", "PESQUISAS"]) {
      assert.deepEqual(findStoryTwice([], [techtudo], [{ ...past[0], label }]), []);
    }
  });

  it("item de seção passado segue fora do sinal de TÍTULO", () => {
    const item: StoryItem = { ...techtudo, title: "GPT-Live-1.2 chega ao celular" };
    assert.deepEqual(findStoryTwice([], [item], [past[0]]), []);
  });
});
