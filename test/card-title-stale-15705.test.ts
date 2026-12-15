/**
 * test/card-title-stale-15705.test.ts (#15705, regressão #633)
 *
 * Editar o título do destaque em 02-reviewed.md depois de gerar o card 4:5
 * deixava a arte (e a capa do carrossel) com o título antigo, sem nenhum
 * invariante acusando. `card-title-stale` compara o carimbo gravado por
 * `generateCard` com o título atual.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { generateCard } from "../scripts/lib/social-card-4x5.ts";
import { checkCardTitleStale } from "../scripts/lib/invariant-checks/stage-4/imagens.ts";
import { STAGE_4_RULES } from "../scripts/lib/invariant-checks/stage-4.ts";
import { cardTitleStampPath, hashCardTitle } from "../scripts/lib/card-title-stamp.ts";

function reviewed(title: string): string {
  return [
    `DESTAQUE 1 | PRODUTO`,
    title,
    "https://example.com/a",
    "",
    "Corpo do destaque.",
    "",
    "Por que isso importa:",
    "Importa porque sim.",
    "",
  ].join("\n");
}

describe("card-title-stale (#15705)", () => {
  let root: string;
  let dir: string;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "card-title-15705-"));
    dir = join(root, "261216");
    mkdirSync(join(dir, "_internal"), { recursive: true });
    await sharp({ create: { width: 800, height: 400, channels: 3, background: "#336" } })
      .jpeg()
      .toFile(join(dir, "04-d1-2x1.jpg"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("a regra está registrada no Stage 4", () => {
    assert.ok(STAGE_4_RULES.some((r) => r.id === "card-title-stale"));
  });

  it("generateCard grava o carimbo do título e o check passa com título igual", async () => {
    writeFileSync(join(dir, "02-reviewed.md"), reviewed("Nubank libera ChatGPT na conta"));
    await generateCard(dir, "d1", "Nubank libera ChatGPT na conta", "PRODUTO", "4x5");
    assert.ok(existsSync(cardTitleStampPath(dir)));
    const stamp = JSON.parse(readFileSync(cardTitleStampPath(dir), "utf8"));
    assert.equal(stamp.hashes.d1, hashCardTitle("Nubank libera ChatGPT na conta"));
    assert.deepEqual(checkCardTitleStale(dir), []);
  });

  it("REGRESSÃO: mudar o título em 02-reviewed.md depois dos cards faz o check falhar (error)", async () => {
    writeFileSync(join(dir, "02-reviewed.md"), reviewed("Nubank libera ChatGPT na conta"));
    await generateCard(dir, "d1", "Nubank libera ChatGPT na conta", "PRODUTO", "4x5");
    writeFileSync(join(dir, "02-reviewed.md"), reviewed("Nubank deixa assistentes lerem sua conta"));
    const v = checkCardTitleStale(dir);
    assert.equal(v.length, 1);
    assert.equal(v[0].rule, "card-title-stale");
    assert.equal(v[0].severity, "error");
    assert.match(v[0].message, /gen-social-card-4x5\.ts/);
  });

  it("regerar o card com o título novo zera a violação", async () => {
    writeFileSync(join(dir, "02-reviewed.md"), reviewed("Título antigo"));
    await generateCard(dir, "d1", "Título antigo", "PRODUTO", "4x5");
    writeFileSync(join(dir, "02-reviewed.md"), reviewed("Título novo"));
    assert.equal(checkCardTitleStale(dir).length, 1);
    await generateCard(dir, "d1", "Título novo", "PRODUTO", "4x5");
    assert.deepEqual(checkCardTitleStale(dir), []);
  });

  it("diferença só de espaços não conta como título mudado", async () => {
    writeFileSync(join(dir, "02-reviewed.md"), reviewed("Título  com   espaços"));
    await generateCard(dir, "d1", "Título com espaços", "PRODUTO", "4x5");
    assert.deepEqual(checkCardTitleStale(dir), []);
  });

  it("card sem carimbo (edição anterior ao #15705) vira warning, nunca error", async () => {
    writeFileSync(join(dir, "02-reviewed.md"), reviewed("Qualquer"));
    await sharp({ create: { width: 10, height: 10, channels: 3, background: "#000" } })
      .jpeg()
      .toFile(join(dir, "04-d1-4x5.jpg"));
    const v = checkCardTitleStale(dir);
    assert.equal(v.length, 1);
    assert.equal(v[0].severity, "warning");
  });

  it("sem card no disco ou sem 02-reviewed.md não acusa nada", () => {
    assert.deepEqual(checkCardTitleStale(dir), []);
    writeFileSync(join(dir, "02-reviewed.md"), reviewed("X"));
    assert.deepEqual(checkCardTitleStale(dir), []);
  });

  it("card com outPath (semanal) não grava carimbo", async () => {
    await generateCard(dir, "d1", "Título", "PRODUTO", "4x5", { outPath: join(dir, "weekly.jpg") });
    assert.equal(existsSync(cardTitleStampPath(dir)), false);
  });
});
