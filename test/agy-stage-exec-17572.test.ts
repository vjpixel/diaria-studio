import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { agyPreflight, createAgyStageExec, resolveEditionBackend, toClaudeEnvelope } from "../scripts/lib/agy-stage-exec.ts";
import { askProjectAgent } from "../scripts/lib/claude-agent-call.ts";
import { parseCliJsonUsage } from "../scripts/lib/cli-usage-json.ts";
import { UNATTENDED_STAGE_DENY } from "../scripts/lib/edition-stage-runner.ts";
import { main } from "../scripts/run-edition-stages.ts";

type Exec = Parameters<typeof createAgyStageExec>[0];
const ROOT = resolve(import.meta.dirname, "..");
/** Saída real do `agy` 1.6.4 (`--output-format json`, 29/12/2026). */
const REAL_OK =
  '{"conversation_id":"39a720e3","status":"SUCCESS","response":"OK\\n","duration_seconds":2.4,"num_turns":1,"usage":{"input_tokens":11556,"output_tokens":23,"thinking_tokens":21,"cache_read_tokens":0,"total_tokens":11579}}';
const stream = (result: object) => JSON.stringify({ event: "result", result }) + "\n";
const claudeArgs = ["--print", "--max-turns", "120", "--session-id", "s1", "--add-dir=/x", "--", "/diaria-2-escrita 261231 --no-gates"];

test("chamada de etapa vira chamada do agy com a skill -agy e o resultado no envelope do Claude", () => {
  let seen: { bin: string; args: string[]; input: string; env: NodeJS.ProcessEnv } | undefined;
  const run = ((bin: string, args: string[], o: { input: string; env: NodeJS.ProcessEnv }) => {
    seen = { bin, args, input: o.input, env: o.env };
    return stream(JSON.parse(REAL_OK));
  }) as unknown as Exec;
  const out = String(createAgyStageExec(run, () => true)("claude", claudeArgs, { env: {} }));
  assert.equal(seen!.bin, "agy");
  assert.match(seen!.input, /diaria-2-escrita-agy/);
  assert.equal(seen!.env.DIARIA_AGY_SESSION_ID, "s1");
  assert.ok(!seen!.args.includes("--dangerously-skip-permissions"));
  assert.equal(seen!.args[seen!.args.indexOf("--add-dir") + 1], "/x");
  assert.equal(parseCliJsonUsage(out)?.tokensOut, 23);
});

test("falha e cota esgotada saem com a causa", () => {
  const run = (() => stream({ status: "ERROR", error: "RESOURCE_EXHAUSTED: quota" })) as unknown as Exec;
  assert.throws(() => createAgyStageExec(run, () => true)("claude", claudeArgs, { env: {} }), /quota/);
  const late = (() => { throw Object.assign(new Error("ETIMEDOUT"), { stdout: "" }); }) as unknown as Exec;
  assert.throws(() => createAgyStageExec(late, () => true)("claude", claudeArgs, { env: {} }), /sem resultado.*ETIMEDOUT/);
  assert.equal(toClaudeEnvelope("lixo").ok, false);
});

test("backend: flag, ambiente, config e padrão", () => {
  const cfg = () => ({ edition_backend: "agy" });
  assert.equal(resolveEditionBackend("claude", { DIARIA_EDITION_BACKEND: "agy" }, cfg), "claude");
  assert.equal(resolveEditionBackend(undefined, {}, cfg), "agy");
  assert.equal(resolveEditionBackend(undefined, {}, () => { throw Object.assign(new Error("sem config"), { code: "ENOENT" }); }), "claude");
  assert.throws(() => resolveEditionBackend("gemini", {}, cfg), /inválido/);
  assert.throws(() => resolveEditionBackend(undefined, {}, () => JSON.parse("{")), SyntaxError);
});

test("preflight: cota zerada bloqueia, cota baixa avisa, sem login bloqueia", () => {
  const usage = (gemini: number, claude: number) =>
    // Forma real de `agy usage --json` (agy 1.6.4, 29/12/2026); a fração sem dado vem omitida (changelog do agy).
    (() => JSON.stringify({ status: "SUCCESS", command: { data: { groups: [
      { buckets: [{ id: "gemini-5h", remaining_fraction: gemini }] }, { buckets: [{ id: "3p-5h", remaining_fraction: claude }] },
    ] } } })) as unknown as Exec;
  assert.deepEqual(agyPreflight(usage(0.9, 0.9)!, {}), { error: null, warning: null });
  assert.match(agyPreflight(usage(0.01, 0.9)!, {}).error!, /esgotada/);
  const low = agyPreflight(usage(0.9, 0)!, {});
  assert.equal(low.error, null);
  assert.match(low.warning!, /3p-5h/);
  const omitted = (() => JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ buckets: [{ id: "gemini-5h" }] }] } } })) as unknown as Exec;
  const unknown = agyPreflight(omitted!, {});
  assert.equal(unknown.error, null);
  assert.match(unknown.warning!, /indisponível/);
  const out = (() => { throw Object.assign(new Error("x"), { status: 1 }); }) as unknown as Exec;
  assert.match(agyPreflight(out!, {}).error!, /login/);
});

test("mesma etapa roda pelos dois backends no CLI", () => {
  for (const backend of ["claude", "agy"]) {
    const root = mkdtempSync(join(tmpdir(), "agy-run-"));
    const bins: string[] = [];
    let done = false;
    mkdirSync(join(root, ".agents/skills/diaria-1-pesquisa-agy"), { recursive: true });
    writeFileSync(join(root, ".agents/skills/diaria-1-pesquisa-agy/SKILL.md"), "x");
    const code = main(["--edition", "261231", "--through", "1", "--backend", backend], {
      repoRootAbs: root,
      env: {},
      resolveClaudeBinFn: () => "claude",
      authPreflightFn: () => ({ error: null, warning: null }),
      imageCheckFn: () => ({ status: "ok" }) as never,
      carouselNoticeFn: () => null,
      assertSentinelFn: () => (done ? { ok: true } : ({ ok: false, reason: "missing" } as never)),
      execFn: ((bin: string) => {
        bins.push(bin);
        done = true;
        return backend === "agy" ? stream(JSON.parse(REAL_OK)) : JSON.stringify({ type: "result", result: "ok", total_cost_usd: 0, usage: {} });
      }) as unknown as typeof import("node:child_process").execFileSync,
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(code, 0, backend);
    assert.deepEqual(bins, [backend]);
  }
});

test("rodízio pelo agy anexa só as imagens citadas que existem", () => {
  const cwd = mkdtempSync(join(tmpdir(), "agy-img-"));
  writeFileSync(join(cwd, "personagens.jpg"), "x");
  let args: string[] = [];
  const spawn = ((_b: string, a: string[]) => {
    args = a;
    return { status: 0, stdout: JSON.stringify({ reply: 'ok {"a":1}' }), stderr: "" };
  }) as never;
  const opts = { rootDir: ROOT, cwd, tools: ["Read"], timeoutMs: 1000, env: { DIARIA_EDITION_BACKEND: "agy" }, spawn };
  assert.deepEqual(askProjectAgent("carrossel-revisor", "REFERENCIA: personagens.jpg, revisao-1.jpg", opts), { a: 1 });
  assert.deepEqual(args.filter((_, i) => args[i - 1] === "--image"), [join(cwd, "personagens.jpg")]);
});

test("etapa sem supervisão: as proibições do Claude Code valem no guard do agy", async () => {
  // @ts-expect-error módulo .mjs sem tipos
  const { decide } = await import("../.agents/hooks/guard.mjs");
  let env: NodeJS.ProcessEnv = {};
  const run = ((_b: string, _a: string[], o: { env: NodeJS.ProcessEnv }) => { env = o.env; return stream(JSON.parse(REAL_OK)); }) as unknown as Exec;
  const settings = JSON.stringify({ permissions: { deny: [...UNATTENDED_STAGE_DENY] } });
  createAgyStageExec(run, () => true)("claude", ["--settings", settings, ...claudeArgs], { env: {} });
  const call = (CommandLine: string) =>
    decide({ toolCall: { id: "1", name: "run_command", args: { CommandLine } } }, { settings: { hooks: { PreToolUse: [] } }, env, bash: null, platform: "linux" });
  for (const c of ["curl http://x", "cd a && gh pr create", "git push", "X=1 node -e 'x'", "echo $(wget x)", "timeout 5 curl x", "nohup curl x", "if true; then curl x; fi", "for i in 1; do gh pr list; done", "! curl x", 'A="a b" node -e 1', "node  -e 1", "git \\\n push", "diff <(curl x) y"]) assert.equal(call(c).decision, "deny", c);
  assert.equal(call("npx tsx scripts/stage-1-run.ts").decision, undefined);
});

test("etapa cuja skill -agy não existe não é iniciada", () => {
  const run = (() => assert.fail("não podia chamar o agy")) as unknown as Exec;
  assert.throws(() => createAgyStageExec(run, () => false)("claude", claudeArgs, { env: {} }), /não existe/);
});

test("o agy não recebe chave nem quando o chamador não filtrou o env (#17776)", () => {
  let env: NodeJS.ProcessEnv = {};
  const run = ((_b: string, _a: string[], o: { env: NodeJS.ProcessEnv }) => { env = o.env; return stream(JSON.parse(REAL_OK)); }) as unknown as Exec;
  createAgyStageExec(run, () => true)("claude", claudeArgs, {
    env: { KIT_API_KEY: "fake", CLARICE_API_KEY: "fake-clarice", NODE_OPTIONS: "--import=file:///x.mjs" },
  });
  assert.equal(env.KIT_API_KEY, undefined);
  assert.equal(env.CLARICE_API_KEY, "fake-clarice");
  assert.equal(env.NODE_OPTIONS, "--import=file:///x.mjs");
});
