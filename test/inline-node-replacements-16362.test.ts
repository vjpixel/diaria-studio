/**
 * #16362: scripts que substituem os `node -e` dos playbooks e a validação que
 * os agentes faziam com Bash.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateAgentOutput, countMissingScores } from "../scripts/validate-agent-output.ts";
import { dateCalc } from "../scripts/date-calc.ts";
import { getField, setField } from "../scripts/json-field.ts";
import { decodeBase64File } from "../scripts/file-util.ts";
import { missingBrevoMonthlyFields } from "../scripts/check-brevo-monthly-config.ts";
import { extractChosenSubject } from "../scripts/monthly-save-chosen-subject.ts";

describe("scripts que substituem node -e e a validação dos agentes (#16362)", () => {
  it("validate-agent-output reprova payload vazio ou sem os campos", () => {
    assert.deepEqual(validateAgentOutput("scored-chunk", { scored: [{ url: "u", score: 1 }] }), []);
    assert.equal(validateAgentOutput("scored-chunk", { scored: [] }).length, 1);
    assert.equal(validateAgentOutput("scored-chunk", { scored: [{ url: "u" }] }).length, 1);
    assert.deepEqual(validateAgentOutput("selection", { highlights: [{ article: {} }] }), []);
    assert.equal(validateAgentOutput("selection", { highlights: [{}] }).length, 1);
    assert.equal(validateAgentOutput("scored", { highlights: [] }).length, 2);
    assert.equal(validateAgentOutput("reviewer", {}).length, 2);
    assert.equal(validateAgentOutput("selection", []).length, 1);
    assert.equal(countMissingScores({ destaques: [{ score: 0 }, {}, { score: null }] }), 2);
  });

  it("date-calc faz as contas dos playbooks", () => {
    assert.equal(dateCalc(["--iso", "260423"]), "2026-04-23");
    assert.equal(dateCalc(["--base-date", "2026-03-01", "--minus-days", "1"]), "2026-02-28");
    const now = new Date("2026-05-05T23:00:00Z");
    assert.equal(dateCalc(["--today"], now), "2026-05-05");
    assert.equal(dateCalc(["--now"], now), "2026-05-05T23:00:00.000Z");
    assert.equal(dateCalc(["--launch-id", "brevo"], now), "brevo-2026-05-05T23:00:00.000Z");
    assert.throws(() => dateCalc(["--iso", "2604"]));
  });

  it("json-field lê, grava e recusa protótipo", () => {
    const data: Record<string, unknown> = { a: { b: 1 } };
    assert.equal(getField(data, "a.b"), 1);
    assert.equal(getField(data, "a.x.y"), undefined);
    assert.equal(getField(data, "toString"), undefined);
    setField(data, "c", "u");
    assert.equal(data.c, "u");
    assert.throws(() => setField(data, "__proto__.x", 1));
  });

  it("file-util decodifica base64 com quebras de linha", () => {
    const dir = mkdtempSync(join(tmpdir(), "file-util-16362-"));
    try {
      writeFileSync(join(dir, "in"), Buffer.from("título").toString("base64").replace(/(.{4})/g, "$1\n"));
      decodeBase64File(join(dir, "in"), join(dir, "out"));
      assert.equal(readFileSync(join(dir, "out"), "utf8"), "título");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checagem Brevo mensal e assunto escolhido", () => {
    assert.deepEqual(missingBrevoMonthlyFields({ brevo_monthly: { list_id: 1 } }), ["sender_email"]);
    assert.equal(extractChosenSubject("**ASSUNTO (1)**\n\n1. diar.ia.br | tema \n"), "diar.ia.br | tema");
    assert.equal(extractChosenSubject("sem assunto"), null);
  });
});
