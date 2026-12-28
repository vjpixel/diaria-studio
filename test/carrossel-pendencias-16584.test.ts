/** #16584: pendências das revisões do carrossel narrativo. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { cleanFramesDir, keepProductionAlive } from "../scripts/carrossel-narrativo.ts";
import { dropCleanFrames, plannedFormat, produce, toMeasurement } from "../scripts/carrossel-rodizio.ts";
import { assertBrandSerifAvailable } from "../scripts/lib/shared/assert-brand-font.ts";
import { ROTATION_PLAN } from "../scripts/lib/carousel-rotation-edition.ts";
import { parseNarrativeSpec } from "../scripts/lib/narrative-carousel.ts";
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

describe("sobras do carrossel (#16773)", () => {
  const scene = { titulo: "T", texto: "X", elenco: "the MAN", cena: "a door" };
  const spec = (cenas: object[]) => ({ source_url: "https://example.com/a", personagens: "a MAN", cenas });

  it("capa sem texto de apoio vale e vira string vazia; nos cards segue obrigatório", () => {
    const { texto: _t, ...capa } = scene;
    for (const c of [capa, { ...scene, texto: "" }]) assert.equal(parseNarrativeSpec(spec([c, ...Array(4).fill(scene)])).cenas[0].texto, "");
    assert.throws(() => parseNarrativeSpec(spec([scene, { ...scene, texto: "" }, scene, scene, scene])), /cenas\[2\]\.texto/);
  });

  it("produção que falhou apaga as pinturas temporárias", () => {
    temp((dir) => {
      mkdirSync(cleanFramesDir(dir), { recursive: true });
      writeFileSync(join(cleanFramesDir(dir), "limpa-1.npy"), "x");
      dropCleanFrames(dir);
      assert.equal(existsSync(cleanFramesDir(dir)), false);
      dropCleanFrames(dir); // sem a pasta não lança
    });
  });

  it("o `produzir` que falha passa pela limpeza", async (t) => {
    t.mock.method(console, "error", () => {});
    const ed = mkdtempSync(join(tmpdir(), "produzir-16773-"));
    const dir = join(ed, "_internal/carrossel/video-x");
    try {
      mkdirSync(dirname(join(ed, ROTATION_PLAN)), { recursive: true });
      const source_url = "https://example.com/a";
      writeFileSync(join(ed, "_internal/01-approved.json"), JSON.stringify({ highlights: [{ url: source_url }] }));
      writeFileSync(join(ed, ROTATION_PLAN), JSON.stringify({ itens: [{ id: "video-x", formato: "video", source_url }] }));
      mkdirSync(cleanFramesDir(dir), { recursive: true });
      // Sem o título aprovado a produção falha antes de chamar qualquer modelo.
      assert.equal(await produce(ed, "video-x"), 1);
      assert.equal(existsSync(cleanFramesDir(dir)), false);
    } finally {
      rmSync(cleanFramesDir(dir), { recursive: true, force: true });
      rmSync(ed, { recursive: true, force: true });
    }
  });

  // O `montar` de verdade, com um "python" que só anota o que recebeu; precisa da Georgia e de um shell.
  const semFonte = async () => assertBrandSerifAvailable("teste").then(() => false, () => true);
  for (const formato of ["video", "animado"] as const) {
    it(`montar ${formato}: só o vídeo pede as pinturas sem texto`, async (t) => {
      if (process.platform === "win32" || (await semFonte())) return t.skip("sem shell POSIX ou sem Georgia");
      const dir = mkdtempSync(join(tmpdir(), "montar-16773-"));
      try {
        mkdirSync(join(dir, "pintura"));
        writeFileSync(join(dir, "spec.json"), JSON.stringify({ ...spec(Array(5).fill(scene)), formato }));
        for (let n = 1; n <= 5; n++) {
          writeFileSync(join(dir, `roteiro-${n}.jpg`), "x");
          for (let k = 0; k < 4; k++) writeFileSync(join(dir, "pintura", `tinta-${n}-${k}.jpg`), "x");
        }
        const fake = join(dir, "python-falso");
        writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$CARROSSEL_LIMPA" >> "${join(dir, "recebido")}"\n`, { mode: 0o755 });
        const r = spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts/carrossel-narrativo.ts"), "montar", "--dir", dir, "--python", fake], {
          cwd: ROOT,
          encoding: "utf8",
          env: { ...process.env, CARROSSEL_LIMPA: "herdado" },
        });
        assert.equal(r.status, 0, r.stdout + r.stderr);
        const recebido = readFileSync(join(dir, "recebido"), "utf8").split("\n").slice(0, -1);
        assert.deepEqual(recebido, Array(5).fill(formato === "video" ? cleanFramesDir(dir) : ""));
      } finally {
        rmSync(cleanFramesDir(dir), { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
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
  it("juntar: cenas sintéticas viram um vídeo sem som e com todos os quadros", { skip }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "juntar-16584-"));
    try {
      const svg = (fill: string) =>
        Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350"><rect width="1080" height="1350" fill="#fbfaf6"/>` +
            `<rect x="80" y="160" width="40" height="60" fill="#171411"/><rect x="140" y="160" width="40" height="60" fill="#171411"/>` +
            `<rect y="550" width="1080" height="800" fill="${fill}"/><circle cx="540" cy="950" r="200" fill="#ddaa33"/></svg>`,
        );
      mkdirSync(join(dir, "pintura"));
      // As entradas do `juntar`: a camada de texto (base-N.png) e as 16 pinturas sem texto (limpa-N.npy).
      for (const n of [1, 2]) {
        await sharp({ create: { width: 1080, height: 1350, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
          .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350"><rect x="80" y="160" width="40" height="60" fill="#fbfaf6"/><rect x="140" y="160" width="40" height="60" fill="#fbfaf6"/></svg>`), left: 0, top: 0 }])
          .png()
          .toFile(join(dir, "pintura", `base-${n}.png`));
        const npy = spawnSync(python, ["-c", `import sys,numpy as np; np.save(sys.argv[1], np.full((16,1350,1080,3), ${n * 60}, np.uint8))`, join(dir, "pintura", `limpa-${n}.npy`)], { encoding: "utf8", windowsHide: true });
        assert.equal(npy.status, 0, npy.stderr);
      }
      await sharp(svg("#fbfaf6")).jpeg().toFile(join(dir, "convite.jpg"));
      const out = join(dir, "video.mp4");
      // O próprio script sai com erro se o vídeo não tiver os 96 (capa) + 156 (card) + 108 (convite) quadros.
      const r = spawnSync(python, ["-B", "-P", join(SCRIPTS, "video_unico.py"), "juntar", dir, "2", out], { encoding: "utf8", windowsHide: true, timeout: 600_000 });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const probe = spawnSync("ffprobe", ["-v", "error", "-count_packets", "-show_entries", "stream=codec_type,nb_read_packets", "-of", "csv=p=0", out], { encoding: "utf8", windowsHide: true });
      assert.match(probe.stdout, /^video,360$/m);
      assert.doesNotMatch(probe.stdout, /audio/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
