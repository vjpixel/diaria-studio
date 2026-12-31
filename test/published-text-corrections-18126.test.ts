/**
 * #18126 / #18128: correções de fato em edições publicadas. O certo de cada par
 * aparecer na página commitada prova que o errado casou no texto real da edição.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PUBLISHED_TEXT_CORRECTIONS, correctPublishedPost } from "../scripts/lib/shared/edition-cache-reader.ts";
import { LEGACY_SLUG_CORRECTIONS } from "../scripts/lib/site-archive-pages.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8").normalize("NFC");
const entries = Object.entries(PUBLISHED_TEXT_CORRECTIONS);

const listingFiles = [
  ...readdirSync(join(ROOT, "workers/site/public/archive"), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".html"))
    .map((f) => `workers/site/public/archive/${f}`),
  ...readdirSync(join(ROOT, "workers/arquivo/src/hubs"))
    .filter((f) => f.endsWith(".generated.ts"))
    .map((f) => `workers/arquivo/src/hubs/${f}`),
  ...readdirSync(join(ROOT, "scripts/lib/hubs"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => `scripts/lib/hubs/${f}`),
  "scripts/lib/shared/titles-cache.json",
];

describe("correções de texto publicado (#18126, #18128)", () => {
  for (const [slug, pairs] of entries) {
    it(`${slug}: a página traz o texto certo e não o errado`, () => {
      const site = LEGACY_SLUG_CORRECTIONS[slug] ?? slug;
      const html = read("workers/site/public/p", site, "index.html");
      for (const [wrong, right] of pairs) {
        assert.ok(html.includes(right), `ausente: ${right}`);
        assert.ok(!html.includes(wrong), `sobrou: ${wrong}`);
      }
    });
  }

  it("listas, hubs e cache de títulos não trazem nenhum texto errado", () => {
    for (const file of listingFiles) {
      const text = read(file);
      for (const [, pairs] of entries) {
        for (const [wrong] of pairs) assert.ok(!text.includes(wrong), `${file}: ${wrong}`);
      }
    }
  });

  it("corrige o cache em NFC e em NFD, e reaplicar não acumula", () => {
    for (const [slug, pairs] of entries) {
      for (const form of ["NFC", "NFD"] as const) {
        for (const [wrong, right] of pairs) {
          const text = `a ${wrong} b`.normalize(form);
          const once = correctPublishedPost({ slug, subtitle: text, content: { free: { web: text } } });
          assert.equal(once.subtitle, `a ${right} b`);
          assert.equal(once.content.free.web, `a ${right} b`);
          assert.deepEqual(correctPublishedPost(once), once);
        }
      }
    }
  });
});
