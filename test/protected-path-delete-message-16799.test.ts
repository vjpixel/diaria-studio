import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { protectedPathWriteReason } from "../scripts/lib/protected-path-bash-write.mjs";

describe("mensagem do guard quando o alvo é apagar (#16799)", () => {
  const dir = "pasta/velha";
  for (const [kind, command] of [
    ["rm", "rm -r --"],
    ["unlink", "rm --"],
    ["rmdir", "rmdir --"],
    ["git rm", "git rm -r --"],
  ]) {
    it(`${kind}: diz que a exclusão é do editor e mostra o comando`, () => {
      const msg = protectedPathWriteReason({ kind, path: dir });
      assert.match(msg, /A exclusão é do editor/);
      assert.ok(msg.includes(`\`${command} ${dir}\``), msg);
      assert.doesNotMatch(msg, /Use o Edit\/Write/);
    });
  }
  it("caminho com espaço vai entre aspas", () => {
    const msg = protectedPathWriteReason({ kind: "rm", path: "pasta/a b" });
    assert.ok(msg.includes('`rm -r -- "pasta/a b"`'), msg);
  });
  it("escrita e find -delete seguem com a mensagem de sempre", () => {
    for (const kind of ["sed -i", "git mv", "find -delete"]) {
      const msg = protectedPathWriteReason({ kind, path: dir });
      assert.match(msg, /Use o Edit\/Write/);
      assert.doesNotMatch(msg, /A exclusão é do editor/);
    }
  });
});
