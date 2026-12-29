/**
 * #17601 — a catraca de typecheck também compila cada `workers/*\/tsconfig.json`;
 * antes, um erro de tipo novo num Worker passava com a CI verde.
 * Spawn FALSO: nunca roda o `tsc` real.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { listTscProjects, runRatchet, saveBaseline, type SpawnLike } from "../scripts/typecheck-ratchet.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DIAG = "workers/poll/src/index.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.\n";

/** Só os tsconfig listados em `failing` saem com o diagnóstico. */
function spawnByProject(failing: Record<string, string>): SpawnLike {
  return (_cmd, args) => {
    const out = failing[args[args.indexOf("-p") + 1]!];
    return { status: out === undefined ? 0 : 2, signal: null, stdout: out ?? "", stderr: "" };
  };
}

describe("catraca de typecheck cobre os Workers (#17601)", () => {
  let dir: string;
  let baselinePath: string;
  const logs: string[] = [];
  const { log, error } = console;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ratchet-17601-"));
    baselinePath = join(dir, "tsc-baseline.json");
    mkdirSync(join(dir, "workers", "poll"), { recursive: true });
    writeFileSync(join(dir, "workers", "poll", "tsconfig.json"), "{}");
    logs.length = 0;
    console.log = console.error = (...a: unknown[]) => void logs.push(a.join(" "));
  });
  afterEach(() => {
    console.log = log;
    console.error = error;
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (spawn: SpawnLike, argv: string[] = []) => runRatchet(argv, { spawn, baselinePath, cwd: dir });
  const WORKER = "workers/poll/tsconfig.json";

  it("erro novo no projeto do Worker reprova", () => {
    saveBaseline({}, baselinePath);
    assert.equal(run(spawnByProject({ [WORKER]: DIAG })), 1);
    assert.match(logs.join("\n"), /worker:poll\|workers\/poll\/src\/index\.ts::TS2322/);
  });

  it("erro aceito no programa de testes não encobre o mesmo arquivo+código no Worker", () => {
    saveBaseline({ "workers/poll/src/index.ts::TS2322": 1 }, baselinePath);
    assert.equal(run(spawnByProject({ "tsconfig.test.json": DIAG })), 0);
    assert.equal(run(spawnByProject({ "tsconfig.test.json": DIAG, [WORKER]: DIAG })), 1);
  });

  it("--update-baseline grava a chave prefixada e a checagem seguinte passa", () => {
    const spawn = spawnByProject({ [WORKER]: DIAG });
    assert.equal(run(spawn, ["--update-baseline"]), 0);
    assert.deepEqual(JSON.parse(readFileSync(baselinePath, "utf8")), {
      "worker:poll|workers/poll/src/index.ts::TS2322": 1,
    });
    assert.equal(run(spawn), 0);
  });

  it("tsc do Worker sem diagnóstico (ex: types não instalados) sai 2 e não regrava", () => {
    saveBaseline({}, baselinePath);
    const spawn = spawnByProject({ [WORKER]: "error TS2688: Cannot find type definition file.\n" });
    assert.equal(run(spawn, ["--update-baseline"]), 2);
    assert.match(logs.join("\n"), /workers\/poll\/tsconfig\.json/);
  });

  it("todo Worker do repo com src/ está coberto", () => {
    const comSrc = readdirSync(join(ROOT, "workers")).filter((n) => existsSync(join(ROOT, "workers", n, "src")));
    const cobertos = listTscProjects(ROOT).map((p) => p.tsconfig);
    for (const n of comSrc) assert.ok(cobertos.includes(`workers/${n}/tsconfig.json`), `workers/${n} sem tsconfig.json`);
  });
});
