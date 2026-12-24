import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { protectedPathWriteReason } from "../scripts/lib/protected-path-bash-write.mjs";

describe("mensagem do guard quando o alvo é apagar (#16799)", () => {
  const dir = "/r/.claude/skills/velha";
  for (const [kind, command] of [
    ["rm", "rm --"],
    ["unlink", "rm --"],
    ["rmdir", "rmdir --"],
    ["git rm", "git rm --"],
  ]) {
    it(`${kind}: diz que a exclusão é do editor e mostra o comando`, () => {
      const msg = protectedPathWriteReason({ kind, path: dir });
      assert.match(msg, /A exclusão é do editor/);
      assert.ok(msg.includes(`\`${command} ${dir}\``), msg);
      assert.doesNotMatch(msg, /Use o Edit\/Write/);
    });
  }
  it("-r só quando o comando original era recursivo", () => {
    assert.ok(protectedPathWriteReason({ kind: "rm", path: dir, recursive: true }).includes(`\`rm -r -- ${dir}\``));
    assert.match(protectedPathWriteReason({ kind: "rm", path: dir, recursive: false }), /não era recursivo/);
  });
  it("espaço e metacaractere vão entre aspas", () => {
    for (const [name, shown] of [
      ["a b", '"/r/.claude/skills/a b"'],
      ["a;b", "'/r/.claude/skills/a;b'"],
      ["a&$b", "'/r/.claude/skills/a&$b'"],
      ["a'b", "'/r/.claude/skills/a'\\''b'"],
    ]) {
      const msg = protectedPathWriteReason({ kind: "rm", path: `/r/.claude/skills/${name}` });
      assert.ok(msg.includes(`\`rm -- ${shown}\``), msg);
    }
  });
  it("caminho /c/... avisa que é do Git Bash", () => {
    assert.match(protectedPathWriteReason({ kind: "rm", path: "/c/r/.claude/skills/x" }), /Git Bash/);
  });
  it("alvo que sozinho não localiza o arquivo não vira comando", () => {
    for (const path of ["*", ".", "SKILL.md", ".mcp.json", ".claude/skills/x", ".claude", "../wt/.git/config", "$D/.claude/skills/x", "/r/.claude/skills/*", "/r/.claude/skills/x?", "/r/.claude/skills/[ab]"]) {
      const msg = protectedPathWriteReason({ kind: "rm", path, recursive: true });
      assert.match(msg, /Não há comando pronto/, path);
      assert.doesNotMatch(msg, /`rm( -r)? -- /, path);
    }
  });
  it("escrita e find -delete seguem com a mensagem de sempre", () => {
    for (const kind of ["sed -i", "git mv", "find -delete"]) {
      const msg = protectedPathWriteReason({ kind, path: dir });
      assert.match(msg, /Use o Edit\/Write/);
      assert.doesNotMatch(msg, /A exclusão é do editor/);
    }
  });
});
