/**
 * carousel-rotation-tools.ts (#17349) — o que uma máquina precisa para produzir
 * o rodízio do carrossel (o gerador de imagem de cada formato logado; o vídeo pede Python com OpenCV e
 * ffmpeg). Usado pelo `carrossel-rodizio.ts iniciar` (depois do gate 4) e pelo
 * aviso antes da Etapa 1 do `run-edition-stages.ts`.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { sanitizedCodexEnv } from "./codex-env.js";
import { resolveImageFallbackForUse, resolveImageGenerator, type ImageGeneratorConfig } from "./image-backends.ts";
import { runAgyUsageStatus } from "./preflight-external-locks.ts";
import { readRotationConfig, rotationFor, ROTATION_FORMATS, type CarouselFormat } from "./carousel-rotation.ts";
import { montageSetupCommand, resolveVideoPython } from "./diaria/video-montage-env.ts";
import { codexCandidatePaths } from "./diaria/video-env-check.ts";
import { isTestSuite } from "./test-context-guard.ts";

export interface ToolProbeDeps {
  /** `true` = o comando rodou e saiu 0. */
  ok: (cmd: string, args: string[], opts: { shell: boolean; env?: NodeJS.ProcessEnv; timeoutMs: number }) => boolean;
  /** #17645: `agy` instalado e logado. */
  agyOk: () => boolean;
  exists: (path: string) => boolean;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
}

function realDeps(): ToolProbeDeps {
  return {
    ok: (cmd, args, o) => spawnSync(cmd, args, { windowsHide: true, timeout: o.timeoutMs, shell: o.shell, env: o.env }).status === 0,
    agyOk: () => {
      const r = runAgyUsageStatus();
      return r.status === 0 && /Limit Remaining/.test(r.stdout ?? "");
    },
    exists: existsSync,
    env: process.env,
    platform: process.platform,
    home: homedir(),
  };
}

export const MISSING_CODEX = "Codex ausente ou sem login";
export const MISSING_AGY = "agy ausente ou sem login";
export const MISSING_GENERATOR = "gerador de imagem que faça o carrossel (agy ou Codex) em platform.config.json";
export const MISSING_OPENCV = "Python sem OpenCV";
export const MISSING_FFMPEG = "ffmpeg";

/**
 * O que falta nesta máquina para produzir; vazio = pronta. #17645: um formato
 * só fica sem produção quando nenhum gerador da cadeia dele (principal e
 * reserva, em `platformConfig`) está logado.
 */
export function missingTools(formats: readonly CarouselFormat[], platformConfig: unknown, deps: ToolProbeDeps = realDeps(), timeoutMs = 30_000): string[] {
  const missing: string[] = [];
  const win = deps.platform === "win32";
  const codexEnv = sanitizedCodexEnv(deps.env) as NodeJS.ProcessEnv;
  const cfg = (platformConfig ?? {}) as ImageGeneratorConfig;
  const chains = formats.filter((f) => f !== "atual").map((f) => {
    const use = f === "desenho" ? "carrossel" : "video";
    return [resolveImageGenerator(cfg, use), resolveImageFallbackForUse(cfg, use)];
  });
  const codexOk = ["codex", ...codexCandidatePaths(deps.platform, deps.home)].some((bin) => deps.ok(bin, ["login", "status"], { shell: win, env: codexEnv, timeoutMs }));
  // O `agy` só é sondado se decidir alguma coisa: Codex fora e ele na cadeia.
  const agyOk = !codexOk && chains.some((c) => c.includes("antigravity")) && deps.agyOk();
  const dead = chains.filter((c) => !(codexOk && c.includes("codex")) && !(agyOk && c.includes("antigravity")));
  if (dead.some((c) => c.includes("codex"))) missing.push(MISSING_CODEX);
  if (dead.some((c) => c.includes("antigravity"))) missing.push(MISSING_AGY);
  if (dead.some((c) => !c.includes("codex") && !c.includes("antigravity"))) missing.push(MISSING_GENERATOR);
  if (formats.some((f) => f === "animado" || f === "video")) {
    const py = resolveVideoPython({ env: deps.env.DIARIA_VIDEO_PYTHON, platform: deps.platform, home: deps.home, exists: deps.exists }).python;
    if (!deps.ok(py, ["-c", "import cv2, numpy"], { shell: false, timeoutMs })) missing.push(MISSING_OPENCV);
    if (!deps.ok("ffmpeg", ["-version"], { shell: false, timeoutMs })) missing.push(MISSING_FFMPEG);
  }
  return missing;
}

/**
 * #17645: o que falta para CADA formato. Sem Codex o vídeo para, mas o
 * ilustrado segue pelo `agy`. Cada programa é sondado uma vez só.
 */
export function missingToolsByFormat(formats: readonly CarouselFormat[], platformConfig: unknown, deps: ToolProbeDeps = realDeps()): Map<CarouselFormat, string[]> {
  const seen = new Map<string, boolean>();
  const once = (key: string, probe: () => boolean) => {
    if (!seen.has(key)) seen.set(key, probe());
    return seen.get(key)!;
  };
  const cached: ToolProbeDeps = { ...deps, ok: (cmd, args, o) => once(`${cmd} ${args.join(" ")}`, () => deps.ok(cmd, args, o)), agyOk: () => once("agy", deps.agyOk) };
  return new Map([...new Set(formats)].map((f) => [f, missingTools([f], platformConfig, cached)]));
}

function installCommand(item: string, platform: NodeJS.Platform): string {
  if (item === MISSING_CODEX) return "instalar o Codex CLI e rodar `codex login` (docs/codex-image-setup.md)";
  if (item === MISSING_GENERATOR) return "corrigir image_generator / image_generator_by_use";
  if (item === MISSING_AGY) return "instalar o CLI `agy` e autenticar a conta Google (docs/antigravity-image.md)";
  if (item === MISSING_FFMPEG) {
    if (platform === "win32") return "winget install --id Gyan.FFmpeg -e (abrir um terminal novo depois)";
    return platform === "darwin" ? "brew install ffmpeg" : "sudo apt install ffmpeg";
  }
  return `${montageSetupCommand(platform)} (docs/setup.md, seção "Vídeo: montagem")`;
}

export function formatCarouselToolsNotice(missing: readonly string[], platform: NodeJS.Platform): string | null {
  if (missing.length === 0) return null;
  return [
    `AVISO (#17349): esta máquina não produz todo o rodízio do carrossel do Instagram: ${missing.join(", ")}.`,
    ...missing.map((m) => `  ${m}: ${installCommand(m, platform)}`),
    "  Só aviso: a edição segue, e o destaque sem produção sai com o carrossel de sempre.",
  ].join("\n");
}

/**
 * Aviso antes da Etapa 1. `null` = edição fora do teste ou máquina pronta.
 * Na suíte de testes, sem `deps` injetado, nada é chamado. Prazo menor que o do
 * `iniciar`: a skill roda isto em foreground, junto da sonda de imagem.
 */
export function carouselToolsNotice(platformConfig: unknown, aammdd: string, deps?: ToolProbeDeps): string | null {
  if (!deps && isTestSuite()) return null;
  if (!rotationFor(readRotationConfig(platformConfig), aammdd, 0)) return null;
  const d = deps ?? realDeps();
  // Os três formatos: antes da pesquisa não se sabe quantos destaques a edição terá.
  return formatCarouselToolsNotice(missingTools(ROTATION_FORMATS, platformConfig, d, 10_000), d.platform);
}
