/**
 * prep-tiktok-posts.ts (#14859)
 *
 * Carrosséis D1/D2/D3 (e o 4º post do Use Melhor, #9568) no TikTok, em photo
 * mode, pela Buffer — mesmo canal do vertical
 * (`publishing.shorts.tiktok_buffer_channel_id`, #11515). Como no X
 * (`prep-twitter-posts.ts`, #3994), a Buffer só é alcançável pelo MCP da
 * sessão de agente: este script faz a parte determinística e devolve ao
 * orchestrator (Stage 5, §5c-3d) a lista exata de posts; o orchestrator chama
 * `mcp__claude_ai_Buffer__create_post` por item e grava cada resultado com
 * `append-tiktok-published.ts`.
 *
 * Regras (detalhe e Fase 0 em `scripts/lib/tiktok-carousel.ts`):
 * - Gate: `publishing.social.tiktok.enabled` (false = desligado) e o consent
 *   da Etapa 5 (`--skip tiktok` grava `tiktok: "manual"` em
 *   `_internal/05-publish-consent.json`; ausente = auto).
 * - Slides de `06-public-images.json`, tudo-ou-nada: faltando qualquer um dos
 *   5 (ou do carrossel do Use Melhor), o post vai para `skipped` com o motivo
 *   e uma entry `skipped` é gravada em `06-social-published.json`. Sem
 *   fallback de imagem única.
 * - Legenda: o `## dN` da seção `# Social` (texto do `social-writer`),
 *   adaptada: sem markdown, sem "link da bio", com a linha "Edição completa
 *   em diar.ia.br." e as quebras de linha normalizadas.
 * - `dueAt`: o mesmo `computeScheduledAt` dos demais canais
 *   (`publishing.social.fallback_schedule`); post a mais de
 *   `TIKTOK_MAX_LEAD_HOURS` do agora é pulado (fila de 10 do plano free).
 * - Retomada: destaque com entry `tiktok` em `RESUME_SKIP_STATUSES`
 *   (scheduled/published/draft/send_unknown) não volta para `posts`.
 *
 * Uso:
 *   npx tsx scripts/prep-tiktok-posts.ts --edition-dir data/editions/{AAMM}/{AAMMDD}/ [--no-skip-existing]
 *
 * Output (stdout, JSON): { enabled, reason?, channel_id, published_path,
 *   posts: [{ destaque, text, title, dueAt, images: [{url}] }], skipped: [{destaque, reason}],
 *   use_melhor }
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeScheduledAt } from "./compute-social-schedule.ts";
import { parseArgs, isMainModule } from "./lib/cli-args.ts";
import { parseDestaques } from "./lib/destaques-parse.ts";
import { assertNoScaffolding, extractDestaqueBlock, extractSection } from "./lib/extract-section.ts";
import { parseDestaqueHeaders } from "./lint-social-md.ts";
import { tiktokPublishEnabled, type PublishConsent } from "./lib/publish-consent.ts";
import { appendSocialPosts, readSocialPublished, RESUME_SKIP_STATUSES, type PostEntry } from "./lib/social-published-store.ts";
import {
  buildTikTokCarouselCaption,
  buildTikTokTitle,
  exceedsTikTokLead,
  resolveTikTokCarouselImages,
  TIKTOK_MAX_LEAD_HOURS,
  TIKTOK_PHOTO_MAX_IMAGES,
} from "./lib/tiktok-carousel.ts";
import {
  finalizeUseMelhorTextChannelPostText,
  planUseMelhorDispatch,
  resolveUseMelhorImages,
  summarizeUseMelhor,
  type UseMelhorDispatchSummary,
} from "./lib/use-melhor-dispatch.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface TikTokPrepPost {
  destaque: string;
  /** `text` do `create_post`. */
  text: string;
  /** `metadata.tiktok.title` (sem `isAiGenerated`: só vale para vídeo na Buffer, Fase 0). */
  title: string;
  dueAt: string;
  /** `assets` do `create_post`, na ordem do carrossel: `{ image: { url } }` por entry. */
  images: Array<{ url: string }>;
}

export interface TikTokPrepResult {
  enabled: boolean;
  /** Presente quando `enabled: false`. */
  reason?: string;
  channel_id: string | null;
  published_path: string | null;
  posts: TikTokPrepPost[];
  skipped: Array<{ destaque: string; reason: string }>;
  use_melhor?: UseMelhorDispatchSummary;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function deriveEditionDate(editionDir: string): string {
  return editionDir.replace(/[/\\]+$/, "").split(/[/\\]/).pop() ?? "";
}

/** Destaques da seção `# Social` (texto do social-writer). */
export function extractSocialDestaques(socialMd: string): string[] {
  const section = extractSection(socialMd.replace(/\r\n/g, "\n"), "Social");
  return section === null ? [] : parseDestaqueHeaders(section).filter((d) => /^d[123]$/.test(d));
}

function socialBlock(socialMd: string, id: string): string | null {
  const section = extractSection(socialMd.replace(/\r\n/g, "\n"), "Social");
  if (section === null) return null;
  const block = extractDestaqueBlock(section, id);
  if (block === null || !block.trim()) return null;
  assertNoScaffolding(block, `destaque '${id}' (tiktok/Social)`);
  return block.trim();
}

export function prepTikTokPosts(
  editionDir: string,
  opts: { skipExisting?: boolean; editionDate?: string; now?: number; config?: unknown } = {},
): TikTokPrepResult {
  const skipExisting = opts.skipExisting ?? true;
  const editionDate = opts.editionDate ?? deriveEditionDate(editionDir);
  const now = opts.now ?? Date.now();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const config: any = opts.config ?? readJson(resolve(ROOT, "platform.config.json"));
  const off = (reason: string): TikTokPrepResult => ({ enabled: false, reason, channel_id: null, published_path: null, posts: [], skipped: [] });

  if (config?.publishing?.social?.tiktok?.enabled === false) return off("publishing.social.tiktok.enabled=false");
  const channelId: unknown = config?.publishing?.shorts?.tiktok_buffer_channel_id;
  if (typeof channelId !== "string" || !channelId) return off("publishing.shorts.tiktok_buffer_channel_id ausente (canal TikTok na Buffer, #11515)");

  const consentPath = resolve(editionDir, "_internal", "05-publish-consent.json");
  if (existsSync(consentPath)) {
    const consent = readJson(consentPath) as PublishConsent;
    if (!tiktokPublishEnabled(consent)) return off(`consent tiktok=${consent.tiktok} (--skip tiktok)`);
  }

  const socialMdPath = resolve(editionDir, "03-social.md");
  if (!existsSync(socialMdPath)) throw new Error("03-social.md não encontrado. Rode Stage 2 primeiro.");
  const socialMd = readFileSync(socialMdPath, "utf8");

  const internalPath = resolve(editionDir, "_internal", "06-social-published.json");
  const rootPath = resolve(editionDir, "06-social-published.json");
  let publishedPath = internalPath;
  if (!existsSync(internalPath) && existsSync(rootPath)) publishedPath = rootPath;
  else if (!existsSync(internalPath)) mkdirSync(resolve(editionDir, "_internal"), { recursive: true });

  let publicImages: Record<string, { url?: string }> | undefined;
  const publicImagesPath = resolve(editionDir, "06-public-images.json");
  try {
    publicImages = (readJson(publicImagesPath) as { images?: Record<string, { url?: string }> }).images;
  } catch {
    publicImages = undefined;
  }

  const reviewedPath = resolve(editionDir, "02-reviewed.md");
  const titles = new Map<string, string>();
  if (existsSync(reviewedPath)) {
    for (const d of parseDestaques(readFileSync(reviewedPath, "utf8"))) titles.set(`d${d.n}`, d.title);
  }

  const published = readSocialPublished(publishedPath);
  const posts: TikTokPrepPost[] = [];
  const skipped: TikTokPrepResult["skipped"] = [];
  const skipEntries: PostEntry[] = [];
  const existingFor = (d: string) =>
    published.posts.find((p) => p.platform === "tiktok" && p.destaque === d && RESUME_SKIP_STATUSES.has(p.status));
  const skip = (destaque: string, reason: string, record = true) => {
    skipped.push({ destaque, reason });
    if (record) skipEntries.push({ platform: "tiktok", destaque, url: null, status: "skipped", scheduled_at: null, reason });
  };

  const tryPost = (destaque: string, build: () => { text: string; title: string; urls: string[] } | { skip: string }) => {
    if (skipExisting) {
      const existing = existingFor(destaque);
      if (existing) return skip(destaque, `already ${existing.status}`, false);
    }
    let built: ReturnType<typeof build>;
    try {
      built = build();
    } catch (e) {
      return skip(destaque, `legenda indisponível: ${(e as Error).message}`);
    }
    if ("skip" in built) return skip(destaque, built.skip);
    if (built.urls.length > TIKTOK_PHOTO_MAX_IMAGES) return skip(destaque, `${built.urls.length} imagens passam do teto do TikTok (${TIKTOK_PHOTO_MAX_IMAGES})`);
    let dueAt: string;
    try {
      dueAt = computeScheduledAt({ config, editionDate, destaque: destaque as "d1" | "d2" | "d3" | "um", platform: "tiktok", now });
    } catch (e) {
      return skip(destaque, `schedule_error: ${(e as Error).message}`);
    }
    if (exceedsTikTokLead(dueAt, now)) {
      return skip(destaque, `dueAt ${dueAt} a mais de ${TIKTOK_MAX_LEAD_HOURS} h: fila do plano free da Buffer (10 posts/canal), rode de novo na véspera`, false);
    }
    posts.push({ destaque, text: built.text, title: built.title, dueAt, images: built.urls.map((url) => ({ url })) });
  };

  for (const d of extractSocialDestaques(socialMd)) {
    tryPost(d, () => {
      const imgs = resolveTikTokCarouselImages(publicImages, d);
      if (!imgs.ok) return { skip: existsSync(publicImagesPath) ? imgs.reason : "06-public-images.json ausente — rode upload-images-public.ts (TikTok pulado, #14859)" };
      const block = socialBlock(socialMd, d);
      if (!block) return { skip: `'## ${d}' ausente em '# Social'` };
      const text = buildTikTokCarouselCaption(block);
      const title = buildTikTokTitle(titles.get(d) ?? text.split("\n")[0]);
      return { text, title, urls: imgs.urls };
    });
  }

  // 4º post (Use Melhor, #9568): mesmo slot dos outros canais, carrossel tudo-ou-nada.
  const umPlan = planUseMelhorDispatch(editionDir, config);
  let useMelhor: UseMelhorDispatchSummary = summarizeUseMelhor(umPlan, null);
  if (umPlan.status === "ready") {
    const before = skipped.length;
    tryPost("um", () => {
      const { carouselUrls } = resolveUseMelhorImages(publicImages, umPlan);
      if (!carouselUrls) return { skip: umPlan.imageWarning ?? "carrossel do 4º post incompleto em 06-public-images.json: TikTok pulado, sem fallback de imagem única (#14859)" };
      const block = socialBlock(socialMd, "um");
      if (!block) return { skip: "'## um' ausente em '# Social'" };
      const text = buildTikTokCarouselCaption(finalizeUseMelhorTextChannelPostText(block), { titleLine: umPlan.captionTitle ?? null });
      const title = buildTikTokTitle(umPlan.captionTitle ?? text.split("\n")[0]);
      return { text, title, urls: carouselUrls };
    });
    const umSkip = skipped.slice(before).find((s) => s.destaque === "um");
    if (umSkip && !umSkip.reason.startsWith("already ")) useMelhor = { status: "skip", reason: umSkip.reason };
  }

  if (skipEntries.length) appendSocialPosts(publishedPath, skipEntries);
  return { enabled: true, channel_id: channelId, published_path: publishedPath, posts, skipped, use_melhor: useMelhor };
}

function main() {
  const { values } = parseArgs(process.argv.slice(2));
  const editionDirArg = values["edition-dir"];
  if (!editionDirArg) {
    console.error("ERRO: --edition-dir é obrigatório.");
    process.exit(1);
  }
  try {
    const result = prepTikTokPosts(resolve(ROOT, editionDirArg), { skipExisting: !process.argv.includes("--no-skip-existing") });
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(`ERROR: ${(e as Error).message}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
