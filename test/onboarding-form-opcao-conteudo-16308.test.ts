/**
 * #16308: tema "criar posts e conteúdo" em `produto_tema` (v5). Respostas
 * antigas seguem válidas e não contam no denominador da opção nova.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FORM_CONTENT_TOPIC, FORM_MULTI_SEPARATOR, FORM_QUESTIONS, parseFormSubmission, type FormResponse } from "../scripts/lib/onboarding-form-contract.ts";
import { buildFormPartialResults } from "../scripts/lib/onboarding-form-partial-results.ts";
import { onboardingFormToSurveyResponses } from "../scripts/lib/audience-survey-questions.ts";
import { renderFormResultsArtifact } from "../scripts/form-results-artifact.ts";
import { formQuestionsHtml } from "../scripts/studio-ui/public/formulario-parcial.js";
import { renderProductInterestSection } from "../scripts/update-audience.ts";

const OLD = "Automatizar tarefas repetitivas";
const resp = (email: string, form_version: number, tema: string): FormResponse => ({ email, submitted_at: "2026-12-24T12:00:00Z", form_version, answers: { produto_tema: tema } });
const antigas = [resp("a@x.com", 3, OLD), resp("b@x.com", 4, OLD)];
const novas = [resp("c@x.com", 5, [OLD, FORM_CONTENT_TOPIC].join(FORM_MULTI_SEPARATOR)), resp("d@x.com", 5, OLD)];
const tally = (rs: FormResponse[]) => buildFormPartialResults(rs, { testEmails: [] }).perguntas.find((q) => q.id === "produto_tema")!;

describe("#16308 opção de criação de conteúdo", () => {
  it("o envio aceita a opção nova", () => {
    const q = FORM_QUESTIONS.find((x) => x.id === "produto_tema")!;
    assert.ok(q.kind === "checkbox" && q.options.includes(FORM_CONTENT_TOPIC));
    const r = parseFormSubmission({ email: "a@x.com", produto_tema: [FORM_CONTENT_TOPIC] });
    // Outras obrigatórias faltam; o que importa é a opção não ser recusada.
    assert.ok(r.ok || r.questionId !== "produto_tema");
  });

  it("painel: antigas continuam contando; a base da opção nova é só quem a viu", () => {
    const t = tally([...antigas, ...novas]);
    assert.equal(t.responderam, 4);
    assert.deepEqual(t.opcoes.find((o) => o.opcao === OLD), { opcao: OLD, n: 4 });
    assert.deepEqual(t.opcoes.find((o) => o.opcao === FORM_CONTENT_TOPIC), { opcao: FORM_CONTENT_TOPIC, n: 1, base: 2 });
    const html = formQuestionsHtml([t]);
    assert.match(html, /% sobre 2 que responderam[\s\S]*?<td class="mono">1<\/td><td class="mono">50%<\/td>/);
  });

  it("artefato publicado usa a mesma base; sem ninguém nela, não mostra 0%", () => {
    const render = (rs: FormResponse[]) =>
      renderFormResultsArtifact({ available: true, geradoEm: "2026-12-25T12:00:00Z", storeLido: true, ...buildFormPartialResults(rs, { testEmails: [] }) });
    assert.match(render([...antigas, ...novas]), /sobre 2 que responderam[^<]*<\/small><\/div>[\s\S]*?<div class="num">1<small>50%<\/small>/);
    assert.match(render(antigas), /sobre 0 que responderam[^<]*<\/small><\/div>[\s\S]*?<div class="num">0<small>—<\/small>/);
  });

  it("perfil: peso da opção nova só sobre as marcações de quem a viu, com a nota", () => {
    const doc = renderProductInterestSection(onboardingFormToSurveyResponses([...antigas, ...novas]).responses).join("\n");
    // v5: 3 marcações, 1 na opção nova (e não 1 de 5).
    assert.ok(doc.includes(`**${FORM_CONTENT_TOPIC}** — weight 0.333 (1 respostas)`), doc);
    assert.match(doc, /entrou na v5[\s\S]*N = 2\)/);
    const semNova = renderProductInterestSection(onboardingFormToSurveyResponses(antigas).responses).join("\n");
    assert.match(semNova, /N = 0\)/);
    assert.ok(!semNova.includes(`**${FORM_CONTENT_TOPIC}**`));
  });
});
