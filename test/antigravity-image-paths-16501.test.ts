import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import {
  buildAntigravityPrompt, generateWithAntigravity, readGeneratorImagePaths,
  // @ts-expect-error — módulo JS sem declaração de tipos
} from '../scripts/antigravity-image.js';

const sd = { positive: 'a lighthouse', negative: 'spirals', final_width: 160, final_height: 90 };
const brainOf = (home: string) => path.join(home, '.gemini', 'antigravity-cli', 'brain');

/**
 * Registro no formato de 13 chamadas reais (Zen, 29/12/2026, medição na #16501):
 * a chamada fica na conversa do subagente, em `tool_calls[].name` e `.args`.
 */
function writeTranscript(home: string, args: Record<string, unknown>, call: Record<string, unknown> = { args: { Prompt: 'x', ...args } }) {
  const logs = path.join(brainOf(home), 'sub-1', '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'transcript_full.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'generate_image', ...call }] }),
  ].join('\n'));
}

async function generate(argsFor: (home: string, cwd: string) => Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-paths-'));
  const out = path.join(dir, 'out.jpg');
  try {
    await generateWithAntigravity({ ...sd, ...extra }, out, {}, async (_args: string[], cwd: string, _ms: number, env: Record<string, string>) => {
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

  it('#18053: caminho de fora é recusado sem passar pelo realpath', async (t) => {
    const real = fs.realpathSync.native;
    const seen: string[] = [];
    t.mock.method(fs.realpathSync, 'native', (p: string) => { seen.push(String(p)); return real(p); });
    for (const p of [path.join(os.homedir(), 'Pictures', 'isca.png'), '//servidor/pasta/isca.png']) {
      await assert.rejects(generate(() => ({ ImagePaths: [p] })), /ANTIGRAVITY_FOREIGN_IMAGE/);
    }
    assert.ok(seen.length > 0, 'as raízes passam pelo realpath');
    assert.deepEqual(seen.filter((p) => /isca|servidor/.test(p)), []);
  });

  it('forma que não é caminho absoluto, URI de fora e valor que não é texto são recusados', async () => {
    const outside = pathToFileURL(path.join(os.homedir(), 'Pictures', 'isca.png')).href;
    for (const p of [outside, '~/Pictures/isca.png', '%USERPROFILE%\\isca.png', '["/isca.png"]', { path: '/isca.png' }]) {
      await assert.rejects(generate(() => ({ ImagePaths: [p] })), /ANTIGRAVITY_FOREIGN_IMAGE/, JSON.stringify(p));
    }
  });

  it('referência entregue no prompt (caminho ou file://) e imagem da própria execução passam', async (t) => {
    const warn = t.mock.method(console, 'error', () => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orig-'));
    try {
      const ref = path.join(dir, 'original.png');
      await sharp({ create: { width: 32, height: 32, channels: 3, background: 'blue' } }).png().toFile(ref);
      const extra = { reference_images: [ref] };
      const staged = (cwd: string) => {
        const file = path.join(cwd, 'ref0.jpg');
        assert.ok(fs.existsSync(file));
        return file;
      };
      assert.ok(await generate((_h, cwd) => ({ ImagePaths: [staged(cwd)] }), extra));
      assert.ok(await generate((_h, cwd) => ({ ImagePaths: [pathToFileURL(staged(cwd)).href] }), extra));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    assert.ok(await generate((home) => ({ ImagePaths: [path.join(brainOf(home), 'conv-1', 'farol_v2.jpg')] })));
    assert.ok(await generate(() => ({})));
    assert.ok(await generate(() => ({ ImagePaths: [''] })));
    assert.equal(warn.mock.callCount(), 0);
  });

  it('registro ausente, ilegível ou com argumento desconhecido: a imagem sai, com aviso', async (t) => {
    const warn = t.mock.method(console, 'error', () => {});
    const unreadable = (home: string) => {
      fs.mkdirSync(path.join(brainOf(home), 'sub-1', '.system_generated', 'logs', 'transcript_full.jsonl'), { recursive: true });
      return null;
    };
    for (const [i, argsFor] of [() => null, unreadable, () => ({ image_paths: ['/isca.png'] })].entries()) {
      assert.ok(await generate(argsFor));
      assert.equal(warn.mock.callCount(), i + 1);
      assert.match(String(warn.mock.calls[i].arguments[0]), /ANTIGRAVITY_IMAGE_PATHS_UNVERIFIED/);
    }
  });

  it('readGeneratorImagePaths: chamada sem `args` legível, ou conversa sem registro, é conferência parcial', () => {
    const calls = [{ arguments: { ImagePaths: ['/a.png'] } }, { args: null }, { args: '{"ImagePaths":["/a.png"]}' }, { args: ['/a.png'] }];
    for (const call of calls) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-log-'));
      try {
        writeTranscript(home, {}, call);
        assert.deepEqual(readGeneratorImagePaths(home), { used: [], calls: [], complete: false }, JSON.stringify(call));
      } finally { fs.rmSync(home, { recursive: true, force: true }); }
    }
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-log-'));
    try {
      writeTranscript(home, {});
      fs.mkdirSync(path.join(brainOf(home), 'pasta-que-nao-e-conversa'));
      assert.equal(readGeneratorImagePaths(home).complete, true);
      fs.mkdirSync(path.join(brainOf(home), '660d1588-fa65-4ad2-9447-582bb2cc3ae5'));
      assert.equal(readGeneratorImagePaths(home).complete, false);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('readGeneratorImagePaths: registro vazio de outra conversa é conferência parcial', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-log-'));
    try {
      writeTranscript(home, { ImagePaths: ['/a.png'] });
      const logs = path.join(brainOf(home), 'sub-2', '.system_generated', 'logs');
      fs.mkdirSync(logs, { recursive: true });
      fs.writeFileSync(path.join(logs, 'transcript_full.jsonl'), '');
      assert.equal(readGeneratorImagePaths(home).complete, false);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('readGeneratorImagePaths: linha cortada deixa a conferência parcial, sem perder os caminhos lidos', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-log-'));
    try {
      assert.deepEqual(readGeneratorImagePaths(home), { used: [], calls: [], complete: false });
      writeTranscript(home, { ImagePaths: ['/a.png'] });
      assert.deepEqual(readGeneratorImagePaths(home), { used: ['/a.png'], calls: [['/a.png']], complete: true });
      fs.appendFileSync(path.join(brainOf(home), 'sub-1', '.system_generated', 'logs', 'transcript_full.jsonl'), '\n{"tool_ca');
      assert.deepEqual(readGeneratorImagePaths(home), { used: ['/a.png'], calls: [['/a.png']], complete: false });
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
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
