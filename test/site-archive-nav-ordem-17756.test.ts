/**
 * #17756 — a nav entre edições segue a data de publicação, não a posição no
 * sitemap; a anterior só ganha "Próxima" quando a data da nova chega em BRT.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { orderByPublishDate, parseSitemapPageEntries, runBackfill, runSyncNav } from "../scripts/backfill-archive-page-links-seo.ts";
import { extractPageTitle, unescapeHtmlEntities } from "../scripts/lib/site-archive-page-backfill.ts";
import { navNextLinkText, navPrevLinkText, normalizeArrowsForSite } from "../scripts/lib/shared/arrow-glyph.ts";
import { buildSitePagePrBody, productionDeps, publishEditionSitePage } from "../scripts/publish-edition-site-page.ts";
import type { GhRunner, LockRunner } from "../scripts/publish-edition-site-page.ts";
import {
  checkArchiveIndexLinkConsistency,
  createPagePublishedAtResolver,
  requiredEditionDay,
} from "../scripts/lib/site-archive-index.ts";
import { ARCHIVE_NAV_NEXT_LABEL, ARCHIVE_NAV_PREV_LABEL, buildArchiveNeighborNavHtml } from "../scripts/lib/site-archive-pages.ts";
import { archiveRequirement } from "./_helpers/archive-requirement.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = "workers/site/public";
const url = (slug: string) => `https://diar.ia.br/p/${slug}`;

interface Nav { navs: number; prev: string[]; next: string[] }

function navLinks(html: string): Nav {
  const navs = html.match(/<nav class="archive-nav"[\s\S]*?<\/nav>/g) ?? [];
  const links = (rel: string) =>
    [...navs.join("").matchAll(new RegExp(`href="https://diar\\.ia\\.br/p/([^"]+)" rel="${rel}"`, "g"))].map((m) => m[1]);
  return { navs: navs.length, prev: links("prev"), next: links("next") };
}

/** #17760: o texto de cada link é o `<title>` (decodificado) da página de destino. */
function titleProblems(html: Map<string, string>): string[] {
  const problems: string[] = [];
  for (const [slug, page] of html) {
    const block = (page.match(/<nav class="archive-nav"[\s\S]*?<\/nav>/g) ?? []).join("");
    for (const [, to, rel, text] of block.matchAll(/href="https:\/\/diar\.ia\.br\/p\/([^"]+)" rel="(prev|next)">([\s\S]*?)<\/a>/g)) {
      const title = normalizeArrowsForSite(extractPageTitle(html.get(to) ?? "") ?? "");
      const expected =
        rel === "prev"
          ? navPrevLinkText(ARCHIVE_NAV_PREV_LABEL + title)
          : navNextLinkText(ARCHIVE_NAV_NEXT_LABEL + title);
      if (unescapeHtmlEntities(text) !== expected) problems.push(`título do link ${rel} de ${slug} não é o de ${to}`);
    }
  }
  return problems;
}

/** #17760: entidade que `unescapeHtmlEntities` não cobre passaria crua pelos dois lados da comparação. */
function titleEntityProblems(html: Map<string, string>): string[] {
  return [...html].flatMap(([slug, page]) => {
    const raw = page.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? "";
    const unknown = raw.match(/&(?!(?:quot|#39|lt|gt|amp);)(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/gi) ?? [];
    return unknown.map((e) => `<title> de ${slug} tem a entidade ${e}`);
  });
}

/**
 * Cadeia por "Anterior" sobre todas as edições; o "Próxima" que falta só passa
 * com a tolerância do índice do acervo (#8688/#8734): edição futura ou
 * publicada depois do último regen.
 */
function chainProblems(
  nav: Map<string, Nav>,
  date: Map<string, string>,
  todayBrt: string,
  lastRegenAt: string | null,
  publishedAt: (loc: string) => string | null,
  requiredDay: string = todayBrt, // #17760: o "Próxima" que falta usa este corte
): string[] {
  const problems: string[] = [];
  // #17760: "Próxima" nunca aponta para edição que ainda não saiu.
  for (const [slug, { next }] of nav) {
    for (const to of next) {
      if (date.get(to)! > todayBrt) problems.push(`"Próxima" de ${slug} é edição futura: ${to}`);
    }
  }
  const older = new Set([...nav.values()].flatMap((n) => n.prev));
  const newest = [...nav.keys()].filter((s) => !older.has(s));
  if (newest.length !== 1) return [`pontas mais novas: ${newest.join(", ")}`];
  const linked = new Set<string>();
  const seen = new Set<string>();
  let slug: string | undefined = newest[0];
  while (slug && !seen.has(slug)) {
    seen.add(slug);
    const { navs, prev, next }: Nav = nav.get(slug)!;
    if (navs !== 1 || prev.length > 1 || next.length > 1) problems.push(`nav malformada: ${slug}`);
    const before: string | undefined = prev[0];
    if (before) {
      if (date.get(before)! > date.get(slug)!) problems.push(`"Anterior" de ${slug} é mais nova`);
      const back = nav.get(before)?.next[0];
      if (back === slug) linked.add(slug);
      else if (back) problems.push(`"Próxima" de ${before} é ${back}, não ${slug}`);
    } else {
      linked.add(slug); // a mais antiga
    }
    slug = before;
  }
  if (seen.size !== nav.size) problems.push(`a cadeia passa por ${seen.size} de ${nav.size}`);
  const { missing } = checkArchiveIndexLinkConsistency(
    [...seen].map(url),
    (loc) => date.get(loc.slice(url("").length)) ?? null,
    (loc) => (linked.has(loc.slice(url("").length)) ? 1 : 0),
    requiredDay,
    lastRegenAt,
    publishedAt,
  );
  return [...problems, ...missing.map((loc) => `falta "Próxima" para ${loc}`)];
}

describe("#17756 — acervo real", () => {
  it("cadeia única, pares recíprocos e em ordem de data", () => {
    const entries = parseSitemapPageEntries(readFileSync(join(ROOT, PUBLIC, "sitemap.xml"), "utf8"));
    const html = new Map(
      entries.map((e) => [e.slug, readFileSync(join(ROOT, PUBLIC, "p", e.slug, "index.html"), "utf8")]),
    );
    const nav = new Map([...html].map(([slug, page]) => [slug, navLinks(page)]));
    const { today, requiredDay, lastRegenAt } = archiveRequirement(ROOT);
    const problems = chainProblems(
      nav,
      new Map(entries.map((e) => [e.slug, e.lastmod!])),
      today,
      lastRegenAt,
      createPagePublishedAtResolver(ROOT),
      requiredDay,
    );
    assert.deepEqual([...problems, ...titleEntityProblems(html), ...titleProblems(html)], []);
  });

  // #17760: template da nav mudado sem as páginas passaria na CI e só cairia às
  // 06:00, no teto do `check-regen-pages.sh`, segurando a home junto.
  it("o --sync-nav-only não mudaria mais páginas que o teto do regen", () => {
    const script = readFileSync(join(ROOT, ".github/scripts/check-regen-pages.sh"), "utf8");
    const max = Number(script.match(/^MAX=(\d+)$/m)![1]);
    const xml = readFileSync(join(ROOT, PUBLIC, "sitemap.xml"), "utf8");
    const { changed } = runSyncNav(join(ROOT, PUBLIC, "p"), xml, { dryRun: true });
    assert.ok(
      changed <= max,
      `${changed} páginas com a nav desatualizada (teto ${max}): rode ` +
        "`npx tsx scripts/backfill-archive-page-links-seo.ts --sync-nav-only` e commite as páginas",
    );
  });
});

describe("#17756 — tolerância do acervo até o regen", () => {
  const nav = (prev: string[], next: string[]): Nav => ({ navs: 1, prev, next });
  const pages = new Map([["a", nav([], ["b"])], ["b", nav(["a"], [])], ["c", nav(["b"], [])]]);
  const date = new Map([["a", "2026-12-24"], ["b", "2026-12-28"], ["c", "2026-12-29"]]);
  const publishedAt = () => "2026-12-28T21:00:00-03:00";
  const before = "2026-12-28T06:10:00-03:00";
  const afterRegen = "2026-12-29T06:10:00-03:00";

  it("véspera e dia do envio antes do regen: passa", () => {
    assert.deepEqual(chainProblems(pages, date, "2026-12-28", before, publishedAt), []);
    assert.deepEqual(chainProblems(pages, date, "2026-12-29", before, publishedAt), []);
  });
  it("depois do regen, sem o link: reprova", () => {
    assert.deepEqual(chainProblems(pages, date, "2026-12-29", afterRegen, publishedAt), [`falta "Próxima" para ${url("c")}`]);
  });
  it("#17760: regen falho, c entrou no commit do índice: passa até as 07:00", () => {
    const at = "2026-12-28T23:00:00-03:00";
    const run = (now: string) =>
      chainProblems(pages, date, "2026-12-29", at, () => at, requiredEditionDay(new Date(now)));
    assert.deepEqual(run("2026-12-29T02:00:00-03:00"), []);
    assert.deepEqual(run("2026-12-29T07:30:00-03:00"), [`falta "Próxima" para ${url("c")}`]);
  });
});

describe("#17760 — o teste do acervo acusa", () => {
  it('"Próxima" para edição futura', () => {
    const nav = new Map<string, Nav>([
      ["a", { navs: 1, prev: [], next: ["b"] }],
      ["b", { navs: 1, prev: ["a"], next: [] }],
    ]);
    const date = new Map([["a", "2026-12-28"], ["b", "2026-12-29"]]);
    const run = (today: string) => chainProblems(nav, date, today, null, () => null);
    assert.deepEqual(run("2026-12-28"), [`"Próxima" de a é edição futura: b`]);
    assert.deepEqual(run("2026-12-29"), []);
  });

  it("título de vizinho trocado, decodificando aspas e &", () => {
    const tricky = `IA "forte" & o d'Ávila <agora>`;
    const nav = buildArchiveNeighborNavHtml({ slug: "a", title: tricky });
    const a = `<title>IA &quot;forte&quot; &amp; o d&#39;Ávila &lt;agora&gt;</title>`;
    assert.deepEqual(titleProblems(new Map([["a", a], ["b", nav]])), []);
    assert.deepEqual(titleProblems(new Map([["a", "<title>Outro</title>"], ["b", nav]])), [
      "título do link prev de b não é o de a",
    ]);
  });
});

describe("#17760 — entidade no <title>", () => {
  it("acusa a que o decodificador não cobre", () => {
    assert.deepEqual(titleEntityProblems(new Map([["a", "<title>A &amp; &quot;B&quot; &#39; &lt;&gt; R&D</title>"]])), []);
    assert.deepEqual(titleEntityProblems(new Map([["a", "<title>d&#x27;A &nbsp;</title>"]])), [
      "<title> de a tem a entidade &#x27;",
      "<title> de a tem a entidade &nbsp;",
    ]);
  });
});

describe("#17760 — página sem <title> avisa", () => {
  it("runSyncNav, runBackfill e o CLI devolvem o slug", () => {
    const root = tmp("untitled");
    for (const [slug, html] of [["a", page("a", "2026-12-24", "")], ["muda", "<html><body>sem título</body></html>"]]) {
      mkdirSync(join(root, "p", slug), { recursive: true });
      writeFileSync(join(root, "p", slug, "index.html"), html, "utf8");
    }
    const sitemap = `<urlset>${["a", "muda"].map((s) => `<url><loc>${url(s)}</loc><lastmod>2026-12-24</lastmod></url>`).join("")}</urlset>`;
    writeFileSync(join(root, "sitemap.xml"), sitemap, "utf8");
    const pages = join(root, "p");
    assert.deepEqual(runSyncNav(pages, sitemap, { dryRun: true }).untitled, ["muda"]);
    assert.deepEqual(runBackfill(pages, sitemap, { dryRun: true }).pagesUntitled, ["muda"]);
    for (const mode of [["--sync-nav-only"], []]) {
      const r = spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/backfill-archive-page-links-seo.ts", ...mode, "--dry-run",
          "--pages-dir", pages, "--sitemap", join(root, "sitemap.xml")],
        { cwd: ROOT, encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /sem <title>, fora da cadeia: muda/);
    }
  });
});

describe("#17760 — corpo da PR de página", () => {
  it("diz que a nav das vizinhas espera a data", () => {
    assert.match(buildSitePagePrBody("x"), /só aponta para ela quando a data da edição já chegou/);
    assert.match(buildSitePagePrBody("x"), /se a data já chegou, a nav das edições vizinhas\)/); // #17824
  });
});

describe("#17756 — orderByPublishDate", () => {
  const same = (slug: string) => ({ slug, date: "2026-01-01" });
  it("empate: a nav gravada vale mais que a posição no sitemap", () => {
    const nav: Record<string, { prev?: string }> = { nova: { prev: "velha" } };
    assert.deepEqual(orderByPublishDate([same("nova"), same("velha")], (s) => nav[s] ?? {}), ["velha", "nova"]);
    // uma 3ª publicada no mesmo dia, ainda sem nav, entra como a mais nova
    assert.deepEqual(
      orderByPublishDate([same("nova"), same("velha"), same("x")], (s) => nav[s] ?? {}),
      ["velha", "nova", "x"],
    );
  });
  it("empate sem nav: a acrescentada depois é a mais nova", () => {
    assert.deepEqual(orderByPublishDate([same("a"), same("b")], () => ({})), ["a", "b"]);
  });
});

const cleanup: string[] = [];
after(() => cleanup.forEach((d) => rmSync(d, { recursive: true, force: true })));

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), `diaria-17756-${prefix}-`));
  cleanup.push(d);
  return d;
}

const git = (args: string[], cwd: string) =>
  execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");

const n = (slug: string) => ({ slug, title: `Edição ${slug}` });

function page(slug: string, date: string, nav: string): string {
  return (
    `<!doctype html><html lang="pt-BR"><head><title>Edição ${slug}</title>` +
    `<meta property="article:published_time" content="${date}"></head>` +
    `<body>${nav}<p>Corpo de ${slug}.</p></body></html>`
  );
}

const DATES: [string, string][] = [["antiga", "2026-12-24"], ["anterior", "2026-12-28"]];

/** Repo com 2 edições já ligadas entre si e a de 29/12 por publicar. */
function fixture() {
  const root = tmp("root");
  const pub = join(root, PUBLIC);
  const put = (rel: string, content: string) => {
    mkdirSync(dirname(join(pub, rel)), { recursive: true });
    writeFileSync(join(pub, rel), content, "utf8");
  };
  put("p/antiga/index.html", page("antiga", "2026-12-24", buildArchiveNeighborNavHtml(undefined, n("anterior"))));
  put("p/anterior/index.html", page("anterior", "2026-12-28", buildArchiveNeighborNavHtml(n("antiga"))));
  // Sitemap na ordem de publicação (a mais nova no fim), como em produção.
  put(
    "sitemap.xml",
    `<urlset>\n` +
      DATES.map(([s, d]) => `  <url>\n    <loc>${url(s)}</loc>\n    <lastmod>${d}</lastmod>\n  </url>\n`).join("") +
      `</urlset>\n`,
  );
  put("index.html", "home\n");

  git(["init", "-b", "master"], root);
  git(["config", "user.email", "test@example.com"], root);
  git(["config", "user.name", "Test"], root);
  git(["add", "-A"], root);
  git(["commit", "-m", "init"], root);
  const origin = join(tmp("origin"), "o.git");
  git(["clone", "--bare", root, origin], root);
  git(["remote", "add", "origin", origin], root);
  git(["fetch", "origin"], root);

  const edition = join(tmp("ed"), "261229");
  mkdirSync(join(edition, "_internal"), { recursive: true });
  writeFileSync(join(edition, "_internal", "newsletter-final.html"), "<html><body><p>Texto.</p></body></html>");
  writeFileSync(join(edition, "02-reviewed.md"), "TÍTULO\n\nEdição nova\n\nSUBTÍTULO\n\nSubtítulo\n");

  const gh: GhRunner = (args) => {
    if (args[0] === "pr" && args[1] === "list") return "[]\n";
    if (args[0] === "pr" && args[1] === "create") return "https://github.com/o/r/pull/1\n";
    return "";
  };
  const lock: LockRunner = () => ({ ok: true, stdout: "ok\n", stderr: "" });

  return {
    origin,
    root,
    publish(slug: string, todayBrt: string, previousSlug?: string) {
      const wt = join(tmp("wt"), "wt");
      const deps = productionDeps(root, git, gh, lock, () => {}, wt, () => ({ deferred: true }), 0, todayBrt);
      const r = publishEditionSitePage(edition, { ...deps, log: () => {} }, {
        slug,
        sitemap: `${PUBLIC}/sitemap.xml`,
        previous: previousSlug ? { slug: previousSlug } : null,
      });
      assert.equal(r.code, 0, JSON.stringify(r));
      return `site-publish/${slug}`;
    },
    changed: (branch: string) => git(["diff", "--name-only", "master", branch], origin).split("\n"),
    nav: (ref: string, slug: string) => navLinks(git(["show", `${ref}:${PUBLIC}/p/${slug}/index.html`], origin)),
    merge: (branch: string) => git(["update-ref", "refs/heads/master", `refs/heads/${branch}`], origin),
  };
}

const PAGE = (slug: string) => `${PUBLIC}/p/${slug}/index.html`;

describe("#17756 — publicação simulada (git real, gh e lock falsos)", () => {
  it("véspera: só a página nova; o regen do dia liga a anterior e não repete diff", () => {
    const f = fixture();
    const branch = f.publish("nova", "2026-12-28");
    assert.ok(f.changed(branch).includes(PAGE("nova")));
    assert.ok(!f.changed(branch).includes(PAGE("anterior")), "a véspera anunciou a edição nova");
    assert.ok(!f.changed(branch).includes(PAGE("antiga")));
    assert.deepEqual(f.nav(branch, "nova"), { navs: 1, prev: ["anterior"], next: [] });

    // regen sobre o master já com a PR mergeada
    f.merge(branch);
    const clone = join(tmp("regen"), "c");
    git(["clone", f.origin, clone], f.root);
    const dir = join(clone, PUBLIC);
    const sync = (todayBrt: string) =>
      runSyncNav(join(dir, "p"), readFileSync(join(dir, "sitemap.xml"), "utf8"), { todayBrt }).changed;
    assert.equal(sync("2026-12-28"), 0);
    assert.equal(sync("2026-12-29"), 1);
    assert.equal(sync("2026-12-29"), 0);
    assert.deepEqual(navLinks(readFileSync(join(dir, "p", "anterior", "index.html"), "utf8")), {
      navs: 1,
      prev: ["antiga"],
      next: ["nova"],
    });
  });

  it("publicada no dia: a anterior entra no mesmo commit; republicar não muda nada", () => {
    const f = fixture();
    const branch = f.publish("nova", "2026-12-29");
    assert.ok(f.changed(branch).includes(PAGE("anterior")));
    assert.ok(!f.changed(branch).includes(PAGE("antiga")));
    assert.equal(git(["rev-list", "--count", `master..${branch}`], f.origin).trim(), "1");
    assert.deepEqual(f.nav(branch, "anterior"), { navs: 1, prev: ["antiga"], next: ["nova"] });
    // o checkout compartilhado não é tocado
    assert.equal(git(["status", "--porcelain"], f.root), "");
    assert.ok(!existsSync(join(f.root, PUBLIC, "p", "nova")));

    f.merge(branch);
    f.publish("nova", "2026-12-29");
    assert.deepEqual(f.changed(branch).filter(Boolean), []);
    assert.deepEqual(readdirSync(join(f.root, PUBLIC, "p")).sort(), ["anterior", "antiga"]);
  });

  it("republicação de edição enviada com slug novo: a anterior troca o link no mesmo commit", () => {
    const f = fixture();
    f.merge(f.publish("nova", "2026-12-29"));
    const branch = f.publish("renomeada", "2026-12-29", "nova");
    assert.ok(f.changed(branch).includes(PAGE("anterior")));
    assert.deepEqual(f.nav(branch, "anterior"), { navs: 1, prev: ["antiga"], next: ["renomeada"] });
    assert.deepEqual(f.nav(branch, "renomeada"), { navs: 1, prev: ["anterior"], next: [] });
  });

  it("regen que não rodou: a publicação seguinte repõe o link que faltou", () => {
    const f = fixture();
    f.merge(f.publish("nova", "2026-12-28")); // "anterior" ficou sem "Próxima: nova"
    const branch = f.publish("seguinte", "2026-12-29", undefined);
    assert.deepEqual(f.nav(branch, "anterior").next, ["nova"]);
  });
});

describe("#17756 — regen-home.yml", () => {
  it("roda o --sync-nav-only e leva public/p no patch e no apply", () => {
    const wf = readFileSync(join(ROOT, ".github", "workflows", "regen-home.yml"), "utf8");
    assert.match(wf, /backfill-archive-page-links-seo\.ts --sync-nav-only/);
    assert.match(wf, /git add -- [^\n]*workers\/site\/public\/p\b/);
    assert.match(wf, /apply-bot-patch\.sh[\s\S]{0,300}workers\/site\/public\/p\n/);
  });
});
