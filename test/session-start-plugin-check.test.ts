import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

type Options = {
  local?: string; rootLocal?: string; worktree?: 'absolute' | 'relative'; raw?: boolean;
  linked?: boolean; brokenSettings?: boolean; id?: string;
};

function check(mode: string, scope = 'user', enabled = true, options: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'plugin-16661-'));
  try {
    const main = join(root, 'project');
    const project = options.worktree ? join(root, 'worktree') : main;
    const config = join(root, 'config');
    mkdirSync(join(project, '.claude/hooks'), { recursive: true });
    mkdirSync(join(config, 'plugins'), { recursive: true });
    mkdirSync(join(root, 'installed'));
    if (options.worktree) {
      const gitDir = join(main, '.git/worktrees/wt');
      mkdirSync(gitDir, { recursive: true });
      // O git grava o gitdir com barra normal também no Windows.
      const pointer = options.worktree === 'relative' ? '../project/.git/worktrees/wt' : gitDir.replaceAll('\\', '/');
      writeFileSync(join(project, '.git'), `gitdir: ${pointer}\n`);
    }
    if (options.local !== undefined) writeFileSync(join(project, '.claude/settings.local.json'), options.local);
    if (options.rootLocal !== undefined) {
      mkdirSync(join(main, '.claude'), { recursive: true });
      writeFileSync(join(main, '.claude/settings.local.json'), options.rootLocal);
    }
    let registeredPath = main;
    if (options.linked) {
      registeredPath = join(root, 'link');
      symlinkSync(main, registeredPath, 'junction'); // junction dispensa privilégio no Windows
    }
    const id = options.id ?? 'memelab@memelab';
    writeFileSync(join(project, '.claude/settings.json'),
      options.brokenSettings ? '{' : JSON.stringify({enabledPlugins: {[id]: enabled}}));
    copyFileSync(resolve('.claude/hooks/session-start-plugin-check.mjs'), join(project, '.claude/hooks/check.mjs'));
    mkdirSync(join(project, '.claude/hooks/lib'), { recursive: true });
    copyFileSync(resolve('.claude/hooks/lib/hook-failure-warning.mjs'), join(project, '.claude/hooks/lib/hook-failure-warning.mjs'));
    const registry = join(config, 'plugins/installed_plugins.json');
    if (mode === 'invalid') writeFileSync(registry, '{');
    else if (mode === 'unreadable') mkdirSync(registry);
    else if (mode !== 'absent') writeFileSync(registry, JSON.stringify({version: 2, plugins: {
      'memelab@memelab': mode === 'missing' ? [] : [{scope,
        projectPath: mode === 'other-project' ? root : registeredPath,
        installPath: join(root, mode === 'stale' ? 'gone' : 'installed')}]
    }}));
    const result = spawnSync(process.execPath, [join(project, '.claude/hooks/check.mjs')], {
      encoding: 'utf8', timeout: 5000, env: {...process.env, CLAUDE_CONFIG_DIR: config}
    });
    assert.equal(result.status, 0, result.stderr);
    if (options.brokenSettings) assert.match(result.stderr, /conferência não feita/);
    else assert.equal(result.stderr, '');
    if (!result.stdout) return '';
    return options.raw ? result.stdout : JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  } finally { rmSync(root, {recursive: true, force: true}); }
}

test('enabled missing plugin warns with install command; disabled is silent', () => {
  assert.match(check('missing'), /claude plugin install "memelab@memelab" --scope user/);
  assert.equal(check('missing', 'user', false), '');
});
test('installed user, project and local plugins stay silent', () => {
  for (const scope of ['user', 'project', 'local']) assert.equal(check('installed', scope), '');
});
test('other project and stale installation do not count as installed', () => {
  assert.match(check('other-project', 'project'), /Plugin habilitado e ausente/);
  assert.match(check('stale'), /Plugin habilitado e ausente/);
});
test('missing, malformed and unreadable registry never crash or claim verified', () => {
  for (const mode of ['absent', 'invalid', 'unreadable']) assert.match(check(mode), /Não foi possível conferir/);
});
test('project-scope install of the main checkout counts inside its worktrees', () => {
  for (const worktree of ['absolute', 'relative'] as const) {
    for (const scope of ['project', 'local']) assert.equal(check('installed', scope, true, { worktree }), '');
    assert.match(check('other-project', 'project', true, { worktree }), /Plugin habilitado e ausente/);
  }
});
test('local settings override enabledPlugins per key and fail soft', () => {
  const local = (enabledPlugins: Record<string, boolean>) => ({ local: JSON.stringify({ enabledPlugins }) });
  assert.equal(check('missing', 'user', true, local({ 'memelab@memelab': false })), '');
  assert.match(check('missing', 'user', false, local({ 'memelab@memelab': true })), /memelab@memelab/);
  assert.match(check('missing', 'user', true, local({ 'other@market': false })), /memelab@memelab/);
  assert.match(check('missing', 'user', true, { local: '{' }), /memelab@memelab/);
});
// No Windows o Claude Code não usa o settings local da raiz principal.
test('main checkout local settings apply inside a worktree', { skip: process.platform === 'win32' }, () => {
  const off = JSON.stringify({ enabledPlugins: { 'memelab@memelab': false } });
  const on = JSON.stringify({ enabledPlugins: { 'memelab@memelab': true } });
  const worktree = 'absolute' as const;
  assert.equal(check('missing', 'user', true, { worktree, rootLocal: off }), '');
  assert.equal(check('missing', 'user', true, { worktree, local: on, rootLocal: off }), '');
  assert.match(check('missing', 'user', false, { worktree, rootLocal: on }), /memelab@memelab/);
});
test('symlinked project path still counts as this project', () => {
  assert.equal(check('installed', 'project', true, { linked: true }), '');
});
test('only the optional plugin is labelled optional', () => {
  assert.match(check('missing', 'user', true, { id: 'pr-review-toolkit@claude-plugins-official' }), /\(opcional\)/);
  assert.doesNotMatch(check('missing'), /\(opcional\)/);
});
test('unreadable project settings warns the editor and exits 0', () => {
  const output = JSON.parse(check('missing', 'user', true, { brokenSettings: true, raw: true }));
  assert.match(output.systemMessage, /Não foi possível conferir os plugins habilitados/);
  assert.equal(output.hookSpecificOutput.additionalContext, output.systemMessage);
});
test('warning reaches the editor via systemMessage, stated as fact', () => {
  for (const mode of ['missing', 'absent']) {
    const output = JSON.parse(check(mode, 'user', true, { raw: true }));
    assert.equal(output.systemMessage, output.hookSpecificOutput.additionalContext);
    assert.match(output.systemMessage, /O editor pode/);
  }
});
test('hook is wired to SessionStart', () => {
  const settings = JSON.parse(readFileSync('.claude/settings.json', 'utf8'));
  assert.ok(settings.hooks.SessionStart.some((group: any) => group.hooks.some((hook: any) =>
    hook.command === 'node' && hook.args?.includes('${CLAUDE_PROJECT_DIR}/.claude/hooks/session-start-plugin-check.mjs'))));
});
