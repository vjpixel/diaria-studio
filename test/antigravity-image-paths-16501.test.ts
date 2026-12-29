import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
  buildAntigravityPrompt, generateWithAntigravity, readGeneratorImagePaths,
  // @ts-expect-error — módulo JS sem declaração de tipos
} from '../scripts/antigravity-image.js';

const sd = { positive: 'a lighthouse', negative: 'spirals', final_width: 160, final_height: 90 };
const brainOf = (home: string) => path.join(home, '.gemini', 'antigravity-cli', 'brain');

/** Registro no formato visto no agy em 29/12/2026: a chamada fica na conversa do subagente. */
function writeTranscript(home: string, args: Record<string, unknown>) {
  const logs = path.join(brainOf(home), 'sub-1', '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'transcript_full.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE' }),
    'linha cortada {',
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'generate_image', args: { Prompt: 'x', ...args } }] }),
  ].join('\n'));
}

async function generate(argsFor: (home: string, cwd: string) => Record<string, unknown> | null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-paths-'));
  const out = path.join(dir, 'out.jpg');
  try {
    await generateWithAntigravity(sd, out, {}, async (_args: string[], cwd: string, _ms: number, env: Record<string, string>) => {
      const home = env.USERPROFILE ?? env.HOME;
      const args = argsFor(home, cwd);
      if (args) writeTranscript(home, args);
      const conv = path.join(brainOf(home), 'conv-1');
      fs.mkdirSync(conv, { recursive: true });
      await sharp({ create: { width: 320, height: 180, channels: 3, background: 'red' } }).jpeg().toFile(path.join(conv, 'farol_1798525876969.jpg'));
      return { status: 0, stdout: '{"status":"SUCCESS"}' };
    });
    return fs.existsSync(out);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('#16501: ImagePaths do gerador', () => {
  it('arquivo de fora da execução: recusa a imagem com erro claro', async () => {
    const outside = path.join(os.homedir(), 'Pictures', 'isca.png');
    await assert.rejects(generate(() => ({ ImagePaths: [outside] })), /ANTIGRAVITY_FOREIGN_IMAGE.*isca\.png/);
    await assert.rejects(generate(() => ({ ImagePaths: outside })), /ANTIGRAVITY_FOREIGN_IMAGE/);
  });

  it('caminho com .. que sai da pasta, e a credencial copiada no HOME, também são recusados', async () => {
    await assert.rejects(generate((_h, cwd) => ({ ImagePaths: [path.join(cwd, '..', 'isca.png')] })), /ANTIGRAVITY_FOREIGN_IMAGE/);
    await assert.rejects(generate((_h, cwd) => ({ ImagePaths: [`${cwd}-vizinha${path.sep}isca.png`] })), /ANTIGRAVITY_FOREIGN_IMAGE/);
    await assert.rejects(generate((home) => ({ ImagePaths: [path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')] })), /ANTIGRAVITY_FOREIGN_IMAGE/);
  });

  it('referência copiada por nós e imagem da própria execução passam', async () => {
    assert.ok(await generate((_h, cwd) => ({ ImagePaths: [path.join(cwd, 'ref0.jpg')] })));
    assert.ok(await generate((home) => ({ ImagePaths: [path.join(brainOf(home), 'conv-1', 'farol_v2.jpg')] })));
  });

  it('sem ImagePaths passa; sem registro, passa com aviso', async (t) => {
    const warn = t.mock.method(console, 'error', () => {});
    assert.ok(await generate(() => ({})));
    assert.equal(warn.mock.callCount(), 0);
    assert.ok(await generate(() => null));
    assert.match(String(warn.mock.calls[0].arguments[0]), /ANTIGRAVITY_IMAGE_PATHS_UNVERIFIED/);
  });

  it('readGeneratorImagePaths: null sem registro', () => {
    assert.equal(readGeneratorImagePaths(path.join(os.tmpdir(), 'nao-existe-16501')), null);
  });
});

describe('#17596: uma imagem por chamada', () => {
  it('os dois prompts proíbem nova chamada para refazer ou comparar', () => {
    for (const extra of [{}, { raw_prompt: 'a storyboard sheet' }]) {
      const prompt = buildAntigravityPrompt({ ...sd, ...extra });
      assert.match(prompt, /single generate_image call in this whole task/);
      assert.match(prompt, /never call the tool again to retry, refine, compare or offer alternatives/);
    }
  });
});
