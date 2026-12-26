import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync as rf, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  tokenize,
  jaccard,
  clusterArticles,
  clusterTexts,
  topicSlugText,
  rankWithinCluster,
  clusterBucket,
  clusterCategorized,
  DEFAULT_THRESHOLD,
  topicDedupWarning,
  type Article,
} from "../scripts/topic-cluster.ts";

// #15499: os testes de CLI rodam o tsx do próprio repo (node + cli.mjs), nunca
// `npx tsx` com shell. O teste do config corrompido usa cwd num tmpdir, onde o
// `npx` não acha o tsx do projeto e cai no cache global do npx/registry: em
// shards paralelos da CI isso falhava em ~0,5 s sem relação com o diff.
const TSX_CLI = resolve(import.meta.dirname, "..", "node_modules/tsx/dist/cli.mjs");
const TOPIC_CLUSTER = resolve(import.meta.dirname, "..", "scripts/topic-cluster.ts");

describe("tokenize", () => {
  it("normaliza case, remove acentos e tokens curtos", () => {
    const set = tokenize("O Brasil avança em IA");
    assert.ok(set.has("brasil"));
    assert.ok(set.has("avanca"));
    // "em" é stopword → removido
    assert.ok(!set.has("em"));
    // "ia" é TECH_SHORT_TOKEN (#324) → mantido mesmo sendo < 4 chars
    assert.ok(set.has("ia"));
  });

  it("remove stopwords PT/EN", () => {
    const set = tokenize("The future of the Google Gemini model is coming");
    assert.ok(!set.has("the"));
    assert.ok(!set.has("of"));
    assert.ok(!set.has("is"));
    assert.ok(set.has("future"));
    assert.ok(set.has("google"));
    assert.ok(set.has("gemini"));
  });

  it("texto vazio retorna set vazio", () => {
    assert.equal(tokenize("").size, 0);
    assert.equal(tokenize("a o e um").size, 0); // só stopwords
  });
});

describe("jaccard", () => {
  it("conjuntos idênticos = 1", () => {
    const a = new Set(["foo", "bar", "baz"]);
    const b = new Set(["foo", "bar", "baz"]);
    assert.equal(jaccard(a, b), 1);
  });

  it("conjuntos disjuntos = 0", () => {
    const a = new Set(["foo"]);
    const b = new Set(["bar"]);
    assert.equal(jaccard(a, b), 0);
  });

  it("overlap parcial: 2/4 = 0.5", () => {
    const a = new Set(["w", "x"]);
    const b = new Set(["w", "y", "z"]);
    assert.equal(jaccard(a, b), 1 / 4);
  });

  it("#679: ambos vazios retorna 1 (sem tokens = semanticamente idênticos)", () => {
    assert.equal(jaccard(new Set(), new Set()), 1);
  });

  it("#679: um vazio e um não-vazio retorna 0", () => {
    assert.equal(jaccard(new Set(["foo"]), new Set()), 0);
    assert.equal(jaccard(new Set(), new Set(["foo"])), 0);
  });
});

describe("clusterArticles", () => {
  it("artigos sobre o mesmo evento caem no mesmo cluster", () => {
    const articles: Article[] = [
      {
        url: "https://blog.google/gemini-3-announce",
        title: "Google anuncia Gemini 3 com capacidades multimodais expandidas",
        summary: "Google apresenta Gemini 3 com nova arquitetura multimodal e performance superior.",
      },
      {
        url: "https://techtudo.com.br/gemini-3",
        title: "Google lança Gemini 3 multimodal",
        summary: "O novo modelo Gemini 3 do Google traz capacidades multimodais expandidas.",
      },
    ];
    const clusters = clusterArticles(articles, 0.3);
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].members.length, 2);
  });

  it("artigos de temas diferentes ficam em clusters separados", () => {
    const articles: Article[] = [
      {
        url: "https://a.com/1",
        title: "OpenAI lança GPT-5 com capacidades avançadas",
        summary: "OpenAI apresenta GPT-5 modelo linguagem multimodal.",
      },
      {
        url: "https://b.com/1",
        title: "Anthropic publica paper sobre interpretability",
        summary: "Novo estudo Anthropic sobre mechanistic interpretability em redes neurais.",
      },
    ];
    const clusters = clusterArticles(articles, 0.3);
    assert.equal(clusters.length, 2);
  });

  it("threshold alto separa artigos parcialmente similares", () => {
    const articles: Article[] = [
      {
        url: "https://a.com/1",
        title: "OpenAI anuncia parceria com Microsoft",
        summary: "OpenAI Microsoft investimento bilhões.",
      },
      {
        url: "https://b.com/1",
        title: "OpenAI publica paper sobre RLHF",
        summary: "OpenAI nova técnica RLHF alignment.",
      },
    ];
    const strict = clusterArticles(articles, 0.7);
    const loose = clusterArticles(articles, 0.05);
    assert.equal(strict.length, 2);
    assert.equal(loose.length, 1);
  });

  it("artigo único vira cluster solo", () => {
    const articles: Article[] = [
      { url: "https://a.com/1", title: "Único artigo isolado aqui", summary: "" },
    ];
    const clusters = clusterArticles(articles, 0.5);
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].members.length, 1);
  });
});

describe("rankWithinCluster", () => {
  it("fonte cadastrada vem antes de discovered", () => {
    const members: Article[] = [
      { url: "https://a.com/1", title: "A", discovered_source: true, score: 90 },
      { url: "https://b.com/1", title: "B", discovered_source: false, score: 70 },
    ];
    const ranked = rankWithinCluster(members);
    assert.equal(ranked[0].url, "https://b.com/1");
  });

  it("score maior vence entre fontes do mesmo tier", () => {
    const members: Article[] = [
      { url: "https://a.com/1", title: "A", score: 75 },
      { url: "https://b.com/1", title: "B", score: 90 },
    ];
    const ranked = rankWithinCluster(members);
    assert.equal(ranked[0].url, "https://b.com/1");
  });

  it("sem score/discovered: mantém ordem original", () => {
    const members: Article[] = [
      { url: "https://a.com/1", title: "A" },
      { url: "https://b.com/1", title: "B" },
    ];
    const ranked = rankWithinCluster(members);
    assert.equal(ranked[0].url, "https://a.com/1");
  });

  it("#8722: domínio oficial vira top_url mesmo atrás de imprensa cadastrada com score maior", () => {
    const members: Article[] = [
      { url: "https://venturebeat.com/ai/anthropic-releases-claude-opus-5-5", title: "VB", score: 90 },
      { url: "https://www.anthropic.com/news/claude-opus-5-5", title: "Anthropic", discovered_source: true, score: 60 },
    ];
    assert.equal(rankWithinCluster(members)[0].url, "https://www.anthropic.com/news/claude-opus-5-5");
  });

  it("#8722: submissão do editor vence tudo, inclusive o oficial", () => {
    const members: Article[] = [
      { url: "https://www.anthropic.com/news/claude-opus-5-5", title: "Anthropic", score: 95 },
      { url: "https://exame.com/x", title: "Exame", flag: "editor_submitted", score: 10 },
    ];
    assert.equal(rankWithinCluster(members)[0].url, "https://exame.com/x");
  });

  it("discovered com score altíssimo ainda perde pra cadastrada", () => {
    const members: Article[] = [
      { url: "https://a.com/1", title: "A", discovered_source: true, score: 99 },
      { url: "https://b.com/1", title: "B", discovered_source: false, score: 50 },
    ];
    const ranked = rankWithinCluster(members);
    assert.equal(ranked[0].url, "https://b.com/1");
  });
});

describe("clusterBucket", () => {
  it("mantém top de cada cluster e captura runners-up na metadata", () => {
    const articles: Article[] = [
      {
        url: "https://blog.google/gemini-3",
        title: "Google anuncia Gemini 3 multimodal capacidades",
        summary: "Google Gemini 3 arquitetura multimodal performance",
        discovered_source: false,
        score: 80,
      },
      {
        url: "https://techtudo.com/gemini-3",
        title: "Google lança Gemini 3 multimodal",
        summary: "Gemini 3 Google capacidades multimodais",
        discovered_source: true,
        score: 70,
      },
      {
        url: "https://anthropic.com/claude-4-7",
        title: "Anthropic anuncia Claude 4.7 com interpretability",
        summary: "Claude 4.7 Anthropic mechanistic interpretability",
        discovered_source: false,
        score: 85,
      },
    ];
    const result = clusterBucket(articles, 0.3);
    assert.equal(result.kept.length, 2); // Gemini cluster colapsou
    assert.equal(result.kept[0].url, "https://blog.google/gemini-3"); // fonte cadastrada
    assert.equal(result.clusters.length, 1);
    assert.equal(result.clusters[0].top_url, "https://blog.google/gemini-3");
    assert.equal(result.clusters[0].member_urls.length, 2);
    assert.equal(result.clusters[0].similarity_method, "jaccard");
  });
});

describe("clusterCategorized", () => {
  it("processa todos os 4 buckets (#1629)", () => {
    const input = {
      lancamento: [
        { url: "https://a.com/1", title: "OpenAI anuncia novo modelo GPT-5 com features avançadas", summary: "" },
        { url: "https://b.com/1", title: "OpenAI lança GPT-5 com features", summary: "novo modelo OpenAI GPT-5 features avançadas" },
      ],
      radar: [
        { url: "https://arxiv.org/1", title: "Paper sobre attention routing", summary: "" },
        { url: "https://c.com/1", title: "Regulação de IA no Brasil avança", summary: "" },
      ],
      use_melhor: [
        { url: "https://t.com/1", title: "Tutorial Claude Agents", summary: "" },
      ],
      video: [],
    };
    const result = clusterCategorized(input, 0.3);
    assert.equal(result.lancamento.length, 1); // GPT-5 cluster colapsou
    assert.equal(result.radar.length, 2);
    assert.equal(result.use_melhor.length, 1); // #1628: agora processa use_melhor/video
    assert.equal(result.video.length, 0);
    assert.equal(result.clusters.length, 1);
  });
});

// #16604: o editor decidiu que o agrupamento de temas não usa a API do Gemini,
// nem como reserva. Com a key no ambiente (produção tem, pra tradução do É IA?),
// nenhum fetch pode sair daqui.
describe("topic-cluster não chama API (#16604)", () => {
  const savedKey = process.env.GEMINI_API_KEY;
  const savedFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedKey;
  });

  it("com GEMINI_API_KEY presente, agrupa por Jaccard sem nenhum fetch", () => {
    process.env.GEMINI_API_KEY = "fake-key-for-test";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ embedding: { values: [1, 0, 0] } }), { status: 200 });
    }) as typeof fetch;

    const out = clusterCategorized(
      {
        lancamento: [],
        radar: [
          { url: "https://a.com/1", title: "Google anuncia Gemini 3 multimodal", summary: "" },
          { url: "https://b.com/1", title: "Google anuncia Gemini 3 multimodal", summary: "" },
          { url: "https://c.com/1", title: "Regulação de IA no Brasil avança", summary: "" },
        ],
        use_melhor: [],
        video: [],
      },
      DEFAULT_THRESHOLD,
    );

    assert.equal(calls, 0);
    assert.equal(out.radar.length, 2);
    assert.equal(out.clusters[0].similarity_method, "jaccard");
    assert.equal("embedding_health" in out, false);
  });

  it("o default de threshold é o do Jaccard (0.5)", () => {
    assert.equal(DEFAULT_THRESHOLD, 0.5);
  });
});

describe("clusterCategorized — legacy shape #1629 (#1671)", () => {
  it("input legacy (pesquisa/noticias/tutorial, sem buckets novos) → não crasha + remapeia pra radar/use_melhor", () => {
    const legacy = {
      lancamento: [{ url: "https://x/l", title: "Lançamento X", summary: "produto novo" }],
      pesquisa: [{ url: "https://x/p", title: "Paper Y", summary: "estudo sobre Z" }],
      noticias: [{ url: "https://x/n", title: "Notícia W", summary: "cobertura de mercado" }],
      tutorial: [{ url: "https://x/t", title: "Como usar V", summary: "passo a passo" }],
    };
    // Antes do #1671: clusterBucket(input.radar=undefined) → crash no .map.
    const out = clusterCategorized(legacy as unknown as Parameters<typeof clusterCategorized>[0], 0.85);
    const urls = (b: { url: string }[]) => b.map((a) => a.url).sort();
    assert.deepEqual(urls(out.radar), ["https://x/n", "https://x/p"], "pesquisa+noticias → radar");
    assert.deepEqual(urls(out.use_melhor), ["https://x/t"], "tutorial → use_melhor");
    assert.deepEqual(urls(out.lancamento), ["https://x/l"]);
    assert.deepEqual(out.video, []);
  });
});

describe("topic-cluster CLI main() — legacy shape não crasha (#1671 — site real do bug)", () => {
  it("CLI com categorized.json legacy → exit 0 + output escrito (não crasha em totalIn)", () => {
    const ROOT = resolve(import.meta.dirname, "..");
    const dir = mkdtempSync(join(tmpdir(), "topic-cluster-cli-"));
    try {
      const legacy = {
        lancamento: [{ url: "https://x/l", title: "Lançamento", summary: "produto" }],
        pesquisa: [{ url: "https://x/p", title: "Paper", summary: "estudo" }],
        noticias: [{ url: "https://x/n", title: "Notícia", summary: "mercado" }],
      };
      const inPath = join(dir, "legacy-categorized.json");
      const outPath = join(dir, "clustered.json");
      writeFileSync(inPath, JSON.stringify(legacy), "utf8");
      const r = spawnSync(
        process.execPath,
        [TSX_CLI, TOPIC_CLUSTER, "--in", inPath, "--out", outPath, "--threshold", "0.5"],
        { cwd: ROOT, encoding: "utf8", timeout: 120000 },
      );
      assert.equal(r.status, 0, `CLI deve sair 0 (legacy não crasha). stderr: ${r.stderr?.slice(0, 400)}`);
      assert.ok(existsSync(outPath), "output deve ser escrito (não abortado pré-write)");
      const out = JSON.parse(rf(outPath, "utf8"));
      assert.deepEqual(out.radar.map((a: { url: string }) => a.url).sort(), ["https://x/n", "https://x/p"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// #10440 (edição 261019): o Jaccard juntou eventos distintos por dois textos que não descrevem o artigo — o
// título sintético `(newsletter:{remetente})` e a meta description boilerplate
// do Hugging Face. Casos reais copiados de `_internal/tmp-categorized.json`.
describe("#10440: cluster não funde eventos distintos por placeholder/boilerplate", () => {
  const HF_BOILERPLATE =
    "We’re on a journey to advance and democratize artificial intelligence through open source and open science.";
  const hfLancamento: Article[] = [
    {
      url: "https://huggingface.co/blog/reflection-beam",
      title: "Welcome Beam: a 501B open model you can own, customize, and scale",
      summary: HF_BOILERPLATE,
    },
    { url: "https://huggingface.co/blog/flux-3", title: "Welcome FLUX.3 Image Klein in Diffusers", summary: HF_BOILERPLATE },
    {
      url: "https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017",
      title: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      summary: HF_BOILERPLATE,
    },
    { url: "https://huggingface.co/inclusionAI/Ling-3.1-flash", title: "inclusionAI/Ling-3.1-flash", summary: HF_BOILERPLATE },
  ];
  const newsletterRadar: Article[] = [
    {
      url: "https://aws.amazon.com/blogs/machine-learning/icymi-what-landed-for-ai-builders-in-september-2026",
      title: "(newsletter:The Rundown AI)",
    },
    { url: "https://www.rundown.ai/", title: "(newsletter:The Rundown AI)" },
    { url: "https://www.rundown.ai/tools", title: "(newsletter:The Rundown AI)" },
    {
      url: "https://techcrunch.com/2026/10/13/google-play-now-supports-private-vibe-coded-apps-built-just-for-you",
      title: '(newsletter:"7min.ai")',
    },
    {
      url: "https://www.marktechpost.com/2026/10/17/deepseek-just-released-v4-1-flash-1017-scores-77-0-on-deepswe-opens-search-api",
      title: "(newsletter:Marktechpost AI)",
    },
    { url: "https://www.marktechpost.com/2026/10/14/fish-audio-drama-3-open-weight-tts-model", title: "(newsletter:Marktechpost AI)" },
    { url: "https://aicampaign.live/30-wk2n", title: "(newsletter:Marktechpost AI)" },
    { url: "https://aicampaign.live/90-wk2n", title: "(newsletter:Marktechpost AI)" },
  ];

  it("summary boilerplate do mesmo host não junta DeepSeek V4.1 Flash ao Beam da Reflection", () => {
    const clusters = clusterArticles(hfLancamento, 0.5);
    assert.equal(clusters.length, hfLancamento.length);
  });

  it("título (newsletter:X) não junta links de newsletter ao roundup AWS de setembro", () => {
    const clusters = clusterArticles(newsletterRadar, 0.5);
    assert.equal(clusters.length, newsletterRadar.length);
  });

  it("clusterBucket mantém o DeepSeek V4.1 Flash (marktechpost + HF) no pool", () => {
    const r = clusterBucket(newsletterRadar, 0.5);
    assert.ok(r.kept.some((a) => a.url.includes("deepseek-just-released-v4-1-flash")));
    assert.equal(r.clusters.length, 0);
    const l = clusterBucket(hfLancamento, 0.5);
    assert.ok(l.kept.some((a) => a.url.includes("DeepSeek-V4.1-Flash")));
    assert.equal(l.clusters.length, 0);
  });

  it("placeholder usa o slug da URL — mesmo evento por slug ainda agrupa", () => {
    const clusters = clusterArticles(
      [
        { url: "https://www.marktechpost.com/2026/10/17/deepseek-releases-v4-flash-model", title: "(newsletter:Marktechpost AI)" },
        { url: "https://the-decoder.com/deepseek-releases-v4-flash-model", title: '(newsletter:"7min.ai")' },
      ],
      0.5,
    );
    assert.equal(clusters.length, 1);
  });

  it("summary repetido em hosts DIFERENTES (sindicação) continua contando", () => {
    const shared = "Anthropic lança Claude Opus 6 com contexto de 2 milhões de tokens e preço menor";
    const texts = clusterTexts([
      { url: "https://a.com/x", title: "Título A", summary: shared },
      { url: "https://b.com/y", title: "Título B", summary: shared },
    ]);
    assert.ok(texts.every((t) => t.includes("Opus 6")));
  });

  it("summary único de host não é tratado como boilerplate", () => {
    const [t] = clusterTexts([{ url: "https://huggingface.co/blog/x", title: "X", summary: "Resumo real do post" }]);
    assert.ok(t.includes("Resumo real"));
  });

  it("remetente com parênteses no nome também é placeholder", () => {
    const clusters = clusterArticles(
      [
        { url: "https://a.com/openai-lanca-agente-de-compras", title: "(newsletter:Foo (Bar))" },
        { url: "https://b.com/meta-demite-equipe-de-llama", title: "(newsletter:Foo (Bar))" },
      ],
      0.5,
    );
    assert.equal(clusters.length, 2);
  });

  it("prefixos [INBOX]/(inbox são placeholder (título vira slug)", () => {
    const [a, b] = clusterTexts([
      { url: "https://a.com/openai-lanca-agente-de-compras", title: "[INBOX] encaminhado" },
      { url: "https://b.com/meta-demite-equipe-de-llama", title: "(inbox: editor)" },
    ]);
    assert.ok(!a.includes("INBOX") && a.includes("openai"));
    assert.ok(!b.includes("inbox") && b.includes("meta"));
  });

  it("topicSlugText descarta seções genéricas do caminho e mantém o org do HF", () => {
    assert.equal(
      topicSlugText("https://aws.amazon.com/blogs/machine-learning/icymi-what-landed-for-ai-builders-in-september-2026"),
      "icymi what landed for ai builders in september",
    );
    assert.equal(topicSlugText("https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017"), "deepseek ai DeepSeek V4.1 Flash");
  });

  it("dois links da mesma seção com slug curto não juntam pela seção", () => {
    const clusters = clusterArticles(
      [
        { url: "https://aws.amazon.com/blogs/machine-learning/bedrock-agents", title: "(newsletter:AWS)" },
        { url: "https://aws.amazon.com/blogs/machine-learning/sagemaker-pricing", title: "(newsletter:AWS)" },
      ],
      0.5,
    );
    assert.equal(clusters.length, 2);
  });
});

describe("topic-cluster CLI recusa --threshold inválido (PR #17046)", () => {
  for (const extra of [["--threshold", "abc"], ["--threshold", "0"], ["--threshold", "1.5"], ["--threshold", "0.5abc"], ["--threshold="], ["--threshold"]]) {
    it(`${extra.join(" ")} → exit 1 sem escrever output`, () => {
      const dir = mkdtempSync(join(tmpdir(), "topic-cluster-threshold-"));
      try {
        const inPath = join(dir, "in.json");
        const outPath = join(dir, "out.json");
        writeFileSync(inPath, JSON.stringify({ lancamento: [], radar: [], use_melhor: [], video: [] }), "utf8");
        const r = spawnSync(
          process.execPath,
          [TSX_CLI, TOPIC_CLUSTER, "--in", inPath, "--out", outPath, ...extra],
          { cwd: resolve(import.meta.dirname, ".."), encoding: "utf8", timeout: 120000 },
        );
        assert.equal(r.status, 1, `stderr: ${r.stderr?.slice(0, 400)}`);
        assert.match(r.stderr, /--threshold inválido/);
        assert.equal(existsSync(outPath), false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("topic_method (#16604)", () => {
  it("o agrupamento atual se declara jaccard, e isso gera o aviso de modo fraco", () => {
    const out = clusterCategorized({ lancamento: [], radar: [], use_melhor: [], video: [] }, DEFAULT_THRESHOLD);
    assert.equal(out.topic_method, "jaccard");
    assert.match(topicDedupWarning(out.topic_method) ?? "", /modo mais fraco/);
    assert.equal(topicDedupWarning("agy"), null);
  });
});
