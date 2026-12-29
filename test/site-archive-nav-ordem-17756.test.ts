/**
 * #17756 — a nav entre edições segue a data de publicação, não a posição no
 * sitemap, e publicar uma edição atualiza a anterior no mesmo commit.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { orderByPublishDate, parseSitemapPageEntries } from "../scripts/backfill-archive-page-links-seo.ts";
import { productionDeps, publishEditionSitePage } from "../scripts/publish-edition-site-page.ts";
import type { GhRunner, LockRunner } from "../scripts/publish-edition-site-page.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = "workers/site/public";

function navLinks(html: string): { navs: number; prev: string[]; next: string[] } {
  const navs = html.match(/<nav class="archive-nav"[\s\S]*?<\/nav>/g) ?? [];
  const links = (rel: string) =>
    [...navs.join("").matchAll(new RegExp(`href="https://diar\\.ia\\.br/p/([^"]+)" rel="${rel}"`, "g"))].map((m) => m[1]);
  return { navs: navs.length, prev: links("prev"), next: links("next") };
}

describe("#17756 — acervo real", () => {
  it("cadeia única, pares recíprocos e em ordem de data", () => {
    const entries = parseSitemapPageEntries(readFileSync(join(ROOT, PUBLIC, "sitemap.xml"), "utf8"));
    const date = new Map(entries.map((e) => [e.slug, e.lastmod!]));
    const nav = new Map(
      entries.map((e) => [e.slug, navLinks(readFileSync(join(ROOT, PUBLIC, "p", e.slug, "index.html"), "utf8"))]),
    );
    const oldest = entries.filter((e) => nav.get(e.slug)!.prev.length === 0);
    assert.equal(oldest.length, 1, `sem "Anterior": ${oldest.map((e) => e.slug).join(", ")}`);
    assert.equal(date.get(oldest[0].slug), [...date.values()].sort()[0]);

    const seen = new Set<string>();
    let slug: string | undefined = oldest[0].slug;
    while (slug && !seen.has(slug)) {
      seen.add(slug);
      const { navs, prev, next }: ReturnType<typeof navLinks> = nav.get(slug)!;
      assert.equal(navs, 1, slug);
      assert.ok(prev.length <= 1 && next.length <= 1, slug);
      if (next[0]) {
        assert.deepEqual(nav.get(next[0])?.prev, [slug], `${next[0]} não volta para ${slug}`);
        assert.ok(date.get(next[0])! >= date.get(slug)!, `"Próxima" de ${slug} é mais antiga`);
      }
      slug = next[0];
    }
    assert.equal(seen.size, entries.length, "a cadeia não passa por todas as edições");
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

function page(slug: string, date: string, nav: string): string {
  return (
    `<!doctype html><html lang="pt-BR"><head><title>Edição ${slug}</title>` +
    `<meta property="article:published_time" content="${date}"></head>` +
    `<body>${nav}<p>Corpo de ${slug}.</p></body></html>`
  );
}

describe("#17756 — publicação simulada (git real, gh e lock falsos)", () => {
  it("a edição anterior ganha 'Próxima' no mesmo commit; republicar não muda nada", () => {
    const root = tmp("root");
    const pub = join(root, PUBLIC);
    const put = (rel: string, content: string) => {
      mkdirSync(dirname(join(pub, rel)), { recursive: true });
      writeFileSync(join(pub, rel), content, "utf8");
    };
    const nav = (rel: string, slug: string) =>
      `<nav class="archive-nav"><a href="https://diar.ia.br/p/${slug}" rel="${rel}">Edição ${slug}</a></nav>`;
    // Sitemap na ordem de publicação (a mais nova no fim), como em produção.
    put("p/antiga/index.html", page("antiga", "2026-12-24", nav("next", "anterior")));
    put("p/anterior/index.html", page("anterior", "2026-12-28", nav("prev", "antiga")));
    put(
      "sitemap.xml",
      `<urlset>\n` +
        [["antiga", "2026-12-24"], ["anterior", "2026-12-28"]]
          .map(([s, d]) => `  <url>\n    <loc>https://diar.ia.br/p/${s}</loc>\n    <lastmod>${d}</lastmod>\n  </url>\n`)
          .join("") +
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
    const publish = () => {
      const wt = join(tmp("wt"), "wt");
      const deps = productionDeps(root, git, gh, lock, () => {}, wt, () => ({ deferred: true }), 0);
      const r = publishEditionSitePage(edition, { ...deps, log: () => {} }, { slug: "nova", sitemap: `${PUBLIC}/sitemap.xml` });
      assert.equal(r.code, 0, JSON.stringify(r));
    };
    const branch = "site-publish/nova";
    const show = (slug: string) => git(["show", `${branch}:${PUBLIC}/p/${slug}/index.html`], origin);

    publish();
    const changed = git(["diff", "--name-only", "master", branch], origin).split("\n");
    assert.ok(changed.includes(`${PUBLIC}/p/nova/index.html`));
    assert.ok(changed.includes(`${PUBLIC}/p/anterior/index.html`), `commit sem a anterior: ${changed.join(", ")}`);
    assert.ok(!changed.includes(`${PUBLIC}/p/antiga/index.html`));
    assert.equal(git(["rev-list", "--count", `master..${branch}`], origin).trim(), "1");
    assert.deepEqual(navLinks(show("anterior")), { navs: 1, prev: ["antiga"], next: ["nova"] });
    assert.deepEqual(navLinks(show("nova")), { navs: 1, prev: ["anterior"], next: [] });
    // o checkout compartilhado não é tocado
    assert.equal(git(["status", "--porcelain"], root), "");
    assert.ok(!existsSync(join(pub, "p", "nova")));

    // republicação depois do merge
    git(["update-ref", "refs/heads/master", `refs/heads/${branch}`], origin);
    publish();
    assert.equal(git(["diff", "--name-only", "master", branch], origin), "");
    assert.deepEqual(readdirSync(join(pub, "p")).sort(), ["anterior", "antiga"]);
  });
});
