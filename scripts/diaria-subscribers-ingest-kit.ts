#!/usr/bin/env node
/**
 * diaria-subscribers-ingest-kit.ts (#6464 fatia 3 — #6586)
 *
 * Ingere no store unificado (`scripts/lib/diaria-subscribers-db.ts`) os
 * eventos por assinante × broadcast do Kit — os 4 eixos que
 * `POST /v4/subscribers/filter` expõe: `sent`, `delivered`, `opens`,
 * `clicks` (identidade real, não só contagem — o único endpoint do Kit que
 * devolve QUEM). Reusa `fetchAudience`/`drainPages`/`todasOuNenhuma`, já
 * endurecidos em `scripts/kit-provider-split.ts` (envelope 2xx malformado
 * tratado como erro, nunca fim-de-lista silencioso; `Promise.allSettled`
 * reporta TODAS as falhas concorrentes, não só a 1ª).
 *
 * Miolo puro (mapeamento eixo→evento, chave natural, guard anti-fabricação,
 * escrita idempotente): `scripts/lib/kit-subscribers-ingest.ts`. Este
 * arquivo é só a camada de I/O — fetch real + persistência do manifest.
 *
 * ## Retomável — `kit-ingest-manifest.json`
 *
 * Mesmo padrão de `apply-mcp-subscriber-engagement.ts` (#6465): 1 entry por
 * broadcast, status `ok`/`partial`/`error`. Re-rodar só refaz o que ainda
 * não está `ok` — nunca reprocessa um broadcast já confirmado. Só broadcasts
 * `status: "completed"` (efetivamente enviados) entram na enumeração — um
 * rascunho/agendado não tem audiência real pra ingerir ainda.
 *
 * Desde o #13649 a retomada é por EXECUÇÃO, não por broadcast: a escrita vai
 * para uma cópia de trabalho do `.db` que só vira o store no `rename` do fim
 * (`stageDbForAtomicUpdate`, para o bisync de `data/` nunca copiar o arquivo
 * no meio da escrita), e o manifest é gravado depois desse commit. Processo
 * morto no meio perde a execução inteira; a seguinte refaz (idempotente).
 *
 * ## Guard anti-fabricação (#6496)
 *
 * Um broadcast só vira `ok` no manifest se a contagem do eixo `sent`
 * ingerida bater exatamente com `stats.recipients` do próprio Kit
 * (`verifyKitIngestion`, `kit-subscribers-ingest.ts`) — divergência marca
 * `partial` (os eventos já coletados são gravados mesmo assim, idempotente;
 * a re-rodada seguinte tenta de novo).
 *
 * Exceção (#16666): falta de até `KIT_FALTA_TOLERADA` que não diminuiu na
 * releitura de um envio com mais de `ENVIO_RECENTE_MS` vira `ok`, com a
 * diferença em `counts.falta_aceita`. Releitura que falha (ou volta
 * incompleta sobre um envio já lido) mantém o status e os `counts` anteriores
 * e só anota `error`. 429: ver `lib/kit-rate-limit.ts`.
 *
 * ## Passo 1 (#7174) — ingestão de ROSTER, popula `subscription`
 *
 * Antes da ingestão de audiência por broadcast (acima), este CLI agora lista
 * o roster COMPLETO do Kit (`status: "all"`) e grava 1 `subscriber` + 1
 * `subscription` + eventos `subscribe`/`unsub` por assinante
 * (`ingestKitRoster`, `kit-subscribers-ingest.ts`) — fecha o buraco de
 * `subscription` nunca ser populada pelo lado Kit. **Dry-run por padrão**:
 * SEMPRE lista o roster (custa a chamada de rede), mas só GRAVA no store com
 * `--write` explícito — escritor único (a task agendada `Diaria-Kit-Roster-
 * Ingest`, `scripts/lib/scheduled-tasks.ts`, é quem passa `--write` por
 * padrão; execução manual sem a flag é só um preview). `--skip-roster` pula
 * o Passo 1 inteiro (nem lista) — útil pra isolar teste do Passo 2
 * (broadcast) sem pagar a chamada de roster a cada invocação manual.
 *
 * ## Snapshot diário do Kit ativo (#7916, fatia 3/N)
 *
 * Toda execução com `--write` também acrescenta 1 linha em
 * `data/metrics/kit-active-history.jsonl` (`getKitActiveSummary(db)` logo
 * após `ingestKitRoster` gravar) — piggyback sem chamada de rede nova. Ver
 * `scripts/lib/metrics/kit-active-history.ts` pro formato/leitura.
 *
 * E, ainda no `--write` (#11846), grava o evento `confirm` (double opt-in)
 * comparando os últimos snapshots diários de estado
 * (`data/subscriber-state-snapshots/kit/`, `--snapshot-root` sobrepõe):
 * transição `inactive -> active` vira `confirm` com `ts` no dia do snapshot.
 * Só disco local, sem chamada de rede nova; falha avisa e segue
 * (`ingestKitConfirmationsFromSnapshots`, `kit-subscribers-ingest.ts`).
 *
 * Uso:
 *   npx tsx scripts/diaria-subscribers-ingest-kit.ts [--db <p>] [--manifest <p>]
 *     [--limit N] [--broadcast <id>] [--write] [--skip-roster] [--captura-log <p>]
 *     [--kit-active-history <p>] [--config <platform.config.json>] [--snapshot-root <p>]
 *
 * Broadcasts de onboarding (lotes do transporte Kit, #7922) ficam FORA da
 * ingestão — ver `scripts/lib/onboarding-broadcast-exclusion.ts` (#7916).
 *
 * Requer `KIT_API_KEY` no env (`resolveKitConfig`, lança se ausente — mesmo
 * fail-fast do resto da camada Kit). Stdout: JSON summary. Stderr: progresso.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, appendFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getArg, getIntArg, hasFlag, isMainModule, applyCliAction, type CliSpec } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { conflictChainOriginalName } from "./lib/sync-conflict-copy.ts";
import {
  listBroadcasts,
  getBroadcastStats,
  getBroadcastClicks,
  type KitBroadcastSummary,
  type KitBroadcastStats,
  type KitBroadcastClick,
} from "./lib/kit-client.ts";
import { fetchAudience, fetchUrlClicks, todasOuNenhuma, type BroadcastAudience, type DrainResult } from "./kit-provider-split.ts";
import {
  DEFAULT_DB_PATH,
  openDiariaSubscribersDb,
  getStoreCounts,
  getKitActiveSummary,
  stageDbForAtomicUpdate,
  commitStagedDbUpdate,
  discardStagedDbUpdate,
} from "./lib/diaria-subscribers-db.ts";
import { runCanonicalEdicaoBackfillFailSoft } from "./lib/diaria-subscribers-edicao-canonica.ts";
import { detectSamePlatformDuplicateIdentities } from "./lib/diaria-subscribers-identity-resolve.ts";
import {
  ingestBroadcastAudience,
  ingestBroadcastUrlClicks,
  verifyKitIngestion,
  ingestKitRoster,
  ingestKitConfirmationsFromSnapshots,
  type KitConfirmationsFromSnapshotsResult,
} from "./lib/kit-subscribers-ingest.ts";
import { snapshotRootDefault } from "./lib/subscriber-state-snapshot.ts";
import { listAllKitSubscribers } from "./lib/kit-subscribers.ts";
import { buildCapturaLogEntry, serializeCapturaLogEntry } from "./lib/metrics/captura-log.ts";
import { buildKitActiveHistoryEntry, serializeKitActiveHistoryEntry } from "./lib/metrics/kit-active-history.ts";
import {
  buildInitialManifest,
  mergeManifestEntries,
  upsertManifestEntry,
  pendingManifestEntries,
  kitEnvioLido,
  kitFalta,
  kitFaltaTolerada,
  manifestCoverageSummary,
  type IngestManifest,
  type IngestManifestEntry,
} from "./lib/diaria-subscribers-ingest-manifest.ts";
import { createKitRetry429, type Retry429 } from "./lib/kit-rate-limit.ts";
import {
  excludeOnboardingBroadcasts,
  readOnboardingBroadcastExclusion,
  type OnboardingBroadcastExclusion,
} from "./lib/onboarding-broadcast-exclusion.ts";

/** Config de onde sai `onboarding.store_path`/`kit_transport.enabled` (#7916 — compat #7922). */
export const DEFAULT_CONFIG_PATH = resolve(import.meta.dirname, "..", "platform.config.json");

/**
 * Arquivos que este CLI escreve além do store, derivados do caminho dele:
 * `manifest` ao lado do `.db`; as duas séries em `../metrics/`, irmão de
 * `data/diaria-subscribers/` e fora do schema do #6464 (ver
 * `lib/metrics/captura-log.ts` e `lib/metrics/kit-active-history.ts`).
 */
export function siblingPathsForDb(dbPath: string): { manifest: string; capturaLog: string; kitActiveHistory: string } {
  const dbDir = dirname(dbPath);
  return {
    manifest: resolve(dbDir, "kit-ingest-manifest.json"),
    capturaLog: resolve(dbDir, "..", "metrics", "captura-log.jsonl"),
    kitActiveHistory: resolve(dbDir, "..", "metrics", "kit-active-history.jsonl"),
  };
}

/** Pacing entre broadcasts — mesma ordem de grandeza medida no #6047
 *  (endpoints singulares do Kit toleram só dezenas de chamadas sequenciais
 *  sem espaçamento antes de 429). Cada broadcast já dispara 5 chamadas
 *  concorrentes (4 eixos + stats); a pausa é ENTRE broadcasts, não dentro. */
export const BROADCAST_PACING_MS = 350;

/** O índice do `/subscribers/filter` atrasa 17 a 22 h depois do envio (#10697):
 *  antes disto a falta ainda pode fechar, então o envio segue sendo relido. */
export const ENVIO_RECENTE_MS = 48 * 3_600_000;

// ---------------------------------------------------------------------------
// Dependências injetáveis (produção = real; teste = fixture)
// ---------------------------------------------------------------------------

export interface KitIngestDeps {
  listAllBroadcasts: () => Promise<KitBroadcastSummary[]>;
  fetchAudience: (broadcastId: number, axis: BroadcastAudience) => Promise<DrainResult>;
  getBroadcastStats: (id: number) => Promise<KitBroadcastStats>;
  sleep: (ms: number) => Promise<void>;
  /** Roster COMPLETO — `status: "all"` sempre (#7174: omitir devolve só
   *  `active` em silêncio, ver `scripts/lib/kit-subscribers.ts`). */
  listAllRosterSubscribers: () => ReturnType<typeof listAllKitSubscribers>;
  /**
   * #7206, ambos OPCIONAIS: refinamento por-link do eixo "clicks", que
   * popula `event.url` (Beehiiv e Brevo já populam; o Kit era o que faltava
   * fechar). `getBroadcastLinkClicks` lista TODOS os links do broadcast,
   * paginado até o fim (REST `/broadcasts/{id}/clicks`, endpoint confirmado
   * ao vivo em #6185 — responde "quais URLs perguntar"; produção usa
   * `getAllBroadcastLinkClicks`, #7454 review — a versão anterior só lia a
   * 1ª página, silenciando links além dela); `fetchUrlClicks` devolve quem
   * clicou em CADA um (`/subscribers/filter` escopado por URL — shape
   * best-effort, ainda não confirmado ao vivo, ver docstring de
   * `kit-provider-split.ts::buildUrlClickFilterBody`).
   *
   * Opcionais de propósito: `makeRealKitIngestDeps` sempre os fornece;
   * fixtures/testes que antecedem o #7206 simplesmente não os populam, e
   * `ingestOneBroadcast` trata a ausência como "pular o refinamento" —
   * fail-soft, nunca afeta os 4 eixos principais nem o guard anti-fabricação
   * (#6496), que seguem ancorados só em `sent`/`stats.recipients`.
   */
  getBroadcastLinkClicks?: (id: number) => Promise<{ clicks: KitBroadcastClick[] }>;
  fetchUrlClicks?: (broadcastId: number, url: string) => Promise<DrainResult>;
  /**
   * #7916 (compat #7922): conjunto de `broadcast_id`s que são LOTES de
   * onboarding do transporte Kit — excluídos da ingestão pra não virarem
   * "edições" no `leitor-v1`. Opcional: ausente, `main()` lê do disco via
   * `readOnboardingBroadcastExclusion(--config)`. Pode lançar (store ilegível sempre, ou ausente
   * com o switch ligado) — ver `scripts/lib/onboarding-broadcast-exclusion.ts`.
   */
  readOnboardingExclusion?: () => OnboardingBroadcastExclusion;
}

/**
 * Detecta cópias de conflito pro arquivo alvo: `.conflictN` do rclone bisync
 * (#17687) e o padrão do OneDrive,
 * medido em `data/run-log.jsonl` (23 cópias, anterior ao rename da máquina
 * #7682 — os arquivos reais levam o nome antigo: `run-log-Neo{,-2..-10}.jsonl`,
 * `run-log-Zenbook{,-2..-6}.jsonl`, `run-log-predator{,-safeBackup-*}.jsonl`).
 * Com um `.db` SQLite no meio, a bifurcação é pior que ruído — ver docstring
 * de `scripts/lib/kit-subscribers-ingest.ts::ingestKitRoster`. Retorna os
 * nomes de arquivo encontrados (vazio = nenhum conflito). @pure sobre a
 * lista de arquivos já lida (a leitura do diretório é do chamador). */
export function detectSiblingConflictFiles(filesInDir: readonly string[], expectedBasename: string): string[] {
  const dot = expectedBasename.lastIndexOf(".");
  const stem = dot === -1 ? expectedBasename : expectedBasename.slice(0, dot);
  const ext = dot === -1 ? "" : expectedBasename.slice(dot);
  // Casa "{stem}-QUALQUERCOISA{ext}" (ex: "diaria-subscribers-Neo.db",
  // "captura-log-safeBackup-0001.jsonl") mas nunca o arquivo esperado em si.
  const re = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-.+${ext.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  return filesInDir.filter((f) => {
    const original = conflictChainOriginalName(f);
    if (original !== null) return original === expectedBasename || re.test(original);
    return f !== expectedBasename && re.test(f);
  });
}

/**
 * Pagina `GET /broadcasts?status=completed` até o fim — só broadcasts
 * efetivamente enviados têm audiência real pra ingerir.
 *
 * `has_next_page=true` sem `end_cursor` é envelope malformado, NUNCA fim de
 * lista silencioso — mesma disciplina de `drainPages` (`kit-provider-split.ts`,
 * achado do review #6491): uma lista de broadcasts truncada em silêncio
 * deixaria broadcasts inteiros fora da enumeração, sem nenhum sinal de erro.
 */
export async function listAllCompletedBroadcasts(): Promise<KitBroadcastSummary[]> {
  const out: KitBroadcastSummary[] = [];
  let after: string | undefined;
  for (;;) {
    const { broadcasts, pagination } = await listBroadcasts({ status: "completed", perPage: 100, after });
    out.push(...broadcasts);
    if (!pagination.has_next_page) break;
    if (!pagination.end_cursor) {
      throw new Error(
        "[diaria-subscribers-ingest-kit] listagem de broadcasts: has_next_page=true mas end_cursor " +
          "ausente — lista truncada, abortando em vez de tratar como fim de lista (#6491).",
      );
    }
    after = pagination.end_cursor;
  }
  return out;
}

/**
 * Pagina `GET /broadcasts/{id}/clicks` até o fim (#7454 review, correctness +
 * silent-failure-hunter, alta confiança) — a chamada anterior (`getBroadcastClicks(id)`,
 * sem `perPage` nem loop) descartava `pagination` e só via a 1ª página. Um
 * broadcast com mais links do que cabem numa página (default do Kit não
 * confirmado; a sonda de clicks (removido na #16520) usava `perPage: 100` no mesmo
 * endpoint) teria os links das páginas seguintes silenciosamente fora do
 * refinamento #7206 — sem erro, sem warning, indistinguível de "só tinha
 * esses links". Mesma disciplina de `listAllCompletedBroadcasts` acima:
 * `has_next_page=true` sem `end_cursor` é envelope malformado, nunca fim de
 * lista silencioso.
 */
export async function getAllBroadcastLinkClicks(id: number): Promise<{ clicks: KitBroadcastClick[] }> {
  const out: KitBroadcastClick[] = [];
  let after: string | undefined;
  for (;;) {
    const { clicks, pagination } = await getBroadcastClicks(id, { perPage: 100, after });
    out.push(...clicks);
    if (!pagination.has_next_page) break;
    if (!pagination.end_cursor) {
      throw new Error(
        `[diaria-subscribers-ingest-kit] getAllBroadcastLinkClicks(${id}): has_next_page=true mas ` +
          "end_cursor ausente — lista de links truncada, abortando em vez de tratar como fim de lista.",
      );
    }
    after = pagination.end_cursor;
  }
  return { clicks: out };
}

export function makeRealKitIngestDeps(retry429: Retry429 = createKitRetry429()): KitIngestDeps {
  return {
    listAllBroadcasts: () => retry429(listAllCompletedBroadcasts),
    fetchAudience: (id, axis) => fetchAudience(id, axis, { retry429 }),
    getBroadcastStats: (id) => retry429(() => getBroadcastStats(id)),
    sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
    // status: "all" SEMPRE (#7174) — nunca omitir a opção, senão a API
    // devolve só `active` em silêncio (ver docstring de kit-subscribers.ts).
    listAllRosterSubscribers: () => listAllKitSubscribers(undefined, { status: "all" }),
    // #7206: produção sempre fornece o refinamento por-link.
    getBroadcastLinkClicks: (id) => retry429(() => getAllBroadcastLinkClicks(id)),
    fetchUrlClicks: (id, url) => fetchUrlClicks(id, url, { retry429 }),
  };
}

/** Releitura que não serve: mantém status e `counts` da leitura anterior. */
function manterAnterior(anterior: IngestManifestEntry, nova: IngestManifestEntry, motivo: string): IngestManifestEntry {
  return { ...anterior, ...(nova.sent_at ? { sent_at: nova.sent_at } : {}), fetched_at: nova.fetched_at, error: motivo };
}

// ---------------------------------------------------------------------------
// Ingestão de 1 broadcast (fail-soft — nunca lança, vira entry "error")
// ---------------------------------------------------------------------------

export interface BroadcastIngestOutcome {
  entry: IngestManifestEntry;
  eventsNew: number;
  eventsAlreadyKnown: number;
}

/**
 * Ingerir 1 broadcast: fetch dos 4 eixos + stats (concorrente, via
 * `todasOuNenhuma` — nomeia TODAS as falhas se mais de uma coleta cair
 * junto), escreve no DB via `ingestBroadcastAudience` por eixo, aplica o
 * guard anti-fabricação, devolve a entry pronta pro manifest.
 *
 * NUNCA lança — uma falha de fetch (rede, 429 esgotado, envelope malformado)
 * vira `status: "error"` na entry, e o broadcast volta em
 * `pendingManifestEntries` na próxima rodada. Mesmo padrão fail-soft
 * por-unidade de `apply-mcp-subscriber-engagement.ts` (#6465).
 *
 * `anterior` é a entry já gravada no manifest (#16666, ver o topo do arquivo).
 */
export async function ingestOneBroadcast(
  db: DatabaseSync,
  broadcast: Pick<KitBroadcastSummary, "id" | "subject" | "published_at" | "send_at">,
  deps: Pick<KitIngestDeps, "fetchAudience" | "getBroadcastStats" | "getBroadcastLinkClicks" | "fetchUrlClicks">,
  now: string = new Date().toISOString(),
  anterior?: IngestManifestEntry,
): Promise<BroadcastIngestOutcome> {
  const id = String(broadcast.id);
  // #6586: `/subscribers/filter` não devolve timestamp por assinante — a
  // precisão de "quando" fica no nível do broadcast, não do evento.
  const ts = broadcast.published_at ?? broadcast.send_at ?? now;
  const enviadoEm = broadcast.published_at ?? broadcast.send_at;
  const sentAt = enviadoEm ? { sent_at: enviadoEm } : {};

  let sent: DrainResult, delivered: DrainResult, opens: DrainResult, clicks: DrainResult, stats: KitBroadcastStats;
  try {
    [sent, delivered, opens, clicks, stats] = await todasOuNenhuma<
      [DrainResult, DrainResult, DrainResult, DrainResult, KitBroadcastStats]
    >([
      deps.fetchAudience(broadcast.id, "sent"),
      deps.fetchAudience(broadcast.id, "delivered"),
      deps.fetchAudience(broadcast.id, "opens"),
      deps.fetchAudience(broadcast.id, "clicks"),
      deps.getBroadcastStats(broadcast.id),
    ]);
  } catch (e) {
    const falha: IngestManifestEntry = {
      id,
      label: broadcast.subject,
      ...sentAt,
      status: "error",
      error: e instanceof Error ? e.message : String(e),
      fetched_at: now,
    };
    return {
      entry: anterior?.counts ? manterAnterior(anterior, falha, `releitura falhou: ${falha.error}`) : falha,
      eventsNew: 0,
      eventsAlreadyKnown: 0,
    };
  }

  const axes: Array<[BroadcastAudience, DrainResult]> = [
    ["sent", sent],
    ["delivered", delivered],
    ["opens", opens],
    ["clicks", clicks],
  ];
  let eventsNew = 0;
  let eventsAlreadyKnown = 0;
  const counts: Record<string, number> = {};
  for (const [axis, result] of axes) {
    const r = ingestBroadcastAudience(db, broadcast.id, axis, result.emails, ts, now);
    eventsNew += r.newEvents;
    eventsAlreadyKnown += r.alreadyKnown;
    counts[axis] = result.emails.length;
  }
  counts.recipients_reportados = stats.recipients;

  // #7206: refinamento OPCIONAL por-link do eixo "clicks" — popula
  // `event.url`. Fail-soft de propósito: uma falha aqui (rede, shape ainda
  // não confirmado ao vivo — ver docstring de `buildUrlClickFilterBody`)
  // NUNCA derruba os 4 eixos principais já gravados acima, nem muda o guard
  // anti-fabricação abaixo (ancorado só em "sent"/`stats.recipients`).
  let urlClicksError: string | undefined;
  if (deps.getBroadcastLinkClicks && deps.fetchUrlClicks) {
    // #7454 review (silent-failure-hunter, correctness — alta confiança):
    // `counts.clicks_com_url` só era atribuído DEPOIS do loop inteiro — se um
    // link no meio lançasse, os links anteriores já tinham sido gravados no
    // banco (efeito colateral real e correto), mas o manifest reportava
    // `clicks_com_url: undefined`, como se nada tivesse sido processado.
    // Inicializar antes do loop e incrementar dentro dele preserva o
    // progresso parcial no manifest mesmo quando o loop aborta no meio.
    counts.clicks_com_url = 0;
    try {
      const { clicks: linkClicks } = await deps.getBroadcastLinkClicks(broadcast.id);
      // Sequencial de propósito (nunca Promise.all) — #6047 já mediu que
      // endpoints singulares do Kit toleram só dezenas de chamadas seguidas
      // sem espaçamento antes de 429; este broadcast já soma 5 chamadas
      // concorrentes acima (4 eixos + stats) mais 1+N aqui (1 listagem de
      // links + até N `fetchUrlClicks`). Paralelizar este loop reintroduziria
      // a rajada que o desenho do arquivo evita entre broadcasts.
      for (const linkClick of linkClicks) {
        if (!linkClick.url || linkClick.unique_clicks <= 0) continue;
        const urlResult = await deps.fetchUrlClicks(broadcast.id, linkClick.url);
        // #13268: o filtro por URL é "clicou neste broadcast E nesta URL"
        // (ver `buildUrlClickFilterBody`); quem clicou na mesma URL em outro
        // broadcast pode entrar. Mais gente do que o `unique_clicks` do Kit
        // para o link = a aproximação vazou: o link fica de fora em vez de
        // gravar clique atribuído a quem não clicou. Não é erro (repetir não
        // muda o resultado), então não marca `partial`; fica contado.
        if (urlResult.emails.length > linkClick.unique_clicks) {
          counts.links_descartados_por_excesso = (counts.links_descartados_por_excesso ?? 0) + 1;
          console.error(
            `  ⚠️  broadcast ${id}: link ${linkClick.url} descartado — filtro devolveu ` +
              `${urlResult.emails.length} e o Kit conta ${linkClick.unique_clicks} clique(s) único(s) (#13268).`,
          );
          continue;
        }
        const r = ingestBroadcastUrlClicks(db, broadcast.id, linkClick.url, urlResult.emails, ts, now);
        eventsNew += r.newEvents;
        eventsAlreadyKnown += r.alreadyKnown;
        counts.clicks_com_url += r.newEvents + r.alreadyKnown;
      }
    } catch (e) {
      urlClicksError = e instanceof Error ? e.message : String(e);
    }
  }

  const guard = verifyKitIngestion(sent.emails.length, stats.recipients);
  const combinedError = [guard.reason, urlClicksError ? `refinamento por-link (#7206): ${urlClicksError}` : undefined]
    .filter((x): x is string => Boolean(x))
    .join(" | ");
  // #7454 review (silent-failure-hunter + type-design-analyzer, achado
  // convergente, alta confiança): antes, `status` vinha SÓ de `guard.ok` —
  // uma falha real do refinamento por-link (rede, ou o shape ainda não
  // confirmado ao vivo do filtro por URL, ver `buildUrlClickFilterBody`)
  // saía como `status: "ok"` com o erro perdido dentro de `error`.
  // `pendingManifestEntries` só reoferece entries com `status !== "ok"` —
  // uma falha assim nunca seria retentada, e `manifestCoverageSummary`
  // contaria "100% ok" com o refinamento inteiro quebrado desde o 1º
  // broadcast. `urlClicksError` agora também força `status: "partial"`
  // (mesmo status já usado por "guard não bateu" — os 4 eixos principais
  // e o guard anti-fabricação continuam intocados por essa mudança,
  // `guard.ok` nunca é derivado de `urlClicksError`).
  const status = guard.ok && !urlClicksError ? "ok" : "partial";
  if (urlClicksError) {
    console.error(`  ⚠️  broadcast ${id}: ${combinedError}`);
  }
  let entry: IngestManifestEntry = {
    id,
    label: broadcast.subject,
    ...sentAt,
    status,
    counts,
    fetched_at: now,
    ...(combinedError ? { error: combinedError } : {}),
  };
  const falta = kitFalta(entry);
  const faltaAnterior = anterior ? kitFalta(anterior) : null;
  if (anterior && kitEnvioLido(anterior) && !kitEnvioLido(entry)) {
    entry = manterAnterior(anterior, entry, `releitura incompleta: ${combinedError}`);
  } else if (
    status === "partial" &&
    !urlClicksError &&
    kitFaltaTolerada(entry) &&
    faltaAnterior !== null &&
    falta! >= faltaAnterior &&
    // Sem data de envio a comparação dá `false`: segue relendo.
    Date.parse(now) - Date.parse(enviadoEm ?? "") >= ENVIO_RECENTE_MS
  ) {
    const { error: _motivo, ...semErro } = entry;
    entry = { ...semErro, status: "ok", counts: { ...counts, falta_aceita: falta! } };
  }
  return {
    entry,
    eventsNew,
    eventsAlreadyKnown,
  };
}

// ---------------------------------------------------------------------------
// Manifest I/O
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

/** #16789: flags aceitas; o resto sai 2 antes de qualquer rede ou escrita. */
export const CLI_SPEC: CliSpec = {
  script: "scripts/diaria-subscribers-ingest-kit.ts",
  booleans: ["write", "skip-roster"],
  values: ["db", "manifest", "limit", "broadcast", "captura-log", "kit-active-history", "config", "snapshot-root"],
  errorExit: 2,
};

export async function main(
  argv: string[] = process.argv.slice(2),
  // Injetável (#6586 self-review): permite testar `main()` ponta-a-ponta
  // com fixtures, sem rede real — produção nunca passa isto, cai no default.
  deps: KitIngestDeps = makeRealKitIngestDeps(),
): Promise<void> {
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv();

  const dbPath = getArg(argv, "db") || DEFAULT_DB_PATH;
  // #17098: os defaults acompanham o `--db`; um store temporário nunca grava
  // manifest nem séries no `data/` real.
  const manifestPath = getArg(argv, "manifest") || siblingPathsForDb(dbPath).manifest;
  const limit = getIntArg(argv, "limit", { min: 1 });
  const broadcastFilter = getIntArg(argv, "broadcast", { min: 1 });
  const configPath = getArg(argv, "config") || DEFAULT_CONFIG_PATH;

  const dbDir = dirname(dbPath);
  const dataRoot = dirname(dbDir);
  if (!existsSync(dataRoot)) {
    console.error(`❌ data/ não existe: ${dataRoot} (ver docs/setup.md, passo 2b)`);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(dbDir)) mkdirSync(dbDir, { recursive: true });

  // #13649: a ingestão grava por ~20 min (roster + broadcasts com pacing), e o
  // bisync de `data/` que passava nessa janela abortava com "source file is
  // being updated" no `.db`. Toda a escrita vai para uma cópia de trabalho que
  // o bisync ignora (`stageDbForAtomicUpdate`), e o store definitivo só muda
  // no `rename` do fim. O manifest acompanha: só é gravado DEPOIS do commit do
  // banco, senão um processo morto no meio (timeout da unit, OOM) deixaria o
  // manifest dizendo `ok` para broadcasts cujos eventos ficaram na cópia
  // descartada. Exceção no meio ainda commita o progresso parcial, como antes
  // (a escrita direta já persistia o que tinha sido gravado).
  const staged = stageDbForAtomicUpdate(dbPath);
  const manifestOut: { value: IngestManifest | null } = { value: null };
  let outcome: "commit" | "discard" = "commit";
  let bodyError: unknown = null;
  try {
    outcome = await ingestIntoWorkDb({
      argv,
      deps,
      dbPath,
      workPath: staged.workPath,
      manifestPath,
      manifestOut,
      limit,
      broadcastFilter,
      configPath,
      dataRoot,
    });
  } catch (e) {
    bodyError = e;
  }
  if (outcome === "discard") {
    discardStagedDbUpdate(staged);
  } else {
    try {
      commitStagedDbUpdate(staged);
      if (manifestOut.value) saveManifest(manifestPath, manifestOut.value);
    } catch (e) {
      discardStagedDbUpdate(staged);
      console.error(
        `❌ commit atômico do store falhou — store definitivo e manifest ficaram como estavam (#13649): ` +
          (e instanceof Error ? e.message : String(e)),
      );
      if (bodyError === null) throw e;
    }
  }
  if (bodyError !== null) throw bodyError;
}

interface IngestIntoWorkDbCtx {
  argv: string[];
  deps: KitIngestDeps;
  /** Store definitivo — só aparece no resumo; a escrita vai para `workPath`. */
  dbPath: string;
  workPath: string;
  manifestPath: string;
  /** Último manifest da execução; `main` grava depois do commit do banco (#13649). */
  manifestOut: { value: IngestManifest | null };
  limit: number | undefined;
  broadcastFilter: number | undefined;
  configPath: string;
  dataRoot: string;
}

/**
 * Corpo da ingestão sobre a cópia de trabalho do store (#13649). Devolve
 * `"discard"` quando a execução abortou ANTES de gravar por regra de escritor
 * único (cópia de conflito): aí nem a cópia de trabalho deve virar o store.
 */
async function ingestIntoWorkDb(ctx: IngestIntoWorkDbCtx): Promise<"commit" | "discard"> {
  const db = openDiariaSubscribersDb(ctx.workPath);
  // #13747: `main` commita a cópia de trabalho também quando o corpo lança, e
  // `atomicCommitRebuild` exige a conexão FECHADA: o store roda em WAL, o
  // commit faz o rename do `.db` e apaga o `-wal`. Com a conexão aberta, os
  // frames ainda não checkpointados (o roster gravado, abaixo do
  // autocheckpoint) sumiam e o store final podia nem abrir. O close limpo
  // checkpointa. As saídas antecipadas do corpo já fecham; `isOpen` evita o
  // 2º close, que no `node:sqlite` lança.
  try {
    return await ingestIntoOpenWorkDb(ctx, db);
  } finally {
    if (db.isOpen) db.close();
  }
}

async function ingestIntoOpenWorkDb(ctx: IngestIntoWorkDbCtx, db: DatabaseSync): Promise<"commit" | "discard"> {
  const { argv, deps, dbPath, workPath, manifestPath, manifestOut, limit, broadcastFilter, configPath, dataRoot } = ctx;

  // -------------------------------------------------------------------------
  // Passo 1 (#7174): ingestão de ROSTER — popula `subscription`, que a
  // ingestão de audiência por broadcast abaixo nunca tocava. Escritor único
  // (mesma disciplina de `data/run-log.jsonl` fork por máquina): execução
  // MANUAL é dry-run por padrão; `--write` explícito grava de verdade. A
  // task agendada no `300` (Diaria-Kit-Roster-Ingest,
  // scripts/lib/scheduled-tasks.ts) sempre passa `--write`.
  // -------------------------------------------------------------------------
  const capturaLogPath = getArg(argv, "captura-log") || siblingPathsForDb(dbPath).capturaLog;
  const kitActiveHistoryPath = getArg(argv, "kit-active-history") || siblingPathsForDb(dbPath).kitActiveHistory;
  const shouldWriteRoster = hasFlag(argv, "write");
  const skipRoster = hasFlag(argv, "skip-roster"); // #6586-only regression fixtures não têm listAllRosterSubscribers
  let rosterSummary: { total: number; written: boolean; novosGravados: number; eventosEstado: number } | null = null;
  // #11846: snapshots diários de estado do Kit, insumo do evento `confirm`.
  const snapshotRoot = getArg(argv, "snapshot-root") || snapshotRootDefault(dataRoot);
  let confirmSummary: KitConfirmationsFromSnapshotsResult | { error: string } | null = null;

  if (!skipRoster) {
    const capturaLogDir = dirname(capturaLogPath);
    if (shouldWriteRoster) {
      if (existsSync(capturaLogDir)) {
        const siblingConflicts = detectSiblingConflictFiles(readdirSync(capturaLogDir), "captura-log.jsonl");
        if (siblingConflicts.length > 0) {
          console.error(
            `❌ cópias de conflito de sync detectadas em ${capturaLogDir}: ${siblingConflicts.join(", ")} — ` +
              `abortando a escrita do roster (escritor único). Conferir as cópias e mover para _conflitos-AAMMDD/.`,
          );
          process.exitCode = 1;
          db.close();
          return "discard";
        }
      }
    }

    console.error(`📇 listando roster completo do Kit (status: "all")${shouldWriteRoster ? "" : " [dry-run — passe --write pra gravar]"}…`);
    // #7478-7481: `deps.listAllRosterSubscribers()`/`ingestKitRoster()` podem
    // lançar (erro de rede/API do Kit) — sem este try/catch, a exceção subia
    // direto pro `main().catch()` no rodapé do arquivo SEM nunca passar pelo
    // `appendFileSync(capturaLogPath, ...)` abaixo, contradizendo o contrato
    // documentado em `captura-log.ts` ("a linha ainda é gravada mesmo em
    // falha, pra provar que a execução RODOU"): o dia inteiro ficava
    // indistinguível de "task nunca rodou" pro sinal de frescor do #7180
    // (achado ao vivo: falha real do Kit em 2026-09-24 07:25 BRT, exit 1,
    // ZERO linha em captura-log.jsonl — `check-metrics-health.ts` reportou
    // "sem execução registrada" quando na verdade a execução rodou e
    // falhou). Só grava a linha de falha quando `--write` (mesmo escopo do
    // resto do Passo 1 — dry-run nunca toca o log).
    let roster: Awaited<ReturnType<KitIngestDeps["listAllRosterSubscribers"]>>;
    try {
      roster = await deps.listAllRosterSubscribers();
    } catch (e) {
      if (shouldWriteRoster) {
        mkdirSync(capturaLogDir, { recursive: true });
        const failEntry = buildCapturaLogEntry({
          platform: "kit",
          capturedAt: new Date().toISOString(),
          totalRetornadoApi: 0,
          novosGravados: 0,
          eventosEstado: 0,
          exit: 1,
          origemSerie: "kit-vivo",
        });
        appendFileSync(capturaLogPath, serializeCapturaLogEntry(failEntry));
        console.error(
          `❌ listagem do roster do Kit falhou — linha de FALHA (exit:1) gravada em ${capturaLogPath} ` +
            `antes de propagar o erro: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      db.close();
      throw e;
    }
    console.error(`  …${roster.length} assinante(s) no roster.`);

    if (shouldWriteRoster) {
      const capturedAt = new Date().toISOString();
      // #8918 review (P2/alta confiança): a linha de SUCESSO (exit:0) só
      // pode ser gravada UMA vez por execução. `capturaLogged` é o guard —
      // se `ingestKitRoster` já tiver gravado exit:0 com sucesso, o catch
      // abaixo (que agora também cobre o piggyback de kit-active-history)
      // NUNCA grava um exit:1 em cima, mesmo que o piggyback lance DEPOIS
      // do append de sucesso. Sem isto, uma falha só no piggyback (ex.:
      // `getKitActiveSummary`/SQLite ocupado) produzia 2 linhas pra MESMA
      // execução — exit:0 seguido de exit:1 — o que quebra a leitura de
      // `hasCaptureOnDay` (ainda correta, 1 linha já basta) mas também a de
      // qualquer consumidor futuro que espere no máximo 1 linha por
      // `captura_id`/janela curta (ex.: séries de "quantas execuções
      // rodaram hoje").
      let capturaLogged = false;
      try {
        const result = ingestKitRoster(db, roster, capturedAt);
        mkdirSync(capturaLogDir, { recursive: true });
        const eventosEstado = result.subscribeEvents.newEvents + result.unsubEvents.newEvents;
        const logEntry = buildCapturaLogEntry({
          platform: "kit",
          capturedAt,
          totalRetornadoApi: roster.length,
          novosGravados: result.subscribeEvents.newEvents,
          eventosEstado,
          exit: 0,
          // #7179 (F7): distingue esta linha (série viva, por-EXECUÇÃO) das
          // linhas por-DIA que o backfill histórico escreve.
          origemSerie: "kit-vivo",
        });
        appendFileSync(capturaLogPath, serializeCapturaLogEntry(logEntry));
        capturaLogged = true;
        rosterSummary = { total: roster.length, written: true, novosGravados: result.subscribeEvents.newEvents, eventosEstado };
        console.error(
          `  …roster gravado: ${result.subscriptionsWritten} subscription(s), ${result.subscribeEvents.newEvents} novo(s) cadastro(s), ${eventosEstado} evento(s) de estado.`,
        );

        // #7916 (fatia 3/N): snapshot diário do Kit ativo, piggyback nesta
        // mesma execução — sem chamada de rede nova (mesmo `db` já atualizado
        // acima por `ingestKitRoster`). Fecha a lacuna documentada na
        // docstring de `studio-metrics.ts`: `baseAtivaAnterior` deixa de
        // depender só do dia atual pra decidir "ontem" assim que houver
        // história suficiente acumulada (ver `kit-active-history.ts`). Se
        // ISTO lançar, o roster já foi gravado com sucesso (exit:0 acima) —
        // `capturaLogged` impede o catch de duplicar a linha.
        const kitActiveHistoryDir = dirname(kitActiveHistoryPath);
        mkdirSync(kitActiveHistoryDir, { recursive: true });
        const kitActiveSummary = getKitActiveSummary(db);
        const historyEntry = buildKitActiveHistoryEntry({
          capturedAt,
          count: kitActiveSummary.count,
          asOf: kitActiveSummary.asOf,
        });
        appendFileSync(kitActiveHistoryPath, serializeKitActiveHistoryEntry(historyEntry));
        console.error(`  …kit-active-history: ${historyEntry.count} ativo(s) em ${historyEntry.dia}.`);
      } catch (e) {
        // Mesmo raciocínio do catch acima: `ingestKitRoster`/gravação do
        // history podem lançar (ex.: SQLite ocupado) DEPOIS de já termos o
        // roster — sem isto, este 2º ponto de falha também sumiria do log.
        // Só grava a linha de falha quando o roster em si AINDA NÃO foi
        // registrado com sucesso (`!capturaLogged`) — ver comentário acima.
        if (!capturaLogged) {
          mkdirSync(capturaLogDir, { recursive: true });
          const failEntry = buildCapturaLogEntry({
            platform: "kit",
            capturedAt,
            totalRetornadoApi: roster.length,
            novosGravados: 0,
            eventosEstado: 0,
            exit: 1,
            origemSerie: "kit-vivo",
          });
          appendFileSync(capturaLogPath, serializeCapturaLogEntry(failEntry));
          console.error(
            `❌ ingestão do roster do Kit falhou — linha de FALHA (exit:1) gravada em ${capturaLogPath} ` +
              `antes de propagar o erro: ${e instanceof Error ? e.message : String(e)}`,
          );
        } else {
          console.error(
            `❌ kit-active-history (piggyback pós-roster) falhou — roster JÁ foi gravado com sucesso (exit:0) ` +
              `em ${capturaLogPath}, nenhuma linha adicional gravada: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        db.close();
        throw e;
      }

      // #11846: evento `confirm` a partir dos snapshots diários de estado
      // (`subscriber-state-snapshot.ts`, task 23:55 BRT; esta roda 04:40, então
      // o snapshot da véspera já está lá). Enriquecimento: o funil tem fallback
      // pelo estado nativo do Kit, então falha aqui avisa e segue, sem derrubar
      // o roster já gravado nem a ingestão de broadcasts abaixo.
      try {
        const emailById = new Map(roster.map((s) => [s.id, s.email_address]));
        const r = ingestKitConfirmationsFromSnapshots(db, snapshotRoot, emailById);
        confirmSummary = r;
        console.error(
          `  …confirm: ${r.newEvents} novo(s), ${r.alreadyKnown} já conhecido(s) em ${r.datesProcessed.length} par(es) de snapshot` +
            (r.skippedNoEmail > 0 ? `; ⚠️ ${r.skippedNoEmail} transição(ões) inactive→active sem e-mail no roster, puladas` : "") +
            ".",
        );
      } catch (e) {
        confirmSummary = { error: e instanceof Error ? e.message : String(e) };
        console.error(`❌ evento confirm (#11846) falhou — roster e broadcasts seguem: ${confirmSummary.error}`);
      }
    } else {
      rosterSummary = { total: roster.length, written: false, novosGravados: 0, eventosEstado: 0 };
    }
  }

  // #7916 (compat #7922): lotes de onboarding do transporte Kit são
  // broadcasts `completed` como qualquer edição — sem este filtro virariam
  // eventos com `edicao=broadcast_id` e inflariam o leitor-v1 da coorte nova.
  // Lido ANTES de listar: store ilegível (sempre) ou ausente com o switch ligado aborta aqui.
  let onboardingExclusion: OnboardingBroadcastExclusion;
  try {
    onboardingExclusion = (deps.readOnboardingExclusion ?? (() => readOnboardingBroadcastExclusion(configPath)))();
  } catch (e) {
    db.close();
    throw e;
  }
  if (onboardingExclusion.warning) console.error(`⚠️  ${onboardingExclusion.warning}`);

  console.error("📇 listando broadcasts completados do Kit…");
  const { kept: broadcasts, excluded: onboardingBroadcasts } = excludeOnboardingBroadcasts(
    await deps.listAllBroadcasts(),
    onboardingExclusion.ids,
  );
  console.error(`  …${broadcasts.length} broadcast(s) completados de edição (lotes de onboarding já excluídos).`);
  if (onboardingBroadcasts.length > 0) {
    console.error(
      `  …${onboardingBroadcasts.length} broadcast(s) de onboarding (lotes do transporte Kit, #7922) fora da ingestão: ` +
        onboardingBroadcasts.map((b) => b.id).join(", "),
    );
  }

  let manifest = loadManifest(manifestPath);
  manifest = mergeManifestEntries(
    manifest,
    broadcasts.map((b) => ({ id: String(b.id), label: b.subject, sent_at: b.published_at ?? b.send_at ?? undefined })),
    new Date().toISOString(),
  );
  manifestOut.value = manifest;

  const byId = new Map(broadcasts.map((b) => [String(b.id), b]));
  let pending = pendingManifestEntries(manifest).filter((e) => byId.has(e.id));
  if (broadcastFilter !== undefined) pending = pending.filter((e) => e.id === String(broadcastFilter));
  if (limit !== undefined) pending = pending.slice(0, limit);

  console.error(`🔎 ${pending.length} broadcast(s) pendente(s) de ${broadcasts.length} total.`);

  let eventsNewTotal = 0;
  let eventsAlreadyKnownTotal = 0;
  let processed = 0;

  for (const entry of pending) {
    const broadcast = byId.get(entry.id)!;
    const outcome = await ingestOneBroadcast(db, broadcast, deps, undefined, entry);
    manifest = upsertManifestEntry(manifest, outcome.entry);
    // #13649: o manifest vai pro disco junto com o banco, no commit atômico do
    // fim (`main`). Antes era gravado a cada broadcast, o que reescrevia o
    // arquivo dezenas de vezes na janela do bisync (`md5 differ`).
    manifestOut.value = manifest;
    eventsNewTotal += outcome.eventsNew;
    eventsAlreadyKnownTotal += outcome.eventsAlreadyKnown;
    processed++;
    console.error(
      `  …[${processed}/${pending.length}] broadcast ${entry.id} (${outcome.entry.status}) — ` +
        `${outcome.eventsNew} evento(s) novo(s), ${outcome.eventsAlreadyKnown} já conhecido(s)`,
    );
    if (processed < pending.length) await deps.sleep(BROADCAST_PACING_MS);
  }

  db.close();

  const coverage = manifestCoverageSummary(manifest);
  // #7204 (pós-#7249): último passo — refresca `event.edicao_canonica` com o
  // dado recém-ingerido (fail-soft, ver docstring de `runCanonicalEdicaoBackfillFailSoft`).
  const canonicalEdicaoBackfill = runCanonicalEdicaoBackfillFailSoft(workPath);
  // #8236 item 3: detector de identidade partida DENTRO da plataforma Kit —
  // conta e-mails com >1 subscriber_id no Kit (o defeito que o fix de
  // `ensureSubscriber`, item 1/#8259, previne daqui pra frente, mas não cura
  // o que já está partido — item 2, cura manual do editor). Mesmo padrão
  // fail-soft de `runCanonicalEdicaoBackfillFailSoft` acima: nunca derruba a
  // ingestão por causa deste passo de leitura, e nunca fabrica um `0`
  // quando a leitura falha — `null` propaga "não avaliado" honestamente.
  let samePlatformDuplicateReport: ReturnType<typeof detectSamePlatformDuplicateIdentities> | null = null;
  try {
    const dupDb = openDiariaSubscribersDb(workPath);
    try {
      samePlatformDuplicateReport = detectSamePlatformDuplicateIdentities(dupDb);
    } finally {
      dupDb.close();
    }
  } catch (e) {
    console.error(
      `[diaria-subscribers-ingest-kit] detector de identidade partida (#8236 item 3) falhou — ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const kitDuplicateStat = samePlatformDuplicateReport?.by_platform.find((p) => p.platform === "kit") ?? null;
  if (kitDuplicateStat && kitDuplicateStat.duplicate_email_groups > 0) {
    console.error(
      `⚠️  identidade partida no Kit (#8236): ${kitDuplicateStat.duplicate_email_groups} e-mail(s) com >1 subscriber_id ` +
        `na mesma plataforma (${kitDuplicateStat.duplicate_subscribers} assinante(s) ao todo) — cura é ação manual do ` +
        "editor via `diaria-subscribers-resolve-identity.ts --apply` (item 2 da issue), nunca automática.",
    );
  }
  console.log(
    JSON.stringify(
      {
        db: dbPath,
        manifest: manifestPath,
        roster: rosterSummary,
        // #11846: `null` = não rodou (dry-run ou --skip-roster).
        confirm_events: confirmSummary,
        // #7916: só broadcasts de EDIÇÃO — os lotes de onboarding já saíram
        // (listados em `onboarding_broadcasts_excluded`).
        broadcasts_total: broadcasts.length,
        onboarding_broadcasts_excluded: onboardingBroadcasts.map((b) => String(b.id)),
        // #7916: de onde veio a exclusão — distingue "store lido, sem lotes"
        // (`source: "store"`) de "exclusão desligada" (`store-absent`).
        onboarding_exclusion: {
          source: onboardingExclusion.source,
          kit_transport_enabled: onboardingExclusion.kitTransportEnabled,
          warning: onboardingExclusion.warning,
        },
        // #7916: lotes sem broadcast_id e não cancelados — possíveis
        // broadcasts órfãos (gap #1 da #7922) que NÃO foram excluídos.
        onboarding_orphan_lots: [...(onboardingExclusion.orphanLots ?? [])],
        processed_this_run: processed,
        events_new: eventsNewTotal,
        events_already_known: eventsAlreadyKnownTotal,
        coverage,
        canonical_edicao_backfill: canonicalEdicaoBackfill,
        same_platform_duplicate_identities_kit: kitDuplicateStat,
      },
      null,
      2,
    ),
  );
  return "commit";
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[diaria-subscribers-ingest-kit] erro fatal: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
