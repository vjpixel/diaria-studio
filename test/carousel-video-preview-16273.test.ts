/** #16273 + #16431: o vídeo único entra na conferência de hashes entre a prévia e o `aprovar`. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slideInputsHash, slideRecordPath, videoInputsHash } from "../scripts/carrossel-narrativo.ts";
import { assertMatchesPreview, preview, PREVIEW_HASHES } from "../scripts/carrossel-rodizio.ts";
import { ROTATION_PLAN } from "../scripts/lib/carousel-rotation-edition.ts";

describe("aprovar confere o vídeo único da prévia", () => {
  it("o previa grava os hashes; vídeo ou imagem trocados depois são recusados", (t) => {
    const ed = mkdtempSync(join(tmpdir(), "video-previa-"));
    try {
      const url = "https://example.com/a";
      const dir = join(ed, "_internal/carrossel/n1");
      const cena = { titulo: "t", texto: "x", elenco: "e", cena: "c" };
      const cenas = [cena, cena, cena, cena, cena];
      const w = (name: string, body = name) => writeFileSync(join(dir, name), body);
      mkdirSync(join(dir, "pintura"), { recursive: true });
      writeFileSync(join(ed, "_internal/01-approved.json"), JSON.stringify({ highlights: [{ url }] }));
      writeFileSync(join(ed, ROTATION_PLAN), JSON.stringify({ itens: [{ id: "n1", source_url: url, formato: "video" }] }));
      w("estado.json", JSON.stringify({ etapa: "pronto", detalhe: "", avisos: [], pid: 0, host: "", atualizado: "" }));
      w("spec.json", JSON.stringify({ formato: "video", source_url: url, personagens: "p", cenas }));
      w("convite.jpg");
      cenas.forEach((c, i) => {
        const n = i + 1;
        w(`slide-${n}.mp4`);
        w(`slide-${n}.jpg`);
        w(`roteiro-${n}.jpg`);
        [0, 1, 2, 3].forEach((k) => w(`pintura/tinta-${n}-${k}.jpg`));
        writeFileSync(slideRecordPath(dir, n), JSON.stringify({ hash: slideInputsHash(dir, c, n, "video"), avisos: "" }));
      });
      w("video.mp4");
      w("pintura/video.json", JSON.stringify({ hash: videoInputsHash(dir, cenas.length) }));
      const log = t.mock.method(console, "log", () => {});
      preview(ed);
      assert.ok(existsSync(join(dir, PREVIEW_HASHES)));
      // #17653: o aviso do slide aparece na página, não só no `status`.
      const page = () => readFileSync(join(ed, "_internal/carrossel/previa/index.html"), "utf8");
      assert.ok(!page().includes("corta 9% do pé"));
      const aviso = JSON.stringify({ hash: slideInputsHash(dir, cena, 3, "video"), avisos: "[aviso] o quadro pronto corta 9% do pé" });
      writeFileSync(slideRecordPath(dir, 3), aviso);
      preview(ed);
      assert.ok(page().includes("slide 3: [aviso] o quadro pronto corta 9% do pé"), "aviso fora da prévia");
      // #18065: falha no embutido não derruba o `previa`.
      const embedded = join(ed, "_internal/carrossel/previa/previa-embedded.html");
      rmSync(embedded);
      mkdirSync(embedded);
      t.mock.method(console, "warn", () => {});
      assert.equal(preview(ed), 0);
      assert.match(JSON.parse(String(log.mock.calls.at(-1)!.arguments[0])).embedded_falhou, /previa-embedded\.html não foi gravado/);
      const check = () => assertMatchesPreview({ destaque: "d1", dir });

      assert.doesNotThrow(check);
      w("video.mp4", "outro vídeo"); // os slides não mudaram: só o hash da prévia pega
      assert.throws(check, /video\.mp4 mudou depois da prévia/);
      w("video.mp4");
      w("slide-3.jpg", "outra imagem"); // não aparece na prévia, mas o `subir` envia
      assert.throws(check, /slide-3\.jpg mudou depois da prévia/);
    } finally {
      rmSync(ed, { recursive: true, force: true });
    }
  });
});
