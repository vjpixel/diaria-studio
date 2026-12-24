import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

function check(mode: string, scope = 'user', enabled = true) {
  const root = mkdtempSync(join(tmpdir(), 'plugin-16661-'));
  try {
    const project = join(root, 'project');
    const config = join(root, 'config');
    mkdirSync(join(project, '.claude/hooks'), { recursive: true });
    mkdirSync(join(config, 'plugins'), { recursive: true });
    mkdirSync(join(root, 'installed'));
    writeFileSync(join(project, '.claude/settings.json'), JSON.stringify({enabledPlugins: {'memelab@memelab': enabled}}));
    copyFileSync(resolve('.claude/hooks/session-start-plugin-check.mjs'), join(project, '.claude/hooks/check.mjs'));
    const registry = join(config, 'plugins/installed_plugins.json');
    if (mode === 'invalid') writeFileSync(registry, '{');
    else if (mode === 'unreadable') mkdirSync(registry);
    else if (mode !== 'absent') writeFileSync(registry, JSON.stringify({version: 2, plugins: {
      'memelab@memelab': mode === 'missing' ? [] : [{scope,
        projectPath: mode === 'other-project' ? root : project,
        installPath: join(root, mode === 'stale' ? 'gone' : 'installed')}]
    }}));
    const result = spawnSync(process.execPath, [join(project, '.claude/hooks/check.mjs')], {
      encoding: 'utf8', timeout: 5000, env: {...process.env, CLAUDE_CONFIG_DIR: config}
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.additionalContext : '';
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
test('hook is wired to SessionStart', () => {
  const settings = JSON.parse(readFileSync('.claude/settings.json', 'utf8'));
  assert.ok(settings.hooks.SessionStart.some((group: any) => group.hooks.some((hook: any) =>
    hook.command === 'node' && hook.args?.includes('${CLAUDE_PROJECT_DIR}/.claude/hooks/session-start-plugin-check.mjs'))));
});
