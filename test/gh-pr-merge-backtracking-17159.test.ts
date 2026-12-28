import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isHeredocDataCommand } from "../.claude/hooks/lib/gh-pr-merge-command.mjs";

describe("#17159 — VAR_ARG/VAR_TEXT_FILE sem backtracking exponencial", () => {
  // 10 repetições: ~1,8 s sem o fix (~6x por repetição); com o fix, ~0 ms.
  // Ficar em 10 mantém a falha limitada: o `timeout` do node não interrompe
  // um regex síncrono, então 40 repetições travariam a CI sem o fix.
  const bomb = "a" + "$Bcccc".repeat(10) + "!";
  const commands: Record<string, string> = {
    "destino do cat": `cat > ${bomb} <<'EOF'\nx\nEOF`,
    "destino do cat entre aspas": `cat > "${bomb}" <<'EOF'\nx\nEOF`,
    "argumento do consumidor": `cat > x.md <<'EOF'\nx\nEOF\ngit commit ${bomb}`,
  };

  for (const [name, command] of Object.entries(commands)) {
    it(`${name} é rejeitado rápido`, () => {
      const start = performance.now();
      assert.equal(isHeredocDataCommand(command), false);
      const elapsed = performance.now() - start;
      assert.ok(elapsed < 500, `levou ${elapsed.toFixed(0)} ms`);
    });
  }

  it("$NOME e ${NOME} seguidos de texto continuam aceitos", () => {
    for (const path of ["$S/x.md", "${S}cccc.md", "a$Bcccc.md", '"$S/x.md"']) {
      assert.equal(isHeredocDataCommand(`cat > ${path} <<'EOF'\nx\nEOF\necho ok`), true, path);
    }
  });
});
