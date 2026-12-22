/**
 * test/box-slot0-scheduled-pin-15184.test.ts (#15184)
 *
 * Slot 0 (caixa da introdução, antes do D1) com o quiz ou a aula de 17/12 em
 * toda edição até 261216, e a aula em 261217. Mecanismo: `scheduled_pins`
 * aceita `slot: 0` e `files` (rodízio diário a partir de `from`).
 *
 * Trava:
 *   1. parse de `slot: 0` e de `files`, e o rodízio por data em `activeScheduledPins`;
 *   2. o resolver: slot 0 recebe a caixa da data; a outra caixa do MESMO evento
 *      (a mais clicada do histórico) não sai no slot 1/2 da mesma edição;
 *   3. slot 0 cede quando a mesma caixa já ocupa um slot fixo (auto desligada);
 *   4. caixa vencida pelo `expires:` não sai no slot 0;
 *   5. um config de FIXTURE com as entradas que o `platform.config.json` teve
 *      na janela: quiz ou aula em 261210..261216, aula em 261217, nada em
 *      261209 e 261218 — no SLOT 1 desde o #15551 (o pedido do slot 0 saiu
 *      errado); o mecanismo de slot 0 (itens 1-4) segue valendo.
 *
 * #16115: as entradas venceram em 17/12 e saíram do config real; o item 5 não
 * lê mais o `platform.config.json` nem o snippet da aula em `data/`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activeScheduledPins,
  loadBoxesDivulgacaoAutoConfig,
  parseScheduledPins,
  resolveBoxesForEdition,
  type ScheduledBoxPin,
} from "../scripts/select-boxes-by-clicks.ts";

const QUIZ = "quiz-nivel-claude.md";
const AULA = "aula-delegue-claude-1712.md";

const ROTATION: ScheduledBoxPin = {
  slot: 0,
  file: QUIZ,
  rotate: [QUIZ, AULA],
  from: "2026-12-10",
  until: "2026-12-16",
  excludeFiles: [],
};
const AULA_DAY: ScheduledBoxPin = { slot: 0, file: AULA, from: "2026-12-17", until: "2026-12-17", excludeFiles: [] };

function writeSnippet(dir: string, file: string, nome: string, url: string, extraHeader = ""): void {
  writeFileSync(join(dir, file), `<!--\nnome: ${nome}\n${extraHeader}-->\n\n**${nome}**\n\nTexto.\n\n[Link](${url})\n`);
}

function writeEdition(editionsDir: string, aammdd: string, b1: [string, string], b2: [string, string]): void {
  const d = join(editionsDir, aammdd);
  mkdirSync(d, { recursive: true });
  const box = ([nome, url]: [string, string]) => `**${nome}**\n\nTexto.\n\n[Link](${url})`;
  writeFileSync(
    join(d, "02-reviewed.md"),
    `**DESTAQUE 1 | 🚀**\n\n[T](https://d1.com)\n\nbody\n\n---\n\n${box(b1)}\n\n---\n\n` +
      `**DESTAQUE 2 | 🚀**\n\n[T](https://d2.com)\n\nbody\n\n---\n\n${box(b2)}\n\n---\n\n` +
      `**DESTAQUE 3 | 🚀**\n\n[T](https://d3.com)\n\nbody`,
  );
}

function writePost(postsDir: string, id: string, iso: string, clicks: Record<string, number>): void {
  writeFileSync(
    join(postsDir, `${id}.json`),
    JSON.stringify({
      id,
      publish_date: Math.floor(new Date(`${iso}T09:00:00Z`).getTime() / 1000),
      stats: {
        clicks: Object.entries(clicks).map(([url, n]) => ({ url, email: { verified_clicks: n, unique_verified_clicks: n } })),
      },
    }),
  );
}

const URL_QUIZ = "https://diar.ia.br/quiz/nivel-ia";
const URL_AULA = "https://diar.ia.br/evento/delegueclaude";
const URL_LIVROS = "https://livros.diar.ia.br";
const URL_LOJA = "https://x.com/loja";
const URL_PODCAST = "https://x.com/podcast";

function scenario(
  aammdd: string,
  opts: { enabled?: boolean; pins?: readonly ScheduledBoxPin[]; expires?: string; slot1?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "box-slot0-15184-"));
  const editionsDir = join(dir, "editions");
  const postsDir = join(dir, "posts");
  const snippetsDir = join(dir, "snippets");
  for (const d of [editionsDir, postsDir, snippetsDir]) mkdirSync(d, { recursive: true });
  try {
    const exp = `expires: ${opts.expires ?? "2026-12-17"}\n`;
    writeSnippet(snippetsDir, QUIZ, "Quiz", URL_QUIZ, `evento: delegue-claude\n${exp}`);
    writeSnippet(snippetsDir, AULA, "Aula", URL_AULA, `evento: delegue-claude\n${exp}`);
    writeSnippet(snippetsDir, "livros-divulgacao.md", "Livros", URL_LIVROS);
    writeSnippet(snippetsDir, "amazon-loja-divulgacao.md", "Loja", URL_LOJA);
    writeSnippet(snippetsDir, "podcast.md", "Podcast", URL_PODCAST);
    // 261204-261206: Quiz (muito clicado) + Livros.
    for (const [i, a] of ["261204", "261205", "261206"].entries()) {
      writeEdition(editionsDir, a, ["Quiz", URL_QUIZ], ["Livros", URL_LIVROS]);
      writePost(postsDir, `p${a}`, `2026-12-0${4 + i}`, { [URL_QUIZ]: 90, [URL_LIVROS]: 40 });
    }
    // 261207: Loja + Podcast (edição imediatamente anterior a todas as datas testadas).
    writeEdition(editionsDir, "261207", ["Loja", URL_LOJA], ["Podcast", URL_PODCAST]);
    writePost(postsDir, "p261207", "2026-12-07", { [URL_LOJA]: 5, [URL_PODCAST]: 5 });
    return resolveBoxesForEdition({
      aammdd,
      boxesCfg: { slot0: "", slot1: opts.slot1 ?? "amazon-loja-divulgacao.md", slot2: "livros-divulgacao.md", slot3: null },
      autoCfg: {
        enabled: opts.enabled ?? true,
        pinnedSlots: new Set(),
        recentWindow: 3,
        priorWindow: 3,
        lastN: 20,
        scheduledPins: opts.pins ?? [ROTATION, AULA_DAY],
      },
      editionsDir,
      postsDir,
      snippetsDir,
      destaqueCount: 3,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#15184 — parseScheduledPins com slot 0 e files", () => {
  it("aceita slot 0, files com rodízio e descarta files malformado", () => {
    const pins = parseScheduledPins([
      { slot: 0, files: [QUIZ, AULA], from: "2026-12-10", until: "2026-12-16", exclude_files: [AULA, "x.md"] },
      { slot: 0, file: AULA, from: "2026-12-17", until: "2026-12-17" },
      { slot: 0, files: [], from: "2026-12-10", until: "2026-12-16" },
      { slot: 0, files: [QUIZ, ""], from: "2026-12-10", until: "2026-12-16" },
      { slot: -1, file: AULA, from: "2026-12-17", until: "2026-12-17" },
    ]);
    assert.deepEqual(pins, [{ ...ROTATION, excludeFiles: ["x.md"] }, AULA_DAY]);
  });

  it("files com 1 arquivo vira pin comum (sem rotate)", () => {
    const [pin] = parseScheduledPins([{ slot: 0, files: [AULA], from: "2026-12-17", until: "2026-12-17" }]);
    assert.deepEqual(pin, AULA_DAY);
  });

  it("rodízio diário a partir de from, pela data da edição", () => {
    const expected: Record<string, string> = {
      "2026-12-10": QUIZ,
      "2026-12-11": AULA,
      "2026-12-12": QUIZ,
      "2026-12-13": AULA,
      "2026-12-14": QUIZ,
      "2026-12-15": AULA,
      "2026-12-16": QUIZ,
      "2026-12-17": AULA,
    };
    for (const [iso, file] of Object.entries(expected)) {
      assert.equal(activeScheduledPins([ROTATION, AULA_DAY], iso).get(0)?.file, file, iso);
    }
    assert.equal(activeScheduledPins([ROTATION, AULA_DAY], "2026-12-09").size, 0);
    assert.equal(activeScheduledPins([ROTATION, AULA_DAY], "2026-12-18").size, 0);
  });
});

describe("#15184 — resolver com pin no slot 0", () => {
  it("controle: sem o pin, a 261211 tem slot 0 vazio e o quiz (o mais clicado) num slot 1/2", () => {
    const { effective } = scenario("261211", { pins: [] });
    assert.ok(!effective.slot0);
    assert.ok(effective.slot1 === QUIZ || effective.slot2 === QUIZ, JSON.stringify(effective));
  });

  it("261211: slot 0 = aula e o quiz (mesmo evento) fora dos slots 1/2", () => {
    const { effective } = scenario("261211");
    assert.equal(effective.slot0, AULA);
    assert.notEqual(effective.slot1, QUIZ);
    assert.notEqual(effective.slot2, QUIZ);
    assert.notEqual(effective.slot1, AULA);
    assert.notEqual(effective.slot2, AULA);
    assert.ok(effective.slot1, "slot 1 segue preenchido");
  });

  it("261212: slot 0 = quiz, e o quiz não se repete nos slots 1/2", () => {
    const { effective } = scenario("261212");
    assert.equal(effective.slot0, QUIZ);
    assert.notEqual(effective.slot1, QUIZ);
    assert.notEqual(effective.slot2, QUIZ);
  });

  it("261217: slot 0 = aula; 261218: o pin não vale e o slot 0 volta ao config (vazio)", () => {
    assert.equal(scenario("261217").effective.slot0, AULA);
    assert.ok(!scenario("261218").effective.slot0);
  });

  it("auto desligada: slot 1 configurado com a mesma caixa → slot 0 cede (nunca a caixa 2x)", () => {
    const { effective } = scenario("261211", { enabled: false, slot1: AULA });
    assert.equal(effective.slot1, AULA);
    assert.ok(!effective.slot0);
  });

  it("caixa vencida pelo expires: não sai no slot 0 mesmo dentro da janela", () => {
    const { effective } = scenario("261211", { expires: "2026-12-10" });
    assert.ok(!effective.slot0);
  });
});

describe("#15184 — config de fixture com as entradas da janela (slot corrigido para 1 no #15551)", () => {
  it("quiz ou aula no slot 1 de 261210 a 261216, aula em 261217, nada fora, nunca no slot 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "box-slot0-cfg-15184-"));
    const configPath = join(dir, "platform.config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        boxes_divulgacao_auto: {
          enabled: true,
          scheduled_pins: [
            { slot: 1, files: [QUIZ, AULA], from: "2026-12-10", until: "2026-12-16" },
            { slot: 1, file: AULA, from: "2026-12-17", until: "2026-12-17" },
          ],
        },
      }),
    );
    const pins = loadBoxesDivulgacaoAutoConfig(configPath).scheduledPins ?? [];
    rmSync(dir, { recursive: true, force: true });
    for (let d = 10; d <= 17; d++) {
      assert.equal(activeScheduledPins(pins, `2026-12-${d}`).get(0), undefined, `2026-12-${d}: slot 0`);
    }
    for (let d = 10; d <= 16; d++) {
      const file = activeScheduledPins(pins, `2026-12-${d}`).get(1)?.file;
      assert.ok(file === QUIZ || file === AULA, `2026-12-${d}: ${file}`);
    }
    assert.equal(activeScheduledPins(pins, "2026-12-17").get(1)?.file, AULA);
    assert.equal(activeScheduledPins(pins, "2026-12-09").get(1), undefined);
    assert.equal(activeScheduledPins(pins, "2026-12-18").get(1), undefined);
  });
});
