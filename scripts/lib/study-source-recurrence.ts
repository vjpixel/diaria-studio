/**
 * study-source-recurrence.ts (#11763)
 *
 * Item NOVO que é cobertura secundária (imprensa) de um estudo/relatório que a
 * diar.ia.br já publicou, com URL e redação diferentes. Caso real 261103: o
 * RADAR trouxe "IA trabalha seis vezes mais que humanos" (CNN Brasil, "Estudo
 * interno da Anthropic…"), e o relatório da Anthropic já tinha saído no D1 de
 * 261020 ("…os agentes de IA dos funcionários já somavam seis vezes mais
 * horas…"). URL, `fact-recurrence`, `story-twice-in-edition` e o passe de tema
 * passaram limpos: a URL é nova e nenhum deles compara "mesmo relatório".
 *
 * Heurística determinística, sem LLM. Evidência exigida dos DOIS lados
 * (precisão antes de recall: o aviso pede corte, e falso positivo empurra o
 * editor a derrubar item legítimo):
 *   1. mesma entidade publicadora (lista curada abaixo, por nome no texto ou,
 *      no item passado, pelo host da URL);
 *   2. menção a um documento (estudo/relatório/pesquisa/levantamento/report…);
 *   3. um sinal em comum, qualquer um destes:
 *      a. número-chave: uma razão ("6x", "seis vezes") ou pelo menos 2
 *         percentuais;
 *      b. o MESMO relatório nomeado (#15127): nome curado por publicador
 *         ("Future of Jobs" do Fórum Econômico Mundial), sem exigir números;
 *      c. o MESMO ano-horizonte de projeção ("até 2032"), só para publicador
 *         institucional (`horizonYear`: WEF, ONU, OIT, FMI…), cujas projeções
 *         com prazo são o relatório-bandeira e não uma entre dezenas de
 *         previsões, como as de consultorias e big techs (#15127).
 * Publicador sozinho, ou "estudo da Anthropic" com números diferentes, não
 * casa. Item cuja URL é do próprio publicador (fonte primária) fica de fora:
 * repetir a fonte primária é caso de dedup de URL/tema, não deste check.
 *
 * Caso #15127 (261209/261210): o RADAR do g1 "IA vai destruir e criar
 * milhões de vagas de empregos até 2032" (Fórum Econômico Mundial) repetia o
 * D3 da 261207 sobre o relatório Future of Jobs. O WEF não estava na lista
 * de publicadores e as duas coberturas citavam recortes diferentes (nenhum
 * percentual em comum): o sinal que sobra é o ano-horizonte "até 2032".
 *
 * Só sinaliza (warn-only): Stage 1 grava em `01-highlight-theme-check.json →
 * study_source_warnings`, Stage 4 roda a invariante `study-source-recurrence`
 * sobre o `02-reviewed.md` final. O editor decide no gate; nada é removido.
 */
import { canonicalize } from "./url-utils.ts";

export interface StudyItem {
  label: string;
  title: string;
  url: string;
  summary?: string;
}

export interface PastStudyItem extends StudyItem {
  aammdd: string;
}

export interface StudyRecurrenceWarning {
  item_label: string;
  item_title: string;
  item_url: string;
  matched_edition: string;
  matched_label: string;
  matched_title: string;
  matched_url: string;
  publisher: string;
  /** Razões/percentuais e anos-horizonte ("até 2032") em comum. */
  shared_numbers: string[];
  /** Relatório nomeado em comum ("Future of Jobs"), quando foi esse o sinal (#15127). */
  shared_report?: string;
}

/** Janela (dias) de edições passadas consideradas, pedida na issue (~30 dias). */
export const STUDY_RECURRENCE_WINDOW_DAYS = 30;

interface Publisher {
  id: string;
  /** Regex sobre o texto SEM acento, com caixa preservada. */
  re: RegExp;
  /** Rótulos de host que identificam a fonte primária (anthropic.com → "anthropic"). */
  hosts: string[];
  /**
   * Relatórios recorrentes do publicador (#15127), em minúsculas e sem acento,
   * casados por substring com fronteira de palavra. Citar o nome já conta como
   * citar o publicador e o documento ("o Future of Jobs" sem "Fórum").
   */
  reports?: string[];
  /** Ano-horizonte de projeção ("até 2032") conta como sinal (#15127). */
  horizonYear?: boolean;
}

// Nomes inequívocos casam em qualquer caixa; os que também são palavra comum
// em português ("meta" = objetivo, "epoch") ou sigla curta ("MIT", "IDC")
// exigem a grafia própria, para "a meta de 50%" não virar a Meta.
const B = "(?<![\\p{L}\\p{N}-])";
const E = "(?![\\p{L}\\p{N}-])";
const ci = (name: string) => new RegExp(`${B}${name}${E}`, "iu");
const cs = (name: string) => new RegExp(`${B}${name}${E}`, "u");

const PUBLISHERS: Publisher[] = [
  { id: "anthropic", re: ci("anthropic"), hosts: ["anthropic", "claude"] },
  { id: "openai", re: ci("openai"), hosts: ["openai", "chatgpt"] },
  { id: "deepmind", re: ci("deepmind"), hosts: ["deepmind"] },
  { id: "google", re: ci("google"), hosts: ["google", "withgoogle", "blog.google"] },
  { id: "microsoft", re: ci("microsoft"), hosts: ["microsoft", "msft"] },
  { id: "meta", re: cs("Meta"), hosts: ["meta", "facebook", "fb"] },
  { id: "nvidia", re: ci("nvidia"), hosts: ["nvidia"] },
  { id: "amazon", re: ci("amazon"), hosts: ["amazon", "aws", "aboutamazon"] },
  { id: "apple", re: cs("Apple"), hosts: ["apple"] },
  { id: "stanford", re: ci("stanford"), hosts: ["stanford"], reports: ["ai index"] },
  { id: "mit", re: cs("MIT"), hosts: ["mit"] },
  { id: "harvard", re: ci("harvard"), hosts: ["harvard"] },
  { id: "oxford", re: ci("oxford"), hosts: ["ox", "oxford"] },
  { id: "mckinsey", re: ci("mckinsey"), hosts: ["mckinsey"] },
  { id: "gartner", re: ci("gartner"), hosts: ["gartner"] },
  { id: "deloitte", re: ci("deloitte"), hosts: ["deloitte"] },
  { id: "pwc", re: cs("PwC|PWC"), hosts: ["pwc"] },
  { id: "bcg", re: cs("BCG"), hosts: ["bcg"] },
  { id: "forrester", re: ci("forrester"), hosts: ["forrester"] },
  { id: "idc", re: cs("IDC"), hosts: ["idc"] },
  { id: "pew", re: cs("Pew"), hosts: ["pewresearch"] },
  { id: "metr", re: cs("METR"), hosts: ["metr"] },
  { id: "epoch", re: cs("Epoch AI|Epoch"), hosts: ["epochai", "epoch"] },
  { id: "fmi", re: cs("FMI|IMF"), hosts: ["imf"], reports: ["world economic outlook", "perspectivas da economia mundial"], horizonYear: true },
  { id: "ocde", re: cs("OCDE|OECD"), hosts: ["oecd"], reports: ["employment outlook"], horizonYear: true },
  // #15127: instituições multilaterais e públicas que publicam relatórios
  // recorrentes sobre IA e trabalho. Nomes em português e inglês; o texto
  // chega aqui sem acento ("Forum Economico Mundial", "Nacoes Unidas").
  {
    id: "wef",
    re: new RegExp(`${B}(?:[Ff]orum [Ee]conomico [Mm]undial|World Economic Forum|WEF)${E}`, "u"),
    hosts: ["weforum"],
    reports: ["future of jobs", "global risks"],
    horizonYear: true,
  },
  { id: "onu", re: cs("ONU|Nacoes Unidas|United Nations"), hosts: ["un", "unctad", "undp"], horizonYear: true },
  { id: "unesco", re: cs("UNESCO|Unesco"), hosts: ["unesco"], horizonYear: true },
  {
    id: "banco-mundial", re: ci("banco mundial|world bank"), hosts: ["worldbank"],
    reports: ["world development report"], horizonYear: true,
  },
  {
    id: "oit",
    re: cs("OIT|ILO|Organizacao Internacional do Trabalho|International Labour Organization"),
    hosts: ["ilo"],
    reports: ["world employment and social outlook"],
    horizonYear: true,
  },
  { id: "banco-central", re: cs("BC|BCB|Banco Central"), hosts: ["bcb"], horizonYear: true },
  { id: "ibge", re: cs("IBGE"), hosts: ["ibge"], horizonYear: true },
  { id: "cepal", re: cs("CEPAL|Cepal|ECLAC"), hosts: ["cepal"], horizonYear: true },
  { id: "bid", re: cs("BID|IDB"), hosts: ["iadb"], horizonYear: true },
];

const stripAccents = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "");
const norm = (s: string) => stripAccents(s).toLowerCase();

const DOC_RE = /(?<![\p{L}])(estudos?|relatorios?|pesquisas?|levantamentos?|studies|study|reports?|surveys?|papers?)(?![\p{L}])/u;

const WORD_NUM: Record<string, string> = {
  duas: "2", dois: "2", tres: "3", quatro: "4", cinco: "5", seis: "6", sete: "7", oito: "8", nove: "9", dez: "10",
  two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
};

const reportRe = (name: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}])(?:\\s+report)?(?:\\s+(20\\d\\d)(?!\\p{N}))?`, "gu");

/**
 * Relatórios nomeados citados no texto (#15127), chave `publicador:nome`
 * ("wef:future of jobs") → anos da edição do relatório citados logo depois do
 * nome ("Future of Jobs Report 2025" → 2025; sem ano, conjunto vazio).
 */
function scanReports(text: string): Map<string, Set<string>> {
  const t = norm(text);
  const out = new Map<string, Set<string>>();
  for (const p of PUBLISHERS) {
    for (const r of p.reports ?? []) {
      for (const m of t.matchAll(reportRe(r))) {
        const key = `${p.id}:${r}`;
        const years = out.get(key) ?? new Set<string>();
        if (m[1]) years.add(m[1]);
        out.set(key, years);
      }
    }
  }
  return out;
}

/** Relatórios nomeados citados no texto (#15127), como `publicador:nome`. */
export function detectReports(text: string): Set<string> {
  return new Set(scanReports(text).keys());
}

/**
 * Mesmo relatório E mesma edição dele: "Future of Jobs Report 2025" e
 * "Future of Jobs 2027" são relatórios diferentes (caso real 261130 × 261207,
 * achado ao varrer as edições publicadas). Ano ausente de um dos lados não
 * descarta: a imprensa costuma omitir o ano.
 */
function sameReport(a: Map<string, Set<string>>, b: Map<string, Set<string>>, key: string): boolean {
  const ya = a.get(key);
  const yb = b.get(key);
  if (!ya || !yb) return false;
  if (ya.size === 0 || yb.size === 0) return true;
  return [...ya].some((y) => yb.has(y));
}

/** Publicadores citados no texto (por nome, ou pelo nome de um relatório dele, #15127). */
export function detectPublishers(text: string): Set<string> {
  const t = stripAccents(text);
  const ids = new Set(PUBLISHERS.filter((p) => p.re.test(t)).map((p) => p.id));
  for (const r of detectReports(text)) ids.add(r.slice(0, r.indexOf(":")));
  return ids;
}

/**
 * Anos-horizonte de projeção ("até 2032", "by 2030", "em 2035") posteriores a
 * `afterYear` (#15127). Ano no passado ou no presente da edição ("em 2026
 * a empresa…") não é projeção e fica de fora.
 */
export function extractHorizonYears(text: string, afterYear: number): Set<string> {
  const out = new Set<string>();
  for (const m of norm(text).matchAll(/(?<![\p{L}])(?:ate|em|by|until|through|in)\s+(20\d\d)(?![\p{N}])/gu)) {
    if (Number(m[1]) > afterYear) out.add(`até ${m[1]}`);
  }
  return out;
}

/** Ano (4 dígitos) de uma edição AAMMDD; NaN quando o formato não bate. */
const editionYear = (aammdd: string) => (/^\d{6}$/.test(aammdd) ? 2000 + Number(aammdd.slice(0, 2)) : NaN);

/** Razões ("6x", "seis vezes") e percentuais ("27%") citados no texto. */
export function extractKeyNumbers(text: string): { ratios: Set<string>; percents: Set<string> } {
  const t = norm(text);
  const ratios = new Set<string>();
  const percents = new Set<string>();
  for (const m of t.matchAll(/(?<![\p{L}\p{N}])(\d+(?:[.,]\d+)?|\p{L}+)\s*(?:x(?![\p{L}\p{N}])|vezes(?!\p{L})|times(?!\p{L}))/gu)) {
    const n = /^\d/.test(m[1]) ? m[1].replace(",", ".") : WORD_NUM[m[1]];
    if (n && Number(n) >= 2 && Number(n) <= 100) ratios.add(`${Number(n)}x`);
  }
  for (const m of t.matchAll(/(?<![\p{N}])(\d+(?:[.,]\d+)?)\s*(?:%|por cento(?!\p{L}))/gu)) {
    percents.add(`${Number(m[1].replace(",", "."))}%`);
  }
  return { ratios, percents };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** A URL é do próprio publicador? Compara por RÓTULO do host (metropoles.com não é "meta"). */
export function isPublisherHost(url: string, publisherId: string): boolean {
  const pub = PUBLISHERS.find((p) => p.id === publisherId);
  if (!pub) return false;
  const host = hostOf(url);
  if (!host) return false;
  const labels = host.split(".");
  return pub.hosts.some((h) => (h.includes(".") ? host === h || host.endsWith(`.${h}`) : labels.includes(h)));
}

const textOf = (it: StudyItem) => `${it.title}\n${it.summary ?? ""}`;

/**
 * Para cada item novo, o 1º item passado que cobre o MESMO relatório-fonte
 * (no máximo 1 aviso por item). Pura, sem I/O.
 */
export function findStudySourceRecurrences(items: StudyItem[], past: PastStudyItem[]): StudyRecurrenceWarning[] {
  const prepared = past
    .map((p) => {
      const text = textOf(p);
      const pubs = detectPublishers(text);
      for (const pb of PUBLISHERS) if (isPublisherHost(p.url, pb.id)) pubs.add(pb.id);
      const year = editionYear(p.aammdd);
      const reports = scanReports(text);
      return {
        p, pubs, reports, year,
        doc: DOC_RE.test(norm(text)) || reports.size > 0,
        nums: extractKeyNumbers(text),
        horizons: extractHorizonYears(text, year),
      };
    })
    .filter((c) => c.doc && c.pubs.size > 0);
  const out: StudyRecurrenceWarning[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    const key = canonicalize(it.url);
    if (seen.has(key)) continue;
    const text = textOf(it);
    const reports = scanReports(text);
    if (!DOC_RE.test(norm(text)) && reports.size === 0) continue;
    const pubs = [...detectPublishers(text)].filter((pb) => !isPublisherHost(it.url, pb));
    if (pubs.length === 0) continue;
    const nums = extractKeyNumbers(text);
    hit: for (const c of prepared) {
      if (canonicalize(c.p.url) === key) continue;
      for (const pub of pubs) {
        if (!c.pubs.has(pub)) continue;
        const ratios = [...nums.ratios].filter((r) => c.nums.ratios.has(r));
        const percents = [...nums.percents].filter((r) => c.nums.percents.has(r));
        const numbers = ratios.length > 0 || percents.length >= 2 ? [...ratios, ...percents] : [];
        // #15127: o mesmo relatório nomeado basta, sem números em comum.
        const report = [...reports.keys()].find((r) => r.startsWith(`${pub}:`) && sameReport(reports, c.reports, r));
        // #15127: ano-horizonte em comum, só para publicador institucional.
        const horizons = PUBLISHERS.find((pb) => pb.id === pub)?.horizonYear
          ? [...extractHorizonYears(text, c.year)].filter((h) => c.horizons.has(h))
          : [];
        if (numbers.length === 0 && !report && horizons.length === 0) continue;
        seen.add(key);
        out.push({
          item_label: it.label, item_title: it.title, item_url: it.url,
          matched_edition: c.p.aammdd, matched_label: c.p.label, matched_title: c.p.title, matched_url: c.p.url,
          publisher: pub, shared_numbers: [...numbers, ...horizons],
          ...(report ? { shared_report: report.slice(report.indexOf(":") + 1) } : {}),
        });
        break hit;
      }
    }
  }
  return out;
}

/** "números em comum: 6x" / "relatório em comum: Future of Jobs" — o trecho de evidência do aviso. */
function evidenceOf(w: StudyRecurrenceWarning): string {
  const parts: string[] = [];
  if (w.shared_report) parts.push(`relatório em comum: ${w.shared_report}`);
  if (w.shared_numbers.length > 0) parts.push(`números em comum: ${w.shared_numbers.join(", ")}`);
  return parts.join("; ") || "números em comum: —";
}

/** Linha de aviso (🚨) comum ao Stage 1 e ao Stage 4. */
export function formatStudySourceWarning(w: StudyRecurrenceWarning): string {
  return `🚨 Mesmo estudo/relatório já publicado: [${w.item_label}] “${w.item_title}” (${w.item_url}) cobre o relatório de ${w.publisher} já publicado em ${w.matched_edition} (${w.matched_label} “${w.matched_title}”; ${evidenceOf(w)}). Cortar no gate, salvo fato novo.`;
}

function collectUrls(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const n of node) collectUrls(n, out);
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "url" && typeof v === "string" && v) out.add(canonicalize(v));
      else collectUrls(v, out);
    }
  }
}

/**
 * Notas do relatório do Stage 1 (`stage-1-run.ts`, `--no-gates`): uma linha por
 * `study_source_warnings[]` de `01-highlight-theme-check.json` cujo item segue
 * em `01-approved.json` (destaque ou qualquer bucket). Pura e fail-soft: shape
 * inesperada → lista vazia.
 */
export function formatStudySourceNotes(themeCheck: unknown, approved: unknown): string[] {
  if (!themeCheck || typeof themeCheck !== "object") return [];
  const warnings = (themeCheck as { study_source_warnings?: unknown }).study_source_warnings;
  if (!Array.isArray(warnings)) return [];
  const inApproved = new Set<string>();
  collectUrls(approved, inApproved);
  const out: string[] = [];
  for (const w of warnings) {
    if (!w || typeof w !== "object") continue;
    const ww = w as Partial<StudyRecurrenceWarning>;
    if (typeof ww.item_url !== "string" || !inApproved.has(canonicalize(ww.item_url))) continue;
    out.push(formatStudySourceWarning({
      item_label: String(ww.item_label ?? "?"), item_title: String(ww.item_title ?? ""), item_url: ww.item_url,
      matched_edition: String(ww.matched_edition ?? "?"), matched_label: String(ww.matched_label ?? "?"),
      matched_title: String(ww.matched_title ?? ""), matched_url: String(ww.matched_url ?? ""),
      publisher: String(ww.publisher ?? "?"), shared_numbers: Array.isArray(ww.shared_numbers) ? ww.shared_numbers.map(String) : [],
      ...(typeof ww.shared_report === "string" ? { shared_report: ww.shared_report } : {}),
    }));
  }
  return out;
}
