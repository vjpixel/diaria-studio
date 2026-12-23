/**
 * test/count-subscriptions-cursos-exit-15222.test.ts (#15222)
 *
 * Lacunas deixadas pelo review da #15206 em `count-subscriptions-by-utm.ts`:
 *   1. o exit code pela conta dos cursos (`skipped` → 0, `error` → 1) não
 *      tinha teste; inverter os ramos passava;
 *   2-3. cabeçalho do script (exit 2, `tripleCounts` no JSON);
 *   4. aviso de `skipped` duplicado no modo texto (stdout + stderr);
 *   5. coluna "assinantes" na tabela dos cursos, que conta inscritos.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  cursosStderrNotice,
  exitCodeForCursos,
  formatCountsTable,
  formatKitCursosSection,
  type KitCursosResult,
} from "../scripts/count-subscriptions-by-utm.ts";

const OK: KitCursosResult = { status: "ok", forms: [] };
const SKIPPED: KitCursosResult = { status: "skipped", reason: "KIT_CURSOS_API_KEY não definida", forms: [] };
const ERROR: KitCursosResult = { status: "error", reason: "form 1 (Aula): HTTP 500", forms: [] };

describe("#15222 — exitCodeForCursos", () => {
  it("skipped sai 0, error sai 1, ok e --sem-cursos saem 0", () => {
    assert.equal(exitCodeForCursos(SKIPPED), 0);
    assert.equal(exitCodeForCursos(ERROR), 1);
    assert.equal(exitCodeForCursos(OK), 0);
    assert.equal(exitCodeForCursos(null), 0);
  });

  it("o CLI usa o helper (não reimplementa os ramos)", () => {
    const src = readFileSync(resolve(import.meta.dirname, "../scripts/count-subscriptions-by-utm.ts"), "utf8");
    const cli = src.slice(src.indexOf("if (isMainModule(import.meta.url))"));
    assert.match(cli, /exitCodeForCursos\(cursos\)/);
    assert.doesNotMatch(cli, /cursos\?\.status === "error"/);
  });
});

describe("#15222 — aviso dos cursos não duplica no modo texto", () => {
  it("modo texto: nenhuma linha de stderr (a seção já traz o motivo)", () => {
    assert.equal(cursosStderrNotice(SKIPPED, false), null);
    assert.equal(cursosStderrNotice(ERROR, false), null);
    assert.match(formatKitCursosSection(SKIPPED), /\[skipped\] KIT_CURSOS_API_KEY não definida/);
  });

  it("--json: skipped vira AVISO, error vira ERRO, ok e null não escrevem", () => {
    assert.match(cursosStderrNotice(SKIPPED, true) ?? "", /AVISO \(conta dos cursos\): KIT_CURSOS_API_KEY/);
    assert.match(cursosStderrNotice(ERROR, true) ?? "", /ERRO \(conta dos cursos\): form 1/);
    assert.equal(cursosStderrNotice(OK, true), null);
    assert.equal(cursosStderrNotice(null, true), null);
  });
});

describe("#15222 — rótulo da coluna", () => {
  it("tabela dos cursos diz 'inscritos'; a da diária segue 'assinantes'", () => {
    const section = formatKitCursosSection({
      status: "ok",
      forms: [
        {
          account: "kit-cursos",
          form_id: 1,
          label: "Aula",
          turma: null,
          porTurma: {},
          tripleCounts: { "instagram/nextags/aula": 2 },
          counts: {},
          campaignCounts: {},
          mediumCounts: {},
          total: 2,
          fetched_at: "x",
        },
      ],
    });
    assert.match(section, /source\/medium\/campaign\s+inscritos\s+%/);
    assert.doesNotMatch(section, /assinantes/);
    assert.match(formatCountsTable({ clarice: 1 }, 1), /utm_source\s+assinantes\s+%/);
  });

  it("tabela vazia usa o mesmo substantivo", () => {
    assert.equal(formatCountsTable({}, 0), "(nenhum assinante encontrado)");
    assert.equal(formatCountsTable({}, 0, "k", "inscritos"), "(nenhum inscrito encontrado)");
  });
});

describe("#15222 — cabeçalho do script", () => {
  const src = readFileSync(resolve(import.meta.dirname, "../scripts/count-subscriptions-by-utm.ts"), "utf8");
  const header = src.slice(0, src.indexOf("*/"));

  it("documenta tripleCounts no JSON dos cursos", () => {
    assert.match(header, /tripleCounts/);
  });

  it("não diz mais que config inválida sai 2 sem ressalva", () => {
    assert.doesNotMatch(header, /2=config inválida\./);
    assert.match(header, /config inválida em `kit_cursos`/);
  });
});
