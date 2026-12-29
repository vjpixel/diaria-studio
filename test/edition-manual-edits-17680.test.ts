/**
 * #17680 — o texto do destaque trocado contava no gate `newsletter`, além da
 * troca já contada em `destaques`; e item que o pipeline só recolocou no
 * `01-approved.json` contava como `pool-add` no `stage1`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeEditionManualEdits, type GateName } from "../scripts/edition-manual-edits.ts";
import { captureStage2Baseline } from "../scripts/lib/editor-request-snapshots.ts";

const url = (k: string) => `https://example.com/materia-${k}-longa`;
const destaque = (n: number, k: string, body = `Corpo da matéria ${k}.`) =>
  `**DESTAQUE ${n} | CATEGORIA ${k.toUpperCase()}**\n\n**[Título ${k}](${url(k)})**\n\n${body}\n\n---\n\n`;
const radar = (keys: string[]) => `**📡 RADAR**\n\n${keys.map((k) => `**[Item ${k}](${url(k)})**\nResumo de ${k}.\n\n`).join("")}`;

const approved = (highlights: string[], pool: string[]) =>
  JSON.stringify({
    highlights: highlights.map((k) => ({ article: { url: url(k), title: `Título ${k}` } })),
    radar: pool.map((k) => ({ url: url(k), title: `Item ${k}` })),
  });

interface Side {
  md: string;
  approved: string;
}

function measure(before: Side, after: Side) {
  const root = mkdtempSync(join(tmpdir(), "manual-edits-17680-"));
  try {
    const dir = join(root, "2612", "261299");
    const internal = join(dir, "_internal");
    mkdirSync(internal, { recursive: true });
    writeFileSync(join(internal, "01-categorized.json"), before.approved);
    writeFileSync(join(internal, "01-approved.json"), before.approved);
    writeFileSync(join(internal, ".step-1-gate.json"), JSON.stringify({ auto_approved: true }));
    writeFileSync(join(dir, "02-reviewed.md"), before.md);
    const step2 = new Date("2026-12-28T20:00:00.000Z");
    writeFileSync(join(internal, ".step-2-done.json"), JSON.stringify({ step: 2, completed_at: step2.toISOString() }));
    captureStage2Baseline(dir, "pipeline-sentinel-step-2", new Date(step2.getTime() + 5000));
    writeFileSync(join(internal, "01-approved.json"), after.approved);
    writeFileSync(join(dir, "02-reviewed.md"), after.md);
    return computeEditionManualEdits(dir, "261299");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const details = (list: Array<{ detail: string }> | undefined) => (list ?? []).map((c) => c.detail);
const changes = (r: ReturnType<typeof measure>, g: GateName) => details(r.gates[g].changes);

const base: Side = {
  md: destaque(1, "alfa") + destaque(2, "bravo") + destaque(3, "charlie") + radar(["r"]),
  approved: approved(["alfa", "bravo", "charlie"], ["r"]),
};

describe("métrica de edições manuais — texto de destaque trocado (#17680)", () => {
  it("destaque trocado é cascata; a troca conta só em `destaques`", () => {
    const r = measure(base, {
      md: destaque(1, "delta") + destaque(2, "bravo") + destaque(3, "charlie") + radar(["r"]),
      approved: approved(["delta", "bravo", "charlie"], ["r"]),
    });
    assert.deepEqual(changes(r, "newsletter"), []);
    assert.deepEqual(details(r.gates.newsletter.cascades), [
      "DESTAQUE 1: texto de destaque removido (cascata de destaque-swap)",
      "DESTAQUE 1: texto de destaque novo (cascata de destaque-swap)",
    ]);
    assert.equal(changes(r, "destaques").length, 1);
  });

  it("edição em destaque mantido continua contando, ao lado de um trocado", () => {
    const r = measure(base, {
      md: destaque(1, "delta") + destaque(2, "bravo", "Frase reescrita pelo editor.") + destaque(3, "charlie") + radar(["r"]),
      approved: approved(["delta", "bravo", "charlie"], ["r"]),
    });
    assert.equal(changes(r, "newsletter").length, 1);
    assert.match(changes(r, "newsletter")[0], /^DESTAQUE 2: \+1\/-1/);
  });

  it("destaque mudado de posição: sem edição não conta, com edição conta", () => {
    const swapped = (body?: string): Side => ({
      md: destaque(1, "alfa") + destaque(2, "charlie", body) + destaque(3, "bravo") + radar(["r"]),
      approved: approved(["alfa", "charlie", "bravo"], ["r"]),
    });
    assert.deepEqual(changes(measure(base, swapped()), "newsletter"), []);
    const edited = changes(measure(base, swapped("Frase reescrita pelo editor.")), "newsletter");
    assert.equal(edited.length, 1);
    assert.match(edited[0], /^DESTAQUE 2: \+1\/-1/);
  });

  it("destaque cortado ou promovido também não conta como texto editado", () => {
    const two: Side = { md: destaque(1, "alfa") + destaque(2, "bravo") + radar(["r"]), approved: approved(["alfa", "bravo"], ["r"]) };
    for (const [before, after, side] of [
      [base, two, "removido"],
      [two, base, "novo"],
    ] as const) {
      const r = measure(before, after);
      assert.deepEqual(changes(r, "newsletter"), []);
      assert.deepEqual(details(r.gates.newsletter.cascades), [`DESTAQUE 3: texto de destaque ${side} (cascata de destaque-swap)`]);
    }
  });

  it("pool-add de item que já estava na newsletter do Stage 2 é reparo do pipeline", () => {
    const withMissing: Side = {
      // `s` está no texto entregue, mas falta no 01-approved.json do snapshot.
      md: destaque(1, "alfa") + destaque(2, "bravo") + destaque(3, "charlie") + radar(["r", "s"]),
      approved: approved(["alfa", "bravo", "charlie"], ["r"]),
    };
    const md = destaque(1, "alfa") + destaque(2, "bravo") + destaque(3, "charlie") + radar(["r", "s", "novo"]);
    const r = measure(withMissing, { md, approved: approved(["alfa", "bravo", "charlie"], ["r", "s", "novo"]) });
    assert.deepEqual(changes(r, "stage1"), ["Item adicionado a RADAR: Item novo"]);
    assert.deepEqual(details(r.gates.stage1.cascades), ["Item adicionado a RADAR: Item s (já estava na newsletter do Stage 2)"]);
  });

  it("pool-add de item incluído e depois retirado não conta; mantido conta (#17695)", () => {
    const after = (pool: string[]): Side => ({
      md: destaque(1, "alfa") + destaque(2, "bravo") + destaque(3, "charlie") + radar(pool),
      approved: approved(["alfa", "bravo", "charlie"], ["r", "novo"]),
    });
    const removed = measure(base, after(["r"]));
    assert.deepEqual(changes(removed, "stage1"), []);
    assert.deepEqual(details(removed.gates.stage1.cascades), ["Item adicionado a RADAR: Item novo (fora do 02-reviewed.md final)"]);
    assert.deepEqual(changes(measure(base, after(["r", "novo"])), "stage1"), ["Item adicionado a RADAR: Item novo"]);
  });
});
