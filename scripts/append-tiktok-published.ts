/**
 * append-tiktok-published.ts (#14859)
 *
 * Grava o resultado de UM carrossel no TikTok (criado pela Buffer MCP no
 * Stage 5, §5c-3e — ver `prep-tiktok-posts.ts`) em `06-social-published.json`,
 * no mesmo store atômico dos demais canais (#758).
 *
 * Uso:
 *   npx tsx scripts/append-tiktok-published.ts \
 *     --published-path {edition-dir}/_internal/06-social-published.json \
 *     --destaque d1 \
 *     --status scheduled|published|failed|send_unknown \
 *     [--buffer-post-id 6b1499e31c202fc1dc31f58d] \
 *     [--scheduled-at 2026-12-07T18:00:00-03:00] \
 *     [--url https://www.tiktok.com/@diar.ia.br/photo/...] \
 *     [--reason "erro da Buffer"] \
 *     [--manual]   (#17796: só com send_unknown; entregue ao editor, sem Buffer)
 *     [--carousel-format atual|desenho|video|video_parado]   (#16582: o que de fato foi enviado)
 *
 * `scheduled` exige `--buffer-post-id` (o id do `create_post`); `failed` e
 * `send_unknown` exigem `--reason`. `failed` = a Buffer RECUSOU o post de forma
 * explícita (erro na resposta do `create_post`). `send_unknown` = o envio foi
 * AMBÍGUO (timeout, desconexão do MCP, sem resposta): o post pode existir na
 * Buffer, então a retomada NÃO o reposta (`send_unknown` está em
 * `RESUME_SKIP_STATUSES`) até alguém conferir com `list_posts` da Buffer e
 * regravar como `scheduled` (com o id) ou `failed`. `published` exige `--url` com o link público do TikTok: o
 * `status` da Buffer sozinho não prova publicação (fica em `sending` com o
 * post no ar, Fase 0 da #14859; `classifyTikTokBufferPost`). Placeholder é
 * recusado.
 */
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { appendSocialPosts, keepManualFlag, keepSentCarouselFormat, type PostEntry } from "./lib/social-published-store.ts";
import { isTikTokPostUrl } from "./lib/tiktok-carousel.ts";
import { SOCIAL_CAROUSEL_FORMATS } from "./lib/narrative-carousel.ts"; // #16582
refuseDryRunEntrypoint(import.meta.url, "append-tiktok-published.ts"); // #17821

const VALID_STATUSES = new Set(["scheduled", "published", "failed", "send_unknown"]);

export function buildTikTokEntry(values: Record<string, string | undefined>, flags: ReadonlySet<string> = new Set()): { ok: true; entry: PostEntry } | { ok: false; error: string } {
  const { destaque, status, url, reason } = values;
  const bufferId = values["buffer-post-id"];
  const carouselFormat = values["carousel-format"];
  if (values["manual"] !== undefined || (flags.has("manual") && status !== "send_unknown")) {
    return { ok: false, error: "--manual não leva valor e só vale com --status send_unknown" };
  }
  if (!destaque || !status) return { ok: false, error: "--destaque e --status são obrigatórios" };
  if (!VALID_STATUSES.has(status)) return { ok: false, error: `--status inválido: ${status}. Use: ${[...VALID_STATUSES].join(", ")}` };
  if (status === "scheduled" && !bufferId) return { ok: false, error: "--status scheduled exige --buffer-post-id (id do create_post)" };
  if ((status === "failed" || status === "send_unknown") && !reason) return { ok: false, error: `--status ${status} exige --reason` };
  if (status === "published" && (!url || !isTikTokPostUrl(url))) {
    return { ok: false, error: "--status published exige --url com o link público do post no TikTok (o status 'sending'/'sent' da Buffer não prova publicação, #14859)" };
  }
  if (carouselFormat !== undefined && !(SOCIAL_CAROUSEL_FORMATS as readonly string[]).includes(carouselFormat)) {
    return { ok: false, error: `--carousel-format inválido: ${carouselFormat}. Use: ${SOCIAL_CAROUSEL_FORMATS.join(", ")}` };
  }
  if (url !== undefined && !isTikTokPostUrl(url)) return { ok: false, error: `--url não é link real de post do TikTok: ${url}` };
  return {
    ok: true,
    entry: {
      platform: "tiktok",
      destaque,
      url: url ?? null,
      status: status as PostEntry["status"],
      scheduled_at: values["scheduled-at"] ?? null,
      ...(reason ? { reason } : {}),
      ...(bufferId ? { buffer_post_id: bufferId } : {}),
      ...(carouselFormat ? { carousel_format: carouselFormat } : {}),
      ...(flags.has("manual") ? { manual: true } : {}),
    },
  };
}

function main() {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const publishedPath = values["published-path"];
  if (!publishedPath) {
    console.error("ERRO: --published-path é obrigatório.");
    process.exit(1);
  }
  const built = buildTikTokEntry(values, flags);
  if (!built.ok) {
    console.error(`ERRO: ${built.error}`);
    process.exit(1);
  }
  appendSocialPosts(publishedPath, [keepManualFlag(publishedPath, keepSentCarouselFormat(publishedPath, built.entry))]);
  console.log(`OK tiktok/${built.entry.destaque} — ${built.entry.status} — gravado em ${publishedPath}`);
}

if (isMainModule(import.meta.url)) {
  main();
}
