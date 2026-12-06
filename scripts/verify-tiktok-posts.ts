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
 * - erro de consulta (post não achado, HTTP) → nota, status intacto.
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

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import type { PostEntry, SocialPublished } from "./lib/social-published-store.ts";
import { parseArgsSimple as parseArgs, isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { classifyTikTokBufferPost } from "./lib/tiktok-carousel.ts";
import { defaultFetchBufferPost, resolveSocialPublishedPath, type BufferPostResponse, type FetchBufferPostFn } from "./verify-twitter-posts.ts";

/** Pure: entry atualizada a partir do `get_post` da Buffer. */
export function reconcileTikTokPost(entry: PostEntry, buffer: BufferPostResponse): PostEntry {
  if (buffer.queryError) return { ...entry, verification_note: `buffer_query_error: ${buffer.queryError}` };
  const verdict = classifyTikTokBufferPost({
    status: buffer.status ?? "",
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

export async function verifyTikTokPublished(
  published: SocialPublished,
  token: string,
  fetchPost: FetchBufferPostFn = defaultFetchBufferPost,
): Promise<{ updated: SocialPublished; changes: number }> {
  const posts: PostEntry[] = [];
  let changes = 0;
  for (const entry of published.posts) {
    const id = entry.buffer_post_id;
    if (entry.platform !== "tiktok" || entry.status !== "scheduled" || typeof id !== "string" || !id) {
      posts.push(entry);
      continue;
    }
    let next: PostEntry;
    try {
      next = reconcileTikTokPost(entry, await fetchPost(id, token));
    } catch (e) {
      next = { ...entry, verification_note: `buffer_api_error: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (next.status !== entry.status || next.verification_note !== entry.verification_note || next.url !== entry.url) changes++;
    posts.push(next);
  }
  return { updated: { ...published, posts }, changes };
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
  const published = JSON.parse(readFileSync(publishedPath, "utf8")) as SocialPublished;
  if (!published.posts.some((p) => p.platform === "tiktok" && p.status === "scheduled" && p.buffer_post_id)) {
    console.log("Nenhum post do TikTok agendado com id da Buffer — nada a conferir.");
    return;
  }
  const token = process.env.BUFFER_ACCESS_TOKEN;
  if (!token) {
    console.error("BUFFER_ACCESS_TOKEN ausente no .env — ver .env.example.");
    return 1;
  }
  const { updated, changes } = await verifyTikTokPublished(published, token);
  if (changes > 0) {
    writeFileSync(publishedPath, JSON.stringify(updated, null, 2) + "\n", "utf8");
    console.log(`✓ ${changes} post(s) do TikTok atualizados em ${publishedPath}`);
  } else {
    console.log("Nenhuma mudança de status do TikTok detectada.");
  }
}

if (isMainModule(import.meta.url)) {
  runCli(main);
}
