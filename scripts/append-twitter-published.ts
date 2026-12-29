/**
 * append-twitter-published.ts (#3994)
 *
 * Grava o resultado de UM post no X (publicado via Buffer MCP pelo
 * orchestrator — ver `prep-twitter-posts.ts` pro contexto de por que a
 * publicação em si não é mais um script) em 06-social-published.json,
 * usando o mesmo store atômico dos demais canais (#758).
 *
 * Uso:
 *   npx tsx scripts/append-twitter-published.ts \
 *     --published-path {edition-dir}/_internal/06-social-published.json \
 *     --destaque d1 \
 *     --status published \
 *     [--url https://x.com/diariabr/status/...] \
 *     [--buffer-post-id 6a668bb2ecad4329a917a05f] \
 *     [--scheduled-at 2026-07-27T10:00:00-03:00] \
 *     [--reason "texto excede 280 chars"] \
 *     [--manual]   (#17796: só com send_unknown; entregue ao editor, sem Buffer)
 *     [--carousel-format atual|desenho|video|video_parado]   (#16582: o que de fato foi enviado)
 *
 * `--status` ∈ {published, scheduled, draft, failed, send_unknown}.
 * `--url`/`--buffer-post-id` fazem sentido pra published/scheduled/draft;
 * `--reason` pra failed/send_unknown. `scheduled` exige `--buffer-post-id`.
 * `failed` = a Buffer RECUSOU o post de forma explícita (pode repetir).
 * `send_unknown` (#16735, mesmo contrato do TikTok, #16427) = erro de
 * transporte ou resposta sem id: o post pode existir na Buffer, então a
 * retomada não o reposta até alguém conferir com `list_posts` (mesmo canal e
 * `dueAt`) e regravar `scheduled` (com o id) ou `failed`. Exige `--reason` e
 * `--scheduled-at` (o `dueAt` é a chave da conferência).
 * `--url` é OPCIONAL (#11692): o `create_post` do Buffer em `customScheduled`
 * devolve só o `id` — a URL pública do tweet só existe após o envio. Sem
 * `--url`, grava `url: null`; `verify-twitter-posts.ts` preenche com o
 * `externalLink` do Buffer quando o post sai. NUNCA passar placeholder
 * (ex: `https://x.com/i/status/pending`) — o script recusa.
 * `--scheduled-at` (#4103) — o `dueAt` que foi passado ao `create_post` (Buffer,
 * `mode: customScheduled`); grava em `scheduled_at` pra auditoria/paridade com
 * os demais canais (que sempre gravam o horário agendado, nunca `null`).
 */

import { appendSocialPosts, keepManualFlag, keepSentCarouselFormat, PostEntry } from "./lib/social-published-store.ts";
import { expandFileArgs, parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { SOCIAL_CAROUSEL_FORMATS } from "./lib/narrative-carousel.ts"; // #16582
refuseDryRunEntrypoint(import.meta.url, "append-twitter-published.ts"); // #17821

const VALID_STATUSES = new Set(["published", "scheduled", "draft", "failed", "send_unknown"]);

function main() {
  const { values, flags } = parseArgs(expandFileArgs(process.argv.slice(2), ["url", "reason"]));
  const publishedPath = values["published-path"];
  const destaque = values["destaque"];
  const status = values["status"];

  if (!publishedPath || !destaque || !status) {
    console.error(
      "ERRO: --published-path, --destaque e --status são obrigatórios.",
    );
    process.exit(1);
  }
  if (!VALID_STATUSES.has(status)) {
    console.error(`ERRO: --status inválido: ${status}. Use: ${[...VALID_STATUSES].join(", ")}.`);
    process.exit(1);
  }

  if (status === "scheduled" && !values["buffer-post-id"]) {
    console.error("ERRO: --status scheduled exige --buffer-post-id (id do create_post). Resposta sem id é send_unknown (#16735).");
    process.exit(1);
  }
  if (status === "send_unknown" && (!values["reason"] || !values["scheduled-at"])) {
    console.error("ERRO: --status send_unknown exige --reason e --scheduled-at (o dueAt usado na conferência com list_posts).");
    process.exit(1);
  }

  // #17796: `--manual texto` cairia em `values` e a marca sumiria em silêncio.
  if (values["manual"] !== undefined || (flags.has("manual") && status !== "send_unknown")) {
    console.error("ERRO: --manual não leva valor e só vale com --status send_unknown.");
    process.exit(1);
  }

  const carouselFormat = values["carousel-format"];
  if (carouselFormat !== undefined && !(SOCIAL_CAROUSEL_FORMATS as readonly string[]).includes(carouselFormat)) {
    console.error(`ERRO: --carousel-format inválido: ${carouselFormat}. Use: ${SOCIAL_CAROUSEL_FORMATS.join(", ")}.`);
    process.exit(1);
  }

  const url = values["url"];
  if (url !== undefined && !/^https?:\/\/(www\.)?(x|twitter)\.com\/[^/]+\/status\/\d+/.test(url)) {
    console.error(
      `ERRO: --url não é uma URL real de tweet: ${url}. Omita --url quando o Buffer não devolveu a URL (status scheduled) — grava null.`,
    );
    process.exit(1);
  }

  const entry: PostEntry = {
    platform: "twitter",
    destaque,
    url: url ?? null,
    status: status as PostEntry["status"],
    scheduled_at: values["scheduled-at"] ?? null,
    ...(values["reason"] ? { reason: values["reason"] } : {}),
    ...(values["buffer-post-id"] ? { buffer_post_id: values["buffer-post-id"] } : {}),
    ...(carouselFormat ? { carousel_format: carouselFormat } : {}),
    ...(flags.has("manual") ? { manual: true } : {}),
  };

  appendSocialPosts(publishedPath, [keepManualFlag(publishedPath, keepSentCarouselFormat(publishedPath, entry))]);
  console.log(`OK twitter/${destaque} — ${status} — gravado em ${publishedPath}`);
}

if (isMainModule(import.meta.url)) {
  main();
}
