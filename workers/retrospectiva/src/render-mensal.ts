/**
 * workers/retrospectiva/src/render-mensal.ts (#3940, movido em #7658)
 *
 * Páginas do GATE (form de e-mail + paywall + "não encontrado"). O artigo
 * completo NÃO é renderizado aqui — ele já chega pronto (HTML completo) do
 * KV `ARTICLES`, gravado por `scripts/build-article-page.ts` (Node-side,
 * reusando o mesmo pipeline testado do e-mail Brevo mensal — ver
 * `scripts/lib/mensal/build-article-page.ts`). Este Worker nunca faz parsing
 * de markdown.
 *
 * Cores inline espelham `scripts/lib/shared/design-tokens.ts` (INK/TEAL/
 * PAPER/BEGE) — mesma convenção de `workers/artigos` ("Design system
 * aplicado inline... sem dependências externas"). Sem import cruzado pro
 * lado Node do repo — exceto `scripts/lib/shared/` (worker-safe, sem I/O,
 * ver `test/worker-bundle-node-only-imports.test.ts`): este Worker já
 * importa `retrospectiva-path.ts`/`robots-txt.ts`/`rate-limit.ts` de lá
 * (`src/index.ts`), e o registry de UTM abaixo entra pelo mesmo caminho
 * (#7715).
 */
import {
  RETROSPECTIVA_MENSAL_UTM_SOURCE,
  RETROSPECTIVA_MENSAL_UTM_MEDIUM,
  buildRetrospectivaMensalCampaign,
  RETROSPECTIVA_MENSAL_CADASTRO_UTM_CONTENT,
  RETROSPECTIVA_ANUAL_UTM_SOURCE,
  RETROSPECTIVA_ANUAL_UTM_MEDIUM,
  buildRetrospectivaAnualCampaign,
} from "../../../scripts/lib/shared/utm-registry.ts"; // #7715, #9499
import { classifyRetrospectivaPath } from "../../../scripts/lib/shared/retrospectiva-path.ts"; // #18119

const INK = "#171411";
const TEAL = "#00A0A0";
const PAPER = "#FBFAF6";
const BEGE = "#EBE5D0";

/** URL canônica de apoio (espelha `DIARIA_APOIASE_URL`, `scripts/lib/canonical-urls.ts`). */
const APOIASE_URL = "https://apoia.se/diaria";

/** A anual só de apoiadores (#18119) usa as mesmas telas, com nome e UTM dela. */
function produtoDoPath(path: string): {
  anual: boolean;
  nome: string;
  utm: Record<string, string>;
  telas: { titulo: string; abertura: string; acessar: string };
} {
  const c = classifyRetrospectivaPath(path);
  if (c?.kind === "anual") {
    return {
      anual: true,
      nome: `A Retrospectiva ${c.ano}`,
      telas: {
        titulo: "Retrospectiva exclusiva para apoiadores",
        abertura: "Esta retrospectiva é exclusiva",
        acessar: "Acessar retrospectiva",
      },
      utm: {
        utm_source: RETROSPECTIVA_ANUAL_UTM_SOURCE,
        utm_medium: RETROSPECTIVA_ANUAL_UTM_MEDIUM,
        utm_campaign: buildRetrospectivaAnualCampaign(path),
      },
    };
  }
  return {
    anual: false,
    nome: "A Retrospectiva do Mês",
    telas: { titulo: "Artigo exclusivo para apoiadores", abertura: "Este artigo é exclusivo", acessar: "Acessar artigo" },
    utm: {
      utm_source: RETROSPECTIVA_MENSAL_UTM_SOURCE,
      utm_medium: RETROSPECTIVA_MENSAL_UTM_MEDIUM,
      utm_campaign: buildRetrospectivaMensalCampaign(path),
    },
  };
}

/**
 * URL de apoio com UTM próprio (#7715) — `path` é o path público da página
 * (`AAMM`, ex: `2607`), o mesmo que `classifyRetrospectivaPath` resolve no
 * roteador. As 3 superfícies com CTA de apoio (paywall seco, bloco de
 * conversão do trecho, e o form de "já apoia? entre com seu e-mail") chamam
 * este helper em vez de `APOIASE_URL` cru.
 */
function apoiaseUrlComUtm(path: string): string {
  const params = new URLSearchParams(produtoDoPath(path).utm);
  return `${APOIASE_URL}?${params.toString()}`;
}

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * #9492: telas de acesso no celular. O `.wrap` de 64px/24px + `.card` de
 * 36px/32px deixava ~260px de texto num aparelho de 375px. Só abaixo de 640px —
 * o desktop fica idêntico. Exportado pra `render-anual.ts` usar a mesma regra
 * (as duas telas de gate têm o mesmo `.wrap`/`.card`).
 */
export const GATE_MOBILE_CSS = `@media only screen and (max-width: 640px) {
    .wrap { padding:24px 12px !important; }
    .card { padding:28px 20px !important; }
    h1 { font-size:22px !important; }
    a.button, button.button { display:block !important; width:100% !important; box-sizing:border-box; text-align:center; min-height:48px; }
  }`;

/**
 * #9492: o bloco de conversão injetado no trecho é todo inline (o trecho vem
 * pronto do KV), então o ajuste de celular vai num `<style>` próprio, escopado
 * no id do bloco e só abaixo de 640px. Compartilhado com o bloco de cadastro da
 * anual (`render-anual.ts`), que tem o mesmo layout.
 */
export function teaserBlockMobileCss(id: string): string {
  return `<style>
  @media only screen and (max-width: 640px) {
    #${id} { padding:28px 12px !important; }
    #${id} > div { padding:24px 20px !important; }
    #${id} a.retrospectiva-cta { display:block !important; text-align:center; }
  }
</style>`;
}

function shell(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escHtml(title)}</title>
<style>
  body { margin:0; padding:0; background:${BEGE}; font-family: Georgia, 'Times New Roman', serif; color:${INK}; }
  .wrap { max-width:520px; margin:0 auto; padding:64px 24px; box-sizing:border-box; }
  .card { background:${PAPER}; border:1px solid ${BEGE}; border-radius:12px; padding:36px 32px; }
  h1 { font-size:24px; line-height:1.3; margin:0 0 16px; }
  p { font-size:16px; line-height:1.6; margin:0 0 16px; font-family: -apple-system, Helvetica, Arial, sans-serif; }
  a { color:${INK}; text-decoration-color:${TEAL}; }
  a.button {
    display:inline-block; background:${TEAL}; color:#fff !important; text-decoration:none;
    font-family: -apple-system, Helvetica, Arial, sans-serif; font-weight:bold;
    padding:14px 28px; border-radius:8px; font-size:16px;
  }
  button.button {
    display:inline-block; background:${TEAL}; color:#fff; text-decoration:none;
    font-family: -apple-system, Helvetica, Arial, sans-serif; font-weight:bold;
    padding:14px 28px; border-radius:8px; border:none; cursor:pointer; font-size:16px;
    width:100%;
  }
  input[type=email] {
    width:100%; box-sizing:border-box; padding:12px 14px; font-size:16px;
    border:1px solid ${BEGE}; border-radius:8px; margin:0 0 16px; font-family:inherit;
  }
  .muted { font-size:13px; color:${INK}; opacity:0.7; font-family: -apple-system, Helvetica, Arial, sans-serif; }
  ${GATE_MOBILE_CSS}
</style>
</head>
<body>
  <div class="wrap"><div class="card">${bodyHtml}</div></div>
</body>
</html>`;
}

/**
 * Form "já apoia? entre com seu e-mail". `enviaLink` (#16508): o form faz
 * `POST` e o link pessoal vai por e-mail (`entrada.ts`); sem ele, o `GET
 * ?email=` da transição.
 */
export function renderEmailForm(cycle: string, enviaLink = false): string {
  const action = `/${encodeURIComponent(cycle)}`;
  const { nome, telas } = produtoDoPath(cycle);
  const body = `
    <h1>${telas.titulo}</h1>
    <p>${nome} faz parte dos benefícios de quem apoia a diar.ia.br a partir do Clube, de R$10/mês. Digite o e-mail que você usa para apoiar${enviaLink ? " e mandamos o link de acesso para ele" : ""}:</p>
    <form method="${enviaLink ? "POST" : "GET"}" action="${escHtml(action)}">
      <input type="email" name="email" placeholder="seu@email.com" required />
      <button class="button" type="submit">${enviaLink ? "Receber o link" : telas.acessar}</button>
    </form>
    <p class="muted">Ainda não apoia? <a href="${escHtml(apoiaseUrlComUtm(cycle))}">Conheça o Apoia.se da diar.ia.br</a>.</p>
  `;
  return shell(`diar.ia.br — ${telas.titulo}`, body);
}

/**
 * #14576: substitui o form quando o `?email=` foi desligado
 * (`APOIO_GATE_ACCEPT_EMAIL = "false"`). Sem campo de e-mail: a entrada é o
 * link mágico do e-mail de entrega, que já leva o token.
 */
export function renderUseEmailLink(cycle: string): string {
  const { nome, telas } = produtoDoPath(cycle);
  const body = `
    <h1>${telas.titulo}</h1>
    <p>${nome} faz parte dos benefícios de quem apoia a diar.ia.br a partir do Clube, de R$10/mês. Para abrir, use o link do e-mail que a diar.ia.br mandou para você: ele já identifica o seu apoio, sem senha.</p>
    <p class="muted">Ainda não apoia? <a href="${escHtml(apoiaseUrlComUtm(cycle))}">Conheça o Apoia.se da diar.ia.br</a>.</p>
  `;
  return shell(`diar.ia.br — ${telas.titulo}`, body);
}

/**
 * Página exibida quando o e-mail informado NÃO está na allowlist
 * (não-apoiador ou apoio abaixo do Clube, R$10/mês, desde o #12613).
 *
 * #7658: a copy dizia "R$10/mês ou mais" — e, com o limiar corrigido pra
 * R$25+, isso deixaria de ser doc desatualizada pra virar informação ERRADA
 * mostrada ao leitor: quem apoia com R$10 leria que deveria ter acesso, na
 * página que acabou de negá-lo. O valor citado aqui tem que ser o mesmo de
 * `RETROSPECTIVA_DO_MES_NIVEIS` (`scripts/build-apoiador-allowlist.ts`), que é
 * quem de fato monta a allowlist.
 */
export function renderPaywall(path: string): string {
  const { nome, telas } = produtoDoPath(path);
  const body = `
    <h1>${telas.abertura} para apoiadores da diar.ia.br</h1>
    <p>${nome} faz parte da recompensa do Clube, a partir de R$10/mês — não encontramos um apoio ativo nesse nível para esse e-mail neste mês.</p>
    <p><a class="button" href="${escHtml(apoiaseUrlComUtm(path))}">Apoiar a diar.ia.br</a></p>
    <p class="muted">Já apoia e acha que isso é um erro? <a href="?entrar=1">Entre com seu e-mail</a>.</p>
  `;
  return shell("diar.ia.br — Conteúdo exclusivo para apoiadores", body);
}

/** Página 404 dedicada — o leitor JÁ provou ser apoiador, mas o ciclo não tem artigo publicado. */
export function renderCycleNotFound(cycle: string): string {
  const body = `
    <h1>Artigo não encontrado</h1>
    <p>Não há um artigo publicado para o ciclo <strong>${escHtml(cycle)}</strong>.</p>
  `;
  return shell("diar.ia.br — artigo não encontrado", body);
}

// `renderMissingCycle` saiu no #7658: o path vazio e o path que não casa
// nenhum dos três formatos passaram a cair numa página só
// (`render-anual.ts::renderMissingSlug`), porque o roteador unificado nem
// sabe ainda se a URL malformada seria mensal ou anual — e chutar seria
// servir o gate errado.

/** Página de cadastro da diária no apex (`scripts/lib/site-assinar-page.ts`, form → Kit). */
const ASSINAR_URL = "https://diar.ia.br/assinar";

/**
 * URL de cadastro na diária, com UTM próprio (#7580, #9499).
 *
 * O CTA de cadastro do trecho aponta para `/assinar` em vez de embutir um
 * formulário: o endpoint de cadastro (`workers/poll/src/subscribe.ts`) valida
 * `source` contra um enum por superfície, e acrescentar este host ali
 * seria mais um deploy e mais uma origem para manter — desproporcional a um
 * CTA que fica abaixo do de apoio. `/assinar` já tem o formulário funcionando.
 *
 * #9499: o UTM era um literal solto (`artigo-mensal`/`artigo-web`) que o #7715
 * não migrou pro registry. Agora usa o mesmo triplo do CTA de apoio e se
 * distingue dele por `utm_content` (e pelo destino, apex x apoia.se).
 *
 * Alcance da atribuição: o UTM fica visível na ANALYTICS da página `/assinar`
 * (GA4/GTM do apex). Ele NÃO chega ao registro do assinante no ESP: o form de
 * `/assinar` só repassa `utm_source`/`utm_medium`/`utm_campaign` (sem
 * `utm_content`), e o `poll` (`resolveSubscribeUtm`, source `apex`) descarta
 * `utm_source` fora da allowlist de `client-utm-allowlist.ts`, onde
 * `retrospectiva-mensal` não está. O literal antigo tinha a mesma lacuna.
 */
function assinarUrlComUtm(path: string): string {
  const params = new URLSearchParams({
    ...produtoDoPath(path).utm,
    utm_content: RETROSPECTIVA_MENSAL_CADASTRO_UTM_CONTENT,
  });
  return `${ASSINAR_URL}?${params.toString()}`;
}

/**
 * Trecho público + paywall por cima (#7580).
 *
 * O `teaserHtml` é um documento HTML COMPLETO vindo do KV (`article:{ciclo}:teaser`),
 * cortado no fim do 1º destaque por `cutDraftAfterFirstDestaque` no lado Node.
 * Aqui só se injeta o bloco de conversão antes de `</body>`, preservando a
 * tipografia e o layout do artigo — que é justamente o que se quer mostrar.
 *
 * ## O corte é do servidor, o degradê é decoração
 *
 * O texto pago NÃO está nesta resposta: ele nunca sai do KV para quem não
 * passou no gate. Desabilitar CSS ou ver o código-fonte não revela nada, porque
 * não há nada para revelar. O degradê existe para comunicar "continua", não
 * para esconder.
 *
 * ## Dois CTAs, hierarquizados
 *
 * Decisão do editor (07/09/2026): apoio em destaque, cadastro como linha
 * secundária. Quem chega aqui sem apoiar é o perfil que assinaria a diária de
 * graça, mas dois CTAs com o mesmo peso diluem os dois — a página vende apoio,
 * e o cadastro é a saída de quem não vai apoiar hoje.
 *
 * #9499 (decisão do editor, 02/10/2026): o #9497 tirou do trecho a abertura
 * Clarice-only, que trazia o "se cadastre gratuitamente" — este bloco passou a
 * ser o único ponto de conversão de quem não apoia. O cadastro continua abaixo
 * do botão de apoio, mas deixou de ser nota de rodapé esmaecida: vira uma seção
 * própria, separada por um fio, com o convite explícito de cadastro gratuito.
 *
 * Falha alto se não houver `</body>`: publicar o trecho SEM o bloco de
 * conversão seria entregar conteúdo de graça sem pedir nada em troca — o pior
 * dos dois mundos. Quem chama trata como "sem trecho" e cai no paywall seco.
 *
 * ## O valor citado aqui é o do gate, sempre (#7690)
 *
 * Esta é a superfície que o leitor deslogado de fato vê — e foi a única das 3
 * que a #7658 esqueceu ao corrigir o limiar de R$10+ para R$25+. Medido ao vivo
 * em 08/09/2026, logo depois do push da allowlist nova: quem apoia com R$10 lia
 * "Apoiadores de R$10/mês ou mais leem o artigo completo" na mesma página que
 * acabava de negar o acesso a ele. `test/artigo-mensal-copy-limiar-7690.test.ts`
 * casa o número da copy das 3 superfícies contra `RETROSPECTIVA_DO_MES_NIVEIS`,
 * que é quem monta a allowlist — mudar o limiar sem mudar o texto quebra o
 * teste.
 */
export function renderTeaserWithPaywall(teaserHtml: string, path: string): string {
  // ÚLTIMO `</body>`, não o primeiro. `String.replace` com regex não-global
  // casa o PRIMEIRO, e o #7592 já mostrou o estrago disso nas páginas de
  // edição: numa newsletter que cita HTML como texto, o primeiro `</body>`
  // é o do exemplo — o bloco de conversão entraria no meio do artigo e o
  // resto renderizaria depois de um fechamento precoce. O navegador reabre o
  // body por recuperação de erro, então some em silêncio.
  //
  // A lógica é a mesma de `injectBeforeBodyEnd` (`site-archive-pages.ts`),
  // reescrita aqui em vez de importada: os Workers não importam de
  // `scripts/lib/` (convenção observada em todos eles, ver o topo deste
  // arquivo). Duplicar 4 linhas é o preço dessa fronteira.
  const ocorrencias = [...teaserHtml.matchAll(/<\/body\s*>/gi)];
  const ultima = ocorrencias.at(-1);
  if (ultima?.index === undefined) {
    throw new Error("teaser sem </body> — não há onde injetar o bloco de conversão (#7580)");
  }
  // `id="retrospectiva-paywall"` (#7720) — marcador que `index.ts` usa como
  // `hasPart.cssSelector` no JSON-LD de paywall (o texto pago em si nunca chega
  // aqui, ver docstring de `retrospectiva-seo.ts`) E, desde o #9492, alvo do CSS
  // de celular (`teaserBlockMobileCss`). Renomear quebra os dois.
  const produto = produtoDoPath(path);
  const restante = produto.anual
    ? `lê ${produto.nome.replace(/^A /, "a ")} completa: os outros temas, as previsões e o fechamento.`
    : `lê a Retrospectiva do Mês completa — os outros dois
      destaques, as recomendações e o fechamento.`;
  const bloco = `
${teaserBlockMobileCss("retrospectiva-paywall")}
<div style="position:relative;margin-top:-120px;height:120px;background:linear-gradient(to bottom, rgba(255,255,255,0), ${PAPER});pointer-events:none;"></div>
<div id="retrospectiva-paywall" style="background:${BEGE};padding:40px 20px;font-family:-apple-system,Helvetica,Arial,sans-serif;">
  <div style="max-width:520px;margin:0 auto;background:${PAPER};border-radius:12px;padding:32px 28px;box-sizing:border-box;">
    <h2 style="font-family:Georgia,'Times New Roman',serif;font-size:22px;line-height:1.3;margin:0 0 12px;color:${INK};">
      O resto ${produto.anual ? "desta retrospectiva" : "deste artigo"} é para quem apoia a diar.ia.br
    </h2>
    <p style="font-size:16px;line-height:1.6;margin:0 0 20px;color:${INK};opacity:.85;">
      Quem apoia a partir de R$&nbsp;10/mês (Clube, Conselho e Núcleo) ${restante}
    </p>
    <p style="margin:0 0 20px;">
      <a class="retrospectiva-cta" href="${escHtml(apoiaseUrlComUtm(path))}" style="display:inline-block;background:${TEAL};color:#fff;text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:8px;font-size:16px;">Apoiar a diar.ia.br</a>
    </p>
    <p style="font-size:14px;line-height:1.6;margin:0 0 8px;color:${INK};opacity:.75;">
      Já apoia? <a href="?entrar=1" style="color:${INK};text-decoration-color:${TEAL};">Entre com seu e-mail</a>.
    </p>
    <p style="font-size:15px;line-height:1.6;margin:20px 0 0;padding-top:20px;border-top:1px solid ${BEGE};color:${INK};">
      Ainda não recebe a diar.ia.br? <a href="${escHtml(assinarUrlComUtm(path))}" style="color:${INK};font-weight:bold;text-decoration-color:${TEAL};">Cadastre-se gratuitamente na newsletter diária</a>: notícias e tutoriais de IA todo dia útil, no seu e-mail.
    </p>
  </div>
</div>`;
  return `${teaserHtml.slice(0, ultima.index)}${bloco}\n${teaserHtml.slice(ultima.index)}`;
}
