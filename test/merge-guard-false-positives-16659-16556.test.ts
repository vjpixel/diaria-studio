/**
 * Dois bloqueios do guard de merge (#5716):
 * - #16556 (falso positivo): heredoc de Node que só monta texto, com crases
 *   escapadas, citando `cleanup-merged-worktrees.ts` ("merged" contava como o
 *   texto "merge").
 * - #16659: `gh api $R` segue bloqueado; a mensagem de bloqueio passa a citar o
 *   que disparou e o contorno, sem ecoar valores.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { isGhPrMergeCommand, stripInterpreterHeredocBody } from "../.claude/hooks/lib/gh-pr-merge-command.mjs";

const guard = (await import(new URL("../.claude/hooks/block-gh-pr-merge-subagent.mjs", import.meta.url).href)) as {
  detectMergeForGuard: (command: string, opts?: Record<string, unknown>) => { isMerge: boolean; error: string | null };
  buildBlockReason: (ctx?: Record<string, unknown>) => string;
  buildApiExpansionHint: (command: string) => string;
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

describe("#16659 — variável no endpoint de gh api segue bloqueada", () => {
  const kept: Record<string, string> = {
    "caso da issue": `R=${ENVS}\ngh api $R --jq .x`,
    "valor desconhecido": "gh api $R --jq .x",
    reatribuída: `R=${ENVS}\nR=${MERGE_EP}\ngh api -X PUT $R`,
    "cd && atribuição, uso após quebra de linha": "cd /nope && X=foo\ngh api -X PUT repos/o/r/pulls/5/merge$X",
    "cd && atribuição, uso após ;": "cd /nope && X=foo; gh api -X PUT repos/o/r/pulls/5/merge/$X",
    "cd em pipe && atribuição": "cd /wt | head && X=foo; gh api -X PUT repos/o/r/pulls/5/merge$X",
    "cd && endpoint condicional": `cd /nope && R=${ENVS}; gh api -X PUT $R`,
    "resolve para merge com PUT": `R=${MERGE_EP}\ngh api -X PUT $R`,
    "resolve para merge com campo": "R=repos/o/r/merges\ngh api $R -f base=master -f head=x",
    "método opaco": `R=${MERGE_EP}\ngh api -X $M $R`,
    "merge depois": `R=${ENVS}\ngh api $R\n${MERGE} 5`,
  };
  for (const [name, cmd] of Object.entries(kept)) {
    it(`continua bloqueado: ${name}`, () => assert.equal(detected(cmd), true, cmd));
  }
});

describe("#16659 — a mensagem de bloqueio cita o que disparou", () => {
  const reason = (command: string) => guard.buildBlockReason({ command, blockCause: "not-authorized" });

  it("caso da issue: nomeia a variável e diz o contorno, numa linha", () => {
    const text = reason(`R=${ENVS}\ngh api $R --jq .x`);
    assert.match(text, /expansão não resolvida: \$R\./);
    assert.match(text, /literal/);
    assert.match(text, /aspas duplas/);
    assert.ok(!guard.buildApiExpansionHint(`R=${ENVS}\ngh api $R`).includes("\n"));
  });
  it("o contorno sugerido de fato passa", () => {
    assert.equal(detected(`gh api ${ENVS} --jq .x`), false);
    assert.equal(detected(`R=${ENVS}\ngh api "$R" --jq .x`), false);
  });
  it("não ecoa valores: header, campo, default de ${} nem corpo de $()", () => {
    const hint = guard.buildApiExpansionHint(
      'gh api ${R:-SEGREDO1} -H "Authorization: SEGREDO2 $T" -f k=SEGREDO3 $(cat SEGREDO4)',
    );
    assert.match(hint, /\$R/);
    assert.match(hint, /\$\(…\)/);
    assert.doesNotMatch(hint, /SEGREDO/);
  });
  it("trecho longo é truncado", () => {
    const names = Array.from({ length: 40 }, (_, i) => `$VARIAVEL_${i}`).join(" ");
    const hint = guard.buildApiExpansionHint(`gh api ${names}`);
    assert.match(hint, /…\./);
    assert.ok(hint.length < 400, String(hint.length));
  });
  it("sem expansão, ou com merge literal junto, a mensagem não muda", () => {
    assert.equal(guard.buildApiExpansionHint(`${MERGE} 5`), "");
    assert.equal(guard.buildApiExpansionHint(`gh api -X PUT ${MERGE_EP}`), "");
    assert.equal(guard.buildApiExpansionHint(`gh api $R\n${MERGE} 5`), "");
  });
});

describe("#16659 — montar a mensagem nunca derruba o bloqueio", () => {
  const huge = `gh api -- ${"a ".repeat(300_000)}`;
  it("o detector lança nessa entrada (senão o caso não testa nada)", () => {
    assert.throws(() => isGhPrMergeCommand(huge, noAliases), RangeError);
  });
  it("aviso vazio e mensagem montada, sem exceção", () => {
    assert.equal(guard.buildApiExpansionHint(huge), "");
    assert.ok(guard.buildBlockReason({ command: huge, blockCause: "not-authorized" }).length > 0);
  });
});

describe("#16659 — literal colado à variável não vai para a mensagem", () => {
  for (const word of ['$R"SEGREDO"', "$R'SEGREDO'", '-X PUT "$R"SEGREDO', "$R\\SEGREDO", '$R""SEGREDO', "$R\\\nSEGREDO"]) {
    it(JSON.stringify(word), () => {
      const hint = guard.buildApiExpansionHint(`gh api ${word}`);
      assert.match(hint, /não resolvida: \$VAR\./);
      assert.doesNotMatch(hint, /SEGREDO/);
    });
  }
  for (const word of ["$R", '"$R" $S', "${R}"]) {
    it(`nome delimitado segue citado: ${word}`, () => {
      assert.match(guard.buildApiExpansionHint(`gh api ${word}`), /não resolvida: \$R/);
    });
  }
});
