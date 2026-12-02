/**
 * #14615: coluna Status do resumo do consenso de newsletters no gate 4 —
 * `Entrou (SEÇÃO)` ou `Saiu: {motivo em 1 palavra}` pelo `exit_stage` do
 * `_internal/stage1-funnel.json`; funil ausente/ilegível não quebra o gate.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  consensusStatus, EXIT_STAGE_WORD, exitWord, renderNewsletterConsensusSummary, sectionLabel,
  type ConsensusFunnel, type ConsensusFunnelItem, type NewsletterConsensus,
} from "../scripts/lib/newsletter-consensus.ts";
import { FUNNEL_STAGES } from "../scripts/lib/stage1-funnel.ts";
import { joinKey, readConsensusFunnel } from "../scripts/audit-newsletter-intake.ts";

const group = (over: Partial<NewsletterConsensus> = {}): NewsletterConsensus => ({
  title: "Assunto", url: "https://a.test/x", urls: ["https://a.test/x"], count: 2, newsletters: ["A", "B"],
  score: 80, destino: "fora da edição: corte", the_news: false, ...over,
});
const funnel = (items: ConsensusFunnelItem[]): ConsensusFunnel => ({status: "ok", items});

describe("mapeamento exit_stage → palavra #14615", () => {
  it("segue a tabela do editor", () => {
    const expected: Record<string, string> = {
      verify: "inacessível", dedup: "repetido", cluster: "duplicado", date_window: "antigo", date_review: "antigo",
      categorize: "descartado", scoring_pool: "score", post_select: "score", gate1: "cortado",
    };
    for (const [stage, word] of Object.entries(expected)) {
      assert.equal(exitWord({url: "u", outcome: "dropped", exit_stage: stage}), word, stage);
    }
  });
  it("toda etapa de saída possível do funil tem palavra (nenhuma cai em desconhecido)", () => {
    for (const stage of FUNNEL_STAGES.slice(1)) assert.ok(EXIT_STAGE_WORD[stage.id], `sem palavra para ${stage.id}`);
  });
  it("sem registro, etapa desconhecida ou saída nula = desconhecido; aprovado no gate 1 e fora = removido", () => {
    assert.equal(exitWord(undefined), "desconhecido");
    assert.equal(exitWord({url: "u", outcome: "dropped", exit_stage: "etapa-nova"}), "desconhecido");
    assert.equal(exitWord({url: "u", outcome: "dropped", exit_stage: null}), "desconhecido");
    assert.equal(exitWord({url: "u", outcome: "approved", exit_stage: null}), "removido");
  });
});

describe("Status Entrou/Saiu #14615", () => {
  it("Entrou traduz o destino em seção do leitor", () => {
    assert.equal(sectionLabel("D2"), "DESTAQUE");
    assert.equal(sectionLabel("D1, radar"), "DESTAQUE, RADAR");
    assert.equal(sectionLabel("use_melhor"), "USE MELHOR");
    assert.equal(sectionLabel("lancamento"), "LANÇAMENTOS");
    assert.equal(sectionLabel("LANÇAMENTOS"), "LANÇAMENTOS");
    assert.equal(consensusStatus(group({destino: "RADAR"}), {status: "missing"}), "Entrou (RADAR)");
  });
  it("Saiu usa o funil com a mesma chave de URL da auditoria (http/https, barra final)", () => {
    const f = funnel([{url: "http://a.test/x/", outcome: "dropped", exit_stage: "verify", reason: "403"}]);
    assert.equal(consensusStatus(group(), f, joinKey), "Saiu: inacessível");
  });
  it("grupo com várias URLs: prefere o melhor link; sem ele, a saída mais adiantada", () => {
    const g = group({url: "https://a.test/x", urls: ["https://a.test/x", "https://b.test/y", "https://c.test/z"]});
    const withBest = funnel([
      {url: "https://b.test/y", outcome: "dropped", exit_stage: "gate1"},
      {url: "https://a.test/x", outcome: "dropped", exit_stage: "dedup"},
    ]);
    assert.equal(consensusStatus(g, withBest, joinKey), "Saiu: repetido");
    const noBest = funnel([
      {url: "https://c.test/z", outcome: "dropped", exit_stage: "dedup"},
      {url: "https://b.test/y", outcome: "dropped", exit_stage: "finalize"},
    ]);
    assert.equal(consensusStatus(g, noBest, joinKey), "Saiu: score");
  });
  it("URL fora do funil = Saiu: desconhecido, sem aviso (o funil foi lido)", () => {
    const text = renderNewsletterConsensusSummary([group()], funnel([{url: "https://z.test/", exit_stage: "dedup"}]), joinKey).join("\n");
    assert.match(text, /\| Assunto \| Newsletters \| Score \| Status \|/);
    assert.match(text, /\| Assunto \| A, B \| 80 \| Saiu: desconhecido \|/);
    assert.doesNotMatch(text, /Funil do Stage 1/);
  });
  it("funil ausente: tudo fora sai desconhecido e o bloco avisa", () => {
    const text = renderNewsletterConsensusSummary([group(), group({title: "Outro", url: "https://o.test/", destino: "D1"})],
      {status: "missing"}, joinKey).join("\n");
    assert.match(text, /\| Assunto \| A, B \| 80 \| Saiu: desconhecido \|/);
    assert.match(text, /\| Outro \| A, B \| 80 \| Entrou \(DESTAQUE\) \|/);
    assert.match(text, /⚠️ Funil do Stage 1 ausente/);
    // Linha em branco antes do aviso: colado na tabela, o GFM o leria como linha da tabela.
    const lines = text.split("\n"); const w = lines.findIndex((l) => l.startsWith("⚠️ Funil"));
    assert.equal(lines[w - 1], "");
  });
  it("sem nenhum grupo, o 'Nenhum assunto' sai separado da tabela por linha em branco", () => {
    const lines = renderNewsletterConsensusSummary([]);
    const n = lines.findIndex((l) => l.startsWith("Nenhum assunto"));
    assert.ok(n > 0);
    assert.equal(lines[n - 1], "");
  });
  it("sem nenhum item fora da edição, funil ausente não gera aviso", () => {
    const text = renderNewsletterConsensusSummary([group({destino: "RADAR"})], {status: "missing"}).join("\n");
    assert.doesNotMatch(text, /Funil do Stage 1/);
  });
});

describe("readConsensusFunnel #14615 (fail-soft)", () => {
  const dir = mkdtempSync(join(tmpdir(), "funnel-14615-"));
  it("arquivo ausente → missing", () => {
    assert.deepEqual(readConsensusFunnel(join(dir, "nao-existe.json")), {status: "missing"});
  });
  it("JSON quebrado ou sem items[] → invalid, sem lançar; o resumo avisa 'ilegível'", () => {
    const broken = join(dir, "broken.json");
    writeFileSync(broken, "{ nao é json");
    const r = readConsensusFunnel(broken);
    assert.equal(r.status, "invalid");
    assert.match(renderNewsletterConsensusSummary([group()], r).join("\n"), /⚠️ Funil do Stage 1 ilegível.*Saiu: desconhecido|Saiu: desconhecido[\s\S]*⚠️ Funil do Stage 1 ilegível/);
    const noItems = join(dir, "noitems.json");
    writeFileSync(noItems, JSON.stringify({schema_version: 1}));
    assert.deepEqual(readConsensusFunnel(noItems), {status: "invalid", detail: "sem items[]"});
  });
  it("funil real → ok com os items", () => {
    const ok = join(dir, "ok.json");
    writeFileSync(ok, JSON.stringify({items: [{url: "https://a.test/x", outcome: "dropped", exit_stage: "cluster", reason: "cluster: x"}]}));
    const r = readConsensusFunnel(ok);
    assert.equal(r.status, "ok");
    assert.equal(consensusStatus(group(), r, joinKey), "Saiu: duplicado");
  });
});
