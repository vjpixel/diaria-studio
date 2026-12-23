/**
 * curadoria-page.ts (#3113)
 *
 * CSS/template comum entre as páginas de curadoria estática Cursos e Livros
 * (`build-cursos-page.ts` #1745, `build-livros-page.ts` #1744). A issue #3113
 * (lote de cleanup P3 pós-revisão de UI Fable) identificou ~120 linhas de CSS
 * duplicadas entre os dois builders com micro-drift já instalado:
 *
 *   - `.title-row h2` (título do card): 22px/line-height 1.14 em cursos vs
 *     23px/1.12 em livros.
 *   - `.filters select` (dropdown de filtro): min-width 130px em cursos vs
 *     140px em livros.
 *   - `.summary` (texto do card): margin-top 14px em cursos vs 12px em livros.
 *
 * Valores canônicos escolhidos nesta extração (decisão registrada aqui, sem
 * trade-off de UX real — nenhuma das duas páginas tinha um valor "correto"
 * documentado antes):
 *   - h2: 22px/1.14 (valor de cursos — página revisada mais recentemente,
 *     #3107/#1891, mesmo design system).
 *   - select min-width: 140px (o maior dos dois — evita corte de texto em
 *     opções longas como "Intermediário"/"Assinatura"; cursos tem 8 dropdowns
 *     e nunca teve reclamação de corte com 130px, então 140px é estritamente
 *     mais seguro em ambas).
 *   - .summary margin-top: 14px (valor de cursos).
 *
 * Cada página mantém INLINE (não extraído) o que é estruturalmente distinto
 * entre as duas: o bloco de filtros mobile (cursos colapsa em `<details>`
 * desde #3107; livros não — não expandido aqui, fora do escopo de #3113) e
 * elementos de card específicos de cada domínio (`.platform`/`.badge--cert`
 * em cursos; `.highlight` em livros).
 */
import { COLORS, FONTS } from "./design-tokens.ts";
import { escHtml } from "../html-escape.ts"; // reusa o escaper canônico (também cobre apóstrofo)
import { DIARIA_EIA_URL, DIARIA_ARQUIVO_URL, DIARIA_ESPECIAL_URL } from "../canonical-urls.ts"; // #3904/#5121/#5126 — fonte única dos domínios de marca de "É IA?"/Arquivo/Especial
import { applyBrandWordmark } from "./brand-wordmark.ts"; // #4797 — wordmark da marca na linha de crédito do rodapé (compartilhada por hub/livros/cursos/arquivo)
import { SIGNUP_FORM_FETCH_TIMEOUT_MS } from "../site-home-page.ts"; // #6981: mesmo timeout do form da home (#6979) — reusa a constante em vez de escolher outro número
import { clientUtmPayloadFieldsJs, clientOriginSignalPayloadFieldsJs } from "./client-utm-payload.ts"; // #7535 (Camada 1): utm_source/medium/campaign do querystring no payload — cobre arquivo E hub (os 2 consumidores deste módulo); #8003: referrer/click_id como sinal separado
import { pushSignupConversionEventJs } from "./seo-meta.ts"; // #7358: evento de conversão no sucesso do cadastro — todo consumidor deste script (arquivo, hub, entity; livros/cursos têm cópia local própria, ver build-livros-page.ts/gate-page.ts) já carrega o container GTM via renderAnalyticsHead

const TEAL = COLORS.brand;
const INK = COLORS.ink;
const PAPER = COLORS.paper;
const RULE = COLORS.rule;
const SERIF = FONTS.serif;
const SANS = FONTS.sans;

/** Custom properties + reset — primeiro bloco de qualquer página de curadoria. */
export function renderCuradoriaRootStyles(): string {
  return `  :root { --teal: ${TEAL}; --ink: ${INK}; --paper: ${PAPER}; --card: ${PAPER}; --rule: ${RULE}; }
  * { box-sizing: border-box; }
  body { font-family: ${SANS}; margin: 0; background: var(--paper); color: var(--ink); line-height: 1.55;
    -webkit-font-smoothing: antialiased; }
  a { color: inherit; }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 0 28px; }`;
}

/** Header editorial (eyebrow + régua + h1 + tagline + lede) — idêntico nas 2 páginas. */
export function renderCuradoriaHeaderStyles(): string {
  return `  header { padding: 56px 0 0; }
  .eyebrow { font-family: ${SANS}; font-size: 11px; letter-spacing: 0.22em; text-transform: uppercase;
    color: var(--teal); font-weight: 600; margin: 0 0 18px; }
  .rule { height: 2px; background: var(--teal); border: 0; margin: 0 0 22px; }
  h1 { font-family: ${SERIF}; font-weight: 700; font-size: clamp(40px, 7vw, 72px); line-height: 0.98;
    letter-spacing: -0.02em; margin: 0; }
  h1 .dot { color: var(--teal); }
  .tagline { font-family: ${SANS}; font-size: 12px; letter-spacing: 0.2em; text-transform: uppercase;
    color: var(--ink); margin: 18px 0 0; }
  .lede { font-size: 19px; line-height: 1.5; color: var(--ink); margin: 16px 0 0; }
  .lede + .lede { margin-top: 10px; font-size: 16px; color: var(--ink); }`;
}

/**
 * Base do sticky filter bar comum (posicionamento, label, select, contador).
 * A estrutura INTERNA do container (`.filters .wrap` flat em livros vs
 * `<details>`/`.filters-body` colapsável em cursos, #3107) fica com o caller —
 * diverge por design, não é drift acidental.
 */
export function renderCuradoriaFiltersBaseStyles(): string {
  return `  .filters { position: sticky; top: 0; z-index: 5; background: var(--paper);
    border-bottom: 1px solid var(--rule); margin-top: 40px; }
  .filters label { font-family: ${SANS}; font-size: 10px; letter-spacing: 0.16em; text-transform: uppercase;
    color: var(--ink); display: flex; flex-direction: column; gap: 6px; font-weight: 600; }
  .filters select { font-family: ${SANS}; font-size: 16px; color: var(--ink); padding: 7px 28px 7px 2px;
    border: 0; border-bottom: 1px solid var(--rule); background: transparent; min-width: 140px; cursor: pointer;
    appearance: none;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6'%3E%3Cpath d='M1 1l4 4 4-4' stroke='%2300A0A0' fill='none' stroke-width='1.5'/%3E%3C/svg%3E");
    background-repeat: no-repeat; background-position: right 4px center; }
  .filters select:focus { outline: none; border-bottom-color: var(--teal); }
  .count { margin-left: auto; font-family: ${SANS}; font-size: 11px; letter-spacing: 0.16em;
    text-transform: uppercase; color: var(--ink); align-self: flex-end; }`;
}

/** Grid + card comuns (título, nota, badges, summary, cta, empty state). */
export function renderCuradoriaGridCardStyles(): string {
  return `  main { padding: 40px 0 64px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(330px, 1fr)); gap: 1px;
    background: var(--rule); border: 1px solid var(--rule); }
  .card { background: var(--card); display: flex; flex-direction: column; padding: 26px 28px; }
  .title-row { display: flex; gap: 14px; align-items: baseline; justify-content: space-between; }
  .title-row h2 { font-family: ${SERIF}; font-size: 22px; font-weight: 600; line-height: 1.14;
    letter-spacing: -0.01em; margin: 0; }
  .title-row h2 a { text-decoration: none; }
  .title-row h2 a:hover { color: var(--teal); }
  .note { font-family: ${SANS}; font-size: 13px; font-weight: 700; color: var(--teal); white-space: nowrap; }
  .badges { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0 0; }
  .badge { font-family: ${SANS}; font-size: 10px; letter-spacing: 0.08em; text-transform: uppercase;
    color: var(--ink); border: 1px solid var(--rule); padding: 4px 9px; border-radius: 2px; }
  .summary { font-size: 16px; line-height: 1.5; color: var(--ink); margin: 14px 0 18px; flex: 1; }
  .cta { font-family: ${SANS}; font-size: 16px;
    font-weight: 700; color: var(--teal); text-decoration: none; align-self: flex-start;
    border-bottom: 1px solid transparent; padding-bottom: 2px; }
  .cta:hover { border-bottom-color: var(--teal); }
  .cta--off { color: var(--ink); font-weight: 600; }
  .empty { grid-column: 1 / -1; text-align: center; color: var(--ink); padding: 64px 20px;
    font-size: 18px; background: var(--card); }`;
}

/** Container do rodapé comum (borda + tipografia base + links de navegação). */
export function renderCuradoriaFooterStyles(): string {
  return `  footer { border-top: 1px solid var(--rule); }
  footer .wrap { padding: 24px 28px; font-family: ${SANS}; font-size: 11px; letter-spacing: 0.1em;
    text-transform: uppercase; color: var(--ink); }
  footer .foot-nav a { color: var(--teal); text-decoration: none; }
  footer .foot-nav a:hover { text-decoration: underline; }
  footer .foot-nav a + a { margin-left: 10px; }
  footer .foot-credit { margin: 6px 0 0; }`;
}

/**
 * CSS do bloco de CTA de assinatura inline (#4051) — 2 posições em
 * `build-livros-page.ts` (hero + fim da lista). Extraído aqui (não em
 * `build-livros-page.ts`) porque cursos/É IA? podem querer o mesmo bloco no
 * futuro (mesma disciplina de #3113 — CSS compartilhado entre páginas de
 * curadoria). Reusa `.signup-*`/`.subscribe-*` como PREFIXO de classe
 * (`.cta-subscribe`) — nomes DIFERENTES dos usados em `workers/poll/src/jogar.ts`
 * (`.signup-form`) porque são bundles CSS separados (scripts/ vs workers/poll/),
 * sem risco de colisão, mas manter nomes próprios evita confusão de grep
 * cross-repo entre os dois estilos.
 */
export function renderCuradoriaCtaSubscribeStyles(): string {
  return `  .cta-subscribe { margin: 0; padding: 22px 26px; background: var(--card); border: 1px solid var(--rule); border-radius: 2px; max-width: 480px; }
  .cta-subscribe.cta-subscribe--hero { margin: 28px 0 0; }
  .cta-subscribe.cta-subscribe--end { margin: 48px auto 0; text-align: left; }
  .cta-subscribe .cta-text { font-family: ${SERIF}; font-size: 18px; line-height: 1.4; margin: 0 0 14px; color: var(--ink); }
  .cta-subscribe .cta-field { display: block; margin: 0 0 10px; font-size: 13px; font-family: ${SANS}; }
  .cta-subscribe .cta-field input { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid var(--rule); border-radius: 2px; font-size: 15px; font-family: ${SANS}; color: var(--ink); background: var(--paper); }
  .cta-subscribe .cta-optin { display: block; margin: 4px 0 14px; font-size: 13px; font-family: ${SANS}; line-height: 1.4; }
  .cta-subscribe .cta-optin input { margin-right: 8px; }
  .cta-subscribe .cta-optin a { text-decoration: underline; text-underline-offset: 2px; }
  .cta-subscribe .cta-hp { position: absolute !important; left: -9999px !important; width: 1px; height: 1px; overflow: hidden; }
  .cta-subscribe .cta-submit { display: inline-block; padding: 11px 22px; background: var(--teal); color: #fff; border: none; border-radius: 2px; font-weight: 700; cursor: pointer; font-size: 15px; font-family: ${SANS}; }
  .cta-subscribe .cta-submit:disabled { opacity: 0.5; cursor: not-allowed; }
  .cta-subscribe .cta-status { margin: 10px 0 0; font-size: 13px; font-family: ${SANS}; }
  .cta-subscribe .cta-status.err { color: var(--ink); font-weight: 600; }
  .cta-subscribe .cta-status.ok { margin: 0; padding: 16px 18px; font-size: 16px; font-weight: 700; line-height: 1.4; color: #fff; background: var(--teal); border-radius: 2px; display: flex; align-items: center; gap: 10px; }
  .cta-subscribe .cta-status.ok::before { content: "✓"; font-size: 20px; line-height: 1; flex: none; }`;
}

/** Um form de CTA de cadastro inline — `id` (DOM, precisa ser único quando há
 * mais de 1 variante na mesma página), `source` (chave curta enviada ao
 * endpoint; o servidor resolve via `resolveSubscribeUtm` em
 * `workers/poll/src/subscribe.ts` — precisa ter entrada em `SubscribeSource`/
 * `SUBSCRIBE_UTM_BY_SOURCE` lá, nunca um literal solto sem par) e `heading`
 * (texto de abertura acima do campo de e-mail). */
export interface CuradoriaSubscribeCtaVariant {
  id: string;
  source: string;
  heading: string;
}

/** Endpoint cross-origin do cadastro inline (#3580/#4051) — mesmo mecanismo
 * já usado por `livros.diar.ia.br` (`scripts/build-livros-page.ts`): POST
 * server-side na Beehiiv via o Worker `poll`, isento de double opt-in (a
 * caixinha de opt-in marcada na própria página É o consentimento LGPD, ver
 * rationale completo em `workers/poll/src/subscribe.ts`). Qualquer host novo
 * que chame este endpoint precisa entrar em `ALLOWED_ORIGINS` do
 * `workers/poll/wrangler.toml` (CORS explícito, nunca `"*"`).
 */
const CTA_SUBSCRIBE_ENDPOINT = `${DIARIA_EIA_URL}/jogar/subscribe`;

/**
 * Markup do form de CTA de cadastro inline (#4051, generalizado #5167 itens
 * 1/2 — antes só `build-livros-page.ts` tinha uma cópia local desta função;
 * `render-archive.ts`/`hub-page.ts` reusam esta agora em vez de duplicar).
 * `build-livros-page.ts` continua com a própria cópia local — bundle
 * separado por natureza (script Node que gera HTML estático committed, não
 * um Worker que renderiza em request-time), fora do escopo de unificar aqui.
 */
export function renderCuradoriaCtaSubscribeForm(
  v: CuradoriaSubscribeCtaVariant,
  variantClass: "hero" | "end",
): string {
  return `      <div class="cta-subscribe cta-subscribe--${variantClass}">
        <form id="${escHtml(v.id)}" class="cta-subscribe-form" data-source="${escHtml(v.source)}" novalidate>
          <p class="cta-text">${escHtml(v.heading)}</p>
          <label class="cta-field"><input type="email" name="email" placeholder="seu@email.com" aria-label="E-mail" autocomplete="email" maxlength="254" required></label>
          <div class="cta-hp" aria-hidden="true"><label>Deixe em branco<input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>
          <label class="cta-optin"><input type="checkbox" name="optin" value="on"> Quero receber a diar.ia.br — newsletter diária e gratuita que resume as principais notícias e tutoriais de IA em 5 minutos de leitura, seg-sex, direto no e-mail. Veja a <a href="${DIARIA_ARQUIVO_URL}/privacidade">política de privacidade</a>.</label>
          <button type="submit" class="cta-submit">Assinar a diar.ia.br (grátis)</button>
          <p class="cta-status" role="status" aria-live="polite" hidden></p>
        </form>
      </div>`;
}

/**
 * Script (IIFE) que faz o wiring do submit de TODO `.cta-subscribe-form` da
 * página (1 ou mais variantes) — mesmo padrão de validação leve (opt-in + `@`)
 * e estados de erro da cópia local em `build-livros-page.ts` (duplicada lá de
 * propósito, ver docstring de `renderCuradoriaCtaSubscribeForm` acima).
 * `data-source` de cada `<form>` vira o campo `source` do payload; o servidor
 * resolve o UTM certo (nunca o cliente manda utm_* cru).
 */
export function renderCuradoriaCtaSubscribeScript(): string {
  return `<script>
  (function () {
    var forms = Array.prototype.slice.call(document.querySelectorAll(".cta-subscribe-form"));
    forms.forEach(function (form) {
      var status = form.querySelector(".cta-status");
      function setStatus(msg, ok) {
        if (!status) return;
        status.hidden = false;
        status.textContent = msg;
        status.className = "cta-status" + (ok ? " ok" : " err");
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
          email: email,
          optin: true,
          website: val('input[name="website"]') || "",
          source: form.getAttribute("data-source") || "",
          ${clientUtmPayloadFieldsJs()}
          ${clientOriginSignalPayloadFieldsJs()}
        };
        if (typeof window.fetch !== "function") {
          setStatus("Seu navegador não suporta o cadastro direto — visite diar.ia.br pra assinar.", false);
          if (btn) btn.disabled = false;
          return;
        }
        // #6981: aborta o fetch depois de ${SIGNUP_FORM_FETCH_TIMEOUT_MS}ms e
        // cai no MESMO .catch() de erro de rede abaixo — sem isso, uma
        // promise que nunca resolve deixa "Enviando…" pendurado pra sempre,
        // sem erro visível. Mesma técnica de signupFormScript() (site-home-page.ts, #6979).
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
        window.fetch(${JSON.stringify(CTA_SUBSCRIBE_ENDPOINT)}, fetchOpts).then(function (res) {
          if (timeoutId) clearTimeout(timeoutId);
          return res.json().then(function (d) { return { status: res.status, body: d }; }, function () { return { status: res.status, body: null }; });
        }).then(function (r) {
          if (r.status === 200 && r.body && r.body.ok) {
            // #7358: evento de conversão pro GTM — só no sucesso REAL do
            // cadastro, com o e-mail já validado acima.
            ${pushSignupConversionEventJs("email", "r.body.event_id")}
            form.reset();
            setStatus(r.body.confirm === false ? "Pronto! Sua assinatura já está valendo." : "Pronto! Confira seu e-mail pra confirmar a assinatura.", true);
            var fields = form.querySelectorAll("input, button");
            for (var i = 0; i < fields.length; i++) { fields[i].disabled = true; fields[i].style.display = "none"; }
            if (status && status.scrollIntoView) status.scrollIntoView({ behavior: "smooth", block: "center" });
          } else if (r.status === 429) {
            setStatus("Muitas tentativas. Tente de novo mais tarde.", false);
            if (btn) btn.disabled = false;
          } else if (r.status === 503) {
            setStatus("Cadastro direto indisponível agora — visite diar.ia.br pra assinar.", false);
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
    });
  })();
  </script>`;
}

export interface CuradoriaNavLink {
  readonly label: string;
  readonly url: string;
}

/**
 * Navegação cruzada entre as superfícies públicas da diar.ia.br (#3113 —
 * "nenhuma linka as outras hoje, nem Cursos/Livros linkam de volta pro
 * diar.ia.br"). É IA? aponta pro leaderboard público (`poll` worker) — não há
 * uma homepage estática dedicada à feature, o leaderboard é a superfície
 * pública mais representativa dela.
 *
 * `Arquivo` (#5121): adicionada porque `arquivo.diar.ia.br` — o acervo das
 * 236+ edições e os 6 hubs temáticos — pendia de um único `referringUrl`
 * conhecido pelo Google (`diar.ia.br/upgrade`), e este rodapé é servido por
 * `build-cursos-page.ts`/`build-livros-page.ts`/`workers/poll` (todos hosts
 * JÁ indexados) — passam a linkar de volta pro arquivo. A própria página do
 * arquivo (`render-archive.ts`/`hub-page.ts`) também consome este rodapé, e
 * portanto vira um self-link na sua própria nav — inofensivo (mesmo padrão
 * de "diar.ia.br" aparecer na nav de `diar.ia.br`).
 *
 * `readonly` (interface + array): singleton compartilhado por múltiplos
 * módulos consumidores (build-cursos-page.ts, build-livros-page.ts,
 * render-archive.ts, hub-page.ts) e por testes que rodam no mesmo processo
 * `node --test` — sem isso, uma mutação acidental num consumer corromperia o
 * footer de TODAS as páginas silenciosamente (mesma instância de módulo,
 * importada por referência). `.map()` (o único uso real) funciona igual
 * sobre um array readonly.
 */
export const CURADORIA_NAV_LINKS: readonly CuradoriaNavLink[] = [
  { label: "diar.ia.br", url: "https://diar.ia.br" },
  { label: "Cursos", url: "https://cursos.diar.ia.br/" }, // #3698: domínio de marca
  { label: "Livros", url: "https://livros.diar.ia.br/" }, // #3698: domínio de marca
  { label: "É IA?", url: `${DIARIA_EIA_URL}/leaderboard` }, // #3904: domínio de marca (era poll.diaria.workers.dev)
  { label: "Arquivo", url: `${DIARIA_ARQUIVO_URL}/` }, // #5121: acervo de edições + hubs temáticos
  { label: "Especial", url: `${DIARIA_ESPECIAL_URL}/` }, // #5126: artigos especiais avulsos (raiz = índice)
  { label: "Privacidade", url: `${DIARIA_ARQUIVO_URL}/privacidade` }, // #7361: nenhuma das superfícies que coletam e-mail linkava a política
];

/**
 * Rodapé comum: nav cruzada (diar.ia.br · Cursos · Livros · É IA? · Arquivo)
 * + linha de crédito específica da página (ex: "diar.ia.br — curadoria de
 * cursos sobre IA").
 *
 * `diariaUtm` (#4051): query string (sem `?`, ex: `"utm_source=livros&utm_medium=footer-nav"`)
 * apensada SÓ ao link "diar.ia.br" — as outras entradas (Cursos/Livros/É IA?/
 * Arquivo) não são o objeto de medição desta issue e continuam sem UTM.
 * Parâmetro OPCIONAL e passado pelo CALLER (nunca hardcoded aqui) porque
 * `CURADORIA_NAV_LINKS` é um singleton `readonly` compartilhado por
 * cursos/livros/É IA?/arquivo (#3113/#5121) — hardcodear o UTM de uma página
 * aqui vazaria pras outras. Cada página passa o próprio valor; ausência
 * preserva o comportamento anterior (link bare, sem UTM).
 *
 * `creditText` ganha o wordmark da marca (#4797, `applyBrandWordmark`
 * pós-`escHtml`) — toda página de curadoria abre o crédito com
 * "diar.ia.br — ...". A nav (`nav` acima) fica de fora de propósito: o
 * label "diar.ia.br" ali é um link curto de navegação, mesma categoria de
 * exclusão que CTAs/botões (#4797 fora de escopo), não prosa.
 */
export function renderCuradoriaFooter(creditText: string, diariaUtm?: string): string {
  const nav = CURADORIA_NAV_LINKS.map((l) => {
    const href = l.label === "diar.ia.br" && diariaUtm ? `${l.url}?${diariaUtm}` : l.url;
    return `<a href="${escHtml(href)}">${escHtml(l.label)}</a>`;
  }).join(" · ");
  return `<footer><div class="wrap"><p class="foot-nav">${nav}</p><p class="foot-credit">${applyBrandWordmark(escHtml(creditText))}</p></div></footer>`;
}
