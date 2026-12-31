/**
 * workers/retrospectiva/src/index.ts (#7581, unificado em #7658)
 *
 * Serve as TRÊS retrospectivas num domínio só — `retrospectiva.diar.ia.br` —
 * com o gate decidido pelo FORMATO do path:
 *
 *   | path               | conteúdo                  | gate            |
 *   |--------------------|---------------------------|-----------------|
 *   | `/AAMM`            | Retrospectiva do Mês      | apoio R$10+     |
 *   | `/2026` (#18119)   | retrospectiva anual       | apoio R$10+     |
 *   | `/AAAA` (demais)   | retrospectiva anual       | cadastro grátis |
 *   | `/aniversarioAAAA` | retrospectiva de aniversário | cadastro grátis |
 *
 * Antes do #7658 eram dois Workers com dois esquemas de URL
 * (`anual.diar.ia.br/{slug}` e `artigo.diar.ia.br/{ciclo}`) e dois nomes de
 * diretório que colidiam com o Artigo Especial (`workers/artigos` ×
 * `workers/artigo-mensal`, produtos e gates distintos). Este worker é o
 * `workers/anual` renomeado — a base mais completa das duas (rate-limit,
 * sitemap, robots, anti-probing) — absorvendo o mensal.
 *
 * `especial.diar.ia.br` (`workers/artigos`, Artigo Especial, apoio R$10+)
 * NÃO entra aqui: é outro produto, outro tier e outro mecanismo de gate
 * (KV por hash de e-mail + cookie de sessão).
 *
 * ## Dois gates, um roteador
 *
 * A classificação do path é `classifyRetrospectivaPath`
 * (`scripts/lib/shared/retrospectiva-path.ts`, #7658) — módulo PURO
 * compartilhado com os publishers, justamente pra que a chave gravada no KV e
 * a chave lida aqui não possam divergir. Ele também resolve a colisão real
 * entre `/AAMM` e `/AAAA` (os dois são 4 dígitos).
 *
 *   - `gate: "cadastro"` → verificação contra o Kit (assinante `active`),
 *     `gate-cadastro.ts` + `render-anual.ts`. Rate-limit por IP no caminho
 *     que consulta o Kit.
 *   - `gate: "apoio-mantenedor"` → allowlist de e-mails de Clube/Conselho/Núcleo
 *     (o nome do gate é histórico; o Clube entrou no #12613)
 *     no KV (`ALLOWLIST["emails"]`, populada por
 *     `scripts/build-apoiador-allowlist.ts`), `gate-apoio.ts` +
 *     `render-mensal.ts`. Vale para `/AAMM` e para a anual que
 *     `classifyRetrospectivaPath` marcar assim (`/2026`, #18119).
 *
 * Os dois são **fail-closed**: qualquer ambiguidade (KV fora do ar, Kit
 * indisponível, allowlist corrompida, e-mail ausente) nunca serve a edição
 * completa. O gate de cadastro é, além disso, **anti-probing**: não-cadastrado,
 * estado desconhecido e falha de verificação devolvem a MESMA resposta.
 *
 * ## Hosts antigos → 301
 *
 * `anual.diar.ia.br/{slug}` e `artigo.diar.ia.br/{ciclo}` continuam
 * respondendo, por este mesmo Worker, com redirect permanente pro path novo.
 * Os links antigos já saíram em e-mail com UTM — quebrar perde clique e mede
 * errado. A tradução usa `anualPathFromSlug`/`mensalPathFromCycle`, as mesmas
 * funções puras que os publishers usam, e não um mapa à mão por edição.
 *
 * Rotas (no host canônico):
 *   GET /{path}            → sem `?email=`: trecho + convite (cadastro ou apoio)
 *   GET /{path}?email=...  → passou no gate: edição completa do KV
 *   GET /{path}?t=TOKEN    → link mágico (#14576): gates de APOIO resolvem o token
 *                            (`apoiotoken:` no KV `ALLOWLIST`) e conferem a allowlist;
 *                            `?email=` nos gates de apoio só com `APOIO_GATE_ACCEPT_EMAIL`
 *   GET /{path}?entrar=1   → form "já é cadastrado/apoiador? entre com seu e-mail"
 *   GET /manual-de-bolso/AAMM[.pdf] → Manual de Bolso (#14545), gate de
 *                            apoio R$ 25+ (allowlist `emails-manual-de-bolso`), sem trecho
 *   GET /atualiza-ai/AAMMDD, /claude-em-dia/AAMMDD → edições dos semanais do apoio
 *                            (#16298), allowlist por produto (`SEMANAIS`), sem trecho
 *   GET /                  → índice público das retrospectivas publicadas (#12032; era 400)
 *   GET /sitemap.xml       → índice + paths com trecho publicado
 *   GET /robots.txt        → robots.txt próprio (#4777)
 *   POST /{path de apoio}  → `email` no form: manda o link mágico e responde
 *                            sempre igual (#16373, `entrada.ts`); `Origin` de
 *                            outro site não envia nada (#16508)
 *   GET /pedido-recebido   → a página para onde esse `POST` redireciona (303, #17248)
 *   * outros métodos       → 405
 */
import { normalizeEmail, decideCadastroGate } from "./gate-cadastro.ts";
import { parseAllowlist, decideApoioGate } from "./gate-apoio.ts";
import * as anual from "./render-anual.ts";
import * as mensal from "./render-mensal.ts";
import * as manual from "./render-manual.ts"; // #14545
import {
  isManualDeBolsoPath,
  classifyManualDeBolsoPath,
  manualDeBolsoKvKey,
  resolveManualDeBolsoPdfBytes,
  MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY,
  type ManualDeBolsoPath,
} from "../../../scripts/lib/shared/manual-de-bolso.ts"; // #14545
import * as semanal from "./render-semanal.ts"; // #16298
import {
  SEMANAIS,
  semanalDataDoPath,
  semanalKvKey,
  semanalProdutoDoPath,
  type SemanalProduto,
} from "../../../scripts/lib/shared/semanais-apoio.ts"; // #16298
import {
  classifyRetrospectivaPath,
  anualPathFromSlug,
  mensalPathFromCycle,
  type RetrospectivaPath,
} from "../../../scripts/lib/shared/retrospectiva-path.ts"; // #7658
import { renderCuradoriaRobotsTxt } from "../../../scripts/lib/shared/robots-txt.ts"; // #4777
import { resolveWorkersDevRedirect } from "../../../scripts/lib/shared/workers-dev-redirect.ts"; // #5104
import { sha256Hex, verifySubscriberViaKitByEmail } from "../../../scripts/lib/shared/subscriber-verify.ts"; // #6048
import { checkKvDistinctRateLimit, checkKvRateLimit, clientIpFromRequest } from "../../../scripts/lib/shared/rate-limit.ts"; // #4052, #16373
import {
  deriveDescription,
  extractMetaDescription,
  extractTitleText,
  buildRetrospectivaJsonLd,
  injectRetrospectivaHeadMeta,
} from "../../../scripts/lib/shared/retrospectiva-seo.ts"; // #7720
import {
  RETROSPECTIVAS_PUBLICADAS,
  injectOutrasRetrospectivasNav,
  renderRetrospectivaIndexPage,
} from "../../../scripts/lib/shared/retrospectiva-index.ts"; // #12032
import {
  ENTRADA_RECEBIDO_PATH,
  ENTRADA_TOKEN_KV_PREFIX,
  entradaDisponivel,
  paginaPedidoRecebido,
  handleEntradaPost,
  resolveEntradaAlvo,
  respostaNeutra,
} from "./entrada.ts"; // #16373
export { EntradaLimiter } from "./entrada-limiter.ts"; // #16863: classe do Durable Object
import {
  APOIO_GATE_TOKEN_QUERY_PARAM,
  apoioGateTokenKvKey,
  isValidApoioGateTokenFormat,
  parseAcceptEmailFlag,
} from "../../../scripts/lib/shared/apoio-gate-token.ts"; // #14576
import { apoiadorConteudoKvKey, apoiadorTokenKvKey, type ApoiadorToken } from "../../../scripts/lib/shared/apoiador-token.ts"; // #15950

/** Host canônico — usado na `Sitemap:` do robots.txt, no `canonical`/`og:url`
 *  das páginas, e como destino dos redirects (legado e `.workers.dev`).
 *
 *  Fica LITERAL (não alias de `RETROSPECTIVA_BASE_URL` do módulo compartilhado
 *  do #12032): o guard de robots.txt por host (`analyzeHostBranching`, #7733)
 *  resolve o destino dos redirects de `anual.`/`artigo.` lendo o valor literal
 *  desta const no fonte — um alias de import o deixa sem resolução e reprova
 *  o Worker. A igualdade com `RETROSPECTIVA_BASE_URL` é travada em
 *  `test/retrospectiva-index-12032.test.ts`. */
export const RETROSPECTIVA_HOST = "https://retrospectiva.diar.ia.br";

/** Hosts que este Worker atende SÓ para redirecionar (#7658). */
export const LEGACY_ANUAL_HOST = "anual.diar.ia.br";
export const LEGACY_MENSAL_HOST = "artigo.diar.ia.br";

export interface Env {
  /** HTML pré-renderizado das 3 retrospectivas, sob `article:{path}` e
   *  `article:{path}:teaser` — namespace ÚNICO desde o #7658: a chave já
   *  distingue mensal de anual pelo próprio formato do path. */
  ARTICLES: KVNamespace;
  /** Allowlists de e-mails de apoiadores — um namespace, duas chaves (JSON array
   *  cada): `emails` (Clube/Conselho/Núcleo, gate de `/AAMM` e de `/2026`) e
   *  `emails-manual-de-bolso` (só Conselho e Núcleo, gate do Manual de Bolso, #14545). */
  ALLOWLIST?: KVNamespace;
  /** Rate-limit do gate por IP. Opcional — ausência nunca bloqueia a request,
   *  só desliga o rate-limit (fail-open no MECANISMO de defesa, nunca no
   *  conteúdo servido — os gates continuam fail-closed). Exceção (#16373):
   *  no `?email=` dos gates de APOIO, erro do KV presente responde 429. */
  RATE_LIMIT?: KVNamespace;
  KIT_API_KEY?: string;
  /** #14576: `"true"` mantém o `?email=` antigo aceito nos gates de APOIO
   *  (transição do link mágico); `"false"` o desliga. Ausente = aceito.
   *  Valor ilegível = desligado (`parseAcceptEmailFlag`). Declarada em
   *  `[vars]` no `wrangler.toml`. */
  APOIO_GATE_ACCEPT_EMAIL?: string;
  /** #16373: envio do link mágico pedido por formulário (`entrada.ts`).
   *  Secrets; ausentes = nada é enviado e o form de envio não aparece. */
  BREVO_API_KEY?: string;
  BREVO_SENDER_EMAIL?: string;
  BREVO_SENDER_NAME?: string;
  /** #16863: limites atômicos de envio (`entrada-limiter.ts`). */
  ENTRADA_LIMITER?: DurableObjectNamespace;
}

/**
 * Quem o leitor é, para os gates de APOIO (#14576). `via: "token"` veio do
 * link mágico (`?t=`), resolvido pela entrada reversa `apoiotoken:{token}` no
 * KV `ALLOWLIST`; `via: "email"` veio do `?email=` antigo, aceito só enquanto
 * `APOIO_GATE_ACCEPT_EMAIL` permitir. `email: null` = não identificado.
 *
 * O e-mail resolvido passa pela MESMA allowlist de antes: o token prova que o
 * link saiu do nosso e-mail, a allowlist decide o nível.
 */
export type ApoioIdentity =
  | { email: null; via: null }
  | { email: string; via: "token"; token: string }
  | { email: string; via: "email" };

/** `?email=` está liberado neste deploy? Valor ilegível fecha e loga. */
export function acceptsEmailParam(env: Pick<Env, "APOIO_GATE_ACCEPT_EMAIL">): boolean {
  const flag = parseAcceptEmailFlag(env.APOIO_GATE_ACCEPT_EMAIL);
  if (!flag.recognized) {
    console.error(`[retrospectiva] APOIO_GATE_ACCEPT_EMAIL ilegível ("${env.APOIO_GATE_ACCEPT_EMAIL}") — ?email= desligado (fail-closed)`);
  }
  return flag.accept;
}

/**
 * Resolve a identidade do leitor. O token vem primeiro: com `?t=` válido e
 * conhecido, o `?email=` da mesma URL é ignorado. Token malformado, ausente
 * do KV ou erro de leitura NUNCA identifica ninguém (fail-closed); daí cai no
 * `?email=`, se liberado.
 */
export async function resolveApoioIdentity(url: URL, env: Env): Promise<ApoioIdentity> {
  const rawToken = url.searchParams.get(APOIO_GATE_TOKEN_QUERY_PARAM);
  if (rawToken !== null) {
    const token = rawToken.trim().toLowerCase();
    if (isValidApoioGateTokenFormat(token) && env.ALLOWLIST) {
      try {
        // #15950/#16024: três tokens de 32 hex abrem o gate, e as entradas
        // reversas ficam no mesmo KV. O de CONTEÚDO (`apoiadorconteudo:`, só
        // leitura) é o que os links novos levam; o único (`apoiadortoken:`, de
        // escrita) e o `apoio_token` (`apoiotoken:`) seguem aceitos só pela
        // janela de compatibilidade, para os links já enviados. O gate apenas
        // lê, então aceitar o de escrita aqui não dá escrita a ninguém.
        const email = normalizeEmail(
          (await env.ALLOWLIST.get(apoiadorConteudoKvKey(token as string as ApoiadorToken))) ??
            (await env.ALLOWLIST.get(apoiadorTokenKvKey(token as string as ApoiadorToken))) ??
            (await env.ALLOWLIST.get(apoioGateTokenKvKey(token))) ??
            (await env.ALLOWLIST.get(`${ENTRADA_TOKEN_KV_PREFIX}${token}`)), // #16373
        );
        if (email) return { email, via: "token", token };
      } catch (e) {
        console.error(`[retrospectiva] falha lendo ALLOWLIST/apoiotoken: ${e instanceof Error ? e.message : e}`);
      }
    }
  }
  const email = normalizeEmail(url.searchParams.get("email"));
  if (!email || !acceptsEmailParam(env)) return { email: null, via: null };
  return { email, via: "email" };
}

const HTML_HEADERS = { "Content-Type": "text/html; charset=utf-8" } as const;

/** #16821: requisições cuja credencial passou num gate. Só elas gravam cookie. */
const acceptedCredentials = new WeakSet<Request>();

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: HTML_HEADERS });
}

/**
 * Paths com trecho público, do mais recente para o mais antigo. Desde o
 * #12032 a lista mora em `scripts/lib/shared/retrospectiva-index.ts`
 * (`RETROSPECTIVAS_PUBLICADAS`) e alimenta, além do sitemap, o índice `/`, a
 * nav "Outras retrospectivas" dos trechos, o bloco na raiz do `arquivo` e a
 * página do apoiador. Reexportada com o nome antigo para os testes.
 *
 * O racional de lista explícita (e não `list()` no KV) e da decisão de
 * indexar o trecho pago (#7580) segue valendo; ver o módulo compartilhado.
 */
export const PATHS_COM_TRECHO: readonly string[] = RETROSPECTIVAS_PUBLICADAS;

function buildSitemapXml(): string {
  // #12032: o índice `/` entra no sitemap junto com as edições.
  const urls = ["", ...PATHS_COM_TRECHO].map(
    (p) => `  <url>
    <loc>${RETROSPECTIVA_HOST}/${p}</loc>
  </url>`,
  ).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

function sitemapResponse(): Response {
  return new Response(buildSitemapXml(), {
    status: 200,
    headers: { "Content-Type": "application/xml;charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}

const ROBOTS_TXT = renderCuradoriaRobotsTxt(`${RETROSPECTIVA_HOST}/sitemap.xml`);

function robotsResponse(): Response {
  return new Response(ROBOTS_TXT, {
    status: 200,
    headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}

/** Rate-limit do gate: N e-mails DIFERENTES por IP por janela — mesmo teto de
 *  `GATE_RATE_LIMIT` (#4052/#4054). Só se aplica ao caminho com `?email=`
 *  (gates de apoio e de cadastro). */
export const GATE_RATE_LIMIT = 8;
export const GATE_RATE_WINDOW_SEC = 3600; // 1h
/** #16895: teto de CHAMADAS ao Kit por IP por janela. Repetir o mesmo e-mail
 *  não gasta `GATE_RATE_LIMIT`, mas cada abertura ainda consulta a API. */
export const GATE_KIT_CALL_LIMIT = 60;

/**
 * #16373: limite por IP dos gates de APOIO quando a identidade vem do
 * `?email=`, com a mesma chave nos três handlers. Conta e-mails DIFERENTES
 * (recarregar ou baixar o PDF do mesmo link não consome), guardados como hash.
 * O caminho por token nunca passa aqui. Erro do KV fecha (o link com token
 * segue abrindo); sem o binding, segue a política de `RATE_LIMIT` no `Env`.
 */
async function apoioEmailLimited(request: Request, env: Env, identity: ApoioIdentity): Promise<boolean> {
  if (identity.via !== "email" || !env.RATE_LIMIT) return false;
  const ip = clientIpFromRequest(request);
  if (!ip) return false;
  try {
    const member = (await sha256Hex(identity.email)).slice(0, 16);
    const rl = await checkKvDistinctRateLimit(
      env.RATE_LIMIT,
      `rl:retrospectiva-apoio-email:${ip}`,
      member,
      GATE_RATE_LIMIT,
      GATE_RATE_WINDOW_SEC,
    );
    return !rl.allowed;
  } catch (e) {
    console.error(`[retrospectiva] rate limit do ?email= indisponível: ${e instanceof Error ? e.message : e}`);
    return true;
  }
}

function apoioLimitedResponse(canonical: string): Response {
  return htmlResponse(anual.renderRateLimited(canonical), 429);
}

/** Lê o HTML completo da edição. `null` se ausente ou erro de leitura. */
export async function loadArticle(env: Env, path: string): Promise<string | null> {
  try {
    return await env.ARTICLES.get(`article:${path}`);
  } catch (e) {
    console.error(`[retrospectiva] falha lendo article:${path}: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/** Lê o TRECHO público. `null` se ausente ou erro de leitura — cai no paywall
 *  seco, nunca no completo. */
export async function loadArticleTeaser(env: Env, path: string): Promise<string | null> {
  try {
    return await env.ARTICLES.get(`article:${path}:teaser`);
  } catch (e) {
    console.error(`[retrospectiva] falha lendo article:${path}:teaser: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/**
 * Pura: traduz uma URL de host LEGADO para o path novo, ou `null` quando não
 * há tradução possível (path que não casa o formato antigo).
 *
 * Devolve só o path (com `/` inicial), preservando a query — os links antigos
 * carregam UTM, e perder isso na migração mediria errado exatamente o tráfego
 * que a migração quer preservar.
 *
 * @pure
 */
export function legacyRedirectPath(host: string, pathname: string, search: string): string | null {
  const rawSlug = pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  let slug: string;
  try {
    slug = decodeURIComponent(rawSlug);
  } catch (err) {
    // `%` malformado no link antigo (#14137): antes lançava URIError e o
    // redirect virava 500. Tratado como intraduzível — raiz, com a query.
    if (!(err instanceof URIError)) throw err;
    return search ? `/${search}` : null;
  }
  if (!slug) return `/${search}`;
  let novo: string | null = null;
  if (host === LEGACY_ANUAL_HOST) novo = anualPathFromSlug(slug);
  else if (host === LEGACY_MENSAL_HOST) novo = mensalPathFromCycle(slug);
  // Intraduzível: manda pra raiz, mas COM a query. A 1ª versão devolvia `null`
  // e o caller montava `/` seco — perdendo o UTM justamente no caminho em que
  // o link antigo já estava errado, que é onde saber a origem mais ajuda
  // (achado do silent-failure-hunter no review da #7709).
  if (!novo) return search ? `/${search}` : null;
  return `/${novo}${search}`;
}

/**
 * Injeta `description`/`canonical`/JSON-LD no HTML já renderizado do trecho
 * (#7720) — a mesma página que os 3 sinais faltavam nas 5 edições medidas.
 * `descriptionSource` é o teaser CRU (antes do bloco de conversão), não o
 * `rendered` final: descrever a página pela copy do CTA ("apoie a diária")
 * em vez do conteúdo real seria pior que a description ausente que já havia.
 *
 * Fail-soft por herança de `injectRetrospectivaHeadMeta` — HTML sem `</head>`
 * nunca derruba a resposta, só sai sem os 3 sinais (mesmo que já era o
 * estado antes desta unidade).
 */
function injectSeo(
  rendered: string,
  descriptionSource: string,
  canonical: string,
  isAccessibleForFree: boolean,
  paywallCssSelector?: string,
): string {
  const headline = extractTitleText(descriptionSource) ?? "Retrospectiva diar.ia.br";
  // #9872: a página mensal já traz a description do PREVIEW; só deriva do corpo quando falta.
  const description = extractMetaDescription(descriptionSource) ?? deriveDescription(descriptionSource);
  const jsonLd = buildRetrospectivaJsonLd({ headline, description, url: canonical, isAccessibleForFree, paywallCssSelector });
  return injectRetrospectivaHeadMeta(rendered, { description, canonical, jsonLd });
}

/** Página servida a quem NÃO passou no gate de CADASTRO (sem e-mail,
 *  não-cadastrado, OU falha de verificação — anti-probing).
 *
 *  As anuais de cadastro e `/aniversarioAAAA` são gate de CADASTRO grátis, não paywall
 *  (#7658/#7715) — `isAccessibleForFree: true`, sem `hasPart` (#7720). */
async function cadastroTeaserResponse(env: Env, path: string, canonical: string): Promise<Response> {
  const teaser = await loadArticleTeaser(env, path);
  if (!teaser) return htmlResponse(anual.renderNoTeaser(canonical, path));
  try {
    const rendered = anual.renderTeaserWithSignup(teaser, canonical, path);
    return htmlResponse(injectOutrasRetrospectivasNav(injectSeo(rendered, teaser, canonical, true), path));
  } catch (e) {
    console.error(`[retrospectiva] trecho presente mas não injetável: ${e instanceof Error ? e.message : e}`);
    return htmlResponse(anual.renderNoTeaser(canonical, path));
  }
}

async function handleCadastro(
  request: Request,
  env: Env,
  classified: RetrospectivaPath,
  canonical: string,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const url = new URL(request.url);
  const path = classified.slug;
  const normalized = normalizeEmail(url.searchParams.get("email"));

  if (!normalized) {
    if (url.searchParams.has("entrar")) return htmlResponse(anual.renderEmailForm(path, canonical));
    return cadastroTeaserResponse(env, path, canonical);
  }

  // Rate-limit só no caminho que CONSULTA o Kit — anti-abuso contra quem
  // testar e-mails em massa pra tentar diferenciar "não cadastrado" de
  // "verificação falhou" pela LATÊNCIA.
  // #16895: conta e-mails diferentes, senão o login por `?email=` (URL com
  // credencial e depois a URL limpa) gasta 2 do limite.
  if (env.RATE_LIMIT) {
    const ip = clientIpFromRequest(request);
    const member = (await sha256Hex(normalized)).slice(0, 16);
    const porEmail = await checkKvDistinctRateLimit(
      env.RATE_LIMIT,
      `rl:retrospectiva-gate-email:${ip}`,
      member,
      GATE_RATE_LIMIT,
      GATE_RATE_WINDOW_SEC,
    );
    const porChamada =
      porEmail.allowed &&
      (await checkKvRateLimit(env.RATE_LIMIT, `rl:retrospectiva-gate:${ip}`, GATE_KIT_CALL_LIMIT, GATE_RATE_WINDOW_SEC))
        .allowed;
    if (!porChamada) return htmlResponse(anual.renderRateLimited(canonical), 429);
  }

  // Sem KIT_API_KEY: fail-closed — trata como falha de verificação, NUNCA
  // como "cadastrado" por omissão.
  const kitState = env.KIT_API_KEY
    ? await verifySubscriberViaKitByEmail(env.KIT_API_KEY, normalized, { fetchImpl })
    : null;

  if (decideCadastroGate(normalized, kitState).state !== "allowed") {
    return cadastroTeaserResponse(env, path, canonical);
  }
  acceptedCredentials.add(request);

  const article = await loadArticle(env, path);
  if (!article) return htmlResponse(anual.renderSlugNotFound(path, canonical), 404);
  return htmlResponse(article);
}

/**
 * Página servida a quem NÃO passou no gate de APOIO — sem e-mail ou com e-mail
 * fora da allowlist, indistintamente, como no `artigo-mensal` antes da
 * unificação: trecho + bloco de conversão quando há trecho no KV, paywall seco
 * quando não há (ou quando o trecho não é injetável).
 *
 * O paywall seco é o fallback, NUNCA o form de e-mail: o form é a porta de
 * quem já apoia (`?entrar=1`), e mostrá-lo como primeira tela troca a página
 * que VENDE por um campo de login — inversão que o #7580 tratou de desfazer.
 *
 * `/AAMM` e `/2026` (#18119) são o conteúdo PAGO (apoio Clube R$10+, #12613) — JSON-LD leva
 * `isAccessibleForFree: false` + `hasPart` marcando `#retrospectiva-paywall`
 * (#7720, ver `retrospectiva-seo.ts` sobre por que esse selector, não o texto
 * pago em si — que nunca chega neste HTML).
 */
async function apoioTeaserResponse(env: Env, path: string, canonical: string): Promise<Response> {
  const teaser = await loadArticleTeaser(env, path);
  if (!teaser) return htmlResponse(mensal.renderPaywall(path));
  try {
    const rendered = mensal.renderTeaserWithPaywall(teaser, path);
    return htmlResponse(
      injectOutrasRetrospectivasNav(injectSeo(rendered, teaser, canonical, false, "#retrospectiva-paywall"), path),
    );
  } catch (e) {
    console.error(`[retrospectiva] trecho mensal não injetável: ${e instanceof Error ? e.message : e}`);
    return htmlResponse(mensal.renderPaywall(path));
  }
}

async function handleApoio(request: Request, env: Env, classified: RetrospectivaPath, canonical: string): Promise<Response> {
  const url = new URL(request.url);
  const path = classified.slug;
  // #14576: token do link mágico primeiro; `?email=` só com a var ligada (desligada, #16508).
  const identity = await resolveApoioIdentity(url, env);
  const normalized = identity.email;

  const querEntrar = url.searchParams.has("entrar");
  // #16508: com o envio configurado, o form pede o link por e-mail, com ou sem
  // `?email=`. Sem envio e com o `?email=` desligado, o form GET viraria um laço
  // de volta ao trecho: no lugar dele, a página manda usar o link do e-mail.
  const entrada = () => {
    const enviaLink = entradaDisponivel(env);
    return htmlResponse(
      enviaLink || acceptsEmailParam(env) ? mensal.renderEmailForm(path, enviaLink) : mensal.renderUseEmailLink(path),
    );
  };

  // Sem e-mail: trecho + bloco de conversão. `?entrar=1` é a porta explícita
  // do form (senão o link "já apoia?" cairia no trecho de novo).
  if (!normalized) {
    if (querEntrar) return entrada();
    return apoioTeaserResponse(env, path, canonical);
  }
  if (querEntrar) return entrada();
  if (await apoioEmailLimited(request, env, identity)) return apoioLimitedResponse(canonical);

  // Allowlist fail-closed: ausente/corrompida/binding não configurado → `null`
  // → NINGUÉM passa. Nunca serve a edição paga por erro de leitura.
  let raw: string | null = null;
  try {
    raw = env.ALLOWLIST ? await env.ALLOWLIST.get("emails") : null;
  } catch (e) {
    console.error(`[retrospectiva] falha lendo ALLOWLIST: ${e instanceof Error ? e.message : e}`);
  }

  // Reprovado no gate recebe o MESMO tratamento de quem não informou e-mail:
  // trecho + bloco de conversão quando há trecho, paywall seco quando não há.
  // A 1ª versão desta unificação devolvia o paywall seco direto neste ramo,
  // engolindo o trecho pra quem informou um e-mail fora da allowlist — quem
  // mais precisa da amostra pra decidir apoiar (achado do code-reviewer e do
  // silent-failure-hunter no review da #7709).
  if (decideApoioGate(normalized, parseAllowlist(raw)).state !== "allowed") {
    return apoioTeaserResponse(env, path, canonical);
  }
  acceptedCredentials.add(request);

  const article = await loadArticle(env, path);
  if (!article) return htmlResponse(mensal.renderCycleNotFound(path), 404);
  return htmlResponse(article);
}

/**
 * Manual de Bolso (#14545): mesmo gate de apoio da Retrospectiva do Mês
 * (`decideApoioGate` sobre uma allowlist do KV `ALLOWLIST`, fail-closed), com a
 * chave `emails-manual-de-bolso` (Conselho e Núcleo, R$ 25+) em vez de
 * `emails` (Clube+). Sem trecho público: quem não passou vê o form (sem
 * e-mail) ou o paywall (e-mail fora da allowlist, ou allowlist ilegível).
 *
 * O PDF (`.pdf`) passa pelo MESMO gate; o HTML aprovado ganha o link para ele
 * com o e-mail já validado (`injectManualPdfLink`).
 */
async function handleManualDeBolso(request: Request, env: Env, manualPath: ManualDeBolsoPath): Promise<Response> {
  const url = new URL(request.url);
  const { aamm, formato } = manualPath;
  // #14576: token do link mágico primeiro; `?email=` só com a var ligada (desligada, #16508).
  const identity = await resolveApoioIdentity(url, env);
  const normalized = identity.email;

  if (!normalized || url.searchParams.has("entrar")) {
    const enviaLink = entradaDisponivel(env);
    return htmlResponse(
      enviaLink || acceptsEmailParam(env)
        ? manual.renderManualEmailForm(aamm, enviaLink)
        : manual.renderManualUseEmailLink(aamm),
    );
  }
  if (await apoioEmailLimited(request, env, identity)) {
    return apoioLimitedResponse(`${RETROSPECTIVA_HOST}${url.pathname}`);
  }

  let raw: string | null = null;
  try {
    raw = env.ALLOWLIST ? await env.ALLOWLIST.get(MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY) : null;
  } catch (e) {
    console.error(`[retrospectiva] falha lendo ALLOWLIST/${MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY}: ${e instanceof Error ? e.message : e}`);
  }
  const allowlist = parseAllowlist(raw);
  if (allowlist === null) {
    // Segue fechado (ninguém passa), mas visível no log: chave ausente ou
    // corrompida tranca todos os apoiadores, e isso não pode ser silencioso.
    console.error(`[retrospectiva] ALLOWLIST/${MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY} ausente ou ilegível — gate fechado para todos`);
  }
  if (decideApoioGate(normalized, allowlist).state !== "allowed") {
    return htmlResponse(manual.renderManualPaywall(aamm));
  }
  acceptedCredentials.add(request);

  // 404 só para chave AUSENTE; erro de leitura é 503 (tentar de novo) e PDF
  // corrompido é 500 (problema nosso), para o monitoramento não confundir os três.
  // #14596: o PDF é lido como arrayBuffer e aceita os dois formatos (base64 antigo
  // e binário novo); o HTML segue texto.
  if (formato === "pdf") {
    let raw: ArrayBuffer | null;
    try {
      raw = await env.ARTICLES.get(manualDeBolsoKvKey(aamm, formato), "arrayBuffer");
    } catch (e) {
      console.error(`[retrospectiva] falha lendo manual-de-bolso:${aamm} (${formato}): ${e instanceof Error ? e.message : e}`);
      return htmlResponse(manual.renderManualUnavailable(), 503);
    }
    if (!raw || raw.byteLength === 0) {
      // #15910: modo só com link (sem cópia do PDF no KV): o guia vive no Drive e
      // a página atrás do gate traz o link. Redireciona para a página, com a
      // mesma credencial (querystring), em vez de 404 para quem tem o link antigo.
      const pagina = new URL(url.toString());
      pagina.pathname = `/manual-de-bolso/${encodeURIComponent(aamm)}`;
      return new Response(null, { status: 302, headers: { Location: pagina.pathname + pagina.search, "Cache-Control": "private, no-store" } });
    }
    const bytes = resolveManualDeBolsoPdfBytes(raw);
    if (!bytes) {
      console.error(`[retrospectiva] manual-de-bolso:${aamm}:pdf não é PDF (nem binário, nem base64)`);
      return htmlResponse(manual.renderManualUnavailable(), 500);
    }
    // Nos dois formatos `bytes` cobre o buffer inteiro (o do KV ou o de
    // `new Uint8Array(n)`): o cast só acerta o tipo do BodyInit.
    return new Response(bytes.buffer as ArrayBuffer, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="manual-de-bolso-${aamm}.pdf"`,
        "Cache-Control": "private, no-store",
      },
    });
  }
  // 404 só para chave AUSENTE; erro de leitura é 503 (tentar de novo).
  let value: string | null;
  try {
    value = await env.ARTICLES.get(manualDeBolsoKvKey(aamm, formato));
  } catch (e) {
    console.error(`[retrospectiva] falha lendo manual-de-bolso:${aamm} (${formato}): ${e instanceof Error ? e.message : e}`);
    return htmlResponse(manual.renderManualUnavailable(), 503);
  }
  if (!value) return htmlResponse(manual.renderManualNotFound(aamm), 404);
  // #15910: sem a chave `:pdf` (modo só com link) não há o que baixar, então o
  // link não é injetado. Erro de leitura da chave também não injeta (link quebrado
  // é pior que ausência); a página já serve o link do Drive.
  let temPdf = false;
  try {
    // #15975: só a EXISTÊNCIA da chave importa; `list` por prefixo não baixa o
    // valor (o `:pdf` tem vários MB). Nome exato, nunca prefixo de outra chave.
    const pdfKey = manualDeBolsoKvKey(aamm, "pdf");
    const listed = await env.ARTICLES.list({ prefix: pdfKey, limit: 1 });
    temPdf = listed.keys.some((k) => k.name === pdfKey);
  } catch (e) {
    console.error(`[retrospectiva] falha checando manual-de-bolso:${aamm}:pdf: ${e instanceof Error ? e.message : e}`);
  }
  if (!temPdf) return htmlResponse(value);
  const credencial: manual.ManualPdfCredencial =
    identity.via === "token" ? { via: "token", token: identity.token } : { via: "email", email: normalized };
  return htmlResponse(manual.injectManualPdfLink(value, aamm, credencial));
}

/**
 * Atualiza AI e Claude em Dia (#16298): mesmo gate de apoio, fail-closed, com a
 * allowlist do produto. Edição só vem do KV; sem trecho público.
 */
async function handleSemanal(request: Request, env: Env, produto: SemanalProduto): Promise<Response> {
  const url = new URL(request.url);
  const data = semanalDataDoPath(url.pathname);
  if (!data) return htmlResponse(semanal.renderSemanalNaoEncontrada(produto), 404);
  const identity = await resolveApoioIdentity(url, env);
  const { email } = identity;
  if (!email || url.searchParams.has("entrar")) {
    return htmlResponse(semanal.renderSemanalEntrada(produto, data, acceptsEmailParam(env), entradaDisponivel(env)));
  }
  if (await apoioEmailLimited(request, env, identity)) {
    return apoioLimitedResponse(`${RETROSPECTIVA_HOST}${url.pathname}`);
  }
  const { allowlistKey } = SEMANAIS[produto];
  let allowlist: string[] | null = null;
  try {
    allowlist = parseAllowlist(env.ALLOWLIST ? await env.ALLOWLIST.get(allowlistKey) : null);
  } catch (e) {
    console.error(`[retrospectiva] falha lendo ALLOWLIST/${allowlistKey}: ${e instanceof Error ? e.message : e}`);
  }
  if (allowlist === null) {
    // Fechado para todos, mas sem dizer a quem paga que o apoio não existe.
    console.error(`[retrospectiva] ALLOWLIST/${allowlistKey} ausente ou ilegível — gate fechado para todos`);
    return htmlResponse(semanal.renderSemanalIndisponivel(produto), 503);
  }
  if (decideApoioGate(email, allowlist).state !== "allowed") {
    return htmlResponse(semanal.renderSemanalPaywall(produto, data));
  }
  acceptedCredentials.add(request);
  let pagina: string | null;
  try {
    pagina = await env.ARTICLES.get(semanalKvKey(produto, data));
  } catch (e) {
    console.error(`[retrospectiva] falha lendo ${semanalKvKey(produto, data)}: ${e instanceof Error ? e.message : e}`);
    return htmlResponse(semanal.renderSemanalIndisponivel(produto), 503);
  }
  if (!pagina) {
    console.error(`[retrospectiva] ${semanalKvKey(produto, data)} não está no KV`);
    return htmlResponse(semanal.renderSemanalNaoEncontrada(produto), 404);
  }
  return new Response(pagina, {
    status: 200,
    headers: { ...HTML_HEADERS, "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" },
  });
}

export async function handleGet(request: Request, env: Env, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const url = new URL(request.url);
  // #12032: a raiz é o índice público das retrospectivas (era 400). Só a
  // raiz exata: `?email=`/`?entrar=` aqui não têm edição a que se referir, e
  // o índice não consulta gate nenhum.
  if (url.pathname === "/" || url.pathname === "") {
    return new Response(renderRetrospectivaIndexPage(), {
      status: 200,
      headers: { ...HTML_HEADERS, "Cache-Control": "public, max-age=3600" },
    });
  }
  // #14545: o Manual de Bolso mora neste host, com gate próprio (R$ 25+). Vem
  // ANTES do classificador das retrospectivas: um path malformado do guia
  // nunca cai no gate de outra coisa.
  if (isManualDeBolsoPath(url.pathname)) {
    const manualPath = classifyManualDeBolsoPath(url.pathname);
    if (!manualPath) return htmlResponse(manual.renderManualBadPath(), 400);
    return handleManualDeBolso(request, env, manualPath);
  }

  // #16298: idem para os semanais do apoio.
  const semanalProduto = semanalProdutoDoPath(url.pathname);
  if (semanalProduto) return handleSemanal(request, env, semanalProduto);

  const classified = classifyRetrospectivaPath(url.pathname);

  if (!classified) {
    // Nunca "chuta" um formato: servir a retrospectiva errada (ou o gate
    // errado) é pior que não servir.
    const canonical = RETROSPECTIVA_HOST;
    return htmlResponse(anual.renderMissingSlug(canonical), 400);
  }

  const canonical = `${RETROSPECTIVA_HOST}/${classified.slug}`;
  return classified.gate === "apoio-mantenedor"
    ? handleApoio(request, env, classified, canonical)
    : handleCadastro(request, env, classified, canonical, fetchImpl);
}

import { withPageUsage } from "../../../scripts/lib/shared/page-usage.ts";
import {
  hardenIdentityResponse,
  logRequestWithoutIdentity,
} from "../../../scripts/lib/shared/identity-request.ts";
import {
  cookieLooksBlocked,
  identityCookie,
  redirectToCleanUrl,
  urlWithCookieIdentity,
  withCookieBlockedNotice,
} from "../../../scripts/lib/shared/identity-cookie.ts";
import { parseCookieHeader } from "../../../scripts/lib/shared/session-cookie.ts";
import { withSecurityHeaders, withVaryCookie } from "../../../scripts/lib/shared/security-headers.ts"; // #16389
/** #16371: identidade do link (token ou e-mail), fora da URL. */
export const RETRO_ID_COOKIE = "__Host-diaria_retro_id";
const RETRO_ID_PARAMS = [APOIO_GATE_TOKEN_QUERY_PARAM, "email"] as const;
const RETRO_ID_TTL_SEC = 30 * 24 * 60 * 60;

/** Páginas com gate: host canônico, fora o índice, o sitemap, o robots e a
 *  confirmação do pedido de link. */
function isGatedPageRequest(request: Request, url: URL): boolean {
  return (
    (request.method === "GET" || request.method === "HEAD") &&
    url.host === new URL(RETROSPECTIVA_HOST).host &&
    !["/", "/sitemap.xml", "/robots.txt", ENTRADA_RECEBIDO_PATH].includes(url.pathname)
  );
}

async function isValidCredential(request: Request, url: URL, env: Env): Promise<boolean> {
  if (acceptedCredentials.has(request)) return true;
  if (!url.searchParams.has(APOIO_GATE_TOKEN_QUERY_PARAM)) return false;
  return (await resolveApoioIdentity(url, env)).via === "token";
}

export default withSecurityHeaders(withPageUsage("retrospectiva", {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    // #16371: no lugar do log de invocação, desligado no wrangler.toml.
    logRequestWithoutIdentity("retrospectiva_request", request);
    const url = new URL(request.url);
    if (!isGatedPageRequest(request, url)) {
      return hardenIdentityResponse(request, await routeRequest(request, env, ctx), [APOIO_GATE_TOKEN_QUERY_PARAM]);
    }
    // #16508: com o `?email=` desligado, link antigo dos gates de apoio perde o
    // parâmetro aqui; senão ele esconderia o cookie de quem já entrou.
    if (url.searchParams.has("email") && resolveEntradaAlvo(url.pathname) && !acceptsEmailParam(env)) {
      return redirectToCleanUrl(url, ["email"], null);
    }
    // Link com credencial → 303 para a URL limpa. O PDF fica na própria URL:
    // gerenciador de download sem o cookie perderia o arquivo.
    const hasCredential = !url.pathname.endsWith(".pdf") && RETRO_ID_PARAMS.some((key) => url.searchParams.has(key));
    // HEAD (scanner de link) não passa pelo gate e não grava cookie.
    if (hasCredential && request.method === "HEAD") return redirectToCleanUrl(url, RETRO_ID_PARAMS, null);
    // `?entrar=1` é o pedido de digitar outro e-mail: o cookie não se intromete.
    const identified = url.searchParams.has("entrar") ? null : urlWithCookieIdentity(request, RETRO_ID_COOKIE, RETRO_ID_PARAMS);
    const inner = identified ? new Request(identified, request) : request;
    const routed = await routeRequest(inner, env);
    // #16821: só grava depois de validar. Token vale se resolve no KV; e-mail,
    // se passou no gate. Credencial recusada responde na própria URL (sem GTM
    // nem cache) e não substitui o cookie que já havia.
    if (hasCredential && (await isValidCredential(request, url, env))) {
      // O cookie é um só para os dois gates: o e-mail do cadastro não pode
      // apagar o token de apoio, nem o contrário (#16508).
      const atual = parseCookieHeader(request.headers.get("Cookie"), RETRO_ID_COOKIE);
      const cookie = identityCookie(RETRO_ID_COOKIE, url, RETRO_ID_PARAMS, RETRO_ID_TTL_SEC, atual);
      return redirectToCleanUrl(url, RETRO_ID_PARAMS, cookie, { checkCookie: true });
    }
    let response = await hardenIdentityResponse(inner, routed, [APOIO_GATE_TOKEN_QUERY_PARAM]);
    if (!hasCredential && cookieLooksBlocked(request, RETRO_ID_COOKIE)) {
      response = await withCookieBlockedNotice(response);
    }
    if (!identified) return withVaryCookie(response);
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "private, no-store");
    return withVaryCookie(new Response(response.body, { status: response.status, headers }));
  },
}), { identityParams: ["t"] });

/**
 * #16508: `POST` de outro site não pede link em nome do visitante. Sem `Origin`
 * passa. `Origin: null` é também o que o nosso form manda quando a página saiu
 * com `Referrer-Policy: no-referrer` (link com token vencido, por exemplo): aí
 * quem decide é o `Sec-Fetch-Site`, que a política de referrer não altera.
 */
function isForeignOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get("Origin");
  if (origin === null || origin === url.origin) return false;
  return !(origin === "null" && request.headers.get("Sec-Fetch-Site") === "same-origin");
}

async function routeRequest(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);

  // Hosts legados: 301 pro path novo, preservando a query (UTM). Antes de
  // qualquer outra coisa — inclusive de `/robots.txt`, que no host antigo
  // deve apontar pro canônico.
  if (url.host === LEGACY_ANUAL_HOST || url.host === LEGACY_MENSAL_HOST) {
    const novo = legacyRedirectPath(url.host, url.pathname, url.search);
    return Response.redirect(`${RETROSPECTIVA_HOST}${novo ?? "/"}`, 301);
  }

  const redirect = resolveWorkersDevRedirect(request.url, new URL(RETROSPECTIVA_HOST).host, request.method);
  if (redirect.shouldRedirect) {
    return Response.redirect(redirect.location, redirect.status);
  }

  // #16373: pedido do link por e-mail nos gates de apoio. Responde igual mesmo
  // sem o envio configurado (#16508); o log acusa a falta.
  if (request.method === "POST") {
    const alvo = resolveEntradaAlvo(url.pathname);
    if (alvo) {
      if (isForeignOrigin(request, url)) {
        console.error("[retrospectiva] entrada: POST de outra origem, nada enviado");
        return respostaNeutra();
      }
      return handleEntradaPost(request, env, alvo, RETROSPECTIVA_HOST, ctx);
    }
  }

  if (request.method !== "GET") {
    return new Response(
      JSON.stringify({ error: "method not allowed", allowed: ["GET"] }),
      { status: 405, headers: { "Content-Type": "application/json" } },
    );
  }
  if (url.pathname === "/sitemap.xml") return sitemapResponse();
  if (url.pathname === "/robots.txt") return robotsResponse();
  if (url.pathname === ENTRADA_RECEBIDO_PATH) return paginaPedidoRecebido();
  return handleGet(request, env);
}

export { normalizeEmail };
