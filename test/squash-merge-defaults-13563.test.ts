/**
 * #13563 — caminho do trem: o corpo do squash de uma PR de N commits leva um
 * trailer só. Os testes do one-shot que ajustou os 7 repos saíram com o script
 * na #16520.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildSoloSquashBody } from "../scripts/lib/merge-train.ts";

describe("caminho do trem segue com 1 trailer por PR de N commits (#13563)", () => {
  it("3 commits com o mesmo Co-Authored-By viram uma linha só", () => {
    const trailer = "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>";
    const commits = [
      { messageHeadline: "fix: a", messageBody: `Corpo.\n\n${trailer}` },
      { messageHeadline: "fix do review", messageBody: trailer },
      { messageHeadline: "fix do review 2", messageBody: trailer.replace("Co-Authored-By", "Co-authored-by") },
    ];
    const out = buildSoloSquashBody("Closes #13563", commits);
    assert.equal(out.match(/co-authored-by:/gi)?.length, 1);
    assert.ok(!out.includes("fix do review"));
  });
});
