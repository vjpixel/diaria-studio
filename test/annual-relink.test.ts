/**
 * test/annual-relink.test.ts (#7587 item 2)
 *
 * O relink da anual reusa a lógica pura do mensal (`buildUrlToEdition`,
 * `buildRelink`), mas com um resolver de URL de edição DIFERENTE — e é
 * aqui que mora a armadilha medida na 1ª rodada real: o resolver do mensal
 * (`makeEditionUrlResolver`) indexa por `publish_date` cru, que nas edições
 * importadas em bloco (agosto/2025) carrega a data da IMPORTAÇÃO
 * (04/09/2025), não a data real da edição. Com ele, nenhuma edição de
 * agosto/2025 casaria — o resolver da anual (`makeAnnualEditionUrlResolver`)
 * precisa indexar por `editorialDate()` pra não repetir esse erro.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isPublicEdition, type UnifiedCachedPost } from "../scripts/lib/shared/edition-cache-reader.ts";
import { makeAnnualEditionUrlResolver, relinkAnnualEditionHtml } from "../scripts/lib/anual/annual-relink.ts";

const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function post(p: Partial<UnifiedCachedPost>): UnifiedCachedPost {
  return { origin: "beehiiv", status: "confirmed", ...p };
}

describe("resolver de URL de edição — editorialDate, não publish_date cru", () => {
  it("edição importada (publish_date = data da importação) ainda resolve, via displayed_date", () => {
    const posts = [
      post({
        web_url: "https://diar.ia.br/p/edicao-250827",
        publish_date: unix("2025-09-04T00:00:00Z"), // data da importação em bloco
        displayed_date: unix("2025-08-27T00:00:00Z"), // data editorial real
      }),
    ];
    const resolve = makeAnnualEditionUrlResolver(posts);
    assert.equal(resolve("250827"), "https://diar.ia.br/p/edicao-250827");
    // Pelo publish_date cru, esta edição indexaria em "250904" — não em
    // "250827". Confirma que o resolver não caiu nessa armadilha.
    assert.equal(resolve("250904"), null);
  });

  it("edição normal (sem displayed_date) resolve por publish_date", () => {
    const posts = [post({ web_url: "https://diar.ia.br/p/edicao-260715", publish_date: unix("2026-07-15T00:00:00Z") })];
    assert.equal(makeAnnualEditionUrlResolver(posts)("260715"), "https://diar.ia.br/p/edicao-260715");
  });

  it("rascunho (status != confirmed) nunca é usado como destino de relink", () => {
    const posts = [
      post({ status: "draft", web_url: "https://diar.ia.br/p/rascunho", publish_date: unix("2026-07-15T00:00:00Z") }),
    ];
    assert.equal(makeAnnualEditionUrlResolver(posts)("260715"), null);
  });

  it("diaria.beehiiv.com normaliza pra diar.ia.br, mesma disciplina do mensal", () => {
    const posts = [
      post({ web_url: "https://diaria.beehiiv.com/p/edicao-260715", publish_date: unix("2026-07-15T00:00:00Z") }),
    ];
    assert.equal(makeAnnualEditionUrlResolver(posts)("260715"), "https://diar.ia.br/p/edicao-260715");
  });
});

describe("#8233 — resolver monta o mapa por ORDEM DE CHEGADA ('1ª ocorrência vence'), então a lista precisa vir pré-filtrada", () => {
  it("sem filtro: um post teste-* com a MESMA data editorial pode vencer a corrida e virar o link publicado", () => {
    // `makeAnnualEditionUrlResolver` não sabe nada sobre `isPublicEdition` —
    // é `publish-annual-kit.ts` (o call site) quem precisa filtrar ANTES de
    // passar `posts` pra cá. Este teste demonstra o problema que o filtro
    // do #8233 evita: sem ele, um envio de teste do Stage 5 com a mesma
    // data editorial da edição real vence só por vir primeiro no array.
    const posts = [
      post({ slug: "teste-260715", web_url: "https://diar.ia.br/p/teste-260715", publish_date: unix("2026-07-15T00:00:00Z") }),
      post({ slug: "edicao-260715", web_url: "https://diar.ia.br/p/edicao-260715", publish_date: unix("2026-07-15T00:00:00Z") }),
    ];
    assert.equal(makeAnnualEditionUrlResolver(posts)("260715"), "https://diar.ia.br/p/teste-260715");
  });

  it("com o filtro isPublicEdition (o que publish-annual-kit.ts agora faz antes de chamar isto), o teste-* nunca entra na corrida", () => {
    const posts = [
      post({ slug: "teste-260715", web_url: "https://diar.ia.br/p/teste-260715", publish_date: unix("2026-07-15T00:00:00Z") }),
      post({ slug: "edicao-260715", web_url: "https://diar.ia.br/p/edicao-260715", publish_date: unix("2026-07-15T00:00:00Z") }),
    ];
    const filtered = posts.filter(isPublicEdition);
    assert.equal(makeAnnualEditionUrlResolver(filtered)("260715"), "https://diar.ia.br/p/edicao-260715");
  });

  it("com o filtro, a variante -patronos (duplicata da mesma matéria) também nunca vence o slug canônico", () => {
    const posts = [
      post({ slug: "edicao-260715-patronos", web_url: "https://diar.ia.br/p/edicao-260715-patronos", publish_date: unix("2026-07-15T00:00:00Z") }),
      post({ slug: "edicao-260715", web_url: "https://diar.ia.br/p/edicao-260715", publish_date: unix("2026-07-15T00:00:00Z") }),
    ];
    const filtered = posts.filter(isPublicEdition);
    assert.equal(makeAnnualEditionUrlResolver(filtered)("260715"), "https://diar.ia.br/p/edicao-260715");
  });
});

describe("relinkAnnualEditionHtml — escopo é TODO link, sem exceção de Use Melhor/Radar", () => {
  const posts = [
    post({ web_url: "https://diar.ia.br/p/edicao-260810", publish_date: unix("2026-08-10T00:00:00Z") }),
  ];

  it("um link cujo destaque foi rastreado numa edição vira link pra edição diária", () => {
    const html = '<a href="https://exemplo.com/materia-x">a matéria</a>';
    const destaques = [{ url: "https://exemplo.com/materia-x", edition: "260810" }];
    const r = relinkAnnualEditionHtml(html, destaques, posts, "anual-2026-aniversario");
    assert.equal(r.relinked, 1);
    assert.ok(r.html.includes("https://diar.ia.br/p/edicao-260810"), r.html);
    assert.ok(r.html.includes("utm_campaign=anual-2026-aniversario"));
    assert.ok(!r.html.includes("exemplo.com/materia-x"), "a URL original não deve sobrar no href");
    // Sem sourceOverride, buildRelink cai no default "clarice" (#4510) — não
    // é o comportamento desejado pra anual (canal é Kit), mas é o default
    // desta função pura; quem chama com o canal errado é o consumidor
    // (regressão coberta abaixo).
    assert.ok(r.html.includes("utm_source=clarice"));
  });

  it("#7613 — sourceOverride propaga pro utm_source do link relinkado (canal real da anual é Kit, não Clarice)", () => {
    const html = '<a href="https://exemplo.com/materia-x">a matéria</a>';
    const destaques = [{ url: "https://exemplo.com/materia-x", edition: "260810" }];
    const r = relinkAnnualEditionHtml(html, destaques, posts, "anual-2026-aniversario", "kit");
    assert.equal(r.relinked, 1);
    assert.ok(r.html.includes("utm_source=kit"), r.html);
    assert.ok(!r.html.includes("utm_source=clarice"));
  });

  it("link sem destaque mapeado é mantido na fonte original — nunca inventa link", () => {
    const html = '<a href="https://exemplo.com/sem-mapa">outra matéria</a>';
    const r = relinkAnnualEditionHtml(html, [], posts);
    assert.equal(r.relinked, 0);
    assert.equal(r.naoMapeado, 1);
    assert.ok(r.html.includes("https://exemplo.com/sem-mapa"));
  });

  it("URL cuja edição de origem não está no cache mantém a fonte (caso legítimo, não erro)", () => {
    const html = '<a href="https://exemplo.com/materia-orfa">matéria</a>';
    const destaques = [{ url: "https://exemplo.com/materia-orfa", edition: "251213" }]; // fora do cache
    const r = relinkAnnualEditionHtml(html, destaques, posts);
    assert.equal(r.relinked, 0);
    assert.equal(r.naoMapeado, 1);
    assert.ok(r.html.includes("https://exemplo.com/materia-orfa"));
  });

  it("host já em KEEP_HOSTS (ex: diar.ia.br) nunca é reescrito", () => {
    const html = '<a href="https://diar.ia.br/p/outra-edicao">link interno</a>';
    const r = relinkAnnualEditionHtml(html, [{ url: "https://diar.ia.br/p/outra-edicao", edition: "260810" }], posts);
    assert.equal(r.relinked, 0);
    assert.ok(r.html.includes("https://diar.ia.br/p/outra-edicao"));
  });
});

describe("#18127 — edição de origem Kit aponta pra diar.ia.br/p", () => {
  const date = unix("2026-11-05T12:00:00Z");

  it("web_url do Kit vira a página pública do site", () => {
    const posts = [post({ origin: "kit", slug: "materia-x", web_url: "https://diariabr.kit.com/posts/materia-x", publish_date: date })];
    assert.equal(makeAnnualEditionUrlResolver(posts)("261105"), "https://diar.ia.br/p/materia-x");
  });

  it("slug antigo passa por LEGACY_SLUG_CORRECTIONS", () => {
    const posts = [post({ slug: "openai-lanc-a-sora-2", web_url: "https://diaria.beehiiv.com/p/openai-lanc-a-sora-2", publish_date: date })];
    assert.equal(makeAnnualEditionUrlResolver(posts)("261105"), "https://diar.ia.br/p/openai-lanca-sora-2");
  });

  it("broadcast Kit sem slug não vira link nem ocupa a data", () => {
    const posts = [
      post({ origin: "kit", slug: "posts", web_url: "https://diariabr.kit.com/posts/", publish_date: date }),
      post({ origin: "kit", slug: "materia-x", web_url: "https://diariabr.kit.com/posts/materia-x", publish_date: date }),
    ];
    assert.equal(makeAnnualEditionUrlResolver(posts)("261105"), "https://diar.ia.br/p/materia-x");
  });

  it("probe Kit não público não vence a edição real da mesma data", () => {
    const posts = [
      post({ origin: "kit", public: false, slug: "probe-rodape", web_url: "https://diariabr.kit.com/posts/probe-rodape", publish_date: date }),
      post({ slug: "materia-x", web_url: "https://diar.ia.br/p/materia-x", publish_date: date }),
    ];
    assert.equal(makeAnnualEditionUrlResolver(posts)("261105"), "https://diar.ia.br/p/materia-x");
  });

  it("slug Kit longo é cortado como o da página do site", () => {
    const slug = "google-pode-usar-seus-dados-do-photos-para-direcionar-anuncios";
    const posts = [post({ origin: "kit", slug, web_url: `https://diariabr.kit.com/posts/${slug}`, publish_date: date })];
    assert.equal(
      makeAnnualEditionUrlResolver(posts)("261105"),
      "https://diar.ia.br/p/google-pode-usar-seus-dados-do-photos-para-direcionar",
    );
  });
});

describe("#18130 — data com 2 edições resolve pelo destaque", () => {
  const date = unix("2026-02-13T12:00:00Z");
  const edicao = (slug: string, title: string, href: string) =>
    post({
      slug,
      title,
      web_url: `https://diar.ia.br/p/${slug}`,
      publish_date: date,
      content: { free: { web: `<a href="${href}">x</a>` } },
    });
  const posts = [
    edicao("onu-painel", "ONU cria painel", "https://exemplo.com/onu?utm_source=diar.ia.br&amp;utm_medium=email"),
    edicao("ia-nao-reduz", "IA não reduz o trabalho", "https://exemplo.com/hbr?utm_source=diar.ia.br"),
  ];

  it("pela URL que o post linka, não pelo 1º da data", () => {
    const r = relinkAnnualEditionHtml(
      '<a href="https://exemplo.com/hbr">estudo</a> <a href="https://exemplo.com/onu">painel</a>',
      [
        { url: "https://exemplo.com/hbr", edition: "260213" },
        { url: "https://exemplo.com/onu", edition: "260213" },
      ],
      posts,
    );
    assert.ok(r.html.includes("/p/ia-nao-reduz?"), r.html);
    assert.ok(r.html.includes("/p/onu-painel?"), r.html);
    assert.deepEqual(r.undecided, []);
  });

  it("pelo título do destaque quando nenhum post linka a URL", () => {
    const r = relinkAnnualEditionHtml(
      '<a href="https://exemplo.com/outra">estudo</a>',
      [{ url: "https://exemplo.com/outra", edition: "260213", title: "IA não reduz o trabalho" }],
      posts,
    );
    assert.ok(r.html.includes("/p/ia-nao-reduz?"), r.html);
    assert.deepEqual(r.undecided, []);
  });

  it("sem decisão, usa a 1ª e avisa", () => {
    const r = relinkAnnualEditionHtml(
      '<a href="https://exemplo.com/outra">estudo</a>',
      [{ url: "https://exemplo.com/outra", edition: "260213", title: "Título que não existe" }],
      posts,
    );
    assert.ok(r.html.includes("/p/onu-painel?"), r.html);
    assert.equal(r.undecided.length, 1);
    assert.equal(r.undecided[0].edition, "260213");
    assert.equal(r.undecided[0].candidates.length, 2);
  });

  it("a mesma edição nos dois caches (mesmo título) não conta como ambígua", () => {
    const both = [
      edicao("materia", "Matéria", "https://exemplo.com/m"),
      post({ origin: "kit", slug: "materia-kit", title: "Matéria", web_url: "https://diariabr.kit.com/posts/materia-kit", publish_date: date }),
    ];
    const r = relinkAnnualEditionHtml('<a href="https://exemplo.com/x">x</a>', [{ url: "https://exemplo.com/x", edition: "260213" }], both);
    assert.deepEqual(r.undecided, []);
  });
});
