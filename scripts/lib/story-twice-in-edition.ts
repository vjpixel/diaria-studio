/**
 * story-twice-in-edition.ts (#11496)
 *
 * A MESMA HISTÓRIA duas vezes na edição FINAL (`02-reviewed.md`), com URL e
 * título diferentes. Roda no Stage 4, depois de qualquer troca no gate
 * (`swap-destaque.ts`, `promote-to-destaque.ts`, edição manual), que mexe nos
 * destaques sem rodar de novo o dedup do Stage 1. Dois casos reais da edição
 * 261029:
 *
 *   - Genie 4 em D2 (deepmind.google) e em LANÇAMENTOS (blog.google): mesma
 *     história dentro da edição. Sinais de `isIntraEditionDuplicate`
 *     (dedup-intra-edition.ts), os mesmos do Stage 1.
 *   - Siri em português demovida de D3 para o RADAR, repetindo o D2 de 261028:
 *     mesma história de uma edição recente. Sinal de MESMO FATO por
 *     produto+versão no TÍTULO (`findSameFactMatches`, #9100), contra o que de
 *     fato saiu nas últimas edições (o `02-reviewed.md` delas, não o
 *     `01-approved.json`, que não reflete as trocas do gate).
 *   - #16225: manchete de imprensa omite a versão, que só aparece na descrição
 *     (caso 261223: GPT-Live-1.2 e Claude Opus/Sonnet 5.6). O mesmo sinal lê
 *     também o RESUMO do item corrente, contra destaques E itens de seção
 *     passados (`summaryOnlyMatches`).
 *
 * Pure, sem I/O: quem lê os arquivos é a invariante `story-twice-in-edition`
 * (`invariant-checks/stage-4.ts`). Só sinaliza; o editor decide no gate 4 se é
 * desdobramento ou corte.
 */

import { extractCompanyMentionsFromUrl, extractCompanyMentionsIntra, isIntraEditionDuplicate } from "../dedup-intra-edition.ts";
import { findSameFactMatches, extractVersionedProducts, extractProductVariants } from "./same-fact-check.ts";
import { canonicalize } from "./url-utils.ts";
import { storyOverlapSignal, storyAnchorTokens, bridgeTokens, urlSlugText } from "./story-anchor-overlap.ts"; // #15016, #15690, #15692, #15923

export interface StoryItem {
  /** "D1".."D3" para destaque; nome da seção para item do pool. */
  label: string;
  title: string;
  url: string;
  summary?: string;
}

export interface PastStoryItem extends StoryItem {
  aammdd: string;
  /** Destaque da edição passada? (senão, item de seção). */
  highlight: boolean;
}

export interface StoryTwiceWarning {
  scope: "edition" | "past";
  item_label: string;
  item_title: string;
  item_url: string;
  matched_label: string;
  matched_title: string;
  matched_url?: string;
  /** Só em `scope: "past"`. */
  matched_edition?: string;
  /** Sinal que casou: match_type do dedup intra ou `produto: ios 27.2`. */
  signal: string;
}

/**
 * Seções fora da comparação: tutorial (USE MELHOR), vídeo e pesquisa sobre um
 * lançamento são formato deliberado, não a mesma notícia repetida. Medido no
 * acervo (136 edições): incluídas, elas respondiam por metade dos avisos
 * ("Prompting Claude Opus 5" × D1 "Anthropic lança o Claude Opus 5").
 */
export const STORY_TWICE_EXCLUDED_SECTION_RE = /USE MELHOR|V[IÍ]DEO|PESQUISA/i;

/**
 * Compara (1) cada destaque com os destaques anteriores, (2) cada item do
 * pool com os destaques e entre si (#12327) e (3) cada item da edição com os DESTAQUES publicados
 * nas edições passadas (produto+versão no título, ou termos-âncora em
 * título+slug da URL desde o #15016 — os dois de alta precisão). Por esses
 * sinais de TÍTULO, item de seção passado fica de fora porque "Gemini 3.8" em
 * dois LANÇAMENTOS seguidos é, no acervo, quase sempre outro anúncio da mesma
 * família. A exceção (#16225) é a evidência pelo RESUMO do item corrente, que
 * compara também com os itens de seção passados: o ruído medido em 30 edições
 * foi de 1 aviso, e o caso real (GPT-Live-1.2 em LANÇAMENTOS) só está lá. No
 * máximo 1 aviso por item, o da própria edição antes do da edição passada.
 * USE MELHOR/VÍDEO/PESQUISA ficam fora dos dois lados.
 */
/**
 * Mesmo produto+versão nos TÍTULOS de dois itens da mesma edição, sem segundo
 * sinal. No Stage 1 a versão sozinha não remove nada (review da PR #9430:
 * "GPT-6.1 banido" × "GPT-6.1 ganha voz"), mas na edição final o writer já
 * reescreveu o destaque em português e os sinais de vocabulário somem: caso
 * 261029, D2 "Genie 4 cria mundos que você comanda por texto" × LANÇAMENTO
 * "We’re announcing Genie 4, our new world model…" não dividem nenhuma palavra
 * além de "Genie 4". Aqui o resultado é só aviso, então a versão basta.
 * Variantes nomeadas diferentes ("GPT-6.1 Sol" × "GPT-6.1 Astra") não casam.
 */
function sharedVersionedProduct(
  item: StoryItem,
  against: StoryItem[],
): { match_type: string; matched_highlight: string } | null {
  const mine = extractVersionedProducts(item.title);
  if (mine.size === 0) return null;
  const myVariants = extractProductVariants(item.title);
  for (const h of against) {
    if (canonicalize(h.url) === canonicalize(item.url)) continue;
    const theirs = extractVersionedProducts(h.title);
    const theirVariants = extractProductVariants(h.title);
    const shared = [...mine].filter((p) => {
      if (!theirs.has(p)) return false;
      const a = myVariants.get(p);
      const b = theirVariants.get(p);
      return !(a !== undefined && b !== undefined && a !== b);
    });
    if (shared.length > 0) return { match_type: `produto: ${shared.join(", ")}`, matched_highlight: h.title };
  }
  return null;
}

/** #12327: bilingual topic anchors supplement lexical matching. A company
 * alone (or AI alone) never identifies a story. Require two shared topics;
 * title-only evidence avoids incidental mentions in long summaries. */
const POOL_TOPICS = [
  /\b(?:schools?|classrooms?|escolas?|salas? de aula)\b/,
  /\b(?:forcing|forced|forces|obriga(?:r|m|ndo)?|obrigatori[oa]s?|compulsory|mandatory)\b/,
  /\b(?:search|buscador(?:es)?|busca)\b/,
  /\b(?:ai overviews?|resumos? (?:de|por) ia)\b/,
];

function sharedPoolTopics(a: StoryItem, b: StoryItem): boolean {
  const normalize = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const left = normalize(a.title);
  const right = normalize(b.title);
  const companies = extractCompanyMentionsIntra(a.title);
  if (![...extractCompanyMentionsIntra(b.title)].some(c => companies.has(c))) return false;
  const shared = POOL_TOPICS.map(topic => topic.test(left) && topic.test(right));
  // Generic action + search is not enough: retain a specific subject anchor.
  return (shared[0] || shared[3]) && shared.filter(Boolean).length >= 2;
}

/**
 * #15923: mesma história pool × pool quando o par é "empresa + órgão regulador
 * + assunto", com a empresa só na URL de um lado e o regulador só no resumo.
 * Caso 261218: RADAR blog.google "Providing schools and parents controls for AI
 * products" (oficial) × RADAR Chalkbeat "Google reverses course on AI search
 * features in schools under pressure from the feds" (imprensa), o acordo do
 * Google com a FTC sobre IA nas escolas. Os dois títulos são em inglês e quase
 * não dividem palavra; "Google" só está na URL do primeiro e "FTC" só no
 * resumo do primeiro e no slug do segundo.
 *
 * Exige os três juntos (conservador, só aviso): (1) empresa em comum no título
 * ou no host/caminho da URL; (2) o MESMO órgão regulador em título, slug ou
 * resumo dos dois; (3) 2+ termos de assunto em comum no resumo/título/slug,
 * sem contar empresa nem regulador. Duas matérias sobre o mesmo regulador e a
 * mesma empresa mas assuntos diferentes (antitruste de anúncios × escolas) não
 * dividem 2 termos de assunto.
 */
const REGULATOR_RES: Array<[string, RegExp]> = [
  ["ftc", /\b(?:ftc|federal trade commission|comissao federal de comercio)\b/],
  ["doj", /\b(?:doj|department of justice|departamento de justica)\b/],
  ["fcc", /\b(?:fcc|federal communications commission)\b/],
  ["comissao europeia", /\b(?:european commission|comissao europeia)\b/],
];

/** EN/PT → termo canônico, só para o assunto comum (local, não altera `BRIDGE_CANON`). */
const REGULATOR_STORY_CANON: Record<string, string> = {
  school: "escola", schools: "escola", escola: "escola", escolas: "escola",
  search: "busca", buscador: "busca", buscadores: "busca", busca: "busca", buscas: "busca",
  parents: "pai", parent: "pai", pais: "pai", pai: "pai",
  children: "crianca", kids: "crianca", criancas: "crianca", crianca: "crianca",
  students: "aluno", student: "aluno", alunos: "aluno", aluno: "aluno",
};

function foldText(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function regulatorsOf(item: StoryItem): Set<string> {
  const text = foldText(`${item.title} ${urlSlugText(item.url).replace(/-/g, " ")} ${item.summary ?? ""}`);
  return new Set(REGULATOR_RES.filter(([, re]) => re.test(text)).map(([name]) => name));
}

function companiesOf(item: StoryItem): Set<string> {
  return new Set([...extractCompanyMentionsIntra(item.title), ...extractCompanyMentionsFromUrl(item.url)]);
}

function regulatorStorySignal(a: StoryItem, b: StoryItem): string | null {
  const company = [...companiesOf(a)].filter(c => companiesOf(b).has(c));
  if (company.length === 0) return null;
  const rb = regulatorsOf(b);
  const regulator = [...regulatorsOf(a)].filter(r => rb.has(r));
  if (regulator.length === 0) return null;
  const topics = (item: StoryItem): Set<string> => {
    const out = new Set<string>();
    for (const t of bridgeTokens(item).all) {
      const canon = REGULATOR_STORY_CANON[t] ?? t;
      if (canon === "ftc" || canon === "doj" || canon === "fcc") continue;
      out.add(canon);
    }
    return out;
  };
  const tb = topics(b);
  const shared = [...topics(a)].filter(t => tb.has(t) && !company.includes(t));
  if (shared.length < 2) return null;
  return `empresa + órgão regulador + assunto: ${company[0]}, ${regulator[0]}, ${shared.sort().join(", ")}`;
}

/** Warning-only pool × pool check, shared by Stage 1 and final Stage 4. */
export function findPoolStoryTwice(pool: StoryItem[]): StoryTwiceWarning[] {
  const eligible = pool.filter(it => !STORY_TWICE_EXCLUDED_SECTION_RE.test(it.label));
  const warnings: StoryTwiceWarning[] = [];
  eligible.forEach((item, i) => {
    for (const other of eligible.slice(0, i)) {
      if (canonicalize(item.url) === canonicalize(other.url)) continue;
      const match = isIntraEditionDuplicate({ ...item }, [{ ...other }]);
      // #15016: termos-âncora em título+slug (caso 261208, Reuters × Axios
      // sobre a NSA: “NSA” tem 3 letras e o entity-match pede 4+).
      const topics = !match && sharedPoolTopics(item, other);
      const anchor = !match && !topics ? storyOverlapSignal(item, other) : null;
      const regulator = !match && !topics && !anchor ? regulatorStorySignal(item, other) : null;
      if (!match && !topics && !anchor && !regulator) continue;
      warnings.push({
        scope: "edition", item_label: item.label, item_title: item.title, item_url: item.url,
        matched_label: other.label, matched_title: other.title, matched_url: other.url,
        signal: match?.match_type ?? anchor ?? regulator ?? "entity_topic",
      });
      break;
    }
  });
  return warnings;
}

/** #15016: termos-âncora em comum (título + slug da URL), ver `story-anchor-overlap.ts`. */
function sharedAnchors(
  item: StoryItem,
  against: StoryItem[],
): { match_type: string; matched_highlight: string } | null {
  for (const h of against) {
    if (canonicalize(h.url) === canonicalize(item.url)) continue;
    const m = storyOverlapSignal(item, h);
    if (m) return { match_type: m, matched_highlight: h.title };
  }
  return null;
}

/**
 * Tokens-âncora (título + slug) no máximo: o item é "a página do produto", não
 * uma matéria que só cita o nome. "Nano Banana, Google DeepMind" em
 * deepmind.google/models/nano-banana/ tem 2 (nano, banana).
 */
export const FAMILY_PAGE_MAX_ANCHOR_TOKENS = 3;

/**
 * #15692: página/hub genérica de uma FAMÍLIA de produto com a versão só no
 * RESUMO. O destaque passado diz "Nano Banana 3"; o item diz "Nano Banana" no
 * título e no slug (sem versão) e traz "Nano Banana 3" no resumo. Nenhum dos
 * outros sinais olha o resumo do item (produto+versão é do título, os termos-
 * âncora são de título+slug), então o par passava. Exige os três juntos, para
 * manter o falso positivo baixo:
 *   - a palavra do produto do destaque passado é termo-âncora do item (título
 *     ou slug); nomes genéricos (Claude, Gemini, GPT...) saem do conjunto de
 *     âncoras e nunca disparam isto;
 *   - o item é página do produto, com no máximo 3 termos-âncora;
 *   - o resumo do item cita o MESMO produto+versão do destaque (aqui a versão
 *     inteira vale, "Nano Banana 3": a família já está ancorada no título),
 *     sem variante nomeada diferente, e o título não traz outra versão.
 * Warning-only, como o resto do módulo.
 */
function familyVersionInSummary(item: StoryItem, p: PastStoryItem): string | null {
  const summary = item.summary ?? "";
  if (!summary) return null;
  const pastProducts = extractVersionedProducts(p.title);
  if (pastProducts.size === 0) return null;
  const anchors = storyAnchorTokens(item);
  if (anchors.size === 0 || anchors.size > FAMILY_PAGE_MAX_ANCHOR_TOKENS) return null;
  const inSummary = extractVersionedProducts(summary);
  if (inSummary.size === 0) return null;
  const titleProducts = extractVersionedProducts(item.title);
  const pastVariants = extractProductVariants(p.title);
  const summaryVariants = extractProductVariants(summary);
  for (const product of pastProducts) {
    const word = product.split(" ")[0].normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (!anchors.has(word)) continue;
    if (!inSummary.has(product)) continue;
    // Título com outra versão do mesmo produto: é outro fato, não a página genérica.
    if ([...titleProducts].some((t) => t.split(" ")[0] === product.split(" ")[0])) continue;
    const a = pastVariants.get(product);
    const b = summaryVariants.get(product);
    if (a !== undefined && b !== undefined && a !== b) continue;
    return `produto na família (título/slug) + versão no resumo: ${product}`;
  }
  return null;
}

/**
 * #16225: MESMO FATO em que a versão do produto só está no RESUMO do item
 * corrente. Vale a regra do resumo em `findSameFactMatches` (só versão com
 * ponto). Passados que casariam pelo TÍTULO do item saem da comparação: esse
 * par é do sinal de título, que não olha item de seção passado. Só aviso,
 * nunca remoção (#9456: versão no resumo pode ser contexto).
 */
function summaryOnlyMatches(items: StoryItem[], past: PastStoryItem[]): StoryTwiceWarning[] {
  const out: StoryTwiceWarning[] = [];
  const eligible = past.filter((p) => !STORY_TWICE_EXCLUDED_SECTION_RE.test(p.label));
  const pastByKey = new Map(eligible.map((p) => [`${p.aammdd}\u0000${p.title}`, p]));
  for (const item of items) {
    if (!item.summary) continue;
    const titleProducts = extractVersionedProducts(item.title);
    const [w] = findSameFactMatches(
      [{ kind: item.label, title: "", url: item.url, summary: item.summary }],
      eligible
        .filter((p) => ![...extractVersionedProducts(p.title)].some((x) => titleProducts.has(x)))
        .map((p) => ({ title: p.title, aammdd: p.aammdd, url: p.url, bucket: p.highlight ? "highlight" : p.label })),
    );
    if (!w) continue;
    const p = pastByKey.get(`${w.matched_edition}\u0000${w.matched_title}`);
    out.push({
      scope: "past",
      item_label: item.label,
      item_title: item.title,
      item_url: item.url,
      matched_label: p?.label ?? w.matched_bucket,
      matched_title: w.matched_title,
      ...(w.matched_url ? { matched_url: w.matched_url } : {}),
      matched_edition: w.matched_edition,
      signal: `produto no resumo: ${w.shared_products.join(", ")}`,
    });
  }
  return out;
}

export function findStoryTwice(
  highlights: StoryItem[],
  pool: StoryItem[],
  past: PastStoryItem[] = [],
  /** #15692: janela mais larga de DESTAQUES passados, só para o sinal de família+versão no resumo
   *  (alta precisão). Sem ele, usa `past`. */
  familyPast?: PastStoryItem[],
): StoryTwiceWarning[] {
  const warnings: StoryTwiceWarning[] = [];
  const warned = new Set<string>();
  pool = pool.filter((it) => !STORY_TWICE_EXCLUDED_SECTION_RE.test(it.label));
  const allPast = past; // #16225: com itens de seção, só para a evidência por resumo
  past = past.filter((p) => p.highlight);
  const wide = (familyPast ?? past).filter((p) => p.highlight);
  const hlByTitle = new Map(highlights.map((h) => [h.title, h]));
  const hlUrls = new Set(highlights.map((h) => canonicalize(h.url)));

  const intra = (item: StoryItem, against: StoryItem[]): void => {
    if (against.length === 0) return;
    const m = isIntraEditionDuplicate(
      { url: item.url, title: item.title, summary: item.summary },
      against.map((h) => ({ url: h.url, title: h.title, summary: h.summary })),
    ) ?? sharedVersionedProduct(item, against) ?? sharedAnchors(item, against);
    if (!m) return;
    const other = hlByTitle.get(m.matched_highlight);
    warnings.push({
      scope: "edition",
      item_label: item.label,
      item_title: item.title,
      item_url: item.url,
      matched_label: other?.label ?? "destaque",
      matched_title: m.matched_highlight,
      ...(other ? { matched_url: other.url } : {}),
      signal: m.match_type,
    });
    warned.add(canonicalize(item.url));
  };

  highlights.forEach((h, i) => intra(h, highlights.slice(0, i)));
  for (const item of pool) {
    // Espelho do destaque no pool (mesma URL) é outro problema, já coberto
    // pela checagem de URL duplicada.
    if (hlUrls.has(canonicalize(item.url))) continue;
    intra(item, highlights);
  }

  for (const warning of findPoolStoryTwice(pool.filter(it => !hlUrls.has(canonicalize(it.url))))) {
    if (warned.has(canonicalize(warning.item_url))) continue;
    warnings.push(warning);
    warned.add(canonicalize(warning.item_url));
  }

  if (allPast.length > 0 || wide.length > 0) {
    const all = [...highlights, ...pool].filter((it) => !warned.has(canonicalize(it.url)));
    const byUrl = new Map(all.map((it) => [it.url, it]));
    const pastByKey = new Map(past.map((p) => [`${p.aammdd}\u0000${p.title}`, p]));
    const sameFact = findSameFactMatches(
      all.map((it) => ({ kind: it.label, title: it.title, url: it.url })),
      past.map((p) => ({
        title: p.title,
        aammdd: p.aammdd,
        url: p.url,
        bucket: p.highlight ? "highlight" : p.label,
      })),
    );
    for (const w of sameFact) {
      if (w.evidence !== "title") continue;
      const item = byUrl.get(w.item_url);
      if (!item || warned.has(canonicalize(item.url))) continue;
      const p = pastByKey.get(`${w.matched_edition}\u0000${w.matched_title}`);
      warnings.push({
        scope: "past",
        item_label: item.label,
        item_title: item.title,
        item_url: item.url,
        matched_label: p?.label ?? w.matched_bucket,
        matched_title: w.matched_title,
        ...(w.matched_url ? { matched_url: w.matched_url } : {}),
        matched_edition: w.matched_edition,
        signal: `produto: ${w.shared_products.join(", ")}`,
      });
      warned.add(canonicalize(item.url));
    }

    // #15016: sem produto+versão, termos-âncora em título+slug contra os
    // DESTAQUES passados. Caso 261208: RADAR “Joint statement from OpenAI and
    // Anthropic on recent advances in cryptography” repetia o D1 de 261204,
    // de título em português; a ponte é o slug em inglês da URL do D1
    // (joint-statement-post-quantum-cryptography).
    for (const item of all) {
      if (warned.has(canonicalize(item.url))) continue;
      for (const p of past) {
        if (canonicalize(p.url) === canonicalize(item.url)) continue;
        const m = storyOverlapSignal(item, p);
        if (!m) continue;
        warnings.push({
          scope: "past",
          item_label: item.label,
          item_title: item.title,
          item_url: item.url,
          matched_label: p.label,
          matched_title: p.title,
          matched_url: p.url,
          matched_edition: p.aammdd,
          signal: m,
        });
        warned.add(canonicalize(item.url));
        break;
      }
    }
    // #15692: página genérica da família (versão só no resumo) × destaque
    // passado versionado. Caso 261216: RADAR “Nano Banana, Google DeepMind”
    // (deepmind.google/models/nano-banana/) × D1 de 261209 “Google lança Nano
    // Banana 3 e edita só o objeto”.
    for (const item of all) {
      if (warned.has(canonicalize(item.url))) continue;
      for (const p of wide) {
        if (canonicalize(p.url) === canonicalize(item.url)) continue;
        const m = familyVersionInSummary(item, p);
        if (!m) continue;
        warnings.push({
          scope: "past",
          item_label: item.label,
          item_title: item.title,
          item_url: item.url,
          matched_label: p.label,
          matched_title: p.title,
          matched_url: p.url,
          matched_edition: p.aammdd,
          signal: m,
        });
        warned.add(canonicalize(item.url));
        break;
      }
    }
    // #16225: por último, a versão só no resumo (o sinal mais fraco).
    for (const w of summaryOnlyMatches(all.filter((it) => !warned.has(canonicalize(it.url))), allPast)) {
      warnings.push(w);
      warned.add(canonicalize(w.item_url));
    }
  }
  return warnings;
}
