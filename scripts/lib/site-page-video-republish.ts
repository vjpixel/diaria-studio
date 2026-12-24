/**
 * scripts/lib/site-page-video-republish.ts (#12080, item 3)
 *
 * "Atualizar a página da edição depois do envio quando o vídeo aparecer."
 *
 * A página `diar.ia.br/p/{slug}` sai no início da Etapa 5 (§5b-site). Se o
 * vídeo do D1 ainda não tinha URL nessa hora (261028, 261103), a página fica
 * com a imagem apontando pro canal. Quem grava a URL depois é a task
 * `Diaria-Video-D1-Link-Watch` (`video-d1-link-watch.ts`, 06:05 BRT); com o
 * desfecho `aplicado`, ela consulta esta decisão e, se for o caso, roda
 * `publish-edition-site-page.ts` de novo — a página nova lê o vídeo do disco
 * (`_internal/05-video-url.txt`) e troca o link do canal pelo player.
 *
 * O state da página (`_internal/site-page-published.json`) grava a URL do
 * vídeo que a página publicada embutiu (`SITE_PAGE_VIDEO_URL_FIELD`). PURO.
 */

import { extractYouTubeVideoId } from "./diaria/d1-video-link.ts";

/** Campo do state da página com a URL do vídeo embutido (`null` = sem vídeo). */
export const SITE_PAGE_VIDEO_URL_FIELD = "video_url";

export type SiteVideoRepublishDecision =
  | { republish: true; reason: string }
  | { republish: false; reason: string };

/**
 * Republica quando a página já foi publicada e o vídeo do disco não é o que
 * ela embutiu. Página nunca publicada fica com o fluxo normal da Etapa 5/6
 * (ela vai ler o vídeo quando sair); state ilegível não republica.
 */
export function siteVideoRepublishDecision(state: unknown, videoUrl: string | null): SiteVideoRepublishDecision {
  if (!videoUrl) return { republish: false, reason: "edição sem URL de vídeo no disco" };
  const id = extractYouTubeVideoId(videoUrl);
  if (!id) return { republish: false, reason: `URL de vídeo inválida: ${videoUrl}` };
  if (!state || typeof state !== "object") return { republish: false, reason: "página da edição ainda não publicada (sem state)" };
  const s = state as Record<string, unknown>;
  if (s.published !== true) return { republish: false, reason: "página da edição ainda não publicada" };
  const embedded = typeof s[SITE_PAGE_VIDEO_URL_FIELD] === "string" ? (s[SITE_PAGE_VIDEO_URL_FIELD] as string) : null;
  if (embedded && extractYouTubeVideoId(embedded) === id) {
    return { republish: false, reason: "a página já embute este vídeo" };
  }
  return {
    republish: true,
    reason: embedded ? `a página embute outro vídeo (${embedded})` : "a página saiu sem o vídeo",
  };
}

/**
 * #16616: republicação que ficou com a PR aberta e `published: false` (ex.: o
 * GitHub demorou a refletir o head). O campo abaixo é gravado pela task e
 * herdado por `writeSitePageState` enquanto a página não for confirmada, para
 * sobreviver a uma nova tentativa que falhe sem devolver `prUrl`.
 */
export const SITE_PAGE_VIDEO_REPUBLISH_FIELD = "video_republish";

/** Vídeo que a página da PR pendente (`prUrl` sem publicação) embute. */
export const SITE_PAGE_PR_VIDEO_URL_FIELD = "pr_video_url";

/** Novas tentativas depois da republicação que ficou pendente. */
export const MAX_SITE_VIDEO_REPUBLISH_ATTEMPTS = 3;

export interface PendingVideoRepublish {
  prUrl: string;
  /** Vídeo embutido na página da PR; `null` = sem vídeo ou não registrado. */
  prVideoUrl: string | null;
  /** Tentativas já feitas para ESTE vídeo. */
  attempts: number;
}

/** PURO. `null` = nada pendente (página publicada, ou nenhuma PR registrada). */
export function pendingVideoRepublish(state: unknown, videoUrl: string | null): PendingVideoRepublish | null {
  if (!videoUrl || !state || typeof state !== "object") return null;
  const s = state as Record<string, unknown>;
  if (s.published === true) return null;
  const raw = s[SITE_PAGE_VIDEO_REPUBLISH_FIELD];
  const kept = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  const ownUrl = str(s.prUrl);
  const prUrl = ownUrl ?? str(kept.prUrl);
  if (!prUrl) return null;
  const sameVideo = kept.video_id === extractYouTubeVideoId(videoUrl);
  return {
    prUrl,
    prVideoUrl: ownUrl ? str(s[SITE_PAGE_PR_VIDEO_URL_FIELD]) : str(kept.pr_video_url),
    attempts: sameVideo && typeof kept.attempts === "number" ? kept.attempts : 0,
  };
}
