/**
 * carousel-rotation.ts (#16273) — rodízio dos três formatos de carrossel do
 * Instagram (animado, desenho e atual) entre D1, D2 e D3, e a comparação de
 * engajamento. Módulo puro; a produção e a coleta vivem em
 * `scripts/carrossel-rodizio.ts`.
 *
 * O destaque tem horário fixo (D2 12:00, D1 18:00, D3 21:00), então comparar
 * formatos sem alternar mediria o horário. A cada dia útil os formatos andam
 * uma casa: em 3 edições cada formato passa uma vez por cada destaque, e em 15
 * cada um passa uma vez por cada dia da semana em cada destaque.
 */
import { businessDaysBetween } from "./acervo-staleness.ts";
import { wilson } from "./anuncios-ranking.ts";
import type { NarrativeFormat } from "./narrative-carousel.ts";

export type CarouselFormat = NarrativeFormat | "atual";
export const ROTATION_FORMATS: readonly CarouselFormat[] = ["animado", "desenho", "atual"];
/** Edições até o rodízio completar uma volta (3 destaques x 5 dias da semana). */
export const FULL_ROTATION_EDITIONS = 15;
/** Dias entre o post e a medição: todo post é medido com a mesma idade mínima. */
export const MEASURE_AFTER_DAYS = 7;

export interface RotationConfig {
  enabled: boolean;
  /** 1ª edição do teste, AAMMDD. */
  inicio: string;
}

const iso = (aammdd: string) => `20${aammdd.slice(0, 2)}-${aammdd.slice(2, 4)}-${aammdd.slice(4, 6)}`;

/** Lê `publishing.social.instagram.rodizio_carrossel`. Ausente ou inválido = desligado. */
export function readRotationConfig(platformConfig: unknown): RotationConfig {
  const c = (platformConfig as { publishing?: { social?: { instagram?: { rodizio_carrossel?: Partial<RotationConfig> } } } } | null)?.publishing?.social?.instagram
    ?.rodizio_carrossel;
  const inicio = typeof c?.inicio === "string" && /^\d{6}$/.test(c.inicio) ? c.inicio : "";
  return { enabled: c?.enabled === true && inicio !== "", inicio };
}

/** Formato de cada destaque na edição, na ordem D1..D{n}; `null` fora do teste. */
export function rotationFor(cfg: RotationConfig, edition: string, destaques: number): CarouselFormat[] | null {
  if (!cfg.enabled || !/^\d{6}$/.test(edition) || edition < cfg.inicio) return null;
  const day = businessDaysBetween(iso(cfg.inicio), iso(edition));
  return Array.from({ length: destaques }, (_, slot) => ROTATION_FORMATS[(slot + day) % ROTATION_FORMATS.length]);
}

export interface RotationMeasurement {
  edicao: string;
  destaque: string;
  /** Formato que de fato saiu. `animado_parado` = os vídeos falharam e saíram os slides parados. */
  formato: CarouselFormat | "animado_parado";
  media_id: string;
  permalink: string | null;
  publicado_em: string;
  medido_em: string;
  reach: number;
  views: number;
  likes: number;
  comments: number;
  saved: number;
  shares: number;
  total_interactions: number;
}

export interface FormatSummary {
  formato: CarouselFormat;
  posts: number;
  reach: number;
  reachPorPost: number;
  interacoes: number;
  /** Interações por conta alcançada; `null` sem alcance. */
  taxa: number | null;
  /** Faixa de 95% da taxa. */
  faixa: { piso: number; teto: number } | null;
}

export interface RotationReport {
  resumo: FormatSummary[];
  edicoes: number;
  conclusao: string;
}

const Z_95 = 1.96;

/** Compara os formatos. Só há vencedor quando a faixa dele não encosta em nenhuma outra. */
export function summarizeRotation(rows: readonly RotationMeasurement[]): RotationReport {
  const sum = (rs: readonly RotationMeasurement[], k: "reach" | "total_interactions") => rs.reduce((a, r) => a + r[k], 0);
  const resumo = ROTATION_FORMATS.map((formato): FormatSummary => {
    const rs = rows.filter((r) => r.formato === formato);
    const reach = sum(rs, "reach");
    const interacoes = sum(rs, "total_interactions");
    return {
      formato,
      posts: rs.length,
      reach,
      reachPorPost: rs.length ? reach / rs.length : 0,
      interacoes,
      taxa: reach > 0 ? interacoes / reach : null,
      faixa: wilson(Math.min(interacoes, reach), reach, Z_95),
    };
  });
  const edicoes = new Set(rows.map((r) => r.edicao)).size;
  const best = [...resumo].sort((a, b) => (b.taxa ?? -1) - (a.taxa ?? -1))[0];
  const others = resumo.filter((r) => r !== best);
  const clear = best.faixa !== null && others.every((o) => o.faixa !== null && best.faixa!.piso > o.faixa.teto);
  let conclusao: string;
  if (edicoes < FULL_ROTATION_EDITIONS) conclusao = `cedo para concluir: ${edicoes} de ${FULL_ROTATION_EDITIONS} edições medidas`;
  else if (clear) conclusao = `${best.formato} tem mais interações por conta alcançada, fora da margem de erro`;
  else conclusao = "sem diferença clara: as faixas se encostam, a amostra não separa os formatos";
  return { resumo, edicoes, conclusao };
}

const pct = (n: number) => `${(n * 100).toFixed(1).replace(".", ",")}%`;

export function formatRotationReport(rep: RotationReport): string {
  return [
    ...rep.resumo.map((r) =>
      r.posts
        ? `${r.formato}: ${r.posts} posts, alcance médio ${r.reachPorPost.toFixed(0)}, ${r.interacoes} interações` +
          (r.taxa !== null && r.faixa ? `, ${pct(r.taxa)} por conta alcançada (faixa ${pct(r.faixa.piso)} a ${pct(r.faixa.teto)})` : "")
        : `${r.formato}: nenhum post medido`,
    ),
    `Conclusão: ${rep.conclusao}.`,
  ].join("\n");
}
