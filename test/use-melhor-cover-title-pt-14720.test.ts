/**
 * #14720 — regressão: a capa do carrossel do 4º post (USE MELHOR) saía em
 * inglês quando a fonte era gringa ("Getting started with your dot", edição
 * 261204); só o `cover_title` manual corrigia. Agora a pipeline traduz o
 * título automático (`ensureUseMelhorCoverTitlePt`), a resolução da capa
 * (geração, carimbo, legenda) usa a tradução, e o Stage 4 avisa capa em inglês.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  USE_MELHOR_COVER_TITLE_AUTO_PT,
  resolveUseMelhorCoverTitle,
  readUseMelhorPostState,
  type UseMelhorCandidate,
} from "../scripts/lib/use-melhor-post.ts";
import {
  agentUseMelhorCoverTitleTranslator,
  ensureUseMelhorCoverTitlePt,
  useMelhorCoverTitleNeedsPt,
} from "../scripts/lib/use-melhor-cover-title-pt.ts";
import { useMelhorCoverTitleDrift } from "../scripts/lib/use-melhor-carousel.ts";
import { checkUseMelhorCoverTitlePt } from "../scripts/lib/invariant-checks/stage-4/use-melhor.ts";

const URL = "https://help.openai.com/en/articles/20001530-getting-started-with-your-dot";
const EN = "Getting started with your dot";
const PT = "Como começar a usar o seu dot no ChatGPT";
const ON = { enabled: true, time: "12:00" };

function reviewed(title: string): string {
  return `**🛠️ USE MELHOR**\n\n**[${title}](${URL})**\nGuia de configuração do dot.\n\n---\n`;
}

function edition(item: Partial<UseMelhorCandidate> = {}, reviewedTitle = EN): string {
  const dir = mkdtempSync(join(tmpdir(), "um-cover-pt-14720-"));
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), reviewed(reviewedTitle), "utf8");
  writeFileSync(
    join(dir, "_internal", "01-approved.json"),
    JSON.stringify({ use_melhor: [{ url: URL, title: EN, summary: "Learn how to set up your dot.", score: 68 }] }),
  );
  const state = {
    enabled: true,
    time: "12:00",
    item: { url: URL, title: EN, summary: "Learn how to set up your dot.", score: 68, ...item },
    generated_at: "2026-12-03T00:00:00Z",
  };
  writeFileSync(join(dir, "_internal", "use-melhor-post.json"), JSON.stringify(state, null, 2));
  return dir;
}

function ctx(dir: string) {
  return {
    reviewedMd: readFileSync(join(dir, "02-reviewed.md"), "utf8"),
    approved: JSON.parse(readFileSync(join(dir, "_internal", "01-approved.json"), "utf8")),
  };
}

describe("ensureUseMelhorCoverTitlePt (#14720)", () => {
  it("título automático em inglês → traduz, grava auto-pt e a capa resolve em português", () => {
    const dir = edition();
    try {
      const calls: string[] = [];
      const out = ensureUseMelhorCoverTitlePt(dir, (i) => {
        calls.push(i.title);
        return PT;
      });
      assert.equal(out.status, "translated");
      assert.deepEqual(calls, [EN]);
      const item = readUseMelhorPostState(dir)!.item!;
      assert.equal(item.cover_title, PT);
      assert.equal(item.cover_title_source, USE_MELHOR_COVER_TITLE_AUTO_PT);
      assert.equal(item.cover_title_from, EN);
      assert.equal(resolveUseMelhorCoverTitle(item, ctx(dir)), PT);
      // Carimbo do Stage 3 gravado com a capa traduzida não fica "defasado" (#9630/#9635).
      assert.equal(useMelhorCoverTitleDrift({ hash: "h", slots: ["um_carousel_cover"], cover_title: PT }, resolveUseMelhorCoverTitle(item, ctx(dir))), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("segunda execução reaproveita a tradução (não chama o agente de novo)", () => {
    const dir = edition({ cover_title: PT, cover_title_source: USE_MELHOR_COVER_TITLE_AUTO_PT, cover_title_from: EN });
    try {
      const out = ensureUseMelhorCoverTitlePt(dir, () => {
        throw new Error("não devia chamar");
      });
      assert.deepEqual(out, { status: "cached", title: PT });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cover_title manual do editor nunca é tocado", () => {
    const dir = edition({ cover_title: "Meu título à mão" });
    try {
      const out = ensureUseMelhorCoverTitlePt(dir, () => {
        throw new Error("não devia chamar");
      });
      assert.deepEqual(out, { status: "manual", title: "Meu título à mão" });
      assert.equal(readUseMelhorPostState(dir)!.item!.cover_title, "Meu título à mão");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("título já em português (editor traduziu no gate) → nada a traduzir", () => {
    const dir = edition({}, "Como começar com o seu dot");
    try {
      const out = ensureUseMelhorCoverTitlePt(dir, () => {
        throw new Error("não devia chamar");
      });
      assert.equal(out.status, "already-pt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tradução que falha é fail-soft: estado intacto, motivo devolvido", () => {
    const dir = edition();
    try {
      const before = readFileSync(join(dir, "_internal", "use-melhor-post.json"), "utf8");
      const out = ensureUseMelhorCoverTitlePt(dir, () => {
        throw new Error("timeout");
      });
      assert.equal(out.status, "failed");
      assert.equal(readFileSync(join(dir, "_internal", "use-melhor-post.json"), "utf8"), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tradução que volta em inglês é recusada", () => {
    const dir = edition();
    try {
      const out = ensureUseMelhorCoverTitlePt(dir, () => "Getting started with the dot");
      assert.equal(out.status, "failed");
      assert.equal(readUseMelhorPostState(dir)!.item!.cover_title, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveUseMelhorCoverTitle com auto-pt (#14720)", () => {
  const base: UseMelhorCandidate = { url: URL, title: EN, summary: "s", score: 1 };

  it("tradução velha não vale quando o título automático mudou (editor reescreveu no gate)", () => {
    const item = { ...base, cover_title: PT, cover_title_source: USE_MELHOR_COVER_TITLE_AUTO_PT, cover_title_from: EN };
    const novo = "Primeiros passos com o seu dot";
    assert.equal(resolveUseMelhorCoverTitle(item, { reviewedMd: reviewed(novo), approved: null }), novo);
  });

  it("cover_title sem marca auto-pt continua sendo manual (compat #9600)", () => {
    assert.equal(resolveUseMelhorCoverTitle({ ...base, cover_title: "Manual" }, { reviewedMd: reviewed(EN), approved: null }), "Manual");
  });

  it("useMelhorCoverTitleNeedsPt: inglês e nome solto vão à tradução; português não", () => {
    assert.equal(useMelhorCoverTitleNeedsPt(EN), true);
    assert.equal(useMelhorCoverTitleNeedsPt("Claude Cowork"), true);
    assert.equal(useMelhorCoverTitleNeedsPt(PT), false);
  });
});

describe("agentUseMelhorCoverTitleTranslator (#14720)", () => {
  it("usa o agente stack-title-translator sem ferramentas e devolve o título da resposta", () => {
    let seenTools: unknown;
    const translate = agentUseMelhorCoverTitleTranslator({
      rootDir: "/nao-usado",
      agentMarkdown: "---\nname: stack-title-translator\nmodel: claude-opus-5-5\neffort: low\n---\nTraduza.",
      call: (prompt, opts) => {
        seenTools = opts.tools;
        assert.match(prompt, /Getting started with your dot/);
        return JSON.stringify({ items: [{ url: URL, titlePt: PT }] });
      },
    });
    assert.equal(translate({ url: URL, title: EN, body: "" }), PT);
    assert.deepEqual(seenTools, []);
  });
});

describe("invariante use-melhor-cover-title-en (#14720)", () => {
  it("capa em inglês → warning", () => {
    const dir = edition();
    try {
      const v = checkUseMelhorCoverTitlePt(dir, ON);
      assert.equal(v.length, 1);
      assert.equal(v[0].rule, "use-melhor-cover-title-en");
      assert.equal(v[0].severity, "warning");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("capa traduzida → sem violação; 4º post desligado → sem violação", () => {
    const dir = edition({ cover_title: PT, cover_title_source: USE_MELHOR_COVER_TITLE_AUTO_PT, cover_title_from: EN });
    const off = edition();
    try {
      assert.deepEqual(checkUseMelhorCoverTitlePt(dir, ON), []);
      assert.deepEqual(checkUseMelhorCoverTitlePt(off, { enabled: false, time: null, reason: "off" }), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(off, { recursive: true, force: true });
    }
  });
});
