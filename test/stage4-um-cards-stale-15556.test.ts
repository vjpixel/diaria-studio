/**
 * test/stage4-um-cards-stale-15556.test.ts (#15556)
 *
 * Edição 261214: o editor pediu, no gate da Etapa 4, instruções extras no
 * `## um` (4º post, USE MELHOR). O texto foi aplicado em `03-social.md`, o
 * humanizador foi selado e o preview social re-renderizado, mas os cards
 * `04-um-carousel-*-4x5.jpg` seguiram com o texto antigo: a receita de
 * re-render (M) só rodava `render-social-html.ts`, que lê as URLs já
 * publicadas, e o aviso `use-melhor-carousel-stale` culpava só a fonte
 * Georgia ausente, não a edição no gate.
 *
 * Conserto travado aqui:
 *  1. a invariante acusa o `## um` editado depois do último render, com a
 *     causa "editado no gate" e o re-render no conserto, e para de acusar
 *     assim que os cards são regerados;
 *  2. a receita M (re-render do social) roda `gen-carousel-cards.ts` e
 *     `upload-images-public.ts --mode social` ANTES de `render-social-html.ts`,
 *     e a receita J (reescrever o social) aponta para ela.
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

import { writeUseMelhorPostState, type UseMelhorPostConfigState } from "../scripts/lib/use-melhor-post.ts";
import { useMelhorSlideFilename } from "../scripts/lib/use-melhor-carousel.ts";
import { genCarouselCards, type RenderUseMelhorSlidesFn } from "../scripts/gen-carousel-cards.ts";
import { checkUseMelhorCarouselStaleAtGate } from "../scripts/lib/invariant-checks/stage-4.ts";

const ON: UseMelhorPostConfigState = { enabled: true, time: "07:45" };

const P = (s: string) => `${s} **Trecho curto em negrito.** Fim do parágrafo.`;
const TEXTO_D = [P("Primeiro parágrafo do destaque."), P("Segundo parágrafo."), P("Terceiro parágrafo."), "#IA"].join("\n\n");
const TEXTO_UM = [P("Como personalizar o assistente."), P("Escolha o tom das respostas."), "#IA"].join("\n\n");
// Pedido do editor no gate: instruções extras, que viram um parágrafo (e um slide) a mais.
const TEXTO_UM_EDITADO = [
  P("Como personalizar o assistente."),
  P("Escolha o tom das respostas."),
  P("Escreva instruções permanentes no menu Personalização."),
  "#IA",
].join("\n\n");

const APPROVED = {
  highlights: [{}, {}, {}],
  use_melhor: [{ url: "https://fast.com/b", title: "Guia B", summary: "Resumo B", score: 83 }],
};

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function socialMd(um: string): string {
  return ["# Social", "", "## d1", "", TEXTO_D, "", "## d2", "", TEXTO_D, "", "## d3", "", TEXTO_D, "", "## um", "", um, ""].join("\n");
}

const fakeRenderD = async (_t: string, outPaths: Record<string, string>) => {
  for (const p of Object.values(outPaths)) writeFileSync(p, "x");
  return outPaths as never;
};

const renderedSlots: string[][] = [];
const writingRenderUm: RenderUseMelhorSlidesFn = async (d, slides) => {
  renderedSlots.push(slides.map((s) => s.slot));
  return slides.map((s) => {
    const p = join(d, useMelhorSlideFilename(s.slot));
    writeFileSync(p, `render-${s.slot}`);
    return p;
  });
};

async function editionWithCards(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "diaria-15556-"));
  dirs.push(dir);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "_internal", "01-approved-capped.json"), JSON.stringify(APPROVED));
  writeFileSync(join(dir, "03-social.md"), socialMd(TEXTO_UM), "utf8");
  writeUseMelhorPostState(dir, {
    enabled: true,
    time: "07:45",
    item: { url: "https://fast.com/b", title: "Guia B", summary: "", score: 83 },
    generated_at: "x",
  });
  await genCarouselCards(dir, { render: fakeRenderD, useMelhorConfig: ON, renderUseMelhor: writingRenderUm });
  return dir;
}

describe("#15556: `## um` editado no gate deixa os cards velhos", () => {
  it("REGRESSÃO: alterar `## um` → invariante acusa os cards defasados, com a causa do gate e o re-render", async () => {
    const dir = await editionWithCards();
    assert.deepEqual(checkUseMelhorCarouselStaleAtGate(dir, ON), [], "recém-gerado: em dia");

    // O ajuste do editor no gate (receita J): só o texto muda.
    writeFileSync(join(dir, "03-social.md"), socialMd(TEXTO_UM_EDITADO), "utf8");

    const v = checkUseMelhorCarouselStaleAtGate(dir, ON);
    assert.equal(v.length, 1);
    assert.equal(v[0].rule, "use-melhor-carousel-stale");
    assert.match(v[0].message, /editado no gate/, "a causa do 261214 precisa aparecer, não só a Georgia");
    assert.match(v[0].message, /#15556/);
    assert.match(v[0].message, /gen-carousel-cards\.ts --edition-dir/);
    assert.match(v[0].message, /upload-images-public\.ts --edition-dir .* --mode social/);
    assert.match(v[0].message, /re-render do preview social/);
  });

  it("depois de regerar os cards (gen-carousel-cards) a invariante para de acusar, e o slide novo existe", async () => {
    const dir = await editionWithCards();
    writeFileSync(join(dir, "03-social.md"), socialMd(TEXTO_UM_EDITADO), "utf8");
    assert.equal(checkUseMelhorCarouselStaleAtGate(dir, ON).length, 1);

    renderedSlots.length = 0;
    await genCarouselCards(dir, { render: fakeRenderD, useMelhorConfig: ON, renderUseMelhor: writingRenderUm });

    assert.deepEqual(checkUseMelhorCarouselStaleAtGate(dir, ON), []);
    assert.equal(renderedSlots.length, 1, "só o 4º post foi re-renderizado");
    assert.ok(renderedSlots[0].includes("p3"), "o parágrafo novo vira o slide p3");
  });
});

describe("#15556: receitas do gate regeram os cards antes do re-render social", () => {
  const recipes = readFileSync(resolve(import.meta.dirname, "..", "context", "stage-4-gate-receitas.md"), "utf8");

  function section(letter: string): string {
    const start = recipes.indexOf(`\n## ${letter}. `);
    assert.ok(start >= 0, `receita ${letter} não encontrada`);
    const next = recipes.indexOf("\n## ", start + 1);
    return recipes.slice(start, next === -1 ? undefined : next);
  }

  it("receita M: gen-carousel-cards + upload --mode social ANTES de render-social-html", () => {
    const m = section("M");
    const gen = m.indexOf("scripts/gen-carousel-cards.ts --edition-dir {EDITION_DIR}/");
    const upload = m.indexOf("scripts/upload-images-public.ts --edition-dir {EDITION_DIR}/ --mode social");
    const render = m.indexOf("scripts/render-social-html.ts");
    assert.ok(gen >= 0, "receita M sem gen-carousel-cards");
    assert.ok(upload >= 0, "receita M sem upload --mode social");
    assert.ok(render >= 0, "receita M sem render-social-html");
    assert.ok(gen < upload && upload < render, "ordem: gen → upload → render");
  });

  it("receita J aponta para a receita M como o passo que regera os cards", () => {
    const j = section("J");
    assert.match(j, /receita M, que regera e sobe os cards de `## um`\/`## d\{N\}-cards`, #15556/);
  });
});
