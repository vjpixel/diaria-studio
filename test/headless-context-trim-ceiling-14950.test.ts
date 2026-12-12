/**
 * #14950 / #15362 — calibração do teto do 1º turno do overnight agendado.
 *
 * O teto era 170k, estimado. O #14950 baixou para 130k com 104.546 e 100.314
 * do `.nightly-chain.log`, mas essas linhas vinham da cauda de 1 MiB do stdout
 * e não mediam o 1º turno (#15362). Medido na cabeça do stream persistido, o
 * 1º turno real foi 166.392 (10/12/2026) e 166.863 (12/12/2026). Trava:
 * (1) as medições reais ficam dentro do teto, com folga; (2) a regressão do
 * corte de conectores (+~42k, docs/headless-context-trim.md) passa do teto.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  OVERNIGHT_FIRST_TURN_CEILING,
  evaluateFirstTurnContext,
  firstTurnAlarmFindings,
  type FirstTurnContext,
} from "../scripts/lib/headless-context-trim.ts";

/** 1º turno real, cabeça de `.nightly-chain-last-overnight.json(.prev)` no 300 (#15362). */
const MEASURED = [166_392, 166_863];
/** Custo do corte de conectores/plugins medido no #14930 (114.182 - 71.795). */
const CONNECTOR_CUT_SAVINGS = 114_182 - 71_795;

function ctx(tokens: number): FirstTurnContext {
  return { tokens, mcpServers: [], plugins: [], toolCount: null, initSeen: true };
}

describe("#15362 calibração de OVERNIGHT_FIRST_TURN_CEILING", () => {
  it("é 195k", () => {
    assert.equal(OVERNIGHT_FIRST_TURN_CEILING, 195_000);
  });

  it("as medições reais ficam dentro do teto com folga de pelo menos 15%", () => {
    for (const m of MEASURED) {
      assert.equal(evaluateFirstTurnContext(ctx(m), OVERNIGHT_FIRST_TURN_CEILING, "overnight").ok, true, `medição ${m}`);
      assert.ok(m * 1.15 <= OVERNIGHT_FIRST_TURN_CEILING, `folga < 15% sobre ${m}`);
    }
  });

  it("a regressão do corte de conectores (medição real + ~42k) passa do teto e abre a issue `teto`", () => {
    for (const m of MEASURED) {
      const regressed = m + CONNECTOR_CUT_SAVINGS;
      const v = evaluateFirstTurnContext(ctx(regressed), OVERNIGHT_FIRST_TURN_CEILING, "overnight");
      assert.equal(v.ok, false);
      assert.match(v.line, /acima do teto/);
      const findings = firstTurnAlarmFindings(ctx(regressed), { ceiling: OVERNIGHT_FIRST_TURN_CEILING, sessionFailed: false });
      assert.ok(findings.some((f) => f.fingerprint === "teto"), JSON.stringify(findings.map((f) => f.fingerprint)));
    }
  });

  it("a linha do log cita o teto calibrado", () => {
    const v = evaluateFirstTurnContext(ctx(MEASURED[0]), OVERNIGHT_FIRST_TURN_CEILING, "overnight");
    assert.match(v.line, /\(teto 195000\)/);
  });
});
