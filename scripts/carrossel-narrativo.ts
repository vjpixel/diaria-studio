#!/usr/bin/env tsx
/**
 * carrossel-narrativo.ts (#16273) — produz o carrossel narrativo pintado de um
 * destaque, só pela assinatura do Codex (nunca por API paga).
 *
 * Uso, um passo por vez (cada um pula o que já está pronto):
 *   npx tsx scripts/carrossel-narrativo.ts roteiro --dir DIR [--cenas 2,5] [--refazer] [--paralelo 4]
 *   npx tsx scripts/carrossel-narrativo.ts pintar  --dir DIR [--cenas …] [--refazer] [--paralelo 4]
 *   npx tsx scripts/carrossel-narrativo.ts montar  --dir DIR [--cenas …] [--cta CTA.jpg] [--python EXE]
 *   npx tsx scripts/carrossel-narrativo.ts subir   --dir DIR --edition-dir EDICAO
 *
 * DIR tem o `spec.json` (`NarrativeSpec`, scripts/lib/narrative-carousel.ts):
 *   { "source_url": "https://…", "personagens": "…", "referencia": "personagens.jpg",
 *     "cenas": [{ "titulo": "…", "texto": "…", "cena": "…" }] }
 *
 * Depois do `roteiro`, conferir cada `roteiro-N.jpg` ANTES de pintar: no piloto,
 * 5 de 6 folhas precisaram de correção (rosto trocado, movimento para trás).
 * `subir` publica os arquivos no R2 e grava `_internal/carrossel-narrativo.json`,
 * que o `publish-instagram.ts --schedule` lê: só rodar com o visual aprovado.
 * Consumo: 5 imagens do Codex por cena.
 */
import "dotenv/config";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
// @ts-expect-error — módulo JS sem tipos
import { generateWithCodex } from "./codex-image.js";
import { isMainModule, parseArgs } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { resolveVideoPython } from "./lib/diaria/video-montage-env.ts";
import {
  buildStoryboardPrompt,
  manifestEntryProblem,
  NARRATIVE_MANIFEST,
  PAINT_PROMPT,
  parseNarrativeSpec,
  readNarrativeManifest,
  type NarrativeManifestEntry,
  type NarrativeScene,
  type NarrativeSpec,
} from "./lib/narrative-carousel.ts";
import { loadR2UploadConfig, reuseOrUploadToR2 } from "./lib/r2-object-upload.ts";
import { assertBrandSerifAvailable } from "./lib/shared/assert-brand-font.ts";
import { COLORS } from "./lib/shared/design-tokens.ts";
import { esc } from "./lib/social-card-4x5.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PY = join(ROOT, "scripts/carrossel/pintura.py");
const W = 1080;
const H = 1350;
/** Onde a pintura começa (igual a TOPO em pintura.py) e a última linha de base do texto. */
const ART_TOP = 550;
const TEXT_BOTTOM = ART_TOP - 20;
const PAD = 80;

/** Roda `fn` em até `limit` ao mesmo tempo; devolve as falhas em vez de parar as outras. */
export async function runPool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<Array<{ item: T; error: Error }>> {
  const failures: Array<{ item: T; error: Error }> = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        await fn(item);
      } catch (e) {
        failures.push({ item, error: e as Error });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return failures;
}

/** `--cenas 2,5` → [2, 5]; ausente = todas. Lança fora do intervalo. */
export function parseScenes(value: string | undefined, total: number): number[] {
  if (value === undefined) return Array.from({ length: total }, (_, i) => i + 1);
  const list = value.split(",").map((s) => Number(s.trim()));
  if (!list.length || list.some((n) => !Number.isInteger(n) || n < 1 || n > total)) throw new Error(`--cenas: use números de 1 a ${total}`);
  return [...new Set(list)];
}

async function textWidth(text: string, size: number, weight: number): Promise<number> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="200"><rect width="4000" height="200" fill="#fff"/><text x="10" y="120" font-family="Georgia" font-size="${size}" font-weight="${weight}">${esc(text)}</text></svg>`;
  return (await sharp(Buffer.from(svg)).trim().toBuffer({ resolveWithObject: true })).info.width;
}

async function wrap(text: string, size: number, weight: number): Promise<string[]> {
  const lines: string[] = [];
  let line = "";
  for (const word of text.trim().split(/\s+/)) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && (await textWidth(candidate, size, weight)) > W - 2 * PAD) {
      lines.push(line);
      line = word;
    } else line = candidate;
  }
  return [...lines, line];
}

/** Fundo do slide com o texto. Texto que não cabe é REESCRITO, nunca encolhido: lança. */
export async function renderTextBase(scene: Pick<NarrativeScene, "titulo" | "texto">, n: number): Promise<Buffer> {
  const size = n === 1 ? 70 : 62;
  let y = 86;
  let svg = `<text x="${PAD}" y="68" font-family="Geist, 'Segoe UI', sans-serif" font-size="28" font-weight="600" fill="${COLORS.brand}">diar.ia.br</text>`;
  for (const l of await wrap(scene.titulo, size, 700)) {
    y += size * 1.15;
    svg += `<text x="${PAD}" y="${y}" font-family="Georgia" font-size="${size}" font-weight="700" fill="${COLORS.ink}">${esc(l)}</text>`;
  }
  y += 20;
  for (const l of await wrap(scene.texto, 44, 400)) {
    y += 44 * 1.32;
    svg += `<text x="${PAD}" y="${y}" font-family="Georgia" font-size="44" fill="${COLORS.ink}">${esc(l)}</text>`;
  }
  if (y > TEXT_BOTTOM) throw new Error(`slide ${n}: o texto passa ${Math.round(y - TEXT_BOTTOM)} px da faixa; reescrever mais curto`);
  return sharp({ create: { width: W, height: H, channels: 3, background: COLORS.paper } })
    .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${svg}</svg>`), left: 0, top: 0 }])
    .png()
    .toBuffer();
}

function runPython(python: string, args: string[]): Promise<void> {
  return new Promise((ok, fail) => {
    const p = spawn(python, ["-P", PY, ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", (e) => fail(new Error(`${python}: ${e.message}`)));
    p.on("close", (code) => {
      if (code === 0) {
        if (out.trim()) console.log(out.trim());
        ok();
      } else fail(new Error(`pintura.py ${args[0]} (exit ${code}): ${out.trim().slice(-600)}`));
    });
  });
}

/** Uma imagem do Codex. As referências vão por uma pasta temporária: o CLI não aceita espaço no caminho. */
async function codex(prompt: string, out: string, refs: string[]): Promise<void> {
  const cfg = (JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")) as { codex?: object }).codex ?? {};
  const tmp = mkdtempSync(join(tmpdir(), "carrossel-"));
  try {
    const reference_images = refs.map((r, i) => {
      const f = join(tmp, `ref${i}.jpg`);
      copyFileSync(r, f);
      return f;
    });
    const t0 = Date.now();
    await generateWithCodex({ raw_prompt: prompt, final_width: 2160, final_height: 1600, reference_images }, out, cfg);
    console.log(`${basename(out)}: ${Math.round((Date.now() - t0) / 1000)} s`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function report(failures: Array<{ item: unknown; error: Error }>): number {
  for (const f of failures) console.error(`FALHOU ${JSON.stringify(f.item)}: ${f.error.message}`);
  return failures.length ? 1 : 0;
}

/** Slides na ordem, com o convite no fim. Lança se faltar qualquer arquivo. */
export function collectSlides(dir: string, scenes: number): Array<{ media: string; still: string }> {
  const slides = Array.from({ length: scenes }, (_, i) => ({ media: join(dir, `slide-${i + 1}.mp4`), still: join(dir, `slide-${i + 1}.jpg`) }));
  const cta = join(dir, "convite.jpg");
  slides.push({ media: cta, still: cta });
  const missing = [...new Set(slides.flatMap((s) => [s.media, s.still]))].filter((f) => !existsSync(f));
  if (missing.length) throw new Error(`faltam slides (rode "montar"): ${missing.map((f) => basename(f)).join(", ")}`);
  return slides;
}

async function upload(dir: string, spec: NarrativeSpec, editionDir: string): Promise<number> {
  const edition = basename(editionDir);
  if (!/^\d{6}$/.test(edition) || !existsSync(join(editionDir, "_internal"))) throw new Error(`--edition-dir: ${editionDir} não é uma edição`);
  const cfg = loadR2UploadConfig(process.env);
  if (!cfg.ready) throw new Error(`R2 sem configuração: ${cfg.missing.join(", ")}`);
  const deps = { fetch: (u: string, i?: RequestInit) => fetch(u, i), now: () => new Date() };
  const put = async (file: string) => {
    const body = readFileSync(file);
    const hash = createHash("sha256").update(body).digest("hex").slice(0, 12);
    const video = file.endsWith(".mp4");
    const key = `carrossel/${edition}/${basename(file).replace(/\.\w+$/, "")}-${hash}.${video ? "mp4" : "jpg"}`;
    const { url } = await reuseOrUploadToR2(deps, cfg.config, key, body, video ? "video/mp4" : "image/jpeg");
    return { type: video ? ("video" as const) : ("image" as const), url };
  };
  const entry: NarrativeManifestEntry = { source_url: spec.source_url, media: [], stills: [] };
  for (const s of collectSlides(dir, spec.cenas.length)) {
    const media = await put(s.media);
    entry.media.push(media);
    entry.stills.push(s.still === s.media ? media.url : (await put(s.still)).url);
  }
  const problem = manifestEntryProblem(entry);
  if (problem) throw new Error(`manifesto inválido: ${problem}`);
  const others = readNarrativeManifest(editionDir).filter((e) => e.source_url !== entry.source_url);
  writeFileSync(join(editionDir, NARRATIVE_MANIFEST), JSON.stringify([...others, entry], null, 2) + "\n");
  console.log(`${NARRATIVE_MANIFEST}: ${entry.media.length} slides de ${entry.source_url}`);
  return 0;
}

async function main(): Promise<number> {
  const { positional, values, flags } = parseArgs(process.argv.slice(2));
  const step = positional[0];
  if (!values.dir || !["roteiro", "pintar", "montar", "subir"].includes(step ?? "")) {
    console.error("Uso: carrossel-narrativo.ts roteiro|pintar|montar|subir --dir DIR [--cenas 2,5] [--refazer] [--paralelo 4] [--cta F] [--edition-dir E]");
    return 2;
  }
  const dir = resolve(values.dir);
  const spec = parseNarrativeSpec(JSON.parse(readFileSync(join(dir, "spec.json"), "utf8")));
  const scenes = parseScenes(values.cenas, spec.cenas.length);
  const limit = Number(values.paralelo ?? 4);
  if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new Error("--paralelo: use de 1 a 8");
  const redo = flags.has("refazer");
  const at = (name: string) => join(dir, name);
  const python = () => resolveVideoPython({ flag: values.python, env: process.env.DIARIA_VIDEO_PYTHON, platform: process.platform, home: homedir(), exists: existsSync }).python;
  const wip = at("pintura");
  mkdirSync(wip, { recursive: true });
  /** Pinturas de uma cena: valem só para o roteiro de que saíram. */
  const dropPaint = (n: number) => [0, 1, 2, 3].forEach((k) => rmSync(join(wip, `tinta-${n}-${k}.jpg`), { force: true }));

  if (step === "roteiro") {
    const ref = spec.referencia ? at(spec.referencia) : null;
    if (ref && !existsSync(ref)) throw new Error(`referencia não encontrada: ${ref}`);
    const todo = scenes.filter((n) => redo || !existsSync(at(`roteiro-${n}.jpg`)));
    return report(
      await runPool(todo, limit, async (n) => {
        await codex(buildStoryboardPrompt(spec, spec.cenas[n - 1], ref !== null), at(`roteiro-${n}.jpg`), ref ? [ref] : []);
        dropPaint(n);
      }),
    );
  }

  const absent = scenes.filter((n) => !existsSync(at(`roteiro-${n}.jpg`)));
  if (step !== "subir" && absent.length) throw new Error(`sem roteiro das cenas ${absent.join(", ")}`);

  if (step === "pintar") {
    const todo: Array<{ n: number; k: number }> = [];
    for (const n of scenes) {
      if (redo) dropPaint(n);
      const ks = [0, 1, 2, 3].filter((k) => !existsSync(join(wip, `tinta-${n}-${k}.jpg`)));
      if (ks.length) await runPython(python(), ["guias", at(`roteiro-${n}.jpg`), join(wip, `guia-${n}`)]);
      todo.push(...ks.map((k) => ({ n, k })));
    }
    return report(await runPool(todo, limit, ({ n, k }) => codex(PAINT_PROMPT, join(wip, `tinta-${n}-${k}.jpg`), [join(wip, `guia-${n}-${k}.jpg`)])));
  }

  if (step === "montar") {
    await assertBrandSerifAvailable("carrossel-narrativo");
    const py = python();
    const failures = await runPool(scenes, 2, async (n) => {
      const base = join(wip, `base-${n}.png`);
      writeFileSync(base, await renderTextBase(spec.cenas[n - 1], n));
      await runPython(py, ["montar", at(`roteiro-${n}.jpg`), join(wip, `tinta-${n}`), base, at(`slide-${n}.mp4`), at(`slide-${n}.jpg`), at(`prova-${n}.jpg`)]);
    });
    if (values.cta) await sharp(resolve(values.cta)).resize(W, H).jpeg({ quality: 92 }).toFile(at("convite.jpg"));
    else if (!existsSync(at("convite.jpg"))) console.warn('[aviso] sem convite.jpg: passe --cta com o "04-d*-carousel-cta-4x5.jpg" da edição');
    return report(failures);
  }

  if (!values["edition-dir"]) throw new Error("subir exige --edition-dir");
  return upload(dir, spec, resolve(values["edition-dir"]));
}

if (isMainModule(import.meta.url)) runCli(main);
