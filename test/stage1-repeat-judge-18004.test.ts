import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, buildRepeatPairs, prepare } from "../scripts/stage1-repeat-judge.ts";

// Itens reais da edição 261231.
const G = "https://canaltech.com.br/inteligencia-artificial/hackers-invadem-google/";
const N = "https://www.nature.com/articles/s41586-026-11457-9";
const T = "https://tecnoblog.net/noticias/claude-celulares/";
const O = "https://example.com/outro";
const approved = {
  highlights: [{ article: {
    url: "https://blog.google/innovation-and-ai/technology/safety-security/unauthorized-exfiltration-testing-environment/",
    title: "Unauthorized exfiltration from a testing environment",
    summary: "Unauthorized external access to a testing environment.",
  } }],
  radar: [
    { url: G, title: "Hackers invadem Google no Natal e roubam código de modelos do Gemini" },
    { url: N, title: "Large language model use distorts the scientific record with hallucinated citations" },
    { url: T, title: "Anthropic admite que Claude também coletava dados de celulares" },
    { url: O, title: "Assunto sem relação" },
  ],
  lancamento: [],
};
const themeCheck = {
  full_body_warnings: [{ candidate_url: N, matched_edition: "261228", matched_title: "AI generated fake citations" }],
  secondary_warnings: [
    { item_url: T, possible_repeat: true, matched_edition: "261230", matched_title: "App do Claude coletava dados" },
    { item_url: O, possible_repeat: false, matched_edition: "261230", matched_title: "x" },
  ],
};

function withEdition(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "repeat-judge-"));
  try {
    mkdirSync(join(dir, "_internal"));
    writeFileSync(join(dir, "_internal/01-approved.json"), JSON.stringify(approved));
    writeFileSync(join(dir, "_internal/01-highlight-theme-check.json"), JSON.stringify(themeCheck));
    prepare(dir);
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const read = (dir: string, f: string) => JSON.parse(readFileSync(join(dir, "_internal", f), "utf8"));
const writeVerdicts = (dir: string, data: unknown) =>
  writeFileSync(join(dir, "_internal/01-repeat-verdicts.json"), JSON.stringify(data));

describe("stage1-repeat-judge (#18004)", () => {
  it("monta pares para os 3 casos da 261231", () => {
    const pairs = buildRepeatPairs(approved, themeCheck);
    assert.deepEqual(pairs.map((p) => [p.a.url, p.b.label]), [[N, "261228"], [T, "261230"], [G, "D1"]]);
  });

  it("destaque presente no radar não vira par, nem contra si mesmo", () => {
    const h = { url: "https://openai.com/index/x", title: "An update on security", summary: "OpenAI says." };
    const warn = { full_body_warnings: [{ candidate_url: h.url, matched_edition: "261230", matched_title: "y" }] };
    assert.deepEqual(buildRepeatPairs({ highlights: [{ article: h }], radar: [h] }, warn), []);
  });

  it("mesmo aviso nas duas listas gera um par só, com url e texto do passado", () => {
    const w = { matched_edition: "261230", matched_title: "y" };
    const pairs = buildRepeatPairs(
      { radar: [{ url: O, title: "t" }] },
      { full_body_warnings: [{ candidate_url: O, ...w }], secondary_warnings: [{ item_url: O, possible_repeat: true, ...w }] },
      () => ({ url: "https://example.com/antes", title: "y", summary: "resumo" }),
    );
    assert.deepEqual(pairs.map((p) => [p.b.url, p.b.text]), [["https://example.com/antes", "resumo"]]);
  });

  it("remove só repeticao e registra o item para restauração", () => {
    withEdition((dir) => {
      const list = read(dir, "01-repeat-pairs.json");
      writeVerdicts(dir, {
        pairs_id: list.pairs_id,
        verdicts: list.pairs.map((p: { id: string; a: { url: string } }) =>
          ({ id: p.id, class: p.a.url === T ? "continuacao" : "repeticao", repeats: "a", recommendation: "b" })),
      });
      assert.deepEqual(apply(dir), { ok: true, removed: 2 });
      assert.deepEqual(read(dir, "01-approved.json").radar.map((r: { url: string }) => r.url), [T, O]);
      assert.deepEqual(read(dir, "01-same-fact-removed.json").removed.map((r: { item: { url: string } }) => r.item.url), [G, N]);
    });
  });

  it("veredito de outra lista não remove nada", () => {
    withEdition((dir) => {
      writeVerdicts(dir, { pairs_id: "velho", verdicts: [] });
      assert.equal(apply(dir).ok, false);
      assert.equal(read(dir, "01-approved.json").radar.length, 4);
    });
  });
});
