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
import { cardTitleStampPath, hashCardTitle, readCardFontSizes } from "../scripts/lib/card-title-stamp.ts";
import { computeCarouselTitleFontSize } from "../scripts/lib/weekly-carousel-font-size.ts";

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

  // #15745: o tamanho de fonte é compartilhado entre os cards.
  describe("tamanho de fonte compartilhado (#15745)", () => {
    const CURTO = "IA curta";
    const LONGO = "Nubank libera assistente de IA para ler extratos da conta";
    const multi = (t1: string, t2: string) => reviewed(t1) + "\n---\n\n" + reviewed(t2);

    async function gerarTodos(t1: string, t2: string) {
      await sharp({ create: { width: 800, height: 400, channels: 3, background: "#336" } })
        .jpeg()
        .toFile(join(dir, "04-d2-2x1.jpg"));
      writeFileSync(join(dir, "02-reviewed.md"), multi(t1, t2));
      const size = computeCarouselTitleFontSize([t1, t2]);
      await generateCard(dir, "d1", t1, "PRODUTO", "4x5", { fontSizeOverride: size });
      await generateCard(dir, "d2", t2, "PRODUTO", "4x5", { fontSizeOverride: size });
    }

    it("precondição: os dois conjuntos de títulos dão tamanhos comuns diferentes", () => {
      assert.notEqual(
        computeCarouselTitleFontSize([CURTO, CURTO]),
        computeCarouselTitleFontSize([CURTO, LONGO]),
      );
    });

    it("generateCard grava o tamanho efetivo no carimbo", async () => {
      await gerarTodos(CURTO, CURTO);
      const sizes = readCardFontSizes(dir);
      assert.equal(sizes.d1, computeCarouselTitleFontSize([CURTO, CURTO]));
      assert.equal(sizes.d2, sizes.d1);
      assert.deepEqual(checkCardTitleStale(dir), []);
    });

    it("REGRESSÃO: mudar o título do D2 e alterar o tamanho comum faz o check do D1 falhar", async () => {
      await gerarTodos(CURTO, CURTO);
      // D1 e D2 geraram a fonte antiga; D2 muda de título (carimbo do D2 também diverge).
      writeFileSync(join(dir, "02-reviewed.md"), multi(CURTO, LONGO));
      // regera só o D2 (como `--destaque d2`): o tamanho comum novo vai pro carimbo do D2.
      const novo = computeCarouselTitleFontSize([CURTO, LONGO]);
      await generateCard(dir, "d2", LONGO, "PRODUTO", "4x5", { fontSizeOverride: novo });
      const v = checkCardTitleStale(dir);
      assert.equal(v.length, 1);
      assert.equal(v[0].severity, "error");
      assert.match(v[0].message, /d1/);
      assert.match(v[0].message, /px/);
      assert.equal(v[0].source_issue, "#15745");
      // Regerar o D1 com o tamanho comum zera.
      await generateCard(dir, "d1", CURTO, "PRODUTO", "4x5", { fontSizeOverride: novo });
      assert.deepEqual(checkCardTitleStale(dir), []);
    });

    it("carimbo LEGADO (#15705, sem font_sizes) não acusa tamanho: só confere o título", async () => {
      await gerarTodos(CURTO, CURTO);
      const legado = {
        hashes: { d1: hashCardTitle(CURTO), d2: hashCardTitle(LONGO) },
        generated_at: "2026-12-15T00:00:00.000Z",
      };
      writeFileSync(cardTitleStampPath(dir), JSON.stringify(legado));
      writeFileSync(join(dir, "02-reviewed.md"), multi(CURTO, LONGO));
      assert.deepEqual(readCardFontSizes(dir), {});
      assert.deepEqual(checkCardTitleStale(dir), []);
    });

    it("font_sizes malformado é tratado como legado, sem lançar", async () => {
      await gerarTodos(CURTO, CURTO);
      writeFileSync(
        cardTitleStampPath(dir),
        JSON.stringify({ hashes: { d1: hashCardTitle(CURTO), d2: hashCardTitle(CURTO) }, font_sizes: ["x", { d1: "70" }] }),
      );
      assert.deepEqual(readCardFontSizes(dir), {});
      assert.deepEqual(checkCardTitleStale(dir), []);
    });
  });
});
