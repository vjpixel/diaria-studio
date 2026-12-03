/**
 * decode-text-entities.ts (#14680)
 *
 * Decodifica entidades HTML (nomeadas, decimais e hex) em texto PLANO vindo de
 * fonte externa (título/snippet da Brave, og:title, output dos researchers) antes
 * de ele entrar no pool da edição. Sem isso, `24&#215;7` (Tecnoblog) e
 * `Google&#x27;s` (Substack) chegaram literais ao RADAR de `02-reviewed.md` na
 * edição 261203.
 *
 * Diferença para `decodeHtmlEntities` (`clean-summary.ts`, passada única): aqui o
 * decode repete até o texto estabilizar (teto de 3 passadas), porque título de
 * busca chega às vezes DUPLAMENTE escapado (`&amp;#215;` → `&#215;` → `×`).
 * Isso só é seguro em texto plano que nunca é reinterpretado como HTML cru: os
 * renders escapam o título antes de montar o HTML. Não usar em campo que vira
 * HTML sem escape.
 */

import { decodeHtmlEntities } from "./clean-summary.ts";

const MAX_PASSES = 3;

/**
 * Entidade HTML: numérica (decimal/hex) ou nomeada. A nomeada só é tratada
 * quando o decoder a conhece, para não mexer em `&algo;` que não é entidade.
 */
const ENTITY_RE = /&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g;

/** Decodifica UMA entidade; nomeada desconhecida volta literal (nunca apaga). */
function decodeOne(entity: string): string {
  const decoded = decodeHtmlEntities(entity);
  if (decoded === "" && !entity.startsWith("&#")) return entity;
  return decoded;
}

/** Decodifica entidades HTML até estabilizar (máx. 3 passadas). */
export function decodeTextEntities(text: string): string {
  if (!text || !text.includes("&")) return text;
  let out = text;
  for (let i = 0; i < MAX_PASSES; i++) {
    const next = out.replace(ENTITY_RE, (m) => decodeOne(m));
    if (next === out) break;
    out = next;
  }
  return out;
}

export interface HtmlEntityLeak {
  /** Linha 1-based no markdown. */
  line: number;
  /** A entidade literal encontrada, ex. `&#215;`. */
  entity: string;
}

/**
 * Acha entidade HTML literal no texto de `02-reviewed.md` (título de link,
 * resumo, corpo). URLs entre parênteses de link markdown ficam de fora: query
 * string com `&amp;` é problema de link, não de texto lido. Entidade nomeada
 * desconhecida do decoder (ex. `&foo;`) não conta.
 */
export function findHtmlEntityLeaks(md: string): HtmlEntityLeak[] {
  const hits: HtmlEntityLeak[] = [];
  const lines = md.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    // Remove o alvo de links markdown `](url)` e URLs nuas antes de procurar.
    const text = lines[i]
      .replace(/\]\([^)]*\)/g, "]")
      .replace(/https?:\/\/\S+/g, "");
    for (const m of text.matchAll(ENTITY_RE)) {
      const entity = m[0];
      const isNamed = !entity.startsWith("&#");
      if (isNamed && decodeHtmlEntities(entity) === "") continue;
      hits.push({ line: i + 1, entity });
    }
  }
  return hits;
}
