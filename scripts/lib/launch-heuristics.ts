/**
 * lib/launch-heuristics.ts (#2833)
 *
 * Motor de classificacao de artigos em categoria editorial (Category) e o
 * mapeamento pra secao da newsletter (Bucket) -- todas as heuristicas de
 * deteccao de lancamento/pesquisa/tutorial/deal/update/customer-story/etc,
 * mais a funcao categorize() que orquestra a ordem de avaliacao.
 *
 * Extraido de scripts/categorize.ts -- movimentacao pura, sem mudanca de
 * comportamento. categorize.ts re-exporta esses simbolos pra manter compat
 * com importadores existentes e mantem apenas I/O (categorizeArticles + CLI).
 */

import { lancamentoDomains, lancamentoPatterns, OFFICIAL_SOURCES } from "./official-domains.ts"; // #566
import { AI_RELEVANT_TERMS, containsAITerms, isArticleAIRelevant } from "./ai-relevance.ts"; // #642
import { isLikelyNewsNotLaunch, startsWithGeoComplement } from "./launch-vs-news.ts"; // #1442, #9944
import type { Article } from "./types/article.ts"; // #650
import { loadUseMelhorPrefixes, matchesUseMelhorPrefix, resolveAllSourcePrefixMap, resolveUseMelhorBySpecificity, type SourcePrefixEntry } from "./use-melhor-sources.ts"; // #1899 / #2176 / #2197
import { isMarketingCaseStudy } from "./use-melhor-curation.ts"; // #2276
import { isDevReleaseNote } from "./release-note-detect.ts"; // #2469 (finding 4): shared regex — fonte única, evita divergência com use-melhor-curation.ts
import { hasRoundupSignalInUrlOrTitle } from "./roundup-detect.ts"; // #2691 item 1: shared regex — fonte única, evita divergência com use-melhor-curation.ts
import { isVideoUrl } from "./video-youtube-resolve.ts"; // #3288: fonte única — antes duplicada byte-a-byte aqui e em verify-accessibility.ts
import { decodeHtmlEntities } from "./clean-summary.ts"; // #13845
import { VERSION_SIGNAL_RE } from "./version-signal-detect.ts"; // #4337: fonte única compartilhada com validate-lancamentos.ts
export { AI_RELEVANT_TERMS, isArticleAIRelevant };
export { isVideoUrl }; // #3288: re-exportado pra manter compat com importadores existentes (categorize.ts, testes)
export type { Article };

export type Category = "lancamento" | "pesquisa" | "noticias" | "tutorial" | "video";

/**
 * Bucket (= seção da newsletter): a chave usada em todo JSON intermediário
 * do pipeline (`_internal/01-categorized.json`, `01-approved.json`, etc).
 *
 * **Bucket ≠ Category.** Category é o tipo de artigo (per-article); Bucket
 * é a seção pra qual ele será endereçado (1 seção pode reunir múltiplas
 * categorias). Mapping em `categoryToBucket()`.
 *
 * #1629: introduzido pra alinhar nomenclatura interna com seções
 * publicadas (RADAR substituiu PESQUISAS + OUTRAS NOTÍCIAS — #1569;
 * USE MELHOR substituiu TUTORIAIS — #1568).
 */
export type Bucket = "lancamento" | "radar" | "use_melhor" | "video";

// #5995 — modos de falha do categorizador (medidos em 89 edições, 34% com movimentação):
//  1) lancamento → radar: 48% (34 casos) — domínio oficial, mas não produto/feature (marco, relatório, opinião, oferta promocional).
//  2) radar → use_melhor: 30% (21 casos) — tutorial em português não detectado ("Como <verbo>", "N prompts para...").
// Nenhuma alteração de comportamento neste commit; apenas registro das direções para o fix.

/**
 * Mapping Category → Bucket (#1629).
 * - `pesquisa` e `noticias` ambas vão pra `radar` (fundidas em #1569).
 * - `tutorial` vira `use_melhor` (#1568).
 * - `lancamento` e `video` mantêm nome.
 */
export function categoryToBucket(c: Category): Bucket {
  switch (c) {
    case "lancamento":
      return "lancamento";
    case "pesquisa":
    case "noticias":
      return "radar";
    case "tutorial":
      return "use_melhor";
    case "video":
      return "video";
  }
}

// ---------------------------------------------------------------------------
// Domínios e padrões que indicam LANÇAMENTO (anúncio oficial) — #566
// Derivados de scripts/lib/official-domains.ts (fonte única de verdade).
// Para adicionar empresa nova: editar official-domains.ts, não aqui.
// ---------------------------------------------------------------------------
const LANCAMENTO_DOMAINS = lancamentoDomains();
const LANCAMENTO_PATTERNS = lancamentoPatterns();

// #2176: mapa COMPLETO de fontes (todas, não só use_melhor) para o desempate
// path-mais-específico-vence quando dois sources compartilham o mesmo host.
// Fallback: lista vazia → cai no comportamento legado (matchesUseMelhorPrefix).
// #2197: usa resolveAllSourcePrefixMap (warn em throw E em retorno vazio);
// o warn vive em resolveAllSourcePrefixMap (use-melhor-sources.ts), não aqui.
const ALL_SOURCE_PREFIX_MAP: SourcePrefixEntry[] = resolveAllSourcePrefixMap();

// #1899 (Finding 5): USE_MELHOR_PREFIXES é derivável de ALL_SOURCE_PREFIX_MAP
// (filter useMelhor=true) — elimina o readFileSync duplo do mesmo CSV.
// Usado apenas no caminho de fallback (ALL_SOURCE_PREFIX_MAP vazio).
const USE_MELHOR_PREFIXES: string[] = ALL_SOURCE_PREFIX_MAP.length > 0
  ? ALL_SOURCE_PREFIX_MAP.filter((e) => e.useMelhor).map((e) => e.prefix)
  : (() => {
      try {
        return loadUseMelhorPrefixes();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Severidade: warn (igual ao caminho raiz em resolveAllSourcePrefixMap) —
        // fallback aninhado não é mais crítico que o caminho raiz (#2203).
        console.warn(`[categorize] #2176 FIX NÃO ATIVO: fallback loadUseMelhorPrefixes falhou (${msg}) — só inferência por conteúdo`);
        return [];
      }
    })();

// ---------------------------------------------------------------------------
// Domínios e padrões que indicam PESQUISA (papers, estudos, relatórios)
// ---------------------------------------------------------------------------

const PESQUISA_DOMAINS = new Set([
  // Preprints
  "arxiv.org",
  "biorxiv.org",
  "medrxiv.org",
  // Conferências / proceedings
  "openreview.net",
  "proceedings.neurips.cc",
  "proceedings.mlr.press",
  // Bibliotecas digitais
  "dl.acm.org",
  "ieeexplore.ieee.org",
  "papers.ssrn.com",
  "semanticscholar.org",
  // Revistas científicas
  "nature.com",
  "science.org",
  "pubmed.ncbi.nlm.nih.gov",
  // Labs de pesquisa
  "research.google",
]);

// ---------------------------------------------------------------------------
// Filtro arXiv — relevância editorial (#501)
// ---------------------------------------------------------------------------

/**
 * Termos relevantes para o tema da diar.ia.br (IA, ML, NLP).
 * Re-export de `scripts/lib/ai-relevance.ts` (#642) — `ARXIV_RELEVANT_TERMS`
 * mantido como alias deprecated pra compat com callers existentes.
 *
 * @deprecated Use `AI_RELEVANT_TERMS` de `scripts/lib/ai-relevance.ts`.
 */
export const ARXIV_RELEVANT_TERMS = AI_RELEVANT_TERMS;

/**
 * Retorna `true` se o artigo arXiv deve passar pelo pipeline editorial.
 * Para artigos não-arXiv, sempre retorna `true` (sem filtro).
 * Para artigos arXiv, exige ao menos 1 match de `AI_RELEVANT_TERMS`
 * no título ou resumo (#501, #642, #901).
 *
 * Importante: usamos `containsAITerms` em vez de `isArticleAIRelevant` porque
 * a versão #901 da `isArticleAIRelevant` faz bypass automático para artigos
 * em domínios 100%-IA (incluindo arxiv.org). Isso desativaria o filtro de
 * relevância pra arxiv (que é o oposto do que queremos: arxiv tem alto
 * volume off-topic em outras áreas, exatamente o cenário que motivou #501).
 */
export function isArxivRelevant(article: Article): boolean {
  if (!article.url?.includes("arxiv.org")) return true; // não é arXiv → passa
  // Avaliar SOMENTE título + summary, sem bypass de domínio.
  const text = `${article.title ?? ""} ${article.summary ?? ""}`;
  // import { containsAITerms } resolvido abaixo via re-export
  return containsAITerms(text);
}

const PESQUISA_PATTERNS: RegExp[] = [
  // arxiv (inclui /abs/ e /pdf/)
  /^arxiv\.org\//,
  // HuggingFace papers (não blog)
  /^huggingface\.co\/papers\//,
  // Meta AI research (papers)
  /^ai\.meta\.com\/research\//,
  // Google Research
  /^research\.google\//,
  // Perplexity Research (papers e estudos técnicos)
  /^research\.perplexity\.ai\//,
  // Anthropic research (papers, não news/blog)
  /^anthropic\.com\/research\//,
  // OpenAI research (não blog)
  /^openai\.com\/research\//,
  // #11338: blog de pesquisa de alinhamento/segurança da OpenAI (fonte
  // cadastrada como Pesquisa) — notas de pesquisa, não anúncio de produto.
  /^alignment\.openai\.com\//,
  // #5995 (05/10/2026): Apple Machine Learning Research — /research/ é a
  // listagem de papers do laboratório (no corpus, os 58 itens em /research/ estão em
  // RADAR). Sem o path aqui, um abstract que diz "choosing which positions"
  // caía em USE MELHOR via keyword de tutorial (caso real 261005, "Limits of
  // Confidence in Diffusion", movido pelo editor pra RADAR).
  /^machinelearning\.apple\.com\/research\//,
];

// ---------------------------------------------------------------------------
// Domínios de veículos jornalísticos — ignorar type_hint do source-researcher
// nesses domínios, pois qualquer conteúdo deles é cobertura (noticias), não
// o estudo/pesquisa em si (#356).
// ---------------------------------------------------------------------------
const NOTICIAS_DOMAINS = new Set([
  "cnnbrasil.com.br",
  "exame.com",
  "g1.globo.com",
  "tecnoblog.net",
  "canaltech.com.br",
  "startse.com",
  "mitsloanreview.com.br",
  "techcrunch.com",
  "theverge.com",
  "reuters.com",
  "wired.com",
  "venturebeat.com",
  "theregister.com",
  "zdnet.com",
  "arstechnica.com",
  "bloomberg.com",
  "ft.com",
  "wsj.com",
  "nytimes.com",
  "bbc.com",
  "folha.uol.com.br",
  "estadao.com.br",
  "infomoney.com.br",
  "computerworld.com",
  "infoq.com",
]);

// ---------------------------------------------------------------------------
// Business-deal override — artigos cujo domínio é oficial (ex: anthropic.com/news)
// mas cujo TÍTULO claramente descreve um acordo comercial / parceria /
// investimento devem ir para `noticias`, não `lancamento`. "Lançamento" é
// reservado a anúncio de produto/feature/versão nova.
// ---------------------------------------------------------------------------

const DEAL_PATTERNS: RegExp[] = [
  // Parceria/colaboração expandida
  /\b(expand(s|ed)?|expande[mr]?)\s+(the\s+)?(collaboration|partnership|deal|agreement|parceria|acordo|colabora[çc][ãa]o)/i,
  // Aquisições e fusões. `acquir(e|es|ed|ing)?` inclui o infinitivo solto
  // ("NVIDIA to Acquire Hugging Face", #7415) que o `acquir(es|ed|ing)?`
  // antigo deixava passar (o `\b` interno falha quando o sufixo não casa);
  // `adquir\w*` cobre a morfologia PT (adquire, adquiriu, adquirir, adquirida)
  // que o `adquir[ei]` antigo também deixava passar.
  /\b(acquir(e|es|ed|ing)?|acquisition of|adquir\w*|aquisi[çc][ãa]o|merger|fus[ãa]o)\b/i,
  // Investimento explícito com número (bilhões)
  /\b(\$|US\$|USD\s?)?\d+(\.\d+)?\s*(bilh[ãõ]es|billion|bn)\b[^.]{0,40}\b(deal|invest(ment)?|commit(ment|s)?|compromet|funding|rodada)/i,
  /\b(deal|invest(ment|s)?|commit(ment|s)?|rodada|funding)\b[^.]{0,40}\b(\$|US\$|USD\s?)?\d+(\.\d+)?\s*(bilh[ãõ]es|billion|bn)\b/i,
  // Rodadas em milhões — seed/série A/B/C/D, etc. (#164)
  /\b(raise[sd]?|raises|raised|levantou?|levanta[mr]?|capt(a|ou|am)?)\b[^.]{0,30}\b(\$|US\$|USD\s?|€|R\$\s?)?\d+(\.\d+)?\s*(M\b|million|millions?|milh[ãõ]es)\b/i,
  /\b(\$|US\$|USD\s?|€|R\$\s?)?\d+(\.\d+)?\s*(M\b|million|millions?|milh[ãõ]es)\b[^.]{0,30}\b(round|rodada|series\s+[A-Z]|s[ée]rie\s+[A-Z]|seed|funding)/i,
  // Valuation explícito (M ou B)
  /\b(valuation|val(uation)?\s+(of|de|atingiu)|hits?\s+\$?\d)\b[^.]{0,30}\b(\$|US\$)?\d+(\.\d+)?\s*(M\b|B\b|million|billion)\b/i,
  /\b(\$|US\$)?\d+(\.\d+)?\s*(M\b|B\b|million|billion)\s+valuation\b/i,
  // IPO e listagem
  /\b(IPO|oferta p[úu]blica|listagem na bolsa|goes? public|files? to go public)\b/i,
  // Contratos de compute/infra (ex: "5 gigawatts of new compute")
  /\b\d+\s*(gigawatt|megawatt|GW|MW)s?\b.*\bcompute\b/i,
  // Acordos genéricos gigantes
  /\b(strategic agreement|multi[- ]year (deal|agreement|contract)|acordo estrat[ée]gico)\b/i,
  // #5995 (achado ao vivo 260827): "X and Y Build an AI Factory" — parceria de
  // infraestrutura entre duas empresas nomeadas no título, não lançamento de
  // produto. Caso real: "NVIDIA and LG Group Build an AI Factory to Advance
  // Physical AI, Mobility and AI Infrastructure". Escopo estreito (exige "X
  // and Y" + verbo de construção + "AI Factory") pra não pegar o produto de
  // referência "NVIDIA AI Factory" quando citado sozinho, sem 2ª empresa.
  /\b\w+\s+and\s+\w+(\s+\w+)?\s+(build|builds|building)\b[^.\n]{0,60}\bAI\s+Factor(?:y|ies)\b/i,
  // #5995 (260828): "X's models/products Now Run on Y" — parceria de infra
  // cross-empresa anunciada como acordo, não lançamento de produto próprio.
  // Caso real: "Claude Meets Blackwell Ultra: Anthropic's Models Now Run on
  // NVIDIA GB300 in Azure" (blogs.nvidia.com).
  /\bnow\s+run(?:s)?\s+on\b/i,
];

/**
 * #898: Customer stories / case studies / parcerias com cliente.
 * Override → noticias (anteriormente classificadas como lancamento).
 *
 * Padrões cobertos (alta-confiança, baixo falso-positivo):
 *   - "How {company} uses {product}" / "How {company} delivered/built X"
 *   - Customer story headings
 *   - "{Brand} works with X / partners with Y / brings"
 *   - "{Brand} helps X" (Singular Bank helps bankers move fast with ChatGPT)
 *   - "Class of YYYY" (ChatGPT Futures: Class of 2026 — programa, não produto)
 *   - "Frontier enterprises" / "B2B Signals" / "Field Notes" — relatórios B2B
 */
const CUSTOMER_STORY_PATTERNS: RegExp[] = [
  // "How {entity} (uses|leverages|powered|delivered|built|works|achieves)"
  /\bhow\s+\w+(\s+\w+){0,3}\s+(uses?|leverag(es?|ed?)|powered?|delivered?|built|works?\s+with|achiev(es?|ed?)|earn(s|ed)?\s+smarter)\b/i,
  // "How {entity} delivers/scales X" — variante com objeto direto
  /\bhow\s+\w+(\s+\w+){0,3}\s+(delivers?|scales?|optimizes?|automates?)\b.{0,40}\b(at scale|workflow|business)\b/i,
  // "X helps Y move/grow/scale/work" — customer narrative
  // #5995 (achado 260610): objeto "developers" excluído — "helps developers
  // build/create/ship" é boilerplate de autodescrição de QUALQUER framework/
  // SDK/API ("Genkit ... designed to help developers build production-ready
  // ... applications"), não uma narrativa de cliente específico como
  // "Singular Bank helps bankers move fast". Caso real: "Announcing Genkit
  // Middleware: Intercept, extend, and harden your agentic apps" (título com
  // "Announcing" — sinal forte de lançamento) caía em `noticias` porque o
  // resumo continha "to help developers build", nada a ver com o subject
  // real do pattern (empresa cliente). Object genérico de audiência não
  // identifica um cliente — exclui só "developers"; "bankers"/"drivers"/
  // outros públicos específicos de um customer story real continuam batendo.
  //
  // #5995 (review PR #7331, achado 03/09): a 1ª versão só olhava a palavra
  // IMEDIATAMENTE após "helps" — "helps enterprise developers build" (ou
  // "helps developer productivity", singular) passava reto porque o token
  // logo depois de "helps" era "enterprise"/"developer", não "developers".
  // O lookahead agora varre até 3 palavras à frente por "developer(s)" em
  // QUALQUER posição do objeto (não só a primeira), e cobre singular/plural.
  /\b\w+\s+helps?\s+(?!(?:\w+\s+){0,3}developers?\b)\w+(\s+\w+){0,3}\s+(move|grow|scale|work|earn|build|automate|deliver)\b/i,
  // Programa de bolsa / aceleradora — "Class of YYYY"
  /\bclass\s+of\s+\d{4}\b/i,
  // "X uses Y/Z to Z" (Uber uses OpenAI to help people earn)
  /\b\w+\s+uses?\s+(openai|claude|chatgpt|gemini|copilot|anthropic)\b/i,
  // "Customer story", "customer stories", "case study", "case studies"
  /\bcustomer\s+(story|stories|spotlight)\b|\bcase\s+stud(y|ies)\b/i,
  // Relatórios B2B / signals
  /\bfrontier\s+enterprises?\b|\bb2b\s+signals?\b|\bfield\s+notes?\b/i,
  // "X collaborate(s) with Y" / "collaboration with Y"
  /\b(collaborat(es?|ed|ion)|partners?|partnership|brings?)\s+with\s+\w+/i,
  // "X and Y collaborate/partner/announce" — parceria explícita no título
  // Ex: "OpenAI and PwC collaborate", "Anthropic and Apple partner"
  /\b\w+\s+and\s+\w+\s+(collaborat(es?|ed?)|partners?|jointly|announce[ds]?)\b/i,
  // "X + Y" pattern em título oficial — quase sempre parceria
  // Ex: "Flow Music and Believe bring next-gen tools"
  /\b(\w+\s+and\s+\w+\s+bring|jointly\s+(announce|launch|introduce))\b/i,
  // #1321: "X integra Y em workflows/produtos" — integração com SaaS/empresa
  // Ex: "Databricks adota GPT-5.5 em workflows empresariais" (caso 260518)
  /\b(integra(m|r|mos)?|adota(m|r|mos)?|incorpora(m|r|mos)?|integrate[sd]?|adopt[sed]?|incorporate[sd]?)\s+.{0,40}\bem\s+(workflow|produto|sistema|plataforma|stack)/i,
  /\b(integrates?|adopts?|incorporates?)\s+.{0,40}\bin(to)?\s+(workflow|product|platform|system|stack)/i,
  // #5995 (260828): "Working with {entidade} on {tema}" — parceria/programa
  // com organização externa, não lançamento de produto. Caso real: "Working
  // with the American Psychological Association on youth mental health and
  // AI" (openai.com/index).
  /\bworking\s+with\s+\w+(\s+\w+){0,4}\s+on\b/i,
];

/**
 * #898: Updates incrementais / changelogs / melhorias em produto existente.
 * Domínio oficial mas título claramente aponta pra update, não lançamento novo.
 * Override → noticias (#318).
 */
const UPDATE_PATTERNS: RegExp[] = [
  // "An update on...", "Update: X", "atualização de/do/da"
  /\b(an\s+update\s+on|update\s*[:\-]\s|atualiza[çc][ãa]o\s+(de|do|da|sobre))\b/i,
  // "Improvements to X", "Improving X"
  /\b(improvements?\s+to|improving\b|melhor(i)?as?\s+(d[oae]|n[ao])\b)/i,
  // "X now supports Y / X agora inclui Y"
  /\bnow\s+(supports?|includes?|available|works?)\b|\bagora\s+(suporta|inclui|disponí?vel)\b/i,
  // Release notes / changelog / patch notes
  /\b(release\s+notes?|changelog|patch\s+notes?|notas\s+de\s+vers[ãa]o)\b/i,
  // "Our commitment to X", "Our approach to X" — posicionamento editorial sem produto
  /\bour\s+(commitment|approach|policy|stance|plans?)\s+to\b/i,
  // "Election safeguards", "safety update", "policy update"
  /\b(safety|security|election)\s+(safeguards?|update[sd]?|report)\b/i,
  // #1544: "election" near "safeguards" with words between (caso 260528:
  // "Election information and safeguards in 2026" — "election" + "safeguards"
  // separated by up to 5 words, not just adjacent)
  /\belection\b.{0,40}\bsafeguards?\b/i,
  // Posts de aniversário: "AI Max Turns 1", "3 years of X" (#486)
  /\b(turns?\s+\d+|\d+\s+(years?|anos?)\s+of\b)/i,
  // Expansão incremental: "expansion to more X" (#486)
  /\bexpansion\s+to\s+(more|new)\b/i,
  // #1544: "goes (fully)? local/offline/on-device" — update de funcionalidade
  // Caso 260528: "Reachy Mini goes fully local" (HF blog, not a new product)
  /\bgoes?\s+(fully\s+)?(local|offline|on[- ]device|open[- ]source)\b/i,
  // #1544: concept/vision/infrastructure posts — blog posts about concepts,
  // not actual product launches. Caso 260528: "AI Factories: The New
  // Infrastructure of Intelligence" (Nvidia blog about a concept, not a product)
  /\b(infrastructure|arquitetura|architecture)\s+of\s+(intelligence|AI|IA)\b/i,
  /\bnew\s+(era|paradigm|model)\s+of\s+(intelligence|computing|AI)\b/i,
  // #4351: post de acompanhamento sobre PREÇO/EFICIÊNCIA de um modelo JÁ
  // LANÇADO — não anúncio de lançamento. Casos reais 260731 (GPT-5.6, GA
  // 3 semanas antes): "Advancing the price-performance frontier with GPT-5.6"
  // (corte de preço) e "How GPT-5.6 fuses frontier intelligence with frontier
  // efficiency" (post de eficiência técnica). Ambos usam o framing de
  // marketing "frontier" (intelligence/efficiency/price-performance) pra
  // descrever uma CARACTERÍSTICA do modelo, não pra anunciá-lo. Conservador:
  // exige "price-performance frontier" (frase específica) OU "frontier
  // intelligence" + "frontier efficiency" co-ocorrendo — não bloqueia "the
  // frontier of AI" isolado (comum em copy de lançamento real).
  /\bprice[- ]performance\s+frontier\b|\bfrontier\s+intelligence\b[^.\n]{0,60}\bfrontier\s+efficiency\b|\bfrontier\s+efficiency\b[^.\n]{0,60}\bfrontier\s+intelligence\b/i,
  // #5995 (260828): "X: Major Updates" — changelog-style, não lançamento
  // novo. Caso real: "🤗 Kernels: Major Updates" (huggingface.co/blog).
  /\bmajor\s+updates?\b/i,
];

export function isUpdate(article: Article): boolean {
  const hay = `${article.title ?? ""}\n${article.summary ?? ""}`;
  return UPDATE_PATTERNS.some((p) => p.test(hay));
}

/**
 * #9882: "X now available on/for <plataforma>" / "X now works with <app>" no
 * TÍTULO de post em domínio oficial = produto chegando a uma superfície nova
 * de usuário final → LANÇAMENTO, não update incremental. Exceção estreita ao
 * padrão `now (available|works)` de UPDATE_PATTERNS, derivada só dos
 * movimentos reais do editor (radar → lancamento) e limitada pelos
 * contra-exemplos do corpus (eval de replay, `analyze-bucket-overrides.ts
 * --replay --all`, 08/10/2026):
 *   - movidos pelo editor pra LANÇAMENTOS: "The Gemini app is now available
 *     for Windows" (260911), "Perplexity Portable Computer Is Now Available on
 *     Windows, Powered by NVIDIA RTX" (260915), "Claude now works with Google
 *     Docs, Sheets, and Slides" (261008);
 *   - mantidos em RADAR (limite): "OpenAI frontier models and Codex are now
 *     available on AWS" (260603), "Daybreak models are now available on AWS"
 *     (260813) — distribuição em nuvem de parceiro, excluída por
 *     CLOUD_DISTRIBUTION_RE; "Claude for Government is now generally
 *     available" (261002) — GA, não casa "now available on|for".
 * Só o título conta — "now available" no summary é ruído comum.
 *
 * #9944: o complemento livre era amplo demais — relatório "now available for
 * download", "Release notes: X now works with Y", "now available for Brazil"
 * viravam LANÇAMENTOS. Exclusões (o sujeito/complemento não é produto chegando
 * a uma superfície de usuário):
 *   - complemento começando por "download" (documento baixável);
 *   - complemento geográfico (país/região — expansão, ver
 *     `startsWithGeoComplement`);
 *   - SUJEITO (trecho antes de "now available|works") com substantivo de
 *     documento/changelog (report, release notes, blueprint, whitepaper,
 *     playbook, e-book) — ou "study"/"survey" como núcleo do sujeito.
 * #9948: as exclusões de documento valem só para o SUJEITO, nunca para o
 * complemento — "Copilot now works with Power BI reports" e "NotebookLM now
 * available for Workspace survey forms" são produto chegando a superfície
 * nova. "study"/"survey" só contam como núcleo do sujeito (última palavra
 * antes de "is/are now"): "ChatGPT study mode now available on Android" é
 * produto ("study" modifica "mode"); "Our new study is now available on…" não.
 * O caller (`categorizeWithRule`) ainda exige !isReport/!isExplainerByTitle/
 * !isLikelyNewsNotLaunch antes do return, então as checagens de relatório/
 * explainer/notícia continuam valendo para esse caminho.
 */
const NEW_PLATFORM_AVAILABILITY_TITLE_RE = /\bnow\s+(?:available\s+(?:on|for)|works\s+(?:with|in))\b/i;
const CLOUD_DISTRIBUTION_RE =
  /\b(aws|amazon|bedrock|sagemaker|azure|foundry|google\s+cloud|vertex|gcp|oracle|snowflake|databricks)\b/i;
const DOWNLOAD_COMPLEMENT_RE = /^\s*(?:free\s+)?download\b/i;
const DOCUMENT_SUBJECT_RE =
  /\b(?:reports?|release\s+notes?|changelog|blueprint|white\s*papers?|playbook|e-?book|relat[óo]rio|notas\s+de\s+vers[ãa]o)\b/i;
// #9948: "study"/"survey" são modificadores comuns de nome de produto ("study
// mode", "survey forms") — só excluem quando são o NÚCLEO do sujeito.
const DOCUMENT_HEAD_NOUN_RE = /\b(?:study|studies|survey|surveys)\s*(?:(?:is|are)\s*)?$/i;

export function isNewPlatformAvailabilityTitle(article: Article): boolean {
  const title = article.title ?? "";
  const m = NEW_PLATFORM_AVAILABILITY_TITLE_RE.exec(title);
  if (!m) return false;
  const subject = title.slice(0, m.index);
  if (CLOUD_DISTRIBUTION_RE.test(title) || DOCUMENT_SUBJECT_RE.test(subject) || DOCUMENT_HEAD_NOUN_RE.test(subject)) {
    return false;
  }
  const complement = title.slice(m.index + m[0].length);
  return !DOWNLOAD_COMPLEMENT_RE.test(complement) && !startsWithGeoComplement(complement);
}

/**
 * Títulos de pesquisa publicados em domínio oficial de empresa.
 * Ocorre quando um lab posta um paper no próprio blog (ex: openai.com/blog/toward-a-theory-of-mind).
 * Reclassificar como pesquisa, não lançamento (#486).
 */
const RESEARCH_IN_LAUNCH_DOMAIN =
  /\b(researching|toward\s+a|path\s+to(ward)?|exploring|a\s+study\s+on)\b/i;

// #1544: Technical methodology/technique posts on official blogs → pesquisa.
// Caso 260528: "Delta Weight Sync in TRL" (HF blog about a training technique).
const TECHNIQUE_IN_LAUNCH_DOMAIN =
  /\b(sync(hroniz\w+)?|weight\s+sync|delta\s+weight|training\s+(technique|method|recipe)|quantiz(ation|ing)|distill(ation|ing)|speculative\s+decoding|inference\s+(optim|trick|technique))\b/i;

/**
 * Domínios que são predominantemente tutoriais / case studies, mesmo quando
 * publicados em domínio oficial de empresa. Override → tutorial (#318).
 */
const TUTORIAL_DOMAIN_EXTRA_PATTERNS: RegExp[] = [
  // AWS ML Blog — historicamente tutoriais e case studies, não anúncios de produto
  /^aws\.amazon\.com\/blogs?\/(machine-learning|ai|compute|big-data)\//,
  // Google Developers blog (distinto de blog.google que é anúncio)
  /^developers\.googleblog\.com\//,
  // blog.google com slug imperativo (how-to, guide, tips etc.) — tutorial, não anúncio (#486)
  /^blog\.google\/.*\b(adapt|how-to|get-started|tips|guide|learn|discover)\b/i,
];

export function isTutorialByDomainExtra(url: string): boolean {
  const { full } = hostAndPath(url);
  return TUTORIAL_DOMAIN_EXTRA_PATTERNS.some((p) => p.test(full));
}

/**
 * Padrões de título/summary que indicam tutorial mesmo em domínio oficial (#318).
 *
 * #2309 item 3: branch `how\s+\w+\s+(used?|leverag...)` tightened to require
 * >=2 consecutive capitalized words before the verb, matching the same company-name
 * shape as `isMarketingCaseStudy`. Previously `\w+` matched a 1-word company name
 * like "Reddit" → "How Reddit used X" was classified as tutorial while
 * `isMarketingCaseStudy` (which needs 2 caps) did NOT fire → case study reached
 * tutorial. Fix: `[A-Z]\w{2,}(?:\s+[A-Z]\w+)+` requires ≥2 capitalized words,
 * so single-word company names no longer match this branch. These items now fall
 * through to noticias/RADAR (correct). Genuine how-to tutorials are captured by
 * `isTutorialByKeyword` (TUTORIAL_KEYWORDS_RE) before reaching this path.
 *
 * #5995 (achado ao vivo 260827, modo de falha 2 — radar→use_melhor): anúncio
 * de curso/capacitação em domínio oficial ou de terceiro não batia nenhum
 * padrão existente. Casos reais: "New OpenAI Academy courses for the next
 * era of work" (openai.com, domínio oficial) e "...Google, Sebrae, Itaú e
 * Tera oferecem capacitação gratuita para empreendedores" (veículo de
 * notícia cobrindo o programa de treinamento). `academy\s+courses?` e
 * `capacita[çc][ãa]o\s+gratuita` são específicos o bastante pra não pegar
 * cobertura genérica sobre "a academia de IA está crescendo" ou similar.
 */
// #5995 (review PR #7473): fragmento de curso/capacitação extraído pra fonte
// única, reusado abaixo por TUTORIAL_TITLE_EXTRA_RE e por
// EDUCATIONAL_COURSE_TITLE_RE (precedência sobre type_hint) — antes os 2
// padrões viviam duplicados byte-a-byte entre os dois regex, exatamente a
// classe de drift que causou o bug original desta issue (sinal adicionado
// num lugar sem precedência espelhada no outro).
const EDUCATIONAL_COURSE_TITLE_FRAGMENT = "academy\\s+courses?|capacita[çc][ãa]o\\s+gratuita";

const TUTORIAL_TITLE_EXTRA_RE = new RegExp(
  `\\b(migrat(ing|ion)\\b|case\\s+stud(y|ies)\\b|build\\s+and\\s+deploy\\b|step[- ]by[- ]step\\b|guia\\s+(pr[áa]tico|completo|passo)\\b|${EDUCATIONAL_COURSE_TITLE_FRAGMENT})\\b`,
  "i",
);

/**
 * #11119/#11116: o ramo "How <Empresa Composta> used/leverages/powered X"
 * (#2309 item 3, comentário acima) vivia DENTRO de `TUTORIAL_TITLE_EXTRA_RE`,
 * que tem flag `i` — e com `i` o `[A-Z]` casa minúscula também, então a
 * exigência de ≥2 palavras CAPITALIZADAS nunca valeu: qualquer "how <palavra>
 * <palavra> ... used" casava, inclusive no summary. Casos reais cortados ou
 * movidos pelo editor de USE MELHOR:
 *   - "How one hacker used AI agents and a few thousand dollars to break into
 *     scores of sites" (rappler.com, 261022) — USE MELHOR → RADAR;
 *   - summary "ideas for how this money might actually be used" de
 *     "Anthropic says it's committing 5% of its shares to a 'public benefit
 *     fund'" (techcrunch.com, 261020) — notícia corporativa cortada de USE
 *     MELHOR.
 * Regex próprio, SEM `i`: só "How"/"how" e o verbo toleram caixa variável; os
 * nomes precisam começar com maiúscula de verdade.
 *
 * #11218: manchete em Title Case ("How One Hacker Used AI Agents…", a mesma
 * história do rappler.com na grafia comum de veículo em inglês) capitaliza
 * toda palavra, então ali a maiúscula não indica nome próprio. O sinal de
 * Title Case usado é o próprio VERBO: em sentence case ele vem minúsculo
 * ("How Mercado Libre used Gemini"), em Title Case vem maiúsculo ("…Used…").
 * Por isso o verbo é exigido em minúscula. Um guard por proporção de palavras
 * capitalizadas (`isTitleCase`) não serve aqui: em título curto os próprios
 * nomes que a regex exige já passam do limite de 60% e o sentence case
 * legítimo ("How Mercado Libre used Gemini") seria descartado (review do PR
 * #11230). Custo aceito: entidade real em manchete Title Case ("How Mercado
 * Libre Used Gemini") não casa — indistinguível do caso do rappler.
 * Título e summary passam pela mesma regex (summary que repete o título em
 * Title Case não reabre o falso positivo), testados à parte — concatenar
 * deixava `\s+` atravessar o `\n` entre os dois.
 */
const HOW_NAMED_ENTITY_USED_RE =
  /\b[Hh]ow\s+[A-Z]\w{2,}(?:\s+[A-Z]\w+)+\s+(?:used?|leverag(?:es?|ed?)|powered?)\b/;

function hasHowNamedEntityUsed(article: Article): boolean {
  return (
    HOW_NAMED_ENTITY_USED_RE.test(article.title ?? "") ||
    HOW_NAMED_ENTITY_USED_RE.test(article.summary ?? "")
  );
}

function isTutorialByTitleExtra(article: Article): boolean {
  const hay = `${article.title ?? ""}\n${article.summary ?? ""}`;
  return TUTORIAL_TITLE_EXTRA_RE.test(hay) || hasHowNamedEntityUsed(article);
}

/**
 * #5995 (PR #7331, pergunta editorial resolvida — ver `isNewsNotTutorial`):
 * subconjunto de `TUTORIAL_TITLE_EXTRA_RE` restrito aos 2 sinais de
 * curso/capacitação ("academy courses", "capacitação gratuita") — os únicos
 * casos reais medidos em que o `type_hint` do agent pesquisador ("noticia")
 * discordou do editor, que corrigiu pra tutorial. Deliberadamente NÃO inclui
 * "case study"/"how X used Y"/"build and deploy"/"step-by-step": esses
 * padrões colidem com `isMarketingCaseStudy` (customer story real deve
 * continuar `noticias`, mesmo com type_hint ausente) e não têm caso real
 * medido de `type_hint=noticia` divergindo — promovê-los sem 2º caso
 * confirmando arriscaria overfit (mesma disciplina anti-overfit do #6556/
 * #7331). "guia prático/completo/passo" não precisa entrar aqui: já vive em
 * `TUTORIAL_KEYWORDS_RE` (isTutorialByKeyword), que já tem essa precedência
 * sobre type_hint desde antes desta issue. Compartilha
 * `EDUCATIONAL_COURSE_TITLE_FRAGMENT` com `TUTORIAL_TITLE_EXTRA_RE` (fonte
 * única — ver comentário lá).
 */
const EDUCATIONAL_COURSE_TITLE_RE = new RegExp(`\\b(${EDUCATIONAL_COURSE_TITLE_FRAGMENT})\\b`, "i");

function isEducationalCourseByTitle(article: Article): boolean {
  const hay = `${article.title ?? ""}\n${article.summary ?? ""}`;
  return EDUCATIONAL_COURSE_TITLE_RE.test(hay);
}

/**
 * #1754: página de curso/formação/treinamento — sinal de ALTA confiança de que o
 * link É a página do curso (matrícula/conteúdo), não cobertura jornalística sobre
 * um curso. Vence o `type_hint` do agent: o Haiku às vezes lê uma landing de
 * formação e rotula "noticia" (caso 260603: hub.asimov.academy/formacao/... caiu
 * em RADAR em vez de USE MELHOR). Sinais:
 *   - host termina em `.academy` (plataformas de curso, ex: hub.asimov.academy)
 *   - path com /formação|curso(s)|course(s)|bootcamp|trilha/
 * Conservador de propósito: notícia SOBRE curso ("Empresa X lança formação")
 * mora em domínio jornalístico SEM esses paths → não é capturada. "learn" foi
 * deixado de fora (review #1773): casava /research/learn, /docs/learn de vendors
 * (huggingface.co/learn legítimo já é coberto por TUTORIAL_PATTERNS).
 */
export function isCoursePage(url: string): boolean {
  const { host, full } = hostAndPath(url);
  if (host.endsWith(".academy")) return true;
  return /\/(forma[çc][ãa]o|cursos?|courses?|bootcamp|trilha)(\/|$)/i.test(full);
}

/**
 * Anúncios de programa / bolsa / iniciativa não-produto. Cobrem blogs
 * oficiais que falam de scholarships, fellowships, grants, etc.
 *
 * #1321: adiciona accelerator/acelerador, estudo de caso PT, partnership
 * standalone (sem "expands"), program standalone.
 */
const NON_PRODUCT_ANNOUNCEMENT_PATTERNS: RegExp[] = [
  /\b(announc(ing|es|ed)|launches?)\s+.{0,40}\b(scholar(s|ship)?|fellowship|grant(s)?|bolsa(s)?|program(a)?|residenc(y|ia)|competi[çc][ãa]o)\b/i,
  /\b(apple|google|meta|microsoft|openai|anthropic)\s+scholars?\b/i,
  /\b(research|compute)\s+grants?\b/i,
  // #1321: acelerador/accelerator standalone — caso 260518 (programa Databricks)
  /\b(accelerator|acelerador(a|es)?|incubadora|incubator)\b/i,
  // #1321: programa de IA / programa de pesquisa — não produto
  /\bprograma\s+de\s+(ia|inteligência\s+artificial|pesquisa|treinamento|desenvolvimento)\b/i,
  /\bai\s+program(me)?\b/i,
  // #1321: estudo de caso PT
  /\bestudos?\s+de\s+caso\b/i,
  // #5995 (achado 260728): aliança/coalizão multi-empresa — o "produto" é a
  // aliança em si (governança/padrão compartilhado), não uma ferramenta da
  // empresa que publica. Casos reais, MESMO tema, 2 artigos da mesma edição:
  // "NVIDIA launches 'Open Secure AI Alliance' initiative to improve cyber
  // defense" (tem "launches", verbo de lançamento forte, e mesmo assim não é
  // lançamento de produto) e "Industry Leaders Unite in Open Secure AI
  // Alliance for AI Safety and Security".
  //
  // #5995 (review PR #7331, achado 03/09): a 1ª versão era
  // `/\b(alliance|coalition)\b/i` — casava a palavra solta em QUALQUER
  // posição, inclusive dentro de frase comum ("built in alliance with
  // enterprise partners"). O review reproduziu a regressão: "Introducing
  // GPT-6" com esse texto no summary virava `noticias`. Os 2 casos reais só
  // têm "Alliance" como NOME PRÓPRIO capitalizado ("Open Secure AI
  // Alliance") — nunca solto. Fix: exige uma palavra capitalizada
  // imediatamente antes de "Alliance"/"Coalition" (sinal de nome composto de
  // organização). Regex SEM `/i` de propósito — sob `/i` o JS trata `[A-Z]`
  // como case-insensitive também, o que anularia a checagem de maiúscula
  // (mesma armadilha documentada em `TUTORIAL_TITLE_EXTRA_RE` acima).
  // "alliance"/"coalition" minúsculos (uso comum, não nome próprio) não
  // disparam mais.
  /\b[A-Z]\w*\s+(Alliance|Coalition)\b/,
];

function isNonProductAnnouncement(article: Article): boolean {
  const hay = `${article.title ?? ""}\n${article.summary ?? ""}`;
  return NON_PRODUCT_ANNOUNCEMENT_PATTERNS.some((p) => p.test(hay));
}

function isBusinessDeal(article: Article): boolean {
  const hay = `${article.title ?? ""}\n${article.summary ?? ""}`;
  return DEAL_PATTERNS.some((p) => p.test(hay));
}

/**
 * #898: predicate pra customer story / case study / programa / parceria.
 * Aplicado apenas em domínio oficial (LANCAMENTO_DOMAINS / LANCAMENTO_PATTERNS)
 * pra reclassificar pra `noticias`. Não toca conteúdo de jornalismo.
 */
export function isCustomerStory(article: Article): boolean {
  const hay = `${article.title ?? ""}\n${article.summary ?? ""}`;
  return CUSTOMER_STORY_PATTERNS.some((p) => p.test(hay));
}

/**
 * #898: paths em domínio oficial que sinalizam claramente NÃO-lançamento
 * (customer stories, programs, marketing, ads, field notes). Match em
 * `host+pathname` (ex: "openai.com/customers/foo").
 *
 * Mantido conservador — paths reservados pra anúncios de produto (`/blog/`,
 * `/news/`, `/index/`, `/research/`) NÃO entram aqui.
 */
const NON_LAUNCH_PATH_PATTERNS: RegExp[] = [
  /\/customers?\//i,
  /\/customer-stor(y|ies)\//i,
  /\/case-stud(y|ies)\//i,
  /\/futures?\//i, // openai.com/futures (programa, não produto)
  /\/scholars?\//i,
  /\/fellowship\//i,
  /\/grants?\//i,
  /\/b2b-signals?\//i,
  /\/field-notes?\//i,
  /\/ads?\//i, // marketing/ads dashboards/announcements
  /\/marketing\//i,
  /\/safety-report\//i, // já filtrado no openai pattern, redundante mas defensive
  /\/transparency\//i,
  /\/on-the-issues\//i, // #1096 — Microsoft analysis blog (essays, não lançamentos)
  /\/threat-intelligence\//i, // #1096 — Google GTIG reports (Cloud blog) são notícias
  /\/threat-intelligence-group-report\//i, // #1096 — blog.google GTIG report path
];

export function isNonLaunchPath(url: string): boolean {
  const { full } = hostAndPath(url);
  if (!full) return false;
  return NON_LAUNCH_PATH_PATTERNS.some((p) => p.test(full));
}

/**
 * #1096: detecta "release de relatório" — posts editoriais em sites de
 * fornecedor que NÃO anunciam produto/feature, e sim divulgam um relatório
 * ou análise de mercado.
 *
 * Exemplos da 260512 (falsos positivos como LANÇAMENTO antes do fix):
 *   - "Read our new report on AI-powered threats and our latest defenses"
 *     (blog.google/.../google-threat-intelligence-group-report/)
 *   - "The state of global AI diffusion in 2026"
 *     (blogs.microsoft.com/on-the-issues/.../)
 *
 * Sinais detectados no título (case-insensitive):
 *   - "Read our new report" / "Read our latest" / "Our X report"
 *   - "The state of X" (snapshot/análise de mercado)
 *   - "Annual report" / "Q1/Q2/Q3/Q4 X" / "H1/H2 X"
 *   - "Inside the X report" / "Behind the X"
 *   - "Insights from X" / "Lessons from X"
 *
 * Não dispara em títulos que combinam "release/launch" com "report" (ex:
 * "Launching our Threat Defense Suite alongside the GTIG report") porque
 * são genuinamente lançamentos.
 */
const REPORT_TITLE_PATTERNS: RegExp[] = [
  /\b(read|see)\s+our\s+(new\s+|latest\s+)?report\b/i,
  /\bour\s+\w+\s+report\b/i,
  /\bthe\s+state\s+of\s+\w/i,
  /\bannual\s+report\b/i,
  /\b(Q[1-4]|H[12])\s+\d{4}\b/,
  /\binside\s+(the|our)\s+\w+\s+report\b/i,
  /\b(insights|lessons|takeaways)\s+from\s+\w/i,
  /\bo\s+estado\s+de\s+\w/i, // pt: "O estado de IA em 2026"
  /\brelat[óo]rio\s+(anual|trimestral|de\s+ano)/i,
];

// #1765: relatório/pesquisa sinalizado no SUMMARY (não só no título). Caso real
// 260603: openai.com/index/codex-for-knowledge-work tem título product-y
// ("Codex is becoming a productivity tool for everyone") mas o summary diz
// "The Next Era of Knowledge Work report explores how...". Alta confiança:
// substantivo de relatório seguido de verbo de relatório. FP é improvável
// (lançamento que diz "report explores" é raro), e o guard de launch-verb +
// o short-circuit type_hint==='lancamento' no categorize protegem mais ainda.
// O substantivo de relatório e o verbo podem ter um qualificador curto entre
// eles ("relatório anual da OpenAI mostra", "report from X finds") — permite
// até 30 chars SEM ponto/quebra (mesma frase), o que evita casar através de
// fronteiras de sentença e mantém o sinal de alta confiança.
const SUMMARY_REPORT_PATTERN =
  /\b(report|study|índice|relat[óo]rio|pesquisa|survey|whitepaper)\b[^.\n]{0,30}\b(explores?|finds?|shows?|reveals?|examines?|details?|analyzes?|highlights?|explora|mostra|revela|aponta|detalha|analisa|conclui|indica)\b/i;

export function isReport(article: Article): boolean {
  const title = article.title ?? "";
  const summary = article.summary ?? "";
  const hay = `${title}\n${summary}`;
  // Skip se claramente também é launch (ex: "Launching X alongside our report")
  if (/\b(launching|launches?|announcing|unveils?|lan[çc]a)\b.{0,40}\breport\b/i.test(hay)) {
    return false;
  }
  if (REPORT_TITLE_PATTERNS.some((p) => p.test(title))) return true;
  // #1765: relatório sinalizado no summary mesmo com título product-y. MAS não
  // demove se o TÍTULO tem verbo de lançamento — "Introducing X" + summary que
  // menciona "report shows" é lançamento, não relatório (o título é o sinal mais
  // forte). Sem isso, o guard de launch-verb (acima) deixava passar verbos fora
  // da sua lista (ex: "Introducing"), gerando falso-positivo (review #1769).
  return !hasLaunchVerb(article) && SUMMARY_REPORT_PATTERN.test(summary);
}

/**
 * #898: verbos PT/EN de anúncio de produto. Requeridos no título quando o
 * domínio é oficial — sem isso, "lançamento" puxa pra `noticias` por
 * default (cobertura de imprensa, blog técnico, posicionamento editorial,
 * etc. não anuncia produto).
 *
 * Mantido permissivo pra evitar falso-negativo em formatos novos:
 * "Introducing X", "Meet X", "Say hello to X" todos contam.
 *
 * #3366: `introduce` (infinitivo) adicionado — cobre a forma "we're excited
 * to introduce X" (vs. "introducing X"/"introduces X", já cobertas). Caso
 * real 260713: "We're excited to introduce LiteRT.js, the newest member of
 * the LiteRT family!" (developers.googleblog.com) não batia nenhuma das
 * duas formas existentes.
 */
const LAUNCH_VERB_PATTERN =
  /\b(introducing|introduces|introduce|launch(es|ing)?|launches?|now\s+available|unveils?|releas(e|es|ing)|announc(es|ing|ed)|meet\s+\w+|say\s+hello\s+to\b|presents?|reveals?|debuts?|disponibiliza|lan[çc]a(mos|m|r)?|apresenta(mos|m|r)?|revela(mos|m|r)?|chega(m)?\s+(o|a|os|as)\s+novo|chegou\s+o\s+novo)\b/i;

/**
 * Detecta se o título/summary tem verbo de anúncio explícito ("lança",
 * "apresenta", "revela", "disponibiliza", "anuncia", "introducing", "unveils",
 * etc.).
 *
 * **AVISO — NÃO usar como gate de classificação de lançamento.** Muitos
 * lançamentos legítimos têm headlines product-name-only ("Gemini 2.0 Flash",
 * "Claude 4 Sonnet", "Claude for Creative Work") que NÃO contêm verbo de
 * anúncio mas são lançamentos reais. Gating por este helper geraria
 * falso-negativo agressivo. Este helper só serve como sinal *informativo* —
 * ex: input pro scorer dar weight extra, ou em combinação com outros checks.
 *
 * Para gating real de "é lançamento", usar combinação de:
 *   isOfficialLaunchDomain(url) + !isCustomerStory(...) + !isNonLaunchPath(url)
 *   + !isDeal(...) + !isUpdate(...)
 * (ver lógica em `categorize()` neste mesmo arquivo.)
 */
export function hasLaunchVerb(article: Article): boolean {
  const hay = `${article.title ?? ""}\n${article.summary ?? ""}`;
  return LAUNCH_VERB_PATTERN.test(hay);
}

/**
 * #5995 (decisão do editor de 05/12/2026): sinal POSITIVO de produto/recurso
 * novo disponível para o leitor. Gate do default do bloco de LANÇAMENTO em
 * `categorizeWithRule`: post de domínio oficial que chegou até o fim do bloco
 * sem nenhum destes sinais vai para RADAR (`lancamento-no-product-signal`)
 * em vez de cair em LANÇAMENTO por exclusão.
 *
 * Gabarito cego `bucket-tiebreaker-8211` (40 itens, 05/12): as 5 discordâncias
 * lancamento→radar vinham todas do antigo `lancamento-default` — parceria
 * (Flo Health), infraestrutura (NVIDIA AI Cloud), resultado de pesquisa
 * (OpenAI matemática), comunidade (OpenEnv) e conteúdo de evento (Ads
 * Decoded). Nenhum era produto novo para o leitor usar.
 *
 * Diferente de `hasLaunchVerb` (permissivo de propósito, ver o AVISO lá):
 *  - "meet X"/"say hello to X" só contam no INÍCIO do título — no meio,
 *    "to Meet Global AI Compute Demand" (NVIDIA AI Cloud) casava como anúncio;
 *  - "announces"/"presents"/"reveals" não contam: anunciam parceria,
 *    resultado, evento ("Google Health announces new partnership").
 *
 * O caso que o AVISO de `hasLaunchVerb` protege (título só com nome de
 * produto, "Gemini 2.0", "Claude 4 Sonnet", "Claude for Creative Work")
 * continua passando por `hasProductNameTitle`.
 */
const PRODUCT_AVAILABILITY_VERB_RE =
  /\b(introduc(?:ing|es|ed|e)|launch(?:es|ed|ing)?|(?:generally\s+)?available\s+(?:today|now|to|in|on|for)|now\s+(?:generally\s+)?available|general[ -]availability|in\s+(?:public\s+)?(?:beta|preview)|rolling\s+out|rolls?\s+out|unveil(?:s|ed|ing)?|releas(?:e|es|ed|ing)|debut(?:s|ed|ing)?|open[- ]sourc(?:ed|ing)|open[- ]weights?|coming\s+to|pre-?orders?|lan[çc]a(?:mos|m|r|do|da)?|disponibiliza(?:mos|m|r|do|da)?|dispon[íi]ve(?:l|is)|chega(?:m)?\s+(?:o|a|os|as)\s+nov[oa]s?|chegou\s+(?:o|a)\s+nov[oa])\b/i;

/**
 * Título que fala com o leitor sobre algo que ele pode usar: saudação de
 * produto ("Meet X", "Welcome X", "Say hello to X"), imperativo de uso no
 * início ("Try X", "Build ... with X", "Create ...") ou "now"/"can now"
 * ("Code Review is now generally available", "Producers can now ...").
 * Gerúndio ("Sharing AI progress ...") não é imperativo e não casa.
 * "Announces" e "ganha"/"gets new" contam no TÍTULO ("NVIDIA Announces
 * Jetson Spark", "Asset Studio ganha capacidades multimodais"); no resumo,
 * "announces" anuncia parceria tanto quanto produto e fica de fora.
 */
const PRODUCT_READER_TITLE_RE =
  /^\s*(meet|welcome|say\s+hello\s+to|try|build|create|transform|explore|get|run|use|pay|connect|securely|organize|generate|start|discover|turn|edit|write|ask|conhe[çc]a|experimente|crie)\b|\bnow\b|\banyone\s+can\b|\bannounc(?:es|ing|ed)\b|\bganha(?:m)?\b|\bgets?\s+new\b/i;

const NEW_PRODUCT_FEATURE_RE =
  /\bnew(?:est)?\b[^.]{0,60}?\b(features?|models?|tools?|apps?|capabilit(?:y|ies)|api|agents?|integrations?|extensions?|plugins?|chips?|tpus?|gpus?|devices?|ways\s+to)\b|\bnov[oa]s?\b[^.]{0,60}?\b(recursos?|features?|capacidades?|fun[çc](?:ão|ões|ao|oes)|modelos?|ferramentas?|apps?|aplicativos?)\b/i;

/**
 * Título que nomeia um produto: com versão ("Gemini 2.0", "GPT-5", "d1.2",
 * "Nemotron-3.5", "TPU 8i"; ano de 4 dígitos 19xx/20xx não conta, "I/O
 * 2026"), curto, de até 4 palavras ("Claude for Creative Work"), ou no
 * formato "Nome: slogan" com o nome de até 4 palavras ("Googlebook: The
 * laptop ...", "Fitbit Edge: Premium design ...").
 */
function hasProductNameTitle(title: string): boolean {
  const words = title.trim().split(/\s+/).filter(Boolean);
  if (words.length > 0 && words.length <= 4) return true;
  const colon = title.indexOf(":");
  if (colon > 0) {
    const head = title.slice(0, colon).trim().split(/\s+/).filter(Boolean);
    // "Heart of the Matter: How a Major Children's Hospital Uses ..." é
    // chamada de reportagem, não "Nome: slogan".
    const tailIsExplainer = /^\s*(how|why|what|inside|behind|como|por\s?que)\b/i.test(title.slice(colon + 1));
    if (head.length > 0 && head.length <= 4 && !tailIsExplainer) return true;
  }
  for (const m of title.matchAll(/[A-Za-z]([-\s]?)v?(\d+(?:\.\d+)*)([a-z]{0,3})\b/g)) {
    const [, sep, num, suffix] = m;
    if (/^(19|20)\d{2}$/.test(num)) continue;
    // #15070: número colado ao nome ("GPT-5", "d1.2", "Llama3") é versão.
    // Separado por espaço, decimal ("Gemini 2.0") ou sufixo de modelo
    // ("TPU 8i", "Pixel 10a") é versão. Sufixo de multiplicador/grandeza
    // ("5x", "10k", "2.5x") e ordinal ("5th") é quantidade.
    if (/\s/.test(sep)) {
      if (suffix !== "" && /^([xkmb]|st|nd|rd|th)$/i.test(suffix)) continue;
      // #15073: número solto decide pelo contexto — versão quando vem
      // depois de nome próprio ("Llama 4", "Claude 4 Sonnet", "Gemini 2.0")
      // e não antes de unidade ("reach 5 million", "Reaches 1.5 Million").
      // #15075: o decimal passa pela mesma checagem.
      if (suffix === "" && !isSpacedNumberVersion(title, m.index ?? 0, m[0].length, num)) continue;
    }
    return true;
  }
  return false;
}

/**
 * Palavra capitalizada que, antes de um inteiro, indica quantidade, ranking
 * ou seriação, não nome de produto ("Top 10", "Over 5", "Part 2",
 * "Reaches 5 Million" em título capitalizado).
 */
const SPACED_INT_NON_PRODUCT_WORDS = new Set([
  "a", "about", "above", "after", "all", "almost", "among", "and", "around", "at", "before", "below",
  "between", "but", "by", "chapter", "day", "days", "episode", "every", "first", "for", "from", "grade",
  "in", "into", "issue", "just", "last", "level", "more", "nearly", "next", "no", "number", "of", "on",
  "only", "or", "over", "part", "phase", "reach", "reaches", "round", "season", "step", "than", "the",
  "to", "top", "under", "up", "vol", "volume", "week", "weeks", "with", "within",
  "de", "e", "em", "para", "por", "com", "mais", "até", "parte",
  // #15075: verbo de contagem antes do número ("Hires 50 Researchers",
  // "Adds 20 Partners"). Lista fechada: sufixo "-s" genérico pegaria
  // "Windows 11".
  "hires", "hired", "hiring", "adds", "added", "opens", "opened", "invests", "invested", "raises", "raised",
  "trains", "trained", "welcomes", "welcomed", "names", "named", "selects", "selected", "awards", "awarded",
  "funds", "funded", "surpasses", "surpassed", "passes", "passed", "hits", "tops", "crosses", "exceeds",
  "serves", "cuts", "grows", "doubles", "triples", "employs", "supports",
  // #15075: data ("on March 12") não é versão.
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october",
  "november", "december", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "janeiro", "fevereiro", "março", "marco", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro",
  "novembro", "dezembro",
]);

/** Palavra seguinte que faz do inteiro uma quantidade ("5 million", "40 countries"). */
const SPACED_INT_UNIT_RE =
  /^%|^(percent|per|times|million|millions|billion|billions|thousand|thousands|hundred|hundreds|trillion|mil|milh(?:ão|ões|ao|oes)|bilh(?:ão|ões|ao|oes)|users?|people|customers?|countries|developers?|companies|teams?|researchers?|engineers?|employees?|students?|members?|scientists?|jobs?|schools?|universities|cities|offices?|organizations?|nonprofits?|grants?|projects?|years?|months?|weeks?|days?|hours?|minutes?|seconds?|ways?|things?|tips?|reasons?|steps?|lessons?|ideas?|examples?|languages?|partners?|startups?|anos?|meses|dias|horas|pa[íi]ses|pessoas|usu[áa]rios?|empresas)\b/i;

/**
 * Número solto (separado por espaço) é versão? Inteiro exige palavra
 * capitalizada antes e até 3 dígitos. Decimal ("Gemini 2.0", "Qwen 2.5")
 * já é forte sinal de versão e só cai fora pelo contexto de quantidade
 * (palavra de quantidade/verbo de contagem/mês antes, unidade depois —
 * "Reaches 1.5 Million", #15075).
 */
function isSpacedNumberVersion(title: string, index: number, length: number, num: string): boolean {
  const decimal = num.includes(".");
  if (!decimal && num.length > 3) return false;
  // O match começa na última letra da palavra anterior ao número.
  const prev = /([A-Za-zÀ-ÿ]+)$/.exec(title.slice(0, index + 1))?.[1] ?? "";
  if (!decimal && !/^[A-Z]/.test(prev)) return false;
  if (SPACED_INT_NON_PRODUCT_WORDS.has(prev.toLowerCase())) return false;
  const next = title.slice(index + length).trimStart();
  return !SPACED_INT_UNIT_RE.test(next);
}

/** Página de repositório de modelo no Hugging Face (`huggingface.co/{org}/{repo}`). */
const HF_NON_REPO_FIRST_SEGMENTS = new Set([
  "blog", "papers", "spaces", "datasets", "docs", "learn", "posts", "collections",
  "models", "tasks", "join", "pricing", "enterprise", "changelog", "settings", "organizations",
]);
function isModelRepoUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.hostname.replace(/^www\./, "") !== "huggingface.co") return false;
    const segs = u.pathname.split("/").filter(Boolean);
    return segs.length === 2 && !HF_NON_REPO_FIRST_SEGMENTS.has(segs[0].toLowerCase());
  } catch {
    return false;
  }
}

export function hasProductAvailabilitySignal(article: Article): boolean {
  const title = article.title ?? "";
  const hay = `${title}\n${article.summary ?? ""}`;
  // Sem título nem resumo não há texto para julgar: mantém o default (o
  // gate rebaixa por AUSÊNCIA de sinal num texto lido, não por falta de texto).
  if (!hay.trim()) return true;
  if (PRODUCT_AVAILABILITY_VERB_RE.test(hay)) return true;
  if (PRODUCT_READER_TITLE_RE.test(title)) return true;
  if (NEW_PRODUCT_FEATURE_RE.test(hay)) return true;
  if (article.url && (isLaunchSlug(article.url) || isModelRepoUrl(article.url))) return true;
  return hasProductNameTitle(title);
}

/**
 * #5995 (decisão do editor de 11/12/2026, caminho `lancamento-type-hint-noticia`):
 * o TÍTULO de um post de domínio oficial anuncia um produto/recurso novo
 * disponível, com a construção de anúncio explícita. Mais estreito que
 * `hasProductAvailabilitySignal` de propósito: lá o sinal vale pra manter o
 * default; aqui ele vence o `type_hint` do source-researcher, então só conta
 * o título (o resumo cita lançamento em notícia de mercado também) e nada de
 * título só com nome de produto (model card, página de categoria, "Products").
 *
 * Gabarito cego `bucket-tiebreaker-8211` (82 itens, 11/12): "Meet Muse: Your
 * Personal AI Agent, Now in the EU" (about.fb.com) e "New Ask Maps features to
 * help with holiday travel and prep" (blog.google) chegavam a RADAR por
 * `type_hint="noticia"`; o editor rotulou os dois LANÇAMENTO. No corpus, o
 * hint também mandava a RADAR títulos com verbo de lançamento ("NVIDIA
 * Launches Nemotron 3 Nano Omni Model", "NVIDIA Unveils Minerva").
 *
 * "Introducing X"/"Announcing X" NÃO contam aqui: o #1173 já decidiu que
 * `type_hint="noticia"` vence esse prefixo ("Introducing Trusted Contact in
 * ChatGPT", recurso de segurança movido para RADAR, travado em
 * `test/categorize-edge-cases.test.ts`). Programa, bolsa, escritório,
 * parceria e academia ficam de fora mesmo com verbo de lançamento ("Anthropic
 * opens Seoul office and announces new partnerships"): são anúncio, mas não
 * de produto que o leitor usa.
 *
 * #15344: só as formas conjugadas de "launch" (launches/launched). A forma nua
 * é substantivo com frequência ("Behind the launch of Gemini 3") e, como
 * verbo, aparece no plural de sujeito composto ("X and Y launch ... pilot"),
 * que é justamente a construção de parceria.
 */
const TITLE_LAUNCH_ANNOUNCEMENT_RE =
  /^\s*(meet|say\s+hello\s+to|conhe[çc]a)\b|\b(launch(?:es|ed)|unveil(?:s|ed)?|debut(?:s|ed)?|rolls?\s+out|rolling\s+out|now\s+(?:generally\s+)?available|(?:generally\s+)?available\s+(?:today|now)|lan[çc]a(?:m)?|chega(?:m)?\s+(?:ao|à|aos|às))\b/i;

/**
 * "New {produto} features", "New ways to ...", "Novos recursos do ...": o
 * substantivo de recurso a até 3 palavras do "new". Mais curto que a janela de
 * 60 caracteres de `NEW_PRODUCT_FEATURE_RE`, que no título casava "AWS builds
 * new paths from idea to app for developers" pelo "app" distante.
 */
const TITLE_NEW_FEATURE_RE =
  /\bnew(?:est)?\s+(?:[^\s.:]+\s+){0,3}?(features?|models?|tools?|apps?|capabilit(?:y|ies)|agents?|integrations?|extensions?|plugins?|ways\s+to)\b|\bnov[oa]s?\s+(?:[^\s.:]+\s+){0,3}?(recursos?|fun[çc](?:ão|ões|ao|oes)|modelos?|ferramentas?|apps?|aplicativos?)\b/i;

/**
 * #15344: plural opcional em todos os substantivos ("AI challenges", "AI
 * Summits" escapavam do singular) e piloto (regras e política: ver
 * `hasAmbiguousNonProductNoun`, #15353), que são anúncio de programa ou de
 * regulação, não de produto ("New rules for AI models in the EU" casava
 * `TITLE_NEW_FEATURE_RE` pelo "models").
 */
const TITLE_NON_PRODUCT_NOUN_RE =
  /\b(program(?:me|a)?s?|grants?|fellowships?|scholarships?|bolsas?|academ(?:y|ies)|academias?|escrit[óo]rios?|partnerships?|parcerias?|alliances?|alian[çc]as?|funds?|fundos?|competitions?|challenges?|summits?|conferences?|pilots?|pilotos?)\b/i;

/**
 * #15353: "office", "events", "rules" e "policies" também são nome ou recurso
 * de produto ("Copilot features in Office", "Calendar events", "custom rules").
 * Por isso não entram na lista incondicional acima; cada um só exclui com
 * contexto de não-produto.
 *
 * Escritório: verbo de abertura/expansão ou "new/first" até 2 palavras antes
 * (sem preposição no meio, para "launches Copilot features in Office" não
 * casar) ou "office in/at" depois ("new office in Lisbon"). Seguido de
 * substantivo de produto ("Office apps", "Office Agent", "Office 365") nunca é
 * escritório.
 */
const TITLE_OFFICE_PLACE_RE =
  /\b(?:open(?:s|ed|ing)?|inaugurat\w*|expand(?:s|ed|ing)?|launch(?:es|ed)|new|first)\s+(?:(?!(?:in|to|for|with|across|into)\b)\S+\s+){0,2}?offices?\b(?!\s+(?:apps?|suite|365|add-?ins?|features?|users?|documents?|files?|agents?|copilot|ai|integrations?|for\s+(?:mac|windows|web|ios|android)|on\s+the\s+web|web|mobile|desktop)\b)|\boffices?\s+(?:in|at)\s+(?!(?:the\s+)?(?:web|browser|app|cloud)\b)/i;

/**
 * Eventos, regras e políticas: excluem como antes (evento presencial, regulação,
 * política de uso), salvo quando um modificador de produto vem colado antes
 * ("Calendar events", "custom rules", "access policies") ou, em português,
 * logo depois ("regras personalizadas", "eventos da agenda").
 */
const TITLE_AMBIGUOUS_NON_PRODUCT_RE =
  /\b(events?|rules?|polic(?:y|ies)|eventos?|regras?|pol[íi]ticas?)\b/gi;
const TITLE_PRODUCT_MODIFIER_BEFORE_RE =
  /\b(?:calendar|custom|automation|automated|filter(?:ing)?|firewall|routing|alert(?:ing)?|webhook|analytics|tracking|conditional|access|retention|workflow|api|sharing|dlp)\s+$/i;
const TITLE_PRODUCT_MODIFIER_AFTER_RE =
  /^\s+(?:personalizad[ao]s?|customizad[ao]s?|de\s+(?:automa[çc][ãa]o|filtro|firewall|acesso|reten[çc][ãa]o|compartilhamento)|d[aeo]\s+(?:agenda|calend[áa]rio))\b/i;

function hasAmbiguousNonProductNoun(title: string): boolean {
  for (const m of title.matchAll(TITLE_AMBIGUOUS_NON_PRODUCT_RE)) {
    const start = m.index ?? 0;
    const before = title.slice(0, start);
    const after = title.slice(start + m[0].length);
    if (TITLE_PRODUCT_MODIFIER_BEFORE_RE.test(before)) continue;
    if (TITLE_PRODUCT_MODIFIER_AFTER_RE.test(after)) continue;
    return true;
  }
  return false;
}

function isNonProductTitle(title: string): boolean {
  return (
    TITLE_NON_PRODUCT_NOUN_RE.test(title) ||
    TITLE_OFFICE_PLACE_RE.test(title) ||
    hasAmbiguousNonProductNoun(title)
  );
}

/**
 * #15344 / #1759: expansão regional de produto que já existe ("Gemini is
 * rolling out to more countries") é re-anúncio, não lançamento. "Now in the
 * EU" (Muse) NÃO casa aqui: o critério é a forma "mais países/regiões", que
 * descreve ampliação de algo já disponível.
 */
const TITLE_REGIONAL_EXPANSION_RE =
  /\b(?:to|in|into|across)\s+(?:more|new|additional|other|\d+\+?(?:\s+(?:new|more))?)\s+(?:countries|regions|markets|languages|locales)\b|\b(?:para|em|a)\s+mais\s+(?:pa[íi]ses|regi[õo]es|mercados|idiomas)\b|\bnovos\s+pa[íi]ses\b/i;

export function hasTitleLaunchAnnouncement(article: Article): boolean {
  const title = article.title ?? "";
  if (!title.trim()) return false;
  if (isNonProductTitle(title)) return false;
  if (TITLE_REGIONAL_EXPANSION_RE.test(title)) return false;
  return TITLE_LAUNCH_ANNOUNCEMENT_RE.test(title) || TITLE_NEW_FEATURE_RE.test(title);
}

/**
 * #1698: explainer/análise — título COMEÇA com prefixo de explicação
 * ("How X helps/works", "Why ...", "Beyond ...", "Understanding ...",
 * "A guide to ...", "What is ...", "The case for ...", "Lessons from ...").
 * Em domínio oficial isso NÃO é anúncio de produto → noticias (radar).
 * Per editorial-rules: LANÇAMENTOS = anúncio oficial de produto/atualização;
 * análise/opinião/explainer vão pra RADAR.
 *
 * Casos reais (260602) que caíam em LANÇAMENTOS indevidamente:
 *   - "How Cosmos 3 Helps Physical AI Think Before It Acts" (blogs.nvidia.com)
 *   - "Beyond LLMs: Why Scalable Enterprise AI Adoption Depends on Agent Logic"
 *
 * Anchored no INÍCIO do título (alta confiança — esses prefixos quase nunca
 * iniciam um anúncio de produto). A branch "How" pede um verbo de explicação
 * (helps/works/thinks/…) pra não colidir com customer-story ("How we built X",
 * já coberto por isCustomerStory) nem com tutorial ("How to use X", coberto por
 * isTutorialByKeyword antes do bloco de lançamento). Guard: não dispara se há
 * verbo de anúncio — anúncio sempre vence (evita falso-negativo em launches).
 */
// Removida a branch "what" do EN: `what the …` casava títulos de marketing/FAQ
// de lançamento ("What the new GPT-5 API unlocks") → falso-positivo. PT-BR
// adicionado (#1717 review) pra consistência com os helpers irmãos (DEAL/UPDATE
// já têm PT): como X funciona/ajuda, por que, entendendo, um guia para/de.
const EXPLAINER_TITLE_RE =
  /^\s*(how\s+\S+.*\b(help|helps|works?|thinks?|enabl\w+|chang\w+|matters?|powers?|reshap\w+|learns?)\b|why\s+\w|beyond\s+\w|understanding\s+\w|a\s+(guide|primer|deep[-\s]?dive|look)\s+(to|on|into|at)\b|the\s+case\s+for\b|lessons?\s+(from|learned|of)\b|rethinking\s+\w|demystif\w+|explained\b|como\s+\S+.*\b(funciona|funcionam|ajuda|muda|importa|aprende)\b|por\s?que\s+\w|entendendo\s+\w|um\s+guia\s+(para|de|sobre|completo)\b|o\s+caso\s+(a\s+favor\s+)?(de|para)\b)/i;

export function isExplainerByTitle(article: Article): boolean {
  if (hasLaunchVerb(article)) return false; // anúncio explícito vence
  return EXPLAINER_TITLE_RE.test(article.title ?? "");
}

/**
 * #2313: slug de anúncio de produto/serviço — "introducing-X", "announcing-X",
 * "new-in-X" no path da URL. Em domínios de tutorial (AWS ML Blog, LangChain)
 * esses slugs indicam post de lançamento/release note, não tutorial.
 *
 * Exemplos reais 260616:
 *   - aws.amazon.com/blogs/machine-learning/introducing-gemma-4-on-amazon-bedrock/
 *     → slug "introducing-gemma-4-on-amazon-bedrock" → anúncio, não tutorial.
 * Conservador: requer prefixo EXATO (não "re-introducing" nem "how-to-introduce").
 */
const LAUNCH_SLUG_RE = /\/(introducing|announcing|new-in|what-is-new)-[a-z]/i;

export function isLaunchSlug(url: string): boolean {
  try {
    // #2691 item 4: decodeURIComponent adicionado pra consistência com
    // isRoundupSlug/urlSlugText (lib/roundup-detect.ts) — antes esta rota NÃO
    // decodificava o pathname enquanto a rota irmã de roundup decodificava,
    // divergência que podia esconder um match em path percent-encoded
    // (ex: acentos/espaços). LAUNCH_SLUG_RE só casa tokens ASCII, então isso
    // é no-op pro caso comum — mas fecha a inconsistência pro caso raro.
    return LAUNCH_SLUG_RE.test(decodeURIComponent(new URL(url).pathname));
  } catch {
    return false;
  }
}

/**
 * #2663: URL slug (opcionalmente + título) que indica newsletter/roundup —
 * conteúdo agregador de links, não tutorial hands-on. Prevalece sobre sinais
 * de how-to quando ambos aparecem (precedência: roundup > how-to — ver
 * isNewsNotTutorial e isRadarHowToEligible).
 *
 * #2691 item 1: regex + slug helper migrados para `lib/roundup-detect.ts`
 * (fonte única — antes duplicado com `ROUNDUP_GUARD_RE` em
 * use-melhor-curation.ts, sincronizado só por comentário).
 *
 * Caso real 260630: langchain.com/blog/june-2026-langchain-newsletter → slug
 * termina em "newsletter" → bloqueado de use_melhor mesmo que o domínio
 * (langchain.com/blog) esteja no TUTORIAL_PATTERNS.
 *
 * #2691 item 2: `title` opcional — antes esta função só checava o slug,
 * deixando escapar roundups cujo ÚNICO sinal está no título (assimetria
 * vs. `isRadarHowToEligible`/`isNewsletterRoundup`, que já checavam ambos).
 * Default `""` preserva o comportamento pra chamadas com 1 argumento
 * (compat com testes existentes de #2663).
 */
export function isRoundupSlug(url: string, title = ""): boolean {
  return hasRoundupSignalInUrlOrTitle(url, title);
}

// #2469 (finding 4): isDevReleaseNote vive em scripts/lib/release-note-detect.ts
// (fonte única compartilhada com use-melhor-curation.ts, que não pode importar
// categorize.ts por dependência circular). Re-exportado aqui para manter a API pública.
export { isDevReleaseNote };

/**
 * #1712: artigo em domínio/pattern de TUTORIAL que NÃO é tutorial — é
 * notícia/comentário/análise. Os domínios de "Use Melhor" (cookbook.openai.com,
 * blogs de devrel) também postam comentário/cobertura, e a classificação por
 * domínio (sem checagem de intenção) os jogava em use_melhor indevidamente.
 *
 * MUITO conservador — falso-ejetar um tutorial real custa mais que manter um
 * comentário borderline. Só desclassifica com sinal inequívoco de não-tutorial:
 *   - type_hint do agent (que LEU a página) = noticia OU opiniao, OU
 *   - business deal (funding/M&A) ou relatório no título, OU
 *   - #2313: slug de lançamento no path (introducing-X, announcing-X).
 *   - #2448: título "New X in Y" (release note / feature announcement).
 *
 * Deliberadamente NÃO usa:
 *   - `isExplainerByTitle` — "How X works" / "Understanding Y" / "A guide to Z"
 *     são EXATAMENTE os títulos de tutoriais canônicos nesses domínios
 *     (fast.ai, eugeneyan, Raschka). Usá-lo aqui ejetaria tutoriais reais
 *     pro RADAR (#1717 review). O prefixo explainer só desclassifica em domínio
 *     de LANÇAMENTO (lá um "How X works" é explainer, não tutorial).
 *   - `type_hint === "analise"` — deep-dives analíticos nesses domínios são
 *     frequentemente tutoriais ("Building an LLM from scratch", "Evaluating
 *     LLMs: a reference"); ejetá-los esvaziaria use_melhor.
 */
/**
 * #3099: "Visual/Illustrated Guide to X" — gênero canônico de explainer
 * conceitual (Jay Alammar / Maarten Grootendorst-style: diagrama + explicação
 * de arquitetura), não hands-on. Roda ANTES do isTutorialByKeyword short-
 * circuit dentro de isNewsNotTutorial — sem essa precedência, o próprio
 * "guide to" já dispara isTutorialByKeyword=true, e isNewsNotTutorial retorna
 * false antes de qualquer outra checagem (mesmo padrão de precedência de
 * isLaunchSlug/isRoundupSlug, que também rodam antes do how-to).
 *
 * Caso real 260708: "A Visual Guide to Gemma 4 12B"
 * (newsletter.maartengrootendorst.com, fonte cadastrada use_melhor=1) virou
 * tutorial indevidamente — é leitura conceitual sobre a arquitetura do
 * modelo, não um passo-a-passo acionável (USE MELHOR exige hands-on ≤2h).
 *
 * Deliberadamente universal (não gated por host): a própria palavra
 * "visual"/"illustrated" já é o sinal de formato explainer/infográfico,
 * independente do domínio. Não colide com "New Guide to X in Y" (#2469) —
 * aquele padrão não tem "visual"/"illustrated".
 */
const VISUAL_GUIDE_EXPLAINER_RE = /\b(visual|illustrated)\s+guide\s+to\b/i;

/**
 * #3366: "the newest/latest member of the X family" — sinal forte e
 * específico de lançamento de produto em posts de blog corporativo, mesmo
 * em domínios tutorial-by-default (developers.googleblog.com, AWS ML blog).
 *
 * Caso real 260713: "We're excited to introduce LiteRT.js, the newest
 * member of the LiteRT family!" (developers.googleblog.com) caiu em USE
 * MELHOR — o domínio bate em TUTORIAL_DOMAIN_EXTRA_PATTERNS e nenhum dos
 * overrides existentes detectava o sinal de anúncio: `isLaunchSlug` só olha
 * o path da URL ("introducing-X"), que aqui não bate (o slug é
 * "litertjs-googles-high-performance-web-ai-inference"), e o texto usa a
 * forma infinitiva "introduce" ("excited to introduce"), não "introducing"/
 * "introduces". Este padrão é independente de `hasLaunchVerb`/
 * `LAUNCH_VERB_PATTERN` de propósito — evita usar aquele helper como gate
 * geral aqui (ver aviso explícito no comentário de `hasLaunchVerb`); em vez
 * disso, um padrão narrow e específico ("newest member of the ... family")
 * que dificilmente aparece em título/summary de tutorial hands-on.
 */
const LAUNCH_FAMILY_MEMBER_RE =
  /\b(newest|latest)\s+(member|addition)\s+(of|to)\s+(the\s+)?\S+(\s+\S+){0,4}\s+family\b|\b(mais\s+)?novo\s+integrante\s+da\s+fam[íi]lia\b/i;

export function isNewsNotTutorial(article: Article): boolean {
  // #2313: slug de lançamento no path → anúncio, mesmo que título diga "How to use X".
  // Vendor blogs frequentemente publicam anúncios com wording de tutorial no título
  // (ex: "How to use Amazon Bedrock Guardrails" em .../introducing-bedrock-guardrails/).
  // URL-slug é sinal mais confiável que keywords do título nesses casos.
  if (isLaunchSlug(article.url ?? "")) return true;
  // #2663: roundup/newsletter no slug OU título → não é tutorial, é aggregador
  // de links. Roda ANTES de isTutorialByKeyword para que roundup > how-to
  // (prioridade explícita): um roundup com "veja como" no título (ex:
  // "Newsletter: veja como usar X") deve ir para RADAR, não para USE MELHOR.
  // Caso real: langchain.com/blog/june-2026-langchain-newsletter.
  // #2691 item 2: título também é checado (antes só o slug era, deixando
  // escapar roundup cujo único sinal está no título).
  if (isRoundupSlug(article.url ?? "", article.title ?? "")) return true;
  // #2666 (follow-up, HIGH 2): LANÇAMENTO confirmado pelo researcher NUNCA vira
  // tutorial por keyword. Roda ANTES de isTutorialByKeyword — um anúncio cujo
  // título termina em "veja como" ("OpenAI lança X; veja como") deve seguir para
  // o bloco de LANÇAMENTO (#160), não para USE MELHOR. type_hint="noticia"/"opiniao"
  // (abaixo) continua DEPOIS do how-to, preservando o reclassify de #2666.
  if (article.type_hint === "lancamento") return true;
  // #3099: explainer visual/ilustrado de modelo/tópico — vence o sinal de
  // how-to genérico de "guide to" (ver comentário do regex acima). Roda
  // ANTES de isTutorialByKeyword pelo mesmo motivo do launch slug/roundup:
  // "guide to" já dispara isTutorialByKeyword=true, então sem essa
  // precedência a checagem abaixo nunca seria alcançada.
  if (VISUAL_GUIDE_EXPLAINER_RE.test(article.title ?? "")) return true;
  // #3366: "newest member of the X family" — anúncio de produto explícito,
  // mesmo em domínio tutorial-by-default. Roda ANTES de isTutorialByKeyword
  // pelo mesmo motivo dos overrides acima (launch slug, roundup, visual
  // guide): sinal de lançamento inequívoco vence how-to genérico no título.
  if (LAUNCH_FAMILY_MEMBER_RE.test(`${article.title ?? ""}\n${article.summary ?? ""}`)) return true;
  // #4337: release note de versão em host MISTO (tutorial + release notes no
  // mesmo domínio). Diferente dos overrides de lançamento acima (launch
  // slug/roundup/lançamento/visual-guide/family-member — todos padrões
  // estruturais estreitos, improváveis em tutorial genuíno), um número de
  // versão sozinho é comum em título/slug de tutorial hands-on real nesses
  // mesmos hosts (ex: "How to fine-tune Claude 3.5 for agents"). Por isso
  // este sinal só vence quando NÃO há keyword de how-to explícito
  // (`!isTutorialByKeyword`) — coordenador (review 260731, achado do self-
  // review inicial do #4337): sem esse guard, "Fine-tuning Claude 3.5 for
  // agents" (slug com "3-5") seria misroteado pra noticias/RADAR mesmo tendo
  // sinal de tutorial explícito no título.
  if (hasReleaseVersionSignalOnMixedHost(article) && !isTutorialByKeyword(article)) return true;
  if (isTutorialByKeyword(article)) return false; // sinal de how-to vence (exceto launch slug, roundup, lançamento, visual-guide-explainer e family-member)
  // #5995 (PR #7331, resolução da pergunta editorial sobre peso do type_hint):
  // anúncio de curso/capacitação ("academy courses", "capacitação gratuita")
  // vence type_hint=noticia/opiniao, mesma precedência de isTutorialByKeyword
  // acima. 3 casos reais medidos onde o agent pesquisador rotulou "noticia" e
  // o editor corrigiu pra tutorial (USE MELHOR) mesmo assim — resposta
  // consistente o bastante (mesma direção nas 3 vezes) pra virar default
  // sem perguntar de novo (CLAUDE.md "Perguntar é exceção", corolário
  // "pergunta com resposta sempre igual vira default automático").
  if (isEducationalCourseByTitle(article)) return false;
  if (article.type_hint === "noticia" || article.type_hint === "opiniao") {
    return true;
  }
  // #2448: "New X in Y" release note / feature announcement — não é tutorial acionável.
  // Roda após isTutorialByKeyword (how-to vence) e antes do default.
  if (isDevReleaseNote(article.title ?? "")) return true;
  // #2985: latent.space é newsletter MISTA (tutoriais reais + ensaio/análise/
  // entrevista sobre tendências). isTutorialByKeyword já rodou acima e retornou
  // false (sem how-to) — chegar aqui com linguagem explícita de ensaio/especulação
  // no título ("the website of the future...", "future of the web") indica análise,
  // não tutorial hands-on. Caso real 260706: "The website of the future may
  // assemble itself for every visitor" caiu em USE MELHOR quando deveria ser RADAR.
  // Restrito a ESSAY_ANALYSIS_TITLE_RE (positivo) em vez de "ausência de how-to"
  // pura — isso preservaria o teste de regressão existente (latent.space/agent-eng
  // sem título → continua tutorial, #59 slice 2).
  if (isMixedTutorialEssayHost(article.url ?? "") && ESSAY_ANALYSIS_TITLE_RE.test(article.title ?? "")) {
    return true;
  }
  return isBusinessDeal(article) || isReport(article);
}

/**
 * #2985: hosts cadastrados em TUTORIAL_PATTERNS/TUTORIAL_DOMAINS que também
 * publicam ensaio/análise/entrevista (não são 100% tutorial, ao contrário de
 * cookbook.openai.com). Combinado com ESSAY_ANALYSIS_TITLE_RE — precisa do
 * sinal POSITIVO de ensaio, não só ausência de how-to (evita falso-positivo
 * em posts sem título/slug neutro, ex: latent.space/p/agent-eng).
 *
 * #3099: adicionados os hosts do LangChain Blog ("blog.langchain.dev" —
 * TUTORIAL_DOMAINS — e "langchain.com" — TUTORIAL_PATTERNS via
 * `^(www\.)?langchain\.com\/blog`). Caso real 260708: "Improving Agents is a
 * Data Mining Problem" (ensaio sobre a filosofia de melhoria de agentes, não
 * hands-on) caiu em USE MELHOR só por estar no domínio cadastrado. Mesmo
 * gênero misto de latent.space — tutoriais reais convivem com ensaios/opinião.
 */
export const MIXED_TUTORIAL_ESSAY_HOSTS = new Set<string>([
  "latent.space",
  "blog.langchain.dev",
  "langchain.com",
]);

function isMixedTutorialEssayHost(url: string): boolean {
  const { host } = hostAndPath(url);
  return MIXED_TUTORIAL_ESSAY_HOSTS.has(host);
}

/** Path decodificado, dashes preservados — pra match de versão (`v0-7`, `4.5`). */
function rawUrlSlug(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return "";
  }
}

/**
 * #4337: sinal de release/versão explícita no slug OU título, restrito aos
 * hosts MISTOS (`MIXED_TUTORIAL_ESSAY_HOSTS` — tutorial + release note no
 * mesmo domínio). Escopo deliberadamente restrito: fora desses hosts, versão
 * de modelo no slug (`gpt-4o-mini`, `cosmos-3`) é comum em tutorial LEGÍTIMO
 * (ex: cookbook.openai.com/examples/gpt-4o-mini-fine-tuning) — aplicar o
 * guard ali ejetaria tutorial real do USE MELHOR.
 *
 * Caso real (#4337, 260730): langchain.com/blog/deep-agents-v0-7 ("Deep
 * Agents v0.7") — release note de versão do framework, caiu em USE MELHOR só
 * por estar no domínio cadastrado (TUTORIAL_PATTERNS + seed use_melhor=1).
 * O slug "deep-agents-v0-7" já bate `VERSION_SIGNAL_RE` ("v0-7").
 */
function hasReleaseVersionSignalOnMixedHost(article: Article): boolean {
  if (!isMixedTutorialEssayHost(article.url ?? "")) return false;
  const raw = rawUrlSlug(article.url ?? "");
  const title = article.title ?? "";
  return VERSION_SIGNAL_RE.test(raw) || VERSION_SIGNAL_RE.test(title);
}

/**
 * #2985: linguagem de ensaio/especulação sobre tendência — "o futuro de X",
 * "entrevista com", "explica por que" — sinal positivo de análise, não tutorial.
 * Deliberadamente restrito (poucos padrões) para minimizar falso-positivo em
 * tutoriais reais com título neutro.
 *
 * #3027: adicionado `on\s+why\b` — formato de entrevista "Pessoa da Empresa X
 * on why Y" (ex: "Vercel's Andrew Qu on why agents are a new kind of software",
 * caso real 260707/#3027). É o mesmo gênero editorial de "interview with"/"Q&A
 * with" já cobertos acima, só que com a pessoa entrevistada como sujeito da frase
 * em vez de precedida por "with". Deliberadamente NÃO adicionado `on\s+how\b`:
 * "on how to build X" é tutorial genuíno (ex: "A dev on how to build agents"),
 * então incluir esse padrão arriscaria excluir how-to real — "on why" é seguro
 * porque nenhum tutorial hands-on é titulado "...on why X" (perguntar "por quê"
 * é sempre reflexão/análise, nunca procedimento).
 *
 * #3099: dois padrões adicionados, ambos casos reais da 260708:
 *   - "X vs. Y: Z" — framing de comparação/ensaio no início do título (ex:
 *     "Tools vs. Subagents: Building Effective AI Agents..."). Um tutorial
 *     hands-on raramente abre com uma comparação categórica seguida de
 *     dois-pontos; esse formato é análise/opinião sobre trade-offs.
 *   - "X is a ... problem" — reframing conceitual de um tema (ex:
 *     "Improving Agents is a Data Mining Problem", ensaio LangChain). Também
 *     não é procedimento — é uma tese sobre COMO pensar o problema.
 *
 * #4337: adicionado `from\s+0\s+to\s+\S+` — narrativa de bastidores de
 * crescimento/produto ("X from 0 to 10M Users: Building Y"), não tutorial
 * hands-on. Caso real 260730: "Codex from 0 to 10M Users: Building ChatGPT
 * Work, Akshay Nathan, OpenAI" (latent.space/p/chatgpt-work) — `review-use-
 * melhor.ts` já sinalizava como `suspicious` no gate da Etapa 1, mas nada
 * agia sobre o sinal (item seguiu até a publicação). Deliberadamente restrito
 * a "from 0 to X" (estrutura numérica de crescimento) — não adicionado
 * "building {produto}" solo nem sinal de atribuição por vírgula ("byline"),
 * ambos arriscariam colidir com título de tutorial real ("Building Effective
 * Agents", gênero canônico de tutorial hands-on nestes mesmos hosts).
 */
export const ESSAY_ANALYSIS_TITLE_RE =
  /\b(future\s+of\b|of\s+the\s+future\b|in\s+conversation\s+with\b|interview\s+with\b|q\s*&\s*a\s+with\b|explains?\s+why\b|on\s+why\b|\w+(?:\s+\w+){0,2}\s+vs\.?\s+\w+(?:\s+\w+){0,2}\s*:|is\s+a\s+[\w\s]{0,25}?\bproblem\b|from\s+0\s+to\s+\S+)/i;

/**
 * #1453: detecta resultado científico/pesquisa em domínio que normalmente
 * seria lançamento. Patterns são CONSERVADORES — pedem contexto explícito
 * pra evitar match em marketing copy ("breakthrough in performance",
 * "proves capable", "proof of concept").
 *
 * Caso real 260522: openai.com/index/model-disproves-discrete-geometry-conjecture
 * passou todas as defenses anteriores e virou LANÇAMENTO indevidamente.
 */
const RESEARCH_RESULT_PATTERNS: RegExp[] = [
  // Verbos de prova/refutação acadêmica — precisam de objeto matemático
  // (conjectura, teorema, problem, proof) pra evitar match em "proves itself"
  /\b(disprove[sd]?|refute[sd]?)\s+(?:a|an|the|its|some|this|that)\s+(conjectur|theorem|hypothesis|lemma|problem|proof)/i,
  /\b(prove[sd]?\s+(?:a|an|the)\s+(conjectur|theorem|hypothesis|lemma|problem))/i,
  /\b(solve[sd]?\s+(?:a|an|the)?\s*\d+-year-old|solve[sd]?\s+(?:a|an|the)\s+(conjectur|theorem|hypothesis|problem))/i,
  // Termos puramente acadêmicos no título (sem ambiguidade com marketing)
  /\b(conjectur(e|a)|lemma|theorem)\b/i,
  // "open problem" em contexto matemático (com modificador acadêmico)
  /\b(long-standing|open|unsolved|unresolved)\s+(open\s+)?problem\s+(in|of|from)\s+\w+/i,
  // PT — prova/refutação com objeto acadêmico (resolv[eu]? não casava "resolveu",
  // agora aceita formas conjugadas)
  /\b(refuta(m|r|ram|ria)?|resolv(eu|e|emos|eram|ido)|comprova(m|r|ram)?)\s+(?:a|o|uma|um)\s+(conjectur|problem|teorema|hip[oó]tese)/i,
  // URL path com slug acadêmico explícito
  /\/(disprov|refut|solv|prov)(e|es|ed)?-(a|the|an|model)?-?(conjectur|theorem|problem|geometry|math)/i,
  // #5995 (260828): "Reaches N% on {benchmark}" — resultado de avaliação/
  // benchmark, não anúncio de produto. Caso real: "NVIDIA AVO Reaches 100%
  // on ARC-AGI-3, Demonstrating a Frontier-Level General-Purpose
  // Architecture..." (developer.nvidia.com/blog).
  /\breach(?:es|ed)?\s+\d+(?:\.\d+)?%\s+on\b/i,
];
export function isLikelyResearchResult(article: Article): boolean {
  const hay = `${article.title ?? ""}\n${article.summary ?? ""}\n${article.url ?? ""}`;
  return RESEARCH_RESULT_PATTERNS.some((p) => p.test(hay));
}

/**
 * #1453: detecta milestone de logística/entrega — \"ships TO {client}\",
 * \"first units\", \"arrives at\", \"lands at\". Patterns CONSERVADORES —
 * \"delivers\" e \"ships\" bare NÃO casam (marketing comum).
 *
 * Caso real 260522: blogs.nvidia.com/blog/vera-cpu-delivery/ — \"NVIDIA's First
 * CPU Built for Agents Lands at Top AI Labs\".
 */
const LOGISTICS_PATTERNS: RegExp[] = [
  // "ships to {entity}" e "delivered to {entity}" — precisa destino explícito
  /\b(ships?|shipped|deliver(ing|ed|s)?)\s+to\s+(top|major|first|enterprise|select|early|partner|its|the)\b/i,
  // "first units" e "arrives at/in {client}" — explícito milestone de logística
  /\bfirst\s+units?\b/i,
  /\barrives?\s+at\s+\w+\s+labs?\b/i,
  /\blands?\s+at\s+\w+\s+labs?\b/i,
  // URL path com slug explícito de entrega
  /\/[\w-]*-cpu-delivery(\/|$)|\/(hardware-)?delivery-to-/i,
];
export function isLogisticsMilestone(article: Article): boolean {
  const hay = `${article.title ?? ""}\n${article.summary ?? ""}\n${article.url ?? ""}`;
  return LOGISTICS_PATTERNS.some((p) => p.test(hay));
}

/**
 * #1453: detecta URL com slug que parece nome de empresa cliente
 * (\`/adventhealth\`, \`/databricks\`, \`/kpmg\`) em domínios oficiais
 * tipo openai.com/index/ — sinal de customer story / partnership.
 *
 * Heurística conservadora: **só single-token slugs** (sem hyphens) com 4-25
 * chars, alphabetic, sem aparecer no título do artigo como produto.
 * Multi-token slugs (\"claude-creative-work\", \"gpt-5-flash\") são quase
 * sempre nomes de produto/feature, não clientes — não casamos pra evitar
 * falso-positivo (caso \"Claude for Creative Work\" vira noticias indevidamente).
 *
 * Combinar com `!hasLaunchVerb(article)` no caller pra cobrir o edge case
 * \"single-token brand launching\" (raro mas possível).
 */
export function isCustomerSlug(url: string): boolean {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, "");
    const segments = path.split("/").filter(Boolean);
    if (segments.length === 0) return false;
    const last = segments[segments.length - 1].toLowerCase();
    // Single-token only (no hyphens) — restrição vs multi-token slugs (#1453)
    if (last.includes("-")) return false;
    // Length check: customer names tendem a ser 4-25 chars
    if (last.length < 4 || last.length > 25) return false;
    // Alphabetic only (sem números/versões)
    if (!/^[a-z]+$/.test(last)) return false;
    // Skip se aparece em lista de palavras genéricas / produto
    const genericSlugs = new Set([
      "news", "blog", "post", "article", "index", "story", "stories",
      "research", "papers", "tools", "products", "features", "updates",
      "docs", "guide", "guides", "learn", "tutorial", "tutorials",
      "about", "contact", "team", "careers", "jobs", "press",
      "support", "help", "pricing", "plans", "compare",
    ]);
    if (genericSlugs.has(last)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * #1852: pesquisa identificada pelo SLUG (não só pelo título). Ocorre quando um
 * lab posta um paper/resultado de conferência no próprio blog oficial e o slug
 * carrega a sigla da conferência, mas o título não. Caso 260605:
 * blogs.nvidia.com/blog/cvpr-research-grasping-driving-agent-training/ — slug tem
 * `cvpr-research`, título não tinha keyword de pesquisa → caía em lançamento.
 *
 * Só siglas de conferência de ALTA precisão + arxiv/preprint. `research` cru NÃO
 * entra (casaria "research preview", que é termo de lançamento). `nips` (nome
 * legado do NeurIPS) ficou de fora — `neurips` cobre o nome atual e `nips`
 * colide com token solto (review #1875).
 */
const RESEARCH_SLUG_RE =
  /\b(cvpr|neurips|iclr|icml|iccv|eccv|aaai|emnlp|naacl|siggraph|interspeech|arxiv|preprint)\b/i;
export function isResearchBySlug(url: string): boolean {
  let slug = "";
  try {
    slug = decodeURIComponent(new URL(url).pathname).replace(/[-_/]+/g, " ");
  } catch {
    return false;
  }
  return RESEARCH_SLUG_RE.test(slug);
}

/**
 * #1852: "Frontiers" é a série de customer stories da OpenAI
 * (openai.com/index/{empresa}-frontiers). Caso 260605:
 * openai.com/index/endava-frontiers — estudo de caso da Endava, não lançamento.
 * O slug é multi-token (`endava-frontiers`), então escapa o `isCustomerSlug`
 * (single-token only). Match host+path específico pra não pegar um produto que
 * por acaso tenha "frontiers" no nome.
 */
const OPENAI_FRONTIERS_RE = /^openai\.com\/index\/[a-z0-9-]*frontiers(\/|$)/i;
export function isOpenAIFrontiersStory(url: string): boolean {
  const { full } = hostAndPath(url);
  return OPENAI_FRONTIERS_RE.test(full);
}

// #1473/#1790: looksEnglish movido pro lib canônico (./lib/lang-detect.ts,
// importado no topo) — era duplicado aqui e em stitch-newsletter.ts.

/**
 * #1472: detecta artigo hospedado em blog de terceiro sobre produto de outra empresa.
 * Caso real 260525: huggingface.co/blog/nvidia/nemotron-labs-diffusion — post da NVIDIA
 * publicado no blog da HuggingFace. URL bate o pattern de lancamento (huggingface.co/blog/)
 * mas o conteúdo é sobre produto da NVIDIA, não da HuggingFace.
 *
 * Heurística: se o path contém subdiretório com nome de empresa conhecida
 * (da lista OFFICIAL_SOURCES), o artigo é sobre o produto daquela empresa
 * publicado em plataforma de terceiro → noticias.
 */
const THIRD_PARTY_BLOG_HOSTS = new Set(["huggingface.co"]);
const KNOWN_COMPANY_SLUGS: Set<string> = (() => {
  const slugs = new Set<string>();
  for (const src of OFFICIAL_SOURCES) {
    slugs.add(src.company.split(/[\s\/()]+/)[0].toLowerCase());
    for (const d of src.domains ?? []) {
      slugs.add(d.split(".")[0].replace(/^(blogs|developer|ai|about|engineering)$/, ""));
    }
  }
  slugs.delete("");
  return slugs;
})();
export function isThirdPartyBlogAboutOtherCompany(url: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    if (!THIRD_PARTY_BLOG_HOSTS.has(host)) return false;
    const segments = u.pathname.split("/").filter(Boolean);
    // huggingface.co/blog/{company}/{slug} — 2+ segments after "blog" signals
    // third-party authorship (org subdir). huggingface.co/blog/{slug} (1 segment)
    // is HF's own blog and does NOT match this rule (#2595).
    const blogIdx = segments.indexOf("blog");
    // huggingface.co/blog/{org}/{slug}: 2+ segments after "blog" → third-party.
    // huggingface.co/blog/{slug} (1 segment only) is HF's own blog → false (#2595).
    if (blogIdx < 0 || blogIdx + 2 >= segments.length) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * #1852: post de blog primeira-parte sobre a CLI/SDK própria (design/uso da
 * ferramenta), não a página oficial do produto. Caso 260605:
 * huggingface.co/blog/hf-cli-for-agents — design de uma CLI, não anúncio de
 * produto. Per #160, LANÇAMENTOS exige a página oficial do produto; um post de
 * /blog/ sobre uma ferramenta é cobertura/design → noticias (RADAR).
 *
 * Conservador: só nos hosts de blog-de-terceiro (huggingface.co) + path /blog/
 * + slug com token de tooling (`cli`/`sdk`). Um model release ("Introducing
 * SmolLM3") não casa (sem cli/sdk no slug) e segue como lançamento.
 */
const TOOLING_SLUG_RE = /\b(cli|sdk)\b/i;
export function isFirstPartyToolingBlog(url: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    if (!THIRD_PARTY_BLOG_HOSTS.has(host)) return false;
    if (!/^\/blog\//i.test(u.pathname)) return false;
    const slug = decodeURIComponent(u.pathname).replace(/[-_/]+/g, " ");
    return TOOLING_SLUG_RE.test(slug);
  } catch {
    return false;
  }
}

/**
 * #1759: sinais TEXTUAIS de que o "lançamento" é re-anúncio de um produto que JÁ
 * existe (pré-existência). Lançamento = novidade da janela da edição; um blog
 * pode reescrever sobre produto antigo. A data do conteúdo estar na janela NÃO
 * basta. Sinais (alta precisão — um lançamento real diz "hoje"/"agora", não cita
 * ano nem "available since"):
 *   - "available since" / "disponível desde"
 *   - "originally/inicialmente launched/released/lançado"
 *   - "first launched/released/introduced/unveiled"
 *   - "lançado originalmente"
 *   - "launched/released/introduced/lançado in/em {ano}" (ano explícito = passado)
 *   - "lançado há meses/anos"
 *   - expansão regional de produto existente ("agora disponível no Brasil",
 *     "chega ao Brasil", "expande para a Europa") — disponibilidade nova de algo
 *     que já existe, não produto novo.
 * NÃO casa "released today", "now available in the API", "Gemini 2.0",
 * "Introducing Claude 4" — lançamentos reais.
 */
const MONTH_TOKEN =
  "(20\\d{2}|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december|janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)";
const PRE_EXISTENCE_PATTERNS: RegExp[] = [
  // "available since {data passada}" — disponibilidade iniciada no passado.
  // Exige data/mês/ano após "since" pra não casar "available since this morning".
  new RegExp(`\\b(available|dispon[íi]vel)\\s+(since|desde)\\s+${MONTH_TOKEN}\\b`, "i"),
  // "originally/initially launched/released/introduced" — pré-existência inequívoca.
  /\b(originally|initially|inicialmente)\s+(launch|releas|introduc|lan[çc]ad)/i,
  /\blan[çc]ad[oa]\s+originalmente\b/i,
  // "back in {ano}" — retrospectivo; ninguém escreve "back in" pro ano corrente.
  /\bback\s+in\s+20\d{2}\b/i,
  // "{N} months/years ago" / "há {N} meses/anos" — passado explícito.
  /\b\d*\s*(months?|years?)\s+ago\b/i,
  /\bh[áa]\s+(\d+\s+)?(meses|anos)\b/i,
  // Expansão regional de produto existente (#1759: editor incluiu "qualquer
  // sinal de pré-existência", e.g. "agora no Brasil", "chega à América Latina").
  /\b(agora|now|finalmente)\s+(dispon[íi]vel|available)\b[^.\n]{0,30}\b(no\s+brasil|in\s+brazil|na\s+europa|in\s+europe|na\s+[ií]ndia|in\s+india|no\s+m[ée]xico|am[ée]rica\s+latina|latin\s+america)\b/i,
  /\b(chega(ndo)?|expande|expand(s|ing)?|llega)\b[^.\n]{0,25}\b(ao\s+brasil|to\s+brazil|[àa]\s+europa|to\s+europe|[àa]\s+am[ée]rica\s+latina|to\s+latin\s+america|new\s+(markets|regions))\b/i,
];

export function hasPreExistenceSignal(article: Article): boolean {
  const hay = `${article.title ?? ""}\n${article.summary ?? ""}`;
  return PRE_EXISTENCE_PATTERNS.some((p) => p.test(hay));
}

/**
 * #1759: release incremental (versão-ponto X.Y com Y≥1, COLADA ao nome) num blog
 * de hospedagem de TERCEIROS (huggingface.co/blog/{empresa-desconhecida}/...).
 * Uma versão .1/.5 implica predecessor → produto já existe (re-anúncio incremental).
 *
 * Dois guards pra não rebaixar lançamento real (review #1773):
 *   1. A empresa do path NÃO pode ser fonte oficial conhecida — HF hospeda blogs
 *      first-party de open-models (huggingface.co/blog/meta-llama/llama-3-1). Só
 *      rebaixa empresas fora de OFFICIAL_SOURCES (Holo3.1 = "Hcompany").
 *   2. Versão COLADA ao nome (`/[A-Za-z]\d+\.[1-9]/`, ex "Holo3.1") — não casa
 *      decimais soltos ("June 2.5", "rated 4.8 stars", "raised $3.5M") nem versões
 *      espaçadas ("Llama 3.1", "GPT-4.5") que são tipicamente lançamentos canônicos.
 * Caso 260603: Holo3.1 (huggingface.co/blog/Hcompany/holo31), lançado meses antes.
 */
export function isIncrementalReleaseOnThirdPartyBlog(article: Article): boolean {
  const { host } = hostAndPath(article.url);
  if (!THIRD_PARTY_BLOG_HOSTS.has(host)) return false;
  try {
    const segs = new URL(article.url).pathname.split("/").filter(Boolean);
    const blogIdx = segs.indexOf("blog");
    if (blogIdx < 0 || blogIdx + 1 >= segs.length) return false;
    // Empresa oficial conhecida (meta-llama, qwen, …) → lançamento real, mantém.
    if (KNOWN_COMPANY_SLUGS.has(segs[blogIdx + 1].toLowerCase())) return false;
  } catch {
    return false;
  }
  // versão-ponto Y≥1 COLADA ("Holo3.1"); ".0" é major/canônico → mantém.
  return /[A-Za-z]\d+\.[1-9]\d*\b/.test(article.title ?? "");
}

// ---------------------------------------------------------------------------
// Detecção de vídeos — YouTube e Vimeo (#359)
// ---------------------------------------------------------------------------
//
// `isVideoUrl` — detectado antes de qualquer outra regra no categorize() —
// vídeos nunca devem cair em `lancamento`, `noticias` ou serem descartados
// como redes sociais. Importado de `./video-youtube-resolve.ts` (#3288):
// antes vivia aqui como cópia local, duplicada byte-a-byte com a versão de
// `verify-accessibility.ts`; as duas ficaram desatualizadas quando #3273
// ampliou só `isYoutubeUrl` (`/live/`, `/shorts/`, `m.youtube.com`) — uma
// URL `youtube.com/live/{id}` nunca chegava a entrar no bucket `video` aqui,
// então o fix de 2º estágio do #3273 nunca era exercitado pra esse artigo.

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hostAndPath(url: string): { host: string; full: string } {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    return { host, full: host + u.pathname };
  } catch {
    return { host: "", full: "" };
  }
}

/**
 * Domínios e padrões que indicam TUTORIAL (conteúdo acionável — cookbooks,
 * walkthroughs, how-tos). Seção "Aprenda hoje" em #59.
 */
const TUTORIAL_DOMAINS = new Set([
  // #1760: simonwillison.net removido — agora em blacklist editorial
  // (scripts/lib/editorial-blocklist.ts), descartado no dedup antes de chegar aqui.
  // #1568 — novas fontes para seção "Use melhor"
  "cookbook.openai.com",
  "magazine.sebastianraschka.com",
  "www.fast.ai",
  "fast.ai",
  "blog.langchain.dev",
  "hamel.dev",
  "eugeneyan.com",
  "hub.asimov.academy",
]);

const TUTORIAL_PATTERNS: RegExp[] = [
  // Anthropic cookbook no GitHub
  /^github\.com\/anthropics\/anthropic-cookbook/,
  // HuggingFace learn section
  /^huggingface\.co\/learn\//,
  // DeepLearning.ai The Batch (domínio dedicado a tutoriais)
  /^deeplearning\.ai\/the-batch\//,
  // Latent Space (newsletter com tutoriais práticos)
  /^latent\.space\//,
  // Every Inc Chain of Thought (coluna tech com walkthroughs)
  /^every\.to\/chain-of-thought/,
  // #1568 — novas fontes
  /^(www\.)?pinecone\.io\/learn\//,
  /^(www\.)?kaggle\.com\/learn/,
  /^wandb\.ai\/site\/articles/,
  /^wandb\.ai\/fully-connected/, // #1862 — W&B "Fully Connected" (novo hub; /site/articles tinha feed morto)
  /^learn\.microsoft\.com\/.*\/(training|paths)\//i,
  // #1862 — fontes "Use Melhor" que migraram de domínio (RSS morto → WebSearch
  // site:). Path-scoped (não host-wide) pra não pegar páginas de produto.
  /^developers\.openai\.com\/cookbook/, // OpenAI Cookbook migrou de cookbook.openai.com
  /^(www\.)?langchain\.com\/blog/, // LangChain Blog migrou de blog.langchain.dev
  // #5995 (modo de falha 2): techtudo.com.br/guia/ é a vertical dedicada de
  // how-to do veículo — path, não domínio inteiro (techtudo também publica
  // notícia comum fora de /guia/). Casos reais: "Como treinar oratória com
  // ChatGPT: 15 prompts para falar melhor", "Como transformar uma planilha
  // bagunçada em gráficos com ChatGPT".
  /^(www\.)?techtudo\.com\.br\/guia\//,
];

/**
 * Keywords em título/summary que reforçam classificação como tutorial
 * quando o domínio não é dedicado (ex: artigo de tutorial publicado no
 * Medium ou blog pessoal).
 *
 * Regex conservador — evita falso positivo em:
 * - Papers acadêmicos com "A Tutorial on X" (precedência PESQUISA vem antes)
 * - "how to" genérico em press releases (exige contexto forte)
 */
// #2469 (finding 2): adicionados "guide to/for", "techniques for" e "patterns for"
// como sinais de tutorial. Sem isso, "New Guide to X in Y" não casava aqui
// (isTutorialByKeyword retornava false) e DEV_RELEASE_NOTE_TITLE_RE o ejetava
// de use_melhor — falso-negativo (guias didáticos não são release notes).
// "guide" bare é conservador: exige preposição "to/for" para evitar "style guide",
// "buyer guide" ou "productivity guide" (não acionáveis).
// "techniques for" e "patterns for" exigem preposição por analogia.
//
// #2666: adicionados sinais PT-BR de how-to em manchete de imprensa:
//   "veja como" — "X consegue fazer Y; veja como" (instrução no final do título)
//   "veja o prompt" — "usamos este prompt; veja o prompt" (compartilha prompt acionável)
//   "aprenda a" + verbo — "aprenda a usar IA para X" (instrução direta)
// Esses padrões cobrem headlines BR onde o how-to fica no final da manchete
// em vez do imperativo no início ("Como fazer X").
// #2666 (follow-up, gate): "veja como" SÓ conta como how-to quando é TERMINAL —
// no fim do título/linha ou seguido de pontuação final ("...; veja como").
// Sem o gate, o idioma jornalístico preditivo "veja como vai mudar / como funciona /
// como o mercado reagiu" gerava falso-positivo (notícia analítica → tutorial) e
// chegava a atropelar type_hint="noticia" e quebrar LANÇAMENTO. O verbo explícito
// continua coberto pela alternativa "aprenda a + verbo".
// PRECEDÊNCIA: roundup (isRoundupSlug/isNewsNotTutorial) vence esses sinais —
// "Newsletter: veja como usar X" → isRoundupSlug retorna true, isTutorialByKeyword
// nunca chega a vencer. Ver isNewsNotTutorial para a ordem de avaliação.
// #2691 item 5: "saiba como"/"descubra como" adicionados (mesmo padrão terminal
// de "veja como" — variante equivalente de manchete PT-BR). Mantido em sincronia
// com RADAR_HOWTO_PROMOTE_RE em use-melhor-curation.ts, que recebeu a mesma
// adição (a família "veja como/veja o prompt/aprenda a" já era duplicada entre
// os dois arquivos antes deste PR — fora do escopo #2691 item 1 consolidar,
// que tratou só dos 3 regexes de ROUNDUP).
//
// #3099: dois padrões PT-BR de "guia de uso de ferramenta" adicionados —
// casos reais 260708 que caíam em RADAR (`noticias`) quando deveriam ser
// USE MELHOR:
//   - "O que é o NotebookLM e 8 maneiras de usar a ferramenta" (exame.com)
//   - "Quais são os modelos do ChatGPT? Entenda as diferenças entre eles" (exame.com)
// Padrão 1: "o que é X e N maneiras/formas/jeitos de usar/utilizar" — a
// manchete explicitamente promete instrução de uso, não é só definição.
// Padrão 2: "entenda as diferenças entre" — comparação com fim prático
// (qual usar/quando usar), padrão comum em guias de ferramenta PT-BR.
// Ambos conservadores — exigem a frase completa, não só "o que é" ou
// "diferenças" isolados (que apareceriam em cobertura jornalística comum).
//
// #3365: caso real 260713 — "Choosing a Claude model and effort level in
// Claude Code" (claude.com/blog) caiu em LANÇAMENTO porque "choosing" não
// batia no allowlist de verbos do how-to ("build|create|deploy|train|
// fine-tune|implement|use"), sem "how to" como prefixo. É um guia de
// decisão (como escolher entre modelos/effort levels), não um anúncio.
// Duas adições:
//   1. `choose|pick|select|decide` adicionados ao allowlist do how-to
//      ("how to choose the right model") — mesma forma das demais.
//   2. Nova branch standalone p/ títulos que abrem com o gerúndio da
//      decisão SEM "how to" ("Choosing a X", "Picking the right Y"):
//      exige o gerúndio seguido de artigo/preposição de escolha
//      (a/an/the/between/which/what) — escopo estreito o bastante pra não
//      casar em "X is choosing to expand" (infinitivo "to", não coberto)
//      nem em títulos de negócio tipo "Company chooses new CEO" (forma
//      "chooses", não "choosing", fica de fora). PT-BR: "escolhendo"/
//      "decidindo" com o mesmo shape ("escolhendo entre X e Y").
// #3987: listicle de DESCOBERTA ("N ferramentas/IAs pouco conhecidas/que você
// não conhece") — o editor quer esse gênero em USE MELHOR, não RADAR. Título
// real que caía no fallback RADAR: "7 inteligências artificiais pouco
// conhecidas que podem mudar sua forma de trabalhar" (não ensina procedimento,
// então isTutorialByKeyword/TUTORIAL_KEYWORDS_RE original não capturava —
// nenhum verbo de "como fazer").
// Casa em QUALQUER ordem substantivo/adjetivo (o PT-BR real costuma vir
// substantivo → adjetivo: "ferramentas pouco conhecidas" ou "IAs
// desconhecidas", mas o editor pediu robustez a ambas as ordens).
// Deliberadamente restrito ao vocabulário de "descoberta de algo obscuro"
// (pouco conhecido/desconhecido/que você não conhece/escondido) — NÃO captura
// rankings genéricos tipo "as 10 melhores ferramentas de IA", que devem
// continuar em RADAR/NOTÍCIAS (distinção editorial deliberada, ver teste
// negativo em test/categorize-tutorial-video.test.ts).
// #11116 (261023): "IAs" só no PLURAL. Com `ias?`, o "IA" singular — sujeito de
// quase toda manchete de IA — fazia par com qualquer adjetivo da lista até 40
// chars adiante: "IA revela falhas escondidas há mais de 10 anos no PHP"
// (canaltech, notícia de segurança) caiu em USE MELHOR e o editor cortou.
// Mesmo raciocínio do "escondid[ao]s" plural abaixo: a lista de descoberta é
// de várias IAs, nunca da "IA" genérica.
const DISCOVERY_LISTICLE_NOUN = "(?:ferramentas?|apps?|ias|intelig[êe]ncias?\\s+artificiais?|plataformas?)";
// #5995 (05/10/2026): "escondid[ao]s" só no PLURAL. No singular o adjetivo
// qualifica um objeto da notícia, não uma lista de ferramentas — "Comando
// escondido em laudo para influenciar IA é encontrado no TJRN" (260915) caía
// em USE MELHOR e o editor moveu pra RADAR; mesma forma em "Professor coloca
// prompt escondido…" e "Você já usou IA escondido?". Corpus: 1 melhoria, 0
// regressões.
const DISCOVERY_LISTICLE_ADJ =
  "(?:pouco\\s+conhecid[ao]s?|menos\\s+conhecid[ao]s?|desconhecid[ao]s?|que\\s+voc[êe]\\s+n[ãa]o\\s+conhece|escondid[ao]s)";
const DISCOVERY_LISTICLE_RE = new RegExp(
  `\\b${DISCOVERY_LISTICLE_NOUN}\\b.{0,40}\\b${DISCOVERY_LISTICLE_ADJ}\\b|\\b${DISCOVERY_LISTICLE_ADJ}\\b.{0,40}\\b${DISCOVERY_LISTICLE_NOUN}\\b`,
  "i",
);

// #5995 (modo de falha 2, isTutorialByKeyword calibrado pro inglês/imperativo-BR
// já existente, mas cego pro how-to em PT-BR na forma de listicle/pergunta):
// lista de verbos acionáveis compartilhada entre "aprenda a <verbo>" (já
// existente) e o novo "como <verbo>" — mesma lista + `treinar`/`transformar`,
// que apareceram nos casos reais medidos (#5995: "Como treinar oratória com
// ChatGPT", "Como transformar uma planilha bagunçada em gráficos com
// ChatGPT"). Superset conservador: exige um dos verbos abaixo IMEDIATAMENTE
// após "como"/"aprenda a" — não casa em "Como a IA está mudando X" (informativo,
// não instrutivo) porque "a" não está na lista.
const TUTORIAL_ACTION_VERBS_PT =
  // #5995 (05/10/2026): `personalizar` — "veja-como-personalizar-terminal"
  // (261005, slug, ver SLUG_HOWTO_RE).
  "usar|criar|fazer|configurar|implementar|construir|desenvolver|instalar|montar|rodar|treinar|transformar|explorar|personalizar";

// #9958 (09/10/2026): "como transcrever|resumir" — "Chega de ouvir áudio: como
// transcrever WhatsApp e resumir reuniões com IA" (exame.com, 261009), movido
// RADAR → USE MELHOR pelo editor; caía em noticias-default. Só no TÍTULO e
// nunca depois de vírgula: no summary, ", como resumir matérias" é "tal como"
// (enumeração de recurso), não how-to — medido no replay (#9882) contra
// "Gemini no Chrome chega ao Brasil…" (260611, RADAR), que regredia quando
// os verbos entraram em TUTORIAL_ACTION_VERBS_PT (que vale título+summary).
//
// #5995/#10163 (14/10/2026, direção RADAR → USE MELHOR decidida pelo editor):
// mais verbos de USO pelo leitor final, cada um com caso real que o editor
// publicou em USE MELHOR e que caía em noticias-default/tie-breaker radar —
// "Como gravar, transcrever e resumir reuniões com IA" (260915), "…entenda o
// viés de bajulação e como obter respostas críticas" (260904), "…Como passar
// pela triagem sem tentar 'enganar' a IA" (260728), "…saiba como salvar o seu"
// (260929), "…o que você está entregando de graça para a IA e como se
// proteger" (261014). Mesma restrição (só título, nunca depois de vírgula).
// Medição no PR: gabarito #8419 (02-reviewed.md) 0 regressões.
// (Regex único original, dividido no #10275 abaixo:
//  /(?<!,\s*)\bcomo\s+(?:transcrever|resumir|gravar|obter|passar|salvar|se\s+proteger)\b/i)
// #10275: os verbos de #10163 (gravar|obter|passar|salvar|se proteger) são
// ambíguos sob type_hint noticia/opiniao — "Como salvar o jornalismo da IA" é
// ensaio/notícia, não guia. Com esse hint, só valem quando o "como" vem
// precedido de marcador de chamada ao leitor ("saiba|veja|entenda|descubra|
// aprenda|confira|e como"): "…entregando de graça para a IA e como se
// proteger" (g1, 261014, type_hint=noticia, USE MELHOR) segue positivo.
// transcrever|resumir (#9958) ficam de fora do guard — escopo do #10163 só.
const TITLE_HOWTO_EXTRA_10163_RE = /(?<!,\s*)\bcomo\s+(?:gravar|obter|passar|salvar|se\s+proteger)\b/i;
const TITLE_HOWTO_EXTRA_PRE_9958_RE = /(?<!,\s*)\bcomo\s+(?:transcrever|resumir)\b/i;
const TITLE_HOWTO_READER_MARKER_RE =
  /(?<!,\s*)\b(?:saiba|veja|entenda|descubra|aprenda|confira|e)\s+como\s+(?:gravar|obter|passar|salvar|se\s+proteger)\b/i;

function isNewsHint(typeHint: string | null | undefined): boolean {
  return typeHint === "noticia" || typeHint === "opiniao";
}

function hasTitleHowToExtra(title: string, typeHint: string | null | undefined): boolean {
  if (TITLE_HOWTO_EXTRA_PRE_9958_RE.test(title)) return true;
  if (!TITLE_HOWTO_EXTRA_10163_RE.test(title)) return false;
  return !isNewsHint(typeHint) || TITLE_HOWTO_READER_MARKER_RE.test(title);
}

const TUTORIAL_KEYWORDS_RE = new RegExp(
  "\\b(cookbook|crash course|passo a passo|walkthrough|hands[- ]on|guia (passo a passo|pr[aá]tico|completo))\\b" +
    "|\\btutorial:?\\s" +
    "|\\bhow[- ]to\\s+(build|create|deploy|train|fine[- ]?tune|implement|use|choose|pick|select|decide)\\b" +
    "|\\bbuild (your )?(first|own)\\s" +
    "|\\bguide\\s+(to|for)\\b" +
    "|\\btechniques?\\s+for\\b" +
    "|\\bpatterns?\\s+for\\b" +
    "|\\b(run|deploy|install)\\s+\\S[^.\\n]{0,60}\\b(in one|with one|in a single|with a single)\\s+(command|step|line)\\b" +
    // #5995 (260828): lookahead ampliado para tolerar sufixo de veículo
    // scrapado ("...; veja como - Canaltech") — antes só reconhecia
    // fim-de-string/quebra/pontuação final, deixando escapar títulos com
    // " - Fonte" anexado após "veja como".
    "|\\b(?:veja|saiba|descubra)\\s+como\\b(?=\\s*(?:$|\\n|[.!?]|[-–—|]))" +
    "|\\bveja\\s+o\\s+prompt\\b" +
    `|\\baprenda\\s+a\\s+(?:${TUTORIAL_ACTION_VERBS_PT})\\b` +
    // #5995: "Como <verbo acionável>" — imperativo direto no início da
    // manchete PT-BR ("Como treinar oratória com ChatGPT: 15 prompts para
    // falar melhor", "Como transformar uma planilha bagunçada em gráficos
    // com ChatGPT"). Ancorado no verbo (não em posição do título) pra também
    // cobrir "...; veja como usar" — mas o gate real contra falso-positivo é
    // a lista fechada de verbos: "Como a IA vai mudar X" não casa (mudar/vai
    // não estão na lista).
    // #11116 (261023): o objeto não pode ser falha/vulnerabilidade/brecha —
    // aí "explorar"/"usar" é EXPLORAR UM ATAQUE, não ensinar o leitor. Caso
    // real: summary "…ajudaram pesquisadores a descobrir como explorar falhas
    // de segurança presentes no PHP…" (canaltech, notícia) caiu em USE MELHOR
    // e o editor cortou.
    `|\\bcomo\\s+(?:${TUTORIAL_ACTION_VERBS_PT})\\b(?!\\s+(?:(?:as|os|essas|esses|suas|seus)\\s+)?(?:falhas?|vulnerabilidades?|brechas?|exploits?)\\b)` +
    "|\\bo\\s+que\\s+[ée]\\s+.{0,60}?\\be\\s+\\d+\\s+(maneiras|formas|jeitos)\\s+de\\s+(usar|utilizar)\\b" +
    // #5995: "N prompts para <algo>" — listicle de prompts acionáveis
    // ("11 prompts para foto profissional no ChatGPT e outras IAs").
    "|\\b\\d+\\s+prompts?\\s+para\\b" +
    // #5995: "N formas/maneiras/jeitos de <verbo>" sem o prefixo "o que é X e"
    // exigido pelo padrão acima — cobre listicle solto ("6 formas de assinar
    // o Claude mais barato e pagar menos pelo Pro").
    // #5995 (260828): admite até 2 palavras (tipicamente adjetivo) entre o
    // substantivo e "de" — "7 formas inteligentes de usar IA na liderança"
    // não batia porque "inteligentes" ficava entre "formas" e "de".
    "|\\b\\d+\\s+(formas|maneiras|jeitos)(?:\\s+\\w+){0,2}\\s+de\\b" +
    // #5995 (260828): "Try these N X to Y" — listicle acionável em inglês,
    // mesma classe de "N prompts para"/"N formas de" mas sem o número logo
    // após o substantivo. Caso real: "Try these 3 Google AI tools to help
    // find your next job." Exige "to" até 60 chars depois (achado do review
    // independente do PR #6556: sem essa exigência, "Try these N X" batia em
    // qualquer contagem, mais permissivo do que o próprio comentário sugere).
    "|\\btry\\s+these\\s+\\d+\\b[^.\\n]{0,60}\\bto\\b" +
    // #5995: "N aplicações práticas de/do/da <produto>" — listicle de casos de
    // uso acionáveis ("9 aplicações práticas do ChatGPT Work").
    "|\\b\\d+\\s+aplica[çc][õoe]es\\s+pr[áa]ticas?\\s+(de|do|da)\\b" +
    "|\\bentenda\\s+as\\s+diferen[çc]as\\s+entre\\b" +
    "|\\bquando\\s+usar\\s+cada\\s+um\\b" +
    "|\\b(choosing|picking|selecting|deciding)\\s+(a|an|the|between|which|what)\\b" +
    "|\\b(escolhendo|decidindo)\\s+(a|o|um|uma|entre|qual)\\b",
  "i",
);

// #5995 (05/10/2026): guia de USO de ferramenta pelo TÍTULO — critério do
// editor de 01/10 ("aprender a usar melhor uma ferramenta, como leitor final →
// USE MELHOR") e de 17/09 ("listicle de dicas/prompts em portal de notícias →
// USE MELHOR"). Cada alternativa tem caso real movido RADAR/LANÇAMENTO → USE
// MELHOR pelo editor e foi medida contra o corpus inteiro (ver PR):
//   - contagem por extenso + "prompts para|que" — "Três prompts que ajudam em
//     processos seletivos…" (260909); algarismo + "prompts para" já vive em
//     TUTORIAL_KEYWORDS_RE;
//   - "N dicas|ideias|truques para|de usar|utilizar" — "Prompt para foto de
//     perfil do Instagram: 10 ideias para usar no ChatGPT" (261005);
//   - "getting the most out of" / "aproveitar ao máximo" — "Getting the most
//     out of Opus 5.5 in Claude and Claude Code" (260924);
//   - "N ways to <verbo>" — "7 ways to kick-start back to school using Gemini
//     in Workspace" (260831, blog.google; sem isto caía em LANÇAMENTO por
//     domínio oficial). "N ways {sujeito} {verbo}" ("4 ways Gemini makes…")
//     não casa: exige "to" logo depois de "ways".
// Só o TÍTULO, de propósito: a 1ª tentativa olhava o summary também e casava
// em resumo de notícia comum ("Busca clássica vai ser trocada por IA?",
// "Notion vai fechar seu app de e-mail") — revertida. Testado e deixado de
// fora por regredir contra o corpus: "N prompts do ChatGPT para…", "melhores
// prompts", "^Prompts para…", "N dicas para <qualquer verbo>" (16 itens desse
// formato que o editor manteve em RADAR sem mover).
//
// Fixes do review (PR #9649): cada alternativa precisa ter forma de GUIA
// (imperativo, 2ª pessoa, "como/how to"), não só conter a expressão — senão
// notícia que a MENCIONA vira tutorial:
//   - "aproveitar ao máximo"/"get the most out of" só em "como|para aproveitar",
//     "aproveite ao máximo", "how to get" ou "Getting…" abrindo o título/frase.
//     "Empresas brasileiras não conseguem aproveitar ao máximo a IA, aponta
//     pesquisa" e "Companies struggle to get the most out of AI agents" não
//     casam; "New Gemini features to help you get the most out of your day"
//     (blog.google) segue LANÇAMENTO;
//   - "N ways to <verbo>" só com verbo de USO (lista fechada) — "3 ways to think
//     about the AI bubble" (opinião) não casa;
//   - "N prompts que…" é anulado por atribuição de reportagem no título
//     (NEWS_REPORT_TITLE_RE) — "Três prompts que quebraram a segurança do
//     ChatGPT, segundo pesquisadores" relata um achado, não ensina a usar.
//     Só nessa alternativa: aplicada às demais, a exclusão rebaixava "5 dicas
//     para usar o ChatGPT melhor, segundo ele mesmo" (260723), que o critério
//     de 17/09 do editor põe em USE MELHOR.
const PT_LISTICLE_COUNT = "(?:\\d+|dois|duas|tr[êe]s|quatro|cinco|seis|sete|oito|nove|dez)";
const EN_WAYS_TO_USAGE_VERBS =
  "use|get|make|try|build|boost|save|start|kick-start|organize|create|improve|prep|plan|learn|write|master|automate|customize|personalize|level\\s+up|speed\\s+up";
const USAGE_GUIDE_TITLE_RE = new RegExp(
  `\\b${PT_LISTICLE_COUNT}\\s+prompts?\\s+para\\b` +
    `|\\b${PT_LISTICLE_COUNT}\\s+(?:dicas|ideias|truques)\\s+(?:para|de)\\s+(?:usar|utilizar)\\b` +
    "|(?:^|[:—–|]\\s*)getting\\s+the\\s+most\\s+out\\s+of\\b|\\bhow\\s+to\\s+get\\s+the\\s+most\\s+out\\s+of\\b" +
    "|\\b(?:como|para)\\s+aproveitar\\s+ao\\s+m[áa]ximo\\b|\\baproveite\\s+ao\\s+m[áa]ximo\\b" +
    `|\\b\\d+\\s+ways\\s+to\\s+(?:${EN_WAYS_TO_USAGE_VERBS})\\b`,
  "i",
);
const PROMPTS_QUE_TITLE_RE = new RegExp(`\\b${PT_LISTICLE_COUNT}\\s+prompts?\\s+que\\b`, "i");
// Atribuição típica de reportagem ("segundo X", "aponta pesquisa", "revela").
const NEWS_REPORT_TITLE_RE = /\b(?:segundo|pesquisadores?|revelam?|apontam?|estudo|levantamento)\b/i;

// #5995/#10163 (14/10/2026, direção RADAR → USE MELHOR decidida pelo editor:
// "how-to/listicle em PT para usuário final que hoje cai em noticias-default").
// Formas de GUIA em PT-BR pelo TÍTULO, cada uma com caso real publicado em USE
// MELHOR (gabarito #8419: seção final em 02-reviewed.md):
//   - "N funções de/do/da" — "Sete funções de IA no celular para facilitar a
//     rotina" (260716);
//   - "por onde começar" — "IA para iniciantes: por onde começar do zero" (260702);
//   - "testei/testamos N ferramentas|IAs|apps|plataformas" — "IA para criar
//     apps: testei 7 ferramentas" (260702);
//   - "conheça [N] ferramentas|apps|IAs que" — "IA para estudos: conheça
//     ferramentas que podem ajudar a aprender melhor" (260902);
//   - "<X> na prática:" — "Lovable na prática: o guia para profissionais
//     criarem apps…" (260806).
// Testado e deixado de fora por regredir no corpus (ver PR): "N coisas que"
// ("Sete coisas que você nunca deve digitar no ChatGPT" é RADAR), "N melhores
// ferramentas/IAs" (4 rankings que o editor manteve em RADAR), "cursos
// gratuitos" e "como se inscrever" (vagas/residência de universidade em RADAR).
// "^Como funciona o/a <recurso>" acertaria 2 casos publicados em USE MELHOR
// ("Como funciona a memória do Claude?", 260928), mas contradiz o guard
// existente de test/5995-regression-guard.test.ts ("Como funciona a nova versão
// do ChatGPT" → notícia) e o gabarito do Stage 1 — fica pra decisão à parte.
const PT_USER_GUIDE_TITLE_RE = new RegExp(
  `\\b${PT_LISTICLE_COUNT}\\s+fun[çc][õo]es\\s+(?:de|do|da)\\b` +
    "|\\bpor\\s+onde\\s+come[çc]ar\\b" +
    `|\\btest(?:ei|amos)\\s+${PT_LISTICLE_COUNT}\\s+(?:ferramentas|ias|apps|plataformas)\\b` +
    "|\\bconhe[çc]a\\s+(?:\\d+\\s+)?(?:ferramentas|apps|ias)\\s+que\\b" +
    "|\\bna\\s+pr[áa]tica:",
  "i",
);

// #10275: PT_USER_GUIDE_TITLE_RE rodava antes do check de type_hint em
// isNewsNotTutorial e vencia o rótulo de notícia do pesquisador. Com hint
// noticia/opiniao:
//   - "<X> na prática:" é rubrica editorial comum de reportagem ("IA na
//     prática: bancos já usam agentes…") — não vale; o caso real positivo
//     ("Lovable na prática: o guia…", 260806) não tem type_hint;
//   - as demais alternativas são anuladas por verbo de anúncio/reportagem no
//     título ("Samsung anuncia sete funções de IA do Galaxy S27"). "Sete
//     funções de IA no celular para facilitar a rotina" (260716, noticia, USE
//     MELHOR) e "IA para estudos: conheça ferramentas que…" (260902, noticia)
//     não têm esses verbos e seguem positivos.
const PT_GUIDE_NA_PRATICA_RE = /\bna\s+pr[áa]tica:/i;
const PT_GUIDE_NEWS_VERB_RE =
  /\b(?:anuncia(?:m|ram)?|lan[çc]a(?:m|ram)?|apresenta(?:m|ram)?|revela(?:m|ram)?|divulga(?:m|ram)?|libera(?:m|ram)?|estreia(?:m)?|ganha(?:m|ram)?|recebe(?:m|ram)?|traz(?:em)?|testa(?:m|ram)?|segundo|aponta(?:m)?)\b/i;

function isPtUserGuideTitle(title: string, typeHint: string | null | undefined): boolean {
  if (!PT_USER_GUIDE_TITLE_RE.test(title)) return false;
  if (!isNewsHint(typeHint)) return true;
  if (PT_GUIDE_NEWS_VERB_RE.test(title)) return false;
  // Só "na prática:" casou → rubrica de reportagem sob hint de notícia.
  const withoutNaPratica = title.replace(new RegExp(PT_GUIDE_NA_PRATICA_RE.source, "gi"), " ");
  return PT_USER_GUIDE_TITLE_RE.test(withoutNaPratica);
}

function isUsageGuideTitle(title: string, typeHint?: string | null): boolean {
  return (
    USAGE_GUIDE_TITLE_RE.test(title) ||
    isPtUserGuideTitle(title, typeHint) ||
    (PROMPTS_QUE_TITLE_RE.test(title) && !NEWS_REPORT_TITLE_RE.test(title))
  );
}

// #5995 (05/10/2026): "como <verbo acionável>" no SLUG da URL. Portal PT-BR
// (canaltech sobretudo) encurta a manchete e deixa o how-to só no slug:
// "Claude Code ganha suporte a mods" → `…-veja-como-personalizar-terminal-e-mais/`
// (261005); "O que é o Canvas do ChatGPT e como ele funciona?" →
// `…/o-que-e-chatgpt-canvas-e-como-usar/` (260825). Mesma lista fechada de
// verbos do "como <verbo>" do título (TUTORIAL_ACTION_VERBS_PT) — "como-
// funciona"/"como-sera" não casam.
//
// Fixes do review (PR #9649):
//   - olha só o ÚLTIMO segmento não-numérico do path (sem .ghtml/.html), nunca
//     os diretórios — uma seção `/como-fazer/` não transforma todo item dela
//     em tutorial; `sympla…/ia-produtividade-como-usar-…/3530019` (id numérico
//     no fim) segue positivo;
//   - com type_hint noticia/opiniao, "como <verbo>" logo depois de verbo de
//     deliberação/reportagem ("discute|debate|define|decide|avalia|estuda|
//     analisa|propõe|regulamenta|investiga|questiona como usar") é pergunta
//     indireta de notícia, não chamada ao leitor — "stf-discute-como-usar-ia-
//     em-julgamentos" não casa; "…-veja-como-personalizar-terminal…" e
//     "chega-de-decorar-formulas-como-usar-…" (notícias, USE MELHOR no
//     gabarito) seguem positivos. Lista NEGATIVA de propósito: a alternativa
//     positiva (só "veja|saiba|aprenda|confira como" ou "como-" no início)
//     perdia o caso michelfabiano (260814) no corpus.
const SLUG_HOWTO_RE = new RegExp(`\\bcomo\\s+(?:${TUTORIAL_ACTION_VERBS_PT})\\b`, "i");
const SLUG_NEWS_DELIBERATION_RE = new RegExp(
  "\\b(?:discut|debat|defin|decid|avali|estud|analis|prop[õo]|regulament|investig|question|vot)[a-zà-ú]*\\s+" +
    `como\\s+(?:${TUTORIAL_ACTION_VERBS_PT})\\b`,
  "i",
);

/** Último segmento não-numérico do path, sem extensão de página, com `-`/`_` → espaço. */
function lastSlugSegment(url: string): string {
  const segs = rawUrlSlug(url)
    .split("/")
    .map((s) => s.replace(/\.(?:s?html?|ghtml|php|aspx?)$/i, ""))
    .filter((s) => s !== "" && !/^\d+$/.test(s));
  return (segs.at(-1) ?? "").replace(/[-_]+/g, " ").trim();
}

function hasHowToSlug(url: string, typeHint: string | null | undefined): boolean {
  const slug = lastSlugSegment(url);
  if (!SLUG_HOWTO_RE.test(slug)) return false;
  if (typeHint === "noticia" || typeHint === "opiniao") return !SLUG_NEWS_DELIBERATION_RE.test(slug);
  return true;
}

function isTutorialByKeyword(article: Article): boolean {
  const hay = `${article.title ?? ""}\n${article.summary ?? ""}`;
  // #14531: ação no título com chamada ao leitor; deliberação jornalística
  // ("Governo discute como configurar") não é instrução prática. Hint isolado
  // fica para o desempate semântico, junto com hands_on.
  return (
    (!SLUG_NEWS_DELIBERATION_RE.test(article.title ?? "") &&
      /(?:^|:\s*|[;!?]\s*|\be\s+)como\s+(?:analisar|desligar|desligá-la|ativar|configurar)\b/i.test(article.title ?? "")) ||
    TUTORIAL_KEYWORDS_RE.test(hay.replace(new RegExp(SLUG_NEWS_DELIBERATION_RE.source, "gi"), "")) ||
    DISCOVERY_LISTICLE_RE.test(hay) ||
    isUsageGuideTitle(article.title ?? "", article.type_hint) ||
    hasTitleHowToExtra(article.title ?? "", article.type_hint) ||
    hasHowToSlug(article.url ?? "", article.type_hint)
  );
}

// #13845 (decisão do editor de 25/11/2026, /diaria-desbloqueia): conteúdo que
// propõe uma AÇÃO CONCRETA ao leitor vai ao USE MELHOR mesmo sendo notícia de
// lançamento — refina o "Tutorial de verdade, não cobertura" (#1798). Caso real
// 261123: "O que o Gemini sabe sobre você? Veja como acessar e apagar a memória
// da IA" (canaltech) caiu em noticias-default → tie-breaker radar, e o editor o
// moveu para USE MELHOR no gate 4. Nenhum sinal existente casava: o "veja como"
// não é terminal e acessar/apagar não estão em TUTORIAL_ACTION_VERBS_PT.
//
// O sinal exige as DUAS metades da decisão — "o que fazer" e "onde":
//   1. o QUÊ, no título: chamada ao leitor + verbo de controle/ação
//      ("veja|saiba|descubra|aprenda|confira|entenda|e como <verbo>", ou
//      "como <verbo>" abrindo o título/frase). Lista fechada de verbos de
//      ação do usuário sobre a própria conta/dado/configuração; verbos de
//      mudança genérica ("mudar", "funcionar") ficam de fora — "Veja como a IA
//      vai mudar X" não casa (o "a" quebra o "como <verbo>");
//   2. o ONDE, no título ou no summary: painel, configuração, ajustes, menu,
//      opção, botão, aba, conta, perfil, histórico, privacidade, aplicativo ou
//      instrução explícita ("clique", "toque", "acesse", "selecione").
// Título com "veja como/como usar" sem o ONDE no texto segue no RADAR
// (contraexemplo pedido pelo editor). O objeto não pode ser falha/
// vulnerabilidade (mesmo guard do #11116: quem age é o atacante, não o leitor).
// Summary de feed chega com entidades cruas ("configura&ccedil;&atilde;o") —
// decodificado só para o teste, nunca gravado.
const READER_ACTION_VERBS_PT =
  "acessar|apagar|excluir|deletar|desativar|ativar|desligar|limpar|consultar|editar|bloquear|desbloquear|impedir|" +
  "gerenciar|ajustar|alterar|remover|ocultar|esconder|recuperar|exportar|baixar|revisar|verificar|habilitar|" +
  "desabilitar|controlar|restringir|silenciar|pausar|cancelar|ver|encontrar|descobrir|trocar|liberar|proteger|evitar|" +
  "adicionar|definir|cadastrar";
const READER_ACTION_OBJECT_GUARD = "(?!\\s+(?:(?:as|os|essas|esses|suas|seus)\\s+)?(?:falhas?|vulnerabilidades?|brechas?|exploits?)\\b)";
const READER_ACTION_TITLE_RE = new RegExp(
  `(?:\\b(?:veja|saiba|descubra|aprenda|confira|entenda|e)\\s+|(?:^|[:?!.;—–|]\\s*))como\\s+(?:${READER_ACTION_VERBS_PT})\\b${READER_ACTION_OBJECT_GUARD}`,
  "i",
);
const READER_ACTION_WHERE_RE =
  /\b(?:pain[ée]is|painel|configura[çc](?:[ãa]o|[õo]es)|ajustes?|menus?|op[çc](?:[ãa]o|[õo]es)|bot[ãa]o|aba|conta|perfil|hist[óo]rico|privacidade|aplicativo|busca|prefer[êe]ncias|instru[çc][õo]es\s+personalizadas|clique|toque|acesse|selecione)\b/i;

// #16640: "Como <criar algo> ... com o <produto>?" — o próprio produto é o
// "onde". Caso real 261224: "Como clonar a voz com o Gemini?" (canaltech). Só
// título, com a ferramenta numa lista fechada; golpe/fraude no título é
// reportagem sobre abuso, não convite ao leitor.
// #16706: a ferramenta fecha a oração (com versão ou um complemento de modo).
// Se o título continua com outra coisa ("... com o ChatGPT virou meta"), é
// reportagem sobre o assunto.
const CREATION_WITH_TOOL_TITLE_RE =
  /(?:\b(?:veja|saiba|descubra|aprenda|confira|entenda|e)\s+|(?:^|[:?!.;—–|]\s*))como\s+(?:clonar|criar|gerar|transformar|montar)\b(?:(?!\b(?:falhas?|vulnerabilidades?|brechas?|exploits?)\b)[^:?!.;|])*?\b(?:com|usando|no|na|pelo|pela)\s+(?:o\s+|a\s+)?(?:chatgpt|gemini|claude|copilot|notebooklm|google\s+ai\s+studio|ai\s+studio|midjourney|canva|perplexity|grok|meta\s+ai|sora|veo)\b(?:\s+(?:\d[\w.]*|flash|pro|live|design|images?))*(?:\s+(?:de\s+gra[çc]a|gr[áa]tis|passo\s+a\s+passo|no\s+celular|em\s+(?:\d+|poucos)\s+(?:passos|minutos|segundos)))*\s*(?=$|[?!.,:;|(—–]|\s-\s)/i;
const CREATION_ABUSE_TITLE_RE = /\b(?:golpe|golpistas?|fraude|criminosos?|hackers?|deepfakes?)\b/i;

function proposesCreationWithTool(title: string): boolean {
  return CREATION_WITH_TOOL_TITLE_RE.test(title) && !CREATION_ABUSE_TITLE_RE.test(title);
}

// #17337: lista de ferramentas ("N ferramentas/apps/IAs") que propõe teste ao
// leitor. Caso real 261228 (Exame): "Cinco ferramentas de IA para testar no
// recesso". As duas metades são exigidas: a lista no título E o convite, no
// título ("... para testar") ou no summary ("veja como testar ..."). "usar" fica
// de fora: no corpus, o único título "N ferramentas ... para usar" (261013,
// "no seu negócio") foi aprovado no RADAR. Ranking ("as 10 melhores") não casa
// (#3987).
const TOOL_LIST_NOUN =
  "(?:ferramentas?|apps?|aplicativos?|IAs|intelig[êe]ncias\\s+artificiais|assistentes|chatbots|plataformas|sites)";
const TOOL_LIST_COUNT =
  "(?:\\d{1,2}|duas|dois|tr[êe]s|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|quinze|vinte)";
// Entre o número e o substantivo cabe um adjetivo ("cinco novas ferramentas").
const TOOL_LIST_TITLE_SRC = `(?<![\\wÀ-ú.,$])${TOOL_LIST_COUNT}\\s+(?:(?!melhores\\b)[a-zà-ú-]+\\s+)?${TOOL_LIST_NOUN}(?![\\wÀ-ú])`;
const TOOL_LIST_TITLE_RE = new RegExp(TOOL_LIST_TITLE_SRC, "i");
const TOOL_LIST_RANKING_RE = /(?<![\wÀ-ú])(?:melhores|best|top\s+\d+)(?![\wÀ-ú])/i;
// "para testar" colado ao substantivo (com "de IA"/"grátis" no meio) e sem
// objeto depois: "3 ferramentas para testar modelos" é ferramenta de teste.
const TOOL_LIST_TRY_TITLE_RE = new RegExp(
  `${TOOL_LIST_TITLE_SRC}(?:\\s+(?:de\\s+(?:IA|intelig[êe]ncia\\s+artificial)|gratuit[ao]s|gr[áa]tis|nov[ao]s))*` +
    `\\s+para\\s+(?:voc[êe]\\s+)?(?:testar|experimentar)` +
    `(?=\\s*(?:$|[?!.,:;|(—–-]|(?:no|na|nos|nas|neste|nesta|em|hoje|agora|de\\s+gra[çc]a|antes|durante|e)(?![\\wÀ-ú])))`,
  "i",
);
const TOOL_LIST_TRY_SUMMARY_RE = /(?<![\wÀ-ú])(?:veja|saiba|aprenda|confira)\s+como\s+(?:testar|experimentar)(?![\wÀ-ú])/i;

function proposesToolListTrial(article: Article): boolean {
  const title = article.title ?? "";
  if (!TOOL_LIST_TITLE_RE.test(title) || TOOL_LIST_RANKING_RE.test(title)) return false;
  return (
    TOOL_LIST_TRY_TITLE_RE.test(title) ||
    TOOL_LIST_TRY_SUMMARY_RE.test(decodeHtmlEntities(article.summary ?? ""))
  );
}

/**
 * #13845: o texto do item diz ao leitor o que fazer (verbo de ação no título) e
 * onde (painel/configuração/passo no título ou no summary). A ferramenta
 * nomeada (#16640) ou a lista de ferramentas com teste proposto (#17337)
 * fazem o papel do "onde". Puro.
 */
export function proposesReaderAction(article: Article): boolean {
  const title = article.title ?? "";
  if (proposesCreationWithTool(title)) return true;
  if (proposesToolListTrial(article)) return true;
  if (!READER_ACTION_TITLE_RE.test(title)) return false;
  const hay = decodeHtmlEntities(`${title}\n${article.summary ?? ""}`);
  return READER_ACTION_WHERE_RE.test(hay);
}

/**
 * Check se uma URL bateria com a whitelist oficial de LANÇAMENTOS
 * (sem considerar título). Usado por `scripts/validate-lancamentos.ts`
 * (#160) pra garantir que a seção LANÇAMENTOS do MD final só tem
 * links de domínio oficial.
 *
 * Não reaplica overrides (deal/scholarship/research) — só valida o
 * gate inicial de domínio. Dúvida = noticias.
 */
export function isOfficialLancamentoUrl(url: string): boolean {
  const { host, full } = hostAndPath(url);
  if (!host) return false;
  return (
    LANCAMENTO_DOMAINS.has(host) ||
    LANCAMENTO_PATTERNS.some((p) => p.test(full))
  );
}

/**
 * Classifica um artigo em uma categoria editorial.
 *
 * Ordem de avaliacao (primeira regra que bater vence):
 *  -1. Video -- YouTube/Vimeo tem precedencia absoluta sobre tudo.
 *   0. Tutorial por dominio dedicado (TUTORIAL_DOMAINS).
 *   0. Tutorial por pattern dedicado (TUTORIAL_PATTERNS).
 *   1. Pesquisa por dominio dedicado (PESQUISA_DOMAINS) + filtro arXiv.
 *   1. Pesquisa por pattern (PESQUISA_PATTERNS) + filtro arXiv.
 *  1b. Tutorial por keyword no titulo/summary (isTutorialByKeyword)
 *      -- vem depois de pesquisa pra evitar falso positivo em papers.
 *  1c. Tutorial por dominio extra com padrao de tutorial (isTutorialByDomainExtra).
 *  1c. Tutorial por titulo extra em dominio oficial (isTutorialByTitleExtra).
 *   2. Lancamento (dominio/pattern oficial), com overrides internos em ordem:
 *      a. Caminho /research/ -> pesquisa.
 *      b. Business deal (DEAL_PATTERNS) -> noticias.
 *      c. Anuncio nao-produto (bolsa/grant/fellowship) -> noticias.
 *      d. Update incremental (UPDATE_PATTERNS) -> noticias.
 *         IMPORTANTE: UPDATE_PATTERNS e avaliado ANTES de RESEARCH_IN_LAUNCH_DOMAIN.
 *         Titulo como An update on our research toward AGI vira noticias,
 *         nao pesquisa -- update ganha de research nesse conflito.
 *      e. Titulo com keyword de pesquisa (RESEARCH_IN_LAUNCH_DOMAIN) -> pesquisa.
 *      f. Default -> lancamento.
 *   3. type_hint pesquisa (quando dominio nao e jornalistico).
 *   4. Default -> noticias.
 */
/**
 * #5995 item 3 (modo de falha 1): título de post NÃO-produto em domínio
 * oficial → true (caller rebaixa para `noticias`). Sete classes medidas no
 * corpus (34 casos lancamento→radar do #5995 + 2 do #6440):
 *   1. Marco/celebração      — "Celebrating one billion Gemma downloads"
 *   2. Relatório/estado-arte — "State of Open Models: Summer 2026 Observations"
 *   3. Opinião/thought-lead. — "...Is Becoming an Investable Asset Class"
 *   4. Roundup de porta-vozes— "Omni experts share what excites them most"
 *   5. Oferta promocional    — "Start the semester with one year of Gemini, on us"
 *   6. Expansão de programa  — "Bringing ChatGPT for Teachers to more US school
 *      districts" (#6440, 260828) — expandir alcance de um programa já
 *      existente pra mais entidades (distritos/regiões/países), não lançar
 *      produto novo.
 *   7. Piloto/programa-piloto— "Piloting the world's first double-blind AI
 *      evaluations" (#6440, 260828) — testar um PROCESSO/programa (avaliação,
 *      metodologia), não disponibilizar um produto.
 *
 * Guard anti-falso-positivo: título com verbo de anúncio explícito
 * (introducing/announcing/launching/unveils/...) NUNCA é demovido por aqui —
 * "Introducing Gemma 4: celebrating 100M users" continua lançamento.
 */
const NON_PRODUCT_OFFICIAL_PATTERNS: RegExp[] = [
  /\bcelebrat(?:e|es|ing|ion)\b/i,
  /\bmilestone\b/i,
  /\binside the [\w-]+verse\b/i,
  /\bstate of\b/i,
  /\bobservations\b/i,
  /\bis becoming an?\b/i,
  /\bexpanding\b[^\n]{0,50}\bas the\b/i,
  /\bexperts share\b/i,
  /\bwhat excites\b/i,
  /\bon us\b/i,
  /\boffering\b/i,
  // #6440: "Bringing X to more {districts/regions/countries/...}" — expansão
  // de alcance de programa existente, não lançamento de produto.
  /\bbringing\b[^\n]{0,60}\bto more\b/i,
  // #6440: "Piloting X" — piloto de processo/programa/avaliação.
  /\bpiloting\b/i,
  // #5995 (rodada 260828, resíduo real medido no corpus): "Ask an AI expert:
  // X" — série editorial de Q&A explicativo do blog.google, não anúncio.
  // Caso real: "Ask an AI expert: What exactly is the full stack?".
  /\bask\s+an?\s+(ai\s+)?expert\b/i,
  // #5995 (260828): "the next era of X" — framing de visão/relatório, não
  // produto específico. Caso real: "Advancing the next era of national
  // science" (openai.com/index). Conservador: exige a frase completa "the
  // next era of" — não pega "a new era" nem "next generation" isolados.
  /\bthe\s+next\s+era\s+of\b/i,
  // #11119/#11183: o padrão de divulgação de segurança NÃO mora aqui — ver
  // isSecurityDisclosureTitle abaixo (roda depois do short-circuit de type_hint).
];

// #11119: divulgação de incidente/vulnerabilidade de segurança em domínio
// oficial é notícia, não produto que o leitor usa. Casos reais movidos pelo
// editor LANÇAMENTOS → RADAR: "Patch the Planet: global response coordination
// as agents uncover critical vulnerabilities" (openai.com, 261022, decidido
// pelo tie-breaker) e "Security incident disclosure — July 2026"
// (huggingface.co, 260720) — nos dois o agent pesquisador marcou
// type_hint ausente/"noticia", nunca "lancamento".
//
// #11183: fora de NON_PRODUCT_OFFICIAL_PATTERNS de propósito. Aquele array roda
// ANTES do short-circuit `type_hint === "lancamento"`, e "vulnerabilities" é
// genérico o bastante para aparecer no título de uma ferramenta de segurança
// sem verbo de anúncio ("Automated security reviews in Claude Code: catch
// vulnerabilities before you ship") — o agent confirmando lançamento tem que
// vencer. Mesma posição de isHowCollectiveReportTitle. O guard de verbo de
// anúncio (LAUNCH_VERB_TITLE_RE) continua valendo para o caso sem type_hint.
const SECURITY_DISCLOSURE_TITLE_RE = /\b(?:security\s+incident|(?:coordinated\s+)?disclosure|vulnerabilit(?:y|ies))\b/i;
export function isSecurityDisclosureTitle(article: Article): boolean {
  const title = article.title ?? "";
  if (!title) return false;
  if (LAUNCH_VERB_TITLE_RE.test(title)) return false;
  return SECURITY_DISCLOSURE_TITLE_RE.test(title);
}

// #5995 (260828, achado do review independente do PR #6556): "How {sujeito
// coletivo} {verbo}..." — manchete de relatório/análise sobre adoção de IA em
// larga escala, não anúncio de produto. Casos reais: "How Nations Are
// Deploying AI for Strategic Priorities" (blogs.nvidia.com), "How enterprises
// put AI to work" / "How the world is putting ChatGPT to work"
// (openai.com/index). Deliberadamente FORA de NON_PRODUCT_OFFICIAL_PATTERNS —
// aquele array roda ANTES do short-circuit `type_hint === "lancamento"` em
// categorize() (as classes existentes ali são de alta especificidade lexical,
// então o risco de vencer um lançamento confirmado pelo agent é baixo). Este
// padrão é mais genérico (qualquer manchete "How {coletivo} ...") e o review
// encontrou um caso plausível de falso-positivo: "How Enterprises Are Already
// Using the New Gemini 4" com type_hint="lancamento" confirmado pelo agent
// seria demovido incorretamente se estivesse no array pre-short-circuit. Por
// isso mora numa função separada, checada DEPOIS do short-circuit de
// type_hint (mesma posição de isBusinessDeal/isNonProductAnnouncement/
// isCustomerStory/isUpdate/isReport) — confirmação do agent sempre vence.
const HOW_COLLECTIVE_REPORT_RE =
  /\bhow\s+(nations|enterprises|businesses|companies|organizations|governments|countries|the\s+world|society|industries)\b/i;
export function isHowCollectiveReportTitle(article: Article): boolean {
  return HOW_COLLECTIVE_REPORT_RE.test(article.title ?? "");
}

const LAUNCH_VERB_TITLE_RE =
  /\b(introducing|announcing|launch(?:ing|es)?|unveil(?:ing|s)?|now available|general[ -]availability)\b/i;

// #5995 (achado ao vivo 260827, medição em janela pós-item-3): "Introducing"
// vence o guard acima mesmo quando o objeto anunciado é um PROGRAMA de
// parceria/negócio, não um produto — caso real "Introducing the OpenAI
// Partner Network" (editor moveu lancamento→radar apesar do verbo de
// anúncio). Diferente de NON_PRODUCT_OFFICIAL_PATTERNS (que o verbo de
// lançamento sempre vence), estes padrões são de ALTA especificidade
// (substantivo composto "partner network/program") — o risco de falso
// positivo em lançamento de produto genuíno é baixo o bastante para vencer
// mesmo o verbo de anúncio.
const BUSINESS_PROGRAM_OVERRIDE_PATTERNS: RegExp[] = [
  /\bpartner\s+network\b/i,
  /\bpartner\s+program\b/i,
];

// #16640: anúncio de equipe, laboratório, instituto ou parceria cujo título não
// diz o que é ("Mistral Discovery: Frontier AI in the hands of scientists"; a
// pista só está no resumo: "is our new research team for science"). Exige a
// moldura de anúncio ("is/announcing our new …"), senão "o primeiro modelo do
// nosso novo laboratório" derrubaria lançamento.
const ORG_UNIT_EN =
  "(?:(?:research|science)\\s+(?:team|group|lab|laboratory|unit|division|institute)|lab|laboratory|institute)";
// O que pode vir depois do nome da unidade: "our new lab notebook" não é equipe.
const ORG_UNIT_END = "(?=\\s*(?:$|[.,;:!?(—–|-]|(?:for|dedicated|focused|devoted|that|where|to|on|in)\\b))";
const ORG_UNIT_ANNOUNCEMENT_PATTERNS: RegExp[] = [
  new RegExp(
    `(?:\\b(?:is|are|meet|introducing|announc(?:e|es|ed|ing)|launch(?:es|ed|ing)?|unveil(?:s|ed|ing)?|creating|forming|establishing|starting)\\s+(?:a|our|the)|(?:^|[.!?]\\s+)our)\\s+new\\s+(?:[\\w-]+\\s+){0,2}?${ORG_UNIT_EN}${ORG_UNIT_END}`,
    "i",
  ),
  /\b(?:announc(?:e|es|ed|ing)|is|are)\s+(?:a|our)\s+new\s+(?:[\w-]+\s+){0,2}?partnership\b/i,
  // #16706: "We've created a new research team".
  new RegExp(
    `\\bwe(?:['’]ve|\\s+have)?\\s+(?:created|formed|established|started|launched|built)\\s+(?:a|our)\\s+new\\s+(?:[\\w-]+\\s+){0,2}?${ORG_UNIT_EN}${ORG_UNIT_END}`,
    "i",
  ),
  // #16706: "X, our new research team". Sem flag i: só nome próprio abrindo a
  // frase, senão "built by X, our new lab" (menção de fundo) casaria.
  new RegExp(
    `(?:^|[.!?]\\s+)(?:[A-Z][\\w-]*\\s+){0,3}[A-Z][\\w-]*\\s*[,—–]\\s*[Oo]ur\\s+new\\s+(?:[\\w-]+\\s+){0,2}?${ORG_UNIT_EN}${ORG_UNIT_END}`,
  ),
  /(?:^|[\s(])(?:é|apresenta(?:mos)?|anuncia(?:mos)?|cria(?:mos)?|lan[çc]a(?:mos)?|inaugura(?:mos)?)\s+(?:(?:a|o|um|uma|sua|seu)\s+)?(?:noss[oa]\s+)?nov[ao]\s+(?:(?:equipe|time|grupo|centro)\s+de\s+pesquisa|laborat[óo]rio|instituto|parceria)(?![\wà-ú])/i,
];

// Sinal de que o MESMO texto também disponibiliza um produto: aí segue lançamento.
// O objeto do verbo de lançamento é equipe/laboratório/instituto/parceria, direto
// ("launching our new lab") ou em aposto ("introducing X, our new research team").
const ORG_OBJECT_EN =
  "(?:(?:a|an|our|the)\\s+(?:new\\s+)?|new\\s+)(?:[\\w-]+\\s+){0,2}?(?:team|group|lab|laboratory|institute|partnership)\\b";
const NOT_ORG_OBJECT_EN = `(?!${ORG_OBJECT_EN}|[^.,;:!?—–]{1,60}[,:—–]\\s*${ORG_OBJECT_EN})`;
const ORG_OBJECT_PT =
  "(?:(?:a|o|um|uma|su[ao]|noss[oa])\\s+){0,2}(?:nov[ao]\\s+)?(?:(?:equipe|time|grupo|centro)\\s+de\\s+pesquisa|laborat[óo]rio|instituto|parceria)(?![\\wà-ú])";
const NOT_ORG_OBJECT_PT = `(?!${ORG_OBJECT_PT}|[^.,;:!?—–]{1,60}[,:—–]\\s*${ORG_OBJECT_PT})`;
const PRODUCT_RELEASE_IN_TEXT_RE = new RegExp(
  "\\b(?:" +
    [
      "now\\s+(?:generally\\s+)?available",
      "available\\s+(?:now|today|starting\\s+today)",
      "general\\s+availability",
      "try\\s+it\\b",
      "we(?:['’]re|\\s+are)\\s+(?:also\\s+)?(?:releasing|shipping)",
      `we(?:['’]re|\\s+are)\\s+(?:also\\s+)?(?:launching|introducing)\\s+${NOT_ORG_OBJECT_EN}`,
      `today[,\\s]+we(?:['’]re|\\s+are)?\\s+(?:also\\s+)?(?:releas|ship|introduc|launch)\\w*\\s+${NOT_ORG_OBJECT_EN}`,
      // "Introducing X" abrindo frase; no meio dela é descrição ("a team introducing AI to schools").
      `(?<=(?:^|[.!?])\\s*)introducing\\s+${NOT_ORG_OBJECT_EN}`,
      "j[áa]\\s+dispon[íi]vel",
      // #16706: produto chegando ao leitor, com parceria/laboratório só de fundo.
      "rolling\\s+out",
      "chega(?:m|ndo)?\\s+(?:hoje|agora|a(?:os)?\\s+(?:todos\\s+os\\s+)?usu[áa]rios)",
      "come[çc]a(?:m)?\\s+a\\s+chegar",
      "dispon[íi]vel\\s+(?:hoje|a\\s+partir\\s+de\\s+hoje)",
      `(?:estamos\\s+(?:também\\s+)?lançando|lançamos\\s+hoje|hoje,?\\s+lançamos)\\s+${NOT_ORG_OBJECT_PT}`,
    ].join("|") +
    ")",
  "i",
);

/** #16640: título ou resumo anuncia equipe/laboratório/instituto/parceria, sem produto no mesmo texto. */
export function isOrgUnitAnnouncement(article: Article): boolean {
  const hay = decodeHtmlEntities(`${article.title ?? ""}. ${article.summary ?? ""}`);
  if (!ORG_UNIT_ANNOUNCEMENT_PATTERNS.some((p) => p.test(hay))) return false;
  return !PRODUCT_RELEASE_IN_TEXT_RE.test(hay);
}

export function isNonProductOfficialPost(article: Article): boolean {
  const title = article.title ?? "";
  if (!title) return false;
  if (BUSINESS_PROGRAM_OVERRIDE_PATTERNS.some((p) => p.test(title))) return true;
  if (LAUNCH_VERB_TITLE_RE.test(title)) return false;
  if (NON_PRODUCT_OFFICIAL_PATTERNS.some((p) => p.test(title))) return true;
  // #16640: lê também o resumo. Lançamento confirmado pelo agent (type_hint)
  // vence, mesma precedência de isSecurityDisclosureTitle.
  return article.type_hint !== "lancamento" && isOrgUnitAnnouncement(article);
}

/**
 * União fechada dos IDs de regra que `categorizeWithRule` pode devolver —
 * fonte única é `CATEGORIZATION_RULE_IDS` logo abaixo (`as const`), o tipo
 * literal é derivado dela (`(typeof ...)[number]`) em vez de escrito à mão —
 * um id novo em `categorizeWithRule` que não entrar aqui quebra o typecheck
 * (#6647 review: `rule: string` deixava id trocado por copy-paste entre dois
 * branches passar batido, silenciosamente incorreto pro consumidor de
 * `analyze-bucket-overrides.ts --rules`).
 */
const CATEGORIZATION_RULE_IDS = [
  "video-url",
  "course-page",
  "tutorial-domain",
  "tutorial-pattern",
  "use-melhor-specificity",
  "pesquisa-domain-offtopic",
  "pesquisa-domain",
  "pesquisa-pattern-offtopic",
  "pesquisa-pattern",
  "tutorial-keyword",
  "tutorial-domain-extra",
  "tutorial-title-extra",
  "lancamento-research-path",
  "lancamento-research-slug",
  "lancamento-roundup",
  "lancamento-non-launch-path",
  "lancamento-openai-frontiers",
  "lancamento-first-party-tooling-blog",
  "lancamento-pre-existence",
  "lancamento-incremental-third-party",
  "lancamento-non-product-official",
  "lancamento-type-hint",
  "lancamento-how-collective",
  "lancamento-business-deal",
  "lancamento-non-product-announcement",
  "lancamento-customer-story",
  "lancamento-update",
  "lancamento-new-platform-availability",
  "lancamento-report",
  "lancamento-explainer-title",
  "lancamento-likely-news",
  "lancamento-third-party-blog",
  "lancamento-research-result",
  "lancamento-logistics-milestone",
  "lancamento-customer-slug",
  "lancamento-research-title",
  "lancamento-technique-title",
  "lancamento-type-hint-pesquisa",
  "lancamento-type-hint-noticia",
  "lancamento-title-over-type-hint",
  "lancamento-no-product-signal",
  "lancamento-default",
  "reader-action",
  "page-section-tutorial",
  "type-hint-pesquisa-secondary",
  "noticias-default",
] as const;

// Guard de unicidade: TypeScript colapsa literais repetidos numa união
// (`"a" | "a"` vira `"a"`) sem avisar — a única forma de pegar um id
// duplicado por copy-paste entre 2 branches semanticamente diferentes é
// checar em runtime, no import do módulo (falha alto e cedo, não só quando
// o teste dedicado a isso rodar).
if (new Set(CATEGORIZATION_RULE_IDS).size !== CATEGORIZATION_RULE_IDS.length) {
  throw new Error(
    "[launch-heuristics] CATEGORIZATION_RULE_IDS tem id(s) duplicado(s) — dois branches de categorizeWithRule() usam o mesmo rule id.",
  );
}

export type CategorizationRule = (typeof CATEGORIZATION_RULE_IDS)[number];

export interface CategorizationResult {
  category: Category;
  /**
   * ID estável (kebab-case) da regra/sinal que decidiu o bucket — ou um dos
   * dois defaults silenciosos do motor (`lancamento-default`/
   * `noticias-default`) quando nenhum sinal específico disparou. #6647: só
   * instrumentação — não influencia `category`, que é sempre o mesmo valor
   * que `categorize()` já devolvia. Ver `isFallbackCategorizationRule`.
   */
  rule: CategorizationRule;
}

/**
 * #6647: mesmo motor de decisão de `categorize()` abaixo, mas devolvendo
 * também QUAL regra disparou — permite medir, por artigo, se o bucket veio
 * de sinal forte (domínio/pattern dedicado, type_hint do agent, título) ou
 * de um dos dois defaults silenciosos ao final de cada bloco. `categorize()`
 * é um wrapper fino sobre esta função (mesmo código, uma única fonte de
 * verdade) — a categoria devolvida nunca pode divergir entre as duas.
 */
export function categorizeWithRule(article: Article): CategorizationResult {
  const { host, full } = hostAndPath(article.url);

  // -1. Vídeo — detectado antes de qualquer outra regra (#359).
  //     URLs de YouTube/Vimeo nunca caem em noticias/lancamento nem são
  //     descartadas como redes sociais. Precedência absoluta.
  if (isVideoUrl(article.url)) return { category: "video", rule: "video-url" };

  // 0a. #1754: página de curso/formação — sinal forte de USE MELHOR. Vence o
  //     type_hint=noticia do agent (Haiku lê landing de formação e rotula mal).
  if (isCoursePage(article.url)) return { category: "tutorial", rule: "course-page" };

  // 0. Tutorial — domínio/pattern DEDICADO (alta confiança).
  //    Ordem: domínio > pattern > pesquisa > keyword > lancamento > default.
  //    Keyword tutorial vem DEPOIS de pesquisa pra evitar falso positivo
  //    em papers acadêmicos ("A Tutorial on Diffusion Models" em arxiv).
  // #1712: o domínio/pattern de tutorial é forte, mas esses blogs também postam
  // notícia/comentário/análise. Desclassificar (cair pro fluxo geral) quando há
  // sinal claro de não-tutorial — senão use_melhor fica poluído.
  if (TUTORIAL_DOMAINS.has(host) && !isNewsNotTutorial(article)) return { category: "tutorial", rule: "tutorial-domain" };
  if (TUTORIAL_PATTERNS.some((p) => p.test(full)) && !isNewsNotTutorial(article)) {
    return { category: "tutorial", rule: "tutorial-pattern" };
  }

  // #1899 (Slice 2) / #2176 (path-mais-específico-vence):
  //
  // Quando múltiplas fontes cadastradas compartilham o mesmo host (ex: 'Google'
  // Primária em `blog.google` e 'Blog do Google Brasil' Tutoriais em
  // `blog.google/intl/pt-br/novidades/tecnologia`), a atribuição de bucket é
  // determinística pela especificidade do path:
  //   - A fonte com o prefixo MAIS LONGO que for prefixo da URL vence.
  //   - Empate de comprimento: use_melhor=1 vence; depois menor índice no CSV.
  //
  // Quando ALL_SOURCE_PREFIX_MAP está disponível (caso normal), usamos
  // resolveUseMelhorBySpecificity. Fallback para matchesUseMelhorPrefix (legado)
  // se o mapa falhou ao carregar.
  //
  // Híbrido lista+tipo: a flag cobre fontes dedicadas (kaggle.com/learn,
  // github.com/anthropics/anthropic-cookbook) que os patterns hardcoded não
  // pegavam; isTutorialByKeyword/etc seguem capturando how-to fora da lista.
  const _useMelhorBySpecificity = ALL_SOURCE_PREFIX_MAP.length > 0
    ? resolveUseMelhorBySpecificity(article.url, ALL_SOURCE_PREFIX_MAP)
    : (USE_MELHOR_PREFIXES.length > 0 && matchesUseMelhorPrefix(article.url, USE_MELHOR_PREFIXES) ? true : null);

  if (_useMelhorBySpecificity === true && !isNewsNotTutorial(article)) {
    return { category: "tutorial", rule: "use-melhor-specificity" };
  }
  // _useMelhorBySpecificity === false → URL pertence a uma fonte NOT use_melhor
  // (ex: 'Google' em blog.google) com path mais específico — não rotear pra
  // tutorial via seed-list. Porém isTutorialByKeyword/isTutorialByDomainExtra
  // ainda podem disparar abaixo para URLs com slug how-to explícito (ex:
  // blog.google/technology/how-to-get-started-with-gemini): esses sinais são
  // independentes do seed e não são "override" do path-specificity — o sinal
  // de seed cobre *cobertura* (fontes que o agent não detectaria como tutorial),
  // e o sinal de keyword cobre *conteúdo* (how-to no slug, independente da fonte).
  // _useMelhorBySpecificity === null → URL fora do seed → fallback por tipo normal.

  // 1. Pesquisa tem prioridade sobre lancamento quando o caminho é de paper
  if (PESQUISA_DOMAINS.has(host)) {
    // #501: arXiv retorna muitos papers off-topic. Filtrar por termos relevantes
    // ao tema da diar.ia.br antes de classificar como pesquisa. Papers sem match
    // vão para "noticias" — o scorer vai penalizá-los por falta de contexto de IA
    // e eles dificilmente chegam ao gate editorial.
    if (!isArxivRelevant(article)) {
      console.error(`[categorize] arXiv off-topic → noticias: ${article.url}`); // #699
      return { category: "noticias", rule: "pesquisa-domain-offtopic" };
    }
    return { category: "pesquisa", rule: "pesquisa-domain" };
  }
  if (PESQUISA_PATTERNS.some((p) => p.test(full))) {
    if (!isArxivRelevant(article)) {
      console.error(`[categorize] arXiv off-topic → noticias: ${article.url}`); // #699
      return { category: "noticias", rule: "pesquisa-pattern-offtopic" };
    }
    return { category: "pesquisa", rule: "pesquisa-pattern" };
  }

  // 1b. Tutorial por keyword — só depois da checagem de pesquisa.
  //    Papers acadêmicos com "tutorial" no título já foram classificados
  //    como pesquisa acima.
  // #2276: excluir marketing case studies antes de classificar como tutorial.
  // #2334: guarda `!isNewsNotTutorial` consistente com L1093/1094/1116/1164 — anúncios
  // com keyword how-to no título (ex: "Introducing Gemma 4 — how to get started") não
  // devem virar tutorial. isLaunchSlug dentro de isNewsNotTutorial é o discriminante.
  const _isMarkCase = isMarketingCaseStudy(article.title ?? "", article.summary ?? "");
  if (isTutorialByKeyword(article) && !_isMarkCase && !isNewsNotTutorial(article)) {
    return { category: "tutorial", rule: "tutorial-keyword" };
  }

  // 1c. Tutorial por domínio extra ou título (domínio oficial mas conteúdo é tutorial).
  //     Aplicado ANTES do check de lançamento para que AWS ML Blog etc. não virem
  //     lancamento por default (#318).
  // #2313: guarda `!isNewsNotTutorial` para excluir posts de ANÚNCIO (slug
  // "introducing-X", "announcing-X") que aparecem em domínios de tutorial.
  // Exemplo real 260616: AWS ML Blog "Introducing Gemma 4 on Amazon Bedrock" — o
  // domínio era tutorial (aws ML blog), mas o slug e o tipo revelam lançamento.
  // Antes: `isTutorialByDomainExtra` retornava "tutorial" sem olhar o conteúdo.
  if (isTutorialByDomainExtra(article.url) && !isNewsNotTutorial(article)) {
    return { category: "tutorial", rule: "tutorial-domain-extra" };
  }
  if (isTutorialByTitleExtra(article) && !_isMarkCase && !isNewsNotTutorial(article)) {
    return { category: "tutorial", rule: "tutorial-title-extra" };
  }

  // 2. Lançamento (domínio oficial) — mas só se o tema for realmente
  //    anúncio de produto/feature. Desclassificar:
  //    - Path-blocklist (`/customers/`, `/futures`, `/b2b-signals`, …) → noticias (#898).
  //    - Business deals (parceria, aquisição, contrato de infra, investimento)
  //      → noticias.
  //    - Anúncios de programa/bolsa/grant/fellowship → noticias.
  //    - Customer stories / case studies / parcerias-com-cliente → noticias (#898).
  //    - Updates incrementais / changelogs → noticias (#318).
  //    - URLs em `/research/` ou `/google-research/` de blogs de ML → pesquisa
  //      (papers/iniciativas de pesquisa, não produto que o leitor usa).
  //    - SEM verbo de anúncio no título → noticias (#898). Defensive final.
  if (LANCAMENTO_DOMAINS.has(host) || LANCAMENTO_PATTERNS.some((p) => p.test(full))) {
    // #3099: "/google-research/" adicionado — caso real 260708:
    // blog.google/innovation-and-ai/models-and-research/google-research/firesat-satellites/
    // ("Three new satellites join the fight against wildfires") não batia
    // `/\/research\//` (o path tem "models-and-research" e "google-research"
    // como segmentos compostos, nenhum é o segmento exato "research"). É
    // iniciativa de pesquisa/deployment (Google Research + Earth Fire
    // Alliance), não produto — caiu em LANÇAMENTO indevidamente por domínio
    // oficial + verbo ("join").
    if (/\/(research|google-research)\//.test(full)) return { category: "pesquisa", rule: "lancamento-research-path" };
    // #1852: sigla de conferência no slug (cvpr/neurips/...) → pesquisa, mesmo
    // que o agent rotule launch. Caso 260605: blogs.nvidia.com/blog/cvpr-research-…
    if (isResearchBySlug(article.url)) return { category: "pesquisa", rule: "lancamento-research-slug" };
    // #3638: roundup/newsletter em blog oficial (ex: langchain.com/blog
    // monthly newsletter, caso real 260630) → noticias, não lancamento.
    // Mesmo sinal já usado no gate de tutorial (step 0) — sem este check,
    // adicionar um domínio ao LANCAMENTO_DOMAINS/PATTERNS (ex: LangChain,
    // #3628) faz posts de roundup caírem no default "lancamento" no fim
    // deste bloco em vez de "noticias".
    if (isRoundupSlug(article.url, article.title ?? "")) return { category: "noticias", rule: "lancamento-roundup" };
    if (isNonLaunchPath(article.url)) return { category: "noticias", rule: "lancamento-non-launch-path" }; // #898
    // #1852: customer story "Frontiers" da OpenAI → noticias. Caso 260605:
    // openai.com/index/endava-frontiers. Roda antes do short-circuit type_hint.
    if (isOpenAIFrontiersStory(article.url)) return { category: "noticias", rule: "lancamento-openai-frontiers" };
    // #1852: HF /blog/ sobre CLI/SDK própria = post de design da ferramenta, não
    // a página oficial do produto (#160). Caso 260605: hf-cli-for-agents. Roda
    // ANTES do short-circuit type_hint — o agent às vezes lê o post e o rotula
    // launch, mas o editor (260605) move pra RADAR; o blog não é a página do
    // produto. Escopo conservador (host HF + /blog/ + token cli/sdk) evita pegar
    // model release.
    if (isFirstPartyToolingBlog(article.url)) return { category: "noticias", rule: "lancamento-first-party-tooling-blog" };

    // #1759: re-anúncio de produto pré-existente → noticias. Roda ANTES do
    // short-circuit type_hint==='lancamento': o agent às vezes rotula re-anúncio/
    // expansão como launch, e o sinal de pré-existência é autoritativo.
    //   (a) texto explícito ("available since", "lançado em {ano}", expansão regional);
    //   (b) versão-ponto (X.Y, Y≥1) em blog de TERCEIRO (huggingface.co) — não é
    //       link oficial (#160) e a versão .1/.5 implica predecessor. Caso Holo3.1.
    if (hasPreExistenceSignal(article)) return { category: "noticias", rule: "lancamento-pre-existence" };
    if (isIncrementalReleaseOnThirdPartyBlog(article)) {
      return { category: "noticias", rule: "lancamento-incremental-third-party" };
    }

    // #5995 item 3 (modo de falha 1 — lancamento→radar, 34 casos): domínio
    // oficial é condição NECESSÁRIA, não suficiente (#160 pelo lado que falta).
    // Título de marco/celebração, relatório/estado-da-arte, opinião/thought-
    // leadership, roundup de porta-vozes ou oferta promocional → noticias.
    // Amostras reais que motivaram: "Celebrating one billion Gemma downloads",
    // "State of Open Models", "NVIDIA AI Factory Compute Is Becoming an
    // Investable Asset Class", "Omni experts share what excites them most",
    // "Start the semester with one year of Gemini, on us". Roda ANTES do
    // short-circuit type_hint (mesma posição de hasPreExistenceSignal): o sinal
    // lexical do título é mais confiável que o hint do Haiku pra essas classes.
    if (isNonProductOfficialPost(article)) return { category: "noticias", rule: "lancamento-non-product-official" };

    // #1173/#1453: type_hint=lancamento do source-researcher (Haiku que LEU
    // a página) curto-circuita TODAS as heurísticas defensivas abaixo.
    // Agent leu o conteúdo, é o sinal mais autoritativo. Caso: agent confirma
    // launch mesmo que título tenha "delivers" ou path tenha customer-name.
    if (article.type_hint === "lancamento") return { category: "lancamento", rule: "lancamento-type-hint" };

    // #5995 (260828): "How {coletivo} ..." — ver isHowCollectiveReportTitle
    // acima pro porquê de rodar aqui (pós-short-circuit type_hint) e não
    // dentro de isNonProductOfficialPost.
    if (isHowCollectiveReportTitle(article)) return { category: "noticias", rule: "lancamento-how-collective" };

    // #11183: divulgação de incidente/vulnerabilidade — ver
    // isSecurityDisclosureTitle pro porquê de rodar depois do type_hint.
    if (isSecurityDisclosureTitle(article)) return { category: "noticias", rule: "lancamento-non-product-official" };

    if (isBusinessDeal(article)) return { category: "noticias", rule: "lancamento-business-deal" };
    if (isNonProductAnnouncement(article)) return { category: "noticias", rule: "lancamento-non-product-announcement" };
    if (isCustomerStory(article)) return { category: "noticias", rule: "lancamento-customer-story" }; // #898
    if (isUpdate(article)) {
      // #9882: produto chegando a superfície nova de usuário final ("now
      // available for Windows", "now works with Google Docs") é lançamento —
      // ver isNewPlatformAvailabilityTitle. #9944: as checagens de relatório/
      // explainer/notícia (que rodam abaixo pro caminho não-update) valem
      // também aqui — senão o return antecipado as pulava.
      if (
        isNewPlatformAvailabilityTitle(article) &&
        !isReport(article) &&
        !isExplainerByTitle(article) &&
        !isLikelyNewsNotLaunch(article.title ?? "")
      ) {
        return { category: "lancamento", rule: "lancamento-new-platform-availability" };
      }
      return { category: "noticias", rule: "lancamento-update" };
    }
    if (isReport(article)) return { category: "noticias", rule: "lancamento-report" }; // #1096 — relatórios/análises não são lançamentos
    // #1698 — "How X helps", "Why...", "Beyond..." em blog oficial = explainer.
    // Roda APÓS o short-circuit type_hint==='lancamento' (acima): isso é
    // intencional. Se o agent LEU a página e confirmou lançamento, ele vence o
    // heurístico de título — reordenar geraria falso-positivo em launch blogs com
    // título explainer ("Why we built X", sem verbo de anúncio). O override de
    // explainer cobre o gap real do #1698: itens de RSS/websearch SEM type_hint.
    if (isExplainerByTitle(article)) return { category: "noticias", rule: "lancamento-explainer-title" };
    if (isLikelyNewsNotLaunch(article.title ?? "")) {
      return { category: "noticias", rule: "lancamento-likely-news" }; // #1442 — "X for {Country}" / "for Countries" / eventos / conferences / awards
    }
    if (isThirdPartyBlogAboutOtherCompany(article.url)) {
      return { category: "noticias", rule: "lancamento-third-party-blog" }; // #1472 — HF blog about NVIDIA etc.
    }

    // #1453: resultado científico/prova matemática em domínio que normalmente
    // seria lançamento → pesquisa. Caso real 260522:
    // openai.com/index/model-disproves-discrete-geometry-conjecture.
    if (isLikelyResearchResult(article)) return { category: "pesquisa", rule: "lancamento-research-result" };

    // #1453: milestone de logística/entrega em domínio oficial → noticias.
    // Caso real 260522: blogs.nvidia.com/blog/vera-cpu-delivery/.
    if (isLogisticsMilestone(article)) return { category: "noticias", rule: "lancamento-logistics-milestone" };

    // #1453: slug single-token com nome de cliente em URL (ex:
    // openai.com/index/adventhealth, /databricks, /kpmg) → noticias.
    // Combinado com !hasLaunchVerb pra cobrir edge case "single-token
    // brand launching" (raro). type_hint=lancamento já curto-circuitou
    // acima — esse path só roda quando agent NÃO confirmou launch.
    if (isCustomerSlug(article.url) && !hasLaunchVerb(article)) {
      return { category: "noticias", rule: "lancamento-customer-slug" };
    }

    // #486: títulos de pesquisa em domínio oficial → reclassificar como pesquisa
    if (RESEARCH_IN_LAUNCH_DOMAIN.test(article.title ?? "")) return { category: "pesquisa", rule: "lancamento-research-title" };
    // #1544: technique/methodology posts in official blogs → pesquisa
    if (TECHNIQUE_IN_LAUNCH_DOMAIN.test(article.title ?? "")) return { category: "pesquisa", rule: "lancamento-technique-title" };

    // #1173: outros type_hints (pesquisa/noticia/analise/opiniao) também
    // vencem heurística — agent leu o conteúdo.
    if (article.type_hint === "pesquisa") return { category: "pesquisa", rule: "lancamento-type-hint-pesquisa" };
    if (article.type_hint === "noticia" || article.type_hint === "opiniao" || article.type_hint === "analise") {
      // #5995 (11/12/2026): título de anúncio explícito de produto vence o
      // hint — o Haiku rotula "noticia" o post que noticia o próprio
      // lançamento. Todas as exclusões acima (deal, update, relatório,
      // explainer, pesquisa…) já rodaram; ver hasTitleLaunchAnnouncement.
      if (hasTitleLaunchAnnouncement(article)) {
        return { category: "lancamento", rule: "lancamento-title-over-type-hint" };
      }
      return { category: "noticias", rule: "lancamento-type-hint-noticia" };
    }

    // #898 / #1453: as overrides acima cobrem os falso-positivos comuns.
    // Default `lancamento` mantido pra títulos product-name-only ("Gemini 2.0",
    // "Claude 4 Sonnet") que NÃO contêm verbo de anúncio mas são lançamentos
    // reais. Inversão de default geraria falso-negativo agressivo nessas
    // peças canônicas — preferimos os 3 detectores específicos (#1453:
    // research-result, logistics-milestone, customer-slug) pra zerar os
    // falso-positivos da 260522 sem quebrar produtos nome-only.
    //
    // #5995 (decisão do editor de 05/12/2026): o default só vale com sinal
    // POSITIVO de produto/recurso novo disponível (`hasProductAvailabilitySignal`,
    // que mantém os títulos nome-only acima). Sem sinal nenhum → RADAR.
    // Não é fallback (`isFallbackCategorizationRule`): o tie-breaker #8211 não
    // o reabre, senão o veredito `lancamento` dele devolveria a LANÇAMENTO
    // justamente as 5 discordâncias do gabarito cego que motivaram a regra.
    if (!hasProductAvailabilitySignal(article)) {
      return { category: "noticias", rule: "lancamento-no-product-signal" };
    }
    return { category: "lancamento", rule: "lancamento-default" };
  }

  // 2b. #13845: item que propõe AÇÃO CONCRETA ao leitor (o quê no título + onde
  //     no texto) → USE MELHOR, mesmo sendo notícia. Roda DEPOIS do bloco de
  //     LANÇAMENTO de propósito: domínio oficial nunca chega aqui, então
  //     LANÇAMENTOS fica intocado; só o que cairia em RADAR muda. Roundup
  //     (agregador de links) segue RADAR, mesma precedência do #2663.
  if (proposesReaderAction(article) && !isRoundupSlug(article.url ?? "", article.title ?? "")) {
    return { category: "tutorial", rule: "reader-action" };
  }

  // 2c. #16640: a própria página se declara na seção "Tutoriais" (trilha de
  //     navegação/article:section, lida pelo verify-accessibility). Mesma
  //     posição do reader-action: LANÇAMENTOS fica intocado.
  if (article.page_section === "tutorial" && !isRoundupSlug(article.url ?? "", article.title ?? "")) {
    return { category: "tutorial", rule: "page-section-tutorial" };
  }

  // 3. type_hint "pesquisa" como sinal secundário — ignorado em veículos jornalísticos
  //    que cobrem pesquisas mas não as produzem (#356).
  if (article.type_hint === "pesquisa" && !NOTICIAS_DOMAINS.has(host)) {
    return { category: "pesquisa", rule: "type-hint-pesquisa-secondary" };
  }

  // 4. Default: notícia
  return { category: "noticias", rule: "noticias-default" };
}

/**
 * Assinatura estável pré-#6647 — mantida como wrapper fino sobre
 * `categorizeWithRule` (mesma fonte de decisão, nunca duplicada) para não
 * quebrar os ~30 importadores existentes que só precisam do bucket.
 */
export function categorize(article: Article): Category {
  return categorizeWithRule(article).category;
}

/**
 * Subunião explícita dos 2 pontos de fallback verdadeiros — fato sobre QUAL
 * literal foi usado, não sobre como ele foi grafado (#6647 review: checar
 * `rule.endsWith("-default")` deixava renomear um default sem manter o
 * sufixo, ou adicionar um 3º que não o use, degradar a medição em
 * silêncio — a lista abaixo é o único lugar que decide isso agora).
 */
const FALLBACK_CATEGORIZATION_RULE_IDS = ["lancamento-default", "noticias-default"] as const;

export type FallbackCategorizationRule = (typeof FALLBACK_CATEGORIZATION_RULE_IDS)[number];

const FALLBACK_CATEGORIZATION_RULE_SET: ReadonlySet<string> = new Set(FALLBACK_CATEGORIZATION_RULE_IDS);

/**
 * true só para os dois pontos de fallback verdadeiros de `categorizeWithRule`
 * (`lancamento-default`/`noticias-default`) — nenhum sinal específico
 * disparou, o motor decidiu por exclusão de todas as regras acima. Todo
 * outro `rule` id representa um sinal concreto (domínio dedicado, pattern,
 * type_hint do agent, título) — "regra forte" no vocabulário da #6647.
 * Único ponto que interpreta isso — consumidores (ex:
 * `analyze-bucket-overrides.ts`) não devem re-derivar de outra forma.
 *
 * Parâmetro é `string`, não `CategorizationRule`: o principal chamador fora
 * deste módulo (`analyze-bucket-overrides.ts --rules`) lê `category_rule` de
 * JSON persistido (`01-categorized.json`) — fronteira de `JSON.parse`, sem
 * garantia estática de que o valor bate a união. Um `CategorizationRule`
 * (subtipo de `string`) passa aqui sem cast, então chamadas internas não
 * perdem precisão por isso.
 */
export function isFallbackCategorizationRule(rule: string): boolean {
  return FALLBACK_CATEGORIZATION_RULE_SET.has(rule);
}
