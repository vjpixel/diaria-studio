/**
 * #17639 — ruído que a métrica de edições manuais contava como edição do
 * editor: caixa de divulgação trocada, post `um` de item que saiu do USE
 * MELHOR, destaque rebaixado pro pool e `dN-cards` de destaque trocado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeEditionManualEdits, type GateName } from "../scripts/edition-manual-edits.ts";
import { captureStage2Baseline } from "../scripts/lib/editor-request-snapshots.ts";
import { issueBody, groupRate } from "../scripts/standing-correction-issues.ts";

const url = (k: string) => `https://example.com/materia-${k}-longa`;
const BOX_A = "Apoie a diar.ia.br\n\nO apoio começa em R$5.\n\n[Quero apoiar](https://example.com/apoie)";
const BOX_B = "Faça o teste\n\nOito perguntas.\n\n[Fazer o teste](https://example.com/teste)";

const destaque = (n: number, k: string) =>
  `**DESTAQUE ${n} | X**\n\n**[Título ${k}](${url(k)})**\n\nCorpo da matéria ${k}.\n\n---\n\n`;
const item = (k: string) => `**[Item ${k}](${url(k)})**\nResumo de ${k}.\n\n`;

function reviewed(o: { d1: string; box: string; radar: string[]; useMelhor: string[] }): string {
  return (
    destaque(1, o.d1) +
    `${o.box}\n\n---\n\n` +
    destaque(2, "bravo") +
    destaque(3, "charlie") +
    `**🛠️ USE MELHOR**\n\n${o.useMelhor.map(item).join("")}---\n\n` +
    `**📡 RADAR**\n\n${o.radar.map(item).join("")}`
  );
}

const WORDS: Record<string, string> = {
  alfa: "Óculos com câmera foram proibidos na Holanda por filmarem pessoas sem aviso.",
  delta: "Aplicativo de computador vasculhava dispositivos e a empresa removeu o recurso.",
  bravo: "Agente gratuito do Google executa tarefas de várias etapas na nuvem.",
  charlie: "Relatório prevê milhões de vagas criadas e eliminadas até o fim da década.",
  um1: "Passo a passo para ampliar imagens no navegador com upscale em poucos cliques.",
  um2: "Escolha o modelo na caixa de mensagens e ajuste o esforço de raciocínio.",
};

function social(d1: string, um: string, extra = ""): string {
  const keys = [d1, "bravo", "charlie"];
  return (
    "# Social\n\n" +
    keys.map((k, i) => `## d${i + 1}\n\n${WORDS[k]}\n\n## d${i + 1}-cards\n\nCartão: ${WORDS[k]}\n\n`).join("") +
    `## um\n\n${WORDS[um]}\n\n# Curto\n\n## um\n\n${WORDS[um]} Mais em {edition_url}\n${extra}`
  );
}

function approved(d1: string, radar: string[]): string {
  return JSON.stringify({
    highlights: [d1, "bravo", "charlie"].map((k) => ({ article: { url: url(k), title: `Título ${k}` } })),
    use_melhor: [
      { url: url("um1"), title: "Item um1", score: 80 },
      { url: url("um2"), title: "Item um2", score: 70 },
    ],
    radar: radar.map((k) => ({ url: url(k), title: `Item ${k}` })),
  });
}

/** Saída da pipeline no baseline; depois o editor troca D1, a caixa e corta o item do `um`. */
function measure(o: { useMelhorFinal?: string[]; boxFinal?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "manual-edits-17639-"));
  try {
    const dir = join(root, "2612", "261299");
    const internal = join(dir, "_internal");
    mkdirSync(internal, { recursive: true });
    writeFileSync(join(internal, "01-categorized.json"), approved("alfa", ["r"]));
    writeFileSync(join(internal, "01-approved.json"), approved("alfa", ["r"]));
    writeFileSync(join(internal, ".step-1-gate.json"), JSON.stringify({ auto_approved: true }));
    writeFileSync(join(dir, "02-reviewed.md"), reviewed({ d1: "alfa", box: BOX_A, radar: ["r"], useMelhor: ["um1", "um2"] }));
    writeFileSync(join(dir, "03-social.md"), social("alfa", "um1"));
    const step2 = new Date("2026-12-28T20:00:00.000Z");
    writeFileSync(join(internal, ".step-2-done.json"), JSON.stringify({ step: 2, completed_at: step2.toISOString() }));
    captureStage2Baseline(dir, "pipeline-sentinel-step-2", new Date(step2.getTime() + 5000));

    const useMelhor = o.useMelhorFinal ?? ["um2"];
    writeFileSync(join(internal, "01-approved.json"), approved("delta", ["r", "alfa"]));
    writeFileSync(
      join(dir, "02-reviewed.md"),
      reviewed({ d1: "delta", box: o.boxFinal ?? BOX_B, radar: ["r", "alfa"], useMelhor }),
    );
    writeFileSync(join(dir, "03-social.md"), social("delta", "um2"));
    return computeEditionManualEdits(dir, "261299");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const details = (list: Array<{ detail: string }> | undefined) => (list ?? []).map((c) => c.detail);

describe("métrica de edições manuais — ruído fora da contagem (#17639)", () => {
  const r = measure();
  const changes = (g: GateName) => details(r.gates[g].changes);

  it("caixa trocada vai para boxes, não para a contagem", () => {
    assert.deepEqual(details(r.gates.newsletter.boxes), ['caixa: "Apoie a diar.ia.br" → "Faça o teste"']);
    assert.ok(!changes("newsletter").some((d) => /Faça o teste|Apoie/.test(d)), changes("newsletter").join(" | "));
  });

  it("destaque rebaixado pro RADAR é cascata, na newsletter e no pool do Stage 1", () => {
    assert.ok(!changes("newsletter").some((d) => d.startsWith("RADAR")), changes("newsletter").join(" | "));
    assert.match(details(r.gates.newsletter.cascades).join(), /RADAR: destaque rebaixado "Item alfa"/);
    assert.deepEqual(changes("stage1"), []);
  });

  it("social: cards do destaque trocado e um de item que saiu do USE MELHOR são cascata", () => {
    assert.deepEqual(changes("social"), []);
    const cascades = details(r.gates.social.cascades);
    assert.ok(cascades.some((d) => d.startsWith("social/d1-cards")), cascades.join(" | "));
    for (const um of ["social/um: item saiu", "curto/um: item saiu"]) {
      assert.ok(cascades.some((d) => d.startsWith(um)), cascades.join(" | "));
    }
  });

  it("um reescrito com o item ainda no USE MELHOR continua contando", () => {
    const kept = measure({ useMelhorFinal: ["um1", "um2"] });
    assert.ok(details(kept.gates.social.changes).some((d) => /\/um:/.test(d)), details(kept.gates.social.changes).join(" | "));
  });

  it("caixa igual nos dois lados não vira boxes", () => {
    assert.equal(measure({ boxFinal: BOX_A }).gates.newsletter.boxes, undefined);
  });

  it("linha do pool sai inteira na métrica e a issue a publica mascarada", () => {
    const line = `${"x".repeat(100)} fale com joao.silva@example.com`;
    const e = measure();
    e.gates.newsletter.changes = [{ kind: "text-edit", detail: 'RADAR: +1/-0 (ex.: "xxx...")', line }];
    const rate = groupRate([e], "pool");
    const body = issueBody("pool", rate, e.edition, [] as never);
    assert.ok(body.includes(`RADAR: +1/-0 (ex.: "${"x".repeat(100)}`), body);
    assert.ok(!body.includes("joao.silva"), body);
  });
});
