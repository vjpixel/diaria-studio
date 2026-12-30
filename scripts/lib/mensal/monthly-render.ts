/**
 * monthly-render.ts (#1844 — extraído de publish-monthly.ts)
 *
 * Camada de APRESENTAÇÃO do digest mensal: markdown → HTML do email Brevo.
 * Funções puras (string in → string out), sem I/O — escHtml, render* por
 * seção, parsing de labels (splitByLabels/parseHeaderChunk/normalizeLabel) e
 * draftToEmail (orquestra o render do draft inteiro). publish-monthly.ts
 * re-exporta pra back-compat (testes importam por nome) e o main() importa
 * draftToEmail pra montar a campanha.
 *
 * #1936: cores e fontes vêm do design system canônico (vjpixel/diaria-design)
 * via scripts/lib/design-tokens.ts — valores inline (email não suporta var()).
 * Paleta de 4 cores (ink·bege·papel·teal); texto sempre ink (sem cinzas). Serif
 * Georgia (email-safe), sans Geist. Teal = acento (links/kickers/marcas) + réguas
 * (decisão editorial #1936). Shell bege #EBE5D0, card papel #FBFAF6.
 */
import { COLORS, FONTS } from "../shared/design-tokens.ts"; // #1936
export { escHtml } from "../html-escape.ts"; // #1990: re-export for back-compat callers
import { escHtml } from "../html-escape.ts"; // #1990: local usage
import { applyWordJoiner } from "../word-joiner.ts"; // #2018 — shared helper (refs #2048)
import { applyBrandWordmark, breakBrandDomainAutolink } from "../shared/brand-wordmark.ts"; // wordmark diar.ia.br, mesmo da diária (#3181) — movido pra shared/ no #4797 (extraído de newsletter-render-html.ts, que agora só re-exporta por back-compat)
import { tealDot } from "../shared/email-components.ts"; // #3269 — extraído de newsletter-render-html.ts pra shared/ (era o mesmo import cruzado ad-hoc do applyBrandWordmark acima; ponto ● teal, #3181)
import { decideBoldLinkFusion, scanBalancedParenClose } from "../shared/markdown-primitives.ts"; // #7126 — item 6 do plano do #3269, antes duplicado aqui; decisão de bold-link desde o #14056
import { parseSocialInviteIcons, renderSocialInviteIconsHtml } from "../shared/encerramento-snippet.ts"; // #11483 — convite social com ícones, mesmo render da diária
import { buildMensalStyleBlock } from "../shared/newsletter-styles.ts"; // #2635 — CSS base compartilhado
import { EMAIL_DARK_MODE_ENABLED, emailColorSchemeMetaTags, emailDarkModeRules, emailLightOnlyRootRule, markEmailDarkMode } from "../shared/email-dark-mode.ts"; // #13525 modo escuro; desligado no #14834
import { imageCreditCaption, imageToolNameFromCaption, GENERIC_IMAGE_TOOL, IMAGE_TOOL_PLACEHOLDER } from "../shared/image-tool-name.ts"; // #10826 — mesmo mapa slug → ferramenta da diária
import { editionToolName, EDITION_TOOL_PLACEHOLDER } from "../shared/edition-tool-name.ts"; // #17957
import type { Brand } from "../shared/poll-core.ts"; // #7633 — fonte única do vocabulário de brand (só o TIPO, sem runtime do worker)
// #4040/#4041: fonte única dos valores de UTM + composição do sufixo de posição.
import {
  MENSAL_UTM_SOURCE,
  MENSAL_UTM_MEDIUM,
  buildMensalCampaign,
  slugifySecao,
} from "../shared/utm-registry.ts";
import {
  DIARIA_FACEBOOK_PAGE_URL,
  DIARIA_LINKEDIN_PAGE_URL,
  DIARIA_INSTAGRAM_URL,
  DIARIA_THREADS_URL,
  DIARIA_X_URL, // #4829
  DIARIA_YOUTUBE_SUBSCRIBE_URL, // #4829, #12069
  DIARIA_EIA_URL, // #3904
} from "../canonical-urls.ts"; // #2645/#2790 — reusa as URLs canônicas (mesmas que a diária)

const INK = COLORS.ink; // --ink #171411 (todo o texto)
const BRAND = COLORS.brand; // --brand #00A0A0
const TEAL = BRAND; // alias dos templates (acento + régua)
// #1955: e-mail mensal BRANCO (override email-only, espelha o diário #1943/#1945).
// O token canônico --paper (#FBFAF6) segue em design-tokens.ts pra web; só o
// render do e-mail usa branco. SHELL (página) idem. BEGE (boxes/régua) fica.
const PAPER = "#FFFFFF"; // #1955 card branco (era COLORS.paper #FBFAF6)
const SHELL = "#FFFFFF"; // #1955 página branca (era COLORS.paperAlt #EBE5D0)
const BEGE = COLORS.paperAlt; // --paper-alt #EBE5D0 (boxes recuados / É IA? / réguas — contraste, mantido)
const FONT_SERIF = FONTS.serif; // Georgia — manchetes/títulos (corpo é sans Geist, #2599)
const FONT_SANS = FONTS.sans; // Geist (labels/kickers)

// #3183: porta pra mensal as 2 constantes que a diária extraiu no PR#3182
// (Refs #3104) pra eliminar micro-drifts de token sem motivo funcional.
// LS_LABEL ("2px") — letter-spacing de labels uppercase (kicker, "O fio
// condutor", legenda de hero, "Acesse nossas curadorias:", "Clarice ×
// diar.ia.br", "Siga a Clarice × diar.ia.br") variava 1px/1.5px/2px na mensal —
// mesmo drift que a diária tinha antes do PR#3182. Canonicalizado no mesmo
// valor da diária (2px) para paridade visual entre os 2 produtos — nenhum
// dos usos aqui é ancorado por regex externo (diferente do kicker da diária,
// que build-link-ctr.ts lê via KICKER_TD_OPEN_SRC).
const LS_LABEL = "2px";
// PAD_BOX_OUTLINE ("24px 28px") — padding do box "contorno" (fundo PAPER +
// borda BEGE 1px), usado só pela caixa "O fio condutor" (boxFor, abaixo).
// Era 22px 26px, 2px de drift vs o valor canônico da diária (mesmo box
// "contorno" em renderWhyBoxInner/renderErroIntencionalReveal). NÃO se aplica
// aos boxes "painel" da mensal (fundo BEGE preenchido — renderClariceBox,
// renderEncerramento, renderEia), que já usam 24px 28px como literal e não
// são o mesmo estilo estrutural (sem borda, sem "contorno") — mesma distinção
// que a diária mantém entre os 2 estilos de box.
const PAD_BOX_OUTLINE = "24px 28px";

/** Strip backslash escapes do export Drive (`\!` `\&` `\[` `\]`). */
export function stripBackslashEscapes(s: string): string {
  return s.replace(/\\([!&\[\]])/g, "$1");
}

/**
 * Renderiza um trecho de texto FORA de link: escapa HTML, depois `**bold**` e
 * `*italic*`. Bold roda primeiro — a regex de bold consome os `**`, então a de
 * italic (1 asterisco, com lookaround anti-`**`) não os repega.
 *
 * #1917: a regex de italic exige conteúdo **flanqueado por não-espaço**
 * (`*x*`, não `* x *`). A versão solta portada da diária (`\*([^*\n]+?)\*`)
 * transformava em itálico qualquer par de `*` avulsos numa linha — e a mensal
 * carrega conteúdo cheio deles que a diária não tem: rodapés de produto no
 * RADAR/USE MELHOR (`5GB* (*com anúncios)`), tutoriais de CLI/glob do
 * Laboratório Clarice (`*.json`), multiplicação (`palavras * 1.3 * margem`).
 * O flanco não-espaço preserva o caso real (`*Canis aureus*`) e ignora esses.
 */
// #template-branding (260703): na MENSAL, toda ocorrência de `diar.ia.br` vira
// link pra o cadastro no Beehiiv (a mensal sai pela Brevo pra base da Clarice —
// o wordmark linkado converte esse público pro diar.ia.br). A diária NÃO recebe o
// link (já vive no Beehiiv) — por isso o destino entra como argumento aqui, não
// no applyBrandWordmark compartilhado.
// #4059: host de marca canônico (o redirect no Cloudflare preserva a query
// string desde 260723, então o UTM sobrevive — premissa do #2613 caiu).
const MENSAL_BRAND_HOST = "diar.ia.br";

/**
 * Hosts NOSSOS que recebem UTM da mensal: o host de marca e seus subdomínios
 * (`cursos.`, `livros.`, `eia.`). Antes o match era só o host exato, então as
 * curadorias de cursos/livros e o "Ver ranking" do É IA? saíam sem UTM nenhum —
 * não dava pra saber sequer que o clique veio da mensal.
 *
 * Casa `diar.ia.br` e `*.diar.ia.br`, nunca um sufixo colado (`naodiar.ia.br`).
 * Host de terceiro (clarice.ai, apoia.se, exame.com, redes sociais) segue
 * intocado — UTM nosso em domínio alheio não mede nada e polui o link deles.
 */
export function isOwnedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === MENSAL_BRAND_HOST || h.endsWith(`.${MENSAL_BRAND_HOST}`);
}

/**
 * #2975: assinantes que migram da Clarice News mensal pro Beehiiv chegavam
 * "anônimos" no Acquisition details (Brevo auto-taggeia `utm_source=sendinblue`
 * + `utm_campaign` vazio nos links que ele reenvia) — impossível medir a
 * conversão da migração Clarice→diar.ia.br, que é o objetivo de todo o rollout
 * cold em andamento. Solução: UTM PRÓPRIO em todo link do host de marca
 * do email mensal (`utm_source=clarice`, `utm_medium=email`,
 * `utm_campaign=clarice-{ciclo}`) — sobrescreve/precede o auto-tag do Brevo e
 * permite filtrar no Beehiiv "assinantes vindos da Clarice" por ciclo.
 *
 * Estado module-level (setado 1x por render em `draftToEmail`, resetado no
 * `finally`) em vez de threadar um parâmetro `ciclo` por TODA função render*
 * deste arquivo (renderTextInline é chamado transitivamente por praticamente
 * todas elas). `draftToEmail` é sempre síncrono e single-pass — sem risco de
 * interleaving entre ciclos diferentes.
 *
 * #4482: `currentUtmProfile` generaliza esse estado pra suportar uma 2ª
 * audiência (variante Beehiiv, `utm_source=mensal-beehiiv` em vez de
 * `clarice`) SEM duplicar `withClariceUtm`/`normalizeKnownUrl`/render* —
 * `draftToEmail(..., utmProfile)` injeta o profile, que default pro perfil
 * Clarice (`CLARICE_UTM_PROFILE`) preserva 100% o comportamento anterior pra
 * todo caller existente (`publish-monthly.ts`, `monthly-preview-cloudflare.ts`,
 * testes) que não passa o novo argumento.
 */
export interface MonthlyUtmProfile {
  /** `utm_source` emitido em todo link do host de marca. */
  source: string;
  /** `utm_medium` emitido em todo link do host de marca. */
  medium: string;
  /** Compõe o `utm_campaign` a partir do ciclo + posição do link (mesmo
   * contrato de `buildMensalCampaign`/`buildMensalApoiadoresBrevoCampaign`,
   * `scripts/lib/shared/utm-registry.ts`). */
  buildCampaign: (ciclo: string, posicao: string) => string;
  /**
   * #4510 (achado silent-failure-hunter do review pré-merge do #4482): merge
   * tag de e-mail usada nos links de voto do "É IA?" (`renderEia`). A Brevo
   * substitui `{{ contact.EMAIL }}`; o Beehiiv substitui `{{email}}` — mesma
   * distinção que `newsletter-render-html.ts` já resolve pra newsletter
   * diária (`platform === "brevo" ? "{{ contact.EMAIL }}" : "{{email}}"`).
   * `renderEia` hardcodava o formato Brevo mesmo no caminho Beehiiv (a antiga
   * `draftToEmailBeehiiv`, removida por #7121, sem consumidor de runtime),
   * então TODO clique de voto vindo do e-mail Beehiiv chegava com a string
   * literal `{{ contact.EMAIL }}` — a Beehiiv
   * não a substitui, e `isValidVoteEmailFormat` (workers/poll) rejeita esse
   * formato: 100% dos votos quebrados nessa variante.
   *
   * #7633: 3º formato, `{{ subscriber.email_address }}` (Liquid do Kit,
   * confirmado ao vivo no #464 — ver `kit-broadcasts.ts`). Mesma disciplina:
   * um perfil que envia pelo Kit com a sintaxe da Brevo produz exatamente o
   * bug do #4510 de novo, só que no canal novo.
   */
  pollMergeTag: "{{email}}" | "{{ contact.EMAIL }}" | "{{ subscriber.email_address }}";
  /**
   * #4510: `brand` do leaderboard do "É IA?" (`workers/poll/src/lib.ts`,
   * `Brand`) pra onde os votos deste perfil vão. Antes `renderEia` hardcodava
   * `brand=clarice` incondicionalmente — a variante Beehiiv (audiência de
   * apoiadores, não assinantes Clarice/Brevo) misturava votos no MESMO
   * leaderboard da Clarice. Cada perfil aponta pro seu próprio `Brand`
   * (`CLARICE_UTM_PROFILE` → `"clarice"`; `APOIADORES_BREVO_UTM_PROFILE`,
   * `lib/shared/utm-registry.ts` desde o #14049 → `"mensal-apoiadores-brevo"`,
   * registrado em `BRAND_INFO` com `leaderboardPeriod: "year"` — OBRIGATÓRIO
   * pra esse brand aceitar edição em formato de ciclo, ver comentário lá;
   * `BEEHIIV_UTM_PROFILE`, o perfil original que motivou este design,
   * removido por #7121, sem consumidor de runtime).
   *
   * #7633 (achado do type-design-analyzer): era `string` aberto — o campo
   * MAIS perigoso do perfil (brand errado = votos contados no leaderboard de
   * outra audiência, em silêncio) era justamente o único sem trava de tipo,
   * ao lado de um `pollMergeTag` que já é união fechada por causa do #4510. E
   * a forma de errar é concreta: os perfis são objetos quase idênticos, então
   * copiar um pra criar o próximo e esquecer de trocar este campo compilava.
   * Agora é o `Brand` canônico (`lib/shared/poll-core.ts` desde o #13994,
   * que o Worker `poll` reexporta) — um brand inexistente (typo) ou copiado
   * do perfil errado deixou de compilar, e a checagem sai de graça em
   * qualquer perfil novo.
   */
  pollBrand: Brand;
}

/** Perfil DEFAULT — envio Clarice/Brevo (#2975/#4040). Todo caller que não
 * passa `utmProfile` explicitamente pra `draftToEmail` recebe este. */
export const CLARICE_UTM_PROFILE: MonthlyUtmProfile = {
  source: MENSAL_UTM_SOURCE,
  medium: MENSAL_UTM_MEDIUM,
  buildCampaign: buildMensalCampaign,
  pollMergeTag: "{{ contact.EMAIL }}", // #4510: comportamento histórico (Brevo), preservado como default.
  pollBrand: "clarice", // #4510: comportamento histórico, preservado como default.
};

let currentMonthlyUtmCiclo: string | null = null;
let currentUtmProfile: MonthlyUtmProfile = CLARICE_UTM_PROFILE;

/** Exposto para teste direto de `withClariceUtm`/`normalizeKnownUrl` sem
 * passar por `draftToEmail`. `profile` (#4482) default = perfil Clarice —
 * omitir preserva o comportamento histórico desta função. */
export function setMonthlyUtmCiclo(ciclo: string | null, profile: MonthlyUtmProfile = CLARICE_UTM_PROFILE): void {
  currentMonthlyUtmCiclo = ciclo;
  currentUtmProfile = profile;
}

/**
 * Seção corrente do render (`APRESENTAÇÃO`, `PARA ENCERRAR`, `DESTAQUE 1`, …).
 *
 * Nasceu no #4040 pro wordmark; foi removida no #4195 quando o wordmark deixou
 * de ser link, e VOLTA aqui por um consumidor diferente: o link markdown
 * inline. A auditoria do HTML da 2606-07 mostrou que os dois CTAs "aqui" —
 * um na APRESENTAÇÃO, outro no PARA ENCERRAR — saíam com href IDÊNTICO
 * (`…utm_campaign=clarice-2606-07-inline`), e o `linksStats` da Brevo agrega
 * por URL exata: os cliques dos dois chegavam somados, sem dar pra saber qual
 * converte. Mesma classe de problema que motivou o #4040 pros wordmarks.
 *
 * Mesma disciplina de estado module-level do ciclo acima: `draftToEmail` é
 * síncrono e single-pass, seta a seção antes de despachar cada chunk e reseta
 * no `finally`.
 */
let currentMonthlyUtmSecao: string | null = null;

/** Exposto pelo mesmo motivo de `setMonthlyUtmCiclo` — teste direto do sufixo
 *  `inline-{secao}` sem montar um draft inteiro. */
export function setMonthlyUtmSecao(secao: string | null): void {
  currentMonthlyUtmSecao = secao;
}

/**
 * Posição de link inline = `inline-{secao-corrente}`. Sem seção setada (render
 * fora de `draftToEmail`, ex.: chamada direta de teste) cai em `inline-geral`
 * via `slugifySecao`.
 */
function inlinePosicao(): string {
  return `inline-${slugifySecao(currentMonthlyUtmSecao)}`;
}

/**
 * Injeta (ou sobrescreve) o UTM de atribuição Clarice em URLs que apontam pro
 * host de marca (`diar.ia.br`, #4059) — no-op para qualquer outro host
 * (Clarice, tecnoblog, Workers de curadoria, etc.) e no-op se nenhum ciclo
 * estiver setado no momento (render fora de `draftToEmail`).
 *
 * #4040: `posicao` distingue POR QUAL LINK o assinante converteu. O Beehiiv
 * não persiste `utm_content` na subscription (só source/medium/campaign/
 * channel/referring_site), então a posição precisa virar SUFIXO do
 * `utm_campaign` pra fechar o funil até a conversão — ver
 * `buildMensalCampaign` em `lib/shared/utm-registry.ts`.
 */
function withClariceUtm(url: string, posicao: string): string {
  if (!currentMonthlyUtmCiclo) return url;

  // NUNCA tocar em URL com merge tag. `new URL(...).toString()` percent-encoda
  // as chaves — `{{ contact.EMAIL }}` vira `%7B%7B%20contact.EMAIL%20%7D%7D`, a
  // Brevo não substitui, e o link sai quebrado pra TODO destinatário. Enquanto
  // o match era só o host exato isso não aparecia (os links de voto do É IA?
  // moram em `eia.diar.ia.br`); ao aceitar subdomínio, o guard passa a ser o que
  // segura o poll de pé.
  if (url.includes("{{")) return url;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url; // URL relativa/inválida — não é o link de marca, preserva como está.
  }
  if (!isOwnedHost(parsed.hostname)) return url;
  parsed.searchParams.set("utm_source", currentUtmProfile.source);
  parsed.searchParams.set("utm_medium", currentUtmProfile.medium);
  // #9589: botão CTA (`→ [texto](url)`) cujo link já traz `utm_campaign`
  // explícito — caso da caixa da imersão (`utm_campaign=agente-ia`) — mantém a
  // campanha do template, senão o evento some no relatório por campanha e
  // colide com a do botão LIVROS. `utm_source`/`utm_medium` continuam vindo do
  // perfil (o envio Kit dos apoiadores segue com `mensal-apoiadores-kit`).
  // Restrito à posição `cta` de propósito: as pills do PARA ENCERRAR carregam
  // `utm_campaign=*-rodape` copiado do diário e DEVEM ser reescritas (#4040,
  // posição por pill), idem links de título/inline vindos das edições diárias.
  if (!(posicao === "cta" && parsed.searchParams.get("utm_campaign"))) {
    parsed.searchParams.set("utm_campaign", currentUtmProfile.buildCampaign(currentMonthlyUtmCiclo, posicao));
  }
  return parsed.toString();
}

/**
 * escHtml + `**bold**` + `*italic*`, SEM wordmark/word-joiner. Base de
 * `renderTextInline` e usado DIRETO no rótulo de link (`renderInline`) — o
 * rótulo não pode receber wordmark (`diar.ia.br` → link Beehiiv), que aninharia
 * um `<a>` dentro do `<a>` do próprio link. Assim `[**Título**](url)` (bold
 * dentro do rótulo, ex: título de livro) vira `<strong>` sem `**` literal.
 */
function escHtmlWithEmphasis(s: string): string {
  return escHtml(s)
    .replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(?<!\*)\*(?!\*)(\S(?:[^*\n]*?\S)?)\*(?!\*)/g, '<em style="font-style:italic;">$1</em>');
}

function renderTextInline(s: string): string {
  // #2008/#2018: applyWordJoiner roda após escHtml+bold/italic — anti auto-linkify
  // via shared helper (scripts/lib/word-joiner.ts; lookbehind protege URLs cruas).
  // applyBrandWordmark após word-joiner (mesma ordem da diária, #2532/#2533):
  // estiliza "diar.ia" / "diar.ia.br" como o wordmark da marca (pontos teal).
  //
  // SEM link (decisão do editor 260727, revertendo o #template-branding de
  // 260703): o wordmark deixou de ser clicável na mensal. Ele aparecia 4× por
  // edição — apresentação, divulgação e 2× no encerramento — todas apontando
  // pra raiz do site, e o editor conferiu que não convertem. Somadas ao "aqui"
  // (2×) e ao botão, davam 7 âncoras pro mesmo destino: densidade promocional
  // no eixo que o CTA-01 identificou como gatilho de spam, sem retorno.
  // O nome da marca no meio da prosa é reconhecimento, não call-to-action.
  //
  // A diária nunca linkou (chama `applyBrandWordmark` com 1 argumento) — agora
  // as duas superfícies se comportam igual.
  return applyBrandWordmark(applyWordJoiner(escHtmlWithEmphasis(s)));
}

/**
 * #2261: normaliza URLs de curadoria que migraram de domínio. As páginas de
 * cursos/livros saíram do Beehiiv (`diaria.beehiiv.com/cursos-gratuitos-de-ia`,
 * `/livros-sobre-ia`) — que agora dão **404** — pros domínios de marca atuais
 * (`cursos.diar.ia.br`, `livros.diar.ia.br`, #3698, iguais ao diário).
 * Aplicado em TODO href do render mensal (defensivo): mesmo que o draft do
 * `writer-monthly` nasça com o link velho, o email sai com o correto — e o ciclo
 * 2605-06 (cujo S2/S3 reusa este conteúdo) é corrigido sem reescrever o draft.
 * O lookahead `(?=$|[/?#])` casa só o FIM do segmento (fim da string, `/`, `?`
 * ou `#`) — NÃO um hífen de continuação (evita over-match em `...-de-ia-2024`).
 * Adicionar aqui se outra página migrar.
 */
// #3730: 3º elemento opcional `preserveSuffix` — quando `true`, a URL final
// preserva o path/query/hash que vier depois do trecho casado (via
// `url.replace`, o lookahead `(?=$|[/?#])` garante que esse resto nunca é
// consumido pelo match). As 2 entradas do Worker (`cursos`/`livros.diaria.workers.dev`,
// #3698) casam só o domínio — qualquer coisa depois pertence à página NOVA e
// não pode ser descartada (bug: `?theme=mcp` sumia). As 2 entradas mais
// antigas (`diaria.beehiiv.com/...`) continuam com `preserveSuffix` omitido —
// mapeiam uma PÁGINA inteira pra outra URL fixa; descartar `?utm`/trailing
// slash/hash é o comportamento testado e desejado (#2261), não um bug.
type LegacyUrlFix = readonly [RegExp, string, boolean?];

const LEGACY_URL_FIXES: LegacyUrlFix[] = [
  [/^https?:\/\/diaria\.beehiiv\.com\/cursos-gratuitos-de-ia(?=$|[/?#])/i, "https://cursos.diar.ia.br"],
  [/^https?:\/\/diaria\.beehiiv\.com\/livros-sobre-ia(?=$|[/?#])/i, "https://livros.diar.ia.br"],
  // #3698: cutover do próprio Worker (cursos/livros.diaria.workers.dev) pro
  // domínio de marca — mesma defesa de conteúdo antigo/cacheado que ainda
  // referencia o subdomínio legado.
  [/^https?:\/\/cursos\.diaria\.workers\.dev(?=$|[/?#])/i, "https://cursos.diar.ia.br", true],
  [/^https?:\/\/livros\.diaria\.workers\.dev(?=$|[/?#])/i, "https://livros.diar.ia.br", true],
  // #4059: host de marca canônico. Precisa vir DEPOIS das 2 entradas
  // `diaria.beehiiv.com/cursos|livros` acima (que mapeiam pra outro domínio) e
  // com `preserveSuffix` — o path/query do post não pode ser descartado. Sem
  // esta entrada, um link legado escrito pelo writer-monthly sairia no
  // `diaria.beehiiv.com` E perderia o UTM (o `withClariceUtm` abaixo só casa o
  // host de marca).
  [/^https?:\/\/diaria\.beehiiv\.com(?=$|[/?#])/i, "https://diar.ia.br", true],
];

/**
 * @param posicao #4040 — posição do link no e-mail (`inline`, `cta`, `titulo`,
 *   `pill`). Vira sufixo do `utm_campaign`. Default `inline`: é o único call
 *   site que não passa nada explicitamente (link markdown no meio do texto).
 */
export function normalizeKnownUrl(url: string, posicao?: string): string {
  const pos = posicao ?? inlinePosicao();
  for (const [re, fixed, preserveSuffix] of LEGACY_URL_FIXES) {
    if (re.test(url)) {
      const rewritten = preserveSuffix ? url.replace(re, fixed) : fixed;
      // #4059: o rewrite pode ter produzido uma URL do host de marca (entrada
      // `diaria.beehiiv.com` acima) — nesse caso ela ainda precisa do UTM.
      return withClariceUtm(rewritten, pos);
    }
  }
  // #2975: cobre links `diaria.beehiiv.com` escritos como markdown `[texto](url)`
  // pelo writer-monthly (boilerplate APRESENTAÇÃO, CTA de ENCERRAMENTO) — não só
  // o wordmark automático (`renderTextInline`/`applyBrandWordmark`).
  return withClariceUtm(url, pos);
}

/**
 * #template-branding (260703): caixas "O fio condutor" começam com inicial
 * MAIÚSCULA. O writer às vezes emite o fecho em continuação minúscula ("em um
 * mês...", "a OpenAI..."); aqui a 1ª letra do parágrafo é capitalizada. Pula
 * marcadores markdown iniciais (`*`, `[`, aspas, parêntese, espaço) e capitaliza
 * a 1ª letra Unicode — idempotente se já estiver maiúscula.
 *
 * #2951: o skip-set é EXPLÍCITO (`\s*_["'(`), nunca "todo não-letra". O regex
 * antigo (`[^\p{L}]*`) consumia também dígitos/pontuação, então uma abertura
 * numérica ("30% das empresas…") capitalizava a letra ERRADA no meio da palavra
 * seguinte ("30% Das…"). Se a frase abre com número, o regex não casa e o texto
 * volta intacto — o que é correto (não se capitaliza a palavra após o número).
 */
export function capitalizeFirstLetter(text: string): string {
  return text.replace(/^([\s*_["'(]*)(\p{L})/u, (_m, pre, ch) => pre + ch.toLocaleUpperCase("pt-BR"));
}

// `countDoubleAsterisk`/`isUnpairedBoldMarker` moraram aqui (duplicadas de
// `../newsletter-render-html.ts`, #3299) até #7126 — extraídas pra
// `../shared/markdown-primitives.ts` (item 6 do plano do
// `docs/render-unification-analysis-3269.md` §6/§2.3) por serem cópia
// byte-idêntica, junto de `scanBalancedParenClose` (o scanner de parênteses
// balanceados usado por `renderInline` abaixo). `nextLinkStartIndex` e o bloco
// de fusão de negrito com link também moram lá desde o #14056
// (`nextValidLinkStart`/`decideBoldLinkFusion`).

/**
 * Converts [text](url) markdown links to <a> tags; o texto AO REDOR dos links
 * ganha bold/italic + wordmark via renderTextInline. O rótulo do link em si
 * (`m[1]`) ganha bold/italic via `escHtmlWithEmphasis` (mas NÃO wordmark — evita
 * `<a>` aninhado), então `[**Título**](url)` — bold DENTRO do rótulo, ex: título
 * de livro no box de recomendação de leitura — vira `<a><strong>Título</strong></a>`
 * em vez de vazar `**` literal (bug detectado no ciclo 2606-07).
 *
 * #1917/#1634: o destino do link é parseado contando parênteses balanceados,
 * não com `\([^)]+\)`. A regex antiga (split por `\[[^\]]+\]\([^)]+\)`) fechava
 * o link no PRIMEIRO `)`, então uma URL com parênteses — ex: um PDF da Clarice
 * `.../arquivo%20(1).pdf` — truncava o href e vazava `.pdf)` como texto puro.
 * Mesmo bug que o #1634 corrigiu na diária; a mensal nunca tinha recebido o fix.
 *
 * #3299: `**[label](url)**` (negrito envolvendo um link) fundia SEM checar se
 * os `**` já estavam auto-pareados no texto adjacente — `renderTextInline`
 * só casa `**...**` DENTRO do mesmo segmento de texto, e o link quebra o
 * texto em 2 segmentos, cada um com um `**` órfão sem par que vazava literal
 * no HTML final. Porta o merge bold+link do #3220/#3280/#3284/#3316 (diária,
 * `tokenizeInline`): só funde quando os DOIS lados têm um `**` genuinamente
 * desemparelhado colado ao link (não quando o `**` já fecha/abre um bold
 * independente que só encosta no link por acidente, nem quando um dos 2+
 * links consecutivos bold-wrapped "rouba" o `**` de fechamento do anterior).
 */
/**
 * `posicao` omitida → `inline-{secao-corrente}` (ver `inlinePosicao`). Não é
 * um literal `inline` porque a mesma edição tem mais de um link markdown pro
 * mesmo destino em seções diferentes — os dois CTAs "aqui" da 2606-07 saíam
 * com href idêntico e o `linksStats` somava os cliques.
 */
export function renderInline(text: string, posicao?: string): string {
  const pos = posicao ?? inlinePosicao();
  // Pre-strip backslash escapes ANTES do escHtml — assim `\&` vira `&` que então
  // vira `&amp;`, e não `\&amp;` (que aconteceria se strippássemos depois).
  const input = stripBackslashEscapes(text);
  const parts: string[] = [];
  let lastIdx = 0;
  const linkStart = /\[([^\]]+)\]\(/g;
  let m: RegExpExecArray | null;
  while ((m = linkStart.exec(input)) !== null) {
    const destStart = m.index + m[0].length;
    // Varre o destino balanceando parênteses: `(` aprofunda, `)` em depth 0 fecha.
    const j = scanBalancedParenClose(input, destStart);
    if (j >= input.length) continue; // sem `)` de fechamento → não é link válido
    const url = input.substring(destStart, j);
    if (url.length === 0) {
      // `[texto]()` não é link — preserva (não emite `<a href="">`).
      linkStart.lastIndex = j + 1;
      continue;
    }

    // #3299: `**` colado ao link (dos 2 lados) só funde quando genuinamente
    // desemparelhado no texto adjacente — ver docstring da função acima. A
    // decisão é a mesma da diária desde o #14056 (`decideBoldLinkFusion`).
    const fusion = decideBoldLinkFusion(input, lastIdx, m.index, j);
    const boldLink = fusion.fuse;
    const textBefore = fusion.textBefore;

    if (textBefore.length > 0) parts.push(renderTextInline(textBefore));
    const linkHtml = `<a href="${escHtml(normalizeKnownUrl(url, pos))}" style="color:${INK};text-decoration:underline;text-decoration-color:${TEAL};">${escHtmlWithEmphasis(m[1])}</a>`;
    parts.push(boldLink ? `<strong>${linkHtml}</strong>` : linkHtml);
    lastIdx = fusion.resumeAt;
    linkStart.lastIndex = lastIdx; // retoma a busca após o link (e o `**` de fechamento, se consumido)
  }
  if (lastIdx < input.length) parts.push(renderTextInline(input.substring(lastIdx)));
  return parts.join("");
}

/**
 * Kicker de seção no padrão DS/diária: ● teal + label + régua hairline bege à
 * direita (espelha renderKicker da diária). letter-spacing 2px, Geist 12px bold.
 *
 * #3181: label teal (~3.2:1 de contraste sobre papel/branco) falhava AA
 * (4.5:1) — mesmo achado do PR#3179 na diária (Refs #3104), nunca portado
 * pra cá. Fix idêntico: o ponto ● continua teal (tealDot(), importado da
 * diária — assinatura de cor do DS), só o TEXTO do label vira ink (~14:1).
 * Antes ponto+label viviam no MESMO <td> cor teal — nem separava os dois.
 */
export function renderKicker(label: string): string {
  return (
    `<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 16px 0;"><tr>` +
    `<td style="white-space:nowrap;font-family:${FONT_SANS};font-size:12px;font-weight:bold;letter-spacing:${LS_LABEL};text-transform:uppercase;color:${INK};padding:0 12px 0 0;">${tealDot()}${kickerLabelTail(label)}` +
    `<td width="100%" style="border-bottom:1px solid ${BEGE};font-size:0;line-height:0;">&nbsp;</td>` +
    `</tr></table>`
  );
}

/**
 * Fim da célula do rótulo de um kicker (`&nbsp;{rótulo}</td>`), a parte que
 * `renderKicker` gera depois da bolinha teal. Única fonte do trecho: quem
 * procura um kicker já renderizado no HTML usa `htmlHasKicker`, nunca uma
 * string montada à mão (#14708).
 */
function kickerLabelTail(label: string): string {
  return `&nbsp;${escHtml(label)}</td>`;
}

/** Pure: o HTML já traz o kicker `label` como `renderKicker` o desenha? */
export function htmlHasKicker(html: string, label: string): boolean {
  return html.includes(kickerLabelTail(label));
}

/**
 * Pure (#16290): trecho do HTML com o box "Divulgação" entre os kickers
 * "Use Melhor" e "Radar"; `""` = sem box ali. HTML sem os dois kickers volta
 * inteiro (formato desconhecido: não dá para recortar).
 */
export function htmlSegundoBoxSlot(html: string): string {
  const useMelhor = html.indexOf(kickerLabelTail("Use Melhor"));
  const radar = html.indexOf(kickerLabelTail("Radar"), useMelhor);
  if (useMelhor < 0 || radar < 0) return html;
  const box = html.lastIndexOf(kickerLabelTail("Divulgação"), radar);
  return box > useMelhor ? html.slice(box, radar) : "";
}

export interface HtmlBlock {
  start: number;
  end: number;
  html: string;
}

/** Fim (exclusivo) da `<table>` que abre em `start`, contando as aninhadas; `-1` = sem fechamento. */
function tableEnd(html: string, start: number): number {
  const re = /<table\b|<\/table>/g;
  re.lastIndex = start;
  let depth = 0;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[0] === "</table>" ? -1 : 1;
    if (depth === 0) return re.lastIndex;
  }
  return -1;
}

/**
 * Pure (#16336): blocos "Divulgação" (kicker + caixa, como `renderDivulgacaoBox`
 * os desenha). `slot` separa o box de produto (antes do "Use Melhor") do segundo
 * box (depois dele); HTML sem esse kicker não é recortado.
 */
export function htmlDivulgacaoBoxes(html: string, slot: "produto" | "segundo"): HtmlBlock[] {
  const useMelhor = html.indexOf(kickerLabelTail("Use Melhor"));
  const label = kickerLabelTail("Divulgação");
  const blocks: HtmlBlock[] = [];
  for (let at = html.indexOf(label); at >= 0; at = html.indexOf(label, at + label.length)) {
    if (useMelhor >= 0 && (at < useMelhor) !== (slot === "produto")) continue;
    const start = html.lastIndexOf("<table", at);
    const kickerEnd = start < 0 ? -1 : tableEnd(html, start);
    const boxStart = kickerEnd < 0 ? -1 : html.indexOf("<table", kickerEnd);
    const end = boxStart < 0 ? -1 : tableEnd(html, boxStart);
    if (end > 0) blocks.push({ start, end, html: html.slice(start, end) });
  }
  return blocks;
}

/**
 * Renders blank-line-separated blocks. Cada bloco é renderizado como `<p>`
 * por padrão, ou como `<ul>` / `<ol>` se todas as linhas forem itens de lista.
 *
 * Detecta:
 *   - bullet list: `- texto`, `* texto` (com indent opcional)
 *   - ordered list: `1. texto`, `2. texto` (com indent opcional)
 */
export function renderParagraphs(text: string): string {
  const paras = text.split(/\n\n+/).filter((p) => p.trim());
  return paras
    .map((p) => {
      const lines = p.split("\n").map((l) => l.trim()).filter(Boolean);
      if (lines.length === 0) return "";

      const isUnordered = lines.every((l) => /^[-*]\s+/.test(l));
      const isOrdered = lines.every((l) => /^\d+\.\s+/.test(l));

      if (isUnordered) {
        const items = lines
          .map((l) => l.replace(/^[-*]\s+/, ""))
          .map((item) => `<li style="margin:0 0 8px 0;">${renderInline(item)}</li>`)
          .join("\n");
        return `<ul style="margin:0 0 16px 0;padding-left:24px;">${items}</ul>`;
      }
      if (isOrdered) {
        const items = lines
          .map((l) => l.replace(/^\d+\.\s+/, ""))
          .map((item) => `<li style="margin:0 0 8px 0;">${renderInline(item)}</li>`)
          .join("\n");
        return `<ol style="margin:0 0 16px 0;padding-left:24px;">${items}</ol>`;
      }

      const inline = renderInline(p.trim().replace(/\n/g, " "));
      return `<p style="margin:0 0 16px 0;font-family:${FONT_SANS};">${inline}</p>`;
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * #2018: legenda da imagem a partir do slug do gerador — centralizado aqui
 * pra publish-monthly.ts, monthly-preview-cloudflare.ts e os renders de
 * apoiadores não duplicarem. #10826: o mapa slug → ferramenta é o MESMO da
 * diária (`shared/image-tool-name.ts`); o mapa próprio do mensal divergia em
 * `openai`/`cloudflare`. Fallback: "Criada com IA".
 */
export function captionForGenerator(imageGenerator: string): string {
  return imageCreditCaption(imageGenerator);
}

/**
 * #17957: o render NÃO troca o nome de ferramenta escrito no `draft.md` do
 * mensal; só resolve marcador cru (`{{IMAGE_TOOL}}` pelo gerador da legenda,
 * "IA" sem legenda; `{{EDITION_TOOL}}` pelo ambiente). O alinhamento do texto
 * gerado ao gerador real (#10826) é do `monthly-image-tool-credit.ts`, que
 * grava no draft antes do gate. Compartilhado pelo e-mail (`draftToEmail`) e
 * pela página web (`monthly-web-render.ts`).
 */
export function resolveMonthlyCreditMarkers(body: string, imageCaption: string | undefined): string {
  return body
    .split(IMAGE_TOOL_PLACEHOLDER).join(imageToolNameFromCaption(imageCaption) ?? GENERIC_IMAGE_TOOL)
    .split(EDITION_TOOL_PLACEHOLDER).join(editionToolName());
}

/**
 * Partes de um bloco DESTAQUE, já separadas do HTML (#9872). Fonte única do
 * parsing para o e-mail (`renderDestaque`) e para a página web
 * (`monthly-web-render.ts`) — os dois canais leem o MESMO texto, só muda a
 * marcação em volta.
 *
 * `fio` é o fecho que vai na caixa "O fio condutor": o parágrafo
 * `O fio condutor: …` quando existe, senão o ÚLTIMO parágrafo do corpo (e ele
 * então sai de `paras`). `null` só quando o destaque não tem corpo nenhum.
 */
export interface DestaqueParts {
  tema: string;
  title: string;
  paras: string[];
  fio: string | null;
}

export function parseDestaqueChunk(chunk: string, temaOverride?: string): DestaqueParts {
  const lines = chunk.split("\n");
  // Limpar header: remover bold/brackets, separadores `\]` `|`, normalizar spaces.
  const cleaned = normalizeLabel(lines[0])
    .replace(/\\\]/g, " ")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const m = cleaned.match(/^DESTAQUE\s+(\d+)\s+(.+)$/);
  const tema = temaOverride ?? (m ? m[2] : cleaned);

  // Find title: first non-empty line after header. Strip `**...**` (Drive bold).
  let i = 1;
  while (i < lines.length && !lines[i].trim()) i++;
  const title = i < lines.length
    ? lines[i].trim().replace(/^\*\*+/, "").replace(/\*\*+$/, "").trim()
    : "";
  i++;

  const remaining = lines.slice(i).join("\n").trim();
  const paragraphs = remaining.split(/\n\n+/).filter((p) => p.trim());

  const mainParas: string[] = [];
  let conductorText = "";

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (trimmed.startsWith("O fio condutor:")) {
      conductorText = trimmed.slice("O fio condutor:".length).trim();
    } else {
      mainParas.push(trimmed);
    }
  }

  if (conductorText) return { tema, title, paras: mainParas, fio: conductorText };
  if (mainParas.length) return { tema, title, paras: mainParas.slice(0, -1), fio: mainParas[mainParas.length - 1] };
  return { tema, title, paras: [], fio: null };
}

/**
 * Renders a DESTAQUE section block. Aceita override de tema (usado pra
 * LABORATÓRIO CLARICE etc — seções editorialmente equivalentes a destaques).
 * `imageUrl` (#1916): imagem 2x1 do destaque, embutida no topo do bloco.
 *
 * Formatos de header reconhecidos (após `normalizeLabel`):
 *   - `DESTAQUE 1 | ANTHROPIC` (formato antigo, separador `|`)
 *   - `DESTAQUE 1\] ANTHROPIC` (Drive markdown export, com `\]` interno)
 *   - `DESTAQUE 1 ANTHROPIC` (qualquer separador whitespace)
 */
/**
 * #2018: imageCaption parametriza a legenda da imagem gerada — antes era
 * hardcoded "Criada com Gemini", mas o gerador configurado pode ser
 * ComfyUI, Cloudflare, etc. Caller (draftToEmail) lê platform.config.json
 * e passa a legenda correta. Default: "Criada com IA" (genérico, seguro).
 */
export function renderDestaque(chunk: string, temaOverride?: string, imageUrl?: string, imageCaption?: string): string {
  const { tema, title, paras, fio } = parseDestaqueChunk(chunk, temaOverride);

  // Renderiza o tema sempre (não filtra por VALID_CATEGORIES — temas mensais
  // como ANTHROPIC, OPENAI, LABORATÓRIO CLARICE são editoriais e devem aparecer).
  const label = tema ? renderKicker(tema) : "";
  // #template-branding (260703): título do destaque SEM sublinhado — não é link.
  // (O sublinhado teal fica só onde há link real: labels de link no corpo e no Radar.)
  const titleHtml = title
    ? `<h2 style="margin:0 0 20px 0;font-size:26px;font-family:${FONT_SERIF};line-height:1.2;color:${INK};">${renderInline(title)}</h2>`
    : "";
  // #1936: o ÚLTIMO parágrafo de cada destaque fecha com uma régua bege
  // (border-left no --rule #EBE5D0; o DS não usa teal em estrutura). Só quando
  // NÃO há "O fio condutor:" — que já carrega a régua como pull-quote italic.
  // #DS: o fecho do destaque (fio condutor explícito OU último parágrafo) vai
  // numa caixa "Por que isso importa" (fundo branco + borda bege), como na diária.
  // #3181/#3183: label "O fio condutor" era teal (~3.2:1, abaixo de AA) e o
  // box tinha padding:22px 26px (2px de drift vs o box "contorno" canônico
  // da diária, 24px 28px — mesmo achado dos PR#3179/PR#3182, Refs #3104,
  // nunca portado pra mensal). Fix: ponto ● teal (tealDot()) + label ink,
  // padding/letter-spacing unificados via PAD_BOX_OUTLINE/LS_LABEL.
  const boxFor = (text: string): string =>
    `<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin:24px 0 0;"><tr><td style="background:${PAPER};border:1px solid ${BEGE};border-radius:12px;padding:${PAD_BOX_OUTLINE};">` +
    `<p style="margin:0 0 8px 0;font-family:${FONT_SANS};font-size:12px;font-weight:bold;letter-spacing:${LS_LABEL};text-transform:uppercase;color:${INK};">${tealDot()}&nbsp;O fio condutor</p>` +
    `<p style="margin:0;font-family:${FONT_SANS};">${renderInline(capitalizeFirstLetter(text.replace(/\n/g, " ")))}</p></td></tr></table>`;
  const mainHtml = paras.map((p) => `<p style="margin:0 0 16px 0;font-family:${FONT_SANS};">${renderInline(p.replace(/\n/g, " "))}</p>`).join("\n");
  const conductorHtml = fio !== null ? boxFor(fio) : "";

  // #1916: imagem 2x1 do destaque no topo do bloco (full-width responsiva).
  // alt = título descritivo (cai pra tema/categoria só se faltar) — #1922 review.
  // #2018: legenda parametrizada (imageCaption) — antes hardcoded "Criada com Gemini".
  const caption = imageCaption ?? "Criada com IA";
  const imageHtml = imageUrl
    ? `<img src="${escHtml(imageUrl)}" alt="${escHtml(title || tema)}" style="display:block;width:100%;height:auto;border-radius:6px;margin:0 0 10px 0;" />` +
      `<p style="margin:0 0 20px 0;font-family:${FONT_SANS};font-size:12px;letter-spacing:${LS_LABEL};text-transform:uppercase;color:${INK};">${escHtml(caption)}</p>`
    : "";

  return label + titleHtml + imageHtml + mainHtml + conductorHtml;
}

/**
 * Renders a INTRO section como sumário editorial destacado.
 * Estrutura: label teal "RESUMO DO MÊS" + parágrafo italic com border-left teal.
 */
export function renderIntro(body: string): string {
  const paras = body.split(/\n\n+/).filter((p) => p.trim());
  const bodyHtml = paras
    .map((p) => {
      const inline = renderInline(p.trim().replace(/\n/g, " "));
      return `<p style="margin:0 0 16px 0;font-family:${FONT_SANS};font-size:16px;color:${INK};line-height:1.62;">${inline}</p>`;
    })
    .join("\n");
  return renderKicker("Resumo do mês") + bodyHtml;
}

/** Kicker da seção do vídeo do mês (#14708). */
export const VIDEO_DO_MES_KICKER = "Vídeo do mês";

/**
 * Seção do vídeo do mês (#14708, modelo da Stack): kicker + título linkado do
 * vídeo + descrição, logo depois do resumo e antes do D1.
 */
export function renderVideoDoMes(body: string): string {
  const paras = body.split(/\n\n+/).filter((p) => p.trim());
  const bodyHtml = paras
    .map((p) => {
      const inline = renderInline(p.trim().replace(/\n/g, " "));
      return `<p style="margin:0 0 16px 0;font-family:${FONT_SANS};font-size:16px;color:${INK};line-height:1.62;">${inline}</p>`;
    })
    .join("\n");
  return renderKicker(VIDEO_DO_MES_KICKER) + bodyHtml;
}

/**
 * CTA "→ ..." dentro dos boxes Clarice/Laboratório → botão teal (fundo #00A0A0,
 * texto branco bold), como o CTA da diária. O label é o texto visível da linha
 * (sem o "→" e sem o link quando o texto do link é uma URL); href = URL do link.
 */
/**
 * Parsing do CTA `→ …` (#9872), compartilhado por e-mail e web: devolve o
 * rótulo visível e a URL CRUA (o caller normaliza com a posição `cta`), ou
 * `{ text }` quando a linha não traz link — aí ela sai como parágrafo comum.
 */
export function parseCtaLine(line: string): { label: string; rawUrl: string } | { text: string } {
  const text = line.replace(/^→\s*/, "").trim();
  const linkM = text.match(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/);
  if (!linkM) return { text };
  const idx = linkM.index ?? 0;
  const linkText = linkM[1];
  const pre = text.slice(0, idx).trim().replace(/[:：]\s*$/, "").trim();
  const post = text.slice(idx + linkM[0].length).trim().replace(/[.。]\s*$/, "").trim();
  const looksUrl = !/\s/.test(linkText) && /^(https?:\/\/|[\w.-]+\.[a-z]{2,})/i.test(linkText);
  const label = pre && looksUrl ? pre : [pre, linkText, post].filter(Boolean).join(" ").trim();
  return { label, rawUrl: linkM[2] };
}

export function renderCtaButton(line: string, posicao = "cta"): string {
  const cta = parseCtaLine(line);
  if ("text" in cta) return `<p style="margin:16px 0 0 0;font-family:${FONT_SANS};color:${INK};">${renderInline(cta.text)}</p>`;
  // #2975: CTA pro host de marca também ganha UTM clarice (#4040: posição `cta`).
  // #12040: `posicao` própria pro box CADASTRO — `-cta` foi o botão do LIVROS
  // nos ciclos anteriores, e reusar o mesmo `utm_campaign` misturaria as séries.
  const url = normalizeKnownUrl(cta.rawUrl, posicao);
  const { label } = cta;
  // Botão CTA (decisão final do editor 2026-06-09): pill "contorno" — fundo
  // paper #FBFAF6 + borda 1px bege, radius 999px, texto INK bold 16px (tamanho
  // do corpo). Centralizado.
  // Centralização à prova de balas: wrapper full-width com td align=center
  // (Gmail e afins ignoram margin:auto em <table>). O pill interno encolhe ao
  // conteúdo e fica centralizado pela td.
  return `<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin:20px 0 0;"><tr><td align="center"><table role="presentation" border="0" cellpadding="0" cellspacing="0" align="center" style="margin:0 auto;"><tr><td style="background:${COLORS.paper};border:1px solid ${BEGE};border-radius:999px;"><a href="${escHtml(url)}" style="display:inline-block;padding:12px 22px;font-family:${FONT_SANS};font-size:16px;font-weight:bold;color:${INK};text-decoration:none;">${escHtml(label)}</a></td></tr></table></td></tr></table>`;
}

/**
 * Renders a LABORATÓRIO CLARICE section como caixa similar ao CLARICE
 * mas com formatação rica (h3 título, parágrafos, lista numerada).
 *
 * Estrutura esperada (após `**` strip):
 *   LABORATÓRIO CLARICE
 *
 *   **Subtítulo bold**
 *
 *   Parágrafo introdutório.
 *
 *   1. Item lista
 *   2. Item lista
 *   ...
 *
 *   Dica: ...
 *   → Teste agora: [link](url)
 */
export function renderLaboratorio(chunk: string): string {
  return renderClariceBox(chunk, "LABORATÓRIO CLARICE");
}

/**
 * Box de marca Clarice (borda tracejada, h3 título, parágrafos, lista numerada),
 * com rótulo de cabeçalho parametrizável. Compartilhado por LABORATÓRIO CLARICE,
 * CLARICE — DIVULGAÇÃO (#1918 review request: divulgação usa o mesmo box,
 * com rótulo "Desconto exclusivo") e CLARICE — TUTORIAL (rótulo "Clarice Lab",
 * `CLARICE_TUTORIAL_BOX_KICKER`, #14704).
 *
 * Estrutura esperada (após `**` strip):
 *   {RÓTULO}
 *
 *   **Subtítulo bold**
 *
 *   Parágrafo introdutório.
 *   1. Item lista ...
 *   → CTA: [link](url)
 */
/** Bloco do corpo de um box (#9872): lista numerada, CTA `→ …` ou parágrafo. */
export type BoxBlock =
  | { kind: "ol"; items: string[] }
  | { kind: "cta"; line: string }
  | { kind: "p"; text: string };

/**
 * Parsing do box (Clarice/Livros/Livro/Divulgação), compartilhado por e-mail
 * e web (#9872): subtítulo (1ª linha não-vazia, sem `**`) e os blocos do
 * corpo, já com as quebras de linha achatadas como o render as usa.
 */
export function parseBoxChunk(chunk: string, noSubtitle = false): { subtitle: string; blocks: BoxBlock[] } {
  const lines = chunk.split("\n");
  // Skip header (o rótulo de seção) + blank lines.
  let i = 1;
  while (i < lines.length && !lines[i].trim()) i++;

  // Subtítulo: primeira linha não-vazia (espera `**...**`). Com `noSubtitle`
  // (box RECOMENDAÇÃO DE LEITURA), o box NÃO tem título interno — o kicker já
  // nomeia a seção; todo o corpo (a partir daqui) vira parágrafo.
  let subtitle = "";
  if (!noSubtitle) {
    const subtitleRaw = i < lines.length ? lines[i].trim() : "";
    subtitle = subtitleRaw.replace(/^\*\*+/, "").replace(/\*\*+$/, "").trim();
    i++;
  }

  const remaining = lines.slice(i).join("\n").trim();

  // Split em blocos: parágrafos, listas, dica final.
  const rawBlocks = remaining.split(/\n\n+/).filter((b) => b.trim());

  const blocks: BoxBlock[] = [];
  for (const block of rawBlocks) {
    const blockLines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    // Bloco é uma lista numerada se TODAS as linhas começam com `\d+\.`.
    const isOrdered = blockLines.length > 0 && blockLines.every((l) => /^\d+\.\s/.test(l));
    if (isOrdered) {
      blocks.push({ kind: "ol", items: blockLines.map((l) => l.replace(/^\d+\.\s+/, "")) });
    } else if (/^→/.test(block.trim())) {
      blocks.push({ kind: "cta", line: block.trim().replace(/\n/g, " ") });
    } else {
      blocks.push({ kind: "p", text: block.trim().replace(/\n/g, " ") });
    }
  }
  return { subtitle, blocks };
}

export function renderClariceBox(chunk: string, headerLabelText: string, imageUrl?: string, noSubtitle = false, imageAlt?: string, ctaPosicao = "cta"): string {
  const { subtitle, blocks } = parseBoxChunk(chunk, noSubtitle);
  const renderedBlocks = blocks.map((b) => {
    if (b.kind === "ol") {
      const items = b.items.map((item) => `<li style="margin:0 0 8px 0;">${renderInline(item)}</li>`).join("\n");
      return `<ol style="margin:0 0 16px 0;padding-left:24px;color:${INK};">${items}</ol>`;
    }
    if (b.kind === "cta") return renderCtaButton(b.line, ctaPosicao);
    return `<p style="margin:0 0 16px 0;font-family:${FONT_SANS};color:${INK};">${renderInline(b.text)}</p>`;
  });

  const subtitleHtml = subtitle
    ? `<h3 style="margin:0 0 16px 0;font-size:22px;font-weight:bold;font-family:${FONT_SERIF};line-height:1.3;color:${INK};">${renderInline(subtitle)}</h3>`
    : "";

  // #editor: imagem no topo do box (full-bleed, cantos superiores arredondados),
  // como o box de curadoria de livros da diária (renderMidCallout).
  const imageRow = imageUrl
    ? `<tr><td style="padding:0;line-height:0;font-size:0;"><img src="${escHtml(imageUrl)}" width="100%" alt="${escHtml(imageAlt || subtitle || headerLabelText)}" style="display:block;width:100%;height:auto;border:0;border-radius:12px 12px 0 0;" /></td></tr>`
    : "";
  return [
    renderKicker(headerLabelText),
    `<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="border-radius:12px;background:${BEGE};">`,
    imageRow,
    `<tr><td style="padding:24px 28px;">`,
    subtitleHtml,
    renderedBlocks.join("\n"),
    `</td></tr></table>`,
  ].join("");
}

/**
 * Box DIVULGAÇÃO. Se a 1ª linha do corpo for uma imagem markdown
 * (`![alt](url)`), ela vira a imagem do topo do box; a linha seguinte segue
 * sendo o título (pedido do editor 25/09/2026, box da
 * imersão 17/10). Sem imagem, comportamento de sempre (1ª linha = título).
 */
export function renderDivulgacaoBox(chunk: string): string {
  const d = parseDivulgacaoChunk(chunk);
  return renderClariceBox(d.chunk, "Divulgação", d.imageUrl, false, d.imageAlt);
}

/** Rótulo (kicker) do box CADASTRO (#12040) — compartilhado com o render web. */
export const CADASTRO_BOX_KICKER = "Newsletter diária";

/** Posição UTM do botão do box CADASTRO (#12040): `utm_campaign=clarice-{ciclo}-box-cadastro`. */
export const CADASTRO_CTA_POSICAO = "box-cadastro";

/**
 * Box CADASTRO (#12040, decisão do editor 03/11/2026): convite para assinar a
 * diária no espaço que era do box LIVROS. A Clarice News não tem espaço
 * livre, então a chamada entrou NO LUGAR do LIVROS, nunca como bloco a mais.
 * O LIVROS foi o escolhido por ter 4 cliques na onda de 03/11 e destino
 * repetido nas pílulas do rodapé.
 * Sem imagem, e com posição UTM própria pra medir o botão separado dos
 * demais CTAs.
 */
export function renderCadastroBox(chunk: string): string {
  return renderClariceBox(chunk, CADASTRO_BOX_KICKER, undefined, false, undefined, CADASTRO_CTA_POSICAO);
}

/**
 * Separa a imagem de topo opcional do box DIVULGAÇÃO (#9872 — compartilhado
 * com a web). Sem imagem, devolve o chunk intacto e `imageUrl` indefinido.
 */
export function parseDivulgacaoChunk(chunk: string): { chunk: string; imageUrl?: string; imageAlt?: string } {
  const lines = chunk.split("\n");
  let i = 1;
  while (i < lines.length && !lines[i].trim()) i++;
  const img = i < lines.length ? lines[i].trim().match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/) : null;
  if (!img) return { chunk };
  const rest = [lines[0], ...lines.slice(i + 1)].join("\n");
  return { chunk: rest, imageUrl: img[2], imageAlt: img[1].trim() || undefined };
}

/**
 * Renders a CLARICE — DIVULGAÇÃO section. Mesmo box do laboratório, com rótulo
 * "Desconto exclusivo" (não "CLARICE — DIVULGAÇÃO", que é só o label interno do
 * draft). Pedido do editor: divulgação com a mesma formatação do laboratório.
 */
export function renderClarice(chunk: string): string {
  return renderClariceBox(chunk, "Desconto exclusivo");
}

/** Rótulo (kicker) do box CLARICE — TUTORIAL. */
export const CLARICE_TUTORIAL_BOX_KICKER = "Clarice Lab";

/** Renderiza o box CLARICE — TUTORIAL, mesmo box da divulgação com o kicker "Clarice Lab". */
export function renderClariceTutorial(chunk: string): string {
  return renderClariceBox(chunk, CLARICE_TUTORIAL_BOX_KICKER);
}

/**
 * Renderiza uma seção de lista de links (título inline + descrição). Usada por
 * USE MELHOR DO MÊS, RADAR DO MÊS (#1901/#1902) e a legada OUTRAS NOTÍCIAS DO MÊS.
 */
export function renderLinkListSection(chunk: string, displayTitle: string): string {
  const { intro, footer, items: parsed } = parseLinkListChunk(chunk);
  const header = renderKicker(displayTitle);

  const itemsHtml = parsed
    .map(({ title, desc }) => {
      const tm = title.match(/^\[(.+?)\]\((https?:\/\/[^)]+)\)/);
      const titleHtml = tm
        ? `<p style="margin:0 0 4px 0;"><a href="${escHtml(normalizeKnownUrl(tm[2], "titulo"))}" style="font-family:${FONT_SERIF};font-size:20px;line-height:1.25;color:${INK};text-decoration:underline;text-decoration-color:${TEAL};text-decoration-thickness:2px;text-underline-offset:3px;">${escHtml(tm[1])}</a></p>`
        : `<p style="margin:0 0 4px 0;font-family:${FONT_SERIF};font-size:20px;color:${INK};">${renderInline(title)}</p>`;
      return titleHtml + (desc
        ? `<p style="margin:0 0 20px 0;font-family:${FONT_SANS};color:${INK};">${renderInline(desc)}</p>`
        : `<div style="margin-bottom:20px;"></div>`);
    })
    .join("\n");

  // #4040: posição própria derivada da SEÇÃO (`use-melhor`, `radar`) em vez do
  // `inline` genérico — senão o CTA cairia no mesmo utm_campaign do "aqui" da
  // APRESENTAÇÃO, dos wordmarks e de qualquer link no meio da prosa, e não
  // daria pra medir se a seção mais clicada da peça é de fato o melhor lugar
  // pro convite de cadastro. Na 2606-07 esse link raiz aparecia 7× com o MESMO
  // utm_campaign — os cliques chegavam somados e sem origem.
  const posicao = slugifySecao(displayTitle);
  const ctaHtml = (texto: string) =>
    `<p style="margin:0 0 20px 0;font-family:${FONT_SANS};color:${INK};">${renderInline(texto, posicao)}</p>`;

  return header + (intro ? ctaHtml(intro) : "") + itemsHtml + (footer ? ctaHtml(footer) : "");
}

/**
 * Parsing da lista de links (Use Melhor/Radar/Outras Notícias), compartilhado
 * por e-mail e web (#9872): CTA de abertura/fecho da seção e os itens
 * `{ title, desc }`, com `title` sendo a linha `[título](url)` crua.
 */
export function parseLinkListChunk(chunk: string): {
  intro: string | null;
  footer: string | null;
  items: Array<{ title: string; desc: string }>;
} {
  const lines = chunk.split("\n");
  let content = lines.slice(1).join("\n").trim();

  // CTA de seção — parágrafo que CONTÉM um link markdown mas não COMEÇA com um,
  // na primeira ou na última posição da seção. Sem isto ele cairia no `descBuf`
  // e sairia concatenado no parágrafo de um dos tutoriais (o CTA do Use Melhor
  // renderizava como se fosse continuação da descrição de um item).
  //
  // A regra é inequívoca porque o template proíbe link na descrição ("No Use
  // Melhor e no Radar, o título é a âncora") — só título e CTA têm link, e só o
  // título COMEÇA com ele. Descrição sem link nunca é confundida.
  //
  // Aceita nas duas pontas de propósito: o CTA fecha ou abre a seção conforme a
  // decisão editorial, sem exigir mudança de código pra mover a linha.
  //
  // Guard é `> 0`, não `> 1` (achado da review da PR #4189): com `> 1`, uma
  // seção que tivesse SÓ o CTA e nenhum item não disparava nenhum dos dois
  // ramos, o parágrafo caía no parser de itens (que exige linha começando com
  // `[`), não abria `currentTitle` e era DESCARTADO EM SILÊNCIO — saía só o
  // kicker. Não é o caminho de produção (Use Melhor tem 3 itens e Radar 7,
  // garantidos por monthly-click-sections.ts), mas descarte silencioso é a
  // mesma classe do #2794 e não deve existir numa função exportada.
  // `isCta` já protege contra falso positivo: título de item COMEÇA com `[`, e
  // descrição não tem link nenhum (regra do template).
  const isCta = (p: string) => !/^\[/.test(p) && /\]\(https?:\/\//.test(p);
  const paras = content.split(/\n\s*\n/).map((p) => p.trim()).filter((p) => p);
  let intro: string | null = null;
  let footer: string | null = null;
  let corpo = paras;
  if (corpo.length > 0 && isCta(corpo[0])) {
    intro = corpo[0];
    corpo = corpo.slice(1);
  }
  if (corpo.length > 0 && isCta(corpo[corpo.length - 1])) {
    footer = corpo[corpo.length - 1];
    corpo = corpo.slice(0, -1);
  }
  if (intro || footer) content = corpo.join("\n\n");

  // Items: [título](url) + blank line + descrição (separados por blank entre itens).
  // split(/\n\n+/) quebra título e descrição em chunks separados — a descrição
  // ficaria sem título e renderizaria como negrito indevidamente.
  // Fix: agrupar por linha de inline link (nova entrada = [título](url)).
  const TITLE_RE = /^\[.+\]\(https?:\/\/[^)]+\)/;
  const nonBlankLines = content.split("\n").map((l) => l.trim()).filter((l) => l);

  const parsed: Array<{ title: string; desc: string }> = [];
  let currentTitle: string | null = null;
  const descBuf: string[] = [];

  for (const line of nonBlankLines) {
    if (TITLE_RE.test(line)) {
      if (currentTitle !== null) {
        parsed.push({ title: currentTitle, desc: descBuf.join(" ").trim() });
        descBuf.length = 0;
      }
      currentTitle = line;
    } else {
      descBuf.push(line);
    }
  }
  if (currentTitle !== null) {
    parsed.push({ title: currentTitle, desc: descBuf.join(" ").trim() });
  }

  return { intro, footer, items: parsed };
}

/** @deprecated back-compat: use renderLinkListSection. */
export function renderOutrasNoticias(chunk: string): string {
  return renderLinkListSection(chunk, "Outras Notícias do Mês");
}

/**
 * Pill outline compartilhado (#2790) entre `renderEncerramento` e
 * `renderSocialFooter` — mesmo idioma visual (fundo + borda BEGE + radius
 * 999px), variando só tamanho/padding/fundo entre os 2 usos. `renderCtaButton`
 * (acima) NÃO usa este helper: sua estrutura é diferente (background/borda no
 * `<td>` externo pra centralização via tabela, não no `<a>`) — refatorar pra
 * unificar mudaria a estrutura de tags do botão CTA sem necessidade real
 * (visualmente idêntico hoje), então foi deixado como está.
 */
function renderPillLink(
  label: string,
  url: string,
  opts: { fontSize?: number; padding?: string; background?: string } = {},
): string {
  const { fontSize = 16, padding = "12px 22px", background = COLORS.paper } = opts;
  return `<a href="${escHtml(url)}" style="display:inline-block;background:${background};border:1px solid ${BEGE};border-radius:999px;padding:${padding};margin:0 8px 10px 0;font-family:${FONT_SANS};font-size:${fontSize}px;font-weight:bold;color:${INK};text-decoration:none;">${escHtml(label)}</a>`;
}

/** Fallback histórico quando uma lista de pills não tem parágrafo-label
 *  próprio imediatamente anterior (#4968) — mesmo texto de sempre. */
const DEFAULT_CURADORIA_LABEL = "Acesse nossas curadorias:";

/**
 * Encerramento no padrão da diária (#DS Tier 3): kicker "Para encerrar" + texto
 * de fechamento numa caixa bege; curadorias (bullets `- [texto](url)`) viram
 * pills outline. Degrada pra só kicker + caixa bege quando o conteúdo é simples.
 *
 * #4968: suporta N grupos de pills rotulados na mesma seção (antes só existia
 * 1 grupo, com label hardcoded). Cada bloco (separado por linha em branco no
 * `body`) que contém pelo menos 1 bullet-link vira o próprio grupo — as
 * linhas não-link DESSE MESMO bloco (ex: "Curadorias:" numa linha logo acima
 * dos bullets, sem linha em branco entre as duas) formam o candidato a label:
 * se terminar em `:`, vira o rótulo daquele grupo (consumido, não renderizado
 * como prose); senão (ou se não houver linha não-link nenhuma), cai no
 * fallback `DEFAULT_CURADORIA_LABEL` — mesmo guard de sempre contra label
 * duplicado (#3181/#3183: uma linha solta tipo "Acesse:" nunca vira prose).
 */
/** Grupo de pills do PARA ENCERRAR (#9872): rótulo + links crus (sem UTM). */
export interface EncerramentoPillGroup {
  label: string;
  pills: Array<{ label: string; rawUrl: string }>;
}

/**
 * Parsing do PARA ENCERRAR, compartilhado por e-mail e web (#9872): blocos de
 * prosa antes do fecho (`head`), grupos de pills e o último bloco de prosa
 * (`last`, que o e-mail põe na caixa bege). Mesmas regras de rótulo do #4968.
 */
export function parseEncerramento(body: string): { head: string[]; groups: EncerramentoPillGroup[]; last: string } {
  const blocks = body.split(/\n\n+/).map((b) => b.trim()).filter(Boolean);
  const proseBlocks: string[] = [];
  const groups: EncerramentoPillGroup[] = [];
  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const nonLink: string[] = [];
    const groupPills: Array<{ label: string; rawUrl: string }> = [];
    for (const line of lines) {
      const m = line.match(/^[-*]\s+\[(.+?)\]\((https?:\/\/[^)]+)\)\s*$/);
      if (m) {
        groupPills.push({ label: m[1], rawUrl: m[2] });
      } else {
        nonLink.push(line);
      }
    }
    if (groupPills.length) {
      // Candidato a label = as linhas não-link DESTE bloco. Só vira rótulo se
      // terminar em ":" — qualquer outra coisa ("Acesse:" legado, redação
      // livre) é descartada como sempre (guard #3181/#3183 preservado).
      const candidateLabel = nonLink.join(" ").trim();
      const label = candidateLabel.endsWith(":") ? candidateLabel : DEFAULT_CURADORIA_LABEL;
      groups.push({ label, pills: groupPills });
    } else if (nonLink.length) {
      proseBlocks.push(nonLink.join(" "));
    }
  }
  return {
    head: proseBlocks.slice(0, -1),
    groups,
    last: proseBlocks.length ? proseBlocks[proseBlocks.length - 1] : "",
  };
}

/**
 * Posição de UTM de uma pill (#4040): por RÓTULO (`pill-cursos-de-ia`,
 * `pill-livros-sobre-ia`) — com o `pill` genérico as duas curadorias caíam
 * no mesmo utm_campaign e eram indistinguíveis.
 */
export function pillPosicao(label: string): string {
  return `pill-${slugifySecao(label)}`;
}

export function renderEncerramento(body: string): string {
  const parsed = parseEncerramento(body);
  const { head, last } = parsed;
  const pillGroups = parsed.groups.map((g) => ({
    label: g.label,
    pills: g.pills.map((p) => renderPillLink(p.label, normalizeKnownUrl(p.rawUrl, pillPosicao(p.label)))),
  }));

  const parts: string[] = [renderKicker("Para encerrar")];
  for (const p of head) parts.push(`<p style="margin:0 0 16px 0;font-family:${FONT_SANS};">${renderInline(p)}</p>`);
  for (const group of pillGroups) {
    parts.push(
      `<p style="margin:16px 0 8px 0;font-family:${FONT_SANS};font-size:12px;font-weight:bold;letter-spacing:${LS_LABEL};text-transform:uppercase;color:${INK};">${breakBrandDomainAutolink(escHtml(group.label))}</p>`,
    );
    // #2139: centralizar via table align="center" + margin:0 auto (Outlook word-renderer
    // ignora align= em <table> — margin:auto garante centralização no Outlook 2007–2019).
    parts.push(`<table role="presentation" align="center" cellpadding="0" cellspacing="0" style="margin:0 auto;"><tr><td style="text-align:center;">${group.pills.join("")}</td></tr></table>`);
  }
  if (last) {
    // #11483: convite no formato de ícones ("Siga a diar.ia.br:" + links de
    // rede) vira a fileira de ícones; qualquer outro texto sai como sempre.
    const icons = parseSocialInviteIcons(last);
    const inner = icons
      ? `<p style="margin:0;font-family:${FONT_SANS};">${renderInline(icons.lead)}</p>${renderSocialInviteIconsHtml(icons.links, {
          textColor: INK,
          fontFamily: FONT_SANS,
          hrefFor: (_label, url) => normalizeKnownUrl(url),
        })}`
      : `<p style="margin:0;font-family:${FONT_SANS};">${renderInline(last)}</p>`;
    parts.push(
      `<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background:${BEGE};border-radius:12px;margin:16px 0 0;"><tr><td style="padding:24px 28px;${icons ? "text-align:center;" : ""}">${inner}</td></tr></table>`,
    );
  }

  return parts.join("\n");
}

/**
 * Deriva o código de edição do É IA? mensal no formato de ciclo `{YYMM}-{MM}`,
 * onde YYMM é o mês do CONTEÚDO e MM é o mês do ENVIO (conteúdo + 1).
 * Ex: "2605" → "2605-06" (digest de maio, enviado em junho).
 *     "2612" → "2612-01" (digest de dezembro, enviado em janeiro do ano seguinte).
 *
 * #2115: formato novo ciclo substitui o legado AAMMDD (ex-"260531") que era
 * confuso pro leitor que recebia em junho e via "edição de 31 de maio".
 * Back-compat: edition=260531 em links/votos antigos continua funcionando no
 * Worker — as chaves KV são opacas e cada link lê suas próprias chaves.
 */
export function eiaEditionFromYymm(yymm: string): string {
  const contentMonth = parseInt(yymm.slice(2, 4), 10);
  const sendMonth = (contentMonth % 12) + 1;
  return `${yymm}-${String(sendMonth).padStart(2, "0")}`;
}

/** Pure (#11790): remove as linhas "Resultado da última edição: ..." do 01-eia.md. */
export function stripPrevResultLine(eiaMd: string): string {
  const re = /^\s*Resultado da última edição:/i;
  const lines = eiaMd.split(/(?<=\n)/);
  if (!lines.some((l) => re.test(l))) return eiaMd; // preserva CRLF/bytes
  return lines.filter((l) => !re.test(l)).join("");
}

/**
 * Pure (#1914): extrai a legenda/crédito do `01-eia.md` (o corpo após o header
 * `**É IA?**`, sem o frontmatter `eia_answer`). É essa legenda que vira o crédito
 * da imagem no card do É IA? mensal. Retorna "" se não achar corpo.
 *
 * #11790: descarta a linha "Resultado da última edição: X%" da diária, que é o
 * resultado da edição anterior à escolhida e contradiz o resultado do ciclo
 * (injetado à parte, #2709). A cópia da Etapa 3 já remove a linha
 * (`monthly-eia-copy.ts`); isto cobre cópia manual (`trocar-eia`, ciclo antigo).
 */
export function parseEiaLegend(eiaMd: string): string {
  const noFront = stripPrevResultLine(eiaMd).replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n/, "");
  // Remove a linha de header (`**É IA?**` ou `É IA?`), pega o resto. Sem `\b`:
  // o boundary ASCII não casa antes de `É` nem depois de `*` (#1914 review).
  const lines = noFront.split(/\r?\n/);
  const startIdx = lines.findIndex((l) => /É\s*IA\?/.test(l)); // \s* tolera 2+ espaços
  const body = (startIdx >= 0 ? lines.slice(startIdx + 1) : lines).join("\n").trim();
  return body;
}

/**
 * Crédito do bloco É IA? (#1914, extraído no #9872 para a web reusar): a
 * legenda do `01-eia.md` quando vem, senão o corpo do chunk — descartando um
 * corpo que seja só placeholder `[...]` (#1915 review), que nunca pode vazar
 * como crédito.
 */
export function eiaCreditContent(chunk: string, creditOverride?: string): string {
  const fallbackBody = chunk.split("\n").slice(1).join("\n").trim();
  const cleanFallback = /^\[[\s\S]*\]$/.test(fallbackBody) ? "" : fallbackBody;
  return creditOverride?.trim() || cleanFallback;
}

/** #3904: default do domínio de marca — poll.diaria.workers.dev segue ativo
 * só por compat de links de VOTO já enviados em ciclos passados. */
export function eiaWorkerUrl(): string {
  return process.env.POLL_WORKER_URL ?? DIARIA_EIA_URL;
}

/** URL crua (sem UTM) do "Ver ranking" — leaderboard anual do `brand` (#9865). */
export function eiaLeaderboardRawUrl(yymm: string, brand: Brand): string {
  return `${eiaWorkerUrl()}/leaderboard/20${yymm.slice(0, 2)}?brand=${brand}`;
}

/**
 * Renders the É IA? section (#465). Layout espelha a diária (#1918): imagens
 * A/B lado a lado, clicáveis (o voto vai no clique da própria imagem — sem
 * botão), empilhando no mobile via `.mob-stack`; frase "Clique na imagem que
 * foi gerada por IA.". Voto vai pro leaderboard `brand={utmProfile.pollBrand}`
 * (#1905, brand parametrizado desde #4510 — era `brand=clarice` hardcoded).
 * `creditOverride` (#1914): legenda vinda do `01-eia.md` — quando presente,
 * substitui o corpo do chunk (que na mensal é só um placeholder `[...]`).
 * `prevResultLine` (#2709): linha "Resultado da última edição: X% acertaram",
 * espelhando a diária — opt-in (renderiza só quando o caller tiver o dado;
 * ver nota no PR sobre a fonte ainda não estar plugada na mensal).
 * `utmProfile` (#4510): default `CLARICE_UTM_PROFILE` preserva o
 * comportamento histórico (merge tag `{{ contact.EMAIL }}` da Brevo,
 * `brand=clarice`) pra todo caller que não passa o argumento — inclusive
 * TODOS os testes existentes que chamam `renderEia` direto. A variante
 * Brevo apoiadores (`draftToEmail(..., APOIADORES_BREVO_UTM_PROFILE)`)
 * precisa de um `brand` isolado — ver docstring de `MonthlyUtmProfile`. (A
 * variante Beehiiv original, que motivou este design, usava o formato
 * `{{email}}`; `draftToEmailBeehiiv`/`BEEHIIV_UTM_PROFILE` foram removidos
 * por #7121, sem consumidor de runtime.)
 */
export function renderEia(
  chunk: string,
  yymm: string,
  imageUrlA?: string,
  imageUrlB?: string,
  creditOverride?: string,
  prevResultLine?: string | null,
  utmProfile: MonthlyUtmProfile = CLARICE_UTM_PROFILE,
): string {
  const content = eiaCreditContent(chunk, creditOverride);
  const workerUrl = eiaWorkerUrl();
  const edition = eiaEditionFromYymm(yymm);
  // #1905/#4510: brand + merge tag vêm do utmProfile — votos do É IA? mensal
  // vão pro leaderboard do brand do perfil (Clarice News por default,
  // isolado do diário), com a merge tag de email que a plataforma de envio
  // dessa audiência de fato substitui (Brevo vs. Beehiiv).
  // #5675: keep edition/choice out of the query string so ESP quoted-printable
  // encoding cannot reinterpret `=26` as `&`. The poll Worker accepts this
  // path form and normalizes it to the existing handler.
  const voteUrlA = `${workerUrl}/vote/${edition}/A?email=${utmProfile.pollMergeTag}&amp;brand=${utmProfile.pollBrand}`;
  const voteUrlB = `${workerUrl}/vote/${edition}/B?email=${utmProfile.pollMergeTag}&amp;brand=${utmProfile.pollBrand}`;

  // #1918: imagem clicável (sem botão), lado a lado e empilhando no mobile —
  // espelha o renderEIA da diária. O voto vai no clique da própria imagem.
  const imageCell = (label: "A" | "B", imgUrl: string | undefined, voteUrl: string): string => {
    // #1923 review: só envolve em <a> de voto quando há imagem — sem imagem, o
    // placeholder cinza não deve ser clicável/votável.
    const inner = imgUrl
      ? `<a href="${voteUrl}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;display:block;"><img src="${escHtml(imgUrl)}" alt="Imagem ${label}" width="100%" style="display:block;width:100%;height:auto;border-radius:6px;" border="0" /></a>`
      : `<div style="width:100%;height:160px;background:${BEGE};border:2px dashed ${INK};border-radius:6px;text-align:center;line-height:160px;color:${INK};font-family:${FONT_SANS};font-size:12px;">Imagem ${label}</div>`;
    return inner;
  };

  // #2709: renderiza só quando o caller passar o dado (ver nota acima).
  // #3181/#3183 self-review: a issue original pedia portar o tratamento do
  // PR#3179 aqui (ponto ● teal + label ink, bold+uppercase+letter-spacing) —
  // mas a diária JÁ tinha ido além disso: o commit 42c4a266/8a275b5e (#3220)
  // destylizou o prevResultLine da diária a pedido do editor, "pra ler como
  // frase comum, não como label gritado" (ver newsletter-render-html.ts
  // renderEIA) — removeu bold/uppercase/letter-spacing/ponto por completo,
  // virou parágrafo de corpo puro (FONT_BODY 16px line-height:1.5 ink).
  // Portar o estado intermediário da issue criaria drift NOVO (mensal com
  // ponto+label-style, diária sem) — o objetivo de #3181/#3183 é eliminar
  // drift, não recriá-lo. Aplicado aqui o estado ATUAL da diária (parity real).
  const prevResultHtml = prevResultLine
    ? `\n    <p style="margin:6px 0 0;font-family:${FONT_SANS};font-size:16px;line-height:1.5;color:${INK};">${renderInline(prevResultLine)}</p>`
    : "";

  return renderKicker("É IA?") + `
<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background:${BEGE};border-radius:12px;margin:0;">
  <tr><td style="padding:24px 28px;">

    <!-- Título -->
    <!-- #3183: line-height 1.2 (era 1.15) — mesmo valor das outras manchetes
         26px serif da mensal (renderDestaque titleHtml) e da diária (PR#3182,
         Refs #3104: headline/introCallout/boxDivulgacao/É IA? title, todas 1.2). -->
    <p style="margin:0;font-family:${FONT_SERIF};font-size:26px;line-height:1.2;color:${INK};">Clique na imagem que foi gerada por IA</p>

    <!-- Imagens A / B empilhadas (A acima de B), como na diária (#2541) -->
    <!-- #2709: margin-top:22px compensa a remoção do margin do título acima (item 2) —
         mesmo valor da diária (newsletter-render-html.ts renderEIA), que usa essa margem
         na tabela de imagens (não no título) pra abrir espaço depois do título. -->
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-top:22px;">
      <tr><td>${imageCell("A", imageUrlA, voteUrlA)}</td></tr>
      <tr><td style="padding-top:16px;">${imageCell("B", imageUrlB, voteUrlB)}</td></tr>
    </table>

    <!-- Crédito -->
    <p style="margin:16px 0 0;font-family:${FONT_SANS};font-size:12px;color:${INK};">${renderInline(content)}</p>
${prevResultHtml}

    <!-- Leaderboard -->
    <p style="margin:12px 0 0;font-family:${FONT_SANS};font-size:12px;color:${INK};">
      <a href="${escHtml(normalizeKnownUrl(eiaLeaderboardRawUrl(yymm, utmProfile.pollBrand), "leaderboard"))}" style="color:${INK};text-decoration:none;border-bottom:1px solid ${TEAL};">Ver ranking</a>
    </p>

  </td></tr>
</table>`;
}

/**
 * Normaliza um label de seção, removendo bold (`**...**`), brackets escapados
 * (`\[...\]`) ou nus (`[...]`) e espaços. Necessário pois o Drive exporta
 * Google Docs com formatação markdown (negrito, brackets) que o parser original
 * não reconhecia.
 *
 * Exemplos:
 *   "**REMETENTE**"           → "REMETENTE"
 *   "**\\[INTRO\\]**"         → "INTRO"
 *   "**[CLARICE — DIVULGAÇÃO]**" → "CLARICE — DIVULGAÇÃO"
 *   "**DESTAQUE 1 | ANTHROPIC**" → "DESTAQUE 1 | ANTHROPIC"
 */
export function normalizeLabel(line: string): string {
  return line
    .trim()
    .replace(/^\*\*+/, "")
    .replace(/\*\*+$/, "")
    .replace(/^\\?\[/, "")
    .replace(/\\?\]$/, "")
    .trim();
}

/** Parses the header chunk (before first ---) to extract subject, preview, intro. */
export function parseHeaderChunk(chunk: string): {
  subjectOptions: string[];
  preview: string;
  intro: string;
} {
  // Pre-normaliza: strip `**` ao redor de labels canônicos pra os regex abaixo funcionarem.
  // (Drive exporta `**ASSUNTO**` em vez de `ASSUNTO`; mantemos os regex simples.)
  const text = chunk
    .trim()
    .replace(/^\*\*(REMETENTE|ASSUNTO|PREVIEW|INTRO)\*\*\s*$/gm, "$1")
    .replace(/^\*\*\\?\[(REMETENTE|ASSUNTO|PREVIEW|INTRO)\\?\]\*\*\s*$/gm, "$1");

  const subjectOptions: string[] = [];
  let preview = "";
  let intro = "";

  // Find ASSUNTO section
  const assuntoMatch = text.match(
    /ASSUNTO[^\n]*\n([\s\S]*?)(?=\nPREVIEW|\nINTRO|$)/
  );
  if (assuntoMatch) {
    const lines = assuntoMatch[1].trim().split("\n").filter((l) => l.trim());
    for (const line of lines) {
      const m = line.match(/^\d+\.\s+(.+)$/);
      if (m) subjectOptions.push(m[1].trim());
    }
    // Fallback (#XXXX): se ASSUNTO não tem lista numerada, tratar conteúdo como
    // subject único. Drive doc só lista 1 ASSUNTO sem numeração.
    if (subjectOptions.length === 0 && lines.length > 0) {
      subjectOptions.push(lines.join(" ").trim());
    }
  }

  // Find PREVIEW section
  const previewMatch = text.match(/\nPREVIEW\n+([\s\S]*?)(?=\nINTRO|$)/);
  if (previewMatch) preview = previewMatch[1].trim();

  // Find INTRO section
  const introMatch = text.match(/\nINTRO\n+([\s\S]*)$/);
  if (introMatch) intro = introMatch[1].trim();

  return { subjectOptions, preview, intro };
}

/**
 * #2645/#2790/#4829: URLs canônicas dos canais sociais da marca diar.ia.br,
 * reusadas no rodapé co-brand do shell mensal. Vêm de `canonical-urls.ts`
 * (`DIARIA_{FACEBOOK,LINKEDIN,INSTAGRAM,THREADS,X,YOUTUBE}_PAGE_URL`/`_URL`) —
 * fonte única compartilhada com `build-link-ctr.ts`, `stitch-newsletter.ts` e
 * `lint-social-md.ts` (#2790 substituiu os literais hardcoded que existiam
 * aqui antes, cada um copiado independentemente nesses outros pontos).
 *
 * Ordem (#4829, alinhada ao rodapé configurado na UI do Beehiiv da diária):
 * LinkedIn → Instagram → Threads → Facebook → X → YouTube. Alinhamento
 * preventivo — `renderSocialFooter()` está exportada mas não usada hoje (ver
 * docstring da função abaixo), então esta mudança não altera nenhum e-mail
 * enviado.
 */
const SOCIAL_LINKS: ReadonlyArray<{ label: string; url: string }> = [
  { label: "LinkedIn", url: DIARIA_LINKEDIN_PAGE_URL },
  { label: "Instagram", url: DIARIA_INSTAGRAM_URL },
  { label: "Threads", url: DIARIA_THREADS_URL },
  { label: "Facebook", url: DIARIA_FACEBOOK_PAGE_URL },
  { label: "X", url: DIARIA_X_URL },
  { label: "YouTube", url: DIARIA_YOUTUBE_SUBSCRIBE_URL }, // #12069: CTA de inscrição
];

/**
 * #2645: ponto único de injeção do logo Clarice quando o asset existir. Enquanto
 * vazio (hoje — decisão do editor 260701: sem asset ainda), o header renderiza o
 * nome "Clarice" via tipografia/cor do DS (co-brand TEXTUAL, não uma cópia do
 * header da diária). Setar esta constante para uma URL de imagem troca o header
 * pra `<img>` sem qualquer outra mudança de código.
 */
const COBRAND_LOGO_URL = "";

/**
 * Header/capa do shell mensal (#2645): co-brand Clarice × diar.ia.br. Decisão do
 * editor (Gate 1, `/diaria-develop` 260701, comentário durável em #2645): o
 * mensal é uma parceria Clarice com identidade PRÓPRIA — não uma cópia visual do
 * header da diária. "Clarice" ganha destaque tipográfico (serif DS + teal, mesmo
 * tratamento visual dos títulos de destaque) com "Clarice × diar.ia.br" abaixo,
 * indicando a parceria.
 */
export function renderCobrandHeader(): string {
  const wordmark = COBRAND_LOGO_URL
    ? `<img src="${escHtml(COBRAND_LOGO_URL)}" alt="Clarice" style="display:block;height:32px;width:auto;margin:0 0 6px 0;" />`
    // #1955/#2645: font-size restrito à type scale {12,16,22,26}px do DS — 26px
    // (mesmo tamanho do <h2> de título de destaque, renderDestaque) em vez de 28px.
    // #3181: cor TEAL preservada (fora de escopo) — 26px bold qualifica como
    // "large text" do WCAG (exige só 3:1), teal passa nesse limiar.
    // #3183: line-height 1.2 (era 1.15) — mesma unificação do título do É IA?
    // acima e das manchetes 26px serif da diária (PR#3182).
    : `<div style="font-family:${FONT_SERIF};font-size:26px;font-weight:bold;color:${TEAL};line-height:1.2;">Clarice</div>`;
  return `<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 28px 0;"><tr><td>
    ${wordmark}
    <div style="margin:6px 0 0;font-family:${FONT_SANS};font-size:12px;font-weight:bold;letter-spacing:${LS_LABEL};text-transform:uppercase;color:${INK};">Clarice &times; diar.ia.br</div>
    <div style="border-bottom:1px solid ${BEGE};margin:18px 0 0;line-height:0;font-size:0;">&nbsp;</div>
  </td></tr></table>`;
}

/**
 * Footer do shell mensal (#2645): ícones sociais (LinkedIn/Instagram/Threads/
 * Facebook/X/YouTube, ordem #4829 — a lista fixa em `SOCIAL_LINKS` acima, NÃO
 * derivada de `platform.config.json#socials` em runtime — #2790: comentário
 * anterior aqui afirmava o contrário; se o editor desabilitar um canal no
 * config, este footer não reflete automaticamente) que o Brevo não anexa automaticamente
 * (diferente do Beehiiv, que envolve a diária no seu shell configurável de
 * publicação, com esses ícones no footer). Renderizados
 * como pills outline (mesmo idioma visual de `renderEncerramento`/`renderCtaButton`
 * — INK sobre PAPER com borda BEGE) em vez de `<svg>` inline: suporte de SVG em
 * clientes de email é inconsistente (Outlook/Gmail app frequentemente removem),
 * enquanto o pill de texto já é um padrão testado no resto do render mensal.
 */
export function renderSocialFooter(): string {
  // #1955/#2645: font-size restrito à type scale {12,16,22,26}px do DS — 12px
  // (mesmo tamanho de renderKicker/legendas) em vez de 13px.
  const pills = SOCIAL_LINKS.map(({ label, url }) =>
    renderPillLink(label, url, { fontSize: 12, padding: "10px 18px", background: PAPER }),
  ).join("");
  return `<div style="border-top:1px solid ${BEGE};margin:28px 0 20px 0;line-height:0;font-size:0;">&nbsp;</div>
  <p style="margin:0 0 12px 0;font-family:${FONT_SANS};font-size:12px;font-weight:bold;letter-spacing:${LS_LABEL};text-transform:uppercase;color:${INK};">Siga a Clarice &times; diar.ia.br</p>
  <table role="presentation" align="center" cellpadding="0" cellspacing="0" style="margin:0 auto;"><tr><td style="text-align:center;">${pills}</td></tr></table>`;
}

/** Wraps rendered HTML parts in a full email document. */
export function wrapEmail(subject: string, bodyParts: string[]): string {
  // #1935: régua entre seções no teal da marca (era cinza #e0e0e0).
  // #DS: sem <hr> entre seções — a régua vive ao lado do kicker (renderKicker),
  // como na diária. Aqui só um respiro vertical entre os blocos.
  const divider = `<div style="line-height:28px;font-size:0;">&nbsp;</div>`;
  const body = bodyParts.join(divider);

  // #2635: buildMensalStyleBlock (newsletter-styles.ts) constrói o bloco <style> a
  // partir do módulo compartilhado. PRESERVA o output atual da mensal — só a media
  // query .mob-stack (#1918), sem o reset body/img/table de emailBaseRules. Adotar a
  // base compartilhada na mensal é follow-up editorial (mudaria o render por causa do
  // `table { border-collapse:collapse; }` em tabelas arredondadas sem guard inline —
  // ver nota de escopo em newsletter-styles.ts). #2645: agora também emite o dark
  // theme (canvas), com o INK do DS explícito (o módulo não importa design-tokens).
  // #13525: o card, o texto e os boxes também ganham modo escuro — antes só o
  // canvas escurecia e o Mail do iOS deixava texto escuro sobre card escuro.
  // #14834: modo escuro desligado (`EMAIL_DARK_MODE_ENABLED`) — o e-mail declara
  // `light only` e sai branco no Mail do iOS em modo escuro, como a diária do
  // Kit. Sem nenhuma regra de dark mode e sem as classes `dm-*`.
  const styleBlock = buildMensalStyleBlock(SHELL, EMAIL_DARK_MODE_ENABLED ? INK : null, emailDarkModeRules());
  const lightOnlyRule = emailLightOnlyRootRule();
  const lightOnlyStyle = lightOnlyRule ? `\n  <style>\n    ${lightOnlyRule}\n  </style>` : "";
  // Header co-brand + footer social do shell #2645 REMOVIDOS a pedido do editor
  // (260703): a APRESENTAÇÃO já faz o co-brand textual no topo, e o footer social
  // era redundante. renderCobrandHeader/renderSocialFooter seguem exportadas pra
  // reuso futuro (ex: quando houver logo). Ver issue de remoção.
  return markEmailDarkMode(`<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${emailColorSchemeMetaTags("  ")}
  <title>${escHtml(subject)}</title>
  ${styleBlock}${lightOnlyStyle}
</head>
<body style="margin:0;padding:0;background:${SHELL};">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" class="ds-canvas">
    <tr>
      <td align="center" style="padding:20px 10px;">
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="600" style="max-width:600px;background:${PAPER};">
          <tr>
            <td style="padding:36px 32px;font-family:${FONT_SANS};color:${INK};font-size:16px;line-height:1.62;">
              ${body}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`);
}

// #2794: vocabulário de labels SEM negrito — usado como defesa em profundidade
// quando o writer-monthly emite `DESTAQUE 1 | TEMA` em texto plano (causa raiz
// real do ciclo 2606-07: sem `**`, splitByLabels não separava NADA e o draft
// inteiro caía no fallback renderParagraphs — zero imagens, zero seções).
//
// Deliberadamente restrito, DUPLAMENTE:
//   1. Labels de vocabulário FIXO (sem parte variável) exigem match da linha
//      INTEIRA ($ ancorado) — uma linha de prosa comum não pode virar seção
//      por acidente. Só os 3 formatos com parte variável (`DESTAQUE N | TEMA`,
//      `CLARICE — ...`, `É IA? ...`) usam prefixo.
//   2. CASE-SENSITIVE (sem flag `/i`) — o template sempre emite labels em
//      CAIXA ALTA ("PREVIEW", "DESTAQUE 1 | BRASIL"). Prosa comum do corpo
//      não é toda-maiúscula, então isso evita falso-positivo em corpo que
//      contenha a MESMA palavra em caixa mista como texto comum (ex: a
//      palavra "Preview" apareceria como body text sem ser confundida com
//      o label `PREVIEW`; sem essa restrição um teste real capturou esse
//      exato colapso — 3 seções em vez de 2 porque "Preview" virou boundary).
const FIXED_LABEL_RE_NO_BOLD =
  /^(REMETENTE|ASSUNTO(\s*\(\s*3\s*OP[ÇC][ÕO]ES\s*\))?|PREVIEW|APRESENTA[ÇC][ÃA]O|INTRO|V[ÍI]DEO DO M[ÊE]S|DIVULGA[ÇC][ÃA]O|LIVROS|CADASTRO|LIVRO( DO M[ÊE]S)?|LABORAT[ÓO]RIO CLARICE|USE MELHOR( DO M[ÊE]S)?|RADAR( DO M[ÊE]S)?|OUTRAS NOT[ÍI]CIAS DO M[ÊE]S|ENCERRAMENTO|PARA ENCERRAR)$/;
// "É IA?" não-bold só é label quando é a linha INTEIRA ("É IA?") ou seguido de
// travessão ("É IA? — DESTAQUE DO MÊS") — NUNCA prosa que começa com a pergunta
// ("É IA? do mês: duas versões..."), que senão vira 2ª seção e renderiza o card
// duas vezes (incidente 2606-07). DESTAQUE/CLARICE seguem como prefixo (têm
// parte variável estruturada, não colidem com prosa).
const VARIABLE_TAIL_LABEL_RE_NO_BOLD = /^(DESTAQUE \d+\b|CLARICE —|É ?IA\?(?:\s*[—–-]|\s*$))/;

/**
 * Detecta se uma linha é um label de seção (formatado como `**LABEL**` ou
 * `**\[LABEL\]**` no Drive markdown, OU — #2794 — em texto plano sem negrito,
 * restrito ao vocabulário conhecido). Não depende de `---` separators.
 */
export function isSectionLabel(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("**") && trimmed.endsWith("**")) {
    const normalized = normalizeLabel(trimmed);
    // #1904-followup: aceita os rótulos com OU sem " DO MÊS" — o editor encurta
    // pra "USE MELHOR"/"RADAR" (igual ao diário). Sufixo opcional cobre ambos.
    // "RADAR"/"USE MELHOR" são ancorados ao fim ($) porque são palavras comuns:
    // sem o $, uma linha 100%-bold tipo **RADAR DA OPENAI** viraria seção espúria.
    return /^(REMETENTE|ASSUNTO|PREVIEW|APRESENTAÇÃO|APRESENTACAO|INTRO|V[ÍI]DEO\s+DO\s+M[ÊE]S$|DIVULGAÇÃO$|LIVROS$|CADASTRO$|LIVRO(\s+DO\s+M[ÊE]S)?$|DESTAQUE\s+\d+|CLARICE\s+—|CLARICE\s*[—–-]\s*TUTORIAL\b|LABORAT[ÓO]RIO\s+CLARICE|USE\s+MELHOR(\s+DO\s+M[ÊE]S)?$|RADAR(\s+DO\s+M[ÊE]S)?$|OUTRAS\s+NOTÍCIAS\s+DO\s+M[ÊE]S|É\s+IA\?|ENCERRAMENTO|PARA\s+ENCERRAR)/i.test(
      normalized
    );
  }
  // #2794: fallback sem negrito — ver comentário do vocabulário acima.
  return FIXED_LABEL_RE_NO_BOLD.test(trimmed) || VARIABLE_TAIL_LABEL_RE_NO_BOLD.test(trimmed);
}

/**
 * Splits draft text em chunks por section label (não por `\n---\n`).
 * Mais robusto: Drive export pode ou não preservar horizontal rules.
 */
export function splitByLabels(text: string): string[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const sections: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (isSectionLabel(line)) {
      if (current.length > 0) {
        const chunk = current.join("\n").trim();
        if (chunk) sections.push(chunk);
      }
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) {
    const chunk = current.join("\n").trim();
    if (chunk) sections.push(chunk);
  }

  // Strip horizontal rules residuais (caso o markdown ainda os tenha).
  return sections
    .map((s) => s.replace(/^---\s*$/gm, "").trim())
    .filter((s) => s.length > 0);
}

/**
 * Tipo de seção do draft mensal a partir do label normalizado (#9872).
 *
 * Fonte única do dispatch de `draftToEmail` e do render web
 * (`monthly-web-render.ts`) — um label novo reconhecido só num dos dois
 * faria a página web e o e-mail divergirem de conteúdo em silêncio.
 * Ordem e regras são as do dispatch histórico (#1904-followup, #1914, #2794).
 */
export type SectionKind =
  | { kind: "remetente" }
  | { kind: "assunto" }
  | { kind: "preview" }
  | { kind: "intro" }
  | { kind: "video-do-mes" }
  | { kind: "apresentacao" }
  | { kind: "divulgacao" }
  | { kind: "livros" }
  | { kind: "cadastro" }
  | { kind: "livro" }
  | { kind: "destaque"; n: number }
  | { kind: "clarice" }
  | { kind: "clarice-tutorial" }
  | { kind: "laboratorio" }
  | { kind: "use-melhor" }
  | { kind: "radar" }
  | { kind: "outras-noticias" }
  | { kind: "eia" }
  | { kind: "encerramento" }
  | { kind: "fallback" };

export function classifySection(label: string): SectionKind {
  if (label === "REMETENTE") return { kind: "remetente" };
  // #2794: tolera o sufixo " (3 OPÇÕES)" (template atual) — sem isso, o
  // match exato falhava e a seção inteira caía no fallback renderParagraphs.
  if (label === "ASSUNTO" || /^ASSUNTO\b/i.test(label)) return { kind: "assunto" };
  if (label === "PREVIEW") return { kind: "preview" };
  if (label === "INTRO") return { kind: "intro" };
  // #14708: seção própria do vídeo do mês, logo depois do resumo (modelo da Stack).
  if (/^V[ÍI]DEO\s+DO\s+M[ÊE]S$/i.test(label)) return { kind: "video-do-mes" };
  if (["APRESENTAÇÃO", "APRESENTACAO"].includes(label)) return { kind: "apresentacao" };
  if (label === "DIVULGAÇÃO") return { kind: "divulgacao" };
  if (label === "LIVROS") return { kind: "livros" };
  if (label === "CADASTRO") return { kind: "cadastro" };
  if (label === "LIVRO" || label === "LIVRO DO MÊS") return { kind: "livro" };
  // DESTAQUE — aceita `DESTAQUE N | TEMA` antigo E `DESTAQUE N\] TEMA` novo.
  const destaqueMatch = label.match(/^DESTAQUE\s+(\d+)/);
  if (destaqueMatch) return { kind: "destaque", n: Number(destaqueMatch[1]) };
  // Box do tutorial: kicker "Clarice Lab" (pedido do editor, 03/12/2026); a divulgação segue "Desconto exclusivo".
  // Aceita travessão, meia-risca ou hífen e sufixo depois de TUTORIAL ("CLARICE - TUTORIAL DO MÊS").
  if (/^CLARICE\s*[—–-]\s*TUTORIAL\b/.test(label)) return { kind: "clarice-tutorial" };
  if (label.startsWith("CLARICE —")) return { kind: "clarice" };
  if (label === "LABORATÓRIO CLARICE") return { kind: "laboratorio" };
  // #1904-followup: tolerante ao rótulo curto ("USE MELHOR DO MÊS" → "USE MELHOR").
  if (label === "USE MELHOR" || label === "USE MELHOR DO MÊS") return { kind: "use-melhor" };
  if (label === "RADAR" || label === "RADAR DO MÊS") return { kind: "radar" };
  if (label === "OUTRAS NOTÍCIAS DO MÊS") return { kind: "outras-noticias" };
  // #1914: tolera qualquer sufixo no rótulo ("É IA? — DESTAQUE DO MÊS" e
  // variantes de travessão/encurtamento do editor) além do curto "É IA?".
  if (label === "É IA?" || label.startsWith("É IA?")) return { kind: "eia" };
  // ENCERRAMENTO antigo + PARA ENCERRAR (renomeado pelo editor).
  if (label === "ENCERRAMENTO" || label === "PARA ENCERRAR") return { kind: "encerramento" };
  return { kind: "fallback" };
}

/** Subject candidato do corpo do ASSUNTO: 1º item numerado, senão o texto todo. */
export function parseAssuntoCandidate(body: string): string {
  const lines = body.split("\n").map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const m = line.match(/^\d+\.\s+(.+)$/);
    if (m) return m[1].trim();
  }
  return lines.length > 0 ? lines.join(" ").trim() : "";
}

/**
 * LIVRO no formato ANTIGO abre direto no parágrafo do livro
 * (`[**Título**](url), de Autor.`). Consumir essa linha como título deformaria a
 * caixa, então nesse caso o box sai sem título interno (comportamento
 * pré-260727, sem exigir migração dos snippets antigos).
 */
export function livroAbreComParagrafoDeLink(chunk: string): boolean {
  const linhas = chunk.split("\n");
  let k = 1;
  while (k < linhas.length && !linhas[k].trim()) k++;
  return (linhas[k] ?? "").trim().startsWith("[");
}

/** Converts draft.md content + optional chosen subject to { subject, previewText, html }.
 *
 * @param destaqueImageCaption #2018 — legenda das imagens geradas (ex: "Criada com Gemini",
 *   "Criada com ComfyUI"). Default: "Criada com IA". Lida de platform.config.json pelo caller.
 * @param utmProfile #4482 — perfil de UTM (source/medium/campaign builder) injetado em todo
 *   link do host de marca. Default `CLARICE_UTM_PROFILE` (comportamento histórico, #2975/#4040).
 *   A variante Brevo apoiadores (`monthly-apoiadores-brevo-render.ts`, apagado no #14049) passava
 *   `APOIADORES_BREVO_UTM_PROFILE` (sucessora de `BEEHIIV_UTM_PROFILE`, removida por #7121).
 */
export function draftToEmail(
  draft: string,
  chosenSubject: string | null,
  yymm: string,
  eiaImageUrlA?: string,
  eiaImageUrlB?: string,
  eiaCredit?: string,
  destaqueImageUrls?: Record<number, string>, // #1916: {1: url, 2: url, 3: url}
  destaqueImageCaption?: string, // #2018: legenda parametrizada do gerador
  livrosImageUrl?: string, // #editor: imagem do box de curadoria de livros
  eiaPrevResultLine?: string | null, // #2709: "Resultado da última edição: X% acertaram" — opt-in, ver renderEia
  utmProfile: MonthlyUtmProfile = CLARICE_UTM_PROFILE, // #4482: perfil de UTM por audiência
): { subject: string; previewText: string; html: string } {
  const text = draft.replace(/\r\n/g, "\n");
  const rawSections = splitByLabels(text);

  let subject = chosenSubject ?? "";
  let previewText = "";
  const bodyParts: string[] = [];

  // Helper: extrai conteúdo de um chunk (linhas após a primeira).
  const chunkBody = (chunk: string): string =>
    chunk.split("\n").slice(1).join("\n").trim();

  // #2975: liga o UTM `clarice-{ciclo}` pra todo link do host de marca renderizado
  // abaixo (wordmark + markdown links + CTA). `eiaEditionFromYymm` já deriva o
  // ciclo `{YYMM-conteúdo}-{MM-envio}` (ex: "2606" → "2606-07") — mesmo formato
  // usado no resto do email (É IA?, polls). `finally` garante reset mesmo em erro,
  // pra não vazar o ciclo dessa chamada pra um `draftToEmail` seguinte no mesmo processo.
  setMonthlyUtmCiclo(eiaEditionFromYymm(yymm), utmProfile);
  try {
    return draftToEmailBody();
  } finally {
    setMonthlyUtmCiclo(null);
    setMonthlyUtmSecao(null); // mesmo racional do reset de ciclo — não vaza pra chamada seguinte.
  }

  function draftToEmailBody(): { subject: string; previewText: string; html: string } {
  for (let idx = 0; idx < rawSections.length; idx++) {
    const chunk = rawSections[idx].trim();
    if (!chunk) continue;

    const firstLine = chunk.split("\n")[0].trim();
    const label = normalizeLabel(firstLine);

    // Seção corrente — os links markdown deste chunk saem com
    // `utm_campaign=clarice-{ciclo}-inline-{secao}`. Setado ANTES de qualquer
    // render* deste chunk; zerado após o loop (o header cobrand, o rodapé
    // social e o wrapEmail ficam com `inline-geral`, não herdam a última seção
    // do corpo).
    setMonthlyUtmSecao(label);

    const kind = classifySection(label);
    switch (kind.kind) {
      case "remetente": // metadata, não renderiza no corpo.
        break;
      case "assunto": {
        // ASSUNTO: extrai como subject (override se chosenSubject não setado).
        const candidate = parseAssuntoCandidate(chunkBody(chunk));
        if (!subject && candidate) subject = candidate;
        break;
      }
      case "preview":
        previewText = chunkBody(chunk).split("\n").join(" ").trim();
        break;
      case "intro": {
        // INTRO: sumário editorial do mês — render destacado (label teal + italic + border).
        const body = chunkBody(chunk);
        if (body) bodyParts.push(renderIntro(body));
        break;
      }
      case "video-do-mes": {
        const body = chunkBody(chunk);
        if (body) bodyParts.push(renderVideoDoMes(body));
        break;
      }
      case "apresentacao": {
        const body = chunkBody(chunk);
        if (body) bodyParts.push(renderParagraphs(body));
        break;
      }
      case "divulgacao":
        // DIVULGAÇÃO: box de divulgação/afiliado (bege) pra 1 item avulso (ex: acesso
        // a produto) antes do Use Melhor. Reusa o box do Clarice com rótulo "Divulgação".
        bodyParts.push(renderDivulgacaoBox(chunk));
        break;
      case "livros":
        // LIVROS: box promovendo a página de curadoria de livros da diar.ia.br (bege),
        // igual ao box de livros da diária. Reusa o box do Clarice com rótulo "Livros".
        bodyParts.push(renderClariceBox(chunk, "Livros", livrosImageUrl));
        break;
      case "cadastro":
        // CADASTRO (#12040): convite pra assinar a diária, no espaço que era do LIVROS.
        bodyParts.push(renderCadastroBox(chunk));
        break;
      case "livro":
        // LIVRO: box de indicação de UM livro (bege). Kicker = CATEGORIA da seção
        // ("Livro do mês"); título interno = primeira linha do bloco
        // ("Recomendação de leitura"). Decisão do editor 260727 — reverte o #3581,
        // que havia tirado o sufixo "do mês" E o título interno por redundância:
        // eram redundantes quando kicker e título diziam a mesma coisa, deixaram de
        // ser quando passaram a dizer coisas diferentes (categoria vs. natureza do
        // box). Sem imagem. Back-compat do formato antigo: `livroAbreComParagrafoDeLink`.
        bodyParts.push(renderClariceBox(chunk, "Livro do mês", undefined, livroAbreComParagrafoDeLink(chunk)));
        break;
      case "destaque":
        // #1916: imagem 2x1 por destaque; #2018: legenda parametrizada do gerador.
        bodyParts.push(renderDestaque(chunk, undefined, destaqueImageUrls?.[kind.n], destaqueImageCaption));
        break;
      case "clarice":
        bodyParts.push(renderClarice(chunk));
        break;
      case "clarice-tutorial":
        bodyParts.push(renderClariceTutorial(chunk));
        break;
      case "laboratorio":
        bodyParts.push(renderLaboratorio(chunk));
        break;
      case "use-melhor":
        bodyParts.push(renderLinkListSection(chunk, "Use Melhor")); // #1919: sem "do Mês"
        break;
      case "radar":
        bodyParts.push(renderLinkListSection(chunk, "Radar")); // #1919: sem "do Mês"
        break;
      case "outras-noticias":
        bodyParts.push(renderOutrasNoticias(chunk));
        break;
      case "eia":
        // #4510: `utmProfile` vem do closure de `draftToEmail` (parâmetro da
        // função externa) — sem repassar, `renderEia` cairia no default
        // `CLARICE_UTM_PROFILE` mesmo dentro do render Beehiiv.
        bodyParts.push(renderEia(chunk, yymm, eiaImageUrlA, eiaImageUrlB, eiaCredit, eiaPrevResultLine, utmProfile));
        break;
      case "encerramento": {
        const body = resolveMonthlyCreditMarkers(chunkBody(chunk), destaqueImageCaption);
        if (body) bodyParts.push(renderEncerramento(body));
        break;
      }
      case "fallback":
        // Fallback: render as plain paragraphs (chunk inteiro, com label).
        bodyParts.push(renderParagraphs(chunk));
        break;
      default: {
        // Guard de exaustividade: SectionKind novo sem case aqui não compila (#14708).
        const unhandled: never = kind;
        throw new Error(`SectionKind sem render no e-mail: ${JSON.stringify(unhandled)}`);
      }
    }
  }

  // Fora do corpo não existe "seção" — wrapEmail/header/rodapé caem em
  // `inline-geral` em vez de herdar a última seção iterada.
  setMonthlyUtmSecao(null);

  return {
    subject,
    previewText,
    html: wrapEmail(subject, bodyParts),
  };
  }
}
