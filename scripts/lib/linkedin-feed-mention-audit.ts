/**
 * scripts/lib/linkedin-feed-mention-audit.ts (#13261)
 *
 * Confere se a menção "@diar.ia.br" do post de feed do artigo semanal do
 * LinkedIn (`/diaria-linkedin-semanal`, Passo 9) virou menção de verdade à
 * página, e não texto puro.
 *
 * Por que existe: a #13049 resolveu a menção só como passo manual (o editor
 * apaga o "@diar.ia.br" colado e escolhe a página na lista de menções do
 * LinkedIn). O passo é fácil de pular e o texto entregue é idêntico com ou
 * sem a menção real; no ciclo de 16/11/2026 o post saiu com "@diar.ia.br" em
 * texto puro, que o LinkedIn auto-linkou para o site (`diar.ia.br`), não para
 * a página da empresa.
 *
 * Por que não pela API: o post de feed é o campo "Tell your network..." do
 * diálogo de publicação do artigo da newsletter, e artigo de newsletter não
 * tem endpoint de publicação na API do LinkedIn. O token pessoal só tem
 * `w_member_social` (`LINKEDIN_PERSONAL_SCOPES`), sem escopo de leitura de
 * post, então também não há GET do post depois de publicado. A conferência
 * lê o DOM pelo Claude in Chrome (snippet `FEED_MENTION_DOM_SNIPPET`), no
 * diálogo antes de agendar ou no post já publicado, e decide aqui.
 *
 * Módulo puro, sem I/O. CLI: `scripts/weekly-feed-post-mention-audit.ts`.
 */

/** Uma âncora lida do DOM: texto + origem/caminho (nunca a query, que o filtro do `javascript_tool` bloqueia). */
export interface FeedMentionAnchor {
  text: string;
  base?: string;
  href?: string;
}

/** Elemento que o editor do LinkedIn marca como menção (atributo/classe de menção). */
export interface FeedMentionEntity {
  text: string;
  urn?: string | null;
}

/**
 * #16099: de onde veio a leitura. `dialog` = diálogo de publicação ainda aberto (o editor pode estar no meio
 * da colagem: texto incompleto é "siga lendo"); `published` = permalink do post já publicado (leitura estável:
 * texto incompleto é divergência). Cada snippet grava a sua; leitura sem origem (arquivo antigo, JSON à mão)
 * vale `dialog`, o lado conservador (texto incompleto nunca aprova nem registra).
 */
export type FeedMentionOrigin = "dialog" | "published";

/** O que o snippet devolve: texto visível do campo + âncoras + elementos de menção + origem da leitura (#16099). */
export interface FeedMentionDom {
  text: string;
  anchors?: FeedMentionAnchor[];
  mentions?: FeedMentionEntity[];
  origin?: FeedMentionOrigin;
}

/** A página a mencionar (de `publishing.shorts.diaria_profiles.linkedin`). */
export interface FeedMentionTarget {
  /** Nome exato da página, ex. "diar.ia.br". */
  name: string;
  /** URN da organização, ex. "urn:li:organization:110742958" (null = desconhecido). */
  urn: string | null;
}

export type FeedMentionStatus =
  /** Texto revisado não pede menção: nada a conferir. */
  | "not-needed"
  /** Menção real (elemento de menção ou link para a página da empresa). */
  | "mention"
  /** "@diar.ia.br" continua digitado: o LinkedIn auto-linka para o site. */
  | "plain-text"
  /** O nome virou link para o site (ou encurtador), não para a página. */
  | "site-link"
  /** O nome da página sumiu do campo. */
  | "missing"
  /** Nome presente sem "@", mas sem sinal de menção no DOM: confirmar à vista. */
  | "unverified"
  /**
   * O campo lido não é o post de feed (#14421): o texto não contém o trecho
   * distintivo do texto revisado. Ex.: o corpo do artigo, que tem a âncora
   * para /company/ e daria "mention" falso.
   */
  | "wrong-field"
  /**
   * #16091: o campo lido É o post de feed (o texto é parecido com o revisado), mas o
   * texto publicado difere do `_internal/ln-feed-post.txt`. Caso 26w51: o post saiu com o
   * rascunho antigo e a conferência dizia `wrong-field`, que manda investigar o lugar errado.
   * `textDiff` traz os trechos que mudaram; `mentionStatus` o veredito da menção neste campo.
   */
  | "text-differs"
  /**
   * #16099: leitura do DIÁLOGO com o texto ainda incompleto (colagem em andamento): "siga lendo", sem avisar o
   * editor e sem encerrar o polling. Nunca `ok`. No post publicado esse caso é `text-differs`.
   */
  | "incomplete"
  /**
   * #17223: o diálogo está aberto e o editor do post veio sem texto. Nunca `ok`; o CLI conta as leituras
   * seguidas (`emptyReads`) e, a partir de `FEED_EMPTY_READS_WARN`, a mensagem vira aviso.
   */
  | "empty-field";

export interface FeedMentionAudit {
  ok: boolean;
  status: FeedMentionStatus;
  message: string;
  /** #16099: origem da leitura (`dialog` quando o DOM não disse). Gravada no JSON da conferência; a trava do `--record` lê. */
  origin?: FeedMentionOrigin;
  /** #16091: com `status: "text-differs"`, um trecho por linha: `revisado «…» | publicado «…»`. */
  textDiff?: string[];
  /** #16091: com `status: "text-differs"`, o veredito da menção lido no campo (o `status` que o campo teria sem a divergência). */
  mentionStatus?: FeedMentionStatus;
  /**
   * #14421: o campo tem o texto revisado inteiro (comprimento normalizado
   * ≥ `FEED_TEXT_COMPLETE_RATIO` do de `_internal/ln-feed-post.txt`)? É o
   * critério de "texto completo colado" do polling do Passo 9.
   */
  textComplete?: boolean;
  /** #17223: com `status: "empty-field"`, quantas leituras seguidas vieram vazias. */
  emptyReads?: number;
}

/** #17223: a partir de quantas leituras vazias seguidas o campo vazio deixa de ser espera e vira aviso. */
export const FEED_EMPTY_READS_WARN = 3;

/** #17223: leituras vazias separadas por mais que isso não contam como seguidas (outra sessão de conferência). */
export const FEED_EMPTY_READS_WINDOW_MS = 10 * 60_000;

/** Pure (#17223): mensagem do campo vazio conforme o número de leituras seguidas. */
export function emptyFieldMessage(reads: number): string {
  return reads < FEED_EMPTY_READS_WARN
    ? `o editor do post veio vazio com o diálogo aberto (leitura ${reads} de ${FEED_EMPTY_READS_WARN}): colar o texto ou seguir lendo.`
    : `AVISO: o editor do post veio vazio em ${reads} leituras seguidas com o diálogo aberto. Olhar o diálogo: ` +
        `com o texto na tela, a leitura pegou o campo errado, então não continuar esperando; avisar o editor e conferir a menção à vista.`;
}

/** Fração mínima do comprimento normalizado do texto revisado para o campo contar como "texto completo" (#14421). */
export const FEED_TEXT_COMPLETE_RATIO = 0.9;

/** Tamanho do trecho distintivo do texto revisado que o campo lido precisa conter (#14421). */
export const FEED_TEXT_EXCERPT_CHARS = 40;

/** Pure: minúsculas, sem "@", espaços colapsados. Com a menção escolhida, o innerText traz o nome sem "@". */
export function normalizeFeedText(s: string): string {
  return s.toLowerCase().replace(/@/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Pure: `normalizeFeedText` sem as ocorrências do nome da página (#14432).
 * O trecho distintivo e o campo lido passam pelos dois: assim o nome apagado
 * ("missing") ou trocado por link não tira o campo do post de feed.
 */
export function stripMentionName(s: string, name?: string): string {
  const n = normalizeFeedText(s);
  const nameLc = name ? normalizeFeedText(name) : "";
  return nameLc ? n.split(nameLc).join(" ").replace(/\s+/g, " ").trim() : n;
}

/** Pure: trecho distintivo do texto revisado: início da linha mais longa, normalizado (sem o nome da página, se dado). */
export function feedPostExcerpt(sourceText: string, name?: string): string {
  const lines = sourceText.split(/\r?\n/).map((l) => stripMentionName(l, name)).filter(Boolean);
  const longest = lines.reduce((a, b) => (b.length > a.length ? b : a), "");
  return longest.slice(0, FEED_TEXT_EXCERPT_CHARS);
}

/**
 * Pure: o campo lido tem o texto revisado inteiro (≥ 90% do comprimento normalizado)? #16099: o comprimento
 * é o do texto LIMPO do ruído de renderização (hashtag, URL, rótulo de expandir, nome da menção), o mesmo do diff:
 * assim "sem divergência" implica "completo" e o ruído não faz um texto igual parecer curto.
 */
export function feedPostTextComplete(sourceText: string, domText: string, name?: string): boolean {
  const len = (t: string) => normalizeFeedText(cleanFeedDiffText(t, name)).length;
  const src = len(sourceText);
  return src > 0 && len(domText) >= FEED_TEXT_COMPLETE_RATIO * src;
}

/** #16091: similaridade mínima (Dice sobre tokens, na ordem) para o campo lido contar como "o post, com texto diferente". */
export const FEED_TEXT_SIMILAR_DICE = 0.6;

/** #16091: teto de tokens do campo lido para calcular o diff (acima disso, é página inteira, não o post). */
const FEED_DIFF_MAX_TOKENS = 1500;

/** #16091: máximo de trechos listados em `textDiff`. */
export const FEED_TEXT_DIFF_MAX_HUNKS = 12;

type DiffOp = { op: "=" | "-" | "+"; a?: string; b?: string };

/** #16101: token que representa uma URL no texto limpo (a URL em si não é comparada, só a contagem). */
export const FEED_URL_TOKEN = "[link]";

const HASHTAG_WORD = "[\\p{L}\\p{N}_]+";

/**
 * #16101 item 3: "#" sozinho no fim da linha só junta com a palavra da linha seguinte quando é o "#" de uma
 * hashtag quebrada ("#\nIA"): o "#" abre a linha, vem depois de "hashtag" ou logo depois de outra hashtag.
 * "#" depois de palavra comum ("Fim do texto #\nPróximo") é "#" solto: some sozinho e a palavra seguinte fica.
 * Ambiguidade aceita: "texto #\nIA" (hashtag quebrada depois de palavra comum) cai no segundo caso.
 */
function hashtagJoinsNextLine(whole: string, offset: number, matched: string, prevHashEnd: number): boolean {
  if (/^hashtag/i.test(matched)) return true;
  const line = whole.slice(0, offset).split(/\r?\n/).pop() ?? "";
  if (line.trim() === "") return true;
  // logo depois de outra hashtag (só espaço/quebra entre as duas), mesmo que o "#" dela tenha ficado na linha de cima
  return prevHashEnd >= 0 && /^\s*$/.test(whole.slice(prevHashEnd, offset));
}

/**
 * #16101: UMA normalização, aplicada igual aos dois lados do diff (e ao comprimento do "texto completo").
 * Hashtag vira o token `#palavra` ("hashtag#IA", "#\nIA" e "#IA" são o mesmo token) e entra na comparação;
 * URL (http(s), www, lnkd.in) vira `[link]`: a contagem é comparada (link a mais ou a menos é divergência),
 * o endereço não, porque o LinkedIn encurta links (lnkd.in) e o endereço publicado não bate com o revisado.
 * A hashtag e a URL param em "…" e "..." (rótulo de expandir colado).
 */
function normalizeFeedRendering(s: string, name?: string): string {
  let prevHashEnd = -1;
  let t = s
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\b(?:https?:\/\/|www\.|lnkd\.in\/)(?:(?!\.{3})[^\s\u2026])+/gi, ` ${FEED_URL_TOKEN} `)
    .replace(
      new RegExp(`(?:\\bhashtag\\s*)?#(?:(${HASHTAG_WORD})|[ \\t]*\\r?\\n\\s*(${HASHTAG_WORD}))?`, "giu"),
      (m: string, same: string | undefined, next: string | undefined, offset: number, whole: string) => {
        const end = offset + m.length;
        if (same || (next && hashtagJoinsNextLine(whole, offset, m, prevHashEnd))) {
          prevHashEnd = end;
          return ` #${same ?? next} `;
        }
        return next ? `\n${next}` : " ";
      },
    );
  if (name) t = t.split(new RegExp(escapeRe(name), "gi")).join(" ");
  return stripExpandLabel(t);
}

/** Pure: o texto limpo do ruído de renderização (ver `normalizeFeedRendering`), com hashtag e URL como tokens. */
export function cleanFeedDiffText(s: string, name?: string): string {
  return normalizeFeedRendering(s, name);
}

/**
 * Rótulo do botão de expandir/recolher, SÓ no fim do texto inteiro. Com reticências, "…mais"/"...mais"/
 * "…more"/"...more"/"…ver mais"/"…see more" (pode ficar colado na última hashtag, e ainda com hashtags/links
 * depois dele, que ficam); sem elas, só a frase inteira do botão ("ver mais", "ver menos", "see more",
 * "see less"), como token separado. A palavra "mais" solta no fim de uma frase do editor nunca é apagada.
 * SUPOSIÇÃO declarada: o formato real do DOM do LinkedIn não foi capturado; a lista é a da issue.
 */
function stripExpandLabel(t: string): string {
  const end = t.replace(/\s+$/, "");
  const withEllipsis = new RegExp(
    `(?:…|\\.{3})[ \\t]*(?:ver mais|ver menos|see more|see less|mais|more)((?:\\s*(?:#${HASHTAG_WORD}|\\[link\\]))*)$`,
    "iu",
  );
  const bare = /(?:^|\s)(?:ver mais|ver menos|see more|see less)$/i;
  if (withEllipsis.test(end)) return end.replace(withEllipsis, " $1");
  return end.replace(bare, "");
}

const diffTokens = (s: string, name?: string): string[] => cleanFeedDiffText(s, name).replace(/@/g, "").split(/\s+/).filter(Boolean);

/**
 * Pure (#16091): diff por palavra (LCS, sem diferenciar maiúscula/minúscula nem "@") entre o
 * texto revisado e o lido do post. `similarity` é o Dice (2·LCS / (n+m)); `hunks` são os trechos
 * que mudaram, na forma `revisado «…» | publicado «…»`, com o caso original preservado.
 * Pontuação e marcadores de lista ("- ") contam: são justamente o que o rascunho antigo mudava.
 * `null` quando o campo lido tem tokens demais para ser o post.
 */
export function feedTextDiff(sourceText: string, domText: string, name?: string): { similarity: number; hunks: string[] } | null {
  const a = diffTokens(sourceText, name);
  const b = diffTokens(domText, name);
  if (!a.length || !b.length || b.length > FEED_DIFF_MAX_TOKENS || a.length > FEED_DIFF_MAX_TOKENS) return null;
  const ka = a.map((t) => t.toLowerCase());
  const kb = b.map((t) => t.toLowerCase());
  const w = b.length + 1;
  const t = new Uint16Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      t[i * w + j] = ka[i] === kb[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && ka[i] === kb[j]) { ops.push({ op: "=" }); i++; j++; }
    else if (j >= b.length || (i < a.length && t[(i + 1) * w + j] >= t[i * w + j + 1])) { ops.push({ op: "-", a: a[i++] }); }
    else { ops.push({ op: "+", b: b[j++] }); }
  }
  const lcs = t[0];
  const hunks: string[] = [];
  let del: string[] = [];
  let add: string[] = [];
  const flush = () => {
    if (del.length || add.length) hunks.push(`revisado «${del.join(" ") || "(nada)"}» | publicado «${add.join(" ") || "(nada)"}»`);
    del = [];
    add = [];
  };
  for (const o of ops) {
    if (o.op === "=") flush();
    else if (o.op === "-") del.push(o.a as string);
    else add.push(o.b as string);
  }
  flush();
  return { similarity: (2 * lcs) / (a.length + b.length), hunks };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** O texto revisado (`_internal/ln-feed-post.txt`) traz "@{name}"? Só então há menção a conferir. */
export function feedPostWantsMention(sourceText: string, name: string): boolean {
  return new RegExp(`@${escapeRe(name)}(?![\\p{L}\\p{N}_.-]*[\\p{L}\\p{N}_])`, "u").test(sourceText);
}

function hostOf(a: FeedMentionAnchor): { host: string; path: string } | null {
  const raw = a.base ?? a.href;
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return { host: u.hostname.toLowerCase().replace(/^www\./, ""), path: u.pathname };
  } catch {
    return null;
  }
}

function orgId(urn: string | null): string | null {
  const m = urn?.match(/^urn:li:organization:(\d+)$/);
  return m ? m[1] : null;
}

/**
 * Decide se a menção do post de feed é real. #16099: primeiro a TABELA DE DECISÃO do texto (origem da
 * leitura × campo reconhecido × texto completo × divergência), depois a menção. `ok: true` só com texto
 * completo e sem divergência.
 *
 * | # | origem    | campo                              | completo | divergência | status        | ok    |
 * |---|-----------|------------------------------------|----------|-------------|---------------|-------|
 * | 0 | qualquer  | texto revisado sem "@nome"         | n/a      | n/a         | not-needed    | true  |
 * | 0b| dialog    | campo sem texto (#17223)           | n/a      | n/a         | empty-field   | false |
 * | 1 | qualquer  | não é o post (sem trecho e Dice<0,6, ou grande demais) | n/a | n/a | wrong-field   | false |
 * | 2 | dialog    | é o post                           | não      | qualquer    | incomplete    | false |
 * | 3 | dialog    | é o post                           | sim      | sim         | text-differs  | false |
 * | 4 | dialog    | é o post                           | sim      | não         | veredito da menção (mention = true) |
 * | 5 | published | é o post                           | não      | sim         | text-differs  | false |
 * | 6 | published | é o post                           | sim      | sim         | text-differs  | false |
 * | 7 | published | é o post                           | sim      | não         | veredito da menção (mention = true) |
 *
 * "É o post" = o trecho distintivo está no campo (sem corte de similaridade: qualquer divergência vira
 * `text-differs`) OU, sem o trecho, o diff tem Dice ≥ `FEED_TEXT_SIMILAR_DICE`. "Sem divergência" = diff
 * vazio, e diff vazio implica completo (o comprimento é medido no texto limpo), então `incomplete` e a
 * divergência não se sobrepõem a um `ok: true`. Veredito da menção (linhas 4 e 7): texto puro com "@",
 * link para o site, âncora/elemento de menção, nome ausente, nome sem sinal.
 */
export function auditFeedPostMention(input: {
  sourceText: string;
  dom: FeedMentionDom;
  target: FeedMentionTarget;
}): FeedMentionAudit {
  const origin: FeedMentionOrigin = input.dom.origin === "published" ? "published" : "dialog";
  const r = auditFeedPostMentionCore(input, origin);
  return { ...r, origin };
}

function auditFeedPostMentionCore(
  input: { sourceText: string; dom: FeedMentionDom; target: FeedMentionTarget },
  origin: FeedMentionOrigin,
): FeedMentionAudit {
  const { sourceText, dom, target } = input;
  const name = target.name;
  // Limitação deliberada (#16093, nota): texto revisado sem "@{name}" sai `not-needed` antes de qualquer
  // comparação; a divergência de texto só é detectada quando o texto pede menção (mudar isso alteraria o `ok` de `not-needed`).
  if (!feedPostWantsMention(sourceText, name)) {
    return { ok: true, status: "not-needed", message: `o texto revisado não tem "@${name}": nada a conferir.` };
  }
  const text = dom.text ?? "";
  if (origin === "dialog" && !text.trim()) {
    return { ok: false, status: "empty-field", textComplete: false, emptyReads: 1, message: emptyFieldMessage(1) };
  }
  // #14421/#14432: qualquer veredito só vale se o campo lido é o post de feed.
  // Sem isso, o corpo do artigo (que tem a âncora para /company/) aprovava, e
  // outro campo do diálogo saía "missing"/"plain-text" e mandava e-mail falso.
  const excerpt = feedPostExcerpt(sourceText, name);
  const lengthComplete = feedPostTextComplete(sourceText, text, name);
  let textComplete = lengthComplete;
  if (excerpt) {
    const excerptPresent = stripMentionName(text, name).includes(excerpt);
    // Texto revisado sem palavra a comparar (só hashtag/URL): sem diff, vale só o trecho distintivo.
    const diff = diffTokens(sourceText, name).length ? feedTextDiff(sourceText, text, name) : { similarity: 1, hunks: [] as string[] };
    // Campo grande demais (página inteira, corpo do artigo) nunca é o post: o diff não é calculado.
    const isPost = !!diff && (excerptPresent || diff.similarity >= FEED_TEXT_SIMILAR_DICE);
    if (!isPost) {
      return {
        ok: false,
        status: "wrong-field",
        textComplete,
        message:
          `o campo lido não tem o texto do post de feed (trecho "${excerpt}" de _internal/ln-feed-post.txt ausente ou campo grande demais): ` +
          `não é o diálogo do post. Abrir o diálogo do Next com o texto colado e ler de novo.`,
      };
    }
    const hunks = (diff as NonNullable<typeof diff>).hunks;
    // Sem divergência é completo por construção (diff vazio = mesmos tokens limpos).
    textComplete = hunks.length === 0 ? true : lengthComplete;
    if (hunks.length > 0) {
      if (origin === "dialog" && !textComplete) {
        return {
          ok: false,
          status: "incomplete",
          textComplete: false,
          message:
            `texto do diálogo ainda incompleto (colagem em andamento): siga lendo, sem avisar o editor. ` +
            `Só com o texto completo (≥ ${Math.round(FEED_TEXT_COMPLETE_RATIO * 100)}% do revisado) a divergência vira text-differs.`,
        };
      }
      const mention = mentionVerdict(input);
      const shown = hunks.slice(0, FEED_TEXT_DIFF_MAX_HUNKS);
      const more = hunks.length - shown.length;
      return {
        ok: false,
        status: "text-differs",
        textComplete,
        textDiff: more > 0 ? [...shown, `(+${more} trechos)`] : shown,
        mentionStatus: mention.status,
        message:
          `texto publicado difere do revisado (_internal/ln-feed-post.txt), ${hunks.length} trecho(s), similaridade ${(diff as NonNullable<typeof diff>).similarity.toFixed(2)}` +
          `${textComplete ? "" : ", texto MAIS CURTO que o revisado (leitura incompleta)"}: ` +
          `${shown.join("; ")}${more > 0 ? `; (+${more} trechos)` : ""}. ` +
          `O campo é o post (não é leitura do lugar errado). Menção neste texto: ${mention.status} (${mention.message}) ` +
          `Corrigir o texto do post (Editar post, colar o ln-feed-post.txt) ou aceitar a divergência: artigo publicado direto, ` +
          `--record --published-direct; artigo agendado, --record --accept-text-differs.`,
      };
    }
  }
  return { ...mentionVerdict(input), textComplete };
}

/** O veredito da menção no campo, já reconhecido como o post (a parte do #13261, sem a comparação de texto). */
function mentionVerdict(input: { sourceText: string; dom: FeedMentionDom; target: FeedMentionTarget }): FeedMentionAudit {
  const { dom, target } = input;
  const name = target.name;
  const text = dom.text ?? "";
  if (feedPostWantsMention(text, name)) {
    return {
      ok: false,
      status: "plain-text",
      message:
        `"@${name}" ficou digitado em texto puro: o LinkedIn vai linkar para o site, não para a página. ` +
        `Apagar "@${name}", digitar "@${name.split(".")[0]}" e escolher a página ${name} na lista de menções.`,
    };
  }

  const nameLc = name.toLowerCase();
  const anchorsWithName = (dom.anchors ?? []).filter((a) => (a.text ?? "").toLowerCase().includes(nameLc));
  const id = orgId(target.urn);
  const siteHosts = new Set([nameLc, "lnkd.in"]);
  for (const a of anchorsWithName) {
    const h = hostOf(a);
    if (h && siteHosts.has(h.host)) {
      return {
        ok: false,
        status: "site-link",
        message:
          `"${name}" virou link para ${h.host}, não para a página da empresa. ` +
          `Apagar e escolher a página ${name} na lista de menções do LinkedIn.`,
      };
    }
  }

  const companyLink = anchorsWithName.some((a) => {
    const h = hostOf(a);
    return !!h && h.host.endsWith("linkedin.com") && h.path.startsWith("/company/");
  });
  const entity = (dom.mentions ?? []).some((m) => {
    if (id && m.urn && m.urn.includes(id)) return true;
    return (m.text ?? "").toLowerCase().includes(nameLc);
  });
  if (companyLink || entity) {
    return { ok: true, status: "mention", message: `menção à página ${name} confirmada no DOM.` };
  }

  if (!text.toLowerCase().includes(nameLc)) {
    return {
      ok: false,
      status: "missing",
      message: `"${name}" não aparece no post: a menção foi apagada sem ser escolhida na lista. Digitar "@${name.split(".")[0]}" e escolher a página.`,
    };
  }
  return {
    ok: false,
    status: "unverified",
    message:
      `"${name}" aparece sem "@", mas o DOM não mostra menção nem link para a página. ` +
      `Pedir ao editor que confirme à vista (a menção fica destacada e abre a página da empresa) antes de agendar.`,
  };
}

/**
 * Snippet para o `javascript_tool` do Claude in Chrome. Lê o campo do post
 * de feed dentro do diálogo aberto: o `.ql-editor`; sem ele, o
 * `contenteditable` com texto (#17223: o ÚLTIMO editável do diálogo pode ser um
 * campo auxiliar vazio). Sem diálogo
 * devolve `{error: "dialogo do post nao aberto"}` (#14421): o antigo fallback
 * para o primeiro `contenteditable` da página lia o corpo do artigo, que tem
 * a âncora para /company/, e aprovava a menção sem o post existir. Tanto o
 * diálogo do Next quanto o "Editar post" do post publicado são `role=dialog`. Devolve só origem+caminho
 * das âncoras (a query string volta `[BLOCKED]`, #10386).
 */
export const FEED_MENTION_DOM_SNIPPET = `(() => {
  const quill = [...document.querySelectorAll('[role="dialog"] .ql-editor')];
  const inDialog = quill.length ? quill : [...document.querySelectorAll('[role="dialog"] [contenteditable="true"]')];
  if (!inDialog.length) return JSON.stringify({ error: "dialogo do post nao aberto" });
  const filled = inDialog.filter((e) => (e.innerText || "").trim());
  const box = filled.length ? filled[filled.length - 1] : inDialog[inDialog.length - 1];
  const base = (h) => { try { const u = new URL(h, location.href); return u.origin + u.pathname; } catch { return null; } };
  return JSON.stringify({
    origin: "dialog",
    text: box.innerText,
    anchors: [...box.querySelectorAll("a")].map((a) => ({ text: a.textContent, base: base(a.getAttribute("href") || "") })),
    mentions: [...box.querySelectorAll('[data-entity-urn], [data-mention], .ql-mention, [class*="mention"]')].map((e) => ({
      text: e.textContent,
      urn: e.getAttribute("data-entity-urn") || e.getAttribute("data-mention") || null,
    })),
  });
})()`;

/** Teto de crescimento do contêiner ao subir à procura do nome: 1,3× o texto revisado normalizado. */
export const PUBLISHED_POST_MAX_GROWTH = 1.3;

/** #16094: faixa de tamanho (× o texto revisado normalizado) do contêiner achado sem o trecho exato. */
export const PUBLISHED_POST_FALLBACK_MIN_LEN = 0.5;
export const PUBLISHED_POST_FALLBACK_MAX_LEN = 1.6;
/** #16094: fração mínima das palavras (únicas) do texto revisado que o contêiner precisa conter. */
export const PUBLISHED_POST_FALLBACK_TOKEN_SHARE = 0.6;

/** Pure (#16094): palavras únicas, normalizadas, do texto revisado (limpo do ruído do diff; só as com 3+ letras) para o fallback do snippet. */
export function sourceTokens(sourceText: string): string[] {
  const n = normalizeFeedText(cleanFeedDiffText(sourceText).replace(/#[\p{L}\p{N}_]+/gu, " ").split(FEED_URL_TOKEN).join(" ")).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return [...new Set(n.split(" ").filter((t) => t.length >= 3))];
}

/**
 * #14621: snippet para o `javascript_tool` na página do post JÁ PUBLICADO
 * (permalink `/feed/update/...`), em modo leitura. Substitui, na task desktop
 * de conferência pós-publicação, o diálogo "Editar post": abrir o menu do
 * post exige a ferramenta `computer`, que pede permissão e travou a run de
 * 30/11 (26w48) sem ninguém para aprovar.
 *
 * Gerado por ciclo: leva embutido o trecho distintivo do texto revisado
 * (`feedPostExcerpt`) e acha o elemento MAIS INTERNO cujo texto normalizado
 * contém esse trecho. Quando o texto pede menção e o nome não está nele,
 * sobe pelos pais só enquanto o texto ficar até `PUBLISHED_POST_MAX_GROWTH`
 * vezes o do texto revisado (re-review da #14621): com o nome apagado do
 * post, subir sem limite chegava ao card com comentários ou ao `main`, cuja
 * menção de OUTRO elemento aprovava. Fora do limite, devolve o contêiner sem
 * o nome, e o auditor dá `missing`. Esse é o contêiner do texto do post;
 * dali devolve `{text, anchors, mentions}`,
 * o mesmo formato do snippet do diálogo, que o `--dom-json` julga com
 * `auditFeedPostMention` (com a proteção `wrong-field`). Assim a menção de
 * OUTRO post (os verticais diários também levam "Siga a diar.ia.br") nunca
 * aprova este: o contêiner escolhido tem que ter o texto deste post.
 * Sem contêiner, devolve `{error: "post nao encontrado na pagina"}`.
 */
export function buildPublishedPostSnippet(sourceText: string, target: FeedMentionTarget): string {
  const excerpt = feedPostExcerpt(sourceText, target.name);
  const name = normalizeFeedText(target.name);
  const wantName = feedPostWantsMention(sourceText, target.name);
  return `(() => {
  const ex = ${JSON.stringify(excerpt)};
  const name = ${JSON.stringify(name)};
  const wantName = ${JSON.stringify(wantName)};
  const srcLen = ${JSON.stringify(normalizeFeedText(sourceText).length)};
  const norm = (s) => String(s || "").toLowerCase().replace(/@/g, "").replace(/\\s+/g, " ").trim();
  const strip = (s) => norm(s).split(name).join(" ").replace(/\\s+/g, " ").trim();
  if (!ex) return JSON.stringify({ error: "texto revisado vazio" });
  const all = [...document.querySelectorAll("body *")];
  const hits = all.filter((e) => strip(e.innerText || "").includes(ex));
  let inner = hits.filter((e) => !hits.some((o) => o !== e && e.contains(o)));
  if (!inner.length) {
    // #16094: post publicado com texto DIFERENTE do revisado (caso 26w51): o trecho exato nao existe na pagina.
    // Acha o contentor mais interno com tamanho de post e a maioria das palavras do revisado; quem julga a
    // divergencia e o auditor (--dom-json), nao este snippet.
    const toks = ${JSON.stringify(sourceTokens(sourceText))};
    const minLen = Math.floor(srcLen * ${PUBLISHED_POST_FALLBACK_MIN_LEN});
    const maxFb = Math.ceil(srcLen * ${PUBLISHED_POST_FALLBACK_MAX_LEN});
    const near = all.filter((e) => {
      const n = norm(e.innerText || "");
      if (n.length < minLen || n.length > maxFb) return false;
      const have = new Set(n.replace(/[^\\p{L}\\p{N}]+/gu, " ").split(" "));
      return toks.filter((t) => have.has(t)).length >= toks.length * ${PUBLISHED_POST_FALLBACK_TOKEN_SHARE};
    });
    inner = near.filter((e) => !near.some((o) => o !== e && e.contains(o)));
  }
  if (!inner.length) return JSON.stringify({ error: "post nao encontrado na pagina" });
  let box = inner[0];
  const maxLen = Math.ceil(srcLen * ${PUBLISHED_POST_MAX_GROWTH});
  while (wantName && !norm(box.innerText).includes(name)) {
    const up = box.parentElement;
    if (!up || norm(up.innerText).length > maxLen) break;
    box = up;
  }
  const base = (h) => { try { const u = new URL(h, location.href); return u.origin + u.pathname; } catch { return null; } };
  return JSON.stringify({
    origin: "published",
    text: box.innerText,
    anchors: [...box.querySelectorAll("a")].map((a) => ({ text: a.textContent, base: base(a.getAttribute("href") || "") })),
    mentions: [...box.querySelectorAll('[data-entity-urn], [data-mention], [class*="mention"]')].map((e) => ({
      text: e.textContent,
      urn: e.getAttribute("data-entity-urn") || e.getAttribute("data-mention") || null,
    })),
    containers: inner.length,
  });
})()`;
}
