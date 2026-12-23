/**
 * workers/poll/src/jogar.ts (#3516)
 *
 * Página jogável STANDALONE do "É IA?" — fundação do EPIC #3514 ("jogo
 * público em diar.ia.br com ranking próprio, motor de divulgação"). Serve
 * `GET /jogar`: mostra o par A/B do dia (mesmas imagens já geradas pela
 * pipeline diária, `/img/img-{edition}-01-eia-{A|B}.jpg`), deixa o visitante
 * votar SEM assinatura/email, e credita o voto no leaderboard isolado do
 * brand `web` (mecânica de brand namespacing #1905 — zero código novo de
 * isolamento, `web` só precisou entrar em `BRAND_INFO`, ver lib.ts).
 *
 * Decisões de design (ver PR #3516 para a versão completa com rationale):
 *   1. Identidade anônima: token opaco (UUID) gerado e persistido
 *      client-side (localStorage + cookie, ver `renderJogarPageHtml`), NUNCA
 *      no servidor — sem endpoint novo de "criar sessão". O token vira um
 *      pseudo-email sintético (`anonEmailForToken`) que reusa 100% da infra
 *      de voto/score/nickname existente (`/vote`, `/set-name`) sem alterar
 *      NENHUMA linha de `vote.ts`/`index.ts` — o pseudo-email só precisa
 *      satisfazer `isValidVoteEmailFormat` (lib.ts), que já aceita qualquer
 *      string no formato `local@dominio.tld`.
 *   2. Par do dia: "hoje" em BRT (`todayAammddBrt`) — pela convenção D+1 do
 *      pipeline (CLAUDE.md), a edição datada de hoje é a que está sendo/foi
 *      publicada hoje. `?edition=AAMMDD` explícito sobrepõe (hook de
 *      extensão pro arquivo retroativo, #3519 — não implementado aqui, só o
 *      ponto de entrada).
 *   3. Gabarito/reveal: lido DIRETO do KV compartilhado (`correct:{edition}`,
 *      sem prefixo de brand) — mesmo padrão já usado por `handleImage`
 *      (/img/*, sempre env cru): é um FATO público sobre a edição/par de
 *      imagens, não dado de usuário do brand `web`. `scripts/close-poll.ts`
 *      foi estendido (#3516) para espelhar automaticamente o gabarito da
 *      diária pro brand `web` via `/admin/correct?brand=web` (best-effort,
 *      fail-soft) — então o fluxo `/vote?brand=web` já revela corretamente
 *      "acertou/errou" no dia seguinte ao close-poll da diária rodar, sem
 *      NENHUM passo manual novo no pipeline.
 *   4. Voto em si: reusa literalmente o endpoint `/vote` existente (mesmo
 *      padrão de `renderArchiveVoteHtml` em leaderboard-routes.ts — form GET
 *      com choice A/B) com `?brand=web` e SEM `sig` (merge-tag mode, o mesmo
 *      caminho sem-HMAC que Beehiiv/arquivo já usam) — zero mudança em
 *      `handleVote`.
 */
import type { Env } from "./index";
// #3520: `json`/`corsHeaders` (valores, não só tipo) — mesmo padrão de
// import circular já em produção em vote.ts (`import { hmacSign, hmacVerify,
// json, ... } from "./index"` + index.ts importa `handleVote` de volta de
// vote.ts). Seguro porque nenhum dos dois módulos usa o valor importado no
// top-level, só dentro de corpos de função executados em request-time
// (bindings vivos do ESM resolvem o ciclo).
import { corsHeaders, json, brandedNamespace } from "./index";
import {
  jsonForScript, // #16369
  AAMMDD_RE,
  BRAND_INFO,
  brandKvPrefix, // #4035: handleJogarSeqState precisa ler a chave vote:* BRANDED (web:vote:*)
  buildBrandSiteUrl, // #3978: href com UTM do funil "É IA?" → site (CTA + footers "Voltar")
  editionToMonthSlug, // #4443: agrupa as edições pedidas por mês pro agregado seq:{month}:{identity}
  formatEditionDate,
  htmlEscape,
  isValidVoteEmailFormat, // #3595: valida o pseudo-email recebido por /jogar/seq-state
  isValidWebToken, // #3976: /jogar/seq-state é exclusivo do brand `web` — token deve ser UUID v4
  leaderboardHref,
  lightboxScript, // #4007: script do lightbox de zoom — delegação de clique, reusado nas 5 superfícies (#4125 item 3: quiz incluído)
  MIN_VOTES_FOR_STATS_DISPLAY, // #4005: mesmo limiar de amostra do sufixo "X% acertaram" — reusado na ordem "por surpresa"
  renderBrandFooter,
  renderBrandShellStyles,
  renderLightboxMarkup, // #4007: markup do <dialog> de zoom
  renderLightboxStyles, // #4007: CSS do lightbox + badge de lupa
  renderSeoMeta,
  seqStateKvKey, // #4443: chave do agregado mensal seq:{month}:{identity}
  SUBSCRIBE_UTM_SOURCE, // #3978: fonte única de verdade movida pra lib.ts — reexportada abaixo por back-compat
  todayAammddBrt,
} from "./lib";
import { renderAnalyticsHead } from "../../../scripts/lib/shared/seo-meta.ts"; // #5498: container GTM
import { SIGNUP_FORM_FETCH_TIMEOUT_MS } from "../../../scripts/lib/site-home-page.ts"; // #6981: mesmo timeout do form da home (#6979) — reusa a constante em vez de escolher outro número
import { DS_COLORS, DS_FONTS } from "./ds-tokens.generated";
// #3517: share card pós-jogo — script de wiring dos botões (Web Share API +
// fallback copiar-link) reusado LITERALMENTE do mesmo helper que
// votePageHtml (index.ts) usa pro bloco renderizado direto, só com um
// container selector diferente. Rationale completo em share.ts.
// #3520: encodeQuizShareToken/renderQuizShareCardBlock — mesmo motor,
// payload/rotas próprios do quiz relâmpago (rationale em share.ts).
import { encodeQuizShareToken, renderQuizShareCardBlock, shareButtonScript, type QuizSharePayload } from "./share";
// #3519: arquivo de pares passados — reusa 100% da extração/agrupamento já
// construído pro arquivo retroativo do brand `diaria`/`clarice` (#2867/#3113,
// leaderboard-routes.ts) em vez de duplicar a lógica de listagem de edições
// fechadas. Único ponto novo aqui é o HREF de cada item: em vez da página de
// voto por e-mail (`renderArchiveVoteHtml`, arquivo "assinante"), o arquivo
// standalone linka pra `/jogar?edition={AAMMDD}` (identidade anônima, mesmo
// mecanismo do #3516) — mantendo a experiência sem-email consistente com o
// resto de `/jogar`. `leaderboard-routes.ts` importa de `./index`, que por
// sua vez importa `handleJogarPage`/`handleJogarArchivePage` deste arquivo —
// ciclo de 3 módulos já existente hoje entre index.ts↔leaderboard-routes.ts
// (via `export * from "./leaderboard-routes"` em index.ts) e comprovadamente
// seguro: nenhum dos três usa o valor importado no top-level do módulo, só
// dentro de corpos de função executados em request-time (bindings vivos do
// ESM resolvem o ciclo sem problema).
import { extractEditionsForYear, groupEditionsByMonth, listAllKeys } from "./leaderboard-routes";
// #4005: ordem "por surpresa" da sequência consulta a MESMA agregação que
// `/stats?edition=` já expõe publicamente (DO StatsCounter + espelho KV,
// #2223/#3115/#3261) — reusa `getSummedEditionStats` em vez de duplicar a
// leitura DO/KV aqui. Brand `diaria` (não `web`) deliberado: é a audiência
// que de fato vota todo dia (milhares de votos/edição) — o brand `web`
// isolado teria zero histórico pra qualquer edição jogada pela 1ª vez nesta
// sequência (problema do ovo-e-galinha: a própria feature que precisa da
// taxa é quem geraria os votos web, então nunca teria amostra suficiente no
// dia 1). Ver rationale completo em `reorderJogarSequenceBySurprise` abaixo.
import { getSummedEditionStats } from "./vote";
import { JOGAR_POSVOTO_UTM, QUIZ_POSVOTO_UTM } from "./utm-registry"; // #4041
// #4054: gate por rodada do caminho de fora — cookie de sessão (identidade
// pós-gate) + contador de rodadas jogadas (#4253 item 3) + a própria tela de gate.
import {
  ROUNDS_PLAYED_COOKIE,
  ROUNDS_NUDGE_INTERVAL,
  roundsHitNudgeThreshold,
  readWebSession,
  readWebSessionEmail,
  renderJogarGatePage,
  // #4578: caixa unificada do gate no pós-voto de /jogar?from=post-web —
  // ver rationale completo em web-gate.ts.
  renderJogarGateBoxBlock,
  jogarGateBoxScript,
} from "./web-gate";
import { parseCookieHeader } from "../../../scripts/lib/shared/session-cookie.ts";
// #4797: wordmark da marca (negrito + `.`/`.br` teal) em prosa corrida — módulo
// puro sem I/O, seguro de importar direto no bundle do Worker (mesmo padrão de
// `robots-txt.ts`, #4777 — ver docstring de `brand-wordmark.ts`).
import { applyBrandWordmark } from "../../../scripts/lib/shared/brand-wordmark.ts";

/** Brand fixo desta página — `/jogar` É o standalone, não um parâmetro. */
const JOGAR_BRAND = "web" as const;

/**
 * #3518: URL de assinatura da diária usada no CTA de conversão pós-voto do
 * jogo standalone (o passo de conversão do EPIC #3514). `diar.ia.br` — host
 * de marca canônico desde 260723 (#4059): o domínio passou pro Cloudflare e o
 * redirect PRESERVA a query string, então a premissa do #2613 (Registro.br
 * dropava a query e apagava o UTM) caiu. `utm_source=eia-standalone` segue a MESMA
 * convenção de medição já usada pra Clarice (`utm_source=clarice`) —
 * `count-subscriptions-by-utm.ts --source eia-standalone` mede quantos
 * assinantes vieram por este funil sem nenhum código novo (o script já
 * agrega por qualquer utm_source presente na subscription do Beehiiv).
 *
 * #3978: `SUBSCRIBE_UTM_SOURCE` mudou de declaração LOCAL pra reexport de
 * `lib.ts` (fonte única de verdade — `buildBrandSiteUrl`/`share.ts` também
 * precisam do mesmo valor). Reexportado aqui por back-compat: `subscribe.ts`
 * historicamente importa este binding de `./jogar`.
 */
export { SUBSCRIBE_UTM_SOURCE };
// #4041: valores vindos do registry espelhado (`./utm-registry`).
export const SUBSCRIBE_UTM_MEDIUM = JOGAR_POSVOTO_UTM.medium;
export const SUBSCRIBE_UTM_CAMPAIGN = JOGAR_POSVOTO_UTM.campaign;

/**
 * Pure (#3518): URL de assinatura com UTM fixo do funil do jogo. Sem
 * variante A/B — a issue sugere "copy A/B-ável (guardar variante no KV pra
 * medir)" como ideia de expansão; decisão conservadora aqui é 1 única
 * copy/URL fixa, já mensurável via `count-subscriptions-by-utm.ts`. A/B real
 * (persistir variante + KV) fica de follow-up caso o editor queira testar
 * cópias — fora do escopo desta issue [S].
 */
export function buildSubscribeUrl(): string {
  const params = new URLSearchParams({
    utm_source: SUBSCRIBE_UTM_SOURCE,
    utm_medium: SUBSCRIBE_UTM_MEDIUM,
    utm_campaign: SUBSCRIBE_UTM_CAMPAIGN,
  });
  return `https://diar.ia.br/?${params.toString()}`;
}

/**
 * Pure (#3589, rework do #3518): a "caixa do meio" pós-voto — decisão do
 * editor (review 260716, #3589 item 4): deixa de EMPURRAR assinatura (função
 * redundante com o form inline #3580, que já é a conversão primária) e passa
 * a convidar o visitante a CONHECER o projeto diar.ia.br — link pro site
 * (`BRAND_INFO.web.siteUrl`), NÃO pro subscribe do Beehiiv.
 *
 * `buildSubscribeUrl`/`SUBSCRIBE_UTM_SOURCE` acima NÃO foram removidos por
 * esta mudança — continuam em uso por dois outros callers que este rework
 * não toca: (a) `subscribe.ts` importa `SUBSCRIBE_UTM_SOURCE` como o
 * `utm_source` real do form inline (#3580) — a atribuição de conversões
 * `eia-standalone` continua idêntica; (b) `renderArchiveSubscribeReinforcement`
 * (arquivo, #3524) segue linkando pro subscribe Beehiiv — reforço de um
 * fluxo diferente (índice do arquivo, sempre visível, não gated por voto),
 * fora do escopo desta issue.
 *
 * `hidden` por padrão no HTML estático: revelado via JS só depois do
 * voto/rodada (nunca antes — mesma disciplina anti-spoiler do resto da
 * página). `target="_blank"` — não perder o estado do jogo ao navegar pro
 * site.
 *
 * #3978: href passa a carregar UTM (`buildBrandSiteUrl`, medium
 * "posvoto-cta") — antes ia pro site SEM parâmetro nenhum (achado #3978,
 * único CTA de saída do funil sem nenhuma medição).
 */
// ── #4030 (item 2): logo visual da diar.ia.br no topo da página do jogo ────
//
// Achado do editor ao jogar a versão deployada (260724): a única identidade
// de marca na página era textual — o kicker "É IA?" (nome do JOGO, não da
// diar.ia.br) + o rodapé mínimo `renderBrandFooter` (lib.ts, um link de texto
// puro "diar.ia.br"). Faltava a marca VISUAL — o wordmark serif ink+teal que
// aparece em todo o resto do produto (`data/brand/logo/logo.svg`, cópia
// local do design system canônico vjpixel/diaria-design).
//
// SVG inline (não `<img src>`/fetch externo — CSP do worker é restritiva e
// toda página aqui é HTML inline, mesmo padrão de `renderLightboxMarkup`/
// share.ts) com o wordmark oficial. A fonte real do asset é "Newsreader",
// mas #3111 já decidiu Georgia como o serif deste worker especificamente
// (ver ds-tokens.generated.ts) — a página nunca carregaria Newsreader mesmo,
// então o `<text>` usa `DS_FONTS.serif` (Georgia) em vez de hardcodear um
// font-family que nunca resolveria. Cores via DS_COLORS (ink/brand) —
// test/poll-ds-tokens.test.ts trava hex hardcoded neste arquivo.
//
// Escopo: só nas duas páginas que a issue #4030 nomeia (par único e
// sequência) — não em `/jogar/arquivo`/`/jogar/quiz` (fora do pedido do
// editor, menor blast radius).
export function renderJogarBrandLogoBlock(): string {
  const href = buildBrandSiteUrl(JOGAR_BRAND, "jogar-logo", "eia-jogar-logo");
  return `<a class="brand-logo-link" href="${htmlEscape(href)}" aria-label="${htmlEscape(BRAND_INFO[JOGAR_BRAND].name)}"><svg class="brand-logo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1180 240" preserveAspectRatio="xMidYMid meet" role="img" aria-hidden="true"><text x="590" y="120" text-anchor="middle" dominant-baseline="central" font-family="${DS_FONTS.serif}" font-weight="700" font-size="220"><tspan fill="${DS_COLORS.ink}">diar</tspan><tspan fill="${DS_COLORS.brand}">.</tspan><tspan fill="${DS_COLORS.ink}">ia</tspan><tspan fill="${DS_COLORS.brand}">.br</tspan></text></svg></a>`;
}

export function renderSubscribeCtaBlock(): string {
  const url = buildBrandSiteUrl(JOGAR_BRAND, "posvoto-cta", "eia-jogar-conhecer");
  return `<div id="jogar-subscribe-cta" class="subscribe-cta" hidden>
  <p class="subscribe-text">Quer entender o que a ${applyBrandWordmark("diar.ia.br")} faz? Conheça o projeto.</p>
  <a class="subscribe-btn" href="${htmlEscape(url)}" target="_blank" rel="noopener">Conhecer a diar.ia.br</a>
</div>`;
}

// ── CTA de assinatura do quiz relâmpago (#3579, divulgação — enhancement do
// #3520) ──────────────────────────────────────────────────────────────────
//
// UTM PRÓPRIO (medium/campaign distintos do CTA pós-voto de par único acima,
// mesma disciplina de "funil distingue origem" do #3524/#3521/#3518) — mede
// separadamente quantos assinantes vêm do quiz (várias rodadas, mais
// engajamento) vs. do jogo de par único. `utm_source` continua
// `eia-standalone` (mesma convenção de `count-subscriptions-by-utm.ts`).
// #4041: valores vindos do registry espelhado (`./utm-registry`).
export const QUIZ_SUBSCRIBE_UTM_SOURCE = QUIZ_POSVOTO_UTM.source;
export const QUIZ_SUBSCRIBE_UTM_MEDIUM = QUIZ_POSVOTO_UTM.medium;
export const QUIZ_SUBSCRIBE_UTM_CAMPAIGN = QUIZ_POSVOTO_UTM.campaign;

/**
 * Pure (#3579): URL de assinatura com UTM próprio do funil do quiz relâmpago
 * — mesmo destino (`diar.ia.br`, #4059) do `buildSubscribeUrl` (#3518), UTM
 * distinto pra medir o quiz separadamente.
 */
export function buildQuizSubscribeUrl(): string {
  const params = new URLSearchParams({
    utm_source: QUIZ_SUBSCRIBE_UTM_SOURCE,
    utm_medium: QUIZ_SUBSCRIBE_UTM_MEDIUM,
    utm_campaign: QUIZ_SUBSCRIBE_UTM_CAMPAIGN,
  });
  return `https://diar.ia.br/?${params.toString()}`;
}

/**
 * Pure (#3579): bloco HTML do CTA de assinatura no resultado final do quiz
 * relâmpago — copy própria do editor (review 260716), distinta do CTA
 * genérico pós-voto de par único (`renderSubscribeCtaBlock`). Enquadra as
 * imagens do quiz como o arquivo de edições passadas da diar.ia.br (o jogador
 * acabou de jogar vários pares de edições anteriores em sequência, contexto
 * que o CTA genérico não menciona) e convida pra assinatura. Mesmo `id`/
 * `class`/mecânica `hidden` de `renderSubscribeCtaBlock` — o JS do quiz
 * (`renderJogarQuizPageHtml`) já revela via `getElementById("jogar-subscribe-cta")`
 * em `showFinal()`, sem precisar de nenhuma mudança no script (anti-spoiler
 * preservado: nunca aparece antes do fim do quiz).
 */
export function renderQuizSubscribeCtaBlock(): string {
  const url = buildQuizSubscribeUrl();
  return `<div id="jogar-subscribe-cta" class="subscribe-cta" hidden>
  <p class="subscribe-text">Essas imagens são do arquivo de edições passadas da ${applyBrandWordmark("diar.ia.br")}. Quer receber notícias de IA, tutoriais pra usar no dia a dia e um par desses todo dia? Assine a ${applyBrandWordmark("diar.ia.br")} (grátis).</p>
  <a class="subscribe-btn" href="${htmlEscape(url)}" target="_blank" rel="noopener">Assinar a diar.ia.br</a>
</div>`;
}

// ── #3580: cadastro INLINE pós-jogo (nome + e-mail + opt-in → assina direto) ─
//
// Evolução do funil #3518 (que só linkava pro Beehiiv): o visitante assina a
// newsletter SEM sair da página, via `POST /jogar/subscribe` (ver subscribe.ts
// pro mecanismo/anti-abuso). COMPLEMENTA — não remove — o CTA-link do #3518
// (`#jogar-subscribe-cta`, contrato coberto por poll-jogar-cta-3518.test.ts):
// o form é a conversão primária (direta), o link continua como fallback pra
// quem prefere a página hospedada da Beehiiv. Mesma disciplina anti-spoiler:
// `hidden` no HTML estático, revelado via JS SÓ junto com o resultado do voto
// (nunca antes). Opt-in é o consentimento LGPD explícito; honeypot (`website`)
// é o campo invisível anti-bot.

/**
 * Pure (#3580): bloco do form de cadastro inline. `hidden` por padrão (mesma
 * disciplina do CTA-link). `novalidate` — a validação real é server-side
 * (subscribe.ts) + uma checagem leve no JS pra UX; não dependemos da validação
 * nativa do browser (inconsistente entre navegadores). Honeypot: `.signup-hp`
 * fica fora da tela via CSS + `aria-hidden` + `tabindex="-1"` + `autocomplete
 * ="off"` — humano nunca vê/preenche; bot que preenche é descartado no
 * servidor.
 */
/**
 * #4065: `hidden` (default `true`, comportamento pré-existente travado por
 * test/poll-jogar-inline-signup-3580.test.ts) — permite reusar o MESMO bloco
 * numa página que já renderiza o resultado server-side (ex: `/vote` pro
 * brand `clarice`, ver votePageHtml em index.ts), onde não há JS de reveal
 * pós-voto (a página inteira já É o pós-voto) — nesse caso o form entra
 * visível desde o primeiro render, sem a disciplina `hidden` que só faz
 * sentido em páginas com estado pré-voto (`/jogar`, `/jogar/quiz`).
 */
export function renderInlineSignupFormBlock(hidden: boolean = true): string {
  return `<form id="jogar-signup-form" class="signup-form"${hidden ? " hidden" : ""} novalidate>
  <p class="signup-text">Prefere direto? Assine aqui, sem sair da página.</p>
  <label class="signup-field"><span>Nome</span><input type="text" name="name" autocomplete="name" maxlength="100"></label>
  <label class="signup-field"><span>E-mail</span><input type="email" name="email" autocomplete="email" maxlength="254" required></label>
  <div class="signup-hp" aria-hidden="true"><label>Deixe em branco<input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>
  <label class="signup-optin"><input type="checkbox" name="optin" value="on"> Quero receber a ${applyBrandWordmark("diar.ia.br")} — notícias de IA + tutoriais + um par desses todo dia.</label>
  <button type="submit" class="signup-btn">Assinar a diar.ia.br (grátis)</button>
  <p class="signup-status" role="status" aria-live="polite" hidden></p>
</form>`;
}

/**
 * Pure (#3580): CSS do form inline — reusa o visual de `.subscribe-cta`
 * (fundo paperAlt, cantos arredondados) + campos/botão em tokens do DS
 * (test/poll-ds-tokens.test.ts trava hardcode). Fatorado numa função porque
 * as DUAS páginas (`/jogar` e `/jogar/quiz`) embutem o form e precisam do mesmo
 * bloco de estilo.
 */
export function renderInlineSignupFormStyles(): string {
  return `  /* #3580: form de cadastro inline pós-jogo */
  .signup-form { margin: 20px auto; padding: 18px 20px; background: ${DS_COLORS.paperAlt}; border-radius: 8px; max-width: 420px; text-align: left; }
  .signup-text { font-family: ${DS_FONTS.serif}; font-size: 1.05rem; margin: 0 0 14px 0; line-height: 1.4; }
  .signup-field { display: block; margin: 0 0 10px 0; font-size: 0.85rem; font-family: ${DS_FONTS.sans}; }
  .signup-field span { display: block; margin-bottom: 4px; font-weight: 600; }
  .signup-field input { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid ${DS_COLORS.rule}; border-radius: 4px; font-size: 1rem; font-family: ${DS_FONTS.sans}; color: ${DS_COLORS.ink}; background: ${DS_COLORS.paper}; }
  .signup-optin { display: block; margin: 4px 0 14px 0; font-size: 0.9rem; font-family: ${DS_FONTS.sans}; line-height: 1.4; }
  .signup-optin input { margin-right: 8px; }
  .signup-btn { display: block; width: 100%; box-sizing: border-box; padding: 12px 16px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border: none; border-radius: 4px; font-weight: 600; cursor: pointer; font-size: 1rem; font-family: ${DS_FONTS.sans}; }
  .signup-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .signup-status { margin: 10px 0 0 0; font-size: 0.9rem; font-family: ${DS_FONTS.sans}; }
  .signup-status.err { color: ${DS_COLORS.ink}; font-weight: 600; }
  .signup-status.ok { margin: 0; padding: 16px 18px; font-size: 1rem; font-weight: 700; line-height: 1.4; color: #fff; background: ${DS_COLORS.brand}; border-radius: 4px; display: flex; align-items: center; gap: 10px; }
  .signup-status.ok::before { content: "✓"; font-size: 1.25rem; line-height: 1; flex: none; }
  .signup-hp { position: absolute !important; left: -9999px !important; width: 1px; height: 1px; overflow: hidden; }
  /* #3975: nota "jogando como {email}" pós-identificação — mesma disciplina
     visual de .signup-status.ok (reusada aqui como classe base). */
  .identified-note { font-family: ${DS_FONTS.sans}; font-size: 0.9rem; margin: 12px auto; max-width: 420px; color: ${DS_COLORS.ink}; }
  .signup-note { font-size: 0.8rem; margin: 8px 0 0 0; color: ${DS_COLORS.ink}; font-family: ${DS_FONTS.sans}; }`;
}

// ── #3975: identidade por e-mail no leaderboard (form na tela final) ───────
//
// SUBSTITUI (nas telas de resultado do par único e da sequência — ver
// rationale completo em identify.ts) o form de assinatura inline standalone
// do #3580 (`renderInlineSignupFormBlock`/`inlineSignupScript`, ainda usados
// intocados por `/jogar/quiz`, que não credita voto real ao leaderboard —
// item 7 do rationale #3589 acima, "quiz relâmpago intocado"). Reusa as
// MESMAS classes CSS `.signup-*` (renderInlineSignupFormStyles) — só o
// conteúdo/campos e o endpoint (`/jogar/identify` em vez de
// `/jogar/subscribe`) mudam.

/**
 * Pure (#3975): bloco do form de identidade — nome/apelido + e-mail
 * (ambos `required`, ao contrário do form de assinatura #3580 onde só
 * e-mail é obrigatório) + checkbox de opt-in de newsletter (reusa o backend
 * do #3580 via identify.ts → subscribeToBeehiiv) + honeypot. `hidden` por
 * padrão — mesma disciplina anti-spoiler do resto de `/jogar` (revelado via
 * JS junto com o resultado, nunca antes do voto).
 *
 * #4030 (item 3): copy de abertura passou a nomear o valor da newsletter
 * explicitamente ("um par desses todo dia no seu e-mail") — antes só
 * mencionava o ranking, deixando a assinatura implícita só no checkbox de
 * opt-in abaixo (achado do editor 260724: nenhuma superfície da página tinha
 * um convite EXPLÍCITO de assinatura — `renderSubscribeCtaBlock` é a caixa
 * de "conheça o projeto", rework deliberado do #3589 item 4, ver
 * test/poll-jogar-cta-3518.test.ts, que trava esse texto NÃO empurrar
 * assinatura — por isso o convite explícito entra aqui, no form que já É o
 * mecanismo de assinatura real, em vez de reabrir aquela decisão).
 *
 * #4036 (item 5): copy do checkbox de opt-in reescrita — "grátis, seg-sex"
 * descrevia preço e frequência de uma coisa que quem chega por
 * compartilhamento nunca ouviu falar (não sabe o que É a diar.ia.br). Nova copy
 * nomeia o produto (newsletter de IA) + o que entrega + a frequência, na
 * mesma linha da tagline oficial ("5 minutos diários pra se manter
 * atualizado e usar melhor as IAs", #3695) — fonte de verdade do
 * posicionamento. `renderInlineSignupFormBlock` (form standalone do #3580,
 * usado só por `/jogar/quiz`) já tinha copy equivalente ("notícias de IA +
 * tutoriais + um par desses todo dia") e não foi tocado — página/funil
 * diferente. `renderSubscribeCtaBlock` (caixa de descoberta) também não foi
 * tocado — travado por test/poll-jogar-cta-3518.test.ts (#3589 item 4).
 *
 * #4316: `.signup-note` reescrita — a versão anterior ("Seu e-mail entra no
 * ranking público e sai do modo anônimo. Assinar a diar.ia.br é opcional, só se
 * você marcar a caixinha.") errava duas vezes. (1) O e-mail nunca é
 * renderizado no leaderboard — só o nome/nickname que a pessoa digita neste
 * form (`hasNickname ? nickname : masked`, leaderboard-routes.ts:136 e mais
 * 3 ocorrências; confirmado ao vivo via curl em produção). (2) "opcional"
 * era disclaimer redundante — o checkbox de opt-in já entra desmarcado por
 * padrão (LGPD art. 8º §1º), a caixa desmarcada JÁ comunica opcionalidade.
 * Cuidado ao editar de novo: não reintroduzir "nunca aparece" — o #4253
 * item 5 aumentou de propósito a truncagem do `maskEmail` de 3→5 chars para
 * reconhecimento, então o e-mail (mascarado) aparece por decisão do editor;
 * a copy afirma o NOME, não nega o e-mail em absoluto.
 */
export function renderIdentityFormBlock(): string {
  return `<form id="jogar-identity-form" class="signup-form" hidden novalidate>
  <p class="signup-text">Quer um par desses todo dia no seu e-mail? Deixe seu nome e e-mail: assine a ${applyBrandWordmark("diar.ia.br")} e entre no ranking.</p>
  <label class="signup-field"><span>Nome ou apelido</span><input type="text" name="name" autocomplete="name" maxlength="100" required></label>
  <label class="signup-field"><span>E-mail</span><input type="email" name="email" autocomplete="email" maxlength="254" required></label>
  <div class="signup-hp" aria-hidden="true"><label>Deixe em branco<input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>
  <label class="signup-optin"><input type="checkbox" name="optin" value="on"> Quero receber a ${applyBrandWordmark("diar.ia.br")} — newsletter gratuita com as novidades de IA e como usar melhor as IAs, 5 minutos por dia, seg-sex.</label>
  <button type="submit" class="signup-btn">Entrar no ranking</button>
  <p class="signup-note">No ranking você aparece pelo nome. O e-mail é usado como seu identificador. Marque a caixinha pra receber a ${applyBrandWordmark("diar.ia.br")}.</p>
  <p class="signup-status" role="status" aria-live="polite" hidden></p>
</form>
<p id="jogar-identified-note" class="identified-note" hidden></p>`;
}

/**
 * Pure (#3975): script (IIFE) do form de identidade. Reusado LITERALMENTE
 * pelas duas páginas (par único e sequência) — mesma disciplina de
 * `inlineSignupScript`. Além do wiring de submit, expõe `window.__jogarIdentify`
 * com um método `sync(anonEmail, edition)` — chamado pelo script PRINCIPAL de
 * cada página (`onChoice`/resultado do par único) depois de CADA revelação,
 * quando o jogador JÁ está identificado (localStorage tem
 * `eia_web_identified_email`): re-sincroniza o score da rodada que acabou de
 * jogar pra identidade já estabelecida, SEM reabrir o form nem pedir
 * confirmação de novo (`name` vazio → `mergeWebScores`/identify.ts preserva
 * o nickname já salvo). Fire-and-forget (`.catch(function(){})`) — nunca
 * bloqueia nem interfere no fluxo do jogo se falhar.
 */
export function identityFormScript(): string {
  return `<script>
(function () {
  var IDENTITY_KEY = "eia_web_identified_email";
  function getIdentifiedEmail() {
    try { return window.localStorage.getItem(IDENTITY_KEY); } catch (e) { return null; }
  }
  function setIdentifiedEmail(email) {
    try { window.localStorage.setItem(IDENTITY_KEY, email); } catch (e) {}
  }
  window.__jogarIdentify = {
    getIdentifiedEmail: getIdentifiedEmail,
    sync: function (anonEmail, edition) {
      var email = getIdentifiedEmail();
      if (!email || !anonEmail || typeof window.fetch !== "function") return;
      window.fetch("/jogar/identify?brand=web", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "", email: email, anonEmail: anonEmail, optin: false, edition: edition || "" })
      }).catch(function () {});
    }
  };

  var form = document.getElementById("jogar-identity-form");
  var note = document.getElementById("jogar-identified-note");
  if (!form) return;

  var identified = getIdentifiedEmail();
  if (identified) {
    form.hidden = true;
    if (note) { note.hidden = false; note.textContent = "Você está no ranking como " + identified + "."; }
    // NAO retorna aqui (#4031): o handler de submit (com preventDefault)
    // PRECISA ser atachado mesmo quando ja identificado. O early-return antigo
    // deixava o form (sem atributo action) sem handler — se qualquer caminho de
    // revelacao exibisse o form estando identificado (ex: showFinal rodando
    // antes de window.__jogarIdentify existir, ou o reveal do par unico), um
    // submit virava navegacao NATIVA (GET pra /jogar, sequencia volta ao par
    // 1 — bug reportado 260724). Com o handler sempre atachado, submeter um
    // e-mail novo re-identifica em vez de resetar o jogo.
  }

  var status = form.querySelector(".signup-status");
  function setStatus(msg, ok) {
    if (!status) return;
    status.hidden = false;
    status.textContent = msg;
    status.className = "signup-status" + (ok ? " ok" : " err");
  }
  function val(sel) { var el = form.querySelector(sel); return el ? el.value : ""; }
  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var name = (val('input[name="name"]') || "").trim();
    if (!name) { setStatus("Digite seu nome ou apelido.", false); return; }
    var email = (val('input[name="email"]') || "").trim();
    if (!email || email.indexOf("@") < 0) { setStatus("Digite um e-mail válido.", false); return; }
    var optinEl = form.querySelector('input[name="optin"]');
    var optin = !!(optinEl && optinEl.checked);
    var btn = form.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    setStatus("Enviando…", true);
    var anonEmail = window.__jogarSessionEmail || "";
    var edition = window.__jogarRepresentativeEdition || "";
    var payload = {
      name: name,
      email: email,
      optin: optin,
      anonEmail: anonEmail,
      edition: edition,
      website: val('input[name="website"]') || ""
    };
    if (typeof window.fetch !== "function") {
      setStatus("Seu navegador não suporta esse cadastro. Tente noutro navegador.", false);
      if (btn) btn.disabled = false;
      return;
    }
    window.fetch("/jogar/identify?brand=web", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      return res.json().then(function (d) { return { status: res.status, body: d }; }, function () { return { status: res.status, body: null }; });
    }).then(function (r) {
      if (r.status === 200 && r.body && r.body.ok && r.body.pending) {
        // #3996: histórico órfão detectado (e-mail já tem ranking sob outro
        // device/token) — merge fica pendente até o clique no link mágico
        // enviado por e-mail. NÃO chama setIdentifiedEmail/hidden aqui: o
        // merge ainda não aconteceu, então "jogando como {email}" seria
        // enganoso — o form continua visível pra permitir nova tentativa
        // (ex: digitar outro e-mail) enquanto a confirmação não chega.
        if (btn) btn.disabled = false;
        setStatus("Enviamos um e-mail de confirmação: clique no link pra migrar seu histórico e entrar no ranking.", true);
      } else if (r.status === 200 && r.body && r.body.ok) {
        setIdentifiedEmail(email);
        form.hidden = true;
        if (note) { note.hidden = false; note.textContent = "Pronto! Você está no ranking como " + email + "."; }
      } else if (r.status === 429) {
        setStatus("Muitas tentativas. Tente de novo mais tarde.", false);
        if (btn) btn.disabled = false;
      } else if (r.body && r.body.error === "nickname_taken") {
        setStatus("Esse apelido já está em uso. Escolha outro.", false);
        if (btn) btn.disabled = false;
      } else if (r.body && r.body.error === "invalid_name") {
        setStatus("Esse apelido não é permitido. Escolha outro.", false);
        if (btn) btn.disabled = false;
      } else {
        setStatus("Não deu pra entrar no ranking agora. Tente de novo.", false);
        if (btn) btn.disabled = false;
      }
    }).catch(function () {
      setStatus("Erro de conexão. Tente de novo.", false);
      if (btn) btn.disabled = false;
    });
  });
})();
</script>`;
}

/**
 * Pure (#3580): script (IIFE) que faz o wiring do submit do form inline —
 * intercepta o submit, valida leve (opt-in marcado + e-mail com `@`), POSTa
 * JSON pra `/jogar/subscribe` e mostra status inline. NÃO revela o form (a
 * revelação é feita pelas duas páginas junto com o resultado, mesma disciplina
 * do CTA-link). No-op se o form não existir. Reusado LITERALMENTE por
 * `/jogar` e `/jogar/quiz` (por isso é uma função — 1 fonte de verdade).
 *
 * #4065: `source` (default `""`, comportamento pré-existente preservado —
 * `""` cai no default `jogar` de `resolveSubscribeUtm` em subscribe.ts)
 * — repassado como campo `source` no corpo do POST, pra call sites que
 * precisam de UTM próprio (ex: `/vote?brand=clarice`, ver votePageHtml em
 * index.ts, que passa `"vote-clarice"` pra medir essa conversão separada do
 * cadastro inline de `/jogar`).
 */
export function inlineSignupScript(source: string = ""): string {
  return `<script>
(function () {
  var form = document.getElementById("jogar-signup-form");
  if (!form) return;
  var status = form.querySelector(".signup-status");
  function setStatus(msg, ok) {
    if (!status) return;
    status.hidden = false;
    status.textContent = msg;
    status.className = "signup-status" + (ok ? " ok" : " err");
  }
  function val(sel) { var el = form.querySelector(sel); return el ? el.value : ""; }
  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var optin = form.querySelector('input[name="optin"]');
    if (!optin || !optin.checked) { setStatus("Marque a caixinha de consentimento pra assinar.", false); return; }
    var email = (val('input[name="email"]') || "").trim();
    if (!email || email.indexOf("@") < 0) { setStatus("Digite um e-mail válido.", false); return; }
    var btn = form.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    setStatus("Enviando…", true);
    var payload = {
      name: (val('input[name="name"]') || "").trim(),
      email: email,
      optin: true,
      website: val('input[name="website"]') || "",
      source: ${jsonForScript(source)}
    };
    if (typeof window.fetch !== "function") {
      setStatus("Seu navegador não suporta o cadastro direto. Use o link de assinatura acima.", false);
      if (btn) btn.disabled = false;
      return;
    }
    // #6981: aborta o fetch depois de ${SIGNUP_FORM_FETCH_TIMEOUT_MS}ms e cai
    // no MESMO .catch() de erro de rede abaixo — sem isso, uma promise que
    // nunca resolve deixa "Enviando…" pendurado pra sempre, sem erro
    // visível. Mesma técnica de signupFormScript() (site-home-page.ts, #6979).
    var timeoutId = null;
    var controller = typeof window.AbortController === "function" ? new window.AbortController() : null;
    if (controller) {
      timeoutId = setTimeout(function () { controller.abort(); }, ${SIGNUP_FORM_FETCH_TIMEOUT_MS});
    }
    var fetchOpts = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    };
    if (controller) fetchOpts.signal = controller.signal;
    window.fetch("/jogar/subscribe", fetchOpts).then(function (res) {
      if (timeoutId) clearTimeout(timeoutId);
      return res.json().then(function (d) { return { status: res.status, body: d }; }, function () { return { status: res.status, body: null }; });
    }).then(function (r) {
      if (r.status === 200 && r.body && r.body.ok) {
        form.reset();
        setStatus(r.body.confirm === false ? "Pronto! Sua assinatura já está valendo." : "Pronto! Confira seu e-mail pra confirmar a assinatura.", true);
        var fields = form.querySelectorAll("input, button");
        for (var i = 0; i < fields.length; i++) { fields[i].disabled = true; fields[i].style.display = "none"; }
        if (status && status.scrollIntoView) status.scrollIntoView({ behavior: "smooth", block: "center" });
      } else if (r.status === 429) {
        setStatus("Muitas tentativas. Tente de novo mais tarde.", false);
        if (btn) btn.disabled = false;
      } else if (r.status === 503) {
        setStatus("Cadastro direto indisponível agora. Use o link de assinatura acima.", false);
        if (btn) btn.disabled = false;
      } else {
        setStatus("Não deu pra assinar agora. Confira o e-mail e tente de novo.", false);
        if (btn) btn.disabled = false;
      }
    }).catch(function () {
      if (timeoutId) clearTimeout(timeoutId);
      setStatus("Erro de conexão. Tente de novo.", false);
      if (btn) btn.disabled = false;
    });
  });
})();
</script>`;
}

/**
 * Pure (#3516): resolve a edição a ser jogada. `?edition=AAMMDD` explícito
 * (formato válido) tem prioridade — hook de extensão pro arquivo de pares
 * passados (#3519). Formato inválido/ausente → "hoje" em BRT.
 *
 * Nunca lança / nunca retorna algo que não seja AAMMDD válido — um param
 * malformado é ignorado silenciosamente em vez de gerar 400/500 numa página
 * pública de entrada (a página lida com "sem imagem pro par" no client via
 * `onerror` das `<img>`, não aqui).
 */
export function resolveJogarEdition(explicitEdition: string | null, now: Date): string {
  if (explicitEdition && AAMMDD_RE.test(explicitEdition)) return explicitEdition;
  return todayAammddBrt(now);
}

/**
 * Pure (#3516): pseudo-email sintético que representa a identidade anônima
 * do jogador. Formato `{token}@web.eia.diaria.local` — satisfaz
 * `isValidVoteEmailFormat` (lib.ts: `local@dominio.tld`, sem espaço/`@`/`:`
 * extra) sem exigir NENHUMA mudança em `handleVote`/`handleSetName`. `token`
 * já deve vir sanitizado (UUID v4 gerado client-side); validação real
 * acontece no `/vote` via `isValidVoteEmailFormat` (autoridade única —
 * pure aqui só monta a string, não valida).
 */
export function anonEmailForToken(token: string): string {
  return `${token}@web.eia.diaria.local`;
}

export interface JogarPageOptions {
  edition: string;
  /** true quando `correct:{edition}` já existe no KV compartilhado (poll fechado). */
  revealed: boolean;
  /** #4578: true quando a request chegou via `/jogar?...&from=post-web` — o
   * redirect de `/vote` (vote.ts) pra quem clicou no botão de voto na versão
   * WEB de um post (merge tag nunca resolvida ali). Troca o form de
   * identidade padrão (#3975) pela CAIXA UNIFICADA do gate
   * (`renderJogarGateBoxBlock`/`jogarGateBoxScript`, web-gate.ts) no
   * pós-voto — mesmo CTA-link (#3518) continua como fallback secundário nos
   * dois casos. Default `false` (comportamento pré-#4578 100% intacto para
   * quem chega sem esse parâmetro). */
  postWeb?: boolean;
}

/**
 * Pure (#3516): renderiza a página jogável. Mirror estrutural de
 * `renderArchiveVoteHtml` (leaderboard-routes.ts) — mesmo padrão de form GET
 * pro `/vote` existente, mesmas duas imagens A/B SEM rótulo (anti-gaming,
 * não revela qual é a IA antes do voto mesmo se o poll já fechou — o
 * resultado só aparece na página de `/vote` após votar, igual ao resto do
 * produto). Diferença: o `email` do form é um `<input type="hidden">`
 * preenchido via JS (token anônimo) em vez de um campo digitado pelo leitor.
 *
 * `revealed` só ajusta a cópia de apoio ("resultado sai quando o poll
 * fechar" vs "resultado aparece assim que você votar") — não muda o HTML do
 * form nem revela a resposta antes do clique.
 */
export function renderJogarPageHtml(opts: JogarPageOptions): string {
  const { edition, revealed, postWeb = false } = opts;
  const info = BRAND_INFO[JOGAR_BRAND];
  const imgA = `/img/img-${htmlEscape(edition)}-01-eia-A.jpg`;
  const imgB = `/img/img-${htmlEscape(edition)}-01-eia-B.jpg`;
  const dateLabel = htmlEscape(formatEditionDate(edition));
  const pageTitle = `É IA? — jogue e vote | ${info.name}`;
  const subCopy = revealed
    ? "Vote e veja na hora se acertou."
    : "Vote. O resultado sai assim que a enquete de hoje fechar.";
  const leaderboardLink = leaderboardHref(JOGAR_BRAND);
  const seoMeta = renderSeoMeta({
    title: pageTitle,
    description: `Duas imagens, uma gerada por IA. Adivinhe qual e entre no ranking público do É IA? — edição de ${dateLabel}.`,
    path: "/jogar",
    brand: JOGAR_BRAND,
  });

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${pageTitle}</title>
${seoMeta}
${renderAnalyticsHead()}
<style>
  /* #1936/#3111: design system canônico via ds-tokens.generated.ts — nunca
     hardcodear cor/fonte inline (test/poll-ds-tokens.test.ts trava isso). */
  body { font-family: ${DS_FONTS.sans}; font-size: 17px; max-width: 560px; margin: 40px auto; padding: 0 20px; text-align: center; color: ${DS_COLORS.ink}; background: ${DS_COLORS.paper}; }
  h1 { font-family: ${DS_FONTS.serif}; font-size: 1.5rem; margin-bottom: 4px; letter-spacing: -0.01em; }
  p.sub { color: ${DS_COLORS.ink}; font-size: 0.95rem; }
  .kicker { font-family: ${DS_FONTS.sans}; font-size: 0.72rem; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: ${DS_COLORS.ink}; margin: 0 0 12px 0; }
  .choices { display: flex; gap: 12px; margin: 20px 0; justify-content: center; flex-wrap: wrap; }
  .choice { flex: 1 1 240px; max-width: 260px; }
  /* #3607: aspect-ratio reserva o box na proporção 16:9 (800x450, mesma das
     imagens do É IA) ANTES do load — combinado com os atributos width/height
     nos <img> (reforço, cobre browser que ignora aspect-ratio), evita o
     colapso de altura que causava o layout shift reportado pelo editor. */
  .choice img { width: 100%; height: auto; aspect-ratio: 16 / 9; border-radius: 6px; display: block; background: ${DS_COLORS.paperAlt}; }
  .choice button { margin-top: 8px; width: 100%; padding: 10px 12px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border: none; border-radius: 4px; font-weight: 600; cursor: pointer; font-size: 1rem; font-family: ${DS_FONTS.sans}; }
  .choice button:disabled { opacity: 0.5; cursor: not-allowed; }
  a { color: ${DS_COLORS.ink}; text-decoration: underline; }
  .already { margin: 24px auto; padding: 16px 18px; background: ${DS_COLORS.paperAlt}; border-radius: 8px; font-size: 0.95rem; }
  .scroll-hint { display: none; }
  #jogar-form[hidden], #jogar-already[hidden], #jogar-result-slot[hidden], #jogar-subscribe-cta[hidden], #jogar-identity-form[hidden], #jogar-identified-note[hidden], #jogar-checking[hidden], #jogar-gate-box[hidden], #jogar-gate-box-note[hidden] { display: none; }
  /* #3983: "Conferindo…" — feedback imediato entre o clique e a resposta do
     /vote (fast-path do backend responde em dezenas de ms, mas a indicação
     visual evita a sensação de travamento em conexões mais lentas). */
  .checking-msg { font-family: ${DS_FONTS.sans}; font-size: 0.95rem; margin: 12px 0; color: ${DS_COLORS.ink}; }
  /* #3517: estilo do resultado + card de compartilhamento injetados no slot
     via JS (mesmas classes de renderShareCardBlock/votePageHtml, index.ts —
     duplicado aqui pois é um <style> inline separado, mesmo padrão do resto
     do worker: cada página inline o próprio CSS). */
  .result-msg { font-family: ${DS_FONTS.serif}; font-size: 1.3rem; line-height: 1.4; margin: 20px 0; }
  /* #3983: destaque visual da imagem correta no reveal — mesmas classes que
     votePageHtml (index.ts) já usa no /vote renderizado direto; duplicado
     aqui pelo mesmo padrão de CSS inline por página. */
  .result-images { display: flex; gap: 12px; margin: 20px 0; justify-content: center; flex-wrap: wrap; }
  .result-image { box-sizing: border-box; flex: 1 1 240px; max-width: 260px; padding: 8px; border: 2px solid transparent; border-radius: 8px; background: ${DS_COLORS.paper}; }
  .result-image.clicked { border-color: ${DS_COLORS.brand}; box-shadow: 0 0 0 2px rgba(0,160,160,.28); }
  .result-image img { width: 100%; height: auto; border-radius: 6px; display: block; }
  .result-image .label { font-family: ${DS_FONTS.sans}; font-size: 0.95rem; margin-top: 8px; color: ${DS_COLORS.ink}; font-weight: 600; }
  .result-image .you { display: inline-block; padding: 2px 8px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border-radius: 4px; font-size: 0.75rem; font-weight: 700; margin-left: 6px; }
  /* #3984: descrição + crédito da foto real (bloco injetado via DOMParser a
     partir da resposta de /vote, mesmas classes de votePageHtml/index.ts). */
  .eia-meta { margin: 16px auto; max-width: 420px; font-family: ${DS_FONTS.sans}; text-align: left; }
  .eia-meta-description { font-size: 0.95rem; margin: 0 0 6px 0; line-height: 1.5; }
  .eia-meta-credit { font-size: 0.82rem; margin: 0; color: ${DS_COLORS.ink}; }
  .share-card { margin: 24px auto; padding: 18px 20px; background: ${DS_COLORS.paperAlt}; border-radius: 8px; max-width: 420px; }
  .share-text { font-family: ${DS_FONTS.serif}; font-size: 1.05rem; margin: 0 0 14px 0; line-height: 1.4; }
  .share-actions { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
  .share-actions button { padding: 10px 16px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border: none; border-radius: 4px; font-weight: 600; cursor: pointer; font-size: 0.95rem; font-family: ${DS_FONTS.sans}; }
  /* #3518: CTA de assinatura pós-voto — mesmo padrão visual de .share-card
     (fundo paperAlt, cantos arredondados). Botão sólido em ink (não brand) —
     #3110 já documentou que ink+onInk é o único par que passa contraste AA
     (~15:1) pra botão de fundo cheio; brand/teal é só texto no DS. */
  .subscribe-cta { margin: 20px auto; padding: 18px 20px; background: ${DS_COLORS.paperAlt}; border-radius: 8px; max-width: 420px; }
  .subscribe-text { font-family: ${DS_FONTS.serif}; font-size: 1.05rem; margin: 0 0 14px 0; line-height: 1.4; }
  .subscribe-btn { display: inline-block; padding: 10px 20px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border-radius: 4px; text-decoration: none; font-weight: 600; font-size: 0.95rem; font-family: ${DS_FONTS.sans}; }
  /* #4030 (item 2): logo visual — link em volta do SVG, sem sublinhado
     (a régua .rule logo abaixo já separa a marca do conteúdo do jogo). */
  .brand-logo-link { display: block; width: 120px; margin: 0 auto 10px; }
  .brand-logo { display: block; width: 100%; height: auto; }
${renderInlineSignupFormStyles()}
  @media (max-width: 600px) {
    .choice { flex-basis: 100%; max-width: 100%; }
    .scroll-hint { display: block; width: 100%; margin: 2px 0 10px; font-size: 0.85rem; font-weight: 600; color: ${DS_COLORS.brand}; }
    .share-card { max-width: 100%; padding: 20px 18px; }
    .share-actions { flex-direction: column; }
    .share-actions button { width: 100%; padding: 14px 16px; font-size: 1.05rem; }
    .subscribe-cta { max-width: 100%; padding: 20px 18px; }
    .subscribe-btn { display: block; width: 100%; box-sizing: border-box; padding: 14px 16px; font-size: 1.05rem; }
    .signup-form { max-width: 100%; padding: 20px 18px; }
    .result-image { flex-basis: 100%; max-width: 100%; }
    .result-image .label { font-size: 1.05rem; }
  }
${renderLightboxStyles()}
${renderBrandShellStyles()}
</style>
</head>
<body>
${renderJogarBrandLogoBlock()}
<p class="kicker">É IA?</p>
<hr class="rule">
<h1>Qual imagem foi gerada por IA?</h1>
<p class="sub">${subCopy}</p>

<form id="jogar-form" action="/vote" method="GET">
  <input type="hidden" name="edition" value="${htmlEscape(edition)}">
  <input type="hidden" name="brand" value="${JOGAR_BRAND}">
  <input type="hidden" name="email" id="jogar-email" value="">
  <div class="choices" id="jogar-choices">
    <div class="choice"><img id="jogar-img-a" src="${imgA}" width="800" height="450" alt="Imagem A" loading="lazy"><button type="submit" name="choice" value="A">Essa é a IA</button></div>
    <p class="scroll-hint">↓ Veja também a Imagem B antes de decidir</p>
    <div class="choice"><img id="jogar-img-b" src="${imgB}" width="800" height="450" alt="Imagem B" loading="lazy"><button type="submit" name="choice" value="B">Essa é a IA</button></div>
  </div>
</form>
<!-- #3983: "Conferindo…" — revelado no clique, escondido de volta assim que
     o resultado chega (ou no fallback de navegação nativa, que descarta a
     página inteira). -->
<p class="checking-msg" id="jogar-checking" hidden>Conferindo…</p>
<!-- #3517: preenchido via JS (fetch a /vote + DOMParser) com o '.msg' de
     resultado + o bloco '#jogar-share-card' (mesma estrutura de
     renderShareCardBlock, share.ts) — sem sair da página. Fallback pra
     navegação nativa (window.location.href) em qualquer falha de rede.
     #3983: agora também injeta '.result-images' (destaque visual da imagem
     correta), reusando a mesma estrutura de votePageHtml (index.ts). -->
<div id="jogar-result-slot" hidden></div>
<div id="jogar-already" class="already" hidden></div>
<!-- #3975: form de identidade (nome/apelido + e-mail + opt-in de newsletter)
     — SUBSTITUI o form de assinatura inline standalone do #3580 nessa tela
     (uma superfície de conversão só: ranking primeiro, assinatura como
     opção no mesmo gesto — ver rationale em identify.ts). Revelado via JS
     junto com o resultado (mesma disciplina anti-spoiler). Vem ANTES do
     CTA-link (fallback #3518).
     #4578: quem chegou via /jogar?...&from=post-web (redirect de /vote, ver
     web-gate.ts) vê a CAIXA UNIFICADA do gate (#jogar-gate-box) no lugar
     deste form — o script de reveal abaixo resolve qual id observar a
     partir de postWeb, o resto da lógica não muda. -->
${postWeb ? renderJogarGateBoxBlock() : renderIdentityFormBlock()}
<!-- #3518: CTA de assinatura — estático (SEM dado de servidor, ao contrário
     do result-slot/share-card), revelado via JS junto com o resultado (voto
     novo OU repetido, ver script abaixo). Nunca antes do voto (mesma
     disciplina anti-spoiler do resto da página). Complementado pelo form
     inline acima (#3580) — segue como fallback pra página hospedada. -->
${renderSubscribeCtaBlock()}

<!-- #3589: link do arquivo removido daqui — /jogar (visão default, sem
     ?edition=) agora É a sequência do mês anterior; o par individual
     servido por esta função só existe pra ?edition= explícito (ver
     handleJogarPage). A rota /jogar/arquivo continua viva (é o arquivo do
     brand web em si), só não é mais auto-promovida em NENHUMA view web
     (issue #3589 item 3). Achado ao vivo 260801: a ponte clarice/#3524 que
     linkava aqui foi RETARGETADA pro arquivo da própria clarice
     (/leaderboard/{year}/arquivo?brand=clarice, ver votePageHtml em
     index.ts) — /jogar/arquivo hoje é só concern do brand web, não mais
     destino de ponte cross-brand nenhuma. -->
<p class="footer-links"><a href="${htmlEscape(buildBrandSiteUrl(JOGAR_BRAND, "jogar-voltar", "eia-jogar-voltar"))}">Voltar para a ${htmlEscape(info.name)}</a> &nbsp;|&nbsp; <a href="${leaderboardLink}">Ver ranking</a></p>
${renderBrandFooter(JOGAR_BRAND)}

<script>
(function () {
  // #3516: par de hoje pode ainda não estar pronto (pipeline roda ao longo
  // do dia) — se QUALQUER uma das duas imagens falhar, substitui o bloco
  // inteiro por um aviso em vez de deixar o leitor votando às cegas com um
  // ícone de imagem quebrada. Simétrico nas duas (onerror antes só cobria a
  // imagem A).
  var choicesFailed = false;
  function onImgError() {
    if (choicesFailed) return;
    choicesFailed = true;
    var choices = document.getElementById("jogar-choices");
    if (choices) choices.innerHTML = "<p>O par de hoje ainda não está pronto — volte mais tarde.</p>";
  }
  var imgA0 = document.getElementById("jogar-img-a");
  var imgB0 = document.getElementById("jogar-img-b");
  if (imgA0) imgA0.addEventListener("error", onImgError);
  if (imgB0) imgB0.addEventListener("error", onImgError);

  // #3516: identidade anônima — token opaco (UUID) em localStorage + cookie
  // (fallback pra navegadores/config com localStorage bloqueado). Gerado UMA
  // vez no primeiro voto/visita, reusado sempre. NUNCA enviado a nenhum
  // servidor além deste Worker (via o pseudo-email do /vote); sem PII.
  var STORAGE_KEY = "eia_web_token";
  var COOKIE_KEY = "eia_web_token";

  function readCookie(name) {
    var m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
    return m ? decodeURIComponent(m[1]) : null;
  }
  function writeCookie(name, value) {
    var oneYear = 365 * 24 * 60 * 60;
    document.cookie = name + "=" + encodeURIComponent(value) + "; path=/; max-age=" + oneYear + "; SameSite=Lax";
  }
  function uuid() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    // Fallback pra navegador sem crypto.randomUUID — não precisa de
    // qualidade criptográfica (é só um id opaco de dedup/leaderboard, não
    // segredo), só unicidade prática.
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }
  function getOrCreateToken() {
    var t = null;
    try { t = window.localStorage.getItem(STORAGE_KEY); } catch (e) {}
    if (!t) t = readCookie(COOKIE_KEY);
    if (!t) {
      t = uuid();
      try { window.localStorage.setItem(STORAGE_KEY, t); } catch (e) {}
      writeCookie(COOKIE_KEY, t);
    } else {
      try { window.localStorage.setItem(STORAGE_KEY, t); } catch (e) {}
      writeCookie(COOKIE_KEY, t);
    }
    return t;
  }

  var edition = ${jsonForScript(edition)};
  var token = getOrCreateToken();
  var email = token + "@web.eia.diaria.local";
  var emailInput = document.getElementById("jogar-email");
  if (emailInput) emailInput.value = email;
  // #3975: expostos pro identityFormScript ler no submit do form de
  // identidade (window.__jogarSessionEmail = pseudo-email desta sessão
  // anônima; window.__jogarRepresentativeEdition = edição votada, usada
  // pelo servidor pra derivar o monthSlug do índice mensal a migrar).
  try { window.__jogarSessionEmail = email; window.__jogarRepresentativeEdition = edition; } catch (e) {}

  // #3516: "já votou" é só UX local (evita re-clique confuso) — a
  // deduplicação REAL/autoritativa continua no Durable Object VoteDedup do
  // Worker (mesma garantia de qualquer outro brand). Se o localStorage for
  // limpo, o pior caso é o Worker mostrar "já votou" na página de resultado
  // (nenhuma escrita duplicada acontece).
  var votedKey = "eia_web_voted_" + edition;
  var already = null;
  try { already = window.localStorage.getItem(votedKey); } catch (e) {}
  var form = document.getElementById("jogar-form");
  var alreadyBox = document.getElementById("jogar-already");
  // #3518: CTA de assinatura — revelado junto com QUALQUER resultado (voto
  // novo abaixo, ou já-votou aqui). Bloco é estático (sem dado de servidor),
  // então só precisa desescondê-lo — nenhum fetch/injeção extra.
  var subscribeCta = document.getElementById("jogar-subscribe-cta");
  // #3975: form de identidade — revelado junto com o CTA-link, mesma
  // disciplina anti-spoiler (nunca antes do voto). Lido 1x, reusado nos 2
  // caminhos (voto novo e já-votou). Se o jogador já está identificado
  // (identityFormScript já escondeu o form e mostrou a nota "jogando como"),
  // o re-sync silencioso mantém o score em dia sem reabrir nada.
  // #4578: quem chegou via ?from=post-web vê a caixa unificada do gate
  // (#jogar-gate-box, web-gate.ts) NO LUGAR deste form — id resolvido
  // server-side pra que o resto deste bloco (reveal/hide/sync, idêntico nos
  // 2 casos) não precise saber qual dos dois foi renderizado.
  var identityForm = document.getElementById(${jsonForScript(postWeb ? "jogar-gate-box" : "jogar-identity-form")});
  // #3975: identityFormScript já escondeu o form + mostrou "jogando como
  // {email}" no load da página SE o jogador já está identificado — não
  // reabrir o form nesse caso, só disparar o re-sync silencioso (sync() é
  // no-op se não houver e-mail identificado, ver identityFormScript).
  //
  // Achado do editor (260724): esta checagem NÃO pode ler
  // window.__jogarIdentify.getIdentifiedEmail() — a tag <script> de
  // identityFormScript() vem DEPOIS desta (ver final do arquivo HTML),
  // então window.__jogarIdentify ainda não existe no momento em que este
  // script corre sua parte síncrona (aqui e na branch "já votou" logo
  // abaixo). Resultado real: alreadyIdentified ficava SEMPRE undefined
  // nesses 2 pontos, e o form de identidade era reaberto (hidden=false)
  // mesmo pra quem já tinha se identificado — MAS o listener de submit
  // dele nunca foi anexado (identityFormScript, rodando depois, viu
  // corretamente "já identificado" e retornou cedo sem attachar o
  // listener) — resultado: form visível e clicável, porém sem JS
  // interceptando o submit, caindo no submit NATIVO do form (sem
  // action/method — navega pra ?name=...&email=...&website= na própria
  // URL, sem chamar /jogar/identify, sem nenhuma mensagem de erro/sucesso).
  // Fix: ler localStorage diretamente aqui — não depende de qual <script>
  // rodou primeiro.
  function isIdentifiedLocally() {
    try { return window.localStorage.getItem("eia_web_identified_email"); } catch (e) { return null; }
  }
  if (already && form && alreadyBox) {
    form.hidden = true;
    alreadyBox.hidden = false;
    alreadyBox.textContent = "Você já votou na edição de hoje (escolha: " + already + "). Resultado na página do seu voto ou no ranking.";
    if (subscribeCta) subscribeCta.hidden = false;
    if (identityForm && !isIdentifiedLocally()) identityForm.hidden = false;
    if (window.__jogarIdentify) window.__jogarIdentify.sync(email, edition);
  } else if (form) {
    // #3517/#3983: intercepta o submit — em vez de deixar o browser navegar
    // pro /vote (comportamento nativo do form GET), busca a mesma URL via
    // fetch e injeta o resultado (mensagem + destaque visual da imagem
    // correta + card de compartilhamento) no slot reservado, sem sair de
    // /jogar. Falha de rede, 429 ou 5xx (#16430): mantém o form e pede nova
    // tentativa (dedup no servidor cobre o retry). Navegação nativa só sem
    // fetch/DOMParser ou quando a resposta veio e não deu pra montar.
    // #3983: os botões são desabilitados e um indicador "Conferindo…" aparece
    // no clique — o /vote responde em dezenas de ms agora (fast-path do
    // backend, ver vote.ts), mas o indicador evita a sensação de travamento
    // em conexões mais lentas.
    var checkingEl = document.getElementById("jogar-checking");
    var roundCounted = false; // nova tentativa não conta rodada de novo
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var choice = ev.submitter && ev.submitter.value;
      // Safety net: um <button type="submit"> sempre tem 'value', mas se o
      // browser não expuser 'ev.submitter' (API relativamente recente),
      // preferimos a navegação nativa garantida a silenciosamente não votar.
      if (!choice) { form.submit(); return; }
      try { window.localStorage.setItem(votedKey, choice); } catch (e) {}
      // #4054/#4253 item 3: incrementa o contador de rodadas jogadas — cookie
      // NÃO-httponly (o servidor só PRECISA saber o valor, não confia nele
      // como prova de identidade nenhuma; ver rationale em web-gate.ts). 1
      // ano de validade. Sem tentar checar sessão aqui (é HttpOnly, JS não
      // consegue ler) — se o jogador já está logado, o servidor ignora este
      // cookie (a checagem de sessão válida tem prioridade, ver handleJogarPage).
      if (!roundCounted) {
        roundCounted = true;
        try {
          var roundsPlayed = (parseInt(readCookie(${jsonForScript(ROUNDS_PLAYED_COOKIE)}), 10) || 0) + 1;
          writeCookie(${jsonForScript(ROUNDS_PLAYED_COOKIE)}, String(roundsPlayed));
        } catch (e) {}
      }

      var choiceButtons = form.querySelectorAll('button[type="submit"]');
      for (var bi = 0; bi < choiceButtons.length; bi++) choiceButtons[bi].disabled = true;
      if (checkingEl) checkingEl.hidden = false;

      var params = new URLSearchParams();
      params.set("edition", edition);
      params.set("brand", ${jsonForScript(JOGAR_BRAND)});
      params.set("email", email);
      params.set("choice", choice);
      var voteUrl = "/vote?" + params.toString();
      var resultSlot = document.getElementById("jogar-result-slot");

      function fallbackNativeNav() { window.location.href = voteUrl; }

      // #16430: 429, 5xx ou falha de rede não confirmam o voto. Remove a marca
      // "já votou", reabilita os botões e mantém o form pra tentar de novo.
      // #16497: só na falha de rede entra o link pro /vote (fetch bloqueado
      // com navegação livre); em 429/5xx a navegação cairia no mesmo erro.
      function retryableFail(networkFailure) {
        try { window.localStorage.removeItem(votedKey); } catch (e) {}
        for (var ri = 0; ri < choiceButtons.length; ri++) choiceButtons[ri].disabled = false;
        if (checkingEl) checkingEl.hidden = true;
        var alt = networkFailure ? ' Ou <a href="' + voteUrl + '">vote por aqui</a>.' : "";
        resultSlot.innerHTML = '<p class="result-msg">Não deu pra confirmar seu voto agora. Tente de novo em um minuto.' + alt + '</p>';
        resultSlot.hidden = false;
      }
      var gotResponse = false;

      if (!resultSlot || typeof window.fetch !== "function" || typeof DOMParser === "undefined") {
        fallbackNativeNav();
        return;
      }

      resultSlot.hidden = true;
      fetch(voteUrl).then(function (res) {
        if (res.status === 429 || res.status >= 500) return null;
        return res.text();
      }).then(function (html) {
        if (html === null) { retryableFail(false); return; }
        gotResponse = true;
        var parsed = new DOMParser().parseFromString(html, "text/html");
        var msgEl = parsed.querySelector(".msg");
        var imagesEl = parsed.querySelector(".result-images");
        // #3984: descrição + crédito da foto real — mesma técnica de extração
        // de imagesEl/shareCardEl (DOMParser sobre o HTML retornado por
        // /vote), bloco ausente quando a edição não tem eiameta gravado
        // (fallback silencioso, nada quebra).
        var eiaMetaEl = parsed.querySelector("#jogar-eia-meta");
        var shareCardEl = parsed.querySelector("#jogar-share-card");
        if (!msgEl && !shareCardEl) { fallbackNativeNav(); return; }
        var out = "";
        if (msgEl) out += '<p class="result-msg">' + msgEl.innerHTML + "</p>";
        if (imagesEl) out += imagesEl.outerHTML;
        if (eiaMetaEl) out += eiaMetaEl.outerHTML;
        if (shareCardEl) out += shareCardEl.outerHTML;
        if (checkingEl) checkingEl.hidden = true;
        resultSlot.innerHTML = out;
        resultSlot.hidden = false;
        form.hidden = true;
        // #3518: CTA de assinatura — revelado junto com o resultado do voto
        // NOVO (mesmo timing do share card acima).
        if (subscribeCta) subscribeCta.hidden = false;
        // #3975: form de identidade — mesmo timing/guard do caminho "já
        // votou" acima (não reabre se já identificado; sync sempre tentado).
        if (identityForm && !isIdentifiedLocally()) identityForm.hidden = false;
        if (window.__jogarIdentify) window.__jogarIdentify.sync(email, edition);
      }).catch(function () {
        // Resposta já recebida e erro ao montar o resultado: navega nativo.
        if (gotResponse) fallbackNativeNav();
        else retryableFail(true);
      });
    });

    // #3517: delegação de clique pro(s) botão(ões) de compartilhamento
    // injetado(s) dinamicamente acima — mesmo script reusado por votePageHtml
    // (index.ts) pro card renderizado direto em /vote, ver share.ts.
  }
})();
</script>
${shareButtonScript("#jogar-result-slot")}
${postWeb ? jogarGateBoxScript() : identityFormScript()}
${renderLightboxMarkup()}
${lightboxScript()}
</body>
</html>`;
}

// ── #3589: /jogar VIRA a sequência do mês anterior ──────────────────────────
//
// Rework do EPIC #3514 — feedback do editor no review do deploy (260716):
// o modelo mental final dos 3 É IAs distingue diário (email, 1 par/dia),
// mensal (email/clarice, vota meses anteriores) e WEB (ação RELÂMPAGO,
// divulgada em momentos específicos — NUNCA "o par de hoje"). O web é
// SEMPRE uma sequência: os pares do MÊS COMPLETO ANTERIOR, jogados em
// ordem, com % de acerto + entrada no leaderboard MENSAL (`BRAND_INFO.web`
// já é `leaderboardPeriod: "month"` desde #3516 — zero mudança ali).
//
// Decisões de design (ver PR #3589 para rationale completo):
//
//   1. **Mecânica reaproveitada do quiz relâmpago (#3520)**: mesmo shell de
//      rodadas sequenciais (`renderJogarQuizPageHtml`) — progress bar, 1 par
//      por vez, resultado de rodada, tela final com share. DIFERENÇA
//      CRÍTICA: o quiz (`/jogar/quiz`) é 100% client-side/sem side-effect
//      (não grava no KV, não conta pro ranking — ver header de share.ts) —
//      a sequência da issue #3589 PRECISA contar pro leaderboard mensal
//      ("entra no ranking"), então cada rodada AQUI chama o `/vote` REAL
//      (mesmo endpoint que o par único sempre usou), com o mesmo token
//      anônimo (`anonEmailForToken`) reusado em todas as rodadas — cada
//      edição do mês vira um voto de verdade, dedup/streak/score
//      inalterados (mesmo DO VoteDedup, mesmo `score:{email}` do resto do
//      produto).
//
//   2. **Fonte dos pares**: `correct:{edition}` do MÊS DE CONTEÚDO anterior
//      ao mês corrente (BRT) — reusa o mesmo filtro de forma/futuro de
//      `extractEditionsForYear` (leaderboard-routes.ts, #2867/#3519), só
//      recortado pelo mês em vez do ano inteiro. Ordem CRESCENTE
//      (cronológica) — joga-se a sequência na ordem em que foi publicada.
//
//   3. **Streak (#3522) — decisão "rethink" (avaliado, não removido do
//      backend)**: o streak (`score:{email}.streak`) já é calculado com a
//      MESMA cadência "month" pra diaria/web (`nextWeekdayAammdd`) — como a
//      sequência aqui vota em ordem cronológica através de dias úteis
//      consecutivos, o streak semanticamente CONTINUA correto (cada edição
//      É o próximo dia útil da anterior, dentro do mês) — mesmo mecanismo
//      já validado pelo brand `web` jogando o arquivo edição-a-edição
//      (test/poll-streak-3522.test.ts, describe "streak via /vote — brand=
//      web"). O que MUDARIA de sentido é EXIBIR "🔥 N dias seguidos" depois
//      de uma sequência inteira jogada numa única sentada (o texto sugere
//      cadência diária real de uso, não replay em lote). Resolução: o
//      backend/KV não muda (zero risco pro resto do produto que depende de
//      streak) — a UI da sequência simplesmente NÃO exibe o texto bruto de
//      `.msg` por rodada (mesmo padrão que o quiz relâmpago JÁ usa — o quiz
//      nunca mostrou streak/stats, mesmo antes desta issue), evitando a
//      leitura confusa sem tocar no modelo de dados. Se o editor quiser
//      reconsiderar streak no nível de dado (não só de exibição) pro brand
//      web, é um follow-up isolado (P3, cosmético/produto).
//
//   4. **Caixa do meio → descoberta** (item 4 da issue): `renderSubscribeCtaBlock`
//      (rework do #3518, ver acima) já muda pra convite "conhecer o
//      projeto" — reusado aqui sem alteração adicional.
//
//   5. **Par único preservado só via `?edition=` explícito** (não é mais o
//      default): a ponte clarice→arquivo (#3524/#3578, `votePageHtml` linka
//      "Jogar edições passadas" pra `/jogar/arquivo`, que por sua vez linka
//      pra `/jogar?edition=X`) continua funcionando sem nenhuma mudança —
//      `renderJogarPageHtml`/`resolveJogarEdition` seguem intactos, só não
//      são mais o comportamento DEFAULT de `GET /jogar` sem parâmetro.
//
//   6. **`/jogar/arquivo` NÃO foi deletado** — desvio deliberado e
//      documentado da issue #3589 item 3 ("deletar /jogar/arquivo... rota
//      some"). A issue escopa as mudanças "só brand web" — mas o MESMO
//      route é o destino da ponte clarice→arquivo (#3524/#3578, reconfirmada
//      pelo editor no MESMO dia 260716 desta issue, ver
//      test/eia-cross-canal-3524.test.ts). Deletar a rota quebraria essa
//      ponte silenciosamente — regressão não-documentada de uma feature
//      fora do escopo desta issue. Resolução original (#3589): a rota
//      continua servindo (compat com a ponte clarice), mas deixa de ser um
//      "feature web" auto-promovido — nenhuma view web linkaria mais pra
//      ela.
//
//      #4008 item 7 (260724, MESMO dia da rodada de UX #4005/#4006/#4007
//      que motivou esta issue): decisão revertida — o rodapé da SEQUÊNCIA
//      (`renderJogarSequencePageHtml`, a experiência DEFAULT de `/jogar`
//      desde #3589) volta a linkar "Jogar edições passadas" pra
//      `/jogar/arquivo`. Motivação do editor: quem termina a sequência (ou
//      chega pelo #seq-final, tela de placar) quer mais conteúdo — sem
//      caminho nenhum de volta pro arquivo, esse desejo não tinha saída.
//      Escopo da reversão: SÓ o rodapé de `renderJogarSequencePageHtml`
//      (linha do footer-links logo abaixo do bodyHtml). `renderJogarPageHtml`
//      (o par ÚNICO via `?edition=` explícito, ponte clarice) NÃO ganhou o
//      link de volta — aquela página é estritamente a ponte de e-mail, sem
//      conceito de "tela final"/progressão, e #3589 item 5 documenta que ela
//      já tem seu próprio caminho de entrada (não precisa de saída pro
//      arquivo, só de volta pro site via "Voltar").
//
//      #4030 item 1 (260724, MESMO dia — 3ª volta): o editor jogou a versão
//      deployada de #4008 item 7 e pediu pra tirar o link de novo. Rodapé da
//      sequência volta a NÃO linkar "Jogar edições passadas" — ver a remoção
//      no footer-links logo abaixo do bodyHtml. `/jogar/arquivo` continua
//      vivo de qualquer forma, só não é mais auto-promovido em NENHUMA view
//      web — de volta ao estado original de #3589.
//
//      Achado ao vivo 260801 (supersede itens 5/6 acima): a ponte
//      clarice→arquivo descrita nos itens 5/6 (`votePageHtml` linkando
//      "Jogar edições passadas" pra `/jogar/arquivo`) foi RETARGETADA — o
//      botão de `votePageHtml` (clarice) agora linka pro arquivo da própria
//      clarice (`/leaderboard/{year}/arquivo?brand=clarice`, via
//      `archiveHref`, ver index.ts). `/jogar/arquivo` deixou de ser destino
//      de qualquer ponte cross-brand; é puramente o arquivo do brand `web`
//      hoje. A justificativa original de "não deletar a rota" (item 6) segue
//      válida por outro motivo — o brand web ainda usa a própria rota — só o
//      motivo mudou.
//
//   7. **`/jogar/quiz` intocado**: mecanismo distinto e complementar (casual,
//      random, sem crédito de leaderboard) — a sequência oficial da issue
//      #3589 não o substitui nem reusa sua rota, só o PADRÃO de UI/JS.
//
//   8. **Embed (#3521) intocado**: widget pra parceiros (Clarice.ai) segue
//      mostrando o par de HOJE (`resolveJogarEdition`, ainda exportado e
//      usado por `embed.ts`) — produto/superfície diferente (iframe de
//      terceiro), fora do escopo desta issue. Decisão: não mudar (a issue
//      pede pra "avaliar" — avaliado, mantido como está; rework do embed
//      pra sequência é follow-up isolado se o editor quiser).

/**
 * Pure (#3589): mês de CONTEÚDO anterior ao "hoje" (BRT), como `{yy, mm}`
 * (2 dígitos cada, mesma convenção AAMMDD). Usado só pra resolver a
 * sequência default de `/jogar` — nunca lança (entrada sempre um `Date`
 * válido).
 */
export function resolvePreviousCalendarMonth(now: Date): { yy: string; mm: string } {
  const today = todayAammddBrt(now);
  const yy = parseInt(today.slice(0, 2), 10);
  const mm = parseInt(today.slice(2, 4), 10);
  let prevMonth = mm - 1;
  let prevYearFull = 2000 + yy;
  if (prevMonth < 1) {
    prevMonth = 12;
    prevYearFull -= 1;
  }
  return { yy: String(prevYearFull % 100).padStart(2, "0"), mm: String(prevMonth).padStart(2, "0") };
}

/**
 * Pure (#3589): edições AAMMDD FECHADAS (gabarito definido) do mês de
 * CONTEÚDO imediatamente anterior a "hoje" (BRT), em ordem CRESCENTE
 * (cronológica — a ordem em que a sequência é jogada). Reusa
 * `extractEditionsForYear` (leaderboard-routes.ts, #2867/#3519) pra herdar
 * o mesmo filtro de forma AAMMDD + exclusão de edição futura, recortando
 * pelo mês depois (a função original filtra só por ano). `correctKeyNames`
 * já deve vir da listagem `correct:*` do KV (caller decide o prefixo —
 * `handleJogarPage` usa o prefixo do mês pra economizar I/O de list).
 */
export function resolveJogarSequenceEditions(correctKeyNames: string[], now: Date = new Date()): string[] {
  const { yy, mm } = resolvePreviousCalendarMonth(now);
  const yearEditions = extractEditionsForYear(correctKeyNames, `20${yy}`, now); // DESC, já filtra forma/futuro
  return yearEditions.filter((ed) => ed.slice(2, 4) === mm).sort(); // ASC — ordem de jogo
}

// ── #4005: ordem "por surpresa" ──────────────────────────────────────────────
//
// Achado da revisão de UX 260724: o visitante frio dá 3-5 rodadas de atenção
// antes de decidir se fica — abrir a sequência com o par mais FÁCIL (maior
// taxa de acerto) esfria esse investimento inicial. Abrir com os pares de
// MENOR taxa de acerto ("uau, errei!") fisga. `reorderJogarSequenceBySurprise`
// é o gêmeo puro/testável desta reordenação — `handleJogarPage` busca a
// amostra real (`fetchSequenceAccuracy`, I/O) e delega a decisão pra cá.

/** Amostra de acerto de UMA edição, já resolvida (total + correct_count). */
export interface EditionAccuracy {
  total: number;
  correct_count: number;
}

/**
 * #4005: mesmo limiar de `MIN_VOTES_FOR_STATS_DISPLAY` (lib.ts, #3523) —
 * amostra pequena demais pra confiar na taxa de acerto pra decidir ordem
 * (edição recém-fechada, poucos votantes) tem exatamente o mesmo problema
 * estatístico que motivou aquele limiar. Reusado, não reexpressado.
 */
export const MIN_VOTES_FOR_SURPRISE_ORDER = MIN_VOTES_FOR_STATS_DISPLAY;

/** nº de pares "surpresa" (menor taxa de acerto) promovidos pro início da sequência. */
export const SURPRISE_OPENER_COUNT = 3;

/**
 * Pure (#4005): reordena `editions` (já ASC cronológico, saída de
 * `resolveJogarSequenceEditions`) pra abrir com os `openerCount` pares de
 * MENOR taxa de acerto — o resto da sequência mantém a ordem cronológica
 * original (promove só o "topo da surpresa", não embaralha tudo).
 *
 * Fallback defensivo (cuidado pedido pela issue): edições muito novas ou com
 * poucos votos não têm amostra confiável — se MENOS de `openerCount` edições
 * têm `total >= minVotes`, a função devolve `editions` intacto (ordem
 * cronológica original), nunca promove um par com dado insuficiente só pra
 * preencher o "top 3" (isso produziria uma ordem tão arbitrária quanto a
 * cronológica, mas disfarçada de intencional). `accuracyByEdition.get(ed)`
 * ausente/`null` é tratado como "sem amostra" (mesma disciplina defensiva do
 * resto do arquivo — nunca lança).
 */
export function reorderJogarSequenceBySurprise(
  editions: string[],
  accuracyByEdition: Map<string, EditionAccuracy | null | undefined>,
  minVotes: number = MIN_VOTES_FOR_SURPRISE_ORDER,
  openerCount: number = SURPRISE_OPENER_COUNT,
): string[] {
  if (editions.length === 0) return [];
  const effectiveOpenerCount = Math.min(openerCount, editions.length);

  const eligible: Array<{ edition: string; index: number; accuracy: number }> = [];
  editions.forEach((edition, index) => {
    const stats = accuracyByEdition.get(edition);
    if (!stats || stats.total < minVotes) return;
    eligible.push({ edition, index, accuracy: stats.correct_count / stats.total });
  });

  if (eligible.length < effectiveOpenerCount) return editions.slice();

  eligible.sort((a, b) => a.accuracy - b.accuracy || a.index - b.index);
  const openerEditions = eligible.slice(0, effectiveOpenerCount).map((e) => e.edition);
  const openerSet = new Set(openerEditions);
  const rest = editions.filter((ed) => !openerSet.has(ed));
  return [...openerEditions, ...rest];
}

/**
 * I/O (#4005): busca a taxa de acerto de cada edição da sequência via o mesmo
 * agregador que `/stats?edition=` já expõe publicamente (`getSummedEditionStats`,
 * vote.ts — DO StatsCounter + espelho KV, #2223/#3115/#3261). Brand `diaria`
 * fixo (ver rationale no import acima). Fail-soft POR EDIÇÃO: qualquer erro
 * individual (DO indisponível, KV malformado) vira `null` nessa entrada — a
 * página inteira nunca quebra por causa de 1 fetch de stats que falhou (a
 * edição simplesmente não entra na amostra elegível de `reorderJogarSequenceBySurprise`,
 * que já trata `null` como "sem dado").
 */
export async function fetchSequenceAccuracy(
  env: Env,
  editions: string[],
): Promise<Map<string, EditionAccuracy | null>> {
  const entries = await Promise.all(
    editions.map(async (edition): Promise<[string, EditionAccuracy | null]> => {
      try {
        const { stats } = await getSummedEditionStats(env, "diaria", edition);
        return [edition, { total: stats.total, correct_count: stats.correct_count }];
      } catch (e) {
        console.error(JSON.stringify({ event: "jogar_seq_accuracy_fetch_error", edition, error: String(e) }));
        return [edition, null];
      }
    }),
  );
  return new Map(entries);
}

// ── #3595: rework "Suspense" + skip-and-credit (feedback do editor 260716) ──
// ── #3983 SUPERSEDE o item 2 (modelo "Suspense") — ver seção logo abaixo ────
//
// Segundo review do editor sobre a sequência web (#3589), no mesmo dia do
// deploy. TRÊS mudanças:
//
//   1. Rótulo dos botões some o sufixo "(A)"/"(B)" — a posição embaixo de
//      cada imagem já identifica a escolha; `data-choice`/`value` internos
//      (o que de fato vai pro /vote) são intocados. AINDA VÁLIDO — #3983 não
//      toca nisso.
//
//   2. Modelo "Suspense": cada clique avançava IMEDIATAMENTE pro próximo par
//      (sem esperar a resposta do /vote) — o /vote rodava em BACKGROUND
//      (`voteInBackground`) e o resultado por rodada NUNCA era revelado (sem
//      "Acertou!/Errou" no meio — só a tela final, depois de
//      `Promise.all(pending)`, mostrava o placar + quais pares foram errados).
//      **REVERTIDO por #3983 (260723)**: o editor identificou que a
//      supressão por rodada + voto em background PARECIA lentidão/
//      travamento ("acredito que esse tempo é o tempo de computar o voto"),
//      quando na verdade era design deliberado. A decisão de #3983 SUPERSEDE
//      esta — cada clique agora AGUARDA o /vote e revela ✅/❌ + destaque
//      visual da imagem correta NA HORA (ver `onChoice`/`voteAndReveal`/
//      `renderRoundResult` no script de `renderJogarSequencePageHtml`
//      abaixo). A latência do /vote, que passa a ser user-facing de novo, é
//      atacada no BACKEND (fast-path de `handleVote`, vote.ts — responde o
//      veredito em dezenas de ms, contabilidade pesada vai pra
//      `ctx.waitUntil()`), não escondida atrás de um avanço instantâneo.
//      Histórico preservado aqui pra ninguém reverter #3983 de volta a esta
//      decisão sem reler o rationale — ver PR #3983.
//
//   3. Skip-and-credit: o bug visto pelo editor era um token que já tinha
//      votado (por outro caminho/sessão) ver "já votou" em TODOS os pares —
//      a sequência re-tentava votar em edições já respondidas. Fix: um
//      endpoint novo (`GET /jogar/seq-state`) reporta, PRA CADA edição
//      pedida, se este token já votou e (só nesse caso, anti-spoiler) se
//      acertou — reusando a MESMA chave `vote:{edition}:{email}` que
//      `handleVote`/`buildAlreadyVotedResponse` (vote.ts) já leem/escrevem,
//      zero esquema novo de persistência. O <script> consulta esse endpoint
//      ANTES de montar a play list: edições já votadas nunca são rejogadas
//      (pré-creditadas se corretas, marcadas como erro conhecido se não), e
//      a play list vira só as NÃO votadas. `?reset=1` em `/jogar` limpa a
//      identidade anônima local (token+cookie) pra permitir re-testar do
//      zero (só client-side — votos antigos no servidor não são apagados).
//      AINDA VÁLIDO — ortogonal ao modelo de reveal, #3983 não toca nisso.
//
// `computeSeqSkipAndCredit`/`parseSeqStateEditionsParam` abaixo são os
// gêmeos TS puros e testáveis da lógica de skip-and-credit — o <script>
// inline de `renderJogarSequencePageHtml` (`startGame`) reimplementa a MESMA
// lógica em JS literal (não há bundler no worker pra reusar o TS em runtime
// de browser); qualquer mudança num lado precisa ser espelhada no outro
// (mesma disciplina já documentada pra `resolveQuizResultParams` vs. uso
// client em `showFinal`).

/** Estado de voto de UMA edição pro token consultante, tal como devolvido
 * por `GET /jogar/seq-state` — ver `handleJogarSeqState`. */
export interface SeqStateEntry {
  edition: string;
  voted: boolean;
  /** Anti-spoiler: só populado (não-null) quando `voted === true`. */
  correct: boolean | null;
}

/**
 * Pure (#3595): dado o array de edições da sequência (ASC, mesma ordem que
 * `GET /jogar/seq-state` recebeu) + o `state` alinhado (mesmo índice),
 * calcula o plano de skip-and-credit — gêmeo testável da lógica embutida no
 * `<script>` de `renderJogarSequencePageHtml` (`startGame`, ver header da
 * seção acima). `state[i]` ausente/malformado é tratado como "não votado"
 * (nunca lança — mesma disciplina defensiva do resto de jogar.ts).
 */
export function computeSeqSkipAndCredit(
  editions: string[],
  state: Array<SeqStateEntry | null | undefined>,
): { playIndices: number[]; preCredited: number; knownWrongIndices: number[] } {
  const playIndices: number[] = [];
  const knownWrongIndices: number[] = [];
  let preCredited = 0;
  for (let i = 0; i < editions.length; i++) {
    const entry = state[i];
    if (entry?.voted) {
      if (entry.correct === true) preCredited++;
      else if (entry.correct === false) knownWrongIndices.push(i);
      // entry.correct === null && voted === true: voto sem gabarito ainda
      // conhecido no momento do voto original — não pré-credita nem soma
      // erro (edge case improvável pra edições já fechadas do mês anterior,
      // mas nunca lança/perde a edição — ela simplesmente não conta nem
      // pra score nem pra wrong list, igual a uma rodada nunca jogada).
    } else {
      playIndices.push(i);
    }
  }
  return { playIndices, preCredited, knownWrongIndices };
}

/**
 * Pure (#3595): parseia o CSV de edições recebido por
 * `GET /jogar/seq-state?editions=...` — só aceita AAMMDD válidos, ignora
 * silenciosamente qualquer item malformado/vazio (endpoint de suporte de
 * página pública — nunca 500 por um param malformado do próprio cliente,
 * mesma disciplina do resto de jogar.ts).
 */
/**
 * Pure (#3977): texto do placar final da sequência com percentual —
 * "Você acertou X de Y (Z%)!". `total === 0` evita divisão por zero (edge
 * case defensivo, não deveria ocorrer em produção — `showFinal()` só roda
 * com `total = editions.length > 0`, ver `renderJogarSequencePageHtml`
 * abaixo, que já trata `total === 0` como emptyState ANTES de montar o
 * script). Gêmeo TS testável da MESMA fórmula reimplementada literalmente em
 * JS no `<script>` de `renderJogarSequencePageHtml` (`showFinal`) — mesma
 * disciplina de `computeSeqSkipAndCredit` (ver header da seção acima):
 * mudar um lado sem espelhar o outro diverge silenciosamente.
 */
export function formatSeqFinalScore(score: number, total: number): string {
  if (total <= 0) return `Você acertou ${score} de ${total}!`;
  const pct = Math.round((score / total) * 100);
  return `Você acertou ${score} de ${total} (${pct}%)!`;
}

/**
 * #4005 (item 3): tamanho da PRIMEIRA rodada da sequência pro visitante frio
 * — em vez de expor as ~22 rodadas de uma vez (assusta quem chegou de
 * compartilhamento social sem contexto do produto), a sessão para num placar
 * PARCIAL após este nº de pares e oferece "Continuar jogando" pro resto. Os
 * 22 pares continuam TODOS disponíveis (mesmos `playIndices`/skip-and-credit
 * de sempre) — só o PONTO DE PAUSA muda.
 *
 * #4036 (item 3, 260724): 5 → 10. Achado do editor jogando em produção: um
 * placar de 5 pares é cedo demais pra já empurrar "Já dá pra desafiar
 * alguém" (#4006) — ninguém quer desafiar amigo com uma amostra tão
 * pequena. O checkpoint inteiro (placar parcial + share + "Continuar
 * jogando") move pro 10º par.
 */
export const SEQ_INITIAL_BATCH_SIZE = 10;

/**
 * Pure (#4005): texto do placar PARCIAL ao fim do 1º lote de
 * `SEQ_INITIAL_BATCH_SIZE` pares — "Você acertou X de Y! Continuar jogando —
 * faltam Z." Gêmeo TS testável da MESMA fórmula reimplementada literalmente
 * em JS no `<script>` de `renderJogarSequencePageHtml` (`showBatchBreak`) —
 * mesma disciplina de `formatSeqFinalScore`/`computeSeqSkipAndCredit` (ver
 * headers acima): mudar um lado sem espelhar o outro diverge silenciosamente.
 */
export function formatSeqBatchBreakMessage(correct: number, batchSize: number, remaining: number): string {
  return `Você acertou ${correct} de ${batchSize}! Continuar jogando — faltam ${remaining}.`;
}

/** #4115: teto de edições aceitas do param `editions`.
 *
 * O parser só filtrava por FORMA, sem limite de quantidade — um caller
 * arbitrário podia pedir milhares de edições sintaticamente válidas e inflar
 * as subrequests da request inteira. Cobre o caso real com folga: a sequência
 * é o mês anterior inteiro, no máximo 31 pares. */
export const SEQ_STATE_MAX_EDITIONS = 50;

/** #4443: orçamento TOTAL de gets de KV por chamada de `handleJogarSeqState`.
 *
 * REBAIXADO de volta ao valor free-plan-safe (era 100 = 2×`SEQ_STATE_MAX_EDITIONS`,
 * dimensionado em 78716d56 assumindo o teto de 1000 subrequests do plano
 * PAGO). O #4443 introduziu o agregado `seq:{month}:{identity}` justamente
 * pra permitir voltar ao plano GRÁTIS (teto de 50/request) sem reintroduzir o
 * estouro que o #4115 já tinha corrigido uma vez — ver rationale completo em
 * `handleJogarSeqState`.
 *
 * 45 é o mesmo valor usado ANTES do upgrade pro plano pago (ca0cd5bc,
 * #4115) — histórico comprovado: com o caminho de fallback (agregado
 * ausente) consumindo no máximo `SEQ_STATE_SUBREQUEST_BUDGET` gets no total
 * (1 get de checagem de agregado por mês + 1ª fase + 2ª fase, todos
 * compartilhando este MESMO orçamento — ver o loop por mês em
 * `handleJogarSeqState`), o pior caso fica em 45, com folga de 5 sob o teto
 * de 50 pros até 2 PUTs de self-heal por grupo de mês (também subrequests).
 * `SEQ_STATE_MAX_EDITIONS` (50) continua como guarda sanitária do param
 * público — não precisa mudar: o orçamento truncado é quem garante o
 * ceiling real, não o teto de edições aceitas.
 *
 * Comentários espalhados pelo worker que ainda citam o teto de 50 como
 * histórico pré-upgrade (`index.ts` no dedup de nickname, o batch=20 de
 * `leaderboard-routes.ts`, e a nota de `new_sqlite_classes` no
 * wrangler.toml) foram reconferidos no #4443: o dedup de nickname já usa um
 * índice O(1) (seguro); `new_sqlite_classes` é plan-agnostic por desenho
 * (mesma API de storage nos dois planos); o batch=20 de
 * `computeSnapshotEntries` (leaderboard-routes.ts) é o único que PODE voltar
 * a ser um limite real — o total de subrequests daquela função escala com o
 * Nº de votantes do mês (não é limitado pelo batch, só PACEADO por ele), e
 * já passou de 50 pelo menos uma vez (ver comentário do dedup de nickname,
 * "já ~60+"). Fora do escopo desta issue (rota `/leaderboard`, não
 * `/jogar/seq-state`) — reportado como finding separado no PR do #4443. */
export const SEQ_STATE_SUBREQUEST_BUDGET = 45;

export function parseSeqStateEditionsParam(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => AAMMDD_RE.test(s))
    .slice(0, SEQ_STATE_MAX_EDITIONS);
}

/**
 * Pure render (#3589): página `/jogar` DEFAULT — a sequência oficial do mês
 * anterior. Mirror estrutural de `renderJogarQuizPageHtml` (#3520, mesmo
 * shell de rodadas/progress/share), mas cada rodada vota DE VERDADE (chama
 * `/vote?brand=web`, ver rationale item 1 acima) em vez do endpoint
 * read-only `/jogar/quiz/answer`. `editions` já vem ordenada (ASC) do
 * caller (`handleJogarPage` → `resolveJogarSequenceEditions`).
 *
 * `editions.length === 0` (ex: 1º mês do produto, sem mês anterior fechado
 * ainda) → mensagem amigável com link pro quiz relâmpago (alternativa
 * imediata, mesmo padrão de `renderJogarQuizPageHtml`'s emptyStateHtml).
 */
export function renderJogarSequencePageHtml(editions: string[]): string {
  const info = BRAND_INFO[JOGAR_BRAND];
  const total = editions.length;
  const leaderboardLink = leaderboardHref(JOGAR_BRAND);
  // #4005 (revisão de UX 260724, item 1): o título anterior ("Sequência do
  // mês — jogue e entre no leaderboard") pressupunha que o visitante já
  // conhece o produto (as "edições diárias") e a mecânica de leaderboard —
  // premissa errada pro visitante FRIO vindo de compartilhamento social, que
  // é a audiência real desta página. Novo título abre com a pergunta que o
  // jogo de fato responde — nenhum conhecimento prévio necessário.
  const pageTitle = `É IA? — qual imagem foi feita por IA? | ${info.name}`;
  const seoMeta = renderSeoMeta({
    title: pageTitle,
    description: `Duas imagens, uma delas foi gerada por IA. Toque na que você acha que é — o resultado aparece na hora. Jogue a sequência e entre no ranking.`,
    path: "/jogar",
    brand: JOGAR_BRAND,
  });

  // Self-review #2038 (achado corrigido, não só comentado): esta função
  // originalmente duplicava "Ver ranking" (um par nesta mensagem +
  // outro no footer-links comum logo abaixo, fora do ternário) — mesmo
  // padrão de duplicação já presente em `renderJogarQuizPageHtml`'s próprio
  // `emptyStateHtml` (pré-existente, fora do escopo desta issue — não
  // tocado aqui). Fix aqui: `emptyStateHtml` some fica só com a mensagem;
  // o link alternativo pro quiz relâmpago é injetado no footer-links ÚNICO
  // e comum (ver `quizFallbackLink` mais abaixo).
  const emptyStateHtml = `<p class="sub">Ainda não há uma sequência fechada do mês anterior — volte em breve.</p>`;
  const quizFallbackLink = total === 0 ? ` &nbsp;|&nbsp; <a href="/jogar/quiz">Jogar o quiz relâmpago</a>` : "";

  // #3983 (reverte o modelo "Suspense" do #3595 — ver rationale completo no
  // header da seção acima): cada clique agora AGUARDA a resposta do /vote e
  // revela ✅/❌ + destaque visual da imagem correta NA HORA, num bloco
  // dedicado (`#seq-round-result` — o mesmo id que existia ANTES do #3595,
  // reintroduzido aqui). O avanço pra próxima rodada é SÓ por botão
  // (`renderRoundResult`/`onChoice` no script abaixo — auto-avanço por
  // timeout removido a pedido do editor 260724, dava pouco tempo pra ler o
  // resultado) — nunca mais "avança primeiro, revela depois" (isso era o
  // Suspense, revertido).
  // A barra de progresso continua mostrando só "Par X de N" — um contador de
  // acertos incremental POR RODADA (não a tela final) segue fora de escopo
  // (não vazaria spoiler, mas não foi pedido) — o percentual de fim-de-jogo
  // (#3977) é mostrado só na tela final (`.seq-final-score`, ver showFinal
  // no script abaixo).
  const bodyHtml = total === 0 ? emptyStateHtml : `<p class="sub" id="seq-progress">Carregando sequência…</p>

<noscript><p class="sub">A sequência precisa de JavaScript pra jogar. <a href="${leaderboardLink}">Ver ranking</a>.</p></noscript>

<div id="seq-play">
  <!-- #4030 (item 4): onboarding de 1 linha do #4005 item 2 removido — o
       editor jogou a versão deployada (260724) e pediu pra tirar a frase
       instrutiva que ficava aqui. O h1 acima já pergunta a mesma coisa; a
       linha era redundante na prática. Texto antigo não repetido de
       propósito — ver header de jogar.ts (seção #4005 item 2) pro texto
       exato removido; esta é uma HTML comment que sobrevive no response
       body, então citá-la aqui faria os testes de regressão (doesNotMatch)
       falsearem positivo contra o próprio comentário. -->
  <div class="choices" id="seq-choices"></div>
  <div id="seq-round-result" class="seq-round-result" hidden></div>
</div>

<!-- #4005 (item 3): placar parcial ao fim do 1º lote de SEQ_INITIAL_BATCH_SIZE
     pares — visitante frio não vê de cara que a sequência tem ~22 rodadas.
     "Continuar jogando" retoma exatamente de onde parou (mesmos
     playIndices/skip-and-credit de sempre — os 22 pares continuam TODOS
     disponíveis, só o ponto de pausa muda). -->
<div id="seq-batch-break" class="quiz-final" hidden>
  <p class="result-msg seq-batch-score"></p>
  <!-- #4006 (item 4): share do placar PARCIAL já no 1º checkpoint — não
       espera os 22 pares completos pra oferecer o loop viral (showBatchBreak
       no script abaixo preenche este slot via /jogar/quiz/result, mesmo
       endpoint/QuizSharePayload de showFinal). -->
  <p class="share-kicker">Já dá pra desafiar alguém:</p>
  <div id="seq-batch-share-slot" hidden></div>
  <p class="sub seq-batch-note">Seu placar fica salvo neste navegador.</p>
  <button type="button" id="seq-continue-btn" class="seq-continue-btn">Continuar jogando</button>
</div>

<div id="seq-final" class="quiz-final" hidden>
  <p class="result-msg seq-final-score"></p>
  <!-- #4006 (item 1): o card de desafio (share) é o CLÍMAX desta tela, no
       mesmo nível (ou mais) do form de identidade logo abaixo — o kicker
       nasce visível junto com o placar (nunca espera o fetch que popula
       #seq-share-slot), então a intenção de compartilhar nunca fica em
       segundo plano atrás do form. -->
  <p class="share-kicker">Desafie seus amigos a bater seu placar:</p>
  <div id="seq-share-slot" hidden></div>
</div>

${renderSubscribeCtaBlock()}
${renderIdentityFormBlock()}`;

  const scriptHtml = total === 0 ? "" : `<script>
(function () {
  var editions = ${jsonForScript(editions)};
  var total = editions.length;

  var choicesEl = document.getElementById("seq-choices");
  var progressEl = document.getElementById("seq-progress");
  var playEl = document.getElementById("seq-play");
  var batchBreakEl = document.getElementById("seq-batch-break"); // #4005 item 3
  var finalEl = document.getElementById("seq-final");
  var subscribeCta = document.getElementById("jogar-subscribe-cta");
  var identityForm = document.getElementById("jogar-identity-form"); // #3975

  // #3595: ?reset=1 (ou ?reset) — limpa a identidade anônima local (token +
  // cookie) + qualquer cache legado por edição (eia_web_seq_result_*, o
  // mecanismo de retomada client-side do #3589, substituído nesta revisão
  // pelo /jogar/seq-state servidor-autoritativo abaixo) ANTES de resolver o
  // token. Só client-side — votos antigos sob o token velho permanecem no
  // servidor; o objetivo é só permitir re-testar do zero (editor/QA).
  // #3975: também limpa 'eia_web_identified_email' — sem isso, ?reset=1
  // trocava o token anônimo mas o identityFormScript continuava escondendo
  // o form (achava que o browser já estava identificado com o e-mail antigo).
  (function maybeReset() {
    var params;
    try { params = new URLSearchParams(window.location.search); } catch (e) { return; }
    if (!params.has("reset")) return;
    try {
      window.localStorage.removeItem("eia_web_token");
      window.localStorage.removeItem("eia_web_identified_email");
      var toRemove = [];
      for (var i = 0; i < window.localStorage.length; i++) {
        var k = window.localStorage.key(i);
        if (k && k.indexOf("eia_web_seq_result_") === 0) toRemove.push(k);
      }
      for (var j = 0; j < toRemove.length; j++) window.localStorage.removeItem(toRemove[j]);
    } catch (e) {}
    document.cookie = "eia_web_token=; path=/; max-age=0; SameSite=Lax";
  })();

  // #3589 (mesmo mecanismo #3516): identidade anônima — token opaco (UUID)
  // em localStorage + cookie. Reusado em TODAS as rodadas — cada edição
  // vota de verdade via /vote, mesmo pseudo-email em todas.
  var STORAGE_KEY = "eia_web_token";
  var COOKIE_KEY = "eia_web_token";
  function readCookie(name) {
    var m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
    return m ? decodeURIComponent(m[1]) : null;
  }
  function writeCookie(name, value) {
    var oneYear = 365 * 24 * 60 * 60;
    document.cookie = name + "=" + encodeURIComponent(value) + "; path=/; max-age=" + oneYear + "; SameSite=Lax";
  }
  function uuid() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }
  function getOrCreateToken() {
    var t = null;
    try { t = window.localStorage.getItem(STORAGE_KEY); } catch (e) {}
    if (!t) t = readCookie(COOKIE_KEY);
    if (!t) {
      t = uuid();
      try { window.localStorage.setItem(STORAGE_KEY, t); } catch (e) {}
      writeCookie(COOKIE_KEY, t);
    } else {
      try { window.localStorage.setItem(STORAGE_KEY, t); } catch (e) {}
      writeCookie(COOKIE_KEY, t);
    }
    return t;
  }
  var token = getOrCreateToken();
  var email = token + "@web.eia.diaria.local";
  // #3975: expostos pro identityFormScript ler no submit do form de
  // identidade. editions[0] é sempre válido aqui (scriptHtml só existe
  // quando total > 0) e representa TODA a sequência — todas as edições
  // compartilham o mesmo mês de conteúdo por construção
  // (resolveJogarSequenceEditions filtra por 1 único mês).
  try { window.__jogarSessionEmail = email; window.__jogarRepresentativeEdition = editions[0]; } catch (e) {}

  function imgUrl(edition, side) {
    return "/img/img-" + edition + "-01-eia-" + side + ".jpg";
  }

  // #3595 (skip-and-credit): preenchido só depois que /jogar/seq-state
  // responde (ver startGame abaixo, espelha computeSeqSkipAndCredit
  // exportado/testado em jogar.ts). playIndices = posições (0-based) em
  // editions que este token AINDA não votou — a play list real. Edições já
  // votadas nunca são rejogadas: preCredited soma as já corretas (as já
  // erradas só saem da play list, sem bookkeeping extra desde #4036 item 4 —
  // a tela final não lista mais os pares individuais errados, então não há
  // mais consumidor pra rastrear QUAIS foram, só QUANTOS foram certos).
  var playIndices = [];
  var preCredited = 0;
  var round = 0; // índice dentro de playIndices, NÃO de editions
  // #4253 item 3: valor do contador ROUNDS_PLAYED_COOKIE logo após o voto
  // desta rodada (setado em onChoice, lido em goNext) — decide se a
  // transição pra próxima rodada dispara o gate-check no servidor.
  var lastRoundsPlayed = 0;
  var countedRound = -1; // nova tentativa da mesma rodada não conta de novo
  var failedRound = -1; // #16497: rodada com falha anterior de confirmação
  var results = {}; // originalIndex (string) -> true | false | null

  // #4005 (item 3): tamanho do 1º lote antes do placar parcial —
  // BATCH_SIZE é o gêmeo JS de SEQ_INITIAL_BATCH_SIZE (jogar.ts, TS).
  // batchContinued vira true assim que o jogador clica "Continuar jogando" —
  // sem isso, renderRound() mostraria o placar parcial de novo ao alcançar o
  // MESMO round (5) depois de retomar (round não muda no clique, só o guard).
  var BATCH_SIZE = ${jsonForScript(SEQ_INITIAL_BATCH_SIZE)};
  var batchContinued = false;

  function updateProgress(originalIndex) {
    progressEl.textContent = "Par " + (originalIndex + 1) + " de " + total;
  }

  // #3607: aquece o cache do browser pras imagens do PRÓXIMO par ENQUANTO o
  // leitor ainda olha o par atual — não bloqueia nada (new Image() só
  // dispara o fetch, sem inserir no DOM), só faz a troca de par no
  // renderRound() seguinte ser cache-hit instantâneo em vez de piscar
  // branco/carregar do zero.
  function preloadRound(originalIndex) {
    if (originalIndex == null || originalIndex < 0 || originalIndex >= editions.length) return;
    var edition = editions[originalIndex];
    try {
      var imgA = new Image();
      imgA.src = imgUrl(edition, "A");
      var imgB = new Image();
      imgB.src = imgUrl(edition, "B");
    } catch (e) {}
  }

  function renderRound() {
    if (round >= playIndices.length) { showFinal(); return; }
    // #4005 (item 3): ao alcançar o fim do 1º lote (e SÓ se sobrar mais
    // sequência pra jogar), pausa num placar parcial em vez de emendar direto
    // pro par seguinte — batchContinued (setado no clique de "Continuar
    // jogando") garante que este guard só dispara UMA vez por sessão.
    if (round === BATCH_SIZE && !batchContinued && playIndices.length > BATCH_SIZE) {
      showBatchBreak();
      return;
    }
    var originalIndex = playIndices[round];
    var edition = editions[originalIndex];
    updateProgress(originalIndex);
    // #3607: width/height reservam o box na proporção 16:9 (800x450, mesma
    // proporção das imagens do É IA) ANTES do load — combinado com
    // aspect-ratio: 16 / 9 no CSS '.choice img' (reforço pra browser que
    // ignorar os atributos), evita o colapso de altura que causava o layout
    // shift reportado pelo editor ao trocar de par via innerHTML.
    // #4030 (item 5): data-side identifica cada .choice pro reveal in-place
    // (renderRoundResult abaixo aplica a borda verde direto aqui, sem
    // duplicar as imagens num card separado).
    choicesEl.innerHTML =
      '<div class="choice" data-side="A"><img src="' + imgUrl(edition, "A") + '" width="800" height="450" alt="Imagem A" loading="lazy"><button type="button" class="seq-choice-btn" data-choice="A">Essa é a IA</button></div>' +
      '<p class="scroll-hint">↓ Veja também a Imagem B antes de decidir</p>' +
      '<div class="choice" data-side="B"><img src="' + imgUrl(edition, "B") + '" width="800" height="450" alt="Imagem B" loading="lazy"><button type="button" class="seq-choice-btn" data-choice="B">Essa é a IA</button></div>';
    // #3607: pré-carrega o PRÓXIMO par (se existir) — troca instantânea
    // (cache-hit) no próximo clique em vez de aguardar o fetch das novas
    // imagens.
    preloadRound(playIndices[round + 1]);
  }

  // #4005 (item 3): placar parcial ao fim do 1º lote — mesma fórmula de
  // formatSeqBatchBreakMessage (jogar.ts, TS), reimplementada literalmente
  // aqui (sem bundler no worker pra reusar o TS em runtime de browser, mesma
  // disciplina de formatSeqFinalScore/computeSeqSkipAndCredit).
  function showBatchBreak() {
    // Defensivo (nunca deveria faltar — batchBreakEl vem do mesmo bodyHtml
    // que renderiza sempre que total > 0): se o elemento não existir,
    // continua a rodada normalmente (batchContinued=true pula o guard) em
    // vez de chamar advance() — advance() faria round++ e PULARIA o par
    // atual (playIndices[round]) sem nunca jogá-lo.
    if (!batchBreakEl) { batchContinued = true; renderRound(); return; }
    if (playEl) playEl.hidden = true;
    var batchCorrect = 0;
    for (var i = 0; i < BATCH_SIZE; i++) {
      if (results[String(playIndices[i])] === true) batchCorrect++;
    }
    var remaining = playIndices.length - BATCH_SIZE;
    var scoreEl = batchBreakEl.querySelector(".seq-batch-score");
    if (scoreEl) scoreEl.textContent = "Você acertou " + batchCorrect + " de " + BATCH_SIZE + "! Continuar jogando — faltam " + remaining + ".";
    // #4006 (item 4): share do placar PARCIAL — mesmo endpoint/QuizSharePayload
    // de showFinal (/jogar/quiz/result), só com score/total do 1º lote em vez
    // da sequência inteira. Fire-and-forget (.catch vazio): se a rede falhar,
    // o checkpoint segue funcional (placar + "Continuar jogando"), só sem o
    // card de compartilhamento.
    // #4120: &origin=sequence — este endpoint é o mesmo do quiz relâmpago
    // (ver rationale de #3589 acima), mas quem chegou aqui jogou a SEQUÊNCIA,
    // não o quiz. Sem o marcador, o card final se anunciava como "quiz
    // relâmpago" e mandava o destinatário pro modo errado (/jogar/quiz) —
    // ver rationale completo de QuizSharePayload.origin em share.ts.
    var batchShareSlot = document.getElementById("seq-batch-share-slot");
    if (batchShareSlot && typeof window.fetch === "function") {
      fetch("/jogar/quiz/result?score=" + encodeURIComponent(String(batchCorrect)) + "&total=" + encodeURIComponent(String(BATCH_SIZE)) + "&origin=sequence")
        .then(function (res) { if (!res.ok) throw new Error("result fetch failed"); return res.text(); })
        .then(function (html) {
          batchShareSlot.innerHTML = html;
          batchShareSlot.hidden = false;
        })
        .catch(function () {});
    }
    batchBreakEl.hidden = false;
  }

  // #3983 (reverte o modelo "Suspense" do #3595 — ver rationale no header da
  // seção acima): aguarda a resposta do /vote e extrai o veredito + o
  // destaque visual da imagem correta. 1 retry em falha de rede; NUNCA
  // rejeita (resolve com null = "não deu pra confirmar") — onChoice mantém a
  // rodada e pede nova tentativa (#16430).
  function voteAndReveal(voteUrl, attempt) {
    if (typeof window.fetch !== "function" || typeof DOMParser === "undefined") {
      return Promise.resolve(null);
    }
    return fetch(voteUrl).then(function (res) {
      // #4116: capturar o STATUS junto com o corpo. Antes só o texto era
      // lido, e o veredito saía do prefixo da .msg (check/x) — mas NENHUMA
      // mensagem de erro do /vote tem esse prefixo ("Link inválido",
      // "Escolha inválida", "Essa edição não aceita mais votos",
      // "Essa edição ainda não foi enviada", "Link inválido ou expirado"),
      // nem uma página 5xx da borda (que sequer tem
      // .msg). Resultado: todo erro virava correct:null, indistinguível do
      // "já votou" legítimo — e o chamador pulava a rodada em silêncio,
      // logando o evento ERRADO (seq_skip_already_voted_race), o que
      // mascarava a falha real em produção.
      return res.text().then(function (html) {
        return { ok: res.ok, status: res.status, html: html };
      });
    }).then(function (resp) {
      // #4116: 5xx é transiente (worker/KV instável) — vale a mesma 2ª
      // tentativa já usada pra falha de rede. 4xx é determinístico
      // (link/edição/escolha inválidos): repetir daria o mesmo erro.
      if (!resp.ok) {
        if (resp.status >= 500 && attempt < 1) return voteAndReveal(voteUrl, attempt + 1);
        return { httpError: true, status: resp.status };
      }
      var html = resp.html;
      var parsed = new DOMParser().parseFromString(html, "text/html");
      var msgEl = parsed.querySelector(".msg");
      // #4030 (item 5): antes injetava o bloco .result-images inteiro de
      // novo em #seq-round-result — duplicava o par que já está visível em
      // #seq-choices. Agora só extrai QUAL lado (A/B) é a IA (o .result-image
      // com o label "🤖 Gerada por IA" — renderResultImagesHtml/index.ts
      // sempre renderiza a side A primeiro, B depois) e aplica a borda verde
      // in-place (renderRoundResult abaixo) na imagem já visível, sem
      // renderizar imagem nenhuma de novo.
      var resultImageDivs = parsed.querySelectorAll(".result-image");
      var aiSide = null;
      if (resultImageDivs[0] && resultImageDivs[0].textContent.indexOf("🤖") !== -1) aiSide = "A";
      else if (resultImageDivs[1] && resultImageDivs[1].textContent.indexOf("🤖") !== -1) aiSide = "B";
      // #3984: descrição + crédito da foto real — mesma técnica de extração
      // de resultImageDivs acima; ausente quando a edição não tem eiameta
      // gravado (fallback silencioso).
      var eiaMetaEl = parsed.querySelector("#jogar-eia-meta");
      var text = msgEl ? (msgEl.textContent || "") : "";
      var correct = null;
      if (text.indexOf("✅") === 0) correct = true;
      else if (text.indexOf("❌") === 0) correct = false;
      return {
        correct: correct,
        msgHtml: msgEl ? msgEl.innerHTML : "",
        aiSide: aiSide,
        eiaMetaHtml: eiaMetaEl ? eiaMetaEl.outerHTML : "",
        alreadyVoted: text.indexOf("Você já votou") === 0,
        retried: attempt > 0,
      };
    }).catch(function () {
      if (attempt < 1) return voteAndReveal(voteUrl, attempt + 1);
      return null; // 2ª falha — onChoice decide
    });
  }

  function advance() {
    round++;
    renderRound();
  }

  function setChoicesDisabled(disabled) {
    var btns = choicesEl.querySelectorAll(".seq-choice-btn");
    for (var i = 0; i < btns.length; i++) btns[i].disabled = disabled;
  }

  // #3983/pedido do editor (260724): reveal por rodada — mostra o veredito +
  // destaque das imagens no bloco #seq-round-result, com um botão "Próxima
  // rodada". SEM auto-avanço — o jogador só passa pra próxima rodada
  // clicando; o editor quer tempo pra de fato ler o resultado (descrição +
  // crédito, #3984) antes de avançar, não ser empurrado em 2.5s.
  function renderRoundResult(result) {
    // #4030 (item 5): borda verde IN-PLACE na imagem correta (já visível em
    // #seq-choices) em vez de renderizar as imagens de novo no card de
    // resultado — choicesEl ainda tem o par desta rodada (só é substituído
    // no próximo renderRound(), que naturalmente "reseta" a borda ao trocar
    // o innerHTML inteiro — sem cleanup manual necessário).
    if (result.aiSide) {
      var aiChoice = choicesEl.querySelector('.choice[data-side="' + result.aiSide + '"]');
      if (aiChoice) aiChoice.classList.add("correct-ai");
    }
    var resultEl = document.getElementById("seq-round-result");
    if (!resultEl) { advance(); return; }
    resultEl.innerHTML =
      '<p class="result-msg">' + result.msgHtml + "</p>" +
      (result.eiaMetaHtml || "") +
      '<button type="button" class="seq-next-btn">Próxima rodada</button>';
    resultEl.hidden = false;
    // #4036 (item 1): o bloco de resultado já ficava DEPOIS do par no DOM —
    // o problema real era visibilidade: no mobile, o par (imagem A + botão +
    // imagem B + botão) já preenche a viewport, então o veredito nascia fora
    // da tela e parecia que nada tinha acontecido. scrollIntoView traz o
    // resultado (+ botão "Próxima rodada") pra viewport sem mover a posição
    // do reveal no DOM nem do botão de avançar entre rodadas.
    if (resultEl.scrollIntoView) resultEl.scrollIntoView({ block: "center", behavior: "smooth" });
    function goNext() {
      resultEl.hidden = true;
      resultEl.innerHTML = "";
      // #4054 follow-up (achado 260727, ao vivo): a sequência avança de
      // rodada em rodada 100% client-side (advance() acima — sem reload nem
      // ida ao servidor), então o gate por rodada (handleJogarPage, checado
      // só em GET /jogar) NUNCA disparava aqui. Corrigido: na transição em
      // que lastRoundsPlayed (contador ROUNDS_PLAYED_COOKIE, atualizado em
      // onChoice) cruza um múltiplo de ROUNDS_NUDGE_INTERVAL — #4253 item 3,
      // nudge só a partir da 5ª rodada, depois a cada 5 (10ª, 15ª...), nunca
      // mais na 1ª — faz 1 fetch leve pro próprio /jogar pra deixar o
      // SERVIDOR decidir — se ele responder com o gate, troca a página pro
      // gate em vez de continuar a sequência. Sessão já válida (assinante
      // identificado) -> resposta normal do jogo, fetch descartado,
      // advance() roda igual sempre rodou — zero fricção extra pra quem já
      // não precisa do gate.
      //
      // #4160: o sinal de "isso é a página de gate" é o HEADER X-Eia-Gate
      // (renderJogarGatePage/web-gate.ts, jogar.ts, index.ts), NUNCA uma
      // busca textual no corpo — a versão antiga, html.indexOf com a string
      // literal do id do form de gate, procurava por uma agulha que morava
      // DENTRO do próprio template literal desta página de sequência (o
      // comentário/expressão de busca também são servidos ao navegador),
      // então a agulha se encontrava a si mesma e o check era SEMPRE
      // verdadeiro — 100% dos jogadores levavam reload de página inteira
      // nesta transição, mesmo quem já tinha passado pelo gate. CUIDADO:
      // nenhum crase (backtick) neste bloco de comentário — este script
      // inteiro mora dentro do template literal de renderJogarSequencePageHtml
      // em TypeScript, e uma crase aqui fecharia essa string por acidente
      // (mesma classe de bug documentada em memória de sessão anterior).
      if (lastRoundsPlayed > 0 && lastRoundsPlayed % ${ROUNDS_NUDGE_INTERVAL} === 0) {
        fetch("/jogar?v=" + Date.now())
          .then(function (res) {
            if (res.headers.get("X-Eia-Gate")) {
              // #4253 item 6: repassa a edição representativa desta sequência
              // pro gate — deriva o índice MENSAL do merge de identificação
              // (ver rationale em web-gate.ts/renderJogarGatePage). #4271:
              // seq_ctx_edition (NUNCA edition=) — handleJogarPage (jogar.ts)
              // usa o NOME do param pra saber que isto é só contexto do
              // identify, nunca destino de navegação pós-gate (edition= fica
              // reservado pra link de edição única de verdade, ponte
              // clarice/arquivo).
              window.location.href = "/jogar?v=" + Date.now() + "&seq_ctx_edition=" + encodeURIComponent(editions[0]);
              return;
            }
            advance();
          })
          .catch(function () { advance(); }); // fail-open: rede falhou, não trava o jogo por causa do gate-check
        return;
      }
      // Não precisa reabilitar os botões aqui — advance()/renderRound()
      // substitui choicesEl.innerHTML por um novo par de botões (já
      // habilitados) ou, na última rodada, esconde o play inteiro
      // (showFinal()). Uma chamada explícita reabilitando os botões aqui
      // seria sempre um no-op (self-review #3990).
      advance();
    }
    var nextBtn = resultEl.querySelector(".seq-next-btn");
    if (nextBtn) nextBtn.addEventListener("click", goNext);
  }

  // #3983: clicar DESABILITA os botões e mostra "conferindo…" (sinaliza que
  // o voto está sendo processado) — o /vote responde em dezenas de ms agora
  // (fast-path do backend, ver handleVote em vote.ts), então o clique
  // seguinte só acontece depois do reveal desta rodada, nunca antes.
  function onChoice(choice) {
    var originalIndex = playIndices[round];
    var edition = editions[originalIndex];

    // #4054/#4253 item 3: incrementa o contador de rodadas jogadas assim que
    // a escolha desta rodada acontece — mesmo cookie/rationale de
    // renderJogarPageHtml acima (não é prova de identidade, só sinaliza o
    // servidor pra gatear a PRÓXIMA transição se cruzar um múltiplo de
    // ROUNDS_NUDGE_INTERVAL e não houver sessão válida).
    if (countedRound !== originalIndex) {
      countedRound = originalIndex;
      try {
        lastRoundsPlayed = (parseInt(readCookie(${jsonForScript(ROUNDS_PLAYED_COOKIE)}), 10) || 0) + 1;
        writeCookie(${jsonForScript(ROUNDS_PLAYED_COOKIE)}, String(lastRoundsPlayed));
      } catch (e) {}
    }

    setChoicesDisabled(true);
    var prevMsgEl = document.getElementById("seq-round-result");
    if (prevMsgEl) prevMsgEl.hidden = true;
    progressEl.textContent = "Par " + (originalIndex + 1) + " de " + total + " — conferindo…";

    var params = new URLSearchParams();
    params.set("edition", edition);
    params.set("brand", ${jsonForScript(JOGAR_BRAND)});
    params.set("email", email);
    params.set("choice", choice);
    var voteUrl = "/vote?" + params.toString();

    voteAndReveal(voteUrl, 0).then(function (result) {
      if (result === null && (typeof window.fetch !== "function" || typeof DOMParser === "undefined")) {
        // Browser sem fetch/DOMParser: navega nativo pro /vote.
        window.location.href = voteUrl;
        return;
      }
      // #16430: falha de rede (2x), 429 ou 5xx — o voto não foi confirmado.
      // Não pula a rodada: reabilita os botões pra tentar de novo.
      if (result === null || (result.httpError && (result.status === 429 || result.status >= 500))) {
        console.error(JSON.stringify({ event: "seq_vote_retryable_error", edition: edition, status: result ? result.status : 0 }));
        setChoicesDisabled(false);
        failedRound = originalIndex;
        progressEl.textContent = "Par " + (originalIndex + 1) + " de " + total;
        var failEl = document.getElementById("seq-round-result");
        if (failEl) {
          // #16497: link pro /vote só na falha de rede (result === null).
          var alt = result === null ? ' Ou <a href="' + voteUrl + '">vote por aqui</a>.' : "";
          failEl.innerHTML = '<p class="result-msg">Não deu pra confirmar seu voto agora. Tente de novo em um minuto.' + alt + '</p>';
          failEl.hidden = false;
          if (failEl.scrollIntoView) failEl.scrollIntoView({ block: "center", behavior: "smooth" });
        }
        return;
      }
      // #4116: erro HTTP determinístico do /vote (400/403/410) — categoria distinta de "já votou". Antes os dois caíam no
      // mesmo branch abaixo e o log dizia seq_skip_already_voted_race,
      // escondendo falha de verdade. Aqui a rodada também é pulada (não dá
      // pra revelar sem resposta do servidor), mas o log diz a verdade e
      // carrega o status, que é o que permite diagnosticar em produção.
      if (result.httpError) {
        console.error(JSON.stringify({ event: "seq_vote_http_error", edition: edition, status: result.status }));
        advance();
        return;
      }
      // #16497: a conexão pode cair depois de o voto ser gravado. Se a rodada
      // teve falha antes e o /vote responde "já votou", mostra a resposta em
      // vez de pular em silêncio (sem pontuar: o placar da tela não muda).
      if (result.alreadyVoted && (result.retried || failedRound === originalIndex)) {
        progressEl.textContent = "Par " + (originalIndex + 1) + " de " + total;
        renderRoundResult(result);
        if (window.__jogarIdentify) window.__jogarIdentify.sync(email, edition);
        return;
      }
      if (result.correct === null) {
        // /vote respondeu, mas não foi uma revelação ✅/❌ normal — o caso
        // real é "já votou" (server rejeita: este token/e-mail já tem voto
        // pra esta edição, /vote devolve a frase "Você já votou..." em vez
        // do resultado). Isso NÃO deveria acontecer no fluxo normal (seq-state
        // já filtra edições respondidas antes de montar playIndices), mas
        // pode surgir por corrida (voto pelo mesmo token noutra aba/rodada
        // concorrente entre o fetch do seq-state e este clique). Mostrar a
        // frase crua de "já votou" no meio da sequência é confuso — o
        // jogador não pediu revotar, só está seguindo o fluxo normal do
        // jogo. Tratamento: pula a rodada silenciosamente, sem contar nem
        // pro placar nem pra lista de erradas (o resultado real já existe
        // no servidor de uma rodada anterior, fora desta sessão).
        // #4035: log — este caminho nunca mais deve passar meses invisível.
        console.error(JSON.stringify({ event: "seq_skip_already_voted_race", edition: edition }));
        advance();
        return;
      }
      results[String(originalIndex)] = result.correct;
      renderRoundResult(result);
      // #3975: re-sync silencioso pós-rodada — no-op se o jogador ainda não
      // se identificou (sync() checa localStorage internamente e retorna
      // cedo sem e-mail salvo). Se já identificado, mantém o score em dia
      // rodada a rodada, sem esperar a tela final.
      if (window.__jogarIdentify) window.__jogarIdentify.sync(email, edition);
    });
  }

  function showFinal() {
    if (playEl) playEl.hidden = true;
    finalEl.hidden = false;
    var scoreEl = finalEl.querySelector(".seq-final-score");
    // #3983: cada rodada já foi confirmada (aguardada) antes de avançar — o
    // objeto "results" está completo assim que chegamos aqui, sem precisar
    // esperar nenhuma promise pendente (isso era necessário só no modelo
    // Suspense, #3595, que votava em background).
    var score = preCredited;
    for (var key in results) {
      if (!Object.prototype.hasOwnProperty.call(results, key)) continue;
      if (results[key] === true) score++;
    }
    // #3977: gêmeo JS de formatSeqFinalScore (jogar.ts, TS) — total > 0
    // sempre aqui (showFinal só roda com editions.length > 0, ver bodyHtml
    // acima que trata total===0 como emptyState antes do script existir).
    if (scoreEl) {
      var pct = total > 0 ? Math.round((score / total) * 100) : 0;
      scoreEl.textContent = "Você acertou " + score + " de " + total + " (" + pct + "%)!";
    }
    // #4036 (item 4): linha que listava os pares individuais errados foi
    // removida — pedido do editor jogando em produção (260724). Markup
    // dedicado e bookkeeping client-side de pares errados removidos junto, sem
    // consumidor restante.
    var slot = document.getElementById("seq-share-slot");
    // #3589: reusa LITERALMENTE /jogar/quiz/result (#3520) — mesmo endpoint,
    // mesmo QuizSharePayload {score,total}, zero mudança em share.ts/handleQuizResult.
    // #4120: &origin=sequence (ver rationale no comentário gêmeo de showBatchBreak
    // acima) — sem isso, o card final da sequência (o modo PADRÃO de /jogar)
    // se anunciava como "quiz relâmpago" e mandava o destinatário pra /jogar/quiz.
    fetch("/jogar/quiz/result?score=" + encodeURIComponent(String(score)) + "&total=" + encodeURIComponent(String(total)) + "&origin=sequence")
      .then(function (res) { if (!res.ok) throw new Error("result fetch failed"); return res.text(); })
      .then(function (html) {
        if (!slot) return;
        slot.innerHTML = html;
        slot.hidden = false;
      })
      .catch(function () {});
    if (subscribeCta) subscribeCta.hidden = false;
    // #3975: form de identidade — mesmo guard das rodadas (não reabre se já
    // identificado; identityFormScript já mostrou "jogando como" no load).
    var alreadyIdentified = window.__jogarIdentify && window.__jogarIdentify.getIdentifiedEmail();
    if (identityForm && !alreadyIdentified) identityForm.hidden = false;
    // Redundante com o sync() já disparado a cada rodada em onChoice (rede
    // de segurança, idempotente) — editions[0] é representativo de TODA a
    // sequência (mesmo mês de conteúdo, ver comentário em window.__jogarRepresentativeEdition acima).
    if (window.__jogarIdentify) window.__jogarIdentify.sync(email, editions[0]);
  }

  choicesEl.addEventListener("click", function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest(".seq-choice-btn") : null;
    if (!btn) return;
    onChoice(btn.getAttribute("data-choice"));
  });

  // #4005 (item 3): "Continuar jogando" — retoma exatamente de onde parou
  // (round permanece BATCH_SIZE; batchContinued=true faz o guard de
  // showBatchBreak em renderRound nunca disparar de novo nesta sessão).
  var continueBtn = document.getElementById("seq-continue-btn");
  if (continueBtn) {
    continueBtn.addEventListener("click", function () {
      batchContinued = true;
      if (batchBreakEl) batchBreakEl.hidden = true;
      if (playEl) playEl.hidden = false;
      renderRound();
    });
  }

  // #3595 (skip-and-credit, MUDANÇA 3): consulta /jogar/seq-state pra saber
  // quais edições este token JÁ votou (e se acertou) ANTES de montar a play
  // list — pares já respondidos nunca são rejogados (o bug visto pelo
  // editor: um token que já tinha votado via outro caminho via "já votou" em
  // TODOS os pares). Fail-open: qualquer falha de rede aqui faz a sequência
  // jogar do zero (playIndices = todas, sem pré-crédito) — nunca bloqueia.
  function startGame() {
    if (typeof window.fetch !== "function") {
      playIndices = editions.map(function (_, i) { return i; });
      renderRound();
      return;
    }
    var seqStateUrl = "/jogar/seq-state?email=" + encodeURIComponent(email) + "&editions=" + encodeURIComponent(editions.join(","));
    fetch(seqStateUrl).then(function (res) {
      if (!res.ok) throw new Error("seq-state fetch failed");
      return res.json();
    }).then(function (state) {
      var idx = [];
      for (var i = 0; i < editions.length; i++) {
        var entry = state[i];
        if (entry && entry.voted) {
          if (entry.correct === true) preCredited++;
        } else {
          idx.push(i);
        }
      }
      playIndices = idx;
      renderRound(); // playIndices vazio (tudo já votado) -> renderRound já dispara showFinal
    }).catch(function () {
      playIndices = editions.map(function (_, i) { return i; });
      renderRound();
    });
  }

  startGame();
})();
</script>
${shareButtonScript("#seq-share-slot")}
${shareButtonScript("#seq-batch-share-slot")}
${identityFormScript()}`;

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${pageTitle}</title>
${seoMeta}
${renderAnalyticsHead()}
<style>
  body { font-family: ${DS_FONTS.sans}; font-size: 17px; max-width: 560px; margin: 40px auto; padding: 0 20px; text-align: center; color: ${DS_COLORS.ink}; background: ${DS_COLORS.paper}; }
  h1 { font-family: ${DS_FONTS.serif}; font-size: 1.5rem; margin-bottom: 4px; letter-spacing: -0.01em; }
  p.sub { color: ${DS_COLORS.ink}; font-size: 0.95rem; }
  .kicker { font-family: ${DS_FONTS.sans}; font-size: 0.72rem; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: ${DS_COLORS.ink}; margin: 0 0 12px 0; }
  .choices { display: flex; gap: 12px; margin: 20px 0; justify-content: center; flex-wrap: wrap; }
  .choice { flex: 1 1 240px; max-width: 260px; }
  /* #3607: mesma reserva de espaço 16:9 (800x450) do par único acima — a
     sequência troca as <img> a cada rodada via choicesEl.innerHTML
     (renderRound() no script abaixo), então SEM aspect-ratio/width/height o
     box colapsa a cada troca de par (CLS reportado pelo editor). */
  .choice img { width: 100%; height: auto; aspect-ratio: 16 / 9; border-radius: 6px; display: block; background: ${DS_COLORS.paperAlt}; }
  .choice button { margin-top: 8px; width: 100%; padding: 10px 12px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border: none; border-radius: 4px; font-weight: 600; cursor: pointer; font-size: 1rem; font-family: ${DS_FONTS.sans}; }
  .choice button:disabled { opacity: 0.5; cursor: not-allowed; }
  a { color: ${DS_COLORS.ink}; text-decoration: underline; }
  .scroll-hint { display: none; }
  #seq-round-result[hidden], #seq-final[hidden], #seq-batch-break[hidden], #jogar-subscribe-cta[hidden], #jogar-identity-form[hidden], #jogar-identified-note[hidden] { display: none; }
  .result-msg { font-family: ${DS_FONTS.serif}; font-size: 1.3rem; line-height: 1.4; margin: 20px 0; }
  /* #3983: reveal por rodada (destaque da imagem correta + botão "Próxima") —
     mesmo padrão visual do quiz relâmpago (.quiz-round-result). */
  .seq-round-result { margin: 12px 0; }
  .seq-round-result button { margin-top: 4px; padding: 10px 16px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border: none; border-radius: 4px; font-weight: 600; cursor: pointer; font-size: 0.95rem; font-family: ${DS_FONTS.sans}; }
  /* #4005: botão "Continuar jogando" do placar parcial — mesmo visual de
     .seq-round-result button (botão primário sólido em ink). */
  #seq-batch-break button { margin-top: 12px; padding: 10px 16px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border: none; border-radius: 4px; font-weight: 600; cursor: pointer; font-size: 0.95rem; font-family: ${DS_FONTS.sans}; }
  /* #4030 (item 5): destaque visual da imagem correta IN-PLACE — direto na
     imagem já visível em #seq-choices, sem duplicar o par num card separado
     (substitui as classes .result-images/.result-image herdadas do #3983,
     que injetavam um 2º par de imagens em #seq-round-result).
     #4036 (item 2, fix de regressão do #4030): a regra original usava
     box-shadow INSET — inset é pintado por CIMA do plano de fundo do
     elemento mas por BAIXO do conteúdo (o próprio <img>), e um JPEG opaco
     cobre a caixa inteira, então a borda nunca aparecia na prática (achado
     do editor jogando em produção — o destaque "existia" no código mas
     nunca foi visível desde que subiu). Fix: box-shadow SEM inset — desenha
     do LADO DE FORA da caixa, nunca é coberto pelo conteúdo, e (ao
     contrário de border) não afeta o box model nem em box-shadow inset —
     então a preocupação original com CLS (#3607) nunca se aplicava aqui.
     2 camadas: anel sólido de 3px + glow difuso de 20px, ambas na cor de
     marca (tokens DS — test/poll-ds-tokens.test.ts trava hardcode). */
  .choice.correct-ai img { box-shadow: 0 0 0 3px ${DS_COLORS.brand}, 0 0 20px 4px rgba(0,160,160,.35); }
  /* #3984: descrição + crédito da foto real (bloco injetado via DOMParser a
     partir da resposta de /vote, mesmas classes de votePageHtml/index.ts). */
  .eia-meta { margin: 16px auto; max-width: 420px; font-family: ${DS_FONTS.sans}; text-align: left; }
  .eia-meta-description { font-size: 0.95rem; margin: 0 0 6px 0; line-height: 1.5; }
  .eia-meta-credit { font-size: 0.82rem; margin: 0; color: ${DS_COLORS.ink}; }
  /* #4006: "kicker" de desafio — texto ESTÁTICO (nasce junto com o
     score/placar parcial, sem esperar o fetch de /jogar/quiz/result que
     preenche o share-slot) — garante que o convite a compartilhar tem peso
     visual/cronológico igual ou maior que o form de identidade logo abaixo,
     em vez de aparecer "tardiamente" só quando o card injetado chega. */
  .share-kicker { font-family: ${DS_FONTS.sans}; font-size: 0.8rem; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: ${DS_COLORS.brand}; margin: 20px 0 4px 0; }
  /* #4006: borda de destaque (cor de marca) — mesmo card usado em toda
     página, mas aqui reforçado pra ser o CLÍMAX da tela final/checkpoint, no
     mesmo nível (ou mais) do form de identidade (.signup-form) logo abaixo. */
  .share-card { margin: 4px auto 24px auto; padding: 18px 20px; background: ${DS_COLORS.paperAlt}; border-radius: 8px; max-width: 420px; border-left: 4px solid ${DS_COLORS.brand}; }
  .share-text { font-family: ${DS_FONTS.serif}; font-size: 1.05rem; font-weight: 700; margin: 0 0 14px 0; line-height: 1.4; }
  .share-actions { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
  .share-actions button { padding: 10px 16px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border: none; border-radius: 4px; font-weight: 600; cursor: pointer; font-size: 0.95rem; font-family: ${DS_FONTS.sans}; }
  .subscribe-cta { margin: 20px auto; padding: 18px 20px; background: ${DS_COLORS.paperAlt}; border-radius: 8px; max-width: 420px; }
  .subscribe-text { font-family: ${DS_FONTS.serif}; font-size: 1.05rem; margin: 0 0 14px 0; line-height: 1.4; }
  .subscribe-btn { display: inline-block; padding: 10px 20px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border-radius: 4px; text-decoration: none; font-weight: 600; font-size: 0.95rem; font-family: ${DS_FONTS.sans}; }
  /* #4030 (item 2): logo visual — mesma regra de par único (renderJogarPageHtml). */
  .brand-logo-link { display: block; width: 120px; margin: 0 auto 10px; }
  .brand-logo { display: block; width: 100%; height: auto; }
${renderInlineSignupFormStyles()}
  @media (max-width: 600px) {
    .choice { flex-basis: 100%; max-width: 100%; }
    .scroll-hint { display: block; width: 100%; margin: 2px 0 10px; font-size: 0.85rem; font-weight: 600; color: ${DS_COLORS.brand}; }
    .share-card { max-width: 100%; padding: 20px 18px; }
    .share-actions { flex-direction: column; }
    .share-actions button { width: 100%; padding: 14px 16px; font-size: 1.05rem; }
    .subscribe-cta { max-width: 100%; padding: 20px 18px; }
    .subscribe-btn { display: block; width: 100%; box-sizing: border-box; padding: 14px 16px; font-size: 1.05rem; }
    .signup-form { max-width: 100%; padding: 20px 18px; }
    .seq-round-result button { width: 100%; padding: 14px 16px; font-size: 1.05rem; }
    #seq-batch-break button { width: 100%; padding: 14px 16px; font-size: 1.05rem; }
  }
${renderLightboxStyles()}
${renderBrandShellStyles()}
</style>
</head>
<body>
${renderJogarBrandLogoBlock()}
<p class="kicker">É IA?</p>
<hr class="rule">
<h1>Qual imagem foi gerada por IA?</h1>
${bodyHtml}

<!-- #4030 (item 1): link do rodapé pro arquivo removido de novo — o editor
     pediu de volta em #4008 item 7 (260724) e, no MESMO dia, ao jogar a
     versão deployada, pediu pra tirar (ver rationale completo no header da
     seção #3589 acima, item 6). /jogar/arquivo continua vivo (é o arquivo
     do brand web em si — achado ao vivo 260801: já não é mais destino da
     ponte clarice/#3524/#3578, que foi retargetada pro arquivo da própria
     clarice, ver rationale item 6 acima) — só não é mais linkado daqui.
     Texto do link antigo evitado de propósito aqui: esta é uma HTML comment
     que SOBREVIVE no response body — repeti-la faria os testes de regex
     regressão/(doesNotMatch) falsearem positivo contra o próprio comentário. -->
<p class="footer-links"><a href="${htmlEscape(buildBrandSiteUrl(JOGAR_BRAND, "jogar-voltar", "eia-jogar-voltar"))}">Voltar para a ${htmlEscape(info.name)}</a> &nbsp;|&nbsp; <a href="${leaderboardLink}">Ver ranking</a>${quizFallbackLink}</p>
${scriptHtml}
${renderLightboxMarkup()}
${lightboxScript()}
${renderBrandFooter(JOGAR_BRAND)}
</body>
</html>`;
}

/**
 * Handler `GET /jogar` (#3516, rework #3589). `?edition=AAMMDD` explícito e
 * válido preserva o comportamento CLÁSSICO de par único (destino da ponte
 * clarice→arquivo até 260801 — ver rationale item 5/6 acima; achado ao vivo
 * 260801: essa ponte foi retargetada, `?edition=` explícito continua
 * funcionando igual, só não é mais alcançado a partir de `votePageHtml`) —
 * não é mais o default. Sem `?edition=` (ou malformado): serve a SEQUÊNCIA
 * do mês anterior (#3589), a experiência principal do web a partir de agora.
 *
 * Prefixo de list `correct:{yy}{mm}` (mês de conteúdo anterior) em vez de
 * escanear TODO o keyspace `correct:*` — mesma economia de I/O que
 * `handleJogarArchivePage` já faz por ano.
 */
export async function handleJogarPage(url: URL, env: Env, request?: Request): Promise<Response> {
  // #4054: gate por rodada do caminho de fora. #4253 item 3: NÃO é mais "1
  // rodada livre" — o client (`renderJogarPageHtml`/`renderJogarSequencePageHtml`)
  // mantém o cookie NÃO-httponly `ROUNDS_PLAYED_COOKIE` (contador, incrementado
  // a cada voto); aqui, se o valor cruza um múltiplo de `ROUNDS_NUDGE_INTERVAL`
  // (`roundsHitNudgeThreshold`) E não há sessão válida (`readWebSessionEmail`),
  // serve a tela de gate em vez do jogo — nudge recorrente (5ª, 10ª, 15ª...),
  // nunca bloqueio permanente a partir da 1ª rodada.
  // `request` opcional (retrocompat com testes que chamam sem ele — nesse
  // caso o gate nunca ativa, mesmo comportamento pré-#4054).
  // #4109 (achado ao vivo 260727, editor): o gate não pode ser um bloqueio
  // sem saída — `skip_gate=1` (setado pelo link "Continuar sem cadastrar" de
  // `renderJogarGatePage`) libera ESTA navegação específica sem gravar
  // cookie/sessão nenhuma; a próxima transição de rodada volta a checar o
  // servidor normalmente e pode gatear de novo (nudge recorrente, não
  // permanente — decisão do editor, não é bypass permanente).
  const skipGate = url.searchParams.get("skip_gate") === "1";
  if (request && !skipGate) {
    const cookieHeader = request.headers.get("Cookie");
    const roundsPlayedRaw = parseCookieHeader(cookieHeader, ROUNDS_PLAYED_COOKIE);
    const roundsPlayed = roundsPlayedRaw ? parseInt(roundsPlayedRaw, 10) || 0 : 0;
    if (roundsHitNudgeThreshold(roundsPlayed)) {
      const sessionEmail = await readWebSessionEmail(env.COOKIE_HMAC_SECRET, cookieHeader);
      if (!sessionEmail) {
        // #4271: `edition=` sozinho não basta mais pra decidir "isso é uma
        // navegação de verdade pra 1 edição" vs "isso é só o contexto do
        // identify passado por goNext() (linha ~1873, no meio da
        // sequência)" — as duas origens chegavam como a MESMA string na
        // MESMA posição da URL (achado do #4268/#4269, tradeoff aceito
        // então, resolvido agora). goNext() foi atualizado pra mandar
        // `seq_ctx_edition=` em vez de reusar `edition=` quando o gate
        // dispara no meio da sequência — quando esse param está presente,
        // `edition=` NUNCA é o destino de navegação (mesmo que apareça por
        // algum motivo, seqCtxEdition vence: prioriza o comportamento
        // seguro do #4268, nunca reabre o dead end). Só quando
        // `seq_ctx_edition=` está AUSENTE é que um `edition=` válido na URL
        // de entrada é, de fato, uma navegação real pra edição única (ponte
        // clarice/arquivo, ~linha 2190 abaixo) — nesse caso ele vira tanto o
        // contexto do identify quanto o destino a preservar pós-skip/cadastro
        // (`navigationTargetEdition` abaixo, propagado pro skip-link e pro
        // goToGame() em renderJogarGatePage/web-gate.ts).
        // #16369: só formato de edição; fora dele, tratado como ausente.
        const rawSeqCtx = url.searchParams.get("seq_ctx_edition");
        const seqCtxEdition = rawSeqCtx && AAMMDD_RE.test(rawSeqCtx) ? rawSeqCtx : null;
        const rawEdition = url.searchParams.get("edition");
        const genuineEdition = !seqCtxEdition && rawEdition && AAMMDD_RE.test(rawEdition) ? rawEdition : null;
        const gateEdition = seqCtxEdition ?? genuineEdition;
        return new Response(renderJogarGatePage(gateEdition, genuineEdition), {
          // #4160: header dedicado — o client (goNext, mais abaixo neste
          // arquivo) usa ISSO pra decidir se a resposta é a tela de gate, não
          // mais uma busca textual no corpo (`id="gate-form"` morava DENTRO
          // do próprio template literal da página de SEQUÊNCIA — a agulha se
          // encontrava a si mesma e o check nunca dava falso). Header nunca
          // pode aparecer no corpo por acidente — zero acoplamento.
          headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "X-Eia-Gate": "1" },
        });
      }
    }
  }

  const explicitEdition = url.searchParams.get("edition");
  if (explicitEdition && AAMMDD_RE.test(explicitEdition)) {
    const edition = explicitEdition;
    const correctRaw = await env.POLL.get(`correct:${edition}`);
    // #4578: sinaliza a origem "redirect de /vote na versão web de um post"
    // (guard #2262 em vote.ts, merge tag nunca resolvida fora do envio real)
    // — troca o form de identidade padrão pela caixa unificada do gate no
    // pós-voto (ver JogarPageOptions/renderJogarPageHtml acima).
    const postWeb = url.searchParams.get("from") === "post-web";
    return new Response(renderJogarPageHtml({ edition, revealed: correctRaw !== null, postWeb }), {
      headers: {
        "Content-Type": "text/html;charset=utf-8",
        // #4109 (self-review): skip_gate=1 é um bypass de UMA navegação —
        // nunca pode ser `public`, ou um CDN/cache intermediário serviria a
        // versão sem gate pra QUALQUER visitante que caísse na mesma URL
        // cacheada, derrotando o gate pra todo mundo até o max-age expirar.
        "Cache-Control": skipGate ? "no-store" : "public, max-age=120",
      },
    });
  }

  const now = new Date();
  const { yy, mm } = resolvePreviousCalendarMonth(now);
  const keys: string[] = [];
  for await (const k of listAllKeys(env, `correct:${yy}${mm}`)) keys.push(k);
  const editions = resolveJogarSequenceEditions(keys, now);
  // #4005: ordem "por surpresa" — abre com os pares de menor taxa de acerto
  // (fisga o visitante frio); fallback pra ordem cronológica se a amostra
  // for insuficiente (ver reorderJogarSequenceBySurprise acima).
  const accuracyByEdition = await fetchSequenceAccuracy(env, editions);
  const orderedEditions = reorderJogarSequenceBySurprise(editions, accuracyByEdition);
  return new Response(renderJogarSequencePageHtml(orderedEditions), {
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      // #3589: cada rodada grava um voto real — nunca cachear (mesmo
      // racional de Cache-Control: no-store do /jogar/quiz, embora aqui a
      // razão seja side-effect real, não só "sequência sorteada nova").
      "Cache-Control": "no-store",
    },
  });
}

/** Entrada retornada por `GET /jogar/seq-state` — ver `handleJogarSeqState`. */
export interface SeqStateResultEntry {
  edition: string;
  voted: boolean;
  correct: boolean | null;
}

/**
 * Pure (#4443): parseia com segurança o JSON de um agregado
 * `seq:{month}:{identity}` (`SeqMonthMap` em score-counter.ts — mapa
 * `edição -> gabarito`, presença da chave = votou). NUNCA lança.
 *
 * Dois níveis de corrupção, duas respostas diferentes (ambas seguras, mas a
 * segunda é estritamente melhor quando dá pra recuperar):
 *   - Blob inteiro ilegível (JSON inválido, não-objeto, array) → retorna
 *     `null`. O caller (`handleJogarSeqState`) trata `null` como "sem
 *     agregado" e cai no fallback por edição — não arrisca reportar "não
 *     votado" pro mês inteiro por causa de 1 blob corrompido quando a fonte
 *     de verdade (`vote:{edition}:{identity}`) continua íntegra.
 *   - Blob válido com 1 ENTRADA individual de shape inesperado (valor que
 *     não é `boolean`/`null`) → a entrada é descartada, o resto do mapa
 *     sobrevive. Essa entrada específica sai como "não votado" (degrada
 *     silenciosamente só ELA, não o mês inteiro) — mesma disciplina de
 *     `safeParseKv` (vote.ts): 1 registro corrompido nunca derruba o
 *     endpoint nem contamina o resto.
 */
export function parseSeqMonthAggregate(raw: string): Record<string, boolean | null> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const result: Record<string, boolean | null> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === null || typeof v === "boolean") result[k] = v;
    }
    return result;
  } catch {
    return null;
  }
}

/**
 * Handler `GET /jogar/seq-state?email={pseudo-email}&editions={csv AAMMDD}`
 * (#3595 — skip-and-credit, ver rationale na seção acima). Pra CADA edição
 * pedida, reporta se o TOKEN (pseudo-email anônimo, mesmo formato de
 * `anonEmailForToken`) já votou nela e, SE já votou, se acertou — lendo
 * DIRETO a mesma chave `vote:{edition}:{email}` que `handleVote`/
 * `buildAlreadyVotedResponse` (vote.ts) já escrevem/leem (o `correct`
 * gravado ali no momento do voto original, `{choice, ts, correct}` — ver
 * `env.POLL.put(voteKey, ...)` em handleVote). ZERO esquema novo de
 * persistência.
 *
 * Anti-spoiler: `correct` só é populado (não-null) quando `voted === true` —
 * o cliente só pode saber o gabarito de uma edição em que ESTE token já
 * votou antes (o mesmo dado que `/vote` já devolveu a ele na hora). Edição
 * não votada nunca revela `correct` aqui, mesmo que `correct:{edition}` já
 * exista no KV compartilhado. Mesmo nível de exposição já aceito em
 * `/vote` (que hoje já revela "já votou, escolha: X" pra qualquer email
 * passado nos params, sem exigir sig em merge-tag mode) — este endpoint não
 * introduz uma classe de risco nova, só um caminho read-only equivalente.
 *
 * #4035 (fix, achado 260724): a premissa antiga aqui era que `env` chega CRU
 * porque "a chave `vote:{edition}:{email}` não é prefixada por brand" — ISSO
 * É FALSO. `handleVote` (vote.ts) sempre escreve através do `bEnv` do router
 * (`index.ts`, `brandedEnv(env, brand)`), e `brandKvPrefix("web") === "web:"`
 * — o voto real vive em `web:vote:{edition}:{email}`. Este handler CONTINUA
 * recebendo `env` cru do router (mesmo racional do resto de `/jogar*`: o
 * router não tem `?brand=web` nesta URL pra derivar `bEnv` corretamente —
 * ver client script em `renderJogarSequencePageHtml`/`renderJogarArchiveHtml`,
 * nenhum passa `&brand=web`), mas agora prefixa a chave ele mesmo via
 * `brandedNamespace(env.POLL, brandKvPrefix(JOGAR_BRAND))` — este endpoint é
 * EXCLUSIVO do brand `web` por construção (guard `isValidWebToken` abaixo já
 * rejeita qualquer email que não seja um token web), então hardcodear o
 * prefixo aqui é correto e não depende do router adivinhar o brand certo.
 * Bug real: desde que o skip-and-credit (#3595) subiu, este endpoint SEMPRE
 * respondia `voted: false` pra qualquer edição de qualquer token web — o
 * mecanismo estava morto em produção (ver issue #4035 para o relato/evidência
 * completos).
 */
export async function handleJogarSeqState(url: URL, env: Env, request?: Request): Promise<Response> {
  const emailRaw = url.searchParams.get("email");
  const email = emailRaw ? emailRaw.toLowerCase().trim() : emailRaw;
  if (!email || !isValidVoteEmailFormat(email)) {
    return json({ error: "invalid email" }, 400, env);
  }
  // #3976: este endpoint é EXCLUSIVO do brand `web` — o token client-side
  // (`anonEmailForToken`) deve ser UUID v4 sob o domínio reservado, mesmo
  // guard aplicado em `handleVote` quando brand==="web" (vote.ts). Fecha o
  // mesmo vetor de forja aqui: sem isso, um HTTP client externo podia chamar
  // `/jogar/seq-state?email=verify1840428@web.eia.diaria.local&...` e sondar
  // estado de voto pra um token forjado (mesma classe do achado #3976).
  if (!isValidWebToken(email)) {
    return json({ error: "invalid email" }, 400, env);
  }
  // #4035: lê através do namespace BRANDED do brand web — mesmo prefixo que
  // handleVote (vote.ts) usa pra escrever, via bEnv/brandedEnv (index.ts).
  const brandedPoll = brandedNamespace(env.POLL, brandKvPrefix(JOGAR_BRAND));
  const editions = parseSeqStateEditionsParam(url.searchParams.get("editions"));

  // #4115: identidade pós-gate. Desde o #4054, `handleVote` REESCREVE o e-mail
  // do voto pro e-mail real assim que a request carrega um cookie de sessão
  // válido (vote.ts, bloco "identidade pós-gate") — mas este endpoint nem
  // recebia `request`, então sempre lia `vote:{ed}:{token}` e reportava
  // `voted:false` pra tudo que foi votado DEPOIS do gate.
  //
  // Efeito em produção: o jogador voltava, `playIndices` reincluía pares já
  // jogados, ele re-jogava, e o clique caía no caminho "já votou" — que o
  // client trata como corrida e pula SEM creditar (ver `onChoice`). O placar
  // final saía sistematicamente subestimado pra toda sessão que passou pelo
  // gate, e era esse número errado que alimentava o card de compartilhamento.
  //
  // O mesmo jogador legitimamente tem votos em DUAS chaves: sob o token (a
  // rodada livre, antes do gate) e sob o e-mail real (da 2ª rodada em
  // diante). Por isso consultamos as duas identidades e aceitamos a primeira
  // que existir — não basta trocar uma pela outra. Ordem: sessão primeiro
  // (cobre a maioria das rodadas de quem se identificou), token como fallback.
  //
  // `request` é opcional pra retrocompat com os testes que chamam sem ele —
  // ausente ou sem cookie válido, comportamento 100% igual ao pré-#4054.
  //
  // #4121: só conta como identidade primária quando a sessão é `confirmed` —
  // espelha exatamente o critério que `handleVote` (vote.ts) usa pra decidir
  // ONDE o voto foi escrito. Uma sessão `pending` nunca sobrepôs a escrita
  // (o voto continuou sob o token), então tratá-la aqui como primária só
  // faria esta leitura errar a chave (2 gets desperdiçados até cair no
  // fallback do token) — sem essa checagem o resultado final ainda seria
  // correto (o `secondaryIdentity`/fallback abaixo resolve), mas de forma
  // inconsistente com o que foi de fato gravado.
  const session = request
    ? await readWebSession(env.COOKIE_HMAC_SECRET, request.headers.get("Cookie"))
    : null;
  const sessionEmail = session && !session.pending ? session.email : null;
  const secondaryIdentity = sessionEmail && sessionEmail !== email ? email : null;
  // Sessão é a identidade PRIMÁRIA quando existe: pós-gate ela cobre todas as
  // rodadas menos a livre, então a 1ª fase abaixo já resolve quase tudo.
  const primaryIdentity = sessionEmail ?? email;

  // #4443: agrupa as edições pedidas por MÊS — o agregado seq:{month}:{id}
  // resolve o mês inteiro num get só (por identidade), em vez de 1-2 gets por
  // EDIÇÃO (design pré-#4443, ainda vivo abaixo como fallback). Sequência
  // normal cai numa única chave de `editionsByMonth` (o mês anterior
  // inteiro); só cruza pra 2 chaves quando `editions` atravessa a virada do
  // mês (raro, mas suportado). `editionToMonthSlug` nunca retorna null aqui —
  // `parseSeqStateEditionsParam` já filtrou por `AAMMDD_RE`, formato que
  // `editionToMonthSlug` sempre resolve — o `continue` abaixo é defensivo.
  const editionsByMonth = new Map<string, string[]>();
  for (const edition of editions) {
    const month = editionToMonthSlug(edition);
    if (!month) continue;
    const bucket = editionsByMonth.get(month);
    if (bucket) bucket.push(edition);
    else editionsByMonth.set(month, [edition]);
  }

  const resultByEdition = new Map<string, SeqStateResultEntry>();

  // #4443: orçamento COMPARTILHADO por TODOS os grupos de mês desta chamada —
  // generaliza o orçamento do #4115 (que só cobria gets por edição) pra
  // também cobrir os gets NOVOS de checagem de agregado por mês. Sem um teto
  // compartilhado, um `editions` adversarial espalhado por muitos meses
  // distintos multiplicaria gets de agregado sem limite (cada mês, mesmo com
  // 1 edição só, custa no mínimo 1 get de checagem). Mesmo trade-off já
  // documentado no #4115: se o orçamento acabar, o resto volta como "não
  // votado" em vez de estourar o teto de subrequests do Worker.
  let budgetLeft = SEQ_STATE_SUBREQUEST_BUDGET;

  for (const [month, monthEditions] of editionsByMonth) {
    if (budgetLeft <= 0) {
      for (const edition of monthEditions) {
        resultByEdition.set(edition, { edition, voted: false, correct: null });
      }
      continue;
    }

    budgetLeft -= 1;
    const primaryRaw = await brandedPoll.get(seqStateKvKey(month, primaryIdentity));
    const primaryMap = primaryRaw !== null ? parseSeqMonthAggregate(primaryRaw) : null;

    if (primaryMap !== null) {
      // ── Caminho rápido (#4443): agregado presente e legível ─────────────
      // Resolve o mês inteiro com, no máximo, mais 1 get (identidade
      // secundária, quando existe) — ≤4 gets no total pra uma sequência
      // mensal completa (1-2 meses × até 2 identidades). Um blob CORROMPIDO
      // (JSON inválido/shape inesperado) faz `parseSeqMonthAggregate`
      // retornar `null` — cai no fallback abaixo em vez de reportar o mês
      // inteiro como "não votado" por causa de 1 registro ilegível.
      let merged: Record<string, boolean | null> = primaryMap;
      if (secondaryIdentity && budgetLeft > 0) {
        budgetLeft -= 1;
        const secondaryRaw = await brandedPoll.get(seqStateKvKey(month, secondaryIdentity));
        const secondaryMap = secondaryRaw !== null ? parseSeqMonthAggregate(secondaryRaw) : null;
        if (secondaryMap !== null) {
          // Primária vence em conflito (mesma prioridade do design de 2
          // fases abaixo: sessão pós-gate cobre a maioria das rodadas).
          merged = { ...secondaryMap, ...primaryMap };
        }
      }
      for (const edition of monthEditions) {
        // Presença da chave (não o valor) decide "votou": `null` é um voto
        // legítimo sem gabarito ainda conhecido — nunca confundir com "não
        // votado" (mesma semântica anti-spoiler de `SeqMonthMap`).
        if (Object.hasOwn(merged, edition)) {
          resultByEdition.set(edition, { edition, voted: true, correct: merged[edition] });
        } else {
          resultByEdition.set(edition, { edition, voted: false, correct: null });
        }
      }
      continue;
    }

    // ── Fallback (#4115, preservado): agregado AUSENTE pra este mês ───────
    //
    // A 1ª fase resolve as edições deste mês sob a identidade primária (a
    // sessão, quando existe); a 2ª só reconsulta as que ficaram SEM voto,
    // sob a secundária. Ambas as fases (e a checagem de agregado acima)
    // consomem do MESMO `budgetLeft` compartilhado — `affordable`/`toRecheck`
    // truncam pra nunca estourar o orçamento total da chamada.
    const affordable = monthEditions.slice(0, budgetLeft);
    for (const edition of monthEditions.slice(budgetLeft)) {
      resultByEdition.set(edition, { edition, voted: false, correct: null });
    }
    budgetLeft -= affordable.length;

    const firstPass = await Promise.all(
      affordable.map((edition) => brandedPoll.get(`vote:${edition}:${primaryIdentity}`)),
    );
    const rawByEdition = new Map<string, string | null>();
    affordable.forEach((edition, i) => rawByEdition.set(edition, firstPass[i]));

    const foundViaSecondary = new Set<string>();
    if (secondaryIdentity) {
      const missing = affordable.filter((edition) => rawByEdition.get(edition) === null);
      const toRecheck = missing.slice(0, budgetLeft);
      budgetLeft -= toRecheck.length;
      const secondPass = await Promise.all(
        toRecheck.map((edition) => brandedPoll.get(`vote:${edition}:${secondaryIdentity}`)),
      );
      toRecheck.forEach((edition, i) => {
        if (secondPass[i] !== null) {
          rawByEdition.set(edition, secondPass[i]);
          foundViaSecondary.add(edition);
        }
      });
    }

    // #4443 (self-heal): monta o agregado desta consulta a partir do que foi
    // resolvido agora — separado por identidade (a MESMA identidade que
    // originalmente escreveu cada `vote:` também é a dona do agregado
    // correspondente, espelhando o write path real em `updateScoreByMonth`,
    // vote.ts). Grava pra que a PRÓXIMA leitura deste (mês, identidade) caia
    // no caminho rápido acima — o mês antigo custa o preço velho uma vez só.
    const primaryUpdates: Record<string, boolean | null> = {};
    const secondaryUpdates: Record<string, boolean | null> = {};
    for (const edition of affordable) {
      const raw = rawByEdition.get(edition) ?? null;
      if (!raw) {
        resultByEdition.set(edition, { edition, voted: false, correct: null });
        continue;
      }
      let correct: boolean | null = null;
      try {
        const parsed = JSON.parse(raw) as { correct?: boolean | null };
        correct = typeof parsed.correct === "boolean" ? parsed.correct : null;
      } catch {
        // Registro corrompido — trata como votado mas sem gabarito conhecido
        // (mesma disciplina de safeParseKv em vote.ts: nunca derruba o
        // endpoint por causa de 1 registro malformado).
        correct = null;
      }
      resultByEdition.set(edition, { edition, voted: true, correct });
      if (foundViaSecondary.has(edition)) secondaryUpdates[edition] = correct;
      else primaryUpdates[edition] = correct;
    }

    // Best-effort/fail-soft: falha na escrita do self-heal nunca derruba a
    // resposta — a próxima chamada simplesmente repete este fallback.
    try {
      if (Object.keys(primaryUpdates).length > 0) {
        await brandedPoll.put(seqStateKvKey(month, primaryIdentity), JSON.stringify(primaryUpdates));
      }
      if (secondaryIdentity && Object.keys(secondaryUpdates).length > 0) {
        await brandedPoll.put(seqStateKvKey(month, secondaryIdentity), JSON.stringify(secondaryUpdates));
      }
    } catch (e) {
      console.error(JSON.stringify({ event: "seq_state_self_heal_failed", month, error: String(e) }));
    }
  }

  const results: SeqStateResultEntry[] = editions.map(
    (edition): SeqStateResultEntry => resultByEdition.get(edition) ?? { edition, voted: false, correct: null },
  );
  return new Response(JSON.stringify(results), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders(env),
    },
  });
}

// ── #3519: arquivo de pares passados ────────────────────────────────────────
//
// Sub-issue [S] do EPIC #3514 — visitante novo (chegando via share, #3517)
// não deve esbarrar em "volte amanhã": oferece os pares de edições PASSADAS
// como conteúdo jogável imediato. Decisões de design (ver PR #3519):
//
//   1. Rota: `GET /jogar/arquivo` (índice) + `/jogar?edition={AAMMDD}` pro
//      par individual — reusa literalmente o hook `?edition=` que o #3516 já
//      deixou reservado (`resolveJogarEdition`), em vez de criar uma rota
//      nova `/jogar/{edicao}`. Zero mudança em `handleJogarPage`/
//      `renderJogarPageHtml` — o form de voto, a identidade anônima, o
//      anti-spoiler e o CTA de assinatura já funcionam para QUALQUER edição
//      válida passada pelo query param (comportamento já coberto pelos testes
//      do #3516: `?edition=` malformado cai no default; `?edition=` válido
//      mas sem gabarito ainda renderiza normalmente com a cópia "pré-
//      revelação" — mesmo tratamento gracioso que o par do dia já tem quando
//      a pipeline ainda não terminou. Não duplicamos esse guard aqui.).
//
//   2. Fonte da lista: as mesmas chaves `correct:{edition}` que já alimentam
//      `/leaderboard/{YYYY}/arquivo` (#2867/#3113) — `extractEditionsForYear`
//      + `listAllKeys` (leaderboard-routes.ts) reusados sem duplicação. Só
//      entram edições com gabarito FECHADO (`correct:{edition}` definido) e
//      não-futuras (mesma guarda defensiva #3113 item 9) — exatamente o
//      critério de aceite "arquivo lista pares fechados". Lido do KV CRU
//      (não branded) — mesmo racional do resto do arquivo: `correct:{edition}`
//      é fato público compartilhado entre brands, não dado do brand `web`.
//
//   3. Par corrente excluído: mesmo com gabarito já fechado, a edição de HOJE
//      nunca aparece na listagem — ela já é o padrão de `/jogar` (sem
//      `?edition=`); o arquivo é estritamente o retrospecto, evita conteúdo
//      duplicado entre as duas páginas.
//
//   4. Pontuação: NÃO reimplementamos gate nenhum em `/vote` — o voto em
//      edição arquivada via `/jogar?edition=X&brand=web` já é aceito hoje
//      pelo gate existente (`web:valid_editions` nunca populado → fail-open,
//      mesmo padrão do brand `clarice`, #2018) e conta pro leaderboard
//      mensal do brand `web` normalmente. Decisão conservadora: sem
//      diferenciação de pontos entre par do dia e par de arquivo (a issue
//      deixava em aberto "decidir na implementação"; manter o mesmo
//      mecanismo simples do resto do produto evita introduzir um sistema de
//      pontuação paralelo só pro brand `web` nesta entrega [S]).
//
//   5. Anti-spoiler: preservado por construção — `renderJogarPageHtml` nunca
//      rotula qual imagem é a IA antes do voto, fechada ou não (mesmo teste
//      `renderJogarPageHtml pure render` do #3516 cobre isso com
//      `revealed: true`). O arquivo só adiciona a LISTAGEM; a revelação
//      continua exclusivamente pós-voto via `/vote`.

/**
 * Pure (#3519): resolve o ano da listagem do arquivo. `?year=YYYY` explícito
 * (formato + range sensato) tem prioridade; ausente/malformado cai no ano
 * corrente em BRT — nunca lança, mesma disciplina de `resolveJogarEdition`
 * (página pública de entrada não pode 400/500 por um param mal formado).
 */
export function resolveJogarArchiveYear(rawYear: string | null, now: Date): string {
  if (rawYear && /^\d{4}$/.test(rawYear)) {
    const y = parseInt(rawYear, 10);
    if (y >= 2000 && y <= 2099) return rawYear;
  }
  const today = todayAammddBrt(now);
  return `20${today.slice(0, 2)}`;
}

/**
 * Pure (#3524): reforço contextual de assinatura no ÍNDICE do arquivo —
 * distinto de `renderSubscribeCtaBlock` (o CTA PRINCIPAL, revelado só
 * pós-voto/pós-quiz, #3518) por design: aqui o visitante ainda não jogou
 * nada nesta página (é o índice de edições, não um par jogável) — um botão
 * `hidden`-then-revealed não se aplica, e mostrar o CTA cheio de cara
 * duplicaria visualmente o mesmo bloco que aparece segundos depois assim que
 * o visitante clica em qualquer edição (`/jogar?edition=…` → mesmo
 * `renderJogarPageHtml` de sempre). Decisão conservadora: uma frase única,
 * sempre visível (sem JS/hidden), no rodapé do índice — reforço leve, não
 * uma 2ª conversão concorrente. Reusa `buildSubscribeUrl()` (mesmo destino/
 * UTM do CTA principal, #3518) — o funil de atribuição não distingue "veio
 * do índice do arquivo" vs. "veio pós-voto"; ambos são o mesmo `eia-standalone`
 * (decisão aceitável: a issue #3524 só exige o funil distinguir
 * newsletter/share/embed, não sub-origens dentro do próprio `/jogar`).
 */
export function renderArchiveSubscribeReinforcement(): string {
  const url = buildSubscribeUrl();
  return `<p class="sub archive-subscribe-reinforcement">Isso chega pronto na sua caixa de entrada todo dia — <a href="${htmlEscape(url)}" target="_blank" rel="noopener">assine a diar.ia.br</a>.</p>`;
}

/**
 * Pure render (#3519): página de índice do arquivo — lista as edições
 * FECHADAS do ano (já filtradas/ordenadas DESC pelo caller via
 * `extractEditionsForYear`), agrupadas por mês (`groupEditionsByMonth`,
 * reusado de leaderboard-routes.ts). Cada item linka pra `/jogar?edition=…`
 * (identidade anônima) — NÃO pra `/leaderboard/{year}/arquivo/{edition}`
 * (fluxo de e-mail digitado do arquivo "assinante", #2867), que exigiria o
 * visitante sair do modo anônimo do `/jogar`.
 *
 * #4008 item 6: cada `<li>` carrega um placeholder de badge
 * (`data-badge="{edition}"`, texto inicial "—") que o script client-side
 * abaixo preenche via `GET /jogar/seq-state` (mesmo endpoint que a sequência
 * já usa pro skip-and-credit, #3595) — ✓ acertou, ✗ errou, — nunca jogou.
 * Server-side não sabe o token anônimo (vive só em localStorage/cookie do
 * navegador, #3516) — por isso o preenchimento É client-side, com fallback
 * "—" (nunca joguei) se o fetch falhar ou não houver token ainda.
 */
export function renderJogarArchiveHtml(editions: string[], year: string): string {
  const info = BRAND_INFO[JOGAR_BRAND];
  const sections = groupEditionsByMonth(editions, JOGAR_BRAND, year)
    .map((g) => {
      const items = g.editions
        .map((ed) => `<li data-edition="${htmlEscape(ed)}"><span class="archive-badge" data-badge="${htmlEscape(ed)}">—</span> <a href="/jogar?edition=${htmlEscape(ed)}">${htmlEscape(formatEditionDate(ed))}</a></li>`)
        .join("\n");
      return `<h2 class="month-heading">${htmlEscape(g.monthLabel)}</h2>\n<ul>${items}</ul>`;
    })
    .join("\n");
  const rows = sections || "<ul><li>Nenhuma edição disponível ainda.</li></ul>";
  const pageTitle = `Arquivo — É IA? | ${info.name}`;
  const seoMeta = renderSeoMeta({
    title: pageTitle,
    description: `Jogue pares de edições passadas do "É IA?" — arquivo de ${htmlEscape(year)} da ${info.name}. Adivinhe qual imagem foi gerada por IA.`,
    path: "/jogar/arquivo",
    brand: JOGAR_BRAND,
  });

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${pageTitle}</title>
${seoMeta}
${renderAnalyticsHead()}
<style>
  body { font-family: ${DS_FONTS.sans}; max-width: 640px; margin: 40px auto; padding: 0 20px; color: ${DS_COLORS.ink}; background: ${DS_COLORS.paper}; }
  h1 { font-family: ${DS_FONTS.serif}; font-size: 1.7rem; font-weight: 600; letter-spacing: -0.02em; margin-bottom: 4px; }
  p.sub { color: ${DS_COLORS.ink}; font-size: 0.95rem; }
  ul { list-style: none; padding: 0; margin-top: 20px; }
  li { padding: 12px 8px; border-bottom: 1px solid ${DS_COLORS.rule}; font-size: 1.02rem; }
  a { color: ${DS_COLORS.ink}; text-decoration: underline; }
  .kicker { font-family: ${DS_FONTS.sans}; font-size: 0.72rem; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: ${DS_COLORS.ink}; margin: 0 0 12px 0; }
  .month-heading { font-family: ${DS_FONTS.sans}; font-size: 0.78rem; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: ${DS_COLORS.brand}; margin: 28px 0 0; }
  .month-heading + ul { margin-top: 8px; }
  /* #4008 item 6: badge de memória (✓/✗/—) — largura fixa pra não deslocar
     o texto do link quando o script troca "—" por "✓"/"✗" (glifos de
     largura variável). Ink sólido (sem cor por estado) — mesma disciplina
     de #3113 item 6 ("hierarquia vem de tamanho/peso, não de cor"). */
  .archive-badge { display: inline-block; width: 1.1em; text-align: center; font-weight: 700; }
${renderBrandShellStyles()}
</style>
</head>
<body>
<p class="kicker">É IA? — arquivo</p>
<hr class="rule">
<h1>Jogue edições passadas</h1>
<p class="sub">Pares de dias anteriores — vote e veja na hora se acertou. Só edições já reveladas entram aqui, o par de hoje fica em <a href="/jogar">/jogar</a>.</p>
${rows}
${renderArchiveSubscribeReinforcement()}
<p class="footer-links"><a href="/jogar">Voltar pro par de hoje</a> &nbsp;|&nbsp; <a href="${leaderboardHref(JOGAR_BRAND)}">Ver ranking</a></p>
${renderBrandFooter(JOGAR_BRAND)}
<script>
(function () {
  // #4008 item 6: preenche os badges de memória (✓ acertou / ✗ errou / —
  // nunca jogou) via GET /jogar/seq-state — mesmo endpoint read-only que a
  // sequência (#3595) já usa. Token é read-ONLY aqui (nunca cria um novo) —
  // visitante sem token ainda não jogou NADA, então "—" (default
  // server-rendered) já é a resposta correta sem precisar de fetch.
  var editions = ${jsonForScript(editions)};
  if (!editions.length) return;
  function readCookie(name) {
    var m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
    return m ? decodeURIComponent(m[1]) : null;
  }
  var token = null;
  try { token = window.localStorage.getItem("eia_web_token"); } catch (e) {}
  if (!token) token = readCookie("eia_web_token");
  if (!token) return; // sem histórico — badges seguem "—" (server-rendered default)
  var email = token + "@web.eia.diaria.local";
  var url = "/jogar/seq-state?email=" + encodeURIComponent(email) + "&editions=" + encodeURIComponent(editions.join(","));
  fetch(url).then(function (res) {
    if (!res.ok) throw new Error("seq-state fetch failed");
    return res.json();
  }).then(function (results) {
    results.forEach(function (r) {
      var el = document.querySelector('[data-badge="' + r.edition + '"]');
      if (!el) return;
      el.textContent = r.voted ? (r.correct === true ? "✓" : "✗") : "—";
    });
  }).catch(function () {
    // Fail-soft — badges seguem "—" default, o arquivo continua 100% jogável
    // mesmo se /jogar/seq-state estiver fora do ar.
  });
})();
</script>
</body>
</html>`;
}

/**
 * Handler `GET /jogar/arquivo` (#3519). `env` CRU (não branded) — mesmo
 * padrão de `handleJogarPage`: lê `correct:{edition}` compartilhado, fato
 * público sobre a edição, não dado do brand `web`.
 */
export async function handleJogarArchivePage(url: URL, env: Env): Promise<Response> {
  const now = new Date();
  const year = resolveJogarArchiveYear(url.searchParams.get("year"), now);
  const yy = year.slice(2);
  const keys: string[] = [];
  for await (const k of listAllKeys(env, `correct:${yy}`)) keys.push(k);
  const today = todayAammddBrt(now);
  const editions = extractEditionsForYear(keys, year, now).filter((ed) => ed !== today);
  return new Response(renderJogarArchiveHtml(editions, year), {
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}

// ── #3520: quiz relâmpago — N pares seguidos, score compartilhável ─────────
//
// Sub-issue [S] do EPIC #3514, construída sobre a fundação #3516 (identidade
// anônima, `/jogar?edition=`) + #3519 (arquivo de pares FECHADOS, reusa
// `extractEditionsForYear`'s racional de "só edição com gabarito público e
// não-futura") + #3517 (motor de share, ver `QuizSharePayload` em share.ts).
// Decisões de design (ver PR #3520 para rationale completo):
//
//   1. Rota: `GET /jogar/quiz?n=N` — índice novo, não um query param em
//      `/jogar` (evitaria complicar `resolveJogarEdition`/`renderJogarPageHtml`
//      que já tratam de outra coisa — o par ÚNICO do dia/arquivo). Mesmo
//      padrão de path dedicado já usado por `/jogar/arquivo` (#3519).
//
//   2. Fonte dos pares: MESMAS chaves `correct:{edition}` que alimentam o
//      arquivo (#3519) — só que sem filtro de ANO (o quiz sorteia do universo
//      inteiro de edições fechadas, não de um ano específico) e com exclusão
//      explícita do dia corrente mesmo que já tenha gabarito definido (ver
//      item 5, guard crítico de anti-spoiler em `handleQuizAnswer`).
//
//   3. Placar 100% client-side, NUNCA escrito no KV — ver rationale completo
//      no header de share.ts ("Score do quiz é 100% CLIENT-SIDE"). Cada
//      rodada só LÊ o gabarito público via `GET /jogar/quiz/answer`
//      (sem side-effect); nenhuma chamada a `/vote` acontece. Satisfaz o
//      critério de aceite #3520 ("não contamina o ranking mensal") por
//      construção, sem precisar de nenhum branch condicional em
//      `handleVote`/`vote.ts` (arquivo mais sensível do worker — dedup,
//      Durable Object — zero mudança ali).
//
//   4. Sem sessão/seed servidor pra anti-replay (a issue original sugeria
//      "seed no KV/cookie pra evitar replay-farm"). Decisão CONSERVADORA:
//      omitido deliberadamente — como o placar não entra em NENHUM ranking
//      (item 3), "farmar" o quiz não tem nenhum payoff competitivo, só
//      vaidade sem custo real (mesmo racional já aceito pro `SIG_LENGTH`
//      truncado do card de voto único, ver header de share.ts). Implementar
//      anti-replay real exigiria justamente o "estado servidor pesado" que a
//      issue pede pra evitar — sobre-engenharia pra um risco de blast radius
//      zero. Cada `GET /jogar/quiz` sorteia uma sequência NOVA (sem cache,
//      `Cache-Control: no-store`) — recarregar a página já dá um quiz
//      diferente, suficiente pra não ser um "spoiler permanente" reusável.
//
//   5. Anti-spoiler — o guard mais importante desta issue: `handleQuizAnswer`
//      rejeita qualquer `edition >= hoje` (BRT) INDEPENDENTE de
//      `correct:{edition}` já existir no KV. Sem este guard, um leitor
//      poderia chamar `GET /jogar/quiz/answer?edition={hoje}` DIRETAMENTE
//      (sem passar pela UI) e descobrir o gabarito do par do dia ANTES de
//      votar em `/jogar` — o gabarito pode ser definido no KV antes do
//      e-mail sair (mesmo racional já documentado no header deste arquivo
//      pro `handleJogarPage`). O quiz só pode revelar respostas de edições
//      ESTRITAMENTE passadas, nunca a de hoje, mesmo que já "fechada"
//      administrativamente.
//
//   6. Requer JavaScript (progressive enhancement NÃO preservado aqui, ao
//      contrário de `/jogar`/`/jogar/arquivo`). Decisão conservadora: um
//      fallback sem-JS exigiria ou N page-loads inteiras (uma por rodada,
//      com placar tracked via query string/cookie — reintroduz o "estado
//      servidor pesado" que o item 4 evita) ou uma reimplementação paralela
//      da UI em HTML puro. `<noscript>` linka de volta pro `/jogar` (par do
//      dia, 100% funcional sem JS) — nunca um dead-end.
//
//   7. Pontuação: mesma decisão do #3519 — sem diferenciação de pontos entre
//      par do dia/arquivo/quiz (aliás o quiz nem GRAVA pontos, ver item 3).

/** Tamanho mínimo/máximo/default do quiz — issue sugere "5 ou 10 pares";
 * MIN=3 garante que "quiz" seja mais que 1-2 rodadas, MAX=10 limita o custo
 * de imagens carregadas numa sessão (mesmo teto sugerido na issue). */
export const QUIZ_MIN_N = 3;
export const QUIZ_MAX_N = 10;
export const QUIZ_DEFAULT_N = 5;

/**
 * Pure (#3520): resolve quantas rodadas o quiz pedido deve ter — clamped em
 * [QUIZ_MIN_N, QUIZ_MAX_N]. `?n=` ausente/malformado (não-inteiro, NaN) cai
 * no default, nunca lança (mesma disciplina de `resolveJogarEdition`: página
 * pública de entrada não pode 400/500 por um param mal formado). Note que
 * este é o tamanho PEDIDO — a quantidade REAL de rodadas jogáveis pode ser
 * menor se não houver edições fechadas suficientes (ver `pickQuizEditions`).
 */
export function resolveQuizSize(rawN: string | null): number {
  if (!rawN || !/^-?\d+$/.test(rawN)) return QUIZ_DEFAULT_N;
  const n = parseInt(rawN, 10);
  if (n < QUIZ_MIN_N) return QUIZ_MIN_N;
  if (n > QUIZ_MAX_N) return QUIZ_MAX_N;
  return n;
}

/**
 * Pure (#3520): extrai TODAS as edições com gabarito fechado (qualquer ano),
 * excluindo hoje e futuro — mesmo racional de `extractEditionsForYear`
 * (#3519), sem o filtro de ano (o quiz sorteia do universo inteiro de
 * edições disponíveis, não de um ano específico). Ordem de retorno não
 * importa aqui (`pickQuizEditions` embaralha) — dedup via Set.
 */
export function extractAllClosedEditions(correctKeyNames: string[], now: Date = new Date()): string[] {
  const today = todayAammddBrt(now);
  const set = new Set<string>();
  for (const k of correctKeyNames) {
    const edition = k.startsWith("correct:") ? k.slice("correct:".length) : k;
    if (!AAMMDD_RE.test(edition)) continue;
    if (edition >= today) continue; // hoje/futuro nunca entram no quiz (anti-spoiler)
    set.add(edition);
  }
  return [...set];
}

/**
 * Pure (#3520): sorteia até `n` edições SEM repetição de `available` (Fisher-
 * Yates parcial). `rng` injetável pra determinismo em teste (default
 * `Math.random`). Se `available.length < n`, retorna `available.length`
 * itens (nunca lança/preenche com duplicata) — "edições insuficientes" vira
 * um quiz mais curto, não um erro (critério de aceite #3520).
 */
export function pickQuizEditions(available: string[], n: number, rng: () => number = Math.random): string[] {
  const pool = [...available];
  const count = Math.min(Math.max(n, 0), pool.length);
  const picked: string[] = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.floor(rng() * pool.length);
    picked.push(pool[idx]);
    pool.splice(idx, 1);
  }
  return picked;
}

/**
 * Pure render (#3520): página do quiz relâmpago. `editions` já sorteadas
 * pelo caller (`handleJogarQuizPage`) — esta função só embute o array (sem
 * revelar NENHUM gabarito, só os AAMMDD, que não são spoiler — o gabarito só
 * é buscado rodada-a-rodada via `/jogar/quiz/answer`, depois do voto do
 * leitor, mesma disciplina anti-gaming do resto do produto) e monta o
 * shell/JS que conduz as rodadas inteiramente no cliente.
 *
 * `editions.length === 0` → mensagem amigável (sem edições fechadas
 * suficientes ainda) em vez de renderizar um quiz vazio quebrado.
 */
export function renderJogarQuizPageHtml(editions: string[]): string {
  const info = BRAND_INFO[JOGAR_BRAND];
  const total = editions.length;
  const pageTitle = `Quiz relâmpago — É IA? | ${info.name}`;
  const seoMeta = renderSeoMeta({
    title: pageTitle,
    description: `${total > 0 ? total : "Vários"} pares seguidos, direto do "É IA?" — acerte o máximo possível e compartilhe seu placar.`,
    path: "/jogar/quiz",
    brand: JOGAR_BRAND,
  });

  const emptyStateHtml = `<p class="sub">Ainda não há edições fechadas suficientes pra montar o quiz relâmpago — volte em breve.</p>
<p class="footer-links"><a href="/jogar">Jogar o par de hoje</a> &nbsp;|&nbsp; <a href="/jogar/arquivo">Ver arquivo</a></p>`;

  const quizBodyHtml = total === 0 ? emptyStateHtml : `<p class="sub" id="quiz-progress">Par 1 de ${total} — acertos: 0</p>

<noscript><p class="sub">O quiz relâmpago precisa de JavaScript. <a href="/jogar">Jogue o par de hoje sem JavaScript.</a></p></noscript>

<div id="quiz-play">
  <div class="choices" id="quiz-choices"></div>
  <div id="quiz-round-result" class="quiz-round-result" hidden></div>
</div>

<div id="quiz-final" class="quiz-final" hidden>
  <p class="result-msg quiz-final-score"></p>
  <div id="quiz-share-slot" hidden></div>
</div>

${renderQuizSubscribeCtaBlock()}
${renderInlineSignupFormBlock()}`;

  const scriptHtml = total === 0 ? "" : `<script>
(function () {
  var editions = ${jsonForScript(editions)};
  var total = editions.length;
  var round = 0;
  var score = 0;
  var answered = false;

  var choicesEl = document.getElementById("quiz-choices");
  var progressEl = document.getElementById("quiz-progress");
  var roundResultEl = document.getElementById("quiz-round-result");
  var playEl = document.getElementById("quiz-play");
  var finalEl = document.getElementById("quiz-final");
  var subscribeCta = document.getElementById("jogar-subscribe-cta");
  var signupForm = document.getElementById("jogar-signup-form"); // #3580

  function imgUrl(edition, side) {
    return "/img/img-" + edition + "-01-eia-" + side + ".jpg";
  }

  function renderRound() {
    answered = false;
    roundResultEl.hidden = true;
    roundResultEl.innerHTML = "";
    var edition = editions[round];
    progressEl.textContent = "Par " + (round + 1) + " de " + total + " — acertos: " + score;
    // #4125 (item 3): width/height reservam o box na proporção 16:9
    // (800x450) ANTES do load, mesmo fix de CLS do #3607 já aplicado às
    // outras 2 superfícies que trocam .choice img via innerHTML (par único,
    // sequência) — o quiz é o modo que mais troca imagem por sessão (várias
    // rodadas seguidas) e ficou de fora sem racional documentado.
    choicesEl.innerHTML =
      '<div class="choice"><img src="' + imgUrl(edition, "A") + '" width="800" height="450" alt="Imagem A" loading="lazy"><button type="button" class="quiz-choice-btn" data-choice="A">Essa é a IA (A)</button></div>' +
      '<p class="scroll-hint">↓ Veja também a Imagem B antes de decidir</p>' +
      '<div class="choice"><img src="' + imgUrl(edition, "B") + '" width="800" height="450" alt="Imagem B" loading="lazy"><button type="button" class="quiz-choice-btn" data-choice="B">Essa é a IA (B)</button></div>';
  }

  function setChoiceButtonsDisabled(disabled) {
    var btns = choicesEl.querySelectorAll(".quiz-choice-btn");
    for (var i = 0; i < btns.length; i++) btns[i].disabled = disabled;
  }

  function advance() {
    round++;
    if (round >= total) {
      showFinal();
      return;
    }
    renderRound();
  }

  function showFinal() {
    if (playEl) playEl.hidden = true;
    finalEl.hidden = false;
    var scoreEl = finalEl.querySelector(".quiz-final-score");
    if (scoreEl) scoreEl.textContent = "Você acertou " + score + " de " + total + "!";
    var slot = document.getElementById("quiz-share-slot");
    fetch("/jogar/quiz/result?score=" + encodeURIComponent(String(score)) + "&total=" + encodeURIComponent(String(total)))
      .then(function (res) { if (!res.ok) throw new Error("result fetch failed"); return res.text(); })
      .then(function (html) {
        if (!slot) return;
        slot.innerHTML = html;
        slot.hidden = false;
      })
      .catch(function () {});
    if (subscribeCta) subscribeCta.hidden = false;
    if (signupForm) signupForm.hidden = false; // #3580: revela o cadastro inline no fim do quiz
  }

  function onChoice(choice) {
    if (answered) return;
    answered = true;
    setChoiceButtonsDisabled(true);
    var edition = editions[round];
    fetch("/jogar/quiz/answer?edition=" + encodeURIComponent(edition))
      .then(function (res) {
        if (!res.ok) throw new Error("answer fetch failed");
        return res.json();
      })
      .then(function (data) {
        var isCorrect = data.correct === choice;
        if (isCorrect) score++;
        roundResultEl.hidden = false;
        roundResultEl.innerHTML =
          '<p class="result-msg">' + (isCorrect ? "Acertou!" : "Essa não — a resposta era " + data.correct + ".") + "</p>" +
          '<button type="button" id="quiz-next-btn">' + (round + 1 < total ? "Próximo par" : "Ver resultado") + "</button>";
        var nextBtn = document.getElementById("quiz-next-btn");
        if (nextBtn) nextBtn.addEventListener("click", advance);
      })
      .catch(function () {
        // Falha de rede não deve travar o quiz — reabilita os botões pra
        // tentar a rodada de novo (não avança/não pontua, evita placar
        // inconsistente com uma rodada que nunca foi confirmada).
        answered = false;
        setChoiceButtonsDisabled(false);
      });
  }

  choicesEl.addEventListener("click", function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest(".quiz-choice-btn") : null;
    if (!btn) return;
    onChoice(btn.getAttribute("data-choice"));
  });

  renderRound();
})();
</script>
${shareButtonScript("#quiz-share-slot")}
${inlineSignupScript("jogar")}`;

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${pageTitle}</title>
${seoMeta}
${renderAnalyticsHead()}
<style>
  body { font-family: ${DS_FONTS.sans}; font-size: 17px; max-width: 560px; margin: 40px auto; padding: 0 20px; text-align: center; color: ${DS_COLORS.ink}; background: ${DS_COLORS.paper}; }
  h1 { font-family: ${DS_FONTS.serif}; font-size: 1.5rem; margin-bottom: 4px; letter-spacing: -0.01em; }
  p.sub { color: ${DS_COLORS.ink}; font-size: 0.95rem; }
  .kicker { font-family: ${DS_FONTS.sans}; font-size: 0.72rem; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: ${DS_COLORS.ink}; margin: 0 0 12px 0; }
  .choices { display: flex; gap: 12px; margin: 20px 0; justify-content: center; flex-wrap: wrap; }
  .choice { flex: 1 1 240px; max-width: 260px; }
  /* #4125 (item 3): aspect-ratio 16:9 (800x450, mesma proporção das imagens
     do É IA?) — reforço CSS do fix de CLS (#3607) pro browser que ignorar os
     atributos width/height do <img> (ver renderRound() no script abaixo). */
  .choice img { width: 100%; height: auto; aspect-ratio: 16 / 9; border-radius: 6px; display: block; background: ${DS_COLORS.paperAlt}; }
  .choice button { margin-top: 8px; width: 100%; padding: 10px 12px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border: none; border-radius: 4px; font-weight: 600; cursor: pointer; font-size: 1rem; font-family: ${DS_FONTS.sans}; }
  .choice button:disabled { opacity: 0.5; cursor: not-allowed; }
  a { color: ${DS_COLORS.ink}; text-decoration: underline; }
  .scroll-hint { display: none; }
  #quiz-round-result[hidden], #quiz-final[hidden], #jogar-subscribe-cta[hidden], #jogar-signup-form[hidden] { display: none; }
  .result-msg { font-family: ${DS_FONTS.serif}; font-size: 1.3rem; line-height: 1.4; margin: 20px 0; }
  .quiz-round-result button { margin-top: 4px; padding: 10px 16px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border: none; border-radius: 4px; font-weight: 600; cursor: pointer; font-size: 0.95rem; font-family: ${DS_FONTS.sans}; }
  .share-card { margin: 24px auto; padding: 18px 20px; background: ${DS_COLORS.paperAlt}; border-radius: 8px; max-width: 420px; }
  .share-text { font-family: ${DS_FONTS.serif}; font-size: 1.05rem; margin: 0 0 14px 0; line-height: 1.4; }
  .share-actions { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
  .share-actions button { padding: 10px 16px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border: none; border-radius: 4px; font-weight: 600; cursor: pointer; font-size: 0.95rem; font-family: ${DS_FONTS.sans}; }
  .subscribe-cta { margin: 20px auto; padding: 18px 20px; background: ${DS_COLORS.paperAlt}; border-radius: 8px; max-width: 420px; }
  .subscribe-text { font-family: ${DS_FONTS.serif}; font-size: 1.05rem; margin: 0 0 14px 0; line-height: 1.4; }
  .subscribe-btn { display: inline-block; padding: 10px 20px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border-radius: 4px; text-decoration: none; font-weight: 600; font-size: 0.95rem; font-family: ${DS_FONTS.sans}; }
${renderInlineSignupFormStyles()}
  @media (max-width: 600px) {
    .choice { flex-basis: 100%; max-width: 100%; }
    .scroll-hint { display: block; width: 100%; margin: 2px 0 10px; font-size: 0.85rem; font-weight: 600; color: ${DS_COLORS.brand}; }
    .share-card { max-width: 100%; padding: 20px 18px; }
    .share-actions { flex-direction: column; }
    .share-actions button { width: 100%; padding: 14px 16px; font-size: 1.05rem; }
    .subscribe-cta { max-width: 100%; padding: 20px 18px; }
    .subscribe-btn { display: block; width: 100%; box-sizing: border-box; padding: 14px 16px; font-size: 1.05rem; }
    .signup-form { max-width: 100%; padding: 20px 18px; }
  }
${renderLightboxStyles()}
${renderBrandShellStyles()}
</style>
</head>
<body>
<p class="kicker">É IA? — quiz relâmpago</p>
<hr class="rule">
<h1>Quiz relâmpago</h1>
${quizBodyHtml}

<p class="footer-links"><a href="${htmlEscape(buildBrandSiteUrl(JOGAR_BRAND, "jogar-voltar", "eia-jogar-voltar"))}">Voltar para a ${htmlEscape(info.name)}</a> &nbsp;|&nbsp; <a href="/jogar">Jogar o par de hoje</a> &nbsp;|&nbsp; <a href="/jogar/arquivo">Ver arquivo</a> &nbsp;|&nbsp; <a href="${leaderboardHref(JOGAR_BRAND)}">Ver ranking</a></p>
${renderBrandFooter(JOGAR_BRAND)}
${scriptHtml}
${renderLightboxMarkup()}
${lightboxScript()}
</body>
</html>`;
}

/**
 * Handler `GET /jogar/quiz` (#3520). `env` CRU — lê `correct:*` compartilhado
 * pra montar o universo de edições jogáveis (mesmo racional de
 * `handleJogarArchivePage`). `Cache-Control: no-store` — cada request sorteia
 * uma sequência NOVA (ver item 4 do rationale acima); cachear serviria o
 * MESMO quiz repetidamente.
 */
export async function handleJogarQuizPage(url: URL, env: Env): Promise<Response> {
  const now = new Date();
  const requestedN = resolveQuizSize(url.searchParams.get("n"));
  const keys: string[] = [];
  for await (const k of listAllKeys(env, "correct:")) keys.push(k);
  const available = extractAllClosedEditions(keys, now);
  const editions = pickQuizEditions(available, requestedN);
  return new Response(renderJogarQuizPageHtml(editions), {
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Handler `GET /jogar/quiz/answer?edition=AAMMDD` (#3520). Endpoint público
 * SEM side-effect (só leitura do gabarito já público) — nunca escreve no KV,
 * é o que garante que o quiz nunca poluí score/leaderboard (ver rationale no
 * header de share.ts).
 *
 * Guard crítico de anti-spoiler: `edition >= hoje` (BRT) é rejeitado com 403
 * INDEPENDENTE de `correct:{edition}` já existir no KV — o gabarito de hoje
 * pode ser definido antes do e-mail sair (mesmo racional documentado no
 * header do arquivo pra `handleJogarPage`); sem este guard, chamar este
 * endpoint diretamente com `edition=hoje` vazaria a resposta do par do dia
 * ANTES do leitor votar em `/jogar`.
 */
export async function handleQuizAnswer(url: URL, env: Env): Promise<Response> {
  const edition = url.searchParams.get("edition");
  if (!edition || !AAMMDD_RE.test(edition)) {
    return json({ error: "invalid edition" }, 400, env);
  }
  const today = todayAammddBrt(new Date());
  if (edition >= today) {
    return json({ error: "edition not eligible for quiz — reveals only past closed editions" }, 403, env);
  }
  const correct = await env.POLL.get(`correct:${edition}`);
  if (correct !== "A" && correct !== "B") {
    return json({ error: "not found" }, 404, env);
  }
  return json({ edition, correct }, 200, env);
}

/**
 * #3589 (self-review #2038, achado corrigido no mesmo PR — não só
 * comentado, mesmo precedente de #3117/#3120): teto de `total` aceito por
 * `resolveQuizResultParams`/`GET /jogar/quiz/result`. NÃO é mais
 * `QUIZ_MAX_N` (10) — este endpoint agora é reusado LITERALMENTE por
 * `renderJogarSequencePageHtml` (`/jogar` default, a sequência do mês
 * anterior), cujo `total` realista é o número de edições fechadas do mês
 * (até ~23 dias úteis num mês de 31 dias) — bem acima do teto do quiz
 * relâmpago. Usar `QUIZ_MAX_N` aqui rejeitaria `/jogar/quiz/result` com
 * 400 pra QUALQUER sequência mensal real, quebrando o card de
 * compartilhamento final da sequência silenciosamente (o `.catch` no
 * cliente engole o 400 — mesmo risco documentado abaixo pro `QUIZ_MIN_N`).
 * `31` cobre o mês civil mais longo possível — generoso o bastante pra
 * nunca rejeitar um total real de nenhum dos dois callers (quiz ≤10,
 * sequência ≤~23), sem re-abrir a validação pra "qualquer número" (ainda
 * finito e pequeno o bastante pra não servir de vetor de abuso — mesmo
 * racional de "forja só produz vaidade sem efeito no sistema", ver
 * rationale no header de share.ts). `QUIZ_MAX_N` continua intocado — segue
 * bound o TAMANHO PEDIDO de um quiz novo (`resolveQuizSize`), sem relação
 * com este teto.
 */
export const QUIZ_RESULT_MAX_TOTAL = 31;

/**
 * Pure (#3520, teto ajustado #3589): valida `score`/`total` recebidos de
 * `GET /jogar/quiz/result`. `null` pra qualquer forma inválida (não-inteiro,
 * `total` fora de [1, QUIZ_RESULT_MAX_TOTAL], `score` negativo ou > `total`)
 * — nunca lança.
 *
 * Self-review #2038 (achado corrigido, não só comentado — mesmo precedente
 * de #3117): o piso do `total` aqui é `1`, NÃO `QUIZ_MIN_N`. `QUIZ_MIN_N`
 * bound o TAMANHO PEDIDO de um quiz novo (`resolveQuizSize`) — mas
 * `pickQuizEditions` pode legitimamente devolver MENOS rodadas que isso
 * quando o pool de edições fechadas é pequeno (ex: lançamento do produto,
 * só 1-2 edições fechadas ainda). Usar `QUIZ_MIN_N` como piso aqui rejeitaria
 * `/jogar/quiz/result?score=1&total=1` justamente no cenário "edições
 * insuficientes" que é critério de aceite explícito da #3520 — o placar do
 * quiz jogaria normalmente, mas o card de compartilhamento final falharia
 * silenciosamente (o `.catch` no cliente engole o 400).
 *
 * Nota (ver rationale no header de share.ts): não há verificação contra
 * respostas REAIS aqui — `score`/`total` são confiados do cliente. Trade-off
 * deliberado (forja só produz vaidade sem efeito no sistema).
 *
 * #4120: `rawOrigin` opcional — `"sequence"` marca que quem chamou foi a
 * SEQUÊNCIA (`renderJogarSequencePageHtml`, `showBatchBreak`/`showFinal`),
 * não o quiz relâmpago de verdade. Qualquer outro valor (ausente, "quiz",
 * lixo) vira `undefined` no payload retornado — mesmo comportamento de
 * antes do #4120 (payload sem a chave `origin`, tratado como "quiz" por todo
 * consumidor downstream). Comparação estrita por igualdade (não um parser
 * de enum) é suficiente aqui: o pior caso de um valor inesperado é só
 * "não vira sequência" — sem risco de segurança (mesmo racional de
 * `score`/`total` não-verificados, ver nota acima). */
export function resolveQuizResultParams(
  rawScore: string | null,
  rawTotal: string | null,
  rawOrigin?: string | null,
): QuizSharePayload | null {
  if (!rawScore || !rawTotal) return null;
  if (!/^\d+$/.test(rawScore) || !/^\d+$/.test(rawTotal)) return null;
  const score = parseInt(rawScore, 10);
  const total = parseInt(rawTotal, 10);
  if (total < 1 || total > QUIZ_RESULT_MAX_TOTAL) return null;
  if (score < 0 || score > total) return null;
  return rawOrigin === "sequence" ? { score, total, origin: "sequence" } : { score, total };
}

/**
 * Handler `GET /jogar/quiz/result?score=X&total=N[&origin=sequence]` (#3520,
 * `origin` desde #4120). Assina o `QuizSharePayload` e retorna DIRETO o
 * bloco `renderQuizShareCardBlock` (não uma página inteira) — o cliente
 * injeta a resposta via `slot.innerHTML` sem precisar de DOMParser (ao
 * contrário do fetch de `/vote` em `renderJogarPageHtml`, cuja resposta é
 * uma página completa da qual só um fragmento é extraído).
 */
export async function handleQuizResult(url: URL, env: Env): Promise<Response> {
  const payload = resolveQuizResultParams(
    url.searchParams.get("score"),
    url.searchParams.get("total"),
    url.searchParams.get("origin"), // #4120: "sequence" quando vem de showBatchBreak/showFinal da sequência
  );
  if (!payload) {
    return json({ error: "invalid score/total" }, 400, env);
  }
  const token = await encodeQuizShareToken(env.POLL_SECRET, payload);
  return new Response(renderQuizShareCardBlock(token, payload), {
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(env),
    },
  });
}
