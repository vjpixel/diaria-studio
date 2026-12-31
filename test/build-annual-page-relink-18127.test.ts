/**
 * test/build-annual-page-relink-18127.test.ts (#18127)
 *
 * A página web da anual publicava os links da fonte original: só o e-mail
 * passava pelo relink.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../scripts/build-annual-page.ts";

describe("build-annual-page — relink pra edição diária", () => {
  it("troca o link da fonte pela edição Kit, com UTM de página", async () => {
    const root = mkdtempSync(join(tmpdir(), "anual-page-18127-"));
    try {
      const annual = join(root, "data/annual/2026-janeiro");
      const beehiiv = join(root, "data/beehiiv-cache/posts");
      const kit = join(root, "data/kit-cache/broadcasts");
      for (const d of [join(annual, "_internal"), beehiiv, kit]) mkdirSync(d, { recursive: true });
      writeFileSync(
        join(annual, "draft.md"),
        ["**INTRO**", "", "Ano.", "", "**TEMA 1 | ENERGIA**", "", "Título", "", "Leia [a matéria](https://exemplo.com/materia-x).", ""].join("\n"),
      );
      writeFileSync(
        join(annual, "_internal/raw-destaques.json"),
        JSON.stringify({ destaques: [{ url: "https://exemplo.com/materia-x", edition: "261105" }] }),
      );
      // Forma do broadcast: https://developers.kit.com/api-reference/broadcasts/list-broadcasts
      // (mesmos campos gravados em data/kit-cache/broadcasts/).
      writeFileSync(
        join(kit, "1.json"),
        JSON.stringify({
          id: 1,
          subject: "Edição",
          status: "completed",
          public: true,
          public_url: "https://diariabr.kit.com/posts/edicao-x",
          published_at: "2026-11-05T09:00:00Z",
        }),
      );

      await main(["--slug", "2026-janeiro", "--out", "page.html"], root);

      const html = readFileSync(join(root, "page.html"), "utf8");
      assert.ok(
        html.includes(
          "https://diar.ia.br/p/edicao-x?utm_source=retrospectiva-anual-edicoes&amp;utm_medium=web&amp;utm_campaign=anual-2026-janeiro",
        ),
        html,
      );
      assert.ok(!html.includes("exemplo.com/materia-x"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
