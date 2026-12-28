/**
 * #14447: dois defeitos de horário do alarme da conferência do LinkedIn semanal.
 * 1. O alarme rodava só segunda 14:00; com `fireAt` + 3h depois disso
 *    (publicação depois das ~10:40), a avaliação caía na segunda seguinte.
 * 2. `--mark-expected` recalculava o `fireAt` pelo config em vez de reusar o
 *    da definição do `--task-spec` que virou a task.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEDULED_TASKS } from "../scripts/lib/scheduled-tasks.ts";
import { buildPostPublishTaskSpec, brtFireAt, POSTPUBLISH_EXPECTED_REL } from "../scripts/lib/linkedin-weekly-postpublish.ts";
import {
  POSTPUBLISH_TASK_SPEC_REL,
  resolveMarkExpectedSpec,
  writeExpectedMarker,
  writeTaskSpec,
} from "../scripts/linkedin-weekly-postpublish-check.ts";
import { evaluate, run } from "../scripts/linkedin-weekly-postpublish-alarm.ts";

/** Horas BRT (0-23) em que o timer dispara num dia, a partir do registro. */
function runHoursBrt(): number[] {
  const t = SCHEDULED_TASKS.find((x) => x.name === "Diaria-LinkedIn-Weekly-Postpublish-Alarm");
  assert.ok(t, "task do alarme registrada");
  const s = t.schedule;
  if (s.kind === "interval") return Array.from({ length: 24 }, (_, h) => h).filter((h) => h % s.hours === 0);
  if (s.kind === "daily") return [s.hour];
  return []; // weekly/monthly: não roda todo dia, o cenário abaixo falha
}

test("#14447: publicação às 11:00 e às 12:30 é avaliada no mesmo dia, não na segunda seguinte", () => {
  const hours = runHoursBrt();
  for (const time of ["09:30", "11:00", "12:30", "18:00", "21:00"]) {
    const fireAt = brtFireAt("261130", time);
    const fire = Date.parse(fireAt);
    const expected = { cycle: "26w48", publishMonday: "261130", fireAt };
    // 1º disparo do timer em que o alarme de fato avalia (resultado ausente → alarma).
    let firstEval: number | null = null;
    for (let day = 0; day < 8 && firstEval === null; day++) {
      for (const h of hours) {
        // 2026-11-30 00:00 BRT = 03:00Z
        const at = Date.parse("2026-11-30T03:00:00Z") + (day * 24 + h) * 3600_000;
        if (at < fire) continue;
        if (evaluate(expected, [null, null], [], [], new Date(at)).length > 0) { firstEval = at; break; }
      }
    }
    assert.ok(firstEval !== null, `${time}: nenhuma avaliação em 8 dias`);
    const lagH = (firstEval - fire) / 3600_000;
    assert.ok(lagH <= 6, `${time}: avaliação ${lagH}h depois do fireAt (esperado <= 6h)`);
  }
});

test("#14447: ciclo já avisado não é reavaliado nem reenvia a cada disparo", async () => {
  const root = mkdtempSync(join(tmpdir(), "ln-14447-alarm-"));
  const internal = join(root, "data/weekly/26w48/_internal");
  mkdirSync(internal, { recursive: true });
  const fireAt = "2026-11-30T12:50:00Z";
  writeFileSync(join(internal, "ln-postpublish-expected.json"), JSON.stringify({ cycle: "26w48", publishMonday: "261130", fireAt }));
  let calls = 0;
  const send = async () => { calls++; return { ok: true }; };
  const logs: string[] = [];
  const orig = console.log;
  console.log = (m: string) => { logs.push(m); };
  try {
    const now = new Date("2026-11-30T17:00:00Z");
    assert.equal(await run(root, false, now, send), 0);
    assert.equal(calls, 1);
    const printed = logs.length;
    assert.equal(await run(root, false, new Date("2026-11-30T19:00:00Z"), send), 0);
    assert.equal(calls, 1);
    assert.equal(logs.length, printed, "ciclo avisado não reimprime o corpo");
  } finally {
    console.log = orig;
    rmSync(root, { recursive: true, force: true });
  }
});

const rebuildFrom = (publishTime: string) => () => buildPostPublishTaskSpec({ checkoutDir: "/repo", cycle: "26w48", publishMonday: "261130", publishTime });

test("#14447: --mark-expected sem --time reusa o fireAt da task criada com --time (não o do config)", () => {
  const saved = buildPostPublishTaskSpec({ checkoutDir: "/repo", cycle: "26w48", publishMonday: "261130", publishTime: "08:00" });
  const r = resolveMarkExpectedSpec({ saved, cycle: "26w48", publishMonday: "261130", time: undefined, rebuild: rebuildFrom("09:30") });
  assert.equal(r.source, "task-spec");
  assert.equal(r.spec.fireAt, "2026-11-30T08:20:00-03:00");
  // Mesmo --time da task: segue a salva.
  assert.equal(resolveMarkExpectedSpec({ saved, cycle: "26w48", publishMonday: "261130", time: "08:00", rebuild: rebuildFrom("08:00") }).source, "task-spec");
});

test("#14447: --time divergente da task salva é recusado", () => {
  const saved = buildPostPublishTaskSpec({ checkoutDir: "/repo", cycle: "26w48", publishMonday: "261130", publishTime: "08:00" });
  assert.throws(
    () => resolveMarkExpectedSpec({ saved, cycle: "26w48", publishMonday: "261130", time: "11:00", rebuild: rebuildFrom("11:00") }),
    /difere do horário da task/,
  );
});

test("#14447: sem definição salva válida (ausente, outro ciclo, fireAt inválido) recalcula", () => {
  const other = buildPostPublishTaskSpec({ checkoutDir: "/repo", cycle: "26w47", publishMonday: "261123", publishTime: "08:00" });
  for (const saved of [null, other, { ...other, cycle: "26w48", publishMonday: "261130", fireAt: "x" }, "lixo"]) {
    const r = resolveMarkExpectedSpec({ saved, cycle: "26w48", publishMonday: "261130", time: undefined, rebuild: rebuildFrom("09:30") });
    assert.equal(r.source, "recalculada");
    assert.equal(r.spec.fireAt, "2026-11-30T09:50:00-03:00");
  }
});

test("#14447: --task-spec guarda a definição e o marcador sai com o mesmo fireAt", () => {
  const dir = mkdtempSync(join(tmpdir(), "ln-14447-spec-"));
  try {
    const spec = buildPostPublishTaskSpec({ checkoutDir: "/repo", cycle: "26w48", publishMonday: "261130", publishTime: "12:30" });
    writeTaskSpec(dir, spec);
    assert.ok(existsSync(join(dir, POSTPUBLISH_TASK_SPEC_REL)));
    const saved = JSON.parse(readFileSync(join(dir, POSTPUBLISH_TASK_SPEC_REL), "utf8"));
    const { spec: chosen } = resolveMarkExpectedSpec({ saved, cycle: "26w48", publishMonday: "261130", time: undefined, rebuild: rebuildFrom("09:30") });
    writeExpectedMarker(dir, chosen, new Date("2026-11-29T18:00:00Z"));
    const marker = JSON.parse(readFileSync(join(dir, POSTPUBLISH_EXPECTED_REL), "utf8"));
    assert.equal(marker.fireAt, spec.fireAt);
    assert.equal(marker.fireAt, "2026-11-30T12:50:00-03:00");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
