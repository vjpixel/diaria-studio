/**
 * scripts/lib/diaria/youtube-upload.ts (#10659)
 *
 * Upload REAL do vídeo diário no `@diariabr` (YouTube Data API v3), usado por
 * `scripts/publish-youtube.ts --upload`. Toda a rede passa por `deps.fetch`
 * (injetável), então os testes cobrem o fluxo inteiro com fetch mockado.
 *
 * Sequência:
 *   1. refresh token → access token (`oauth2.googleapis.com/token`), com o
 *      MESMO client OAuth do `youtube-oauth-setup.ts` (PR #10757) e o
 *      `YOUTUBE_REFRESH_TOKEN` que ele grava. Este módulo não muda o fluxo de
 *      auth, só consome o token;
 *   2. `channels.list?mine=true` — confere que o token é do canal esperado
 *      (`YOUTUBE_CHANNEL_ID`) ANTES de subir qualquer byte;
 *   3. `videos.insert` resumable: POST de início (metadados + status com
 *      `privacyStatus`/`publishAt` do plano) → `Location` → PUT dos bytes,
 *      retomado na mesma sessão em falha transitória (#10875); falha de rede
 *      do `fetch` passa o resto da sessão para `node:https` (#17667);
 *   4. `thumbnails.set` com a capa — falha aqui NÃO desfaz o vídeo, só vira
 *      `thumbnail.ok = false` no resultado;
 *   5. releitura de `videos.list?part=status` e normalização por
 *      `resolveYouTubeState` (#573) — o estado relatado é o RELIDO, nunca o
 *      pedido. `draft` depois de pedir `publishAt` = agendamento não aceito
 *      (#15227).
 *
 * Quota (determine_quota_cost, conferido em 22/10/2026): `videos.insert`
 * custa 1 unidade no balde próprio "Video Uploads", limite 100 chamadas/dia;
 * `thumbnails.set` custa 50 unidades no balde geral de 10.000/dia.
 *
 * Erros saem como `YouTubeUploadError` com mensagem curta e acionável, sem
 * token nem stack trace. A mensagem nunca inclui o access/refresh token.
 */

import { resolveYouTubeState, type PublishState } from "../publish-state.ts";
import type { YouTubeInsertRequest } from "./youtube-video.ts";
import { YOUTUBE_THUMBNAIL_ENDPOINT } from "./youtube-video.ts";
import type { YouTubeAudioCheck } from "./youtube-audio-check.ts";
import { YOUTUBE_DESTAQUE_SHORT_UTM } from "../shared/utm-registry.ts";
import { nodeHttpsFetch } from "./node-https-fetch.ts";

export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const YOUTUBE_API_BASE = "https://www.googleapis.com/youtube/v3";

/** Registro do upload, em `_internal/` da edição. */
export const YOUTUBE_PUBLISHED_FILE = "_internal/05-youtube-published.json";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface YouTubeUploadDeps {
  fetch: FetchLike;
  now: () => Date;
  /** Espera entre retomadas do PUT (#10875). Ausente = sem espera (testes). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * #17667: transporte do PUT dos bytes depois que `fetch` falha por rede na
   * sessão. Ausente = a sessão inteira usa `fetch`.
   */
  fallbackFetch?: FetchLike;
  /** Aviso ao operador (a causa da queda some quando o alternativo completa). */
  warn?: (message: string) => void;
}

export const defaultYouTubeUploadDeps: YouTubeUploadDeps = {
  fetch: (url, init) => globalThis.fetch(url, init),
  now: () => new Date(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  fallbackFetch: (url, init) => nodeHttpsFetch(url, init),
  warn: (message) => console.error(message),
};

/**
 * Quantas vezes o PUT dos bytes é retomado na MESMA sessão resumable depois de
 * uma falha transitória (rede caindo, 5xx) antes de desistir (#10875).
 */
export const YOUTUBE_UPLOAD_MAX_RESUMES = 5;

/** Backoff exponencial entre retomadas: 1s, 2s, 4s… teto de 30s. */
export function resumeBackoffMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt - 1));
}

/** Status que a doc do resumable upload manda retomar (não recomeçar). */
const RETRYABLE_UPLOAD_STATUS = new Set([500, 502, 503, 504]);

/** Etapas que lançam `YouTubeUploadError` (antes do vídeo estar confirmado). */
export type YouTubeUploadStep = "token" | "channel" | "insert" | "upload";
/**
 * Etapas de chamada à API, inclusive as pós-upload que não lançam.
 * - `update` (#11955): o `videos.update` do `--update-scheduled`, que pede
 *   `youtube.force-ssl` (o `youtube.upload` não cobre).
 * - `playlist` (#12068): `playlistItems.list`/`insert` do podcast; só o
 *   INSERT exige `youtube.force-ssl` (o `list` passa com `youtube.readonly`).
 * - `comment` (#15246): `commentThreads.insert` do comentário do episódio
 *   (`scripts/youtube-post-comment.ts`), que também pede `youtube.force-ssl`.
 */
export type YouTubeApiStep = YouTubeUploadStep | "thumbnail" | "reread" | "update" | "playlist" | "comment";

/**
 * Pure (#15246): a resposta HTTP de erro pode melhorar tentando de novo?
 * 5xx, 429 e 403 de limite (`quotaExceeded`/`rateLimitExceeded`) sim; o resto
 * (escopo, token recusado, vídeo inexistente, comentários desligados) não.
 */
export function isTransientYouTubeHttpError(status: number, body: string): boolean {
  if (status >= 500 || status === 429) return true;
  return status === 403 && /quotaExceeded|rateLimitExceeded/i.test(body);
}

export class YouTubeUploadError extends Error {
  constructor(
    message: string,
    /**
     * Etapa em que falhou. Até `insert` nenhum byte foi enviado e nada existe
     * no canal. A partir de `upload` o vídeo PODE existir: o PUT pode ter sido
     * aceito mesmo quando a resposta falhou (5xx, rede caindo, corpo sem id).
     */
    readonly step: YouTubeUploadStep,
    /**
     * #15246: falha que pode passar sozinha (sem rede, 5xx, 429, limite de
     * taxa). Quem tenta de novo decide por este campo, nunca pelo texto da
     * mensagem (antes o timer do comentário casava regex sobre ela).
     */
    readonly transient: boolean = false,
  ) {
    super(message);
    this.name = "YouTubeUploadError";
  }
}

/** true quando a falha deixa o vídeo em estado incerto (pode ter sido criado). */
export function isIndeterminateUploadFailure(e: unknown): boolean {
  return !(e instanceof YouTubeUploadError) || e.step === "upload";
}

export interface YouTubeCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Canal esperado (`YOUTUBE_CHANNEL_ID`); obrigatório — vazio lança na etapa `channel`. */
  channelId: string;
}

/** Variáveis exigidas pelo upload; devolve as ausentes (só nomes, nunca valores). */
export function missingYouTubeCredentials(env: Record<string, string | undefined>): string[] {
  return ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "YOUTUBE_REFRESH_TOKEN", "YOUTUBE_CHANNEL_ID"].filter(
    (k) => !(env[k] ?? "").trim(),
  );
}

/** Buffer → corpo de fetch sem copiar os bytes (o vídeo pode ter centenas de MB). */
function asBody(buf: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.length);
}

/** Lê um trecho do corpo de erro sem estourar (e sem nunca ecoar o request). */
async function errorSnippet(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return "";
  }
}

/** Lê o corpo como JSON; `undefined` quando o corpo não é JSON (distinto de `null`). */
async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

/**
 * Explica falhas de `videos.insert`/`thumbnails.set`/token sem expor nada
 * sensível. Cobre os motivos que o editor consegue resolver sozinho. `step`
 * restringe mensagens que só fazem sentido numa etapa (ex.: capa customizada).
 */
export function explainYouTubeUploadError(status: number, body: string, step?: YouTubeApiStep): string {
  if (/invalid_grant/i.test(body)) {
    return "refresh token do YouTube inválido ou expirado — rode `npx tsx scripts/youtube-oauth-setup.ts` de novo (e `npm run sync-env` no 300)";
  }
  if (/invalid_client|unauthorized_client/i.test(body)) {
    // #8237: o app desktop injeta GOOGLE_CLIENT_* no ambiente com valores de OUTRO
    // client, e `loadProjectEnv` não sobrescreve var já presente. Refazer o
    // consentimento não resolve — o client errado é o do ambiente.
    return (
      "o Google recusou o client OAuth (invalid_client/unauthorized_client) — provável divergência entre " +
      "GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET do ambiente do processo e os do `.env` (#8237, ver o aviso de divergência " +
      "do `loadProjectEnv` no stderr). Rode com as vars do ambiente removidas antes de refazer o consentimento"
    );
  }
  if (status === 401) {
    return "o YouTube recusou o token (401) — refaça o consentimento com `npx tsx scripts/youtube-oauth-setup.ts`";
  }
  if (status === 403 && /quotaExceeded|dailyLimitExceeded/i.test(body)) {
    return (
      "quota diária da YouTube Data API esgotada (videos.insert: balde próprio \"Video Uploads\", 100 chamadas/dia; " +
      "thumbnails.set: 50 unidades do balde geral de 10.000/dia) — tente amanhã ou suba à mão no Studio"
    );
  }
  if (status === 403 && step === "comment" && /commentsDisabled/i.test(body)) {
    return "os comentários estão desativados neste vídeo — ative no YouTube Studio (Detalhes > Comentários) antes de comentar";
  }
  if (status === 403 && /uploadLimitExceeded/i.test(body)) {
    return "o canal atingiu o limite de uploads do YouTube — suba à mão no Studio mais tarde";
  }
  if (status === 403 && /insufficientPermissions|insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(body)) {
    return youtubeScopeInsufficientMessage(step);
  }
  if (status === 403 && /accessNotConfigured|has not been used|is disabled/i.test(body)) {
    return "YouTube Data API v3 não está ativada no projeto GCP do client OAuth";
  }
  if (status === 403 && /forbidden/i.test(body)) {
    return step === "thumbnail"
      ? "o YouTube recusou a capa (403 forbidden) — para capa customizada o canal precisa estar verificado (youtube.com/verify)"
      : `o YouTube recusou (403 forbidden${step ? `, etapa ${step}` : ""}) — o token não tem permissão para essa operação neste canal`;
  }
  return `YouTube API respondeu ${status}: ${body.slice(0, 300)}`;
}

/**
 * #11955: o escopo que falta depende da etapa. `videos.update` (o
 * `--update-scheduled`) pede `youtube.force-ssl` (ou `youtube`); o
 * `youtube.upload` só cobre `videos.insert` e `thumbnails.set`. Antes a
 * mensagem citava sempre o `youtube.upload`, e o token que acabara de subir o
 * Short parecia "sem upload". `videos.list` (`reread`) e `channels.list`
 * (`channel`) pedem `youtube.readonly`.
 */
export function youtubeScopeInsufficientMessage(step?: YouTubeApiStep): string {
  const redo = "refaça o consentimento com `npx tsx scripts/youtube-oauth-setup.ts` deixando todos os escopos marcados (e `npm run sync-env` no 300)";
  if (step === "update") return `token sem o escopo youtube.force-ssl, que o videos.update (troca de título/descrição do vídeo agendado) exige; o youtube.upload só cobre o upload e a capa — ${redo}`;
  if (step === "playlist") return `token sem o escopo youtube.force-ssl, que o playlistItems.insert (vídeo na playlist do podcast) exige; o youtube.upload não cobre — ${redo}`;
  if (step === "comment") return `token sem o escopo youtube.force-ssl, que o commentThreads.insert (comentário do episódio) exige; o youtube.upload não cobre — ${redo}`;
  if (step === "reread" || step === "channel") return `token sem o escopo youtube.readonly (leitura do vídeo/canal) — ${redo}`;
  return `token sem o escopo youtube.upload — ${redo}`;
}

/** #15246: erro HTTP de uma etapa, com a mensagem explicada e `transient` pelo status. */
function httpUploadError(status: number, body: string, step: YouTubeUploadStep): YouTubeUploadError {
  return new YouTubeUploadError(explainYouTubeUploadError(status, body, step), step, isTransientYouTubeHttpError(status, body));
}

/** Troca o refresh token por um access token. */
export async function refreshYouTubeAccessToken(deps: YouTubeUploadDeps, creds: YouTubeCredentials): Promise<string> {
  let res: Response;
  try {
    res = await deps.fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        refresh_token: creds.refreshToken,
        grant_type: "refresh_token",
      }),
    });
  } catch (e) {
    throw new YouTubeUploadError(`sem rede para renovar o token do YouTube: ${(e as Error).message}`, "token", true);
  }
  if (!res.ok) throw httpUploadError(res.status, await errorSnippet(res), "token");
  const json = (await readJson(res)) as { access_token?: unknown } | null | undefined;
  if (json === undefined) {
    throw new YouTubeUploadError(`a troca do refresh token devolveu corpo não-JSON (HTTP ${res.status})`, "token");
  }
  if (!json || typeof json.access_token !== "string" || !json.access_token) {
    throw new YouTubeUploadError("a troca do refresh token não devolveu access_token", "token");
  }
  return json.access_token;
}

/** Confere que o token pertence ao canal esperado antes de subir qualquer byte. */
export async function assertExpectedChannel(deps: YouTubeUploadDeps, token: string, expectedChannelId: string): Promise<void> {
  if (!expectedChannelId.trim()) {
    throw new YouTubeUploadError("canal esperado vazio (YOUTUBE_CHANNEL_ID) — sem ele não dá para conferir o token; nada foi enviado", "channel");
  }
  let res: Response;
  try {
    res = await deps.fetch(`${YOUTUBE_API_BASE}/channels?part=id&mine=true`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch (e) {
    throw new YouTubeUploadError(`sem rede para conferir o canal do token: ${(e as Error).message}`, "channel", true);
  }
  if (!res.ok) throw httpUploadError(res.status, await errorSnippet(res), "channel");
  const json = (await readJson(res)) as { items?: Array<{ id?: unknown }> } | null | undefined;
  if (json === undefined) {
    throw new YouTubeUploadError(`channels.list devolveu corpo não-JSON (HTTP ${res.status}) — nada foi enviado`, "channel");
  }
  const ids = (json?.items ?? []).map((i) => i.id).filter((id): id is string => typeof id === "string");
  if (!ids.includes(expectedChannelId)) {
    throw new YouTubeUploadError(
      `o token não é do canal esperado (YOUTUBE_CHANNEL_ID=${expectedChannelId}; token vê ${ids.join(", ") || "nenhum canal"}) — nada foi enviado`,
      "channel",
    );
  }
}

/** POST de início do resumable upload; devolve a URL de sessão (`Location`). */
export async function startResumableUpload(deps: YouTubeUploadDeps, token: string, request: YouTubeInsertRequest): Promise<string> {
  let res: Response;
  try {
    res = await deps.fetch(request.url, {
      method: request.method,
      headers: { ...request.headers, Authorization: `Bearer ${token}` },
      body: JSON.stringify(request.body),
    });
  } catch (e) {
    throw new YouTubeUploadError(`sem rede para abrir a sessão de upload (videos.insert): ${(e as Error).message}`, "insert");
  }
  if (!res.ok) throw new YouTubeUploadError(explainYouTubeUploadError(res.status, await errorSnippet(res), "insert"), "insert");
  const location = res.headers.get("location");
  if (!location) throw new YouTubeUploadError("videos.insert não devolveu a URL de upload (header Location)", "insert");
  return location;
}

export interface UploadedVideoResource {
  id: string;
  snippet?: { channelId?: string; title?: string };
  status?: {
    uploadStatus?: string;
    privacyStatus?: string;
    publishAt?: string | null;
    /** Presente quando `uploadStatus = rejected`. */
    rejectionReason?: string;
    /** Presente quando `uploadStatus = failed`. */
    failureReason?: string;
  };
}

/**
 * Bytes já confirmados pelo servidor a partir do header `Range` de uma
 * resposta 308 (`bytes=0-N` → N+1). Sem header = nada recebido (0).
 */
export function parseUploadedRange(range: string | null, total: number): number {
  if (!range) return 0;
  const m = /^bytes=0-(\d+)$/.exec(range.trim());
  if (!m) throw new YouTubeUploadError(`a sessão de upload devolveu Range inesperado: ${JSON.stringify(range.slice(0, 80))}`, "upload");
  const received = Number(m[1]) + 1;
  if (received > total) {
    throw new YouTubeUploadError(`a sessão de upload diz ter recebido ${received} bytes de um vídeo de ${total}`, "upload");
  }
  return received;
}

/** Resultado de uma ida à sessão resumable (envio de bytes ou consulta de status). */
type UploadAttempt =
  | { kind: "done"; res: Response }
  | { kind: "incomplete"; received: number }
  | { kind: "transient"; why: string };

/**
 * Classifica a resposta de um PUT na sessão: 2xx = terminou; 308 = parcial
 * (retomar do `Range`); 5xx da lista de retomada = transitório; resto lança.
 */
async function classifyUploadResponse(res: Response, total: number): Promise<UploadAttempt> {
  if (res.ok) return { kind: "done", res };
  if (res.status === 308) return { kind: "incomplete", received: parseUploadedRange(res.headers.get("range"), total) };
  const body = await errorSnippet(res);
  if (RETRYABLE_UPLOAD_STATUS.has(res.status)) return { kind: "transient", why: explainYouTubeUploadError(res.status, body, "upload") };
  if (res.status === 404 || res.status === 410) {
    throw new YouTubeUploadError(
      `a sessão de upload expirou (HTTP ${res.status}) — não dá para retomar; confira o canal antes de subir de novo`,
      "upload",
    );
  }
  throw new YouTubeUploadError(explainYouTubeUploadError(res.status, body, "upload"), "upload");
}

/**
 * #17667: `fetch failed` sozinho não diz nada; o motivo do undici vem em
 * `error.cause` (às vezes aninhado). A query de URL sai mascarada: a URL da
 * sessão resumable carrega o `upload_id`, que autoriza o envio.
 */
export function describeFetchError(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let depth = 0; cur && depth < 4; depth++) {
    const err = cur as { message?: unknown; code?: unknown; cause?: unknown; errors?: unknown };
    const message = typeof err.message === "string" ? err.message : typeof cur === "string" ? cur : "";
    const code = typeof err.code === "string" && !message.includes(err.code) ? err.code : "";
    const part = [code, message].filter(Boolean).join(" ");
    if (part) parts.push(part);
    // AggregateError (falha em todos os endereços): o motivo está em `errors`.
    cur = err.cause ?? (Array.isArray(err.errors) ? err.errors[0] : undefined);
  }
  return (parts.join(" <- causa: ") || String(e))
    .replace(/(https?:\/\/[^\s?]+)\?\S+/g, "$1?…")
    // Fora de URL completa (só o path, por exemplo) o `upload_id` também não sai.
    .replace(/upload_id=[^&\s"']+/g, "upload_id=…");
}

/**
 * PUT dos bytes na sessão resumable; devolve o resource `videos` criado.
 *
 * Retomável (#10875): em falha transitória (rede caindo, 500/502/503/504) ou
 * resposta 308 parcial, consulta a MESMA `sessionUrl` (PUT vazio com o
 * Content-Range de consulta, `bytes ` + `*` + `/N`) e reenvia só a partir do último byte
 * confirmado, até `maxResumes` retomadas. Esgotadas, lança na etapa `upload`
 * (o vídeo PODE existir — `isIndeterminateUploadFailure`).
 *
 * #17667: na 1ª falha de REDE de `deps.fetch`, consultas e reenvios seguintes
 * desta sessão saem por `deps.fallbackFetch` (mesmo teto de retomadas).
 */
export async function putVideoBytes(
  deps: YouTubeUploadDeps,
  token: string,
  sessionUrl: string,
  file: Buffer,
  contentType: string,
  opts: { maxResumes?: number } = {},
): Promise<UploadedVideoResource> {
  const total = file.length;
  const maxResumes = opts.maxResumes ?? YOUTUBE_UPLOAD_MAX_RESUMES;
  const sleep = deps.sleep ?? (async () => {});

  let transport = deps.fetch;
  /** Falha de rede: troca o transporte do resto da sessão, uma vez (#17667). */
  const networkFailure = (why: string): UploadAttempt => {
    if (deps.fallbackFetch && transport !== deps.fallbackFetch) {
      transport = deps.fallbackFetch;
      deps.warn?.(`YouTube: ${why} — o resto desta sessão de upload vai por node:https (HTTP/1.1)`);
    }
    return { kind: "transient", why };
  };

  /** Envia `file[offset..]`. offset 0 = PUT inteiro, como na 1ª tentativa. */
  const sendFrom = async (offset: number): Promise<UploadAttempt> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      "Content-Type": contentType,
      "Content-Length": String(total - offset),
    };
    if (offset > 0) headers["Content-Range"] = `bytes ${offset}-${total - 1}/${total}`;
    let res: Response;
    try {
      res = await transport(sessionUrl, {
        method: "PUT",
        headers,
        body: asBody(offset > 0 ? file.subarray(offset) : file),
        redirect: "manual",
      });
    } catch (e) {
      return networkFailure(`envio dos bytes do vídeo falhou (rede): ${describeFetchError(e)}`);
    }
    return classifyUploadResponse(res, total);
  };

  /** Consulta quantos bytes a sessão já confirmou. */
  const queryStatus = async (): Promise<UploadAttempt> => {
    let res: Response;
    try {
      res = await transport(sessionUrl, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Length": "0", "Content-Range": `bytes */${total}` },
        redirect: "manual",
      });
    } catch (e) {
      return networkFailure(`consulta da sessão de upload falhou (rede): ${describeFetchError(e)}`);
    }
    return classifyUploadResponse(res, total);
  };

  let offset = 0;
  let resumes = 0;
  let next: "send" | "query" = "send";
  let res: Response;
  // #17667: a causa do 1º envio que falhou; a última falha costuma ser só a da consulta.
  let firstSendFailure: string | null = null;
  for (;;) {
    const attempt = next === "send" ? await sendFrom(offset) : await queryStatus();
    if (next === "send" && attempt.kind === "transient") firstSendFailure ??= attempt.why;
    if (attempt.kind === "done") {
      res = attempt.res;
      break;
    }
    if (attempt.kind === "incomplete" && next === "query" && attempt.received < total) {
      // Resposta da consulta: retoma do byte confirmado sem contar tentativa.
      offset = attempt.received;
      next = "send";
      continue;
    }
    // Falha transitória, ou envio que terminou parcial: conta uma retomada.
    resumes++;
    const why = attempt.kind === "transient" ? attempt.why : `a sessão confirmou só ${attempt.received} de ${total} bytes`;
    if (resumes > maxResumes) {
      const origin = firstSendFailure && firstSendFailure !== why ? ` (1ª falha de envio: ${firstSendFailure})` : "";
      throw new YouTubeUploadError(`${why}${origin} — upload interrompido após ${maxResumes} retomadas da mesma sessão`, "upload");
    }
    if (attempt.kind === "incomplete" && attempt.received < total) {
      offset = attempt.received;
      next = "send";
    } else {
      next = "query";
    }
    await sleep(resumeBackoffMs(resumes));
  }

  const json = (await readJson(res)) as UploadedVideoResource | null | undefined;
  if (json === undefined) {
    throw new YouTubeUploadError(`o upload terminou com corpo não-JSON (HTTP ${res.status}), sem o id do vídeo`, "upload");
  }
  if (!json || typeof json.id !== "string" || !json.id) {
    throw new YouTubeUploadError("o upload terminou sem devolver o id do vídeo — confira no YouTube Studio antes de tentar de novo", "upload");
  }
  return json;
}

/** `thumbnails.set` com a capa JPEG. */
export async function setThumbnail(deps: YouTubeUploadDeps, token: string, videoId: string, jpeg: Buffer): Promise<void> {
  const res = await deps.fetch(`${YOUTUBE_THUMBNAIL_ENDPOINT}?videoId=${encodeURIComponent(videoId)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/jpeg", "Content-Length": String(jpeg.length) },
    body: asBody(jpeg),
  });
  if (!res.ok) throw new Error(explainYouTubeUploadError(res.status, await errorSnippet(res), "thumbnail"));
}

/** Campos do snippet que o `videos.update` preserva além de título e descrição. */
export const YOUTUBE_WRITABLE_SNIPPET_FIELDS = ["categoryId", "tags", "defaultLanguage", "defaultAudioLanguage"] as const;

/**
 * #11795: troca título, descrição e (opcionalmente) a capa de um vídeo AINDA
 * agendado (private + `publishAt` no futuro). Relê `snippet,status` antes:
 * vídeo que já foi ao ar (ou sem `publishAt`) não é tocado, porque a troca
 * deixaria de ser "antes de publicar" e o editor decide isso no Studio. O
 * `videos.update` reenvia os campos graváveis do snippet
 * (`YOUTUBE_WRITABLE_SNIPPET_FIELDS`; `categoryId` é obrigatório), com só o
 * título e a descrição trocados. Capa é opcional: a falha volta em
 * `thumbnailError`, nunca desfaz o texto.
 */
export async function updateScheduledVideo(
  deps: YouTubeUploadDeps,
  creds: YouTubeCredentials,
  videoId: string,
  input: { title: string; description: string; thumbnail: Buffer | null },
): Promise<{ thumbnail: { attempted: boolean; ok: boolean; error: string | null }; publishAt: string }> {
  const token = await refreshYouTubeAccessToken(deps, creds);
  await assertExpectedChannel(deps, token, creds.channelId);
  const res = await deps.fetch(`${YOUTUBE_API_BASE}/videos?part=snippet,status&id=${encodeURIComponent(videoId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(explainYouTubeUploadError(res.status, await errorSnippet(res), "reread"));
  const json = (await readJson(res)) as { items?: Array<{ id?: string; snippet?: Record<string, unknown>; status?: UploadedVideoResource["status"] }> } | null | undefined;
  if (json === undefined) throw new Error(`videos.list devolveu corpo não-JSON (HTTP ${res.status})`);
  const item = json?.items?.find((i) => i.id === videoId);
  if (!item?.snippet) throw new Error(`o vídeo ${videoId} não está no canal (videos.list sem o item)`);
  const publishAt = item.status?.publishAt ?? null;
  if (item.status?.privacyStatus !== "private" || !publishAt || Date.parse(publishAt) <= deps.now().getTime()) {
    throw new Error(`o vídeo ${videoId} não está mais agendado (privacy ${item.status?.privacyStatus ?? "?"}, publishAt ${publishAt ?? "nenhum"}) — nada alterado; troque no YouTube Studio`);
  }
  // Só os campos graváveis do snippet (review do PR #11894): reenviar o que o
  // `videos.list` devolve só para leitura (`publishedAt`, `channelId`,
  // `channelTitle`, `thumbnails`, `localized`) dependeria da API ignorá-los.
  const snippet: Record<string, unknown> = { title: input.title, description: input.description };
  for (const k of YOUTUBE_WRITABLE_SNIPPET_FIELDS) if (item.snippet[k] !== undefined) snippet[k] = item.snippet[k];
  const put = await deps.fetch(`${YOUTUBE_API_BASE}/videos?part=snippet`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ id: videoId, snippet }),
  });
  if (!put.ok) throw new Error(explainYouTubeUploadError(put.status, await errorSnippet(put), "update"));
  const thumbnail = { attempted: false, ok: false, error: null as string | null };
  if (input.thumbnail) {
    thumbnail.attempted = true;
    try {
      await setThumbnail(deps, token, videoId, input.thumbnail);
      thumbnail.ok = true;
    } catch (e) {
      thumbnail.error = (e as Error).message;
    }
  }
  return { thumbnail, publishAt };
}

/**
 * #12936: troca título e descrição de um vídeo JÁ NO AR (public/unlisted).
 * Relê `snippet,status` antes: vídeo ainda agendado (private com `publishAt`)
 * é do `--update-scheduled` e vídeo private sem agendamento (cancelado) não é
 * tocado. Reenvia os campos graváveis do snippet e relê depois para conferir
 * o texto gravado. A capa não muda.
 */
export async function updatePublishedVideoText(
  deps: YouTubeUploadDeps,
  creds: YouTubeCredentials,
  videoId: string,
  input: { title: string; description: string },
): Promise<void> {
  const token = await refreshYouTubeAccessToken(deps, creds);
  await assertExpectedChannel(deps, token, creds.channelId);
  const read = async () => {
    const res = await deps.fetch(`${YOUTUBE_API_BASE}/videos?part=snippet,status&id=${encodeURIComponent(videoId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(explainYouTubeUploadError(res.status, await errorSnippet(res), "reread"));
    const json = (await readJson(res)) as { items?: Array<{ id?: string; snippet?: Record<string, unknown>; status?: UploadedVideoResource["status"] }> } | null | undefined;
    if (json === undefined) throw new Error(`videos.list devolveu corpo não-JSON (HTTP ${res.status})`);
    const item = json?.items?.find((i) => i.id === videoId);
    if (!item?.snippet) throw new Error(`o vídeo ${videoId} não está no canal (videos.list sem o item)`);
    return item as { snippet: Record<string, unknown>; status?: UploadedVideoResource["status"] };
  };
  const item = await read();
  const privacy = item.status?.privacyStatus;
  if (privacy !== "public" && privacy !== "unlisted") {
    throw new Error(
      `o vídeo ${videoId} não está no ar (privacy ${privacy ?? "?"}, publishAt ${item.status?.publishAt ?? "nenhum"}) — nada alterado; ainda agendado é com --update-scheduled`,
    );
  }
  const snippet: Record<string, unknown> = { title: input.title, description: input.description };
  for (const k of YOUTUBE_WRITABLE_SNIPPET_FIELDS) if (item.snippet[k] !== undefined) snippet[k] = item.snippet[k];
  const put = await deps.fetch(`${YOUTUBE_API_BASE}/videos?part=snippet`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ id: videoId, snippet }),
  });
  if (!put.ok) throw new Error(explainYouTubeUploadError(put.status, await errorSnippet(put), "update"));
  // #13391: o videos.list é eventualmente consistente — logo após o PUT ainda
  // pode devolver o texto antigo por alguns segundos; só acusa após as tentativas.
  const sleep = deps.sleep ?? (async () => {});
  for (let tentativa = 1; ; tentativa++) {
    const after = await read();
    if (after.snippet.title === input.title && after.snippet.description === input.description) return;
    if (tentativa >= VIDEO_TEXT_REREAD_ATTEMPTS) break;
    await sleep(VIDEO_TEXT_REREAD_WAIT_MS);
  }
  throw new Error(`videos.update aceitou, mas a releitura do vídeo ${videoId} mostra outro título/descrição — confira no YouTube Studio`);
}

/** #13391: tentativas e espera (ms) da releitura após o PUT do texto. */
const VIDEO_TEXT_REREAD_ATTEMPTS = 3;
const VIDEO_TEXT_REREAD_WAIT_MS = 7000;

/** #13000: campos graváveis do `status` que o `videos.update` preserva (o resto volta ao default se omitido). */
export const YOUTUBE_WRITABLE_STATUS_FIELDS = ["embeddable", "license", "publicStatsViewable", "selfDeclaredMadeForKids", "containsSyntheticMedia"] as const;

/**
 * #13000: reagenda (`publishAt` novo) ou cancela (`publishAt: null`, o vídeo
 * fica private sem agendamento: nada é apagado e o editor pode reagendar no
 * Studio) um Short AINDA agendado. Relê `status` antes: só mexe em vídeo
 * private com `publishAt` a mais de `minLeadMs` do agora; vídeo no ar, sem
 * agendamento ou perto demais do horário não é tocado. Depois do
 * `videos.update` relê de novo e confere o estado gravado.
 */
export async function rescheduleScheduledVideo(
  deps: YouTubeUploadDeps,
  creds: YouTubeCredentials,
  videoId: string,
  publishAt: string | null,
  minLeadMs: number,
  /**
   * #12279: `expectedAt` = o horário que o chamador acredita estar agendado (o
   * vídeo relido em outro horário não é tocado); `onBeforeWrite` roda logo
   * antes do `videos.update`: falha depois dele é desfecho incerto, não "nada
   * alterado".
   */
  opts: { expectedAt?: string; onBeforeWrite?: () => void } = {},
): Promise<{ previousPublishAt: string; publishAt: string | null }> {
  const token = await refreshYouTubeAccessToken(deps, creds);
  await assertExpectedChannel(deps, token, creds.channelId);
  const read = async (): Promise<Record<string, unknown>> => {
    const res = await deps.fetch(`${YOUTUBE_API_BASE}/videos?part=status&id=${encodeURIComponent(videoId)}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(explainYouTubeUploadError(res.status, await errorSnippet(res), "reread"));
    const json = (await readJson(res)) as { items?: Array<{ id?: string; status?: Record<string, unknown> }> } | null | undefined;
    if (json === undefined) throw new Error(`videos.list devolveu corpo não-JSON (HTTP ${res.status})`);
    const item = json?.items?.find((i) => i.id === videoId);
    if (!item?.status) throw new Error(`o vídeo ${videoId} não está no canal (videos.list sem o item)`);
    return item.status;
  };
  const status = await read();
  const previous = typeof status.publishAt === "string" ? status.publishAt : null;
  const nowMs = deps.now().getTime();
  if (status.privacyStatus !== "private" || !previous || Date.parse(previous) - nowMs <= minLeadMs) {
    throw new Error(
      `o vídeo ${videoId} não está agendado com folga (privacy ${String(status.privacyStatus ?? "?")}, publishAt ${previous ?? "nenhum"}, folga mínima ${Math.round(minLeadMs / 60_000)} min) — nada alterado; confira no YouTube Studio`,
    );
  }
  if (opts.expectedAt !== undefined && Date.parse(previous) !== Date.parse(opts.expectedAt)) {
    throw new Error(`o vídeo ${videoId} está agendado para ${previous}, não para ${opts.expectedAt} — nada alterado; confira no YouTube Studio`);
  }
  const next: Record<string, unknown> = { privacyStatus: "private" };
  for (const k of YOUTUBE_WRITABLE_STATUS_FIELDS) if (status[k] !== undefined) next[k] = status[k];
  if (publishAt !== null) next.publishAt = publishAt;
  opts.onBeforeWrite?.();
  const put = await deps.fetch(`${YOUTUBE_API_BASE}/videos?part=status`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ id: videoId, status: next }),
  });
  if (!put.ok) throw new Error(explainYouTubeUploadError(put.status, await errorSnippet(put), "update"));
  // #17668: o videos.list é eventualmente consistente (como no #13391) e logo
  // após o PUT ainda devolve o publishAt antigo; só acusa após as tentativas.
  const sleep = deps.sleep ?? (async () => {});
  for (let tentativa = 1; ; tentativa++) {
    let after: Record<string, unknown>;
    try {
      after = await read();
    } catch (e) {
      // O PUT já foi aceito: uma leitura que falha também não prova que não aplicou.
      if (tentativa >= RESCHEDULE_REREAD_ATTEMPTS) throw e;
      await sleep(RESCHEDULE_REREAD_WAIT_MS);
      continue;
    }
    const afterAt = typeof after.publishAt === "string" ? after.publishAt : null;
    const sameInstant = publishAt === null ? afterAt === null : afterAt !== null && Date.parse(afterAt) === Date.parse(publishAt);
    if (after.privacyStatus === "private" && sameInstant) return { previousPublishAt: previous, publishAt: afterAt };
    if (tentativa < RESCHEDULE_REREAD_ATTEMPTS) {
      await sleep(RESCHEDULE_REREAD_WAIT_MS);
      continue;
    }
    throw new Error(`videos.update aceitou, mas a releitura do vídeo ${videoId} mostra privacy ${String(after.privacyStatus ?? "?")} e publishAt ${afterAt ?? "nenhum"} — confira no YouTube Studio`);
  }
}

/** #17668: tentativas e espera (ms) da releitura após o `videos.update` do status. */
export const RESCHEDULE_REREAD_ATTEMPTS = 4;
export const RESCHEDULE_REREAD_WAIT_MS = 3000;

/** Relê `status` do vídeo. `null` se a API não devolver o item. */
export async function fetchVideoStatus(
  deps: YouTubeUploadDeps,
  token: string,
  videoId: string,
): Promise<UploadedVideoResource["status"] | null> {
  const res = await deps.fetch(`${YOUTUBE_API_BASE}/videos?part=status&id=${encodeURIComponent(videoId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(explainYouTubeUploadError(res.status, await errorSnippet(res), "reread"));
  const json = (await readJson(res)) as { items?: UploadedVideoResource[] } | null | undefined;
  if (json === undefined) throw new Error(`videos.list devolveu corpo não-JSON (HTTP ${res.status})`);
  const item = json?.items?.find((i) => i.id === videoId);
  return item?.status ?? null;
}

// ─── Vídeo da edição já no canal (#11080) ────────────────────────────────────

/** Critérios para reconhecer um vídeo da MESMA edição já no canal. */
export interface EditionVideoCriteria {
  acceptedPeriodVideoId?: string;
  aammdd: string;
  /** Título que o upload usaria (o do D1, ou o do `--title`, #11739). */
  title: string;
  /**
   * #11739: outros títulos que também reconhecem o vídeo como "title" — com
   * `--title`, o derivado do D1 (upload manual com o título padrão).
   */
  altTitles?: string[];
  /**
   * #11070: `short` procura o Short (vertical) da edição, não o horizontal: só
   * vídeos marcados `#Shorts` contam, e o `utm_campaign` da descrição deixa de
   * valer como marca (o horizontal da MESMA edição o carrega). Default `long`.
   */
  kind?: "long" | "short";
  /**
   * #11795: só com `kind: "short"` — corte avulso, fora de edição. Só o
   * título igual conta: a marca da edição e o dia acusariam o Short da EDIÇÃO
   * publicado no mesmo dia.
   */
  titleOnly?: boolean;
  /** #16582: procura o Short do vídeo do destaque (marca: a campanha dele); as outras buscas o ignoram. */
  destaqueShort?: boolean;
  /**
   * #12279: IDs que nunca contam como "o vídeo da edição já no canal": o
   * Short antigo que a troca (--replace-scheduled) deixou private sem
   * agendamento. Sem isso, o envio de recuperação gravaria o V1 de novo.
   */
  ignoreVideoIds?: readonly string[];
}

/** Como o vídeo existente foi reconhecido (do sinal mais forte ao mais fraco). */
export type EditionVideoMatch = "edition-tag" | "title" | "period";

export interface ExistingEditionVideo {
  videoId: string;
  url: string;
  title: string;
  matchedBy: EditionVideoMatch;
  publishedAt: string | null;
  status: UploadedVideoResource["status"] | null;
  /** #17667: `uploadStatus: uploaded` com duração zero — ver `INCOMPLETE_VIDEO_MIN_AGE_MS`. */
  incomplete?: boolean;
  /** Todos os candidatos fracos, para seleção explícita pelo editor (#11147). */
  periodCandidates?: ExistingEditionVideo[];
}

/** Quantos uploads recentes o canal é varrido (1 unidade de quota por página). */
export const EXISTING_VIDEO_SCAN_SIZE = 25;

/** Janela [início, fim) do dia da edição em BRT (UTC-3), em ms. */
export function editionDayWindowMs(aammdd: string): { startMs: number; endMs: number } {
  if (!/^\d{6}$/.test(aammdd)) throw new Error(`AAMMDD inválido: ${JSON.stringify(aammdd)}`);
  const startMs = Date.UTC(2000 + Number(aammdd.slice(0, 2)), Number(aammdd.slice(2, 4)) - 1, Number(aammdd.slice(4, 6)), 3);
  return { startMs, endMs: startMs + 86_400_000 };
}

interface VideoListItem {
  id?: string;
  snippet?: { title?: string; description?: string; tags?: string[]; publishedAt?: string };
  status?: UploadedVideoResource["status"];
  contentDetails?: { duration?: string };
}

/**
 * #17667: idade (desde `snippet.publishedAt`, que num vídeo privado é o envio) a
 * partir da qual um vídeo `uploaded` com duração `P0D` é dado como envio
 * interrompido. Abaixo disso pode só estar processando. Nos dois casos ele não
 * é aceito como publicado/agendado; a idade só muda o que o erro manda fazer.
 */
export const INCOMPLETE_VIDEO_MIN_AGE_MS = 30 * 60_000;

function isIncompleteVideo(v: VideoListItem): boolean {
  return v.status?.uploadStatus === "uploaded" && v.contentDetails?.duration === "P0D";
}

/** #17667: o que dizer quando o vídeo reconhecido no canal não tem duração. Puro. */
export function incompleteVideoMessage(video: ExistingEditionVideo, now: Date): string {
  const sentMs = Date.parse(video.publishedAt ?? "");
  const ageMs = Number.isNaN(sentMs) ? null : now.getTime() - sentMs;
  const what =
    `o canal já tem ${video.url} ("${video.title || "sem título"}", reconhecido por ${video.matchedBy}) sem duração ` +
    `(uploadStatus uploaded, P0D, ${ageMs === null ? "idade desconhecida" : `enviado há ${Math.max(0, Math.round(ageMs / 60_000))} min`})`;
  const todo =
    ageMs !== null && ageMs < INCOMPLETE_VIDEO_MIN_AGE_MS
      ? `pode ainda estar processando: rode de novo em alguns minutos (depois de ${INCOMPLETE_VIDEO_MIN_AGE_MS / 60_000} min sem duração, é envio interrompido)`
      : "parece envio interrompido: confira no YouTube Studio, apague-o se for o caso e rode de novo";
  return `${what} — não conta como publicado nem agendado; nada foi enviado. ${todo}`;
}

function normalizeTitle(s: string): string {
  return s.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * #12463: título de Short sem o `#Shorts` final. Até 08/11/2026 o Short subia
 * como `{D1} #Shorts`; desde então o título é só o D1. Comparar sem a tag
 * reconhece o Short antigo e o novo pelo mesmo título, sem reenviar.
 */
function normalizeShortTitle(s: string): string {
  return normalizeTitle(s).replace(/\s*#shorts?$/, "").trimEnd();
}

/**
 * Decide se algum dos vídeos é o desta edição. Sinais, do mais forte ao mais
 * fraco: (1) AAMMDD — `utm_campaign=AAMMDD` na descrição (nosso upload) ou
 * AAMMDD como token no título/tags; (2) título igual ao do D1; (3) período —
 * `publishAt` ou `publishedAt` dentro do dia BRT da edição. Shorts (vertical,
 * `/diaria-shorts`) ficam de fora do sinal de período: são OUTRO vídeo.
 *
 * #11103: (a) descrição com `utm_campaign=` de OUTRA edição (e nenhum da
 * nossa) prova que o vídeo é daquela edição — título e período deixam de
 * valer (ex.: o vídeo de ontem que virou público hoje); (b) vídeo com
 * `uploadStatus` falho (`failedUploadStatus`) nunca é reconhecido — não vai
 * ao ar, então o upload normal segue em vez de gravar um link morto no D1.
 *
 * #11132: `period` é o sinal fraco — qualquer vídeo não-Short do dia (live,
 * avulso) casa. O chamador (`publish-youtube.ts`) não o trata como prova: sem
 * confirmação do editor (`--accept-period-match`) não envia nem grava o link.
 *
 * #11070: com `kind: "short"` a busca é pelo Short (só vídeos `#Shorts`), com
 * os mesmos três sinais, menos o `utm_campaign` (é a marca do horizontal).
 * #12463: o `#Shorts` saiu do título (fica na descrição), então o título do
 * Short é comparado sem a tag final e, no `long`, Short nunca casa por título.
 * Puro: sem rede.
 */
export function matchEditionVideo(videos: VideoListItem[], criteria: EditionVideoCriteria): ExistingEditionVideo | null {
  const { aammdd } = criteria;
  const token = new RegExp(`(?<!\\d)${aammdd}(?!\\d)`);
  const campaignRe = /utm_campaign=(\d{6})(?!\d)/g;
  const destaqueShortRe = new RegExp(`utm_campaign=${YOUTUBE_DESTAQUE_SHORT_UTM.campaignPrefix}(\\d{6})(?!\\d)`, "g");
  // #12463: no Short, o título é comparado sem o `#Shorts` final (antigo `{D1} #Shorts` e novo `{D1}`).
  const norm = criteria.kind === "short" ? normalizeShortTitle : normalizeTitle;
  const wanted = new Set([criteria.title, ...(criteria.altTitles ?? [])].map(norm).filter(Boolean));
  const titleMatches = (t: string): boolean => wanted.has(norm(t));
  const { startMs, endMs } = editionDayWindowMs(aammdd);
  const inDay = (iso?: string | null): boolean => {
    if (!iso) return false;
    const ms = Date.parse(iso);
    return !Number.isNaN(ms) && ms >= startMs && ms < endMs;
  };
  const found: ExistingEditionVideo[] = [];
  for (const v of videos) {
    if (!v.id) continue;
    if (criteria.ignoreVideoIds?.includes(v.id)) continue;
    if (failedUploadStatus(v.status ?? null)) continue;
    const flag = isIncompleteVideo(v) ? { incomplete: true } : {};
    const title = v.snippet?.title ?? "";
    const description = v.snippet?.description ?? "";
    const tags = v.snippet?.tags ?? [];
    const isShort = /#shorts?\b/i.test(`${title} ${description}`) || tags.some((t) => /^#?shorts?$/i.test(t));
    // #16582: o Short do destaque é um TERCEIRO vídeo; só a busca dele o enxerga.
    const destaqueShortOf = [...description.matchAll(destaqueShortRe)].map((m) => m[1]);
    if (criteria.destaqueShort) {
      if (destaqueShortOf.includes(aammdd)) {
        found.push({ videoId: v.id, url: `https://youtu.be/${v.id}`, title, matchedBy: "edition-tag", publishedAt: v.snippet?.publishedAt ?? null, status: v.status ?? null, ...flag });
      }
      continue;
    }
    if (destaqueShortOf.length > 0) continue;
    if (criteria.kind === "short") {
      // #11070: só o Short conta; utm_campaign é do horizontal, não marca o Short.
      if (!isShort) continue;
      let matchedBy: EditionVideoMatch | null = null;
      if (criteria.titleOnly) {
        if (titleMatches(title)) matchedBy = "title";
      } else if (token.test(title) || tags.some((t) => token.test(t))) matchedBy = "edition-tag";
      else if (titleMatches(title)) matchedBy = "title";
      else if (inDay(v.status?.publishAt) || inDay(v.snippet?.publishedAt)) matchedBy = "period";
      if (matchedBy) {
        found.push({ videoId: v.id, url: `https://youtu.be/${v.id}`, title, matchedBy, publishedAt: v.snippet?.publishedAt ?? null, status: v.status ?? null, ...flag });
      }
      continue;
    }
    const campaigns = [...description.matchAll(campaignRe)].map((m) => m[1]);
    const otherEdition = campaigns.length > 0 && !campaigns.includes(aammdd);
    let matchedBy: EditionVideoMatch | null = null;
    if (campaigns.includes(aammdd) || token.test(title) || tags.some((t) => token.test(t))) {
      matchedBy = "edition-tag";
    } else if (otherEdition) {
      matchedBy = null;
    } else if (!isShort && titleMatches(title)) {
      // #12463: desde que o Short perdeu o `#Shorts` do título, ele tem o MESMO
      // título do horizontal; só a tag na descrição o separa. Sem o `!isShort`,
      // o Short da edição seria lido como o horizontal já no canal.
      matchedBy = "title";
    } else if (!isShort && (inDay(v.status?.publishAt) || inDay(v.snippet?.publishedAt))) {
      matchedBy = "period";
    }
    if (matchedBy) {
      found.push({
        videoId: v.id,
        url: `https://youtu.be/${v.id}`,
        title,
        matchedBy,
        publishedAt: v.snippet?.publishedAt ?? null,
        status: v.status ?? null,
        ...flag,
      });
    }
  }
  const rank: Record<EditionVideoMatch, number> = { "edition-tag": 0, title: 1, period: 2 };
  // #17667: entre os sinais fortes, o vídeo inteiro vence a sobra incompleta do mesmo vídeo.
  const weak = (v: ExistingEditionVideo): number => (v.matchedBy === "period" ? 1 : 0);
  found.sort((a, b) => weak(a) - weak(b) || Number(!!a.incomplete) - Number(!!b.incomplete) || rank[a.matchedBy] - rank[b.matchedBy]);
  const best = found[0];
  return best?.matchedBy === "period"
    ? { ...best, periodCandidates: found.filter((v) => v.matchedBy === "period") }
    : best ?? null;
}

/**
 * Lista os uploads recentes do canal (playlist de uploads: 1 unidade por
 * chamada, ao contrário de `search.list`, 100) e devolve o vídeo desta
 * edição, se houver. Com o token do dono a playlist inclui privados e
 * agendados. Falha de API lança `YouTubeUploadError` na etapa `channel`
 * (nada foi enviado): sem a checagem não dá para afirmar que não duplica.
 */
export async function findExistingEditionVideo(
  deps: YouTubeUploadDeps,
  token: string,
  channelId: string,
  criteria: EditionVideoCriteria,
): Promise<ExistingEditionVideo | null> {
  if (!/^UC/.test(channelId)) {
    throw new YouTubeUploadError(`YOUTUBE_CHANNEL_ID inesperado (${channelId}) — não dá para achar a playlist de uploads; nada foi enviado`, "channel");
  }
  const get = async (url: string, what: string): Promise<{ items?: unknown[] }> => {
    let res: Response;
    try {
      res = await deps.fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    } catch (e) {
      throw new YouTubeUploadError(`sem rede para conferir se o vídeo já está no canal (${what}): ${(e as Error).message} — nada foi enviado`, "channel");
    }
    if (!res.ok) {
      throw new YouTubeUploadError(
        `não deu para conferir se o vídeo já está no canal (${what}): ${explainYouTubeUploadError(res.status, await errorSnippet(res), "channel")} — nada foi enviado (--force pula a conferência)`,
        "channel",
      );
    }
    const json = (await readJson(res)) as { items?: unknown[] } | null | undefined;
    if (json === undefined) {
      throw new YouTubeUploadError(`${what} devolveu corpo não-JSON (HTTP ${res.status}) — nada foi enviado`, "channel");
    }
    return json ?? {};
  };

  const uploads = `UU${channelId.slice(2)}`;
  const list = await get(
    `${YOUTUBE_API_BASE}/playlistItems?part=contentDetails&maxResults=${EXISTING_VIDEO_SCAN_SIZE}&playlistId=${encodeURIComponent(uploads)}`,
    "playlistItems.list",
  );
  const ids = ((list.items ?? []) as Array<{ contentDetails?: { videoId?: unknown } }>)
    .map((i) => i.contentDetails?.videoId)
    .filter((id): id is string => typeof id === "string" && id !== "");
  if (ids.length === 0) return null;
  const details = await get(`${YOUTUBE_API_BASE}/videos?part=snippet,status,contentDetails&id=${ids.map(encodeURIComponent).join(",")}`, "videos.list");
  return matchEditionVideo((details.items ?? []) as VideoListItem[], criteria);
}

/** Lançada quando a conferência acha o vídeo da edição no canal — nada foi enviado. */
export class ExistingEditionVideoError extends Error {
  constructor(readonly video: ExistingEditionVideo) {
    super(`o vídeo desta edição já está no canal (${video.url}, reconhecido por ${video.matchedBy}) — nada foi enviado`);
    this.name = "ExistingEditionVideoError";
  }
}

export interface YouTubeUploadInput {
  creds: YouTubeCredentials;
  /**
   * Quando presente, confere o canal ANTES de abrir a sessão de upload e lança
   * `ExistingEditionVideoError` se a edição já tem vídeo lá (#11080) — o editor
   * pode ter subido à mão, sem `05-youtube-published.json`.
   */
  existingVideoCheck?: EditionVideoCriteria;
  request: YouTubeInsertRequest;
  video: Buffer;
  contentType?: string;
  /** Capa (JPEG); null = sem `thumbnails.set`. */
  thumbnail: Buffer | null;
  /**
   * Chamado logo antes do PUT dos bytes — o ponto a partir do qual o vídeo
   * pode existir. O CLI grava aqui o marcador `in_progress`. Se lançar, o PUT
   * não acontece (falha na etapa `insert`, nada enviado).
   */
  beforeVideoBytes?: () => void;
  /**
   * Passo extra depois da capa, com o token e o id do vídeo já confirmados
   * (#11384: a legenda via `captions.insert`). Erro aqui nunca desfaz nem
   * falha o upload: é engolido (o chamador registra o próprio resultado).
   */
  afterVideo?: (token: string, videoId: string) => Promise<void>;
  /**
   * #13403: guard do áudio, depois da releitura (`checkYouTubeAudio` de
   * `youtube-audio-check.ts`). O resultado vai em `audio_check`; erro aqui
   * nunca falha o upload (vira `status: "error"`).
   */
  checkAudio?: (token: string, videoId: string) => Promise<YouTubeAudioCheck>;
}

export interface YouTubeUploadResult {
  videoId: string;
  url: string;
  channelId: string | null;
  /** O que o request pediu (não o que o YouTube aplicou). */
  requested: { privacyStatus: string; publishAt: string | null };
  thumbnail: { attempted: boolean; ok: boolean; error: string | null };
  /** Estado RELIDO (#573), normalizado por `resolveYouTubeState`. */
  state: PublishState;
  /** `status` cru da releitura (null se a releitura falhou). */
  rereadStatus: UploadedVideoResource["status"] | null;
  rereadError: string | null;
  uploadedAt: string;
  rereadAt: string;
  /** #13403: o áudio registrado pelo YouTube (só com `checkAudio`). */
  audio_check?: YouTubeAudioCheck;
}

/**
 * Upload completo. Lança `YouTubeUploadError` até o vídeo estar confirmado (com
 * `step: "upload"` o vídeo PODE existir — ver `isIndeterminateUploadFailure`); depois
 * disso (capa, releitura) nunca lança — falha vira campo no resultado, pra o
 * caller sempre conseguir gravar o videoId e não duplicar o upload.
 */
export async function uploadYouTubeVideo(deps: YouTubeUploadDeps, input: YouTubeUploadInput): Promise<YouTubeUploadResult> {
  const token = await refreshYouTubeAccessToken(deps, input.creds);
  await assertExpectedChannel(deps, token, input.creds.channelId);
  if (input.existingVideoCheck) {
    const existing = await findExistingEditionVideo(deps, token, input.creds.channelId, input.existingVideoCheck);
    if (existing) {
      // #17667: no sinal fraco (period) só o candidato que o editor aceitou é julgado.
      const target =
        existing.matchedBy !== "period"
          ? existing
          : existing.periodCandidates?.find((v) => v.videoId === input.existingVideoCheck?.acceptedPeriodVideoId);
      if (target?.incomplete) throw new YouTubeUploadError(incompleteVideoMessage(target, deps.now()), "channel");
      throw new ExistingEditionVideoError(existing);
    }
    if (input.existingVideoCheck.acceptedPeriodVideoId) {
      throw new YouTubeUploadError("VIDEO_ID aceito não é candidato por período — nada foi enviado", "channel");
    }
  }
  const sessionUrl = await startResumableUpload(deps, token, input.request);
  if (input.beforeVideoBytes) {
    try {
      input.beforeVideoBytes();
    } catch (e) {
      throw new YouTubeUploadError(`marcador de upload em andamento não gravado (${(e as Error).message}) — bytes não enviados`, "insert");
    }
  }
  const resource = await putVideoBytes(deps, token, sessionUrl, input.video, input.contentType ?? "video/mp4");
  const uploadedAt = deps.now().toISOString();
  const videoId = resource.id;

  const thumbnail: YouTubeUploadResult["thumbnail"] = { attempted: false, ok: false, error: null };
  if (input.thumbnail) {
    thumbnail.attempted = true;
    try {
      await setThumbnail(deps, token, videoId, input.thumbnail);
      thumbnail.ok = true;
    } catch (e) {
      thumbnail.error = (e as Error).message;
    }
  }

  if (input.afterVideo) {
    try {
      await input.afterVideo(token, videoId);
    } catch {
      // Contrato: o vídeo já subiu; o passo extra registra a própria falha.
    }
  }

  let rereadStatus: YouTubeUploadResult["rereadStatus"] = null;
  let rereadError: string | null = null;
  try {
    rereadStatus = await fetchVideoStatus(deps, token, videoId);
    if (!rereadStatus) rereadError = "videos.list não devolveu o vídeo recém-enviado (processamento ainda não indexado?)";
  } catch (e) {
    rereadError = (e as Error).message;
  }
  const rereadAt = deps.now();
  const state: PublishState = rereadStatus ? resolveYouTubeState({ status: rereadStatus }, rereadAt) : "unknown";

  let audio_check: YouTubeAudioCheck | undefined;
  if (input.checkAudio) {
    try {
      audio_check = await input.checkAudio(token, videoId);
    } catch (e) {
      audio_check = { status: "error", error: (e as Error).message, checked_at: deps.now().toISOString() };
    }
  }

  return {
    videoId,
    url: `https://youtu.be/${videoId}`,
    channelId: resource.snippet?.channelId ?? null,
    requested: {
      privacyStatus: input.request.body.status.privacyStatus,
      publishAt: input.request.body.status.publishAt ?? null,
    },
    thumbnail,
    state,
    rereadStatus,
    rereadError,
    uploadedAt,
    rereadAt: rereadAt.toISOString(),
    ...(audio_check ? { audio_check } : {}),
  };
}

/** `uploadStatus` relido que significa que o vídeo não vai ao ar. */
export function failedUploadStatus(status: UploadedVideoResource["status"] | null): string | null {
  const s = (status?.uploadStatus ?? "").toLowerCase();
  return s === "failed" || s === "rejected" || s === "deleted" ? s : null;
}

/** #15312: prefixo do aviso de "estado relido" depois do upload (o timer do corte o lê para alarmar `published-not-public`). */
export const YOUTUBE_STATE_REREAD_WARNING = "estado relido";

/**
 * Explica o estado relido para o editor (nunca diz "publicado" sem `published`).
 * `auditBlocked`: só registro antigo, gravado com a premissa de que o
 * agendamento podia não tornar o vídeo público (#15227).
 */
export function describeYouTubeState(state: PublishState, opts: { auditBlocked?: boolean } = {}): string {
  switch (state) {
    case "published":
      return "público";
    case "scheduled":
      return opts.auditBlocked
        ? "agendado (privado até o publishAt) — projeto GCP sem auditoria: o agendamento pode não tornar o vídeo público (restrição de 2020); confira no Studio depois do horário"
        : "agendado (privado até o publishAt)";
    case "draft":
      return "privado sem agendamento — o leitor não abre; publique ou agende à mão no Studio";
    default:
      return "estado não confirmado na releitura — confira no YouTube Studio antes de afirmar qualquer coisa";
  }
}

/** #13164: após obter o id, inclui o link do trecho no snippet do vídeo novo.
 * Só snippet: mantém privacidade/agendamento. A releitura confere a descrição. */
export async function setYouTubeShareDescription(
  deps: YouTubeUploadDeps, token: string, videoId: string,
  original: { title: string; description: string; [key: string]: unknown }, description: string,
): Promise<void> {
  const snippet: Record<string, unknown> = { title: original.title, description };
  for (const k of YOUTUBE_WRITABLE_SNIPPET_FIELDS) if (original[k] !== undefined) snippet[k] = original[k];
  const res = await deps.fetch(`${YOUTUBE_API_BASE}/videos?part=snippet`, {
    method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ id: videoId, snippet }),
  });
  if (!res.ok) throw new Error(explainYouTubeUploadError(res.status, await errorSnippet(res), "update"));
  const check = await deps.fetch(`${YOUTUBE_API_BASE}/videos?part=snippet&id=${encodeURIComponent(videoId)}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!check.ok) throw new Error(explainYouTubeUploadError(check.status, await errorSnippet(check), "reread"));
  const json = await readJson(check) as { items?: Array<{ id?: string; snippet?: { description?: string } }> } | undefined;
  if (json?.items?.find((v) => v.id === videoId)?.snippet?.description !== description) throw new Error("descrição com link do trecho não confirmada na releitura; conferir no Studio");
}
