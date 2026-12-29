/**
 * test/claude-semanal-horario-17853.test.ts (#17853)
 *
 * O Claude em Dia sai domingo 18:00 BRT (antes 08:00), e a página web sai no
 * mesmo dia, depois do envio.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveClaudeSemanalConfig, resolveClaudeSemanalSendAt } from "../scripts/lib/claude-semanal.ts";
import { SCHEDULED_TASKS } from "../scripts/lib/scheduled-tasks.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RAW = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")).kit_claude_semanal;
const WEEK = "270103"; // domingo

function config(raw: typeof RAW) {
  const r = resolveClaudeSemanalConfig(raw);
  assert.ok(r.ok, r.ok ? "" : r.reason);
  return r.config;
}

describe("#17853 — Claude em Dia no domingo 18:00 BRT", () => {
  it("o sendAt do domingo é 21:00Z do mesmo dia, pela config e pelo default", () => {
    for (const raw of [RAW, { ...RAW, send_time_brt: undefined }]) {
      const c = config(raw);
      assert.equal(c.sendWeekday, 0);
      assert.deepEqual(resolveClaudeSemanalSendAt(WEEK, c.sendTimeBrt, new Date("2027-01-01T15:00:00.000Z")), {
        sendAt: "2027-01-03T21:00:00.000Z",
        late: false,
      });
    }
  });

  it("a task da página roda no mesmo dia, depois do envio", () => {
    const task = SCHEDULED_TASKS.find((t) => t.name === "Diaria-Claude-Semanal-Paginas");
    assert.ok(task, "Diaria-Claude-Semanal-Paginas sumiu da tabela");
    assert.notEqual(task.enabled, false);
    assert.deepEqual(task.steps.map((s) => [s.script, s.args]), [["scripts/sync-semanais-apoio.ts", ["--push"]]]);
    assert.equal(task.schedule.kind, "weekly");
    if (task.schedule.kind !== "weekly") return;
    assert.equal(task.schedule.dayOfWeek, "Sunday");
    const [h, m] = config(RAW).sendTimeBrt.split(":").map(Number);
    assert.ok(task.schedule.hour * 60 + task.schedule.minute > h * 60 + m);
  });
});
