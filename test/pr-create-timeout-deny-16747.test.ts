/**
 * #16747 — guard do `gh pr create` que passa do teto do despachante nega (antes
 * a PR saía só com um aviso), e o `tsc` estourado não sobrevive no Windows.
 * Tetos curtos injetados; nada toca o `data/` real.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dispatch, GUARDS } from "../.claude/hooks/pretooluse-bash-dispatch.mjs";
// Namespace: contra o hook antigo, cada teste falha por si (não o arquivo todo).
// @ts-expect-error hook .mjs sem .d.mts
import * as tscHook from "../.claude/hooks/block-pr-create-tsc-failure.mjs";
import * as preflightHook from "../.claude/hooks/block-pr-create-preflight.mjs";

const { TSC_PR_GUARD_BYPASS_ENV, runTypecheck, timeoutDenyReason: tscDenyReason } = tscHook;
const { PREFLIGHT_PR_GUARD_BYPASS_ENV, timeoutDenyReason: preflightDenyReason } = preflightHook;

const roots: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "t16747-"));
  roots.push(d);
  return d;
};
const pids: number[] = [];
after(() => {
  // Sobra de um teste que falhou: só os PIDs que os processos falsos gravaram.
  for (const pid of pids) if (alive(pid)) process.kill(pid);
  for (const d of roots) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

/** Guard falso que nunca responde; `exporta` é o que ele dá ao despachante. */
function fakeGuard(dir: string, exporta: string): void {
  writeFileSync(
    join(dir, "slow.mjs"),
    `import { pathToFileURL } from "node:url";
export const appliesTo = (p) => /gh pr create/.test(p.tool_input.command);
${exporta}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) setInterval(() => {}, 1000);
`,
  );
}

const run = (dir: string, command: string, over: object = { onTimeout: "deny" }) =>
  dispatch(JSON.stringify({ tool_name: "Bash", cwd: dir, tool_input: { command } }), {
    hooksDir: dir,
    guards: [{ file: "slow.mjs", mode: "spawn-if-applies", timeoutMs: 700, onFilterError: "run", ...over }],
  });
const decision = (out: string) => (out ? JSON.parse(out).hookSpecificOutput?.permissionDecision : undefined);

describe("despachante: guard que passa do teto (#16747)", () => {
  it("nega o gh pr create com o motivo do guard", async () => {
    const dir = tmp();
    fakeGuard(dir, `export const timeoutDenyReason = (p) => "confira em " + p.cwd;`);
    const out = JSON.parse(await run(dir, "gh pr create --fill"));
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(out.hookSpecificOutput.permissionDecisionReason, `confira em ${dir}`);
    assert.match(out.systemMessage, /slow\.mjs passou de 700 ms/);
  });

  it("outro comando passa; guard sem onTimeout segue só com o aviso", async () => {
    const dir = tmp();
    fakeGuard(dir, `export const timeoutDenyReason = () => "não";`);
    assert.equal(await run(dir, "git status"), "");
    const semOnTimeout = await run(dir, "gh pr create --fill", {});
    assert.equal(decision(semOnTimeout), undefined);
    assert.match(JSON.parse(semOnTimeout).systemMessage, /guard sem decisão/);
  });

  it("filtro que falhou sob carga: o estouro confere o appliesTo e só nega o gh pr create", async () => {
    const dir = tmp();
    fakeGuard(dir, `export const timeoutDenyReason = () => "estourou";`);
    // Só o filtro (Worker) lança; o `appliesTo` conferido no estouro responde.
    const file = join(dir, "slow.mjs");
    writeFileSync(
      file,
      `import { isMainThread } from "node:worker_threads";\n` +
        readFileSync(file, "utf8").replace("(p) => ", '(p) => !isMainThread ? (() => { throw new Error("filtro"); })() : '),
    );
    assert.equal(decision(await run(dir, "gh pr create --fill")), "deny");
    assert.equal(decision(await run(dir, "git status")), undefined);
  });

  it("motivo null não nega; guard sem o export nega (fail-closed)", async () => {
    const dir = tmp();
    fakeGuard(dir, `export const timeoutDenyReason = () => null;`);
    assert.equal(decision(await run(dir, "gh pr create")), undefined);
    const outro = tmp();
    fakeGuard(outro, "");
    assert.equal(decision(await run(outro, "gh pr create")), "deny");
  });

  it("só os dois guards do gh pr create têm onTimeout, e exportam o motivo", () => {
    const comDeny = GUARDS.filter((g) => g.onTimeout === "deny").map((g) => g.file);
    assert.deepEqual(comDeny, ["block-pr-create-tsc-failure.mjs", "block-pr-create-preflight.mjs"]);
    assert.equal(typeof tscDenyReason, "function");
    assert.equal(typeof preflightDenyReason, "function");
  });
});

describe("motivo do deny dos guards reais (#16747)", () => {
  const cwd = process.cwd();
  const p = (command: string) => ({ tool_name: "Bash", cwd, tool_input: { command } });
  const opts = { env: {}, execFn: () => "https://github.com/vjpixel/diaria-studio.git", branchOf: () => "x" };

  it("traz o comando da conferência à mão, com o cd", () => {
    assert.match(tscDenyReason(p("gh pr create --fill"), opts), /cd ".+" && npx tsx scripts\/check-pr-create-typecheck\.ts/);
    assert.match(
      preflightDenyReason(p("gh pr create --body-file corpo.md"), opts)!,
      /cd ".+" && npx tsx scripts\/check-pr-create-preflight\.ts --base origin\/master --body-file ".+corpo\.md" --receipt/,
    );
  });

  it("escape hatch e PR de outro repo não são negados", () => {
    for (const [reason, env] of [
      [tscDenyReason, TSC_PR_GUARD_BYPASS_ENV],
      [preflightDenyReason, PREFLIGHT_PR_GUARD_BYPASS_ENV],
    ] as const) {
      assert.equal(reason(p(`${env}=1 gh pr create --fill`), opts), null);
      assert.equal(reason(p("gh pr create -R vjpixel/diaria-design --fill"), opts), null);
    }
    assert.equal(preflightDenyReason(p("gh pr create --head outra --fill"), opts), null);
  });
});

/** Checkout falso cujo `tsc` grava o próprio PID e nunca termina. */
function fakeTsc(): { dir: string; pidFile: string } {
  const dir = tmp();
  const pkg = join(dir, "node_modules", "typescript");
  const shims = join(dir, "node_modules", ".bin");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(shims, { recursive: true });
  writeFileSync(join(dir, "package.json"), "{}");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "typescript", version: "0.0.0", bin: { tsc: "./bin/tsc" } }));
  const pidFile = join(dir, "tsc.pid");
  writeFileSync(
    join(pkg, "bin", "tsc"),
    `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 60000);\n`,
  );
  // Os atalhos que o `npx` usaria: no Windows, `cmd.exe` -> `tsc.cmd` -> node.
  writeFileSync(join(shims, "tsc.cmd"), `@"${process.execPath}" "%~dp0\\..\\typescript\\bin\\tsc" %*\r\n`);
  writeFileSync(join(shims, "tsc"), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/../typescript/bin/tsc" "$@"\n`, { mode: 0o755 });
  return { dir, pidFile };
}

const readPid = (file: string): number => {
  const pid = Number(readFileSync(file, "utf8"));
  pids.push(pid);
  return pid;
};

describe("tsc estourado não sobrevive (#16747)", () => {
  it("estouro do teto do hook encerra o próprio tsc", async () => {
    const { dir, pidFile } = fakeTsc();
    // uptime de 76 s deixa 4 s de teto ao spawn (80 s - uptime).
    const result = runTypecheck(dir, undefined, () => 76_000);
    assert.equal(result.timedOut, true);
    assert.ok(existsSync(pidFile), "o tsc falso precisa ter rodado");
    const pid = readPid(pidFile);
    assert.ok(await waitFor(() => !alive(pid), 3_000), `tsc ${pid} seguiu rodando`);
  });

  it("despachante que mata o guard e sai não deixa o tsc neto", async () => {
    const { dir, pidFile } = fakeTsc();
    const hook = import.meta.resolve("../.claude/hooks/block-pr-create-tsc-failure.mjs");
    writeFileSync(
      join(dir, "slow.mjs"),
      `import { pathToFileURL } from "node:url";
import { runTypecheck } from ${JSON.stringify(hook)};
export const appliesTo = () => true;
export const timeoutDenyReason = () => "estourou";
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) runTypecheck(${JSON.stringify(dir)});
`,
    );
    const dispatcher = import.meta.resolve("../.claude/hooks/pretooluse-bash-dispatch.mjs");
    // Como a CLI do despachante: escreve a saída e sai na hora.
    const driver = join(dir, "driver.mjs");
    writeFileSync(
      driver,
      `import { dispatch } from ${JSON.stringify(dispatcher)};
const out = await dispatch(JSON.stringify({ tool_name: "Bash", tool_input: { command: "gh pr create" } }), {
  hooksDir: ${JSON.stringify(dir)},
  guards: [{ file: "slow.mjs", mode: "spawn-if-applies", timeoutMs: 5000, onTimeout: "deny" }],
});
process.stdout.write(out, () => process.exit(0));
`,
    );
    const child = spawn(process.execPath, [driver], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    await new Promise((r) => child.on("close", r));
    assert.equal(decision(out), "deny");
    assert.ok(existsSync(pidFile), "o tsc falso precisa ter rodado");
    const pid = readPid(pidFile);
    assert.ok(await waitFor(() => !alive(pid), 3_000), `tsc ${pid} seguiu rodando`);
  });
});
