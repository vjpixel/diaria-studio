/**
 * html-linear.ts (#16380)
 *
 * Primitivas de leitura de HTML EXTERNO com custo proporcional ao tamanho da
 * página. Cada função devolve o mesmo que a regex citada no seu docblock, sem o
 * retrocesso que faz o tempo dela crescer com o quadrado da entrada quando a
 * marcação está quebrada (tag sem `>`, comentário ou bloco sem fechamento).
 *
 * Regex nova sobre HTML de terceiro no formato `<tag[^>]+...` ou
 * `<abre>[\s\S]*?<fecha>` aplicada à página inteira deve usar estas funções.
 */

/**
 * Teto de título/descrição tirados de uma página. Os limpadores de título que
 * vêm depois usam regexes ancoradas no fim, que retrocedem em texto enorme.
 */
export const MAX_META_CHARS = 5000;

/** Primeiro índice de `sorted` com valor `>= x` (busca binária). */
function lowerBound(sorted: number[], x: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Equivale a `s.replace(/<[^>]+>/g, repl)`: a tag fecha no primeiro `>`, mesmo
 * dentro de atributo. Para extrair texto de página, ver `stripTagsQuoted`.
 */
export function stripTags(s: string, repl: string): string {
  let out = "";
  let copied = 0;
  let i = s.indexOf("<");
  while (i !== -1) {
    const g = s.indexOf(">", i + 1);
    if (g === -1) break;
    if (g === i + 1) {
      i = s.indexOf("<", g);
      continue;
    }
    out += s.slice(copied, i) + repl;
    copied = g + 1;
    i = s.indexOf("<", copied);
  }
  return out + s.slice(copied);
}

const isSpace = (c: string | undefined): boolean => c !== undefined && " \t\r\n\f".includes(c);

/**
 * Localizador do `>` que fecha a tag aberta em `lt`, pulando valor de atributo
 * entre aspas (#17945). Devolve o primeiro `>` (ou -1, se não há) quando `<` não
 * é seguido de letra ou a aspa não fecha de forma plausível, para uma aspa solta
 * não engolir a página.
 */
function quotedTagEnd(s: string): (lt: number) => number {
  // Varredura descartada pode ser refeita pela tag seguinte; o teto mantém o
  // custo linear (#16380).
  let budget = 4 * s.length;
  return (lt) => {
    const first = s.indexOf(">", lt + 1);
    if (first === -1 || budget <= 0 || !/[a-z]/i.test(s[lt + 1])) return first;
    let i = lt + 1;
    while (i < s.length) {
      if (s[i] === ">") return i;
      if (s[i++] !== "=") continue;
      while (isSpace(s[i])) i++;
      const quote = s[i];
      if (quote !== '"' && quote !== "'") continue;
      const close = s.indexOf(quote, i + 1);
      if (close === -1) {
        i = s.length;
        break;
      }
      const after = s[close + 1];
      const delimited = isSpace(after) || after === ">" || (after === "/" && s[close + 2] === ">");
      // Valor com marcação que "fecha" logo após um `=` é, na prática, a aspa de
      // abertura de outro atributo, mais adiante na página.
      let before = close - 1;
      while (isSpace(s[before])) before--;
      const swallows = s[before] === "=" && s.slice(i + 1, close).includes("<");
      i = close + 1;
      if (!delimited || swallows) break;
    }
    budget -= i - lt;
    return first;
  };
}

/**
 * Como `stripTags`, mas o `>` dentro de atributo entre aspas não fecha a tag:
 * `<link media="(width >= 40rem)">` sai inteiro.
 */
export function stripTagsQuoted(s: string, repl: string): string {
  const tagEnd = quotedTagEnd(s);
  let out = "";
  let copied = 0;
  let i = s.indexOf("<");
  while (i !== -1) {
    const g = tagEnd(i);
    if (g === -1) break;
    if (g === i + 1) {
      i = s.indexOf("<", g);
      continue;
    }
    out += s.slice(copied, i) + repl;
    copied = g + 1;
    i = s.indexOf("<", copied);
  }
  return out + s.slice(copied);
}

/** Equivale a `s.replace(/<!--[\s\S]*?-->/g, repl)`. */
export function stripComments(s: string, repl: string): string {
  let out = "";
  let copied = 0;
  let i = s.indexOf("<!--");
  while (i !== -1) {
    const end = s.indexOf("-->", i + 4);
    if (end === -1) break;
    out += s.slice(copied, i) + repl;
    copied = end + 3;
    i = s.indexOf("<!--", copied);
  }
  return out + s.slice(copied);
}

/** Equivale a `s.replace(/<(a|b|...)\b[\s\S]*?<\/\1\s*>/gi, repl)`. */
export function stripElements(s: string, names: readonly string[], repl: string): string {
  const alt = names.join("|");
  const closers = new Map<string, { at: number[]; end: number[] }>();
  for (const m of s.matchAll(new RegExp(`</(${alt})\\s*>`, "gi"))) {
    const name = m[1].toLowerCase();
    let list = closers.get(name);
    if (!list) closers.set(name, (list = { at: [], end: [] }));
    list.at.push(m.index);
    list.end.push(m.index + m[0].length);
  }
  let out = "";
  let copied = 0;
  for (const m of s.matchAll(new RegExp(`<(${alt})\\b`, "gi"))) {
    if (m.index < copied) continue;
    const list = closers.get(m[1].toLowerCase());
    if (!list) continue;
    const c = lowerBound(list.at, m.index + m[0].length);
    if (c === list.at.length) continue;
    out += s.slice(copied, m.index) + repl;
    copied = list.end[c];
  }
  return out + s.slice(copied);
}

/**
 * Como `s.replace(/<(\/?)(nomes)\b([^>]*)>/gi, fn)`, mas a tag fecha onde
 * `stripTagsQuoted` a fecha: o que `fn` acrescenta não cai dentro de atributo.
 */
export function replaceTags(
  s: string,
  names: readonly string[],
  fn: (match: string, close: string, tag: string, attrs: string) => string,
): string {
  const tagEnd = quotedTagEnd(s);
  let out = "";
  let copied = 0;
  for (const m of s.matchAll(new RegExp(`<(/?)(${names.join("|")})\\b`, "gi"))) {
    if (m.index < copied) continue;
    const g = tagEnd(m.index);
    if (g === -1) break;
    out += s.slice(copied, m.index) + fn(s.slice(m.index, g + 1), m[1], m[2], s.slice(m.index + m[0].length, g));
    copied = g + 1;
  }
  return out + s.slice(copied);
}

/**
 * Trechos `<abre ... >` de uma página: só o PRIMEIRO `open` antes de cada `>`
 * (os demais veriam um subconjunto dos mesmos atributos). `gt` é o índice do
 * `>`, ou -1 quando não há mais nenhum.
 */
export function* tagSegments(html: string, open: RegExp): Generator<{ start: number; openEnd: number; gt: number }> {
  let lastGt = -1;
  for (const m of html.matchAll(open)) {
    if (m.index < lastGt) continue;
    const openEnd = m.index + m[0].length;
    const gt = html.indexOf(">", openEnd);
    yield { start: m.index, openEnd, gt };
    if (gt === -1) return;
    lastGt = gt;
  }
}

/**
 * Equivale ao grupo 1 de `/<abre[^>]*>([\s\S]*?)<fecha>/i`. `open` e `close`
 * precisam da flag `g`.
 */
export function matchElement(html: string, open: RegExp, close: RegExp): string | null {
  for (const { gt } of tagSegments(html, open)) {
    if (gt === -1) return null;
    const re = new RegExp(close.source, close.flags);
    re.lastIndex = gt + 1;
    const c = re.exec(html);
    return c ? html.slice(gt + 1, c.index) : null;
  }
  return null;
}

/**
 * Equivale ao grupo 1 de `/<abre[^>]*>([^<]{1,max})<\/nome>/` (`closeTag` é o
 * `</nome>` literal, comparado sem diferenciar maiúsculas).
 */
export function matchTextElement(html: string, open: RegExp, closeTag: string, max = Infinity): string | null {
  const closeLower = closeTag.toLowerCase();
  let lt = -1;
  for (const { gt } of tagSegments(html, open)) {
    if (gt === -1) return null;
    if (lt <= gt) lt = html.indexOf("<", gt + 1);
    if (lt === -1) return null;
    const len = lt - gt - 1;
    if (len >= 1 && len <= max && html.slice(lt, lt + closeTag.length).toLowerCase() === closeLower) {
      return html.slice(gt + 1, lt);
    }
  }
  return null;
}

export interface TagAttrSpec {
  /** Abertura da tag, ex. `/<meta/gi`. */
  tag: RegExp;
  /** Atributo que identifica a tag, ex. `/property=["']og:title["']/gi`. */
  key: RegExp;
  /** Prefixo do valor capturado, ex. `/content=["']/gi`. */
  value: RegExp;
  /** Aspas que encerram o valor. Default: qualquer uma das duas. */
  stop?: RegExp;
  /** `true` = o valor vem ANTES do atributo identificador. */
  valueFirst?: boolean;
  /** `true` = aceita valor vazio (`[^"]*` em vez de `[^"]+`). */
  allowEmpty?: boolean;
}

/**
 * Equivale ao grupo 1 de `/<tag[^>]+KEY[^>]+VALUE([^"']+)["']/i` (ou, com
 * `valueFirst`, de `/<tag[^>]+VALUE([^"']+)["'][^>]+KEY/i`). O valor pode conter
 * `>`, como na regex.
 */
export function matchTagAttr(html: string, spec: TagAttrSpec): string | null {
  const keys: number[] = [];
  const keyEnds: number[] = [];
  for (const m of html.matchAll(spec.key)) {
    keys.push(m.index);
    keyEnds.push(m.index + m[0].length);
  }
  if (keys.length === 0) return null;

  const stop = new RegExp((spec.stop ?? /["']/).source, "g");
  const vals: Array<{ at: number; from: number; to: number }> = [];
  let to = -2;
  for (const m of html.matchAll(spec.value)) {
    const from = m.index + m[0].length;
    // `from` só cresce: a próxima aspa anterior segue valendo enquanto estiver à frente.
    if (to !== -1 && to < from) {
      stop.lastIndex = from;
      to = stop.exec(html)?.index ?? -1;
    }
    if (to !== -1 && (spec.allowEmpty || to > from)) vals.push({ at: m.index, from, to });
  }
  if (vals.length === 0) return null;

  const gts: number[] = [];
  if (spec.valueFirst) {
    for (let i = html.indexOf(">"); i !== -1; i = html.indexOf(">", i + 1)) gts.push(i);
  }

  let v = 0;
  let k = 0;
  for (const { openEnd, gt } of tagSegments(html, spec.tag)) {
    const min = openEnd + 1;
    const end = gt === -1 ? html.length : gt;
    while (v < vals.length && vals[v].at < min) v++;
    if (!spec.valueFirst) {
      while (k < keys.length && keys[k] < min) k++;
      if (k === keys.length) return null;
      if (keys[k] > end) continue;
      let found: { from: number; to: number } | null = null;
      for (let j = v; j < vals.length && vals[j].at <= end; j++) {
        if (vals[j].at > keyEnds[k]) found = vals[j];
      }
      if (found) return html.slice(found.from, found.to);
      continue;
    }
    let last = v;
    while (last < vals.length && vals[last].at <= end) last++;
    for (let j = last - 1; j >= v; j--) {
      const after = vals[j].to + 1;
      const g = lowerBound(gts, after);
      const limit = g === gts.length ? html.length : gts[g];
      const next = lowerBound(keys, after + 1);
      if (next < keys.length && keys[next] <= limit) return html.slice(vals[j].from, vals[j].to);
    }
  }
  return null;
}

/** `matchTagAttr` nas duas ordens: identificador primeiro, depois valor primeiro. */
export function matchTagAttrEitherOrder(html: string, spec: TagAttrSpec): string | null {
  return matchTagAttr(html, spec) ?? matchTagAttr(html, { ...spec, valueFirst: true });
}
