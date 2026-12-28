import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFakeGh, fakeGhEnv, FAKE_GH_SKIP_WIN32 } from './_helpers/fake-gh.ts';
import { recordDispatch, recordMerge, mergeFindings, entries, isTerminalUnit, recordWaveEnd, updatePlan, isExpectedOpenPr } from '../scripts/plan-record-merge.ts';

const started = '2026-11-26T09:00:00Z';
const pull = { number: 90, headRefName: 'develop/fix-1-2', mergedAt: '2026-11-26T10:00:00Z' };
describe('develop wave lifecycle #14196', () => {
  for (const dict of [false, true]) it(`records every issue in a fused unit (dict=${dict}) without losing metadata`, () => {
    const a = { number: 1, status: 'pendente', note: 'editor' };
    const b = { number: 2, status: 'pendente' };
    const plan = { issues: dict ? { '1': a, '2': b, 'other/repo#1': { status: 'pendente' } } : [a, b] };
    recordDispatch(plan, ['1', '2'], pull.headRefName, '2', started);
    recordDispatch(plan, ['1', '2'], pull.headRefName, '2', '2026-11-26T09:30:00Z');
    const unit = entries(plan).filter(e => e.branch === pull.headRefName);
    assert.equal(unit.length, 2);
    assert.equal(unit[0].timeline?.started, started);
    assert.equal(mergeFindings(unit, pull).length, 2); // previous merged PR must block next Gate 2
    recordMerge(unit, pull, 'done');
    assert.deepEqual(mergeFindings(unit, pull), []);
    assert.equal(a.note, 'editor');
    assert.equal(a.status, 'mergeada');
    if (dict) assert.equal(entries(plan).find(e => e.ref === 'other/repo#1')?.status, 'pendente');
    recordMerge(unit, pull, 'done'); // replay preserves started
    assert.equal(unit[1].timeline?.started, started);
  });
  it('refuses unconfirmed merges, missing dispatch and invalid review', () => {
    assert.throws(() => recordMerge([], pull, 'done'));
    assert.throws(() => recordMerge([{ timeline: {} }], pull, 'done'));
    assert.throws(() => recordMerge([{ timeline: { started } }], { ...pull, mergedAt: null }, 'done'));
    assert.throws(() => recordMerge([{ timeline: { started } }], pull, ''));
  });
  it('detects incomplete terminal records and validates all refs before dispatch', () => {
    const row = { number: 1, status: 'mergeada', pr: 90, timeline: { started, merged: pull.mergedAt }, fleet_review: 'done' };
    assert.deepEqual(mergeFindings([row], pull), []);
    assert.equal(mergeFindings([{ ...row, timeline: { merged: pull.mergedAt } }], pull).length, 1);
    const plan = { issues: [{ number: 1, status: 'pendente' }] };
    assert.throws(() => recordDispatch(plan, ['1', '99'], 'branch', '1', started));
    assert.equal(entries(plan)[0].branch, undefined);
  });
});

import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
it('CLI detects an unrecorded merged PR, persists the cluster and fails closed on gh errors', { skip: FAKE_GH_SKIP_WIN32 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'plan-14196-'));
  try {
    const path = join(dir, 'plan.json');
    writeFileSync(path, JSON.stringify({ issues: { '1': { status: 'pendente', branch: pull.headRefName, timeline: { started } }, '2': { status: 'pendente', branch: pull.headRefName, timeline: { started } } }, untouched: 'keep' }));
    writeFakeGh(dir, `#!/usr/bin/env node\nif (process.env.TEST_GH_FAIL) process.exit(1);\nconst p = ${JSON.stringify(pull)};\nconsole.log(JSON.stringify(process.argv.includes('list') ? [p] : p));\n`);
    const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', resolve('scripts/plan-record-merge.ts'), ...args, '--plan', path], {
      encoding: 'utf8', env: fakeGhEnv(dir),
    });
    assert.equal(run('check').status, 1);
    assert.equal(run('--pr', '90', '--fleet-review', 'done').status, 0);
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(saved.issues['2'].pr, 90);
    assert.equal(saved.untouched, 'keep');
    assert.equal(run('check').status, 0);
    saved.issues['1'].wave = saved.issues['2'].wave = '2';
    writeFileSync(path, JSON.stringify(saved));
    assert.equal(run('check').status, 1); // closed wave without coordinator estimate
    saved.wave_checkpoints = { '2': '2026-11-26T10:01:00Z' };
    writeFileSync(path, JSON.stringify(saved));
    assert.equal(run('check').status, 0);
    writeFakeGh(dir, '#!/usr/bin/env node\nprocess.exit(1);\n');
    assert.equal(run('check').status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
it('develop calls lifecycle checkpoints at dispatch, merge, Gate 2 and wave end', () => {
  const skill = readFileSync('.claude/skills/diaria-develop/SKILL.md', 'utf8');
  for (const command of ['plan-record-merge.ts dispatch', 'plan-record-merge.ts --plan', 'plan-record-merge.ts check', 'plan-record-merge.ts wave-end']) {
    assert.ok(skill.includes(command), command);
  }
});
describe('PR #14205 review regressions', () => {
  it('ignores a PR merged on the same fixed branch before this unit was dispatched (P1)', () => {
    const old = { number: 40, headRefName: pull.headRefName, mergedAt: '2026-11-20T10:00:00Z' };
    const unit = [{ number: 1, status: 'pendente', branch: pull.headRefName, timeline: { started } }];
    assert.deepEqual(mergeFindings(unit, old), []);
    assert.equal(mergeFindings(unit, pull).length, 1);
    recordMerge(unit, pull, 'done');
    assert.deepEqual([old, pull].flatMap(p => mergeFindings(unit, p)), []);
    // An explicitly recorded PR is still checked even if older than the dispatch.
    assert.equal(mergeFindings([{ ...unit[0], pr: 40 }], old).length, 1);
    // Without timeline.started there is no cutoff: stay fail-closed.
    assert.equal(mergeFindings([{ number: 1, status: 'pendente' }], old).length, 1);
  });
  it('treats retida-para-editor and fechada-sem-merge as terminal (P2)', () => {
    for (const status of ['retida-para-editor', 'fechada-sem-merge', 'mergeada', 'pulada', 'draft-ci-vermelho', 'entregue-fora-de-codigo']) {
      assert.ok(isTerminalUnit({ status }), status);
    }
    assert.equal(isTerminalUnit({ status: 'em-voo' }), false);
    assert.equal(isTerminalUnit({}), false);
  });
  it('CLI: old merged PR on the branch does not block check; retida wave asks for wave-end', { skip: FAKE_GH_SKIP_WIN32 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-14205-'));
    try {
      const path = join(dir, 'plan.json');
      const old = { number: 40, headRefName: pull.headRefName, mergedAt: '2026-11-20T10:00:00Z' };
      writeFakeGh(dir, `#!/usr/bin/env node\nconst a = ${JSON.stringify([old, pull])};\nconst n = Number(process.argv[process.argv.indexOf('view') + 1]);\nconsole.log(JSON.stringify(process.argv.includes('list') ? a : a.find(p => p.number === n)));\n`);
      const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', resolve('scripts/plan-record-merge.ts'), ...args, '--plan', path], {
        encoding: 'utf8', env: fakeGhEnv(dir),
      });
      writeFileSync(path, JSON.stringify({ issues: { '1': { status: 'mergeada', pr: 90, branch: pull.headRefName, timeline: { started, merged: pull.mergedAt }, fleet_review: 'done' } } }));
      const ok = run('check');
      assert.equal(ok.status, 0, ok.stderr);
      writeFileSync(path, JSON.stringify({ issues: { '3': { status: 'retida-para-editor', wave: '2' } } }));
      const retained = run('check');
      assert.equal(retained.status, 1);
      assert.match(retained.stderr, /Onda 2 concluída sem checkpoint/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
describe('#14584 concurrent plan.json edits survive slow commands', () => {
  // What the coordinator wrote on 01/12 while wave-end ran: a status and new issues.
  const coordinatorEdit = (path: string) => {
    const live = JSON.parse(readFileSync(path, 'utf8'));
    live.issues['7'] = { status: 'pendente', note: 're-varredura' };
    live.issues['1'].note = 'status gravado pelo coordenador';
    writeFileSync(path, JSON.stringify(live));
  };
  const withPlan = (initial: unknown, fn: (path: string, dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-14584-'));
    try {
      const path = join(dir, 'plan.json');
      writeFileSync(path, JSON.stringify(initial));
      fn(path, dir);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  it('wave-end: an edit made while the usage estimate runs is kept', () => {
    withPlan({ issues: { '1': { status: 'mergeada', wave: '2' } }, wave_checkpoints: { '1': 'x' } }, path => {
      recordWaveEnd(path, '2', () => coordinatorEdit(path), () => '2026-12-01T19:00:00Z');
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      assert.deepEqual(saved.wave_checkpoints, { '1': 'x', '2': '2026-12-01T19:00:00Z' });
      assert.equal(saved.issues['7']?.note, 're-varredura');
      assert.equal(saved.issues['1'].note, 'status gravado pelo coordenador');
    });
  });
  it('#16586 wave-end: the checkpoint is on disk before the estimate and survives its failure', () => {
    withPlan({ issues: {} }, path => {
      let seen: unknown;
      assert.throws(() => recordWaveEnd(path, '2', () => {
        seen = JSON.parse(readFileSync(path, 'utf8')).wave_checkpoints;
        throw new Error('interrompido');
      }, () => '2026-12-01T19:00:00Z'), /interrompido/);
      assert.deepEqual(seen, { '2': '2026-12-01T19:00:00Z' });
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).wave_checkpoints, seen);
    });
  });
  it('updatePlan applies the mutation to the file as it is at write time', () => {
    withPlan({ issues: { '1': { status: 'pendente' } } }, path => {
      coordinatorEdit(path);
      updatePlan(path, p => { p.marker = 'ok'; });
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(saved.marker, 'ok');
      assert.equal(saved.issues['7']?.note, 're-varredura');
    });
  });
  it('CLI merge: an edit made while gh runs is kept', { skip: FAKE_GH_SKIP_WIN32 }, () => {
    withPlan({ issues: { '1': { status: 'pendente', branch: pull.headRefName, timeline: { started } } } }, (path, dir) => {
      // The fake gh plays the coordinator: it writes plan.json while the command waits on gh.
      writeFakeGh(dir, [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        `const p = ${JSON.stringify(path)};`,
        "const live = JSON.parse(fs.readFileSync(p, 'utf8'));",
        "live.issues['7'] = { status: 'pendente', note: 're-varredura' };",
        "live.issues['1'].note = 'status gravado pelo coordenador';",
        'fs.writeFileSync(p, JSON.stringify(live));',
        `console.log(JSON.stringify(${JSON.stringify(pull)}));`,
      ].join('\n') + '\n');
      const res = spawnSync(process.execPath, ['--import', 'tsx', resolve('scripts/plan-record-merge.ts'), '--pr', '90', '--fleet-review', 'done', '--plan', path], {
        encoding: 'utf8', env: fakeGhEnv(dir),
      });
      assert.equal(res.status, 0, res.stderr);
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(saved.issues['1'].status, 'mergeada');
      assert.equal(saved.issues['1'].note, 'status gravado pelo coordenador');
      assert.equal(saved.issues['7']?.note, 're-varredura');
    });
  });
});

describe('PR aberta gravada em unidade retida ou em draft (#17302)', () => {
  const open = { number: 90, headRefName: 'develop/fix-1', mergedAt: null, state: 'OPEN' };
  it('aceita só PR aberta em retida-para-editor e draft-ci-vermelho', () => {
    for (const status of ['retida-para-editor', 'draft-ci-vermelho']) {
      assert.equal(isExpectedOpenPr([{ number: 1, status, pr: 90 }], open), true, status);
      assert.equal(isExpectedOpenPr([{ number: 1, status, pr: 90 }], { ...open, state: 'CLOSED' }), false, status);
      assert.equal(isExpectedOpenPr([{ number: 1, status, pr: 90 }, { number: 2, status: 'mergeada', pr: 90 }], open), false);
    }
    assert.equal(isExpectedOpenPr([{ number: 1, status: 'pulada', motivo: 'pr-em-voo', orphan_action: 'editor', pr: 90 }], open), true);
    assert.equal(isExpectedOpenPr([{ number: 1, status: 'pulada', motivo: 'pr-em-voo', orphan_action: 'despachar-fixer', pr: 90 }], open), true);
    assert.equal(isExpectedOpenPr([{ number: 1, status: 'pulada', motivo: 'decisao-adiada', pr: 90 }], open), false);
    for (const status of ['mergeada', 'pendente', undefined]) {
      assert.equal(isExpectedOpenPr([{ number: 1, status, pr: 90 }], open), false, String(status));
    }
  });
  it('CLI check e wave-end: retida passa, mergeada com PR aberta reprova', { skip: FAKE_GH_SKIP_WIN32 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-17302-'));
    try {
      const path = join(dir, 'plan.json');
      writeFakeGh(dir, `#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.includes('list') ? [] : ${JSON.stringify(open)}));\n`);
      const run = (status: string, ...args: string[]) => {
        writeFileSync(path, JSON.stringify({ issues: { '1': { status, pr: 90, branch: open.headRefName, wave: '1', timeline: { started } } }, wave_checkpoints: { '1': started } }));
        return spawnSync(process.execPath, ['--import', 'tsx', resolve('scripts/plan-record-merge.ts'), ...args, '--plan', path], { encoding: 'utf8', env: fakeGhEnv(dir) });
      };
      for (const status of ['retida-para-editor', 'draft-ci-vermelho']) {
        const res = run(status, 'check');
        assert.equal(res.status, 0, res.stderr);
        // wave-end segue até a estimativa de tokens, que não tem transcript aqui: o que importa é não parar na PR.
        assert.doesNotMatch(run(status, 'wave-end', '--wave', '1').stderr, /mas não mergeou/);
      }
      for (const args of [['check'], ['wave-end', '--wave', '1']]) {
        const res = run('mergeada', ...args);
        assert.equal(res.status, 1);
        assert.match(res.stderr, /mas não mergeou/);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// Forma do `gh` falso: `gh pr view --json number,headRefName,mergedAt,state`, conferida na PR #17486.
describe('#17438 ensaio: a rodada assume PR aberta de pr-em-voo sem tirar o pr', () => {
  it('check antes e depois do dispatch, e merge registrado ao fim', { skip: FAKE_GH_SKIP_WIN32 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-17438-'));
    try {
      const path = join(dir, 'plan.json');
      const branch = 'overnight/fix-17409-x';
      const fake = (pr: Record<string, unknown>) => writeFakeGh(dir, `#!/usr/bin/env node\nconst p = ${JSON.stringify(pr)};\nconsole.log(JSON.stringify(process.argv.includes('list') ? (p.mergedAt ? [p] : []) : p));\n`);
      const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', resolve('scripts/plan-record-merge.ts'), ...args, '--plan', path], { encoding: 'utf8', env: fakeGhEnv(dir) });
      for (const orphan_action of ['merge-via-gate2', 'despachar-fixer']) {
        fake({ number: 17411, headRefName: branch, mergedAt: null, state: 'OPEN' });
        writeFileSync(path, JSON.stringify({ issues: { '17409': { status: 'pulada', motivo: 'pr-em-voo', orphan_action, pr: 17411 } } }));
        assert.equal(run('check').status, 0);
        const dispatch = run('dispatch', '--issues', '17409', '--branch', branch, '--wave', 'ensaio');
        assert.equal(dispatch.status, 0, dispatch.stderr);
        const check = run('check');
        assert.equal(check.status, 0, check.stderr);
        assert.match(run('wave-end', '--wave', 'ensaio').stderr, /unidade em voo/);
        fake({ number: 17411, headRefName: branch, mergedAt: '2999-01-01T00:00:00Z', state: 'MERGED' });
        assert.match(run('check').stderr, /mergeada sem registro completo/);
        const merge = run('--pr', '17411', '--fleet-review', 'done');
        assert.equal(merge.status, 0, merge.stderr);
        assert.equal(JSON.parse(readFileSync(path, 'utf8')).issues['17409'].status, 'mergeada');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
