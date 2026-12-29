/**
 * clarice-suggestion-guard.ts (#11798)
 *
 * Filtro de RUÍDO sobre as sugestões da Clarice antes de qualquer apply
 * mecânico. Na edição 261103, uma chamada de `mcp__clarice__correct_text` com
 * o texto editorial inteiro (~25 parágrafos) devolveu 21 "correções" e
 * nenhuma era de conteúdo:
 *
 *   - 20 eram só `\n\n` inserido antes da 1ª palavra de cada parágrafo
 *     (`from: "Palavra"`, `to: "\n\nPalavra"`), algumas sem regra/explicação;
 *   - 1 trocava `.` por `."}]}]);\n}` ("ponto final dentro das aspas") —
 *     resto de serialização vazando do servidor pro campo `to`.
 *
 * O defeito é do servidor MCP externo (fora deste repo). Aqui a mitigação é
 * recusar, no apply, as duas formas que nunca são correção legítima de texto
 * editorial:
 *
 *   1. `whitespace_only` — `from` e `to` só diferem em espaço, e a diferença é
 *      estrutural: muda a quantidade de quebras de linha ou fica só na borda
 *      das linhas (começo/fim do trecho, indentação). Isso muda o markdown
 *      (parágrafos, listas, hard break), nunca a língua. Espaço no MEIO da
 *      linha não é ruído (#11867): `afim de`→`a fim de`, `Porque`→`Por que`,
 *      `texto,outro`→`texto, outro` são correções reais e passam. Continua
 *      ruído quando a quebra muda de lugar (#11876) ou quando o espaço cai
 *      dentro de URL/domínio/markup markdown (#11875: `openai. com`,
 *      `** negrito**`, `-item`, `##Título`).
 *   2. `structural_injection` — `to` introduz quebra de linha nova ou um
 *      caractere de código (`{ } [ ] < > \` ou backtick) que não existia em
 *      `from`. Português corrido não ganha chave/colchete numa correção, e
 *      quebra de linha nova reestrutura o markdown.
 *
 * Função pura, sem I/O — consumida por `scripts/clarice-apply.ts` (caminho do
 * MCP) e por `scripts/lib/diaria/clarice-chunk.ts` (fallback REST chunked), pra que
 * os dois caminhos recusem o mesmo ruído.
 */

export type ClariceNoiseReason = "whitespace_only" | "structural_injection";

/** Caracteres que nunca entram em texto editorial por uma correção da Clarice. */
const CODE_CHARS = ["{", "}", "[", "]", "<", ">", "\\", "`"] as const;

function countChar(s: string, ch: string): number {
  let n = 0;
  for (const c of s) if (c === ch) n++;
  return n;
}

function stripWhitespace(s: string): string {
  return s.replace(/\s+/g, "");
}

/** Apara cada linha (borda do texto inteiro e borda de cada linha). */
function trimLines(s: string): string {
  return s
    .split("\n")
    .map((l) => l.trim())
    .join("\n");
}

/**
 * Quebra de linha que muda de LUGAR (#11876): com a mesma quantidade de `\n`,
 * cada linha precisa conter os mesmos caracteres visíveis. `a b\nc`→`a\nb c`
 * desloca a fronteira de parágrafo sem mudar a contagem.
 */
function linesShifted(from: string, to: string): boolean {
  const a = from.split("\n");
  const b = to.split("\n");
  return a.some((line, i) => stripWhitespace(line) !== stripWhitespace(b[i] ?? ""));
}

/**
 * Para cada caractere visível `k` (índice no texto sem espaços), o espaço que
 * vem antes dele. `gaps[n]` é o espaço depois do último caractere visível.
 */
function whitespaceGaps(s: string): { chars: string[]; gaps: string[] } {
  const chars: string[] = [];
  const gaps: string[] = [];
  let pending = "";
  for (const c of s) {
    if (/\s/.test(c)) {
      pending += c;
    } else {
      gaps.push(pending);
      chars.push(c);
      pending = "";
    }
  }
  gaps.push(pending);
  return { chars, gaps };
}

/**
 * Palavra (sequência de caracteres visíveis) que encosta no ponto `k`, em uma
 * das versões: o que vem antes até o espaço anterior, e o que vem depois até
 * o próximo espaço. `atLineStart` diz se a parte da esquerda começa no início
 * de linha (ou do trecho, que pode ser início de linha no texto inteiro).
 */
function tokenAround(
  chars: string[],
  gaps: string[],
  k: number,
): { left: string; right: string; atLineStart: boolean } {
  let i = k - 1;
  while (i > 0 && gaps[i] === "") i--;
  let j = k + 1;
  while (j < chars.length && gaps[j] === "") j++;
  const left = chars.slice(Math.max(i, 0), k).join("");
  const right = chars.slice(k, j).join("");
  const atLineStart = i <= 0 || gaps[i].includes("\n");
  return { left, right, atLineStart };
}

/** Marcador de bloco markdown no início da linha: lista, lista numerada, título, citação. */
const LINE_MARKER = /^(?:[-*+]|\d+[.)]|#{1,6}|>)/;
/**
 * TLDs comuns no texto da edição. Domínio "solto" só conta como domínio quando o
 * sufixo é um destes e termina em fronteira de palavra (#11974): sem a lista,
 * `ok.então` e `funciona.depois` (falta de espaço real depois do ponto, antes de
 * minúscula) casavam como domínio e a correção da Clarice era recusada. Fora
 * da lista, de propósito, TLDs que são palavra em português (`de`, `me`, `se`,
 * `es`...): `isso.de novo` é falta de espaço, não domínio alemão.
 */
const COMMON_TLDS =
  "com|br|ai|io|org|net|dev|app|co|tv|gov|edu|info|news|blog|tech|xyz|sh|ly|gg|pt|uk|fr|eu|jp|cn";
/**
 * URL, link markdown ou domínio. Domínio é: `openai.com`/`diar.ia.br` (TLD da
 * lista em fronteira de palavra), host com 2+ pontos ASCII (`blog.google.com`)
 * ou `x.y/caminho`. TLD minúsculo pra não pegar `fim.Começo`; lista + fronteira
 * pra não pegar `ok.então` (#11974).
 */
const URL_LIKE = new RegExp(
  String.raw`:\/\/|\]\(|www\.|[A-Za-z0-9-]\.(?:${COMMON_TLDS})(?![\p{L}\p{N}])` +
    String.raw`|[A-Za-z0-9-]\.[a-z0-9-]+\.[a-z]{2,}(?![\p{L}\p{N}])|[A-Za-z0-9-]\.[a-z]{2,}\/`,
  "u",
);
/**
 * Domínio de sufixo fora da lista (#11993): `Bolt.new`, `Pika.art`, `Manus.im`,
 * `Notion.so`, `deepmind.google`. O padrão antigo (`x.yy` qualquer) volta como
 * fallback, mas só com sufixo ASCII minúsculo inteiro até a fronteira de palavra
 * (`ok.então` não casa: `ã` é letra e corta o sufixo) e que não seja palavra
 * portuguesa comum (`funciona.depois`, `isso.de novo` seguem sendo falta de
 * espaço, #11974).
 */
const BARE_DOMAIN = /[A-Za-z0-9-]\.([a-z]{2,})(?![\p{L}\p{N}])/gu;
/**
 * Palavras portuguesas só-ASCII que podem vir coladas depois de um ponto. Sem
 * `so` (`só` sem acento): colide com `Notion.so`, e a grafia sem acento já é erro.
 * Demonstrativos e verbos comuns também são prosa após ponto (#12002).
 */
const PT_WORDS_AFTER_DOT = new Set(
  (
    "de do da dos das no na nos nas num numa em um uma uns umas se me te lhe " +
    "ao aos as os ou mas que por para pra pro com sem sob sobre entre ate apos " +
    "depois antes agora ainda assim logo pois porque quando onde como mais menos " +
    "bem mal sim nao ja tambem isso isto aquilo esse essa esses essas este esta estes estas " +
    "aquele aquela aqueles aquelas aqui ali la cada todo toda " +
    "todos todas tudo nada nem muito muita muitos muitas pouco outro outra outros " +
    "outras eu tu ele ela eles elas voce voces nosso nossa seu sua seus suas meu " +
    "minha foi era sao ser ter tem vai vao fazer faz pode podem deve devem vamos precisa precisam " +
    "hoje ontem amanha sempre nunca " +
    "talvez enfim alias inclusive entao veja vale olha confira leia saiba"
  ).split(" "),
);

function hasBareDomain(word: string): boolean {
  for (const m of word.matchAll(BARE_DOMAIN)) {
    if (!PT_WORDS_AFTER_DOT.has(m[1])) return true;
  }
  return false;
}
/** Ênfase/markup inline: negrito, itálico, tachado, tabela, título. */
const INLINE_MARKUP = /[*_~|#]/;

/**
 * Diferença de espaço DENTRO de URL ou de markup markdown (#11875): a Clarice
 * aplica "falta espaço depois da pontuação" a `openai.com` (→`openai. com`),
 * a caminho dentro de link, ou cola/descola o marcador de negrito, lista e
 * título (`** negrito**`, `-item`, `##Título`). Olha só a palavra que encosta
 * em cada ponto onde o espaço mudou, nas duas versões, pra que uma correção
 * real no mesmo trecho que um link não seja recusada à toa. No apply, recebe
 * o texto completo antes/depois da substituição (#11884), não só from/to.
 */
function touchesUrlOrMarkup(from: string, to: string): boolean {
  const f = whitespaceGaps(from);
  const t = whitespaceGaps(to);
  for (let k = 1; k < f.chars.length; k++) {
    if (f.gaps[k] === t.gaps[k]) continue;
    for (const v of [f, t]) {
      const { left, right, atLineStart } = tokenAround(v.chars, v.gaps, k);
      const word = left + right;
      if (URL_LIKE.test(word) || hasBareDomain(word) || INLINE_MARKUP.test(word)) return true;
      if (atLineStart && LINE_MARKER.test(word)) return true;
    }
  }
  return false;
}

/**
 * Diferença só de espaço que é ruído estrutural (#11798) e não correção
 * (#11867): `to` muda a quantidade de quebras de linha (parágrafo inserido ou
 * juntado), muda a quebra de lugar (#11876), a diferença fica só na borda das
 * linhas (começo/fim do trecho, indentação, espaço antes de `\n` que vira
 * hard break no markdown) ou cai dentro de URL/markup (#11875).
 *
 * Espaço inserido/removido NO MEIO da linha, em texto corrido, é correção
 * legítima e passa: `afim de`→`a fim de`, `Porque`→`Por que`, `se não`→`senão`,
 * `a cerca de`→`acerca de`, `texto,outro`→`texto, outro`, `a  b`→`a b`.
 */
function isStructuralWhitespaceChange(from: string, to: string): boolean {
  if (countChar(to, "\n") !== countChar(from, "\n")) return true;
  if (linesShifted(from, to)) return true;
  if (trimLines(from) === trimLines(to)) return true;
  // Borda/indentação/hard break continuam estruturais mesmo quando há
  // também uma correção legítima no meio da linha (#11884).
  const f = whitespaceGaps(from);
  const t = whitespaceGaps(to);
  for (let k = 0; k < f.gaps.length; k++) {
    if (f.gaps[k] === t.gaps[k]) continue;
    if (k === 0 || k === f.chars.length ||
        f.gaps[k].includes("\n") || t.gaps[k].includes("\n")) return true;
  }
  return touchesUrlOrMarkup(from, to);
}

/**
 * Classifica uma sugestão como ruído (retorna o motivo) ou como candidata
 * legítima (retorna `null`). Não julga se a correção é boa — só recusa as
 * formas que corrompem o texto quando aplicadas mecanicamente.
 *
 * `text` opcional fornece o contexto atual de todas as ocorrências (#11884).
 * `from === to` não é ruído aqui (é no-op, os chamadores já tratam).
 */
export function classifyClariceNoise(from: string, to: string, text?: string): ClariceNoiseReason | null {
  if (from === to) return null;

  if (stripWhitespace(from) === stripWhitespace(to)) {
    // Mesmos caracteres visíveis: ruído só se a mudança for estrutural
    // (#11867 — antes toda diferença de espaço era recusada, inclusive
    // `afim de`→`a fim de`). Sem caractere visível novo, não há injeção de
    // código a checar abaixo.
    // O trecho pode começar no meio de URL/markup. Avaliar cada ocorrência
    // no texto atual preserva esse contexto, inclusive após applies anteriores.
    if (text !== undefined && from.length > 0) {
      let pos = text.indexOf(from);
      if (pos !== -1) {
        while (pos !== -1) {
          const candidate = text.slice(0, pos) + to + text.slice(pos + from.length);
          if (isStructuralWhitespaceChange(text, candidate)) return "whitespace_only";
          pos = text.indexOf(from, pos + from.length);
        }
        return null;
      }
    }
    return isStructuralWhitespaceChange(from, to) ? "whitespace_only" : null;
  }

  if (countChar(to, "\n") > countChar(from, "\n")) return "structural_injection";

  for (const ch of CODE_CHARS) {
    if (countChar(to, ch) > countChar(from, ch)) return "structural_injection";
  }

  return null;
}

/**
 * Mudança de SENTIDO que a Clarice às vezes sugere como "correção" (#13052,
 * pacote semanal 26w46): troca de identificador de produto/modelo ("Gemini 4
 * Carbon" → "1.5 Flash-8B", alucinação que adultera um fato) e comparativo
 * virando superlativo ("foi pior" → "foi o pior", claim de ineditismo).
 */
export type ClariceMeaningReason = "identifier_swap" | "degree_change";

/** Remoção de marcação markdown (#15859). */
export type ClariceMarkupReason = "markup_removal";

/**
 * Remoção de marcação markdown (#15859): o `**` das seções `d{N}-cards` do
 * `03-social.md` é o trecho destacado de cada card do carrossel (#12094); a
 * Clarice sugere "Remover formatação em negrito" (`"**"` → `""`) e aplicar
 * quebra o card. Recusa quando a única mudança é `to` ter menos marcadores de negrito (`**`,
 * `__`) ou tachado (`~~`) que `from`. Aplica a qualquer seção: texto final
 * da edição não depende de a Clarice tirar markup.
 */
export function classifyClariceMarkupRemoval(from: string, to: string): ClariceMarkupReason | null {
  const markers = ["**", "__", "~~"];
  if (!markers.some((m) => from.split(m).length > to.split(m).length)) return null;
  // Sugestão mista (#15859): se o texto muda além da marcação (`**afim** de`
  // → `a fim de`), a correção real não se perde; só descarta quando tirar os
  // marcadores é a mudança inteira.
  const strip = (x: string) => markers.reduce((acc, m) => acc.split(m).join(""), x);
  return strip(from) === strip(to) ? "markup_removal" : null;
}

const MARKUP_MARKERS = ["**", "__", "~~"];

/** Texto sem marcadores + posição (no texto sem marcadores) de cada marcador. */
function splitMarkers(s: string): { plain: string; marks: Array<{ pos: number; marker: string }> } {
  const marks: Array<{ pos: number; marker: string }> = [];
  let plain = "";
  for (let i = 0; i < s.length; ) {
    const marker = MARKUP_MARKERS.find((m) => s.startsWith(m, i));
    if (marker) {
      marks.push({ pos: plain.length, marker });
      i += marker.length;
    } else {
      plain += s[i];
      i++;
    }
  }
  return { plain, marks };
}

export type ClariceMarkupRestore =
  | { kind: "unchanged" }
  | { kind: "restored"; to: string }
  | { kind: "ambiguous" };

/**
 * Sugestão mista (#15881): a Clarice corrige o texto E tira marcadores de
 * negrito/tachado (`**afim** de` → `a fim de`). Aplicada como veio, apaga o `**`
 * do trecho destacado (card do carrossel, #12094). Aqui os marcadores de `from`
 * são recolocados em `to` quando o mapeamento é sem ambiguidade: o marcador cai
 * no prefixo ou no sufixo que `from` e `to` compartilham (sem marcadores), e é
 * deslocado pelo delta de tamanho no sufixo. Marcador dentro do trecho que a
 * correção reescreveu é ambíguo (`ambiguous`): quem chama descarta a sugestão
 * para revisão manual. `unchanged` = a sugestão não perde marcador (inclui a
 * remoção pura, que é de `classifyClariceMarkupRemoval`).
 */
export function restoreClariceMarkup(from: string, to: string): ClariceMarkupRestore {
  const removes = MARKUP_MARKERS.some((m) => from.split(m).length > to.split(m).length);
  if (!removes) return { kind: "unchanged" };
  const f = splitMarkers(from);
  const t = splitMarkers(to);
  if (f.plain === t.plain) return { kind: "unchanged" };
  const max = Math.min(f.plain.length, t.plain.length);
  let prefix = 0;
  while (prefix < max && f.plain[prefix] === t.plain[prefix]) prefix++;
  let suffix = 0;
  while (suffix < max - prefix && f.plain[f.plain.length - 1 - suffix] === t.plain[t.plain.length - 1 - suffix]) suffix++;
  const delta = t.plain.length - f.plain.length;
  const placed: Array<{ pos: number; marker: string }> = [];
  for (const m of f.marks) {
    if (m.pos <= prefix) placed.push({ pos: m.pos, marker: m.marker });
    else if (m.pos >= f.plain.length - suffix) placed.push({ pos: m.pos + delta, marker: m.marker });
    else return { kind: "ambiguous" };
  }
  // Marcador de abertura e fechamento do mesmo trecho não podem se cruzar.
  for (let i = 1; i < placed.length; i++) if (placed[i].pos < placed[i - 1].pos) return { kind: "ambiguous" };
  let out = "";
  let at = 0;
  for (const p of placed) {
    out += t.plain.slice(at, p.pos) + p.marker;
    at = p.pos;
  }
  out += t.plain.slice(at);
  return { kind: "restored", to: out };
}

export interface FilteredClariceSuggestions<T> {
  kept: T[];
  dropped: Array<{
    suggestion: T;
    reason:
      | ClariceNoiseReason
      | ClariceMeaningReason
      | ClariceMarkupReason
      | "markup_removal_ambiguous"
      | "hashtag_accent"
      | "invalid_shape"
      | "fact_check_protected";
  }>;
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const TOKEN = /[\p{L}\p{N}][\p{L}\p{N}%.,'’-]*/gu;

/**
 * Qualificadores de versão de modelo/produto (#13052). Só contam com
 * maiúscula inicial: `pro` minúsculo é "para o", `max`/`mini` aparecem em
 * texto corrido.
 */
const MODEL_QUALIFIERS = new Set([
  "flash", "pro", "ultra", "mini", "nano", "turbo", "max", "plus", "lite", "omni",
  "opus", "sonnet", "haiku", "carbon", "preview", "experimental", "instant", "thinking",
]);

function stripAccents(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "");
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

/** Tokens de palavra, sem a pontuação final (`Carbon,` → `Carbon`). */
function wordTokens(s: string): string[] {
  return [...s.matchAll(TOKEN)].map((m) => m[0].replace(/[.,'’-]+$/u, "")).filter(Boolean);
}

/** Dígitos do token, sem separador (`1.000` e `1000` têm o mesmo conteúdo numérico). */
function digitsOf(tok: string): string {
  return tok.replace(/\D/g, "");
}

/** Token que identifica produto/modelo ou carrega número: `4`, `1.5`, `Flash-8B`, `GPT`, `Pro`. */
function isIdentifierToken(tok: string): boolean {
  if (/\p{N}/u.test(tok)) return true;
  if (hasInnerCapital(tok)) return true;
  return /^\p{Lu}/u.test(tok) && MODEL_QUALIFIERS.has(tok.toLowerCase());
}

/**
 * `added` é só correção de grafia de algum token que saiu (`Antropic` →
 * `Anthropic`, `GPT4` → `GPT-4`, `1000` → `1.000`)? Número tem de manter os
 * mesmos dígitos: `30%` → `40%` está a 1 de distância e é fato trocado.
 */
function isSpellingVariant(added: string, removed: string[]): boolean {
  const a = stripAccents(added).toLowerCase();
  return removed.some((r) => {
    if (digitsOf(r) !== digitsOf(added)) return false;
    const b = stripAccents(r).toLowerCase();
    return editDistance(a, b) <= Math.max(1, Math.floor(Math.max(a.length, b.length) / 4));
  });
}

/**
 * Artigo (ou contração) + pior/melhor/maior/menor/mais/menos: a forma do
 * superlativo relativo. Conta ocorrências; o filtro só recusa quando `to` tem
 * MAIS que `from` (comparativo → superlativo).
 */
const SUPERLATIVE =
  /(?<![\p{L}\p{N}])(?:o|a|os|as|à|às|do|da|dos|das|no|na|nos|nas|ao|aos|pelo|pela|pelos|pelas)\s+(?:pior|piores|melhor|melhores|maior|maiores|menor|menores|mais|menos)(?![\p{L}\p{N}])/giu;

/**
 * Locuções fixas com a forma "artigo/contração + menos/maior/mais" que não são
 * superlativo (#13079): `pelo menos`, `ao menos`, `a menos que`, `a maior
 * parte`, e `a mais`/`no mais` no fim de oração ("uma hora a mais", "no mais,
 * ..."). Saem do texto antes da contagem; "a mais rápida" segue contando.
 */
const FIXED_LOCUTIONS =
  /(?<![\p{L}\p{N}])(?:pelo\s+menos|ao\s+menos|a\s+menos\s+que|a\s+maior\s+parte|(?:a|no)\s+mais(?=\s*(?:[.,;:!?)]|$)))(?![\p{L}\p{N}])/giu;

function countSuperlatives(s: string): number {
  return [...s.replace(FIXED_LOCUTIONS, " ").matchAll(SUPERLATIVE)].length;
}

/**
 * `N mil` → dígitos (`3 mil` → `3000`, `1,5 mil` → `1500`), para `3 mil` →
 * `3.000` contar como o mesmo número (#13079). Só casa decimal de 1-2 casas,
 * a forma de quantidade aproximada; `milhão`/`milhões` não casam.
 */
function expandThousands(s: string): string {
  return s.replace(/(?<![\p{L}\p{N}.,])(\d+)(?:[.,](\d{1,2}))?\s+mil(?![\p{L}\p{N}])/gu, (_m, int: string, frac?: string) =>
    String(Number(int) * 1000 + Number((frac ?? "").padEnd(3, "0"))),
  );
}

/**
 * Classifica a sugestão como mudança de sentido (#13052) ou `null`.
 *
 *   - `identifier_swap`: `to` traz um token de identificador (número, sigla,
 *     maiúscula interna, qualificador de modelo como `Flash`/`Pro`) que não
 *     existia em `from` e que não é só a grafia corrigida de um token que saiu.
 *     Pega troca ("Gemini 4 Carbon" → "1.5 Flash-8B") e número inventado.
 *     Escrever número por extenso (`3` → `três`) passa: não entra token novo.
 *   - `degree_change`: `to` tem mais superlativos relativos (artigo + pior/
 *     melhor/maior/menor/mais/menos) que `from` ("foi pior" → "foi o pior").
 *     Concordância (`o pior` → `a pior`) e crase (`a maior` → `à maior`)
 *     mantêm a contagem e passam. Locuções fixas (`pelo menos`, `a menos
 *     que`, `a maior parte`, #13079) não contam como superlativo, e `N mil`
 *     vale o mesmo que `N.000`.
 */
export function classifyClariceMeaningChange(from: string, to: string): ClariceMeaningReason | null {
  if (from === to) return null;
  const fromTokens = wordTokens(expandThousands(from));
  const toTokens = wordTokens(expandThousands(to));
  const fromSet = new Set(fromTokens);
  const toSet = new Set(toTokens);
  const removed = fromTokens.filter((t) => !toSet.has(t));
  const addedIds = toTokens.filter((t) => !fromSet.has(t) && isIdentifierToken(t));
  if (addedIds.some((t) => !isSpellingVariant(t, removed))) return "identifier_swap";
  if (countSuperlatives(to) > countSuperlatives(from)) return "degree_change";
  return null;
}

/** Início de frase: nada antes, ou pontuação final de frase antes do espaço. */
function atSentenceStart(text: string, pos: number): boolean {
  const before = text.slice(0, pos).trimEnd();
  return before === "" || /[.!?:;"“(\n]$/.test(before);
}

/**
 * Palavras funcionais que abrem frase com maiúscula sem ser nome próprio
 * (#12399): artigo, preposição, pronome, conjunção e advérbio comuns. Só
 * consultada para token em início de frase; no meio da frase a maiúscula já
 * basta.
 */
const SENTENCE_OPENERS = new Set([
  "o", "os", "as", "um", "uma", "uns", "umas",
  "de", "do", "da", "dos", "das", "em", "no", "na", "nos", "nas", "ao", "aos", "à", "às",
  "para", "pra", "por", "pelo", "pela", "pelos", "pelas", "com", "sem", "sob", "sobre",
  "entre", "segundo", "conforme", "após", "até", "desde", "contra", "durante", "perante",
  "ele", "ela", "eles", "elas", "eu", "nós", "você", "vocês", "isso", "isto", "aquilo",
  "esse", "essa", "esses", "essas", "este", "esta", "estes", "estas", "aquele", "aquela",
  "seu", "sua", "seus", "suas", "nosso", "nossa", "meu", "minha", "cujo", "cuja",
  "e", "mas", "porém", "contudo", "entretanto", "todavia", "como", "quando", "se", "que",
  "enquanto", "embora", "porque", "pois", "ou", "nem", "logo", "assim", "portanto",
  "ainda", "já", "também", "além", "mesmo", "só", "apenas", "hoje", "ontem", "amanhã",
  "agora", "não", "sim", "mais", "menos", "muito", "muitos", "muitas", "pouco", "depois",
  "antes", "então", "aqui", "ali", "lá", "todo", "toda", "todos", "todas", "cada",
  "outro", "outra", "outros", "outras", "qual", "quais", "quem", "onde",
]);

/** Maiúscula interna ou sigla (`xAI`, `iPhone`, `OpenAI`, `GPT`): nome em qualquer posição. */
function hasInnerCapital(tok: string): boolean {
  return /\p{L}/u.test(tok[0] ?? "") && /^.\p{L}*\p{Lu}/u.test(tok) && /\p{L}{2,}/u.test(tok);
}

/** `tok` segue presente, com fronteira de palavra, em `text`? */
function containsWord(text: string, tok: string): boolean {
  for (let pos = text.indexOf(tok); pos !== -1; pos = text.indexOf(tok, pos + 1)) {
    if (WORD_CHAR.test(text[pos - 1] ?? "") || WORD_CHAR.test(text[pos + tok.length] ?? "")) continue;
    return true;
  }
  return false;
}

/**
 * A sugestão mexe no fato que o fact-check corrigiu (#12362)? Antes (#12329)
 * bastava `from` ser substring de qualquer `suggested_fix` aplicado, sem
 * fronteira de palavra: `{from: "a", to: "à"}` ou `{from: "empresa", to:
 * "empresas"}` caíam como `fact_check_protected` só porque "a" e "empresa"
 * aparecem dentro de uma frase corrigida em outra peça. Agora `from` só é
 * protegido quando:
 *   - contém o trecho corrigido inteiro; ou
 *   - aparece no trecho corrigido com fronteira de palavra E carrega um token
 *     factual — número (`40%`, `2026`) ou nome próprio — ou cobre pelo menos
 *     metade do trecho corrigido.
 *
 * Nome próprio (#12399): maiúscula interna/sigla (`xAI`, `iPhone`, `OpenAI`)
 * em qualquer posição; maiúscula inicial fora do início de frase; ou maiúscula
 * inicial em início de frase (o `suggested_fix` costuma começar pelo nome
 * corrigido, "Anthropic lançou...") quando o token não é palavra funcional
 * (`SENTENCE_OPENERS`) E a sugestão o altera (não segue igual em `to`). Essa
 * última condição segura o falso positivo de substantivo comum que abre frase
 * ("Empresas anunciaram" → "Empresas anunciaram ontem" segue aplicada).
 */
function touchesCorrectedFact(from: string, to: string, corrected: string): boolean {
  if (from.includes(corrected)) return true;
  const needsLeft = WORD_CHAR.test(from[0] ?? "");
  const needsRight = WORD_CHAR.test(from[from.length - 1] ?? "");
  for (let pos = corrected.indexOf(from); pos !== -1; pos = corrected.indexOf(from, pos + 1)) {
    const prev = corrected[pos - 1] ?? "";
    const next = corrected[pos + from.length] ?? "";
    if (needsLeft && WORD_CHAR.test(prev)) continue;
    if (needsRight && WORD_CHAR.test(next)) continue;
    if (from.trim().length * 2 >= corrected.trim().length) return true;
    for (const m of from.matchAll(TOKEN)) {
      const tok = m[0];
      if (/\p{N}/u.test(tok)) return true;
      if (hasInnerCapital(tok)) return true;
      if (!/^\p{Lu}/u.test(tok) || !/\p{L}{2,}/u.test(tok)) continue;
      const abs = pos + (m.index ?? 0);
      if (!atSentenceStart(corrected, abs)) return true;
      const word = tok.replace(/[%.,'’-]+$/u, "");
      if (!SENTENCE_OPENERS.has(word.toLowerCase()) && !containsWord(to, word)) return true;
    }
  }
  return false;
}

const HASHTAG = /#[\p{L}\p{M}\p{N}_]+/gu;
const HASHTAG_CHAR = /[\p{L}\p{M}\p{N}_]/u;

/**
 * Sugestão que só muda acento (ou cedilha) dentro de hashtag (#17635): as
 * hashtags do projeto saem sem acento. A Clarice costuma mandar `from` sem o
 * `#` (`InteligenciaArtificial`); aí vale `text`, o texto revisado: só é
 * hashtag se toda ocorrência inteira de `from` nele vier logo depois de `#`.
 * Sem `text` e sem `#` no trecho, não dá para saber: a sugestão passa.
 */
export function isHashtagAccentChange(from: string, to: string, text?: string): boolean {
  if (from === to || stripAccents(from) !== stripAccents(to)) return false;
  const unaccentTags = (s: string) => s.replace(HASHTAG, (tag) => stripAccents(tag));
  if (from.includes("#")) return unaccentTags(from) === unaccentTags(to);
  if (!text || !from || ![...from].every((c) => HASHTAG_CHAR.test(c))) return false;
  let found = false;
  for (let pos = text.indexOf(from); pos !== -1; pos = text.indexOf(from, pos + 1)) {
    const prev = text[pos - 1] ?? "";
    if (HASHTAG_CHAR.test(text[pos + from.length] ?? "")) continue;
    if (prev !== "#" && HASHTAG_CHAR.test(prev)) continue;
    if (prev !== "#") return false;
    found = true;
  }
  return found;
}

/**
 * Separa as sugestões legítimas do ruído (#11798, fluxos manuais). Os fluxos em
 * que o LLM aplica "todas as sugestões" à mão (post semanal, artigo especial,
 * stack, voto-tema, apoiadores) não passam por `clarice-apply.ts`; o CLI
 * `scripts/clarice-filter.ts` usa isto pra que eles recusem o mesmo ruído.
 * `protection` no Stage 4 retém mudanças factuais para revisão humana:
 * sugestão sobre o fato corrigido (número, nome próprio ou boa parte do trecho,
 * `touchesCorrectedFact`, #12362) e remoções de verbos condicionais. Em todo
 * fluxo, recusa também a mudança de sentido (`classifyClariceMeaningChange`,
 * #13052): identificador de produto/modelo trocado e comparativo virando
 * superlativo. Recusa ainda a remoção pura de marcação markdown (`**`/`__`/
 * `~~`, `classifyClariceMarkupRemoval`, #15859) e o acento em hashtag
 * (`isHashtagAccentChange`, #17635; `text` é o texto revisado).
 */
export function filterClariceSuggestions<T>(
  suggestions: T[],
  protection?: { correctedTexts: string[]; protectConditional: boolean },
  text?: string,
): FilteredClariceSuggestions<T> {
  const kept: T[] = [];
  const dropped: FilteredClariceSuggestions<T>["dropped"] = [];
  for (const s of suggestions) {
    const o = s as { from?: unknown; to?: unknown } | null;
    if (!o || typeof o !== "object" || typeof o.from !== "string" || typeof o.to !== "string") {
      dropped.push({ suggestion: s, reason: "invalid_shape" });
      continue;
    }
    // Stage 4: não deixar a revisão linguística desfazer a revisão factual.
    // from pode ser só uma palavra ("seria") dentro do trecho corrigido.
    const conditional = /\b(?:seria|seriam|teria|teriam|poderia|poderiam|deveria|deveriam|estaria|estariam)\b/gi;
    const removedConditional = (o.from.match(conditional) ?? []).some(
      (word) => !(o.to as string).toLowerCase().includes(word.toLowerCase()),
    );
    const protectedChange = protection && o.from !== o.to && o.from.trim() !== "" && (
      protection.correctedTexts.some((text) => touchesCorrectedFact(o.from as string, o.to as string, text)) ||
      (protection.protectConditional && removedConditional)
    );
    const reason = protectedChange
      ? "fact_check_protected"
      : classifyClariceNoise(o.from, o.to) ??
        classifyClariceMeaningChange(o.from, o.to) ??
        classifyClariceMarkupRemoval(o.from, o.to) ??
        (isHashtagAccentChange(o.from, o.to, text) ? "hashtag_accent" : null);
    if (reason) {
      dropped.push({ suggestion: s, reason });
      continue;
    }
    // Sugestão mista (#15881): recoloca os marcadores no `to`, ou descarta.
    const restore = restoreClariceMarkup(o.from, o.to);
    if (restore.kind === "ambiguous") dropped.push({ suggestion: s, reason: "markup_removal_ambiguous" });
    else if (restore.kind === "restored") kept.push({ ...s, to: restore.to } as T);
    else kept.push(s);
  }
  return { kept, dropped };
}
