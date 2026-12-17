/**
 * #15918: o playbook do Stage 4 manda rodar `resolve-consensus-titles.ts`
 * antes do dispatch do `scorer-chunk` do consenso. Sem a linha, um pré-gate
 * que não leia o runbook em `context/` reintroduz as linhas PENDENTE (#15913).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const playbook = readFileSync(resolve(ROOT, ".claude/agents/orchestrator-stage-4.md"), "utf8");

describe("playbook do Stage 4 chama resolve-consensus-titles.ts (#15918)", () => {
  it("cita o script com --edition-dir antes do scorer-chunk do consenso", () => {
    const call = playbook.indexOf("scripts/resolve-consensus-titles.ts --edition-dir");
    assert.ok(call > 0, "linha do resolve-consensus-titles.ts ausente do playbook");
    const antes = playbook.slice(Math.max(0, call - 120), call);
    assert.ok(
      antes.includes("Depois da auditoria e antes do dispatch do `scorer-chunk` do consenso"),
      "a linha deve dizer que roda depois da auditoria e antes do dispatch do scorer-chunk do consenso",
    );
  });

  it("o script citado existe no repositório", () => {
    assert.ok(existsSync(resolve(ROOT, "scripts/resolve-consensus-titles.ts")));
  });
});
