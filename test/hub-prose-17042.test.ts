/**
 * #17042 — D2/D3 das edições do Kit entraram nos datasets; alguns padrões
 * passaram a contar manchete que não é do caso que a frase afirma.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HUB_KEYWORD_PATTERNS } from "../scripts/lib/hub-sources.ts";
import { getAnthropicClaudeHub } from "../scripts/lib/hubs/anthropic-claude.ts";
import { getMercadoTrabalhoHub } from "../scripts/lib/hubs/mercado-trabalho.ts";
import { getMetaAiHub } from "../scripts/lib/hubs/meta-ai.ts";

const answers = (faq: { answer: string }[]) => faq.map((f) => f.answer).join("\n");

describe("#17042 — prosa dos hubs contra o dataset regenerado", () => {
  it("'nota de corte' não entra em medicina e a retrospectiva não entra em emprego", () => {
    assert.ok(!HUB_KEYWORD_PATTERNS["medicina-saude"].test("curso de ia supera medicina na nota de corte da ufg"));
    assert.ok(HUB_KEYWORD_PATTERNS["medicina-saude"].test("medicina ganha modelo de ia"));
    assert.ok(!HUB_KEYWORD_PATTERNS["mercado-trabalho"].test("um ano de diar.ia.br em seis fios: trabalho, brasil"));
    assert.ok(HUB_KEYWORD_PATTERNS["mercado-trabalho"].test("sap avalia cortar 10 mil vagas"));
  });

  it("Anthropic: contagem do Fable 5 não soma Fable 5.2 nem 5.1", () => {
    const faq = getAnthropicClaudeHub().faq;
    assert.match(answers(faq), /O Fable 5 apareceu em 3 edições/);
  });

  it("Anthropic: Haiku 5.5 não é mais o último lançamento", () => {
    const prose = getAnthropicClaudeHub().sections.flatMap((s) => s.paragraphs).join("\n");
    assert.doesNotMatch(prose, /a última manchete de lançamento/);
    assert.match(prose, /Sonnet 5\.6/);
  });

  it("emprego: projeção e 'não demitem' não contam como corte", () => {
    const table = JSON.stringify(getMercadoTrabalhoHub().sections[0].table);
    assert.doesNotMatch(table, /nota de corte|não demitem|Future of Jobs/);
  });

  it("Meta: óculos que gravaram sem comando não contam como lançamento", () => {
    assert.match(answers(getMetaAiHub().faq), /Sim — 2 manchetes cobrem só o lançamento inicial/);
  });
});
