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
import { CORTE_TIMER_TASK, withCorteShortsOverrides, type CorteGuidedSchedule, type CorteSpec } from "./short-corte.ts";
import { resolveEditionScheduledAt } from "../edition-scheduled-at.ts";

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
  /** #15451: slug do corte, para o comando que grava a marca de "agendado à mão". */
  slug?: string;
}): string {
  const username = instagramAuthorUsername(input.authorPage);
  const author = username ? `@${username}` : `a conta do Instagram da página ${input.authorPage}`;
  const collabs = input.collaborators.filter((c) => c && c !== username).map((c) => `@${c}`);
  const collabText = collabs.length ? `, com ${collabs.join(" e ")} em collab (Adicionar colaboradores)` : "";
  return (
    `${input.reason} — agende pelo instagram.com no Chrome (Passo 5 da /diaria-serie-vertical): ` +
    `trocar para ${author} (autora)${collabText}, Criar > Postar com o arquivo comprimido do campo upload (até 10 MB), ` +
    `proporção Original, Programar conteúdo para as ${input.hhmm} BRT (horário já chegado: postar na hora) e conferir em instagram.com/scheduled_content/. ` +
    `O timer do corte (${CORTE_TIMER_TASK}) registra o Reel sozinho depois do horário; --mark instagram=URL só se ele alarmar. ` +
    `Logo depois de programar, grave a marca de agendado à mão (${input.slug ? `--corte ${input.slug} ` : ""}--mark instagram=scheduled), ` +
    `para o --cancel, o --reschedule e a troca de vídeo enxergarem o post (#15451)`
  );
}

/** #15451: as duas formas do `--mark` que mexem na marca de "agendado à mão" do corte. */
export const CORTE_GUIDED_MARK_SCHEDULED = `${CORTE_GUIDED_IG_DESTINATION}=scheduled`;
export const CORTE_GUIDED_MARK_UNSCHEDULED = `${CORTE_GUIDED_IG_DESTINATION}=unscheduled`;

/** Pure (#15451): o `--mark` é a marca de "agendado à mão" (`instagram=scheduled`/`unscheduled`)? */
export function parseCorteGuidedMarkArg(raw: string | undefined): "scheduled" | "unscheduled" | null {
  if (raw === CORTE_GUIDED_MARK_SCHEDULED) return "scheduled";
  if (raw === CORTE_GUIDED_MARK_UNSCHEDULED) return "unscheduled";
  return null;
}

/**
 * Pure (#15451): a conta onde o Reel guiado do corte é agendado, em texto
 * (`@usuario`, ou a página quando o usuário não é conhecido).
 */
export function corteGuidedAccountLabel(authorPage: string | null): string {
  const username = instagramAuthorUsername(authorPage);
  if (username) return `@${username}`;
  return authorPage === null ? "a conta do Instagram da diar.ia.br" : `a conta do Instagram da página ${authorPage}`;
}

/**
 * Pure (#15451): a marca de "agendado à mão" que o `--mark instagram=scheduled`
 * grava. Sem `--scheduled-at`, o horário do corte (premissa: o passo guiado
 * programa para o horário do corte). Recusa com o Instagram já registrado
 * (o Reel saiu: a marca não diz mais nada) e horário malformado.
 */
export function buildCorteGuidedSchedule(input: {
  spec: Pick<CorteSpec, "date" | "hhmm">;
  scheduledAtArg: string | undefined;
  account: string;
  videoSha256: string | null;
  entries: readonly ShortPublishedEntry[];
  nowIso: string;
}): { ok: true; value: CorteGuidedSchedule; assumedCorteTime: boolean } | { ok: false; error: string } {
  const live = input.entries.find((e) => e.destination === CORTE_GUIDED_IG_DESTINATION && !e.cancelled_at);
  if (live) {
    return { ok: false, error: `o ${CORTE_GUIDED_IG_DESTINATION} deste corte já está no registro (${live.status}, ${live.url ?? live.id}): a marca de agendado à mão é só para o Reel ainda não saído` };
  }
  let scheduledAt: string;
  if (input.scheduledAtArg !== undefined) {
    const ms = Date.parse(input.scheduledAtArg);
    if (Number.isNaN(ms)) return { ok: false, error: `--scheduled-at precisa ser ISO 8601 (recebeu ${JSON.stringify(input.scheduledAtArg)})` };
    scheduledAt = new Date(ms).toISOString();
  } else {
    scheduledAt = resolveEditionScheduledAt(input.spec.date, input.spec.hhmm);
  }
  return {
    ok: true,
    assumedCorteTime: input.scheduledAtArg === undefined,
    value: { scheduled_at: scheduledAt, account: input.account, video_sha256: input.videoSha256, marked_at: input.nowIso },
  };
}

/**
 * Pure (#15451): o passo manual que o `--cancel`/`--reschedule` do corte
 * mostra para o Reel agendado à mão. A API não alcança esse post: só o editor,
 * no instagram.com, o exclui ou reagenda.
 */
export function corteGuidedScheduleInstruction(input: {
  slug: string;
  guided: CorteGuidedSchedule;
  op: { kind: "cancel" } | { kind: "reschedule"; date: string; hhmm: string; newAt: string | null };
  now: Date;
}): string {
  const { guided, slug } = input;
  const past = Date.parse(guided.scheduled_at) <= input.now.getTime();
  const when = `${guided.scheduled_at}${past ? " (horário já passou: confira se o Reel já está no ar antes de mexer)" : ""}`;
  const head = `Reel agendado à mão no instagram.com (passo guiado), na conta ${guided.account}, para ${when}; o script não alcança este post pela API`;
  if (input.op.kind === "cancel") {
    return `${head}. Passo manual obrigatório: excluir o post em instagram.com/scheduled_content/ (na conta ${guided.account}) e depois rodar --corte ${slug} --mark ${CORTE_GUIDED_MARK_UNSCHEDULED}. Sem isso o Reel sai no horário`;
  }
  const at = input.op.newAt ?? `${input.op.hhmm} BRT de ${input.op.date}`;
  return `${head}. Passo manual obrigatório: reagendar o post em instagram.com/scheduled_content/ (na conta ${guided.account}) para ${input.op.hhmm} BRT de ${input.op.date} e regravar a marca com --corte ${slug} --mark ${CORTE_GUIDED_MARK_SCHEDULED} --scheduled-at ${at}. Sem isso o Reel sai no horário antigo`;
}

/**
 * Pure (#15451, #15445): o `--publish --confirm-publish` do corte que levaria
 * o Instagram de novo com um Reel ainda agendado à mão (a marca existe). Só
 * passa quando o corte NÃO foi cancelado e o vídeo do Instagram é o mesmo da
 * marca (re-execução do mesmo plano): troca de vídeo ou republicar depois do
 * `--cancel` sairia em dobro (o agendado à mão + o do timer) ou com a versão
 * errada. `null` = segue; senão, o motivo da recusa.
 */
export function corteGuidedSchedulePublishRefusal(input: {
  spec: Pick<CorteSpec, "slug" | "cancelled_at" | "instagram_guided_scheduled">;
  /** Destinos que esta rodada autoriza (o `--only`, ou todos os da config). */
  destinations: readonly string[];
  /** sha256 do vídeo que o Instagram sobe nesta rodada (`null` = ausente). */
  instagramVideoSha256: string | null;
  /**
   * #15510: o registro do corte (`published.json`). Com o `instagram` já registrado e sem
   * `cancelled_at` (o timer gravou o Reel guiado), a marca não diz mais nada: o post não está
   * mais agendado à mão, e a recusa mandaria excluir em scheduled_content/ um Reel já no ar.
   */
  entries: readonly ShortPublishedEntry[];
}): string | null {
  const g = input.spec.instagram_guided_scheduled;
  if (!g || !input.destinations.includes(CORTE_GUIDED_IG_DESTINATION)) return null;
  if (input.entries.some((e) => e.destination === CORTE_GUIDED_IG_DESTINATION && !e.cancelled_at)) return null;
  const sameVideo = g.video_sha256 !== null && g.video_sha256 === input.instagramVideoSha256;
  if (!input.spec.cancelled_at && sameVideo) return null;
  const why = input.spec.cancelled_at
    ? `o corte foi cancelado em ${input.spec.cancelled_at} e o Reel agendado à mão não foi desmarcado`
    : g.video_sha256 === null
      ? "a marca não tem o sha do vídeo enviado à mão (não dá para saber se é o mesmo)"
      : "o vídeo do Instagram desta rodada não é o que foi agendado à mão";
  return (
    `o Reel do Instagram deste corte está agendado à mão em ${g.account} para ${g.scheduled_at} (marca de ${g.marked_at}) e ${why}: ` +
    `publicar de novo poria um segundo Reel (ou a versão errada) no ar. Exclua o post em instagram.com/scheduled_content/, ` +
    `rode --corte ${input.spec.slug} --mark ${CORTE_GUIDED_MARK_UNSCHEDULED} e repita (ou publique sem o Instagram, --only) (#15451)`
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
