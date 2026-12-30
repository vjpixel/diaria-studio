#!/usr/bin/env node
/**
 * scripts/publish-apoio-semanal-kit.ts (#17315)
 *
 * Resumo semanal dos apoiadores, domingo 09:00 BRT, pelo Kit (broadcast
 * `public: false`) para a tag de quem marcou o resumo na página do apoiador.
 * A regra da seleção está em `lib/apoio-semanal.ts`.
 *
 * O editor revisa antes: `--send` só roda depois do sim no gate do
 * `/diaria-pacote-semanal`, nunca por task, e envia o rascunho revisado
 * (`draft.html` + `draft.json`), sem montar outro. Ajuste do editor se faz
 * nesses dois arquivos; rodar sem flag de novo só refaz a prévia a partir
 * deles. `--rebuild` monta outro rascunho e recusa se este foi ajustado.
 *
 * O `sha` que a prévia imprime amarra o envio ao que o editor viu: `--send`
 * exige o mesmo valor em `--sha` e recusa se o rascunho mudou depois.
 *
 * Uso:
 *   npx tsx scripts/publish-apoio-semanal-kit.ts [--saturday AAMMDD] [--rebuild]   # rascunho + prévia, sem Kit
 *   npx tsx scripts/publish-apoio-semanal-kit.ts --send --sha {sha da prévia}   # sync da tag + broadcast
 *   npx tsx scripts/publish-apoio-semanal-kit.ts --avisar-pendente     # e-mail ao editor se a semana não foi aprovada
 *   npx tsx scripts/publish-apoio-semanal-kit.ts --pular               # o editor deixou a semana de fora: sem aviso, --send recusa
 *   npx tsx scripts/publish-apoio-semanal-kit.ts --reabrir             # desfaz --pular, só a pedido do editor
 *
 * `--saturday` default = o sábado mais recente (hoje, se for sábado). Com
 * `apoio_preferencias.semanal.enabled = false`, `--send` sai 0 sem nenhuma
 * chamada ao Kit.
 *
 * Idempotente por semana: `data/apoio-semanal/{sábado}/published.json`. Um
 * registro `pending` (parou entre o pedido e a confirmação) recusa até alguém
 * conferir Broadcasts no Kit e apagar o arquivo.
 *
 * Saída: 0 ok/nada a fazer · 1 falha (um broadcast pode existir: ver a
 * mensagem) · 2 recusa antes de criar.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, isMainModule, parseArgs, refuseDryRun } from "./lib/cli-args.ts";
import { resolveKitConfig, type KitConfig } from "./lib/kit-config.ts";
import { getBroadcast, KitApiError, listAllBroadcasts } from "./lib/kit-client.ts";
import { checkKitScheduled } from "./lib/kit-scheduled-reread.ts";
import {
  assertNoCorruptedText,
  buildTagFilter,
  createBroadcast,
  deleteBroadcast,
  type CreateBroadcastInput,
} from "./lib/kit-broadcasts.ts";
import { findKitBroadcastsByDescription, isKitCreateCertainlyNotApplied } from "./lib/kit-create-reconcile.ts";
import { verifyAudienceFilter } from "./lib/shared/kit-audience-verification.ts";
import { KIT_APOIO_SEMANAL_DESCRIPTION_PREFIX } from "./lib/shared/kit-extra-send.ts";
import {
  ApoioPreferenciasError,
  loadApoioPreferenciasConfig,
  withApoioPrefFooter,
  type PrefStoreDeps,
} from "./lib/apoio-preferencias-store.ts";
import type { KitApoioTagSyncDeps } from "./lib/kit-apoio-tag-sync.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { sendPushNotification } from "./lib/push-notify.ts";
import { resolveEditionDir } from "./lib/find-current-edition.ts";
import { formatAAMMDD, parseAAMMDD } from "./lib/weekly-linkedin-cycle.ts";
import { matchPostsToWindow, type ClickWindowPost } from "./lib/weekly-linkedin-clicks.ts";
import {
  findDraftIntentionalErrorLeaks,
  findScopedIntentionalErrorLeaks,
  formatIntentionalErrorAdvisory,
  formatIntentionalErrorLeaks,
  loadWindowIntentionalErrors,
  readReviewedMdScrubbed,
} from "./lib/intentional-error-scrub.ts";
import {
  apoioSemanalSendAt,
  apoioSemanalWindow,
  renderApoioSemanalEmail,
  selectApoioSemanal,
} from "./lib/apoio-semanal.ts";
import { syncApoioSemanalTag } from "./sync-apoio-semanal-tag-kit.ts";
import { loadUnifiedPostsForRanking } from "./select-linkedin-weekly.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[publish-apoio-semanal-kit]";

/** Recusa antes de criar qualquer coisa (exit 2). */
export class ApoioSemanalGuardError extends Error {}

export interface ApoioSemanalDeps {
  createBroadcast: (input: CreateBroadcastInput, config?: KitConfig) => Promise<{ id: number }>;
  getBroadcast: (
    id: number,
    config?: KitConfig,
  ) => Promise<{ subscriber_filter?: unknown; status?: string; send_at?: string | null; public?: unknown }>;
  deleteBroadcast: (id: number, config?: KitConfig) => Promise<void>;
  listBroadcasts: (config?: KitConfig) => Promise<{
    broadcasts: Array<{ id: number; description?: string | null }>;
    truncated: boolean;
  }>;
  resolveKitConfig: () => ReturnType<typeof resolveKitConfig>;
  loadPosts: (rootDir: string) => ReturnType<typeof loadUnifiedPostsForRanking>;
  syncDeps?: KitApoioTagSyncDeps;
  prefDeps?: PrefStoreDeps;
}

const defaultDeps: ApoioSemanalDeps = {
  createBroadcast,
  getBroadcast,
  deleteBroadcast,
  listBroadcasts: (config) => listAllBroadcasts({ config }),
  resolveKitConfig,
  loadPosts: (rootDir) =>
    loadUnifiedPostsForRanking(join(rootDir, "data/beehiiv-cache/posts"), join(rootDir, "data/kit-cache/broadcasts")),
};

export interface ApoioSemanalRunOptions {
  rootDir: string;
  saturday: string;
  send: boolean;
  /** Descarta o rascunho existente e monta outro (só sem `send`). */
  rebuild?: boolean;
  /** `sha` da prévia aprovada; obrigatório com `send`. */
  sha?: string;
  log: (msg: string) => void;
  now?: () => Date;
  deps?: Partial<ApoioSemanalDeps>;
}

export type ApoioSemanalResult =
  | { kind: "desligado" }
  | { kind: "dry-run"; previewPath: string; subject: string; porClique: boolean; sha: string; sendAt: string }
  | { kind: "ja-enviado"; broadcastId: number }
  | { kind: "sem-destinatarios" }
  | { kind: "agendado"; broadcastId: number; sendAt: string; members: number };

/** Data de hoje em Brasília, à meia-noite local (para comparar com AAMMDD). */
function hojeBrt(now: Date): Date {
  const d = new Date(now.getTime() - 3 * 3600_000);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** O sábado mais recente, contando hoje. */
export function defaultSaturday(now: Date): string {
  const d = hojeBrt(now);
  return formatAAMMDD(new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 1) % 7)));
}

interface Draft {
  subject: string;
  previewText: string;
  porClique: boolean;
  html: string;
  /** `draftSha` do rascunho como a máquina o montou: outro valor = o editor ajustou. */
  autoSha?: string;
}

export const draftSha = (d: Pick<Draft, "subject" | "previewText" | "html">): string =>
  createHash("sha256").update(JSON.stringify([d.subject, d.previewText, d.html])).digest("hex").slice(0, 16);

/** Texto visível do rascunho; desfaz as entidades que `apoio-semanal.ts` escreve. */
function htmlToText(html: string): string {
  const entidades: Record<string, string> = { lt: "<", gt: ">", quot: '"', "#39": "'", "#123": "{", "#125": "}", amp: "&" };
  return html.replace(/<[^>]*>/g, "\n").replace(/&(lt|gt|quot|#39|#123|#125|amp);/g, (_, e: string) => entidades[e]);
}

/** Horário do envio: domingo 09:00 BRT ou, se já passou, daqui a 5 minutos. */
function resolveSendAt(saturday: string, now: Date): string {
  const agendado = apoioSemanalSendAt(saturday);
  return Date.parse(agendado) > now.getTime() ? agendado : new Date(now.getTime() + 5 * 60_000).toISOString();
}

const weekDir = (rootDir: string, saturday: string) => join(rootDir, "data/apoio-semanal", saturday);

/** `null` = sem rascunho. Rascunho pela metade ou sem assunto recusa. */
function readDraft(dir: string): Draft | null {
  const [metaPath, htmlPath] = [join(dir, "draft.json"), join(dir, "draft.html")];
  if (!existsSync(metaPath)) return null;
  let meta: Partial<Draft>;
  let html: string;
  try {
    meta = JSON.parse(readFileSync(metaPath, "utf8"));
    html = readFileSync(htmlPath, "utf8");
  } catch (e) {
    throw new ApoioSemanalGuardError(`rascunho ilegível em ${dir} (${(e as Error).message}). Apague draft.json para montar outro.`);
  }
  const { subject, previewText, porClique, autoSha } = meta;
  if (typeof subject !== "string" || !subject.trim() || typeof previewText !== "string" || !html.trim()) {
    throw new ApoioSemanalGuardError(`rascunho incompleto em ${dir}: faltam assunto, texto de prévia ou corpo. Apague draft.json para montar outro.`);
  }
  return { subject, previewText, porClique: porClique === true, html, autoSha };
}

function buildDraft(opts: ApoioSemanalRunOptions, loadPosts: ApoioSemanalDeps["loadPosts"]): Draft {
  const editionsRootDir = join(opts.rootDir, "data/editions");
  const window = apoioSemanalWindow(opts.saturday);
  const editions = window.flatMap((date) => {
    const dir = resolveEditionDir(editionsRootDir, date);
    return existsSync(join(dir, "02-reviewed.md")) ? [{ date, md: readReviewedMdScrubbed(dir, date) }] : [];
  });
  if (editions.length === 0) {
    throw new ApoioSemanalGuardError(`nenhuma edição com 02-reviewed.md na janela ${window.join(", ")}.`);
  }
  if (editions.length < window.length) {
    const fora = window.filter((d) => !editions.some((e) => e.date === d));
    opts.log(`AVISO: sem 02-reviewed.md para ${fora.join(", ")}: o resumo sai sem essa(s) edição(ões).`);
  }
  const windowPosts: Map<string, ClickWindowPost> = matchPostsToWindow(loadPosts(opts.rootDir), window);
  const sel = selectApoioSemanal(editions, windowPosts);
  if (!sel.porClique) {
    opts.log("AVISO: clique em metade das edições ou menos: destaques = D1 das mais recentes, sem falar em cliques.");
  }
  const email = renderApoioSemanalEmail(sel, opts.saturday);
  const { blocking, advisory } = findScopedIntentionalErrorLeaks(email.segments, loadWindowIntentionalErrors(editionsRootDir, window));
  if (advisory.length > 0) opts.log(`AVISO: ${formatIntentionalErrorAdvisory(advisory, "resumo semanal")}`);
  if (blocking.length > 0) throw new ApoioSemanalGuardError(formatIntentionalErrorLeaks(blocking, "resumo semanal"));
  return { subject: email.subject, previewText: email.previewText, porClique: sel.porClique, html: email.html };
}

export async function runApoioSemanal(opts: ApoioSemanalRunOptions): Promise<ApoioSemanalResult> {
  const deps: ApoioSemanalDeps = { ...defaultDeps, ...opts.deps };
  const now = (opts.now ?? (() => new Date()))();
  const { log, saturday } = opts;
  const config = loadApoioPreferenciasConfig(opts.rootDir);
  if (opts.send && !config.semanal.enabled) {
    log("resumo semanal desligado (apoio_preferencias.semanal.enabled = false): nada enviado.");
    return { kind: "desligado" };
  }
  assertSaturday(saturday);
  const sat = parseAAMMDD(saturday)!;
  const dir = weekDir(opts.rootDir, saturday);

  if (!opts.send) {
    // O rascunho existente pode já ter ajuste do editor: só `--rebuild` o troca.
    let draft = readDraft(dir);
    if (draft && opts.rebuild) {
      if (existsSync(join(dir, "published.json"))) {
        throw new ApoioSemanalGuardError(`a semana ${saturday} já tem registro de envio: --rebuild recusado.`);
      }
      if (draft.autoSha !== draftSha(draft)) {
        throw new ApoioSemanalGuardError(`o rascunho em ${dir} foi ajustado: --rebuild o descartaria. Rode sem a flag, ou apague draft.json para recomeçar.`);
      }
      draft = null;
    }
    mkdirSync(dir, { recursive: true });
    if (semanaPulada(opts.rootDir, saturday)) {
      log(`AVISO: a semana ${saturday} está fora por decisão do editor (pulada.json): --send vai recusar.`);
    }
    if (draft) {
      log("rascunho existente mantido (use --rebuild para montar outro).");
      const pares = loadWindowIntentionalErrors(join(opts.rootDir, "data/editions"), apoioSemanalWindow(saturday));
      const texto = [draft.subject, draft.previewText, htmlToText(draft.html)].join("\n");
      const { blocking, advisory } = findDraftIntentionalErrorLeaks(texto, pares);
      if (advisory.length > 0) log(`AVISO: ${formatIntentionalErrorAdvisory(advisory, "resumo semanal")}`);
      if (blocking.length > 0) throw new ApoioSemanalGuardError(formatIntentionalErrorLeaks(blocking, "resumo semanal"));
    } else {
      draft = buildDraft(opts, deps.loadPosts);
      const { html, ...meta } = { ...draft, autoSha: draftSha(draft) };
      writeFileAtomic(join(dir, "draft.html"), html);
      writeFileAtomic(join(dir, "draft.json"), JSON.stringify(meta, null, 2) + "\n");
    }
    const previewPath = join(dir, "preview.html");
    writeFileAtomic(previewPath, withApoioPrefFooter(opts.rootDir, draft.html, log));
    return { kind: "dry-run", previewPath, subject: draft.subject, porClique: draft.porClique, sha: draftSha(draft), sendAt: resolveSendAt(saturday, now) };
  }

  // De sexta (véspera) a domingo: antes a semana não fechou; depois o resumo está velho.
  const dias = Math.round((hojeBrt(now).getTime() - sat.getTime()) / 86_400_000);
  if (dias < -1 || dias > 1) {
    throw new ApoioSemanalGuardError(`o sábado ${saturday} está fora da janela de envio (sexta a domingo dessa semana).`);
  }

  mkdirSync(dir, { recursive: true });
  const recordPath = join(dir, "published.json");
  const lockPath = join(dir, ".lock");
  try {
    closeSync(openSync(lockPath, "wx"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    throw new ApoioSemanalGuardError(`outro envio desta semana em andamento ou morreu no meio (lock ${lockPath}).`);
  }
  try {
    if (existsSync(recordPath)) {
      const prior = JSON.parse(readFileSync(recordPath, "utf8")) as { status?: string; broadcastId?: unknown };
      if (prior.status === "sent" && typeof prior.broadcastId === "number") {
        log(`semana ${saturday} já enviada (broadcast ${prior.broadcastId}).`);
        return { kind: "ja-enviado", broadcastId: prior.broadcastId };
      }
      throw new ApoioSemanalGuardError(
        `${recordPath} não confirma o envio (status ${String(prior.status)}): confira Broadcasts no Kit e só então apague o arquivo.`,
      );
    }
    if (semanaPulada(opts.rootDir, saturday)) {
      throw new ApoioSemanalGuardError(
        `o editor deixou a semana ${saturday} de fora (pulada.json): --send recusado. Só a pedido dele, rode --reabrir --saturday ${saturday}.`,
      );
    }
    const email = readDraft(dir);
    if (!email) throw new ApoioSemanalGuardError(`sem rascunho revisado em ${dir}: rode sem --send e leve a prévia ao editor.`);
    if (!opts.sha || opts.sha !== draftSha(email)) {
      throw new ApoioSemanalGuardError(
        `o rascunho atual não é o que o editor aprovou (--sha ${opts.sha || "ausente"}): refaça a prévia e leve ao gate.`,
      );
    }
    const kit = deps.resolveKitConfig();
    if (!kit.ok) throw new ApoioSemanalGuardError(kit.reason);

    const sync = await syncApoioSemanalTag({
      rootDir: opts.rootDir,
      push: true,
      log,
      config: kit.config,
      deps: deps.syncDeps,
      prefDeps: deps.prefDeps,
    });
    if (!sync || sync.tagId === null || sync.failed > 0 || sync.aborted || sync.blastRadiusBlocked) {
      throw new ApoioSemanalGuardError("o sync da tag do resumo semanal não terminou limpo: nada criado.");
    }
    // Contagem pelo diff aplicado: a listagem da tag do Kit atrasa minutos.
    const members = sync.diff.unchanged.length + sync.diff.toAdd.length;
    if (members === 0) {
      log("ninguém marcou o resumo semanal: nada a enviar.");
      // Só para o aviso de revisão pendente: não impede um novo --send.
      writeFileAtomic(join(dir, "sem-destinatarios.json"), JSON.stringify({ at: now.toISOString() }) + "\n");
      return { kind: "sem-destinatarios" };
    }

    const description = `${KIT_APOIO_SEMANAL_DESCRIPTION_PREFIX}${saturday}`;
    const existing = await findKitBroadcastsByDescription(description, () => deps.listBroadcasts(kit.config));
    if (existing.matches.length > 0 || existing.truncated) {
      throw new ApoioSemanalGuardError(
        existing.matches.length > 0
          ? `o Kit já tem broadcast "${description}" (${existing.matches.map((b) => b.id).join(", ")}) sem registro local.`
          : "listagem de broadcasts do Kit truncada: não dá para garantir que a semana não foi enviada.",
      );
    }

    const sendAt = resolveSendAt(saturday, now);
    const filter = buildTagFilter(sync.tagId);
    const input: CreateBroadcastInput = {
      subject: email.subject,
      preview_text: email.previewText,
      content: withApoioPrefFooter(opts.rootDir, email.html, log),
      description,
      send_at: sendAt,
      subscriber_filter: filter,
      public: false,
    };
    assertNoCorruptedText(input);
    writeFileAtomic(recordPath, JSON.stringify({ status: "pending", attemptedAt: now.toISOString() }) + "\n");
    let id: number;
    try {
      ({ id } = await deps.createBroadcast(input, kit.config));
    } catch (e) {
      if (isKitCreateCertainlyNotApplied(e)) rmSync(recordPath, { force: true });
      throw e;
    }

    let motivo: string | null = null;
    try {
      const reread = await deps.getBroadcast(id, kit.config);
      const audience = verifyAudienceFilter(reread.subscriber_filter, filter);
      const schedule = checkKitScheduled(reread, sendAt);
      if (audience.verified !== true) motivo = `audiência não confirmada (${audience.reason})`;
      else if (!schedule.ok) motivo = `não ficou agendado (${schedule.reason})`;
      else if (reread.public === true) motivo = "ficou público";
      else if (schedule.warning) log(`AVISO: ${schedule.warning}`);
    } catch (e) {
      motivo = `releitura falhou (${(e as Error).message})`;
    }
    if (motivo !== null) {
      try {
        await deps.deleteBroadcast(id, kit.config);
        await deps.getBroadcast(id, kit.config).then(
          () => {
            throw new Error("ainda existe após o DELETE");
          },
          (e) => {
            if (!(e instanceof KitApiError && e.status === 404)) throw e;
          },
        );
      } catch (e) {
        writeFileAtomic(recordPath, JSON.stringify({ status: "cancel-failed", broadcastId: id, reason: motivo }) + "\n");
        throw new Error(`broadcast ${id}: ${motivo} e o cancelamento falhou (${(e as Error).message}). APAGUE no Kit antes de ${sendAt}.`);
      }
      rmSync(recordPath, { force: true });
      throw new Error(`broadcast ${id}: ${motivo}. Cancelado; nada será enviado.`);
    }
    writeFileAtomic(
      recordPath,
      JSON.stringify({ status: "sent", broadcastId: id, sendAt, subject: email.subject, members }, null, 2) + "\n",
    );
    return { kind: "agendado", broadcastId: id, sendAt, members };
  } finally {
    rmSync(lockPath, { force: true });
  }
}

function assertSaturday(saturday: string): void {
  if (parseAAMMDD(saturday)?.getDay() !== 6) throw new ApoioSemanalGuardError(`--saturday "${saturday}" não é um sábado (AAMMDD).`);
}

const puladaPath = (rootDir: string, saturday: string) => join(weekDir(rootDir, saturday), "pulada.json");
const semanaPulada = (rootDir: string, saturday: string): boolean => existsSync(puladaPath(rootDir, saturday));

/** O editor deixou o resumo fora da semana: silencia o aviso e faz `--send` recusar até `reabrirSemana`. */
export function pularSemana(rootDir: string, saturday: string): void {
  assertSaturday(saturday);
  if (existsSync(join(weekDir(rootDir, saturday), "published.json"))) {
    throw new ApoioSemanalGuardError(`a semana ${saturday} já tem registro de envio: para não sair, cancele o broadcast no Kit.`);
  }
  mkdirSync(weekDir(rootDir, saturday), { recursive: true });
  writeFileAtomic(puladaPath(rootDir, saturday), JSON.stringify({ at: new Date().toISOString() }) + "\n");
}

/** Desfaz `pularSemana`; não envia nada. */
export function reabrirSemana(rootDir: string, saturday: string): void {
  assertSaturday(saturday);
  rmSync(puladaPath(rootDir, saturday), { force: true });
}

type SendPush = typeof sendPushNotification;

/** E-mail ao editor quando a semana não foi aprovada. `true` = avisou. */
export async function avisarPendente(
  opts: { rootDir: string; saturday: string; log: (msg: string) => void; sendPush?: SendPush },
): Promise<boolean> {
  const { rootDir, saturday, log } = opts;
  assertSaturday(saturday);
  if (!loadApoioPreferenciasConfig(rootDir).semanal.enabled) {
    log("resumo semanal desligado: nada a avisar.");
    return false;
  }
  const dir = weekDir(rootDir, saturday);
  const recordPath = join(dir, "published.json");
  let status = "ausente";
  if (existsSync(recordPath)) {
    try {
      status = String((JSON.parse(readFileSync(recordPath, "utf8")) as { status?: unknown }).status);
    } catch {
      status = "ilegível";
    }
  }
  const resolvida = ["sem-destinatarios.json", "pulada.json"].some((f) => existsSync(join(dir, f)));
  if (status === "sent" || (status === "ausente" && resolvida)) {
    log(`semana ${saturday} resolvida: nada a avisar.`);
    return false;
  }
  const body =
    status === "ausente"
      ? `O resumo semanal dos apoiadores (semana do sábado ${saturday}) ainda não foi aprovado e não vai sair sem a sua revisão.\n\n` +
        `Para sair domingo às 09:00, rode /diaria-pacote-semanal ${saturday}.`
      : `O registro do resumo semanal ${saturday} não confirma o envio (status ${status}). Confira Broadcasts no Kit antes de tentar de novo.`;
  const res = await (opts.sendPush ?? sendPushNotification)(
    {
      subject:
        status === "ausente"
          ? "[diar.ia.br] Resumo semanal dos apoiadores espera a sua revisão"
          : "[diar.ia.br] Confira no Kit: envio do resumo semanal não confirmado",
      body,
    },
    { platformConfigPath: join(rootDir, "platform.config.json") },
  );
  if (!res.ok) throw new Error(`aviso de revisão pendente não enviado: ${res.error}`);
  log(`aviso de revisão pendente enviado (${saturday}).`);
  return true;
}

export const CLI_SPEC: CliSpec = {
  script: "scripts/publish-apoio-semanal-kit.ts",
  booleans: ["send", "rebuild", "avisar-pendente", "pular", "reabrir", "dry-run"],
  values: ["saturday", "sha"],
  usage: [
    "uso: npx tsx scripts/publish-apoio-semanal-kit.ts [--saturday AAMMDD] [--rebuild | --send --sha SHA | --avisar-pendente | --pular | --reabrir] [--help | -h]",
    "",
    "Sem --send só grava o rascunho e a prévia, sem tocar o Kit. Flag desconhecida sai 2 sem rodar nada.",
  ].join("\n"),
};

export async function main(rootDir: string = ROOT, argv: string[] = process.argv.slice(2)): Promise<number> {
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) return cliExit === 0 ? 0 : 2;
  loadProjectEnv(rootDir);
  const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);
  const { values } = parseArgs(argv);
  const modos = ["send", "rebuild", "avisar-pendente", "pular", "reabrir"].filter((f) => hasFlag(argv, f));
  if (modos.length > 1) {
    log(`ERRO: use uma flag por vez (${modos.map((m) => `--${m}`).join(", ")}).`);
    return 2;
  }
  const saturday = values["saturday"] ?? defaultSaturday(new Date());
  try {
    if (modos[0] === "avisar-pendente") {
      console.log(JSON.stringify({ kind: "aviso", avisou: await avisarPendente({ rootDir, saturday, log }) }));
      return 0;
    }
    if (modos[0] === "pular") {
      pularSemana(rootDir, saturday);
      console.log(JSON.stringify({ kind: "pulada", saturday }));
      return 0;
    }
    if (modos[0] === "reabrir") {
      reabrirSemana(rootDir, saturday);
      console.log(JSON.stringify({ kind: "reaberta", saturday }));
      return 0;
    }
    const result = await runApoioSemanal({
      rootDir,
      saturday,
      send: modos[0] === "send",
      rebuild: modos[0] === "rebuild",
      sha: values["sha"],
      log,
    });
    console.log(JSON.stringify(result));
    return 0;
  } catch (e) {
    log(`ERRO: ${(e as Error).message}`);
    return e instanceof ApoioSemanalGuardError || e instanceof ApoioPreferenciasError ? 2 : 1;
  }
}

if (isMainModule(import.meta.url)) {
  if (refuseDryRun(process.argv.slice(2), "publish-apoio-semanal-kit", ["send", "avisar-pendente", "pular", "reabrir"])) process.exit(2);
  main().then((code) => process.exit(code));
}
