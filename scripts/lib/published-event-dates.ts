/**
 * published-event-dates.ts (#16404)
 *
 * Miolo puro do check diário das páginas de evento e de venda: acha data de
 * evento VISÍVEL ao leitor que já passou (casos que motivaram: o quiz e as
 * páginas de confirmação ainda convidando para a aula de 17/12).
 *
 * "Visível" = título, descrições de compartilhamento, texto do corpo e textos
 * escritos dentro de `<script>` inline (o quiz monta o convite em JS). Ficam de
 * fora comentários, CSS, JSON-LD e atributos.
 *
 * Toda data visível conta como data de evento; data histórica ou escondida por
 * script entra em `EVENT_DATE_EXCEPTIONS`, com motivo.
 */

/** Pastas de `workers/site/public` varridas. O acervo (`/p/*`) fica de fora. */
export const EVENT_PAGE_DIRS = ["evento", "produto", "quiz"] as const;

const MONTHS = [
  "janeiro", "fevereiro", "março", "abril", "maio", "junho",
  "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
];

export interface DateMention {
  /** Data resolvida, `AAAA-MM-DD`. */
  date: string;
  /** Bloco de texto onde a data aparece (é contra ele que a exceção casa). */
  context: string;
}

export interface EventDateException {
  /** Caminho da página, sem barra final; vale também para as subpáginas. */
  page: string;
  /** Data histórica: o bloco de texto casa com este trecho. */
  trecho?: RegExp;
  /**
   * Conteúdo que um script tira da tela depois de `apos`: os elementos com este
   * atributo (ou, sem atributo, as datas listadas em `datas`) deixam de ser
   * cobrados. `requer` confere que o mecanismo ainda está no ar, com a mesma
   * data: se ele mudar, a exceção para de valer.
   */
  escondido?: {
    apos: string;
    requer: { path: string; padrao: RegExp };
    atributo?: string;
    datas?: readonly string[];
  };
  motivo: string;
}

export const EVENT_DATE_EXCEPTIONS: readonly EventDateException[] = [
  {
    page: "/evento/agente-ia",
    trecho: /de 13 de outubro, feitos/,
    motivo: "legenda data os posts de exemplo, não anuncia evento",
  },
  {
    page: "/evento/agente-ia",
    trecho: /Segunda, 19\/10: \d+ e-mails/,
    motivo: "tela de exemplo do que o agente entrega",
  },
  {
    page: "/produto/conteudo-autentico",
    trecho: /diar\.ia\.br em 13 de outubro/,
    motivo: "legenda data os posts de exemplo, não anuncia evento",
  },
  {
    page: "/evento/delegueclaude",
    trecho: /Posts da diar\.ia\.br de 03 e 04\/12\/2026/,
    motivo: "legenda data os posts de exemplo, não anuncia evento",
  },
  {
    page: "/produto/delegueclaude",
    escondido: {
      apos: "2026-12-21",
      atributo: "data-bonus",
      requer: { path: "/produto/delegueclaude/script.js", padrao: /BONUS_ATE = Date\.parse\("2026-12-21/ },
    },
    motivo: "script.js remove os blocos [data-bonus] depois de BONUS_ATE",
  },
  {
    page: "/quiz/nivel-ia",
    escondido: {
      apos: "2027-01-14",
      datas: ["2027-01-14"],
      requer: { path: "/quiz/nivel-ia", padrao: /AULA_FIM = Date\.parse\("2027-01-14/ },
    },
    motivo: "o resultado do quiz troca o convite da aula pela turma depois de AULA_FIM",
  },
];

export function todayBrt(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(now);
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&ccedil;/g, "ç")
    .replace(/&amp;/g, "&");
}

const BLOCK_TAG_RE = /<\/?(?:p|div|li|ul|ol|h[1-6]|br|tr|td|th|table|section|header|footer|nav|article|figure|figcaption|details|summary|title|label|option|button|blockquote)\b[^>]*>/gi;

function textBlocks(markup: string): string[] {
  return markup
    .replace(BLOCK_TAG_RE, "\n")
    .replace(/<[^>]*>/g, "")
    .split("\n");
}

/** Blocos de texto que o leitor vê na página. */
export function visibleTextBlocks(html: string): string[] {
  const noComments = html.replace(/<!--[\s\S]*?-->/g, "");
  const scripts: string[] = [];
  const body = noComments
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (_m, attrs: string, code: string) => {
      if (!/ld\+json/i.test(attrs)) scripts.push(code);
      return "";
    });

  const metas = [...body.matchAll(/<meta\b[^>]*>/gi)]
    .map((m) => m[0])
    .filter((tag) => /(?:name|property)\s*=\s*["'](?:description|og:title|og:description|twitter:title|twitter:description)["']/i.test(tag))
    .map((tag) => tag.match(/\scontent\s*=\s*(["'])([\s\S]*?)\1/i)?.[2] ?? "");

  const scriptText = scripts.flatMap((code) =>
    textBlocks(
      code
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/([;{}),])\s*\/\/.*$/gm, "$1"),
    ),
  );

  return [...metas, ...textBlocks(body), ...scriptText]
    .map((b) => decodeEntities(b).replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

const ABBREVIATIONS = MONTHS.map((m) => m.slice(0, 3));

/** `dd/mm` exige mês com 2 dígitos (`1/5` é contador de carrossel, `4/8` é
 * placar), salvo depois de "até", "em", "dia", "entre" ou "e". */
const NUMERIC_RE = /(?<![\d/.,-])(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?![\d/])/g;
/** Mês por extenso ou abreviado ("17 de outubro", "17 out.", "17/out/26"). */
const WRITTEN_RE = new RegExp(
  `(?<![\\d/])(\\d{1,2})[ºo]?(?: de |/| )(${[...MONTHS, ...ABBREVIATIONS].join("|")})(?![\\p{L}])\\.?` +
    `(?:(?: de |/)(\\d{4}|\\d{2})(?![\\dh:])| (\\d{4})(?!\\d))?`,
  "giu",
);
const DATE_WORD_BEFORE_RE = /(?:^|\s)(?:até|em|dia|entre|e)\s$/i;
/** Fração que não é data: "nota 10/12", "9/10 pessoas". */
const SCORE_BEFORE_RE = /(?:^|\s)(?:nota|placar|pontuação|score):?\s(?:de\s)?$/i;
const SCORE_AFTER_RE = /^\s+(?:pessoas|acertos|respostas|perguntas|pontos|estrelas|empresas|profissionais|usuários|brasileiros|casos|vezes)(?![\p{L}])/iu;
/** "18 a 21/01", "de 18 a 21 de janeiro", "28/01 a 02/02". */
const RANGE_RE = new RegExp(
  `(?<![\\d/])(\\d{1,2})[ºo]?(?:/(\\d{2})| de (${MONTHS.join("|")}))? a ` +
    `(\\d{1,2})[ºo]?(?:/(\\d{2})(?:/(\\d{4}|\\d{2}))?| de (${MONTHS.join("|")})(?: de (\\d{4}))?)(?![\\d/])`,
  "gi",
);

interface RawDate {
  day: number;
  month: number;
  year?: number;
  context: string;
}

function monthNumber(name: string): number {
  return ABBREVIATIONS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
}

function fullYear(year: string | undefined): number | undefined {
  if (!year) return undefined;
  return year.length === 2 ? 2000 + Number(year) : Number(year);
}

function isValid(d: { day: number; month: number }): boolean {
  return d.month >= 1 && d.month <= 12 && d.day >= 1 && d.day <= 31;
}

function rawDates(block: string): RawDate[] {
  const out: RawDate[] = [];
  for (const m of block.matchAll(NUMERIC_RE)) {
    const before = block.slice(0, m.index);
    if (!m[3]) {
      if (SCORE_BEFORE_RE.test(before) || SCORE_AFTER_RE.test(block.slice(m.index + m[0].length))) continue;
      if (m[2].length < 2 && !DATE_WORD_BEFORE_RE.test(before)) continue;
    }
    out.push({ day: Number(m[1]), month: Number(m[2]), year: fullYear(m[3]), context: block });
  }
  for (const m of block.matchAll(WRITTEN_RE)) {
    out.push({ day: Number(m[1]), month: monthNumber(m[2]), year: fullYear(m[3] ?? m[4]), context: block });
  }
  return out.filter(isValid);
}

function iso(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Ano de uma data sem ano, nesta ordem: o que a própria página dá a esse
 * dia/mês; o de uma acusação anterior desse dia/mês (`accused`: sem isso, a
 * data esquecida por mais de ~6 meses viraria "ano que vem" e a issue fecharia
 * com a página ainda errada); a ocorrência a menos de ~6 meses de hoje.
 */
function yearResolver(raw: readonly RawDate[], today: string, accused: readonly string[]) {
  const explicit = new Map<string, number>();
  const remember = (month: number, day: number, year: number) => {
    const key = `${month}-${day}`;
    explicit.set(key, Math.max(year, explicit.get(key) ?? 0));
  };
  for (const d of raw) if (d.year) remember(d.month, d.day, d.year);
  const known = new Map(accused.map((date) => [date.slice(5), Number(date.slice(0, 4))]));
  const todayMs = Date.parse(today);
  const halfYear = 183 * 86_400_000;
  return (d: { day: number; month: number; year?: number }): string => {
    let year = d.year ?? explicit.get(`${d.month}-${d.day}`) ?? known.get(iso(0, d.month, d.day).slice(-5));
    if (year === undefined) {
      year = Number(today.slice(0, 4));
      const diff = Date.parse(iso(year, d.month, 1)) - todayMs;
      if (diff > halfYear) year -= 1;
      else if (diff < -halfYear) year += 1;
    }
    return iso(year, d.month, d.day);
  };
}

export function findDates(blocks: readonly string[], today: string, accused: readonly string[] = []): DateMention[] {
  const raw = blocks.flatMap(rawDates);
  const resolve = yearResolver(raw, today, accused);
  return raw.map((d) => ({ date: resolve(d), context: d.context }));
}

/** Intervalo mais longo que ainda é uma turma. "Inscrições de 01/12 a 20/01" é
 * um prazo, e não pode esconder a data de uma aula dentro dele. */
const MAX_CLASS_DAYS = 7;

/** Intervalos de turma (até `MAX_CLASS_DAYS` dias) que ainda não terminaram. */
function ongoingRanges(blocks: readonly string[], today: string): { start: string; end: string }[] {
  const resolve = yearResolver(blocks.flatMap(rawDates), today, []);
  return blocks.flatMap((block) =>
    [...block.matchAll(RANGE_RE)].flatMap((m) => {
      const endMonth = m[5] ? Number(m[5]) : monthNumber(m[7]);
      const startMonth = m[2] ? Number(m[2]) : m[3] ? monthNumber(m[3]) : endMonth;
      const last = { day: Number(m[4]), month: endMonth, year: fullYear(m[6] ?? m[8]) };
      const first = { day: Number(m[1]), month: startMonth };
      if (!isValid(last) || !isValid(first)) return [];
      const end = resolve(last);
      if (end < today) return [];
      const endYear = Number(end.slice(0, 4));
      const start = iso(startMonth > endMonth ? endYear - 1 : endYear, startMonth, first.day);
      const days = (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1;
      return days <= MAX_CLASS_DAYS ? [{ start, end }] : [];
    }),
  );
}

function removeByAttribute(html: string, attr: string): string {
  return html.replace(new RegExp(`<(\\w+)\\b[^>]*?\\s${attr}(?=[\\s=>/])[^>]*>[\\s\\S]*?</\\1>`, "gi"), "");
}

function appliesTo(exception: EventDateException, path: string): boolean {
  return path === exception.page || path.startsWith(`${exception.page}/`);
}

export interface PageCheckInput {
  /** Caminho publicado, sem barra final (ex.: `/evento/agente-ia/f`). */
  path: string;
  html: string;
  today: string;
  /** Conteúdo publicado de outro arquivo, para o `requer` das exceções. */
  sources?: ReadonlyMap<string, string>;
  exceptions?: readonly EventDateException[];
  /** Datas já acusadas nesta página em rodadas anteriores (`AAAA-MM-DD`). */
  accused?: readonly string[];
}

/** Datas visíveis e vencidas da página, sem repetição, em ordem. O dia do
 * evento ainda não venceu. */
export function findExpiredEventDates(input: PageCheckInput): DateMention[] {
  const { path, today, sources, exceptions = EVENT_DATE_EXCEPTIONS } = input;
  const applicable = exceptions.filter((e) => appliesTo(e, path));
  const active = applicable.filter((e) => {
    const gate = e.escondido;
    if (!gate || today <= gate.apos) return false;
    const source = gate.requer.path === path ? input.html : sources?.get(gate.requer.path);
    return source !== undefined && gate.requer.padrao.test(source);
  });

  let html = input.html;
  for (const e of active) {
    if (e.escondido!.atributo) html = removeByAttribute(html, e.escondido!.atributo);
  }
  const hiddenDates = new Set(active.flatMap((e) => e.escondido!.datas ?? []));

  const seen = new Map<string, DateMention>();
  const blocks = visibleTextBlocks(html);
  const ongoing = ongoingRanges(blocks, today);
  for (const mention of findDates(blocks, today, input.accused)) {
    if (mention.date >= today || hiddenDates.has(mention.date) || seen.has(mention.date)) continue;
    if (ongoing.some((r) => mention.date >= r.start && mention.date <= r.end)) continue;
    if (applicable.some((e) => e.trecho?.test(mention.context))) continue;
    seen.set(mention.date, mention);
  }
  return [...seen.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** `/evento/agente-ia/f` → `/evento/agente-ia`: uma issue por oferta, não por versão. */
export function pageGroup(path: string): string {
  return path.split("/").slice(0, 3).join("/");
}
