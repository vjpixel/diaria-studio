/**
 * prep-tiktok-posts.ts (#14859)
 *
 * Carrosséis D1/D2/D3 (e o 4º post do Use Melhor, #9568) no TikTok, em photo
 * mode, pela Buffer — mesmo canal do vertical
 * (`publishing.shorts.tiktok_buffer_channel_id`, #11515). Como no X
 * (`prep-twitter-posts.ts`, #3994), a Buffer só é alcançável pelo MCP da
 * sessão de agente: este script faz a parte determinística e devolve ao
 * orchestrator (Stage 5, §5c-3e) a lista exata de posts; o orchestrator chama
 * `mcp__claude_ai_Buffer__create_post` por item e grava cada resultado com
 * `append-tiktok-published.ts`.
 *
 * Regras (detalhe e Fase 0 em `scripts/lib/tiktok-carousel.ts`):
 * - Gate: `publishing.social.tiktok.enabled` (false = desligado) e o consent
 *   da Etapa 5 (`--skip tiktok` grava `tiktok: "manual"` em
 *   `_internal/05-publish-consent.json`). Chave `tiktok` ausente (consent
 *   anterior ao #14859) segue a origem do consent (#14898,
 *   `tiktokPublishEnabled`): liga só quando a origem trata canal não listado
 *   como auto.
 * - Slides de `06-public-images.json`, tudo-ou-nada: faltando qualquer um dos
 *   5 (ou do carrossel do Use Melhor), o post vai para `skipped` com o motivo
 *   e uma entry `skipped` é gravada em `06-social-published.json`. Sem
 *   fallback de imagem única.
 * - Legenda: o `## dN` da seção `# Social` (texto do `social-writer`),
 *   adaptada: sem markdown, sem "link da bio", com a linha "Edição completa
 *   em diar.ia.br." e as quebras de linha normalizadas.
 * - `dueAt`: o mesmo `computeScheduledAt` dos demais canais
 *   (`publishing.social.fallback_schedule`); erro de agendamento grava
 *   `failed` (`schedule_error: ...`), como no X. Post a menos de 2 h do
 *   vertical no TikTok (mesmo canal da Buffer, #10819) desvia SÓ no TikTok
 *   (`clearTikTokDueAtsFromVertical`; premissa registrada na PR #14874).
 *   Post a mais de `TIKTOK_MAX_LEAD_HOURS` do agora é ADIADO: entry `skipped`
 *   com `reason: "deferred_lead: ..."` (a retomada refaz) e WARN no run-log
 *   (fila de 10 do plano free).
 * - Retomada: destaque com entry `tiktok` em `RESUME_SKIP_STATUSES`
 *   (scheduled/published/draft/send_unknown) não volta para `posts`, e o prep
 *   nunca grava `skipped`/`failed` por cima de uma entry dessas (nem com
 *   `--no-skip-existing`, que só reabre o post em `posts`).
 *
 * Uso:
 *   npx tsx scripts/prep-tiktok-posts.ts --edition-dir data/editions/{AAMM}/{AAMMDD}/ [--no-skip-existing] [--no-status-check]
 *   (#16073: sem `--no-status-check`, consulta status.buffer.com e põe o aviso de incidente do TikTok em `notes`/`buffer_status`; só aviso, fail-soft)
 *
 * Output (stdout, JSON): { enabled, reason?, channel_id, published_path,
 *   posts: [{ destaque, text, title, dueAt, images: [{url}] }], skipped: [{destaque, reason}],
 *   use_melhor, notes? }
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeScheduledAt } from "./compute-social-schedule.ts";
import { isNoVideoEdition } from "./lib/diaria/d1-no-video.ts"; // #15025: sem vídeo, sem desvio do vertical
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { parseDestaques } from "./lib/destaques-parse.ts";
import { assertNoScaffolding, extractDestaqueBlock, extractSection } from "./lib/extract-section.ts";
import { parseDestaqueHeaders } from "./lint-social-md.ts";
import { clearTikTokDueAtsFromVertical, tiktokVerticalTime } from "./lib/diaria/vertical-social-clearance.ts";
import { tiktokPublishEnabled, type PublishConsent } from "./lib/publish-consent.ts";
import { checkBufferStatus, type BufferStatusPreflight } from "./lib/buffer-status-preflight.ts"; // #16073
import { logEvent } from "./lib/run-log.ts";
import { appendSocialPosts, readSocialPublished, RESUME_SKIP_STATUSES, type PostEntry } from "./lib/social-published-store.ts";
import {
  buildTikTokCarouselCaption,
  buildTikTokTitle,
  exceedsTikTokLead,
  resolveTikTokCarouselImages,
  tiktokDeferredUntil,
  TIKTOK_MAX_LEAD_HOURS,
  TIKTOK_PHOTO_MAX_IMAGES,
} from "./lib/tiktok-carousel.ts";
import { TIKTOK_CAROUSEL_CTA_IMAGE_KEY } from "./lib/daily-carousel-card.ts";
import { isCarouselSwipeIndicatorEnabled } from "./lib/carousel-swipe-indicator.ts"; // #14893
import { resolveNarrativeVideo, resolveSocialCarousel, withNetworkCta, type SocialCarouselFormat } from "./lib/narrative-carousel.ts"; // #16582
import {
  finalizeUseMelhorTextChannelPostText,
  planUseMelhorDispatch,
  resolveUseMelhorImages,
  summarizeUseMelhor,
  type UseMelhorDispatchSummary,
} from "./lib/use-melhor-dispatch.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "prep-tiktok-posts.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface TikTokPrepPost {
  destaque: string;
  /** `text` do `create_post`. */
  text: string;
  /** `metadata.tiktok.title` (sem `isAiGenerated`: só vale para vídeo na Buffer, Fase 0). */
  title: string;
  dueAt: string;
  /** `assets` do `create_post`, na ordem do carrossel. Cada `url` sobe antes por `upload_asset`; o `create_post` leva `{ image: { id } }` (#15539). */
  images: Array<{ url: string }>;
  /** #16582: `carousel_format` do registro (ausente no 4º post). */
  carouselFormat?: SocialCarouselFormat;
  /** #16582: vídeo único aprovado; `images` é a reserva parada. */
  video?: { url: string; cover: string };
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
  /** Desvios do vertical no TikTok e avisos (também no stderr). */
  notes?: string[];
  /** #16073: preflight de status.buffer.com (só aviso, fail-soft); ausente com `--no-status-check` ou canal desligado. */
  buffer_status?: BufferStatusPreflight;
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
  opts: { skipExisting?: boolean; editionDate?: string; now?: number; config?: unknown; logRoot?: string } = {},
): TikTokPrepResult {
  const skipExisting = opts.skipExisting ?? true;
  const editionDate = opts.editionDate ?? deriveEditionDate(editionDir);
  const now = opts.now ?? Date.now();
  const logRoot = opts.logRoot ?? ROOT;
  // #15025: edição sem vídeo (`_internal/no-video.json`) não tem vertical — nem a grade comum nem o TikTok desviam.
  const noVideo = isNoVideoEdition(editionDir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const config: any = opts.config ?? readJson(resolve(ROOT, "platform.config.json"));
  const off = (reason: string): TikTokPrepResult => ({ enabled: false, reason, channel_id: null, published_path: null, posts: [], skipped: [] });

  if (config?.publishing?.social?.tiktok?.enabled === false) return off("publishing.social.tiktok.enabled=false");
  const channelId: unknown = config?.publishing?.shorts?.tiktok_buffer_channel_id;
  if (typeof channelId !== "string" || !channelId) return off("publishing.shorts.tiktok_buffer_channel_id ausente (canal TikTok na Buffer, #11515)");

  const consentPath = resolve(editionDir, "_internal", "05-publish-consent.json");
  if (existsSync(consentPath)) {
    const consent = readJson(consentPath) as PublishConsent;
    if (!tiktokPublishEnabled(consent)) return off(
      consent.tiktok === undefined
        ? `consent sem a chave tiktok (source=${consent.source}: canal não listado é manual, #14898)`
        : `consent tiktok=${consent.tiktok} (--skip tiktok)`,
    );
  }

  const socialMdPath = resolve(editionDir, "03-social.md");
  if (!existsSync(socialMdPath)) throw new Error("03-social.md não encontrado. Rode Stage 2 primeiro.");
  const socialMd = readFileSync(socialMdPath, "utf8");

  const internalPath = resolve(editionDir, "_internal", "06-social-published.json");
  const rootPath = resolve(editionDir, "06-social-published.json");
  let publishedPath = internalPath;
  if (!existsSync(internalPath) && existsSync(rootPath)) publishedPath = rootPath;
  else if (!existsSync(internalPath)) mkdirSync(resolve(editionDir, "_internal"), { recursive: true });

  // 06-public-images.json: ausente (ENOENT) e ilegível são motivos distintos
  // no skip — JSON corrompido não pode virar "slides faltando".
  let publicImages: Record<string, { url?: string }> | undefined;
  let publicImagesError: string | null = null;
  const publicImagesPath = resolve(editionDir, "06-public-images.json");
  try {
    publicImages = (readJson(publicImagesPath) as { images?: Record<string, { url?: string }> }).images;
  } catch (e) {
    publicImages = undefined;
    publicImagesError =
      (e as NodeJS.ErrnoException).code === "ENOENT"
        ? "06-public-images.json ausente — rode upload-images-public.ts (TikTok pulado, #14859)"
        : `06-public-images.json ilegível (${(e as Error).message}) — TikTok pulado, conferir o arquivo (#14859)`;
  }

  const reviewedPath = resolve(editionDir, "02-reviewed.md");
  const titles = new Map<string, string>();
  if (existsSync(reviewedPath)) {
    for (const d of parseDestaques(readFileSync(reviewedPath, "utf8"))) titles.set(`d${d.n}`, d.title);
  }

  const published = readSocialPublished(publishedPath);
  const candidates: TikTokPrepPost[] = [];
  const skipped: TikTokPrepResult["skipped"] = [];
  const notes: string[] = [];
  const storeEntries: PostEntry[] = [];
  const existingFor = (d: string) =>
    published.posts.find((p) => p.platform === "tiktok" && p.destaque === d && RESUME_SKIP_STATUSES.has(p.status));
  // `record`: grava a entry no store. Nunca por cima de uma entry em
  // RESUME_SKIP_STATUSES (scheduled/published/...): com `--no-skip-existing`
  // um skip apagaria o `buffer_post_id` e a próxima retomada repostaria.
  const skip = (destaque: string, reason: string, record: false | "skipped" | "failed" = "skipped") => {
    skipped.push({ destaque, reason });
    if (record && !existingFor(destaque)) {
      storeEntries.push({ platform: "tiktok", destaque, url: null, status: record, scheduled_at: null, reason });
    }
  };

  type Built = { text: string; title: string; urls: string[]; carouselFormat?: SocialCarouselFormat; video?: { url: string; cover: string } };
  const tryPost = (destaque: string, build: () => Built | { skip: string }) => {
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
      dueAt = computeScheduledAt({ config, editionDate, destaque: destaque as "d1" | "d2" | "d3" | "um", platform: "tiktok", now, noVideo });
    } catch (e) {
      // Erro de agendamento = falha real, como no X (prep-twitter-posts.ts): `failed` com motivo.
      return skip(destaque, `schedule_error: ${(e as Error).message}`, "failed");
    }
    const { carouselFormat, video } = built;
    candidates.push({ destaque, text: built.text, title: built.title, dueAt, images: built.urls.map((url) => ({ url })), ...(carouselFormat && { carouselFormat }), ...(video && { video }) });
  };

  for (const d of extractSocialDestaques(socialMd)) {
    tryPost(d, () => {
      // #16582: peça aprovada do teste de formatos vence o carrossel de sempre.
      const imgs = resolveTikTokCarouselImages(publicImages, d, { swipeCover: isCarouselSwipeIndicatorEnabled() }); // #14893
      const normal = imgs.ok ? imgs.urls : null;
      const video = resolveNarrativeVideo(editionDir, d);
      // #13709: o convite da peça é o do Instagram. Sem o slide do TikTok, o destaque é pulado.
      const ctaUrl = publicImages?.[TIKTOK_CAROUSEL_CTA_IMAGE_KEY]?.url;
      const ttCta = ctaUrl ? [ctaUrl] : null;
      const carousel = video ? { urls: withNetworkCta(video.stills, ttCta), format: null } : resolveSocialCarousel(editionDir, d, normal);
      if (!ttCta && (video || carousel.format === "desenho")) {
        return { skip: publicImagesError ?? `${TIKTOK_CAROUSEL_CTA_IMAGE_KEY} ausente em 06-public-images.json: TikTok pulado, a peça sairia com o convite do Instagram (#13709)` };
      }
      if (!video && carousel.format === "desenho" && carousel.urls) carousel.urls = withNetworkCta(carousel.urls, ttCta);
      const urls = carousel.urls;
      if (!urls) return { skip: publicImagesError ?? (imgs.ok ? "carrossel vazio" : imgs.reason) };
      const block = socialBlock(socialMd, d);
      if (!block) return { skip: `'## ${d}' ausente em '# Social'` };
      const text = buildTikTokCarouselCaption(block);
      const title = buildTikTokTitle(titles.get(d) ?? text.split("\n")[0]);
      return {
        text,
        title,
        urls,
        carouselFormat: video ? "video" : (carousel.format ?? "atual"),
        ...(video && { video: { url: video.url, cover: video.cover } }),
      };
    });
  }

  // 4º post (Use Melhor, #9568): mesmo slot dos outros canais, carrossel tudo-ou-nada.
  const umPlan = planUseMelhorDispatch(editionDir, config);
  let useMelhor: UseMelhorDispatchSummary = summarizeUseMelhor(umPlan, null);
  if (umPlan.status === "ready") {
    tryPost("um", () => {
      const { carouselUrls } = resolveUseMelhorImages(publicImages, umPlan);
      if (!carouselUrls) {
        return { skip: publicImagesError ?? umPlan.imageWarning ?? "carrossel do 4º post incompleto em 06-public-images.json: TikTok pulado, sem fallback de imagem única (#14859)" };
      }
      const block = socialBlock(socialMd, "um");
      if (!block) return { skip: "'## um' ausente em '# Social'" };
      const captionTitle = umPlan.captionTitle ?? null;
      // O título já vai no `title` do TikTok: não repetir na 1ª linha da legenda.
      const text = buildTikTokCarouselCaption(finalizeUseMelhorTextChannelPostText(block));
      const title = buildTikTokTitle(captionTitle ?? text.split("\n")[0]);
      return { text, title, urls: carouselUrls };
    });
  }

  // #14859 (premissa do item 2 da PR #14874): o carrossel divide o canal da
  // Buffer com o vertical; só o post do TikTok a < 2 h do vertical desvia.
  const editionIso = `20${editionDate.slice(0, 2)}-${editionDate.slice(2, 4)}-${editionDate.slice(4, 6)}`;
  const occupied = published.posts
    .filter((p) => p.platform === "tiktok" && RESUME_SKIP_STATUSES.has(p.status) && typeof p.scheduled_at === "string")
    .filter((p) => !candidates.some((c) => c.destaque === p.destaque))
    .map((p) => p.scheduled_at as string);
  const cleared = clearTikTokDueAtsFromVertical(candidates, tiktokVerticalTime(config, editionDate, { noVideo }), editionIso, { now, occupied });

  const posts: TikTokPrepPost[] = [];
  cleared.forEach((c, i) => {
    const post = { ...candidates[i], dueAt: c.dueAt };
    if (c.shifted) notes.push(`tiktok/${c.destaque} ${c.original} → ${c.dueAt}: a menos de 2 h do vertical no TikTok (mesmo canal da Buffer, #10819)`);
    if (c.warning) notes.push(`WARN ${c.warning}`);
    if (exceedsTikTokLead(post.dueAt, now)) {
      const after = tiktokDeferredUntil(post.dueAt);
      const reason = `deferred_lead: dueAt ${post.dueAt} a mais de ${TIKTOK_MAX_LEAD_HOURS} h do dispatch (fila de 10 posts/canal do plano free da Buffer); rode de novo depois de ${after}`;
      skip(post.destaque, reason, "skipped");
      logEvent(
        { edition: editionDate, stage: 5, agent: "prep-tiktok-posts", level: "warn", message: `tiktok/${post.destaque} adiado: ${reason}`, details: { destaque: post.destaque, dueAt: post.dueAt, run_after: after } },
        logRoot,
      );
      return;
    }
    posts.push(post);
  });

  if (umPlan.status === "ready") {
    const umSkip = skipped.find((s) => s.destaque === "um");
    if (umSkip && !umSkip.reason.startsWith("already ")) useMelhor = { status: "skip", reason: umSkip.reason };
  }

  for (const n of notes) console.error(`[prep-tiktok] ${n}`);
  if (storeEntries.length) appendSocialPosts(publishedPath, storeEntries);
  return { enabled: true, channel_id: channelId, published_path: publishedPath, posts, skipped, use_melhor: useMelhor, ...(notes.length ? { notes } : {}) };
}

async function main() {
  const { values } = parseArgs(process.argv.slice(2));
  const editionDirArg = values["edition-dir"];
  if (!editionDirArg) {
    console.error("ERRO: --edition-dir é obrigatório.");
    process.exit(1);
  }
  try {
    const result = prepTikTokPosts(resolve(ROOT, editionDirArg), { skipExisting: !process.argv.includes("--no-skip-existing") });
    // #16073: preflight só aviso. Só roda com posts a agendar; nunca bloqueia nem muda `posts`.
    if (result.enabled && result.posts.length > 0 && !process.argv.includes("--no-status-check")) {
      const status = await checkBufferStatus();
      result.buffer_status = status;
      if (!status.checked) console.error(`[prep-tiktok] status.buffer.com não consultado (${status.reason}); seguindo sem o aviso (#16073)`);
      else if (status.warning) {
        (result.notes ??= []).push(status.warning);
        console.error(`[prep-tiktok] ${status.warning}`);
      }
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(`ERROR: ${(e as Error).message}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`ERROR: ${(e as Error).message}`);
    process.exit(1);
  });
}
