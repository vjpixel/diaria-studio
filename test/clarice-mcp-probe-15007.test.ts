/**
 * #15007 — sonda de erro conhecido também no caminho MCP da Clarice
 * (`weekly-summaries-passes.ts clarice --suggestions`). O REST já mandava
 * `CLARICE_PROBE_TEXT` antes do lote (#14849); pelo MCP, o lote com 0
 * sugestões em tudo passava como "resumos sem erro". A Clarice nunca é
 * chamada aqui: as sugestões do MCP chegam prontas no JSON.
 */
import "./_helpers/clarice-probe-on.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CLARICE_MCP_PROBE_KEY, CLARICE_PROBE_TEXT, judgeMcpProbe } from "../scripts/lib/diaria/clarice-correct-engine.ts";
import { markHumanized, runClariceMcp, snapshotRaw } from "../scripts/weekly-summaries-passes.ts";
import type { WeeklySummariesFile } from "../scripts/lib/weekly-summaries.ts";

const URL_A = "https://example.com/a";
const URL_B = "https://example.com/b";
const SUGGESTION = [{ from: "excessão", to: "exceção" }];

function summaries(): WeeklySummariesFile {
  const d: WeeklySummariesFile = {
    carouselKey: "261207-clicked",
    items: [
      { url: URL_A, title: "Título A sobre um lançamento", summary: "Resumo curto do primeiro item da semana." },
      { url: URL_B, title: "Título B sobre uma regra", summary: "Resumo curto do segundo item da semana." },
    ],
  };
  snapshotRaw(d);
  markHumanized(d);
  return d;
}

describe("judgeMcpProbe (#15007)", () => {
  it("lista com sugestão → detected; vazia → empty; ausente ou fora do formato → missing", () => {
    assert.equal(judgeMcpProbe(SUGGESTION), "detected");
    assert.equal(judgeMcpProbe([]), "empty");
    assert.equal(judgeMcpProbe(undefined), "missing");
    assert.equal(judgeMcpProbe({ from: "a", to: "b" }), "missing");
  });
});

describe("runClariceMcp — sonda no lote do MCP (#15007)", () => {
  it("regressão: MCP zerando tudo (sonda incluída) → clarice falhou, nunca ok com 0 sugestões", () => {
    const d = summaries();
    const r = runClariceMcp(d, { [CLARICE_MCP_PROBE_KEY]: [], [URL_A]: [], [URL_B]: [] });
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.reason, /sonda/);
    assert.equal(d.passes?.clarice, "falhou");
    assert.equal(d.items[0].summary, d.items[0].summary_humanized, "texto humanizado mantido");
    assert.equal(d.items[0].summary_clarice, undefined);
  });

  it("sonda detecta → os resumos sem sugestão passam como ok via mcp", () => {
    const d = summaries();
    const r = runClariceMcp(d, { [CLARICE_MCP_PROBE_KEY]: SUGGESTION, [URL_A]: [], [URL_B]: [] });
    assert.equal(r.ok, true);
    assert.equal(d.passes?.clarice, "ok");
    assert.equal(d.passes?.clarice_via, "mcp");
  });

  it("sonda ausente com item a corrigir → lança (erro de uso), sem mexer no arquivo", () => {
    const d = summaries();
    assert.throws(() => runClariceMcp(d, { [URL_A]: [], [URL_B]: [] }), /__probe__/);
    assert.equal(d.passes?.clarice, undefined);
  });

  it("todos os itens já corrigidos numa rodada anterior → sonda não é exigida (#11110)", () => {
    const d = summaries();
    runClariceMcp(d, { [CLARICE_MCP_PROBE_KEY]: SUGGESTION, [URL_A]: [], [URL_B]: [] });
    const r = runClariceMcp(d, {});
    assert.equal(r.ok, true);
  });

  it("item sem entrada no JSON segue erro de uso, mesmo com a sonda ok", () => {
    const d = summaries();
    assert.throws(() => runClariceMcp(d, { [CLARICE_MCP_PROBE_KEY]: SUGGESTION, [URL_A]: [] }), /sem sugestões/);
  });
});

describe("CLI (#15007)", () => {
  const run = (args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "scripts/weekly-summaries-passes.ts", ...args], { encoding: "utf8" });

  it("probe-text imprime o texto exato da sonda", () => {
    const r = run(["probe-text"]);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), CLARICE_PROBE_TEXT);
  });

  it("clarice --suggestions sem a sonda → exit 2; com sonda vazia → registra falha (exit 0)", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-probe-15007-"));
    try {
      const path = join(dir, "06-summaries.json");
      const sugg = join(dir, "s.json");
      writeFileSync(path, JSON.stringify(summaries()), "utf8");
      writeFileSync(sugg, JSON.stringify({ [URL_A]: [], [URL_B]: [] }), "utf8");
      const noProbe = run(["clarice", "--path", path, "--suggestions", sugg]);
      assert.equal(noProbe.status, 2, noProbe.stderr);
      assert.match(noProbe.stderr, /__probe__/);
      assert.equal((JSON.parse(readFileSync(path, "utf8")) as WeeklySummariesFile).passes?.clarice, undefined, "nada gravado");

      writeFileSync(sugg, JSON.stringify({ [CLARICE_MCP_PROBE_KEY]: [], [URL_A]: [], [URL_B]: [] }), "utf8");
      const empty = run(["clarice", "--path", path, "--suggestions", sugg]);
      assert.equal(empty.status, 0, empty.stderr);
      assert.match(empty.stderr, /0 sugestões/);
      assert.equal((JSON.parse(readFileSync(path, "utf8")) as WeeklySummariesFile).passes?.clarice, "falhou");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
