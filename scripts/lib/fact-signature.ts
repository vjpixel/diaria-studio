/**
 * lib/fact-signature.ts (#16030)
 *
 * Sinal de MESMO FATO por ENTIDADE + VALOR, para o Pass-1f do `dedup.ts`.
 * O `event-dedup` compara títulos; PT×EN sem token em comum ("Google paga
 * valor bilionário e terá de oferecer busca sem IA a estudantes" × "Google
 * reverses course on AI search features in schools") passa. O que liga os dois
 * está no resumo: "US$ 1 bilhão" / "$1 billion" + "FTC" + "Google".
 *
 * Conservador de propósito (falso positivo é pior que falso negativo no
 * dedup): só casa com um VALOR monetário idêntico (mesma moeda, mesma
 * grandeza, ≥ 1 milhão) E ≥2 ENTIDADES em comum (empresa ou órgão). Um valor
 * sozinho ("US$ 1 bilhão") ou uma empresa sozinha nunca casa. Puro, sem I/O.
 */
import { EVENT_COMPANY_ALIASES } from "./event-dedup.ts";

/** Mínimo de entidades compartilhadas (além do valor). */
export const FACT_MIN_SHARED_ENTITIES = 2;
/** Valores abaixo disso não identificam um fato ("US$ 20 por mês"). */
export const FACT_MIN_AMOUNT = 1_000_000;

function norm(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

const CURRENCY: Record<string, string> = {
  "us$": "USD", "$": "USD", usd: "USD", dolar: "USD", dolares: "USD", dollar: "USD", dollars: "USD",
  "r$": "BRL", brl: "BRL", real: "BRL", reais: "BRL",
  "€": "EUR", eur: "EUR", euro: "EUR", euros: "EUR",
  "£": "GBP", gbp: "GBP",
};

const UNIT: Record<string, number> = {
  trilhao: 1e12, trilhoes: 1e12, trillion: 1e12, tn: 1e12,
  bilhao: 1e9, bilhoes: 1e9, billion: 1e9, bn: 1e9, bi: 1e9, b: 1e9,
  milhao: 1e6, milhoes: 1e6, million: 1e6, mn: 1e6, mi: 1e6, m: 1e6,
};

const UNIT_RE = "trilhoes|trilhao|trillion|tn|bilhoes|bilhao|billion|bn|bi|milhoes|milhao|million|mn|mi|b|m";
const CUR_PREFIX_RE = "us\\$|r\\$|usd|brl|eur|\\$|€|£";
const CUR_WORD_RE = "dolares|dolar|dollars|dollar|usd|reais|real|euros|euro|eur|brl|gbp";
const NUM_RE = "\\d{1,3}(?:[.,]\\d{3})+(?:[.,]\\d+)?|\\d+(?:[.,]\\d+)?";

/** "1,5" / "1.5" / "1.000.000" → número. Separador seguido de 3 dígitos e mais grupos = milhar. */
function parseNumber(raw: string): number {
  if (/^\d{1,3}([.,]\d{3})+$/.test(raw)) return Number(raw.replace(/[.,]/g, ""));
  return Number(raw.replace(",", "."));
}

/**
 * Valores monetários do texto, normalizados em `MOEDA:valor` (ex.: `USD:1000000000`
 * para "US$ 1 bilhão", "$1 billion", "1 bilhão de dólares", "$1B"). Sem moeda
 * explícita (só "1 bilhão") não conta: ambíguo demais.
 */
export function moneyValues(text: string): Set<string> {
  const t = norm(text);
  const out = new Set<string>();
  const add = (cur: string | undefined, num: string, unit: string | undefined) => {
    if (!cur) return;
    const n = parseNumber(num);
    if (!Number.isFinite(n)) return;
    const amount = Math.round(n * (unit ? UNIT[unit] ?? 1 : 1));
    if (amount >= FACT_MIN_AMOUNT) out.add(`${cur}:${amount}`);
  };
  // moeda ANTES do número: "US$ 1 bilhão", "$1.5 billion", "R$ 300 milhões", "$1B".
  const prefix = new RegExp(`(${CUR_PREFIX_RE})\\s?(${NUM_RE})\\s?(${UNIT_RE})?(?![a-z0-9])`, "g");
  for (const m of t.matchAll(prefix)) add(CURRENCY[m[1]], m[2], m[3]);
  // moeda DEPOIS: "1 bilhão de dólares", "1 billion dollars", "300 milhões de reais".
  const suffix = new RegExp(`(?<![a-z0-9])(${NUM_RE})\\s?(${UNIT_RE})\\s?(?:de\\s+)?(${CUR_WORD_RE})(?![a-z0-9])`, "g");
  for (const m of t.matchAll(suffix)) add(CURRENCY[m[3]], m[1], m[2]);
  return out;
}

/** Órgãos/reguladores que ancoram um fato junto da empresa (forma normalizada → canônico). */
const AGENCIES: ReadonlyArray<{ canon: string; re: RegExp }> = [
  { canon: "ftc", re: /(?<![a-z0-9])ftc(?![a-z0-9])|federal trade commission|comissao federal de comercio/ },
  { canon: "doj", re: /(?<![a-z0-9])doj(?![a-z0-9])|department of justice|justice department|departamento de justica/ },
  { canon: "sec", re: /(?<![a-z0-9])sec(?![a-z0-9])|securities and exchange commission/ },
  { canon: "fcc", re: /(?<![a-z0-9])fcc(?![a-z0-9])/ },
  { canon: "ue", re: /european commission|comissao europeia|uniao europeia|european union/ },
  { canon: "cade", re: /(?<![a-z0-9])cade(?![a-z0-9])/ },
  { canon: "anpd", re: /(?<![a-z0-9])anpd(?![a-z0-9])/ },
];

/** Entidades (empresas via aliases de produto + órgãos) citadas no texto. */
export function factEntities(text: string): Set<string> {
  const t = norm(text);
  const out = new Set<string>();
  for (const tok of t.split(/[^a-z0-9]+/)) {
    const c = tok && EVENT_COMPANY_ALIASES[tok];
    if (c) out.add(c);
  }
  for (const a of AGENCIES) if (a.re.test(t)) out.add(a.canon);
  return out;
}

export interface FactSignatureMatch {
  /** Valores monetários em comum (`USD:1000000000`). */
  values: string[];
  /** Entidades em comum. */
  entities: string[];
}

/**
 * Mesmo fato por entidade + valor: ≥1 valor monetário idêntico E
 * ≥`FACT_MIN_ENTITIES` entidades em comum entre os dois textos (título +
 * resumo/descrição). Qualquer lado sem valor ou sem entidades → null.
 */
export function sameFactBySignature(textA: string, textB: string): FactSignatureMatch | null {
  if (!textA || !textB) return null;
  const vB = moneyValues(textB);
  const values = [...moneyValues(textA)].filter((v) => vB.has(v));
  if (values.length === 0) return null;
  const eB = factEntities(textB);
  const entities = [...factEntities(textA)].filter((e) => eB.has(e));
  if (entities.length < FACT_MIN_SHARED_ENTITIES) return null;
  return { values, entities };
}

/**
 * Primeiro item de `others` (título + texto) que cobre o mesmo fato que
 * `text` por entidade + valor. Entrada sem `text` é ignorada (sem resumo do
 * lado passado não há o que comparar).
 */
export function findSameFact(
  text: string,
  others: ReadonlyArray<{ title: string; text?: string }>,
): { title: string; match: FactSignatureMatch } | null {
  for (const o of others) {
    if (!o.text) continue;
    const match = sameFactBySignature(text, o.text);
    if (match) return { title: o.title, match };
  }
  return null;
}
