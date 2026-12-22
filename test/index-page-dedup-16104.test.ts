import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { removeCurrentHighlightRepeats } from "../scripts/apply-same-fact-removal.ts";
import { isGenericListingPage, isIndexPageOfHighlight } from "../scripts/lib/index-page-dedup.ts";

const D1 = {
  article: {
    url: "https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-helium/",
    title: "Google lança o Gemini Helium, seu modelo mais rápido",
  },
};
// Caso real da 261222: página-índice com resumo sobre o Helium.
const INDEX = {
  url: "https://blog.google/innovation-and-ai/models-and-research/gemini-models/",
  title: "Gemini Models",
  summary: "Gemini Helium brings best-in-class intelligence speed and efficiency to high-volume workloads.",
};
const run = (highlights: unknown[], radar: unknown[]) => removeCurrentHighlightRepeats({ highlights, radar }, "261222");

describe("#16104 página-índice no RADAR repete o D1", () => {
  it("261222: remove a página-índice (ancestral do D1) e guarda o item completo", () => {
    const r = run([D1], [INDEX]);
    assert.deepEqual(r.approved.radar, []);
    assert.equal(r.removed.length, 1);
    assert.equal(r.removed[0].evidence, "index-page");
    assert.deepEqual(r.removed[0].item, INDEX);
    assert.equal(r.removed[0].matched_url, D1.article.url);
  });

  it("261221/261222: 'Gemini Models' sai mesmo sem o destaque dentro do índice", () => {
    const r = run([{ article: { url: "https://example.com/x", title: "Outra coisa" } }], [INDEX]);
    assert.equal(r.removed.length, 1);
    assert.equal(r.removed[0].matched_title, ""); // sem destaque casado: string vazia, nunca null
  });

  it("'Announcements' em /news/announcements sai; retry é estável", () => {
    const ann = { url: "https://www.anthropic.com/news/announcements", title: "Announcements", summary: "Anthropic is an AI safety and research company." };
    const r = run([D1], [ann]);
    assert.equal(r.removed.length, 1);
    assert.equal(run([D1], r.approved.radar as unknown[]).removed.length, 0);
  });

  it("item pinado pelo editor nunca é removido", () => {
    const pinned = { ...INDEX, flag: "editor_submitted" };
    assert.deepEqual(run([D1], [pinned]).approved.radar, [pinned]);
  });

  // Itens reais do acervo (168 edições) que uma versão anterior removia por engano.
  it("artigos com título terminado em palavra de listagem sobrevivem (URL e resumo reais)", () => {
    const articles = [
      { url: "https://deepmind.google/blog/investing-in-multi-agent-ai-safety-research/", title: "Investing in Multi-Agent AI Safety Research", summary: "Google DeepMind e parceiros lançam chamada de financiamento de até $10 milhões para pesquisa global em segurança de sist" },
      { url: "https://machinelearning.apple.com/research/normalizing-trajectory-models", title: "Normalizing Trajectory Models", summary: "Diffusion-based models decompose sampling into many small Gaussian denoising steps, an assumption that breaks down when " },
      { url: "https://cohere.com/blog/rethinking-confidence-in-reasoning-models", title: "Rethinking Confidence in Reasoning Models", summary: "How confident are reasoning models? CALIBER reports initial and final confidence, cutting Expected Calibration Error on " },
      { url: "https://openai.com/index/offering-zero-data-retention-for-frontier-models", title: "Offering Zero Data Retention for frontier models", summary: "OpenAI reaffirms Zero Data Retention for eligible API customers and previews Private Safety Processing for advanced AI s" },
      { url: "https://www.apple.com/newsroom/2026/12/apple-expands-siri-ai-to-be-even-more-helpful-with-27-3-software-updates", title: "Apple expands Siri AI to be even more helpful with 27.3 software updates", summary: "Available today, the 27.3 software updates make Siri AI even more capable, allowing it to help with more complex tasks a" },
    ];
    assert.equal(run([D1], articles).removed.length, 0);
  });

  it("resumo não é critério de remoção: itens sem relação com o destaque sobrevivem", () => {
    const cases = [
      { h: { url: "https://www.poder360.com.br/poder-china/moonshot-ai-lanca-kimi-k3-maior-modelo-de-ia-da-china/", title: "Moonshot AI lança Kimi K3, maior modelo de IA da China" },
        i: { url: "https://tecnoblog.net/noticias/brasil-se-junta-a-28-paises-em-acordo-internacional-de-inteligencia-artificial/", title: "Brasil se junta a 28 países em acordo internacional de inteligência artificial", summary: "Encontro na China oficializa organização para garantir um desenvolvimento ético da IA." } },
      { h: { url: "https://www.correiobraziliense.com.br/cbradar/candidatas-a-vaga-de-engenharia-sao-reprovadas-em-massa-por-inteligencia-artificial-de-multinacional/", title: "Candidatas à vaga de engenharia são reprovadas em massa por inteligência artificial" },
        i: { url: "https://www.cnnbrasil.com.br/economia/money/negocios/o-que-a-crise-da-nvidia-ensina-sobre-os-ceos-rockstars/", title: "O que a crise da Nvidia ensina sobre os \"CEOs rockstars\"", summary: "Escândalo envolvendo Jensen Huang expõe vulnerabilidade crítica: gigantes da IA dependem de uma única pessoa" } },
      { h: { url: "https://openai.com/index/introducing-gpt-6-3-astra", title: "Introducing GPT‑6.3 Astra" },
        i: { url: "https://openai.com/index/reconstructing-molecular-structures-with-ai", title: "Reconstructing molecular structures with AI", summary: "OpenAI and Ligo Biosciences built CryoAnalysisBench to test AI on 100 cryo-EM tasks. GPT-6.2 Astra matched expert result" } },
    ];
    for (const c of cases) assert.equal(run([{ article: c.h }], [c.i]).removed.length, 0, c.i.title);
  });

  it("título que já casava antes desta PR segue removido pelo sinal de título (evidence title)", () => {
    const bench = { url: "https://blog.google/technology/ai/gemini-helium-benchmarks-explained-by-researchers/", title: "Researchers dissect Gemini Helium benchmarks claim", summary: "x" };
    const r = run([D1], [bench]);
    assert.equal(r.removed.length, 1);
    assert.equal(r.removed[0].evidence, "title");
  });
});

describe("#16104 predicados", () => {
  it("isIndexPageOfHighlight exige ancestral de path no mesmo host", () => {
    assert.equal(isIndexPageOfHighlight(INDEX.url, D1.article.url), true);
    assert.equal(isIndexPageOfHighlight(D1.article.url, INDEX.url), false);
    assert.equal(isIndexPageOfHighlight("https://blog.google/", D1.article.url), false);
    assert.equal(isIndexPageOfHighlight("https://blog.google/innovation-and-ai/", D1.article.url), false);
    assert.equal(isIndexPageOfHighlight(INDEX.url.replace("blog.google", "other.com"), D1.article.url), false);
    assert.equal(isIndexPageOfHighlight(undefined, D1.article.url), false);
  });

  it("isGenericListingPage: até 2 palavras, título == segmento; produto e artigo não casam", () => {
    assert.equal(isGenericListingPage(INDEX.url, "Gemini Models"), true);
    assert.equal(isGenericListingPage("https://www.anthropic.com/news/models", "Models"), true);
    assert.equal(isGenericListingPage("https://example.com/company/blog/", "Blog"), true);
    assert.equal(isGenericListingPage(INDEX.url, "Gemini Models: what is new this week"), false);
    assert.equal(isGenericListingPage("https://www.anthropic.com/claude-code", "Claude Code"), false);
    assert.equal(isGenericListingPage("https://machinelearning.apple.com/research/normalizing-trajectory-models", "Normalizing Trajectory Models"), false);
    assert.equal(isGenericListingPage("https://example.com/", "Blog"), false);
    assert.equal(isGenericListingPage("https://example.com/models", "Models"), false);
  });
});
