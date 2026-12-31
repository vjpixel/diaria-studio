/**
 * retry-instagram-first-comment.ts (#13759) — retenta o 1º comentário do
 * Reels do vertical (o link por edição, #13709) quando a entrada `instagram`
 * do registro tem `first_comment_pending`.
 *
 * Quem chama é o timer do Instagram no 300 (`scripts/shorts-instagram-timer.ts`),
 * uma vez por execução enquanto a pendência vale; também roda à mão:
 *
 *   npx tsx scripts/retry-instagram-first-comment.ts AAMMDD [--edition-dir DIR] [--dry-run]
 *
 * Saída: uma linha JSON no stdout com `action`:
 *   - `none`: nada pendente (exit 0);
 *   - `commented`: o comentário saiu e o registro ganhou `first_comment_id` (exit 0);
 *   - `failed`: a tentativa falhou e foi somada ao registro, ou (#13797) o
 *     registro não gravou antes de qualquer POST e a pendência segue igual,
 *     retentável; nos dois casos o timer tenta de novo (exit 1);
 *   - `exhausted` / `uncertain` / `invalid`: não tenta; só o editor resolve (exit 1);
 *   - `error` (#13803): exceção da rodada; o timer retenta e conta as seguidas (exit 1);
 *   - `dry-run`: o que faria (exit 0).
 *
 * Efeito público: posta UM comentário no Reels da edição. Lê e grava só a
 * entrada `instagram` do arquivo do registro que a contém (principal ou o do
 * timer), sob o lock do `updateShortEntry`.
 *
 * #13791: antes do POST grava a marca de envio (`sending` + `uncertain`, a
 * tentativa já somada); sem ela gravada, não comenta e sai `failed` não
 * esgotada (#13797: a pendência não mudou, o timer retenta). Se o registro não gravar
 * o resultado depois do POST, a marca fica, a saída é `uncertain` e a rodada
 * seguinte do timer só alarma, nunca comenta de novo.
 */

import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, parseArgs, refuseDryRunValue } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { editionDir as editionDirFor } from "./lib/edition-paths.ts";
import { loadResolvedFacebookPages } from "./lib/facebook-pages.ts";
import { loadShortsConfig, parseShortsPublishedFile, SHORTS_PUBLISHED_FILE, type ShortPublishedEntry } from "./lib/diaria/short-video.ts";
import {
  readShortsRegistryRaws,
  SHORTS_INSTAGRAM_TIMER_LEDGER_FILE,
  updateShortEntry,
  type ShortsRegistryWriter,
} from "./lib/diaria/shorts-published-store.ts";
import {
  applyFirstCommentAttempt,
  firstCommentRetryState,
  markFirstCommentSending,
  INSTAGRAM_FIRST_COMMENT_MAX_ATTEMPTS,
  type FirstCommentAttempt,
  type FirstCommentRetryState,
} from "./lib/diaria/instagram-first-comment-retry.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Resultado (a linha JSON do stdout). */
export type RetryFirstCommentResult =
  | { action: "none"; reason: string }
  | { action: "dry-run"; media_id: string; message: string; attempts: number }
  | { action: "commented"; media_id: string; comment_id: string; attempts: number }
  /** `not_recorded` (#13799): nada gravado nem postado nesta rodada; o timer conta as seguidas. */
  | { action: "failed"; media_id: string; message: string; error: string; attempts: number; max_attempts: number; exhausted: boolean; uncertain: boolean; not_recorded?: true }
  | { action: "exhausted" | "uncertain"; media_id: string; message: string; error: string; attempts: number; max_attempts: number }
  | { action: "invalid"; reason: string }
  /**
   * #13803: exceção da rodada (registro, lock, Graph lançando). A marca de envio
   * (#13791) protege a retentativa: se o POST chegou a rodar, ela ficou gravada e
   * a próxima execução só alarma. Por isso o timer lê como retentável, não stuck.
   */
  | { action: "error"; reason: string };

export interface RetryFirstCommentDeps {
  now: () => Date;
  /** Conta autora + token; `null` com o motivo quando não há credencial. */
  resolveAuthor: () => Promise<{ token: string; apiVersion: string } | { error: string }>;
  postComment: (mediaId: string, token: string, apiVersion: string, message: string) => Promise<FirstCommentAttempt>;
  /** Gravação da entrada sob o lock do registro; o default é `updateShortEntry` (o teste injeta a falha, #13791). */
  updateEntry?: typeof updateShortEntry;
}

/** Só os dois arquivos com escritor conhecido; cópia de conflito do sync não é gravada aqui. */
function writerOf(path: string): ShortsRegistryWriter | null {
  const name = basename(path);
  if (name === basename(SHORTS_PUBLISHED_FILE)) return "main";
  if (name === basename(SHORTS_INSTAGRAM_TIMER_LEDGER_FILE)) return "instagram-timer";
  return null;
}

/**
 * Pure-ish (I/O só do registro e dos deps): uma rodada da retentativa. Entre
 * as entradas `instagram` dos arquivos do registro, a com pendência decide;
 * sem pendência em nenhuma, ou com `first_comment_id` em alguma, nada a fazer.
 */
export async function retryInstagramFirstComment(dir: string, aammdd: string, dryRun: boolean, deps: RetryFirstCommentDeps): Promise<RetryFirstCommentResult> {
  const found: Array<{ path: string; entry: ShortPublishedEntry }> = [];
  for (const { path, raw } of readShortsRegistryRaws(dir)) {
    const entry = parseShortsPublishedFile(raw, aammdd, path).entries.find((e) => e.destination === "instagram");
    if (entry) found.push({ path, entry });
  }
  if (found.some((f) => f.entry.first_comment_id)) return { action: "none", reason: "o 1º comentário já está registrado" };
  const pendingHit = found.find((f) => f.entry.first_comment_pending !== undefined);
  if (!pendingHit) return { action: "none", reason: found.length ? "instagram sem 1º comentário pendente" : "instagram não registrado" };
  const state = firstCommentRetryState(pendingHit.entry);
  if (state.kind === "none") return { action: "none", reason: "instagram sem 1º comentário pendente" };
  if (state.kind === "invalid") return { action: "invalid", reason: state.reason };
  if (state.kind === "exhausted" || state.kind === "uncertain") {
    return { action: state.kind, media_id: state.mediaId, message: state.pending.message, error: state.pending.error, attempts: state.pending.attempts, max_attempts: INSTAGRAM_FIRST_COMMENT_MAX_ATTEMPTS };
  }
  const writer = writerOf(pendingHit.path);
  if (!writer) return { action: "invalid", reason: `a pendência está em ${basename(pendingHit.path)}, que não é o registro principal nem o do timer (cópia de conflito?): una o registro antes` };
  if (dryRun) return { action: "dry-run", media_id: state.mediaId, message: state.pending.message, attempts: state.pending.attempts };

  const update = deps.updateEntry ?? updateShortEntry;
  const sameMedia = (entry: ShortPublishedEntry): void => {
    if (entry.id !== state.mediaId) throw new Error(`a entrada instagram de ${basename(pendingHit.path)} mudou de mídia (${state.mediaId} → ${entry.id}) no meio da retentativa`);
  };
  // #13803: exceção ao resolver a conta (config, páginas, rede na Graph) conta como a
  // tentativa sem credencial: grava, soma e esgota como ela, nunca vira `invalid` (stuck)
  // com a pendência ainda retentável.
  let author: Awaited<ReturnType<RetryFirstCommentDeps["resolveAuthor"]>>;
  try {
    author = await deps.resolveAuthor();
  } catch (e) {
    author = { error: `falha ao resolver a conta autora (${(e as Error).message})` };
  }
  let attempt: FirstCommentAttempt;
  if ("error" in author) {
    attempt = { ok: false, error: `sem credencial do Instagram: ${author.error}` };
  } else {
    // #13791: a marca vai ao registro ANTES do POST; se não gravar, nada é postado.
    // #13799: o estado que a marca recusou (pendência já incerta ou ilegível) não é
    // falha de gravação: é o registro dizendo que não dá para comentar.
    // `as`: a atribuição acontece dentro do callback, que o TS não acompanha.
    let refused = null as Exclude<FirstCommentRetryState, { kind: "retry" }> | null;
    try {
      update(dir, aammdd, writer, "instagram", (entry) => {
        sameMedia(entry);
        const now = firstCommentRetryState(entry);
        if (now.kind !== "retry") {
          refused = now;
          throw new Error("a pendência mudou antes da marca de envio");
        }
        return markFirstCommentSending(entry, deps.now());
      });
    } catch (e) {
      if (refused) return refusedByRegistry(state.mediaId, refused);
      // #13797: nada foi gravado nem postado, a pendência segue retentável; a saída
      // é `failed` não esgotada (alarme `first-comment`: o timer tenta de novo), nunca
      // `invalid`, que o timer lê como `first-comment-stuck` ("comente à mão").
      return notRecorded(state.mediaId, state.pending, `a marca de envio não gravou no registro (${(e as Error).message}); nada foi postado`);
    }
    attempt = await deps.postComment(state.mediaId, author.token, author.apiVersion, state.pending.message);
  }
  let updated: ShortPublishedEntry;
  try {
    updated = update(dir, aammdd, writer, "instagram", (entry) => {
      sameMedia(entry);
      return applyFirstCommentAttempt(entry, attempt, deps.now());
    });
  } catch (e) {
    // Nada postado: a pendência segue como estava e retentável (#13797).
    if ("error" in author) return notRecorded(state.mediaId, state.pending, `${attempt.ok ? "" : attempt.error}; o registro não gravou a tentativa (${(e as Error).message})`);
    // #13791: o POST rodou e o resultado não gravou; a marca de envio fica e a próxima rodada só alarma.
    const what = attempt.ok ? `o comentário SAIU (id ${attempt.id})` : `a tentativa falhou (${attempt.error})`;
    return {
      action: "uncertain",
      media_id: state.mediaId,
      message: state.pending.message,
      error: `${what}, mas o registro não gravou o resultado (${(e as Error).message}): fica a marca de envio, sem retentativa automática; confira os comentários do post antes de comentar à mão (#13791)`,
      attempts: state.pending.attempts + 1,
      max_attempts: INSTAGRAM_FIRST_COMMENT_MAX_ATTEMPTS,
    };
  }
  if (attempt.ok) return { action: "commented", media_id: state.mediaId, comment_id: attempt.id, attempts: state.pending.attempts + 1 };
  const attempts = updated.first_comment_pending?.attempts ?? state.pending.attempts + 1;
  return {
    action: "failed",
    media_id: state.mediaId,
    message: state.pending.message,
    error: attempt.error,
    attempts,
    max_attempts: INSTAGRAM_FIRST_COMMENT_MAX_ATTEMPTS,
    exhausted: attempts >= INSTAGRAM_FIRST_COMMENT_MAX_ATTEMPTS,
    uncertain: attempt.uncertain === true,
  };
}

/**
 * #13797: a rodada não postou e o registro não mudou (a gravação lançou antes
 * de qualquer efeito). A pendência continua com as mesmas tentativas e
 * retentável, então a saída é `failed` não esgotada e não incerta, que o timer
 * traduz no alarme `first-comment` ("o timer tenta de novo sozinho").
 */
function notRecorded(mediaId: string, pending: { message: string; attempts: number }, error: string): RetryFirstCommentResult {
  return {
    action: "failed",
    media_id: mediaId,
    message: pending.message,
    error,
    attempts: pending.attempts,
    max_attempts: INSTAGRAM_FIRST_COMMENT_MAX_ATTEMPTS,
    exhausted: false,
    uncertain: false,
    // #13799: o timer conta as rodadas seguidas assim e escala para `first-comment-stuck`.
    not_recorded: true,
  };
}

/**
 * #13799: entre a leitura e a marca de envio o registro mudou (outra rodada, a
 * CLI à mão sem o lock do timer): a pendência já está incerta, esgotada,
 * ilegível ou resolvida. Nada foi postado; a saída diz o estado real, e não
 * `failed` retentável, que o timer anunciaria como "tento de novo".
 */
function refusedByRegistry(mediaId: string, now: Exclude<FirstCommentRetryState, { kind: "retry" }>): RetryFirstCommentResult {
  if (now.kind === "none") return { action: "none", reason: "o 1º comentário deixou de estar pendente no registro durante a retentativa" };
  if (now.kind === "invalid") return { action: "invalid", reason: now.reason };
  return {
    action: now.kind,
    media_id: mediaId,
    message: now.pending.message,
    error: `o registro mudou durante a retentativa (outra execução gravou a pendência como ${now.kind}); nada foi postado nesta. Último erro: ${now.pending.error || "?"}`,
    attempts: now.pending.attempts,
    max_attempts: INSTAGRAM_FIRST_COMMENT_MAX_ATTEMPTS,
  };
}

async function defaultDeps(): Promise<RetryFirstCommentDeps> {
  // Import tardio: o publish-shorts carrega o .env e a Graph; o teste injeta os deps.
  const ps = await import("./publish-shorts.ts");
  return {
    now: () => new Date(),
    resolveAuthor: async () => {
      const config = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
      const { pages, apiVersion } = loadResolvedFacebookPages(ROOT, config);
      const igApiVersion = process.env.INSTAGRAM_API_VERSION || apiVersion;
      const cfg = loadShortsConfig(config);
      const author = await ps.resolveInstagramAuthor(ps.defaultGraphDeps, cfg.instagramAuthorPage, pages, igApiVersion, {
        igUserId: process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID ?? "",
        token: process.env.INSTAGRAM_ACCESS_TOKEN ?? "",
      });
      return author.ready ? { token: author.token, apiVersion: igApiVersion } : { error: author.reason };
    },
    postComment: async (mediaId, token, apiVersion, message) => {
      const r = await ps.postInstagramReelFirstComment(ps.defaultGraphDeps, mediaId, token, apiVersion, message);
      return r.ok ? { ok: true, id: r.id } : { ok: false, error: r.error, ...(r.uncertain ? { uncertain: true } : {}) };
    },
  };
}

export async function main(argv: string[] = process.argv.slice(2), depsIn?: RetryFirstCommentDeps): Promise<number> {
  if (refuseDryRunValue(argv, "retry-instagram-first-comment")) return 2; // #17711
  const { values, flags, positional } = parseArgs(argv);
  const aammdd = positional[0];
  if (!aammdd || !/^\d{6}$/.test(aammdd)) {
    console.error("uso: retry-instagram-first-comment.ts AAMMDD [--edition-dir DIR] [--dry-run]");
    return 2;
  }
  const dir = resolve(values["edition-dir"] ?? join(ROOT, editionDirFor(aammdd)));
  const deps = depsIn ?? (await defaultDeps());
  let result: RetryFirstCommentResult;
  try {
    result = await retryInstagramFirstComment(dir, aammdd, flags.has("dry-run"), deps);
  } catch (e) {
    // #13803: era `invalid`, que o timer lia como `first-comment-stuck` ("comente à mão")
    // com a pendência ainda retentável: a hora seguinte postava um 2º comentário.
    result = { action: "error", reason: (e as Error).message };
  }
  console.log(JSON.stringify(result));
  return result.action === "none" || result.action === "commented" || result.action === "dry-run" ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error("retry-instagram-first-comment:", e instanceof Error ? e.message : e) });
}
