/**
 * scripts/aula-delegue/meta-graph.ts (#15346)
 *
 * Acesso mínimo à Graph API do Meta para os scripts da aula: leitura
 * paginada, leitura de um objeto e POST de campo. Token em
 * `FB_ACCESS_TOKEN_PERMANENTE` (Doppler / `.env`).
 */

import { META_ADS_GRAPH_VERSION, metaGraphBase, safeNextPageUrl } from "../lib/shared/meta-graph.ts";
import { recordScriptUsage } from "../lib/script-usage.ts";

// #16535: módulo sem execução própria; o registro diz que algum CLI da aula o carregou.
recordScriptUsage(import.meta.url);

export const GRAPH = metaGraphBase(META_ADS_GRAPH_VERSION);

/** Variável de ambiente obrigatória, sem aspas em volta. */
export function envObrigatoria(nome: string, env: Record<string, string | undefined> = process.env): string {
  const v = (env[nome] ?? "").trim().replace(/^["']|["']$/g, "");
  if (!v) throw new Error(`${nome} ausente (rode com doppler run -- ...)`);
  return v;
}

const token = (): string => envObrigatoria("FB_ACCESS_TOKEN_PERMANENTE");

async function lerJson(r: Response, contexto: string): Promise<any> {
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Graph ${contexto}: HTTP ${r.status} ${j?.error?.message ?? ""}`.trim());
  return j;
}

/** Teto de cada chamada: conexão travada não prende o CLI (#16393). */
export const GRAPH_TIMEOUT_MS = 60_000;

/**
 * #16393: nos GET o token vai no header, não na URL. A documentação da Meta
 * mostra `Authorization: Bearer` em GET da Marketing API, no nó da conta
 * (`act_<id>`) e em `/<id>/insights`:
 * https://developers.facebook.com/documentation/ads-commerce/marketing-api/marketing-messages
 */
function lerComToken(url: string | URL, fetchImpl: typeof fetch): Promise<Response> {
  return fetchImpl(url, {
    headers: { Authorization: `Bearer ${token()}` },
    signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
  });
}

/** Lista paginada (`data` + `paging.next`). */
export async function graphList(caminho: string, params: Record<string, string>, fetchImpl: typeof fetch = fetch): Promise<any[]> {
  const itens: any[] = [];
  let url: string | undefined = `${GRAPH}/${caminho}?${new URLSearchParams(params)}`;
  while (url) {
    const j = await lerJson(await lerComToken(url, fetchImpl), caminho);
    itens.push(...(j.data ?? []));
    url = j.paging?.next ? safeNextPageUrl(j.paging.next) : undefined;
  }
  return itens;
}

/** Um objeto com os campos pedidos. */
export async function graphGet(id: string, fields: string, fetchImpl: typeof fetch = fetch): Promise<any> {
  const url = `${GRAPH}/${id}?${new URLSearchParams({ fields })}`;
  return lerJson(await lerComToken(url, fetchImpl), id);
}

/** Escrita: altera campanha/ad set AO VIVO. Só os CLIs com `--aplicar` chamam. */
export async function graphPost(id: string, campos: Record<string, string>, fetchImpl: typeof fetch = fetch): Promise<any> {
  const body = new URLSearchParams({ ...campos, access_token: token() });
  let r: Response;
  try {
    r = await fetchImpl(`${GRAPH}/${id}`, { method: "POST", body, signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS) });
  } catch (e) {
    // Timeout ou queda depois do envio não provam que a alteração não valeu.
    throw new Error(
      `Graph ${id}: POST sem resposta (${(e as Error).message}). A Meta pode ter aplicado a alteração: releia o estado antes de repetir.`,
      { cause: e },
    );
  }
  return lerJson(r, id);
}
