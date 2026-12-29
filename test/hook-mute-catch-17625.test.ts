// #17625: hook que quebra por dentro libera a chamada, mas avisa. A varredura
// pega todo `.claude/hooks/*.mjs`, então hook novo com `catch` mudo reprova.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { warnHookFailure } from "../.claude/hooks/lib/hook-failure-warning.mjs";
import { handlePayload } from "../.claude/hooks/require-writer-context-reads.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const HOOKS = readdirSync(join(ROOT, ".claude/hooks")).filter((f) => f.endsWith(".mjs"));

/** Exceções legítimas, cada uma com o motivo. */
const EXCEPTIONS: Record<string, string> = {
  "notify-sound.mjs": "contrato de nunca escrever em stderr (#4830); som é opcional e não lê stdin",
  "session-start-claude-config-sync.mjs": "não lê stdin; o filho destacado (stdio ignore) só consegue logar",
  "session-start-plugin-check.mjs": "não lê stdin; o aviso próprio é coberto por session-start-plugin-check.test.ts",
  "pretooluse-bash-dispatch-filter.mjs": "módulo de Worker: o erro sobe ao despachante, que avisa",
  "pretooluse-bash-dispatch-worker.mjs": "módulo de Worker: o erro sobe ao despachante, que avisa",
};
const CHECKED = HOOKS.filter((f) => !(f in EXCEPTIONS));

// Começa com o "segredo": a mensagem do `JSON.parse` repete esse trecho.
const BROKEN_INPUT = "segredo-abc123 não é JSON";

// O teste é só de leitura: os payloads vão sem `session_id` e sem comando que
// grave estado, e o cwd e o HOME são o tmpdir do sistema.
const sandbox = tmpdir();

function run(file: string, input: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [join(ROOT, ".claude/hooks", file)], {
      cwd: sandbox,
      env: { ...process.env, HOME: sandbox, USERPROFILE: sandbox, TMPDIR: sandbox, TEMP: sandbox, TMP: sandbox },
      timeout: 60_000,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", fail);
    child.on("close", (status) => done({ status, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

describe("#17625: entrada que não é JSON vira aviso, sem bloquear", { concurrency: 8 }, () => {
  for (const file of CHECKED) {
    it(file, async () => {
      const res = await run(file, BROKEN_INPUT);
      assert.equal(res.status, 0, res.stderr);
      const out = JSON.parse(res.stdout);
      assert.match(out.systemMessage, /fail-open/);
      assert.match(res.stderr, /fail-open|não é JSON/);
      assert.equal(out.hookSpecificOutput?.permissionDecision, undefined);
      assert.equal(out.decision, undefined);
      assert.ok(!(res.stdout + res.stderr).includes("segredo-abc123"), res.stdout + res.stderr);
    });
  }
});

describe("#17625: uso normal não avisa", { concurrency: 8 }, () => {
  const payloads = (): Array<Record<string, unknown>> => {
    const base = { cwd: sandbox };
    return [
      { ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo ok" } },
      { ...base, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(sandbox, "a.md"), content: "x" } },
      { ...base, hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: join(sandbox, "a.md") } },
      { ...base, hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [] } },
      { ...base, hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { prompt: "oi", subagent_type: "general-purpose" } },
      { ...base, hook_event_name: "Stop", last_assistant_message: "feito" },
      { ...base, hook_event_name: "SubagentStart", agent_id: "a1", agent_type: "general" },
    ];
  };
  for (const file of CHECKED) {
    it(file, async () => {
      for (const payload of payloads()) {
        const res = await run(file, JSON.stringify(payload));
        assert.equal(res.status, 0, `${payload.hook_event_name} ${payload.tool_name}: ${res.stderr}`);
        assert.doesNotMatch(res.stdout + res.stderr, /fail-open|o hook falhou/, `${payload.hook_event_name} ${payload.tool_name}`);
      }
    });
  }
});

describe("#17625: caminho comum", () => {
  it("todo hook conferido usa o módulo do aviso (direto ou pelo despachante)", () => {
    for (const file of CHECKED) {
      const source = readFileSync(join(ROOT, ".claude/hooks", file), "utf8");
      assert.match(source, /from "\.\/lib\/hook-failure-warning\.mjs"/, file);
    }
  });

  it("a lista de exceções não cita hook que já não existe", () => {
    for (const file of Object.keys(EXCEPTIONS)) assert.ok(HOOKS.includes(file), file);
  });

  it("contextEvent leva o aviso também ao modelo", () => {
    const written: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      warnHookFailure("x", new Error("segredo"), { write: (s) => written.push(s), contextEvent: "PreToolUse" });
    } finally {
      process.stderr.write = original;
    }
    const out = JSON.parse(written[0]!);
    assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(out.hookSpecificOutput.additionalContext, out.systemMessage);
    assert.doesNotMatch(out.systemMessage, /segredo/);
  });

  it("saída fechada não lança", () => {
    const original = process.stderr.write;
    const fail = () => {
      throw new Error("EPIPE");
    };
    process.stderr.write = fail as typeof process.stderr.write;
    try {
      assert.doesNotThrow(() => warnHookFailure("x", new Error("y"), { write: fail }));
    } finally {
      process.stderr.write = original;
    }
  });

  it("require-writer-context-reads: o catch interno de handlePayload avisa", () => {
    const written: string[] = [];
    const stdout = process.stdout.write;
    const stderr = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    process.stdout.write = ((s: string) => (written.push(String(s)), true)) as typeof process.stdout.write;
    let result;
    try {
      const payload = {
        agent_type: "writer-destaque",
        agent_id: "a1",
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { file_path: "x.md" },
      };
      result = handlePayload(payload, { dir: null as unknown as string });
    } finally {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
    }
    assert.equal(result.action, "skip");
    assert.match(written.join(""), /require-writer-context-reads: o hook falhou/);
  });
});
