/**
 * scripts/lib/shared/ip-mask.ts (#16482)
 *
 * Tira endereço IP (v4 e v6) de texto que vai a público. Loopback e endereço
 * não especificado ficam (não identificam máquina nenhuma). Versão de 3 partes
 * e data não casam; versão de 4 partes só é poupada com prefixo que a
 * identifique (`VERSION_BEFORE`), senão sai como IP: errar mascarando é o lado
 * seguro.
 */
import { isIP } from "node:net";

/** Quatro partes que são versão: `Chrome/…`, `pacote-x==…`, `version …`, `versão …`, `v …`. */
const VERSION_BEFORE =
  /(?:\b(?:Chrome|Chromium|Firefox|Edg|OPR|Safari|Version)\/|[A-Za-z0-9]-[A-Za-z0-9-]+==|(?<![A-Za-z])(?:version|vers[ãa]o|v)\.?\s*[:=]?\s*)$/i;

// Quanto do texto antes do IP o `VERSION_BEFORE` enxerga. Sem o corte, cada IP
// relê o texto inteiro anterior (custo quadrático, #16565).
const VERSION_CONTEXT = 64;

/** Pure: o trecho que termina em `index` marca o que vem a seguir como versão. */
export function isVersionAt(text: string, index: number): boolean {
  const start = Math.max(0, index - VERSION_CONTEXT);
  let window = text.slice(start, index);
  // Corte no meio de uma palavra: sem a letra anterior, o fim de `srv` passaria
  // por `v ` e o IP ficaria sem máscara. A palavra partida é descartada.
  if (start > 0 && /\w/.test(text[start - 1])) window = window.replace(/^\w+/, "");
  return VERSION_BEFORE.test(window);
}

const IPV6_CANDIDATE = /(?<![\p{L}\p{N}_.])[0-9A-Fa-f]*:[0-9A-Fa-f]*:[0-9A-Fa-f:.]*/gu;
const IPV4_CANDIDATE = /(?<![A-Za-z0-9.])\d{1,3}(?:\.\d{1,3}){3}(?![A-Za-z0-9]|\.\d)/g;

const isLocal = (ip: string): boolean => ip === "::1" || ip === "0.0.0.0" || ip.startsWith("127.");

/** Pure: troca todo IP do texto por `replace(ip)`. */
export function replaceIps(text: string, replace: (ip: string) => string): string {
  const v6 = String(text).replace(IPV6_CANDIDATE, (m: string, offset: number, whole: string) => {
    // Sem dígito é nome de código (`::add`), não endereço.
    if (!/\d/.test(m) || /^[\p{L}\p{N}_]/u.test(whole.slice(offset + m.length))) return m;
    // Pontuação da frase colada no fim ("…::1111. If you"): encurta até validar.
    for (let ip = m; ; ip = ip.slice(0, -1)) {
      if (isIP(ip) === 6) return isLocal(ip) ? m : replace(ip) + m.slice(ip.length);
      if (!/[.:]$/.test(ip)) return m;
    }
  });
  return v6.replace(IPV4_CANDIDATE, (ip: string, offset: number, whole: string) =>
    isIP(ip) !== 4 || isLocal(ip) || isVersionAt(whole, offset) ? ip : replace(ip),
  );
}
