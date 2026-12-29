// #17652: sobras do despacho pelo `agy`. O `agy` nunca é chamado: só stubs.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AGY_STAGE_MODEL, execWithTreeKill, toClaudeEnvelope } from "../scripts/lib/agy-stage-exec.ts";
import { askProjectAgent } from "../scripts/lib/claude-agent-call.ts";
import { parseCliJsonUsage } from "../scripts/lib/cli-usage-json.ts";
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
    () => execWithTreeKill()(process.execPath, ["-e", script], { timeout: 3000, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }),
    /saiu 124: ETIMEDOUT/,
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
  assert.throws(() => run("comando-que-nao-existe-17652", []), /ENOENT/);
});

test("envelope leva o modelo pedido e o uso, só quando o agy informa uso", () => {
  const stream = (result: object) => JSON.stringify({ event: "result", result });
  const with_ = parseCliJsonUsage(toClaudeEnvelope(stream({ status: "SUCCESS", usage: { input_tokens: 10, cache_read_tokens: 4, output_tokens: 2 } })).envelope)!;
  assert.deepEqual(with_.models, [AGY_STAGE_MODEL]);
  assert.equal(with_.modelUsage![AGY_STAGE_MODEL].input_tokens, 6);
  assert.equal(with_.modelUsage![AGY_STAGE_MODEL].cache_read_input_tokens, 4);
  assert.equal(with_.modelUsage![AGY_STAGE_MODEL].cost_usd, 0);
  const without = parseCliJsonUsage(toClaudeEnvelope(stream({ status: "SUCCESS" })).envelope)!;
  assert.deepEqual(without.models, []);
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
