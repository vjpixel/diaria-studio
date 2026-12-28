/**
 * scripts/lib/shared/latest-edition-redirect.ts (#14918)
 *
 * `diar.ia.br/edicao`: link FIXO que leva à página da edição mais recente
 * (`/p/{slug}`). Nasceu da integração com a NexTags AI (caso de uso 2 da
 * #14918, opção A de `docs/nextags-ai-integracao.md`): a mensagem pronta do
 * chatbot do Instagram ("edição") aponta sempre para este link e nunca precisa
 * ser atualizada, nem acopla a pipeline diária a um fornecedor que pode ser
 * cancelado em 03/01/2027. Serve também a qualquer outra superfície que
 * precise de "a edição de hoje" num link estável (bio, resposta automática).
 *
 * Miolo PURO, sem I/O, importado pelo Worker do apex (`workers/site/src/index.ts`).
 * A fonte da "mais recente" é o `/feed.xml` que o próprio site já publica
 * (primeiro `<item>`, mais novo primeiro): nenhum KV novo, nenhum passo novo
 * na pipeline. Feed ausente, ilegível ou com link fora de `https://diar.ia.br/p/{slug}`
 * → o redirect cai na home: o link nunca responde 404 nem leva a destino
 * arbitrário vindo do feed.
 *
 * Limite conhecido: o `feed.xml` é asset estático, atualizado pelo regen da home
 * e publicado pelo deploy do site; entre o envio e o fim desse deploy o link
 * ainda aponta para a edição anterior.
 */

import {
  NEXTAGS_CAPTACAO_UTM,
  NEXTAGS_EDICAO_UTM,
  NEXTAGS_KEYWORD_LINKS,
  NEXTAGS_KEYWORD_MEDIUM,
  NEXTAGS_KEYWORD_SOURCES,
  type NextagsKeyword,
  type NextagsKeywordSource,
} from "./utm-registry.ts";

/** Caminho do redirect no apex. */
export const LATEST_EDITION_PATH = "/edicao";

/** Destino quando não há edição legível no feed. */
export const LATEST_EDITION_FALLBACK_URL = "https://diar.ia.br/";

/** Onde o Worker lê o feed (asset estático do próprio site). */
export const LATEST_EDITION_FEED_PATH = "/feed.xml";

/** Origem de cliques contada por `utm_source`; lista FECHADA (a chave do KV nunca vem de valor livre do link). */
export const LATEST_EDITION_CLICK_SOURCES = ["instagram", "whatsapp", "facebook", "threads", "tiktok", "linkedin", "x"] as const;
export type LatestEditionClickSource = (typeof LATEST_EDITION_CLICK_SOURCES)[number];

export const EDITION_LINK_RE = /^https:\/\/diar\.ia\.br\/p\/[A-Za-z0-9-]+$/;

/**
 * Pure: o permalink do primeiro `<item>` do feed RSS, ou `null` se o feed não
 * tem item ou o link foge de `https://diar.ia.br/p/{slug}`. Nunca lança.
 */
export function parseLatestEditionLink(feedXml: string | null | undefined): string | null {
  if (!feedXml) return null;
  const item = /<item>([\s\S]*?)<\/item>/.exec(feedXml);
  if (!item) return null;
  const link = /<link>\s*([^<\s]+)\s*<\/link>/.exec(item[1]);
  if (!link) return null;
  return EDITION_LINK_RE.test(link[1]) ? link[1] : null;
}

/** Pure: o pedido é `/edicao` (com ou sem barra final)? */
export function isLatestEditionPath(pathname: string): boolean {
  return pathname === LATEST_EDITION_PATH || pathname === `${LATEST_EDITION_PATH}/`;
}

/**
 * Pure: destino do 302. Leva os `utm_*` do pedido para a página da edição
 * (o site e o Kit leem a atribuição dali); o resto da query string fica de
 * fora, para o link não virar redirecionador aberto de parâmetros.
 */
export function buildLatestEditionTarget(reqUrl: URL, link: string | null): string {
  const target = new URL(link ?? LATEST_EDITION_FALLBACK_URL);
  for (const [k, v] of reqUrl.searchParams) {
    if (/^utm_[a-z]+$/.test(k) && v) target.searchParams.set(k, v);
  }
  return target.toString();
}

/** Rede do clique, para o contador: uma da lista fechada ou `outro`. */
export function latestEditionClickSource(reqUrl: URL): LatestEditionClickSource | "outro" {
  const s = (reqUrl.searchParams.get("utm_source") ?? "").toLowerCase();
  return (LATEST_EDITION_CLICK_SOURCES as readonly string[]).includes(s) ? (s as LatestEditionClickSource) : "outro";
}

/** Chave do contador diário de cliques (KV `CURSOS_SUBSCRIBERS`, mesmo molde de `counter:video:*`). */
export function latestEditionClickCounterKey(source: string, day: string): string {
  return `counter:edicao:${source}:${day}`;
}

function withUtm(base: URL, utm: { source: string; medium: string; campaign: string }): string {
  base.searchParams.set("utm_source", utm.source);
  base.searchParams.set("utm_medium", utm.medium);
  base.searchParams.set("utm_campaign", utm.campaign);
  return base.toString();
}

/** Link da mensagem pronta "edição" do chatbot: `https://diar.ia.br/edicao?utm_source=instagram&utm_medium=nextags&utm_campaign=edicao-chatbot`. */
export function nextagsEditionLink(origin = "https://diar.ia.br"): string {
  return withUtm(new URL(LATEST_EDITION_PATH, origin), NEXTAGS_EDICAO_UTM);
}

/**
 * #14980: permalink `https://diar.ia.br/p/{slug}` com a UTM da mensagem
 * "edição" do chatbot, para o valor que `scripts/nextags-set-edition.ts` grava
 * no campo de conta da NexTags (opção B). Sem ela, o clique pelo link direto
 * caía fora do emissor `instagram-nextags-edicao-14918`.
 */
export function nextagsEditionPermalink(permalink: string): string {
  return withUtm(new URL(permalink), NEXTAGS_EDICAO_UTM);
}

/** Link de cadastro da DM de captação: a home com a UTM do chatbot (o formulário de sempre grava a origem no Kit). */
export function nextagsCaptureLink(origin = "https://diar.ia.br"): string {
  return withUtm(new URL("/", origin), NEXTAGS_CAPTACAO_UTM);
}

/**
 * #15001: link da DM que a NexTags manda a quem comenta `QUIZ` ou `AULA`, por
 * rede. Ex.: `nextagsKeywordLink("aula", "tiktok")` →
 * `https://diar.ia.br/evento/delegueclaude?utm_source=tiktok&utm_medium=nextags&utm_campaign=aula-delegueclaude`.
 * Rede ou palavra fora da lista lança: um link sem emissor registrado sairia
 * do `/utms` sem aviso.
 */
export function nextagsKeywordLink(keyword: NextagsKeyword, source: NextagsKeywordSource, origin = "https://diar.ia.br"): string {
  const link = NEXTAGS_KEYWORD_LINKS[keyword];
  if (!link) throw new Error(`nextagsKeywordLink: palavra-chave desconhecida: ${String(keyword)}`);
  if (!(NEXTAGS_KEYWORD_SOURCES as readonly string[]).includes(source)) {
    throw new Error(`nextagsKeywordLink: rede desconhecida: ${String(source)}`);
  }
  return withUtm(new URL(link.path, origin), { source, medium: NEXTAGS_KEYWORD_MEDIUM, campaign: link.campaign });
}
