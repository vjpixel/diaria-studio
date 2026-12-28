/**
 * #16369: parâmetro de contexto validado e JSON escapado dentro de <script>.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript/ast";
import { parseSource } from "../scripts/lib/ts-ast.ts";
import { jsonForScript } from "../workers/poll/src/lib.ts";
import { renderJogarGatePage } from "../workers/poll/src/web-gate.ts";

const BAD = '</script><b data-x="example.com">';

describe("jsonForScript (#16369)", () => {
  it("escapa <, >, &, U+2028 e U+2029 sem mudar o valor", () => {
    const value = { a: "<>&\u2028\u2029", b: [BAD] };
    const out = jsonForScript(value);
    assert.doesNotMatch(out, /[<>&\u2028\u2029]/);
    assert.deepEqual(JSON.parse(out), value);
  });
});

describe("renderJogarGatePage (#16369)", () => {
  it("valor fora do formato de edição não aparece no HTML", () => {
    for (const html of [renderJogarGatePage(BAD), renderJogarGatePage(null, BAD)]) {
      assert.ok(!html.includes("example.com"));
      assert.match(html, /var GATE_EDITION = "";/);
    }
  });

  it("edição válida segue chegando ao script", () => {
    assert.match(renderJogarGatePage("261222"), /var GATE_EDITION = "261222";/);
  });
});

/** JSON.stringify que acaba dentro de texto montado (template ou `+`), fora de log. */
function directStringifyInText(file: string, source: string): string[] {
  const sf = parseSource(file, source);
  const isStringify = (n: ts.Node): boolean =>
    ts.isCallExpression(n) && n.expression.getText(sf) === "JSON.stringify";
  const vars = new Set<string>();
  const found: string[] = [];
  const visit = (node: ts.Node, inText: boolean, inLog: boolean): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && isStringify(node.initializer)) {
      vars.add(node.name.getText(sf));
    }
    if (ts.isCallExpression(node) && /^console\./.test(node.expression.getText(sf))) inLog = true;
    if (ts.isTemplateSpan(node)) inText = true;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) inText = true;
    if (inText && !inLog && (isStringify(node) || (ts.isIdentifier(node) && vars.has(node.text)))) {
      found.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
    }
    node.forEachChild((c) => visit(c, inText, inLog));
  };
  visit(sf, false, false);
  return found;
}

describe("lint: JSON.stringify direto em <script> (#16369)", () => {
  it("o detector pega os casos", () => {
    assert.equal(directStringifyInText("a.ts", "const h = `<script>var a = ${JSON.stringify(x)};</script>`;").length, 1);
    assert.equal(directStringifyInText("b.ts", "const j = JSON.stringify(x); const h = `<script>${j}</script>`;").length, 1);
    assert.equal(directStringifyInText("c.ts", "console.log(`x ${JSON.stringify(x)}`);").length, 0);
  });

  it("nenhum arquivo de workers/poll/src usa JSON.stringify dentro de texto montado", () => {
    const dir = join(import.meta.dirname, "..", "workers", "poll", "src");
    const found = readdirSync(dir)
      .filter((f) => f.endsWith(".ts"))
      .flatMap((f) => directStringifyInText(f, readFileSync(join(dir, f), "utf8")));
    assert.deepEqual(found, []);
  });
});
