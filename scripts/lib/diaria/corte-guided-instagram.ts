/**
 * scripts/lib/diaria/corte-guided-instagram.ts (#15411)
 *
 * Miolo PURO do registro automático do Reel GUIADO de um corte avulso.
 *
 * Quando o vertical do corte passa do teto de duração da API do Instagram na
 * conta autora (`instagramReelsApiFit`, #10893/#10916), o Reel sai pelo passo
 * guiado (agendado à mão no instagram.com, #15406) e o registro do corte ficava
 * sem a URL até alguém rodar `--mark instagram=URL` depois do horário. O timer
 * do corte (`scripts/shorts-corte-timer.ts`) passa a ler as mídias recentes da
 * conta AUTORA do corte e a registrar sozinho o Reel que casa com o corte.
 *
 * Casamento conservador (nunca grava mídia errada):
 *   - vídeo (`media_product_type` REELS ou `media_type` VIDEO/REELS);
 *   - `timestamp` a até `CORTE_GUIDED_IG_WINDOW_MS` do horário do corte;
 *   - legenda igual à legenda própria do Instagram no `corte.json`
 *     (`captions.instagram`, a chave `instagram` do `serie-captions.json`) ou
 *     começando pelo 1º parágrafo dela, ou começando pelo título do corte
 *     (com no mínimo `CORTE_GUIDED_IG_MIN_PREFIX_CHARS` caracteres);
 *   - com permalink (o registro grava permalink + id, como o `--mark`).
 * Um candidato → registra. Nenhum → tenta na próxima execução. Dois ou mais →
 * ambíguo (o timer alarma com os candidatos). Leitura que não cobriu a janela
 * inteira (teto de páginas) → incompleto: não registra, nem com um só match.
 */

import { instagramAuthorUsername, loadInstagramApiMaxSeconds, instagramReelsApiFit, loadShortsConfig, type ShortPublishedEntry } from "./short-video.ts";
import { CORTE_TIMER_TASK, withCorteShortsOverrides, type CorteSpec } from "./short-corte.ts";

/** Janela em torno do horário do corte em que o Reel agendado pode cair (o mesmo ±90 min do `--confirm-instagram`, #10978). */
export const CORTE_GUIDED_IG_WINDOW_MS = 90 * 60_000;

/** Prefixo mínimo (título ou 1º parágrafo da legenda) para valer como "começando igual". */
export const CORTE_GUIDED_IG_MIN_PREFIX_CHARS = 15;

/** Destino do Reel guiado (o único destino do timer que tem passo guiado por duração). */
export const CORTE_GUIDED_IG_DESTINATION = "instagram";

/** Pure: a autora do Reels deste corte (override do `corte.json`, senão a config). `null` = conta da diar.ia.br do env. */
export function corteInstagramAuthorPage(config: unknown, spec: Pick<CorteSpec, "instagram_author_page">): string | null {
  return spec.instagram_author_page !== undefined ? spec.instagram_author_page : loadShortsConfig(config).instagramAuthorPage;
}

/** Pure: o vídeo que o Instagram do corte sobe (o próprio do destino, #15310, senão o `video`). */
export function corteInstagramVideoRef(spec: Pick<CorteSpec, "video" | "videos">): string {
  return spec.videos?.[CORTE_GUIDED_IG_DESTINATION] ?? spec.video;
}

/**
 * Pure: o Instagram deste corte é guiado (o vídeo passa do teto da API na conta
 * autora)? Devolve o motivo, ou `null` quando cabe na API. Mesma regra do plano
 * do publish-shorts (`instagramReelsApiFit`): duração ilegível ou teto
 * desligado = cabe (a API decide), e o timer segue publicando pela API.
 */
export function corteInstagramGuidedReason(config: unknown, spec: Pick<CorteSpec, "instagram_author_page" | "instagram_collaborators">, durationSeconds: number | null): string | null {
  const author = corteInstagramAuthorPage(config, spec);
  const effective = withCorteShortsOverrides(config, spec);
  const label = author === null ? "da diar.ia.br (env)" : `vinculada à página ${author}`;
  const fit = instagramReelsApiFit(durationSeconds, loadInstagramApiMaxSeconds(effective, author), label);
  return fit.fits ? null : fit.reason;
}

/**
 * Pure (#15406): o `detail` do item `instagram` guiado no plano do corte. A
 * autora e os collabs saem da config EFETIVA do corte (o preset da série grava
 * `instagram_author_page`/`instagram_collaborators` no `corte.json`), nunca da
 * rota fixa da edição (@diar.ia.br autora, `--confirm-instagram`). A rota é a
 * do instagram.com (Programar conteúdo), não o Business Suite, que não enxerga
 * a página da @vjpixel. O registro é do timer do corte (#15411): `--mark` só
 * quando ele alarmar.
 */
export function corteGuidedInstagramDetail(input: {
  reason: string;
  hhmm: string;
  authorPage: string | null;
  collaborators: readonly string[];
}): string {
  const username = instagramAuthorUsername(input.authorPage);
  const author = username ? `@${username}` : `a conta do Instagram da página ${input.authorPage}`;
  const collabs = input.collaborators.filter((c) => c && c !== username).map((c) => `@${c}`);
  const collabText = collabs.length ? `, com ${collabs.join(" e ")} em collab (Adicionar colaboradores)` : "";
  return (
    `${input.reason} — agende pelo instagram.com no Chrome (Passo 5 da /diaria-serie-vertical): ` +
    `trocar para ${author} (autora)${collabText}, Criar > Postar com o arquivo comprimido do campo upload (até 10 MB), ` +
    `proporção Original, Programar conteúdo para as ${input.hhmm} BRT (horário já chegado: postar na hora) e conferir em instagram.com/scheduled_content/. ` +
    `O timer do corte (${CORTE_TIMER_TASK}) registra o Reel sozinho depois do horário; --mark instagram=URL só se ele alarmar`
  );
}

export interface CorteGuidedCandidate {
  id: string;
  permalink: string | null;
  timestamp: string;
  /** A legenda casa com a do corte. */
  captionMatches: boolean;
  /** O `timestamp` cai na janela do horário do corte. */
  inWindow: boolean;
}

export type CorteGuidedDecision =
  | { kind: "register"; entry: ShortPublishedEntry; candidate: CorteGuidedCandidate; candidates: CorteGuidedCandidate[] }
  /** Nenhum Reel casa (ainda): a próxima execução tenta de novo. */
  | { kind: "none"; reason: string; candidates: CorteGuidedCandidate[] }
  /** Mais de um Reel casa: nada é gravado, o editor escolhe. */
  | { kind: "ambiguous"; reason: string; candidates: CorteGuidedCandidate[] }
  /** A leitura parou no teto de páginas antes da janela: nada é gravado. */
  | { kind: "incomplete"; reason: string; candidates: CorteGuidedCandidate[] };

function normalize(s: string): string {
  return s.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Normaliza o `timestamp` do Instagram (`2026-12-12T21:00:00+0000`) para ms. */
export function parseInstagramTimestamp(ts: unknown): number {
  if (typeof ts !== "string") return Number.NaN;
  return Date.parse(ts.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
}

/** Pure: o 1º parágrafo (até a 1ª linha em branco) de um texto. */
function firstParagraph(text: string): string {
  return text.split(/\n\s*\n/)[0] ?? "";
}

/**
 * Pure: a legenda da mídia casa com a do corte? Igual à `caption` esperada, ou
 * começando pelo 1º parágrafo dela, ou começando pelo título. Prefixo curto
 * demais (< `CORTE_GUIDED_IG_MIN_PREFIX_CHARS`) não conta: casaria qualquer coisa.
 */
export function corteGuidedCaptionMatches(caption: unknown, expected: { caption?: string | null; title?: string | null }): boolean {
  if (typeof caption !== "string" || !caption.trim()) return false;
  const c = normalize(caption);
  const prefixes: string[] = [];
  if (expected.caption && expected.caption.trim()) {
    const full = normalize(expected.caption);
    if (c === full) return true;
    prefixes.push(normalize(firstParagraph(expected.caption)));
  }
  if (expected.title && expected.title.trim()) prefixes.push(normalize(expected.title));
  return prefixes.some((p) => Array.from(p).length >= CORTE_GUIDED_IG_MIN_PREFIX_CHARS && c.startsWith(p));
}

function isVideoMedia(m: any): boolean {
  return m?.media_product_type === "REELS" || m?.media_type === "VIDEO" || m?.media_type === "REELS";
}

/**
 * Pure: decide qual mídia da conta autora é o Reel guiado do corte. `media` é a
 * leitura de `/{ig-user}/media` (`data`, mais nova primeiro, e
 * `windowCovered`: a leitura chegou ao início da janela). `atIso` é o horário
 * do corte. Nunca grava com dúvida: dois ou mais matches são ambíguos, e
 * leitura incompleta não registra nem um match único.
 */
export function decideCorteGuidedInstagram(input: {
  media: { data: unknown[]; windowCovered: boolean };
  expected: { caption?: string | null; title?: string | null };
  atIso: string;
  windowMs?: number;
}): CorteGuidedDecision {
  const at = Date.parse(input.atIso);
  if (Number.isNaN(at)) throw new Error(`horário do corte inválido: ${input.atIso}`);
  if (!Array.isArray(input.media?.data)) throw new Error(`leitura do /media sem lista: ${JSON.stringify(input.media ?? null).slice(0, 200)}`);
  const windowMs = input.windowMs ?? CORTE_GUIDED_IG_WINDOW_MS;
  const all: CorteGuidedCandidate[] = input.media.data
    .filter((m: any) => typeof m?.id === "string" && isVideoMedia(m))
    .map((m: any) => {
      const ts = parseInstagramTimestamp(m.timestamp);
      return {
        id: m.id as string,
        permalink: typeof m.permalink === "string" && m.permalink ? (m.permalink as string) : null,
        timestamp: String(m.timestamp ?? ""),
        captionMatches: corteGuidedCaptionMatches(m.caption, input.expected),
        inWindow: Number.isFinite(ts) && Math.abs(ts - at) <= windowMs,
      };
    })
    .sort((a, b) => parseInstagramTimestamp(b.timestamp) - parseInstagramTimestamp(a.timestamp));
  // Para o alarme: tudo o que pode ser o Reel (na janela, ou com a legenda do corte fora dela).
  const candidates = all.filter((c) => c.inWindow || c.captionMatches);
  const matches = all.filter((c) => c.inWindow && c.captionMatches);
  const minutes = Math.round(windowMs / 60_000);
  if (matches.length > 1) {
    return { kind: "ambiguous", reason: `${matches.length} Reels com a legenda do corte a até ${minutes} min do horário: o timer não escolhe`, candidates: matches };
  }
  if (!input.media.windowCovered) {
    return { kind: "incomplete", reason: `a leitura da conta parou no teto de páginas sem chegar a ${minutes} min antes do horário: pode haver Reel do corte não lido`, candidates };
  }
  if (!matches.length) {
    return { kind: "none", reason: `nenhum Reel com a legenda do corte a até ${minutes} min do horário (${all.length} vídeo(s) lido(s) na conta)`, candidates };
  }
  const hit = matches[0];
  if (!hit.permalink) {
    return { kind: "none", reason: `o Reel ${hit.id} casa com o corte, mas veio sem permalink: o timer não registra sem a URL`, candidates };
  }
  const ts = parseInstagramTimestamp(hit.timestamp);
  return {
    kind: "register",
    candidate: hit,
    candidates,
    entry: { destination: CORTE_GUIDED_IG_DESTINATION, status: "published", id: hit.id, url: hit.permalink, scheduled_at: null, at: new Date(ts).toISOString() },
  };
}

/** Pure: a lista de candidatos em texto, para o motivo do alarme. */
export function formatCorteGuidedCandidates(candidates: readonly CorteGuidedCandidate[]): string {
  if (!candidates.length) return "nenhum candidato na conta";
  return candidates
    .map((c) => `${c.permalink ?? `(sem permalink, id ${c.id})`} ${c.timestamp}${c.captionMatches ? " [legenda do corte]" : ""}${c.inWindow ? " [perto do horário]" : ""}`)
    .join("; ");
}
