/**
 * scripts/lib/mensal/monthly-segundo-box.ts (#16290)
 *
 * Segundo box de divulgação da mensal, entre o USE MELHOR e o RADAR. Era só
 * texto solto no draft: o convite a um evento de 15/12 seguiu nos envios
 * depois da data. Com `platform.config.json` → `monthly_segundo_box`
 * (`snippet` do ciclo, `fallback` sem data), o box ganha o tratamento do de
 * produto (#16109): validade no header `expires:` do snippet e troca antes do
 * envio. Puro: sem I/O.
 */
import {
  applyProdutoBoxUtmSource,
  parseProdutoBoxSnippet,
  produtoBoxLinkProblems,
  PRODUTO_BOX_LABEL_LINE,
} from "./monthly-produto-box.ts";

export const SEGUNDO_BOX_CONFIG_KEY = "monthly_segundo_box";
/** Registro em `data/monthly/{ciclo}/_internal/`. */
export const SEGUNDO_BOX_RECORD = "segundo-box.json";

export interface SegundoBoxConfig {
  /** Snippet do ciclo; `null` = box escrito à mão (o passo não insere nada). */
  snippet: string | null;
  /** Substituto sem data, usado quando o snippet vence. */
  fallback: string | null;
  /** Título posto no substituto quando ele é um parágrafo só (senão o parágrafo vira o título). */
  fallbackTitle: string | null;
  utmSource: string | null;
}

export function resolveSegundoBoxConfig(config: unknown): SegundoBoxConfig {
  const entry = ((config as Record<string, unknown> | null)?.[SEGUNDO_BOX_CONFIG_KEY] ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
  return {
    snippet: str(entry.snippet),
    fallback: str(entry.fallback),
    fallbackTitle: str(entry.fallback_title),
    utmSource: str(entry.utm_source),
  };
}

export interface SegundoBox {
  name: string;
  body: string;
  expires: string | null;
  /** 1º link do box, sem query: é o que identifica o box no draft e no HTML. */
  link: string;
}

export function firstBoxLink(body: string): string | null {
  return body.match(/\]\((https?:\/\/[^)\s?#]+)/)?.[1] ?? null;
}

/**
 * `true` se `text` (markdown ou HTML) tem um link igual a `link`, comparando a
 * URL inteira sem query/hash: `.../aula-2` não é `.../aula`.
 */
export function boxHasLink(text: string, link: string): boolean {
  return (text.match(/https?:\/\/[^\s<>"')\]]+/g) ?? []).some((u) => u.split(/[?#]/)[0].replace(/[.,;:!*]+$/, "") === link);
}

/** Lê um snippet como box; `null` = sem link utilizável. Lança em label de outro tipo. */
export function parseSegundoBox(raw: string, name: string, cfg: SegundoBoxConfig): SegundoBox | null {
  const p = parseProdutoBoxSnippet(raw);
  let body = applyProdutoBoxUtmSource(p.body, cfg.utmSource).trim();
  const paragraphs = body.split(/\n\s*\n/).slice(1);
  if (name === cfg.fallback && cfg.fallbackTitle && paragraphs.length === 1) {
    body = [PRODUTO_BOX_LABEL_LINE, cfg.fallbackTitle, paragraphs[0].replace(/^\*\*|\*\*$/g, "")].join("\n\n");
  }
  const link = firstBoxLink(body);
  if (!link || produtoBoxLinkProblems(body).length > 0) return null;
  return { name, body, expires: p.expires, link };
}

const USE_MELHOR_LINE_RE = /^\*{0,2}USE\s+MELHOR/im;
const RADAR_LINE_RE = /^\*{0,2}RADAR\*{0,2}\s*$/m;
const SEPARATOR_RE = /\n---[ \t]*\n/;
const DIVULGACAO_RE = /^\s*\*{0,2}DIVULGA[ÇC][ÃA]O\*{0,2}\s*(\n|$)/i;

function slot(text: string): { start: number; end: number } | null {
  const start = text.search(USE_MELHOR_LINE_RE);
  const end = text.search(RADAR_LINE_RE);
  return start < 0 || end < 0 || end < start ? null : { start, end };
}

/** Texto do box no slot; `null` = sem box; `undefined` = draft sem o slot. */
export function extractSegundoBox(draft: string): string | null | undefined {
  const text = draft.replace(/\r\n/g, "\n");
  const s = slot(text);
  if (!s) return undefined;
  const box = text.slice(s.start, s.end).split(SEPARATOR_RE).find((p, i) => i > 0 && DIVULGACAO_RE.test(p));
  return box ? box.trim() : null;
}

/** Põe `body` no slot, no lugar do box que houver. `null` = draft sem o slot. Preserva CRLF. */
export function putSegundoBox(draft: string, body: string): string | null {
  const crlf = draft.includes("\r\n");
  const text = draft.replace(/\r\n/g, "\n");
  const s = slot(text);
  if (!s) return null;
  const region = text.slice(s.start, s.end);
  const parts = region.split(SEPARATOR_RE);
  const idx = parts.findIndex((p, i) => i > 0 && DIVULGACAO_RE.test(p));
  const boxPart = `\n${body.trim()}\n`;
  if (idx > 0) parts[idx] = boxPart;
  else if (parts.length > 1 && !parts[parts.length - 1].trim()) parts.splice(parts.length - 1, 0, boxPart);
  else parts.splice(0, parts.length, `${region.replace(/\s+$/, "")}\n`, boxPart, "\n");
  const out = text.slice(0, s.start) + parts.join("\n---\n") + text.slice(s.end);
  return crlf ? out.replace(/\n/g, "\r\n") : out;
}
