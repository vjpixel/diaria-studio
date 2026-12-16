/**
 * #14599: os runners de etapa rodam no mesmo processo os contratos exatos de
 * `update-stage-status.ts` e `find-current-edition.ts --resolve` em vez de
 * subir um `node --import tsx`. Equivalência: para cada contrato, o mesmo
 * exit code, o mesmo stdout/stderr e o mesmo arquivo gravado que o CLI por
 * spawn. Formas fora do contrato voltam `undefined` (o runner faz o spawn).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { captureConsoleSync, tryStageRunInProcess } from "../scripts/lib/stage-run-inprocess.ts";
import { realExec as stage0 } from "../scripts/stage-0-run.ts";
import { realExec as stage1 } from "../scripts/stage-1-run.ts";
import { realExec as stage2 } from "../scripts/stage-2-run.ts";

const REPO = resolve(import.meta.dirname, "..");
const STAGE_STATUS = "scripts/update-stage-status.ts";
const RESOLVE = "scripts/lib/find-current-edition.ts";
const TSX = import.meta.resolve("tsx");

function spawnCli(script: string, args: string[], cwd: string) {
  // tsx por URL absoluta: o cwd do spawn é um root temporário sem node_modules.
  const r = spawnSync(process.execPath, ["--import", TSX, join(REPO, script), ...args], { cwd, encoding: "utf8" });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function tmp(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Tira os carimbos de tempo/máquina, que mudam entre duas execuções. */
function normalizeStatus(text: string): string {
  return text
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<ISO>")
    .replace(/\b\d{2}:\d{2}(:\d{2})?\b/g, "<HH:MM>")
    .replace(/"machine"\s*:\s*"[^"]*"/g, '"machine":"<M>"')
    // duração = diferença de relógio entre duas chamadas, varia por execução
    .replace(/"(duration_ms|pipeline_ms)"\s*:\s*\d+/g, '"$1":<MS>')
    .replace(/\b\d+(\.\d+)?\s?(ms|s|min|h)\b/g, "<DUR>");
}

/**
 * Troca o diretório temporário por um token, nas 3 grafias em que ele aparece:
 * a crua, a escapada de JSON (no Windows o stdout do CLI traz `C:\\\\Users\\\\...`
 * com a barra dobrada, #15732) e a com `/`. No Linux as 3 coincidem, então o
 * resultado é o mesmo de um `replaceAll(root, token)` simples.
 */
function scrubRoot(text: string, root: string, token: string): string {
  const jsonEscaped = JSON.stringify(root).slice(1, -1);
  return text
    .replaceAll(jsonEscaped, token)
    .replaceAll(root, token)
    .replaceAll(root.replaceAll("\\", "/"), token);
}

function readStatusFiles(editionDir: string): string {
  return ["stage-status.md", "_internal/stage-status.json"]
    .map((f) => join(editionDir, f))
    .filter((p) => existsSync(p))
    .map((p) => normalizeStatus(readFileSync(p, "utf8")))
    .join("\n----\n");
}

// Sequência real dos runners (stage-0: init, reconcile, running; done no fim;
// stage-1: done), mais as saídas de erro do CLI.
const STAGE_STATUS_SEQUENCE: string[][] = [
  ["--init"],
  ["--reconcile-running"],
  ["--stage", "0", "--status", "running"],
  ["--stage", "0", "--status", "done"],
  ["--stage", "1", "--status", "done"],
  ["--stage", "x", "--status", "done"],
];

test("update-stage-status: in-process == spawn (exit, stdout, stderr, arquivos) na sequência dos runners (#14599)", (t) => {
  const rootA = tmp(t, "uss-spawn-");
  const rootB = tmp(t, "uss-inproc-");
  // Mesmo path relativo nos dois roots: o stdout traz o path absoluto, que
  // difere só pelo root.
  const rel = "data/editions/2612/261214";
  for (const root of [rootA, rootB]) mkdirSync(join(root, rel), { recursive: true });

  for (const tail of STAGE_STATUS_SEQUENCE) {
    const argv = ["--edition-dir", rel, ...tail];
    // spawn com o mesmo rootDir: o CLI resolve --edition-dir contra o ROOT do
    // repo; para comparar, usamos path absoluto no spawn.
    const viaSpawn = spawnCli(STAGE_STATUS, ["--edition-dir", join(rootA, rel), ...tail], REPO);
    const inProc = tail[1] === "x"
      ? undefined
      : tryStageRunInProcess(STAGE_STATUS, argv, rootB);
    if (tail[1] === "x") {
      // Fora do contrato (stage não numérico): fica no spawn.
      assert.equal(tryStageRunInProcess(STAGE_STATUS, argv, rootB), undefined);
      assert.equal(viaSpawn.code, 2);
      continue;
    }
    assert.ok(inProc, `contrato ${tail.join(" ")} devia rodar in-process`);
    const label = tail.join(" ");
    assert.equal(inProc.code, viaSpawn.code, `exit de ${label}`);
    assert.equal(
      normalizeStatus(scrubRoot(inProc.stdout, rootB, "<ROOT>")),
      normalizeStatus(scrubRoot(viaSpawn.stdout, rootA, "<ROOT>")),
      `stdout de ${label}`,
    );
    assert.equal(
      normalizeStatus(scrubRoot(inProc.stderr, rootB, "<ROOT>").replaceAll(rel, "<REL>")),
      normalizeStatus(scrubRoot(scrubRoot(viaSpawn.stderr, join(rootA, rel), "<REL>"), rootA, "<ROOT>")),
      `stderr de ${label}`,
    );
    assert.equal(readStatusFiles(join(rootB, rel)), readStatusFiles(join(rootA, rel)), `arquivos depois de ${label}`);
  }
});

test("update-stage-status: aviso de backfill do applyUpdate sai no stderr capturado, nunca no stdout do runner (#14599)", (t) => {
  const root = tmp(t, "uss-warn-");
  const rel = "data/editions/2612/261215";
  mkdirSync(join(root, rel), { recursive: true });
  assert.equal(tryStageRunInProcess(STAGE_STATUS, ["--edition-dir", rel, "--init"], root)?.code, 0);
  const seen: string[] = [];
  const realLog = console.log;
  const realErr = console.error;
  console.log = (...a: unknown[]) => { seen.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { seen.push(a.join(" ")); };
  let r;
  try {
    // stage 1 done sem start e sem end do stage 0: applyUpdate avisa por console.error.
    r = tryStageRunInProcess(STAGE_STATUS, ["--edition-dir", rel, "--stage", "1", "--status", "done"], root);
  } finally {
    console.log = realLog;
    console.error = realErr;
  }
  assert.ok(r);
  assert.equal(r.code, 0);
  assert.deepEqual(seen, [], "nada pode vazar pelo console do runner");
  assert.match(r.stderr, /stage_start_(backfilled|unbackfillable)/);
  assert.doesNotThrow(() => JSON.parse(r.stdout));
});

test("find-current-edition --resolve: in-process == spawn, layout nested e flat (#14599)", (t) => {
  const root = tmp(t, "resolve-");
  mkdirSync(join(root, "data/editions/2612/261216"), { recursive: true });
  mkdirSync(join(root, "data/editions/261101"), { recursive: true }); // flat legado
  for (const aammdd of ["261216", "261101", "261231", "abc"]) {
    const viaSpawn = spawnCli(RESOLVE, ["--resolve", aammdd], root);
    const inProc = tryStageRunInProcess(RESOLVE, ["--resolve", aammdd], root);
    assert.ok(inProc);
    assert.deepEqual(inProc, viaSpawn, `--resolve ${aammdd}`);
  }
});

test("find-current-edition --resolve sem data/: mesmo erro do CLI (#14599)", (t) => {
  const root = tmp(t, "resolve-nodata-");
  const viaSpawn = spawnCli(RESOLVE, ["--resolve", "261216"], root);
  const inProc = tryStageRunInProcess(RESOLVE, ["--resolve", "261216"], root);
  assert.deepEqual(inProc, viaSpawn);
});

test("formas fora do contrato dos runners ficam no spawn (#14599)", () => {
  const root = "/unused";
  for (const argv of [
    ["--stage", "2"],
    ["--resolve"],
    ["--resolve", "261216", "--extra"],
  ]) assert.equal(tryStageRunInProcess(RESOLVE, argv, root), undefined, argv.join(" "));
  for (const argv of [
    ["--init"],
    ["--edition-dir", "x"],
    ["--edition-dir", "x", "--stage", "1", "--status", "done", "--cost-usd", "1"],
    ["--edition-dir", "x", "--stage", "1", "--status", "bogus"],
    ["--edition-dir", "x", "--init", "--reconcile-running"],
  ]) assert.equal(tryStageRunInProcess(STAGE_STATUS, argv, root), undefined, argv.join(" "));
  // pipeline-sentinel sem o handler carregado (`enableSentinelInProcess`): spawn.
  assert.equal(tryStageRunInProcess("scripts/pipeline-sentinel.ts", ["assert", "--edition", "261216", "--step", "1"], root), undefined);
});

for (const [stage, factory] of [stage0, stage1, stage2].entries()) {
  test(`stage ${stage}: realExec resolve a edição sem processo filho, num root sem tsx (#14599)`, (t) => {
    const root = tmp(t, `stage${stage}-resolve-`);
    mkdirSync(join(root, "data/editions/2612/261217"), { recursive: true });
    // root sem node_modules: um spawn de `node --import tsx` falharia aqui.
    const r = factory(root)(RESOLVE, ["--resolve", "261217"]);
    assert.deepEqual(r, { code: 0, stdout: "data/editions/2612/261217\n", stderr: "" });
  });
}

test("captureConsoleSync restaura o console mesmo quando a função lança (#14599)", () => {
  const before = console.error;
  assert.throws(() => captureConsoleSync(() => { throw new Error("boom"); }));
  assert.equal(console.error, before);
});

