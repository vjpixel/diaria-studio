// #18037: o uso dos despachos do agy-agent.ts chega ao cost.json uma vez só, sem derrubar o despacho.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyTotalTokens, recordAgyAgentCost, type AgyDispatch } from "../scripts/lib/agy-agent-cost.ts";
import { AGENT_COST_CAPTURE_ENV, finishCostCapture, startCostCapture } from "../scripts/lib/agent-cost-capture.ts";
import { readCostArtifactFromDisk, writeCostArtifact } from "../scripts/lib/edition-cost.ts";
import { applyUpdate, makeInitialDoc, saveDoc } from "../scripts/update-stage-status.ts";

/** `usage` da saída real do `agy` 1.6.4 (29/12/2026), citada em `agy-stage-exec-17572.test.ts`. */
const REAL_USAGE = { input_tokens: 11556, output_tokens: 23, thinking_tokens: 21, cache_read_tokens: 0, total_tokens: 11579 };

function withEdition(run: (editionDir: string, dispatch: (over?: Partial<AgyDispatch>) => AgyDispatch) => void, running: number | null = 2): void {
  const root = mkdtempSync(join(tmpdir(), "agy-cost-"));
  const editionDir = join(root, "data", "editions", "2612", "261231");
  try {
    mkdirSync(join(editionDir, "_internal"), { recursive: true });
    let doc = makeInitialDoc("261231");
    if (running !== null) doc = applyUpdate(doc, { stage: running, status: "running" }, "2026-12-30T16:00:00.000Z");
    saveDoc(editionDir, doc);
    run(editionDir, (over) => ({
      agent: "writer-destaque",
      model: "gemini-4-neon-medium",
      usage: REAL_USAGE,
      durationMs: 1234,
      paths: [join(editionDir, "_internal", "agy-writer-destaque-1.txt")],
      ...over,
    }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("recordAgyAgentCost", () => {
  it("fora do runner grava no cost.json, na etapa em andamento", () => {
    withEdition((dir, dispatch) => {
      assert.equal(recordAgyAgentCost(dispatch(), {}), null);
      assert.equal(recordAgyAgentCost(dispatch({ agent: "social-curto" }), {}), null);
      const entries = readCostArtifactFromDisk(dir)!.entries;
      assert.deepEqual(entries.map((e) => [e.stage, e.agent_type, e.subagent_tokens, e.duration_ms, e.source]), [
        [2, "writer-destaque", 11579, 1234, "agy"],
        [2, "social-curto", 11579, 1234, "agy"],
      ]);
      assert.equal(existsSync(join(dir, "_internal", "cost.json.lock")), false);
    });
  });

  it("dentro do runner vai só para a captura, e a consolidação conta uma vez", () => {
    withEdition((dir, dispatch) => {
      const capture = startCostCapture(dir);
      // O que o modelo gravou à mão durante o spawn sai na consolidação.
      writeCostArtifact(dir, "261231", [{ stage: 2, agent_type: "writer-destaque", subagent_tokens: 1, tool_uses: 1, duration_ms: 1, recorded_at: "x" }]);
      assert.equal(recordAgyAgentCost(dispatch(), { [AGENT_COST_CAPTURE_ENV]: capture.file! }), null);
      assert.equal(readCostArtifactFromDisk(dir)!.entries.length, 1, "não grava direto");
      assert.equal(finishCostCapture(capture, dir, "261231", 2).recorded, 1);
      const entries = readCostArtifactFromDisk(dir)!.entries;
      assert.deepEqual(entries.map((e) => [e.subagent_tokens, e.source]), [[11579, "agy"]]);
    });
  });

  it("captura que sumiu cai no cost.json", () => {
    withEdition((dir, dispatch) => {
      assert.equal(recordAgyAgentCost(dispatch(), { [AGENT_COST_CAPTURE_ENV]: join(dir, "nao-existe", "c.jsonl") }), null);
      assert.equal(readCostArtifactFromDisk(dir)!.entries.length, 1);
    });
  });

  it("falha de gravação vira aviso, sem lançar e sem sobrescrever o ilegível", () => {
    withEdition((dir, dispatch) => {
      const path = join(dir, "_internal", "cost.json");
      writeFileSync(path, "{corrompido");
      assert.match(recordAgyAgentCost(dispatch(), {})!, /não registrado.*ilegível/);
      assert.equal(readFileSync(path, "utf8"), "{corrompido");
      rmSync(path);
      mkdirSync(path);
      assert.match(recordAgyAgentCost(dispatch(), {})!, /não registrado/);
    });
  });

  it("sem contagem de tokens ou sem etapa em andamento, não inventa", () => {
    withEdition((dir, dispatch) => {
      assert.match(recordAgyAgentCost(dispatch({ usage: {} }), {})!, /não devolveu contagem/);
      assert.equal(readCostArtifactFromDisk(dir), null);
    });
    withEdition((dir, dispatch) => {
      assert.match(recordAgyAgentCost(dispatch(), {})!, /nenhuma etapa em andamento/);
      assert.equal(readCostArtifactFromDisk(dir), null);
    }, null);
  });

  it("despacho fora de uma edição não grava nem avisa", () => {
    assert.equal(recordAgyAgentCost({ agent: "writer", model: "m", usage: { total_tokens: 1 }, durationMs: 1, paths: ["data/monthly/2612/x.md"] }, {}), null);
  });

  it("sem total, soma entrada e saída e bate com o total do agy", () => {
    const { total_tokens, ...parts } = REAL_USAGE;
    assert.equal(agyTotalTokens(parts), total_tokens);
    // Captura com cache lido (`antigravity-image-16011.test.ts`).
    assert.equal(agyTotalTokens({ input_tokens: 29286, output_tokens: 1762, thinking_tokens: 915, cache_read_tokens: 22514 }), 31048);
    assert.equal(agyTotalTokens({}), null);
  });
});
