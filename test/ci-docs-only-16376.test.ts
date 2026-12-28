/**
 * #16376: PR só de docs não roda `ci.yml`; `ci-docs-only.yml` publica o check
 * `test` nesse caso, e só nesse caso.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { DOCS_PATTERNS, isDocsOnly, parseFileLines } from "../scripts/ci-docs-only-check.ts";

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows");
const load = (f: string) => parse(readFileSync(resolve(DIR, f), "utf8"));

describe("espelho do check `test` para PR só de docs (#16376)", () => {
  it("os padrões são os mesmos do paths-ignore de ci.yml", () => {
    assert.deepEqual(
      DOCS_PATTERNS.map(([glob]) => glob),
      load("ci.yml").on.pull_request["paths-ignore"],
    );
  });

  it("só docs é só quando TODO arquivo é docs", () => {
    assert.ok(isDocsOnly(["CLAUDE.md", "docs/a.png", ".claude/skills/x/run.ts", "a/b/c.mdx"]));
    assert.ok(!isDocsOnly(["docs/a.md", "scripts/a.ts"]));
    assert.ok(!isDocsOnly(["scripts/docs/a.ts"]));
    assert.ok(!isDocsOnly([]));
  });

  it("rename de código para .md conta o nome antigo", () => {
    const paths = parseFileLines('["notas.md","scripts/a.ts"]\n["docs/b.md",null]\n');
    assert.deepEqual(paths, ["notas.md", "scripts/a.ts", "docs/b.md"]);
    assert.ok(!isDocsOnly(paths));
  });

  it("o job só se chama `test` quando docs_only, roda sem filtro de paths e só lê", () => {
    const wf = load("ci-docs-only.yml");
    assert.equal(wf.on.pull_request, null);
    assert.equal(
      wf.jobs.mirror.name,
      "${{ needs.classify.outputs.docs_only == 'true' && 'test' || 'espelho docs-only (n/a)' }}",
    );
    assert.equal(wf.jobs.mirror.needs, "classify");
    assert.equal(wf.jobs.mirror.if, undefined);
    assert.deepEqual(wf.permissions, { contents: "read", "pull-requests": "read" });
  });
});
