/**
 * scripts/lib/nextags.ts (#14918)
 *
 * Cliente mínimo da API oficial da NexTags AI (Swagger 1.1 em
 * `app.nextagsai.com.br/api/swagger/`, lido dentro da conta em 06/12/2026).
 * Só o que a integração usa: `GET /accounts/me` (teste de conexão),
 * `GET /accounts/flows` (#16654) e
 * `POST /accounts/bot_fields/{id}` (grava o campo de conta que a mensagem
 * pronta "edição" do chatbot lê como `{{campo}}`).
 *
 * Auth: header `X-ACCESS-TOKEN` com a chave gerada em Configurações > Integrações.
 * A chave vem SEMPRE do ambiente (`NEXTAGS_API_KEY`, Doppler); nunca de arquivo
 * do repo nem de argumento de linha de comando, e nunca é logada.
 *
 * `fetchImpl` injetável: os testes nunca tocam rede. Rate limit e paginação não
 * estão documentados; este cliente não tenta de novo (o chamador é fail-soft).
 */

export const NEXTAGS_API_BASE = "https://app.nextagsai.com.br/api";

/** Teto por chamada, em ms. */
export const NEXTAGS_TIMEOUT_MS = 15_000;

export interface NextagsDeps {
  apiKey: string;
  fetchImpl?: typeof fetch;
  base?: string;
  /** Teto por chamada (default `NEXTAGS_TIMEOUT_MS`); os testes baixam. */
  timeoutMs?: number;
}

export class NextagsError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "NextagsError";
  }
}

async function call(deps: NextagsDeps, method: "GET" | "POST", path: string, form?: Record<string, string>): Promise<unknown> {
  if (!deps.apiKey) throw new NextagsError("NEXTAGS_API_KEY ausente");
  const f = deps.fetchImpl ?? fetch;
  const headers: Record<string, string> = { "X-ACCESS-TOKEN": deps.apiKey, Accept: "application/json" };
  let body: string | undefined;
  if (form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  }
  // Timeout: API que aceita a conexão e não responde não pode prender a Etapa 5 (#738).
  const res = await f(`${deps.base ?? NEXTAGS_API_BASE}${path}`, { method, headers, body, signal: AbortSignal.timeout(deps.timeoutMs ?? NEXTAGS_TIMEOUT_MS) });
  // Mensagem sem o corpo bruto: a resposta pode ecoar dados de contato.
  if (!res.ok) throw new NextagsError(`NexTags ${method} ${path} respondeu ${res.status}`, res.status);
  try {
    return await res.json();
  } catch {
    throw new NextagsError(`NexTags ${method} ${path} devolveu corpo que não é JSON`, res.status);
  }
}

/** `GET /accounts/me`: devolve o objeto da conta (prova de que a chave funciona). */
export function getAccount(deps: NextagsDeps): Promise<unknown> {
  return call(deps, "GET", "/accounts/me");
}

/** `GET /accounts/flows`: fluxos da conta, só `id` e `name` (Swagger 1.1). Lança se a resposta não for lista. */
export async function listFlows(deps: NextagsDeps): Promise<{ id: number; name: string }[]> {
  const out = await call(deps, "GET", "/accounts/flows");
  if (!Array.isArray(out) || out.some((f) => typeof (f as { name?: unknown })?.name !== "string")) {
    throw new NextagsError("NexTags GET /accounts/flows não devolveu uma lista de fluxos com nome");
  }
  return out as { id: number; name: string }[];
}

/** `POST /accounts/bot_fields/{id}` com `value` em form-data. Lança se `success` não vier `true`. */
export async function setAccountField(deps: NextagsDeps, fieldId: number, value: string): Promise<void> {
  if (!Number.isInteger(fieldId) || fieldId <= 0) throw new NextagsError(`id de campo inválido: ${fieldId}`);
  const out = (await call(deps, "POST", `/accounts/bot_fields/${fieldId}`, { value })) as { success?: unknown } | null;
  if (!out || out.success !== true) throw new NextagsError(`NexTags não confirmou a gravação do campo ${fieldId}`);
}
