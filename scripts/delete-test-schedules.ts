/**
 * delete-test-schedules.ts (#1058)
 *
 * Deleta todos os posts agendados de uma edição de teste — Facebook (Graph API
 * DELETE) + LinkedIn (Worker `DELETE /queue/:key`). Atualiza
 * 06-social-published.json marcando cada entry como `status: deleted`.
 *
 * Uso:
 *   npx tsx scripts/delete-test-schedules.ts --edition-dir data/editions/260510/
 *   npx tsx scripts/delete-test-schedules.ts --edition-dir ... --platform facebook
 *   npx tsx scripts/delete-test-schedules.ts --edition-dir ... --platform linkedin
 *   npx tsx scripts/delete-test-schedules.ts --edition-dir ... --dry-run
 *
 * Pré-requisitos:
 *   - credencial da página de cada entry FB (#10458): a `diaria` usa
 *     FACEBOOK_PAGE_ACCESS_TOKEN (fallback ~/.config/diaria/.fb-credentials.json); as
 *     outras, a env var declarada em publishing.social.facebook.pages. Cada
 *     post é deletado com o token DA PÁGINA dele.
 *   - DIARIA_LINKEDIN_CRON_URL + DIARIA_LINKEDIN_CRON_TOKEN no env (LinkedIn)
 *
 * Background: /diaria-test --with-publish cria posts agendados pra +10 dias
 * que precisam ser deletados antes da data agendada. Antes deste script o
 * cleanup era manual (Node ad-hoc + 9× wrangler kv key delete).
 *
 * Origem: run /diaria-test 260510 (2026-05-10) — 12 posts cleanup manual.
 *
 * @uso-manual: cancelar os posts de Facebook e LinkedIn agendados por uma edição de teste
 */

import { loadProjectEnv } from "./lib/env-loader.ts";
loadProjectEnv();

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgsSimple, assertSimpleArgValues, applyCliAction, isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { facebookGraphIdForEntry } from "./lib/facebook-publish-retry.ts";
import {
  readSocialPublished,
  type PostEntry,
} from "./lib/social-published-store.ts";
import {
  loadResolvedFacebookPages,
  resolveFacebookPageForEntry,
  socialEntryKey,
  type ResolvedFacebookPage,
} from "./lib/facebook-pages.ts"; // #10458
import { resolveSocialWorkerToken, resolveSocialWorkerUrlFromRoot } from "./lib/worker-queue-client.ts"; // #14062
import { META_GRAPH_VERSION } from "./lib/shared/meta-graph.ts"; // #14124

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface DeleteResult {
  platform: "facebook" | "linkedin";
  destaque: string;
  subtype?: string;
  /** #10458 — página do Facebook (só `platform: "facebook"`). */
  page?: string;
  identifier: string; // fb_post_id ou worker_queue_key
  status: "deleted" | "skipped" | "failed" | "dry_run";
  reason?: string;
  http_status?: number;
}

/**
 * #10458: páginas do Facebook com credencial resolvida (helper único). Config
 * ausente/ilegível → fallback de compat (só a `diaria`); config de páginas
 * inválido → lista vazia (cada entry FB falha com `unknown_fb_page`, sem
 * derrubar o cleanup do LinkedIn).
 */
function loadFbPages(): { pages: ResolvedFacebookPage[]; apiVersion: string; error?: string } {
  let config: unknown = {};
  try {
    config = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
  } catch {
    // fallback de compat
  }
  try {
    return loadResolvedFacebookPages(ROOT, config);
  } catch (e) {
    return { pages: [], apiVersion: META_GRAPH_VERSION, error: (e as Error).message };
  }
}

/**
 * Pure (#10458): marca como `deleted` as entries cujos posts foram deletados.
 * A chave inclui a página (`socialEntryKey`) — sem isso, deletar o post da
 * #memeLab marcaria também a entry da `diaria` do mesmo destaque.
 */
export function markDeletedEntries(
  posts: PostEntry[],
  results: Array<Pick<DeleteResult, "status" | "platform" | "destaque" | "subtype" | "page">>,
  now: string,
): PostEntry[] {
  const deletedKeys = new Set(results.filter((r) => r.status === "deleted").map((r) => socialEntryKey(r)));
  return posts.map((p) =>
    deletedKeys.has(socialEntryKey(p))
      ? { ...p, status: "deleted" as const, deleted_at: now, deleted_reason: "test_mode_cleanup" }
      : p,
  );
}

/** Pure (#16507): quais entries o cleanup apaga. */
export function selectDeleteTargets<T extends { status: string; is_test?: unknown; platform: string }>(
  posts: readonly T[],
  opts: { requireIsTest: boolean; platform: "all" | "facebook" | "linkedin" },
): T[] {
  return posts.filter((p) => {
    if (p.status === "deleted") return false;
    // #1056 safety: por default só deleta entries com is_test:true.
    // Sem essa proteção, rodar este script numa edição real (não-test) deletaria
    // todos os posts agendados. Pra forçar, passar --no-require-is-test.
    if (opts.requireIsTest && p.is_test !== true) return false;
    if (opts.platform === "all") return true;
    return p.platform === opts.platform;
  });
}

function resolveLinkedinWorkerUrl(): string {
  // #14062: env vazia cai pro config (forma `if (fromEnv)` de sempre).
  return resolveSocialWorkerUrlFromRoot(ROOT, { emptyEnvFallsThrough: true });
}

export async function deleteFbPost(
  fbPostId: string,
  pageToken: string,
  apiVersion: string,
  /** #16600: compõe o id do post quando o registro tem o id cru da foto (#3816). */
  pageId?: string,
  fetchImpl: typeof fetch = fetch,
  /** #16582: vídeo é apagado pelo id cru. */
  entry: object = {},
): Promise<{ ok: boolean; httpStatus: number; body?: string }> {
  // Token vai no header Authorization, nunca na query string (#7779).
  const url = `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(facebookGraphIdForEntry(entry, fbPostId, pageId))}`;
  const res = await fetchImpl(url, { method: "DELETE", headers: { Authorization: `Bearer ${pageToken}` } });
  const body = await res.text();
  return { ok: res.ok, httpStatus: res.status, body: body.slice(0, 300) };
}

export async function deleteLinkedinKey(
  workerUrl: string,
  token: string,
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; httpStatus: number; body?: string }> {
  // /queue/:key requer URL-encoding do key (contém `:` e timestamps)
  const url = workerUrl.replace(/\/+$/, "") + "/queue/" + encodeURIComponent(key);
  const res = await fetchImpl(url, {
    method: "DELETE",
    headers: { "X-Diaria-Token": token },
  });
  const body = await res.text();
  return { ok: res.ok, httpStatus: res.status, body: body.slice(0, 300) };
}

/**
 * #14304: exportado para teste. `--dry-run`/`--no-require-is-test` antes de
 * `--platform` não podem mais engolir o valor (antes `platform` caía em "all"
 * e apagava Facebook E LinkedIn); `--platform`/`--edition-dir` sem valor
 * são recusados em vez de cair no default.
 */
export function parseArgs(argv: string[]): {
  editionDir: string | null;
  platform: "all" | "facebook" | "linkedin";
  dryRun: boolean;
  requireIsTest: boolean;
} {
  const parsed = parseArgsSimple(argv);
  assertSimpleArgValues(argv, parsed, ["platform", "edition-dir"]);
  const editionDir = parsed["edition-dir"] ?? null;

  let platform: "all" | "facebook" | "linkedin" = "all";
  if (parsed["platform"] !== undefined) {
    const v = parsed["platform"];
    if (v === "facebook" || v === "linkedin") platform = v;
    else throw new Error(`--platform deve ser facebook ou linkedin (got '${v}')`);
  }

  const dryRun = argv.includes("--dry-run");
  // #1056 — safety: by default só deleta entries com is_test:true. Pra forçar
  // deletar tudo (perigoso), passar --no-require-is-test.
  const requireIsTest = !argv.includes("--no-require-is-test");

  return { editionDir, platform, dryRun, requireIsTest };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number | void> {
  // #17456: flag desconhecida (ou `--help`) apagava os agendamentos.
  const exit = applyCliAction(argv, {
    script: "scripts/delete-test-schedules.ts",
    booleans: ["dry-run", "require-is-test", "no-require-is-test"],
    values: ["edition-dir", "platform"],
    errorExit: 2,
    usage: "uso: delete-test-schedules.ts --edition-dir <path> [--platform facebook|linkedin] [--dry-run] [--no-require-is-test] [--help | -h]\nSem --dry-run APAGA agendamentos no Facebook e no LinkedIn.",
  });
  if (exit !== null) return exit;
  const args = parseArgs(argv);
  if (!args.editionDir) {
    console.error(
      "Uso: delete-test-schedules.ts --edition-dir <path> [--platform facebook|linkedin] [--dry-run]",
    );
    return 2;
  }

  const editionDir = resolve(ROOT, args.editionDir);
  const internalPath = resolve(editionDir, "_internal", "06-social-published.json");
  const rootPath = resolve(editionDir, "06-social-published.json");
  const publishedPath = existsSync(internalPath)
    ? internalPath
    : existsSync(rootPath)
      ? rootPath
      : null;
  if (!publishedPath) {
    console.error(`[delete-test-schedules] arquivo não encontrado:\n  ${internalPath}\n  ${rootPath}`);
    return 2;
  }

  const published = readSocialPublished(publishedPath);
  const targets = selectDeleteTargets(published.posts, args);

  if (targets.length === 0) {
    const skipReason = args.requireIsTest
      ? "nenhum post com is_test:true pra deletar (use --no-require-is-test pra desabilitar safety)"
      : "nenhum post pra deletar";
    console.log(JSON.stringify({ deleted: [], skipped: [], message: skipReason }, null, 2));
    return;
  }

  console.error(`[delete-test-schedules] ${targets.length} posts pra deletar (dry_run=${args.dryRun}, require_is_test=${args.requireIsTest})`);

  const results: DeleteResult[] = [];
  const fb = loadFbPages();
  if (fb.error) console.error(`[delete-test-schedules] config de páginas do Facebook inválido: ${fb.error}`);
  const liWorkerUrl = resolveLinkedinWorkerUrl();
  const liToken = resolveSocialWorkerToken();

  for (const post of targets) {
    const subtype = (post.subtype as string | undefined) ?? "main";
    if (post.platform === "facebook") {
      const fbPostId = (post.fb_post_id as string | undefined) ?? "";
      const pageRes = resolveFacebookPageForEntry(post, fb.pages); // #10458
      const base = { platform: "facebook" as const, destaque: post.destaque, subtype, page: pageRes.slug };
      if (!fbPostId) {
        results.push({ ...base, identifier: "(no fb_post_id)", status: "skipped", reason: "no_fb_post_id" });
        continue;
      }
      if (args.dryRun) {
        results.push({ ...base, identifier: fbPostId, status: "dry_run" });
        continue;
      }
      if (!pageRes.ok) {
        results.push({ ...base, identifier: fbPostId, status: "failed", reason: pageRes.reason });
        continue;
      }
      try {
        const r = await deleteFbPost(fbPostId, pageRes.page.token, fb.apiVersion, pageRes.page.pageId, fetch, post);
        results.push({
          ...base,
          identifier: fbPostId, status: r.ok ? "deleted" : "failed",
          http_status: r.httpStatus, reason: r.ok ? undefined : r.body,
        });
      } catch (e) {
        results.push({ ...base, identifier: fbPostId, status: "failed", reason: (e as Error).message });
      }
      continue;
    }
    if (post.platform === "linkedin") {
      const queueKey = (post.worker_queue_key as string | undefined) ?? "";
      if (!queueKey) {
        results.push({
          platform: "linkedin", destaque: post.destaque, subtype,
          identifier: "(no worker_queue_key)", status: "skipped", reason: "no_worker_queue_key",
        });
        continue;
      }
      if (args.dryRun) {
        results.push({
          platform: "linkedin", destaque: post.destaque, subtype,
          identifier: queueKey, status: "dry_run",
        });
        continue;
      }
      if (!liWorkerUrl || !liToken) {
        results.push({
          platform: "linkedin", destaque: post.destaque, subtype,
          identifier: queueKey, status: "failed", reason: "missing_worker_creds",
        });
        continue;
      }
      try {
        const r = await deleteLinkedinKey(liWorkerUrl, liToken, queueKey);
        results.push({
          platform: "linkedin", destaque: post.destaque, subtype,
          identifier: queueKey, status: r.ok ? "deleted" : "failed",
          http_status: r.httpStatus, reason: r.ok ? undefined : r.body,
        });
      } catch (e) {
        results.push({
          platform: "linkedin", destaque: post.destaque, subtype,
          identifier: queueKey, status: "failed", reason: (e as Error).message,
        });
      }
    }
  }

  // Atualizar 06-social-published.json com deleted_at em entries deletadas
  if (!args.dryRun) {
    const now = new Date().toISOString();
    const updated = markDeletedEntries(published.posts, results, now);
    writeFileSync(publishedPath, JSON.stringify({ posts: updated }, null, 2) + "\n", "utf8");
  }

  // Sumário
  const summary = {
    total: results.length,
    deleted: results.filter((r) => r.status === "deleted").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    failed: results.filter((r) => r.status === "failed").length,
    dry_run: results.filter((r) => r.status === "dry_run").length,
  };
  console.log(JSON.stringify({ summary, results }, null, 2));

  if (summary.failed > 0) return 1;
}

if (isMainModule(import.meta.url)) {
  // #9911: runCli grava process.exitCode (process.exit depois de fetch sai 127 no Windows).
  runCli(main, { onError: (e) => console.error("Fatal error:", e) });
}
