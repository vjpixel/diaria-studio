/**
 * site-home-page.ts (#6375)
 *
 * Miolo puro do gerador da home (`/`) — porta a estrutura visual de
 * `V1Landing` (repo `diaria-design`, `v1-daily.jsx`, "Direção A · Edição
 * diária", já escolhida — ver corpo da issue #6375) de React/JSX pra HTML
 * estático servido por `workers/site/public/index.html`.
 *
 * ## Fonte de dado real (V1Feature + V1Archive)
 *
 * A issue pede que o destaque do dia e as edições anteriores usem a MESMA
 * fonte de dado real que já popula `/p/{slug}` — mas em vez de reler
 * `data/beehiiv-cache/posts/*.json` diretamente (que exige `data/` presente,
 * ausente em clone fresco/worktree isolado, ver CLAUDE.md item 2b), este
 * módulo lê o OUTPUT já commitado de `gen-archive-pages.ts`:
 * `workers/site/public/sitemap.xml` (ordem mais-recente-primeiro, mesma
 * ordenação de `selectPublishedPosts`/`sitemapEntriesForPosts` em
 * `site-archive-pages.ts`) + `workers/site/public/p/{slug}/index.html`
 * (título e description já resolvidos por `buildArchivePageHtml`). É a
 * MESMA edição confirmada mais recente e as mesmas anteriores que o acervo
 * público já serve — nunca mock — só a leitura é indireta (via artefato já
 * gerado, sempre presente no repo, em vez do cache bruto). Reduz o
 * acoplamento: quando `gen-archive-pages.ts` rodar de novo (cache
 * atualizado), basta rerodar `gen-home-page.ts` em seguida — mesma
 * disciplina "idempotente, regenera do zero" do gerador do acervo.
 */

import { stripHtmlBasic } from "./strip-html.ts";
import { escHtml } from "./html-escape.ts";
import { parseSitemap, type SitemapEntry } from "./sitemap-parse.ts";
import { HUB_META } from "./shared/hub-meta.ts";
import { COLORS } from "./shared/design-tokens.ts";
import { WORDMARK_DISPLAY_SEGMENTS } from "./shared/brand-wordmark.ts";
import { GEO_AUTHOR } from "./shared/geo-faq.ts";
import { renderAnalyticsHead, pushSignupConversionEventJs } from "./shared/seo-meta.ts"; // #6977: container GTM/GA4 — apex era o único host servido por Worker nosso sem instrumentação; #7358: evento de conversão no sucesso do cadastro
import { fbCookieValueFromDocumentCookieJs } from "./shared/meta-fbc-bootstrap.ts"; // #8978: fbc/fbp no corpo do POST cross-origin (achado 1 do fleet review, #8983)
import { renderSiteSocialIcons } from "./shared/site-social.ts"; // #13321: ícones das redes no rodapé
import { brtDayKey } from "./shared/brt.ts"; // #14055: fonte única do dia civil BRT (o BRT_TIMEZONE duplicado daqui saiu)
import { DIARIA_YOUTUBE_SUBSCRIBE_URL } from "./canonical-urls.ts"; // #13323
import { SITE_VIDEOS_UTM, HOME_QUIZ_UTM, QUIZ_NIVEL_IA_PATH } from "./shared/utm-registry.ts"; // #13323; #15179: bloco do quiz
import { renderSiteNav, renderSiteFooterLinks } from "./shared/site-nav.ts"; // #8497: menu global + rodapé alinhado — a home consome os MESMOS helpers que as demais páginas, em vez do markup próprio que só ela tinha

/**
 * Converte um hex `#RRGGBB` do DS pra `rgba(r,g,b,alpha)` — usado só pra
 * derivar `--ink-soft`/`--ink-faint` de `COLORS.ink` (o DS não declara essas
 * duas variantes de opacidade como tokens de 1ª classe, ver docstring de
 * `design-tokens.ts`: "ink-soft/ink-faint → ink; não há cinzas na
 * paleta" — mas o CSS estático da home precisa de uma cor de texto
 * secundário/terciário mais fraca sobre `--paper`, então este módulo deriva
 * localmente).
 *
 * Fonte da #6986: até aqui os dois eram literais `rgba(23,17,15,…)` escritos
 * à mão, com os canais G/B TROCADOS em relação ao `--ink` real
 * (`#171411` = `rgb(23,20,17)`) — outra cor, não o mesmo tom com opacidade.
 * Derivar programaticamente do MESMO hex garante que nunca mais diverge.
 */
function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

/** `--ink-soft`/`--ink-faint` — sempre derivados de `COLORS.ink`, nunca hardcoded (#6986). */
const INK_SOFT = hexToRgba(COLORS.ink, 0.72);
const INK_FAINT = hexToRgba(COLORS.ink, 0.5);

/**
 * Cores semânticas (erro, acento de hover/foco) — item "decidir onde ficam"
 * da #6986. DECISÃO: mantidas LOCAIS a este módulo, **não** promovidas a
 * `design-tokens.ts`.
 *
 * Motivo: `design-tokens.ts` se declara "espelho fiel" do repo
 * `diaria-design` (a fonte da verdade da marca, ver a docstring do módulo) —
 * acrescentar tokens aqui que não existem lá faria esse espelho divergir
 * silenciosamente, na direção errada (o mirror lidera, nunca segue). Se/quando
 * a #6981 tocar as ~10 superfícies de formulário que vão precisar de
 * erro/sucesso, a promoção correta nasce no repo `diaria-design` primeiro
 * (PR lá + re-mirror pra cá), não direto neste módulo. Este comentário É o
 * registro que a issue #6986 pedia — a pior saída era o valor mágico sem
 * justificativa, que era o estado antes desta mudança.
 *
 * `TEAL_DEEP` não é "sucesso" formal — é a variante escurecida do brand teal
 * (`COLORS.brand`, `#00A0A0`) usada em contexto de TEXTO/hover/foco sobre
 * `--paper` (o teal cheio já é usado em fundos de botão/ícone via
 * `var(--teal)`; como cor de texto direto sobre papel claro ele fica
 * ofuscado — daí o tom mais escuro só pra esse uso). `ERROR_*` é o único par
 * erro claro/escuro do repo hoje, introduzido pela #6976 sem registro.
 */
const TEAL_DEEP = "#007a7a";
const ERROR_LIGHT = "#b3261e";
const ERROR_DARK = "#ffb3a8";

/**
 * Raio de canto dos "cards" da home (#7011, achado 3 do editor numa revisão
 * ao vivo). Antes desta constante, cada caixa da página usava um valor
 * DIFERENTE sem nenhuma decisão registrada: `.feature-media img` tinha 6px
 * "solto"; `.special-card`, `.archive-card` (que ganha capa nesta mesma PR,
 * ver `archiveCards` em `buildIndexHtml`) e `.faq-item` não tinham raio
 * nenhum (cantos retos). A
 * home inteira só usava, além disso, 999px em pílulas (botões/tags — 5
 * ocorrências). Uma constante única elimina esse terceiro valor arbitrário e
 * dá o mesmo raio a toda caixa de conteúdo.
 *
 * LOCAL a este módulo, não token de `design-tokens.ts` — mesmo motivo do
 * `TEAL_DEEP`/`ERROR_*` acima: o DS espelhado do repo `diaria-design` não
 * declara raio nenhum (`grep -nE "radius" design-tokens.ts` vazio), então
 * promover um valor aqui faria o mirror divergir na direção errada (ele
 * lidera, nunca segue). Se/quando `diaria-design` declarar um token de raio,
 * a promoção nasce lá primeiro, não direto neste módulo.
 *
 * 8px — o raio dominante da home Beehiiv (`diaria.beehiiv.com`, referência
 * visual já usada nas #6978/#6986/#6995/#7011), medida em 185 ocorrências
 * contra o único uso solto de 6px que existia aqui antes desta mudança.
 *
 * Aplicada a `.special-card` e `.faq-item` mesmo onde a caixa não tem
 * borda/fundo fechado hoje (`.faq-item` só tem `border-top` — o raio não
 * produz efeito visual sozinho ali) — decisão deliberada de consistência
 * antecipada: se uma borda/fundo completo entrar depois nesses seletores, o
 * raio já está certo, em vez de mais um ponto pra lembrar de sincronizar.
 */
const CARD_RADIUS = "8px";

/**
 * Nº máximo de cards de "Edições anteriores" renderizados no HTML estático
 * da home (#7022 item 3). A Beehiiv mostra 6 + botão "Carregar mais"; nossa
 * renderizava 9 de uma vez — com as capas 2:1 do #7011 isso virou 9 imagens
 * no primeiro paint, boa parte do porquê de `scrollHeight` bater 4005 contra
 * 3070 da Beehiiv (medido na issue).
 *
 * DECISÃO (a issue pedia pra registrar o porquê, não só aplicar): a home é
 * **estática, gerada em build** (`gen-home-page.ts`) — não existe backend
 * pra paginar um "carregar mais" real. Duas saídas possíveis:
 *   (a) renderizar os 9 no HTML e revelar os últimos 3 via CSS/JS no clique
 *       — sem round-trip de rede, mas o documento continua carregando as
 *       9 imagens (só esconde visualmente; não resolve o `scrollHeight`
 *       nem o custo de paint que motivou o item);
 *   (b) limitar a render a 6 e mandar o resto pro acervo completo
 *       (`arquivo.diar.ia.br`, já existe, já é exatamente essa página).
 * Escolhida (b): a saída (a) duplicaria as MESMAS 9 edições em 2 lugares
 * (`arquivo.diar.ia.br` E a home, sem necessidade); (b) usa a superfície
 * que já existe pra esse fim, e resolve de fato o custo de paint/altura que
 * o item aponta — (a) só esconderia o sintoma no visual, mantendo o HTML
 * pesado. O link "Ver arquivo completo →" na régua da seção (item 4) já é
 * o caminho pra quem quer mais.
 *
 * `buildIndexHtml` corta em `ARCHIVE_CARD_LIMIT` DEFENSIVAMENTE (não confia
 * só em `gen-home-page.ts` já passar 6 entradas) — mesmo espírito do filtro
 * de `feature` duplicada na `archive` logo abaixo: a invariante fica
 * correta independente do que um caller futuro passar.
 */
// Exportado (#6454) — reusado por `publish-edition-site-page.ts` pra
// regenerar a home com o MESMO limite que `gen-home-page.ts` usa por
// padrão, sem duplicar o número 6 numa 3ª constante.
export const ARCHIVE_CARD_LIMIT = 6;

export interface HomeFeedEntry {
  slug: string;
  title: string;
  /** "Linha fina" exibida abaixo do título (`feature-dek`/`archive-dek`) —
   *  SÓ D2 | D3, nunca o D1 (#7921; `extractPageDek`, não `extractPageMeta`
   *  — essa carrega o D1 também, de propósito, mas só pra `<meta
   *  name="description">` de SEO). `""` quando a edição não tem D2/D3. */
  description: string;
  /** #13324: títulos do D2 e do D3 (nessa ordem), de `<meta name="dek-item">`
   *  (`extractPageDekItems`). Não vazio = a linha fina sai em bullets; vazio
   *  ou ausente (página antiga, sem a meta) = cai no `<p>` com
   *  `description`. Opcional pelo mesmo motivo de `readingMinutes`. */
  deks?: string[];
  url: string;
  date: string | null;
  /** Src do primeiro `<img class="hero">` da página da edição — capa do D1
   *  (#6978 item 1). `null` quando a página não tem `img.hero`, o parse
   *  falha, ou o `src` vem vazio — a home nunca quebra por capa ausente,
   *  degrada pra layout só-texto (ver `extractHeroImage`).
   *
   *  #7657: já vem reescrito pra `/img/{key}` (mesma origem) quando a capa é
   *  do KV do É IA? — ver `sameOriginImageUrl`. Src de outro host passa
   *  intacto e continua absoluto. */
  image: string | null;
  /** Tempo de leitura estimado em minutos, arredondado (#7022 item 2).
   *  `null`/ausente quando o HTML não rende nenhuma palavra — o card
   *  omite o "N min de leitura" em vez de quebrar (ver
   *  `estimateReadingMinutes`). Opcional: fixtures de teste que constroem
   *  `HomeFeedEntry` à mão (fora de `buildHomeFeed`) não precisam setar. */
  readingMinutes?: number | null;
}

/** Opções de `buildHomeFeed` (#7686). */
export interface BuildHomeFeedOptions {
  /**
   * Dia civil BRT (`YYYY-MM-DD`) usado como corte de "já publicada".
   * Só testes passam — produção deixa `buildHomeFeed` ler o relógio, pra
   * que o comportamento no ar dependa da hora real e não de um argumento
   * que algum caller possa esquecer de atualizar. Única exceção fora de
   * teste: `check-seed-html-sync.ts` (#12319), que compara base e head com
   * o relógio de ONTEM e nunca gera a home publicada.
   */
  todayBrt?: string;
  /**
   * `true` pula a extração da capa (`extractHeroImage`) e o warn "sem
   * `<img class=\"hero\">`" que vem com ela — `image` sai sempre `null`.
   *
   * Existe pro índice do acervo (#8353 item 2, `site-archive-index.ts`),
   * que consome o feed INTEIRO (~270 entradas) e renderiza uma lista
   * textual sem capa: sem esta opção, gerar o índice cuspiria ~195 warns
   * (a maioria das páginas do acervo importado não tem `img.hero`) que não
   * são sintoma de nada ali, treinando a ignorar o warn real da HOME — onde
   * capa ausente de fato muda o layout do card.
   *
   * Default (`undefined`/`false`) preserva o comportamento da home byte a
   * byte: extrai a capa e avisa quando falta.
   */
  omitImages?: boolean;
}

/**
 * Extrai o slug de uma URL canônica `https://diar.ia.br/p/{slug}` — `null`
 * se não casar o shape. `sitemap.xml` nunca carrega query string/fragment em
 * produção, mas parseia via `URL` (não regex sobre a string crua) pra ser
 * correto mesmo assim — achado do fleet review desta PR (#6375): o teste
 * original assumia (errado) que a regex ingênua já suportava isso.
 */
export function slugFromCanonicalUrl(url: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url;
  }
  const m = pathname.match(/\/p\/([^/]+)\/?$/);
  return m ? m[1] : null;
}

/**
 * Lê `<title>` e `<meta name="description">` do HTML de uma página de
 * edição já gerada (`buildArchivePageHtml` sempre os injeta — ver
 * `site-archive-pages.ts`). Decodifica entidades (o HTML fonte usa
 * `escHtml`, que escapa `&<>"'`) pra devolver texto plano reutilizável em
 * outro contexto HTML (o template deste módulo escapa de novo na saída).
 */
export function extractPageMeta(html: string): { title: string; description: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const descMatch = html.match(/<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i);
  return {
    title: titleMatch ? stripHtmlBasic(titleMatch[1]) : "",
    description: descMatch ? stripHtmlBasic(descMatch[1]) : "",
  };
}

/**
 * Lê `<meta name="dek">` (#7921) — a "linha fina" SÓ D2 | D3, sem o D1, que
 * `buildArchivePageHtml` injeta separado de `<meta name="description">`
 * (essa carrega D1 + D2|D3 de propósito, #6281 — SEO, alinhada ao
 * `<title>`). A home usava a description por engano e herdava o D1
 * duplicado — o `<h2>`/`<h3>` do card já mostra o D1 logo acima da linha
 * fina. `""` quando a tag não existe (edição sem D2/D3, ou HTML pré-#7921
 * ainda não regenerado) — mesma degradação de `extractPageMeta`.
 */
/**
 * Data editorial (`YYYY-MM-DD`) embutida na PRÓPRIA página de edição —
 * `<meta property="article:published_time">` (#8352) ou, em segunda
 * instância, `datePublished` do JSON-LD (#8336). Ambos são escritos por
 * `buildArchivePageHtml` a partir de `publishDateToIso(post)` — a MESMA
 * resolução que grava o `<lastmod>` do sitemap — então refletem a data
 * editorial da edição, não a data de geração do arquivo.
 *
 * #8360: consumida por `buildHomeFeed` quando a entrada do sitemap chega SEM
 * `<lastmod>` (publicação via backend Kit, #7437) — a home não pode depender
 * da posição do documento pra eleger o hero, e a página é a fonte de data
 * que sobra nesse caminho. Devolve `null` quando a página não traz data
 * (páginas Kit atuais não trazem) — quem chama degrada.
 */
export function extractPageDate(html: string): string | null {
  // Atributo `property` ou `name`, em qualquer ordem — casa a TAG inteira
  // primeiro e extrai o `content` dela depois.
  const metaTag = html.match(/<meta\s+[^>]*article:published_time[^>]*>/i)?.[0];
  const metaDate = metaTag?.match(/content\s*=\s*["']([^"']*)["']/i)?.[1];
  const jsonLdDate = html.match(/datePublished["']?\s*:\s*["']([^"']+)["']/i)?.[1];
  for (const raw of [metaDate, jsonLdDate]) {
    if (!raw) continue;
    // Recorta o prefixo de data de um ISO completo (`2026-09-18T06:00:00Z`)
    // e valida a FAIXA — "2026-99-99" viraria `NaN` no `Date.parse` de quem
    // ordena e degradaria silenciosamente a comparação.
    const iso = raw.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
    if (iso && !Number.isNaN(Date.parse(`${iso}T00:00:00Z`))) return iso;
  }
  return null;
}

export function extractPageDek(html: string): string {
  const dekMatch = html.match(/<meta\s+name=["']dek["']\s+content=["']([^"']*)["']/i);
  return dekMatch ? stripHtmlBasic(dekMatch[1]) : "";
}

/**
 * Nome da meta lida por `extractPageDekItems`. Literal aqui (não importado de
 * `site-destaque-anchors.ts`, que grava a meta como `DEK_ITEM_META_NAME`):
 * este módulo entra no bundle de Workers, e o import puxaria
 * `edition-page-cta.ts` junto. A igualdade dos dois é travada em
 * `test/site-home-dek-bullets-13324.test.ts`.
 */
export const HOME_DEK_ITEM_META_NAME = "dek-item";

/**
 * #13324: `<meta name="dek-item">` da página, na ordem (D2, D3) — a forma
 * estruturada da linha fina, gravada por `buildArchivePageHtml` e pelo
 * backfill (`backfillDekItems`, `site-destaque-anchors.ts`). Nunca separa a
 * `<meta name="dek">` por `|`: um título pode conter `|`. Lista vazia quando
 * a página não tem a meta (página antiga, edição só com D1).
 */
export function extractPageDekItems(html: string): string[] {
  const re = new RegExp(`<meta\\s+name=["']${HOME_DEK_ITEM_META_NAME}["']\\s+content="([^"]*)"`, "gi");
  const items: string[] = [];
  for (const m of html.matchAll(re)) {
    const text = stripHtmlBasic(m[1]);
    if (text) items.push(text);
  }
  return items;
}

/**
 * Extrai o `src` do PRIMEIRO `<img class="hero">` do HTML de uma página de
 * edição já gerada (#6978 item 1) — é a capa do D1 (ver docstring de
 * `buildArchivePageHtml`/`site-archive-pages.ts`: o post sempre renderiza um
 * `img.hero` por destaque, na ordem D1→D2→D3, então o primeiro é sempre o
 * D1). Não há `og:image` nessas páginas, então `img.hero` é o único seletor
 * disponível.
 *
 * Nunca lança: sem `img.hero` no HTML, ou com `src` vazio, devolve `null` —
 * mesmo espírito de degradação de `extractPageMeta` (título vazio → `""`),
 * só que aqui o `null` NUNCA pula a entrada do feed (diferente de título
 * vazio) — `buildHomeFeed` só loga e segue, porque a home não pode quebrar
 * por causa de uma capa ausente.
 */
export function extractHeroImage(html: string): string | null {
  // #12080: na página web o hero do D1 com vídeo vira o player
  // (`hero-video-embed`, sem `<img>`); o 1º `<img class="hero">` que sobra é
  // o do D2. A capa do D1 é o `og:image` (#10924).
  if (/\bclass=["']hero-video-embed["']/i.test(html)) {
    const og = html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i)?.[1];
    if (og) return sameOriginImageUrl(og);
  }
  const imgTags = html.match(/<img\b[^>]*>/gi) ?? [];
  for (const tag of imgTags) {
    if (!/\bclass=["']hero["']/i.test(tag)) continue;
    const srcMatch = tag.match(/\bsrc=["']([^"']+)["']/i);
    if (!srcMatch || !srcMatch[1]) continue;
    // #10924: desde o #10784 o hero do D1 é a cópia com o convite/play do
    // vídeo, dentro de `<a class="hero-video">` — feita só para o e-mail. A
    // capa original vem no `og:image` da página (`thumbnail_url`, #10924);
    // sem ele, segue o hero (comportamento anterior).
    if (isVideoHeroTag(html, tag)) {
      const og = html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i)?.[1];
      if (og) return sameOriginImageUrl(og);
    }
    return sameOriginImageUrl(srcMatch[1]);
  }
  return null;
}

/** #10924: a tag `<img>` é o filho direto de um `<a class="hero-video">` (#10784). */
function isVideoHeroTag(html: string, imgTag: string): boolean {
  const i = html.indexOf(imgTag);
  if (i < 0) return false;
  return /<a\b[^>]*\bclass=["']hero-video["'][^>]*>\s*$/i.test(html.slice(Math.max(0, i - 600), i));
}

/**
 * #7657: reescreve `https://eia.diar.ia.br/img/{key}` → `/img/{key}`.
 *
 * O `src` que `extractHeroImage` acha vem do corpo da edição, que aponta pro
 * host de marca do "É IA?" — host DIFERENTE do documento da home. Um
 * bloqueador de conteúdo no navegador do leitor que corte esse subdomínio
 * derruba as 7 capas da home de uma vez, e a falha é 100% client-side: não
 * gera log nosso, não dá pra medir quantos leitores veem a home quebrada
 * (reproduzido ao vivo no Chrome do editor em 08/09/2026 — requisições
 * morrendo em 4-10 ms com `transferSize: 0`, enquanto o analytics da zona
 * registrava ZERO 403 em `/img/` no mesmo período).
 *
 * `workers/site` passou a servir os MESMOS bytes em `/img/{key}` (ver
 * `scripts/lib/shared/kv-image.ts`), então a home referencia a própria
 * origem e não há hostname de terceiro pra um filtro cortar.
 *
 * URL RELATIVA de propósito, não `https://diar.ia.br/img/...`: o mesmo HTML
 * é servido pelo apex e pelo `*.workers.dev` do Worker, e uma URL absoluta
 * mandaria o preview cross-host de volta pro apex — anulando o mesmo-origem
 * justamente onde ele é testado.
 *
 * Só toca `/img/` do host do É IA?. Qualquer outro src (`media.beehiiv.com`
 * nas edições antigas, `poll.diaria.workers.dev` nas legadas) passa intacto:
 * este Worker não sabe servir aqueles bytes, reescrever daria imagem morta.
 *
 * Aceita esquema explícito (`https:`/`http:`) e protocol-relative (`//host/…`,
 * achado do review): as três formas são URL válida pro mesmo host, e deixar a
 * terceira de fora significaria reproduzir o bug do #7657 em silêncio caso a
 * pipeline passasse a gravá-la. Porta explícita NÃO é aceita — o host de
 * produção nunca a usa, e casá-la exigiria decidir o que fazer com uma porta
 * que este Worker não escuta.
 */
export function sameOriginImageUrl(src: string): string {
  const match = src.match(/^(?:https?:)?\/\/eia\.diar\.ia\.br(\/img\/[^?#]*(?:[?#].*)?)$/i);
  return match ? match[1] : src;
}

/**
 * #7657 (achado do review): sinal de build pra drift no formato da URL de
 * capa.
 *
 * `sameOriginImageUrl` devolve o src intacto quando não casa — correto pros
 * hosts que este Worker de fato não serve, mas o MESMO silêncio cobriria
 * "isto deveria ter sido reescrito e o padrão mudou" (porta explícita,
 * subdomínio novo, path prefixado). Nesse caso a home voltaria a apontar
 * cross-host e reabriria o #7657 sem nenhum sinal — só detectável pela mesma
 * medição manual e cara que originou a issue.
 *
 * O gerador da home roda localmente, não em runtime do Worker, então um
 * `console.warn` aqui é grátis e aparece no terminal de quem regenerar.
 */
function warnIfEiaHostNotRewritten(slug: string, src: string): void {
  if (src.includes("eia.diar.ia.br")) {
    console.warn(
      `site-home-page: capa de "${slug}" continua apontando pra eia.diar.ia.br ` +
        `depois da reescrita (${src}) — o formato da URL mudou? ver sameOriginImageUrl (#7657)`,
    );
  }
}

/**
 * Velocidade de leitura usada por `estimateReadingMinutes` — 200
 * palavras/minuto é a mediana comumente citada pra leitura silenciosa em
 * adultos (não há benchmark PT-BR próprio neste repo; escolhida como
 * estimativa honesta, não como medição de precisão). Constante isolada e
 * exportada de propósito (#7022 item 2, "não invente 5 min fixo") — pra
 * ficar óbvio, no código e em teste, que o número por card É DERIVADO do
 * texto real de cada edição, nunca hardcoded.
 */
export const WORDS_PER_MINUTE = 200;

/**
 * Estima o tempo de leitura (minutos, arredondado, mínimo 1) a partir do
 * MESMO HTML de `/p/{slug}/index.html` que `extractPageMeta`/
 * `extractHeroImage` acima já leem — nenhuma leitura extra de disco.
 *
 * Remove `<script>`/`<style>`/`<svg>` inteiros antes de tirar as tags
 * restantes (via `stripHtmlBasic`): sem isso, JS/CSS/paths de ícone SVG
 * inflam a contagem de "palavras" com tokens que ninguém lê. O que sobra
 * ainda inclui nav/rodapé/botões de compartilhar do shell da Beehiiv além
 * do corpo da edição — um offset praticamente CONSTANTE entre edições
 * (mesmo shell em todas), então não distorce a comparação relativa entre
 * cards nem empurra o resultado pra fora de uma faixa plausível: medido
 * contra 5 edições reais do acervo (#7022), a estimativa saiu entre 5 e 8
 * minutos — perto da promessa de marca "5 minutos" precisamente porque
 * NÃO foi fixada nesse valor, e sim calculada.
 *
 * `null` só quando não sobra nenhuma palavra (HTML vazio/só markup) — o
 * card degrada omitindo o "N min de leitura", mesmo espírito de
 * `extractHeroImage` (nunca quebra a home por um dado ausente).
 */
export function estimateReadingMinutes(html: string): number | null {
  const withoutNoise = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ");
  const text = stripHtmlBasic(withoutNoise);
  if (!text) return null;
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  if (!wordCount) return null;
  return Math.max(1, Math.round(wordCount / WORDS_PER_MINUTE));
}

/**
 * Fuso das datas editoriais do projeto (#7686). `<lastmod>` do sitemap é
 * `YYYY-MM-DD` derivado do timestamp de ENVIO da edição
 * (`publishDateToIso`/`site-archive-pages.ts`), e o envio acontece às 06:00
 * BRT — então "hoje" para efeito de "esta edição já saiu?" é o dia civil em
 * `America/Sao_Paulo`, nunca em UTC (o servidor roda em UTC; às 22:00 BRT o
 * dia UTC já virou e "hoje" em UTC seria o dia SEGUINTE — a edição de amanhã
 * deixaria de ser "futuro" e voltaria pra home, exatamente o erro que o
 * filtro existe pra evitar).
 *
 * Assimetria deliberada, e vale saber que ela existe: só o lado "hoje" é
 * BRT. `publishDateToIso` corta o dia com `toISOString().slice(0, 10)`, ou
 * seja, `<lastmod>` é o dia civil em UTC. Os dois coincidem porque o envio
 * das 06:00 BRT é 09:00 UTC, longe das duas viradas de meia-noite — a
 * comparação só ficaria ambígua para um canal que publicasse entre 21:00 e
 * 00:00 BRT (aí o dia UTC do `<lastmod>` já seria o seguinte). Se algum dia
 * existir esse canal, o conserto é em `publishDateToIso`, não aqui.
 *
 * Dia civil em BRT no formato `YYYY-MM-DD` — mesma comparação lexicográfica
 * que `<lastmod>` usa. Delega a `brtDayKey` de `shared/brt.ts` (#14055), que
 * tem o corpo que morava aqui (`toLocaleDateString("en-CA", …)`); não
 * reimplementar com `toISOString()`, que devolveria o dia em UTC.
 */
export function brtDateString(now: Date = new Date()): string {
  return brtDayKey(now);
}

/**
 * Paths ESTÁTICOS conhecidos do sitemap do apex — as superfícies que
 * legitimamente aparecem no `sitemap.xml` sem serem edição, e cuja ausência
 * do feed da home é o caminho esperado (`/clarice` desde o #8339,
 * `/archive` + `/archive/{n}` desde o #8353).
 *
 * Allowlist e não heurística de propósito (ver o comentário no ponto de uso,
 * em `buildHomeFeed`): o default pra path DESCONHECIDO é `console.warn`, de
 * modo que um shape novo de URL de edição — ou uma entrada genuinamente
 * quebrada — nunca seja rebaixado a "esperado" em silêncio. Superfície
 * estática nova entra aqui explicitamente.
 */
export const KNOWN_STATIC_SITEMAP_PATHS: readonly (string | RegExp)[] = [
  "/",
  "/clarice",
  "/assinar",
  "/archive",
  /^\/archive\/[0-9]+$/,
  // #10509: landings que `reconcile-site-sitemap.ts` passou a declarar no
  // sitemap. Nomeadas uma a uma (não um prefixo `/produto/*`) pela mesma
  // razão da allowlist inteira; `test/site-sitemap-landings-10509.test.ts`
  // acusa landing em disco que entre no sitemap sem estar aqui.
  // A URL principal redireciona (302) para a versão ativa; quem entra no sitemap é a versão.
  "/produto/conteudo-autentico/b",
  "/guia/agente-ia",
  "/quiz/nivel-ia",
  "/evento/delegueclaude",
  "/produto/delegueclaude",
  "/evento/agente-ia",
  // #13323: todos os vídeos horizontais (`gen-videos-page.ts`).
  "/videos",
];

/** `true` se `loc` é uma das superfícies estáticas conhecidas (`KNOWN_STATIC_SITEMAP_PATHS`). */
export function isKnownStaticSitemapPath(loc: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(loc).pathname;
  } catch {
    pathname = loc;
  }
  // `html_handling = "drop-trailing-slash"` serve tudo sem barra final; a
  // raiz ("/") é a única exceção e não pode ser normalizada pra "".
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return KNOWN_STATIC_SITEMAP_PATHS.some((p) =>
    typeof p === "string" ? p === normalized : p.test(normalized),
  );
}

/**
 * Monta a lista de edições reais (mais recente primeiro) a partir do
 * `sitemap.xml` já commitado + um reader de página injetado (produção lê
 * `workers/site/public/p/{slug}/index.html`; teste injeta fixtures em
 * memória — mesmo padrão de dependency injection que o resto do repo usa
 * pra manter miolo puro testável sem tocar disco, ex: `beehiiv-publish-date.ts`).
 *
 * Entradas cujo slug não resolve (shape de URL inesperado), cuja página o
 * reader não encontra (`null`), ou cujo `<title>` não é extraível
 * (`extractPageMeta` devolve `""`) são puladas — nunca quebram o lote (mesmo
 * espírito de "degradar por post" de `generateArchivePages`, mas aqui é
 * sempre seguro pular: a home não é o acervo, uma edição a menos na grade
 * não é uma falha estrutural). Cada skip emite um `console.warn` — achado do
 * fleet review desta PR (#6375, silent-failure-hunter): sem log, um
 * `sitemap.xml`/`public/p/` desalinhado (ex: `slugFromCanonicalUrl` deixando
 * de casar um shape novo de URL) encolheria a home em silêncio, indistinguível
 * de "esta edição legitimamente não tem página ainda".
 *
 * Ordena as entradas por DATA EDITORIAL desc ANTES de cortar em `limit`
 * (#7436) — não confia na ordem do documento do `sitemap.xml`.
 * `gen-archive-pages.ts` de fato escreve newest-first, mas `addSitemapEntry`
 * (`site-archive-pages.ts`) insere a entrada de uma edição nova sempre no
 * FIM do XML (append, não insert-sorted) — sem essa ordenação aqui, a edição
 * recém-publicada nunca aparecia nos `limit` primeiros cards da home (achado
 * ao vivo, edição 260905: a home ficava congelada na edição anterior a cada
 * publicação nova via `--sitemap`).
 *
 * #8360 — a data editorial de cada entrada é resolvida ANTES de ordenar:
 * `<lastmod>` do sitemap quando houver; senão a data da PRÓPRIA PÁGINA
 * (`extractPageDate` — `article:published_time`/`datePublished`, as mesmas
 * resoluções de `publishDateToIso` que gerariam o `<lastmod>`). O #8358
 * mostrou o custo do `lastmod` ausente: o reconciler religou 11 entradas Kit
 * sem data e a home ficou presa numa edição de 03/09 enquanto a de 18/09 já
 * estava no sitemap — sem data, a entrada caía pro fim e a POSIÇÃO era o
 * único sinal que restava.
 *
 * A ordenação é TOTAL, nunca dependente da posição no documento: data desc,
 * empate de data (e o caso "nenhuma data" — `-Infinity` de propósito, uma
 * entrada indatada não pode roubar o hero de uma datada) quebra por `<loc>`
 * asc. Com isso qualquer permutação do XML (append, merge, edição manual,
 * `reconcile-site-sitemap.ts`) produz exatamente o mesmo feed — regressão
 * travada em `test/site-home-hero-permutation-8360.test.ts`.
 */
/**
 * Data editorial de uma entrada do sitemap: `<lastmod>` quando houver, senão
 * a data da PRÓPRIA PÁGINA (`extractPageDate`). Extraída de `buildHomeFeed`
 * (#8688) pra ser reusável por quem precisa saber "esta edição já devia
 * estar visível hoje?" sem montar o feed inteiro — ex:
 * `test/site-archive-index-8353.test.ts`, que compara a data editorial de
 * cada edição do sitemap contra `todayBrt` pra não reprovar uma edição
 * publicada na véspera (#8221) e ainda sem linha no índice.
 *
 * #8696: fora de `buildHomeFeed`, o único consumidor é teste (assim como
 * `checkArchiveIndexLinkConsistency`) — é suporte de teste por desenho, não
 * código morto; `gen-archive-index.ts` não chama nenhum dos dois.
 */
export function resolveEditorialDate(
  entry: SitemapEntry,
  readPageHtml: (slug: string) => string | null,
): string | null {
  if (entry.lastmod) return entry.lastmod;
  const slug = slugFromCanonicalUrl(entry.loc);
  return slug ? extractPageDate(readPageHtml(slug) ?? "") : null;
}

/**
 * "Esta data editorial ainda não é devida hoje?" — predicado único do corte de
 * edição futura (#8696). Usado por `buildHomeFeed` e por
 * `checkArchiveIndexLinkConsistency` (`site-archive-index.ts`): se a regra de
 * corte mudar (graça, `>=`, fuso), home e índice mudam juntos. Data ausente →
 * `false` (não dá pra julgar o que não tem data; o default é mostrar).
 * Comparação lexicográfica: os dois lados são `YYYY-MM-DD`.
 */
export function isFutureEditorialDate(date: string | null, todayBrt: string): boolean {
  return Boolean(date && date > todayBrt);
}

/**
 * Entradas do sitemap com a data editorial resolvida, em ordem TOTAL: data
 * desc, empate (e "sem data", `-Infinity`) por `<loc>` asc (#8360). Extraída
 * de `buildHomeFeed` (#13323) para a lista de vídeos usar a MESMA ordem.
 */
export function sortSitemapByEditorialDate(
  sitemapXml: string,
  readPageHtml: (slug: string) => string | null,
): Array<{ entry: SitemapEntry; date: string | null }> {
  return [...parseSitemap(sitemapXml)]
    .map((entry) => ({ entry, date: resolveEditorialDate(entry, readPageHtml) }))
    .sort((a, b) => {
      const aMs = a.date ? Date.parse(a.date) : Number.NEGATIVE_INFINITY;
      const bMs = b.date ? Date.parse(b.date) : Number.NEGATIVE_INFINITY;
      const aVal = Number.isNaN(aMs) ? Number.NEGATIVE_INFINITY : aMs;
      const bVal = Number.isNaN(bMs) ? Number.NEGATIVE_INFINITY : bMs;
      // #8360: desempate por `loc` — sem ele, empate de data (e o caso
      // "nenhuma data") caía no stable sort, que mantém a ordem do
      // documento, e reordenar o sitemap mudava o hero.
      return bVal - aVal || (a.entry.loc < b.entry.loc ? -1 : a.entry.loc > b.entry.loc ? 1 : 0);
    });
}

export function buildHomeFeed(
  sitemapXml: string,
  readPageHtml: (slug: string) => string | null,
  limit = 10,
  opts: BuildHomeFeedOptions = {},
): HomeFeedEntry[] {
  // #7686: "hoje" em BRT. Injetável só pra teste — produção sempre usa o
  // relógio real; nenhum gerador de produção passa `todayBrt` (só o
  // check de CI do #12319, ver `BuildHomeFeedOptions`).
  const todayBrt = opts.todayBrt ?? brtDateString();
  const entries = sortSitemapByEditorialDate(sitemapXml, readPageHtml);
  const feed: HomeFeedEntry[] = [];
  for (const { entry, date } of entries) {
    // #7686: edição cuja data de ENVIO ainda não chegou não entra na home.
    // O Stage 6 publica `/p/{slug}` + entrada no sitemap na NOITE ANTERIOR
    // (a página pode ficar pronta antes, decisão do editor 08/09/2026) e
    // regenera a home no mesmo commit — sem este filtro a home anunciava a
    // edição ~9h antes de qualquer assinante recebê-la. Quem a faz aparecer
    // no horário é o workflow `regen-home.yml` (06:00 BRT), que roda esta
    // mesma função com o relógio já do dia da edição.
    //
    // ANTES do corte por `limit` de propósito: entrada futura não pode
    // consumir uma das N vagas da grade — senão publicar a edição de amanhã
    // ENCOLHERIA a home de hoje em um card.
    //
    // Comparação lexicográfica direta: os dois lados são `YYYY-MM-DD`.
    // #8360: filtra pela data editorial RESOLVIDA — data na página também
    // conta como "ainda não saiu". Entrada sem data nenhuma passa — não dá
    // pra julgar o que não tem data, e o default seguro aqui é mostrar (a
    // alternativa esconderia acervo antigo em silêncio).
    if (isFutureEditorialDate(date, todayBrt)) {
      // console.log e não console.warn: este skip é o caminho ESPERADO toda
      // noite de Stage 6, não um sintoma. Um warn diário aqui viraria ruído
      // e treinaria a ignorar os warns reais logo abaixo.
      console.log(
        `site-home-page: "${entry.loc}" tem data editorial ${date} > hoje (${todayBrt}) — ainda não publicada, fora da home`,
      );
      continue;
    }
    if (feed.length >= limit) break;
    const slug = slugFromCanonicalUrl(entry.loc);
    if (!slug) {
      // #8353: o sitemap do apex tem entradas estáticas legítimas que não
      // são edição (`/clarice` desde o #8339, `/archive*` desde esta issue)
      // — pra elas o skip é o caminho ESPERADO, e um warn por entrada a
      // cada geração viraria ruído que treina a ignorar o warn real.
      //
      // O critério é uma ALLOWLIST do que sabemos ser estático, nunca uma
      // heurística sobre o prefixo de edição (finding 4 do self-review da
      // PR #8399): `loc.includes("/p/")` só acertava enquanto a URL de
      // edição fosse `/p/{slug}` — no dia em que ela virasse `/edicao/…`,
      // uma entrada genuinamente quebrada passaria a ser rebaixada a
      // "estática, esperado", e o silêncio aconteceria justo quando algo
      // quebrou. Com a allowlist a falha é na direção segura: path
      // desconhecido é sempre warn, e acrescentar uma superfície estática
      // nova é uma linha em `KNOWN_STATIC_SITEMAP_PATHS`.
      const isStatic = isKnownStaticSitemapPath(entry.loc);
      const log = isStatic ? console.log : console.warn;
      log(
        `site-home-page: sitemap entry sem slug reconhecível: ${entry.loc}` +
          (isStatic ? " (entrada estática, fora do feed — esperado)" : ""),
      );
      continue;
    }
    const html = readPageHtml(slug);
    if (!html) {
      console.warn(`site-home-page: página ausente pra slug "${slug}" — pulando do feed da home`);
      continue;
    }
    const { title } = extractPageMeta(html);
    if (!title) {
      console.warn(`site-home-page: <title> vazio/ilegível pra slug "${slug}" — pulando do feed da home`);
      continue;
    }
    // #7921: linha fina do card/feature = SÓ D2 | D3 (`<meta name="dek">`,
    // ver deriveDek/buildArchivePageHtml), nunca a `<meta
    // name="description">` de SEO (D1 + D2|D3 de propósito, #6281) — usar
    // a description aqui repetia o D1, que já está no `<h2>`/`<h3>` do
    // card. "" (página gerada antes do #7921, sem a tag ainda) degrada pra
    // linha fina vazia — nunca pula a entrada nem mostra "undefined".
    const description = extractPageDek(html);
    // #8353: `omitImages` (índice do acervo) nem extrai nem avisa — ver
    // `BuildHomeFeedOptions.omitImages`.
    const image = opts.omitImages ? null : extractHeroImage(html);
    if (image) warnIfEiaHostNotRewritten(slug, image);
    if (!image && !opts.omitImages) {
      // Nunca pula a entrada por isso (diferente do <title> vazio acima) —
      // só loga: a home renderiza a edição sem capa, layout só-texto (#6978).
      console.warn(`site-home-page: sem <img class="hero"> pra slug "${slug}" — entrada do feed sem capa`);
    }
    const readingMinutes = estimateReadingMinutes(html);
    // #8360: `date` é a data editorial RESOLVIDA (lastmod ?? página) — o card
    // mostra a data real mesmo quando a entrada do sitemap veio sem lastmod.
    // #13324: D2/D3 estruturados (bullets). Só entra no objeto quando há
    // itens — página sem a meta produz a mesma entrada de antes.
    const deks = extractPageDekItems(html);
    feed.push({ slug, title, description, url: entry.loc, date, image, readingMinutes, ...(deks.length ? { deks } : {}) });
  }
  return feed;
}

/**
 * Formata `YYYY-MM-DD` pra `dd mmm aaaa` em pt-BR minúsculo (mesmo estilo do
 * design de referência). Valida a FAIXA de `m`/`d`, não só a truthiness —
 * achado do fleet review desta PR (#6375, pr-test-analyzer): `m=13` é
 * truthy e indexava `months[12]` (`undefined`), renderizando literalmente
 * "01 undefined 2026" no card do arquivo. `sitemap.xml`/`lastmod` vêm de
 * `gen-archive-pages.ts` (sempre bem-formado hoje), mas esta função não
 * deve confiar nisso silenciosamente — degrada pra `""` em vez de vazar
 * `undefined` pro HTML.
 */
// Exportada (#8353) — o índice do acervo (`site-archive-index.ts`) mostra a
// data de cada edição com exatamente o mesmo formato dos cards da home.
export function formatDateLong(iso: string | null): string {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return "";
  if (m < 1 || m > 12 || d < 1 || d > 31) return "";
  const months = [
    "jan", "fev", "mar", "abr", "mai", "jun",
    "jul", "ago", "set", "out", "nov", "dez",
  ];
  return `${String(d).padStart(2, "0")} ${months[m - 1]} ${y}`;
}

// ---------------------------------------------------------------------------
// #13323 — vídeos da diar.ia.br na home e em `/videos`
// ---------------------------------------------------------------------------

/**
 * Nº de vídeos na seção "Vídeos" da home (#13323). A página `/videos` lista
 * todos.
 */
export const HOME_VIDEO_LIMIT = 6;

/** Path da página com todos os vídeos (`workers/site/public/videos/index.html`). */
export const VIDEOS_PAGE_PATH = "/videos";

/** Vídeo horizontal de uma edição, lido da própria página `/p/{slug}`. */
export interface PageVideo {
  videoId: string;
  /** `name` do `VideoObject`; `""` quando a página só tem o player. */
  name: string;
  /** `uploadDate` do `VideoObject` (ISO), ou `null`. */
  uploadDate: string | null;
}

/** Entrada da lista de vídeos (home e `/videos`), mais recente primeiro. */
export interface HomeVideoEntry {
  slug: string;
  /** URL da página da edição — destino do card (o player está lá). */
  url: string;
  videoId: string;
  /** Título do vídeo; sem metadado gravado, o título da edição (D1). */
  title: string;
  /** Data editorial da edição (`YYYY-MM-DD`), a mesma do card da edição. */
  date: string | null;
  /** `uploadDate` do vídeo quando a página declara; senão a data editorial. */
  uploadDate: string | null;
  /** Descrição da página (`<meta name="description">`), para o JSON-LD. */
  description: string;
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const EMBED_ID_RE = /youtube(?:-nocookie)?\.com\/embed\/([A-Za-z0-9_-]{11})/i;
const VIDEO_EMBED_CLASS_RE = /\bclass=["']hero-video-embed["']/i;

/** Id do YouTube numa URL de embed (`/embed/{id}`) ou de vídeo (`?v={id}`). */
function videoIdFromUrl(u: unknown): string | null {
  if (typeof u !== "string") return null;
  const embed = EMBED_ID_RE.exec(u)?.[1];
  if (embed) return embed;
  try {
    const v = new URL(u).searchParams.get("v");
    return v && YOUTUBE_ID_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Vídeo do D1 que a página da edição já embute (#12080): o `VideoObject` do
 * JSON-LD primeiro (título e data de upload gravados na publicação) e, sem
 * ele, o id do player `hero-video-embed`. Página sem player = `null`: a
 * edição sem vídeo fica fora da lista. Lê só o HTML já commitado, nunca
 * `data/` (ausente no runner do `regen-home.yml`).
 */
export function extractPageVideo(html: string): PageVideo | null {
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)) {
    let node: Record<string, unknown>;
    try {
      node = JSON.parse(m[1]) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!node || node["@type"] !== "VideoObject") continue;
    const videoId = videoIdFromUrl(node.contentUrl) ?? videoIdFromUrl(node.embedUrl);
    if (!videoId) continue;
    return {
      videoId,
      name: typeof node.name === "string" ? node.name.trim() : "",
      uploadDate: typeof node.uploadDate === "string" ? node.uploadDate : null,
    };
  }
  const at = html.search(VIDEO_EMBED_CLASS_RE);
  if (at < 0) return null;
  const videoId = EMBED_ID_RE.exec(html.slice(at))?.[1];
  return videoId ? { videoId, name: "", uploadDate: null } : null;
}

/**
 * Lista de vídeos horizontais, mais recente primeiro, a partir das MESMAS
 * fontes da home (`sitemap.xml` + `public/p/{slug}/index.html`, ver
 * `buildHomeFeed`): mesma ordem por data editorial, mesmo corte de edição
 * futura (#7686: a página sai na noite anterior; o vídeo entra na home junto
 * com a edição, às 06:00). Edição sem vídeo é pulada sem consumir vaga.
 */
export function buildVideoFeed(
  sitemapXml: string,
  readPageHtml: (slug: string) => string | null,
  limit = Number.POSITIVE_INFINITY,
  opts: Pick<BuildHomeFeedOptions, "todayBrt"> = {},
): HomeVideoEntry[] {
  const todayBrt = opts.todayBrt ?? brtDateString();
  const out: HomeVideoEntry[] = [];
  for (const { entry, date } of sortSitemapByEditorialDate(sitemapXml, readPageHtml)) {
    if (out.length >= limit) break;
    if (isFutureEditorialDate(date, todayBrt)) continue;
    const slug = slugFromCanonicalUrl(entry.loc);
    if (!slug) continue;
    const html = readPageHtml(slug);
    if (!html) continue;
    const video = extractPageVideo(html);
    if (!video) continue;
    const { title: pageTitle, description } = extractPageMeta(html);
    const title = video.name || pageTitle;
    if (!title) continue;
    out.push({
      slug,
      url: entry.loc,
      videoId: video.videoId,
      title,
      date,
      uploadDate: video.uploadDate ?? date,
      description,
    });
  }
  return out;
}

/** Miniatura do YouTube (`hqdefault`) — a mesma do `VideoObject` da página. */
export function videoThumbnailUrl(videoId: string): string {
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

function withSiteVideosUtm(raw: string): string {
  const u = new URL(raw);
  u.searchParams.set("utm_source", SITE_VIDEOS_UTM.source);
  u.searchParams.set("utm_medium", SITE_VIDEOS_UTM.medium);
  u.searchParams.set("utm_campaign", SITE_VIDEOS_UTM.campaign);
  return u.toString();
}

/** "Ver no YouTube" de um card, com a UTM do site (`SITE_VIDEOS_UTM`). */
export function siteVideoYouTubeUrl(videoId: string): string {
  return withSiteVideosUtm(`https://www.youtube.com/watch?v=${videoId}`);
}

/**
 * #15179: link do bloco fixo do quiz de nível na home, com a UTM interna da
 * home (`HOME_QUIZ_UTM`). Relativo, como os demais links da home para páginas
 * do próprio apex (`/archive`, `/produto/...`).
 */
export function homeQuizUrl(): string {
  const params = new URLSearchParams({
    utm_source: HOME_QUIZ_UTM.source,
    utm_medium: HOME_QUIZ_UTM.medium,
    utm_campaign: HOME_QUIZ_UTM.campaign,
  });
  return `${QUIZ_NIVEL_IA_PATH}?${params.toString()}`;
}

/**
 * #15179: bloco fixo da home que leva ao quiz "Qual seu nível no uso de
 * chatbots de IA?" (`/quiz/nivel-ia`, #14820). Título igual ao `<title>` da
 * página do quiz; a linha de apoio repete a promessa da própria página
 * (cerca de 4 minutos, sem cadastro).
 */
export function renderHomeQuizSection(): string {
  return `
  <section class="quiz" id="quiz">
    <div class="wrap">
      <div class="quiz-box">
        <div>
          <span class="kicker kicker--teal">● Teste rápido</span>
          <h2>Qual seu nível no uso de chatbots de IA?</h2>
          <p>Cerca de 4 minutos, sem cadastro. Você vê a resposta certa a cada pergunta.</p>
        </div>
        <a class="btn btn-ink" href="${escHtml(homeQuizUrl())}">Fazer o quiz</a>
      </div>
    </div>
  </section>
`;
}

/** Botão "Inscreva-se no canal", com a UTM do site. */
export function siteVideosSubscribeUrl(): string {
  return withSiteVideosUtm(DIARIA_YOUTUBE_SUBSCRIBE_URL);
}

/**
 * CSS da grade de vídeos — compartilhado pela home e por `/videos`. Usa os
 * tokens `--ink-soft`/`--ink-faint`/`--rule`/`--teal-deep` que as duas
 * páginas declaram no `:root`.
 */
export const VIDEO_GRID_CSS = `.video-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 32px 28px; margin: 32px 0 0; list-style: none; padding: 0; }
.video-card { display: flex; flex-direction: column; gap: 10px; margin: 0; }
.video-media { display: block; }
.video-media img { display: block; width: 100%; height: auto; aspect-ratio: 16 / 9; object-fit: cover; border-radius: ${CARD_RADIUS}; background: var(--rule); }
.video-meta { font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--ink-faint); }
.video-title { font-family: Georgia, 'Times New Roman', serif; font-size: 19px; line-height: 1.2; letter-spacing: -0.01em; font-weight: 500; margin: 0; }
.video-title a { text-decoration: none; }
.video-title a:hover { color: var(--teal-deep); }
.video-yt { font-size: 13px; color: var(--ink-soft); text-decoration: underline; text-underline-offset: 3px; }
.video-yt:hover { color: var(--teal-deep); }
@media (max-width: 860px) { .video-grid { grid-template-columns: repeat(2, 1fr); } }
@media (max-width: 560px) { .video-grid { grid-template-columns: 1fr; } }`;

/**
 * Cards da grade de vídeos (`<li>`, dentro do `<ul class="video-grid">` do
 * caller). O card leva à página da edição (`/p/{slug}`, onde estão o player,
 * a newsletter e o cadastro); "Ver no YouTube" é o link secundário. Sem
 * iframe: a miniatura é uma imagem `loading="lazy"`, para não pesar a home.
 */
export function renderVideoCards(entries: readonly HomeVideoEntry[], headingTag: "h2" | "h3" = "h3"): string {
  return entries
    .map((v) => {
      const dateLabel = formatDateLong(v.date);
      const meta = dateLabel ? `\n        <div class="video-meta">${escHtml(dateLabel)}</div>` : "";
      return `        <li class="video-card">
        <a class="video-media" href="${escHtml(v.url)}" tabindex="-1" aria-hidden="true">
          <img src="${escHtml(videoThumbnailUrl(v.videoId))}" alt="${escHtml(v.title)}" loading="lazy" width="480" height="270">
        </a>${meta}
        <${headingTag} class="video-title"><a href="${escHtml(v.url)}">${escHtml(v.title)}</a></${headingTag}>
        <a class="video-yt" href="${escHtml(siteVideoYouTubeUrl(v.videoId))}" rel="noopener">Ver no YouTube</a>
      </li>`;
    })
    .join("\n");
}

export interface BuildIndexHtmlOptions {
  /** Destaque do dia (V1Feature) — edição confirmada mais recente. `null` quando o acervo está vazio (nunca visto em produção, mas o template não deve quebrar). */
  feature: HomeFeedEntry | null;
  /** Edições anteriores (V1Archive) — já sem a `feature`, ordem mais-recente-primeiro. */
  archive: HomeFeedEntry[];
  /** #13323: vídeos mais recentes (`buildVideoFeed`), cortados em
   *  `HOME_VIDEO_LIMIT`. Vazio/ausente = a seção "Vídeos" não sai. */
  videos?: HomeVideoEntry[];
}

/**
 * #13324: linha fina do card. Com `deks` (D2/D3 de `<meta name="dek-item">`)
 * sai uma lista, um título por bullet; sem eles, o `<p>` de antes com a
 * string `description` ("D2 | D3"), para a linha nunca sumir numa página
 * antiga.
 */
export function renderDek(entry: Pick<HomeFeedEntry, "description" | "deks">, kind: "feature" | "archive"): string {
  if (entry.deks && entry.deks.length > 0) {
    const items = entry.deks.map((d) => `<li>${escHtml(d)}</li>`).join("");
    return `<ul class="${kind}-deks">${items}</ul>`;
  }
  return `<p class="${kind}-dek">${escHtml(entry.description)}</p>`;
}

const FAQS: Array<{ q: string; a: string }> = [
  {
    q: "O que é a diar.ia.br?",
    a: "Uma newsletter diária e gratuita, em português, com notícias e tutoriais de inteligência artificial resumidos pra ler em 5 minutos — sem jargão, sem hype.",
  },
  {
    q: "Com que frequência ela chega?",
    a: "De segunda a sexta, direto no seu e-mail. Sem edição nos fins de semana.",
  },
  {
    q: "É realmente gratuita?",
    a: "Sim, sem custo e sem limite de tempo. Quem quiser apoiar o projeto pode se tornar apoiador — mas a edição diária nunca fica atrás de paywall.",
  },
  {
    q: "Posso cancelar quando quiser?",
    a: "Sim, com 1 clique, a qualquer momento, direto no rodapé de qualquer edição.",
  },
];

/**
 * Widget de inscrição — pill visual (input + botão) que resolve a inscrição
 * NO PRÓPRIO hero, sem tirar o visitante da home (#6976).
 *
 * Histórico: até o #6976 a pill inteira era um único `<a href="/assinar">`
 * com um `<span>` decorativo fingindo ser input (`aria-hidden="true"`) — o
 * visitante clicava, ia pra `/assinar` e digitava o e-mail de novo. Motivo
 * histórico (#6375: dependia do #6318, então em aberto — UTM/atribuição de
 * cadastro não estava fechada) deixou de valer com o #6427, que fechou esse
 * mecanismo em `/assinar` (`workers/site/public/assinar/index.html`) — e é
 * exatamente esse mecanismo que este widget agora REUSA, em vez de inventar
 * um novo: `<form method="POST" action="https://eia.diar.ia.br/jogar/subscribe">`
 * (cross-origin, `diar.ia.br` na allowlist `ALLOWED_ORIGINS` do worker
 * `poll`) progressivamente aprimorado por um script inline que faz fetch
 * JSON e mostra status sem sair da página — ver o `<script>` no fim de
 * `buildIndexHtml`.
 *
 * `source: "apex"` no payload (mesmo valor de `/assinar` — a home é a MESMA
 * família de superfície do apex) aceita `utm_source`/`utm_medium`/
 * `utm_campaign` DINÂMICOS lidos da própria query string da página (mesma
 * allowlist de prefixo `isAllowedClientUtmSource` do worker `poll`); os 3
 * campos ocultos nascem vazios e são populados no load pelo script.
 *
 * `id` distinto por chamada (masthead × footer) evita colisão — o script
 * nunca usa `getElementById` fixo, sempre `document.querySelectorAll(".signup")`
 * + uma função que recebe o form como argumento, então as duas instâncias na
 * mesma página se comportam de forma independente.
 *
 * A checkbox de opt-in (LGPD) é obrigatória no servidor pra QUALQUER
 * `source` (`optin_required`, ver `workers/poll/src/subscribe.ts`) — mesma
 * exigência que já existe em TODO outro form inline do repo (`/assinar`,
 * `livros-hero`/`livros-footer`, `arquivo`/`hub`). Fica fora da pill em si
 * (que continua pixel a pixel igual ao design existente — só input + botão)
 * pra não alterar sua geometria; entra como uma linha compacta abaixo dela,
 * antes do `.signup-reassure` que já existia.
 *
 * O campo `website` (honeypot, escondido em `.hp`) some no servidor, não
 * aqui: se vier preenchido, `validateSubscribeInput` (`workers/poll/src/
 * subscribe.ts`) responde 200 fake-success SEM assinar ninguém — pra não
 * sinalizar ao bot que foi pego. O widget não distingue esse caso do
 * sucesso real: quem preenche o honeypot vê a MESMA mensagem "Pronto!
 * Confira seu e-mail…" de uma inscrição de verdade (#6979, achado 3 do
 * review da PR #6976).
 */
/**
 * Exportada desde o #7576: as páginas de edição (`/p/{slug}`) reusam este
 * MESMO formulário — honeypot, opt-in, UTM da query string, endpoint do worker
 * `poll` — em vez de inventar um segundo mecanismo de cadastro que teria que
 * ser mantido em paralelo. Ver `scripts/lib/edition-page-cta.ts`.
 */
export function renderSignupForm(opts: { id: string; onDark?: boolean }): string {
  const dark = opts.onDark ?? false;
  const emailId = `${opts.id}-email`;
  return `<form class="signup${dark ? " signup--dark" : ""}" id="${opts.id}" method="POST" action="https://eia.diar.ia.br/jogar/subscribe" aria-label="Assinar diar.ia.br gratuitamente" novalidate>
    <input type="hidden" name="source" value="apex">
    <input type="hidden" name="utm_source" value="">
    <input type="hidden" name="utm_medium" value="">
    <input type="hidden" name="utm_campaign" value="">
    <div class="hp" aria-hidden="true">
      <label>Deixe em branco<input type="text" name="website" tabindex="-1" autocomplete="off"></label>
    </div>
    <label class="signup-label" for="${emailId}">Seu e-mail</label>
    <span class="signup-pill">
      <input type="email" class="signup-input" id="${emailId}" name="email" placeholder="seu@email.com" required autocomplete="email">
      <button type="submit" class="signup-btn">Assinar grátis</button>
    </span>
    <label class="signup-optin">
      <input type="checkbox" name="optin" value="on" required>
      <span>Aceito receber a diar.ia.br por e-mail. Veja a <a href="https://arquivo.diar.ia.br/privacidade">política de privacidade</a>.</span>
    </label>
    <p class="signup-status" role="status" aria-live="polite"></p>
  </form>`;
}

/**
 * Renderiza `workers/site/public/index.html` completo — Nav → Masthead →
 * Feature → Specials → Archive → Faqs → Footer.
 *
 * Filtra `archive` pra excluir qualquer entrada com o mesmo `slug` de
 * `feature` — defensivo, não redundante: achado do fleet review desta PR
 * (#6375, type-design-analyzer), a invariante "`archive` já vem sem a
 * feature" hoje só é verdade porque o único caller (`gen-home-page.ts`) faz
 * `feed[0]`/`feed.slice(1)` corretamente; nada no TYPE impedia um 2º caller
 * (preview script, teste) de passar `archive` incluindo `feature` e duplicar
 * a mesma edição visivelmente na home pública. Filtrar aqui torna a função
 * correta independente do que um chamador futuro passar.
 */
/**
 * Bloco "Por tema" da home (#6411) — um link por hub publicado, derivado de
 * `HUB_META` (a MESMA fonte que o eixo `hub-link-missing` de
 * `scripts/lib/home-meta-check.ts` cruza contra o HTML da home).
 *
 * Derivar da fonte, em vez de listar os 7 slugs à mão aqui, é o ponto: o
 * "4º passo ao publicar um hub novo" (ver a docstring de
 * `scripts/lib/shared/hub-meta.ts`) deixa de existir como passo. Hub que
 * entra em `HUB_META` ganha link na home na próxima regeneração, e o alarme
 * nunca mais dispara por esse eixo — antes o passo era manual (painel
 * Beehiiv), e foi por isso que os 7 hubs ficaram sem link de descoberta até
 * 28/08/2026, com o alarme reabrindo a mesma issue diariamente.
 *
 * Aponta pro host absoluto `arquivo.diar.ia.br` porque é ele quem serve
 * `/temas/{slug}` — no apex, esse path é 404. `detectMissingHubLinks` casa o
 * path independente de host, então as duas formas satisfariam o eixo; só a
 * absoluta de fato funciona pro leitor.
 */
/**
 * Wordmark de display "diar.ia.br" (nav `.logo` + `<h1>` do masthead, #7010)
 * — consome a ESTRUTURA canônica de `WORDMARK_DISPLAY_SEGMENTS`
 * (`brand-wordmark.ts`) em vez de escrever "diar" + "." + "ia" + ".br" à mão
 * de novo aqui (foi assim que o #7010 nasceu: o markup duplicado só tinha os
 * PONTOS em teal, nunca o ".br" inteiro). A classe `.dot` é LOCAL a este
 * módulo (`.logo .dot`/`.masthead h1 .dot`, ver `<style>` abaixo) — o
 * canônico exporta só QUAIS letras são teal, nunca HTML pronto, porque
 * `applyBrandWordmark` (a outra saída do módulo) injeta `<strong>`/`style`
 * inline pensado pra prosa corrida, não pro tamanho de fonte `clamp(...)`
 * gigante do display.
 */
function renderWordmark(): string {
  return WORDMARK_DISPLAY_SEGMENTS.map((seg) => {
    const cls = seg.teal ? ' class="dot"' : "";
    const hidden = seg.decorative ? ' aria-hidden="true"' : "";
    return `<span${cls}${hidden}>${escHtml(seg.text)}</span>`;
  }).join("");
}

function renderTopicLinks(): string {
  return HUB_META.map(
    (hub) =>
      `        <a href="https://arquivo.diar.ia.br/temas/${escHtml(hub.slug)}">${escHtml(hub.label)}</a>`,
  ).join("\n");
}

/**
 * Timeout do fetch de inscrição no hero/rodapé da home (#6979, achado 1 do
 * review da PR #6976). Sem `AbortController`+timeout, uma promise que nunca
 * resolve (DNS travado, proxy/firewall engolindo o POST cross-origin pra
 * `eia.diar.ia.br`, Worker pendurado) deixa o botão desabilitado e
 * "Enviando…" pra sempre — sem erro visível, sem caminho de retry a não ser
 * recarregar a página, e o visitante acha que assinou.
 *
 * 12s (dentro da faixa 10–15s pedida no review): dá margem sobre o pior caso
 * conhecido do lado SERVIDOR — `SUBSCRIBE_FETCH_TIMEOUT_MS` (8s,
 * `workers/poll/src/subscribe.ts`) é o timeout do próprio Worker pro fetch
 * upstream Beehiiv/Kit — mais o overhead de parse/rate-limit (KV) antes
 * disso, sem deixar o visitante esperando 15s+ numa falha de rede real que
 * já devia ter caído no `.catch()`.
 */
export const SIGNUP_FORM_FETCH_TIMEOUT_MS = 12_000;

/**
 * Script (IIFE) que resolve a inscrição no próprio hero (masthead + rodapé,
 * #6976) — fatorado numa função exportada e testável (#6979, achado 2 do
 * review da PR #6976: até aqui só havia asserção de MARKUP sobre o HTML
 * gerado, nada exercitava a lógica de submit). Mesma técnica de
 * `identityFormScript` em `workers/poll/src/jogar.ts` (ver
 * `test/poll-jogar-identify-native-submit-4031.test.ts`): o teste extrai o
 * corpo JS de dentro de `<script>…</script>` e roda via
 * `new Function("window", "document", body)` sobre um DOM mínimo.
 *
 * `wireSignupForm` nunca usa `getElementById` fixo, sempre recebe o `<form>`
 * como argumento — as 2 instâncias na mesma página (masthead × footer, ids
 * distintos) se comportam de forma independente.
 *
 * Estado de sucesso alinhado com `workers/site/public/assinar/index.html`
 * (#6979, achado 4): desabilita E ESCONDE todos os campos, não só o botão —
 * sem isso, o `input`/checkbox continuavam visíveis, habilitados e (por
 * causa do `form.reset()`) em branco de novo, logo ao lado da mensagem de
 * sucesso — inconsistência evitável entre as 2 instâncias do mesmo
 * mecanismo. Decisão: reusar o padrão já existente em vez de documentar a
 * divergência.
 */
export function signupFormScript(): string {
  return `<script>
  (function () {
    function wireSignupForm(form) {
      if (!form) return;
      var qs = new URLSearchParams(window.location.search);
      ["utm_source", "utm_medium", "utm_campaign"].forEach(function (key) {
        var el = form.querySelector('input[name="' + key + '"]');
        var v = qs.get(key);
        if (el && v) el.value = v;
      });

      var status = form.querySelector(".signup-status");
      function setStatus(msg, ok) {
        if (!status) return;
        status.style.display = "block";
        status.textContent = msg;
        status.className = "signup-status" + (ok ? " ok" : " err");
      }
      function val(sel) {
        var el = form.querySelector(sel);
        return el ? el.value : "";
      }
      form.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var optin = form.querySelector('input[name="optin"]');
        if (!optin || !optin.checked) {
          setStatus("Marque a caixinha de consentimento pra assinar.", false);
          return;
        }
        var email = (val('input[name="email"]') || "").trim();
        if (!email || email.indexOf("@") < 0) {
          setStatus("Digite um e-mail válido.", false);
          return;
        }
        var btn = form.querySelector('button[type="submit"]');
        if (btn) btn.disabled = true;
        setStatus("Enviando…", true);
        var payload = {
          email: email,
          optin: true,
          website: val('input[name="website"]') || "",
          source: "apex",
          utm_source: val('input[name="utm_source"]'),
          utm_medium: val('input[name="utm_medium"]'),
          utm_campaign: val('input[name="utm_campaign"]'),
          // #8003: sinal SEPARADO do triplo UTM acima — nunca sobrescreve
          // source/medium/campaign/utm_* (ver docstring de
          // clientOriginSignalPayloadFieldsJs, scripts/lib/shared/client-utm-payload.ts).
          referrer: (document.referrer || "").slice(0, 300),
          click_id: (function () {
            var p = new URLSearchParams(window.location.search);
            if (p.get("gclid")) return "gclid:" + p.get("gclid");
            if (p.get("fbclid")) return "fbclid:" + p.get("fbclid");
            if (p.get("msclkid")) return "msclkid:" + p.get("msclkid");
            return "";
          })(),
          // #8978 (fleet review, achado 1 do #8983): este form POSTa
          // CROSS-ORIGIN pra eia.diar.ia.br — sem credentials:"include"
          // (decisão de escopo), o servidor NUNCA recebe o cookie
          // _dia_vid/_fbc/_fbp via header. window.__DIA_VID__ já foi
          // exposto por renderAnalyticsHead() no <head> (visitorIdBootstrapJs);
          // _fbc/_fbp são lidos direto do document.cookie desta página.
          external_id: window.__DIA_VID__ || "",
          fbc: ${fbCookieValueFromDocumentCookieJs("_fbc")},
          fbp: ${fbCookieValueFromDocumentCookieJs("_fbp")},
        };
        if (typeof window.fetch !== "function") {
          // Sem fetch: deixa o form nativo submeter normalmente
          // (progressive enhancement) — ev.preventDefault() já foi chamado,
          // então reenvia.
          form.submit();
          return;
        }
        // #6979 achado 1: aborta o fetch depois de SIGNUP_FORM_FETCH_TIMEOUT_MS
        // e cai no MESMO .catch() de erro de rede abaixo (mesma mensagem,
        // botão reabilitado) — nunca deixa "Enviando…" pendurado pra sempre.
        var timeoutId = null;
        var controller = typeof window.AbortController === "function" ? new window.AbortController() : null;
        if (controller) {
          timeoutId = setTimeout(function () {
            controller.abort();
          }, ${SIGNUP_FORM_FETCH_TIMEOUT_MS});
        }
        var fetchOpts = {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        };
        if (controller) fetchOpts.signal = controller.signal;
        window
          .fetch(form.getAttribute("action"), fetchOpts)
          .then(function (res) {
            if (timeoutId) clearTimeout(timeoutId);
            return res.json().then(
              function (d) {
                return { status: res.status, body: d };
              },
              function () {
                return { status: res.status, body: null };
              },
            );
          })
          .then(function (r) {
            if (r.status === 200 && r.body && r.body.ok) {
              // #7358: evento de conversão pro GTM — só no sucesso REAL do
              // cadastro, com o e-mail já validado acima.
              ${pushSignupConversionEventJs("email", "r.body.event_id")}
              form.reset();
              setStatus(r.body.confirm === false ? "Pronto! Sua assinatura já está valendo." : "Pronto! Confira seu e-mail pra confirmar a assinatura.", true);
              // #6979 achado 4: mesmo tratamento de sucesso de /assinar —
              // desabilita E esconde os campos, não só o botão.
              var fields = form.querySelectorAll("input, button");
              for (var i = 0; i < fields.length; i++) {
                fields[i].disabled = true;
                fields[i].style.display = "none";
              }
            } else if (r.status === 429) {
              setStatus("Muitas tentativas. Tente de novo mais tarde.", false);
              if (btn) btn.disabled = false;
            } else if (r.status === 503) {
              setStatus("Cadastro indisponível agora. Tente de novo em instantes.", false);
              if (btn) btn.disabled = false;
            } else {
              setStatus("Não deu pra assinar agora. Confira o e-mail e tente de novo.", false);
              if (btn) btn.disabled = false;
            }
          })
          .catch(function () {
            if (timeoutId) clearTimeout(timeoutId);
            setStatus("Erro de conexão. Tente de novo.", false);
            if (btn) btn.disabled = false;
          });
      });
    }

    var forms = document.querySelectorAll("form.signup");
    for (var i = 0; i < forms.length; i++) wireSignupForm(forms[i]);
  })();
  </script>`;
}

/**
 * Imagem de compartilhamento da home (#9117): a arte 1200×630 do DS
 * (`assets/default-thumbnail-1200x630.png`, gerada por `gen-default-thumbnail.ts`),
 * servida como asset estático do Worker `site`. URL ABSOLUTA — unfurlers
 * (LinkedIn, WhatsApp, X, Slack) não resolvem `og:image` relativo. Sem ela o
 * cartão saía sem imagem em todo compartilhamento da home.
 */
export const HOME_OG_IMAGE_URL = "https://diar.ia.br/og-default.png";

export function buildIndexHtml(opts: BuildIndexHtmlOptions): string {
  const { feature } = opts;
  const topicLinks = renderTopicLinks();
  const archive = feature ? opts.archive.filter((entry) => entry.slug !== feature.slug) : opts.archive;

  // Capa do destaque (#6978 item 1) — só monta o grid 2 colunas quando a
  // edição TEM `image` (ver `extractHeroImage`). Sem imagem, cai pro layout
  // só-texto de sempre (nenhuma quebra, nenhum bloco vazio no lugar da capa).
  const featureBody = feature
    ? `<a class="feature-title-link" href="${escHtml(feature.url)}">
        <h2 class="feature-title">${escHtml(feature.title)}</h2>
      </a>
      ${renderDek(feature, "feature")}
      <div class="feature-actions">
        <a class="btn btn-ink" href="${escHtml(feature.url)}">Ler edição</a>
      </div>`
    : `<p class="feature-dek">Nenhuma edição publicada ainda.</p>`;

  const featureHtml =
    feature && feature.image
      ? `<div class="feature-grid">
        <div class="feature-body">${featureBody}</div>
        <a class="feature-media" href="${escHtml(feature.url)}" tabindex="-1" aria-hidden="true">
          <img src="${escHtml(feature.image)}" alt="${escHtml(feature.title)}" loading="lazy">
        </a>
      </div>`
      : featureBody;

  // Capa por card (#7011) — mesma degradação do destaque (`featureHtml`
  // acima): `entry.image` vem de `extractHeroImage`/`buildHomeFeed`, `null`
  // quando a página não tem `img.hero` — o card cai pro layout só-texto de
  // sempre, nunca quebra por capa ausente. `loading="lazy"` obrigatório
  // aqui (nunca no destaque, que é sempre a 1ª imagem visível da página):
  // são até ARCHIVE_CARD_LIMIT cards, e sem lazy a home carregaria todas de
  // uma vez.
  const archiveCards = archive
    .slice(0, ARCHIVE_CARD_LIMIT)
    .map((entry) => {
      const media = entry.image
        ? `<a class="archive-media" href="${escHtml(entry.url)}" tabindex="-1" aria-hidden="true">
          <img src="${escHtml(entry.image)}" alt="${escHtml(entry.title)}" loading="lazy">
        </a>`
        : "";
      // Meta line (#7022 item 2) — data + tempo de leitura estimado
      // (`estimateReadingMinutes`, derivado do texto real, nunca "5 min"
      // fixo) + autoria (`GEO_AUTHOR`, o mesmo identificador nomeado e
      // verificável já usado em livros/cursos/arquivo — `geo-faq.ts`; sem
      // avatar porque não existe nenhum asset de avatar no repo hoje).
      // Segmentos ausentes (data inválida, HTML sem palavra nenhuma) são
      // omitidos em vez de vazar string vazia/"undefined".
      const metaParts: string[] = [];
      const dateLabel = formatDateLong(entry.date);
      if (dateLabel) metaParts.push(escHtml(dateLabel));
      if (entry.readingMinutes) metaParts.push(`${entry.readingMinutes} min de leitura`);
      metaParts.push(`Por <a href="${escHtml(GEO_AUTHOR.url)}" rel="author">${escHtml(GEO_AUTHOR.name)}</a>`);
      const metaHtml = metaParts.join(' <span aria-hidden="true">·</span> ');
      return `<article class="archive-card">
        ${media}
        <div class="archive-meta">${metaHtml}</div>
        <h3 class="archive-title"><a href="${escHtml(entry.url)}">${escHtml(entry.title)}</a></h3>
        ${renderDek(entry, "archive")}
      </article>`;
    })
    .join("\n");

  // #13323: seção "Vídeos" — só quando há vídeo publicado; corte defensivo
  // em HOME_VIDEO_LIMIT (mesmo espírito de ARCHIVE_CARD_LIMIT).
  const videos = (opts.videos ?? []).slice(0, HOME_VIDEO_LIMIT);
  const videosSection = videos.length
    ? `
  <section class="videos" id="videos">
    <div class="wrap">
      <div class="videos-head">
        <h2>Vídeos</h2>
        <a href="${VIDEOS_PAGE_PATH}">Ver todos os vídeos</a>
      </div>
      <hr class="rule">
      <ul class="video-grid">
${renderVideoCards(videos)}
      </ul>
      <div class="videos-actions">
        <a class="btn btn-ink" href="${escHtml(siteVideosSubscribeUrl())}" rel="noopener">Inscreva-se no canal</a>
      </div>
    </div>
  </section>
`
    : "";

  const faqItems = FAQS.map(
    (f, i) => `<div class="faq-item">
      <div class="faq-num">0${i + 1}</div>
      <div>
        <h3 class="faq-q">${escHtml(f.q)}</h3>
        <p class="faq-a">${escHtml(f.a)}</p>
      </div>
    </div>`,
  ).join("\n");

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>diar.ia.br — notícias de IA todo dia, em português</title>
<meta name="description" content="5 minutos diários pra se manter atualizado e usar melhor as IAs — resumo diário de IA, grátis, por e-mail.">
<link rel="canonical" href="https://diar.ia.br/">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1080 1080'%3E%3Ccircle cx='540' cy='540' r='540' fill='%2300A0A0'/%3E%3Cg transform='translate(540 540) scale(1.2000) translate(-540 -540)'%3E%3Cpath transform='translate(310 700) scale(0.229492 -0.229492)' d='M1351 21 858 -8 843 6V98L836 100Q787 47 703.5 7.5Q620 -32 535 -32Q333 -32 202.0 118.0Q71 268 71 506Q71 717 217.5 868.0Q364 1019 572 1019Q654 1019 726.0 1000.5Q798 982 841 957V1284Q841 1321 826.0 1353.5Q811 1386 786 1404Q755 1426 708.5 1435.5Q662 1445 615 1449V1522L1155 1548L1170 1532V221Q1170 183 1182.5 157.0Q1195 131 1223 116Q1244 105 1284.5 100.0Q1325 95 1351 94ZM841 199V764Q834 787 821.5 815.0Q809 843 787 868Q767 889 733.5 905.0Q700 921 658 921Q558 921 494.0 808.0Q430 695 430 489Q430 408 441.5 343.5Q453 279 482 226Q511 173 556.5 143.0Q602 113 666 113Q727 113 767.0 136.5Q807 160 841 199Z' fill='%23FFFFFF'/%3E%3Ccircle cx='699' cy='662' r='45' fill='%23FFFFFF'/%3E%3Ccircle cx='824' cy='662' r='45' fill='%23FFFFFF'/%3E%3C/g%3E%3C/svg%3E">
<link rel="alternate" type="application/rss+xml" title="diar.ia.br — Feed RSS" href="https://diar.ia.br/feed.xml">
<meta property="og:type" content="website">
<meta property="og:site_name" content="diar.ia.br">
<meta property="og:locale" content="pt_BR">
<meta property="og:title" content="diar.ia.br — notícias de IA todo dia, em português">
<meta property="og:description" content="5 minutos diários pra se manter atualizado e usar melhor as IAs — resumo diário de IA, grátis, por e-mail.">
<meta property="og:url" content="https://diar.ia.br/">
<meta property="og:image" content="${HOME_OG_IMAGE_URL}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${HOME_OG_IMAGE_URL}">
<meta name="twitter:title" content="diar.ia.br — notícias de IA todo dia, em português">
<meta name="twitter:description" content="5 minutos diários pra se manter atualizado e usar melhor as IAs — resumo diário de IA, grátis, por e-mail.">
${renderAnalyticsHead()}
<style>
:root {
  --teal: ${COLORS.brand};
  --teal-deep: ${TEAL_DEEP};
  --ink: ${COLORS.ink};
  --ink-soft: ${INK_SOFT};
  --ink-faint: ${INK_FAINT};
  --paper: ${COLORS.paper};
  --paper-alt: ${COLORS.paperAlt};
  --rule: ${COLORS.rule};
}
* { box-sizing: border-box; }
body {
  font-family: 'Geist', -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  margin: 0; background: var(--paper); color: var(--ink); line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
a { color: inherit; text-decoration: none; }
.wrap { max-width: 1180px; margin: 0 auto; padding: 0 24px; }
h1, h2, h3 { font-family: Georgia, 'Times New Roman', serif; margin: 0; }
.mono { font-family: 'Geist Mono', 'JetBrains Mono', ui-monospace, monospace; }
.kicker { font-family: 'Geist Mono', 'JetBrains Mono', ui-monospace, monospace; font-size: 11px; text-transform: uppercase; letter-spacing: 0.16em; color: var(--ink-soft); }
.kicker--teal { color: var(--teal-deep); }
.rule { height: 1px; background: var(--ink); opacity: 0.18; border: 0; margin: 0; }
.rule--thick { height: 2px; opacity: 1; }

/* Logo (nav em si é o componente compartilhado renderSiteNav, #8497 — CSS
   embutido no próprio helper, não duplicado aqui) */
.logo-bar { padding: 18px 0; }
.logo { font-family: 'Geist', sans-serif; font-weight: 600; font-size: 20px; letter-spacing: -0.02em; }
.logo .dot { color: var(--teal); }
.btn { display: inline-block; padding: 9px 18px; border-radius: 999px; font-size: 13px; font-weight: 500; }
.btn-ink { background: var(--ink); color: var(--paper); }
.btn-outline { border: 1px solid var(--rule); color: var(--ink); }

/* Masthead */
.masthead { padding: 56px 0 48px; }
.masthead-meta { display: flex; justify-content: space-between; font-size: 11px; text-transform: uppercase; letter-spacing: 0.16em; color: var(--ink-soft); margin-bottom: 20px; flex-wrap: wrap; gap: 8px; }
.masthead h1 { font-size: clamp(48px, 11vw, 140px); line-height: 0.9; letter-spacing: -0.03em; font-weight: 500; text-align: center; margin: 20px 0 0; }
.masthead h1 .dot { color: var(--teal); font-weight: 400; }
.masthead-sub { display: flex; justify-content: space-between; align-items: flex-end; margin-top: 14px; flex-wrap: wrap; gap: 8px; }
.masthead-grid { display: grid; grid-template-columns: 1.05fr 1fr; gap: 48px; margin-top: 44px; align-items: start; }
.lede { font-family: Georgia, serif; font-size: clamp(18px, 2.4vw, 28px); line-height: 1.3; font-style: italic; }
.lede .accent { color: var(--teal-deep); font-style: normal; }

/* Signup pill (masthead + footer) — #6976: form real, mesma geometria da pill antiga */
.signup { display: block; margin-top: 14px; }
.signup-pill { display: flex; border: 1px solid var(--ink); border-radius: 999px; padding: 4px; background: var(--paper); overflow: hidden; }
.signup-input {
  flex: 1; min-width: 0; padding: 10px 16px; font-size: 14px; color: var(--ink);
  font-family: inherit; line-height: inherit; border: 0; outline: 0; background: transparent;
  appearance: none; -webkit-appearance: none;
}
.signup-input::placeholder { color: var(--ink-faint); opacity: 1; }
.signup-input:focus-visible { outline: 2px solid var(--teal-deep); outline-offset: -2px; border-radius: 999px; }
.signup-btn {
  background: var(--ink); color: var(--paper); padding: 10px 20px; border-radius: 999px;
  font-size: 14px; font-weight: 500; white-space: nowrap; border: 0; cursor: pointer;
  font-family: inherit; appearance: none; -webkit-appearance: none;
}
.signup-btn:focus-visible { outline: 2px solid var(--teal-deep); outline-offset: -3px; }
.signup-btn:disabled { opacity: 0.6; cursor: default; }
.signup--dark .signup-pill { border-color: rgba(244,239,226,0.3); background: transparent; }
.signup--dark .signup-input { color: rgba(244,239,226,0.92); }
.signup--dark .signup-input::placeholder { color: rgba(244,239,226,0.55); }
.signup--dark .signup-btn { background: var(--paper); color: var(--ink); }
.signup-label {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden;
  clip: rect(0,0,0,0); white-space: nowrap; border: 0;
}
.hp { position: absolute; left: -9999px; width: 1px; height: 1px; overflow: hidden; }
.signup-optin { display: flex; gap: 6px; align-items: flex-start; margin-top: 8px; font-size: 11px; line-height: 1.35; color: var(--ink-faint); }
.signup-optin input { margin-top: 2px; flex-shrink: 0; }
.signup-optin a { text-decoration: underline; text-underline-offset: 2px; }
.signup--dark .signup-optin { color: rgba(244,239,226,0.55); }
.signup-status { margin-top: 8px; font-size: 12px; display: none; }
.signup-status.ok { color: var(--teal-deep); display: block; }
.signup-status.err { color: ${ERROR_LIGHT}; display: block; }
.signup--dark .signup-status.ok { color: var(--paper); }
.signup--dark .signup-status.err { color: ${ERROR_DARK}; }
.signup-reassure { display: flex; gap: 16px; margin-top: 14px; font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--ink-faint); flex-wrap: wrap; }
.signup--dark + .signup-reassure { color: rgba(244,239,226,0.55); }

/* Feature */
.feature { padding: 56px 0; border-top: 1px solid var(--rule); border-bottom: 1px solid var(--rule); }
.feature-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 24px; flex-wrap: wrap; gap: 8px; }
.feature-title-link { display: block; }
.feature-title { font-size: clamp(28px, 5vw, 52px); line-height: 1.02; letter-spacing: -0.02em; font-weight: 500; }
.feature-title:hover { color: var(--teal-deep); }
.feature-dek { font-family: Georgia, serif; font-size: 18px; line-height: 1.45; color: var(--ink-soft); font-style: italic; margin-top: 20px; max-width: 62ch; }
/* #13324: D2/D3 em bullets — Georgia e --ink-soft como a linha fina; traço
   em tinta neutra (--ink-faint), nunca teal (teal só na .rule). */
.feature-deks, .archive-deks { list-style: none; padding: 0; font-family: Georgia, serif; color: var(--ink-soft); font-style: italic; }
.feature-deks li, .archive-deks li { position: relative; padding-left: 1.1em; }
.feature-deks li::before, .archive-deks li::before { content: "\\2013"; position: absolute; left: 0; color: var(--ink-faint); font-style: normal; }
.feature-deks { font-size: 18px; line-height: 1.45; margin: 20px 0 0; max-width: 62ch; }
.feature-deks li + li { margin-top: 6px; }
.feature-actions { display: flex; align-items: center; gap: 14px; margin-top: 28px; flex-wrap: wrap; }
.feature-grid { display: grid; grid-template-columns: 1.1fr 1fr; gap: 40px; align-items: center; }
.feature-media { display: block; }
.feature-media img { display: block; width: 100%; height: auto; border-radius: ${CARD_RADIUS}; }

/* Quiz de nível (#15179) */
.quiz { padding: 40px 0; border-top: 1px solid var(--rule); }
.quiz-box { display: flex; justify-content: space-between; align-items: center; gap: 24px; flex-wrap: wrap; }
.quiz-box h2 { font-size: clamp(24px, 4vw, 34px); font-weight: 500; letter-spacing: -0.02em; line-height: 1.1; margin: 10px 0 8px; }
.quiz-box p { font-size: 14px; line-height: 1.5; color: var(--ink-soft); margin: 0; max-width: 560px; }

/* Specials */
.specials { padding: 64px 0 72px; background: var(--paper-alt); border-top: 1px solid var(--rule); border-bottom: 1px solid var(--rule); }
.specials-head h2 { font-size: clamp(32px, 6vw, 56px); font-weight: 500; letter-spacing: -0.02em; line-height: 1; margin: 10px 0 32px; }
.specials-head h2 .accent { font-style: italic; color: var(--teal-deep); }
.specials-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
.special-card { padding: 30px; border: 1px solid var(--rule); background: var(--paper); display: flex; flex-direction: column; gap: 14px; border-radius: ${CARD_RADIUS}; }
.special-card--dark { background: var(--ink); color: var(--paper); border-color: var(--ink); }
.special-card h3 { font-size: 34px; font-weight: 500; letter-spacing: -0.02em; line-height: 1; }
.special-card p { font-size: 14px; line-height: 1.5; color: var(--ink-soft); margin: 0; }
.special-card--dark p { color: rgba(244,239,226,0.7); }
.special-card .btn { align-self: flex-start; }
.special-card--dark .btn-ink { background: var(--teal); color: var(--ink); }
.special-card p a { color: var(--teal); text-decoration: underline; text-underline-offset: 2px; }

/* Archive */
.archive { padding: 64px 0; }
.archive-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 12px; flex-wrap: wrap; gap: 8px; }
.archive-head h2 { font-size: clamp(28px, 5vw, 40px); font-weight: 500; letter-spacing: -0.02em; }
.archive-head a { font-size: 13px; text-decoration: underline; text-underline-offset: 4px; }
.archive-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 32px 28px; margin-top: 32px; }
.archive-card { display: flex; flex-direction: column; gap: 10px; border-radius: ${CARD_RADIUS}; }
/* Capa do card (#7011) — topo, mesma proporção 2:1 do crop de destaque
   (04-{d}-2x1.jpg, ver extractHeroImage/HomeFeedEntry.image).
   aspect-ratio + object-fit: cover (em vez de height: auto como
   .feature-media) porque aqui são até ~10 thumbnails pequenas lado a lado
   na mesma grade — sem uma proporção fixa, uma imagem com crop levemente
   diferente desalinharia a grade verticalmente entre colunas. */
.archive-media { display: block; }
.archive-media img { display: block; width: 100%; aspect-ratio: 2 / 1; object-fit: cover; border-radius: ${CARD_RADIUS}; }
.archive-meta { font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--ink-faint); }
.archive-meta a { color: inherit; text-decoration: none; }
.archive-meta a:hover { color: var(--teal-deep); text-decoration: underline; text-underline-offset: 3px; }
.archive-title { font-size: 20px; line-height: 1.15; letter-spacing: -0.01em; font-weight: 500; }
.archive-title a:hover { color: var(--teal-deep); }
.archive-dek { font-family: Georgia, serif; font-size: 13px; line-height: 1.4; color: var(--ink-soft); font-style: italic; margin: 0; }
.archive-deks { font-size: 13px; line-height: 1.4; margin: 0; }
.archive-deks li + li { margin-top: 3px; }

/* Vídeos (#13323) */
.videos { padding: 64px 0; }
.videos-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 12px; flex-wrap: wrap; gap: 8px; }
.videos-head h2 { font-size: clamp(28px, 5vw, 40px); font-weight: 500; letter-spacing: -0.02em; }
.videos-head a { font-size: 13px; text-decoration: underline; text-underline-offset: 4px; }
.videos-actions { margin-top: 32px; }
${VIDEO_GRID_CSS}

/* Temas (#6411) */
.topics { padding: 0 0 64px; }
.topics-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 12px; flex-wrap: wrap; gap: 8px; }
.topics-head h2 { font-size: clamp(28px, 5vw, 40px); font-weight: 500; letter-spacing: -0.02em; }
.topics-head a { font-size: 13px; text-decoration: underline; text-underline-offset: 4px; }
.topics-list { display: flex; flex-wrap: wrap; gap: 10px 12px; margin-top: 24px; }
.topics-list a { font-size: 14px; line-height: 1; padding: 10px 14px; border: 1px solid var(--rule); border-radius: 999px; color: var(--ink-soft); }
.topics-list a:hover { color: var(--teal-deep); border-color: var(--teal-deep); }

/* Faqs */
.faqs { padding: 64px 0; }
.faqs .wrap { display: grid; grid-template-columns: 1fr 1.4fr; gap: 48px; }
.faqs h2 { font-size: clamp(30px, 5vw, 44px); font-weight: 500; letter-spacing: -0.02em; margin-top: 10px; }
.faq-item { border-top: 1px solid var(--rule); padding: 20px 0; display: grid; grid-template-columns: 28px 1fr; gap: 14px; border-radius: ${CARD_RADIUS}; }
.faq-num { font-family: 'Geist Mono', monospace; font-size: 11px; color: var(--ink-faint); padding-top: 4px; }
.faq-q { font-size: 18px; font-weight: 500; }
.faq-a { font-size: 14px; line-height: 1.5; color: var(--ink-soft); margin: 8px 0 0; }

/* Footer */
.footer { padding: 56px 0 32px; background: var(--ink); color: var(--paper); }
.footer-top { display: grid; grid-template-columns: 1.1fr 1fr; gap: 48px; align-items: end; }
.footer-headline { font-size: clamp(32px, 6vw, 56px); line-height: 0.95; letter-spacing: -0.02em; font-weight: 500; }
.footer-headline .accent { font-style: italic; color: var(--teal); }
.footer-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.16em; color: rgba(244,239,226,0.6); }
.footer .rule { background: rgba(244,239,226,0.2); opacity: 1; margin-top: 48px; }
.footer-social { margin-top: 24px; color: var(--paper); }
.footer-bottom { display: flex; justify-content: space-between; margin-top: 20px; font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: rgba(244,239,226,0.55); flex-wrap: wrap; gap: 10px; }
.footer-bottom a { text-decoration: none; color: var(--teal); }
.footer-bottom a:hover { text-decoration: underline; }
.footer-bottom a + a { margin-left: 8px; }

@media (max-width: 860px) {
  .masthead-grid, .specials-grid, .faqs .wrap, .footer-top, .feature-grid { grid-template-columns: 1fr; }
  .archive-grid { grid-template-columns: repeat(2, 1fr); }
}
@media (max-width: 560px) {
  .archive-grid { grid-template-columns: 1fr; }
}
</style>
</head>
<body>
  <!-- #8497: menu global compartilhado (scripts/lib/shared/site-nav.ts) —
       antes disso este bloco era markup PRÓPRIO da home (único lugar do
       site com nav), com os mesmos 6 itens + CTA "Assinar" escritos à mão
       (histórico: #8353 item 2 — "Edições" aponta pro índice do PRÓPRIO
       apex; #7915 — "Apoiar" como link secundário, "Assinar" como único
       CTA primário; #6978 itens 2/3 — decisão de NÃO ter "Entrar"/busca,
       ver rationale no PR original #6995/#6978, preservado no histórico do
       módulo compartilhado). A logo (renderWordmark()) fica FORA do
       componente compartilhado — só a home a repete junto da nav; as
       demais páginas têm cabeçalho próprio. -->
  <div class="logo-bar"><div class="wrap"><div class="logo">${renderWordmark()}</div></div></div>
  ${renderSiteNav({ inheritHostTokens: true })}

  <header class="masthead" id="masthead">
    <div class="wrap">
      <!-- #7010 achado 4: par esquerda/direita nas 2 réguas, mesma estrutura
           da home Beehiiv (diaria.beehiiv.com) — layout é escopo desta PR, a
           COPY é decisão do editor, então os 4 textos abaixo são os da
           própria Beehiiv (transcritos ao vivo pelo editor), não inventados
           aqui. .masthead-meta/.masthead-sub já eram display:flex;
           justify-content:space-between antes desta mudança — só tinham 1
           filho cada, então o espaço vazio à direita nunca aparecia. -->
      <div class="masthead-meta">
        <span class="mono">NOTÍCIAS · PESQUISAS · TENDÊNCIAS · TUTORIAIS</span>
        <span class="mono">DE SEGUNDA A SEXTA</span>
      </div>
      <hr class="rule rule--thick">
      <h1>${renderWordmark()}</h1>
      <div class="masthead-sub">
        <span class="kicker">A IA JÁ ESTÁ MUDANDO O SEU TRABALHO.</span>
        <span class="kicker">MELHOR SABER USAR.</span>
      </div>
      <hr class="rule rule--thick">
      <div class="masthead-grid">
        <p class="lede">Um resumo diário das principais pesquisas, notícias, tendências e insights — para ler em 5 minutos, se manter atualizado e usar IA <span class="accent">melhor</span>.</p>
        <div>
          <span class="kicker kicker--teal">Comece a receber hoje</span>
          ${renderSignupForm({ id: "masthead-form" })}
          <div class="signup-reassure">
            <span>✓ Seg–Sex</span><span>✓ 5 min</span><span>✓ Cancelar quando quiser</span>
          </div>
        </div>
      </div>
    </div>
  </header>

  <section class="feature" id="feature">
    <div class="wrap">
      <div class="feature-head">
        <span class="kicker kicker--teal">● Edição de hoje</span>
      </div>
      ${featureHtml}
    </div>
  </section>
${videosSection}${renderHomeQuizSection()}
  <section class="specials" id="specials">
    <div class="wrap">
      <div class="specials-head">
        <span class="kicker kicker--teal">Cadernos especiais · curadoria contínua</span>
        <h2>O que <span class="accent">não cabe</span> em 5 minutos.</h2>
      </div>
      <!-- #7022 itens 1/5/6: título numa linha só (sem quebra) e sem
           itálico/teal — decisão do editor no triage da issue (item 5): a
           Beehiiv usa itálico/teal na 2ª metade do título e quebra em duas
           linhas, mas o editor preferiu texto plano numa linha só (mantém
           o span class=accent em "Cursos" sem NENHUMA regra CSS escopada a
           special-card h3 accent — é inerte de propósito, não um esqueleto
           de itálico/teal esquecido). Os 2 cards seguem caixa fechada com
           kicker (item 6, decisão do editor: manter a NOSSA versão, não a
           da Beehiiv, que deixa "Livros" solto sem card). O bug de
           acessibilidade do item 1 (quebra de linha sem espaço grudava as
           palavras no texto extraído) segue corrigido — só que aqui a
           correção é REMOVER a quebra de linha (não mais duas linhas), não
           adicionar espaço antes dela. -->
      <div class="specials-grid">
        <div class="special-card">
          <span class="kicker kicker--teal">● Lista aberta</span>
          <h3>Livros sobre IA.</h3>
          <p>Iniciantes, profissionais e quem quer ir a fundo — curadoria contínua por nível, autor e ano de publicação.</p>
          <a class="btn btn-ink" href="https://livros.diar.ia.br/">Acessar a estante completa</a>
        </div>
        <div class="special-card special-card--dark">
          <span class="kicker" style="color: var(--teal)">● Para assinantes</span>
          <h3>Cursos <span class="accent">sobre IA.</span></h3>
          <p>Selecionados entre os melhores cursos sobre IA. Atualizamos toda semana.</p>
          <p>Nova aula da diar.ia.br: <a href="/produto/conteudo-autentico">Conteúdo Autêntico com IA</a>.</p>
          <a class="btn btn-ink" href="https://cursos.diar.ia.br/">Ver todos os cursos</a>
        </div>
      </div>
    </div>
  </section>

  <section class="archive" id="archive">
    <div class="wrap">
      <div class="archive-head">
        <h2>Edições anteriores</h2>
        <a href="/archive">Ver todas as edições</a>
      </div>
      <hr class="rule">
      <div class="archive-grid">
${archiveCards}
      </div>
    </div>
  </section>

  <section class="topics" id="topics">
    <div class="wrap">
      <div class="topics-head">
        <h2>Por tema</h2>
        <a href="https://arquivo.diar.ia.br/">Ver arquivo completo</a>
      </div>
      <hr class="rule">
      <div class="topics-list">
${topicLinks}
      </div>
    </div>
  </section>

  <section class="faqs" id="faqs">
    <div class="wrap">
      <div>
        <span class="kicker">Antes de assinar</span>
        <h2>Perguntas <br>frequentes.</h2>
      </div>
      <div>
${faqItems}
        <hr class="rule">
      </div>
    </div>
  </section>

  <footer class="footer" id="footer">
    <div class="wrap">
      <div class="footer-top">
        <div class="footer-headline">5 minutos. <br><span class="accent">Toda manhã.</span></div>
        <div>
          <span class="footer-label">Assine grátis</span>
          ${renderSignupForm({ id: "footer-form", onDark: true })}
          <div class="signup-reassure">
            <span>Seg–Sex · 8h</span><span>Sem spam</span><span>Cancele quando quiser</span>
          </div>
        </div>
      </div>
      <hr class="rule">
      <div class="footer-social">${renderSiteSocialIcons()}</div>
      <div class="footer-bottom">
        <span>&copy; ${new Date().getUTCFullYear()} diar.ia.br · São Paulo, Brasil</span>
        <span>${renderSiteFooterLinks()}</span>
      </div>
    </div>
  </footer>
  <script>
  // #6427: repassa a query string ATUAL (UTM da Clarice News, tráfego pago,
  // etc — ver withClariceUtm em scripts/lib/mensal/monthly-render.ts) pro
  // CTA "Assinar" do nav antes de o visitante clicar. Um anchor
  // href="/assinar" estático NUNCA carrega o utm_source=... da URL atual
  // sozinho (resolução de URL relativa não herda query de referência
  // absoluta-por-path) — sem isto, a atribuição morreria aqui mesmo com a
  // página /assinar (workers/site/public/assinar/) pronta pra recebê-la.
  // #6976: os 2 pills de masthead/footer deixaram de ser anchors (viraram
  // <form>, ver signupFormScript() logo abaixo) — este bloco agora só toca
  // o CTA do nav, que continua um link simples pra /assinar.
  (function () {
    if (!window.location.search) return;
    var ctas = document.querySelectorAll('a[href="/assinar"]');
    for (var i = 0; i < ctas.length; i++) {
      ctas[i].setAttribute("href", "/assinar" + window.location.search);
    }
  })();
  </script>
${signupFormScript()}
</body>
</html>
`;
}
