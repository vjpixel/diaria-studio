import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FORM_CONTENT_TOPIC, FORM_QUESTIONS, parseFormResponsesPayload, type FormResponse } from "../scripts/lib/onboarding-form-contract.ts";
import { buildFormPartialResults } from "../scripts/lib/onboarding-form-partial-results.ts";
import { onboardingFormToSurveyResponses } from "../scripts/lib/audience-survey-questions.ts";
import { formQuestionsHtml } from "../scripts/studio-ui/public/formulario-parcial.js";
import { renderProductInterestSection } from "../scripts/update-audience.ts";

const response = (email: string, version: number, tema: string, date = "2026-12-22T23:30:00Z"): FormResponse => ({ email, submitted_at: date, form_version: version, answers: { produto_tema: tema } });
const rows = [response("old@example.com", 4, "Automatizar tarefas repetitivas"), response("new@example.com", 5, FORM_CONTENT_TOPIC, "2026-12-24T12:00:00Z"), response("other@example.com", 5, "Automatizar tarefas repetitivas", "2026-12-24T12:00:00Z")];
describe("#16308 criação de conteúdo", () => {
  it("acrescenta o texto editorial e preserva respostas anteriores sem migrá-las", () => {
    const q = FORM_QUESTIONS.find((q) => q.id === "produto_tema")!;
    assert.ok(q.options?.includes(FORM_CONTENT_TOPIC));
    assert.deepEqual(parseFormResponsesPayload({ responses: rows }), rows);
  });
  it("painel mantém votos antigos e usa só a base v5 na opção nova, mesmo após a data da decisão", () => {
    const tally = buildFormPartialResults([...rows, response("late@example.com", 4, "Outro", "2026-12-25T12:00:00Z")], { testEmails: [] }).perguntas.find((q) => q.id === "produto_tema")!;
    assert.equal(tally.responderam, 4);
    assert.equal(tally.opcoes.find((o) => o.opcao === "Automatizar tarefas repetitivas")?.n, 2);
    const added = tally.opcoes.find((o) => o.opcao === FORM_CONTENT_TOPIC)!;
    assert.equal(added.n, 1);
    assert.equal(added.responderam, 2);
    const html = formQuestionsHtml([tally]);
    assert.ok(html.includes("Base: 2 responderam."));
    assert.match(html, /estilo[\s\S]*?50%/);
    assert.match(added.nota!, /22\/12\/2026.*inexistente/);
  });
  it("perfil separa denominadores e registra ausência histórica, inclusive zero votos", () => {
    assert.ok(renderProductInterestSection(onboardingFormToSurveyResponses([rows[1]]).responses).join("\n").includes(FORM_CONTENT_TOPIC));
    const converted = onboardingFormToSurveyResponses(rows).responses;
    const doc = renderProductInterestSection(converted).join("\n");
    assert.ok(doc.includes(`**${FORM_CONTENT_TOPIC}** — weight 0.5 (1 respostas)`));
    assert.match(doc, /implantação da v5/);
    const zero = renderProductInterestSection(onboardingFormToSurveyResponses([rows[0], rows[2]]).responses).join("\n");
    assert.ok(zero.includes(`**${FORM_CONTENT_TOPIC}** — weight 0 (0 respostas)`));
  });
});
