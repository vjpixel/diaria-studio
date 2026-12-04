import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getDate,
  isBrazilianTheme,
  renderLine,
  buildHighlightUrls,
  buildRunnerUpUrls,
  buildSecondaryShortlistUrls,
  SECONDARY_SHORTLIST_SIZE,
  renderEaiBlock,
  renderSection,
  computeTotalConsidered,
  extractEaiAnswer,
  renderDestaquesFromApproved,
  formatCoverageLineUnknownTotal,
  renderStoryGroupDiscarded,
} from "../scripts/render-categorized-md.ts";

describe("getDate", () => {
  it("prioriza date sobre published_at", () => {
    assert.equal(
      getDate({ url: "x", date: "2026-04-24", published_at: "2026-04-20" }),
      "2026-04-24",
    );
  });

  it("usa published_at como fallback", () => {
    assert.equal(
      getDate({ url: "x", published_at: "2026-04-24T10:00:00Z" }),
      "2026-04-24",
    );
  });

  it("corta ISO string no T", () => {
    assert.equal(
      getDate({ url: "x", date: "2026-04-24T12:00:00Z" }),
      "2026-04-24",
    );
  });

  it("retorna placeholder quando não há data", () => {
    assert.equal(getDate({ url: "x" }), "????-??-??");
  });
});

describe("isBrazilianTheme", () => {
  it("#11855: reconhece Itaú isolado com outra empresa tier 2", () => {
    for (const title of ["Itaú e Nubank investem em IA", "Nubank anuncia parceria com Itaú."]) {
      assert.equal(isBrazilianTheme({ title }), true, title);
    }
    assert.equal(isBrazilianTheme({ summary: "Itaú-Unibanco e Nubank investem em IA" }), true);
    assert.equal(isBrazilianTheme({ title: "Itaúzinho e Nubank investem em IA" }), false);
    assert.equal(isBrazilianTheme({ title: "Itaú investe em IA" }), false);
  });

  it("detecta palavra Brasil", () => {
    assert.ok(isBrazilianTheme({ title: "Brasil lidera em IA na América Latina" }));
  });

  it("detecta brasileiro/brasileira", () => {
    assert.ok(isBrazilianTheme({ title: "Startup brasileira levanta rodada" }));
  });

  it("detecta entidades governamentais (ANPD, CVM, Petrobras)", () => {
    assert.ok(isBrazilianTheme({ title: "ANPD multa plataforma de IA" }));
    assert.ok(isBrazilianTheme({ title: "CVM divulga regras sobre trading algorítmico" }));
    assert.ok(isBrazilianTheme({ title: "Petrobras investe em modelos preditivos" }));
  });

  it("detecta cidades BR (São Paulo, Rio, Brasília)", () => {
    assert.ok(isBrazilianTheme({ title: "Evento de IA em São Paulo" }));
    assert.ok(isBrazilianTheme({ title: "Rio de Janeiro sedia conferência" }));
    assert.ok(isBrazilianTheme({ title: "Brasília debate regulação" }));
  });

  it("case-insensitive", () => {
    assert.ok(isBrazilianTheme({ title: "BRASIL em foco" }));
    assert.ok(isBrazilianTheme({ title: "brasil em foco" }));
  });

  it("matcha também em summary", () => {
    assert.ok(isBrazilianTheme({ title: "AI news", summary: "Empresa brasileira vence" }));
  });

  it("não matcha notícias sem tema BR", () => {
    assert.equal(isBrazilianTheme({ title: "OpenAI launches GPT-5" }), false);
    assert.equal(isBrazilianTheme({ title: "Google Cloud announces TPU v7" }), false);
  });

  it("detecta Braz/Brazilian em EN", () => {
    assert.ok(isBrazilianTheme({ title: "Brazilian AI startup raises $10M" }));
  });

  describe("tier 1 vs tier 2 logic (#43)", () => {
    it("tier 1 sozinho dispara (Brasil)", () => {
      assert.ok(isBrazilianTheme({ title: "Brasil debate regulação" }));
    });

    it("1 tier 2 sozinho NÃO dispara (evita falso positivo)", () => {
      // Artigo internacional mencionando Nubank de passagem não é "tema BR"
      assert.equal(
        isBrazilianTheme({
          title: "LATAM fintech landscape",
          summary: "Nubank is one of several players in the region.",
        }),
        false,
      );
    });

    it("2+ tier 2 distintos dispara (clarifica tema BR)", () => {
      assert.ok(
        isBrazilianTheme({
          title: "Nubank e iFood discutem integração de pagamentos",
          summary: "O iFood... a Nubank...",
        }),
      );
    });

    it("tier 2 + tier 1 dispara (tier 1 sozinho já basta)", () => {
      assert.ok(
        isBrazilianTheme({
          title: "Nubank no Brasil",
          summary: "",
        }),
      );
    });

    it("empresas BR privadas expandidas (Embraer, Gerdau, Ambev, etc.)", () => {
      assert.ok(
        isBrazilianTheme({
          title: "Embraer e Gerdau investem em IA industrial",
          summary: "",
        }),
      );
      assert.ok(
        isBrazilianTheme({
          title: "Ambev implanta modelos preditivos",
          summary: "Parceria com a VTEX para e-commerce.",
        }),
      );
    });

    it("fintechs BR: xp inc + btg pactual", () => {
      assert.ok(
        isBrazilianTheme({
          title: "XP Inc e BTG Pactual divulgam roadmap",
          summary: "",
        }),
      );
    });
  });
});

describe("renderLine", () => {
  it("formato básico: score + título + url + data", () => {
    const line = renderLine({
      url: "https://a.com/x",
      title: "Hello",
      score: 87,
      date: "2026-04-24",
    });
    assert.equal(line, "- [87] Hello — https://a.com/x — 2026-04-24");
  });

  it("score ausente mostra [--]", () => {
    const line = renderLine({
      url: "https://a.com/x",
      title: "T",
      date: "2026-04-24",
    });
    assert.ok(line.startsWith("- [--] T"));
  });

  it("marcador ⭐ quando highlight", () => {
    const line = renderLine({ url: "https://a.com/x", title: "T", score: 80 }, true);
    assert.ok(line.includes("⭐"));
  });

  it("marcador ✨ quando runner-up (#104)", () => {
    const line = renderLine(
      { url: "https://a.com/x", title: "T", score: 80 },
      false,
      true,
    );
    assert.ok(line.includes("✨"));
    assert.ok(!line.includes("⭐"));
  });

  it("marcador [carry-over de XXX] aparece via campo carry_over_from independente do flag (#658 review A)", () => {
    // Caso 1: carry-over de fonte qualquer (flag: carry_over)
    const lineCarry = renderLine({
      url: "https://a.com/x",
      title: "T",
      score: 75,
      flag: "carry_over",
      carry_over_from: "260427",
    });
    assert.ok(lineCarry.includes("[carry-over de 260427]"));

    // Caso 2: carry-over de inbox (flag preserva editor_submitted, mas marker
    // ainda deve aparecer — regressão original do review #2 issue A).
    const lineFromInbox = renderLine({
      url: "https://b.com/y",
      title: "U",
      score: 80,
      flag: "editor_submitted",
      carry_over_from: "260427",
    });
    assert.ok(lineFromInbox.includes("[carry-over de 260427]"));
  });

  it("⭐ wins quando flags conflitam (defensivo)", () => {
    const line = renderLine(
      { url: "https://a.com/x", title: "T", score: 80 },
      true,
      true,
    );
    assert.ok(line.includes("⭐"));
    assert.ok(!line.includes("✨"));
  });

  it("marcador 🇧🇷 em tema brasileiro", () => {
    const line = renderLine({
      url: "https://a.com/x",
      title: "ANPD publica regra",
      score: 75,
    });
    assert.ok(line.includes("🇧🇷"));
  });

  it("marcador [inbox] para editor_submitted", () => {
    const line = renderLine({
      url: "https://a.com/x",
      title: "T",
      score: 80,
      editor_submitted: true,
    });
    assert.ok(line.includes("[inbox]"));
  });

  it("marcador (descoberta) para discovered_source", () => {
    const line = renderLine({
      url: "https://a.com/x",
      title: "T",
      score: 80,
      discovered_source: true,
    });
    assert.ok(line.includes("(descoberta)"));
  });

  it("marcador ⚠️ quando data não verificada", () => {
    const line = renderLine({
      url: "https://a.com/x",
      title: "T",
      score: 80,
      date_unverified: true,
    });
    assert.ok(line.includes("⚠️"));
  });

  it("múltiplos marcadores aparecem juntos na ordem correta", () => {
    const line = renderLine({
      url: "https://a.com/x",
      title: "Brasil e ANPD",
      score: 90,
      editor_submitted: true,
      date: "2026-04-24",
    }, true);
    // Ordem: ⭐ (highlight), 🇧🇷 (BR), [inbox]
    const idxStar = line.indexOf("⭐");
    const idxBr = line.indexOf("🇧🇷");
    const idxInbox = line.indexOf("[inbox]");
    assert.ok(idxStar < idxBr && idxBr < idxInbox);
  });

  it("título ausente usa placeholder", () => {
    const line = renderLine({ url: "https://a.com/x" });
    assert.ok(line.includes("(sem título)"));
  });

  // #778: marker visual para editor_submitted que falhou verify-accessibility
  it("marker 🔒 (paywall) em editor_submitted com verdict paywall", () => {
    const line = renderLine({
      url: "https://nytimes.com/x",
      title: "Algo no NYT",
      editor_submitted: true,
      verify_verdict: "paywall",
      verify_note: "known-paywall domain",
    });
    assert.ok(line.includes("[inbox]"));
    assert.ok(line.includes("🔒"));
    assert.ok(line.includes("(não checado: paywall"));
    assert.ok(line.includes("known-paywall domain"));
  });

  it("marker 🚫 (anti_bot) em editor_submitted com verdict anti_bot", () => {
    const line = renderLine({
      url: "https://anthropic.com/x",
      title: "Anthropic post",
      editor_submitted: true,
      verify_verdict: "anti_bot",
    });
    assert.ok(line.includes("🚫"));
    assert.ok(line.includes("(não checado: anti_bot)"));
  });

  it("marker ❌ (blocked) em editor_submitted com verdict blocked", () => {
    const line = renderLine({
      url: "https://example.com/dead",
      title: "Link morto",
      editor_submitted: true,
      verify_verdict: "blocked",
    });
    assert.ok(line.includes("❌"));
  });

  it("sem marker de verdict quando verify_verdict é accessible", () => {
    const line = renderLine({
      url: "https://example.com/ok",
      title: "OK",
      editor_submitted: true,
      verify_verdict: "accessible",
    });
    assert.ok(line.includes("[inbox]"));
    assert.ok(!line.includes("🔒"));
    assert.ok(!line.includes("(não checado"));
  });

  it("sem marker de verdict quando artigo NÃO é editor_submitted", () => {
    // Artigos não editor_submitted com verdict != accessible são removidos
    // antes (per orchestrator spec 1i); o renderer não emite o marker do #778.
    // Exceção desde o #12537: o pago fica como candidato a destaque e, desde
    // o #14790, leva o marcador de link pago (não o "não checado").
    const line = renderLine({
      url: "https://example.com/x",
      title: "T",
      editor_submitted: false,
      verify_verdict: "paywall",
    });
    assert.ok(line.includes("🔒 (link pago"));
    assert.ok(!line.includes("(não checado"));
  });

  it("verdict desconhecido cai no fallback ⚠️", () => {
    const line = renderLine({
      url: "https://example.com/x",
      title: "T",
      editor_submitted: true,
      verify_verdict: "weird_new_verdict" as never,
    });
    assert.ok(line.includes("⚠️"));
    assert.ok(line.includes("(não checado: weird_new_verdict)"));
  });
});

describe("buildHighlightUrls", () => {
  it("extrai do formato top-level highlights[] (URL flat)", () => {
    const urls = buildHighlightUrls({
      highlights: [{ url: "https://a.com/1" }, { url: "https://b.com/2" }],
      lancamento: [],
      radar: [],
    });
    assert.equal(urls.size, 2);
    assert.ok(urls.has("https://a.com/1"));
  });

  it("extrai do formato top-level highlights[] com URL nested em article (#229)", () => {
    const urls = buildHighlightUrls({
      highlights: [
        { rank: 1, score: 92, article: { url: "https://a.com/1", title: "A" } },
        { rank: 2, score: 88, article: { url: "https://b.com/2", title: "B" } },
      ],
      lancamento: [],
      radar: [],
    });
    assert.equal(urls.size, 2);
    assert.ok(urls.has("https://a.com/1"));
    assert.ok(urls.has("https://b.com/2"));
  });

  it("extrai mix flat e nested no mesmo array (#229)", () => {
    const urls = buildHighlightUrls({
      highlights: [
        { url: "https://flat.com/1" },
        { rank: 2, article: { url: "https://nested.com/2" } },
      ],
      lancamento: [],
      radar: [],
    });
    assert.equal(urls.size, 2);
    assert.ok(urls.has("https://flat.com/1"));
    assert.ok(urls.has("https://nested.com/2"));
  });

  it("extrai do formato legado (inline highlight: true)", () => {
    const urls = buildHighlightUrls({
      lancamento: [
        { url: "https://a.com/1", highlight: true },
        { url: "https://a.com/normal" },
      ],
      radar: [
        { url: "https://b.com/2", highlight: true }
      ],
    });
    assert.equal(urls.size, 2);
    assert.ok(urls.has("https://a.com/1"));
    assert.ok(urls.has("https://b.com/2"));
    assert.ok(!urls.has("https://a.com/normal"));
  });

  it("combina ambos os formatos sem duplicar", () => {
    const urls = buildHighlightUrls({
      highlights: [{ url: "https://a.com/1" }],
      lancamento: [{ url: "https://a.com/1", highlight: true }],
      radar: [],
    });
    assert.equal(urls.size, 1);
  });

  it("retorna Set vazio quando não há highlights", () => {
    const urls = buildHighlightUrls({
      lancamento: [{ url: "https://a.com/1" }],
      radar: [],
    });
    assert.equal(urls.size, 0);
  });
});

describe("buildRunnerUpUrls (#104)", () => {
  it("extrai URLs do top-level runners_up[]", () => {
    const urls = buildRunnerUpUrls({
      runners_up: [{ url: "https://r.com/1" }, { url: "https://r.com/2" }],
      lancamento: [],
      radar: [],
    });
    assert.equal(urls.size, 2);
    assert.ok(urls.has("https://r.com/1"));
    assert.ok(urls.has("https://r.com/2"));
  });

  it("retorna Set vazio quando runners_up ausente", () => {
    const urls = buildRunnerUpUrls({
      lancamento: [],
      radar: [],
    });
    assert.equal(urls.size, 0);
  });

  it("ignora entradas sem url ou com url não-string", () => {
    const urls = buildRunnerUpUrls({
      runners_up: [
        { url: "https://r.com/1" },
        { score: 50 } as unknown,
        { url: 123 } as unknown,
      ],
      lancamento: [],
      radar: [],
    });
    assert.equal(urls.size, 1);
    assert.ok(urls.has("https://r.com/1"));
  });

  it("aceita URL nested em article (#229)", () => {
    const urls = buildRunnerUpUrls({
      runners_up: [
        { rank: 4, score: 75, article: { url: "https://r.com/nested", title: "X" } },
        { rank: 5, score: 70, url: "https://r.com/flat" },
      ],
      lancamento: [],
      radar: [],
    });
    assert.equal(urls.size, 2);
    assert.ok(urls.has("https://r.com/nested"));
    assert.ok(urls.has("https://r.com/flat"));
  });

  it("highlights e runners_up são sets disjuntos por construção", () => {
    const data = {
      highlights: [{ url: "https://a.com/1" }, { url: "https://a.com/2" }],
      runners_up: [{ url: "https://b.com/3" }, { url: "https://b.com/4" }],
      lancamento: [],
      radar: [],
    };
    const h = buildHighlightUrls(data);
    const r = buildRunnerUpUrls(data);
    assert.equal(h.size, 2);
    assert.equal(r.size, 2);
    // Sem overlap
    for (const url of r) assert.ok(!h.has(url));
  });
});

describe("buildSecondaryShortlistUrls (#4844 — shortlist ampliado 6→12)", () => {
  it("SECONDARY_SHORTLIST_SIZE é 6 (constante exportada, #4844)", () => {
    assert.equal(SECONDARY_SHORTLIST_SIZE, 6);
  });

  it("usa runners_up[] explícito primeiro, na ordem dada (hierarquia do seletor)", () => {
    const data = {
      runners_up: [{ url: "https://r.com/1" }, { url: "https://r.com/2" }],
      lancamento: [],
      radar: [],
    };
    const urls = buildSecondaryShortlistUrls(data, new Set());
    assert.deepEqual([...urls], ["https://r.com/1", "https://r.com/2"]);
  });

  it("backfill por score quando runners_up[] tem menos que 6 (#4844 caso real: guidance atual é '1-2')", () => {
    const data = {
      runners_up: [{ url: "https://r.com/1" }], // só 1 explícito
      lancamento: [
        { url: "https://a.com/1", title: "A1", score: 90 },
        { url: "https://a.com/2", title: "A2", score: 40 },
      ],
      radar: [
        { url: "https://b.com/1", title: "B1", score: 85 },
        { url: "https://b.com/2", title: "B2", score: 80 },
        { url: "https://b.com/3", title: "B3", score: 75 },
        { url: "https://b.com/4", title: "B4", score: 70 },
        { url: "https://b.com/5", title: "B5", score: 10 },
      ],
    };
    const urls = buildSecondaryShortlistUrls(data, new Set());
    assert.equal(urls.size, 6, "deve completar até 6 via backfill");
    assert.ok(urls.has("https://r.com/1"), "runners_up explícito sempre entra primeiro");
    // Backfill pelos 5 maiores scores restantes (90, 85, 80, 75, 70) — exclui 40 e 10.
    assert.ok(urls.has("https://a.com/1"));
    assert.ok(urls.has("https://b.com/1"));
    assert.ok(urls.has("https://b.com/2"));
    assert.ok(urls.has("https://b.com/3"));
    assert.ok(urls.has("https://b.com/4"));
    assert.ok(!urls.has("https://a.com/2"), "score 40 não deve entrar (só os 5 maiores completam o backfill)");
    assert.ok(!urls.has("https://b.com/5"), "score 10 não deve entrar");
  });

  it("exclui highlights[] do backfill", () => {
    const data = {
      lancamento: [{ url: "https://h.com/1", title: "H", score: 99 }],
      radar: [{ url: "https://b.com/1", title: "B", score: 50 }],
    };
    const highlightUrls = new Set(["https://h.com/1"]);
    const urls = buildSecondaryShortlistUrls(data, highlightUrls);
    assert.ok(!urls.has("https://h.com/1"), "highlight nunca entra no shortlist secundário");
    assert.ok(urls.has("https://b.com/1"));
  });

  it("nunca duplica um runners_up já incluído durante o backfill", () => {
    const data = {
      runners_up: [{ url: "https://b.com/1" }],
      radar: [
        { url: "https://b.com/1", title: "B1", score: 99 }, // mesmo artigo, presente no bucket também
        { url: "https://b.com/2", title: "B2", score: 50 },
      ],
    };
    const urls = buildSecondaryShortlistUrls(data, new Set());
    assert.equal(urls.size, 2);
    assert.ok(urls.has("https://b.com/1"));
    assert.ok(urls.has("https://b.com/2"));
  });

  it("respeita limit customizado", () => {
    const data = {
      radar: [
        { url: "https://b.com/1", score: 90 },
        { url: "https://b.com/2", score: 80 },
        { url: "https://b.com/3", score: 70 },
      ],
    };
    const urls = buildSecondaryShortlistUrls(data, new Set(), 2);
    assert.equal(urls.size, 2);
    assert.ok(urls.has("https://b.com/1"));
    assert.ok(urls.has("https://b.com/2"));
  });

  it("pool total insuficiente (< 6 candidatos fora dos highlights) → retorna o que houver, sem erro", () => {
    const data = {
      radar: [{ url: "https://b.com/1", score: 50 }],
    };
    const urls = buildSecondaryShortlistUrls(data, new Set());
    assert.equal(urls.size, 1);
  });
});

describe("renderEaiBlock (#371, #481)", () => {
  it("retorna placeholder quando nem 01-eia.md nem 01-eai.md existem", () => {
    const dir = mkdtempSync(join(tmpdir(), "eai-test-"));
    try {
      const block = renderEaiBlock(dir);
      assert.ok(block.includes("⏳"));
      assert.ok(block.includes("ainda processando"));
      assert.ok(block.includes("É IA?"));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("#481: novo padrão: emite apenas a linha de crédito (sem frontmatter, sem paths de imagem)", () => {
    const dir = mkdtempSync(join(tmpdir(), "eai-test-"));
    try {
      const eiaContent = "---\neia_answer: A\n---\nÉ IA?\n\nFoto: Linha de crédito real";
      writeFileSync(join(dir, "01-eia.md"), eiaContent, "utf8");
      const block = renderEaiBlock(dir);
      // Deve incluir apenas a linha de crédito
      assert.ok(block.includes("Foto: Linha de crédito real"));
      assert.ok(!block.includes("⏳"));
      // NÃO deve incluir frontmatter YAML
      assert.ok(!block.includes("eia_answer:"));
      // NÃO deve incluir paths de imagem
      assert.ok(!block.includes("01-eia-A.jpg"));
      assert.ok(!block.includes("01-eia-B.jpg"));
      assert.ok(!block.includes("Imagem A:"));
      assert.ok(!block.includes("Imagem B:"));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("#1100: filtra header '**É IA?**' (formato em negrito) sem deixar vazar pro crédito", () => {
    const dir = mkdtempSync(join(tmpdir(), "eai-test-"));
    try {
      // Novo formato (#1100): header em negrito no 01-eia.md
      const eiaContent = "---\neia_answer: A\n---\n**É IA?**\n\nFoto: Linha de crédito em bold";
      writeFileSync(join(dir, "01-eia.md"), eiaContent, "utf8");
      const block = renderEaiBlock(dir);
      assert.ok(block.includes("Foto: Linha de crédito em bold"));
      // Regression: o header em bold do 01-eia.md NÃO pode aparecer como crédito
      assert.ok(!block.includes("**É IA?**\n\nFoto"), "header em bold não deve vazar como crédito");
      assert.ok(!block.includes("⏳"));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("#481: legacy: emite apenas linha de crédito do 01-eai.md (sem paths de imagem)", () => {
    const dir = mkdtempSync(join(tmpdir(), "eai-test-"));
    try {
      const eaiContent = "---\neai_answer: A\n---\nÉ IA?\n\nCrédito legacy aqui";
      writeFileSync(join(dir, "01-eai.md"), eaiContent, "utf8");
      const block = renderEaiBlock(dir);
      assert.ok(block.includes("Crédito legacy aqui"));
      assert.ok(!block.includes("⏳"));
      // NÃO deve incluir frontmatter nem paths
      assert.ok(!block.includes("eai_answer:"));
      assert.ok(!block.includes("01-eai-A.jpg"));
      assert.ok(!block.includes("01-eai-B.jpg"));
      assert.ok(!block.includes("Imagem A:"));
      assert.ok(!block.includes("Imagem B:"));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("novo padrão tem precedência quando ambos os arquivos existem", () => {
    const dir = mkdtempSync(join(tmpdir(), "eai-test-"));
    try {
      writeFileSync(join(dir, "01-eia.md"), "---\neia_answer: A\n---\nCrédito novo", "utf8");
      writeFileSync(join(dir, "01-eai.md"), "---\neai_answer: B\n---\nCrédito legacy", "utf8");
      const block = renderEaiBlock(dir);
      assert.ok(block.includes("Crédito novo"));
      assert.ok(!block.includes("Crédito legacy"));
      // NÃO deve incluir paths de imagem
      assert.ok(!block.includes("01-eia-A.jpg"));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("bloco tem separadores --- e cabeçalho ## É IA? (sem paths de imagem)", () => {
    const dir = mkdtempSync(join(tmpdir(), "eai-test-"));
    try {
      writeFileSync(join(dir, "01-eia.md"), "---\neia_answer: A\n---\nCrédito da foto", "utf8");
      const block = renderEaiBlock(dir);
      assert.ok(block.includes("---"));
      assert.ok(block.includes("## É IA?"));
      assert.ok(block.includes("Crédito da foto"));
      // #481: NÃO deve incluir "Imagem A:" nem "Imagem B:"
      assert.ok(!block.includes("Imagem A:"));
      assert.ok(!block.includes("Imagem B:"));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("#481: arquivo sem frontmatter — pega primeira linha não-vazia como crédito", () => {
    const dir = mkdtempSync(join(tmpdir(), "eai-test-"));
    try {
      // Sem frontmatter, linha de crédito direta
      writeFileSync(join(dir, "01-eia.md"), "\n\nCrédito direto sem frontmatter", "utf8");
      const block = renderEaiBlock(dir);
      assert.ok(block.includes("Crédito direto sem frontmatter"));
      assert.ok(!block.includes("⏳"));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("#481: arquivo só com frontmatter (sem linha de crédito) → placeholder ⏳", () => {
    const dir = mkdtempSync(join(tmpdir(), "eai-test-"));
    try {
      writeFileSync(join(dir, "01-eia.md"), "---\neia_answer: A\n---\n", "utf8");
      const block = renderEaiBlock(dir);
      assert.ok(block.includes("⏳"));
      assert.ok(block.includes("ainda processando"));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("#481: ignora linha 'É IA?' no corpo e pega a próxima linha não-vazia", () => {
    const dir = mkdtempSync(join(tmpdir(), "eai-test-"));
    try {
      writeFileSync(join(dir, "01-eia.md"), "---\neia_answer: A\n---\nÉ IA?\n\nFoto real", "utf8");
      const block = renderEaiBlock(dir);
      assert.ok(block.includes("Foto real"));
      assert.ok(!block.includes("eia_answer"));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("#957: gabarito formato novo 'A é a IA' (não A=ia, B=real)", () => {
    const dir = mkdtempSync(join(tmpdir(), "eai-test-"));
    try {
      writeFileSync(
        join(dir, "01-eia.md"),
        "---\neia_answer:\n  A: ia\n  B: real\n---\nCrédito da foto",
        "utf8",
      );
      const block = renderEaiBlock(dir);
      assert.match(block, /Gabarito:\s*\*\*A é a IA\*\*/);
      assert.doesNotMatch(block, /A = ia/);
      assert.doesNotMatch(block, /B = real/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("#957: gabarito formato novo invertido 'B é a IA'", () => {
    const dir = mkdtempSync(join(tmpdir(), "eai-test-"));
    try {
      writeFileSync(
        join(dir, "01-eia.md"),
        "---\neia_answer:\n  A: real\n  B: ia\n---\nCrédito",
        "utf8",
      );
      const block = renderEaiBlock(dir);
      assert.match(block, /Gabarito:\s*\*\*B é a IA\*\*/);
      assert.doesNotMatch(block, /A = real/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("renderSection — bucket Vídeos (#359)", () => {
  const noHighlights = new Set<string>();
  const noRunners = new Set<string>();

  it("renderiza seção VÍDEOS com 1 item", () => {
    const section = renderSection(
      "Vídeos",
      [{ url: "https://www.youtube.com/watch?v=abc", title: "Claude 4 demo", score: 80, date: "2026-05-01" }],
      noHighlights,
      noRunners,
    );
    assert.ok(section.includes("## Vídeos"));
    assert.ok(section.includes("Claude 4 demo"));
    assert.ok(section.includes("https://www.youtube.com/watch?v=abc"));
  });

  it("renderiza seção VÍDEOS com 2 itens", () => {
    const section = renderSection(
      "Vídeos",
      [
        { url: "https://www.youtube.com/watch?v=abc", title: "Video A", score: 80, date: "2026-05-01" },
        { url: "https://vimeo.com/123", title: "Video B", score: 70, date: "2026-05-01" },
      ],
      noHighlights,
      noRunners,
    );
    assert.ok(section.includes("Video A"));
    assert.ok(section.includes("Video B"));
  });

  it("seção vazia quando bucket video está vazio (_(vazio)_ placeholder)", () => {
    const section = renderSection("Vídeos", [], noHighlights, noRunners);
    assert.ok(section.includes("_(vazio)_"));
  });
});

describe("buildHighlightUrls — inclui bucket video (#359)", () => {
  it("extrai URL com highlight=true do bucket video", () => {
    const urls = buildHighlightUrls({
      lancamento: [],
      radar: [],
      video: [{ url: "https://www.youtube.com/watch?v=abc", highlight: true }],
    });
    assert.ok(urls.has("https://www.youtube.com/watch?v=abc"));
  });

  it("não adiciona video sem highlight flag", () => {
    const urls = buildHighlightUrls({
      lancamento: [],
      radar: [],
      video: [{ url: "https://www.youtube.com/watch?v=abc" }],
    });
    assert.equal(urls.size, 0);
  });
});

describe("computeTotalConsidered (#477) — métricas de cobertura", () => {
  it("usa total_considered do JSON se presente", () => {
    const data = { lancamento: [], radar: [
          ], radar: [], total_considered: 42 };
    assert.equal(computeTotalConsidered("/any/path/01-categorized.json", data), 42);
  });

  it("auto-descobre tmp-categorized.json quando campo ausente", () => {
    const dir = mkdtempSync(tmpdir() + "/test-coverage-");
    mkdirSync(dir + "/_internal", { recursive: true });
    writeFileSync(
      dir + "/_internal/tmp-categorized.json",
      JSON.stringify({
        lancamento: [{ url: "a" }, { url: "b" }],
        radar: [{ url: "c" },
          { url: "d" }, { url: "e" }, { url: "f" }
        ],
      }),
    );
    const data = { lancamento: [], radar: [] };
    const result = computeTotalConsidered(dir + "/_internal/01-categorized.json", data);
    assert.equal(result, 6);
    rmSync(dir, { recursive: true });
  });

  it("retorna null quando nem campo nem tmp-categorized.json existem", () => {
    const data = { lancamento: [], radar: [] };
    assert.equal(computeTotalConsidered("/nonexistent/path/01-categorized.json", data), null);
  });

  it("usa total_considered mesmo se tmp-categorized.json existe (campo tem prioridade)", () => {
    const dir = mkdtempSync(tmpdir() + "/test-coverage-prio-");
    mkdirSync(dir + "/_internal", { recursive: true });
    writeFileSync(
      dir + "/_internal/tmp-categorized.json",
      JSON.stringify({ lancamento: [{ url: "x" }], radar: [] }),
    );
    // Campo explícito tem prioridade — deve retornar 99, não 1
    const data = { lancamento: [], radar: [], total_considered: 99 };
    const result = computeTotalConsidered(dir + "/_internal/01-categorized.json", data);
    assert.equal(result, 99);
    rmSync(dir, { recursive: true });
  });
});

describe("formatCoverageLineUnknownTotal (#3739) — 3º produtor com o mesmo gap de pluralização do #3731", () => {
  it("plural: enviadosWord e selPhrase no plural pra contagens != 1", () => {
    const line = formatCoverageLineUnknownTotal(2, 3);
    assert.match(line, /2 enviados por mim/);
    assert.match(line, /selecionei os 3 mais relevantes/);
  });

  it("singular: 1 enviado por mim (não '1 enviados')", () => {
    const line = formatCoverageLineUnknownTotal(1, 3);
    assert.match(line, /1 enviado por mim/);
    assert.doesNotMatch(line, /1 enviados por mim/);
  });

  it("singular: selecionei o conteúdo mais relevante (não 'os 1 mais relevantes')", () => {
    const line = formatCoverageLineUnknownTotal(2, 1);
    assert.match(line, /selecionei o conteúdo mais relevante/);
    assert.doesNotMatch(line, /selecionei os 1 mais relevantes/);
  });

  it("singular em ambos: 1 enviado + 1 selecionado", () => {
    const line = formatCoverageLineUnknownTotal(1, 1);
    assert.match(line, /1 enviado por mim/);
    assert.match(line, /selecionei o conteúdo mais relevante/);
  });

  it("mantém o placeholder ??? pros números desconhecidos (total e encontrados)", () => {
    const line = formatCoverageLineUnknownTotal(1, 1);
    assert.match(line, /a IA analisou \?\?\? conteúdos/);
    assert.match(line, /\?\?\? encontrados automaticamente/);
  });
});

describe("extractEaiAnswer (#584)", () => {
  it("extrai A/B do frontmatter", () => {
    const md = `---
eia_answer:
  A: ia
  B: real
---

É IA?

Crédito.
`;
    const r = extractEaiAnswer(md);
    assert.deepEqual(r, { A: "ia", B: "real" });
  });

  it("retorna null sem frontmatter", () => {
    assert.equal(extractEaiAnswer("É IA?\nCrédito."), null);
  });

  it("retorna null se A ou B ausente", () => {
    const md = `---
eia_answer:
  A: ia
---
`;
    assert.equal(extractEaiAnswer(md), null);
  });
});

describe("renderDestaquesFromApproved (#585)", () => {
  it("retorna null quando approved.json não existe", () => {
    const tmp = mkdtempSync(join(tmpdir(), "render-test-"));
    const result = renderDestaquesFromApproved(
      join(tmp, "01-approved.json"),
      new Set(),
      new Set(),
    );
    assert.equal(result, null);
    rmSync(tmp, { recursive: true });
  });

  it("retorna null quando highlights[] vazio", () => {
    const tmp = mkdtempSync(join(tmpdir(), "render-test-"));
    const path = join(tmp, "01-approved.json");
    writeFileSync(path, JSON.stringify({ highlights: [] }));
    const result = renderDestaquesFromApproved(path, new Set(), new Set());
    assert.equal(result, null);
    rmSync(tmp, { recursive: true });
  });

  it("renderiza 3 destaques nested (article shape)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "render-test-"));
    const path = join(tmp, "01-approved.json");
    const approved = {
      highlights: [
        { rank: 1, score: 92, url: "https://a/", article: { url: "https://a/", title: "Titulo A", date: "2026-05-05", score: 92 } },
        { rank: 2, score: 82, url: "https://b/", article: { url: "https://b/", title: "Titulo B", date: "2026-05-05", score: 82 } },
        { rank: 3, score: 80, url: "https://c/", article: { url: "https://c/", title: "Titulo C", date: "2026-05-05", score: 80 } },
      ],
    };
    writeFileSync(path, JSON.stringify(approved));
    const result = renderDestaquesFromApproved(
      path,
      new Set(["https://a/", "https://b/", "https://c/"]),
      new Set(),
    );
    assert.ok(result);
    assert.ok(result!.startsWith("## Destaques\n\n"));
    assert.match(result!, /1\. \[92\] Titulo A/);
    assert.match(result!, /2\. \[82\] Titulo B/);
    assert.match(result!, /3\. \[80\] Titulo C/);
    // Não deve ter o placeholder
    assert.ok(!result!.includes("(mova 3 artigos para cá)"));
    rmSync(tmp, { recursive: true });
  });

  it("retorna null quando JSON inválido", () => {
    const tmp = mkdtempSync(join(tmpdir(), "render-test-"));
    const path = join(tmp, "01-approved.json");
    writeFileSync(path, "{invalid");
    const result = renderDestaquesFromApproved(path, new Set(), new Set());
    assert.equal(result, null);
    rmSync(tmp, { recursive: true });
  });

  it("aceita destaques flat shape (sem article wrapper)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "render-test-"));
    const path = join(tmp, "01-approved.json");
    const approved = {
      highlights: [
        { url: "https://x/", title: "Flat title", date: "2026-05-05", score: 50 } as unknown,
      ],
    };
    writeFileSync(path, JSON.stringify(approved));
    const result = renderDestaquesFromApproved(
      path,
      new Set(["https://x/"]),
      new Set(),
    );
    assert.ok(result);
    assert.match(result!, /Flat title/);
    rmSync(tmp, { recursive: true });
  });
});

describe("renderSection startNumber (#579)", () => {
  it("default startNumber=1 mantém compat", () => {
    const result = renderSection(
      "TestSec",
      [{ url: "https://a.com/x", title: "T", score: 80, date: "2026-05-05" }],
      new Set(),
      new Set(),
    );
    assert.match(result, /^## TestSec\n\n1\. /);
  });

  it("startNumber=5 inicia em 5", () => {
    const result = renderSection(
      "TestSec",
      [
        { url: "https://a.com/1", title: "T1", score: 80, date: "2026-05-05" },
        { url: "https://a.com/2", title: "T2", score: 70, date: "2026-05-05" },
      ],
      new Set(),
      new Set(),
      5,
    );
    assert.match(result, /5\. \[80\] T1/);
    assert.match(result, /6\. \[70\] T2/);
  });
});

describe("render-categorized-md CLI --in 01-categorized.json — guard de capture_failed (#3774)", () => {
  // #3774: render-categorized-md.ts é o 4º call site que compõe coverage.line
  // (depois de #3709 apply-gate-edits.ts, #2878 sync-coverage-line.ts, #3768
  // apply-stage2-caps.ts) e o ÚNICO que renderiza o documento que o editor
  // efetivamente LÊ no gate humano (01-categorized.md, ANTES de
  // 01-approved.json existir). Cenário real: fetch-newsletter-threads.ts
  // (Stage 0 §0b-bis) falha por OAuth expirado, o marker grava
  // capture_failed:true, mas o render pré-gate nunca olhava pro marker —
  // o editor via uma contagem fabricada no exato momento da decisão do gate.
  function runCli(args: string[]) {
    const projectRoot = join(import.meta.dirname, "..");
    const scriptPath = join(projectRoot, "scripts", "render-categorized-md.ts");
    return spawnSync(process.execPath, ["--import", "tsx", scriptPath, ...args], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 15000,
    });
  }

  function makeMinimalCategorized() {
    return {
      highlights: [],
      runners_up: [],
      lancamento: [{ url: "https://l.example/1", title: "Lançamento 1", score: 70 }],
      radar: [{ url: "https://r.example/1", title: "Radar 1", score: 60 }],
      use_melhor: [],
      video: [],
    };
  }

  it("marker sinaliza capture_failed → 01-categorized.md (pré-gate) mostra o aviso, não um X fabricado", () => {
    const dir = mkdtempSync(join(tmpdir(), "render-categorized-capture-failed-"));
    try {
      const internalDir = join(dir, "_internal");
      mkdirSync(internalDir, { recursive: true });
      const jsonPath = join(internalDir, "01-categorized.json");
      const mdPath = join(dir, "01-categorized.md");
      writeFileSync(jsonPath, JSON.stringify(makeMinimalCategorized()), "utf8");
      // Marker vive no MESMO dir que --in (mesmo contrato de apply-gate-edits.ts
      // / apply-stage2-caps.ts: dirname(cli.in)).
      writeFileSync(
        join(internalDir, ".marker-inject-inbox-urls.json"),
        JSON.stringify({
          editor_blocks: 0,
          newsletter_source: "captured-articles",
          captured_newsletter_count: 0,
          capture_failed: true,
          capture_error: "401 unauthorized",
        }),
        "utf8",
      );

      const r = runCli(["--in", jsonPath, "--out", mdPath, "--edition", "260720"]);
      assert.equal(r.status, 0, `CLI falhou: ${r.stderr}`);

      const md = readFileSync(mdPath, "utf8");
      assert.match(
        md,
        /⚠️ contagem de submissões indisponível \(captura de newsletters falhou: 401 unauthorized\) — recompute após reautenticar\./,
        "01-categorized.md deve conter o aviso de capture_failed no lugar da linha de cobertura normal",
      );
      assert.doesNotMatch(
        md,
        /^Olá! Eu sou o \[Pixel\]/m,
        "não deve renderizar o bloco de boas-vindas normal (com X fabricado) quando a captura falhou",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#11093 pré-gate mostra X=14 para 45 threads e mantém Y=435", () => {
    const dir = mkdtempSync(join(tmpdir(), "render-senders-11093-"));
    try {
      const internalDir = join(dir, "_internal");
      mkdirSync(internalDir);
      const jsonPath = join(internalDir, "01-categorized.json");
      const mdPath = join(dir, "01-categorized.md");
      writeFileSync(jsonPath, JSON.stringify(makeMinimalCategorized()));
      writeFileSync(join(internalDir, ".marker-inject-inbox-urls.json"), JSON.stringify({ details: {
        editor_blocks: 0, newsletter_source: "captured-articles", captured_newsletter_count: 45,
        distinct_newsletter_senders: 14, total_pool_size: 480,
        total_editor_urls: 0, total_newsletter_urls: 45,
      } }));
      const r = runCli(["--in", jsonPath, "--out", mdPath, "--edition", "261026",
        "--inbox-md", join(dir, "missing.md")]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(readFileSync(mdPath, "utf8"), /analisou 449 conteúdos \(14 enviados por mim e 435 encontrados automaticamente\)/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("marker sem capture_failed → 01-categorized.md segue com a linha de cobertura normal (regressão: caminho feliz preservado)", () => {
    const dir = mkdtempSync(join(tmpdir(), "render-categorized-capture-ok-"));
    try {
      const internalDir = join(dir, "_internal");
      mkdirSync(internalDir, { recursive: true });
      const jsonPath = join(internalDir, "01-categorized.json");
      const mdPath = join(dir, "01-categorized.md");
      writeFileSync(jsonPath, JSON.stringify(makeMinimalCategorized()), "utf8");
      writeFileSync(
        join(internalDir, ".marker-inject-inbox-urls.json"),
        JSON.stringify({
          editor_blocks: 2,
          newsletter_source: "captured-articles",
          captured_newsletter_count: 9,
        }),
        "utf8",
      );

      const r = runCli(["--in", jsonPath, "--out", mdPath, "--edition", "260720"]);
      assert.equal(r.status, 0, `CLI falhou: ${r.stderr}`);

      const md = readFileSync(mdPath, "utf8");
      assert.match(
        md,
        /^Olá! Eu sou o \[Pixel\]/m,
        "sem capture_failed, 01-categorized.md deve seguir com o bloco de boas-vindas normal",
      );
      assert.doesNotMatch(md, /captura de newsletters falhou/, "não deve mostrar aviso de capture_failed no caminho feliz");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("renderStoryGroupDiscarded (#9432)", () => {
  it("lista só story_group com URL primária e não vira candidato no parseSections", async () => {
    const md = renderStoryGroupDiscarded([
      { url: "https://b.com/x", title: "Dup", match_type: "story_group", matched_highlight: "https://a.com/p", story_signal: "entity" },
      { url: "https://c.com/y", title: "Outro", match_type: "jaccard", matched_highlight: "https://a.com/p" },
    ]);
    assert.match(md, /## Descartados \(mesma história\)/);
    assert.match(md, /https:\/\/b\.com\/x → primária: https:\/\/a\.com\/p \(entity\)/);
    assert.doesNotMatch(md, /c\.com/);
    const { parseSections } = await import("../scripts/apply-gate-edits.ts");
    const parsed = parseSections(md);
    assert.deepEqual(Object.values(parsed).flat(), []);
  });
  it("sem story_group devolve vazio", () => {
    assert.equal(renderStoryGroupDiscarded([{ url: "u", match_type: "jaccard" }]), "");
  });
});

describe("mergeScores (#9454)", () => {
  it("preserva score já presente (bônus do story-grouping) e só preenche ausente", async () => {
    const { mergeScores } = await import("../scripts/render-categorized-md.ts");
    const dir = mkdtempSync(join(tmpdir(), "merge-scores-9454-"));
    try {
      mkdirSync(join(dir, "_internal"));
      writeFileSync(
        join(dir, "_internal", "tmp-scored.json"),
        JSON.stringify({ all_scored: [{ url: "https://a.com/x", score: 70 }, { url: "https://b.com/y", score: 55 }] }),
      );
      const data = {
        lancamento: [],
        radar: [{ url: "https://a.com/x", score: 85 }, { url: "https://b.com/y" }],
      } as unknown as Parameters<typeof mergeScores>[1];
      mergeScores(join(dir, "_internal", "01-categorized.json"), data);
      const radar = (data as unknown as { radar: { url: string; score?: number }[] }).radar;
      assert.equal(radar[0].score, 85);
      assert.equal(radar[1].score, 55);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
