/**
 * #18017: partes puras da dispensa de repetir a CI (o que é doc, o que é
 * só-comentário, recusas por entrada de diff). O caminho com `git` está em
 * `merge-docs-only-gate-cli-18017.test.ts`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  commentOnlyRefusal,
  diffRefusals,
  isDocPath,
  parseRawDiff,
  proveEntry,
  type DiffEntry,
} from "../scripts/lib/merge-docs-only-gate.ts";

describe("isDocPath", () => {
  it("aceita só docs/**.md e o README da raiz", () => {
    for (const p of ["docs/a.md", "docs/sub/b.md", "README.md"]) assert.equal(isDocPath(p), true, p);
  });
  it("recusa prompt, regra executada e o resto", () => {
    for (const p of [
      ".claude/agents/x.md",
      ".claude/skills/a/SKILL.md",
      "context/editorial-rules.md",
      "CLAUDE.md",
      "docs/SKILL.md",
      "docs/AGENTS.md",
      "docs/dados.json",
      "workers/x/README.md",
      "seed/sources.csv",
    ]) {
      assert.equal(isDocPath(p), false, p);
    }
  });
});

describe("commentOnlyRefusal", () => {
  const same = (before: string, after: string, path = "scripts/a.ts") =>
    assert.equal(commentOnlyRefusal(path, before, after), null, after);
  const refused = (before: string, after: string, path = "scripts/a.ts") =>
    assert.notEqual(commentOnlyRefusal(path, before, after), null, after);

  it("comentário novo, editado ou removido passa", () => {
    same("// velho\nconst a = 1;\n", "/** novo\n * em duas linhas */\nconst a = 1; // fim\n");
    same("const a = 1;\n", "// cabeçalho\nconst a = 1;\n");
    same("#!/usr/bin/env node\n// a\nx();\n", "#!/usr/bin/env node\n// b\nx();\n", "scripts/a.mjs");
  });

  it("mudança de código recusa, inclusive dentro de string, template e regex", () => {
    refused("const a = 1;", "const a = 2;");
    refused('const u = "http://a.com";', 'const u = "http://b.com";');
    refused("const u = `x ${y} // um`;", "const u = `x ${y} // dois`;");
    refused("const r = /a\\/\\/um/;", "const r = /a\\/\\/dois/;");
    refused("const r = x.replace(/['\"]/g, '') + 'um';", "const r = x.replace(/['\"]/g, '') + 'dois';");
    refused("if (a) b();", "// if (a) b();\n");
  });

  it("comentário que cria quebra de linha muda o ASI e recusa", () => {
    refused("function f() { return 1 }", "function f() { return // x\n 1 }");
    refused("function f() { return 1 }", "function f() { return /* x\n */ 1 }");
  });

  it("diretiva ou marcador em comentário recusa", () => {
    refused("x();", "// @ts-expect-error\nx();");
    refused("x();", "x(); // eslint-disable-line");
    refused("// catch-ok: motivo\nx();", "x();");
    refused("// @ts-expect-error\nx();", "// @ts-expect-error\n\n// outra coisa\nx();");
    refused("a();\n// eslint-disable-next-line\nb();", "a();// eslint-disable-next-line\nb();");
    refused("x();", "/** @type {string} */\nx();", "scripts/a.mjs");
  });

  it("marcadores `@...:` e de PR em comentário recusam remoção e troca", () => {
    for (const marker of [
      "@uso-manual: rodar à mão",
      "@one-off-validity: até 2027-01-01",
      "@marca-nova sem dois-pontos",
      "@outra: x",
      "removal-declaration: nada relevante",
      "no-regression-test: só texto",
    ]) {
      refused(`// ${marker}\nx();`, "x();");
      refused(`/**\n * ${marker}\n */\nx();`, `/**\n * ${marker} mudou\n */\nx();`);
    }
    same("/** @see outro */\nx();", "/** texto */\nx();");
  });

  it("falha do parser propaga; arquivo lido mas não comparável recusa", () => {
    const boom = () => {
      throw new Error("processo do parser não subiu");
    };
    assert.throws(() => commentOnlyRefusal("scripts/a.ts", "// a\nx();", "// b\nx();", boom), /não subiu/);
    assert.match(commentOnlyRefusal("scripts/a.ts", "const a = 1; ¬", "const a = 1;") ?? "", /não foi possível analisar/);
  });

  it("diretiva intocada não impede editar o comentário acima dela", () => {
    same("// um\n// @ts-ignore\nx();", "// dois\n// @ts-ignore\nx();");
  });

  it("shebang trocado recusa", () => {
    refused("#!/usr/bin/env node\nx();", "#!/usr/bin/env tsx\nx();", "scripts/a.mjs");
  });

  it("linguagem sem parser e encoding duvidoso recusam", () => {
    for (const p of ["a.py", "a.sh", "a.tsx", "a.yml", "a.json"]) refused("# a", "# b", p);
    refused("// \uFFFD\nx();", "// ok\nx();");
  });
});

const entry = (over: Partial<DiffEntry>): DiffEntry => ({
  path: "docs/a.md",
  status: "M",
  oldMode: "100644",
  newMode: "100644",
  oldOid: "o",
  newOid: "n",
  ...over,
});

describe("proveEntry / diffRefusals", () => {
  const read = () => "const a = 1;";
  it("recusa symlink, submódulo, modo trocado e código criado ou apagado", () => {
    for (const e of [
      entry({ newMode: "120000" }),
      entry({ newMode: "160000" }),
      entry({ path: "scripts/a.ts", newMode: "100755" }),
      entry({ status: "T" }),
      entry({ path: "scripts/a.ts", status: "A", oldMode: "000000" }),
      entry({ path: "scripts/a.ts", status: "D", newMode: "000000" }),
      entry({ path: ".claude/hooks/a.mjs" }),
    ]) {
      assert.equal(proveEntry(e, read).ok, false, `${e.path} ${e.status} ${e.newMode}`);
    }
  });
  it("recusa interseção com a base, sem distinguir caixa, e diff vazio", () => {
    assert.deepEqual(diffRefusals([entry({})], ["docs/b.md"], read), []);
    assert.match(diffRefusals([entry({})], ["docs/A.md"], read)[0], /também mudou na base/);
    assert.match(diffRefusals([], [], read)[0], /vazio/);
  });
  it("parseRawDiff lança em saída cortada ou inesperada", () => {
    assert.throws(() => parseRawDiff(":100644 100644 x y M\0a\0"));
    assert.throws(() => parseRawDiff(`:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0docs/a`));
    assert.deepEqual(parseRawDiff(""), [] as DiffEntry[], "saída vazia");
  });
});
