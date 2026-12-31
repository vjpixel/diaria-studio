#!/usr/bin/env tsx
/**
 * carrossel-narrativo.ts (#16273) — produz o carrossel narrativo pintado de um
 * destaque, pelo gerador do uso (`image_generator_by_use.carrossel` ou `.video`,
 * #17645): `agy` ou Codex, os dois por assinatura. Com o `agy` de principal, o
 * Codex é a reserva. A API do Google só entra como último recurso, depois da
 * falha real do Codex (#17649).
 *
 * Uso, um passo por vez (cada um pula o que já está pronto):
 *   npx tsx scripts/carrossel-narrativo.ts personagens --dir DIR [--refazer]   (gera a `referencia` da spec)
 *   npx tsx scripts/carrossel-narrativo.ts roteiro --dir DIR [--cenas 2,5] [--refazer] [--paralelo 4]
 *   npx tsx scripts/carrossel-narrativo.ts revisao --dir DIR [--cenas …]   (grava `revisao-N.jpg`, o que o revisor vê; folha recusada descarta o roteiro)
 *   npx tsx scripts/carrossel-narrativo.ts pintar  --dir DIR [--cenas …] [--refazer] [--paralelo 4]
 *   npx tsx scripts/carrossel-narrativo.ts montar  --dir DIR [--cenas …] [--cta CTA.jpg] [--python EXE]
 *   npx tsx scripts/carrossel-narrativo.ts juntar  --dir DIR   (só `"formato": "video"`: os slides viram um vídeo)
 *   npx tsx scripts/carrossel-narrativo.ts subir   --dir DIR --edition-dir EDICAO [--aceitar-avisos]
 *
 * Spec com `pessoa_publica` (#18009): o `personagens` busca a foto de licença livre na
 * Wikimedia e a passa como referência; origem e licença ficam em `retrato.json`.
 *
 * DIR tem o `spec.json` (`NarrativeSpec`, scripts/lib/narrative-carousel.ts):
 *   { "source_url": "https://…", "personagens": "…", "referencia": "personagens.jpg",
 *     "cenas": [{ "titulo": "…", "texto": "…", "elenco": "…", "cena": "…" }] }
 *
 * Depois do `roteiro`, conferir cada `roteiro-N.jpg` ANTES de pintar: no piloto,
 * 5 de 6 folhas precisaram de correção (rosto trocado, movimento para trás).
 * `subir` publica os arquivos no R2 e grava `_internal/carrossel-narrativo.json`,
 * que o `publish-instagram.ts --schedule` lê: só rodar com o visual aprovado.
 * Cena alterada na spec depois do roteiro dá erro até o `--refazer`; slide feito
 * de texto ou pintura antigos não sobe.
 * Com `"formato": "desenho"` na spec (carrossel ilustrado, cena parada), 1 imagem por
 * cena: o `roteiro` já é a pintura final e o `pintar` não se aplica. Com `"video"`
 * (até 5 cenas), 5 imagens por cena e o `juntar` faz o vídeo único, sem som e sem
 * numeração (`scripts/carrossel/video_unico.py`). Cada chamada do Codex que termina
 * sem imagem repete 1 vez. Falhando de novo, vai a API do Google (#17649);
 * uso registrado em `_internal/paid-image-usage.jsonl` da edição.
 */
import "dotenv/config";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
// @ts-expect-error — módulo JS sem tipos
import { generateWithCodex } from "./codex-image.js";
// @ts-expect-error — módulo JS sem tipos
import { generateWithGemini } from "./gemini-image.js";
import { withCodexSlot, withCodexSlotIfAvailable, withCodexSolo, type CodexLockOptions } from "./lib/codex-solo-lock.ts";
// @ts-expect-error — módulo JS sem tipos
import { classifyAgyFailure, generateWithAntigravity } from "./antigravity-image.js";
import { agyBlockReason, agyQuotaBlockPath, recordAgyFailure } from "./lib/agy-quota-block.ts";
import { LAST_RESORT_GENERATOR, blocksLastResort, resolveImageFallbackForUse, resolveImageGenerator, resolveImageLastResort, runWithImageFallback, type CarouselImageUse, type ImageGeneratorConfig } from "./lib/image-backends.ts";
import { logPaidImageUsage, paidImageLedgerPath, readPaidImageUsage } from "./lib/paid-image-usage.ts";
import { formatCliUsage, isMainModule, parseArgs, resolveCliAction } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { loadInstagramApiMaxSeconds } from "./lib/diaria/short-video.ts";
import { resolveVideoPython } from "./lib/diaria/video-montage-env.ts";
import {
  approvedUrls,
  buildCastPrompt,
  buildStillPrompt,
  buildStoryboardPrompt,
  manifestEntryProblem,
  NARRATIVE_MANIFEST,
  PAINT_PROMPT,
  parseNarrativeSpec,
  readNarrativeManifest,
  videoSeconds,
  type NarrativeFormat,
  type NarrativeManifestEntry,
  type NarrativeScene,
  type NarrativeSpec,
} from "./lib/narrative-carousel.ts";
import { fetchFreePortrait, isGeneratorRefusal, PORTRAIT_PHOTO, PORTRAIT_RECORD, writePortraitRecord } from "./lib/retrato-publico.ts";
import { loadR2UploadConfig, reuseOrUploadToR2 } from "./lib/r2-object-upload.ts";
import { assertBrandSerifAvailable } from "./lib/shared/assert-brand-font.ts";
import { COLORS } from "./lib/shared/design-tokens.ts";
import { esc } from "./lib/social-card-4x5.ts";
import { canonicalize } from "./lib/url-utils.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PY = join(ROOT, "scripts/carrossel/pintura.py");
const PY_VIDEO = join(ROOT, "scripts/carrossel/video_unico.py");
const W = 1080;
const H = 1350;
/** Última linha de base do texto, que vai sobre a pintura em tela cheia. */
const TEXT_BOTTOM = 560;
const PAD = 80;
const STORY_SIZE = [1728, 2160];

/**
 * Teto técnico do Reels, da mesma fonte que o publicador (#17599). O carrossel
 * sai pela conta do env (autora `null`, @diar.ia.br). `null` no config = sem teto.
 */
export function assertReelsCeiling(config: unknown, cenas: number): void {
  const max = loadInstagramApiMaxSeconds(config, null);
  const s = videoSeconds(cenas);
  if (max !== null && s > max) throw new Error(`vídeo de ${s} s com ${cenas} cenas: acima do teto de ${max} s do Reels (publishing.shorts.instagram_api_max_seconds_by_account em platform.config.json)`);
}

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

/** Cenas cujo hash gravado difere do atual. Sem hash gravado (arquivo de antes, ou posto à mão) vale como atual. */
export function staleScenes(scenes: number[], recorded: (n: number) => string | null, current: (n: number) => string): number[] {
  return scenes.filter((n) => {
    const r = recorded(n);
    return r !== null && r !== current(n);
  });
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
    if ((await textWidth(word, size, weight)) > W - 2 * PAD) throw new Error(`"${word}" não cabe na largura do slide; reescrever`);
    const candidate = line ? `${line} ${word}` : word;
    if (line && (await textWidth(candidate, size, weight)) > W - 2 * PAD) {
      lines.push(line);
      line = word;
    } else line = candidate;
  }
  return [...lines, line];
}

/** Numeração do canto (2/6): só o carrossel. O vídeo único sai sem (#16669). */
export function slideTotal(spec: Pick<NarrativeSpec, "formato" | "cenas">): number | undefined {
  return spec.formato === "video" ? undefined : spec.cenas.length + 1;
}

/** Camada de texto do slide N como o `montar` a grava. */
export function renderSceneBase(spec: Pick<NarrativeSpec, "formato" | "cenas">, n: number): Promise<Buffer> {
  return renderTextBase(spec.cenas[n - 1], n, slideTotal(spec));
}

/**
 * Onde ficam as pinturas sem texto (limpa-N.npy, ~70 MB por cena): fora de `data/`, que sincroniza
 * com o Drive. O `juntar` apaga a pasta quando dá certo.
 */
export const cleanFramesDir = (dir: string) => join(tmpdir(), "diaria-carrossel", sha(resolve(dir)).slice(0, 12));

/** O `slideInputsHash` do slide de que saiu a limpa-N.npy: a de outra rodada não serve. */
export const cleanFrameHashPath = (dir: string, n: number) => join(cleanFramesDir(dir), `limpa-${n}.sha`);

/** Lança se o `juntar` não tem de onde ler: já rodou (e apagou), o `montar` foi em outra máquina ou as pinturas são de antes. */
export function assertCleanFrames(dir: string, hashes: readonly string[]): void {
  const missing = hashes.flatMap((h, k) => (existsSync(join(cleanFramesDir(dir), `limpa-${k + 1}.npy`)) && readText(cleanFrameHashPath(dir, k + 1)) === h ? [] : [k + 1]));
  if (missing.length) throw new Error(`sem as pinturas sem texto atuais das cenas ${missing.join(", ")} (o juntar as apaga quando dá certo): rode "montar --cenas ${missing.join(",")}" e depois "juntar"`);
}

/** Texto do slide em SVG e a altura em que ele termina. Lança se não couber. */
async function layoutText(scene: Pick<NarrativeScene, "titulo" | "texto">, n: number, total?: number): Promise<{ svg: string; bottom: number }> {
  // Capa: só o título, grande, sob um traço da marca. Cards: título menor, texto maior e a numeração.
  const cover = n === 1;
  const size = cover ? 82 : 56;
  let y = cover ? 128 : 96;
  let svg = `<text x="${PAD}" y="68" font-family="Geist, 'Segoe UI', sans-serif" font-size="28" font-weight="600" fill="${COLORS.paper}">diar.ia.br</text>`;
  if (cover) svg += `<rect x="${PAD}" y="96" width="120" height="10" fill="${COLORS.brand}"/>`;
  else if (total) svg += `<text x="${W - PAD}" y="68" text-anchor="end" font-family="Geist, 'Segoe UI', sans-serif" font-size="28" font-weight="600" fill="${COLORS.paper}">${n}/${total}</text>`;
  for (const l of await wrap(scene.titulo, size, 700)) {
    y += size * 1.15;
    svg += `<text x="${PAD}" y="${y}" font-family="Georgia" font-size="${size}" font-weight="700" fill="${COLORS.paper}">${esc(l)}</text>`;
  }
  y += 22;
  for (const l of cover ? [] : await wrap(scene.texto, 48, 400)) {
    y += 48 * 1.32;
    svg += `<text x="${PAD}" y="${y}" font-family="Georgia" font-size="48" fill="${COLORS.paper}">${esc(l)}</text>`;
  }
  if (y > TEXT_BOTTOM) throw new Error(`slide ${n}: o texto passa ${Math.round(y - TEXT_BOTTOM)} px da faixa; reescrever mais curto`);
  return { svg, bottom: y };
}

/** Onde termina o texto do slide, em px do quadro 1080x1350: o revisor mede o espaço livre por aqui. */
export async function textBottom(scene: Pick<NarrativeScene, "titulo" | "texto">, n: number): Promise<number> {
  return (await layoutText(scene, n)).bottom;
}

/** Fundo do slide com o texto. Texto que não cabe é REESCRITO, nunca encolhido: lança. */
export async function renderTextBase(scene: Pick<NarrativeScene, "titulo" | "texto">, n: number, total?: number): Promise<Buffer> {
  const { svg } = await layoutText(scene, n, total);
  return sharp({ create: { width: W, height: H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${svg}</svg>`), left: 0, top: 0 }])
    .png()
    .toBuffer();
}

/** Escurecimento suave atrás do texto (igual a `sombra` em pintura.py): 0,62 até 330 px, some em 700. */
const SOMBRA = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs><linearGradient id="s" gradientUnits="userSpaceOnUse" x1="0" y1="330" x2="0" y2="700"><stop offset="0" stop-color="#080c24" stop-opacity="0.62"/><stop offset="1" stop-color="#080c24" stop-opacity="0"/></linearGradient></defs><rect width="${W}" height="700" fill="url(#s)"/></svg>`;

/** Slide parado: a pintura sob o texto, sem a borda que o gerador deixa livre. */
export async function composeStill(art: string, base: string, out: string): Promise<void> {
  const { width = 0, height = 0 } = await sharp(art).metadata();
  const m = 0.03;
  const crop = await sharp(art)
    .extract({ left: Math.round(width * m), top: Math.round(height * m), width: Math.round(width * (1 - 2 * m)), height: Math.round(height * (1 - 2 * m)) })
    .resize(W, H, { fit: "cover" })
    .toBuffer();
  await sharp(crop).composite([{ input: Buffer.from(SOMBRA), left: 0, top: 0 }, { input: base, left: 0, top: 0 }]).jpeg({ quality: 92 }).toFile(out);
}

/** Roda a pintura.py (ou outro script) e devolve a saída (os avisos de alinhamento). */
function runPython(python: string, args: string[], script = PY): Promise<string> {
  return new Promise((ok, fail) => {
    const p = spawn(python, ["-P", script, ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", (e) => fail(new Error(`${python}: ${e.message}`)));
    p.on("close", (code) => {
      if (code === 0) ok(out.trim());
      else fail(Object.assign(new Error(`${basename(script)} ${args[0]} (exit ${code}): ${out.trim().slice(-600)}`), { pyExit: code }));
    });
  });
}

/** Repete uma vez quando o Codex termina sem gravar imagem ou estoura o prazo; qualquer outro erro sobe na hora. */
export async function retryNoImage(fn: () => Promise<unknown>, warn: (msg: string) => void = (m) => console.warn(m)): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (!/^(NO_IMAGE_FILE|CODEX_TIMEOUT)/.test((e as Error).message)) throw e;
    warn(`${(e as Error).message}; repetindo uma vez`);
    await fn();
  }
}

/** Edição de `{edicao}/_internal/carrossel/{item}`; rodada avulsa usa a própria pasta. */
export function carouselEditionContext(dir: string): { editionDir: string; edition: string | null } {
  const inside = basename(dirname(dir)) === "carrossel" && basename(dirname(dirname(dir))) === "_internal";
  const editionDir = inside ? dirname(dirname(dirname(dir))) : dir;
  const name = basename(editionDir);
  return { editionDir, edition: /^\d{6}$/.test(name) ? name : null };
}

/** `QUOTA` = cota de imagem esgotada; `CAPACITY` = servidor cheio na hora (falha em ~35 s e costuma passar na repetição). */
function agyFailure(e: unknown): "QUOTA" | "CAPACITY" | undefined {
  return (e as { agyFailure?: "QUOTA" | "CAPACITY" } | null)?.agyFailure ?? classifyAgyFailure(e instanceof Error ? e.message : String(e));
}

/** Cota do `agy` esgotada neste processo: as imagens seguintes vão direto ao Codex. */
const agyState = { exhausted: false };

export interface CarouselImageDeps {
  /** Uso que escolhe o gerador (#17645). Padrão: `carrossel`. */
  use?: CarouselImageUse;
  agy?: (sd: object, out: string, cfg: object) => Promise<unknown>;
  agyState?: { exhausted: boolean };
  /** #15124: arquivo do bloqueio de cota longa. Com `agy` injetado, só vale se vier aqui. */
  agyQuotaFile?: string;
  codex?: (sd: object, out: string, cfg: object) => Promise<unknown>;
  gemini?: (sd: object, out: string, opts: object) => Promise<unknown>;
  lock?: CodexLockOptions;
  config?: ImageGeneratorConfig & { antigravity?: object; codex?: object; gemini?: { model?: string } };
}

/**
 * Uma imagem: o `agy`, se for o principal do uso (#17645), o Codex (com a
 * repetição) e, só se ele falhar, a API do Google (#17649). As referências vão por uma pasta temporária: o CLI não aceita
 * espaço no caminho.
 */
export async function generateCarouselImage(
  prompt: string, out: string, refs: string[], [final_width, final_height]: number[], dir: string, deps: CarouselImageDeps = {},
): Promise<void> {
  const config = deps.config ?? (JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")) as NonNullable<CarouselImageDeps["config"]>);
  const { editionDir, edition } = carouselEditionContext(dir);
  const lastResort = resolveImageLastResort(config, edition);
  const use = deps.use ?? "carrossel";
  const generator = resolveImageGenerator(config, use);
  const fallback = resolveImageFallbackForUse(config, use);
  // Folha de 16 poses com a máquina ocupada passa dos 300 s do padrão.
  const timeout_seconds = 600;
  const tmp = mkdtempSync(join(tmpdir(), "carrossel-"));
  try {
    const reference_images = refs.map((r, i) => {
      const f = join(tmp, `ref${i}.jpg`);
      copyFileSync(r, f);
      return f;
    });
    const t0 = Date.now();
    const sd = { raw_prompt: prompt, final_width, final_height, max_aspect_mismatch: 1.04, reference_images };
    const codex = () => (deps.codex ?? generateWithCodex)(sd, out, { ...(config.codex ?? {}), timeout_seconds });
    const sidecar = `${out}.generator.json`;
    rmSync(sidecar, { force: true });
    const runCodex = async () => {
      const lock = { onWait: () => keepProductionAlive(dir), ...deps.lock };
      if (!lastResort) {
        // #17783: a vaga avisa a repetição solo de outro processo que há geração em voo.
        await retryNoImage(() => withCodexSlotIfAvailable(codex, lock));
        return;
      }
      // #17649: antes de gastar, 1 repetição sozinha na máquina (entre processos).
      try {
        await withCodexSlot(codex, lock);
      } catch (e) {
        if (blocksLastResort(e)) throw e;
        console.warn(`${(e as Error).message}; repetindo uma vez, sozinho, antes da API paga`);
        await withCodexSolo(codex, lock);
      }
    };
    const quota = deps.agyState ?? agyState;
    const quotaFile = deps.agyQuotaFile ?? (deps.agy ? undefined : agyQuotaBlockPath());
    const runAgy = async () => {
      const blocked = quotaFile ? agyBlockReason(quotaFile) : undefined;
      if (blocked) throw new Error(blocked);
      if (quota.exhausted) throw new Error("ANTIGRAVITY_QUOTA: cota de imagem do agy esgotada nesta rodada");
      try {
        // O agy não faz 4:5: na pintura única, 1.08 aceita o 3:4 (razão 1,067) e recusa 1:1 e 9:16. A folha
        // de quadros do vídeo mantém a tolerância, porque o corte desalinha a grade.
        // Corta só embaixo: o topo vazio é onde o texto do slide vai.
        const agySd = use === "carrossel" ? { ...sd, max_aspect_mismatch: 1.08, crop_position: "top" } : sd;
        const agy = () => (deps.agy ?? generateWithAntigravity)(agySd, out, config.antigravity ?? {});
        await agy().catch((e: unknown) => {
          // Outra imagem em paralelo pode ter esgotado a cota nesse meio-tempo.
          if (agyFailure(e) !== "CAPACITY" || quota.exhausted) throw e;
          console.warn(`${basename(out)}: agy sem capacidade no servidor; repetindo uma vez`);
          return agy();
        });
      } catch (e) {
        if (agyFailure(e) === "QUOTA") quota.exhausted = true;
        if (quotaFile) recordAgyFailure((e as Error).message, quotaFile); // #15124
        throw e;
      }
    };
    const runners: Record<string, (() => Promise<void>) | undefined> = { antigravity: runAgy, codex: runCodex };
    const primary = runners[generator];
    if (!primary) throw new Error(`gerador "${generator}" não produz o carrossel (válidos: ${Object.keys(runners).join(", ")})`);
    const result = await runWithImageFallback({
      generator,
      fallback: fallback && runners[fallback] ? fallback : undefined,
      runPrimary: primary,
      runFallback: (fb) => runners[fb]!(),
      onFallback: (fb, e) => {
        keepProductionAlive(dir);
        console.warn(`${basename(out)}: ${generator} falhou (${(e as Error).message}); indo para o ${fb}`);
      },
      lastResort,
      onLastResort: (causes) => console.warn(`${basename(out)}: último recurso, API paga do Google. ${causes.join(" | ")}`),
      runLastResort: async () => {
        const before = readPaidImageUsage(editionDir).length;
        try {
          await (deps.gemini ?? generateWithGemini)(
            {
              ...sd,
              // O Gemini não tem a ferramenta do Codex nomeada no início do prompt.
              raw_prompt: prompt.replace(/^Use the built-in image generation tool exactly once\. /, ""),
              aspect_ratio: final_width > final_height ? "4:3" : "4:5",
              image_size: "2K",
            },
            out,
            { paidAuthorized: true, model: config.gemini?.model, usage: { ledger: paidImageLedgerPath(editionDir), use: `carrossel ${basename(dir)}` } },
          );
        } finally {
          logPaidImageUsage(editionDir, before, { edition, stage: 4, agent: "carrossel-narrativo" });
        }
      },
    });
    writeFileSync(sidecar, JSON.stringify({ generator: result.backend, generated_at: new Date().toISOString() }) + "\n");
    console.log(`${basename(out)}: ${Math.round((Date.now() - t0) / 1000)} s (${result.backend})`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export interface CastDeps {
  portrait?: typeof fetchFreePortrait;
  generate?: (prompt: string, out: string, refs: string[]) => Promise<void>;
}

/**
 * Folha de referência dos personagens. Com `pessoa_publica` (#18009): foto de licença livre;
 * gerador recusando, a mesma descrição sem foto nem nome; recusando de novo, ou sem foto, a
 * figura inventada de `sem_retrato`. O resultado fica em `retrato.json` e vira aviso na prévia;
 * a spec é regravada quando a pessoa deixa de ser retratada. Outra falha do gerador sobe.
 */
export async function generateCast(dir: string, spec: NarrativeSpec, ref: string, use: CarouselImageUse, deps: CastDeps = {}): Promise<void> {
  const generate = deps.generate ?? ((prompt, out, refs) => generateCarouselImage(prompt, out, refs, [2160, 1600], dir, { use }));
  const pessoa = spec.pessoa_publica;
  const record = join(dir, PORTRAIT_RECORD);
  if (!pessoa) {
    // O registro de quem ficou de fora sobrevive ao `--refazer`; o de um retrato que saiu da spec, não.
    if (existsSync(record) && (JSON.parse(readFileSync(record, "utf8")) as { resultado?: string }).resultado !== "figura") rmSync(record);
    return generate(buildCastPrompt(spec), ref, []);
  }
  const { nome } = pessoa;
  const found = await (deps.portrait ?? fetchFreePortrait)(nome);
  let motivo: string;
  if (found.ok) {
    const photo = join(dir, PORTRAIT_PHOTO);
    writeFileSync(photo, found.bytes);
    try {
      await generate(buildCastPrompt(spec, pessoa), ref, [photo]);
      writePortraitRecord(dir, { nome, resultado: "foto", foto: found.foto });
      return;
    } catch (e) {
      if (!isGeneratorRefusal(e)) throw e;
      console.warn(`[aviso] o gerador recusou o retrato de ${nome} com foto: ${(e as Error).message}; tentando só a descrição`);
    }
    try {
      await generate(buildCastPrompt(spec), ref, []);
      writePortraitRecord(dir, { nome, resultado: "descricao", motivo: "o gerador recusou a foto", foto: found.foto });
      return;
    } catch (e) {
      if (!isGeneratorRefusal(e)) throw e;
      motivo = "o gerador recusou a foto e a descrição";
    }
  } else motivo = found.motivo;
  console.warn(`[aviso] ${nome} não será retratado (${motivo}): figura inventada`);
  const invented: NarrativeSpec = { ...spec, personagens: pessoa.sem_retrato, pessoa_publica: undefined };
  writePortraitRecord(dir, { nome, resultado: "figura", motivo });
  writeFileSync(join(dir, "spec.json"), JSON.stringify(invented, null, 2) + "\n");
  await generate(buildCastPrompt(invented), ref, []);
}

function report(failures: Array<{ item: unknown; error: Error }>): number {
  for (const f of failures) console.error(`FALHOU ${JSON.stringify(f.item)}: ${f.error.message}`);
  return failures.length ? 1 : 0;
}

/**
 * #16584: o `carrossel-rodizio produzir` espera este processo bloqueado, sem poder renovar o
 * `estado.json`, e pintar pode passar do prazo em que a produção é dada como morta. Cada imagem
 * renova o sinal, só quando quem chamou é o dono do registro (rodada à mão não mexe).
 */
export function keepProductionAlive(dir: string, parentPid: number = process.ppid): void {
  const file = join(dir, "estado.json");
  try {
    if (!existsSync(file)) return;
    const state = JSON.parse(readFileSync(file, "utf8")) as { etapa?: string; pid?: number; host?: string; atualizado?: string };
    if (state.etapa !== "produzindo" || state.pid !== parentPid || state.host !== hostname()) return;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...state, atualizado: new Date().toISOString() }, null, 2) + "\n");
    renameSync(tmp, file);
  } catch (e) {
    console.warn(`[aviso] não renovei o sinal de vida em ${file}: ${(e as Error).message}`);
  }
}

/** Entra no hash da pintura: mudar o recorte das poses no pintura.py pede valor novo, senão a pintura antiga é reaproveitada. */
const ENQUADRAMENTO = "pe-inteiro-17653";

const sha = (...parts: Array<string | Buffer>) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(createHash("sha256").update(p).digest());
  return h.digest("hex");
};
const readText = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : null);
const paintFile = (dir: string, n: number, k: number) => join(dir, "pintura", `tinta-${n}-${k}.jpg`);

/** Do que o slide N é feito: texto, roteiro e as 4 folhas pintadas. */
export function slideInputsHash(dir: string, scene: NarrativeScene, n: number, formato: NarrativeFormat = "animado"): string {
  return sha(scene.titulo, scene.texto, readFileSync(join(dir, `roteiro-${n}.jpg`)), ...(formato === "desenho" ? [] : [0, 1, 2, 3]).map((k) => readFileSync(paintFile(dir, n, k))));
}

/** Registro do slide montado; só existe depois de um `montar` que deu certo. */
export const slideRecordPath = (dir: string, n: number) => join(dir, "pintura", `slide-${n}.json`);

const videoFile = (dir: string) => join(dir, "video.mp4");
const videoRecord = (dir: string) => join(dir, "pintura", "video.json");

/** Do que o vídeo único é feito: os slides montados e o convite. */
export function videoInputsHash(dir: string, total: number): string {
  return sha(...Array.from({ length: total }, (_, k) => readFileSync(join(dir, `slide-${k + 1}.mp4`))), readFileSync(join(dir, "convite.jpg")));
}

/** Vídeo único da pasta. Lança se faltar ou se for de slides antigos. */
export function collectVideo(dir: string, total: number): string {
  const rec = existsSync(videoFile(dir)) ? readText(videoRecord(dir)) : null;
  if (!rec) throw new Error('falta o vídeo único: rode "juntar"');
  if ((JSON.parse(rec) as { hash: string }).hash !== videoInputsHash(dir, total)) throw new Error('vídeo único feito de slides antigos: rode "juntar"');
  return videoFile(dir);
}

/** Slides na ordem, com o convite no fim. Lança se faltar arquivo, se o slide for de texto ou pintura antigos, ou se tiver aviso não aceito. */
export function collectSlides(dir: string, cenas: NarrativeScene[], acceptWarnings = false, formato: NarrativeFormat = "animado"): Array<{ media: string; still: string }> {
  const slides = Array.from({ length: cenas.length }, (_, i) => ({ media: join(dir, `slide-${i + 1}.${formato === "desenho" ? "jpg" : "mp4"}`), still: join(dir, `slide-${i + 1}.jpg`) }));
  const cta = join(dir, "convite.jpg");
  slides.push({ media: cta, still: cta });
  const missing = [...new Set(slides.flatMap((s) => [s.media, s.still]))].filter((f) => !existsSync(f));
  if (missing.length) throw new Error(`faltam slides (rode "montar"): ${missing.map((f) => basename(f)).join(", ")}`);
  cenas.forEach((cena, i) => {
    const n = i + 1;
    const raw = readText(slideRecordPath(dir, n));
    const rec = raw ? (JSON.parse(raw) as { hash: string; avisos: string }) : null;
    if (rec?.hash !== slideInputsHash(dir, cena, n, formato)) throw new Error(`slide ${n} desatualizado: rode "montar --cenas ${n}"`);
    if (rec.avisos && !acceptWarnings) throw new Error(`slide ${n} com aviso: ${rec.avisos}\nConferir prova-${n}.jpg e repetir com --aceitar-avisos, ou refazer a pintura (aviso de enquadramento: refazer o roteiro)`);
  });
  return slides;
}

/** Exit do `revisao` do pintura.py (RECUSADA) quando a folha não serve; ambiente quebrado sai com outro código. */
export const SHEET_REFUSED = 3;

/**
 * Grava a folha que o revisor vê: recortada como o quadro final, ou como está no `desenho`. `false` = o pintura.py
 * recusou a folha, que não dá para pintar nem montar. Outra falha (Python ou OpenCV) sobe (#17653).
 */
export async function writeReviewSheet(sheet: string, out: string, n: number, still: boolean, run: (args: string[]) => Promise<string | void>): Promise<boolean> {
  // `desenho` é uma pintura parada.
  if (still) {
    await sharp(sheet).resize(1600).jpeg({ quality: 85 }).toFile(out);
    return true;
  }
  try {
    const avisos = await run(["revisao", sheet, out]);
    if (avisos) console.warn(`cena ${n}: ${avisos}`);
    return true;
  } catch (e) {
    if ((e as { pyExit?: number }).pyExit !== SHEET_REFUSED) throw e;
    console.warn(`cena ${n}: ${(e as Error).message}; roteiro descartado`);
    return false;
  }
}

async function upload(dir: string, spec: NarrativeSpec, editionDir: string, acceptWarnings: boolean): Promise<number> {
  const edition = basename(editionDir);
  if (!/^\d{6}$/.test(edition) || !existsSync(join(editionDir, "_internal"))) throw new Error(`--edition-dir: ${editionDir} não é uma edição`);
  if (!approvedUrls(editionDir).includes(canonicalize(spec.source_url))) throw new Error(`source_url não é destaque da ${edition}: ${spec.source_url}`);
  const slides = collectSlides(dir, spec.cenas, acceptWarnings, spec.formato);
  const single = spec.formato === "video" ? collectVideo(dir, spec.cenas.length) : null;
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
  for (const s of slides) {
    const media = await put(single ? s.still : s.media);
    entry.media.push(media);
    entry.stills.push(single || s.still === s.media ? media.url : (await put(s.still)).url);
  }
  if (single) entry.video = { url: (await put(single)).url, cover: entry.stills[0] };
  const problem = manifestEntryProblem(entry);
  if (problem) throw new Error(`manifesto inválido: ${problem}`);
  const others = readNarrativeManifest(editionDir).filter((e) => canonicalize(e.source_url) !== canonicalize(entry.source_url));
  writeFileSync(join(editionDir, NARRATIVE_MANIFEST), JSON.stringify([...others, entry], null, 2) + "\n");
  console.log(`${NARRATIVE_MANIFEST}: ${single ? "vídeo único" : `${entry.media.length} slides`} de ${entry.source_url}`);
  if (existsSync(join(editionDir, "_internal/06-social-published.json"))) {
    console.warn("[aviso] a Etapa 5 já rodou nesta edição: post do Instagram já agendado não muda sozinho");
  }
  return 0;
}

const FLAGS = {
  script: "scripts/carrossel-narrativo.ts",
  booleans: ["refazer", "aceitar-avisos"],
  values: ["dir", "cenas", "paralelo", "cta", "python", "edition-dir"],
};

async function main(): Promise<number> {
  // `--cena 2 --refazer` (typo) apagaria a pintura de todas as cenas.
  const check = resolveCliAction(process.argv.slice(3), FLAGS);
  if (check.kind === "error") {
    console.error(check.message);
    return 2;
  }
  if (check.kind === "help" || ["-h", "--help"].includes(process.argv[2])) {
    console.log(formatCliUsage(FLAGS));
    return 0;
  }
  const { positional, values, flags } = parseArgs(process.argv.slice(2));
  const step = positional[0];
  if (!values.dir || !["personagens", "roteiro", "revisao", "pintar", "montar", "juntar", "subir"].includes(step ?? "")) {
    console.error("Uso: carrossel-narrativo.ts personagens|roteiro|revisao|pintar|montar|juntar|subir --dir DIR [--cenas 2,5] [--refazer] [--paralelo 4] [--cta F] [--edition-dir E] [--aceitar-avisos]");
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
  /** Slide de uma cena: vale só para o texto e a pintura de que saiu. */
  const dropSlide = (n: number) => [at(`slide-${n}.mp4`), at(`slide-${n}.jpg`), slideRecordPath(dir, n)].forEach((f) => rmSync(f, { force: true }));
  /** Pinturas de uma cena: valem só para o roteiro de que saíram. */
  const dropPaint = (n: number) => {
    [0, 1, 2, 3].forEach((k) => rmSync(paintFile(dir, n, k), { force: true }));
    dropSlide(n);
  };
  const skipped = (ns: number[]) => ns.length && console.log(`já prontas, puladas (use --refazer): cenas ${ns.join(", ")}`);

  const still = spec.formato === "desenho";
  const ref = spec.referencia ? at(spec.referencia) : null;
  const use: CarouselImageUse = spec.formato === "desenho" ? "carrossel" : "video";
  if (step === "personagens") {
    if (!ref) throw new Error('a spec não tem "referencia"');
    if (existsSync(ref) && !redo) console.log("referencia já existe (use --refazer)");
    else await generateCast(dir, spec, ref, use);
    return 0;
  }
  if (ref && !existsSync(ref)) throw new Error(`referencia não encontrada: ${ref}`);
  const prompt = (n: number) => (still ? buildStillPrompt : buildStoryboardPrompt)(spec, spec.cenas[n - 1], ref !== null);
  const hash = (n: number) => sha(prompt(n), ref ? readFileSync(ref) : "");
  const hashFile = (n: number) => join(wip, `roteiro-${n}.sha`);
  // Em todos os passos: spec mudada depois do roteiro não pode chegar ao `subir`.
  const used = step === "subir" || step === "juntar" ? parseScenes(undefined, spec.cenas.length) : scenes;
  const ready = used.filter((n) => !(step === "roteiro" && redo) && existsSync(at(`roteiro-${n}.jpg`)));
  const stale = staleScenes(ready, (n) => readText(hashFile(n)), hash);
  if (stale.length) throw new Error(`a spec mudou depois do roteiro das cenas ${stale.join(", ")}: rode "roteiro --cenas ${stale.join(",")} --refazer"`);

  if (step === "roteiro") {
    skipped(ready);
    return report(
      await runPool(scenes.filter((n) => !ready.includes(n)), limit, async (n) => {
        await generateCarouselImage(prompt(n), at(`roteiro-${n}.jpg`), ref ? [ref] : [], STORY_SIZE, dir, { use }).finally(() => keepProductionAlive(dir));
        dropPaint(n);
        writeFileSync(hashFile(n), hash(n));
      }),
    );
  }

  const absent = scenes.filter((n) => !existsSync(at(`roteiro-${n}.jpg`)));
  if (step !== "subir" && step !== "juntar" && absent.length) throw new Error(`sem roteiro das cenas ${absent.join(", ")}`);

  const paintedFrom = (n: number) => join(wip, `tinta-${n}.sha`);
  const storyboardHash = (n: number) => sha(ENQUADRAMENTO, readFileSync(at(`roteiro-${n}.jpg`)));

  if (step === "revisao") {
    for (const n of scenes) {
      const [sheet, out] = [at(`roteiro-${n}.jpg`), at(`revisao-${n}.jpg`)];
      // Sem o roteiro, o `roteiro` gera outro; o `produce` conta a ausência como reprovação.
      if (!(await writeReviewSheet(sheet, out, n, still, (args) => runPython(python(), args)))) [sheet, out].forEach((f) => rmSync(f, { force: true }));
    }
    return 0;
  }

  if (step === "pintar" && still) {
    console.log("formato desenho: o roteiro já é a pintura final, nada a pintar");
    return 0;
  }
  if (step === "pintar") {
    const todo: Array<{ n: number; k: number }> = [];
    const badStoryboards: Array<{ item: unknown; error: Error }> = [];
    for (const n of scenes) {
      // Roteiro trocado (até à mão) invalida a pintura.
      const outdated = staleScenes([n], (i) => readText(paintedFrom(i)), storyboardHash).length > 0;
      if (outdated && !redo) console.warn(`[aviso] cena ${n}: pintura de outro roteiro ou de um enquadramento anterior, pintando de novo`);
      if (redo || outdated) dropPaint(n);
      writeFileSync(paintedFrom(n), storyboardHash(n));
      const ks = [0, 1, 2, 3].filter((k) => !existsSync(paintFile(dir, n, k)));
      if (!ks.length) skipped([n]);
      else {
        const avisos = await runPython(python(), ["guias", at(`roteiro-${n}.jpg`), join(wip, `guia-${n}`)]).catch((e: Error) => e);
        if (avisos instanceof Error) {
          badStoryboards.push({ item: n, error: avisos });
          continue; // uma cena ruim não impede a pintura das outras
        }
        if (avisos) console.warn(`cena ${n}: ${avisos}`);
      }
      todo.push(...ks.map((k) => ({ n, k })));
    }
    const failures = await runPool(todo, limit, ({ n, k }) => generateCarouselImage(PAINT_PROMPT, paintFile(dir, n, k), [join(wip, `guia-${n}-${k}.jpg`)], STORY_SIZE, dir, { use }).finally(() => keepProductionAlive(dir)));
    return report([...badStoryboards, ...failures]);
  }

  if (step === "montar") {
    const old = staleScenes(scenes, (n) => readText(paintedFrom(n)), storyboardHash);
    if (old.length) throw new Error(`pintura feita de outro roteiro, ou de um enquadramento anterior, nas cenas ${old.join(", ")}: rode "pintar --cenas ${old.join(",")}"`);
    await assertBrandSerifAvailable("carrossel-narrativo");
    const py = still ? "" : python();
    // Só o vídeo lê as pinturas sem texto: desenho e animado não as gravam (#16773).
    delete process.env.CARROSSEL_LIMPA;
    if (spec.formato === "video") mkdirSync((process.env.CARROSSEL_LIMPA = cleanFramesDir(dir)), { recursive: true });
    const failures = await runPool(scenes, 2, async (n) => {
      dropSlide(n);
      const base = join(wip, `base-${n}.png`);
      writeFileSync(base, await renderSceneBase(spec, n));
      const hash = slideInputsHash(dir, spec.cenas[n - 1], n, spec.formato);
      if (still) {
        await composeStill(at(`roteiro-${n}.jpg`), base, at(`slide-${n}.jpg`));
        writeFileSync(slideRecordPath(dir, n), JSON.stringify({ hash, avisos: "" }));
        return;
      }
      rmSync(cleanFrameHashPath(dir, n), { force: true });
      const avisos = await runPython(py, ["montar", at(`roteiro-${n}.jpg`), join(wip, `tinta-${n}`), base, at(`slide-${n}.mp4`), at(`slide-${n}.jpg`), at(`prova-${n}.jpg`)]);
      if (avisos) console.warn(`cena ${n}: ${avisos}`);
      if (spec.formato === "video") writeFileSync(cleanFrameHashPath(dir, n), hash);
      writeFileSync(slideRecordPath(dir, n), JSON.stringify({ hash, avisos }));
    });
    if (values.cta) await sharp(resolve(values.cta)).resize(W, H).jpeg({ quality: 92 }).toFile(at("convite.jpg"));
    else if (!existsSync(at("convite.jpg"))) console.warn('[aviso] sem convite.jpg: passe --cta com o "04-d*-carousel-cta-4x5.jpg" da edição');
    return report(failures);
  }

  if (step === "juntar") {
    if (spec.formato !== "video") throw new Error('juntar só vale com "formato": "video" na spec');
    assertReelsCeiling(JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")), spec.cenas.length);
    collectSlides(dir, spec.cenas, true, spec.formato);
    assertCleanFrames(dir, spec.cenas.map((c, k) => slideInputsHash(dir, c, k + 1, spec.formato)));
    process.env.CARROSSEL_LIMPA = cleanFramesDir(dir);
    rmSync(videoRecord(dir), { force: true });
    const hash = videoInputsHash(dir, spec.cenas.length);
    const out = await runPython(python(), ["juntar", dir, String(spec.cenas.length), videoFile(dir)], PY_VIDEO);
    if (out) console.warn(out);
    writeFileSync(videoRecord(dir), JSON.stringify({ hash }));
    rmSync(cleanFramesDir(dir), { recursive: true, force: true });
    console.log(`video.mp4: ${spec.cenas.length} cenas`);
    return 0;
  }

  if (!values["edition-dir"]) throw new Error("subir exige --edition-dir");
  return upload(dir, spec, resolve(values["edition-dir"]), flags.has("aceitar-avisos"));
}

if (isMainModule(import.meta.url)) runCli(main);
