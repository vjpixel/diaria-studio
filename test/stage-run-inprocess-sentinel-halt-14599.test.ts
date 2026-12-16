/**
 * #14599 (resíduo): `render-halt-banner.ts` e `pipeline-sentinel.ts` rodam no
 * mesmo processo dos runners de etapa. Equivalência com o CLI por spawn: mesmo
 * exit code, mesmo stdout/stderr e mesmos arquivos gravados; formas que
 * precisam de rede (halt com e-mail) ou de espera real ficam no spawn.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { tryStageRunInProcess } from "../scripts/lib/stage-run-inprocess.ts";
import {
  disableSentinelInProcess,
  enableSentinelInProcess,
  registerHaltBannerInProcess,
} from "../scripts/stage-run-inprocess-handlers.ts";

registerHaltBannerInProcess(); // os runners fazem o mesmo na carga

const REPO = resolve(import.meta.dirname, "..");
const HALT = "scripts/render-halt-banner.ts";
const SENTINEL = "scripts/pipeline-sentinel.ts";
const TSX = import.meta.resolve("tsx");

function spawnCli(script: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  // FORCE_COLOR/NO_COLOR só existem quando o caso pede (vazios, o Node avisa).
  for (const k of ["FORCE_COLOR", "NO_COLOR"]) if (!(k in env)) delete childEnv[k];
  const r = spawnSync(process.execPath, ["--import", TSX, join(REPO, script), ...args], {
    cwd,
    encoding: "utf8",
    env: childEnv,
  });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function tmp(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withConfig(root: string, policy: "legacy" | "urgent_only"): void {
  writeFileSync(join(root, "platform.config.json"), JSON.stringify({ notifications: { email_policy: policy } }));
}

const HALT_ARGS = ["--stage", "1 — Pesquisa", "--reason", "motivo de teste", "--action", "ação de teste"];

test("render-halt-banner: --warning, --no-push e urgent_only in-process == spawn (#14599)", (t) => {
  const root = tmp(t, "halt-inproc-");
  withConfig(root, "urgent_only");
  for (const argv of [
    [...HALT_ARGS, "--warning"],
    [...HALT_ARGS, "--no-push"],
    HALT_ARGS, // urgent_only: o e-mail nunca sai, banner só no stdout
  ]) {
    const viaSpawn = spawnCli(HALT, argv, root);
    const inProc = tryStageRunInProcess(HALT, argv, root);
    assert.ok(inProc, argv.join(" "));
    assert.deepEqual(inProc, viaSpawn, argv.join(" "));
    assert.match(inProc.stdout, /PIPELINE|AVISO/);
  }
});

test("render-halt-banner: FORCE_COLOR e NO_COLOR dão a mesma saída do spawn (#14599)", (t) => {
  const root = tmp(t, "halt-color-");
  withConfig(root, "urgent_only");
  for (const [warning, env] of [
    [false, { FORCE_COLOR: "1" }],
    [true, { FORCE_COLOR: "1" }],
    [false, { NO_COLOR: "1" }],
  ] as const) {
    const argv = warning ? [...HALT_ARGS, "--warning"] : HALT_ARGS;
    const viaSpawn = spawnCli(HALT, argv, root, env);
    const saved = { f: process.env.FORCE_COLOR, n: process.env.NO_COLOR };
    delete process.env.FORCE_COLOR;
    delete process.env.NO_COLOR;
    Object.assign(process.env, env);
    let inProc;
    try {
      inProc = tryStageRunInProcess(HALT, argv, root);
    } finally {
      for (const [k, v] of [["FORCE_COLOR", saved.f], ["NO_COLOR", saved.n]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    assert.ok(inProc);
    assert.deepEqual(inProc, viaSpawn, JSON.stringify(env));
  }
});

test("render-halt-banner: argumento faltando == uso do CLI (exit 2) (#14599)", (t) => {
  const root = tmp(t, "halt-usage-");
  const argv = ["--stage", "1"];
  const viaSpawn = spawnCli(HALT, argv, root);
  assert.equal(viaSpawn.code, 2);
  assert.deepEqual(tryStageRunInProcess(HALT, argv, root), viaSpawn);
});

test("render-halt-banner: halt com e-mail (política legacy) segue no spawn (#14599)", (t) => {
  const root = tmp(t, "halt-legacy-");
  withConfig(root, "legacy");
  assert.equal(tryStageRunInProcess(HALT, HALT_ARGS, root), undefined);
  // sem platform.config.json o default também é legacy
  assert.equal(tryStageRunInProcess(HALT, HALT_ARGS, tmp(t, "halt-noconfig-")), undefined);
  // --warning e --no-push nunca mandam e-mail, mesmo em legacy
  assert.ok(tryStageRunInProcess(HALT, [...HALT_ARGS, "--warning"], root));
  assert.ok(tryStageRunInProcess(HALT, [...HALT_ARGS, "--no-push"], root));
});

// --- pipeline-sentinel -----------------------------------------------------

function normalize(text: string, root: string): string {
  return text
    .replaceAll(root, "<ROOT>")
    .replaceAll(root.replaceAll("\\", "/"), "<ROOT>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<ISO>")
    .replace(/"(machine|hostname)"\s*:\s*"[^"]*"/g, '"$1":"<M>"');
}

function snapshotTree(dir: string, root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[p.slice(dir.length)] = normalize(readFileSync(p, "utf8"), root);
    }
  };
  walk(dir);
  return out;
}

test("pipeline-sentinel: in-process == spawn (exit, stdout, stderr, arquivos) em --dir custom (#14599)", async (t) => {
  await enableSentinelInProcess();
  t.after(() => disableSentinelInProcess());
  const rootA = tmp(t, "sent-spawn-");
  const rootB = tmp(t, "sent-inproc-");
  const rel = "data/monthly/2612-01";
  for (const root of [rootA, rootB]) {
    mkdirSync(join(root, rel, "_internal"), { recursive: true });
    writeFileSync(join(root, rel, "out.md"), "x");
  }
  const base = ["--edition", "2612-01", "--dir", rel];
  const sequence: string[][] = [
    ["assert", ...base, "--step", "1"], // ausente: exit 1
    ["exists", ...base, "--step", "1"], // ausente: exit 1 + dica
    ["assert-marker", ...base, "--name", "meu-marker"], // ausente: exit 1
    ["write-marker", ...base, "--name", "meu-marker", "--details", '{"k":"v"}'],
    ["write-marker", ...base, "--name", "meu-marker", "--details", "{quebrado"], // exit 1
    ["assert-marker", ...base, "--name", "meu-marker"], // ok: exit 0
    ["write", ...base, "--step", "1", "--outputs", "out.md,faltando.md", "--session-id", "sessao-teste"],
    ["assert", ...base, "--step", "1", "--outputs", "out.md,faltando.md"], // outputs ausentes
    ["assert", ...base, "--step", "1", "--outputs", "out.md", "--sync-hint"],
    ["exists", ...base, "--step", "1"], // ok
    ["write", "--edition", "2612-01", "--dir", rel, "--step", "2"], // sem --outputs: exit 1
    ["write", "--dir", rel, "--step", "1"], // sem --edition: exit 1
    ["bogus", ...base, "--step", "1"], // subcomando desconhecido: fora do contrato in-process
  ];
  const cwdBefore = process.cwd();
  for (const argv of sequence) {
    const viaSpawn = spawnCli(SENTINEL, argv, rootA);
    process.chdir(rootB);
    let inProc;
    try {
      inProc = tryStageRunInProcess(SENTINEL, argv, rootB);
    } finally {
      process.chdir(cwdBefore);
    }
    const label = argv.join(" ");
    if (argv[0] === "bogus") {
      assert.equal(inProc, undefined, label);
      continue;
    }
    assert.ok(inProc, label);
    assert.equal(inProc.code, viaSpawn.code, `exit de ${label}`);
    assert.equal(normalize(inProc.stdout, rootB), normalize(viaSpawn.stdout, rootA), `stdout de ${label}`);
    assert.equal(normalize(inProc.stderr, rootB), normalize(viaSpawn.stderr, rootA), `stderr de ${label}`);
    assert.deepEqual(snapshotTree(join(rootB, rel), rootB), snapshotTree(join(rootA, rel), rootA), `arquivos depois de ${label}`);
  }
  assert.equal(process.cwd(), cwdBefore);
});

test("pipeline-sentinel: cwd diferente do root, espera e refresh-hashes ficam no spawn (#14599)", async (t) => {
  await enableSentinelInProcess();
  t.after(() => disableSentinelInProcess());
  const root = tmp(t, "sent-guard-");
  const base = ["--edition", "261216", "--step", "1"];
  // cwd do processo (o repo) != root do runner
  assert.equal(tryStageRunInProcess(SENTINEL, ["assert", ...base], root), undefined);
  const cwdBefore = process.cwd();
  process.chdir(root);
  try {
    assert.ok(tryStageRunInProcess(SENTINEL, ["assert", ...base], root));
    assert.equal(tryStageRunInProcess(SENTINEL, ["assert", ...base, "--wait-seconds", "5"], root), undefined);
    assert.equal(tryStageRunInProcess(SENTINEL, ["assert", ...base, "--wait-seconds=5"], root), undefined);
    assert.equal(tryStageRunInProcess(SENTINEL, ["refresh-hashes", ...base], root), undefined);
    assert.equal(tryStageRunInProcess(SENTINEL, [], root), undefined);
  } finally {
    process.chdir(cwdBefore);
  }
});

test("pipeline-sentinel: sem enableSentinelInProcess tudo vai pelo spawn (#14599)", () => {
  disableSentinelInProcess();
  assert.equal(tryStageRunInProcess(SENTINEL, ["assert", "--edition", "261216", "--step", "1"], process.cwd()), undefined);
});

/**
 * A evidência do sentinel ausente ("Arquivo mais recente da edição aqui: X, modificado há
 * IDADE (ISO).", #11729) depende de qual arquivo tem o mtime mais novo e de quando cada root
 * foi criado: nos dois roots os arquivos nascem com poucos ms de diferença, então o "mais
 * recente" muda de uma execução para outra (#15807). A frase inteira é relógio, não contrato.
 */
const NEWEST_EVIDENCE_RE = /Arquivo mais recente da edição aqui: .*?, modificado há .*? \((?:<ISO>|\d{4}-[^)]*)\)\./g;

/** Hora e duração são relógio entre chamadas (o stage-status.md traz as duas): variam por execução. */
function normalizeStandard(text: string, root: string): string {
  return normalize(text, root)
    .replace(NEWEST_EVIDENCE_RE, "<NEWEST-FILE-EVIDENCE>")
    .replace(/"(duration_ms|pipeline_ms)"\s*:\s*\d+/g, '"$1":<MS>')
    .replace(/\b\d{2}:\d{2}(:\d{2})?\b/g, "<HH:MM>")
    .replace(/\b\d+(\.\d+)?\s?(ms|s|min|h)\b/g, "<DUR>");
}

function snapshotStandardTree(root: string): Record<string, string> {
  const dir = join(root, "data", "editions");
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[p.slice(dir.length).replaceAll("\\", "/")] = normalizeStandard(readFileSync(p, "utf8"), root);
    }
  };
  walk(dir);
  return out;
}

test("pipeline-sentinel: layout padrão (AAMMDD sem --dir) com _internal/stage-status.json in-process == spawn (#14599, lacuna do review da #15740)", async (t) => {
  await enableSentinelInProcess();
  t.after(() => disableSentinelInProcess());
  const rootA = tmp(t, "sent-std-spawn-");
  const rootB = tmp(t, "sent-std-inproc-");
  const rel = "data/editions/2612/261216";
  const status = (root: string, ...args: string[]) => {
    // mesmo estado inicial dos dois roots, pelo CLI real (spawn) nos dois
    const r = spawnCli("scripts/update-stage-status.ts", ["--edition-dir", join(root, rel), ...args], root);
    assert.equal(r.code, 0, r.stderr);
  };
  for (const root of [rootA, rootB]) {
    mkdirSync(join(root, rel, "_internal"), { recursive: true });
    writeFileSync(join(root, rel, "out.md"), "x");
    status(root, "--init");
    status(root, "--stage", "1", "--status", "running");
  }
  const base = ["--edition", "261216"];
  const sequence: string[][] = [
    ["exists", ...base, "--step", "1"], // ausente: exit 1
    ["assert", ...base, "--step", "1"], // ausente: exit 1
    ["write", ...base, "--step", "1", "--outputs", "out.md", "--session-id", "sessao-teste"], // gate de invariantes do Stage 1 (#6009)
    ["write", ...base, "--step", "1", "--outputs", "out.md", "--session-id", "sessao-teste", "--bypass-reason", "teste de equivalência"],
    ["assert", ...base, "--step", "1", "--outputs", "out.md"], // ok
    ["exists", ...base, "--step", "1"], // ok
    ["write", ...base, "--step", "1", "--outputs", "out.md", "--session-id", "sessao-teste", "--bypass-reason", "teste de equivalência"], // resume: sentinel já existe
    ["assert", ...base, "--step", "2"], // outro stage ausente
  ];
  const cwdBefore = process.cwd();
  let sawStatusDone = false;
  for (const argv of sequence) {
    const viaSpawn = spawnCli(SENTINEL, argv, rootA);
    process.chdir(rootB);
    let inProc;
    try {
      inProc = tryStageRunInProcess(SENTINEL, argv, rootB);
    } finally {
      process.chdir(cwdBefore);
    }
    const label = argv.join(" ");
    assert.ok(inProc, label);
    assert.equal(inProc.code, viaSpawn.code, `exit de ${label}`);
    assert.equal(normalizeStandard(inProc.stdout, rootB), normalizeStandard(viaSpawn.stdout, rootA), `stdout de ${label}`);
    assert.equal(normalizeStandard(inProc.stderr, rootB), normalizeStandard(viaSpawn.stderr, rootA), `stderr de ${label}`);
    assert.deepEqual(snapshotStandardTree(rootB), snapshotStandardTree(rootA), `arquivos depois de ${label}`);
    if (/stage-status auto-updated/.test(inProc.stdout)) sawStatusDone = true;
  }
  assert.ok(sawStatusDone, "o auto-update do stage-status (#1563) foi exercitado");
  const statusJson = readFileSync(join(rootB, rel, "_internal", "stage-status.json"), "utf8");
  assert.match(statusJson, /"done"/);
  assert.equal(process.cwd(), cwdBefore);
});

test("pipeline-sentinel: evidência do arquivo mais recente com mtimes e idades diferentes entre os roots não reprova a equivalência (#15807)", async (t) => {
  await enableSentinelInProcess();
  t.after(() => disableSentinelInProcess());
  const rootA = tmp(t, "sent-mtime-spawn-");
  const rootB = tmp(t, "sent-mtime-inproc-");
  const rel = "data/editions/2612/261216";
  const now = Date.now() / 1000;
  // A: stage-status.md o mais novo, ~agora. B: out.md o mais novo, ha 2 h e meia (outra idade, outro arquivo, outro ISO).
  const plan = [
    { root: rootA, newest: "stage-status.md", age: 0 },
    { root: rootB, newest: "out.md", age: 9000 },
  ];
  for (const { root, newest, age } of plan) {
    mkdirSync(join(root, rel, "_internal"), { recursive: true });
    for (const f of ["stage-status.md", "out.md"]) writeFileSync(join(root, rel, f), "x");
    for (const f of ["stage-status.md", "out.md"]) {
      const t0 = now - age - (f === newest ? 0 : 1000);
      utimesSync(join(root, rel, f), t0, t0);
    }
  }
  const argv = ["exists", "--edition", "261216", "--step", "1"];
  const viaSpawn = spawnCli(SENTINEL, argv, rootA);
  const cwdBefore = process.cwd();
  process.chdir(rootB);
  let inProc;
  try {
    inProc = tryStageRunInProcess(SENTINEL, argv, rootB);
  } finally {
    process.chdir(cwdBefore);
  }
  assert.ok(inProc);
  assert.match(viaSpawn.stderr, /Arquivo mais recente da edição aqui: stage-status\.md, modificado há agora/);
  assert.match(inProc.stderr, /Arquivo mais recente da edição aqui: out\.md, modificado há 2 h 30 min/);
  assert.equal(inProc.code, viaSpawn.code);
  assert.equal(normalizeStandard(inProc.stderr, rootB), normalizeStandard(viaSpawn.stderr, rootA));
});
