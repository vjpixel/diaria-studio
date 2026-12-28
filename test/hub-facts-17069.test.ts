/**
 * #17069 — achados do fact-check dos hubs: cadência por edição (não por
 * manchete), data da edição declarada como tal e correções de fato.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildLaunchChronologyTable,
  defaultMethodologyNote,
  hubMentionCadenceDays,
} from "../scripts/lib/shared/hub-page.ts";
import { HUB_KEYWORD_PATTERNS } from "../scripts/lib/hub-sources.ts";
import { getGoogleGeminiHub } from "../scripts/lib/hubs/google-gemini.ts";
import { buildDeepfakeFaq, getDeepfakeHub } from "../scripts/lib/hubs/deepfake.ts";
import { getAnthropicClaudeHub } from "../scripts/lib/hubs/anthropic-claude.ts";
import { getMedicinaSaudeHub } from "../scripts/lib/hubs/medicina-saude.ts";
import { buildMercadoTrabalhoFaq, getMercadoTrabalhoHub } from "../scripts/lib/hubs/mercado-trabalho.ts";
import { getMetaAiHub } from "../scripts/lib/hubs/meta-ai.ts";

const text = (hub: ReturnType<typeof getMetaAiHub>) =>
  JSON.stringify([hub.introParagraph, hub.sections, hub.faq]);

const two = [
  { date: "2026-01-01", matchedHeadlines: ["a", "b", "c"] },
  { date: "2026-01-21", matchedHeadlines: ["d"] },
];

describe("#17069 — padrões comuns do fact-check", () => {
  it("cadência divide por edições, não por manchetes", () => {
    assert.equal(hubMentionCadenceDays(two), 10);
  });

  it("nota de metodologia e cronologia dizem que a data é a da edição", () => {
    assert.match(defaultMethodologyNote(two), /são, salvo indicação em contrário, as das edições/);
    const table = buildLaunchChronologyTable(
      [{ date: "2026-01-01", matchedHeadlines: ["a"], url: "https://diar.ia.br/p/a" }],
      /a/,
      { caption: "c", firstColumnHeader: "x" },
    );
    assert.equal(table.headers[1], "Data da edição");
  });

  it("'nota de corte' não entra em emprego", () => {
    assert.ok(!HUB_KEYWORD_PATTERNS["mercado-trabalho"].test("curso de ia supera medicina na nota de corte da ufg"));
  });
});

describe("#17069 — correções de fato", () => {
  it("medicina: 18 casos diagnosticados, sem os 19", () => {
    const s = text(getMedicinaSaudeHub());
    assert.match(s, /diagnóstico em 18 casos/);
    assert.doesNotMatch(s, /19 dos casos|empatia/);
  });

  it("emprego: sem os 44% de PMEs e sem autoria do TechCrunch no 10,2%", () => {
    const s = text(getMercadoTrabalhoHub());
    // O 44% da Salesforce (#17124) é outro número: o veto é só ao das PMEs.
    assert.doesNotMatch(s, /44%[^.]*PMEs|PMEs[^.]*44%|quase metade das PMEs/);
    assert.match(s, /Ramp e da Revelio Labs/);
  });

  it("Meta: reversão da Manus em andamento, sem aviso prévio inventado", () => {
    const s = text(getMetaAiHub());
    assert.match(s, /reversão ainda em andamento/);
    assert.doesNotMatch(s, /sem aviso prévio|6\.500|planos de saúde/);
  });

  it("Anthropic: lançamentos contados dos dados, com Sonnet 4.6 e Opus 4.8 na cronologia", () => {
    const hub = getAnthropicClaudeHub();
    const rows = JSON.stringify(hub.sections[0].table?.rows);
    assert.match(rows, /Sonnet 4\.6/);
    assert.match(rows, /Opus 4\.8/);
    assert.doesNotMatch(rows, /aval dos EUA/);
    const s = JSON.stringify([hub.introParagraph, hub.sections, hub.faq]);
    assert.doesNotMatch(s, /dias úteis|13 lançamentos em 37 semanas|vai bloquear|nunca chegou a ser publicado/);
  });
});

describe("#17069 — 2ª rodada do fact-check", () => {
  const all = (h: ReturnType<typeof getMetaAiHub>) =>
    [h.introParagraph, ...h.sections.flatMap((s) => s.paragraphs), ...h.faq.map((f) => f.answer)].flat().join("\n");

  it("deepfake conta a manchete do Bonner entre as eleitorais", () => {
    const faq = buildDeepfakeFaq([
      {
        date: "2026-10-02",
        editionSlug: "e",
        url: "https://diar.ia.br/p/e",
        matchedHeadlines: ["Você viu Bonner anunciar pesquisa? Era deepfake"],
      },
    ] as never);
    assert.ok(faq.some((f) => f.answer.startsWith("1 manchetes do período trataram do eixo eleitoral")));
  });

  it("mercado de trabalho conta manchete escrita com 'demissões'", () => {
    const faq = buildMercadoTrabalhoFaq([
      {
        date: "2026-04-10",
        editionSlug: "e",
        url: "https://diar.ia.br/p/e",
        matchedHeadlines: ["Metade das 80 mil demissões em tecnologia vêm da IA"],
      },
    ] as never);
    assert.ok(faq.some((f) => f.answer.startsWith("1 manchetes diferentes, incluindo anúncios")));
  });

  it("não volta ao ar o que o fact-check derrubou", () => {
    assert.doesNotMatch(all(getAnthropicClaudeHub()), /dias sem manchete de lançamento|sob pressão do Pentágono|Project Deal/);
    assert.match(all(getAnthropicClaudeHub()), /19 manchetes entre/);
    assert.doesNotMatch(all(getMercadoTrabalhoHub()), /76% delas|trainee|recontratou/);
    assert.doesNotMatch(all(getGoogleGeminiHub()), /editar o Google Docs por conta própria|hiato de \d+ dias/);
    assert.doesNotMatch(all(getMedicinaSaudeHub()), /Guardian|Punjab|mais de 130|cinco vezes/);
    assert.doesNotMatch(all(getMercadoTrabalhoHub()), /Harvard projetou|TALK Digital/);
    assert.doesNotMatch(all(getMetaAiHub()), /Meta AI chegou ao Brasil|expansão para o Brasil/);
    assert.doesNotMatch(all(getDeepfakeHub()), /22 pontos|nudify|fintechs entre os alvos/);
  });
});
