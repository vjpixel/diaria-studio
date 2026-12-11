/**
 * test/auto-reporter-edition-dir-15196.test.ts (#15196)
 *
 * No Stage 6 da 261210, o `auto-reporter` recebeu `edition_dir` relativo e
 * concluiu `edition_dir_not_found` para uma pasta que existia (`data/` é link
 * para o Drive; busca por glob não atravessou o link). Guard de prosa:
 *  1. o `auto-reporter.md` manda ler o arquivo direto e conferir com
 *     `ls -la {edition_dir}/_internal/` antes de concluir que a pasta falta;
 *  2. o §6b-4 do Stage 6 passa `edition_dir` absoluto, via `realpath`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const AGENTS = resolve(import.meta.dirname, "..", ".claude", "agents");

describe("#15196 auto-reporter não conclui pasta ausente por busca", () => {
  it("auto-reporter.md traz a regra e o ls -la de conferência", () => {
    const md = readFileSync(join(AGENTS, "auto-reporter.md"), "utf8");
    assert.ok(md.includes("Nunca concluir por busca que a pasta da edição não existe (#15196)"));
    assert.ok(md.includes("ls -la {edition_dir}/_internal/"));
    const rule = md.indexOf("(#15196)");
    const firstCat = md.indexOf("cat {edition_dir}/_internal/issues-draft.json");
    assert.ok(rule !== -1 && firstCat !== -1 && rule < firstCat, "a regra precisa vir antes do carregamento do draft");
  });

  it("Stage 6 §6b-4 passa edition_dir absoluto com realpath", () => {
    const md = readFileSync(join(AGENTS, "orchestrator-stage-6.md"), "utf8");
    const start = md.indexOf("### 6b-4.");
    const end = md.indexOf("### 6b-5.");
    assert.ok(start !== -1 && end > start, "seção 6b-4 não encontrada");
    const sec = md.slice(start, end);
    assert.ok(sec.includes("`edition_dir` vai como caminho absoluto (#15196)"));
    assert.ok(sec.includes("realpath {EDITION_DIR}"));
  });
});
