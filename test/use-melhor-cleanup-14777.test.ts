/**
 * #14777 — resíduos do #14718 (USE MELHOR sem tempo estimado) e do #14720
 * (capa do 4º post em português), achados no review da PR #14750:
 *   1. os estimadores de tempo (`estimateUseMelhorTempo*`, `normalizeDashToParens`,
 *      `countTutorialSteps`...) ficaram sem chamador e saíram;
 *   2. o check que acusa tempo AINDA presente ganhou o nome que diz isso
 *      (`checkUseMelhorSemTempo`, id `use-melhor-sem-tempo`); o nome antigo saiu
 *      sem alias (o knip barra export duplicado);
 *   3. a tradução da capa que não cabe no card não é gravada (o Stage 3 pularia
 *      o carrossel inteiro);
 *   4. o `move-pool-item` separa o link com a URL inteira, parênteses no path
 *      incluídos, antes de tirar o tempo da 1ª linha.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as curation from "../scripts/lib/use-melhor-curation.ts";
import {
  splitInlineLinkLine,
} from "../scripts/lib/lint-checks/use-melhor-tempo.ts";
import * as useMelhorTempo from "../scripts/lib/lint-checks/use-melhor-tempo.ts";
import { getRulesForStage } from "../scripts/lib/invariant-checks/index.ts";
import {
  USE_MELHOR_COVER_TITLE_MAX_CHARS,
  ensureUseMelhorCoverTitlePt,
  useMelhorCoverTitleFits,
} from "../scripts/lib/use-melhor-cover-title-pt.ts";
import { readUseMelhorPostState } from "../scripts/lib/use-melhor-post.ts";
import { moveItemInReviewedMd } from "../scripts/move-pool-item.ts";

describe("#14777 item 1: estimadores de tempo do USE MELHOR removidos", () => {
  it("use-melhor-curation não exporta mais nenhum estimador de tempo", () => {
    const gone = [
      "estimateUseMelhorTempo",
      "estimateUseMelhorTempoDetailed",
      "estimateUseMelhorTempoTitleHeuristic",
      "normalizeDashToParens",
      "countTutorialSteps",
      "roundToReadingMinutesBucket",
      "extractPlainTextFromHtml",
      "extractYoutubeLengthSeconds",
      "isEnglishBody",
    ];
    for (const name of gone) {
      assert.equal(name in curation, false, `${name} deveria ter saído (sem chamador desde o #14718)`);
    }
    // O que a curadoria ainda usa continua lá.
    assert.equal(typeof curation.isTutorialAcademy, "function");
  });
});

describe("#14777 item 2: o nome do check diz o que ele checa", () => {
  const MD = "**🛠️ USE MELHOR**\n\n**[Guia](https://example.com/g)** Passo a passo. (5 min)\n\n---\n";

  it("checkUseMelhorSemTempo acusa o item que ainda mostra tempo; o nome antigo não é mais exportado", () => {
    const r = useMelhorTempo.checkUseMelhorSemTempo(MD);
    assert.equal(r.ok, false);
    assert.equal(r.errors.length, 1);
    assert.equal("checkUseMelhorTempo" in useMelhorTempo, false);
  });

  it("o invariante do Stage 4 tem o id novo e o antigo não está mais registrado", () => {
    const ids = getRulesForStage(4).map((r) => r.id);
    assert.ok(ids.includes("use-melhor-sem-tempo"));
    assert.ok(!ids.includes("use-melhor-tempo"));
  });
});

describe("#14777 item 3: tradução da capa que não cabe não é gravada", () => {
  const URL = "https://help.openai.com/en/articles/1-getting-started-with-your-dot";
  const EN = "Getting started with your dot";

  function edition(): string {
    const dir = mkdtempSync(join(tmpdir(), "um-cover-fit-14777-"));
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "02-reviewed.md"), `**🛠️ USE MELHOR**\n\n**[${EN}](${URL})**\nGuia.\n\n---\n`, "utf8");
    writeFileSync(join(dir, "_internal", "01-approved.json"), JSON.stringify({ use_melhor: [{ url: URL, title: EN, score: 60 }] }));
    const state = { enabled: true, time: "12:00", item: { url: URL, title: EN, summary: "Set up your dot.", score: 60 }, generated_at: "2026-12-04T00:00:00Z" };
    writeFileSync(join(dir, "_internal", "use-melhor-post.json"), JSON.stringify(state, null, 2));
    return dir;
  }

  it("título curto cabe; acima do teto de caracteres não cabe", () => {
    assert.equal(useMelhorCoverTitleFits("Como começar a usar o seu dot no ChatGPT"), true);
    const long = "Como começar a usar o seu novo assistente de programação com agentes paralelos em projetos grandes";
    assert.ok(long.length > USE_MELHOR_COVER_TITLE_MAX_CHARS);
    assert.equal(useMelhorCoverTitleFits(long), false);
  });

  it("tradução longa (que o validador da Stack aceitaria, ≤120) vira failed e não toca o estado", () => {
    const dir = edition();
    try {
      const before = readFileSync(join(dir, "_internal", "use-melhor-post.json"), "utf8");
      const long = "Como começar a usar o seu novo assistente de programação com agentes paralelos em projetos grandes e antigos";
      assert.ok(long.length <= 120 && long.length > USE_MELHOR_COVER_TITLE_MAX_CHARS);
      const out = ensureUseMelhorCoverTitlePt(dir, () => long);
      assert.equal(out.status, "failed");
      assert.match((out as { reason: string }).reason, /não cabe na capa/);
      assert.equal(readFileSync(join(dir, "_internal", "use-melhor-post.json"), "utf8"), before);
      assert.equal(readUseMelhorPostState(dir)!.item!.cover_title, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tradução que cabe segue gravada", () => {
    const dir = edition();
    try {
      const out = ensureUseMelhorCoverTitlePt(dir, () => "Como começar a usar o seu dot");
      assert.equal(out.status, "translated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#14777 item 4: move-pool-item com URL de parênteses no path", () => {
  it("splitInlineLinkLine mantém a URL inteira no link", () => {
    const line = "**[GPT-4](https://en.wikipedia.org/wiki/GPT-4_(model))** Verbete. (5 min)";
    assert.deepEqual(splitInlineLinkLine(line), {
      link: "**[GPT-4](https://en.wikipedia.org/wiki/GPT-4_(model))**",
      rest: " Verbete. (5 min)",
    });
    assert.equal(splitInlineLinkLine("Texto sem link"), null);
  });

  function md(url: string, desc: string): string {
    return [
      "**🛠️ USE MELHOR**",
      "",
      "**[Guia](https://exemplo.com/guia)** Guia de uso.",
      "",
      "---",
      "",
      "**📡 RADAR**",
      "",
      `**[Item](${url})** ${desc}`,
      "",
      "**[Outro](https://exemplo.com/outro)** Outro item.",
      "",
      "---",
      "",
    ].join("\n");
  }

  it("URL com (5min) no path: o tempo sai da descrição e a URL fica intacta", () => {
    // Antes: `\]\([^)]*\)` parava no 1º `)` da URL e o strip comia o `(5min)` do path.
    const url = "https://exemplo.org/wiki/Palestra_(x)/(5min)";
    const r = moveItemInReviewedMd(md(url, "Uma palestra curta. (12 min)"), url, "use_melhor");
    assert.equal(r.tempo_removed, true);
    assert.ok(r.md.includes(`**[Item](${url})** Uma palestra curta.`), r.md);
    assert.ok(!r.md.includes("12 min"));
  });

  it("URL da Wikipedia com (model) e descrição sem tempo: nada muda na linha", () => {
    const url = "https://en.wikipedia.org/wiki/GPT-4_(model)";
    const r = moveItemInReviewedMd(md(url, "Verbete do modelo."), url, "use_melhor");
    assert.equal(r.tempo_removed, false);
    assert.ok(r.md.includes(`**[Item](${url})** Verbete do modelo.`), r.md);
  });
});
