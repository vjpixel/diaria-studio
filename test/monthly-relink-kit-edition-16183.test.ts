/**
 * #16183: o relink dos destaques da mensal (#4048) resolvia a URL da edição só
 * pelo índice congelado da Beehiiv; as edições que saem pelo Kit nunca estavam
 * lá e o relink zerou (2610-11 e 2611-12). A URL passa a sair do registro da
 * página publicada (`_internal/site-page-published.json`), com o índice como
 * fallback. Só diretório temporário: nada toca `data/` real nem a rede.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editionPageUrl, makeSitePageUrlResolver, sitePageClaimedSlug, sitePageSlugFromState } from "../scripts/lib/edition-page-url.ts";
import {
  makeEditionUrlResolver,
  relinkHealthWarning,
  relinkMonthlyEditionHtml,
} from "../scripts/monthly-relink-to-diaria.ts";
import { buildRelinkedContentAliases } from "../scripts/lib/mensal/monthly-link-sections.ts";
import { previousHtmlRegressions } from "../scripts/lib/mensal/monthly-preview-strict.ts";
import { runMonthlyPreview, type PreviewDeps } from "../scripts/monthly-preview-cloudflare.ts";

const KIT_ED = "261103"; // só existe no Kit: nada no índice da Beehiiv
const KIT_SLUG = "so-o-claude-opus-5-5-supera-a-ia-aberta-da-mistral-no-teste";
const SRC = "https://exame.com.br/ia/materia-do-kit";

const PAGE_OK = { published: true, merged: true, status: "merged", slug: KIT_SLUG, last_published: { slug: KIT_SLUG }, published_slugs: [KIT_SLUG] };

function setup(opts: { states?: Record<string, unknown>; index?: unknown; flat?: string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "relink-16183-"));
  for (const [ed, st] of Object.entries(opts.states ?? { [KIT_ED]: PAGE_OK })) {
    const base = opts.flat?.includes(ed) ? join(root, "data/editions", ed) : join(root, "data/editions", ed.slice(0, 4), ed);
    mkdirSync(join(base, "_internal"), { recursive: true });
    writeFileSync(join(base, "_internal", "site-page-published.json"), JSON.stringify(st));
  }
  if (opts.index !== undefined) {
    mkdirSync(join(root, "data/beehiiv-cache/posts"), { recursive: true });
    writeFileSync(join(root, "data/beehiiv-cache/posts/index.json"), typeof opts.index === "string" ? opts.index : JSON.stringify(opts.index));
  }
  const dir = join(root, "data/monthly/2611-12");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "_internal/raw-destaques.json"), JSON.stringify({ destaques: [{ edition: KIT_ED, url: SRC, beehiiv_post_id: "" }] }));
  return { root, dir };
}
const HTML = `<p><a href="${SRC}?utm_source=clarice&amp;utm_campaign=clarice-2611-12-x">a matéria citada pelo destaque</a></p>`;

describe("#16183 sitePageSlugFromState: só página que está no ar", () => {
  it("publicada e mergeada: slug vigente", () => assert.equal(sitePageSlugFromState(PAGE_OK), KIT_SLUG));
  it("republicação com slug trocado: vale o `slug` do registro, não o histórico", () => {
    const st = { ...PAGE_OK, slug: "titulo-novo", last_published: { slug: "titulo-novo" }, published_slugs: [KIT_SLUG, "titulo-novo"] };
    assert.equal(sitePageSlugFromState(st), "titulo-novo");
  });
  it("published:false (tentativa falhou) → null", () => assert.equal(sitePageSlugFromState({ ...PAGE_OK, published: false }), null));
  it("PR da página aberto (merged:false, caso 261104) → null: o link daria 404", () => {
    assert.equal(sitePageSlugFromState({ ...PAGE_OK, merged: false, status: "open" }), null);
  });
  it("registro antigo, sem `merged`: published:true já valia como no ar", () => {
    assert.equal(sitePageSlugFromState({ published: true, slug: "edicao-antiga" }), "edicao-antiga");
  });
  it("sem slug, slug com caracteres inválidos, lixo → null", () => {
    assert.equal(sitePageSlugFromState({ published: true, merged: true }), null);
    assert.equal(sitePageSlugFromState({ published: true, merged: true, slug: "../x?y" }), null);
    assert.equal(sitePageSlugFromState(null), null);
    assert.equal(sitePageSlugFromState("x"), null);
  });
});

describe("#16183 makeSitePageUrlResolver", () => {
  it("layout nested, e flat legado", () => {
    const s = setup({ states: { [KIT_ED]: PAGE_OK, "261104": { ...PAGE_OK, slug: "flat-slug" } }, flat: ["261104"] });
    const r = makeSitePageUrlResolver(s.root);
    assert.equal(r(KIT_ED), editionPageUrl(KIT_SLUG));
    assert.equal(r("261104"), "https://diar.ia.br/p/flat-slug");
    rmSync(s.root, { recursive: true, force: true });
  });
  it("sem registro, edição malformada ou JSON ilegível → null (ilegível avisa)", () => {
    const s = setup();
    const bad = join(s.root, "data/editions/2611/261105/_internal");
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, "site-page-published.json"), "{nao-json");
    const msgs: string[] = [];
    const r = makeSitePageUrlResolver(s.root, (m) => msgs.push(m));
    assert.equal(r("261199"), null);
    assert.equal(r("abc"), null);
    assert.equal(r("261105"), null);
    assert.equal(msgs.length, 1);
    rmSync(s.root, { recursive: true, force: true });
  });
});

describe("#16183 registro defasado: a página no repo é a prova", () => {
  const repoWith = (slugs: string[]): string => {
    const repo = mkdtempSync(join(tmpdir(), "repo-16183-"));
    for (const sl of slugs) {
      mkdirSync(join(repo, "workers/site/public/p", sl), { recursive: true });
      writeFileSync(join(repo, "workers/site/public/p", sl, "index.html"), "<html></html>");
    }
    return repo;
  };
  const resolveWith = (state: unknown, repo: string): string | null => {
    const s = setup({ states: { [KIT_ED]: state } });
    try { return makeSitePageUrlResolver(s.root, undefined, repo)(KIT_ED); } finally { rmSync(s.root, { recursive: true, force: true }); }
  };
  it("sitePageClaimedSlug: slug válido, confirmado ou não", () => {
    assert.equal(sitePageClaimedSlug({ published: false, slug: "a-b" }), "a-b");
    assert.equal(sitePageClaimedSlug({ slug: "../x" }), null);
  });
  it("merged:false com o arquivo da página no repo → URL", () => {
    const repo = repoWith([KIT_SLUG]);
    assert.equal(resolveWith({ ...PAGE_OK, merged: false, status: "open" }, repo), editionPageUrl(KIT_SLUG));
    rmSync(repo, { recursive: true, force: true });
  });
  it("merged:false SEM o arquivo → null", () => {
    const repo = repoWith([]);
    assert.equal(resolveWith({ ...PAGE_OK, merged: false, status: "open" }, repo), null);
    rmSync(repo, { recursive: true, force: true });
  });
  it("published:false com o arquivo → URL; sem o arquivo → null", () => {
    const com = repoWith([KIT_SLUG]);
    const sem = repoWith([]);
    assert.equal(resolveWith({ ...PAGE_OK, published: false }, com), editionPageUrl(KIT_SLUG));
    assert.equal(resolveWith({ ...PAGE_OK, published: false }, sem), null);
    for (const r of [com, sem]) rmSync(r, { recursive: true, force: true });
  });
  it("registro confirmado vale sem exigir o arquivo", () => {
    const repo = repoWith([]);
    assert.equal(resolveWith(PAGE_OK, repo), editionPageUrl(KIT_SLUG));
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("#16183 makeEditionUrlResolver: precedência", () => {
  const idx = [{ id: "post_aaaaaaaa-1", web_url: "https://diaria.beehiiv.com/p/slug-beehiiv", publish_date: Date.UTC(2026, 10, 3, 12) / 1000 }];
  it("registro da página vence o índice da Beehiiv", () => {
    const r = makeEditionUrlResolver(idx, new Map(), () => "https://diar.ia.br/p/da-pagina");
    assert.equal(r("261103"), "https://diar.ia.br/p/da-pagina");
  });
  it("sem registro, cai no índice (edições antigas), com o host canônico", () => {
    const r = makeEditionUrlResolver(idx, new Map(), () => null);
    assert.equal(r("261103"), "https://diar.ia.br/p/slug-beehiiv");
  });
  it("sem o 3º argumento, comportamento anterior", () => {
    assert.equal(makeEditionUrlResolver(idx, new Map())("261103"), "https://diar.ia.br/p/slug-beehiiv");
  });
});

describe("#16183 relinkMonthlyEditionHtml: edição que só existe no Kit", () => {
  it("reescreve para a página da edição, SEM índice da Beehiiv (antes: lançava)", () => {
    const s = setup(); // sem index.json
    const r = relinkMonthlyEditionHtml(HTML, s.dir, s.root);
    assert.equal(r.relinked, 1);
    assert.match(r.html, new RegExp(`href="https://diar\\.ia\\.br/p/${KIT_SLUG}\\?utm_source=clarice&amp;utm_medium=email&amp;utm_campaign=clarice-2611-12&amp;utm_term=a-materia-citada-pelo-destaque"`));
    assert.equal(r.semUrlEdicao, 0);
    rmSync(s.root, { recursive: true, force: true });
  });
  it("índice presente mas SEM a edição do Kit: continua reescrevendo", () => {
    const s = setup({ index: [{ id: "post_zzzzzzzz-1", web_url: "https://diaria.beehiiv.com/p/outra", publish_date: Date.UTC(2026, 0, 5, 12) / 1000 }] });
    assert.equal(relinkMonthlyEditionHtml(HTML, s.dir, s.root).relinked, 1);
    rmSync(s.root, { recursive: true, force: true });
  });
  it("página fora do ar (PR aberto) e sem índice: NÃO reescreve, conta como sem URL e registra a edição", () => {
    const s = setup({ states: { [KIT_ED]: { ...PAGE_OK, slug: "slug-que-nao-existe-no-repo-16183", merged: false, status: "open" } } });
    const r = relinkMonthlyEditionHtml(HTML, s.dir, s.root);
    assert.equal(r.relinked, 0);
    assert.equal(r.semUrlEdicao, 1);
    assert.deepEqual(r.edicoesSemUrl, [KIT_ED]);
    assert.ok(r.html.includes(SRC), "o link do veículo fica como estava");
    rmSync(s.root, { recursive: true, force: true });
  });
  it("índice ilegível não derruba o relink: vira nota", () => {
    const s = setup({ index: "{quebrado" });
    const r = relinkMonthlyEditionHtml(HTML, s.dir, s.root);
    assert.equal(r.relinked, 1);
    assert.match(r.resolverNotes.join(" "), /ilegível/);
    rmSync(s.root, { recursive: true, force: true });
  });
  it("buildRelinkedContentAliases (#4405) usa a mesma resolução, também sem índice", () => {
    const s = setup();
    const aliases = buildRelinkedContentAliases([SRC], s.dir, s.root);
    assert.equal(aliases.get(SRC), editionPageUrl(KIT_SLUG));
    rmSync(s.root, { recursive: true, force: true });
  });
});

describe("#16183 buildRelinkedContentAliases: notas viram console.warn (promessa do #4405)", () => {
  const capture = (fn: () => Map<string, string>): { aliases: Map<string, string>; warns: string[] } => {
    const orig = console.warn;
    const warns: string[] = [];
    console.warn = (m: unknown) => { warns.push(String(m)); };
    try { return { aliases: fn(), warns }; } finally { console.warn = orig; }
  };
  it("índice quebrado + registro de página: alias resolvido E warn emitido", () => {
    const s = setup({ index: "{quebrado" });
    const { aliases, warns } = capture(() => buildRelinkedContentAliases([SRC], s.dir, s.root));
    assert.equal(aliases.get(SRC), editionPageUrl(KIT_SLUG));
    assert.equal(warns.length, 1);
    assert.match(warns[0], /ilegível/);
    rmSync(s.root, { recursive: true, force: true });
  });
  it("registro de página ilegível: warn (sem índice, o alias fica de fora)", () => {
    const s = setup({ states: { [KIT_ED]: PAGE_OK } });
    writeFileSync(join(s.root, "data/editions/2611", KIT_ED, "_internal/site-page-published.json"), "{nao-json");
    const { aliases, warns } = capture(() => buildRelinkedContentAliases([SRC], s.dir, s.root));
    assert.equal(aliases.size, 0);
    assert.match(warns.join(" "), /registro da página.*ilegível/);
    rmSync(s.root, { recursive: true, force: true });
  });
  it("índice ausente: sem warn", () => {
    const s = setup();
    const { aliases, warns } = capture(() => buildRelinkedContentAliases([SRC], s.dir, s.root));
    assert.equal(aliases.size, 1);
    assert.deepEqual(warns, []);
    rmSync(s.root, { recursive: true, force: true });
  });
});

describe("#16183 relinkHealthWarning", () => {
  it("zerou com destaque mapeável → aviso com as edições", () => {
    const w = relinkHealthWarning({ relinked: 0, semUrlEdicao: 9, edicoesSemUrl: ["261103", "261104"] }, ["índice ausente"]);
    assert.match(w ?? "", /ZEROU/);
    assert.match(w ?? "", /261103, 261104/);
    assert.match(w ?? "", /índice ausente/);
  });
  it("quase zerou (menos da metade) → aviso", () => {
    assert.match(relinkHealthWarning({ relinked: 2, semUrlEdicao: 7, edicoesSemUrl: ["261103"] }) ?? "", /quase zerou \(2 de 9\)/);
  });
  it("metade ou mais reescrita, ou nenhum destaque mapeável → sem aviso", () => {
    assert.equal(relinkHealthWarning({ relinked: 5, semUrlEdicao: 5, edicoesSemUrl: [] }), null);
    assert.equal(relinkHealthWarning({ relinked: 0, semUrlEdicao: 0, edicoesSemUrl: [] }), null);
  });
});

describe("#16183 runMonthlyPreview: o aviso chega no resultado, e o modo estrito não reprova por relink maior", () => {
  const DRAFT = "**DESTAQUE 1 | A**\n\nTexto um.\n\n---\n\n**DESTAQUE 2 | B**\n\nTexto dois.\n\n---\n\n**DESTAQUE 3 | C**\n\nTexto tres.\n\n---\n\n**É IA?**\n\nLegenda.\n";
  const deps = (relink: PreviewDeps["relink"]): PreviewDeps => ({
    uploadEia: async () => ({}), uploadDestaques: async () => ({}), uploadLivros: async () => undefined,
    fetchPrevResultLine: async () => null, relink,
  });
  const base = { campaign: "c", log: [], skipped: [], servico: 0, naoMapeado: 0, beehiivNormalizados: 0, pollNormalizados: 0, ctaSuffixRemovidos: 0, ambiguous: [] };
  const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
    const o = console.error; console.error = () => {};
    try { return await fn(); } finally { console.error = o; }
  };

  it("relink zerado com destaques mapeáveis: ok, e `warnings` traz o aviso", async () => {
    const s = setup();
    writeFileSync(join(s.dir, "draft.md"), DRAFT);
    const r = await quiet(() => runMonthlyPreview({
      cycle: "2611-12", monthlyDir: s.dir, root: s.root, dryRun: true,
      deps: deps((html) => ({ ...base, html, relinked: 0, semUrlEdicao: 9, edicoesSemUrl: [KIT_ED], resolverNotes: [] })),
    }));
    assert.equal(r.ok, true);
    assert.match(r.warnings.join(" | "), /ZEROU/);
    rmSync(s.root, { recursive: true, force: true });
  });

  it("relink saudável: sem aviso", async () => {
    const s = setup();
    writeFileSync(join(s.dir, "draft.md"), DRAFT);
    const r = await quiet(() => runMonthlyPreview({
      cycle: "2611-12", monthlyDir: s.dir, root: s.root, dryRun: true,
      deps: deps((html) => ({ ...base, html, relinked: 9, semUrlEdicao: 0, edicoesSemUrl: [], resolverNotes: [] })),
    }));
    assert.deepEqual(r.warnings, []);
    rmSync(s.root, { recursive: true, force: true });
  });

  it("modo estrito: HTML novo com MAIS links /p/ que o do ar não reprova (previousHtmlRegressions)", () => {
    const link = (n: number) => `<a href="https://diar.ia.br/p/${KIT_SLUG}-${n}?utm_term=t${n}">x</a>`;
    const noAr = link(1);
    const novo = link(1) + link(2) + link(3);
    assert.deepEqual(previousHtmlRegressions(noAr, novo), []);
    assert.deepEqual(previousHtmlRegressions("<html>sem links</html>", novo), []);
    assert.match(previousHtmlRegressions(novo, noAr).join(), /relink falhou/, "perder links continua reprovando");
  });
});
