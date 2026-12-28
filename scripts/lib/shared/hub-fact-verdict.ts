/** Gate do fact-checker `mode:hub`, sem dependências (importado pelo portão de merge). */

// ---------------------------------------------------------------------------
// recomputeHubFactGate (#5060 fleet review item 3) — recálculo determinístico
// do gate BLOQUEANTE do fact-checker em `mode: "hub"`.
// ---------------------------------------------------------------------------

/** Subconjunto de `claims[]` no output do fact-checker (`mode: "hub"`,
 * `.claude/agents/fact-checker.md` Passo 6) relevante pro gate — só
 * `claim_id`/`verdict` importam pra aritmética, o resto (`text`,
 * `source_url`, etc.) é irrelevante aqui. */
export interface HubFactGateClaim {
  claim_id: string;
  verdict: "SUSTAINED" | "DIVERGENT" | "NOT_FOUND_IN_SOURCE" | "SOURCE_UNREACHABLE" | "INFERRED";
  /** #17126: de onde saiu o veredito. Ausente em relatório antigo. */
  origin?: HubVerdictOrigin;
  source_url?: string | null;
  /** Trecho literal da fonte; exigido para valer como `source_read` (#17133). */
  source_text?: string | null;
}

/** Só `source_read` com URL http(s) e `source_text` conta como fonte lida; o resto gera aviso (#17126, #17133). */
export const HUB_VERDICT_ORIGINS = [
  "source_read",
  "page_summary",
  "inherited",
  "edition_only",
  "url_date",
  "not_read",
] as const;

export type HubVerdictOrigin = (typeof HUB_VERDICT_ORIGINS)[number];

export interface HubSourceWarning {
  claim_id: string;
  /** `unrecorded` = campo ausente ou valor desconhecido. `inferred` = verdict
   * INFERRED, que não tem fonte própria a ler (#17140). */
  origin: Exclude<HubVerdictOrigin, "source_read"> | "unrecorded" | "inferred";
}

// A página da própria edição não é a fonte, diga o agente o que disser.
const EDITION_URL_RE = /^https?:\/\/(?:www\.)?(?:diar\.ia\.br|diaria\.beehiiv\.com)\/p\//i;

function hasSourceEvidence(claim: HubFactGateClaim): boolean {
  const { source_url: url, source_text: text } = claim;
  return typeof url === "string" && /^https?:\/\/[^\s/]/i.test(url) && typeof text === "string" && text.trim() !== "";
}

/**
 * Vereditos sem a fonte lida (#17126, decisão do editor de 26/12/2026). Só
 * aviso: nunca entra em `blocked`.
 */
export function hubSourceWarnings(claims: HubFactGateClaim[]): HubSourceWarning[] {
  const warnings: HubSourceWarning[] = [];
  for (const claim of claims) {
    let origin: HubSourceWarning["origin"] | "source_read" =
      HUB_VERDICT_ORIGINS.find((o) => o === claim?.origin) ?? "unrecorded";
    if (origin === "source_read") {
      if (EDITION_URL_RE.test(String(claim.source_url ?? ""))) origin = "edition_only";
      else if (!hasSourceEvidence(claim)) origin = "not_read";
    }
    if (origin !== "source_read") {
      warnings.push({ claim_id: claim?.claim_id, origin: claim?.verdict === "INFERRED" ? "inferred" : origin });
    }
  }
  return warnings;
}

/** Uma linha agrupada por origem, ou `null` sem aviso. INFERRED sai à parte, no fim (#17140). */
export function formatHubSourceWarnings(warnings: HubSourceWarning[]): string | null {
  const byOrigin = new Map<string, string[]>();
  const inferred: string[] = [];
  for (const w of warnings) {
    if (w.origin === "inferred") inferred.push(w.claim_id);
    else byOrigin.set(w.origin, [...(byOrigin.get(w.origin) ?? []), w.claim_id]);
  }
  const parts: string[] = [];
  if (byOrigin.size > 0) {
    const groups = [...byOrigin].map(([origin, ids]) => `${origin}: ${ids.join(", ")}`);
    parts.push(`${warnings.length - inferred.length} veredito(s) sem fonte lida (${groups.join("; ")})`);
  }
  if (inferred.length > 0) parts.push(`${inferred.length} claim(s) INFERRED, sem fonte própria (${inferred.join(", ")})`);
  return parts.length > 0 ? parts.join("; ") : null;
}

/** Subconjunto de `contradictions[]` relevante pro gate. `resolvable_with_source_url`
 * é aceito no tipo (o output do agente sempre carrega o campo, é dado útil
 * pro editor triar) mas **deliberadamente não entra na aritmética** — ver
 * docstring de `recomputeHubFactGate` abaixo e `.claude/agents/fact-checker.md`
 * Passo 5. */
export interface HubFactGateContradiction {
  claim_id: string;
  resolvable_with_source_url: string | null;
}

export interface HubFactGateResult {
  blocked: boolean;
  blocking_items: string[];
}

/**
 * Recalcula `gate.blocked`/`gate.blocking_items` deterministicamente a
 * partir do JSON que o agente `fact-checker` (`mode: "hub"`) produz — mesma
 * disciplina do #573 (`resolveBeehiivState`/`resolveLinkedInState` em
 * `scripts/lib/publish-state.ts`): o Passo 5 de `.claude/agents/fact-checker.md`
 * descreve uma regra 100% mecânica (aritmética sobre `claims[]`/
 * `contradictions[]`/`approved_claim_ids`) que o LLM calcula sozinho antes de
 * gravar o output — exatamente o tipo de afirmação de estado que não deve
 * ser confiada sem revalidação em TS. Um erro de contagem do agente passaria
 * sem detecção se o CALLER só lesse `gate.blocked` do JSON.
 *
 * **Contrato: o CALLER roda isto sobre o output do agente e trata o
 * resultado daqui — não o `gate.blocked` que o agente escreveu — como
 * autoritativo** antes de decidir bloquear/liberar um build ou deploy de hub.
 * Call site real desde #5102: `scripts/build-hub-page.ts --check-facts`
 * (`decideHubFactCheckGate`/`runFactCheckGate`) chama exatamente isto sobre
 * `data/hub-fact-check/{slug}-report.json` quando esse relatório é mais
 * recente que o manifesto atual — ver "Parcialmente conectado" no prompt do
 * fact-checker pro que ainda falta (dispatch automático do AGENTE em si).
 *
 * Regra (espelha `.claude/agents/fact-checker.md` Passo 5, pós-#5060 fleet
 * review item 2 — a condição `resolvable_with_source_url: null` FOI REMOVIDA
 * do predicado de bloqueio de contradição):
 * - bloqueia se existir qualquer claim com `verdict` ≠ `SUSTAINED`/`INFERRED`
 *   E `claim_id` ausente de `approvedClaimIds`.
 * - bloqueia se existir QUALQUER entrada em `contradictions` cujo `claim_id`
 *   esteja ausente de `approvedClaimIds` — independente de
 *   `resolvable_with_source_url`. Achar uma fonte que resolve qual versão é
 *   correta não prova que a prosa errada foi removida da página (o agente
 *   não tem `Edit`/`Bash`) — só o editor, via aprovação explícita, destrava.
 *
 * Pure — nunca lança, `approvedClaimIds` já resolvido pelo caller (o
 * `{approvals_path}` em si é I/O de arquivo, fora do escopo deste helper —
 * mesma separação leitura/aritmética de `checkHubFacts` acima).
 */
export function recomputeHubFactGate(
  claims: HubFactGateClaim[],
  contradictions: HubFactGateContradiction[],
  approvedClaimIds: string[],
): HubFactGateResult {
  const approved = new Set(approvedClaimIds);
  const blockingItems: string[] = [];
  for (const claim of claims) {
    if (claim.verdict !== "SUSTAINED" && claim.verdict !== "INFERRED" && !approved.has(claim.claim_id)) {
      blockingItems.push(claim.claim_id);
    }
  }
  for (const contradiction of contradictions) {
    if (!approved.has(contradiction.claim_id)) {
      blockingItems.push(contradiction.claim_id);
    }
  }
  return { blocked: blockingItems.length > 0, blocking_items: blockingItems };
}
