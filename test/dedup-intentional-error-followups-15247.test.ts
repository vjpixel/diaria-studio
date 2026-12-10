import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeStage1 } from "../scripts/finalize-stage1.ts";
import { renderLine } from "../scripts/render-categorized-md.ts";
import { destaqueFromLocation } from "../scripts/lib/intentional-errors.ts";
import { checkIntentionalError } from "../scripts/lib/lint-checks/intentional-error.ts";

const OLD = "https://openai.com/index/introducing-gpt-6-sol-and-luna/";

describe("#15247 — follow-ups do #15183/#15192", () => {
  it("finalize-stage1 tira URL antiga introduzida após o dedup; submissão do editor fica marcada", () => {
    const art = (url: string, extra = {}) => ({ url, title: "Título de teste do item", ...extra });
    const { buckets } = finalizeStage1(
      { lancamento: [art(OLD)], radar: [art("https://a.com/x", { flag: "editor_submitted" })], use_melhor: [], video: [] },
      {
        highlights: [],
        runners_up: [],
        all_scored: [{ url: OLD, score: 90 }, { url: "https://a.com/x", score: 90 }],
      },
      { oldPublishedUrls: new Map([[OLD, "260923"], ["https://a.com/x", "260801"]]) },
    );
    assert.equal(buckets.lancamento?.length, 0);
    assert.equal(buckets.radar?.length, 1);
    assert.match(String(buckets.radar?.[0].old_publication_flagged), /260801/);
  });

  it("gate mostra a marca old_publication_flagged", () => {
    const line = renderLine({
      url: OLD,
      title: "T",
      old_publication_flagged: "url já publicada na edição 260923, fora da janela de URL repetida (#15183)",
    });
    assert.match(line, /já publicado na edição 260923/);
  });

  it("destaqueFromLocation discrimina USE MELHOR e RADAR", () => {
    assert.equal(destaqueFromLocation('USE MELHOR (menção a "Copilot")'), "use_melhor");
    assert.equal(destaqueFromLocation("RADAR, item 2"), "radar");
    assert.equal(destaqueFromLocation('DESTAQUE 1, menção a "Radar"'), 1);
  });

  it("placeholder em wrong_value não entra no parsed", () => {
    const dir = mkdtempSync(join(tmpdir(), "ie-15247-"));
    mkdirSync(join(dir, "_internal"));
    writeFileSync(join(dir, "02-reviewed.md"), "x");
    writeFileSync(
      join(dir, "_internal", "intentional-error.json"),
      JSON.stringify({
        description: "d",
        location: "RADAR",
        category: "ortografico",
        correct_value: "Copilot",
        wrong_value: "{PREENCHER — valor errado}",
      }),
    );
    const r = checkIntentionalError(join(dir, "02-reviewed.md"));
    assert.equal(r.ok, true, r.label);
    assert.equal(r.parsed?.wrong_value, undefined);
  });
});
