#!/usr/bin/env node
// Usage: node scripts/codex-image.js <promptJson> <outJpg> [filenamePrefix] [--ref IMG ...]
// Gera imagem pelo Codex CLI (assinatura ChatGPT — sem custo por uso, #9088) e grava JPEG.
//
// Imagem de referência (#11228): `--ref IMG` (repetível) ou `reference_images`
// no JSON do prompt anexa a imagem ao `codex exec -i`. É o outpaint da capa do
// YouTube: `04-d1-2x1.jpg` como referência, alvo 16:9 (final_width/height),
// pedindo o objeto do D1 menor e inteiro à direita e o terço esquerdo livre.
// Com `reference_mode: "identity"` no JSON (#11942), a referência é só de
// identidade (o retrato do editor a partir do frame do vídeo): o prompt pede
// uma foto NOVA, com a expressão e o enquadramento descritos, em vez de outpaint.
//
// O Codex não expõe a escolha do modelo de imagem (a ferramenta image_generation é
// interna); só o modelo "orquestrador" (-m). A conta ChatGPT recusa o default do
// ~/.codex/config.toml (gpt-6-sol), então o modelo é SEMPRE explícito:
// platform.config.json > codex.model (default gpt-5.6-luna).
//
// GUARD: nunca cair em API key pay-per-token — OPENAI_API_KEY/CODEX_API_KEY são
// removidas do ambiente do subprocesso (mesma lógica do #5608 pro Claude).
//
// Falha barulhenta: exit ≠ 0 se o Codex não gravar o arquivo. Nunca sucesso sem imagem.

import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { buildResizeOptions } from './gemini-image.js';

export const DEFAULTS = { model: 'gpt-5.6-luna', reasoning_effort: 'low', timeout_seconds: 300 };
export const STRIPPED_ENV_VARS = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE'];
export const MAX_ASPECT_MISMATCH = 1.5; // razão fonte/alvo (ou inversa) acima disso = proporção errada
const OUT_NAME = 'image.png';

export function sanitizedEnv(env) {
  const out = { ...env };
  for (const k of STRIPPED_ENV_VARS) delete out[k];
  return out;
}

export function targetAspectText(w, h) {
  if (!w || !h) return 'square (1:1)';
  const r = w / h;
  if (r >= 1.8) return 'wide landscape 2:1 (1536x768 or the closest supported wide size)';
  if (r <= 0.85) return 'portrait 4:5 (1080x1350 or the closest supported portrait size)';
  if (r >= 1.3) return 'landscape 16:9 (1536x864 or the closest supported landscape size)';
  return 'square (1:1)';
}

export function buildCodexPrompt(sd) {
  let p = `Use the built-in image generation tool to create ONE image and save it as ${OUT_NAME} in the current working directory.\n`;
  p += `Use only the image generated in THIS session. Never select the newest image from a shared directory or copy an image from another session.\n`;
  p += `Format: ${targetAspectText(sd.final_width, sd.final_height)}. The image must fill the entire canvas edge to edge, with no frame, border or visible canvas.\n\n`;
  const refs = Array.isArray(sd.reference_images) ? sd.reference_images : [];
  if (refs.length && sd.reference_mode === 'identity') {
    // #11942: retrato do editor para a capa do YouTube. O frame do vídeo é só
    // referência de identidade: a expressão e o enquadramento vêm do prompt.
    p += `The attached image${refs.length > 1 ? 's show' : ' shows'} a real person and ${refs.length > 1 ? 'are' : 'is'} ONLY an identity reference: keep the same person (face shape, eyes, nose, hair, beard, skin tone, age) and the same clothing, but create a NEW photo with the framing, pose and facial expression described below. Do not copy the original pose, expression or background, and do not paint it: it must look like a real photo.\n\n`;
  } else if (refs.length) {
    // #11228: outpaint com referência (capa do YouTube a partir da 04-d1-2x1.jpg).
    p += `The attached image${refs.length > 1 ? 's are references' : ' is the reference'}: keep ${refs.length > 1 ? 'their' : 'its'} subject, painting style, palette and brushwork, and extend the scene to the new format (outpaint) instead of inventing a different picture.\n\n`;
  }
  p += `Image description:\n${sd.positive}\n`;
  if (sd.negative) p += `\nDo NOT include any of the following: ${sd.negative}\n`;
  // #11942 (review da #11946): no modo identity o enquadramento é o close-up do
  // prompt ("face large"); a instrução de headroom generoso puxaria contra ele
  // e deixaria a cabeça pequena. Nos demais modos ela segue valendo.
  if (sd.reference_mode !== 'identity') {
    p += `
Leave generous empty headroom above any head or main subject; never crop the top of a subject.
`;
  }
  p += `\nDo not write any code and do not ask questions. When the file ${OUT_NAME} exists, reply with just "done".`;
  return p;
}

export function buildCodexArgs(cfg, referenceImages = []) {
  // `-i` antes do `-` final (prompt via stdin), um por imagem, caminho absoluto:
  // o Codex roda com cwd num diretório temporário (#11228).
  // #11296: `-i/--image <FILE>...` aceita VÁRIOS valores e engoliria o `-`
  // final como mais uma imagem (o prompt só chegava porque [PROMPT] vazio cai
  // no stdin). O `--` encerra as opções e garante que `-` seja o [PROMPT].
  const images = referenceImages.flatMap((img) => ['-i', path.resolve(img)]);
  const endOfOptions = images.length ? ['--'] : [];
  return [
    'exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write',
    '-c', 'forced_login_method="chatgpt"', // recusa API key guardada em ~/.codex/auth.json (pay-per-token)
    '-m', cfg.model, '-c', `model_reasoning_effort=${cfg.reasoning_effort}`, ...images, ...endOfOptions, '-',
  ];
}

/**
 * Separa `--ref IMG` (repetível) dos argumentos posicionais do CLI (#11228).
 * Lança se `--ref` vier sem caminho.
 */
export function parseCliArgs(argv) {
  const positional = [];
  const refs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ref') {
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) throw new Error('--ref exige o caminho da imagem de referência');
      refs.push(v);
      i++;
    } else {
      positional.push(argv[i]);
    }
  }
  return { positional, refs };
}

export function checkAspect(srcW, srcH, dstW, dstH, who = 'Codex', max = MAX_ASPECT_MISMATCH) {
  if (!dstW || !dstH) return null;
  const ratio = (srcW / srcH) / (dstW / dstH);
  const off = ratio >= 1 ? ratio : 1 / ratio;
  return off > max
    ? `proporção errada: ${who} gerou ${srcW}x${srcH}, alvo ${dstW}x${dstH}`
    : null;
}

/**
 * #9097: mata a ÁRVORE de processos, não só o filho direto. `spawnSync` com
 * `timeout` matava só o processo direto — com `codex.cmd` (shell:true) só o
 * `cmd.exe`, e o wrapper npm no Linux pode não repassar o sinal; o neto
 * seguia vivo segurando os pipes e o timeout de 300s ficava ineficaz.
 * Windows: `taskkill /T /F /PID` (árvore, por PID — nunca /IM). POSIX: o filho
 * nasce líder de grupo (`detached: true`) e o grupo inteiro recebe SIGKILL.
 * `platform`/`killFn`/`execTaskkill` injetáveis para teste.
 */
export function killProcessTree(child, {
  platform = process.platform,
  killFn = process.kill,
  execTaskkill = (pid) => spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true }),
} = {}) {
  if (!child || !child.pid) return;
  if (platform === 'win32') {
    execTaskkill(child.pid);
    return;
  }
  try { killFn(-child.pid, 'SIGKILL'); } catch { /* grupo já morreu */ }
  try { child.kill('SIGKILL'); } catch { /* já morreu */ }
}

/**
 * Roda um comando assíncrono com timeout que mata a árvore inteira (#9097).
 * Resolve com o mesmo shape de `spawnSync` ({ status, stdout, stderr, error }),
 * `error.code === 'ETIMEDOUT'` no timeout — `generateWithCodex` não muda.
 */
export function runWithTreeKill(cmd, args, { cwd, input, timeoutMs, env, shell = false, spawnFn = spawn, killTree = killProcessTree, isDone }) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawnFn(cmd, args, {
        cwd, env, shell, stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32', // POSIX: grupo próprio → kill(-pid)
        windowsHide: true,
      });
    } catch (error) {
      resolvePromise({ status: null, stdout: '', stderr: '', error });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, ...r });
    };
    const timer = setTimeout(() => {
      killTree(child);
      const error = Object.assign(new Error(`timeout após ${timeoutMs}ms`), { code: 'ETIMEDOUT' });
      finish({ status: null, error });
    }, timeoutMs);
    child.stdout?.on('data', (d) => {
      stdout += d;
      // #16273: destacado no Windows, o Codex termina o turno e o processo fica
      // preso num comando de shell que nunca volta. Turno completo = acabou.
      if (isDone?.(stdout) && !settled) {
        finish({ status: 0, error: undefined });
        killTree(child);
      }
    });
    child.stderr?.on('data', (d) => { stderr += d; });
    child.on('error', (error) => finish({ status: null, error }));
    child.on('close', (status) => finish({ status, error: undefined }));
    child.stdin?.on('error', () => { /* EPIPE se o filho morrer antes de ler */ });
    child.stdin?.end(input ?? '');
  });
}

/**
 * #11532: onde o Codex CLI costuma estar instalado FORA do PATH de uma shell
 * não interativa (ex.: `ssh 300 'cmd'` não lê o trecho do `.bashrc` que põe
 * `~/.npm-global/bin` no PATH). Só Unix: no Windows o fallback é o `codex.cmd`.
 * Mesma lista de `codexCandidatePaths` em `scripts/lib/diaria/video-env-check.ts`
 * (paridade travada em `test/codex-path-fallback-11532.test.ts`).
 */
export function codexFallbackPaths(platform = process.platform, home = os.homedir()) {
  if (platform === 'win32' || !home) return [];
  // #12544: o caminho é do alvo POSIX (`platform` já não é win32), não do host:
  // `path.join` saía com barra invertida quando o teste roda no Windows.
  return [path.posix.join(home, '.npm-global', 'bin', 'codex'), path.posix.join(home, '.local', 'bin', 'codex')];
}

/** O `codex exec --json` já imprimiu o fim do turno? */
export function turnCompleted(stdout) {
  return /^\{"type":"turn\.completed"/m.test(stdout);
}

async function defaultRun(args, prompt, cwd, timeoutMs) {
  const opts = { cwd, input: prompt, timeoutMs, env: sanitizedEnv(process.env), isDone: turnCompleted };
  // #9097: preferir o binário real (codex.exe nativo / binário Linux) ao wrapper.
  const r = await runWithTreeKill('codex', args, opts);
  // Windows com instalação npm expõe só codex.cmd (exige shell; args são todos literais seguros).
  // O timeout ainda funciona: killProcessTree usa taskkill /T (árvore do cmd.exe).
  if (r.error && r.error.code === 'ENOENT' && process.platform === 'win32') {
    return runWithTreeKill('codex.cmd', args, { ...opts, shell: true });
  }
  // #11532: fora do PATH (shell não interativa no 300), tenta os caminhos de instalação conhecidos.
  if (r.error && r.error.code === 'ENOENT') {
    const found = codexFallbackPaths().find((p) => fs.existsSync(p));
    if (found) {
      console.error(`[aviso] codex fora do PATH — usando ${found} (#11532)`);
      return runWithTreeKill(found, args, opts);
    }
  }
  return r;
}

// #12877: o arquivo copiado pelo agente só é confiável se seus bytes vierem
// do diretório da sessão retornada pelo CLI, nunca de "o PNG mais recente".
const defaultGeneratedImagesDir = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'generated_images');

/** Pasta das imagens geradas NESTA sessão do Codex, pelo ID que ele imprime. */
function sessionImagesDir(stdout, generatedImagesDir) {
  const sessions = [];
  for (const line of String(stdout || '').split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'thread.started') sessions.push(event.thread_id);
  }
  if (sessions.length !== 1 || typeof sessions[0] !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessions[0])) {
    throw new Error('CODEX_IMAGE_PROVENANCE: ID de sessão ausente ou inválido');
  }
  return path.join(generatedImagesDir, sessions[0]);
}

/**
 * #16273: às vezes o Codex gera a imagem e termina sem copiá-la. Se a sessão
 * gerou exatamente uma, usa ela em vez de gastar outra; senão `false`.
 */
export function recoverSessionImage(png, stdout, generatedImagesDir = defaultGeneratedImagesDir()) {
  let dir;
  try { dir = sessionImagesDir(stdout, generatedImagesDir); } catch { return false; }
  const found = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.png')) : [];
  if (found.length !== 1) return false;
  fs.copyFileSync(path.join(dir, found[0]), png);
  return true;
}

export function verifySessionImage(png, stdout, generatedImagesDir = defaultGeneratedImagesDir()) {
  const dir = sessionImagesDir(stdout, generatedImagesDir);
  const bytes = fs.readFileSync(png);
  const matches = fs.existsSync(dir) && fs.readdirSync(dir, { withFileTypes: true }).some((entry) =>
    entry.isFile() && entry.name.endsWith('.png') && fs.readFileSync(path.join(dir, entry.name)).equals(bytes));
  if (!matches) throw new Error(`CODEX_IMAGE_PROVENANCE: ${OUT_NAME} não corresponde à sessão ${path.basename(dir)}`);
}

/** Gera a imagem; lança Error em qualquer falha. `run` injetável para teste.
 * #16273: `sd.raw_prompt` substitui o prompt montado (folhas de quadros têm instrução
 * própria) e `sd.max_aspect_mismatch` aperta a tolerância de proporção. */
export async function generateWithCodex(sd, outPath, userCfg = {}, run = defaultRun, generatedImagesDir) {
  const cfg = { ...DEFAULTS, ...userCfg };
  const refs = Array.isArray(sd.reference_images) ? sd.reference_images : [];
  for (const ref of refs) {
    if (!fs.existsSync(ref)) throw new Error(`REFERENCE_NOT_FOUND: imagem de referência ${ref} não existe`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-img-'));
  try {
    const r = await run(buildCodexArgs(cfg, refs), sd.raw_prompt ?? buildCodexPrompt(sd), tmp, cfg.timeout_seconds * 1000); // run pode ser async (#9097)
    const pngPath = path.join(tmp, OUT_NAME);
    // Preso num comando depois de gerar: a imagem da sessão ainda serve.
    const rescued = r.error?.code === 'ETIMEDOUT' && recoverSessionImage(pngPath, r.stdout, generatedImagesDir);
    if (r.error && r.error.code === 'ETIMEDOUT' && !rescued) throw new Error(`CODEX_TIMEOUT após ${cfg.timeout_seconds}s`);
    if (r.error && !rescued) throw new Error(`CODEX_SPAWN_FAILED: ${r.error.message}`);
    if (r.status !== 0 && !rescued) throw new Error(`CODEX_FAILED exit=${r.status}: ${String(r.stderr || r.stdout).slice(-500)}`);
    if (!fs.existsSync(pngPath) && !recoverSessionImage(pngPath, r.stdout, generatedImagesDir)) throw new Error(`NO_IMAGE_FILE: Codex terminou sem gravar ${OUT_NAME}`);
    verifySessionImage(pngPath, r.stdout, generatedImagesDir);
    const meta = await sharp(pngPath).metadata();
    const bad = checkAspect(meta.width, meta.height, sd.final_width, sd.final_height, undefined, sd.max_aspect_mismatch);
    if (bad) throw new Error(bad);
    let pipeline = sharp(pngPath);
    if (sd.final_width && sd.final_height) {
      pipeline = pipeline.resize(sd.final_width, sd.final_height, buildResizeOptions());
    }
    // Grava ao lado e renomeia: processo morto no meio não deixa JPEG parcial que a retomada tomaria por pronto.
    const partial = `${outPath}.parcial`;
    await pipeline.jpeg({ quality: 90 }).toFile(partial);
    fs.renameSync(partial, outPath);
  } finally {
    // #16273: no Windows o processo recém-morto ainda segura a pasta (EPERM). A
    // limpeza nunca pode esconder o erro real nem descartar imagem já gravada.
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (e) {
      console.error(`[aviso] pasta temporária do Codex não removida: ${e.message}`);
    }
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const modulePath = fileURLToPath(import.meta.url);
  if (path.resolve(process.argv[1]) === modulePath) return true;
  // #15026: caminho de invocação com symlink/junction — `import.meta.url` já
  // vem resolvido pelo Node, `process.argv[1]` não.
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(modulePath);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  let cli;
  try {
    cli = parseCliArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  const [promptPath, outPath] = cli.positional;
  if (!promptPath || !outPath) {
    console.error('Usage: node scripts/codex-image.js <promptJson> <outJpg> [prefix] [--ref IMG ...]');
    process.exit(2);
  }
  const appCfg = JSON.parse(fs.readFileSync('platform.config.json', 'utf8'));
  const sd = JSON.parse(fs.readFileSync(promptPath, 'utf8'));
  if (cli.refs.length) sd.reference_images = [...(Array.isArray(sd.reference_images) ? sd.reference_images : []), ...cli.refs];
  const t0 = Date.now();
  generateWithCodex(sd, outPath, appCfg.codex ?? {})
    .then(() => {
      process.stderr.write(`Codex pronto em ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
      console.log(outPath);
    })
    .catch((e) => { console.error(e.message); process.exit(1); });
}
