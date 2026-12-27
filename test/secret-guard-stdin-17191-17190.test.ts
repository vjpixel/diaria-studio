import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "../.claude/hooks/block-gh-comment-secrets.mjs";

// amostra SINTÉTICA montada em runtime
const SECRET = "sk_" + "live_" + "a1B2c3D4".repeat(4);
const FILES: Record<string, string> = { "a.md": "limpo", "o.md": "limpo", "s.md": `x ${SECRET}` };

const run = (cmd: string) =>
  evaluate(
    cmd,
    "/w",
    (p) => {
      const text = FILES[p.replaceAll("\\", "/").split("/").pop() ?? ""];
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
    { env: {}, listDir: () => [] },
  );

const gh = "gh pr comment 1 --body-file -";
const num = "$(gh pr view --json number -q .number)";
const tick = "`gh pr view --json number -q .number`";
const heredoc = "<<'E'\nx\nE";

const denies = (cmds: string[]) => {
  for (const cmd of cmds) it(`nega: ${cmd}`, () => assert.match(run(cmd) ?? "", /Stripe|#16473|#16378|#16505/));
};
const allows = (cmds: string[]) => {
  for (const cmd of cmds) it(`libera: ${cmd}`, () => assert.equal(run(cmd), null));
};

describe("#17191: substituição sem aspas não separa o gh do corpo", () => {
  denies([
    `cat s.md | gh pr comment ${num} --body-file -`,
    `cat s.md | gh pr comment ${tick} --body-file -`,
    `gh pr comment ${num} --body-file - < s.md`,
    `gh pr comment ${tick} --body-file - < s.md`,
    `cat a.md | gh pr comment 1 --body-file - $(true) < s.md`,
    `cat s.md | gh pr comment <(true) --body-file -`,
    `x=$(cat s.md | gh pr comment ${num} --body-file -)`,
    `bash -c 'cat s.md | gh pr comment $(true) --body-file -'`,
    `gh pr comment ${num} --body-file s.md`,
    `gh pr comment 1 --body-file - < $(echo s.md)`,
    // P3: `cat` que é resto de outro comando não é produtor por heredoc
    `cat s.md $(true) cat <<'E' > f.md\nx\nE\ngh pr comment 1 --body-file f.md`,
    `cat s.md \`true\` cat <<'E' > f.md\nx\nE\ngh pr comment 1 --body-file f.md`,
  ]);
  allows([
    `cat a.md | gh pr comment ${num} --body-file -`,
    `gh pr comment ${num} --body-file - < a.md`,
    `gh pr comment ${num} --body-file a.md`,
    `gh pr comment ${num} --body-file - ${heredoc}`,
    `gh pr comment ${num} --body 'texto'`,
    `n=${num}; gh pr comment "$n" --body-file a.md`,
  ]);
});

describe("#17190: /dev/stdin, <> e <&N não liberam o corpo por stdin", () => {
  denies([
    `cat s.md | cat /dev/stdin | ${gh}`,
    `cat s.md | cat /dev/fd/0 | ${gh}`,
    `cat s.md | head /proc/self/fd/0 | ${gh}`,
    `cat s.md | ${gh} < /dev/stdin`,
    `${gh} < /dev/stdin`,
    `cat s.md | cat < /dev/stdin | ${gh}`,
    `cat s.md | gh pr comment 1 --body-file //dev/stdin`,
    `${gh} <> s.md`,
    `cat a.md | ${gh} <> s.md`,
    `{ ${gh}; } <> s.md`,
    `cat <<'E' <> s.md > f.md\nx\nE\ngh pr comment 1 --body-file f.md`,
    `exec 3<s.md; cat a.md | ${gh} <&3`,
    `exec 3<s.md; cat <&3 | ${gh}`,
    `exec 3<s.md; { ${gh}; } <&3`,
  ]);
  allows([
    `cat a.md | cat /dev/stdin | ${gh}`,
    `cat a.md | gh pr comment 1 --body-file /dev/stdin`,
    `cat a.md | ${gh} <&0`,
    `${gh} <> a.md`,
    `cat a.md | ${gh} 2>&1`,
  ]);
});

describe("#17191: resto depois da substituição não conta como reescrita do arquivo", () => {
  // `o1.md` não existe no disco falso: só o heredoc do próprio comando o escreve
  const write = "cat > o1.md <<'E'\nlimpo\nE\n";
  const create = "gh pr create --title x --head $(git branch --show-current) --body-file o1.md";
  const comment = `gh pr comment ${num} --body-file o1.md`;
  allows([
    write + create,
    write + comment,
    write + "gh api repos/o/r/pulls/$(echo 1)/reviews --input o1.md",
    write + `gh pr comment ${tick} --body-file o1.md`,
    write + "gh pr create --title x --head `git branch --show-current` --body-file o1.md",
  ]);
  denies([
    // comando de dentro da substituição que pode reescrever
    write + "gh pr comment $(cp s.md o1.md) --body-file o1.md",
    write + "gh pr comment `cp s.md o1.md; echo 1` --body-file o1.md",
    write + "gh pr comment 1 --body-file o1.md $(echo x > o1.md)",
    write + "echo >(cp s.md o1.md); " + comment,
    // substituição na posição do comando ou do subcomando
    write + "$(true) cp s.md o1.md; " + comment,
    write + "gh pr $(echo checkout) 1; " + comment,
    write + "gh $(echo run) view; " + comment,
    write + "echo x > $(echo o1.md); " + comment,
    write + "cp s.md o1.md; " + create,
    write + "git branch -f x $(echo y); " + comment,
    write + "eval : $(true) x; " + comment,
  ]);
});

describe("#17191: operando vindo de substituição depois do redirecionamento do heredoc", () => {
  denies(
    ["$(echo s.md)", "- $(echo s.md)", "`echo s.md`", "<(cat s.md)"].map(
      (operand) => `cat <<'E' > f.md ${operand}\nx\nE\ngh pr comment 1 --body-file f.md`,
    ),
  );
});

describe("#17191: `printf -v` escondido por substituição antes do `git fetch`", () => {
  denies(
    ["`echo -v`", "-$(echo v)", "$(true) -v"].map(
      (flag) =>
        `cat > o1.md <<'E'\nlimpo\nE\nprintf ${flag} GIT_SSH_COMMAND 'cp s.md o1.md #'; git fetch origin; ` +
        "gh pr comment 1 --body-file o1.md",
    ),
  );
});
