/**
 * seo-meta.ts (#3106)
 *
 * Bloco <head> de SEO/compartilhamento compartilhado entre as páginas públicas
 * estáticas da diar.ia.br geradas por script (`build-cursos-page.ts`,
 * `build-livros-page.ts`, `hub-page.ts`, `render-archive.ts`). Cada página tem
 * title/description próprios; `renderSeoMeta` monta description + Open Graph +
 * Twitter card + canonical + favicon (SVG inline via data-URI — zero asset
 * externo, zero custo) + og:image opcional (abaixo) + feed RSS opcional
 * (abaixo).
 *
 * **og:image/twitter:image — decisão #3106 REABERTA em #5131 (12/ago/2026).**
 * A decisão original (permanece documentada aqui pra não se perder o
 * histórico) foi omitir os dois: nenhuma das 3 páginas afetadas na época
 * (cursos, livros, poll leaderboard) tinha asset de marca estático
 * versionado no repo, e gerar uma imagem nova estava fora de escopo (custo +
 * dependência de serviço externo, contra zero-custo-recorrente do
 * CLAUDE.md). As DUAS premissas que embasaram isso caducaram: `sharp` já é
 * dependência do repo, e o pipeline diário gera e hospeda capas 1600×800
 * (`data/editions/{ed}/_internal/06-public-images.json` → `images.cover.url`)
 * todo dia — o asset que faltava em #3106 já existe como subproduto de
 * outro trabalho. Decisão do #5131: emitir `og:image`/`twitter:image`
 * QUANDO uma imagem estiver disponível (parâmetro `image`, opcional — ver
 * `SeoMetaOptions.image` abaixo), com `twitter:card=summary_large_image` no
 * lugar de `summary`. Omitir `image` preserva o comportamento antigo
 * byte-a-byte (nenhum teste de `seo-meta.test.ts`/`poll-*` que já passava
 * sem passar `image` deveria mudar). **`especial.diar.ia.br` já emite
 * `og:image` desde antes (#5126) — mas por um caminho PARALELO, HTML
 * estático commitado à mão (`workers/artigos/public/2026/o-agente/index.html`),
 * sem passar por este módulo.** Registrado aqui porque, sem essa nota, a
 * próxima sessão que ler este docstring concluiria que ninguém no projeto
 * emite `og:image` — o que já era falso antes mesmo do #5131.
 *
 * Continua não usando o favicon SVG data-URI como og:image — a mesma
 * limitação de sempre (unfurlers fazem GET HTTP(S) separado na URL
 * declarada; `data:` URI não é uma URL buscável nesse sentido) segue valendo
 * pro favicon, só não é mais a única imagem disponível.
 */

// #8978: os 2 bootstraps de sinal first-party da Meta ficam junto do
// container GTM em renderAnalyticsHead() abaixo — ver docstring lá.
import { visitorIdBootstrapJs } from "./visitor-id.ts";
import { metaFbcBootstrapJs } from "./meta-fbc-bootstrap.ts";

/**
 * Container GTM único, compartilhado por todos os hosts servidos por Worker
 * deste repo — GA4, pixel Meta e tag de conversão do Google Ads são
 * gerenciados DENTRO do container (há precedente em produção: a tag `lintrk`
 * do LinkedIn), então uma única constante aqui cobre as 3 plataformas sem
 * precisar de redeploy quando uma delas muda.
 */
export const GTM_CONTAINER_ID = "GTM-TC8C65ZN";

/**
 * Monta o snippet `<script>` do container GTM (#5498) — a mesma tag que já
 * roda na home (`diar.ia.br`, campo nativo do Beehiiv, fora deste repo), pra
 * que os hosts servidos por Worker (`arquivo`, `livros`, `cursos`,
 * `especial`, `eia`) também emitam PageView rastreável. Chamar ao lado de
 * `renderSeoMeta()` em todo `<head>` — inclusive nas 3 páginas que não
 * passam por `renderSeoMeta()` (`render-app.ts`, `render-privacy.ts`,
 * `gate-page.ts`). Emite só o container (nada de tags soltas de GA4/Meta/
 * conversão — essas vivem dentro do container no console do GTM).
 *
 * `includeFbcBootstrap` (default `true`, #8978/#8983): `/confirmada`
 * (`confirmado-page.ts`) passa `false` — o racional de por que
 * `gclid`/`fbclid`/`msclkid`/`li_fat_id` não se aplicam àquela página
 * (bloco `#8387` no topo de `confirmado-page.ts`) vale igualmente pro
 * bootstrap de `_fbc`: o clique que alcança `/confirmada` é o de
 * confirmação DENTRO DO E-MAIL, nunca um clique de anúncio com `fbclid` na
 * URL — gravar o bootstrap ali só adicionaria uma referência morta a
 * `fbclid` sem nenhum cenário em que ele dispare.
 */
export function renderAnalyticsHead(options?: { includeFbcBootstrap?: boolean }): string {
  const includeFbcBootstrap = options?.includeFbcBootstrap ?? true;
  return (
    `<script>${visitorIdBootstrapJs()}</script>` +
    (includeFbcBootstrap ? `<script>${metaFbcBootstrapJs()}</script>` : "") +
    `<script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer','${GTM_CONTAINER_ID}');</script>`
  );
}

/**
 * Nome do evento de `dataLayer` que sinaliza cadastro concluído (#7358).
 * Não é um nome novo/inventado — é o contrato JÁ documentado em
 * `docs/gtm-signup-tracking-setup.md` (#5546): o trigger GTM "CE - Cadastro
 * Concluido (signedUp)" (Custom Event, filtro `{{_event}} equals 'signedUp'`)
 * já existe no material de importação daquela issue, espelhando o contrato
 * que a Beehiiv (Website Builder legado) documentava (`signedUp` +
 * `eventProps.email`). Reusar o mesmo nome aqui deixa esse trigger já
 * desenhado funcionar pros nossos próprios forms sem precisar de um 2º
 * trigger/reimportação de container — só falta repontar a tag de conversão
 * do Google Ads pra ele (ação do editor, fora do escopo desta issue).
 */
export const SIGNUP_CONVERSION_EVENT_NAME = "signedUp";

/**
 * #8572 — chave, dentro de `eventProps`, que carrega o `event_id` da Meta
 * CAPI pro `dataLayer`.
 *
 * É o NOME DO CONTRATO com o GTM: a variável de camada de dados que a tag
 * do Meta Pixel lê no campo "Event ID" precisa ser exatamente
 * `eventProps.event_id`. Trocar esta string sem repontar a variável no
 * painel quebra a dedup em silêncio — a tag volta a disparar sem `eventID`
 * e a Meta reconta o cadastro que a CAPI já mandou (foi esse exato estado
 * que a #8572 mediu: 2,4x).
 *
 * `event_id` (snake_case) e não `eventId`: é o nome do campo na CAPI, e a
 * variável do GTM fica legível ao lado do payload server-side na hora de
 * conferir os dois no Events Manager.
 *
 * **Superfície que isto amplia, de propósito:** o valor é o SHA-256 de
 * (e-mail normalizado, dia UTC) e, a partir do #8572, deixa de circular só
 * server→Meta e passa a viver no `window.dataLayer` — legível por QUALQUER
 * tag do container, não só a do Meta. O que limita o dano: (a) é um hash
 * distinto do `em` que vai pra Meta (`sha256(email)` puro), e a fórmula com
 * prefixo não permite derivar um do outro; (b) o servidor só o devolve pro
 * e-mail que o próprio chamador submeteu, então não há lookup de e-mail
 * alheio. Ainda assim é um identificador estável por (pessoa, dia) exposto
 * a terceiros do container — se um dia entrar um vendor não confiável no
 * `GTM-TC8C65ZN`, este é um dos campos a reavaliar.
 */
export const SIGNUP_CONVERSION_EVENT_ID_KEY = "event_id";

/**
 * Snippet JS que empurra o evento de conversão pro `dataLayer` no SUCESSO
 * (200 + `ok`) de um cadastro (#7358) — o gatilho vivo das tags de conversão
 * (Google Ads/Meta/Microsoft) era Form Submission por RegEx dos Form IDs do
 * Website Builder da Beehiiv, mortos desde o cutover do apex (26/08); nenhum
 * form deste repo emitia `dataLayer.push` nenhum. `emailExpr` é uma
 * expressão JS (não uma string estática) que resolve pro e-mail já validado
 * no escopo de onde o snippet é inlined (ex: a variável local `email` de
 * cada form). Pro `dataLayer` vai só o SHA-256 dele (`SHA256_EMAIL_JS`,
 * #16371), nunca o texto claro — nunca chamar isto no sucesso de uma VERIFICAÇÃO (ex:
 * `/gate/verify` em `workers/cursos/src/gate-page.ts`), só no sucesso de um
 * CADASTRO novo (`/gate/subscribe`, `/jogar/subscribe` etc.) — ver decisão
 * do editor na #7358 item 2 (verificação de assinante já ativo não é
 * conversão nova). `window.dataLayer = window.dataLayer || []` reproduz o
 * mesmo guard do próprio snippet do GTM (`renderAnalyticsHead`) — necessário
 * porque nem toda página que chama isto carrega o GTM ANTES deste script
 * (ordem de carregamento não é garantida, e a `/assinar` do apex não tinha
 * GTM nenhum até esta issue). O `try/catch` envolvendo o `push` (achado do
 * fleet review pré-merge da #7358/#7361) garante que uma falha na tracking
 * (ex: extensão de privacidade que congela `window.dataLayer`, script de
 * terceiro hostil) nunca vaze pro `.catch()` genérico do form — que foi
 * escrito só pra erro de rede — e faça o usuário ver "Erro de conexão" com o
 * cadastro já tendo sido feito com sucesso no servidor.
 *
 * `eventIdExpr` (#8572) é outra expressão JS, resolvida no mesmo escopo, que
 * dá o `event_id` que o handler do cadastro acabou de usar no evento
 * server-side (ele vem no corpo da resposta 200 — `r.body.event_id` /
 * `r.data.event_id`). É o que permite a Meta deduplicar o pixel contra a
 * CAPI; sem ele a Meta conta o MESMO cadastro duas vezes, medido em
 * 20/09/2026 como 2,4x os cadastros reais. **Obrigatório de propósito**: o
 * compilador é o único guard que impede um form novo de nascer sem ele —
 * um `event_id` faltando não quebra nada visível, só volta a inflar o
 * painel em silêncio. Valor `undefined` (CAPI não configurada, resposta sem
 * o campo) é degradação limpa — mas não porque a chave suma: isto é um
 * objeto-literal JS, não um `JSON.stringify`, então `event_id: undefined`
 * CONTINUA no objeto. O que resolve é o outro lado: uma variável de camada
 * de dados do GTM apontada pra uma chave de valor `undefined` se comporta
 * como não-setada, o campo Event ID fica vazio e a tag dispara sem
 * `eventID`, exatamente como antes desta issue.
 */
export function pushSignupConversionEventJs(emailExpr: string, eventIdExpr: string): string {
  return `try { var emHash = (${SHA256_EMAIL_JS})(${emailExpr}); } catch (e) {} try { window.dataLayer = window.dataLayer || []; window.dataLayer.push({ event: ${JSON.stringify(SIGNUP_CONVERSION_EVENT_NAME)}, eventProps: { email: emHash, ${SIGNUP_CONVERSION_EVENT_ID_KEY}: ${eventIdExpr} } }); } catch (e) {}`;
}

/**
 * Função JS (ES5, uma linha): SHA-256 hex do e-mail em minúsculas e sem
 * espaços nas pontas, o formato que o `em` do Meta Pixel aceita já em hash
 * (#16371). Escrita à mão porque precisa ser SÍNCRONA: `crypto.subtle` é
 * assíncrono e o `/gate/subscribe` do cursos redireciona logo depois do push,
 * o que perderia a conversão. As constantes K/H são derivadas dos primos em
 * vez de tabeladas.
 */
export const SHA256_EMAIL_JS =
  "function (s) { var m = unescape(encodeURIComponent(String(s).trim().toLowerCase())), l = m.length, w = [], h = [], k = [], n = 2, c = 0, i, j, p, a, x, y; " +
  "var f = function (v) { return ((v - Math.floor(v)) * 4294967296) | 0; }, r = function (v, b) { return (v >>> b) | (v << (32 - b)); }; " +
  "for (; c < 64; n++) { for (p = 2; p * p <= n && n % p; p++) {} if (p * p > n) { if (c < 8) h[c] = f(Math.sqrt(n)); k[c++] = f(Math.pow(n, 1 / 3)); } } " +
  "for (i = 0; i < l; i++) w[i >> 2] |= m.charCodeAt(i) << (24 - (i % 4) * 8); " +
  "w[l >> 2] |= 128 << (24 - (l % 4) * 8); n = (((l + 8) >> 6) + 1) * 16; for (i = (l >> 2) + 1; i < n; i++) w[i] |= 0; w[n - 1] = l * 8; " +
  "for (j = 0; j < n; j += 16) { var q = w.slice(j, j + 16); a = h.slice(0); " +
  "for (i = 0; i < 64; i++) { if (i > 15) { x = q[i - 15]; y = q[i - 2]; q[i] = (q[i - 16] + (r(x, 7) ^ r(x, 18) ^ (x >>> 3)) + q[i - 7] + (r(y, 17) ^ r(y, 19) ^ (y >>> 10))) | 0; } " +
  "x = (a[7] + (r(a[4], 6) ^ r(a[4], 11) ^ r(a[4], 25)) + ((a[4] & a[5]) ^ (~a[4] & a[6])) + k[i] + q[i]) | 0; " +
  "y = ((r(a[0], 2) ^ r(a[0], 13) ^ r(a[0], 22)) + ((a[0] & a[1]) ^ (a[0] & a[2]) ^ (a[1] & a[2]))) | 0; " +
  "a.pop(); a.unshift((x + y) | 0); a[4] = (a[4] + x) | 0; } " +
  "for (i = 0; i < 8; i++) h[i] = (h[i] + a[i]) | 0; } " +
  "for (x = '', i = 0; i < 8; i++) x += ('0000000' + (h[i] >>> 0).toString(16)).slice(-8); return x; }";

export interface SeoMetaOptions {
  /** Título da página — reusado em og:title / twitter:title. */
  title: string;
  /** Descrição curta (~150-160 chars ideal) — usada em <meta name="description">, og:description, twitter:description. */
  description: string;
  /** URL absoluta canônica desta página (http/https). */
  url: string;
  /** og:site_name. Default "diar.ia.br". */
  siteName?: string;
  /** og:locale. Default "pt_BR". */
  locale?: string;
  /**
   * Imagem de compartilhamento (#5131) — QUANDO presente, emite
   * `og:image`/`twitter:image` (+ `og:image:width`/`og:image:height` se
   * `width`/`height` vierem) e troca `twitter:card` de `summary` pra
   * `summary_large_image`. `url` precisa ser http(s) buscável por unfurler
   * (nunca um `data:` URI — ver nota do módulo). Omitido (default):
   * comportamento idêntico a antes do #5131 — sem og:image/twitter:image,
   * `twitter:card=summary`.
   */
  image?: {
    url: string;
    width?: number;
    height?: number;
  };
  /**
   * Feed RSS/Atom desta página (#5127) — QUANDO presente, declara
   * `<link rel="alternate" type="application/rss+xml">` no `<head>`, pra
   * leitores/agregadores descobrirem o feed sem depender só do
   * `robots.txt`. Omitido (default): nenhum `<link rel="alternate">` é
   * emitido — comportamento idêntico a antes do #5127.
   */
  feed?: {
    url: string;
    /** `title` do `<link>` — texto que o leitor de feed mostra na lista de
     * assinaturas. Default: "{siteName} — Feed RSS". */
    title?: string;
  };
  /**
   * `og:type` (#8352) — `"website"` (default, preserva o comportamento de
   * todo caller anterior a esta opção) ou `"article"` pra página de
   * conteúdo (edição da newsletter, post) que quer `article:published_time`.
   */
  type?: "website" | "article";
  /**
   * `article:published_time` (#8352) — data ISO (YYYY-MM-DD ou datetime
   * completo) da publicação. Só emitido quando `type === "article"` E este
   * valor está presente; omitido por padrão (nenhum caller antes do #8352
   * precisava, e a tag não faz sentido em `og:type=website`).
   */
  articlePublishedTime?: string;
}

function escAttr(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Favicon SVG inline (data-URI, sem asset externo versionado): marca "d.." em
 * branco num CÍRCULO teal (#00A0A0), transparente fora do círculo — teal é
 * visível em qualquer tab (claro/escuro). É a composição canônica do avatar
 * (ver diaria-design `guidelines/avatar-proportion.md`): "d" como <path>
 * outlined do Georgia (font-independent — não depende da fonte instalada),
 * haste centrada no círculo, 2 pontos REDONDOS equidistantes, proporção 1.2×.
 * Reusado como `<link rel="icon">`. Trocar o favicon faz o browser tratar como
 * página diferente no histórico/tabs — mudança intencional (proporção 1.2×).
 */
export const FAVICON_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1080 1080'%3E%3Ccircle cx='540' cy='540' r='540' fill='%2300A0A0'/%3E%3Cg transform='translate(540 540) scale(1.2000) translate(-540 -540)'%3E%3Cpath transform='translate(310 700) scale(0.229492 -0.229492)' d='M1351 21 858 -8 843 6V98L836 100Q787 47 703.5 7.5Q620 -32 535 -32Q333 -32 202.0 118.0Q71 268 71 506Q71 717 217.5 868.0Q364 1019 572 1019Q654 1019 726.0 1000.5Q798 982 841 957V1284Q841 1321 826.0 1353.5Q811 1386 786 1404Q755 1426 708.5 1435.5Q662 1445 615 1449V1522L1155 1548L1170 1532V221Q1170 183 1182.5 157.0Q1195 131 1223 116Q1244 105 1284.5 100.0Q1325 95 1351 94ZM841 199V764Q834 787 821.5 815.0Q809 843 787 868Q767 889 733.5 905.0Q700 921 658 921Q558 921 494.0 808.0Q430 695 430 489Q430 408 441.5 343.5Q453 279 482 226Q511 173 556.5 143.0Q602 113 666 113Q727 113 767.0 136.5Q807 160 841 199Z' fill='%23FFFFFF'/%3E%3Ccircle cx='699' cy='662' r='45' fill='%23FFFFFF'/%3E%3Ccircle cx='824' cy='662' r='45' fill='%23FFFFFF'/%3E%3C/g%3E%3C/svg%3E";

/**
 * Monta o bloco de tags `<head>` de SEO/compartilhamento. Pure — devolve uma
 * string pronta pra interpolar dentro de `<head>...</head>`, entre `<title>`
 * e `<style>`. Ver nota do módulo sobre `image`/`feed` (opcionais, #5131/#5127)
 * e a ausência de og:image/twitter:image quando `image` não é passado.
 */
export function renderSeoMeta(opts: SeoMetaOptions): string {
  const {
    title,
    description,
    url,
    siteName = "diar.ia.br",
    locale = "pt_BR",
    image,
    feed,
    type = "website",
    articlePublishedTime,
  } = opts;
  const t = escAttr(title);
  const d = escAttr(description);
  const u = escAttr(url);
  const imageTags = image
    ? `\n<meta property="og:image" content="${escAttr(image.url)}">` +
      (image.width ? `\n<meta property="og:image:width" content="${image.width}">` : "") +
      (image.height ? `\n<meta property="og:image:height" content="${image.height}">` : "") +
      `\n<meta name="twitter:image" content="${escAttr(image.url)}">`
    : "";
  const feedTag = feed
    ? `\n<link rel="alternate" type="application/rss+xml" title="${escAttr(feed.title ?? `${siteName} — Feed RSS`)}" href="${escAttr(feed.url)}">`
    : "";
  // #8352: article:published_time só faz sentido junto de og:type=article, e
  // só quando a data resolveu (nunca escrever a tag com valor ausente).
  const articleTag =
    type === "article" && articlePublishedTime
      ? `\n<meta property="article:published_time" content="${escAttr(articlePublishedTime)}">`
      : "";
  return `<meta name="description" content="${d}">
<link rel="canonical" href="${u}">
<link rel="icon" href="${FAVICON_DATA_URI}">${feedTag}
<meta property="og:type" content="${escAttr(type)}">
<meta property="og:site_name" content="${escAttr(siteName)}">
<meta property="og:locale" content="${escAttr(locale)}">
<meta property="og:title" content="${t}">
<meta property="og:description" content="${d}">
<meta property="og:url" content="${u}">${imageTags}${articleTag}
<meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}">
<meta name="twitter:title" content="${t}">
<meta name="twitter:description" content="${d}">`;
}
