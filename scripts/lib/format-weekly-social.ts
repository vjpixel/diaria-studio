/**
 * format-weekly-social.ts (#4101, restrito ao Instagram pelo #4483,
 * Facebook de volta pelo #5348, Threads de volta pelo mesmo #5348 —
 * carrossel de imagem, unidade dedicada)
 *
 * Formatação da caption dos carrosséis semanais (os itens mais clicados OU
 * os principais destaques da semana — ver `weekly-instagram-select.ts`).
 *
 * **#4483 removeu LinkedIn/Facebook/Threads/Twitter-X deste arquivo** — a
 * skill `/diaria-retro-semanal` (renomeada de `/diaria-semanal`) passou
 * a publicar exclusivamente no Instagram (o recap semanal do LinkedIn segue
 * coberto por `/diaria-linkedin-semanal`, #4456, fora de escopo aqui). As
 * funções `formatLinkedInWeekly`/`formatFacebookWeekly`/
 * `formatThreadsWeekly`/`formatTwitterWeeklyThread` foram removidas junto.
 *
 * **#5348 (260815, decisão do editor) trouxe `formatFacebookWeekly` de
 * volta** — o carrossel agora publica também no Facebook, mesmo agendamento
 * do Instagram, sem flag/canal separado. Uma 1ª rodada (PR #5360) deixou
 * Threads de fora — na época o publisher deste repo
 * (`workers/linkedin-cron/src/dispatch.ts` `fireThreads`) era TEXT-only,
 * sem NENHUM suporte a imagem. Uma unidade dedicada (mesma issue #5348)
 * implementou o carrossel de imagem no publisher (containers `IMAGE`/
 * `CAROUSEL` + polling de status obrigatório, ver `fireThreadsCarousel`
 * em `dispatch.ts`) e trouxe `formatThreadsWeekly` de volta aqui.
 *
 * **#8056 (260912) trouxe `formatTwitterWeekly` de volta** — MAS diferente
 * de Facebook/Threads (dispatch direto via HTTP em `publish-weekly-social.ts`),
 * o X é sempre agent-mediado neste projeto (mesmo padrão do diário,
 * `prep-twitter-posts.ts` → Buffer MCP, nenhum script chama a API do X/Buffer
 * direto). `formatTwitterWeekly` só formata texto — quem prepara o payload
 * completo (texto + até `TWITTER_WEEKLY_MAX_ITEMS` imagens) pro dispatch via
 * Buffer MCP é `scripts/prep-weekly-twitter.ts`.
 *
 * Pura (texto in, texto out) — nenhuma I/O ou chamada de rede.
 * `publish-weekly-social.ts` consome estas funções antes de despachar.
 *
 * #4537 item 1: o link de arquivo saía cru (`https://diar.ia.br`), sem UTM —
 * resíduo do #4295, que só cobriu os links da pipeline DIÁRIA. UTM montado
 * via `new URL()` + `searchParams` (nunca concatenação), mesmo padrão de
 * `buildFacebookCtaUrl` em `social-cta-lines.ts`, a partir do triplo único em
 * `scripts/lib/shared/utm-registry.ts` (`INSTAGRAM_WEEKLY_ARCHIVE_UTM`).
 * Desde o #10038 a caption do Instagram NÃO emite mais esse link (termina em
 * "link na bio"); o UTM do Instagram fica aposentado no registry, só como
 * referência histórica dos testes de isolamento entre canais.
 *
 * #5348 self-review: `formatFacebookWeekly` usa um triplo UTM PRÓPRIO
 * (`FACEBOOK_WEEKLY_ARCHIVE_UTM`, `source:"facebook"`) — nunca reusa o do
 * Instagram. O link é clicável no CORPO do post do Facebook (o Instagram
 * suprime link no corpo, usa "link na bio"), então o volume de clique real
 * tende a divergir bastante entre os 2 canais; misturar as 2 fontes sob o
 * mesmo `utm_source=instagram` mascararia qual canal está de fato
 * convertendo — mesmo racional que já motivou o #4537 a dar UTM a este link.
 * `formatThreadsWeekly` segue a MESMA disciplina: `THREADS_WEEKLY_ARCHIVE_UTM`
 * PRÓPRIO (`source:"threads"`), nunca reusa o do Instagram/Facebook.
 */

import {
  INSTAGRAM_WEEKLY_ARCHIVE_UTM,
  FACEBOOK_WEEKLY_ARCHIVE_UTM,
  THREADS_WEEKLY_ARCHIVE_UTM,
  TWITTER_WEEKLY_ARCHIVE_UTM,
  LINKEDIN_WEEKLY_ARCHIVE_UTM,
} from "./shared/utm-registry.ts";
// #8056: reusa o MESMO mecanismo de contagem ponderada do X que o diário já
// usa (`prep-twitter-posts.ts`) — a URL conta só `TWITTER_URL_WEIGHT` (23,
// peso do t.co) na hora de aplicar o limite de 280, não o comprimento
// literal. Sem isso, a URL de arquivo com UTM (~90 chars) comeria quase
// metade de um orçamento flat inventado à parte — achado ao vivo #8056
// (sessão 260912): a 1ª versão desta função usava um limite conservador de
// 240 chars contando a URL pelo tamanho literal, e um teste de pior caso
// (4 títulos de 53 chars) já truncava o 4º item — orçamento real
// desnecessariamente apertado.
import { computeTwitterWeightedLength, TWITTER_CHAR_LIMIT, TWITTER_URL_WEIGHT } from "../prep-twitter-posts.ts";

/** Limite de caracteres de caption no Instagram (mesmo valor de publish-instagram.ts). */
export const INSTAGRAM_WEEKLY_CHAR_LIMIT = 2200;

/** Monta a URL do link de arquivo com UTM (#4537) — exportada pra teste, mesmo
 * padrão de `buildFacebookCtaUrl` (`social-cta-lines.ts`).
 *
 * #10038: `formatInstagramWeekly` NÃO emite mais esta URL (a frase "Arquivo
 * completo em {url}" saiu da caption). Mantida só como referência do triplo
 * `instagram-weekly-archive` (aposentado no registry) — os testes de
 * atribuição dos outros canais comparam contra ela pra garantir que nenhum
 * reusa `utm_source=instagram`. */
export function buildInstagramWeeklyArchiveUrl(): string {
  const url = new URL("https://diar.ia.br");
  url.searchParams.set("utm_source", INSTAGRAM_WEEKLY_ARCHIVE_UTM.source);
  url.searchParams.set("utm_medium", INSTAGRAM_WEEKLY_ARCHIVE_UTM.medium);
  url.searchParams.set("utm_campaign", INSTAGRAM_WEEKLY_ARCHIVE_UTM.campaign);
  return url.toString();
}

/** #5348: mesmo padrão de `buildInstagramWeeklyArchiveUrl`, mas com o
 * triplo UTM PRÓPRIO do Facebook (`FACEBOOK_WEEKLY_ARCHIVE_UTM`) — ver nota
 * no cabeçalho do arquivo sobre por que não reusa o do Instagram. */
export function buildFacebookWeeklyArchiveUrl(): string {
  const url = new URL("https://diar.ia.br");
  url.searchParams.set("utm_source", FACEBOOK_WEEKLY_ARCHIVE_UTM.source);
  url.searchParams.set("utm_medium", FACEBOOK_WEEKLY_ARCHIVE_UTM.medium);
  url.searchParams.set("utm_campaign", FACEBOOK_WEEKLY_ARCHIVE_UTM.campaign);
  return url.toString();
}

/** #5348 (unidade Threads): mesmo padrão de `buildInstagramWeeklyArchiveUrl`,
 * mas com o triplo UTM PRÓPRIO do Threads (`THREADS_WEEKLY_ARCHIVE_UTM`) —
 * ver nota no cabeçalho do arquivo sobre por que não reusa o do
 * Instagram/Facebook. */
export function buildThreadsWeeklyArchiveUrl(): string {
  const url = new URL("https://diar.ia.br");
  url.searchParams.set("utm_source", THREADS_WEEKLY_ARCHIVE_UTM.source);
  url.searchParams.set("utm_medium", THREADS_WEEKLY_ARCHIVE_UTM.medium);
  url.searchParams.set("utm_campaign", THREADS_WEEKLY_ARCHIVE_UTM.campaign);
  return url.toString();
}

/** #8056: mesmo padrão de `buildInstagramWeeklyArchiveUrl`, mas com o
 * triplo UTM PRÓPRIO do X/Twitter (`TWITTER_WEEKLY_ARCHIVE_UTM`). */
export function buildTwitterWeeklyArchiveUrl(): string {
  const url = new URL("https://diar.ia.br");
  url.searchParams.set("utm_source", TWITTER_WEEKLY_ARCHIVE_UTM.source);
  url.searchParams.set("utm_medium", TWITTER_WEEKLY_ARCHIVE_UTM.medium);
  url.searchParams.set("utm_campaign", TWITTER_WEEKLY_ARCHIVE_UTM.campaign);
  return url.toString();
}

/** #14846: mesmo padrão de `buildInstagramWeeklyArchiveUrl`, mas com o
 * triplo UTM PRÓPRIO do LinkedIn (`LINKEDIN_WEEKLY_ARCHIVE_UTM`). */
export function buildLinkedInWeeklyArchiveUrl(): string {
  const url = new URL("https://diar.ia.br");
  url.searchParams.set("utm_source", LINKEDIN_WEEKLY_ARCHIVE_UTM.source);
  url.searchParams.set("utm_medium", LINKEDIN_WEEKLY_ARCHIVE_UTM.medium);
  url.searchParams.set("utm_campaign", LINKEDIN_WEEKLY_ARCHIVE_UTM.campaign);
  return url.toString();
}

const FACEBOOK_ARCHIVE_URL = buildFacebookWeeklyArchiveUrl();
const LINKEDIN_ARCHIVE_URL = buildLinkedInWeeklyArchiveUrl();

/** #14846: o post semanal do LinkedIn reusa o texto do Facebook (decisão do
 * #8052), mas o link do arquivo precisa do UTM do LinkedIn — sem isso o
 * clique vindo do LinkedIn é atribuído ao Facebook. Troca TODA ocorrência da
 * URL de arquivo do Facebook pela do LinkedIn e não mexe no resto do texto
 * (intro editada pelo editor incluída). Texto sem a URL do Facebook volta
 * igual. Pura. */
export function toLinkedInWeeklyCaption(fbCaption: string): string {
  return fbCaption.split(FACEBOOK_ARCHIVE_URL).join(LINKEDIN_ARCHIVE_URL);
}
const THREADS_ARCHIVE_URL = buildThreadsWeeklyArchiveUrl();
const TWITTER_ARCHIVE_URL = buildTwitterWeeklyArchiveUrl();

/** Modo do carrossel semanal (#5330) — cada um tem intro própria na caption. */
export type WeeklyInstagramMode = "clicked" | "highlights";

const INTRO_LINES: Record<WeeklyInstagramMode, string> = {
  // #7571: trocado de "Os mais clicados da semana" — decisão do editor,
  // mesmo texto do card de capa em `publish-weekly-social.ts::buildFlatCardTexts`.
  // #13049 item 1 (13/11/2026): sem "na diar.ia.br". A legenda sai por API, que
  // não faz menção, e a marca em texto puro vira link para o site (regra do
  // editor: a marca aponta para o perfil, nunca para o site). O post já sai
  // pela conta da diar.ia.br; a frase fica igual ao título do card de capa.
  clicked: "As notícias de IA mais lidas da semana:",
  highlights: "Confira aqui o resumo dos destaques:",
};

/** Shape mínimo que a formatação precisa — desacoplado do tipo de seleção completo (`InstagramRankedCandidate`). */
export interface InstagramWeeklyItem {
  title: string;
  /** "Por que isso importa" do destaque de origem — "" para itens de RADAR (`InstagramRawCandidate.why`). */
  why?: string;
  /** Corpo do destaque OU descrição de 1 linha de RADAR (`InstagramRawCandidate.body`) — usado como contexto quando `why` está vazio. */
  body?: string;
  /**
   * #11062: resumo escrito pro post semanal (`weekly-summary-writer`).
   * Quando presente, é a linha de contexto, inteira, no lugar do
   * `why`/`body`. Este formatter NÃO valida: o chamador é a fronteira
   * (`publish-weekly-social.ts` só passa resumos aprovados por
   * `lib/weekly-summaries.ts`).
   */
  summary?: string;
}

/**
 * Extrai a linha de contexto de cada item da caption: o `summary` escrito pro
 * post semanal (#11062), inteiro; sem ele (só com --allow-why-fallback no
 * publisher), a 1ª frase do `why` (destaques) ou do `body` (RADAR, sem `why`). "" se não houver nada de contexto
 * (nunca deveria acontecer pro shape real produzido por
 * `weekly-instagram-select.ts`, mas a função é defensiva pra qualquer
 * chamador com `InstagramWeeklyItem` mínimo).
 *
 * SEMPRE a frase inteira — achado ao vivo (#5330, review do editor 260815):
 * um truncamento próprio de 140 chars cortava a frase NO MEIO ("...expõe a
 * falta de"), ilegível. A rede de segurança contra estourar o limite de
 * caption do Instagram é só `truncateAtLimit` no corpo INTEIRO (2200 chars),
 * no fim de `formatInstagramWeekly` — 1ª sentença editorial real neste
 * dataset nunca passou de ~310 chars, então 5 linhas de contexto cabem
 * folgado dentro do limite mesmo sem cap por linha.
 */
function contextLine(item: InstagramWeeklyItem): string {
  if (item.summary?.trim()) return item.summary.trim();
  const source = (item.why || item.body || "").trim();
  if (!source) return "";
  return source.split(/(?<=[.!?])\s/)[0] ?? source;
}

/**
 * Instagram: caption sem links clicáveis (IG não linka no corpo) — títulos
 * numerados, cada um com 1 linha curta de contexto ("por que importa" do
 * destaque, ou a descrição de 1 linha do item de RADAR — #5330, ajuste
 * pós-benchmark de contas do nicho: headline sozinha performa pior que
 * headline + 1 frase de porquê importa) + "link da bio" no fim. Sem
 * nenhuma URL no corpo desde o #10038 (a frase "Arquivo completo em {url}"
 * saiu — texto morto num canal que não linka). Truncado no limite de caption do IG (2200 chars) preservando
 * palavras inteiras, mesmo padrão de `truncateCaption` em
 * publish-instagram.ts.
 *
 * Formato de imagem: carrossel (#4146, decisão do editor 260727) — 1 card
 * 4:5 por item selecionado, na mesma ordem numerada desta caption. Desde o
 * #4483, os itens não correspondem mais 1:1 a dias da semana (podem vir de
 * D1/D2/D3 de qualquer dia, inclusive 2 itens do mesmo dia) — esta função só
 * numera os títulos (`items.length` itens); a montagem do carrossel em si
 * (`image_urls`, 1 por item, resolvida pelo destaque/edição de origem de
 * CADA item) é responsabilidade de `publish-weekly-social.ts`
 * (`resolveWeeklyImageUrls`).
 */
/**
 * `introOverride` (#5905): quando o editor força a seleção manualmente
 * (`--force-urls` em `publish-weekly-social.ts`), a intro padrão do modo
 * `clicked` ("As notícias de IA mais lidas da semana", #7571) vira uma
 * afirmação factualmente incorreta — a ordem não veio mais do ranking de
 * clique. Passa uma intro neutra nesse caso; `undefined` preserva
 * `INTRO_LINES[mode]` (comportamento de sempre).
 */
export function formatInstagramWeekly(
  items: InstagramWeeklyItem[],
  mode: WeeklyInstagramMode = "clicked",
  introOverride?: string,
): string {
  if (items.length === 0) return "";
  const body =
    `${introOverride ?? INTRO_LINES[mode]}\n\n` +
    items
      .map((it, i) => {
        const ctx = contextLine(it);
        return ctx ? `${i + 1}. ${it.title}\n${ctx}` : `${i + 1}. ${it.title}`;
      })
      .join("\n\n") +
    // #10038 (decisão do editor, 261011): a frase "Arquivo completo em {url}"
    // saiu — o Instagram não linka no corpo, então a URL era texto morto.
    // A caption fica sem nenhuma URL; o caminho pro arquivo é o link da bio.
    `\n\nEdição completa de cada matéria no link da bio.`;
  return truncateAtLimit(body, INSTAGRAM_WEEKLY_CHAR_LIMIT);
}

/**
 * Facebook (#5348): MESMO carrossel/itens/ordem do Instagram — a única
 * diferença de formato é a linha final. Facebook aceita link clicável no
 * corpo do post (Instagram não linka), então em vez de "link na bio" a CTA
 * aponta DIRETO pro arquivo — sem precisar da indireção "vá no perfil,
 * procure o link". Sem limite de caption prático (feed post do Facebook
 * aceita ~63.200 chars, muito acima do que este carrossel produz) — nenhum
 * truncamento é aplicado, diferente do Instagram.
 */
export function formatFacebookWeekly(
  items: InstagramWeeklyItem[],
  mode: WeeklyInstagramMode = "clicked",
  introOverride?: string,
): string {
  if (items.length === 0) return "";
  return (
    `${introOverride ?? INTRO_LINES[mode]}\n\n` +
    items
      .map((it, i) => {
        const ctx = contextLine(it);
        return ctx ? `${i + 1}. ${it.title}\n${ctx}` : `${i + 1}. ${it.title}`;
      })
      .join("\n\n") +
    `\n\nEdição completa de cada matéria e arquivo completo: ${FACEBOOK_ARCHIVE_URL}`
  );
}

/** Limite de caracteres de post no Threads (#5348, unidade Threads) — MUITO
 * mais apertado que Instagram (2200) ou Facebook (sem cap prático): a
 * Threads API rejeita texto >500 chars (guard já aplicado no Worker,
 * `fireThreads`/`handleEnqueue` em `workers/linkedin-cron/src`). Por isso
 * `formatThreadsWeekly` abaixo é deliberadamente mais ENXUTA que
 * `formatInstagramWeekly`/`formatFacebookWeekly` — omite a linha de
 * contexto por item (só título numerado) pra caber os 5 itens + intro +
 * link dentro do orçamento apertado. */
export const THREADS_WEEKLY_CHAR_LIMIT = 500;

/**
 * Threads (#5348, unidade Threads): MESMO carrossel/itens/ordem do
 * Instagram/Facebook, mas caption COMPACTA — só título numerado por item,
 * sem a linha de contexto ("por que importa") que Instagram/Facebook têm,
 * porque o orçamento de 500 chars não sobra pra isso com 5 itens (títulos
 * de ~50-70 chars cada já usam boa parte do limite). Link clicável no corpo
 * (Threads renderiza URL como link, igual Facebook) — CTA direta, sem
 * indireção "link na bio". Truncado no limite de caption do Threads (500
 * chars) preservando palavras inteiras, mesmo mecanismo de
 * `formatInstagramWeekly`.
 */
export function formatThreadsWeekly(
  items: InstagramWeeklyItem[],
  mode: WeeklyInstagramMode = "clicked",
  introOverride?: string,
): string {
  if (items.length === 0) return "";
  const body =
    `${introOverride ?? INTRO_LINES[mode]}\n\n` +
    items.map((it, i) => `${i + 1}. ${it.title}`).join("\n") +
    `\n\nArquivo completo: ${THREADS_ARCHIVE_URL}`;
  return truncateAtLimit(body, THREADS_WEEKLY_CHAR_LIMIT);
}

/**
 * #8056: máximo de itens (= imagens) no post semanal do X/Twitter — o X não
 * tem carrossel-swipe (diferente do Instagram); o equivalente nativo é um
 * tweet com até 4 imagens anexadas, exibidas em grade (achado ao vivo,
 * sessão 260912, ver conversa que originou a issue). O carrossel semanal
 * pode ter até `WEEKLY_EXPECTED_ITEMS` (5, ver publish-weekly-social.ts) +
 * capa + CTA — sempre mais que o limite do X, então SEMPRE sobra corte.
 *
 * Critério aplicado (registrado no comentário #8056 da issue, decisão
 * ad-hoc até confirmação do editor): corta capa e CTA, mantém só os itens
 * de NOTÍCIA — os `TWITTER_WEEKLY_MAX_ITEMS` melhor ranqueados, descarta o
 * resto. Racional: capa/CTA são moldura/branding, não conteúdo; num tweet,
 * o que compete por atenção é a notícia em si. O caller (`prep-weekly-
 * twitter.ts`, único consumidor real desta função — `publish-weekly-
 * social.ts` nunca importa nada deste bloco, é só o Instagram/Facebook/
 * Threads) é responsável por truncar a LISTA DE ITENS/IMAGENS pro mesmo
 * tamanho (`items.slice(0, TWITTER_WEEKLY_MAX_ITEMS)` ANTES de passar pra
 * esta função) — `formatTwitterWeekly` só formata o texto dos itens que
 * recebe, nunca decide sozinha quais cortar.
 */
export const TWITTER_WEEKLY_MAX_ITEMS = 4;

/** Limite de caracteres de tweet — mesmo `TWITTER_CHAR_LIMIT` (280) do
 * diário, reexportado aqui por conveniência de import. */
export const TWITTER_WEEKLY_CHAR_LIMIT = TWITTER_CHAR_LIMIT;

/**
 * X/Twitter (#8056): versão COMPACTA do carrossel semanal — só título
 * numerado por item (sem linha de contexto, mesma economia do Threads), MAS
 * limitada a `TWITTER_WEEKLY_MAX_ITEMS` itens (o caller já deve ter cortado
 * `items` antes de chamar esta função — ver docstring de
 * `TWITTER_WEEKLY_MAX_ITEMS`). Link clicável no corpo (X renderiza URL como
 * link, igual Facebook/Threads) — CTA direta, sem indireção "link na bio".
 * Truncado no limite ponderado de tweet do X (280, ver `TWITTER_WEEKLY_CHAR_LIMIT`)
 * preservando palavras inteiras, mesmo mecanismo de `formatThreadsWeekly`.
 */
export function formatTwitterWeekly(
  items: InstagramWeeklyItem[],
  mode: WeeklyInstagramMode = "clicked",
  introOverride?: string,
): string {
  if (items.length === 0) return "";
  // #8056: reserva o orçamento da URL pelo PESO ponderado do X
  // (TWITTER_URL_WEIGHT = 23, não o tamanho literal — ver import acima) e só
  // trunca a lista de itens, nunca a URL. Truncar o corpo INTEIRO de uma vez
  // (como os outros 3 canais fazem) cortaria a URL fora quando os títulos
  // são longos — achado ao vivo #8056 na 1ª versão desta função, que também
  // contava a URL pelo tamanho literal (~90 chars) em vez do peso real (23),
  // desperdiçando ~67 chars de orçamento que na prática o X nunca cobra.
  const urlSuffix = `\n\n${TWITTER_ARCHIVE_URL}`;
  const itemsBody = `${introOverride ?? INTRO_LINES[mode]}\n` + items.map((it, i) => `${i + 1}. ${it.title}`).join("\n");
  // Orçamento pros itens = limite total - peso da URL - os 2 chars literais
  // de "\n\n" que separam itemsBody da URL (esses SÃO contados por inteiro,
  // só a URL em si ganha o peso reduzido).
  const budgetForItems = TWITTER_WEEKLY_CHAR_LIMIT - TWITTER_URL_WEIGHT - 2;
  const truncatedItemsBody = truncateAtLimit(itemsBody, budgetForItems);
  const result = truncatedItemsBody + urlSuffix;
  // Rede de segurança: confirma que o resultado final bate com a MESMA
  // contagem ponderada que o X de fato usa (deveria ser garantido pela
  // aritmética acima, mas nunca confiar em cálculo duplicado sem prova).
  if (computeTwitterWeightedLength(result) > TWITTER_WEEKLY_CHAR_LIMIT) {
    throw new Error(
      `formatTwitterWeekly: resultado com ${computeTwitterWeightedLength(result)} chars ponderados excede ${TWITTER_WEEKLY_CHAR_LIMIT} — bug na aritmética de orçamento, nunca deveria acontecer.`,
    );
  }
  return result;
}

function truncateAtLimit(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const cut = text.lastIndexOf(" ", maxLen - 3);
  const idx = cut > 0 ? cut : maxLen - 3;
  return text.slice(0, idx) + "...";
}
