/**
 * publish-destaque-short.ts (#16582) — o vídeo único aprovado do destaque do
 * dia (`/diaria-carrossel`) agendado como Short no @diariabr, fora da
 * comparação do teste de formatos. Sem vídeo aprovado, não faz nada.
 *
 * Não é o vertical do editor (`publish-shorts.ts`): o registro daqui é a entry
 * `platform: "youtube"` de `06-social-published.json`. No máximo 1 por edição.
 * A entry é reivindicada ANTES do envio (`send_unknown`): execução dupla ou
 * processo morto no upload nunca sobem um segundo Short.
 *
 * Upload pela YouTube Data API (`videos.insert` com `status.publishAt`,
 * https://developers.google.com/youtube/v3/docs/videos/insert), no horário do
 * destaque na grade social.
 *
 * Uso: npx tsx scripts/publish-destaque-short.ts --edition-dir DIR [--dry-run]
 * Exit 0 = agendado, já registrado ou nada a fazer; 1 = falhou ou ficou incerto.
 */
import { loadProjectEnv } from "./lib/env-loader.ts";
loadProjectEnv();

import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, applyCliAction, refuseDryRunValue, type CliSpec } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { resolveEditionDirArgOrExit } from "./lib/resolve-edition-dir-arg.ts";
import { resolveNarrativeVideo } from "./lib/narrative-carousel.ts";
import { safeFetch, readBytesCapped } from "./lib/safe-fetch.ts";
import { rewriteSocialPosts, appendSocialPosts, readSocialPublished, RESUME_SKIP_STATUSES, type PostEntry } from "./lib/social-published-store.ts";
import { computeScheduledAt } from "./compute-social-schedule.ts";
import { isNoVideoEdition } from "./lib/diaria/d1-no-video.ts";
import { parseDestaques } from "./lib/destaques-parse.ts";
import { readReviewedMdScrubbed } from "./lib/intentional-error-scrub.ts";
import { sanitizeForYouTube, stripInlineMarkdown } from "./lib/diaria/youtube-video.ts";
import { defaultYouTubeUploadDeps, missingYouTubeCredentials, type YouTubeUploadDeps } from "./lib/diaria/youtube-upload.ts";
import { YOUTUBE_DESTAQUE_SHORT_UTM } from "./lib/shared/utm-registry.ts";
import { publishYouTubeShort } from "./publish-shorts/youtube.ts";
import { extractPostText } from "./publish-threads.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const YOUTUBE_TITLE_MAX = 100;
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const CLI_SPEC: CliSpec = { script: "scripts/publish-destaque-short.ts", booleans: ["dry-run"], values: ["edition-dir"] };

/** Primeiro destaque (D1..D3) com vídeo aprovado. */
export function pickDestaqueVideo(editionDir: string): { destaque: "d1" | "d2" | "d3"; url: string } | null {
  for (const destaque of ["d1", "d2", "d3"] as const) {
    const video = resolveNarrativeVideo(editionDir, destaque);
    if (video) return { destaque, url: video.url };
  }
  return null;
}

/** Link da edição com a campanha própria deste Short (ver `YOUTUBE_DESTAQUE_SHORT_UTM`). */
function destaqueShortUrl(editionUrl: string, aammdd: string): string {
  const u = new URL(editionUrl);
  u.searchParams.set("utm_source", YOUTUBE_DESTAQUE_SHORT_UTM.source);
  u.searchParams.set("utm_medium", YOUTUBE_DESTAQUE_SHORT_UTM.medium);
  u.searchParams.set("utm_campaign", `${YOUTUBE_DESTAQUE_SHORT_UTM.campaignPrefix}${aammdd}`);
  return u.toString();
}

export interface DestaqueShortInput {
  editionDir: string;
  publishedPath: string;
  config: Parameters<typeof computeScheduledAt>[0]["config"];
  env: Record<string, string | undefined>;
  deps?: YouTubeUploadDeps;
  fetchVideo?: (url: string) => Promise<Buffer>;
  dryRun?: boolean;
}

export type DestaqueShortResult =
  | { status: "skip"; reason: string }
  | { status: "dry_run"; destaque: string; title: string; description: string; scheduledAt: string }
  | { status: "done"; entry: PostEntry; warnings: string[] };

export async function downloadVideo(url: string): Promise<Buffer> {
  const res = await safeFetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`download do vídeo HTTP ${res.status}`);
  }
  const { bytes, truncated } = await readBytesCapped(res, MAX_VIDEO_BYTES);
  if (truncated) throw new Error("vídeo acima de 200 MB");
  return Buffer.from(bytes);
}

export async function publishDestaqueShort(input: DestaqueShortInput): Promise<DestaqueShortResult> {
  const { editionDir, publishedPath } = input;
  const picked = pickDestaqueVideo(editionDir);
  if (!picked) return { status: "skip", reason: "sem vídeo aprovado nesta edição" };
  const taken = (p: PostEntry) => p.platform === "youtube" && RESUME_SKIP_STATUSES.has(p.status);
  // `send_unknown` sai como resultado (exit 1) até alguém conferir o canal.
  const registered = (p: PostEntry): DestaqueShortResult =>
    p.status === "send_unknown"
      ? { status: "done", entry: p, warnings: ["Short em estado incerto: conferir o canal; nada foi enviado nesta rodada"] }
      : { status: "skip", reason: `Short já registrado (${p.destaque}, ${p.status})` };
  const already = readSocialPublished(publishedPath).posts.find(taken);
  if (already) return registered(already);

  const { destaque, url } = picked;
  const aammdd = basename(resolve(editionDir));
  const reviewed = parseDestaques(readReviewedMdScrubbed(editionDir, aammdd)).find((d) => d.n === Number(destaque.slice(1)));
  if (!reviewed) throw new Error(`02-reviewed.md sem o destaque ${destaque}`);
  const title = sanitizeForYouTube(stripInlineMarkdown(reviewed.title)).slice(0, YOUTUBE_TITLE_MAX).trim();
  const urlFile = resolve(editionDir, "_internal", "05-edition-url.txt");
  const editionUrl = existsSync(urlFile) ? readFileSync(urlFile, "utf8").trim() : "";
  if (!editionUrl) throw new Error("_internal/05-edition-url.txt ausente: o Short sairia sem o link da edição");
  const text = extractPostText(readFileSync(resolve(editionDir, "03-social.md"), "utf8"), destaque, editionUrl);
  if (!text) throw new Error(`'# Curto' sem ${destaque} em 03-social.md`);
  const link = destaqueShortUrl(editionUrl, aammdd);
  // O link leva a marca do Short: entra mesmo se o `# Curto` não o citar.
  const body = text.includes(editionUrl) ? text.replaceAll(editionUrl, link) : `${text}\n\n${link}`;
  const description = sanitizeForYouTube(`${body}\n\n#Shorts`);
  if (/[→←]/.test(title + description)) throw new Error("seta no título ou na descrição (#9721): corrigir o texto");
  const scheduledAt = computeScheduledAt({ config: input.config, editionDate: aammdd, destaque, platform: "instagram", noVideo: isNoVideoEdition(editionDir) });
  if (input.dryRun) return { status: "dry_run", destaque, title, description, scheduledAt };

  const base = { platform: "youtube", destaque, url: null, media_format: "video", video_url: url } as const;
  const claim: PostEntry = { ...base, status: "send_unknown", scheduled_at: scheduledAt, reason: "upload em andamento; conferir o canal" };
  mkdirSync(dirname(publishedPath), { recursive: true });
  const missing = missingYouTubeCredentials(input.env);
  if (missing.length) {
    const entry: PostEntry = { ...base, status: "failed", scheduled_at: null, reason: `credenciais do YouTube ausentes (${missing.join(", ")})` };
    appendSocialPosts(publishedPath, [entry]);
    return { status: "done", entry, warnings: [] };
  }
  const file = await (input.fetchVideo ?? downloadVideo)(url);
  let claimed = false;
  // Conferência e reserva sob o mesmo lock do store: duas rodadas não passam juntas.
  rewriteSocialPosts(publishedPath, (posts) => {
    if (posts.some(taken)) return posts;
    claimed = true;
    return [...posts.filter((p) => !(p.platform === "youtube" && p.destaque === destaque)), claim];
  });
  if (!claimed) return registered(readSocialPublished(publishedPath).posts.find(taken)!);

  let outcome;
  try {
    outcome = await publishYouTubeShort({
      deps: input.deps ?? defaultYouTubeUploadDeps,
      env: input.env,
      aammdd,
      title,
      description,
      scheduledAt,
      file,
      force: false,
      destaqueShort: true,
    });
  } catch (e) {
    // `publishYouTubeShort` só lança quando nada foi enviado (o incerto volta como send_unknown).
    const entry: PostEntry = { ...base, status: "failed", scheduled_at: null, reason: (e as Error).message };
    appendSocialPosts(publishedPath, [entry]);
    return { status: "done", entry, warnings: [] };
  }
  const o = outcome.entry;
  const entry: PostEntry = {
    ...base,
    url: o.url ?? null,
    status: o.status === "published" || o.status === "scheduled" ? o.status : "send_unknown",
    scheduled_at: o.scheduled_at ?? null,
    // Em `send_unknown` o publisher devolve um id sintético: não é um vídeo.
    ...(o.id.startsWith("send_unknown-") ? {} : { youtube_video_id: o.id }),
  };
  appendSocialPosts(publishedPath, [entry]);
  return { status: "done", entry, warnings: outcome.warnings ?? [] };
}

async function main(): Promise<number> {
  if (refuseDryRunValue(process.argv.slice(2), "publish-destaque-short")) return 1;
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) return cliExit;
  const { flags, values } = parseArgs(process.argv.slice(2));
  if (!values["edition-dir"]) {
    console.error("ERRO: --edition-dir é obrigatório.");
    return 1;
  }
  const editionDir = resolveEditionDirArgOrExit(values["edition-dir"], { root: ROOT });
  const internal = resolve(editionDir, "_internal", "06-social-published.json");
  const legacy = resolve(editionDir, "06-social-published.json");
  const result = await publishDestaqueShort({
    editionDir,
    publishedPath: !existsSync(internal) && existsSync(legacy) ? legacy : internal,
    config: JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")),
    env: process.env,
    dryRun: flags.has("dry-run"),
  });
  if (result.status === "done") for (const w of result.warnings) console.warn(`[aviso] youtube/${result.entry.destaque}: ${w}`);
  console.log(JSON.stringify(result, null, 2));
  return result.status === "done" && (result.entry.status === "failed" || result.entry.status === "send_unknown") ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error("Fatal error:", e) });
}
