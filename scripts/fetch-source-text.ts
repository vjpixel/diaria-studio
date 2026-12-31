/**
 * fetch-source-text.ts (#8595)
 *
 * Baixa uma página e grava o TEXTO BRUTO do corpo (sem resumo de LLM) para o
 * fact-checker ler via Read. O WebFetch resume a página e omite detalhes, o que
 * gera falso NOT_FOUND_IN_SOURCE.
 *
 * Uso:
 *   npx tsx scripts/fetch-source-text.ts <url> [--out arquivo.txt]
 *   (sem --out: imprime o texto no stdout)
 *
 * Segurança: a busca passa por `lib/safe-fetch.ts` (só http(s), recusa de
 * endereço interno em cada salto e pelo IP resolvido, redirect máx. 5, corpo
 * com teto). O texto baixado é DADO NÃO CONFIÁVEL.
 *
 * Texto cortado ou prévia de paywall saem com exit 0 e `AVISO:` no stderr (#18146).
 *
 * Exit codes:
 *   0 — texto extraído (e gravado, se --out)
 *   1 — erro de args / URL inválida ou proibida
 *   2 — fonte bloqueada (HTTP 401/403/429/451): tente fonte equivalente
 *   3 — outro erro (HTTP != 2xx, rede, corpo vazio/não textual)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { assessPaywallPreview, type PaywallPreviewResult } from "./lib/diaria/paywall-preview.ts";
import {
  safeFetch,
  readBytesCapped,
  validateUrl,
  isForbiddenHost,
  ForbiddenUrlError,
  RedirectLimitError,
  MAX_HTML_BYTES,
} from "./lib/safe-fetch.ts";
import { replaceTags, stripComments, stripElements, stripTagsQuoted } from "./lib/html-linear.ts";
import { discourseFirstPost } from "./lib/discourse-post.ts";
refuseDryRunEntrypoint(import.meta.url, "fetch-source-text.ts"); // #17821

export { validateUrl, isForbiddenHost };

export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
export const MAX_BODY_BYTES = MAX_HTML_BYTES;
export const MAX_TEXT_CHARS = 2 * 1024 * 1024;
export const MAX_REDIRECTS = 5;
const BLOCKED_STATUSES = new Set([401, 403, 429, 451]);

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
};

function safeCodePoint(n: number): string {
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return "�";
  return String.fromCodePoint(n);
}

/**
 * #9585: o texto de `<ol><li>` não traz o número (o browser desenha) — prefixa
 * "N. " pra os passos sobreviverem ao strip de tags. Pilha por `<ol>`/`</ol>`
 * (só o nível 1 é numerado; sub-listas viram "•", pra não se misturarem aos
 * passos) e respeita `start=` e `value=`.
 */
function numberOrderedLists(html: string): string {
  const counters: number[] = [];
  return replaceTags(html, ["ol", "li"], (m, close, tag, attrs) => {
    if (tag.toLowerCase() === "ol") {
      if (close) counters.pop();
      else {
        const start = attrs.match(/\bstart\s*=\s*["']?(-?\d+)/i);
        counters.push(start ? Number(start[1]) - 1 : 0);
        return counters.length > 1 ? `<br>${m}` : m;
      }
      return m;
    }
    if (close || !counters.length) return m;
    const value = attrs.match(/\bvalue\s*=\s*["']?(-?\d+)/i);
    const n = value ? Number(value[1]) : counters[counters.length - 1] + 1;
    counters[counters.length - 1] = n;
    // Sub-lista: marcador "•" (nunca casa STEP_LINE) pra não virar passo de nível 1.
    return counters.length > 1 ? `${m}• ` : `${m}${n}. `;
  });
}

/** HTML -> texto do corpo: remove script/style/nav/footer/aside/comentários/tags, decodifica entidades, normaliza espaços. */
export function htmlToText(html: string): string {
  let s = stripComments(numberOrderedLists(html), " ");
  s = stripElements(s, ["script", "style", "noscript", "svg", "template", "nav", "footer", "aside", "form"], " ");
  s = s.replace(/\r?\n/g, " ");
  s = s.replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote)\s*>|<br\s*\/?>/gi, "\n");
  s = stripTagsQuoted(s, " ");
  s = s.replace(/&#(\d+);/g, (_, n) => safeCodePoint(Number(n)));
  s = s.replace(/&#x([0-9a-f]+);/gi, (_, n) => safeCodePoint(parseInt(n, 16)));
  s = s.replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
  return s
    .split("\n")
    .map((l) => l.replace(/[ \t ]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export type FetchTextResult =
  | {
      ok: true;
      status: number;
      text: string;
      bytes: number;
      truncated: boolean;
      /** #12537: artigo inteiro ou prévia de paywall (`lib/diaria/paywall-preview.ts`). */
      paywall: PaywallPreviewResult;
    }
  | { ok: false; kind: "blocked" | "error"; status?: number; message: string };

export function blockedMessage(status: number): string {
  return `HTTP ${status}: fonte bloqueada; tente equivalente`;
}

function charsetOf(ct: string): string {
  const m = ct.match(/charset\s*=\s*["']?([\w.-]+)/i);
  return m ? m[1].toLowerCase() : "utf-8";
}

function isTextual(ct: string): boolean {
  return !ct || /^(text\/|application\/(xhtml\+xml|xml|json|ld\+json))|\+xml/i.test(ct);
}

export async function fetchSourceText(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<FetchTextResult> {
  try {
    const res = await safeFetch(
      url,
      {
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
        },
      },
      { fetchImpl, maxRedirects: MAX_REDIRECTS, hopTimeoutMs: 20000 },
    );
    const ct = res.headers.get("content-type") ?? "";
    const early: FetchTextResult | null = BLOCKED_STATUSES.has(res.status)
      ? { ok: false, kind: "blocked", status: res.status, message: blockedMessage(res.status) }
      : !res.ok
        ? { ok: false, kind: "error", status: res.status, message: `HTTP ${res.status}` }
        : !isTextual(ct)
          ? { ok: false, kind: "error", status: res.status, message: `conteúdo não textual (${ct.split(";")[0]})` }
          : null;
    if (early) {
      await res.body?.cancel().catch(() => {});
      return early;
    }
    // #9991: todo caminho que não lê o corpo o cancela (acima); quem passa do
    // teto tem o resto do stream cancelado pela leitura (#16380).
    const read = await readBytesCapped(res, MAX_BODY_BYTES);
    const slice = read.bytes;
    let truncated = read.truncated;
    let body: string;
    try {
      body = new TextDecoder(charsetOf(ct)).decode(slice);
    } catch {
      body = new TextDecoder("utf-8").decode(slice);
    }
    const isMarkup = /html|xml/i.test(ct) || /^\s*</.test(body);
    // #17935: tópico Discourse entrega só o post original.
    let text = isMarkup ? htmlToText(discourseFirstPost(body) ?? body) : body.trim();
    if (text.length > MAX_TEXT_CHARS) {
      text = text.slice(0, MAX_TEXT_CHARS);
      truncated = true;
    }
    if (!text) return { ok: false, kind: "error", status: res.status, message: "corpo vazio" };
    const paywall = assessPaywallPreview(isMarkup ? body : "", text);
    return { ok: true, status: res.status, text, bytes: Buffer.byteLength(text, "utf8"), truncated, paywall };
  } catch (e) {
    if (e instanceof ForbiddenUrlError || e instanceof RedirectLimitError) {
      return { ok: false, kind: "error", message: e.message };
    }
    return { ok: false, kind: "error", message: `erro: ${(e as Error).message}` };
  }
}

/**
 * #18146: avisos de leitura incompleta. Vão no stderr, porque o stdout é o
 * texto (ou o caminho do `--out`), e o exit segue 0.
 */
export function incompleteReadWarnings(r: { truncated: boolean; paywall: PaywallPreviewResult }): string[] {
  const out: string[] = [];
  if (r.truncated) {
    out.push("AVISO: texto CORTADO no teto de leitura; o fim da página não foi lido.");
  }
  if (r.paywall.completeness === "preview") {
    out.push(
      `AVISO: PRÉVIA de paywall (${r.paywall.words} palavras; sinais: ${r.paywall.signals.join(", ")}); ` +
        "o artigo inteiro não foi lido.",
    );
  }
  return out;
}

async function main(): Promise<number | void> {
  const { values, positional } = parseArgs(process.argv.slice(2));
  const url = positional[0];
  if (!url || validateUrl(url)) {
    console.error(`Uso: fetch-source-text.ts <url http(s) pública> [--out arquivo]${url ? ` — ${validateUrl(url)}` : ""}`);
    return 1;
  }
  const r = await fetchSourceText(url);
  if (!r.ok) {
    console.error(`[fetch-source-text] ${r.message} (${url})`);
    return r.kind === "blocked" ? 2 : 3;
  }
  if (values.out) {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, r.text, "utf8");
    console.log(values.out);
  } else {
    console.log(r.text);
  }
  for (const w of incompleteReadWarnings(r)) console.error(`[fetch-source-text] ${w} (${url})`);
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error("[fetch-source-text] ERRO:", e), errorCode: 3 });
}
