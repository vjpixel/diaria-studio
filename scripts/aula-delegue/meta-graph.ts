/**
 * scripts/aula-delegue/meta-graph.ts (#15346)
 *
 * Acesso mínimo à Graph API do Meta para os scripts da aula: leitura
 * paginada, leitura de um objeto e POST de campo. Token em
 * `FB_ACCESS_TOKEN_PERMANENTE` (Doppler / `.env`).
 */

import { META_ADS_GRAPH_VERSION, metaGraphBase } from "../lib/shared/meta-graph.ts";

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

/** Lista paginada (`data` + `paging.next`). */
export async function graphList(caminho: string, params: Record<string, string>): Promise<any[]> {
  const itens: any[] = [];
  let url: string | undefined = `${GRAPH}/${caminho}?${new URLSearchParams({ ...params, access_token: token() })}`;
  while (url) {
    const j = await lerJson(await fetch(url), caminho);
    itens.push(...(j.data ?? []));
    url = j.paging?.next;
  }
  return itens;
}

/** Um objeto com os campos pedidos. */
export async function graphGet(id: string, fields: string): Promise<any> {
  const url = `${GRAPH}/${id}?${new URLSearchParams({ fields, access_token: token() })}`;
  return lerJson(await fetch(url), id);
}

/** Escrita: altera campanha/ad set AO VIVO. Só os CLIs com `--aplicar` chamam. */
export async function graphPost(id: string, campos: Record<string, string>): Promise<any> {
  const r = await fetch(`${GRAPH}/${id}`, { method: "POST", body: new URLSearchParams({ ...campos, access_token: token() }) });
  return lerJson(r, id);
}
