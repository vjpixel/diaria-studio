/**
 * #16379: varredura de `scripts/`. Arquivo que toca a rede (`fetch`, `undici`,
 * `node:http(s)`, `page.goto`) cai em um de três casos, senão o teste falha:
 *
 *   1. importa `safe-fetch.ts` e não chama `fetch` direto: leitor de URL externa;
 *   2. só repassa `fetch` para uma função que já usa `safeFetch` (`pass_through`);
 *   3. só fala com destino fixo (`fixed`, na fixture, agrupado por motivo).
 *
 * Limite: a classificação é por arquivo. Um arquivo já em `fixed` que ganhe uma
 * leitura de URL externa não é pego; entrar na lista pede o motivo do grupo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { parseSource } from "../scripts/lib/ts-ast.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ALLOW = JSON.parse(readFileSync(join(ROOT, "test/fixtures/safe-fetch-fixed-destinations.json"), "utf8")) as {
  fixed: Record<string, string[]>;
  pass_through: string[];
};
const FIXED = new Set(Object.values(ALLOW.fixed).flat());
const PASS_THROUGH = new Set(ALLOW.pass_through);

/** Leitores de URL externa já migrados: nunca podem ir para a fixture. */
const THIRD_PARTY_READERS = [
  "scripts/check-cursos-links.ts",
  "scripts/discover-rss.ts",
  "scripts/enrich-inbox-articles.ts",
  "scripts/expand-inbox-aggregators.ts",
  "scripts/fetch-rss.ts",
  "scripts/fetch-source-text.ts",
  "scripts/late-refresh-candidates.ts",
  "scripts/lib/agent-issue-validator.ts",
  "scripts/lib/consensus-title-resolve.ts",
  "scripts/lib/extract-og.ts",
  "scripts/lib/fetch-sitemap.ts",
  "scripts/lib/inbox-title-resolve.ts",
  "scripts/lib/newsletter-opaque-redirect.ts",
  "scripts/lib/plano-gratuito-guia.ts",
  "scripts/lint-test-email-image-freshness.ts",
  "scripts/lint-test-email-link-tracking.ts",
  "scripts/stitch-newsletter.ts",
  "scripts/swap-destaque-link.ts",
  "scripts/verify-accessibility.ts",
  "scripts/verify-dates.ts",
];

const FETCH_NAMES = /^(fetch|fetchImpl|fetchFn|doFetch|baseFetch|rawFetch|httpFetch)$/;
const NETWORK_MODULES = /^(undici|node:https?|https?|axios|got|node-fetch)$/;

interface Scan {
  /** Toca a rede de algum jeito, ou importa o helper dela. */
  network: boolean;
  safe: boolean;
  /** Violações que valem para qualquer leitor de URL externa. */
  problems: string[];
}

type Declaration = ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement;

function declarationIn(binding: Declaration, name: string): Declaration | undefined {
  if (!binding.name) return undefined;
  if (ts.isIdentifier(binding.name)) return binding.name.text === name ? binding : undefined;
  for (const element of binding.name.elements) {
    const found = ts.isBindingElement(element) ? declarationIn(element, name) : undefined;
    if (found) return found;
  }
  return undefined;
}

/** Declaração de `name` no escopo léxico mais próximo de `from`. */
function declarationOf(from: ts.Node, name: string): Declaration | undefined {
  for (let scope = from.parent; scope; scope = scope.parent) {
    const bindings: Declaration[] = [];
    if (ts.isFunctionLike(scope)) bindings.push(...scope.parameters.filter(ts.isParameterDeclaration));
    if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope)) {
      for (const s of scope.statements) if (ts.isVariableStatement(s)) bindings.push(...s.declarationList.declarations);
    }
    for (const binding of bindings) {
      const found = declarationIn(binding, name);
      if (found) return found;
    }
  }
  return undefined;
}

/** `const fetch = spawnSync("git", ["fetch"])`: nome local que não é o global. */
function isShadowedFetch(use: ts.Identifier): boolean {
  const decl = declarationOf(use, "fetch");
  if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) return false;
  return (decl.parent.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) !== 0 &&
    !/globalThis|input\.fetch/.test(decl.initializer.getText());
}

/** Parâmetro ou variável cujo default é o próprio helper (`fetchImpl = safeFetch`). */
function defaultsToSafeFetch(callee: ts.Identifier): boolean {
  const init = declarationOf(callee, callee.text)?.initializer?.getText();
  return init !== undefined && /(^|\?\?\s*)safeFetch\b/.test(init);
}

function scan(source: string, file = "x.ts"): Scan {
  const sf = parseSource(file, source);
  const out: Scan = { network: false, safe: false, problems: [] };
  let goto = false;
  let guarded = false;
  const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;

  /** `fetch` como referência ao global (chamado ou passado adiante). */
  const isGlobalFetch = (n: ts.Identifier): boolean => {
    if (n.text !== "fetch") return false;
    const p = n.parent;
    if (ts.isPropertyAccessExpression(p) && p.name === n) return /^(globalThis|window|self)$/.test(p.expression.getText());
    const declares =
      ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignatureDeclaration(p) ||
      ts.isMethodDeclaration(p) || ts.isMethodSignatureDeclaration(p) || ts.isParameterDeclaration(p) || ts.isVariableDeclaration(p) ||
      ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isImportSpecifier(p) || ts.isBindingElement(p);
    return !(declares && p.name === n);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isTypeNode(n)) return;
    if (ts.isIdentifier(n) && isGlobalFetch(n) && !isShadowedFetch(n)) out.network = true;
    if (ts.isImportDeclaration(n) && n.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) {
      const from = (n.moduleSpecifier as ts.StringLiteral).text;
      if (/(^|\/)safe-fetch\.ts$/.test(from)) out.safe = out.network = true;
      if (NETWORK_MODULES.test(from)) out.network = true;
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
      const arg = n.arguments[0];
      if (callee.kind === ts.SyntaxKind.ImportKeyword && arg && ts.isStringLiteral(arg) && NETWORK_MODULES.test(arg.text)) {
        out.network = true;
      }
      if (FETCH_NAMES.test(name) && !(ts.isIdentifier(callee) && defaultsToSafeFetch(callee))) {
        out.network = true;
        out.problems.push(`linha ${line(n)}: chama ${name}() direto, use safeFetch`);
      }
      if (name === "goto" && ts.isPropertyAccessExpression(callee)) {
        out.network = true;
        goto = true;
      }
      if (name === "guardBrowserPage") guarded = true;
      if (ts.isIdentifier(callee) && name === "request" && out.network && !/dispatcher:\s*safeDispatcher/.test(n.getText())) {
        out.problems.push(`linha ${line(n)}: undici.request sem o dispatcher seguro`);
      }
      if (/^(text|arrayBuffer)$/.test(name) && ts.isPropertyAccessExpression(callee) && n.arguments.length === 0) {
        if (/^(res\d?|r|get|response)(\.body)?$/.test(callee.expression.getText())) {
          out.problems.push(`linha ${line(n)}: lê o corpo sem teto`);
        }
      }
    }
    n.forEachChild(visit);
  };
  visit(sf);
  if (goto && !guarded) out.problems.push("page.goto sem guardBrowserPage");
  return out;
}

/** Motivo da reprovação de um arquivo, ou null. */
function verdict(file: string, result: Scan): string | null {
  if (!result.network || FIXED.has(file)) return null;
  if (!result.safe && !PASS_THROUGH.has(file)) {
    return "toca a rede sem safe-fetch: URL externa usa safeFetch; destino fixo entra em test/fixtures/safe-fetch-fixed-destinations.json";
  }
  return result.problems.length ? result.problems.join("; ") : null;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    // `public/` é código de navegador: a rede dele é a do cliente.
    if (e.isDirectory()) return e.name === "node_modules" || e.name === "public" ? [] : sources(path);
    return /\.(ts|tsx|mts|js|mjs|cjs)$/.test(e.name) && !e.name.endsWith(".d.ts") ? [path] : [];
  });
}

const RESULTS = new Map(
  sources(join(ROOT, "scripts")).map((path) => {
    const file = relative(ROOT, path).replaceAll("\\", "/");
    return [file, scan(readFileSync(path, "utf8"), file)] as const;
  }),
);
// O helper é quem faz a requisição.
RESULTS.delete("scripts/lib/safe-fetch.ts");

describe("varredura: fetch direto de URL de terceiro é barrado (#16379)", () => {
  it("nenhum arquivo de scripts/ toca a rede fora dos três casos", () => {
    const failures = [...RESULTS].flatMap(([file, result]) => {
      const why = verdict(file, result);
      return why ? [`${file}: ${why}`] : [];
    });
    assert.deepEqual(failures, []);
  });
  it("leitores de URL externa usam o helper e ficam fora da fixture", () => {
    for (const file of THIRD_PARTY_READERS) {
      const result = RESULTS.get(file);
      assert.ok(result?.safe, `${file} não importa safe-fetch`);
      assert.ok(!FIXED.has(file) && !PASS_THROUGH.has(file), `${file} não pode estar na fixture`);
      assert.deepEqual(result.problems, [], file);
    }
  });
  it("a fixture não guarda arquivo que já não toca a rede", () => {
    const stale = [...FIXED, ...PASS_THROUGH].filter((file) => !RESULTS.get(file)?.network);
    assert.deepEqual(stale, []);
  });
  it("o detector pega as formas de fetch direto", () => {
    const bad = [
      "await fetch(url);",
      "const f = opts.fetchImpl ?? fetch; await f(url);",
      "await globalThis.fetch(url);",
      'import { request } from "undici"; await request(url);',
      'import https from "node:https"; https.get(url);',
      'const u = await import("undici");',
      "await page.goto(url);",
    ];
    for (const source of bad) assert.ok(verdict("scripts/novo.ts", scan(source)), source);
    const withHelper = 'import { safeFetch } from "./lib/safe-fetch.ts";\n';
    assert.equal(verdict("scripts/novo.ts", scan(`${withHelper}await safeFetch(url, {}, { fetchImpl: fetch });`)), null);
    for (const source of ["await fetch(url);", "await res.text();", "await page.goto(url);"]) {
      assert.ok(verdict("scripts/novo.ts", scan(withHelper + source)), source);
    }
    assert.equal(verdict("scripts/novo.ts", scan("interface X { fetch: typeof fetch }")), null);
  });
  it("`const fetch` local só sombreia o global no próprio escopo", () => {
    const local = 'function a() { const fetch = run("git", ["fetch"]); return fetch.status; }\n';
    assert.equal(verdict("scripts/novo.ts", scan(local)), null);
    assert.ok(verdict("scripts/novo.ts", scan(`${local}leitor(url, fetch);`)));
  });
  it("default `= safeFetch` só isenta chamadas do escopo que o declara", () => {
    const source =
      'import { safeFetch } from "./lib/safe-fetch.ts";\n' +
      "async function a(u: string, fetchImpl = safeFetch) { await fetchImpl(u); }\n";
    assert.equal(verdict("scripts/novo.ts", scan(source)), null);
    const other = "async function b(u: string, fetchImpl = fetch) { await fetchImpl(u); }";
    assert.match(verdict("scripts/novo.ts", scan(source + other)) ?? "", /linha 3: chama fetchImpl\(\) direto/);
  });
});

