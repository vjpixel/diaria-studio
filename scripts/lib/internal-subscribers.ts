/**
 * Pessoa interna ou de teste no store `diaria-subscribers` (#17849).
 *
 * As consultas de métrica devolvem 1 e-mail por linha, e o filtro delas decide
 * por esse e-mail. Como a mesma pessoa tem vários em `identity_alias`, a regra
 * é: QUALQUER e-mail dela, de qualquer plataforma, interno ou de teste, exclui
 * a pessoa. A consulta usa o e-mail daqui no lugar do seu, e o filtro tira.
 */
import type { DatabaseSync } from "node:sqlite";
import { INTERNAL_EMAILS, isTestAccount } from "./cohorts.ts";
import { allRows } from "./sqlite-rows.ts";

const INTERNAL = new Set(INTERNAL_EMAILS.map((e) => e.trim().toLowerCase()));

/** `subscriber_id` para um e-mail interno/de teste dele; só quem tem algum. */
export function loadInternalSubscriberEmails(db: DatabaseSync): Map<number, string> {
  const rows = allRows<{ subscriber_id: number; email: string }>(db
    .prepare("SELECT subscriber_id, email FROM identity_alias WHERE email IS NOT NULL"));
  const out = new Map<number, string>();
  for (const { subscriber_id, email } of rows) {
    if (INTERNAL.has(email.trim().toLowerCase()) || isTestAccount(email)) out.set(subscriber_id, email);
  }
  return out;
}
