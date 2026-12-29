/**
 * diaria-subscribers-db.ts — store histórico centrado no assinante, unificando
 * Beehiiv + Brevo + Kit (#6464, fatia 2 — #6585).
 *
 * Fundação das fatias 3-7 do épico #6464: nada nelas anda sem este esquema
 * existir. Copia o PADRÃO já provado por `scripts/lib/clarice-db.ts` (SQLite
 * via `node:sqlite`, builtin no Node ≥22.5, zero dependência nova, roda com
 * 435k linhas hoje) — mas é um DB **separado**, nunca extensão de
 * `clarice-users.db`: base diferente (~600 assinantes da diária vs 435k da
 * Clarice), audiência diferente, semântica diferente. Só o padrão se copia.
 *
 * ## A decisão de modelagem que não pode ser diluída
 *
 * Fato + dimensão, não contador. `clarice_users` guarda agregado
 * (`opens_count`, `clicks_count`, `last_open_at`) e agregado não responde
 * timeline — que é a pergunta que motivou o épico ("alguém que assinou na
 * Beehiiv, clicou, esfriou, entrou na reativação pelo Brevo, clicou lá,
 * voltou, foi migrado pro Kit e clicou de novo" — history atravessando 3
 * silos). Derivadas (score, probabilidade de abertura) são SEMPRE
 * recomputadas em cima de `event`, nunca persistidas — mesma lição já paga
 * pelo `clarice-db`: `score`/`OPEN_PROBABILITY` ficaram fora do store porque
 * atributo estático não prediz abertura (r=0,04); o preditor real é
 * comportamento passado, consultável via `event`.
 *
 * ## Esquema
 *
 *   - `subscriber`       — identidade canônica (1 linha por pessoa resolvida).
 *   - `identity_alias`   — `(platform, external_id, email) → subscriber_id`.
 *     NUNCA PK ingênua por e-mail: `canonicalizeGmail` já mostra que o mesmo
 *     humano usa formas distintas de e-mail, e há identidade que
 *     legitimamente NÃO junta (voto anônimo do É IA?). Reingestão da MESMA
 *     plataforma com a MESMA identidade externa é idempotente (nunca cria
 *     um 2º `subscriber` pro mesmo alias já visto) — ver `ensureSubscriber`.
 *     A resolução determinística CROSS-plataforma (quando dois aliases de
 *     plataformas DIFERENTES são a mesma pessoa, por e-mail canonicalizado)
 *     é a fatia 5 do épico — implementada em
 *     `diaria-subscribers-identity-resolve.ts` (#6589), como um passo
 *     SEPARADO que roda depois da ingestão, não dentro de `ensureSubscriber`.
 *   - `subscription`     — 1 linha por `(subscriber × platform)`: status,
 *     datas de entrada/saída, origem/UTM.
 *   - `event`            — o fato: `{subscriber_id, platform, type, ts, ...}`.
 *     `subscriber_id` **não tem FK rígida bloqueante** contra `subscription`
 *     — as fatias 3 (Kit) e 4 (Brevo) rodam em ordem indeterminada, e um
 *     evento de uma plataforma cuja `subscription` ainda não foi ingerida
 *     precisa caber. `event.subscriber_id` só precisa apontar pra um
 *     `subscriber` já resolvido via `ensureSubscriber` (garantido pelo
 *     próprio chamador, que sempre resolve o subscriber antes de gravar o
 *     evento) — nunca depende de existir uma `subscription` correspondente.
 *
 * ## Idempotência do builder
 *
 * `event` tem chave natural `(platform, type, external_event_id)` — re-rodar
 * a ingestão de uma plataforma nunca duplica o mesmo evento (`INSERT OR
 * IGNORE`, ver `recordEvent`). `subscription` tem chave natural `(subscriber_id,
 * platform)` — upsert (`ON CONFLICT DO UPDATE`), nunca duplica linha por
 * reingestão. `identity_alias` tem chave natural `(platform, external_id,
 * email)` — `ensureSubscriber` faz find-or-create por essa chave.
 *
 * ## Fail-soft com `data/` ausente
 *
 * `data/` é uma junction/symlink pro Google Drive — não existe num clone fresco
 * nem em sessão cloud (mesmo cenário de `clarice-db.ts`/`clarice-envio-enabled.ts`).
 * `openDiariaSubscribersDb` (uso normal, escrita) pode lançar se o diretório
 * não existir — é o comportamento de `new DatabaseSync(path)` do Node, igual
 * a `openClariceDb`. Para qualquer caminho de LEITURA que precise degradar
 * graciosamente (painel do Studio, fatia 6), usar
 * `openDiariaSubscribersDbSafe`, que nunca lança — `data/` ausente, store
 * corrompido ou qualquer erro de abertura viram `null` (mesmo padrão de
 * `buildContactsSummaryLocal` em `scripts/studio-ui/dashboard-clarice.ts`).
 *
 * O arquivo .db vive em `data/diaria-subscribers/diaria-subscribers.db`
 * (Google Drive, gitignored como todo `data/`).
 *
 * @see scripts/diaria-subscribers-build-db.ts — bootstrap/CLI (schema + summary).
 * @see https://github.com/vjpixel/diaria-studio/issues/6585
 * @see https://github.com/vjpixel/diaria-studio/issues/6464 (épico)
 */

// Mesma razão de `import type` (não `import`) documentada em clarice-db.ts:
// evita ERR_UNKNOWN_BUILTIN_MODULE em runtime pra quem só usa este arquivo
// por tipo. A resolução real é lazy via createRequire dentro de
// openDiariaSubscribersDb, depois de assertSupportedNodeVersion() já ter
// dado a mensagem clara.
import { canonicalizeGmail } from "./canonicalize-gmail.ts";
import { loadForgetGuard, replaceEmails, type ForgetGuard } from "./lgpd-forget-ledger.ts";
import { allRows } from "./sqlite-rows.ts";
import type { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { assertSupportedNodeVersion } from "./check-node-version.ts";
import { renameWithRetry } from "./atomic-write.ts";
import { assertNotRealDataDb } from "./test-context-guard.ts";

const ROOT = import.meta.dirname
  ? resolve(import.meta.dirname, "..", "..")
  : process.cwd();

export const DEFAULT_DB_PATH = resolve(
  ROOT,
  "data/diaria-subscribers/diaria-subscribers.db",
);

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

/**
 * As plataformas cobertas pelo épico #6464 — só dado da **diária**.
 * `brevo_diaria` (#6587, fatia 4) é a conta Brevo do canal de reativação da
 * diária; `"brevo"` genérico nunca existiu de propósito, porque a Brevo
 * tem DUAS contas reais no projeto (tenants distintos, quota independente,
 * ver `docs/brevo-rate-limits.md`) e colapsar as duas teria forçado uma
 * fusão indevida (`subscription` tem UNIQUE(subscriber_id, platform)).
 *
 * `brevo_clarice` NUNCA entra aqui (#7196, fatia 1 do épico #7163) — a base
 * de reativação da Clarice News (~435k contatos) tem produto/audiência
 * diferente e pipeline PRÓPRIO (`scripts/lib/clarice-db.ts`, tabela
 * `clarice_users`). Antes do #7196, `brevo_clarice` chegou a fazer parte
 * deste `PLATFORMS` pelo valor teórico de resolução de identidade
 * cross-produto — mas `resolveIdentitiesByEmail` funde por e-mail de forma
 * NÃO reversível (UPDATE + DELETE), e misturar as duas bases custaria caro
 * pra desfazer se a decisão de cruzar precisasse ser revertida depois. Os
 * dois bancos são IRMÃOS que nunca se importam um ao outro — nenhum módulo
 * sob este caminho (`diaria-subscribers-*`, `leitor-store.ts`) importa
 * `clarice-db.ts`, e `test/store-excludes-clarice.test.ts` é o guard
 * mecânico que falha se isso mudar ou se `brevo_clarice` reaparecer em
 * qualquer um destes arquivos.
 */
export const PLATFORMS = [
  "beehiiv",
  "brevo_diaria",
  "kit",
] as const;
export type Platform = (typeof PLATFORMS)[number];

export function isPlatform(value: unknown): value is Platform {
  return typeof value === "string" && (PLATFORMS as readonly string[]).includes(value);
}

/**
 * Tipos de evento do épico (corpo da issue #6464). `"delivered"` (#6586,
 * fatia 3) entra como eixo de 1ª classe pro Kit — a diferença `sent −
 * delivered` carrega o sinal que abertura sozinha esconde (achado #6504: o
 * Gmail recusou 72% do 1º envio em massa). Bounce explícito continua
 * existindo (Brevo expõe hard/soft bounce como evento próprio); pro Kit,
 * que não expõe bounce em `/broadcasts/{id}/stats`, o consumidor deriva
 * bounce por `sent − delivered` na LEITURA em vez de gravar um evento
 * `bounce` sintético que a fonte nunca confirmou individualmente.
 */
/**
 * `"contest_reply"`/`"poll_vote"` (#7209, fatia 14 do épico #7163) — os 2
 * únicos tipos que representam AÇÃO DELIBERADA da pessoa, não telemetria de
 * plataforma. Entram como tipos NOVOS, não como `subtype` de um tipo
 * existente (decisão explícita, diferente do bounce hard/soft do #7203):
 * `subtype` é refinamento de um mesmo FATO (bounce continua sendo bounce, só
 * varia a dureza); resposta ao concurso e voto do "É IA?" não são
 * refinamento de nenhum eixo já modelado (`open`/`click`/etc.) — são eixos
 * próprios, e `computeReceivedForPlatform`/`leitor-store.ts` já leem `type`
 * literal pra derivar métricas (ver comentário da coluna `subtype` acima) —
 * um tipo novo nunca colide com esse cálculo, um `subtype` genérico correria
 * risco de ser mal-interpretado como refinamento de `bounce`.
 * Sem produtor desde o #16527: só linhas históricas, métrica nova sobre eles
 * daria zero. A fonte viva do concurso é `data/raffle-numbers.json`.
 *
 * `"confirm"` (#8552): confirmação de double opt-in — a pessoa nasceu
 * `inactive` (Kit) e depois confirmou o cadastro. Tipo NOVO, mesma razão de
 * `contest_reply`/`poll_vote` acima (ação deliberada, não telemetria de
 * plataforma) — faltava desde a #7176 (`doi-confirmacao-dia` documentava a
 * ausência como dependência dura, nunca gravada). Ver
 * `scripts/lib/subscriber-state-snapshot.ts` pro mecanismo que hoje deriva
 * confirmação por comparação de snapshots diários (o Kit não expõe um
 * webhook/evento de confirmação nativo). O produtor é
 * `ingestKitConfirmations` (`kit-subscribers-ingest.ts`, #11846): grava
 * `confirm` na transição `inactive -> active` entre 2 snapshots, com `ts` =
 * dia do snapshot (aproximação de até 1 dia). O tipo existiu primeiro pra
 * desbloquear os consumidores (`isEventType`, o registry de métricas). Quem
 * chama todo dia é `diaria-subscribers-ingest-kit.ts --write`, via
 * `ingestKitConfirmationsFromSnapshots` (últimos 7 pares de snapshots).
 */
export const EVENT_TYPES = [
  "sent",
  "delivered",
  "open",
  "click",
  "subscribe",
  "unsub",
  "bounce",
  "complaint",
  "contest_reply",
  "poll_vote",
  "confirm",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export function isEventType(value: unknown): value is EventType {
  return typeof value === "string" && (EVENT_TYPES as readonly string[]).includes(value);
}

export interface SubscriptionFields {
  status: string | null;
  enteredAt: string | null;
  exitedAt: string | null;
  source: string | null;
  /**
   * Colunas adicionadas em #7174 (F2 do épico #7172) — o roster do Kit e
   * (potencialmente) outras plataformas trazem mais atribuição do que só
   * `source`, e `applyOrigemOverride`/a taxonomia de classe de aquisição
   * (#7173) precisam de `referring_site` além de `utm_source`. Todas
   * opcionais e `null` por default: plataformas que não trazem o campo (ex:
   * Brevo, que só grava `source`) continuam funcionando sem alteração.
   */
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmChannel?: string | null;
  referringSite?: string | null;
  origemCadastro?: string | null;
  /**
   * Colunas adicionadas em #7207 (fatia 12 do épico #7163) —
   * `utmSource` é uma coluna DEDICADA, distinta de `source` acima: `source`
   * é o campo legado (#7174), com semântica que já varia por plataforma
   * (Kit grava o próprio `utm_source` ali; Brevo grava `brevo_list:{id}`,
   * um proxy sem UTM real) — introduzir uma coluna nova em vez de mudar a
   * semântica de `source` evita quebrar quem já lê `source` esperando o
   * comportamento de hoje. `utmTerm`/`utmContent` completam os 2 campos do
   * conjunto UTM padrão de 6 que nenhuma plataforma populava ainda.
   */
  utmSource?: string | null;
  utmTerm?: string | null;
  utmContent?: string | null;
  /**
   * Colunas adicionadas em #7179 (F7 do épico #7172) — o backfill histórico
   * da Beehiiv (`scripts/metrics-backfill-cadastros.ts`) reconstrói cadastros
   * a partir de snapshots antigos, e essas 3 colunas carregam a proveniência
   * e a ressalva que a leitura (F1/F4/F5) precisa pra não confundir dado
   * reconstruído com dado nativo:
   *
   * - `atribuicaoFonte`: procedência da atribuição desta linha
   *   (`ATRIBUICAO_FONTE_BEEHIIV` = `"beehiiv-import"`, mesmo valor que
   *   `scripts/lib/kit-attribution.ts` já usa pro backfill de custom field
   *   no Kit — os dois lados precisam ser comparáveis sem tradução).
   * - `reativado`: `true` quando o e-mail mudou de `id` nativo entre
   *   snapshots (DELETE+CREATE da reativação, `promoteBeehiivSubscription`)
   *   — a linha grava o `entered_at` da aparição MAIS ANTIGA (o cadastro
   *   real), mas o cadastro não deve contar pra métricas de aquisição do
   *   dia da reativação (decisão 9 do #7172). Distinto de `classifyAcquisition`
   *   retornar `"reativacao"` por `utm_source`: depois do override de origem
   *   recuperada, `utm_source` volta a ser o ORIGINAL, então só este campo
   *   sinaliza a ressalva. Linhas `kit` (#8235): `true` quando a ingestão
   *   viu a origem trocar para uma UTM de reativação (clique no Confirmar)
   *   e preservou a origem anterior — sem troca de `id` nem de `entered_at`;
   *   pegajoso entre rodadas (`resolveKitOrigemOnReativacao`,
   *   `kit-subscribers-ingest.ts`).
   * - `origemSerie`: qual série escreveu esta linha (`"kit-vivo"` — F2,
   *   `"backfill-beehiiv"`/`"seed-kit"` — F7) — nunca ausente numa linha
   *   nova, pra nenhum leitor confundir "campo nunca populado" com "série
   *   viva". Ver `scripts/lib/metrics/captura-log.ts` pro mesmo eixo no log
   *   de execução (arquivo irmão, não esta tabela).
   */
  atribuicaoFonte?: string | null;
  reativado?: boolean | null;
  origemSerie?: string | null;
}

export interface SubscriberEvent {
  subscriberId: number;
  platform: Platform;
  type: EventType;
  /** Chave natural do evento NESSA plataforma — junto com (platform, type)
   * garante idempotência de `recordEvent`. Para plataformas sem id de evento
   * nativo (ex: Kit "abriu o broadcast X"), o chamador constrói uma string
   * determinística (ex: `${external_id}:${broadcast_id}`). */
  externalEventId: string;
  /** Edição/broadcast associado ao evento, quando aplicável. */
  edicao?: string | null;
  url?: string | null;
  /** Refinamento opcional de `type` — "hard"/"soft" para type="bounce"
   *  (Brevo, #7203) e, em type="unsub" do Kit, "reativado" (saída encerrada,
   *  `closeKitUnsubs`, #17829). Ver comentário da coluna `subtype` em
   *  `SCHEMA`. */
  subtype?: string | null;
  /** ISO 8601. */
  ts: string;
}

export interface TimelineEvent {
  id: number;
  subscriber_id: number | null;
  platform: Platform;
  type: EventType;
  external_event_id: string;
  edicao: string | null;
  url: string | null;
  subtype: string | null;
  ts: string;
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS subscriber (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- (platform, external_id, email) -> subscriber_id. Chave natural composta
-- (não PK ingênua por e-mail, ver docstring do módulo). external_id e email
-- podem ser NULL individualmente (uma plataforma pode só ter um dos dois),
-- mas a combinação dos 3 campos identifica 1 alias único.
CREATE TABLE IF NOT EXISTS identity_alias (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id  INTEGER NOT NULL,
  platform       TEXT NOT NULL,
  external_id    TEXT,
  email          TEXT,
  created_at     TEXT NOT NULL,
  UNIQUE(platform, external_id, email)
);
CREATE INDEX IF NOT EXISTS idx_identity_alias_subscriber ON identity_alias(subscriber_id);
CREATE INDEX IF NOT EXISTS idx_identity_alias_email       ON identity_alias(email);
CREATE INDEX IF NOT EXISTS idx_identity_alias_platform     ON identity_alias(platform, external_id);

-- 1 linha por (subscriber x platform).
CREATE TABLE IF NOT EXISTS subscription (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id  INTEGER NOT NULL,
  platform       TEXT NOT NULL,
  status         TEXT,
  entered_at     TEXT,
  exited_at      TEXT,
  source         TEXT,
  updated_at     TEXT NOT NULL,
  UNIQUE(subscriber_id, platform)
);
CREATE INDEX IF NOT EXISTS idx_subscription_platform ON subscription(platform);

-- O fato. subscriber_id SEM FK rígida bloqueante contra subscription (ver
-- docstring do módulo) -- só precisa apontar pra um subscriber já resolvido
-- via ensureSubscriber. Chave natural (platform, type, external_event_id)
-- garante idempotência do builder.
--
-- subtype (#7203): refinamento OPCIONAL de "type", nunca um eixo próprio.
-- Hoje só a Brevo grava, "hard"/"soft" para type="bounce" (a chave natural
-- já distingue hardBounces de softBounces via "category" na external_event_id
-- -- subtype não entra em nenhuma UNIQUE, é metadado de leitura). Deliberado:
-- computeReceivedForPlatform (leitor-store.ts) deriva recebidas como
-- "sent - bounce" lendo literalmente type = 'bounce' -- criar tipos novos
-- (bounce_hard/bounce_soft) quebraria esse cálculo em silêncio; subtype
-- nullable preserva o eixo existente e só adiciona detalhe pra quem
-- precisar da dureza do bounce.
CREATE TABLE IF NOT EXISTS event (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id       INTEGER,
  platform            TEXT NOT NULL,
  type                TEXT NOT NULL,
  external_event_id   TEXT NOT NULL,
  edicao              TEXT,
  url                 TEXT,
  subtype             TEXT,
  ts                  TEXT NOT NULL,
  UNIQUE(platform, type, external_event_id)
);
-- Consulta 1: timeline de 1 assinante (busca por email -> subscriber_id ->
-- todos os eventos ordenados por ts).
CREATE INDEX IF NOT EXISTS idx_event_subscriber_ts ON event(subscriber_id, ts);
-- Consulta 2: coorte por plataforma/período (quantos abriram/clicaram numa
-- plataforma entre duas datas).
CREATE INDEX IF NOT EXISTS idx_event_platform_ts ON event(platform, ts);
CREATE INDEX IF NOT EXISTS idx_event_type ON event(type);

-- Atributo de pessoa (#7202 — fatia 7 do épico #7163): chave/valor por
-- (subscriber x platform), NÃO coluna por atributo — o conjunto varia por
-- plataforma e muda sem aviso (custom field novo na Beehiiv, atributo novo
-- na Brevo). Cobre apoio_nivel, respostas de survey, poll_sig, tags, tiers,
-- referrals, RH_* — tudo que os 3 ingestores já recebem no payload e
-- descartavam. CREATE TABLE IF NOT EXISTS é a mesma migração idempotente
-- das outras 4 tabelas acima — tabela NOVA não precisa do ALTER TABLE
-- guardado de migrateSubscriptionColumns (esse padrão é só pra coluna nova
-- numa tabela JÁ existente em produção).
CREATE TABLE IF NOT EXISTS subscriber_attribute (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id  INTEGER NOT NULL,
  platform       TEXT NOT NULL,
  key            TEXT NOT NULL,
  value          TEXT,
  updated_at     TEXT NOT NULL,
  UNIQUE(subscriber_id, platform, key)
);
CREATE INDEX IF NOT EXISTS idx_subscriber_attribute_subscriber ON subscriber_attribute(subscriber_id);
CREATE INDEX IF NOT EXISTS idx_subscriber_attribute_key ON subscriber_attribute(platform, key);

-- Eventos do Kit recebidos por webhook (#10648), com horário de RECEBIMENTO.
-- Tabela PRÓPRIA, não linhas em "event": a ingestão do Kit já grava clique
-- (por broadcast/URL) e unsub (por dia de captura) em "event", e somar o
-- mesmo fato vindo de 2 fontes com chaves naturais diferentes dobraria toda
-- contagem que lê type = 'click'/'unsub' ali (channel-cohort-funnel-store,
-- getCohortEventCounts). Aqui fica a linha do tempo fina ("o que essa pessoa
-- fez, com dia e hora, antes de sair"); "event" segue sendo o eixo das
-- métricas. event_key é a chave do KV do Worker: reingestão é idempotente.
CREATE TABLE IF NOT EXISTS kit_webhook_event (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id      INTEGER,
  kit_subscriber_id  TEXT NOT NULL,
  email              TEXT,
  type               TEXT NOT NULL,
  state              TEXT,
  url                TEXT,
  received_at        TEXT NOT NULL,
  event_key          TEXT NOT NULL UNIQUE,
  ingested_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kit_webhook_event_subscriber ON kit_webhook_event(subscriber_id, received_at);
CREATE INDEX IF NOT EXISTS idx_kit_webhook_event_received ON kit_webhook_event(received_at);

-- Última rodada bem-sucedida de uma ingestão, mesmo sem evento novo: o volume
-- de webhooks é baixo demais para MAX(received_at) provar que a leitura rodou.
CREATE TABLE IF NOT EXISTS ingest_run (
  source       TEXT PRIMARY KEY,
  succeeded_at TEXT NOT NULL
);
`;

export const KIT_WEBHOOK_INGEST_SOURCE = "kit-webhooks";

export function recordIngestRun(db: DatabaseSync, source: string, at: string = new Date().toISOString()): void {
  db.prepare(
    "INSERT INTO ingest_run (source, succeeded_at) VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET succeeded_at = excluded.succeeded_at",
  ).run(source, at);
}

/**
 * Colunas de `subscription` adicionadas DEPOIS de `CREATE TABLE IF NOT
 * EXISTS` já ter povoado o store em produção (#7174) — `SCHEMA` acima é
 * `CREATE TABLE IF NOT EXISTS` puro, sem mecanismo de migração, então
 * acrescentar coluna a uma tabela já existente exige `ALTER TABLE` manual.
 * `subscription` tinha ZERO linhas quando este migration foi escrito
 * (medido em 02/09/2026), então a coluna nasce sem backfill — mas o
 * caminho precisa ser idempotente porque `openDiariaSubscribersDb` roda a
 * cada chamada, contra um `.db` que pode já ter as colunas (2ª execução em
 * diante) ou não (1ª execução pós-deploy).
 */
const SUBSCRIPTION_MIGRATION_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: "utm_medium", ddl: "ALTER TABLE subscription ADD COLUMN utm_medium TEXT" },
  { name: "utm_campaign", ddl: "ALTER TABLE subscription ADD COLUMN utm_campaign TEXT" },
  { name: "utm_channel", ddl: "ALTER TABLE subscription ADD COLUMN utm_channel TEXT" },
  { name: "referring_site", ddl: "ALTER TABLE subscription ADD COLUMN referring_site TEXT" },
  { name: "origem_cadastro", ddl: "ALTER TABLE subscription ADD COLUMN origem_cadastro TEXT" },
  // #7207: completa o conjunto UTM padrão de 6 campos — `utm_source` é
  // coluna NOVA e DEDICADA (ver docstring de `SubscriptionFields.utmSource`
  // acima pra por que não reusa `source`); `utm_term`/`utm_content` fecham
  // os 2 que faltavam.
  { name: "utm_source", ddl: "ALTER TABLE subscription ADD COLUMN utm_source TEXT" },
  { name: "utm_term", ddl: "ALTER TABLE subscription ADD COLUMN utm_term TEXT" },
  { name: "utm_content", ddl: "ALTER TABLE subscription ADD COLUMN utm_content TEXT" },
  // #7179 (F7 do épico #7172): proveniência do backfill histórico da
  // Beehiiv — ver docstring de `SubscriptionFields.atribuicaoFonte` acima.
  // `reativado` é INTEGER (0/1) — SQLite não tem tipo BOOLEAN nativo; grava
  // 1/0 explícito (nunca `true`/`false` cru), lido de volta como número.
  { name: "atribuicao_fonte", ddl: "ALTER TABLE subscription ADD COLUMN atribuicao_fonte TEXT" },
  { name: "reativado", ddl: "ALTER TABLE subscription ADD COLUMN reativado INTEGER" },
  { name: "origem_serie", ddl: "ALTER TABLE subscription ADD COLUMN origem_serie TEXT" },
];

/**
 * Aplica as colunas de `SUBSCRIPTION_MIGRATION_COLUMNS` que ainda não
 * existem em `subscription` — checa via `PRAGMA table_info` (portável entre
 * versões do SQLite, ao contrário de `ADD COLUMN IF NOT EXISTS`, sintaxe
 * só suportada a partir do SQLite 3.35). Idempotente: rodar 2x não lança
 * nem duplica coluna. Chamada automaticamente por `openDiariaSubscribersDb`
 * — nenhum consumidor precisa lembrar de rodá-la manualmente.
 *
 * **Concorrência entre processos (#7222 finding 2).** `openDiariaSubscribersDb`
 * roda isto incondicionalmente a CADA abertura do `.db` — dois processos
 * (a task de captura do roster, o dashboard do Studio, `brevo-subscribers-
 * ingest.ts`, uma sessão manual) podem abrir o mesmo `.db` quase juntos,
 * antes de qualquer um commitar a coluna: os dois leem `PRAGMA table_info`
 * SEM a coluna, e os dois tentam `ALTER TABLE ADD COLUMN` — o 2º lançaria
 * `duplicate column name`, derrubando um processo que só queria LER. Cada
 * `db.exec(col.ddl)` engole especificamente esse erro (a coluna já existe,
 * gravada pelo processo concorrente — resultado idêntico ao que este
 * processo tentava alcançar) e relança qualquer outro erro (disco cheio,
 * `.db` corrompido, etc. — nunca mascarados).
 */
export function migrateSubscriptionColumns(db: DatabaseSync): void {
  const existing = new Set(
    (
      allRows<{
        name: string;
      }>(db.prepare("PRAGMA table_info(subscription)"))
    ).map((c) => c.name),
  );
  for (const col of SUBSCRIPTION_MIGRATION_COLUMNS) {
    if (existing.has(col.name)) continue;
    try {
      db.exec(col.ddl);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes("duplicate column name")) throw err;
      // Processo concorrente já adicionou a coluna entre o PRAGMA acima e
      // este exec — mesmo resultado final, seguir sem lançar.
    }
  }
}

/**
 * Colunas de `event` adicionadas DEPOIS de `CREATE TABLE IF NOT EXISTS` já
 * ter povoado o store em produção (#7203 — mesma razão de
 * `SUBSCRIPTION_MIGRATION_COLUMNS`/`migrateSubscriptionColumns` acima: `event`
 * já tem 77.945 linhas medidas em produção quando `subtype` foi acrescentado,
 * então `CREATE TABLE IF NOT EXISTS` sozinho não basta — precisa de `ALTER
 * TABLE` idempotente contra um `.db` que já existe sem a coluna.
 */
const EVENT_MIGRATION_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: "subtype", ddl: "ALTER TABLE event ADD COLUMN subtype TEXT" },
  // #7204 (fatia 9 do épico #7163): `edicao` guarda o id NATIVO da
  // plataforma (post id da Beehiiv, broadcast id do Kit, campaignId da
  // Brevo) — a MESMA edição do dia entra 3x com 3 chaves diferentes quando
  // as 3 plataformas têm dado, inflando `COUNT(DISTINCT edicao)`.
  // `edicao_canonica` guarda a chave de agregação `AAMMDD` (mesma
  // identidade editorial de `data/editions/{AAMMDD}/`) resolvida por
  // `backfillCanonicalEdicaoColumn` (`diaria-subscribers-edicao-
  // canonica.ts`) a partir do MENOR `ts` entre os eventos `delivered`/
  // `sent` de cada `(platform, edicao)` — nunca calculada na hora do
  // `recordEvent` (a heurística MIN(ts) só faz sentido depois que TODOS os
  // eventos daquele disparo já foram gravados). NULL até o backfill rodar
  // pra aquele grupo — quem lê nunca deve tratar NULL como "edição sem
  // canônica conhecida", e sim "backfill ainda não resolveu este grupo"
  // (rodar de novo é sempre seguro, idempotente; MAS se o grupo nunca tiver
  // um evento delivered/sent — só click, por ex. — o NULL é definitivo, não
  // transitório: rerodar não resolve, #7458 review). Guarda as DUAS colunas —
  // `edicao` continua a chave de rastreabilidade por plataforma; só a
  // AGREGAÇÃO cross-plataforma usa `edicao_canonica`.
  { name: "edicao_canonica", ddl: "ALTER TABLE event ADD COLUMN edicao_canonica TEXT" },
];

/**
 * Aplica as colunas de `EVENT_MIGRATION_COLUMNS` que ainda não existem em
 * `event` — mesmo padrão de `migrateSubscriptionColumns` (checa via `PRAGMA
 * table_info`, engole `duplicate column name` de um processo concorrente que
 * já adicionou a coluna, relança qualquer outro erro). Chamada
 * automaticamente por `openDiariaSubscribersDb` — nenhum consumidor precisa
 * lembrar de rodá-la manualmente.
 */
export function migrateEventColumns(db: DatabaseSync): void {
  const existing = new Set(
    (
      allRows<{
        name: string;
      }>(db.prepare("PRAGMA table_info(event)"))
    ).map((c) => c.name),
  );
  for (const col of EVENT_MIGRATION_COLUMNS) {
    if (existing.has(col.name)) continue;
    try {
      db.exec(col.ddl);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes("duplicate column name")) throw err;
      // Processo concorrente já adicionou a coluna entre o PRAGMA acima e
      // este exec — mesmo resultado final, seguir sem lançar.
    }
  }
  // Índice pra consulta direta em SQL ("quantas edições canônicas distintas
  // esta pessoa recebeu") sem precisar do mapa em memória de
  // `buildCanonicalEdicaoMapFromEvents` — CREATE INDEX IF NOT EXISTS é
  // idempotente, seguro rodar a cada abertura do DB (#7204).
  db.exec("CREATE INDEX IF NOT EXISTS idx_event_edicao_canonica ON event(edicao_canonica)");
}

// ---------------------------------------------------------------------------
// Reset atômico do store (#7187)
// ---------------------------------------------------------------------------

/**
 * Infixo do caminho de trabalho de um rebuild atômico do store. O `.db` em
 * construção (e os sidecars `-wal`/`-shm` que o SQLite criar pra ele) vive no
 * MESMO diretório do store definitivo — `rename` entre filesystems distintos
 * falha (EXDEV) e `data/` pode ser um mount próprio (Google Drive/rclone), então
 * o tmp NÃO pode ser `os.tmpdir()`.
 */
const REBUILD_TMP_INFIX = ".rebuild-tmp-";

/**
 * Devolve o caminho do `.db` de TRABALHO pra reconstruir o store em `dbPath`
 * sem tocar no store atual (#7187), e varre lixo de builds mortos anteriores
 * (best-effort).
 *
 * **Motivação (#7187):** o `--reset` do builder
 * (`diaria-subscribers-ingest-beehiiv.ts`, #7181) apagava o `.db` e recriava
 * no lugar. Entre máquinas (o store sincroniza pelo Google Drive; na época,
 * OneDrive), a DELEÇÃO se propagava antes da recriação terminar: a outra máquina ficava sem store
 * nenhum — só os sidecars `-wal`/`-shm` órfãos, estado inválido (um
 * consumidor local falha, ou pior, tenta abrir banco a partir de sidecars que
 * não correspondem a arquivo nenhum). O `-wal` observado com mtime anterior à
 * reingestão era resíduo do banco contaminado, não do novo.
 *
 * O padrão correto é construir o store novo INTEIRO num arquivo de trabalho e
 * só trocar por `rename` atômico no fim — durante todo o rebuild, a outra
 * máquina vê o store VELHO (dados desatualizados, estado válido) em vez de
 * nenhum. Ausência → desatualização, degradação muito mais benigna. Este
 * helper só RESERVA o caminho (e limpa lixo): quem constrói é o caller,
 * abrindo o `.db` devolvido com `openDiariaSubscribersDb` e preenchendo; quem
 * instala é `atomicCommitRebuild`.
 *
 * O nome é dot-prefixed (`.{stem}.rebuild-tmp-{pid}-{epoch}-{rand}`) — mesmo
 * esquema de `tmpSuffix` em `atomic-write.ts`: único por processo (testes
 * paralelos não colidem) e nenhum consumidor lê esse padrão. Lixo de builds
 * que morreram no meio (`.{stem}.rebuild-tmp-*`, inclusive os sidecars deles
 * — o prefixo casa ambos) é removido aqui: um rebuild novo nunca convive com
 * resto de outro. Dois `--reset` concorrentes não são cenário suportado (já
 * não eram: hoje ambos destroem o mesmo arquivo).
 *
 * O diretório do store é criado se faltar (idempotente — o builder já
 * garante, mas o helper não depende disso).
 *
 * @returns caminho absoluto do `.db` de trabalho (AINDA inexistente —
 *   `openDiariaSubscribersDb` nele cria com o schema completo).
 */
export function atomicRebuildTempPath(dbPath: string): string {
  const absDb = resolve(dbPath);
  const dir = dirname(absDb);
  const stem = basename(absDb);
  mkdirSync(dir, { recursive: true });
  // Varredura de lixo de builds mortos. Best-effort em toda falha: diretório
  // ilegível (Google Drive transitório) ou arquivo travado por sync/antivírus não
  // derruba o rebuild — lixo remanescente é inerte (ninguém lê esse padrão).
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    // Sem varredura — segue pro nome novo.
  }
  const litterPrefix = `.${stem}${REBUILD_TMP_INFIX}`;
  for (const entry of entries) {
    if (!entry.startsWith(litterPrefix)) continue;
    try {
      rmSync(resolve(dir, entry), { force: true });
    } catch {
      // Inerte — tenta de novo no próximo rebuild.
    }
  }
  return resolve(
    dir,
    `.${stem}${REBUILD_TMP_INFIX}${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
}

/**
 * Instala o store reconstruído (`tmpDbPath`) no lugar definitivo (`dbPath`)
 * por `rename` atômico, e remove os sidecars da geração substituída.
 *
 * A troca em si é atômica em POSIX + NTFS: o alvo é ou o store velho ou o
 * novo completo — nunca parcial nem ausente. É exatamente aqui que a janela
 * "sem arquivo por N minutos" da #7187 deixa de existir: a deleção do velho e
 * a aparição do novo são o MESMO evento no filesystem, e o sync propaga um
 * rename em vez de um buraco. `renameWithRetry` (de `atomic-write.ts`, #1269)
 * cobre a race EPERM/EBUSY/EACCES do Google Drive no Windows, que segura o alvo
 * por ~100-500ms durante operações de sync.
 *
 * Os sidecars `-wal`/`-shm`/`-journal` junto ao store definitivo pertenciam à
 * geração SUBSTITUÍDA — deixá-los é recriar exatamente o estado inválido
 * "sidecar sem `.db` correspondente" que motivou a issue. Removidos logo após
 * o swap, best-effort: um sidecar travado por sync não derruba o commit (o
 * SQLite recria os sidecars de que precisa ao abrir o store novo; um sidecar
 * órfão solto é o estado pré-fix, não um novo).
 *
 * `tmpDbPath` deve estar FECHADO e completo — o caller fecha a conexão antes
 * de chamar (um close limpo do SQLite checkpointa a WAL e remove os sidecars
 * do tmp; se o close não foi limpo, os sidecars do tmp são removidos aqui
 * junto). Falha é PROPAGADA: no builder, um commit que falha aborta a run com
 * o store VELHO intacto no lugar — o direcionamento seguro.
 *
 * @param tmpDbPath `.db` de trabalho completo (de `atomicRebuildTempPath`)
 * @param dbPath    store definitivo — pode não existir (1º reset num clone
 *   fresco; `rename` cria)
 */
export function atomicCommitRebuild(tmpDbPath: string, dbPath: string): void {
  const absTmp = resolve(tmpDbPath);
  const absDb = resolve(dbPath);
  if (!existsSync(absTmp)) {
    throw new Error(
      `atomicCommitRebuild: store de trabalho não encontrado: ${absTmp} ` +
        `(o build foi concluído e a conexão fechada?)`,
    );
  }
  renameWithRetry(absTmp, absDb);
  // Sidecars da geração antiga (e do tmp, se o close não foi limpo) —
  // best-effort, ver docstring.
  for (const candidate of [absDb, absTmp]) {
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try {
        rmSync(`${candidate}${suffix}`, { force: true });
      } catch {
        // Inerte — ninguém lê sidecar sem dono conhecido.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Atualização atômica do store (#13649)
// ---------------------------------------------------------------------------

/**
 * Infixo do `.db` de trabalho de uma ATUALIZAÇÃO atômica (#13649). O nome
 * começa com `~` de propósito: os filtros do bisync de `data/`
 * (`scripts/systemd/gdrive-data-bisync-filters.txt`) e do Drive inteiro
 * excluem `- ~*`, e esse padrão também casa os sidecars que o SQLite cria
 * para o arquivo de trabalho (`~…-wal`, `~…-shm`, `~…-journal`). Um nome
 * dot-prefixed como o do rebuild (#7187) seria copiado pelo bisync no meio da
 * escrita, que é justamente o aborto que este caminho existe para evitar.
 */
const UPDATE_TMP_PREFIX = "~";
const UPDATE_TMP_INFIX = ".update-tmp-";

/** Retrato do store definitivo no instante em que a cópia de trabalho foi tirada. */
export interface DbFileFingerprint {
  size: number;
  mtimeMs: number;
  /** Tamanho do `-wal` do store (0 quando ausente). */
  walSize: number;
}

export interface StagedDbUpdate {
  /** Store definitivo (absoluto). */
  dbPath: string;
  /** `.db` de trabalho onde o caller grava (absoluto, mesmo diretório). */
  workPath: string;
  /** `null` = o store definitivo não existia quando o trabalho começou. */
  baseline: DbFileFingerprint | null;
}

function fingerprintDbFile(absDb: string): DbFileFingerprint | null {
  if (!existsSync(absDb)) return null;
  const st = statSync(absDb);
  let walSize = 0;
  try {
    walSize = statSync(`${absDb}-wal`).size;
  } catch {
    walSize = 0;
  }
  return { size: st.size, mtimeMs: st.mtimeMs, walSize };
}

function sameFingerprint(a: DbFileFingerprint | null, b: DbFileFingerprint | null): boolean {
  if (a === null || b === null) return a === b;
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.walSize === b.walSize;
}

/**
 * Prepara uma atualização do store em `dbPath` por cópia de trabalho +
 * `rename` atômico no fim (#13649).
 *
 * **Motivação:** a ingestão diária do Kit (`diaria-subscribers-ingest-kit.ts`,
 * task `Diaria-Kit-Roster-Ingest`, 04:25 BRT) grava no `.db` por ~20 min. O
 * bisync de `data/` que passa nessa janela tenta copiar o arquivo enquanto ele
 * muda e aborta inteiro com "can't copy - source file is being updated"
 * (journal de 12/11 a 19/11/2026: abortos por volta das 07:4x UTC, 82 linhas
 * `md5 differ` e 24 `corrupted on transfer` só nesse arquivo). Excluir o
 * `.db` do filtro não serve: ele é lido em outra máquina.
 *
 * Com este caminho o `.db` definitivo só muda num instante, no `rename` de
 * `commitStagedDbUpdate`; toda a escrita longa acontece num arquivo que o
 * bisync ignora (`~{stem}.update-tmp-…`, ver `UPDATE_TMP_PREFIX`).
 *
 * A cópia usa `VACUUM INTO`, que lê um retrato consistente mesmo com a WAL
 * do store ainda não checkpointada. Lixo de atualizações que morreram no meio
 * (mesmo prefixo, inclusive sidecars) é varrido aqui, best-effort.
 *
 * O retrato (`baseline`) é tirado depois de fechar a conexão de leitura: o
 * commit compara de novo e recusa trocar o arquivo se outro escritor (outra
 * task, outra máquina via sync) mexeu no store nesse meio-tempo.
 */
export function stageDbForAtomicUpdate(dbPath: string): StagedDbUpdate {
  assertSupportedNodeVersion();
  const absDb = resolve(dbPath);
  const dir = dirname(absDb);
  const stem = basename(absDb);
  mkdirSync(dir, { recursive: true });
  const litterPrefix = `${UPDATE_TMP_PREFIX}${stem}${UPDATE_TMP_INFIX}`;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    // Sem varredura — segue pro nome novo.
  }
  for (const entry of entries) {
    if (!entry.startsWith(litterPrefix)) continue;
    try {
      rmSync(resolve(dir, entry), { force: true });
    } catch {
      // Inerte — tenta de novo na próxima atualização.
    }
  }
  const workPath = resolve(
    dir,
    `${litterPrefix}${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  if (existsSync(absDb)) {
    const { DatabaseSync: DatabaseSyncCtor } = createRequire(import.meta.url)(
      "node:sqlite",
    ) as { DatabaseSync: typeof DatabaseSync };
    assertNotRealDataDb(absDb);
    const src = new DatabaseSyncCtor(absDb);
    try {
      src.exec("PRAGMA busy_timeout = 5000;");
      src.exec(`VACUUM INTO '${workPath.replace(/'/g, "''")}'`);
    } finally {
      src.close();
    }
  }
  return { dbPath: absDb, workPath, baseline: fingerprintDbFile(absDb) };
}

/**
 * Instala a cópia de trabalho no lugar do store (`rename` atômico, via
 * `atomicCommitRebuild`). A conexão com `workPath` precisa estar FECHADA.
 *
 * Lança, com o store definitivo intacto e a cópia de trabalho descartada, se
 * o store mudou desde `stageDbForAtomicUpdate` (outro escritor gravou nele):
 * trocar o arquivo ali apagaria a escrita alheia. O caller perde a rodada (a
 * próxima refaz a ingestão, que é idempotente) em vez de perder dado de
 * terceiro.
 */
export function commitStagedDbUpdate(stage: StagedDbUpdate): void {
  const current = fingerprintDbFile(stage.dbPath);
  if (!sameFingerprint(stage.baseline, current)) {
    discardStagedDbUpdate(stage);
    throw new Error(
      `commitStagedDbUpdate: ${stage.dbPath} mudou durante a atualização (outro escritor ou o sync gravou nele) — ` +
        `cópia de trabalho descartada, store definitivo intacto (#13649). ` +
        `antes=${JSON.stringify(stage.baseline)} agora=${JSON.stringify(current)}`,
    );
  }
  atomicCommitRebuild(stage.workPath, stage.dbPath);
}

/** Remove a cópia de trabalho e seus sidecars, best-effort. */
export function discardStagedDbUpdate(stage: StagedDbUpdate): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      rmSync(`${stage.workPath}${suffix}`, { force: true });
    } catch {
      // Inerte — a próxima atualização varre o prefixo.
    }
  }
}

// ---------------------------------------------------------------------------
// Abertura do DB
// ---------------------------------------------------------------------------

/**
 * Abre (ou cria) o DB e garante o schema. Mesmo padrão de
 * `openClariceDb` — lança se `data/diaria-subscribers/` não existir (ex:
 * `data/` ausente, clone fresco) porque `new DatabaseSync(path)` não cria
 * diretórios pai. Chamadores de escrita (builder) devem checar/criar o
 * diretório antes; chamadores de LEITURA que precisam degradar graciosamente
 * devem usar `openDiariaSubscribersDbSafe` abaixo.
 */
export function openDiariaSubscribersDb(
  dbPath: string = DEFAULT_DB_PATH,
): DatabaseSync {
  assertSupportedNodeVersion();
  const { DatabaseSync: DatabaseSyncCtor } = createRequire(import.meta.url)(
    "node:sqlite",
  ) as { DatabaseSync: typeof DatabaseSync };
  assertNotRealDataDb(dbPath);
  const db = new DatabaseSyncCtor(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  migrateSubscriptionColumns(db);
  migrateEventColumns(db);
  return db;
}

/**
 * Variante fail-soft de `openDiariaSubscribersDb` — nunca lança. `data/`
 * ausente (sessão cloud, clone fresco), diretório sem permissão, ou store
 * corrompido: retorna `null`. Uso pretendido: qualquer superfície de LEITURA
 * (painel do Studio, fatia 6) que deve degradar para "sem dados" em vez de
 * quebrar — mesmo padrão de `buildContactsSummaryLocal` em
 * `scripts/studio-ui/dashboard-clarice.ts`.
 */
export function openDiariaSubscribersDbSafe(
  dbPath: string = DEFAULT_DB_PATH,
): DatabaseSync | null {
  try {
    return openDiariaSubscribersDb(dbPath);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Escrita — primitivas idempotentes usadas pelos builders por plataforma
// (fatias 3/4, ainda não implementadas neste módulo).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Pedido de exclusão (#16384): quem está no registro não volta com e-mail
// numa reingestão. Um guard por conexão, lido na primeira escrita.
// ---------------------------------------------------------------------------

const forgetState = new WeakMap<DatabaseSync, { guard: ForgetGuard; ids: Set<number> }>();

function forgetStateOf(db: DatabaseSync): { guard: ForgetGuard; ids: Set<number> } {
  let state = forgetState.get(db);
  if (!state) forgetState.set(db, (state = { guard: loadForgetGuard(), ids: new Set() }));
  return state;
}

/** Troca, num texto, o endereço de quem pediu exclusão por `lgpd:<hash>`. */
function withoutForgotten(db: DatabaseSync, text: string): string {
  const { guard } = forgetStateOf(db);
  if (guard.size === 0) return text;
  return replaceEmails(text, (email, raw) => (guard.isForgotten(email) ? guard.tokenFor(email) : raw));
}

/** Prefixo dos eventos `unsub` de uma grafia, como `recordEvent` o gravou. */
function kitUnsubPrefix(db: DatabaseSync, email: string): string {
  return withoutForgotten(db, `${email}:unsub:`);
}

/**
 * #17829: já há saída em aberto desta grafia para o cadastro iniciado em
 * `since`? Evento anterior a `since` é de cadastro apagado e refeito.
 */
export function hasOpenKitUnsub(db: DatabaseSync, subscriberId: number, email: string, since: string | null): boolean {
  const prefix = kitUnsubPrefix(db, email);
  return (
    db
      .prepare(
        `SELECT 1 FROM event
          WHERE subscriber_id = ? AND platform = 'kit' AND type = 'unsub' AND subtype IS NULL
            AND substr(external_event_id, 1, length(?)) = ?
            AND (? IS NULL OR julianday(ts) >= julianday(?))
          LIMIT 1`,
      )
      .get(subscriberId, prefix, prefix, since, since) !== undefined
  );
}

/**
 * #17829: a grafia voltou à base; a próxima saída é um evento novo. Não vale
 * para quem pediu exclusão (#16384): todas as grafias viram o mesmo token, e a
 * ativa fecharia a saída da outra, que seria regravada a cada rodada.
 */
export function closeKitUnsubs(db: DatabaseSync, subscriberId: number, email: string): void {
  if (forgetStateOf(db).guard.isForgotten(email)) return;
  const prefix = kitUnsubPrefix(db, email);
  db.prepare(
    `UPDATE event SET subtype = 'reativado'
      WHERE subscriber_id = ? AND platform = 'kit' AND type = 'unsub' AND subtype IS NULL
        AND substr(external_event_id, 1, length(?)) = ?`,
  ).run(subscriberId, prefix, prefix);
}

/** Identidade sem o endereço de quem pediu exclusão, para quem grava alias. */
export function identityWithoutForgotten(
  db: DatabaseSync,
  externalId: string | null,
  email: string | null,
): { externalId: string | null; email: string | null; forgotten: boolean } {
  const { guard } = forgetStateOf(db);
  if (email === null || !guard.isForgotten(email)) return { externalId, email, forgotten: false };
  return { externalId: externalId === null ? guard.tokenFor(email) : withoutForgotten(db, externalId), email: null, forgotten: true };
}

/** Marca o subscriber para não receber atributos nesta conexão. */
export function markForgottenSubscriber(db: DatabaseSync, subscriberId: number): void {
  forgetStateOf(db).ids.add(subscriberId);
}

/**
 * #17829: o único `subscriber_id` do Kit cujo endereço, diferente de `email`,
 * tem a mesma forma canônica. `null` se `email` já existe no Kit (o casamento
 * é o da tripla/#8236), se não há candidato ou se há mais de um.
 */
function findKitCanonicalSubscriber(db: DatabaseSync, email: string): number | null {
  const canonical = canonicalizeGmail(email);
  // Sem filtro de domínio: fora do Gmail a forma canônica é o próprio
  // endereço (minúsculo), que a consulta seguinte já descarta.
  if (canonical.startsWith("@")) return null;
  if (db.prepare("SELECT 1 FROM identity_alias WHERE platform = 'kit' AND email = ? LIMIT 1").get(email)) return null;
  // Pré-filtro pela 1ª letra (igual em todas as grafias); quem decide é o
  // `canonicalizeGmail` abaixo, inclusive o domínio.
  const rows = db
    .prepare("SELECT subscriber_id, email FROM identity_alias WHERE platform = 'kit' AND email LIKE ?")
    .all(`${canonical[0]}%`) as Array<{ subscriber_id: number; email: string }>;
  const ids = new Set(rows.filter((r) => canonicalizeGmail(r.email) === canonical).map((r) => r.subscriber_id));
  return ids.size === 1 ? [...ids][0] : null;
}

/**
 * Find-or-create do subscriber pra uma identidade `(platform, external_id,
 * email)`. Idempotente: reingestão da MESMA identidade (mesmos 3 campos)
 * sempre retorna o MESMO `subscriber_id` — nunca cria um 2º subscriber pro
 * alias já visto.
 *
 * ## Casamento por e-mail DENTRO da mesma plataforma (#8236)
 *
 * Antes deste fix, uma plataforma cujo `external_id` só é conhecido em
 * ALGUMAS chamadas (Kit: o roster tem `external_id`, mas
 * `/subscribers/filter` — usado pra ingestão de broadcast/poll — não) partia
 * a identidade em dois `subscriber`: `(kit, 123, x@y)` e `(kit, NULL, x@y)`
 * nunca casavam na tripla exata, e o merge cross-plataforma
 * (`resolveIdentitiesByEmail`, fatia 5) só roda como passo manual separado —
 * na prática quase nunca rodou (#8236: 282 e-mails duplicados dentro da
 * própria plataforma quando medido). Correção na ESCRITA, sem heurística
 * nova: quando a tripla exata não casa e há e-mail, procura outro alias da
 * MESMA plataforma com o MESMO e-mail normalizado, mas só considera casar
 * quando um dos dois lados (o alias que está sendo gravado agora, ou o alias
 * já existente) tem `external_id` NULL — é exatamente o par
 * "roster com id" ↔ "evento sem id" que gera a duplicata. Dois
 * `external_id` não-nulos e DIFERENTES pro mesmo e-mail (ex: Beehiiv
 * DELETE+CREATE na reativação, ver `subscription.reativado`) nunca casam
 * aqui — ficam em `subscriber` separados e só o resolver decide (fundir
 * na escrita faria a linha única `UNIQUE(subscriber_id, platform)` de
 * `subscription` herdar arbitrariamente o status do último id processado).
 * Se mais de 1 `subscriber_id` já casar por esse critério (caso raro — mais
 * de 1 "lado sem id" pro mesmo e-mail), não escolhe arbitrariamente: cria um
 * `subscriber` novo, como antes, e deixa pro resolver.
 *
 * ## Endereço equivalente na forma canônica, só Kit (#17829)
 *
 * No Kit, duas grafias da mesma caixa Gmail (pontos, sufixo `+tag`) são
 * assinantes distintos, com ids próprios; o resolver e o detector
 * (`canonicalizeGmail`) tratam como uma pessoa só. Sem casar aqui, cada
 * grafia nova no roster reabria o alarme.
 * Vale só para endereço NUNCA visto na plataforma (mesmo endereço com 2 ids
 * segue separado, como acima) e só com exatamente 1 `subscriber_id` candidato.
 * Como 1 subscriber passa a ter vários ids do Kit, quem grava `subscription`
 * escolhe qual deles fala pela pessoa (`ingestKitRoster`).
 *
 * Merge CROSS-plataforma continua fora deste helper — dois aliases de
 * PLATAFORMAS DIFERENTES pra mesma pessoa real criam, nesta chamada, dois
 * `subscriber` distintos. Isso é esperado e transitório:
 * `resolveIdentitiesByEmail` (`diaria-subscribers-identity-resolve.ts`,
 * fatia 5, #6589) roda DEPOIS da ingestão e funde por e-mail canonicalizado
 * (`UPDATE identity_alias SET subscriber_id = ?`) — este helper nunca
 * precisa saber disso.
 *
 * `externalId`/`email` podem ser `null` individualmente, mas ao menos um dos
 * dois precisa estar presente (senão não há como reidentificar o alias numa
 * reingestão futura).
 */
export function ensureSubscriber(
  db: DatabaseSync,
  platform: Platform,
  externalId: string | null,
  email: string | null,
  now: string = new Date().toISOString(),
): number {
  if (!externalId && !email) {
    throw new Error(
      "ensureSubscriber: externalId e email não podem ser ambos null/vazio",
    );
  }
  let normalizedEmail = email ? email.trim().toLowerCase() : null;
  const identity = identityWithoutForgotten(db, externalId, normalizedEmail);
  ({ externalId, email: normalizedEmail } = identity);
  const { forgotten } = identity;
  const { ids } = forgetStateOf(db);

  const existing = db
    .prepare(
      "SELECT subscriber_id FROM identity_alias WHERE platform = ? AND external_id IS ? AND email IS ?",
    )
    .get(platform, externalId, normalizedEmail) as
    | { subscriber_id: number }
    | undefined;
  if (existing) {
    if (forgotten) ids.add(existing.subscriber_id);
    return existing.subscriber_id;
  }

  // Sem match exato: procura o "outro lado" da mesma pessoa dentro da MESMA
  // plataforma (roster com id ↔ evento sem id) — ver docstring acima. Se o
  // alias sendo gravado agora não tem external_id, o candidato precisa TER
  // (senão já teria batido no match exato acima); se tem, o candidato
  // precisa NÃO ter (aliases com external_id não-nulo e diferente ficam de
  // fora, de propósito).
  let mergeSubscriberId: number | null = null;
  if (normalizedEmail) {
    const candidateSql =
      externalId === null
        ? "SELECT DISTINCT subscriber_id FROM identity_alias WHERE platform = ? AND email = ? AND external_id IS NOT NULL"
        : "SELECT DISTINCT subscriber_id FROM identity_alias WHERE platform = ? AND email = ? AND external_id IS NULL";
    const candidates = db
      .prepare(candidateSql)
      .all(platform, normalizedEmail) as Array<{ subscriber_id: number }>;
    if (candidates.length === 1) {
      mergeSubscriberId = candidates[0].subscriber_id;
    }
    // candidates.length === 0: ninguém pra casar, segue pro create abaixo.
    // candidates.length > 1: mais de um "lado sem id" pro mesmo e-mail —
    // não escolhe arbitrariamente, cria subscriber novo e deixa pro
    // resolver cross-plataforma decidir.

    if (mergeSubscriberId === null && platform === "kit") {
      mergeSubscriberId = findKitCanonicalSubscriber(db, normalizedEmail);
    }
  }

  // SAVEPOINT em vez de BEGIN (#13268): o chamador pode já estar dentro de
  // `runInTransaction` (ingestão em lote), e SQLite recusa BEGIN aninhado.
  // Fora de transação, SAVEPOINT abre uma, como o BEGIN fazia.
  db.exec("SAVEPOINT ensure_subscriber");
  try {
    let subscriberId: number;
    if (mergeSubscriberId !== null) {
      subscriberId = mergeSubscriberId;
      db.prepare("UPDATE subscriber SET updated_at = ? WHERE id = ?").run(
        now,
        subscriberId,
      );
    } else {
      db.prepare(
        "INSERT INTO subscriber (created_at, updated_at) VALUES (?, ?)",
      ).run(now, now);
      const row = db.prepare("SELECT last_insert_rowid() AS id").get() as {
        id: number;
      };
      subscriberId = row.id;
    }
    db.prepare(
      `INSERT INTO identity_alias (subscriber_id, platform, external_id, email, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(subscriberId, platform, externalId, normalizedEmail, now);
    db.exec("RELEASE ensure_subscriber");
    if (forgotten) ids.add(subscriberId);
    return subscriberId;
  } catch (err) {
    db.exec("ROLLBACK TO ensure_subscriber");
    db.exec("RELEASE ensure_subscriber");
    throw err;
  }
}

/**
 * Roda `fn` dentro de UMA transação (#13268). Sem isso, cada `INSERT`/`UPDATE`
 * da ingestão é uma transação própria, com um fsync no commit; desde que
 * `data/` foi para o HD SATA do `300` (#12359, 12/11/2026) o
 * `diaria-kit-roster-ingest` passou de ~11 min para ~3h20, com 1m42s de CPU
 * no total (o resto é espera de disco). Em lote, o fsync acontece uma vez por
 * chamada.
 *
 * Usa SAVEPOINT, então aninha: dentro de outra `runInTransaction` (ou de
 * `ensureSubscriber`) vira um ponto de restauração, fora dela abre a
 * transação. Exceção em `fn` desfaz tudo o que `fn` gravou e é relançada.
 * `fn` é síncrona de propósito: segurar a transação durante um `await` de
 * rede travaria a escrita de outros processos no mesmo store.
 */
export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("SAVEPOINT run_in_transaction");
  try {
    const out = fn();
    if (out instanceof Promise) {
      throw new Error("runInTransaction: fn precisa ser síncrona (recebeu Promise)");
    }
    db.exec("RELEASE run_in_transaction");
    return out;
  } catch (err) {
    db.exec("ROLLBACK TO run_in_transaction");
    db.exec("RELEASE run_in_transaction");
    throw err;
  }
}

/**
 * Upsert de `subscription` — 1 linha por `(subscriber_id, platform)`.
 * Idempotente via `ON CONFLICT DO UPDATE`: reingestão nunca duplica linha.
 */
export function upsertSubscription(
  db: DatabaseSync,
  subscriberId: number,
  platform: Platform,
  fields: SubscriptionFields,
  now: string = new Date().toISOString(),
): void {
  db.prepare(
    `INSERT INTO subscription
       (subscriber_id, platform, status, entered_at, exited_at, source,
        utm_medium, utm_campaign, utm_channel, referring_site, origem_cadastro,
        utm_source, utm_term, utm_content, atribuicao_fonte, reativado,
        origem_serie, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(subscriber_id, platform) DO UPDATE SET
       status           = excluded.status,
       entered_at       = excluded.entered_at,
       exited_at        = excluded.exited_at,
       source           = excluded.source,
       utm_medium       = excluded.utm_medium,
       utm_campaign     = excluded.utm_campaign,
       utm_channel      = excluded.utm_channel,
       referring_site   = excluded.referring_site,
       origem_cadastro  = excluded.origem_cadastro,
       utm_source       = excluded.utm_source,
       utm_term         = excluded.utm_term,
       utm_content      = excluded.utm_content,
       atribuicao_fonte = excluded.atribuicao_fonte,
       reativado        = excluded.reativado,
       origem_serie     = excluded.origem_serie,
       updated_at       = excluded.updated_at`,
  ).run(
    subscriberId,
    platform,
    fields.status,
    fields.enteredAt,
    fields.exitedAt,
    fields.source,
    fields.utmMedium ?? null,
    fields.utmCampaign ?? null,
    fields.utmChannel ?? null,
    fields.referringSite ?? null,
    fields.origemCadastro ?? null,
    fields.utmSource ?? null,
    fields.utmTerm ?? null,
    fields.utmContent ?? null,
    fields.atribuicaoFonte ?? null,
    fields.reativado == null ? null : fields.reativado ? 1 : 0,
    fields.origemSerie ?? null,
    now,
  );
}

/**
 * Grava 1 evento. Idempotente via `INSERT OR IGNORE` sobre a chave natural
 * `(platform, type, external_event_id)` — re-rodar a ingestão de uma
 * plataforma nunca duplica o mesmo evento. Retorna `inserted: false` quando
 * o evento já existia (útil pro builder reportar quantos eventos eram
 * novos vs. já conhecidos).
 */
export function recordEvent(
  db: DatabaseSync,
  event: SubscriberEvent,
): { inserted: boolean } {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO event
         (subscriber_id, platform, type, external_event_id, edicao, url, subtype, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      event.subscriberId,
      event.platform,
      event.type,
      withoutForgotten(db, event.externalEventId),
      event.edicao ?? null,
      event.url == null ? null : withoutForgotten(db, event.url),
      event.subtype ?? null,
      event.ts,
    );
  return { inserted: result.changes > 0 };
}

/**
 * Normaliza um valor cru de atributo (custom field Beehiiv, `fields` do Kit,
 * `attributes` da Brevo) pra `string | null` — `null` significa "não
 * escrever linha nenhuma" (#7202, achado do dispatch: dimensão ausente tem
 * que devolver sinal explícito, nunca zero silencioso — aqui o sinal
 * explícito É a ausência da linha em `subscriber_attribute`, nunca uma linha
 * com valor vazio fingindo que o atributo foi respondido).
 *
 * Decisão explícita (as 3 plataformas devolvem "não respondido" de formas
 * diferentes — a Brevo tipicamente devolve TODO atributo configurado por
 * contato, com `null` pra quem nunca preencheu; a Beehiiv/Kit podem devolver
 * string vazia pro mesmo caso; nenhuma das 3 documenta a distinção "declarado
 * em branco" vs. "nunca perguntado" de forma confiável o bastante pra
 * apostar nela): `null`/`undefined` E string vazia (após trim) os DOIS viram
 * "atributo ausente" (retorna `null`, chamador pula a linha) — só um valor
 * com conteúdo real vira atributo GRAVADO. Números/booleanos são
 * coeridos pra string (`subscriber_attribute.value` é sempre TEXT); um
 * array/objeto (ex: lista de tags da Brevo) vira `JSON.stringify` — mais
 * robusto que descartar silenciosamente um shape não-string.
 */
export function coerceAttributeValue(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  let str: string;
  if (typeof raw === "string") {
    str = raw;
  } else if (typeof raw === "number" || typeof raw === "boolean") {
    str = String(raw);
  } else {
    try {
      str = JSON.stringify(raw);
    } catch {
      return null;
    }
  }
  const trimmed = str.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Upsert de 1 atributo `(subscriber_id, platform, key)` — chave/valor, não
 * coluna por atributo (ver comentário da tabela em `SCHEMA`). Idempotente
 * via `ON CONFLICT DO UPDATE`, mesmo padrão de `upsertSubscription`.
 * Chamador decide se escreve (nunca escrever `value: null` — usar
 * `coerceAttributeValue` pra decidir ausência ANTES de chamar isto).
 */
export function upsertAttribute(
  db: DatabaseSync,
  subscriberId: number,
  platform: Platform,
  key: string,
  value: string,
  now: string = new Date().toISOString(),
): void {
  if (forgetStateOf(db).ids.has(subscriberId)) return; // atributo é dado pessoal
  db.prepare(
    `INSERT INTO subscriber_attribute (subscriber_id, platform, key, value, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(subscriber_id, platform, key) DO UPDATE SET
       value      = excluded.value,
       updated_at = excluded.updated_at`,
  ).run(subscriberId, platform, key, value, now);
}

// ---------------------------------------------------------------------------
// Leitura — as duas consultas que importam (critério de pronto da #6585)
// ---------------------------------------------------------------------------

/**
 * Timeline de 1 assinante — todos os eventos, ordenados por ts.
 *
 * **`COUNT`/`.filter(...).length` sobre `type === "unsub"` não é confiável
 * (#7233 finding 2).** Para a Beehiiv, 2 caminhos gravam `unsub` sobre o
 * MESMO fato real com chaves naturais diferentes de propósito (nenhuma
 * duplicação de bug — cada uma é o registro correto da sua própria fonte):
 *
 *   - `ingestPostEngagement` (`beehiiv-subscribers-ingest.ts`) grava 1
 *     `unsub` por POST cujo `status` do registro de engajamento veio
 *     `"unsubscribed"` — chave `identity:postId:unsub`. Multiplica
 *     naturalmente: todo post novo ingerido enquanto o assinante seguir
 *     descadastrado grava outro `unsub` (postId diferente = chave
 *     diferente, `INSERT OR IGNORE` não colide).
 *   - `ingestBeehiivRoster` (`ingestBeehiivRoster`, #7229) grava no máximo
 *     1 `unsub` por TRANSIÇÃO active→exited do roster — chave
 *     `identity:unsub:status:capturaDay`.
 *
 * As duas granularidades são genuinamente diferentes (per-post vs.
 * per-transição) e não têm um campo comum pra colidir sem perder
 * informação de uma das duas — por isso não foram unificadas numa chave
 * única. Quem só precisa saber "este assinante já se descadastrou alguma
 * vez" usa `hasSubscriberEventOfType(db, subscriberId, "unsub")` (EXISTS,
 * nunca duplica); quem precisa CONTAR ocorrências de `unsub` por período
 * (`getCohortEventCounts`) deve ter isso em mente — o número é um TETO de
 * eventos gravados, não uma contagem de descadastros distintos.
 */
export function getSubscriberTimeline(
  db: DatabaseSync,
  subscriberId: number,
): TimelineEvent[] {
  return allRows<TimelineEvent>(db
    .prepare(
      `SELECT id, subscriber_id, platform, type, external_event_id, edicao, url, subtype, ts
       FROM event WHERE subscriber_id = ? ORDER BY ts ASC`,
    ), subscriberId);
}

/**
 * `true` se o assinante tem ao menos 1 evento do tipo dado — leitura
 * EXISTS, nunca conta ocorrências. É o jeito correto de checar "este
 * assinante já se descadastrou alguma vez" sem cair na armadilha de somar
 * linhas de `type = 'unsub'` (ver docstring de `getSubscriberTimeline`
 * acima, #7233 finding 2) ou de qualquer outro eixo que, no futuro, ganhe
 * mais de 1 fonte gravando o mesmo fato com chaves naturais diferentes.
 */
export function hasSubscriberEventOfType(
  db: DatabaseSync,
  subscriberId: number,
  type: EventType,
  platform?: Platform,
): boolean {
  const row = platform
    ? db
        .prepare("SELECT 1 FROM event WHERE subscriber_id = ? AND type = ? AND platform = ? LIMIT 1")
        .get(subscriberId, type, platform)
    : db.prepare("SELECT 1 FROM event WHERE subscriber_id = ? AND type = ? LIMIT 1").get(subscriberId, type);
  return row !== undefined;
}

/** Resolve o subscriber_id de um alias já conhecido — usado pra ir de
 * "e-mail buscado pelo editor" até a timeline (`getSubscriberTimeline`). */
export function findSubscriberIdByAlias(
  db: DatabaseSync,
  platform: Platform,
  externalId: string | null,
  email: string | null,
): number | null {
  const normalizedEmail = email ? email.trim().toLowerCase() : null;
  const row = db
    .prepare(
      "SELECT subscriber_id FROM identity_alias WHERE platform = ? AND external_id IS ? AND email IS ?",
    )
    .get(platform, externalId, normalizedEmail) as
    | { subscriber_id: number }
    | undefined;
  return row ? row.subscriber_id : null;
}

/** Todos os subscriber_id associados a um e-mail, em qualquer plataforma —
 * ponto de entrada mais comum pra busca no painel (editor digita um e-mail,
 * não sabe de antemão em qual plataforma). Depois de
 * `resolveIdentitiesByEmail` (fatia 5, #6589) rodar, retorna no máximo 1 id
 * pra este e-mail exato — mais de 1 só aparece transitoriamente, ANTES da
 * resolução rodar (ex: entre duas ingestões e o próximo `npx tsx
 * scripts/diaria-subscribers-resolve-identity.ts`). */
export function findSubscriberIdsByEmail(
  db: DatabaseSync,
  email: string,
): number[] {
  const normalizedEmail = email.trim().toLowerCase();
  const rows = allRows<{ subscriber_id: number }>(db
    .prepare(
      "SELECT DISTINCT subscriber_id FROM identity_alias WHERE email = ?",
    ), normalizedEmail);
  return rows.map((r) => r.subscriber_id);
}

/** Coorte por plataforma/período — contagem de eventos por tipo, entre
 * `fromTs`/`toTs` (ISO 8601, inclusive), opcionalmente restrita a um `type`. */
export function getCohortEventCounts(
  db: DatabaseSync,
  platform: Platform,
  fromTs: string,
  toTs: string,
  type?: EventType,
): Array<{ type: EventType; count: number }> {
  const rows = type
    ? (allRows<{
        type: EventType;
        count: number;
      }>(db
        .prepare(
          `SELECT type, COUNT(*) AS count FROM event
           WHERE platform = ? AND type = ? AND ts >= ? AND ts <= ?
           GROUP BY type`,
        ), platform, type, fromTs, toTs))
    : (allRows<{
        type: EventType;
        count: number;
      }>(db
        .prepare(
          `SELECT type, COUNT(*) AS count FROM event
           WHERE platform = ? AND ts >= ? AND ts <= ?
           GROUP BY type`,
        ), platform, fromTs, toTs));
  return rows;
}

/**
 * Fração mínima de `subscriber` com linha correspondente em `subscription`
 * abaixo da qual `getStoreCounts` marca a cobertura como BAIXA em vez de
 * deixar `subscriptions: 0` (ou quase) passar como zero legítimo (#7229).
 * Mesmo padrão de `MISSING_STATS_WARN_FRACTION` (`scripts/lib/leitor.ts`) —
 * este guard cobre a contagem BRUTA do store (`getStoreCounts`); o guard
 * companheiro em `leitor-store.ts` (#7198) cobre a LEITURA cross-plataforma
 * de `leitor-v1`, escopo diferente, não duplicado aqui.
 */
export const SUBSCRIPTION_COVERAGE_WARN_FRACTION = 0.5;

/**
 * Fração de `subscribers` (denominador) que tem PRESENÇA em `subscription`
 * — 1 ou mais linhas, contadas por assinante distinto, nunca a contagem
 * bruta de linhas — sempre em [0, 1]. Extraída como função só-cálculo
 * (#7294) porque `subscription` tem `UNIQUE(subscriber_id, platform)`: um
 * assinante presente em 2-3 plataformas contribui com 2-3 LINHAS, então a
 * razão bruta `subscriptions / subscribers` (a fórmula que `getStoreCounts`
 * usava antes) pode passar de 1.0 — e um store onde metade da base não tem
 * NENHUMA linha e a outra metade tem 2-3 cada (multi-plataforma, o caso
 * real do projeto: Beehiiv + Kit + Brevo) reportava `coverage ≈ 1.0`,
 * "saudável", mascarando exatamente o caso que `subscriptions_coverage_low`
 * existe pra pegar (achado ao vivo #7294). `summarizeStoreLeitores`
 * (`leitor-store.ts`) já calculava certo — presença por assinante — desde
 * o #7198; esta função é a mesma fórmula extraída pra fonte única, chamada
 * pelos dois guards da família em vez de cada um reimplementar a divisão.
 *
 * `Math.min(1, …)` é defensivo (achado do review do #7294): `subscription`
 * não tem FK rígida contra `subscriber` (mesmo desenho do resto do store —
 * ver docstring de `event` sobre chave natural sem FK bloqueante), então um
 * `subscriber_id` órfão em `subscription` (dado corrompido, nunca produzido
 * pelo caminho de escrita normal deste módulo hoje) poderia inflar
 * `subscribersWithSubscription` acima de `subscribersTotal` e reabrir — por
 * uma via diferente — exatamente o "passa de 100% e mascara o guard" que
 * esta função existe para fechar.
 */
export function computeSubscriptionCoverage(
  subscribersTotal: number,
  subscribersWithSubscription: number,
): number {
  return subscribersTotal > 0 ? Math.min(1, subscribersWithSubscription / subscribersTotal) : 1;
}

/** Contagem simples de linhas por tabela — usado pelo builder/CLI pra
 * imprimir um summary sem precisar reimplementar SELECT COUNT(*) 4x.
 *
 * `subscriptions_coverage_low` (#7229, fórmula corrigida no #7294): `true`
 * quando a fração de `subscriber` com PRESENÇA em `subscription`
 * (`computeSubscriptionCoverage`, nunca a razão bruta de linhas — ver
 * docstring dela) está abaixo de `SUBSCRIPTION_COVERAGE_WARN_FRACTION` —
 * sinal explícito de que a dimensão `subscription` está pouco populada
 * (nenhum ingest rodou ainda, ou só uma fração das plataformas do store
 * chama `upsertSubscription`), nunca confundível com "zero assinatura
 * real". Sem `subscriber` nenhum (`subscribers === 0`) não há cobertura pra
 * avaliar — fica `false`, não é o caso que este guard existe pra pegar.
 * Emite `console.warn` na mesma passada, mesmo padrão de
 * `summarizeLeitores`. */
export function getStoreCounts(db: DatabaseSync): {
  subscribers: number;
  identity_aliases: number;
  subscriptions: number;
  events: number;
  attributes: number;
  subscriptions_coverage_low: boolean;
} {
  const count = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number })
      .n;
  const subscribers = count("subscriber");
  const subscriptions = count("subscription");
  // Presença por assinante (COUNT DISTINCT subscriber_id), não a contagem
  // bruta de linhas — um assinante multi-plataforma tem 2-3 linhas em
  // `subscription` e não pode contar 2-3x no numerador (#7294).
  const subscribersWithSubscription = (
    db.prepare(`SELECT COUNT(DISTINCT subscriber_id) AS n FROM subscription`).get() as { n: number }
  ).n;
  const coverage = computeSubscriptionCoverage(subscribers, subscribersWithSubscription);
  const subscriptions_coverage_low = subscribers > 0 && coverage < SUBSCRIPTION_COVERAGE_WARN_FRACTION;
  if (subscriptions_coverage_low) {
    console.warn(
      // #7294 review: a % vem de PRESENÇA (subscribersWithSubscription),
      // nunca da contagem bruta de linhas (subscriptions) — as duas divergem
      // justo no caso multi-plataforma que este guard existe pra pegar, e
      // citar a bruta ao lado da % calculada por presença confundiria quem
      // fizer a conta de cabeça.
      `[diaria-subscribers-db] aviso: ${subscribersWithSubscription} de ${subscribers} subscriber(s) têm PRESENÇA ` +
        `em subscription (${(coverage * 100).toFixed(1)}%, ${subscriptions} linha(s) brutas ao todo) — abaixo de ` +
        `${(SUBSCRIPTION_COVERAGE_WARN_FRACTION * 100).toFixed(0)}%. "subscriptions: ${subscriptions}" NÃO significa ` +
        `"sem assinatura real" — significa "dimensão pouco populada" (nenhum ingest de subscription rodou ainda, ` +
        `ou só parte das plataformas do store chama upsertSubscription, #7229). Não usar este número como fato ` +
        `sem checar a cobertura.`,
    );
  }
  return {
    subscribers,
    identity_aliases: count("identity_alias"),
    subscriptions,
    events: count("event"),
    attributes: count("subscriber_attribute"),
    subscriptions_coverage_low,
  };
}

export interface KitActiveSummary {
  /** COUNT(*) de `subscription` com `platform='kit' AND status='active'` —
   *  `status` aqui é o ESTADO CRU do Kit (`sub.state`, gravado por
   *  `ingestKitRoster`), não um booleano derivado. `'active'` é o único
   *  estado que representa membro ativo da base; double opt-in pendente é
   *  `'inactive'` (ver `KIT_EXITED_STATES` em `kit-subscribers-ingest.ts`
   *  pros estados de saída). */
  count: number;
  /** `MAX(updated_at)` dessas linhas — ISO 8601, `null` quando `count === 0`
   *  (nenhuma linha ativa do Kit no store ainda). `upsertSubscription` grava
   *  o `now` do chamador em `updated_at` a cada rodada de ingestão (#7174) —
   *  não é um timestamp de sync dedicado, mas é o sinal mais honesto já
   *  disponível sem introduzir uma tabela nova só para isso (#7916, fatia
   *  1/N: "a contribuição do Kit deixa de ser um null fixo e informa
   *  frescor"). */
  asOf: string | null;
}

/**
 * Conta assinantes Kit ativos no store `subscription` e devolve o frescor
 * (MAX(updated_at) das linhas contadas) junto — nunca um número cego
 * (#7916). Puramente uma leitura — quem chama decide como tratar `db` ainda
 * não disponível (mesmo padrão fail-soft de `getStoreCounts`/
 * `openDiariaSubscribersDbSafe`, quem detecta essa ausência é o CALLER).
 */
export function getKitActiveSummary(db: DatabaseSync): KitActiveSummary {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n, MAX(updated_at) AS asOf
       FROM subscription
       WHERE platform = 'kit' AND status = 'active'`,
    )
    .get() as { n: number; asOf: string | null };
  return { count: row.n, asOf: row.asOf ?? null };
}

export interface CrossPlatformActiveSummary {
  /** `COUNT(DISTINCT subscriber_id)` de `subscription` com `status='active'`
   *  nas `platforms` dadas. Deduplicado POR CONSTRUÇÃO, não por pós-
   *  processamento: `diaria-subscribers-identity-resolve.ts` (#6589) já
   *  reaponta `subscription.subscriber_id` pro `subscriber` canônico
   *  quando resolve 2 aliases (ex: Beehiiv + Kit) como a mesma pessoa —
   *  ver `mergeSubscribers` ali, que faz `UPDATE subscription SET
   *  subscriber_id = ? WHERE subscriber_id = ? AND platform = ?` pro
   *  perdedor da fusão. Por isso um `COUNT(DISTINCT subscriber_id)` simples
   *  já conta 1 pessoa migrada de Beehiiv pra Kit (ou presente ativa nas
   *  duas simultaneamente) como 1, nunca 2 — ao contrário da soma ingênua
   *  `beehiiv.active + kitActive` que `base-ativa` usava antes desta fatia
   *  (#7916, fatia 4/N), que dobra a contagem de qualquer assinante ativo
   *  em 2+ plataformas cobertas. */
  count: number;
  /** `MAX(updated_at)` das linhas contadas — mesmo padrão de
   *  `KitActiveSummary.asOf`/`getSubscriptionAsOf`. `null` quando `count === 0`. */
  asOf: string | null;
}

/**
 * Contagem de assinantes ATIVOS deduplicada CROSS-PLATAFORMA (#7916, fatia
 * 4/N — "deduplicação de base ativa consolidada cross-plataforma").
 *
 * **PISO, nunca exato** — mesma ressalva de `CROSS_PLATFORM_FLOOR_NOTE`
 * (`diaria-subscribers-identity-resolve.ts`, #6589): a fusão de identidade
 * roda como um passo SEPARADO, depois da ingestão — um assinante cuja
 * identidade cross-plataforma ainda não foi resolvida (ex: e-mail
 * diferente em cada plataforma, ou a rodada de resolução ainda não rodou
 * desde a última ingestão) aparece como 2 `subscriber` distintos e conta
 * 2x aqui, do mesmo jeito que contaria na soma ingênua. O que esta função
 * ganha sobre a soma ingênua não é perfeição — é que ela conta 1 vez toda
 * identidade que a resolução JÁ casou, em vez de garantidamente contar 2x
 * mesmo as já casadas.
 *
 * `platforms` default = `PLATFORMS` inteiro (todas as plataformas da
 * diária) — o chamador pode restringir (ex: só Beehiiv+Kit, excluindo
 * Brevo) se quiser replicar o escopo exato do `base-ativa` de antes desta
 * fatia.
 */
export function getCrossPlatformActiveSummary(
  db: DatabaseSync,
  platforms: readonly Platform[] = PLATFORMS,
): CrossPlatformActiveSummary {
  if (platforms.length === 0) return { count: 0, asOf: null };
  const placeholders = platforms.map(() => "?").join(", ");
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT subscriber_id) AS n, MAX(updated_at) AS asOf
       FROM subscription
       WHERE status = 'active' AND platform IN (${placeholders})`,
    )
    .get(...platforms) as { n: number; asOf: string | null };
  return { count: row.n, asOf: row.asOf ?? null };
}

/**
 * `MAX(updated_at)` de `subscription` entre as `platforms` dadas — sinal de
 * frescor honesto pra qualquer leitura CROSS-PLATAFORMA sobre o store
 * (#7515/#7516, achado do fleet review pré-merge de #7967: sem isto,
 * `buildCrossPlatformLeitorResult` usava `generated_at` — o instante em que
 * a QUERY rodou, não em que o DADO foi coletado — como `frescor`, o que
 * neutraliza pra sempre o alarme de frescor dessa métrica: `idadeDias`
 * nunca envelhece porque `frescor` é sempre "agora"). Mesmo padrão de
 * `getKitActiveSummary.asOf` (#7916), generalizado pra N plataformas — não
 * filtra por `status`, ao contrário de `getKitActiveSummary` (aqui o
 * interesse é "quando a ÚLTIMA linha de QUALQUER status foi tocada", não só
 * as ativas). `null` quando nenhuma linha existe pras plataformas dadas.
 */
export function getSubscriptionAsOf(db: DatabaseSync, platforms: readonly Platform[]): string | null {
  if (platforms.length === 0) return null;
  const placeholders = platforms.map(() => "?").join(", ");
  const row = db
    .prepare(`SELECT MAX(updated_at) AS asOf FROM subscription WHERE platform IN (${placeholders})`)
    .get(...platforms) as { asOf: string | null };
  return row.asOf ?? null;
}

// ---------------------------------------------------------------------------
// Leitura — helpers pra fatias 6 (painel Studio, #6590) e 7 (leitor-v1
// cross-plataforma, #6591). Vivem aqui (não em cada consumidor) pela mesma
// razão de `getSubscriberTimeline`/`findSubscriberIdsByEmail` acima: SQL
// centralizado no módulo dono do esquema, reusável por qualquer caller.
// ---------------------------------------------------------------------------

export interface SubscriberAlias {
  platform: Platform;
  external_id: string | null;
  email: string | null;
}

/** Todos os `identity_alias` de 1 subscriber — pra montar a ficha de
 *  identidade na busca por e-mail do painel (#6590) e pra derivar o
 *  conjunto de plataformas em que o subscriber existe (leitor-v1
 *  cross-plataforma, #6591). */
export function getAliasesForSubscriber(
  db: DatabaseSync,
  subscriberId: number,
): SubscriberAlias[] {
  return allRows<SubscriberAlias>(db
    .prepare(
      "SELECT platform, external_id, email FROM identity_alias WHERE subscriber_id = ?",
    ), subscriberId);
}

/** Canal de reativação, não de aquisição: o `entered_at` dele (createdAt na
 *  Brevo) nunca é data de cadastro (#16557). */
export const REACTIVATION_ONLY_PLATFORM = "brevo_diaria";

/** `entered_at` que valem como cadastro, sem o canal de reativação. */
export function acquisitionEnteredAt(subs: ReadonlyArray<{ platform: string; entered_at: string | null }>): string[] {
  return subs
    .filter((s) => s.platform !== REACTIVATION_ONLY_PLATFORM)
    .map((s) => s.entered_at)
    .filter((v): v is string => typeof v === "string");
}

export interface SubscriptionRecord {
  platform: Platform;
  status: string | null;
  entered_at: string | null;
  exited_at: string | null;
  source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_channel: string | null;
  referring_site: string | null;
  origem_cadastro: string | null;
  utm_source: string | null;
  utm_term: string | null;
  utm_content: string | null;
  /** #7179 — ver docstring de `SubscriptionFields.atribuicaoFonte`/
   *  `.reativado`/`.origemSerie` acima. `reativado` vem do SQLite como
   *  `0`/`1`/`null` (sem tipo BOOLEAN nativo) — lido de volta cru, não
   *  convertido aqui (o consumidor decide `=== 1` vs. truthy). */
  atribuicao_fonte: string | null;
  reativado: number | null;
  origem_serie: string | null;
  updated_at: string;
}

/** Todas as `subscription` de 1 subscriber (1 por plataforma, no máximo
 *  `PLATFORMS.length` linhas) — status/datas/origem por plataforma, pra
 *  ficha de identidade do painel e pro status "ativo em qualquer
 *  plataforma coberta" do leitor-v1 cross-plataforma. */
export function getSubscriptionsForSubscriber(
  db: DatabaseSync,
  subscriberId: number,
): SubscriptionRecord[] {
  return allRows<SubscriptionRecord>(db
    .prepare(
      `SELECT platform, status, entered_at, exited_at, source,
              utm_medium, utm_campaign, utm_channel, referring_site, origem_cadastro,
              utm_source, utm_term, utm_content, atribuicao_fonte, reativado,
              origem_serie, updated_at
       FROM subscription WHERE subscriber_id = ?`,
    ), subscriberId);
}

/**
 * Resolução de atribuição CROSS-plataforma pra 1 subscriber (#7207,
 * checklist "precedência e proveniência explícitas") — quando a mesma
 * pessoa tem `subscription` em mais de uma plataforma (ex: entrou pela
 * Beehiiv, foi migrada pro Kit) e as duas trazem `utm_source` divergente,
 * decide qual BUNDLE de campos UTM vale, sem misturar campos de
 * plataformas diferentes na mesma resposta (frankenstein de atribuição).
 *
 * **Precedência fixa, documentada aqui — decisão explícita (#5321,
 * "perguntar é exceção", critério 2 não bate: não há experiência de LEITOR
 * em jogo, é telemetria interna):** `kit` > `beehiiv` > `brevo_diaria`,
 * do mais rico pro mais pobre. Kit expõe `include=["attribution"]` +
 * custom fields de UTM dedicados (`utm_source`/`utm_medium`/... nativos,
 * `kit-subscribers-ingest.ts`); Beehiiv só tem o campo nativo + o custom
 * field `origem_original` reconstruído (`beehiiv-subscribers-ingest.ts`);
 * Brevo não tem UTM real — `source` ali é `brevo_list:{id}`, um PROXY de
 * lista, nunca atribuição de aquisição de verdade. A 1ª plataforma (nessa
 * ordem, só entre as presentes em `subscriptions`) com `utm_source`
 * NÃO-nulo vence — leva TODOS os seus campos UTM juntos, nunca mistura
 * `utm_medium` de uma plataforma com `utm_source` de outra.
 *
 * Pura — não abre `db`, só decide sobre a lista já lida (ex: via
 * `getSubscriptionsForSubscriber`). `platform: null` quando nenhuma
 * `subscription` presente tem `utm_source`.
 */
export interface ResolvedAttribution {
  platform: Platform | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmChannel: string | null;
  utmTerm: string | null;
  utmContent: string | null;
  referringSite: string | null;
  /** Explica a escolha — "vazio" (nenhuma subscription com utm_source) ou
   *  "{platform} (precedência {n}/{total})" pra rastreabilidade. */
  provenance: string;
}

const ATTRIBUTION_PRECEDENCE: readonly Platform[] = ["kit", "beehiiv", "brevo_diaria"];

export function resolveSubscriberAttribution(
  subscriptions: readonly Pick<
    SubscriptionRecord,
    "platform" | "utm_source" | "utm_medium" | "utm_campaign" | "utm_channel" | "utm_term" | "utm_content" | "referring_site"
  >[],
): ResolvedAttribution {
  const byPlatform = new Map(subscriptions.map((s) => [s.platform, s]));
  for (const platform of ATTRIBUTION_PRECEDENCE) {
    const sub = byPlatform.get(platform);
    if (!sub || !sub.utm_source) continue;
    return {
      platform,
      utmSource: sub.utm_source,
      utmMedium: sub.utm_medium ?? null,
      utmCampaign: sub.utm_campaign ?? null,
      utmChannel: sub.utm_channel ?? null,
      utmTerm: sub.utm_term ?? null,
      utmContent: sub.utm_content ?? null,
      referringSite: sub.referring_site ?? null,
      provenance: `${platform} (precedência ${ATTRIBUTION_PRECEDENCE.indexOf(platform) + 1}/${ATTRIBUTION_PRECEDENCE.length})`,
    };
  }
  return {
    platform: null,
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    utmChannel: null,
    utmTerm: null,
    utmContent: null,
    referringSite: null,
    provenance: "vazio (nenhuma subscription com utm_source)",
  };
}

export interface SubscriberAttributeRecord {
  platform: Platform;
  key: string;
  value: string;
  updated_at: string;
}

/** Todos os `subscriber_attribute` de 1 subscriber — apoio_nivel, respostas
 *  de survey, poll_sig, tags, etc., por plataforma (#7202). Mesmo uso da
 *  ficha de identidade do painel que `getAliasesForSubscriber`/
 *  `getSubscriptionsForSubscriber` já servem — nunca inclui linha "ausente":
 *  se um atributo não aparece aqui, a fonte não trouxe valor utilizável pra
 *  ele (ver `coerceAttributeValue`), não "respondeu vazio". */
export function getAttributesForSubscriber(
  db: DatabaseSync,
  subscriberId: number,
): SubscriberAttributeRecord[] {
  return allRows<SubscriberAttributeRecord>(db
    .prepare(
      "SELECT platform, key, value, updated_at FROM subscriber_attribute WHERE subscriber_id = ?",
    ), subscriberId);
}

/**
 * Cobertura de 1 atributo específico `(platform, key)` — quantos dos
 * subscribers COM ALIAS nesta plataforma têm valor gravado pra esta chave,
 * contra o total de subscribers da plataforma. Denominador certo pra
 * perguntas do tipo "quantos % da base Beehiiv declararam Setor X" sem
 * confundir "0 declararam" com "a chave nunca foi ingerida" — mesmo
 * espírito do guard de `subscriptions_coverage_low`, só que por atributo em
 * vez de por dimensão inteira (não faz sentido uma fração global aqui: o
 * conjunto de chaves varia por plataforma e por pessoa, ver comentário da
 * tabela em `SCHEMA`).
 */
export interface AttributeKeyCoverage {
  platform: Platform;
  key: string;
  subscribersOnPlatform: number;
  withAttribute: number;
}

export function getAttributeKeyCoverage(
  db: DatabaseSync,
  platform: Platform,
  key: string,
): AttributeKeyCoverage {
  const subscribersOnPlatform = (
    db
      .prepare("SELECT COUNT(DISTINCT subscriber_id) AS n FROM identity_alias WHERE platform = ?")
      .get(platform) as { n: number }
  ).n;
  const withAttribute = (
    db
      .prepare("SELECT COUNT(*) AS n FROM subscriber_attribute WHERE platform = ? AND key = ?")
      .get(platform, key) as { n: number }
  ).n;
  return { platform, key, subscribersOnPlatform, withAttribute };
}

/**
 * Cobertura de TODAS as chaves já vistas em `subscriber_attribute`, uma
 * linha por `(platform, key)` distinto — consumidor: painel do Studio,
 * seção "Cobertura de atributos" de `assinantes.html` (#7202 finding do
 * review, a função nasceu sem consumidor de produção e este é o plugue).
 * Ordenado por `withAttribute` decrescente (chave mais respondida primeiro)
 * — resposta útil sem o caller precisar reordenar. Lista vazia (store sem
 * nenhum atributo gravado ainda) é resultado válido, não erro.
 */
export function getAllAttributeKeyCoverage(db: DatabaseSync): AttributeKeyCoverage[] {
  const pairs = allRows<{ platform: Platform; key: string }>(db
    .prepare(
      "SELECT DISTINCT platform, key FROM subscriber_attribute ORDER BY platform, key",
    ));
  return pairs
    .map(({ platform, key }) => getAttributeKeyCoverage(db, platform, key))
    .sort((a, b) => b.withAttribute - a.withAttribute);
}

/** Mapa `subscriber_id -> conjunto de plataformas em que tem alias` pro
 *  store INTEIRO — 1 scan de `identity_alias`, reusado tanto pela visão de
 *  coorte/migração do painel (#6590) quanto pelo summary batch de
 *  leitor-v1 cross-plataforma (#6591), que senão repetiriam a mesma
 *  agregação (já feita, de forma privada, dentro de `buildUnmatchedReport`
 *  em `diaria-subscribers-identity-resolve.ts`). */
export function getAllSubscriberPlatforms(
  db: DatabaseSync,
): Map<number, Set<Platform>> {
  const rows = allRows<{ subscriber_id: number; platform: Platform }>(db
    .prepare("SELECT DISTINCT subscriber_id, platform FROM identity_alias"));
  const map = new Map<number, Set<Platform>>();
  for (const r of rows) {
    let set = map.get(r.subscriber_id);
    if (!set) {
      set = new Set();
      map.set(r.subscriber_id, set);
    }
    set.add(r.platform);
  }
  return map;
}

/**
 * Todas as linhas de `subscription` do store, agrupadas por `subscriber_id`
 * — 1 scan (#7916, fatia 2/N). Insumo pra qualquer leitura que precise
 * combinar as `subscription` de um mesmo assinante entre plataformas (ex:
 * `resolveSubscriberAttribution` pra escolher a atribuição, ou a data de
 * cadastro mais antiga entre plataformas) sem 1 query por assinante — mesmo
 * padrão de `getAllSubscriberPlatforms` acima, que já faz o scan
 * equivalente em `identity_alias`. Mapa vazio quando `subscription` não tem
 * nenhuma linha ainda (nenhuma ingestão rodou) — não é erro.
 */
export function getAllSubscriptionsBySubscriber(
  db: DatabaseSync,
): Map<number, SubscriptionRecord[]> {
  const rows = allRows<SubscriptionRecord & { subscriber_id: number }>(db
    .prepare(
      `SELECT subscriber_id, platform, status, entered_at, exited_at, source,
              utm_medium, utm_campaign, utm_channel, referring_site, origem_cadastro,
              utm_source, utm_term, utm_content, atribuicao_fonte, reativado,
              origem_serie, updated_at
       FROM subscription`,
    ));
  const map = new Map<number, SubscriptionRecord[]>();
  for (const { subscriber_id, ...rest } of rows) {
    let list = map.get(subscriber_id);
    if (!list) {
      list = [];
      map.set(subscriber_id, list);
    }
    list.push(rest);
  }
  return map;
}

/**
 * Todas as linhas de `identity_alias` do store, agrupadas por
 * `subscriber_id` — 1 scan (#7916, fatia 5/N), mesmo padrão de
 * `getAllSubscriptionsBySubscriber` acima (que faz o scan equivalente em
 * `subscription`). Insumo pra qualquer leitura que precise dos e-mails de
 * TODOS os subscribers de uma vez sem 1 query por pessoa (ex: casar
 * assinante↔apoiador por e-mail sobre a base inteira) — `getAliasesForSubscriber`
 * já resolve isso pra 1 subscriber por vez (ficha de identidade no painel),
 * mas custaria N queries pra um relatório que cobre toda a base. Mapa vazio
 * quando `identity_alias` não tem nenhuma linha ainda — não é erro.
 */
export function getAllAliasesBySubscriber(
  db: DatabaseSync,
): Map<number, SubscriberAlias[]> {
  const rows = allRows<SubscriberAlias & { subscriber_id: number }>(db
    .prepare("SELECT subscriber_id, platform, external_id, email FROM identity_alias"));
  const map = new Map<number, SubscriberAlias[]>();
  for (const { subscriber_id, ...rest } of rows) {
    let list = map.get(subscriber_id);
    if (!list) {
      list = [];
      map.set(subscriber_id, list);
    }
    list.push(rest);
  }
  return map;
}

/** 1 linha de `event`, sem `subscriber_id` (já é a chave do Map devolvido
 *  por `getAllEventsBySubscriber`). */
export interface SubscriberEventRow {
  platform: Platform;
  type: string;
  edicao: string | null;
  external_event_id: string;
  /** `event.ts` (#8238): opcional no TIPO só pra não obrigar fixtures
   *  antigas a preencher — `getAllEventsBySubscriber` sempre devolve (a
   *  coluna é NOT NULL). Lido pelo corte determinístico por evento e pela
   *  ordem de entrega do K10 (`leitor-store.ts`). */
  ts?: string;
}

/**
 * Todas as linhas de `event` do store (exceto as raras sem `subscriber_id`
 * resolvido), agrupadas por `subscriber_id` — 1 scan (#8292), mesmo padrão
 * de `getAllSubscriptionsBySubscriber`/`getAllAliasesBySubscriber` acima.
 *
 * Existe pra eliminar o N+1 de `buildCacCompatibleSubscribersFromStore`
 * (`leitor-store.ts`): antes desta função, cada subscriber disparava várias
 * queries `SELECT ... FROM event WHERE subscriber_id = ?` (uma por
 * plataforma × tipo de evento) — em 2.018 linhas isso mediu 77s. 1 scan
 * aqui + agrupamento em memória (`computeStoreLeitorInputCanonicalDedupBatched`)
 * substitui todas essas queries por buscas em Map já carregado.
 */
export function getAllEventsBySubscriber(
  db: DatabaseSync,
): Map<number, SubscriberEventRow[]> {
  const rows = allRows<SubscriberEventRow & { subscriber_id: number }>(db
    .prepare(
      `SELECT subscriber_id, platform, type, edicao, external_event_id, ts
       FROM event WHERE subscriber_id IS NOT NULL`,
    ));
  const map = new Map<number, SubscriberEventRow[]>();
  for (const { subscriber_id, ...rest } of rows) {
    let list = map.get(subscriber_id);
    if (!list) {
      list = [];
      map.set(subscriber_id, list);
    }
    list.push(rest);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Eventos do Kit por webhook (#10648) — tabela `kit_webhook_event`
// ---------------------------------------------------------------------------

/** Linha de `kit_webhook_event` como lida pelos consumidores. */
export interface KitWebhookEventRow {
  subscriber_id: number | null;
  kit_subscriber_id: string;
  email: string | null;
  type: string;
  state: string | null;
  url: string | null;
  received_at: string;
  event_key: string;
}

/** Evento vindo do Worker `kit-events` (mesmo formato de
 *  `KitWebhookEventRecord` em `kit-webhook-events-contract.ts`). */
export interface KitWebhookEventInput {
  key: string;
  type: string;
  kit_subscriber_id: string;
  email: string | null;
  state: string | null;
  url: string | null;
  received_at: string;
}

/**
 * Grava 1 evento de webhook do Kit, resolvendo o subscriber pelo id do Kit que
 * o roster já gravou (`identity_alias` com `platform = 'kit'`) — o evento cai
 * na pessoa que a ingestão do Kit já conhece, mesmo com e-mail ausente ou
 * trocado no Kit (#10717). Id desconhecido cai em `ensureSubscriber`. Idempotente pela chave do KV (`INSERT OR
 * IGNORE` sobre `event_key UNIQUE`).
 */
export function recordKitWebhookEvent(
  db: DatabaseSync,
  ev: KitWebhookEventInput,
  now: string = new Date().toISOString(),
): { inserted: boolean; subscriberId: number } {
  // Resolve SEMPRE pelo id do Kit primeiro, com ou sem e-mail no corpo: o id
  // é inequívoco dentro da plataforma, o e-mail não. Sem e-mail, a tripla
  // (kit, id, NULL) nunca casa com o alias do roster; com e-mail trocado no
  // Kit depois da ingestão do roster (#10717), a tripla (kit, id, e-mail novo)
  // também não casa — nos dois casos `ensureSubscriber` criaria uma 2ª pessoa
  // com o mesmo id Kit. Só quando o id ainda não está no store cai no
  // find-or-create de sempre.
  const byKitId = db
    .prepare("SELECT MIN(subscriber_id) AS id FROM identity_alias WHERE platform = 'kit' AND external_id = ?")
    .get(ev.kit_subscriber_id) as { id: number | null } | undefined;
  const subscriberId =
    byKitId?.id != null ? byKitId.id : ensureSubscriber(db, "kit", ev.kit_subscriber_id, ev.email, now);
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO kit_webhook_event
         (subscriber_id, kit_subscriber_id, email, type, state, url, received_at, event_key, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      subscriberId,
      ev.kit_subscriber_id,
      ev.email && !forgetStateOf(db).guard.isForgotten(ev.email) ? ev.email.trim().toLowerCase() : null,
      ev.type,
      ev.state,
      ev.url == null ? null : withoutForgotten(db, ev.url),
      ev.received_at,
      ev.key,
      now,
    );
  return { inserted: Number(result.changes) > 0, subscriberId };
}

/** O evento já está no store pela própria chave do KV? */
export function hasKitWebhookEventKey(db: DatabaseSync, key: string): boolean {
  return db.prepare("SELECT 1 FROM kit_webhook_event WHERE event_key = ?").get(key) !== undefined;
}

/**
 * Já existe no store OUTRO evento (chave diferente) do mesmo assinante Kit,
 * mesmo tipo e mesma URL a no máximo `windowMs` de `ev.received_at`, em
 * qualquer direção? É o critério de "retry do mesmo webhook" (#10722) — ver
 * `KIT_WEBHOOK_RETRY_DEDUPE_MS` em `kit-webhook-events-ingest.ts`. Janela
 * simétrica: se a listagem eventualmente consistente do KV entregar a
 * tentativa posterior numa ingestão e a anterior só na seguinte, a segunda a
 * chegar ainda casa com a primeira.
 *
 * Evento de OUTRO tipo do mesmo assinante entre os dois desfaz o casamento
 * (#10747): `activate` → `unsubscribe` → `activate` em 20 min são 3 fatos, não
 * um retry — o 2º `activate` é uma reativação real. O intervalo é aberto nas
 * pontas e conta tanto o que já está no store quanto `pending` (o resto do
 * lote sendo ingerido), porque a listagem do KV pode entregar o `unsubscribe`
 * do meio só depois de um dos `activate`.
 */
export function hasKitWebhookEventNear(
  db: DatabaseSync,
  ev: Pick<KitWebhookEventInput, "key" | "type" | "kit_subscriber_id" | "url" | "received_at">,
  windowMs: number,
  pending: readonly Pick<KitWebhookEventInput, "type" | "kit_subscriber_id" | "received_at">[] = [],
): boolean {
  const t = Date.parse(ev.received_at);
  if (Number.isNaN(t)) return false;
  const from = new Date(t - windowMs).toISOString();
  const to = new Date(t + windowMs).toISOString();
  const matches = allRows<{
    ts: string;
  }>(db
    .prepare(
      `SELECT m.received_at AS ts FROM kit_webhook_event m
       WHERE m.received_at >= ? AND m.received_at <= ?
         AND m.kit_subscriber_id = ? AND m.type = ? AND m.url IS ? AND m.event_key <> ?
         AND NOT EXISTS (
           SELECT 1 FROM kit_webhook_event o
           WHERE o.kit_subscriber_id = m.kit_subscriber_id AND o.type <> m.type
             AND o.received_at > min(m.received_at, ?) AND o.received_at < max(m.received_at, ?)
         )`,
    ), from, to, ev.kit_subscriber_id, ev.type, ev.url, ev.key, ev.received_at, ev.received_at);
  if (matches.length === 0) return false;
  const others = pending.filter((p) => p.kit_subscriber_id === ev.kit_subscriber_id && p.type !== ev.type);
  return matches.some(({ ts }) => {
    const lo = ts < ev.received_at ? ts : ev.received_at;
    const hi = ts < ev.received_at ? ev.received_at : ts;
    return !others.some((o) => o.received_at > lo && o.received_at < hi);
  });
}

/** Linha do tempo de webhooks do Kit de 1 assinante, em ordem cronológica. */
export function getKitWebhookEventsForSubscriber(
  db: DatabaseSync,
  subscriberId: number,
): KitWebhookEventRow[] {
  return allRows<KitWebhookEventRow>(db
    .prepare(
      `SELECT subscriber_id, kit_subscriber_id, email, type, state, url, received_at, event_key
       FROM kit_webhook_event WHERE subscriber_id = ? ORDER BY received_at ASC, event_key ASC`,
    ), subscriberId);
}

/** `received_at` mais recente já ingerido (null com a tabela vazia) — ponto
 *  de partida incremental da próxima leitura do Worker. */
export function getLatestKitWebhookEventReceivedAt(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT MAX(received_at) AS ts FROM kit_webhook_event").get() as
    | { ts: string | null }
    | undefined;
  return row?.ts ?? null;
}
