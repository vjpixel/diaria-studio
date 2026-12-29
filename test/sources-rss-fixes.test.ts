/**
 * sources-rss-fixes.test.ts (#1266)
 *
 * Anti-regressão pras URLs RSS corrigidas em #1266. Se alguém acidentalmente
 * reverter pros URLs quebrados (404 / HTML), test falha.
 *
 * Verifica via parse de context/sources.md (output canônico de
 * `npm run sync-sources` a partir de seed/sources.csv).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSourcesMd } from "../scripts/list-active-sources.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, "..");

describe("sources RSS fixes (#1266)", () => {
  const md = readFileSync(resolve(ROOT, "context/sources.md"), "utf8");
  const sources = parseSourcesMd(md);
  const byName = new Map(sources.map((s) => [s.name, s]));

  it("#1987: host dedicado-único → site_query host-only (path-scoping sub-retornava)", () => {
    // Hosts dedicados a UMA fonte: dropar o path fixa o under-return do site:.
    // OpenAI Cookbook substituída em #2077 por Simon Willison's Weblog.
    assert.equal(byName.get("LangChain Blog")?.site_query, "site:langchain.com");
    assert.equal(byName.get("Pinecone Learn")?.site_query, "site:pinecone.io");
  });

  it("#1987 code-review: host multi-tenant MANTÉM path (host-only floodaria de terceiros)", () => {
    // github.com (Anthropic Cookbook) host-only → todo o GitHub.
    // SHARED_HOSTS preserva o path.
    // W&B substituída em #2077 por The Gradient.
    assert.equal(byName.get("Anthropic Cookbook")?.site_query, "site:github.com/anthropics/anthropic-cookbook");
  });

  it("#1987 code-review: host com >1 fonte MANTÉM path (host-only colidiria as queries)", () => {
    // huggingface.co tem Blog (/blog) + Learn (/learn); anthropic.com tem news +
    // institute. Host-only colapsaria em queries idênticas (Brave dup + double-attr).
    assert.equal(byName.get("Hugging Face Blog")?.site_query, "site:huggingface.co/blog");
    assert.equal(byName.get("HuggingFace Learn")?.site_query, "site:huggingface.co/learn");
    // distintas (sem colisão)
    assert.notEqual(byName.get("Hugging Face Blog")?.site_query, byName.get("HuggingFace Learn")?.site_query);
  });

  it("Apple ML Research usa rss.xml (não rss-feed.rss)", () => {
    const s = byName.get("Apple Machine Learning Research");
    assert.ok(s, "Apple ML Research deve existir em sources.md");
    assert.equal(
      s!.rss,
      "https://machinelearning.apple.com/rss.xml",
      "URL canônica do Apple ML feed (era rss-feed.rss = 404)",
    );
  });

  it("Nvidia usa blogs.nvidia.com/feed/ (não nvidianews/rss)", () => {
    const s = byName.get("Nvidia");
    assert.ok(s, "Nvidia deve existir em sources.md");
    assert.equal(
      s!.rss,
      "https://blogs.nvidia.com/feed/",
      "URL canônica do Nvidia feed (nvidianews/rss retornava HTML)",
    );
  });

  // Fontes sem feed RSS oficial — devem ter RSS empty no CSV.
  const SOURCES_WITHOUT_RSS = [
    "Meta AI Blog",       // sem feed oficial conhecido
    "Cohere Blog",        // /blog/rss retornava HTML
    "Microsoft",          // feed 200 mas 0 items (stale)
    // "Mistral AI News" saiu desta lista em #9644: ganhou mistral.ai/news/rss
    // (achado em #9424, 02/10/2026) — assertion positiva abaixo.
    // "Anthropic" saiu em #17675: lê o sitemap.xml oficial, filtrado por seção e pela data da página.
    // "Agent Pulse" removida em #1637-39: roundup newsletter no aggregator-blocklist
    // (agentpulse.beehiiv.com), conteúdo sempre filtrado → desativada de sources.csv.
    // #8110: sitemap.xml não é RSS (nunca foi, confirmado 403 em qualquer
    // /rss.xml ou /feed alternativo) — RSS limpa, WebSearch site: continua ativa.
    "Perplexity Research",
    // #10168: feed atrás do challenge anti-bot da Vercel (HTTP 429 com
    // qualquer UA, `x-vercel-mitigated: challenge`, 14/10/2026) — sem fix do
    // lado do consumidor. RSS limpa, WebSearch site:venturebeat.com cobre.
    "VentureBeat (IA)",
  ];

  for (const name of SOURCES_WITHOUT_RSS) {
    it(`${name} não tem RSS configurada (feed oficial não existe / stale)`, () => {
      const s = byName.get(name);
      assert.ok(s, `${name} deve existir em sources.md (URL principal ainda válida pra WebSearch)`);
      assert.equal(s!.rss, undefined, `${name} não deve ter RSS — era ${s!.rss ?? '<none>'}`);
    });
  }

  it("Blog do Google Brasil (IA) removida — fonte desativada (#8631; RSS já morto desde #8110)", () => {
    assert.equal(
      byName.get("Blog do Google Brasil (IA)"),
      undefined,
      "desativada em seed/sources.csv (#8631) — context/sources.md regenerado não pode mais anunciá-la (#8711)",
    );
  });

  it("Agent Pulse removida — aggregator blocklisted (#1637-39)", () => {
    assert.equal(
      byName.get("Agent Pulse"),
      undefined,
      "Agent Pulse não deve mais existir em sources.md (roundup newsletter no aggregator-blocklist)",
    );
  });

  it("#9644: Mistral AI News usa o feed oficial mistral.ai/news/rss (mesmo do late-refresh)", () => {
    assert.equal(byName.get("Mistral AI News")?.rss, "https://mistral.ai/news/rss");
  });

  it("DeepMind mantida com RSS oficial (baixa cadência mas válido)", () => {
    const s = byName.get("DeepMind");
    assert.ok(s, "DeepMind deve existir em sources.md");
    assert.equal(
      s!.rss,
      "https://deepmind.google/blog/rss.xml",
      "DeepMind feed é válido apesar da cadência baixa",
    );
  });

  // #1862: 7 fontes "Tutoriais" reportadas como secas. Investigação (curl
  // server-side) distinguiu feed quebrado de fonte de baixa cadência.
  // #1971: re-auditoria ao vivo desativou 3 fontes estruturalmente incompatíveis
  // com o pipeline de recência (Fast.ai pivotou pra ensaios, newest jan/2026;
  // Kaggle Learn + Microsoft Learn AI = currículo/catálogo estático evergreen).
  it("#1971: Fast.ai / Kaggle Learn / Microsoft Learn AI desativadas (não no seed)", () => {
    assert.equal(byName.get("Fast.ai"), undefined, "Fast.ai desativada (#1971)");
    assert.equal(byName.get("Kaggle Learn"), undefined, "Kaggle Learn desativada (#1971)");
    assert.equal(byName.get("Microsoft Learn AI"), undefined, "Microsoft Learn AI desativada (#1971)");
  });

  // #1862: feeds RSS mortos (404 / HTML React/Webflow) — fonte mantida pra
  // WebSearch `site:`, mas RSS limpo + URL apontando pro domínio atual.
  // LangChain removida desta lista em #2077: ganhou RSS válido (rss.xml no novo domínio).
  // OpenAI Cookbook e Weights & Biases removidas desta lista em #2077: substituídas por
  // Machine Learning Mastery e Maarten Grootendorst (fontes ativas com RSS verificado, ≤60 dias).
  const SOURCES_1862_NO_RSS: Array<{ name: string; url: string }> = [];
  for (const { name, url } of SOURCES_1862_NO_RSS) {
    it(`#1862: ${name} sem RSS (feed morto) + URL no domínio atual`, () => {
      const s = byName.get(name);
      assert.ok(s, `${name} deve existir em sources.md (mantida pra WebSearch site:)`);
      assert.equal(s!.rss, undefined, `${name} não deve ter RSS — feed morto`);
      assert.equal(s!.url, url, `${name} URL deve apontar pro domínio atual`);
    });
  }

  it("#2077: OpenAI Cookbook e W&B substituídas por fontes ativas de tutoriais", () => {
    assert.equal(
      byName.get("OpenAI Cookbook"),
      undefined,
      "OpenAI Cookbook removida de sources.md (#2077)",
    );
    assert.equal(
      byName.get("Weights & Biases"),
      undefined,
      "Weights & Biases removida de sources.md (#2077)",
    );
  });

  // #2077 (corrigido PR #2117): Chip Huyen estava seca (último post jan/2025, 17 meses)
  // e The Gradient também (último post fev/2026, >60 dias). Substituídas por fontes ativas.
  it("#2077: Machine Learning Mastery adicionada com RSS ativo (substitui OpenAI Cookbook)", () => {
    const s = byName.get("Machine Learning Mastery");
    assert.ok(s, "Machine Learning Mastery deve existir em sources.md");
    assert.equal(s!.rss, "https://machinelearningmastery.com/feed/", "RSS válido verificado (posts diários)");
    assert.equal(s!.url, "https://machinelearningmastery.com/", "URL principal correta");
  });

  it("#2077: Maarten Grootendorst adicionada com RSS ativo (substitui W&B)", () => {
    const s = byName.get("Maarten Grootendorst (Visual ML)");
    assert.ok(s, "Maarten Grootendorst deve existir em sources.md");
    assert.equal(s!.rss, "https://newsletter.maartengrootendorst.com/feed", "RSS verificado (post Jun/2026)");
    assert.equal(s!.url, "https://newsletter.maartengrootendorst.com/", "URL principal correta");
  });

  it("#2077: LangChain Blog ganhou RSS válido no novo domínio", () => {
    // blog.langchain.dev/rss era morto (HTML Webflow). Novo feed:
    // www.langchain.com/blog/rss.xml — RSS 2.0 válido com posts de Jun/2026.
    const s = byName.get("LangChain Blog");
    assert.ok(s, "LangChain Blog deve existir em sources.md");
    assert.equal(s!.rss, "https://www.langchain.com/blog/rss.xml", "LangChain Blog deve usar novo RSS válido");
    assert.equal(s!.url, "https://www.langchain.com/blog", "LangChain Blog URL no domínio atual");
  });

  it("#1862: fontes de baixa cadência mantidas com RSS válido (não eram quebradas)", () => {
    // 0 hard failures, só empties → feed funciona, publica pouco. NÃO mexer.
    for (const name of ["Sebastian Raschka (Ahead of AI)", "Hamel Husain", "Eugene Yan"]) {
      const s = byName.get(name);
      assert.ok(s, `${name} deve existir`);
      assert.ok(s!.rss && s!.rss.length > 0, `${name} deve manter o RSS válido (baixa cadência ≠ quebrado)`);
    }
  });
});
