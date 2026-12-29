#!/usr/bin/env npx tsx
/**
 * reschedule-edition-destaque.ts (#15225)
 *
 * Move o horário de um destaque já agendado em LinkedIn (inclusive documento),
 * Instagram, Threads e Facebook, e atualiza `06-social-published.json`.
 *
 *   npx tsx scripts/reschedule-edition-destaque.ts --reschedule AAMMDD \
 *     --destaque d2 --at 15:00 [--dry-run] [--registrar-buffer]
 *
 * X e TikTok moram no Buffer: mover lá primeiro e passar `--registrar-buffer`
 * para o registro local refletir o novo horário (o script não chama o Buffer).
 *
 * @uso-manual: mover o horário de um destaque já agendado
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { isMainModule, parseArgs, refuseDryRunValue } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { editionDir } from "./lib/edition-paths.ts";
import { appendSocialPosts, readSocialPublished, type PostEntry } from "./lib/social-published-store.ts";
import {
  cancelWorkerQueueEntryConditional,
  postToWorkerQueue,
  resolveSocialWorkerToken,
  resolveSocialWorkerUrlFromRoot,
} from "./lib/worker-queue-client.ts";
import { loadResolvedFacebookPages, resolveFacebookPageForEntry } from "./lib/facebook-pages.ts";
import { deleteFacebookScheduledPost } from "./lib/weekly-social-reschedule.ts";
import { selectSocialCardImageFile } from "./lib/select-social-card-image.ts";
import {
  executeDestaqueReschedule,
  planDestaqueReschedule,
  toBrtIso,
  type FbRepostMedia,
  type QueueListItem,
  type RescheduleDeps,
} from "./lib/edition-destaque-reschedule.ts";
import { lookupFacebookPostPresence, resolveGraphPostId } from "./lib/facebook-publish-retry.ts";
import { assertFacebookStillScheduled, defaultGraphDeps, rescheduleFacebookScheduledVideo } from "./publish-shorts/facebook.ts"; // #16582
import { CORTE_LIFECYCLE_MIN_LEAD_MS } from "./lib/diaria/short-corte-lifecycle.ts";
import { dispatchFacebookPost, loadPublicImagesFile, planFacebookRepost } from "./publish-facebook.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** #16600: compõe ANTES de filtrar, senão o próprio post, gravado na outra
 *  forma (crua ou composta), sobra entre os "outros". */
export function otherGraphPostIds(
  posts: ReadonlyArray<PostEntry>,
  postId: string,
  compose: (id: string) => string,
): string[] {
  const self = compose(postId);
  return posts
    .map((p) => p.fb_post_id)
    .filter((id): id is string => typeof id === "string")
    .map(compose)
    .filter((id) => id !== self);
}

/**
 * #16582: mídia do post do Facebook a recriar, no formato do ORIGINAL (mesma
 * decisão do `publish-facebook.ts --reschedule`). Lança antes de qualquer
 * escrita quando não dá para repetir (carrossel ilustrado sem manifesto,
 * slides ou card ausentes).
 */
export function fbRepostMedia(dir: string, entry: PostEntry): FbRepostMedia {
  const images = loadPublicImagesFile(resolve(dir, "06-public-images.json")).images;
  const plan = planFacebookRepost(entry, dir, images);
  if ("error" in plan) throw new Error(plan.error);
  if (plan.format === "video") return { format: "video" };
  if (plan.format === "carousel") return { format: "carousel", urls: plan.urls };
  const image = resolve(dir, selectSocialCardImageFile(dir, entry.destaque as "d1"));
  if (!existsSync(image)) throw new Error(`card ausente: ${image}`);
  return { format: "photo" };
}

export function buildDeps(dir: string, publishedPath: string): RescheduleDeps {
  const workerUrl = resolveSocialWorkerUrlFromRoot(ROOT);
  const token = resolveSocialWorkerToken();
  const config = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
  const { pages, apiVersion } = loadResolvedFacebookPages(ROOT, config);
  const fbPage = (slug: string) => {
    const r = resolveFacebookPageForEntry({ page: slug }, pages);
    if (!r.ok) throw new Error(`Facebook ${slug}: ${r.reason}`);
    return r.page;
  };
  const worker = () => {
    if (!workerUrl || !token) throw new Error("Worker não configurado (DIARIA_LINKEDIN_CRON_URL/TOKEN).");
    return workerUrl;
  };
  const fbFetch: typeof fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  // #16600: foto única agendada é gravada com o id cru (#3816); o nó `photo`
  // não tem `message`. Toda chamada à Graph usa o id composto.
  const graphId = (slug: string, postId: string): string => resolveGraphPostId(postId, fbPage(slug).pageId);
  const otherPostIds = (slug: string, postId: string): string[] =>
    otherGraphPostIds(readSocialPublished(publishedPath).posts, postId, (id) => graphId(slug, id));
  return {
    listQueue: async () => {
      const res = await fetch(`${worker().replace(/\/+$/, "")}/list`, {
        headers: { "X-Diaria-Token": token },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Worker /list HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const body = (await res.json()) as { items?: QueueListItem[] };
      if (!Array.isArray(body.items)) throw new Error("Worker /list sem `items`");
      return body.items;
    },
    enqueue: (payload) => postToWorkerQueue(worker(), token, payload, 2, "reschedule-edition-destaque"),
    cancel: (key) => cancelWorkerQueueEntryConditional(worker(), token, key),
    fbMessage: async (slug, rawId) => {
      const postId = graphId(slug, rawId);
      const res = await fetch(`https://graph.facebook.com/${apiVersion}/${encodeURIComponent(postId)}?fields=message`, {
        headers: { Authorization: `Bearer ${fbPage(slug).token}` },
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await res.json()) as { message?: string };
      if (!res.ok || !body.message) throw new Error(`Facebook GET ${postId} sem message (HTTP ${res.status}).`);
      return body.message;
    },
    fbMedia: (entry) => fbRepostMedia(dir, entry),
    fbCheckVideo: (slug, videoId) =>
      assertFacebookStillScheduled(defaultGraphDeps, fbPage(slug), apiVersion, videoId, CORTE_LIFECYCLE_MIN_LEAD_MS),
    fbRescheduleVideo: (slug, videoId, at) =>
      rescheduleFacebookScheduledVideo(defaultGraphDeps, fbPage(slug), apiVersion, videoId, at),
    fbPublish: async (slug, destaque, message, at, media) => {
      const image = resolve(dir, selectSocialCardImageFile(dir, destaque as "d1"));
      const page = fbPage(slug);
      const outcome = await dispatchFacebookPost({
        pageId: page.pageId,
        pageToken: page.token,
        apiVersion,
        caption: message,
        scheduledAt: at,
        imagePath: image,
        carouselImageUrls: media.format === "carousel" ? media.urls : null,
        label: `facebook:${slug}/${destaque}`,
      });
      if (outcome.kind !== "created") return { kind: outcome.kind, reason: outcome.reason };
      const id = outcome.result.post_id || outcome.result.id;
      return { kind: "created", id, url: `https://www.facebook.com/${page.pageId}/posts/${id}` };
    },
    fbPresence: (slug, postId, scheduledAt) => {
      const page = fbPage(slug);
      return lookupFacebookPostPresence({
        pageId: page.pageId,
        pageToken: page.token,
        apiVersion,
        postId: graphId(slug, postId),
        scheduledUnix: Math.floor(Date.parse(scheduledAt) / 1000),
        otherPostIds: otherPostIds(slug, postId),
        fetchImpl: fbFetch,
      });
    },
    fbDelete: (slug, postId, scheduledAt) => {
      const page = fbPage(slug);
      const context = { pageId: page.pageId, scheduledAt, otherPostIds: otherPostIds(slug, postId) };
      return deleteFacebookScheduledPost(postId, page.token, apiVersion, context, fbFetch);
    },
    record: (entry) => appendSocialPosts(publishedPath, [entry]),
    now: () => new Date(),
    log: (line) => console.log(line),
  };
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  if (refuseDryRunValue(argv, "reschedule-edition-destaque")) return 2; // #17711
  const { values, flags } = parseArgs(argv);
  const { reschedule: aammdd, destaque, at } = values;
  if (!aammdd || !destaque || !at || !/^d[1-3]$/.test(destaque)) {
    console.error("Uso: reschedule-edition-destaque.ts --reschedule AAMMDD --destaque d1|d2|d3 --at HH:MM [--dry-run] [--registrar-buffer]");
    return 1;
  }
  const dir = resolve(ROOT, editionDir(aammdd));
  const publishedPath = resolve(dir, "_internal/06-social-published.json");
  if (!existsSync(publishedPath)) {
    console.error(`Registro ausente: ${publishedPath}`);
    return 1;
  }
  const posts = readSocialPublished(publishedPath).posts;
  const { moves, manual, linkedinParentAt } = planDestaqueReschedule(posts, destaque, at, new Date());
  for (const m of moves) console.log(`PLANO ${m.entry.platform}/${destaque}: ${m.entry.scheduled_at} => ${m.newAt}`);
  // Roda mesmo sem moves: o comentário do vídeo pode ter ficado de uma rodada interrompida.
  const videoComment =
    destaque === "d1" && linkedinParentAt ? { keyPrefix: `d1-video-comment-${aammdd}-`, parentAt: linkedinParentAt } : undefined;
  if (!flags.has("dry-run") && (moves.length > 0 || videoComment)) {
    await executeDestaqueReschedule(moves, buildDeps(dir, publishedPath), videoComment);
  }

  for (const p of manual) {
    const date = toBrtIso(Date.parse(p.scheduled_at as string)).slice(0, 10);
    const newAt = `${date}T${at}:00-03:00`;
    if (Date.parse(p.scheduled_at as string) === Date.parse(newAt)) continue;
    if (flags.has("registrar-buffer") && !flags.has("dry-run")) {
      appendSocialPosts(publishedPath, [{ ...p, scheduled_at: newAt }]);
      console.log(`REGISTRO ${p.platform}/${destaque} => ${newAt} (confira que foi movido ${p.platform === "youtube" ? "no YouTube Studio" : p.platform === "linkedin" ? "no LinkedIn" : "no Buffer"})`);
    } else if (p.route === "linkedin_guiado") {
      console.log(`MANUAL linkedin/${destaque}: mover o vídeo no compositor da página para ${newAt} e re-rodar com --registrar-buffer.`);
    } else if (p.platform === "youtube") {
      console.log(`MANUAL youtube/${destaque}: mover o Short no YouTube Studio (${String(p.url)}) para ${newAt} e re-rodar com --registrar-buffer.`);
    } else {
      console.log(
        `MANUAL ${p.platform}/${destaque}: mover no Buffer (post ${String(p.buffer_post_id)}) para ${newAt} e re-rodar com --registrar-buffer.`,
      );
    }
  }
  return 0;
}

if (isMainModule(import.meta.url)) {
  loadProjectEnv();
  void runCli(async () => {
    process.exitCode = await main();
  });
}
