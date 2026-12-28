/**
 * test/gen-archive-pages.test.ts (#467, regressão #633; #6184 Kit)
 *
 * Cobre o miolo puro (scripts/lib/site-archive-pages.ts) e o gerador
 * (scripts/gen-archive-pages.ts) com fixtures sintéticas — sem depender do
 * cache real de data/beehiiv-cache/posts/ (gitignored, indisponível em CI).
 *
 * Casos cobertos, ambos linkados no #467 como achados que este trabalho
 * resolve "de graça":
 *   - lang="pt-BR" injetado mesmo quando o HTML de origem não tem `lang`
 *     nenhum (#5101 item 1 — a versão SERVIDA pela Beehiiv injeta `en`,
 *     mas content.free.web cru não tem atributo algum).
 *   - meta description cai pra subtitle/preview_text quando
 *     meta_default_description vem null (#5101 item 2).
 *   - draft/slug placeholder ("new-post") nunca gera página.
 *
 * #6184 adiciona: `kitUnifiedPostToArchivePost` (adaptador puro
 * UnifiedCachedPost → ArchivePost) e `loadKitArchivePosts` (gating por
 * `read_backend`, filtro `public===true`, fixture de `data/kit-cache/broadcasts/`).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ArchivePost,
  isPublishedPost,
  selectPublishedPosts,
  derivePageTitle,
  deriveMetaDescription,
  archiveUrlForSlug,
  buildArchivePageHtml,
  buildSitemapXml,
  sitemapEntriesForPosts,
  kitUnifiedPostToArchivePost,
  dedupeStyleBlocksInPage,
  UnresolvedMergeTagError,
  LEGACY_SLUG_CORRECTIONS,
  applyLegacySlugCorrections,
  rewriteLegacyImageHost,
  rewriteLegacyPollWorkersDevImageHost,
  rewriteLegacyResourceLinks,
  normalizeHeadingHierarchy,
  deriveDek,
  buildArchiveNewsArticleJsonLd,
  publishDateToIso,
  buildArchiveNeighborNavHtml,
} from "../scripts/lib/site-archive-pages.ts";
import { addSlugRedirect } from "../scripts/publish-edition-site-page.ts";
import { generateArchivePages, loadPosts, loadKitArchivePosts } from "../scripts/gen-archive-pages.ts";
import type { UnifiedCachedPost } from "../scripts/lib/shared/edition-cache-reader.ts";
import { SITE_NAV_MARKER } from "../scripts/lib/shared/site-nav.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makePost(overrides: Partial<ArchivePost> = {}): ArchivePost {
  return {
    slug: "exemplo-de-edicao",
    title: "Exemplo de edição",
    subtitle: "Subtítulo da edição",
    preview_text: "Preview text da edição",
    meta_default_title: null,
    meta_default_description: null,
    status: "confirmed",
    web_url: "https://diar.ia.br/p/exemplo-de-edicao",
    publish_date: 1755993600, // 2025-08-24T00:00:00Z
    content: {
      free: {
        web: "<!DOCTYPE html><html><head><style>body{color:#000}</style></head><body><h1>Exemplo</h1></body></html>",
      },
    },
    ...overrides,
  };
}

describe("isPublishedPost / selectPublishedPosts", () => {
  it("aceita status confirmed com slug real", () => {
    assert.equal(isPublishedPost(makePost()), true);
  });

  it("rejeita draft", () => {
    assert.equal(isPublishedPost(makePost({ status: "draft" })), false);
  });

  it("rejeita o slug placeholder 'new-post' mesmo se confirmed", () => {
    assert.equal(isPublishedPost(makePost({ slug: "new-post" })), false);
  });

  it("ordena por publish_date desc", () => {
    const older = makePost({ slug: "mais-velho", publish_date: 1000 });
    const newer = makePost({ slug: "mais-novo", publish_date: 2000 });
    const draft = makePost({ slug: "rascunho", status: "draft" });
    const selected = selectPublishedPosts([older, draft, newer]);
    assert.deepEqual(
      selected.map((p) => p.slug),
      ["mais-novo", "mais-velho"],
    );
  });
});

describe("derivePageTitle / deriveMetaDescription (#5101 item 2, #6281)", () => {
  it("usa meta_default_title quando presente", () => {
    assert.equal(derivePageTitle(makePost({ meta_default_title: "Título SEO" })), "Título SEO");
  });

  it("cai pro title do post quando meta_default_title é null", () => {
    assert.equal(derivePageTitle(makePost()), "Exemplo de edição");
  });

  // #6281: meta_default_description NÃO tem mais prioridade sobre a
  // própria edição — medido ao vivo no cache real, ~42% dos posts têm esse
  // campo POPULADO com o MESMO bug (subtitle disfarçado, descreve só os
  // outros destaques). Só é usado quando `ownEditionDescription` não dá pra
  // montar (title vazio).
  it("ignora meta_default_description quando title (própria edição) está disponível — evita reproduzir o bug do #6281 nesse campo", () => {
    assert.equal(
      deriveMetaDescription(makePost({ meta_default_description: "Description SEO de outro destaque" })),
      "Exemplo de edição. Subtítulo da edição",
    );
  });

  it("cai pra meta_default_description só quando a própria edição não é derivável (title vazio)", () => {
    assert.equal(
      deriveMetaDescription(
        makePost({ title: "", subtitle: null, preview_text: null, meta_default_description: "Description SEO" }),
      ),
      "Description SEO",
    );
  });

  // #6281: subtitle/preview_text NUNCA descrevem a PRÓPRIA página sozinhos —
  // na diária, por construção editorial, são o teaser dos OUTROS destaques
  // (D2/D3) da mesma edição, não da página cujo <title> é o destaque D1
  // (post.title). A description agora começa pelo D1 (bate com <title>) e
  // só complementa com subtitle/preview_text.
  it("combina title (D1, bate com <title> da página) + subtitle (D2/D3), ignorando meta_default_description", () => {
    assert.equal(
      deriveMetaDescription(makePost()),
      "Exemplo de edição. Subtítulo da edição",
    );
  });

  it("cai pra title + preview_text quando só subtitle falta", () => {
    assert.equal(
      deriveMetaDescription(makePost({ subtitle: null })),
      "Exemplo de edição. Preview text da edição",
    );
  });

  it("cai só pro title quando subtitle e preview_text faltam — nunca description de outros destaques sem o próprio", () => {
    assert.equal(deriveMetaDescription(makePost({ subtitle: null, preview_text: null })), "Exemplo de edição");
  });

  it("nunca fica vazio — cai pro fallback genérico quando nem title sobra", () => {
    const desc = deriveMetaDescription(
      makePost({ subtitle: null, preview_text: null, title: "" }),
    );
    assert.ok(desc.length > 0);
  });

  it("trunca em ~155 chars sem cortar no meio de palavra, com reticências", () => {
    const post = makePost({
      title: "Título bem longo da edição que já ocupa boa parte do orçamento de caracteres disponível",
      subtitle:
        "E aqui vem um teaser dos outros destaques que também é bem comprido, o suficiente pra estourar o limite de 155 caracteres da meta description padrão de SEO",
    });
    const desc = deriveMetaDescription(post);
    assert.ok(desc.length <= 156, `esperado <=156 chars, veio ${desc.length}`);
    assert.ok(desc.endsWith("…"));
    assert.ok(!/\s…$/.test(desc), "não deve sobrar espaço colado nas reticências");
  });

  it("não trunca description curta — passa intacta", () => {
    assert.equal(deriveMetaDescription(makePost()), "Exemplo de edição. Subtítulo da edição");
  });
});

describe("buildArchivePageHtml", () => {
  it("reaplica a correção do contrato Anatel/Serpro ao regerar, e a página commitada já a traz (#17254)", () => {
    const slug = "cfm-normatiza-o-uso-da-ia-na-medicina";
    const web = "<!DOCTYPE html><html><head></head><body><h2>Anatel e Serpro: R$ 42,8 milhões para IA</h2></body></html>";
    const committed = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "..", "workers/site/public/p", slug, "index.html"),
      "utf8",
    );
    const tmp = mkdtempSync(join(tmpdir(), "gen-archive-17254-"));
    let loaded: ReturnType<typeof loadPosts>;
    try {
      writeFileSync(join(tmp, "post_a.json"), JSON.stringify(makePost({ slug, content: { free: { web } } })));
      loaded = loadPosts(tmp);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    for (const html of [buildArchivePageHtml(loaded[0]), committed]) {
      assert.match(html, /Anatel e Serpro: R\$ 4,28 milhões por ano para IA/);
      assert.doesNotMatch(html, /42,8 milhões/);
    }
  });

  // Regressão #7412: a correção só editou os arquivos gerados e a regeneração
  // em massa do #7588 trouxe as 135 capas duplicadas de volta do cache.
  it("remove o hero duplicado do HTML de origem (#7412)", () => {
    const id = "64dde96e-7aa0-4736-8805-17075f59987e";
    const img = `<img src="https://media.beehiiv.com/uploads/asset/file/${id}/cover.jpg">`;
    const web =
      `<!DOCTYPE html><html><head></head><body><div style='padding-bottom:2rem;'>${img}</div>` +
      `<div id='content-blocks'><h1>T</h1>${img}<p>texto</p></div></body></html>`;
    const html = buildArchivePageHtml(makePost({ content: { free: { web } } }));
    assert.equal(html.split(id).length - 1, 1);
    assert.doesNotMatch(html, /padding-bottom:2rem;'>/);
    assert.match(html, /<p>texto<\/p>/);
  });

  it("injeta lang=\"pt-BR\" quando o HTML de origem não tem lang nenhum", () => {
    const html = buildArchivePageHtml(makePost());
    assert.match(html, /<html lang="pt-BR">/);
  });

  it("substitui lang existente por pt-BR em vez de duplicar o atributo", () => {
    const post = makePost({
      content: {
        free: {
          web: '<!DOCTYPE html><html lang="en"><head></head><body>x</body></html>',
        },
      },
    });
    const html = buildArchivePageHtml(post);
    assert.match(html, /<html lang="pt-BR">/);
    assert.equal((html.match(/lang=/g) ?? []).length, 1);
  });

  it("injeta title, meta description (própria edição, #6281) e canonical no <head>", () => {
    const html = buildArchivePageHtml(makePost());
    assert.match(html, /<title>Exemplo de edição<\/title>/);
    assert.match(html, /<meta name="description" content="Exemplo de edição\. Subtítulo da edição">/);
    assert.match(html, /<link rel="canonical" href="https:\/\/diar\.ia\.br\/p\/exemplo-de-edicao">/);
  });

  it("injeta o <script type=\"application/ld+json\"> de NewsArticle no <head> (#8336)", () => {
    const html = buildArchivePageHtml(makePost());
    assert.match(html, /<script type="application\/ld\+json">\{"@context":"https:\/\/schema\.org","@type":"NewsArticle"/);
    assert.match(html, /"datePublished":"2025-08-24"/);
    assert.match(html, /"author":\{"@type":"Person","name":"Pixel"/);
    // o <script> vem DEPOIS do <link rel="canonical"> (ordem de headInject).
    const canonicalIdx = html.indexOf('<link rel="canonical"');
    const scriptIdx = html.indexOf('<script type="application/ld+json">');
    assert.ok(canonicalIdx >= 0 && scriptIdx > canonicalIdx);
  });

  it("omite o <script> de NewsArticle quando a data não resolve, sem quebrar o resto do <head> (#8336)", () => {
    const html = buildArchivePageHtml(makePost({ publish_date: null }));
    assert.doesNotMatch(html, /application\/ld\+json/);
    assert.match(html, /<link rel="canonical" href="https:\/\/diar\.ia\.br\/p\/exemplo-de-edicao">/);
  });

  // #6281: escaping deve acontecer EXATAMENTE 1x — content="..." usa &quot;
  // pra representar a aspa literal (correto por spec de HTML: navegador e
  // crawler decodificam de volta pra `"` ao ler o atributo); &amp;quot;
  // (dupla-escapada) seria o bug real, nunca visto no código atual — este
  // teste trava essa distinção pra não regredir.
  it("escapa HTML na description pra não quebrar o atributo (aspas/&), exatamente 1x — não double-escaping", () => {
    const post = makePost({ title: 'Preço "especial"', subtitle: "& imposto" });
    const html = buildArchivePageHtml(post);
    assert.match(html, /content="Preço &quot;especial&quot;\. &amp; imposto"/);
    assert.doesNotMatch(html, /&amp;quot;|&amp;amp;|&amp;#39;/);
  });

  it("escapa HTML no título — dado externo (API Beehiiv), sem isso vira XSS refletido em <title>", () => {
    const post = makePost({ meta_default_title: 'Preço "especial" & <script>alert(1)</script>' });
    const html = buildArchivePageHtml(post);
    assert.match(
      html,
      /<title>Preço &quot;especial&quot; &amp; &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/title>/,
    );
    assert.doesNotMatch(html, /<title>[^<]*<script>/);
  });

  it("lança se o post não é publicado (status !== confirmed)", () => {
    const post = makePost({ status: "draft" });
    assert.throws(() => buildArchivePageHtml(post));
  });

  it("lança nomeando o slug se o HTML de origem não tem tag <html>", () => {
    const post = makePost({
      content: { free: { web: "<body><h1>sem html/head nenhum</h1></body>" } },
    });
    assert.throws(() => buildArchivePageHtml(post), /exemplo-de-edicao/);
  });

  it("preserva o resto do documento sem tocar (body intacto)", () => {
    const html = buildArchivePageHtml(makePost());
    assert.match(html, /<h1>Exemplo<\/h1>/);
  });

  it("lança se o post não tem content.free.web", () => {
    const post = makePost({ content: { free: { web: null } } });
    assert.throws(() => buildArchivePageHtml(post));
  });

  it("dedupa <style> byte-idênticos repetidos dentro da mesma página (#7116)", () => {
    const post = makePost({
      content: {
        free: {
          web:
            "<!DOCTYPE html><html><head>" +
            "<style>.a{color:red}</style>" +
            "<style>.a{color:red}</style>" +
            "</head><body><style>.a{color:red}</style><h1>x</h1></body></html>",
        },
      },
    });
    const html = buildArchivePageHtml(post);
    assert.equal((html.match(/<style>\.a\{color:red\}<\/style>/g) ?? []).length, 1);
    // corpo intacto — a dedup não mexe em nada fora de <style>
    assert.match(html, /<h1>x<\/h1>/);
  });

  it("mantém <style> com corpo DIFERENTE, mesmo com atributos iguais (não é dedup por posição)", () => {
    const post = makePost({
      content: {
        free: {
          web:
            "<!DOCTYPE html><html><head>" +
            "<style>.a{color:red}</style>" +
            "<style>.b{color:blue}</style>" +
            "</head><body><h1>x</h1></body></html>",
        },
      },
    });
    const html = buildArchivePageHtml(post);
    assert.match(html, /<style>\.a\{color:red\}<\/style>/);
    assert.match(html, /<style>\.b\{color:blue\}<\/style>/);
  });
});

describe("dedupeStyleBlocksInPage (#7116, Tier 1)", () => {
  it("remove ocorrências repetidas byte-idênticas, mantendo a 1ª", () => {
    const html = "<a><style>x{color:red}</style><b><style>x{color:red}</style></b></a>";
    const out = dedupeStyleBlocksInPage(html);
    assert.equal((out.match(/<style>/g) ?? []).length, 1);
    assert.match(out, /<a><style>x\{color:red\}<\/style><b><\/b><\/a>/);
  });

  it("mantém blocos que diferem por qualquer byte (whitespace incluso)", () => {
    const html = "<style>x{color:red}</style><style>x{ color:red }</style>";
    const out = dedupeStyleBlocksInPage(html);
    assert.equal((out.match(/<style>/g) ?? []).length, 2);
  });

  it("distingue blocos com atributos diferentes na tag de abertura (tag inteira faz parte da chave)", () => {
    const html = "<style>x{color:red}</style><style type='text/css'>x{color:red}</style>";
    const out = dedupeStyleBlocksInPage(html);
    assert.equal((out.match(/<style/g) ?? []).length, 2);
  });

  it("no-op quando não há repetição", () => {
    const html = "<style>.a{}</style><body>y</body><style>.b{}</style>";
    assert.equal(dedupeStyleBlocksInPage(html), html);
  });

  it("não mexe em nada fora de <style>...</style>", () => {
    const html = '<div style="color:red">x</div><style>.a{}</style><style>.a{}</style>';
    const out = dedupeStyleBlocksInPage(html);
    assert.match(out, /<div style="color:red">x<\/div>/);
    assert.equal((out.match(/<style>/g) ?? []).length, 1);
  });

  // Teste de CARACTERIZAÇÃO sobre HTML REAL do acervo (não fixture
  // sintética) — congelado em test/fixtures/archive-pages/ a partir do
  // conteúdo pré-dedup de 3 páginas reais, ANTES desta PR aplicar o
  // transform às 255 páginas já publicadas (ver PR body). As 3 escolhidas
  // cobrem o espectro medido no #7116: 1 bloco/página (sem duplicata),
  // ~27 (perto da média medida de 26,7), e 62 (teto medido). Congelar num
  // arquivo — em vez de ler `workers/site/public/p/` ao vivo — mantém o
  // teste estável mesmo depois que essas páginas forem regeneradas do
  // cache (que já sairia deduplicado, sem duplicata pra exercitar aqui).
  // Trava que o ÚNICO delta do transform é a remoção de blocos <style>
  // byte-idênticos repetidos — nenhuma outra diferença no documento.
  describe("congelamento sobre páginas reais do acervo", () => {
    const REAL_PAGES = [
      { slug: "tem-22-a-25-anos-a-ia-ja-pode-afetar-seu-emprego", expectDup: false }, // 1 <style> só
      { slug: "claude-opus-3-se-aposenta-e-vira-blogueiro", expectDup: true }, // 27, perto da média medida
      { slug: "fim-do-colarinho-branco-microsoft-prev-automa-o-total-em-18-meses", expectDup: true }, // 62, teto medido
    ];

    for (const { slug, expectDup } of REAL_PAGES) {
      it(`slug="${slug}": único delta é a remoção de <style> duplicado`, () => {
        const path = resolve(ROOT, "test", "fixtures", "archive-pages", `${slug}.html`);
        const before = readFileSync(path, "utf8");
        const after = dedupeStyleBlocksInPage(before);

        const styleRe = /<style[^>]*>[\s\S]*?<\/style>/gi;
        const stylesBefore = before.match(styleRe) ?? [];
        const stylesAfter = after.match(styleRe) ?? [];

        // 1) o conteúdo NÃO-style é idêntico antes/depois (só os <style>
        // duplicados desaparecem — tudo mais, byte a byte, permanece).
        assert.equal(before.replace(styleRe, ""), after.replace(styleRe, ""));

        // 2) o conjunto de conteúdos ÚNICOS de <style> é preservado (nada
        // de conteúdo novo, nada de conteúdo perdido — só ocorrências
        // repetidas somem).
        assert.deepEqual(new Set(stylesAfter), new Set(stylesBefore));

        // 3) depois do dedup, cada bloco <style> aparece exatamente 1 vez.
        assert.equal(stylesAfter.length, new Set(stylesAfter).size);

        // 4) se a página já não tinha duplicata, o transform é literalmente
        // um no-op (cobre o caso "1 <style> só"); senão, precisa reduzir de
        // fato — a fixture foi escolhida sabendo qual dos dois é o caso.
        if (!expectDup) {
          assert.equal(stylesBefore.length, new Set(stylesBefore).size, "fixture não devia ter duplicata");
          assert.equal(after, before);
        } else {
          assert.ok(stylesBefore.length > new Set(stylesBefore).size, "fixture devia ter duplicata");
          assert.ok(stylesAfter.length < stylesBefore.length, "esperava reduzir contagem de <style>");
        }
      });
    }
  });
});

describe("archiveUrlForSlug", () => {
  it("monta a URL /p/{slug} no apex", () => {
    assert.equal(archiveUrlForSlug("minha-edicao"), "https://diar.ia.br/p/minha-edicao");
  });
});

describe("buildArchiveNewsArticleJsonLd (#8336 — dateline estruturado do acervo)", () => {
  it("emite NewsArticle com headline/description/url/datePublished/dateModified/author/publisher", () => {
    const post = makePost({ slug: "edicao-x", title: "Título da edição", publish_date: 1755993600 });
    const script = buildArchiveNewsArticleJsonLd(post);
    assert.ok(script, "esperava um <script> não-undefined");
    assert.match(script!, /^<script type="application\/ld\+json">.*<\/script>$/);
    const jsonText = script!.replace(/^<script type="application\/ld\+json">/, "").replace(/<\/script>$/, "");
    const node = JSON.parse(jsonText);
    assert.equal(node["@context"], "https://schema.org");
    assert.equal(node["@type"], "NewsArticle");
    assert.equal(node.headline, derivePageTitle(post));
    assert.equal(node.description, deriveMetaDescription(post));
    assert.equal(node.url, "https://diar.ia.br/p/edicao-x");
    assert.equal(node.mainEntityOfPage, "https://diar.ia.br/p/edicao-x");
    assert.equal(node.datePublished, "2025-08-24");
    assert.equal(node.dateModified, "2025-08-24");
    assert.deepEqual(node.author, { "@type": "Person", name: "Pixel", url: "https://www.linkedin.com/in/vjpixel/" });
    assert.deepEqual(node.publisher, { "@type": "Organization", name: "diar.ia.br", url: "https://diar.ia.br" });
    assert.equal(node.inLanguage, "pt-BR");
  });

  it("datePublished/dateModified batem com o MESMO resolvedor do <lastmod> do sitemap (publishDateToIso) — nunca divergem", () => {
    const post = makePost({ slug: "edicao-y", publish_date: 1755993600 });
    const script = buildArchiveNewsArticleJsonLd(post);
    const node = JSON.parse(script!.replace(/^<script[^>]*>/, "").replace(/<\/script>$/, ""));
    assert.equal(node.datePublished, publishDateToIso(post));
  });

  it("undefined quando a data não resolve (sem publish_date nem override) — buildArchivePageHtml nunca escreve datePublished inválido", () => {
    const post = makePost({ slug: "sem-data-nenhuma", publish_date: null });
    assert.equal(buildArchiveNewsArticleJsonLd(post), undefined);
  });

  it("</script>-safe: '<' dentro de headline/description vira \\u003c, nunca fecha o <script> cedo", () => {
    const post = makePost({ slug: "edicao-com-tag", title: "Título com </script><script>alert(1)</script>" });
    const script = buildArchiveNewsArticleJsonLd(post);
    // Exatamente 1 ocorrência literal de "</script>" — a tag de fechamento
    // real; qualquer "</script>" que viesse do TÍTULO precisa ter virado
    // "</script>" (sem "<" cru) antes de chegar aqui.
    assert.equal((script!.match(/<\/script>/g) ?? []).length, 1);
    assert.ok(script!.endsWith("</script>"));
    assert.match(script!, /\\u003c\/script>\\u003cscript>alert\(1\)\\u003c\/script>/);
  });

  it("#8336: displayed_date (precedência de editorialDate()) vence o publish_date cru quando presente", () => {
    // 2025-08-27 (displayed_date) vs 2025-09-04 (publish_date, data de
    // importação em lote) — mesma classe de correção que
    // beehiiv-publish-date-overrides.json já faz pras 6 edições mais
    // antigas, agora também via o campo displayed_date quando populado.
    const post = makePost({ slug: "edicao-importada-com-displayed-date", publish_date: 1725408000, displayed_date: 1756252800 });
    assert.equal(publishDateToIso(post), "2025-08-27");
    const node = JSON.parse(
      buildArchiveNewsArticleJsonLd(post)!.replace(/^<script[^>]*>/, "").replace(/<\/script>$/, ""),
    );
    assert.equal(node.datePublished, "2025-08-27");
  });
});

describe("buildSitemapXml / sitemapEntriesForPosts", () => {
  it("gera 1 <url> por post publicado, com lastmod derivado de publish_date", () => {
    const posts = [makePost({ slug: "a", publish_date: 1755993600 }), makePost({ slug: "b", status: "draft" })];
    const entries = sitemapEntriesForPosts(posts);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].loc, "https://diar.ia.br/p/a");
    assert.equal(entries[0].lastmod, "2025-08-24");

    const xml = buildSitemapXml(entries);
    assert.match(xml, /<loc>https:\/\/diar\.ia\.br\/p\/a<\/loc>/);
    assert.match(xml, /<lastmod>2025-08-24<\/lastmod>/);
    assert.doesNotMatch(xml, /\/p\/b</);
  });

  it("aceita publish_date em epoch MILISSEGUNDOS (branch > 1e12), não só segundos", () => {
    const posts = [makePost({ slug: "c", publish_date: 1755993600000 })]; // mesma data, em ms
    const entries = sitemapEntriesForPosts(posts);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].lastmod, "2025-08-24");
  });
});

// #8353 item 1 — nav prev/next.
describe("buildArchiveNeighborNavHtml", () => {
  it("sem prev nem next devolve string vazia (nunca <nav> vazio)", () => {
    assert.equal(buildArchiveNeighborNavHtml(undefined, undefined), "");
  });

  it("só prev — emite link rel=prev, nenhum rel=next", () => {
    const html = buildArchiveNeighborNavHtml({ slug: "mais-antiga", title: "Edição mais antiga" });
    assert.match(html, /class="archive-nav"/);
    assert.match(html, /rel="prev"/);
    assert.match(html, /href="https:\/\/diar\.ia\.br\/p\/mais-antiga"/);
    assert.match(html, />← Anterior: Edição mais antiga<\/a>/); // #9723 rótulo + #9743 seta de direção
    assert.doesNotMatch(html, /rel="next"/);
  });

  it("só next — emite link rel=next, nenhum rel=prev", () => {
    const html = buildArchiveNeighborNavHtml(undefined, { slug: "mais-nova", title: "Edição mais nova" });
    assert.match(html, /rel="next"/);
    assert.match(html, /href="https:\/\/diar\.ia\.br\/p\/mais-nova"/);
    assert.doesNotMatch(html, /rel="prev"/);
  });

  it("prev e next — escapa título (XSS/HTML injection do vizinho)", () => {
    const html = buildArchiveNeighborNavHtml(
      { slug: "a", title: '<script>alert(1)</script>' },
      { slug: "b", title: "Normal" },
    );
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /rel="prev"/);
    assert.match(html, /rel="next"/);
  });
});

describe("buildArchivePageHtml com opts.neighbors (#8353 item 1)", () => {
  it("sem opts (default) não injeta nenhum <nav> — comportamento byte-a-byte igual a antes da feature", () => {
    const html = buildArchivePageHtml(makePost());
    assert.doesNotMatch(html, /archive-nav/);
  });

  it("com neighbors.prev/next, injeta o nav no topo do <body> (#8497: ANTES do menu global, ver teste seguinte)", () => {
    const html = buildArchivePageHtml(makePost(), {
      neighbors: {
        prev: { slug: "anterior", title: "Edição anterior" },
        next: { slug: "seguinte", title: "Edição seguinte" },
      },
    });
    assert.match(html, /class="archive-nav"/);
    assert.match(html, /href="https:\/\/diar\.ia\.br\/p\/anterior"/);
    assert.match(html, /href="https:\/\/diar\.ia\.br\/p\/seguinte"/);
  });

  it("#8497: o menu global vai ANTES da nav prev/next, logo após <body ...>", () => {
    const html = buildArchivePageHtml(makePost(), {
      neighbors: {
        prev: { slug: "anterior", title: "Edição anterior" },
        next: { slug: "seguinte", title: "Edição seguinte" },
      },
    });
    assert.match(html, new RegExp(`<body[^>]*>[\\s\\S]*?${SITE_NAV_MARKER.replace(/"/g, '\\"')}`));
    const siteNavIndex = html.indexOf(SITE_NAV_MARKER);
    const archiveNavIndex = html.indexOf('class="archive-nav"');
    assert.ok(siteNavIndex >= 0 && archiveNavIndex >= 0, "faltou um dos dois <nav>");
    assert.ok(siteNavIndex < archiveNavIndex, "o menu global deveria vir ANTES da nav prev/next");
  });
});

describe("generateArchivePages (integração, tmpdir)", () => {
  it("escreve 1 index.html por post publicado + sitemap.xml, pulando drafts e posts sem HTML", () => {
    const tmp = mkdtempSync(join(tmpdir(), "archive-pages-test-"));
    try {
      const outDir = join(tmp, "p");
      const sitemapPath = join(tmp, "sitemap.xml");
      const posts = [
        makePost({ slug: "edicao-1" }),
        makePost({ slug: "edicao-2", publish_date: 999 }),
        makePost({ slug: "rascunho", status: "draft" }),
        makePost({ slug: "sem-html", content: { free: { web: null } } }),
      ];

      const result = generateArchivePages(posts, outDir, sitemapPath);

      assert.equal(result.written, 2);
      assert.equal(result.skipped.length, 1);
      assert.equal(result.skipped[0].slug, "sem-html");
      assert.equal(result.skipped[0].reason, "sem content.free.web");

      const dirs = readdirSync(outDir).sort();
      assert.deepEqual(dirs, ["edicao-1", "edicao-2"]);

      const html1 = readFileSync(join(outDir, "edicao-1", "index.html"), "utf8");
      assert.match(html1, /<html lang="pt-BR">/);

      const sitemap = readFileSync(sitemapPath, "utf8");
      assert.match(sitemap, /\/p\/edicao-1</);
      assert.match(sitemap, /\/p\/edicao-2</);
      assert.doesNotMatch(sitemap, /\/p\/rascunho</);
      assert.doesNotMatch(sitemap, /\/p\/sem-html</);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("#8353 item 1 — injeta nav prev/next em ordem cronológica, extremos sem o lado que falta", () => {
    const tmp = mkdtempSync(join(tmpdir(), "archive-pages-test-"));
    try {
      const outDir = join(tmp, "p");
      const sitemapPath = join(tmp, "sitemap.xml");
      // publish_date desc: mais-nova (3000) > meio (2000) > mais-antiga (1000).
      const posts = [
        makePost({ slug: "mais-nova", title: "Mais nova", publish_date: 3000 }),
        makePost({ slug: "meio", title: "Do meio", publish_date: 2000 }),
        makePost({ slug: "mais-antiga", title: "Mais antiga", publish_date: 1000 }),
      ];

      generateArchivePages(posts, outDir, sitemapPath);

      const htmlNova = readFileSync(join(outDir, "mais-nova", "index.html"), "utf8");
      const htmlMeio = readFileSync(join(outDir, "meio", "index.html"), "utf8");
      const htmlAntiga = readFileSync(join(outDir, "mais-antiga", "index.html"), "utf8");

      // A mais nova só tem PREV (não existe edição mais nova que ela ainda).
      assert.match(htmlNova, /rel="prev"/);
      assert.match(htmlNova, /href="https:\/\/diar\.ia\.br\/p\/meio"/);
      assert.doesNotMatch(htmlNova, /rel="next"/);

      // A do meio tem os dois — prev aponta pra mais antiga, next pra mais nova.
      assert.match(htmlMeio, /href="https:\/\/diar\.ia\.br\/p\/mais-antiga" rel="prev"/);
      assert.match(htmlMeio, /href="https:\/\/diar\.ia\.br\/p\/mais-nova" rel="next"/);

      // A mais antiga só tem NEXT (não existe edição mais antiga que ela).
      assert.match(htmlAntiga, /rel="next"/);
      assert.match(htmlAntiga, /href="https:\/\/diar\.ia\.br\/p\/meio"/);
      assert.doesNotMatch(htmlAntiga, /rel="prev"/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("#8353 item 1 — post sem content.free.web nunca vira vizinho de ninguém (não gera link morto)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "archive-pages-test-"));
    try {
      const outDir = join(tmp, "p");
      const sitemapPath = join(tmp, "sitemap.xml");
      const posts = [
        makePost({ slug: "nova", publish_date: 3000 }),
        makePost({ slug: "sem-html", publish_date: 2000, content: { free: { web: null } } }),
        makePost({ slug: "antiga", publish_date: 1000 }),
      ];

      generateArchivePages(posts, outDir, sitemapPath);

      const htmlNova = readFileSync(join(outDir, "nova", "index.html"), "utf8");
      const htmlAntiga = readFileSync(join(outDir, "antiga", "index.html"), "utf8");

      // "sem-html" nunca foi escrito — os dois vizinhos reais se apontam
      // direto, pulando o buraco no meio.
      assert.match(htmlNova, /href="https:\/\/diar\.ia\.br\/p\/antiga"/);
      assert.doesNotMatch(htmlNova, /sem-html/);
      assert.match(htmlAntiga, /href="https:\/\/diar\.ia\.br\/p\/nova"/);
      assert.doesNotMatch(htmlAntiga, /sem-html/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("é idempotente — rerodar remove órfãos de um slug que saiu do cache", () => {
    const tmp = mkdtempSync(join(tmpdir(), "archive-pages-test-"));
    try {
      const outDir = join(tmp, "p");
      const sitemapPath = join(tmp, "sitemap.xml");

      generateArchivePages([makePost({ slug: "vai-sumir" }), makePost({ slug: "fica" })], outDir, sitemapPath);
      assert.deepEqual(readdirSync(outDir).sort(), ["fica", "vai-sumir"]);

      // #7578: a poda passou a exigir `allowPrune` explícito. Este teste é o
      // caso LEGÍTIMO dela (o slug saiu mesmo da fonte, é despublicação real),
      // então opta por ela — o que a flag impede é a poda ACIDENTAL de páginas
      // publicadas por um backend que este gerador não lê (Kit, #7388).
      generateArchivePages([makePost({ slug: "fica" })], outDir, sitemapPath, { unknownPages: "prune" });
      assert.deepEqual(readdirSync(outDir).sort(), ["fica"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("slug duplicado: pula o 2º post em vez de sobrescrever o 1º silenciosamente", () => {
    const tmp = mkdtempSync(join(tmpdir(), "archive-pages-test-"));
    try {
      const outDir = join(tmp, "p");
      const sitemapPath = join(tmp, "sitemap.xml");
      const first = makePost({
        slug: "duplicado",
        publish_date: 2000,
        content: { free: { web: "<html><head></head><body><h1>primeiro</h1></body></html>" } },
      });
      const second = makePost({
        slug: "duplicado",
        publish_date: 1000,
        content: { free: { web: "<html><head></head><body><h1>segundo</h1></body></html>" } },
      });

      const result = generateArchivePages([first, second], outDir, sitemapPath);

      // written conta só 1 — a contagem reflete o que de fato existe em disco.
      assert.equal(result.written, 1);
      assert.equal(result.skipped.length, 1);
      assert.equal(result.skipped[0].slug, "duplicado");
      assert.match(result.skipped[0].reason, /slug duplicado/);

      const html = readFileSync(join(outDir, "duplicado", "index.html"), "utf8");
      assert.match(html, /primeiro/); // o 1º processado (mais recente) venceu, nunca sobrescrito

      const sitemap = readFileSync(sitemapPath, "utf8");
      // 1 <loc> só — nunca 2 <url> pro mesmo slug.
      assert.equal((sitemap.match(/<loc>/g) ?? []).length, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // #6256 — regressão: antes desta unidade, UM post com merge tag desconhecida
  // (não coberta pela whitelist de 2 sanitizes) abortava buildArchivePageHtml
  // pro lote INTEIRO — nenhum outro post saía, mesmo íntegro. Este teste prova
  // que um post "envenenado" NO MEIO do lote (não o 1º, não o último) não
  // impede os demais de serem gerados.
  it("post envenenado (merge tag desconhecida) NO MEIO do lote não derruba os demais", () => {
    const tmp = mkdtempSync(join(tmpdir(), "archive-pages-poisoned-"));
    try {
      const outDir = join(tmp, "p");
      const sitemapPath = join(tmp, "sitemap.xml");
      const posts = [
        makePost({ slug: "antes-1", publish_date: 4000 }),
        makePost({ slug: "antes-2", publish_date: 3000 }),
        makePost({
          slug: "envenenado",
          publish_date: 2000,
          content: {
            free: {
              web: '<!DOCTYPE html><html><head></head><body><p>Olá {{first_name}}</p></body></html>',
            },
          },
        }),
        makePost({ slug: "depois-1", publish_date: 1000 }),
        makePost({ slug: "depois-2", publish_date: 500 }),
      ];

      const result = generateArchivePages(posts, outDir, sitemapPath);

      // Os 4 posts íntegros saem normalmente — o envenenado não derruba o lote.
      assert.equal(result.written, 4);
      assert.deepEqual(readdirSync(outDir).sort(), ["antes-1", "antes-2", "depois-1", "depois-2"]);

      // O relatório nomeia o post E a tag — não é preciso re-rodar pra descobrir qual.
      assert.equal(result.unresolvedMergeTags.length, 1);
      assert.equal(result.unresolvedMergeTags[0].slug, "envenenado");
      assert.deepEqual(result.unresolvedMergeTags[0].tags, ["{{first_name}}"]);

      // skipped genérico também reflete o motivo, pro caller que só olha essa lista.
      const skip = result.skipped.find((s) => s.slug === "envenenado");
      assert.ok(skip, "post envenenado deve aparecer em skipped");
      assert.match(skip!.reason, /merge tag não resolvida.*first_name/);

      // Sitemap segue listando só o que ganhou página — sem o envenenado.
      const sitemap = readFileSync(sitemapPath, "utf8");
      assert.doesNotMatch(sitemap, /\/p\/envenenado</);
      assert.equal((sitemap.match(/<loc>/g) ?? []).length, 4);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("erro DIFERENTE de merge tag (ex: sem <html>) continua abortando o lote inteiro", () => {
    // Distinção deliberada do #6256: só merge tag desconhecida degrada por
    // post. Qualquer outra falha de buildArchivePageHtml é sinal estrutural
    // (mesma classe de decisão do JSON corrompido em loadPosts) e segue
    // abortando — não uniformizar os dois.
    const tmp = mkdtempSync(join(tmpdir(), "archive-pages-other-error-"));
    try {
      const outDir = join(tmp, "p");
      const sitemapPath = join(tmp, "sitemap.xml");
      const posts = [
        makePost({ slug: "ok-1" }),
        makePost({ slug: "sem-html-tag", content: { free: { web: "<body>sem html/head nenhum</body>" } } }),
      ];

      assert.throws(() => generateArchivePages(posts, outDir, sitemapPath), /não tem tag <html>/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("loadPosts (integração, tmpdir)", () => {
  it("carrega só arquivos post_*.json, ignorando outros arquivos no mesmo diretório", () => {
    const tmp = mkdtempSync(join(tmpdir(), "archive-pages-loadposts-"));
    try {
      writeFileSync(join(tmp, "post_1.json"), JSON.stringify(makePost({ slug: "a" })), "utf8");
      writeFileSync(join(tmp, "post_2.json"), JSON.stringify(makePost({ slug: "b" })), "utf8");
      writeFileSync(join(tmp, "README.md"), "não é um post", "utf8");
      writeFileSync(join(tmp, ".gitkeep"), "", "utf8");

      const posts = loadPosts(tmp);

      assert.equal(posts.length, 2);
      assert.deepEqual(
        posts.map((p) => p.slug).sort(),
        ["a", "b"],
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("post_*.json corrompido → erro nomeia o arquivo (achado do fleet review, #467)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "archive-pages-loadposts-corrupt-"));
    try {
      writeFileSync(join(tmp, "post_good.json"), JSON.stringify(makePost({ slug: "a" })), "utf8");
      writeFileSync(join(tmp, "post_bad.json"), "{ isto não é json válido", "utf8");

      assert.throws(() => loadPosts(tmp), /post_bad\.json tem JSON inválido/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// Hotfix da rodada overnight 260826 — achado no review consolidado (alta
// confiança, P1). O guard do #6210 rodava ANTES do sanitize do link de voto,
// então `{{email}}` — que é a merge tag PADRÃO desde o #4581, presente em 91
// dos 259 posts do cache real — fazia buildArchivePageHtml LANÇAR, quebrando
// o acervo público inteiro e o publish-edition-site-page (#6202).
describe("buildArchivePageHtml — link de voto com merge tag padrão (#6210 × #4581)", () => {
  const comVoto = (web: string) => makePost({ content: { free: { web } } });

  it("post com `email={{email}}` NÃO lança — é o caso padrão, não uma anomalia", () => {
    const html = buildArchivePageHtml(
      comVoto('<!DOCTYPE html><html><head></head><body><a href="https://x/v?email={{email}}&e=1">Vote</a></body></html>'),
    );
    assert.ok(html.includes("email=&e=1"), "merge tag do voto deve virar valor vazio");
    assert.ok(!/\{\{email\}\}/.test(html), "não pode sobrar merge tag crua na página publicada");
  });

  it("o guard continua pegando merge tag que o sanitize NÃO cobre", () => {
    // O ponto de inverter a ordem era destravar o caso tratado, não desligar
    // o guard: uma merge tag diferente segue rejeitada.
    assert.throws(
      () =>
        buildArchivePageHtml(
          comVoto('<!DOCTYPE html><html><head></head><body><p>Olá {{first_name}}</p></body></html>'),
        ),
      /merge tag não resolvida/,
    );
  });

  it("`{{email}}` FORA do link de voto continua rejeitado", () => {
    // O sanitize é cirúrgico (`email={{email}}`), não um replace global de
    // `{{email}}` — então a mesma tag solta no corpo segue sendo erro.
    assert.throws(
      () => buildArchivePageHtml(comVoto('<!DOCTYPE html><html><head></head><body><p>seu e-mail: {{email}}</p></body></html>')),
      /merge tag não resolvida/,
    );
  });
});

// Decisão do editor #6210 (26/08/2026): o link de voto real (com edition+
// choice) não pode só zerar `email=` — o endpoint /vote exige identidade e
// o link ficaria quebrado. Precisa apontar pro fluxo /jogar (anônimo).
describe("buildArchivePageHtml — link de voto real vira /jogar (#6210, decisão do editor)", () => {
  const comVoto = (web: string) => makePost({ content: { free: { web } } });

  it("email={{email}}&edition=X&choice=A vira /jogar?edition=X, mesmo domínio", () => {
    const html = buildArchivePageHtml(
      comVoto(
        '<!DOCTYPE html><html><head></head><body>' +
          '<a href="https://poll.diaria.workers.dev/vote?email={{email}}&edition=260812&choice=A&utm_source=diar.ia.br">A</a>' +
          '<a href="https://poll.diaria.workers.dev/vote?email={{email}}&edition=260812&choice=B&utm_source=diar.ia.br">B</a>' +
          '</body></html>',
      ),
    );
    assert.ok(
      html.includes('href="https://poll.diaria.workers.dev/jogar?edition=260812"'),
      "link de voto deve virar /jogar?edition=... no mesmo domínio",
    );
    assert.ok(!/\/vote\?/.test(html), "não pode sobrar link pro /vote quebrado");
    assert.ok(!/\{\{email\}\}/.test(html));
    // As duas escolhas (A e B) da mesma edição colapsam pro MESMO link —
    // /jogar apresenta as duas imagens e captura o clique, não recebe
    // a escolha por query.
    const jogarLinks = html.match(/href="https:\/\/poll\.diaria\.workers\.dev\/jogar\?edition=260812"/g);
    assert.strictEqual(jogarLinks?.length, 2);
  });

  it("preserva o domínio original (eia.diar.ia.br vs poll.diaria.workers.dev vs legado)", () => {
    const html = buildArchivePageHtml(
      comVoto(
        '<!DOCTYPE html><html><head></head><body>' +
          '<a href="https://eia.diar.ia.br/vote?email={{email}}&edition=260515&choice=A&utm_source=x">A</a>' +
          '<a href="https://diar-ia-poll.diaria.workers.dev/vote?email={{email}}&edition=260515&choice=B&sig=&utm_source=x">B</a>' +
          '</body></html>',
      ),
    );
    assert.ok(html.includes('href="https://eia.diar.ia.br/jogar?edition=260515"'));
    assert.ok(html.includes('href="https://diar-ia-poll.diaria.workers.dev/jogar?edition=260515"'));
  });

  it("formato path-based /vote/{edition}/{A|B}?email={{email}} (buildVoteUrl atual, #5675) também vira /jogar", () => {
    // newsletter-render-html.ts (buildVoteUrl) gera este shape, não o
    // query-string legado — é o link que newsletter-final.html carrega
    // quando o #6202 publica uma edição nova como página pública.
    const html = buildArchivePageHtml(
      comVoto(
        '<!DOCTYPE html><html><head></head><body>' +
          '<a href="https://eia.diar.ia.br/vote/260827/A?email={{email}}">A</a>' +
          '<a href="https://eia.diar.ia.br/vote/260827/B?email={{email}}">B</a>' +
          '</body></html>',
      ),
    );
    assert.ok(html.includes('href="https://eia.diar.ia.br/jogar?edition=260827"'));
    assert.ok(!/\/vote\//.test(html), "não pode sobrar link pro /vote/ path-based quebrado");
    assert.ok(!/\{\{email\}\}/.test(html));
  });

  // Achado do fleet review desta PR: no cache real, o shape path-based
  // SEMPRE tem UTM de newsletter grudado depois de {{email}} — sem
  // consumir isso, o UTM sobrevivia colado no /jogar resultante, e um
  // clique da página WEB (sem contexto de e-mail) saía mentindo
  // utm_medium=newsletter. Trava o comportamento correto (descartar,
  // igual ao shape legado) contra o shape REAL, não um fixture idealizado.
  it("descarta o UTM de newsletter grudado no shape path-based (achado do fleet review — vazamento real no cache)", () => {
    const html = buildArchivePageHtml(
      comVoto(
        '<!DOCTYPE html><html><head></head><body>' +
          '<a href="https://eia.diar.ia.br/vote/260826/A?email={{email}}&utm_source=diar.ia.br&utm_medium=newsletter&utm_campaign=empresas-recontratam-quem-demitiu-por-ia">A</a>' +
          '<a href="https://eia.diar.ia.br/vote/260826/B?email={{email}}&utm_source=diar.ia.br&utm_medium=newsletter&utm_campaign=empresas-recontratam-quem-demitiu-por-ia">B</a>' +
          '</body></html>',
      ),
    );
    assert.ok(
      html.includes('href="https://eia.diar.ia.br/jogar?edition=260826"'),
      "link deve virar /jogar?edition=X limpo, sem UTM de newsletter grudado",
    );
    assert.ok(!/utm_medium=newsletter/.test(html), "clique da página WEB não pode sair atribuído a newsletter");
    assert.ok(!/\/vote\//.test(html));
    assert.ok(!/\{\{email\}\}/.test(html));
  });

  // O shape legado (query-string) já descartava trailing content por
  // construção — este teste só documenta que os DOIS shapes agora se
  // comportam igual (achado do fleet review: antes eram assimétricos).
  it("shape legado também descarta o mesmo jeito — os dois shapes agora são simétricos", () => {
    const html = buildArchivePageHtml(
      comVoto(
        '<!DOCTYPE html><html><head></head><body>' +
          '<a href="https://poll.diaria.workers.dev/vote?email={{email}}&edition=260511&choice=A&sig=&utm_source=diar.ia.br&utm_medium=newsletter&utm_campaign=x">A</a>' +
          '</body></html>',
      ),
    );
    assert.ok(html.includes('href="https://poll.diaria.workers.dev/jogar?edition=260511"'));
    assert.ok(!/utm_medium=newsletter/.test(html));
  });
});

// Achado do fleet review desta PR: sem este guard, um shape de link de
// voto que os 2 padrões reconhecidos NÃO cobrem (ordem de query diferente,
// choice fora de A/B, etc.) caía em silêncio no fallback genérico — que
// zera email= e reproduz o bug ORIGINAL do #6210 (link /vote sem
// identidade, quebrado) sem nenhum sinal de erro.
describe("buildArchivePageHtml — guard contra shape de /vote não reconhecido (#6210, achado do fleet review)", () => {
  const comVoto = (web: string) => makePost({ content: { free: { web } } });

  it("choice fora de A/B (shape não reconhecido) lança em vez de degradar pro fallback silencioso", () => {
    assert.throws(
      () =>
        buildArchivePageHtml(
          comVoto(
            '<!DOCTYPE html><html><head></head><body>' +
              '<a href="https://poll.diaria.workers.dev/vote?email={{email}}&edition=260812&choice=C">C</a>' +
              '</body></html>',
          ),
        ),
      /merge tag não resolvida/,
    );
  });

  it("ordem de query invertida (edition antes de email) lança em vez de degradar pro fallback silencioso", () => {
    assert.throws(
      () =>
        buildArchivePageHtml(
          comVoto(
            '<!DOCTYPE html><html><head></head><body>' +
              '<a href="https://poll.diaria.workers.dev/vote?edition=260812&email={{email}}&choice=A">A</a>' +
              '</body></html>',
          ),
        ),
      /merge tag não resolvida/,
    );
  });
});

// #6256 — a whitelist de sanitizes SÓ trata {{email}}/{{email_address_id}};
// qualquer OUTRA merge tag desconhecida precisa lançar um tipo DISTINGUÍVEL
// (não só um Error genérico) pra generateArchivePages poder degradar por
// post em vez de abortar o lote inteiro.
describe("verifyNoUnresolvedMergeTags — tipo do erro (#6256)", () => {
  it("lança UnresolvedMergeTagError (não Error genérico) com slug + tags únicas", () => {
    const post = makePost({
      content: {
        free: {
          web: '<!DOCTYPE html><html><head></head><body><p>Olá {{first_name}}, {{first_name}} de novo, e {{last_name}}</p></body></html>',
        },
      },
    });
    assert.throws(() => buildArchivePageHtml(post), (err: unknown) => {
      assert.ok(err instanceof UnresolvedMergeTagError, "deve ser UnresolvedMergeTagError");
      assert.equal((err as UnresolvedMergeTagError).slug, "exemplo-de-edicao");
      // {{first_name}} repetido, {{last_name}} 1x — tags deduplicadas.
      assert.deepEqual((err as UnresolvedMergeTagError).tags, ["{{first_name}}", "{{last_name}}"]);
      return true;
    });
  });
});

describe("buildArchivePageHtml — {{email_address_id}}, o identificador DOMINANTE", () => {
  const comTag = (web: string) => makePost({ content: { free: { web } } });

  it("some da página — mesma classe de vazamento do #6210", () => {
    // Medido no cache real: 421 ocorrências de {{email_address_id}} contra 186
    // de {{email}}. Aparece embutido em URL de rastreio
    // (`..._SUBSCRIBER_ID_{{email_address_id}}`), não em `chave={{tag}}`.
    const html = buildArchivePageHtml(
      comTag('<!DOCTYPE html><html><head></head><body><a href="https://x/l/abc_SUBSCRIBER_ID_{{email_address_id}}">l</a></body></html>'),
    );
    assert.ok(!/\{\{email_address_id\}\}/.test(html));
    assert.ok(html.includes("abc_SUBSCRIBER_ID_"), "o resto da URL permanece");
  });

  it("as duas tags juntas no mesmo post — o caso real", () => {
    const html = buildArchivePageHtml(
      comTag('<!DOCTYPE html><html><head></head><body><a href="https://x/v?email={{email}}">v</a><a href="https://x/l/z_SUBSCRIBER_ID_{{email_address_id}}">l</a></body></html>'),
    );
    assert.ok(!/\{\{[a-z_]+\}\}/i.test(html), "nenhuma merge tag pode sobrar");
  });
});

function makeUnifiedKitPost(overrides: Partial<UnifiedCachedPost> = {}): UnifiedCachedPost {
  return {
    origin: "kit",
    slug: "edicao-kit",
    title: "Assunto Kit",
    preview_text: "D2 do envio | D3 do envio",
    subject: "Assunto Kit",
    web_url: "https://diar.ia.br/kit/edicao-kit",
    publish_date: 1_700_000_000,
    status: "confirmed",
    content: { free: { web: "<!DOCTYPE html><html><head></head><body><h1>Kit</h1></body></html>" } },
    public: true,
    ...overrides,
  };
}

describe("kitUnifiedPostToArchivePost (#6184 — adaptador Kit → ArchivePost)", () => {
  it("mapeia os campos comuns 1:1", () => {
    const got = kitUnifiedPostToArchivePost(makeUnifiedKitPost());
    assert.deepEqual(got, {
      slug: "edicao-kit",
      title: "Assunto Kit",
      subtitle: null,
      preview_text: "D2 do envio | D3 do envio",
      meta_default_title: null,
      meta_default_description: null,
      status: "confirmed",
      web_url: "https://diar.ia.br/kit/edicao-kit",
      displayed_date: null,
      publish_date: 1_700_000_000,
      thumbnail_url: null,
      content: { free: { web: "<!DOCTYPE html><html><head></head><body><h1>Kit</h1></body></html>" } },
    });
  });

  it("#17071: D2|D3 (preview_text) chega à linha fina e à description; description interna não vaza", () => {
    const got = kitUnifiedPostToArchivePost(makeUnifiedKitPost({ subtitle: "marcador-interno:ciclo" }))!;
    assert.equal(deriveDek(got), "D2 do envio | D3 do envio");
    assert.equal(deriveMetaDescription(got), "Assunto Kit. D2 do envio | D3 do envio");
    assert.ok(!buildArchivePageHtml(got).includes("marcador-interno"));
  });

  it("devolve null quando não há slug resolvível — mesmo critério de um post Beehiiv sem slug", () => {
    assert.equal(kitUnifiedPostToArchivePost(makeUnifiedKitPost({ slug: undefined })), null);
  });

  it("title ausente cai pro slug (nunca undefined — buildArchivePageHtml precisa de string)", () => {
    const got = kitUnifiedPostToArchivePost(makeUnifiedKitPost({ title: undefined }));
    assert.equal(got?.title, "edicao-kit");
  });

  it("o resultado é gerável por buildArchivePageHtml (integração fina com o resto do pipeline)", () => {
    const archivePost = kitUnifiedPostToArchivePost(makeUnifiedKitPost())!;
    assert.equal(isPublishedPost(archivePost), true);
    const html = buildArchivePageHtml(archivePost);
    assert.match(html, /<html lang="pt-BR">/);
    assert.match(html, /<title>Assunto Kit<\/title>/);
  });
});

describe("loadKitArchivePosts (#6184 — gating por read_backend + filtro public)", () => {
  function writeConfig(tmp: string, readBackend: string | undefined): string {
    const configPath = join(tmp, "platform.config.json");
    const body =
      readBackend === undefined
        ? {}
        : { publishing: { newsletter: { read_backend: readBackend } } };
    writeFileSync(configPath, JSON.stringify(body), "utf8");
    return configPath;
  }

  function writeKitBroadcast(dir: string, filename: string, overrides: Record<string, unknown> = {}): void {
    writeFileSync(
      join(dir, filename),
      JSON.stringify({
        id: 1,
        subject: "Edição Kit real",
        send_at: null,
        status: "completed",
        public: true,
        published_at: "2026-08-20T09:00:00Z",
        created_at: "2026-08-20T08:00:00Z",
        preview_text: null,
        description: "Prévia",
        thumbnail_alt: null,
        thumbnail_url: null,
        publication_id: 1,
        public_url: "https://diar.ia.br/kit/edicao-real",
        content: "<!DOCTYPE html><html><head></head><body><h1>Real</h1></body></html>",
        ...overrides,
      }),
      "utf8",
    );
  }

  it("read_backend ausente = default kit (#11225): lê o cache Kit", () => {
    const tmp = mkdtempSync(join(tmpdir(), "gen-archive-kit-gate-"));
    try {
      const kitDir = join(tmp, "kit-cache");
      mkdirSync(kitDir, { recursive: true });
      writeKitBroadcast(kitDir, "b1.json");
      const configPath = writeConfig(tmp, undefined);
      assert.equal(loadKitArchivePosts({ kitBroadcastsDir: kitDir, configPath }).length, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("read_backend=beehiiv explícito também devolve []", () => {
    const tmp = mkdtempSync(join(tmpdir(), "gen-archive-kit-gate-"));
    try {
      const kitDir = join(tmp, "kit-cache");
      mkdirSync(kitDir, { recursive: true });
      writeKitBroadcast(kitDir, "b1.json");
      const configPath = writeConfig(tmp, "beehiiv");
      assert.deepEqual(loadKitArchivePosts({ kitBroadcastsDir: kitDir, configPath }), []);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("read_backend=kit: inclui broadcast public:true, exclui public:false (probe/piloto/test-send)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "gen-archive-kit-gate-"));
    try {
      const kitDir = join(tmp, "kit-cache");
      mkdirSync(kitDir, { recursive: true });
      writeKitBroadcast(kitDir, "b1.json", { public: true, public_url: "https://diar.ia.br/kit/real" });
      writeKitBroadcast(kitDir, "b2.json", { public: false, public_url: "https://diar.ia.br/kit/probe" });
      const configPath = writeConfig(tmp, "kit");

      const posts = loadKitArchivePosts({ kitBroadcastsDir: kitDir, configPath });

      assert.equal(posts.length, 1);
      assert.equal(posts[0].slug, "real");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("read_backend=kit sem diretório de cache (nenhum kit-sync.ts rodou ainda) devolve [] sem lançar", () => {
    const tmp = mkdtempSync(join(tmpdir(), "gen-archive-kit-gate-"));
    try {
      const configPath = writeConfig(tmp, "kit");
      assert.deepEqual(
        loadKitArchivePosts({ kitBroadcastsDir: join(tmp, "nao-existe"), configPath }),
        [],
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// #7280 — 21 slugs históricos com acento corrompido (dois padrões:
// decomposição NFD sobrando hífen, e descarte do caractere acentuado).
// Regressão #633: sem isto, um re-sync do cache Beehiiv (que sobrescreve
// data/beehiiv-cache/posts/*.json inteiro) reintroduziria as páginas
// quebradas em silêncio — a correção precisa viver em CÓDIGO, não editada
// no JSON cacheado.
describe("LEGACY_SLUG_CORRECTIONS / applyLegacySlugCorrections (#7280)", () => {
  it("tem exatamente as 21 entradas medidas na issue, nenhuma repetida", () => {
    const keys = Object.keys(LEGACY_SLUG_CORRECTIONS);
    assert.equal(keys.length, 21);
    assert.equal(new Set(keys).size, 21, "chaves (slugs antigos) devem ser únicas");
  });

  it("todo slug corrigido difere do original — nenhuma entrada é no-op", () => {
    for (const [oldSlug, newSlug] of Object.entries(LEGACY_SLUG_CORRECTIONS)) {
      assert.notEqual(oldSlug, newSlug, `entrada no-op: ${oldSlug}`);
    }
  });

  it("nenhum slug corrigido colide com outro — cada valor é único", () => {
    const values = Object.values(LEGACY_SLUG_CORRECTIONS);
    assert.equal(new Set(values).size, values.length, "valores (slugs novos) devem ser únicos entre si");
  });

  it("todo slug corrigido tem shape válido — só [a-z0-9-], sem hífen duplo/pendente (a própria corrupção que está sendo corrigida)", () => {
    for (const newSlug of Object.values(LEGACY_SLUG_CORRECTIONS)) {
      assert.match(newSlug, /^[a-z0-9]+(-[a-z0-9]+)*$/, `shape inválido: ${newSlug}`);
    }
  });

  it("aplica a correção quando o slug do post está no mapa", () => {
    const post = makePost({ slug: "openai-lanc-a-sora-2" });
    const [corrected] = applyLegacySlugCorrections([post]);
    assert.equal(corrected.slug, "openai-lanca-sora-2");
  });

  it("não mexe em post cujo slug não está no mapa", () => {
    const post = makePost({ slug: "edicao-normal-sem-corrupcao" });
    const [result] = applyLegacySlugCorrections([post]);
    assert.equal(result.slug, "edicao-normal-sem-corrupcao");
    assert.strictEqual(result, post, "post não-afetado deve ser a MESMA referência (pure, sem alocação desnecessária)");
  });

  it("é pura — não muta o array/objeto de entrada", () => {
    const original = makePost({ slug: "claude-code-afunda-ac-o-es-da-ibm" });
    const posts = [original];
    applyLegacySlugCorrections(posts);
    assert.equal(posts[0].slug, "claude-code-afunda-ac-o-es-da-ibm", "input original não deve mudar");
    assert.equal(original.slug, "claude-code-afunda-ac-o-es-da-ibm");
  });

  it("o resto do post (title, content, etc.) passa intacto — só slug muda", () => {
    const post = makePost({ slug: "openai-lanc-a-sora-2", title: "OpenAI lança Sora 2" });
    const [corrected] = applyLegacySlugCorrections([post]);
    assert.equal(corrected.title, "OpenAI lança Sora 2");
    assert.deepEqual(corrected.content, post.content);
  });

  it("integração: generateArchivePages escreve a página no slug CORRIGIDO, não no antigo", () => {
    const tmp = mkdtempSync(join(tmpdir(), "archive-pages-legacy-slug-"));
    try {
      const outDir = join(tmp, "p");
      const sitemapPath = join(tmp, "sitemap.xml");
      const posts = applyLegacySlugCorrections([
        makePost({ slug: "openai-lanc-a-sora-2", title: "OpenAI lança Sora 2" }),
      ]);

      const result = generateArchivePages(posts, outDir, sitemapPath);

      assert.equal(result.written, 1);
      const dirs = readdirSync(outDir);
      assert.deepEqual(dirs, ["openai-lanca-sora-2"]);

      const html = readFileSync(join(outDir, "openai-lanca-sora-2", "index.html"), "utf8");
      assert.match(html, /<link rel="canonical" href="https:\/\/diar\.ia\.br\/p\/openai-lanca-sora-2">/);

      const sitemap = readFileSync(sitemapPath, "utf8");
      assert.match(sitemap, /\/p\/openai-lanca-sora-2</);
      assert.doesNotMatch(sitemap, /\/p\/openai-lanc-a-sora-2</);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // Sincronia entre o mapa de correção (o que este código gera) e
  // `_redirects` (o que o Worker redireciona pra quem bate no link antigo):
  // URL antiga sem redirect quebra link compartilhado, e redirect pra um slug
  // sem página é redirect morto. #16262: o arquivo também recebe as regras da
  // republicação de edição (#10206, `addSlugRedirect`), então a checagem não é
  // mais de igualdade com o mapa.
  const siteDir = resolve(ROOT, "workers", "site", "public");
  const readRedirects = () => readFileSync(join(siteDir, "_redirects"), "utf8");
  const pageExists = (slug: string) => existsSync(join(siteDir, "p", slug, "index.html"));

  /** Problemas das regras `/p/` de um `_redirects` (vazio = ok). */
  function redirectProblems(content: string): string[] {
    const rules = content
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => l.split(/\s+/));
    const problems: string[] = [];
    const origins = new Set<string>();
    for (const [from] of rules) {
      if (origins.has(from)) problems.push(`origem duplicada: ${from}`);
      origins.add(from);
    }
    for (const [oldSlug, newSlug] of Object.entries(LEGACY_SLUG_CORRECTIONS)) {
      const found = rules.some(([f, t, st]) => f === `/p/${oldSlug}` && t === `/p/${newSlug}` && st === "301");
      if (!found) problems.push(`falta o redirect legado: /p/${oldSlug} /p/${newSlug} 301`);
    }
    for (const [from, to, status] of rules.filter(([f]) => f.startsWith("/p/"))) {
      const slug = to?.match(/^\/p\/([a-z0-9-]+)$/)?.[1];
      if (status !== "301" || !slug) problems.push(`regra fora do formato /p/a /p/b 301: ${from} ${to} ${status}`);
      else if (origins.has(to)) problems.push(`cadeia de 301: ${from} ${to}`);
      else if (!pageExists(slug)) problems.push(`redirect morto, página inexistente: ${from} ${to}`);
    }
    return problems;
  }

  it("workers/site/public/_redirects: toda entrada do mapa presente, e toda regra /p/ leva a página existente, sem cadeia", () => {
    assert.deepEqual(redirectProblems(readRedirects()), []);
  });

  it("#16262: redirect de republicação (addSlugRedirect) passa com destino existente e falha com destino inexistente", () => {
    const real = readRedirects();
    const existing = "openai-lanca-sora-2";
    assert.deepEqual(redirectProblems(addSlugRedirect(real, "slug-antigo-16262", existing)), []);
    assert.deepEqual(redirectProblems(addSlugRedirect(real, "slug-antigo-16262", "sem-pagina-16262")), [
      "redirect morto, página inexistente: /p/slug-antigo-16262 /p/sem-pagina-16262",
    ]);
  });

  it("#16262: a checagem acusa redirect legado faltando, cadeia e origem duplicada", () => {
    const real = readRedirects();
    const legacy = "/p/openai-lanc-a-sora-2 /p/openai-lanca-sora-2 301";
    assert.deepEqual(redirectProblems(real.replace(legacy, "")), [`falta o redirect legado: ${legacy}`]);
    assert.match(redirectProblems(`${real}/p/x-16262 /p/openai-lanc-a-sora-2 301\n`).join(), /cadeia de 301/);
    assert.match(redirectProblems(`${real}${legacy}\n`).join(), /origem duplicada/);
  });

  // Achado do fleet review (#7280): `workers/site/public/sitemap.xml` é
  // regenerado À MÃO (não via `gen-archive-pages.ts` completo — ver
  // docstring do módulo), então nada garantia que as 21 entradas antigas
  // saíram e as 21 novas entraram. De fato faltavam 2 (bug separado em
  // `addSitemapEntry`, corrigido junto — falso positivo de substring
  // quando o slug novo é prefixo de outra URL já presente). Este guard
  // lê o arquivo REAL e trava as duas pontas.
  it("workers/site/public/sitemap.xml: todo slug NOVO aparece exatamente 1x, nenhum slug ANTIGO sobra", () => {
    const sitemapPath = resolve(ROOT, "workers", "site", "public", "sitemap.xml");
    const sitemap = readFileSync(sitemapPath, "utf8");

    for (const [oldSlug, newSlug] of Object.entries(LEGACY_SLUG_CORRECTIONS)) {
      const newLoc = `<loc>https://diar.ia.br/p/${newSlug}</loc>`;
      const oldLoc = `<loc>https://diar.ia.br/p/${oldSlug}</loc>`;
      assert.equal(
        (sitemap.match(new RegExp(newLoc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length,
        1,
        `slug corrigido ausente/duplicado no sitemap: ${newSlug}`,
      );
      assert.ok(!sitemap.includes(oldLoc), `slug antigo não deveria sobrar no sitemap: ${oldSlug}`);
    }
  });
});

// #7921: "linha fina" (feature-dek/archive-dek na home) não pode repetir o
// D1 — deriveDek devolve SÓ D2|D3 (diferente de ownEditionDescription/
// deriveMetaDescription, que carregam D1 + D2|D3 de propósito pra SEO,
// #6281). buildArchivePageHtml injeta essa dek separada num <meta
// name="dek"> — ver test/site-home-page-6375.test.ts pro consumo do lado
// da home (extractPageDek).
describe("deriveDek (#7921)", () => {
  it("D2 | D3 (subtitle) — nunca inclui o título/D1", () => {
    const post = makePost({ title: "Título D1", subtitle: "D2 title | D3 title" });
    assert.equal(deriveDek(post), "D2 title | D3 title");
  });

  it("cai pro preview_text quando subtitle está ausente", () => {
    const post = makePost({ title: "Título D1", subtitle: null, preview_text: "Preview D2|D3" });
    assert.equal(deriveDek(post), "Preview D2|D3");
  });

  it("undefined quando não há subtitle nem preview_text — chamador decide o fallback", () => {
    const post = makePost({ title: "Título D1", subtitle: null, preview_text: null });
    assert.equal(deriveDek(post), undefined);
  });

  it("integração: buildArchivePageHtml injeta <meta name=\"dek\"> com SÓ D2|D3, distinto de <meta name=\"description\"> (que tem D1)", () => {
    const post = makePost({
      slug: "edicao-com-dek",
      title: "Título D1 da edição",
      subtitle: "D2 title | D3 title",
    });
    const html = buildArchivePageHtml(post);
    assert.match(html, /<meta name="dek" content="D2 title \| D3 title">/);
    assert.match(html, /<meta name="description" content="Título D1 da edição\. D2 title \| D3 title">/);
  });

  it("integração: sem D2/D3, buildArchivePageHtml NÃO injeta <meta name=\"dek\"> (undefined omite a tag)", () => {
    const post = makePost({ slug: "edicao-sem-dek", title: "Só D1", subtitle: null, preview_text: null });
    const html = buildArchivePageHtml(post);
    assert.ok(!html.includes('name="dek"'), "sem D2/D3 não deveria haver <meta name=\"dek\">");
  });
});

// #7911: 5 páginas do acervo importado citavam
// diar-ia-poll.diaria.workers.dev/img/{key}, host cuja rota /img/ hoje
// devolve 404 (migrada pro #7657 pra diar.ia.br/img/{key}, mesmo KV).
// Regressão que reprova se `buildArchivePageHtml` voltar a deixar o host
// morto passar (ex: alguém regenerar o acervo a partir de um cache antigo).
describe("rewriteLegacyImageHost (#7911)", () => {
  it("reescreve o host antigo pro atual, preservando a key", () => {
    const out = rewriteLegacyImageHost(
      '<img src="https://diar-ia-poll.diaria.workers.dev/img/img-260512-04-d1-2x1.jpg">',
    );
    assert.equal(out, '<img src="https://diar.ia.br/img/img-260512-04-d1-2x1.jpg">');
  });

  it("reescreve MÚLTIPLAS ocorrências na mesma página", () => {
    const html =
      '<img src="https://diar-ia-poll.diaria.workers.dev/img/a.jpg">' +
      '<img src="https://diar-ia-poll.diaria.workers.dev/img/b.jpg">';
    const out = rewriteLegacyImageHost(html);
    assert.equal(out.match(/diar-ia-poll\.diaria\.workers\.dev/g), null, "nenhuma ocorrência do host antigo deveria sobrar");
    assert.equal((out.match(/https:\/\/diar\.ia\.br\/img\//g) ?? []).length, 2);
  });

  it("HTML sem o host antigo passa intacto", () => {
    const html = '<img src="https://diar.ia.br/img/ja-correto.jpg"><p>texto normal</p>';
    assert.equal(rewriteLegacyImageHost(html), html);
  });

  it("não mexe em outras rotas do mesmo host antigo (ex: /jogar) — só /img/", () => {
    const html = '<a href="https://diar-ia-poll.diaria.workers.dev/jogar?edition=260515">votar</a>';
    assert.equal(rewriteLegacyImageHost(html), html);
  });

  it("integração: buildArchivePageHtml entrega img já no host atual, mesmo partindo de HTML cacheado com o host antigo", () => {
    const post = makePost({
      slug: "edicao-com-host-antigo",
      content: {
        free: {
          web:
            '<!DOCTYPE html><html><head><style>body{color:#000}</style></head>' +
            '<body><img src="https://diar-ia-poll.diaria.workers.dev/img/img-260512-04-d1-2x1.jpg"></body></html>',
        },
      },
    });
    const html = buildArchivePageHtml(post);
    assert.ok(!html.includes("diar-ia-poll.diaria.workers.dev"), "host antigo não deveria sobrar na página gerada");
    assert.ok(html.includes("https://diar.ia.br/img/img-260512-04-d1-2x1.jpg"));
  });
});

// #8364: `poll.diaria.workers.dev/img/` — 2º host `workers.dev` legado de
// imagem, DISTINTO de `diar-ia-poll.diaria.workers.dev` acima (hostname
// diferente, mesmo remédio). 230 ocorrências medidas na issue, servindo os
// MESMOS bytes que `diar.ia.br/img/{key}` (mesmo KV `POLL`).
describe("rewriteLegacyPollWorkersDevImageHost (#8364)", () => {
  it("reescreve o host workers.dev pro atual, preservando a key", () => {
    const out = rewriteLegacyPollWorkersDevImageHost(
      '<img src="https://poll.diaria.workers.dev/img/img-260721-04-d1-2x1-58cebbeb.jpg">',
    );
    assert.equal(out, '<img src="https://diar.ia.br/img/img-260721-04-d1-2x1-58cebbeb.jpg">');
  });

  it("reescreve MÚLTIPLAS ocorrências na mesma página", () => {
    const html =
      '<img src="https://poll.diaria.workers.dev/img/a.jpg">' +
      '<img src="https://poll.diaria.workers.dev/img/b.jpg">';
    const out = rewriteLegacyPollWorkersDevImageHost(html);
    assert.equal(out.match(/poll\.diaria\.workers\.dev\/img\//g), null, "nenhuma ocorrência do /img/ legado deveria sobrar");
    assert.equal((out.match(/https:\/\/diar\.ia\.br\/img\//g) ?? []).length, 2);
  });

  it("HTML sem o host legado passa intacto", () => {
    const html = '<img src="https://diar.ia.br/img/ja-correto.jpg"><p>texto normal</p>';
    assert.equal(rewriteLegacyPollWorkersDevImageHost(html), html);
  });

  it("NÃO mexe nas outras rotas do MESMO host (/vote, /jogar, /leaderboard) — só /img/", () => {
    const html =
      '<a href="https://poll.diaria.workers.dev/vote?email={{email}}&edition=260721&choice=A">A</a>' +
      '<a href="https://poll.diaria.workers.dev/jogar?edition=260721">jogar</a>' +
      '<a href="https://poll.diaria.workers.dev/leaderboard">líderes</a>';
    assert.equal(rewriteLegacyPollWorkersDevImageHost(html), html);
  });

  it("integração: buildArchivePageHtml entrega img já no host atual, mesmo partindo de HTML cacheado com poll.diaria.workers.dev", () => {
    const post = makePost({
      slug: "edicao-com-poll-workers-dev",
      content: {
        free: {
          web:
            '<!DOCTYPE html><html><head><style>body{color:#000}</style></head>' +
            '<body><img src="https://poll.diaria.workers.dev/img/img-260721-04-d1-2x1-58cebbeb.jpg">' +
            '<a href="https://poll.diaria.workers.dev/jogar?edition=260721">jogar</a></body></html>',
        },
      },
    });
    const html = buildArchivePageHtml(post);
    assert.ok(!html.includes("poll.diaria.workers.dev/img/"), "host legado de imagem não deveria sobrar");
    assert.ok(html.includes("https://diar.ia.br/img/img-260721-04-d1-2x1-58cebbeb.jpg"));
    assert.ok(html.includes("https://poll.diaria.workers.dev/jogar?edition=260721"), "link /jogar deveria sobreviver intacto");
  });
});

// #8351 — 98 páginas do acervo servem 258 links 404 pro host legado
// (`diaria.beehiiv.com/livros-sobre-ia`, `.../cursos-gratuitos-de-ia`) —
// confirmado ao vivo (18/09/2026, UA de Googlebot) que esse host só
// redireciona `/p/{slug}`, qualquer outro path é 404 genuíno. Regressão que
// reprova se `buildArchivePageHtml` voltar a deixar o host morto passar.
describe("rewriteLegacyResourceLinks (#8351)", () => {
  it("reescreve o box de livros pro host de marca, preservando a query string", () => {
    const out = rewriteLegacyResourceLinks(
      '<a href="https://diaria.beehiiv.com/livros-sobre-ia?utm_source=diar.ia.br&utm_medium=newsletter">livros</a>',
    );
    assert.equal(
      out,
      '<a href="https://livros.diar.ia.br?utm_source=diar.ia.br&utm_medium=newsletter">livros</a>',
    );
  });

  it("reescreve o box de cursos pro host de marca, preservando a query string", () => {
    const out = rewriteLegacyResourceLinks(
      '<a href="https://diaria.beehiiv.com/cursos-gratuitos-de-ia?utm_campaign=x">cursos</a>',
    );
    assert.equal(out, '<a href="https://cursos.diar.ia.br?utm_campaign=x">cursos</a>');
  });

  it("reescreve MÚLTIPLAS ocorrências dos dois boxes na mesma página", () => {
    const html =
      '<a href="https://diaria.beehiiv.com/livros-sobre-ia?a=1">l1</a>' +
      '<a href="https://diaria.beehiiv.com/livros-sobre-ia?a=2">l2</a>' +
      '<a href="https://diaria.beehiiv.com/cursos-gratuitos-de-ia?a=3">c1</a>';
    const out = rewriteLegacyResourceLinks(html);
    assert.equal(out.match(/diaria\.beehiiv\.com/g), null, "nenhuma ocorrência do host legado deveria sobrar");
    assert.equal((out.match(/https:\/\/livros\.diar\.ia\.br/g) ?? []).length, 2);
    assert.equal((out.match(/https:\/\/cursos\.diar\.ia\.br/g) ?? []).length, 1);
  });

  it("HTML sem os dois boxes passa intacto", () => {
    const html = '<p>texto normal</p><a href="https://diar.ia.br/p/outra-edicao">link interno</a>';
    assert.equal(rewriteLegacyResourceLinks(html), html);
  });

  it("não mexe em outra rota do mesmo host legado (ex: /authors/angelo-pixel, que responde 200)", () => {
    const html = '<a href="https://diaria.beehiiv.com/authors/angelo-pixel">Pixel</a>';
    assert.equal(rewriteLegacyResourceLinks(html), html);
  });

  it("integração: buildArchivePageHtml entrega os boxes já no host de marca, nunca 404", () => {
    const post = makePost({
      slug: "edicao-com-boxes-legados",
      content: {
        free: {
          web:
            '<!DOCTYPE html><html><head></head><body>' +
            '<a href="https://diaria.beehiiv.com/livros-sobre-ia?utm_campaign=edicao-com-boxes-legados">livros</a>' +
            '<a href="https://diaria.beehiiv.com/cursos-gratuitos-de-ia?utm_campaign=edicao-com-boxes-legados">cursos</a>' +
            "</body></html>",
        },
      },
    });
    const html = buildArchivePageHtml(post);
    assert.ok(!html.includes("diaria.beehiiv.com/livros-sobre-ia"), "box de livros não deveria sobrar 404");
    assert.ok(!html.includes("diaria.beehiiv.com/cursos-gratuitos-de-ia"), "box de cursos não deveria sobrar 404");
    assert.ok(html.includes("https://livros.diar.ia.br"));
    assert.ok(html.includes("https://cursos.diar.ia.br"));
  });
});

// #8354 — hierarquia de <h1> quebrada em 182/270 páginas (134 têm 4: o HTML
// capturado da Beehiiv marca cada bloco de conteúdo — destaque, radar, use
// melhor — como <h1>, não só o título da edição; 11 têm 0, formato mais
// recente da newsletter sem hero <h1> nenhum). Regressão que reprova se
// `buildArchivePageHtml` voltar a deixar mais/menos de 1 <h1> por página.
describe("normalizeHeadingHierarchy (#8354)", () => {
  it("1 único <h1> já correto passa intacto", () => {
    const html = "<body><h1>Título</h1><p>texto</p></body>";
    assert.equal(normalizeHeadingHierarchy(html, "Título"), html);
  });

  it("demote todo <h1> DEPOIS do primeiro pra <h2>, preservando atributos", () => {
    const html =
      "<body><h1 style='font-size:36px'>Edição</h1>" +
      "<h1 style=\"font-size:30px\">Destaque 1</h1>" +
      "<h1 style=\"font-size:30px\">Destaque 2</h1></body>";
    const out = normalizeHeadingHierarchy(html, "Edição");
    assert.equal((out.match(/<h1[\s>]/g) ?? []).length, 1, "exatamente 1 <h1> deve sobrar");
    assert.equal((out.match(/<\/h1>/g) ?? []).length, 1);
    assert.equal((out.match(/<h2 style="font-size:30px">/g) ?? []).length, 2, "atributos preservados na demoção");
    assert.match(out, /<h1 style='font-size:36px'>Edição<\/h1>/, "o 1º h1 (título da edição) não muda");
  });

  it("página SEM nenhum <h1> ganha um oculto, logo após <body>, com o título da edição", () => {
    const html = "<body><p>sem nenhum h1</p></body>";
    const out = normalizeHeadingHierarchy(html, "Título da edição");
    assert.equal((out.match(/<h1[\s>]/g) ?? []).length, 1);
    assert.match(out, /<body><h1[^>]*>Título da edição<\/h1>/);
  });

  it("escapa o título injetado (dado externo, mesma disciplina de XSS do <title>)", () => {
    const html = "<body><p>sem h1</p></body>";
    const out = normalizeHeadingHierarchy(html, 'Preço "especial" & <script>alert(1)</script>');
    assert.doesNotMatch(out, /<h1[^>]*><script>/);
    assert.match(out, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });

  it("integração: buildArchivePageHtml entrega exatamente 1 <h1> mesmo partindo de HTML cacheado com 4", () => {
    const post = makePost({
      slug: "edicao-com-4-h1",
      content: {
        free: {
          web:
            "<!DOCTYPE html><html><head></head><body>" +
            "<h1 style='font-size:36px'>Edição</h1>" +
            "<h1 style=\"font-size:24px\">Radar 1</h1>" +
            "<h1 style=\"font-size:24px\">Radar 2</h1>" +
            "<h1 style=\"font-size:24px\">Radar 3</h1>" +
            "</body></html>",
        },
      },
    });
    const html = buildArchivePageHtml(post);
    assert.equal((html.match(/<h1[\s>]/g) ?? []).length, 1);
    assert.equal((html.match(/<h2 style="font-size:24px">/g) ?? []).length, 3);
  });

  it("integração: buildArchivePageHtml injeta <h1> oculto quando a página de origem não tem nenhum", () => {
    const post = makePost({
      slug: "edicao-sem-h1",
      title: "Edição sem H1",
      content: {
        free: { web: "<!DOCTYPE html><html><head></head><body><h2>Bloco</h2></body></html>" },
      },
    });
    const html = buildArchivePageHtml(post);
    assert.equal((html.match(/<h1[\s>]/g) ?? []).length, 1);
    assert.match(html, /<h1[^>]*>Edição sem H1<\/h1>/);
  });
});

// #8352 — 0 das 270 páginas do acervo tinham Open Graph ou Twitter Card,
// então todo compartilhamento diário (LinkedIn/Facebook/Instagram/Threads/X,
// WhatsApp) saía sem preview. Regressão que reprova se buildArchivePageHtml
// voltar a omitir os dois.
describe("Open Graph / Twitter Card no acervo (#8352)", () => {
  it("emite og:type=article, og:title, og:description, og:url, twitter:card", () => {
    const html = buildArchivePageHtml(makePost());
    assert.match(html, /<meta property="og:type" content="article">/);
    assert.match(html, /<meta property="og:title" content="Exemplo de edição">/);
    assert.match(html, /<meta property="og:url" content="https:\/\/diar\.ia\.br\/p\/exemplo-de-edicao">/);
    assert.match(html, /<meta name="twitter:card" content="summary">/);
  });

  it("com thumbnail_url, emite og:image/twitter:image + dimensão fixa 1600x800", () => {
    const html = buildArchivePageHtml(makePost({ thumbnail_url: "https://cdn.example.com/capa.jpg" }));
    assert.match(html, /<meta property="og:image" content="https:\/\/cdn\.example\.com\/capa\.jpg">/);
    assert.match(html, /<meta property="og:image:width" content="1600">/);
    assert.match(html, /<meta property="og:image:height" content="800">/);
    assert.match(html, /<meta name="twitter:image" content="https:\/\/cdn\.example\.com\/capa\.jpg">/);
    assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
  });

  it("sem thumbnail_url, omite og:image/twitter:image (nunca escreve tag com valor ausente)", () => {
    const html = buildArchivePageHtml(makePost({ thumbnail_url: null }));
    assert.doesNotMatch(html, /og:image/);
    assert.doesNotMatch(html, /twitter:image/);
  });

  it("emite article:published_time = mesma data do JSON-LD datePublished (#8336) — nunca divergem", () => {
    const html = buildArchivePageHtml(makePost({ publish_date: 1755993600 })); // 2025-08-24
    assert.match(html, /<meta property="article:published_time" content="2025-08-24">/);
    assert.match(html, /"datePublished":"2025-08-24"/);
  });

  it("sem data resolvível, omite article:published_time (nunca escreve valor ausente)", () => {
    const html = buildArchivePageHtml(makePost({ publish_date: null }));
    assert.doesNotMatch(html, /article:published_time/);
  });

  it("também ganha favicon (bônus de reusar renderSeoMeta em vez de montar o <head> à mão)", () => {
    const html = buildArchivePageHtml(makePost());
    assert.match(html, /<link rel="icon" href="data:image\/svg\+xml/);
  });
});

/**
 * #7576 — a ponta a ponta que faltava.
 *
 * O review da PR #7588 apontou que os testes do CTA exercitavam
 * `editionCtaBlock()` isolado e `injectBeforeBodyEnd` com HTML sintético, mas
 * NADA verificava que `buildArchivePageHtml` — a função que de fato produz as
 * 261 páginas — entrega uma página com o convite. Ou seja: a regressão literal
 * que a issue existe para corrigir (0 formulários nas páginas publicadas) podia
 * voltar sem que nenhum teste notasse.
 */
describe("#7576 — a página REAL sai com o convite a assinar", () => {
  it("buildArchivePageHtml entrega formulário, modal e script", () => {
    const html = buildArchivePageHtml(makePost());
    assert.match(html, /id="cta-rodape"/, "formulário do rodapé");
    assert.match(html, /id="diaria-cta-modal"/, "modal");
    assert.match(html, /jogar\/subscribe/, "endpoint de cadastro");
    assert.ok(html.includes("<form"), "a regressão literal: a página publicada tem formulário");
  });

  it("o convite entra ANTES do fechamento do body, não solto no fim do arquivo", () => {
    const html = buildArchivePageHtml(makePost());
    const posCta = html.indexOf('id="diaria-cta-modal"');
    const posBody = html.lastIndexOf("</body>");
    assert.ok(posCta > 0 && posBody > posCta, "o bloco precisa ficar dentro do body");
  });

  it("o convite passa pelo guard de merge tag — não carrega {{...}} nenhum", () => {
    // A injeção acontece ANTES de `verifyNoUnresolvedMergeTags` de propósito:
    // se um template futuro do CTA vazar uma merge tag, o guard existente pega,
    // em vez de publicá-la.
    assert.doesNotThrow(() => buildArchivePageHtml(makePost()));
  });
});
