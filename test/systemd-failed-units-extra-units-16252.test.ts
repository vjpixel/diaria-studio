/**
 * #16252 — a cobrança temporária do 300 (`cobranca-*.service`, script fora
 * do repo) parava sem aviso se o OAuth do Gmail ou o `gh` falhasse: o sweep só
 * cobre `diaria-*` e as extras por nome.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SYSTEMD_ALARM_UNIT_PATTERNS,
  alarmPriorityForUnit,
  extraAlarmUnit,
} from "../scripts/lib/systemd-failed-units-alarm.ts";

const PATTERN = "cobranca-*.service";

describe("sweep de units falhas — cobrança (#16252)", () => {
  it("o glob entra nos padrões consultados", () => {
    assert.ok(SYSTEMD_ALARM_UNIT_PATTERNS.includes(PATTERN));
  });

  it("#16565: qualquer nome de unit sob o prefixo abre issue P3 (renomear no 300 não perde o alarme)", () => {
    for (const unit of ["cobranca-fulana.service", "cobranca-recorrente.service"]) {
      assert.equal(extraAlarmUnit(unit)?.unit, PATTERN, unit);
      assert.equal(alarmPriorityForUnit(unit), "P3", unit);
    }
  });

  it("o glob não pega unit fora do prefixo nem de outro tipo", () => {
    for (const unit of ["cobranca.service", "outra-cobranca-x.service", "cobranca-x.timer", "diaria-cobranca.service"]) {
      assert.equal(extraAlarmUnit(unit), null, unit);
    }
  });
});
