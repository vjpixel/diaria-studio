/**
 * topic-cluster.ts
 *
 * Agrupa artigos que cobrem o mesmo fato. Quem agrupa é o `agy` (login do
 * Google, `lib/topic-agy.ts`); sem ele (não instalado, sem cota, resposta
 * inválida), vale a similaridade de Jaccard entre os tokens de título +
 * summary, que acha bem menos duplicatas. Reduz buckets poluídos com N artigos do mesmo
 * evento (ex: Google Cloud Next coberto por blog.google + techtudo.com.br).
 *
 * Nenhuma API paga, nem como reserva (decisão do editor, #16604).
 *
 * Uso:
 *   npx tsx scripts/topic-cluster.ts --in <categorized.json> --out <clustered.json> [--threshold 0.5] [--no-agy]
 *
 * Input:  { lancamento: Article[], radar: Article[], use_melhor: Article[], video: Article[] }
 * Output: mesmo shape + { clusters: ClusterMetadata[] }
 *         com os artigos "runners-up" removidos dos buckets e capturados nos
 *         clusters pra rastreabilidade.
 *
 * Ranking intra-cluster:
 *   1. Página paga por último, se há veículo confirmado como aberto.
 *   2. Fonte cadastrada (discovered_source=false) antes de discovered.
 *   3. Título real antes de placeholder (`(newsletter:X)`).
 *   4. Score maior primeiro (se presente).
 *   5. Ordem original como desempate final.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TOPIC_METHOD_FILENAME, topicDedupWarning, type TopicMethod } from "./lib/topic-method.ts"; // #16604

export { TOPIC_METHOD_FILENAME, topicDedupWarning, type TopicMethod };
import { normalizeCategorizedBuckets } from "./lib/categorized-buckets.ts"; // #1671
import { parseArgsSimple as parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { isOfficialLancamentoUrl } from "./lib/launch-heuristics.ts"; // #8722
import { toClusterSource, type ClusterArticle, type ClusterSource } from "./lib/cluster-sources.ts"; // #17676
import { registrableDomain } from "./lib/registrable-domain.ts";
import { unionNewsletterMentions } from "./lib/newsletter-mention-bonus.ts";
import { groupTopicsWithAgy } from "./lib/topic-agy.ts"; // #16604
import { isNonDescriptiveTitle } from "./lib/placeholder-title-guard.ts"; // #10440, #10929
import { isGenericListingPage } from "./lib/index-page-dedup.ts"; // #17690
import { splitByModelPage } from "./lib/model-page.ts"; // #17690
import { isEditorPinned } from "./lib/pool-quality.ts"; // #17690
refuseDryRunEntrypoint(import.meta.url, "topic-cluster.ts"); // #17821

export interface Article {
  url: string;
  title?: string;
  summary?: string;
  discovered_source?: boolean;
  score?: number;
  category?: string;
  [key: string]: unknown;
}

export interface Cluster {
  top_url: string;
  member_urls: string[];
  /** @deprecated use similarity_min instead — kept for backwards compat */
  jaccard_min: number;
  similarity_min: number;
  /** Com `agy`, `similarity_min` é só informativo: o menor Jaccard entre pares do grupo. */
  similarity_method: TopicMethod;
}

export interface CategorizedInput {
  lancamento: Article[];
  radar: Article[];
  use_melhor: Article[];
  video: Article[];
}

export interface ClusterOutput extends CategorizedInput {
  clusters: Cluster[];
  /** Método que de fato rodou; o gate 1 avisa o editor quando não é `agy` (#16604). */
  topic_method: TopicMethod;
  /** Páginas de seção/tag tiradas do pool antes de agrupar (#17690). */
  listing_pages_removed?: string[];
}

const STOPWORDS = new Set([
  "a", "o", "e", "um", "uma", "de", "da", "do", "em", "para", "por", "com",
  "que", "se", "na", "no", "as", "os", "ao", "aos", "das", "dos", "pela",
  "pelo", "pelas", "pelos", "is", "the", "an", "of", "in", "for", "to",
  "and", "on", "at", "by", "with", "are", "was", "were", "be", "been",
  "this", "that", "it", "as", "or", "but", "not",
]);

// Abreviações curtas (≤3 chars) com significado editorial forte em tech/IA.
// Excluídas do filtro de comprimento mínimo (#324).
const TECH_SHORT_TOKENS = new Set(["ia", "ai", "ml", "llm", "api", "gpt", "ui", "ux", "ceo", "cto", "br"]);

/**
 * Tokeniza título + summary: lowercase, remove diacritics, split por
 * não-alfanumerics, remove stopwords e tokens curtos (< 4 chars, exceto
 * TECH_SHORT_TOKENS como "ia", "llm", etc.) (#324).
 */
export function tokenize(text: string): Set<string> {
  const normalized = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  const set = new Set<string>();
  for (const t of tokens) {
    if (t.length < 4 && !TECH_SHORT_TOKENS.has(t)) continue;
    if (STOPWORDS.has(t)) continue;
    set.add(t);
  }
  return set;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1; // #679: dois vazios = semanticamente idênticos
  let intersect = 0;
  for (const t of a) if (b.has(t)) intersect++;
  const unionSize = a.size + b.size - intersect;
  return unionSize === 0 ? 0 : intersect / unionSize;
}

// #10440: título sintético dos links extraídos de newsletter capturada
// (`(newsletter:{remetente})`, ver capture-newsletter-urls.ts). Não descreve o
// artigo — só o REMETENTE. Usado como texto de cluster, fazia todos os links
// da mesma newsletter (e, por encadeamento via "newsletter"/"ai", de outras)
// virarem "mesmo evento" (edição 261019: 30+ links, inclusive o DeepSeek V4.1
// Flash, descartados como duplicata de um roundup AWS de setembro).
//
// Reusa `isPlaceholderHighlightTitle` (lib, #4102) — `(newsletter:.*)`
// guloso, então remetente com parênteses no nome (`(newsletter:Foo (Bar))`)
// também casa. Somam-se os prefixos `[INBOX]`/`(inbox` que
// enrich-inbox-articles.ts trata como placeholder (título de submissão do
// inbox que o enrichment não conseguiu substituir).
function isPlaceholderTitle(title: string): boolean {
  const t = title.trim();
  // #10929: inclui o stub ambíguo ("Found") — ver `isNonDescriptiveTitle`.
  return isNonDescriptiveTitle(t) || /^\[inbox\]/i.test(t) || /^\(inbox/i.test(t);
}

// #10440: segmentos de SEÇÃO do caminho (`/blogs/machine-learning/…`,
// `/news/…`, `/pt-br/…`) não falam do assunto do artigo — dois links do
// mesmo host compartilhariam esses tokens só por morarem na mesma seção.
// Ficam de fora do slug usado como texto de cluster. O último segmento é
// sempre mantido; segmentos anteriores que não são seção genérica também
// (ex.: o org do model card do HF, `deepseek-ai/DeepSeek-V4.1-Flash-1017`).
const GENERIC_PATH_SEGMENTS = new Set([
  "blog", "blogs", "news", "noticias", "notícias", "post", "posts", "p",
  "article", "articles", "artigo", "artigos", "story", "stories", "stories-and-news",
  "press", "press-release", "press-releases", "newsroom", "updates", "update",
  "research", "insights", "category", "categories", "tag", "tags", "topics", "topic",
  "machine-learning", "artificial-intelligence", "ai", "ia", "tech", "technology",
  "en", "en-us", "en-gb", "pt", "pt-br", "es", "amp", "index", "index.html",
]);

/** Slug do path sem seções genéricas e sem tokens puramente numéricos (data). */
export function topicSlugText(url: string): string {
  let segments: string[];
  try {
    segments = decodeURIComponent(new URL(url).pathname).split("/").filter(Boolean);
  } catch {
    return "";
  }
  const kept = segments.filter(
    (seg, i) => i === segments.length - 1 || !GENERIC_PATH_SEGMENTS.has(seg.toLowerCase()),
  );
  return kept
    .join(" ")
    .split(/[-_\s]+/)
    .filter((w) => w && !/^\d+$/.test(w))
    .join(" ");
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

function normSummary(s: string): string {
  return s.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Texto usado pra comparar artigos no cluster (#10440). Diferente do texto
 * cru título+summary em dois pontos:
 *
 * 1. Título placeholder (`(newsletter:X)`, `(inbox)`, vazio) é descartado e
 *    substituído pelo slug da URL (`topicSlugText`: sem seções genéricas do
 *    caminho nem tokens puramente numéricos de data) —
 *    o slug costuma carregar o assunto (`deepseek-just-released-v4-1-flash`).
 * 2. Summary BOILERPLATE do site — o mesmo texto, idêntico, em ≥2 artigos do
 *    mesmo host no lote (ex.: meta description do Hugging Face "We're on a
 *    journey to advance and democratize artificial intelligence…" em todo
 *    model card/post) — é descartado. Sem isso, DeepSeek V4.1 Flash, Ling 3.1,
 *    FLUX.3 e o Beam da Reflection viravam "mesmo evento" só pelo summary.
 *
 * Artigo sem nenhum texto informativo resulta em string vazia — e
 * `clusterArticles` nunca o junta a nada.
 */
export function clusterTexts(articles: Article[]): string[] {
  const summaryCount = new Map<string, number>();
  const keyOf = (a: Article): string | null => {
    const s = normSummary(a.summary ?? "");
    return s ? `${hostOf(a.url)}\u0000${s}` : null;
  };
  for (const a of articles) {
    const k = keyOf(a);
    if (k) summaryCount.set(k, (summaryCount.get(k) ?? 0) + 1);
  }
  return articles.map((a) => {
    const title = a.title ?? "";
    const parts: string[] = [];
    if (isPlaceholderTitle(title)) {
      const slug = topicSlugText(a.url);
      // Slug de 1 token só (`/tools`, encurtador `/90-wk2n`) não identifica
      // assunto — igualdade dele não prova "mesmo evento".
      if (tokenize(slug).size >= 2) parts.push(slug);
    } else {
      parts.push(title.trim());
    }
    const k = keyOf(a);
    if (k && (summaryCount.get(k) ?? 0) < 2) parts.push((a.summary ?? "").trim());
    return parts.join("\n");
  });
}

interface ArticleGroup {
  members: Article[];
  similarityMin: number;
  method: TopicMethod;
}

/**
 * Une os grupos do agy (índices) aos do Jaccard, para uma resposta vazia ou
 * incompleta nunca deduplicar menos que a reserva. Quem não está em grupo fica
 * solo, na ordem original.
 */
function mergeWithJaccard(articles: Article[], agyGroups: number[][], threshold: number): ArticleGroup[] {
  const tokens = clusterTexts(articles).map(tokenize);
  const indexOf = new Map(articles.map((a, i) => [a, i]));
  const jaccardGroups = clusterArticles(articles, threshold).map((c) => c.members.map((a) => indexOf.get(a)!));
  const groupOf = new Map<number, number[]>();
  for (const g of [...agyGroups, ...jaccardGroups]) {
    const merged = [...new Set(g.flatMap((i) => groupOf.get(i) ?? [i]))];
    for (const i of merged) groupOf.set(i, merged);
  }
  const out: ArticleGroup[] = [];
  articles.forEach((article, i) => {
    const sorted = [...(groupOf.get(i) ?? [i])].sort((a, b) => a - b);
    if (sorted[0] !== i) return;
    let similarityMin = 1;
    for (const a of sorted) for (const b of sorted) if (a < b) similarityMin = Math.min(similarityMin, jaccard(tokens[a], tokens[b]));
    out.push({ members: sorted.length > 1 ? sorted.map((k) => articles[k]) : [article], similarityMin, method: "agy" });
  });
  return out;
}

/**
 * Cluster greedy usando Jaccard similarity.
 * Itera artigos em ordem, assigna a cluster existente se Jaccard >= threshold
 * com qualquer membro; senão cria novo.
 */
export function clusterArticles(
  articles: Article[],
  threshold: number,
): ArticleGroup[] {
  const tokensByArt = clusterTexts(articles).map((t) => tokenize(t));
  const clusters: Array<{
    members: Article[];
    memberTokens: Set<string>[];
    similarityMin: number;
    method: "jaccard";
  }> = [];

  for (let i = 0; i < articles.length; i++) {
    const art = articles[i];
    const toks = tokensByArt[i];
    let assigned = false;
    // #10440: sem texto informativo não há como afirmar "mesmo evento" — o
    // artigo fica solo (jaccard(∅, ∅) = 1 juntaria todos os vazios).
    for (const c of toks.size === 0 ? [] : clusters) {
      for (let j = 0; j < c.members.length; j++) {
        if (c.memberTokens[j].size === 0) continue;
        const sim = jaccard(toks, c.memberTokens[j]);
        if (sim >= threshold) {
          c.members.push(art);
          c.memberTokens.push(toks);
          c.similarityMin = Math.min(c.similarityMin, sim);
          assigned = true;
          break;
        }
      }
      if (assigned) break;
    }
    if (!assigned) {
      clusters.push({ members: [art], memberTokens: [toks], similarityMin: 1, method: "jaccard" });
    }
  }

  return clusters.map((c) => ({ members: c.members, similarityMin: c.similarityMin, method: c.method }));
}

/** Hospedam código e modelo de qualquer um: não são veículo cobrindo o fato. */
const NOT_OUTLETS = new Set(["github.com", "huggingface.co"]);

/**
 * Dentro de cada cluster, rankeia por: submissão do editor (entre duas, a de
 * página acessível, #17580) > domínio oficial
 * (#8722) > página paga por último, só se há veículo confirmado como aberto
 * (#17676: aí o gate 4 acusa erro no destaque pago; sem confirmação, o furo pago
 * fica) > fonte cadastrada > discovered, título real > placeholder, score maior
 * > menor, ordem original como desempate.
 *
 * #8722: o `top_url` é o único membro que segue pro scoring. Sem os dois
 * primeiros critérios, o link oficial (`anthropic.com/...`, inclusive
 * submetido pelo editor) perdia pra cobertura de imprensa do mesmo cluster —
 * e a regra "LANÇAMENTOS só com link oficial" nem tinha candidato oficial
 * pra aplicar. A submissão do editor vem antes do oficial porque é escolha
 * explícita dele.
 */
export function rankWithinCluster(members: Article[]): Article[] {
  const tier = (a: Article): number => {
    if (a.flag === "editor_submitted") return 0;
    if (isOfficialLancamentoUrl(a.url)) return 1;
    return 2;
  };
  const hasOpenOutlet = members.some(
    (a) => a.verify_verdict === "accessible" && !NOT_OUTLETS.has(registrableDomain(a.url) ?? ""),
  );
  return [...members]
    .map((a, originalIndex) => ({ a, originalIndex, t: tier(a) }))
    .sort((x, y) => {
      if (x.t !== y.t) return x.t - y.t;
      if (x.t === 0) {
        const blocked = (a: Article): number => (a.verify_verdict === "accessible" ? 0 : 1);
        if (blocked(x.a) !== blocked(y.a)) return blocked(x.a) - blocked(y.a);
      }
      const paid = (a: Article): number =>
        hasOpenOutlet && (a.highlight_only === true || a.verify_verdict === "paywall") ? 1 : 0;
      if (paid(x.a) !== paid(y.a)) return paid(x.a) - paid(y.a);
      const xDisc = x.a.discovered_source ? 1 : 0;
      const yDisc = y.a.discovered_source ? 1 : 0;
      if (xDisc !== yDisc) return xDisc - yDisc;
      const untitled = (a: Article): number => (isPlaceholderTitle(a.title ?? "") ? 1 : 0);
      if (untitled(x.a) !== untitled(y.a)) return untitled(x.a) - untitled(y.a);
      const xScore = typeof x.a.score === "number" ? x.a.score : -Infinity;
      const yScore = typeof y.a.score === "number" ? y.a.score : -Infinity;
      if (xScore !== yScore) return yScore - xScore;
      return x.originalIndex - y.originalIndex;
    })
    .map((w) => w.a);
}

/**
 * #17580: os outros links do EDITOR no cluster seguem no vencedor. `clusters[]`
 * se perde no filtro de data; sem este campo o 2º envio some e não há para onde
 * trocar um link ilegível.
 */
function keepEditorAlternates(top: Article, losers: Article[]): Article {
  const alternates = losers
    .filter((a) => a.flag === "editor_submitted")
    .map((a) => ({ url: a.url, title: a.title, summary: a.summary, verify_verdict: a.verify_verdict }));
  return alternates.length > 0 ? { ...top, editor_alternates: alternates } : top;
}

/**
 * #17676: os links dobrados viram `cluster_sources` do vencedor, que é o que o
 * bônus de cobertura conta. Um por veículo: outra página do mesmo site não é
 * mais uma fonte cobrindo o fato, e dela ficam só as menções em newsletter.
 */
function keepCoverage(top: Article, losers: Article[]): Article {
  const sourcesOf = (a: Article): ClusterSource[] =>
    Array.isArray(a.cluster_sources) ? (a.cluster_sources as ClusterSource[]) : [];
  const own = sourcesOf(top);
  const outlet = (url: string): string => registrableDomain(url) ?? url;
  const seen = new Set([...NOT_OUTLETS, ...[top.url, ...own.map((s) => s.url)].map(outlet)]);
  const added: ClusterSource[] = [];
  let mentions = unionNewsletterMentions(top.newsletter_mentions);
  for (const s of losers.flatMap((a) => [toClusterSource(a as ClusterArticle), ...sourcesOf(a)])) {
    if (seen.has(outlet(s.url))) {
      mentions = unionNewsletterMentions(mentions, s.newsletter_mentions);
      continue;
    }
    seen.add(outlet(s.url));
    const { title, ...untitled } = s;
    added.push(title && isPlaceholderTitle(title) ? untitled : s);
  }
  return {
    ...top,
    ...(added.length > 0 ? { cluster_sources: [...own, ...added] } : {}),
    ...(mentions.length > 0 ? { newsletter_mentions: mentions } : {}),
  };
}

/**
 * Aplica cluster + ranking a um bucket, retornando só os "top" de cada
 * cluster + a metadata dos clusters (com runners-up pra rastreabilidade).
 */
export function clusterBucket(
  articles: Article[],
  threshold: number,
  agyGroups?: number[][],
): { kept: Article[]; clusters: Cluster[] } {
  const kept: Article[] = [];
  const clusterMeta: Cluster[] = [];
  const groups = agyGroups ? mergeWithJaccard(articles, agyGroups, threshold) : clusterArticles(articles, threshold);
  for (const c of groups.flatMap((g) => splitByModelPage(g.members).map((members) => ({ ...g, members })))) {
    const ranked = rankWithinCluster(c.members);
    kept.push(keepCoverage(keepEditorAlternates(ranked[0], ranked.slice(1)), ranked.slice(1)));
    if (ranked.length > 1) {
      const sim = Number(c.similarityMin.toFixed(3));
      clusterMeta.push({
        top_url: ranked[0].url,
        member_urls: ranked.map((a) => a.url),
        jaccard_min: sim, // backwards compat alias
        similarity_min: sim,
        similarity_method: c.method,
      });
    }
  }
  return { kept, clusters: clusterMeta };
}

export const DEFAULT_THRESHOLD = 0.5;

type BucketName = "lancamento" | "radar" | "use_melhor" | "video";
const BUCKETS: readonly BucketName[] = ["lancamento", "radar", "use_melhor", "video"];

/**
 * Buckets sem página de listagem (#17690): o resumo dela cita a notícia do
 * topo, e ela se agrupava com a notícia e podia vencer. Link pinado pelo
 * editor fica. Os índices do agy valem sobre ESTE resultado.
 */
function poolBuckets(input: CategorizedInput): { buckets: Record<BucketName, Article[]>; removed: string[] } {
  const buckets = normalizeCategorizedBuckets<Article>(input as unknown as Record<string, unknown>);
  const out = {} as Record<BucketName, Article[]>;
  const removed: string[] = [];
  for (const b of BUCKETS) {
    out[b] = buckets[b].filter((a) => {
      const listing = !isEditorPinned(a) && isGenericListingPage(a.url, a.title);
      if (listing) removed.push(a.url);
      return !listing;
    });
  }
  return { buckets: out, removed };
}

/**
 * Grupos do agy para os 4 buckets, ou `null` se qualquer um falhar: metade agy
 * e metade Jaccard deixaria o aviso do gate (um método por edição) errado.
 */
export async function agyGroupsByBucket(
  input: CategorizedInput,
  group: (texts: string[]) => Promise<number[][]> = groupTopicsWithAgy,
): Promise<Record<BucketName, number[][]> | null> {
  const { buckets } = poolBuckets(input);
  // allSettled: com `all`, a 1ª falha seguiria adiante com os outros agy ainda rodando.
  const settled = await Promise.allSettled(BUCKETS.map((b) => group(clusterTexts(buckets[b]))));
  const out = {} as Record<BucketName, number[][]>;
  let failed = false;
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") out[BUCKETS[i]] = r.value;
    else {
      failed = true;
      console.error(`⚠️  topic-cluster: agy falhou em ${BUCKETS[i]} (${(r.reason as Error).message}); usando Jaccard.`);
    }
  });
  return failed ? null : out;
}

export function clusterCategorized(
  input: CategorizedInput,
  threshold: number,
  agyGroups: Record<BucketName, number[][]> | null = null,
): ClusterOutput {
  // #1629: cluster TODOS os 4 buckets. Antes só processava 3 e dropava
  // tutorial/video silenciosamente (#1628).
  // #1671: normalizeCategorizedBuckets (em poolBuckets) garante `[]` (sem crash em shape legacy
  // sem os buckets novos) + remapeia pesquisa/noticias→radar, tutorial→use_melhor
  // (legacy categorized.json de resume pré-#1629 não some).
  const { buckets, removed } = poolBuckets(input);
  const l = clusterBucket(buckets.lancamento, threshold, agyGroups?.lancamento);
  const r = clusterBucket(buckets.radar, threshold, agyGroups?.radar);
  const u = clusterBucket(buckets.use_melhor, threshold, agyGroups?.use_melhor);
  const v = clusterBucket(buckets.video, threshold, agyGroups?.video);
  return {
    lancamento: l.kept,
    radar: r.kept,
    use_melhor: u.kept,
    video: v.kept,
    clusters: [...l.clusters, ...r.clusters, ...u.clusters, ...v.clusters],
    topic_method: agyGroups ? "agy" : "jaccard",
    ...(removed.length > 0 ? { listing_pages_removed: removed } : {}),
  };
}

async function main(): Promise<number | void> {
  const args = parseArgs(process.argv.slice(2));
  const inPath = args.in;
  const outPath = args.out;
  const threshold = args.threshold === undefined ? DEFAULT_THRESHOLD : Number(args.threshold);

  if (!inPath) {
    console.error(
      "Uso: topic-cluster.ts --in <categorized.json> [--out <clustered.json>] [--threshold 0.5] [--no-agy]",
    );
    return 1;
  }

  // NaN ou fora de (0,1] não formaria cluster nenhum (ou juntaria tudo) com exit 0.
  const missingValue = process.argv.includes("--threshold") && args.threshold === undefined;
  if (missingValue || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    console.error(
      `topic-cluster: --threshold inválido (${args.threshold ?? "sem valor"}); use um número em (0, 1].`,
    );
    return 1;
  }

  const input = JSON.parse(readFileSync(inPath, "utf8")) as CategorizedInput;
  const agyGroups = process.argv.includes("--no-agy") ? null : await agyGroupsByBucket(input);
  const result = clusterCategorized(input, threshold, agyGroups);

  // #1671: totalIn dos buckets NORMALIZADOS (não do input cru) — senão um
  // categorized.json legacy sem radar/use_melhor/video crasha aqui (`undefined.length`)
  // DEPOIS do cluster já ter rodado, descartando o resultado sem escrever o output.
  const inBuckets = normalizeCategorizedBuckets<Article>(input as unknown as Record<string, unknown>);
  const totalIn = inBuckets.lancamento.length + inBuckets.radar.length + inBuckets.use_melhor.length + inBuckets.video.length;
  const totalOut = result.lancamento.length + result.radar.length + result.use_melhor.length + result.video.length;
  for (const url of result.listing_pages_removed ?? []) console.error(`topic-cluster: página de listagem fora do pool: ${url}`);
  console.error(
    `topic-cluster: ${totalIn} in → ${totalOut} kept, ${result.clusters.length} cluster(s) com runners-up (threshold=${threshold}, method=${result.topic_method})`,
  );

  const json = JSON.stringify(result, null, 2);
  if (outPath) {
    writeFileSync(outPath, json, "utf8");
    writeFileSync(
      join(dirname(outPath), TOPIC_METHOD_FILENAME),
      JSON.stringify({ topic_method: result.topic_method }, null, 2),
      "utf8",
    );
    console.error(`Wrote to ${outPath}`);
  } else {
    process.stdout.write(json);
  }
}

if (isMainModule(import.meta.url)) {
  // #9911: grava process.exitCode em vez de process.exit (Windows, Node 24).
  runCli(main);
}
