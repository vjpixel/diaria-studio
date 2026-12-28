/** #17527: o checkout do shard de testes tem teto curto e uma segunda tentativa. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";

type Step = {
  id?: string;
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  "timeout-minutes"?: number;
  "continue-on-error"?: boolean;
};

describe("#17527 — checkout do test-shard", () => {
  const wf = parse(readFileSync(resolve(import.meta.dirname, "../.github/workflows/ci.yml"), "utf8")) as {
    jobs: Record<string, { steps: Step[] }>;
  };
  const steps = wf.jobs["test-shard"].steps;
  const checkouts = steps.filter((s) => s.uses?.startsWith("actions/checkout@"));

  it("duas tentativas iguais, com teto, antes de qualquer outro passo", () => {
    assert.equal(checkouts.length, 2);
    assert.deepEqual(steps.slice(0, 2), checkouts);
    const [first, second] = checkouts;
    for (const s of checkouts) assert.ok((s["timeout-minutes"] ?? 60) <= 5);
    assert.equal(second.uses, first.uses);
    assert.deepEqual(second.with, first.with);
  });

  it("a primeira falha não derruba o job; a segunda só roda nesse caso e derruba", () => {
    const [first, second] = checkouts;
    assert.equal(first["continue-on-error"], true);
    assert.equal(second.if, `steps.${first.id}.outcome == 'failure'`);
    assert.equal(second["continue-on-error"], undefined);
  });
});
