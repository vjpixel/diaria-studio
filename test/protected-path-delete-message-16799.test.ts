import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { protectedPathWriteReason } from "../scripts/lib/protected-path-bash-write.mjs";

describe("mensagem do guard quando o alvo é apagar (#16799)", () => {
  const dir = "/r/.claude/skills/velha";
  for (const kind of ["rm", "unlink", "rmdir", "git rm"]) {
    it(`${kind}: diz que a exclusão é do editor, sem montar comando`, () => {
      const msg = protectedPathWriteReason({ kind, path: dir });
      assert.match(msg, /A exclusão é do editor/);
      assert.match(msg, /alvo completo, conferido por você/);
      assert.match(msg, /nunca apague por outro caminho/);
      assert.doesNotMatch(msg, /`(git )?(rm|rmdir)( -r)? -- /);
      assert.doesNotMatch(msg, /Use o Edit\/Write/);
    });
  }
  it("escrita e find -delete seguem com a mensagem de sempre", () => {
    for (const kind of ["sed -i", "git mv", "find -delete"]) {
      const msg = protectedPathWriteReason({ kind, path: dir });
      assert.match(msg, /Use o Edit\/Write/);
      assert.doesNotMatch(msg, /A exclusão é do editor/);
    }
  });
});
