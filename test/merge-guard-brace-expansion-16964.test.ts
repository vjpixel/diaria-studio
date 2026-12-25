/**
 * #16964 — brace expansion do shell em argumentos de `gh api` (e no
 * subcomando do `gh`) passa a contar como forma que o guard não lê.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findGhPrMergeInvocations, isGhPrMergeCommand } from "../.claude/hooks/lib/gh-pr-merge-command.mjs";

const MERGE_EP = "repos/o/r/pulls/5/merge";

describe("#16964 — brace expansion não passa pelo detector", () => {
  const blocked: Record<string, string> = {
    "palavra à parte no gh api": `gh api ${MERGE_EP} {-XPUT,-i}`,
    "trecho do endpoint": "gh api -X PUT repos/o/r/pulls/5/{merge,x}",
    "trecho entre aspas dentro das chaves": `gh api ${MERGE_EP} {"-XPUT",-i}`,
    "sequência": "gh api -X PUT repos/o/r/pulls/{5..6}/x",
    "via find -exec": `find . -exec gh api ${MERGE_EP} {-XPUT,-i} \\;`,
    "no subcomando": `gh {api,-i} -X PUT ${MERGE_EP}`,
    "no subcomando de pr": "gh pr {merge,5}",
  };
  for (const [name, cmd] of Object.entries(blocked)) {
    it(name, () => assert.equal(isGhPrMergeCommand(cmd), true));
  }

  const free: Record<string, string> = {
    "placeholders do gh": "gh api repos/{owner}/{repo}/pulls/5",
    "compare com placeholders": "gh api repos/{owner}/{repo}/compare/master...{branch}",
    "jq entre aspas": "gh api repos/o/r/pulls/5 --jq '{a,b}'",
    "header entre aspas duplas": 'gh api repos/o/r/pulls/5 -H "X: {a,b}"',
    "chaves escapadas": "gh api repos/o/r/contents/\\{a,b\\}",
    "expansão de parâmetro": 'gh api "repos/o/r/issues/${N/x,y/}"',
    "brace fora do gh": "mkdir -p {a,b} && gh api repos/o/r/pulls/5",
  };
  for (const [name, cmd] of Object.entries(free)) {
    it(`segue livre: ${name}`, () => assert.equal(isGhPrMergeCommand(cmd), false));
  }

  it("merge já reconhecido continua com a mesma leitura", () => {
    const [inv] = findGhPrMergeInvocations(`gh api -X PUT ${MERGE_EP} -f x={a,b}`);
    assert.equal(inv.via, "api-rest");
  });
});
