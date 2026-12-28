/** #16296: rascunho (`runtime: false`) não sai como box, nem por slot nem por pin. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDivulgacaoSnippet } from "../scripts/stitch-newsletter.ts";

describe("loadDivulgacaoSnippet e runtime: false", () => {
  it("recusa o rascunho; allowRuntimeExcluded (box que sai) ainda lê", () => {
    const root = mkdtempSync(join(tmpdir(), "rascunho-16296-"));
    mkdirSync(join(root, "data", "snippets"), { recursive: true });
    writeFileSync(join(root, "data", "snippets", "r.md"), "<!--\nruntime: false\n-->\n\n**📚 Livro** [ver](https://example.com/x)\n");
    assert.throws(() => loadDivulgacaoSnippet("r.md", root), /runtime: false/);
    assert.match(loadDivulgacaoSnippet("r.md", root, { allowRuntimeExcluded: true }) ?? "", /Livro/);
    rmSync(root, { recursive: true, force: true });
  });
});
