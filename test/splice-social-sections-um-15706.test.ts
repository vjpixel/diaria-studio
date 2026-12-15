/**
 * #15706 — `splice-social-sections.ts --destaque um` encaixa o 4º post do USE
 * MELHOR (`## um`) nas duas seções (# Social e # Curto), com o mesmo strip de
 * comentários `<!-- char_count -->` do merge do Stage 2.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSplice } from "../scripts/splice-social-sections.ts";

const SOCIAL_MD = `# Social

## d1

Legenda do D1.

## d3

Legenda do D3.

## um

Legenda velha do 4o post.

# Curto

## d1

Curto do D1.

## um

Curto velho do 4o post.
`;

const SOCIAL_TMP = `## um

Legenda nova do 4o post.
<!-- char_count: 200 -->
`;
const CURTO_TMP = `## um

Curto novo do 4o post. <!-- char_count: 90 -->
`;

describe("splice-social-sections --destaque um (#15706)", () => {
  it("troca ## um de # Social e de # Curto sem misturar as fronteiras nem deixar comentário", () => {
    const dir = mkdtempSync(join(tmpdir(), "splice-um-15706-"));
    try {
      mkdirSync(join(dir, "_internal"));
      writeFileSync(join(dir, "03-social.md"), SOCIAL_MD);
      writeFileSync(join(dir, "_internal/03-social.tmp.md"), SOCIAL_TMP);
      writeFileSync(join(dir, "_internal/03-curto.tmp.md"), CURTO_TMP);
      const r = runSplice({ editionDir: dir, destaques: ["um"] });
      const md = readFileSync(join(dir, "03-social.md"), "utf8");
      assert.deepEqual(r.spliced, ["social:um", "curto:um"]);
      assert.ok(!md.includes("<!--"));
      assert.ok(!md.includes("velho"));
      assert.match(md, /## d3\n\nLegenda do D3\.\n\n## um\n\nLegenda nova do 4o post\.\n\n# Curto\n/);
      assert.match(md, /## d1\n\nCurto do D1\.\n\n## um\n\nCurto novo do 4o post\.\n$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("continua recusando destaque inválido", () => {
    assert.throws(() => runSplice({ editionDir: "x", destaques: ["d4"] }), /d1, d2, d3 ou um/);
  });
});
