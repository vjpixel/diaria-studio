/**
 * #14512: o reveal ("Na última edição, ...") conta o erro da edição ANTERIOR.
 * Regressão da 261130: comparado com a entrada da edição atual ("Claudi"), o
 * reveal da 261127 ("ChatPGT") virou um mismatch falso.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  previousEditionEntries,
  extractRevealWindow,
  checkRevealAgainstPreviousEdition,
  quotedTerms,
} from "../scripts/lib/intentional-error-reveal-check.ts";
import { runLints } from "../scripts/lint-test-email.ts";
import type { IntentionalError } from "../scripts/lib/intentional-errors.ts";

// Cenário real da 261130 (segunda): anterior registrada é a 261127 (sexta).
const JSONL: IntentionalError[] = [
  { edition: "261126", error_type: "ortografico", destaque: 2, is_feature: true, wrong_value: "Gemnini", correct_value: "Gemini" },
  { edition: "261127", error_type: "ortografico", destaque: 1, is_feature: true, wrong_value: "ChatPGT", correct_value: "ChatGPT" },
  { edition: "261130", error_type: "ortografico", destaque: 3, is_feature: true, wrong_value: "Claudi", correct_value: "Claude" },
];

const EMAIL_261130 = `<html><body>
<h2>DESTAQUE 3</h2><p>O Claudi ganhou um modo novo.</p>
<div class="reveal"><p>Na última edição, escrevi &quot;ChatPGT&quot; onde o correto é &quot;ChatGPT&quot;.</p></div>
<p>PARA ENCERRAR</p>
</body></html>`;

describe("previousEditionEntries (#14512)", () => {
  it("pega a maior edição registrada antes da atual, pulando o fim de semana", () => {
    const prev = previousEditionEntries(JSONL, "261130");
    assert.equal(prev.edition, "261127");
    assert.deepEqual(prev.entries.map((e) => e.wrong_value), ["ChatPGT"]);
  });

  it("nunca devolve a própria edição", () => {
    assert.equal(previousEditionEntries(JSONL, "261127").edition, "261126");
  });

  it("sem anterior → edition null", () => {
    assert.deepEqual(previousEditionEntries(JSONL, "261126"), { edition: null, entries: [] });
  });
});

describe("extractRevealWindow (#14512)", () => {
  it("acha o reveal no HTML, com entidades decodificadas", () => {
    const w = extractRevealWindow(EMAIL_261130);
    assert.ok(w);
    assert.match(w!, /^Na última edição, escrevi "ChatPGT"/);
  });

  it("sem reveal → null (e 'Resultado da última edição' não conta)", () => {
    assert.equal(extractRevealWindow("<p>Resultado da última edição: 40% acertaram</p>"), null);
  });
});

describe("checkRevealAgainstPreviousEdition (#14512)", () => {
  it("cenário 261130: reveal da 261127 confere, apesar de o erro de hoje ser outro", () => {
    const r = checkRevealAgainstPreviousEdition(EMAIL_261130, "261130", JSONL);
    assert.equal(r.status, "confirmed");
    assert.equal(r.previous_edition, "261127");
  });

  it("reveal que cita só o erro de HOJE é mismatch contra a anterior", () => {
    const email = "<p>Na última edição, escrevi Claudi onde o correto é Claude.</p>";
    const r = checkRevealAgainstPreviousEdition(email, "261130", JSONL);
    assert.equal(r.status, "mismatch");
    assert.equal(r.previous_edition, "261127");
  });

  it("anterior sem wrong_value/correct_value → unverifiable", () => {
    const errors: IntentionalError[] = [
      { edition: "261127", error_type: "factual", is_feature: true, detail: "x" },
    ];
    const r = checkRevealAgainstPreviousEdition(EMAIL_261130, "261130", errors);
    assert.equal(r.status, "unverifiable");
  });

  it("sem reveal → no_reveal", () => {
    const r = checkRevealAgainstPreviousEdition("<p>corpo</p>", "261130", JSONL);
    assert.equal(r.status, "no_reveal");
  });
});

describe("runLints — reveal (#14512)", () => {
  it("cenário 261130 vira info confirmado, sem blocker nem warning de reveal", () => {
    const result = runLints(EMAIL_261130, "DESTAQUE 3\n\nO Claudi ganhou um modo novo.", "261130", JSONL);
    const revealIssues = result.issues.filter((i) => i.category.startsWith("reveal_previous_edition"));
    assert.equal(revealIssues.length, 1);
    assert.equal(revealIssues[0].category, "reveal_previous_edition_confirmed");
    assert.equal(revealIssues[0].type, "info");
    assert.equal(result.summary.blockers, 0);
  });

  it("mismatch real é warning, nunca blocker", () => {
    const email = "<p>Na última edição, escrevi Claudi onde o correto é Claude.</p>";
    const result = runLints(email, "", "261130", JSONL);
    const r = result.issues.find((i) => i.category === "reveal_previous_edition_mismatch");
    assert.ok(r);
    assert.equal(r!.type, "warning");
    assert.equal(result.summary.blockers, 0);
  });
});

describe("review pré-merge do #14512", () => {
  it("achado 1: valor curto não casa dentro de outro número ('8'/'9' × '1990 … 1998')", () => {
    const errors: IntentionalError[] = [
      { edition: "261127", error_type: "factual", is_feature: true, wrong_value: "8", correct_value: "9" },
    ];
    const email = "<p>Na última edição, escrevi 1990 onde o correto é 1998.</p>";
    const r = checkRevealAgainstPreviousEdition(email, "261130", errors);
    assert.equal(r.status, "mismatch");
  });

  it("achado 1: o mesmo valor curto como termo inteiro confirma", () => {
    const errors: IntentionalError[] = [
      { edition: "261127", error_type: "factual", is_feature: true, wrong_value: "8", correct_value: "9" },
    ];
    const email = "<p>Na última edição, escrevi 8 modelos onde o correto é 9.</p>";
    assert.equal(checkRevealAgainstPreviousEdition(email, "261130", errors).status, "confirmed");
  });

  it("achado 2: abertura 'Na edição de ontem' (aceita pelo renderer) é conferida", () => {
    const email = "<p>Na edição de ontem, escrevi ChatPGT onde o correto é ChatGPT.</p>";
    const r = checkRevealAgainstPreviousEdition(email, "261130", JSONL);
    assert.equal(r.status, "confirmed");
    assert.equal(r.previous_edition, "261127");
  });

  it("achado 2: 'Há duas edições, escrevi…' também é conferido", () => {
    const email = "<p>Há duas edições, escrevi ChatPGT quando o correto era ChatGPT.</p>";
    assert.equal(checkRevealAgainstPreviousEdition(email, "261130", JSONL).status, "confirmed");
  });

  it("re-review: 'Na edição de ontem, coloquei X onde deveria ser Y' (forma do template) é conferido", () => {
    const email = "<p>Na edição de ontem, coloquei ChatPGT onde deveria ser ChatGPT.</p>";
    const r = checkRevealAgainstPreviousEdition(email, "261130", JSONL);
    assert.equal(r.status, "confirmed");
    assert.equal(r.previous_edition, "261127");
  });

  it("re-review: 'coloquei … deveria ser' sem abertura reconhecida é unverifiable", () => {
    const email = "<p>Coloquei ChatPGT onde deveria ser ChatGPT.</p>";
    assert.equal(checkRevealAgainstPreviousEdition(email, "261130", JSONL).status, "unverifiable");
  });

  it("achado 2: reveal com abertura não reconhecida é unverifiable, nunca no_reveal", () => {
    const email = "<p>Escrevi ChatPGT onde o correto é ChatGPT, desculpe.</p>";
    const r = checkRevealAgainstPreviousEdition(email, "261130", JSONL);
    assert.equal(r.status, "unverifiable");
  });

  it("achado 3: entrada is_feature: false da edição anterior não confirma", () => {
    const errors: IntentionalError[] = [
      { edition: "261127", error_type: "ortografico", is_feature: false, wrong_value: "ChatPGT", correct_value: "ChatGPT" },
      { edition: "261127", error_type: "ortografico", is_feature: true, wrong_value: "Gemnini", correct_value: "Gemini" },
    ];
    const r = checkRevealAgainstPreviousEdition(EMAIL_261130, "261130", errors);
    assert.equal(r.status, "mismatch");
  });

  it("achado 3: entrada no_error da edição anterior não confirma", () => {
    const errors: IntentionalError[] = [
      { edition: "261127", error_type: "ortografico", is_feature: true, no_error: true, wrong_value: "ChatPGT", correct_value: "ChatGPT" },
    ];
    assert.equal(checkRevealAgainstPreviousEdition(EMAIL_261130, "261130", errors).status, "unverifiable");
  });

  it("achado 4: o trecho conferido para no fim do bloco do reveal", () => {
    const email =
      "<div><p>Na última edição, escrevi Claudi onde o correto é Claude.</p></div>" +
      "<p>PARA ENCERRAR: o ChatGPT ganhou memória.</p>";
    const w = extractRevealWindow(email);
    assert.equal(w, "Na última edição, escrevi Claudi onde o correto é Claude.");
    assert.equal(checkRevealAgainstPreviousEdition(email, "261130", JSONL).status, "mismatch");
  });
});

describe("#14582: formato real do jsonl (só correct_value + reveal, sem wrong_value)", () => {
  // Cópia do formato das linhas de data/intentional-errors.jsonl de 261127 a 261201.
  const REAL: IntentionalError[] = [
    { edition: "261127", error_type: "ortografico", is_feature: true, correct_value: "ChatGPT", reveal: 'Na última edição, escrevi "ChatPGT" onde o correto é "ChatGPT".' },
    { edition: "261130", error_type: "ortografico", is_feature: true, correct_value: "Claude", reveal: 'Na última edição, escrevi "Claudi" onde o correto é "Claude".' },
  ];

  it("cenário 261130 com o formato real: reveal da 261127 confirma", () => {
    const r = checkRevealAgainstPreviousEdition(EMAIL_261130, "261130", REAL);
    assert.equal(r.status, "confirmed");
    assert.equal(r.previous_edition, "261127");
  });

  it("só correct_value, sem reveal registrado: o valor correto no e-mail confirma", () => {
    const onlyCorrect: IntentionalError[] = [{ edition: "261127", error_type: "ortografico", is_feature: true, correct_value: "ChatGPT" }];
    assert.equal(checkRevealAgainstPreviousEdition(EMAIL_261130, "261130", onlyCorrect).status, "confirmed");
    const email = "<p>Na última edição, escrevi Claudi onde o correto é Claude.</p>";
    assert.equal(checkRevealAgainstPreviousEdition(email, "261130", onlyCorrect).status, "mismatch");
  });

  it("o valor errado vem do reveal registrado quando falta wrong_value", () => {
    // O e-mail cita só o erro ("ChatPGT"), com outra redação: confirma pelo termo entre aspas do reveal.
    const email = "<p>Na última edição, troquei as letras e escrevi ChatPGT. Valeu a quem achou!</p>";
    const r = checkRevealAgainstPreviousEdition(email, "261130", REAL);
    assert.equal(r.status, "confirmed");
    assert.match(r.detail, /ChatPGT/);
  });

  it("reveal de HOJE no e-mail segue mismatch contra a anterior no formato real", () => {
    const email = '<p>Na última edição, escrevi "Claudi" onde o correto é "Claude".</p>';
    const r = checkRevealAgainstPreviousEdition(email, "261130", REAL);
    assert.equal(r.status, "mismatch");
    assert.match(r.detail, /"ChatPGT"/);
  });

  it("reveal registrado só como texto, sem correct_value: confirma pelo texto e pelos termos", () => {
    const onlyReveal: IntentionalError[] = [
      { edition: "261127", error_type: "ortografico", is_feature: true, reveal: 'Na última edição, escrevi "ChatPGT" onde o correto é "ChatGPT".' },
    ];
    const r = checkRevealAgainstPreviousEdition(EMAIL_261130, "261130", onlyReveal);
    assert.equal(r.status, "confirmed");
    assert.match(r.detail, /igual ao registrado/);
  });

  it("review PR #14592: termo curto entre aspas não conta; número conta", () => {
    assert.deepEqual(quotedTerms('escrevi "a" onde o correto é "de", e "9" onde era "8"; "IA" e "Gemini"'), ["9", "8", "Gemini"]);
    const shortOnly: IntentionalError[] = [
      { edition: "261127", error_type: "ortografico", is_feature: true, reveal: 'Na última edição, escrevi "a" onde o correto é "o".' },
    ];
    const email = "<p>Na última edição, escrevi a palavra Claudi onde o correto é Claude.</p>";
    assert.equal(checkRevealAgainstPreviousEdition(email, "261130", shortOnly).status, "unverifiable");
  });

  it("review PR #14592: reveal registrado não encontrado, sem outros valores → mensagem cita o reveal", () => {
    const noTerms: IntentionalError[] = [
      { edition: "261127", error_type: "factual", is_feature: true, reveal: "Na última edição, errei a data do lançamento." },
    ];
    const r = checkRevealAgainstPreviousEdition(EMAIL_261130, "261130", noTerms);
    assert.equal(r.status, "unverifiable");
    assert.match(r.detail, /reveal registrado para a edição anterior 261127 não encontrado no e-mail/);
    assert.doesNotMatch(r.detail, /^entrada do concurso/);
  });
});
