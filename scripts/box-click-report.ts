#!/usr/bin/env tsx
/**
 * box-click-report.ts (#4354)
 *
 * Recomendação orientada por dados de qual box de divulgação
 * (`data/snippets/*.md`, atribuída aos slots 0–3 via
 * `platform.config.json` → `boxes_divulgacao`) performou melhor em cliques
 * nas últimas N edições — pra apoiar a decisão do editor no gate do Stage 4
 * (§4c, `.claude/agents/orchestrator-stage-4.md`), em vez de decidir troca de
 * slot só por memória/intuição.
 *
 * **Por que não dá pra usar `data/link-ctr-table.csv` (build-link-ctr.ts):**
 * aquele CSV filtra DELIBERADAMENTE os domínios que as boxes de divulgação
 * apontam (`clarice.ai`, `amazon.com.br/dp/`, `amzn.to` — ver `isEditorial`
 * em build-link-ctr.ts) porque é uma tabela de CTR EDITORIAL, não de
 * divulgação/afiliados. Este script lê `data/beehiiv-cache/posts/*.json`
 * DIRETO, sem esse filtro.
 *
 * **Por que não dá pra usar `platform.config.json` pra achar qual snippet
 * rodou em cada edição HISTÓRICA:** esse arquivo não é versionado por edição
 * — só reflete o estado ATUAL de `boxes_divulgacao`. Em vez disso, cada
 * edição é lida direto do seu `02-reviewed.md` já publicado — o link
 * encontrado dentro de cada box (via `extractBoxDivulgacao{0,1,2,3}`,
 * `scripts/lib/newsletter-parse.ts`) é casado contra as URLs de
 * `data/snippets/*.md` (por base-URL, ignorando query string — mesma
 * convenção de `matchClick` em `build-link-ctr.ts`) pra identificar QUAL
 * snippet foi usado naquela edição, independente do que o config diz hoje.
 *
 * **Como o post da edição é encontrado:** pelo `broadcast_id` que o Stage 5
 * grava em `_internal/newsletter-kit-published.json`; sem ele, pela data UTC
 * do envio, com as exclusões de `findPostForEdition` (#16309).
 *
 * **Origem Beehiiv/Kit (#6185):** o cache é lido dos DOIS backends via
 * `loadUnifiedEditionCache`/`loadBeehiivCache`/`loadKitCache`
 * (`scripts/lib/shared/edition-cache-reader.ts`) — mesmo desenho de união
 * que a #6048 aplicou pra verificação de assinante. `loadUnifiedPostsCache` abaixo
 * é fail-soft nos dois lados (diretório ausente vira `[]`, nunca lança) —
 * decisão explícita: este script é só apoio informativo (nunca bloqueia o
 * gate, ver docstring "Output" acima), diferente de `loadUnifiedEditionCache`
 * cru, que lança se `data/beehiiv-cache/posts` estiver ausente (é fonte
 * primária pra a maioria dos consumidores). Kit ainda não tem escritor de
 * cache (`data/kit-cache/broadcasts/` fica vazio na prática) — `loadKitCache`
 * já devolve `[]` sozinho nesse caso, sem precisar de guard extra aqui.
 *
 * **Fora de escopo (#4354):** boxes sem link próprio (algumas boxes antigas
 * eram só texto) não têm como ser medidas — aparecem na lista de "sem dado
 * de clique", nunca no ranking. Automatizar a troca de slot está fora de
 * escopo — a saída é só uma tabela de apoio, consultada no gate do Stage 4,
 * nunca aplicada automaticamente.
 *
 * Uso:
 *   npx tsx scripts/box-click-report.ts [--last N]   (N > 0, default 20)
 *
 * Output (stdout): markdown — tabela de ranking + lista de boxes sem dado de
 * clique. Puramente informativo — nunca bloqueia o gate.
 *
 * Exit codes: 0 = sucesso (mesmo sem nenhuma edição/clique encontrado),
 * 1 = `data/editions` ausente, 2 = args inválidos.
 */

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./lib/cli-args.ts";
import { descontarJanela } from "./lib/desconto-cliques-automaticos.ts";
import { listEditions } from "./lib/edition-utils.ts";
import { enumerateEditionDirs } from "./lib/find-current-edition.ts";
import {
  extractBoxDivulgacao0,
  extractBoxDivulgacao1,
  extractBoxDivulgacao2,
  extractBoxDivulgacao3,
} from "./lib/newsletter-parse.ts";
import {
  parseBoxHeaderField,
  stripHeaderBlock,
  readSeasonalFlag,
  resolveSnippetAudience, // #9104
  extractSnippetEventKeys, // #9104
  isRuntimeExcluded, // #12202
  type SnippetAudienceSource,
} from "./lib/shared/snippet-header.ts";
import { findRawHtmlTag, findTemplatePlaceholder } from "./lib/shared/non-box-snippets.ts"; // #12202, #13252
import { URL_WITH_BALANCED_PARENS_RE_PART } from "./lib/lint-checks/section-item-format.ts";
import { resolveEnrichmentState } from "./lib/shared/enrichment-state.ts";
import {
  DEFAULT_BEEHIIV_POSTS_DIR,
  DEFAULT_KIT_BROADCASTS_DIR,
  isTestSendPost,
  loadBeehiivCache,
  loadKitCache,
  mergeEditionsByDate,
} from "./lib/shared/edition-cache-reader.ts";

import {
  toBaseUrl,
  loadSnippets,
  extractEditionBoxUsages,
  type SnippetInfo,
  type BoxSlot,
} from "./lib/box-usage.ts";
export {
  extractUrls,
  toBaseUrl,
  toFullUrlKey,
  parseSnippetContent,
  loadSnippets,
  matchSnippetForBox,
  isSnippetCopyFile,
  extractEditionBoxUsages,
  type SnippetInfo,
  type SnippetMatch,
  type BoxSlot,
  type BoxUsage,
} from "./lib/box-usage.ts"; // #16293: movidos
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SNIPPETS_DIR = resolve(ROOT, "data/snippets"); // #5227: migrado de context/snippets/
const EDITIONS_DIR = resolve(ROOT, "data/editions");
const POSTS_DIR = DEFAULT_BEEHIIV_POSTS_DIR;

export const DEFAULT_LAST_N = 20;

// ── Pure helpers ────────────────────────────────────────────────────────

export interface DuplicateSnippetUrl {
  /** URL completa (`toFullUrlKey`, query preservada) compartilhada. */
  url: string;
  /** Arquivos que a contêm, em ordem alfabética (≥2). */
  files: string[];
}

/** #9218: URLs COMPLETAS (query/`utm_content` incluídos) presentes em >1
 * snippet. Duas caixas com a mesma URL completa disputam os mesmos cliques
 * no ranking (`matchSnippetForBox` só desempata por `isSnippetCopyFile`),
 * tipicamente uma cópia solta esquecida (`x-copia.md`). Puro; ordenado por URL. */
export function findDuplicateSnippetUrls(snippets: readonly SnippetInfo[]): DuplicateSnippetUrl[] {
  const byUrl = new Map<string, Set<string>>();
  for (const s of snippets) {
    if (s.runtimeExcluded) continue; // rascunho ou doc: não disputa clique (#16243)
    for (const u of s.fullUrls ?? []) {
      let set = byUrl.get(u);
      if (!set) byUrl.set(u, (set = new Set()));
      set.add(s.file);
    }
  }
  return [...byUrl.entries()]
    .filter(([, files]) => files.size > 1)
    .map(([url, files]) => ({ url, files: [...files].sort() }))
    .sort((a, b) => a.url.localeCompare(b.url));
}

/** #9218: linha de warn por URL duplicada (vazio = sem duplicata). */
export function formatDuplicateSnippetUrlWarnings(dups: readonly DuplicateSnippetUrl[]): string[] {
  return dups.map(
    (d) =>
      `warn — caixas com URL completa idêntica (#9218): ${d.files.join(", ")} → ${d.url}. Disputam os mesmos cliques; arquive a cópia em data/snippets/_arquivo/.`,
  );
}

export interface ClickLike {
  url?: string;
  base_url?: string;
  email?: {
    verified_clicks?: number;
    unique_verified_clicks?: number;
  };
}

/** #16309: link do rodapé (`utm_campaign=*-rodape`). */
function isFooterUrl(raw: string): boolean {
  try {
    return new URL(raw).searchParams.get("utm_campaign")?.endsWith("-rodape") ?? false;
  } catch {
    return false;
  }
}

/** #16309: destinos definidos pela query (o botão de compartilhar a edição e
 * o box de convite são ambos `wa.me`): exigem os parâmetros da URL do box. */
function sameQueryDestination(boxUrl: string, rowUrl: string): boolean {
  if (!/:\/\/(www\.)?(wa\.me|amazon\.com\.br\/s|youtube\.com\/watch)\/?\?/.test(boxUrl)) return true;
  try {
    const row = new URL(rowUrl).searchParams;
    return [...new URL(boxUrl).searchParams].every(([k, v]) => k.startsWith("utm_") || row.get(k) === v);
  } catch {
    return false;
  }
}

export interface ClickSum {
  verified_clicks: number;
  unique_verified_clicks: number;
}

/** Soma cliques de TODAS as rows do post cujo base-URL bate com `url` — um
 * link pode ter várias rows no cache (uma por variante de query/subscriber,
 * mesma situação que `matchClick` em `build-link-ctr.ts` já trata).
 *
 * #16309: clique no link do RODAPÉ não é clique na caixa. Rodapé sem UTM
 * próprio, com a URL idêntica à da caixa (Clarice, YouTube, convite do
 * WhatsApp), o ESP já entrega somado e a leitura não separa. */
export function sumClicksForUrl(url: string, clicks: ClickLike[]): ClickSum {
  const target = toBaseUrl(url);
  let verified = 0;
  let uniqueVerified = 0;
  for (const c of clicks) {
    const candidate = c.base_url ?? c.url;
    if (!candidate) continue;
    if (toBaseUrl(candidate) !== target) continue;
    const rowUrl = c.url ?? candidate;
    if (isFooterUrl(rowUrl) && !isFooterUrl(url)) continue;
    if (!sameQueryDestination(url, rowUrl)) continue;
    verified += c.email?.verified_clicks ?? 0;
    uniqueVerified += c.email?.unique_verified_clicks ?? 0;
  }
  return { verified_clicks: verified, unique_verified_clicks: uniqueVerified };
}

/** `enrichment_state` é `string` (não `EnrichmentState`) de propósito — a
 * origem Kit (#6185) nunca escreve um `EnrichmentState` propriamente dito
 * (`normalizeKitBroadcast` não popula esse campo, `edition-cache-reader.ts`),
 * e `resolveEnrichmentState` abaixo já aceita `unknown` e normaliza qualquer
 * valor pra um dos 3 estados válidos — apertar o tipo aqui não pega nenhum
 * bug a mais, só forçaria um cast em quem lê cache normalizado. */
export interface PostCacheLike {
  id?: string;
  publish_date?: number | null;
  stats?: { clicks?: ClickLike[]; enrichment_state?: string; email?: { recipients?: number } };
  // #16309: sinais para escolher o envio da edição entre os do mesmo dia.
  broadcast_id?: number;
  subject?: string;
  slug?: string;
  status?: string;
  public?: boolean;
}

/**
 * #5153: `true` quando o post ainda não teve NENHUMA tentativa de buscar
 * cliques por link — normalmente porque a edição está fora da janela de
 * `MIN_AGE_DAYS_FOR_CLICKS` dias (7, `scripts/lib/shared/ctr-config.ts`) e o
 * enrichment ainda não rodou pra ela (desde o #11225 não há enrichment de
 * clicks da Beehiiv, e o `beehiiv-sync.ts` saiu do Stage 0 no #14114). `stats.clicks` vem `[]` nesse caso — mas isso é dado AUSENTE, não
 * cliques confirmados como zero (ver `enriched_zero`, o estado que SIM
 * confirma zero). Callers que agregam `stats.clicks` por link precisam
 * checar isto ANTES de somar — nunca tratar `never_enriched` como 0
 * silenciosamente (achado ao vivo #5153, 260812: uma consulta de cliques
 * misturou edições medidas e não-medidas na mesma tabela sem aviso).
 */
export function isPostNeverEnriched(post: PostCacheLike): boolean {
  const clicks = post.stats?.clicks ?? [];
  return resolveEnrichmentState(post.stats?.enrichment_state, clicks.length) === "never_enriched";
}

/** `publish_date` (unix seconds, UTC) → AAMMDD. Ver docstring do módulo pra
 * o porquê de UTC não divergir do AAMMDD da pasta na prática. */
export function editionAammddFromPublishDate(unixSeconds: number): string {
  const iso = new Date(unixSeconds * 1000).toISOString().slice(0, 10); // YYYY-MM-DD
  const [yyyy, mm, dd] = iso.split("-");
  return `${yyyy.slice(2)}${mm}${dd}`;
}

/** #16309: o que o Stage 5 gravou sobre o envio da edição. */
export interface EditionBroadcastRef {
  broadcastId?: number | null;
  subject?: string | null;
}

/** Lê `_internal/newsletter-kit-published.json`. Edição anterior ao Kit não
 * tem o arquivo → `{}`; ilegível → `{}` com warn. */
export function readEditionBroadcastRef(editionDir: string | undefined): EditionBroadcastRef {
  if (!editionDir) return {};
  const path = join(editionDir, "_internal", "newsletter-kit-published.json");
  if (!existsSync(path)) return {};
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as { broadcast_id?: unknown; subject?: unknown };
    return {
      broadcastId: typeof j.broadcast_id === "number" ? j.broadcast_id : null,
      subject: typeof j.subject === "string" ? j.subject : null,
    };
  } catch (e) {
    process.stderr.write(`[box-click-report] warn — ${path} ilegível: ${(e as Error).message} (#16309)\n`);
    return {};
  }
}

/**
 * Acha o envio da EDIÇÃO no cache (#16309). No Kit, o mesmo dia tem a edição,
 * o teste da edição seguinte e e-mails automáticos, então "o mais recente do
 * dia" não serve. Ordem:
 *
 * 1. o broadcast cujo id o Stage 5 gravou na edição;
 * 2. reserva (edição sem id, ou id fora do cache): entre os envios do dia que
 *    não são teste nem rascunho nem `public: false`, o de mesmo assunto; sem
 *    ele, o de mais destinatários (empate: o mais recente).
 *
 * `public: false` sozinho não identifica a edição (há aula e e-mail
 * automático dos dois lados): por isso o desempate por destinatários. `null`
 * quando nada serve.
 */
export function findPostForEdition(
  aammdd: string,
  posts: PostCacheLike[],
  ref: EditionBroadcastRef = {},
): PostCacheLike | null {
  const sent = (p: PostCacheLike): boolean => p.status === undefined || p.status === "confirmed";
  if (ref.broadcastId != null) {
    const byId = posts.find((p) => p.broadcast_id === ref.broadcastId && sent(p));
    if (byId) return byId;
  }
  let matches = posts.filter(
    (p) =>
      typeof p.publish_date === "number" &&
      editionAammddFromPublishDate(p.publish_date) === aammdd &&
      sent(p) &&
      p.public !== false &&
      !/^\s*\[teste\]/i.test(p.subject ?? "") &&
      !isTestSendPost({ slug: p.slug, public: p.public, subject: p.subject }),
  );
  const bySubject = ref.subject ? matches.filter((p) => p.subject === ref.subject) : [];
  if (bySubject.length > 0) matches = bySubject;
  const recipients = (p: PostCacheLike): number => p.stats?.email?.recipients ?? 0;
  matches.sort((a, b) => recipients(b) - recipients(a) || (b.publish_date ?? 0) - (a.publish_date ?? 0));
  return matches[0] ?? null;
}

/** #16309: ranking inteiro zerado quer dizer dado quebrado (envio errado, cache
 * sem cliques), não caixas sem clique. `""` quando há algum clique. */
export function formatAllZeroClicksWarning(clickTotals: readonly number[]): string {
  if (clickTotals.length === 0 || clickTotals.some((n) => n > 0)) return "";
  return `⚠️ TODAS as ${clickTotals.length} caixas do ranking estão com 0 clique: a escolha está sem dado (cache do Kit ou associação edição/envio). Ver #16309.`;
}

export interface RankingRow {
  snippet: string;
  nome: string;
  editions_appeared: number;
  editions: string[];
  total_verified_clicks: number;
  total_unique_verified_clicks: number;
  avg_unique_verified_clicks: number;
  seasonal: boolean | null; // #6031: `seasonal:` do snippet; true=oferta sazonal (alto pull), false/permanente
}

export interface UnmatchedBox {
  aammdd: string;
  slot: BoxSlot;
  reason: string;
  /** #5153 (achado silent-failure-hunter): arquivo do snippet, quando
   * conhecido — sem isto não dava pra cruzar uma entrada desta lista com a
   * linha do ranking que ela afeta (ex: qual box tem uma edição não-medida
   * no meio do histórico). `null` só nos 2 casos em que o snippet nunca foi
   * identificado (sem link mensurável, ou link que não bate com nenhum
   * snippet cadastrado). */
  snippet: string | null;
}

export interface BoxClickReport {
  rows: RankingRow[];
  unmatchedBoxes: UnmatchedBox[];
  /** #5153: aparições do box num post `never_enriched` (fora da janela de 7
   * dias, cliques ainda não medidos) — rastreado À PARTE de `unmatchedBoxes`
   * porque a causa era temporária (resolvia em alguns dias, quando o post
   * completava 7 dias e era enriquecido; sem enrichment desde o #11225),
   * diferente de "nunca vai ter dado" (sem post cacheado, sem link
   * mensurável). NUNCA entra em `total_verified_clicks`/
   * `total_unique_verified_clicks` — dado ausente, não zero.
   *
   * Mesmo shape de `UnmatchedBox` (achado type-design-analyzer, review desta
   * PR — considerado, mas não implementado: TypeScript é estrutural, então
   * um alias/interface nominal aqui NÃO impediria `[...unmatchedBoxes,
   * ...neverEnrichedBoxes]` de type-checkar — só uma marca discriminante de
   * verdade faria isso, custo desproporcional pro único call site real de
   * hoje). A proteção prática contra misturar as duas listas é o `reason`
   * (sempre nomeia "never_enriched"/"7 dias" explicitamente, ver
   * `renderNeverEnrichedNote`) e o fato de `main()` renderizar as duas
   * seções separadas, nunca concatenadas. */
  neverEnrichedBoxes: UnmatchedBox[];
  /** #6031: `true` quando pelo menos 1 box sazonal (seasonal=true) aparece no
   * ranking das últimas edições; `false` quando TODAS as boxes no ranking são
   * permanentes (seasonal=false/null) — sinal de degradação pra caixas
   * permanentes quando a sazonal expira, usado pelo relatório do Stage 4
   * (§4c.7) e pelo CLI `box-click-report`. */
  hasSeasonalBoxActive: boolean;
}

export interface BuildReportOpts {
  /** Lista de AAMMDD a varrer, na ordem desejada (já limitada a N). */
  aammddList: string[];
  /** Lê o `02-reviewed.md` de uma edição — `null` se ausente/ilegível.
   * Abstraído pra permitir teste com fixtures em memória, sem tocar disco. */
  readReviewedMd: (aammdd: string) => string | null;
  snippets: SnippetInfo[];
  /** Acha o post Beehiiv cacheado correspondente a uma edição — `null` se
   * não encontrado. Abstraído pelo mesmo motivo de `readReviewedMd`. */
  findPost: (aammdd: string) => PostCacheLike | null;
}

/**
 * Constrói o ranking snippet × cliques nas últimas N edições em que apareceu.
 * Pure/testável — toda leitura de disco é injetada via `opts` (fixtures no
 * teste, disco real no CLI `main()` abaixo).
 */
export function buildBoxClickReport(opts: BuildReportOpts): BoxClickReport {
  const acc = new Map<
    string,
    { nome: string; editions: Set<string>; verified: number; uniqueVerified: number; seasonal: boolean | null }
  >();
  const unmatchedBoxes: UnmatchedBox[] = [];
  const neverEnrichedBoxes: UnmatchedBox[] = []; // #5153

  for (const aammdd of opts.aammddList) {
    const md = opts.readReviewedMd(aammdd);
    if (!md) continue;

    const usages = extractEditionBoxUsages(md, opts.snippets);
    if (usages.length === 0) continue;
    const post = opts.findPost(aammdd);

    for (const usage of usages) {
      if (!usage.url) {
        unmatchedBoxes.push({ aammdd, slot: usage.slot, snippet: null, reason: "box sem link (texto puro, não mensurável)" });
        continue;
      }
      if (!usage.snippet) {
        unmatchedBoxes.push({
          aammdd,
          slot: usage.slot,
          snippet: null,
          reason: "sem snippet correspondente em data/snippets/ (link não bate com nenhum snippet cadastrado)",
        });
        continue;
      }

      const key = usage.snippet.file;
      const entry = acc.get(key) ?? {
        nome: usage.snippet.nome,
        editions: new Set<string>(),
        verified: 0,
        uniqueVerified: 0,
        seasonal: usage.snippet.seasonal,
      };

      if (post) {
        // #5153: post `never_enriched` (fora da janela de 7 dias) não soma
        // como zero — o dado real é DESCONHECIDO, não confirmado-zero.
        // **Achado silent-failure-hunter (review desta mesma PR):** não
        // basta excluir do NUMERADOR (verified/uniqueVerified) — precisa
        // excluir do DENOMINADOR também (`entry.editions`, usado por
        // `avg_unique_verified_clicks` abaixo). Sem isso, uma edição
        // never_enriched ainda inflava `editions.size` sem contribuir
        // clique nenhum, diluindo a média pra baixo silenciosamente — o
        // mesmo bug de raiz, um passo adiante. Diferente do caso "sem post
        // cacheado" (branch `else` abaixo), que MANTÉM a semântica
        // pré-#5153 de contar como aparição (comportamento já coberto por
        // teste dedicado — "apareceu, mesmo sem dado de clique").
        if (isPostNeverEnriched(post)) {
          neverEnrichedBoxes.push({
            aammdd,
            slot: usage.slot,
            snippet: key,
            reason: `edição fora da janela de 7 dias (enrichment_state: never_enriched) — cliques ainda não medidos, NÃO conta como zero`,
          });
        } else {
          entry.editions.add(aammdd);
          const sum = sumClicksForUrl(usage.url, post.stats?.clicks ?? []);
          entry.verified += sum.verified_clicks;
          entry.uniqueVerified += sum.unique_verified_clicks;
        }
      } else {
        entry.editions.add(aammdd);
        unmatchedBoxes.push({
          aammdd,
          slot: usage.slot,
          snippet: key,
          reason: `snippet '${usage.snippet.file}' usado, mas o envio da edição ${aammdd} não está no cache (cache incompleto ou edição ainda não sincronizada)`,
        });
      }

      acc.set(key, entry);
    }
  }

  const rows: RankingRow[] = [...acc.entries()].map(([file, e]) => ({
    snippet: file,
    nome: e.nome,
    editions_appeared: e.editions.size,
    editions: [...e.editions].sort(),
    total_verified_clicks: e.verified,
    total_unique_verified_clicks: e.uniqueVerified,
    avg_unique_verified_clicks: e.editions.size > 0 ? e.uniqueVerified / e.editions.size : 0,
    seasonal: e.seasonal,
  }));
  rows.sort((a, b) => b.total_unique_verified_clicks - a.total_unique_verified_clicks);

  const hasSeasonalBoxActive = rows.some((r) => r.seasonal === true);

  return { rows, unmatchedBoxes, neverEnrichedBoxes, hasSeasonalBoxActive };
}

/**
 * #5153: nomeia a janela de 7 dias explicitamente — nunca deixa a diferença
 * "não medido" vs "medido, zero" implícita num número solto. `""` quando não
 * há nenhuma edição never_enriched na varredura (nada a dizer).
 */
export function renderNeverEnrichedNote(neverEnrichedCount: number, measuredEditionsCount: number): string {
  if (neverEnrichedCount === 0) return "";
  return `_${neverEnrichedCount} edição(ões) fora da janela de 7 dias (cliques ainda não medidos — não conta como zero), ${measuredEditionsCount} edição(ões) medida(s)._`;
}

/** Renderiza o ranking como tabela markdown — usada pelo CLI e pelo gate do
 * Stage 4 (`orchestrator-stage-4.md` §4c.7). Pure — testável sem I/O. */
export function renderMarkdownTable(rows: RankingRow[]): string {
  if (rows.length === 0) {
    return "(nenhum box de divulgação com link mensurável encontrado nas edições varridas)";
  }
  const header =
    "| Box (snippet) | Edições | Cliques únicos verificados (total) | Média/edição | Cliques verificados (total) | Tipo |\n" +
    "|---|---|---|---|---|---|";
  const body = rows
    .map(
      (r) =>
        `| ${r.nome} (\`${r.snippet}\`) | ${r.editions_appeared} | ${r.total_unique_verified_clicks} | ${r.avg_unique_verified_clicks.toFixed(1)} | ${r.total_verified_clicks} | ${r.seasonal === true ? "SAZONAL" : r.seasonal === false ? "PERMANENTE" : "—"} |`,
    )
    .join("\n");
  return `${header}\n${body}`;
}

// ── CLI ─────────────────────────────────────────────────────────────────

/**
 * Lê o cache Beehiiv + Kit combinado (#6185), fail-soft nos dois lados — ver
 * nota "Origem Beehiiv/Kit" na docstring do módulo. Diretório Beehiiv
 * ausente vira `[]` (não lança, ao contrário de `loadUnifiedEditionCache`
 * cru — este script é só apoio informativo, nunca deve travar por dado
 * ausente). Compartilhado por este script e por `select-boxes-by-clicks.ts`
 * (mesmo par de origens, mesma exigência de fail-soft).
 *
 * Classificação (#8233): MEDIÇÃO DE ENVIO, não superfície pública —
 * `isPublicEdition` NÃO é aplicado aqui de propósito, mesma decisão e
 * mesmo racional de `build-link-ctr.ts` (que este módulo cita como
 * referência de "não dá pra usar" no topo do arquivo): a variante Patronos
 * (`*-patronos`) foi um envio REAL a 5 apoiadores, e o clique na box de
 * divulgação daquele envio é dado legítimo pro ranking que apoia a decisão
 * do editor no gate do Stage 4. O envio de teste do Stage 5 (`teste-*`, 1
 * destinatário) continua no cache, mas `findPostForEdition` nunca o escolhe
 * (#16309).
 */
export function loadUnifiedPostsCache(
  beehiivDir: string = POSTS_DIR,
  kitDir: string = DEFAULT_KIT_BROADCASTS_DIR,
): PostCacheLike[] {
  const beehiiv = existsSync(beehiivDir) ? loadBeehiivCache(beehiivDir) : [];
  const kit = loadKitCache(kitDir); // já fail-soft — diretório ausente vira []
  return mergeEditionsByDate(beehiiv, kit); // cru: o desconto é por janela comparada (#17332)
}

function main(): void {
  const argv = process.argv.slice(2);
  const lastIdx = argv.indexOf("--last");
  const lastN = lastIdx !== -1 && argv[lastIdx + 1] ? Number(argv[lastIdx + 1]) : DEFAULT_LAST_N;
  if (!Number.isFinite(lastN) || lastN <= 0) {
    console.error("uso: box-click-report.ts [--last N]  (N > 0, default " + DEFAULT_LAST_N + ")");
    process.exit(2);
  }

  if (!existsSync(EDITIONS_DIR)) {
    console.error(
      `[box-click-report] ${EDITIONS_DIR} não encontrado — data/ ausente (link data/ não criado nesta máquina?)`,
    );
    process.exit(1);
  }

  const dirsByAammdd = enumerateEditionDirs(EDITIONS_DIR);
  const aammddList = listEditions(EDITIONS_DIR).slice(0, lastN);
  const snippets = loadSnippets();
  const posts = loadUnifiedPostsCache();

  const readReviewedMd = (aammdd: string): string | null => {
    const dir = dirsByAammdd.get(aammdd);
    if (!dir) return null;
    const path = join(dir, "02-reviewed.md");
    if (!existsSync(path)) return null;
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  };

  let resumoDesconto = "";
  const janela = descontarJanela(
    new Map(aammddList.flatMap((a) => {
      const post = findPostForEdition(a, posts, readEditionBroadcastRef(dirsByAammdd.get(a)));
      return post ? [[a, post] as const] : [];
    })),
    undefined,
    (l) => (resumoDesconto = l),
  );
  const { rows, unmatchedBoxes, neverEnrichedBoxes, hasSeasonalBoxActive } = buildBoxClickReport({
    aammddList,
    readReviewedMd,
    snippets,
    findPost: (aammdd) => janela.get(aammdd) ?? null,
  });

  console.log(`# Recomendação de boxes de divulgação — últimas ${aammddList.length} edições varridas\n`);
  console.log(renderMarkdownTable(rows));
  console.log(`\n${resumoDesconto}`);
  const zeroWarning = formatAllZeroClicksWarning(rows.filter((r) => r.editions_appeared > 0).map((r) => r.total_unique_verified_clicks));
  if (zeroWarning) console.log(`\n${zeroWarning}`);

  // #5153: nomeia a janela de 7 dias explicitamente, ANTES da lista de
  // unmatched genérica — quem lê precisa saber que parte do "sem dado" é só
  // temporário (resolve sozinho), não confundir com box que nunca vai medir.
  if (!hasSeasonalBoxActive) {
    console.log(`\n⚠️ SEM CAIXA SAZONAL ATIVA — todas as boxes no ranking são permanentes (livros, cursos, apoio). Quando a oferta sazonal expira (ex: "Encha seu Kindle" 13/08), a seleção automática degrada pra esses links permanentes, que puxam 2–4 cliques únicos em vez de 6–13 do hit sazonal. Ver #6031.`);
  }

  if (neverEnrichedBoxes.length > 0) {
    const neverEnrichedEditions = new Set(neverEnrichedBoxes.map((b) => b.aammdd));
    const measuredEditions = new Set(rows.flatMap((r) => r.editions));
    console.log(`\n${renderNeverEnrichedNote(neverEnrichedEditions.size, measuredEditions.size)}`);
    for (const u of neverEnrichedBoxes.slice(0, 20)) {
      console.log(`  - ${u.aammdd} slot ${u.slot}: ${u.reason}`);
    }
    if (neverEnrichedBoxes.length > 20) {
      console.log(`  ... e mais ${neverEnrichedBoxes.length - 20}`);
    }
  }

  if (unmatchedBoxes.length > 0) {
    console.log(`\n_${unmatchedBoxes.length} box(es) sem dado de clique mensurável (não entram no ranking acima):_`);
    for (const u of unmatchedBoxes.slice(0, 20)) {
      console.log(`  - ${u.aammdd} slot ${u.slot}: ${u.reason}`);
    }
    if (unmatchedBoxes.length > 20) {
      console.log(`  ... e mais ${unmatchedBoxes.length - 20}`);
    }
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
