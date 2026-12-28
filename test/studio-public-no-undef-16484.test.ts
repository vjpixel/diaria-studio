/**
 * #16484: `revisao.js` chamava `escapeHtml` sem declarar nem importar, e a
 * função que mostraria o erro da prévia lançava ReferenceError. `tsc` do repo
 * não cobre `public/*.js` e não há eslint aqui, então o checker do TypeScript
 * (já dependência) roda sobre os arquivos do front procurando nome não
 * declarado e import inexistente.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as ts from "typescript/ast";
import {
  API,
  ModuleDetectionKind,
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
  flattenDiagnosticMessage,
} from "typescript/sync";
import { serverFS } from "typescript/fs";
import { parseSource } from "../scripts/lib/ts-ast.ts";
import { escapeHtml, escapeHtmlOrEmpty } from "../scripts/studio-ui/public/html-escape.js";
// @ts-expect-error -- módulo de browser sem .d.ts
import { previewSandboxFor } from "../scripts/studio-ui/public/revisao-guards.js";

const PUBLIC = resolve(import.meta.dirname, "..", "scripts", "studio-ui", "public");

// 2304/2552/2580-2584/2591-2593: "Cannot find name"; 2662/2663: faltou this/classe;
// 18004: shorthand sem valor; 2305/2307/2614: import de algo que não existe.
const CODES = new Set([2304, 2552, 2580, 2581, 2582, 2583, 2584, 2591, 2592, 2593, 2662, 2663, 18004, 2305, 2307, 2614]);

function undeclaredNames(files: string[], extra: Record<string, string> = {}): string[] {
  // O programa roda no processo nativo: os arquivos virtuais chegam por callback.
  using api = new API({
    fs: {
      readFile: (f) => extra[f] ?? serverFS.useOS,
      fileExists: (f) => f in extra || serverFS.useOS,
      directoryExists: (d) => Object.keys(extra).some((f) => f.startsWith(`${d}/`)) || serverFS.useOS,
      getAccessibleEntries: serverFS.useOS,
      realpath: serverFS.useOS,
      stat: serverFS.useOS,
      writeFile: serverFS.useOS,
      removeFile: serverFS.useOS,
    },
  });
  using program = api.createProgram([...files, ...Object.keys(extra)], {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    target: ScriptTarget.ES2022,
    module: ModuleKind.ESNext,
    moduleResolution: ModuleResolutionKind.Bundler,
    // Cada arquivo é um módulo: sem isto, função de um script sem import vira global dos outros.
    moduleDetection: ModuleDetectionKind.Force,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    types: [],
  });
  for (const f of files) assert.ok(program.getSourceFile(f), `fora do programa: ${f}`);
  return [
    ...program.getProgramDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ]
    .filter((d) => CODES.has(d.code))
    .map((d) => {
      const line = (d.startPosition?.line ?? -1) + 1;
      return `${d.fileName?.split("/").pop()}:${line} ${flattenDiagnosticMessage(d, " ")}`;
    });
}

const jsFiles = readdirSync(PUBLIC, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".js"))
  .map((f) => join(PUBLIC, f).replaceAll("\\", "/"));

describe("front do Studio: nome não declarado (#16484)", () => {
  it("o detector pega nome que só existe em outro arquivo", () => {
    const fake = "/virtual/a.js";
    const other = "/virtual/b.js";
    const found = undeclaredNames([], { [fake]: "escapeHtml('x');\n", [other]: "function escapeHtml() {}\n" });
    assert.equal(found.length, 1, found.join("\n"));
    assert.match(found[0], /^a\.js:1 .*escapeHtml/);
  });

  it("nenhum .js de public/ usa nome não declarado", () => {
    assert.ok(jsFiles.length > 30);
    assert.deepEqual(undeclaredNames(jsFiles), []);
  });

  it("só html-escape.js define o escape de HTML", () => {
    const copias = jsFiles.filter((f) => /&(amp|lt);/.test(readFileSync(f, "utf8")) && /\.replace\(\/&\/g/.test(readFileSync(f, "utf8")));
    assert.deepEqual(copias.map((f) => f.split("/").pop()), ["html-escape.js"]);
  });

  it("escapeHtml mantém o que cada tela mostrava para null/undefined", () => {
    assert.equal(escapeHtml(`<a b="c">&`), "&lt;a b=&quot;c&quot;&gt;&amp;");
    assert.equal(escapeHtml(null), "null");
    assert.equal(escapeHtmlOrEmpty(null), "");
    assert.equal(escapeHtmlOrEmpty(undefined), "");
  });
});

describe("revisão: erro da prévia aparece escapado (#16484)", () => {
  it("showPreviewError escreve a mensagem escapada no iframe", () => {
    const src = readFileSync(join(PUBLIC, "revisao.js"), "utf8");
    const sf = parseSource("revisao.js", src, ts.ScriptKind.JS);
    const declaracao = (nome: string) => {
      const fn = sf.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === nome);
      assert.ok(fn, nome);
      return fn.getText(sf);
    };
    // Só injeta o que revisao.js de fato importa do módulo comum: sem o import, ReferenceError.
    const importa = /import \{[^}]*\bescapeHtml\b[^}]*\} from "\.\/html-escape\.js"/.test(src);
    // #16367: o iframe chega em sandbox, como depois da aba do HTML final.
    const atributos = new Map([["sandbox", "allow-popups"]]);
    const frame = {
      srcdoc: "",
      removeAttribute: (nome: string) => void atributos.delete(nome),
      setAttribute: (nome: string, valor: string) => void atributos.set(nome, valor),
    };
    const show = new Function(
      "el",
      "previewSandboxFor",
      ...(importa ? ["escapeHtml"] : []),
      `${declaracao("applyPreviewSandbox")}; ${declaracao("showPreviewError")}; return showPreviewError;`,
    )({ previewFrame: frame }, previewSandboxFor, ...(importa ? [escapeHtml] : [])) as (err: unknown) => void;
    show(new Error("<img src=x onerror=alert(1)>"));
    assert.ok(frame.srcdoc.includes("Erro ao carregar preview: &lt;img src=x onerror=alert(1)&gt;"), frame.srcdoc);
    assert.equal(atributos.has("sandbox"), false, "a mensagem de erro não herda o sandbox da aba anterior");
  });
});
