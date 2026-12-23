/**
 * #16569: os 3 timers avulsos do 300 (01/01, 04/01 e 05/02/2027) entram no
 * sweep de units falhas. Temporário: sai junto com as units.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  alarmPriorityForUnit,
  extraAlarmUnit,
  SYSTEMD_ALARM_UNIT_PATTERNS,
} from "../scripts/lib/systemd-failed-units-alarm.ts";

describe("units avulsas vigiadas (#16569)", () => {
  for (const unit of [
    "leitura-anuncios-aula.service",
    "lembrete-entrevistas.service",
    "leitura-conteudo-autentico.service",
  ]) {
    it(unit, () => {
      assert.ok(SYSTEMD_ALARM_UNIT_PATTERNS.includes(unit));
      assert.match(extraAlarmUnit(unit)?.reason ?? "", /#16569/);
      assert.equal(alarmPriorityForUnit(unit), "P2");
    });
  }
});
