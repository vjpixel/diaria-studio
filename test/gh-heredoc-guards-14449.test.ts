// #14449 — dois casos de borda do tratamento de heredoc como dado (#14431):
// (1) `cat > F <<'EOF'` cujo F é executado depois não é dado; (2) a raiz do
// repo (cd real) para PII/typecheck não pode ler `gh pr create`/`cd` do corpo.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { withoutMessageHeredocs } from '../.claude/hooks/lib/gh-target-repo.mjs';
import { runsGhPrCreate } from '../.claude/hooks/lib/gh-pr-create-command.mjs';
// O hook não tem .d.mts; segue o import tipado de gh-heredoc-guards-14431.test.ts.
const piiModulePath = new URL('../.claude/hooks/block-pr-create-pii-runtime-artifacts.mjs', import.meta.url).href;
const { isGhPrCreateCommand, cdTargetFromCommand } = (await import(piiModulePath)) as {
  isGhPrCreateCommand: (command: unknown) => boolean;
  cdTargetFromCommand: (command: unknown, base: string, platform?: string) => string | null;
};

const script = `cat > /tmp/run.sh <<'EOF'\ngh pr create --title x --body y\nEOF`;

it('heredoc written to a file that is executed afterwards stays guarded', () => {
  for (const runner of [
    'bash /tmp/run.sh',
    'sh /tmp/run.sh',
    'source /tmp/run.sh',
    '. /tmp/run.sh',
    'sh < /tmp/run.sh',
    'bash </tmp/run.sh',
    'chmod +x /tmp/run.sh && /tmp/run.sh',
    'cd /tmp && bash run.sh',
    "bash '/tmp/run.sh'",
  ]) {
    const cmd = `${script}\n${runner}`;
    assert.equal(runsGhPrCreate(cmd), true, runner);
    assert.equal(isGhPrCreateCommand(cmd), true, runner);
  }
});

it('heredoc file used only as a message file is still data', () => {
  for (const consumer of [
    'gh issue create --body-file /tmp/run.sh',
    'gh issue create --body-file=/tmp/run.sh',
    'gh issue create -F /tmp/run.sh',
    'gh issue comment 1 --body-file "/tmp/run.sh"',
    'echo ok',
  ]) {
    const cmd = `${script}\n${consumer}`;
    assert.equal(runsGhPrCreate(cmd), false, consumer);
    assert.equal(isGhPrCreateCommand(cmd), false, consumer);
  }
});

it('withoutMessageHeredocs keeps the body when the file is read as a script', () => {
  assert.ok(withoutMessageHeredocs(`${script}\nbash /tmp/run.sh`).includes('gh pr create --title x'));
  assert.ok(!withoutMessageHeredocs(`${script}\ngh issue create -F /tmp/run.sh`).includes('gh pr create --title x'));
});

it('cdTargetFromCommand finds the real cd after a message heredoc', () => {
  const base = resolve('/base');
  const cmd = `cat > /tmp/b <<'EOF'\nabrir com gh pr create depois\ncd /fake\nEOF\ncd /wt && gh pr create --body-file /tmp/b`;
  assert.equal(cdTargetFromCommand(cmd, base, 'linux'), resolve('/wt'));
  // `cd x` só no corpo não é cd.
  const bodyCdOnly = `cat > /tmp/b <<'EOF'\ncd /fake\nEOF\ngh pr create --body-file /tmp/b`;
  assert.equal(cdTargetFromCommand(bodyCdOnly, base, 'linux'), null);
  const stdinBody = `cd /wt && gh pr create --body-file - <<'EOF'\ncd /fake\nEOF`;
  assert.equal(cdTargetFromCommand(stdinBody, base, 'linux'), resolve('/wt'));
});
