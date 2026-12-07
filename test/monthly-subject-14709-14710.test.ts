/**
 * #14709 — o assunto da mensal não leva mais mês e ano
 * (`diar.ia.br | Novembro 2026 — Anthropic vai à bolsa` virou
 * `diar.ia.br | Anthropic vai à bolsa`).
 * #14710 — sem teste de assunto: o writer-monthly gera 1 assunto, não 3.
 *
 * O guard é `checkSubjectLine` (`scripts/lint-monthly-draft.ts`), que o lint da
 * Etapa 2 roda como falha crítica. Os testes de prompt/template travam a fonte
 * do formato antigo, que reaparecia em todo ciclo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkSubjectLine, MONTHLY_SUBJECT_MAX_CHARS } from "../scripts/lint-monthly-draft.ts";
import { findSubjectMonthYear } from "../scripts/lib/mensal/monthly-subject.ts";

const ROOT = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const draftWith = (assunto: string[]) =>
  ["**ASSUNTO**", "", ...assunto, "", "**PREVIEW**", "", "Prévia do mês.", "", "**INTRO**", "", "Intro."].join("\n");

describe("checkSubjectLine (#14709, #14710)", () => {
  it("1 assunto sem mês nem ano passa", () => {
    const r = checkSubjectLine(draftWith(["diar.ia.br | Anthropic vai à bolsa"]));
    assert.equal(r.ok, true, r.problems.join("; "));
    assert.deepEqual(r.subjects, ["diar.ia.br | Anthropic vai à bolsa"]);
  });

  it("formato antigo com mês e ano falha (o caso real da 2611-12)", () => {
    const r = checkSubjectLine(draftWith(["diar.ia.br | Novembro 2026 — Anthropic vai à bolsa"]));
    assert.equal(r.ok, false);
    assert.match(r.problems.join("\n"), /mês e ano \("Novembro 2026"\)/);
  });

  for (const variante of ["novembro de 2026", "Março 2027", "marco/2026", "DEZEMBRO 2026", "Nov 2026", "nov/26", "nov. de 2026", "FEV/27"]) {
    it(`mês + ano em outra grafia falha: ${variante}`, () => {
      const r = checkSubjectLine(draftWith([`diar.ia.br | O que mudou em ${variante}`]));
      assert.equal(r.ok, false, `não acusou ${variante}`);
    });
  }

  for (const contagem of ["Dez 10 ferramentas que mudaram o ano", "Out 30 ideias", "Set 12 lançamentos", "IA de março 15 casos"]) {
    it(`mês seguido de número com espaço puro não é ano de 2 dígitos (#14780): ${contagem}`, () => {
      assert.equal(findSubjectMonthYear(`diar.ia.br | ${contagem}`), null);
      const r = checkSubjectLine(draftWith([`diar.ia.br | ${contagem}`]));
      assert.equal(r.problems.some((p) => /mês e ano/.test(p)), false, r.problems.join("; "));
    });
  }

  it("ano de 2 dígitos com separador explícito ainda falha (#14780): nov de 26", () => {
    assert.equal(findSubjectMonthYear("diar.ia.br | O que mudou em nov de 26"), "nov de 26");
  });

  it("mês sem ano não é o par proibido", () => {
    const r = checkSubjectLine(draftWith(["diar.ia.br | O que novembro trouxe para a IA"]));
    assert.equal(r.ok, true, r.problems.join("; "));
  });

  it("número que não é ano não dispara", () => {
    const r = checkSubjectLine(draftWith(["diar.ia.br | Maio tem 2026 agentes? Não, 20260"]));
    assert.equal(r.problems.some((p) => /mês e ano/.test(p)), false, r.problems.join("; "));
  });

  it("3 opções numeradas (formato do teste A/B/C) falham", () => {
    const draft = [
      "**ASSUNTO (3 OPÇÕES)**",
      "",
      "1. diar.ia.br | Um",
      "2. diar.ia.br | Dois",
      "3. diar.ia.br | Três",
      "",
      "**PREVIEW**",
      "",
      "P",
    ].join("\n");
    const r = checkSubjectLine(draft);
    assert.equal(r.ok, false);
    assert.deepEqual(r.subjects, ["diar.ia.br | Um", "diar.ia.br | Dois", "diar.ia.br | Três"]);
    assert.match(r.problems.join("\n"), /3 opções de assunto/);
  });

  it("1 item numerado conta como 1 assunto", () => {
    const r = checkSubjectLine(draftWith(["1. diar.ia.br | Anthropic vai à bolsa"]));
    assert.equal(r.ok, true, r.problems.join("; "));
    assert.deepEqual(r.subjects, ["diar.ia.br | Anthropic vai à bolsa"]);
  });

  it(`assunto acima de ${MONTHLY_SUBJECT_MAX_CHARS} caracteres falha`, () => {
    const r = checkSubjectLine(draftWith([`diar.ia.br | ${"a".repeat(MONTHLY_SUBJECT_MAX_CHARS)}`]));
    assert.equal(r.ok, false);
    assert.match(r.problems.join("\n"), /caracteres/);
  });

  it("bloco ASSUNTO vazio ou ausente falha", () => {
    assert.equal(checkSubjectLine(draftWith([])).ok, false);
    assert.equal(checkSubjectLine("**PREVIEW**\n\nP\n\n**INTRO**\n\nI").ok, false);
  });

  it("o fixture de draft atual da retrospectiva passa", () => {
    const r = checkSubjectLine(read("test/fixtures/retrospectiva-web-9872/draft.md"));
    assert.equal(r.ok, true, r.problems.join("; "));
  });
});

describe("assunto ditado em 02-chosen-subject.txt (#14709)", () => {
  it("findSubjectMonthYear acha o par mês + ano e ignora o mês sozinho", () => {
    assert.equal(findSubjectMonthYear("diar.ia.br | Novembro 2026 — Anthropic vai à bolsa"), "Novembro 2026");
    assert.equal(findSubjectMonthYear("diar.ia.br | O que novembro trouxe"), null);
  });

  it("publish-monthly confere o assunto resolvido (que inclui o 02-chosen-subject.txt) antes de criar a campanha", () => {
    const src = read("scripts/publish-monthly.ts");
    const render = src.indexOf("draftToEmail(draft, chosenSubject");
    const guard = src.indexOf("findSubjectMonthYear(subject)");
    const campaign = src.indexOf("let campaignName");
    assert.ok(render > 0 && guard > render && campaign > guard, "guard fora da ordem render → guard → campanha");
  });
});

describe("fontes do formato do assunto (#14709, #14710)", () => {
  const OLD_FORMAT = /\|\s*(Janeiro|Fevereiro|Março|Abril|Maio|Junho|Julho|Agosto|Setembro|Outubro|Novembro|Dezembro) 20\d{2} —/;

  for (const p of [
    ".claude/agents/writer-monthly.md",
    ".claude/skills/diaria-mensal/SKILL.md",
    "context/templates/newsletter-monthly.md",
  ]) {
    it(`${p} não ensina mais o formato {Mês} {Ano} —`, () => {
      assert.doesNotMatch(read(p), OLD_FORMAT);
    });
  }

  it("writer-monthly pede 1 assunto, não 3", () => {
    const t = read(".claude/agents/writer-monthly.md");
    assert.doesNotMatch(t, /ASSUNTO \(3 OPÇÕES\)/);
    assert.doesNotMatch(t, /three_subjects|subject_options/);
    assert.match(t, /\*\*ASSUNTO\*\*/);
  });

  it("template mensal tem o bloco ASSUNTO de 1 linha", () => {
    const t = read("context/templates/newsletter-monthly.md");
    assert.doesNotMatch(t, /ASSUNTO \(3 OPÇÕES\)/);
    assert.match(t, /\*\*ASSUNTO\*\*\ndiar\.ia\.br \| /);
  });
});
