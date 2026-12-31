/** #18007: backend `codex` de `askProjectAgent`. Nada aqui chama o CLI real. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
    for (const c of ['forced_login_method="chatgpt"', 'approval_policy="never"', 'web_search="disabled"', "features.shell_tool=false", "features.unified_exec=false", "features.view_image=false", "features.apps=false", "model_reasoning_effort=xhigh"]) {
      assert.equal(args[args.indexOf(c) - 1], "-c", c);
    }
    assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
    for (const f of ["--strict-config", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--json"]) assert.ok(args.includes(f), f);
    assert.deepEqual(args.filter((a) => ["--add-dir", "--dangerously-bypass-approvals-and-sandbox", "--full-auto"].includes(a)), []);
    assert.equal(args.at(-1), "-");
    assert.deepEqual(buildCodexAgentArgs("m", undefined, ["/a.jpg"]).slice(-4), ["-i", "/a.jpg", "--", "-"]);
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
      assert.equal(bin, "codex");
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
