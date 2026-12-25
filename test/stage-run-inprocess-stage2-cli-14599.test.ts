/**
 * #14599: CLIs locais da Etapa 2 rodados no processo do runner. Um teste de
 * equivalência por script: mesmo exit code, stdout, stderr e arquivo gravado
 * que o spawn.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tryStageRunInProcess } from "../scripts/lib/stage-run-inprocess.ts";
import { realExec } from "../scripts/stage-2-run.ts";
import { registerStage2LocalClisInProcess, STAGE2_LOCAL_CLIS } from "../scripts/stage-run-inprocess-handlers.ts";

const REPO = resolve(import.meta.dirname, "..");

type Ctx = { after: (fn: () => void) => void };
function tmp(t: Ctx): string {
  const dir = mkdtempSync(join(tmpdir(), "stage2-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function spawnCli(script: string, args: string[]) {
  const r = spawnSync(process.execPath, ["--import", "tsx", script, ...args], { cwd: REPO, encoding: "utf8" });
  assert.equal(r.error, undefined);
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Recria as fixtures antes de cada lado, para os dois partirem do mesmo disco. */
function equivalent(script: string, args: string[], files: Record<string, string>, outputs: string[] = []) {
  const reset = () => {
    for (const p of outputs) rmSync(p, { force: true });
    for (const [p, text] of Object.entries(files)) writeFileSync(p, text, "utf8");
  };
  const read = () => [...Object.keys(files), ...outputs].map((p) => (existsSync(p) ? readFileSync(p, "utf8") : null));
  reset();
  const child = spawnCli(script, args);
  const childFiles = read();
  reset();
  const inProc = tryStageRunInProcess(script, args, REPO);
  assert.ok(inProc, `${script} deveria rodar in-process`);
  assert.deepEqual(inProc, child);
  assert.deepEqual(read(), childFiles);
  return { result: inProc, files: childFiles };
}

test("normalize-newsletter: in-process == spawn", (t) => {
  const dir = tmp(t);
  const src = join(dir, "02-draft.md");
  const out = join(dir, "02-normalized.md");
  const md = "DESTAQUE 1 | PRODUTO\n\nTítulo — com travessão\nhttps://example.com/a\n\nTexto.\n";
  const ok = equivalent("scripts/normalize-newsletter.ts", ["--in", src, "--out", out], { [src]: md }, [out]);
  assert.equal(ok.result.code, 0);
  assert.ok(ok.files[1]);
  assert.equal(equivalent("scripts/normalize-newsletter.ts", ["--in", src], { [src]: md }).result.code, 1);
});

test("singularize-md-sections: in-process == spawn", (t) => {
  const path = join(tmp(t), "02-normalized.md");
  const md = "**🚀 LANÇAMENTOS**\n\n**[Um item](https://example.com/a)**\nDescrição.\n";
  const ok = equivalent("scripts/singularize-md-sections.ts", ["--md", path], { [path]: md });
  assert.equal(ok.result.code, 0);
  assert.notEqual(ok.files[0], md, "a fixture precisa exercitar a escrita");
  assert.equal(equivalent("scripts/singularize-md-sections.ts", [], {}).result.code, 1);
});

test("strip-emdashes-reviewed: in-process == spawn", (t) => {
  const dir = tmp(t);
  const path = join(dir, "02-reviewed.md");
  const md = "Uma frase — com travessão.\n";
  const script = "scripts/strip-emdashes-reviewed.ts";
  const ok = equivalent(script, ["--edition-dir", dir], { [path]: md });
  assert.equal(ok.result.code, 0);
  assert.notEqual(ok.files[0], md);
  assert.equal(equivalent(script, ["--edition-dir", join(dir, "nao-existe")], {}).result.code, 3);
  assert.equal(equivalent(script, [], {}).result.code, 1);
});

test("validate-frontmatter-yaml: in-process == spawn (ok, falha e uso)", (t) => {
  const dir = tmp(t);
  mkdirSync(join(dir, "_internal"));
  const md = join(dir, "02-reviewed.md");
  const json = join(dir, "_internal", "intentional-error.json");
  const script = "scripts/validate-frontmatter-yaml.ts";
  const record = { description: "d", location: "DESTAQUE 1", category: "factual", correct_value: "c", reveal: "r" };
  assert.equal(equivalent(script, ["--md", md], { [md]: "x\n", [json]: JSON.stringify(record) }).result.code, 0);
  assert.equal(equivalent(script, ["--md", md], { [md]: "x\n", [json]: "{}" }).result.code, 1);
  assert.equal(equivalent(script, [], {}).result.code, 2);
});

test("validate-section-structure: in-process == spawn (igual, mudou e ausente)", (t) => {
  const dir = tmp(t);
  const before = join(dir, "antes.md");
  const after = join(dir, "depois.md");
  const md = "**DESTAQUE 1 | PRODUTO**\n\nTexto.\n\n---\n\n**🚀 LANÇAMENTOS**\n\nItem.\n";
  const script = "scripts/validate-section-structure.ts";
  const args = ["--before", before, "--after", after];
  assert.equal(equivalent(script, args, { [before]: md, [after]: md }).result.code, 0);
  assert.equal(equivalent(script, args, { [before]: md, [after]: "Texto.\n" }).result.code, 1);
  assert.equal(equivalent(script, ["--before", before, "--after", join(dir, "nada.md")], { [before]: md }).result.code, 2);
});

test("exceção não tratada: mesmo exit code e causa no stderr; process.exit restaurado", (t) => {
  const missing = join(tmp(t), "nada.md");
  const args = ["--md", missing];
  const exit = process.exit;
  const inProc = realExec(REPO)("scripts/singularize-md-sections.ts", args);
  const child = spawnCli("scripts/singularize-md-sections.ts", args);
  assert.equal(inProc.code, child.code);
  assert.match(inProc.stderr, /ENOENT/);
  assert.match(child.stderr, /ENOENT/);
  assert.equal(process.exit, exit);
});

test("root ou cwd diferente do checkout: segue por spawn", (t) => {
  const other = tmp(t);
  for (const script of Object.keys(STAGE2_LOCAL_CLIS)) {
    assert.equal(tryStageRunInProcess(script, [], other), undefined, script);
  }
});

test("execução in-process anota o uso do script; fora do checkout não anota (#16535)", (t) => {
  const seen: string[] = [];
  registerStage2LocalClisInProcess((url) => seen.push(url));
  t.after(() => registerStage2LocalClisInProcess());
  const other = tmp(t);
  for (const script of Object.keys(STAGE2_LOCAL_CLIS)) {
    tryStageRunInProcess(script, [], other);
    assert.equal(tryStageRunInProcess(script, [], REPO)?.code !== undefined, true, script);
  }
  assert.deepEqual(seen, Object.keys(STAGE2_LOCAL_CLIS).map((s) => pathToFileURL(join(REPO, s)).href));
});
