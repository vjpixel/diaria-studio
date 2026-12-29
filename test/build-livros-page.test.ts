/**
 * build-livros-page.test.ts (#1744)
 *
 * Helpers puros da página de livros: validação de schema, escaping, formatação
 * de nota, temas distintos e render (filtros, cards, badges, nota, highlight,
 * CTA de afiliado, empty-state via style.display).
 */

import { describe, it } from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  validateBooks,
  renderLivrosPage,
  buildLivrosFaq,
  esc,
  isSafeUrl,
  fmtRating,
  distinctThemes,
  availableThemes,
  loadBooks,
  renderSubscribeCtaScript,
  type Book,
} from "../scripts/build-livros-page.ts";

const SEED = resolve(dirname(fileURLToPath(import.meta.url)), "..", "seed/books/livros-ia.json");

function book(over: Partial<Book> = {}): Book {
  return {
    id: "b1",
    title: "Livro Teste",
    link: "https://amzn.to/abc123",
    language: "pt-br",
    level: "iniciante",
    themes: ["História"],
    rating: 4.5,
    highlight: "Bestseller.",
    summary: "Para quem quer testar.",
    ...over,
  };
}

describe("validateBooks (#1744)", () => {
  it("aceita um livro completo", () => {
    const v = validateBooks([book()]);
    assert.equal(v.ok, true);
    assert.equal(v.errors.length, 0);
  });

  it("erro em campos obrigatórios ausentes (title/link/summary)", () => {
    const v = validateBooks([book({ title: "", link: "", summary: "" })]);
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((e) => e.includes("title")));
    assert.ok(v.errors.some((e) => e.includes("link")));
    assert.ok(v.errors.some((e) => e.includes("summary")));
  });

  it("erro em id duplicado", () => {
    const v = validateBooks([book({ id: "dup" }), book({ id: "dup", title: "Outro" })]);
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((e) => e.includes("duplicado")));
  });

  it("erro em language/level fora do enum", () => {
    const v = validateBooks([book({ language: "fr" as never, level: "deus" as never })]);
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((e) => e.includes("language")));
    assert.ok(v.errors.some((e) => e.includes("level")));
  });

  it("themes vazio é permitido (alguns livros não têm tema)", () => {
    const v = validateBooks([book({ themes: [] })]);
    assert.equal(v.ok, true);
  });

  it("link não-http e rating fora de 0-5 são warning, não erro", () => {
    const v = validateBooks([book({ link: "javascript:alert(1)", rating: 9 })]);
    assert.equal(v.ok, true);
    assert.ok(v.warnings.some((w) => w.includes("esquema inválido")));
    assert.ok(v.warnings.some((w) => w.includes("rating")));
  });
});

describe("esc / isSafeUrl / fmtRating (#1744)", () => {
  it("esc escapa metacaracteres HTML", () => {
    assert.equal(esc(`<b>"x" & 'y'`), "&lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;");
  });
  it("isSafeUrl: http(s) sim, resto não", () => {
    assert.equal(isSafeUrl("https://amzn.to/x"), true);
    assert.equal(isSafeUrl("javascript:alert(1)"), false);
    assert.equal(isSafeUrl(""), false);
    assert.equal(isSafeUrl(undefined), false);
  });
  it("fmtRating: número → vírgula PT; ausente → null", () => {
    assert.equal(fmtRating(4.5), "4,5");
    assert.equal(fmtRating(5), "5,0");
    assert.equal(fmtRating(undefined), null);
  });
});

describe("distinctThemes / availableThemes (#1744)", () => {
  const sample = [
    book({ id: "a", language: "pt-br", level: "iniciante", themes: ["História"] }),
    book({ id: "b", language: "en", level: "avancado", themes: ["Engenharia"] }),
    book({ id: "c", language: "pt-br", level: "avancado", themes: ["Design", "Ciência"] }),
  ];

  it("distinctThemes coleta todos os temas ordenados", () => {
    assert.deepEqual(distinctThemes(sample), ["Ciência", "Design", "Engenharia", "História"]);
  });

  it("availableThemes filtra por idioma — Engenharia (só EN) some do recorte PT", () => {
    assert.deepEqual(availableThemes(sample, "pt-br"), ["Ciência", "Design", "História"]);
  });

  it("availableThemes filtra por nível", () => {
    assert.deepEqual(availableThemes(sample, "", "avancado"), ["Ciência", "Design", "Engenharia"]);
  });

  it("availableThemes combina idioma+nível", () => {
    assert.deepEqual(availableThemes(sample, "pt-br", "avancado"), ["Ciência", "Design"]);
  });
});

describe("buildLivrosFaq (#4558 Parte B)", () => {
  const sample = [
    book({ id: "a", language: "pt-br", level: "iniciante", themes: ["História"] }),
    book({ id: "b", language: "en", level: "avancado", themes: ["Engenharia"] }),
    book({ id: "c", language: "pt-br", level: "avancado", themes: ["Design", "Ciência"] }),
  ];

  it("retorna entre 6 e 10 perguntas e usa contagens REAIS do dataset (não inventa número)", () => {
    const faq = buildLivrosFaq(sample);
    assert.ok(faq.length >= 6 && faq.length <= 10, `esperado 6-10, achou ${faq.length}`);
    const joined = faq.map((f) => `${f.question} ${f.answer}`).join(" ");
    assert.match(joined, /\b3\b/); // total de livros da amostra
    assert.match(joined, /\b2\b/); // 2 pt-br
  });

  it("é pure — mesma entrada produz sempre a mesma saída", () => {
    assert.deepEqual(buildLivrosFaq(sample), buildLivrosFaq(sample));
  });
});

describe("renderLivrosPage (#1744)", () => {
  const html = renderLivrosPage([
    book({ id: "a", title: "Alpha", language: "pt-br", level: "iniciante", themes: ["História"], rating: 4.7, link: "https://amzn.to/aaa" }),
    book({ id: "b", title: "Beta", language: "en", level: "avancado", themes: ["Engenharia"], rating: 4.2, highlight: "", link: "https://amzn.to/bbb" }),
  ]);

  it("cards com data-* pros filtros + títulos linkados ao amzn.to", () => {
    assert.match(html, /data-lang="pt-br"/);
    assert.match(html, /data-lang="en"/);
    // #3118 item 6: data-themes agora SLUGIFICADO (kebab-case), não o texto cru —
    // alinhado a build-cursos-page.ts (ver describe dedicado abaixo).
    assert.match(html, /data-themes="engenharia"/);
    assert.match(html, /href="https:\/\/amzn\.to\/aaa"/);
  });
  it("inclui os 3 filtros + tema derivado dos dados", () => {
    assert.match(html, /id="f-lang"/);
    assert.match(html, /id="f-level"/);
    assert.match(html, /id="f-theme"/);
    // #3118 item 6: option value SLUGIFICADO; label continua o nome legível.
    assert.match(html, /<option value="engenharia">Engenharia<\/option>/);
  });
  it("mostra a nota da Amazon (★)", () => {
    assert.match(html, /★ 4,7/);
    assert.match(html, /★ 4,2/);
  });
  it("badges de idioma/nível/tema", () => {
    assert.match(html, /badge--lang">Português/);
    assert.match(html, /class="badge">Iniciante/);
  });
  it("highlight aparece quando presente, some quando vazio", () => {
    assert.match(html, /class="highlight">Bestseller\./); // Alpha tem
    // Beta com highlight "" não deve gerar <p class="highlight">
    const betaBlock = html.slice(html.indexOf("Beta"));
    assert.doesNotMatch(betaBlock.slice(0, 400), /class="highlight"/);
  });
  it("links de afiliado marcados rel=sponsored", () => {
    assert.match(html, /rel="noopener noreferrer sponsored"/);
  });
  it("filtro via style.display; empty-state inline display:none", () => {
    assert.match(html, /\.style\.display\s*=/);
    assert.doesNotMatch(html, /c\.hidden\s*=/);
    assert.match(html, /id="empty"[^>]*style="display:none"/);
  });
  it("self-contained pros DADOS dos livros (sem fetch pra montar a lista) — #4051 introduz 1 fetch, mas é o POST do CTA de assinatura, não busca de dados", () => {
    // Todo `fetch(` no HTML deve ser o endpoint de assinatura cross-origin
    // (eia.diar.ia.br/jogar/subscribe, ver describe "CTA de assinatura inline"
    // abaixo) — nunca uma busca de dados dos livros em si (que continuam
    // embutidos inline no HTML, ver `cards` acima).
    const fetchCalls = html.match(/fetch\([^)]*\)/g) ?? [];
    for (const call of fetchCalls) {
      assert.match(call, /eia\.diar\.ia\.br\/jogar\/subscribe/, `fetch inesperado: ${call}`);
    }
  });
  it("escapa conteúdo (sem injeção)", () => {
    const evil = renderLivrosPage([book({ title: "<script>alert(1)</script>", summary: "x & y" })]);
    assert.doesNotMatch(evil, /<script>alert\(1\)<\/script>/);
    assert.match(evil, /&lt;script&gt;/);
  });
  it("badge de idioma SEM teal (#1994 followup — pedido do editor 2026-06-09)", () => {
    // O editor pediu pra remover o teal do badge de idioma: volta ao .badge
    // padrão (texto ink + borda bege). A classe `badge--lang` segue no HTML.
    assert.doesNotMatch(html, /\.badge--lang\s*\{[^}]*var\(--teal\)/, "badge--lang não pode reintroduzir teal");
    assert.match(html, /badge--lang">/, "a classe badge--lang segue no HTML (hook)");
  });

  it("CTA segue DS: 16px, Geist, sem uppercase nem letter-spacing (#2079)", () => {
    // DS: CTAs são corpo (16px sans bold), não labels uppercase (12px).
    // Referência: newsletter-render-html.ts boxDivulgacao1 CTA — font-size:16px, font-weight:bold, sem uppercase.
    assert.match(html, /\.cta\s*\{[^}]*font-size:\s*16px/, "CTA deve ser 16px");
    assert.doesNotMatch(html, /\.cta\s*\{[^}]*font-size:\s*12px/, "CTA não pode ser 12px");
    assert.doesNotMatch(html, /\.cta\s*\{[^}]*text-transform:\s*uppercase/, "CTA não pode ser uppercase");
    assert.doesNotMatch(html, /\.cta\s*\{[^}]*letter-spacing:\s*0\.12em/, "CTA não pode ter letter-spacing 0.12em");
  });

  it("papéis de fonte do DS: CORPO em Geist sans, TÍTULOS em Georgia serif", () => {
    // DS canônico (#1936): serif (Georgia) SÓ em títulos; corpo + UI = sans (Geist).
    // Pedido do editor 2026-06-09: body herdava serif → descrições em serif; corrigido.
    assert.match(html, /body\s*\{\s*font-family:\s*'Geist'/, "corpo (body) deve ser Geist sans");
    assert.match(html, /\bh1\s*\{\s*font-family:\s*Georgia/, "h1 (título) deve ser Georgia serif");
    assert.match(html, /\.title-row h2\s*\{\s*font-family:\s*Georgia/, "h2 do card (título) deve ser Georgia serif");
    assert.match(html, /\.filters select\s*\{\s*font-family:\s*'Geist'/, "dropdown (UI) deve ser Geist sans");
    assert.doesNotMatch(html, /body\s*\{\s*font-family:\s*Georgia/, "body não pode ser serif");
  });
});

describe("data-themes/option value slugificados — #3118 item 6", () => {
  // Bug: build-livros-page.ts usava o nome CRU do tema em data-themes/option
  // value (build-cursos-page.ts já slugificava). Como data-themes é um único
  // atributo com temas separados por espaço, um tema multi-palavra (ex:
  // "Machine Learning") é indistinguível de dois temas single-word contíguos
  // (ex: ["Machine", "Learning"]) — o espaço interno do nome colide com o
  // espaço separador. Fix: slugify (kebab-case, sem espaço) antes do join,
  // igual a build-cursos-page.ts.
  it("tema multi-palavra vira 1 único token slugificado em data-themes (não se confunde com 2 temas)", () => {
    const html = renderLivrosPage([
      book({ id: "multi", themes: ["Machine Learning", "Ética"] }),
    ]);
    assert.match(html, /data-themes="machine-learning etica"/);
    // Nunca deve aparecer o nome cru com espaço interno dentro do atributo.
    assert.doesNotMatch(html, /data-themes="Machine Learning/);
  });

  it("dois livros com temas AMBÍGUOS antes do fix (2 single-word vs 1 multi-word) não colidem mais", () => {
    // Livro A: 2 temas single-word "Machine" e "Learning".
    // Livro B: 1 tema multi-word "Machine Learning".
    // Pré-fix, ambos gerariam data-themes="Machine Learning" (idêntico) — o
    // filtro por "Machine Learning" faria match falso-positivo no Livro A.
    const htmlDoisTemas = renderLivrosPage([book({ id: "dois-temas", themes: ["Machine", "Learning"] })]);
    const htmlUmTema = renderLivrosPage([book({ id: "um-tema", themes: ["Machine Learning"] })]);
    const doisTemasAttr = htmlDoisTemas.match(/data-themes="([^"]*)"/)?.[1];
    const umTemaAttr = htmlUmTema.match(/data-themes="([^"]*)"/)?.[1];
    assert.equal(doisTemasAttr, "machine learning", "2 temas single-word viram 2 tokens");
    assert.equal(umTemaAttr, "machine-learning", "1 tema multi-word vira 1 único token slugificado");
    assert.notEqual(doisTemasAttr, umTemaAttr, "os dois casos NÃO devem mais colidir no mesmo data-themes");
  });

  it("option value do dropdown de tema é o slug; label continua o texto legível original", () => {
    const html = renderLivrosPage([book({ themes: ["Ética em IA"] })]);
    assert.match(html, /<option value="etica-em-ia">Ética em IA<\/option>/);
  });

  it("THEME_LABELS embutido no script (mesmo padrão de build-cursos-page.ts #1891) resolve o label pro rebuild dinâmico", () => {
    const html = renderLivrosPage([book({ themes: ["Ética em IA"] })]);
    assert.match(html, /var THEME_LABELS = \{/);
    assert.ok(html.includes('"etica-em-ia":"Ética em IA"'), "mapa slug→label deve conter o tema multi-palavra");
  });

  it("filtro client-side (apply/rebuildThemes) usa THEME_LABELS pro label — não mais o texto cru das <option>", () => {
    const html = renderLivrosPage([book({ themes: ["Ética em IA"] })]);
    assert.match(html, /\(THEME_LABELS\[a\] \|\| a\)\.localeCompare\(THEME_LABELS\[b\] \|\| b, 'pt-BR'\)/);
    assert.match(html, /esc\(THEME_LABELS\[t\] \|\| t\)/);
  });
});

describe("CTA de assinatura inline — hero + fim de lista (#4051)", () => {
  const html = renderLivrosPage([book()]);

  it("hero CTA aparece logo após a lede, ANTES da barra de filtros", () => {
    const ledeIdx = html.indexOf('class="lede"');
    const heroIdx = html.indexOf('id="livros-cta-hero"');
    const filtersIdx = html.indexOf('class="filters"');
    assert.ok(ledeIdx >= 0 && heroIdx >= 0 && filtersIdx >= 0, "todos os 3 marcadores devem existir");
    assert.ok(ledeIdx < heroIdx, "hero CTA deve vir depois da lede");
    assert.ok(heroIdx < filtersIdx, "hero CTA deve vir antes da barra de filtros");
  });

  it("footer CTA aparece depois do grid de cards", () => {
    const gridIdx = html.indexOf('id="grid"');
    const footerCtaIdx = html.indexOf('id="livros-cta-footer"');
    const siteFooterIdx = html.indexOf("<footer>");
    assert.ok(gridIdx < footerCtaIdx, "footer CTA deve vir depois do grid");
    assert.ok(footerCtaIdx < siteFooterIdx, "footer CTA deve vir antes do <footer> do site");
  });

  it("cada CTA tem data-source distinto — hero=livros-hero, footer=livros-footer", () => {
    const heroBlock = html.slice(html.indexOf('id="livros-cta-hero"'), html.indexOf('id="livros-cta-hero"') + 400);
    const footerBlock = html.slice(html.indexOf('id="livros-cta-footer"'), html.indexOf('id="livros-cta-footer"') + 400);
    assert.match(heroBlock, /data-source="livros-hero"/);
    assert.match(footerBlock, /data-source="livros-footer"/);
  });

  it("os 2 forms têm e-mail, honeypot e opt-in (mesma disciplina anti-abuso/LGPD do #3580)", () => {
    const forms = html.match(/<form id="livros-cta-[^"]+"[^>]*>[\s\S]*?<\/form>/g) ?? [];
    assert.equal(forms.length, 2);
    for (const f of forms) {
      assert.match(f, /type="email" name="email"/);
      assert.match(f, /name="website"/); // honeypot
      assert.match(f, /type="checkbox" name="optin"/);
    }
  });

  it("script POSTa pra eia.diar.ia.br/jogar/subscribe (endpoint cross-origin do worker poll) com o data-source como campo source", () => {
    assert.match(html, /fetch\("https:\/\/eia\.diar\.ia\.br\/jogar\/subscribe"/);
    assert.match(html, /source: form\.getAttribute\("data-source"\) \|\| ""/);
  });

  it("footer de navegação (diar.ia.br) carrega UTM utm_source=livros&utm_medium=footer-nav", () => {
    assert.match(html, /<a href="https:\/\/diar\.ia\.br\?utm_source=livros&amp;utm_medium=footer-nav">diar\.ia\.br<\/a>/);
  });
});

describe("estrutura GEO (#4558 Parte B)", () => {
  const books = [
    book({ id: "a", title: "Alpha", language: "pt-br" }),
    book({ id: "b", title: "Beta", language: "en" }),
  ];
  const html = renderLivrosPage(books);

  it("H2 em formato de pergunta + FAQ (6-10 perguntas) + byline aparecem no HTML", () => {
    assert.match(html, /<h2 class="geo-h2">Quais os melhores livros de inteligência artificial \(IA\) em português\?<\/h2>/);
    assert.match(html, /<section class="geo-faq"/);
    const faqQuestions = [...html.matchAll(/<div class="geo-faq-item">\s*<h2>/g)];
    assert.ok(faqQuestions.length >= 6 && faqQuestions.length <= 10);
    assert.match(html, /Por <a href="https:\/\/www\.linkedin\.com\/in\/vjpixel\/" rel="author">Pixel<\/a>/);
  });

  it("JSON-LD FAQPage + Article + ItemList presente e válido no <head>", () => {
    const m = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
    assert.ok(m, "deve ter <script type=application/ld+json>");
    const jsonLd = JSON.parse(m![1]);
    const types = jsonLd["@graph"].map((n: { "@type": string }) => n["@type"]);
    assert.deepEqual(types.sort(), ["Article", "FAQPage", "ItemList"]);
    const article = jsonLd["@graph"].find((n: { "@type": string }) => n["@type"] === "Article");
    assert.equal(article.author.name, "Pixel");
  });

  it("ItemList do JSON-LD bate com os livros do seed — mesma contagem, mesma ordem (#5622)", () => {
    const jsonLd = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)![1]);
    const itemList = jsonLd["@graph"].find((n: { "@type": string }) => n["@type"] === "ItemList");
    assert.ok(itemList, "deve ter node ItemList");
    assert.equal(itemList.numberOfItems, books.length);
    assert.equal(itemList.itemListElement.length, books.length);
    itemList.itemListElement.forEach((el: { position: number; name: string; url: string }, i: number) => {
      assert.equal(el.position, i + 1);
      assert.equal(el.name, books[i].title);
      assert.equal(el.url, books[i].link);
    });
  });

  it("FAQPage.mainEntity bate com buildLivrosFaq(books) — nunca diverge do visível", () => {
    const jsonLd = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)![1]);
    const faqNode = jsonLd["@graph"].find((n: { "@type": string }) => n["@type"] === "FAQPage");
    assert.equal(faqNode.mainEntity.length, buildLivrosFaq(books).length);
  });
});

describe("SEO/compartilhamento — meta tags (#3106)", () => {
  const html = renderLivrosPage([book()]);

  it("tem meta description não-vazia", () => {
    const m = html.match(/<meta name="description" content="([^"]+)">/);
    assert.ok(m, "deve ter <meta name=\"description\">");
    assert.ok(m![1].length > 20, "description não pode ser curta demais/vazia");
  });

  it("og:title, og:description e og:url presentes", () => {
    assert.match(html, /<meta property="og:title" content="Livros de IA · diar\.ia\.br">/);
    assert.match(html, /<meta property="og:description" content="[^"]+">/);
    assert.match(html, /<meta property="og:url" content="https:\/\/livros\.diar\.ia\.br\/">/);
    assert.match(html, /<meta property="og:type" content="website">/);
  });

  it("canonical aponta pro domínio certo (livros.diar.ia.br)", () => {
    assert.match(html, /<link rel="canonical" href="https:\/\/livros\.diar\.ia\.br\/">/);
  });

  it("twitter card presente (summary, sem imagem grande)", () => {
    assert.match(html, /<meta name="twitter:card" content="summary">/);
  });

  it("favicon presente (SVG data-URI inline — sem asset externo)", () => {
    assert.match(html, /<link rel="icon" href="data:image\/svg\+xml,/);
  });

  it("og:image/twitter:image OMITIDOS de propósito (data-URI não é buscável por crawlers de unfurling)", () => {
    assert.doesNotMatch(html, /property="og:image"/);
    assert.doesNotMatch(html, /name="twitter:image"/);
  });
});

describe("seed real seed/books/livros-ia.json (#1744)", () => {
  const books = loadBooks(SEED);

  it("tem 29 livros e passa a validação", () => {
    assert.equal(books.length, 29);
    assert.equal(validateBooks(books).ok, true);
  });
  it("todo link é longo, de produto (amazon.com.br/dp/{ASIN}) e com tag=diaria-20 (#8059)", () => {
    // #8059: encurtador (amzn.to/link.amazon) embute o ID de afiliado no
    // próprio link curto e não aceita override de tag= por query string —
    // por isso a página de livros.diar.ia.br (audiência diar.ia.br) só usa
    // link LONGO de produto, sempre com tag=diaria-20 (nunca vjpixel-20, o
    // ID principal reservado à vitrine /shop/vjpixel, nem claricenews-20,
    // da audiência Clarice).
    const AMZN_BR_TAGGED = /^https:\/\/www\.amazon\.com\.br\/dp\/[A-Z0-9]{10}\?tag=diaria-20$/;
    for (const b of books) {
      assert.ok(isSafeUrl(b.link), `${b.id}: link inseguro ${b.link}`);
      assert.ok(
        AMZN_BR_TAGGED.test(b.link),
        `${b.id}: link não é amazon.com.br/dp/{ASIN}?tag=diaria-20: ${b.link}`,
      );
    }
  });
  it("todo livro tem rating numérico 0-5", () => {
    for (const b of books) {
      assert.ok(typeof b.rating === "number" && b.rating >= 0 && b.rating <= 5, `${b.id}: rating ${b.rating}`);
    }
  });
  it("ids únicos", () => {
    assert.equal(new Set(books.map((b) => b.id)).size, books.length);
  });

  it("todo livro tem ao menos 1 tema (nenhum box sem tema)", () => {
    const semTema = books.filter((b) => !b.themes || b.themes.length === 0).map((b) => b.id);
    assert.deepEqual(semTema, [], `livros sem tema: ${semTema.join(", ")}`);
  });

  it("nenhuma opção de tema zera a lista no recorte de cada idioma (dropdown dinâmico)", () => {
    for (const lang of ["pt-br", "en"]) {
      for (const t of availableThemes(books, lang)) {
        const n = books.filter((b) => b.language === lang && b.themes.includes(t)).length;
        assert.ok(n >= 1, `tema "${t}" zera no idioma ${lang}`);
      }
    }
  });
});

/**
 * Conversão de cadastro (#7358/#7361, achado 2 do fleet review pré-merge da
 * PR #7372): `renderSubscribeCtaScript()` (CTA hero + fim de lista da página
 * de livros) — nenhum teste comportamental confirmava o `dataLayer.push`
 * até aqui, só o timeout do fetch
 * (`test/subscribe-form-fetch-timeout-6981.test.ts`). Mesma técnica de
 * extração de `<script>`/`new Function` usada lá.
 */
function makeCtaField(value = "", checked = false): any {
  return { value, checked, disabled: false, style: {} };
}

function wireLivrosCtaForm(fetchImpl: (url: string, options: any) => Promise<any>, emailValue: string) {
  const form: any = new EventTarget();
  const email = makeCtaField(emailValue);
  const optin = makeCtaField("on", true);
  const website = makeCtaField("");
  const btn = makeCtaField();
  const status: any = { hidden: true, textContent: "", className: "" };
  const selectors: Record<string, any> = {
    'input[name="email"]': email,
    'input[name="optin"]': optin,
    'input[name="website"]': website,
    'button[type="submit"]': btn,
    ".cta-status": status,
  };
  form.querySelector = (sel: string) => selectors[sel] ?? null;
  form.querySelectorAll = (sel: string) => (sel === "input, button" ? [email, optin, website, btn] : []);
  form.children = [email, optin, website, btn, status];
  form.getAttribute = (attr: string) => (attr === "data-source" ? "livros-hero" : null);
  form.reset = () => {};

  const win: any = {
    fetch: fetchImpl,
    AbortController: typeof AbortController === "function" ? AbortController : undefined,
    location: { search: "" },
  };
  const doc: any = { querySelectorAll: (sel: string) => (sel === ".cta-subscribe-form" ? [form] : []) };
  const body = renderSubscribeCtaScript()
    .replace(/^<script>/, "")
    .replace(/<\/script>$/, "");
  // eslint-disable-next-line no-new-func
  new Function("window", "document", body)(win, doc);

  const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  return { win, status, btn, submit };
}

function flushLivrosCtaMicrotasks(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

describe("renderSubscribeCtaScript() (livros) — evento de conversão pro dataLayer (#7358/#7361)", () => {
  it("200 + ok: empurra signedUp com o e-mail cadastrado", async () => {
    const { win, submit } = wireLivrosCtaForm(
      () => Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: true, event_id: "evt-8572" }) }),
      "leitor@example.com",
    );
    submit();
    await flushLivrosCtaMicrotasks();
    assert.ok(Array.isArray(win.dataLayer));
    assert.deepEqual(win.dataLayer, [
      // #8572: o event_id devolvido pelo handler viaja junto — é ele que a tag
      // do Meta usa pra deduplicar contra a CAPI.
      { event: "signedUp", eventProps: { email: createHash("sha256").update("leitor@example.com").digest("hex"), event_id: "evt-8572" } },
    ]);
  });

  it("200 mas body.ok !== true: NÃO empurra o evento de conversão", async () => {
    const { win, submit } = wireLivrosCtaForm(
      () => Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: false }) }),
      "leitor@example.com",
    );
    submit();
    await flushLivrosCtaMicrotasks();
    assert.equal(win.dataLayer, undefined);
  });

  it("dataLayer.push que lança não quebra o setStatus/reset do form (achado 1 do fleet review — try/catch em pushSignupConversionEventJs)", async () => {
    const { win, status, btn, submit } = wireLivrosCtaForm(
      () => Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: true }) }),
      "leitor@example.com",
    );
    Object.defineProperty(win, "dataLayer", {
      get() {
        throw new Error("extensão de privacidade congelou dataLayer");
      },
      configurable: true,
    });
    submit();
    await flushLivrosCtaMicrotasks();
    assert.equal(
      status.textContent,
      "Pronto! Confira seu e-mail pra confirmar a assinatura.",
      "sucesso do cadastro precisa aparecer pro usuário mesmo com dataLayer.push falhando",
    );
    assert.equal(status.className, "cta-status ok");
    assert.equal(btn.disabled, true, "campos ficam desabilitados no sucesso, não reabilitados como em erro");
  });
});
