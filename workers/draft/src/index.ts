/**
 * workers/draft/src/index.ts (#1239)
 *
 * Worker dedicado pra hospedar HTML preview da newsletter diar.ia.br.
 * Extraído do Worker `poll` (rotas `/html/{key}` legados).
 *
 * Vantagens vs estar no poll Worker:
 * - URL mais curta e memorável: `draft.diaria.workers.dev/260514`
 *   (vs `poll.diaria.workers.dev/html/260514`)
 * - Separação de responsabilidade — poll faz voto/imagem/stats, draft faz HTML
 * - Namespace KV separado evita conflito de keys
 * - TTL/policy independente do poll
 *
 * Rotas:
 *   GET /{key}     → retorna HTML (text/html, max-age curto, noindex,
 *                    no-referrer, sem CORS: é aberto por navegação, #16387)
 *   PUT /{key}     → grava HTML no KV. Auth (#16387): Authorization:
 *                    "Bearer {sig}" + X-Draft-Timestamp, onde sig assina chave,
 *                    hash do corpo e horário (`lib/shared/draft-auth.ts`);
 *                    recusa fora de 5 min. Sem o header de horário, vale a
 *                    assinatura antiga HMAC("html:{key}") até a data de fim.
 *                    TTL 90d (#1782 — o preview é linkado do relatório, lido
 *                    dias/semanas depois).
 *   OPTIONS /{key} → preflight CORS
 *
 * Deploy: ver workers/draft/README.md (cria KV namespace + deploy).
 */

import {
  DRAFT_AUTH_VERSION,
  DRAFT_AUTH_VERSION_HEADER,
  DRAFT_LEGACY_SIGNATURE_UNTIL_MS,
  DRAFT_MAX_BODY_BYTES,
  DRAFT_MAX_BODY_CHARS,
  DRAFT_MAX_SKEW_SECONDS,
  DRAFT_TIMESTAMP_HEADER,
  draftPutMessage,
} from "../../../scripts/lib/shared/draft-auth.ts";

interface Env {
  DRAFT: KVNamespace;
  ADMIN_SECRET: string;
}

// ── HMAC helpers (copia local de workers/poll — idêntica) ─────────────────────

async function hmacSign(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hmacVerify(secret: string, message: string, sig: string): Promise<boolean> {
  const expected = await hmacSign(secret, message);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  }
  return diff === 0;
}

// ── Handlers ──────────────────────────────────────────────────────────────────

const CORS_HEADERS = { "Access-Control-Allow-Origin": "*" } as const;
// #16387: a prévia é da edição ainda não publicada. Sem CORS (nada a busca por
// `fetch` de outra origem), fora de índice e sem vazar a URL nos cliques.
const GET_HEADERS = { "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" } as const;
const PUT_HEADERS = {
  ...CORS_HEADERS,
  "Content-Type": "application/json",
  [DRAFT_AUTH_VERSION_HEADER]: DRAFT_AUTH_VERSION,
} as const;
const KV_PREFIX = "html:";
// #1782: o preview (newsletter E social) é linkado do relatório de edição, que
// o editor lê com dias/semanas de atraso (Doc arquivado no Drive, revisão
// retroativa). Com TTL de 12h o conteúdo no KV expirava antes da leitura → o
// link do relatório dava 404 (o #1734 tornou durável a URL, mas não o conteúdo).
// 90d cobre a janela de leitura do relatório. Não introduz stale: re-render do
// mesmo edition sobrescreve a key; previews sociais são content-addressed (hash),
// então versões antigas não colidem. Conteúdo é pequeno (cap 5MB) → custo de KV
// irrelevante.
export const TTL_SECONDS = 90 * 24 * 60 * 60; // 90d (#1782 — antes 12h)

/**
 * Key do path, decodificada. `null` quando o path tem `%` malformado
 * (`/%`, `/%zz`, sequência UTF-8 truncada como `/%E0%A4%A` — link de preview
 * cortado ao colar): `decodeURIComponent` lança `URIError`, que sem este guard
 * virava 500/1101 e exceção no log do Worker (#14137). O caller responde 400.
 */
function extractKey(path: string): string | null {
  try {
    return decodeURIComponent(path.slice(1));
  } catch (err) {
    if (err instanceof URIError) return null;
    throw err;
  }
}

/**
 * Deriva a key legada `m{YYMM}` a partir de uma key no formato novo
 * `m{YYMM}-{MM}` (ex: `"m2605-06"` → `"m2605"`).
 *
 * Retorna null se a key pedida não corresponde ao formato novo (não é
 * elegível para fallback — evitamos tentar fallback em keys de diárias
 * ou keys arbitrárias).
 *
 * Regex: `^m\d{4}-\d{2}$` — prefixo m, 4 dígitos YYMM, hífen, 2 dígitos MM.
 */
export function legacyKeyFromNew(key: string): string | null {
  if (!/^m\d{4}-\d{2}$/.test(key)) return null;
  // key = "m2605-06" → legada = "m2605" (corta o "-MM" do final)
  return key.slice(0, 5); // "m" + 4 dígitos
}

export async function handleGet(path: string, env: Env): Promise<Response> {
  const key = extractKey(path);
  if (key === null) {
    return new Response("invalid key", { status: 400, headers: GET_HEADERS });
  }
  if (!key) {
    return new Response("not found", { status: 404, headers: GET_HEADERS });
  }
  let value = await env.DRAFT.get(KV_PREFIX + key, "text");

  // Retrocompat de leitura (#2046): se a key nova (m{YYMM}-{MM}) não existe,
  // tenta a key legada m{YYMM}. Isso garante que previews publicados antes
  // da migração para o formato com sufixo ainda são acessíveis via URL nova.
  //
  // Sentido único: novo → legado apenas. Legado → novo NÃO (links antigos
  // devem continuar funcionando sem incentivar uso da URL velha).
  if (!value) {
    const legacyKey = legacyKeyFromNew(key);
    if (legacyKey) {
      value = await env.DRAFT.get(KV_PREFIX + legacyKey, "text");
    }
  }

  if (!value) {
    return new Response("not found", { status: 404, headers: GET_HEADERS });
  }
  return new Response(value, {
    headers: {
      ...GET_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      // Curto: re-render no mesmo edition sobrescreve sem stale.
      "Cache-Control": "private, max-age=60",
    },
  });
}

function putError(status: number, error: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ error, ...extra }), { status, headers: PUT_HEADERS });
}

/**
 * Lê o corpo contando bytes e desiste ao passar do teto (`null`), com ou sem
 * `Content-Length` — no formato novo a leitura vem antes da conferência da
 * assinatura, então não pode ser ilimitada.
 */
async function readBodyCapped(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length") ?? "0") > DRAFT_MAX_BODY_BYTES) return null;
  if (!request.body) return new Uint8Array(new ArrayBuffer(0));
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > DRAFT_MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function handlePut(
  path: string,
  request: Request,
  env: Env,
  nowMs: number = Date.now(),
): Promise<Response> {
  const key = extractKey(path);
  if (key === null) return putError(400, "invalid key");
  if (!key) return putError(400, "key required");
  const authHeader = request.headers.get("authorization") ?? "";
  const m = authHeader.match(/^Bearer\s+([0-9a-f]+)$/i);
  const sig = m?.[1] ?? "";
  if (!sig) return putError(401, "missing Bearer token");

  const timestamp = request.headers.get(DRAFT_TIMESTAMP_HEADER);
  const tooLarge = () => putError(413, "body too large (>5MB)");
  let bytes: Uint8Array<ArrayBuffer> | null;
  if (timestamp === null) {
    // Formato antigo (#16387): só a chave, com data de fim.
    if (nowMs >= DRAFT_LEGACY_SIGNATURE_UNTIL_MS) {
      return putError(403, "legacy signature expired", {
        hint: "atualize o repositório desta máquina (npx tsx scripts/sync-code.ts) e reenvie",
      });
    }
    if (!(await hmacVerify(env.ADMIN_SECRET, `html:${key}`, sig))) return putError(403, "invalid signature");
    bytes = await readBodyCapped(request);
    if (!bytes) return tooLarge();
  } else {
    if (!/^\d{1,12}$/.test(timestamp)) return putError(400, "invalid timestamp");
    const skewSeconds = Math.round(nowMs / 1000) - Number(timestamp);
    if (Math.abs(skewSeconds) > DRAFT_MAX_SKEW_SECONDS) {
      return putError(403, "timestamp outside window", {
        skew_seconds: skewSeconds,
        max_skew_seconds: DRAFT_MAX_SKEW_SECONDS,
        server_time: new Date(nowMs).toISOString(),
        hint: "relógio da máquina que enviou está fora de hora (positivo = atrasado, negativo = adiantado); sincronize o relógio (no WSL: sudo hwclock -s) e reenvie",
      });
    }
    // HMAC-SHA256 em hex tem 64 caracteres: recusa antes de ler o corpo.
    if (sig.length !== 64) return putError(403, "invalid signature");
    bytes = await readBodyCapped(request);
    if (!bytes) return tooLarge();
    const message = draftPutMessage(key, await sha256Hex(bytes), timestamp);
    if (!(await hmacVerify(env.ADMIN_SECRET, message, sig))) return putError(403, "invalid signature");
  }
  const body = new TextDecoder().decode(bytes);
  if (!body) return putError(400, "empty body");
  if (body.length > DRAFT_MAX_BODY_CHARS) return tooLarge();
  await env.DRAFT.put(KV_PREFIX + key, body, { expirationTtl: TTL_SECONDS });
  return new Response(
    JSON.stringify({ ok: true, key, bytes: body.length, ttl_seconds: TTL_SECONDS }),
    { status: 200, headers: PUT_HEADERS },
  );
}

import { withPageUsage } from "../../../scripts/lib/shared/page-usage.ts";
import { withSecurityHeaders } from "../../../scripts/lib/shared/security-headers.ts"; // #16389
export default withSecurityHeaders(withPageUsage("draft", {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...CORS_HEADERS,
          "Access-Control-Allow-Methods": "PUT, OPTIONS",
          "Access-Control-Allow-Headers": "authorization, content-type, x-draft-timestamp",
        },
      });
    }
    if (request.method === "GET") return handleGet(path, env);
    if (request.method === "PUT") return handlePut(path, request, env);
    return new Response(
      JSON.stringify({ error: "method not allowed", allowed: ["GET", "PUT", "OPTIONS"] }),
      {
        status: 405,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      },
    );
  },
}));
