/**
 * #16368: lint das interpolações em HTML montado no front do Studio.
 *
 * Toda `${...}` dentro de template com tag HTML, e toda parte dinâmica
 * atribuída a `innerHTML`/`outerHTML`/`srcdoc`/`insertAdjacentHTML`, precisa
 * ser `escapeHtml(...)`, um literal, ou constar em
 * `test/fixtures/studio-html-interpolations.json` (expressões já revisadas:
 * HTML montado por helper local, números, constantes). Expressão nova fora da
 * lista reprova: escape o valor ou monte com `textContent`; só registre na
 * lista o que comprovadamente não carrega texto externo.
 *
 * Regenerar a lista (depois de revisar cada entrada nova):
 *   UPDATE_STUDIO_HTML_LINT=1 npm run test:file -- test/studio-public-html-escape-16368.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as ts from "typescript/ast";
import { parseSource } from "../scripts/lib/ts-ast.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PUBLIC = join(ROOT, "scripts", "studio-ui", "public");
const FIXTURE = join(ROOT, "test", "fixtures", "studio-html-interpolations.json");

export function unescapedInterpolations(source: string, fileName = "x.js"): string[] {
  const sf = parseSource(fileName, source, ts.ScriptKind.JS);
  const found = new Set<string>();

  const flat = (e: ts.Expression): void => {
    if (ts.isParenthesizedExpression(e)) return flat(e.expression);
    if (ts.isStringLiteralLikeNode(e) || ts.isNumericLiteral(e)) return;
    if (ts.isTemplateExpression(e)) return e.templateSpans.forEach((s) => flat(s.expression));
    if (ts.isConditionalExpression(e)) {
      flat(e.whenTrue);
      return flat(e.whenFalse);
    }
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (
        op === ts.SyntaxKind.PlusToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      ) {
        flat(e.left);
        return flat(e.right);
      }
    }
    if (ts.isCallExpression(e) && e.expression.getText(sf) === "escapeHtml") return;
    found.add(e.getText(sf).replace(/\s+/g, " ").slice(0, 120));
  };

  const visit = (n: ts.Node): void => {
    if (ts.isTemplateExpression(n)) {
      const literal = n.head.text + n.templateSpans.map((s) => s.literal.text).join("");
      if (/<\/?[a-z]/i.test(literal)) n.templateSpans.forEach((s) => flat(s.expression));
    }
    if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.EqualsToken || n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) &&
      ts.isPropertyAccessExpression(n.left) &&
      /^(innerHTML|outerHTML|srcdoc)$/.test(n.left.name.text)
    ) {
      flat(n.right);
    }
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "insertAdjacentHTML" &&
      n.arguments[1]
    ) {
      flat(n.arguments[1]);
    }
    n.forEachChild(visit);
  };
  visit(sf);
  return [...found].sort();
}

function scanPublic(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const f of readdirSync(PUBLIC).filter((n) => n.endsWith(".js")).sort()) {
    const found = unescapedInterpolations(readFileSync(join(PUBLIC, f), "utf8"), f);
    if (found.length) out[f] = found;
  }
  return out;
}

describe("front do Studio: interpolação em HTML passa por escapeHtml (#16368)", () => {
  it("o detector pega texto cru em innerHTML e aceita escapeHtml", () => {
    assert.deepEqual(unescapedInterpolations('el.innerHTML = `<b>${event.message}</b>`;'), ["event.message"]);
    assert.deepEqual(unescapedInterpolations('el.innerHTML = "<b>" + msg + "</b>";'), ["msg"]);
    assert.deepEqual(unescapedInterpolations('el.innerHTML = `<b>${escapeHtml(msg)}</b>`;'), []);
    assert.deepEqual(unescapedInterpolations("el.textContent = `${msg}`;"), []);
  });

  it("não há interpolação nova sem escape em public/", () => {
    const current = scanPublic();
    if (process.env.UPDATE_STUDIO_HTML_LINT === "1") writeFileSync(FIXTURE, JSON.stringify(current, null, 2) + "\n");
    const reviewed = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, string[]>;
    const novas = Object.entries(current).flatMap(([f, list]) =>
      list.filter((e) => !reviewed[f]?.includes(e)).map((e) => `${f}: \${${e}}`),
    );
    assert.deepEqual(novas, [], "interpolação sem escapeHtml (ver cabeçalho deste teste)");
  });

  it("a linha de run-log não é mais montada com innerHTML", () => {
    for (const f of ["app.js", "edicao.js"]) {
      const src = readFileSync(join(PUBLIC, f), "utf8");
      assert.ok(src.includes("buildLogRow("), f);
      assert.doesNotMatch(src, /class="lvl"/, f);
    }
  });
});
