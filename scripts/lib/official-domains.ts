/**
 * official-domains.ts (#566)
 *
 * Registro canônico de domínios oficiais de empresas AI — fonte única de
 * verdade pra duas estruturas que antes viviam separadas e driftavam:
 *
 *   1. `LANCAMENTO_DOMAINS` (Set<string>) em `scripts/categorize.ts`
 *   2. `LANCAMENTO_PATTERNS` (RegExp[]) em `scripts/categorize.ts`
 *   3. `COMPANY_TO_DOMAIN` (Array<{keyword, domain}>) em `scripts/lib/launch-detect.ts`
 *
 * Adicionar empresa nova: 1 entry aqui propaga pra todas as 3 estruturas.
 *
 * Drift detectado antes da unificação (#566): deepseek.com estava em
 * COMPANY_TO_DOMAIN mas não em LANCAMENTO_DOMAINS — artigos oficiais da
 * DeepSeek eram marcados como notícia mesmo vindo do domínio oficial.
 */

export interface OfficialSource {
  /** Nome canônico pra display, debug e mensagens de erro. */
  company: string;
  /**
   * Hostnames onde QUALQUER URL é classificada como lancamento.
   * Vai pra `LANCAMENTO_DOMAINS` (Set). Vazio quando só paths específicos contam.
   */
  domains?: string[];
  /**
   * Padrões de path-específico pra hosts cujo domínio inteiro NÃO é oficial
   * (ex: openai.com tem /blog/ oficial mas também /careers/, /charter/ etc.).
   * Vai pra `LANCAMENTO_PATTERNS` (RegExp[]).
   */
  path_patterns?: RegExp[];
  /**
   * Regex (case-insensitive) que detecta o nome da empresa em títulos/summaries
   * de artigos de imprensa. Vai pra `COMPANY_TO_DOMAIN`.
   * Ausente quando a empresa não é suficientemente conhecida por nome.
   */
  detection_keywords?: RegExp;
  /**
   * Domínio oficial canônico pra sugestão de fonte primária.
   * Default: domains[0] ou extraído de path_patterns[0].
   * Necessário quando domains[] é vazio (ex: Anthropic — só path-restricted).
   */
  primary_domain?: string;
}

/**
 * #9424: raiz do repo de uma org oficial no GitHub, ou a página de UMA release
 * com tag ESTÁVEL (`v1.20.0`, `dsh-v0.2.0`, `sdk-typescript-v0.1.18`, `1.2`).
 * Tag com sufixo (`-nightly.…`, `-rc.2`, `-alpha.1`, `-preview.0`) não conta:
 * build noturno não é link de lançamento. Issues/PRs/blobs e a lista de
 * releases também não. `github.com` inteiro nunca é oficial.
 */
export function githubOrgRepoPattern(org: string): RegExp {
  const o = org.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^github\\.com\\/${o}\\/[^/]+(?:\\/releases\\/tag\\/(?:[a-z][a-z0-9-]*-)?v?\\d+(?:\\.\\d+)*)?\\/?$`, "i");
}

export const OFFICIAL_SOURCES: OfficialSource[] = [
  // -----------------------------------------------------------------------
  // Domínios com path-restriction (qualquer URL no host NÃO basta)
  // -----------------------------------------------------------------------
  {
    company: "Anthropic",
    // #2370: claude.com é domínio de produto da Anthropic e publica anúncios
    // oficiais em /blog/ (ex: claude.com/blog/claude-design-stays-on-brand-for-daily-work,
    // categoria "Product announcements"). Restrito a /blog/ (+ /resources/articles/, ver abaixo) de propósito —
    // verificado contra dado real em 2026-06-18:
    //   - claude.com/news e /release-notes redirecionam (302) pra claude.ai
    //     (não são paths de conteúdo de claude.com)
    //   - claude.com/product/* são páginas de marketing evergreen (sem data de
    //     publicação), não lançamentos
    //   - /pricing, /login, /signup, /upgrade, /settings = account/e-commerce
    path_patterns: [
      /^anthropic\.com\/(news|blog|claude|research)\//,
      /^claude\.com\/blog\//,
      // Decisão do editor, 07/10/2026 (edição 261008, gate do Stage 4):
      // claude.com/resources/articles/ é link oficial da Anthropic (ex:
      // .../claude-now-works-in-google-docs-sheets-and-slides). Só /articles/
      // — /resources/ solto, /product/*, /news e /release-notes seguem fora.
      /^claude\.com\/resources\/articles\//,
      // #10952 (ferramentas dos cursos da Stack): changelog oficial do Claude
      // Code. Só a página do changelog — o resto de code.claude.com/docs é
      // documentação evergreen, não lançamento.
      /^code\.claude\.com\/docs\/[a-z-]+\/changelog\/?$/,
      // #10952: repo da org oficial no GitHub (raiz ou página de UMA release de
      // tag estável) — é o link que o feed `Claude Code Releases`
      // (github.com/anthropics/claude-code/releases.atom) traz. Mesmo recorte
      // de Qwen/DeepSeek/xAI (#9424): issues/PRs/blobs não contam.
      githubOrgRepoPattern("anthropics"),
    ],
    detection_keywords: /\b(anthropic|claude)\b/i,
    primary_domain: "anthropic.com",
  },
  {
    company: "OpenAI",
    // #354: alto volume — só /blog/, /index/, /news/ (excl. principles, reports, etc.)
    // #9788: developers.openai.com = docs oficiais (Decisions API etc.);
    // community.openai.com é fórum aberto, então só a categoria Announcements
    // (/c/announcements/...) — domínio inteiro NUNCA. Limite conhecido: URL de
    // tópico (/t/{slug}/{id}) não carrega a categoria no path, então um post
    // de staff linkado direto não é distinguível de post de usuário por regex.
    path_patterns: [
      /^openai\.com\/(blog|index|news)\/(?!our-principles|safety-report|transparency|fedram|fido)/,
      /^developers\.openai\.com\//,
      /^community\.openai\.com\/c\/announcements(\/|$)/,
    ],
    detection_keywords: /\b(openai|chatgpt|gpt-?[0-9]+(\.[0-9]+)?o?|sora)\b/i,
    primary_domain: "openai.com",
  },
  {
    // #13328: edição 261117, "Introducing Devin Apps" (devin.ai/blog/devin-apps,
    // post oficial do produto) barrado em LANÇAMENTOS por falta de registro.
    // Restrito a /blog/ nos hosts da Cognition: devin.ai é o produto (o resto
    // do host é app, pricing, enterprise) e cognition.com é o site da empresa,
    // que publica os anúncios em /blog/ também (ex: cognition.com/blog/swe-2-flash).
    // cognition.ai redireciona para cognition.com (conferido em 17/11/2026) e
    // fica para os links antigos. "cognition" solto não entra na detecção:
    // colide com a palavra comum em inglês.
    company: "Cognition / Devin",
    path_patterns: [/^devin\.ai\/blog\//, /^cognition\.com\/blog\//, /^cognition\.ai\/blog\//],
    detection_keywords: /\b(devin|cognition (ai|labs))\b/i,
    primary_domain: "devin.ai",
  },
  {
    company: "Hugging Face",
    // /papers/ fica em pesquisa; /blog/ = anúncios/posts HF; /{org}/{model} =
    // model cards de modelos open-weight (ponto oficial de release, ex:
    // huggingface.co/moonshotai/Kimi-K2.7-Code) — #2277.
    // Pattern model-card: exatamente 2 segmentos de path, excluindo prefixos
    // conhecidos de não-modelo (blog, papers, datasets, spaces, docs, learn,
    // models-lista, inference-providers). Bare /{org} (1 segmento) NÃO casa.
    path_patterns: [
      /^huggingface\.co\/blog\//,
      // Model-card: exactly 2 path segments, neither being a HF reserved namespace.
      // Allowlist shape (positive): /{org}/{model} where neither segment is a
      // reserved HF first-level path. Excludes profile tabs that appear as the
      // second segment (e.g. allenai/spaces, someorg/collections) by blocking
      // reserved words in EITHER segment position.
      /^huggingface\.co\/(?!blog\/|papers\/|datasets\/|spaces\/|collections\/|tasks\/|leaderboards\/|enterprise\/|models\/|organizations\/|settings\/|docs\/|pricing\/|join\/|login\/|learn\/|inference-providers\/)[^/]+\/(?!spaces$|collections$|datasets$|tasks$|leaderboards$|enterprise$|models$|organizations$|settings$|docs$|pricing$|join$|login$|papers$|blog$)[^/]+\/?$/,
    ],
    detection_keywords: /\b(hugging ?face|hf)\b/i,
    primary_domain: "huggingface.co",
  },
  {
    company: "Perplexity",
    // /hub/ = anúncios de produto; research.perplexity.ai = pesquisa (outro host)
    path_patterns: [/^perplexity\.ai\/hub\//],
    detection_keywords: /\b(perplexity)\b/i,
    primary_domain: "perplexity.ai",
  },
  {
    company: "Google (blog)",
    // blog.google/products|technology = produto; cloud.google.com/blog = dev blog;
    // blog.research.google = pesquisa aplicada;
    // innovation-and-ai = re-org Google blog post-2025 (anúncios Gemini, infra AI);
    // products-and-platforms = re-org Google blog (produtos de consumo — Translate,
    // Workspace, Search — achado ao vivo na edição 260908, mesma classe do #7401);
    // developers.googleblog.com = dev tools/SDK announcements (Genkit, AI Studio, Android dev)
    // company-news = anúncios corporativos/CEO após re-org (agente Gemini, #15185)
    path_patterns: [
      /^blog\.google\/(products|technology|outreach-initiatives|innovation-and-ai|products-and-platforms|company-news)\//,
      /^cloud\.google\.com\/blog\//,
      /^blog\.research\.google\//,
      /^developers\.googleblog\.com\//,
    ],
    detection_keywords: /\b(google ai|gemma)\b/i,
    primary_domain: "blog.google",
  },
  {
    company: "Microsoft (patterns)",
    // techcommunity e microsoft.com/research|blog — blogs.microsoft.com já em domains
    path_patterns: [
      /^techcommunity\.microsoft\.com\//,
      /^microsoft\.com\/(en-[a-z]+\/)?(research|blog)\//,
    ],
  },
  {
    company: "GitHub Pages",
    // {project}.github.io = site oficial open-source; subdomain obrigatório
    path_patterns: [/^[a-z0-9][a-z0-9-]*\.github\.io\//],
  },
  {
    // 260717: adicionado no gate da edição 260717 (OpenWiki 0.2 flagado como
    // invalid_url apesar de ser o blog oficial da empresa).
    company: "LangChain",
    path_patterns: [/^(www\.)?langchain\.com\/blog\//],
    detection_keywords: /\b(langchain|langgraph|langsmith)\b/i,
    primary_domain: "langchain.com",
  },
  // #10952: ferramentas ensinadas nos cursos da Stack (stack.com.br/#cursos,
  // lista conferida em 22/10/2026 — Lovable, Cursor, Claude Code, n8n,
  // Replit; Claude Code está na entry da Anthropic acima). Os cursos mudam:
  // reconferir a página e manter esta lista em par com `seed/sources.csv`.
  // Todas path-restricted: os hosts têm app, pricing, login e docs
  // evergreen, então só blog e changelog contam como lançamento.
  {
    company: "Lovable",
    path_patterns: [
      /^lovable\.dev\/blog\//,
      /^docs\.lovable\.dev\/changelog\/?$/,
    ],
    detection_keywords: /\blovable\b/i,
    primary_domain: "lovable.dev",
  },
  {
    company: "Cursor (Anysphere)",
    path_patterns: [/^cursor\.com\/(blog|changelog)\//],
    // "cursor" sozinho é palavra comum (cursor do mouse, cursor de banco):
    // só a marca qualificada ou a empresa.
    detection_keywords: /\b(cursor (ai|ide|editor)|anysphere)\b/i,
    primary_domain: "cursor.com",
  },
  {
    company: "n8n",
    path_patterns: [
      /^blog\.n8n\.io\//,
      /^docs\.n8n\.io\/(changelog\/)?release-notes\/?$/,
    ],
    detection_keywords: /\bn8n\b/i,
    primary_domain: "n8n.io",
  },
  // #5995 (decisão do editor de 11/12/2026): fabricantes cujo anúncio
  // oficial de produto caía em RADAR por `noticias-default` só porque o
  // domínio não estava aqui. Gabarito cego `bucket-tiebreaker-8211` (82
  // itens): "Eleven v4" (elevenlabs.io/blog), "Adobe Firefly Expands as the
  // AI Creative Studio" (news.adobe.com) e "Salesforce and Anthropic Announce
  // Claudeforce" (salesforce.com/news/press-releases) rotulados LANÇAMENTO
  // pelo editor. Path-restricted ao blog/sala de imprensa: o resto dos hosts é
  // página de produto evergreen (elevenlabs.io/api, /realtime), app ou loja.
  // Entrar aqui só abre o bloco de LANÇAMENTO; os filtros dele (negócio,
  // relatório, explainer, sem sinal de produto) seguem valendo — "ElevenLabs
  // acquires Kotoba" e "Adobe and The Walt Disney Company Announce Multi-Year
  // Strategic Alliance" continuam em RADAR.
  {
    company: "ElevenLabs",
    path_patterns: [/^elevenlabs\.io\/blog\//],
    detection_keywords: /\belevenlabs\b/i,
    primary_domain: "elevenlabs.io",
  },
  {
    company: "Adobe",
    path_patterns: [/^news\.adobe\.com\/news\//],
    detection_keywords: /\badobe firefly\b/i,
    primary_domain: "news.adobe.com",
  },
  {
    company: "Salesforce",
    path_patterns: [/^salesforce\.com\/news\/press-releases\//],
    detection_keywords: /\bagentforce\b/i,
    primary_domain: "salesforce.com",
  },
  {
    company: "Replit",
    path_patterns: [
      /^replit\.com\/blog\//,
      // blog.replit.com redireciona pra replit.com/blog, mas links antigos
      // e coberturas de imprensa ainda usam o host antigo.
      /^blog\.replit\.com\//,
      /^docs\.replit\.com\/updates\//,
    ],
    detection_keywords: /\breplit\b/i,
    primary_domain: "replit.com",
  },

  // -----------------------------------------------------------------------
  // Domínios any-path (qualquer URL no host = lancamento)
  // -----------------------------------------------------------------------
  {
    company: "Adept",
    domains: ["adept.ai"],
    detection_keywords: /\b(adept)\b/i,
  },
  {
    company: "AI21 Labs",
    domains: ["ai21.com"],
    detection_keywords: /\b(ai21)\b/i,
  },
  {
    company: "Amazon / AWS",
    domains: ["aws.amazon.com"],
  },
  {
    // Portal oficial de desenvolvedores dos modelos Ling da inclusionAI (Ant Group).
    company: "Ant Group / inclusionAI",
    domains: ["developer.ant-ling.com", "ant-ling.com"],
    detection_keywords: /\b(ant\s?group|inclusionai|ling-?[0-9])\b/i,
    primary_domain: "developer.ant-ling.com",
  },
  {
    company: "Apple ML",
    domains: ["developer.apple.com", "machinelearning.apple.com"],
    detection_keywords: /\bapple (intelligence|ml|machine learning)\b/i,
    primary_domain: "machinelearning.apple.com",
  },
  {
    company: "Character.AI",
    domains: ["character.ai"],
    detection_keywords: /\b(character\.?ai)\b/i,
  },
  {
    company: "Cerebras",
    domains: ["cerebras.ai", "cerebras.net"],
    detection_keywords: /\b(cerebras)\b/i,
  },
  {
    // #9390: Pay Per Use (blog.cloudflare.com/pay-per-use/, edição 261002)
    // barrado no gate e movido pro RADAR — allowlist incompleta (#7401).
    // Só o host do blog: cloudflare.com inteiro tem pricing/docs/marketing.
    // Sem detection_keywords de propósito: "Cloudflare" aparece demais em
    // notícia de incidente/infra, não de lançamento de IA.
    company: "Cloudflare",
    domains: ["blog.cloudflare.com"],
  },
  {
    company: "Cohere",
    domains: ["cohere.com"],
    detection_keywords: /\bcohere\b/i,
  },
  {
    company: "DeepMind / Google",
    domains: ["ai.google", "deepmind.com", "deepmind.google"],
    detection_keywords: /\b(deepmind|gemini)\b/i,
    primary_domain: "deepmind.google",
  },
  {
    // #566: estava em COMPANY_TO_DOMAIN mas não em LANCAMENTO_DOMAINS — drift corrigido
    company: "DeepSeek",
    domains: ["deepseek.com", "api-docs.deepseek.com"],
    // #9424: repo da org oficial no GitHub (raiz ou página de UMA release de tag
    // estável) — pesos/código de modelo saem como repo novo da org (DeepSeek-V3,
    // DeepSeek-OCR-2). Mesmo recorte do Qwen: issues/PRs/blobs não contam.
    path_patterns: [githubOrgRepoPattern("deepseek-ai")],
    detection_keywords: /\b(deepseek)\b/i,
  },
  {
    company: "Fireworks AI",
    domains: ["fireworks.ai"],
    detection_keywords: /\b(fireworks ai)\b/i,
  },
  {
    company: "Groq",
    domains: ["groq.com"],
    detection_keywords: /\b(groq)\b/i,
  },
  {
    // #10640: edição 261021 — "Introducing Mercury 3" (blog oficial da
    // Inception Labs, www.inceptionlabs.ai/blog/...) movido pelo editor de
    // RADAR pra LANÇAMENTOS foi barrado pelo validate-lancamentos porque o
    // lab não constava no registro (mesmo padrão do microsoft.ai, #7401).
    company: "Inception Labs",
    domains: ["inceptionlabs.ai", "www.inceptionlabs.ai"],
    // Sem "mercury" solto: o nome colide com planeta/Mercury (fintech) e
    // outros produtos — só a marca do lab identifica a fonte.
    detection_keywords: /\b(inception\s?labs)\b/i,
  },
  {
    company: "Inflection",
    domains: ["inflection.ai"],
    detection_keywords: /\b(inflection)\b/i,
  },
  {
    company: "Lmarena / Chatbot Arena",
    domains: ["lmarena.ai"],
    detection_keywords: /\blmarena\b/i,
  },
  {
    company: "Meta AI",
    domains: ["about.meta.com", "ai.meta.com", "engineering.fb.com", "llama.meta.com", "about.fb.com", "research.meta.ai"],
    detection_keywords: /\b(meta ai|llama)\b/i,
    primary_domain: "ai.meta.com",
  },
  {
    company: "Microsoft",
    domains: ["blogs.microsoft.com", "microsoft.ai"],
    detection_keywords: /\b(microsoft|copilot|phi-?[0-9]+)\b/i,
  },
  {
    company: "Mistral",
    domains: ["mistral.ai"],
    detection_keywords: /\b(mistral|mixtral|codestral)\b/i,
  },
  {
    company: "NVIDIA",
    domains: ["blogs.nvidia.com", "developer.nvidia.com"],
    detection_keywords: /\b(nvidia|cuda)\b/i,
    primary_domain: "blogs.nvidia.com",
  },
  {
    company: "Qwen / Alibaba",
    domains: ["qwenlm.github.io"],
    // Repositório oficial da org no GitHub (ex: github.com/QwenLM/Qwen-Image-2.1,
    // 260922): lançamentos de modelo saem aqui. Restrito à RAIZ do repo da org
    // (issues/PRs/blobs não são página de lançamento) — github.com inteiro NÃO
    // é oficial.
    // #9424: também a página de UMA release de tag estável (`/releases/tag/v0.25.0`)
    // — é o link que o refresh tardio do gate 4 lê do Atom de releases da org.
    path_patterns: [githubOrgRepoPattern("qwenlm")],
    detection_keywords: /\b(qwen|alibaba)\b/i,
  },
  {
    // #6613: gate 260828 marcou o lançamento do GLM-5.3-Flash (blog oficial
    // da Z.ai) como invalid_url — nem a empresa (Z.ai, ex-Zhipu AI) nem a
    // família de modelos GLM constavam no registro.
    company: "Z.ai (ex-Zhipu AI) / GLM",
    domains: ["z.ai"],
    detection_keywords: /\b(z\.ai|zhipu(\s?ai)?|glm-?[0-9])\b/i,
  },
  {
    company: "Replicate",
    domains: ["replicate.com"],
    detection_keywords: /\b(replicate)\b/i,
  },
  {
    // #8576: Bonsai 2 27B (2026-09-17) — anúncio oficial no próprio blog da
    // PrismML (prismml.com/news/bonsai-2-27b). A empresa/lab não constava
    // do registro, então o item caía em `invalid_url` na LANÇAMENTOS e o
    // editor teve que movê-lo pro RADAR (#7401: allowlist incompleta, não
    // classificação errada). Qualquer URL no host é lançamento — o site é
    // de tamanho pequeno e 100% de product/news (não há /careers/, /pricing/
    // de e-commerce como em openai.com/anthropic.com), então any-path.
    company: "PrismML",
    domains: ["prismml.com"],
    detection_keywords: /\b(prismml|bonsai)\b/i,
  },
  {
    company: "RunwayML",
    domains: ["runwayml.com"],
    detection_keywords: /\b(runway|runwayml)\b/i,
  },
  {
    company: "SambaNova",
    domains: ["sambanova.ai"],
    detection_keywords: /\bsambanova\b/i,
  },
  {
    company: "Scale AI",
    domains: ["scale.com"],
    detection_keywords: /\b(scale ai)\b/i,
  },
  {
    company: "Stability AI",
    domains: ["stability.ai"],
    detection_keywords: /\b(stability ai|stable diffusion)\b/i,
  },
  {
    company: "Together AI",
    domains: ["together.ai"],
    detection_keywords: /\b(together ai)\b/i,
  },
  {
    company: "xAI",
    domains: ["x.ai"],
    // #9424: repo da org oficial no GitHub (raiz ou página de UMA release de tag
    // estável), mesmo recorte do Qwen — grok-build, xai-sdk-python.
    path_patterns: [githubOrgRepoPattern("xai-org")],
    detection_keywords: /\b(xai|grok)\b/i,
  },
  {
    company: "Poolside",
    domains: ["poolside.ai"],
    detection_keywords: /\b(poolside)\b/i,
  },
  {
    company: "01.ai / Yi",
    domains: ["01.ai"],
    detection_keywords: /\b(01\.ai|yi (large|model))\b/i,
  },
  {
    company: "Aleph Alpha",
    domains: ["aleph-alpha.com"],
    detection_keywords: /\b(aleph alpha)\b/i,
  },
  {
    company: "Reka AI",
    domains: ["reka.ai"],
    detection_keywords: /\b(reka ai)\b/i,
  },
  {
    company: "Arcee AI",
    domains: ["arcee.ai"],
    detection_keywords: /\b(arcee ai)\b/i,
  },
  {
    company: "Liquid AI",
    domains: ["liquid.ai"],
    detection_keywords: /\b(liquid ai)\b/i,
  },
  {
    company: "Nomic AI",
    domains: ["nomic.ai"],
    detection_keywords: /\b(nomic)\b/i,
  },
  {
    company: "Imbue",
    domains: ["imbue.com"],
    detection_keywords: /\b(imbue)\b/i,
  },
  {
    // Adicionado em #566 — artigos de AI research do Samsung Research eram
    // classificados como noticias mesmo vindo do domínio oficial da empresa.
    company: "Samsung Semiconductor (AI research)",
    domains: ["research.samsung.com"],
  },
  {
    // 260717: adicionado no gate da edição 260717 (Ailo/One-Click Buy
    // flagado como invalid_url apesar de vir do site institucional oficial
    // do iFood). Não é empresa nativa de IA, mas o item específico é sobre
    // lançamento de feature de IA (assistente Ailo) — domínio scoped ao
    // subdomínio institucional/imprensa, não o app de consumo principal.
    company: "iFood (institucional)",
    domains: ["institucional.ifood.com.br"],
    detection_keywords: /\bifood\b/i,
  },
  {
    // 260828: adicionado no gate da edição 260828 (GLM-5.3-Flash flagado
    // como invalid_url apesar de vir do blog oficial da Z.ai — mesma
    // empresa da série de modelos GLM, ex-Zhipu AI).
    company: "Z.ai",
    // `zhipuai.cn` é a marca antiga (Zhipu AI). Incluído junto porque o
    // registro paralelo de `link-ctr-categorize.ts` já lista os dois, e
    // conteúdo histórico republicado sob o domínio velho cairia no MESMO
    // `invalid_url` que esta entry existe pra consertar (achado do review).
    domains: ["z.ai", "zhipuai.cn"],
    // Casa empresa E série de modelos: a manchete costuma citar o modelo,
    // não a empresa (a da 260828 era "GLM-5.3-Flash: modelo aberto chega
    // perto do Opus", sem "Z.ai" em lugar nenhum). O sufixo opcional
    // espelha o padrão do OpenAI acima (`gpt-?[0-9]+(\.[0-9]+)?o?`) pra
    // cobrir `GLM-45` e um eventual `GLM-4o` sem precisar de outra edição.
    detection_keywords: /\b(z\.ai|glm-?[0-9]+(\.[0-9]+)?[a-z]?)\b/i,
  },
];

// ---------------------------------------------------------------------------
// View derivations — usadas por categorize.ts e launch-detect.ts
// ---------------------------------------------------------------------------

/** Set de hostnames onde qualquer URL é classifica como lancamento. */
export function lancamentoDomains(): Set<string> {
  const out = new Set<string>();
  for (const src of OFFICIAL_SOURCES) {
    for (const d of src.domains ?? []) {
      out.add(d);
    }
  }
  return out;
}

/** Lista de regexes contra `hostname+pathname` (sem www.) que qualificam um lancamento. */
export function lancamentoPatterns(): RegExp[] {
  const out: RegExp[] = [];
  for (const src of OFFICIAL_SOURCES) {
    for (const p of src.path_patterns ?? []) {
      out.push(p);
    }
  }
  return out;
}

/**
 * #11004: central de ajuda, docs e blog de desenvolvedor OFICIAIS dos
 * fabricantes — o que conta como "site do fabricante" além do registro de
 * lançamento acima. Lista SEPARADA de `OFFICIAL_SOURCES` de propósito: entrar
 * lá faria `categorize.ts` classificar toda página de ajuda como LANÇAMENTO
 * na diária, e uma página de suporte é tutorial, não anúncio. Consumida só
 * por `isManufacturerUrl` (seções Lançamentos/Use melhor do post da Stack).
 *
 * Hosts explícitos, nunca `docs.*` genérico: `docs.` de qualquer domínio não
 * prova que a página é do fabricante da ferramenta. Casados contra
 * `hostname+pathname` sem `www.`, como os `path_patterns` acima.
 */
export const MANUFACTURER_DOCS_PATTERNS: readonly RegExp[] = [
  // Anthropic — central de ajuda (item do Cowork, ciclo 26w43) e docs.
  /^support\.claude\.com\//,
  /^support\.anthropic\.com\//,
  /^docs\.claude\.com\//,
  /^docs\.anthropic\.com\//,
  /^code\.claude\.com\/docs\//,
  // OpenAI — central de ajuda e docs da plataforma.
  /^help\.openai\.com\//,
  /^platform\.openai\.com\/docs\//,
  // Google — central de ajuda, docs da Gemini API e do Workspace.
  /^support\.google\.com\//,
  /^ai\.google\.dev\//,
  /^developers\.google\.com\//,
  /^workspaceupdates\.googleblog\.com\//,
  // Microsoft / GitHub.
  /^learn\.microsoft\.com\//,
  /^support\.microsoft\.com\//,
  /^docs\.github\.com\//,
  /^github\.blog\//,
  // Ferramentas dos cursos da Stack (#10952): docs inteiras, não só o changelog.
  /^docs\.lovable\.dev\//,
  /^docs\.n8n\.io\//,
  /^docs\.cursor\.com\//,
  /^cursor\.com\/docs\//,
  /^docs\.replit\.com\//,
];

function hostAndPathname(url: string): { host: string; full: string } {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    return { host, full: host + u.pathname };
  } catch {
    return { host: "", full: "" };
  }
}

/**
 * Pure (#11004): a URL é do site do fabricante (blog, changelog, docs ou
 * central de ajuda oficiais)? Une o registro de lançamento (`lancamentoDomains`/
 * `lancamentoPatterns`, mesma fonte do `validate-lancamentos.ts`, #160) com
 * `MANUFACTURER_DOCS_PATTERNS`. Imprensa, blog pessoal e agregador → false.
 */
export function isManufacturerUrl(url: string): boolean {
  const { host, full } = hostAndPathname(url);
  if (!host) return false;
  if (lancamentoDomains().has(host)) return true;
  return lancamentoPatterns().some((p) => p.test(full)) || MANUFACTURER_DOCS_PATTERNS.some((p) => p.test(full));
}

/**
 * Pure (#16254): nomes da(s) empresa(s) dona(s) do domínio da URL, quando ele é
 * oficial (`domains`, `primary_domain` ou `path_patterns`). Imprensa → [].
 * "GitHub Pages" não é empresa e fica fora.
 */
export function officialCompanyNames(url: string): string[] {
  const { host, full } = hostAndPathname(url);
  if (!host) return [];
  const names = new Set<string>();
  for (const src of OFFICIAL_SOURCES) {
    const owns =
      src.primary_domain === host ||
      (src.domains ?? []).includes(host) ||
      (src.path_patterns ?? []).some((p) => p.test(full));
    if (!owns || src.company === "GitHub Pages") continue;
    for (const part of src.company.replace(/\([^)]*\)/g, "").split("/")) {
      const name = part.trim();
      if (!name) continue;
      names.add(name);
      names.add(name.replace(/\s+(AI|ML|Labs)$/, "")); // "a Meta", "a Reka"
    }
  }
  return [...names];
}

/**
 * Mapa empresa → domínio oficial pra sugestão de fonte primária.
 * Usado por `launch-detect.ts` pra sinalizar candidatos a lançamento.
 */
export function companyToDomain(): Array<{ keyword: RegExp; domain: string }> {
  const out: Array<{ keyword: RegExp; domain: string }> = [];
  for (const src of OFFICIAL_SOURCES) {
    if (!src.detection_keywords) continue;
    // primary_domain > domains[0]. Entries com só path_patterns devem incluir
    // primary_domain explicitamente — não há extração automática de hostname.
    const domain = src.primary_domain ?? src.domains?.[0] ?? "";
    if (domain) {
      out.push({ keyword: src.detection_keywords, domain });
    }
  }
  return out;
}
