/**
 * scripts/lib/shared/ip-mask.ts (#16482)
 *
 * Tira endereço IP (v4 e v6) de texto que vai a público. Loopback e endereço
 * não especificado ficam (não identificam máquina nenhuma). Versão de 3 partes
 * e data não casam; versão de 4 partes só é poupada com prefixo que a
 * identifique (`VERSION_BEFORE`), senão sai como IP: errar mascarando é o lado
 * seguro.
 *
 * Limite: IPv6 completo (8 grupos) seguido de porta sem colchetes é ambíguo
 * (o trecho todo não é endereço) e pode sair sem máscara ou só em parte (#16599).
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

// Trecho só de caracteres de endereço. As fronteiras são conferidas em código,
// sobre janelas de tamanho fixo: custo linear no tamanho do texto (#16599).
const IPV6_RUN = /[0-9A-Fa-f:.]+/g;
// Depois de `\n` literal (JSON escapado), `\u003d` ou `%3D` o caractere anterior
// é letra ou dígito do escape, não do endereço (#16599).
const IPV4_CANDIDATE =
  /(?:(?<![A-Za-z0-9.])|(?<=\\[ntrbf]|\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2}))\d{1,3}(?:\.\d{1,3}){3}(?![A-Za-z0-9]|\.\d)/g;
// Maior texto que um IPv6 ocupa (45), com folga para um rótulo colado.
const IPV6_MAX = 64;
// Rótulo feito só de dígitos hex (`cafe:`), que `isIP` não separa do endereço.
const HEX_LABEL = /^\d*[A-Fa-f][0-9A-Fa-f]*:(?!:)/;
// IPv4 embutido no fim de um IPv6 (`::ffff:192.0.2.5`).
const DOTTED_QUAD = /(?<!\d)\d{1,3}(?:\.\d{1,3}){3}(?!\d)/;
const IPV4_AT_END = /(?<!\d)\d{1,3}(?:\.\d{1,3}){3}$/;

const isLocal = (ip: string): boolean => ip === "::1" || ip === "0.0.0.0" || ip.startsWith("127.");

/** Pure: quantos caracteres do começo de `run` pertencem ao que vem antes dele
 *  (resto de escape ou rótulo); `-1` quando é nome de código (`std::…`). */
function gluedLength(run: string, whole: string, offset: number): number {
  const before = whole.slice(Math.max(0, offset - 2), offset);
  if (before.endsWith("%") && /^[0-9A-Fa-f]{2}/.test(run)) return 2;
  if (before.endsWith("\\") && /^[bf]/.test(run)) return 1;
  if (before === "\\u" && /^[0-9A-Fa-f]{4}/.test(run)) return 4;
  if (run.startsWith(".") || !/[\p{L}\p{N}]$/u.test(before) || /\\[ntr]$/.test(before)) return 0;
  // Colado a uma palavra: o 1º grupo é o fim dela (`src:`, `ip:`).
  const colon = run.indexOf(":");
  if (colon < 0) return -1;
  // `ip:::1a` é rótulo seguido de endereço que começa em `::`.
  return run[colon + 1] !== ":" ? colon + 1 : run[colon + 2] === ":" ? colon + 1 : -1;
}

/** Pure: onde está o IPv6 dentro de `run`, ou `null`. */
function findIpv6(run: string, whole: string, offset: number): { start: number; end: number } | null {
  if (run.indexOf(":") === run.lastIndexOf(":")) return null;
  let start = gluedLength(run, whole, offset);
  if (start < 0) return null;
  // IPv4 completo antes do 1º `:` (`203.0.113.7::d1`): a busca começa depois dos
  // `:`, para o IPv4 sair inteiro na 2ª regra e a troca não colar nele.
  const colon = run.indexOf(":", start);
  if (IPV4_AT_END.test(run.slice(Math.max(start, colon - 16), colon))) {
    start = colon;
    while (run[start] === ":") start++;
  }
  // IPv6 não tem ponto antes do 1º `:` (`fim.2001:…`, `face.2001:…`).
  const dotBefore = run.lastIndexOf(".", run.indexOf(":", start));
  if (dotBefore >= start) start = dotBefore + 1;
  // `:` sozinho no começo é separador (`"ip":2001:…`), não endereço.
  while (run[start] === ":" && (run[start + 1] !== ":" || run[start + 2] === ":")) start++;
  // Pontuação da frase colada no fim ("…::1111. If you") sai; o `::` final fica.
  let end = run.length;
  while (end > start && (run[end - 1] === "." || run[end - 1] === ":")) end--;
  const core = run.slice(start, end);
  const tail = run.slice(end, end + 2);
  const candidates: string[] = [];
  // Letra colada direto (`a::bef|ore`) é código. `_` e pontuação separam.
  const after = run.length;
  if (tail || !/^[\p{L}\p{N}]/u.test(whole.slice(offset + after, offset + after + 2))) {
    if (tail === "::") candidates.push(`${core}::`);
    candidates.push(core);
  }
  // IPv4 embutido vai até o 4º octeto, mesmo com porta ou letra depois.
  const quad = DOTTED_QUAD.exec(core.slice(0, IPV6_MAX));
  if (quad) candidates.push(core.slice(0, quad.index + quad[0].length));
  // Ponto seguido de extensão ou palavra (`…::1.log`): tenta o trecho antes dele.
  // Ponto entre dígitos é de IPv4: cortar ali deixaria octetos de fora.
  for (let dot = core.lastIndexOf(".", IPV6_MAX); dot > 0; dot = core.lastIndexOf(".", dot - 1)) {
    if (!/^\d\.\d$/.test(core.slice(dot - 1, dot + 2))) candidates.push(core.slice(0, dot));
  }
  for (const candidate of candidates) {
    if (candidate.length > IPV6_MAX || !/\d/.test(candidate)) continue;
    if (isIP(candidate) === 6) return { start, end: start + candidate.length };
    const label = HEX_LABEL.exec(candidate)?.[0];
    if (!label) continue;
    const rest = candidate.slice(label.length);
    // Sem `::` nem grupo de 3+ dígitos é MAC ou impressão de chave, não endereço.
    if ((rest.includes("::") || /[0-9A-Fa-f]{3}/.test(rest)) && isIP(rest) === 6) {
      return { start: start + label.length, end: start + candidate.length };
    }
  }
  return null;
}

/** Pure: troca todo IP do texto por `replace(ip)`. */
export function replaceIps(text: string, replace: (ip: string) => string): string {
  const v6 = String(text).replace(IPV6_RUN, (run: string, offset: number, whole: string) => {
    const found = findIpv6(run, whole, offset);
    if (!found) return run;
    const ip = run.slice(found.start, found.end);
    return isLocal(ip) ? run : run.slice(0, found.start) + replace(ip) + run.slice(found.end);
  });
  return v6.replace(IPV4_CANDIDATE, (ip: string, offset: number, whole: string) =>
    isIP(ip) !== 4 || isLocal(ip) || isVersionAt(whole, offset) ? ip : replace(ip),
  );
}
