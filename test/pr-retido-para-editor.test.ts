/**
 * #10278 — sinal mecânico de "PR retida para o editor".
 *
 * Regressão do incidente: a PR #10221 foi retida pelo overnight 261014b só em
 * prosa de comentário ("NÃO mergeado pela rodada") e mergeada pelo continuo
 * horas depois — nenhum gate lia o "retido". Estes testes travam (a) a lógica
 * pura do sinal, (b) que os dois pontos de merge (portão do continuo e CLI do
 * overnight) de fato consultam esse sinal, e (c) que a SKILL do overnight
 * manda aplicar a label e checar o gate antes do merge.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  evaluatePrRetido,
  evaluatePrMergeBlock,
  RETIDO_PARA_EDITOR_LABEL,
  RETIDO_PARA_EDITOR_MARKER,
} from "../scripts/lib/pr-retido-para-editor.ts";

const ROOT = join(import.meta.dirname, "..");

describe("evaluatePrRetido (#10278)", () => {
  it("label retido-para-editor (formato gh pr view: [{name}]) → retido", () => {
    const r = evaluatePrRetido({ labels: [{ name: "bug" }, { name: RETIDO_PARA_EDITOR_LABEL }], body: "" });
    assert.equal(r.retido, true);
  });

  it("label com caixa/espaço diferentes ainda casa", () => {
    const r = evaluatePrRetido({ labels: [{ name: " Retido-Para-Editor " }], body: null });
    assert.equal(r.retido, true);
  });

  it("marcador no corpo, sem label → retido", () => {
    const r = evaluatePrRetido({ labels: [], body: `Resumo\n\n${RETIDO_PARA_EDITOR_MARKER}\n` });
    assert.equal(r.retido, true);
  });

  // #10349: marcador escrito à mão fora da forma exata também retém.
  for (const variant of [
    "<!--retido-para-editor-->",
    "<!-- Retido-Para-Editor -->",
    "<!--   RETIDO-PARA-EDITOR\t-->",
    "<!--\nretido-para-editor\n-->",
  ]) {
    it(`marcador tolerante a espaço/caixa (${JSON.stringify(variant)}) → retido (#10349)`, () => {
      const r = evaluatePrRetido({ labels: [], body: `Resumo\n\n${variant}\n` });
      assert.equal(r.retido, true);
    });
  }

  it("marcador com outro nome no comentário HTML não retém (#10349)", () => {
    assert.equal(evaluatePrRetido({ labels: [], body: "<!-- retido-para-editor-antigo -->" }).retido, false);
    assert.equal(evaluatePrRetido({ labels: [], body: "retido-para-editor fora de comentário" }).retido, false);
  });

  it("cenário da PR #10221: só prosa ('NÃO mergeado pela rodada') sem label nem marcador → livre (é por isso que a label é obrigatória)", () => {
    const r = evaluatePrRetido({ labels: [{ name: "continuo" }], body: "NÃO mergeado pela rodada — decisão do editor" });
    assert.equal(r.retido, false);
  });

  it("labels ausentes/malformadas → null (fail-closed)", () => {
    assert.equal(evaluatePrRetido({ labels: undefined, body: "" }).retido, null);
    assert.equal(evaluatePrRetido({ labels: "retido-para-editor", body: "" }).retido, null);
    assert.equal(evaluatePrRetido({ labels: [{ nome: "x" }], body: "" }).retido, null);
  });

  it("corpo ausente não é ilegibilidade — PR sem corpo e sem label é livre", () => {
    assert.equal(evaluatePrRetido({ labels: [], body: undefined }).retido, false);
  });

  it("label vizinha não conta (sem match por substring)", () => {
    assert.equal(evaluatePrRetido({ labels: [{ name: "retido-para-editor-antigo" }], body: "" }).retido, false);
  });
});

describe("pontos de merge consultam o sinal (#10278)", () => {
  it("check-continuo-merge-gate.ts pede `labels` ao gh e passa retidoParaEditor ao gate", () => {
    const src = readFileSync(join(ROOT, "scripts/check-continuo-merge-gate.ts"), "utf8");
    assert.match(src, /"--json",\s*"[^"]*\blabels\b[^"]*"/);
    assert.match(src, /evaluatePrRetido\(\{ labels: payload\.labels, body: payload\.body \}\)/);
    assert.match(src, /retidoParaEditor: retido\.retido/);
  });

  it("condição de merge recusa fork e autor sem vínculo mesmo sem label (#16734)", () => {
    const base = { labels: [], body: "", isCrossRepository: false, author: { login: "vjpixel", is_bot: false } };
    assert.equal(evaluatePrMergeBlock(base).retido, false);
    assert.equal(evaluatePrMergeBlock({ ...base, author: { login: "app/dependabot", is_bot: true } }).retido, false);
    assert.equal(evaluatePrMergeBlock({ ...base, author: { login: "app/github-actions", is_bot: true } }).retido, false);
    assert.equal(evaluatePrMergeBlock({ ...base, isCrossRepository: true }).retido, true);
    assert.equal(evaluatePrMergeBlock({ ...base, author: { login: "outra-conta", is_bot: false } }).retido, true);
    assert.equal(evaluatePrMergeBlock({ ...base, labels: [{ name: "retido-para-editor" }] }).retido, true);
  });

  it("origem ou autor ilegível → null, fail-closed (#16734)", () => {
    const base = { labels: [], body: "", isCrossRepository: false, author: { login: "vjpixel", is_bot: false } };
    for (const parcial of [{ isCrossRepository: undefined }, { author: undefined }, { author: null }, { author: {} }]) {
      assert.equal(evaluatePrMergeBlock({ ...base, ...parcial }).retido, null);
    }
  });

  it("check-pr-retido-gate.ts sem --pr sai 3 (uso inválido, nunca 'livre')", () => {
    const r = spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts/check-pr-retido-gate.ts")], { encoding: "utf8" });
    assert.equal(r.status, 3);
  });

  it("SKILL do overnight exige check-pr-retido-gate antes do merge (gate determinístico e pickup 2b) e manda aplicar a label", () => {
    const skill = readFileSync(join(ROOT, ".claude/skills/diaria-overnight/SKILL.md"), "utf8");
    const occurrences = skill.split("scripts/check-pr-retido-gate.ts").length - 1;
    assert.ok(occurrences >= 2, `esperava o gate citado no pickup 2b e na Fase 1 (achei ${occurrences})`);
    // #10429: via helper REST com releitura, nunca `gh pr edit --add-label`.
    assert.match(skill, /gh-pr-safe-edit\.ts --pr \{N\} --add-label retido-para-editor/);
  });

  // #10294: as outras portas de merge também leem o sinal.
  it("merge train (run-merge-train.ts + merge-train-live.ts) consulta o sinal retido (#10294)", () => {
    const cli = readFileSync(join(ROOT, "scripts/run-merge-train.ts"), "utf8");
    assert.match(cli, /partitionRetidoCandidates\(/, "run-merge-train deve excluir PR retida antes de compor os lotes");
    const live = readFileSync(join(ROOT, "scripts/lib/merge-train-live.ts"), "utf8");
    assert.match(live, /from "\.\/pr-retido-para-editor\.ts"/);
    assert.match(live, /condição 3 \(retido-para-editor\)/, "revalidateGate2 deve reler o sinal no instante do merge");
  });

  it("Gate 2 do /diaria-develop e a skill /diaria-continuo exigem check-pr-retido-gate antes do merge (#10294)", () => {
    for (const rel of [".claude/skills/diaria-develop/SKILL.md", ".claude/skills/diaria-continuo/SKILL.md"]) {
      const skill = readFileSync(join(ROOT, rel), "utf8");
      assert.ok(skill.includes("scripts/check-pr-retido-gate.ts --pr {N}"), `${rel} deve citar o gate retido`);
    }
  });
});
