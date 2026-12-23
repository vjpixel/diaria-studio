/**
 * lib/consensus-title-resolve.ts (#15913)
 *
 * Passo determinístico ANTES do `scorer-chunk` do consenso do intake
 * (`newsletter-consensus-unscored.json`, #13885): busca o título real das URLs
 * que ainda estão com título placeholder (`title_unresolved`). O `scorer-chunk`
 * não tem WebFetch e o Bash dele é negado em modo headless, então ler a URL
 * lá dentro não é confiável; aqui o fetch é de script.
 *
 * Regras: fail-soft por item (falha vira `{url, reason}` para
 * `newsletter-fetch-failures.json`, nunca título inventado); só http(s); nunca
 * agregador; timeout curto; sem login, sem paywall (401/402/403 = falha
 * registrada, não tentativa de contorno); `fetchImpl` injetável (teste offline).
 */
import { isAggregator } from "./aggregators.ts";
import { realTitle } from "./newsletter-consensus.ts";
import { safeFetch, readTextCapped } from "./safe-fetch.ts"; // #16379, #16380
import { matchElement, tagSegments, MAX_META_CHARS } from "./html-linear.ts"; // #16380

export const TITLE_FETCH_TIMEOUT_MS = 8000;
const MAX_HTML_CHARS = 300_000;
const USER_AGENT = "diar.ia.br/1.0 (+https://diar.ia.br)";
/** Título de página de desafio/bloqueio: não é o título do artigo. */
const CHALLENGE_TITLE = /^(just a moment|attention required|access denied|please wait|verifying|are you a robot|403 forbidden|404|not found|page not found|sign in|log in|login)\b/i;

export type FetchLike = (url: string, init?: {headers?: Record<string, string>; signal?: AbortSignal; redirect?: "follow"}) =>
  Promise<{ok: boolean; status: number; text(): Promise<string>}>;
export type TitleOutcome = {title: string} | {reason: string};

const ENTITIES: Record<string, string> = {amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " "};
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
const clean = (s: string) => decodeEntities(s).replace(/\s+/g, " ").trim().slice(0, MAX_META_CHARS);

/** `og:title` primeiro (sem sufixo de site), `<title>` como fallback. */
export function extractPageTitle(html: string): string | null {
  const head = html.slice(0, MAX_HTML_CHARS);
  for (const { start, gt } of tagSegments(head, /<meta\b/gi)) {
    if (gt === -1) break;
    const tag = head.slice(start, gt + 1);
    if (!/\b(?:property|name)\s*=\s*["']og:title["']/i.test(tag)) continue;
    const content = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const value = clean(content?.[1] ?? content?.[2] ?? "");
    if (value) return value;
  }
  const t = matchElement(head, /<title/gi, /<\/title>/gi);
  const value = t !== null ? clean(t) : "";
  return value || null;
}

export async function fetchPageTitle(url: string, fetchImpl: FetchLike = safeFetch as unknown as FetchLike,
  timeoutMs = TITLE_FETCH_TIMEOUT_MS): Promise<TitleOutcome> {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return {reason: "url_invalida"}; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return {reason: "protocolo_nao_http"};
  if (isAggregator(url)) return {reason: "agregador_nao_lido"};
  try {
    const res = await fetchImpl(url, {headers: {"User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml"},
      signal: AbortSignal.timeout(timeoutMs), redirect: "follow"});
    if (!res.ok) return {reason: [401, 402, 403].includes(res.status) ? `acesso_negado_http_${res.status}` : `http_${res.status}`};
    const title = extractPageTitle(await readTextCapped(res as unknown as Response));
    if (!title) return {reason: "sem_titulo_na_pagina"};
    if (CHALLENGE_TITLE.test(title) || !realTitle(title)) return {reason: "titulo_generico_ou_desafio"};
    return {title};
  } catch (error) {
    return {reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "fetch_falhou"};
  }
}

export interface ResolveResult {
  articles: Array<Record<string, unknown>>;
  resolved: Array<{url: string; title: string}>;
  failures: Array<{url: string; reason: string}>;
}

/**
 * Resolve só os itens com `title_unresolved` ou título não real. Item resolvido
 * ganha `title` e perde `title_unresolved`; item que falha segue intacto.
 */
export async function resolveConsensusTitles(articles: Array<Record<string, unknown>>,
  opts: {fetchImpl?: FetchLike; timeoutMs?: number; concurrency?: number} = {}): Promise<ResolveResult> {
  const out = articles.map((a) => ({...a}));
  const resolved: ResolveResult["resolved"] = [];
  const failures: ResolveResult["failures"] = [];
  const targets = out.filter((a) => typeof a.url === "string" &&
    (a.title_unresolved === true || typeof a.title !== "string" || !realTitle(a.title)));
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const item = targets[cursor++];
      const url = item.url as string;
      const outcome = await fetchPageTitle(url, opts.fetchImpl, opts.timeoutMs);
      if ("title" in outcome) {
        item.title = outcome.title; delete item.title_unresolved; resolved.push({url, title: outcome.title});
      } else failures.push({url, reason: outcome.reason});
    }
  };
  await Promise.allSettled(Array.from({length: Math.max(1, Math.min(opts.concurrency ?? 4, targets.length))}, worker));
  return {articles: out, resolved, failures};
}
