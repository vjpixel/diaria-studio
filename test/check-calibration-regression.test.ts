/**
 * test/check-calibration-regression.test.ts (#7978)
 *
 * Cobre scripts/check-calibration-regression.ts::evaluateCalibrationRegression
 * e loadCtrRows — a parte determinística, sem rodar a suíte de testes real
 * nem depender do data/link-ctr-table.csv real.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateCalibrationRegression, exitCodeFor, loadCtrRows, readerRegressionLabel, runFullTestSuite } from "../scripts/check-calibration-regression.ts";

describe("suíte que não rodou não vale como verde (#16527)", () => {
  const exit = (tests: ReturnType<typeof runFullTestSuite>, skipped = false) =>
    exitCodeFor(evaluateCalibrationRegression([], "2026-09-05", tests), skipped);

  it("spawna o próprio node (npx sem shell dá ENOENT no Windows)", () => {
    let call: unknown[] = [];
    runFullTestSuite("/qualquer", ((cmd: string, args: string[]) => {
      call = [cmd, args];
      return { status: 0 };
    }) as any);
    assert.deepEqual(call, [process.execPath, ["--import", "tsx", "scripts/run-tests.ts"]]);
  });

  it("erro de spawn ou morte por sinal: exit 3", () => {
    const enoent = (() => ({ status: null, error: new Error("ENOENT") })) as any;
    const killed = (() => ({ status: null, signal: "SIGKILL" })) as any;
    assert.equal(exit(runFullTestSuite("/qualquer", enoent)), 3);
    assert.equal(exit(runFullTestSuite("/qualquer", killed)), 3);
  });

  it("verde = 0, falha = 1, --skip-tests = 0", () => {
    assert.equal(exit({ ran: true, passed: true, summary: "" }), 0);
    assert.equal(exit({ ran: true, passed: false, summary: "" }), 1);
    assert.equal(exit({ ran: false, passed: null, summary: "" }, true), 0);
  });
});

describe("evaluateCalibrationRegression (#7978)", () => {
  it("testes falharam: resultado sinaliza regressão mesmo sem dado de CTR", () => {
    const result = evaluateCalibrationRegression([], "2026-09-05", { ran: true, passed: false, summary: "1 falha" });
    assert.equal(result.tests.passed, false);
    assert.equal(result.reader_signal, null);
  });

  it("testes verdes + CTR estável: sem regressão de leitor", () => {
    const rows = [
      { date: "2026-09-01", unique_opens: 100, unique_verified_clicks: 5 },
      { date: "2026-09-10", unique_opens: 100, unique_verified_clicks: 5 },
    ];
    const result = evaluateCalibrationRegression(rows, "2026-09-05", { ran: true, passed: true, summary: "ok" });
    assert.equal(result.reader_regression, false);
  });

  it("testes verdes + CTR caiu forte: regressão de leitor detectada", () => {
    const rows = [
      { date: "2026-09-01", unique_opens: 100, unique_verified_clicks: 20 },
      { date: "2026-09-10", unique_opens: 100, unique_verified_clicks: 2 },
    ];
    const result = evaluateCalibrationRegression(rows, "2026-09-05", { ran: true, passed: true, summary: "ok" });
    assert.equal(result.reader_regression, true);
  });

  it("nenhuma linha de CTR: reader_signal null, reader_regression NULL — 'não avaliado', nunca confundido com 'avaliado e sem regressão' (achado de review do #7978)", () => {
    const result = evaluateCalibrationRegression([], "2026-09-05", { ran: true, passed: true, summary: "ok" });
    assert.equal(result.reader_signal, null);
    assert.equal(result.reader_regression, null);
  });
});

describe("janela sem dado de CTR (#17954)", () => {
  const tests = { ran: true, passed: true, summary: "ok" };
  const row = (date: string) => ({ date, unique_opens: 100, unique_verified_clicks: 5 });
  const cases = [
    { nome: "dos dois lados", rows: [row("2026-01-01")], antes: 0, depois: 0 },
    { nome: "só antes", rows: [row("2026-09-10")], antes: 0, depois: 1 },
    { nome: "só depois", rows: [row("2026-09-01")], antes: 1, depois: 0 },
  ];

  for (const c of cases) {
    it(`tabela preenchida, sem linhas ${c.nome}: NÃO AVALIADA, exit 0`, () => {
      const result = evaluateCalibrationRegression(c.rows, "2026-09-05", tests);
      assert.equal(result.reader_signal?.before.row_count, c.antes);
      assert.equal(result.reader_signal?.after.row_count, c.depois);
      assert.equal(result.reader_regression, null);
      assert.match(readerRegressionLabel(result.reader_regression), /^NÃO AVALIADA/);
      assert.equal(exitCodeFor(result, false), 0);
    });
  }

  it("'não detectada' só para sinal avaliado", () => {
    assert.equal(readerRegressionLabel(false), "não detectada");
  });
});

describe("runFullTestSuite (#7978, spawnFn injetável)", () => {
  it("spawn falha completamente (r.error, ex: npx ausente): ran=false, passed=null, summary nomeia INFRA", () => {
    const mockSpawn = (() => ({ status: null, stdout: "", stderr: "", error: new Error("ENOENT: npx não encontrado") })) as any;
    const result = runFullTestSuite("/qualquer", mockSpawn);
    assert.equal(result.ran, false);
    assert.equal(result.passed, null);
    assert.match(result.summary, /INFRA/);
  });

  it("suíte roda e passa (exit 0): ran=true, passed=true", () => {
    const mockSpawn = (() => ({ status: 0, stdout: "", stderr: "" })) as any;
    const result = runFullTestSuite("/qualquer", mockSpawn);
    assert.equal(result.ran, true);
    assert.equal(result.passed, true);
  });

  it("suíte roda e falha (exit != 0): ran=true, passed=false, summary cita o exit code", () => {
    const mockSpawn = (() => ({ status: 1, stdout: "", stderr: "" })) as any;
    const result = runFullTestSuite("/qualquer", mockSpawn);
    assert.equal(result.ran, true);
    assert.equal(result.passed, false);
    assert.match(result.summary, /exit 1/);
  });
});

describe("loadCtrRows (#7978)", () => {
  it("parseia o CSV real e extrai date/opens/clicks", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctr-csv-"));
    try {
      const csvPath = join(dir, "link-ctr-table.csv");
      writeFileSync(
        csvPath,
        "date,post_title,section_title,anchor,base_url,domain,unique_opens,verified_clicks,unique_verified_clicks,ctr_pct,category,section,origin,enrichment_state\n" +
          "2026-09-01,Título,Seção,Leia,https://x.com,x.com,50,3,3,6.00,Outro,,BR,enriched_n\n",
        "utf8",
      );
      const rows = loadCtrRows(csvPath);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].date, "2026-09-01");
      assert.equal(rows[0].unique_opens, 50);
      assert.equal(rows[0].unique_verified_clicks, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("arquivo ausente: retorna array vazio, não lança (fail-soft)", () => {
    assert.deepEqual(loadCtrRows("/caminho/que/nao/existe.csv"), []);
  });
});
