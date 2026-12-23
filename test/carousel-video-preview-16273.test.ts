/** #16273 + #16431: o vídeo único entra na conferência de hashes entre a prévia e o `aprovar`. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slideInputsHash, slideRecordPath, videoInputsHash } from "../scripts/carrossel-narrativo.ts";
import { assertMatchesPreview, PREVIEW_HASHES } from "../scripts/carrossel-rodizio.ts";

describe("aprovar confere o vídeo único da prévia", () => {
  it("vídeo ou imagem trocados depois da prévia são recusados", () => {
    const dir = mkdtempSync(join(tmpdir(), "video-previa-"));
    try {
      const cena = { titulo: "t", texto: "x", elenco: "e", cena: "c" };
      const cenas = [cena, cena, cena, cena, cena];
      const w = (name: string, body = name) => writeFileSync(join(dir, name), body);
      const shown: Record<string, string> = {};
      const sent = (name: string) => {
        w(name);
        shown[name] = createHash("sha256").update(name).digest("hex");
      };
      w("spec.json", JSON.stringify({ formato: "video", source_url: "https://example.com/a", personagens: "p", cenas }));
      mkdirSync(join(dir, "pintura"));
      sent("convite.jpg");
      cenas.forEach((c, i) => {
        const n = i + 1;
        w(`slide-${n}.mp4`);
        sent(`slide-${n}.jpg`);
        w(`roteiro-${n}.jpg`);
        [0, 1, 2, 3].forEach((k) => w(`pintura/tinta-${n}-${k}.jpg`));
        writeFileSync(slideRecordPath(dir, n), JSON.stringify({ hash: slideInputsHash(dir, c, n, "video"), avisos: "" }));
      });
      sent("video.mp4");
      w("pintura/video.json", JSON.stringify({ hash: videoInputsHash(dir, cenas.length) }));
      w(PREVIEW_HASHES, JSON.stringify(shown));
      const check = () => assertMatchesPreview({ destaque: "d2", dir });

      assert.doesNotThrow(check);
      w("video.mp4", "outro vídeo"); // os slides não mudaram: só o hash da prévia pega
      assert.throws(check, /video\.mp4 mudou depois da prévia/);
      w("video.mp4");
      w("slide-3.jpg", "outra imagem"); // não aparece na prévia, mas o `subir` envia
      assert.throws(check, /slide-3\.jpg mudou depois da prévia/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
