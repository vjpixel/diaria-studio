/**
 * #14678: rclone < 1.76.0 tira o vencedor do conflito (Path2) das listagens do
 * bisync e o conflito se repete a cada rodada. O alarme diz isso no corpo.
 * Formato da 1ª linha de `rclone version`: `rclone v1.75.2` (conferido no `300`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { dataConflictFindings, rcloneVersionWarning } from "../scripts/lib/data-conflict-alarm.ts";
import { readRcloneVersion } from "../scripts/data-conflict-alarm.ts";

test("versão com o bug avisa; 1.76.0 em diante não", () => {
  assert.match(rcloneVersionWarning("rclone v1.75.2\n- os/version: ubuntu\n") ?? "", /1\.75\.2.*1\.76\.0/s);
  for (const ok of ["rclone v1.76.0\n", "rclone v1.76.1\n", "rclone v1.100.0\n", "rclone v2.0.0\n"]) {
    assert.equal(rcloneVersionWarning(ok), null, ok);
  }
});

test("versão ilegível não passa por suficiente", () => {
  for (const bad of [null, "", "bash: rclone: command not found"]) {
    assert.match(rcloneVersionWarning(bad) ?? "", /Não consegui ler/);
  }
  assert.equal(readRcloneVersion("/nao/existe/rclone"), null);
});

test("o aviso entra no corpo sem mudar título nem assinatura do achado", () => {
  const copies = ["sessions/a.json.conflict1"];
  const warning = rcloneVersionWarning("rclone v1.75.2");
  const [plain] = dataConflictFindings(copies, []);
  const [warned] = dataConflictFindings(copies, [], warning);
  assert.ok(warned.body.includes(warning!));
  assert.ok(!plain.body.includes("rclone"));
  assert.equal(warned.title, plain.title);
  assert.equal(warned.contentSignature, plain.contentSignature);
  assert.deepEqual(dataConflictFindings([], copies, warning), []);
});
