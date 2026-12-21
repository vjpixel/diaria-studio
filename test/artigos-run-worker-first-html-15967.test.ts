/**
 * #15967 (decisão do editor, 20/12/2026): em workers/artigos, `run_worker_first`
 * vale só para as rotas de PÁGINA HTML, de modo que a coleta de page-usage
 * conte home e entidades por path sem invocar o Worker para assets.
 *
 * O avaliador abaixo segue a documentação oficial do Cloudflare Workers Static
 * Assets (https://developers.cloudflare.com/workers/static-assets/binding/):
 * `*` casa em profundidade, `!` é exceção, negativo vence positivo, o Worker
 * roda primeiro quando um positivo casa e nenhum negativo casa.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import { gatedArticlePaths } from "../workers/artigos/src/gated-articles.ts";

const WORKER_DIR = resolve(import.meta.dirname, "..", "workers", "artigos");
const PUBLIC_DIR = join(WORKER_DIR, "public");

function patterns(): string[] {
  const toml = readFileSync(join(WORKER_DIR, "wrangler.toml"), "utf8");
  const m = toml.match(/^run_worker_first\s*=\s*\[([\s\S]*?)\]/m);
  assert.ok(m, "run_worker_first ausente (ou `true`) em workers/artigos/wrangler.toml");
  return [...m[1].matchAll(/^\s*"([^"]+)"/gm)].map((x) => x[1]);
}

function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${esc}$`);
}

/** true quando o Worker roda ANTES do asset para este pathname. */
function runsWorkerFirst(pathname: string, list: string[]): boolean {
  const neg = list.filter((p) => p.startsWith("!")).map((p) => globToRegExp(p.slice(1)));
  const pos = list.filter((p) => !p.startsWith("!")).map(globToRegExp);
  if (neg.some((r) => r.test(pathname))) return false;
  return pos.some((r) => r.test(pathname));
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const f = join(dir, n);
    return statSync(f).isDirectory() ? walk(f) : [f];
  });
}

describe("#15967 workers/artigos: run_worker_first só nas rotas de página HTML", () => {
  const list = patterns();
  const files = walk(PUBLIC_DIR).map((f) => "/" + relative(PUBLIC_DIR, f).split(sep).join("/"));

  it("sintaxe: padrões começam com / ou !/ e cabem no limite de 100", () => {
    assert.ok(list.length <= 100, `${list.length} padrões (máx. 100)`);
    for (const p of list) assert.match(p, /^!?\//, `padrão inválido: ${p}`);
  });

  it("nenhum asset de public/ (não HTML) dispara o Worker", () => {
    const assets = files.filter((f) => !f.endsWith(".html"));
    assert.ok(assets.some((f) => f.endsWith("capa.jpg")), "esperava capas .jpg em public/");
    for (const f of assets) assert.equal(runsWorkerFirst(f, list), false, `asset ${f} invocaria o Worker`);
  });

  it("toda página HTML de public/ dispara o Worker, com e sem index.html e na raiz", () => {
    const pages = files.filter((f) => f.endsWith(".html"));
    assert.ok(pages.length > 10, "esperava home + artigos + entidades");
    for (const f of pages) {
      const dir = f.replace(/index\.html$/, "");
      const semBarra = dir.length > 1 ? dir.replace(/\/$/, "") : dir;
      for (const route of [f, dir, semBarra]) {
        assert.equal(runsWorkerFirst(route, list), true, `página ${route} não invocaria o Worker`);
      }
    }
  });

  it("robots.txt e sitemap.xml continuam estáticos", () => {
    assert.equal(runsWorkerFirst("/robots.txt", list), false);
    assert.equal(runsWorkerFirst("/sitemap.xml", list), false);
  });

  it("os caminhos dos artigos gateados seguem cobertos (o gate nunca fica morto)", () => {
    for (const p of gatedArticlePaths()) {
      assert.equal(runsWorkerFirst(p, list), true, `${p} (gate) não invocaria o Worker`);
      assert.ok(list.includes(p), `${p} sumiu da lista literal (guard #9226)`);
    }
  });

  it("capa de artigo gateado (asset) não passa pelo Worker", () => {
    assert.equal(runsWorkerFirst("/2026/o-agente/capa.jpg", list), false);
    assert.equal(runsWorkerFirst("/2026/o-agente/capa-quadrada.jpg", list), false);
  });
});
