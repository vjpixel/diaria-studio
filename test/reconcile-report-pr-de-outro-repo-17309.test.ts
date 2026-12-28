/**
 * test/reconcile-report-pr-de-outro-repo-17309.test.ts (#17309)
 *
 * PR do diaria-design é consultada no repo dela, mesmo quando o studio tem uma
 * PR de mesmo número.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcileReport, type GhJson } from "../scripts/reconcile-overnight-report.ts";
import { prsFromPlan, roundIssuesFromPlan } from "../scripts/lib/overnight-report-reconcile.ts";

const DESIGN = "vjpixel/diaria-design";
const STUDIO = "vjpixel/diaria-studio";

describe("PRs de mesmo número nos dois repos (#17309)", () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  const plan = {
    started_at: "2026-12-28T00:00:00Z",
    issues: [
      { number: 100, in_round: true, pr: 23 },
      { ref: `${DESIGN}#21`, number: 21, in_round: true, pr: 23 },
      { number: 101, in_round: true, pr: `${DESIGN}#24` },
    ],
  };

  it("o repo anda com o número e a issue do design não entra na descoberta do studio", () => {
    assert.deepEqual(prsFromPlan(plan), [
      { repo: STUDIO, number: 23 },
      { repo: DESIGN, number: 23 },
      { repo: DESIGN, number: 24 },
    ]);
    assert.deepEqual([...roundIssuesFromPlan(plan)], [100, 101]);
    const skipped: string[] = [];
    assert.deepEqual(prsFromPlan({ issues: [{ repo: "ilegível", number: 1, pr: 2 }] }, (m) => skipped.push(m)), []);
    assert.equal(skipped.length, 1);
  });

  it("consulta com --repo e o bloco linka a PR do repo certo", () => {
    const dir = mkdtempSync(join(tmpdir(), "reconcile-17309-"));
    dirs.push(dir);
    const reportPath = join(dir, "report.md");
    writeFileSync(reportPath, "# rodada\n");
    writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
    const gh: GhJson = (args) => {
      const at = args.indexOf("--repo");
      const repo = at === -1 ? STUDIO : args[at + 1];
      const n = Number(args[2]);
      return {
        ok: true,
        data: { number: n, title: `PR de ${repo}`, url: `https://github.com/${repo}/pull/${n}`, state: repo === DESIGN ? "MERGED" : "OPEN", comments: [] },
      };
    };
    const r = reconcileReport({ reportPath, planPath: join(dir, "plan.json"), extraPrs: [], discover: false, check: false, gh });
    assert.equal(r.exitCode, 0);
    const out = readFileSync(reportPath, "utf8");
    assert.match(out, /2 mergeada\(s\), 1 aberta\(s\)/);
    assert.ok(out.includes(`| [#23](https://github.com/${STUDIO}/pull/23) | aberta | PR de ${STUDIO} |`));
    assert.ok(out.includes(`| [${DESIGN}#23](https://github.com/${DESIGN}/pull/23) | mergeada | PR de ${DESIGN} |`));
  });
});
