import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildLocalSocialImageMap, buildSocialPreviewHtml } from "../scripts/studio-ui/studio-review.ts";

const SLOTS = ["p1", "p2", "p3", "cta"];

function withEdition(files: string[], fn: (html: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "preview-17904-"));
  try {
    const sections = [1, 2, 3].map((n) => `## d${n}\n\nLegenda ${n}.\n`).join("\n");
    writeFileSync(join(dir, "03-social.md"), `# Social\n\n${sections}`, "utf8");
    for (const f of files) writeFileSync(join(dir, f), "x");
    const res = buildSocialPreviewHtml(dir, "261230");
    assert.equal(res.ok, true);
    fn(res.html);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const src = (f: string) => `/api/editions/261230/image/${f}`;

describe("#17904 — preview social do Studio mostra o carrossel de D1/D2/D3", () => {
  const all = [1, 2, 3].flatMap((n) => [
    `04-d${n}-2x1.jpg`,
    `04-d${n}-4x5.jpg`,
    ...SLOTS.map((s) => `04-d${n}-carousel-${s}-4x5.jpg`),
  ]);

  it("inclui capa 4:5, 3 parágrafos e CTA dos três destaques", () => {
    withEdition(all, (html) => {
      for (const n of [1, 2, 3]) {
        assert.ok(html.includes(src(`04-d${n}-4x5.jpg`)), `capa d${n}`);
        for (const s of SLOTS) assert.ok(html.includes(src(`04-d${n}-carousel-${s}-4x5.jpg`)), `d${n} ${s}`);
      }
    });
  });

  it("mapeia a capa com seta (o flag fica desligado sob node:test)", () => {
    const dir = mkdtempSync(join(tmpdir(), "preview-17904-"));
    try {
      writeFileSync(join(dir, "04-d1-carousel-cover-4x5.jpg"), "x");
      const map = buildLocalSocialImageMap(dir, "261230");
      assert.deepEqual(map.d1_carousel_cover, {
        url: src("04-d1-carousel-cover-4x5.jpg"),
        filename: "04-d1-carousel-cover-4x5.jpg",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("slide faltando derruba só o carrossel daquele destaque", () => {
    withEdition(all.filter((f) => f !== "04-d2-carousel-p2-4x5.jpg"), (html) => {
      assert.ok(!html.includes(src("04-d2-carousel-p1-4x5.jpg")));
      assert.ok(html.includes(src("04-d2-4x5.jpg")));
      assert.ok(html.includes(src("04-d1-carousel-p1-4x5.jpg")));
    });
  });
});
