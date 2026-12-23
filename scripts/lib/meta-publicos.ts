/**
 * meta-publicos.ts (#16533) — tira pessoas dos públicos de LISTA da conta de
 * anúncios da Meta (Marketing API oficial). Usado por `lgpd-forget.ts` (pedido
 * de exclusão) e por `meta-publicos-remove-cancelados.ts` (cancelamento).
 *
 * Contrato (conferido na documentação em 23/12/2026):
 * - Remover: `DELETE /{custom_audience_id}/users` com
 *   `payload={"schema":"EMAIL_SHA256","data":[...]}`; e-mail sem espaços nas
 *   pontas, em minúsculas, em SHA-256; até 10.000 por chamada. O exemplo não
 *   leva `session`. Resposta com `num_received`/`num_invalid_entries`.
 *   https://developers.facebook.com/docs/marketing-api/audiences/guides/custom-audiences
 *   https://developers.facebook.com/docs/marketing-api/reference/custom-audience/users/
 * - Erros: 200/1870050 (permissão), 200/1870090 (termos de público não
 *   aceitos), 190 (token), 80003 (limite). Mesmas páginas.
 * - Listar: `GET /act_{id}/customaudiences?fields=...`, resposta `data` +
 *   `paging`. https://developers.facebook.com/docs/marketing-api/reference/ad-account/customaudiences/
 * - `subtype`: origem do público.
 *   https://developers.facebook.com/docs/marketing-api/reference/custom-audience/
 *
 * A Meta não devolve os membros de um público: uma resposta aceita não prova
 * que a pessoa estava lá nem que já saiu.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { META_ADS_GRAPH_VERSION, metaGraphBase, safeNextPageUrl } from "./shared/meta-graph.ts";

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

/** Normalização que a Meta pede para `EMAIL_SHA256`. */
export function metaEmailHash(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

/** `platform.config.json` → `meta_ads`: ids extras de públicos de lista e a chave do job de cancelados. */
export interface MetaPublicosConfig {
  listIds: string[];
  removeCancelled: boolean;
}

export function readMetaPublicosConfig(path: string): MetaPublicosConfig {
  const meta = (JSON.parse(readFileSync(path, "utf8")) as { meta_ads?: { publicos_lista?: unknown; remocao_cancelados?: { enabled?: unknown } } }).meta_ads;
  const ids = meta?.publicos_lista ?? [];
  // Id mal escrito não pode virar "nenhum público".
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !/^\d+$/.test(id))) {
    throw new Error("meta_ads.publicos_lista precisa ser uma lista de ids em texto");
  }
  return { listIds: ids as string[], removeCancelled: meta?.remocao_cancelados?.enabled === true };
}

export class MetaApiError extends Error {
  constructor(
    message: string,
    /** `true` = precisa de gente (token, permissão, termos); repetir não resolve. */
    readonly manual: boolean,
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
    const manual = code === 190 || code === 10 || (code !== undefined && code >= 200 && code < 300);
    const ref = code === undefined ? "" : ` código ${code}${error?.error_subcode ? `/${error.error_subcode}` : ""}`;
    throw new MetaApiError(`Meta: HTTP ${res.status}${ref}: ${scrub(error?.message ?? "sem detalhe", token)}`, manual);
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
  fetchImpl?: typeof fetch;
}): Promise<ListAudiences> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const ids = new Set(opts.configIds);
  const pending: ListAudiences["pending"] = [];
  const base = metaGraphBase(META_ADS_GRAPH_VERSION);
  let url: string | null = `${base}/act_${opts.accountId}/customaudiences?${new URLSearchParams({ fields: "id,subtype", limit: "100" })}`;
  try {
    while (url) {
      const page: Record<string, unknown> = await call(url, { headers: { Authorization: `Bearer ${opts.token}` } }, opts.token, fetchImpl);
      if (!Array.isArray(page.data)) throw new MetaApiError("Meta: lista de públicos sem `data`", false);
      for (const audience of page.data as { id?: string; subtype?: string }[]) {
        if (!audience.id) throw new MetaApiError("Meta: público sem `id` na lista", false);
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

/** Remove os hashes de UM público. Lança `MetaApiError`; nunca devolve sucesso parcial. */
export async function removeFromAudience(
  audienceId: string,
  hashes: readonly string[],
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const url = `${metaGraphBase(META_ADS_GRAPH_VERSION)}/${encodeURIComponent(audienceId)}/users`;
  for (let i = 0; i < hashes.length; i += META_REMOVE_BATCH) {
    const payload = JSON.stringify({ schema: "EMAIL_SHA256", data: hashes.slice(i, i + META_REMOVE_BATCH) });
    const body = await call(url, { method: "DELETE", body: new URLSearchParams({ payload, access_token: token }) }, token, fetchImpl);
    const invalid = Number(body.num_invalid_entries ?? 0);
    if (invalid > 0) throw new MetaApiError(`Meta: ${invalid} entrada(s) recusada(s) como inválida(s)`, false);
  }
}
