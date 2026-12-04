import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyNewsletterDiff } from "../scripts/derive-editor-requests.ts";

// #14735: 4 dos 5 "link-swap" da janela 261126..261204 eram artefato do parser.
// Fixtures reduzidas dos snapshots reais (stage2-post-gate → stage4-post-gate);
// data/ não está disponível no CI.

const item = (title: string, url: string, desc: string, trailing = "  ") => `**[${title}](${url})**${trailing}\n${desc}`;
const medgemma = item("Introducing MedGemma 2", "https://blog.google/innovation-and-ai/technology/health/medgemma-2/", "Google lança o MedGemma 2.");
const googlebook = item("Googlebook December update", "https://blog.google/products-and-platforms/devices/googlebook/december-2026-update/", "Atualização do Googlebook.");
const claudeAws = item("Run Claude on premises", "https://claude.com/resources/articles/run-claude-on-premises-via-AWS-AI-factories", "Claude no data center.");
const eia = "**É IA?**\n\nNavio de manutenção.\n\n---\n";

describe("#14735 — cabeçalho LANÇAMENTO no singular não vira link-swap", () => {
  it("261204: LANÇAMENTOS (3 itens) → LANÇAMENTO (1 item) é corte de 2, não link-swap nem bucket-move", () => {
    const before = ["**🚀 LANÇAMENTOS**", "", medgemma, "", googlebook, "", claudeAws, "", "---", "", eia].join("\n");
    const after = ["**🚀 LANÇAMENTO**", "", medgemma, "", "---", "", eia].join("\n");
    const out = classifyNewsletterDiff(before, after);
    assert.ok(out.every((r) => r.request_type !== "link-swap"), JSON.stringify(out));
    assert.ok(out.every((r) => r.request_type !== "bucket-move"), JSON.stringify(out));
    const cut = out.find((r) => r.request_type === "pool-cut");
    assert.ok(cut, JSON.stringify(out));
    assert.equal(cut.target, "lancamentos");
    assert.equal(cut.context?.items_removed, 2);
  });

  it("só a pluralização do cabeçalho mudou (mesmo item): nada a reportar", () => {
    const before = ["**🚀 LANÇAMENTOS**", "", medgemma, "", "---", ""].join("\n");
    const after = ["**🚀 LANÇAMENTO**", "", medgemma, "", "---", ""].join("\n");
    assert.deepEqual(classifyNewsletterDiff(before, after), []);
  });

  it("VÍDEOS → VÍDEO com o mesmo item também não gera pedido", () => {
    const v = item("Vídeo", "https://www.youtube.com/watch?v=abc", "Descrição.");
    const before = ["**📺 VÍDEOS**", "", v, "", "---", ""].join("\n");
    const after = ["**📺 VÍDEO**", "", v, "", "---", ""].join("\n");
    assert.deepEqual(classifyNewsletterDiff(before, after), []);
  });
});

describe("#14735 — espaço no fim da linha do título não é troca de link", () => {
  const title = "**[Você usa IA no currículo? A empresa também usa](https://exame.com/bussola/com-empresas-e-candidatos-usando-ia-o-que-muda-no-processo-seletivo/)**";
  const d3 = (titleLine: string, why: string) =>
    ["**DESTAQUE 3 | 💼 TRABALHO**", "", titleLine, "", "Corpo do destaque que não mudou.", "", "Por que isso importa:", why, "", "---", ""].join("\n");

  it("261130: título perde o `  ` final e o parágrafo do porquê é reescrito → lead-rewrite, não link-swap", () => {
    const out = classifyNewsletterDiff(
      d3(`${title}  `, "Ser rápido não diferencia mais ninguém."),
      d3(title, "Rapidez deixa de diferenciar alguém."),
    );
    assert.deepEqual(out.map((r) => [r.target, r.request_type]), [["d3", "lead-rewrite"]]);
  });

  it("só o `  ` final mudou: nenhum pedido", () => {
    assert.deepEqual(classifyNewsletterDiff(d3(`${title}  `, "Igual."), d3(title, "Igual.")), []);
  });

  it("troca de fonte real no destaque continua link-swap (261201)", () => {
    const before = d3("**[Regras do TSE](https://operamundi.uol.com.br/brasil/regras-tse/)**", "x");
    const after = d3("**[Regras do TSE](https://www.agencialupa.org/reportagem/2026/11/27/vigia-regras-do-tse/)**", "x");
    const aliases = new Map([["agencialupa.org/reportagem/2026/11/27/vigia-regras-do-tse", "operamundi.uol.com.br/brasil/regras-tse"]]);
    const out = classifyNewsletterDiff(before, after, aliases);
    assert.deepEqual(out.map((r) => r.request_type), ["link-swap"]);
  });
});
