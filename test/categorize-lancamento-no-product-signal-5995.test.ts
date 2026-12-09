/**
 * #5995 (decisão do editor de 05/12/2026): o default do bloco de LANÇAMENTO
 * em `categorizeWithRule` só vale com sinal positivo de produto/recurso novo
 * disponível (`hasProductAvailabilitySignal`). Sem sinal → RADAR, regra
 * `lancamento-no-product-signal`.
 *
 * Regressão = as 5 discordâncias lancamento→radar do gabarito cego
 * `bucket-tiebreaker-8211` (40 itens rotulados pelo editor às cegas,
 * `data/jev-eval/bucket-tiebreaker-8211/`, não versionado — fixtures inline
 * com título/URL/resumo do `jevState` da amostra). Todas vinham do antigo
 * `lancamento-default`. Os 4 itens da mesma amostra que o editor rotulou
 * LANÇAMENTO e saíam pelo mesmo default ficam travados no lado oposto.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  categorizeWithRule,
  hasProductAvailabilitySignal,
  isFallbackCategorizationRule,
  type Article,
} from "../scripts/lib/launch-heuristics.ts";

function art(url: string, title: string, summary = ""): Article {
  return { url, title, summary } as Article;
}

const RADAR_NO_PRODUCT: Array<[string, Article]> = [
  [
    "conteúdo de evento (Ads Decoded)",
    art(
      "https://blog.google/products/ads-commerce/ads-decoded-finale/",
      "Here's how AI is rebuilding the foundation of modern marketing.",
      "The finale of Ads Decoded, recorded live at Google Marketing Live 2026, features the teams behind the day’s biggest announcements.",
    ),
  ],
  [
    "comunidade (OpenEnv)",
    art(
      "https://huggingface.co/blog/openenv-agentic-rl",
      "The Open Source Community is backing OpenEnv for Agentic RL",
      "We’re on a journey to advance and democratize artificial intelligence through open source and open science.",
    ),
  ],
  [
    "infraestrutura (NVIDIA AI Cloud)",
    art(
      "https://blogs.nvidia.com/blog/ai-cloud-ecosystem/",
      "NVIDIA AI Cloud Ecosystem Expands Worldwide to Meet Global AI Compute Demand",
      "The NVIDIA AI Cloud ecosystem is accelerating the global buildout of AI factory infrastructure. Partners are expanding capacity to meet growing demand from enterprises, startups, nations, AI labs and developers scaling agentic AI applications. NVIDIA AI Clouds are a growing ecosystem of purpose-built clouds serving the exploding token demand behind today’s most popular AI applications. [&#8230;]",
    ),
  ],
  [
    "resultado de pesquisa (OpenAI matemática)",
    art(
      "https://openai.com/index/sharing-ai-progress-in-mathematics",
      "Sharing AI progress in mathematics",
      "OpenAI publishes new results on open problems in mathematics from an internal frontier model and shares Lean proof formalizations and research details on GitHub.",
    ),
  ],
  [
    "parceria (Flo Health)",
    art(
      "https://blog.google/products-and-platforms/products/google-health/commitment-womens-health-flo-health-partnership/",
      "We’re partnering with Flo Health to elevate women’s health",
      "Google Health announces new partnership and deeper commitment to women’s health with Flo Health.",
    ),
  ],
];

const LANCAMENTO_WITH_PRODUCT: Array<[string, Article]> = [
  [
    "Liquid d1.2 (Introducing no resumo)",
    art(
      "https://www.liquid.ai/blog/d1-2",
      "d1.2: State-of-the-Art Omnimodal Decision Models",
      "Introducing Liquid AI’s d1.2 and d1.2-ultra, state-of-the-art omnimodal decision models with audio support, five new tasks, and industry-leading accuracy.",
    ),
  ],
  [
    "Cloudflare Clef (Introducing no título)",
    art(
      "https://blog.cloudflare.com/clef-decision-models",
      "Introducing Clef: our open-source decision models, and new RL fine-tuning platform",
      "We are introducing Clef and Clef-flash, open-source decision models hosted on Workers AI for high-speed classification and agentic workflows.",
    ),
  ],
  [
    "Nemotron (página de repositório de modelo no HF)",
    art(
      "https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Transcribe-30B-A4B",
      "nvidia/NVIDIA-Nemotron-3.5-Transcribe-30B-A4B",
      "Automatic Speech Recognition model with 34B parameters, built with NeMo. Download, explore files and run it on Hugging Face.",
    ),
  ],
  [
    "Meta Muse Wonder",
    art(
      "https://about.fb.com/news/2026/10/introducing-muse-wonder-models/",
      "Introducing Muse Wonder and Muse Wonder Full: Frontier Models for Agents",
      "Meta is introducing Muse Wonder and Muse Wonder Full, our most capable models to date.",
    ),
  ],
];

describe("#5995 lancamento-default exige sinal de produto disponível", () => {
  for (const [label, a] of RADAR_NO_PRODUCT) {
    it(`gabarito cego: ${label} → noticias (lancamento-no-product-signal)`, () => {
      assert.deepEqual(categorizeWithRule(a), { category: "noticias", rule: "lancamento-no-product-signal" });
    });
  }

  for (const [label, a] of LANCAMENTO_WITH_PRODUCT) {
    it(`gabarito cego: ${label} segue lancamento`, () => {
      assert.equal(categorizeWithRule(a).category, "lancamento");
    });
  }

  it("título só com nome de produto segue lancamento (AVISO de hasLaunchVerb)", () => {
    for (const title of ["Gemini 2.0 Flash", "Claude 4 Sonnet", "Claude for Creative Work", "Googlebook: The laptop your Android phone has been waiting for"]) {
      assert.equal(
        categorizeWithRule(art("https://blog.google/products/x/some-post/", title)).category,
        "lancamento",
        title,
      );
    }
  });

  it("'Meet X' só conta no início do título", () => {
    assert.equal(hasProductAvailabilitySignal(art("https://blogs.nvidia.com/blog/x/", "Meet Vera, our new CPU")), true);
    assert.equal(
      hasProductAvailabilitySignal(art("https://blogs.nvidia.com/blog/x/", "Partners Expand Capacity Worldwide to Meet Global Compute Demand")),
      false,
    );
  });

  it("ano de 4 dígitos não conta como versão de produto", () => {
    assert.equal(
      hasProductAvailabilitySignal(art("https://blog.google/x/", "Highlights from the marketing keynote at Google Marketing Live 2026")),
      false,
    );
  });

  it("número solto separado por espaço é quantidade, não versão — #15070", () => {
    for (const title of [
      "Flo Health partners with Google to reach 5 million women",
      "Partners help hospitals cut wait times by 3x across the region",
      "Our research team celebrates the 5th anniversary of the program",
      "Teams in 40 countries are expanding the open community effort",
    ]) {
      assert.equal(hasProductAvailabilitySignal(art("https://blog.google/x/", title)), false, title);
      assert.equal(categorizeWithRule(art("https://blog.google/products/x/some-post/", title)).category, "noticias", title);
    }
    // Título que chega ao fim do bloco de LANÇAMENTO (o do Flo Health sai
    // antes, por customer-story): antes caía em lancamento pelo "reach 5".
    assert.deepEqual(
      categorizeWithRule(art("https://blog.google/products/x/some-post/", "Our learning community grows to reach 5 million students worldwide")),
      { category: "noticias", rule: "lancamento-no-product-signal" },
    );
  });

  it("versão real em título longo segue lancamento — #15070", () => {
    for (const title of [
      "Gemini 2.0 brings faster reasoning to every developer workflow",
      "GPT-5 is the model we have been working toward for a long time",
      "The TPU 8i is our most efficient accelerator for large scale inference",
      "Why Llama3 changes the economics of open models for small teams",
    ]) {
      assert.equal(hasProductAvailabilitySignal(art("https://blog.google/x/", title)), true, title);
    }
  });

  it("versão inteira separada por espaço depois de nome próprio segue lancamento — #15073", () => {
    for (const title of [
      "Llama 4 changes the economics of open models for small teams",
      "Developers can expect a lot from Gemini 3 in the coming weeks",
      "The Claude 4 Sonnet model brings faster coding to large repositories",
      "Our team shipped Windows 11 features across enterprise fleets this quarter",
    ]) {
      assert.equal(hasProductAvailabilitySignal(art("https://blog.google/x/", title)), true, title);
      assert.equal(categorizeWithRule(art("https://blog.google/products/x/some-post/", title)).category, "lancamento", title);
    }
  });

  it("inteiro como quantidade segue fora, mesmo em título capitalizado — #15073", () => {
    for (const title of [
      "Our Learning Community Grows To Reach 5 Million Students Worldwide",
      "Flo Health Reaches 5 Million Women Across The Region This Year",
      "Hospitals Cut Wait Times By 30% With Better Scheduling Across Sites",
      "Top 10 Lessons From A Decade Of Building Open Research Communities",
      "Part 2 of our series on the history of the research community",
      "Google Partners With 40 Countries To Expand The Open Community Effort",
      "Researchers Spent 3 Years Mapping The Open Community Of Contributors",
    ]) {
      assert.equal(hasProductAvailabilitySignal(art("https://blog.google/x/", title)), false, title);
    }
  });

  it("data, verbo de contagem e decimal de quantidade não são versão — #15075", () => {
    for (const title of [
      "Join our community livestream on March 12 to hear from the research team",
      "Our Developer Summit Returns On September 18 With Sessions For Everyone",
      "OpenAI Hires 50 Researchers To Expand Its Safety And Alignment Work",
      "The Program Adds 20 Partners Across Latin America This Quarter",
      "Partners cut inference costs by 2.5x across the region this quarter",
      "Our Community Reaches 1.5 Million Students Worldwide This Year",
      "The research community grew to 2.5 million contributors this year",
    ]) {
      assert.equal(hasProductAvailabilitySignal(art("https://blog.google/x/", title)), false, title);
      assert.deepEqual(
        categorizeWithRule(art("https://blog.google/products/x/some-post/", title)),
        { category: "noticias", rule: "lancamento-no-product-signal" },
        title,
      );
    }
  });

  it("versão decimal e inteira legítimas seguem lancamento depois do #15075", () => {
    for (const title of [
      "Gemini 2.0 brings faster reasoning to every developer workflow",
      "Developers can expect a lot from Qwen 2.5 in the coming weeks",
      "Our team shipped Windows 11 features across enterprise fleets this quarter",
      "The Claude 4 Sonnet model brings faster coding to large repositories",
      "What changed between Gemini 2.5 and the previous generation of models",
    ]) {
      assert.equal(hasProductAvailabilitySignal(art("https://blog.google/x/", title)), true, title);
      assert.equal(categorizeWithRule(art("https://blog.google/products/x/some-post/", title)).category, "lancamento", title);
    }
  });

  it("'Nome: How ...' é chamada de reportagem, não 'Nome: slogan'", () => {
    assert.equal(
      hasProductAvailabilitySignal(art("https://blogs.nvidia.com/blog/x/", "Heart of the Matter: How a Major Children’s Hospital Uses AI for Cardiac Care")),
      false,
    );
  });

  it("não é fallback: o tie-breaker #8211 não reabre a regra", () => {
    assert.equal(isFallbackCategorizationRule("lancamento-no-product-signal"), false);
  });
});
