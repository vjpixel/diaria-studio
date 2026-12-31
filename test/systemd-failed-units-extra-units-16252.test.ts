/**
 * #16252 — a cobrança temporária do 300 foi desligada (31/12/2026): as units e o
 * script saíram de lá, então a entrada `cobranca-*.service` sai do sweep. O
 * casamento por glob continua valendo para quem precisar dele.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SYSTEMD_ALARM_UNIT_PATTERNS,
  alarmPriorityForUnit,
  extraAlarmUnit,
  type SystemdAlarmExtraUnit,
} from "../scripts/lib/systemd-failed-units-alarm.ts";

describe("sweep de units falhas — cobrança desligada (#16252)", () => {
  it("a cobrança não é mais consultada nem tem entrada", () => {
    assert.ok(!SYSTEMD_ALARM_UNIT_PATTERNS.some((p) => p.startsWith("cobranca")));
    assert.equal(extraAlarmUnit("cobranca-fulana.service"), null);
  });

  it("#16565: glob `{prefixo}-*` cobre qualquer nome sob o prefixo, e só ele", () => {
    const extras: SystemdAlarmExtraUnit[] = [{ unit: "exemplo-*.service", priority: "P3", reason: "teste" }];
    for (const unit of ["exemplo-a.service", "exemplo-recorrente.service"]) {
      assert.equal(extraAlarmUnit(unit, extras), extras[0], unit);
      assert.equal(alarmPriorityForUnit(unit, extras), "P3", unit);
    }
    for (const unit of ["exemplo.service", "outra-exemplo-x.service", "exemplo-x.timer"]) {
      assert.equal(extraAlarmUnit(unit, extras), null, unit);
    }
  });
});
