/**
 * scripts/lib/diaria/box-score.ts (#16310)
 *
 * Nota de cada caixa de divulgação da diária:
 *
 *   nota = retorno x tempo x novidade x prazo
 *   retorno  = cliques por mil destinatários (puxados para a média geral
 *              quando há pouco dado) x valor estimado por clique, em R$
 *   tempo    = (edições desde a última aparição) ao quadrado: toda caixa
 *              válida acaba saindo, e a de maior retorno sai mais vezes. Linear
 *              deixava a de menor valor sem sair em 57 edições simuladas.
 *   (tempo e novidade contam o histórico inteiro; os cliques, só `last_n`)
 *   novidade = 2 enquanto a caixa tem menos de NEW_BOX_MIN_APPEARANCES
 *   prazo    = sobe de 1 a 2 nos últimos DEADLINE_DAYS antes do `expires:`
 *
 * Puro, salvo `loadBoxValueTable`. Quem monta os candidatos é
 * `select-boxes-by-clicks.ts`; a tabela é `seed/boxes/valor-por-clique.json`.
 */
import { readFileSync } from "node:fs";

/** Peso da média geral no encolhimento, em aparições. */
export const SHRINK_APPEARANCES = 3;
export const NEW_BOX_MIN_APPEARANCES = 3;
export const NEW_BOX_BOOST = 2;
/** `tempo` de quem nunca saiu. */
export const NEVER_APPEARED_GAP = 10;
export const DEADLINE_DAYS = 7;

/** Categorias de header que fazem de um snippet SEM histórico um candidato
 * (os demais só concorrem com histórico). */
export const AUTO_CANDIDATE_CATEGORIES: ReadonlySet<string> = new Set([
  "divulgação",
  "apoio",
  "recomendação de leitura",
  "retrospectiva",
  "manual de bolso",
]);

export interface BoxValueRow {
  chave: string;
  arquivos?: string[];
  prefixos?: string[];
  conversao: number;
  valor_liquido_brl: number;
  fonte: string;
  revisado_em: string;
}

/** Lê a tabela. LANÇA se o arquivo falta ou uma linha é inválida. */
export function loadBoxValueTable(path: string): BoxValueRow[] {
  const raw = JSON.parse(readFileSync(path, "utf8")) as { caixas?: BoxValueRow[] };
  if (!Array.isArray(raw.caixas) || raw.caixas.length === 0) throw new Error(`${path}: "caixas" vazio`);
  for (const r of raw.caixas) {
    if (!(r.conversao > 0) || !(r.valor_liquido_brl > 0) || !r.fonte || !r.revisado_em) {
      throw new Error(`${path}: linha inválida "${r.chave}"`);
    }
  }
  return raw.caixas;
}

/** Valor por clique em R$; `null` = caixa sem linha. Nome exato vence prefixo. */
export function valuePerClick(file: string, table: readonly BoxValueRow[]): number | null {
  const row =
    table.find((r) => r.arquivos?.includes(file)) ?? table.find((r) => r.prefixos?.some((p) => file.startsWith(p)));
  return row ? row.conversao * row.valor_liquido_brl : null;
}

function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const mean = (nums: number[]): number => (nums.length === 0 ? 0 : nums.reduce((a, b) => a + b, 0) / nums.length);

export interface ScoreCandidate {
  file: string;
  /** Cliques por mil de cada aparição medida, da mais antiga para a mais nova. */
  perMille: number[];
  /** Aparições no histórico inteiro, medidas ou não. */
  appearances: number;
  /** Edições desde a última aparição (1 = a anterior); `null` = nunca. */
  editionsSinceLast: number | null;
  /** Dias até o `expires:`; `null` = sem prazo. */
  daysToExpiry: number | null;
  /** Janela da queda recente (#4626). */
  recentWindow?: number;
  priorWindow?: number;
}

export interface BoxFactors {
  cliques_por_mil: number;
  valor_por_clique_brl: number;
  /** `true` = sem linha na tabela, usou a mediana das outras. */
  valor_pela_mediana: boolean;
  /** `true` = tabela ilegível: valor neutro (1) para todas. */
  sem_tabela?: boolean;
  retorno: number;
  tempo: number;
  novidade: number;
  prazo: number;
  queda: boolean;
}

export interface ScoredCandidate {
  file: string;
  score: number;
  factors: BoxFactors;
}

export function scoreCandidates(candidates: readonly ScoreCandidate[], table: readonly BoxValueRow[]): ScoredCandidate[] {
  // Sem nenhum clique medido a média é neutra (1): valor e tempo decidem.
  const global = mean(candidates.flatMap((c) => c.perMille)) || 1;
  const own = candidates.map((c) => valuePerClick(c.file, table));
  const known = own.filter((v): v is number => v !== null);
  const fallback = table.length === 0 ? 1 : median(known.length > 0 ? known : table.map((r) => r.conversao * r.valor_liquido_brl));
  return candidates.map((c, i) => {
    const n = c.perMille.length;
    const recentW = c.recentWindow ?? 3;
    const recent = c.perMille.slice(-recentW);
    const prior = n > recentW ? c.perMille.slice(0, n - recentW).slice(-(c.priorWindow ?? 3)) : [];
    const queda = prior.length > 0 && mean(recent) < mean(prior);
    const raw = queda ? mean(recent) : mean(c.perMille);
    const cliques = (n * raw + SHRINK_APPEARANCES * global) / (n + SHRINK_APPEARANCES);
    const valor = own[i] ?? fallback;
    const retorno = cliques * valor;
    const tempo = (c.editionsSinceLast ?? NEVER_APPEARED_GAP) ** 2;
    const novidade = c.appearances < NEW_BOX_MIN_APPEARANCES ? NEW_BOX_BOOST : 1;
    const prazo =
      c.daysToExpiry !== null && c.daysToExpiry >= 0 && c.daysToExpiry < DEADLINE_DAYS
        ? 1 + (DEADLINE_DAYS - c.daysToExpiry) / DEADLINE_DAYS
        : 1;
    return {
      file: c.file,
      score: retorno * tempo * novidade * prazo,
      factors: {
        cliques_por_mil: cliques,
        valor_por_clique_brl: valor,
        valor_pela_mediana: own[i] === null,
        ...(table.length === 0 ? { sem_tabela: true } : {}),
        retorno,
        tempo,
        novidade,
        prazo,
        queda,
      },
    };
  });
}
