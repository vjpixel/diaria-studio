/**
 * #16747 — guard do `gh pr create` que passa do teto do despachante nega (antes
 * a PR saía só com um aviso), e o `tsc` estourado não sobrevive no Windows.
 * Tetos curtos injetados; nada toca o `data/` real.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dispatch, GUARDS } from "../.claude/hooks/pretooluse-bash-dispatch.mjs";
// Namespace: contra o hook antigo, cada teste falha por si (não o arquivo todo).
// @ts-expect-error hook .mjs sem .d.mts
import * as tscHook from "../.claude/hooks/block-pr-create-tsc-failure.mjs";
import * as preflightHook from "../.claude/hooks/block-pr-create-preflight.mjs";
import { RECEIPT_TTL_MS, writeReceipt } from "../scripts/lib/pr-preflight-receipt.mjs";
import { typecheckReceiptInput } from "../scripts/lib/pr-typecheck-receipt.mjs";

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
    assert.match(out.systemMessage, /slow\.mjs passou de 700 ms; gh pr create negado/);
    assert.doesNotMatch(out.systemMessage, /sem decisão/);
  });

  it("outro comando passa; guard sem onTimeout segue só com o aviso", async () => {
    const dir = tmp();
    fakeGuard(dir, `export const timeoutDenyReason = () => "não";`);
    // Sem depender do filtro caber no teto dele: se estourar, há aviso, nunca deny.
    assert.equal(decision(await run(dir, "git status")), undefined);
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
  const opts = { env: {}, branchOf: () => "x", readReceiptFn: () => null };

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

describe("comprovante da conferência à mão no estouro (#16747)", () => {
  function repo(): string {
    const dir = tmp();
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
      assert.equal(r.status, 0, String(r.stderr));
    };
    git("init", "-q");
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    git("add", "a.ts");
    git("commit", "-q", "-m", "a");
    mkdirSync(join(dir, "sub"));
    return dir;
  }
  const at = (cwd: string, command: string) => ({ tool_name: "Bash", cwd, tool_input: { command } });
  const head = (dir: string) => String(spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir }).stdout).trim();
  const root = (dir: string) => String(spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir }).stdout).trim();
  const old = () => Date.now() - RECEIPT_TTL_MS - 1_000;

  it("typecheck: válido libera; velho, de árvore mudada ou sem prazo para validar nega", () => {
    const dir = repo();
    const payload = at(dir, "gh pr create --fill");
    const reason = (over: object = {}) => tscDenyReason(payload, { env: {}, ...over });
    assert.match(reason(), /check-pr-create-typecheck/);
    const input = typecheckReceiptInput(root(dir));
    assert.ok(input);
    writeReceipt(input, { now: old() });
    assert.match(reason(), /check-pr-create-typecheck/);
    writeReceipt(input);
    assert.equal(reason(), null);
    assert.match(reason({ deadline: Date.now() - 1 }), /check-pr-create-typecheck/);
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    assert.match(reason(), /check-pr-create-typecheck/);
  });

  it("preflight: válido libera (também de subdiretório); velho ou de outro corpo nega", () => {
    const dir = repo();
    const sub = join(dir, "sub");
    writeFileSync(join(sub, "corpo.md"), "corpo\n");
    const payload = at(sub, "gh pr create --body-file corpo.md");
    const reason = (over: object = {}) => preflightDenyReason(payload, { env: {}, ...over });
    // A conferência à mão é pedida na raiz do repo, não no subdiretório.
    assert.ok(reason()!.includes(`cd "${root(dir)}" && `), reason()!);
    const input = { root: root(dir), head: head(dir), base: "origin/master", body: "corpo\n" };
    writeReceipt(input, { now: old() });
    assert.match(reason()!, /--receipt/);
    writeReceipt(input);
    assert.equal(reason(), null);
    assert.match(reason({ deadline: Date.now() - 1 })!, /--receipt/);
    writeFileSync(join(sub, "corpo.md"), "outro corpo\n");
    assert.match(reason()!, /--receipt/);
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
  guards: [{ file: "slow.mjs", mode: "spawn-if-applies", timeoutMs: 5000, onFilterError: "run", onTimeout: "deny" }],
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

describe("dois guards no estouro e aviso do comprovante (#16784)", () => {
  // `ms`: prazo que o motivo recebeu; `gasta` consome tudo (git lento).
  function guardFalso(dir: string, file: string, motivo: string, trava = true): void {
    writeFileSync(
      join(dir, file),
      `import { pathToFileURL } from "node:url";
export const appliesTo = () => true;
export const timeoutDenyReason = (p, { deadline, onAllow }) => { const ms = deadline - Date.now(); ${motivo} };
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) ${trava ? "setInterval(() => {}, 1000)" : "process.exit(0)"};
`,
    );
  }
  const guard = (file: string, timeoutMs = 700) =>
    ({ file, mode: "spawn-if-applies", timeoutMs, onFilterError: "run", onTimeout: "deny" }) as const;
  const rodar = async (dir: string, guards = [guard("a.mjs"), guard("b.mjs")]) =>
    JSON.parse(
      await dispatch(JSON.stringify({ tool_name: "Bash", cwd: dir, tool_input: { command: "gh pr create" } }), {
        hooksDir: dir,
        guards,
        denyBudgetMs: 2000,
      }),
    );
  const prazo = (out: { hookSpecificOutput: { permissionDecisionReason: string } }) =>
    Number(out.hookSpecificOutput.permissionDecisionReason);

  it("o primeiro gasta todo o prazo dele e o segundo ainda tem a própria fatia", async () => {
    const dir = tmp();
    guardFalso(dir, "a.mjs", `while (Date.now() < deadline) {} return null;`);
    guardFalso(dir, "b.mjs", `return String(ms);`);
    const ms = prazo(await rodar(dir));
    assert.ok(ms > 700 && ms <= 2000, `fatia do segundo: ${ms} ms`);
  });

  it("guard que já terminou libera a fatia para o outro", async () => {
    const dir = tmp();
    guardFalso(dir, "a.mjs", `return null;`, false);
    guardFalso(dir, "b.mjs", `return String(ms);`);
    const ms = prazo(await rodar(dir, [guard("a.mjs", 20_000), guard("b.mjs", 3000)]));
    assert.ok(ms > 1500 && ms <= 2000, `prazo de quem estourou sozinho: ${ms} ms`);
  });

  it("comprovante aceito no estouro: o aviso chega à saída, sem deny", async () => {
    const dir = tmp();
    guardFalso(dir, "a.mjs", `onAllow({ systemMessage: "aviso do comprovante" }); return null;`);
    guardFalso(dir, "b.mjs", `return null;`, false);
    const out = await rodar(dir);
    assert.equal(out.hookSpecificOutput?.permissionDecision, undefined);
    assert.match(out.systemMessage, /aviso do comprovante/);
    assert.match(out.systemMessage, /a\.mjs passou de 700 ms; liberado pelo comprovante/);
  });

  it("preflight real entrega o receipt.warn por onAllow; sem comprovante nega e não chama", () => {
    const payload = { tool_name: "Bash", cwd: process.cwd(), tool_input: { command: "gh pr create --body corpo" } };
    const saidas: unknown[] = [];
    const deps = { env: {}, headOf: () => "abc", onAllow: (o: unknown) => saidas.push(o) };
    assert.match(preflightDenyReason(payload, { ...deps, readReceiptFn: () => null })!, /--receipt/);
    assert.equal(saidas.length, 0);
    assert.equal(preflightDenyReason(payload, { ...deps, readReceiptFn: () => ({ at: 0, warn: ["diff não medido"] }) }), null);
    assert.equal(saidas.length, 1);
    assert.match(JSON.stringify(saidas[0]), /systemMessage.*diff não medido/);
  });
});
