/**
 * #16227: o guard do merge recusava quebra de linha real no `--body` e mandava
 * usar `\n` literal, que o gh grava como dois caracteres: o commit do squash
 * saía numa linha só e sem trailer. A forma aceita agora é
 * `--body-file <caminho literal absoluto>`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const repo = await import("../.claude/hooks/lib/gh-target-repo.mjs");
const secrets = await import("../.claude/hooks/block-gh-comment-secrets.mjs");

const SHA = "0123456789abcdef0123456789abcdef01234567";
const STUDIO = "vjpixel/diaria-studio";
const DESIGN = "vjpixel/diaria-design";
const FILE = "/tmp/claude-1000/s/1/scratchpad/merge-body-16227.md";
const BASE = `gh pr merge 5 --squash --match-head-commit ${SHA} --subject "fix: x (#16227)"`;

describe("parseStrictMerge aceita --body-file com caminho literal (#16227)", () => {
  it("formas aceitas", () => {
    for (const [cmd, slug] of [
      [`${BASE} --body-file ${FILE}`, null],
      [`${BASE} --body-file=${FILE}`, null],
      [`${BASE} --body-file C:/Users/x/AppData/Local/Temp/m-16227.md`, null],
      [`${BASE} --body-file ${FILE} -R ${DESIGN} 2>&1 | tail -5`, DESIGN],
    ] as const) {
      assert.deepEqual(repo.parseStrictMerge(cmd), { repo: slug, pr: 5, cd: null }, cmd);
    }
  });

  it("variações que seguem recusadas", () => {
    for (const cmd of [
      `${BASE} --body-file`,
      `${BASE} --body-file=`,
      `${BASE} --body-file -`,
      `${BASE} --body-file=-`,
      `${BASE} --body-file body.md`,
      `${BASE} --body-file ./body.md`,
      `${BASE} --body-file ~/body.md`,
      `${BASE} --body-file $F`,
      `${BASE} --body-file /tmp/$F.md`,
      `${BASE} --body-file /tmp/b-$RANDOM.md`,
      `${BASE} --body-file /tmp/\`id\`.md`,
      `${BASE} --body-file "${FILE}"`,
      `${BASE} --body-file C:\\tmp\\b.md`,
      `${BASE} --body-file /tmp/a*.md`,
      `${BASE} --body-file <(echo x)`,
      `${BASE} --body-file ${FILE};gh pr merge 6`,
      `${BASE} --body-file ${FILE} && gh pr merge 6`,
      `${BASE} --body-file ${FILE} --body-file ${FILE}`,
      `${BASE} -F ${FILE}`,
      `${BASE}\n--body-file ${FILE}`,
      // o resto da whitelist continua valendo
      `gh pr merge --squash --body-file ${FILE}`,
      `gh pr merge $N --squash --body-file ${FILE}`,
      `gh pr merge 5 --squash --match-head-commit $H --body-file ${FILE}`,
    ]) {
      assert.equal(repo.parseStrictMerge(cmd), null, cmd);
    }
  });

  it("recusa stdin e estado de processo disfarçados de caminho (/dev, /proc)", () => {
    for (const path of [
      "/dev/stdin",
      "/dev/fd/0",
      "/proc/self/fd/0",
      "/proc/1/environ",
      "//dev/stdin",
      "/./dev/stdin",
      "/tmp/../dev/stdin",
    ]) {
      for (const flag of [`--body-file ${path}`, `--body-file=${path}`]) {
        assert.equal(repo.parseStrictMerge(`${BASE} ${flag}`), null, flag);
      }
    }
    assert.match(repo.explainStrictMergeRejection(`${BASE} --body-file /dev/stdin`) ?? "", /\/dev\//);
  });

  it("dev/proc fora da raiz seguem aceitos", () => {
    for (const path of ["/home/x/dev/body.md", "/tmp/proc/body.md", "/devs/body.md", "C:/dev/body.md"]) {
      assert.ok(repo.parseStrictMerge(`${BASE} --body-file ${path}`), path);
    }
  });

  it("a recusa nomeia o critério e aponta --body-file", () => {
    assert.match(repo.explainStrictMergeRejection('gh pr merge 5 --body "a\nb"') ?? "", /--body-file/);
    assert.match(repo.explainStrictMergeRejection(`${BASE} --body-file -`) ?? "", /caminho literal e absoluto/);
  });

  it("resolveMergeTargets: studio-plain, com a concessão valendo", () => {
    const r = repo.resolveMergeTargets(`${BASE} --body-file ${FILE}`, "/x", {
      execFn: () => `https://github.com/${STUDIO}.git\n`,
      env: {},
      aliases: new Map(),
    });
    assert.equal(r.mode, "studio-plain");
    assert.equal(r.grantRepo, STUDIO);
    assert.equal(r.pr, 5);
  });
});

describe("segredo no --body-file do merge (#16227)", () => {
  it("o corpo do squash é conferido como texto publicado", () => {
    const fake = ["sk", "ant", "api03", "A".repeat(90)].join("-");
    const reason = secrets.evaluate(`${BASE} --body-file ${FILE}`, "/x", () => `Closes #1\n\n${fake}\n`);
    assert.match(reason ?? "", /segredo/);
    assert.equal(secrets.evaluate(`${BASE} --body-file ${FILE}`, "/x", () => "Closes #1\n"), null);
  });
});

describe("skills ensinam --body-file (#16227)", () => {
  it("overnight e develop", () => {
    for (const s of ["diaria-overnight", "diaria-develop"]) {
      const text = readFileSync(resolve(ROOT, `.claude/skills/${s}/SKILL.md`), "utf8");
      assert.match(text, /--body-file \{scratchpad\}\/merge-body-\{N\}\.md/, s);
      assert.doesNotMatch(text, /`\\n` literal serve/, s);
    }
  });
});
