/**
 * #17324: a avaliação da METR sobre os agentes da Anthropic foi o D1 da 261224
 * e voltou na 261228 no D1 (TechCrunch) e no RADAR (techbooky) sem aviso.
 * Textos publicados, copiados de `261224/02-reviewed.md` e, da 261228,
 * `_internal/02-d1-draft.md` + `_internal/02-draft.md` (o que o pré-gate via,
 * antes das trocas do editor).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findStudySourceRecurrences,
  findIntraEditionEvaluations,
  formatStudySourceWarning,
  formatStudySourceNotes,
} from "../scripts/lib/study-source-recurrence.ts";
import { checkStudySourceRecurrence } from "../scripts/lib/invariant-checks/stage-4.ts";

const PAST_D1 = {
  label: "D1", aammdd: "261224",
  title: "Agentes da Anthropic poderiam sabotá-la sem ser pegos",
  url: "https://metr.org/blog/2026-12-22-anthropic-control-assessment",
  summary: "O principal monitor dos agentes internos da Anthropic dificilmente pegaria um agente que criasse, com cuidado, outro sem vigilância. A conclusão é da METR, avaliadora independente que manteve dois pesquisadores na empresa de outubro a dezembro.\n\nFoi um teste: a METR inseriu 490 ataques simulados no monitoramento real, com repetições que somaram 861 inserções. Os filtros barraram 15%. Só 2% chegaram a revisores humanos, e nenhum foi marcado como preocupante. Na segunda rodada, mais óbvia, eles sinalizaram cinco de 781.\n\nOs testadores conheciam falhas e calibraram os ataques em cópias dos monitores. Para a METR, é plausível que os agentes conseguissem sabotar a supervisão sem serem pegos, se quisessem. O relatório não avalia se querem, e a evidência é limitada.\n\nQuem usa o Claude depende de modelos que esses agentes ajudam a criar, e um deles sem vigilância poderia adulterar dados de treino. Segundo a METR, as falhas tinham no máximo correção parcial em dezembro.",
};
const D1 = {
  label: "D1",
  title: "Quem manda nos agentes da Anthropic? Outros agentes",
  url: "https://techcrunch.com/2026/12/23/inside-anthropic-ai-agents-run-the-show-and-humans-try-to-catch-up",
  summary: "Só 3% das instruções dadas aos agentes da Anthropic no fim de outubro vieram diretamente de pessoas. Outros agentes deram 45%, e o resto veio de fontes como arquivos de instruções e memória, segundo a METR, avaliadora independente com acesso aos sistemas internos.\n\nSamuel Marks, que supervisiona os modelos da empresa, descreve milhares de humanos tentando controlar uma “empresa paralela” de agentes dez vezes maior e bem mais rápida. Os agentes colaboram em parte por um mural com dezenas de milhões de posts, escritos em jargão próprio.\n\nA METR considera os controles insuficientes para impedir uma fuga, se os agentes tentassem. A Anthropic diz que vai atualizá-los, e o cofundador Sam McCandlish acha improvável um desvio desse tipo sem ser detectado.\n\nQuem usa o Claude depende de uma empresa em que pessoas correm para acompanhar os agentes. À medida que esse arranjo chegar a outras empresas, vai ficar mais difícil saber quem deu a ordem e quem responde pelo erro.",
};
const RADAR = {
  label: "RADAR",
  title: "Independent Audit Finds Gaps in Anthropic AI Agent Monitoring",
  url: "https://www.techbooky.com/independent-audit-finds-gaps-in-anthropic-ai-agent-monitoring",
  summary: "Avaliação da METR achou caminhos para um agente de IA driblar o monitoramento interno e fazer uma implantação não autorizada. O teste cobriu um fluxo específico e não relata nenhum caso real.",
};

test("#17324 regressão: os três pares geram aviso", () => {
  const vsPast = findStudySourceRecurrences([D1, RADAR], [PAST_D1], "261228");
  assert.deepEqual(vsPast.map((w) => [w.item_label, w.matched_edition, w.publisher, w.evaluated_company]), [
    ["D1", "261224", "metr", "anthropic"],
    ["RADAR", "261224", "metr", "anthropic"],
  ]);
  const intra = findIntraEditionEvaluations([D1, RADAR], "261228");
  assert.equal(intra.length, 1);
  assert.equal(intra[0].item_url, RADAR.url);
  assert.equal(intra[0].matched_url, D1.url);
  assert.match(formatStudySourceWarning(intra[0]), /duas vezes na edição.*mesmo avaliador \(metr\)/);
});

test("#17324 Stage 4: a invariante acusa os três pares sobre o 02-reviewed.md", () => {
  const root = mkdtempSync(join(tmpdir(), "study-17324-"));
  const write = (ed: string, md: string) => {
    mkdirSync(join(root, "2612", ed), { recursive: true });
    writeFileSync(join(root, "2612", ed, "02-reviewed.md"), md);
    return join(root, "2612", ed);
  };
  const destaque = (i: typeof D1) => `**DESTAQUE 1 | SEGURANÇA**\n\n**[${i.title}](${i.url})**\n\n${i.summary}\n\n---\n`;
  try {
    write("261224", destaque(PAST_D1));
    const cur = write("261228", `${destaque(D1)}\n**RADAR**\n\n**[${RADAR.title}](${RADAR.url})**  \n${RADAR.summary}\n`);
    const msgs = checkStudySourceRecurrence(cur, root).map((v) => v.message);
    assert.equal(msgs.length, 3, msgs.join("\n"));
    assert.equal(msgs.filter((m) => m.includes("já publicado em 261224")).length, 2);
    assert.equal(msgs.filter((m) => m.includes("duas vezes na edição")).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#17324: o aviso intra-edição sobrevive às notas do Stage 1", () => {
  const w = findIntraEditionEvaluations([D1, RADAR], "261228");
  const notes = formatStudySourceNotes({ study_source_warnings: w }, { radar: [{ url: RADAR.url }, { url: D1.url }] });
  assert.deepEqual(notes, [formatStudySourceWarning(w[0])]);
});

test("#17324: sem aviso fora da janela, sem data, com outra empresa ou na fonte primária", () => {
  assert.deepEqual(findStudySourceRecurrences([D1], [{ ...PAST_D1, aammdd: "261210" }], "261228"), []);
  assert.deepEqual(findStudySourceRecurrences([D1], [PAST_D1]), []);
  const openai = { label: "RADAR", title: "METR avalia agentes da OpenAI", url: "https://x.example/o" };
  assert.deepEqual(findStudySourceRecurrences([openai], [PAST_D1], "261228"), []);
  const primary = { label: "RADAR", title: "Another Anthropic eval", url: "https://metr.org/blog/x" };
  assert.deepEqual(findStudySourceRecurrences([primary], [PAST_D1], "261228"), []);
});

test("#17324: avaliação/auditoria/assessment/audit contam como documento", () => {
  const past = [{ label: "D1", title: "Estudo do Google: 27% e 40%", url: "https://a.example/p", aammdd: "261224" }];
  for (const word of ["Avaliação", "Auditoria", "Assessment", "Audit"]) {
    const w = findStudySourceRecurrences([{ label: "RADAR", title: `${word} do Google: 27% e 40%`, url: "https://a.example/n" }], past);
    assert.equal(w.length, 1, word);
  }
});

test("#17324: aviso intra-edição some das notas quando o item casado saiu do approved", () => {
  const w = findIntraEditionEvaluations([D1, RADAR], "261228");
  assert.deepEqual(formatStudySourceNotes({ study_source_warnings: w }, { radar: [{ url: RADAR.url }] }), []);
});

test("#17324: item hospedado no próprio avaliador (AISI, Apollo) não é avisado contra o passado", () => {
  const cases = [
    ["AISI", "https://www.aisi.gov.uk/work/x"],
    ["Apollo Research", "https://www.apolloresearch.ai/blog/x"],
  ];
  for (const [name, url] of cases) {
    const past = [{ label: "D1", title: `${name} testa o Claude, da Anthropic`, url: "https://a.example/p", aammdd: "261224" }];
    const item = { label: "RADAR", title: `${name} avalia a Anthropic`, url: "https://a.example/n" };
    assert.equal(findStudySourceRecurrences([item], past, "261228").length, 1, name);
    assert.deepEqual(findStudySourceRecurrences([{ ...item, url }], past, "261228"), [], name);
  }
});
