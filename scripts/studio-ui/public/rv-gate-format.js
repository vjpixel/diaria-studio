// rv-gate-format.js (#6449 review — extraído de rv-gate.js) — formatação
// PURA (sem DOM) consumida pelo painel Gate. Mesma convenção já usada por
// revisao-guards.js/revisao-inline-edit.js: lógica sem `document`/`el.*`
// mora aqui pra ser testável direto (test/rv-gate-format.test.ts), a
// renderização em si (rv-gate.js) fica fina e sem lógica própria.

/** `metaDescriptionSuggestion` tem 3 estados distintos (ver
 * `scripts/lib/stage4-capture-state.ts`): `null` = "ainda não computada
 * nesta edição", `''` = "computada, mas o corpo do D1 não tinha prosa
 * aproveitável", string não-vazia = sugestão real. Um `if (value)` simples
 * conflaria os 2 primeiros estados sob a mesma mensagem — bug real corrigido
 * aqui (#6449 review, achado do self-review): checar `!== null` em vez de
 * truthiness. */
export function formatMetaDescription(value) {
  if (value === null) {
    return { available: false, text: "⚠️ ainda não computada nesta edição." };
  }
  if (value === "") {
    return { available: false, text: "⚠️ sugestão indisponível (corpo do D1 sem prosa aproveitável)." };
  }
  return { available: true, text: value };
}

/** `whatsappUrl` só tem 2 estados (`null` = ainda não computada, string =
 * valor real — sem o `''` legítimo que `metaDescriptionSuggestion` tem). */
export function formatWhatsappUrl(value) {
  if (!value) {
    return { available: false, text: "⚠️ indisponível — ainda não computada nesta edição." };
  }
  return { available: true, text: value };
}

/** Linha de resumo do fact-check — `state` é o `GateFactCheckState` (union
 * discriminada por `available`). Nunca acessa `.summary` sem checar
 * `available` primeiro. */
export function formatFactCheckSummary(state) {
  if (!state || !state.available) {
    return (state && state.note) || "fact-check indisponível.";
  }
  const s = state.summary || {};
  const total = s.total ?? 0;
  const sustained = s.sustained ?? 0;
  const divergent = s.divergent ?? 0;
  const notFound = s.not_found_in_source ?? 0;
  const attention = s.attention_items ?? 0;
  return `${total} claim(s) verificado(s) — ${sustained} confirmado(s), ${divergent} divergente(s), ` +
    `${notFound} não encontrado(s) na fonte, ${attention} pedindo atenção.`;
}

/** Linha de resumo do autofix — `state` é o `GateFactCheckAutofixState`. */
export function formatAutofixSummary(state) {
  if (!state || !state.available) return null;
  const applied = state.summary?.applied ?? 0;
  return `Autofix: ${applied} correção(ões) aplicada(s) automaticamente` +
    (state.socialModified ? " (inclui 03-social.md)." : ".");
}

/** Linha por slot de box de divulgação — `slot` é um `SlotSelectionRecord`. */
export function formatBoxSlotLine(slot) {
  if (!slot) return "";
  // #9155: slot esvaziado porque o fallback do config foi recusado.
  if (!slot.file && slot.mode === "fallback-ineligible" && slot.rejectedFile) {
    return `Slot ${slot.slot}: vazio — fallback ${slot.rejectedFile} recusado (${slot.rejectReason || "inelegível"})`;
  }
  if (!slot.file) return `Slot ${slot.slot}: vazio (${slot.mode})`;
  const line = `Slot ${slot.slot}: ${slot.nome || slot.file} (${slot.mode})`;
  // #16310: nota, fatores e próximas da fila.
  const f = slot.factors;
  if (!f) return line;
  const n = (v) => Number(v).toFixed(2);
  const fila = (slot.queue || []).map((q) => `${q.file} ${n(q.score)}`).join(", ");
  return (
    `${line} — nota ${n(slot.score)}: ${n(f.cliques_por_mil)} cliques/mil x R$ ${n(f.valor_por_clique_brl)}` +
    `${f.sem_tabela ? " (tabela ilegível, valor neutro)" : f.valor_pela_mediana ? " (mediana)" : ""} x tempo ${f.tempo} x nova ${f.novidade} x prazo ${n(f.prazo)}` +
    `${f.tema > 1 ? ` x tema ${n(f.tema)} (${(f.tema_termos || []).join(", ")})` : ""}` +
    `${f.queda ? ", em queda" : ""}${fila ? `; próximas: ${fila}` : ""}`
  );
}

/** Linhas de falha (bloqueante ou warn) extraídas de um `LintReport`,
 * prefixadas com `sourceLabel` ("newsletter"/"social") pra distinguir a
 * origem no painel consolidado. */
export function lintFailureRows(report, sourceLabel) {
  if (!report || !Array.isArray(report.checks)) return [];
  return report.checks
    .filter((c) => !c.ok || c.crashed)
    .map((c) => ({
      severity: c.blocking ? "fail" : "warn",
      text: `[${sourceLabel}] ${c.blocking ? "❌" : "⚠️"} ${c.label}${c.crashed ? ` (erro: ${c.error})` : ""}`,
    }));
}

/** Linha de aviso de render — `ev` é um `RenderWarningEvent`. */
export function formatRenderWarningRow(ev) {
  if (!ev) return "";
  return `[render] ⚠️ ${ev.event}${ev.slot !== undefined ? ` (slot ${ev.slot})` : ""}`;
}

/** #6447 Fatia 4 (achado 7): estado do botão "Aprovar gate" a partir de
 * `summary.decision` (`Stage4DecisionState | null`, `studio-gate.ts`).
 * `null` = nunca aprovado pelo painel — botão ativo, texto de ação.
 * `approved` = já aprovado — botão mostra "já aprovado" (o caller decide se
 * desabilita ou exige confirmação antes de reenviar com `force`, ver
 * `rv-gate.js`). Pura — sem `Date.now()` embutido, `nowMs` é injetável pra
 * teste determinístico. */
export function formatGateDecision(decision, nowMs = Date.now()) {
  if (!decision || decision.decision !== "approved") {
    return { approved: false, text: "Ainda não aprovado pelo painel." };
  }
  const decidedAtMs = Date.parse(decision.decided_at);
  const relative = Number.isNaN(decidedAtMs)
    ? ""
    : ` (${Math.max(0, Math.round((nowMs - decidedAtMs) / 60000))}min atrás)`;
  return { approved: true, text: `Já aprovado pelo painel${relative}.` };
}

/** #13314: linha legível de um link citado em 2+ newsletters (painel Gate). */
export function formatMultiCitedLine(item) {
  const score = typeof item.score === "number" ? item.score : "PENDENTE";
  return `${item.count}× ${item.title || item.url} — ${item.newsletters.join(", ")} — destino: ${item.destino} — score ${score}`;
}

/**
 * #17359: estado do bloco "Dedup" acima do botão de aprovar. `undefined` =
 * servidor anterior a este campo (os arquivos de public/ são servidos do disco,
 * o server.ts não): vira aviso, nunca some como se não houvesse achado.
 * `text` é cru — escrever só via `textContent`.
 */
export function formatDedupBlock(block) {
  if (typeof block !== "string") {
    return { hidden: false, warn: true, text: "⚠️ O servidor do Studio não mandou o resultado do dedup: reinicie o Studio." };
  }
  // ⚠️ não rodou/preset, 🚨 repetição, ↪️ continuação.
  return { hidden: block === "", warn: /[\u26A0\u{1F6A8}\u21AA]/u.test(block), text: block };
}
