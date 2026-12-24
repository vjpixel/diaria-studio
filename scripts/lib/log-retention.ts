/**
 * scripts/lib/log-retention.ts (#16392)
 *
 * Retenção dos logs locais (podem carregar dado de contato). Duas formas de
 * log: o de task agendada (um arquivo que só cresce, com um cabeçalho
 * `===== <ISO> - <descrição> =====` por rodada) é aparado por rodada; o
 * segmento rotacionado do run-log é apagado inteiro pelo carimbo do nome.
 */

export const LOG_RETENTION_DAYS = 180;

const RUN_HEADER_RE = /^===== (\S+) - .*=====\r?$/;

/**
 * Pure: descarta as rodadas anteriores a `cutoffMs`, preservando sempre a
 * última (o painel de tarefas lê o resultado dela). Sem cabeçalho datado, ou
 * sem rodada vencida, devolve o texto intacto.
 */
export function trimTaskLog(content: string, cutoffMs: number): string {
  const lines = content.split("\n");
  const runs: { line: number; at: number }[] = [];
  lines.forEach((l, line) => {
    const m = RUN_HEADER_RE.exec(l);
    const at = m ? Date.parse(m[1]) : NaN;
    if (Number.isFinite(at)) runs.push({ line, at });
  });
  if (runs.length === 0) return content;
  const keep = runs.find((r) => r.at >= cutoffMs) ?? runs[runs.length - 1];
  // Texto antes do 1º cabeçalho é mais velho que ele: sai junto quando ele vence.
  if (keep === runs[0]) return content;
  return lines.slice(keep.line).join("\n");
}
