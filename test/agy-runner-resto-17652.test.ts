// #17652: sobras do despacho pelo `agy`. O `agy` nunca é chamado: só stubs.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AGY_STAGE_MODEL, createAgyStageExec, execWithTreeKill, toClaudeEnvelope } from "../scripts/lib/agy-stage-exec.ts";
import { callAgyAgent, failedTools } from "../scripts/lib/agy-agent-call.ts";
import { askProjectAgent } from "../scripts/lib/claude-agent-call.ts";
import { parseCliJsonUsage } from "../scripts/lib/cli-usage-json.ts";
import { summarizePermissionDenials } from "../scripts/lib/edition-stage-runner.ts";
import { main } from "../scripts/run-edition-stages.ts";

const ROOT = resolve(import.meta.dirname, "..");
type Exec = typeof execFileSync;

const alive = (pid: number) => {
  try {
    // Zumbi à espera do pai aceita o sinal 0 e não conta como vivo.
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

test("prazo encerra também o neto aberto pelo comando", { skip: process.platform !== "linux" }, async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), "agy-tree-")), "pid");
  const script = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setTimeout(() => {}, 60000);`;
  assert.throws(
    () => execWithTreeKill()(process.execPath, ["-e", script], { timeout: 8000, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }),
    (e: unknown) => (e as { code?: string }).code === "ETIMEDOUT" && /saiu 124: prazo esgotado/.test((e as Error).message),
  );
  const pid = Number(readFileSync(pidFile, "utf8"));
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(pid), false, `neto ${pid} continua vivo`);
});

test("supervisor repassa stdin, stdout e código de saída; comando ausente é ENOENT", () => {
  const run = (cmd: string, args: string[]) =>
    String(execWithTreeKill()(cmd, args, { timeout: 30_000, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], input: "olá" }));
  assert.equal(run(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"]), "olá");
  assert.throws(() => run(process.execPath, ["-e", "process.stdout.write('parcial'); process.exit(3)"]), (e: unknown) => {
    const err = e as { status: number; stdout: string };
    return err.status === 3 && err.stdout === "parcial";
  });
  assert.throws(() => run("comando-que-nao-existe-17652", []), (e: unknown) => (e as { code?: string }).code === "ENOENT");
});

const OPTS = { timeout: 30_000, encoding: "utf8" as const, stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"] };
const failure = (fn: () => unknown) => {
  try { fn(); } catch (e) { return e as { code?: string; message: string }; }
  return assert.fail("devia falhar");
};

test("mensagem: 124/127 do próprio comando, morte por sinal, erro com code e timeout ausente", () => {
  const exec = execWithTreeKill();
  for (const status of [124, 127]) {
    const e = failure(() => exec(process.execPath, ["-e", `process.stderr.write("meu erro"); process.exit(${status})`], OPTS));
    assert.equal(e.code, undefined);
    assert.match(e.message, new RegExp(`saiu ${status}: meu erro$`));
  }
  if (process.platform !== "win32") {
    assert.match(failure(() => exec(process.execPath, ["-e", "process.kill(process.pid, 'SIGKILL')"], OPTS)).message, /encerrado por SIGKILL/);
  }
  const big = failure(() => exec(process.execPath, ["-e", "process.stdout.write('x'.repeat(5000))"], { ...OPTS, maxBuffer: 100 } as never));
  assert.equal(big.code, "ENOBUFS");
  assert.doesNotMatch(big.message, / saiu /);
  assert.throws(() => exec(process.execPath, ["-e", "0"], { encoding: "utf8" }), /exige timeout positivo/);
  const raw = failure(() => execFileSync(process.execPath, [join(ROOT, "scripts/lib/tree-kill-exec.mjs"), "undefined", "x"], OPTS));
  assert.match(String((raw as { stderr?: string }).stderr), /inválido/);
});

const waitFor = async (ok: () => boolean, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (ok()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return ok();
};

/** Comando que abre um neto, anota o PID dele e fica vivo. */
const spawner = (pidFile: string, onTerm = "") => `${onTerm}
const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setTimeout(() => {}, 60000);`;
const tmp = () => mkdtempSync(join(tmpdir(), "agy-sig-"));
const pidIn = (file: string) => Number(existsSync(file) ? readFileSync(file, "utf8") : 0);

test("SIGTERM no supervisor chega ao comando antes do SIGKILL e leva o neto", { skip: process.platform !== "linux" }, async () => {
  const dir = tmp(), pidFile = join(dir, "pid"), closed = join(dir, "closed");
  const script = spawner(pidFile, `process.on("SIGTERM", () => { require("node:fs").writeFileSync(${JSON.stringify(closed)}, "1"); process.exit(0); });`);
  const supervisor = spawn(process.execPath, [join(ROOT, "scripts/lib/tree-kill-exec.mjs"), "60000", process.execPath, "-e", script], { stdio: ["ignore", "ignore", "ignore"] });
  assert.ok(await waitFor(() => pidIn(pidFile) > 0));
  supervisor.kill("SIGTERM");
  assert.ok(await waitFor(() => supervisor.exitCode !== null));
  assert.ok(existsSync(closed), "o comando não recebeu SIGTERM");
  assert.ok(await waitFor(() => !alive(pidIn(pidFile))));
});

test("runForwardingSignals: quem é encerrado leva junto o grupo que abriu", { skip: process.platform !== "linux" }, async () => {
  const pidFile = join(tmp(), "pid");
  const caller = `import { runForwardingSignals } from ${JSON.stringify(join(ROOT, "scripts/lib/tree-kill-signals.ts"))};
await runForwardingSignals(process.execPath, ["-e", ${JSON.stringify(spawner(pidFile))}], { timeoutMs: 60000, env: process.env });`;
  const file = join(tmp(), "caller.mts");
  writeFileSync(file, caller);
  const child = spawn(process.execPath, ["--import", "tsx", file], { cwd: ROOT, stdio: "ignore" });
  assert.ok(await waitFor(() => pidIn(pidFile) > 0));
  child.kill("SIGTERM");
  assert.ok(await waitFor(() => child.exitCode !== null || child.signalCode !== null));
  assert.ok(await waitFor(() => !alive(pidIn(pidFile))));
});

test("runForwardingSignals encerra o filho antes de a limpeza de quem chama rodar", { skip: process.platform !== "linux" }, async () => {
  const dir = tmp(), pidFile = join(dir, "pid"), seen = join(dir, "seen");
  const agy = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`;
  // A limpeza já está registrada quando o repasse entra, como a do HOME isolado.
  const caller = `import { readFileSync, writeFileSync } from "node:fs";
import { runForwardingSignals } from ${JSON.stringify(join(ROOT, "scripts/lib/tree-kill-signals.ts"))};
const alive = () => { try { return !/\\) Z/.test(readFileSync("/proc/" + readFileSync(${JSON.stringify(pidFile)}, "utf8") + "/stat", "utf8")); } catch { return false; } };
const cleanup = () => {
  for (const end = Date.now() + 1000; alive() && Date.now() < end; );
  writeFileSync(${JSON.stringify(seen)}, alive() ? "vivo" : "morto");
  process.removeListener("SIGTERM", cleanup);
  process.kill(process.pid, "SIGTERM");
};
process.on("SIGTERM", cleanup);
await runForwardingSignals(process.execPath, ["-e", ${JSON.stringify(agy)}], { timeoutMs: 60000, env: process.env });`;
  const file = join(dir, "caller.mts");
  writeFileSync(file, caller);
  const child = spawn(process.execPath, ["--import", "tsx", file], { cwd: ROOT, stdio: "ignore" });
  assert.ok(await waitFor(() => pidIn(pidFile) > 0));
  child.kill("SIGTERM");
  assert.ok(await waitFor(() => child.exitCode !== null || child.signalCode !== null), "quem chama não encerrou");
  assert.equal(readFileSync(seen, "utf8"), "morto");
});

test("pipe preso por descendente fora do grupo não segura o supervisor", { skip: process.platform !== "linux" }, () => {
  const pidFile = join(tmp(), "pid");
  const script = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "inherit" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setTimeout(() => {}, 30000);`;
  const started = Date.now();
  try {
    assert.equal(failure(() => execWithTreeKill()(process.execPath, ["-e", script], { ...OPTS, timeout: 5000 })).code, "ETIMEDOUT");
    assert.ok(Date.now() - started < 20_000);
  } finally {
    // Processo aberto por este teste, encerrado por PID.
    if (pidIn(pidFile)) process.kill(pidIn(pidFile), "SIGKILL");
  }
});

test("createAgyStageExec sem `run` passa pelo supervisor", { skip: process.platform !== "linux" }, () => {
  // PATH só com a pasta do stub: o `agy` de verdade não pode ser encontrado.
  const bin = tmp();
  // Envelope de stream (`event: "result"`) não conferido em resposta gravada do `agy` (#17652).
  const line = JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "stub" } });
  writeFileSync(join(bin, "agy"), `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(join(bin, "ppid"))}, require("node:fs").readFileSync("/proc/" + process.ppid + "/cmdline", "utf8"));\nprocess.stdout.write(${JSON.stringify(line)});\n`);
  chmodSync(join(bin, "agy"), 0o755);
  const out = createAgyStageExec(undefined, () => true)("claude", ["--", "/diaria-1-pesquisa 261231"], { env: { PATH: bin }, encoding: "utf8" });
  assert.equal(JSON.parse(String(out)).result, "stub");
  assert.match(readFileSync(join(bin, "ppid"), "utf8"), /tree-kill-exec\.mjs/);
});

test("envelope leva o modelo pedido e o uso, só quando o agy informa uso", () => {
  const stream = (result: object) => JSON.stringify({ event: "result", result });
  const with_ = parseCliJsonUsage(toClaudeEnvelope(stream({ status: "SUCCESS", usage: { input_tokens: 10, cache_read_tokens: 4, output_tokens: 2 } })).envelope)!;
  assert.deepEqual(with_.models, [AGY_STAGE_MODEL]);
  assert.equal(with_.modelUsage![AGY_STAGE_MODEL].input_tokens, 10);
  assert.equal(with_.modelUsage![AGY_STAGE_MODEL].cache_read_input_tokens, 4);
  assert.equal(with_.modelUsage![AGY_STAGE_MODEL].cost_usd, 0);
  const without = parseCliJsonUsage(toClaudeEnvelope(stream({ status: "SUCCESS" })).envelope)!;
  assert.deepEqual(without.models, []);
});

/** Chamada real do `agy` no Windows (Zen, 29/12/2026), com `run_command` negado; sem a lista de ferramentas e o schema, e com o `cwd` trocado. */
const DENIED = readFileSync(join(ROOT, "test/fixtures/agy-stream-17652/ferramenta-negada.jsonl"), "utf8");

test("captura real: ferramenta negada sai com sucesso e stderr vazio, e vira aviso", async () => {
  assert.deepEqual(failedTools(DENIED), [{ tool_name: "run_command", reason: 'permission check failed for command "echo oi": Permission denied for command(echo oi). Matches user-configured deny rule.' }]);
  assert.deepEqual(failedTools('{"event":"step_update","step_update":{"state":"DONE","step_type":"tool"}}\n{"state":"ERROR"'), []);
  const err = mock.method(console, "error", () => {});
  try {
    const call = (stdout: string) => callAgyAgent({ root: ROOT, agent: "teste", agentMd: "Teste.", input: "x", models: ["m"] }, async () => ({ status: 0, stdout, stderr: "" }));
    const r = await call(DENIED);
    assert.equal(r.reply, "NEGADA");
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /run_command.*Permission denied/);
    err.mock.resetCalls();
    await assert.rejects(call(DENIED.split("\n").filter((l) => !l.includes('"event":"result"')).join("\n")), /agy falhou/);
    assert.match(String(err.mock.calls[0].arguments[0]), /run_command.*Permission denied/);
    const clean = DENIED.split("\n").filter((l) => !l.includes('"ERROR"')).join("\n");
    assert.deepEqual((await call(clean)).warnings, []);
  } finally {
    err.mock.restore();
  }
});

test("captura real: a negação chega ao resumo da etapa", () => {
  assert.match(summarizePermissionDenials(toClaudeEnvelope(DENIED).envelope)!, /^1 permission_denials \(run_command×1\).*Permission denied/);
  // Chamada real em que o guard do projeto negou (agy 1.6.5, Zen, 29/12/2026); mesmos cortes da outra captura.
  const guard = readFileSync(join(ROOT, "test/fixtures/agy-stream-17652/guard-negou.jsonl"), "utf8");
  assert.match(summarizePermissionDenials(toClaudeEnvelope(guard).envelope)!, /^1 permission_denials \(run_command×1\).*pre-tool hook/);
  const io = DENIED.replace(/permission check failed for[^}]*deny rule\./, "EACCES: permission denied, open 'x'");
  assert.notEqual(io, DENIED);
  assert.equal(summarizePermissionDenials(toClaudeEnvelope(io).envelope), null);
});

test("etapa que falha não leva o comando negado para terminal_reason", () => {
  const failed = toClaudeEnvelope(DENIED.replaceAll("echo oi", "curl segredo-xyz").replace('"status":"SUCCESS"', '"status":"ERROR"'));
  assert.equal(failed.ok, false);
  const env = JSON.parse(failed.envelope);
  assert.doesNotMatch(env.terminal_reason, /segredo-xyz/);
  assert.equal(env.permission_denials.length, 1);
});

test("aviso do agy-agent.ts chega a quem chama askProjectAgent", () => {
  const err = mock.method(console, "error", () => {});
  const spawn = (() => ({ status: 0, stdout: JSON.stringify({ reply: '{"a":1}' }), stderr: "[aviso] 1 chamada(s) de ferramenta falharam\n" })) as never;
  askProjectAgent("carrossel-revisor", "x", { rootDir: ROOT, cwd: ROOT, tools: ["Read"], timeoutMs: 1000, env: { DIARIA_EDITION_BACKEND: "agy" }, spawn });
  err.mock.restore();
  assert.match(String(err.mock.calls[0]?.arguments[0]), /carrossel-revisor: \[aviso\] 1 chamada/);
});

test("captura real: o cache não está dentro de input_tokens", () => {
  const steps = DENIED.trim().split("\n").map((l) => JSON.parse(l).step_update?.usage).filter(Boolean);
  assert.ok(steps.some((u) => u.cache_read_tokens > u.input_tokens));
  const usage = parseCliJsonUsage(toClaudeEnvelope(DENIED).envelope)!.modelUsage![AGY_STAGE_MODEL];
  assert.equal(usage.input_tokens, 15340);
  assert.equal(usage.cache_read_input_tokens, 10691);
});

test("imagem citada e ausente vira aviso", () => {
  const cwd = mkdtempSync(join(tmpdir(), "agy-img-"));
  writeFileSync(join(cwd, "personagens.jpg"), "x");
  const err = mock.method(console, "error", () => {});
  const spawn = (() => ({ status: 0, stdout: JSON.stringify({ reply: '{"a":1}' }), stderr: "" })) as never;
  const opts = { rootDir: ROOT, cwd, tools: ["Read"], timeoutMs: 1000, env: { DIARIA_EDITION_BACKEND: "agy" }, spawn };
  askProjectAgent("carrossel-revisor", "personagens.jpg, revisao-1.jpg", opts);
  err.mock.restore();
  assert.equal(err.mock.callCount(), 1);
  assert.match(String(err.mock.calls[0].arguments[0]), /carrossel-revisor: imagem citada não existe.*revisao-1\.jpg/);
  assert.doesNotMatch(String(err.mock.calls[0].arguments[0]), /personagens/);
});

test("main com backend agy: preflight bloqueia ou avisa, e o progresso diz agy -p", () => {
  const run = (usage: () => string) => {
    const root = mkdtempSync(join(tmpdir(), "agy-pre-"));
    mkdirSync(join(root, ".agents/skills/diaria-1-pesquisa-agy"), { recursive: true });
    writeFileSync(join(root, ".agents/skills/diaria-1-pesquisa-agy/SKILL.md"), "x");
    const calls: string[] = [];
    const log: string[] = [];
    let done = false;
    const code = main(["--edition", "261231", "--through", "1", "--backend", "agy"], {
      repoRootAbs: root,
      env: {},
      imageCheckFn: () => ({ status: "ok" }) as never,
      carouselNoticeFn: () => null,
      assertSentinelFn: () => (done ? { ok: true } : ({ ok: false, reason: "missing" } as never)),
      execFn: ((bin: string, args: string[]) => {
        calls.push(`${bin} ${args[0]}`);
        if (args[0] === "usage") return usage();
        done = true;
        return JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } });
      }) as unknown as Exec,
      stdout: () => {},
      stderr: (s: string) => log.push(s),
    });
    return { code, calls, log: log.join("\n") };
  };
  // Forma de `agy usage --json` registrada em agy-stage-exec-17572 (agy 1.6.4, 29/12/2026).
  const quota = (fraction: number) => () =>
    JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ buckets: [{ id: "gemini-5h", remaining_fraction: fraction }] }] } } });

  const empty = run(quota(0.01));
  assert.equal(empty.code, 1);
  assert.deepEqual(empty.calls, ["agy usage"]);
  assert.match(empty.log, /ERRO: cota do Gemini no agy esgotada/);

  const low = run(quota(0.1));
  assert.equal(low.code, 0);
  assert.match(low.log, /AVISO: cota baixa no agy/);
  assert.match(low.log, /Stage 1: agy -p '/);
  assert.equal(low.calls.length, 2);
});
