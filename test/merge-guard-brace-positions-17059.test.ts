/**
 * #17059 — brace expansion fora do subcomando e dos argumentos de `gh api`,
 * e a causa citada na recusa.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findGhPrMergeInvocations, isGhPrMergeCommand } from "../.claude/hooks/lib/gh-pr-merge-command.mjs";
// @ts-expect-error -- hook .mjs sem .d.mts
import { buildApiExpansionHint } from "../.claude/hooks/block-gh-pr-merge-subagent.mjs";

describe("#17059 — demais posições de brace expansion", () => {
  const blocked: Record<string, string> = {
    "palavra de comando": "{gh,pr,merge} 5",
    "trecho do nome do comando": "g{h,} pr merge 5",
    "depois de wrapper": "env {gh,pr} merge 5",
    "valor de flag de wrapper": "sudo -u {root,gh} pr merge 5",
    "flag de wrapper": "env {-i,X=1} gh pr merge 5",
    "flag de shell": "bash {-c,'gh pr merge 5'}",
    "valor de flag global do gh": "gh -R {o/r,pr} merge 5",
    "valor de flag entre pr e merge": "gh pr -R {o/r,x} merge 5",
    "argumentos do merge": "gh pr merge 5 {-R,o/outro}",
    "sequência como comando": "g{h..h} pr merge 5",
    "gravação de alias": "gh alias set {m,'pr merge'}",
  };
  for (const [name, cmd] of Object.entries(blocked)) {
    it(name, () => assert.equal(isGhPrMergeCommand(cmd, { aliases: new Map() }), true));
  }

  const free: Record<string, string> = {
    "JSON compacto em heredoc": 'cat <<EOF > x.json\n{"a":1,"b":"../y"}\nEOF',
    "comando sem executor": "{echo,oi}",
    "brace em argumento de outro comando": "env FOO=1 mkdir -p {a,b}",
    "operando de script": "bash script.sh {a,b}",
    "gh pr view": "gh pr view {5,6}",
    "rótulos de gh issue": "gh issue list --label {a,b}",
    "corpo entre aspas no comentário": "gh pr comment 5 --body '{a,b}'",
  };
  for (const [name, cmd] of Object.entries(free)) {
    it(`segue livre: ${name}`, () => assert.equal(isGhPrMergeCommand(cmd, { aliases: new Map() }), false));
  }

  it("merge com chaves cai no modo estrito (opaque)", () => {
    const [inv] = findGhPrMergeInvocations("gh pr merge 5 {-R,o/outro}", { aliases: new Map() });
    assert.equal(inv.via, "opaque");
  });
});

describe("#17059 — a recusa cita a causa", () => {
  for (const cmd of ["gh api repos/o/r/pulls/5 {-i,--silent}", "gh {pr,view} 5"]) {
    it(cmd, () => assert.match(buildApiExpansionHint(cmd), /brace expansion/));
  }
  it("merge literal não ganha a dica", () => {
    assert.equal(buildApiExpansionHint("gh pr merge 5"), "");
  });
});
