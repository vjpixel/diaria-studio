/**
 * #17734: toda página do site tem a tag viewport (e as de edição, o CSS de
 * celular). #17735: nenhum script de cadastro referenciado por página de edição
 * manda o e-mail puro ao dataLayer, e só esse campo mudou no rastreio.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { submitSignup } from "./_helpers/signup-submit.ts";
import { addMobileHead, fixNavOrder, patchSignupEmailHash } from "../scripts/migrate-p-viewport-email.ts";
import { buildArchivePageHtml, MOBILE_FIX_MARKER, MOBILE_FIX_STYLE, VIEWPORT_META } from "../scripts/lib/site-archive-pages.ts";
import { externalizeInlineBlocks } from "../scripts/lib/site-shared-assets.ts";
import { backfillArchivePageOnDisk } from "../scripts/lib/site-archive-page-backfill.ts";
import { injectSiteNavAfterBodyOpen } from "../scripts/lib/shared/site-nav.ts";

const PUBLIC = resolve(import.meta.dirname, "..", "workers/site/public");
const asset = (name: string) => readFileSync(resolve(PUBLIC, "assets/comum", name), "utf8");
const pages = readdirSync(resolve(PUBLIC, "p"))
  .map((slug) => ({ slug, file: resolve(PUBLIC, "p", slug, "index.html") }))
  .filter((p) => existsSync(p.file))
  .map((p) => ({ slug: p.slug, html: readFileSync(p.file, "utf8") }));

const FORM =
  '<form class="signup" action="https://eia.diar.ia.br/subscribe"><input type="email" name="email">' +
  '<input type="checkbox" name="optin"><button type="submit">Assinar</button><p class="signup-status"></p></form>';

/** Versão com e-mail puro → versão que as páginas usam. */
const VERSIONS: Array<[string, string]> = [
  ["1dbbdf657a63d5e7.js", "7ca7900ba024ee5f.js"],
  ["3995ebe8dc4ea766.js", "3c24fc37ef70cbea.js"],
  ["b0e852191d008229.js", "77b0c92c42213670.js"],
  ["cbde2e5c79922fc6.js", "3f2c6b3467b5345e.js"],
];

const RAW = " Fulana+Teste@Example.COM ";
const sha = (s: string) => createHash("sha256").update(s.trim().toLowerCase(), "utf8").digest("hex");

function signupScripts(): Set<string> {
  const names = new Set<string>();
  for (const { html } of pages) {
    for (const [, n] of html.matchAll(/<script src="\/assets\/comum\/([0-9a-f]+\.js)">/g)) {
      if (asset(n).includes("wireSignupForm")) names.add(n);
    }
  }
  return names;
}

describe("viewport e CSS de celular (#17734)", () => {
  it("toda página HTML do site tem a tag viewport", () => {
    const missing = (readdirSync(PUBLIC, { recursive: true }) as string[])
      .filter((f) => f.endsWith(".html"))
      .filter((f) => !/<meta[^>]+name=["']viewport["']/i.test(readFileSync(resolve(PUBLIC, f), "utf8")));
    assert.deepEqual(missing, []);
  });

  it("toda página de edição tem o CSS de celular, e o arquivo existe", () => {
    const { html: link, assets } = externalizeInlineBlocks(MOBILE_FIX_STYLE);
    for (const [name, content] of assets) assert.equal(asset(name), content);
    assert.deepEqual(pages.filter((p) => !p.html.includes(link)).map((p) => p.slug), []);
  });

  it("o gerador inclui os dois, sem duplicar viewport que já venha no HTML", () => {
    const post = (head: string) => ({
      slug: "x",
      title: "Título",
      status: "confirmed" as const,
      content: { free: { web: `<html><head>${head}</head><body><p>oi</p></body></html>` } },
    });
    for (const head of ["", VIEWPORT_META]) {
      const out = buildArchivePageHtml(post(head));
      assert.equal(out.match(/name="viewport"/g)?.length, 1);
      assert.ok(out.includes(MOBILE_FIX_STYLE));
    }
  });

  it("toda página de edição tem um só link do CSS de celular", () => {
    const wrong = pages.filter(({ html }) => {
      const links = [...html.matchAll(/href="\/assets\/comum\/([0-9a-f]+\.css)"/g)];
      return links.filter(([, name]) => asset(name).includes(MOBILE_FIX_MARKER)).length !== 1;
    });
    assert.deepEqual(wrong.map((p) => p.slug), []);
  });

  const none = () => undefined;

  it("addMobileHead é idempotente", () => {
    const once = addMobileHead('<head><meta charset="utf-8"></head>', none)!;
    assert.ok(once.includes(VIEWPORT_META));
    assert.equal(addMobileHead(once, none), once);
  });

  it("addMobileHead troca o link de uma versão anterior em vez de somar", () => {
    const current = addMobileHead('<head><meta charset="utf-8"></head>', none)!;
    const old = current.replace(/[0-9a-f]{16}\.css/, "aaaaaaaaaaaaaaaa.css");
    const other = '<link rel="stylesheet" href="/assets/comum/bbbbbbbbbbbbbbbb.css">';
    const cssOf = (n: string) => (n.startsWith("aaaa") ? `${MOBILE_FIX_MARKER} a{}` : "b{}");
    assert.equal(addMobileHead(old + other, cssOf), current + other);
  });

  it("addMobileHead devolve null sem o <meta charset> esperado", () => {
    assert.equal(addMobileHead("<head></head>", none), null);
  });
});

describe("menu do site antes da nav de edições (#17751)", () => {
  const order = (html: string) => [html.indexOf('<nav class="dnav"'), html.indexOf('<nav class="archive-nav"')];

  it("vale para todas as páginas de edição publicadas", () => {
    const wrong = pages.filter(({ html }) => {
      const [site, edition] = order(html);
      return edition >= 0 && (site < 0 || edition < site);
    });
    assert.deepEqual(wrong.map((p) => p.slug), []);
  });

  it("o backfill da edição nova põe a nav depois do menu que a página já tem", () => {
    const page = injectSiteNavAfterBodyOpen(
      '<html lang="pt-BR"><head><title>x</title></head><body><h1>x</h1></body></html>',
      { active: "edicoes" },
    );
    const { html } = backfillArchivePageOnDisk(page, { slug: "x", prev: { slug: "y", title: "Y" } });
    const [site, edition] = order(html);
    assert.ok(site >= 0 && edition > site, `menu em ${site}, nav de edições em ${edition}`);
  });

  it("fixNavOrder só troca a posição e é idempotente", () => {
    const menu = '<nav class="dnav" data-site-nav="global"><a>m</a></nav>';
    const edition = '<nav class="archive-nav"><a>a</a></nav>';
    const fixed = fixNavOrder(`<body>${edition}\n${menu}<h1></h1></body>`);
    assert.equal(fixed, `<body>\n${menu}${edition}<h1></h1></body>`);
    assert.equal(fixNavOrder(fixed), fixed);
  });
});

describe("e-mail no dataLayer das páginas de edição (#17735)", () => {
  it("todo script de cadastro referenciado manda o SHA-256 do e-mail normalizado", async () => {
    const scripts = signupScripts();
    assert.ok(scripts.size > 0);
    for (const name of scripts) {
      const { dataLayer } = await submitSignup(FORM, asset(name), RAW);
      assert.equal(dataLayer.length, 1, name);
      assert.equal(dataLayer[0].eventProps.email, sha(RAW), name);
    }
  });

  for (const [before, after] of VERSIONS) {
    it(`${before} → ${after}: só eventProps.email muda`, async () => {
      const a = await submitSignup(FORM, asset(before), RAW);
      const b = await submitSignup(FORM, asset(after), RAW);
      assert.equal(a.dataLayer[0].eventProps.email, RAW.trim());
      assert.deepEqual(b.sent, a.sent);
      const expected = structuredClone(a.dataLayer);
      expected[0].eventProps.email = sha(RAW);
      assert.deepEqual(b.dataLayer, expected);
    });

    it(`${after}: hash que falha não impede o cadastro nem vaza o e-mail`, async () => {
      // surrogate solto faz `encodeURIComponent` lançar dentro do hash
      const { sent, dataLayer, form } = await submitSignup(FORM, asset(after), "a\uD800@example.com");
      assert.equal(sent.length, 1);
      assert.equal(dataLayer[0].eventProps.email, undefined);
      assert.match(form.querySelector(".signup-status")!.textContent, /^Pronto/);
    });
  }

  it("patchSignupEmailHash é idempotente", () => {
    const once = patchSignupEmailHash(asset(VERSIONS[0][0]));
    assert.ok(once);
    assert.equal(patchSignupEmailHash(once), null);
  });
});
