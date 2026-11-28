import { it } from 'node:test';
import assert from 'node:assert/strict';
import { isForeignRepoGhCommand, splitShellWords } from '../.claude/hooks/lib/gh-target-repo.mjs';
import { runsGhPrCreate } from '../.claude/hooks/lib/gh-pr-create-command.mjs';
// O hook não tem .d.mts; segue o import tipado de gh-pr-create-env-prefix-13550.test.ts.
const piiModulePath = new URL('../.claude/hooks/block-pr-create-pii-runtime-artifacts.mjs', import.meta.url).href;
const { isGhPrCreateCommand } = (await import(piiModulePath)) as {
  isGhPrCreateCommand: (command: unknown) => boolean;
};

const body = `gh pr create -R vjpixel/diaria-studio
Monitor de 27"; bash -c 'gh pr create'
-R contradictory/repo`;
it('resolves a foreign PR from -R while stdin message is opaque', () => {
  const cmd = `gh pr create -R vjpixel/edicao-video --body-file - <<'EOF'\n${body}\nEOF`;
  assert.equal(isForeignRepoGhCommand(cmd, '/unused', { execFn: () => 'https://github.com/vjpixel/diaria-studio.git' }), true);
  assert.equal(runsGhPrCreate(cmd), true);
  for (const flag of ['--repo vjpixel/edicao-video', '--repo=vjpixel/edicao-video', '']) {
    const variant = cmd.replace('-R vjpixel/edicao-video', flag);
    assert.equal(isForeignRepoGhCommand(variant, '/unused', { execFn: () => 'https://github.com/vjpixel/edicao-video.git' }), true);
  }
  assert.equal(splitShellWords(cmd).includes('contradictory/repo'), false);
});
it('does not guard issue creation or a file heredoc quoting PR commands', () => {
  for (const cmd of [
    `gh issue create --body-file - <<'EOF'\n${body}\nEOF`,
    `cat > /tmp/body.txt <<'EOF'\n${body}\nEOF\ngh issue create --body-file /tmp/body.txt`,
  ]) {
    assert.equal(runsGhPrCreate(cmd), false);
    assert.equal(isGhPrCreateCommand(cmd), false);
    assert.equal(runsGhPrCreate(`${cmd}\ngh pr create`), true);
  }
});
it('keeps shell consumers and unquoted expanding heredocs guarded', () => {
  assert.equal(runsGhPrCreate(`bash <<'EOF'\ngh pr create\nEOF`), true);
  assert.equal(runsGhPrCreate('gh issue create --body-file - <<EOF\n$(gh pr create)\nEOF'), true);
});

it('does not mistake a shell command quoted in issue text for a wrapper', () => {
  assert.equal(isGhPrCreateCommand(`gh issue create --body "bash -c 'gh pr create'"`), false);
  assert.equal(isGhPrCreateCommand(`bash --command="gh pr create"`), true);
});
