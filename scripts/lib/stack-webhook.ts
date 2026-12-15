/**
 * stack-webhook.ts (#10904)
 *
 * Cliente do webhook n8n que a Stack montou para receber os posts semanais
 * da diar.ia.br no espaço "Radar de Notícias Stack" (Circle). Substitui o
 * acesso direto à Admin API do Circle: o n8n da Stack cria o post com autor
 * e capa padrão definidos do lado deles.
 *
 * Contrato (combinado com a Stack em 22/10/2026):
 *   - POST {webhook_url}, `Content-Type: application/json`,
 *     header `X-Webhook-Key: <segredo>`.
 *   - Corpo `{ "titulo": string, "corpo": string }`; `corpo` em Markdown
 *     (negrito, itálico, links, #/##/###, listas "- " e "1. ", linha em
 *     branco = parágrafo, emojis). HTML é removido do lado deles; imagens
 *     no texto não são aceitas. `titulo` é texto puro (#11237).
 *   - 200 com `{"ok": true}` = publicado. 502 = o Circle recusou/falhou.
 *   - O post sai PUBLICADO na hora — não há rascunho.
 *   - #13104: 200 com a resposta da Admin API v2 do Circle repassada sem mexer
 *     (`{ message: "Post created.", post: { id, slug, url, ... } }`) também
 *     conta como publicado — `post.id` numérico é a prova.
 */

export const STACK_WEBHOOK_KEY_ENV = "STACK_WEBHOOK_KEY";
/** URL fora do repo (público): mesmo tratamento do segredo, via Doppler/.env. */
export const STACK_WEBHOOK_URL_ENV = "STACK_WEBHOOK_URL";

declare const stackPostPayloadBrand: unique symbol;

/**
 * Corpo do POST. Marcado (#10977): só `buildStackPostPayload` produz um valor
 * deste tipo, então nada chega a `sendStackPost` sem passar pela validação e
 * por `prepareStackText` (#11237).
 */
export type StackPostPayload = {
  readonly titulo: string;
  readonly corpo: string;
} & { readonly [stackPostPayloadBrand]: true };

/**
 * Pure (#11237): prepara `titulo`/`corpo` para o n8n da Stack.
 *
 * Como o n8n trata o texto (resposta da Stack/PM3, 11/12/2026):
 *   - `titulo` é texto puro, vai direto ao campo `name` do Circle;
 *   - `corpo` é convertido de um Markdown simples;
 *   - nos dois, ANTES da conversão, o nó remove tudo que parece tag:
 *     qualquer trecho entre `<` e `>` (e `<script>`/`<style>`);
 *   - barra invertida nunca é removida: `\<` aparece com a barra.
 *
 * Por isso o escape `\<` da #10977/#11197 saiu: não protegia nada (o trecho
 * entre `<` e `>` some com ou sem barra) e, sem `>` depois, deixava a `\`
 * visível no post. Aqui:
 *   - autolink `<https://…>` vira a URL nua (senão o n8n apagaria a URL);
 *   - `\<` já escapado volta a `<` (a barra apareceria no post);
 *   - qualquer outro `<` segue puro. O que o n8n ainda vai apagar (um `<`
 *     com `>` depois) a prévia mostra e avisa: `stackN8nVisibleText`.
 */
export function prepareStackText(text: string): string {
  return text
    .replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/gi, "$1")
    .replace(/\\</g, "<");
}

/** As remoções do n8n, na ordem em que ele as aplica (cada uma sobre o resultado da anterior). */
const STACK_N8N_STRIP_PATTERNS: readonly RegExp[] = [/<script\b[\s\S]*?<\/script\s*>/gi, /<style\b[\s\S]*?<\/style\s*>/gi, /<[^>]*>/g];

/**
 * Pure (#11237): o texto como o n8n da Stack o deixa depois de remover o que
 * parece tag (`<script>`/`<style>` com o conteúdo, depois qualquer trecho
 * entre `<` e `>`). `removed` lista os trechos apagados, na ordem, para o
 * aviso da prévia. É uma reprodução da regra descrita pela Stack, não o
 * código deles: serve para a prévia e o aviso, nunca altera o envio.
 */
export function stackN8nVisibleText(text: string): { text: string; removed: string[] } {
  const removed: string[] = [];
  let out = text;
  for (const re of STACK_N8N_STRIP_PATTERNS) {
    out = out.replace(re, (m) => {
      removed.push(m);
      return "";
    });
  }
  return { text: out, removed };
}

/**
 * Pure (#15639): `stackN8nVisibleText` aplicado a vários trechos como se
 * fossem um texto só, unidos por `sep` (sem `<` nem `>`), devolvendo o que
 * resta de cada trecho. É o caso do `payload.corpo`: o n8n roda sobre o corpo
 * inteiro, então um `<` num item e um `>` num item posterior apagam tudo no
 * meio, inclusive os itens intermediários inteiros. Aplicar a remoção campo a
 * campo (a prévia HTML antes daqui) não mostra esse apagão.
 */
export function stackN8nVisibleSegments(segments: readonly string[], sep = "\n\n"): string[] {
  const joined = segments.join(sep);
  const keep = new Array<boolean>(joined.length).fill(true);
  for (const re of STACK_N8N_STRIP_PATTERNS) {
    // Cada passada roda sobre o que sobrou da anterior; `idx` leva de volta à posição no texto unido.
    const idx: number[] = [];
    let visible = "";
    for (let i = 0; i < joined.length; i++) {
      if (!keep[i]) continue;
      idx.push(i);
      visible += joined[i];
    }
    for (const m of visible.matchAll(re)) {
      const start = m.index ?? 0;
      for (let k = start; k < start + m[0].length; k++) keep[idx[k]] = false;
    }
  }
  const out: string[] = [];
  let pos = 0;
  for (const seg of segments) {
    let s = "";
    for (let i = pos; i < pos + seg.length; i++) if (keep[i]) s += joined[i];
    out.push(s);
    pos += seg.length + sep.length;
  }
  return out;
}

/**
 * Pure: valida e monta o corpo do POST (#10977, #11237).
 *
 * Título e corpo passam por `prepareStackText` (autolink vira URL nua; sem
 * escape de `<`, que o n8n não desfaz). Desde a #11192 o título repete o do
 * 1º destaque (texto editorial livre), então "Modelo < 1B supera GPT" pode
 * chegar aqui: sem `>` depois, o `<` sai literal no post.
 */
export function buildStackPostPayload(titulo: string, corpo: string): StackPostPayload {
  if (!titulo.trim()) throw new Error("Título do post vazio");
  if (!corpo.trim()) throw new Error("Corpo do post vazio");
  if (/!\[[^\]]*\]\(/.test(corpo)) throw new Error("Corpo contém imagem Markdown — o webhook da Stack não aceita imagens no texto");
  return { titulo: prepareStackText(titulo), corpo: prepareStackText(corpo) } as StackPostPayload;
}

type FetchLike = typeof fetch;

/** Teto de espera pela resposta do webhook (n8n → Circle). Sem ele, um
 * webhook pendurado travava a task/sessão indefinidamente. */
export const STACK_WEBHOOK_TIMEOUT_MS = 30_000;

/**
 * Valida URL e chave ANTES de qualquer envio. Separado de `sendStackPost` para
 * o publisher checar a configuração antes de gravar a tentativa no state de
 * idempotência — erro de config nunca chegou à rede e não pode deixar o ciclo
 * em "unknown".
 */
export function assertStackWebhookConfig(webhookUrl: string, key: string): void {
  if (!webhookUrl) throw new Error(`${STACK_WEBHOOK_URL_ENV} ausente (Doppler/.env)`);
  if (!/^https:\/\//.test(webhookUrl)) throw new Error(`${STACK_WEBHOOK_URL_ENV} precisa ser https`);
  if (!key) throw new Error(`${STACK_WEBHOOK_KEY_ENV} ausente (Doppler/.env)`);
}

/**
 * Envia o post. Só considera sucesso 2xx com prova de publicação
 * (`isStackPostConfirmed`: `{"ok": true}` no topo ou `post.id` numérico do
 * Circle, #13104) — 2xx com outro corpo é tratado como falha, porque o post é
 * publicado direto e um "parece que foi" sem confirmação não pode virar estado
 * de "publicado". Timeout de
 * `timeoutMs` (default `STACK_WEBHOOK_TIMEOUT_MS`) rejeita — o post pode ter
 * saído mesmo assim, por isso o caller trata qualquer rejeição como estado
 * ambíguo, não como "nada enviado".
 */
export async function sendStackPost(
  webhookUrl: string,
  key: string,
  payload: StackPostPayload,
  fetchImpl: FetchLike = fetch,
  timeoutMs: number = STACK_WEBHOOK_TIMEOUT_MS,
): Promise<StackPostResult> {
  assertStackWebhookConfig(webhookUrl, key);
  const res = await fetchImpl(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Webhook-Key": key },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (res.status === 502) throw new Error(`Webhook da Stack: o Circle recusou ou falhou (502). Avisar a Stack. ${text.slice(0, 300)}`);
  if (!res.ok) throw new Error(`Webhook da Stack: HTTP ${res.status} ${text.slice(0, 300)}`);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!isStackPostConfirmed(parsed)) {
    throw new Error(`Webhook da Stack respondeu ${res.status} sem {"ok": true} nem post.id do Circle — publicação não confirmada: ${text.slice(0, 300)}`);
  }
  return { postUrl: extractStackPostUrl(parsed), ...extractStackPostIdentity(parsed) };
}

/**
 * Resultado do envio confirmado. `postUrl` = link do post, se o webhook devolveu (#12556);
 * `postId`/`postSlug` = identidade do post no Circle, se a resposta trouxe (#13104).
 */
export interface StackPostResult {
  postUrl: string | null;
  postId: number | null;
  postSlug: string | null;
}

/** `post` da resposta, quando é objeto (formato da Admin API v2 do Circle). */
function responsePost(response: unknown): Record<string, unknown> | null {
  if (!response || typeof response !== "object") return null;
  const post = (response as Record<string, unknown>).post;
  return post && typeof post === "object" && !Array.isArray(post) ? (post as Record<string, unknown>) : null;
}

/**
 * Id inteiro positivo do post (o Circle usa id numérico); string numérica não conta.
 * `post.id` (Circle repassado) ou `id` no topo (formato `{ok,url,id}` do n8n, #12556).
 */
function circlePostId(response: unknown, includeTopLevel = true): number | null {
  const candidates = [responsePost(response)?.id, includeTopLevel ? (response as { id?: unknown } | null)?.id : undefined];
  for (const id of candidates) {
    if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) return id;
  }
  return null;
}

/**
 * Pure (#13104): a resposta prova que o post saiu? Dois formatos:
 *   - contrato do n8n da Stack: `{"ok": true}` no topo;
 *   - resposta do Circle repassada sem mexer: `post.id` numérico.
 * `ok: false` explícito vence o `post.id` (o webhook disse que falhou).
 */
export function isStackPostConfirmed(response: unknown): boolean {
  if (!response || typeof response !== "object" || Array.isArray(response)) return false;
  const ok = (response as { ok?: unknown }).ok;
  if (ok === true) return true;
  if (ok === false) return false;
  // id solto no topo NÃO prova publicação (só `ok:true` ou `post.id`); ele só alimenta a identidade.
  return circlePostId(response, false) !== null;
}

/** Pure (#13104, #12556): `post.id` (ou `id` no topo) e `post.slug` da resposta, quando vieram. */
export function extractStackPostIdentity(response: unknown): { postId: number | null; postSlug: string | null } {
  const slug = responsePost(response)?.slug;
  return {
    postId: circlePostId(response),
    postSlug: typeof slug === "string" && slug.trim() ? slug.trim() : null,
  };
}

/** Campos em que o n8n da Stack devolve o link do post (#12556: `{"ok": true, "url", "id"}`; resposta antiga `{"ok": true}` segue aceita). */
export const STACK_POST_URL_FIELDS = ["url", "post_url", "postUrl", "link", "permalink"] as const;

/**
 * Pure (#12556): link do post na resposta do webhook. O contrato é
 * `{"ok": true, "url", "id"}`; a resposta antiga `{"ok": true}` dá `null`. A URL vem num dos campos
 * de `STACK_POST_URL_FIELDS` (no topo ou em `post`), ela é gravada no state e
 * mostrada ao editor. Só `https://` conta.
 */
export function extractStackPostUrl(response: unknown): string | null {
  if (!response || typeof response !== "object") return null;
  const candidates: unknown[] = [];
  const rec = response as Record<string, unknown>;
  const post = rec.post && typeof rec.post === "object" ? (rec.post as Record<string, unknown>) : null;
  for (const f of STACK_POST_URL_FIELDS) candidates.push(rec[f], post?.[f]);
  for (const c of candidates) {
    if (typeof c === "string" && /^https:\/\/\S+$/.test(c.trim())) return c.trim();
  }
  return null;
}
