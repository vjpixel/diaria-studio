/**
 * scripts/lib/reinscricao-apos-saida.ts (#15827, #16442)
 *
 * Noção única de "confirmou a inscrição no Kit DEPOIS de pedir pra sair" (na
 * Brevo). Sem sinal claro, a saída prevalece; sem como saber, nada é escrito.
 *
 * Sinais, com o registro `active` no Kit:
 *  - `created_at` posterior à saída (cadastro novo), salvo registro criado por
 *    automação nossa (a pessoa não fez nada);
 *  - cancelamento no Kit em dia igual ou posterior ao da saída (store e
 *    snapshots diários): se está ativo agora, foi reativado. A reativação não
 *    muda `created_at` nem dispara `activate`;
 *  - webhook `activate` recebido depois da saída.
 *
 * `ambigua` (o caller não escreve nada no contato): saída sem data, ou
 * registro criado por automação depois dela (o store não diz se a pessoa se
 * inscreveu).
 *
 * Os `activate` só valem com a ingestão de webhooks recente (`ingest_run` no
 * store); sem isso a leitura LANÇA.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_DB_PATH, KIT_WEBHOOK_INGEST_SOURCE } from "./diaria-subscribers-db.ts";
import { appendFileWithRetry } from "./source-runs.ts";
import {
  listSubscriberStateSnapshotDates,
  readSubscriberStateSnapshotFile,
  snapshotRootDefault,
} from "./subscriber-state-snapshot.ts";
import {
  KIT_BEEHIIV_SYNC_SIGNUP_MARKER,
  KIT_ORIGEM_CADASTRO_FIELD_NAME,
  KIT_SCORE_PROMOTION_SIGNUP_MARKER,
} from "./shared/kit-signup-origin.ts";

const AUTOMATED_ORIGINS = new Set([KIT_BEEHIIV_SYNC_SIGNUP_MARKER, KIT_SCORE_PROMOTION_SIGNUP_MARKER]);
/** `activate` disparado pela própria criação automática, não pela pessoa. */
const AUTOMATED_ECHO_MS = 60 * 60 * 1000;
/** A task de ingestão é diária (04:25 BRT): 36h = uma rodada perdida já barra. */
export const WEBHOOK_INGEST_MAX_AGE_MS = 36 * 60 * 60 * 1000;
/** Teto de descadastros por execução, por caminho. Acima disso, nenhum é feito. */
export const MAX_KIT_UNSUBSCRIBES_PER_RUN = 10;

export type AmbiguidadeMotivo = "automacao_pos_saida" | "pedido_sem_data" | "blacklist_sem_evento";

const DEFAULT_AMBIGUOS_PATH = resolve(dirname(dirname(DEFAULT_DB_PATH)), "brevo-diaria/reinscricao-ambigua.jsonl");

/** Lista local (sem e-mail) de quem ficou sem decisão, para o editor resolver. */
export function registrarAmbiguo(
  caminho: string,
  kitSubscriberId: number,
  motivo: AmbiguidadeMotivo,
  path: string = DEFAULT_AMBIGUOS_PATH,
): void {
  try {
    const line = { ts: new Date().toISOString(), caminho, kit_subscriber_id: kitSubscriberId, motivo };
    appendFileWithRetry(path, JSON.stringify(line) + "\n");
  } catch (e) {
    console.error(`aviso: ambíguo do Kit ${kitSubscriberId} não registrado (${(e as Error).message}).`);
  }
}
export type RegistrarAmbiguo = (kitSubscriberId: number, motivo: AmbiguidadeMotivo) => void;

export interface KitInscricao {
  id: number;
  state: string;
  created_at: string;
  email_address: string;
  fields?: Record<string, string | null> | null;
}

/** `received_at` (ISO) dos webhooks `activate` do assinante. Lança se não der pra ler. */
export type ReadKitActivations = (kitSubscriberId: number) => Promise<string[]>;
/** Datas (ISO) em que o assinante foi visto cancelado no Kit. Lança se não der pra ler. */
export type ReadKitCancellations = (kitSubscriberId: number, email: string) => Promise<string[]>;
export type ConferenciaInscricao = "confirmada" | "nao_confirmada" | "ambigua";

/**
 * Falha em qualquer leitura LANÇA (o caller não decide e retenta):
 * não conseguir ler o sinal é diferente de não haver sinal.
 */
export async function conferirInscricaoAposSaida(
  saidaMs: number | null,
  kit: KitInscricao,
  readActivations: ReadKitActivations,
  readCancellations: ReadKitCancellations,
): Promise<ConferenciaInscricao> {
  if (kit.state !== "active") return "nao_confirmada";
  if (saidaMs === null || !Number.isFinite(saidaMs)) return "ambigua";
  const createdMs = Date.parse(kit.created_at);
  const automated = AUTOMATED_ORIGINS.has(kit.fields?.[KIT_ORIGEM_CADASTRO_FIELD_NAME] ?? "");
  if (!automated && createdMs > saidaMs) return "confirmada";
  const exitDay = new Date(saidaMs).toISOString().slice(0, 10);
  const cancelled = await readCancellations(kit.id, kit.email_address);
  if (cancelled.some((at) => at.slice(0, 10) >= exitDay)) return "confirmada";
  const activated = (await readActivations(kit.id)).some((at) => {
    const ms = Date.parse(at);
    if (!(ms > saidaMs)) return false;
    return !automated || !(Math.abs(ms - createdMs) <= AUTOMATED_ECHO_MS);
  });
  if (activated) return "confirmada";
  return automated && createdMs > saidaMs ? "ambigua" : "nao_confirmada";
}

function openStoreReadOnly(dbPath: string): DatabaseSync {
  if (!existsSync(dbPath)) throw new Error("store de assinantes ausente: sinais de inscrição ilegíveis");
  const { DatabaseSync: Ctor } = createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: typeof DatabaseSync;
  };
  return new Ctor(dbPath, { readOnly: true });
}

/** Cancelamentos vistos no store (roster e webhook) e nos snapshots diários. */
export function kitCancellationsFromStore(
  dbPath: string = DEFAULT_DB_PATH,
  snapshotRoot: string = snapshotRootDefault(dirname(dirname(dbPath))),
): ReadKitCancellations {
  const byDate = new Map<string, Set<number>>();
  const cancelledOn = (date: string) => {
    let ids = byDate.get(date);
    if (!ids) {
      const records = readSubscriberStateSnapshotFile(snapshotRoot, date);
      ids = new Set(records.filter((r) => r.state === "cancelled").map((r) => r.id));
      byDate.set(date, ids);
    }
    return ids;
  };
  return async (kitSubscriberId, email) => {
    const db = openStoreReadOnly(dbPath);
    let fromStore: string[];
    try {
      const rows = db
        .prepare(
          `SELECT e.ts AS at FROM identity_alias a
             JOIN event e ON e.subscriber_id = a.subscriber_id AND e.platform = 'kit' AND e.type = 'unsub'
            WHERE a.platform = 'kit' AND (a.external_id = ? OR lower(a.email) = ?)
              AND e.external_event_id LIKE '%:unsub:cancelled:%'
           UNION ALL
           SELECT received_at AS at FROM kit_webhook_event WHERE kit_subscriber_id = ? AND type = 'unsubscribe'`,
        )
        .all(String(kitSubscriberId), email.trim().toLowerCase(), String(kitSubscriberId)) as Array<{ at: string }>;
      fromStore = rows.map((r) => r.at);
    } finally {
      db.close();
    }
    const fromSnapshots = listSubscriberStateSnapshotDates(snapshotRoot).filter((d) => cancelledOn(d).has(kitSubscriberId));
    return [...fromStore, ...fromSnapshots];
  };
}

/** Leitura somente-leitura do store local. Store ausente, ilegível ou sem ingestão recente lança. */
export function kitActivationsFromStore(dbPath: string = DEFAULT_DB_PATH, nowMs?: number): ReadKitActivations {
  return async (kitSubscriberId) => {
    const db = openStoreReadOnly(dbPath);
    try {
      const run = db.prepare("SELECT succeeded_at FROM ingest_run WHERE source = ?").get(KIT_WEBHOOK_INGEST_SOURCE) as
        | { succeeded_at: string }
        | undefined;
      if (!run || !((nowMs ?? Date.now()) - Date.parse(run.succeeded_at) <= WEBHOOK_INGEST_MAX_AGE_MS)) {
        throw new Error("ingestão dos webhooks do Kit sem prova recente");
      }
      const rows = db
        .prepare("SELECT received_at FROM kit_webhook_event WHERE kit_subscriber_id = ? AND type = 'activate'")
        .all(String(kitSubscriberId)) as Array<{ received_at: string }>;
      return rows.map((r) => r.received_at);
    } finally {
      db.close();
    }
  };
}
