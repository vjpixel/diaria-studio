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
    assert.ok(
      playbook.slice(call, call + 400).includes("scorer-chunk") ||
        playbook.slice(Math.max(0, call - 200), call).includes("scorer-chunk"),
      "a linha deve se ligar ao dispatch do scorer-chunk do consenso",
    );
  });

  it("o script citado existe no repositório", () => {
    assert.ok(existsSync(resolve(ROOT, "scripts/resolve-consensus-titles.ts")));
  });
});
