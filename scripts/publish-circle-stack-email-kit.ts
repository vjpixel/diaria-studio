#!/usr/bin/env node
/**
 * scripts/publish-circle-stack-email-kit.ts (#12538)
 *
 * Canal e-mail do post semanal da Stack: envia pelo Kit, aos apoiadores Clube+ (#12613)
 * (tag `kit_stack.audience_tag`), o mesmo post do ciclo que vai ao Radar de
 * Notícias Stack — lido da seleção do ciclo
 * (`data/weekly/{cycle}/_internal/circle-stack-selection.json`), render em
 * `lib/circle-stack-email-render.ts`.
 *
 * Quem chama:
 *   - o `--approve` do envio agendado (`publish-circle-stack-scheduled.ts`,
 *     #15391): agenda o broadcast para o sábado 12:00 BRT do ciclo, ou agora +
 *     5 min se esse horário já passou. Re-aprovação com outra seleção cancela
 *     o agendado anterior (exclusão conferida) e recria; `--revoke` cancela;
 *   - a task de segunda 06:00 (`publish-circle-stack-scheduled.ts`), logo
 *     depois do envio ao Circle e SÓ com o ciclo aprovado: com o e-mail já
 *     agendado na aprovação devolve "já enviado"; sem ele (ciclo aprovado
 *     antes do #15391, ou agendamento que falhou na aprovação) é a rede que
 *     ainda envia;
 *   - o Passo 7 do `/diaria-stack` (`--publish`, envio na hora), depois da
 *     confirmação do editor.
 *
 * Sem `--send` é dry-run: renderiza, grava a prévia HTML em
 * `_internal/circle-stack-email-preview.html`, lista o que impediria o envio e
 * não chama o Kit.
 *
 * ## Conteúdo: as mesmas travas do Circle
 *
 * Antes de criar o broadcast, recusa o que o publicador do Circle recusaria:
 * `circle_stack.enabled = false` (desliga os DOIS canais), link fora das regras
 * do canal e título sem sinal de português não revisado. Sem isso o `--publish`
 * mandaria aos apoiadores um conteúdo que o Circle acabou de barrar.
 *
 * ## Envio
 *
 * Cria o broadcast já AGENDADO para daqui a `STACK_EMAIL_SEND_DELAY_MIN`
 * minutos (o Kit exige `send_at` no futuro; é o "enviar agora" da API). Nesse
 * intervalo o envio ainda é cancelável no painel do Kit. `public: false`: o
 * post é recompensa de apoio, sem página pública no Kit.
 *
 * ## Guards
 *
 *   - tag configurada, existente e não-vazia (`resolveVerifiedAudience`) —
 *     filtro não resolvido no Kit é a BASE INTEIRA (#6126);
 *   - releitura do broadcast: filtro igual ao enviado (#6582) E agendado
 *     (`status: scheduled` com `send_at`). Sem as duas confirmações, o
 *     broadcast é apagado e a exclusão é conferida por uma 2ª leitura (404);
 *   - lock `wx` por ciclo contra dois `--send` simultâneos;
 *   - registro por ciclo (`_internal/circle-stack-email-published.json`),
 *     gravado como `pending` ANTES do POST. Um registro que não seja `sent`
 *     (pendente, cancelamento falho, ilegível) é estado ambíguo: recusa até
 *     alguém conferir o Kit e passar `--force`. `sent` = já enviado, nada a
 *     fazer (resultado `ja-enviado`, não erro). O registro só é apagado quando
 *     o cancelamento automático foi confirmado.
 *
 * Erros: `StackEmailGuardError` = nada foi criado nem pode estar pendente (corrigir e
 * rodar de novo); `StackEmailIncidentError` = um broadcast PODE existir no Kit
 * (conferir antes de qualquer reexecução).
 *
 * Exit codes: 0 ok/já enviado · 1 incidente ou erro · 2 guard.
 *
 * Uso:
 *   npx tsx scripts/publish-circle-stack-email-kit.ts --publish-monday 261116            # dry-run
 *   npx tsx scripts/publish-circle-stack-email-kit.ts --publish-monday 261116 --send
 *   npx tsx scripts/publish-circle-stack-email-kit.ts --publish-monday 261116 --send --force
 *   (opcional: --data-root <dir>)
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, getStringArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { sha256Hex } from "./lib/circle-stack-schedule.ts"; // #15391
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { resolveKitConfig, type KitConfig } from "./lib/kit-config.ts";
import {
  buildTagFilter,
  countKitTagMembers,
  assertNoCorruptedText,
  createBroadcast,
  deleteBroadcast,
  findTagIdByName,
  type CreateBroadcastInput,
} from "./lib/kit-broadcasts.ts";
import { getBroadcast, KitApiError } from "./lib/kit-client.ts";
import { resolveWeeklyLinkedinCycle, weeklyLinkedinRelDir } from "./lib/weekly-linkedin-cycle.ts";
import { resolveVerifiedAudience, type ResolvedAudience } from "./lib/shared/kit-apoio-tag.ts";
import { circleStackSelectionViolations, circleStackUnreviewedTitles } from "./lib/circle-stack-select.ts";
import {
  findScopedIntentionalErrorLeaks,
  formatIntentionalErrorAdvisory,
  formatIntentionalErrorLeaks,
  loadWindowIntentionalErrors,
  segmentTextByEdition,
} from "./lib/intentional-error-scrub.ts";
import { readUtf8WithContext } from "./lib/read-file-with-context.ts"; // #12554
import { withApoioPrefFooter } from "./lib/apoio-preferencias-store.ts"; // #14537
import { KIT_STACK_DESCRIPTION_PREFIX } from "./lib/shared/kit-extra-send.ts"; // #15079
import {
  STACK_EMAIL_NIVEIS,
  STACK_EMAIL_TAG_SYNC_COMMAND,
  StackEmailGuardError,
  StackEmailIncidentError,
  readPlatformConfig,
  resolveStackEmailTagName,
} from "./lib/circle-stack-email-channel.ts";
import { formatStackEmailBrt, renderStackEmail, type RenderedStackEmail } from "./lib/circle-stack-email-render.ts";
import {
  toPersistedVerification,
  verifyAudienceFilter,
  type AudienceVerification,
  type PersistedAudienceVerification,
} from "./lib/shared/kit-audience-verification.ts";
import { parseStoredCircleStackSelection, resolveCircleStackConfig } from "./publish-circle-stack.ts";
import { circleStackSelectionAttributedTexts, type CircleStackSelection } from "./lib/circle-stack-render.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[publish-circle-stack-email-kit]";

/** Minutos entre a criação e o `send_at` — o "enviar agora" do Kit. */
export const STACK_EMAIL_SEND_DELAY_MIN = 5;
/**
 * #15391: broadcast com `send_at` a menos disto de agora é tratado como já
 * saído (o Kit pode ter começado a entrega): não se cancela nem se recria.
 */
export const STACK_EMAIL_CANCEL_MARGIN_MS = 60_000;

/**
 * Pure (#15391): o sábado 12:00 BRT da semana do ciclo, o sábado antes da
 * segunda de publicação. BRT é UTC-3 fixo (o Brasil não tem horário de verão
 * desde 2019), então 12:00 BRT = 15:00 UTC.
 */
export function stackEmailSaturdayNoon(publishMonday: string): Date {
  const m = /^(\d{2})(\d{2})(\d{2})$/.exec(publishMonday);
  if (!m) throw new StackEmailGuardError(`--publish-monday inválido: ${publishMonday} (esperado AAMMDD)`);
  const d = new Date(Date.UTC(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3]) - 2, 15, 0, 0));
  if (d.getUTCDay() !== 6) throw new StackEmailGuardError(`--publish-monday ${publishMonday} não é uma segunda-feira`);
  return d;
}

/**
 * Pure (#15391): `send_at` do e-mail agendado na aprovação. Sábado 12:00 BRT
 * do ciclo; se esse horário já passou (ou cai antes do atraso mínimo do Kit),
 * agora + `STACK_EMAIL_SEND_DELAY_MIN`.
 */
export function stackEmailApprovalSendAt(publishMonday: string, now: Date): string {
  const saturday = stackEmailSaturdayNoon(publishMonday).getTime();
  const earliest = now.getTime() + STACK_EMAIL_SEND_DELAY_MIN * 60_000;
  return new Date(Math.max(saturday, earliest)).toISOString();
}
/** Espera entre as duas tentativas de releitura do broadcast. */
const REREAD_RETRY_MS = 2_000;

const PUBLISHED_FILE = "circle-stack-email-published.json";
const PREVIEW_FILE = "circle-stack-email-preview.html";
const LOCK_FILE = "circle-stack-email.lock";

/** Registro de um envio confirmado (filtro e agendamento conferidos na releitura). */
export interface StackEmailSent {
  status: "sent";
  cycle: string;
  broadcastId: number;
  subject: string;
  sendAt: string;
  audienceTag: string;
  audienceTagId: number;
  audienceMemberCount: number;
  audienceVerification: PersistedAudienceVerification;
  createdAt: string;
  /**
   * #15391: sha256 da seleção que virou este broadcast. A re-aprovação compara
   * com a seleção atual para decidir se cancela e recria. Ausente nos
   * registros anteriores ao #15391 (lido como "seleção desconhecida").
   */
  selectionSha256?: string;
}

/** O que o arquivo de registro pode conter. Tudo que não é `sent` é ambíguo. */
type StackEmailRecord =
  | StackEmailSent
  | { status: "pending"; cycle: string; attemptedAt: string; previous?: string }
  | {
      status: "cancel-failed";
      cycle: string;
      broadcastId: number;
      sendAt: string;
      reason: string;
      at: string;
      previous?: string;
    };
// `previous`: conteúdo do registro que o --force sobrescreveu, guardado para
// não perder a evidência de um envio anterior quando este falha no meio.

type RecordRead = { kind: "none" } | { kind: "sent"; record: StackEmailSent } | { kind: "ambiguous"; reason: string };

export interface StackEmailPaths {
  cycle: string;
  selectionPath: string;
  publishedPath: string;
  previewPath: string;
  lockPath: string;
}

export function resolveStackEmailPaths(dataRoot: string, publishMonday: string): StackEmailPaths {
  const r = resolveWeeklyLinkedinCycle(publishMonday);
  if (!r) throw new StackEmailGuardError(`--publish-monday inválido: ${publishMonday} (esperado AAMMDD)`);
  const internal = join(dataRoot, weeklyLinkedinRelDir(r.cycle), "_internal");
  return {
    cycle: r.cycle,
    selectionPath: join(internal, "circle-stack-selection.json"),
    publishedPath: join(internal, PUBLISHED_FILE),
    previewPath: join(internal, PREVIEW_FILE),
    lockPath: join(internal, LOCK_FILE),
  };
}

/**
 * Lê o registro do ciclo. Ao contrário do Artigo Especial, arquivo existente
 * mas ilegível NUNCA vira "nunca enviado": aqui o efeito do erro é mandar o
 * e-mail duas vezes, então o ambíguo bloqueia.
 */
export function readStackEmailRecord(path: string): RecordRead {
  if (!existsSync(path)) return { kind: "none" };
  let parsed: Partial<StackEmailRecord> & Record<string, unknown>;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { kind: "ambiguous", reason: `${path} existe mas está ilegível (${(e as Error).message})` };
  }
  if (
    parsed?.status === "sent" &&
    typeof parsed.broadcastId === "number" &&
    typeof parsed.sendAt === "string" &&
    typeof parsed.cycle === "string"
  ) {
    return { kind: "sent", record: parsed as StackEmailSent };
  }
  if (parsed?.status === "pending") {
    return {
      kind: "ambiguous",
      reason:
        `uma tentativa anterior (${String(parsed.attemptedAt)}) parou entre o pedido ao Kit e a confirmação — ` +
        "o broadcast pode ter sido criado",
    };
  }
  if (parsed?.status === "cancel-failed") {
    return {
      kind: "ambiguous",
      reason: `o broadcast ${String(parsed.broadcastId)} teve a audiência não confirmada e o cancelamento automático falhou`,
    };
  }
  return { kind: "ambiguous", reason: `${path} existe mas não é um registro reconhecível` };
}

/** Pura: nome interno do broadcast no painel do Kit (único por ciclo, serve pra achar órfão). */
export function buildStackEmailDescription(cycle: string): string {
  return `${KIT_STACK_DESCRIPTION_PREFIX}${cycle} (apoio Núcleo)`;
}

/**
 * Pura: payload de `POST /v4/broadcasts`. Exige `ResolvedAudience` (só
 * `resolveVerifiedAudience` produz uma), nunca um id cru.
 *
 * @pure
 */
export function buildStackEmailBroadcastInput(
  email: RenderedStackEmail,
  cycle: string,
  audience: ResolvedAudience,
  sendAt: string,
): CreateBroadcastInput {
  return {
    subject: email.subject,
    content: email.html,
    preview_text: email.previewText,
    description: buildStackEmailDescription(cycle),
    send_at: sendAt,
    subscriber_filter: buildTagFilter(audience.tagId),
    public: false,
  };
}

/**
 * Pura: confere a releitura — filtro igual ao enviado E broadcast agendado.
 * Kit já foi visto zerando `send_at` em silêncio (`kit-client.ts`); filtro
 * certo num rascunho reportaria "agendado" para um e-mail que nunca sai.
 *
 * @pure
 */
export function verifyStackEmailReread(
  reread: { subscriber_filter?: unknown; status?: string; send_at?: string | null },
  expectedTagId: number,
): AudienceVerification {
  const filter = verifyAudienceFilter(reread.subscriber_filter, buildTagFilter(expectedTagId));
  if (filter.verified !== true) return filter;
  if (reread.status !== "scheduled" || typeof reread.send_at !== "string" || Number.isNaN(Date.parse(reread.send_at))) {
    return {
      verified: null,
      reason: `a releitura não mostra o broadcast agendado (status ${String(reread.status)}, send_at ${String(reread.send_at)}).`,
    };
  }
  return { verified: true };
}

/** Pura: problemas de conteúdo que o Circle também recusaria. */
export function stackEmailContentProblems(
  selection: Parameters<typeof circleStackSelectionViolations>[0],
  platformConfig: Record<string, unknown>,
): string[] {
  const out: string[] = [];
  if (!resolveCircleStackConfig(platformConfig).enabled) {
    out.push("circle_stack.enabled = false — o post semanal da Stack está desligado no config (vale para o e-mail também)");
  }
  out.push(...circleStackSelectionViolations(selection), ...circleStackUnreviewedTitles(selection));
  return out;
}

export interface StackEmailDeps {
  writeFile: (path: string, contents: string) => void;
  removeFile: (path: string) => void;
  /** Cria o lock exclusivo; lança se já existe. Devolve o release. */
  acquireLock: (path: string) => () => void;
  findTagId: (name: string, config?: KitConfig) => Promise<number | null>;
  countTagMembers: (tagId: number, config?: KitConfig) => Promise<number>;
  createBroadcast: (input: CreateBroadcastInput, config?: KitConfig) => Promise<{ id: number }>;
  getBroadcast: (
    id: number,
    config?: KitConfig,
  ) => Promise<{ subscriber_filter?: unknown; status?: string; send_at?: string | null }>;
  deleteBroadcast: (id: number, config?: KitConfig) => Promise<void>;
  resolveKitConfig: () => ReturnType<typeof resolveKitConfig>;
  sleep: (ms: number) => Promise<void>;
}

/** Lock `wx`: dois `--send` do mesmo ciclo ao mesmo tempo nunca passam juntos pelo guard. */
function acquireExclusiveLock(lockPath: string): () => void {
  mkdirSync(dirname(lockPath), { recursive: true });
  let fd: number;
  try {
    fd = openSync(lockPath, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    // Incidente, não guard: um lock que sobrou é de um envio que morreu no
    // meio, e esse envio pode ter criado o broadcast.
    throw new StackEmailIncidentError(
      `outro envio do e-mail da Stack está em andamento ou morreu no meio (lock ${lockPath}). Se nenhum está ` +
        "rodando, confira Broadcasts no Kit (um broadcast deste ciclo pode ter sido criado) e só então apague o arquivo.",
    );
  }
  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  } finally {
    closeSync(fd);
  }
  return () => rmSync(lockPath, { force: true });
}

const defaultDeps: StackEmailDeps = {
  writeFile: (p, c) => writeFileAtomic(p, c),
  removeFile: (p) => rmSync(p, { force: true }),
  acquireLock: acquireExclusiveLock,
  findTagId: findTagIdByName,
  countTagMembers: countKitTagMembers,
  createBroadcast,
  getBroadcast,
  deleteBroadcast,
  resolveKitConfig,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export interface StackEmailRunOptions {
  rootDir: string;
  dataRoot: string;
  publishMonday: string;
  /**
   * `dry-run` nunca chama o Kit; `send` cria o broadcast (`force` passa por cima do registro).
   * #15391, usados pelo `--approve` do envio agendado:
   *   - `sendAt`: horário pedido (ISO); nunca antes de agora + `STACK_EMAIL_SEND_DELAY_MIN`.
   *   - `replaceScheduled`: registro `sent` de OUTRA seleção, ainda não saído
   *     (`send_at` além de `STACK_EMAIL_CANCEL_MARGIN_MS`), é cancelado (exclusão
   *     conferida) e recriado. Já saído, ou da mesma seleção, devolve `ja-enviado`.
   *   - `expectedSelectionSha256`: a seleção no disco tem de ser exatamente a
   *     aprovada; diferente recusa (guard) sem tocar no Kit.
   */
  mode:
    | { kind: "dry-run" }
    | { kind: "send"; force: boolean; sendAt?: string; replaceScheduled?: boolean; expectedSelectionSha256?: string };
  log: (msg: string) => void;
  now?: () => Date;
  deps?: Partial<StackEmailDeps>;
}

export type StackEmailResult =
  | { kind: "dry-run"; previewPath: string; subject: string; problems: string[] }
  | { kind: "enviado"; record: StackEmailSent }
  | { kind: "ja-enviado"; record: StackEmailSent };

/**
 * Devolve o resultado; lança `StackEmailGuardError` (nada criado nesta
 * execução) ou `StackEmailIncidentError` (um broadcast pode existir no Kit).
 */
export async function runCircleStackEmail(options: StackEmailRunOptions): Promise<StackEmailResult> {
  const { rootDir, dataRoot, publishMonday, mode, log } = options;
  const deps: StackEmailDeps = { ...defaultDeps, ...options.deps };
  const now = options.now ?? (() => new Date());

  if (mode.kind === "send" && mode.sendAt !== undefined && Number.isNaN(Date.parse(mode.sendAt))) {
    throw new StackEmailGuardError(`sendAt inválido: ${mode.sendAt}`);
  }
  const platformConfig = readPlatformConfig(rootDir);
  const tagNameResolution = resolveStackEmailTagName(platformConfig.kit_stack);
  if (!tagNameResolution.ok) throw new StackEmailGuardError(tagNameResolution.reason);

  const paths = resolveStackEmailPaths(dataRoot, publishMonday);
  if (!existsSync(paths.selectionPath)) {
    throw new StackEmailGuardError(
      `seleção do ciclo ${paths.cycle} não existe (${paths.selectionPath}) — rode /diaria-stack antes.`,
    );
  }
  let selection: CircleStackSelection;
  let selectionSha256: string;
  try {
    const raw = readUtf8WithContext(paths.selectionPath);
    selectionSha256 = sha256Hex(raw);
    ({ selection } = parseStoredCircleStackSelection(raw, paths.selectionPath, paths.cycle));
  } catch (e) {
    throw new StackEmailGuardError((e as Error).message);
  }
  // #15391: o e-mail agendado na aprovação sai com a seleção APROVADA, nunca com
  // uma editada entre a aprovação e o agendamento.
  if (mode.kind === "send" && mode.expectedSelectionSha256 !== undefined && mode.expectedSelectionSha256 !== selectionSha256) {
    throw new StackEmailGuardError(
      `a seleção do ciclo ${paths.cycle} mudou depois da aprovação (sha256 diferente) — aprove de novo para agendar o e-mail.`,
    );
  }

  // Ciclo já enviado responde "já enviado" antes das travas de conteúdo: a
  // seleção editada (ou o canal desligado) depois do envio não pode fazer o
  // aviso dizer que o e-mail "não saiu". O lock reconfere em `sendLocked`.
  // #15391: exceto o agendado de outra seleção que a re-aprovação substitui.
  if (mode.kind === "send" && !mode.force) {
    const prior = readStackEmailRecord(paths.publishedPath);
    if (prior.kind === "sent" && !stackEmailShouldReplace(prior.record, mode, selectionSha256, now())) {
      log(`ciclo ${paths.cycle} já enviado (broadcast ${prior.record.broadcastId}, ${formatStackEmailBrt(prior.record.sendAt)}) — nada a fazer.`);
      return { kind: "ja-enviado", record: prior.record };
    }
  }

  const problems = stackEmailContentProblems(selection, platformConfig as Record<string, unknown>);
  const rendered = renderStackEmail(selection);
  // #14537: link da central de preferências no rodapé (só com o piloto ligado).
  let email: RenderedStackEmail;
  try {
    email = { ...rendered, html: withApoioPrefFooter(rootDir, rendered.html, log) };
  } catch (e) {
    throw new StackEmailGuardError((e as Error).message);
  }
  // #13051: o erro intencional de qualquer edição da semana não sai no e-mail.
  // #13105: escopado ao item da mesma edição; número/palavra curta só avisa.
  const editionsRoot = join(dataRoot, "data", "editions");
  const contentWindow = resolveWeeklyLinkedinCycle(publishMonday)?.contentWindow ?? [];
  if (existsSync(editionsRoot) && contentWindow.length > 0) {
    const { blocking, advisory } = findScopedIntentionalErrorLeaks(
      segmentTextByEdition(`${email.subject}\n${email.html}`, circleStackSelectionAttributedTexts(selection)),
      loadWindowIntentionalErrors(editionsRoot, contentWindow),
    );
    if (blocking.length > 0) problems.push(formatIntentionalErrorLeaks(blocking, `E-mail da Stack ${paths.cycle}`));
    if (advisory.length > 0) log(`⚠ ${formatIntentionalErrorAdvisory(advisory, `E-mail da Stack ${paths.cycle}`)}`);
  }

  if (mode.kind === "dry-run") {
    deps.writeFile(paths.previewPath, email.html);
    log(`[DRY RUN] assunto: ${email.subject}`);
    log(`[DRY RUN] ${email.html.length} bytes de HTML · prévia em ${paths.previewPath}`);
    log(`[DRY RUN] broadcast que SERIA criado: tag "${tagNameResolution.tagName}", envio em ${STACK_EMAIL_SEND_DELAY_MIN} min, public: false.`);
    for (const p of problems) log(`[DRY RUN] o envio seria RECUSADO: ${p}`);
    return { kind: "dry-run", previewPath: paths.previewPath, subject: email.subject, problems };
  }

  if (problems.length > 0) {
    throw new StackEmailGuardError(
      `seleção do ciclo ${paths.cycle} não pode sair (as mesmas travas do Circle):\n` +
        problems.map((p) => `  - ${p}`).join("\n"),
    );
  }

  const release = deps.acquireLock(paths.lockPath);
  try {
    return await sendLocked(paths, email, tagNameResolution.tagName, platformConfig.kit_stack?.audience_tag, mode, selectionSha256, deps, log, now);
  } finally {
    release();
  }
}

type SendMode = Extract<StackEmailRunOptions["mode"], { kind: "send" }>;

/**
 * Pure (#15391): o registro `sent` deve ser cancelado e recriado? Só com
 * `replaceScheduled`, sem `--force`, com o broadcast ainda não saído (folga de
 * `STACK_EMAIL_CANCEL_MARGIN_MS`) e de outra seleção (registro sem sha, anterior
 * ao #15391, conta como outra).
 */
export function stackEmailShouldReplace(record: StackEmailSent, mode: SendMode, selectionSha256: string, now: Date): boolean {
  if (!mode.replaceScheduled || mode.force) return false;
  if (record.selectionSha256 === selectionSha256) return false;
  const sendAt = Date.parse(record.sendAt);
  return !Number.isNaN(sendAt) && sendAt > now.getTime() + STACK_EMAIL_CANCEL_MARGIN_MS;
}

/**
 * #15391: apaga o broadcast agendado e confere a exclusão (404 na releitura).
 * Devolve `null` quando a exclusão se confirmou, ou o motivo da falha.
 *
 * #15505: 404 no próprio DELETE também é exclusão confirmada (idempotente): o
 * broadcast já não existe, caso de quem seguiu a mensagem do incidente e
 * cancelou no painel antes de reaprovar. Tratado como falha, a reaprovação e o
 * `--revoke` entravam em loop de incidente.
 */
export async function deleteBroadcastConfirmed(
  broadcastId: number,
  deps: Pick<StackEmailDeps, "deleteBroadcast" | "getBroadcast">,
  kitConfig: KitConfig,
): Promise<string | null> {
  try {
    await deps.deleteBroadcast(broadcastId, kitConfig);
  } catch (e) {
    if (e instanceof KitApiError && e.status === 404) return null;
    return `o DELETE falhou (${(e as Error).message})`;
  }
  try {
    await deps.getBroadcast(broadcastId, kitConfig);
    return "o DELETE respondeu ok, mas o broadcast continua existindo na releitura";
  } catch (e) {
    if (e instanceof KitApiError && e.status === 404) return null;
    return `o DELETE respondeu ok, mas a exclusão não pôde ser conferida (${(e as Error).message})`;
  }
}

async function sendLocked(
  paths: StackEmailPaths,
  email: RenderedStackEmail,
  tagName: string,
  rawTag: unknown,
  mode: SendMode,
  selectionSha256: string,
  deps: StackEmailDeps,
  log: (m: string) => void,
  now: () => Date,
): Promise<StackEmailResult> {
  const force = mode.force;
  const prior = readStackEmailRecord(paths.publishedPath);
  const replacing = prior.kind === "sent" && stackEmailShouldReplace(prior.record, mode, selectionSha256, now());
  if (prior.kind === "sent" && !force && !replacing) {
    log(
      `ciclo ${paths.cycle} já enviado (broadcast ${prior.record.broadcastId}, ${formatStackEmailBrt(prior.record.sendAt)}) — nada a fazer.`,
    );
    return { kind: "ja-enviado", record: prior.record };
  }
  if (prior.kind === "ambiguous" && !force) {
    // Incidente, não guard: o registro ambíguo é justamente um broadcast que
    // PODE estar agendado ou ter saído — "nada saiu" seria a leitura errada.
    throw new StackEmailIncidentError(
      `estado ambíguo do e-mail do ciclo ${paths.cycle}: ${prior.reason}. Confira no Kit (Broadcasts → Scheduled ` +
        `e Sent, descrição "${buildStackEmailDescription(paths.cycle)}") e só então rode com --force (que cria um ` +
        "broadcast NOVO: se o anterior saiu, os apoiadores recebem duas vezes).",
    );
  }
  if (prior.kind !== "none" && !replacing) log(`AVISO: --force passando por cima do registro anterior (${prior.kind}).`);
  // Conteúdo anterior, para devolvê-lo se este envio for cancelado: o --force
  // por cima de um `sent` não pode apagar o registro do envio que já saiu.
  let priorRaw = prior.kind === "none" ? null : readUtf8WithContext(paths.publishedPath);
  // #15391: evidência do broadcast substituído, guardada em `previous` do `pending`.
  let previousEvidence = priorRaw;

  const kitConfigResult = deps.resolveKitConfig();
  if (!kitConfigResult.ok) throw new StackEmailGuardError(kitConfigResult.reason);
  const kitConfig = kitConfigResult.config;

  let audienceResolution: Awaited<ReturnType<typeof resolveVerifiedAudience>>;
  try {
    audienceResolution = await resolveVerifiedAudience(
      rawTag,
      "kit_stack.audience_tag",
      STACK_EMAIL_TAG_SYNC_COMMAND,
      async (name) => {
        const tagId = await deps.findTagId(name, kitConfig);
        return { tagId, memberCount: tagId === null ? 0 : await deps.countTagMembers(tagId, kitConfig) };
      },
      STACK_EMAIL_NIVEIS,
    );
  } catch (e) {
    // Erro de leitura da tag (Kit fora, rede): nada foi criado.
    throw new StackEmailGuardError(`não foi possível conferir a audiência no Kit (${(e as Error).message}).`);
  }
  if (!audienceResolution.ok) throw new StackEmailGuardError(audienceResolution.reason);
  const audience = audienceResolution.audience;

  // #15391: re-aprovação com outra seleção — cancela o broadcast agendado da
  // seleção anterior ANTES de criar o novo (nunca dois agendados no mesmo
  // ciclo). Falha no cancelamento: o registro `sent` fica como está (descreve o
  // broadcast que segue agendado, com a seleção aprovada antes) e nada é criado.
  // #17409: recusar texto corrompido ANTES de cancelar o anterior ou gravar `pending`.
  try {
    assertNoCorruptedText(buildStackEmailBroadcastInput(email, paths.cycle, audience, now().toISOString()));
  } catch (e) {
    throw new StackEmailGuardError((e as Error).message);
  }
  if (replacing && prior.kind === "sent") {
    const old = prior.record;
    // Intenção gravada ANTES do DELETE (#15424): se o processo morrer entre o
    // cancelamento e a gravação do novo registro, o disco já tem `pending` e a
    // próxima leitura cai no estado ambíguo (incidente), nunca em "já agendado"
    // para um broadcast apagado.
    try {
      deps.writeFile(
        paths.publishedPath,
        JSON.stringify(
          { status: "pending", cycle: paths.cycle, attemptedAt: now().toISOString(), previous: priorRaw ?? undefined },
          null,
          2,
        ) + "\n",
      );
    } catch (e) {
      throw new StackEmailGuardError(
        `não foi possível gravar o registro antes de cancelar o broadcast anterior (${(e as Error).message}) — ` +
          `nada foi cancelado nem enviado; o broadcast ${old.broadcastId} segue agendado com a seleção anterior.`,
      );
    }
    const cancelError = await deleteBroadcastConfirmed(old.broadcastId, deps, kitConfig);
    if (cancelError !== null) {
      // Cancelamento falho: o broadcast antigo pode seguir agendado, então
      // devolve o `sent` antigo (a task de segunda continua lendo "já agendado").
      let restored = true;
      try {
        deps.writeFile(paths.publishedPath, priorRaw ?? "");
      } catch {
        restored = false;
      }
      throw new StackEmailIncidentError(
        `a seleção do ciclo ${paths.cycle} mudou e o e-mail agendado da seleção anterior (broadcast ${old.broadcastId}, ` +
          `${formatStackEmailBrt(old.sendAt)}) não pôde ser cancelado: ${cancelError}. Nenhum broadcast novo foi criado. ` +
          (restored ? "" : "O registro ficou `pending` (restauração falhou): estado ambíguo até conferir. ") +
          "Confira no Kit (Broadcasts → Scheduled): se o anterior segue agendado, ele sai com a seleção anterior; " +
          "cancele-o no painel e aprove de novo.",
        old.broadcastId,
      );
    }
    log(`broadcast ${old.broadcastId} da seleção anterior cancelado (exclusão conferida) — recriando com a seleção aprovada agora.`);
    // O broadcast anterior não existe mais: se o novo for cancelado, o registro
    // some (não volta o `sent` de um broadcast apagado).
    priorRaw = null;
    previousEvidence = JSON.stringify({ ...old, status: "replaced", replacedAt: now().toISOString() });
  }

  // Registro ANTES do POST: se o processo morrer ou o POST falhar depois de o
  // Kit aceitar, a próxima execução cai no estado ambíguo em vez de duplicar.
  const writeRecord = (r: StackEmailRecord) => deps.writeFile(paths.publishedPath, JSON.stringify(r, null, 2) + "\n");
  try {
    writeRecord({ status: "pending", cycle: paths.cycle, attemptedAt: now().toISOString(), previous: previousEvidence ?? undefined });
  } catch (e) {
    const cancelled = replacing && prior.kind === "sent"
      ? ` O broadcast ${prior.record.broadcastId} da seleção anterior JÁ FOI CANCELADO: nenhum e-mail deste ciclo está agendado — aprove de novo.`
      : "";
    throw new StackEmailGuardError(
      `não foi possível gravar o registro antes do envio (${(e as Error).message}) — sem ele não há proteção contra ` +
        `envio duplicado, então nada foi enviado.${cancelled}`,
    );
  }

  // #15391: horário pedido (sábado 12:00 do ciclo, na aprovação), nunca antes do atraso mínimo do Kit.
  const earliest = now().getTime() + STACK_EMAIL_SEND_DELAY_MIN * 60_000;
  const requested = mode.sendAt === undefined ? Number.NaN : Date.parse(mode.sendAt); // validado em runCircleStackEmail
  const sendAt = new Date(Number.isNaN(requested) ? earliest : Math.max(requested, earliest)).toISOString();
  let created: { id: number };
  try {
    created = await deps.createBroadcast(buildStackEmailBroadcastInput(email, paths.cycle, audience, sendAt), kitConfig);
  } catch (e) {
    throw new StackEmailIncidentError(
      `o pedido de criação do broadcast falhou (${(e as Error).message}), mas o Kit PODE tê-lo aceitado. Confira ` +
        `AGORA em Broadcasts → Scheduled um broadcast com a descrição "${buildStackEmailDescription(paths.cycle)}" ` +
        `(sairia ${formatStackEmailBrt(sendAt)}): se existir e a audiência não for a tag "${audience.tagName}", ` +
        "cancele. Reexecutar exige --force e só depois dessa conferência.",
    );
  }
  log(
    `broadcast criado: id=${created.id}, envio ${formatStackEmailBrt(sendAt)}, audiência = tag "${audience.tagName}" ` +
      `id=${audience.tagId} (${audience.memberCount} membro(s)).`,
  );

  let verification: AudienceVerification = { verified: null, reason: "releitura não tentada." };
  for (let tentativa = 1; tentativa <= 2; tentativa++) {
    try {
      verification = verifyStackEmailReread(await deps.getBroadcast(created.id, kitConfig), audience.tagId);
      break;
    } catch (e) {
      verification = {
        verified: null,
        reason: `a releitura do broadcast falhou em ${tentativa} tentativa(s) (${(e as Error).message}).`,
      };
      if (tentativa === 1) await deps.sleep(REREAD_RETRY_MS);
    }
  }

  if (verification.verified !== true) {
    await cancelUnverified(paths, created.id, sendAt, verification, deps, kitConfig, writeRecord, now, priorRaw);
  }

  const record: StackEmailSent = {
    status: "sent",
    cycle: paths.cycle,
    broadcastId: created.id,
    subject: email.subject,
    sendAt,
    audienceTag: audience.tagName,
    audienceTagId: audience.tagId,
    audienceMemberCount: audience.memberCount,
    audienceVerification: toPersistedVerification(verification),
    createdAt: now().toISOString(),
    selectionSha256,
  };
  try {
    writeRecord(record);
  } catch (e) {
    // O `pending` continua no disco: a reexecução cai no estado ambíguo, não duplica.
    throw new StackEmailIncidentError(
      `o broadcast Kit id=${created.id} FOI CRIADO e conferido (envio ${formatStackEmailBrt(sendAt)}), mas o registro ` +
        `final não foi gravado (${(e as Error).message}). O e-mail VAI sair; não reexecute.`,
      created.id,
    );
  }
  return { kind: "enviado", record };
}

/**
 * Audiência não confirmada: o broadcast já está AGENDADO, então apaga e
 * confere a exclusão (404 na releitura — um 2xx do DELETE sozinho não prova
 * nada). Sempre lança.
 */
async function cancelUnverified(
  paths: StackEmailPaths,
  broadcastId: number,
  sendAt: string,
  verification: Exclude<AudienceVerification, { verified: true }>,
  deps: StackEmailDeps,
  kitConfig: KitConfig,
  writeRecord: (r: StackEmailRecord) => void,
  now: () => Date,
  priorRaw: string | null,
): Promise<never> {
  const label = verification.verified === false ? "NÃO CONFERE" : "NÃO CONFIRMADA";
  const cancelError = await deleteBroadcastConfirmed(broadcastId, deps, kitConfig);

  if (cancelError === null) {
    try {
      if (priorRaw === null) deps.removeFile(paths.publishedPath);
      else deps.writeFile(paths.publishedPath, priorRaw);
    } catch {
      // Sobra um `pending`: a próxima execução pede --force, o que é seguro (o broadcast foi apagado).
    }
    let priorStatus: unknown = null;
    try {
      priorStatus = priorRaw === null ? null : JSON.parse(priorRaw)?.status;
    } catch {
      priorStatus = "ilegível";
    }
    const rerun =
      priorRaw === null || priorStatus === "sent"
        ? "Confira a tag no Kit e rode de novo."
        : "O registro ambíguo anterior foi mantido: confira a tag e o Kit e rode de novo com --force.";
    throw new StackEmailIncidentError(
      `AUDIÊNCIA ${label}: ${verification.reason} O broadcast Kit id=${broadcastId} foi CANCELADO (exclusão ` +
        `conferida) antes do envio — este broadcast não saiu. ${rerun}`,
      broadcastId,
      true,
    );
  }

  let recordError = "";
  try {
    writeRecord({
      status: "cancel-failed",
      cycle: paths.cycle,
      broadcastId,
      sendAt,
      reason: cancelError,
      at: now().toISOString(),
      previous: priorRaw ?? undefined,
    });
  } catch (e) {
    recordError = ` O registro do ciclo também não foi gravado (${(e as Error).message}).`;
  }
  throw new StackEmailIncidentError(
    `AUDIÊNCIA ${label}: ${verification.reason} O broadcast Kit id=${broadcastId} está AGENDADO para ` +
      `${formatStackEmailBrt(sendAt)} e o cancelamento automático não se confirmou: ${cancelError}. Cancele AGORA no ` +
      "painel do Kit (Broadcasts → Scheduled): no pior caso ele mira a base INTEIRA." +
      recordError,
    broadcastId,
  );
}

export type StackEmailCancelResult =
  | { kind: "sem-email" }
  | { kind: "ja-saiu"; record: StackEmailSent }
  | { kind: "cancelado"; broadcastId: number; sendAt: string };

/**
 * #15391: cancela o e-mail do ciclo agendado e ainda não saído (o `--revoke`
 * do envio agendado). Exclusão conferida (404) antes de apagar o registro.
 * Sem registro: `sem-email`. `send_at` dentro da folga de
 * `STACK_EMAIL_CANCEL_MARGIN_MS`: `ja-saiu`, nada tocado. Registro ambíguo ou
 * cancelamento não confirmado: lança `StackEmailIncidentError` (o registro
 * fica como está).
 */
export async function cancelScheduledCircleStackEmail(
  options: Omit<StackEmailRunOptions, "mode">,
): Promise<StackEmailCancelResult> {
  const deps: StackEmailDeps = { ...defaultDeps, ...options.deps };
  const now = options.now ?? (() => new Date());
  const paths = resolveStackEmailPaths(options.dataRoot, options.publishMonday);
  if (readStackEmailRecord(paths.publishedPath).kind === "none") return { kind: "sem-email" };
  const release = deps.acquireLock(paths.lockPath);
  try {
    const prior = readStackEmailRecord(paths.publishedPath);
    if (prior.kind === "none") return { kind: "sem-email" };
    if (prior.kind === "ambiguous") {
      throw new StackEmailIncidentError(
        `estado ambíguo do e-mail do ciclo ${paths.cycle}: ${prior.reason}. Confira no Kit (Broadcasts → Scheduled, ` +
          `descrição "${buildStackEmailDescription(paths.cycle)}") e cancele lá se houver um agendado.`,
      );
    }
    const rec = prior.record;
    const sendAt = Date.parse(rec.sendAt);
    if (Number.isNaN(sendAt) || sendAt <= now().getTime() + STACK_EMAIL_CANCEL_MARGIN_MS) {
      return { kind: "ja-saiu", record: rec };
    }
    const kitConfigResult = deps.resolveKitConfig();
    if (!kitConfigResult.ok) throw new StackEmailGuardError(kitConfigResult.reason);
    const cancelError = await deleteBroadcastConfirmed(rec.broadcastId, deps, kitConfigResult.config);
    if (cancelError !== null) {
      throw new StackEmailIncidentError(
        `o e-mail agendado do ciclo ${paths.cycle} (broadcast ${rec.broadcastId}, ${formatStackEmailBrt(rec.sendAt)}) não ` +
          `pôde ser cancelado: ${cancelError}. Cancele AGORA no painel do Kit (Broadcasts → Scheduled).`,
        rec.broadcastId,
      );
    }
    deps.removeFile(paths.publishedPath);
    options.log(`broadcast ${rec.broadcastId} cancelado (exclusão conferida).`);
    return { kind: "cancelado", broadcastId: rec.broadcastId, sendAt: rec.sendAt };
  } finally {
    release();
  }
}

/** #15395: contrato do argv, validado antes de qualquer I/O (`--help` sai 0, argv inválido sai 2). */
export const STACK_EMAIL_CLI_SPEC: CliSpec = {
  script: "scripts/publish-circle-stack-email-kit.ts",
  booleans: ["send", "force"],
  values: ["publish-monday", "data-root"],
  errorExit: 2,
  usage: [
    "uso: npx tsx scripts/publish-circle-stack-email-kit.ts --publish-monday AAMMDD [--send] [--force] [--data-root <dir>] [--help | -h]",
    "",
    "Sem --send é dry-run (grava a prévia HTML, não chama o Kit). --send agenda o broadcast para daqui a 5 min.",
    "Flag desconhecida, argumento solto ou flag sem o valor esperado sai 2 sem rodar nada (#15395).",
  ].join("\n"),
};

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, STACK_EMAIL_CLI_SPEC);
  if (cliExit !== null) process.exit(cliExit);
  loadProjectEnv(ROOT);
  const publishMonday = getStringArg(argv, "publish-monday", { example: "261116" });
  if (!publishMonday) {
    process.stderr.write(
      "Uso: npx tsx scripts/publish-circle-stack-email-kit.ts --publish-monday AAMMDD [--send] [--force] [--data-root dir]\n",
    );
    process.exit(2);
  }
  const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);
  try {
    const res = await runCircleStackEmail({
      rootDir: ROOT,
      dataRoot: resolve(getStringArg(argv, "data-root") ?? ROOT),
      publishMonday,
      mode: hasFlag(argv, "send") ? { kind: "send", force: hasFlag(argv, "force") } : { kind: "dry-run" },
      log,
    });
    console.log(JSON.stringify(res));
  } catch (e) {
    log((e as Error).message);
    process.exit(e instanceof StackEmailGuardError ? 2 : 1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
