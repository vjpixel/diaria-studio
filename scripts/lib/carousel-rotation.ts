/**
 * carousel-rotation.ts (#16273) — rodízio dos três formatos de post do Instagram
 * (desenho = carrossel ilustrado, video = vídeo único, atual = carrossel de
 * imagens; `desenho` no lugar de `animado` desde o #16669) entre D1, D2 e D3, e a
 * comparação de engajamento. Módulo puro; a produção e a coleta vivem em
 * `scripts/carrossel-rodizio.ts`.
 *
 * O destaque tem horário fixo (D2 12:00, D1 18:00, D3 21:00), então comparar
 * formatos sem alternar mediria o horário. A cada dia útil os formatos andam
 * uma casa: em 3 edições cada formato passa uma vez por cada destaque, e em 15
 * cada um passa uma vez por cada dia da semana em cada destaque.
 */
import { createHash } from "node:crypto";
import { businessDaysBetween } from "./acervo-staleness.ts";
import { wilson } from "./anuncios-ranking.ts";
import type { NarrativeFormat } from "./narrative-carousel.ts";

export type CarouselFormat = NarrativeFormat | "atual";
export const ROTATION_FORMATS: readonly CarouselFormat[] = ["desenho", "video", "atual"];
/** Saiu do rodízio (#16669), mas plano e medição já gravados com ele continuam valendo. */
const RETIRED_FORMATS: readonly CarouselFormat[] = ["animado"];
/** Edições até o rodízio completar uma volta (3 destaques x 5 dias da semana). */
export const FULL_ROTATION_EDITIONS = 15;
/** Posts medidos por formato antes de concluir (80% da volta): com menos, o horário pesa na conta. */
export const MIN_POSTS_PER_FORMAT = 12;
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

export interface RotationItem {
  /** Pasta do item dentro de `_internal/carrossel/`; ligada à notícia, não à posição. */
  id: string;
  formato: CarouselFormat;
  source_url: string;
}
export interface RotationPlan {
  edicao: string;
  itens: RotationItem[];
}
/** Pura: o plano da edição. Notícia que já tinha formato fica com ele, mesmo em outra posição. */
export function buildPlan(edicao: string, urls: readonly string[], formats: readonly CarouselFormat[], previous: RotationPlan | null): RotationPlan {
  const known = [...formats, ...RETIRED_FORMATS];
  const kept = new Map((previous?.itens ?? []).filter((i) => urls.includes(i.source_url) && known.includes(i.formato)).map((i) => [i.source_url, i]));
  const free = [...formats];
  for (const i of kept.values()) {
    const at = free.indexOf(i.formato);
    if (at >= 0) free.splice(at, 1);
  }
  const itens = urls.map((source_url, slot): RotationItem => {
    const old = kept.get(source_url);
    if (old) return old;
    // Sem plano anterior vale a posição; com ele, o formato que a notícia trocada deixou livre.
    const formato = kept.size === 0 ? formats[slot] : (free.shift() ?? formats[slot]);
    return { id: `${formato}-${createHash("sha256").update(source_url).digest("hex").slice(0, 8)}`, formato, source_url };
  });
  return { edicao, itens };
}

export interface RotationMeasurement {
  /** #16582: ausente = Instagram. Cada rede é comparada só com ela mesma. */
  rede?: "facebook" | "threads";
  edicao: string;
  destaque: string;
  /**
   * Formato que de fato saiu. Fora da comparação: `animado_parado` (os vídeos falharam e saíram os
   * slides parados), `video_parado` (idem, no Facebook e no Threads) e `atual_reserva` (era a vez de outro formato, que não ficou pronto ou não foi aprovado).
   */
  formato: CarouselFormat | "animado_parado" | "atual_reserva" | "video_parado";
  media_id: string;
  permalink: string | null;
  publicado_em: string;
  medido_em: string;
  reach: number;
  views: number | null;
  likes: number | null;
  comments: number | null;
  saved: number | null;
  shares: number | null;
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

/** Como a rede chama o denominador da taxa; o Threads só tem visualizações (#16273). */
export interface RotationUnit {
  alcance: string;
  por: string;
}
const REACH_UNIT: RotationUnit = { alcance: "alcance médio", por: "por conta alcançada" };

export interface RotationReport {
  unidade: RotationUnit;
  resumo: FormatSummary[];
  edicoes: number;
  /** Posts fora da comparação (`animado_parado`, `video_parado` e `atual_reserva`). */
  excluidos: number;
  conclusao: string;
}

const Z_95 = 1.96;

/**
 * Faixa de 95% da taxa. A notícia pesa mais que o acaso de cada pessoa, então vale
 * a variação entre posts; Wilson só entra quando ela é menor (poucos posts, tudo zero).
 */
function rateInterval(rs: readonly RotationMeasurement[], reach: number, interacoes: number): FormatSummary["faixa"] {
  const w = wilson(Math.min(interacoes, reach), reach, Z_95);
  if (!w || rs.length < 2) return w;
  const taxa = interacoes / reach;
  const ss = rs.reduce((a, r) => a + (r.total_interactions - taxa * r.reach) ** 2, 0);
  const half = (Z_95 * Math.sqrt((ss * rs.length) / (rs.length - 1))) / reach;
  return { piso: Math.max(0, Math.min(w.piso, taxa - half)), teto: Math.max(w.teto, taxa + half) };
}

/** Compara os formatos. Só há vencedor quando a faixa dele não encosta em nenhuma outra. */
export function summarizeRotation(rows: readonly RotationMeasurement[], unidade: RotationUnit = REACH_UNIT): RotationReport {
  const sum = (rs: readonly RotationMeasurement[], k: "reach" | "total_interactions") => rs.reduce((a, r) => a + r[k], 0);
  const retired = RETIRED_FORMATS.filter((f) => rows.some((r) => r.formato === f));
  const resumo = [...ROTATION_FORMATS, ...retired].map((formato): FormatSummary => {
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
      faixa: rateInterval(rs, reach, interacoes),
    };
  });
  const edicoes = new Set(rows.map((r) => r.edicao)).size;
  // O formato aposentado aparece no placar, mas não disputa nem trava a conclusão.
  const active = resumo.filter((r) => ROTATION_FORMATS.includes(r.formato));
  const best = [...active].sort((a, b) => (b.taxa ?? -1) - (a.taxa ?? -1))[0];
  const others = active.filter((r) => r !== best);
  const clear = best.faixa !== null && others.every((o) => o.faixa !== null && best.faixa!.piso > o.faixa.teto);
  let conclusao: string;
  const short = active.filter((r) => r.posts < MIN_POSTS_PER_FORMAT);
  if (edicoes < FULL_ROTATION_EDITIONS) conclusao = `cedo para concluir: ${edicoes} de ${FULL_ROTATION_EDITIONS} edições medidas`;
  else if (short.length) conclusao = `cedo para concluir: faltam posts de ${short.map((r) => `${r.formato} (${r.posts} de ${MIN_POSTS_PER_FORMAT})`).join(" e ")}`;
  else if (clear) conclusao = `${best.formato} tem mais interações ${unidade.por}, fora da margem de erro`;
  else conclusao = "sem diferença clara: as faixas se encostam, a amostra não separa os formatos";
  return { unidade, resumo, edicoes, excluidos: rows.filter((r) => !resumo.some((s) => s.formato === r.formato)).length, conclusao };
}

const pct = (n: number) => `${(n * 100).toFixed(1).replace(".", ",")}%`;

export function formatRotationReport(rep: RotationReport): string {
  return [
    ...rep.resumo.map((r) =>
      r.posts
        ? `${r.formato}${RETIRED_FORMATS.includes(r.formato) ? " (fora do rodízio)" : ""}: ${r.posts} posts, ${rep.unidade.alcance} ${r.reachPorPost.toFixed(0)}, ${r.interacoes} interações` +
          (r.taxa !== null && r.faixa ? `, ${pct(r.taxa)} ${rep.unidade.por} (faixa ${pct(r.faixa.piso)} a ${pct(r.faixa.teto)})` : "")
        : `${r.formato}: nenhum post medido`,
    ),
    ...(rep.excluidos ? [`Fora da conta: ${rep.excluidos} posts em que não saiu o formato da vez`] : []),
    `Conclusão: ${rep.conclusao}.`,
  ].join("\n");
}
