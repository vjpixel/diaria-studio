/**
 * extract-date.ts (#1554 — P2 lift date extraction)
 *
 * Pure function that extracts a publication date from an HTML body using
 * 7 strategies ordered by confidence (JSON-LD → og:article:published_time →
 * meta pubdate → citation_date → time[itemprop=datePublished] → JSON embedded
 * datePublished → time:in-article-context → first <time>).
 *
 * Extracted from `verify-dates.ts:extractDateFromBody` (#836) into a shared
 * lib so `verify-accessibility.ts` can populate `published_date` on every
 * successful GET, eliminating ~3-4min of duplicate fetches in stage 1p1.
 *
 * Tests: see `test/extract-date.test.ts` (was bundled in verify-dates tests).
 */

import { matchTagAttrEitherOrder, tagSegments } from "./html-linear.ts"; // #16380

/**
 * Normalize a raw date string to YYYY-MM-DD in Brazil timezone (UTC-3).
 * Returns null if the input cannot be parsed.
 */
export function normalizeDate(raw: string): string | null {
  try {
    const d = new Date(raw);
    if (isNaN(d.getTime())) return null;
    // Ajustar para fuso Brasil (UTC-3) para evitar off-by-one em artigos
    // publicados à noite no BR (23h BRT = 02h UTC do dia seguinte).
    const brOffset = -3 * 60; // minutos
    const localMs = d.getTime() + brOffset * 60 * 1000;
    const localDate = new Date(localMs);
    return localDate.toISOString().split("T")[0];
  } catch {
    return null;
  }
}

/**
 * #4691: `true` quando a posição `index` (de um match de `<time>`) está
 * aninhada dentro de um `<a href=...>...</a>` — sinal de card de "artigos
 * relacionados"/"recentes" em vez da dateline do próprio artigo. Heurística
 * conservadora: olha só pra trás numa janela de 1500 chars (suficiente pra
 * cobrir o wrapper de um card típico sem custar um parse de DOM real) e
 * verifica se a última abertura `<a ` nessa janela não foi fechada antes do
 * `index` alvo.
 */
function isInsideAnchorCard(body: string, index: number): boolean {
  if (index < 0) return false;
  const windowStart = Math.max(0, index - 1500);
  const before = body.slice(windowStart, index);
  // Case-insensitive e tolerante a whitespace variado (espaço, \n, \t) após
  // `<a` — minificadores/frameworks quebram linha antes dos atributos (#4691
  // finding 1 e 3: `<TIME>` maiúsculo e `<a\nhref=...>` escapavam do guard).
  let lastAnchorOpen = -1;
  for (const m of before.matchAll(/<a\s/gi)) {
    lastAnchorOpen = m.index ?? lastAnchorOpen;
  }
  if (lastAnchorOpen === -1) return false;
  const lastAnchorClose = before.toLowerCase().lastIndexOf("</a>");
  return lastAnchorOpen > lastAnchorClose;
}

const metaContent = (body: string, key: RegExp) =>
  matchTagAttrEitherOrder(body, { tag: /<meta/gi, key, value: /content=["']/gi });

/** Grupo 1 de cada `<script type="application/ld+json">...</script>`, em ordem. */
function jsonLdBlocks(body: string): string[] {
  const blocks: string[] = [];
  const close = /<\/script>/gi;
  let from = 0;
  for (const { start, openEnd, gt } of tagSegments(body, /<script/gi)) {
    if (gt === -1) break;
    if (start < from) continue;
    if (!/.type=["']application\/ld\+json["']/i.test(body.slice(openEnd, gt))) continue;
    close.lastIndex = gt + 1;
    const end = close.exec(body);
    if (!end) break;
    blocks.push(body.slice(gt + 1, end.index));
    from = end.index + end[0].length;
  }
  return blocks;
}

/** `datetime` de cada tag `<time ...>` que o tem, com a posição da tag, em ordem. */
function timeTags(body: string): Array<{ index: number; datetime: string }> {
  const out: Array<{ index: number; datetime: string }> = [];
  for (const { start, openEnd, gt } of tagSegments(body, /<time/gi)) {
    const attrs = body.slice(openEnd, gt === -1 ? undefined : gt);
    let datetime: string | undefined;
    for (const a of attrs.matchAll(/datetime=["']([^"']+)["']/gi)) if (a.index > 0) datetime = a[1];
    if (datetime !== undefined) out.push({ index: start, datetime });
  }
  return out;
}

/**
 * Primeiro `<time datetime>` que começa até `window` caracteres depois de um
 * dos pontos de `from` (fim das tags de contexto, em ordem crescente).
 */
function firstTimeAfter(
  times: Array<{ index: number; datetime: string }>,
  from: Iterable<number>,
  window: number,
): { index: number; datetime: string } | null {
  let t = 0;
  for (const start of from) {
    while (t < times.length && times[t].index < start) t++;
    if (t === times.length) return null;
    if (times[t].index - start <= window) return times[t];
  }
  return null;
}

/** Fim (posição após o `>`) de cada `<article|main|header ...>`. */
function* semanticTagEnds(body: string): Generator<number> {
  for (const { gt } of tagSegments(body, /<(?:article|main|header)/gi)) {
    if (gt !== -1) yield gt + 1;
  }
}

/** Fim de cada tag cujo `class` indica dateline (post-date, byline…). */
function* bylineTagEnds(body: string): Generator<number> {
  const cls = /class=["']/gi;
  const quote = /["']/g;
  const keyword = /post-date|article-date|publish|entry-date|byline/i;
  // Varredura única de `<`/`>`: `open` é o primeiro `<` depois do último `>`
  // anterior ao atributo (o que a regex exigia: nenhum `>` entre os dois).
  const marks = /[<>]/g;
  let mark = marks.exec(body);
  let open = -1;
  let gtAfter = -1;
  let close = -1;
  let hasKeyword = false;
  for (const m of body.matchAll(cls)) {
    const from = m.index + m[0].length;
    for (; mark && mark.index < m.index; mark = marks.exec(body)) {
      if (mark[0] === ">") open = -1;
      else if (open === -1) open = mark.index;
    }
    if (open === -1 || open > m.index - 2) continue;
    if (close < from) {
      quote.lastIndex = from;
      close = quote.exec(body)?.index ?? -1;
      if (close === -1) return;
      hasKeyword = keyword.test(body.slice(from, close));
    }
    if (!hasKeyword) continue;
    if (gtAfter <= close) gtAfter = body.indexOf(">", close + 1);
    if (gtAfter === -1) return;
    yield gtAfter + 1;
  }
}

/**
 * Pure: extracts the best possible date from an HTML body using 7 strategies
 * in order of confidence. Sem I/O, sem state.
 *
 * Returns `{ date: null, note: "no-date-found" }` when nothing matches.
 */
export function extractDateFromBody(body: string): { date: string | null; note: string } {
  try {
    // 1. JSON-LD datePublished (maior confiança — estruturado e intencionalmente exposto)
    for (const block of jsonLdBlocks(body)) {
      try {
        const data = JSON.parse(block);
        const items = Array.isArray(data) ? data : [data];
        for (const item of items) {
          if (item["@graph"]) items.push(...item["@graph"]);
          if (item.datePublished) {
            const d = normalizeDate(item.datePublished);
            if (d) return { date: d, note: "json-ld:datePublished" };
          }
        }
      } catch {
        // JSON-LD malformado — ignorar e tentar próxima estratégia
      }
    }

    // 2. <meta property="article:published_time">
    const ogDate = metaContent(body, /property=["']article:published_time["']/gi);
    if (ogDate) {
      const d = normalizeDate(ogDate);
      if (d) return { date: d, note: "og:article:published_time" };
    }

    // 3. <meta name="pubdate"> / "publish-date" / "date"
    const metaDate = metaContent(body, /name=["'](?:pubdate|publish-date|publishdate|date)["']/gi);
    if (metaDate) {
      const d = normalizeDate(metaDate);
      if (d) return { date: d, note: "meta:pubdate" };
    }

    // 4. <meta name="citation_date"> (arxiv, jornais acadêmicos — formato YYYY/MM/DD)
    const citationDate = metaContent(body, /name=["']citation_date["']/gi);
    if (citationDate) {
      // citation_date vem como YYYY/MM/DD — normalizeDate lida com ambos os formatos
      const d = normalizeDate(citationDate.replace(/\//g, "-"));
      if (d) return { date: d, note: "meta:citation_date" };
    }

    // 5. <time itemprop="datePublished" datetime="...">
    const timeDate = matchTagAttrEitherOrder(body, {
      tag: /<time/gi,
      key: /itemprop=["']datePublished["']/gi,
      value: /datetime=["']/gi,
    });
    if (timeDate) {
      const d = normalizeDate(timeDate);
      if (d) return { date: d, note: "time[itemprop=datePublished]" };
    }

    // 6a. JSON embutido — buscar "datePublished" explicitamente antes do regex genérico.
    //     Evita que "dateModified" apareça primeiro e seja capturado pelo regex abaixo.
    const jsonDatePublished = body.match(
      /"datePublished"\s*:\s*"([^"]+)"/
    )?.[1];
    if (jsonDatePublished) {
      const d = normalizeDate(jsonDatePublished);
      if (d) return { date: d, note: "json:datePublished-explicit" };
    }

    // 6. `"published":"YYYY-MM-DD"` em JSON embutido (Apple, alguns Next.js)
    //    Pega a PRIMEIRA ocorrência — tipicamente a do artigo principal no
    //    topo do blob __NEXT_DATA__ / __SVELTE_DATA__ etc.
    const jsonPublished = body.match(
      /"(?:published|published_at|publishedAt|publish_date|first_published_at)"\s*:\s*"([^"]+)"/
    )?.[1];
    if (jsonPublished) {
      const d = normalizeDate(jsonPublished);
      if (d) return { date: d, note: "json:published" };
    }

    // 6b. `<time datetime>` dentro de contexto de artigo (antes do fallback genérico).
    //     Tenta elementos semânticos (article, main, header) antes de cair no
    //     primeiro <time> qualquer do documento, que pode ser de sidebar/comentário/rodapé.
    const times = timeTags(body);
    const contextTime =
      firstTimeAfter(times, semanticTagEnds(body), 5000) ?? firstTimeAfter(times, bylineTagEnds(body), 200);
    // #4691: a posição checada contra o guard de anchor-card é a do `<time`.
    if (contextTime && !isInsideAnchorCard(body, contextTime.index)) {
      const d = normalizeDate(contextTime.datetime);
      if (d) return { date: d, note: "time:in-article-context" };
    }

    // 7. Primeiro `<time datetime="...">` do documento (fallback genérico —
    //    OpenAI, por exemplo, marca a data do artigo em `<time dateTime=...>`
    //    sem `itemprop`). Se houver múltiplos, usamos o primeiro (tipicamente
    //    é o cabeçalho do artigo).
    //
    //    #4691: pular ocorrências aninhadas dentro de um `<a href=...>...</a>`
    //    (card de "artigos relacionados"). Caso real 260806:
    //    openai.com/index/third-party-cyber-evaluations-involving-openai-models/
    //    não tem NENHUM `<time>` do próprio artigo no HTML servido ao crawler
    //    (SSR client-rendered) — o único `<time>` do documento pertencia a um
    //    card "OpenAI and Hugging Face address security incident" (outro
    //    artigo, ~2 semanas mais velho), inteiro envolto por
    //    `<a href="/index/hugging-face-model-evaluation-security-incident/">`.
    //    A dateline genuína de um artigo quase nunca fica dentro de um `<a>`
    //    que aponta pra OUTRA página — cards de "relacionados"/"recentes" sim.
    //    Sem este guard, o fallback pegava esse `<time>` alheio e devolvia uma
    //    data antiga-mas-não-nula, que passa incólume pelo "benefício da
    //    dúvida" de `filter-date-window.ts` (reservado a `date == null`) e é
    //    comparada contra o cutoff — risco de remoção silenciosa por data
    //    errada em QUALQUER artigo (não só `editor_submitted`).
    let firstTime: string | undefined;
    for (const t of times) {
      if (isInsideAnchorCard(body, t.index)) continue;
      firstTime = t.datetime;
      break;
    }
    if (firstTime) {
      const d = normalizeDate(firstTime);
      if (d) return { date: d, note: "time:first" };
    }

    return { date: null, note: "no-date-found" };
  } catch (e: unknown) {
    // Captura erros do parse/regex (raro). Erros de fetch/timeout já tratados acima.
    const msg = e instanceof Error ? e.message : String(e);
    return { date: null, note: msg };
  }
}
