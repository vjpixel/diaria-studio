/**
 * scripts/lib/shared/apoiador-links.ts (#15950)
 *
 * Merge tag dos links de ENTREGA dos e-mails de bônus (Manual de Bolso, convite
 * da Hora Prática). Só o rodapé (`buildApoioPrefFooterHtml`) leva o
 * `apoiador_token` de escrita; o link de conteúdo leva o token de CONTEÚDO
 * (#16024), que só lê.
 *
 * Durante a compatibilidade, o link leva o token de conteúdo quando o assinante
 * o tem e cai no `apoio_token` quando não: um único link visível por
 * destinatário, nunca `?t=` vazio. A condicional `{% if %}` envolve o `<a>`
 * INTEIRO, um `<a>` por ramo, e cada `href` só leva `{{ }}` puro: tag `{% %}`
 * dentro de atributo não tem precedente no repo, e o renderer ou o tracking de
 * link do Kit poderia codificar `{%` e espaços antes do Liquid (review do
 * overnight 261220c). O gate de `retrospectiva.diar.ia.br` resolve os dois (o de
 * conteúdo pela entrada reversa `apoiadorconteudo:` no `ALLOWLIST`, o
 * `apoio_token` pela `apoiotoken:`).
 *
 * Módulo PURO e worker-safe (`lib/shared/`, #2747). Arquivo à parte de
 * `apoiador-token.ts` e `apoio-gate-token.ts` de propósito: não muda a API
 * pública deles.
 */
import { APOIADOR_CONTEUDO_KIT_FIELD } from "./apoiador-token.ts";
import {
  APOIO_GATE_TOKEN_KIT_FIELD,
  APOIO_GATE_HOST,
  APOIO_GATE_TOKEN_MERGE_TAG,
  isApoioGatedPath,
  withApoioGateTokenLinks,
} from "./apoio-gate-token.ts";

/** Merge tag (`{{ }}` puro) do token de CONTEÚDO, só leitura. */
export const APOIADOR_CONTEUDO_MERGE_TAG = `{{ subscriber.${APOIADOR_CONTEUDO_KIT_FIELD} }}`;

/** Abre o ramo do token de conteúdo; vive FORA de qualquer atributo. */
export const CONTEUDO_IF_OPEN = `{% if subscriber.${APOIADOR_CONTEUDO_KIT_FIELD} != blank %}`;
export const CONTEUDO_IF_ELSE = "{% else %}";
export const CONTEUDO_IF_END = "{% endif %}";

const BLOCO_EXISTENTE_RE = new RegExp(
  `${CONTEUDO_IF_OPEN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${CONTEUDO_IF_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
);

/**
 * Reescreve os links do corpo para o gate de apoio (`withApoioGateTokenLinks`)
 * no formato condicional: cada `<a href="...gate...">texto</a>` vira o bloco
 * `{% if %}<a ... {{ conteudo }}>texto</a>{% else %}<a ... {{ apoio_token }}>texto</a>{% endif %}`.
 * Nenhum `href` leva `{% %}`. Idempotente: bloco já gerado passa intacto.
 * Devolve o HTML e quantos links mudaram.
 *
 * @pure
 */
export function withConteudoOuGateLinks(html: string): { html: string; rewritten: number; semToken: number } {
  let rewritten = 0;
  const re = new RegExp(`(${BLOCO_EXISTENTE_RE.source})|(<a\\b[^>]*>[\\s\\S]*?</a\\s*>)`, "gi");
  const out = html.replace(re, (full, bloco: string | undefined, anchor: string | undefined) => {
    if (bloco !== undefined || anchor === undefined) return full;
    const conteudo = withApoioGateTokenLinks(anchor, undefined, APOIADOR_CONTEUDO_MERGE_TAG);
    if (conteudo.rewritten === 0) return full;
    rewritten += conteudo.rewritten;
    const gate = withApoioGateTokenLinks(anchor, undefined, APOIO_GATE_TOKEN_MERGE_TAG).html;
    return CONTEUDO_IF_OPEN + conteudo.html + CONTEUDO_IF_ELSE + gate + CONTEUDO_IF_END;
  });
  return { html: out, rewritten, semToken: countGateHrefsSemToken(out) };
}

/**
 * Quantos `href` do gate de apoio ficam SEM `?t={{ subscriber.* }}` no HTML
 * (#16128): a reescrita só mexe em `<a>...</a>` fechado fora de um bloco
 * condicional já existente, então o botão VML do Outlook
 * (`<v:roundrect href>`), um `<area href>` ou um link dentro de um
 * `{% if subscriber.apoiador_conteudo_token != blank %}` escrito à mão sem
 * token saem intactos, e o leitor cairia no formulário do gate sem aviso.
 * O publicador recusa o `--push` quando isto é > 0.
 *
 * @pure
 */
export function countGateHrefsSemToken(html: string): number {
  const hostRe = APOIO_GATE_HOST.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`href=(["'])(${hostRe}(/[^"'#?]*)?([?#][^"']*)?)\\1`, "gi");
  let n = 0;
  for (const m of html.matchAll(re)) {
    if (!isApoioGatedPath(m[3] ?? "")) continue;
    if (!/[?&;]t=\{\{\s*subscriber\./i.test(m[2])) n++;
  }
  return n;
}
