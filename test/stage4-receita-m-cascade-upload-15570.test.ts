/**
 * test/stage4-receita-m-cascade-upload-15570.test.ts (#15570)
 *
 * Desde o #15556 a receita M do gate da Etapa 4 roda
 * `upload-images-public.ts --mode social` antes do render social. Esse upload
 * podia correr junto com a cascata em background da receita E
 * (`image-generate.ts` + `gen-social-card-4x5.ts`, ou `gen-carousel-cards.ts`)
 * e subir um `04-d{N}-4x5.jpg` ainda pela metade.
 *
 * Conserto travado aqui:
 *  1. o upload lê `_internal/stage4-cascade-status.json` e adia as chaves da
 *     peça `pending` (cache mantém a URL anterior, com aviso); depois do
 *     `--mark done` o mesmo upload sobe o arquivo;
 *  2. o passo 6.9 do fallback da Etapa 4 segue o bloco Social da receita M
 *     (gen → upload → render), em vez de só re-renderizar.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

import { cascadeHeldImageKeys, uploadPublicImages } from "../scripts/lib/public-images-upload.ts";
import { markPiece, readCascadeStatus, startCascade } from "../scripts/lib/stage4-cascade-status.ts";

function editionDir(): { root: string; dir: string; statusPath: string } {
  const root = mkdtempSync(join(tmpdir(), "cascade-15570-"));
  const dir = join(root, "2612", "261214");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "_internal", "01-approved-capped.json"), JSON.stringify({ highlights: [{}, {}, {}] }));
  return { root, dir, statusPath: join(dir, "_internal", "stage4-cascade-status.json") };
}

const OLD_D1 = { file_id: "old-d1", url: "https://x/old-d1-4x5", mime_type: "image/jpeg", filename: "04-d1-4x5.jpg" };

function recordingUploader(uploaded: string[]) {
  return { uploadToCloudflare: async (_p: string, key: string) => (uploaded.push(key), `https://x/${key}`) };
}

describe("#15570: cascadeHeldImageKeys", () => {
  it("sem cascata → nada retido", () => {
    assert.equal(cascadeHeldImageKeys(null).size, 0);
  });

  it("peça image pending retém card 4:5, capa do carrossel e hero 2:1; carousel pending retém os slides", () => {
    const now = "2026-12-14T03:00:00.000Z";
    const held = cascadeHeldImageKeys({
      d1: { reason: "título", requested_at: now, updated_at: now, pieces: { image: "pending", carousel: "done" } },
      d2: { reason: "lead", requested_at: now, updated_at: now, pieces: { carousel: "pending", social: "pending" } },
      d3: { reason: "título", requested_at: now, updated_at: now, pieces: { image: "error" } },
    });
    assert.deepEqual(
      [...held.entries()].sort(),
      [
        ["cover", "image"],
        ["d1_4x5", "image"],
        ["d1_carousel_cover", "image"],
        ["d1_play", "image"], // #15591: cópia do hero com o convite é derivada do hero
        ["d2_carousel_cta", "carousel"],
        ["d2_carousel_p1", "carousel"],
        ["d2_carousel_p2", "carousel"],
        ["d2_carousel_p3", "carousel"],
      ],
    );
  });
});

describe("#15570: upload da receita M não sobe peça da cascata em geração", () => {
  it("regressão: 4:5 do D1 em geração → não sobe, cache mantém a URL antiga; depois do --mark done, sobe", async () => {
    const { root, dir, statusPath } = editionDir();
    try {
      writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images: { d1_4x5: OLD_D1 } }));
      writeFileSync(join(dir, "04-d1-4x5.jpg"), "jpeg-pela-metade");
      writeFileSync(join(dir, "04-d2-4x5.jpg"), "jpeg-d2-inteiro");
      startCascade(statusPath, { highlight: "d1", reason: "título alterado", pieces: ["image", "carousel", "social"] });

      const uploaded: string[] = [];
      const out = await uploadPublicImages({
        editionDir: dir,
        mode: "social",
        swipeIndicator: false,
        respectCascade: true, // #15591: adiamento é opt-in (receita M)
        uploaders: recordingUploader(uploaded),
      });
      assert.ok(!uploaded.some((k) => k.includes("04-d1-4x5")), `d1 4x5 subiu em geração: ${uploaded.join(",")}`);
      assert.ok(uploaded.some((k) => k.includes("04-d2-4x5")), "d2 (fora da cascata) devia subir");
      assert.equal(out.images.d1_4x5.url, OLD_D1.url, "cache mantém a URL anterior");
      assert.ok(out.warnings.some((w) => w.includes("d1_4x5") && w.includes("#15570")), out.warnings.join("\n"));
      const disk = JSON.parse(readFileSync(join(dir, "06-public-images.json"), "utf8")).images;
      assert.equal(disk.d1_4x5.url, OLD_D1.url);

      // Background terminou: o orchestrator marca a peça e roda a receita M de novo.
      writeFileSync(join(dir, "04-d1-4x5.jpg"), "jpeg-d1-inteiro");
      markPiece(statusPath, "d1", "image", "done");
      markPiece(statusPath, "d1", "carousel", "done");
      assert.ok(readCascadeStatus(statusPath), "social ainda pending: o estado segue existindo");

      uploaded.length = 0;
      const out2 = await uploadPublicImages({
        editionDir: dir,
        mode: "social",
        swipeIndicator: false,
        respectCascade: true, // #15591: adiamento é opt-in (receita M)
        uploaders: recordingUploader(uploaded),
      });
      assert.ok(uploaded.some((k) => k.includes("04-d1-4x5")), `d1 4x5 devia subir: ${uploaded.join(",")}`);
      assert.notEqual(out2.images.d1_4x5.url, OLD_D1.url);
      assert.ok(!out2.warnings.some((w) => w.includes("#15570")), out2.warnings.join("\n"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#15570: playbooks seguem a ordem da receita M", () => {
  const read = (p: string) => readFileSync(resolve(import.meta.dirname, "..", p), "utf8");

  it("receita M declara o adiamento das peças da receita E", () => {
    const recipes = read("context/stage-4-gate-receitas.md");
    const start = recipes.indexOf("\n## M. ");
    const m = recipes.slice(start, recipes.indexOf("\n## ", start + 1));
    assert.match(m, /upload adia peça pending da receita E, #15570/);
  });

  it("passo 6.9 do fallback regera e sobe os cards antes do render (gen → upload → render)", () => {
    const fb = read("context/orchestrator-stage-4-fallback.md");
    const start = fb.indexOf("**6.9**");
    assert.ok(start >= 0, "passo 6.9 não encontrado");
    const step = fb.slice(start, fb.indexOf("\n", start));
    assert.match(step, /receita M de `context\/stage-4-gate-receitas\.md`/);
    const gen = step.indexOf("gen-carousel-cards.ts");
    const upload = step.indexOf("upload-images-public.ts --mode social");
    const render = step.indexOf("render-social-html.ts");
    assert.ok(gen >= 0 && upload >= 0 && render >= 0, step);
    assert.ok(gen < upload && upload < render, "ordem: gen → upload → render");
  });
});
