/**
 * test/stage-4-runners-15815.test.ts (#15815)
 *
 * Regressão dos desvios de contrato dos runners da Etapa 4 (#14599):
 *  1. agregador (newsletter-lint/social-lint) com exit 1 sem JSON `checks[]`
 *     é `error` (crash), não `blocking`;
 *  2. `runCliInProcess` restaura o `process.env` (o spawn isolaria);
 *  3. os spawns passam `windowsHide: true`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runCliInProcess } from "../scripts/lib/cli-in-process.ts";
import { buildSteps, classifyStep } from "../scripts/stage-4-checks-run.ts";

const ROOT = resolve(import.meta.dirname, "..");

describe("classifyStep: exit 1 do agregador (#15815)", () => {
  const steps = buildSteps("/tmp/ed-15815");
  const nl = steps.find((s) => s.id === "newsletter-lint")!;
  const sl = steps.find((s) => s.id === "social-lint")!;

  for (const def of [nl, sl]) {
    it(`${def.id}: exit 1 sem stdout (crash) vira error`, () => {
      assert.equal(classifyStep(def, { code: 1, stdout: "", stderr: "Error: boom\n" }), "error");
    });
    it(`${def.id}: exit 1 com stdout não-JSON vira error`, () => {
      assert.equal(classifyStep(def, { code: 1, stdout: "lixo", stderr: "" }), "error");
    });
    it(`${def.id}: exit 1 com checks[] segue blocking`, () => {
      const stdout = JSON.stringify({ checks: [{ id: "x", ok: false, severity: "block" }] });
      assert.equal(classifyStep(def, { code: 1, stdout, stderr: "" }), "blocking");
    });
  }

  it("passo não-agregador com exit 1 e stdout vazio segue blocking", () => {
    const def = steps.find((s) => s.id === "validate-lancamentos")!;
    assert.equal(classifyStep(def, { code: 1, stdout: "", stderr: "" }), "blocking");
  });
});

describe("runCliInProcess restaura process.env (#15815)", () => {
  it("variável criada, alterada e removida pelo main volta ao estado anterior", () => {
    process.env.T15815_KEEP = "orig";
    process.env.T15815_REMOVE = "x";
    delete process.env.T15815_NEW;
    runCliInProcess(() => {
      process.env.T15815_NEW = "vazou";
      process.env.T15815_KEEP = "mudou";
      delete process.env.T15815_REMOVE;
    });
    assert.equal(process.env.T15815_NEW, undefined);
    assert.equal(process.env.T15815_KEEP, "orig");
    assert.equal(process.env.T15815_REMOVE, "x");
    delete process.env.T15815_KEEP;
    delete process.env.T15815_REMOVE;
  });

  it("restaura também quando o main sai por process.exit", () => {
    delete process.env.T15815_EXIT;
    runCliInProcess(() => {
      process.env.T15815_EXIT = "vazou";
      process.exit(1);
    });
    assert.equal(process.env.T15815_EXIT, undefined);
  });
});

describe("spawns sem piscar console (#15815)", () => {
  // executor único (#14599): o stage-4-checks-run.ts usa o do cli-step-exec.ts
  const f = "scripts/lib/cli-step-exec.ts";
  it(`${f} passa windowsHide: true ao spawnSync`, () => {
    const src = readFileSync(resolve(ROOT, f), "utf8");
    const m = src.match(/spawnSync\(process\.execPath[\s\S]*?\}\);/);
    assert.ok(m, "chamada spawnSync não encontrada");
    assert.match(m![0], /windowsHide:\s*true/);
  });
});

/**
 * Detecta import/require de `child_process` (com ou sem prefixo `node:`),
 * ignorando comentários. Cobre spawn/spawnSync/execFileSync/execSync (#15853).
 */
function importsChildProcess(src: string): boolean {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["'](?:node:)?child_process["']/.test(code);
}

describe("importsChildProcess (#15853)", () => {
  it("pega import nomeado, com node: e require", () => {
    assert.ok(importsChildProcess('import { spawn } from "node:child_process";'));
    assert.ok(importsChildProcess("import { execSync } from 'child_process';"));
    assert.ok(importsChildProcess('const cp = require("child_process");'));
    assert.ok(importsChildProcess('const cp = await import("node:child_process");'));
  });
  it("não falha por comentário que cita spawnSync( ou child_process", () => {
    assert.ok(!importsChildProcess("// usa spawnSync(...) via cli-step-exec\nconst x = 1;"));
    assert.ok(!importsChildProcess('/* from "node:child_process" */\nconst x = 1;'));
  });
});

describe("executor único do runner das checagens (#14599)", () => {
  it("stage-4-checks-run.ts não importa child_process (usa o executor de cli-step-exec.ts)", () => {
    const src = readFileSync(resolve(ROOT, "scripts/stage-4-checks-run.ts"), "utf8");
    assert.ok(!importsChildProcess(src), "o runner voltou a importar child_process: spawn sem windowsHide");
  });
});
