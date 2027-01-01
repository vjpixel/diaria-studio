/**
 * #14599: lint da newsletter, erro intencional, diff da Clarice e pedidos do
 * editor rodados no processo do runner. Um teste de equivalência por script:
 * exit code, stdout, stderr e a árvore do diretório temporário.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { tryStageRunInProcess } from "../scripts/lib/stage-run-inprocess.ts";
import {
  registerStage1LocalClisInProcess,
  registerStage2LocalClisInProcess,
  STAGE1_LOCAL_CLIS,
  STAGE2_LOCAL_CLIS,
} from "../scripts/stage-run-inprocess-handlers.ts";

const REPO = resolve(import.meta.dirname, "..");
const MTIME = new Date("2026-01-01T00:00:00Z");

registerStage1LocalClisInProcess(() => {});
registerStage2LocalClisInProcess(() => {});

type Ctx = { after: (fn: () => void) => void };
function tmp(t: Ctx): string {
  const dir = mkdtempSync(join(tmpdir(), "editorial-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Carimbos de hora gravados pelos CLIs mudam entre os dois lados. */
const noClock = (text: string) => text.replace(/\d{4}-\d{2}-\d{2}T\d{2}[:-]\d{2}[:-]\d{2}([.-]\d+)?Z/g, "<ts>");

function spawnCli(script: string, args: string[]) {
  const r = spawnSync(process.execPath, ["--import", "tsx", script, ...args], { cwd: REPO, encoding: "utf8" });
  assert.equal(r.error, undefined);
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function prepare(dir: string, files: Record<string, string>): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    const path = join(dir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, "utf8");
    utimesSync(path, MTIME, MTIME);
  }
}

function tree(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .sort()
      .map((p) => [noClock(relative(dir, p).replaceAll("\\", "/")), noClock(readFileSync(p, "utf8"))]),
  );
}

function equivalent(script: string, args: string[], dir: string, files: Record<string, string>) {
  prepare(dir, files);
  const child = spawnCli(script, args);
  const childTree = tree(dir);
  prepare(dir, files);
  const inProc = tryStageRunInProcess(script, args, REPO);
  assert.ok(inProc, `${script} deveria rodar in-process`);
  assert.deepEqual(
    { code: inProc.code, stdout: noClock(inProc.stdout), stderr: noClock(inProc.stderr) },
    { code: child.code, stdout: noClock(child.stdout), stderr: noClock(child.stderr) },
  );
  assert.deepEqual(tree(dir), childTree);
  return { result: inProc, files: childTree };
}

/** Exceção não tratada: o stack difere; o exit, a causa e o disco, não. */
function equivalentCrash(script: string, args: string[], dir: string, files: Record<string, string>, cause: RegExp) {
  prepare(dir, files);
  const child = spawnCli(script, args);
  const childTree = tree(dir);
  prepare(dir, files);
  const inProc = tryStageRunInProcess(script, args, REPO);
  assert.ok(inProc, `${script} deveria rodar in-process`);
  assert.equal(inProc.code, child.code);
  assert.equal(inProc.stdout, child.stdout);
  assert.match(child.stderr, cause);
  assert.match(inProc.stderr, cause);
  assert.deepEqual(tree(dir), childTree);
  return inProc;
}

test("os scripts convertidos estão registrados na etapa do runner que os chama", () => {
  for (const s of ["lint-newsletter-md", "render-erro-intencional", "plant-intentional-error", "clarice-diff", "derive-editor-requests"]) {
    assert.ok(STAGE2_LOCAL_CLIS[`scripts/${s}.ts`], s);
  }
  assert.ok(STAGE1_LOCAL_CLIS["scripts/derive-editor-requests.ts"]);
});

const REVIEWED =
  "**DESTAQUE 1 | 🤖 MODELOS**\n\n**[Título um](https://example.com/a)**\n**[Título dois](https://example.com/a)**\n\n" +
  "Texto do destaque.\n\nPor que isso importa:\nImporta.\n\n---\n\n**📡 RADAR**\n\n**[Item](https://example.com/r)**\nDescrição.\n";

test("lint-newsletter-md: in-process == spawn (--stage 2 --json, --check, modo completo, ausente e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/lint-newsletter-md.ts";
  const md = join(dir, "02-reviewed.md");
  const approved = join(dir, "_internal", "01-approved.json");
  const files = {
    "02-reviewed.md": REVIEWED,
    "_internal/01-approved.json": JSON.stringify({ highlights: [], radar: [{ url: "https://example.com/outro" }] }),
  };
  const stage = equivalent(script, ["--stage", "2", "--json", "--edition-dir", dir], dir, files);
  assert.match(stage.result.stdout, /"checks"/, "a fixture precisa chegar ao relatório");
  assert.equal(equivalent(script, ["--check", "titles-per-highlight", "--md", md], dir, files).result.code, 1);
  const d1 = REVIEWED.split("---")[0].replace("**[Título dois](https://example.com/a)**\n", "");
  const one = { "02-reviewed.md": `${d1}---\n\n${d1.replace("DESTAQUE 1", "DESTAQUE 2")}` };
  assert.equal(equivalent(script, ["--check", "titles-per-highlight", "--md", md], dir, one).result.code, 0);
  equivalent(script, ["--md", md, "--approved", approved], dir, files);
  assert.equal(equivalent(script, ["--md", md, "--approved", approved], dir, {}).result.code, 2);
  assert.equal(equivalent(script, [], dir, {}).result.code, 2);
});

const DECLARED =
  "Texto.\n\n**ERRO INTENCIONAL**\n\nNa última edição, {PREENCHER_REVEAL}.\n\nNessa edição, {PREENCHER_NARRATIVA_DO_ERRO}.\n";

test("render-erro-intencional: in-process == spawn (grava, sem mudança, preserva reveal, ausente e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/render-erro-intencional.ts";
  const md = join(dir, "261231", "02-reviewed.md");
  const errors = join(dir, "errors.jsonl");
  const args = ["--edition", "261231", "--md", md, "--errors", errors, "--editions-dir", dir];
  const files = {
    "261231/02-reviewed.md": DECLARED,
    "errors.jsonl": JSON.stringify({ edition: "261230", no_error: true }) + "\n",
  };
  const ok = equivalent(script, args, dir, files);
  assert.equal(ok.result.code, 0);
  assert.notEqual(ok.files["261231/02-reviewed.md"], DECLARED, "a fixture precisa exercitar a escrita");
  assert.ok(ok.files["261231/_internal/intentional-error.json"]);
  equivalent(script, args, dir, { ...files, ...ok.files });
  equivalent(script, [...args, "--preserve-existing-reveal"], dir, { ...files, ...ok.files });
  assert.equal(equivalent(script, args, dir, {}).result.code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

const PLANTABLE =
  "**📡 RADAR**\n\n**[US opens investigation into Anthropic and OpenAI](https://example.com/ftc)**\n" +
  "A medida é a primeira ação oficial de fiscalização sobre a Anthropic.\n\n---\n\n" +
  "**ERRO INTENCIONAL**\n\nNessa edição, {PREENCHER_NARRATIVA_DO_ERRO}.\n";

test("plant-intentional-error: in-process == spawn (planta, já preenchido, sem placeholder, sem candidato, ausente e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/plant-intentional-error.ts";
  const edition = join(dir, "261231");
  const args = ["--edition-dir", edition, "--jsonl", join(dir, "none.jsonl")];
  const planted = equivalent(script, args, dir, { "261231/02-reviewed.md": PLANTABLE });
  assert.equal(planted.result.code, 0);
  assert.match(planted.result.stdout, /"planted"/, "a fixture precisa exercitar o plantio");
  const again = equivalent(script, args, dir, planted.files);
  assert.match(again.result.stdout, /already_filled/);
  assert.equal(equivalent(script, args, dir, { "261231/02-reviewed.md": "Sem linha.\n" }).result.code, 1);
  const none = { "261231/02-reviewed.md": "Nessa edição, {PREENCHER_NARRATIVA_DO_ERRO}.\n" };
  assert.equal(equivalent(script, args, dir, none).result.code, 1);
  assert.equal(equivalent(script, args, dir, {}).result.code, 2);
  assert.equal(equivalent(script, [], dir, {}).result.code, 2);
});

test("clarice-diff: in-process == spawn (igual, mudou, reversão, ausente e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/clarice-diff.ts";
  const [orig, reviewed, out, pre] = ["orig.md", "reviewed.md", "diff.md", "pre.md"].map((f) => join(dir, f));
  const before = "Um parágrafo com erro de concordancia.\n\nOutro parágrafo.\n";
  const after = "Um parágrafo com erro de concordância.\n\nOutro parágrafo.\n";
  const same = equivalent(script, [orig, reviewed, out], dir, { "orig.md": before, "reviewed.md": before });
  assert.match(same.result.stderr, /sem alterações/);
  const changed = equivalent(script, [orig, reviewed, out], dir, { "orig.md": before, "reviewed.md": after });
  assert.ok(changed.files["diff.md"]);
  equivalent(script, [orig, reviewed, out, pre], dir, { "orig.md": before, "reviewed.md": after, "pre.md": after });
  assert.equal(equivalentCrash(script, [orig, reviewed, out], dir, {}, /ENOENT/).code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

test("derive-editor-requests: in-process == spawn (derive-stage1, snapshot-stage2, uso e comando inválido)", (t) => {
  const dir = tmp(t);
  const script = "scripts/derive-editor-requests.ts";
  const base = (command: string) => [command, "--edition", "261231", "--editions-dir", dir];
  const item = (url: string) => ({ url, title: "Titulo" });
  const files = {
    "261231/_internal/.step-1-gate.json": JSON.stringify({ auto_approved: false }),
    "261231/_internal/01-categorized.json": JSON.stringify({ highlights: [], radar: [item("https://example.com/a"), item("https://example.com/b")] }),
    "261231/_internal/01-approved.json": JSON.stringify({ highlights: [], radar: [item("https://example.com/a")] }),
    "261231/02-reviewed.md": REVIEWED,
    "261231/03-social.md": "# Social\n",
  };
  const derived = equivalent(script, base("derive-stage1"), dir, files);
  assert.equal(derived.result.code, 0);
  assert.match(derived.result.stdout, /[1-9]\d* pedidos derivados/, "a fixture precisa exercitar a escrita");
  equivalent(script, base("derive-stage1"), dir, derived.files);
  const snap = equivalent(script, base("snapshot-stage2"), dir, files);
  assert.equal(snap.result.code, 0);
  assert.ok(Object.keys(snap.files).length > Object.keys(files).length, "a fixture precisa gravar o snapshot");
  assert.equal(equivalent(script, base("nada"), dir, files).result.code, 2);
  assert.equal(equivalent(script, base("derive-stage1"), dir, {}).result.code, 2);
  assert.equal(equivalent(script, [], dir, {}).result.code, 2);
});
