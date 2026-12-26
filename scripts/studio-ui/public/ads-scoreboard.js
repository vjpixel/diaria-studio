// ads-scoreboard.js (#16966) — texto das células do placar mensal do /ads,
// fora de `ads.js` para ser testável sem DOM.

const fmt = (n) => (n == null ? "ausente" : n.toLocaleString("pt-BR"));
const signed = (n) => (n == null ? "—" : n > 0 ? `+${fmt(n)}` : fmt(n));
const day = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const reading = (r) => (r ? `${fmt(r.count)} (${day(r.date)}, ${r.origin})` : "ausente");

/** `+39 (atingida)` ou `+39 (faltam 5)`; sem crescimento medido, só o alvo. */
function target(wanted, growth) {
  if (wanted == null) return "—";
  if (growth == null) return `+${fmt(wanted)}`;
  return growth >= wanted ? `+${fmt(wanted)} (atingida)` : `+${fmt(wanted)} (faltam ${fmt(wanted - growth)})`;
}

/**
 * @param {{rows: any[], total: any, newsletter: any}} month
 * @returns {string[][]} redes, soma das redes e newsletter.
 */
export function scoreboardCells(month) {
  const row = (r) => [r.label, reading(r.base), reading(r.current), signed(r.growth), target(r.goal, r.growth), r.floor == null ? "—" : target(r.floor, r.growth)];
  const t = month.total;
  return [
    ...month.rows.map(row),
    ["Redes, soma", fmt(t.base), fmt(t.current), signed(t.growth), target(t.goal, t.growth), "—"],
    row(month.newsletter),
  ];
}
