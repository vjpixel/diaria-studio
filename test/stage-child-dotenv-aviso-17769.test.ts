/**
 * #17769: falha do `.env` nos scripts de um stage aparece no resumo e no
 * run-log, mesmo com o stage terminando bem.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createAgyStageExec } from "../scripts/lib/agy-stage-exec.ts";
import { formatStagesSummary, runEditionStages } from "../scripts/lib/edition-stage-runner.ts";
import { loadDotenvForScript } from "../scripts/lib/stage-child-dotenv.mjs";
import { DOTENV_FAILURE_FILE_ENV, finishDotenvCapture, stageChildEnv, startDotenvCapture } from "../scripts/lib/stage-child-env.ts";
import { main as runScheduled } from "../scripts/edicao-agendada/run-scheduled-edicao.ts";

const ROOT = resolve(import.meta.dirname, "..");
const roots: string[] = [];
const tmpRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), "dotenv-17769-"));
  roots.push(dir);
  return dir;
};
const records = (file: string) =>
  readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, string>);

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("preload: registro da falha (#17769)", () => {
  let root: string;
  before(() => {
    root = tmpRoot();
    mkdirSync(join(root, "scripts", "lib"), { recursive: true });
    cpSync(join(ROOT, "scripts", "lib", "stage-child-dotenv.mjs"), join(root, "scripts", "lib", "stage-child-dotenv.mjs"));
    cpSync(join(ROOT, "node_modules", "dotenv"), join(root, "node_modules", "dotenv"), { recursive: true });
    writeFileSync(join(root, "scripts", "a.mjs"), 'console.log(JSON.stringify({ ok: true }));\n');
  });

  // A barreira da suíte repõe as marcas de teste no filho, e o preload não
  // carrega com elas: um `--import` anterior a ele as remove.
  const UNMARK = "data:text/javascript,delete process.env.DIARIA_TEST_SUITE;delete process.env.NODE_TEST_CONTEXT";
  const run = (file: string) =>
    promisify(execFile)(
      process.execPath,
      ["--import", UNMARK, "--import", pathToFileURL(join(root, "scripts", "lib", "stage-child-dotenv.mjs")).href, join(root, "scripts", "a.mjs")],
      { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, [DOTENV_FAILURE_FILE_ENV]: file } },
    );

  it("sem .env, processos simultâneos gravam uma linha cada e o script segue", async () => {
    const file = join(root, "falhas.jsonl");
    const results = await Promise.all([run(file), run(file), run(file), run(file)]);
    for (const r of results) assert.deepEqual(JSON.parse(r.stdout), { ok: true });
    const lines = records(file);
    assert.equal(lines.length, 4);
    for (const line of lines) {
      assert.deepEqual(Object.keys(line).sort(), ["at", "code", "script"]);
      assert.equal(line.code, "ENOENT");
      assert.equal(line.script, "a.mjs");
    }
  });

  it("registro impossível de gravar não derruba o script", async () => {
    const r = await run(root); // um diretório
    assert.match(r.stderr, /\.env não carregado \(ENOENT\)/);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true });
  });

  it("com .env não há arquivo; .env sem nenhuma chave é registrado", () => {
    const dir = tmpRoot();
    const file = join(dir, "falhas.jsonl");
    const entry = join(dir, "scripts", "a.ts");
    writeFileSync(join(dir, ".env"), "X_17769=1\n");
    assert.equal(loadDotenvForScript(entry, { root: dir, env: { [DOTENV_FAILURE_FILE_ENV]: file } }), true);
    assert.equal(existsSync(file), false);
    writeFileSync(join(dir, ".env"), "");
    loadDotenvForScript(entry, { root: dir, env: { [DOTENV_FAILURE_FILE_ENV]: file } });
    assert.equal(records(file)[0].code, "VAZIO");
  });

  it("script fora de scripts/ não registra nada", () => {
    const dir = tmpRoot();
    const file = join(dir, "falhas.jsonl");
    loadDotenvForScript(join(dir, "cli.js"), { root: dir, env: { [DOTENV_FAILURE_FILE_ENV]: file } });
    assert.equal(existsSync(file), false);
  });

  it("a variável do registro atravessa o filtro de credenciais", () => {
    assert.equal(stageChildEnv({ [DOTENV_FAILURE_FILE_ENV]: "x" })[DOTENV_FAILURE_FILE_ENV], "x");
  });
});

/** `execFn` fake: faz o papel de um script do stage rodando com ou sem `.env`. */
function fakeStage(withEnvFile: boolean, files: string[]) {
  return ((_bin: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
    const scriptRoot = tmpRoot();
    if (withEnvFile) writeFileSync(join(scriptRoot, ".env"), "X_17769=1\n");
    const env = { [DOTENV_FAILURE_FILE_ENV]: opts.env[DOTENV_FAILURE_FILE_ENV] };
    files.push(env[DOTENV_FAILURE_FILE_ENV]!);
    loadDotenvForScript(join(scriptRoot, "scripts", "usa-chave.ts"), { root: scriptRoot, env });
    return "";
  }) as never;
}

/** Sentinela ausente antes do spawn, presente depois. */
function sentinels() {
  let calls = 0;
  return (() => (calls++ === 0 ? { ok: false, reason: "sentinel_missing" } : { ok: true })) as never;
}

function runOne(withEnvFile: boolean) {
  const dir = tmpRoot();
  mkdirSync(join(dir, "data"), { recursive: true });
  const files: string[] = [];
  const progress: string[] = [];
  const result = runEditionStages({
    aammdd: "260101",
    editionDir: dir,
    repoRootAbs: dir,
    resolveClaudeBin: () => "claude",
    env: {},
    syncedPlugins: [],
    plan: [{ stage: 1, skill: "diaria-1-pesquisa" }],
    execFn: fakeStage(withEnvFile, files),
    assertSentinelFn: sentinels(),
    onProgress: (m) => progress.push(m),
  });
  const runLog = join(dir, "data", "run-log.jsonl");
  return { result, files, progress, runLog: existsSync(runLog) ? readFileSync(runLog, "utf8") : "" };
}

describe("runner: aviso no fim do stage (#17769)", () => {
  it("stage OK com falha registrada: resumo e run-log avisam, exit 0, arquivo apagado", () => {
    const { result, files, progress, runLog } = runOne(false);
    assert.equal(result.exitCode, 0);
    assert.equal(result.outcomes[0].status, "ok");
    const summary = formatStagesSummary(result, "260101");
    assert.match(summary, /stage 1: \.env não carregado em 1 execução\(ões\) de script \(ENOENT\): usa-chave\.ts/);
    assert.match(progress.join("\n"), /\.env não carregado/);
    assert.match(runLog, /"level":"warn".*\.env não carregado/);
    assert.equal(existsSync(dirname(files[0])), false);
  });

  it("com .env: nenhum aviso e nada sobra", () => {
    const { result, files, runLog } = runOne(true);
    assert.deepEqual(result.dotenvWarnings, []);
    assert.doesNotMatch(formatStagesSummary(result, "260101") + runLog, /não carregado/);
    assert.equal(existsSync(dirname(files[0])), false);
  });

  it("o backend agy repassa a variável ao processo do agy", () => {
    let env: NodeJS.ProcessEnv = {};
    const exec = createAgyStageExec(
      ((_c: string, _a: string[], o: { env: NodeJS.ProcessEnv }) => {
        env = o.env;
        return JSON.stringify({ event: "result", result: { status: "SUCCESS" } });
      }) as never,
      () => true,
    );
    try {
      (exec as (b: string, a: string[], o: object) => string)("agy", ["--", "/diaria-1-pesquisa 260101"], {
        env: { [DOTENV_FAILURE_FILE_ENV]: "x" },
      });
    } catch {
      // o formato da resposta não interessa aqui
    }
    assert.equal(env[DOTENV_FAILURE_FILE_ENV], "x");
  });

  it("runner agendado: a falha vira linha WARN no schedule log e o exit segue 0", () => {
    const dir = realpathSync(tmpRoot());
    mkdirSync(join(dir, "data"), { recursive: true });
    const config = tmpRoot();
    writeFileSync(join(config, ".claude.json"), JSON.stringify({ projects: { [realpathSync(tmpdir())]: { hasTrustDialogAccepted: true } } }));
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
    try {
      const done = new Set<number>();
      const stage = fakeStage(false, []) as unknown as (...a: unknown[]) => string;
      const code = runScheduled(
        dir,
        ((bin: string, args: string[], opts: unknown) => {
          done.add(Number(args[args.length - 1].match(/diaria-(\d)-/)![1]));
          return stage(bin, args, opts);
        }) as never,
        "260812",
        () => "/fake/claude",
        ((_d: string, n: number) => (done.has(n) ? { ok: true } : { ok: false, reason: "sentinel_missing" })) as never,
      );
      assert.equal(code, 0);
      const log = readFileSync(join(dir, "data", "overnight-schedule.log"), "utf8");
      assert.match(log, /WARN\s+edition=260812 reason=dotenv-nao-carregado stage 1:/);
      assert.match(log, /OK\s+edition=260812 exit=0/);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
    }
  });
});

describe("aviso em etapa que falha e em retry; limpeza do registro (#17771)", () => {
  /** Cada spawn grava uma falha e termina como `outcome` mandar. */
  const failing = (outcome: () => string) => {
    const spawnEnvFailure = fakeStage(false, []) as unknown as (b: string, a: string[], o: object) => string;
    return ((b: string, a: string[], o: object) => {
      spawnEnvFailure(b, a, o);
      return outcome();
    }) as never;
  };
  const runWith = (execFn: never, onProgress: (m: string) => void = () => {}) => {
    const dir = tmpRoot();
    mkdirSync(join(dir, "data"), { recursive: true });
    const result = runEditionStages({
      aammdd: "260101",
      editionDir: dir,
      repoRootAbs: dir,
      resolveClaudeBin: () => "claude",
      env: {},
      syncedPlugins: [],
      plan: [{ stage: 1, skill: "diaria-1-pesquisa" }],
      execFn,
      assertSentinelFn: (() => ({ ok: false, reason: "sentinel_missing" })) as never,
      onProgress,
    });
    const runLog = join(dir, "data", "run-log.jsonl");
    return { result, runLog: existsSync(runLog) ? readFileSync(runLog, "utf8") : "" };
  };

  it("etapa que falha leva o aviso", () => {
    const { result, runLog } = runWith(failing(() => { throw new Error("quebrou"); }));
    assert.equal(result.outcomes[0].status, "failed");
    assert.match(result.dotenvWarnings!.join(), /em 1 execução\(ões\)/);
    assert.match(runLog, /\.env não carregado/);
  });

  it("retry soma as duas tentativas", () => {
    let spawns = 0;
    const { result } = runWith(failing(() => {
      spawns++;
      return JSON.stringify({ result: "Waiting for this to complete." });
    }));
    assert.equal(spawns, 2);
    assert.match(result.dotenvWarnings!.join(), /em 2 execução\(ões\)/);
  });

  it("onProgress que lança não tira o aviso do run-log", () => {
    const { runLog } = runWith(failing(() => ""), (m) => {
      if (m.includes(".env não carregado")) throw new Error("EPIPE");
    });
    assert.match(runLog, /\.env não carregado/);
  });

  it("finishDotenvCapture só apaga pasta criada por startDotenvCapture", () => {
    const dir = tmpRoot();
    const file = join(dir, "falhas.jsonl");
    writeFileSync(file, `${JSON.stringify({ code: "ENOENT", script: "a.ts" })}\n`);
    assert.equal(finishDotenvCapture(file).length, 1);
    assert.equal(existsSync(file), true);
    const own = startDotenvCapture()!;
    finishDotenvCapture(own);
    assert.equal(existsSync(dirname(own)), false);
  });
});
