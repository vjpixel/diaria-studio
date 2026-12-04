/**
 * test/clarice-first-wave-subject-14732.test.ts (#14732)
 *
 * Bug: a 1ª onda de um ciclo novo do envio Clarice não resolvia o assunto.
 * `resolveSubjectForCycle` só lia os arquivos de campanhas do ciclo
 * (`sends/cells/campaigns-summary.json`, `segments/group-campaigns.json`), que
 * só existem depois da 1ª onda — então o ciclo ficava "assunto desconhecido",
 * `resolveLatestMonthlyCycle` não o considerava pronto e `clarice-envio-run`
 * pausava como "ciclo ainda não pronto" até alguém semear o summary à mão
 * (ciclo 2611-12, 03/12/2026).
 *
 * Fix: sem nenhuma campanha registrada no ciclo, o assunto vem de
 * `data/monthly/{ciclo}/_internal/02-chosen-subject.txt` (Etapa 2 do
 * `/diaria-mensal`). Com campanha registrada, nada muda — inclusive o
 * `undefined` do empate A/B/C (#4621).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveSubjectForCycle,
  resolveSubjectFromChosenSubject,
  resolveLatestMonthlyCycle,
} from "../scripts/lib/mensal/monthly-paths.ts";

const CYCLE = "2611-12";
const CHOSEN = "diar.ia.br | Anthropic vai à bolsa";

function withRoots(fn: (clariceBase: string, monthlyBase: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "clarice-first-wave-14732-"));
  const clariceBase = join(root, "clarice-subscribers");
  const monthlyBase = join(root, "monthly");
  mkdirSync(clariceBase, { recursive: true });
  mkdirSync(monthlyBase, { recursive: true });
  try {
    fn(clariceBase, monthlyBase);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeChosen(monthlyBase: string, cycle: string, text: string): void {
  const dir = join(monthlyBase, cycle, "_internal");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "02-chosen-subject.txt"), text, "utf8");
}

function writeSummary(clariceBase: string, cycle: string, entries: unknown[]): void {
  const dir = join(clariceBase, cycle, "sends", "cells");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "campaigns-summary.json"), JSON.stringify(entries), "utf8");
}

function writeGroup(clariceBase: string, cycle: string, entries: unknown[]): void {
  const dir = join(clariceBase, cycle, "segments");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "group-campaigns.json"), JSON.stringify(entries), "utf8");
}

test("#14732: ciclo novo sem nenhuma onda -> assunto vem do 02-chosen-subject.txt (cenário real 2611-12)", () => {
  withRoots((clariceBase, monthlyBase) => {
    writeChosen(monthlyBase, CYCLE, `${CHOSEN}\n`);
    assert.equal(resolveSubjectForCycle(CYCLE, clariceBase, { monthlyBaseDir: monthlyBase }), CHOSEN);
  });
});

test("#14732: o ciclo novo vira PRONTO em resolveLatestMonthlyCycle (antes caía em 'assunto desconhecido')", () => {
  withRoots((clariceBase, monthlyBase) => {
    writeChosen(monthlyBase, CYCLE, CHOSEN);
    const r = resolveLatestMonthlyCycle({
      listCandidateCycles: () => ["2610-11", CYCLE],
      hasPreviewWithUnsubscribe: () => true,
      hasEiaGabarito: () => true,
      resolveSubject: (c) => resolveSubjectForCycle(c, clariceBase, { monthlyBaseDir: monthlyBase }),
    });
    assert.equal(r.cycle, CYCLE, "o ciclo esperado pelo calendário precisa ser o escolhido, sem fallback pro anterior");
    assert.equal(r.subject, CHOSEN);
    assert.equal(r.fallback, false);
  });
});

test("#14732: arquivos de campanha presentes mas vazios ([]) contam como 'sem onda' -> fallback entra", () => {
  withRoots((clariceBase, monthlyBase) => {
    writeSummary(clariceBase, CYCLE, []);
    writeGroup(clariceBase, CYCLE, []);
    writeChosen(monthlyBase, CYCLE, CHOSEN);
    assert.equal(resolveSubjectForCycle(CYCLE, clariceBase, { monthlyBaseDir: monthlyBase }), CHOSEN);
  });
});

test("#14732: sem onda e sem 02-chosen-subject.txt (ou vazio) -> undefined, o abort de 'assunto desconhecido' continua", () => {
  withRoots((clariceBase, monthlyBase) => {
    assert.equal(resolveSubjectForCycle(CYCLE, clariceBase, { monthlyBaseDir: monthlyBase }), undefined);
    writeChosen(monthlyBase, CYCLE, "  \n");
    assert.equal(resolveSubjectFromChosenSubject(CYCLE, monthlyBase), undefined);
    assert.equal(resolveSubjectForCycle(CYCLE, clariceBase, { monthlyBaseDir: monthlyBase }), undefined);
  });
});

test("#14732: com campanha registrada, o assunto da campanha vence o 02-chosen-subject.txt", () => {
  withRoots((clariceBase, monthlyBase) => {
    writeSummary(clariceBase, CYCLE, [{ subject: "Assunto já enviado" }]);
    writeChosen(monthlyBase, CYCLE, CHOSEN);
    assert.equal(resolveSubjectForCycle(CYCLE, clariceBase, { monthlyBaseDir: monthlyBase }), "Assunto já enviado");
  });
});

test("#14732: empate A/B/C registrado NÃO é desempatado pelo 02-chosen-subject.txt (#4621 preservado)", () => {
  withRoots((clariceBase, monthlyBase) => {
    writeGroup(clariceBase, CYCLE, [{ subject: "A" }, { subject: "B" }, { subject: "C" }]);
    writeChosen(monthlyBase, CYCLE, CHOSEN);
    assert.equal(resolveSubjectForCycle(CYCLE, clariceBase, { monthlyBaseDir: monthlyBase }), undefined);
  });
});
