/**
 * meta-publicos.ts (#16533) — tira pessoas dos públicos de LISTA da conta de
 * anúncios da Meta (Marketing API oficial). Usado por `lgpd-forget.ts` (pedido
 * de exclusão) e por `meta-publicos-remove-cancelados.ts` (cancelamento).
 *
 * Contrato (conferido na documentação em 23/12/2026):
 * - Remover: `DELETE /{custom_audience_id}/users` com
 *   `payload={"schema":"EMAIL_SHA256","data":[...]}`; e-mail sem espaços nas
 *   pontas, em minúsculas, em SHA-256; até 10.000 por chamada. O exemplo não
 *   leva `session`. Resposta: `audience_id`, `session_id`, `num_received`,
 *   `num_invalid_entries`, `invalid_entry_samples`.
 *   https://developers.facebook.com/docs/marketing-api/audiences/guides/custom-audiences
 *   https://developers.facebook.com/docs/marketing-api/reference/custom-audience/users/
 * - Erros: 200/1870050 (permissão), 200/1870090 (termos de público não
 *   aceitos), 190 (token), 2635 (versão descontinuada), 80003 (limite). Mesmas
 *   páginas.
 * - Versões: https://developers.facebook.com/docs/graph-api/changelog/versions/
 * - Alternativa NÃO usada: `DELETE /act_{id}/usersofanyaudience` (todos os
 *   públicos da conta de uma vez), citada no guia para contas da Central de
 *   Contas.
 * - Listar: `GET /act_{id}/customaudiences?fields=...`, resposta `data` +
 *   `paging`. https://developers.facebook.com/docs/marketing-api/reference/ad-account/customaudiences/
 * - `subtype`: origem do público.
 *   https://developers.facebook.com/docs/marketing-api/reference/custom-audience/
 *
 * A Meta não devolve os membros de um público: uma resposta aceita não prova
 * que a pessoa estava lá nem que já saiu.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "./atomic-write.ts";
import { META_ADS_GRAPH_VERSION, metaGraphBase, safeNextPageUrl } from "./shared/meta-graph.ts";
import { conflictCopiesOf } from "./sync-conflict-copy.ts";

export const META_REMOVE_BATCH = 10_000;
const TIMEOUT_MS = 60_000;

/** Token com `ads_management` primeiro; o de leitura só para listar (a remoção recusa). */
export const META_TOKEN_ENVS = ["FB_ACCESS_TOKEN_PERMANENTE", "META_ADS_ACCESS_TOKEN"] as const;

export function metaToken(env: NodeJS.ProcessEnv): string | null {
  for (const name of META_TOKEN_ENVS) {
    const value = env[name]?.trim().replace(/^["']|["']$/g, "");
    if (value) return value;
  }
  return null;
}

/** O token que escreve; o de leitura não conta. */
export function metaWriteToken(env: NodeJS.ProcessEnv): string | null {
  return metaToken({ [META_TOKEN_ENVS[0]]: env[META_TOKEN_ENVS[0]] });
}

/** Normalização que a Meta pede para `EMAIL_SHA256`. */
export function metaEmailHash(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

/** `platform.config.json` → `meta_ads`: ids extras de públicos de lista e a chave do job de cancelados. */
export interface MetaPublicosConfig {
  listIds: string[];
  /** Públicos que NÃO são lista nossa (origem desconhecida, compartilhado de outra conta). */
  ignoredIds?: string[];
  removeCancelled: boolean;
}

export function readMetaPublicosConfig(path: string): MetaPublicosConfig {
  const meta = (
    JSON.parse(readFileSync(path, "utf8")) as {
      meta_ads?: { publicos_lista?: unknown; publicos_ignorados?: unknown; remocao_cancelados?: { enabled?: unknown } };
    }
  ).meta_ads;
  // Id mal escrito não pode virar "nenhum público".
  const idList = (name: string, value: unknown): string[] => {
    if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !/^\d+$/.test(id))) {
      throw new Error(`meta_ads.${name} precisa ser uma lista de ids em texto`);
    }
    return value as string[];
  };
  const listIds = idList("publicos_lista", meta?.publicos_lista ?? []);
  const ignoredIds = idList("publicos_ignorados", meta?.publicos_ignorados ?? []);
  if (listIds.some((id) => ignoredIds.includes(id))) {
    throw new Error("meta_ads: o mesmo id está em publicos_lista e em publicos_ignorados");
  }
  return { listIds, ignoredIds, removeCancelled: meta?.remocao_cancelados?.enabled === true };
}

/** Sob `data/`. Por público, SHA-256 de quem cancelou e já teve a remoção confirmada. */
export const META_REMOVED_STATE = "meta-publicos/removidos.json";

/**
 * Sob `data/`, ao lado do registro. Por público, a data ISO da última remoção
 * confirmada pelo job de cancelados. Sem dado pessoal.
 */
export const META_LAST_REMOVAL_STATE = "meta-publicos/ultima-remocao.json";

/**
 * Intervalo mínimo entre remoções do job num público: o guia da Meta avisa que
 * POST/DELETE em `/users` pode reiniciar a fase de aprendizado de conjunto ativo.
 * https://developers.facebook.com/docs/marketing-api/audiences/guides/custom-audiences
 */
export const META_REMOVAL_INTERVAL_DAYS = 7;

/** Ausente = vazio. Ilegível LANÇA: melhor parar do que sobrescrever sem olhar. */
export function readRemovedState(path: string): Record<string, string[]> {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, string[]>;
}

/** Tira os hashes do registro e das cópias de conflito dele. Devolve quantos saíram. */
export function dropFromRemovedState(path: string, hashes: ReadonlySet<string>): number {
  let dropped = 0;
  for (const file of [path, ...conflictCopiesOf(path).map((c) => c.path)]) {
    let changed = 0;
    const state = readRemovedState(file);
    for (const [id, list] of Object.entries(state)) {
      state[id] = list.filter((h) => !hashes.has(h));
      changed += list.length - state[id].length;
    }
    if (changed > 0) writeFileAtomic(file, JSON.stringify(state));
    dropped += changed;
  }
  return dropped;
}

export class MetaApiError extends Error {
  constructor(
    message: string,
    /** `true` = precisa de gente (token, permissão, termos, versão); repetir não resolve. */
    readonly manual: boolean,
    /** `error.code` da Graph API, quando veio. */
    readonly code?: number,
  ) {
    super(message);
  }
}

/** Sem token nem hash na mensagem, mesmo que a Meta os ecoe. */
function scrub(text: string, token: string): string {
  return text.split(token).join("[token]").replace(/[0-9a-f]{64}/gi, "[hash]").slice(0, 200);
}

async function call(url: string, init: RequestInit, token: string, fetchImpl: typeof fetch): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new MetaApiError(`Meta: sem resposta (${scrub((e as Error).message, token)})`, false);
  }
  const body = (await res.json().catch(() => null)) as
    | { error?: { code?: number; error_subcode?: number; message?: string } }
    | null;
  const error = body?.error;
  if (!res.ok || error) {
    const code = error?.code;
    const manual = code === 190 || code === 10 || code === 2635 || (code !== undefined && code >= 200 && code < 300);
    const ref = code === undefined ? "" : ` código ${code}${error?.error_subcode ? `/${error.error_subcode}` : ""}`;
    throw new MetaApiError(`Meta: HTTP ${res.status}${ref}: ${scrub(error?.message ?? "sem detalhe", token)}`, manual, code);
  }
  if (!body || typeof body !== "object") throw new MetaApiError(`Meta: HTTP ${res.status} sem JSON`, false);
  return body as Record<string, unknown>;
}

/** Origens que não têm lista enviada: pixel/regra expiram pela janela de retenção; semelhante é gerado pela Meta. */
const NOT_UPLOADED = new Set(["WEBSITE", "APP", "ENGAGEMENT", "VIDEO", "LOOKALIKE", "IG_BUSINESS", "FB_EVENT", "CLAIM"]);

export interface ListAudiences {
  ids: string[];
  /** O que não deu para resolver: nunca é silêncio. */
  pending: { detail: string; manual: boolean }[];
}

/** Públicos de lista = os da conta (`subtype` CUSTOM) mais os declarados em `meta_ads.publicos_lista`. */
export async function resolveListAudiences(opts: {
  accountId: string;
  token: string;
  configIds: readonly string[];
  ignoredIds?: readonly string[];
  fetchImpl?: typeof fetch;
}): Promise<ListAudiences> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const ids = new Set(opts.configIds);
  const ignored = new Set(opts.ignoredIds ?? []);
  const pending: ListAudiences["pending"] = [];
  const base = metaGraphBase(META_ADS_GRAPH_VERSION);
  let url: string | null = `${base}/act_${opts.accountId}/customaudiences?${new URLSearchParams({ fields: "id,subtype", limit: "100" })}`;
  try {
    while (url) {
      const page: Record<string, unknown> = await call(url, { headers: { Authorization: `Bearer ${opts.token}` } }, opts.token, fetchImpl);
      if (!Array.isArray(page.data)) throw new MetaApiError("Meta: lista de públicos sem `data`", false);
      for (const audience of page.data as { id?: string; subtype?: string }[]) {
        if (!audience.id) throw new MetaApiError("Meta: público sem `id` na lista", false);
        if (ignored.has(audience.id)) continue;
        if (audience.subtype === "CUSTOM") ids.add(audience.id);
        else if (!ids.has(audience.id) && !NOT_UPLOADED.has(audience.subtype ?? "")) {
          pending.push({ detail: `público ${audience.id} de origem não reconhecida (${audience.subtype ?? "sem subtype"}): conferir se é lista`, manual: true });
        }
      }
      const next = (page.paging as { next?: string } | undefined)?.next;
      url = next ? safeNextPageUrl(next) : null;
    }
  } catch (e) {
    const manual = e instanceof MetaApiError && e.manual;
    pending.push({ detail: `não deu para listar os públicos da conta (${scrub((e as Error).message, opts.token)})`, manual });
  }
  return { ids: [...ids], pending };
}

/**
 * Remove os hashes de UM público. Lança `MetaApiError` em erro ou recebimento
 * parcial. `unconfirmed` = hashes de chamadas cuja resposta veio sem
 * `num_received`: não contam como removidos.
 */
export async function removeFromAudience(
  audienceId: string,
  hashes: readonly string[],
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ unconfirmed: number }> {
  const url = `${metaGraphBase(META_ADS_GRAPH_VERSION)}/${encodeURIComponent(audienceId)}/users`;
  let unconfirmed = 0;
  for (let i = 0; i < hashes.length; i += META_REMOVE_BATCH) {
    const batch = hashes.slice(i, i + META_REMOVE_BATCH);
    const payload = JSON.stringify({ schema: "EMAIL_SHA256", data: batch });
    const body = await call(url, { method: "DELETE", body: new URLSearchParams({ payload, access_token: token }) }, token, fetchImpl);
    const invalid = Number(body.num_invalid_entries ?? 0);
    if (invalid > 0) throw new MetaApiError(`Meta: ${invalid} entrada(s) recusada(s) como inválida(s)`, false);
    if (body.num_received === undefined || body.num_received === null) unconfirmed += batch.length;
    else if (!(Number(body.num_received) >= batch.length)) {
      throw new MetaApiError(`Meta: recebeu ${Number(body.num_received)} de ${batch.length} entrada(s)`, false);
    }
  }
  return { unconfirmed };
}
