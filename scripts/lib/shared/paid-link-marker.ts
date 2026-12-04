/**
 * paid-link-marker.ts (#12537)
 *
 * Linha literal que marca, para o leitor, que o link de um destaque é pago
 * (regra de paywall por seção). Fonte única da constante: o parser
 * (`destaques-parse.ts`), a medição (`measure-highlights.ts`), o render
 * (`newsletter-render-html.ts`) e a política (`diaria/paywall-section-policy.ts`)
 * importam daqui. Mora em `shared/` porque o parser e o render também são
 * alcançados pela mensal (fronteira do `test/lib-boundary.test.ts`).
 */

/** Linha que marca, para o leitor, que o link do destaque é pago (#12537). */
export const PAID_LINK_MARKER = "Link pago.";

/** true se a linha (sem espaços nas pontas) é a marcação `Link pago.`. */
export function isPaidLinkMarkerLine(line: string): boolean {
  return line.trim() === PAID_LINK_MARKER;
}
