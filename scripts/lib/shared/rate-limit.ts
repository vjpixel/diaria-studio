/**
 * rate-limit.ts (#4052)
 *
 * Rate-limit genérico por chave via KV — janela deslizante simples (mesmo
 * padrão já usado em `workers/poll/src/subscribe.ts` `checkSubscribeRateLimit`,
 * #3580). Extraído pra `lib/shared/` pra ser reusado por `workers/cursos`
 * (#4052) e, no futuro, `workers/poll` (#4054) sem duplicar a lógica.
 *
 * Consistência eventual do KV é aceitável aqui — o pior caso é 1-2 tentativas
 * a mais numa corrida, não um vetor de abuso em massa (mesma nota de #3580).
 */

export interface RateLimitResult {
  allowed: boolean;
  count: number;
}

/**
 * Incrementa o contador de `key` no KV; permite se `count < limit` ANTES do
 * incremento. `expirationTtl: windowSec` reseta a janela a cada tentativa
 * (janela deslizante). Chave vazia → sempre permite (caller decide o que
 * fazer quando não há identificador, ex: IP ausente em ambiente de teste).
 */
export async function checkKvRateLimit(
  kv: KVNamespace,
  key: string,
  limit: number,
  windowSec: number,
): Promise<RateLimitResult> {
  if (!key) return { allowed: true, count: 0 };
  const raw = await kv.get(key);
  const count = raw ? parseInt(raw, 10) || 0 : 0;
  if (count >= limit) return { allowed: false, count };
  await kv.put(key, String(count + 1), { expirationTtl: windowSec });
  return { allowed: true, count: count + 1 };
}

/** Extrai o IP do cliente dos headers padrão do Cloudflare (`CF-Connecting-IP`,
 * fallback `X-Forwarded-For`). Retorna `""` se ausente (nunca lança). */
export function clientIpFromRequest(request: Request): string {
  return request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "";
}

/**
 * #16373: variante que conta MEMBROS DISTINTOS por chave em vez de pedidos.
 * Repetir o mesmo membro (recarregar a página, abrir o PDF do mesmo link) não
 * consome o limite; o `limit + 1`-ésimo membro diferente é recusado. Serve para
 * limite por IP onde o IP é compartilhado (escritório, operadora móvel).
 *
 * `member` é gravado como está: quem chama passa um hash, nunca dado pessoal.
 * A janela reinicia a cada membro novo aceito (mesma semântica deslizante de
 * `checkKvRateLimit`). Valor ilegível na chave conta como lista vazia. Erro do
 * KV propaga; quem chama decide se abre ou fecha.
 */
export async function checkKvDistinctRateLimit(
  kv: KVNamespace,
  key: string,
  member: string,
  limit: number,
  windowSec: number,
): Promise<RateLimitResult> {
  const raw = await kv.get(key);
  let seen: string[] = [];
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) seen = parsed.filter((v): v is string => typeof v === "string");
    } catch {
      seen = [];
    }
  }
  if (seen.includes(member)) return { allowed: true, count: seen.length };
  if (seen.length >= limit) return { allowed: false, count: seen.length };
  seen.push(member);
  await kv.put(key, JSON.stringify(seen), { expirationTtl: windowSec });
  return { allowed: true, count: seen.length };
}
