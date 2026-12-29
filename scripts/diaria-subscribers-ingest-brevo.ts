#!/usr/bin/env node
/**
 * diaria-subscribers-ingest-brevo.ts (#6464 fatia 4 — #6587)
 *
 * Ingere no store unificado (`scripts/lib/diaria-subscribers-db.ts`) os
 * eventos por contato da conta Brevo `brevo_diaria` — canal de reativação
 * da diária (`BREVO_DIARIA_API_KEY`). **Nunca** toca a conta `brevo_clarice`
 * (#7196, fatia 1 do épico #7163) — essa base (~435k contatos, produto
 * diferente) tem pipeline PRÓPRIO em `clarice-sync-brevo.ts` →
 * `clarice_users`, banco IRMÃO que nunca cruza com este store (ver
 * docstring de `PLATFORMS` em `diaria-subscribers-db.ts`). Até o #7196,
 * este script ingeria as duas contas — `BREVO_ACCOUNTS` abaixo hoje só
 * lista `brevo_diaria`; a estrutura de array/loop foi mantida (em vez de
 * colapsar pra uma chamada única) porque é o formato mais barato de
 * reintroduzir uma 3ª conta Brevo legítima no futuro, se surgir.
 *
 * Copia o PADRÃO de `clarice-sync-brevo.ts` (enumerar contatos paginado,
 * `GET /contacts/{id}` por contato, checkpoint resumível) — não o destino:
 * aqui o alvo é o `event` genérico do épico #6464, não `clarice_users`. A
 * fonte é `/v3/contacts/*` (36.000 RPH — folgado, ver docs acima), nunca a
 * família `/v3/emailCampaigns*` (100 RPH apertado) — esta ingestão NUNCA
 * lista/lê campanhas, só contatos, então não compete pela cota apertada com
 * `clarice-schedule-ramp.ts`/`clarice-plan-wave.ts` nem com o dashboard.
 *
 * Miolo puro (parsing de `contact.statistics` → eventos, mapeamento pro
 * vocabulário do store, chave natural, escrita idempotente):
 * `scripts/lib/brevo-subscribers-ingest.ts` + `scripts/lib/brevo-stats.ts`
 * (`extractContactEvents`). Este arquivo é só a camada de I/O.
 *
 * ## Pacing + retomada após 429 (#6587 critério de pronto)
 *
 * `brevoGet` (`lib/brevo-client.ts`) já retenta 429/5xx honrando
 * `Retry-After`/`x-sib-ratelimit-reset` com backoff, e desiste cedo se o
 * `Retry-After` real exceder o orçamento por tentativa (nunca dorme um
 * teto sabendo de antemão que vai falhar de novo — mesma disciplina de
 * `clarice-sync-brevo.ts`). Quando o orçamento estoura mesmo assim, o erro
 * sobe: a listagem já paginada fica no checkpoint, e o que foi processado é
 * instalado no store no fim da rodada. Re-rodar não duplica (idempotência vem
 * de `recordEvent`'s `INSERT OR IGNORE` + a chave natural que embute `ts`, ver
 * `buildBrevoEventExternalId`).
 *
 * ## Rodada diária depois de meses parada (#16557)
 *
 * Passo `ingest-brevo` da task `Diaria-Kit-Roster-Ingest`, depois do Kit. Só
 * usa `/v3/contacts/*` (36.000 RPH): nunca o balde de 100 req/h das campanhas.
 * Chamadas: 1 por página de 500 da listagem + 1 por contato + 1 por contato
 * ativo no store que saiu da lista (+ 1 por janela antiga, ver abaixo).
 *
 *   - `GET /contacts/{id}` só traz os últimos 90 dias de estatística
 *     (https://developers.brevo.com/reference/get-contact-info). Lacuna maior
 *     é pedida em janelas `startDate`/`endDate` de até 90 dias (teto
 *     documentado em https://developers.brevo.com/reference/get-contact-stats).
 *   - Quem saiu da lista não aparece na listagem: é consultado por id, para
 *     não ficar `active` para sempre; já `fora_da_lista`, volta a ser
 *     consultado a cada `OUT_OF_LIST_RECHECK_DAYS`, com teto por rodada.
 *   - Checkpoint com mais de `CHECKPOINT_MAX_AGE_MS` é descartado: uma falha
 *     persistente congelava a listagem e pulava os já feitos.
 *   - A escrita vai numa cópia de trabalho, instalada no fim (#13649).
 *
 * ## Escopo desta versão — full sync (da LISTA, não da conta), sem incremental
 *
 * Ao contrário de `clarice-sync-brevo.ts` (que tem `--incremental` +
 * catch-up de opens via export de campanha), esta 1ª versão sempre faz
 * FULL enumeration — decisão explícita pra caber no orçamento desta issue
 * (#6587 não pede incremental). O checkpoint já torna o full resumível
 * entre execuções; adicionar `--incremental` fica pra uma issue futura, se
 * o volume da conta `brevo_diaria` tornar o full recorrente caro demais.
 *
 * ## Escopo por LISTA, não por conta inteira (#7199)
 *
 * A conta `brevo_diaria` hospeda MAIS de uma lista — pelo menos
 * `brevo_diaria.list_id` (reativação Pending, `platform.config.json`),
 * a lista 8 do digest mensal dos apoiadores (era `brevo_apoiadores.list_id`;
 * a chave saiu do config no #14049, a lista segue na conta) e a lista dinâmica de
 * onboarding D+10 (`onboarding-welcome-run.ts` § `ensureD10List`) — a lista
 * pode crescer, não é um trio fechado. `GET /v3/contacts` (sem filtro)
 * enumera a conta INTEIRA — misturaria todos esses públicos como se fossem
 * assinante da diária. Por isso a enumeração usa
 * `GET /contacts/lists/{listId}/contacts`, escopada ao `list_id` de cada
 * conta em `BREVO_ACCOUNTS` (lido de `platform.config.json`) — nunca o
 * listing de conta inteira. Achado ao vivo (260905): rodar sem esse escopo
 * ingeriu os 754 contatos da conta como `brevo_diaria`, quando a lista real
 * (`list_id=7`) tinha só 9 membros — revertido antes de mergear.
 *
 * Uso:
 *   npx tsx scripts/diaria-subscribers-ingest-brevo.ts [--db <p>]
 *     [--account brevo_diaria] [--limit N] [--concurrency N]
 *
 * `--help` sai 0 e flag desconhecida sai 2, antes de rede ou escrita (#16789).
 *
 * `--account` só aceita `brevo_diaria` (único valor de `BREVO_ACCOUNTS`) —
 * omitido, roda essa única conta; qualquer outro valor recusa cedo.
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { getArg, getIntArg, isMainModule, applyCliAction, type CliSpec } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { brevoGet, brevoGetWithNetworkRetry } from "./lib/brevo-client.ts";
import { pool } from "./lib/pool.ts";
import {
  DEFAULT_DB_PATH,
  openDiariaSubscribersDb,
  runInTransaction,
  stageDbForAtomicUpdate,
  commitStagedDbUpdate,
  discardStagedDbUpdate,
} from "./lib/diaria-subscribers-db.ts";
import { dbConflictAbortMessage } from "./lib/single-writer-guard.ts";
import { runCanonicalEdicaoBackfillFailSoft } from "./lib/diaria-subscribers-edicao-canonica.ts";
import {
  ingestBrevoContact,
  BREVO_OUT_OF_LIST_STATUS,
  type BrevoAccountPlatform,
} from "./lib/brevo-subscribers-ingest.ts";
import {
  buildInitialManifest,
  upsertManifestEntry,
  type IngestManifest,
  type IngestManifestEntry,
} from "./lib/diaria-subscribers-ingest-manifest.ts";

export const DEFAULT_MANIFEST_PATH = resolve(dirname(DEFAULT_DB_PATH), "brevo-ingest-manifest.json");

/** `list_id` da lista Brevo "Diária — Reativação Pending" (`brevo_diaria`
 *  em `platform.config.json`) — fallback se o config não puder ser lido OU
 *  se `brevo_diaria.list_id` estiver ausente/inválido lá dentro. Fail-soft
 *  deliberado (não `process.exit`, diferente de `sync-pending-to-brevo.ts`
 *  pro MESMO campo): esta ingestão roda desassistida (overnight/cron), e
 *  abortar o processo inteiro por um campo de config perderia a rodada de
 *  ingestão toda por um problema menor. O preço do fail-soft é justamente
 *  o achado dos reviewers do #7451: sem aviso alto o bastante, cair no
 *  fallback é indistinguível de ler o config certo — por isso os DOIS
 *  ramos de fallback (erro de leitura E `list_id` ausente/inválido) emitem
 *  `console.error` alto (nunca silencioso), e o valor aceito é validado com
 *  `Number.isInteger(x) && x > 0` (não `Number.isFinite`, que aceitava
 *  0/negativo/fracionário como "válido"). */
const FALLBACK_BREVO_DIARIA_LIST_ID = 7;

/** Exportada só para teste (injetar `cfgPath` fake) — nenhum call site de
 *  produção passa o argumento, sempre resolve o `platform.config.json` real. */
export function loadBrevoDiariaListId(
  cfgPath: string = resolve(dirname(fileURLToPath(import.meta.url)), "..", "platform.config.json"),
): number {
  let listId: unknown;
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    listId = cfg?.brevo_diaria?.list_id;
  } catch (e) {
    console.error(
      `⚠️  platform.config.json não lido (${e instanceof Error ? e.message : String(e)}); ` +
        `usando list_id default ${FALLBACK_BREVO_DIARIA_LIST_ID} pra brevo_diaria`,
    );
    return FALLBACK_BREVO_DIARIA_LIST_ID;
  }
  // #7199 fix reviewers (achado convergente, alta confiança): `Number.isFinite`
  // aceitava 0/negativo/fracionário como "válido", e este ramo (config lido
  // com sucesso mas `list_id` ausente/tipo errado) não emitia NENHUM aviso —
  // exatamente a classe de "escopo errado, ninguém percebe" que #7199 corrige.
  if (typeof listId === "number" && Number.isInteger(listId) && listId > 0) return listId;
  console.error(
    `⚠️  platform.config.json lido, mas brevo_diaria.list_id ausente ou inválido (valor: ${JSON.stringify(listId)}); ` +
      `usando list_id default ${FALLBACK_BREVO_DIARIA_LIST_ID} pra brevo_diaria`,
  );
  return FALLBACK_BREVO_DIARIA_LIST_ID;
}

/** A única conta Brevo que ingere no store da diária — env var da key +
 *  platform de destino (#7196: `brevo_clarice` nunca entra aqui) +
 *  `listId` (#7199: enumeração é sempre escopada à LISTA, nunca à conta
 *  inteira — ver docstring do arquivo, "Escopo por LISTA"). */
export const BREVO_ACCOUNTS: Array<{ platform: BrevoAccountPlatform; apiKeyEnv: string; listId: number }> = [
  { platform: "brevo_diaria", apiKeyEnv: "BREVO_DIARIA_API_KEY", listId: loadBrevoDiariaListId() },
];

/** Pacing entre páginas do listing — mesmo valor de `clarice-sync-brevo.ts`
 *  (`PAGE_PACING_MS`), memória `brevo-hourly-ratelimit`. */
const PAGE_PACING_MS = 250;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Acima disto o checkpoint é de outra rodada: relista e rebusca tudo. */
export const CHECKPOINT_MAX_AGE_MS = 12 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Quem já está `fora_da_lista` é reconsultado neste intervalo, para um
 *  descadastro posterior entrar no store, e no máximo tantos por rodada. */
export const OUT_OF_LIST_RECHECK_DAYS = 7;
export const OUT_OF_LIST_RECHECK_MAX = 200;
/** Falha isolada persistente para de derrubar a task depois de N rodadas. */
export const FAILURE_QUARANTINE_RUNS = 3;
export const FAILURE_QUARANTINE_MAX_CONTACTS = 5;

export type ContactFailures = NonNullable<IngestManifestEntry["failures"]>;

/** Pura — `false` quando só sobram poucas falhas antigas (contato problemático,
 *  não pane): aviso, sem exit 1. */
export function failuresDeserveAlarm(failures: ContactFailures, contactsProcessed: number): boolean {
  const list = Object.values(failures);
  if (list.length === 0) return false;
  if (contactsProcessed === 0 || list.length > FAILURE_QUARANTINE_MAX_CONTACTS) return true;
  return list.some((f) => f.runs < FAILURE_QUARANTINE_RUNS);
}

/** Teto da janela `startDate`/`endDate` (e a janela default do `GET`). */
const STATS_WINDOW_DAYS = 90;

export interface StatsWindow {
  startDate: string;
  endDate: string;
}

/**
 * Pura — janelas a pedir ALÉM da default (últimos 90 dias) para cobrir desde
 * `since`. Vazio quando a default já cobre. 1 dia de sobreposição nas duas
 * pontas: a gravação é idempotente.
 */
export function olderStatsWindows(since: string | null, now: Date): StatsWindow[] {
  const sinceMs = since ? Date.parse(since) : NaN;
  if (Number.isNaN(sinceMs)) return [];
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  const defaultStart = now.getTime() - (STATS_WINDOW_DAYS - 1) * DAY_MS;
  const out: StatsWindow[] = [];
  for (let start = sinceMs - DAY_MS; start < defaultStart; start += STATS_WINDOW_DAYS * DAY_MS) {
    const end = Math.min(start + STATS_WINDOW_DAYS * DAY_MS, defaultStart);
    out.push({ startDate: day(start), endDate: day(end) });
  }
  return out;
}

/** Pura — desde quando faltam dados, pelo manifest anterior; sem registro
 *  confiável, pelo último evento da plataforma no store. */
export function coveredSince(
  previous: IngestManifestEntry | undefined,
  lastEventTs: string | null,
): string | null {
  return previous?.covered_until ?? (previous?.status === "ok" ? previous.fetched_at : undefined) ?? lastEventTs;
}

// ---------------------------------------------------------------------------
// Checkpoint por conta (mesmo padrão de `clarice-sync-brevo.ts::Checkpoint`,
// adaptado — só full, sem `modifiedSince`).
// ---------------------------------------------------------------------------

export interface BrevoIngestCheckpoint {
  listingComplete: boolean;
  ids: Array<{ id: number }>;
  doneIds: number[];
  /** Início da enumeração; ausente (formato antigo) conta como vencido. */
  startedAt?: string;
}

/** Nome do checkpoint embute o `listId` (#7199) — um checkpoint de
 *  enumeração de CONTA inteira (escopo anterior a esta issue) nunca é
 *  reaproveitado por engano para uma enumeração escopada à lista, e
 *  vice-versa: são universos de contatos diferentes. */
export function checkpointPathForAccount(dbPath: string, platform: BrevoAccountPlatform, listId: number): string {
  return resolve(dirname(dbPath), `.brevo-ingest-checkpoint-${platform}-list${listId}.json`);
}

/** Path do listing ESCOPADO À LISTA (`GET /contacts/lists/{listId}/contacts`)
 *  — nunca `/contacts` puro, que enumeraria a conta inteira (#7199). Mesma
 *  paginação `limit=500&offset=N` do antigo `contactsListPath` (removido
 *  deste arquivo — ver `clarice-sync-brevo.ts` pro equivalente de conta
 *  inteira, usado só pela Clarice).
 *
 *  `brevoListContacts` (`lib/brevo-client.ts`, #7385) já bate o MESMO
 *  endpoint, mas devolve só `email[]` — aqui é preciso `{id, email}[]` (o
 *  `id` alimenta `GET /contacts/{id}` por contato e o checkpoint `doneIds`;
 *  o e-mail não vai pro checkpoint, para não sobreviver a um pedido de
 *  exclusão),
 *  então não é um drop-in trivial; não reusado de propósito, registrado
 *  aqui pra quem for procurar duplicação de paginação Brevo. */
export function contactsByListPath(listId: number, offset: number): string {
  return `/contacts/lists/${listId}/contacts?limit=500&offset=${offset}`;
}

function loadCheckpoint(path: string): BrevoIngestCheckpoint | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as BrevoIngestCheckpoint;
  } catch {
    return null;
  }
}

function saveCheckpoint(cp: BrevoIngestCheckpoint, path: string): void {
  writeFileAtomic(path, JSON.stringify(cp));
}

/** Enumera contatos (só o id) via `/contacts/lists/{listId}/contacts`,
 *  paginado, resumível, escopado à LISTA (#7199 — nunca a conta inteira). */
async function enumerateContacts(
  apiKey: string,
  listId: number,
  existing: BrevoIngestCheckpoint | null,
  checkpointPath: string,
): Promise<BrevoIngestCheckpoint> {
  if (existing?.listingComplete) return existing;
  const ids: Array<{ id: number }> = existing?.ids ?? [];
  const doneIds = existing?.doneIds ?? [];
  const startedAt = existing?.startedAt ?? new Date().toISOString();
  let offset = ids.length;
  for (;;) {
    const { status, body } = await brevoGet(apiKey, contactsByListPath(listId, offset));
    // #7199 review (silent-failure-hunter, alta confiança): `brevoGet` trata
    // 404 como benigno (`{status:404, body:{}}`) — desenhado pra "contato
    // sumiu entre listar e buscar" (lookup de 1 entidade), nunca pra
    // LISTAGEM em massa. Mesmo racional já corrigido em
    // `fetchBrevoContactAttributeNames`/`iterateListContacts` (#4532/#4634):
    // 404 aqui significa `listId` inválido/erro real, nunca "lista vazia".
    // Sem este guard, `body?.contacts ?? []` silenciaria o 404 como 0
    // contatos com `listingComplete: true` — o espelho exato do bug que
    // este PR corrige (escopo errado sem nenhum aviso).
    if (status !== 200) {
      throw new Error(
        `Brevo API ${status} em /contacts/lists/${listId}/contacts — 404 numa listagem em massa não ` +
          `significa lista vazia, significa list_id inválido ou erro real (mesma disciplina de ` +
          `fetchBrevoContactAttributeNames, #4532/#4634).`,
      );
    }
    const cs = (body?.contacts ?? []) as Array<{ id: number }>;
    for (const c of cs) ids.push({ id: c.id });
    const complete = cs.length < 500;
    saveCheckpoint({ listingComplete: complete, ids, doneIds, startedAt }, checkpointPath);
    console.error(`  📇 listando contatos… ${ids.length}`);
    if (complete) break;
    offset += 500;
    await sleep(PAGE_PACING_MS);
  }
  return { listingComplete: true, ids, doneIds, startedAt };
}

// ---------------------------------------------------------------------------
// Ingestão de 1 conta
// ---------------------------------------------------------------------------

export interface AccountIngestResult {
  platform: BrevoAccountPlatform;
  contactsListed: number;
  contactsProcessed: number;
  contactsFailed: number;
  eventsNew: number;
  eventsAlreadyKnown: number;
  eventsSkippedNoTimestamp: number;
  /** Ativos no store que saíram da lista, atualizados por id (#16557). */
  contactsOutOfList: number;
  /** Ids Brevo que falharam nesta rodada. */
  failedIds: number[];
}

export interface AccountIngestDeps {
  /** `null` = a Brevo respondeu 404 (contato não existe mais). */
  fetchContact: (apiKey: string, id: number, window?: StatsWindow) => Promise<Record<string, any> | null>;
}

function makeRealDeps(): AccountIngestDeps {
  return {
    fetchContact: async (apiKey, id, window) => {
      const query = window ? `?startDate=${window.startDate}&endDate=${window.endDate}` : "";
      const { status, body } = await brevoGetWithNetworkRetry(apiKey, `/contacts/${id}${query}`);
      return status === 404 ? null : body;
    },
  };
}

interface OutsideSubscriber {
  subscriberId: number;
  ids: number[];
}

/** Assinantes sem NENHUM id na listagem atual a reconsultar: todos os `active`
 *  e, dos `fora_da_lista`, os consultados há mais de
 *  `OUT_OF_LIST_RECHECK_DAYS` dias (os mais antigos primeiro, com teto). Sem
 *  e-mail no alias = pedido de exclusão: não é consultado. */
function outsideListing(
  db: DatabaseSync,
  platform: BrevoAccountPlatform,
  listed: Set<number>,
  now: Date,
): OutsideSubscriber[] {
  const rows = db
    .prepare(
      `SELECT a.subscriber_id AS subscriberId, a.external_id AS externalId, s.status AS status
         FROM identity_alias a
         JOIN subscription s ON s.subscriber_id = a.subscriber_id AND s.platform = a.platform
        WHERE a.platform = ? AND a.external_id IS NOT NULL AND a.email IS NOT NULL
          AND (s.status = 'active' OR (s.status = ? AND s.updated_at <= ?))
        ORDER BY s.updated_at, a.subscriber_id`,
    )
    .all(
      platform,
      BREVO_OUT_OF_LIST_STATUS,
      new Date(now.getTime() - OUT_OF_LIST_RECHECK_DAYS * DAY_MS).toISOString(),
    ) as Array<{ subscriberId: number; externalId: string; status: string }>;
  const bySubscriber = new Map<number, { status: string; ids: Set<number> }>();
  for (const r of rows) {
    const id = Number(r.externalId);
    if (!Number.isInteger(id) || id <= 0) continue;
    const entry = bySubscriber.get(r.subscriberId) ?? { status: r.status, ids: new Set<number>() };
    entry.ids.add(id);
    bySubscriber.set(r.subscriberId, entry);
  }
  const outside = [...bySubscriber].filter(([, e]) => ![...e.ids].some((id) => listed.has(id)));
  const active = outside.filter(([, e]) => e.status === "active");
  const gone = outside.filter(([, e]) => e.status !== "active").slice(0, OUT_OF_LIST_RECHECK_MAX);
  return [...active, ...gone].map(([subscriberId, e]) => ({ subscriberId, ids: [...e.ids] }));
}

/**
 * Ingere 1 conta Brevo inteira: enumera contatos (resumível), busca cada um
 * (`concurrency` em paralelo, mesmo padrão de `clarice-sync-brevo.ts`) e
 * grava via `ingestBrevoContact`. Checkpoint por-contato (`doneIds`) garante
 * que uma interrupção (rate-limit, Ctrl+C) não perde progresso — re-rodar
 * pula quem já está `doneIds` e continua o resto.
 */
export async function ingestAccount(
  db: DatabaseSync,
  apiKey: string,
  platform: BrevoAccountPlatform,
  listId: number,
  dbPath: string,
  opts: {
    concurrency?: number;
    limit?: number;
    deps?: AccountIngestDeps;
    since?: string | null;
    now?: Date;
    /** Falhas da rodada anterior: cada uma busca desde o próprio `since`. */
    failures?: ContactFailures;
    /** Recebe a gravação do "feito" no checkpoint, para o caller rodar depois
     *  do commit da cópia de trabalho. Sem isso, grava na hora. */
    afterCommit?: (saveProgress: () => void) => void;
  } = {},
): Promise<AccountIngestResult> {
  const concurrency = opts.concurrency ?? 4;
  const deps = opts.deps ?? makeRealDeps();
  const checkpointPath = checkpointPathForAccount(dbPath, platform, listId);

  const now = opts.now ?? new Date();
  const windowsFor = (id: number): StatsWindow[] => {
    const own = opts.failures?.[String(id)]?.since;
    const since = own && (!opts.since || own < opts.since) ? own : (opts.since ?? null);
    return olderStatsWindows(since, now);
  };
  const failedIds: number[] = [];

  let loaded = loadCheckpoint(checkpointPath);
  if (loaded && !(now.getTime() - Date.parse(loaded.startedAt ?? "") < CHECKPOINT_MAX_AGE_MS)) loaded = null;
  const cp = await enumerateContacts(apiKey, listId, loaded, checkpointPath);
  const done = new Set<number>(cp.doneIds);
  let pending = cp.ids.filter((c) => c.id && !done.has(c.id));
  if (opts.limit && opts.limit > 0) pending = pending.slice(0, opts.limit);

  console.error(`  🔎 ${cp.ids.length} contato(s) · ${done.size} já feito(s) · ${pending.length} a processar`);

  let contactsProcessed = 0;
  let contactsFailed = 0;
  let eventsNew = 0;
  let eventsAlreadyKnown = 0;
  let eventsSkippedNoTimestamp = 0;
  let contactsOutOfList = 0;

  /** Busca (janelas antigas + default) e grava numa transação só. `null` = 404. */
  const ingestOne = async (id: number, outOfListing = false): Promise<Array<Record<string, any>> | null> => {
    const bodies: Array<Record<string, any>> = [];
    for (const window of [...windowsFor(id), undefined]) {
      const body = await deps.fetchContact(apiKey, id, window);
      if (body === null) return null;
      bodies.push(body);
    }
    runInTransaction(db, () => {
      for (const body of bodies) {
        const result = ingestBrevoContact(db, platform, id, body, now.toISOString(), { listId, outOfListing });
        eventsNew += result.newEvents;
        eventsAlreadyKnown += result.alreadyKnown;
        eventsSkippedNoTimestamp += result.skippedNoTimestamp;
      }
    });
    return bodies;
  };

  await pool(pending, concurrency, async (c) => {
    try {
      await ingestOne(c.id);
      contactsProcessed++;
    } catch (e) {
      contactsFailed++;
      failedIds.push(c.id);
      console.error(`  ⚠️  contato ${c.id}: ${e instanceof Error ? e.message : String(e)}`);
      return; // não marca done — re-rodar tenta de novo
    }
    done.add(c.id);
  });
  // Com `--limit` a rodada é parcial de propósito: não mexe em quem está fora.
  const outside = opts.limit ? [] : outsideListing(db, platform, new Set(cp.ids.map((c) => c.id)), now);
  await pool(outside, concurrency, async (o) => {
    let current = o.ids[0];
    try {
      let written = false;
      let unsubscribed = false;
      for (const id of o.ids) {
        current = id;
        const bodies = await ingestOne(id, true);
        const last = bodies?.at(-1);
        if (!last) continue;
        if (String(last.email ?? "").trim()) written = true;
        else if (last.emailBlacklisted || last.listUnsubscribed?.length > 0) unsubscribed = true;
      }
      // 404 ou resposta sem e-mail: nada foi gravado, o status muda aqui.
      if (!written) {
        db.prepare("UPDATE subscription SET status = ?, updated_at = ? WHERE subscriber_id = ? AND platform = ?").run(
          unsubscribed ? "unsubscribed" : BREVO_OUT_OF_LIST_STATUS,
          now.toISOString(),
          o.subscriberId,
          platform,
        );
      }
      contactsOutOfList++;
    } catch (e) {
      contactsFailed++;
      failedIds.push(current);
      console.error(`  ⚠️  contato fora da lista (subscriber ${o.subscriberId}): ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  // Nunca no meio: a gravação vai numa cópia de trabalho, e um processo morto
  // antes do commit a perderia com o checkpoint dizendo "feito" (#16557).
  const saveProgress = (): void => {
    // Completo: limpa o checkpoint, a próxima rodada reenumera (os eventos
    // seguem idempotentes via `recordEvent`).
    if (done.size >= cp.ids.length) rmSync(checkpointPath, { force: true });
    else
      saveCheckpoint(
        { listingComplete: true, ids: cp.ids, doneIds: [...done], startedAt: cp.startedAt },
        checkpointPath,
      );
  };
  if (opts.afterCommit) opts.afterCommit(saveProgress);
  else saveProgress();

  return {
    platform,
    contactsListed: cp.ids.length,
    contactsProcessed,
    contactsFailed,
    eventsNew,
    eventsAlreadyKnown,
    eventsSkippedNoTimestamp,
    contactsOutOfList,
    failedIds,
  };
}

// ---------------------------------------------------------------------------
// Manifest (resumo por CONTA — o progresso granular fica no checkpoint acima)
// ---------------------------------------------------------------------------

function loadManifest(path: string): IngestManifest {
  if (!existsSync(path)) return buildInitialManifest(new Date().toISOString());
  try {
    return JSON.parse(readFileSync(path, "utf8")) as IngestManifest;
  } catch {
    return buildInitialManifest(new Date().toISOString());
  }
}

function saveManifest(path: string, manifest: IngestManifest): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, JSON.stringify(manifest, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

/** Dependências injetáveis de `main` (#14075). `loadEnv` default carrega o
 *  `.env` real do projeto; teste passa um no-op (ou `loadProjectEnv(tmp)`)
 *  pra que uma key presente no `.env` local não volte depois de apagada de
 *  `process.env`. */
export interface BrevoIngestMainDeps {
  loadEnv?: () => void;
}

/** #16789: flags aceitas; o resto sai 2 antes de qualquer rede ou escrita. */
export const CLI_SPEC: CliSpec = {
  script: "scripts/diaria-subscribers-ingest-brevo.ts",
  values: ["db", "manifest", "account", "limit", "concurrency"],
  errorExit: 2,
};

export async function main(
  argv: string[] = process.argv.slice(2),
  deps: BrevoIngestMainDeps = {},
): Promise<void> {
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  (deps.loadEnv ?? loadProjectEnv)();

  const dbPath = getArg(argv, "db") || DEFAULT_DB_PATH;
  const manifestPath = getArg(argv, "manifest") || DEFAULT_MANIFEST_PATH;
  const accountFilter = getArg(argv, "account");
  const limit = getIntArg(argv, "limit", { min: 1 });
  const concurrency = getIntArg(argv, "concurrency", { min: 1 }) ?? 4;

  if (accountFilter && !BREVO_ACCOUNTS.some((a) => a.platform === accountFilter)) {
    console.error(`❌ --account inválido: "${accountFilter}" (esperado: brevo_diaria)`);
    process.exitCode = 1;
    return;
  }

  const dbDir = dirname(dbPath);
  const dataRoot = dirname(dbDir);
  if (!existsSync(dataRoot)) {
    console.error(`❌ data/ não existe: ${dataRoot} (ver docs/setup.md, passo 2b)`);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(dbDir)) mkdirSync(dbDir, { recursive: true });
  // #17767: escritor único, antes da cópia de trabalho e de chamar a Brevo.
  const dbConflict = dbConflictAbortMessage(dbPath);
  if (dbConflict) {
    console.error(dbConflict);
    process.exitCode = 1;
    return;
  }

  // #13649: grava numa cópia e instala no fim; o bisync não pega o `.db` no meio.
  const stage = stageDbForAtomicUpdate(dbPath);
  const db = openDiariaSubscribersDb(stage.workPath);
  let attempted = false;
  let manifest = loadManifest(manifestPath);
  const results: AccountIngestResult[] = [];
  const saveProgress: Array<() => void> = [];

  const accounts = accountFilter ? BREVO_ACCOUNTS.filter((a) => a.platform === accountFilter) : BREVO_ACCOUNTS;

  for (const account of accounts) {
    const previous = manifest.entries.find((e) => e.id === account.platform);
    const lastEvent = db.prepare("SELECT MAX(ts) AS ts FROM event WHERE platform = ?").get(account.platform) as {
      ts: string | null;
    };
    const since = coveredSince(previous, lastEvent.ts);
    const carried = {
      ...(since ? { covered_until: since } : {}),
      ...(previous?.failures ? { failures: previous.failures } : {}),
    };
    const apiKey = process.env[account.apiKeyEnv];
    if (!apiKey) {
      console.error(`⚠️  ${account.apiKeyEnv} ausente no env — pulando conta ${account.platform}.`);
      manifest = upsertManifestEntry(manifest, {
        id: account.platform,
        status: "error",
        error: `${account.apiKeyEnv} ausente no env`,
        fetched_at: new Date().toISOString(),
        ...carried,
      });
      process.exitCode = 1;
      continue;
    }
    console.error(`🔄 ingerindo conta ${account.platform}…`);
    try {
      attempted = true;
      const now = new Date().toISOString();
      const result = await ingestAccount(db, apiKey, account.platform, account.listId, dbPath, {
        concurrency,
        limit,
        since,
        failures: previous?.failures,
        afterCommit: (save) => saveProgress.push(save),
      });
      results.push(result);
      const complete = result.contactsFailed === 0 && limit === undefined;
      // Com `--limit` quem não foi tentado continua pendente.
      const failures: ContactFailures = limit === undefined ? {} : { ...previous?.failures };
      for (const id of result.failedIds) {
        const before = previous?.failures?.[String(id)];
        failures[String(id)] = { since: before?.since ?? since, runs: (before?.runs ?? 0) + 1 };
      }
      if (failuresDeserveAlarm(failures, result.contactsProcessed)) process.exitCode = 1;
      manifest = upsertManifestEntry(manifest, {
        id: account.platform,
        status: complete ? "ok" : "partial",
        // Falha por contato não segura a janela dos outros: cada uma guarda a
        // sua em `failures`. Só `--limit` mantém a janela antiga.
        ...(complete
          ? {}
          : limit === undefined
            ? { covered_until: now, failures }
            : { ...carried, failures }),
        counts: {
          contacts_listed: result.contactsListed,
          contacts_processed: result.contactsProcessed,
          contacts_failed: result.contactsFailed,
          events_new: result.eventsNew,
          contacts_out_of_list: result.contactsOutOfList,
        },
        fetched_at: new Date().toISOString(),
      });
      console.error(
        `  ✅ ${account.platform}: ${result.contactsProcessed}/${result.contactsListed} contato(s) · ` +
          `${result.eventsNew} evento(s) novo(s) · ${result.contactsOutOfList} fora da lista · ${result.contactsFailed} falha(s)`,
      );
    } catch (e) {
      console.error(`  ⚠️  ${account.platform} interrompida: ${e instanceof Error ? e.message : String(e)}. Re-rode pra continuar de onde parou.`);
      manifest = upsertManifestEntry(manifest, {
        id: account.platform,
        status: "partial",
        error: e instanceof Error ? e.message : String(e),
        fetched_at: new Date().toISOString(),
        ...carried,
      });
      process.exitCode = 1;
    }
  }

  db.close();

  // #7204 (pós-#7249): último passo — refresca `event.edicao_canonica` com o
  // dado recém-ingerido (fail-soft, ver docstring de `runCanonicalEdicaoBackfillFailSoft`).
  const canonicalEdicaoBackfill = runCanonicalEdicaoBackfillFailSoft(stage.workPath);

  if (attempted) commitStagedDbUpdate(stage);
  else discardStagedDbUpdate(stage);
  for (const save of saveProgress) save();
  // Só depois do store instalado: o manifest nunca afirma o que não foi gravado.
  saveManifest(manifestPath, manifest);

  console.log(
    JSON.stringify(
      {
        db: dbPath,
        manifest: manifestPath,
        accounts: results,
        canonical_edicao_backfill: canonicalEdicaoBackfill,
      },
      null,
      2,
    ),
  );
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[diaria-subscribers-ingest-brevo] erro fatal: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
