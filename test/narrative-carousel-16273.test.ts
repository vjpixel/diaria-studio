/**
 * #16273 — carrossel narrativo pintado: spec, manifesto por notícia (não por
 * D1/D2/D3), texto que não cabe e o prompt próprio no Codex.
 */
import fs from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import sharp from "sharp";

import { collectSlides, collectVideo, parseScenes, assertCleanFrames, assertReelsCeiling, cleanFrameHashPath, cleanFramesDir, renderSceneBase, renderTextBase, retryNoImage, runPool, slideInputsHash, SHEET_REFUSED, slideRecordPath, slideTotal, staleScenes, videoInputsHash } from "../scripts/carrossel-narrativo.ts";
import { resolveVideoPython } from "../scripts/lib/diaria/video-montage-env.ts";
// @ts-expect-error — módulo JS sem tipos
import { checkAspect, generateWithCodex, recoverSessionImage, runWithTreeKill, turnCompleted } from "../scripts/codex-image.js";
import {
  buildStoryboardPrompt,
  instagramQueueMedia,
  manifestEntryProblem,
  NARRATIVE_MANIFEST,
  parseNarrativeSpec,
  resolveNarrativeCarousel,
  VIDEO_MAX_SCENES,
  VIDEO_SECONDS,
  videoSeconds,
  type NarrativeManifestEntry,
} from "../scripts/lib/narrative-carousel.ts";
import { isReelsEntry } from "../scripts/lib/social-feed-reconcile.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scene = { titulo: "T", texto: "X", elenco: "the YOUNG MAN", cena: "a man opens a door" };
const spec = { source_url: "https://n.test/a", personagens: "young man, blue cap", cenas: Array(5).fill(scene) };
const entryFor = (source_url: string, n = 6): NarrativeManifestEntry => ({
  source_url,
  media: Array.from({ length: n }, (_, i) => ({ type: i < n - 1 ? ("video" as const) : ("image" as const), url: `https://r2.test/${i}` })),
  stills: Array.from({ length: n }, (_, i) => `https://r2.test/${i}.jpg`),
});

function edition(urls: string[], manifest?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "narr-"));
  mkdirSync(join(dir, "_internal"));
  writeFileSync(join(dir, "_internal/01-approved.json"), JSON.stringify({ highlights: urls.map((url) => ({ url })) }));
  if (manifest !== undefined) writeFileSync(join(dir, NARRATIVE_MANIFEST), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  return dir;
}

describe("#16273 spec", () => {
  it("aceita de 5 a 9 cenas e recusa fora disso", () => {
    assert.equal(parseNarrativeSpec(spec).cenas.length, 5);
    assert.throws(() => parseNarrativeSpec({ ...spec, cenas: Array(4).fill(scene) }), /use de 5 a 9/);
    assert.throws(() => parseNarrativeSpec({ ...spec, cenas: Array(10).fill(scene) }), /use de 5 a 9/);
    assert.equal(parseNarrativeSpec({ ...spec, formato: "video" }).formato, "video");
    assert.throws(() => parseNarrativeSpec({ ...spec, formato: "video", cenas: Array(6).fill(scene) }), /use até 5 \(escolha editorial\)/);
  });
  it("lista todos os problemas de uma vez", () => {
    assert.throws(
      () => parseNarrativeSpec({ cenas: [...Array(4).fill(scene), { ...scene, texto: " " }] }),
      (e: Error) => /source_url/.test(e.message) && /personagens/.test(e.message) && /cenas\[5\]\.texto/.test(e.message),
    );
  });
  it("o prompt leva personagens, cena e a regra contra Noite Estrelada", () => {
    const p = buildStoryboardPrompt(parseNarrativeSpec(spec), scene, true);
    for (const part of ["young man, blue cap", "a man opens a door", "attached image", "no swirling sky"]) assert.ok(p.includes(part), part);
    assert.ok(!buildStoryboardPrompt(parseNarrativeSpec(spec), scene, false).includes("attached image"));
  });
  it("cena sem elenco é recusada; o prompt limita o elenco e fecha a ação no painel 13", () => {
    const { elenco: _, ...semElenco } = scene;
    assert.throws(() => parseNarrativeSpec({ ...spec, cenas: [...Array(4).fill(scene), semElenco] }), /cenas\[5\]\.elenco/);
    const p = buildStoryboardPrompt(parseNarrativeSpec(spec), scene, true);
    assert.match(p, /ONLY the YOUNG MAN\. Nobody else from CHARACTERS/);
    assert.match(p, /COMPLETE by panel 13/);
  });
});

describe("#16273 resolveNarrativeCarousel", () => {
  const silent = () => assert.fail("não devia avisar");
  it("segue a notícia quando a ordem dos destaques muda", () => {
    const m = [entryFor("https://n.test/a")];
    const antes = edition(["https://n.test/a", "https://n.test/b"], m);
    const depois = edition(["https://n.test/b", "https://n.test/a"], m);
    assert.equal(resolveNarrativeCarousel(antes, "d1", silent)?.source_url, "https://n.test/a");
    assert.equal(resolveNarrativeCarousel(antes, "d2", silent), null);
    assert.equal(resolveNarrativeCarousel(depois, "d1", silent), null);
    assert.equal(resolveNarrativeCarousel(depois, "d2", silent)?.source_url, "https://n.test/a");
  });
  it("sem manifesto e no 4º post: carrossel de sempre, sem aviso", () => {
    assert.equal(resolveNarrativeCarousel(edition(["https://n.test/a"]), "d1", silent), null);
    assert.equal(resolveNarrativeCarousel(edition(["https://n.test/a"], [entryFor("https://n.test/a")]), "um", silent), null);
  });
  it("casa a URL sem barra final nem UTM, e avisa quando a notícia não é destaque", () => {
    const m = [entryFor("https://n.test/a/?utm_source=x")];
    assert.ok(resolveNarrativeCarousel(edition(["https://n.test/a"], m), "d1", silent));
    const msgs: string[] = [];
    assert.equal(resolveNarrativeCarousel(edition(["https://n.test/z"], m), "d1", (x) => msgs.push(x)), null);
    assert.match(msgs.join(), /não é destaque/);
  });
  it("manifesto ilegível ou incompleto avisa e cai no de sempre", () => {
    for (const m of ["{quebrado", [{ ...entryFor("https://n.test/a"), stills: [] }]]) {
      const msgs: string[] = [];
      assert.equal(resolveNarrativeCarousel(edition(["https://n.test/a"], m), "d1", (x) => msgs.push(x)), null);
      assert.equal(msgs.length, 1);
    }
  });
  it("manifestEntryProblem recusa contagem e URL inválidas", () => {
    assert.equal(manifestEntryProblem(entryFor("https://n.test/a")), null);
    assert.match(manifestEntryProblem(entryFor("https://n.test/a", 5)) ?? "", /5 slides/);
    assert.match(manifestEntryProblem(entryFor("https://n.test/a", 11)) ?? "", /11 slides/);
    const http = entryFor("https://n.test/a");
    http.media[0].url = "http://x.test/a";
    assert.match(manifestEntryProblem(http) ?? "", /https/i);
    const video = { ...entryFor("https://n.test/a"), video: { url: "https://r2.test/v.mp4", cover: "https://r2.test/0.jpg" } };
    assert.equal(manifestEntryProblem(video), null);
    assert.match(manifestEntryProblem({ ...video, video: { url: "v.mp4", cover: "" } }) ?? "", /vídeo/);
  });
  it("publish-instagram manda os vídeos junto com os slides parados", () => {
    const src = readFileSync(join(ROOT, "scripts/publish-instagram.ts"), "utf8");
    assert.match(src, /narrative\s*\?\s*narrative\.stills/);
    assert.match(src, /instagramQueueMedia\(imageUrl, imageUrls, narrative\)/);
    assert.match(src, /single && { media_type: "REELS" }/);
    const e = entryFor("https://n.test/a");
    assert.deepEqual(instagramQueueMedia("c", ["a", "b"], e), { image_url: "c", image_urls: ["a", "b"], carousel_media: e.media });
    assert.deepEqual(instagramQueueMedia("c", ["a", "b"], null), { image_url: "c", image_urls: ["a", "b"] });
    assert.deepEqual(instagramQueueMedia("c", ["c"], null), { image_url: "c" });
  });
  it("vídeo único vai como REELS que o Worker aceita, e a reconciliação acha o post no ar", async () => {
    // Caminho não literal: os tipos do Worker não entram no typecheck dos testes da raiz.
    const worker = pathToFileURL(join(ROOT, "workers/linkedin-cron/src/index.ts")).href;
    const { validateReelsFields } = (await import(worker)) as { validateReelsFields: (body: object, env: object) => unknown };
    const video = { url: "https://r2.test/v.mp4", cover: "https://r2.test/0.jpg" };
    const media = instagramQueueMedia("https://x.test/c.jpg", ["a", "b"], { ...entryFor("https://n.test/a"), video });
    assert.deepEqual(media, { image_url: null, media_type: "REELS", video_url: video.url, cover_url: video.cover });
    // O Worker de verdade aceita o corpo; com imagem junto, recusa (#16584).
    const body = { channel: "instagram" as const, ...media };
    assert.equal(validateReelsFields(body, {}), null);
    assert.ok(validateReelsFields({ ...body, image_url: "https://x.test/c.jpg" }, {}));
    const at = "2026-12-24T12:00:00-03:00";
    const post = { platform: "instagram", destaque: "d2", url: null, status: "scheduled", scheduled_at: at, carousel_format: "video" };
    assert.equal(isReelsEntry({ ...post, media_type: "REELS" } as never), true);
    assert.equal(isReelsEntry(post as never), false);
  });
});

describe("#16273 produção", () => {
  it("collectSlides recusa slide faltando, de texto ou pintura antigos, e com aviso", () => {
    const dir = mkdtempSync(join(tmpdir(), "narr-"));
    mkdirSync(join(dir, "pintura"));
    const cenas = [scene, { ...scene, titulo: "T2" }];
    for (const f of ["slide-1.mp4", "slide-1.jpg", "slide-2.mp4", "convite.jpg", "roteiro-1.jpg", "roteiro-2.jpg"]) writeFileSync(join(dir, f), "x");
    for (const n of [1, 2]) for (const k of [0, 1, 2, 3]) writeFileSync(join(dir, "pintura", `tinta-${n}-${k}.jpg`), "x");
    const record = (n: number, avisos = "") => writeFileSync(slideRecordPath(dir, n), JSON.stringify({ hash: slideInputsHash(dir, cenas[n - 1], n), avisos }));
    assert.throws(() => collectSlides(dir, cenas), /slide-2\.jpg/);
    writeFileSync(join(dir, "slide-2.jpg"), "x");
    record(1);
    assert.throws(() => collectSlides(dir, cenas), /slide 2 desatualizado/);
    record(2);
    assert.equal(collectSlides(dir, cenas).length, 3);
    assert.throws(() => collectSlides(dir, [cenas[0], { ...cenas[1], texto: "corrigido" }]), /slide 2 desatualizado/);
    writeFileSync(join(dir, "pintura", "tinta-1-3.jpg"), "nova");
    assert.throws(() => collectSlides(dir, cenas), /slide 1 desatualizado/);
    record(1, "pintura 7 não bate");
    assert.throws(() => collectSlides(dir, cenas), /pintura 7 não bate/);
    assert.equal(collectSlides(dir, cenas, true).length, 3);
  });
  it("collectVideo recusa vídeo ausente ou de slides antigos", () => {
    const dir = mkdtempSync(join(tmpdir(), "narr-"));
    mkdirSync(join(dir, "pintura"));
    for (const f of ["slide-1.mp4", "slide-2.mp4", "convite.jpg", "video.mp4"]) writeFileSync(join(dir, f), "x");
    assert.throws(() => collectVideo(dir, 2), /rode "juntar"/);
    writeFileSync(join(dir, "pintura/video.json"), JSON.stringify({ hash: videoInputsHash(dir, 2) }));
    assert.equal(collectVideo(dir, 2), join(dir, "video.mp4"));
    writeFileSync(join(dir, "slide-2.mp4"), "novo");
    assert.throws(() => collectVideo(dir, 2), /slides antigos/);
  });
  it("staleScenes: só o hash gravado e diferente conta", () => {
    const rec: Record<number, string | null> = { 1: "a", 2: "velho", 3: null };
    assert.deepEqual(staleScenes([1, 2, 3], (n) => rec[n], () => "a"), [2]);
  });
  it("CLI: --help não roda o passo; spec mudada depois do roteiro barra os passos seguintes", () => {
    const dir = mkdtempSync(join(tmpdir(), "narr-"));
    const run = (...args: string[]) =>
      spawnSync(process.execPath, ["--import", "tsx", "scripts/carrossel-narrativo.ts", ...args], { cwd: ROOT, encoding: "utf8" });
    writeFileSync(join(dir, "spec.json"), JSON.stringify(spec));
    const help = run("pintar", "--dir", dir, "--refazer", "--help");
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--refazer/);
    mkdirSync(join(dir, "pintura"));
    for (const n of [1, 2, 3, 4, 5]) writeFileSync(join(dir, `roteiro-${n}.jpg`), "x");
    writeFileSync(join(dir, "pintura/roteiro-2.sha"), "de outra spec");
    for (const step of ["pintar", "montar", "subir"]) {
      const r = run(step, "--dir", dir, "--edition-dir", dir);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /spec mudou depois do roteiro das cenas 2/, step);
    }
  });
  it("folha 3:2 é recusada na tolerância do carrossel; 4:3 passa", () => {
    assert.match(checkAspect(1536, 1024, 2160, 1600, undefined, 1.04) ?? "", /proporção errada/);
    assert.equal(checkAspect(1448, 1086, 2160, 1600, undefined, 1.04), null);
  });
  it("parseScenes", () => {
    assert.deepEqual(parseScenes(undefined, 3), [1, 2, 3]);
    assert.deepEqual(parseScenes("2, 3,2", 3), [2, 3]);
    for (const v of ["0", "4", "x", ""]) assert.throws(() => parseScenes(v, 3), /--cenas/);
  });
  it("runPool respeita o limite e uma falha não para as outras", async () => {
    let now = 0;
    let max = 0;
    const done: number[] = [];
    const failures = await runPool([1, 2, 3, 4, 5], 2, async (n) => {
      max = Math.max(max, ++now);
      await new Promise((r) => setTimeout(r, 5));
      now--;
      if (n === 2) throw new Error("x");
      done.push(n);
    });
    assert.equal(max, 2);
    assert.deepEqual(done.sort(), [1, 3, 4, 5]);
    assert.deepEqual(failures.map((f) => f.item), [2]);
  });
  it("Codex sem imagem repete uma vez; outro erro sobe na hora", async () => {
    let n = 0;
    const falha = (msg: string, ate: number) => async () => {
      if (++n <= ate) throw new Error(msg);
    };
    await retryNoImage(falha("NO_IMAGE_FILE: x", 1), () => {});
    assert.equal(n, 2);
    n = 0;
    await assert.rejects(retryNoImage(falha("NO_IMAGE_FILE: x", 9), () => {}), /NO_IMAGE_FILE/);
    assert.equal(n, 2);
    n = 0;
    await assert.rejects(retryNoImage(falha("QUOTA", 9), () => {}), /QUOTA/);
    assert.equal(n, 1);
    n = 0;
    await retryNoImage(falha("CODEX_TIMEOUT após 600s", 1), () => {});
    assert.equal(n, 2);
  });

  // Evento `turn.completed`: learn.chatgpt.com/docs/non-interactive-mode e sessões reais de 23/12/2026.
  it("turno completo encerra mesmo com o processo preso", async () => {
    const code = 'console.log(JSON.stringify({type:"turn.completed"})); setInterval(() => {}, 1000)';
    const t0 = Date.now();
    const r = await runWithTreeKill(process.execPath, ["-e", code], { timeoutMs: 20_000, env: process.env, isDone: turnCompleted });
    assert.equal(r.status, 0);
    assert.ok(Date.now() - t0 < 15_000);
    assert.equal(turnCompleted('{"type":"item.completed","item":{"text":"turn.completed"}}'), false);
  });

  it("aproveita a única imagem da sessão que o Codex não copiou; com duas, não adivinha", () => {
    const root = mkdtempSync(join(tmpdir(), "cx-"));
    const id = "01a2a268-c091-72c1-8096-987c7a1fbf78";
    mkdirSync(join(root, id));
    writeFileSync(join(root, id, "exec-1.png"), "um");
    const out = join(root, "image.png");
    const stdout = JSON.stringify({ type: "thread.started", thread_id: id });
    assert.equal(recoverSessionImage(out, stdout, root), true);
    assert.equal(readFileSync(out, "utf8"), "um");
    writeFileSync(join(root, id, "exec-2.png"), "dois");
    assert.equal(recoverSessionImage(out, stdout, root), false);
    assert.equal(recoverSessionImage(out, "", root), false);
  });

  it("pasta temporária presa no Windows não esconde o erro real do Codex", async (t) => {
    t.mock.method(fs, "rmSync", () => {
      throw new Error("EPERM, Permission denied");
    });
    t.mock.method(console, "error", () => {});
    const run = () => ({ status: null, stdout: "", stderr: "", error: Object.assign(new Error("t"), { code: "ETIMEDOUT" }) });
    await assert.rejects(generateWithCodex({ raw_prompt: "x" }, "nao-usado.jpg", {}, run), /^Error: CODEX_TIMEOUT/);
  });

  // Precisa do Python com OpenCV (o da montagem de vídeo); a CI não tem.
  const py = resolveVideoPython({ flag: undefined, env: process.env.DIARIA_VIDEO_PYTHON, platform: process.platform, home: homedir(), exists: existsSync }).python;
  const semCv = spawnSync(py, ["-c", "import cv2, numpy"]).status !== 0 && "sem Python com OpenCV";
  it("pintura.py: linha mais baixa na folha não faz o cenário saltar; pintura certa casa, a de outra cena não", { skip: semCv }, () => {
    const r = spawnSync(py, ["-B", join(ROOT, "test/fixtures/pintura-estabilizar-16273.test.py"), join(ROOT, "scripts/carrossel")], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  it("#17653: `pintura.py revisao` grava a folha recortada e sai com 3 só na folha recusada", { skip: semCv }, () => {
    const dir = mkdtempSync(join(tmpdir(), "revisao-"));
    const script = join(ROOT, "scripts/carrossel/pintura.py");
    const run = (...a: string[]) => spawnSync(py, ["-B", ...a], { encoding: "utf8" });
    // Folha lisa 1600x2000; na torta, o cenário anda a cada linha.
    const make = (out: string, shift: number) => run("-c", [
      "import sys, numpy as np, cv2",
      "c = np.random.default_rng(1).integers(0, 255, (125, 100, 3), np.uint8)",
      "c = cv2.resize(c, (400, 500), interpolation=cv2.INTER_NEAREST)",
      "rows = [np.tile(np.roll(c, int(sys.argv[2]) * r, axis=0), (1, 4, 1)) for r in range(4)]",
      "cv2.imwrite(sys.argv[1], np.vstack(rows))",
    ].join("\n"), out, String(shift));
    const ok = join(dir, "ok.png");
    assert.equal(make(ok, 0).status, 0);
    const saida = join(dir, "revisao.jpg");
    const r = run(script, "revisao", ok, saida);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(existsSync(saida));
    // Cada linha 10% abaixo da anterior: somadas, passam do que o enquadramento aceita.
    const torta = join(dir, "torta.png");
    assert.equal(make(torta, 50).status, 0);
    const recusada = run(script, "revisao", torta, saida);
    assert.equal(recusada.status, SHEET_REFUSED, recusada.stdout + recusada.stderr);
    assert.match(recusada.stderr, /refazer o roteiro/);
    const ilegivel = run(script, "revisao", join(dir, "nao-existe.png"), saida);
    assert.equal(ilegivel.status, 1, "folha que nem abre é erro, não vira folha crua");
  });

  it("video_unico.py: bate todas as letras na ordem, com o acento junto da linha", { skip: semCv }, () => {
    const r = spawnSync(py, ["-B", join(ROOT, "test/fixtures/video-unico-16273.py"), join(ROOT, "scripts/carrossel")], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  /** Roda o CLI de verdade com um "Python" de mentira no `--python`: não precisa de OpenCV. */
  function cli(step: string, fake: string, extra: (dir: string) => void = () => {}) {
    const dir = mkdtempSync(join(tmpdir(), "cli-"));
    writeFileSync(join(dir, "spec.json"), JSON.stringify({ ...spec, formato: "video" }));
    writeFileSync(join(dir, "roteiro-1.jpg"), "folha");
    extra(dir);
    const python = join(dir, "python-falso.sh");
    writeFileSync(python, `#!/bin/sh\n${fake}\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts/carrossel-narrativo.ts"), step, "--dir", dir, "--cenas", "1", "--python", python], { cwd: ROOT, encoding: "utf8" });
    return { dir, status: r.status, out: r.stdout + r.stderr };
  }
  const noShell = process.platform === "win32" && "o dublê é um script sh";

  it("#17653: o passo `revisao` da CLI chama o recorte do pintura.py e repete os avisos", { skip: noShell }, () => {
    // Argumentos: -P pintura.py revisao ENTRADA SAIDA.
    const r = cli("revisao", 'echo "[aviso] linha 2 do roteiro"; echo "$3 $4" > "$5"');
    assert.equal(r.status, 0, r.out);
    assert.equal(readFileSync(join(r.dir, "revisao-1.jpg"), "utf8").trim(), `revisao ${join(r.dir, "roteiro-1.jpg")}`);
    assert.match(r.out, /cena 1: \[aviso\] linha 2/);
  });
  it("#17653: Python quebrado no passo `revisao` derruba o passo", { skip: noShell }, () => {
    const r = cli("revisao", "echo \"ModuleNotFoundError: No module named 'cv2'\" >&2; exit 1");
    assert.notEqual(r.status, 0);
    assert.match(r.out, /No module named 'cv2'/);
    assert.ok(!existsSync(join(r.dir, "revisao-1.jpg")));
  });
  it("#17653: folha recusada no passo `revisao` da CLI apaga o roteiro, e não grava folha", { skip: noShell }, () => {
    const r = cli("revisao", 'echo "o enquadramento muda demais" >&2; exit 3');
    assert.equal(r.status, 0, r.out);
    assert.ok(!existsSync(join(r.dir, "roteiro-1.jpg")));
    assert.ok(!existsSync(join(r.dir, "revisao-1.jpg")));
    assert.match(r.out, /roteiro descartado/);
  });
  it("#17653: pintura feita sobre o enquadramento anterior não monta em silêncio", { skip: noShell }, () => {
    // O hash antigo: só o roteiro, sem o enquadramento.
    const h = (b: string | Buffer) => createHash("sha256").update(b);
    const r = cli("montar", "exit 0", (dir) => {
      mkdirSync(join(dir, "pintura"));
      writeFileSync(join(dir, "pintura", "tinta-1.sha"), h(h("folha").digest()).digest("hex"));
    });
    assert.notEqual(r.status, 0);
    assert.match(r.out, /enquadramento anterior, nas cenas 1/);
  });

  it("texto que cabe vira fundo 1080x1350; o que não cabe pede reescrita", async () => {
    const m = await sharp(await renderTextBase({ titulo: "Um título curto", texto: "Uma frase & meia." }, 2)).metadata();
    assert.deepEqual([m.width, m.height], [1080, 1350]);
    await assert.rejects(renderTextBase({ titulo: "Curto", texto: "palavra ".repeat(80) }, 2), /reescrever mais curto/);
    await assert.rejects(renderTextBase({ titulo: "a".repeat(60), texto: "Curto" }, 2), /não cabe na largura/);
  });
  it("#16669: a capa mostra só o título, sem o texto de apoio e sem numeração", async () => {
    const capa = (texto: string) => renderTextBase({ titulo: "Um título curto", texto }, 1, 6);
    assert.deepEqual(await capa("Um texto."), await capa("Outro texto, bem diferente."));
    assert.deepEqual(await capa("x"), await renderTextBase({ titulo: "Um título curto", texto: "x" }, 1));
  });
  it("#16669: carrossel numera o canto; vídeo não", async () => {
    const card = { titulo: "Um título curto", texto: "Uma frase." };
    const cenas = Array(5).fill(scene);
    assert.equal(slideTotal({ formato: "desenho", cenas }), 6);
    assert.equal(slideTotal({ formato: "video", cenas }), undefined);
    /** Opacidade máxima no canto de cima à direita, onde vai o 2/6. */
    const corner = async (total: number | undefined) =>
      (await sharp(await renderTextBase(card, 2, total)).extract({ left: 900, top: 30, width: 130, height: 50 }).extractChannel(3).raw().toBuffer()).reduce((a, b) => Math.max(a, b), 0);
    assert.ok((await corner(slideTotal({ formato: "desenho", cenas }))) > 0);
    assert.equal(await corner(slideTotal({ formato: "video", cenas })), 0);
  });
  it("#16669: o montar numera o carrossel e não o vídeo", async () => {
    const cenas = Array(5).fill(scene);
    assert.deepEqual(await renderSceneBase({ formato: "desenho", cenas }, 2), await renderTextBase(scene, 2, 6));
    assert.deepEqual(await renderSceneBase({ formato: "video", cenas }, 2), await renderTextBase(scene, 2));
  });
  it("#16669: pinturas sem texto ficam fora de data/, e a falta delas diz o que rodar", () => {
    const dir = join(ROOT, "data/editions/2612/261224/_internal/carrossel/video-x");
    assert.ok(cleanFramesDir(dir).startsWith(tmpdir()));
    assert.notEqual(cleanFramesDir(dir), cleanFramesDir(`${dir}y`));
    assert.throws(() => assertCleanFrames(dir, ["a", "b"]), /cenas 1, 2 .*montar --cenas 1,2/);
  });
  it("#16669: pintura sem texto de outra rodada não entra no juntar", () => {
    const dir = mkdtempSync(join(tmpdir(), "limpa-"));
    try {
      mkdirSync(cleanFramesDir(dir), { recursive: true });
      for (const n of [1, 2]) writeFileSync(join(cleanFramesDir(dir), `limpa-${n}.npy`), "x");
      writeFileSync(cleanFrameHashPath(dir, 1), "atual");
      writeFileSync(cleanFrameHashPath(dir, 2), "antiga");
      assert.throws(() => assertCleanFrames(dir, ["atual", "atual"]), /cenas 2 /);
      writeFileSync(cleanFrameHashPath(dir, 2), "atual");
      assertCleanFrames(dir, ["atual", "atual"]);
    } finally {
      rmSync(cleanFramesDir(dir), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("#16669: a duração do vídeo é 34,5 s e os tempos da montagem em Python são os mesmos", () => {
    assert.equal(videoSeconds(VIDEO_MAX_SCENES), 34.5);
    const py = readFileSync(join(ROOT, "scripts/carrossel/video_unico.py"), "utf8");
    assert.match(py, new RegExp(`CAPA, CARD, FECHO = ${VIDEO_SECONDS.capa}\\.0, ${VIDEO_SECONDS.card}, ${VIDEO_SECONDS.convite}\\b`));
    assert.doesNotMatch(py, /\bTETO\b/);
  });
  it("#17599: o teto técnico do Reels vem do config do publicador, separado das 5 cenas", () => {
    const config = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
    assert.doesNotThrow(() => assertReelsCeiling(config, VIDEO_MAX_SCENES + 1)); // @diar.ia.br sem teto
    const capped = { publishing: { shorts: { instagram_api_max_seconds: 30 } } };
    assert.throws(() => assertReelsCeiling(capped, VIDEO_MAX_SCENES), /34.5 s.*teto de 30 s/);
  });
  it("raw_prompt vai ao Codex sem o texto padrão", async () => {
    const dir = mkdtempSync(join(tmpdir(), "narr-"));
    let sent = "";
    await assert.rejects(
      generateWithCodex({ raw_prompt: "FOLHA" }, join(dir, "o.jpg"), {}, (_a: string[], prompt: string) => {
        sent = prompt;
        return { status: 1, stderr: "parou" };
      }),
      /CODEX_FAILED/,
    );
    assert.equal(sent, "FOLHA");
    rmSync(dir, { recursive: true, force: true });
  });
});
