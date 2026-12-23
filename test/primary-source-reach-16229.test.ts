import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { annotatePrimarySourceAllBuckets } from "../scripts/lib/audience-affinity.ts";
import { isPrimarySourceUrl, primaryOfficialDomains } from "../scripts/lib/primary-source-reach.ts";
import { loadAllSourcePrefixMap, resolveSourceBySpecificity } from "../scripts/lib/use-melhor-sources.ts";

// Seed real: o alcance é derivado dele, sem lista paralela de empresas.
const entries = loadAllSourcePrefixMap();
const check = (urls: string[], expected: boolean) => {
  for (const url of urls) assert.equal(isPrimarySourceUrl(url, entries), expected, url);
};

describe("alcance do bônus de fonte primária (#16229)", () => {
  it("as quatro URLs da issue recebem a marca pelo anotador", () => {
    const categorized = {
      lancamento: [
        { url: "https://openai.com/index/voyager" },
        { url: "https://openai.com/news/company-announcements/x" },
        { url: "https://www.anthropic.com/news/piloting-a-speed-limit" },
        { url: "https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6" },
      ],
    };
    assert.equal(annotatePrimarySourceAllBuckets(categorized, entries), 4);
  });

  it("domínios derivados do seed cobrem a lista da medição, sem hosts compartilhados", () => {
    const domains = primaryOfficialDomains(entries);
    for (const d of [
      "openai.com", "anthropic.com", "claude.com", "deepmind.google", "blog.google", "meta.com",
      "fb.com", "nvidia.com", "mistral.ai", "cohere.com", "microsoft.ai", "apple.com",
      "lovable.dev", "cursor.com", "n8n.io", "replit.com",
    ]) assert.ok(domains.has(d), d);
    for (const d of ["github.com", "huggingface.co", "substack.com"]) assert.ok(!domains.has(d), d);
  });

  it("post fora do caminho cadastrado, inclusive com prefixo de idioma", () => {
    check([
      "https://openai.com/pt-BR/index/voyager/",
      "https://about.fb.com/br/news/2026/12/muse-chega-ao-brasil/",
      "https://deepmind.google/blog/our-approach-to-bioresilience/",
      "https://claude.com/blog/claude-platform-on-aws",
      "https://openai.com/business/customer-stories/ifood",
    ], true);
  });

  it("páginas fixas e listagens ficam fora", () => {
    check([
      "https://deepmind.google/models",
      "https://deepmind.google/models/gemma/gemmaverse/cue-ai/",
      "https://openai.com/",
      "https://openai.com/codex/",
      "https://openai.com/gpt-5",
      "https://openai.com/business/dots/",
      "https://claude.com/pricing",
      "https://www.anthropic.com/product/claude-code",
      "https://community.openai.com/t/gpt-6-2-is-now-available/1417531",
    ], false);
  });

  it("documentação e relações com investidores ficam fora", () => {
    check([
      "https://code.claude.com/docs/en/costs",
      "https://docs.lovable.dev/features/ai",
      "https://developers.openai.com/api/docs/guides/decisions",
      "https://platform.claude.com/docs/en/build-with-claude/fast-mode",
      "https://support.claude.com/en/articles/15183774-connect-to-microsoft-365",
      "https://investor.nvidia.com/news/press-release-details/2026/NVIDIA-Announces-CEO-Transition",
      "https://cohere.com/investors/quarterly-results",
    ], false);
  });

  it("caminho cadastrado segue valendo, mesmo sendo documentação", () => {
    check([
      "https://code.claude.com/docs/en/changelog",
      "https://docs.lovable.dev/changelog",
    ], true);
  });

  it("host compartilhado só vale no caminho cadastrado", () => {
    check([
      "https://github.com/openai/algum-repositorio-novo",
      "https://huggingface.co/openai/algum-modelo-novo",
      "https://outro.substack.com/p/um-post-qualquer",
      "https://www.youtube.com/watch?v=abc",
    ], false);
    check([
      "https://huggingface.co/blog/um-post-qualquer",
      "https://flaviomacknightpies.substack.com/p/um-post-qualquer",
    ], true);
  });

  it("fonte mais específica não primária vence o domínio", () => {
    check([
      "https://www.anthropic.com/institute/econ-scenarios",
      "https://alignment.openai.com/misalignment-reports/algum-relatorio",
      "https://help.openai.com/en/articles/20001207-ads-in-chatgpt",
    ], false);
  });

  it("#16355: página fixa de um segmento, conteúdo de terceiros e produto ficam fora", () => {
    check([
      "https://microsoft.ai/code-of-conduct/",
      "https://apps.apple.com/br/app/nome-de-um-app/id123456789",
      "https://podcasts.apple.com/us/podcast/nome-do-podcast/id123456789",
      "https://books.apple.com/us/book/titulo-de-um-livro/id123456789",
      "https://forums.developer.nvidia.com/t/a-thread-about-something/12345",
      "https://replit.com/@usuario/um-projeto-de-exemplo",
      "https://chat.openai.com/g/g-abc123-um-gpt-de-terceiro",
      "https://n8n.io/workflows/1234-um-fluxo-de-exemplo/",
      "https://www.apple.com/br/iphone-17-pro/",
      "https://nvidianews.nvidia.com/news/nvidia-announces-financial-results-for-third-quarter-fiscal-2027",
    ], false);
  });

  it("#16355: post oficial nos mesmos domínios segue valendo", () => {
    check([
      "https://www.apple.com/br/newsroom/2026/12/um-anuncio-de-exemplo/",
      "https://www.apple.com/chde/newsroom/2026/12/um-anuncio-de-exemplo/",
      "https://www.apple.com/befr/newsroom/2026/12/um-anuncio-de-exemplo/",
      "https://nvidianews.nvidia.com/news/nvidia-announces-a-new-platform",
      "https://openai.com/index/ai-and-earnings-of-workers/",
      "https://n8n.io/blog/um-post-de-exemplo/",
    ], true);
  });

  it("resolveSourceBySpecificity não muda para os demais consumidores", () => {
    assert.equal(resolveSourceBySpecificity("https://openai.com/index/voyager", entries), null);
  });
});
