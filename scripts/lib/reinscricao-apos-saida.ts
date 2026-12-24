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

const AUTOMATED_ORIGINS = new Set([KIT_BEEHIIV_SYNC_SIGNUP_MARKER, KIT_SCORE_PROMOTION_SIGNUP_MARKER]);
/** `activate` disparado pela própria criação automática, não pela pessoa. */
const AUTOMATED_ECHO_MS = 60 * 60 * 1000;

export interface KitInscricao {
  id: number;
  state: string;
  created_at: string;
  fields?: Record<string, string | null> | null;
}

/** `received_at` (ISO) dos webhooks `activate` do assinante. Lança se não der pra ler. */
export type ReadKitActivations = (kitSubscriberId: number) => Promise<string[]>;

/**
 * `saidaMs` nulo = saída sem data: nada é "depois" dela, devolve `false`.
 * Falha na leitura dos webhooks LANÇA (o caller não decide e retenta):
 * não conseguir ler o sinal é diferente de não haver sinal.
 */
export async function confirmouInscricaoDepoisDaSaida(
  saidaMs: number | null,
  kit: KitInscricao,
  readActivations: ReadKitActivations,
): Promise<boolean> {
  if (saidaMs === null || !Number.isFinite(saidaMs) || kit.state !== "active") return false;
  const createdMs = Date.parse(kit.created_at);
  const automated = AUTOMATED_ORIGINS.has(kit.fields?.[KIT_ORIGEM_CADASTRO_FIELD_NAME] ?? "");
  if (!automated && createdMs > saidaMs) return true;
  return (await readActivations(kit.id)).some((at) => {
    const ms = Date.parse(at);
    if (!(ms > saidaMs)) return false;
    return !automated || !(Math.abs(ms - createdMs) <= AUTOMATED_ECHO_MS);
  });
}

/** Leitura somente-leitura do store local. Store ausente ou ilegível lança. */
export function kitActivationsFromStore(dbPath: string = DEFAULT_DB_PATH): ReadKitActivations {
  return async (kitSubscriberId) => {
    if (!existsSync(dbPath)) throw new Error("store de assinantes ausente: webhooks do Kit ilegíveis");
    const { DatabaseSync: Ctor } = createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: typeof DatabaseSync;
    };
    const db = new Ctor(dbPath, { readOnly: true });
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
