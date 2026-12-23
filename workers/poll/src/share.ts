/**
 * workers/poll/src/share.ts (#3517)
 *
 * Share card pós-jogo do "É IA?" standalone — o motor de divulgação do EPIC
 * #3514. Construído sobre a fundação do #3516 (brand `web`, página `/jogar`,
 * slot `#jogar-result-slot` reservado explicitamente pra este momento).
 *
 * Fluxo:
 *   1. Voto novo em brand=web (vote.ts:handleVote) monta um `SharePayload`
 *      `{edition, correct}` e assina via `encodeShareToken` (HMAC com
 *      `POLL_SECRET` — mesmo secret já usado em /vote e /set-name, nenhum
 *      secret novo). O token vai embutido no HTML de resultado
 *      (`votePageHtml`, index.ts) como um bloco `#jogar-share-card` com os 2
 *      botões de compartilhamento — visível diretamente pra quem navega até
 *      /vote (progressive enhancement: funciona sem JS).
 *   2. `/jogar` (jogar.ts) intercepta o submit do voto via `fetch` (em vez de
 *      deixar a navegação nativa acontecer) e injeta o MESMO bloco
 *      `#jogar-share-card` — extraído via `DOMParser` do HTML que /vote
 *      retornou — dentro do slot reservado `#jogar-result-slot`, sem sair da
 *      página. Qualquer falha de rede cai pra navegação nativa (nunca perde
 *      o voto do leitor).
 *   3. O link compartilhado é `/share/{token}` — página com meta tags OG/
 *      Twitter (og:image AGORA populado, fechando a lacuna documentada em
 *      #3106: antes não existia NENHUMA imagem buscável via HTTP no worker;
 *      agora `/og/{token}` gera uma imagem SVG determinística a partir do
 *      payload assinado). Token inválido/adulterado NUNCA vira dead-end —
 *      redireciona pro jogo (baixo risco: sem PII, sem ação destrutiva).
 *
 * Decisões de design (ver PR #3517 para rationale completo):
 *
 *   - **OG image é SVG** (`Content-Type: image/svg+xml`), não PNG rasterizado.
 *     `workers/poll` não tem NENHUMA dependência de bundling hoje (só
 *     wrangler/typescript em devDependencies) — rasterizar PNG exigiria uma
 *     lib WASM nova (satori + resvg, ex: `workers-og`, sugerida no esboço da
 *     issue) cujo impacto no bundle size do Workers free tier (o plano da
 *     conta na época; hoje Workers Paid, #12533) não dá pra
 *     validar sem um `wrangler deploy` real (fora do escopo desta sessão —
 *     guard explícito de não fazer deploy). SVG puro é: (a) pure function
 *     testável sem infra nova, (b) zero risco de bundle-size, (c) renderiza
 *     perfeito no navegador pra quem abre o link direto. Risco aceito:
 *     Facebook/WhatsApp têm suporte inconsistente pra SVG como og:image
 *     (Twitter/X e Discord aceitam) — se o editor confirmar que o preview não
 *     renderiza no WhatsApp real, migrar pra rasterização é um follow-up
 *     isolado (troca só `renderShareCardSvg` + Content-Type, sem mexer em
 *     payload/rotas/assinatura).
 *   - **Payload = só `{edition, correct}`** — SEM o score total "X de Y"
 *     sugerido como exemplo de copy no esboço da issue. Buscar o score total
 *     exigiria uma leitura adicional de `score:{email}` DEPOIS do
 *     `Promise.all` de `updateScore` em `handleVote` — tecnicamente simples,
 *     mas `handleVote` é um dos arquivos mais sensíveis do worker (dedup,
 *     guard-keys idempotentes, Durable Object). Reduzir o payload ao que já
 *     está 100% em escopo em `handleVote` SEM nenhuma leitura KV extra
 *     minimiza o blast radius nesse arquivo. "Acertei X de Y" fica
 *     documentado como follow-up natural (ex: junto de #3518, que já vai
 *     mexer em stats pós-voto).
 *   - **Sem PII no payload** (mandato da issue): só `edition` (AAMMDD
 *     público) e `correct` (boolean|null) — nenhum email/token do jogador.
 *   - **Assinatura HMAC truncada a 16 hex chars (64 bits)**: o pior caso de
 *     forja é alguém fabricar um card "eu acertei" falso pra si mesmo — sem
 *     NENHUM efeito colateral no sistema (nenhuma escrita KV, nenhum voto,
 *     nenhuma pontuação real alterada). Não é segredo de alto risco, então
 *     trocar um pouco de margem de segurança por uma URL mais compacta (mais
 *     fácil de compartilhar) é aceitável — 64 bits ainda inviabiliza
 *     brute-force casual.
 *   - **Token inválido em `/share/{token}` → 302 pra `/jogar`** (nunca 404
 *     dead-end): um link de baixo risco compartilhado quebrado ainda deve
 *     converter tráfego pro jogo, alinhado ao objetivo do EPIC #3514
 *     ("motor de divulgação").
 */
import { jsonForScript, CYCLE_EDITION_RE, isValidVoteEditionFormat, htmlEscape, formatEditionDateForBrand, type Brand, BRAND_INFO, renderBrandFooter, renderBrandShellStyles, renderSeoMeta, PUBLIC_GAME_BASE_URL, PUBLIC_GAME_DISPLAY_HOST, SUBSCRIBE_UTM_SOURCE } from "./lib"; // #3701: share/og deste arquivo são exclusivos do brand web — domínio de marca; #3978: utm_source fixo do funil; #4119: isValidVoteEditionFormat/CYCLE_EDITION_RE — token de share passa a aceitar edição de ciclo Clarice (formatEditionDate direto não é mais usado aqui — ver formatShareEditionDate)
import { DS_COLORS, DS_FONTS } from "./ds-tokens.generated";
import { renderAnalyticsHead } from "../../../scripts/lib/shared/seo-meta.ts"; // #5498: container GTM
import { hmacSign } from "./index";
import {
  SHARE_UTM_CAMPAIGN as REGISTRY_SHARE_UTM_CAMPAIGN,
  QUIZ_SHARE_UTM_CAMPAIGN as REGISTRY_QUIZ_SHARE_UTM_CAMPAIGN,
} from "./utm-registry"; // #4041

/** Payload assinado embutido no token de compartilhamento — sem PII (ver
 * rationale no header do arquivo). */
export interface SharePayload {
  edition: string;
  /** true=acertou, false=errou, null=gabarito ainda não revelado quando votou. */
  correct: boolean | null;
}

/** Comprimento do sig truncado no token — ver rationale no header do arquivo. */
const SIG_LENGTH = 16;

/**
 * #3978: utm_campaign fixo dos links de compartilhamento do resultado de par
 * único — `SUBSCRIBE_UTM_SOURCE` (utm_source) + `utm_medium` dinâmico
 * (social/whatsapp/copy, já existente) completam o funil. Antes, os 3
 * botões de share (`renderShareCardBlock`) e o CTA "Jogar agora" de
 * `renderSharePageHtml` carregavam só utm_medium (ou, no CTA,
 * `utm_source=share` hardcoded — um valor PRÓPRIO desalinhado da convenção
 * `eia-standalone` usada em todo o resto do funil) — nenhum utm_campaign.
 */
const SHARE_UTM_CAMPAIGN = REGISTRY_SHARE_UTM_CAMPAIGN; // #4041: registry único

/** #3978: mesmo racional de `SHARE_UTM_CAMPAIGN`, pro card/CTA do quiz relâmpago. */
const QUIZ_SHARE_UTM_CAMPAIGN = REGISTRY_QUIZ_SHARE_UTM_CAMPAIGN; // #4041: registry único

/** Pure: serializa o payload pra um corpo compacto e determinístico (vira a
 * mensagem assinada por `encodeShareToken`). Formato: `{AAMMDD}.{0|1|-}`. */
export function serializeSharePayload(payload: SharePayload): string {
  const correctChar = payload.correct === true ? "1" : payload.correct === false ? "0" : "-";
  return `${payload.edition}.${correctChar}`;
}

/** Pure: inverso de `serializeSharePayload`. Retorna `null` pra qualquer
 * forma fora do padrão — nunca lança (mesma disciplina de
 * `resolveJogarEdition` em jogar.ts: input malformado não pode derrubar uma
 * rota pública).
 *
 * #4119: antes só casava `edition` de 6 dígitos (AAMMDD) — `serializeSharePayload`
 * nunca validou o formato no ENCODE (só grava `${edition}.${correctChar}` cru),
 * então um voto `brand=clarice` (edição em formato de ciclo `YYMM-MM`, ex:
 * "2606-07") gerava um token que assinava/codificava normalmente mas NUNCA
 * decodificava de volta aqui — `/share/{token}` sempre caía no fallback
 * "token inválido" (302 pra `/jogar`) e `/og/{token}` sempre 404, mesmo com
 * assinatura HMAC válida. 100% dos shares vindos de voto clarice quebravam.
 * Fix: extrai `edition` como "tudo antes do ÚLTIMO ponto" (mesmo padrão de
 * `decodeShareToken` acima, que já separa body/sig do mesmo jeito) e valida a
 * FORMA com `isValidVoteEditionFormat` (lib.ts) — o mesmo helper combinado
 * `AAMMDD_RE.test(edition) || CYCLE_EDITION_RE.test(edition)` já usado em todo
 * o resto do worker (`handleVote`/`handleStats`/`handleEditions`, ver #3297)
 * em vez de reexpressar o par de regex inline aqui. Mantém a MESMA leniência
 * de antes pro ramo AAMMDD (6 dígitos, sem validação semântica de mês/dia —
 * isso é responsabilidade de `formatEditionDate` downstream) — só ESTENDE o
 * alfabeto aceito, nunca afrouxa o que já era aceito. Tokens AAMMDD já
 * emitidos/circulando continuam decodificando idênticos (`isValidVoteEditionFormat`
 * é um superset estrito de `AAMMDD_RE` sozinho). */
export function deserializeSharePayload(body: string): SharePayload | null {
  const match = /^(.+)\.([01-])$/.exec(body);
  if (!match) return null;
  const [, edition, correctChar] = match;
  if (!isValidVoteEditionFormat(edition)) return null;
  const correct = correctChar === "1" ? true : correctChar === "0" ? false : null;
  return { edition, correct };
}

/** Monta+assina o token compartilhável. HMAC com `POLL_SECRET` — mesmo
 * secret já usado por `/vote`/`/set-name`, nenhum secret novo. */
export async function encodeShareToken(secret: string, payload: SharePayload): Promise<string> {
  const body = serializeSharePayload(payload);
  const sig = (await hmacSign(secret, body)).slice(0, SIG_LENGTH);
  return `${body}.${sig}`;
}

/** Decodifica+verifica um token. Retorna `null` pra token ausente, malformado
 * ou adulterado (sig mismatch) — nunca lança (`/share`/`/og` são rotas
 * públicas). Comparação constant-time (mesmo padrão de `hmacVerify` em
 * index.ts), mas contra o sig TRUNCADO — não dá pra reusar `hmacVerify`
 * direto (ele espera o HMAC completo de 64 hex chars). */
export async function decodeShareToken(secret: string, token: string): Promise<SharePayload | null> {
  const lastDot = token.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === token.length - 1) return null;
  const body = token.slice(0, lastDot);
  const sig = token.slice(lastDot + 1);
  const expected = (await hmacSign(secret, body)).slice(0, SIG_LENGTH);
  if (expected.length !== sig.length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  if (diff !== 0) return null;
  return deserializeSharePayload(body);
}

/** Pure: mensagem de compartilhamento (usada no OG description, no texto do
 * card, e no payload do Web Share API). Curta o bastante pra não estourar o
 * SVG do card (ver `renderShareCardSvg`).
 *
 * `brand` opcional (default "web", comportamento pré-#4065 preservado nos
 * call sites que não conhecem o brand de origem — `/share/{token}`/`/og/
 * {token}`, #3701, deliberadamente genéricos). #4065 follow-up (achado
 * 260727, ao vivo): desde #4065 o card renderiza pro brand `clarice` também,
 * que é o ÚNICO brand cuja edição vem no formato de ciclo (`CYCLE_EDITION_RE`,
 * "YYMM-MM") — sem passar o brand real aqui, `formatEditionDate` (genérico,
 * só entende AAMMDD por design — #3113 item 13) devolvia o slug cru pro
 * leitor. O call site que RENDERIZA direto no resultado do voto (`votePageHtml`
 * em index.ts) conhece o brand de verdade e passa explicitamente.
 *
 * Achado ao vivo 260801: "de hoje" fixo pressupõe cadência DIÁRIA — errado
 * pra `clarice` (`leaderboardPeriod === "year"`, cadência mensal), onde
 * `dateLabel` já é só "mês de ano" (sem dia, ver `formatEditionDateForBrand`).
 * "Acertei o 'É IA?' de hoje (agosto de 2026)!" lia como se a edição de um
 * dia específico fosse "agosto inteiro". Mesmo padrão brand-aware de
 * `renderStreakSuffix`/`leaderboardPeriodWord` (lib.ts): swap "de hoje" →
 * "deste mês" quando o brand é mensal. */
export function buildShareText(payload: SharePayload, brand: Brand = "web"): string {
  const dateLabel = formatEditionDateForBrand(payload.edition, brand);
  const question = "Você consegue diferenciar uma foto real de uma gerada por IA?";
  const periodPhrase = BRAND_INFO[brand].leaderboardPeriod === "year" ? "deste mês" : "de hoje";
  if (payload.correct === true) {
    return `Acertei o "É IA?" ${periodPhrase} (${dateLabel})! ${question} ${PUBLIC_GAME_DISPLAY_HOST}/jogar`;
  }
  if (payload.correct === false) {
    return `Não foi dessa vez no "É IA?" ${periodPhrase} (${dateLabel}). ${question} ${PUBLIC_GAME_DISPLAY_HOST}/jogar`;
  }
  return `Já votei no "É IA?" ${periodPhrase} (${dateLabel}) — resultado sai em breve. ${question} ${PUBLIC_GAME_DISPLAY_HOST}/jogar`;
}

/**
 * Pure: JS de wiring dos botões de compartilhamento (Web Share API + WhatsApp
 * + fallback copiar-link), delegado a partir de `containerSelector` —
 * funciona tanto pro bloco renderizado direto em `votePageHtml` (container =
 * `#jogar-share-card`, presente no load) quanto pro bloco injetado
 * dinamicamente em `/jogar` (container = `#jogar-result-slot`/
 * `#seq-share-slot`, presente no load MESMO antes do conteúdo ser injetado —
 * delegação de evento cobre filhos futuros). Retorna a tag `<script>`
 * completa, pronta pra interpolar.
 *
 * #3679: botão WhatsApp dedicado (`data-share-action="whatsapp"`, link
 * `wa.me`) — o "Compartilhar" (Web Share API) já abre o share sheet do SO em
 * mobile, que PODE incluir o WhatsApp, mas (a) não existe em desktop
 * (`navigator.share` ausente na maioria dos browsers desktop, cai direto pro
 * fallback "copiar link") e (b) exige 1 tap a mais (escolher o app dentro do
 * share sheet) — um link `wa.me` abre o WhatsApp em 1 clique em qualquer
 * plataforma.
 *
 * #4065 follow-up (achado 260727, ao vivo): WhatsApp e "Copiar link" mandavam
 * SÓ `shareUrl`, na aposta de que o unfurl de OG (`/share/{token}`,
 * `renderSeoMeta`) mostraria o texto sozinho ao desenrolar o link. Na prática
 * isso falha em dois casos comuns: (a) o unfurl do WhatsApp é assíncrono —
 * quem digita e manda rápido envia só a URL crua, sem preview nenhum; (b)
 * "Copiar link" cola em QUALQUER lugar (e-mail, SMS, bloco de notas), onde
 * não existe unfurl algum — o texto nunca aparece. Agora os dois combinam
 * `shareText + shareUrl` (mesma dupla que `navigator.share` já usa pro
 * Compartilhar nativo) — redundância mínima (o texto já cita o domínio por
 * extenso, o link no fim é o de fato clicável/rastreado com UTM), mas
 * garante que a mensagem nunca chega vazia de contexto.
 */
export function shareButtonScript(containerSelector: string): string {
  return `<script>
(function () {
  var container = document.querySelector(${jsonForScript(containerSelector)});
  if (!container) return;
  container.addEventListener("click", function (ev) {
    var target = ev.target && ev.target.closest ? ev.target.closest("[data-share-action]") : null;
    if (!target || !container.contains(target)) return;
    var shareUrl = target.getAttribute("data-share-url");
    var shareText = target.getAttribute("data-share-text");
    var action = target.getAttribute("data-share-action");
    if (action === "native" && navigator.share) {
      navigator.share({ text: shareText, url: shareUrl }).catch(function () {});
      return;
    }
    var textAndUrl = shareText ? (shareText + " " + shareUrl) : shareUrl;
    if (action === "whatsapp") {
      window.open("https://wa.me/?text=" + encodeURIComponent(textAndUrl), "_blank", "noopener");
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(textAndUrl).then(function () {
        var original = target.textContent;
        target.textContent = "Link copiado!";
        setTimeout(function () { target.textContent = original; }, 2000);
      }).catch(function () { window.prompt("Copie o texto:", textAndUrl); });
    } else {
      window.prompt("Copie o texto:", textAndUrl);
    }
  });
})();
</script>`;
}

/**
 * Pure: bloco HTML do card de compartilhamento — mesma estrutura reusada em
 * `votePageHtml` (index.ts, visível direto) e extraída via `DOMParser` por
 * `/jogar` (jogar.ts, injetada no slot). `id="jogar-share-card"` é o
 * contrato entre as duas pontas — não renomear sem atualizar jogar.ts.
 */
export function renderShareCardBlock(token: string, payload: SharePayload, brand: Brand = "web"): string {
  const text = buildShareText(payload, brand);
  // #3978: utm_source/utm_campaign completam o funil (antes só utm_medium).
  const shareParams = (medium: string) => new URLSearchParams({
    utm_source: SUBSCRIBE_UTM_SOURCE,
    utm_medium: medium,
    utm_campaign: SHARE_UTM_CAMPAIGN,
  }).toString();
  const shareUrlNative = `${PUBLIC_GAME_BASE_URL}/share/${encodeURIComponent(token)}?${shareParams("social")}`;
  // #3679: utm_medium próprio (não reusa "social" do botão nativo) — funil
  // mensurável separa quem veio de WhatsApp de quem veio do share sheet do SO.
  const shareUrlWhatsapp = `${PUBLIC_GAME_BASE_URL}/share/${encodeURIComponent(token)}?${shareParams("whatsapp")}`;
  const shareUrlCopy = `${PUBLIC_GAME_BASE_URL}/share/${encodeURIComponent(token)}?${shareParams("copy")}`;
  return `<div id="jogar-share-card" class="share-card">
  <p class="share-text">${htmlEscape(text)}</p>
  <div class="share-actions">
    <button type="button" data-share-action="native" data-share-url="${htmlEscape(shareUrlNative)}" data-share-text="${htmlEscape(text)}">Compartilhar</button>
    <button type="button" data-share-action="whatsapp" data-share-url="${htmlEscape(shareUrlWhatsapp)}" data-share-text="${htmlEscape(text)}">WhatsApp</button>
    <button type="button" data-share-action="copy" data-share-url="${htmlEscape(shareUrlCopy)}" data-share-text="${htmlEscape(text)}">Copiar link</button>
  </div>
</div>`;
}

/**
 * #4119: `/og/{token}` e `/share/{token}` (abaixo) NUNCA conheceram o brand
 * de origem do voto — o payload assinado do token é `{edition, correct}`,
 * sem `brand` (ampliar o payload agora invalidaria a assinatura de TODO
 * token já emitido e circulando, mesmo trade-off já aceito pra `SIG_LENGTH`,
 * ver header do arquivo). Antes do #4119 isso não importava na prática: só
 * edição AAMMDD completava o round-trip (`deserializeSharePayload` rejeitava
 * ciclo), então `formatEditionDate` genérico (só entende AAMMDD) bastava
 * pros dois call sites abaixo. Desde que o #4119 abriu o round-trip pra
 * edição de ciclo Clarice (`CYCLE_EDITION_RE`, "YYMM-MM"), formatá-la como
 * AAMMDD devolveria o slug CRU pro leitor (mesmo fallback defensivo de
 * `formatEditionDate` pra forma desconhecida) — a mesma classe de regressão
 * que o #4065 já tinha fechado pro texto de `buildShareText` (que recebe
 * brand explícito de quem chama, `votePageHtml`).
 *
 * Resolvido sem exigir o brand de verdade: `CYCLE_EDITION_RE` é
 * auto-identificável, e por CONSTRUÇÃO o único brand que produz edição
 * nesse formato é `clarice` (`web`/`diaria` sempre emitem AAMMDD — ver
 * `BRAND_INFO`/`editionToMonthSlug` em lib.ts). Basta despachar pro branch
 * "year" de `formatEditionDateForBrand` quando a FORMA do edition bate com
 * o ciclo, e pro formato AAMMDD padrão caso contrário — puramente uma chave
 * de lookup de FORMATAÇÃO, não uma inferência de identidade real (pior caso
 * de errar, que não ocorre na prática, é só afetar a string exibida).
 *
 * Achado ao vivo 260801 (review de PR): desde que `buildShareText` também
 * usa `brand` pra escolher "de hoje" vs "deste mês" (não só o formato da
 * data), o "pior caso" acima ficou um pouco mais largo — um token de share
 * LEGADO de clarice em formato AAMMDD (pré-#2115, ainda decodificável,
 * assinatura nunca invalidada) inferiria `brand="web"` aqui e mostraria "de
 * hoje" pra uma edição que na verdade era mensal. Mesma classe de risco já
 * aceita pelo rationale acima (edge case de token antigo, nunca ocorre pra
 * links novos, pior caso é só a string exibida) — não vale ampliar o
 * payload assinado por isso, só registrando que agora também afeta escolha
 * de palavra, não só granularidade de data.
 */
function inferDateFormatBrand(edition: string): Brand {
  return CYCLE_EDITION_RE.test(edition) ? "clarice" : "web";
}

/** #4119: variante de `formatEditionDate`/`formatEditionDateForBrand` pra
 * call sites que só têm o `edition` cru do token, sem brand — ver rationale
 * completo em `inferDateFormatBrand` acima. Usada por `renderShareCardSvg`. */
export function formatShareEditionDate(edition: string): string {
  return formatEditionDateForBrand(edition, inferDateFormatBrand(edition));
}

/**
 * Pure: card visual 1200×630 (proporção OG padrão) servido por `/og/{token}`.
 * SVG puro — ver rationale de design no header do arquivo sobre por que não é
 * PNG rasterizado. Textos mantidos curtos deliberadamente (SVG `<text>` não
 * faz wrap automático) — polish de wrapping dinâmico fica de follow-up.
 */
export function renderShareCardSvg(payload: SharePayload): string {
  const dateLabel = htmlEscape(formatShareEditionDate(payload.edition)); // #4119: self-describing, ver rationale acima
  const resultLabel = payload.correct === true ? "Acertou!" : payload.correct === false ? "Quase!" : "Já votou!";
  const sub = payload.correct === true
    ? "Diferencia IA de foto real?"
    : payload.correct === false
    ? "Foi por pouco — e você?"
    : "Resultado sai em breve.";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <rect width="1200" height="630" fill="${DS_COLORS.paper}"/>
  <rect x="0" y="0" width="1200" height="14" fill="${DS_COLORS.brand}"/>
  <text x="80" y="150" font-family="${DS_FONTS.sans}" font-size="30" font-weight="700" letter-spacing="4" fill="${DS_COLORS.ink}">É IA?</text>
  <text x="80" y="280" font-family="${DS_FONTS.serif}" font-size="96" font-weight="700" fill="${DS_COLORS.ink}">${htmlEscape(resultLabel)}</text>
  <text x="80" y="350" font-family="${DS_FONTS.sans}" font-size="36" fill="${DS_COLORS.ink}">${sub}</text>
  <text x="80" y="410" font-family="${DS_FONTS.sans}" font-size="26" fill="${DS_COLORS.ink}">Edição de ${dateLabel}</text>
  <text x="80" y="570" font-family="${DS_FONTS.sans}" font-size="32" font-weight="700" fill="${DS_COLORS.brand}">${PUBLIC_GAME_DISPLAY_HOST}/jogar</text>
</svg>`;
}

export interface SharePageOptions {
  token: string;
  payload: SharePayload;
  /** `?utm_medium=` lido da própria URL de `/share/{token}` (default "link")
   * — repassado pro CTA `/jogar?utm_source=eia-standalone&utm_medium=...&utm_campaign=eia-share`
   * (#3978, mensurável no funil, item de aceite da issue). */
  utmMedium: string;
}

/**
 * Pure: página `GET /share/{token}` — o destino que os unfurlers (WhatsApp/
 * LinkedIn/etc.) buscam ao expandir o link compartilhado. `renderSeoMeta`
 * (lib.ts) agora recebe `imageUrl` (#3517) — antes desta issue nenhuma
 * página do worker populava og:image/twitter:image (ver rationale #3106 em
 * lib.ts).
 */
export function renderSharePageHtml(opts: SharePageOptions): string {
  const { token, payload, utmMedium } = opts;
  // #4119: brand desconhecido aqui por design (ver rationale de
  // `inferDateFormatBrand` acima) — infere pra escolher o FORMATO DE DATA
  // certo dentro de `buildShareText`. Achado 260801: desde que `buildShareText`
  // também usa `brand` pra escolher "de hoje"/"deste mês", a inferência agora
  // afeta essa palavra também, não só a granularidade da data — mesmo trade-off
  // já aceito (ver o parágrafo final do rationale acima).
  const text = buildShareText(payload, inferDateFormatBrand(payload.edition));
  const ogImageUrl = `${PUBLIC_GAME_BASE_URL}/og/${encodeURIComponent(token)}`;
  // #3978: utm_source era "share" hardcoded (valor PRÓPRIO, desalinhado da
  // convenção `eia-standalone` usada no resto do funil) e sem utm_campaign
  // nenhum. utm_medium preservado dinâmico (herdado do link compartilhado).
  const jogarParams = new URLSearchParams({
    utm_source: SUBSCRIBE_UTM_SOURCE,
    utm_medium: utmMedium || "link",
    utm_campaign: SHARE_UTM_CAMPAIGN,
  });
  const jogarHref = `/jogar?${jogarParams.toString()}`;
  const pageTitle = "É IA? — resultado compartilhado | diar.ia.br";
  const seoMeta = renderSeoMeta({
    title: pageTitle,
    description: text,
    path: `/share/${encodeURIComponent(token)}`,
    imageUrl: ogImageUrl,
    brand: "web", // #3701: share pages são exclusivas do brand web (ver header do arquivo)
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
  body { font-family: ${DS_FONTS.sans}; font-size: 17px; max-width: 560px; margin: 40px auto; padding: 0 20px; text-align: center; color: ${DS_COLORS.ink}; background: ${DS_COLORS.paper}; }
  .kicker { font-family: ${DS_FONTS.sans}; font-size: 0.72rem; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: ${DS_COLORS.ink}; margin: 0 0 12px 0; }
  img.share-card-img { width: 100%; height: auto; border-radius: 8px; display: block; margin: 20px 0; background: ${DS_COLORS.paperAlt}; }
  p.share-text { font-family: ${DS_FONTS.serif}; font-size: 1.25rem; line-height: 1.4; }
  a.cta { display: inline-block; margin-top: 20px; padding: 12px 24px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border-radius: 6px; text-decoration: none; font-weight: 600; }
${renderBrandShellStyles()}
</style>
</head>
<body>
<p class="kicker">É IA?</p>
<hr class="rule">
<img class="share-card-img" src="${htmlEscape(ogImageUrl)}" alt="Card de resultado do jogo É IA?">
<p class="share-text">${htmlEscape(text)}</p>
<a class="cta" href="${htmlEscape(jogarHref)}">Jogar agora</a>
${renderBrandFooter("web")}
</body>
</html>`;
}

// ── Quiz relâmpago — score compartilhável (#3520) ────────────────────────────
//
// Sub-issue [S] do EPIC #3514, construída sobre a fundação #3516/#3519
// (identidade anônima, arquivo de pares fechados) + o motor de compartilhamento
// #3517 (HMAC token → OG SVG → página de destino). Decisões de design (ver PR
// #3520 para rationale completo):
//
//   - **Payload dedicado (`QuizSharePayload = {score, total}`), NÃO uma
//     extensão do `SharePayload` existente.** `deserializeSharePayload` usa um
//     regex estrito (`/^(\d{6})\.([01-])$/`) que rejeitaria um corpo de quiz;
//     bifurcar em tipo+funções+rotas (`/quiz-og/`, `/quiz-share/`) próprias
//     evita qualquer mudança no parsing já testado do #3517 (zero risco de
//     regressão no card de voto único) — o preço é ~80 linhas quase-duplicadas
//     aqui, aceito deliberadamente pela mesma razão que o resto do worker já
//     duplica CSS por página (cada rota é autocontida).
//   - **Score do quiz é 100% CLIENT-SIDE, nunca escrito no KV.** O critério de
//     aceite da issue #3520 ("não contamina o ranking mensal") é satisfeito
//     por CONSTRUÇÃO: nenhuma rodada do quiz chama `/vote` (que é o único
//     caminho que escreve `score:{email}`/`score-by-month:*`) — o quiz só lê
//     o gabarito já público via `/jogar/quiz/answer` (sem side-effect) e soma
//     o placar em variável JS. Sem escrita = sem poluição, sem precisar de
//     nenhum branch condicional em `handleVote`.
//   - **`/jogar/quiz/result` (que assina o token) confia no `score`/`total`
//     enviados pelo cliente, sem verificação server-side contra respostas
//     reais.** Mesmo trade-off já aceito e documentado pro card de voto único
//     (ver rationale de `SIG_LENGTH` acima): o pior caso de forja é alguém
//     fabricar um card "acertei 10/10" falso pra si mesmo — zero efeito
//     colateral no sistema (sem leaderboard, sem voto, sem KV). Verificar de
//     verdade exigiria o servidor manter estado de sessão do quiz (o que a
//     issue explicitamente pede pra EVITAR — "sem depender de estado servidor
//     pesado") só pra impedir uma vaidade sem custo real.
//   - **#4120: `origin` opcional (`"quiz" | "sequence"`), NÃO um campo novo
//     obrigatório.** Este endpoint/payload é reusado LITERALMENTE por 2 modos
//     bem diferentes (ver rationale de #3589 em jogar.ts): o quiz relâmpago de
//     verdade (`renderJogarQuizPageHtml`) e a SEQUÊNCIA mensal
//     (`renderJogarSequencePageHtml`, o modo PADRÃO de `/jogar` sem
//     `?edition=`). Antes do #4120, todo card share — de QUALQUER um dos dois
//     modos — se anunciava como "quiz relâmpago" (headline do OG, `<title>`,
//     kicker, CTA), incoerente pra maioria real dos compartilhamentos (a
//     sequência é o modo mais jogado). `origin` deixa `renderQuizShareCardSvg`/
//     `renderQuizSharePageHtml` escolherem o texto certo SEM precisar de rota
//     nova nem duplicar ~80 linhas de novo — o mesmo `/quiz-og/{token}`/
//     `/quiz-share/{token}` seguem servindo os dois modos. Campo OPCIONAL
//     (não requerido na interface, omitido do corpo serializado quando
//     ausente/"quiz") por 2 motivos: (a) tokens de quiz JÁ EMITIDOS antes desta
//     issue não carregam o segmento — `deserializeQuizSharePayload` trata a
//     ausência como "quiz" (idêntico ao comportamento pré-#4120, nunca
//     "sequência" por adivinhação); (b) todo literal `QuizSharePayload`
//     existente no código/testes (que não passa `origin`) continua type-checando
//     sem edição.
export interface QuizSharePayload {
  score: number;
  total: number;
  /** #4120: modo realmente jogado. `undefined`/ausente = "quiz" (default,
   * back-compat — ver rationale acima). Nunca inferir "sequence" sem o
   * caller dizer explicitamente (`resolveQuizResultParams` em jogar.ts só
   * marca "sequence" quando o próprio fetch client-side manda `&origin=sequence`,
   * ver showFinal/showBatchBreak de `renderJogarSequencePageHtml`). */
  origin?: "quiz" | "sequence";
}

/** Pure: serializa `{score, total, origin?}` pra um corpo compacto e
 * determinístico — prefixo `Q.` distingue do formato `{AAMMDD}.{0|1|-}` do
 * payload de voto único (nunca colidem, mesmo token space, rotas diferentes).
 *
 * #4120: sufixo `.s` OPCIONAL pro `origin === "sequence"` — omitido pra
 * `origin` ausente/"quiz" (default). Um token de quiz emitido hoje serializa
 * BYTE-A-BYTE igual a um emitido antes do #4120 (mesmo corpo `Q.{score}.{total}`,
 * mesma assinatura HMAC) — o campo novo só ESTENDE o alfabeto de corpos
 * válidos, nunca muda o corpo do caso já existente. */
export function serializeQuizSharePayload(payload: QuizSharePayload): string {
  const originSuffix = payload.origin === "sequence" ? ".s" : "";
  return `Q.${payload.score}.${payload.total}${originSuffix}`;
}

/** Pure: inverso de `serializeQuizSharePayload`. `null` pra forma malformada
 * OU semanticamente inválida (`total<=0`, `score<0`, `score>total`) — nunca
 * lança (mesma disciplina de `deserializeSharePayload`: rota pública, input
 * adulterado não pode derrubar `/quiz-og`/`/quiz-share`).
 *
 * #4120: o segmento `.s` (origin "sequence") é OPCIONAL no regex — tokens de
 * quiz emitidos ANTES deste campo existir têm corpo `Q.{score}.{total}` sem
 * NENHUM segmento extra, e precisam continuar decodificando (link já
 * compartilhado, circulando). Ausência do segmento → payload SEM a chave
 * `origin` (mesmo formato de retorno de antes do #4120 — todo consumidor que
 * checa `payload.origin === "sequence"` trata isso como "quiz", idêntico ao
 * comportamento pré-existente). */
export function deserializeQuizSharePayload(body: string): QuizSharePayload | null {
  const match = /^Q\.(\d+)\.(\d+)(\.s)?$/.exec(body);
  if (!match) return null;
  const score = parseInt(match[1], 10);
  const total = parseInt(match[2], 10);
  if (total <= 0 || score < 0 || score > total) return null;
  return match[3] ? { score, total, origin: "sequence" } : { score, total };
}

/** Monta+assina o token do quiz. Mesmo `POLL_SECRET`/`SIG_LENGTH` do token de
 * voto único — nenhum secret novo, mesma margem de segurança (ver rationale
 * no header do arquivo: forja não tem efeito colateral no sistema). */
export async function encodeQuizShareToken(secret: string, payload: QuizSharePayload): Promise<string> {
  const body = serializeQuizSharePayload(payload);
  const sig = (await hmacSign(secret, body)).slice(0, SIG_LENGTH);
  return `${body}.${sig}`;
}

/** Decodifica+verifica um token de quiz. `null` pra ausente/malformado/
 * adulterado — nunca lança. Comparação constant-time, mesmo padrão de
 * `decodeShareToken`. */
export async function decodeQuizShareToken(secret: string, token: string): Promise<QuizSharePayload | null> {
  const lastDot = token.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === token.length - 1) return null;
  const body = token.slice(0, lastDot);
  const sig = token.slice(lastDot + 1);
  const expected = (await hmacSign(secret, body)).slice(0, SIG_LENGTH);
  if (expected.length !== sig.length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  if (diff !== 0) return null;
  return deserializeQuizSharePayload(body);
}

/**
 * Pure: texto de compartilhamento do resultado do quiz — reusado LITERALMENTE
 * pelo quiz relâmpago, pela tela final da sequência mensal e (#4006 item 4)
 * pelo checkpoint parcial de 5 pares (todos via `/jogar/quiz/result`, mesmo
 * `QuizSharePayload {score,total}`, ver rationale no header do arquivo).
 *
 * #4006 (item 2, revisão de UX 260724): copy anterior era neutra ("Acertei X
 * de Y no quiz relâmpago... Você consegue diferenciar...?") — não carregava
 * nenhum convite de DESAFIO, o que a issue identificou como o principal
 * motivo do share não funcionar como loop viral (quem recebe não sente que
 * está sendo provocado a competir). Nova copy mantém "Acertei X de Y"
 * (contrato de `test/poll-jogar-quiz-3520.test.ts`/`poll-share-3517.test.ts`,
 * que casam esse trecho literal) e adiciona o desafio direto pedido pelo
 * editor. Removida a menção a "quiz relâmpago" — o mesmo texto também é
 * compartilhado a partir da sequência mensal (`showFinal`/`showBatchBreak`
 * em jogar.ts), onde "quiz relâmpago" seria uma referência incorreta ao
 * modo jogado.
 */
export function buildQuizShareText(payload: QuizSharePayload): string {
  const { score, total } = payload;
  return `Acertei ${score} de ${total} no "É IA?". Duvido você acertar mais: ${PUBLIC_GAME_DISPLAY_HOST}/jogar/quiz`;
}

/** Pure: bloco HTML do card de compartilhamento do quiz — reusa literalmente
 * o padrão visual/estrutural de `renderShareCardBlock` (só id + rota
 * `/quiz-share/` diferentes). Injetado por `/jogar/quiz` no slot
 * `#quiz-share-slot` reservado (mesmo padrão fetch+innerHTML do #3517/#3519,
 * sem precisar de DOMParser aqui — a resposta de `/jogar/quiz/result` É
 * exatamente este bloco, não uma página inteira pra extrair de dentro). */
export function renderQuizShareCardBlock(token: string, payload: QuizSharePayload): string {
  const text = buildQuizShareText(payload);
  // #3978: utm_source/utm_campaign completam o funil (antes só utm_medium).
  const shareParams = (medium: string) => new URLSearchParams({
    utm_source: SUBSCRIBE_UTM_SOURCE,
    utm_medium: medium,
    utm_campaign: QUIZ_SHARE_UTM_CAMPAIGN,
  }).toString();
  const shareUrlNative = `${PUBLIC_GAME_BASE_URL}/quiz-share/${encodeURIComponent(token)}?${shareParams("social")}`;
  // #3679: mesmo racional de renderShareCardBlock — utm_medium próprio pro
  // WhatsApp, não reusa "social". Cobre tanto o resultado do quiz relâmpago
  // quanto a tela final da sequência mensal (`showFinal` em jogar.ts reusa
  // literalmente este bloco via `/jogar/quiz/result`).
  const shareUrlWhatsapp = `${PUBLIC_GAME_BASE_URL}/quiz-share/${encodeURIComponent(token)}?${shareParams("whatsapp")}`;
  const shareUrlCopy = `${PUBLIC_GAME_BASE_URL}/quiz-share/${encodeURIComponent(token)}?${shareParams("copy")}`;
  return `<div id="jogar-quiz-share-card" class="share-card">
  <p class="share-text">${htmlEscape(text)}</p>
  <div class="share-actions">
    <button type="button" data-share-action="native" data-share-url="${htmlEscape(shareUrlNative)}" data-share-text="${htmlEscape(text)}">Compartilhar</button>
    <button type="button" data-share-action="whatsapp" data-share-url="${htmlEscape(shareUrlWhatsapp)}" data-share-text="${htmlEscape(text)}">WhatsApp</button>
    <button type="button" data-share-action="copy" data-share-url="${htmlEscape(shareUrlCopy)}" data-share-text="${htmlEscape(text)}">Copiar link</button>
  </div>
</div>`;
}

/** Pure: card visual 1200×630 do resultado do quiz — mesma proporção/racional
 * SVG-vs-PNG do card de voto único (ver header do arquivo).
 *
 * #4120: headline + watermark variam por `payload.origin` — a SEQUÊNCIA
 * (`origin === "sequence"`, o modo PADRÃO de `/jogar`) NÃO é um "quiz
 * relâmpago"; anunciar "QUIZ RELÂMPAGO" e apontar `/jogar/quiz` no card de
 * quem jogou a sequência mistura os dois modos (ver rationale de `origin` em
 * `QuizSharePayload` acima). `origin` ausente/"quiz" preserva o texto
 * ORIGINAL — nenhuma mudança visual pros cards de quiz já emitidos. */
export function renderQuizShareCardSvg(payload: QuizSharePayload): string {
  const { score, total, origin } = payload;
  const pct = total > 0 ? Math.round((score / total) * 100) : 0;
  const resultLabel = `${score}/${total}`;
  const sub = pct >= 80 ? "Olho treinado!" : pct >= 50 ? "Nada mal!" : "Bora treinar mais?";
  const isSequence = origin === "sequence";
  // #4120: "É IA?" plain pra sequência (mesmo estilo do headline de
  // renderShareCardSvg, o card de voto único) — "QUIZ RELÂMPAGO" só quando o
  // modo jogado de fato foi o quiz.
  const headline = isSequence ? "É IA?" : "É IA? — QUIZ RELÂMPAGO";
  const jogarPath = isSequence ? "/jogar" : "/jogar/quiz";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <rect width="1200" height="630" fill="${DS_COLORS.paper}"/>
  <rect x="0" y="0" width="1200" height="14" fill="${DS_COLORS.brand}"/>
  <text x="80" y="150" font-family="${DS_FONTS.sans}" font-size="30" font-weight="700" letter-spacing="4" fill="${DS_COLORS.ink}">${headline}</text>
  <text x="80" y="300" font-family="${DS_FONTS.serif}" font-size="120" font-weight="700" fill="${DS_COLORS.ink}">${htmlEscape(resultLabel)}</text>
  <text x="80" y="365" font-family="${DS_FONTS.sans}" font-size="36" fill="${DS_COLORS.ink}">${htmlEscape(sub)}</text>
  <text x="80" y="570" font-family="${DS_FONTS.sans}" font-size="32" font-weight="700" fill="${DS_COLORS.brand}">${PUBLIC_GAME_DISPLAY_HOST}${jogarPath}</text>
</svg>`;
}

export interface QuizSharePageOptions {
  token: string;
  payload: QuizSharePayload;
  /** `?utm_medium=` lido da própria URL de `/quiz-share/{token}` (default
   * "link") — repassado pro CTA, mesmo padrão do `/share/{token}`. */
  utmMedium: string;
}

/**
 * Pure: página `GET /quiz-share/{token}` — destino dos unfurlers pro
 * resultado do quiz. Espelho estrutural de `renderSharePageHtml`.
 *
 * #4120: `<title>`, kicker, alt da imagem e CTA (texto+destino) variam por
 * `payload.origin` — a sequência (`origin === "sequence"`) usa copy genérica
 * ("É IA?", sem "quiz relâmpago") e o CTA leva de volta pra `/jogar` (não
 * `/jogar/quiz`), reconectando o destinatário no MESMO modo que o remetente
 * jogou. `origin` ausente/"quiz" preserva TODO o texto/destino originais —
 * nenhuma mudança pra link de quiz relâmpago já compartilhado.
 */
export function renderQuizSharePageHtml(opts: QuizSharePageOptions): string {
  const { token, payload, utmMedium } = opts;
  const isSequence = payload.origin === "sequence";
  const text = buildQuizShareText(payload);
  const ogImageUrl = `${PUBLIC_GAME_BASE_URL}/quiz-og/${encodeURIComponent(token)}`;
  const jogarPath = isSequence ? "/jogar" : "/jogar/quiz";
  // #3978: mesmo fix de renderSharePageHtml — utm_source unificado +
  // utm_campaign próprio do quiz, utm_medium preservado dinâmico.
  const jogarParams = new URLSearchParams({
    utm_source: SUBSCRIBE_UTM_SOURCE,
    utm_medium: utmMedium || "link",
    utm_campaign: QUIZ_SHARE_UTM_CAMPAIGN,
  });
  const jogarHref = `${jogarPath}?${jogarParams.toString()}`;
  const pageTitle = isSequence ? "É IA? — resultado da sequência | diar.ia.br" : "É IA? — quiz relâmpago | diar.ia.br";
  const kicker = isSequence ? "É IA?" : "É IA? — quiz relâmpago";
  const ctaLabel = isSequence ? "Jogar agora" : "Jogar o quiz";
  const imgAlt = isSequence ? "Card de resultado da sequência do É IA?" : "Card de resultado do quiz relâmpago do É IA?";
  const seoMeta = renderSeoMeta({
    title: pageTitle,
    description: text,
    path: `/quiz-share/${encodeURIComponent(token)}`,
    imageUrl: ogImageUrl,
    brand: "web", // #3701: share pages são exclusivas do brand web (ver header do arquivo)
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
  body { font-family: ${DS_FONTS.sans}; font-size: 17px; max-width: 560px; margin: 40px auto; padding: 0 20px; text-align: center; color: ${DS_COLORS.ink}; background: ${DS_COLORS.paper}; }
  .kicker { font-family: ${DS_FONTS.sans}; font-size: 0.72rem; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: ${DS_COLORS.ink}; margin: 0 0 12px 0; }
  img.share-card-img { width: 100%; height: auto; border-radius: 8px; display: block; margin: 20px 0; background: ${DS_COLORS.paperAlt}; }
  p.share-text { font-family: ${DS_FONTS.serif}; font-size: 1.25rem; line-height: 1.4; }
  a.cta { display: inline-block; margin-top: 20px; padding: 12px 24px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border-radius: 6px; text-decoration: none; font-weight: 600; }
${renderBrandShellStyles()}
</style>
</head>
<body>
<p class="kicker">${kicker}</p>
<hr class="rule">
<img class="share-card-img" src="${htmlEscape(ogImageUrl)}" alt="${imgAlt}">
<p class="share-text">${htmlEscape(text)}</p>
<a class="cta" href="${htmlEscape(jogarHref)}">${ctaLabel}</a>
${renderBrandFooter("web")}
</body>
</html>`;
}
