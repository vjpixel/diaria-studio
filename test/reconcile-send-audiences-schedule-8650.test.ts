import { test } from "node:test";
import assert from "node:assert/strict";
import { SCHEDULED_TASKS } from "../scripts/lib/scheduled-tasks-table.ts";

function minuteOfDay(name: string): number {
  const task = SCHEDULED_TASKS.find((t) => t.name === name);
  assert.ok(task, `task ${name} ausente`);
  assert.equal(task.schedule.kind, "daily");
  const s = task.schedule as { hour: number; minute: number };
  return s.hour * 60 + s.minute;
}

// #8650: medir antes da limpeza da Brevo acusa como sobreposição quem só
// confirmou no Kit depois da rodada anterior.
test("#8650 reconcile de audiências roda ≥30 min depois do apply diário da Brevo", () => {
  const gap = minuteOfDay("Diaria-Reconcile-Send-Audiences") - minuteOfDay("Diaria-Brevo-Diaria-Evaluate");
  assert.ok(gap >= 30, `folga de ${gap} min`);
});
