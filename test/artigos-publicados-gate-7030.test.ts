/**
 * Artigos Especiais publicados (#7030): o teaser estático nunca entrega o
 * conteúdo pago, e o registro do gate cobre todos eles.
 *
 * O gerador dos artefatos saiu no #16524 (não há artigo novo): os arquivos
 * committed são a versão final, e este teste os confere contra a fonte em
 * `workers/artigos/articles-src/`. Edição num artigo publicado é feita à mão
 * nos três arquivos (fonte, teaser, `.generated.ts`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { GATED_ARTICLES } from "../workers/artigos/src/gated-articles.ts";

const WORKER = resolve(import.meta.dirname, "..", "workers", "artigos");
const MARKER = "<!-- ESPECIAL:GATE_CUT -->";
const read = (...p: string[]) => readFileSync(resolve(WORKER, ...p), "utf8").replace(/\r\n/g, "\n");
const paragraphs = (html: string) =>
  [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map((m) => m[1].trim()).filter((t) => t.length > 80);

describe("registro do gate cobre os artigos publicados", () => {
  it("cada pasta public/{ano}/{slug}/ e cada articles-src está em GATED_ARTICLES", () => {
    const published = readdirSync(resolve(WORKER, "public"), { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d{4}$/.test(d.name))
      .flatMap((y) => readdirSync(resolve(WORKER, "public", y.name)).map((slug) => `${y.name}/${slug}`))
      .sort();
    assert.deepEqual(GATED_ARTICLES.map((a) => `${a.year}/${a.slug}`).sort(), published);
    assert.deepEqual(
      readdirSync(resolve(WORKER, "articles-src")).sort(),
      GATED_ARTICLES.map((a) => `${a.slug}.html`).sort(),
    );
  });
});

describe("capa dos artigos publicados", () => {
  it("cada artigo gateado tem public/{ano}/{slug}/capa.jpg", () => {
    for (const a of GATED_ARTICLES) {
      const capa = resolve(WORKER, "public", a.year, a.slug, "capa.jpg");
      assert.ok(existsSync(capa), `${capa} ausente`);
    }
  });
});

describe("teaser publicado não vaza o conteúdo pago", () => {
  for (const a of GATED_ARTICLES) {
    it(a.slug, () => {
      const source = read("articles-src", `${a.slug}.html`);
      const cut = source.indexOf(MARKER);
      assert.ok(cut > 0, "marcador de corte ausente na fonte");
      const teaserPath = resolve(WORKER, "public", a.year, a.slug, "index.html");
      assert.ok(existsSync(teaserPath));
      const teaser = read("public", a.year, a.slug, "index.html");
      assert.match(teaser, /id="especial-gate-cta"/);
      // Um infográfico da abertura pode se repetir depois do corte (o-agente):
      // o que já é público na fonte não conta como pago.
      const open = source.slice(0, cut);
      const paid = paragraphs(source.slice(cut)).filter((p) => !open.includes(p));
      assert.ok(paid.length > 0, "nenhum parágrafo pago encontrado na fonte");
      for (const p of paid) {
        assert.ok(!teaser.includes(p), `parágrafo pago no teaser: ${p.slice(0, 80)}`);
        assert.ok(a.fullHtml.replace(/\r\n/g, "\n").includes(p), "conteúdo completo sem parágrafo pago");
      }
      for (const p of paragraphs(open)) assert.ok(teaser.includes(p), "abertura ausente do teaser");
    });
  }
});
