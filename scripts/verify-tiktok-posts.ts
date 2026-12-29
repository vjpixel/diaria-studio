/**
 * verify-tiktok-posts.ts (#14859)
 *
 * Conferência pós-envio dos carrosséis do TikTok (Buffer), análoga a
 * `verify-twitter-posts.ts` (#5766): para cada entry `tiktok` em `scheduled`
 * com `buffer_post_id`, consulta o post na API GraphQL da Buffer e aplica
 * `classifyTikTokBufferPost` (Fase 0 da #14859):
 *
 * - link público de POST do TikTok (`externalLink`) → `published` com a URL;
 * - `error`/`failed` na Buffer → `failed` com o motivo (vira achado no 0l);
 * - `sending`/`sent` SEM link → segue `scheduled`, com `verification_note`
 *   pedindo conferência na conta. O `status` da Buffer fica em `sending` com
 *   o post já no ar, então ele sozinho nunca prova publicação (#573);
 * - erro de consulta (post não achado, HTTP) → nota, status intacto;
 * - `draft`/`needs_approval` → nota explícita (o post não sai sozinho).
 *
 * Saída: 0 com o resumo (status mudou × só nota × consultas falhas); 2 com
 * "Buffer inacessível" quando houve 401/403 ou TODAS as consultas falharam.
 * A escrita é via `rewriteSocialPosts` (lock + rename), com a rede fora do lock.
 *
 * Por isso o `tiktok` segue em `FIRE_AND_FORGET_PLATFORMS`
 * (`scripts/lib/prev-social-status.ts`): enquanto não se confirmar numa
 * edição real que a Buffer devolve o `externalLink` dos posts de foto do
 * TikTok, um `scheduled` vencido não pode virar alarme diário. O `failed`
 * que este script grava já aparece no check 0l.
 *
 * Uso:
 *   npx tsx scripts/verify-tiktok-posts.ts --edition-dir data/editions/{AAMM}/{AAMMDD}/
 *   npx tsx scripts/verify-tiktok-posts.ts --published-path data/weekly/{AAMMDD}/06-weekly-published.json
 *
 * Requer `BUFFER_ACCESS_TOKEN` (carregado do `.env` pelo próprio script,
 * #6152). Só LÊ a Buffer; nunca cria nem altera post.
 */
import "dotenv/config";

import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { readSocialPublished, rewriteSocialPosts, type PostEntry, type SocialPublished } from "./lib/social-published-store.ts";
import { parseArgsSimple as parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { classifyTikTokBufferPost } from "./lib/tiktok-carousel.ts";
import { defaultFetchBufferPost, resolveSocialPublishedPath, type BufferPostResponse, type FetchBufferPostFn } from "./verify-twitter-posts.ts";
refuseDryRunEntrypoint(import.meta.url, "verify-tiktok-posts.ts"); // #17821

/** Pure: entry atualizada a partir do `get_post` da Buffer. */
export function reconcileTikTokPost(entry: PostEntry, buffer: BufferPostResponse): PostEntry {
  if (buffer.queryError) return { ...entry, verification_note: `buffer_query_error: ${buffer.queryError}` };
  // Resposta sem `status` não é um estado da Buffer: é consulta inconclusiva.
  if (!buffer.status) return { ...entry, verification_note: "buffer_query_error: resposta da Buffer sem status" };
  // `draft`/`needs_approval`: o post NÃO vai sair sozinho — nota explícita em
  // vez de seguir `scheduled` calado (silent-failure review da PR #14941).
  if (buffer.status === "draft" || buffer.status === "needs_approval") {
    return {
      ...entry,
      verification_note: `Buffer em '${buffer.status}': o post não sai sozinho — aprovar/agendar na Buffer ou repostar`,
    };
  }
  const verdict = classifyTikTokBufferPost({
    status: buffer.status,
    externalLink: buffer.externalLink ?? null,
    error: buffer.error?.message ?? null,
  });
  if (verdict.status === "published") {
    return {
      ...entry,
      status: "published",
      url: verdict.url,
      ...(buffer.sentAt ? { published_at: buffer.sentAt } : {}),
      failure_reason: undefined,
      verification_note: undefined,
    };
  }
  if (verdict.status === "failed") {
    return { ...entry, status: "failed", failure_reason: verdict.reason, verification_note: undefined };
  }
  return verdict.note ? { ...entry, verification_note: verdict.note } : entry;
}

/** Prefixos de nota que marcam consulta à Buffer que falhou (não é estado do post). */
const QUERY_ERROR_NOTE_RE = /^buffer_(query|api)_error: /;
/** HTTP 401/403 na consulta: token inválido/expirado, nenhuma consulta vale. */
const AUTH_ERROR_RE = /\bHTTP (401|403)\b/;

export interface VerifyTikTokResult {
  updated: SocialPublished;
  /** Entries cujo status/url mudou (published/failed). */
  changes: number;
  /** Entries que só ganharam/trocaram `verification_note` (status intacto). */
  notes: number;
  /** Entries consultadas na Buffer. */
  queried: number;
  /** Consultas que falharam (`buffer_query_error:`/`buffer_api_error:`). */
  queryErrors: number;
  /** Status HTTP de auth (401/403) visto em alguma consulta, ou null. */
  authError: number | null;
}

export async function verifyTikTokPublished(
  published: SocialPublished,
  token: string,
  fetchPost: FetchBufferPostFn = defaultFetchBufferPost,
): Promise<VerifyTikTokResult> {
  const posts: PostEntry[] = [];
  let changes = 0;
  let notes = 0;
  let queried = 0;
  let queryErrors = 0;
  let authError: number | null = null;
  for (const entry of published.posts) {
    const id = entry.buffer_post_id;
    if (entry.platform !== "tiktok" || entry.status !== "scheduled" || typeof id !== "string" || !id) {
      posts.push(entry);
      continue;
    }
    queried++;
    let next: PostEntry;
    try {
      next = reconcileTikTokPost(entry, await fetchPost(id, token));
    } catch (e) {
      next = { ...entry, verification_note: `buffer_api_error: ${e instanceof Error ? e.message : String(e)}` };
    }
    const note = typeof next.verification_note === "string" ? next.verification_note : "";
    if (QUERY_ERROR_NOTE_RE.test(note)) {
      queryErrors++;
      const m = AUTH_ERROR_RE.exec(note);
      if (m && authError === null) authError = Number(m[1]);
    }
    if (next.status !== entry.status || next.url !== entry.url) changes++;
    else if (next.verification_note !== entry.verification_note) notes++;
    posts.push(next);
  }
  return { updated: { ...published, posts }, changes, notes, queried, queryErrors, authError };
}

/**
 * Pure: código de saída e mensagem a partir do resultado. Buffer inacessível
 * (401/403, ou TODAS as consultas falharam) sai 2 com mensagem própria: o
 * "nada mudou" nesse caso não é conferência, é cegueira (silent-failure
 * review da PR #14941).
 */
export function summarizeVerifyTikTok(r: Pick<VerifyTikTokResult, "changes" | "notes" | "queried" | "queryErrors" | "authError">): {
  code: 0 | 2;
  message: string;
} {
  if (r.authError !== null) {
    return { code: 2, message: `Buffer inacessível (HTTP ${r.authError}) — token expirado? Renovar BUFFER_ACCESS_TOKEN; nenhum post do TikTok foi conferido.` };
  }
  if (r.queried > 0 && r.queryErrors === r.queried) {
    return { code: 2, message: `Buffer inacessível: as ${r.queried} consulta(s) do TikTok falharam (ver verification_note) — nada foi conferido.` };
  }
  const parts: string[] = [];
  if (r.changes > 0) parts.push(`${r.changes} post(s) do TikTok com status atualizado`);
  if (r.notes > 0) parts.push(`${r.notes} só com nota de conferência`);
  if (r.queryErrors > 0) parts.push(`${r.queryErrors} consulta(s) à Buffer falharam`);
  return { code: 0, message: parts.length ? `✓ ${parts.join("; ")}` : "Nenhuma mudança de status do TikTok detectada." };
}

/**
 * Pure: aplica no estado ATUAL do arquivo (relido sob lock) as entries
 * reconciliadas, casando por `buffer_post_id`. Só substitui a entry que ainda
 * está como estava na consulta (`scheduled`): escrita concorrente vence.
 */
export function mergeReconciledTikTok(current: PostEntry[], reconciled: PostEntry[]): PostEntry[] {
  const byId = new Map<string, PostEntry>();
  for (const p of reconciled) {
    if (p.platform === "tiktok" && typeof p.buffer_post_id === "string" && p.buffer_post_id) byId.set(p.buffer_post_id, p);
  }
  return current.map((p) => {
    const next = p.platform === "tiktok" && p.status === "scheduled" && typeof p.buffer_post_id === "string" ? byId.get(p.buffer_post_id) : undefined;
    return next ?? p;
  });
}

async function main(): Promise<number | void> {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = parseArgs(process.argv.slice(2));
  const editionDir = args["edition-dir"];
  const explicit = args["published-path"];
  if (!editionDir && !explicit) {
    console.error("Uso: verify-tiktok-posts.ts --edition-dir <path> | --published-path <arquivo>");
    return 1;
  }
  const publishedPath = explicit ? resolve(ROOT, explicit) : resolveSocialPublishedPath(ROOT, editionDir as string);
  if (!publishedPath || !existsSync(publishedPath)) {
    console.log("Nenhum registro de posts sociais encontrado — nada a conferir.");
    return;
  }
  const published = readSocialPublished(publishedPath);
  if (!published.posts.some((p) => p.platform === "tiktok" && p.status === "scheduled" && p.buffer_post_id)) {
    console.log("Nenhum post do TikTok agendado com id da Buffer — nada a conferir.");
    return;
  }
  const token = process.env.BUFFER_ACCESS_TOKEN;
  if (!token) {
    console.error("BUFFER_ACCESS_TOKEN ausente no .env — ver .env.example.");
    return 1;
  }
  // Rede fora do lock; a escrita relê o arquivo sob lock (rewriteSocialPosts).
  const result = await verifyTikTokPublished(published, token);
  if (result.changes + result.notes > 0) {
    const reconciled = result.updated.posts.filter((p) => p.platform === "tiktok");
    rewriteSocialPosts(publishedPath, (current) => mergeReconciledTikTok(current, reconciled));
  }
  const { code, message } = summarizeVerifyTikTok(result);
  if (code !== 0) {
    console.error(`verify-tiktok-posts: ${message}`);
    return code;
  }
  console.log(`${message}${result.changes + result.notes > 0 ? ` em ${publishedPath}` : ""}`);
}

if (isMainModule(import.meta.url)) {
  runCli(main);
}
