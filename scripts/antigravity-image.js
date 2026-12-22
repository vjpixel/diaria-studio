#!/usr/bin/env node
// Antigravity CLI autenticado pela assinatura Google (#16011), sem API paga.
import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { buildResizeOptions } from './gemini-image.js';
import { buildCodexPrompt, parseCliArgs, runWithTreeKill } from './codex-image.js';

export const DEFAULTS = { model: 'gemini-4-neon-low', timeout_seconds: 300 };
export const STRIPPED_ENV_VARS = [
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_API_KEY', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'CLOUDSDK_AUTH_ACCESS_TOKEN',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE', 'GEMINI_BASE_URL', 'GOOGLE_API_BASE_URL',
  'GEMINI_API_BASE_URL', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_VERTEX_BASE_URL',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY', 'OPENAI_BASE_URL',
];

export function sanitizedEnv(env) {
  const out = { ...env };
  for (const key of STRIPPED_ENV_VARS) delete out[key];
  return out;
}

export function buildAntigravityArgs(cfg, prompt) {
  return ['-p', prompt, '--model', cfg.model, '--mode', 'auto',
    '--dangerously-skip-permissions', '--output-format', 'json',
    // O agy lê duração Go: "300" sem unidade sai com exit 2 (#16125).
    '--print-timeout', `${cfg.timeout_seconds}s`];
}

export function parseAntigravityResult(stdout) {
  let result;
  try { result = JSON.parse(String(stdout)); }
  catch { throw new Error('ANTIGRAVITY_INVALID_JSON: saída não é JSON válido'); }
  if (result?.status !== 'SUCCESS') {
    throw new Error('ANTIGRAVITY_FAILED: status diferente de SUCCESS');
  }
  return result;
}

async function defaultRun(args, cwd, timeoutMs) {
  // Sem shell: o prompt é um argumento literal, inclusive no Windows.
  return runWithTreeKill('agy', args, { cwd, timeoutMs, env: sanitizedEnv(process.env) });
}

export async function generateWithAntigravity(sd, outPath, userCfg = {}, run = defaultRun) {
  const cfg = { ...DEFAULTS, ...userCfg };
  if (typeof cfg.model !== 'string' || !cfg.model.trim() ||
      !Number.isFinite(cfg.timeout_seconds) || cfg.timeout_seconds <= 0) {
    throw new Error('ANTIGRAVITY_INVALID_CONFIG: model e timeout_seconds positivo são obrigatórios');
  }
  const refs = Array.isArray(sd.reference_images) ? sd.reference_images : [];
  // A referência por caminho ainda precisa ser validada no Neo. Nunca produzir
  // silenciosamente uma imagem sem a referência exigida pelo caller.
  if (refs.length) throw new Error('ANTIGRAVITY_REFERENCE_UNVALIDATED: --ref/reference_images aguardam validação no Neo; use Codex');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-img-'));
  try {
    const prompt = buildCodexPrompt(sd).replace('built-in image generation tool', 'built-in image-generator / generate_image tool');
    const r = await run(buildAntigravityArgs(cfg, prompt), tmp, cfg.timeout_seconds * 1000);
    if (r.error?.code === 'ETIMEDOUT') throw new Error(`ANTIGRAVITY_TIMEOUT após ${cfg.timeout_seconds}s`);
    if (r.error) throw new Error(`ANTIGRAVITY_SPAWN_FAILED: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`ANTIGRAVITY_FAILED exit=${r.status}`);
    parseAntigravityResult(r.stdout);
    // Não interpretar caminhos na prosa de response: aceitar só o arquivo
    // solicitado no diretório exclusivo desta geração, nunca saída antiga.
    const png = path.join(tmp, 'image.png');
    if (!fs.existsSync(png)) throw new Error('NO_IMAGE_FILE: Antigravity terminou sem gravar image.png');
    const stat = fs.lstatSync(png);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('ANTIGRAVITY_INVALID_FILE: image.png deve ser arquivo regular');
    let pipeline = sharp(png);
    if (sd.final_width && sd.final_height) {
      pipeline = pipeline.resize(sd.final_width, sd.final_height, buildResizeOptions());
    }
    await pipeline.jpeg({ quality: 90 }).toFile(outPath);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const mainPath = process.argv[1];
if (mainPath && fs.realpathSync(mainPath) === fileURLToPath(import.meta.url)) {
  try {
    const { positional: [promptPath, outPath], refs } = parseCliArgs(process.argv.slice(2));
    if (!promptPath || !outPath) throw new Error('Usage: node scripts/antigravity-image.js <promptJson> <outJpg> [prefix] [--ref IMG ...]');
    const cfg = JSON.parse(fs.readFileSync('platform.config.json', 'utf8'));
    const sd = JSON.parse(fs.readFileSync(promptPath, 'utf8'));
    if (refs.length) sd.reference_images = [...(sd.reference_images ?? []), ...refs];
    await generateWithAntigravity(sd, outPath, cfg.antigravity ?? {});
    console.log(outPath);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
