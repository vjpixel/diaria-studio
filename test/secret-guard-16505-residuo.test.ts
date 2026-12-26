import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "../.claude/hooks/block-gh-comment-secrets.mjs";

// amostra SINTÉTICA montada em runtime
const SECRET = "sk_" + "live_" + "a1B2c3D4".repeat(4);

/** Disco falso: só os arquivos dados, todos sob `/w`. */
function disk(files: Record<string, string>) {
  const norm = (p: string) => p.replaceAll("\\", "/").replace(/^[A-Za-z]:/, "");
  return (cmd: string) =>
    evaluate(
      cmd,
      "/w",
      (p) => {
        const text = files[norm(p)];
        if (text === undefined) throw new Error("ENOENT");
        return text;
      },
      { env: {}, listDir: () => [] },
    );
}

const run = disk({ "/w/a.md": "limpo", "/w/s.md": `x ${SECRET}`, "/w/c.md": "limpo" });
const gh = "gh pr comment 1 --body-file -";

describe("#16505 item 2: só o echo do pipe que alimenta o gh conta", () => {
  for (const cmd of [
    `echo "$(cat nao.log)"; echo oi | ${gh}`,
    `echo "$(cat a.md nao.log)" && echo oi | ${gh}`,
    `echo oi | ${gh}; printf %s "$(cat nao.log)"`,
    `printf %s "$(cat nao.log)" >/dev/null 2>&1; echo "$(cat a.md)" | cat | ${gh}`,
  ]) {
    it(`libera: ${cmd}`, () => assert.equal(run(cmd), null));
    // o mesmo formato com o segredo no pipe continua barrado
    const leak = cmd.replace(/echo (?:oi|"\$\(cat a\.md\)")(?= \|)/, 'echo "$(cat a.md s.md)"');
    it(`nega: ${leak}`, () => assert.match(run(leak) ?? "", /Stripe/));
  }

  it("vizinho de um arquivo com segredo continua negado", () => {
    assert.match(run(`echo "$(cat s.md)"; echo oi | ${gh}`) ?? "", /Stripe/);
  });

  // a saída do outro echo pode chegar ao gh: continua contando todos
  const all = '"$(cat a.md s.md)"';
  for (const cmd of [
    `echo ${all} > c.md; echo "$(cat c.md)" | ${gh}`,
    `echo ${all} >> c.md; echo "$(cat c.md)" | ${gh}`,
    `echo ${all} | tee c.md; echo "$(cat c.md)" | ${gh}`,
    `printf -v X %s ${all}; echo "$X" | ${gh}`,
    `for x in 1; do echo ${all}; echo oi | ${gh}; done`,
    `bash -c 'echo ${all}; echo oi | ${gh}'`,
    `echo ${all}; echo oi | bash -c '${gh}'`,
    `exec > c.md; echo ${all}; echo "$(cat c.md)" | ${gh}`,
  ]) {
    it(`nega: ${cmd}`, () => assert.ok(run(cmd)));
  }
});

describe("#16505: set -e, jq e git fetch ao lado do heredoc", () => {
  const post = "gh pr comment 1 --body-file c.md";
  const write = (body: string) => `cat <<'E' > c.md\n${body}\nE`;
  for (const extra of ["set -e", "set -euo pipefail", "jq -r .a a.json", "git fetch", "git fetch -q origin master"]) {
    it(`libera: ${extra}`, () => assert.equal(run(`${extra}; ${write("texto")}\n${post}`), null));
    it(`segredo no heredoc segue negado: ${extra}`, () => {
      assert.match(run(`${extra}; ${write(SECRET)}\n${post}`) ?? "", /Stripe/);
    });
    it(`segredo já no arquivo segue negado: ${extra}`, () => {
      assert.match(disk({ "/w/c.md": SECRET })(`${extra}; ${write("texto")}\n${post}`) ?? "", /Stripe/);
    });
  }
  for (const extra of [
    "set -C",
    "set -o noclobber",
    "jq -r .a a.json > c.md",
    "jq -n x | sponge c.md",
    "git fetch --upload-pack='cp s.md c.md' .",
    "git fetch 'ext::sh -c x'",
    "git pull",
    "git -C . fetch",
    'echo "$(cp s.md c.md)"',
  ]) {
    it(`nega: ${extra}`, () => assert.match(run(`${write("texto")}\n${extra}; ${post}`) ?? "", /#16505/));
  }
});

describe("#16505: regressões do review da PR #17154", () => {
  const all = '"$(cat a.md s.md)"';
  for (const cmd of [
    `echo ${all} <&- | ${gh}`,
    `echo ${all} 0<&0 | ${gh}`,
    `echo ${all} <&- | cat | ${gh}`,
    `echo ${all} >&2x.md; echo "$(cat 2x.md)" | ${gh}`,
    `echo ${all} >&-x.md; echo "$(cat -- -x.md)" | ${gh}`,
    `echo ${all} >&2"x.md"; echo "$(cat 2x.md)" | ${gh}`,
    `printf -v X %s ${all}; echo oi | gh issue create --title "$X" --body-file -`,
    `echo ${all} >/dev/null; echo oi | gh issue create --title "$_" --body-file -`,
    `printf -v X %s ${all}; echo "$(declare -p X)" | ${gh}`,
    `echo ${all} >/dev/null; echo "$(declare -p _)" | ${gh}`,
  ]) {
    it(`nega: ${cmd}`, () => assert.match(run(cmd) ?? "", /Stripe/));
  }

  const heredoc = "cat <<'E' > c-1234.md\ntexto\nE";
  const post = "gh pr comment 1 --body-file c-1234.md";
  for (const fetch of [
    "GIT_SSH_COMMAND='cp s.md c-1234.md' git fetch origin",
    "env GIT_SSH_COMMAND='cp s.md c-1234.md' git fetch origin",
    "GIT_SSH_COMMAND='cp s.md c-1234.md'; git fetch origin",
  ]) {
    it(`nega: ${fetch}`, () => assert.match(run(`${heredoc}\n${fetch}; ${post}`) ?? "", /#16505/));
  }
});
