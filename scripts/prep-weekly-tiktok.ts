/**
 * prep-weekly-tiktok.ts (#14859)
 *
 * Carrossel SEMANAL (`/diaria-retro-semanal`) no TikTok, em photo mode, pela
 * Buffer, no mesmo canal do vertical e do carrossel diário
 * (`publishing.shorts.tiktok_buffer_channel_id`). Mesmo molde do X semanal
 * (`prep-weekly-twitter.ts`) e do TikTok diário (`prep-tiktok-posts.ts`): a
 * Buffer só é alcançável pelo MCP da sessão, então este script devolve a
 * lista exata de posts e a skill chama `create_post` por item, gravando o
 * resultado com `append-tiktok-published.ts` no `06-weekly-published.json`.
 *
 * Diferente do X, NÃO reconstrói a seleção: lê a variante do TikTok que
 * `publish-weekly-social.ts` grava em
 * `data/weekly/{saturday}-{mode}/_internal/06-carousel-urls.json` → `tiktok`
 * (`buildWeeklyTikTokVariant`) no `--schedule` (ou `--images-only`). Assim o
 * TikTok publica exatamente os slides e a ordem que os outros canais
 * publicaram, com duas trocas: o último slide é o CTA do TikTok ("Assine em
 * diar.ia.br", decisão do editor de 06/12/2026, #13709) e a legenda é a do
 * Instagram com "link da bio" trocado por "em diar.ia.br".
 *
 * Regras:
 * - Gate: `publishing.social.tiktok.enabled` (false = desligado) e canal da
 *   Buffer configurado.
 * - Tudo-ou-nada: manifesto ausente, variante com `error` ou sem slides vira
 *   `skipped` com o motivo (entry `skipped` no store); sem fallback para o
 *   CTA do Instagram.
 * - `dueAt` = o mesmo `scheduledAt` dos outros canais da rodada. Já passado
 *   (ou a menos de 5 min) = `skipped`; a mais de `TIKTOK_MAX_LEAD_HOURS` =
 *   adiado (`deferred_lead`, fila de 10 posts do plano free da Buffer).
 * - Retomada: entry `tiktok`/`weekly-{mode}` em `RESUME_SKIP_STATUSES` não
 *   volta, e o prep nunca grava `skipped` por cima dela.
 *
 * Uso:
 *   npx tsx scripts/prep-weekly-tiktok.ts --saturday 261205 [--mode clicked|highlights|both] [--no-skip-existing]
 *
 * Output (stdout, JSON): { enabled, reason?, channel_id, out_path,
 *   posts: [{ destaque, text, title, dueAt, images: [{url}] }], skipped: [{destaque, reason}] }
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { parseEditionDate } from "./compute-social-schedule.ts";
import { appendSocialPosts, readSocialPublished, RESUME_SKIP_STATUSES, type PostEntry } from "./lib/social-published-store.ts";
import { exceedsTikTokLead, tiktokDeferredUntil, TIKTOK_MAX_LEAD_HOURS, TIKTOK_PHOTO_MAX_IMAGES } from "./lib/tiktok-carousel.ts";
import type { TikTokPrepPost } from "./prep-tiktok-posts.ts";
refuseDryRunEntrypoint(import.meta.url, "prep-weekly-tiktok.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export type WeeklyTikTokMode = "highlights" | "clicked";

/** Margem mínima entre o dispatch e o `dueAt` (a Buffer recusa horário no passado). */
export const WEEKLY_TIKTOK_MIN_LEAD_MS = 5 * 60_000;

export interface WeeklyTikTokPrepResult {
  enabled: boolean;
  reason?: string;
  channel_id: string | null;
  out_path: string;
  posts: TikTokPrepPost[];
  skipped: Array<{ destaque: string; reason: string }>;
}

export function weeklyCarouselManifestPath(dataRoot: string, saturday: string, mode: WeeklyTikTokMode): string {
  return resolve(dataRoot, "weekly", `${saturday}-${mode}`, "_internal", "06-carousel-urls.json");
}

interface ManifestTikTok {
  urls?: unknown;
  caption?: unknown;
  title?: unknown;
  scheduled_at?: unknown;
  error?: unknown;
}

/** Pure: valida a variante do TikTok do manifesto. */
export function parseWeeklyTikTokVariant(
  manifest: { tiktok?: ManifestTikTok } | null,
): { ok: true; urls: string[]; caption: string; title: string; scheduledAt: string } | { ok: false; reason: string } {
  const t = manifest?.tiktok;
  if (!t) return { ok: false, reason: "06-carousel-urls.json sem a variante do TikTok (carrossel gerado antes do #14859?): rode publish-weekly-social.ts --images-only deste modo de novo" };
  if (typeof t.error === "string") return { ok: false, reason: `variante do TikTok indisponível: ${t.error}` };
  const urls = Array.isArray(t.urls) ? t.urls.filter((u): u is string => typeof u === "string" && /^https:\/\//.test(u)) : [];
  if (urls.length < 3 || urls.length !== (t.urls as unknown[]).length) return { ok: false, reason: "variante do TikTok com slides ausentes ou inválidos (tudo-ou-nada)" };
  if (typeof t.caption !== "string" || !t.caption.trim()) return { ok: false, reason: "variante do TikTok sem legenda" };
  if (typeof t.title !== "string" || !t.title.trim()) return { ok: false, reason: "variante do TikTok sem título" };
  if (typeof t.scheduled_at !== "string" || Number.isNaN(Date.parse(t.scheduled_at))) return { ok: false, reason: "variante do TikTok sem horário válido" };
  return { ok: true, urls, caption: t.caption, title: t.title, scheduledAt: t.scheduled_at };
}

export function prepWeeklyTikTok(
  saturday: string,
  modes: WeeklyTikTokMode[],
  opts: { dataRoot?: string; config?: unknown; now?: number; skipExisting?: boolean } = {},
): WeeklyTikTokPrepResult {
  const dataRoot = opts.dataRoot ?? resolve(ROOT, "data");
  const now = opts.now ?? Date.now();
  const skipExisting = opts.skipExisting ?? true;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const config: any = opts.config ?? JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
  const outPath = resolve(dataRoot, "weekly", saturday, "06-weekly-published.json");
  const off = (reason: string): WeeklyTikTokPrepResult => ({ enabled: false, reason, channel_id: null, out_path: outPath, posts: [], skipped: [] });

  if (config?.publishing?.social?.tiktok?.enabled === false) return off("publishing.social.tiktok.enabled=false");
  const channelId: unknown = config?.publishing?.shorts?.tiktok_buffer_channel_id;
  if (typeof channelId !== "string" || !channelId) return off("publishing.shorts.tiktok_buffer_channel_id ausente (canal TikTok na Buffer, #11515)");

  mkdirSync(dirname(outPath), { recursive: true });
  const published = readSocialPublished(outPath);
  const existingFor = (d: string) => published.posts.find((p) => p.platform === "tiktok" && p.destaque === d && RESUME_SKIP_STATUSES.has(p.status));
  const posts: TikTokPrepPost[] = [];
  const skipped: WeeklyTikTokPrepResult["skipped"] = [];
  const storeEntries: PostEntry[] = [];
  const skip = (destaque: string, reason: string, record = true) => {
    skipped.push({ destaque, reason });
    if (record && !existingFor(destaque)) storeEntries.push({ platform: "tiktok", destaque, url: null, status: "skipped", scheduled_at: null, reason });
  };

  for (const mode of modes) {
    const destaque = `weekly-${mode}`;
    if (skipExisting) {
      const existing = existingFor(destaque);
      if (existing) {
        skip(destaque, `already ${existing.status}`, false);
        continue;
      }
    }
    const manifestPath = weeklyCarouselManifestPath(dataRoot, saturday, mode);
    if (!existsSync(manifestPath)) {
      skip(destaque, `manifesto ausente (${manifestPath}): rode publish-weekly-social.ts --mode ${mode} --schedule antes`);
      continue;
    }
    let manifest: { tiktok?: ManifestTikTok } | null;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (e) {
      skip(destaque, `manifesto ilegível (${(e as Error).message})`);
      continue;
    }
    const v = parseWeeklyTikTokVariant(manifest);
    if (!v.ok) {
      skip(destaque, v.reason);
      continue;
    }
    if (v.urls.length > TIKTOK_PHOTO_MAX_IMAGES) {
      skip(destaque, `${v.urls.length} imagens passam do teto do TikTok (${TIKTOK_PHOTO_MAX_IMAGES})`);
      continue;
    }
    const due = Date.parse(v.scheduledAt);
    if (due - now < WEEKLY_TIKTOK_MIN_LEAD_MS) {
      skip(destaque, `dueAt ${v.scheduledAt} já passou (ou falta menos de 5 min): carrossel semanal do TikTok não agendado`);
      continue;
    }
    if (exceedsTikTokLead(v.scheduledAt, now)) {
      skip(
        destaque,
        `deferred_lead: dueAt ${v.scheduledAt} a mais de ${TIKTOK_MAX_LEAD_HOURS} h do dispatch (fila de 10 posts/canal do plano free da Buffer); rode de novo depois de ${tiktokDeferredUntil(v.scheduledAt)}`,
      );
      continue;
    }
    posts.push({ destaque, text: v.caption, title: v.title, dueAt: v.scheduledAt, images: v.urls.map((url) => ({ url })) });
  }

  if (storeEntries.length) appendSocialPosts(outPath, storeEntries);
  return { enabled: true, channel_id: channelId, out_path: outPath, posts, skipped };
}

function main() {
  const { flags, values } = parseArgs(process.argv.slice(2));
  const saturday = values["saturday"];
  if (!saturday) {
    console.error("ERRO: --saturday AAMMDD é obrigatório (data explícita, nunca inferida de today()).");
    process.exit(1);
  }
  try {
    parseEditionDate(saturday);
  } catch (e) {
    console.error(`ERRO: ${(e as Error).message}`);
    process.exit(1);
  }
  const modeArg = values["mode"] ?? "both";
  if (modeArg !== "clicked" && modeArg !== "highlights" && modeArg !== "both") {
    console.error(`ERRO: --mode inválido: '${modeArg}' (esperado 'clicked', 'highlights' ou 'both').`);
    process.exit(1);
  }
  const modes: WeeklyTikTokMode[] = modeArg === "both" ? ["highlights", "clicked"] : [modeArg];
  const result = prepWeeklyTikTok(saturday, modes, { skipExisting: !flags.has("no-skip-existing") });
  console.log(JSON.stringify(result, null, 2));
}

if (isMainModule(import.meta.url)) {
  main();
}
