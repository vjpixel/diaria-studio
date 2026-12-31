import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, buildRepeatPairs, pastLookup, prepare } from "../scripts/stage1-repeat-judge.ts";
import { repeatJudgePending } from "../scripts/lib/stage1-repeat-pending.ts";
import { runSentinelCli } from "../scripts/pipeline-sentinel.ts";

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

const found = () => ({ url: "https://example.com/antes" });

/** Edição passada: `items` vira o 01-approved.json e `reviewed` o RADAR do 02-reviewed.md. */
function writePast(root: string, edition: string, items: object[], reviewed?: [string, string][]) {
  const dir = join(root, edition.slice(0, 4), edition);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "_internal/01-approved.json"), JSON.stringify({ radar: items }));
  if (!reviewed) return;
  const body = reviewed.map(([t, u]) => `**[${t}](${u})**\nResumo publicado.`).join("\n\n");
  writeFileSync(join(dir, "02-reviewed.md"), `**📡 RADAR**\n\n${body}\n`);
}

function withEdition(fn: (dir: string) => void, current: object = approved) {
  const root = mkdtempSync(join(tmpdir(), "repeat-judge-"));
  try {
    const dir = join(root, "2612", "261231");
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "_internal/01-approved.json"), JSON.stringify(current));
    writeFileSync(join(dir, "_internal/01-highlight-theme-check.json"), JSON.stringify(themeCheck));
    for (const [edition, title] of [["261228", "AI generated fake citations"], ["261230", "App do Claude coletava dados"]]) {
      const url = `https://example.com/${edition}`;
      writePast(root, edition, [{ url, title }], [[title, url]]);
    }
    prepare(dir);
    fn(dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const read = (dir: string, f: string) => JSON.parse(readFileSync(join(dir, "_internal", f), "utf8"));
const writeVerdicts = (dir: string, data: unknown) =>
  writeFileSync(join(dir, "_internal/01-repeat-verdicts.json"), JSON.stringify(data));

describe("stage1-repeat-judge (#18004)", () => {
  it("monta pares para os 3 casos da 261231", () => {
    const pairs = buildRepeatPairs(approved, themeCheck, found);
    assert.deepEqual(pairs.map((p) => [p.a.url, p.b.label]), [[N, "261228"], [T, "261230"], [G, "D1"]]);
  });

  it("destaque presente no radar não vira par, nem contra si mesmo", () => {
    const h = { url: "https://openai.com/index/x", title: "An update on security", summary: "OpenAI says." };
    const warn = { full_body_warnings: [{ candidate_url: h.url, matched_edition: "261230", matched_title: "y" }] };
    assert.deepEqual(buildRepeatPairs({ highlights: [{ article: h }], radar: [h] }, warn, found), []);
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

  it("passado só conta se saiu no 02-reviewed.md, inclusive com título reescrito", () => {
    const root = mkdtempSync(join(tmpdir(), "repeat-judge-past-"));
    try {
      const url = "https://example.com/saiu";
      writePast(root, "261229",
        [{ url, title: "Original title" }, { url: "https://example.com/cortado", title: "Cortado no gate" }],
        [["Título publicado em português", url]]);
      writePast(root, "261228", [{ url, title: "Sem reviewed" }]);
      const lookup = pastLookup(join(root, "2612", "261231"));
      assert.equal(lookup("261229", "Original title")?.url, url);
      const rewritten = lookup("261229", "Título publicado em português");
      assert.equal(rewritten?.url, url);
      assert.match(rewritten?.summary, /Resumo publicado/);
      assert.equal(lookup("261229", "Cortado no gate"), null);
      assert.equal(lookup("261228", "Sem reviewed"), null);
      const warn = { full_body_warnings: [{ candidate_url: O, matched_edition: "261229", matched_title: "Cortado no gate" }] };
      assert.deepEqual(buildRepeatPairs({ radar: [{ url: O, title: "t" }] }, warn, lookup), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const allRepeat = (dir: string) => {
    const list = read(dir, "01-repeat-pairs.json");
    writeVerdicts(dir, {
      pairs_id: list.pairs_id,
      verdicts: list.pairs.map((p: { id: string }) => ({ id: p.id, class: "repeticao", repeats: "a", recommendation: "b" })),
    });
  };

  it("não remove item fixado pelo editor nem same_fact_demoted", () => {
    const [g, n, t, o] = approved.radar;
    const radar = [{ ...g, editor_submitted: true }, { ...n, flag: "editor_submitted" }, { ...t, same_fact_demoted: true }, o];
    withEdition((dir) => {
      allRepeat(dir);
      assert.deepEqual(apply(dir), { ok: true, removed: 0 });
      assert.equal(read(dir, "01-approved.json").radar.length, 4);
    }, { ...approved, radar });
  });

  it("soma ao 01-same-fact-removed.json existente sem apagar registros", () => {
    withEdition((dir) => {
      const before = { bucket: "radar", url: "https://example.com/ja-removido" };
      writeFileSync(join(dir, "_internal/01-same-fact-removed.json"), JSON.stringify({ removed: [before] }));
      allRepeat(dir);
      assert.equal(apply(dir).removed, 3);
      assert.deepEqual(read(dir, "01-same-fact-removed.json").removed.map((r: { url: string }) => r.url), [before.url, G, N, T]);
    });
  });
});

describe("sentinel do Stage 1 só depois do post-judge (#18004)", () => {
  it("pendente até o apply, mesmo sem vereditos; novo prepare rearma", () => {
    withEdition((dir) => {
      assert.equal(repeatJudgePending(dir), true);
      apply(dir);
      assert.equal(repeatJudgePending(dir), false);
      prepare(dir);
      assert.equal(repeatJudgePending(dir), true);
    });
  });

  it("gate 1 humano dispensa o julgamento", () => {
    withEdition((dir) => {
      writeFileSync(join(dir, "_internal/.step-1-gate.json"), JSON.stringify({ auto_approved: false }));
      assert.equal(repeatJudgePending(dir), false);
    });
  });

  it("write --step 1 recusa com julgamento pendente, mesmo com --bypass-reason", (t) => {
    withEdition((dir) => {
      t.mock.method(process, "exit", (code: number) => { throw new Error(`exit ${code}`); });
      const errors = t.mock.method(console, "error", () => {});
      assert.throws(() => runSentinelCli(
        ["write", "--edition", "261231", "--dir", dir, "--step", "1", "--outputs", "_internal/01-approved.json", "--bypass-reason", "x"],
        process.cwd(),
      ), /exit 1/);
      assert.match(String(errors.mock.calls[0].arguments[0]), /post-judge/);
      assert.equal(existsSync(join(dir, "_internal/.step-1-done.json")), false);
    });
  });
});
