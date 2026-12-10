/**
 * test/systemd-failed-units-extra-units-15181.test.ts (#15181)
 *
 * Desde 01/12/2026 o `300` roda `fluxo-anuncios-email.service` (e-mail diário
 * dos anúncios ativos da Meta, vjpixel/fluxo-criativo#15) a partir deste repo.
 * Sem estar em `SYSTEMD_ALARM_EXTRA_UNITS`, a unit ficaria `failed` sem aviso
 * (token da Meta vencido, Hotmart fora, OAuth do Gmail revogado). Trava que o
 * sweep pede a unit ao `systemctl` pelo nome exato, que a saída `failed` dela
 * vira achado e que a issue sai com a prioridade e o motivo da lista.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { execFileSync } from "node:child_process";
import {
  SYSTEMD_ALARM_UNIT_PATTERNS,
  alarmPriorityForUnit,
  extraAlarmUnit,
  evaluateSystemdFailedUnits,
  isAlarmingVerdict,
} from "../scripts/lib/systemd-failed-units-alarm.ts";
import { readFailedUnitNames, toAlarmFinding } from "../scripts/systemd-failed-units-alarm.ts";

const UNIT = "fluxo-anuncios-email.service";

function fakeExec(stdout: string, calls: string[][]): typeof execFileSync {
  return ((_cmd: string, args: readonly string[]) => {
    calls.push([...args]);
    return stdout;
  }) as unknown as typeof execFileSync;
}

describe("#15181 — fluxo-anuncios-email.service no sweep de units falhas", () => {
  it("o systemctl recebe a unit pelo nome exato, junto com as demais", () => {
    const calls: string[][] = [];
    readFailedUnitNames(fakeExec("", calls));
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes(UNIT), "a unit do e-mail de anúncios tem de ser pedida ao systemctl");
    assert.ok(calls[0].includes("backup-fluxo-criativo.service"), "a extra do #14475 continua na chamada");
    assert.ok(calls[0].includes("--state=failed"));
    assert.ok(SYSTEMD_ALARM_UNIT_PATTERNS.includes(UNIT));
  });

  it("a unit em failed vira veredito de alarme", () => {
    const out = `${UNIT} loaded failed failed E-mail diario dos anuncios ativos da Meta\n`;
    const failed = readFailedUnitNames(fakeExec(out, []));
    assert.deepEqual(failed, [UNIT]);
    const evaluation = evaluateSystemdFailedUnits(failed ?? []);
    assert.ok(isAlarmingVerdict(evaluation.verdict));
    assert.deepEqual(evaluation.failedUnits, [UNIT]);
  });

  it("a issue sai P3, com o motivo da lista e a referência à #15181", () => {
    assert.ok(extraAlarmUnit(UNIT), "a unit tem de estar em SYSTEMD_ALARM_EXTRA_UNITS");
    assert.equal(alarmPriorityForUnit(UNIT), "P3");
    const finding = toAlarmFinding(UNIT);
    assert.equal(finding.priority, "P3");
    assert.equal(finding.fingerprint, UNIT);
    assert.match(finding.body, /fora do prefixo `diaria-`/);
    assert.match(finding.body, /anúncios ativos da Meta/);
    assert.match(finding.body, /#15181/);
  });
});

it("#15248: o corpo da issue cita só a issue da própria unit extra", () => {
  const body = toAlarmFinding("fluxo-anuncios-email.service").body;
  assert.match(body, /#15181/);
  assert.doesNotMatch(body, /#14475/);
});
