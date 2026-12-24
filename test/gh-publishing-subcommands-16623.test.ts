/** Regressão #16623: hook e wrapper do `gh` leem a mesma tabela de subcomandos que publicam. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { isGhPublishCommand } from "../.claude/hooks/block-gh-comment-secrets.mjs";
import { GH_PUBLISHING_SUBCOMMANDS } from "../.claude/hooks/lib/gh-publishing-subcommands.mjs";
import { evaluateGhInvocation, isPublishingInvocation } from "../hermes/scripts/lib/gh-wrapper-core.mjs";

// montado em runtime para o arquivo não conter nada com formato de segredo
const SECRET = `ghp_${"a1B2c3D4".repeat(5)}`;

describe("tabela única de subcomandos que publicam (#16623)", () => {
  for (const [group, subs] of Object.entries(GH_PUBLISHING_SUBCOMMANDS)) {
    for (const sub of subs) {
      it(`${group} ${sub}: hook e wrapper reconhecem`, () => {
        const argv = group === "repo" ? [group, sub, "-d", "texto"] : [group, sub, "1"];
        assert.equal(isGhPublishCommand(["gh", ...argv].join(" ")), true);
        assert.equal(isPublishingInvocation(argv), true);
      });
    }
  }

  // formas que o wrapper não via antes da tabela
  for (const argv of [
    ["pr", "revert", "1", "--body", SECRET],
    ["repo", "edit", "--description", SECRET],
    ["repo", "create", "x", `-d${SECRET}`],
    ["repo", "new", "x", `--description=${SECRET}`],
    ["--repo", "o/r", "repo", "edit", "-d", SECRET],
  ]) {
    it(`wrapper recusa segredo em ${argv.join(" ").replace(SECRET, "<segredo>")}`, () => {
      assert.equal(evaluateGhInvocation(argv).blocked, true);
    });
  }

  // `repo`/`revert` como VALOR de flag antes do comando não viram o comando
  for (const argv of [
    ["--label", "repo", "pr", "create", "--body", SECRET],
    ["-l", "repo", "issue", "create", "-b", SECRET],
    ["--title", "repo", "issue", "create", "--body", SECRET],
    ["release", "--title", "revert", "create", "v1", "--notes", SECRET],
    ["gist", "--desc", "revert", "create", "arq"],
  ]) {
    it(`wrapper recusa segredo em ${argv.join(" ").replace(SECRET, "<segredo>")}`, () => {
      // o conteúdo do arquivo cobre a forma de gist, sem segredo no argv
      assert.equal(evaluateGhInvocation(argv, { readFileSync: () => SECRET }).blocked, true);
    });
  }

  // forma que o hook não via antes da tabela
  it("hook reconhece gist rename", () => {
    assert.equal(isGhPublishCommand(["gh", "gist", "rename", "ID", "antigo", "novo"].join(" ")), true);
  });

  it("leitura continua fora", () => {
    for (const argv of [
      ["pr", "view", "1"],
      ["issue", "list"],
      ["repo", "view", "o/r"],
      ["repo", "create", "x", "--private"],
      ["release", "download", "v1"],
    ]) {
      const label = argv.join(" ");
      assert.equal(isGhPublishCommand(["gh", ...argv].join(" ")), false, label);
      assert.equal(isPublishingInvocation(argv), false, label);
    }
  });
});
