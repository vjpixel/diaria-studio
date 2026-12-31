/** #18052: `--diff AAMMDD` resolve a pasta da edição; pasta inexistente tem erro próprio. */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDiffEditionDir } from "../scripts/verify-scheduled-email.ts";

const root = mkdtempSync(join(tmpdir(), "diff-dir-"));
const dir = join(root, "data", "editions", "2612", "261231");
mkdirSync(dir, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

describe("resolveDiffEditionDir (#18052)", () => {
  it("AAMMDD e caminho chegam à mesma pasta", () => {
    for (const arg of ["261231", "data/editions/2612/261231", dir]) {
      assert.deepEqual(resolveDiffEditionDir(arg, root), { ok: true, editionDir: dir }, arg);
    }
  });

  it("edição inexistente: exit 3, erro cita a pasta e não o estado do Kit", () => {
    for (const arg of ["261229", "data/editions/2612/261229"]) {
      const r = resolveDiffEditionDir(arg, root);
      assert.ok(!r.ok, arg);
      assert.equal(r.exitCode, 3);
      assert.match(r.error, /pasta da edição não existe: .*261229/);
      assert.doesNotMatch(r.error, /newsletter-kit-published/);
    }
  });

  it("data/ desmontado: exit 3, não erro de uso", () => {
    const solto = mkdtempSync(join(root, "solto-"));
    symlinkSync(join(solto, "GoogleDrive-desmontado"), join(solto, "data"), process.platform === "win32" ? "junction" : "dir");
    for (const arg of ["261231", "data/editions/2612/261231"]) {
      const r = resolveDiffEditionDir(arg, solto);
      assert.ok(!r.ok, arg);
      assert.equal(r.exitCode, 3, arg);
      assert.match(r.error, /^não comparado: .*data\/ indisponível/);
    }
  });

  it("mainDiff usa resolveDiffEditionDir", () => {
    const src = readFileSync(new URL("../scripts/verify-scheduled-email.ts", import.meta.url), "utf8");
    assert.match(src, /async function mainDiff[\s\S]{0,400}resolveDiffEditionDir\(editionArg, root\)/);
  });

  it("#18111: data com barra no fim é a mesma edição", () => {
    for (const arg of ["261231/", "261231//", "261231\\"]) {
      assert.deepEqual(resolveDiffEditionDir(arg, root), { ok: true, editionDir: dir }, arg);
    }
  });

  it("#18111: erro de uso cita --diff, não --edition-dir", () => {
    for (const arg of ["", "/"]) {
      const r = resolveDiffEditionDir(arg, root);
      assert.ok(!r.ok, arg);
      assert.match(r.error, /--diff/);
      assert.doesNotMatch(r.error, /--edition-dir/);
    }
  });

  it("argumento vazio é erro de uso", () => {
    const r = resolveDiffEditionDir("", root);
    assert.ok(!r.ok);
    assert.equal(r.exitCode, 1);
  });
});
