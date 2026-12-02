/**
 * #14657: no swap/promoção do gate 4 o draft do writer-destaque é colado
 * direto no 02-reviewed.md, sem passar pelo stitch-newsletter.ts (a única
 * rede que removia o bloco "Aprofunde:" aposentado no #14529). Este teste
 * trava as três partes da correção:
 *   1. o invariante `reviewed-no-aprofunde-block` do Stage 4 barra o bloco em
 *      edição >= 261202 e ignora as anteriores;
 *   2. `strip-aprofunde.ts` limpa o draft e recusa o 02-reviewed.md;
 *   3. o `next_steps` de swap-destaque/swap-destaques manda limpar o draft.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aprofundeRetiredForEdition,
  checkReviewedNoAprofundeBlock,
} from "../scripts/lib/diaria/reviewed-integrity.ts";
import { STAGE_4_RULES } from "../scripts/lib/invariant-checks/stage-4.ts";
import { findAprofundeHeaderLines } from "../scripts/lib/aprofunde-removal.ts";
import { stripAprofundeFile, StripAprofundeRefused } from "../scripts/strip-aprofunde.ts";
import { buildSwapDestaqueSteps } from "../scripts/swap-destaque.ts";
import { buildSwapNextSteps } from "../scripts/swap-destaques.ts";

const DESTAQUE = "**DESTAQUE 2 | X**\n\n**[Título](https://a.org)**\n\nCorpo.\n\nPor que isso importa:\n\nImpacto.\n";
const COM_BLOCO = DESTAQUE + "\nAprofunde:\n\n* [Extra](https://extra.org) - Fonte\n";

function editionDir(name: string, md: string): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "aprofunde-14657-"));
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), md);
  return { root, dir };
}

describe("reviewed-no-aprofunde-block (#14657)", () => {
  it("registrado no Stage 4 como error", () => {
    const rule = STAGE_4_RULES.find((r) => r.id === "reviewed-no-aprofunde-block");
    assert.ok(rule);
    assert.equal(rule.stage, 4);
  });

  it("edição >= 261202 com o bloco colado do draft → error com a linha do cabeçalho", () => {
    const { root, dir } = editionDir("261203", COM_BLOCO);
    try {
      const v = checkReviewedNoAprofundeBlock(dir);
      assert.equal(v.length, 1);
      assert.equal(v[0].severity, "error");
      assert.equal(v[0].line, COM_BLOCO.split("\n").indexOf("Aprofunde:") + 1);
      assert.match(v[0].message, /strip-aprofunde\.ts/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sem o bloco → nada; prosa que só começa com a palavra → nada", () => {
    const { root, dir } = editionDir("261203", DESTAQUE + "\nAprofunde: o texto segue em prosa.\n");
    try {
      assert.deepEqual(checkReviewedNoAprofundeBlock(dir), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("edição anterior ao #14529 tem o bloco por desenho → ignorada", () => {
    const { root, dir } = editionDir("261130", COM_BLOCO);
    try {
      assert.deepEqual(checkReviewedNoAprofundeBlock(dir), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("corte por edição: 261201 fora, 261202 dentro, nome não-AAMMDD dentro", () => {
    assert.equal(aprofundeRetiredForEdition("/x/2612/261201"), false);
    assert.equal(aprofundeRetiredForEdition("/x/2612/261202/"), true);
    assert.equal(aprofundeRetiredForEdition("/x/replay-fixture"), true);
  });

  it("findAprofundeHeaderLines usa o mesmo critério da remoção", () => {
    assert.deepEqual(findAprofundeHeaderLines("a\n**Aprofunde:**\n- [x](https://x.org)\nAprofunde: prosa\n"), [2]);
  });
});

describe("strip-aprofunde.ts (#14657)", () => {
  it("limpa o draft no lugar e conta o que saiu", () => {
    const { root, dir } = editionDir("261203", "");
    try {
      const draft = join(dir, "02-d2-draft.md");
      writeFileSync(draft, COM_BLOCO);
      assert.deepEqual(stripAprofundeFile(draft), { file: draft, removed: 1 });
      // A linha em branco antes do cabeçalho fica (mesmo comportamento do stitch).
      assert.equal(readFileSync(draft, "utf8"), DESTAQUE + "\n");
      assert.equal(stripAprofundeFile(draft).removed, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("recusa o 02-reviewed.md (o editor pode ter mexido, #7401)", () => {
    const { root, dir } = editionDir("261203", COM_BLOCO);
    try {
      assert.throws(() => stripAprofundeFile(join(dir, "02-reviewed.md")), StripAprofundeRefused);
      assert.equal(readFileSync(join(dir, "02-reviewed.md"), "utf8"), COM_BLOCO);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("next_steps do swap mandam limpar o draft (#14657)", () => {
  it("swap-destaque.ts", () => {
    const step = buildSwapDestaqueSteps("/e/261203/", 2, "Novo").find((s) => s.startsWith("writer-destaque DESTAQUE 2"));
    assert.ok(step);
    assert.match(step, /strip-aprofunde\.ts --file \/e\/261203\/_internal\/02-d2-draft\.md/);
  });

  it("swap-destaques.ts, um passo por slot", () => {
    const steps = buildSwapNextSteps("/e/261203", [
      { position: 1, url: "https://a.org", title: "A" },
      { position: 3, url: "https://b.org", title: "B" },
    ]).filter((s) => s.startsWith("Escrever DESTAQUE"));
    assert.equal(steps.length, 2);
    assert.match(steps[0], /02-d1-draft\.md/);
    assert.match(steps[1], /02-d3-draft\.md/);
  });
});
