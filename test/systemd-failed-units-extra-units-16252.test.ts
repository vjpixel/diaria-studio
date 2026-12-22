/**
 * #16252 — a cobrança temporária do 300 (`cobranca-bruna.service`, script fora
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

const UNIT = "cobranca-bruna.service";

describe("sweep de units falhas — cobranca-bruna (#16252)", () => {
  it("entra nos padrões consultados e abre issue P3", () => {
    assert.ok(extraAlarmUnit(UNIT), "a unit tem de estar em SYSTEMD_ALARM_EXTRA_UNITS");
    assert.ok(SYSTEMD_ALARM_UNIT_PATTERNS.includes(UNIT));
    assert.equal(alarmPriorityForUnit(UNIT), "P3");
  });
});
