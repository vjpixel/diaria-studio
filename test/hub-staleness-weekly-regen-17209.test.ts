/**
 * #17209: o passo 6b-9 do Stage 6 alarmava na segunda a edição de sexta, que o
 * regen semanal seguinte inclui sozinho.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  lastWeeklyRegenDate,
  splitByWeeklyRegen,
  WEEKLY_REGEN_DEADLINE_UTC,
} from "../scripts/lib/hub-staleness-check.ts";
import { SCHEDULED_TASKS } from "../scripts/lib/scheduled-tasks.ts";
import { reportStaleHubs } from "../scripts/hub-staleness-check.ts";

// 18/12/2026 e 25/12/2026 são sextas.
const missed = (date: string, now: string) => splitByWeeklyRegen([{ date }], new Date(now)).missed.length === 1;

describe("splitByWeeklyRegen (#17209)", () => {
  it("edição de sexta não alarma até o prazo do regen seguinte", () => {
    for (const now of ["2026-12-21T20:00:00Z", "2026-12-24T23:00:00Z", "2026-12-25T06:59:00Z"]) {
      assert.equal(missed("2026-12-18", now), false, now);
    }
  });

  it("alarma quando o prazo do regen passou e a edição segue fora", () => {
    assert.equal(missed("2026-12-18", "2026-12-25T07:00:00Z"), true);
    assert.equal(missed("2026-12-18", "2026-12-29T12:00:00Z"), true);
    assert.equal(missed("2026-12-24", "2026-12-27T12:33:00Z"), true);
  });

  it("edição da própria sexta do regen ainda espera o seguinte", () => {
    assert.equal(missed("2026-12-25", "2026-12-27T12:33:00Z"), false);
  });

  it("lastWeeklyRegenDate atravessa a virada do ano", () => {
    assert.equal(lastWeeklyRegenDate(new Date("2027-01-01T06:00:00Z")), "2026-12-25");
    assert.equal(lastWeeklyRegenDate(new Date("2027-01-01T08:00:00Z")), "2027-01-01");
  });

  it("o prazo acompanha a task Diaria-Hub-Weekly-Regen (hora local BRT)", () => {
    const schedule = SCHEDULED_TASKS.find((t) => t.name === "Diaria-Hub-Weekly-Regen")?.schedule;
    assert.ok(schedule?.kind === "weekly");
    assert.equal(schedule.dayOfWeek, "Friday");
    assert.equal(WEEKLY_REGEN_DEADLINE_UTC.day, 5);
    assert.ok(schedule.hour + 3 < WEEKLY_REGEN_DEADLINE_UTC.hour, "prazo precisa vir depois do início da task");
  });

  it("o CLI aplica o corte ao conjunto que vira issue e e-mail", () => {
    const src = readFileSync(new URL("../scripts/hub-staleness-check.ts", import.meta.url), "utf8");
    assert.match(src, /const overdue = splitByWeeklyRegen\(filterOverdue\(aged, thresholdDays\), now\)\.missed;/);
  });
});

describe("stdout do CLI, que o passo 6b-9 cola sob o aviso (#17209)", () => {
  const entry = (date: string) => ({
    hubSlug: "anthropic-claude",
    date,
    editionSlug: `edicao-${date}`,
    matchedHeadlines: ["Anthropic"],
  });
  const run = (dates: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    reportStaleHubs(dates.map(entry), new Date("2026-12-21T20:00:00Z"), (t) => out.push(t), (t) => err.push(t));
    return { out: out.join("\n"), err: err.join("\n") };
  };

  it("só entradas aguardando o regen: stdout vazio", () => {
    const { out, err } = run(["2026-12-18"]);
    assert.equal(out, "");
    assert.match(err, /aguardando o próximo regen semanal: anthropic-claude:edicao-2026-12-18/);
  });

  it("nada defasado: stdout vazio", () => {
    assert.equal(run([]).out, "");
  });

  it("o que o regen já deveria ter incluído vai pro stdout, sem a pendente", () => {
    const { out } = run(["2026-12-17", "2026-12-18"]);
    assert.match(out, /edicao-2026-12-17/);
    assert.doesNotMatch(out, /edicao-2026-12-18/);
  });

  it("main() não escreve no stdout por fora do relatório", () => {
    const src = readFileSync(new URL("../scripts/hub-staleness-check.ts", import.meta.url), "utf8");
    assert.doesNotMatch(src.slice(src.indexOf("async function main(")), /console\.log|process\.stdout\.write/);
  });
});
