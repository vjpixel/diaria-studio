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

/** Os 8 grupos de um IPv6 em texto (RFC 4291 §2.2, com `::` e IPv4 no fim);
 * `null` se não for um. O identificador de zona (`%eth0`) é ignorado. */
function parseIpv6(ip: string): number[] | null {
  let texto = ip.split("%")[0];
  const v4 = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(texto);
  if (v4) {
    const [a, b, c, d] = v4.slice(2).map(Number);
    if (a > 255 || b > 255 || c > 255 || d > 255) return null;
    texto = `${v4[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const lados = texto.split("::");
  if (lados.length > 2) return null;
  const [inicio, fim] = lados.map((lado) => (lado ? lado.split(":") : []));
  const escritos = inicio.length + (fim?.length ?? 0);
  if (fim ? escritos > 7 : escritos !== 8) return null;
  const grupos = [...inicio, ...Array<string>(8 - escritos).fill("0"), ...(fim ?? [])];
  return grupos.every((g) => /^[0-9a-f]{1,4}$/i.test(g)) ? grupos.map((g) => parseInt(g, 16)) : null;
}

/**
 * #17248: a parte do IP que identifica o cliente num limite. IPv6 vira o /64
 * (quem tem um troca de endereço à vontade); IPv4 mapeado (`::ffff:a.b.c.d`)
 * conta como o IPv4; o resto, inclusive texto que não é IP, volta como veio.
 */
export function rateLimitIpKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const g = parseIpv6(ip);
  if (!g) return ip;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff].join(".");
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

/** Identificador do cliente PARA LIMITE, dos headers do Cloudflare
 * (`CF-Connecting-IP`, fallback `X-Forwarded-For`), já passado por
 * `rateLimitIpKey`: não serve como o IP em si (log, hash, prova de
 * consentimento). Retorna `""` se ausente (nunca lança). */
export function clientIpFromRequest(request: Request): string {
  return rateLimitIpKey(request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "");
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
