/**
 * #16972: branch `continuo/fix-N-*` enviada ao origin sem PR (tsc sem como
 * rodar no worker) era invisível pro tick seguinte, que refazia a issue.
 * `gh`/`git` injetados: o formato do `ls-remote` é `<sha>\t<ref>`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { findOrphanContinuoBranches } from "../scripts/check-continuo-coherence.ts";

const ref = (branch: string) => `0123456789012345678901234567890123456789\trefs/heads/${branch}`;

function fake(branches: string[], prsByHead: Record<string, unknown> = {}, fail?: "git" | "gh") {
  return (cmd: string, args: string[]) => {
    if (cmd === fail) return { ok: false, stdout: "", error: `${cmd} falhou` };
    if (cmd === "git") return { ok: true, stdout: branches.map(ref).join("\n") + "\n" };
    assert.deepEqual(args.slice(4, 6), ["--state", "all"]);
    return { ok: true, stdout: JSON.stringify(prsByHead[args[3]] ?? []) };
  };
}

describe("findOrphanContinuoBranches (#16972)", () => {
  it("branch enviada sem PR nenhuma é achada", () => {
    const r = findOrphanContinuoBranches(12, ".", fake(["continuo/fix-12-x"]));
    assert.deepEqual(r, { ok: true, branches: ["continuo/fix-12-x"] });
  });

  it("branch com PR (inclusive mergeada ou fechada) não conta", () => {
    const run = fake(["continuo/fix-12-x"], { "continuo/fix-12-x": [{ isCrossRepository: false }] });
    assert.deepEqual(findOrphanContinuoBranches(12, ".", run), { ok: true, branches: [] });
  });

  it("PR de fork com o mesmo nome não esconde a branch", () => {
    const run = fake(["continuo/fix-12"], { "continuo/fix-12": [{ isCrossRepository: true }] });
    assert.deepEqual(findOrphanContinuoBranches(12, ".", run), { ok: true, branches: ["continuo/fix-12"] });
  });

  it("branch de outra issue (#120) não casa", () => {
    const r = findOrphanContinuoBranches(12, ".", fake(["continuo/fix-120-x"]));
    assert.deepEqual(r, { ok: true, branches: [] });
  });

  it("falha do git ou do gh é inconclusiva, nunca 'sem branch'", () => {
    for (const fail of ["git", "gh"] as const) {
      assert.equal(findOrphanContinuoBranches(12, ".", fake(["continuo/fix-12-x"], {}, fail)).ok, false);
    }
  });

  it("o SKILL.md do contínuo trata o exit 4 como retomada", () => {
    const skill = readFileSync(new URL("../hermes/skills/hermes-diaria-continuo/SKILL.md", import.meta.url), "utf8");
    assert.match(skill, /`exit 4` \(#16972/);
    // a ordem `git switch -c` do prompt tem de ser trocada na retomada
    assert.match(skill, /o `git switch -c …` por\s+`git switch \{nome\}`/);
  });
});
