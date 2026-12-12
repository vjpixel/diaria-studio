/**
 * lib/launch-coverage-dedup.ts (#15260)
 *
 * Cobertura de imprensa de um lançamento que a diar.ia.br já publicou pelo
 * link OFICIAL. Caso real da 261211: "Claude Ship: Anthropic lança IA que
 * revisa, corrige e aprova código antes de ele ir ao ar" (exame.com, score 85,
 * 6º finalista) chegou ao gate 4 depois de
 * `https://claude.com/resources/articles/introducing-claude-ship` ter saído na
 * 261125. O Pass-1f (#9249) teria casado os dois pelo nome "Ship" (sinal A1),
 * mas só olha as últimas `DEFAULT_PAST_WINDOW` (3) edições; a 261125 estava a
 * 12 edições de distância.
 *
 * Aqui a janela é a de `past-editions.md` inteira (35 edições), e por isso o
 * sinal é bem mais estreito que o A1, para não pegar matéria diferente:
 *
 *   1. O item passado é LANÇAMENTO OFICIAL: URL na whitelist de lançamentos
 *      (`isOfficialLancamentoUrl`, a mesma do `validate-lancamentos.ts`, #160).
 *   2. O candidato NÃO é do site do fabricante (`isManufacturerUrl`: anúncio,
 *      changelog, docs, central de ajuda). Post oficial novo é outro anúncio.
 *   3. NOME DO PRODUTO em comum, como PAR "empresa/marca + nome": token de
 *      empresa (`EVENT_COMPANY_ALIASES`: Claude, Gemini, ChatGPT...) seguido
 *      de um nome capitalizado distintivo ("Claude Ship"). O par é lido do
 *      título publicado e do slug da URL oficial ("introducing-claude-ship").
 *      Palavra comum isolada ("Mode", "Search") nunca casa sozinha, e o par
 *      exige o nome capitalizado também no título do candidato.
 *
 * Remoção x marcação: remove só quando o candidato fala do lançamento em si
 * (verbo de anúncio no título/resumo, `hasLaunchVerb`) e a publicação oficial
 * está dentro de `LAUNCH_COVERAGE_REMOVE_MAX_DAYS`. Sem isso ("Claude Ship
 * ganha suporte a GitLab", fato novo sobre o mesmo produto), o item fica no
 * pool marcado para o editor decidir no gate.
 *
 * Funcionalidade nova de produto existente (#15302): o par empresa+nome
 * identifica a LINHA de produto, não o anúncio. "Google Tradutor lança modo de
 * conversa offline" casava "Google Tradutor passa a traduzir voz em menos de
 * 2 s" e saía do pool em silêncio. A remoção agora exige, além do verbo e da
 * janela, duas evidências de que é o MESMO anúncio (sem elas, só marca):
 *
 *   a. O par está no SLUG da URL oficial (`introducing-claude-ship`): o post
 *      oficial é o lançamento daquele produto, não uma novidade de uma linha
 *      contínua ("Google Vids", "Google Tradutor").
 *   b. O título do candidato não traz termo de funcionalidade ausente do
 *      título/slug oficial (`hasUnmatchedFeatureTerms`): termo de conteúdo
 *      sem eco no oficial é outra funcionalidade, mesmo que outro termo do
 *      título ecoe (#15351; tolerância de 1 termo descrita na função).
 *
 * Puro, sem I/O.
 */
import { capitalizedNames, EVENT_COMPANY_ALIASES, eventTokens } from "./event-dedup.ts";
import { hasLaunchVerb, isOfficialLancamentoUrl } from "./launch-heuristics.ts";
import { isManufacturerUrl } from "./official-domains.ts";
import { canonicalize } from "./url-utils.ts";
import type { Article } from "./types/article.ts";

/** Lançamento oficial publicado numa edição passada. */
export interface PastOfficialLaunch {
  url: string;
  title: string;
  /** AAMMDD da edição que publicou. */
  aammdd: string;
}

/**
 * Distância máxima (dias de calendário) para REMOVER a cobertura. Acima dela
 * o match só marca: imprensa sobre um lançamento de mais de um mês costuma ser
 * fato novo (preço, expansão, problema), não o anúncio.
 */
export const LAUNCH_COVERAGE_REMOVE_MAX_DAYS = 30;

function norm(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/**
 * Pares "empresa + nome do produto" do título, normalizados ("claude ship").
 * O 2º token precisa ser nome capitalizado distintivo do próprio título
 * (`capitalizedNames`: fora de início de frase, fora da stoplist de empresas,
 * lugares e termos genéricos como "Code", "Agent", "Pro").
 */
export function productNamePairs(title: string): Set<string> {
  const out = new Set<string>();
  if (!title) return out;
  const names = capitalizedNames(title);
  // Separadores entre as palavras: o par só vale colado por espaço. "Gemini,
  // Notebook ou Flow?" lista produtos, não nomeia o "Gemini Notebook".
  const parts = title.replace(/\[[^\]]*\]/g, " ").split(/([^\p{L}\p{N}]+)/u);
  const ws: string[] = [];
  const gapAfter: boolean[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1 || !parts[i]) continue;
    ws.push(parts[i]);
    gapAfter.push(/^\s+$/.test(parts[i + 1] ?? ""));
  }
  for (let i = 0; i < ws.length - 1; i++) {
    if (!gapAfter[i]) continue;
    const a = norm(ws[i]);
    const b = norm(ws[i + 1]);
    if (!Object.hasOwn(EVENT_COMPANY_ALIASES, a)) continue;
    if (!/^\p{Lu}/u.test(ws[i + 1]) || !names.has(b)) continue;
    out.add(`${a} ${b}`);
  }
  return out;
}

/**
 * Último segmento do path da URL oficial como título em Title Case
 * ("introducing-claude-ship" → "Introducing Claude Ship"). O slug costuma
 * trazer o nome do produto em inglês mesmo quando o título publicado veio
 * traduzido.
 */
export function slugAsTitle(url: string): string {
  try {
    const seg = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    return seg
      .replace(/\.[a-z0-9]+$/i, "")
      .split(/[-_]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ");
  } catch {
    return "";
  }
}

/** Pares de produto de um lançamento passado: título publicado + slug da URL. */
export function pastLaunchPairs(launch: PastOfficialLaunch): Set<string> {
  return new Set([...productNamePairs(launch.title), ...productNamePairs(slugAsTitle(launch.url))]);
}

/**
 * Itens com link OFICIAL de lançamento em `past-editions.md`, nas seções
 * anteriores a `currentAammdd` (todas as que o arquivo guarda, 35 edições).
 * Formato da linha: `- {url} — {título}`.
 */
export function extractPastOfficialLaunches(md: string, currentAammdd?: string): PastOfficialLaunch[] {
  const out: PastOfficialLaunch[] = [];
  for (const section of md.split(/\n(?=## \d{4}-\d{2}-\d{2})/)) {
    const dm = section.match(/^## \d{2}(\d{2})-(\d{2})-(\d{2})/m);
    if (!dm) continue;
    const aammdd = `${dm[1]}${dm[2]}${dm[3]}`;
    if (currentAammdd && aammdd >= currentAammdd) continue;
    for (const m of section.matchAll(/^-\s+(https?:\/\/\S+)[^\S\n]+—[^\S\n]+(.+)$/gm)) {
      const url = m[1].replace(/[.,);]+$/, "");
      if (!isOfficialLancamentoUrl(url)) continue;
      out.push({ url, title: m[2].trim(), aammdd });
    }
  }
  return out;
}

export interface LaunchCoverageMatch {
  launch: PastOfficialLaunch;
  /** Par(es) "empresa nome" em comum. */
  shared: string[];
  /** `true` = remover; `false` = só marcar para o editor. */
  removable: boolean;
}

/**
 * Palavras que não descrevem funcionalidade: função PT/EN, verbos de anúncio
 * e de disponibilidade, e genéricos de manchete ("nova ferramenta", "agora").
 * Normalizadas (minúsculas, sem acento). Termos com menos de 4 letras já
 * ficam de fora pelo comprimento.
 */
const NON_FEATURE_TERMS = new Set<string>([
  // função
  "para", "pela", "pelo", "pelas", "pelos", "como", "mais", "menos", "sobre", "entre", "antes", "depois", "desde",
  "quando", "onde", "esta", "este", "isso", "essa", "esse", "agora", "ainda", "tambem", "todos", "todas", "cada",
  "seus", "suas", "with", "from", "into", "your", "that", "this", "have", "will", "more", "than", "about", "after",
  "their", "them", "what", "when", "were", "here", "just", "only", "also", "anyone", "everyone", "every",
  // anúncio / disponibilidade
  "lanca", "lancam", "lancamento", "lancou", "lancar", "apresenta", "apresentam", "apresentou", "revela", "revelou",
  "anuncia", "anunciou", "anuncio", "disponibiliza", "disponivel", "disponiveis", "chega", "chegam", "chegou",
  "ganha", "ganham", "ganhou", "passa", "passam", "recebe", "recebem", "estreia", "libera", "liberou", "testa",
  "introducing", "introduces", "introduce", "launch", "launches", "launched", "launching", "unveils", "unveiled",
  "announces", "announced", "announcing", "release", "releases", "released", "available", "meet", "debuts", "rolls",
  "rolling", "brings", "gets", "adds", "expands", "coming", "today", "free", "cost",
  // genéricos de manchete
  "nova", "novo", "novas", "novos", "novidade", "novidades", "ferramenta", "ferramentas", "recurso", "recursos",
  "funcao", "funcoes", "funcionalidade", "funcionalidades", "usuarios", "usuario", "pessoas", "empresa", "empresas",
  "brasil", "brasileiros", "mundo", "versao", "atualizacao", "users", "user", "feature", "features", "tool", "tools",
  "update", "version", "people", "world", "inteligencia", "artificial", "modelo", "modelos", "model", "models",
]);

/** Termos de conteúdo de um título, sem o par de produto e sem os genéricos. */
function featureTerms(title: string, exclude: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const t of eventTokens(title)) {
    if (t.length < 4 || /^\d/.test(t)) continue;
    if (exclude.has(t) || NON_FEATURE_TERMS.has(t) || Object.hasOwn(EVENT_COMPANY_ALIASES, t)) continue;
    out.add(t);
  }
  return out;
}

/** Mesmo termo com flexão diferente ("corrige"/"corrigir", "translate"/"translation"): 5 letras em comum no início. */
function sameTerm(a: string, b: string): boolean {
  if (a === b) return true;
  return a.length >= 5 && b.length >= 5 && a.slice(0, 5) === b.slice(0, 5);
}

/**
 * O título do candidato fala de funcionalidade que o título/slug oficial não
 * cita? Título que só nomeia o produto ("Anthropic lança Claude Ship") não tem
 * termo sobrando: `false`.
 *
 * #15351: basta um termo com eco no oficial para o resto NÃO ser ignorado.
 * "Anthropic lança integração do Claude Ship com GitLab para revisar código"
 * ecoa "revisar"/"código" do anúncio, mas "integração" e "GitLab" são a
 * novidade: `true` (marca). A regra é "todo termo de conteúdo do candidato
 * ecoa no oficial", com UMA tolerância estreita, para a manchete de imprensa
 * que descreve o próprio anúncio com uma palavra a mais (caso real do #15260,
 * "... revisa, corrige e aprova código", contra "revisa, corrige e aprova pull
 * requests"): um único termo sem eco passa quando ao menos 2 termos ecoam e
 * ele não é nome capitalizado (produto/plataforma nova, "GitLab"). Fora disso,
 * qualquer termo sem eco é funcionalidade nova.
 */
export function hasUnmatchedFeatureTerms(candidateTitle: string, launch: PastOfficialLaunch, shared: ReadonlyArray<string>): boolean {
  const pairWords = new Set(shared.flatMap((p) => p.split(" ")));
  const cand = featureTerms(candidateTitle, pairWords);
  if (cand.size === 0) return false;
  const official = new Set([...featureTerms(launch.title, pairWords), ...featureTerms(slugAsTitle(launch.url), pairWords)]);
  const unmatched: string[] = [];
  let matched = 0;
  for (const c of cand) {
    if ([...official].some((o) => sameTerm(c, o))) matched++;
    else unmatched.push(c);
  }
  if (unmatched.length === 0) return false;
  if (unmatched.length === 1 && matched >= 2 && !capitalizedNames(candidateTitle).has(unmatched[0])) return false;
  return true;
}

function aammddToMs(x: string): number | undefined {
  const m = /^(\d{2})(\d{2})(\d{2})$/.exec(x);
  if (!m) return undefined;
  return Date.UTC(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/**
 * O candidato é cobertura de imprensa de um lançamento oficial já publicado?
 * Prefere o match removível; sem nenhum, devolve o 1º só-marcação; sem
 * evidência, `null` (default seguro: mantém).
 */
export function findLaunchCoverage(
  candidate: { url: string; title?: string; summary?: string },
  launches: ReadonlyArray<PastOfficialLaunch>,
  currentAammdd?: string,
): LaunchCoverageMatch | null {
  const title = candidate.title ?? "";
  if (!title || launches.length === 0) return null;
  // Site do fabricante (anúncio, changelog, docs, central de ajuda) não é
  // cobertura de imprensa: é outro post oficial (#11004, `isManufacturerUrl`).
  if (isManufacturerUrl(candidate.url)) return null;
  const pairs = productNamePairs(title);
  if (pairs.size === 0) return null;
  const candidateKey = canonicalize(candidate.url);
  const isLaunchStory = hasLaunchVerb({ url: candidate.url, title, summary: candidate.summary ?? "" } satisfies Article);
  const currentMs = currentAammdd ? aammddToMs(currentAammdd) : undefined;
  let weak: LaunchCoverageMatch | null = null;
  for (const launch of launches) {
    if (canonicalize(launch.url) === candidateKey) continue; // URL igual é do Pass 1
    const lp = pastLaunchPairs(launch);
    const shared = [...pairs].filter((p) => lp.has(p));
    if (shared.length === 0) continue;
    const pastMs = aammddToMs(launch.aammdd);
    const days = currentMs !== undefined && pastMs !== undefined ? (currentMs - pastMs) / 86_400_000 : undefined;
    const recent = days !== undefined && days >= 0 && days <= LAUNCH_COVERAGE_REMOVE_MAX_DAYS;
    // #15302: par fora do slug = linha de produto; termo de funcionalidade
    // sem eco no oficial = outra novidade. Nos dois casos, só marca.
    const slugPairs = productNamePairs(slugAsTitle(launch.url));
    const productLaunch = shared.some((p) => slugPairs.has(p));
    const removable =
      isLaunchStory && recent && productLaunch && !hasUnmatchedFeatureTerms(title, launch, shared);
    const match = { launch, shared, removable };
    if (match.removable) return match;
    weak ??= match;
  }
  return weak;
}
