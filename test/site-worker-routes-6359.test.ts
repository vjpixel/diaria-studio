/**
 * test/site-worker-routes-6359.test.ts (#6359, pré-requisito duro do #467)
 *
 * `workers/site` é um Worker de static assets puro ([assets], sem `main` —
 * ver `workers/site/wrangler.toml`), então não há `fetch` handler pra
 * invocar em teste com uma Request sintética (mesmo idioma de
 * `test/curadoria-sitemap-robots.test.ts` pros Workers `cursos`/`livros`).
 * A cobertura aqui é sobre o CONTEÚDO COMMITTED de `public/` — o "smoke
 * test de rotas" que a issue pede é, na prática, garantir que cada rota que
 * o apex serve hoje (medição ao vivo 26/08/2026, comentário da issue) tem
 * um arquivo/regra correspondente aqui, pra nenhuma delas regredir em
 * silêncio antes do cutover de DNS (#467).
 *
 * Rotas cobertas (as 2 que a medição ao vivo confirmou como buraco real —
 * `/forms/*` saiu de escopo, não existe no apex hoje):
 *   - `/`            → public/index.html (título + description = tagline oficial)
 *   - `/subscribe`   → public/_redirects (302 pro perfil hospedado da Kit,
 *                      única superfície de cadastro PÚBLICA que a conta Kit
 *                      já expõe — ver comentário do próprio `_redirects`)
 *   - `/robots.txt` e `/sitemap.xml` — já serviam certo (#467); guard de
 *     regressão pedido explicitamente pela issue #6359 ("há teste? se não
 *     houver, considere adicionar um que trave as duas").
 *   - `/p/{slug}` de exemplo — já coberto por `test/gen-archive-pages.test.ts`
 *     (miolo puro) e `test/site-worker-html-handling-467.test.ts` (routing
 *     sem barra); aqui só confirma que o acervo committed tem ao menos 1
 *     página gerada com os metadados esperados, fechando o inventário de
 *     rotas desta issue num só arquivo.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSitemap } from "../scripts/lib/fetch-sitemap.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = resolve(ROOT, "workers", "site", "public");

/**
 * Parser mínimo do formato Netlify-like que o Cloudflare `_redirects`
 * documenta (`[source] [destination] [code?]`, comentário com `#`, 1 regra
 * por linha) — só o suficiente pra este teste, não um parser geral.
 * https://developers.cloudflare.com/workers/static-assets/redirects/
 */
function parseRedirectsFile(content: string): Array<{ source: string; destination: string; code: number }> {
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => {
      const parts = line.split(/\s+/);
      const [source, destination, codeRaw] = parts;
      return { source, destination, code: codeRaw ? Number(codeRaw) : 302 };
    });
}

describe("workers/site/public — / (#6359)", () => {
  const indexPath = resolve(PUBLIC_DIR, "index.html");

  it("index.html existe", () => {
    assert.ok(existsSync(indexPath), `${indexPath} ausente — apex ficaria 404 em / pós-cutover`);
  });

  // (#8067, 260916) O title/description bare pinado aqui era só a foto do
  // que o #6359 mediu ao vivo naquele dia, não uma decisão de SEO — GSC
  // mostrou 0% CTR na busca de marca (posição ~7) por não comunicar a
  // proposta de valor. Atualizado junto do mesmo texto publicado no painel
  // Beehiiv (diaria.beehiiv.com).
  it("declara <title> com a proposta de valor (atualizado pelo #8067)", () => {
    const html = readFileSync(indexPath, "utf8");
    assert.match(html, /<title>diar\.ia\.br — notícias de IA todo dia, em português<\/title>/);
  });

  it("meta description com a proposta de valor (atualizado pelo #8067)", () => {
    const html = readFileSync(indexPath, "utf8");
    assert.match(
      html,
      /<meta name="description" content="5 minutos diários pra se manter atualizado e usar melhor as IAs — resumo diário de IA, grátis, por e-mail\.">/,
    );
  });

  it("tem link pra /assinar (CTA de assinatura na home, #6427 — antes /subscribe)", () => {
    const html = readFileSync(indexPath, "utf8");
    assert.match(html, /href="\/assinar"/);
  });

  // (#8067, achado do review da PR #8175) og:title/og:description e
  // twitter:title/twitter:description são cópias MANUAIS do title/description
  // acima, não derivadas — nada travava as duas em sincronia até este teste.
  it("og:title/og:description e twitter:title/twitter:description acompanham o title/description (#8067)", () => {
    const html = readFileSync(indexPath, "utf8");
    assert.match(html, /<meta property="og:title" content="diar\.ia\.br — notícias de IA todo dia, em português">/);
    assert.match(
      html,
      /<meta property="og:description" content="5 minutos diários pra se manter atualizado e usar melhor as IAs — resumo diário de IA, grátis, por e-mail\.">/,
    );
    assert.match(html, /<meta name="twitter:title" content="diar\.ia\.br — notícias de IA todo dia, em português">/);
    assert.match(
      html,
      /<meta name="twitter:description" content="5 minutos diários pra se manter atualizado e usar melhor as IAs — resumo diário de IA, grátis, por e-mail\.">/,
    );
  });
});

describe("workers/site/public/_redirects — /subscribe (#6359)", () => {
  const redirectsPath = resolve(PUBLIC_DIR, "_redirects");

  it("_redirects existe", () => {
    assert.ok(existsSync(redirectsPath), `${redirectsPath} ausente — /subscribe ficaria 404 pós-cutover`);
  });

  it("redireciona /subscribe pra um destino https:// com status de redirect válido (300-399)", () => {
    const rules = parseRedirectsFile(readFileSync(redirectsPath, "utf8"));
    const rule = rules.find((r) => r.source === "/subscribe");
    assert.ok(rule, "nenhuma regra /subscribe em _redirects");
    assert.match(rule!.destination, /^https:\/\//, "destino deveria ser uma URL absoluta https://");
    assert.ok(
      rule!.code >= 300 && rule!.code < 400,
      `code ${rule!.code} não é um status de redirect (300-399)`,
    );
  });

  it("não redireciona pra um Worker/host nosso indisponível hoje — destino é o domínio da Kit (backend ativo, platform.config.json)", () => {
    const rules = parseRedirectsFile(readFileSync(redirectsPath, "utf8"));
    const rule = rules.find((r) => r.source === "/subscribe");
    assert.match(rule!.destination, /kit\.com/, "destino esperado é a conta Kit — backend ativo desde o switchover #6114");
  });

  /**
   * Achado do fleet review (PR #6363, correção pós-review, confiança ALTA
   * confirmada ao vivo pelo coordenador): `_redirects` é exact-match, sem
   * curinga — `/subscribe` (sem barra) e `/subscribe/` (com barra) são
   * paths DIFERENTES, e `html_handling = "drop-trailing-slash"` só
   * normaliza barra quando existe um ASSET por trás (não é o caso aqui).
   * Sem a regra dedicada abaixo, `/subscribe/` cai na resolução de asset,
   * não acha nada, e devolve 404 — regressão de uma URL que o apex (Beehiiv)
   * trata hoje (200 em `/subscribe`, 301 em `/subscribe/`). Foi justamente
   * a ausência desta variante no teste original que deixou o buraco
   * invisível na 1ª rodada de review.
   */
  it("também redireciona /subscribe/ (barra final) — html_handling NÃO cobre isto (não é asset)", () => {
    const rules = parseRedirectsFile(readFileSync(redirectsPath, "utf8"));
    const rule = rules.find((r) => r.source === "/subscribe/");
    assert.ok(
      rule,
      "nenhuma regra /subscribe/ (barra final) em _redirects — regrediria a URL que a Beehiiv trata hoje (301 pra /subscribe)",
    );
    assert.ok(
      rule!.code >= 300 && rule!.code < 400,
      `code ${rule!.code} não é um status de redirect (300-399)`,
    );
    // Destino pode ser o path relativo /subscribe (mesmo comportamento da
    // Beehiiv hoje) ou direto a URL da Kit — qualquer um dos dois fecha o
    // buraco; o que este teste trava é que a regra EXISTE e redireciona,
    // nunca que ela precisa apontar pro mesmo lugar exato da regra acima.
    assert.ok(
      rule!.destination === "/subscribe" || /^https:\/\//.test(rule!.destination),
      `destino inesperado: ${rule!.destination}`,
    );
  });
});

describe("workers/site/public — robots.txt + sitemap.xml (guard de regressão, #6359)", () => {
  const robotsPath = resolve(PUBLIC_DIR, "robots.txt");
  const sitemapPath = resolve(PUBLIC_DIR, "sitemap.xml");

  it("robots.txt existe, permite crawling geral e declara Sitemap: do próprio host", () => {
    assert.ok(existsSync(robotsPath), `${robotsPath} ausente`);
    const body = readFileSync(robotsPath, "utf8");
    assert.match(body, /User-agent: \*/);
    assert.match(body, /Allow: \//);
    assert.match(body, /Sitemap: https:\/\/diar\.ia\.br\/sitemap\.xml/);
  });

  /**
   * Páginas ESTÁTICAS conhecidas que legitimamente vivem no sitemap fora do
   * padrão `/p/{slug}` (edições) — allowlist pequena e explícita, não um
   * "aceita qualquer coisa" que esvaziaria a garantia que este teste existe
   * pra dar. Toda entrada fora de `/p/` PRECISA estar aqui por nome; o que
   * este teste continua travando é que TODA entrada — `/p/` ou estática —
   * é uma URL bem formada do host `diar.ia.br`, e que a esmagadora maioria
   * (o acervo de edições) segue no formato `/p/{slug}`.
   *
   * `/clarice` entrou no #8338 (página dedicada de cupom, otimizada pra
   * busca orgânica) — 1ª página estática do sitemap desde a criação deste
   * teste (#6359), que assumia até então que só `/p/` existia ali.
   */
  const KNOWN_STATIC_SITEMAP_PATHS = new Set([
    "https://diar.ia.br/clarice",
    // #10509: home + landings fora de /p/ passaram a entrar no sitemap.
    "https://diar.ia.br/",
    "https://diar.ia.br/produto/conteudo-autentico/b",
    "https://diar.ia.br/guia/agente-ia",
    "https://diar.ia.br/quiz/nivel-ia",
    "https://diar.ia.br/evento/delegueclaude",
    "https://diar.ia.br/produto/delegueclaude",
    "https://diar.ia.br/evento/agente-ia",
    // #13323: todos os vídeos horizontais.
    "https://diar.ia.br/videos",
  ]);
  /**
   * #8353 item 2: o índice paginado do acervo (`/archive`, `/archive/{n}`)
   * entra no sitemap com uma entrada POR PÁGINA — o nº de páginas cresce com
   * o acervo (a cada `ARCHIVE_INDEX_PAGE_SIZE` edições), então a allowlist
   * é um shape fixo em vez de N literais que precisariam ser editados aqui a
   * cada ~30 edições. Continua estrita: `/archive/foo` ou `/archive/2/3` não
   * casam e seguem reprovando.
   */
  const ARCHIVE_INDEX_LOC = /^https:\/\/diar\.ia\.br\/archive(\/[1-9][0-9]*)?$/;
  const isKnownStatic = (loc: string) => KNOWN_STATIC_SITEMAP_PATHS.has(loc) || ARCHIVE_INDEX_LOC.test(loc);

  it("sitemap.xml existe e é XML válido com ao menos 1 <loc> de /p/{slug}", () => {
    assert.ok(existsSync(sitemapPath), `${sitemapPath} ausente`);
    const xml = readFileSync(sitemapPath, "utf8");
    const entries = parseSitemap(xml);
    assert.ok(entries.length > 0, "sitemap.xml não tem nenhuma <url>");
    const pEntries = entries.filter((e) => !isKnownStatic(e.loc));
    assert.ok(pEntries.length > 0, "sitemap.xml não tem nenhuma entrada /p/{slug} (só estáticas?)");
    assert.ok(
      pEntries.every((e) => /^https:\/\/diar\.ia\.br\/p\/[^/]+$/.test(e.loc)),
      "toda entrada NÃO listada em KNOWN_STATIC_SITEMAP_PATHS deveria ser https://diar.ia.br/p/{slug}",
    );
    // Entrada estática desconhecida (não é /p/{slug} nem está na allowlist)
    // continua reprovando — o objetivo da allowlist é nomear exceções
    // conhecidas, nunca abrir a asserção pra qualquer formato.
    const unknownEntries = entries.filter(
      (e) => !/^https:\/\/diar\.ia\.br\/p\/[^/]+$/.test(e.loc) && !isKnownStatic(e.loc),
    );
    assert.deepEqual(
      unknownEntries.map((e) => e.loc),
      [],
      "entrada de sitemap fora do padrão /p/{slug} e fora de KNOWN_STATIC_SITEMAP_PATHS — adicione à allowlist explicitamente (ou é regressão real)",
    );
  });
});

describe("workers/site/public/p/{slug} — amostra do acervo (#6359)", () => {
  it("existe ao menos 1 página gerada com <html lang=\"pt-BR\"> e <link rel=\"canonical\">", () => {
    const pDir = resolve(PUBLIC_DIR, "p");
    assert.ok(existsSync(pDir), `${pDir} ausente`);
    const slugs = readdirSync(pDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    assert.ok(slugs.length > 0, "nenhum slug gerado em public/p/");
    const samplePath = resolve(pDir, slugs[0].name, "index.html");
    assert.ok(existsSync(samplePath), `${samplePath} ausente`);
    const html = readFileSync(samplePath, "utf8");
    assert.match(html, /<html lang="pt-BR"/);
    assert.match(html, /<link rel="canonical" href="https:\/\/diar\.ia\.br\/p\//);
  });
});
