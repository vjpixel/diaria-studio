/**
 * test/box-scheduled-pin-slot1-15551.test.ts (#15551)
 *
 * O rodízio quiz/aula da #15184 foi configurado no slot 0 (caixa da
 * introdução), mas o editor pediu o SLOT 1 (depois do D1). Regressão: com um
 * config de FIXTURE (as mesmas scheduled_pins + boxes_divulgacao +
 * pinned_slots que o `platform.config.json` teve na janela), o resolver das
 * edições 261215, 261216 e 261217 devolve a caixa do rodízio no slot 1 e nada
 * no slot 0; o slot 2 segue pinado na caixa do config, sem colidir com o
 * rodízio.
 *
 * #16115: a janela venceu em 17/12 e as entradas saíram do config real; o teste
 * não lê mais o `platform.config.json` nem o snippet da aula em `data/`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadBoxesDivulgacaoAutoConfig, resolveBoxesForEdition } from "../scripts/select-boxes-by-clicks.ts";

const QUIZ = "quiz-nivel-claude.md";
const AULA = "aula-delegue-claude-1712.md";

interface BoxesCfg {
  slot0: string | null;
  slot1: string | null;
  slot2: string | null;
  slot3: string | null;
}

/** Fixture: o config da janela do rodízio (#15184/#15551). Slot 2 pinado, como estava. */
const FIXTURE_CONFIG = {
  boxes_divulgacao: {
    slot0: "",
    slot1: "amazon-loja-divulgacao.md",
    slot2: "livros-divulgacao.md",
    slot3: null,
  } as BoxesCfg,
  boxes_divulgacao_auto: {
    enabled: true,
    pinned_slots: [2],
    scheduled_pins: [
      { slot: 1, files: [QUIZ, AULA], from: "2026-12-10", until: "2026-12-16" },
      { slot: 1, file: AULA, from: "2026-12-17", until: "2026-12-17" },
    ],
  },
};
const realBoxes = FIXTURE_CONFIG.boxes_divulgacao;

function writeSnippet(dir: string, file: string, nome: string, url: string, extraHeader = ""): void {
  writeFileSync(join(dir, file), `<!--\nnome: ${nome}\n${extraHeader}-->\n\n**${nome}**\n\nTexto.\n\n[Link](${url})\n`);
}

function resolve(aammdd: string) {
  const dir = mkdtempSync(join(tmpdir(), "box-slot1-15551-"));
  const editionsDir = join(dir, "editions");
  const postsDir = join(dir, "posts");
  const snippetsDir = join(dir, "snippets");
  for (const d of [editionsDir, postsDir, snippetsDir]) mkdirSync(d, { recursive: true });
  const configPath = join(dir, "platform.config.json");
  writeFileSync(configPath, JSON.stringify(FIXTURE_CONFIG));
  try {
    writeSnippet(snippetsDir, QUIZ, "Quiz", "https://diar.ia.br/quiz/nivel-ia", "evento: delegue-claude\nexpires: 2026-12-17\n");
    writeSnippet(snippetsDir, AULA, "Aula", "https://diar.ia.br/evento/delegueclaude", "evento: delegue-claude\nexpires: 2026-12-17\n");
    writeSnippet(snippetsDir, "apoio-divulgacao.md", "Apoio", "https://apoia.se/diaria");
    for (const f of [realBoxes.slot1, realBoxes.slot2]) {
      if (f) writeSnippet(snippetsDir, f, f, `https://x.com/${f}`);
    }
    return resolveBoxesForEdition({
      aammdd,
      boxesCfg: realBoxes,
      autoCfg: loadBoxesDivulgacaoAutoConfig(configPath),
      editionsDir,
      postsDir,
      snippetsDir,
      destaqueCount: 3,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#15551 — rodízio quiz/aula no slot 1 (config de fixture)", () => {
  const expected: Record<string, string> = { "261215": AULA, "261216": QUIZ, "261217": AULA };
  for (const [aammdd, file] of Object.entries(expected)) {
    it(`${aammdd}: slot 1 = ${file}, slot 0 vazio, slot 2 sem a caixa do rodízio`, () => {
      const { effective, selection } = resolve(aammdd);
      assert.ok(!effective.slot0, `slot 0 devia sair vazio: ${effective.slot0}`);
      assert.equal(effective.slot1, file);
      assert.equal(selection.find((s) => s.slot === 1)?.mode, "scheduled-pin");
      assert.notEqual(effective.slot2, QUIZ);
      assert.notEqual(effective.slot2, AULA);
      assert.equal(effective.slot2, realBoxes.slot2, "slot 2 segue pinado na caixa do config");
    });
  }

  it("261218: o rodízio não vale mais — nem slot 0 nem slot 1 com quiz/aula", () => {
    const { effective } = resolve("261218");
    assert.ok(!effective.slot0);
    assert.notEqual(effective.slot1, QUIZ);
    assert.notEqual(effective.slot1, AULA);
  });
});
