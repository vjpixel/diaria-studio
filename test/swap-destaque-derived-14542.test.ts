import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readStage4CaptureState } from '../scripts/lib/stage4-capture-state.ts';

const staleFiles = ['04-pregate-summary.md', '.step-4-pregate.json', '.step-4-pregate-snapshot.json'];
for (const position of [1, 2, 3]) {
  it(`swap D${position}: invalida resumo, preserva captura exclusiva do D1 e lista pendências (#14542)`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'swap-derived-14542-'));
    const internal = join(dir, '_internal');
    try {
      mkdirSync(internal);
      writeFileSync(join(internal, '01-approved.json'), JSON.stringify({
        highlights: [1, 2, 3].map(rank => ({ rank, bucket: 'radar', url: `https://example.com/d${rank}`, title: `D${rank}` })),
        radar: [{ url: 'https://example.com/new', title: 'Novo destaque' }],
        runners_up: [], lancamento: [], use_melhor: [], video: [],
      }));
      for (const name of staleFiles) writeFileSync(join(internal, name), 'história antiga');
      writeFileSync(join(internal, 'stage4-capture-state.json'), JSON.stringify({
        whatsappUrl: 'https://example.com/d1', metaDescriptionSuggestion: 'Corpo do D1', capturedAt: null,
      }));
      const args = ['--edition', '261201', '--edition-dir', dir, '--promote', 'radar:0', '--demote', `d${position}`, '--drop'];
      const run = (extra: string[] = []) => JSON.parse(execFileSync(process.execPath,
        ['--import', 'tsx', resolve('scripts/swap-destaque.ts'), ...args, ...extra],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
      run(['--dry-run']);
      for (const name of staleFiles) assert.equal(readFileSync(join(internal, name), 'utf8'), 'história antiga');
      assert.equal(readStage4CaptureState(dir).metaDescriptionSuggestion, 'Corpo do D1');
      const result = run();
      for (const name of staleFiles) assert.equal(existsSync(join(internal, name)), false);
      const capture = readStage4CaptureState(dir);
      assert.equal(capture.whatsappUrl, position === 1 ? null : 'https://example.com/d1');
      assert.equal(capture.metaDescriptionSuggestion, position === 1 ? null : 'Corpo do D1');
      assert.deepEqual(result.next_steps, result.rerenders_needed);
      const steps = result.next_steps.join('\n');
      assert.ok(steps.includes(`d${position}:4x5 novo`));
      assert.match(steps, /TODOS os pairs/);
      assert.match(steps, /--input-json .*04-crop-review.json/);
      assert.match(steps, /WhatsApp e meta description/);
      assert.match(steps, /04-pregate-summary.md/);
      assert.ok(steps.indexOf('image-generate.ts') < steps.indexOf('Refazer image-crop-reviewer'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
