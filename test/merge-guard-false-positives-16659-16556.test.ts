/**
 * Dois falsos positivos do guard de merge (#5716):
 * - #16556: heredoc de Node que só monta texto, com crases escapadas, citando
 *   `cleanup-merged-worktrees.ts` ("merged" contava como o texto "merge").
 * - #16659: `gh api $R` com `R` atribuída como texto fixo no próprio comando.
 * Cada liberação vem com as formas que têm de continuar bloqueadas.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { isGhPrMergeCommand, stripInterpreterHeredocBody } from "../.claude/hooks/lib/gh-pr-merge-command.mjs";

const guard = (await import(new URL("../.claude/hooks/block-gh-pr-merge-subagent.mjs", import.meta.url).href)) as {
  detectMergeForGuard: (command: string, opts?: Record<string, unknown>) => { isMerge: boolean; error: string | null };
};

const noAliases = { aliases: new Map<string, string>() };
const detected = (cmd: string) =>
  guard.detectMergeForGuard(cmd, { detect: (c: string) => isGhPrMergeCommand(c, noAliases) }).isMerge;

const NODE_REAL = readFileSync(
  new URL("./fixtures/merge-guard-16556/node-heredoc.sh.txt", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");
const MERGE = ["gh", "pr", "merge"].join(" ");
const ENVS = "repos/vjpixel/diaria-studio/environments";
const MERGE_EP = "repos/o/r/pulls/5/merge";

describe("#16556 — heredoc de interpretador que só monta texto", () => {
  it("o trecho reduzido da issue é liberado", () => {
    assert.equal(detected(NODE_REAL), false);
  });
  for (const head of ["node - <<'E'", "python3 - <<'E'", "cat > /tmp/x.md <<'E'"]) {
    it(`liberado: ${head}`, () => {
      assert.equal(detected(NODE_REAL.replace("node - <<'E'", head)), false);
    });
  }
  for (const head of ["bash <<'E'", "sh - <<'E'", "bash <<E", "node - <<'E' | sh"]) {
    it(`heredoc com merge real continua bloqueado: ${head}`, () => {
      assert.equal(detected(`${head}\n${MERGE} 5\nE`), true);
    });
  }
  it("merge depois do fecho continua bloqueado", () => {
    assert.equal(detected(`${NODE_REAL}${MERGE} 5`), true);
  });
  for (const cited of ["gh", "merge", MERGE_EP, "mergePullRequest", "mergeBranch", "repos/o/r/merges", "MERGE"]) {
    it(`corpo que cita ${cited} segue na leitura fail-closed`, () => {
      assert.equal(stripInterpreterHeredocBody(NODE_REAL.replace("Origem:", `Origem: ${cited}`)), null);
    });
  }
});

describe("#16659 — variável com valor literal no próprio comando", () => {
  const free: Record<string, string> = {
    "caso da issue": `R=${ENVS}\ngh api $R --jq .x`,
    "com chaves e sufixo": `R=${ENVS}\ngh api \${R}/bot-pr --jq .name`,
    "valor entre aspas, ; e &&": `R="${ENVS}"; gh api $R && echo ok`,
    "o fluxo da issue": [
      `R=${ENVS}`,
      "# cria o ambiente",
      "gh api -X PUT $R/bot-pr --input env.json",
      "gh api -X POST $R/bot-pr/deployment-branch-policies \\",
      "  -f name=master",
      "gh api $R --jq '.environments[].name' 2>&1 | head -5",
    ].join("\n"),
    "cd antes": `cd /wt && R=${ENVS} && gh api $R`,
    "cd antes com ;": `cd /wt; R=${ENVS}\ngh api $R`,
    "cd antes em outra linha": `cd /wt\nR=${ENVS}\ngh api $R`,
  };
  for (const [name, cmd] of Object.entries(free)) {
    it(`liberado: ${name}`, () => assert.equal(detected(cmd), false, cmd));
  }

  it("muitas variáveis em aspas que não casam não travam o hook (backtracking)", () => {
    const cmd = `R=${ENVS}\ngh api "${"$ABCDEFGHIJKL".repeat(40)}\``;
    const start = Date.now();
    detected(cmd);
    assert.ok(Date.now() - start < 2000);
  });

  const kept: Record<string, string> = {
    "valor desconhecido": "gh api $R --jq .x",
    "outra variável sem atribuição": `R=${ENVS}\ngh api $S --jq .x`,
    "valor vindo de expansão": `R=$X\ngh api $R`,
    "valor de substituição": `R=$(cat x)\ngh api $R`,
    reatribuída: `R=${ENVS}\nR=${MERGE_EP}\ngh api -X PUT $R`,
    "reatribuída depois do uso": `R=${ENVS}\ngh api $R\nR=$X\ngh api $R`,
    "reatribuída por read": `R=${ENVS}\nread R\ngh api $R`,
    "reatribuída por for": `R=${ENVS}\nfor R in $X; do gh api $R; done`,
    "reatribuída por export": `R=${ENVS}\nexport R=$X\ngh api $R`,
    "reatribuída por printf -v": `R=${ENVS}\nprintf -v R %s "$X"\ngh api $R`,
    "reatribuída por echo com expansão": `R=${ENVS}\necho \${R:=x} $((R=1))\ngh api $R`,
    "atribuição condicional": `false && R=${ENVS}\ngh api $R`,
    "cd && atribuição, uso após quebra de linha": "cd /nope && X=foo\ngh api -X PUT repos/o/r/pulls/5/merge$X",
    "cd && atribuição, uso após ;": "cd /nope && X=foo; gh api -X PUT repos/o/r/pulls/5/merge/$X",
    "cd em pipe && atribuição": "cd /wt | head && X=foo; gh api -X PUT repos/o/r/pulls/5/merge$X",
    "cd && endpoint condicional": `cd /nope && R=${ENVS}; gh api -X PUT $R`,
    "atribuição em ramo ||": `true || R=${ENVS}; gh api $R`,
    "atribuição só como prefixo": `R=${ENVS} gh api $R`,
    "atribuição em subshell": `(R=${ENVS})\ngh api $R`,
    "atribuição num pipe": `R=${ENVS} | cat\ngh api $R`,
    "atribuição em background": `R=${ENVS} & gh api $R`,
    "IFS alterado": `IFS=/\nR=${ENVS}\ngh api $R`,
    "nome especial do bash": `_=${ENVS}\ngh api $_`,
    "valor com espaço": `R="${ENVS} -XPUT"\ngh api $R`,
    "valor que é flag": `R=-XPUT\ngh api $R ${MERGE_EP}`,
    "valor com glob": `R=repos/*\ngh api $R`,
    "bash -c não herda a variável": `R=${ENVS}\nbash -c 'gh api $R'`,
    "resolve para merge com PUT": `R=${MERGE_EP}\ngh api -X PUT $R`,
    "resolve para merge com campo": "R=repos/o/r/merges\ngh api $R -f base=master -f head=x",
    "resolve parte e o resto leva a merge": "R=repos/o/r/pulls\ngh api -X PUT $R/5/merge",
    "resolve para graphql de merge":
      "E=graphql\ngh api $E -f query='mutation { mergePullRequest(input:{}) { clientMutationId } }'",
    "merge depois": `R=${ENVS}\ngh api $R\n${MERGE} 5`,
    "método opaco": `R=${MERGE_EP}\ngh api -X $M $R`,
    "nome colado a aspas": "R=repos/o/r/pulls/5/\nRmerge=x\ngh api -X PUT $R'merge'",
    "nome colado depois de aspas duplas": 'R=repos/o/r/pulls/5/\nRmerge=x\ngh api -X PUT "$R"merge',
    "nome colado por barra": "R=repos/o/r/pulls/5/\nRmerge=x\ngh api -X PUT $R\\merge",
    "nome colado por continuação de linha": "R=repos/o/r/pulls/5/\nRmerge=x\ngh api -X PUT $R\\\nmerge",
  };
  for (const [name, cmd] of Object.entries(kept)) {
    it(`continua bloqueado: ${name}`, () => assert.equal(detected(cmd), true, cmd));
  }
});
