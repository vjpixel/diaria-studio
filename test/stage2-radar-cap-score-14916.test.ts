/**
 * #14916: o corte do RADAR no Stage 2 era posicional (`slice(0, rFinal)`) e
 * derrubou o item de maior score da edição 261207 (Jensen Huang/NVIDIA, score
 * 116 na posição 19 com cap 5 — o bônus de newsletter mudou o score depois do
 * ranking do gate sem reordenar a lista). Além disso, o motivo do corte não
 * chegava ao relatório do intake ("removido antes do pool; motivo não registrado").
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyStage2Caps,
  selectTopByScore,
  CAPS_REMOVED_FILE,
  type ApprovedJson,
  type StageArticle,
} from "../scripts/lib/apply-stage2-caps.ts";
import {
  buildNewsletterConsensus,
  consensusStatus,
  type ConsensusLink,
} from "../scripts/lib/newsletter-consensus.ts";
import { INTAKE_REMOVAL_FILES, joinKey } from "../scripts/audit-newsletter-intake.ts";

const JENSEN = "https://www.engadget.com/ai/nvidia-jensen-huang-chips-shipped-to-china-120000000.html";

// Títulos deliberadamente sem relação entre si (a curadoria do pool não pode
// mandar nenhum pra reserva por mesmo fato/história).
const TOPICS = [
  "Startup brasileira de logística lança roteirizador com modelos abertos",
  "Universidade de Tóquio publica benchmark de tradução jurídica",
  "Hospital em Recife testa triagem com visão computacional",
  "Prefeitura de Curitiba adota assistente para protocolo de obras",
  "Pesquisadores do MIT medem consumo de água de datacenters",
  "Banco europeu congela piloto de crédito automatizado",
  "Estúdio de games demite equipe de dublagem após contrato",
  "Agência espacial usa redes neurais para prever tempestades solares",
  "Varejista japonês troca etiquetas por leitura de prateleira",
  "Sindicato de roteiristas aprova cláusula sobre roteiros sintéticos",
  "Laboratório suíço sequencia proteínas com novo método de dobra",
  "Cooperativa agrícola do Paraná monitora pragas com drones",
  "Tribunal alemão julga uso de voz clonada em comercial",
  "Operadora indiana reduz fila de atendimento com agentes de voz",
  "Museu de Lisboa restaura afrescos com apoio de imagens geradas",
  "Montadora coreana testa inspeção de solda por câmera",
  "Rede de farmácias mexicana prevê falta de estoque",
  "Fundação canadense financia pesquisa sobre viés em contratação",
];

function radarFixture(): StageArticle[] {
  // 18 itens em ordem "do gate" (score decrescente 73..56) + Jensen 116 na posição 19.
  const items: StageArticle[] = TOPICS.map((title, i) => ({
    url: `https://portal${i}-noticias.com/materia-${i}`,
    title,
    score: 73 - i,
  }));
  items.push({ url: JENSEN, title: "Nvidia's Jensen Huang says chips shipped to China", score: 116, score_base: 66 });
  return items;
}

function lancamentoFixture(): StageArticle[] {
  return ["Alfa", "Beta", "Gama", "Delta", "Épsilon"].map((n, i) => ({
    url: `https://lancador${i}.io/produto-${n.toLowerCase()}`,
    title: `Empresa ${n} lança produto ${n} versão ${i + 1}`,
    score: 60 - i,
  }));
}

function highlights() {
  return [1, 2, 3].map((n) => ({
    rank: n,
    score: 90 - n,
    bucket: "radar",
    article: { url: `https://destaque${n}-jornal.com/destaque-${n}`, title: `Destaque número ${n} sobre política industrial ${n}`, score: 90 - n },
  }));
}

describe("#14916 corte do RADAR por score", () => {
  it("caso 261207: Jensen (116) na posição 19 com cap 5 entra no RADAR", () => {
    const approved: ApprovedJson = { highlights: highlights(), lancamento: lancamentoFixture(), radar: radarFixture() };
    const { approved: out, report } = applyStage2Caps(approved);
    assert.equal(report.caps.radar, 5, "cap do RADAR = capRadar(3, 5) = 5 (cenário da issue)");
    const urls = (out.radar ?? []).map((a) => a.url);
    assert.ok(urls.includes(JENSEN), `Jensen precisa sobreviver ao cap; radar = ${urls.join(", ")}`);
    assert.equal(urls.length, 5);
    // Os outros 4 são os de maior score entre os restantes (73..70), na ordem original.
    assert.deepEqual(urls.slice(0, 4), [0, 1, 2, 3].map((i) => `https://portal${i}-noticias.com/materia-${i}`));
    assert.equal(urls[4], JENSEN, "a ordem original do bucket é preservada entre os escolhidos");
    assert.equal(report.truncated.radar, 14);
  });

  it("motivo do corte vai para removed_items (radar-cap), com o score", () => {
    const approved: ApprovedJson = { highlights: highlights(), lancamento: lancamentoFixture(), radar: radarFixture() };
    const { report } = applyStage2Caps(approved);
    const radarCut = report.removed_items.filter((r) => r.reason === "radar-cap");
    assert.equal(radarCut.length, 14);
    assert.ok(!radarCut.some((r) => r.url === JENSEN));
    const last = radarCut.find((r) => r.url === "https://portal17-noticias.com/materia-17");
    assert.equal(last?.score, 56);
    assert.equal(last?.bucket, "radar");
  });

  it("model-card (pool_reserve) e teto global aparecem com motivo próprio", () => {
    const radar = radarFixture().slice(0, 3);
    radar.push({ url: "https://huggingface.co/Qwen/Qwen4-35B-A3B", title: "Qwen4-35B-A3B", score: 82 });
    const { report } = applyStage2Caps({ highlights: highlights(), radar });
    const mc = report.removed_items.find((r) => r.url === "https://huggingface.co/Qwen/Qwen4-35B-A3B");
    assert.equal(mc?.reason, "model-card");

    // 3 destaques + 5 lançamentos + radar com cap 5 + 2 vídeos = 15 > 13 → teto global corta 2.
    const video = [0, 1].map((i) => ({ url: `https://canal${i}-video.tv/v${i}`, title: `Vídeo sobre robótica doméstica ${i}`, score: 1 }));
    const r2 = applyStage2Caps({ highlights: highlights(), lancamento: lancamentoFixture(), radar: radarFixture(), video }).report;
    const global = r2.removed_items.filter((r) => r.reason === "global-cap").map((r) => r.url).sort();
    assert.deepEqual(global, video.map((v) => v.url).sort());
  });

  it("selectTopByScore: estável no empate, sem score conta 0, pinado nunca sai", () => {
    const a = { url: "a", score: 10 };
    const b = { url: "b", score: 10 };
    const c = { url: "c" };
    const d = { url: "d", score: 50 };
    const pinned = { url: "p", flag: "editor_added" };
    const r = selectTopByScore([a, b, c, d, pinned], 2);
    assert.deepEqual(r.kept.map((x) => x.url), ["d", "p"]);
    const r2 = selectTopByScore([a, b, c, d], 2);
    assert.deepEqual(r2.kept.map((x) => x.url), ["a", "d"], "empate 10×10 fica com o primeiro, ordem original");
    assert.deepEqual(r2.dropped.map((x) => x.url), ["b", "c"]);
  });
});

describe("#14916 motivo do corte no relatório do intake", () => {
  it("a auditoria lê o sidecar do Stage 2", () => {
    assert.ok(INTAKE_REMOVAL_FILES.includes(CAPS_REMOVED_FILE));
  });

  it("radar-cap sai no destino e no Status do gate em vez de 'motivo não registrado'", () => {
    const links: ConsensusLink[] = ["a@example.com", "b@example.com"].map((newsletter) =>
      ({ url: JENSEN, title: "Nvidia's Jensen Huang says chips shipped to China", newsletter, score: 116, destino: "fora da edição", in_pool: true }));
    const [result] = buildNewsletterConsensus(links, [], [], [
      { url: JENSEN, reason: "radar-cap", detail: "cap 5", bucket: "radar", score: 116 },
    ], joinKey);
    assert.equal(result.destino, "fora da edição: radar-cap");
    assert.doesNotMatch(result.destino, /motivo não registrado/);
    assert.equal(result.exit_reason, "radar-cap");
    const status = consensusStatus(result, { status: "ok", items: [{ url: JENSEN, outcome: "approved" }] }, joinKey);
    assert.equal(status, "Saiu: removido (radar-cap)");
  });

  it("sem motivo registrado o Status segue 'Saiu: removido'", () => {
    const links: ConsensusLink[] = ["a@example.com", "b@example.com"].map((newsletter) =>
      ({ url: JENSEN, title: "Nvidia's Jensen Huang says chips shipped to China", newsletter, score: 116, destino: "fora da edição", in_pool: true }));
    const [result] = buildNewsletterConsensus(links, [], [], [], joinKey);
    assert.equal(result.exit_reason, undefined);
    assert.equal(consensusStatus(result, { status: "ok", items: [{ url: JENSEN, outcome: "approved" }] }, joinKey), "Saiu: removido");
  });
});
