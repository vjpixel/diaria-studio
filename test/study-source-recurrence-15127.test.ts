/**
 * #15127: o RADAR da edição 261209/261210 trouxe o g1 "IA vai destruir e criar
 * milhões de vagas de empregos até 2032", sobre o relatório Future of Jobs do
 * Fórum Econômico Mundial, que já tinha sido o D3 da 261207. O WEF não estava
 * na lista de publicadores e as duas coberturas não tinham percentual em
 * comum. Textos copiados das edições reais: o D3 publicado
 * (`2612/261207/02-reviewed.md`) e o item do RADAR (`_internal/02-draft.md` e
 * o `summary` de `_internal/01-approved.gate1.json` da 261209).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findStudySourceRecurrences,
  detectPublishers,
  detectReports,
  extractHorizonYears,
  formatStudySourceWarning,
} from "../scripts/lib/study-source-recurrence.ts";
import { checkStudySourceRecurrence, STAGE_4_RULES } from "../scripts/lib/invariant-checks/stage-4.ts";
import { DEDUP_PRESET_RULES } from "../scripts/check-invariants.ts";

const D3_URL = "https://www.cnnbrasil.com.br/economia/money/inteligencia-artificial/forum-economico-mundial-ia-deve-criar-mais-empregos-do-que-substituir/";
const D3_TITLE = "Future of Jobs: IA deve cortar 18 mi e criar 19 mi funções";
const D3_BODY = [
  "A conta do Fórum Econômico Mundial fecha no azul por pouco: a IA, sozinha, deve eliminar 18 milhões de funções e criar outras 19 milhões, segundo o relatório Future of Jobs 2027, que ouviu 1.500 empregadores.",
  "Os empregadores esperam alguma implementação de IA em 79% dos cargos até 2032; cerca de 40% das funções devem usar a tecnologia como apoio humano e outras 38%, ser automatizadas. Desenvolvedores web, testadores de software e operadores de telemarketing estão entre os cargos que devem encolher.",
  "Alfabetização em IA lidera as habilidades mais visadas. Já 53% das empresas veem risco de atrofia de habilidades, a perda de competências humanas pela dependência da tecnologia, e só 29% tomam medidas concretas.",
].join("\n\n");

const G1_URL = "https://g1.globo.com/trabalho-e-carreira/noticia/2026/12/08/de-agricultores-a-especialistas-em-ia-veja-as-profissoes-que-devem-ganhar-e-perder-espaco-ate-2032.ghtml";
const G1_TITLE = "IA vai destruir e criar milhões de vagas de empregos até 2032, diz est";
const G1_DRAFT_SUMMARY = "Relatório do Fórum Econômico Mundial prevê 217 milhões de empregos criados e 128 milhões eliminados até 2032. Funções administrativas são as mais afetadas, e 64% dos trabalhadores vão precisar de requalificação.";
const G1_APPROVED_SUMMARY = "Estudo do Fórum Econômico Mundial revela que a inteligência artificial impulsionará a criação de 89 milhões de vagas líquidas, exigindo requalificação de 64% dos trabalhadores.";

const past = [{ label: "D3", title: D3_TITLE, summary: D3_BODY, url: D3_URL, aammdd: "261207" }];

const D3_MD = `**DESTAQUE 3 | 💼 TRABALHO**\n\n**[${D3_TITLE}](${D3_URL})**\n\n${D3_BODY}\n\nPor que isso importa:\n\nQuem usa IA no trabalho ganha uma tarefa nova.\n\n---\n`;
const RADAR_MD = `**RADAR**\n\n**[${G1_TITLE}](${G1_URL})**  \n${G1_DRAFT_SUMMARY}\n`;

test("#15127 regressão: g1 (RADAR 261210) × D3 Future of Jobs de 261207 casa pelo WEF + ano-horizonte", () => {
  for (const summary of [G1_DRAFT_SUMMARY, G1_APPROVED_SUMMARY]) {
    const w = findStudySourceRecurrences([{ label: "RADAR", title: G1_TITLE, summary, url: G1_URL }], past);
    assert.equal(w.length, 1, summary);
    assert.equal(w[0].publisher, "wef");
    assert.equal(w[0].matched_edition, "261207");
    assert.equal(w[0].matched_label, "D3");
    assert.deepEqual(w[0].shared_numbers, ["até 2032"]);
    assert.match(formatStudySourceWarning(w[0]), /números em comum: até 2032/);
  }
});

test("#15127: o mesmo relatório nomeado casa sem número em comum (e o nome já indica o publicador)", () => {
  const w = findStudySourceRecurrences(
    [{ label: "RADAR", title: "O que o Future of Jobs diz sobre quem trabalha com dados", url: "https://exame.example/a" }], past);
  assert.equal(w.length, 1);
  assert.equal(w[0].publisher, "wef");
  assert.equal(w[0].shared_report, "future of jobs");
  assert.deepEqual(w[0].shared_numbers, []);
  assert.match(formatStudySourceWarning(w[0]), /relatório em comum: future of jobs/);
});

test("#15127: edições diferentes do mesmo relatório não casam (261130 citava o Future of Jobs Report 2025)", () => {
  // Achado ao varrer as edições publicadas: o RADAR de 261130 (canaltech)
  // citava o relatório de 2025; o D3 de 261207 é o de 2027.
  const radar261130 = {
    label: "RADAR", aammdd: "261130",
    title: "5 habilidades que você precisa ter para alavancar a carreira tech em 2027",
    summary: "Coluna cita o Future of Jobs Report 2025, do Fórum Econômico Mundial, e defende combinar competência técnica com aprendizado contínuo, pensamento crítico no uso de IA e visão de negócio.",
    url: "https://canaltech.com.br/colunas/5-habilidades-que-voce-precisa-ter-para-alavancar-a-carreira-tech-em-2027/",
  };
  assert.deepEqual(findStudySourceRecurrences([{ label: "D3", title: D3_TITLE, summary: D3_BODY, url: D3_URL }], [radar261130]), []);
  // mesmo nome, mesmo ano de um lado e sem ano do outro: casa
  const w = findStudySourceRecurrences(
    [{ label: "RADAR", title: "Coluna comenta o Future of Jobs, do Fórum Econômico Mundial", url: "https://x.example/fj" }], [radar261130]);
  assert.equal(w.length, 1);
});

test("#15127: publicadores institucionais novos são detectados (sem acento, PT e EN)", () => {
  assert.ok(detectPublishers("relatório do Fórum Econômico Mundial").has("wef"));
  assert.ok(detectPublishers("World Economic Forum report").has("wef"));
  assert.ok(detectPublishers("estudo da ONU sobre IA").has("onu"));
  assert.ok(detectPublishers("relatório do Banco Mundial").has("banco-mundial"));
  assert.ok(detectPublishers("pesquisa da OIT").has("oit"));
  assert.ok(detectPublishers("Organização Internacional do Trabalho").has("oit"));
  assert.ok(detectPublishers("pesquisa do BC").has("banco-central"));
  assert.ok(detectPublishers("levantamento do IBGE").has("ibge"));
  // grafia comum não vira publicador
  assert.ok(!detectPublishers("o forum de discussão").has("wef"));
  assert.ok(!detectPublishers("um bc qualquer").has("banco-central"));
});

test("#15127: ano-horizonte só vale no futuro da edição", () => {
  assert.deepEqual([...extractHorizonYears("até 2032 e by 2030", 2026)].sort(), ["até 2030", "até 2032"]);
  assert.deepEqual([...extractHorizonYears("em 2026 a empresa cresceu; em 2025 também", 2026)], []);
  assert.deepEqual([...detectReports("o relatório Future of Jobs 2027")], ["wef:future of jobs"]);
});

test("#15127: sem falso positivo — ano-horizonte em comum não basta para empresa (não institucional)", () => {
  const googlePast = [{ label: "D1", title: "Estudo do Google: IA move US$ 1 tri até 2030", url: "https://blog.google/x", aammdd: "261207" }];
  const w = findStudySourceRecurrences(
    [{ label: "RADAR", title: "Relatório do Google: agentes farão metade das compras até 2030", url: "https://x.example/g" }], googlePast);
  assert.deepEqual(w, []);
});

test("#15127: sem falso positivo — outro relatório do WEF com outro horizonte", () => {
  const w = findStudySourceRecurrences(
    [{ label: "RADAR", title: "Relatório do Fórum Econômico Mundial vê riscos de desinformação até 2028", url: "https://x.example/w" }], past);
  assert.deepEqual(w, []);
});

test("#15127 Stage 4: invariante sobre o 02-reviewed.md acusa o RADAR do g1 contra a 261207", () => {
  const root = mkdtempSync(join(tmpdir(), "study-15127-"));
  const write = (ym: string, ed: string, md: string) => {
    mkdirSync(join(root, ym, ed), { recursive: true });
    writeFileSync(join(root, ym, ed, "02-reviewed.md"), md);
    return join(root, ym, ed);
  };
  try {
    write("2612", "261207", D3_MD);
    const cur = write("2612", "261210", RADAR_MD);
    const v = checkStudySourceRecurrence(cur, root);
    assert.equal(v.length, 1, v.map((x) => x.message).join("\n"));
    assert.ok(v[0].message.includes("261207") && v[0].message.includes(G1_URL));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#15127 preset dedup: todo id existe no Stage 4 e inclui study-source-recurrence", () => {
  const ids = new Set(STAGE_4_RULES.map((r) => r.id));
  for (const id of DEDUP_PRESET_RULES) assert.ok(ids.has(id), `regra ${id} não existe no Stage 4`);
  assert.ok(DEDUP_PRESET_RULES.includes("study-source-recurrence"));
  assert.ok(DEDUP_PRESET_RULES.includes("no-duplicate-urls-vs-past-editions"));
});

test("#15127 preset dedup: CLI roda só as regras de repetição e rejeita preset desconhecido", () => {
  const root = mkdtempSync(join(tmpdir(), "study-15127-cli-"));
  try {
    const dir = join(root, "2612", "261210");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "02-reviewed.md"), RADAR_MD);
    // Só confere `rules_run`: as regras de repetição leem `data/editions` do
    // próprio repo quando montado, e o resultado delas não entra na asserção.
    const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/check-invariants.ts", "--preset", "dedup", "--edition-dir", dir], { encoding: "utf8" });
    const report = JSON.parse(r.stdout);
    assert.deepEqual([...report.rules_run].sort(), [...DEDUP_PRESET_RULES].sort());
    const bad = spawnSync(process.execPath, ["--import", "tsx", "scripts/check-invariants.ts", "--preset", "nope", "--edition-dir", dir], { encoding: "utf8" });
    assert.equal(bad.status, 2);
    const mixed = spawnSync(process.execPath, ["--import", "tsx", "scripts/check-invariants.ts", "--preset", "dedup", "--stage", "1", "--edition-dir", dir], { encoding: "utf8" });
    assert.equal(mixed.status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
