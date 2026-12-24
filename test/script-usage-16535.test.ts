/**
 * #16535 — registro de uso de scripts. Os testes de processo copiam os módulos
 * para um checkout falso em tmpdir: nada é gravado no `data/` real.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  recordScriptUsage,
  scriptUsageMachine,
  scriptUsageOrigin,
  type ScriptUsageRecord,
} from "../scripts/lib/script-usage.ts";
import {
  buildReport,
  extractScriptPaths,
  formatReport,
  isInstrumented,
  parseUsageLines,
} from "../scripts/report-script-usage.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TSX = pathToFileURL(join(ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href;
/** Ambiente sem as marcas de teste/CI, para o filho se comportar como produção. */
function productionEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of ["CI", "GITHUB_ACTIONS", "NODE_TEST_CONTEXT", "NODE_OPTIONS", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "INVOCATION_ID"]) {
    delete env[k];
  }
  env.DIARIA_TEST_SUITE = "0"; // saída explícita da barreira: o alvo é o tmpdir
  return env;
}

let fake = "";
const usageDir = () => join(fake, "data", "script-usage");

before(() => {
  fake = mkdtempSync(join(tmpdir(), "script-usage-16535-"));
  mkdirSync(join(fake, "scripts", "lib"), { recursive: true });
  for (const rel of ["scripts/lib/cli-args.ts", "scripts/lib/script-usage.ts"]) {
    copyFileSync(join(ROOT, rel), join(fake, rel));
  }
  writeFileSync(join(fake, "package.json"), '{"type":"module"}\n');
  writeFileSync(
    join(fake, "scripts", "alvo.ts"),
    `import { isMainModule } from "./lib/cli-args.ts";
if (isMainModule(import.meta.url)) {
  console.log("saida");
  console.error("erro");
  process.exitCode = 3;
}
`,
  );
  writeFileSync(join(fake, "scripts", "importador.ts"), `import "./alvo.ts";\n`);
});

beforeEach(() => {
  for (const dir of ["data", ".git"]) {
    rmSync(join(fake, dir), { recursive: true, force: true });
    mkdirSync(join(fake, dir));
  }
});

after(() => rmSync(fake, { recursive: true, force: true }));

function run(script: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync(process.execPath, ["--import", TSX, join(fake, "scripts", script), ...args], {
    encoding: "utf8",
    env: { ...productionEnv(), ...env },
    windowsHide: true,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const EXPECTED = { status: 3, stdout: "saida\n", stderr: "erro\n" };

function records(): ScriptUsageRecord[] {
  if (!existsSync(usageDir())) return [];
  return readdirSync(usageDir()).flatMap((f) => parseUsageLines(readFileSync(join(usageDir(), f), "utf8")).records);
}

describe("registro em processo real (#16535)", () => {
  it("rodado como principal grava uma linha; importado, não grava", () => {
    run("importador.ts");
    assert.equal(records().length, 0);
    assert.deepEqual(run("alvo.ts"), EXPECTED);
    const all = records();
    assert.equal(all.length, 1);
    assert.equal(all[0].script, "scripts/alvo.ts");
    assert.deepEqual(Object.keys(all[0]).sort(), ["machine", "origin", "script", "ts"]);
  });

  it("duas execuções no mesmo dia e origem geram uma linha; outra origem, outra", () => {
    run("alvo.ts");
    run("alvo.ts");
    assert.equal(records().length, 1);
    run("alvo.ts", [], { CLAUDECODE: "1" });
    assert.deepEqual(records().map((r) => r.origin).sort(), ["claude-code", "terminal"]);
  });

  it("argumento com e-mail não aparece no arquivo", () => {
    run("alvo.ts", ["--to", "fulano@example.com"]);
    const raw = readdirSync(usageDir()).map((f) => readFileSync(join(usageDir(), f), "utf8")).join("");
    assert.ok(raw.includes("scripts/alvo.ts"));
    assert.ok(!raw.includes("example.com") && !raw.includes("--to"));
  });

  it("falha de escrita não muda exit code nem saída", () => {
    // `script-usage` como arquivo falha em qualquer SO e usuário (inclusive root).
    writeFileSync(usageDir(), "nao-e-diretorio");
    assert.deepEqual(run("alvo.ts"), EXPECTED);
    assert.equal(readFileSync(usageDir(), "utf8"), "nao-e-diretorio");
  });

  it("falha de escrita não deixa marcador: a execução seguinte grava", () => {
    writeFileSync(usageDir(), "x");
    run("alvo.ts");
    rmSync(usageDir());
    run("alvo.ts");
    assert.equal(records().length, 1);
  });

  it(
    "pasta sem permissão de escrita não muda exit code nem saída",
    { skip: process.platform === "win32" || process.getuid?.() === 0 ? "chmod não barra" : false },
    () => {
      mkdirSync(usageDir());
      chmodSync(usageDir(), 0o500);
      try {
        assert.deepEqual(run("alvo.ts"), EXPECTED);
        assert.equal(records().length, 0);
      } finally {
        chmodSync(usageDir(), 0o700);
      }
    },
  );

  it("não grava em CI, sem data/ nem em worktree; não cria data/", () => {
    run("alvo.ts", [], { CI: "true" });
    run("alvo.ts", [], { DIARIA_TEST_SUITE: "1", NODE_TEST_CONTEXT: "child" });
    assert.equal(records().length, 0);
    rmSync(join(fake, "data"), { recursive: true });
    assert.deepEqual(run("alvo.ts"), EXPECTED);
    assert.equal(existsSync(join(fake, "data")), false);
    mkdirSync(join(fake, "data"));
    rmSync(join(fake, ".git"), { recursive: true });
    writeFileSync(join(fake, ".git"), "gitdir: /x/.git/worktrees/y\n");
    assert.deepEqual(run("alvo.ts"), EXPECTED);
    assert.equal(records().length, 0);
  });

  it("grava através de data/ que é link", () => {
    const real = join(fake, "drive");
    mkdirSync(real, { recursive: true });
    rmSync(join(fake, "data"), { recursive: true });
    symlinkSync(real, join(fake, "data"), "junction");
    run("alvo.ts");
    assert.equal(records().length, 1);
    rmSync(real, { recursive: true, force: true });
  });
});

describe("recordScriptUsage (#16535)", () => {
  const at = (day: string) => ({ env: {}, execArgv: [], root: fake, host: "Neo", now: new Date(`${day}T10:00:00Z`) });
  const url = (rel: string) => pathToFileURL(resolve(fake, rel)).href;

  it("ignora caminho de fora do repo", () => {
    recordScriptUsage(url("../fora.ts"), at("2026-12-24"));
    recordScriptUsage(url("node_modules/pkg/bin.js"), at("2026-12-24"));
    assert.equal(records().length, 0);
  });

  it("caminhos parecidos não dividem o marcador", () => {
    recordScriptUsage(url("scripts/a/b.ts"), at("2026-12-24"));
    recordScriptUsage(url("scripts/a_b.ts"), at("2026-12-24"));
    assert.equal(records().length, 2);
  });

  it("dia novo grava de novo e apaga os marcadores antigos", () => {
    recordScriptUsage(url("scripts/a.ts"), at("2026-12-24"));
    mkdirSync(join(fake, ".git", "diaria-script-usage", "0-alheia"));
    recordScriptUsage(url("scripts/a.ts"), at("2026-12-25"));
    assert.equal(records().length, 2);
    // só as pastas de dia saem; o que o registro não criou fica
    assert.deepEqual(readdirSync(join(fake, ".git", "diaria-script-usage")).sort(), ["0-alheia", "2026-12-25"]);
    assert.deepEqual(readdirSync(usageDir()), ["neo.jsonl"]);
  });

  it("origem e nome de máquina", () => {
    assert.equal(scriptUsageOrigin({ INVOCATION_ID: "a" }), "systemd");
    assert.equal(scriptUsageOrigin({ INVOCATION_ID: "a", TERM: "xterm" }), "terminal");
    assert.equal(scriptUsageOrigin({ INVOCATION_ID: "a", CLAUDECODE: "1" }), "claude-code");
    assert.equal(scriptUsageMachine("Meu PC.local/.."), "meu_pc_local___");
    assert.equal(scriptUsageMachine("CON"), "m-con");
    assert.equal(scriptUsageMachine(""), "unknown");
  });
});

describe("relatório (#16535)", () => {
  const rec = (script: string, ts: string, machine = "300"): ScriptUsageRecord => ({ script, ts, machine, origin: "systemd" });
  const instrumented = (f: string) => (f === "scripts/sumiu.ts" ? null : f !== "scripts/x.py");

  it("separa usado, sem uso e não medido, com dias por máquina", () => {
    const r = buildReport(
      ["scripts/a.ts", "scripts/b.ts", "scripts/x.py", "scripts/sumiu.ts"],
      [rec("scripts/a.ts", "2026-12-24T01:00:00Z"), rec("scripts/a.ts", "2026-12-25T01:00:00Z"), rec("scripts/a.ts", "2026-12-25T01:00:00Z")],
      ["300", "neo"],
      instrumented,
    );
    assert.deepEqual(r.files.map((f) => f.status), ["usado", "sem uso", "não medido", "não medido"]);
    assert.equal(r.files[0].records, 2); // linha repetida por cópia de conflito não soma
    assert.equal(r.files[0].last, "2026-12-25T01:00:00Z");
    assert.deepEqual(r.machines.map((m) => [m.machine, m.days]), [["300", 2], ["neo", 0]]);
    assert.match(formatReport(r), /neo: não medido \(0 dias\)/);
    assert.match(formatReport(r), /sem uso\s+scripts\/b\.ts \(não medido em neo\)/);
  });

  it("sem registro nenhum, nada é 'sem uso'", () => {
    const r = buildReport(["scripts/b.ts"], [], ["300"], instrumented);
    assert.equal(r.files[0].status, "não medido");
  });

  it("reconhece a chamada no repo real, inclusive com alias", () => {
    assert.equal(isInstrumented("scripts/migrate-nickname-index.ts"), true);
    assert.equal(isInstrumented("scripts/benchmark.ts"), true);
    assert.equal(isInstrumented("scripts/aula-delegue/meta-graph.ts"), true);
    assert.equal(isInstrumented("scripts/video/vad_probs.py"), false);
    assert.equal(isInstrumented("scripts/nao-existe.ts"), null);
  });

  it("lê caminhos de um texto e conta linha ilegível", () => {
    assert.deepEqual(extractScriptPaths("- [ ] `scripts/a/b.ts` (10) e scripts/video/v.py, scripts/a/b.ts"), [
      "scripts/a/b.ts",
      "scripts/video/v.py",
    ]);
    assert.equal(parseUsageLines('{"x":1}\n{meia linha\n\n').invalid, 2);
  });
});
