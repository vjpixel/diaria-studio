/**
 * #17372: parse pelo TypeScript 7 (processo nativo).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseSource } from "../scripts/lib/ts-ast.ts";
import { scanGeneratorSource } from "../scripts/lib/no-arrow-glyph-scan.ts";

describe("parseSource (#17372)", () => {
  it("posições valem sobre o texto de quem chamou, mesmo com BOM", () => {
    const source = "\uFEFFconst a = f('x');";
    const sf = parseSource("a.ts", source);
    const statement = sf.statements[0];
    assert.ok(statement);
    assert.equal(source.slice(statement.getStart(), statement.getEnd()), "const a = f('x');");
    assert.equal(statement.parent, sf);
    assert.equal(sf.text.length, source.length);
  });

  it("guard que fatia a fonte pelas posições aponta a coluna certa com BOM", () => {
    const semBom = scanGeneratorSource("x.ts", "const h = 'ir →';");
    const comBom = scanGeneratorSource("x.ts", "\uFEFFconst h = 'ir →';");
    assert.equal(semBom.length, 1);
    assert.deepEqual(comBom.map((f) => f.col), semBom.map((f) => f.col + 1));
  });
});
