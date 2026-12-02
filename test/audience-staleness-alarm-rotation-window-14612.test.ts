/**
 * Regressão #14612: entre a rotação do run-log (#14600) e o próximo append, o
 * `run-log.jsonl` ativo não existe — só `run-log-segments/`. O alarme só lia o
 * canônico (e com ele os segmentos) se o ativo aparecesse no `readdirSync`,
 * então nesse intervalo concluía "nenhuma ocorrência".
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { selectRunLogFiles } from "../scripts/lib/audience-profile-staleness-alarm.ts";
import { readRunLogEntries } from "../scripts/audience-profile-staleness-alarm.ts";

const WARNING_LINE = JSON.stringify({
  timestamp: "2026-11-30T19:36:52.367Z",
  edition: null,
  stage: 0,
  agent: "update-audience",
  level: "warn",
  message:
    "snapshot arquivado (2026-11-30.md) é idêntico ao mais recente já arquivado (2026-11-28.md) — possível regeneração que falhou silenciosamente numa rodada anterior (#4366)",
  details: { today_file: "2026-11-30.md", latest_file: "2026-11-28.md", issue: "#4366" },
});

describe("selectRunLogFiles com canonicalHasHistory (#14612)", () => {
  it("inclui o canônico ausente da listagem quando há histórico", () => {
    assert.deepEqual(selectRunLogFiles(["run-log-segments", "run-log-Neo.jsonl"], "run-log.jsonl", true), [
      "run-log.jsonl",
      "run-log-Neo.jsonl",
    ]);
  });

  it("sem histórico mantém o comportamento antigo", () => {
    assert.deepEqual(selectRunLogFiles(["run-log-segments", "run-log-Neo.jsonl"]), ["run-log-Neo.jsonl"]);
  });

  it("não duplica o canônico quando ele já está na listagem", () => {
    assert.deepEqual(selectRunLogFiles(["run-log.jsonl"], "run-log.jsonl", true), ["run-log.jsonl"]);
  });
});

describe("readRunLogEntries na janela pós-rotação (#14612)", () => {
  it("lê o evento que só existe num segmento, sem o ativo", () => {
    const dir = mkdtempSync(join(tmpdir(), "aud-alarm-14612-"));
    try {
      mkdirSync(join(dir, "run-log-segments"));
      writeFileSync(join(dir, "run-log-segments", "run-log.20261201T182600123Z-1.jsonl"), WARNING_LINE + "\n");
      const { entries, filesRead } = readRunLogEntries(join(dir, "run-log.jsonl"));
      assert.equal(filesRead, 1);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].details?.today_file, "2026-11-30.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
