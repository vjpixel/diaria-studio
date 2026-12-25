/**
 * #16907: toda referência a /assets/comum/ numa página do site tem o arquivo.
 *
 * Arquivo separado e sem importar `site-shared-assets.ts` de propósito:
 * reverter o #16906 apaga a lib, o teste dele e a pasta `assets/comum`, mas as
 * edições publicadas depois continuam apontando para lá. Este teste sobrevive
 * ao revert e reprova o PR que apagaria os arquivos.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function missingRefs(publicDir: string): { pages: number; missing: string[] } {
  const htmls = readdirSync(publicDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".html"));
  const missing: string[] = [];
  for (const file of htmls) {
    const html = readFileSync(join(publicDir, file), "utf8");
    for (const [, name] of html.matchAll(/(?:href|src)="\/assets\/comum\/([^"?#]+)/g)) {
      if (!existsSync(join(publicDir, "assets", "comum", name))) missing.push(`${file}: ${name}`);
    }
  }
  return { pages: htmls.length, missing };
}

test("acervo do site: nenhuma página aponta para arquivo comum ausente (nunca apagar assets/comum)", () => {
  const { pages, missing } = missingRefs(join(import.meta.dirname, "..", "workers", "site", "public"));
  assert.ok(pages > 0, "nenhuma página encontrada");
  assert.deepEqual(missing, []);
});

test("detecta a referência órfã", () => {
  const dir = mkdtempSync(join(tmpdir(), "site-refs-16907-"));
  try {
    mkdirSync(join(dir, "p", "a"), { recursive: true });
    writeFileSync(join(dir, "p", "a", "index.html"), '<link rel="stylesheet" href="/assets/comum/x.css">');
    assert.equal(missingRefs(dir).missing.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
