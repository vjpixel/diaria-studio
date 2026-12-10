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
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { isMainModule, parseArgs } from "./lib/cli-args.ts";
import { editionDir } from "./lib/edition-paths.ts";
import { appendSocialPosts, readSocialPublished } from "./lib/social-published-store.ts";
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
  type QueueListItem,
  type RescheduleDeps,
} from "./lib/edition-destaque-reschedule.ts";
import { publishPhoto } from "./publish-facebook.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function buildDeps(dir: string, publishedPath: string): RescheduleDeps {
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
  return {
    listQueue: async () => {
      const res = await fetch(`${worker().replace(/\/+$/, "")}/list`, {
        headers: { "X-Diaria-Token": token },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Worker /list HTTP ${res.status}`);
      const body = (await res.json()) as { items?: QueueListItem[] };
      if (!Array.isArray(body.items)) throw new Error("Worker /list sem `items`");
      return body.items;
    },
    enqueue: (payload) => postToWorkerQueue(worker(), token, payload, 2, "reschedule-edition-destaque"),
    cancel: (key) => cancelWorkerQueueEntryConditional(worker(), token, key),
    fbMessage: async (slug, postId) => {
      const res = await fetch(`https://graph.facebook.com/${apiVersion}/${encodeURIComponent(postId)}?fields=message`, {
        headers: { Authorization: `Bearer ${fbPage(slug).token}` },
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await res.json()) as { message?: string };
      if (!res.ok || !body.message) throw new Error(`Facebook GET ${postId} sem message (HTTP ${res.status}).`);
      return body.message;
    },
    fbPublish: async (slug, destaque, message, at) => {
      const image = resolve(dir, selectSocialCardImageFile(dir, destaque as "d1"));
      if (!existsSync(image)) throw new Error(`card ausente: ${image}`);
      const page = fbPage(slug);
      const r = await publishPhoto(page.pageId, page.token, apiVersion, image, message, at);
      const id = r.post_id || r.id;
      return { id, url: `https://www.facebook.com/${page.pageId}/posts/${id}` };
    },
    fbDelete: (slug, postId) => deleteFacebookScheduledPost(postId, fbPage(slug).token, apiVersion),
    record: (entry) => appendSocialPosts(publishedPath, [entry]),
    now: () => new Date(),
    log: (line) => console.log(line),
  };
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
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
  const { moves, manual } = planDestaqueReschedule(posts, destaque, at, new Date());
  for (const m of moves) console.log(`PLANO ${m.entry.platform}/${destaque}: ${m.entry.scheduled_at} => ${m.newAt}`);
  if (!flags.has("dry-run") && moves.length > 0) await executeDestaqueReschedule(moves, buildDeps(dir, publishedPath));

  for (const p of manual) {
    const date = toBrtIso(Date.parse(p.scheduled_at as string)).slice(0, 10);
    const newAt = `${date}T${at}:00-03:00`;
    if (p.scheduled_at === newAt) continue;
    if (flags.has("registrar-buffer") && !flags.has("dry-run")) {
      appendSocialPosts(publishedPath, [{ ...p, scheduled_at: newAt }]);
      console.log(`REGISTRO ${p.platform}/${destaque} => ${newAt} (confira que foi movido no Buffer)`);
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
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("Erro:", err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
