/**
 * clarice-unsub-backfill.ts — reparo one-shot do `unsubscribed` gravado à toa
 * pelo bug do #14414 (#14452).
 *
 * Antes do #14414, `parseBrevoContact` contava as duas listas de
 * `statistics.unsubscriptions` (`{ userUnsubscription: [], adminUnsubscription: [] }`)
 * como 2 eventos e gravava `unsubscribed=1` mesmo com as duas vazias. O upsert
 * do sync (`makeBrevoUpsert`) faz `MAX(unsubscribed, ?)`, de propósito: um
 * registro ou re-run nunca des-suprime opt-out legítimo. Por isso o parse
 * corrigido nunca limpa o 1 antigo, e o contato segue fora das ondas.
 *
 * O store não guarda os eventos crus nem o `listUnsubscribed`, então "sinal
 * real" só se decide relendo o contato na Brevo com o parse novo:
 *
 *   - candidato: `unsubscribed=1` E `email_blacklisted=0`. Toda supressão
 *     explícita do projeto (`markSuppressedNow`, lista de esquecimento) liga
 *     também `email_blacklisted`, e blacklist na Brevo vira `unsubscribed` no
 *     parse; o que sobra só pode vir de evento de unsubscription, de
 *     `listUnsubscribed` ou do bug.
 *   - relê `GET /contacts/{email}`; se o parse novo der `unsubscribed=0`
 *     (sem blacklist, sem evento, sem `listUnsubscribed`), zera a coluna.
 *     Qualquer outra resposta (404, e-mail divergente, erro) mantém a
 *     supressão: na dúvida, o lado conservador.
 *
 * A escrita é o único caminho do projeto que BAIXA `unsubscribed`, e só nesta
 * condição. O `MAX` do upsert continua intacto.
 */

import type { DatabaseSync } from "node:sqlite";
import { parseBrevoContact } from "./brevo-stats.ts";
import { makeForgetMatcher, recomputeDerived } from "./clarice-db.ts";
import { isTestAccount } from "./cohorts.ts";
import { pool } from "./pool.ts";

/** Resposta de `GET /contacts/{email}` como `brevoGet` devolve (404 vem como `status: 404`). */
export interface BrevoContactResponse {
  status: number;
  body: unknown;
}

export type UnsubRepairVerdict =
  /** a Brevo não tem sinal real de descadastro: zera `unsubscribed` */
  | "clear"
  /** blacklist, evento de unsubscription ou `listUnsubscribed`: mantém */
  | "keep-real-signal"
  /** contato não existe (mais) na Brevo: não dá para provar nada, mantém */
  | "keep-not-found"
  /** a resposta é de outro e-mail: mantém (defensivo) */
  | "keep-email-mismatch";

/** E-mails candidatos ao reparo, em ordem estável. Exclui esquecidos (#13573) e contas de teste (#2895). */
export function listUnsubBackfillCandidates(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT email FROM clarice_users
        WHERE unsubscribed = 1 AND COALESCE(email_blacklisted, 0) = 0
        ORDER BY email`,
    )
    .all() as Array<{ email: string }>;
  const isForgotten = makeForgetMatcher(db);
  return rows.map((r) => r.email).filter((e) => !!e && !isTestAccount(e) && !isForgotten(e));
}

/** Decide, a partir da releitura na Brevo, se a supressão do candidato é espúria. */
export function decideUnsubRepair(email: string, res: BrevoContactResponse): UnsubRepairVerdict {
  const body = res.body as Record<string, any> | null | undefined;
  if (res.status === 404 || !body || typeof body !== "object" || typeof body.email !== "string") {
    return "keep-not-found";
  }
  const cols = parseBrevoContact(body);
  if (cols.email !== email.trim().toLowerCase()) return "keep-email-mismatch";
  return cols.unsubscribed === 1 ? "keep-real-signal" : "clear";
}

/**
 * Zera `unsubscribed` de um candidato. A condição repete o critério de
 * candidato, então uma linha que ganhou blacklist entre a seleção e a escrita
 * não é tocada. Não mexe em `send_eligible`: quem recalcula é o
 * `recomputeDerived` que `runUnsubBackfill` roda no fim.
 */
export function clearSpuriousUnsub(db: DatabaseSync, email: string, nowIso: string): boolean {
  const r = db
    .prepare(
      `UPDATE clarice_users SET unsubscribed = 0, updated_at = ?
        WHERE email = ? AND unsubscribed = 1 AND COALESCE(email_blacklisted, 0) = 0`,
    )
    .run(nowIso, email);
  return Number(r.changes) > 0;
}

export interface UnsubBackfillDeps {
  db: DatabaseSync;
  /** Relê o contato na Brevo (`GET /contacts/{email}`). Omitido = só mede o store, sem rede. */
  fetchContact?: (email: string) => Promise<BrevoContactResponse>;
  /** Grava o reparo. Sem `fetchContact`, é ignorado. */
  apply?: boolean;
  concurrency?: number;
  /** Processa só os N primeiros candidatos (0/ausente = todos). */
  limit?: number;
  nowIso?: string;
  /** Erro que aborta o lote (ex.: rate limit da conta), em vez de só contar. */
  isFatal?: (e: unknown) => boolean;
}

export interface UnsubBackfillReport {
  mode: "measure" | "check" | "apply";
  candidates: number;
  /** candidatos hoje com `send_eligible=0` (os que o bug efetivamente tira das ondas) */
  candidates_ineligible: number;
  checked: number;
  clear: number;
  keep_real_signal: number;
  keep_not_found: number;
  keep_email_mismatch: number;
  errors: number;
  aborted: string | null;
  /** linhas gravadas com `unsubscribed=0` (só no modo apply) */
  cleared: number;
  /** linhas com `send_eligible` recalculado pelo `recomputeDerived` (só no apply com escrita) */
  derived_recomputed: number | null;
}

export async function runUnsubBackfill(deps: UnsubBackfillDeps): Promise<UnsubBackfillReport> {
  const { db } = deps;
  const all = listUnsubBackfillCandidates(db);
  const ineligibleStmt = db.prepare(
    "SELECT COALESCE(send_eligible, 1) AS s FROM clarice_users WHERE email = ?",
  );
  const candidatesIneligible = all.filter(
    (e) => (ineligibleStmt.get(e) as { s: number } | undefined)?.s === 0,
  ).length;

  const mode: UnsubBackfillReport["mode"] = !deps.fetchContact ? "measure" : deps.apply ? "apply" : "check";
  const report: UnsubBackfillReport = {
    mode,
    candidates: all.length,
    candidates_ineligible: candidatesIneligible,
    checked: 0,
    clear: 0,
    keep_real_signal: 0,
    keep_not_found: 0,
    keep_email_mismatch: 0,
    errors: 0,
    aborted: null,
    cleared: 0,
    derived_recomputed: null,
  };
  if (!deps.fetchContact) return report;

  const fetchContact = deps.fetchContact;
  const targets = deps.limit && deps.limit > 0 ? all.slice(0, deps.limit) : all;
  const toClear: string[] = [];

  await pool(targets, Math.max(1, deps.concurrency ?? 4), async (email) => {
    if (report.aborted) return;
    let res: BrevoContactResponse;
    try {
      res = await fetchContact(email);
    } catch (e) {
      if (deps.isFatal?.(e)) {
        report.aborted ??= (e as Error).message;
        return;
      }
      report.errors++;
      return;
    }
    report.checked++;
    const v = decideUnsubRepair(email, res);
    if (v === "clear") {
      report.clear++;
      toClear.push(email);
    } else if (v === "keep-real-signal") report.keep_real_signal++;
    else if (v === "keep-not-found") report.keep_not_found++;
    else report.keep_email_mismatch++;
  });

  if (mode === "apply" && toClear.length > 0) {
    const nowIso = deps.nowIso ?? new Date().toISOString();
    db.exec("BEGIN");
    try {
      for (const email of toClear) if (clearSpuriousUnsub(db, email, nowIso)) report.cleared++;
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    report.derived_recomputed = recomputeDerived(db);
  }
  return report;
}
