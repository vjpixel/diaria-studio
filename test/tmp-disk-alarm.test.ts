/**
 * test/tmp-disk-alarm.test.ts (#8828)
 *
 * Cobre o miolo puro (`scripts/lib/tmp-disk-alarm.ts`) — nenhum I/O de
 * disco real (`statfsSync` fica no wrapper `scripts/tmp-disk-alarm.ts`,
 * não testado aqui por chamar o filesystem real da máquina).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TMP_DISK_ALARM_THRESHOLD_PCT,
  evaluateTmpDiskAlarm,
  blocksToGiB,
  TMP_DISK_ALARM_FINDING_KEY,
  selectTmpOccupants,
  formatTmpOccupants,
} from "../scripts/lib/tmp-disk-alarm.ts";
import { collectTmpOccupants } from "../scripts/tmp-disk-alarm.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

describe("DEFAULT_TMP_DISK_ALARM_THRESHOLD_PCT (#8828)", () => {
  it("fica abaixo dos ~80% em que a cota por usuário estoura (#17448)", () => {
    assert.equal(DEFAULT_TMP_DISK_ALARM_THRESHOLD_PCT, 0.65);
  });
});

describe("evaluateTmpDiskAlarm", () => {
  it("43% de ocupação (medido em 28/12/2026) → NÃO triggered", () => {
    const ev = evaluateTmpDiskAlarm({ totalBlocks: 1000, availableBlocks: 570 });
    assert.equal(ev.occupancyPct, 0.43);
    assert.equal(ev.triggered, false);
  });

  it("exatamente 65% → triggered (inclusivo)", () => {
    const ev = evaluateTmpDiskAlarm({ totalBlocks: 1000, availableBlocks: 350 });
    assert.equal(ev.occupancyPct, 0.65);
    assert.equal(ev.triggered, true);
  });

  it("64.9% → NÃO triggered", () => {
    const ev = evaluateTmpDiskAlarm({ totalBlocks: 1000, availableBlocks: 351 });
    assert.equal(ev.triggered, false);
  });

  it("100% ocupado (availableBlocks=0, o cenário do EDQUOT de 25/09/2026) → triggered", () => {
    const ev = evaluateTmpDiskAlarm({ totalBlocks: 1000, availableBlocks: 0 });
    assert.equal(ev.occupancyPct, 1);
    assert.equal(ev.triggered, true);
  });

  it("totalBlocks <= 0 (leitura inválida) → occupancyPct=0, nunca triggered (nunca NaN)", () => {
    const ev = evaluateTmpDiskAlarm({ totalBlocks: 0, availableBlocks: 0 });
    assert.equal(ev.occupancyPct, 0);
    assert.equal(ev.triggered, false);
    assert.equal(Number.isNaN(ev.occupancyPct), false);
  });

  it("threshold custom é respeitado", () => {
    const ev = evaluateTmpDiskAlarm({ totalBlocks: 1000, availableBlocks: 400 }, 0.5);
    assert.equal(ev.occupancyPct, 0.6);
    assert.equal(ev.triggered, true);
  });

  it("usedBlocks nunca negativo mesmo se availableBlocks > totalBlocks (dado inconsistente)", () => {
    const ev = evaluateTmpDiskAlarm({ totalBlocks: 1000, availableBlocks: 1500 });
    assert.equal(ev.usedBlocks, 0);
  });
});

describe("blocksToGiB", () => {
  it("converte blocos + tamanho de bloco pra GiB", () => {
    // 15 GiB de tmpfs em blocos de 4096 bytes.
    const totalBytes = 15 * 1024 * 1024 * 1024;
    const blockSize = 4096;
    const blocks = totalBytes / blockSize;
    assert.ok(Math.abs(blocksToGiB(blocks, blockSize) - 15) < 0.001);
  });
});

describe("TMP_DISK_ALARM_FINDING_KEY", () => {
  it("é uma chave estável não-vazia", () => {
    assert.equal(TMP_DISK_ALARM_FINDING_KEY, "tmp-disk-alarm");
  });
});

describe("maiores ocupantes (#17448)", () => {
  const GiB = 1024 ** 3;

  it("ordena por tamanho; pasta grande com .git entra mesmo fora do topo", () => {
    const big = Array.from({ length: 8 }, (_, i) => ({ path: `/tmp/p${i}`, bytes: (10 - i) * GiB, hasGit: false }));
    const all = [
      { path: "/tmp/pequena-com-git", bytes: 1024, hasGit: true },
      { path: "/tmp/sessao-com-git", bytes: GiB, hasGit: true },
      { path: "/tmp/sem-git", bytes: GiB, hasGit: false },
      ...big,
    ];
    assert.deepEqual(
      selectTmpOccupants(all).map((o) => o.path),
      [...big.map((o) => o.path), "/tmp/sessao-com-git"],
    );
  });

  it("marca .git e mascara nome com @", () => {
    const lines = formatTmpOccupants([
      { path: "/tmp/claude-1000/s/123", bytes: 5.5 * GiB, hasGit: true },
      { path: "/tmp/fulano@example.com", bytes: GiB, hasGit: false },
    ]);
    assert.equal(lines[0], "- 5.50 GiB /tmp/claude-1000/s/123 (tem .git: a limpeza diária pode preservar, inteira ou em parte)");
    assert.equal(lines[1], "- 1.00 GiB /tmp/[nome com @]");
  });

  it("abre claude-{uid} até a pasta de sessão e acha o .git dentro dela", () => {
    const root = mkdtempSync(join(tmpdir(), "ocupantes-17448-"));
    try {
      mkdirSync(join(root, "claude-1000", "s", "123", "repo", ".git"), { recursive: true });
      mkdirSync(join(root, "claude-1000", "-home-x", "uuid-1"), { recursive: true });
      mkdirSync(join(root, "claude-1000", "bundled-skills"), { recursive: true });
      mkdirSync(join(root, "outra"), { recursive: true });
      writeFileSync(join(root, "solto"), "x");
      const found = collectTmpOccupants(root);
      assert.deepEqual(
        found.map((o) => [relative(root, o.path).replaceAll("\\", "/"), o.hasGit]).sort(),
        [
          ["claude-1000/-home-x/uuid-1", false],
          ["claude-1000/bundled-skills", false],
          ["claude-1000/s/123", true],
          ["outra", false],
          ["solto", false],
        ],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
