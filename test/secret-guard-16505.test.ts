import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluate, isGhPublishCommand } from "../.claude/hooks/block-gh-comment-secrets.mjs";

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
      {
        env: {},
        listDir: (d) =>
          Object.keys(files)
            .filter((f) => f.startsWith(norm(d)) && !f.slice(norm(d).length).includes("/"))
            .map((f) => f.slice(norm(d).length)),
      },
    );
}

const files = { "/w/a.md": "limpo", "/w/s.md": `x ${SECRET}` };

describe("#16505 item 1: echo/printf fora do início do segmento", () => {
  const run = disk(files);
  const body = '"$(cat a.md s.md)" | gh pr comment 1 --body-file -';
  for (const cmd of [
    `if true; then echo ${body}; fi`,
    `for x in 1; do echo ${body}; done`,
    `if false; then :; else printf %s ${body}; fi`,
    `! echo ${body}`,
    `time echo ${body}`,
    `A=1 echo ${body}`,
    `A="x y" B=2 printf %s ${body}`,
    `/usr/bin/printf %s ${body}`,
    `{ A=1 /bin/echo ${body}; }`,
    `case x in x) echo ${body};; esac`,
    `case "$v" in\n  a|b) printf %s ${body};;\nesac`,
    `sudo echo ${body}`,
    `sudo -u root echo ${body}`,
    `env printf %s ${body}`,
    `env -i A=1 /usr/bin/printf %s ${body}`,
  ]) {
    it(cmd, () => assert.match(run(cmd) ?? "", /Stripe/));
  }
  it("coproc echo é negado", () => assert.ok(run(`coproc echo ${body}`)));
});

describe("#16505: gh api com opções curtas agrupadas", () => {
  const run = disk(files);
  for (const cmd of [
    `gh api repos/o/r/issues/1/comments -if body=${SECRET}`,
    `gh api repos/o/r/issues/1/comments -ifbody=${SECRET}`,
    `gh api repos/o/r/issues/1 -iXPOST -H "x: ${SECRET}"`,
    "gh api repos/o/r/issues/1/comments -iF body=@s.md",
    "gh api repos/o/r/issues/1/comments -iFbody=@s.md",
    'B=$(cat s.md); gh api repos/o/r/issues/1/comments -if body="$B"',
  ]) {
    it(cmd, () => {
      assert.ok(isGhPublishCommand(cmd));
      assert.match(run(cmd) ?? "", /Stripe/);
    });
  }
  it("-i sozinho continua leitura", () => {
    assert.ok(!isGhPublishCommand("gh api -i repos/o/r/issues/1/comments"));
  });
});

describe("#16505 item 3: curinga com o nome literal existente", () => {
  const run = disk({ "/w/lit[1].md": "limpo", "/w/lit1.md": SECRET });
  for (const cmd of ["gh release create v1 lit[1].md", "gh pr comment 1 --body-file lit[1].md"]) {
    it(cmd, () => assert.match(run(cmd) ?? "", /Stripe/));
  }
  it("literal e casados limpos passam", () => {
    assert.equal(disk({ "/w/lit[1].md": "limpo", "/w/lit1.md": "limpo" })("gh release create v1 lit[1].md"), null);
  });
});

describe("#16505: heredoc só dispensa o arquivo que ele mesmo grava", () => {
  const run = disk({});
  const gh = "gh pr comment 1 --body-file /w/c.md";
  for (const cmd of [
    `cat <<'E'\nx\nE\ncp o.md /tmp/y; node g.js > /w/c.md; ${gh}`,
    `cat > /w/outro.md <<'E'\nx\nE\ngerar > /w/c.md && ${gh}`,
    `cat <<'E' > /w/c.md\nx\nE\ncat o.md >> /w/c.md; ${gh}`,
    `python3 - <<'E' > /w/c.md\nprint(1)\nE\n${gh}`,
    `cat o.md - <<'E' > /w/c.md\nx\nE\n${gh}`,
    `cat <<'E' | sed s/x/y/ > /w/c.md\nx\nE\n${gh}`,
    `cat <<< "$(cat o.md)" > /w/c.md; ${gh}`,
    `echo '> /w/c.md'; cat <<'E'\nx\nE\n${gh}`,
    `tee -a /w/c.md <<'E'\nx\nE\n${gh}`,
    // corpo que é só o operador não apaga o here-string real
    `cat <<<"$(cat o.md)" > /w/c.md; cat <<'E' >/dev/null\n<<<\nE\n${gh}`,
    `cat <<<"$(cat o.md)" > /w/c.md; cat <<'E' >/dev/null\n<\nE\n${gh}`,
  ]) {
    it(`nega: ${cmd}`, () => assert.match(run(cmd) ?? "", /#(?:16378|16505)/));
  }
  for (const cmd of [
    `cat > /w/c.md <<'E'\nx <<< y\nE\n${gh}`,
    `cat <<'E' > /w/c.md\nx\nE\n${gh}`,
    `tee /w/c.md <<'E' >/dev/null\nx\nE\n${gh}`,
    `cat <<'E' | tee /w/c.md\nx\nE\n${gh}`,
    `bash -c "cat > /w/c.md <<E\nx\nE\n"; ${gh}`,
  ]) {
    it(`aceita: ${cmd}`, () => assert.equal(run(cmd), null));
  }
});

describe("#16505: gh api com a opção colada ao valor", () => {
  const run = disk(files);
  for (const cmd of [
    `gh api repos/o/r/issues/1/comments -fbody=${SECRET}`,
    `gh api repos/o/r/issues/1/comments -f"body=${SECRET}"`,
    `gh api repos/o/r/issues/1 --method=PATCH -H "x: ${SECRET}"`,
    `gh api repos/o/r/issues/1 -X=POST -H "x: ${SECRET}"`,
    "gh api repos/o/r/issues/1/comments -Fbody=@s.md",
  ]) {
    it(cmd, () => {
      assert.ok(isGhPublishCommand(cmd));
      assert.match(run(cmd) ?? "", /Stripe/);
    });
  }
  it("leitura continua fora", () => {
    assert.ok(!isGhPublishCommand("gh api repos/o/r/issues/1/comments --method=GET --jq .body"));
  });
});
