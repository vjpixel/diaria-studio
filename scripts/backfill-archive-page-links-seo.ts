#!/usr/bin/env node
/**
 * scripts/backfill-archive-page-links-seo.ts (#8352, #8353 item 1, #8354, #8359)
 *
 * Backfill ÚNICO sobre as páginas do acervo já escritas em
 * `workers/site/public/p/{slug}/index.html` — nunca chama nenhuma API, nunca
 * lê `data/` (junction do Google Drive, só na máquina do editor): a fonte de
 * título/description/canonical de cada página é o PRÓPRIO HTML já
 * publicado, e a data vem do `<lastmod>` que `sitemap.xml` já carrega pra
 * toda edição.
 *
 * ## Por que este script existe (e não só esperar a próxima regeneração)
 *
 * `gen-archive-pages.ts` REGENERA as 259 páginas de origem Beehiiv toda vez
 * que roda (lê `data/beehiiv-cache/posts/` do zero) — qualquer feature nova
 * em `buildArchivePageHtml` chega nelas automaticamente na próxima rodada.
 * As 11 páginas de origem Kit não: foram publicadas uma a uma por
 * `publish-edition-site-page.ts` (Stage 6) e o gerador em lote só as
 * incluiria numa regeneração completa se `data/kit-cache/broadcasts/`
 * estivesse populado — o que ainda não aconteceu (`kit-sync.ts` existe desde
 * #7570, mas nenhuma rodada real com `KIT_API_KEY` o alimentou até agora,
 * #8359). Sem este backfill, as 11 ficam para sempre na versão de
 * `buildArchivePageHtml` do dia em que cada uma foi publicada.
 *
 * O nav prev/next (#8353 item 1) é diferente: é feature NOVA nesta mesma PR
 * — mesmo as 259 Beehiiv, que SERIAM cobertas pela próxima regeneração
 * completa, não têm nav ainda porque essa regeneração não é disparada por
 * esta PR (ela roda só na máquina do editor, com `data/` montado). Rodar
 * este backfill agora dá linkagem interna ao acervo inteiro sem esperar por
 * isso.
 *
 * ## O que NÃO reprocessa
 *
 * Este script NUNCA roda `buildArchivePageHtml` do zero sobre uma página já
 * publicada — faria dupla injeção de CTA (`editionCtaBlock`, #7576) e de
 * `<head>` (a versão antiga já injetou description/canonical/etc., rodar de
 * novo empilharia uma 2ª cópia). Ele só ADICIONA os blocos que ainda faltam
 * (`scripts/lib/site-archive-page-backfill.ts`, guardado por marcador —
 * idempotente).
 *
 * Uso:
 *   npx tsx scripts/backfill-archive-page-links-seo.ts [--pages-dir workers/site/public/p] [--sitemap workers/site/public/sitemap.xml] [--dry-run]
 *   npx tsx scripts/backfill-archive-page-links-seo.ts --refresh-nav-only [--pages-dir ...] [--dry-run]
 *   npx tsx scripts/backfill-archive-page-links-seo.ts --sync-nav-only [--pages-dir ...] [--sitemap ...] [--dry-run]
 *   npx tsx scripts/backfill-archive-page-links-seo.ts --dek-items-only [--pages-dir ...] [--dry-run]
 *
 * `--refresh-nav-only` (#9723): só re-renderiza a nav prev/next que a página
 * JÁ tem com o `buildArchiveNeighborNavHtml` atual (`refreshArchiveNeighborNav`),
 * sem nenhum dos outros backfills. Foi como a seta `←` saiu das ~270 páginas
 * já gravadas; serve pra qualquer mudança futura de marcação da nav.
 *
 * `--sync-nav-only` (#17756): só acerta quem é vizinho de quem (ordem da data
 * de publicação), sem os outros backfills. O `regen-home.yml` roda este modo
 * às 06:00 BRT: nenhuma página ganha "Próxima" para edição com data futura em
 * BRT (mesmo corte da home, #7686).
 *
 * `--dek-items-only` (#13324): só grava as `<meta name="dek-item">` (D2/D3)
 * que a home lê para mostrar a linha fina em bullets (`backfillDekItems`).
 *
 * Saída (stdout): contagem de páginas alteradas (SEO / nav / total) sobre o
 * total de páginas listadas no sitemap. Exit 0 sempre que o processo
 * completar — página individual sem `<title>`/description/canonical
 * (nunca visto no corpus real) só é pulada, não aborta o lote (mesma
 * disciplina de degradação por-item de `gen-archive-pages.ts`).
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import {
  backfillArchivePageOnDisk,
  extractPageTitle,
  readArchiveNavSlugs,
  refreshArchiveNeighborNav,
  syncArchiveNav,
} from "./lib/site-archive-page-backfill.ts";
import { backfillDekItems } from "./lib/site-destaque-anchors.ts";
import { archiveUrlForSlug, type ArchiveNeighbor } from "./lib/site-archive-pages.ts";
import { brtDateString, isFutureEditorialDate, resolveEditorialDate } from "./lib/site-home-page.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PAGES_DIR = resolve(ROOT, "workers", "site", "public", "p");
const DEFAULT_SITEMAP_PATH = resolve(ROOT, "workers", "site", "public", "sitemap.xml");

export interface SitemapPageEntry {
  slug: string;
  lastmod?: string;
}

/**
 * Extrai as entradas `/p/{slug}` de um `sitemap.xml` já gerado, na ordem do
 * documento. Essa ordem NÃO é cronológica (#17756): o gerador em lote escreve
 * da mais nova para a mais antiga e `addSitemapEntry` acrescenta no fim.
 * Quem precisa de vizinho usa `orderByPublishDate`. URLs fora de `/p/{slug}`
 * (ex: `https://diar.ia.br/clarice`) são ignoradas, não uma página do
 * acervo.
 */
export function parseSitemapPageEntries(xml: string): SitemapPageEntry[] {
  const entries: SitemapPageEntry[] = [];
  // O `[\s\S]*?` final tolera filhos DEPOIS do `<lastmod>` — hoje o bloco
  // `<news:news>` do #8390. Sem ele a entrada com bloco news simplesmente
  // não casava, e a página correspondente sumia do backfill em SILÊNCIO
  // (nenhum erro: o `continue` do loop trata "não casou" como "não é /p/").
  const urlRe = /<url>\s*<loc>([\s\S]*?)<\/loc>(?:\s*<lastmod>([\s\S]*?)<\/lastmod>)?[\s\S]*?<\/url>/g;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(xml))) {
    const loc = m[1].trim();
    const slugMatch = loc.match(/\/p\/([^/?#]+)\/?$/);
    if (!slugMatch) continue;
    entries.push({ slug: decodeURIComponent(slugMatch[1]), lastmod: m[2]?.trim() });
  }
  return entries;
}

/** Unix seconds a meia-noite UTC do `lastmod` (`YYYY-MM-DD`) — mesma
 * convenção de `deriveFallbackPublishedAtIso` (`publish-edition-site-page.ts`)
 * pra data conhecida só por dia, sem hora. `undefined` se ausente/inválido. */
export function lastmodToUnixSeconds(lastmod: string | undefined): number | undefined {
  if (!lastmod) return undefined;
  const ms = Date.parse(`${lastmod}T00:00:00Z`);
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
}

/**
 * Ordena da mais antiga para a mais nova pela data de publicação (#17756).
 * `entries` vem na ordem do sitemap. Empate de data: vale o que a nav já
 * gravada diz entre as empatadas (nas páginas do lote ela saiu do horário
 * completo, que a data perdeu); sem nav entre elas, a que vem depois no
 * sitemap é a mais nova (`addSitemapEntry` acrescenta no fim).
 */
export function orderByPublishDate(
  entries: readonly { slug: string; date: string }[],
  navOf: (slug: string) => { prev?: string; next?: string },
): string[] {
  const byDate = new Map<string, string[]>();
  for (const e of entries) byDate.set(e.date, [...(byDate.get(e.date) ?? []), e.slug]);
  const ordered: string[] = [];
  for (const date of [...byDate.keys()].sort()) {
    const pending = byDate.get(date)!;
    if (pending.length === 1) {
      ordered.push(pending[0]);
      continue;
    }
    // [mais antiga, mais nova]
    const edges: [string, string][] = [];
    for (const slug of pending) {
      const { prev, next } = navOf(slug);
      if (prev && pending.includes(prev)) edges.push([prev, slug]);
      if (next && pending.includes(next)) edges.push([slug, next]);
    }
    while (pending.length > 0) {
      const free = pending.findIndex((s) => !edges.some(([older, newer]) => newer === s && pending.includes(older)));
      ordered.push(...pending.splice(Math.max(free, 0), 1));
    }
  }
  return ordered;
}

export interface BackfillRunResult {
  totalInSitemap: number;
  pagesFound: number;
  pagesMissing: string[];
  changed: number;
  seoChanged: number;
  navChanged: number;
  /** #8390 — páginas que ganharam `<meta name="robots">`. */
  robotsChanged: number;
  /** #8390 — páginas cujo JSON-LD ganhou `image`. */
  jsonLdImageChanged: number;
  siteNavChanged: number;
  /** #13324 */
  dekItemsChanged: number;
  /** #17756 — só com `onlySlug`: vizinhas cuja nav foi reescrita. */
  neighborsChanged: string[];
  /** #17756 — páginas sem data de publicação: ficam fora da cadeia. */
  pagesUndated: string[];
  /** #17760 — páginas sem `<title>`: idem. */
  pagesUntitled: string[];
}

/**
 * Roda o backfill sobre todas as páginas listadas em `sitemapXml` que
 * existem em `pagesDir`. Puro em relação ao SISTEMA DE ARQUIVOS além dos 2
 * parâmetros (não lê nada além do que o caller já passou) — só não é 100%
 * puro porque ESCREVE (a menos que `dryRun`); a extração pura de sitemap/
 * título/vizinhos vive nas funções exportadas acima e em
 * `site-archive-page-backfill.ts`, testáveis sem tocar disco.
 *
 * `opts.onlySlug` (#8645): restringe o processamento a UM slug — usado por
 * `publish-edition-site-page.ts` (Stage 6) pra rodar o backfill como parte
 * do próprio publish de página. Rodar o LOTE inteiro a cada edição
 * publicada seria I/O desperdiçado (~270 leituras de arquivo por
 * publicação diária, a esmagadora maioria já convergida pelos marcadores
 * de idempotência) — `onlySlug` aplica o backfill só na página alvo e
 * acerta a nav das vizinhas por data: a seguinte e as duas anteriores (a
 * segunda cobre um regen que não rodou) (#17756). Todas as páginas são LIDAS,
 * para montar a cadeia. `pagesFound`/`pagesMissing` no resultado refletem só
 * o slug pedido nesse modo.
 */
export function runBackfill(
  pagesDir: string,
  sitemapXml: string,
  opts: {
    dryRun?: boolean;
    readPage?: (path: string) => string;
    writePage?: (path: string, html: string) => void;
    onlySlug?: string;
    /** #17756: "hoje" em BRT, injetável pra teste. */
    todayBrt?: string;
  } = {},
): BackfillRunResult {
  const readPage = opts.readPage ?? ((p: string) => readFileSync(p, "utf8"));
  const writePage = opts.writePage ?? ((p: string, html: string) => writeFileSync(p, html, "utf8"));

  const order = parseSitemapPageEntries(sitemapXml);
  const pagePath = (slug: string) => join(pagesDir, slug, "index.html");

  const onlySlug = opts.onlySlug;

  if (onlySlug !== undefined && !order.some((e) => e.slug === onlySlug)) {
    // Slug pedido não está (ainda) no sitemap — nada a fazer, sem erro
    // (mesma degradação silenciosa que uma corrida com o passo que escreve
    // o sitemap já toleraria).
    return {
      totalInSitemap: order.length,
      pagesFound: 0,
      pagesMissing: [onlySlug],
      changed: 0,
      seoChanged: 0,
      navChanged: 0,
      robotsChanged: 0,
      jsonLdImageChanged: 0,
      siteNavChanged: 0,
      dekItemsChanged: 0,
      neighborsChanged: [],
      pagesUndated: [],
      pagesUntitled: [],
    };
  }

  const chain = readChain(order, pagePath, readPage, opts.todayBrt);
  const lastmodBySlug = new Map(order.map((e) => [e.slug, e.lastmod]));

  let changed = 0;
  let seoChanged = 0;
  let navChanged = 0;
  let robotsChanged = 0;
  let jsonLdImageChanged = 0;
  let siteNavChanged = 0;
  let dekItemsChanged = 0;

  const targets = onlySlug === undefined ? order.map((e) => e.slug) : [onlySlug];
  for (const slug of targets) {
    if (!chain.titleBySlug.has(slug) && !existsSync(pagePath(slug))) continue;
    const p = pagePath(slug);
    const result = backfillArchivePageOnDisk(readPage(p), {
      slug,
      ...chain.neighborsOf(slug),
      publishDateUnixSeconds: lastmodToUnixSeconds(lastmodBySlug.get(slug)),
    });

    if (result.changed) {
      changed++;
      if (result.addedSeo) seoChanged++;
      if (result.addedNav) navChanged++;
      if (result.addedRobots) robotsChanged++;
      if (result.addedJsonLdImage) jsonLdImageChanged++;
      if (result.addedSiteNav) siteNavChanged++;
      if (result.addedDekItems) dekItemsChanged++;
      if (!opts.dryRun) writePage(p, result.html);
    }
  }

  // #17756: nas vizinhas, só a nav. A anterior só ganha "Próxima" se a data da
  // edição publicada já chegou; senão quem põe é o `regen-home.yml`.
  const neighborsChanged: string[] = [];
  if (onlySlug !== undefined) {
    for (const slug of chain.around(onlySlug)) {
      const p = pagePath(slug);
      const result = syncArchiveNav(readPage(p), chain.neighborsOf(slug));
      if (!result.changed) continue;
      neighborsChanged.push(slug);
      if (!opts.dryRun) writePage(p, result.html);
    }
  }

  const found = targets.filter((s) => existsSync(pagePath(s)));
  return {
    totalInSitemap: order.length,
    pagesFound: found.length,
    pagesMissing: targets.filter((s) => !found.includes(s)),
    changed,
    seoChanged,
    navChanged,
    robotsChanged,
    jsonLdImageChanged,
    siteNavChanged,
    dekItemsChanged,
    neighborsChanged,
    pagesUndated: chain.undated,
    pagesUntitled: chain.untitled,
  };
}

/**
 * #17756 — a cadeia de edições (páginas do sitemap que existem em disco e têm
 * data), com os vizinhos de cada uma já com título. `next` com data futura em
 * BRT fica de fora: o título só aparece na página anterior no dia do envio.
 */
function readChain(
  order: readonly SitemapPageEntry[],
  pagePath: (slug: string) => string,
  readPage: (path: string) => string,
  todayBrt: string = brtDateString(),
) {
  const htmlBySlug = new Map<string, string>();
  const titleBySlug = new Map<string, string>();
  const dated: { slug: string; date: string }[] = [];
  const undated: string[] = [];
  const untitled: string[] = [];
  for (const { slug, lastmod } of order) {
    if (!existsSync(pagePath(slug))) continue;
    const html = readPage(pagePath(slug));
    const title = extractPageTitle(html);
    if (!title) {
      untitled.push(slug);
      continue;
    }
    const date = resolveEditorialDate({ loc: archiveUrlForSlug(slug), lastmod: lastmod ?? null }, () => html)?.slice(0, 10);
    if (!date) {
      undated.push(slug);
      continue;
    }
    htmlBySlug.set(slug, html);
    titleBySlug.set(slug, title);
    dated.push({ slug, date });
  }
  const chain = orderByPublishDate(dated, (slug) => readArchiveNavSlugs(htmlBySlug.get(slug)!));
  const indexBySlug = new Map(chain.map((slug, i) => [slug, i]));
  const dateBySlug = new Map(dated.map((d) => [d.slug, d.date]));
  const neighbor = (slug: string | undefined): ArchiveNeighbor | undefined =>
    slug === undefined ? undefined : { slug, title: titleBySlug.get(slug)! };
  return {
    titleBySlug,
    undated,
    untitled,
    neighborsOf(slug: string): { prev?: ArchiveNeighbor; next?: ArchiveNeighbor } {
      const i = indexBySlug.get(slug);
      if (i === undefined) return {};
      const next = chain[i + 1];
      const future = next !== undefined && isFutureEditorialDate(dateBySlug.get(next)!, todayBrt);
      return { prev: neighbor(chain[i - 1]), next: neighbor(future ? undefined : next) };
    },
    /** Páginas cuja nav a publicação de `slug` pode mudar. */
    around(slug: string): string[] {
      const i = indexBySlug.get(slug);
      if (i === undefined) return [];
      return [chain[i - 2], chain[i - 1], chain[i + 1]].filter((s) => s !== undefined);
    },
  };
}

/**
 * #17756 — `--sync-nav-only`: acerta só a nav de toda página da cadeia, sem os
 * demais backfills.
 */
export function runSyncNav(
  pagesDir: string,
  sitemapXml: string,
  opts: { dryRun?: boolean; todayBrt?: string } = {},
): { scanned: number; changed: number; undated: string[]; untitled: string[] } {
  const pagePath = (slug: string) => join(pagesDir, slug, "index.html");
  const chain = readChain(parseSitemapPageEntries(sitemapXml), pagePath, (p) => readFileSync(p, "utf8"), opts.todayBrt);
  let changed = 0;
  for (const slug of chain.titleBySlug.keys()) {
    const result = syncArchiveNav(readFileSync(pagePath(slug), "utf8"), chain.neighborsOf(slug));
    if (!result.changed) continue;
    changed++;
    if (!opts.dryRun) writeFileSync(pagePath(slug), result.html, "utf8");
  }
  return { scanned: chain.titleBySlug.size, changed, undated: chain.undated, untitled: chain.untitled };
}

/**
 * #9723 — `--refresh-nav-only`: re-renderiza a nav existente de toda página
 * `{pagesDir}/{slug}/index.html`, sem os demais backfills (o menu global do
 * #8497, por exemplo, ainda não foi aplicado às páginas gravadas e não deve
 * entrar de carona). Devolve quantas páginas mudaram.
 */
export function runRefreshNav(pagesDir: string, opts: PageTransformOptions = {}): { scanned: number; changed: number } {
  return runPageTransform(pagesDir, refreshArchiveNeighborNav, opts);
}

/**
 * #13324 — `--dek-items-only`: grava as `<meta name="dek-item">` (D2/D3, a
 * partir dos `<h2 id="d2|d3">` da própria página) em toda página que ainda
 * não as tem, sem os demais backfills (mesma razão do `--refresh-nav-only`:
 * o menu global do #8497 não entra de carona). Idempotente.
 */
export function runDekItemsBackfill(pagesDir: string, opts: PageTransformOptions = {}): { scanned: number; changed: number } {
  return runPageTransform(pagesDir, backfillDekItems, opts);
}

export interface PageTransformOptions {
  dryRun?: boolean;
  readPage?: (path: string) => string;
  writePage?: (path: string, html: string) => void;
  listSlugs?: () => string[];
}

/** Aplica `transform` a toda `{pagesDir}/{slug}/index.html`; grava só as que mudaram. */
function runPageTransform(
  pagesDir: string,
  transform: (html: string) => { html: string; changed: boolean },
  opts: PageTransformOptions,
): { scanned: number; changed: number } {
  const readPage = opts.readPage ?? ((p: string) => readFileSync(p, "utf8"));
  const writePage = opts.writePage ?? ((p: string, html: string) => writeFileSync(p, html, "utf8"));
  const slugs = opts.listSlugs ? opts.listSlugs() : readdirSync(pagesDir).sort();
  let scanned = 0;
  let changed = 0;
  for (const slug of slugs) {
    const p = join(pagesDir, slug, "index.html");
    if (!opts.listSlugs && !existsSync(p)) continue;
    scanned++;
    const result = transform(readPage(p));
    if (!result.changed) continue;
    changed++;
    if (!opts.dryRun) writePage(p, result.html);
  }
  return { scanned, changed };
}

async function main() {
  if (refuseDryRunValue(process.argv.slice(2), "backfill-archive-page-links-seo")) { process.exitCode = 2; return; } // #17711
  const args = process.argv.slice(2);
  const pagesDirArg = getStringArg(args, "pages-dir");
  const sitemapArg = getStringArg(args, "sitemap");
  const pagesDir = pagesDirArg ? resolve(ROOT, pagesDirArg) : DEFAULT_PAGES_DIR;
  const sitemapPath = sitemapArg ? resolve(ROOT, sitemapArg) : DEFAULT_SITEMAP_PATH;
  const dryRun = hasFlag(args, "dry-run");

  if (hasFlag(args, "refresh-nav-only")) {
    const r = runRefreshNav(pagesDir, { dryRun });
    console.log(
      `backfill-archive-page-links-seo --refresh-nav-only: ${r.changed}/${r.scanned} páginas com a nav re-renderizada` +
        `${dryRun ? " [dry-run]" : ""}`,
    );
    return;
  }

  if (hasFlag(args, "sync-nav-only")) {
    const r = runSyncNav(pagesDir, readFileSync(sitemapPath, "utf8"), { dryRun });
    console.log(
      `backfill-archive-page-links-seo --sync-nav-only: ${r.changed}/${r.scanned} páginas com a nav corrigida` +
        `${r.undated.length > 0 ? `; sem data, fora da cadeia: ${r.undated.join(", ")}` : ""}` +
        `${r.untitled.length > 0 ? `; sem <title>, fora da cadeia: ${r.untitled.join(", ")}` : ""}` +
        `${dryRun ? " [dry-run]" : ""}`,
    );
    return;
  }

  if (hasFlag(args, "dek-items-only")) {
    const r = runDekItemsBackfill(pagesDir, { dryRun });
    console.log(
      `backfill-archive-page-links-seo --dek-items-only: ${r.changed}/${r.scanned} páginas com dek-item gravado` +
        `${dryRun ? " [dry-run]" : ""}`,
    );
    return;
  }

  const sitemapXml = readFileSync(sitemapPath, "utf8");
  const result = runBackfill(pagesDir, sitemapXml, { dryRun });

  console.log(
    `backfill-archive-page-links-seo: ${result.changed}/${result.pagesFound} páginas alteradas ` +
      `(${result.seoChanged} SEO, ${result.navChanged} nav, ${result.robotsChanged} robots, ` +
        `${result.jsonLdImageChanged} JSON-LD image, ${result.siteNavChanged} menu global, ${result.dekItemsChanged} dek-item) de ${result.totalInSitemap} no sitemap` +
      `${dryRun ? " [dry-run]" : ""}`,
  );
  if (result.pagesUndated.length > 0) {
    console.log(`  sem data de publicação, fora da cadeia: ${result.pagesUndated.join(", ")}`);
  }
  if (result.pagesUntitled.length > 0) {
    console.log(`  sem <title>, fora da cadeia: ${result.pagesUntitled.join(", ")}`);
  }
  if (result.pagesMissing.length > 0) {
    console.log(
      `  ${result.pagesMissing.length} slug(s) no sitemap sem arquivo em disco (não é erro — ` +
        `sitemap pode citar edição ainda não deployada localmente): ${result.pagesMissing.slice(0, 10).join(", ")}` +
        `${result.pagesMissing.length > 10 ? ", …" : ""}`,
    );
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
