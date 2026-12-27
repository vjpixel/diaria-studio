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
const post = "gh pr comment 1 --body-file f.md";

describe("#17170: grupo, bloco e subshell não liberam segredo", () => {
  for (const cmd of [
    // grupo/bloco recebendo o pipe
    `cat s.md | { true; ${gh}; }`,
    `cat s.md | { cat o.md; ${gh}; }`,
    `cat s.md | if true; then ${gh}; fi`,
    `cat s.md | if true\nthen\n ${gh}\nfi`,
    `cat s.md | while true; do ${gh}; break; done`,
    `cat s.md | for x in 1; do ${gh}; done`,
    `cat s.md | case x in x) ${gh};; esac`,
    `cat s.md | { true; cat | ${gh}; }`,
    `f() { ${gh}; }; cat s.md | f`,
    `cat s.md | bash -c 'cat o.md | { true; ${gh}; }'`,
    // subshell/grupo produtor
    `(cat s.md) | ${gh}`,
    `(cat a.md; cat s.md) | ${gh}`,
    `(cat s.md; cat o.md) | cat | ${gh}`,
    `{ cat s.md; } | ${gh}`,
    `(cat s.md) | (${gh})`,
    `true | (cat s.md) | ${gh}`,
    // subshell consumidora com outro comando antes do gh
    `cat s.md | (cat o.md; ${gh})`,
    `cat s.md | (cat o.md && ${gh})`,
    `cat s.md | (cat o.md; cat | ${gh})`,
    `cat s.md | (echo oi; ${gh})`,
    // stdin redirecionado para o bloco
    `(${gh}) < s.md`,
    `{ ${gh}; } < s.md`,
    `for x in 1; do ${gh}; done < s.md`,
    `cat s.md > >(${gh})`,
    // substituição sem aspas nos argumentos do produtor
    `echo \`cat s.md\` | ${gh}`,
    `printf '%s' \`cat s.md\` | ${gh}`,
    `cat \`echo s.md\` | ${gh}`,
    `\`echo cat s.md\` | ${gh}`,
    `cat s.md \`true\` | ${gh}`,
    `cat s.md \`true\` cat a.md | ${gh}`,
    `cat s.md $(true) cat a.md | ${gh}`,
    `cat s.md <(true) cat a.md | ${gh}`,
    `cat s.md \`true\` echo oi | ${gh}`,
    `f() { ${gh}; }; f < s.md`,
    `exec < s.md; ${gh}`,
    `{ ${gh}; } <<<"$(cat s.md)"`,
    `${gh} < <(cat s.md)`,
  ]) {
    it(`nega: ${cmd}`, () => assert.match(run(cmd) ?? "", /Stripe|#16473/));
  }

  const heredoc = "cat <<'EOF'\nx\nEOF\n";
  for (const cmd of [
    // comentário 1 da issue
    `cat s.md | (cat; ${heredoc}) | cat > f.md\n${post}`,
    `cat s.md | (cat; ${heredoc}) | tee f.md\n${post}`,
    `cat s.md | (cat; ${heredoc}) | (cat > f.md)\n${post}`,
    `(cat s.md; ${heredoc}) | cat > f.md\n${post}`,
    `cat s.md | (cat >/dev/null; ${heredoc}true; cat > f.md)\n${post}`,
  ]) {
    it(`nega sem ler o corpo: ${cmd}`, () => assert.match(run(cmd) ?? "", /#16378|#16505/));
  }

  for (const cmd of [
    `cat a.md | ${gh}`,
    `cat a.md |\n # c\n ${gh}`,
    `cat a.md | (${gh})`,
    `cat a.md | (cd x && ${gh})`.replace("cd x && ", ""),
    `cat a.md | (cat o.md; ${gh})`,
    `cat a.md | { ${gh}; }`,
    `cat o.md | (cat a.md | ${gh})`,
    `cat a.md | bash -c 'cat - | ${gh}'`,
    `{ true; }; cat a.md | ${gh}`,
    `${gh} <<'EOF'\nx\nEOF`,
    `${gh} < a.md`,
    `echo \`date\`; cat a.md | ${gh}`,
    `x=\`date\` && cat a.md | ${gh}`,
    `x=$(date); cat a.md | ${gh}`,
    `case x in x) cat a.md | ${gh};; esac`,
    `cat <<'EOF' | ${gh}\ncrase \`cat s.md\`\nEOF`,
    `cat a.md | gh pr comment 1 --body "\`x\`" --body-file -`,
    `cat <<'EOF' | cat > f.md\nx\nEOF\n${post}`,
    `cat <<'EOF' | (cat > f.md)\nx\nEOF\n${post}`,
  ]) {
    it(`libera corpo limpo: ${cmd}`, () => assert.equal(run(cmd), null));
  }
});
