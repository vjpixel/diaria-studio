/**
 * #15692 — na 261216 o RADAR trouxe "Nano Banana, Google DeepMind"
 * (deepmind.google/models/nano-banana/), página genérica da família, com a
 * versão só no resumo; o Nano Banana 3 tinha sido o D1 de 261209. Títulos,
 * URLs e resumos abaixo são os reais.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkStoryTwiceInEdition } from "../scripts/lib/invariant-checks/stage-4.ts";
import { findStoryTwice, type PastStoryItem, type StoryItem } from "../scripts/lib/story-twice-in-edition.ts";

const D1_261209: PastStoryItem = {
  aammdd: "261209",
  highlight: true,
  label: "D1",
  title: "Google lança Nano Banana 3 e edita só o objeto",
  url: "https://blog.google/innovation-and-ai/models-and-research/gemini-models/nano-banana-3/",
  summary:
    "No Nano Banana 3, novo modelo de imagem do Google, basta tocar em um objeto da foto para editar só ele, sem mexer no resto da cena.",
};

const NANO_RADAR: StoryItem = {
  label: "RADAR",
  title: "Nano Banana, Google DeepMind",
  url: "https://deepmind.google/models/nano-banana/",
  summary:
    "Página do Google DeepMind com a família de modelos de imagem baseados no Gemini: Nano Banana 3, que o Google chama de seu modelo de imagem mais preciso, o 2.1, com edição por máscara, e o 2 Lite, de menor custo.",
};

const D1_261216: StoryItem = {
  label: "D1",
  title: "Claude cria widgets para a tela do celular",
  url: "https://www.anthropic.com/news/widgets",
  summary: "A Anthropic liberou widgets em beta.",
};

test("regressão #15692: página genérica da família com a versão só no resumo acusa o D1 passado", () => {
  const w = findStoryTwice([D1_261216], [NANO_RADAR], [D1_261209]);
  assert.equal(w.length, 1);
  assert.equal(w[0].scope, "past");
  assert.equal(w[0].item_url, NANO_RADAR.url);
  assert.equal(w[0].matched_edition, "261209");
  assert.match(w[0].signal, /banana 3/);
});

test("sem o resumo o item não é acusado (a versão é o sinal)", () => {
  const w = findStoryTwice([D1_261216], [{ ...NANO_RADAR, summary: undefined }], [D1_261209]);
  assert.deepEqual(w, []);
});

test("resumo que cita só outra versão da família não acusa", () => {
  const w = findStoryTwice(
    [D1_261216],
    [{ ...NANO_RADAR, summary: "Página da família: Nano Banana 2.1, com edição por máscara, e o 2 Lite, de menor custo." }],
    [D1_261209],
  );
  assert.deepEqual(w, []);
});

test("item sem relação com o produto não é acusado, mesmo com resumo", () => {
  const w = findStoryTwice(
    [D1_261216],
    [
      {
        label: "RADAR",
        title: "Escala 5x2: Varejo usa inteligência artificial para organizar nova jornada",
        url: "https://www.cnnbrasil.com.br/economia/money/negocios/escala-5x2/",
        summary: "A Lojas Marisa usa ferramentas de IA para montar uma escala por fluxo de cada loja. Banana 3 caixas por loja.",
      },
    ],
    [D1_261209],
  );
  assert.deepEqual(w, []);
});

test("matéria que só cita o produto (título longo, muitos termos) não é página da família", () => {
  const w = findStoryTwice(
    [D1_261216],
    [
      {
        label: "RADAR",
        title: "Fotógrafos testam o Nano Banana contra retoques profissionais em campanhas de moda",
        url: "https://exemplo.com.br/fotografos-testam-nano-banana-contra-retoques-profissionais-moda",
        summary: "O teste usou o Nano Banana 3 e três editores humanos.",
      },
    ],
    [D1_261209],
  );
  assert.deepEqual(w, []);
});

test("título com outra versão do produto é outro fato, não a página genérica", () => {
  const w = findStoryTwice(
    [D1_261216],
    [{ ...NANO_RADAR, title: "Nano Banana 2.1", url: "https://deepmind.google/models/nano-banana-2-1/" }],
    [D1_261209],
  );
  assert.deepEqual(w, []);
});

test("#15692: armado no fluxo real do Stage 4 — o D1 de 261209 está 5 edições atrás de 261216", () => {
  const root = mkdtempSync(join(tmpdir(), "family-15692-"));
  try {
    const mk = (aammdd: string, md: string) => {
      const dir = join(root, "2612", aammdd);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "02-reviewed.md"), md);
      return dir;
    };
    mk(
      "261209",
      `**DESTAQUE 1 | 🚀 LANÇAMENTO**\n\n**[${D1_261209.title}](${D1_261209.url})**\n\n${D1_261209.summary}\n\nPor que isso importa:\n\nEdição de imagem por objeto.\n\n---\n`,
    );
    for (const [i, d] of ["261210", "261211", "261214", "261215"].entries()) {
      mk(
        d,
        `**DESTAQUE 1 | 🛡️ SEGURANÇA**\n\n**[Assunto sem relação número ${i}](https://exemplo.com/a-${i})**\n\nTexto sem relação.\n\nPor que isso importa:\n\nNada a ver.\n\n---\n`,
      );
    }
    const cur = mk(
      "261216",
      `**📡 RADAR**\n\n**[${NANO_RADAR.title}](${NANO_RADAR.url})**  \n${NANO_RADAR.summary}\n\n---\n`,
    );
    const v = checkStoryTwiceInEdition(cur, root);
    assert.equal(v.length, 1, v.map((x) => x.message).join("\n"));
    assert.equal(v[0].severity, "warning");
    assert.equal(v[0].rule, "story-twice-in-edition");
    assert.ok(v[0].message.includes("261209") && v[0].message.includes(NANO_RADAR.url));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("nome genérico de família (Claude) nunca dispara o sinal", () => {
  const past: PastStoryItem = { ...D1_261209, title: "Anthropic lança o Claude Opus 5", url: "https://anthropic.com/news/opus-5" };
  const w = findStoryTwice(
    [D1_261216],
    [{ label: "RADAR", title: "Claude, Anthropic", url: "https://www.anthropic.com/claude/", summary: "O Claude Opus 5 lidera os testes." }],
    [past],
  );
  assert.deepEqual(w, []);
});
