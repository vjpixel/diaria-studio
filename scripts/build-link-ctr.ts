#!/usr/bin/env tsx
/**
 * build-link-ctr.ts
 * Builds a link-level CTR table across all 164 Beehiiv posts.
 * Output: data/link-ctr-table.csv
 *
 * Modes:
 *   (default)  Incremental — only processes posts newer than the last date
 *              already present in data/link-ctr-table.csv.
 *   --full     Forces a full reprocess of every cached post (bootstrap
 *              semantics), rewriting the CSV from scratch. Use after a fix to
 *              extraction logic (e.g. #3043) to backfill already-cached posts
 *              that were processed with the old (buggy) logic.
 */

import * as fs from 'fs';
import * as path from 'path';
import Papa from 'papaparse';
// #1844: classificador de links extraído pra módulo dedicado (puro, testável).
// #3145: resolveNewsletterSection expõe a seção estrutural real (Destaque/
// Lançamento/Radar/Use Melhor/Vídeo), distinta de `category` (por domínio/conteúdo).
import { categorize, resolveNewsletterSection } from './lib/link-ctr-categorize.ts';
import { isMainModule } from "./lib/cli-args.ts";
import { DIARIA_FACEBOOK_PAGE_SLUG, DIARIA_LINKEDIN_PAGE_SLUG, DIARIA_INSTAGRAM_SLUG } from './lib/canonical-urls.ts'; // #2695/#2790 fonte única
import { MIN_AGE_DAYS_FOR_CLICKS } from './lib/shared/ctr-config.ts'; // #3146: fonte única do cutoff de estabilização (era duplicado local aqui)
// #4836 item 3: distingue "nunca tentei buscar clicks" de "tentei e confirmei zero" — ver docstring do módulo.
import { resolveEnrichmentState, type EnrichmentState } from './lib/shared/enrichment-state.ts';
// #4836: guarda contra reescrita destrutiva do CSV — ver docstring do módulo.
import {
  assessClickLoss,
  parseClickCountsFromCsv,
  formatClickLossAbort,
  formatUntrustedCsvAbort,
  ALLOW_CLICK_LOSS_FLAG,
} from './lib/shared/ctr-rebuild-guard.ts';
// #6185: camada de leitura unificada Beehiiv+Kit (#6187 item 3) — resolve a
// origem da edição (partição pelo cutover, não uma escolha por consumidor) e
// devolve os posts das duas fontes já no mesmo vocabulário, `stats.clicks`
// incluso. Hoje `data/kit-cache/` está sempre vazio na prática (nenhum
// escritor existe ainda, ver docstring do módulo) — este script continua
// processando só Beehiiv até esse dia, mas passa a herdar Kit automaticamente
// quando o cache existir, sem precisar de outra mudança aqui.
import { loadUnifiedEditionCache } from './lib/shared/edition-cache-reader.ts';

const POSTS_DIR = path.join(process.cwd(), 'data/beehiiv-cache/posts');
const KIT_BROADCASTS_DIR = path.join(process.cwd(), 'data/kit-cache/broadcasts');
const OUT_CSV = path.join(process.cwd(), 'data/link-ctr-table.csv');

// ─── Noise filters ────────────────────────────────────────────────────────────

// #7182: chaves de querystring que DISCRIMINAM o emissor de um link — quem
// mandou o clique, não quem clicou. Allowlist de propósito (nunca denylist de
// ruído): `matchClick` (abaixo) depende de `baseUrl()` colapsar os parâmetros
// POR ASSINANTE (`bhcl_id`, `sid`, `_bhlid`, variantes de split link — #1567
// finding C) pra SOMAR as linhas de clique de um mesmo link — um allowlist
// mantém esse colapso intacto pra tudo que não está nesta lista.
const DISCRIMINANT_UTM_KEYS = ['utm_medium', 'utm_campaign', 'utm_content'] as const;

/** Extrai `utm_medium`/`utm_campaign`/`utm_content` de uma querystring, na
 * ordem fixa de `DISCRIMINANT_UTM_KEYS` (determinístico — a mesma combinação
 * de UTMs sempre produz a mesma chave, independente da ordem original dos
 * parâmetros na URL). `''` quando nenhuma das 3 está presente. */
function discriminantParams(params: URLSearchParams): string {
  const parts: string[] = [];
  for (const key of DISCRIMINANT_UTM_KEYS) {
    const v = params.get(key);
    if (v) parts.push(`${key}=${v}`);
  }
  return parts.join('&');
}

/**
 * Chave de agrupamento de link — nomeada `baseUrl()` desde o #1844, mas
 * desde #7182 discrimina EMISSOR, não só host+path. Sem isso, dois blocos
 * distintos que apontam pro MESMO domínio "envelope" (ex: `wa.me/?text=`,
 * ambos os blocos de WhatsApp da newsletter) colapsavam na mesma chave
 * `https://wa.me` e o 2º anchor era descartado pelo `seen` de `extractLinks`
 * — o clique real do bloco de convite acabava atribuído (`matchClick`) à
 * linha de compartilhar, silenciosamente (achado #7182, medido 02/09/2026:
 * 1 dos 5 cliques `wa.me` do acervo era do bloco de convite e caía na linha
 * errada do CSV).
 *
 * Dois casos:
 * - **URL comum**: os 3 UTMs discriminantes (`DISCRIMINANT_UTM_KEYS`), se
 *   presentes, vêm da PRÓPRIA querystring da URL.
 * - **URL-envelope com `text=`** (caso `wa.me/?text=...`, #5794): o emissor
 *   não está na querystring do envelope (`wa.me` não tem UTM próprio) — está
 *   DENTRO do texto url-encoded, que embute a URL final (com UTM) que o
 *   assinante vai abrir se clicar no link dentro da mensagem. `URL.search`
 *   já decodifica `text=` (`URLSearchParams.get` decodifica automaticamente),
 *   então basta achar a 1ª URL `http(s)://` dentro do texto decodificado e
 *   ler os UTMs DELA. Sem URL nenhuma dentro do texto (não deveria acontecer
 *   pros dois blocos hoje, mas é defensivo): cai pro caso comum, que não acha
 *   nada na querystring de `wa.me` e produz `''` — mesmo comportamento de
 *   antes do #7182 pra esse caso hipotético.
 *
 * O resto do algoritmo é o de sempre: zera querystring/hash da URL visível
 * e, se achou discriminante, anexa como `?utm_medium=...&utm_campaign=...`
 * — os parâmetros por assinante continuam fora da chave, então split links
 * do MESMO emissor continuam colapsando (e somando em `matchClick`) como
 * antes.
 */
function baseUrl(raw: string): string {
  try {
    const u = new URL(raw);
    let discriminant = discriminantParams(u.searchParams);
    if (!discriminant) {
      const text = u.searchParams.get('text');
      const innerUrlMatch = text?.match(/https?:\/\/\S+/);
      if (innerUrlMatch) {
        try {
          discriminant = discriminantParams(new URL(innerUrlMatch[0]).searchParams);
        } catch {
          // texto continha algo que parece URL mas não parseia — sem discriminante.
        }
      }
    }
    u.search = '';
    u.hash = '';
    const base = u.toString().replace(/\/$/, '');
    return discriminant ? `${base}?${discriminant}` : base;
  } catch {
    return raw;
  }
}

export function isEditorial(url: string): boolean {
  let host: string, pathname: string;
  try {
    const u = new URL(url);
    host = u.hostname.toLowerCase().replace(/^www\./, '');
    pathname = u.pathname;
  } catch { return false; }

  // Skip beehiiv infrastructure
  if (host.includes('beehiiv.com')) return false;

  // Skip social sharing widgets
  const socialShare = [
    'facebook.com/sharer', 'twitter.com/intent', 'threads.net/intent',
    'linkedin.com/sharing', 'x.com/intent',
  ];
  if (socialShare.some(s => url.includes(s))) return false;

  // Skip own social channels
  const ownChannels = [
    DIARIA_FACEBOOK_PAGE_SLUG, DIARIA_LINKEDIN_PAGE_SLUG,
    'youtube.com/@diaria', DIARIA_INSTAGRAM_SLUG,
  ];
  if (ownChannels.some(s => url.includes(s))) return false;

  // Skip ad/affiliate/sorteador noise
  const noisePatterns = [
    'sorteador.com.br', '_bhiiv=opp_', 'clarice.ai', 'wispr.flow',
    'wispr.ai', 'wisprflow.ai', 'unsubscribe', 'preferences',
    'beehiivstatus.com', 'omnivery_honeypot', 'archive.is',
  ];
  if (noisePatterns.some(s => url.includes(s))) return false;

  // Skip own infra + non-editorial utility links (#1567 audit, finding G):
  // the poll-vote Workers, Google Meet invites e atribuição Creative Commons
  // não são links editoriais — vazavam como rows "Outro" e deslocavam fontes
  // reais do Top-15 de domínios que o scorer lê.
  if (host.endsWith('.workers.dev')) return false; // poll.diaria.workers.dev etc.
  // #3904: domínio de marca do worker poll (mesmo endpoint de voto/imagem de
  // .workers.dev acima, só que servido via Custom Domain) — sem este check,
  // a migração do link de voto pro domínio de marca faria o clique vazar como
  // "editorial" no Top-15 de domínios (mesmo bug que o check acima existe pra
  // prevenir, só que pro hostname novo).
  if (host === 'eia.diar.ia.br') return false;
  if (host === 'meet.google.com') return false;
  if (host === 'creativecommons.org') return false;

  // Skip referral links (pplx.ai/username style)
  if (host === 'pplx.ai' && /^\/[a-z0-9_-]+$/i.test(new URL(url).pathname)) return false;

  // Skip broken/garbled URLs (contain spaces or quotes — parsing artifacts)
  if (url.includes(' ') || url.includes('"')) return false;

  // Skip Amazon product links (not editorial)
  if (host === 'amzn.to' || (host === 'amazon.com.br' && pathname.includes('/dp/'))) return false;

  // Skip LinkedIn profile pages (not editorial)
  if (host === 'linkedin.com' && /^\/in\//.test(pathname)) return false;

  // Skip broken double-protocol URLs
  if (/^https?:\/\/https?[:/]/.test(url)) return false;
  if (host === 'https' || host === 'http') return false;

  // Skip bare platform domains with no editorial path
  if (host === 'google.com' && pathname === '/') return false;
  if (host === 'crypto.com' && pathname === '/') return false;

  // Skip job listings, portfolios, and link shorteners to noise
  if (host === 'amazon.jobs') return false;
  if (host === 'gileslaurent.com') return false;
  if (host === 'resulta.do') return false;

  // Skip non-AI editorial filler
  if (pathname.includes('easter-eggs')) return false;
  if (pathname.includes('moltbook-was-peak-ai-theater')) return false;

  return true;
}

// ─── Origin (BR / INT) ────────────────────────────────────────────────────────

/**
 * Classifica a origem (BR/INT) de UM link a partir da evidência do PRÓPRIO link
 * (anchor + section + context) e do domínio.
 *
 * #1567 audit (finding B): antes o `signal` incluía o `title` do POST (a manchete
 * líder, idêntica pra todos os links da edição). Numa edição com lead brasileiro,
 * TODO link secundário/internacional herdava o keyword BR e virava BR (~30% das
 * rows BR eram domínios estrangeiros mislabeled). O fix: o caller NÃO passa mais
 * o title; a origem vem só da evidência por-link + um override forte por TLD `.br`.
 * Tokens ambíguos que geravam falsos positivos ('senado'→'senador americano',
 * ' usp'→"unique selling proposition", ' r$'→"r$ values") foram endurecidos.
 */
/**
 * Veículos brasileiros hospedados FORA do TLD `.br` (#5110) — a maioria dos
 * veículos BR em `seed/sources.csv` já está em `.com.br`/`.org.br` e cai no
 * override de TLD acima, mas um punhado não (achado ao vivo: `exame.com`
 * classificado como INT, contaminando a coluna `origin` da tabela de CTR
 * pra todo clique em matéria da Exame). Lista curta e deliberadamente
 * ESTÁTICA (mesmo espírito da allowlist de `isCommercialOrOwnLink` em
 * `weekly-social-click-rank.ts`) — allowlist de DOMÍNIO, nunca afrouxa os
 * tokens de texto endurecidos pelo audit #1567 finding B. Varrido contra
 * `seed/sources.csv` (coluna Tipo=Brasil) na origem desta lista — revisar
 * lá antes de adicionar/remover uma entrada.
 */
const BR_VEHICLE_HOST_ALLOWLIST = new Set([
  'exame.com',
  'braziljournal.com',
  'g1.globo.com',
  'oplanob.com',
  'startse.com',
  'tecnoblog.net',
]);

export function classifyOrigin(signal: string, domain = ''): 'BR' | 'INT' {
  // Domínio .br (.com.br, .gov.br, .org.br …) é sinal forte de fonte/conteúdo BR.
  const host = domain.toLowerCase().replace(/^www\./, '');
  if (/(^|\.)br$/.test(host)) return 'BR';
  // #5110: veículo BR conhecido hospedado fora de .br — override de domínio,
  // não de texto (allowlist curta e estática, não abre porta pros falsos
  // positivos de token que o #1567 fechou).
  if (BR_VEHICLE_HOST_ALLOWLIST.has(host)) return 'BR';

  const s = signal.normalize('NFC').toLowerCase();
  const brStrong = [
    'brasil', 'brasileir', 'brazil',
    'são paulo', 'brasília', 'rio de janeiro', 'belo horizonte',
    'curitiba', 'porto alegre', 'recife', 'salvador', 'fortaleza',
    'minas gerais', 'paraná', 'bahia', 'pernambuco',
    'lula', 'governo federal', 'governo brasileiro', 'planalto',
    'anvisa', 'bndes', 'anatel', 'cade',
    'câmara dos deputados', 'congresso nacional', 'pgr',
    'fapesp', 'cnpq', 'capes', 'embrapa', 'serpro',
    'no país', 'no brasil', 'ao brasil', 'do brasil', 'pelo brasil',
    'mercado nacional',
    // antes eram tokens curtos com falsos positivos (#1567 finding B):
    'senado federal', 'senado brasileiro', // 'senado' cru pegava 'senador americano'
    'unicamp', 'ufrj', 'ufrn', 'ufmg',
  ];
  if (brStrong.some(k => s.includes(k))) return 'BR';

  // Tokens ambíguos: só com word boundary / co-sinal de moeda.
  //  - \bstf\b: STF (Supremo) — token raro em inglês.
  //  - R$ só conta como moeda quando seguido de dígito ("R$ 23 bi"), não "r$ values".
  //  ('usp' cru foi removido: colidia com "unique selling proposition"; conteúdo
  //   da USP real quase sempre traz 'são paulo'/'brasil' ou domínio .br.)
  if (/\bstf\b/.test(s)) return 'BR';
  if (/\br\$\s*\d/.test(s)) return 'BR';

  return 'INT';
}

// ─── Incremental skip identity (#1567 finding H) ───────────────────────────────

/** Chave de identidade de um post no CSV incremental: data + título. */
export function postKey(date: string, title: string): string {
  return `${date} ${title}`;
}

/**
 * Decide se um post deve ser pulado no modo incremental.
 *
 * #1567 audit (finding H): o skip antigo era `date <= lastDate`, que derrubava
 * PERMANENTEMENTE uma 2ª edição publicada na MESMA data quando ela só amadurecia
 * (>7d) num run posterior — a irmã `date == lastDate` era pulada e seus links
 * editoriais nunca entravam no CSV. Agora: `date < lastDate` ainda pula por
 * eficiência (runs anteriores), mas no boundary `date == lastDate` consultamos o
 * set de (data,título) já no CSV, então uma irmã de mesma data ainda não
 * processada NÃO é pulada.
 */
export function shouldSkipPost(opts: {
  date: string;
  title: string;
  isBootstrap: boolean;
  lastDate: string;
  processedKeys: Set<string>;
}): boolean {
  const { date, title, isBootstrap, lastDate, processedKeys } = opts;
  if (isBootstrap) return false;
  if (date < lastDate) return true;
  if (date === lastDate && processedKeys.has(postKey(date, title))) return true;
  return false;
}

// #1844: classificador categorize() + negociosSubcategory → scripts/lib/link-ctr-categorize.ts.

// ─── HTML link extraction ─────────────────────────────────────────────────────

interface LinkEntry {
  url: string;
  baseUrl: string;
  anchor: string;
  sectionTitle: string; // nearest section heading above the link (kicker <td> or <b>)
  context: string; // surrounding paragraph text for richer signal
}

// Boilerplate <b> texts that are NOT section titles
const BOILERPLATE_B = [
  'por que isso importa', 'é ai?', 'é ai', 'leia online', 'saiba mais',
  'aprofunde', 'aqui', 'clique', 'veja', 'acesse',
];

function cleanText(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    // renderKicker's bullet (●) is an HTML entity, not meaningful heading text.
    .replace(/&#9679;/g, '')
    .replace(/\s+/g, ' ').trim();
}

// #3043: real section headings across the whole newsletter are rendered by the
// canonical DS "kicker" component (renderKicker(), scripts/lib/newsletter-render-html.ts
// ~L145) — a 2-column <table> whose FIRST <td> carries the label, e.g.:
//   <td style="...font-weight:bold;letter-spacing:2px;text-transform:uppercase;...">
//     <span style="color:...">&#9679;</span>&nbsp;USE MELHOR
//   </td>
// It is NEVER a <b> tag. The old <b>-only scan never matched this shape, so
// section_title has been blank/wrong for the entire CSV history. The 3-property
// style signature (bold + 2px letter-spacing + uppercase) is unique to this
// component in the codebase (other bold/uppercase labels use 1px/1.5px spacing
// or aren't <td>s at all) — lookaheads keep it order-independent within the
// style attribute. <b> detection is kept as a secondary/legacy signal in case
// older cached posts (pre-DS-kicker template) used literal <b> headings.
const KICKER_TD_OPEN_SRC = String.raw`<td(?=[\s>])(?=[^>]*font-weight:\s*bold)(?=[^>]*letter-spacing:\s*2px)(?=[^>]*text-transform:\s*uppercase)[^>]*>`;

export function extractLinks(html: string): LinkEntry[] {
  const entries: LinkEntry[] = [];
  const seen = new Set<string>();

  // Strip <style> and <head> blocks first to avoid CSS leaking into <b> matches
  const bodyHtml = html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '');

  // #4834: shared by the top-level <a> branch below AND by the <b>-interior
  // rescan (a <b> that wraps an <a href> is not a heading). Extracted so the
  // href/dedup/context logic lives in exactly one place.
  function tryPushAnchor(attrs: string, innerHtml: string, absoluteIdx: number): void {
    const hrefMatch = attrs.match(/href=["']([^"']+)["']/i);
    if (!hrefMatch) return;
    const rawUrl = hrefMatch[1].trim();
    if (!rawUrl || rawUrl.startsWith('mailto:') || rawUrl.startsWith('#')) return;
    if (!isEditorial(rawUrl)) return;

    const bu = baseUrl(rawUrl);
    if (seen.has(bu)) return;
    seen.add(bu);

    const anchor = cleanText(innerHtml);

    // Extract surrounding paragraph context (400 chars before / 200 after link in bodyHtml)
    const ctxStart = Math.max(0, absoluteIdx - 400);
    const ctxEnd = Math.min(bodyHtml.length, absoluteIdx + 200);
    const context = cleanText(bodyHtml.substring(ctxStart, ctxEnd));

    entries.push({ url: rawUrl, baseUrl: bu, anchor, sectionTitle: currentSection, context });
  }

  // Build a token stream: alternating between <b> tags, kicker <td> headings,
  // and <a> tags, in document order (needed for "nearest heading above the link").
  // (?=[\s>\/]) ensures we match <b> and <a> but NOT <base>, <body>, <aside>, etc.
  // The kicker <td> alternative is built from KICKER_TD_OPEN_SRC so the two can't
  // drift apart — only the specific DS heading <td> matches, not the many other
  // <td>s in the layout.
  const tokenRegex = new RegExp(
    String.raw`<b(?=[\s>\/])[^>]*>([\s\S]*?)<\/b>` +
    '|' + KICKER_TD_OPEN_SRC + String.raw`([\s\S]*?)<\/td>` +
    String.raw`|<a(?=[\s>\/])([^>]*)>([\s\S]*?)<\/a>`,
    'gi',
  );
  const innerAnchorRegex = /<a(?=[\s>\/])([^>]*)>([\s\S]*?)<\/a>/gi;
  let currentSection = '';
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(bodyHtml)) !== null) {
    const [, bInner, kickerInner, aAttrs, aInner] = match;

    if (bInner !== undefined) {
      // #4834: a <b> that WRAPS an <a href> is not a section heading — it's
      // inline bold styling. Concretely this happens in mdInlineToHtml()
      // (newsletter-render-html.ts) when markdown bold wraps a markdown link
      // (`**[texto](url)**`): the `**` → `<b>` regex runs LAST over the
      // already-linkified string, so it matches across the `<a>...</a>` in
      // between and produces `<b><a href="url">texto</a></b>`. The old code
      // treated the whole <b>...</b> block as heading text and consumed the
      // <a> inside it, silently dropping the link — biased toward links near
      // the top of the newsletter, where bold-wrapped links are common
      // (manchete-style emphasis). Re-scan the interior for <a> tags instead
      // of treating the block as a heading whenever it contains one.
      innerAnchorRegex.lastIndex = 0;
      let innerMatch: RegExpExecArray | null;
      let hasAnchor = false;
      const bInnerStart = match.index! + match[0].indexOf('>') + 1;
      while ((innerMatch = innerAnchorRegex.exec(bInner)) !== null) {
        hasAnchor = true;
        tryPushAnchor(innerMatch[1], innerMatch[2], bInnerStart + innerMatch.index);
      }
      if (hasAnchor) continue;

      const text = cleanText(bInner);
      const lower = text.toLowerCase();
      // Accept as section title if:
      // - long enough to be a headline (10-150 chars)
      // - not boilerplate
      // - not ending with ":" (editorial labels like "Como usar:", "Glossário:")
      // - not CSS-like content
      // - starts with uppercase (headlines) or common AI company names
      const looksLikeLabel = /:\s*$/.test(text);
      const looksLikeCss = text.includes('{') || text.includes(':root');
      const tooLong = text.length > 150;
      // Body emphasis starts with article/pronoun — not a headline
      const looksLikeBodyBold = /^(a |o |as |os |um |uma |ao |aos |às |do |da |dos |das |no |na |nos |nas |em |de |que |se |por |para |com |quando |porque |isso |este |esta |estes |estas |esse |essa )/i.test(text);
      if (
        text.length >= 10 &&
        !tooLong &&
        !looksLikeLabel &&
        !looksLikeCss &&
        !looksLikeBodyBold &&
        !BOILERPLATE_B.some(b => lower.startsWith(b))
      ) {
        currentSection = text;
      }
      continue;
    }

    if (kickerInner !== undefined) {
      // Kicker labels are short (e.g. "RADAR", "USE MELHOR") and the style
      // signature above already disambiguates the match, so no length/heuristic
      // filtering beyond "non-empty after cleanup" is needed.
      const text = cleanText(kickerInner);
      if (text) currentSection = text;
      continue;
    }

    // <a> tag
    tryPushAnchor(aAttrs, aInner, match.index!);
  }

  return entries;
}

// ─── Match link to click stats ────────────────────────────────────────────────

interface ClickStat {
  verified_clicks: number;
  unique_verified_clicks: number;
  unique_clicks: number;
}

export function matchClick(bu: string, clicks: any[]): ClickStat {
  const zero: ClickStat = { verified_clicks: 0, unique_verified_clicks: 0, unique_clicks: 0 };
  if (!clicks || clicks.length === 0) return zero;

  // baseUrl() strips the entire query string, so per-subscriber link variants
  // (bhcl_id, sid, utm, …) collapse to the same base. Beehiiv emits one click
  // row PER variant, so a split link must SUM across ALL matching rows — a single
  // .find() recorded only the first row's clicks and undercounted real editorial
  // CTR (#1567 audit, finding C). Exact-base bucket still takes precedence over
  // the fuzzy bucket; we sum within whichever bucket matches.
  const sum = (rows: any[]): ClickStat =>
    rows.reduce(
      (acc, c) => ({
        verified_clicks: acc.verified_clicks + (c.email?.verified_clicks ?? 0),
        unique_verified_clicks: acc.unique_verified_clicks + (c.email?.unique_verified_clicks ?? 0),
        unique_clicks: acc.unique_clicks + (c.email?.unique_clicks ?? 0),
      }),
      { ...zero },
    );

  const buTrim = bu.replace(/\/$/, '');
  const exact = clicks.filter(c => {
    const cb = c.base_url || baseUrl(c.url);
    return cb === bu || cb.replace(/\/$/, '') === buTrim;
  });
  if (exact.length > 0) return sum(exact);

  // Fuzzy: match by stripping protocol + trailing slash
  const normalize = (u: string) => u.replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase();
  const buNorm = normalize(bu);
  const fuzzy = clicks.filter(c => normalize(c.base_url || baseUrl(c.url)) === buNorm);
  if (fuzzy.length > 0) return sum(fuzzy);

  return zero;
}

// ─── CSV helpers ──────────────────────────────────────────────────────────────

function csvEscape(val: string | number): string {
  const s = String(val ?? '');
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

interface Row {
  date: string;
  post_title: string;
  section_title: string;
  anchor: string;
  base_url: string;
  domain: string;
  unique_opens: number;
  verified_clicks: number;
  unique_verified_clicks: number;
  ctr_pct: string;
  category: string;
  // #3145: seção estrutural normalizada (Destaque/Lançamento/Radar/Use Melhor/
  // Vídeo/Outro/''), derivada de section_title via resolveNewsletterSection().
  section: string;
  origin: 'BR' | 'INT';
  // #4836 item 3: estado de enrichment do POST inteiro (repetido em cada link
  // dele) — `never_enriched` sinaliza que verified_clicks/unique_verified_clicks
  // desta linha são dado AUSENTE, não um zero medido. Ver enrichment-state.ts.
  enrichment_state: EnrichmentState;
}

function main() {
  if (!fs.existsSync(POSTS_DIR)) {
    console.error(`Error: ${POSTS_DIR} not found. Run the Beehiiv cache sync first.`);
    process.exit(1);
  }

  const header = [
    'date', 'post_title', 'section_title', 'anchor', 'base_url', 'domain',
    'unique_opens', 'verified_clicks', 'unique_verified_clicks', 'ctr_pct', 'category',
    'section', // #3145
    'origin',
    'enrichment_state', // #4836 item 3
  ];

  // Incremental: read existing CSV to find the most recent date already processed
  let existingLines: string[] = [];
  let lastDate = '';
  // #1567 finding H: identidade (data,título) dos posts já no CSV — usada pra não
  // pular uma 2ª edição de mesma data que só amadureceu num run posterior.
  const processedKeys = new Set<string>();
  // #3043: --full forces bootstrap semantics on an EXISTING csv — isBootstrap
  // gates both shouldSkipPost (process every post, no incremental skip) and
  // whether existingLines gets seeded (below, guarded by `!isBootstrap`), so
  // the CSV is fully rewritten from the cached posts instead of appended to.
  //
  // #4836 (review do PR #4850): era `const`, e isso abria um buraco na guarda.
  // O ramo de "schema changed" abaixo TAMBÉM reescreve tudo (descarta
  // existingLines, zera lastDate/processedKeys → shouldSkipPost não pula nada),
  // mas não marcava esta flag — então a guarda, que dependia dela, nunca
  // rodava ali. Pior: esse caminho não exige `--full`, é alcançável pelo passo
  // 0h do Stage 0 que roda em toda edição, e o gatilho não precisa ser mudança
  // de coluna — `split('\n')` deixa o `\r` grudado no cabeçalho, então CRLF
  // sozinho basta (e `data/` sincroniza entre Windows/macOS/Linux via Google Drive).
  // Reproduzido ao vivo: 10 cliques → 0, exit 0, sem backup, logando
  // "Done (incremental)". Agora é `let` e o ramo abaixo a promove.
  let isBootstrap = process.argv.includes('--full') || !fs.existsSync(OUT_CSV);

  if (!isBootstrap) {
    const rawExisting = fs.readFileSync(OUT_CSV, 'utf8');
    const existing = rawExisting.split('\n');
    const oldHeader = existing[0] ?? '';
    // If column schema changed (e.g. removed 'url' column), re-bootstrap
    if (oldHeader !== header.join(',')) {
      console.log('CSV schema changed — re-bootstrapping.');
      // #4836: isto É um bootstrap — o CSV inteiro será reescrito a partir do
      // cache. Marcar a flag aciona a guarda de perda de cliques abaixo e
      // corrige o rótulo do resumo final (antes dizia "Done (incremental)").
      isBootstrap = true;
    } else {
      existingLines = existing.slice(1).filter(Boolean); // skip header
      // Find most recent date in existing data (first column)
      for (const line of existingLines) {
        const date = line.split(',')[0];
        if (date > lastDate) lastDate = date;
      }
      // Parse properly (post_title pode ter vírgulas) pra montar o set de identidade.
      const parsed = Papa.parse<Record<string, string>>(rawExisting, {
        header: true,
        skipEmptyLines: true,
      });
      for (const rec of parsed.data) {
        if (rec.date) processedKeys.add(postKey(rec.date, rec.post_title ?? ''));
      }
    }
  }

  // #6185: lê Beehiiv + Kit (origem resolvida por cache, não por consumidor).
  // `loadUnifiedEditionCache` já lança se POSTS_DIR (Beehiiv) não existir —
  // mesma checagem que o `existsSync` acima fazia, agora feita 1x na camada
  // compartilhada.
  //
  // Classificação (#8233): MEDIÇÃO DE ENVIO, não superfície pública —
  // `isPublicEdition` NÃO é aplicado aqui de propósito. Este script gera
  // `data/link-ctr-table.csv`, uma tabela de CTR por link ao longo do
  // tempo; a variante Patronos (`*-patronos`) foi um envio REAL a 5
  // apoiadores (ver docstring de `isPublicEdition`) e sua CTR é dado
  // legítimo de engajamento, não ruído a descartar. O envio de teste do
  // Stage 5 (`teste-*`, 1 destinatário — o editor) permanece incluído
  // também: não há mecanismo aqui pra diferenciar CTR "envio real pequeno"
  // de "teste com 1 destinatário", e qualquer heurística de contagem
  // reintroduziria o problema que `isPublicEdition` evita resolver por slug
  // (achar teto/piso de destinatário caro de manter calibrado). Efeito
  // prático aceito: até 20 linhas (medição de 17/09/2026) de CTR de 1
  // destinatário cada podem aparecer na tabela — ruído mensurável, mas
  // pequeno frente ao corpus e sem viés sistemático (o editor nunca clica
  // no próprio teste de forma a inflar CTR real).
  const posts: any[] = loadUnifiedEditionCache({
    beehiivPostsDir: POSTS_DIR,
    kitBroadcastsDir: KIT_BROADCASTS_DIR,
  });

  // Sort by publish_date ascending
  posts.sort((a, b) => (a.publish_date ?? 0) - (b.publish_date ?? 0));

  const newRows: Row[] = [];
  let processed = 0;
  let skipped = 0;

  const MIN_AGE_DAYS = MIN_AGE_DAYS_FOR_CLICKS; // #3146: alias local — evita renomear os usos abaixo
  const cutoff = Date.now() - MIN_AGE_DAYS * 24 * 60 * 60 * 1000;
  let tooRecent = 0;
  let alreadyProcessed = 0;
  let noPublishDate = 0;

  for (const post of posts) {
    if (post.status !== 'confirmed') { skipped++; continue; }

    // Skip editions published less than 7 days ago (CTR still settling)
    if (post.publish_date && post.publish_date * 1000 > cutoff) {
      tooRecent++;
      continue;
    }

    // #864: posts confirmed mas sem publish_date (raro mas possível) eram
    // contados em alreadyProcessed via comparação de string `'' <= lastDate`
    // — counter inflado e label enganoso. Tratar como categoria distinta.
    if (!post.publish_date) {
      noPublishDate++;
      continue;
    }

    const date = new Date(post.publish_date * 1000).toISOString().slice(0, 10);
    const title = post.title ?? '';

    // Incremental: skip posts already in the CSV (#1567 finding H — por identidade
    // (data,título) no boundary, não só `date <= lastDate`, pra não derrubar uma
    // 2ª edição de mesma data que amadureceu depois).
    if (shouldSkipPost({ date, title, isBootstrap, lastDate, processedKeys })) {
      alreadyProcessed++;
      continue;
    }
    const uniqueOpens = post.stats?.email?.unique_opens ?? 0;
    const clicks = post.stats?.clicks ?? [];
    // #4836 item 3: `never_enriched` significa que nenhuma tentativa de
    // buscar per-link clicks rodou pra este post — verified_clicks/
    // unique_verified_clicks abaixo são dado AUSENTE, não zero medido.
    const enrichmentState = resolveEnrichmentState(post.stats?.enrichment_state, clicks.length);

    const html = post.content?.free?.email ?? post.content?.free?.web ?? '';
    if (!html) { skipped++; continue; }

    const links = extractLinks(html);

    for (const link of links) {
      const clickStat = matchClick(link.baseUrl, clicks);
      // #4834: unique_opens=0 é denominador AUSENTE, não uma taxa medida de 0%
      // — gravar "0.00" fazia esses 79 rows (post sem `unique_opens` populado)
      // indistinguíveis de um link real com CTR zero. Downstream já trata
      // célula vazia como null e não como 0 (build-diaria-dashboard-data.ts,
      // "célula ctr_pct em branco NÃO é 0% medido").
      // #4836 item 3: mesmo tratamento quando o post inteiro nunca teve
      // clicks buscados — o numerador é tão ausente quanto o denominador
      // no caso unique_opens=0 acima.
      const ctr = uniqueOpens > 0 && enrichmentState !== 'never_enriched'
        ? ((clickStat.unique_verified_clicks / uniqueOpens) * 100).toFixed(2)
        : '';

      let domain = '';
      try { domain = new URL(link.baseUrl).hostname.replace(/^www\./, ''); } catch {}

      newRows.push({
        date,
        post_title: title,
        section_title: link.sectionTitle,
        anchor: link.anchor,
        base_url: link.baseUrl,
        domain,
        unique_opens: uniqueOpens,
        verified_clicks: clickStat.verified_clicks,
        unique_verified_clicks: clickStat.unique_verified_clicks,
        ctr_pct: ctr,
        category: categorize(link.baseUrl, link.anchor, link.sectionTitle, title, link.context),
        // #3145: seção estrutural (Destaque/Lançamento/Radar/Use Melhor/Vídeo).
        section: resolveNewsletterSection(link.sectionTitle),
        // #1567 finding B: NÃO incluir `title` (manchete do post) — ele vazava o
        // ângulo BR do lead pra todos os links. Origem vem da evidência por-link + domínio.
        origin: classifyOrigin(link.anchor + ' ' + link.sectionTitle + ' ' + link.context, domain),
        enrichment_state: enrichmentState, // #4836 item 3
      });
    }

    processed++;
  }

  // Write CSV: existing rows + new rows
  const newCsvLines = newRows.map(r => [
    r.date, r.post_title, r.section_title, r.anchor, r.base_url, r.domain,
    r.unique_opens, r.verified_clicks, r.unique_verified_clicks, r.ctr_pct, r.category,
    r.section, r.origin, r.enrichment_state
  ].map(csvEscape).join(','));

  // #4836: guarda contra rebuild destrutivo. Só o modo bootstrap sobre um CSV
  // EXISTENTE pode perder dado — o incremental apenas apenda. Compara o que
  // seria escrito contra o que já está lá e recusa se alguma edição perder
  // cliques; ver docstring de lib/shared/ctr-rebuild-guard.ts.
  const allowClickLoss = process.argv.includes(ALLOW_CLICK_LOSS_FLAG);
  if (isBootstrap && fs.existsSync(OUT_CSV)) {
    const existingCsv = fs.readFileSync(OUT_CSV, 'utf8');
    const parsed = parseClickCountsFromCsv(existingCsv);

    // #4836: "não consegui ler" NÃO é "não há nada a perder". Sem confiar na
    // contagem atual, não dá pra afirmar que a reescrita preserva dado — e
    // tratar os dois casos igual era a mesma falha silenciosa que a guarda
    // existe pra impedir, dentro da guarda (review do PR #4850).
    if (!parsed.trusted && !allowClickLoss) {
      console.error(formatUntrustedCsvAbort(parsed.reason ?? 'motivo não informado'));
      process.exitCode = 3;
      return;
    }

    const report = assessClickLoss(parsed.rows, newRows);

    if (!report.safe && !allowClickLoss) {
      console.error(formatClickLossAbort(report));
      process.exitCode = 3;
      return;
    }

    // Backup ANTES de sobrescrever, mesmo quando a guarda passa: uma reescrita
    // segura pelo critério de cliques ainda pode perder linhas por outro
    // motivo, e o CSV não tem histórico (data/ é gitignored). Poda dos antigos
    // seguindo o padrão já estabelecido no repo (#288,
    // render-categorized-md.ts): ordenar por nome (timestamp ISO →
    // lexicográfico = cronológico) e manter só os últimos MAX_BACKUPS.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = `${OUT_CSV}.bak-${stamp}`;
    try {
      const backupDir = path.dirname(OUT_CSV);
      const baseName = path.basename(OUT_CSV);
      const existingBackups = fs.readdirSync(backupDir)
        .filter(f => f.startsWith(`${baseName}.bak-`))
        .sort();
      const MAX_BACKUPS = 3;
      for (let i = 0; i < existingBackups.length - MAX_BACKUPS; i++) {
        try { fs.unlinkSync(path.join(backupDir, existingBackups[i])); } catch { /* ignore */ }
      }
      fs.writeFileSync(backupPath, existingCsv, 'utf8');
      console.log(`Backup do CSV anterior: ${backupPath}`);
    } catch (err) {
      // Diferente do backup de render-categorized-md.ts (#288), que é defensivo
      // e fail-soft: aqui o backup é a ÚNICA rede sob uma escrita destrutiva
      // que estamos prestes a autorizar. Sem ele, abortar é o certo.
      console.error(
        `[build-link-ctr] backup falhou, abortando antes de sobrescrever: ${(err as Error).message}`
      );
      process.exitCode = 3;
      return;
    }

    if (!report.safe && allowClickLoss) {
      const perdidos = -report.editionsLosing.reduce((s, e) => s + e.delta, 0);
      console.warn(
        `⚠️  ${ALLOW_CLICK_LOSS_FLAG} ativo: seguindo com perda de ${perdidos} cliques ` +
        `em ${report.editionsLosing.length} edições (backup acima).`
      );
    }
    if (!parsed.trusted && allowClickLoss) {
      console.warn(
        `⚠️  ${ALLOW_CLICK_LOSS_FLAG} ativo: CSV atual ilegível (${parsed.reason}), ` +
        `seguindo sem poder medir a perda (backup acima).`
      );
    }
  }

  const allLines = [header.join(','), ...existingLines, ...newCsvLines];
  fs.writeFileSync(OUT_CSV, allLines.join('\n'), 'utf8');

  const totalRows = existingLines.length + newRows.length;
  const mode = isBootstrap ? 'bootstrap' : 'incremental';

  console.log(`\nDone (${mode}).`);
  console.log(`  New posts processed: ${processed}`);
  if (!isBootstrap) console.log(`  Posts already in CSV: ${alreadyProcessed}`);
  console.log(`  Posts skipped (draft/no HTML): ${skipped}`);
  console.log(`  Posts skipped (< ${MIN_AGE_DAYS} days old): ${tooRecent}`);
  if (noPublishDate > 0) {
    console.log(`  Posts skipped (no publish_date): ${noPublishDate}`);
  }
  console.log(`  New links added: ${newRows.length}`);
  console.log(`  Total link rows: ${totalRows}`);
  console.log(`  Output: ${OUT_CSV}`);

  // Summary stats for new rows only
  if (newRows.length > 0) {
    const byCategory: Record<string, { count: number; clicks: number; opens: number }> = {};
    let neverEnrichedSkipped = 0;
    for (const r of newRows) {
      // #4836 item 3: link de post `never_enriched` não entra na média de CTR
      // por categoria — o numerador é dado AUSENTE, não zero medido. Incluí-lo
      // como zero é exatamente o bug que este campo existe pra evitar (um post
      // nunca enriquecido puxaria a média pra baixo como se tivesse CTR real).
      if (r.enrichment_state === 'never_enriched') { neverEnrichedSkipped++; continue; }
      if (!byCategory[r.category]) byCategory[r.category] = { count: 0, clicks: 0, opens: 0 };
      byCategory[r.category].count++;
      byCategory[r.category].clicks += r.unique_verified_clicks;
      byCategory[r.category].opens += r.unique_opens;
    }
    if (neverEnrichedSkipped > 0) {
      console.log(`\n  (${neverEnrichedSkipped} link(s) de post(s) never_enriched excluído(s) da média de CTR por categoria — dado ausente, não zero)`);
    }

    console.log('\nNovas links por categoria:');
    for (const [cat, stat] of Object.entries(byCategory).sort((a, b) => b[1].count - a[1].count)) {
      const avgCtr = stat.opens > 0 ? ((stat.clicks / stat.opens) * 100).toFixed(2) : '0.00';
      console.log(`  ${cat.padEnd(16)}: ${String(stat.count).padStart(4)} links | CTR médio ${avgCtr}%`);
    }
  } else if (!isBootstrap) {
    console.log('\nNenhuma edição nova para processar.');
  }
}

// CLI guard (#1567 audit): só roda main() quando invocado direto. Sem isto, um
// test que importe isEditorial/matchClick dispararia main() — que lê o cache
// Beehiiv e escreve o CSV — no CI (que não tem `data/`).
if (isMainModule(import.meta.url)) {
  main();
}
