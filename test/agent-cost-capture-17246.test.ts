import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runEditionStages } from "../scripts/lib/edition-stage-runner.ts";
import { AGENT_COST_CAPTURE_ENV, finishCostCapture, startCostCapture } from "../scripts/lib/agent-cost-capture.ts";
import { parseUsageBlock, readCostArtifactFromDisk, writeCostArtifact } from "../scripts/lib/edition-cost.ts";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
const HOOK = join(ROOT, "scripts", "agent-cost-hook.mjs");

// Só campos documentados de `Agent` em primeiro plano: https://code.claude.com/docs/en/hooks
// (seção "Agent", tabelas de tool_input e tool_response). O tipo do agente vem de
// `tool_input.subagent_type`; a tool_response documentada não o repete (#17265).
const hookInput = (subagentType?: string) => ({
  hook_event_name: "PostToolUse",
  tool_name: "Agent",
  tool_input: {
    ...(subagentType ? { subagent_type: subagentType } : {}),
    description: "tarefa",
    prompt: "texto que não pode ser gravado",
  },
  tool_response: {
    status: "completed",
    agentId: "a4d2c8f1e0b3a297",
    content: [{ type: "text", text: "resposta que não pode ser gravada" }],
    resolvedModel: "claude-sonnet-5-6",
    totalTokens: 12450,
    totalDurationMs: 48211,
    totalToolUseCount: 7,
  },
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cost-17246-"));
  mkdirSync(join(dir, "edition", "_internal"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fireHook(file: string, input: unknown): string {
  return execFileSync(process.execPath, [HOOK], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: { ...process.env, [AGENT_COST_CAPTURE_ENV]: file },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** Roda o laço com um `claude` falso que dispara o hook ligado no `--settings`. */
function run(opts: { agents: string[]; during?: () => void; sentinel?: boolean; plan?: number; fail?: boolean }) {
  const progress: string[] = [];
  const editionDir = join(dir, "edition");
  let spawned = false;
  const result = runEditionStages({
    aammdd: "261228",
    editionDir,
    repoRootAbs: dir,
    resolveClaudeBin: () => "claude-fake",
    env: {},
    syncedPlugins: [],
    plan: [{ stage: opts.plan ?? 2, skill: "diaria-2-escrita" }],
    assertSentinelFn: (() => ({ ok: opts.sentinel ?? spawned })) as never,
    onProgress: (m) => progress.push(m),
    execFn: ((_bin: string, args: string[], o: { env: Record<string, string> }) => {
      spawned = true;
      const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
      assert.equal(settings.hooks.PostToolUse[0].matcher, "Agent|Task");
      for (const a of opts.agents) fireHook(o.env[AGENT_COST_CAPTURE_ENV], hookInput(a));
      opts.during?.();
      if (opts.fail) throw Object.assign(new Error("boom"), { status: 1 });
      return "{}";
    }) as never,
  });
  return { result, progress, editionDir };
}

const manual = (agentType: string, stage = 2) => ({
  stage,
  agent_type: agentType,
  subagent_tokens: 1,
  tool_uses: 1,
  duration_ms: 1,
  recorded_at: "2026-12-27T00:00:00.000Z",
});

describe("#17246 — custo por agente sem depender do modelo", () => {
  it("o runner grava cost.json a partir do hook, sem record-agent-costs", () => {
    const { result, editionDir } = run({ agents: ["writer-destaque", "social-writer"] });
    assert.equal(result.exitCode, 0);
    const a = readCostArtifactFromDisk(editionDir)!;
    assert.deepEqual(
      a.entries.map((e) => [e.stage, e.agent_type, e.subagent_tokens, e.tool_uses, e.duration_ms, e.source]),
      [
        [2, "writer-destaque", 12450, 7, 48211, "hook"],
        [2, "social-writer", 12450, 7, 48211, "hook"],
      ],
    );
    assert.doesNotMatch(readFileSync(join(editionDir, "_internal", "cost.json"), "utf8"), /não pode ser gravad/);
  });

  it("não conta duas vezes o que o modelo gravou durante o spawn; preserva o anterior", () => {
    const editionDir = join(dir, "edition");
    writeCostArtifact(editionDir, "261228", [manual("writer-destaque", 1)]);
    run({
      agents: ["writer-destaque"],
      during: () => void writeCostArtifact(editionDir, "261228", [manual("writer-destaque"), manual("title-picker")]),
    });
    assert.deepEqual(
      readCostArtifactFromDisk(editionDir)!.entries.map((e) => [e.stage, e.agent_type, e.source ?? "modelo"]),
      [
        [1, "writer-destaque", "modelo"],
        [2, "title-picker", "modelo"],
        [2, "writer-destaque", "hook"],
      ],
    );
  });

  it("stage que falha também registra o gasto", () => {
    const { result, editionDir } = run({ agents: ["writer-destaque"], fail: true });
    assert.equal(result.exitCode, 1);
    assert.equal(readCostArtifactFromDisk(editionDir)!.entries.length, 1);
  });

  it("edição sem cost.json vira aviso no run-log, sem mudar o exit code", () => {
    const { result, progress } = run({ agents: [] });
    assert.equal(result.exitCode, 0);
    assert.ok(progress.some((m) => m.includes("sem _internal/cost.json")));
    assert.match(readFileSync(join(dir, "data", "run-log.jsonl"), "utf8"), /sem _internal\/cost\.json/);
  });

  it("cost.json ilegível não é sobrescrito e não derruba a etapa", () => {
    const path = join(dir, "edition", "_internal", "cost.json");
    writeFileSync(path, "{ quebrado");
    const { result } = run({ agents: ["writer-destaque"] });
    assert.equal(result.exitCode, 0);
    assert.equal(readFileSync(path, "utf8"), "{ quebrado");
  });

  it("cost.json ilegível só no início do spawn não descarta entradas anteriores", () => {
    const editionDir = join(dir, "edition");
    const path = join(editionDir, "_internal", "cost.json");
    writeFileSync(path, "{");
    const capture = startCostCapture(editionDir);
    writeCostArtifact(editionDir, "261228", [
      { stage: 1, agent_type: "scorer-chunk", subagent_tokens: 1, tool_uses: 1, duration_ms: 1, recorded_at: "2026-12-27T00:00:00.000Z" },
    ]);
    fireHook(capture.file!, hookInput("scorer-chunk"));
    finishCostCapture(capture, editionDir, "261228", 1);
    assert.equal(readCostArtifactFromDisk(editionDir)?.entries.length, 2);
  });

  const hookAgentType = (input: unknown) => {
    const file = join(dir, "tipo.jsonl");
    fireHook(file, input);
    return JSON.parse(readFileSync(file, "utf8")).agent_type;
  };

  it("#17265: o tipo do agente sai de tool_input.subagent_type", () => {
    assert.equal(hookAgentType(hookInput("writer-destaque")), "writer-destaque");
  });

  it("#17265: sem subagent_type vira general-purpose", () => {
    assert.equal(hookAgentType(hookInput()), "general-purpose");
  });

  it("#17265: agentType (não documentado), se vier, tem precedência", () => {
    const input = hookInput("writer-destaque");
    const comAgentType = { ...input, tool_response: { ...input.tool_response, agentType: "social-writer" } };
    assert.equal(hookAgentType(comAgentType), "social-writer");
  });

  it("o hook não escreve em stdout nem falha com entrada inválida", () => {
    const file = join(dir, "c.jsonl");
    assert.equal(fireHook(file, "não é json"), "");
    assert.equal(fireHook(file, { tool_name: "Bash" }), "");
    assert.equal(existsSync(file), false);
  });

  it("parseUsageBlock aceita o bloco chave-valor que o CLI devolve hoje", () => {
    // Transcript real do Claude Code 2.1.354 (27/12/2026), só os números.
    assert.deepEqual(parseUsageBlock("<usage>subagent_tokens: 155424\ntool_uses: 11\nduration_ms: 95053</usage>"), {
      subagent_tokens: 155424,
      tool_uses: 11,
      duration_ms: 95053,
    });
  });
});
