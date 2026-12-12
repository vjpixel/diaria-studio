/**
 * #15390 — o assunto dos e-mails do apoio usa o nome da recompensa, o mesmo
 * que o apoiador vê na central de preferências (#14537) e nos níveis de apoio.
 *
 * Regressão: os assuntos saíam como "Stack da semana: " e "Claude na semana: "
 * depois que as recompensas passaram a se chamar Atualiza AI e Claude em Dia.
 * O teste amarra o prefixo ao `label` da central, então renomear um sem o
 * outro quebra aqui.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildStackEmailSubject, STACK_EMAIL_SUBJECT_PREFIX } from "../scripts/lib/circle-stack-email-render.ts";
import { buildClaudeSemanalSubject, CLAUDE_SEMANAL_SUBJECT_PREFIX } from "../scripts/lib/claude-semanal.ts";
import { APOIO_EMAIL_KIND_INFO } from "../scripts/lib/shared/apoio-preferencias.ts";

describe("#15390 assunto dos e-mails do apoio = nome da recompensa", () => {
  it("Stack: prefixo é o label da central (Atualiza AI)", () => {
    assert.equal(STACK_EMAIL_SUBJECT_PREFIX, `${APOIO_EMAIL_KIND_INFO.stack.label}: `);
    assert.equal(buildStackEmailSubject("Modelo novo"), "Atualiza AI: Modelo novo");
    assert.doesNotMatch(buildStackEmailSubject("Modelo novo"), /Stack da semana/);
  });

  it("Claude semanal: prefixo é o label da central (Claude em Dia)", () => {
    assert.equal(CLAUDE_SEMANAL_SUBJECT_PREFIX, `${APOIO_EMAIL_KIND_INFO["claude-semanal"].label}: `);
    assert.equal(buildClaudeSemanalSubject("Claude no relógio"), "Claude em Dia: Claude no relógio");
    assert.doesNotMatch(buildClaudeSemanalSubject("Claude no relógio"), /Claude na semana/);
  });
});
