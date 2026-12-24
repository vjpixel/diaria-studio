/** #16584: pendências das revisões do carrossel narrativo. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { keepProductionAlive } from "../scripts/carrossel-narrativo.ts";
import { plannedFormat, toMeasurement } from "../scripts/carrossel-rodizio.ts";
import { ROTATION_PLAN } from "../scripts/lib/carousel-rotation-edition.ts";
import { resolveVideoPython } from "../scripts/lib/diaria/video-montage-env.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = join(ROOT, "scripts/carrossel");

function temp<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "carrossel-16584-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("medição (#16584)", () => {
  const base = { edicao: "261224", destaque: "d1", media_id: "1", medido_em: "x", pedido: "video" as const, planejado: null };
  const metric = (name: string, value: number) => ({ name, values: [{ value }] });

  it("sem total_interactions, soma as interações que a Meta devolveu", () => {
    const insights = { data: [metric("reach", 100), metric("likes", 4), metric("comments", 2), metric("shares", 1)] };
    assert.equal(toMeasurement(base, { media_type: "VIDEO" }, insights).total_interactions, 7);
    assert.equal(toMeasurement(base, { media_type: "VIDEO" }, { data: [metric("reach", 100)] }).total_interactions, 0);
  });

  it("plano ilegível lança em vez de virar reserva; destaque fora do plano é null", () => {
    temp((ed) => {
      mkdirSync(join(ed, dirname(ROTATION_PLAN)), { recursive: true });
      writeFileSync(join(ed, "_internal/01-approved.json"), JSON.stringify({ highlights: [{ url: "https://example.com/a" }] }));
      writeFileSync(join(ed, ROTATION_PLAN), "{ quebrado");
      assert.throws(() => plannedFormat(ed, "d1"), /plano ilegível/);
      writeFileSync(join(ed, ROTATION_PLAN), JSON.stringify({ itens: [] }));
      assert.equal(plannedFormat(ed, "d1"), null);
    });
  });
});

describe("sinal de vida da produção (#16584)", () => {
  const old = "2000-01-01T00:00:00.000Z";

  it("renova só o registro em produção do processo que chamou", () => {
    temp((dir) => {
      const file = join(dir, "estado.json");
      const after = (over: object) => {
        writeFileSync(file, JSON.stringify({ etapa: "produzindo", detalhe: "pintando os quadros", pid: 123, host: hostname(), atualizado: old, ...over }));
        keepProductionAlive(dir, 123);
        return JSON.parse(readFileSync(file, "utf8")) as { atualizado: string; detalhe: string };
      };
      const renewed = after({});
      assert.notEqual(renewed.atualizado, old);
      assert.equal(renewed.detalhe, "pintando os quadros");
      assert.equal(after({ pid: 999 }).atualizado, old);
      assert.equal(after({ host: "outra-maquina" }).atualizado, old);
      assert.equal(after({ etapa: "falhou" }).atualizado, old);
    });
  });

  it("pasta sem registro não ganha um", () => {
    temp((dir) => {
      keepProductionAlive(dir, 123);
      assert.equal(existsSync(join(dir, "estado.json")), false);
    });
  });
});

const python = resolveVideoPython({ env: process.env.DIARIA_VIDEO_PYTHON, platform: process.platform, home: homedir(), exists: existsSync }).python;
const works = (cmd: string, args: string[]) => spawnSync(cmd, args, { windowsHide: true }).status === 0;
const anyPython = [python, "python3"].find((p) => works(p, ["-c", "pass"]));

describe("video_unico.py (#16584)", () => {
  it("parte travada encerra a árvore no Windows", { skip: !anyPython && "sem Python" }, () => {
    const r = spawnSync(anyPython!, ["-B", join(ROOT, "test/fixtures/video-unico-encerra-16584.py"), SCRIPTS], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  // Ponta a ponta: precisa do Python com OpenCV (o da montagem) e do ffmpeg; a CI não tem.
  const skip = !(works(python, ["-c", "import cv2, numpy"]) && works("ffmpeg", ["-version"])) && "sem Python com OpenCV ou ffmpeg";
  it("juntar: slides sintéticos viram um vídeo com áudio e todos os quadros", { skip }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "juntar-16584-"));
    try {
      const svg = (fill: string) =>
        Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350"><rect width="1080" height="1350" fill="#fbfaf6"/>` +
            `<rect x="80" y="160" width="40" height="60" fill="#171411"/><rect x="140" y="160" width="40" height="60" fill="#171411"/>` +
            `<rect y="550" width="1080" height="800" fill="${fill}"/><circle cx="540" cy="950" r="200" fill="#ddaa33"/></svg>`,
        );
      for (const [n, fill] of [[1, "#225577"], [2, "#774422"]] as const) {
        const still = join(dir, `${n}.png`);
        await sharp(svg(fill)).png().toFile(still);
        const r = spawnSync("ffmpeg", ["-v", "error", "-loop", "1", "-framerate", "24", "-i", still, "-frames:v", "108", "-pix_fmt", "yuv420p", join(dir, `slide-${n}.mp4`)], { encoding: "utf8", windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
      }
      await sharp(svg("#fbfaf6")).jpeg().toFile(join(dir, "convite.jpg"));
      const out = join(dir, "video.mp4");
      // O próprio script sai com erro se o vídeo não tiver os 2 x 120 + 125 quadros.
      const r = spawnSync(python, ["-B", "-P", join(SCRIPTS, "video_unico.py"), "juntar", dir, "2", out], { encoding: "utf8", windowsHide: true, timeout: 600_000 });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const probe = spawnSync("ffprobe", ["-v", "error", "-count_packets", "-show_entries", "stream=codec_type,nb_read_packets", "-of", "csv=p=0", out], { encoding: "utf8", windowsHide: true });
      assert.match(probe.stdout, /^video,365$/m);
      assert.match(probe.stdout, /^audio,\d+$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
