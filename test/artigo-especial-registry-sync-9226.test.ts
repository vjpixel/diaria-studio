/**
 * test/artigo-especial-registry-sync-9226.test.ts (#9226)
 *
 * Um Artigo Especial gateado vive em 3 registros mantidos à mão:
 *   - `ARTICLES` (scripts/build-artigo-especial-teaser.ts)
 *   - `GATED_ARTICLES` (workers/artigos/src/gated-articles.ts)
 *   - `run_worker_first` (workers/artigos/wrangler.toml)
 * Se o toml deixar de rotear um artigo ao Worker, o Cloudflare serve o asset
 * estático antes do script e o gate nunca roda — conteúdo pago vaza sem
 * alarme. Desde o #15967 a lista tem `/*` e o wrangler recusa literal
 * redundante, então o terceiro registro é a REGRA EFETIVA: cada caminho de
 * `gatedArticlePaths()` precisa casá-la (não há mais literal por artigo).
 * Este teste amarra os registros e confere `public/{ano}/{slug}/capa.jpg`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { ARTICLES } from "../scripts/build-artigo-especial-teaser.ts";
import { GATED_ARTICLES, gatedArticlePaths } from "../workers/artigos/src/gated-articles.ts";
import { parseRunWorkerFirst, redundantPatterns, runsWorkerFirst } from "../scripts/lib/wrangler-run-worker-first.ts";

const WORKER_DIR = resolve(import.meta.dirname, "..", "workers", "artigos");

function runWorkerFirstPaths(): string[] {
  const toml = readFileSync(resolve(WORKER_DIR, "wrangler.toml"), "utf8");
  const list = parseRunWorkerFirst(toml);
  assert.ok(list, "run_worker_first ausente em workers/artigos/wrangler.toml");
  return list;
}

const key = (a: { slug: string; year: string }) => `${a.year}/${a.slug}`;

describe("#9226 — registros de Artigo Especial gateado em sincronia", () => {
  it("ARTICLES e GATED_ARTICLES têm os mesmos (ano, slug)", () => {
    assert.deepEqual(
      ARTICLES.map(key).sort(),
      GATED_ARTICLES.map(key).sort(),
    );
  });

  it("todo artigo gateado é roteado ao Worker pela regra efetiva do run_worker_first", () => {
    const list = runWorkerFirstPaths();
    // Protege contra lista vazia (o loop abaixo passaria sem verificar nada) e
    // contra `gatedArticlePaths()` deixar de gerar as 2 rotas por artigo.
    assert.ok(GATED_ARTICLES.length > 0, "esperava ao menos 1 artigo gateado");
    assert.deepEqual(
      gatedArticlePaths().sort(),
      GATED_ARTICLES.flatMap((a) => [`/${a.year}/${a.slug}/`, `/${a.year}/${a.slug}/index.html`]).sort(),
    );
    for (const p of gatedArticlePaths()) {
      assert.equal(runsWorkerFirst(p, list), true, `${p} serviria o asset sem passar pelo gate`);
    }
    // #15967: literal sob o `/*` quebra o deploy do wrangler.
    assert.deepEqual(redundantPatterns(list), []);
  });

  it("cada artigo gateado tem public/{ano}/{slug}/capa.jpg", () => {
    for (const a of GATED_ARTICLES) {
      const capa = resolve(WORKER_DIR, "public", a.year, a.slug, "capa.jpg");
      assert.ok(existsSync(capa), `${capa} ausente`);
    }
  });
});
