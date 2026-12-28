/**
 * Link "Voltar para a edição" das páginas de resposta da pergunta de frequência
 * (#17333). O link do e-mail já carrega `?ed=AAMMDD`; o Worker do apex troca o
 * fallback da página estática pela `/p/{slug}` daquela data, lida do
 * `/feed.xml` do próprio site. O valor de `ed` nunca entra no HTML: só escolhe
 * um item do feed. Sem item (data desconhecida, edição ainda não publicada no
 * site ou fora das entradas recentes do feed), fica o link para a home.
 * Puro, sem I/O; importado pelo Worker e pelo gerador das páginas.
 */
import { EDITION_LINK_RE } from "./latest-edition-redirect.ts";
import { FREQUENCIA_VOLTAR_UTM } from "./utm-registry.ts";

export const VOLTAR_EDICAO_TEXTO = "Voltar para a edição";
export const VER_EDICOES_TEXTO = "Ver as edições no site";

const START = "<!-- voltar:inicio -->";
const END = "<!-- voltar:fim -->";

/** `editionUrl` vem de `editionLinkFromFeed`; `null` = fallback para a home. */
export function renderVoltarLink(editionUrl: string | null): string {
  const url = new URL(editionUrl ?? "https://diar.ia.br/");
  url.searchParams.set("utm_source", FREQUENCIA_VOLTAR_UTM.source);
  url.searchParams.set("utm_medium", FREQUENCIA_VOLTAR_UTM.medium);
  url.searchParams.set("utm_campaign", FREQUENCIA_VOLTAR_UTM.campaign);
  const href = url.toString().replace(/&/g, "&amp;");
  return `${START}<a href="${href}">${editionUrl ? VOLTAR_EDICAO_TEXTO : VER_EDICOES_TEXTO}</a>${END}`;
}

export function applyVoltarLink(html: string, editionUrl: string): string {
  return html.replace(new RegExp(`${START}[\\s\\S]*?${END}`), () => renderVoltarLink(editionUrl));
}

export function isFrequenciaPagePath(pathname: string): boolean {
  return /^\/frequencia\/(todo-dia|uma-vez-por-semana|os-dois)$/.test(pathname);
}

/**
 * Permalink da edição de `AAMMDD` no feed, ou `null`. A data editorial é o dia
 * UTC do `pubDate` (o feed grava 09:00 UTC).
 */
export function editionLinkFromFeed(feedXml: string, edition: string | null): string | null {
  const m = /^(\d{2})(\d{2})(\d{2})$/.exec(edition ?? "");
  if (!m) return null;
  const day = `20${m[1]}-${m[2]}-${m[3]}`;
  for (const [, item] of feedXml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const pub = new Date(/<pubDate>([^<]*)<\/pubDate>/.exec(item)?.[1] ?? "");
    if (Number.isNaN(pub.getTime()) || pub.toISOString().slice(0, 10) !== day) continue;
    const link = /<link>\s*([^<\s]+)\s*<\/link>/.exec(item)?.[1];
    return link && EDITION_LINK_RE.test(link) ? link : null;
  }
  return null;
}
