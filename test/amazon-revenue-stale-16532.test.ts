/**
 * Aviso de receita manual da Amazon velha (#16532). Valores fictícios.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { amazonRevenueStaleWarning, loadAmazonRevenueConfig } from "../scripts/lib/amazon-revenue-config.ts";
import { computeLtvSection, formatCacReportMarkdown } from "../scripts/cac-report.ts";
import { buildCacReport, computeMonthBudgetUsage } from "../scripts/lib/cac.ts";

const NOW = new Date("2026-12-24T12:00:00Z");

function withRoot(config: unknown, fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "amazon-stale-"));
  try {
    mkdirSync(join(root, "data", "ltv"), { recursive: true });
    if (config !== null) writeFileSync(join(root, "data", "ltv", "amazon-revenue.json"), JSON.stringify(config));
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("amazonRevenueStaleWarning (#16532)", () => {
  it("45 dias passa, 46 avisa", () => {
    assert.equal(amazonRevenueStaleWarning("2026-11-09", NOW), null);
    assert.match(amazonRevenueStaleWarning("2026-11-08", NOW)!, /desatualizada: atualizadoEm 2026-11-08, há 46 dias/);
    assert.equal(amazonRevenueStaleWarning("2026-12-24T23:00:00Z", NOW), null);
  });

  it("o dia é o de America/Sao_Paulo: entre 21h e 00h BRT o limite não vira", () => {
    // 22h BRT de 24/12, já 25/12 em UTC.
    assert.equal(amazonRevenueStaleWarning("2026-11-09", new Date("2026-12-25T01:00:00Z")), null);
    assert.match(amazonRevenueStaleWarning("2026-11-09", new Date("2026-12-25T03:00:00Z"))!, /há 46 dias/);
  });

  it("data ausente, ilegível, inexistente ou no futuro avisa", () => {
    for (const bad of [undefined, null, "", "agosto", "2026-02-31", "2027-12-01"]) {
      assert.match(amazonRevenueStaleWarning(bad, NOW) ?? "", /ausente ou inválida/, String(bad));
    }
  });

  it("o loader mantém o valor e anexa o aviso; em dia não há campo", () => {
    withRoot({ valorMensalBrl: 7, atualizadoEm: "2026-01-02" }, (root) => {
      const r = loadAmazonRevenueConfig(root, NOW);
      assert.equal(r.valorMensalBrl, 7);
      assert.match(r.aviso!, /desatualizada/);
    });
    withRoot({ valorMensalBrl: 7, atualizadoEm: "2026-12-01" }, (root) => {
      assert.equal("aviso" in loadAmazonRevenueConfig(root, NOW), false);
    });
  });
});

describe("relatório de custo por canal avisa sobre a Amazon (#16532)", () => {
  const report = buildCacReport([], []);
  const budget = computeMonthBudgetUsage([], "2026-12", 1);
  const render = (root: string) => {
    const section = computeLtvSection(report, join(root, "backup"), "2026-12-24", root, () => NOW, {}, { openDb: () => null });
    return formatCacReportMarkdown(report, budget, {}, undefined, undefined, [], section);
  };

  it("data velha, data ausente e arquivo ausente saem no markdown", () => {
    withRoot({ valorMensalBrl: 7, atualizadoEm: "2026-01-02" }, (root) => assert.match(render(root), /⚠ Amazon: receita Amazon desatualizada/));
    withRoot({ valorMensalBrl: 7 }, (root) => assert.match(render(root), /⚠ Amazon: config malformada/));
    withRoot(null, (root) => assert.match(render(root), /⚠ Amazon: config ausente/));
    withRoot({ valorMensalBrl: 7, atualizadoEm: "2026-12-01" }, (root) => assert.doesNotMatch(render(root), /⚠ Amazon/));
  });
});
