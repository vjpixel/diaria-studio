/** #18007: backend `codex` de `askProjectAgent`. Nada aqui chama o CLI real. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { AgentCallError, askProjectAgent, resolveAgentBackend } from "../scripts/lib/claude-agent-call.ts";
import { buildCodexAgentArgs, CODEX_ISOLATION_MEASURED, parseCodexEvents } from "../scripts/lib/codex-agent-call.ts";

const ROOT = resolve(import.meta.dirname, "..");

// Formato do `codex exec --json` (`item.completed` com `item.{id,type,text}`):
// https://learn.chatgpt.com/docs/non-interactive-mode
const events = (...items: object[]) =>
  [{ type: "thread.started", thread_id: "t" }, { type: "turn.started" }, ...items, { type: "turn.completed", usage: {} }]
    .map((e) => JSON.stringify(e))
    .join("\n");
const message = (text: string) => ({ type: "item.completed", item: { id: "i1", type: "agent_message", text } });

interface Seen { bin: string; args: string[]; env: NodeJS.ProcessEnv; input: string; cwd: string }

function fakeSpawn(stdout: string, extra: object = {}) {
  const seen: Seen[] = [];
  const spawn = ((bin: string, args: string[], o: Omit<Seen, "bin" | "args">) => {
    seen.push({ bin, args, env: o.env, input: o.input, cwd: o.cwd });
    return { status: 0, stdout, stderr: "", ...extra };
  }) as never;
  return { seen, spawn };
}

const call = (spawn: never, over: Partial<Parameters<typeof askProjectAgent>[2]> = {}, input = "oi") =>
  askProjectAgent<{ ok: boolean }>("carrossel-revisor", input, {
    rootDir: ROOT,
    cwd: ROOT,
    tools: ["Read"],
    timeoutMs: 1000,
    env: { DIARIA_AGENT_BACKEND: "codex", PATH: "/bin" },
    spawn,
    codexMeasuredPlatforms: [process.platform],
    ...over,
  });

describe("backend codex: trava de isolamento", () => {
  it("recusa antes de abrir o processo enquanto a plataforma não foi medida", () => {
    assert.deepEqual(CODEX_ISOLATION_MEASURED, []);
    const { seen, spawn } = fakeSpawn(events(message('{"ok":true}')));
    assert.throws(
      () => call(spawn, { codexMeasuredPlatforms: undefined }),
      (e: Error) => e instanceof AgentCallError && /isolamento de leitura/.test(e.message),
    );
    assert.equal(seen.length, 0);
  });
});

describe("backend codex: chamada", () => {
  it("assinatura, sandbox read-only, sem ferramenta e sem config da máquina", () => {
    const args = buildCodexAgentArgs("m", "max", []);
    for (const c of ['forced_login_method="chatgpt"', 'approval_policy="never"', 'web_search="disabled"', "features.shell_tool=false", "features.unified_exec=false", "features.view_image=false", "features.apps=false", "model_reasoning_effort=max"]) {
      assert.equal(args[args.indexOf(c) - 1], "-c", c);
    }
    assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
    for (const f of ["--strict-config", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--json"]) assert.ok(args.includes(f), f);
    assert.deepEqual(args.filter((a) => ["--add-dir", "--dangerously-bypass-approvals-and-sandbox", "--full-auto"].includes(a)), []);
    assert.equal(args.at(-1), "-");
    assert.deepEqual(buildCodexAgentArgs("m", undefined, ["/a.jpg"]).slice(-4), ["-i", "/a.jpg", "--", "-"]);
  });

  it("repassa o effort sem rebaixar; sem effort usa medium (#18087)", () => {
    for (const [effort, expected] of [["max", "max"], ["xhigh", "xhigh"], ["low", "low"], [undefined, "medium"]] as const) {
      assert.ok(buildCodexAgentArgs("m", effort, []).includes(`model_reasoning_effort=${expected}`), expected);
    }
  });

  it("anexa só a imagem citada que existe, roda fora da pasta dela e sem chave no ambiente", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-18007-"));
    try {
      writeFileSync(join(dir, "revisao-1.jpg"), "x");
      writeFileSync(join(dir, "nao-citada.jpg"), "x");
      const { seen, spawn } = fakeSpawn(events(message('veredito: {"ok":true}')));
      const reply = call(spawn, { cwd: dir, env: { DIARIA_AGENT_BACKEND: "codex", PATH: "/bin", OPENAI_API_KEY: "x", CODEX_API_KEY: "x", KIT_API_KEY: "x" } }, "veja revisao-1.jpg");
      assert.deepEqual(reply, { ok: true });
      const [{ bin, args, env, input, cwd }] = seen;
      assert.equal(bin, process.execPath);
      assert.match(args[0], /tree-kill-exec\.mjs$/);
      assert.deepEqual(args.slice(1, 3), ["1000", "codex"]);
      assert.deepEqual(args.filter((_, k) => args[k - 1] === "-i"), [join(dir, "revisao-1.jpg")]);
      assert.notEqual(cwd, dir);
      assert.deepEqual(env, { PATH: "/bin" });
      assert.match(input, /1 = revisao-1\.jpg/);
      assert.match(input, /veja revisao-1\.jpg/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falha do processo vira AgentCallError com a causa", () => {
    const { spawn } = fakeSpawn("", { status: 1, stderr: "usage limit reached" });
    assert.throws(() => call(spawn), (e: Error) => e instanceof AgentCallError && /usage limit reached/.test(e.message));
  });
});

describe("backend codex: prazo", () => {
  it("encerra também o processo filho do codex", { skip: process.platform === "win32" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-18007-prazo-"));
    const pidFile = join(dir, "neto.pid");
    let pid = 0;
    try {
      // `codex` falso no começo do PATH: um wrapper que abre um filho e não volta.
      const fake = join(dir, "codex");
      writeFileSync(fake, `#!${process.execPath}
const k = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(k.pid));
setInterval(() => {}, 1000);
`);
      chmodSync(fake, 0o755);
      assert.throws(
        () => call(undefined as never, { timeoutMs: 5000, env: { DIARIA_AGENT_BACKEND: "codex", PATH: `${dir}${delimiter}${dirname(process.execPath)}` } }),
        (e: Error) => e instanceof AgentCallError && /prazo de 5000ms esgotado/.test(e.message),
      );
      pid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(pid > 0);
      // O neto morto pode demorar um instante a ser recolhido pelo init.
      const alive = () => {
        try {
          process.kill(pid, 0);
          return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
        } catch {
          return false;
        }
      };
      for (let k = 0; k < 50 && alive(); k++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      assert.equal(alive(), false);
    } finally {
      if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* já morreu */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("backend codex: eventos", () => {
  it("pega a última mensagem do agente", () => {
    assert.equal(parseCodexEvents(events(message("a"), { type: "item.completed", item: { type: "reasoning" } }, message("b"))), "b");
  });

  it("descarta a resposta se uma ferramenta rodou, mesmo só iniciada", () => {
    for (const type of ["command_execution", "mcp_tool_call", "web_search", "file_change", "novidade"]) {
      assert.throws(() => parseCodexEvents(events({ type: "item.started", item: { type } }, message("a"))), /ferramenta/, type);
    }
  });

  it("recusa turno não fechado, resposta vazia e linha fora do JSONL", () => {
    assert.throws(() => parseCodexEvents(JSON.stringify({ type: "turn.failed", error: { message: "sem cota" } })), /sem cota/);
    assert.throws(() => parseCodexEvents(events()), /sem resposta/);
    assert.throws(() => parseCodexEvents("Reading prompt..."), /JSONL/);
  });
});

describe("seleção do backend", () => {
  it("DIARIA_AGENT_BACKEND vence; sem ele vale o backend da edição", () => {
    assert.equal(resolveAgentBackend({}), "claude");
    assert.equal(resolveAgentBackend({ DIARIA_EDITION_BACKEND: "agy" }), "agy");
    assert.equal(resolveAgentBackend({ DIARIA_EDITION_BACKEND: "agy", DIARIA_AGENT_BACKEND: "codex" }), "codex");
    assert.equal(resolveAgentBackend({ DIARIA_EDITION_BACKEND: "codex" }), "claude");
    assert.throws(() => resolveAgentBackend({ DIARIA_AGENT_BACKEND: "gemini" }), AgentCallError);
  });
});
