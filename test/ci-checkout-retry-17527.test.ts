/**
 * #17527/#17543: o `git fetch` do checkout já travou 21 e 26 min na CI (o
 * normal é até 16 s). Todo checkout de workflow disparado por `pull_request`
 * tem teto curto e uma segunda tentativa.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";

type Step = {
  id?: string;
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  "timeout-minutes"?: number;
  "continue-on-error"?: boolean;
};
type Workflow = { on?: unknown; jobs: Record<string, { steps?: Step[] }> };

const DIR = resolve(import.meta.dirname, "../.github/workflows");

function isCheckout(s: Step): boolean {
  return s.uses?.startsWith("actions/checkout@") ?? false;
}

function runsOnPullRequest(on: unknown): boolean {
  if (typeof on === "string") return on === "pull_request";
  if (Array.isArray(on)) return on.includes("pull_request");
  return on !== null && typeof on === "object" && "pull_request" in on;
}

/** Problemas do checkout de um job; vazio = protegido (ou sem checkout). */
function checkoutProblems(steps: Step[]): string[] {
  const checkouts = steps.filter(isCheckout);
  if (checkouts.length === 0) return [];
  if (checkouts.length !== 2) return [`${checkouts.length} checkout(s), esperados 2`];
  const [first, second] = checkouts;
  const out: string[] = [];
  if (steps.indexOf(second) !== steps.indexOf(first) + 1) out.push("há passo entre as duas tentativas");
  if (checkouts.some((s) => (s["timeout-minutes"] ?? 60) > 5)) out.push("tentativa sem teto curto");
  if (second.uses !== first.uses) out.push("versões diferentes da action");
  if (JSON.stringify(second.with) !== JSON.stringify(first.with)) out.push("`with` diferente");
  if (first["continue-on-error"] !== true) out.push("a 1ª falha derruba o job");
  if (!first.id || second.if !== `steps.${first.id}.outcome == 'failure'`) out.push("a 2ª não depende da falha da 1ª");
  if (second["continue-on-error"] !== undefined) out.push("a 2ª falha não derruba o job");
  return out;
}

describe("#17527/#17543 — checkout dos workflows de PR", () => {
  it("todo job com checkout tem teto e segunda tentativa", () => {
    const problems: string[] = [];
    let seen = 0;
    for (const file of readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f))) {
      const wf = parse(readFileSync(join(DIR, file), "utf8")) as Workflow;
      if (!runsOnPullRequest(wf.on)) continue;
      for (const [job, def] of Object.entries(wf.jobs)) {
        const steps = def.steps ?? [];
        if (steps.some(isCheckout)) seen++;
        for (const p of checkoutProblems(steps)) problems.push(`${file} › ${job}: ${p}`);
      }
    }
    assert.deepEqual(problems, []);
    assert.ok(seen >= 18, `só ${seen} job(s) com checkout lidos`);
  });

  it("a checagem reprova checkout simples e segunda tentativa que nunca roda", () => {
    const uses = "actions/checkout@x";
    assert.equal(checkoutProblems([{ uses }]).length, 1);
    assert.deepEqual(
      checkoutProblems([
        { id: "checkout", uses, "continue-on-error": true, "timeout-minutes": 3 },
        { uses, "timeout-minutes": 5, if: "steps.outro.outcome == 'failure'" },
      ]),
      ["a 2ª não depende da falha da 1ª"],
    );
  });
});
