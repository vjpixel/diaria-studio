#!/usr/bin/env node
/**
 * meta-publicos-remove-cancelados.ts (#16533) — tira dos públicos de lista da
 * Meta quem cancelou a newsletter (decisão do editor de 23/12/2026).
 *
 *   npx tsx scripts/meta-publicos-remove-cancelados.ts            # simula: só lê
 *   npx tsx scripts/meta-publicos-remove-cancelados.ts --write    # remove
 *   ... --write --reenviar   # reenvia todos (depois de subir lista num público existente)
 *
 * Cada público recebe no máximo um envio a cada 7 dias de calendário (UTC),
 * contados da última remoção confirmada (`data/meta-publicos/ultima-remocao.json`),
 * para não reiniciar o aprendizado dos conjuntos de anúncios. Falha não conta.
 * `--reenviar` ignora o intervalo. Data ausente, ilegível ou no futuro: envia.
 * O pedido de exclusão (`lgpd-forget`) remove na hora, sem este intervalo.
 *
 * Passo da task `Diaria-Kit-Roster-Ingest`; com `--write` só age se
 * `meta_ads.remocao_cancelados.enabled` for `true` em platform.config.json.
 *
 * Quem cancelou: Kit ao vivo (`cancelled`/`complained`) mais o store
 * (`diaria-subscribers.db`: Kit, Beehiiv `inactive`, Brevo `unsubscribed`).
 * NUNCA sai quem está na base: `active`/`inactive` (confirmação pendente) no
 * Kit ao vivo, ou `active` na Brevo diária sem registro no Kit. Quem está no
 * Kit é decidido pelo Kit: a promoção tira da lista da Brevo sem bloquear, e o
 * store segue `active` lá. Bounce no Kit não é cancelamento. Na Brevo, porém,
 * `emailBlacklisted` entra no store como `unsubscribed`
 * (`lib/brevo-subscribers-ingest.ts`) e pode incluir bounce, que aqui conta como
 * saída. O Beehiiv é arquivo: o `active` dele não vale como assinatura.
 *
 * Voltou a assinar: o registro local sai, e um novo cancelamento remove de
 * novo. A pessoa NÃO é recolocada na lista por este script.
 *
 * O registro (`data/meta-publicos/removidos.json`) guarda só, por público, o
 * SHA-256 de quem segue cancelado e já teve a remoção confirmada. Quem pediu
 * exclusão (registro de `lgpd-forget`) segue `cancelled` no Kit: a remoção é
 * reenviada a cada envio do job e o hash dele NUNCA é gravado.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { DEFAULT_DB_PATH, openDiariaSubscribersDb } from "./lib/diaria-subscribers-db.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { listAllKitSubscribers, type KitSubscriberSummary } from "./lib/kit-subscribers.ts";
import { loadForgetGuard, normalizeForgetEmail, redactEmails, type ForgetGuard } from "./lib/lgpd-forget-ledger.ts";
import { META_ADS_AD_ACCOUNT_ID } from "./lib/meta-ads-ingest.ts";
import {
  META_LAST_REMOVAL_STATE,
  META_REMOVAL_INTERVAL_DAYS,
  META_REMOVED_STATE,
  META_TOKEN_ENVS,
  metaEmailHash,
  metaToken,
  readMetaPublicosConfig,
  readRemovedState,
  removeFromAudience,
  resolveListAudiences,
  type MetaPublicosConfig,
} from "./lib/meta-publicos.ts";
refuseDryRunEntrypoint(import.meta.url, "meta-publicos-remove-cancelados.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_STATE_PATH = resolve(ROOT, "data", META_REMOVED_STATE);

export interface StoreRow {
  subscriberId: number;
  email: string | null;
  platform: string | null;
  status: string | null;
}

const STORE_EXIT: Record<string, ReadonlySet<string>> = {
  kit: new Set(["cancelled", "complained"]),
  beehiiv: new Set(["inactive"]),
  brevo_diaria: new Set(["unsubscribed"]),
};
const KIT_LIVE = new Set(["active", "inactive"]);

export interface Cancelados {
  /** Hashes de quem cancelou e não está na base. */
  cancelled: Set<string>;
  /** Parte de `cancelled` que pediu exclusão: remover, mas não registrar. */
  forgotten: Set<string>;
  /** Hashes de quem está na base. */
  live: Set<string>;
  /** Cancelou num lugar e segue assinando em outro (não é removido). */
  vetoed: number;
}

/** Puro. A comparação de pessoa usa a normalização do Gmail; o hash vai nas duas formas. */
export function computeCancelados(
  rows: readonly StoreRow[],
  kit: readonly Pick<KitSubscriberSummary, "email_address" | "state">[],
  isForgotten: (email: string) => boolean = () => false,
): Cancelados {
  const liveKeys = new Set(kit.filter((s) => KIT_LIVE.has(s.state)).map((s) => normalizeForgetEmail(s.email_address)));
  const exited = new Map<string, Set<string>>(); // chave -> endereços como vistos
  const addExit = (email: string) => {
    const key = normalizeForgetEmail(email);
    exited.set(key, (exited.get(key) ?? new Set()).add(email.trim().toLowerCase()));
  };
  for (const s of kit) if (STORE_EXIT.kit.has(s.state)) addExit(s.email_address);

  const people = new Map<number, { emails: Set<string>; exit: boolean; live: boolean }>();
  for (const row of rows) {
    const person = people.get(row.subscriberId) ?? { emails: new Set<string>(), exit: false, live: false };
    people.set(row.subscriberId, person);
    if (row.email) person.emails.add(row.email);
    if (row.platform && row.status) {
      if (STORE_EXIT[row.platform]?.has(row.status)) person.exit = true;
      if (row.platform === "brevo_diaria" && row.status === "active") person.live = true;
    }
  }
  // Só quem SAIU no Kit perde o veto: `bounced` ou outro estado não é cancelamento.
  const kitExits = new Set(kit.filter((s) => STORE_EXIT.kit.has(s.state)).map((s) => normalizeForgetEmail(s.email_address)));
  for (const { emails, live } of people.values()) {
    const keys = [...emails].map(normalizeForgetEmail);
    // `live` = Brevo diária; só não vale para quem cancelou no Kit.
    if ((live && !keys.some((k) => kitExits.has(k))) || keys.some((k) => liveKeys.has(k))) {
      for (const e of emails) liveKeys.add(normalizeForgetEmail(e));
    }
  }
  for (const { emails, exit } of people.values()) if (exit) for (const e of emails) addExit(e);

  const out: Cancelados = { cancelled: new Set(), forgotten: new Set(), live: new Set(), vetoed: 0 };
  const hashes = (email: string) => [metaEmailHash(email), metaEmailHash(normalizeForgetEmail(email))];
  for (const [key, emails] of exited) {
    if (liveKeys.has(key)) {
      out.vetoed++;
      continue;
    }
    const forgotten = [...emails].some(isForgotten);
    for (const e of emails) {
      for (const h of hashes(e)) {
        out.cancelled.add(h);
        if (forgotten) out.forgotten.add(h);
      }
    }
  }
  const liveEmails = [...kit.map((s) => s.email_address), ...[...people.values()].flatMap((p) => [...p.emails])];
  for (const e of liveEmails) if (liveKeys.has(normalizeForgetEmail(e))) for (const h of hashes(e)) out.live.add(h);
  return out;
}

function readRows(dbPath: string): StoreRow[] {
  const db = openDiariaSubscribersDb(dbPath);
  try {
    return db
      .prepare(
        `SELECT a.subscriber_id AS subscriberId, a.email AS email, s.platform AS platform, s.status AS status
           FROM identity_alias a LEFT JOIN subscription s ON s.subscriber_id = a.subscriber_id`,
      )
      .all() as unknown as StoreRow[];
  } finally {
    db.close();
  }
}

const DAY_MS = 86_400_000;
/** Dia de calendário (UTC): a task diária não escorrega para o 8º dia por segundos. */
const dayOf = (ms: number) => Math.floor(ms / DAY_MS);

/** Ilegível não para o job (só perde o intervalo): devolve vazio e avisa. */
function readLastRemovals(path: string, log: (line: string) => void): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // cai no aviso
  }
  log("AVISO: registro da última remoção ilegível; enviando sem intervalo.");
  return {};
}

/** Data (AAAA-MM-DD) a partir da qual o público volta a receber; `null` = pode agora. */
function waitUntil(id: string, last: unknown, now: Date, log: (line: string) => void): string | null {
  if (last === undefined) return null;
  const at = typeof last === "string" ? Date.parse(last) : Number.NaN;
  if (Number.isNaN(at) || at > now.getTime()) {
    log(`AVISO: público ${id}: data da última remoção ilegível ou no futuro; enviando sem intervalo.`);
    return null;
  }
  const next = dayOf(at) + META_REMOVAL_INTERVAL_DAYS;
  return dayOf(now.getTime()) >= next ? null : new Date(next * DAY_MS).toISOString().slice(0, 10);
}

export interface RemoveCanceladosDeps {
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  dbPath?: string;
  statePath?: string;
  config?: MetaPublicosConfig;
  forgetGuard?: ForgetGuard;
  listKit?: (apiKey: string) => Promise<Pick<KitSubscriberSummary, "email_address" | "state">[]>;
  fetchImpl?: typeof fetch;
}

export async function main(argv: string[] = process.argv.slice(2), deps: RemoveCanceladosDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(`[meta-publicos] ${line}`));
  const unknown = argv.filter((a) => a !== "--write" && a !== "--reenviar");
  if (unknown.length > 0) {
    log("argumento não aceito (só --write e --reenviar); nada foi feito.");
    return 2;
  }
  const write = argv.includes("--write");
  const config = deps.config ?? readMetaPublicosConfig(resolve(ROOT, "platform.config.json"));
  if (write && !config.removeCancelled) {
    log("desligado (meta_ads.remocao_cancelados.enabled); quem cancelou NÃO está sendo tirado das listas.");
    return 0;
  }
  if (!deps.env) loadProjectEnv();
  const env = deps.env ?? process.env;
  const token = metaToken(env);
  const kitKey = env.KIT_API_KEY;
  if (!token || !kitKey) {
    log(`faltam variáveis: ${[!kitKey && "KIT_API_KEY", !token && META_TOKEN_ENVS.join(" ou ")].filter(Boolean).join(", ")}; nada foi feito.`);
    return 1;
  }
  const dbPath = deps.dbPath ?? DEFAULT_DB_PATH;
  // Abrir criaria um store vazio: ausência é falha, não "ninguém cancelou".
  if (!existsSync(dbPath)) {
    log("store de assinantes ausente; nada foi feito.");
    return 1;
  }
  const statePath = deps.statePath ?? DEFAULT_STATE_PATH;
  const state = readRemovedState(statePath);
  const listKit = deps.listKit ?? ((apiKey: string) => listAllKitSubscribers({ apiKey }, { status: "all" }));
  const kit = await listKit(kitKey);
  // Sem a base ao vivo não há quem proteger: não remover ninguém.
  if (!kit.some((s) => KIT_LIVE.has(s.state))) {
    log("o Kit não devolveu nenhum assinante na base; nada foi feito.");
    return 1;
  }
  // Registro ilegível ou sem a chave LANÇA: gravaria o hash de quem pediu exclusão.
  const guard = deps.forgetGuard ?? loadForgetGuard();
  const { cancelled, forgotten, live, vetoed } = computeCancelados(readRows(dbPath), kit, guard.isForgotten);
  const audiences = await resolveListAudiences({ accountId: META_ADS_AD_ACCOUNT_ID, token, configIds: config.listIds, ignoredIds: config.ignoredIds, fetchImpl: deps.fetchImpl });
  log(`${cancelled.size} hash(es) de quem cancelou; ${vetoed} endereço(s) com cancelamento seguem na base e ficam; ${audiences.ids.length} público(s) de lista.`);

  const returned = new Set(Object.values(state).flat().filter((h) => live.has(h)));
  if (returned.size > 0) {
    log(`${returned.size} hash(es) voltaram a assinar: não são recolocados na lista (entram na próxima que o editor subir).`);
  }

  let bad = audiences.pending.length;
  for (const p of audiences.pending) log(`PENDÊNCIA: ${p.detail}`);
  const next: Record<string, string[]> = { ...state };
  const lastPath = resolve(dirname(statePath), basename(META_LAST_REMOVAL_STATE));
  const last = readLastRemovals(lastPath, log);
  const now = (deps.now ?? (() => new Date()))();
  const resend = argv.includes("--reenviar");
  const persist = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, JSON.stringify(value));
  };
  for (const id of audiences.ids) {
    // Sai do registro quem voltou a assinar (ou não aparece mais) e quem pediu exclusão.
    const done = (state[id] ?? []).filter((h) => cancelled.has(h) && !forgotten.has(h));
    const skip = new Set(resend ? [] : done);
    const todo = [...cancelled].filter((h) => !skip.has(h));
    if (!write) {
      log(`público ${id}: ${todo.length} a remover (simulação).`);
      continue;
    }
    // `--reenviar` zera registro e data ANTES de enviar: se falhar, a próxima rodada repete.
    next[id] = resend ? [] : done;
    if (resend) {
      delete last[id];
      persist(statePath, next);
      persist(lastPath, last);
    }
    const until = resend || todo.length === 0 ? null : waitUntil(id, last[id], now, log);
    if (until) {
      log(`público ${id}: ${todo.length} hash(es) aguardando o intervalo; próxima remoção a partir de ${until}.`);
      persist(statePath, next);
      continue;
    }
    try {
      const { unconfirmed } = todo.length > 0 ? await removeFromAudience(id, todo, token, deps.fetchImpl) : { unconfirmed: 0 };
      if (unconfirmed > 0) {
        bad++;
        log(`PENDÊNCIA: público ${id}: resposta sem num_received, sem confirmação; nada registrado, repete na próxima rodada.`);
      } else {
        next[id] = [...new Set([...done, ...todo.filter((h) => !forgotten.has(h))])];
        if (todo.length > 0) last[id] = now.toISOString();
        log(`público ${id}: pedido de remoção aceito para ${todo.length} hash(es).`);
      }
    } catch (e) {
      bad++;
      log(`FALHA no público ${id}: ${redactEmails((e as Error).message)}`);
    }
    persist(statePath, next);
    persist(lastPath, last);
  }
  if (bad > 0) {
    log(`INCOMPLETO: ${bad} pendência(s) ou falha(s).`);
    return 1;
  }
  return 0;
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`[meta-publicos] falhou: ${redactEmails((e as Error).message)}`);
      process.exit(1);
    },
  );
}
