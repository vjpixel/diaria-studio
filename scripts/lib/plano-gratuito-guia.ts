/**
 * scripts/lib/plano-gratuito-guia.ts (#14538)
 *
 * Conferência completa dos selos "Plano gratuito: sim/não" de um guia do
 * Manual de Bolso: busca o texto de cada fonte oficial citada e roda
 * `guideSeloProblems` com ele, para que o trecho entre aspas tenha de estar,
 * literal, na página. Usado pelo lint (`check-plano-gratuito-selo.ts`) e pelo
 * gate mecânico da publicação (`publish-manual-de-bolso.ts`).
 *
 * Só faz GET em páginas públicas do fabricante; não grava nada.
 */
import { isPlanoGratuitoSourceUrl } from "./plano-gratuito-fontes.ts";
import {
  guideHasTopSelo,
  guideSeloProblems,
  guideSeloSourceUrls,
  planoGratuitoSourceText,
} from "./plano-gratuito-selo.ts";

/** Busca o HTML de uma URL; `null` quando não deu para ler (rede, status ≠ 2xx). */
export type FetchSourceHtml = (url: string) => Promise<string | null>;

const FETCH_TIMEOUT_MS = 20_000;

export const defaultFetchSourceHtml: FetchSourceHtml = async (url) => {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { "user-agent": "Mozilla/5.0 (compatible; diaria-selo-check/1.0)", "accept-language": "en,pt-BR;q=0.8" },
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
};

export interface GuideSeloCheckResult {
  problems: string[];
  /** O guia não diz no topo se roda no plano gratuito (aviso, não erro). */
  semSeloNoTopo: boolean;
}

/**
 * Confere os selos do guia. Com `fetchHtml`, o trecho de cada selo tem de
 * estar na página de um dos links do selo; fonte que não abre deixa o selo
 * sem fonte verificável (recusado). Sem `fetchHtml` (modo offline), só as
 * travas que não dependem da página.
 */
export async function checkGuideSelos(markdown: string, fetchHtml?: FetchSourceHtml): Promise<GuideSeloCheckResult> {
  let sourceTextsByUrl: Map<string, string | null> | undefined;
  if (fetchHtml) {
    sourceTextsByUrl = new Map();
    for (const url of guideSeloSourceUrls(markdown).filter(isPlanoGratuitoSourceUrl)) {
      const html = await fetchHtml(url);
      sourceTextsByUrl.set(url, html === null ? null : planoGratuitoSourceText(html));
    }
  }
  return {
    problems: guideSeloProblems(markdown, isPlanoGratuitoSourceUrl, { sourceTextsByUrl }),
    semSeloNoTopo: !guideHasTopSelo(markdown),
  };
}
