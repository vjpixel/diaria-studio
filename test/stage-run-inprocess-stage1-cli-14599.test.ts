/**
 * #14599: CLIs locais da Etapa 1 rodados no processo do runner. Um teste de
 * equivalência por script (exit code, stdout, stderr e a árvore do diretório
 * temporário, sucesso e falha) e um de vazamento de estado global.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { tryStageRunInProcess } from "../scripts/lib/stage-run-inprocess.ts";
import { realExec } from "../scripts/stage-1-run.ts";
import {
  disableStage1InvariantsInProcess,
  enableStage1InvariantsInProcess,
  INVARIANTS_SCRIPT,
  registerStage1LocalClisInProcess,
  STAGE1_LOCAL_CLIS,
} from "../scripts/stage-run-inprocess-handlers.ts";

const REPO = resolve(import.meta.dirname, "..");
const MTIME = new Date("2026-01-01T00:00:00Z");

registerStage1LocalClisInProcess(() => {});
await enableStage1InvariantsInProcess(() => {});
after(() => disableStage1InvariantsInProcess());

type Ctx = { after: (fn: () => void) => void };
function tmp(t: Ctx): string {
  const dir = mkdtempSync(join(tmpdir(), "stage1-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Carimbos de hora gravados pelos CLIs (ISO e sufixo de backup) mudam entre os lados. */
const noClock = (text: string) => text.replace(/\d{4}-\d{2}-\d{2}T\d{2}[:-]\d{2}[:-]\d{2}([.-]\d+)?Z/g, "<ts>");

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function spawnCli(script: string, args: string[]): Run {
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
  const norm = (r: Run) => ({ code: r.code, stdout: noClock(r.stdout), stderr: noClock(r.stderr) });
  prepare(dir, files);
  const child = norm(spawnCli(script, args));
  const childTree = tree(dir);
  prepare(dir, files);
  const inProc = tryStageRunInProcess(script, args, REPO);
  assert.ok(inProc, `${script} deveria rodar in-process`);
  assert.deepEqual(norm(inProc), child);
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

test("list-active-sources: in-process == spawn (grava, stdout, formato inválido e ausente)", (t) => {
  const dir = tmp(t);
  const script = "scripts/list-active-sources.ts";
  const md = join(dir, "sources.md");
  const out = join(dir, "rss-batch.json");
  const files = {
    "sources.md":
      "## Fontes\n\n### Alfa\n- URL: https://example.com/a\n- RSS: https://example.com/feed\n- Query: `site:example.com IA`\n\n" +
      "### Beta\n- URL: https://example.org/b\n- Query: `site:example.org IA`\n",
  };
  const base = ["--sources", md];
  const ok = equivalent(script, [...base, "--format", "json", "--rss-only", "--out", out], dir, files);
  assert.equal(ok.result.code, 0);
  assert.match(ok.files["rss-batch.json"] ?? "", /Alfa/, "a fixture precisa exercitar a escrita");
  assert.equal(equivalent(script, [...base, "--websearch-only"], dir, files).result.code, 0);
  assert.equal(equivalent(script, [...base, "--format", "text"], dir, files).result.code, 0);
  assert.equal(equivalent(script, [...base, "--format", "xml"], dir, files).result.code, 1);
  assert.equal(equivalentCrash(script, base, dir, {}, /ENOENT/).code, 1);
});

const article = (url: string, extra: Record<string, unknown> = {}) => ({ url, title: "Titulo", summary: "Resumo do item.", ...extra });

test("verify-summary-integrity: in-process == spawn (ok, perda com run-log, ausente, JSON inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/verify-summary-integrity.ts";
  const args = ["--raw", join(dir, "raw.json"), "--check", join(dir, "check.json"), "--edition", "261231", "--log-root-dir", dir];
  const raw = JSON.stringify([article("https://example.com/a")]);
  assert.equal(equivalent(script, args, dir, { "raw.json": raw, "check.json": raw }).result.code, 0);
  const lost = JSON.stringify([{ url: "https://example.com/a", title: "Titulo" }]);
  const bad = equivalent(script, args, dir, { "raw.json": raw, "check.json": lost });
  assert.equal(bad.result.code, 1);
  assert.match(bad.files["data/run-log.jsonl"] ?? "", /verify-summary-integrity/, "a fixture precisa gravar o run-log");
  assert.equal(equivalent(script, args, dir, { "raw.json": raw }).result.code, 1);
  assert.equal(equivalentCrash(script, args, dir, { "raw.json": "{", "check.json": raw }, /SyntaxError/).code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

test("apply-same-fact-removal: in-process == spawn (remove, sem tema, JSON inválido e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/apply-same-fact-removal.ts";
  const approvedPath = join(dir, "01-approved.json");
  const theme = join(dir, "theme.json");
  const args = ["--approved", approvedPath, "--theme-check", theme, "--out-log", join(dir, "removed.json")];
  const files = {
    "01-approved.json": JSON.stringify({ highlights: [], radar: [article("https://example.com/r")], lancamento: [] }),
    "theme.json": JSON.stringify({
      same_fact_warnings: [
        {
          kind: "radar", item_title: "Titulo", item_url: "https://example.com/r", matched_edition: "261230",
          matched_title: "Antes", shared_products: ["x 1"], matched_bucket: "highlight", evidence: "title",
        },
      ],
    }),
  };
  const ok = equivalent(script, args, dir, files);
  assert.equal(ok.result.code, 0);
  assert.match(ok.result.stdout, /"removed":1/, "a fixture precisa exercitar a remoção");
  assert.equal(equivalent(script, args, dir, { "01-approved.json": files["01-approved.json"] }).result.code, 0);
  const current = ["--approved", approvedPath, "--current-edition", "261231", "--out-log", join(dir, "removed.json")];
  assert.equal(equivalent(script, current, dir, files).result.code, 0);
  assert.equal(equivalentCrash(script, args, dir, { "01-approved.json": "{" }, /\[error\].*JSON/).code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

const categorized = JSON.stringify({
  highlights: [],
  runners_up: [],
  lancamento: [article("https://openai.com/index/a", { score: 80 })],
  radar: [article("https://example.com/r", { score: 50 })],
  use_melhor: [],
  video: [],
});

test("render-categorized-md: in-process == spawn (grava, rerender com edição do editor, sem buckets e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/render-categorized-md.ts";
  const inbox = join(dir, "inbox.md");
  const args = ["--in", join(dir, "_internal", "01-categorized.json"), "--out", join(dir, "01-categorized.md"), "--edition", "261231", "--inbox-md", inbox];
  const files = { "_internal/01-categorized.json": categorized, "inbox.md": "" };
  const ok = equivalent(script, args, dir, files);
  assert.equal(ok.result.code, 0);
  assert.ok(ok.files["01-categorized.md"], "a fixture precisa exercitar a escrita");
  const edited = equivalent(script, args, dir, {
    ...files,
    "01-categorized.md": "## Radar\n\n1. https://example.com/r\n",
    "_internal/01-render-hash.json": JSON.stringify({ md_hash: "outro" }),
  });
  assert.match(edited.result.stderr, /curadoria do editor/);
  assert.equal(equivalent(script, args, dir, { "_internal/01-categorized.json": "{}" }).result.code, 1);
  assert.equal(equivalentCrash(script, args, dir, {}, /ENOENT/).code, 1);
  assert.equal(equivalent(script, [], dir, {}).result.code, 1);
});

test("validate-lancamentos (runner da Etapa 1): in-process == spawn (ok, imprensa e uso)", (t) => {
  const dir = tmp(t);
  const script = "scripts/validate-lancamentos.ts";
  const md = join(dir, "01-categorized.md");
  const lanc = (url: string) => ({ "01-categorized.md": `**🚀 LANÇAMENTOS**\n\n**[Introducing GPT-9](${url})**\nDescrição.\n\n---\n` });
  assert.equal(equivalent(script, [md], dir, lanc("https://openai.com/index/introducing-gpt-9")).result.code, 0);
  assert.equal(equivalent(script, [md], dir, lanc("https://example.com/noticia")).result.code, 1);
  assert.notEqual(equivalent(script, [], dir, {}).result.code, 0);
});

test("check-invariants --stage 1: in-process == spawn (ok, violação, regra única e uso)", (t) => {
  const dir = tmp(t);
  const args = (rule: string) => ["--stage", "1", "--rule", rule, "--edition-dir", `${dir}/`];
  const eia = args("categorized-has-eia-section");
  assert.equal(equivalent(INVARIANTS_SCRIPT, eia, dir, { "01-categorized.md": "## É IA?\n" }).result.code, 0);
  assert.equal(equivalent(INVARIANTS_SCRIPT, eia, dir, { "01-categorized.md": "## Radar\n" }).result.code, 1);
  assert.equal(equivalent(INVARIANTS_SCRIPT, args("top3-merit-warning"), dir, {}).result.code, 0);
  assert.equal(equivalent(INVARIANTS_SCRIPT, ["--stage", "1", "--edition-dir", `${dir}/`], dir, {}).result.code, 1);
  assert.equal(equivalent(INVARIANTS_SCRIPT, ["--stage", "1"], dir, {}).result.code, 2);
});

test("check-invariants: outras etapas seguem por spawn", () => {
  assert.equal(tryStageRunInProcess(INVARIANTS_SCRIPT, ["--stage", "0"], REPO), undefined);
  assert.equal(tryStageRunInProcess(INVARIANTS_SCRIPT, ["--static"], REPO), undefined);
});

test("root diferente do checkout segue por spawn", (t) => {
  const other = tmp(t);
  for (const script of [...Object.keys(STAGE1_LOCAL_CLIS), INVARIANTS_SCRIPT]) {
    assert.equal(tryStageRunInProcess(script, ["--stage", "1"], other), undefined, script);
  }
});

test("handlers em sequência não deixam estado global para o próximo", (t) => {
  const dir = tmp(t);
  const snapshot = () => ({
    argv: [...process.argv],
    cwd: process.cwd(),
    env: { ...process.env },
    exit: process.exit,
    exitCode: process.exitCode,
    out: process.stdout.write,
    err: process.stderr.write,
    listeners: process.eventNames().map((n) => [String(n), process.listenerCount(n)]),
  });
  const before = snapshot();
  // cada um falha (uso/arquivo ausente), o pior caso para process.exit/exitCode
  for (const script of Object.keys(STAGE1_LOCAL_CLIS)) {
    realExec(REPO)(script, script.endsWith("list-active-sources.ts") ? ["--sources", join(dir, "nada.md")] : []);
  }
  realExec(REPO)(INVARIANTS_SCRIPT, ["--stage", "1"]);
  assert.deepEqual(snapshot(), before);
});
