/**
 * newsletter-render-html.ts (#1889)
 *
 * Render phase: NewsletterContent → HTML.
 * Extracted from render-newsletter-html.ts — byte-identical functions.
 */

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { escHtml as esc } from "./html-escape.ts"; // #1990
import { PAID_LINK_MARKER } from "./shared/paid-link-marker.ts"; // #12537
import { COLORS, FONTS, LAYOUT } from "./shared/design-tokens.ts"; // #1936; LAYOUT #5176
import { applyBrandWordmark, breakBrandDomainAutolink } from "./shared/brand-wordmark.ts"; // #4797 — extraído daqui, re-exportado abaixo (back-compat)
import { buildDiariaStyleBlock, buildDarkCanvasStyleBlock } from "./shared/newsletter-styles.ts"; // #2635 — CSS base compartilhado; #3104 — dark mode (fullDocument-only)
import { EMAIL_DARK_MODE_ENABLED, emailColorSchemeMetaTags, emailDarkModeRules, emailLightOnlyRootRule, markEmailDarkMode } from "./shared/email-dark-mode.ts"; // #13525 modo escuro (fullDocument-only); desligado no #14834
import { tealDot } from "./shared/email-components.ts"; // #3269 — 1º componente extraído pra shared/; re-exportado abaixo (back-compat: monthly-render.ts e outros importavam daqui)
import { decideBoldLinkFusion, scanBalancedParenClose } from "./shared/markdown-primitives.ts"; // #7126 — item 6 do plano do #3269, extraído daqui; decisão de bold-link desde o #14056
import { applyWordJoiner } from "./word-joiner.ts"; // #2018 — shared helper
import {
  displaySectionName,
} from "./section-naming.ts";
import type {
  RenderDestaque,
  SectionItem,
  Section,
  EIA,
  NewsletterContent,
} from "./newsletter-parse.ts";
import {
  unescapeMd,
  pickErroIntencionalReveal,
} from "./newsletter-parse.ts";
import { EIA_ARCHIVE_UTM, WHATSAPP_SHARE_UTM, CONVITE_AMIGO_UTM } from "./shared/utm-registry.ts"; // #4041: registry único de UTM; WHATSAPP_SHARE_UTM #4486; CONVITE_AMIGO_UTM #5794
import { isSocialInviteParagraph, parseSocialInviteIcons, renderSocialInviteIconsHtml, withRodapeLinkUtm } from "./shared/encerramento-snippet.ts"; // #4413: convite social fixo; #10781: detecção por prefixo estável (sobrevive a versões anteriores da constante); #11483: ícones das redes
import { applyImageToolToCredits, imageCreditCaption } from "./shared/image-tool-name.ts"; // #10783
import { resolveImageGenerator } from "./image-backends.ts"; // #16125
import { d1HeroAlt } from "./diaria/d1-video-hero.ts"; // #10784
import { readSnippetFile, readSnippetFileRaw } from "./shared/snippet-loader.ts"; // #5794 (revisado 260821): "Convide um amigo" virou snippet de verdade, editável no painel Caixas do Studio, em vez de copy hardcoded; readSnippetFileRaw #5882 — header cru pra ler titulo:
import { normalizeNumericArrows, stripCtaArrows, stripUnambiguousCtaArrows } from "./shared/arrow-glyph.ts"; // #9721/#9727: a seta nunca chega ao leitor
import { readBoxTituloFlag } from "./shared/snippet-header.ts"; // #5882 — titulo:false declarado, substitui detecção por regex de copy (isConviteAmigoBox, aposentada)
import { VOTE_TOKEN_DOMAIN } from "./shared/poll-token.ts"; // #4487: domínio reservado do token opaco de voto
import { deriveEditionUrl, appendUtmToEditionUrl, BEEHIIV_BASE_URL } from "./edition-url.ts"; // #4570: bloco WhatsApp aponta pra URL da edição (seoSlug(D1)), não mais pra home; BEEHIIV_BASE_URL (#5794): bloco "Convide um amigo" aponta pra HOME, não pra edição
import type { AprofundeItem, HubLink } from "./destaques-parse.ts"; // #3920 / #4907

import {
  perguntaFrequenciaAtiva,
  frequenciaUrl,
  FREQUENCIA_OPCOES,
  FREQUENCIA_TITULO,
  FREQUENCIA_INTRO,
  FREQUENCIA_RODAPE,
  FREQUENCIA_MARKER_START,
  FREQUENCIA_MARKER_END,
  type PerguntaFrequenciaConfig,
} from "./pergunta-frequencia.ts"; // #16510
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// #1936: design system canônico (vjpixel/diaria-design) — valores inline via
// scripts/lib/shared/design-tokens.ts. Paleta de 4 cores (ink·bege·papel·teal); texto
// sempre ink (sem cinzas — hierarquia por tamanho/peso). Teal = único acento
// (links, kickers, marcas). Réguas/bordas = bege (--rule); ver design-tokens.ts.
// #1943: fundo do e-mail BRANCO (override email-only). O token canônico
// --paper (#FBFAF6) segue em design-tokens.ts pra web/mensal/É IA?; só o
// render do e-mail diário usa branco. PAPER aqui é o fundo do container +
// dos boxes "contorno" (Por que importa / reveal), que acompanham o fundo.
const PAPER = "#FFFFFF"; // #1943 (era COLORS.paper #FBFAF6)
const SURFACE = COLORS.paperAlt; // --paper-alt #EBE5D0 (boxes/callouts/É IA? — painéis de contraste, mantidos bege)
// #1945: fundo EXTERNO do e-mail branco (sem as faixas bege laterais ao redor
// do container). Antes usava SURFACE (#EBE5D0), que aparecia como bandas bege
// à esquerda/direita em telas largas. Os painéis de contraste seguem SURFACE.
export const PAGE_BG = "#FFFFFF"; // #1945 (era SURFACE #EBE5D0 no wrapper externo)
const TEAL = COLORS.brand; // --brand #00A0A0 (accent: underline/links/CTA/kicker/régua)
const TEXT_COLOR = COLORS.ink; // --ink #171411 (todo o texto)
const RULE = COLORS.rule; // --rule #EBE5D0 (hairline bege sob nomes de seção + bordas dos boxes contorno)
// #1936: DS usa serif Georgia SÓ em manchetes/títulos; CORPO + labels/kickers em
// sans Geist (confirmado pelo template de email do DS + typography.css "Body & UI
// (sans)"). Georgia é email-safe; Geist cai pra system sans em email.
const FONT_HEADING = FONTS.serif;
const FONT_BODY = FONTS.sans;
const FONT_LABEL = FONTS.sans;

// #6506: valores dos 2 style="" repetidos com MAIS frequência no fragmento —
// o botão pill CTA (5 call sites: renderBarePillButton, renderIntroCallout ×2,
// renderMidCallout, renderWhatsappShare) e o link inline de corpo
// (inlineLinkHtml, 1 por link markdown em texto de destaque/box). Extraídos
// pra constante só por FONTE ÚNICA (nenhum call site monta o literal à mão
// mais — elimina drift entre os 5 lugares) — o BYTE do HTML renderizado não
// muda por si só (cada `<a>` ainda carrega o style="" completo). A redução
// real de bytes vem de `extractRepeatedInlineStyles` abaixo, que troca essas
// strings EXATAS por `class="cb"`/`class="dl"` SÓ no fragmento `esp:"kit"`
// (nunca no Beehiiv/Brevo — ver docstring da função).
const CTA_BUTTON_STYLE = `display:inline-block;background:${COLORS.paper};border:1px solid ${RULE};border-radius:999px;color:${TEXT_COLOR};font-family:${FONT_BODY};font-weight:bold;font-size:16px;text-decoration:none;padding:12px 22px;`;
const CTA_BUTTON_STYLE_MULTI = `${CTA_BUTTON_STYLE}margin:0 4px 8px;`; // #6506: variante com margem lateral (múltiplos CTAs pill lado a lado, renderIntroCallout)
const INLINE_LINK_STYLE = `color:${TEXT_COLOR};text-decoration:underline;text-decoration-color:${TEAL};`;

// #1186: URL montada inline com edition literal + merge tag Beehiiv `{{email}}`
// (reserved field). Modo merge-tag — sem sig HMAC por subscriber.
// inject-poll-sig.ts foi removido. Sintaxe Beehiiv: SEM espaços, SEM prefix.
// (validado contra docs oficiais 2026-05-11).
// #3701: domínio de marca do jogo público "É IA?" — inicialmente usado só
// pros links de promoção (arquivo/leaderboard); o link de VOTO
// (`buildVoteUrl` abaixo) ficou temporariamente em `poll.diaria.workers.dev`
// "por compat", com o endpoint de ação embutido em edições já enviadas.
// #3904: essa decisão foi revista — o link de voto de edições NOVAS também
// passa a emitir o domínio de marca (mesmo worker por trás de ambos os
// hostnames, #3701 wrangler.toml `workers_dev = true` preservado só pra
// manter vivos os links de VOTO das edições JÁ enviadas antes deste PR — ver
// FOOTER_DOMAINS em scripts/lib/canonical-urls.ts).
const PUBLIC_GAME_BASE_URL = "https://eia.diar.ia.br";

// #3524: ponte cross-canal email → arquivo do site (última sub-issue do EPIC
// #3514). UTM fixo do funil newsletter→site — mesma disciplina de 3
// parâmetros já usada pelo funil site→email (`SUBSCRIBE_UTM_*`,
// workers/poll/src/jogar.ts #3518) e pelo funil embed→email (`EMBED_UTM_*`,
// workers/poll/src/embed.ts #3521). `utm_source=newsletter` é literal da
// issue (#3524 "O quê"); `count-subscriptions-by-utm.ts` (#2457) já agrega
// por QUALQUER utm_source presente na subscription Beehiiv — nenhuma mudança
// naquele script é necessária pra este valor aparecer no funil.
// #4041: os VALORES vêm do registry único (`lib/shared/utm-registry.ts`) — os
// bindings abaixo continuam exportados por back-compat dos callers/testes.
export const EIA_ARCHIVE_UTM_SOURCE = EIA_ARCHIVE_UTM.source;
export const EIA_ARCHIVE_UTM_MEDIUM = EIA_ARCHIVE_UTM.medium;
export const EIA_ARCHIVE_UTM_CAMPAIGN = EIA_ARCHIVE_UTM.campaign;

/**
 * #4673: eventos estruturados de conteúdo editorial/comercial que sumiu
 * silenciosamente do render (caixa de divulgação sem lacuna, bloco WhatsApp
 * sem D1). Antes deste fix, cada evento só ia pro `console.error` — nenhum
 * caller programático (CLI, orchestrator do Stage 4) tinha como reagir sem
 * grepar stderr cru, e o `console.error` sozinho nunca chegava no resumo
 * consolidado que o editor de fato revisa antes de publicar (`orchestrator-
 * stage-4.md`). `emitRenderWarning` mantém o `console.error` (terminal
 * continua útil pra debug ao vivo) e ADICIONALMENTE empilha o evento num
 * array module-level que `renderHTML` reseta no início de cada chamada —
 * `getRenderWarnings()` deixa o caller (`render-newsletter-html.ts` CLI)
 * persistir os eventos desta invocação em `_internal/render-warnings.json`,
 * que `checkRenderWarnings` (scripts/lib/invariant-checks/stage-4.ts)
 * consome no gate como warning (nunca bloqueia — mesmo padrão de
 * `image-crop-warn`/`card-4x5-upload-missing`).
 */
export interface RenderWarningEvent {
  event:
    | "divulgacao_box_dropped_no_gap"
    | "divulgacao_box_dropped_cap" // #5232
    | "whatsapp_share_no_d1"
    | "whatsapp_share_d1_mismatch"
    | "convite_amigo_snippet_missing" // #5794 (achado do review do PR #5817)
    | "convite_amigo_orphan_no_encerrar"; // #5999: edição sem bloco "Para encerrar" — caixa cai no fallback standalone (posição antiga), sem herdar o kicker
  edition: string;
  slot?: number;
}

// #4687 (fleet review do #4673) — `collectedRenderWarnings` é estado
// MUTÁVEL DE PROCESSO, não escopado por chamada. Seguro em processos
// one-shot (a CLI `render-newsletter-html.ts`, `publish-daily-brevo.ts`) —
// nada mais roda entre `renderHTML()` e a leitura de `getRenderWarnings()`.
// Vira armadilha em processo LONGO (`Diaria-Studio-Server`,
// `scripts/studio-ui/studio-review.ts`) SE um dia um endpoint ler
// `getRenderWarnings()` depois de um `await` — nesse intervalo, o
// `resetRenderWarnings()` de uma request B pode apagar/substituir os
// eventos que a request A ainda não leu, sem exceção nem log. Hoje
// `studio-review.ts` não consome `getRenderWarnings()` (sem bug ativo), e
// `publish-daily-brevo.ts` também não persistia nada até este PR — ambos
// os call sites viram tratados em `renderHTMLWithWarnings()` abaixo, que é
// o jeito seguro de consumir isto: lê o coletor SINCRONAMENTE, sem nenhum
// `await` entre o `renderHTML()` e a leitura, então nenhuma outra chamada
// concorrente tem chance de interpor um reset no meio. Qualquer novo
// consumidor (inclusive no Studio) deve preferir `renderHTMLWithWarnings()`
// a chamar `renderHTML()` + `getRenderWarnings()` separadamente.
let collectedRenderWarnings: RenderWarningEvent[] = [];

/** Reseta o coletor — chamado no início de cada `renderHTML()`. */
export function resetRenderWarnings(): void {
  collectedRenderWarnings = [];
}

/**
 * Eventos coletados durante a última chamada de `renderHTML()` NESTE
 * PROCESSO — não é escopado por chamada, ver aviso acima de
 * `collectedRenderWarnings`. Prefira `renderHTMLWithWarnings()`.
 */
export function getRenderWarnings(): RenderWarningEvent[] {
  return collectedRenderWarnings;
}

function emitRenderWarning(w: RenderWarningEvent): void {
  collectedRenderWarnings.push(w);
  console.error(JSON.stringify(w));
}

/**
 * Pure (#3524): URL do arquivo jogável do "É IA?" standalone (`/jogar/arquivo`,
 * #3519) com o UTM do funil newsletter→site. Determinística — sem variante
 * A/B, mesma decisão conservadora de `buildSubscribeUrl` (jogar.ts, #3518).
 */
export function buildJogarArchiveUrl(): string {
  const params = new URLSearchParams({
    utm_source: EIA_ARCHIVE_UTM_SOURCE,
    utm_medium: EIA_ARCHIVE_UTM_MEDIUM,
    utm_campaign: EIA_ARCHIVE_UTM_CAMPAIGN,
  });
  return `${PUBLIC_GAME_BASE_URL}/jogar/arquivo?${params.toString()}`;
}

/**
 * #2067: helper DS body — sans 16px line-height 1.62 ink. `margin` aceita
 * qualquer shorthand CSS (ex: "18px 0 0", "12px 0 0", "0 0 12px", "0").
 *
 * DECISÃO line-height: canônico é 1.62 (DS body). As duas ocorrências de 1.6
 * em renderCoverage e renderSectionItem eram drift silencioso — unificadas aqui.
 *
 * DECISÃO margin inconsistência multi vs single (box de divulgação):
 *   - single-parágrafo: `margin:0 0 12px` (espaço de 12px ABAIXO do texto,
 *     antes do botão CTA — intencional, cria respiro entre corpo e pill).
 *   - multi-parágrafo: corpo usa `margin:0` / `margin:12px 0 0` entre parágrafos
 *     (empilha sem margem-inferior — o espaço já vem do padding do container).
 *   Não unificamos: os contextos são distintos (single tem CTA depois; multi não).
 *
 * #5176 (260813): `pPad` opcional — padding vertical (px) do `<p>`, default 0
 * (comportamento inalterado pra todo caller existente). Usado só por
 * `renderBodyParasInner` (ver `P_PAD_BY_ESP`) — os demais call sites de
 * `bodyP` continuam sem padding.
 */
function bodyP(margin: string, content: string, pPad = 0): string {
  const padding = pPad ? `padding:${pPad}px 0;` : "";
  return `<p style="margin:${margin};${padding}font-family:${FONT_BODY};font-size:16px;line-height:1.62;color:${TEXT_COLOR};">${content}</p>`;
}

/**
 * #3477: parágrafo "disclosure" — 12px itálico, pro texto legal/comissão
 * (ex: "Não recebi comissão para indicar.") que o editor quer discreto dentro
 * de um box de divulgação. Reusa o mesmo tamanho já usado em labels/legendas
 * (12px), sem introduzir um 4º tamanho hardcoded.
 */
function disclosureP(margin: string, content: string): string {
  return `<p style="margin:${margin};font-family:${FONT_BODY};font-size:12px;font-style:italic;line-height:1.5;color:${TEXT_COLOR};">${content}</p>`;
}

/**
 * #3477: um parágrafo inteiro embrulhado em `_..._` (single underscore, do
 * 1º ao último char não-whitespace) é a convenção "disclosure paragraph" — o
 * editor marca um parágrafo específico dentro de um box (ex: "Indicar
 * produtos pode me render uma comissão de vendas.") pra renderizar em fonte
 * menor + itálico, em vez do corpo padrão 16px do box. Espelha a técnica de
 * `FULL_BOLD_WRAP_RE`/`formatBoxInner` em newsletter-parse.ts (wrap completo
 * como sinal estrutural). Retorna o texto SEM os underscores estruturais
 * (processado normalmente depois — links/bold/itálico interno preservados)
 * + a flag. Não casa `__texto__` (bold-alt do CommonMark, não usado neste
 * pipeline) nem parágrafos com `_` só numa ponta.
 */
function stripDisclosureWrap(p: string): { text: string; isDisclosure: boolean } {
  if (/^_(?!_)[\s\S]*[^_](?<!_)_$/.test(p)) {
    return { text: p.slice(1, -1).trim(), isDisclosure: true };
  }
  return { text: p, isDisclosure: false };
}

/**
 * #3477: renderiza 1 parágrafo de corpo de box — `disclosureP` quando o
 * parágrafo inteiro está marcado via `stripDisclosureWrap` (convenção
 * `_..._`), `bodyP` (16px padrão) caso contrário. Único ponto de decisão
 * reusado pelos vários call-sites de parágrafo de box (`renderIntroCallout`,
 * `renderMidCallout`) — evita divergência entre eles.
 */
function renderBoxParagraph(p: string, margin: string): string {
  const { text: stripped, isDisclosure } = stripDisclosureWrap(p);
  return isDisclosure
    ? disclosureP(margin, processInlineLinks(stripped))
    : bodyP(margin, processInlineLinks(p));
}

// #1936 (DS): cada seção é UMA linha `<tr><td class="pad">` com padding
// lateral de LAYOUT.sidePad — #5176 (260813): mesmo valor em desktop E
// mobile, nos dois canais (decisão do editor "igualar via inline", ver
// buildDiariaStyleBlock). Os helpers abaixo retornam HTML INTERNO (sem
// `<tr>`); os render* de topo embrulham na linha padded.
const PAD_SECTION = `${LAYOUT.sectionTop}px ${LAYOUT.sidePad}px 0`; // padrão entre seções
const PAD_LEAD = `${LAYOUT.leadTop}px ${LAYOUT.sidePad}px 0`; // destaque líder (D1)

// #3104: padding do box "contorno" (papel + borda bege) unificado com o box
// "painel" (É IA?, Sorteio, CTA de callout) — só a régua (contorno) vs o
// fundo preenchido (painel) distingue os 2 estilos visualmente. #5176
// (260813): quadrado (LAYOUT.boxPad nos 2 eixos, era 24px topo/base ×
// 28px lateral).
const PAD_BOX_OUTLINE = `${LAYOUT.boxPad}px ${LAYOUT.boxPad}px`;

// #5176 (260813): margem acima dos boxes/painéis embrulhados em
// `<table ... style="margin-top:Npx;border-collapse:separate...">` — era
// 22/24/28px conforme o call site (drift sem motivo funcional), unificado
// em LAYOUT.boxMargin.
const BOX_MARGIN_TOP = LAYOUT.boxMargin;

// #5176 (260813): largura das imagens full-bleed em pixels absolutos
// (Outlook desktop não honra width percentual, #3101) — derivadas do
// container calibrado em vez de hardcoded, pra nunca dessincronizar de
// LAYOUT. HERO_WIDTH = container − 2×sidePad (a seção do destaque/box).
// EIA_IMG_WIDTH = HERO_WIDTH − 2×boxPad (a imagem do É IA? também subtrai o
// respiro interno do painel bege em que fica, ver eiaChoice abaixo).
const HERO_WIDTH = LAYOUT.containerWidth - 2 * LAYOUT.sidePad;
const EIA_IMG_WIDTH = HERO_WIDTH - 2 * LAYOUT.boxPad;

// #3104: letter-spacing de labels uppercase (kicker de seção, kicker de box,
// legenda de hero, resultado do É IA?) variava 1px/1.5px/2px sem motivo
// funcional. Canonicalizado em 2px — o valor do kicker de seção
// (renderKicker), que é o único ANCORADO: scripts/build-link-ctr.ts usa esse
// literal via regex (KICKER_TD_OPEN_SRC) pra reconhecer headings de seção no
// HTML cacheado do Beehiiv — mudar esse valor quebraria a extração de CTR
// por seção. Os demais labels (menos ancorados) sobem para o mesmo valor.
const LS_LABEL = "2px";

// #1936 (DS): media query + hover do template de email. Progressive enhancement
// (Gmail/Apple Mail honram); o design carrega nos estilos inline.
// #2635: construído via buildDiariaStyleBlock (newsletter-styles.ts) — mesmo CSS
// base compartilhado com o renderer mensal (monthly-render.ts). Output byte-idêntico.
export const DS_STYLE_BLOCK = buildDiariaStyleBlock(PAGE_BG, TEAL, LAYOUT.sidePad);

/**
 * Centraliza o badge "Built with Kit" do rodapé que o Kit INJETA (#6181).
 *
 * Só sai com `esp: "kit"` — nenhum outro ESP injeta esse rodapé, e emitir a
 * regra à toa poluiria o HTML da Beehiiv/Brevo.
 *
 * ## Por que `margin:auto` e NÃO `text-align:center`
 *
 * O Kit inlina o nosso `<style>` sobre o documento montado (conteúdo + rodapé
 * dele) e DEPOIS acrescenta os próprios valores no MESMO atributo `style`:
 *
 *     style="…;text-align:center !important;text-align:left"
 *              ↑ nossa regra              ↑ o Kit escreve depois
 *
 * Duas declarações da mesma propriedade no mesmo atributo: **a última vence, e
 * `!important` não protege** — ele só desempata entre origens diferentes, não
 * dentro do próprio atributo. Medido ao vivo em 2 sondas (#6181).
 *
 * `margin-left/right: auto` sobrevive porque o Kit escreve `text-align`, nunca
 * `margin` — não há colisão. Centraliza o BLOCO em vez do texto.
 *
 * **A linha de unsubscribe + endereço continua à esquerda e NÃO TEM CONSERTO
 * — nem por CSS, nem por painel (#6181, veredito final 26/08/2026).** Painel
 * do Kit (`app.kit.com`) investigado inteiro em `/diaria-develop` 260826b:
 * varrida toda `Settings → Email` (Email addresses, Verified sending
 * domains, Click Tracking Domain, Default time zone, Mailing address,
 * Unsubscribe survey, Subscriber consent/GDPR) e `Settings → Brand` — zero
 * controle de alinhamento de rodapé/template em qualquer um. Parede de
 * plataforma, não pendência: não reabrir sem uma capacidade nova do Kit.
 * Não tentar de novo com `!important`: já foi testado, é o mecanismo errado.
 */
export const KIT_FOOTER_STYLE_BLOCK = `
<style>
.built-with a, .built-with img { margin-left: auto !important; margin-right: auto !important; }
</style>`;

/**
 * #6506 — HTML do Kit passa de 102 KB (limite de clipping do Gmail), e ~50,3%
 * do corpo são atributos `style=""` inline. Redução SÓ pro esp `"kit"`: o
 * Kit re-inlina (juice) o `<style>` do documento de volta em cada elemento
 * que casa o seletor, ANTES de remover a tag — confirmado ao vivo (docstring
 * de `KIT_FOOTER_STYLE_BLOCK` acima, achado #6181). Ou seja, uma classe
 * definida aqui produz o MESMO resultado entregue que o inline direto — só
 * o HTML que ENVIAMOS pro Kit fica menor.
 *
 * **NUNCA usar este mecanismo no fragmento Beehiiv/Brevo.** A Beehiiv REMOVE
 * o `<style>` inteiro do e-mail entregue (`beehiiv-css-injeta-padding-e-
 * remove-nosso-style`, memória do projeto) — um link/botão só com `class=`
 * sem o `style=""` correspondente sairia SEM estilo nenhum nesses 2 canais.
 * Por isso `renderHTML` só chama `extractRepeatedInlineStyles` quando
 * `opts.esp === "kit"` (ver o bloco `!opts.fullDocument` abaixo).
 *
 * Cobre os 2 `style=""` de MAIOR frequência no fragmento (ver
 * `CTA_BUTTON_STYLE`/`CTA_BUTTON_STYLE_MULTI`/`INLINE_LINK_STYLE`, definidos
 * no topo do módulo): o botão pill CTA (5 call sites) e o link inline de
 * corpo (1 por link markdown em texto de destaque/box — potencialmente
 * dezenas por edição). Escopo deliberadamente pequeno — ver `docs/` do PR
 * #6506 pra follow-up de uma extração mais ampla (`bodyP` etc.), que exigiria
 * calibração ao vivo contra um envio real do Kit antes de mexer (mesmo
 * cuidado já documentado em `P_PAD_BY_ESP` acima).
 */
export function buildKitInlineClassStyleBlock(usedClassNames: readonly string[]): string {
  if (usedClassNames.length === 0) return ""; // #6506: 0 uso → 0 bytes de <style> gasto à toa
  const rules = usedClassNames.map((name) => `.${name}{${KIT_INLINE_STYLE_CLASS_MAP[name]}}`).join("\n");
  return `
<style>
${rules}
</style>`;
}

/** #6506 — mapa nome-de-classe → valor exato de `style=""`, consumido tanto
 *  por `renderHTML` (fragmento `esp:"kit"`) quanto pelos testes. */
export const KIT_INLINE_STYLE_CLASS_MAP: Record<string, string> = {
  cb: CTA_BUTTON_STYLE,
  cbm: CTA_BUTTON_STYLE_MULTI,
  dl: INLINE_LINK_STYLE,
};

/**
 * #6506 — substitui `style="<valor exato>"` por `class="<nome>"`, usando o
 * mapa `{ nome: valor }`. Match por VALOR EXATO do atributo inteiro (nunca
 * substring parcial) — mais simples e mais seguro que parsear/reescrever CSS:
 * zero risco de casar dentro de conteúdo escapado (esc() sempre transforma
 * `"` em `&quot;`, então texto editorial nunca contém uma aspa crua que
 * pudesse formar um `style="..."` falso-positivo) e zero risco de colidir
 * com outro atributo `style=""` que só COINCIDENTEMENTE comece igual (o
 * match exige a aspa de fechamento no mesmo lugar).
 *
 * **`minOccurrences` (default 2) — nunca piora o tamanho do fragmento.** A
 * classe só é trocada quando aparece pelo menos `minOccurrences` vezes: 1
 * ocorrência isolada substituída ainda pagaria o custo fixo do `<style>` que
 * `buildKitInlineClassStyleBlock` emite pra ela sem necessariamente cobrir
 * esse custo com a economia de UMA troca só (a regra CSS de `.dl`, o mais
 * curto dos 3 alvos, já é maior que o `style=""` que substituiria em 1 única
 * ocorrência). Com 2+, a economia por ocorrência (60-190 bytes, ver
 * `CTA_BUTTON_STYLE`/`INLINE_LINK_STYLE`) sempre cobre o custo fixo com folga.
 *
 * Só substitui elementos que hoje NÃO têm `class=""` própria (nenhum dos 2
 * call sites-alvo — `<a>` de CTA pill / link inline — declara `class` hoje,
 * conferido no #6506; se um ganhar `class` no futuro, o `split/join` abaixo
 * ainda funciona — só o `class="X"` fica isolado, quem for compor MÚLTIPLAS
 * classes no mesmo elemento precisa de uma versão mais esperta, fora do
 * escopo desta issue).
 */
export function extractRepeatedInlineStyles(
  html: string,
  classToStyle: Record<string, string>,
  opts: { minOccurrences?: number } = {},
): string {
  const minOccurrences = opts.minOccurrences ?? 2;
  let out = html;
  for (const [className, styleValue] of Object.entries(classToStyle)) {
    const needle = `style="${styleValue}"`;
    const parts = out.split(needle);
    if (parts.length - 1 < minOccurrences) continue; // #6506: abaixo do piso, deixa inline (nunca piora)
    out = parts.join(`class="${className}"`);
  }
  return out;
}

// #3104: <style> de dark-canvas, fullDocument-only (ver renderHTML). Precomputado
// uma vez — mesmo padrão de DS_STYLE_BLOCK acima, não recalculado por render.
// #14834: com o modo escuro desligado, o <style> do fullDocument leva só
// `:root { color-scheme: light only; }` — nenhum `@media (prefers-color-scheme: dark)`.
const DARK_CANVAS_STYLE_BLOCK = EMAIL_DARK_MODE_ENABLED
  ? buildDarkCanvasStyleBlock(TEXT_COLOR, emailDarkModeRules()) // #13525: + conteúdo
  : `<style>\n  ${emailLightOnlyRootRule()}\n</style>`;

/**
 * #4266 — provedor de destino do envio. Usado só pela merge tag de voto do
 * É IA? (`renderEIA`). **Os dois ramos NÃO são simétricos desde o #4581**:
 * Beehiiv usa `{{email}}` cru, `&` cru (voltou ao e-mail direto — o É IA? não
 * distribui prêmio, ver `buildVoteUrl`); Brevo usa
 * `{{ contact.POLL_TOKEN }}%40vote.eia.diaria.local` (token opaco, `@`
 * percent-encoded desde #4692 — ver rationale em `buildVoteUrl` — `&` escapado
 * como `&amp;` — mesma sintaxe de merge tag já usada pelo mensal,
 * `lib/mensal/monthly-render.ts`, que segue com `{{ contact.EMAIL }}` cru por
 * não estar no escopo do #4487/#4517, ver `monthly-render.ts::renderEia`).
 *
 * Ou seja: `esp` hoje carrega DOIS eixos — sintaxe do ESP **e** modelo de
 * identidade do votante (direto vs. resolvido por lookup no KV). Eram o mesmo
 * eixo entre o #4517 e o #4581. Um 3º ESP entrou no #464 (Kit) — virou
 * `switch` em vez de esticar o ternário, exatamente como esta nota já
 * previa.
 *
 * **Kit (#464, achado ao vivo 24/08/2026):** mesmo eixo de identidade do
 * Beehiiv — direto, sem token/lookup no KV (`{{email}}` cru), porque o
 * mesmo racional do #4581 vale aqui: o É IA? não distribui prêmio, então
 * votar no lugar de outra pessoa não causa dano. Sintaxe de merge tag é a
 * própria do Kit, Liquid: `{{ subscriber.email_address }}` — confirmado ao
 * vivo expandindo pro e-mail real do destinatário (não deixa a chave
 * literal, não introduz um `@` adjacente à chave como o achado do #4692 na
 * Brevo). Ver `scripts/lib/kit-broadcasts.ts` pro resto do mecanismo de
 * publicação via Kit.
 *
 * Cuidado ao editar `buildVoteUrl`: o sufixo `@vote.eia.diaria.local` só pode
 * acompanhar um TOKEN. Colado atrás de `{{email}}` (que já vira um e-mail
 * completo) produz 2 arrobas e derruba todo voto — é o bug do #4512, coberto
 * hoje por `test/vote-token-e2e-4512.test.ts`. Kit usa `{{ subscriber.email_address }}`
 * cru pela mesma razão do Beehiiv (sem token), então a mesma armadilha vale
 * se algum dia ganhar um sufixo.
 * Exportado — `render-newsletter-html.ts` importa este tipo em vez de repetir
 * o union literal na validação do CLI, então um 4º ESP futuro só precisa
 * mudar aqui.
 */
export type Esp = "beehiiv" | "brevo" | "kit";

/**
 * #5176 (260813): padding vertical do `<p>` de corpo do DESTAQUE
 * (`renderBodyParasInner` — a massa de texto que a calibragem da issue #5176
 * mediu: parágrafos >120 caracteres) e o fator sobre a margem "cheia" de
 * 16px entre parágrafos consecutivos, CONDICIONAIS ao `esp`.
 *
 * Achado da issue: o `<style>` que o Beehiiv injeta no e-mail entregue traz
 * `p { padding-top:12px; padding-bottom:12px }` — 24px por vão que nunca
 * foram nossos. O Brevo NÃO injeta essa regra. Aplicar a MESMA calibragem
 * (pensada pro Beehiiv) no Brevo piora o ritmo (o padding some, mas a
 * margem escalada continua, e o vão fica maior que o medido). Por isso os
 * dois eixos são tabelas separadas por `esp`, não uma constante única:
 *   - Beehiiv: pPad 4px (soma ao padding de 12px que o Beehiiv injeta,
 *     resultando no vão calibrado) + margem 8px (fator 0,5 sobre os 16px
 *     "cheios" — já era o valor herdado do #2456, não mudou aqui).
 *   - Brevo: pPad 0 (não precisa compensar padding nenhum) + margem 12px
 *     (fator 0,75 — recomendado pela issue: "pPad 0, margem ×0,75").
 *
 * Escopo deliberadamente estreito: só `renderBodyParasInner` (corpo dos
 * destaques D1/D2/D3) consome isto. Os demais `<p>` do e-mail (boxes de
 * CTA/divulgação, É IA?, Sorteio, Encerrar, "Por que isso importa") NÃO
 * foram medidos pela calibragem da issue e mantêm o comportamento atual
 * (pPad 0, margens hardcoded existentes) — threading `esp` por todos eles
 * seria escopo maior que o que a issue mediu, sem medição que o justifique.
 *
 * **Kit (#464): NÃO CALIBRADO, escolha provisória.** Ao contrário de
 * Beehiiv/Brevo (medidos ao vivo contra um envio real, #5176), não existe
 * ainda comparação visual de um e-mail Kit entregue. Assumindo o perfil
 * Brevo (pPad 0, margem ×0,75) por não haver evidência de que o template
 * "Text only" do Kit injete `padding` em `<p>` como o Beehiiv faz — mas é
 * uma suposição, não uma medição. Recalibrar (mesmo método do #5176: e-mail
 * de teste real, inspecionar o `<style>` computado) antes do 1º envio de
 * produção via Kit.
 */
const P_PAD_BY_ESP: Record<Esp, number> = { beehiiv: 4, brevo: 0, kit: 0 };
/** Margem "cheia" de referência entre parágrafos (pré-#2456). O valor
 *  efetivo é `P_MARGIN_BASE * fator` — beehiiv fica em 8px (fator 0,5,
 *  inalterado desde #2456), brevo em 12px (fator 0,75). kit (#464): mesmo
 *  fator do brevo, NÃO CALIBRADO — ver docstring acima. */
const P_MARGIN_BASE = 16;
const P_MARGIN_FACTOR_BY_ESP: Record<Esp, number> = { beehiiv: 0.5, brevo: 0.75, kit: 0.75 };

export interface RenderOpts {
  /** #1046 — quando `true`, omite a seção É IA? do body. Usado pelo paste
   * híbrido (Stage 4 publish-newsletter): body via ClipboardEvent + È IA?
   * via insertContent pra preservar merge tags `{{poll_x_url}}` que TipTap
   * normalizaria. Default false (output legado: body único com È IA? embutido). */
  excludeEia?: boolean;
  /** #1936 — quando `true`, embrulha o container num documento HTML completo
   * (doctype + body branco #1945 + preheader + tabela de centralização). Usado
   * pro preview/email Worker-hosted. Default `false`: emite só o container
   * (fragmento pro paste no Beehiiv, que provê o shell — LAYOUT.containerWidth). */
  fullDocument?: boolean;
  /** #4266 — ver `Esp`. Default `"beehiiv"` — comportamento inalterado pra
   * todo caller existente. */
  esp?: Esp;
  /** #5794 — override de teste pra `readSnippetFile` (usado por
   * `renderConviteAmigo`): quando fornecido, lê `data/snippets/` a partir
   * deste root em vez da raiz real do repo. Produção nunca passa. */
  rootDir?: string;
  /** #16510 — override de teste; ausente, lê `pergunta_frequencia` do
   *  `platform.config.json`. Só tem efeito com `esp: "kit"`. */
  perguntaFrequencia?: PerguntaFrequenciaConfig | null;
}

/** #16510: `pergunta_frequencia` do config; ilegível = sem bloco. */
function configuredPerguntaFrequencia(): PerguntaFrequenciaConfig | null {
  try {
    return JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")).pergunta_frequencia ?? null;
  } catch (e) {
    console.error(`[render] pergunta_frequencia não lida (${(e as Error).message}) — edição sai sem o bloco.`);
    return null;
  }
}

/** #16510: caixa com os três botões, entre os marcadores que o acervo remove. */
export function renderPerguntaFrequencia(edition: string): string {
  const pills = FREQUENCIA_OPCOES.map(
    (o) => `<a href="${esc(frequenciaUrl(o.slug, edition))}" style="${CTA_BUTTON_STYLE_MULTI}">${esc(o.label)}</a>`,
  ).join(" "); // o espaço separa os botões onde a margem de inline é ignorada (Outlook)
  return `${FREQUENCIA_MARKER_START}
<tr><td class="pad" style="padding:8px ${LAYOUT.sidePad}px 0;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SURFACE};border-radius:12px;">
    <tr><td style="padding:16px 20px 0;">
      ${renderBoxSerifTitle(FREQUENCIA_TITULO)}
      ${renderBoxParagraph(FREQUENCIA_INTRO, "0")}
    </td></tr>
    <tr><td style="padding:16px 20px 0;text-align:center;">${pills}</td></tr>
    <tr><td style="padding:8px 20px 16px;">
      ${renderBoxParagraph(FREQUENCIA_RODAPE, "0")}
    </td></tr>
  </table>
</td></tr>
${FREQUENCIA_MARKER_END}`;
}

/** Remove emoji/símbolo + espaço do início do label (DS usa ponto ●, não emoji). */
export function stripKickerEmoji(s: string): string {
  return s.replace(/^[^\p{L}\p{N}]+/u, "").trim();
}

/**
 * Convenção de disclosure de callout (#1942 review #1; marcador-agnóstico
 * desde #3232): um callout é PATROCINADO — e recebe o separador "Divulgação"
 * — quando o texto contém um link de AFILIADO (`?via=…` ou `tag=…`), não mais
 * quando começa com o emoji 📣. Um callout sem link de afiliado (CTA/sorteio
 * editorial, promo interna própria) fica sem disclosure.
 *
 * #3232: antes, o predicado testava literalmente `/^\s*📣/` — um bloco
 * patrocinado com um marcador novo (ou nenhum) não ganhava o disclosure
 * "Divulgação" no topo da edição (introCallout), e o título ficava serif/body
 * errado. O sinal estrutural real de "isto é patrocinado" é o link de
 * afiliado em si — todo conteúdo patrocinado real da diar.ia.br (Clarice,
 * Beehiiv, Wispr Flow) já usa `?via=`; o único outro padrão observado é
 * `tag=` (convenção clássica de afiliado Amazon). O disclosure é dirigido por
 * este predicado (não pelo slot intro vs mid), então um anúncio recebe
 * "Divulgação" tanto no topo quanto entre D1 e D2 — mas note que
 * `renderDivulgacaoSeparator` no boxDivulgacao1/2 é SEMPRE emitido
 * incondicionalmente (decisão 260611, ver comentário acima) — este predicado
 * hoje só governa o introCallout (topo da edição).
 */
export function isSponsoredCallout(text: string | null | undefined): boolean {
  return !!text && /[?&](?:via|tag)=/i.test(text);
}

/**
 * Linha do separador "● DIVULGAÇÃO" (kicker com régua, #1940). Desde 260611
 * (pedido do editor, supersede a régua nua do #2069) TODO box de divulgação — 📣
 * patrocinado, 📚 promo interna, 🎉 CTA — recebe este kicker antes do box.
 *
 * 260721 (pedido do editor): label parametrizável — um box de
 * agradecimento a apoiadores ocupando um slot de divulgação (ex: entre D1/D2)
 * não é conteúdo patrocinado/promocional, e rotulá-lo "Divulgação" é
 * factualmente incorreto. Ver `isAgradecimentoBox`.
 */
export function renderDivulgacaoSeparator(label = "Divulgação"): string {
  return `<tr><td class="pad" style="padding:32px ${LAYOUT.sidePad}px 0;">${renderKicker(label)}</td></tr>`;
}

/**
 * 260721: detecta um box de agradecimento a apoiadores (ex: "Agradeço aos
 * novos apoiadores..."), ocupando um slot de divulgação (D1/D2, D2/D3 ou
 * pós-D3) sem ser conteúdo patrocinado/promocional — recebe o kicker
 * "Agradecimento" em vez de "Divulgação" em `renderHTML`.
 */
export function isAgradecimentoBox(text: string | null | undefined): boolean {
  return !!text && /^\s*Agrade[çc]o\b/iu.test(text);
}

/**
 * #3269: movido pra scripts/lib/shared/email-components.ts — 1º componente
 * genuinamente compartilhado entre diária e mensal (era um import cruzado
 * ad-hoc de monthly-render.ts direto pra este arquivo, ver #3181 e a análise
 * em docs/render-unification-analysis-3269.md). Re-exportado aqui por
 * back-compat (era `export function tealDot()` local neste arquivo).
 */
export { tealDot };

/**
 * Kicker de seção do DS: ponto ● teal + label ink uppercase (#3104 — era
 * label teal, ~3.2:1 de contraste, abaixo de AA) + régua bege preenchendo o
 * resto da linha. Retorna HTML interno (sem `<tr>`).
 */
export function renderKicker(label: string): string {
  const clean = esc(stripKickerEmoji(label));
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
    <td style="font-family:${FONT_LABEL};font-size:12px;font-weight:bold;letter-spacing:${LS_LABEL};text-transform:uppercase;color:${TEXT_COLOR};white-space:nowrap;padding-right:12px;">${tealDot()}&nbsp;${clean}</td>
    <td style="width:100%;border-bottom:1px solid ${RULE};font-size:0;line-height:0;">&nbsp;</td>
  </tr></table>`;
}

/** Manchete de destaque: Georgia 26px, ink, underline teal (link). HTML interno. */
export function renderHeadlineInner(title: string, url: string): string {
  // #1941: underline em TODAS as linhas do título multi-linha. A versão #1936
  // usava `border-bottom` num `display:inline-block` — a borda traça só o rodapé
  // da caixa, ou seja, embaixo da última linha. `text-decoration:underline`
  // sublinha cada linha do texto. Mantemos a cor teal via `text-decoration-color`
  // (honrado por Apple Mail / Gmail moderno); onde o client remove (Outlook),
  // degrada pra cor do texto/ink — ainda sublinhado em todas as linhas, melhor
  // que o teal só na última. `display:inline-block` preservado pro `margin-top`.
  //
  // #5176 (260813): a manchete agora carrega um `<h2>` estrutural — a issue
  // media 0 headings no HTML entregue contra 41 da "the news". O `<a>` fica
  // POR FORA do `<h2>` (`<a><h2>`, não `<h2><a>`) de propósito: o tema do
  // Beehiiv injeta `h1..h4 a { text-decoration:underline; color:#1A1A1A
  // !important; font-weight:bold; }` — com `<h2><a>` essa regra bate no link
  // e a manchete sai negrito/preto (não o nosso ink #171411, e o sublinhado
  // teal vira preto). Invertendo a ordem, a regra do Beehiiv (que exige `a`
  // DENTRO de `h1..h4`) não casa e o estilo inline abaixo prevalece — o
  // mesmo truque evita depender de mudar o tema do Beehiiv (escrita
  // plan-gated incerta, ver #5167). O layout/cor/sublinhado ficam no `<a>`
  // (preserva `display:inline-block`/`margin-top` pro espaçamento pós-kicker);
  // tipografia (família/tamanho/entrelinha) fica no `<h2>`, com `color:inherit`
  // pra herdar do `<a>` em vez de reafirmar a cor 2x.
  return `<a class="headline" href="${esc(url)}" style="display:inline-block;margin:18px 0 0;color:${TEXT_COLOR};text-decoration:underline;text-decoration-color:${TEAL};text-decoration-thickness:2px;text-underline-offset:3px;" target="_blank" rel="noopener noreferrer nofollow"><h2 style="margin:0;padding:0;font-family:${FONT_HEADING};font-size:26px;line-height:1.2;font-weight:normal;color:inherit;">${esc(title)}</h2></a>`;
}

/**
 * #12537: aviso de link pago, logo abaixo da manchete do destaque (regra por
 * seção: fonte paga só em destaque, marcada para o leitor). Texto puro, sem
 * seta nem ícone, no corpo sans de 12px (mesma escala do crédito da imagem,
 * `{12,16,22,26}px`). "" quando o destaque não traz a linha `Link pago.`.
 */
export function renderPaidLinkNoteInner(paidLink?: boolean): string {
  if (!paidLink) return "";
  return `<p class="paid-link" style="margin:6px 0 0;font-family:${FONT_BODY};font-size:12px;line-height:1.5;color:${TEXT_COLOR};">${esc(PAID_LINK_MARKER)}</p>`;
}

/**
 * Legenda de crédito da imagem. #9095: `effectiveGenerator` (lido do sidecar
 * `_internal/04-d{N}-generator.json` por `extractContent`) tem precedência
 * sobre `image_generator` do config — senão o fallback do Codex publicava
 * "Criada com ChatGPT" numa imagem gerada pelo Gemini.
 */
export function imageGeneratorCredit(effectiveGenerator?: string): string {
  // #10783: mapa slug → ferramenta vive em `shared/image-tool-name.ts`, a
  // mesma fonte do parágrafo de ferramentas do PARA ENCERRAR.
  return imageCreditCaption(effectiveGenerator ?? configuredImageGenerator());
}

/** `image_generator` de `platform.config.json` (default "codex"); `null` se o
 *  config estiver ilegível (o caller cai no genérico "IA"). */
export function configuredImageGenerator(): string | null {
  try {
    // #16125: a legenda é do hero 2:1 (uso "2x1").
    return resolveImageGenerator(JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")), "2x1");
  } catch {
    return null;
  }
}

/**
 * #10783: gerador ÚNICO da edição pro parágrafo de ferramentas do PARA
 * ENCERRAR — os sidecars dos destaques (#9095) quando existem (todos iguais →
 * esse; divergentes → `mixed`, que vira o genérico "IA"), senão o config.
 * Mesma regra de `resolveEditionImageGenerator` (mensal), aplicada aos
 * destaques já parseados.
 */
export function editionImageGenerator(destaques: ReadonlyArray<{ imageGenerator?: string }>): string | null {
  const found = new Set(destaques.map((d) => d.imageGenerator).filter((g): g is string => !!g));
  if (found.size === 1) return [...found][0];
  if (found.size > 1) return "mixed";
  return configuredImageGenerator();
}

/**
 * Imagem hero (só D1) + legenda sans 12px uppercase ink (DS). HTML interno.
 *
 * #3101: `width={HERO_WIDTH}` em pixels absolutos (LAYOUT.containerWidth do
 * container − LAYOUT.sidePad×2 do padding lateral da seção, PAD_LEAD/
 * PAD_SECTION — ver HERO_WIDTH, #5176) além do `style width:100%`. O
 * Outlook desktop (motor Word) não honra `width` percentual em `<img>` —
 * renderiza no tamanho intrínseco do arquivo (hero é 1600×800), estourando o
 * wrapper mesmo com o `<!--[if mso]-->` da tabela externa. Clientes
 * modernos continuam responsivos via `style="width:100%;height:auto"`.
 */
export function renderHeroImageInner(placeholder: string, alt = "", caption = imageGeneratorCredit(), href?: string): string {
  const img = `<img class="hero" src="{{IMG:${placeholder}}}" alt="${esc(alt)}" width="${HERO_WIDTH}" style="display:block;width:100%;height:auto;border-radius:6px;margin-top:24px;" border="0"/>`;
  const captionStyle = `margin:10px 0 0;font-family:${FONT_LABEL};font-size:12px;letter-spacing:${LS_LABEL};text-transform:uppercase;color:${TEXT_COLOR};`;
  if (!href) {
    return `${img}
  <p style="${captionStyle}">${esc(caption)}</p>`;
  }
  // #10784: imagem do D1 vira link pro vídeo (ou canal). `display:block` no
  // `<a>` mantém o bloco da imagem. O convite está escrito na própria imagem;
  // a legenda abaixo é o crédito padrão e não é link.
  const a = `href="${esc(href)}" target="_blank" rel="noopener noreferrer"`;
  return `<a class="hero-video" ${a} style="display:block;text-decoration:none;">${img}</a>
  <p style="${captionStyle}">${esc(caption)}</p>`;
}

/** Parágrafos do corpo: sans 16px line-height 1.62 ink (DS). HTML interno.
 * #2456: margem entre parágrafos consecutivos reduzida de 16px → um valor
 * condicional ao `esp` desde #5176 (ver `P_MARGIN_FACTOR_BY_ESP` — beehiiv
 * mantém os 8px herdados do #2456, brevo sobe pra 12px). O primeiro
 * parágrafo mantém 18px (espaço após manchete/hero) nos dois canais — não
 * faz parte do ritmo parágrafo-a-parágrafo que a calibragem #5176 mediu.
 * `esp` também decide o padding vertical do `<p>` (`P_PAD_BY_ESP`) — ver o
 * doc comment das duas tabelas, acima. */
export function renderBodyParasInner(text: string, esp: Esp = "beehiiv"): string {
  const pPad = P_PAD_BY_ESP[esp];
  const marginSubsequent = Math.round(P_MARGIN_BASE * P_MARGIN_FACTOR_BY_ESP[esp]);
  return text
    .split(/\n\n+/)
    .filter((p) => p.trim())
    .map(
      (p, i) =>
        bodyP(`${i === 0 ? "18px" : `${marginSubsequent}px`} 0 0`, renderBodyInline(p.trim()), pPad),
    )
    .join("\n  ");
}

/** "Por que isso importa": box "contorno" do DS (papel + borda bege + kicker
 * ponto teal / label ink, #3104 — era label teal, ~3.2:1, abaixo de AA). HTML interno. */
export function renderWhyBoxInner(text: string): string {
  if (!text || !text.trim()) return "";
  const body = text.split(/\n\n+/).filter((p) => p.trim()).map((p) => escText(p.trim())).join("<br><br>");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:${BOX_MARGIN_TOP}px;border-collapse:separate;border-spacing:0"><tr>
    <td style="background:${PAPER};border:1px solid ${RULE};border-radius:12px;padding:${PAD_BOX_OUTLINE};">
      <p style="margin:0 0 10px;font-family:${FONT_LABEL};font-size:12px;font-weight:bold;letter-spacing:${LS_LABEL};text-transform:uppercase;color:${TEXT_COLOR};">${tealDot()}&nbsp;Por que isso importa</p>
      ${bodyP("0", body)}
    </td>
  </tr></table>`;
}

/**
 * #1093: bloco de cobertura no topo do email. Tipograficamente discreto —
 * cinza médio, itálico, sem box ou border — pra não competir com o primeiro
 * destaque. Aparece logo após o header gerado pelo template Beehiiv (título +
 * subtítulo) e antes do primeiro destaque.
 */
export function renderCoverage(text: string): string {
  // #1936 (DS): INTRO = parágrafo sans ink (não mais cinza itálico). Primeira
  // seção, padding 44px {sidePad}px 8px.
  // #3461: formato de boas-vindas é multi-parágrafo (`\n\n`) com links
  // markdown ([Pixel](...), [considere apoiar...](...)) — precisa de
  // processInlineLinks (não escText, que escaparia os `[`/`]` literalmente)
  // e um `<p>` por parágrafo. Formatos legados (linha única, sem `\n\n`)
  // continuam pelo caminho antigo (escText — nunca tiveram links).
  const paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  // #3725: mesmo texto de 1 parágrafo pode conter link markdown ([texto](url))
  // — processInlineLinks escapa E processa links, então é seguro mesmo sem
  // link nenhum (equivalente ao escText anterior nesse caso).
  // #3737: tanto o branch de 1 parágrafo quanto o multi-parágrafo usam
  // tokenizeInline(p, escText, inlineLinkHtml) em vez de processInlineLinks —
  // escText já compõe o word-joiner anti-linkify (#2008), que processInlineLinks
  // nunca aplicou. Mesmo padrão de renderBodyInline. Fix inicial só cobriu o
  // branch de 1 parágrafo (self-review #3742 finding 1) — o multi-parágrafo
  // tinha exatamente a mesma classe de bug (domínio .ai em texto puro perdendo
  // a proteção em QUALQUER parágrafo, não só quando o texto inteiro é 1 só).
  // 260721: parágrafo `- item`/`* item` (1 por linha, ex: links de redes
  // sociais do bloco de boas-vindas) vira `<ul><li>` real em vez de ser
  // engolido como prosa contínua num único `<p>` — mesmo tratamento já usado
  // no corpo de box de divulgação/introCallout (#3374).
  const inner = paras.length > 1
    ? paras.map((p, i) => isBulletParagraph(p) ? renderBulletList(p, i === 0 ? "0" : "12px") : bodyP(i === 0 ? "0" : "12px 0 0", tokenizeInline(p, escText, inlineLinkHtml))).join("\n  ")
    : isBulletParagraph(text) ? renderBulletList(text, "0") : bodyP("0", tokenizeInline(text, escText, inlineLinkHtml));
  return `<!-- INTRO (coverage) -->
<tr><td class="pad" style="padding:44px ${LAYOUT.sidePad}px 8px;">
  ${inner}
</td></tr>`;
}

/**
 * #3705: mesmo estilo tipográfico de `renderCoverage`, mas SEM o padding de
 * topo de página (44px) — usado quando sobra texto de coverage DEPOIS do
 * introCallout (callout posicionado no meio do bloco de boas-vindas, não no
 * fim). Renderiza logo após o callout, antes do 1º destaque.
 */
export function renderCoverageTrailer(text: string): string {
  const paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  // #3725: ver nota equivalente em renderCoverage acima.
  // #3737: idem — ambos os branches usam tokenizeInline(p, escText, inlineLinkHtml)
  // pra preservar o word-joiner anti-linkify de escText (self-review #3742
  // finding 1: o fix inicial só cobria o branch de 1 parágrafo).
  const inner = paras.length > 1
    ? paras.map((p, i) => bodyP(i === 0 ? "0" : "12px 0 0", tokenizeInline(p, escText, inlineLinkHtml))).join("\n  ")
    : bodyP("0", tokenizeInline(text, escText, inlineLinkHtml));
  return `<!-- INTRO (coverage trailer, pós-callout, #3705) -->
<tr><td class="pad" style="padding:12px ${LAYOUT.sidePad}px 0;">
  ${inner}
</td></tr>`;
}

/**
 * Botão pill CENTRALIZADO, SEM a caixa/cartão bege ao redor (achado 260803,
 * bloco de intro do segmento Pending Brevo) — mesmo visual do botão usado
 * dentro de `renderIntroCallout`/`renderMidCallout` (bg papel, borda bege,
 * radius 999px, Geist bold 16px), mas com o padding de PÁGINA (`class="pad"`,
 * LAYOUT.sidePad, igual em desktop e mobile — #5176) em vez do padding
 * interno de card (20px), pra sentar
 * solto no fluxo do e-mail entre 2 parágrafos de corpo — sem depender de
 * `shouldForceCtaPill`/box de divulgação, que sempre envolve o conteúdo
 * inteiro (texto + botão) numa `<table>` com fundo.
 */
export function renderBarePillButton(url: string, label: string): string {
  const safeHref = esc(url);
  const safeLabel = esc(label);
  return `<tr><td class="pad" style="padding:16px ${LAYOUT.sidePad}px 0;text-align:center;">` +
    `<a href="${safeHref}" style="${CTA_BUTTON_STYLE}">${safeLabel}</a>` +
    `</td></tr>`;
}

/**
 * #1648: CTA de destaque no topo (ex: convite pro sorteio ao vivo). DS: box
 * "painel" (bege), texto peso 600. Links via processInlineLinks (underline teal).
 *
 * #2136: callout patrocinado (📣) multi-parágrafo → último link vira botão
 * pill DS centralizado (bg paper, borda bege, radius 999px, Geist bold 16px,
 * padding 12px 22px, SEM seta). Parágrafos anteriores ao último (que é só o
 * link/CTA) ficam no corpo normal. Para o parágrafo que seja só `→ [label](url)`
 * ou `[label](url)` (sem outro texto), o parágrafo inteiro vira o botão e não
 * é emitido como `<p>` de corpo — evita `→` orphan e <p> vazio.
 *
 * #2797: `forceCtaPill` ativa o mesmo botão pill do último parágrafo CTA-only
 * em callouts NÃO-patrocinados — usado pelo box de divulgação em formato
 * carrinho (`shouldForceCtaPill`, ex: Alexa+ "Conhecer a Alexa+ e ver as
 * ofertas"), que não é `sponsored` (sem link de afiliado `?via=`/`tag=`) mas
 * quer o CTA como pill centralizado. Sem `sponsored`, NÃO adiciona o
 * separador "Divulgação" (o box de divulgação já tem o seu).
 */

/** #3374: parágrafo é lista quando TODA linha não-vazia começa com `- `/`* `. */
function isBulletParagraph(p: string): boolean {
  const lines = p.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => /^[-*]\s+/.test(l));
}

/**
 * #3374: `- item`/`* item` (1 por linha) → `<ul><li>` real. Usado no corpo
 * multi-parágrafo do box de divulgação (ex: lista de benefícios do programa
 * de apoio) — `<ul>`/`<li>` com estilo inline renderiza bem nos principais
 * clientes de e-mail (Gmail, Apple Mail, Outlook web/desktop moderno).
 */
function renderBulletList(p: string, marginTop: string): string {
  const items = p
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.replace(/^[-*]\s+/, ""));
  const lis = items
    .map(
      (item) =>
        `<li style="margin:0 0 6px;font-family:${FONT_BODY};font-size:16px;line-height:1.5;color:${TEXT_COLOR};">${processInlineLinks(item)}</li>`,
    )
    .join("\n        ");
  return `<ul style="margin:${marginTop} 0 0;padding-left:20px;">\n        ${lis}\n      </ul>`;
}

/**
 * #3475: reconhece SÓ o marcador 🎉 do box do sorteio (até #9236, campeões/sorteio) auto-gerado
 * no topo da edição (`build-champions-callout.ts`, 1ª edição do mês). Este
 * NÃO é o sistema de marcadores dos boxes de divulgação (📣/📚/📖/🎉,
 * removido em #3475) — é uma convenção separada, específica da região de
 * intro/topo, que distingue esse CTA auto-gerado de uma nota pessoal do
 * editor (boas-vindas, #3460) escrita na mesma região. Sem ela, as duas
 * coisas são indistinguíveis por estrutura (ambas multi-parágrafo,
 * não-patrocinadas, sem CTA-only paragraph) — o emoji ainda é o único sinal.
 */
function hasCeremonyMarker(p: string): boolean {
  return /^\s*🎉/u.test(p);
}

/** Remove o marcador 🎉 (+ variation selector) do título do box de campeões/
 * sorteio antes de renderizar — mesmo motivo cosmético do antigo
 * `stripCalloutMarker`, mas escopado só a este marcador (#3475). */
function stripCeremonyMarker(s: string): string {
  return s.replace(/^\s*🎉[︎️]?\s*/u, "").trim();
}

/**
 * #8119: rótulo FIXO do box de recomendação de leitura — nunca o texto do
 * snippet-fonte (que podia trazer "Recomendação de leitura" em case
 * diferente, ou nenhuma linha de título nenhuma). Decisão do editor
 * (260915): o nome da seção é sempre este texto exato quando o conteúdo tem
 * a FORMA de recomendação de livro (ver `isBookRecommendationParagraph`
 * abaixo) — nunca o título do livro, nunca uma variante de capitalização.
 */
const BOOK_RECOMMENDATION_TITLE = "Recomendação de Leitura";

/**
 * #8119: parágrafo no formato canônico do box "Recomendação de Leitura" —
 * um ÚNICO link markdown em negrito abrindo o parágrafo (`[**Título**](url)`),
 * seguido de `, de {Autor}.`. Detecta a FORMA do conteúdo (não a posição
 * de uma linha de título separada), pra permitir sintetizar o título fixo
 * mesmo quando o snippet-fonte esquece a linha "Recomendação de Leitura"
 * (causa raiz do #8119: o snippet `recomendacao-leitura-mensal.md` nunca
 * teve essa linha, e o parágrafo do livro acabava sendo o elemento mais
 * destacado do box por ausência de qualquer título de verdade).
 */
function isBookRecommendationParagraph(p: string): boolean {
  const links = findMarkdownLinks(p);
  if (links.length !== 1) return false;
  const [link] = links;
  if (p.slice(0, link.start).trim() !== "") return false; // link tem que abrir o parágrafo
  if (!/^\*\*[^*]+\*\*$/.test(link.label.trim())) return false; // rótulo do link em negrito
  const suffix = p.slice(link.end);
  return /^,\s*de\s+\S.*\.\s*$/iu.test(suffix); // ", de {Autor}." depois do link
}

/**
 * #3475/#8119: sinal ESTRUTURAL (não-emoji, não dependente de uma linha de
 * texto específica) que identifica o box "recomendação de leitura" (slot 1)
 * pra aplicar o título serif fixo 26px — pedido do editor depois que a
 * remoção do marcador 📖 (#3475) fez o box perder o título e cair no
 * tratamento uniforme do #3460, e depois de o #8119 achar que a linha de
 * título em si podia estar AUSENTE do snippet-fonte.
 *
 * Duas formas reconhecidas, ambas resultando em `isBookRecommendation: true`
 * com o MESMO rótulo fixo `BOOK_RECOMMENDATION_TITLE` (nunca o texto literal
 * do snippet — decisão do editor, #8119):
 *   - **Linha de título explícita** (`explicitTitleLine: true`):
 *       [0] linha de título da seção — curta, SEM link markdown
 *       [1] parágrafo de livro (`isBookRecommendationParagraph`)
 *       [2+] comentário pessoal
 *     `paras[0]` é DESCARTADO (nunca usado como texto do título) —
 *     `bodyParas` começa em `paras[1]`.
 *   - **Linha de título AUSENTE** (`explicitTitleLine: false`):
 *       [0] parágrafo de livro (`isBookRecommendationParagraph`)
 *       [1+] comentário pessoal
 *     `paras[0]` faz parte do CORPO (é o parágrafo do livro) — `bodyParas`
 *     começa em `paras[0]`, o título é sintetizado.
 *
 * Isso separa o box da nota pessoal do editor (#3460, ex: boas-vindas), onde
 * NENHUM parágrafo casa `isBookRecommendationParagraph` — a nota corre em
 * prosa, com links (se houver) no meio das frases ou sem o sufixo ", de
 * Autor.". Boxes patrocinados (Clarice) e com CTA pill (Alexa+, ferramenta,
 * apoio) nunca chegam aqui — são interceptados antes por
 * `sponsored`/`forceCtaPill`. Marcador-agnóstico: um 📖 (ou nenhum emoji) no
 * início da 1ª linha não muda a detecção.
 */
function detectBookRecommendation(
  paras: string[],
): { isBookRecommendation: boolean; explicitTitleLine: boolean } {
  if (paras.length < 2) return { isBookRecommendation: false, explicitTitleLine: false };
  if (findMarkdownLinks(paras[0]).length === 0 && isBookRecommendationParagraph(paras[1])) {
    return { isBookRecommendation: true, explicitTitleLine: true };
  }
  if (isBookRecommendationParagraph(paras[0])) {
    return { isBookRecommendation: true, explicitTitleLine: false };
  }
  return { isBookRecommendation: false, explicitTitleLine: false };
}

/**
 * #8575 (regressão do #8199, fechado pelo #8216 — cobriu só `titulo: false`
 * explícito no header do snippet, e só num dos dois branches internos que
 * sintetizam título — ver os comentários #8575 dentro de `renderIntroCallout`
 * pro bug de fato corrigido ali). Bug remanescente, do lado do CALL-SITE:
 * quando um box de divulgação chega ao render com `categoria` (kicker
 * EXTERNO, `renderDivulgacaoSeparator`) igual ao rótulo fixo "Recomendação de
 * Leitura", mas o `plainFirstParagraph`/`titulo:false` do PRÓPRIO snippet não
 * chega até aqui (caminho `02-reviewed.md` pós-stitch sem frontmatter — a
 * hipótese não confirmada da issue), o box ainda pode trazer uma linha de
 * título EXPLÍCITA ("Recomendação de leitura" isolada em `paras[0]`) — texto
 * AUTORADO de verdade no snippet-fonte, não sintetizado por
 * `renderIntroCallout` (por isso não pode ser suprimido internamente sem
 * quebrar o caso legítimo de um box sem kicker que TEM essa linha por
 * escolha do editor — ver `render-box-divulgacao.test.ts`, describe #8199).
 * `renderIntroCallout`/`detectBookRecommendation` não sabem se um kicker
 * externo vai repetir esse texto — só o call-site (`renderHTML`) tem os dois
 * dados (kicker + box). Quando o rótulo do kicker já é exatamente esse:
 * remove a linha de título explícita (duplicada com o kicker, se houver) e
 * força `plainFirstParagraph=true` (suficiente pra suprimir a síntese do
 * rótulo fixo no caso sem linha — corrigido separadamente em
 * `renderIntroCallout` pro #8575, ver comentário lá).
 */
export function dedupeBookKickerTitle(
  box: string,
  kickerLabel: string,
): { box: string; forcePlain: boolean } {
  if (kickerLabel.trim().toLowerCase() !== BOOK_RECOMMENDATION_TITLE.toLowerCase()) {
    return { box, forcePlain: false };
  }
  const paras = box.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const detected = detectBookRecommendation(paras);
  if (!detected.isBookRecommendation) return { box, forcePlain: false };
  const dedupedParas = detected.explicitTitleLine ? paras.slice(1) : paras;
  return { box: dedupedParas.join("\n\n"), forcePlain: true };
}

/** Título serif 26px dos boxes (mesmo estilo do 1º parágrafo promovido). */
function renderBoxSerifTitle(title: string, margin = "0 0 14px"): string {
  return `<p style="margin:${margin};font-family:${FONT_HEADING};font-size:26px;line-height:1.2;color:${TEXT_COLOR};">${processInlineLinks(title)}</p>`;
}

export function renderIntroCallout(
  text: string,
  titleStyle: "serif" | "body" = "serif",
  forceCtaPill = false,
  bold = true,
  plainFirstParagraph = false,
  explicitTitle: string | null = null,
): string {
  // #14550: título escrito no `.md` (`<!-- titulo: ... -->`) entra como
  // título serif no topo, em qualquer formato; o 1º parágrafo do box volta a
  // ser corpo (não um 2º título).
  if (explicitTitle) plainFirstParagraph = true;
  const withExplicitTitle = (html: string): string =>
    explicitTitle ? `${renderBoxSerifTitle(explicitTitle)}\n      ${html}` : html;
  // #9727: bloco de CTA conhecido (callout/caixa) — aqui o lead-in
  // `texto → [link](u)` é CTA e vira `texto: [link](u)`. Fora destes blocos o
  // `renderHTML` não aplica o lead-in (ver docstring dele).
  text = stripCtaArrows(normalizeNumericArrows(text));
  // #12240: `<!-- callout -->` abre uma caixa com parágrafos de corpo e
  // negrito apenas onde o editor marcou `**...**`. O marcador não é copy.
  const explicitCallout = /^\s*<!-- callout -->\s*/.test(text);
  if (explicitCallout) text = text.replace(/^\s*<!-- callout -->\s*/, "");
  // #1938: split em parágrafos (`\n\n`). Callout de 1 parágrafo (intro/sorteio)
  // mantém o comportamento antigo (negrito, emoji preservado). Bloco
  // multi-parágrafo (ex: divulgação CLARICE reaproveitada da mensal) segue o DS:
  // 1º parágrafo = título serif, demais = corpo peso normal; os links já saem
  // em negrito via processInlineLinks.
  const sponsored = isSponsoredCallout(text);
  const paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const ceremony = hasCeremonyMarker(paras[0] ?? "");
  const bookRecommendation = detectBookRecommendation(paras);
  const sectionTitle = bookRecommendation.isBookRecommendation;
  // 260721: box de agradecimento a apoiadores tem um parágrafo CTA-only
  // ("[Quero apoiar também](...)"), então `shouldForceCtaPill` corretamente
  // força o botão pill — mas isso também empurra o 1º parágrafo pro branch de
  // TÍTULO serif 26px (linha 542 abaixo), que é pra conteúdo patrocinado/
  // divulgação com título de verdade, não pra uma frase de agradecimento em
  // prosa corrida. `agradecimento` sobrescreve só o ESTILO do 1º parágrafo
  // (corpo normal em vez de título) — a extração do botão CTA (linhas
  // 568+ abaixo) continua intacta.
  const agradecimento = isAgradecimentoBox(text);
  let inner: string;
  // #3460: multi-parágrafo não-patrocinado e sem CTA pill forçado — nota
  // pessoal do editor (ex: boas-vindas), não anúncio/box de divulgação com
  // título. Sem essa exceção, o 1º parágrafo sempre virava um "título"
  // visualmente destacado (serif/bold) só por estar na posição 0, mesmo sendo
  // uma frase comum do mesmo texto corrido — pedido explícito do editor pra
  // tratamento uniforme.
  //
  // #3475: até aqui, um box de divulgação (recomendação de leitura, livros,
  // Clarice, Alexa+) escapava desta exceção porque o 1º parágrafo começava
  // com um marcador emoji conhecido (📣/📚/📖) — allowlist removida junto com
  // o resto do sistema de marcadores dos boxes de divulgação (o editor não
  // usa mais esses emoji pra abrir box; ver data/snippets/*.md).
  //
  // #3475 follow-up (pedido do editor): o título serif 26px do box
  // "recomendação de leitura" foi RESTAURADO via sinal ESTRUTURAL não-emoji
  // (`detectBookRecommendation` — reconhece o parágrafo do livro com OU sem
  // uma linha de título separada, #8119), não pelo 📖. Só esse box tem essa
  // forma entre os que chegam aqui; a nota pessoal do editor (#3460) não tem
  // nenhum parágrafo no formato `[**Título**](url), de Autor.` → continua no
  // tratamento uniforme. Callouts patrocinados (Clarice, `sponsored=true`),
  // boxes com CTA pill estrutural (Alexa+, apoio, ferramenta —
  // `forceCtaPill=true`) e o box de campeões/sorteio (`ceremony`, marcador
  // 🎉 preservado — feature separada) continuam com título por outros
  // caminhos, sem passar por este branch.
  //
  // #8199: `sectionTitle` (livro detectado) some da exclusão quando
  // `plainFirstParagraph` (`titulo: false` do snippet, #5882) é true — senão
  // o branch abaixo (que SEMPRE sintetiza `BOOK_RECOMMENDATION_TITLE` como
  // 1ª linha do corpo) duplica o rótulo "Recomendação de Leitura" que já sai
  // como kicker externo (`categoria` do snippet). `plainFirstParagraph` só
  // deveria REBAIXAR o estilo do título sintetizado, nunca causar sua
  // OMISSÃO — o bug era o branch abaixo nunca ter essa saída.
  if (explicitCallout || (paras.length > 1 && !sponsored && !forceCtaPill && !ceremony && (!sectionTitle || plainFirstParagraph))) {
    inner = paras
      .map((p, i) => renderBoxParagraph(p, i === 0 ? "0" : "12px 0 0"))
      .join("\n      ");
  } else if (paras.length > 1) {
    // multi-parágrafo: 1º = título, demais = corpo normal. titleStyle "serif"
    // (default) = título serif grande (sponsored/mid callout); "body" = mesmo
    // tamanho do corpo, em negrito (intro 🎉 — pedido do editor 260701).
    // #8119: box de recomendação de leitura usa SEMPRE o rótulo fixo — nunca
    // o texto literal do snippet (linha de título variável, ou o parágrafo
    // do livro quando a linha está ausente e vira `paras[0]` por acidente).
    //
    // #8575: este branch (sponsored/forceCtaPill/ceremony, ou livro que não
    // entrou no branch acima) sintetizava `BOOK_RECOMMENDATION_TITLE` de novo
    // MESMO com `plainFirstParagraph=true` — a chegada aqui em vez do branch
    // de cima (ex: link de afiliado com `?tag=`/`?via=` → `sponsored=true`,
    // que EXCLUI incondicionalmente o branch de cima) não devia trazer de
    // volta a síntese que `plainFirstParagraph` deveria suprimir. Caso real
    // da 260921: kicker externo "Recomendação de Leitura" + este título
    // sintetizado no MESMO texto = duplicado, apesar de `titulo: false`
    // (`plainFirstParagraph`) estar declarado no snippet. Sem título nenhum
    // sintetizado quando ambos são verdadeiros — kicker já rotula o box.
    const suppressBookTitle = bookRecommendation.isBookRecommendation && plainFirstParagraph;
    const title = suppressBookTitle
      ? ""
      : bookRecommendation.isBookRecommendation
      ? BOOK_RECOMMENDATION_TITLE
      : ceremony
      ? stripCeremonyMarker(paras[0])
      : paras[0];
    // #260701 review: estilo do header body-size (título + sub-cabeçalho) num só
    // lugar — evita divergência silenciosa entre os 2 usos (cf. lbStyle em renderEIA).
    const bodyHeadingStyle = `font-family:${FONT_HEADING};font-weight:600;font-size:16px;line-height:1.4;color:${TEXT_COLOR};`;
    const titleHtml = suppressBookTitle
      ? ""
      : agradecimento || plainFirstParagraph
      ? renderBoxParagraph(title, "0")
      : titleStyle === "body"
      ? `<p style="margin:0 0 10px;${bodyHeadingStyle}">${processInlineLinks(title)}</p>`
      : renderBoxSerifTitle(title);

    // #2136: callout patrocinado → verifica se ALGUM parágrafo é só o link CTA
    // (possivelmente prefixado por `→ ` ou `Acesse `). Se sim, extrai o link
    // como botão pill centralizado; remove-o dos parágrafos de corpo. Parágrafos
    // ANTES do CTA seguem como corpo acima do botão; parágrafos DEPOIS (ex: um
    // disclosure de comissão/afiliado) seguem como corpo ABAIXO do botão (#2996
    // — antes só o ÚLTIMO parágrafo virava pill, quebrando o botão quando havia
    // texto de disclosure depois dele).
    // #8119: quando o título foi SINTETIZADO (linha ausente do snippet),
    // `paras[0]` é o próprio parágrafo do livro — corpo, não título — e por
    // isso não é descartado como seria no caso de linha explícita.
    let bodyParas = bookRecommendation.isBookRecommendation && !bookRecommendation.explicitTitleLine
      ? paras.slice(0)
      : paras.slice(1);
    let afterCtaParas: string[] = [];
    let ctaButtonHtml = "";
    if (sponsored || forceCtaPill) {
      for (let idx = 0; idx < bodyParas.length; idx++) {
        const para = bodyParas[idx];
        // Strip `→ ` / `Acesse ` prefix antes de testar se sobrou só um link.
        const stripped = para.replace(/^(?:→\s*|Acesse\s+)/u, "").trim();
        const links = findMarkdownLinks(stripped);
        if (links.length === 0) continue;
        // #260622: o parágrafo é "só CTAs" quando, removidos TODOS os links e os
        // separadores (·/•/| + pontuação/seta), não sobra texto substancial.
        // Suporta múltiplos botões (ex: "→ [Livros](u1) · [Cursos](u2)").
        let rem = stripped;
        for (let k = links.length - 1; k >= 0; k--) {
          rem = rem.slice(0, links[k].start) + rem.slice(links[k].end);
        }
        const onlyCtas = rem.replace(/[·•|,.:!?…\s→]/gu, "").trim() === "";
        if (!onlyCtas) continue;

        if (links.length > 1) {
          // Múltiplos CTAs → 1 pill por link (margin entre eles).
          const pills = links
            .map(
              (l) =>
                `<a href="${esc(l.url)}" style="${CTA_BUTTON_STYLE_MULTI}">${esc(l.label)}</a>`,
            )
            .join("");
          ctaButtonHtml = `<tr><td style="padding:16px 20px 0;text-align:center;">${pills}</td></tr>`;
        } else {
          // 1 link (+ possível pontuação) → botão pill único.
          // (#finding-4: label vem do campo `label` de findMarkdownLinks, dedup com renderMidCallout)
          const firstLink = links[0];
          const safeLabel = esc(firstLink.label);
          const safeHref = esc(firstLink.url);
          ctaButtonHtml = `<tr><td style="padding:16px 20px 0;text-align:center;">` +
            `<a href="${safeHref}" style="${CTA_BUTTON_STYLE}">${safeLabel}</a>` +
            `</td></tr>`;
        }
        afterCtaParas = bodyParas.slice(idx + 1).map((p) => p.replace(/^→\s*/u, ""));
        bodyParas = bodyParas.slice(0, idx);
        break;
      }
      if (!ctaButtonHtml && bodyParas.length > 0) {
        // #finding-2: nenhum parágrafo qualificou como CTA-only — strip `→ `
        // prefix do último parágrafo pra não deixar seta órfã no corpo.
        bodyParas = [
          ...bodyParas.slice(0, -1),
          bodyParas[bodyParas.length - 1].replace(/^→\s*/u, ""),
        ];
      }
    }

    // #260701: quando titleStyle="body" (intro 🎉), um parágrafo inteiramente em
    // negrito (`**Sorteio**`) vira sub-cabeçalho com o MESMO estilo do título
    // (body 16px, peso 600) — pedido do editor para o box de campeões/sorteio.
    const bodyHtml = bodyParas
      .map((p, i) => {
        const mt = i === 0 ? "0" : "12px";
        // #3374: bloco de lista (`- item`/`* item`) vira `<ul><li>` real.
        if (isBulletParagraph(p)) {
          return renderBulletList(p, mt);
        }
        const fullBold = titleStyle === "body" &&
          /^\*\*[^*][\s\S]*\*\*$/.test(p) && !p.slice(2, -2).includes("**");
        if (fullBold) {
          return `<p style="margin:${mt} 0 0;${bodyHeadingStyle}">${processInlineLinks(p.slice(2, -2))}</p>`;
        }
        return renderBoxParagraph(p, `${mt} 0 0`);
      })
      .join("\n      ");
    // #finding-3: bodyHtml/titleHtml vazio não deve deixar whitespace órfão
    // no inner (#8575: titleHtml pode ser "" quando `suppressBookTitle`).
    inner = titleHtml && bodyHtml ? `${titleHtml}\n      ${bodyHtml}` : titleHtml || bodyHtml;

    if (ctaButtonHtml) {
      // #2996: parágrafos DEPOIS do CTA (ex: disclosure de comissão) renderizam
      // como corpo normal ABAIXO do botão, numa linha própria dentro do box.
      // #3391: mesma checagem de lista (`- item`) do bodyHtml acima — sem isso,
      // uma lista depois do CTA saía como texto corrido com hífen literal.
      const afterCtaHtml = afterCtaParas
        .map((p, i) => {
          const mt = i === 0 ? "12px" : "8px";
          if (isBulletParagraph(p)) {
            return renderBulletList(p, mt);
          }
          return renderBoxParagraph(p, `${mt} 0 0`);
        })
        .join("\n      ");
      // Botão pill em linha separada dentro do mesmo box, centralizado.
      return `<!-- #1648 intro callout (sorteio/CTA) -->
<tr><td class="pad" style="padding:8px ${LAYOUT.sidePad}px 0;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SURFACE};border-radius:12px;">
    <tr><td style="padding:16px 20px;">
      ${withExplicitTitle(inner)}
    </td></tr>
    ${ctaButtonHtml}${afterCtaHtml ? `\n    <tr><td style="padding:12px 20px 0;">${afterCtaHtml}</td></tr>` : ""}
    <tr><td style="padding:0 0 16px;"></td></tr>
  </table>
</td></tr>`;
    }
  } else {
    // 1 parágrafo: #3475 removeu o strip de marcador emoji (📣/📚/📖/🎉) — o
    // editor não abre mais boxes com esses marcadores, então não há mais nada
    // pra remover aqui. #3373: peso de fonte segue `bold` (default true =
    // visual histórico).
    const only = paras[0] ?? text;
    // #3477: disclosure paragraph (`_..._`) — mesmo no path single-parágrafo,
    // renderiza 12px itálico em vez do corpo 16px/peso variável padrão.
    const { text: strippedOnly, isDisclosure } = stripDisclosureWrap(only);
    inner = isDisclosure
      ? `<p style="margin:0;font-family:${FONT_BODY};font-size:12px;font-style:italic;line-height:1.5;color:${TEXT_COLOR};">${processInlineLinks(strippedOnly)}</p>`
      : `<p style="margin:0;font-family:${FONT_BODY};font-weight:${bold ? 600 : 400};font-size:16px;line-height:1.5;color:${TEXT_COLOR};">${processInlineLinks(only)}</p>`;
  }
  return `<!-- #1648 intro callout (sorteio/CTA) -->
<tr><td class="pad" style="padding:8px ${LAYOUT.sidePad}px 0;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SURFACE};border-radius:12px;">
    <tr><td style="padding:16px 20px;">
      ${withExplicitTitle(inner)}
    </td></tr>
  </table>
</td></tr>`;
}

/**
 * Acha os links markdown `[texto](url)` de `s` com parsing de parênteses
 * balanceados (#1634 — a regex ingênua `\(([^)]+)\)` trunca URLs que contêm
 * parênteses, ex: `...(1).pdf`). Retorna {url, start, end} na ordem de aparição;
 * `end` é exclusivo (índice logo após o `)` de fechamento).
 */
export function findMarkdownLinks(
  s: string,
): { url: string; label: string; start: number; end: number }[] {
  const out: { url: string; label: string; start: number; end: number }[] = [];
  const linkStart = /\[([^\]]+)\]\(/g;
  let m: RegExpExecArray | null;
  while ((m = linkStart.exec(s)) !== null) {
    const label = m[1];
    const destStart = m.index + m[0].length;
    const j = scanBalancedParenClose(s, destStart);
    if (j >= s.length) continue; // sem `)` de fechamento — não é link válido
    out.push({ url: s.slice(destStart, j).trim(), label, start: m.index, end: j + 1 });
    linkStart.lastIndex = j + 1;
  }
  return out;
}

/**
 * #3204: decide se o box de divulgação usa o formato "carrinho" (CTA pill
 * centralizado, via `renderIntroCallout(forceCtaPill=true)`) por ESTRUTURA do
 * conteúdo — não por um allowlist de marcador emoji (o legado `🛒` foi
 * removido em #3475; era redundante com o sinal estrutural abaixo pra todo
 * conteúdo real observado). Sinais:
 *   - 2+ links no total no box (#3028 — prateleira com múltiplos títulos);
 *   - OU QUALQUER parágrafo é SÓ um link (opcionalmente prefixado por
 *     `→`/`Acesse`) — mesmo critério que `renderIntroCallout` já usa
 *     internamente pra decidir o pill de um CTA-only paragraph (#2797),
 *     generalizado pro dispatcher e sem exigir que seja o ÚLTIMO parágrafo
 *     (um box pode ter um parágrafo de disclosure DEPOIS do CTA, #2996).
 * Sem o sinal estrutural, um box novo cai no formato bold-line/mid-callout.
 */
/** Um parágrafo é "só CTA" quando, após tirar o prefixo `→ `/`Acesse ` e o(s)
 * link(s) markdown, não sobra nada além de pontuação/espaço — ex: `→ [Fazer
 * meu cadastro de novo](url)`. Extraído de `shouldForceCtaPill` (#4266,
 * achado 260803) pra ser reusável por `brevo-diaria-intro.ts`, que precisa
 * localizar o parágrafo CTA sem passar pelo resto do pipeline de box de
 * divulgação (texto fora de caixa, botão bare — ver `renderBarePillButton`). */
export function isCtaOnlyParagraph(p: string): boolean {
  const stripped = p.replace(/^(?:→\s*|Acesse\s+)/u, "").trim();
  const links = findMarkdownLinks(stripped);
  if (links.length === 0) return false;
  let rem = stripped;
  for (let k = links.length - 1; k >= 0; k--) {
    rem = rem.slice(0, links[k].start) + rem.slice(links[k].end);
  }
  // #9727 resíduo c: `:` também é pontuação de sobra (lead-in já convertido)
  return rem.replace(/[·•|,.:!?…\s→]/gu, "").trim() === "";
}

function shouldForceCtaPill(box: string): boolean {
  if (findMarkdownLinks(box).length >= 2) return true;
  const paras = box.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (paras.length <= 1) return false;
  return paras.some(isCtaOnlyParagraph);
}

/**
 * #2978/#3204: dispatcher único pros 2 boxes de divulgação (slot 1 = gap
 * D1/D2, slot 2 = gap D2/D3). O FORMATO é decidido pela ESTRUTURA do próprio
 * box (`shouldForceCtaPill`), não pelo slot nem por um marcador emoji: conteúdo
 * "carrinho" (CTA-only no fim, ou 2+ links) → prateleira multi-parágrafo com
 * CTA pill (reusa `renderIntroCallout` com `forceCtaPill=true`); qualquer
 * outro conteúdo → bold-line/mid-callout (reusa `renderMidCallout`, que
 * aceita imagem opcional — #2978-slot2-parity: agora nos 2 slots). Ambos os
 * slots chamam este dispatcher.
 *
 * `bold` (#3373): peso de fonte do box SÓ-TEXTO (sem imagem, sem CTA pill) —
 * `true` (default) reproduz o visual histórico; `false` quando a fonte do box
 * é texto plano (sem `**...**` embrulhando o bloco inteiro). Não afeta o path
 * com imagem/CTA pill, que já tem peso próprio hardcoded por estrutura.
 */
export function renderBoxDivulgacao(
  box: string,
  imageUrl: string | null = null,
  bold = true,
  forceImage = false,
  portrait = false,
  altOverride: string | null = null,
  plainFirstParagraph = false,
  forceTitle = false,
  explicitTitle: string | null = null,
): string {
  // `forceImage`: imagem ATRIBUÍDA explicitamente ao slot pelo editor
  // (`box_slot{N}_image`) vence o caminho pill-only, que ignora `imageUrl`.
  // Sem o flag, um box com CTA-pill + imagem de slot perdia a imagem em
  // silêncio. Só vale pra imagem explícita — `livros_promo` e o formato
  // carrinho seguem exatamente como antes (o dispatcher por estrutura decide).
  if (imageUrl && forceImage) {
    // Imagem explícita HORIZONTAL = header visual do box (traz o título dentro
    // da própria imagem): nenhum parágrafo do corpo deve virar título serif.
    // #5882: `plainFirstParagraph` declarado (box "sem título" por propriedade
    // própria, ex: convite-amigo) tem que valer TAMBÉM com imagem retrato
    // forçada (`portrait=true`, que por si só não suprimiria o título) — sem
    // o `||`, um box "sem título" que ganhasse imagem de slot voltava a
    // mostrar título serif.
    // `forceTitle` (`titulo: true` no snippet): a imagem horizontal NÃO traz o
    // título do box (ex: arte com chamada própria) — mantém o 1º parágrafo
    // como título serif. `titulo: false` continua vencendo.
    return renderMidCallout(box, imageUrl, bold, portrait, plainFirstParagraph || (!portrait && !forceTitle), altOverride, explicitTitle);
  }
  if (shouldForceCtaPill(box)) {
    // `plainFirstParagraph`: mesmo tratamento do box de agradecimento a
    // apoiadores (`isAgradecimentoBox`) — 1º parágrafo é prosa corrida, não
    // um título de divulgação de verdade. Diferente daquele caso (detectado
    // por padrão de texto "Agradeço..."), aqui é o CALLER que sabe que o box
    // não tem título (#4266 — intro do segmento Pending Brevo, achado 260803:
    // sem isso, o 1º parágrafo do corpo virava título serif 26px por
    // default de `renderIntroCallout` pra todo box `forceCtaPill`).
    return renderIntroCallout(box, "serif", true, bold, plainFirstParagraph, explicitTitle);
  }
  // #4086 fix: altOverride tinha que sobreviver também neste caminho (imagem
  // NÃO explícita — ex: livros_promo auto-atribuída ao box de livros). Antes,
  // só o branch forceImage acima repassava altOverride pra renderMidCallout;
  // aqui ele era descartado silenciosamente — declarar `alt:` no snippet de
  // livros-divulgacao.md (o caso mais comum de imagem em box, via
  // livros_promo) nunca teria efeito no HTML final, mesmo com o campo
  // presente e o guard #4086 (checkBoxDivulgacaoAltMissing) reportando "ok".
  // #5882: `plainFirstParagraph` também tinha que sobreviver aqui — antes
  // hardcoded `false`, este ramo (sem imagem forçada, sem CTA-pill
  // estrutural) descartava a propriedade "sem título" do box em silêncio.
  return renderMidCallout(box, imageUrl, bold, portrait, plainFirstParagraph, altOverride, explicitTitle);
}

/**
 * Box de divulgação (slot 1 gap D1/D2 OU slot 2 gap D2/D3, #2978-slot2-parity)
 * com imagem proeminente + texto + botão CTA. Sem imagem → cai no box
 * só-texto (renderIntroCallout, repassando `bold` — #3373). Extrai o link
 * `[texto](url)` do próprio box pra usar na imagem clicável e no botão.
 */
export function renderMidCallout(text: string, imageUrl: string | null, bold = true, portrait = false, plainBody = false, altOverride: string | null = null, explicitTitle: string | null = null): string {
  // #9727: bloco de CTA conhecido, mesmo critério do `renderIntroCallout`.
  text = stripCtaArrows(normalizeNumericArrows(text));
  // #5882: `plainBody` tinha que sobreviver também neste early-return
  // (sem imagem) — antes descartado, um box "sem título" (`plainBody=true`
  // repassado pelo dispatcher) que caísse aqui (ex: perdeu a estrutura
  // CTA-only e não tem imagem) voltava a mostrar título serif 26px.
  if (!imageUrl) return renderIntroCallout(text, "serif", false, bold, plainBody, explicitTitle);
  // #14550: título do `.md` vira o título do box; o corpo não promove outro.
  if (explicitTitle) plainBody = true;
  // #1634-safe: parênteses balanceados em vez de `\(([^)]+)\)`. Primeiro link
  // vira destino da imagem clicável + botão; TODOS os links saem do corpo.
  // #2067: anchor text do 1º link → alt da imagem + label do CTA (genérico).
  const links = findMarkdownLinks(text);
  const firstLink = links.length ? links[0] : null;
  const link = firstLink ? firstLink.url : null;
  // #finding-4: label vem do campo `label` de findMarkdownLinks (dedup com renderIntroCallout).
  const firstLinkLabel = firstLink ? firstLink.label : "";
  let body = text;
  for (let i = links.length - 1; i >= 0; i--) {
    let { start, end } = links[i];
    // #2136: engole também `→ ` / `Acesse ` literais imediatamente antes do link
    // (além do whitespace genérico) — evita seta orphan no corpo pós-strip.
    while (start > 0 && /\s/.test(body[start - 1])) start--;
    // Recua mais para consumir `→` ou `Acesse` imediatamente antes do espaço.
    const prefix = body.slice(0, start);
    const arrowMatch = prefix.match(/(?:→|Acesse)\s*$/u);
    if (arrowMatch) start -= arrowMatch[0].length;
    if (body[end] === ".") end++; // e o ponto final do markdown-link
    body = body.slice(0, start) + body.slice(end);
  }
  body = body.trim();
  // esc() nos atributos: imageUrl vem do cache e link do reviewed.md — escapar
  // `"`/`<`/`>`/`&` evita quebrar o atributo HTML (#code-review 1807).
  const safeImg = esc(imageUrl);
  const safeLink = link ? esc(link) : null;
  // #2067: alt e label do CTA derivados do anchor text do 1º link no texto do box.
  // #2136: sem seta no ctaLabel (decisão do editor 260612).
  // Strip de `**`/`*` do anchor text: um link com título em negrito
  // (`[**Título**](url)`, formato dos boxes de livro) vazava os asteriscos
  // literais pro alt da imagem e pro label do botão.
  const plainLinkLabel = firstLinkLabel.replace(/\*/g, "").trim();
  const ctaLabel = plainLinkLabel ? esc(plainLinkLabel) : "Acesse";
  // altOverride (`alt:` do snippet) vence o anchor text: rótulo de ação
  // ("Ler o artigo") não descreve a imagem pra quem não a vê.
  const imgAlt = altOverride ? esc(altOverride) : (plainLinkLabel ? esc(plainLinkLabel) : "");
  // #3101: width={HERO_WIDTH} em pixels (container − sidePad×2, ver
  // HERO_WIDTH #5176) — o `<td class="pad">` que envolve este box não soma
  // padding adicional na table interna antes da imagem. Outlook desktop
  // ignora width percentual em <img> e renderia no tamanho intrínseco.
  // Imagem RETRATO (capa de livro): 160px centralizada, com respiro em volta —
  // na largura total (536px) viraria um bloco de ~800px de altura no e-mail.
  // Horizontal (screenshot/header): largura total, comportamento de sempre.
  const imgTag = portrait
    ? `<img src="${safeImg}" width="160" alt="${imgAlt}" style="display:block;width:160px;max-width:45%;height:auto;border:0;border-radius:6px;margin:0 auto;" />`
    : `<img src="${safeImg}" width="${HERO_WIDTH}" alt="${imgAlt}" style="display:block;width:100%;height:auto;border:0;border-radius:6px 6px 0 0;" />`;
  const imgLinked = safeLink ? `<a href="${safeLink}" style="text-decoration:none;">${imgTag}</a>` : imgTag;
  // Retrato precisa de padding próprio (não encosta nas bordas do box como a
  // imagem full-bleed, que usa border-radius só no topo).
  const imgBlock = portrait
    ? `<div style="padding:20px 20px 4px;text-align:center;">${imgLinked}</div>`
    : imgLinked;
  const cta = safeLink
    ? `<a href="${safeLink}" style="${CTA_BUTTON_STYLE}">${ctaLabel}</a>`
    : "";
  // #1942 review #2: corpo multi-parágrafo não vira blocão. >1 parágrafo → 1º =
  // título serif + demais peso normal, igual ao caminho sem imagem (#1938).
  // 1 parágrafo: a imagem já identifica a promo — corpo no estilo de texto do
  // DS (peso normal, 1.62), não o bold 600 herdado do box texto-puro (pedido
  // do editor, 260611).
  const bodyParas = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  // review #2066: corpo que é só um link fica vazio após a remoção do link
  // acima — sem o guard, sairia um <p> fantasma com 12px de margem entre a
  // imagem e o CTA.
  const singleBody = body;
  // `plainBody`: nenhum parágrafo vira título serif — todos saem como corpo.
  // Usado quando a IMAGEM já é o cabeçalho visual do box (header de artigo com
  // o título embutido); sem isso o 1º parágrafo virava um 2º título, duplicando
  // a hierarquia logo abaixo da imagem.
  const bodyHtml =
    bodyParas.length > 1 && plainBody
      ? bodyParas
          .map((p, i) => renderBoxParagraph(p, `${i === 0 ? "0" : "12px"} 0 ${i === bodyParas.length - 1 ? "12px" : "0"}`))
          .join("\n      ")
      : bodyParas.length > 1
      ? `<p style="margin:0 0 12px;font-family:${FONT_HEADING};font-size:26px;line-height:1.2;color:${TEXT_COLOR};">${processInlineLinks(bodyParas[0])}</p>\n      ` +
        bodyParas
          .slice(1)
          .map((p, i) => renderBoxParagraph(p, `${i === 0 ? "0" : "12px"} 0 0`))
          .join("\n      ")
      : singleBody
        ? (() => {
            // #3477: disclosure paragraph (`_..._`) também no path 1-parágrafo
            // com imagem (ex: box "Recomendação de leitura" com screenshot).
            const { text: strippedSingle, isDisclosure } = stripDisclosureWrap(singleBody);
            return isDisclosure
              ? disclosureP("0 0 12px", processInlineLinks(strippedSingle))
              : bodyP("0 0 12px", processInlineLinks(singleBody));
          })()
        : "";
  return `<!-- mid callout com imagem -->
<tr><td class="pad" style="padding:8px ${LAYOUT.sidePad}px 0;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SURFACE};border-radius:12px;">
    <tr><td style="padding:0;line-height:0;font-size:0;">${imgBlock}</td></tr>
    <tr><td style="padding:16px 20px;">
      ${explicitTitle ? `${renderBoxSerifTitle(explicitTitle, "0 0 12px")}\n      ` : ""}${bodyHtml}
      ${cta ? `<div style="text-align:center;margin-top:12px;">${cta}</div>` : ""}
    </td></tr>
  </table>
</td></tr>`;
}

/**
 * #3920: bloco "Aprofunde:" de um destaque — lista das fontes do cluster
 * same-story (o primário TAMBÉM aparece, por decisão do editor). Renderizado
 * abaixo do box "Por que isso importa". O label usa `renderKicker("Aprofunde")`
 * de propósito: o `<td>` do kicker carrega a assinatura de estilo que
 * `build-link-ctr.ts` reconhece como fronteira de seção — assim os links do
 * cluster são distinguíveis do link-título do destaque na leitura de CTR
 * (`resolveNewsletterSection` mapeia "APROFUNDE" → 'Aprofunde'). Retorna ""
 * quando não há itens (destaque sem cluster = idêntico ao de hoje).
 */
export function renderAprofundeInner(items?: AprofundeItem[]): string {
  if (!items || items.length === 0) return "";
  const rows = items
    .map((it) => {
      const link = `<a href="${esc(it.url)}" style="color:${TEXT_COLOR};text-decoration:underline;text-decoration-color:${TEAL};text-decoration-thickness:1px;text-underline-offset:2px;" target="_blank" rel="noopener noreferrer nofollow">${esc(it.title)}</a>`;
      const src = it.source ? ` — ${esc(it.source)}` : "";
      return `<p style="margin:8px 0 0;font-family:${FONT_BODY};font-size:16px;line-height:1.5;color:${TEXT_COLOR};">${link}${src}</p>`;
    })
    .join("\n  ");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:${BOX_MARGIN_TOP}px;border-collapse:separate;border-spacing:0"><tr><td>
    ${renderKicker("Aprofunde")}
    ${rows}
  </td></tr></table>`;
}

/**
 * #4907: link contextual pro hub temático (`arquivo.diar.ia.br/temas/{slug}`)
 * — presente só quando `scripts/lib/hub-match.ts::matchEditionHub` casou este
 * destaque contra `HUB_KEYWORD_PATTERNS` na hora do stitch (`stitch-newsletter.ts`).
 * Mesmo molde visual de `renderAprofundeInner` acima (kicker + `<p>` com
 * link), sempre o ÚLTIMO elemento do destaque. Retorna "" quando ausente —
 * destaque sem match é idêntico ao comportamento de hoje (#4907: antes desta
 * issue NENHUMA edição linkava um hub).
 */
export function renderHubLinkInner(hubLink?: HubLink): string {
  if (!hubLink) return "";
  const link = `<a href="${esc(hubLink.url)}" style="color:${TEXT_COLOR};text-decoration:underline;text-decoration-color:${TEAL};text-decoration-thickness:1px;text-underline-offset:2px;" target="_blank" rel="noopener noreferrer">${esc(hubLink.label)}</a>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:${BOX_MARGIN_TOP}px;border-collapse:separate;border-spacing:0"><tr><td>
    ${renderKicker("Saiba mais")}
    <p style="margin:8px 0 0;font-family:${FONT_BODY};font-size:16px;line-height:1.5;color:${TEXT_COLOR};">Cobertura completa da diar.ia.br sobre o tema: ${link}</p>
  </td></tr></table>`;
}

/**
 * `whatsappShareHtml` (#5152, 260813): conteúdo INNER de `renderWhatsappShare`
 * — só é injetado quando `d.n === 1` (guard defensivo redundante com o
 * caller, que só passa o argumento pro D1; no mesmo espírito anti-vazamento
 * do #4519 — aquela issue evitava que título de D2/D3 vazasse pro TEXTO do
 * bloco WhatsApp; este guard evita que o BLOCO INTEIRO vaze pra dentro de
 * D2/D3, um risco novo que só existe porque o bloco passou a viver dentro
 * de um destaque, #5152). Entra logo após "Por que isso importa" — posição
 * pedida pelo editor na revisão da edição 260812.
 */
export function renderDestaque(d: RenderDestaque, whatsappShareHtml = "", esp: Esp = "beehiiv"): string {
  // #1936 (DS email template): seção = uma linha padded (LAYOUT.sidePad lateral).
  // Estrutura: kicker (●+régua) → manchete Georgia 26px (underline teal) →
  // imagem hero (#1077: D1; #2133/#2141: D1/D2/D3 todos com hero 2:1) →
  // parágrafos sans → box "Por que isso importa" → bloco WhatsApp (#5152, só
  // D1). Sem <hr> separador (cada seção abre com kicker). Hero usa sempre o
  // arquivo 2:1 — D1 já era "04-d1-2x1.jpg"; D2/D3 passam a usar
  // "04-d{N}-2x1.jpg" gerado pelo Stage 3 (#2133/#2141).
  // #10784: só o D1 vira link pro vídeo — `videoLink`/`heroFile` só são
  // preenchidos pro D1 (`d1VideoHeroFields`); o guard `d.n === 1` impede que
  // um D2/D3 montado à mão herde o link. O convite fica escrito na
  // imagem do D1; a legenda volta a ser o crédito padrão, como no D2/D3.
  const video = d.n === 1 ? d.videoLink : undefined;
  const heroFile = (d.n === 1 && d.heroFile) || `04-d${d.n}-2x1.jpg`;
  const pad = d.n === 1 ? PAD_LEAD : PAD_SECTION;
  const inner = [
    renderKicker(d.category),
    renderHeadlineInner(d.title, d.url),
    renderPaidLinkNoteInner(d.paidLink), // #12537
    renderHeroImageInner(heroFile, video ? d1HeroAlt(d.title) : d.title, imageGeneratorCredit(d.imageGenerator), video?.href), // #9095, #10784
    renderBodyParasInner(d.body, esp), // #5176: pPad/margem condicionais ao ESP
    renderWhyBoxInner(d.why),
    d.n === 1 ? whatsappShareHtml : "", // #5152
    renderAprofundeInner(d.aprofunde), // #3920
    renderHubLinkInner(d.hubLink), // #4907
  ].filter(Boolean).join("\n  ");
  return `<!-- Destaque ${d.n} -->
<tr><td class="pad" style="padding:${pad};">
  ${inner}
</td></tr>`;
}

export function renderEIA(eia: EIA, esp: Esp = "beehiiv"): string {
  const creditHtml = processInlineLinks(eia.credit);
  // Leaderboard (#1160 → #9236): bloco de campeões (título + 🥇/🥈/🥉) dentro do painel.
  // #3103: 12px → 16px (não 14px — o type-scale do e-mail só permite
  // {12,16,22,26}px, cf. test/email-type-scale-white-shell.test.ts). Resultado
  // da última edição + CTA pro leaderboard são a mecânica central de
  // engajamento recorrente (loop resultado→ranking), não um rodapé qualquer —
  // mereciam mais peso visual que o crédito da imagem (que continua 12px, ver
  // abaixo). 16px = mesmo tamanho do corpo/título do painel ("Clique na imagem
  // que foi gerada por IA."), dando à linha o mesmo peso do texto principal.
  const lbStyle = `margin:8px 0 0;font-family:${FONT_BODY};font-size:16px;line-height:1.5;color:${TEXT_COLOR};`;
  const leaderboardRow = renderLeaderboardTop1Row(eia, lbStyle);
  // #1970: link persistente pra leaderboard em TODA edição (pódio acima é das
  // 3 primeiras edições do mês, #9236). #9236: quando a linha de cima já
  // linka o ranking do mês (bloco de campeões com "Veja o ranking completo",
  // ou o convite "Acompanhe o ranking" após fetch falho — ambos só existem
  // com slug), o link persistente logo abaixo seria um 2º link de ranking
  // empilhado — é suprimido só nessas edições. Sem slug a linha de cima sai
  // sem link, e o persistente continua sendo o ponto de entrada pro ranking.
  const rowCarriesRankingLink = leaderboardRow !== "" && Boolean(eia.leaderboardPeriodSlug);
  const leaderboardLinkRow = rowCarriesRankingLink ? "" : renderLeaderboardLinkRow(lbStyle);
  // #3578 (correção do #3524, feedback do editor 260716): esta função —
  // `renderEIA` — só é usada pelo pipeline DIÁRIO (o mensal tem sua própria
  // implementação, `monthly-render.ts::renderEia`, que nunca ganhou este
  // link). Regra de produto: a diária vota SÓ no par do dia, sem
  // arquivo/jogar edições anteriores — o link "Jogue os pares anteriores →
  // arquivo do É IA?" foi removido daqui. `renderJogarArchiveLinkRow`/
  // `buildJogarArchiveUrl` seguem exportados (não deletados — cobertos por
  // test/eia-cross-canal-3524.test.ts) mas sem caller em produção; a ponte
  // "email → arquivo" continua viva só na superfície `clarice` (mensal), via
  // `votePageHtml` (workers/poll/src/index.ts, gate `brand === "clarice"`).

  // #1630: "Resultado da última edição: X% acertaram", no rodapé do painel.
  // #3220: destylizado a pedido do editor — pra ler como frase comum, não como
  // label gritado. Antes (herdado do padrão kicker/whyBox de #3103/#3104) era
  // bold+uppercase+letter-spacing+ponto teal; agora é parágrafo de corpo puro,
  // desacoplado desse padrão.
  const prevResultHtml = eia.prevResultLine
    ? `\n      <tr><td><p style="margin:6px 0 0;font-family:${FONT_BODY};font-size:16px;line-height:1.5;color:${TEXT_COLOR};">${processInlineLinks(eia.prevResultLine)}</p></td></tr>`
    : "";

  // #4266 — ver rationale completo no doc comment de `Esp`, acima.
  // #4487 (HISTÓRICO — REVERTIDO pelo #4581 neste ramo, ver bloco abaixo):
  // esp="beehiiv" (e-mail diário) trocava o e-mail cru `{{email}}` pelo
  // token opaco por assinante `{{poll_token}}@vote.eia.diaria.local` — quem
  // recebia a edição ENCAMINHADA (WhatsApp/e-mail) não herdava o e-mail
  // real do remetente na URL de voto (achado #4487/#4456: "vota no lugar
  // dele", suja o leaderboard). O Worker resolvia o token de volta pro e-mail
  // real via KV logo no início de `handleVote` (workers/poll/src/vote.ts) —
  // ver header de `scripts/lib/shared/poll-token.ts` pro design completo. O
  // custom field Beehiiv `poll_token` era populado pelo injetor Beehiiv (removido na #16520)
  // (mesmo mecanismo — mas propósito distinto — do extinto `poll_sig`/
  // `inject-poll-sig.ts`, #1083, removido em #1186).
  //
  // **Este parágrafo descreve o passado do ramo BEEHIIV.** O mecanismo segue
  // vivo e em produção no ramo BREVO (#4517, logo abaixo) — é só o canal
  // Beehiiv que voltou ao e-mail cru. Ver o bloco #4581 antes do
  // `buildVoteUrl` para o porquê.
  //
  // #4512 (fleet review round 2, achado code-reviewer): CORREÇÃO do
  // comentário original — o único caller de produção de `esp: "brevo"` é
  // `scripts/publish-daily-brevo.ts` (canal `brevo_diaria`/segmento
  // "Pending", #4266 — DIÁRIO, não o digest MENSAL da Clarice; o mensal tem
  // seu próprio renderer independente, `scripts/lib/mensal/monthly-render.ts`,
  // que constrói sua própria URL de voto e nunca chama esta função).
  //
  // #4517: `esp="brevo"` recebeu a MESMA proteção de token opaco —
  // `{{ contact.POLL_TOKEN }}%40vote.eia.diaria.local` (`@` percent-encoded
  // desde #4692, ver `buildVoteUrl` abaixo), `&` escapado como
  // `&amp;` (sintaxe de merge tag Brevo, igual ao `{{ contact.EMAIL }}` que
  // este ramo usava antes). O atributo de contato `POLL_TOKEN` (equivalente
  // ao custom field Beehiiv `poll_token`) é populado por
  // `scripts/inject-poll-token-brevo.ts`, chamado INLINE por
  // `publish-daily-brevo.ts` antes de cada campanha (não uma task agendada
  // separada — a lista Brevo é capada em `daily_send_cap`, barato o
  // suficiente pra rodar por envio). O token em si é o MESMO valor
  // (`computePollToken`, ESP-agnóstico — HMAC do e-mail normalizado) e
  // resolve pro mesmo assinante via a MESMA entrada KV `polltoken:{token}`,
  // então um leitor que troca de ESP entre edições (não deveria acontecer,
  // mas não quebraria nada) manteria o mesmo streak/nickname no leaderboard.
  // #4581 (260804): o ramo `esp="beehiiv"` VOLTOU ao e-mail cru `{{email}}`,
  // desfazendo o #4487 para este canal. Decisão do editor, tomada ao vivo no
  // Stage 5 da edição 260804, com a razão explícita: **o É IA? não distribui
  // prêmio**, então alguém votar no lugar de outra pessoa não causa dano —
  // não há aposta, só ranking de diversão. O custo do token, em compensação,
  // era real: `{{poll_token}}` depende de um custom field populado por
  // assinante (injetor Beehiiv, removido na #16520), que nunca chegou a rodar ao
  // vivo; com o campo inexistente a Beehiiv marca "Invalid merge tag" e TODA a
  // base vota com a mesma identidade degenerada — quebra pior do que o
  // vazamento que o token evitava.
  //
  // NÃO reintroduzir o token aqui sem decisão nova do editor: o trade-off já
  // foi pesado e o lado "sem prêmio" é o que manda. Se um dia o É IA? passar
  // a valer prêmio de verdade, a conversa muda e aí sim vale reabrir.
  //
  // O ramo `esp="brevo"` (#4517) fica INTACTO de propósito: lá o atributo
  // `POLL_TOKEN` é populado INLINE por `publish-daily-brevo.ts` antes de cada
  // campanha, então o mecanismo funciona de fato e não tem pendência
  // operacional. Unificar os dois ramos é decisão separada — ver #4581.
  //
  // Nota: sem o token, o sufixo `@${VOTE_TOKEN_DOMAIN}` NÃO pode sobrar neste
  // ramo — produziria `fulano@gmail.com@vote.eia.diaria.local` (2 arrobas),
  // rejeitado por `isValidVoteEmailFormat` antes de chegar no handleVote.
  //
  // O Worker aceita os dois formatos sem mudança: `classifyPollTokenEmail`
  // devolve `not-token-domain` pra e-mail cru e o `handleVote` segue pelo
  // caminho pré-#4487 (`workers/poll/src/vote.ts`), preservando
  // streak/nickname de quem já vota há meses.
  //
  // #4692: o `@` LITERAL entre `}}` e `${VOTE_TOKEN_DOMAIN}` é suspeito de
  // quebrar o click-tracking da Brevo — as 2 campanhas enviadas com essa
  // sintaxe (04/08, 05/08) tiveram uniqueClicks=0 em 289 entregas somadas,
  // contra a campanha anterior (03/08, ainda com `{{ contact.EMAIL }}` cru,
  // sem `@` literal adjacente à chave `}}`) que teve 5 cliques (issue #4692).
  // Correlação, não prova (não dá pra rodar campanha real de teste pra
  // confirmar a causa — guard de publicação do repo proíbe), mas o padrão de
  // ESPs não trackearem/tratarem como PII um link cujo texto bruto parece um
  // e-mail (`{{...}}@domínio`) é conhecido o bastante pra justificar tirar o
  // `@` cru da vista sem esperar uma 3ª campanha zerada. `%40` (percent-encode)
  // preserva a mesma URL final pro Worker — `URL.searchParams.get("email")`
  // decodifica automaticamente antes de `isValidVoteEmailFormat`/`handleVote`
  // rodarem, então o token resolvido é idêntico — só deixa de parecer um
  // e-mail cru pro parser de link da Brevo antes do envio.
  // #5675: Beehiiv's quoted-printable encoder turns `=26` in the query into
  // `&26` in the delivered MIME body. Keep edition/choice out of the query
  // string entirely; the Worker normalizes this path form back to /vote's
  // existing handler. The identity remains a query parameter because merge
  // tags need to be expanded by the ESP.
  // #464: Kit usa sintaxe Liquid própria (`{{ subscriber.email_address }}`),
  // mas o MESMO eixo de identidade do Beehiiv (direto, sem token) — ver
  // docstring de `Esp` acima.
  const buildVoteUrl = (choice: "A" | "B") => {
    const mergeTag =
      esp === "brevo"
        ? `{{ contact.POLL_TOKEN }}%40${VOTE_TOKEN_DOMAIN}`
        : esp === "kit"
          ? "{{ subscriber.email_address }}"
          : "{{email}}";
    return `${PUBLIC_GAME_BASE_URL}/vote/${eia.edition}/${choice}?email=${mergeTag}`;
  };
  // #2541: imagens A/B empilhadas (1 coluna), A acima de B, em desktop e mobile.
  const eiaChoice = (choice: "A" | "B", imgFile: string, paddingTop?: string) => {
    // #3101: width={EIA_IMG_WIDTH} em pixels (container − sidePad×2 padding
    // da seção − boxPad×2 padding do painel `background:${SURFACE}` em que
    // o É IA? é envolvido — ver EIA_IMG_WIDTH, #5176). Sem isso, Outlook
    // desktop renderiza no tamanho intrínseco (800×450) e estoura o wrapper.
    const img = `<img src="{{IMG:${imgFile}}}" alt="Imagem ${choice}" width="${EIA_IMG_WIDTH}" style="display:block;width:100%;height:auto;border-radius:6px;" border="0"/>`;
    const inner = eia.edition
      ? `<a href="${buildVoteUrl(choice)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">${img}</a>`
      : img;
    const style = paddingTop ? `padding-top:${paddingTop};` : "";
    return `<tr><td${style ? ` style="${style}"` : ""}>${inner}</td></tr>`;
  };

  return `<!-- É IA? (poll) -->
<tr><td class="pad" style="padding:${PAD_SECTION};">
  ${renderKicker("É IA?")}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:${BOX_MARGIN_TOP}px;border-collapse:separate;border-spacing:0"><tr>
    <td style="background:${SURFACE};border-radius:12px;padding:${PAD_BOX_OUTLINE};">
      <p style="margin:0;font-family:${FONT_HEADING};font-size:26px;line-height:1.2;color:${TEXT_COLOR};">Clique na imagem que foi gerada por IA</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:22px;">
        ${eiaChoice("A", eia.imageA)}
        ${eiaChoice("B", eia.imageB, "16px")}
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td>
        <!-- #3103: crédito da imagem continua 12px (linha secundária, não faz
             parte do loop de engajamento resultado-leaderboard). -->
        <p style="margin:16px 0 0;font-family:${FONT_BODY};font-size:12px;line-height:1.5;color:${TEXT_COLOR};">${creditHtml}</p>
      </td></tr>${prevResultHtml}
${leaderboardRow}
${leaderboardLinkRow}
      </table>
    </td>
  </tr></table>
</td></tr>`;
}

/** Pure (#9236): pódio normalizado (ranks preservados) a partir do EIA —
 * prefere `leaderboardPodium` (ranks 1-3); cai em `leaderboardTop1` (rank 1
 * only) pra compat com arquivos legacy. */
function leaderboardRanked(eia: EIA): { nickname: string; rank: number }[] {
  if (eia.leaderboardPodium && eia.leaderboardPodium.length > 0) {
    return eia.leaderboardPodium.map((e) => ({ nickname: e.nickname, rank: e.rank }));
  }
  if (eia.leaderboardTop1 && eia.leaderboardTop1.length > 0) {
    // #1672: `top1` (worker computeTop1) são TODOS líderes em rank 1 —
    // empatados (mesmo pct E mesmo correct, sem campo rank). Atribuir rank 1 a
    // todos, não i+1, senão fabricamos 2º/3º (ordem alfabética acidental) pra
    // quem empatou em 1º.
    return eia.leaderboardTop1.map((e) => ({ nickname: e.nickname, rank: 1 }));
  }
  return [];
}

const PODIUM_MEDALS: Record<number, string> = { 1: "🥇", 2: "🥈", 3: "🥉" };

/**
 * Pure (#1160 → #9236): bloco de campeões do mês anterior no rodapé do É IA?.
 *
 * #9236 (pedido do editor 30/09/2026): o bloco saiu do callout de intro
 * (`inject-champions-callout.ts`, que agora injeta só o Sorteio) e vive aqui,
 * no MESMO formato que tinha no callout — título + uma linha por colocado com
 * medalha + "Veja o ranking completo" — substituindo a antiga linha compacta
 * "🏆 Vencedores de {mês}: 1º…, 2º…, 3º…" (#1646), para não duplicar.
 * Aparece nas 3 primeiras edições publicadas do mês (gate em
 * `fetch-leaderboard-top1.ts`, que grava o JSON vazio fora da janela).
 *
 * Formato (3 colocados, slug presente):
 *   🎉 Os campeões do É IA? em setembro:
 *   🥇 Sicrano
 *   🥈 Fulano P
 *   🥉 Renata
 *   Veja o ranking completo   (→ /leaderboard/{YYYY-MM})
 *
 * Empates mantêm o rank do worker (dense rank) e repetem a medalha; rank fora
 * de 1-3 cai em ordinal ("4º"). Apelidos são escapados como HTML puro — nunca
 * passam por parse de markdown, então um e-mail mascarado `fulan…@***` sai
 * literal (#9242).
 *
 * Vazio com slug (fetch falhou na janela): convite linkado pro ranking do mês.
 * Vazio sem slug (fora da janela): "".
 */
export function renderLeaderboardTop1Row(eia: EIA, paragraphStyle: string): string {
  const ranked = leaderboardRanked(eia);
  // URL histórica permanente do mês (#1345). Linka o bloco quando o slug existe.
  const slug = eia.leaderboardPeriodSlug || "";
  const lbUrl = slug ? `${PUBLIC_GAME_BASE_URL}/leaderboard/${slug}` : "";
  const linkStyle = `color:${TEAL};text-decoration:underline;font-weight:bold;`;

  // Sem líderes ainda (ex: fetch falhou) — em vez de omitir o bloco,
  // convidar o leitor pra acompanhar a leaderboard do mês na URL histórica.
  if (ranked.length === 0) {
    if (!lbUrl) return "";
    const label = eia.leaderboardPeriod
      ? `Acompanhe o ranking de ${eia.leaderboardPeriod}`
      : "Acompanhe o ranking do mês";
    return `      <tr><td align="left" style="padding:8px 0 0 0;">
        <p style="${paragraphStyle}">🏆 <a href="${lbUrl}" target="_blank" rel="noopener noreferrer" style="${linkStyle}">${esc(label)}</a></p>
      </td></tr>`;
  }

  // Mês em minúscula no meio da frase (o worker devolve "Setembro").
  const month = eia.leaderboardPeriod ? eia.leaderboardPeriod.toLocaleLowerCase("pt-BR") : "";
  const title = month
    ? `🎉 Os campeões do É IA? em ${esc(month)}:`
    : "🎉 Os campeões do É IA? do mês:";
  // Linhas internas com margem curta (lista), mesma fonte/tamanho do corpo.
  const lineStyle = paragraphStyle.replace(/margin:[^;]*;/, "margin:4px 0 0;");
  const lines = ranked
    .map((e) => `<p style="${lineStyle}">${PODIUM_MEDALS[e.rank] ?? `${e.rank}º`} ${esc(e.nickname)}</p>`)
    .join("\n        ");
  const rankingLink = lbUrl
    ? `\n        <p style="${paragraphStyle}"><a href="${lbUrl}" target="_blank" rel="noopener noreferrer" style="${linkStyle}">Veja o ranking completo</a></p>`
    : "";

  return `      <tr><td align="left" style="padding:8px 0 0 0;">
        <p style="${paragraphStyle}"><strong>${title}</strong></p>
        ${lines}${rankingLink}
      </td></tr>`;
}

/**
 * Pure (#1970): link PERSISTENTE pra leaderboard pública no rodapé do É IA?.
 * Renderiza em toda edição EXCETO quando a linha de pódio/convite de
 * `renderLeaderboardTop1Row` (3 primeiras edições do mês, #9236) já linka o
 * ranking do mês — aí `renderEIA` suprime este pra não empilhar 2 links de
 * ranking. Estático, sem fetch: aponta
 * pra raiz `/leaderboard` (sempre mostra o ranking vigente, sem precisar do
 * slug do mês). Dá ao leitor um ponto de entrada estável pro ranking de quem
 * mais acerta o "É IA?" toda edição.
 */
export function renderLeaderboardLinkRow(paragraphStyle: string): string {
  const url = `${PUBLIC_GAME_BASE_URL}/leaderboard`;
  // #3103: `display:inline-block;padding:4px 0` engorda a área de toque do CTA
  // (era só o texto do link, sem padding — alvo de toque apertado em mobile).
  const linkStyle = `color:${TEAL};text-decoration:underline;font-weight:bold;display:inline-block;padding:4px 0;`;
  return `      <tr><td align="left" style="padding:8px 0 0 0;">
        <p style="${paragraphStyle}">Veja o ranking de quem mais acerta: <a href="${url}" target="_blank" rel="noopener noreferrer" style="${linkStyle}">ranking</a></p>
      </td></tr>`;
}

/**
 * Pure (#3524; SEM caller em produção desde #3578): link PERSISTENTE pro
 * arquivo jogável do "É IA?" standalone no rodapé do painel — a metade
 * "email → site" da ponte cross-canal do EPIC #3514 (#3519 arquivo + #3518
 * CTA de assinatura já cobrem a metade "site → email"). Mesmo padrão de
 * `renderLeaderboardLinkRow` (#1970) — estático, sem fetch, sem depender de
 * `eia.edition` (o arquivo lista TODAS as edições fechadas, não uma
 * específica). `buildJogarArchiveUrl` carrega o UTM do funil
 * (`utm_source=newsletter`) — mede quantos visitantes do arquivo vieram da
 * newsletter vs. share (#3517: `utm_source=share`) vs. embed (#3521:
 * `utm_source=embed`), item de aceite #3524 ("funil distingue origem").
 * `renderEIA` (única caller de produção) deixou de invocar esta função no
 * #3578 — a diária vota só no par do dia, sem arquivo. Mantida exportada e
 * testada (test/eia-cross-canal-3524.test.ts) por não ser exclusiva de
 * produto; pode voltar a ter caller se a diária reintroduzir o link.
 */
export function renderJogarArchiveLinkRow(paragraphStyle: string): string {
  const url = buildJogarArchiveUrl();
  const linkStyle = `color:${TEAL};text-decoration:underline;font-weight:bold;display:inline-block;padding:4px 0;`;
  return `      <tr><td align="left" style="padding:8px 0 0 0;">
        <p style="${paragraphStyle}">Quer mais? Jogue os pares anteriores: <a href="${url}" target="_blank" rel="noopener noreferrer" style="${linkStyle}">arquivo do É IA?</a></p>
      </td></tr>`;
}

/**
 * Item de lista (Use melhor / Lançamentos / Radar) no padrão DS: título Georgia
 * LAYOUT.radarSize (22px — DESVIO deliberado do JSON calibrado da issue
 * #5176, que media 20px; ver o comentário do campo em design-tokens.ts)
 * com underline teal + descrição sans ink. Itens
 * separados por spacer LAYOUT.spacer (12px, exceto o primeiro). Retorna um
 * `<tr>` com o item; HTML interno do bloco.
 *
 * #5176 (260813): título agora carrega um `<h3>` estrutural (issue: 0
 * headings no HTML entregue). Dois ajustes exigidos pelo heading:
 *   1. `<a><h3>` (`<a>` por FORA), mesmo truque de `renderHeadlineInner` —
 *      dribla o `h1..h4 a { ...!important }` que o tema do Beehiiv injeta.
 *   2. O sublinhado migrou de `border-bottom` (num `<a>` INLINE) pra
 *      `text-decoration` + `display:inline-block`: um `<h3>` de BLOCO
 *      dentro de um `<a>` inline particiona a caixa em 3 fragmentos (antes/
 *      durante/depois do bloco) e o `border-bottom` — que traça só o
 *      último fragmento — some. `text-decoration:underline` não depende da
 *      geometria da caixa, então sobrevive à mudança de display.
 */
export function renderSectionItem(item: SectionItem, first: boolean): string {
  const h3 = `<h3 style="margin:0;padding:0;font-family:${FONT_HEADING};font-size:${LAYOUT.radarSize}px;line-height:1.16;font-weight:normal;color:inherit;">${esc(item.title)}</h3>`;
  const titleHtml = item.url
    ? `<a href="${esc(item.url)}" style="display:inline-block;color:${TEXT_COLOR};text-decoration:underline;text-decoration-color:${TEAL};text-decoration-thickness:1px;text-underline-offset:3px;" target="_blank" rel="noopener noreferrer nofollow">${h3}</a>`
    : `<span style="color:${TEXT_COLOR};">${h3}</span>`;
  const spacer = first ? "" : `<div style="height:${LAYOUT.spacer}px;line-height:${LAYOUT.spacer}px;font-size:0;">&nbsp;</div>`;
  const desc = item.description
    ? `\n      ${bodyP("7px 0 0", esc(item.description))}`
    : "";
  return `<tr><td style="padding:${LAYOUT.radarPad}px 0 0;">
      ${spacer}${titleHtml}${desc}
    </td></tr>`;
}

export function renderSection(section: Section): string {
  if (section.items.length === 0) return "";

  const itemsHtml = section.items
    .map((item, i) => renderSectionItem(item, i === 0))
    .join("\n    ");

  // #1070 + #1328: singular quando só tem 1 item. stripKickerEmoji remove o emoji
  // (DS usa ponto ●, não emoji).
  const displayName = displaySectionName(section.name, section.items.length);

  return `<!-- ${section.name} -->
<tr><td class="pad" style="padding:${PAD_SECTION};">
  ${renderKicker(displayName)}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
    ${itemsHtml}
  </table>
</td></tr>`;
}

/**
 * Converte markdown inline simples (links `[text](url)`, bold `**text**`)
 * em HTML. Cobre o que aparece em SORTEIO/PARA ENCERRAR. Não é parser
 * markdown completo — só o subset necessário pros 2 blocos.
 */
// #2008/#2018: applyWordJoiner importado de ./word-joiner.ts (shared helper).
// Ver scripts/lib/word-joiner.ts para documentação completa e GUARDED_DOMAINS.

// #6084/#6087: bold + itálico aplicados por SEGMENTO DE TEXTO, nunca no HTML
// já montado com os links embutidos. Aplicar sobre a string inteira DEPOIS de
// já ter o HTML do link deixava um `*`/`**` literal dentro de uma URL (ex:
// wildcard de Wayback Machine) colidir com o `*`/`**` de ênfase de fora do
// link e corromper o atributo href (achado do review da PR #6087). Por
// segmento de texto puro, antes do label do link virar HTML, essa colisão
// nunca ocorre. Reusa processInlineItalics — mesmo regex/estilo inline
// (`font-style:italic` explícito, compatibilidade Outlook) usado no corpo
// dos destaques, inclusive suporte a `_texto_` além de `*texto*`.
function applyEmphasis(text: string): string {
  const bolded = text.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  return processInlineItalics(bolded);
}

/**
 * #6087 CI fix: `**[texto](url)**`/`*[texto](url)*` (ênfase envolvendo um
 * link INTEIRO) é caso de produção real e coberto por teste desde antes desta
 * issue (`test/build-link-ctr.test.ts` — bold em volta de link vira
 * `<b><a>...</a></b>`, o `extractLinks` do CTR depende dessa forma). Aplicar
 * `applyEmphasis` por SEGMENTO (acima) resolve a colisão href×`*` do #6087,
 * mas por si só QUEBRA esse caso: os marcadores ficam um em cada segmento
 * (antes e depois do link), nunca formando um par `**...**`/`*...*` dentro do
 * MESMO segmento, e sobram literais.
 *
 * Este helper detecta o marcador colado nos dois lados do link (bold `**`
 * tem precedência sobre itálico `*`/`_` de caractere único) e devolve quantos
 * caracteres consumir de cada lado — quem chama corta esses caracteres ANTES
 * de montar o segmento de texto (pra não sobrarem como `*`/`_` soltos) e
 * envolve o HTML do link no wrapper correspondente.
 */
function detectLinkEmphasisWrap(
  input: string,
  start: number,
  end: number,
): { wrap: "bold" | "italic" | null; markerLen: number } {
  if (input.slice(start - 2, start) === "**" && input.slice(end, end + 2) === "**") {
    return { wrap: "bold", markerLen: 2 };
  }
  const preChar = input[start - 1];
  const postChar = input[end];
  if (preChar && postChar === preChar && (preChar === "*" || preChar === "_")) {
    return { wrap: "italic", markerLen: 1 };
  }
  return { wrap: null, markerLen: 0 };
}

export function mdInlineToHtml(s: string): string {
  // #1117: normalizar backslash escapes ASCII antes de qualquer parsing.
  const input = unescapeMd(s);
  // #2001 follow-up: usa findMarkdownLinks (paren-balanced) em vez de regex
  // ingênua `[^)]+` — URLs com `)` (ex: Wikipedia GPT-4_(language_model))
  // não são truncadas. Label extraído entre `[` e `](`; garantido sem `]`
  // pelo regex interno (`[^\]]+`).
  const links = findMarkdownLinks(input);
  const parts: string[] = [];
  let lastIdx = 0;
  for (const { url, start, end } of links) {
    // URL vazia `[texto]()` — preserva texto bruto, igual ao guard de processInlineLinks.
    if (!url) continue;
    const labelEnd = input.indexOf("]", start + 1);
    const label = input.slice(start + 1, labelEnd);
    const { wrap, markerLen } = detectLinkEmphasisWrap(input, start, end);
    // #2008: word-joiner aplicado nos segmentos de TEXTO (não no href da URL
    // nem no label do link — label já tem href explícito, sem risco de linkify).
    // #2532/#2533 review: wordmark também só nos segmentos de TEXTO (não no
    // label nem no href) — simétrico com processInlineLinks. Aplicado ANTES do
    // passo de ênfase (bold/itálico), então um `**`/`*` em volta da marca vira
    // `**{wordmark}**` → `<b>{wordmark}</b>`. Quando o link inteiro é
    // envolvido por ênfase (`wrap` acima), os `markerLen` caracteres colados
    // ao `[` já saem fora deste slice — processados como wrapper do link, não
    // como texto solto.
    const preEnd = wrap ? start - markerLen : start;
    parts.push(applyEmphasis(applyBrandWordmark(applyWordJoiner(input.slice(lastIdx, preEnd)))));
    // #3102: reusa inlineLinkHtml (mesmo tratamento de `processInlineLinks`/
    // `renderBodyInline` — underline teal via text-decoration-color). Antes,
    // mdInlineToHtml tinha seu PRÓPRIO estilo de link (border-bottom teal), que
    // degrada de forma diferente no Outlook (mantém a linha teal) vs o resto do
    // e-mail (degrada pra sublinhado cor-do-texto) — 2 tratamentos sem motivo
    // funcional no mesmo email.
    let linkHtml = inlineLinkHtml(label, url);
    if (wrap === "bold") linkHtml = `<b>${linkHtml}</b>`;
    else if (wrap === "italic") linkHtml = `<em style="font-style:italic;">${linkHtml}</em>`;
    parts.push(linkHtml);
    lastIdx = wrap ? end + markerLen : end;
  }
  parts.push(applyEmphasis(applyBrandWordmark(applyWordJoiner(input.slice(lastIdx)))));
  return parts.join("");
}

/**
 * #1279: renderiza o reveal "Na última edição, ..." como callout box bordered
 * (1px solid #1a1a1a, border-radius 10px) — formato histórico usado em todas
 * edições publicadas no Beehiiv. Posicionado entre SORTEIO e PARA ENCERRAR.
 * Filtra: pega só parágrafo que começa com "Na última edição".
 */
export function renderErroIntencionalReveal(text: string): string {
  const reveal = pickErroIntencionalReveal(text);
  if (!reveal) {
    // #3809: pickErroIntencionalReveal só reconhece 2 caminhos (prefixo
    // literal "Na última edição" ou fallback por palavra-gancho temporal).
    // Quando NENHUM dos dois bate mas o bloco ERRO INTENCIONAL tem conteúdo
    // real (não vazio, não placeholder `{PREENCHER...}`), o reveal é
    // conteúdo obrigatório (mecânica de sorteio, #1073) que está sendo
    // descartado silenciosamente — diferente do caminho de fallback (que já
    // avisa via console.error), este caminho de falha TOTAL não avisava
    // ninguém, e uma edição podia ser publicada sem o reveal do erro
    // anterior sem que ninguém percebesse até um leitor reclamar.
    const isEmptyOrPlaceholder = !text.trim() || /\{PREENCHER/i.test(text);
    if (!isEmptyOrPlaceholder) {
      console.error(
        `[render-newsletter-html] #3809: bloco ERRO INTENCIONAL tem conteúdo mas ` +
          `nenhum parágrafo foi reconhecido como reveal (nem prefixo "Na última ` +
          `edição", nem palavra-gancho temporal) — box de reveal NÃO será renderizado. ` +
          `Texto: "${text.trim().slice(0, 80)}…"`,
      );
    }
    return "";
  }
  // DS: box "contorno" (papel + borda bege) logo abaixo dos parágrafos do
  // Sorteio — diferencia o reveal (informativo) dos painéis preenchidos.
  // Top padding pequeno (14px) pra encostar na seção acima, sem kicker próprio.
  return `<!-- ERRO INTENCIONAL — reveal -->
<tr><td class="pad" style="padding:14px ${LAYOUT.sidePad}px 0;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;border-spacing:0"><tr>
    <td style="background:${PAPER};border:1px solid ${RULE};border-radius:12px;padding:${PAD_BOX_OUTLINE};">
      ${bodyP("0", mdInlineToHtml(reveal))}
    </td>
  </tr></table>
</td></tr>`;
}

/**
 * Pure (#1076, #2080): bloco SORTEIO no padrão DS.
 *
 * #2080: kicker "🎁 SORTEIO" (●+régua) FORA do box (padrão de seção), corpo
 * DENTRO de um box "painel" do DS (fundo SURFACE bege #EBE5D0, sem borda,
 * border-radius 12px, padding 24px 28px) — análogo ao box do É IA?. Segue o
 * mesmo markup de painel usado em renderEIA e no CTA de renderEncerrar.
 *
 * O reveal "Na última edição…" vai num box contorno separado
 * (renderErroIntencionalReveal), que renderiza logo abaixo.
 */
export function renderSorteio(text: string): string {
  const paragraphs = text.split(/\n\n+/).filter((p) => p.trim());
  const innerHtml = paragraphs.map((p, i) =>
    bodyP(`${i === 0 ? "0" : "12px"} 0 0`, mdInlineToHtml(p.trim()))
  ).join("\n      ");
  return `<!-- Sorteio -->
<tr><td class="pad" style="padding:${PAD_SECTION};">
  ${renderKicker("Sorteio")}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:${BOX_MARGIN_TOP}px;border-collapse:separate;border-spacing:0"><tr>
    <td style="background:${SURFACE};border-radius:12px;padding:${PAD_BOX_OUTLINE};">
      ${innerHtml}
    </td>
  </tr></table>
</td></tr>`;
}

/**
 * #4486, revisado em #4570: bloco fixo, encaminhável por WhatsApp, presente
 * em TODA edição — posicionado ENTRE D1 e D2 (mudança pedida pelo editor na
 * revisão da edição 260804, instrução literal: "deixe o box de whatsapp
 * permanente entre d1 e d2 até que eu peça para mudar" — antes ficava ANTES
 * de "Para encerrar"; a posição nova é travada pelo teste
 * `test/whatsapp-share-4486.test.ts`).
 *
 * Texto 100% DERIVADO do D1 do dia, determinístico (TS puro, sem LLM/gate).
 * #4570 reduziu o conteúdo ao mínimo pedido pelo editor ("nenhum texto além
 * da URL da edição") — só manchete do D1 + URL da edição, sem emoji, sem
 * frase explicativa, sem CTA de assinatura separado. Isso troca a função do
 * bloco: ele deixou de ser um convite de assinatura direto (o item do #4487
 * "convite de assinatura visível sem depender do rodapé" não é mais coberto
 * por ESTE bloco especificamente — a página pública da edição no Beehiiv tem
 * seu próprio formulário de assinatura, então o convite sobrevive indireto,
 * a 1 clique).
 */
export function buildWhatsappShareBlock(d1Title: string, editionUrl: string): string {
  return [d1Title, editionUrl].join("\n\n");
}

/**
 * #4570: URL da EDIÇÃO (não mais a home) com UTM anexado — mesmo algoritmo
 * `seoSlug(title)` usado pelo playbook de publicação pra setar o slug SEO do
 * post (`docs/archive/beehiiv-playbook.md` §4a-bis) e por
 * `scripts/resolve-edition-url.ts` pra `{edition_url}` do social — reusa
 * `deriveEditionUrl`/`appendUtmToEditionUrl` (`scripts/lib/edition-url.ts`,
 * #2454/#4295) em vez de duplicar a construção de URL. `edition` (AAMMDD)
 * vira `utm_campaign` — decisão do coordenador (#4570): a UTM fica, mesmo com
 * o pedido de "nenhum texto além da URL" — ela preserva a atribuição de
 * assinante novo ao encaminhamento (o motivo original do bloco existir,
 * #4486), o ruído visual é custo secundário aceito.
 *
 * Depende DURAMENTE do slug real do post bater com `seoSlug(d1Title)` — a
 * Beehiiv não permite setar `web_settings.slug` via API em plano não-Enterprise
 * (#3449) e a auto-derivação mangla acentos PT-BR (#1989). O guard de slug
 * da Beehiiv (`check-whatsapp-slug-guard.ts`, #4570) saiu no #11775: desde o
 * #11225 a edição sai pelo Kit, cuja URL vem do mesmo `seoSlug` do D1.
 */
export function buildWhatsappEditionUrl(edition: string, d1Title: string): string {
  const base = deriveEditionUrl(d1Title);
  return appendUtmToEditionUrl(base, {
    source: WHATSAPP_SHARE_UTM.source,
    medium: WHATSAPP_SHARE_UTM.medium,
    campaign: edition,
  });
}

/**
 * Link `wa.me/?text=` com o bloco pré-preenchido (URL-encoded) — abre o
 * WhatsApp já com o texto pronto, tirando o atrito de copiar/colar (pedido
 * explícito da issue #4486). `block` tem que ser TEXTO PURO (sem markdown/
 * HTML) — é literalmente o que o WhatsApp cola na caixa de mensagem.
 */
export function buildWhatsappShareLink(block: string): string {
  return `https://wa.me/?text=${encodeURIComponent(block)}`;
}

/**
 * Renderiza o bloco encaminhável por WhatsApp em HTML — SÓ o botão de
 * compartilhamento, sem container de caixa própria (conteúdo direto, mesmo
 * padrão "inner" de `renderAprofundeInner`/`renderHubLinkInner`).
 *
 * **#5152 (260813): deixou de ser um box (fundo bege/borda/padding
 * `24px 28px`) e deixou de ser uma seção de nível newsletter** — pedido
 * explícito do editor. O HTML retornado aqui não tem mais `<tr><td
 * class="pad">` própria; é conteúdo INNER, montado por `renderDestaque`
 * dentro da seção do D1 (ver `content.boxDivulgacao*`/`renderDestaque` — o
 * caller decide ONDE encaixar, este renderer só produz o miolo). Histórico
 * de posição: pé do e-mail (#4486) → entre D1 e D2, como box próprio
 * (#4570) → dentro do D1, sem box (#5152).
 *
 * **#5222 (260814): removidos o kicker "Compartilhe" e a manchete do D1 em
 * `<strong>`** — pedido explícito do editor. Como o bloco vive DENTRO da
 * seção do D1 desde #5152, kicker + manchete repetiam o título que o leitor
 * acabou de ler logo acima; o único elemento com informação nova é o botão.
 * A manchete continua existindo — só não é mais renderizada como linha
 * própria — ela segue embutida no texto que vai pro `wa.me/?text=` (`block`,
 * via `buildWhatsappShareBlock`), que é o que de fato importa: quando o
 * leitor encaminha, o texto completo (manchete + URL com UTM) vai junto.
 * Some a linha visível, não o link encaminhado.
 *
 * Botão segue o MESMO padrão pill dos demais CTAs do template (fundo
 * `${COLORS.paper}`, borda `${RULE}`, texto `${TEXT_COLOR}`,
 * `border-radius:999px`), centralizado.
 *
 * `""` quando não há D1 (edição sem destaques — nunca deveria acontecer dado
 * o invariante de 2-3 destaques, `scripts/extract-destaques.ts`, mas
 * defensivo — mesmo padrão graceful dos demais blocos opcionais deste
 * renderer, ex: `content.sorteio?.trim()`). #4512: loga `console.error` neste
 * caso (mesmo padrão de `renderErroIntencionalReveal`/#3809, que existe
 * porque um "nunca deveria acontecer" que falha 100% silencioso publicou uma
 * edição sem o reveal sem que ninguém percebesse até um leitor reclamar).
 */
export function renderWhatsappShare(destaques: RenderDestaque[], edition: string): string {
  const d1 = destaques[0];
  if (!d1) {
    emitRenderWarning({ event: "whatsapp_share_no_d1", edition });
    return "";
  }

  const editionUrl = buildWhatsappEditionUrl(edition, d1.title);
  const block = buildWhatsappShareBlock(d1.title, editionUrl);
  const shareLink = buildWhatsappShareLink(block);

  // Mesmo pill dos demais CTAs (CTA_BUTTON_STYLE, #6506 — era literal local).
  return `<!-- Compartilhe no WhatsApp -->
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:${BOX_MARGIN_TOP}px;border-collapse:separate;border-spacing:0"><tr><td>
    <div style="text-align:center;">
      <a href="${esc(shareLink)}" style="${CTA_BUTTON_STYLE}" target="_blank" rel="noopener noreferrer">Compartilhar no WhatsApp</a>
    </div>
  </td></tr></table>`;
}

/**
 * Texto pré-preenchido do bloco "Convide um amigo a assinar" (#5794, pedido
 * de leitor via WhatsApp) — 100% DERIVADO/determinístico (TS puro, sem LLM/
 * gate), mesmo padrão de `buildWhatsappShareBlock`. DIFERENTE em propósito:
 * `renderWhatsappShare`/`buildWhatsappShareBlock` compartilham a NOTÍCIA (D1)
 * de uma edição específica; este bloco convida a ASSINAR — não referencia
 * nenhum destaque, é o mesmo texto todo dia.
 */
export function buildConviteAmigoBlock(homeUrl: string): string {
  return `Eu leio a diar.ia.br — resumo diário de IA em português, grátis. Assina aqui: ${homeUrl}`;
}

/**
 * URL da HOME (`https://diar.ia.br/`, não a edição) com o triplo UTM fixo de
 * `CONVITE_AMIGO_UTM` — `campaign` não varia por edição (o link/texto é o
 * mesmo todo dia), ao contrário de `buildWhatsappEditionUrl`.
 */
export function buildConviteAmigoUrl(): string {
  return appendUtmToEditionUrl(`${BEEHIIV_BASE_URL}/`, {
    source: CONVITE_AMIGO_UTM.source,
    medium: CONVITE_AMIGO_UTM.medium,
    campaign: CONVITE_AMIGO_UTM.campaign,
  });
}

/**
 * Link `wa.me/?text=` pronto pro botão "Convide um amigo a assinar" — reusa
 * `buildWhatsappShareLink` (mesmo helper do bloco de compartilhar notícia,
 * #5794).
 */
export function buildConviteAmigoShareLink(): string {
  return buildWhatsappShareLink(buildConviteAmigoBlock(buildConviteAmigoUrl()));
}

/** Filename histórico do snippet do bloco "Convide um amigo" — usado como
 * fallback quando `platform.config.json` → `boxes_fixos.convite_amigo` não
 * declara um valor (#5999 item 3, "sair do hardcode"). */
const DEFAULT_CONVITE_AMIGO_FILENAME = "convite-amigo-whatsapp.md";

/**
 * #5999 (item 3): nome do arquivo de `data/snippets/` do bloco fixo "Convide
 * um amigo", configurável via `platform.config.json` → `boxes_fixos.
 * convite_amigo` — antes hardcoded direto em `renderConviteAmigo`. Também é a
 * chave que `archiveBox`/`saveBoxSlots` (`scripts/studio-ui/studio-boxes.ts`)
 * passam a reconhecer como "caixa em uso" (item 4). Fail-soft total: config
 * ausente, chave ausente, JSON corrompido, ou valor não-string/vazio → cai no
 * filename histórico (`DEFAULT_CONVITE_AMIGO_FILENAME`) — nunca lança, nunca
 * quebra o render por causa de config malformada (mesmo padrão de
 * `resolveBeehiivConfig`, `scripts/lib/beehiiv-config.ts`).
 */
export function resolveConviteAmigoFilename(rootDir?: string): string {
  const root = rootDir ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const configPath = resolve(root, "platform.config.json");
  try {
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
      boxes_fixos?: { convite_amigo?: unknown };
    };
    const filename = cfg.boxes_fixos?.convite_amigo;
    if (typeof filename === "string" && filename.trim()) return filename.trim();
  } catch {
    // fail-soft — config ausente/corrompida cai no default abaixo.
  }
  return DEFAULT_CONVITE_AMIGO_FILENAME;
}

/**
 * #5999: remove o wrapper `<tr><td class="pad" ...>...</td></tr>` que
 * envolve todo box renderizado por `renderIntroCallout`/`renderMidCallout`
 * (via `renderBoxDivulgacao`), devolvendo só a `<table>` interna (+ o
 * comentário HTML que a precede). Necessário quando um box precisa entrar
 * como CONTEÚDO INTERNO de outra seção já aberta (`renderEncerrar`) — um
 * `<tr>` dentro de um `<td>` já aberto por outra seção é HTML inválido, e é
 * essa invalidade estrutural que causava a herança visual errada do
 * "Convide um amigo" (renderizava como `<tr>` IRMÃO da seção anterior, sem
 * nenhum wrapper de seção próprio).
 *
 * Detecção estrutural, não por conteúdo específico — funciona pra qualquer
 * box, independente de qual sub-formato (`renderIntroCallout` single/multi-
 * parágrafo, com CTA pill, ou `renderMidCallout` com imagem) o dispatcher
 * escolheu, porque todos terminam a string exatamente em `</td></tr>`. A
 * âncora `$` garante que o ÚLTIMO `</td></tr>` da string (sempre o do
 * wrapper OUTERMOST, por aninhamento HTML válido — o fechamento externo é
 * fisicamente o último da string) é o que casa, não um fechamento de tabela
 * aninhada no meio do conteúdo. Fail-soft: se o padrão não casar (formato
 * inesperado), devolve o HTML original sem alterar — nunca produz markup
 * pior que o de entrada.
 */
function stripBoxRowWrapper(html: string): string {
  const m = html.match(/^([\s\S]*?)<tr>\s*<td[^>]*>([\s\S]*)<\/td>\s*<\/tr>\s*$/);
  if (!m) return html;
  const [, prefix, inner] = m;
  return `${prefix}${inner}`;
}

/**
 * Renderiza o bloco fixo "Convide um amigo" (#5794, pedido de leitor;
 * revisado 260821 — virou snippet de verdade em vez de copy hardcoded,
 * pedido do editor: "no mesmo padrão dos outros snippets, mas sem título").
 * Lê `data/snippets/{resolveConviteAmigoFilename()}` (frase + link
 * `wa.me/?text=` num parágrafo CTA-only) e renderiza via `renderBoxDivulgacao`
 * — mesmo dispatcher de formato usado pelos boxes de slot 1/2/3 (o parágrafo
 * CTA-only aciona automaticamente o formato "carrinho/CTA pill", igual aos
 * demais snippets com botão). **Sem kicker "Divulgação"** — diferente dos
 * slots 1/2/3, que sempre emitem o kicker incondicionalmente, este bloco
 * nunca chama `renderDivulgacaoSeparator` (decisão explícita do editor).
 * Fixo — não depende de destaques, sempre renderiza quando o snippet existe.
 * Fail-soft: snippet ausente (clone fresco/sessão cloud sem `data/`, ou o
 * arquivo apagado/renomeado por engano no painel Caixas do Studio) → retorna
 * string vazia, não lança (mesma convenção de `readSnippetFile`) — mas emite
 * `convite_amigo_snippet_missing` (achado do review do PR #5817: este bloco é
 * "sempre presente", mesma categoria de `renderWhatsappShare`/
 * `whatsapp_share_no_d1` logo acima, que já loga quando não consegue
 * renderizar; sem o warning, o bloco podia sumir de TODA edição sem nenhum
 * sinal até um leitor notar).
 *
 * #5882: "sem título" lê o campo declarado `titulo:` do header (via
 * `readSnippetFileRaw` + `readBoxTituloFlag` — o header já vem removido do
 * `box` acima, lido separadamente aqui) em vez de hardcoded — mesmo
 * mecanismo do caminho de slot (`renderHTML`, `readBoxDivulgacaoNoTituloForSlot`).
 * Default `true` quando o campo está ausente (preserva o comportamento
 * histórico deste bloco especificamente — a decisão "sem título" já estava
 * registrada em prosa no header antes deste campo existir, #5817) — só um
 * `titulo: true` EXPLÍCITO reverte pra título serif.
 *
 * #5999 (item 1): `naked` (default `false`) controla o wrapper de linha —
 * `false` devolve o HTML STANDALONE de sempre (`<tr><td>...</td></tr>`,
 * usado no fallback sem bloco "Para encerrar"); `true` devolve só a `<table>`
 * interna (via `stripBoxRowWrapper`), pra `renderEncerrar` injetar como
 * conteúdo do PRÓPRIO `<td>` da seção "Para encerrar" — a posição nova, que
 * herda o kicker "Para encerrar" em vez de boiar sem dono visual entre
 * SORTEIO e a seção seguinte.
 */
export function renderConviteAmigo(rootDir?: string, edition?: string, naked = false): string {
  const filename = resolveConviteAmigoFilename(rootDir);
  const box = readSnippetFile(filename, rootDir);
  if (!box) {
    if (edition) emitRenderWarning({ event: "convite_amigo_snippet_missing", edition });
    return "";
  }
  const raw = readSnippetFileRaw(filename, rootDir);
  const tituloFlag = raw ? readBoxTituloFlag(raw) : null;
  const plainFirstParagraph = tituloFlag !== true;
  const html = `<!-- Convide um amigo -->
  ${renderBoxDivulgacao(box, null, false, false, false, null, plainFirstParagraph)}`;
  return naked ? stripBoxRowWrapper(html) : html;
}

/**
 * Pure (#1076): renderiza o bloco 🙋🏼‍♀️ PARA ENCERRAR. Lista `- item` no MD
 * vira `<ul><li>...`; resto vira parágrafos.
 *
 * #5999 (item 1): `conviteAmigoHtml` (opcional) — HTML NAKED (sem wrapper de
 * linha, ver `renderConviteAmigo(..., naked=true)`/`stripBoxRowWrapper`) do
 * bloco "Convide um amigo", injetado logo DEPOIS do kicker "Para encerrar" e
 * ANTES do corpo da seção. Só o call-site (`renderHTML`) decide se este
 * parâmetro é passado — `renderEncerrar` só sabe posicionar, não decide
 * quando a caixa deve entrar aqui vs. cair no fallback standalone (edição sem
 * bloco "Para encerrar" nunca chama esta função, então a caixa nunca teria
 * onde entrar — ver o guard em `renderHTML`).
 */
export function renderEncerrar(text: string, conviteAmigoHtml: string | null = null): string {
  const lines = withRodapeLinkUtm(text).split("\n"); // #16329
  type Block = { type: "p" | "ul"; content: string[] };
  const blocks: Block[] = [];
  let current: Block | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (current) {
        blocks.push(current);
        current = null;
      }
      continue;
    }
    const isLi = /^[-*]\s+/.test(line);
    if (isLi) {
      if (current?.type !== "ul") {
        if (current) blocks.push(current);
        current = { type: "ul", content: [] };
      }
      current.content.push(line.replace(/^[-*]\s+/, ""));
    } else {
      if (current?.type !== "p") {
        if (current) blocks.push(current);
        current = { type: "p", content: [] };
      }
      current.content.push(line);
    }
  }
  if (current) blocks.push(current);

  // #1148: último parágrafo (CTA de convite social) vai numa caixa estilo
  // É IA? — fundo #FAFAFA, padding 32px/24px, border-radius 8px. Heurística:
  // separar último item dos blocos se for um `<p>` que É o convite social
  // fixo (`SOCIAL_INVITE`, #4413) OU que começa com a redação legada "Agora
  // que chegou" (edições já stitchadas antes deste PR mergear, ou overrides
  // de teste que ainda usam o texto antigo) — render o resto inline e o
  // último envelopado em box. #10781: a igualdade exata com a constante
  // ATUAL perdia a caixa em toda edição costurada com uma versão anterior
  // dela (ex.: antes do YouTube entrar, #10761) — `isSocialInviteParagraph`
  // casa pelo prefixo estável.
  const lastBlock = blocks[blocks.length - 1];
  const lastBlockText = lastBlock?.content.join(" ").trim() ?? "";
  const isAgoraCta =
    lastBlock?.type === "p" &&
    isSocialInviteParagraph(lastBlockText);
  const mainBlocks = isAgoraCta ? blocks.slice(0, -1) : blocks;
  const ctaBlock = isAgoraCta ? lastBlock : null;

  // DS: lista `- [label](url)` vira PILLS (borda bege, radius 999px).
  // Parágrafos = sans ink com links underline teal.
  // #2138: font-size 12→16px (CTA no tamanho do corpo, alinhado c/ #2079).
  // #2139: centralizado via align="center" + margin:0 auto (Outlook word-renderer
  // ignora align= em <table> — ambos os atributos garantem centralização cross-client).
  // #2160: padding reduzido 18→14px pra caber 3 pills sem overflow em iPhone SE (320px).
  // Layout: pills ficam dentro de um único <td> como inline-block — o navegador/cliente
  // faz wrap natural quando a linha encher. Não usamos nowrap, não forçamos uma linha só.
  const pillStyle = `display:inline-block;border:1px solid ${RULE};border-radius:999px;padding:10px 14px;margin:0 6px 8px 0;font-family:${FONT_LABEL};font-size:16px;font-weight:bold;color:${TEXT_COLOR};text-decoration:none;`;

  // #4968: cada `ul` carrega o PRÓPRIO rótulo — o parágrafo curto
  // imediatamente anterior a ele, terminado em `:`, vira o label DAQUELA
  // lista (consumido, não renderizado como corpo). Sem parágrafo-label
  // anterior (ou o anterior não termina em `:`), cai no fallback histórico
  // "Acesse nossas curadorias:" — preserva compatibilidade com edições já
  // stitchadas e overrides de teste que ainda não têm o parágrafo-label.
  // Suporta N listas rotuladas na mesma seção (antes só reconhecia 1 bloco
  // de lista, sempre com o mesmo rótulo hardcoded).
  const DEFAULT_CURADORIA_LABEL = "Acesse nossas curadorias:";
  const ulLabels = new Map<number, string>();
  const consumedLabelIdx = new Set<number>();
  mainBlocks.forEach((b, idx) => {
    if (b.type !== "ul") return;
    const prev = mainBlocks[idx - 1];
    const prevText = prev?.type === "p" ? prev.content.join(" ").trim() : "";
    if (prev?.type === "p" && prevText.endsWith(":")) {
      ulLabels.set(idx, prevText);
      consumedLabelIdx.add(idx - 1);
    } else {
      ulLabels.set(idx, DEFAULT_CURADORIA_LABEL);
    }
  });

  const renderBlock = (b: { type: "p" | "ul"; content: string[] }, idx: number) => {
    if (b.type === "ul") {
      const pills = b.content.map((c) => {
        const m = c.match(/^\[([^\]]+)\]\((.+)\)$/);
        // Link puro → pill clicável. Senão, mdInlineToHtml (links/bold inline)
        // pra NUNCA vazar markdown cru (invariante "output sem markdown").
        return m
          ? `<a href="${esc(m[2].trim())}" style="${pillStyle}">${esc(m[1])}</a>`
          : `<span style="${pillStyle}">${mdInlineToHtml(c)}</span>`;
      }).join("");
      // Pills numa única <td> permitem wrap natural — não forçamos nowrap.
      return `<p style="margin:22px 0 8px;font-family:${FONT_LABEL};font-size:12px;font-weight:bold;letter-spacing:${LS_LABEL};text-transform:uppercase;color:${TEXT_COLOR};">${breakBrandDomainAutolink(esc(ulLabels.get(idx)!))}</p>
  <table role="presentation" align="center" cellpadding="0" cellspacing="0" style="margin:0 auto;"><tr><td>${pills}</td></tr></table>`;
    }
    return bodyP("22px 0 0", mdInlineToHtml(b.content.join(" ")));
  };

  const html = mainBlocks
    .map((b, idx) => (consumedLabelIdx.has(idx) ? null : renderBlock(b, idx)))
    .filter((s): s is string => s !== null)
    .join("\n  ");

  // CTA final (convite social, `SOCIAL_INVITE`) = box "painel" do DS.
  // #11483: no formato novo ("Siga a diar.ia.br:" + links), os links viram
  // ícones; texto corrido legado (edições costuradas até a 261029) sai como
  // sempre saiu.
  const ctaText = ctaBlock?.content.join(" ") ?? "";
  const ctaIcons = ctaBlock ? parseSocialInviteIcons(ctaText) : null;
  const ctaInner = ctaIcons
    ? `${bodyP("0", mdInlineToHtml(ctaIcons.lead))}
      ${renderSocialInviteIconsHtml(ctaIcons.links, { textColor: TEXT_COLOR, fontFamily: FONT_BODY })}`
    : bodyP("0", mdInlineToHtml(ctaText));
  const ctaBox = ctaBlock
    ? `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:${BOX_MARGIN_TOP}px;border-collapse:separate;border-spacing:0"><tr>
    <td style="background:${SURFACE};border-radius:12px;padding:${PAD_BOX_OUTLINE};${ctaIcons ? "text-align:center;" : ""}">
      ${ctaInner}
    </td>
  </tr></table>`
    : "";

  // #5999 (item 1): bloco "Convide um amigo" (naked, sem wrapper de linha
  // próprio — ver `renderConviteAmigo(..., naked=true)`) entra logo depois do
  // kicker, ANTES do corpo — envolto num `<table style="margin-top:...">`
  // vazio pra carregar o respiro visual (mesma convenção usada por `ctaBox`
  // acima e por todo box de divulgação no arquivo), já que a caixa NUA perdeu
  // o `padding-top:8px` da linha `<tr><td class="pad">` que a envolvia na
  // posição antiga (standalone, entre SORTEIO e "Para encerrar").
  const conviteAmigoBlock = conviteAmigoHtml
    ? `\n  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:${BOX_MARGIN_TOP}px;border-collapse:separate;border-spacing:0"><tr><td>${conviteAmigoHtml}</td></tr></table>`
    : "";

  return `<!-- Para encerrar -->
<tr><td class="pad" style="padding:${LAYOUT.sectionTop}px ${LAYOUT.sidePad}px 8px;">
  ${renderKicker("Para encerrar")}${conviteAmigoBlock}
  ${html}${ctaBox}
</td></tr>`;
}

/** #4624: uma caixa de divulgação configurada (slot 1/2/3), já com todos os
 *  parâmetros que `renderBoxDivulgacao` precisa. Ver `assignDivulgacaoGaps`. */
export interface DivulgacaoBoxDef {
  slot: 1 | 2 | 3;
  content: string;
  image: string | null;
  bold: boolean;
  categoria: string | null;
  imageExplicit: boolean;
  imagePortrait: boolean;
  imageAlt: string | null;
  /** #5882: `titulo: false` declarado no header do snippet atribuído a este
   * slot — repassado como `plainFirstParagraph` pra `renderBoxDivulgacao`.
   * Substitui `isConviteAmigoBox` (regex de copy, aposentada). */
  noTitulo: boolean;
  /** `titulo: true` explícito no header do snippet — ver `forceTitle` em `renderBoxDivulgacao`. */
  titulo: boolean;
  /** #14550: `<!-- titulo: ... -->` escrito no bloco do box no `.md`. */
  tituloTexto?: string | null;
}

/**
 * #4624: calcula em qual lacuna (índice do destaque logo após o qual a caixa
 * renderiza) cada caixa de divulgação configurada deve cair.
 *
 * Motivação original (#4624): antes dessa correção, o box de divulgação do
 * slot 1 (configurado por padrão em toda edição) empilhava LOGO ABAIXO do
 * CTA do WhatsApp na MESMA lacuna D1/D2, sem respiro editorial — dois CTAs
 * consecutivos, achado na revisão da edição 260805.
 *
 * **#5152 (260813): o bloco WhatsApp saiu daqui.** Ele deixou de ser um
 * elemento de nível newsletter que disputa lacuna entre destaques — agora
 * vive DENTRO do D1 (`renderDestaque`, logo após "Por que isso importa"),
 * fora do inventário de lacunas que esta função aloca. **Decisão explícita
 * do #5152:** a lacuna D1/D2 (índice 0) passa a ficar SEMPRE elegível pra
 * divulgação — não existe mais motivo pra reservá-la, já que nada mais
 * ocupa esse espaço fisicamente. Isso desfaz o efeito em cadeia que existia
 * antes (slot1 sendo empurrado pro D2/D3, slot2 pro pós-último, slot3
 * ficando sem lacuna quase sempre) — as 3 caixas voltam a ocupar sua lacuna
 * de origem sempre que os dados estiverem bem-formados.
 *
 * Lacunas possíveis, em ordem: D1/D2 (índice 0), D2/D3 (índice 1 — só existe
 * com 2+ destaques), pós-último destaque (índice `destaqueCount - 1` —
 * distinto de D2/D3 só com 3+ destaques).
 *
 * Cada caixa tem uma lacuna de origem fixa por slot (slot1→D1/D2, slot2→D2/D3,
 * slot3→pós-último) e só se desloca quando a SUA PRÓPRIA lacuna está ocupada
 * — nunca por conveniência de fila. Isso importa: se só o slot 3 estiver
 * configurado (slot 1/2 ausentes), ele continua na posição pós-último de
 * sempre.
 *
 * Com dados bem-formados (slot 2 só configurado quando há D3, convenção já
 * estabelecida — #2978), as 3 caixas mantêm suas posições originais
 * (slot1@D1/D2, slot2@D2/D3, slot3@pós-D3).
 *
 * Dois casos degenerados, tratados explicitamente (achados de review #4624):
 *  - `destaqueCount < 1` (edição sem D1, nunca deveria acontecer dado o
 *    invariante de 2-3 destaques): NENHUMA lacuna existe (`canonicalGaps`
 *    fica vazio) — toda caixa configurada é dropped e corretamente logada
 *    pelo caller. Sem esse guard, uma caixa podia ser "atribuída" a um índice
 *    que o loop de destaques de `renderHTML` (que itera só até
 *    `destaqueCount`) nunca visita — sumindo do HTML SEM disparar o log de
 *    drop, porque o Map ainda reportava a caixa como "atribuída".
 *  - `destaqueCount === 2` com slot 2 configurado (dado inconsistente — #2978
 *    só injeta o slot 2 quando há D3, mas uma edição de 2 destaques feita a
 *    partir de uma demoção D3→Radar no meio da revisão pode deixar o campo
 *    stale): a lacuna "D2/D3" do slot 2 e a lacuna "pós-último" do slot 3 são
 *    a MESMA posição física quando só há 2 destaques. Tratar os dois como
 *    concorrentes pela mesma posição produziria uma corrida arbitrária
 *    (quem processa primeiro ganha). Em vez disso, `originPosition[2]` só é
 *    válida com `destaqueCount >= 3` — com 2 destaques, o slot 2 é tratado
 *    como estruturalmente inexistente e cai incondicionalmente, nunca
 *    disputando a posição com o slot 3.
 *
 * Pure function — não decide o CONTEÚDO das caixas, só a alocação de lacunas.
 */
export function assignDivulgacaoGaps(
  destaqueCount: number,
  boxes: DivulgacaoBoxDef[],
): ReadonlyMap<number, DivulgacaoBoxDef> {
  const lastIdx = destaqueCount - 1;
  // Lista canônica de lacunas em ordem (índice do destaque logo após o qual a
  // caixa renderiza), deduplicada — em edição de 2 destaques a lacuna "D2/D3"
  // (índice 1) e a lacuna "pós-último" (índice destaqueCount-1=1) são a MESMA
  // posição física. `destaqueCount < 1` (degenerado, ver docstring) não gera
  // NENHUMA lacuna — sem isso, o índice 0 seria "atribuível" mesmo quando o
  // loop de destaques de `renderHTML` nunca itera (0 destaques), deixando uma
  // caixa "atribuída" só no papel, nunca renderizada nem logada como dropped.
  const canonicalGaps: number[] = [];
  if (destaqueCount >= 1) canonicalGaps.push(0);
  if (destaqueCount >= 2) canonicalGaps.push(1);
  if (lastIdx >= 1 && lastIdx !== 1) canonicalGaps.push(lastIdx);

  // Posição de origem (índice em `canonicalGaps`, não índice de destaque) de
  // cada slot — onde a caixa renderizaria SE nada a deslocasse. `2` só é
  // válida com `destaqueCount >= 3`: com exatamente 2 destaques a lacuna
  // "D2/D3" colapsa na mesma posição física da lacuna "pós-último" do slot 3
  // (ver docstring) — tratar o slot 2 como sem posição própria aí evita uma
  // corrida arbitrária entre os dois pela mesma lacuna.
  const originPosition: Record<1 | 2 | 3, number> = {
    1: 0,
    2: destaqueCount >= 3 ? canonicalGaps.indexOf(1) : -1,
    3: canonicalGaps.length - 1,
  };

  // #5152: a lacuna D1/D2 (posição 0) não é mais reservada — o WhatsApp saiu
  // daqui, ver docstring acima. `takenPositions` só cresce à medida que as
  // próprias caixas vão ocupando lacunas, abaixo.
  const takenPositions = new Set<number>();

  const assignment = new Map<number, DivulgacaoBoxDef>();
  // Processa em ordem de prioridade (slot 1 > slot 2 > slot 3) — é essa ordem
  // que faz o deslocamento propagar corretamente em cadeia (slot 1 desloca
  // slot 2, que desloca slot 3), nunca ao contrário.
  const sorted = [...boxes].sort((a, b) => a.slot - b.slot);
  for (const box of sorted) {
    let pos = originPosition[box.slot];
    // `pos === undefined`: defensivo, inalcançável para `slot` tipado 1|2|3.
    // `pos < 0`: caminho REAL e alcançável (slot 2 com destaqueCount < 3, ou
    // slot 3 quando `canonicalGaps` está vazio) — não é dead code.
    if (pos === undefined || pos < 0) continue;
    while (pos < canonicalGaps.length && takenPositions.has(pos)) pos++;
    if (pos >= canonicalGaps.length) continue; // sem lacuna livre — dropped nesta edição
    takenPositions.add(pos);
    assignment.set(canonicalGaps[pos], box);
  }
  return assignment;
}

/** #5232: teto máximo de boxes de divulgação (slot0-3 somados) renderizados
 * numa edição — freio na CAUSA (não só no alarme de tamanho de #4877/
 * `fbec9d78`/`4b70945a`), pedido do editor após a lacuna D1/D2 ter ficado
 * SEMPRE elegível (#5152, ver docstring de `assignDivulgacaoGaps`), que na
 * prática fez uma 3ª caixa passar a renderizar quase toda edição (confirmado
 * por diff de bytes real: `newsletter-final.html` foi de 39.800 bytes em
 * 260812 (2 boxes) pra 44.384 bytes em 260813 (3 boxes) — 260812 tinha 2
 * caixas só porque a caixa do slot1 não coube em nenhuma lacuna naquele dia,
 * não por design). O valor 3 é o default pedido — trocar é uma linha. */
export const DIVULGACAO_BOX_CAP = 3;

/**
 * #5232: dado o conjunto de slots (0-3) CONFIGURADOS numa edição (antes de
 * qualquer alocação de lacuna — `assignDivulgacaoGaps` roda depois, só sobre
 * o que sobrar aqui), decide quais até `maxBoxes` efetivamente concorrem a
 * renderizar. Com `slots.length <= maxBoxes` (o caso comum hoje — só 3 slots
 * configurados em `boxes_divulgacao`), retorna tudo sem alterar nada
 * (comportamento idêntico ao pré-#5232). Só quando MAIS de `maxBoxes` slots
 * estiverem configurados (ex: slot0 também populado, além de 1/2/3) é que um
 * corte de verdade acontece.
 *
 * Rotação determinística pela DATA da edição (`editionAammdd`, sempre D+1 —
 * CLAUDE.md "Edição é sempre D+1"), sem cursor persistido em `data/`:
 * escolha deliberada — um cursor incremental em arquivo correria risco de
 * corrida entre duas máquinas com a mesma junction do Google Drive rodando a mesma
 * edição (ou uma re-rodada de `/diaria-edicao AAMMDD` retomando de onde
 * parou avançando o cursor 2x pro mesmo dia). Data-based é puro: a mesma
 * edição sempre produz o mesmo subconjunto, não importa quantas vezes o
 * render rodar, e diferentes edições tendem a variar o slot excluído
 * (`AAMMDD mod N` gira pelos candidatos ao longo do tempo).
 *
 * Pure function — `slots` chega já ordenado por quem chama não é exigido
 * (ordenamos aqui), e o resultado preserva ordem ascendente de slot.
 *
 * #5999 (item 4): o teto SÓ se aplica aos slots 0-3 de `boxes_divulgacao` —
 * caixas FIXAS declaradas em `boxes_fixos` (ex: "Convide um amigo",
 * `renderConviteAmigo`) NUNCA entram neste cálculo, decisão deliberada do
 * editor, não uma lacuna. `DIVULGACAO_BOX_CAP` existe pra frear o PESO de
 * e-mail vindo de divulgação ROTATIVA/comercial (#5232); uma caixa fixa é
 * bloco de PRODUTO/aquisição — sempre presente por design, do mesmo jeito que
 * o painel do sorteio ou o kicker "Para encerrar" nunca competiram pelo teto.
 * Contar a caixa fixa no teto criaria um efeito colateral esquisito: em dias
 * com os 3 slots de `boxes_divulgacao` configurados, a rotação por
 * `AAMMDD mod N` passaria a decidir se o "Convide um amigo" aparece ou não —
 * um bloco que deveria ser 100% previsível virando aleatório por acidente de
 * implementação, não por intenção editorial.
 */
export function capDivulgacaoBoxes(
  slots: readonly (0 | 1 | 2 | 3)[],
  editionAammdd: string,
  maxBoxes: number = DIVULGACAO_BOX_CAP,
): (0 | 1 | 2 | 3)[] {
  const sorted = [...new Set(slots)].sort((a, b) => a - b);
  if (sorted.length <= maxBoxes) return sorted;
  const dropCount = sorted.length - maxBoxes;
  const dayNum = Number.parseInt(editionAammdd, 10);
  const offset = Number.isFinite(dayNum) ? ((dayNum % sorted.length) + sorted.length) % sorted.length : 0;
  const dropped = new Set<number>();
  for (let i = 0; i < dropCount; i++) {
    dropped.add(sorted[(offset + i) % sorted.length]);
  }
  return sorted.filter((s) => !dropped.has(s));
}

/**
 * #9721: a seta `→` nunca chega ao leitor. Rede de segurança sobre o HTML
 * final: o texto vindo do reviewed.md (caixa colada à mão, sintaxe legada
 * `→ [label](url)`) pode trazer a seta em posição de CTA mesmo com os
 * templates já limpos.
 *
 * #9727: aqui, sobre o HTML INTEIRO (corpo editorial incluso), só rodam os
 * passes que não trocam o sentido de texto editorial:
 *  1. `normalizeNumericArrows`: `5,4% → <a>18%</a>` vira `5,4% para <a>18%</a>`
 *     (o mesmo passo do `normalizeArrowsForSite`; a página `/p/` é feita
 *     deste HTML, então ele precisa vir certo daqui);
 *  2. `stripUnambiguousCtaArrows`: fim de rótulo de link/botão, span
 *     decorativo, prefixo `→ <a>`.
 * O lead-in `texto → <a>` vira `texto: <a>` SÓ dentro dos blocos de CTA
 * (`renderIntroCallout`/`renderMidCallout`, que aplicam `stripCtaArrows`
 * na entrada). No corpo, `A Meta → <a>Llama</a>` é notação editorial e fica
 * como está; antes virava `A Meta: Llama`, trocando o sentido.
 */
export function renderHTML(content: NewsletterContent, opts: RenderOpts = {}): string {
  return stripUnambiguousCtaArrows(normalizeNumericArrows(renderHTMLUnsanitized(content, opts)));
}

function renderHTMLUnsanitized(content: NewsletterContent, opts: RenderOpts): string {
  // #4673: reseta o coletor no início de CADA chamada — `getRenderWarnings()`
  // depois desta chamada reflete só esta invocação, nunca acumula entre
  // chamadas (ex: --split roda renderHTML 1x; um caller de teste que chama
  // renderHTML várias vezes não vê eventos de uma chamada anterior vazarem
  // pra próxima).
  resetRenderWarnings();
  const parts: string[] = [];

  // #1093: linha de cobertura no topo, antes do primeiro destaque. Graceful
  // skip quando ausente (edições antigas pré-#1095/#1097).
  if (content.coverageLine) {
    parts.push(renderCoverage(content.coverageLine));
  }

  // #1648: CTA de destaque (ex: sorteio ao vivo) logo após a coverage line.
  if (content.introCallout) {
    // #1942 review #1: disclosure também cobre anúncio (📣) colocado no topo.
    if (isSponsoredCallout(content.introCallout)) parts.push(renderDivulgacaoSeparator());
    // #260701 review: title "body" SÓ para callout editorial (🎉); patrocinado (📣)
    // mantém o serif 26px (consistente com os boxes de divulgação). Sem o gate, um 📣 no
    // intro regredia o título pra 16px e o fullBold-subheader disparava nele.
    // #3631 (pedido do editor, 260717): nota editorial de 1 parágrafo (ex:
    // agradecimento a apoiadores) não deve sair em negrito — só conteúdo
    // patrocinado/promocional mantém o peso forte histórico.
    const introSponsored = isSponsoredCallout(content.introCallout);
    parts.push(renderIntroCallout(
      content.introCallout,
      introSponsored ? "serif" : "body",
      false,
      introSponsored,
    ));
  }

  // #3705: texto de coverage que ficou DEPOIS do callout no MD (editor quis o
  // callout NO MEIO do bloco de boas-vindas). Renderizado logo após o callout,
  // antes do 1º destaque — mesmo estilo tipográfico da coverage line, sem o
  // padding de topo de página (não é o 1º bloco do email).
  if (content.coverageLineTrailer) {
    parts.push(renderCoverageTrailer(content.coverageLineTrailer));
  }

  // #16510: pergunta de frequência, no topo e antes do D1. Só no Kit (o voto
  // é o clique registrado por assinante), e só durante a janela do config.
  if (opts.esp === "kit") {
    const cfg = opts.perguntaFrequencia !== undefined ? opts.perguntaFrequencia : configuredPerguntaFrequencia();
    if (perguntaFrequenciaAtiva(content.eia.edition, cfg)) {
      parts.push(renderPerguntaFrequencia(content.eia.edition));
    }
  }

  // #5232: teto de DIVULGACAO_BOX_CAP boxes por edição, com rotação
  // determinística — decide, ANTES de qualquer alocação de lacuna, quais
  // slots configurados (0-3) de fato concorrem a renderizar nesta edição.
  // Ver docstring de `capDivulgacaoBoxes`.
  const configuredDivulgacaoSlots: (0 | 1 | 2 | 3)[] = [];
  if (content.boxDivulgacao0) configuredDivulgacaoSlots.push(0);
  if (content.boxDivulgacao1) configuredDivulgacaoSlots.push(1);
  if (content.boxDivulgacao2) configuredDivulgacaoSlots.push(2);
  if (content.boxDivulgacao3) configuredDivulgacaoSlots.push(3);
  const selectedDivulgacaoSlots = new Set(
    capDivulgacaoBoxes(configuredDivulgacaoSlots, content.eia.edition),
  );
  for (const slot of configuredDivulgacaoSlots) {
    if (!selectedDivulgacaoSlots.has(slot)) {
      emitRenderWarning({ event: "divulgacao_box_dropped_cap", edition: content.eia.edition, slot });
    }
  }

  // #4274: box de divulgação slot 0 — SEMPRE na região de introdução, entre a
  // linha/bloco de cobertura (+ callout/agradecimento, se houver) e o 1º
  // destaque. Mesmo dispatcher (`renderBoxDivulgacao`) e kicker
  // (`renderDivulgacaoSeparator`) dos demais slots.
  if (content.boxDivulgacao0 && selectedDivulgacaoSlots.has(0)) {
    const label0 = content.boxDivulgacao0Categoria
      || (isAgradecimentoBox(content.boxDivulgacao0) ? "Agradecimento" : "Divulgação");
    // #10638: `<!-- box0-sem-rotulo -->` no MD tira o kicker do box0.
    if (!content.boxDivulgacao0SemRotulo) parts.push(renderDivulgacaoSeparator(label0));
    // #8575: kicker "Recomendação de Leitura" já rotula o box — sem isso, um
    // box de livro no slot 0 sintetizaria o MESMO rótulo de novo por dentro.
    const dedup0 = dedupeBookKickerTitle(content.boxDivulgacao0, label0);
    parts.push(
      renderBoxDivulgacao(
        dedup0.box,
        content.boxDivulgacao0Image ?? null,
        content.boxDivulgacao0Bold ?? true,
        content.boxDivulgacaoImageExplicit?.[0] ?? false,
        content.boxDivulgacaoImagePortrait?.[0] ?? false,
        content.boxDivulgacaoImageAlt?.[0] ?? null,
        // #5882: titulo:false declarado no header do snippet deste slot.
        dedup0.forcePlain || (content.boxDivulgacaoNoTitulo?.[0] ?? false),
        content.boxDivulgacaoTitulo?.[0] ?? false,
        content.boxDivulgacaoTituloTexto?.[0] ?? null, // #14550
      ),
    );
  }

  const includeEia = !!(!opts.excludeEia && content.eia.credit);
  let eiaInserted = false;

  // #4570/#5152: bloco encaminhável por WhatsApp — renderiza DENTRO do D1
  // (ver docstring de `renderWhatsappShare`/`renderDestaque`), calculado uma
  // vez aqui (fora do loop) e injetado só quando `i === 0` no loop abaixo.
  // Não ocupa mais lacuna nenhuma entre destaques — `assignDivulgacaoGaps`
  // (#4624) não recebe mais um `whatsappPresent` (removido em #5152).
  const whatsappShare = renderWhatsappShare(content.destaques, content.eia.edition);

  // #2978/#3476/#4624: caixas de divulgação configuradas (slot 1/2/3), na
  // ordem de prioridade em que devem preencher as lacunas disponíveis — ver
  // `assignDivulgacaoGaps`. O formato (bold-line ou carrinho) é decidido por
  // `renderBoxDivulgacao` pela ESTRUTURA do conteúdo (#3204/#3475), não pelo
  // slot nem por marcador emoji.
  const divulgacaoBoxes: DivulgacaoBoxDef[] = [];
  if (content.boxDivulgacao1 && selectedDivulgacaoSlots.has(1)) {
    divulgacaoBoxes.push({
      slot: 1,
      content: content.boxDivulgacao1,
      image: content.boxDivulgacao1Image ?? null,
      bold: content.boxDivulgacao1Bold ?? true,
      categoria: content.boxDivulgacao1Categoria ?? null,
      imageExplicit: content.boxDivulgacaoImageExplicit?.[1] ?? false,
      imagePortrait: content.boxDivulgacaoImagePortrait?.[1] ?? false,
      imageAlt: content.boxDivulgacaoImageAlt?.[1] ?? null,
      noTitulo: content.boxDivulgacaoNoTitulo?.[1] ?? false, // #5882
      titulo: content.boxDivulgacaoTitulo?.[1] ?? false,
      tituloTexto: content.boxDivulgacaoTituloTexto?.[1] ?? null, // #14550
    });
  }
  if (content.boxDivulgacao2 && selectedDivulgacaoSlots.has(2)) {
    divulgacaoBoxes.push({
      slot: 2,
      content: content.boxDivulgacao2,
      image: content.boxDivulgacao2Image ?? null,
      bold: content.boxDivulgacao2Bold ?? true,
      categoria: content.boxDivulgacao2Categoria ?? null,
      imageExplicit: content.boxDivulgacaoImageExplicit?.[2] ?? false,
      imagePortrait: content.boxDivulgacaoImagePortrait?.[2] ?? false,
      imageAlt: content.boxDivulgacaoImageAlt?.[2] ?? null,
      noTitulo: content.boxDivulgacaoNoTitulo?.[2] ?? false, // #5882
      titulo: content.boxDivulgacaoTitulo?.[2] ?? false,
      tituloTexto: content.boxDivulgacaoTituloTexto?.[2] ?? null, // #14550
    });
  }
  if (content.boxDivulgacao3 && selectedDivulgacaoSlots.has(3)) {
    divulgacaoBoxes.push({
      slot: 3,
      content: content.boxDivulgacao3,
      image: content.boxDivulgacao3Image ?? null,
      bold: content.boxDivulgacao3Bold ?? true,
      categoria: content.boxDivulgacao3Categoria ?? null,
      imageExplicit: content.boxDivulgacaoImageExplicit?.[3] ?? false,
      imagePortrait: content.boxDivulgacaoImagePortrait?.[3] ?? false,
      imageAlt: content.boxDivulgacaoImageAlt?.[3] ?? null,
      noTitulo: content.boxDivulgacaoNoTitulo?.[3] ?? false, // #5882
      titulo: content.boxDivulgacaoTitulo?.[3] ?? false,
      tituloTexto: content.boxDivulgacaoTituloTexto?.[3] ?? null, // #14550
    });
  }
  const divulgacaoGaps = assignDivulgacaoGaps(content.destaques.length, divulgacaoBoxes); // #5152
  // #4624: caixa que não coube em nenhuma lacuna livre nesta edição — logar
  // pra rastreabilidade (mesmo padrão do `whatsapp_share_no_d1` já existente).
  if (divulgacaoBoxes.length > divulgacaoGaps.size) {
    const assigned = new Set([...divulgacaoGaps.values()].map((b) => b.slot));
    for (const box of divulgacaoBoxes) {
      if (!assigned.has(box.slot)) {
        emitRenderWarning({
          event: "divulgacao_box_dropped_no_gap",
          edition: content.eia.edition,
          slot: box.slot,
        });
      }
    }
  }

  for (let i = 0; i < content.destaques.length; i++) {
    // #5152 (260813): o bloco WhatsApp entra DENTRO da seção do D1 (logo
    // após "Por que isso importa"), não mais como elemento próprio entre
    // D1 e D2 — `renderDestaque` só injeta quando `i === 0`. Histórico de
    // posição: pé do e-mail (#4486) → entre D1 e D2, como box (#4570) →
    // dentro do D1, sem box (#5152).
    //
    // Achado silent-failure-hunter (review desta PR): o caller decide "isto
    // é D1" por POSIÇÃO (`i === 0`), enquanto `renderDestaque` decide
    // independentemente por `d.n === 1` — hoje os dois sinais sempre
    // concordam (destaques vêm sempre na ordem 1..3), mas se um dia
    // divergirem (bug de parsing/reordenação upstream), o guard interno de
    // `renderDestaque` engoliria o bloco em silêncio, sem log nenhum — a
    // mesma classe de falha que #4512/#3809 já corrigiram pro caso "sem D1
    // nenhum" (`whatsapp_share_no_d1`). Este check espelha aquele: nunca
    // deveria disparar, mas se disparar, aponta o bug em vez de esconder o
    // sintoma (bloco ausente do e-mail publicado).
    if (i === 0 && whatsappShare && content.destaques[i].n !== 1) {
      emitRenderWarning({ event: "whatsapp_share_d1_mismatch", edition: content.eia.edition });
    }
    parts.push(renderDestaque(content.destaques[i], i === 0 ? whatsappShare : "", opts.esp ?? "beehiiv"));

    // #4624: caixa de divulgação alocada pra esta lacuna (slot original ou
    // deslocado por `assignDivulgacaoGaps`, nunca mais de uma por lacuna —
    // nunca mais empilhada logo abaixo do WhatsApp).
    const assignedBox = divulgacaoGaps.get(i);
    if (assignedBox) {
      // #3981: `categoria:` do snippet (Studio, seção "Caixas") SOBRESCREVE o
      // rótulo default "Divulgação"/"Agradecimento" quando presente — mesmo
      // kicker (`renderDivulgacaoSeparator`/`renderKicker`), texto diferente.
      const label = assignedBox.categoria
        || (isAgradecimentoBox(assignedBox.content) ? "Agradecimento" : "Divulgação");
      parts.push(renderDivulgacaoSeparator(label));
      // #8575: kicker "Recomendação de Leitura" já rotula o box — sem isso,
      // um box de livro caído numa lacuna D1/D2/D3 sintetizava o MESMO
      // rótulo de novo por dentro (caso real da 260921, regressão do #8199).
      const dedup = dedupeBookKickerTitle(assignedBox.content, label);
      parts.push(
        renderBoxDivulgacao(
          dedup.box,
          assignedBox.image,
          assignedBox.bold,
          assignedBox.imageExplicit,
          assignedBox.imagePortrait,
          assignedBox.imageAlt,
          // #5882: `titulo: false` declarado no header do snippet deste slot
          // (ex: "Convide um amigo" colado manualmente — #5794/#5817) — 1º
          // parágrafo em prosa corrida, não título de divulgação. Substitui
          // a detecção por regex de copy (`isConviteAmigoBox`, aposentada):
          // trocar a copy do box não derruba mais a detecção.
          dedup.forcePlain || assignedBox.noTitulo,
          assignedBox.titulo,
          assignedBox.tituloTexto ?? null, // #14550
        ),
      );
    }
  }

  // #6323: fallback histórico — É IA? renderiza DEPOIS da seção LANÇAMENTOS
  // (pedido do editor 260827, substitui o fallback #3476 "depois de USE
  // MELHOR"). Se a edição não tiver LANÇAMENTOS, cai no fallback anterior
  // (depois de USE MELHOR); sem nenhuma das duas, É IA? cai ANTES das demais
  // seções secundárias — mesma posição relativa (logo após destaques/box3),
  // preservando o fallback "nunca desaparece" (#1085).
  //
  // #4991: esse hardcode agora é só o FALLBACK. Quando o mirror `**É IA?**`
  // aparece explicitamente posicionado no reviewed.md (ex: editor pediu
  // depois de VÍDEO na edição 260811), `findEiaAnchorSection` já derivou
  // esse anchor em `content.eiaAnchorSectionIdx` (ver newsletter-parse.ts) —
  // `??` só cai no fallback abaixo quando o campo é `null`/`undefined`
  // (mirror ausente), nunca quando é `-1` (mirror presente sem seção antes).
  const lancamentosIdx = content.sections.findIndex((s) => s.name === "LANÇAMENTOS");
  const useMelhorIdx = content.sections.findIndex((s) => s.name === "USE MELHOR");
  const eiaAnchorIdx = content.eiaAnchorSectionIdx ?? (lancamentosIdx !== -1 ? lancamentosIdx : useMelhorIdx);
  if (includeEia && eiaAnchorIdx === -1) {
    parts.push(renderEIA(content.eia, opts.esp));
    eiaInserted = true;
  }
  for (let i = 0; i < content.sections.length; i++) {
    parts.push(renderSection(content.sections[i]));
    if (includeEia && !eiaInserted && i === eiaAnchorIdx) {
      parts.push(renderEIA(content.eia, opts.esp));
      eiaInserted = true;
    }
  }
  // Defensivo (#1085): nunca deveria disparar (os 2 ramos acima cobrem todo
  // caso), mas garante que É IA? nunca desapareça silenciosamente.
  if (includeEia && !eiaInserted) {
    parts.push(renderEIA(content.eia, opts.esp));
  }

  // #1076: blocos fixos do template Beehiiv (SORTEIO + PARA ENCERRAR).
  // Renderer só emite quando o reviewed.md tem o bloco (graceful skip).
  if (content.sorteio?.trim()) parts.push(renderSorteio(content.sorteio));
  // #1279: reveal "Na última edição..." renderiza entre SORTEIO e PARA ENCERRAR
  if (content.erroIntencional) parts.push(renderErroIntencionalReveal(content.erroIntencional));
  // #4570: bloco encaminhável por WhatsApp saiu daqui — agora renderiza na
  // lacuna D1/D2 (ver o loop de destaques acima, i===0). Posição antiga era
  // ANTES de "Para encerrar" (decisão original #4486/#4487).
  // #5794: bloco fixo "Convide um amigo a assinar" — DIFERENTE do WhatsApp
  // share acima (compartilha a NOTÍCIA D1) — este compartilha a ASSINATURA em
  // si (não colado no D1, pra não competir com o "Compartilhar no WhatsApp"
  // que vive dentro do D1 desde #5152).
  // #5999: a posição "após o último destaque, ANTES de Para encerrar" (linha
  // própria, sem kicker) fazia a caixa ser lida visualmente como parte da
  // seção SORTEIO (mesmo fundo bege, sem dono visual próprio). Decisão do
  // editor (23/08/2026): mover pro TOPO da seção "Para encerrar", onde herda
  // o kicker "Para encerrar" — `renderEncerrar` injeta a versão NAKED
  // (`naked=true`, sem wrapper de linha) como conteúdo interno da seção.
  // Fallback: edição sem bloco "Para encerrar" (`content.encerrar` vazio,
  // raro) não tem onde embutir a caixa — cai no formato STANDALONE antigo
  // (linha própria, posição pré-#5999) + emite `convite_amigo_orphan_no_encerrar`
  // pra nunca sumir em silêncio (mesma classe de `convite_amigo_snippet_missing`).
  if (content.encerrar) {
    const conviteAmigoHtml = renderConviteAmigo(opts.rootDir, content.eia.edition, true);
    // #10783: o parágrafo de ferramentas cita o MESMO gerador da legenda do hero.
    const encerrar = applyImageToolToCredits(content.encerrar, editionImageGenerator(content.destaques));
    parts.push(renderEncerrar(encerrar, conviteAmigoHtml || null));
  } else {
    parts.push(renderConviteAmigo(opts.rootDir, content.eia.edition, false));
    if (content.eia.edition) {
      emitRenderWarning({ event: "convite_amigo_orphan_no_encerrar", edition: content.eia.edition });
    }
  }

  // #1936/#1945 (DS): container do corpo, máx. LAYOUT.containerWidth
  // (email-safe — Outlook corta acima disso, cf. checkWideTables — #5176
  // subiu de 600 pra 656, o card do Beehiiv comporta até 662). **#260629:**
  // `width="100%"` + `max-width:{containerWidth}px` como BASE (responsivo
  // sem depender do `@media`). O Beehiiv às vezes remove o `<style>` do
  // htmlSnippet no build do e-mail, então a media query `.container
  // { width:100% }` não aplicava e o `width:{containerWidth}px` forçado
  // ficava estreito/escalado no mobile (editor reportou "largura estreita"
  // no Gmail mobile, 260629). Com `width:100%` o corpo preenche a largura
  // disponível (mobile) e ainda cap no desktop — sem precisar da media
  // query. Sem os "trilhos" bege laterais (#1945), fundo branco (#1943).
  // Cada `part` é uma linha `<tr><td class="pad">`.
  const innerTable = `<table role="presentation" class="container" width="100%" cellpadding="0" cellspacing="0" style="width:100%;max-width:${LAYOUT.containerWidth}px;background:${PAPER};">
${parts.join("\n")}
</table>`;
  // #260629 (b): wrapper MSO. O Outlook desktop IGNORA `max-width` e respeita o
  // atributo `width` — então com `width="100%"` o corpo iria a 100% da janela do
  // Outlook (perde o cap). O conditional `<!--[if mso]>` embrulha o corpo
  // numa tabela fixa de LAYOUT.containerWidth SÓ no Outlook; clientes modernos
  // ignoram o comentário e usam a tabela `width:100%`/`max-width`. Se o Beehiiv
  // remover o comentário (como faz com `<style>`), degrada pro `width:100%` —
  // sem downside vs (a).
  const container = `<!--[if mso]><table role="presentation" align="center" width="${LAYOUT.containerWidth}" cellpadding="0" cellspacing="0"><tr><td width="${LAYOUT.containerWidth}"><![endif]-->
${innerTable}
<!--[if mso]></td></tr></table><![endif]-->`;

  if (!opts.fullDocument) {
    // Fragmento pro Beehiiv: container + style (progressive enhancement).
    // #1945: wrapper externo branco (PAGE_BG) — sem faixas bege nas laterais.
    const body = `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAGE_BG};"><tr><td align="center" style="padding:0;">
${container}
</td></tr></table>`;
    if (opts.esp !== "kit") {
      return `<!-- diar.ia.br newsletter body — auto-generated by render-newsletter-html.ts -->
${DS_STYLE_BLOCK}${body}`;
    }
    // #6506: SÓ pro Kit — troca style="" repetido (≥2 ocorrências, nunca
    // piora bytes) por class=. Beehiiv/Brevo (ramo acima) saem intocados —
    // a Beehiiv remove o <style> inteiro do e-mail entregue, um `class=` sem
    // `style=""` correspondente sairia sem estilo nenhum nesses 2 canais.
    const kitBody = extractRepeatedInlineStyles(body, KIT_INLINE_STYLE_CLASS_MAP);
    const usedClasses = Object.keys(KIT_INLINE_STYLE_CLASS_MAP).filter((name) => kitBody.includes(`class="${name}"`));
    return `<!-- diar.ia.br newsletter body — auto-generated by render-newsletter-html.ts -->
${DS_STYLE_BLOCK}${KIT_FOOTER_STYLE_BLOCK}${buildKitInlineClassStyleBlock(usedClasses)}${kitBody}`;
  }

  // Documento completo (preview / email Worker-hosted): shell branco (#1945) + preheader.
  const preheader = esc(
    content.destaques.map((d) => d.title).filter(Boolean).slice(0, 2).join(" · "),
  );
  // #3104: paridade de dark mode com o mensal (#2645) — só neste caminho
  // (fullDocument), não no fragmento colado no Beehiiv. `content="light dark"`
  // (não só "light") nos DOIS metas — igual ao mensal — porque Apple Mail
  // trata um `color-scheme`/`supported-color-schemes` de valor único como "este
  // e-mail só suporta claro" e some com a regra de dark-canvas abaixo (não a
  // aplica de qualquer jeito); "light dark" é o que faz o Apple Mail de fato
  // honrar o `@media (prefers-color-scheme: dark)` autoral que segue no
  // <style> — sem isso a paridade com o mensal seria só de papel (self-review:
  // achado real, confirmado contra a documentação de dark mode em e-mail).
  // Risco prático de deixar o auto-dark-mode ligado é baixo hoje porque toda
  // cor do e-mail já é setada inline (nunca texto sem cor sobre fundo sem cor).
  // #14834: o modo escuro foi desligado (`EMAIL_DARK_MODE_ENABLED`). As metas
  // passam a `light only` e o documento sai branco no Mail do iOS em modo
  // escuro, igual ao fragmento do Kit.
  return `<!doctype html>
<html lang="pt-BR" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="x-apple-disable-message-reformatting" />
${emailColorSchemeMetaTags()}
<title>diar.ia.br — Edição</title>
${DS_STYLE_BLOCK}
${DARK_CANVAS_STYLE_BLOCK}
</head>
<body style="margin:0; padding:0; background:${PAGE_BG};">
<div style="display:none; max-height:0; overflow:hidden; opacity:0;">${preheader}</div>
<table role="presentation" class="ds-canvas" width="100%" cellpadding="0" cellspacing="0" style="background:${PAGE_BG};"><tr><td align="center" style="padding:0;">
${markEmailDarkMode(container)}
</td></tr></table>
</body>
</html>`;
}

export interface RenderHTMLResult {
  html: string;
  warnings: RenderWarningEvent[];
}

/**
 * #4687 — wrapper seguro sobre `renderHTML()` + `getRenderWarnings()`: lê o
 * coletor IMEDIATAMENTE após o render, sem nenhum `await` entre as duas
 * chamadas (ambas síncronas), então nenhuma invocação concorrente de
 * `renderHTML()` em outra request consegue interpor um `resetRenderWarnings()`
 * no meio (ver aviso em `collectedRenderWarnings` acima). Retorna uma cópia
 * defensiva do array — o caller nunca vê o array module-level mutar sob ele
 * depois que outra chamada resetar o coletor.
 */
export function renderHTMLWithWarnings(
  content: NewsletterContent,
  opts: RenderOpts = {},
): RenderHTMLResult {
  const html = renderHTML(content, opts);
  const warnings = [...getRenderWarnings()];
  return { html, warnings };
}

/**
 * #5232 item 2 — enxuga bytes do HTML final SEM mexer no que renderiza:
 * remove comentários de debug/tracing do gerador (nunca visíveis a leitor
 * nenhum, em client nenhum) e colapsa whitespace puramente ESTRUTURAL entre
 * duas tags — indentação/quebra de linha de formatação de origem, nunca
 * espaço dentro de um nó de texto.
 *
 * Por que colapsar esse whitespace é seguro neste template: cada nó de
 * fluxo do corpo (table/tr/td/p/h1-h6/div — e os poucos `<a>`/`<img>` que
 * fazem o papel de bloco levam `display:block` explícito no `style` ou
 * envolvem um `<h2>`, que é block por padrão) é block-level, e CSS 2.1
 * §8.2.1 remove por completo whitespace adjacente a uma caixa block-level —
 * regra do modelo de caixa, não comportamento client-specific que poderia
 * variar entre Gmail/Outlook/Apple Mail. O espaçamento visual entre
 * elementos sempre vem de `margin`/`padding` explícito no template, nunca
 * de espaço em branco entre tags.
 *
 * Deliberadamente conservador mesmo assim: só colapsa um trecho de
 * whitespace que CONTÉM ao menos 1 quebra de linha — nunca um espaço único
 * na MESMA linha entre duas tags (ex: dois `<a>` lado a lado dependendo de
 * espaço pra não colar visualmente). Esse padrão same-line não existe hoje
 * em nenhuma edição já renderizada (checado contra várias edições reais de
 * 260805-260814), mas restringir o colapso a whitespace com newline deixa a
 * função segura por CONSTRUÇÃO caso ele passe a existir — não depende de
 * releitura futura desta docstring.
 *
 * Preserva os comentários condicionais MSO (`<!--[if mso]>...<![endif]-->`)
 * — são markup real interpretado pelo motor Word/Outlook (cap de largura
 * fixa pro Outlook desktop, #260629b), não decoração. Nunca produz match
 * dentro do CONTEÚDO do `<style>` (a folha de estilo não tem `<`/`>`
 * internos — só os da própria tag `<style>`/`</style>` — então o regex de
 * colapso não encontra nada pra colapsar ali; o bloco de CSS sai intocado,
 * de propósito).
 *
 * Idempotente — rodar 2x produz o mesmo resultado da 1ª.
 */
export function minifyEmailHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, (m) => (m.includes("[if mso]") || m.includes("[endif]") ? m : ""))
    .replace(/>[ \t]*\n[ \t\n]*</g, "><")
    .trim();
}

/**
 * #1046 — Render È IA? section standalone (em outer table própria), pra paste
 * via `editor.commands.insertContent({type: 'htmlSnippet', ...})` no TipTap
 * Beehiiv. Preserva merge tags `{{poll_a_url}}` / `{{poll_b_url}}` que
 * paste-handler normalizaria a empty hrefs.
 *
 * Retorna `null` se a edição não tem È IA? configurada (eia.credit vazio).
 * Caller deve fazer fallback gracioso (renderiza só o body).
 */
export function renderEiaStandalone(content: NewsletterContent): string | null {
  if (!content.eia.credit) return null;
  return `<!-- diar.ia.br È IA? section — auto-generated by render-newsletter-html.ts (#1046) -->
<!-- Paste via editor.commands.insertContent pra preservar merge tags. -->
<table role="none" width="100%" border="0" cellspacing="0" cellpadding="0">
${renderEIA(content.eia)}
</table>`;
}

/**
 * #1364/#3477: converte `*text*` OU `_text_` (italic markdown) em
 * `<em>text</em>` inline, preservando `**text**` (bold) intacto.
 *
 * Writer agent + crédito do É IA? usam `*Canis aureus*` pra nome científico.
 * Antes do #1364 o renderer mantinha os asteriscos literais → o email saía
 * com "(*Canis aureus*)" em texto puro, sem itálico.
 *
 * #3477: `_text_` (CommonMark também reconhece underscore pra ênfase) some
 * silenciosamente do render — o editor pediu itálico via `_..._` num box de
 * divulgação e o marcador nunca virava `<em>` (só `*..*` era tratado). Regex
 * separada, com boundary de "palavra" (`(?<![\w_])`/`(?![\w_])`) em vez do
 * boundary de `*` — evita casar `_` intraword (`nome_variavel`, `snake_case`),
 * que markdown padrão NÃO trata como ênfase quando colado a caracteres de
 * palavra dos dois lados.
 *
 * Regex do asterisco: `*` solo (não-precedido nem seguido de `*`), conteúdo
 * sem `*` nem newline. `font-style:italic` inline garante renderização
 * email-safe.
 *
 * Pure helper — exportado pra teste.
 */
export function processInlineItalics(s: string): string {
  const asteriskDone = s.replace(
    /(?<!\*)\*(?!\*)([^*\n]+?)\*(?!\*)/g,
    '<em style="font-style:italic;">$1</em>',
  );
  return asteriskDone.replace(
    /(?<![\w_])_(?!_)([^_\n]+?)_(?![\w_])/g,
    '<em style="font-style:italic;">$1</em>',
  );
}

/**
 * Escape pra HTML body text — combina `unescapeMd` (remove backslash do MD)
 * + `esc` (HTML entities) + `processInlineItalics` (#1364 — `*x*` → `<em>x</em>`)
 * + `applyInlineBold` (#3301 — `**x**` → `<strong>x</strong>`)
 * + word-joiner anti-linkify (#2008 — "Clarice.ai" em texto puro)
 * + wordmark da marca (#2532 — estiliza a marca como `diar.ia.br` em teal).
 * Ordem: unescape → esc → italics → bold → word-joiner → wordmark. Os 2
 * últimos rodam pós-esc (injetam HTML cru de propósito). Usar em conteúdo
 * editorial destinado a `<p>` de corpo; NÃO em URLs nem em atributos
 * (`alt=`/`title=`) — o output contém `<span>`/`<wbr>` não-escapados que
 * quebrariam o atributo.
 *
 * #3301: antes, `**bold**` solto (sem link por perto) sobrevivia literal no
 * corpo de destaque — `escText` (via `renderBodyInline`/`renderWhyBoxInner`/
 * `renderCoverage`) nunca chamava `applyInlineBold`, diferente de
 * `processInlineLinks` (callouts/boxes), que sempre aplica bold aos
 * segmentos de texto. O template (`context/templates/newsletter.md`) e o
 * humanizador (`context/publishers/humanizador-rubric.md`) proíbem `**` fora
 * de headers/títulos — então isso não deveria ocorrer no fluxo normal — mas
 * nenhum lint estrutural garante isso linha a linha (só checam trailing
 * spaces/frontmatter/section headers/contagem de bold-link nesting, ver
 * `lint-humanized-output.ts`); um `**` solto que escapasse dessas checagens
 * violaria "Output final sem markdown" (CLAUDE.md) sem este fix. `**` roda
 * ANTES do italic seria equivalente aqui (a regex de italic já exclui `**`
 * via lookaround `(?<!\*)...(?!\*)`, e a de bold exige o par completo
 * `**...**` sem `*` interno) — ordem escolhida (italic primeiro) só pra
 * manter o comentário de ordem acima estável.
 */
function escText(s: string): string {
  // #2008: word-joiner aplicado via applyWordJoiner (declarado acima) — análogo
  // ao monthly-render.ts renderTextInline (commit 1ec81b0).
  // #2532: wordmark da marca aplicado por último (já pós-esc — injeta <span> raw).
  return applyBrandWordmark(applyWordJoiner(applyInlineBold(processInlineItalics(esc(unescapeMd(s))))));
}

/**
 * #4797: `applyBrandWordmark`/`BRAND_WORDMARK_HTML`/`BRAND_WORDMARK_RE`
 * movidos pra `scripts/lib/shared/brand-wordmark.ts` (import no topo do
 * arquivo) — o mesmo tratamento (negrito + `.`/`.br` teal) agora também é
 * aplicado nas páginas do site (hubs temáticos, arquivo, livros, cursos,
 * `workers/poll`), que importam `shared/` e não podiam puxar este arquivo
 * (cadeia Node-only: `readFileSync`, word-joiner, estilo pro Outlook — ver
 * docstring do módulo novo). Re-exportado aqui — todo call site existente
 * (`monthly-render.ts`, testes) continua funcionando sem mudança.
 */
export { applyBrandWordmark };

/** Process markdown links [text](url) to <a> tags, escaping surrounding text.
 * Input é normalizado via `unescapeMd` antes (#1117) — remove backslash escapes
 * de pontuação ASCII que o writer pode ter adicionado. URLs em markdown não
 * usam backslash escape (usam % encoding), então unescape upfront é seguro. */
/**
 * Processa markdown links inline `[texto](url)` → `<a>`.
 *
 * #1634: o destino é parseado contando parênteses balanceados, não com
 * `\(([^)]+)\)`. A regex antiga fechava o link no PRIMEIRO `)`, então uma URL
 * com parênteses (ex: `.../The-Founders-Playbook-05062026_v3%20(1).pdf`)
 * quebrava — o href saía truncado em `...(1` e o resto vazava como texto.
 * CommonMark permite pares de parênteses balanceados no destino; aqui um `(`
 * aumenta a profundidade e só um `)` em profundidade 0 fecha o link.
 */
/**
 * #2665 follow-up: converte `**negrito**` em `<strong>` nos segmentos de TEXTO
 * (não nos labels de link, já tratados). Roda DEPOIS do esc/wordmark — `*` não é
 * escapado por esc(), então o par `**…**` sobrevive intacto. Non-greedy + sem
 * `*` interno evita casar pares aninhados/cruzados. Antes, um `**Não compre**`
 * num box (box de divulgação/introCallout) vazava com asteriscos literais (260630).
 */
function applyInlineBold(html: string): string {
  return html.replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>");
}

// `countDoubleAsterisk`/`isUnpairedBoldMarker` (usados por `tokenizeInline`
// pra checar paridade de `**` colado a um link) moraram aqui até #7126 —
// extraídos pra `./shared/markdown-primitives.ts` (item 6 do plano do
// #3269) porque eram cópia byte-idêntica das versões em `inline-link.ts`,
// `lint-checks/callout-placement.ts` e `mensal/monthly-render.ts`.

/**
 * #3302: o LABEL de um link (`m[1]` cru, antes de esc/applyInlineBold) é
 * inteiramente envolto em `**...**`, sem `**` interno (`**Título**`, não
 * `**A**B**`)? Espelha o predicado `fullBold` já usado em
 * `renderIntroCallout` (linha ~397) para o mesmo formato. Usado só para
 * decidir se o wrap externo de bold-link deve ser omitido (o label já sai
 * `<strong>` via `applyInlineBold` dentro de `inlineLinkHtml`) — não afeta
 * se os `**` externos são CONSUMIDOS (isso continua governado por `boldLink`).
 */
function isLabelFullyBold(label: string): boolean {
  return /^\*\*[^*][\s\S]*\*\*$/.test(label) && !label.slice(2, -2).includes("**");
}

/**
 * Tokenizador inline compartilhado: varre `[label](url)` (destino com parênteses
 * balanceados), chamando `onText` nos segmentos de TEXTO e `onLink` em cada link.
 * Base de `processInlineLinks` (texto via esc+wordmark+bold) e de `renderBodyInline`
 * (texto via escText — preserva itálico/word-joiner do corpo). `s` já passa por
 * `unescapeMd` aqui; os callbacks recebem o segmento cru.
 *
 * #3220: `**[label](url)**` (negrito envolvendo um link) vazava como
 * asterisco literal — `onText` só casa `**...**` DENTRO do mesmo segmento de
 * texto, e o link quebra o texto em 2 segmentos, cada um com um `**` órfão
 * sem par. Tratado como sinal explícito do autor ("quero esse link em
 * negrito") — os `**` órfãos ao redor do link são consumidos e o `<a>`
 * resultante sai envolto em `<strong>`, em vez de vazar pro HTML final ou de
 * simplesmente descartar o negrito pedido.
 */
function tokenizeInline(
  s: string,
  onText: (seg: string) => string,
  onLink: (label: string, url: string) => string,
): string {
  const input = unescapeMd(s);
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
    // URL vazia (`[texto]()`) não é link — preserva o comportamento da regex
    // antiga (`[^)]+` exigia destino não-vazio) e evita emitir `<a href="">`.
    if (url.length === 0) {
      linkStart.lastIndex = j + 1;
      continue;
    }
    // #3220/#3280/#3284/#3316: `**` colado nos dois lados do link vira o
    // bold-wrap dele (`<strong><a>`), em vez de vazar `**` literal. A decisão
    // é pura e compartilhada com a mensal desde o #14056 (`decideBoldLinkFusion`,
    // `./shared/markdown-primitives.ts`); `trimUrl=true` mantém a semântica
    // da antiga `nextLinkStartIndex` daqui (reusava `findMarkdownLinks`).
    const fusion = decideBoldLinkFusion(input, lastIdx, m.index, j, true);
    const boldLink = fusion.fuse;
    const textBefore = fusion.textBefore;
    if (textBefore.length > 0) parts.push(onText(textBefore));
    const linkHtml = onLink(m[1], url);
    // #3302: quando o LABEL do link já é inteiramente bold (`**[**Título**](url)**`),
    // `onLink` (via `inlineLinkHtml`/`applyInlineBold`) já envolve o texto em
    // `<strong>` — sem este guard, o wrap externo do bold-link (`boldLink`
    // acima) duplicava o `<strong>` (`<strong><a><strong>Título</strong></a></strong>`).
    // Markup redundante mas não quebrava visualmente; o guard evita a duplicação
    // sem alterar a lógica de CONSUMO dos `**` externos (`lastIdx`/`linkStart.lastIndex`
    // abaixo seguem baseados em `boldLink`, não em `wrapBold` — os `**` externos
    // continuam sendo estruturalmente reconhecidos como bold-wrap do link).
    const wrapBold = boldLink && !isLabelFullyBold(m[1]);
    parts.push(wrapBold ? `<strong>${linkHtml}</strong>` : linkHtml);
    lastIdx = fusion.resumeAt;
    linkStart.lastIndex = lastIdx; // retoma a busca após o link (e o `**` de fechamento, se consumido)
  }
  if (lastIdx < input.length) parts.push(onText(input.substring(lastIdx)));
  return parts.join("");
}

// #2004: link inline sem font-weight:bold — só underline teal (decisão 2026-06-09).
// #recomendacao-leitura: EXCEÇÃO opt-in — se o rótulo vier com `**...**` (ex:
// `[**título**](url)`), o negrito é aplicado dentro do link. Links sem `**` no
// rótulo continuam sem negrito (comportamento #2004 preservado).
function inlineLinkHtml(label: string, url: string): string {
  return `<a href="${esc(url)}" style="${INLINE_LINK_STYLE}" target="_blank" rel="noopener noreferrer nofollow">${applyInlineBold(esc(label))}</a>`;
}

export function processInlineLinks(s: string): string {
  // #2532: wordmark só nos segmentos de TEXTO (não no label do link).
  // #3477: itálico (`*texto*`/`_texto_`) processado nos segmentos de texto —
  // antes, boxes de divulgação/callouts (que renderizam via este pipeline, não
  // `escText`) nunca convertiam itálico, mesmo com o marcador presente no MD.
  return tokenizeInline(
    s,
    // #12273: máscaras manuais dos ganhadores ainda expõem um domínio
    // linkificável. Quebra cada ponto só no texto, preservando hrefs/labels
    // explícitos e o U+200B que o editor eventualmente já inseriu.
    (seg) => applyInlineBold(applyBrandWordmark(processInlineItalics(esc(
      seg.replace(/((?:•{3,}|…|\*{3,})@)([\p{L}\p{N}-]+(?:\u200B?\.[\p{L}\p{N}-]+)+)/gu,
        (_match, mask: string, domain: string) => mask + domain.replace(/\u200B?\./g, "\u200B.")),
    )))),
    inlineLinkHtml,
  );
}

/**
 * #2665 follow-up: inline do CORPO de destaque — preserva o pipeline do escText
 * (itálico, word-joiner, wordmark) E renderiza links markdown `[label](url)`.
 * Antes, `renderBodyParasInner` usava escText puro, então um link no corpo do
 * destaque vazava como markdown literal (260630: `amazon.com.br/alexaplus`).
 */
function renderBodyInline(s: string): string {
  return tokenizeInline(s, escText, inlineLinkHtml);
}
