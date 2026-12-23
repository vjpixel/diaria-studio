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
  /** Resumo/corpo (#15690): só a ponte EN×PT (`bridgeOverlap`) o lê. */
  summary?: string;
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

// ---------------------------------------------------------------------------
// #15690: ponte EN×PT por conceito + resumo
// ---------------------------------------------------------------------------
//
// `anchorOverlap` compara palavras literais do título e do slug; a mesma
// história em inglês (TechCrunch) e em português (CNN Brasil, Canaltech) tem
// vocabulário disjunto: “hacks” × “hackers”, “websites” × “sites”, “government”
// × “governo”, “phone” × “celular”. Dois casos reais da 261216, nenhum
// apontado pelo dedup:
//
//   - RADAR TechCrunch “A fresh wave of AI-led hacks hit dozens of US
//     government websites” repetia o D3 de 261215 “Falha da Microsoft abriu 80
//     sites dos EUA a hackers” (CNN Brasil): mesma falha em servidores web da
//     Microsoft, mesma invasão de sites do governo dos EUA.
//   - LANÇAMENTOS “Make your own phone widgets with Claude” (claude.com) e
//     RADAR Canaltech “Claude agora consegue criar widgets para a tela inicial
//     do seu celular”: o mesmo recurso, em beta.
//
// Regra: tokens de título+slug (`head`) e de título+slug+resumo (`all`),
// colapsados por plural simples e por um glossário EN/PT curto. Casa quando
// os dois lados dividem 2+ tokens de `head` E 4+ tokens no total. O resumo
// sozinho nunca casa (2 manchetes têm de concordar), e empresa continua fora.

/** Glossário EN/PT → token canônico. Só conceitos medidos; cresce sob demanda. */
const BRIDGE_CANON: Record<string, string> = {
  hack: "hacker", hacks: "hacker", hacked: "hacker", hacking: "hacker", hackers: "hacker",
  website: "site", websites: "site", sites: "site", sitio: "site",
  government: "governo", governments: "governo", governmental: "governo", governamental: "governo",
  governamentais: "governo", federal: "governo",
  phone: "celular", phones: "celular", smartphone: "celular", smartphones: "celular", celulares: "celular",
  flaw: "falha", flaws: "falha", vulnerability: "falha", vulnerabilidade: "falha", bug: "falha",
  falhas: "falha",
  server: "servidor", servers: "servidor", servidores: "servidor",
  widgets: "widget",
  home: "inicial", screen: "tela",
};

/** Palavras de resumo que aparecem em qualquer notícia (só entram no `all`). */
const SUMMARY_NOISE = new Set<string>([
  "recurso", "recursos", "funcao", "segundo", "mesmo", "mesma", "pode", "podem", "fazer", "feito",
  "permite", "permitem", "agora", "forma", "parte", "outro", "outra", "outros", "outras", "todo",
  "toda", "todos", "todas", "cada", "tambem", "alem", "desde", "durante", "mostra", "mostram",
  "passo", "ficou", "fica", "deixa", "deixam", "partir", "alguns", "algumas", "novas", "novos",
  "sobre", "entre", "mais", "menos", "ate", "apos", "pelo", "pela", "com", "sem", "por",
]);

const PT_MARKERS = new Set<string>([
  "de", "da", "do", "das", "dos", "que", "para", "com", "uma", "um", "em", "no", "na", "nos", "nas", "por",
  "como", "mais", "foi", "sao", "ao", "aos", "seu", "sua", "seus", "suas", "voce", "nao", "pra", "ja", "ate",
  "apos", "sobre", "agora", "vai", "tem", "esta", "este", "pelo", "pela", "contra", "entre", "quando",
]);
const EN_MARKERS = new Set<string>([
  "the", "of", "to", "and", "in", "for", "with", "is", "on", "are", "how", "why", "what", "your", "its",
  "has", "have", "will", "its", "from", "at", "by", "an", "be", "this", "that", "as", "it", "new", "after",
  "over", "into", "about", "just", "now", "more", "than", "was", "were", "can", "could", "get", "gets",
]);

/** Idioma do título: "pt", "en" ou null (sem sinal claro). Heurística por palavras funcionais. */
export function titleLanguage(title: string): "pt" | "en" | null {
  const text = stripVehicleSuffix(title ?? "");
  let pt = /[ãõçáéíóúâêô]/i.test(text) ? 1 : 0;
  let en = 0;
  for (const w of text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z]+/)) {
    if (PT_MARKERS.has(w)) pt++;
    if (EN_MARKERS.has(w)) en++;
  }
  if (pt > en) return "pt";
  if (en > pt) return "en";
  return null;
}

function bridgeCanon(raw: string): string | null {
  let t = BRIDGE_CANON[raw] ?? raw;
  if (!(t in BRIDGE_CANON) && t.length > 4 && t.endsWith("s") && !t.endsWith("ss")) t = t.slice(0, -1);
  t = BRIDGE_CANON[t] ?? t;
  if (STOP.has(t) || STOP.has(raw) || SUMMARY_NOISE.has(t) || SUMMARY_NOISE.has(raw)) return null;
  return t;
}

function bridgeSet(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of tokenize(text)) {
    const t = bridgeCanon(raw);
    if (t) out.add(t);
  }
  return out;
}

/** `head`: título + slug; `all`: head + resumo. */
export function bridgeTokens(item: AnchorOverlapItem): { head: Set<string>; all: Set<string> } {
  const head = bridgeSet(`${stripVehicleSuffix(item.title ?? "")} ${urlSlugText(item.url)}`);
  const summary = (item.summary ?? "").replace(/https?:\/\/\S+/g, " ").replace(/\bwww\.\S+/g, " ");
  const all = new Set<string>([...head, ...bridgeSet(summary)]);
  return { head, all };
}

/** Mínimo de tokens de título+slug em comum. */
export const BRIDGE_MIN_HEAD = 2;
/** Mínimo de tokens em comum contando o resumo. */
export const BRIDGE_MIN_ALL = 4;

/**
 * Mesma história EN×PT por conceito + resumo? `null` quando não casa. Só
 * sinaliza (warning); `shared` traz os tokens de título/slug primeiro.
 */
export function bridgeOverlap(a: AnchorOverlapItem, b: AnchorOverlapItem): AnchorOverlapMatch | null {
  // Só o par EN×PT: dentro do mesmo idioma, `anchorOverlap` já cobre o que é
  // seguro, e medido no acervo (136 edições) a ponte PT×PT só acrescentava
  // falso positivo (pautas vizinhas com 2 palavras de título em comum).
  const la = titleLanguage(a.title);
  const lb = titleLanguage(b.title);
  if (!la || !lb || la === lb) return null;
  const ta = bridgeTokens(a);
  const tb = bridgeTokens(b);
  const head = [...ta.head].filter((t) => tb.head.has(t)).sort();
  if (head.length < BRIDGE_MIN_HEAD) return null;
  const all = [...ta.all].filter((t) => tb.all.has(t));
  if (all.length < BRIDGE_MIN_ALL) return null;
  const rest = all.filter((t) => !head.includes(t)).sort();
  return { shared: [...head, ...rest], acronyms: [] };
}

/** Rótulo do sinal da ponte EN×PT. */
export function formatBridgeSignal(m: AnchorOverlapMatch): string {
  return `termos em comum (EN×PT, com resumo): ${m.shared.join(", ")}`;
}

/** Sinal de mesma história: termos-âncora literais, ou a ponte EN×PT. */
export function storyOverlapSignal(a: AnchorOverlapItem, b: AnchorOverlapItem): string | null {
  const m = anchorOverlap(a, b);
  if (m) return formatAnchorSignal(m);
  const bridge = bridgeOverlap(a, b);
  return bridge ? formatBridgeSignal(bridge) : null;
}

// ---------------------------------------------------------------------------
// #16253: nome próprio do título citado no TEXTO do outro
// ---------------------------------------------------------------------------

/** Citações mínimas no texto: uma só costuma ser link de "leia também". */
export const NAME_IN_TEXT_MIN_MENTIONS = 2;

/**
 * Nomes próprios do título de `item` (termos-âncora de `storyAnchorTokens`
 * escritos com maiúscula fora da 1ª palavra) que o `text` de outra matéria cita
 * 2+ vezes e nunca em minúscula (palavra comum, como "Code", cai fora). Caso
 * 261223: D3 "Introducing OpenAI Voyager" × candidato cujo título e resumo não
 * citam Voyager, só o corpo. Só sinaliza.
 */
export function titleNamesInText(item: AnchorOverlapItem, text: string): string[] {
  const anchors = storyAnchorTokens({ title: item.title, url: item.url });
  const words = stripVehicleSuffix(item.title ?? "").split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(1);
  const out = new Set<string>();
  for (const word of words) {
    if (!/^\p{Lu}/u.test(word) || !anchors.has(normalizeWord(word))) continue;
    const count = (w: string) => [...text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}-])${w}(?![\\p{L}\\p{N}-])`, "gu"))].length;
    if (count(word.toLowerCase()) === 0 && count(word) >= NAME_IN_TEXT_MIN_MENTIONS) out.add(word);
  }
  return [...out];
}
