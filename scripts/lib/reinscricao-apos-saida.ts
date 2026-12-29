/**
 * scripts/lib/reinscricao-apos-saida.ts (#15827, #16442)
 *
 * Noção única de "confirmou a inscrição no Kit DEPOIS de pedir pra sair" (na
 * Brevo). Sem sinal claro, a saída prevalece; sem como saber, nada é escrito.
 *
 * Sinais, com o registro `active` no Kit:
 *  - `created_at` posterior à saída (cadastro novo), salvo registro criado por
 *    automação nossa (a pessoa não fez nada);
 *  - cancelamento visto no Kit depois da saída (store e snapshots diários):
 *    se está ativo agora, foi reativado. A reativação não muda `created_at`
 *    nem dispara `activate`. O store (roster e webhook) tem hora e compara
 *    por instante; o snapshot só tem o dia (BRT), e o do próprio dia da saída
 *    não diz se veio antes ou depois (#17001);
 *  - descadastro que NÓS fizemos (logs locais) em instante igual ou posterior
 *    ao da saída: o do próprio dia ainda não está no store (#16997);
 *  - webhook `activate` recebido depois da saída.
 * Quem NÓS reativamos em lote (`data/kit-frio/reativacao-*.jsonl`, #11801)
 * nunca sai `confirmada`: `active` ali não prova ato da pessoa. Sem esses
 * arquivos legíveis, o cancelamento seguido de `active` é `ambigua`.
 *
 * `ambigua` (o caller não escreve nada no contato): saída sem data, registro
 * criado ou reativado por automação nossa (o store não diz se a pessoa se
 * inscreveu), ou snapshot cancelado do próprio dia da saída sem outro sinal.
 *
 * Os `activate` só valem com a ingestão de webhooks recente (`ingest_run` no
 * store); sem isso a leitura LANÇA.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_DB_PATH, KIT_WEBHOOK_INGEST_SOURCE } from "./diaria-subscribers-db.ts";
import { getIntArg, getStringArg } from "./cli-args.ts";
import { appendFileWithRetry } from "./source-runs.ts";
import { brtDayKey } from "./shared/brt.ts";
import { conflictChainOriginalName } from "./sync-conflict-copy.ts";
import { listFileVersions } from "./file-conflict-versions.ts";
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
const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;
/** `activate` disparado pela própria criação automática, não pela pessoa. */
const AUTOMATED_ECHO_MS = 60 * 60 * 1000;
/**
 * A ingestão é diária (04:25 BRT). 24h barra a task das 05:30 quando a do dia
 * falhou (a de ontem tem ~25h) e cobre a Etapa 5, que roda entre uma ingestão
 * e a seguinte.
 */
export const WEBHOOK_INGEST_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Teto de descadastros por execução, por caminho. Acima disso, nenhum é feito. */
export const MAX_KIT_UNSUBSCRIBES_PER_RUN = 10;

/** Teto do próprio `--max-unsubs`: lote maior só por lista de ids. */
export const MAX_UNSUBS_CEILING = 100;

/** `--max-unsubs N`: sobe o teto por quantidade. */
export function parseMaxUnsubs(argv: string[], onlyIdsFlags: readonly string[] = ["only-ids"]): number {
  const maxContext = `lote maior: use ${onlyIdsFlags.map((f) => `--${f}`).join(" ou ")}`;
  return (
    getIntArg(argv, "max-unsubs", { min: 0, max: MAX_UNSUBS_CEILING, maxContext }) ??
    MAX_KIT_UNSUBSCRIBES_PER_RUN
  );
}

/**
 * `--only-ids[-fila] 1,2,3`: libera só os ids do Kit conferidos, uma flag por
 * teto. Flag `--only-ids*` fora de `flags` LANÇA: ignorada, a execução cairia
 * no teto por quantidade.
 */
export function parseOnlyIds<F extends string>(argv: string[], flags: readonly F[]): Partial<Record<F, Set<number>>> {
  for (const arg of argv) {
    if (!arg.startsWith("--only-id")) continue;
    const name = arg.slice(2).split("=")[0]!;
    if (!(flags as readonly string[]).includes(name)) {
      throw new Error(`--${name} não existe neste script; use ${flags.map((f) => `--${f}`).join(" ou ")}.`);
    }
  }
  const out: Partial<Record<F, Set<number>>> = {};
  for (const flag of flags) {
    const raw = getStringArg(argv, flag, { example: "123,456" });
    if (raw === undefined) continue;
    const tokens = raw.split(",").map((t) => t.trim());
    if (!tokens.every((t) => /^[1-9]\d*$/.test(t))) {
      throw new Error(`--${flag} espera ids do Kit separados por vírgula, sem espaço (recebido "${raw}").`);
    }
    out[flag] = new Set(tokens.map(Number));
  }
  return out;
}

const DEFAULT_RETIDOS_PATH = resolve(dirname(dirname(DEFAULT_DB_PATH)), "brevo-diaria/descadastro-retidos.jsonl");

/**
 * Quem ficou fora de uma liberação por `--only-ids*` (#17284). Log append-only,
 * só o id do Kit; vale a última ação de cada id.
 */
export interface RetencaoStore {
  /** Ids retidos hoje. Arquivo ausente = nenhum; ilegível LANÇA. */
  retidos(): Set<number>;
  /** Lança se não der pra gravar. */
  registrar(reter: number[], liberar: number[]): void;
}

export function retencaoStore(path: string = DEFAULT_RETIDOS_PATH): RetencaoStore {
  // #17767: vale a última ação de cada id, então unir original e cópia não serve.
  const recusarCopiaDeConflito = () => {
    const copias = listFileVersions(path).filter((v) => !v.original);
    if (copias.length === 0) return;
    throw new Error(
      `cópia de conflito do log de retenção: ${copias.map((c) => c.path).join(", ")} — reconciliar em ${path} ` +
        "e mover a cópia para _conflitos-AAMMDD/",
    );
  };
  return {
    retidos() {
      recusarCopiaDeConflito();
      let raw: string;
      try {
        raw = readFileSync(path, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Set();
        throw e;
      }
      const out = new Set<number>();
      for (const [i, line] of raw.split("\n").entries()) {
        if (!line.trim()) continue;
        let rec: { acao?: unknown; kit_subscriber_id?: unknown } | null = null;
        try {
          rec = JSON.parse(line);
        } catch {
          // cai no erro abaixo
        }
        const id = rec?.kit_subscriber_id;
        if (typeof id !== "number" || (rec!.acao !== "reter" && rec!.acao !== "liberar")) {
          throw new Error(`${path}: linha ${i + 1} ilegível`);
        }
        if (rec!.acao === "reter") out.add(id);
        else out.delete(id);
      }
      return out;
    },
    registrar(reter, liberar) {
      const ts = new Date().toISOString();
      const line = (acao: string) => (id: number) => JSON.stringify({ ts, acao, kit_subscriber_id: id }) + "\n";
      const lines = [...reter.map(line("reter")), ...liberar.map(line("liberar"))].join("");
      if (!lines) return;
      recusarCopiaDeConflito();
      appendFileWithRetry(path, lines);
    },
  };
}

export interface Selecao<T> {
  release: T[];
  held: T[];
  /** Fila que disputa o teto: sem os retidos (com lista de ids, a fila toda). */
  eligible: T[];
  capExceeded: boolean;
  /** Pulados por retenção de uma conferência anterior (só sem lista de ids). */
  retidos: number[];
  /** A retenção não pôde ser lida ou gravada: ninguém é liberado. */
  erroRetencao?: string;
}

/**
 * Quem sai nesta execução. Com `onlyIds`, só os listados (a lista é o limite),
 * e com `push` quem ficou de fora é retido ANTES de qualquer descadastro; sem,
 * todos menos os retidos até o teto, ou ninguém acima dele.
 */
export function selectExits<T>(
  items: T[],
  idOf: (item: T) => number,
  max: number,
  onlyIds?: ReadonlySet<number>,
  retencao?: { store?: RetencaoStore; push: boolean },
): Selecao<T> {
  const store = retencao?.store;
  const blocked = (e: unknown): Selecao<T> => ({
    release: [],
    held: items,
    eligible: items,
    capExceeded: false,
    retidos: [],
    erroRetencao:
      `retenção de descadastros ilegível ou não gravada (${(e as Error).message}): nenhum descadastro feito. ` +
      "Corrija data/brevo-diaria/descadastro-retidos.jsonl e rode de novo.",
  });
  if (onlyIds) {
    const release = items.filter((x) => onlyIds.has(idOf(x)));
    const held = items.filter((x) => !onlyIds.has(idOf(x)));
    if (store && retencao!.push) {
      try {
        store.registrar(held.map(idOf), release.map(idOf));
      } catch (e) {
        return blocked(e);
      }
    }
    return { release, held, eligible: items, capExceeded: false, retidos: [] };
  }
  let retained = new Set<number>();
  if (store && items.length > 0) {
    try {
      retained = store.retidos();
    } catch (e) {
      return blocked(e);
    }
  }
  const eligible = items.filter((x) => !retained.has(idOf(x)));
  const skipped = items.filter((x) => retained.has(idOf(x)));
  const retidos = skipped.map(idOf);
  if (eligible.length > max) return { release: [], held: items, eligible, capExceeded: true, retidos };
  return { release: eligible, held: skipped, eligible, capExceeded: false, retidos };
}

/** O que a lista de ids deixou de fora, e o que ela citou e não está na fila. */
export function onlyIdsMessage(queueIds: number[], onlyIds: ReadonlySet<number>, flag: string, push = true): string {
  const queue = new Set(queueIds);
  const held = queueIds.filter((id) => !onlyIds.has(id));
  const absent = [...onlyIds].filter((id) => !queue.has(id));
  return (
    `--${flag}: ${queueIds.length - held.length} liberado(s) de ${queueIds.length} na fila` +
    (held.length > 0
      ? `; fora da lista, sem descadastro: ${held.join(", ")} (${push ? "ficam" : "com --push ficariam"} retidos até liberar por id)`
      : "") +
    (absent.length > 0 ? `; listados que não estão na fila: ${absent.join(", ")}` : "") +
    "."
  );
}

/** Aviso de cada rodada sem lista: um pedido novo da mesma pessoa também cai aqui. */
export function retidosMessage(ids: number[], script: string, onlyIdsFlag = "only-ids"): string {
  return (
    `${ids.length} descadastro(s) pulado(s), retido(s) numa conferência anterior (ids ${ids.join(", ")}): ` +
    "seguem ativos no Kit, mesmo que o pedido seja novo. Se o pedido vale, libere com " +
    `\`npx tsx scripts/${script} --push --${onlyIdsFlag} ${ids.join(",")}\` ` +
    "(quem mais estiver na fila e ficar fora da lista também fica retido)."
  );
}

export function capExceededMessage(kitIds: number[], max: number, script: string, onlyIdsFlag = "only-ids"): string {
  return (
    `${kitIds.length} descadastros numa execução (teto ${max}) — nenhum feito. Confira no painel da Brevo o pedido e no Kit ` +
    `o estado dos ids ${kitIds.join(", ")}; depois rode \`npx tsx scripts/${script} --push --${onlyIdsFlag} ${kitIds.join(",")}\` ` +
    "só com os ids conferidos. Quem ficar de fora da lista fica retido: as rodadas seguintes não o descadastram " +
    "até ser liberado por id."
  );
}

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
    if (jaRegistrado(path, kitSubscriberId, motivo)) return;
    const line = { ts: new Date().toISOString(), caminho, kit_subscriber_id: kitSubscriberId, motivo };
    appendFileWithRetry(path, JSON.stringify(line) + "\n");
  } catch (e) {
    console.error(`aviso: ambíguo do Kit ${kitSubscriberId} não registrado (${(e as Error).message}).`);
  }
}
function jaRegistrado(path: string, id: number, motivo: AmbiguidadeMotivo): boolean {
  if (!existsSync(path)) return false;
  return readFileSync(path, "utf8")
    .split("\n")
    .some((l) => l.includes(`"kit_subscriber_id":${id},`) && l.includes(`"motivo":"${motivo}"`));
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
/**
 * Quando o assinante foi visto cancelado no Kit: instante ISO, ou só
 * `YYYY-MM-DD` (dia BRT do snapshot). Lança se não der pra ler.
 */
export type ReadKitCancellations = ((kitSubscriberId: number, email: string) => Promise<string[]>) & {
  /** Fomos nós que reativamos em lote? `null` = registro dos lotes ausente ou ilegível. */
  reativadoPorNos?: (kitSubscriberId: number, email: string) => boolean | null;
  /** Instantes (ms) dos descadastros feitos por nós. Lança se não der pra ler. */
  descadastrosNossos?: (kitSubscriberId: number) => number[];
};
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
  const porNos = readCancellations.reativadoPorNos
    ? readCancellations.reativadoPorNos(kit.id, kit.email_address)
    : false;
  const confirmada: ConferenciaInscricao = porNos === true ? "ambigua" : "confirmada";
  if (!automated && createdMs > saidaMs) return confirmada;
  const exitDay = brtDayKey(new Date(saidaMs));
  const cancelled = await readCancellations(kit.id, kit.email_address);
  const nossos = readCancellations.descadastrosNossos?.(kit.id) ?? [];
  let semHoraNoDia = false;
  const canceladoDepois = cancelled.some((at) => {
    if (DAY_ONLY.test(at)) {
      semHoraNoDia ||= at === exitDay;
      return at > exitDay;
    }
    const ms = Date.parse(at);
    if (!Number.isFinite(ms)) throw new ErroSemDadoPessoal("cancelamento do Kit com data ilegível");
    return ms >= saidaMs;
  });
  if (canceladoDepois || nossos.some((ms) => ms >= saidaMs)) {
    return porNos === null ? "ambigua" : confirmada;
  }
  const activated = (await readActivations(kit.id)).some((at) => {
    const ms = Date.parse(at);
    if (!(ms > saidaMs)) return false;
    return !automated || !(Math.abs(ms - createdMs) <= AUTOMATED_ECHO_MS);
  });
  if (activated) return confirmada;
  return semHoraNoDia || (automated && createdMs > saidaMs) ? "ambigua" : "nao_confirmada";
}

/** Falha cuja mensagem não leva dado pessoal: pode ir para o log da rodada (#17767). */
export class ErroSemDadoPessoal extends Error {}

/** Roda `fn` e troca a falha por uma que nomeia o arquivo, sem citar o conteúdo dele. */
function lendo<T>(what: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof ErroSemDadoPessoal) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    throw new ErroSemDadoPessoal(`${what} ilegível${code ? ` (${code})` : ""}`);
  }
}

function openStoreReadOnly(dbPath: string): DatabaseSync {
  if (!existsSync(dbPath)) throw new ErroSemDadoPessoal("store de assinantes ausente: sinais de inscrição ilegíveis");
  const { DatabaseSync: Ctor } = createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: typeof DatabaseSync;
  };
  return new Ctor(dbPath, { readOnly: true });
}

/** Ids e e-mails reativados em lote por nós; `null` se não der pra ler tudo. */
function readBulkReactivations(dir: string): { ids: Set<number>; emails: Set<string> } | null {
  try {
    // #17767: cópia de conflito conta — reativado em lote só nela não pode sair "confirmada".
    const files = readdirSync(dir).filter(
      (f) => f.startsWith("reativacao-") && (conflictChainOriginalName(f) ?? f).endsWith(".jsonl"),
    );
    if (files.length === 0) return null;
    const ids = new Set<number>();
    const emails = new Set<string>();
    for (const file of files) {
      for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line) as { email?: unknown; kit_subscriber_id?: unknown };
        if (typeof rec.kit_subscriber_id === "number") ids.add(rec.kit_subscriber_id);
        if (typeof rec.email === "string") emails.add(rec.email.trim().toLowerCase());
      }
    }
    return { ids, emails };
  } catch {
    return null;
  }
}

/** Logs locais (relativos a `data/`) com os descadastros no Kit feitos por nós. */
const OUR_UNSUB_LOGS = ["brevo-diaria/transactional-unsubs-log.jsonl", "brevo-diaria/kit-sem-abertura-log.jsonl", "brevo-diaria/envio-brevo-orphans-log.jsonl"];
const OUR_UNSUB_EVENTS: unknown[] = ["kit_unsubscribed", "orphan_opted_out"];

/**
 * Instantes dos descadastros feitos por nós, nos logs e nas cópias de conflito
 * deles (#17767). Arquivo ausente = nenhum; qualquer versão ilegível LANÇA.
 */
function readOurCancellations(paths: string[], kitSubscriberId: number, relist = true): number[] {
  const out = new Set<number>(); // o original e a cópia repetem as linhas
  for (const { path } of paths.flatMap((p) => listFileVersions(p))) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new ErroSemDadoPessoal(`${path}: ilegível (${(e as NodeJS.ErrnoException).code})`);
      }
      // Sumiu entre listar e ler (bisync em curso): relista 1 vez.
      if (relist) return readOurCancellations(paths, kitSubscriberId, false);
      continue;
    }
    for (const [i, line] of raw.split("\n").entries()) {
      if (!line.trim()) continue;
      let rec: { event?: unknown; ts?: unknown; kit_subscriber_id?: unknown };
      try {
        rec = JSON.parse(line);
      } catch {
        // A mensagem do JSON.parse cita a linha, que tem e-mail.
        throw new ErroSemDadoPessoal(`${path}: linha ${i + 1} ilegível`);
      }
      if (!OUR_UNSUB_EVENTS.includes(rec.event) || rec.kit_subscriber_id !== kitSubscriberId) continue;
      const ms = typeof rec.ts === "string" ? Date.parse(rec.ts) : NaN;
      if (!Number.isFinite(ms)) throw new ErroSemDadoPessoal(`${path}: linha ${i + 1} sem ts válido`);
      out.add(ms);
    }
  }
  return [...out];
}

/** Cancelamentos vistos no store (roster e webhook), e nos snapshots diários; os nossos logs saem em `descadastrosNossos`. */
export function kitCancellationsFromStore(
  dbPath: string = DEFAULT_DB_PATH,
  snapshotRoot: string = snapshotRootDefault(dirname(dirname(dbPath))),
  reativacaoDir: string = join(dirname(dirname(dbPath)), "kit-frio"),
  ourLogPaths: string[] = OUR_UNSUB_LOGS.map((p) => join(dirname(dirname(dbPath)), p)),
): ReadKitCancellations {
  const byDate = new Map<string, Set<number>>();
  const cancelledOn = (date: string) => {
    let ids = byDate.get(date);
    if (!ids) {
      const records = lendo(`snapshot de estado do Kit de ${date} em ${snapshotRoot}`, () =>
        readSubscriberStateSnapshotFile(snapshotRoot, date),
      );
      ids = new Set(records.filter((r) => r.state === "cancelled").map((r) => r.id));
      byDate.set(date, ids);
    }
    return ids;
  };
  let bulk: ReturnType<typeof readBulkReactivations> | undefined;
  const read: ReadKitCancellations = async (kitSubscriberId) => {
    const db = lendo(`store ${dbPath}`, () => openStoreReadOnly(dbPath));
    let fromStore: string[];
    try {
      const rows = db
        .prepare(
          `SELECT e.ts AS at FROM identity_alias a
             JOIN event e ON e.subscriber_id = a.subscriber_id AND e.platform = 'kit' AND e.type = 'unsub'
            WHERE a.platform = 'kit' AND a.external_id = ?
              AND instr(lower(e.external_event_id), lower(a.email) || ':unsub:cancelled:') = 1
           UNION ALL
           SELECT received_at AS at FROM kit_webhook_event WHERE kit_subscriber_id = ? AND type = 'unsubscribe'`,
        )
        .all(String(kitSubscriberId), String(kitSubscriberId)) as Array<{ at: string }>;
      fromStore = rows.map((r) => r.at);
    } finally {
      db.close();
    }
    const fromSnapshots = listSubscriberStateSnapshotDates(snapshotRoot).filter((d) => cancelledOn(d).has(kitSubscriberId));
    return [...fromStore, ...fromSnapshots];
  };
  read.descadastrosNossos = (kitSubscriberId) => readOurCancellations(ourLogPaths, kitSubscriberId);
  read.reativadoPorNos = (kitSubscriberId, email) => {
    if (bulk === undefined) bulk = readBulkReactivations(reativacaoDir);
    return bulk === null ? null : bulk.ids.has(kitSubscriberId) || bulk.emails.has(email.trim().toLowerCase());
  };
  return read;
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
        throw new ErroSemDadoPessoal("ingestão dos webhooks do Kit sem prova recente");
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
