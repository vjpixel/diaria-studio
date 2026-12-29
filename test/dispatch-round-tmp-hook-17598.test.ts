// #17598 — a fiação do hook de dispatch. A lógica e a detecção de rodada ativa
// estão em dispatch-round-tmp-17598.test.ts.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

// @ts-expect-error -- hook .mjs sem .d.mts.
import { decideDispatchRoundTmp } from "../.claude/hooks/block-dispatch-dictated-attribution.mjs";

const HOOK = join(process.cwd(), ".claude/hooks/block-dispatch-dictated-attribution.mjs");
const payload = (prompt: string, tool = "Agent") => ({ tool_name: tool, session_id: "sess-1", tool_input: { prompt } });

describe("hook de dispatch: pasta temporária da rodada (#17598)", () => {
  it("em rodada, ordem de clonar em /tmp é recusada, com a sessão do payload", () => {
    const seen: unknown[] = [];
    const v = decideDispatchRoundTmp(payload("Clone o repo em /tmp."), {
      isActiveRound: (id: unknown) => {
        seen.push(id);
        return true;
      },
    });
    assert.equal(v.block, true);
    assert.deepEqual(seen, ["sess-1"]);
  });

  it("fora de rodada nada muda, e outra ferramenta é ignorada", () => {
    assert.deepEqual(decideDispatchRoundTmp(payload("Clone o repo em /tmp."), { isActiveRound: () => false }), { block: false });
    assert.deepEqual(decideDispatchRoundTmp(payload("Clone o repo em /tmp.", "Bash"), { isActiveRound: () => true }), {
      block: false,
    });
  });

  it("processo real: sessão sem rodada não emite nada", () => {
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ ...payload("Revise."), session_id: "inexistente-17598" }),
      encoding: "utf8",
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), "");
  });
});
