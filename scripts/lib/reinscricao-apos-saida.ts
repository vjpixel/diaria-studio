/**
 * scripts/lib/reinscricao-apos-saida.ts (#15827, #16442)
 *
 * Noção única de "confirmou a inscrição no Kit DEPOIS de pedir pra sair" (na
 * Brevo). Sem sinal claro, a saída prevalece.
 *
 * Sinais, com o registro `active` no Kit:
 *  - `created_at` posterior à saída (cadastro novo), salvo registro criado por
 *    automação nossa (a pessoa não fez nada);
 *  - webhook `activate` recebido depois da saída (`kit_webhook_event`), que não
 *    depende do `created_at` mudar numa reativação.
 *
 * Registro criado por automação DEPOIS da saída: ela prevalece, salvo
 * inscrição da própria pessoa no store (Beehiiv); se o store não distingue,
 * o resultado é `ambigua` e o caller não escreve nada no contato.
 *
 * Limites: os webhooks existem desde 21/10/2026 e chegam pela ingestão
 * agendada; não está verificado que o Kit dispare `activate` ao reativar um
 * registro cancelado.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_DB_PATH } from "./diaria-subscribers-db.ts";
import {
  KIT_BEEHIIV_SYNC_SIGNUP_MARKER,
  KIT_ORIGEM_CADASTRO_FIELD_NAME,
  KIT_SCORE_PROMOTION_SIGNUP_MARKER,
} from "./shared/kit-signup-origin.ts";
import { BREVO_DIARIA_PROMOCAO_SCORE_UTM } from "./shared/utm-registry.ts";

const AUTOMATED_ORIGINS = new Set([KIT_BEEHIIV_SYNC_SIGNUP_MARKER, KIT_SCORE_PROMOTION_SIGNUP_MARKER]);
/** `activate` disparado pela própria criação automática, não pela pessoa. */
const AUTOMATED_ECHO_MS = 60 * 60 * 1000;

export interface KitInscricao {
  id: number;
  state: string;
  created_at: string;
  email_address: string;
  fields?: Record<string, string | null> | null;
}

/** `received_at` (ISO) dos webhooks `activate` do assinante. Lança se não der pra ler. */
export type ReadKitActivations = (kitSubscriberId: number) => Promise<string[]>;

/** O que o store sabe de uma inscrição da própria pessoa posterior à saída. */
export type OwnSignup = "propria" | "nenhuma" | "ambigua";
/** Lança se não der pra ler. `kitCreatedMs` = quando a automação criou o registro. */
export type ReadOwnSignup = (email: string, saidaMs: number, kitCreatedMs: number) => Promise<OwnSignup>;
export type ConferenciaInscricao = "confirmada" | "nao_confirmada" | "ambigua";

/**
 * `saidaMs` nulo = saída sem data: nada é "depois" dela, `nao_confirmada`.
 * Falha em qualquer leitura LANÇA (o caller não decide e retenta):
 * não conseguir ler o sinal é diferente de não haver sinal.
 */
export async function conferirInscricaoAposSaida(
  saidaMs: number | null,
  kit: KitInscricao,
  readActivations: ReadKitActivations,
  readOwnSignup: ReadOwnSignup,
): Promise<ConferenciaInscricao> {
  if (saidaMs === null || !Number.isFinite(saidaMs) || kit.state !== "active") return "nao_confirmada";
  const createdMs = Date.parse(kit.created_at);
  const automated = AUTOMATED_ORIGINS.has(kit.fields?.[KIT_ORIGEM_CADASTRO_FIELD_NAME] ?? "");
  if (!automated && createdMs > saidaMs) return "confirmada";
  const activated = (await readActivations(kit.id)).some((at) => {
    const ms = Date.parse(at);
    if (!(ms > saidaMs)) return false;
    return !automated || !(Math.abs(ms - createdMs) <= AUTOMATED_ECHO_MS);
  });
  if (activated) return "confirmada";
  if (!automated || !(createdMs > saidaMs)) return "nao_confirmada";
  const own = await readOwnSignup(kit.email_address, saidaMs, createdMs);
  return own === "propria" ? "confirmada" : own === "ambigua" ? "ambigua" : "nao_confirmada";
}

function openStoreReadOnly(dbPath: string): DatabaseSync {
  if (!existsSync(dbPath)) throw new Error("store de assinantes ausente: sinais de inscrição ilegíveis");
  const { DatabaseSync: Ctor } = createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: typeof DatabaseSync;
  };
  return new Ctor(dbPath, { readOnly: true });
}

/**
 * Só o evento `subscribe` da Beehiiv serve: o do Kit é a própria criação
 * automática e o da Brevo é a nossa ingestão. O store não grava QUEM criou o
 * registro, então só conta como da pessoa o que tem `utm_source` de funil; a
 * promoção por score (marcador próprio ou `origem_original` in-band), registro
 * sem `utm_source` e store sem foto posterior à cópia são `ambigua`.
 */
export function kitOwnSignupFromStore(dbPath: string = DEFAULT_DB_PATH): ReadOwnSignup {
  return async (email, saidaMs, kitCreatedMs) => {
    const db = openStoreReadOnly(dbPath);
    try {
      const rows = db
        .prepare(
          `SELECT s.subscriber_id AS id, s.utm_source, s.utm_medium, s.updated_at FROM identity_alias a
             JOIN subscription s ON s.subscriber_id = a.subscriber_id AND s.platform = 'beehiiv'
            WHERE a.platform = 'beehiiv' AND lower(a.email) = ?`,
        )
        .all(email.trim().toLowerCase()) as Array<{
        id: number;
        utm_source: string | null;
        utm_medium: string | null;
        updated_at: string;
      }>;
      let seen = false;
      let ambiguous = false;
      for (const row of rows) {
        if (Date.parse(row.updated_at) >= kitCreatedMs) seen = true;
        const events = db
          .prepare("SELECT ts FROM event WHERE subscriber_id = ? AND platform = 'beehiiv' AND type = 'subscribe'")
          .all(row.id) as Array<{ ts: string }>;
        if (!events.some((e) => Date.parse(e.ts) > saidaMs)) continue;
        const recreated = db
          .prepare("SELECT 1 FROM subscriber_attribute WHERE subscriber_id = ? AND platform = 'beehiiv' AND key = 'origem_original'")
          .get(row.id);
        const promoted =
          row.utm_source === BREVO_DIARIA_PROMOCAO_SCORE_UTM.source &&
          row.utm_medium === BREVO_DIARIA_PROMOCAO_SCORE_UTM.medium;
        if (row.utm_source && !promoted && !recreated) return "propria";
        ambiguous = true;
      }
      return ambiguous || !seen ? "ambigua" : "nenhuma";
    } finally {
      db.close();
    }
  };
}

/** Leitura somente-leitura do store local. Store ausente ou ilegível lança. */
export function kitActivationsFromStore(dbPath: string = DEFAULT_DB_PATH): ReadKitActivations {
  return async (kitSubscriberId) => {
    const db = openStoreReadOnly(dbPath);
    try {
      const rows = db
        .prepare("SELECT received_at FROM kit_webhook_event WHERE kit_subscriber_id = ? AND type = 'activate'")
        .all(String(kitSubscriberId)) as Array<{ received_at: string }>;
      return rows.map((r) => r.received_at);
    } finally {
      db.close();
    }
  };
}
