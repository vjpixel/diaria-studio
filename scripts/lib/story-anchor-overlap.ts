/**
 * story-anchor-overlap.ts (#15016)
 *
 * Sinal de MESMA HISTÓRIA por termos-âncora em comum no título E no slug da
 * URL, para o caso em que os sinais existentes não têm onde pegar: sem
 * produto+versão (`same-fact-check.ts`, #9100), sem 2 entidades capitalizadas
 * de 4+ letras (`isIntraEditionDuplicate`), com título em idioma diferente.
 *
 * Dois casos reais da edição 261208, nenhum apontado no Stage 1 nem no
 * `check-invariants` do Stage 4:
 *
 *   - RADAR “Joint statement from OpenAI and Anthropic on recent advances in
 *     cryptography” (openai.com/index/joint-statement-recent-advances-cryptography)
 *     repetia o D1 de 261204, “NSA e big techs alertam: a criptografia atual
 *     está em risco” (anthropic.com/news/joint-statement-post-quantum-cryptography).
 *     Título passado em português, URLs de empresas diferentes. A ponte é o
 *     slug em inglês da URL passada: joint + statement + cryptography.
 *   - RADAR Reuters “EXCLUSIVE: US NSA weighing restrictions on AI-powered
 *     cryptography work” × Axios “Exclusive: The NSA's secret scramble to slow
 *     down AI” (axios.com/2026/12/06/ai-encryption-nsa-slow-down-models): a
 *     mesma história da NSA. “NSA” tem 3 letras e ficava fora do entity-match
 *     (que exige 4+); “encryption” só está no slug.
 *
 * Regra (alta precisão, medida no acervo antes de armar — números no corpo da
 * PR do #15016):
 *   - tokens = título sem sufixo de veículo + slug da URL (só o caminho, nunca
 *     o host), normalizados, sem stopwords PT/EN, sem vocabulário genérico de
 *     notícia de IA, sem nomes de empresa (uma empresa cobre muitas histórias
 *     do dia), sem números; sinônimos PT/EN de um punhado de temas colapsados
 *     (criptografia/encryption → cryptography);
 *   - casa com 3+ tokens em comum, ou 2+ quando um deles é uma SIGLA-ÂNCORA:
 *     palavra toda em maiúsculas de 3 a 5 letras no título (NSA, NIST, FTC),
 *     fora das siglas genéricas do domínio (AI, LLM, GPU, CEO, EUA...).
 *
 * Pura, sem I/O. Só sinaliza: quem consome é `story-twice-in-edition.ts`
 * (invariantes `story-twice-in-edition` do Stage 4 e
 * `pool-story-twice-in-edition` do Stage 1), que avisam o editor no gate.
 */

import { COMPANY_STOPWORDS_INTRA } from "./product-version-story.ts";

/** Sufixo “ - Veículo” do título. Cópia de `VEHICLE_SUFFIX_RE`
 *  (scripts/dedup-intra-edition.ts): `scripts/lib/` não importa CLI de topo
 *  (test/lib-boundary.test.ts, regra 5). */
const VEHICLE_SUFFIX_RE = /\s+-\s+[\p{Lu}][\p{L}\p{N}&]*(?:\s+[\p{L}\p{N}&]+){0,2}\s*$/u;

function stripVehicleSuffix(title: string): string {
  return title.replace(VEHICLE_SUFFIX_RE, "");
}

export interface AnchorOverlapItem {
  title: string;
  url?: string;
}

export interface AnchorOverlapMatch {
  /** Tokens compartilhados, em ordem alfabética. */
  shared: string[];
  /** Siglas-âncora entre os compartilhados (vazio no caminho dos 3+ tokens). */
  acronyms: string[];
}

/** Mínimo de tokens-âncora em comum sem sigla. */
export const ANCHOR_MIN_SHARED = 3;
/** Mínimo de tokens-âncora em comum quando um deles é sigla-âncora. */
export const ANCHOR_MIN_SHARED_WITH_ACRONYM = 2;

/** Stopwords PT/EN de 3+ letras (as de 1-2 letras caem pelo tamanho). */
const FUNCTION_WORDS = [
  // EN
  "the", "and", "for", "with", "from", "into", "onto", "over", "under", "about", "after", "before",
  "its", "it's", "their", "them", "they", "this", "that", "these", "those", "there", "here",
  "are", "was", "were", "been", "being", "has", "have", "had", "will", "would", "could", "should",
  "can", "may", "might", "must", "not", "but", "you", "your", "our", "his", "her", "who", "what",
  "why", "how", "when", "where", "which", "while", "than", "then", "out", "off", "all", "any",
  "more", "most", "less", "some", "just", "now", "via", "per", "amid", "against", "between",
  "says", "say", "said", "gets", "get", "got", "make", "makes", "made", "takes", "take",
  // PT
  "que", "uma", "umas", "uns", "dos", "das", "nos", "nas", "aos", "pela", "pelo", "pelas", "pelos",
  "para", "com", "sem", "por", "sob", "sobre", "entre", "ate", "apos", "antes", "depois", "como",
  "mais", "menos", "muito", "muita", "seu", "sua", "seus", "suas", "ele", "ela", "eles", "elas",
  "isso", "isto", "esse", "essa", "este", "esta", "esses", "essas", "estes", "estas", "aquele",
  "ser", "sao", "foi", "tem", "teve", "vai", "vao", "pode", "podem", "quer", "querem", "nao",
  "sim", "quem", "qual", "quais", "quando", "onde", "porque", "mas", "tambem", "ainda", "agora",
  "diz", "dizem", "afirma", "segundo", "faz", "fazem",
];

/** Vocabulário de manchete de IA que aparece em histórias diferentes no mesmo
 *  dia e não identifica nenhuma. Calibrado no acervo (#15016). */
const GENERIC_NEWS_WORDS = [
  "ai", "ia", "ais", "artificial", "intelligence", "inteligencia", "generative", "generativa",
  "generativo", "model", "models", "modelo", "modelos", "llm", "llms", "agent", "agents",
  "agente", "agentes", "agentic", "agentico", "agentica", "chatbot", "chatbots", "bot", "bots",
  "new", "news", "novo", "nova", "novos", "novas", "noticia", "noticias", "exclusive", "exclusivo",
  "exclusiva", "launch", "launches", "launched", "lanca", "lancam", "lancamento", "announces",
  "announced", "announcing", "introducing", "anuncia", "anunciam", "release", "releases",
  "update", "updates", "atualizacao", "report", "reports", "relatorio", "study", "estudo",
  "research", "pesquisa", "pesquisas", "researchers", "pesquisadores", "company", "companies",
  "empresa", "empresas", "tech", "techs", "tecnologia", "technology", "big", "users", "usuarios",
  "people", "pessoas", "world", "mundo", "first", "primeiro", "primeira", "year", "years", "ano",
  "anos", "day", "days", "dia", "dias", "week", "semana", "time", "tempo", "way", "ways", "use",
  "uses", "using", "usar", "uso", "tool", "tools", "ferramenta", "ferramentas", "app", "apps",
  "plataforma", "platform", "data", "dados", "deal", "acordo", "plan", "plano", "plans", "brasil",
  "brazil", "brasileiro", "brasileira", "global", "help", "ajuda", "better", "melhor", "work",
  "trabalho", "powered", "based", "free", "gratis", "index", "blog", "post", "posts", "article",
  "artigo", "html", "ghtml", "amp", "noticia", "story", "stories", "video", "videos", "live",
  "how", "guide", "guia", "here", "inside", "everything", "tudo", "know", "saiba", "veja", "entenda",
  "chatgpt", "claude", "gemini", "copilot", "grok", "llama", "gpt",
  // Cargo e seção de site: “CEO” casava a saída do Jensen Huang com outra
  // notícia sobre ele (261113 × 261110); “products/platforms” é seção do blog.google.
  "ceo", "ceos", "products", "product", "produto", "produtos", "platforms", "voce", "you", "your",
  "segunda", "terca", "quarta", "quinta", "sexta", "sabado", "domingo",
  "january", "february", "march", "april", "may", "june", "july", "august", "september",
  "october", "november", "december", "janeiro", "fevereiro", "marco", "abril", "maio", "junho",
  "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
];

const STOP = new Set<string>([...FUNCTION_WORDS, ...GENERIC_NEWS_WORDS, ...COMPANY_STOPWORDS_INTRA]);

/** Siglas em maiúsculas que NÃO ancoram uma história: genéricas do domínio,
 *  de país/bloco, cargo, unidade. */
const GENERIC_ACRONYMS = new Set<string>([
  "AI", "IA", "LLM", "LLMS", "GPT", "API", "APIS", "GPU", "GPUS", "CPU", "TPU", "NPU", "AGI", "ASI",
  "SDK", "APP", "CEO", "CTO", "CFO", "COO", "IPO", "USA", "EUA", "UK", "EU", "UE", "UN", "ONU",
  "USD", "BRL", "PDF", "FAQ", "NEW", "TOP", "WWDC", "RAG", "MCP", "IOS", "AWS", "GCP", "SAAS",
  "B2B", "B2C", "EXCLUSIVE", "BREAKING", "DIY", "TV", "PC", "VR", "AR", "XR", "OK", "PRO", "MAX",
]);

/** Sinônimos PT/EN colapsados num token canônico. Só temas medidos; cresce sob demanda. */
const SYNONYMS: Record<string, string> = {
  encryption: "cryptography", encrypted: "cryptography", encrypt: "cryptography",
  cryptographic: "cryptography", criptografia: "cryptography", criptografica: "cryptography",
  criptograficos: "cryptography", criptograficas: "cryptography", criptografico: "cryptography",
  quantica: "quantum", quantico: "quantum", quanticos: "quantum", quanticas: "quantum",
  statements: "statement", declaracao: "statement",
};

function normalizeWord(w: string): string {
  return w.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/** Texto do slug: só o caminho da URL (o host é o veículo, não a história). */
export function urlSlugText(url: string | undefined): string {
  if (!url) return "";
  let path: string;
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {
    return "";
  }
  // Só o ÚLTIMO segmento com cara de slug (hífen ou underscore). Ids ficam de
  // fora, e as seções hifenizadas do caminho também: em blog.google
  // ("products-and-platforms/...") elas casavam anúncios diferentes (medição
  // no acervo, #15016).
  const slugs = path.split("/").filter((seg) => /[-_]/.test(seg));
  const last = slugs[slugs.length - 1];
  return last ? last.replace(/\.[a-z0-9]{2,5}$/i, "") : "";
}

function tokenize(text: string): string[] {
  return text
    .replace(/['’](?:s|re|ll|ve|d|m|t)\b/gi, "")
    .split(/[^\p{L}\p{N}]+/u)
    .map(normalizeWord)
    .filter((t) => t.length >= 3 && !/^\d+$/.test(t) && !/^[0-9a-f]{8,}$/.test(t));
}

/** Tokens-âncora do item: título + slug, sem stopwords, com sinônimos. */
export function storyAnchorTokens(item: AnchorOverlapItem): Set<string> {
  const title = stripVehicleSuffix(item.title ?? "");
  const out = new Set<string>();
  for (const raw of [...tokenize(title), ...tokenize(urlSlugText(item.url))]) {
    const t = SYNONYMS[raw] ?? raw;
    if (STOP.has(t)) continue;
    out.add(t);
  }
  return out;
}

/** Siglas-âncora do TÍTULO (normalizadas em minúsculas): 3-5 letras, todas maiúsculas. */
export function anchorAcronyms(title: string): Set<string> {
  const out = new Set<string>();
  for (const m of stripVehicleSuffix(title ?? "").matchAll(/(?<![\p{L}\p{N}])(\p{Lu}{3,5})(?:['’]s)?(?![\p{L}\p{N}])/gu)) {
    const word = m[1];
    if (GENERIC_ACRONYMS.has(word)) continue;
    const norm = normalizeWord(word);
    if (STOP.has(norm)) continue;
    out.add(norm);
  }
  return out;
}

/**
 * Mesma história por termos-âncora? `null` quando não casa. URL igual nunca
 * casa aqui (é outro problema, coberto pela checagem de URL duplicada).
 */
export function anchorOverlap(a: AnchorOverlapItem, b: AnchorOverlapItem): AnchorOverlapMatch | null {
  const ta = storyAnchorTokens(a);
  const tb = storyAnchorTokens(b);
  const shared = [...ta].filter((t) => tb.has(t)).sort();
  if (shared.length >= ANCHOR_MIN_SHARED) return { shared, acronyms: [] };
  if (shared.length < ANCHOR_MIN_SHARED_WITH_ACRONYM) return null;
  const acr = new Set([...anchorAcronyms(a.title), ...anchorAcronyms(b.title)]);
  const acronyms = shared.filter((t) => acr.has(t));
  // A sigla tem de estar no título de pelo menos um lado e nos tokens dos dois.
  return acronyms.length > 0 ? { shared, acronyms } : null;
}

/** Rótulo curto do sinal para a mensagem do aviso. */
export function formatAnchorSignal(m: AnchorOverlapMatch): string {
  return `termos em comum: ${m.shared.join(", ")}`;
}
