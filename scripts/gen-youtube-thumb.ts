/**
 * gen-youtube-thumb.ts (#10800)
 *
 * Gera as capas do YouTube da edição no padrão diar.ia.br (processo aprovado
 * pelo editor em 22/10/2026, comentários do #10800). Só a parte determinística:
 * os insumos com IA (retrato do editor pelo Codex + recorte `rembg`, outpaint
 * 16:9 do fundo, gancho derivado do D1) vêm prontos, conduzidos pela skill
 * `/diaria-publica-video` (Parte A). Nunca toca o YouTube; só o modo
 * `--frames-from-drive` lê o Drive (leitura, OAuth do projeto).
 *
 * Horizontal → `{edição}/04-youtube-thumb.jpg` (1280x720, ≤ 2 MB), o arquivo
 * que `publish-youtube.ts` já envia via `thumbnails.set`. Sem `--hook`, o
 * gancho é o texto da capa do horizontal no roteiro (`porVideo.horizontal.capa`,
 * #13401, com `[premissa]`): capa de 1 linha com mais de 4 palavras quebra em 2
 * linhas equilibradas, e a capa que o `splitHook` recusa (ou o roteiro
 * ilegível, inválido ou sem a capa) para antes da composição, pedindo `--hook`.
 *   npx tsx scripts/gen-youtube-thumb.ts AAMMDD --hook "IA ladra?" --portrait retrato.png
 *     [--background fundo-16x9.png]   (default: {edição}/04-d1-2x1.jpg, com aviso de recorte)
 *     [--layout bottom|top|right]     (default bottom = padrão da 261021, #11942; right = espelho, #12123)
 *     [--bg-crop x,y,w,h]             (recorte do fundo em pixels antes do 16:9: amplia a cena, #12123)
 *     [--enhance-portrait]            (contraste +25%, nitidez, saturação leve, alfa preservado, #11228)
 *     [--out PATH] [--edition-dir DIR]
 *   Layout `bottom` (#11942, default): close-up grande à esquerda, gancho no
 *   canto INFERIOR direito (pode cobrir o ombro, nunca mais que isso),
 *   gradiente na base e vinheta. Layout `top` (#11220): gancho de 2 a 4
 *   palavras no canto SUPERIOR direito, encolhido
 *   para não invadir a cabeça do retrato (#11228). Gancho em 2 linhas
 *   alinhadas à direita (#11740): quebra explícita com `|` (ou `\n`), até 4
 *   palavras por linha — `--hook "Confiou no chatbot|e morreu"`.
 *   Layout `right` (#12123, capa da 261104): o `bottom` espelhado — retrato
 *   colado à direita, gancho embaixo à esquerda (linhas alinhadas à esquerda),
 *   vinheta com centro em cx=0.38, cena do D1 à esquerda.
 *
 * Opções de retrato a partir do BRUTO 4K no Drive (#11228), sem baixar o vídeo:
 *   npx tsx scripts/gen-youtube-thumb.ts AAMMDD --frames-from-drive FILE_ID [--count 5 | --times 12,30.5,48]
 *     → `_internal/youtube-thumb-frames/frame-{N}.png` + a folha numerada `opcoes.jpg`
 *       (mostrar ao editor; ele escolhe o número)
 *   npx tsx scripts/gen-youtube-thumb.ts AAMMDD --pick-frame N
 *     → copia o frame N para `_internal/youtube-thumb-frames/escolhido.png`
 *       (entrada do recorte rembg, que gera o `--portrait`)
 *   Bruto espelhado (#11378): os dois modos aplicam o `mirrored` em vigor, com
 *   a precedência da `/diaria-video-montagem` — `--mirrored`/`--no-mirrored` >
 *   `_internal/video-montagem/blocks.json` > `source.json` > false (#13316). O
 *   `--frames-from-drive` extrai com `hflip` e grava `frames.json`; o
 *   `--pick-frame` só espelha se o aplicado na extração diferir do em vigor.
 *   As flags vão depois do AAMMDD.
 *   Sem o bruto no Drive (#11532): `--frames-from-drive FILE_ID --from-final`
 *   com o id do horizontal exportado em `Final/` (o que `fetch-drive-video.ts
 *   --orientation horizontal --dry-run` lista). Fallback explícito: não
 *   espelha (a exportação já vem desespelhada), avisa da resolução menor, e o
 *   `--pick-frame` desses frames nunca espelha.
 *
 * Bruto LOCAL, fora do Drive (#13712): `--frames-from-file PATH` faz o mesmo
 * (folha `opcoes.jpg`, `frames.json`, `--pick-frame`) lendo o arquivo do disco, sem
 * OAuth. Sem `--mirrored`/`--no-mirrored` nem estado da montagem, o `mirrored` é o
 * default e o script AVISA para conferir o texto na folha.
 *
 * Retrato em close-up pelo Codex (#11942), com o frame escolhido só como
 * referência de identidade e a expressão variando:
 *   npx tsx scripts/gen-youtube-thumb.ts AAMMDD --portrait-prompts [--expressions desconfiado,surpreso,preocupado] [--ref IMG] [--layout bottom|top|right]
 *     → `_internal/youtube-thumb-portraits/prompt-{N}.json` + os comandos
 *       `node scripts/codex-image.js` de cada opção (o script não chama o Codex).
 *       O prompt pede ombros e braços inteiros com margem dos dois lados e o
 *       olhar voltado para a cena, no lado oposto ao do retrato (o `--layout`
 *       da capa decide: `right` = retrato à direita, olhando para a esquerda, #12123)
 *   npx tsx scripts/gen-youtube-thumb.ts AAMMDD --portrait-sheet
 *     → a folha numerada `opcoes.jpg` com as opções geradas (mostrar ao editor)
 *   npx tsx scripts/gen-youtube-thumb.ts AAMMDD --pick-portrait N
 *     → copia a opção N para `escolhido.jpg` (entrada do recorte rembg)
 *
 * Modo de teste da "fórmula Van Gogh" (#13235, período de teste da #13192),
 * opt-in; sem as flags abaixo a capa sai igual ao padrão:
 *   npx tsx scripts/gen-youtube-thumb.ts AAMMDD --background-prompt-capa --scene "um cadeado aberto de metal" [--layout bottom|top|right]
 *     → `_internal/youtube-thumb-capa-bg/prompt-capa.json` + o comando
 *       `node scripts/codex-image.js` que gera `fundo-capa.jpg` (fundo pintado
 *       escuro, um objeto iluminado no lado oposto ao do retrato, sem pessoas,
 *       sem texto, sem Noite Estrelada; o script não chama o Codex)
 *   npx tsx scripts/gen-youtube-thumb.ts AAMMDD --hook "IA ladra?" --portrait retrato.png
 *     --hook-style grande [--logo logo.png] --background {edição}/_internal/youtube-thumb-capa-bg/fundo-capa.jpg
 *     → gancho em Anton (fonte OFL do repo), caixa alta, em 2 linhas (a última
 *       numa tarja teal), no canto superior direito (à esquerda no `right`);
 *       logo do protagonista opcional abaixo do gancho (`--logo` só com `grande`)
 *
 * Short → `{edição}/04-youtube-short-capa.jpg`. Padrão desde 08/11/2026
 * (#12462): frame do vertical DEPOIS do lettering do título (> 3,5 s), com o
 * rosto no alto, painel escuro cobrindo a legenda queimada e um GANCHO
 * PRÓPRIO de 2 a 7 palavras em Georgia (a capa não repete o título do D1):
 *   npx tsx scripts/gen-youtube-thumb.ts AAMMDD --short-cover --at 6.2 --hook "IA ladra?"
 *     [--panel-top 0.62]   (fração da altura onde começa o painel)
 *     [--srt "Diaria comentada_Vertical_V1 - legendas.srt"]   (#13256: a capa mostra a 1ª
 *       legenda da fala; sem --at, sugere o instante dela e, sem --panel-top, põe o
 *       painel logo abaixo da caixa da legenda; com os dois à mão, só avisa)
 *     [--plan PATH | --lettering-end SEGUNDOS]   (#13570: o fim do lettering do título
 *       do vertical; sem os dois, lido do plan.json da montagem no work dir default,
 *       pela sequência do nome do SRT; sem plan.json, os 3,5 s fixos, com [aviso]).
 *       Depois do ffmpeg, a legenda escolhida é conferida nos pixels do frame:
 *       [premissa] se aparece, [aviso] se não (export sem legenda queimada, ou o
 *       título ainda na tela); nunca barra a capa.
 *     [--video PATH]   (default: {edição}/diaria-comentada-{AAMMDD}-short.mp4)
 *     [--out PATH] [--edition-dir DIR]
 * Sem `--hook`, o gancho é o texto da capa do vertical 1 no roteiro
 * (`porVideo.vertical1.capa` de `_internal/roteiro-falas.json`, #13401), já
 * quebrado em 2 linhas, com `[premissa]`; com `--video` explícito (qualquer
 * caminho), só com `--roteiro-capa vertical1|vertical2`. Capa do roteiro fora
 * de 2 a 7 palavras, roteiro ilegível ou inválido, ou roteiro sem a capa:
 * recusa antes do ffmpeg, pedindo `--hook`. Só sem roteiro (ou com `--video`
 * sem `--roteiro-capa`) e sem `--hook` sai a capa antiga: o frame cru, dentro
 * da janela do lettering do título (0–3,5 s).
 * Corte avulso (`publish-shorts.ts --corte`): o mesmo
 * comando com `--video` do corte e `--out data/cortes/{slug}/04-youtube-short-capa.jpg`,
 * depois `--cover` no `publish-shorts`.
 *
 * Saída: o caminho gravado no stdout; avisos no stderr com `[aviso]`.
 * Georgia precisa existir na máquina (guard `assertBrandSerifAvailable`, #4090),
 * exceto no gancho `grande`, que usa a Anton do repo (guard `assertAntonAvailable`).
 */

import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { expandFileArgs, parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { editionDir as editionDirFor } from "./lib/edition-paths.ts";
import { assertBrandSerifAvailable } from "./lib/shared/assert-brand-font.ts";
import { YOUTUBE_THUMB_FILE } from "./lib/diaria/youtube-video.ts";
import {
  SHORT_COVER_LETTERING_WINDOW_S,
  YOUTUBE_SHORT_COVER_FILE,
  composeShortCover,
  composeYouTubeThumb,
  parseBgCrop,
  parseHookStyle,
  parseThumbLayout,
  planShortCoverFrame,
  portraitSideForLayout,
} from "./lib/diaria/youtube-thumb.ts";
import {
  THUMB_CAPA_BG_DIR,
  THUMB_CAPA_BG_OUT,
  THUMB_CAPA_BG_PROMPT,
  buildCapaBackgroundPrompt,
  parseCapaScene,
} from "./lib/diaria/youtube-thumb-capa-bg.ts";
import {
  captionVisibleInFrame,
  letteringEndForSrt,
  montagemPlanPathsDefault,
  parseSrtCues,
  planShortCoverCaption,
  shortCoverCaptionWarnings,
} from "./lib/diaria/short-cover-caption.ts";
import { parseRoteiroCapaVideo, resolverHookDaCapa, type ResolverHookLog } from "./lib/diaria/youtube-thumb-roteiro.ts";
import {
  THUMB_PORTRAITS_DIR,
  THUMB_PORTRAITS_META,
  THUMB_PORTRAITS_SHEET,
  THUMB_PORTRAIT_PICKED,
  buildPortraitPrompt,
  parseExpressions,
  portraitOptionFileName,
  portraitPromptFileName,
  portraitExpressionLabel,
  type PortraitsMeta,
} from "./lib/diaria/youtube-thumb-portrait.ts";
import sharp from "sharp";
import {
  THUMB_FRAMES_DIR,
  THUMB_FRAMES_META,
  THUMB_FRAMES_SHEET,
  THUMB_FRAME_PICKED,
  buildFrameSheet,
  frameTimes,
  framesSourceWarnings,
  pickFrameNeedsFlop,
  planDriveFrameArgs,
  planFileFrameArgs,
  redactFfmpegArgs,
  resolveFramesSource,
  resolveThumbMirrored,
  thumbFrameFileName,
  type MirroredOrigin,
  type ThumbFramesMeta,
} from "./lib/diaria/youtube-thumb-frames.ts";
refuseDryRunEntrypoint(import.meta.url, "gen-youtube-thumb.ts"); // #17821

const USAGE =
  "uso: gen-youtube-thumb.ts AAMMDD [--hook \"IA ladra?\" (2 linhas: \"Confiou no chatbot|e morreu\"); sem ele, porVideo.horizontal.capa do roteiro] --portrait PNG [--background IMG] [--layout bottom|top|right] [--bg-crop x,y,w,h] [--enhance-portrait] [--hook-style serif|grande] [--logo PNG] [--out PATH] [--edition-dir DIR]\n" +
  "     gen-youtube-thumb.ts AAMMDD --background-prompt-capa --scene \"um objeto iluminado\" [--layout bottom|top|right] [--edition-dir DIR]\n" +
  "     gen-youtube-thumb.ts AAMMDD --frames-from-drive FILE_ID | --frames-from-file PATH [--from-final] [--count N | --times T1,T2,...] [--mirrored | --no-mirrored] [--edition-dir DIR]\n" +
  "     gen-youtube-thumb.ts AAMMDD --pick-frame N [--mirrored | --no-mirrored] [--edition-dir DIR]\n" +
  "     gen-youtube-thumb.ts AAMMDD --portrait-prompts [--expressions desconfiado,surpreso,preocupado] [--ref IMG] [--layout bottom|top|right] [--edition-dir DIR]\n" +
  "     gen-youtube-thumb.ts AAMMDD --portrait-sheet [--edition-dir DIR]\n" +
  "     gen-youtube-thumb.ts AAMMDD --pick-portrait N [--edition-dir DIR]\n" +
  "     gen-youtube-thumb.ts AAMMDD --short-cover (--at SEGUNDOS | --srt SRT_DO_VERTICAL) [--plan PLAN_JSON_DA_MONTAGEM | --lettering-end SEGUNDOS] [--hook \"Gancho de 2 a 7 palavras?\" | --roteiro-capa vertical1|vertical2] [--panel-top 0.62] [--video MP4] [--out PATH] [--edition-dir DIR]";

/**
 * #11228: extrai N frames do vídeo BRUTO direto da Drive API (sem baixar o
 * arquivo) e monta a folha de opções numerada. Só leitura no Drive.
 */
async function framesFromDrive(
  dir: string,
  fileId: string,
  values: Record<string, string>,
  mirror: { mirrored: boolean; from: MirroredOrigin },
  fromFinal = false,
  /** #13712: bruto LOCAL (`--frames-from-file`); sem Drive nem token. `fileId` é o caminho. */
  localFile = false,
): Promise<number> {
  type Meta = { name?: string; mimeType?: string; videoMediaMetadata?: { durationMillis?: string; width?: number; height?: number } };
  let meta: Meta;
  let token = "";
  if (localFile) {
    if (!existsSync(fileId)) {
      console.error(`gen-youtube-thumb: vídeo local ${fileId} não existe`);
      return 1;
    }
    const dims = (await import("./lib/diaria/local-drive-deps.ts")).probeVideoDims(fileId);
    meta = { name: basename(fileId), mimeType: "video/mp4", videoMediaMetadata: dims };
  } else {
    const { getAccessToken } = await import("./google-auth.ts");
    const { gFetchRetry } = await import("./lib/drive-helpers.ts");
    const { DRIVE_API } = await import("./lib/drive-constants.ts");
    token = await getAccessToken();
    const params = new URLSearchParams({ fields: "id,name,mimeType,videoMediaMetadata(durationMillis,width,height)", supportsAllDrives: "true" });
    const res = await gFetchRetry(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?${params}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      console.error(`gen-youtube-thumb: metadado do arquivo ${fileId} no Drive falhou (HTTP ${res.status}) — confira o id e o acesso da conta OAuth do projeto (oauth-setup.ts)`);
      return 1;
    }
    meta = (await res.json()) as Meta;
  }
  if (!meta.mimeType?.startsWith("video/")) {
    console.error(`gen-youtube-thumb: ${fileId} (${meta.name ?? "?"}) não é vídeo (mimeType ${meta.mimeType ?? "?"})`);
    return 1;
  }
  for (const w of framesSourceWarnings({ fromFinal, width: meta.videoMediaMetadata?.width, height: meta.videoMediaMetadata?.height })) {
    console.error(`[aviso] ${w}`);
  }
  const durationMs = Number(meta.videoMediaMetadata?.durationMillis);
  const durationS = Number.isFinite(durationMs) && durationMs > 0 ? durationMs / 1000 : null;
  const count = values["count"] !== undefined ? Number(values["count"]) : undefined;
  const times = frameTimes(durationS, { count, explicit: values["times"] });

  const outDir = join(dir, THUMB_FRAMES_DIR);
  mkdirSync(outDir, { recursive: true });
  const frames: { n: number; at: number; path: string }[] = [];
  for (const [i, at] of times.entries()) {
    const out = join(outDir, thumbFrameFileName(i + 1));
    const args = localFile
      ? planFileFrameArgs({ path: fileId, atSeconds: at, out, mirrored: mirror.mirrored })
      : planDriveFrameArgs({ fileId, accessToken: token, atSeconds: at, out, mirrored: mirror.mirrored });
    const r = spawnSync("ffmpeg", args, { encoding: "utf8", timeout: 5 * 60_000 });
    if (r.error || r.status !== 0 || !existsSync(out)) {
      console.error(
        `gen-youtube-thumb: ffmpeg falhou no frame ${i + 1} (${at}s): ${r.error?.message ?? r.stderr?.trim() ?? `exit ${r.status}`}\n` +
          `  comando: ffmpeg ${redactFfmpegArgs(args).join(" ")}`,
      );
      return 1;
    }
    frames.push({ n: i + 1, at, path: out });
  }
  const framesMeta: ThumbFramesMeta = { mirrored_applied: mirror.mirrored, mirrored_from: mirror.from };
  writeFileAtomic(join(outDir, THUMB_FRAMES_META), JSON.stringify(framesMeta, null, 2) + "\n");
  const sheet = join(outDir, THUMB_FRAMES_SHEET);
  writeFileAtomic(sheet, await buildFrameSheet(frames.map((f) => readFileSync(f.path))));
  console.error(`[ok] ${frames.length} opções de ${meta.name ?? fileId} (${meta.videoMediaMetadata?.width ?? "?"}x${meta.videoMediaMetadata?.height ?? "?"}) — mostre ${sheet} ao editor e rode --pick-frame N com o número escolhido`);
  console.log(JSON.stringify({ source: { id: fileId, name: meta.name ?? null, duration_s: durationS }, mirrored: mirror, sheet, frames }, null, 2));
  return 0;
}

/** Estado da `/diaria-video-montagem` na edição (o `stateDir` default dela). */
const MONTAGEM_STATE_DIR = join("_internal", "video-montagem");

/** JSON opcional: ausente → undefined; ilegível → erro (nunca default silencioso). */
function readOptionalJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${path} ilegível (${e instanceof Error ? e.message : e}): corrija, ou passe --mirrored/--no-mirrored`);
  }
}

/**
 * #11378: o `mirrored` em vigor para os frames da capa — a flag, ou o
 * `blocks.json`/`source.json` da montagem desta edição, ou o default dela.
 */
function thumbMirrored(dir: string, flags: Set<string>, values: Record<string, string>, fromFinal = false): { mirrored: boolean; from: MirroredOrigin } {
  for (const k of ["mirrored", "no-mirrored"]) {
    if (values[k] !== undefined) throw new Error(`--${k} não leva valor (recebeu ${JSON.stringify(values[k])}): ponha a flag depois do AAMMDD`);
  }
  if (flags.has("mirrored") && flags.has("no-mirrored")) throw new Error("--mirrored e --no-mirrored juntos");
  const flag = flags.has("mirrored") ? true : flags.has("no-mirrored") ? false : undefined;
  if (flag !== undefined) return resolveThumbMirrored({ flag });
  if (fromFinal) return resolveThumbMirrored({ final: true });
  const state = join(dir, MONTAGEM_STATE_DIR);
  return resolveThumbMirrored({
    blocks: readOptionalJson(join(state, "blocks.json")),
    source: readOptionalJson(join(state, "source.json")),
  });
}

/**
 * #11942: grava um prompt do `codex-image.js` por expressão (o frame escolhido
 * como referência de identidade) e imprime os comandos de geração.
 */
const STALE_PORTRAIT_FILE = new RegExp(
  `^(retrato-\\d+\\.jpg|prompt-\\d+\\.json|${THUMB_PORTRAITS_SHEET.replace(".", "\\.")}|${THUMB_PORTRAIT_PICKED.replace(".", "\\.")})$`,
);

function portraitPrompts(dir: string, flags: Set<string>, values: Record<string, string>): number {
  const expressions = parseExpressions(values["expressions"]);
  // #12123: o olhar vai para a cena, no lado oposto ao do retrato — o `--layout` da capa decide.
  if (flags.has("layout")) throw new Error("--layout exige o valor: bottom (default), top ou right");
  const side = portraitSideForLayout(parseThumbLayout(values["layout"]));
  const ref = resolve(values["ref"] ?? join(dir, THUMB_FRAMES_DIR, THUMB_FRAME_PICKED));
  if (!existsSync(ref)) {
    console.error(`gen-youtube-thumb: frame de referência ${ref} não existe — rode antes --frames-from-drive e --pick-frame N (ou passe --ref IMG)`);
    return 1;
  }
  const outDir = join(dir, THUMB_PORTRAITS_DIR);
  mkdirSync(outDir, { recursive: true });
  // Review da #11946: opções, folha e escolha de uma rodada anterior seriam
  // aceitas em silêncio pelo --portrait-sheet/--pick-portrait desta rodada
  // (outra expressão no mesmo número, ou um N a mais). Nova rodada começa limpa.
  for (const f of readdirSync(outDir)) {
    if (STALE_PORTRAIT_FILE.test(f)) rmSync(join(outDir, f), { force: true });
  }
  const options = expressions.map((expression, i) => {
    const n = i + 1;
    const prompt = join(outDir, portraitPromptFileName(n));
    const out = join(outDir, portraitOptionFileName(n));
    writeFileAtomic(prompt, JSON.stringify(buildPortraitPrompt(expression, ref, side), null, 2) + "\n");
    return { n, expression, prompt, out, command: `node scripts/codex-image.js ${prompt} ${out}` };
  });
  const meta: PortraitsMeta = { reference: ref, expressions, side };
  writeFileAtomic(join(outDir, THUMB_PORTRAITS_META), JSON.stringify(meta, null, 2) + "\n");
  console.error(
    `[ok] ${options.length} prompts de retrato (${expressions.join(", ")}; retrato à ${side === "left" ? "esquerda" : "direita"}, olhando para a cena) — gere cada um com o comando do JSON e depois rode --portrait-sheet`,
  );
  console.log(JSON.stringify({ reference: ref, side, options }, null, 2));
  return 0;
}

/** #11942: folha numerada das opções de retrato geradas, para o editor escolher. */
async function portraitSheet(dir: string): Promise<number> {
  const outDir = join(dir, THUMB_PORTRAITS_DIR);
  const meta = readOptionalJson(join(outDir, THUMB_PORTRAITS_META)) as PortraitsMeta | undefined;
  if (!meta || !Array.isArray(meta.expressions) || meta.expressions.length === 0) {
    console.error(`gen-youtube-thumb: ${join(outDir, THUMB_PORTRAITS_META)} ausente ou vazio — rode antes --portrait-prompts`);
    return 1;
  }
  const paths = meta.expressions.map((_, i) => join(outDir, portraitOptionFileName(i + 1)));
  const missing = paths.filter((p) => !existsSync(p));
  if (missing.length > 0) {
    console.error(`gen-youtube-thumb: faltam opções geradas pelo Codex: ${missing.join(", ")} — rode os comandos do --portrait-prompts`);
    return 1;
  }
  const sheet = join(outDir, THUMB_PORTRAITS_SHEET);
  const labels = meta.expressions.map((_, i) => {
    const promptPath = join(outDir, portraitPromptFileName(i + 1));
    return portraitExpressionLabel(JSON.parse(readFileSync(promptPath, "utf8")));
  });
  writeFileAtomic(sheet, await buildFrameSheet(paths.map((p) => readFileSync(p))));
  console.error(`[ok] folha com ${paths.length} retratos (${labels.map((e, i) => `${i + 1}=${e}`).join(", ")}) — mostre ${sheet} ao editor e rode --pick-portrait N`);
  console.log(sheet);
  return 0;
}

/** #11942: copia a opção de retrato escolhida pelo editor para `escolhido.jpg` (entrada do rembg). */
function pickPortrait(dir: string, raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    console.error("gen-youtube-thumb: --pick-portrait exige o número da opção (1, 2, ...) da folha de retratos");
    return 2;
  }
  const outDir = join(dir, THUMB_PORTRAITS_DIR);
  const src = join(outDir, portraitOptionFileName(n));
  if (!existsSync(src)) {
    console.error(`gen-youtube-thumb: ${src} não existe — gere as opções com --portrait-prompts + codex-image.js`);
    return 1;
  }
  const dst = join(outDir, THUMB_PORTRAIT_PICKED);
  copyFileSync(src, dst);
  console.log(dst);
  return 0;
}

/**
 * #13235: grava o prompt do fundo de capa da fórmula Van Gogh (um objeto
 * iluminado no lado oposto ao do retrato) e imprime o comando de geração.
 */
function backgroundPromptCapa(dir: string, flags: Set<string>, values: Record<string, string>): number {
  if (flags.has("scene")) throw new Error('--scene exige o valor: o objeto iluminado (ex.: --scene "um cadeado aberto de metal")');
  const scene = parseCapaScene(values["scene"]);
  if (flags.has("layout")) throw new Error("--layout exige o valor: bottom (default), top ou right");
  const side = portraitSideForLayout(parseThumbLayout(values["layout"]));
  const outDir = join(dir, THUMB_CAPA_BG_DIR);
  mkdirSync(outDir, { recursive: true });
  const prompt = join(outDir, THUMB_CAPA_BG_PROMPT);
  const out = join(outDir, THUMB_CAPA_BG_OUT);
  writeFileAtomic(prompt, JSON.stringify(buildCapaBackgroundPrompt(scene, side), null, 2) + "\n");
  const command = `node scripts/codex-image.js ${prompt} ${out}`;
  console.error(
    `[ok] prompt do fundo de capa (retrato à ${side === "left" ? "esquerda" : "direita"}, objeto do outro lado) — gere com o comando e passe --background ${out} --hook-style grande na capa`,
  );
  console.log(JSON.stringify({ scene, side, prompt, out, command }, null, 2));
  return 0;
}

/** Vídeo vertical da edição (convenção usada em 261022). */
export function youtubeShortVideoFileName(aammdd: string): string {
  return `diaria-comentada-${aammdd}-short.mp4`;
}

/** Log do gancho vindo do roteiro (#13401). */
const HOOK_LOG: ResolverHookLog = {
  warn: (m) => console.error(`[aviso] ${m}`),
  premissa: (m) => console.error(`[premissa] ${m}`),
};

/** O `plan.json` da montagem lido, ou `undefined` se ausente ou ilegível (#13570: aí o aviso diz qual faltou). */
function readJsonOrUndefined(p: string): unknown {
  if (!existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
}

/** Os `plan.json` default da montagem desta máquina (#13570). */
function montagemPlanPathsDefaultHere(aammdd: string): string[] {
  return montagemPlanPathsDefault(aammdd, { tmp: tmpdir(), home: homedir(), cacheEnv: process.env.DIARIA_VIDEO_CACHE_DIR });
}

async function main(): Promise<number> {
  const { flags, values, positional } = parseArgs(expandFileArgs(process.argv.slice(2), ["hook"]));
  const aammdd = values["edition"] ?? positional[0];
  if (!aammdd || !/^\d{6}$/.test(aammdd)) {
    console.error(USAGE);
    return 2;
  }
  const dir = resolve(values["edition-dir"] ?? editionDirFor(aammdd));

  const fromFile = values["frames-from-file"] !== undefined || flags.has("frames-from-file");
  if (fromFile && (values["frames-from-drive"] !== undefined || flags.has("frames-from-drive"))) {
    console.error("gen-youtube-thumb: --frames-from-file e --frames-from-drive juntos se contradizem");
    return 2;
  }
  if (values["frames-from-drive"] !== undefined || flags.has("frames-from-drive") || fromFile) {
    const fileId = (fromFile ? values["frames-from-file"] : values["frames-from-drive"])?.trim();
    if (!fileId) {
      console.error(fromFile ? "gen-youtube-thumb: --frames-from-file exige o CAMINHO do vídeo bruto local" : "gen-youtube-thumb: --frames-from-drive exige o FILE_ID do vídeo bruto no Drive");
      return 2;
    }
    // #11532: --from-final = o FILE_ID é o horizontal exportado em Final/
    // (fallback sem o bruto no Drive): não espelha e avisa da resolução menor.
    const fromFinal = flags.has("from-final");
    if (values["from-final"] !== undefined) throw new Error(`--from-final não leva valor (recebeu ${JSON.stringify(values["from-final"])}): ponha a flag depois do AAMMDD`);
    const mirror = thumbMirrored(dir, flags, values, fromFinal);
    console.error(`[video] mirrored=${mirror.mirrored} (${mirror.from})${mirror.mirrored ? ": frames desespelhados (hflip)" : ""}`);
    if (fromFile && mirror.from === "default") {
      // #13712: sem flag nem estado da montagem, o espelhamento é só o default — conferir na folha (261119: o bruto NÃO vinha espelhado).
      console.error(`[aviso] mirrored=${mirror.mirrored} é o DEFAULT (sem --mirrored/--no-mirrored nem blocks.json/source.json): confira na folha opcoes.jpg se o texto (caneca, letreiros) está legível e, se invertido, rode de novo com ${mirror.mirrored ? "--no-mirrored" : "--mirrored"}`);
    }
    const src = resolveFramesSource({ fromFile, raw: fileId });
    return framesFromDrive(dir, src.id, values, mirror, fromFinal, src.localFile);
  }

  if (values["pick-frame"] !== undefined || flags.has("pick-frame")) {
    const n = Number(values["pick-frame"]);
    if (!Number.isInteger(n) || n < 1) {
      console.error("gen-youtube-thumb: --pick-frame exige o número da opção (1, 2, ...) da folha opcoes.jpg");
      return 2;
    }
    const src = join(dir, THUMB_FRAMES_DIR, thumbFrameFileName(n));
    if (!existsSync(src)) {
      console.error(`gen-youtube-thumb: ${src} não existe — rode antes --frames-from-drive FILE_ID`);
      return 1;
    }
    const dst = join(dir, THUMB_FRAMES_DIR, THUMB_FRAME_PICKED);
    // #11378: frames do --frames-from-drive já saem desespelhados (frames.json);
    // frames sem esse metadado (anteriores) são desespelhados aqui.
    const mirror = thumbMirrored(dir, flags, values);
    const framesMeta = readOptionalJson(join(dir, THUMB_FRAMES_DIR, THUMB_FRAMES_META)) as ThumbFramesMeta | undefined;
    if (pickFrameNeedsFlop(mirror.mirrored, framesMeta ?? null)) {
      writeFileAtomic(dst, await sharp(readFileSync(src)).flop().png().toBuffer());
      console.error(`[video] mirrored=${mirror.mirrored} (${mirror.from}): frame ${n} espelhado horizontalmente na escolha`);
    } else {
      copyFileSync(src, dst);
    }
    console.log(dst);
    return 0;
  }

  // #11942: opções de retrato em close-up pelo Codex, com o frame escolhido
  // como referência de identidade e a expressão variando.
  for (const k of ["portrait-prompts", "portrait-sheet", "background-prompt-capa"]) {
    if (values[k] !== undefined) throw new Error(`--${k} não leva valor (recebeu ${JSON.stringify(values[k])}): ponha a flag depois do AAMMDD`);
  }
  if (flags.has("portrait-prompts")) return portraitPrompts(dir, flags, values);
  if (flags.has("portrait-sheet")) return portraitSheet(dir);
  if (flags.has("background-prompt-capa")) return backgroundPromptCapa(dir, flags, values);
  if (values["pick-portrait"] !== undefined || flags.has("pick-portrait")) return pickPortrait(dir, values["pick-portrait"]);

  if (flags.has("short-cover")) {
    // #12462: gancho próprio na capa vertical (2 a 7 palavras), validado antes do ffmpeg.
    if (flags.has("hook")) throw new Error('--hook exige o valor: o gancho de 2 a 7 palavras (ex.: --hook "IA ladra?")');
    if (flags.has("srt")) throw new Error("--srt exige o caminho do SRT do vertical (`Diaria comentada_Vertical_V1 - legendas.srt`, da montagem)");
    // #13401: sem --hook, o texto da capa do vertical no roteiro (`--hook` sobrepõe).
    if (flags.has("roteiro-capa")) throw new Error("--roteiro-capa exige o valor: vertical1 ou vertical2");
    const shortHook = resolverHookDaCapa(
      { alvo: "short", hook: values["hook"], editionDir: dir, videoExplicito: values["video"] !== undefined, roteiroCapa: parseRoteiroCapaVideo(values["roteiro-capa"]) },
      HOOK_LOG,
    );
    let panelTop = values["panel-top"] !== undefined ? Number(values["panel-top"]) : undefined;
    let atValue = values["at"] !== undefined ? Number(values["at"]) : undefined;
    // #13570: o fim do lettering do título, medido (--lettering-end, ou o plan.json da montagem) em vez dos 3,5 s fixos.
    if (flags.has("lettering-end") || flags.has("plan")) throw new Error("--lettering-end e --plan exigem o valor (segundos / caminho do plan.json da montagem)");
    let letteringS: number | undefined;
    if (values["lettering-end"] !== undefined) {
      letteringS = Number(values["lettering-end"]);
      if (!Number.isFinite(letteringS) || letteringS < 0) throw new Error(`--lettering-end inválido: ${values["lettering-end"]} (segundos, ex.: 5.2)`);
    }
    if (values["plan"] !== undefined && (values["srt"] === undefined || letteringS !== undefined)) {
      console.error(`[aviso] --plan ignorado: ele só vale com --srt (a sequência sai do nome do SRT) e sem --lettering-end (#13570)`);
    }
    // A legenda que o frame deve mostrar, conferida nos pixels depois do ffmpeg (#13570).
    let expectedCaption: { text: string; srtPath: string } | undefined;
    // #13256: com o SRT do vertical, a capa mostra a 1ª legenda: sugere o --at e põe o painel abaixo dela.
    if (values["srt"] !== undefined) {
      const srtPath = resolve(values["srt"]);
      if (!existsSync(srtPath)) {
        console.error(`gen-youtube-thumb: SRT do vertical não encontrado em ${srtPath}`);
        return 1;
      }
      if (letteringS === undefined) {
        const explicitPlan = values["plan"] !== undefined ? resolve(values["plan"]) : undefined;
        if (explicitPlan !== undefined && !existsSync(explicitPlan)) {
          console.error(`gen-youtube-thumb: plan.json da montagem não encontrado em ${explicitPlan}`);
          return 1;
        }
        const lettering = letteringEndForSrt(srtPath, explicitPlan ? [explicitPlan] : montagemPlanPathsDefaultHere(aammdd), readJsonOrUndefined);
        if (lettering.endS !== null) {
          letteringS = lettering.endS;
          console.error(`[premissa] lettering do título até ${lettering.endS}s, medido no plan.json da montagem (${lettering.from}) (#13570)`);
        } else {
          console.error(
            `[aviso] duração do lettering do título não medida (${lettering.reason}): assumidos ${SHORT_COVER_LETTERING_WINDOW_S}s fixos, e o título pode durar mais; passe --plan {work dir da montagem}/plan.json ou --lettering-end SEGUNDOS (#13570)`,
          );
        }
      }
      const cap = planShortCoverCaption(parseSrtCues(readFileSync(srtPath, "utf8")), letteringS !== undefined ? { letteringS } : {});
      if (!cap) {
        console.error(`[aviso] ${srtPath}: nenhuma legenda depois do lettering do título; a capa segue sem a 1ª legenda (#13256)`);
      } else {
        for (const w of [...cap.warnings, ...shortCoverCaptionWarnings(cap, atValue, panelTop)]) console.error(`[aviso] ${w}`);
        const cueText = cap.cue.text.replace(/\n/g, " ");
        if (atValue === undefined) {
          atValue = cap.at;
          console.error(`[premissa] --at ${cap.at}: o instante da 1ª legenda da fala depois do lettering ("${cueText}", ${cap.cue.start}–${cap.cue.end}s, do SRT); a presença dela no frame é conferida depois do ffmpeg (#13256, #13570)`);
        }
        if (atValue >= cap.cue.start && atValue < cap.cue.end) expectedCaption = { text: cap.cue.text, srtPath };
        if (panelTop === undefined) {
          panelTop = cap.panelTopRatio;
          console.error(`[premissa] --panel-top ${cap.panelTopRatio}: o painel começa abaixo da legenda (base em ${cap.captionBottomPx}px), que fica legível acima do gancho (#13256)`);
        }
      }
    }
    if (atValue === undefined) {
      console.error("gen-youtube-thumb: --short-cover exige --at SEGUNDOS ou --srt (o SRT do vertical, que sugere o instante da 1ª legenda, #13256) (com --hook: frame depois do lettering do título, > 3,5 s; sem --hook: dentro, 0–3,5 s)");
      return 2;
    }
    const at = atValue;
    if (shortHook === undefined) {
      console.error("[aviso] --short-cover sem --hook e sem capa do roteiro aplicada: capa antiga (frame com o lettering do título do D1). Desde #12462 a capa vertical traz um gancho próprio de 2 a 7 palavras — passe --hook ou --roteiro-capa vertical1|vertical2");
    }
    const video = resolve(values["video"] ?? join(dir, youtubeShortVideoFileName(aammdd)));
    if (!existsSync(video)) {
      console.error(`gen-youtube-thumb: vídeo vertical não encontrado em ${video} (passe --video)`);
      return 1;
    }
    const out = resolve(values["out"] ?? join(dir, YOUTUBE_SHORT_COVER_FILE));
    mkdirSync(dirname(out), { recursive: true });
    // Com gancho, o frame cru vai para o tmpdir do sistema (nunca para a pasta da
    // edição, que o Google Drive sincroniza) e a capa é composta por cima.
    const frameOut = shortHook === undefined ? out : join(tmpdir(), `diaria-short-cover-frame-${process.pid}-${Date.now()}.jpg`);
    const plan = planShortCoverFrame(video, at, frameOut, { withHook: shortHook !== undefined, ...(letteringS !== undefined ? { letteringS } : {}) });
    for (const w of plan.warnings) console.error(`[aviso] ${w}`);
    if (shortHook !== undefined) await assertBrandSerifAvailable("gen-youtube-thumb");
    const r = spawnSync("ffmpeg", plan.args, { encoding: "utf8" });
    if (r.error || r.status !== 0 || !existsSync(frameOut)) {
      console.error(`gen-youtube-thumb: ffmpeg falhou: ${r.error?.message ?? r.stderr?.trim() ?? `exit ${r.status}`}`);
      if (shortHook !== undefined) rmSync(frameOut, { force: true }); // frame parcial não fica no tmpdir
      return 1;
    }
    // #13570: a legenda está mesmo no frame cru (antes do painel)? Só avisa: a capa sai do mesmo jeito.
    if (expectedCaption) {
      try {
        const seen = await captionVisibleInFrame(readFileSync(frameOut), expectedCaption.text);
        const cueText = expectedCaption.text.replace(/\n/g, " ");
        if (seen.visible) console.error(`[premissa] a legenda "${cueText}" aparece no frame aos ${at}s (conferido nos pixels da caixa da legenda) (#13570)`);
        else
          console.error(
            `[aviso] a legenda "${cueText}" não aparece no frame aos ${at}s (caixa da legenda: claro ${seen.bright}, fundo escuro ${seen.dark}, desvio ${seen.stdDark}): o export pode não ter a legenda queimada, ou o lettering do título ainda está na tela; confira a capa e, se preciso, passe --at depois do título (#13570)`,
          );
      } catch (e) {
        console.error(`[aviso] não conferi a legenda no frame (${(e as Error).message}): confira a capa a olho (#13570)`);
      }
    }
    if (shortHook !== undefined) {
      try {
        const { jpeg, warnings } = await composeShortCover({ frame: readFileSync(frameOut), hook: shortHook, ...(panelTop !== undefined ? { panelTopRatio: panelTop } : {}) });
        for (const w of warnings) console.error(`[aviso] ${w}`);
        writeFileAtomic(out, jpeg);
      } finally {
        rmSync(frameOut, { force: true });
      }
    }
    console.log(out);
    return 0;
  }

  // #13401: sem --hook, o texto da capa do horizontal no roteiro (`--hook` sobrepõe).
  if (flags.has("roteiro-capa")) throw new Error("--roteiro-capa exige o valor e vale só com --short-cover (#13401)");
  const hook = resolverHookDaCapa({ alvo: "horizontal", hook: values["hook"], editionDir: dir, roteiroCapa: parseRoteiroCapaVideo(values["roteiro-capa"]) }, HOOK_LOG);
  const portraitPath = values["portrait"];
  if (!hook || !portraitPath) {
    console.error("gen-youtube-thumb: a capa horizontal exige --hook (ou o texto da capa do horizontal no roteiro, #13401) e --portrait (retrato recortado, PNG com transparência)");
    console.error(USAGE);
    return 2;
  }
  // #11942: valida o layout antes de qualquer trabalho (default `bottom`, o padrão da 261021).
  if (flags.has("layout")) throw new Error("--layout exige o valor: bottom (default), top ou right");
  const layout = parseThumbLayout(values["layout"]);
  // #12123: recorte do fundo (amplia a cena sem novo outpaint); limites checados na composição.
  if (flags.has("bg-crop")) throw new Error("--bg-crop exige o valor: x,y,largura,altura (ex.: 200,80,1400,788)");
  const bgCrop = values["bg-crop"] !== undefined ? parseBgCrop(values["bg-crop"]) : undefined;
  // #13235: modo de teste da fórmula Van Gogh (opt-in; default serif, o padrão).
  if (flags.has("hook-style")) throw new Error("--hook-style exige o valor: serif (default) ou grande");
  const hookStyle = parseHookStyle(values["hook-style"]);
  if (flags.has("logo")) throw new Error("--logo exige o caminho do logo do protagonista (PNG, de preferência com transparência)");
  const logoPath = values["logo"] !== undefined ? resolve(values["logo"]) : undefined;
  if (logoPath && hookStyle !== "grande") throw new Error("--logo só com --hook-style grande (#13235)");
  const backgroundPath = resolve(values["background"] ?? join(dir, "04-d1-2x1.jpg"));
  // #11162: sem checagem do venv do rembg aqui. Este script só consome o
  // --portrait JÁ recortado; quem exige o ambiente é o passo de recorte
  // (`setup-rembg.py --input/--output` chama `check()` antes de recortar).
  // A garantia de que o recorte rodou é a recusa de retrato sem transparência
  // em `composeYouTubeThumb`, que vale em qualquer máquina.
  for (const p of [resolve(portraitPath), backgroundPath, ...(logoPath ? [logoPath] : [])]) {
    if (!existsSync(p)) {
      console.error(`gen-youtube-thumb: ${p} não existe`);
      return 1;
    }
  }

  // O `grande` usa a Anton do repo (guard próprio na composição), não Georgia.
  if (hookStyle === "serif") await assertBrandSerifAvailable("gen-youtube-thumb");
  const { jpeg, warnings } = await composeYouTubeThumb({
    background: readFileSync(backgroundPath),
    portrait: readFileSync(resolve(portraitPath)),
    hook,
    enhancePortrait: flags.has("enhance-portrait"),
    layout,
    ...(bgCrop ? { bgCrop } : {}),
    hookStyle,
    ...(logoPath ? { logo: readFileSync(logoPath) } : {}),
  });
  for (const w of warnings) console.error(`[aviso] ${w}`);
  const out = resolve(values["out"] ?? join(dir, YOUTUBE_THUMB_FILE));
  mkdirSync(dirname(out), { recursive: true });
  writeFileAtomic(out, jpeg);
  console.log(out);
  return 0;
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error("gen-youtube-thumb:", e instanceof Error ? e.message : e) });
}
