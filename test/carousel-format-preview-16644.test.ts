/**
 * #16644 — a prévia das redes e o resumo do gate 4 mostram o teste de formatos
 * do Instagram (#16273), que só começa a ser produzido depois do `sim`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { editionRotationPlan, rotationGateLine } from "../scripts/lib/carousel-rotation-edition.ts";

const ROOT = resolve(import.meta.dirname, "..");
const MD = "# Social\n\n## d1\nTexto um.\n\n## d2\nTexto dois.\n\n## d3\nTexto três.\n";
const ON = { publishing: { social: { instagram: { rodizio_carrossel: { enabled: true, inicio: "261224" } } } } };
const URLS = ["https://a.com/1", "https://b.com/2", "https://c.com/3"];

const approve = (dir: string, urls: string[]) =>
  writeFileSync(join(dir, "_internal/01-approved.json"), JSON.stringify({ highlights: urls.map((url) => ({ url })) }));

function withEdition(edicao: string, fn: (dir: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "fmt-16644-"));
  const dir = join(root, edicao);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  approve(dir, URLS);
  writeFileSync(join(dir, "03-social.md"), MD);
  try {
    fn(dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const run = (script: string, args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts", script), ...args], { cwd: ROOT, encoding: "utf8", windowsHide: true });

function preview(dir: string): string {
  const out = join(dir, "_internal/social-preview.html");
  const r = run("render-social-html.ts", ["--md", join(dir, "03-social.md"), "--out", out]);
  assert.equal(r.status, 0, r.stderr);
  return readFileSync(out, "utf8");
}

describe("teste de formatos do Instagram na prévia e no gate (#16644)", () => {
  it("261224: D1 e D2 rotulam o formato novo, D3 não", () => {
    withEdition("261224", (dir) => {
      const [d1, d2, d3] = preview(dir).split('<div class="post">').slice(1);
      assert.match(d1, /carrossel de vídeos\. Será produzido depois da aprovação/);
      assert.match(d2, /vídeo único\. Será produzido depois da aprovação/);
      assert.match(d3, /carrossel de imagens\./);
      assert.doesNotMatch(d3, /Será produzido/);
    });
  });

  it("edição anterior ao início ou rodízio desligado: sem rótulo nem linha", () => {
    withEdition("261223", (dir) => {
      assert.doesNotMatch(preview(dir), /class="instagram-format"/);
      assert.equal(editionRotationPlan(dir, ON), null);
    });
    withEdition("261224", (dir) => {
      assert.equal(editionRotationPlan(dir, {}), null);
      assert.equal(rotationGateLine(null), "");
    });
  });

  it("linha do resumo do gate, recalculada quando os destaques mudam de ordem", () => {
    withEdition("261224", (dir) => {
      const r = run("carrossel-rodizio.ts", ["plano", "--edition-dir", dir]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(
        r.stdout.trim(),
        "Teste do Instagram: D1 carrossel de vídeos, D2 vídeo único, D3 carrossel de imagens. A produção começa no `sim`; aprovação no `/diaria-carrossel`.",
      );
      // Com o plano já gravado, a notícia leva o formato dela para a nova posição.
      mkdirSync(join(dir, "_internal/carrossel"), { recursive: true });
      writeFileSync(join(dir, "_internal/carrossel/plano.json"), JSON.stringify(editionRotationPlan(dir, ON)));
      approve(dir, [URLS[1], URLS[0], URLS[2]]);
      assert.match(rotationGateLine(editionRotationPlan(dir, ON)), /D1 vídeo único, D2 carrossel de vídeos, D3 carrossel de imagens/);
    });
  });
});
