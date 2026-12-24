/**
 * test/systemd-failed-units-extra-units-14475.test.ts (#14475)
 *
 * Regressão: `backup-fluxo-criativo.service` ficou `failed` no 300 por 15
 * noites (14/11 a 29/11/2026) sem alarme, porque o sweep só pedia
 * `diaria-*.service` ao `systemctl`. Trava que a chamada inclui as units
 * extras por nome e que a issue delas sai com a prioridade da lista.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { execFileSync } from "node:child_process";
import {
  SYSTEMD_ALARM_UNIT_PATTERNS,
  SYSTEMD_ALARM_EXTRA_UNITS,
  SYSTEMD_ALARM_DIARIA_PATTERN,
  alarmPriorityForUnit,
  extraAlarmUnit,
  buildSystemdFailedUnitsAlarmEmail,
  evaluateSystemdFailedUnits,
} from "../scripts/lib/systemd-failed-units-alarm.ts";
import { readFailedUnitNames, toAlarmFinding } from "../scripts/systemd-failed-units-alarm.ts";

function fakeExec(stdout: string, calls: string[][]): typeof execFileSync {
  return ((_cmd: string, args: readonly string[]) => {
    calls.push([...args]);
    return stdout;
  }) as unknown as typeof execFileSync;
}

describe("#14475 — units fora do prefixo diaria-", () => {
  it("o systemctl recebe o glob diaria-* E backup-fluxo-criativo.service", () => {
    const calls: string[][] = [];
    readFailedUnitNames(fakeExec("", calls));
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes(SYSTEMD_ALARM_DIARIA_PATTERN));
    assert.ok(calls[0].includes("backup-fluxo-criativo.service"), "a unit do backup tem de ser pedida ao systemctl");
    assert.ok(calls[0].includes("--state=failed"));
  });

  it("a saída real do 300 (29/11/2026) devolve as duas units", () => {
    const out =
      "backup-fluxo-criativo.service loaded failed failed Backup do Fluxo Criativo (Neo) para o Google Drive\n" +
      "diaria-nightly-chain.service  loaded failed failed diar.ia.br: cadeia noturna\n";
    assert.deepEqual(readFailedUnitNames(fakeExec(out, [])), [
      "backup-fluxo-criativo.service",
      "diaria-nightly-chain.service",
    ]);
  });

  it("as extras são nomes exatos ou glob estreito `{prefixo}-*`", () => {
    for (const u of SYSTEMD_ALARM_EXTRA_UNITS) {
      assert.match(u.unit, /^[A-Za-z0-9@._-]+(?:(?<=-)\*)?\.service$/, `${u.unit}: glob só depois de "{prefixo}-"`);
      assert.ok(SYSTEMD_ALARM_UNIT_PATTERNS.includes(u.unit));
    }
  });

  it("issue do backup sai P3 com o motivo; diaria-* segue P1 sem a nota", () => {
    assert.equal(alarmPriorityForUnit("backup-fluxo-criativo.service"), "P3");
    assert.equal(alarmPriorityForUnit("diaria-edicao-diaria.service"), "P1");
    assert.equal(extraAlarmUnit("diaria-edicao-diaria.service"), null);

    const backup = toAlarmFinding("backup-fluxo-criativo.service");
    assert.equal(backup.priority, "P3");
    assert.match(backup.body, /fora do prefixo `diaria-`/);
    assert.match(backup.body, /#14475/);

    const diaria = toAlarmFinding("diaria-edicao-diaria.service");
    assert.equal(diaria.priority, "P1");
    assert.doesNotMatch(diaria.body, /fora do prefixo/);
  });

  it("o e-mail não diz mais que só vigia diaria-*", () => {
    const { body } = buildSystemdFailedUnitsAlarmEmail(
      evaluateSystemdFailedUnits(["backup-fluxo-criativo.service"]),
      "",
    );
    assert.match(body, /backup-fluxo-criativo\.service/);
    assert.doesNotMatch(body, /com prefixo diaria-\*\.service/);
  });
});
