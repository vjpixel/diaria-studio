/**
 * #16535 — registro de uso de scripts. Os testes de processo copiam os módulos
 * para um checkout falso em tmpdir: nada é gravado no `data/` real.
 */
import { after, before, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs, {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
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
  readUsageDir,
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
const localDir = () => join(fake, ".git", "diaria-script-usage");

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

const scriptArgs = (script: string, args: string[]) => ["--import", TSX, join(fake, "scripts", script), ...args];

function run(script: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync(process.execPath, scriptArgs(script, args), {
    encoding: "utf8",
    env: { ...productionEnv(), ...env },
    windowsHide: true,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const EXPECTED = { status: 3, stdout: "saida\n", stderr: "erro\n" };

/** Registros ainda locais (dia não publicado). */
function local(): ScriptUsageRecord[] {
  if (!existsSync(localDir())) return [];
  return readdirSync(localDir(), { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d{4}-/.test(d.name))
    .flatMap((d) =>
      readdirSync(join(localDir(), d.name)).flatMap(
        (f) => parseUsageLines(readFileSync(join(localDir(), d.name, f), "utf8")).records,
      ),
    );
}
const published = () => readUsageDir(usageDir()).records;

/** Um dia já fechado, esperando publicação. */
function seedClosedDay(day = "2000-01-01", script = "scripts/velho.ts"): void {
  mkdirSync(join(localDir(), day), { recursive: true });
  const record = { script, ts: `${day}T10:00:00.000Z`, machine: "neo", origin: "terminal" };
  writeFileSync(join(localDir(), day, `terminal--${encodeURIComponent(script)}`), `${JSON.stringify(record)}\n`);
}

const url = (rel: string) => pathToFileURL(resolve(fake, rel)).href;
const at = (iso: string) => ({ env: {}, execArgv: [], root: fake, host: "Neo", now: new Date(iso) });

describe("registro em processo real (#16535)", () => {
  it("rodado como principal registra; importado, não", () => {
    run("importador.ts");
    assert.equal(local().length, 0);
    assert.deepEqual(run("alvo.ts"), EXPECTED);
    const all = local();
    assert.equal(all.length, 1);
    assert.equal(all[0].script, "scripts/alvo.ts");
    assert.deepEqual(Object.keys(all[0]).sort(), ["machine", "origin", "script", "ts"]);
  });

  it("o dia corrente fica só em disco local", () => {
    run("alvo.ts");
    assert.equal(local().length, 1);
    assert.equal(existsSync(usageDir()), false);
  });

  it("duas execuções no mesmo dia e origem geram um registro; outra origem, outro", () => {
    run("alvo.ts");
    run("alvo.ts");
    assert.equal(local().length, 1);
    run("alvo.ts", [], { CLAUDECODE: "1" });
    assert.deepEqual(local().map((r) => r.origin).sort(), ["claude-code", "terminal"]);
  });

  it("argumento com e-mail não aparece no registro local nem no publicado", () => {
    run("alvo.ts", ["--to", "fulano@example.com"]);
    const raw = JSON.stringify(local());
    assert.ok(raw.includes("scripts/alvo.ts"));
    assert.ok(!raw.includes("example.com") && !raw.includes("--to"));
    recordScriptUsage(url("scripts/x.ts"), at("2099-01-01T00:00:00Z"));
    const out = JSON.stringify(published());
    assert.ok(out.includes("scripts/alvo.ts") && !out.includes("example.com"));
  });

  it("falha na publicação não muda exit code nem saída, e o dia local fica", () => {
    seedClosedDay();
    // `script-usage` como arquivo falha em qualquer SO e usuário (inclusive root).
    writeFileSync(usageDir(), "nao-e-diretorio");
    assert.deepEqual(run("alvo.ts"), EXPECTED);
    assert.equal(readFileSync(usageDir(), "utf8"), "nao-e-diretorio");
    assert.ok(local().some((r) => r.script === "scripts/velho.ts"));
  });

  it("sem escrita em .git, não grava em data/", () => {
    seedClosedDay();
    mkdirSync(join(localDir(), "last-publish-attempt")); // carimbo impossível de gravar
    assert.deepEqual(run("alvo.ts"), EXPECTED);
    assert.equal(existsSync(usageDir()), false);
    rmSync(localDir(), { recursive: true });
    writeFileSync(localDir(), "x");
    assert.deepEqual(run("alvo.ts"), EXPECTED);
    assert.equal(existsSync(usageDir()), false);
  });

  it(
    "pasta local sem permissão de escrita não muda exit code nem saída",
    { skip: process.platform === "win32" || process.getuid?.() === 0 ? "chmod não barra" : false },
    () => {
      mkdirSync(localDir());
      chmodSync(localDir(), 0o500);
      try {
        assert.deepEqual(run("alvo.ts"), EXPECTED);
        assert.equal(local().length, 0);
        assert.equal(existsSync(usageDir()), false);
      } finally {
        chmodSync(localDir(), 0o700);
      }
    },
  );

  it("não grava em CI, sem data/ nem em worktree; não cria data/", () => {
    run("alvo.ts", [], { CI: "true" });
    run("alvo.ts", [], { DIARIA_TEST_SUITE: "1", NODE_TEST_CONTEXT: "child" });
    assert.equal(local().length, 0);
    rmSync(join(fake, "data"), { recursive: true });
    assert.deepEqual(run("alvo.ts"), EXPECTED);
    assert.equal(existsSync(join(fake, "data")), false);
    assert.equal(local().length, 0);
    mkdirSync(join(fake, "data"));
    rmSync(join(fake, ".git"), { recursive: true });
    writeFileSync(join(fake, ".git"), "gitdir: /x/.git/worktrees/y\n");
    assert.deepEqual(run("alvo.ts"), EXPECTED);
    assert.equal(existsSync(usageDir()), false);
  });

  it("publica através de data/ que é link", () => {
    const real = join(fake, "drive");
    mkdirSync(real, { recursive: true });
    rmSync(join(fake, "data"), { recursive: true });
    symlinkSync(real, join(fake, "data"), "junction");
    seedClosedDay();
    run("alvo.ts");
    assert.equal(published().length, 1);
    rmSync(real, { recursive: true, force: true });
  });

  it("publicações simultâneas dão o mesmo resultado", async () => {
    seedClosedDay("2000-01-01", "scripts/a.ts");
    seedClosedDay("2000-01-01", "scripts/b.ts");
    const codes = await Promise.all(
      Array.from(
        { length: 5 },
        () =>
          new Promise((done) =>
            spawn(process.execPath, scriptArgs("alvo.ts", []), { env: productionEnv(), stdio: "ignore", windowsHide: true }).on("close", done),
          ),
      ),
    );
    assert.deepEqual(codes, [3, 3, 3, 3, 3]);
    assert.deepEqual([...new Set(published().map((r) => r.script))].sort(), ["scripts/a.ts", "scripts/b.ts"]);
    const [machine, ...others] = readdirSync(usageDir());
    assert.equal(others.length, 0);
    assert.ok(readdirSync(join(usageDir(), machine)).every((f) => f.endsWith(".jsonl")));
  });
});

describe("publicação do dia fechado (#16535)", () => {
  const days = () => readdirSync(localDir(), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  const file = (day: string) => join(usageDir(), "neo", `${day}.jsonl`);

  it("publica uma vez, apaga o local depois e não reescreve o arquivo", () => {
    recordScriptUsage(url("scripts/a.ts"), at("2026-12-24T10:00:00Z"));
    mkdirSync(join(localDir(), "0-alheia"));
    recordScriptUsage(url("scripts/a.ts"), at("2026-12-25T10:00:00Z"));
    assert.deepEqual(days(), ["0-alheia", "2026-12-25"]);
    assert.deepEqual(readdirSync(join(usageDir(), "neo")), ["2026-12-24.jsonl"]);
    const before = statSync(file("2026-12-24"));
    // outro processo que ainda tinha o mesmo dia: mesmo resultado
    seedClosedDay("2026-12-24", "scripts/a.ts");
    writeFileSync(
      join(localDir(), "2026-12-24", `terminal--${encodeURIComponent("scripts/a.ts")}`),
      readFileSync(file("2026-12-24"), "utf8"),
    );
    recordScriptUsage(url("scripts/a.ts"), at("2026-12-26T10:00:00Z"));
    assert.equal(statSync(file("2026-12-24")).ino, before.ino);
    assert.ok(!days().includes("2026-12-24"));
  });

  it("registro tardio de um dia já publicado vira arquivo novo", () => {
    recordScriptUsage(url("scripts/a.ts"), at("2026-12-24T10:00:00Z"));
    recordScriptUsage(url("scripts/a.ts"), at("2026-12-25T10:00:00Z"));
    const original = readFileSync(file("2026-12-24"), "utf8");
    seedClosedDay("2026-12-24", "scripts/tarde.ts");
    recordScriptUsage(url("scripts/a.ts"), at("2026-12-25T12:00:00Z"));
    assert.equal(readFileSync(file("2026-12-24"), "utf8"), original);
    assert.equal(readdirSync(join(usageDir(), "neo")).length, 2);
    assert.ok(published().some((r) => r.script === "scripts/tarde.ts"));
  });

  it("depois de falhar, só tenta de novo após uma hora", () => {
    recordScriptUsage(url("scripts/a.ts"), at("2026-12-24T10:00:00Z"));
    writeFileSync(usageDir(), "x");
    recordScriptUsage(url("scripts/a.ts"), at("2026-12-25T10:00:00Z"));
    rmSync(usageDir());
    recordScriptUsage(url("scripts/a.ts"), at("2026-12-25T10:59:00Z"));
    assert.equal(existsSync(usageDir()), false);
    assert.ok(days().includes("2026-12-24"));
    recordScriptUsage(url("scripts/a.ts"), at("2026-12-25T11:00:00Z"));
    assert.equal(published().length, 1);
    assert.ok(!days().includes("2026-12-24"));
  });

  /** Roda `before` logo antes de cada `linkSync`: o ponto entre listar e apagar. */
  function withLink(before: (tmp: string, dest: string) => void, body: () => void): void {
    const original = fs.linkSync;
    mock.method(fs, "linkSync", (tmp: string, dest: string) => {
      before(tmp, dest);
      original(tmp, dest);
    });
    syncBuiltinESMExports();
    try {
      body();
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
  }
  const firstDay = () => recordScriptUsage(url("scripts/a.ts"), at("2026-12-24T10:00:00Z"));
  const nextDay = (hour = "10") => recordScriptUsage(url("scripts/a.ts"), at(`2026-12-25T${hour}:00:00Z`));

  it("registro gravado durante a publicação não se perde", () => {
    firstDay();
    withLink(() => seedClosedDay("2026-12-24", "scripts/tarde.ts"), () => nextDay());
    assert.ok(days().includes("2026-12-24"));
    assert.ok(local().some((r) => r.script === "scripts/tarde.ts"));
    nextDay("11");
    assert.ok(!days().includes("2026-12-24"));
    assert.ok(published().some((r) => r.script === "scripts/tarde.ts"));
  });

  it("o segundo publicador não sobrescreve o primeiro", () => {
    firstDay();
    const first = `${JSON.stringify({ script: "scripts/outro.ts", ts: "2026-12-24T09:00:00.000Z", machine: "neo", origin: "terminal" })}\n`;
    let raced = false;
    withLink(
      (_tmp, dest) => {
        if (!raced) writeFileSync(dest, first);
        raced = true;
      },
      () => nextDay(),
    );
    assert.equal(readFileSync(file("2026-12-24"), "utf8"), first);
    assert.deepEqual(published().map((r) => r.script).sort(), ["scripts/a.ts", "scripts/outro.ts"]);
  });

  it("sem hard link no sistema de arquivos, publica assim mesmo", () => {
    firstDay();
    withLink(
      () => {
        throw Object.assign(new Error("sem link"), { code: "EPERM" });
      },
      () => nextDay(),
    );
    assert.deepEqual(readdirSync(join(usageDir(), "neo")), ["2026-12-24.jsonl"]);
    assert.ok(!days().includes("2026-12-24"));
  });

  it("raiz do registro que é link não é publicada nem apagada", () => {
    const outside = join(fake, "fora-do-registro");
    mkdirSync(join(outside, "2000-01-01"), { recursive: true });
    writeFileSync(join(outside, "2000-01-01", "alheio"), "conteudo\n");
    symlinkSync(outside, localDir(), "junction");
    nextDay();
    assert.equal(existsSync(usageDir()), false);
    assert.equal(readFileSync(join(outside, "2000-01-01", "alheio"), "utf8"), "conteudo\n");
    rmSync(outside, { recursive: true });
  });

  it("linha que não é registro não é publicada e o arquivo fica", () => {
    seedClosedDay("2000-01-01", "scripts/velho.ts");
    const bad = join(localDir(), "2000-01-01", "lixo");
    writeFileSync(bad, 'fulano@example.com\n{"script":"/etc/x","ts":"2000-01-01T10:00:00.000Z","machine":"neo","origin":"terminal"}\n');
    nextDay();
    assert.deepEqual(published().map((r) => r.script), ["scripts/velho.ts"]);
    assert.ok(!readFileSync(join(usageDir(), "neo", "2000-01-01.jsonl"), "utf8").includes("example.com"));
    assert.deepEqual(readdirSync(join(localDir(), "2000-01-01")), ["lixo"]);
  });

  it("ignora caminho de fora do repo e não confunde caminhos parecidos", () => {
    recordScriptUsage(url("../fora.ts"), at("2026-12-24T10:00:00Z"));
    recordScriptUsage(url("node_modules/pkg/bin.js"), at("2026-12-24T10:00:00Z"));
    assert.equal(local().length, 0);
    recordScriptUsage(url("scripts/a/b.ts"), at("2026-12-24T10:00:00Z"));
    recordScriptUsage(url("scripts/a_b.ts"), at("2026-12-24T10:00:00Z"));
    assert.equal(local().length, 2);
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

  it("texto e JSON dizem o que o registro não vê", () => {
    const r = buildReport(["scripts/b.ts"], [], ["300"], instrumented);
    for (const out of [formatReport(r), JSON.stringify(r)]) {
      assert.match(out, /worktree não é registrada/);
      assert.match(out, /Import por outro script não é registrado/);
      assert.match(out, /dia corrente \(UTC\) de cada máquina ainda não aparece/);
    }
    assert.equal(r.files[0].status, "não medido");
  });

  it("ts que não é data ISO não conta; arquivo ilegível vira aviso", () => {
    const line = (ts: string) => JSON.stringify(rec("scripts/a.ts", ts));
    const parsed = parseUsageLines([line("ontem"), line("2026-13-45T00:00:00Z"), line("2026-12-24"), line("2026-12-24T01:00:00Z")].join("\n"));
    assert.deepEqual([parsed.records.length, parsed.invalid], [1, 3]);
    mkdirSync(join(usageDir(), "300", "ruim.jsonl"), { recursive: true }); // diretório: a leitura falha
    writeFileSync(join(usageDir(), "300", "2026-12-24.jsonl"), `${line("2026-12-24T01:00:00Z")}\n`);
    writeFileSync(join(usageDir(), "300", "2026-12-25.jsonl.1.tmp"), `${line("2026-12-25T01:00:00Z")}\n`);
    const usage = readUsageDir(usageDir());
    assert.equal(usage.records.length, 1);
    assert.equal(usage.warnings.length, 1);
    assert.match(formatReport(buildReport([], usage.records, [], instrumented, 0, usage.warnings)), /Aviso: não li .*ruim\.jsonl/);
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
