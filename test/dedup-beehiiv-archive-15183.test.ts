/**
 * test/dedup-beehiiv-archive-15183.test.ts (#15183, resíduo da PR #15234)
 *
 * Decisão do editor (briefing 261210c): dedup de URL contra TODO o histórico
 * publicado; item de data não verificável NÃO é descartado por isso. As pastas
 * locais começam em 260417; as edições anteriores (desde 2025) só existem no
 * arquivo Beehiiv (`data/beehiiv-cache/posts`). Este teste cobre a leitura do
 * arquivo e o dedup ponta a ponta com um link de 2025 voltando com data
 * inventada (`date_unverified`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  readBeehiivPostUrls,
  beehiivPostAammdd,
  extractBeehiivArchiveUrlsBeforeWindow,
} from "../scripts/lib/beehiiv-archive-urls.ts";
import { canonicalize } from "../scripts/lib/url-utils.ts";

const OLD_LINK = "https://openai.com/index/vijaye-raji-to-become-cto-of-applications-with-acquisition-of-statsig/";
const SLUG = "openai-anuncia-controles-parentais-para-chatgpt";

/**
 * Recorte do HTML real do post de 04/09/2025 (UTM do próprio envio + rodapé).
 * Desde o #15352 só o link do ITEM entra; o Statsig segue o formato de lista
 * de 2025 ("título - <a>fonte</a>").
 */
const WEB_HTML = [
  '<p><span><a href="https://diaria.beehiiv.com/authors/angelo-pixel">Angelo Pixel</a></span></p>',
  `<ul><li><p>OpenAI adquire Statsig por US$ 1,1 bilhão para acelerar desenvolvimento de produtos - <a class="link" href="${OLD_LINK}?utm_source=diar.ia.br&amp;utm_medium=newsletter&amp;utm_campaign=${SLUG}">OpenAI</a></p></li>`,
  '<li><p><a class="link" href="https://www.midoo.ai/?utm_source=diar.ia.br&amp;utm_medium=newsletter">Midoo</a></p></li></ul>',
  '<p><a href="https://apoia.se/diaria">Apoie</a></p>',
  '<p><a href="https://diar.ia.br/?utm_source=rodape">diar.ia.br</a></p>',
].join("\n");

function post(overrides: Record<string, unknown> = {}) {
  return {
    id: "post_x",
    slug: SLUG,
    status: "confirmed",
    publish_date: 1756994383, // 2025-09-04 BRT
    content: { free: { web: WEB_HTML, email: "" } },
    ...overrides,
  };
}

describe("#15183 — arquivo Beehiiv", () => {
  it("readBeehiivPostUrls: link do item sem UTM; hosts próprios fora", () => {
    const urls = readBeehiivPostUrls(post());
    assert.ok(urls.includes(canonicalize(OLD_LINK)));
    assert.ok(urls.includes(canonicalize("https://www.midoo.ai/")));
    assert.ok(!urls.some((u) => /beehiiv\.com|apoia\.se|diar\.ia\.br/.test(u)), urls.join("\n"));
  });

  it("data: override por slug vence o publish_date (#4796)", () => {
    assert.equal(beehiivPostAammdd(post(), {}), "250904");
    assert.equal(beehiivPostAammdd(post(), { [SLUG]: "2025-08-30" }), "250830");
    assert.equal(beehiivPostAammdd(post({ publish_date: null }), {}), null);
  });

  it("extractBeehiivArchiveUrlsBeforeWindow: janela, status e arquivo ilegível", () => {
    const dir = mkdtempSync(join(tmpdir(), "beehiiv-15183-"));
    try {
      writeFileSync(join(dir, "post_a.json"), JSON.stringify(post()));
      // dentro da janela de 30 dias da 261210: fica com as regras do #9955
      writeFileSync(
        join(dir, "post_b.json"),
        JSON.stringify(post({ slug: "recente", publish_date: Date.UTC(2026, 11, 1, 12) / 1000, content: { free: { web: '<a href="https://example.com/recente">r</a>' } } })),
      );
      writeFileSync(join(dir, "post_c.json"), JSON.stringify({ data: post({ slug: "rascunho", status: "draft", content: { free: { web: '<a href="https://example.com/rascunho">d</a>' } } }) }));
      writeFileSync(join(dir, "post_d.json"), "{não é json");
      writeFileSync(join(dir, "index.json"), "[]");
      const map = extractBeehiivArchiveUrlsBeforeWindow(dir, 30, "261210", {});
      assert.equal(map.get(canonicalize(OLD_LINK)), "250904");
      assert.equal(map.has(canonicalize("https://example.com/recente")), false);
      assert.equal(map.has(canonicalize("https://example.com/rascunho")), false);
      assert.equal(extractBeehiivArchiveUrlsBeforeWindow(dir, 30, undefined, {}).size, 0);
      assert.equal(extractBeehiivArchiveUrlsBeforeWindow(join(dir, "nao-existe"), 30, "261210", {}).size, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI ponta a ponta: link de 2025 com data inventada sai; item novo de data não verificável fica", () => {
    const root = mkdtempSync(join(tmpdir(), "dedup-15183b-"));
    try {
      const postsDir = join(root, "beehiiv-cache", "posts");
      mkdirSync(postsDir, { recursive: true });
      writeFileSync(join(postsDir, "post_a.json"), JSON.stringify(post()));
      const past = join(root, "past-editions.md");
      writeFileSync(past, '## 2026-12-09 — "y"\n\nLinks usados:\n- https://example.com/da-semana\n');
      const stale = {
        url: OLD_LINK,
        title: "Vijaye Raji to become CTO of Applications with acquisition of Statsig",
        date: "2026-12-09",
        date_unverified: true,
        verify_verdict: "uncertain",
      };
      // decisão do editor: data não verificável sozinha não descarta
      const fresh = {
        url: "https://openai.com/index/algo-novo-de-hoje/",
        title: "Introducing algo novo",
        date: "2026-12-09",
        date_unverified: true,
        verify_verdict: "uncertain",
      };
      const articles = join(root, "articles.json");
      writeFileSync(articles, JSON.stringify([stale, fresh]));
      const out = join(root, "out.json");
      const r = spawnSync(
        process.execPath,
        [
          "--import", "tsx", resolve("scripts/dedup.ts"),
          "--articles", articles, "--past-editions", past, "--editions-dir", join(root, "editions"),
          "--current-edition", "261210", "--log-root-dir", root, "--out", out,
        ],
        { encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      const res = JSON.parse(readFileSync(out, "utf8"));
      const keptUrls = res.kept.map((a: { url: string }) => a.url);
      assert.ok(!keptUrls.includes(OLD_LINK), `link de 2025 não deveria sobreviver; stderr: ${r.stderr}`);
      assert.ok(keptUrls.includes(fresh.url), "item de data não verificável e nunca publicado fica");
      assert.ok(
        res.removed.some((x: { url: string; dedup_note: string }) => x.url === OLD_LINK && /250904/.test(x.dedup_note)),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
