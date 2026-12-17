import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { realExec } from "../scripts/stage-0-run.ts";
import { tryStageRunInProcess } from "../scripts/lib/stage-run-inprocess.ts";
import { runFindLastEditionWithFbCli } from "../scripts/find-last-edition-with-fb.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = "scripts/find-last-edition-with-fb.ts";

test("FB lookup: contrato do runner equivale ao CLI real, sem vazar stdout (#14599)", () => {
  for (const current of ["000000", "991231"]) {
    const args = ["--current", current];
    const child = spawnSync(process.execPath, ["--import", "tsx", SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });
    assert.equal(child.error, undefined);
    const expected = { code: child.status, stdout: child.stdout, stderr: child.stderr };
    assert.deepEqual(tryStageRunInProcess(SCRIPT, args, ROOT), expected);
    assert.deepEqual(realExec(ROOT)(SCRIPT, args), expected);
  }
});

test("FB lookup: layouts legado/nested, internal, ordem e chamadas repetidas (#14599)", (t) => {
  const root = mkdtempSync(join(tmpdir(), "fb-inproc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const exec = realExec(root);
  assert.deepEqual(exec(SCRIPT, ["--current", "261217"]), { code: 0, stdout: "", stderr: "" });
  for (const rel of ["261214", "2612/261215/_internal", "2612/261217/_internal"]) {
    const dir = join(root, "data/editions", rel);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "06-social-published.json"), "{}");
  }
  for (const [current, expected] of [["261215", "data/editions/261214"], ["261217", "data/editions/2612/261215"], ["261214", ""]]) {
    assert.deepEqual(exec(SCRIPT, ["--current", current]), { code: 0, stdout: expected, stderr: "" });
  }
});

test("FB lookup: flags desconhecidas e datas inválidas continuam no spawn (#14599)", () => {
  for (const args of [[], ["--current", "invalid"], ["--current", "261217", "--extra"], ["--current=261217"]]) {
    assert.equal(tryStageRunInProcess(SCRIPT, args, ROOT), undefined);
  }
  const child = spawnSync(process.execPath, ["--import", "tsx", SCRIPT, "--current", "invalid"], { cwd: ROOT, encoding: "utf8" });
  assert.deepEqual(runFindLastEditionWithFbCli(["--current", "invalid"]), {
    code: child.status, stdout: child.stdout, stderr: child.stderr,
  });
});
