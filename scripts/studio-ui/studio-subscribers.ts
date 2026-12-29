/**
 * studio-subscribers.ts (#6464 fatia 6 — #6590)
 *
 * Camada de leitura pra `GET /api/subscribers/search` e
 * `GET /api/subscribers/cohort`: busca por e-mail → timeline unificada, e
 * visão de coorte por migração — sobre o store unificado
 * (`scripts/lib/diaria-subscribers-db.ts`, fatias 2-5 do épico #6464:
 * #6585/#6586/#6587/#6589). Mesmo padrão de `studio-ads.ts`/`studio-tasks.ts`
 * — `server.ts` só roteia, este arquivo monta o snapshot.
 *
 * ## Read-only por construção (decisão do editor, corpo da issue #6590)
 *
 * "Sem fusão manual de identidade, sem edição de assinante, sem nada que
 * mude estado" — este arquivo não exporta NENHUMA função de escrita. O
 * store em si é read-only por design (a resolução de identidade e a
 * ingestão são scripts CLI separados, fora do Studio) — "não é uma quarta
 * plataforma de envio". Isto não é economia de esforço, é a linha que
 * mantém a épica inteira honesta (ver corpo da issue).
 *
 * ## Toda métrica cross-plataforma é PISO, nunca exata
 *
 * Herdado de `diaria-subscribers-identity-resolve.ts` (#6589): identidade
 * não-casada aparece como churn + cadastro novo, não continuidade. TODA
 * resposta desta camada carrega `note` = `CROSS_PLATFORM_FLOOR_NOTE` — a
 * UI exibe a margem ao lado do número, nunca o número sozinho (critério de
 * pronto explícito da #6590: "a margem tem que aparecer NA TELA").
 *
 * ## Fail-soft: `data/` ausente ou store sem ingestão ainda
 *
 * Mesmo padrão de `buildContactsSummaryLocal` (`dashboard-clarice.ts`):
 * sessão cloud sem o junction do Google Drive, ou store existente mas ainda sem
 * nenhuma ingestão rodada (`openDiariaSubscribersDbSafe` retorna `null`
 * nos dois casos) degradam pra `db.available: false` — a UI mostra "sem
 * dados", nunca quebra.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { IngestManifest } from "../lib/diaria-subscribers-ingest-manifest.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  openDiariaSubscribersDbSafe,
  PLATFORMS,
  findSubscriberIdsByEmail,
  getSubscriberTimeline,
  getAliasesForSubscriber,
  getSubscriptionsForSubscriber,
  acquisitionEnteredAt,
  getAttributesForSubscriber,
  getAllSubscriberPlatforms,
  getAllAttributeKeyCoverage,
  getAllSubscriptionsBySubscriber,
  getAllAliasesBySubscriber,
  resolveSubscriberAttribution,
  type Platform,
  type TimelineEvent,
  type SubscriberAlias,
  type SubscriptionRecord,
  type SubscriberAttributeRecord,
  type AttributeKeyCoverage,
} from "../lib/diaria-subscribers-db.ts";
import { BREVO_OUT_OF_LIST_STATUS } from "../lib/brevo-subscribers-ingest.ts";
import {
  detectPlatformCapabilities,
  computeStoreLeitorResult,
  type StoreLeitorResult,
} from "../lib/leitor-store.ts";
import {
  buildUnmatchedReport,
  CROSS_PLATFORM_FLOOR_NOTE,
  type UnmatchedReport,
} from "../lib/diaria-subscribers-identity-resolve.ts";
import {
  aggregateCohortRowsByOrigin,
  buildAcquisitionCohortTable,
  type CohortOriginRow,
  type CohortSubscriberInput,
  type CohortRow,
  type KitSubscriptionStatus,
} from "../lib/metrics/acquisition-cohort.ts";
import {
  buildApoiadorCohortTable,
  buildApoiadorEmailIndex,
  linkSubscriberToApoiador,
  type CohortApoiadorInput,
  type ApoiadorCohortRow,
  type LinkableApoiador,
} from "../lib/metrics/apoiador-link.ts";
import { loadContacts, type ApoioContact } from "../lib/apoio-contacts-store.ts";
import { readApoiaSeEnv, defaultCacheDir, competenceMonth, readMonthCache } from "../lib/apoia-se.ts";
import { deriveContactStatus, readPastMonthSnapshots } from "../lib/apoios-data.ts";

// ---------------------------------------------------------------------------
// Camada de DB compartilhada pelas 2 rotas
// ---------------------------------------------------------------------------

export interface SubscribersDbLayer {
  dbPath: string;
  /** `false` só quando `rootDir/data` inteiro está ausente (sessão cloud
   *  sem junction) — mesmo sinal de topo que `studio-ads.ts` usa. */
  hasDataDir: boolean;
  /** `false` quando o DB não abre — `data/diaria-subscribers/` ausente
   *  (nenhuma ingestão rodou ainda) OU store corrompido. */
  available: boolean;
  error: string | null;
}

export interface BuildSubscribersOptions {
  /** Override do path do DB — usado por teste (fixture isolado). Produção
   *  sempre resolve a partir de `rootDir`. */
  dbPath?: string;
  /** Relógio do frescor do ingest, injetável em teste. */
  now?: Date;
}

function resolveDbPath(rootDir: string, opts: BuildSubscribersOptions): string {
  return opts.dbPath ?? resolve(rootDir, "data", "diaria-subscribers", "diaria-subscribers.db");
}

function openLayer(rootDir: string, opts: BuildSubscribersOptions): { db: DatabaseSync | null; layer: SubscribersDbLayer } {
  const dbPath = resolveDbPath(rootDir, opts);
  const hasDataDir = existsSync(resolve(rootDir, "data"));
  const db = openDiariaSubscribersDbSafe(dbPath);
  return {
    db,
    layer: {
      dbPath,
      hasDataDir,
      available: db != null,
      error:
        db == null
          ? "store não encontrado/ilegível — sem data/diaria-subscribers/ (nenhuma ingestão rodou ainda?)"
          : null,
    },
  };
}

// ---------------------------------------------------------------------------
// Busca por e-mail → timeline unificada
// ---------------------------------------------------------------------------

export interface SubscriberRecord {
  subscriberId: number;
  aliases: SubscriberAlias[];
  subscriptions: SubscriptionRecord[];
  /** Todos os eventos, já ordenados por `ts` (`getSubscriberTimeline`) —
   *  a timeline unificada das 3 plataformas numa linha só (caso de uso
   *  motivador do épico, corpo da issue #6590/#6464). */
  timeline: TimelineEvent[];
  /** apoio_nivel, respostas de survey, poll_sig, etc. (#7202) — nunca
   *  inclui linha "ausente"; ver docstring de `getAttributesForSubscriber`. */
  attributes: SubscriberAttributeRecord[];
  leitor: StoreLeitorResult;
}

export interface SubscribersSearchResult {
  query: string;
  db: SubscribersDbLayer;
  /** Normalmente 0 ou 1 — mais de 1 só acontece TRANSITORIAMENTE, entre uma
   *  ingestão nova e a próxima rodada de `resolveIdentitiesByEmail`
   *  (#6589). Nunca fundido aqui — a UI mostra cada `subscriber` separado,
   *  igual o store realmente está. */
  subscribers: SubscriberRecord[];
  /** #16557 — data do último ingest por plataforma; `[]` sem store. */
  ingest: PlatformIngest[];
  note: string;
}

// ---------------------------------------------------------------------------
// Frescor do ingest por plataforma (#16557)
// ---------------------------------------------------------------------------

export const INGEST_STALE_DAYS = 7;

export interface PlatformIngest {
  platform: Platform;
  /** `MAX(subscription.updated_at)` — cada ingestão de roster regrava a linha.
   *  Não distingue rodada parcial de completa (essa sai 1 e alarma). */
  lastIngestAt: string | null;
  /** Arquivo histórico (Beehiiv, #11225): não há ingest a cobrar. */
  archived: boolean;
  /** Mais de `INGEST_STALE_DAYS` dias, ou nunca ingerida. */
  stale: boolean;
  /** O manifest do ingest registra rodada incompleta (ou está ilegível). */
  partial: boolean;
}

const INGEST_MANIFESTS: Partial<Record<Platform, string>> = {
  kit: "kit-ingest-manifest.json",
  brevo_diaria: "brevo-ingest-manifest.json",
};

/** Manifest ausente não acusa nada; ilegível conta como parcial. O do Kit tem
 *  1 entry por broadcast, e uma falha que saiu da listagem nunca é retentada:
 *  só valem as tentadas na última rodada (`fetched_at` >= `generated_at`). */
function ingestIsPartial(dir: string | null, platform: Platform): boolean {
  const file = INGEST_MANIFESTS[platform];
  if (!dir || !file || !existsSync(join(dir, file))) return false;
  try {
    const manifest = JSON.parse(readFileSync(join(dir, file), "utf8")) as IngestManifest;
    return manifest.entries.some(
      (e) => e.status !== "ok" && (platform !== "kit" || (e.fetched_at ?? "") >= manifest.generated_at),
    );
  } catch {
    return true;
  }
}

export function getIngestFreshness(
  db: DatabaseSync,
  now: Date = new Date(),
  /** Pasta dos manifests (a do `.db`). */
  manifestDir: string | null = null,
): PlatformIngest[] {
  const rows = db
    .prepare("SELECT platform, MAX(updated_at) AS last FROM subscription GROUP BY platform")
    .all() as Array<{ platform: string; last: string | null }>;
  const byPlatform = new Map(rows.map((r) => [r.platform, r.last]));
  return PLATFORMS.map((platform) => {
    const lastIngestAt = byPlatform.get(platform) ?? null;
    const archived = platform === "beehiiv";
    const age = now.getTime() - Date.parse(lastIngestAt ?? "");
    const stale = !archived && !(age <= INGEST_STALE_DAYS * 86_400_000);
    return { platform, lastIngestAt, archived, stale, partial: ingestIsPartial(manifestDir, platform) };
  });
}

/** `email` vazio/whitespace nunca bate — `findSubscriberIdsByEmail` já
 *  normaliza (trim+lowercase), mas uma busca vazia devolveria `[]` mesmo
 *  assim; o caller (rota HTTP) trata string vazia como "sem busca" antes
 *  de chegar aqui, então esta função nunca precisa se preocupar com isso
 *  de propósito. */
export function searchSubscribersByEmail(
  rootDir: string,
  email: string,
  opts: BuildSubscribersOptions = {},
): SubscribersSearchResult {
  const { db, layer } = openLayer(rootDir, opts);
  if (!db) {
    return { query: email, db: layer, subscribers: [], ingest: [], note: CROSS_PLATFORM_FLOOR_NOTE };
  }
  try {
    const ids = findSubscriberIdsByEmail(db, email);
    const caps = detectPlatformCapabilities(db);
    const subscribers: SubscriberRecord[] = ids.map((subscriberId) => ({
      subscriberId,
      aliases: getAliasesForSubscriber(db, subscriberId),
      subscriptions: getSubscriptionsForSubscriber(db, subscriberId),
      timeline: getSubscriberTimeline(db, subscriberId),
      attributes: getAttributesForSubscriber(db, subscriberId),
      leitor: computeStoreLeitorResult(db, subscriberId, caps),
    }));
    return { query: email, db: layer, subscribers, ingest: getIngestFreshness(db, opts.now, dirname(layer.dbPath)), note: CROSS_PLATFORM_FLOOR_NOTE };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Coorte por migração
// ---------------------------------------------------------------------------

export interface PlatformSubscriberCount {
  platform: Platform;
  /** Subscribers com ao menos 1 alias nesta plataforma (não distingue
   *  status — "já passou por aqui em algum momento"). */
  total: number;
}

export interface MigrationPairCount {
  /** Par não-ordenado de plataformas — "atravessou" as duas, em qualquer
   *  direção/ordem temporal (o store não garante ordem cronológica só
   *  pelas plataformas presentes; a timeline de cada subscriber tem a
   *  ordem real). */
  a: Platform;
  b: Platform;
  count: number;
}

export interface ReactivationStat {
  /** Subscribers com `subscription.status === "active"` em `brevo_diaria`
   *  (o canal de reativação, segmento Pending — ver CLAUDE.md) E alias em
   *  ao menos 1 OUTRA plataforma — reativaram pela Brevo e permanecem
   *  assinantes hoje. Aproximação, não medição direta de "reativou": o
   *  store não grava um evento `reactivated` explícito, isto é o proxy
   *  mais direto disponível a partir do schema atual (subscription ativa
   *  + histórico prévio alhures). */
  count: number;
  /** #16557 — a contagem depende de dado Brevo com ingest defasado. */
  stale: boolean;
  /** #16557 — a última rodada do ingest Brevo ficou incompleta. */
  partial: boolean;
  lastIngestAt: string | null;
  note: string;
}

export interface SubscribersCohortData {
  generatedAt: string;
  db: SubscribersDbLayer;
  totalSubscribers: number;
  byPlatform: PlatformSubscriberCount[];
  /** Só pares com count > 0, ordenado do maior pro menor. */
  migrations: MigrationPairCount[];
  reactivation: ReactivationStat;
  /** `null` quando o DB não abriu (mesmo caso de `db.available === false`). */
  unmatched: UnmatchedReport | null;
  /** Cobertura por `(platform, key)` de todo atributo já ingerido (#7202)
   *  — quantos assinantes da plataforma têm valor gravado pra cada chave,
   *  contra o total de assinantes daquela plataforma. `[]` quando nenhum
   *  atributo foi gravado ainda (não é erro). */
  attributeCoverage: AttributeKeyCoverage[];
  /** #16557 — data do último ingest por plataforma; `[]` sem store. */
  ingest: PlatformIngest[];
  note: string;
}

const REACTIVATION_NOTE =
  "Aproximação: sem descadastro em brevo_diaria (canal de reativação; inclui quem já saiu da lista) + alias em outra plataforma. " +
  "O store não grava um evento \"reativou\" explícito — não é medição direta.";

export function buildSubscribersCohortData(
  rootDir: string,
  opts: BuildSubscribersOptions = {},
): SubscribersCohortData {
  const generatedAt = new Date().toISOString();
  const { db, layer } = openLayer(rootDir, opts);

  if (!db) {
    return {
      generatedAt,
      db: layer,
      totalSubscribers: 0,
      byPlatform: PLATFORMS.map((platform) => ({ platform, total: 0 })),
      migrations: [],
      reactivation: { count: 0, stale: true, partial: false, lastIngestAt: null, note: REACTIVATION_NOTE },
      ingest: [],
      unmatched: null,
      attributeCoverage: [],
      note: CROSS_PLATFORM_FLOOR_NOTE,
    };
  }

  try {
    const allPlatforms = getAllSubscriberPlatforms(db);
    const byPlatformCount = new Map<Platform, number>();
    const pairCounts = new Map<string, MigrationPairCount>();
    let reactivatedAndStayed = 0;

    for (const [subscriberId, platformSet] of allPlatforms) {
      for (const p of platformSet) {
        byPlatformCount.set(p, (byPlatformCount.get(p) ?? 0) + 1);
      }

      const sorted = [...platformSet].sort();
      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 1; j < sorted.length; j++) {
          const key = `${sorted[i]}|${sorted[j]}`;
          const existing = pairCounts.get(key);
          if (existing) existing.count++;
          else pairCounts.set(key, { a: sorted[i], b: sorted[j], count: 1 });
        }
      }

      // Self-review: "reativou" precisa de histórico numa OUTRA PLATAFORMA
      // DA DIÁRIA (beehiiv/kit) especificamente — `platformSet.size > 1`
      // sozinho contava errado quem tem só brevo_diaria + uma plataforma
      // de outro produto (achado original: brevo_clarice, removida do
      // store desde #7196 — o cuidado abaixo continua válido em geral,
      // pra qualquer plataforma futura fora do conjunto da diária).
      const hasOtherDiariaPlatform = platformSet.has("beehiiv") || platformSet.has("kit");
      if (platformSet.has("brevo_diaria") && hasOtherDiariaPlatform) {
        const subs = getSubscriptionsForSubscriber(db, subscriberId);
        const brevoSub = subs.find((s) => s.platform === "brevo_diaria");
        if (brevoSub?.status === "active" || brevoSub?.status === BREVO_OUT_OF_LIST_STATUS) reactivatedAndStayed++;
      }
    }

    const byPlatform: PlatformSubscriberCount[] = PLATFORMS.map((platform) => ({
      platform,
      total: byPlatformCount.get(platform) ?? 0,
    }));

    const migrations = [...pairCounts.values()].sort((x, y) => y.count - x.count);

    const ingest = getIngestFreshness(db, opts.now, dirname(layer.dbPath));
    const brevo = ingest.find((i) => i.platform === "brevo_diaria")!;

    return {
      generatedAt,
      db: layer,
      ingest,
      totalSubscribers: allPlatforms.size,
      byPlatform,
      migrations,
      reactivation: {
        count: reactivatedAndStayed,
        stale: brevo.stale,
        partial: brevo.partial,
        lastIngestAt: brevo.lastIngestAt,
        note: REACTIVATION_NOTE,
      },
      unmatched: buildUnmatchedReport(db, generatedAt),
      attributeCoverage: getAllAttributeKeyCoverage(db),
      note: CROSS_PLATFORM_FLOOR_NOTE,
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Coorte de aquisição por origem (#7916, fatia 2/N)
// ---------------------------------------------------------------------------

const CONFIRMATION_NOTE =
  "confirmedKit/unconfirmedKit só existem onde a plataforma expõe confirmação de double opt-in — " +
  "hoje só o Kit (status ativo/inativo nativo da API). Beehiiv e Brevo não distinguem \"aguardando " +
  "confirmação\" de \"saiu\" nos dados ingeridos hoje: null nesses campos significa \"não observável\", " +
  "nunca \"zero confirmados\".";

export interface AcquisitionCohortOptions extends BuildSubscribersOptions {
  /** `YYYY-MM-DD` (dia BRT), inclusive. Sem filtro quando omitido. */
  from?: string;
  /** `YYYY-MM-DD` (dia BRT), inclusive. Sem filtro quando omitido. */
  to?: string;
}

export interface AcquisitionCohortData {
  generatedAt: string;
  db: SubscribersDbLayer;
  from: string | null;
  to: string | null;
  rows: CohortRow[];
  /** `rows` somadas por classe × `utm_source` no período filtrado, sem o
   *  dia — é o que a tabela "Cadastros por origem" do `/assinantes` mostra
   *  (decisão do editor, 03/11/2026, #10606). `rows` segue no payload. */
  rowsByOrigin: CohortOriginRow[];
  /** Subscribers resolvidos que têm 0 `subscription` com `entered_at`
   *  gravado — não entram em `rows` (não há dia de cadastro pra agrupar).
   *  Reportado explicitamente em vez de descartado em silêncio (mesma
   *  disciplina da nota de piso abaixo). */
  subscribersWithoutEnteredAt: number;
  /** Subscribers com `entered_at` presente mas MALFORMADO (não parseia como
   *  data válida) — excluídos de `rows` pelo mesmo motivo de
   *  `subscribersWithoutEnteredAt` acima (não há dia de cadastro pra
   *  agrupar), mas é uma lacuna DIFERENTE (dado corrompido, não ausente) —
   *  ver `isoToBrtDay`/`buildAcquisitionCohortTable` em
   *  `acquisition-cohort.ts`. */
  subscribersWithInvalidEnteredAt: number;
  note: string;
  confirmationNote: string;
}

/**
 * `GET /api/subscribers/cohort-origem` — tabela de coorte (dia de cadastro
 * BRT × classe de aquisição × `utm_source`), 1 linha por SUBSCRIBER
 * resolvido (não por `subscription` — ver docstring de
 * `acquisition-cohort.ts`). Fail-soft para os casos conhecidos: `data/`
 * ausente ou store sem ingestão devolve `rows: []` (mesmo padrão de
 * `buildSubscribersCohortData`); erro inesperado na leitura ainda
 * propaga pro `try/catch` de `handleApiSubscribersCohortOrigem`, que
 * vira 500.
 */
// #17880: decisão — as telas do Studio (busca por e-mail e coortes daqui) NÃO
// tiram conta interna/de teste: são a visão do que está no store, e a busca
// precisa achar a conta interna. Métrica de decisão (CAC, funil, saúde de
// aquisição, leitor) filtra na própria fonte (`internal-subscribers.ts`).
export function buildAcquisitionCohortData(
  rootDir: string,
  opts: AcquisitionCohortOptions = {},
): AcquisitionCohortData {
  const generatedAt = new Date().toISOString();
  const { db, layer } = openLayer(rootDir, opts);
  const from = opts.from ?? null;
  const to = opts.to ?? null;

  if (!db) {
    return {
      generatedAt,
      db: layer,
      from,
      to,
      rows: [],
      rowsByOrigin: [],
      subscribersWithoutEnteredAt: 0,
      subscribersWithInvalidEnteredAt: 0,
      note: CROSS_PLATFORM_FLOOR_NOTE,
      confirmationNote: CONFIRMATION_NOTE,
    };
  }

  try {
    // Universo COMPLETO de subscribers resolvidos vem de `identity_alias`
    // (`getAllSubscriberPlatforms`), não de `subscription` — uma pessoa
    // ingerida só via `ensureSubscriber` (nenhum `upsertSubscription`
    // rodou pra ela ainda) tem `subscriber`/`identity_alias` mas ZERO
    // linha em `subscription`, e por isso nunca apareceria no mapa de
    // `getAllSubscriptionsBySubscriber` — contá-la exigiria iterar o
    // universo certo, não só quem já tem alguma `subscription`.
    const allSubscriberIds = getAllSubscriberPlatforms(db).keys();
    const bySubscriber = getAllSubscriptionsBySubscriber(db);
    const inputs: CohortSubscriberInput[] = [];
    let subscribersWithoutEnteredAt = 0;

    for (const subscriberId of allSubscriberIds) {
      const subscriptions = bySubscriber.get(subscriberId) ?? [];
      const enteredDates = acquisitionEnteredAt(subscriptions);
      if (enteredDates.length === 0) {
        subscribersWithoutEnteredAt++;
        continue;
      }
      const earliestEnteredAt = enteredDates.reduce((min, cur) => (cur < min ? cur : min));
      const attribution = resolveSubscriberAttribution(subscriptions);
      // `SubscriptionRecord.status` é `string | null` genérico (a coluna
      // vale pra qualquer plataforma) — o cast pro union documentado do Kit
      // é seguro mesmo sem narrowing em runtime, ver docstring de
      // `KitSubscriptionStatus` em acquisition-cohort.ts.
      const kitStatus = (subscriptions.find((s) => s.platform === "kit")?.status ?? null) as KitSubscriptionStatus | null;

      inputs.push({
        enteredAt: earliestEnteredAt,
        utmSource: attribution.utmSource,
        utmMedium: attribution.utmMedium,
        utmChannel: attribution.utmChannel,
        referringSite: attribution.referringSite,
        kitStatus,
      });
    }

    const rawRows = buildAcquisitionCohortTable(inputs);
    const subscribersWithInvalidEnteredAt = rawRows.subscribersWithInvalidEnteredAt;
    // Espalha num array plain ANTES de filtrar/devolver — `rawRows` carrega
    // `subscribersWithInvalidEnteredAt` como propriedade própria anexada
    // (ver `buildAcquisitionCohortTable`), o que faria `assert.deepEqual`
    // contra um `[]` comum falhar mesmo com 0 elementos (a propriedade extra
    // conta pra igualdade profunda). `[...rawRows]` já basta pra descartá-la.
    let rows: CohortRow[] = [...rawRows];
    if (from) rows = rows.filter((r) => r.day >= from);
    if (to) rows = rows.filter((r) => r.day <= to);

    return {
      generatedAt,
      db: layer,
      from,
      to,
      rows,
      rowsByOrigin: aggregateCohortRowsByOrigin(rows),
      subscribersWithoutEnteredAt,
      subscribersWithInvalidEnteredAt,
      note: CROSS_PLATFORM_FLOOR_NOTE,
      confirmationNote: CONFIRMATION_NOTE,
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Coorte de aquisição × apoio — ligação assinante↔apoiador (#7916, fatia 5/N)
// ---------------------------------------------------------------------------

const LINK_NOTE =
  "Vínculo assinante↔apoiador é por E-MAIL (a apoia.se não tem ID cruzável nem endpoint de listagem) — " +
  "quem apoiou com um e-mail diferente do usado pra assinar a newsletter não aparece vinculado " +
  "(subestimativa conhecida). firstConfirmedAt é uma APROXIMAÇÃO (data em que o CRM local registrou o " +
  "apoio confirmado via drain do Gmail, tipicamente minutos/horas depois do pagamento real — a apoia.se " +
  "não expõe a data exata do 1º pagamento). confirmedMonthlyRevenue é o valor pago ESTE MÊS pelos " +
  "apoiadores vinculados desta coorte (não uma soma histórica/lifetime) — ver scripts/lib/metrics/apoiador-link.ts.";

/**
 * Resolve os apoiadores "vinculáveis" (e-mails + proxy de 1º apoio + valor
 * mensal atual) a partir do CRM local (`contacts.jsonl`) + cache local da
 * apoia.se (`readMonthCache`/`readPastMonthSnapshots`, SEM CHAMADA DE REDE —
 * ver docstring de `apoia-se.ts`: o painel só lê o cache, quem consulta ao
 * vivo é o botão "Atualizar status"). Fail-soft: env ausente
 * (`APOIA_SE_CAMPAIGN`/etc não configuradas nesta sessão) ou
 * `contacts.jsonl` corrompido devolvem `apoiadores: []` + `error` explícito
 * — nunca lança pro caller. Injetáveis (`contacts`/`env`/`cacheDir`/`now`),
 * mesmo padrão de `BuildApoiosDataOptions` em `apoios-data.ts` — evita I/O
 * real e `.env` real em teste.
 *
 * Exportado (#7917): `studio-onboarding.ts` reusa este mesmo loader pra
 * ligar entradas de onboarding a apoiadores confirmados — mesma fonte,
 * mesmas limitações documentadas, sem duplicar a lógica de carga.
 */
export function loadLinkableApoiadores(
  rootDir: string,
  opts: {
    contacts?: ApoioContact[];
    env?: { campaign: string };
    cacheDir?: string;
    now?: Date;
  } = {},
): { apoiadores: LinkableApoiador[]; error: string | null } {
  try {
    const env = opts.env ?? readApoiaSeEnv();
    const contacts = opts.contacts ?? loadContacts(rootDir);
    const cacheDir = opts.cacheDir ?? defaultCacheDir(env.campaign);
    const currentMonth = competenceMonth(opts.now);
    const currentStatuses = readMonthCache(cacheDir, currentMonth);
    const pastSnapshots = readPastMonthSnapshots(cacheDir, currentMonth);

    const apoiadores: LinkableApoiador[] = [];
    for (const contact of contacts) {
      if (contact.emails.length === 0) continue;
      const status = deriveContactStatus(contact.emails, currentStatuses, pastSnapshots);
      const currentMonthlyValue = status.label === "apoiando" ? (status.monthlyValue ?? null) : null;
      apoiadores.push({
        emails: contact.emails,
        firstConfirmedAt: contact.createdAt,
        currentMonthlyValue,
      });
    }
    return { apoiadores, error: null };
  } catch (e) {
    return { apoiadores: [], error: (e as Error).message };
  }
}

export interface ApoiadorCohortOptions extends BuildSubscribersOptions {
  /** `YYYY-MM-DD` (dia BRT), inclusive. Sem filtro quando omitido. */
  from?: string;
  /** `YYYY-MM-DD` (dia BRT), inclusive. Sem filtro quando omitido. */
  to?: string;
  /** Injetáveis pra teste — evitam `contacts.jsonl`/`.env`/cache real. */
  apoioContacts?: ApoioContact[];
  apoioEnv?: { campaign: string };
  apoioCacheDir?: string;
  now?: Date;
}

export interface ApoiadorCohortData {
  generatedAt: string;
  db: SubscribersDbLayer;
  from: string | null;
  to: string | null;
  rows: ApoiadorCohortRow[];
  /** Subscribers resolvidos que têm 0 `subscription` com `entered_at`
   *  gravado — não entram em `rows` (não há dia de cadastro pra agrupar).
   *  Mesmo campo de `AcquisitionCohortData` (fatia 2/N) — reportado
   *  explicitamente em vez de descartado em silêncio. */
  subscribersWithoutEnteredAt: number;
  subscribersWithInvalidEnteredAt: number;
  /** Motivo pelo qual `rows` veio vazio/parcial por causa dos dados de
   *  APOIO (não do store de assinantes — esse caso já é coberto por
   *  `db.available`/`db.error`) — `null` quando contatos + cache da
   *  apoia.se carregaram normalmente. Quando não-nulo, `rows` ainda reflete
   *  a coorte de CADASTROS normalmente, só sem nenhum vínculo de apoio
   *  (todo `apoiadores`/`confirmedMonthlyRevenue` sai `0`, nunca fabricado
   *  como se fosse medição — a ausência do dado é este campo, não um `0`
   *  silencioso). */
  apoiadorDataError: string | null;
  note: string;
  linkNote: string;
}

/**
 * `GET /api/subscribers/cohort-apoiadores` — mesma grade de coorte de
 * `buildAcquisitionCohortData` (dia de cadastro BRT × classe de aquisição ×
 * `utm_source`), com o vínculo assinante↔apoiador por e-mail agregado por
 * bucket: quantos cadastros desta coorte viraram apoiadores, tempo médio
 * até o 1º apoio, e receita mensal confirmada atribuível à coorte (#7916,
 * fatia 5/N — completa "receita confirmada por coorte, tempo até primeiro
 * apoio" do critério de aceite original).
 */
// #17880: sem filtro de conta interna, mesma decisão de `buildAcquisitionCohortData`.
export function buildApoiadorCohortData(
  rootDir: string,
  opts: ApoiadorCohortOptions = {},
): ApoiadorCohortData {
  const generatedAt = new Date().toISOString();
  const { db, layer } = openLayer(rootDir, opts);
  const from = opts.from ?? null;
  const to = opts.to ?? null;

  if (!db) {
    return {
      generatedAt,
      db: layer,
      from,
      to,
      rows: [],
      subscribersWithoutEnteredAt: 0,
      subscribersWithInvalidEnteredAt: 0,
      apoiadorDataError: null,
      note: CROSS_PLATFORM_FLOOR_NOTE,
      linkNote: LINK_NOTE,
    };
  }

  try {
    const { apoiadores, error: apoiadorDataError } = loadLinkableApoiadores(rootDir, {
      contacts: opts.apoioContacts,
      env: opts.apoioEnv,
      cacheDir: opts.apoioCacheDir,
      now: opts.now,
    });
    const apoiadorIndex = buildApoiadorEmailIndex(apoiadores);

    // Universo COMPLETO de subscribers resolvidos vem de `identity_alias`
    // (`getAllSubscriberPlatforms`), não de `subscription` — mesmo cuidado
    // de `buildAcquisitionCohortData`: uma pessoa ingerida só via
    // `ensureSubscriber` (nenhum `upsertSubscription` rodou ainda) tem
    // `subscriber`/`identity_alias` mas ZERO linha em `subscription`, e por
    // isso nunca apareceria no mapa de `getAllSubscriptionsBySubscriber` —
    // contá-la exigiria iterar o universo certo, não só quem já tem
    // alguma `subscription`.
    const allSubscriberIds = getAllSubscriberPlatforms(db).keys();
    const allAliases = getAllAliasesBySubscriber(db);
    const bySubscriber = getAllSubscriptionsBySubscriber(db);
    const inputs: CohortApoiadorInput[] = [];
    let subscribersWithoutEnteredAt = 0;

    for (const subscriberId of allSubscriberIds) {
      const subscriptions = bySubscriber.get(subscriberId) ?? [];
      const enteredDates = acquisitionEnteredAt(subscriptions);
      if (enteredDates.length === 0) {
        subscribersWithoutEnteredAt++;
        continue;
      }
      const earliestEnteredAt = enteredDates.reduce((min, cur) => (cur < min ? cur : min));
      const attribution = resolveSubscriberAttribution(subscriptions);
      const subscriberEmails = (allAliases.get(subscriberId) ?? [])
        .map((a) => a.email)
        .filter((e): e is string => e != null);
      const apoiador = linkSubscriberToApoiador(subscriberEmails, apoiadorIndex);

      inputs.push({
        enteredAt: earliestEnteredAt,
        utmSource: attribution.utmSource,
        utmMedium: attribution.utmMedium,
        utmChannel: attribution.utmChannel,
        referringSite: attribution.referringSite,
        apoiador,
      });
    }

    const rawRows = buildApoiadorCohortTable(inputs);
    const subscribersWithInvalidEnteredAt = rawRows.subscribersWithInvalidEnteredAt;
    // Mesmo cuidado de `buildAcquisitionCohortData`: espalha ANTES de
    // filtrar — `rawRows` carrega a propriedade extra anexada, que
    // contaminaria `assert.deepEqual` contra um `[]` comum.
    let rows: ApoiadorCohortRow[] = [...rawRows];
    if (from) rows = rows.filter((r) => r.day >= from);
    if (to) rows = rows.filter((r) => r.day <= to);

    return {
      generatedAt,
      db: layer,
      from,
      to,
      rows,
      subscribersWithoutEnteredAt,
      subscribersWithInvalidEnteredAt,
      apoiadorDataError,
      note: CROSS_PLATFORM_FLOOR_NOTE,
      linkNote: LINK_NOTE,
    };
  } finally {
    db.close();
  }
}
