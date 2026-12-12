/**
 * #5995 (decisão do editor de 11/12/2026): anúncio oficial de produto
 * disponível cai em LANÇAMENTO, não em RADAR.
 *
 * Gabarito cego `bucket-tiebreaker-8211` (82 itens rotulados pelo editor às
 * cegas, `data/jev-eval/bucket-tiebreaker-8211/`, não versionado): 6
 * discordâncias radar→lancamento, por 2 caminhos.
 *
 *  1. `noticias-default`: domínio do próprio fabricante fora do registro de
 *     oficiais (`scripts/lib/official-domains.ts`). Eleven v4 e Adobe Firefly
 *     passam a LANÇAMENTO com ElevenLabs/Adobe no registro. Os vizinhos do
 *     mesmo host que não são produto (aquisição, aliança) seguem em RADAR
 *     pelos filtros do bloco de LANÇAMENTO.
 *  2. `lancamento-type-hint-noticia`: título de anúncio explícito ("Meet X",
 *     "New ... features") vence o `type_hint="noticia"` do source-researcher
 *     (`hasTitleLaunchAnnouncement`). Programa, escritório, parceria e
 *     posicionamento continuam em RADAR com o mesmo hint.
 *
 * Fixtures reais: URL, título, resumo e type_hint como estão nos
 * `01-approved.json` das edições citadas.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  categorizeWithRule,
  categoryToBucket,
  hasTitleLaunchAnnouncement,
  isOfficialLancamentoUrl,
  type Article,
} from "../scripts/lib/launch-heuristics.ts";

function art(url: string, title: string, summary: string, type_hint?: string): Article {
  return { url, title, summary, ...(type_hint ? { type_hint } : {}) } as Article;
}

const bucketOf = (a: Article) => categoryToBucket(categorizeWithRule(a).category);

describe("#5995 (11/12) caminho 1 — fabricante fora do registro de oficiais", () => {
  const LANCAMENTO: Array<[string, Article]> = [
    [
      "260930 Eleven v4",
      art(
        "https://elevenlabs.io/blog/eleven-v4",
        "Eleven v4: Our most expressive text-to-speech AI model yet",
        "Eleven v4 and v4 Turbo: more emotional nuance, faster responses, stronger voice cloning. Live now in ElevenAgents, ElevenCreative and API.",
      ),
    ],
    [
      "261113 Adobe Firefly no MAX",
      art(
        "https://news.adobe.com/news/2026/11/adobe-firefly-expands",
        "Adobe Firefly Expands as the AI Creative Studio, Bringing Adobe’s Trusted Creative Tools to Every Creator",
        "At Adobe MAX 2026, Firefly adds Creative Agent, Quick Actions, Firefly Graph and new video, design and image tools to take creators from idea to finished work.",
      ),
    ],
  ];
  for (const [nome, a] of LANCAMENTO) {
    it(`${nome} → lancamento (antes: noticias-default)`, () => {
      assert.equal(isOfficialLancamentoUrl(a.url), true);
      const r = categorizeWithRule(a);
      assert.equal(categoryToBucket(r.category), "lancamento", `${a.title} saiu pela regra ${r.rule}`);
    });
  }

  it("sala de imprensa da Salesforce é link oficial (validate-lancamentos aceita o item se o editor o mover)", () => {
    assert.equal(
      isOfficialLancamentoUrl("https://www.salesforce.com/news/press-releases/2026/08/26/salesforce-and-anthropic-announce-claudeforce/"),
      true,
    );
  });

  it("só o blog/sala de imprensa conta: página de produto evergreen e blog de opinião da Adobe seguem fora", () => {
    assert.equal(isOfficialLancamentoUrl("https://elevenlabs.io/api"), false);
    assert.equal(isOfficialLancamentoUrl("https://elevenlabs.io/realtime"), false);
    assert.equal(isOfficialLancamentoUrl("https://firefly.adobe.com/ai-assistant"), false);
    assert.equal(
      isOfficialLancamentoUrl("https://blog.adobe.com/en/publish/2026/11/09/from-big-ideas-bigger-opportunities-creators-say-creative-ai-accelerating-growth"),
      false,
    );
  });

  it("imprensa não vira LANÇAMENTO mesmo noticiando lançamento (#160): Tecnoblog sobre a Luzia segue RADAR", () => {
    const a = art(
      "https://tecnoblog.net/noticias/criadores-da-luzia-lancam-assistente-de-organizacao-com-ia-no-whatsapp/",
      "Criadores da Luzia lançam assistente de organização com IA no WhatsApp • Tecnoblog",
      "Spilo quer substituir conversa com você mesmo. Ferramenta usa IA para categorizar informações salvas e encontrá-las com linguagem natural.",
      "noticia",
    );
    assert.equal(bucketOf(a), "radar");
  });

  it("mesmo host, não-produto: aquisição (ElevenLabs/Kotoba) e aliança (Adobe/Disney) seguem RADAR", () => {
    const kotoba = art(
      "https://elevenlabs.io/blog/kotoba",
      "ElevenLabs acquires Kotoba to advance Japanese voice AI",
      "ElevenLabs is acquiring Kotoba, the leading Japanese voice AI lab, to bring natural, culturally fluent AI agents and voice interfaces to Japan.",
    );
    const disney = art(
      "https://news.adobe.com/news/2026/11/adobe-and-the-walt-disney-company-alliance",
      "Adobe and The Walt Disney Company Announce Multi-Year Strategic Alliance to Support Disney Innovation with New AI-Powered Tools",
      "Adobe and The Walt Disney Company have announced a multi-year strategic alliance to advance creativity, innovation and the art of storytelling through new technologies and experiences.",
    );
    assert.equal(bucketOf(kotoba), "radar");
    assert.equal(bucketOf(disney), "radar");
  });
});

describe("#5995 (11/12) caminho 2 — título de anúncio vence type_hint=noticia", () => {
  const LANCAMENTO: Array<[string, Article]> = [
    [
      "261208 Muse na UE (about.fb.com)",
      art(
        "https://about.fb.com/news/2026/12/meet-muse-your-personal-ai-agent-now-in-the-eu/",
        "Meet Muse: Your Personal AI Agent, Now in the EU",
        "From booking a ski weekend in the French Alps to finding the fashion from your saved Reels in Milan, or sourcing handmade gifts at Berlin’s Christmas",
        "noticia",
      ),
    ],
    [
      "261118 Ask Maps (blog.google)",
      art(
        "https://blog.google/products-and-platforms/products/maps/ask-maps-holiday-travel-features-2026/?amp=&amp=",
        "New Ask Maps features to help with holiday travel and prep",
        "Plan holiday road trips, get route tips, find local appointments, and search your saved lists with new Ask Maps features.",
        "noticia",
      ),
    ],
  ];
  for (const [nome, a] of LANCAMENTO) {
    it(`${nome} → lancamento pela regra lancamento-title-over-type-hint`, () => {
      const r = categorizeWithRule(a);
      assert.equal(r.rule, "lancamento-title-over-type-hint");
      assert.equal(categoryToBucket(r.category), "lancamento");
    });
  }

  const RADAR: Array<[string, Article]> = [
    [
      "escritório + parcerias",
      art(
        "https://www.anthropic.com/news/seoul-office-partnerships-korean-ai-ecosystem",
        "Anthropic opens Seoul office and announces new partnerships across the Korean AI ecosystem",
        "Anthropic opens Seoul and announces new partnerships across the Korean AI ecosystem—with the enterprises, startups, and researchers behind some of the most ambitious deployments of Claude.",
        "noticia",
      ),
    ],
    [
      "programa com 'Introducing'",
      art(
        "https://www.anthropic.com/news/life-sciences-verification-program",
        "Introducing the Life Sciences Verification Program",
        "Anthropic is an AI safety and research company that&#x27;s working to build reliable, interpretable, and steerable AI systems.",
        "noticia",
      ),
    ],
    [
      "posicionamento",
      art(
        "https://www.anthropic.com/news/position-open-weights-models",
        "Our position on open-weights models",
        "Anthropic CEO Dario Amodei on open-weights models",
        "noticia",
      ),
    ],
  ];
  for (const [nome, a] of RADAR) {
    it(`${nome} com type_hint=noticia segue RADAR`, () => {
      assert.equal(hasTitleLaunchAnnouncement(a), false, a.title);
      assert.equal(bucketOf(a), "radar");
    });
  }

  it("'Introducing X' não vence o hint (#1173: 'Introducing Trusted Contact in ChatGPT' segue RADAR)", () => {
    const a = art("https://openai.com/index/introducing-trusted-contact-in-chatgpt", "Introducing Trusted Contact in ChatGPT", "", "noticia");
    assert.equal(hasTitleLaunchAnnouncement(a), false);
    assert.equal(bucketOf(a), "radar");
  });

  it("'new' longe do substantivo de recurso não conta (261202, AWS 'new paths from idea to app')", () => {
    assert.equal(
      hasTitleLaunchAnnouncement(
        art("https://aws.amazon.com/blogs/aws/aws-builds-new-paths-from-idea-to-app-for-developers/", "AWS builds new paths from idea to app for developers", "", "noticia"),
      ),
      false,
    );
  });

  it("verbo de lançamento no título vence o hint (corpus: 'NVIDIA Launches Nemotron 3 Nano Omni Model')", () => {
    const a = art("https://blogs.nvidia.com/blog/nemotron-3-nano-omni-multimodal-ai-agents/", "NVIDIA Launches Nemotron 3 Nano Omni Model", "", "noticia");
    assert.equal(categorizeWithRule(a).rule, "lancamento-title-over-type-hint");
  });

  it("o sinal é só do título: resumo citando lançamento não basta", () => {
    assert.equal(
      hasTitleLaunchAnnouncement(art("https://openai.com/index/x", "Our position on open-weights models", "We launched a new model today.")),
      false,
    );
  });

  // #15344: títulos de não-produto em domínio oficial que a 1ª versão da regra
  // (#15340) mandava a LANÇAMENTO por cima do hint. Plural do substantivo de
  // exclusão, "launch" substantivo, piloto, regras e expansão regional.
  const RADAR_15344: Array<[string, Article]> = [
    ["plural 'challenges'", art("https://blog.google/outreach-initiatives/education/ai-challenges-students/", "Google launches new AI challenges for students", "", "noticia")],
    ["plural 'summits'", art("https://blogs.nvidia.com/blog/ai-summits-europe/", "NVIDIA Launches AI Summits Across Europe", "", "noticia")],
    ["'launch' substantivo", art("https://blog.google/technology/ai/behind-the-launch-of-gemini-3/", "Behind the launch of Gemini 3", "", "noticia")],
    ["piloto", art("https://www.anthropic.com/news/iceland-ai-education-pilot", "Anthropic and Iceland launch national AI education pilot", "", "noticia")],
    ["regulação ('new rules for AI models')", art("https://openai.com/index/eu-ai-rules/", "New rules for AI models in the EU: what we are doing", "", "noticia")],
    ["expansão regional (#1759)", art("https://blog.google/products/gemini/gemini-more-countries/", "Gemini is rolling out to more countries", "", "noticia")],
  ];
  for (const [nome, a] of RADAR_15344) {
    it(`#15344 ${nome} com type_hint=noticia segue RADAR`, () => {
      assert.equal(hasTitleLaunchAnnouncement(a), false, a.title);
      const r = categorizeWithRule(a);
      assert.equal(r.rule, "lancamento-type-hint-noticia", a.title);
      assert.equal(categoryToBucket(r.category), "radar");
    });
  }

  it("#15344 os verbos conjugados seguem contando ('launches', 'launched')", () => {
    for (const t of ["Google launches Gemini Live in Chrome", "OpenAI launched GPT Atlas for Mac"]) {
      assert.equal(hasTitleLaunchAnnouncement(art("https://blog.google/x", t, "", "noticia")), true, t);
    }
  });

  it("#15344 plural e acento nas exclusões em português ('programas', 'políticas', 'pilotos')", () => {
    for (const t of ["Google lança novos programas de bolsas", "OpenAI lança políticas de uso", "Microsoft lança pilotos de IA em escolas"]) {
      assert.equal(hasTitleLaunchAnnouncement(art("https://blog.google/x", t, "", "noticia")), false, t);
    }
  });

  // #15353: Office/events/rules/policies também são produto ou recurso; só
  // excluem com contexto de não-produto.
  it("#15353 'Microsoft launches Copilot features in Office' (oficial, hint noticia) → lancamento", () => {
    const a = art("https://blogs.microsoft.com/blog/2026/12/01/copilot-office/", "Microsoft launches Copilot features in Office", "", "noticia");
    assert.equal(hasTitleLaunchAnnouncement(a), true);
    const r = categorizeWithRule(a);
    assert.equal(r.rule, "lancamento-title-over-type-hint");
    assert.equal(categoryToBucket(r.category), "lancamento");
  });

  it("#15353 recurso de produto com events/rules/policies/Office conta como anúncio", () => {
    for (const t of [
      "New Google Calendar events features for teams",
      "Google launches custom rules in Gmail",
      "Microsoft rolls out access policies for Copilot agents",
      "Microsoft launches new Office apps for Mac",
      "Microsoft unveils Office Agent",
      "Google lança regras personalizadas no Gmail",
    ]) {
      assert.equal(hasTitleLaunchAnnouncement(art("https://blog.google/x", t, "", "noticia")), true, t);
    }
  });

  it("#15353 escritório, evento, regulação e política de uso seguem fora", () => {
    for (const t of [
      "Anthropic opens Seoul office and announces new partnerships across the Korean AI ecosystem",
      "OpenAI launches Tokyo office",
      "Google launches new office in Lisbon",
      "NVIDIA Unveils New Offices in Taiwan",
      "Google launches AI events for small businesses",
      "New rules for AI models in the EU: what we are doing",
      "OpenAI launches new AI policy for elections",
      "OpenAI lança políticas de uso",
      "Google lança eventos de IA para estudantes",
    ]) {
      assert.equal(hasTitleLaunchAnnouncement(art("https://blog.google/x", t, "", "noticia")), false, t);
    }
  });

  it("type_hint=noticia sem título de anúncio segue lancamento-type-hint-noticia", () => {
    const a = art(
      "https://www.anthropic.com/news/position-open-weights-models",
      "Our position on open-weights models",
      "Anthropic CEO Dario Amodei on open-weights models",
      "noticia",
    );
    assert.equal(categorizeWithRule(a).rule, "lancamento-type-hint-noticia");
  });
});
