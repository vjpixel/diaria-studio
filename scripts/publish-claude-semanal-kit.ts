#!/usr/bin/env node
/**
 * scripts/publish-claude-semanal-kit.ts (#14329)
 *
 * Envio do e-mail semanal "Claude na semana" pelo Kit, à audiência da tag
 * `platform.config.json` → `kit_claude_semanal.audience_tag` (Conselho e
 * Núcleo, #14544). Lê o rascunho do writer (`data/claude-semanal/{AAMMDD}/_internal/02-draft.json`),
 * renderiza com `lib/claude-semanal.ts` e cria o broadcast AGENDADO para o
 * horário configurado (default domingo 18:00 BRT). Em `/diaria-claude-semanal`,
 * o dry-run e o `--check-audience` rodam no Passo 5 (prévia) e o `--send` só no
 * Passo 7, depois da aprovação do editor no gate do Passo 6.
 *
 * Modos:
 *   - sem flag: dry-run — valida, grava a prévia (HTML + texto) e NÃO chama o Kit;
 *   - `--check-audience`: dry-run + leitura (só GET) da tag no Kit, para o gate
 *     mostrar a contagem real de destinatários;
 *   - `--send`: cria o broadcast agendado (`--force` passa por cima do registro;
 *     sobre um `sent`, só depois de ler no Kit que o broadcast anterior não está
 *     agendado nem em envio, #14444);
 *   - `--mark-sent --broadcast-id N`: regulariza uma tentativa interrompida
 *     (`pending`/`cancel-failed`) cujo broadcast saiu: só GET no Kit (tag e
 *     broadcast), confere filtro, `public: false`, `send_at`/status (#17616) e a descrição da semana,
 *     e grava o `sent` sem nenhum POST.
 *
 * Guards (mesmos do canal da Stack, `publish-circle-stack-email-kit.ts`):
 *   - tag configurada, existente e não-vazia (`resolveVerifiedAudience`) —
 *     filtro não resolvido no Kit é a BASE INTEIRA (#6126);
 *   - `public: false` sempre: o e-mail é recompensa de apoio na fase de teste e
 *     `public_url` o publicaria no Kit;
 *   - releitura do broadcast com três confirmações: filtro igual ao enviado
 *     (#6582), broadcast agendado e `public` não verdadeiro. Sem as três, apaga e
 *     confere a exclusão (404);
 *   - rascunho com problema (fonte não oficial, item já enviado em outra
 *     semana, cópia com seta/markdown/URL, teto de caracteres) não sai;
 *   - VOLUME fora de `min_items`..`max_items` (config) é AVISO, nunca bloqueio:
 *     a semana não é pulada e a aprovação do gate é o consentimento. O volume
 *     vai na saída e no registro `sent`;
 *   - lock `wx` por semana; registro gravado como `pending` (com os itens)
 *     ANTES do POST. Registro que não seja `sent` (inclusive ilegível, ou `sent`
 *     sem `broadcastId`) é ambíguo: recusa até alguém conferir o Kit e passar
 *     `--force` (ou `--mark-sent`, se o broadcast saiu).
 *
 * Todo registro guarda os itens — `sent`, `pending` e `cancel-failed` (e, num
 * `--force` por cima de outro `sent`, os itens anteriores em `previousItems`):
 * é deles que o dedup entre semanas lê (`lib/claude-semanal-store.ts`), os de
 * `pending`/`cancel-failed` como possivelmente enviados. Cada item leva a data
 * e o título da fonte do candidato de mesma URL, para as chaves de dedup que
 * não dependem da URL exata (`claudeSemanalDedupKeys`).
 *
 * Exit codes: 0 ok/já enviado · 1 incidente (um broadcast PODE existir) ou erro · 2 guard (nada criado) ·
 *   3 cancelado com exclusão conferida (nada saiu, pode rodar de novo).
 *
 * Uso:
 *   npx tsx scripts/publish-claude-semanal-kit.ts --week 261129                     # dry-run
 *   npx tsx scripts/publish-claude-semanal-kit.ts --week 261129 --check-audience
 *   npx tsx scripts/publish-claude-semanal-kit.ts --week 261129 --send [--force]
 *   npx tsx scripts/publish-claude-semanal-kit.ts --week 261129 --mark-sent --broadcast-id 123456
 *   (opcional: --data-root <dir>)
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { getStringArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { resolveKitConfig, type KitConfig } from "./lib/kit-config.ts";
import {
  buildTagFilter,
  assertNoCorruptedText,
  createBroadcast,
  deleteBroadcast,
  findTagIdByName,
  listSubscriberTags,
  listTagSubscribersPage,
  type CreateBroadcastInput,
} from "./lib/kit-broadcasts.ts";
import { getBroadcast, KitApiError, listAllBroadcasts } from "./lib/kit-client.ts";
import { checkKitScheduled } from "./lib/kit-scheduled-reread.ts";
import { findKitBroadcastsByDescription } from "./lib/kit-create-reconcile.ts"; // #16449
import { resolveVerifiedAudience, type ResolvedAudience } from "./lib/shared/kit-apoio-tag.ts";
import {
  CLAUDE_SEMANAL_CONFIG_KEY,
  CLAUDE_SEMANAL_TAG_SYNC_COMMAND,
  ClaudeSemanalGuardError,
  ClaudeSemanalIncidentError,
  claudeSemanalDraftProblems,
  accumulatedSentItems,
  draftItems,
  evaluateClaudeSemanalVolume,
  parseClaudeSemanalDraft,
  renderClaudeSemanalEmail,
  resolveClaudeSemanalSendAt,
  resolveClaudeSemanalWeek,
  candidateInfoIndex,
  candidateSourceTextIndex,
  normalizeClaudeSemanalUrl,
  resolveClaudeSemanalTagName,
  resolveClaudeSemanalAudienceCount,
  type ClaudeSemanalAudienceCount,
  type ClaudeSemanalAudienceCountResolution,
  type ClaudeSemanalSentItem,
  type ClaudeSemanalVolume,
  type RenderedClaudeSemanalEmail,
} from "./lib/claude-semanal.ts";
import {
  claudeSemanalPaths,
  loadClaudeSemanalConfig,
  loadClaudeSemanalSent,
  logClaudeSemanalDedupGaps,
  readClaudeSemanalCandidates,
  type ClaudeSemanalPaths,
} from "./lib/claude-semanal-store.ts";
import { formatStackEmailBrt as formatBrt } from "./lib/circle-stack-email-render.ts";
import { withApoioPrefFooter } from "./lib/apoio-preferencias-store.ts"; // #14537
import { KIT_CLAUDE_SEMANAL_DESCRIPTION_PREFIX } from "./lib/shared/kit-extra-send.ts"; // #15079
import {
  verifyAudienceFilter,
  type AudienceVerification,
} from "./lib/shared/kit-audience-verification.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[publish-claude-semanal-kit]";
const REREAD_RETRY_MS = 2_000;

export interface ClaudeSemanalSent {
  status: "sent";
  week: string;
  broadcastId: number;
  subject: string;
  sendAt: string;
  late: boolean;
  audienceTag: string;
  audienceTagId: number;
  /** Contagem conferida por assinante quando possível (#14856); ver `audienceCountSource`. */
  audienceMemberCount: number;
  /** De onde veio `audienceMemberCount` (#14856). Ausente em registros anteriores. */
  audienceCountSource?: ClaudeSemanalAudienceCountResolution["source"];
  /** Contagem da listagem agregada do Kit, só quando diverge da conferida (#14856). */
  audienceListedCount?: number;
  /** Só a audiência CONFIRMADA chega a `sent`; os outros casos cancelam antes. */
  audienceVerification: { status: "confirmed" };
  /** Volume do rascunho aprovado (fora de min..max é aviso, não bloqueio). */
  volume: ClaudeSemanalVolumeRecord;
  items: ClaudeSemanalSentItem[];
  /** Itens de um envio anterior da mesma semana sobrescrito por `--force` (continuam no dedup). */
  previousItems?: ClaudeSemanalSentItem[];
  /** Gravado por `--mark-sent` (broadcast conferido por GET, sem POST desta execução). */
  markedSent?: true;
  createdAt: string;
}

export type ClaudeSemanalVolumeRecord =
  | { kind: "ok"; count: number }
  | { kind: "abaixo"; count: number; faltam: number }
  | { kind: "acima"; count: number; sobram: number };

function toVolumeRecord(v: ClaudeSemanalVolume): ClaudeSemanalVolumeRecord {
  if (v.kind === "abaixo") return { kind: "abaixo", count: v.count, faltam: v.faltam };
  if (v.kind === "acima") return { kind: "acima", count: v.count, sobram: v.sobram };
  return { kind: "ok", count: v.count };
}

// `items` no pending/cancel-failed: um envio que saiu sem confirmação não pode
// ter os itens reenviados na semana seguinte (o dedup os conta como
// possivelmente enviados). Review do #14353.
type ClaudeSemanalRecord =
  | ClaudeSemanalSent
  | { status: "pending"; week: string; attemptedAt: string; items: ClaudeSemanalSentItem[]; previous?: string }
  | {
      status: "cancel-failed";
      week: string;
      broadcastId: number;
      sendAt: string;
      reason: string;
      at: string;
      items: ClaudeSemanalSentItem[];
      previous?: string;
    };

type RecordRead =
  | { kind: "none" }
  | { kind: "sent"; record: ClaudeSemanalSent }
  | { kind: "ambiguous"; reason: string; status?: "pending" | "cancel-failed"; broadcastId?: number };

/** Arquivo existente mas ilegível NUNCA vira "nunca enviado": o efeito do erro seria mandar duas vezes. */
export function readClaudeSemanalRecord(path: string): RecordRead {
  if (!existsSync(path)) return { kind: "none" };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { kind: "ambiguous", reason: `${path} existe mas está ilegível (${(e as Error).message})` };
  }
  if (parsed?.status === "sent") {
    if (typeof parsed.broadcastId === "number" && typeof parsed.sendAt === "string") {
      return { kind: "sent", record: parsed as unknown as ClaudeSemanalSent };
    }
    // `sent` sem broadcastId/sendAt não prova envio nenhum: ambíguo, nunca "nada a fazer".
    return { kind: "ambiguous", reason: `${path} diz "sent" mas não traz broadcastId/sendAt válidos` };
  }
  if (parsed?.status === "pending") {
    return {
      kind: "ambiguous",
      status: "pending",
      reason: `uma tentativa anterior (${String(parsed.attemptedAt)}) parou entre o pedido ao Kit e a confirmação — o broadcast pode ter sido criado`,
    };
  }
  if (parsed?.status === "cancel-failed") {
    return {
      kind: "ambiguous",
      status: "cancel-failed",
      ...(typeof parsed.broadcastId === "number" ? { broadcastId: parsed.broadcastId } : {}),
      reason: `o broadcast ${String(parsed.broadcastId)} teve a audiência não confirmada e o cancelamento automático falhou`,
    };
  }
  return { kind: "ambiguous", reason: `${path} existe mas não é um registro reconhecível` };
}

/** Pura: nome interno do broadcast no painel do Kit (único por semana, serve pra achar órfão). */
export function buildClaudeSemanalDescription(week: string): string {
  return `${KIT_CLAUDE_SEMANAL_DESCRIPTION_PREFIX}${week}`;
}

/**
 * Pura: payload de `POST /v4/broadcasts`. Exige `ResolvedAudience` (só
 * `resolveVerifiedAudience` produz uma), nunca um id cru. `public: false`
 * sempre.
 *
 * @pure
 */
export function buildClaudeSemanalBroadcastInput(
  email: RenderedClaudeSemanalEmail,
  week: string,
  audience: ResolvedAudience,
  sendAt: string,
): CreateBroadcastInput {
  return {
    subject: email.subject,
    content: email.html,
    preview_text: email.previewText,
    description: buildClaudeSemanalDescription(week),
    send_at: sendAt,
    subscriber_filter: buildTagFilter(audience.tagId),
    public: false,
  };
}

/**
 * Pura: confere a releitura — filtro igual ao enviado, agendado para o
 * horário pedido (`checkKitScheduled`, #17592) E não público. O Kit já foi visto zerando `send_at` em silêncio (`kit-client.ts`).
 *
 * @pure
 */
export function verifyClaudeSemanalReread(
  reread: { subscriber_filter?: unknown; status?: string; send_at?: string | null; public?: unknown },
  expectedTagId: number,
  expectedSendAt: string,
): AudienceVerification & { warning?: string } {
  const filter = verifyAudienceFilter(reread.subscriber_filter, buildTagFilter(expectedTagId));
  if (filter.verified !== true) return filter;
  const schedule = checkKitScheduled(reread, expectedSendAt);
  if (!schedule.ok) {
    return { verified: null, reason: `a releitura não mostra o broadcast agendado: ${schedule.reason}.` };
  }
  if (reread.public === true) {
    return { verified: false, reason: "a releitura mostra o broadcast PÚBLICO (public: true) — o pedido foi public: false." };
  }
  return schedule.warning ? { verified: true, warning: schedule.warning } : { verified: true };
}

export interface ClaudeSemanalDeps {
  writeFile: (path: string, contents: string) => void;
  removeFile: (path: string) => void;
  acquireLock: (path: string) => () => void;
  findTagId: (name: string, config?: KitConfig) => Promise<number | null>;
  /**
   * Membros da tag. Default: listagem agregada conferida pelo GET singular de
   * cada assinante (#14856). Um `number` cru é tratado como listagem agregada.
   */
  countTagMembers: (tagId: number, config?: KitConfig) => Promise<number | ClaudeSemanalAudienceCount>;
  createBroadcast: (input: CreateBroadcastInput, config?: KitConfig) => Promise<{ id: number }>;
  /** #16427: todos os broadcasts da conta, para o `--force` sobre registro sem confirmação. */
  listBroadcasts: (config?: KitConfig) => Promise<{
    broadcasts: Array<{ id: number; description?: string | null; status?: string }>;
    truncated: boolean;
  }>;
  getBroadcast: (
    id: number,
    config?: KitConfig,
  ) => Promise<{
    subscriber_filter?: unknown;
    status?: string;
    send_at?: string | null;
    public?: unknown;
    description?: unknown;
    subject?: unknown;
  }>;
  deleteBroadcast: (id: number, config?: KitConfig) => Promise<void>;
  resolveKitConfig: () => ReturnType<typeof resolveKitConfig>;
  sleep: (ms: number) => Promise<void>;
}

function acquireExclusiveLock(lockPath: string): () => void {
  mkdirSync(dirname(lockPath), { recursive: true });
  let fd: number;
  try {
    fd = openSync(lockPath, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    throw new ClaudeSemanalIncidentError(
      `outro envio do Claude na semana está em andamento ou morreu no meio (lock ${lockPath}). Se nenhum está ` +
        "rodando, confira Broadcasts no Kit (um broadcast desta semana pode ter sido criado) e só então apague o arquivo.",
    );
  }
  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  } finally {
    closeSync(fd);
  }
  return () => rmSync(lockPath, { force: true });
}

/** Acima disto a conferência por assinante não roda (custo de GETs): a contagem fica a agregada, rotulada. */
export const CLAUDE_SEMANAL_AUDIENCE_CONFIRM_MAX = 200;

/**
 * I/O (#14856): lista a tag pela rota agregada e confere cada membro pelo GET
 * singular `/subscribers/{id}/tags`. A listagem agregada segue mostrando por
 * horas quem o sync acabou de remover; o GET singular não tem esse atraso
 * (`kit-apoio-tag-sync.ts`). Limite conhecido: quem o sync acabou de ADICIONAR
 * e a listagem ainda não mostra não entra na conta (fica para menos, nunca
 * para mais).
 */
export async function countConfirmedTagMembers(tagId: number, config?: KitConfig): Promise<ClaudeSemanalAudienceCount> {
  const members: { id: number; email: string }[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await listTagSubscribersPage(tagId, { perPage: 500, after, config });
    for (const s of page.subscribers) members.push({ id: s.id, email: s.email_address });
    if (!page.pagination.has_next_page || !page.pagination.end_cursor) break;
    after = page.pagination.end_cursor;
  }
  if (members.length > CLAUDE_SEMANAL_AUDIENCE_CONFIRM_MAX) {
    return {
      listed: members.length,
      confirmed: null,
      unverifiedReason: `${members.length} membros, acima do teto de ${CLAUDE_SEMANAL_AUDIENCE_CONFIRM_MAX} para conferir um a um`,
    };
  }
  let confirmed = 0;
  const notConfirmed: string[] = [];
  for (const m of members) {
    let tags: { id: number }[];
    try {
      tags = await listSubscriberTags(m.id, config);
    } catch (e) {
      return { listed: members.length, confirmed: null, unverifiedReason: `GET singular falhou em ${m.email}: ${(e as Error).message}` };
    }
    if (tags.some((t) => t.id === tagId)) confirmed++;
    else notConfirmed.push(m.email);
  }
  return { listed: members.length, confirmed, ...(notConfirmed.length > 0 ? { notConfirmed } : {}) };
}

/** Campos de contagem do registro `sent` (#14856). */
function audienceCountFields(c: ClaudeSemanalAudienceCountResolution): Pick<ClaudeSemanalSent, "audienceMemberCount" | "audienceCountSource" | "audienceListedCount"> {
  return {
    audienceMemberCount: c.count,
    audienceCountSource: c.source,
    ...(c.divergent ? { audienceListedCount: c.listed } : {}),
  };
}

const defaultDeps: ClaudeSemanalDeps = {
  writeFile: (p, c) => writeFileAtomic(p, c),
  removeFile: (p) => rmSync(p, { force: true }),
  acquireLock: acquireExclusiveLock,
  findTagId: findTagIdByName,
  countTagMembers: countConfirmedTagMembers,
  createBroadcast,
  listBroadcasts: (config) => listAllBroadcasts({ config }),
  getBroadcast,
  deleteBroadcast,
  resolveKitConfig,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export interface ClaudeSemanalRunOptions {
  rootDir: string;
  dataRoot: string;
  week: string;
  mode:
    | { kind: "dry-run"; checkAudience: boolean }
    | { kind: "send"; force: boolean }
    /** Registra como `sent` um broadcast que JÁ existe (conferido por GET), sem nenhum POST. */
    | { kind: "mark-sent"; broadcastId: number };
  log: (msg: string) => void;
  now?: () => Date;
  deps?: Partial<ClaudeSemanalDeps>;
}

export type ClaudeSemanalResult =
  | {
      kind: "dry-run";
      previewHtmlPath: string;
      previewTextPath: string;
      subject: string;
      itemCount: number;
      sendAt: string;
      late: boolean;
      audienceTag: string;
      /** Só com `--check-audience`: membros da tag lidos no Kit (conferidos por assinante, #14856). */
      audienceMemberCount?: number;
      /** Só com `--check-audience` (#14856): de onde veio a contagem. */
      audienceCountSource?: ClaudeSemanalAudienceCountResolution["source"];
      /** Só quando a listagem agregada diverge da conferida (#14856). */
      audienceListedCount?: number;
      /** Aviso de contagem para o gate (divergência ou contagem não conferida), #14856. */
      audienceCountNote?: string;
      /** Aviso, nunca bloqueio. */
      volume: ClaudeSemanalVolumeRecord;
      problems: string[];
    }
  | { kind: "enviado"; record: ClaudeSemanalSent }
  | { kind: "ja-enviado"; record: ClaudeSemanalSent }
  | { kind: "marcado-enviado"; record: ClaudeSemanalSent };

async function resolveAudience(
  rawTag: unknown,
  niveis: Parameters<typeof resolveVerifiedAudience>[4],
  deps: ClaudeSemanalDeps,
  kitConfig: KitConfig,
): Promise<{ audience: ResolvedAudience; count: ClaudeSemanalAudienceCountResolution }> {
  let r: Awaited<ReturnType<typeof resolveVerifiedAudience>>;
  let count: ClaudeSemanalAudienceCountResolution | null = null;
  try {
    r = await resolveVerifiedAudience(
      rawTag,
      `${CLAUDE_SEMANAL_CONFIG_KEY}.audience_tag`,
      CLAUDE_SEMANAL_TAG_SYNC_COMMAND,
      async (name) => {
        const tagId = await deps.findTagId(name, kitConfig);
        if (tagId === null) return { tagId, memberCount: 0 };
        // #14856: a contagem conferida por assinante, não a listagem agregada defasada.
        count = resolveClaudeSemanalAudienceCount(await deps.countTagMembers(tagId, kitConfig));
        return { tagId, memberCount: count.count };
      },
      niveis,
    );
  } catch (e) {
    throw new ClaudeSemanalGuardError(`não foi possível conferir a audiência no Kit (${(e as Error).message}).`);
  }
  if (!r.ok) throw new ClaudeSemanalGuardError(r.reason);
  if (count === null) throw new ClaudeSemanalGuardError("contagem da audiência não lida (tag resolvida sem contagem).");
  return { audience: r.audience, count };
}

/**
 * Devolve o resultado; lança `ClaudeSemanalGuardError` (nada criado nesta
 * execução) ou `ClaudeSemanalIncidentError` (um broadcast pode existir no Kit).
 */
export async function runClaudeSemanal(options: ClaudeSemanalRunOptions): Promise<ClaudeSemanalResult> {
  const { rootDir, dataRoot, mode, log } = options;
  const deps: ClaudeSemanalDeps = { ...defaultDeps, ...options.deps };
  const now = options.now ?? (() => new Date());

  const { config, raw } = loadClaudeSemanalConfig(rootDir);
  const week = resolveClaudeSemanalWeek(options.week, config.sendWeekday);
  const paths = claudeSemanalPaths(dataRoot, week.week);

  if (mode.kind === "send" && !mode.force) {
    const prior = readClaudeSemanalRecord(paths.publishedPath);
    if (prior.kind === "sent") {
      log(`semana ${week.week} já enviada (broadcast ${prior.record.broadcastId}, ${formatBrt(prior.record.sendAt)}) — nada a fazer.`);
      return { kind: "ja-enviado", record: prior.record };
    }
  }

  if (!existsSync(paths.draftPath)) {
    throw new ClaudeSemanalGuardError(`rascunho da semana ${week.week} não existe (${paths.draftPath}) — rode /diaria-claude-semanal antes.`);
  }
  let draftRaw: unknown;
  try {
    draftRaw = JSON.parse(readFileSync(paths.draftPath, "utf8"));
  } catch (e) {
    throw new ClaudeSemanalGuardError(`${paths.draftPath} não é JSON válido: ${(e as Error).message}`);
  }
  const draft = parseClaudeSemanalDraft(draftRaw, week.week);
  const dedup = loadClaudeSemanalSent(dataRoot, week.week);
  logClaudeSemanalDedupGaps(dedup, log);
  // Data e título da fonte vêm dos candidatos da semana: alimentam as chaves de
  // dedup que não dependem da URL exata, aqui e no registro (#14353).
  const candidates = readClaudeSemanalCandidates(dataRoot, week.week, log);
  const candidateInfo = candidateInfoIndex(candidates);
  // #14538: título e resumo de cada candidato, contra os quais o selo de plano gratuito é conferido.
  const candidateSources = candidateSourceTextIndex(candidates);
  const problems = claudeSemanalDraftProblems(draft, { sent: dedup.sent, candidateInfo, candidateSources });
  const items: ClaudeSemanalSentItem[] = draftItems(draft).map(({ url, title, section }) => ({
    url,
    title,
    section,
    ...candidateInfo.get(normalizeClaudeSemanalUrl(url)),
  }));
  const volume = evaluateClaudeSemanalVolume(draftItems(draft).length, config.minItems, config.maxItems);
  if (volume.kind !== "ok") log(`AVISO de volume (não bloqueia, a semana não é pulada): ${volume.instrucao}`);
  const rendered = renderClaudeSemanalEmail(draft, week, { previewText: config.previewText, footerNote: config.footerNote });
  // #14537: link da central de preferências no rodapé (só com o piloto ligado).
  let email: typeof rendered;
  try {
    email = { ...rendered, html: withApoioPrefFooter(rootDir, rendered.html, log) };
  } catch (e) {
    throw new ClaudeSemanalGuardError((e as Error).message);
  }
  const { sendAt, late } = resolveClaudeSemanalSendAt(week.week, config.sendTimeBrt, now());

  if (mode.kind === "dry-run") {
    deps.writeFile(paths.previewHtmlPath, email.html);
    deps.writeFile(paths.previewTextPath, email.text);
    let audienceCount: ClaudeSemanalAudienceCountResolution | undefined;
    if (mode.checkAudience) {
      const kit = deps.resolveKitConfig();
      if (!kit.ok) throw new ClaudeSemanalGuardError(kit.reason);
      const { audience, count } = await resolveAudience(raw.audience_tag, config.audienceNiveis, deps, kit.config);
      audienceCount = count;
      log(`[DRY RUN] audiência: tag "${audience.tagName}" id=${audience.tagId}, ${audience.memberCount} membro(s) (${count.source}).`);
      if (count.note) log(`[DRY RUN] AVISO de audiência: ${count.note}`);
    }
    log(`[DRY RUN] assunto: ${email.subject}`);
    log(`[DRY RUN] ${draftItems(draft).length} item(ns) · prévia em ${paths.previewHtmlPath}`);
    log(
      `[DRY RUN] broadcast que SERIA criado: tag "${config.audienceTag}", envio ${formatBrt(sendAt)}${late ? " (horário configurado já passou: agendado para daqui a pouco)" : ""}, public: false.`,
    );
    for (const p of problems) log(`[DRY RUN] o envio seria RECUSADO: ${p}`);
    return {
      kind: "dry-run",
      previewHtmlPath: paths.previewHtmlPath,
      previewTextPath: paths.previewTextPath,
      subject: email.subject,
      itemCount: draftItems(draft).length,
      sendAt,
      late,
      audienceTag: config.audienceTag,
      ...(audienceCount
        ? {
            audienceMemberCount: audienceCount.count,
            audienceCountSource: audienceCount.source,
            ...(audienceCount.divergent ? { audienceListedCount: audienceCount.listed } : {}),
            ...(audienceCount.note ? { audienceCountNote: audienceCount.note } : {}),
          }
        : {}),
      volume: toVolumeRecord(volume),
      problems,
    };
  }

  if (mode.kind === "mark-sent") {
    const release = deps.acquireLock(paths.lockPath);
    try {
      return await markSent({
        paths,
        week: week.week,
        broadcastId: mode.broadcastId,
        draftItems: items,
        draftSubject: email.subject,
        volume: toVolumeRecord(volume),
        rawTag: raw.audience_tag,
        niveis: config.audienceNiveis,
        deps,
        log,
        now,
      });
    } finally {
      release();
    }
  }

  if (problems.length > 0) {
    throw new ClaudeSemanalGuardError(
      `rascunho da semana ${week.week} não pode sair:\n` + problems.map((p) => `  - ${p}`).join("\n"),
    );
  }

  const release = deps.acquireLock(paths.lockPath);
  try {
    return await sendLocked({
      paths,
      week: week.week,
      email,
      items,
      rawTag: raw.audience_tag,
      niveis: config.audienceNiveis,
      sendAt,
      late,
      volume: toVolumeRecord(volume),
      force: mode.force,
      deps,
      log,
      now,
    });
  } finally {
    release();
  }
}

interface SendArgs {
  paths: ClaudeSemanalPaths;
  week: string;
  email: RenderedClaudeSemanalEmail;
  items: ClaudeSemanalSentItem[];
  rawTag: unknown;
  niveis: Parameters<typeof resolveVerifiedAudience>[4];
  sendAt: string;
  late: boolean;
  volume: ClaudeSemanalVolumeRecord;
  force: boolean;
  deps: ClaudeSemanalDeps;
  log: (m: string) => void;
  now: () => Date;
}

async function sendLocked(a: SendArgs): Promise<ClaudeSemanalResult> {
  const { paths, week, deps, log, now } = a;
  const prior = readClaudeSemanalRecord(paths.publishedPath);
  if (prior.kind === "sent" && !a.force) {
    log(`semana ${week} já enviada (broadcast ${prior.record.broadcastId}) — nada a fazer.`);
    return { kind: "ja-enviado", record: prior.record };
  }
  if (prior.kind === "ambiguous" && !a.force) {
    throw new ClaudeSemanalIncidentError(
      `estado ambíguo do e-mail da semana ${week}: ${prior.reason}. Confira no Kit (Broadcasts → Scheduled e Sent, ` +
        `descrição "${buildClaudeSemanalDescription(week)}") e só então rode com --force (que cria um broadcast NOVO: ` +
        "se o anterior saiu, a audiência recebe duas vezes).",
    );
  }
  const kitConfigResult = deps.resolveKitConfig();
  if (!kitConfigResult.ok) throw new ClaudeSemanalGuardError(kitConfigResult.reason);
  const kitConfig = kitConfigResult.config;

  // --force sobre um `sent` (#14444): o broadcast anterior ainda agendado sairia
  // junto com o novo, e a audiência receberia dois e-mails. Confere no Kit antes
  // de qualquer escrita; só segue se ele já saiu, foi apagado ou não está agendado.
  if (prior.kind === "sent") await assertPriorSentWontSend(prior.record.broadcastId, week, deps, kitConfig, log);
  if (prior.kind === "ambiguous") await assertAmbiguousPriorWontSend(prior.broadcastId, week, deps, kitConfig, log);

  if (prior.kind !== "none") log(`AVISO: --force passando por cima do registro anterior (${prior.kind}).`);
  const priorRaw = prior.kind === "none" ? null : readFileSync(paths.publishedPath, "utf8");
  // Itens de envios anteriores desta semana que este --force sobrescreve:
  // continuam no dedup das próximas semanas (gravados em `previousItems`).
  const previousItems = priorRaw === null ? [] : previousItemsFromRaw(priorRaw);
  const { audience, count: audienceCount } = await resolveAudience(a.rawTag, a.niveis, deps, kitConfig);
  if (audienceCount.note) log(`AVISO de audiência: ${audienceCount.note}`);

  // #17409: recusar texto corrompido ANTES de gravar `pending`.
  try {
    assertNoCorruptedText(buildClaudeSemanalBroadcastInput(a.email, week, audience, a.sendAt));
  } catch (e) {
    throw new ClaudeSemanalGuardError((e as Error).message);
  }

  const writeRecord = (r: ClaudeSemanalRecord) => deps.writeFile(paths.publishedPath, JSON.stringify(r, null, 2) + "\n");
  try {
    writeRecord({ status: "pending", week, attemptedAt: now().toISOString(), items: a.items, previous: priorRaw ?? undefined });
  } catch (e) {
    throw new ClaudeSemanalGuardError(
      `não foi possível gravar o registro antes do envio (${(e as Error).message}) — sem ele não há proteção contra ` +
        "envio duplicado, então nada foi enviado.",
    );
  }

  let created: { id: number };
  try {
    created = await deps.createBroadcast(buildClaudeSemanalBroadcastInput(a.email, week, audience, a.sendAt), kitConfig);
  } catch (e) {
    throw new ClaudeSemanalIncidentError(
      `o pedido de criação do broadcast falhou (${(e as Error).message}), mas o Kit PODE tê-lo aceitado. Confira AGORA ` +
        `em Broadcasts → Scheduled um broadcast com a descrição "${buildClaudeSemanalDescription(week)}" (sairia ` +
        `${formatBrt(a.sendAt)}): se existir e a audiência não for a tag "${audience.tagName}", cancele. Reexecutar ` +
        "exige --force e só depois dessa conferência.",
    );
  }
  log(
    `broadcast criado: id=${created.id}, envio ${formatBrt(a.sendAt)}, audiência = tag "${audience.tagName}" ` +
      `id=${audience.tagId} (${audience.memberCount} membro(s)), public: false.`,
  );

  let verification: ReturnType<typeof verifyClaudeSemanalReread> = { verified: null, reason: "releitura não tentada." };
  for (let tentativa = 1; tentativa <= 2; tentativa++) {
    try {
      verification = verifyClaudeSemanalReread(await deps.getBroadcast(created.id, kitConfig), audience.tagId, a.sendAt);
      break;
    } catch (e) {
      verification = { verified: null, reason: `a releitura do broadcast falhou em ${tentativa} tentativa(s) (${(e as Error).message}).` };
      if (tentativa === 1) await deps.sleep(REREAD_RETRY_MS);
    }
  }
  if (verification.verified !== true) {
    await cancelUnverified(a, created.id, verification, kitConfig, writeRecord, priorRaw);
  } else if (verification.warning) {
    log(`AVISO: ${verification.warning}`);
  }

  const record: ClaudeSemanalSent = {
    status: "sent",
    week,
    broadcastId: created.id,
    subject: a.email.subject,
    sendAt: a.sendAt,
    late: a.late,
    audienceTag: audience.tagName,
    audienceTagId: audience.tagId,
    ...audienceCountFields(audienceCount),
    audienceVerification: { status: "confirmed" },
    volume: a.volume,
    items: a.items,
    ...(previousItems.length > 0 ? { previousItems } : {}),
    createdAt: now().toISOString(),
  };
  if (a.volume.kind !== "ok") log(`volume registrado: ${a.volume.kind} (${a.volume.count} item(ns)).`);
  try {
    writeRecord(record);
  } catch (e) {
    throw new ClaudeSemanalIncidentError(
      `o broadcast Kit id=${created.id} FOI CRIADO e conferido (envio ${formatBrt(a.sendAt)}), mas o registro final ` +
        `não foi gravado (${(e as Error).message}). O e-mail VAI sair; não reexecute. Sem o registro, o dedup da ` +
        "próxima semana não conhece estes itens: confira a prévia com atenção.",
      created.id,
    );
  }
  return { kind: "enviado", record };
}

/** Status do Kit em que o broadcast anterior não sai mais (já saiu, foi abortado ou voltou a rascunho). */
const FORCE_OVER_SENT_SAFE_STATUSES = new Set(["completed", "sent", "aborted", "draft"]);

/**
 * Pura (#14444): decide se um `--force` pode passar por cima do `sent` cujo
 * broadcast foi lido no Kit. `"not-found"` = 404 (apagado no painel). Devolve
 * o motivo da recusa, ou `null` quando o anterior não sai mais. Status
 * desconhecido recusa: o erro seria mandar duas vezes.
 *
 * @pure
 */
export function forceOverSentProblem(prior: { status?: unknown } | "not-found", broadcastId: number): string | null {
  if (prior === "not-found") return null;
  const status = typeof prior.status === "string" ? prior.status : "";
  if (FORCE_OVER_SENT_SAFE_STATUSES.has(status)) return null;
  if (status === "scheduled" || status === "sending") {
    return (
      `o broadcast anterior (id=${broadcastId}) ainda está ${status === "scheduled" ? "AGENDADO" : "EM ENVIO"} no Kit: ` +
      "um --force agora criaria um segundo e-mail e a audiência receberia os dois"
    );
  }
  return `o broadcast anterior (id=${broadcastId}) está com status ${JSON.stringify(prior.status ?? null)} no Kit, que não prova que ele não vai sair`;
}

/** `--force` sobre `sent`: lê o broadcast anterior no Kit e recusa (guard, nada criado) se ele ainda pode sair. */
async function assertPriorSentWontSend(
  broadcastId: number,
  week: string,
  deps: ClaudeSemanalDeps,
  kitConfig: KitConfig,
  log: (m: string) => void,
): Promise<void> {
  let read: { status?: unknown } | "not-found";
  try {
    read = await deps.getBroadcast(broadcastId, kitConfig);
  } catch (e) {
    if (!(e instanceof KitApiError && e.status === 404)) {
      throw new ClaudeSemanalGuardError(
        `--force sobre a semana ${week}: não foi possível ler no Kit o broadcast anterior (id=${broadcastId}) ` +
          `(${(e as Error).message}). Sem essa conferência o e-mail pode sair em dobro, então nada foi criado.`,
      );
    }
    read = "not-found";
  }
  const problem = forceOverSentProblem(read, broadcastId);
  if (problem !== null) {
    throw new ClaudeSemanalGuardError(
      `--force sobre a semana ${week} recusado: ${problem}. Para trocar o e-mail, cancele ou apague o broadcast ` +
        `${broadcastId} no painel do Kit (Broadcasts → Scheduled) e rode o --force de novo. Nada foi criado.`,
    );
  }
  log(
    read === "not-found"
      ? `--force: o broadcast anterior (id=${broadcastId}) não existe mais no Kit (404); segue.`
      : `--force: o broadcast anterior (id=${broadcastId}) está "${String(read.status)}" no Kit e não sai de novo; segue.`,
  );
}

/**
 * #16427: `--force` sobre `pending`/`cancel-failed`/ilegível. O broadcast da
 * tentativa anterior pode existir e estar agendado: procura pela descrição da
 * semana (e pelo id, quando o registro tem) e recusa se ainda pode sair.
 */
async function assertAmbiguousPriorWontSend(
  broadcastId: number | undefined,
  week: string,
  deps: ClaudeSemanalDeps,
  kitConfig: KitConfig,
  log: (m: string) => void,
): Promise<void> {
  if (broadcastId !== undefined) await assertPriorSentWontSend(broadcastId, week, deps, kitConfig, log);
  const description = buildClaudeSemanalDescription(week);
  let listed: { matches: Array<{ id: number; status?: string }>; truncated: boolean };
  try {
    listed = await findKitBroadcastsByDescription(description, () => deps.listBroadcasts(kitConfig));
  } catch (e) {
    throw new ClaudeSemanalGuardError(
      `--force sobre a semana ${week}: não foi possível listar os broadcasts no Kit (${(e as Error).message}). ` +
        "Sem essa conferência o e-mail pode sair em dobro, então nada foi criado.",
    );
  }
  for (const b of listed.matches) {
    const problem = forceOverSentProblem(b, b.id);
    if (problem !== null) {
      throw new ClaudeSemanalGuardError(
        `--force sobre a semana ${week} recusado: ${problem}. Cancele ou apague o broadcast ${b.id} no painel do ` +
          `Kit (Broadcasts → Scheduled) e rode o --force de novo. Nada foi criado.`,
      );
    }
  }
  if (listed.truncated) {
    throw new ClaudeSemanalGuardError(
      `--force sobre a semana ${week}: a listagem de broadcasts do Kit veio truncada. Confira no painel ` +
        `(descrição "${description}"). Nada foi criado.`,
    );
  }
}

/**
 * Itens já enviados que um registro anterior carrega: os de um `sent` (com o
 * que ele herdou), ou os do `sent` guardado em `previous` por um
 * `pending`/`cancel-failed`. Registro ilegível não contribui.
 */
export function previousItemsFromRaw(raw: string): ClaudeSemanalSentItem[] {
  let parsed: { status?: unknown; items?: unknown; previousItems?: unknown; previous?: unknown };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (parsed?.status === "sent") return accumulatedSentItems(parsed);
  return typeof parsed?.previous === "string" ? previousItemsFromRaw(parsed.previous) : [];
}

/** Status que, sozinhos, provam a saída: dispensam `send_at` no `--mark-sent`. */
const PROVES_SENT = new Set<unknown>(["sending", "sent", "completed"]);

/**
 * Pura: confere, para o `--mark-sent`, o broadcast lido no Kit — filtro igual
 * ao da tag configurada, `public` explicitamente `false` (aqui ninguém criou o
 * broadcast nesta execução, então a ausência do campo não basta), `send_at` e
 * `status` pela regra de `checkKitScheduled` (#17616: status ausente ou
 * desconhecido só avisa; `draft`/`aborted` recusam) e a descrição igual à desta
 * semana (nula ou ausente também recusa). `problems` vazio = ok.
 *
 * @pure
 */
export function markSentProblems(
  reread: { subscriber_filter?: unknown; status?: string; send_at?: string | null; public?: unknown; description?: unknown },
  expectedTagId: number,
  week: string,
): { problems: string[]; warning?: string } {
  const out: string[] = [];
  let warning: string | undefined;
  const filter = verifyAudienceFilter(reread.subscriber_filter, buildTagFilter(expectedTagId));
  if (filter.verified !== true) out.push(`filtro: ${filter.reason}`);
  if (reread.public !== false) out.push(`public: ${JSON.stringify(reread.public)} (esperado false)`);
  // Não há horário pedido para comparar (o envio pode já ter saído, então
  // `send_at` no passado vale): o próprio `send_at` lido vai como esperado.
  const schedule = checkKitScheduled(reread, String(reread.send_at));
  if (schedule.ok) warning = schedule.warning;
  else if (!PROVES_SENT.has(reread.status)) out.push(`não está agendado nem enviado: ${schedule.reason}`);
  // A descrição é o que liga o broadcast a ESTA semana: nula, ausente ou de
  // outra semana não prova que o id passado é o envio que se quer registrar.
  if (reread.description !== buildClaudeSemanalDescription(week)) {
    out.push(`descrição ${JSON.stringify(reread.description ?? null)} não é a desta semana ("${buildClaudeSemanalDescription(week)}")`);
  }
  return { problems: out, ...(warning ? { warning } : {}) };
}

interface MarkSentArgs {
  paths: ClaudeSemanalPaths;
  week: string;
  broadcastId: number;
  draftItems: ClaudeSemanalSentItem[];
  draftSubject: string;
  volume: ClaudeSemanalVolumeRecord;
  rawTag: unknown;
  niveis: Parameters<typeof resolveVerifiedAudience>[4];
  deps: ClaudeSemanalDeps;
  log: (m: string) => void;
  now: () => Date;
}

/**
 * `--mark-sent --broadcast-id N`: regulariza uma tentativa interrompida
 * (`pending`/`cancel-failed`, ou registro ilegível) cujo broadcast saiu de
 * fato. Só LÊ o Kit (tag e broadcast); nunca cria, altera nem apaga nada lá.
 */
async function markSent(a: MarkSentArgs): Promise<ClaudeSemanalResult> {
  const { paths, week, deps, log, now } = a;
  const prior = readClaudeSemanalRecord(paths.publishedPath);
  if (prior.kind === "none") {
    throw new ClaudeSemanalGuardError(
      `semana ${week} não tem registro de tentativa (pending/cancel-failed): --mark-sent só regulariza um envio ` +
        "interrompido desta skill, e o pending é sempre gravado antes do POST.",
    );
  }
  if (prior.kind === "sent") {
    if (prior.record.broadcastId === a.broadcastId) {
      log(`semana ${week} já registrada como enviada (broadcast ${a.broadcastId}) — nada a fazer.`);
      return { kind: "ja-enviado", record: prior.record };
    }
    throw new ClaudeSemanalGuardError(
      `semana ${week} já está registrada com outro broadcast (${prior.record.broadcastId}); --mark-sent não sobrescreve um sent.`,
    );
  }
  if (prior.broadcastId !== undefined && prior.broadcastId !== a.broadcastId) {
    throw new ClaudeSemanalGuardError(
      `o registro cancel-failed da semana ${week} é do broadcast ${prior.broadcastId}, não do ${a.broadcastId}.`,
    );
  }
  const priorRaw = readFileSync(paths.publishedPath, "utf8");
  let recordItems: ClaudeSemanalSentItem[] = a.draftItems;
  let previous: unknown;
  try {
    const parsed = JSON.parse(priorRaw) as { items?: unknown; previous?: unknown };
    const fromRecord = accumulatedSentItems({ items: parsed.items });
    if (fromRecord.length > 0) recordItems = fromRecord;
    previous = parsed.previous;
  } catch {
    /* registro ilegível: itens do rascunho */
  }
  const previousItems = typeof previous === "string" ? previousItemsFromRaw(previous) : [];

  const kitConfigResult = deps.resolveKitConfig();
  if (!kitConfigResult.ok) throw new ClaudeSemanalGuardError(kitConfigResult.reason);
  const kitConfig = kitConfigResult.config;
  const tagName = resolveClaudeSemanalTagName({ audience_tag: a.rawTag });
  if (!tagName.ok) throw new ClaudeSemanalGuardError(tagName.reason);
  let tagId: number | null;
  let reread: Awaited<ReturnType<ClaudeSemanalDeps["getBroadcast"]>>;
  let memberCount: ClaudeSemanalAudienceCountResolution;
  try {
    tagId = await deps.findTagId(tagName.tagName, kitConfig);
    if (tagId === null) throw new ClaudeSemanalGuardError(`tag "${tagName.tagName}" não existe no Kit.`);
    memberCount = resolveClaudeSemanalAudienceCount(await deps.countTagMembers(tagId, kitConfig));
    reread = await deps.getBroadcast(a.broadcastId, kitConfig);
  } catch (e) {
    if (e instanceof ClaudeSemanalGuardError) throw e;
    throw new ClaudeSemanalGuardError(`não foi possível ler a tag ou o broadcast ${a.broadcastId} no Kit (${(e as Error).message}).`);
  }
  const { problems, warning } = markSentProblems(reread, tagId, week);
  if (problems.length > 0) {
    throw new ClaudeSemanalGuardError(
      `broadcast ${a.broadcastId} não confere, nada registrado:\n` + problems.map((p) => `  - ${p}`).join("\n"),
    );
  }

  if (warning) log(`AVISO: ${warning}`);

  const record: ClaudeSemanalSent = {
    status: "sent",
    week,
    broadcastId: a.broadcastId,
    subject: typeof reread.subject === "string" ? reread.subject : a.draftSubject,
    sendAt: typeof reread.send_at === "string" ? reread.send_at : now().toISOString(),
    late: false,
    audienceTag: tagName.tagName,
    audienceTagId: tagId,
    ...audienceCountFields(memberCount),
    audienceVerification: { status: "confirmed" },
    volume: a.volume,
    items: recordItems,
    ...(previousItems.length > 0 ? { previousItems } : {}),
    markedSent: true,
    createdAt: now().toISOString(),
  };
  deps.writeFile(paths.publishedPath, JSON.stringify(record, null, 2) + "\n");
  log(`semana ${week} registrada como enviada (broadcast ${a.broadcastId}, conferido no Kit, sem POST).`);
  return { kind: "marcado-enviado", record };
}

/** Audiência não confirmada: apaga o broadcast e confere a exclusão (404). Sempre lança. */
async function cancelUnverified(
  a: SendArgs,
  broadcastId: number,
  verification: Exclude<AudienceVerification, { verified: true }>,
  kitConfig: KitConfig,
  writeRecord: (r: ClaudeSemanalRecord) => void,
  priorRaw: string | null,
): Promise<never> {
  const { deps, paths, week, now } = a;
  const label = verification.verified === false ? "NÃO CONFERE" : "NÃO CONFIRMADA";
  let cancelError: string | null = null;
  try {
    await deps.deleteBroadcast(broadcastId, kitConfig);
    try {
      await deps.getBroadcast(broadcastId, kitConfig);
      cancelError = "o DELETE respondeu ok, mas o broadcast continua existindo na releitura";
    } catch (e) {
      if (!(e instanceof KitApiError && e.status === 404)) {
        cancelError = `o DELETE respondeu ok, mas a exclusão não pôde ser conferida (${(e as Error).message})`;
      }
    }
  } catch (e) {
    cancelError = `o DELETE falhou (${(e as Error).message})`;
  }

  if (cancelError === null) {
    // #14445: se a restauração do registro falhar, sobra o `pending` desta
    // tentativa, e a próxima execução sem --force cairia no incidente ambíguo
    // ("um broadcast PODE existir") — falso, porque a exclusão foi conferida.
    // A mensagem do exit 3 passa a dizer o que apagar/restaurar antes de rodar.
    let restoreNote = "";
    try {
      if (priorRaw === null) deps.removeFile(paths.publishedPath);
      else deps.writeFile(paths.publishedPath, priorRaw);
    } catch (e) {
      const msg = (e as Error).message;
      a.log(`ERRO ao restaurar o registro ${paths.publishedPath} depois do cancelamento conferido: ${msg}`);
      restoreNote =
        ` ATENÇÃO: o registro ${paths.publishedPath} não pôde ser ${priorRaw === null ? "apagado" : "restaurado"} ` +
        `(${msg}) e ficou como \`pending\` desta tentativa. O broadcast ${broadcastId} NÃO existe mais (exclusão ` +
        `conferida): ${priorRaw === null ? "apague esse arquivo" : "restaure o registro anterior nesse arquivo"} ` +
        "antes de rodar de novo, senão a próxima execução para no incidente de registro pending (exit 1) à toa.";
    }
    throw new ClaudeSemanalIncidentError(
      `AUDIÊNCIA ${label}: ${verification.reason} O broadcast Kit id=${broadcastId} foi CANCELADO (exclusão ` +
        "conferida) antes do envio — nada saiu. Confira a tag no Kit e rode de novo." +
        restoreNote,
      broadcastId,
      true,
    );
  }

  let recordError = "";
  try {
    writeRecord({
      status: "cancel-failed",
      week,
      broadcastId,
      sendAt: a.sendAt,
      reason: cancelError,
      at: now().toISOString(),
      items: a.items,
      previous: priorRaw ?? undefined,
    });
  } catch (e) {
    recordError = ` O registro da semana também não foi gravado (${(e as Error).message}).`;
  }
  throw new ClaudeSemanalIncidentError(
    `AUDIÊNCIA ${label}: ${verification.reason} O broadcast Kit id=${broadcastId} está AGENDADO para ` +
      `${formatBrt(a.sendAt)} e o cancelamento automático não se confirmou: ${cancelError}. Cancele AGORA no painel ` +
      "do Kit (Broadcasts → Scheduled): no pior caso ele mira a base INTEIRA." +
      recordError,
    broadcastId,
  );
}

/**
 * Pura: exit code do CLI. 2 = guard (nada criado); 3 = incidente com
 * cancelamento CONFERIDO (o broadcast foi apagado, nada saiu, pode rodar de
 * novo); 1 = incidente em que um broadcast PODE existir, ou erro inesperado.
 */
export function claudeSemanalExitCode(e: unknown): number {
  if (e instanceof ClaudeSemanalGuardError) return 2;
  if (e instanceof ClaudeSemanalIncidentError && e.cancelled) return 3;
  return 1;
}

/** Pura: modo do CLI. `--mark-sent` exige `--broadcast-id` inteiro positivo e não combina com `--send`. */
export function resolveCliMode(argv: string[]): ClaudeSemanalRunOptions["mode"] {
  if (hasFlag(argv, "mark-sent")) {
    if (hasFlag(argv, "send")) throw new ClaudeSemanalGuardError("--mark-sent não combina com --send.");
    const raw = getStringArg(argv, "broadcast-id");
    const id = raw !== null && raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(id) || id <= 0) {
      throw new ClaudeSemanalGuardError("--mark-sent exige --broadcast-id N (id do broadcast conferido no painel do Kit).");
    }
    return { kind: "mark-sent", broadcastId: id };
  }
  if (hasFlag(argv, "send")) return { kind: "send", force: hasFlag(argv, "force") };
  return { kind: "dry-run", checkAudience: hasFlag(argv, "check-audience") };
}

async function main(): Promise<void> {
  loadProjectEnv(ROOT);
  const argv = process.argv.slice(2);
  const week = getStringArg(argv, "week", { example: "261129" });
  if (!week) {
    process.stderr.write(
      "Uso: npx tsx scripts/publish-claude-semanal-kit.ts --week AAMMDD [--check-audience | --send [--force]] [--data-root dir]\n",
    );
    process.exit(2);
  }
  const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);
  try {
    const res = await runClaudeSemanal({
      rootDir: ROOT,
      dataRoot: resolve(getStringArg(argv, "data-root") ?? ROOT),
      week,
      mode: resolveCliMode(argv),
      log,
    });
    console.log(JSON.stringify(res));
  } catch (e) {
    log((e as Error).message);
    process.exit(claudeSemanalExitCode(e));
  }
}

if (isMainModule(import.meta.url)) {
  if (refuseDryRun(process.argv.slice(2), "publish-claude-semanal-kit.ts", ["send", "mark-sent"])) process.exit(2); // #17292
  main();
}
