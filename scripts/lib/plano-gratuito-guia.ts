/**
 * scripts/lib/plano-gratuito-guia.ts (#14538)
 *
 * Conferência completa dos selos "Plano gratuito: sim/não" de um guia do
 * Manual de Bolso: busca o texto de cada fonte oficial citada e roda
 * `guideSeloProblems` com ele, para que o trecho entre aspas tenha de estar,
 * literal, na página. Usado pelo lint (`check-plano-gratuito-selo.ts`) e pelo
 * gate mecânico da publicação (`publish-manual-de-bolso.ts`).
 *
 * Só faz GET em páginas públicas do fabricante; não grava nada. Link que não
 * é oficial nunca é buscado (o lint já o recusa).
 */
import { isPlanoGratuitoSourceUrl } from "./plano-gratuito-fontes.ts";
import {
  guideHasTopSelo,
  guideSeloProblems,
  guideSeloSourceUrls,
  planoGratuitoSourceText,
  type GuideSourceText,
} from "./plano-gratuito-selo.ts";
import { readTextCapped, safeFetch } from "./safe-fetch.ts";

/** Resultado do GET de uma fonte: o HTML, ou o motivo de não ter aberto (status HTTP, timeout, erro de rede). */
export type FetchSourceResult = { html: string } | { erro: string };
export type FetchSourceHtml = (url: string) => Promise<FetchSourceResult>;

const FETCH_TIMEOUT_MS = 20_000;

export const defaultFetchSourceHtml: FetchSourceHtml = async (url) => {
  try {
    const res = await safeFetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { "user-agent": "Mozilla/5.0 (compatible; diaria-selo-check/1.0)", "accept-language": "en,pt-BR;q=0.8" },
    });
    if (!res.ok) return { erro: `HTTP ${res.status}` };
    return { html: await readTextCapped(res) };
  } catch (e) {
    const err = e as Error;
    if (err.name === "TimeoutError" || err.name === "AbortError") return { erro: `timeout de ${FETCH_TIMEOUT_MS / 1000}s` };
    return { erro: err.message || String(e) };
  }
};

export interface GuideSeloCheckResult {
  problems: string[];
  /** O guia não diz no topo se roda no plano gratuito (aviso, não erro). */
  semSeloNoTopo: boolean;
  /**
   * O trecho de cada selo foi conferido contra a página da fonte? `false` no
   * modo `"offline"`: o chamador tem de avisar, nunca tratar como conferido.
   */
  verificadoNaFonte: boolean;
}

/**
 * Confere os selos do guia. Com `fetchHtml`, o trecho de cada selo tem de
 * estar na página de um dos links do selo; fonte que não abre gera recusa com
 * a URL e o motivo. `"offline"` pula só a conferência contra a página, e o
 * resultado diz isso em `verificadoNaFonte`.
 */
export async function checkGuideSelos(markdown: string, fetchHtml: FetchSourceHtml | "offline"): Promise<GuideSeloCheckResult> {
  let sourceTextsByUrl: Map<string, GuideSourceText> | undefined;
  if (fetchHtml !== "offline") {
    sourceTextsByUrl = new Map();
    for (const url of guideSeloSourceUrls(markdown).filter(isPlanoGratuitoSourceUrl)) {
      const r = await fetchHtml(url);
      sourceTextsByUrl.set(url, "html" in r ? { texto: planoGratuitoSourceText(r.html) } : { erro: r.erro });
    }
  }
  return {
    problems: guideSeloProblems(markdown, isPlanoGratuitoSourceUrl, { sourceTextsByUrl }),
    semSeloNoTopo: !guideHasTopSelo(markdown),
    verificadoNaFonte: fetchHtml !== "offline",
  };
}
