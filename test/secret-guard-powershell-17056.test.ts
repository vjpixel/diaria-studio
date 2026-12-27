/**
 * #17056 — sobras do hook de segredos no PowerShell: mensagem que afirmava
 * publicação falsa, leitura aninhada no valor de `--body` e custo quadrático.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluate, fromPowerShell } from "../.claude/hooks/block-gh-comment-secrets.mjs";

// amostra SINTÉTICA montada em runtime
const SECRET = "sk_" + "live_" + "a1B2c3D4".repeat(4);
const readFake = (p: string) => {
  if (p.endsWith("leak-1234.md")) return `x ${SECRET}`;
  if (p.endsWith("clean-1234.md")) return "texto limpo";
  throw new Error("ENOENT");
};
const evalPs = (cmd: string) => evaluate(fromPowerShell(cmd), "/w", readFake, { env: {}, powershellRaw: cmd }) ?? "";

// #17215: tempo de CPU, não de relógio — sob carga o processo espera vez e o relógio estoura o prazo sem o hook ter ficado mais caro.
const cpuMs = () => {
  const { user, system } = (process.threadCpuUsage ?? process.cpuUsage)(); // threadCpuUsage falta antes do Node 22.19/23.9
  return (user + system) / 1000;
};

const PUBLISHES = /o texto que este comando publicaria/;
const ONLY_READ = /não sabe se esse conteúdo vai para o texto publicado/;

describe("#17056: a mensagem só afirma publicação quando o arquivo vai ao gh", () => {
  for (const cmd of [
    "gh pr comment 1 --body 'rode (Get-Content leak-1234.md)'",
    'gh pr comment 1 --body "rode type leak-1234.md"',
    "Get-Content leak-1234.md; gh pr comment 1 --body ok",
    '"{0}" -f (gc leak-1234.md); gh pr comment 1 --body ok',
  ]) {
    it(cmd, () => {
      const reason = evalPs(cmd);
      assert.match(reason, ONLY_READ);
      assert.doesNotMatch(reason, PUBLISHES);
    });
  }

  it("leitura só citada ou vizinha e ilegível não nega", () => {
    assert.equal(evalPs("gh pr comment 1 --body '(gc falta-1234.md)'"), "");
    assert.equal(evalPs("gc falta-1234.md; gh pr comment 1 --body ok"), "");
  });
});

describe("#17056: leitura aninhada no valor de --body é exigida", () => {
  for (const cmd of [
    "gh pr comment 1 --body ((Get-Content F) -join ' ')",
    'gh pr comment 1 --body "intro $(Get-Content F)"',
    'gh pr comment 1 --body ("a" + (gc F))',
    "gh pr comment 1 --body ([string]::Join(' ', (gc F)))",
    "$b = (Get-Content F) -join ' '; gh pr comment 1 --body $b",
    '$b = gc F; gh pr comment 1 --body "intro $b"',
    "$b = gc F\ngh pr comment 1 --body ($b -join ' ')",
    "gh api repos/o/r/issues/1/comments -f body=$(gc F)",
    "gh pr comment 1 --body @'\nnão\n'@; gh pr comment 2 --body (gc F)",
    "# don't\ngh pr comment 1 --body ((gc F))",
    'pwsh -c "gh pr comment 1 --body (gc F)"',
  ]) {
    it(cmd, () => {
      assert.match(evalPs(cmd.replaceAll("F", "falta-1234.md")), /não consegui ler/);
      assert.match(evalPs(cmd.replaceAll("F", "leak-1234.md")), PUBLISHES);
      assert.equal(evalPs(cmd.replaceAll("F", "clean-1234.md")), "");
    });
  }
});

describe("#17056: entrada longa fica dentro do prazo do hook", () => {
  const big: Record<string, string> = {
    "muitas leituras": "gh pr comment 1 --body ok\n" + "gc clean-1234.md\n".repeat(30_000),
    "muitas flags aninhadas": "gh pr comment 1 " + "--body (".repeat(20_000),
    "muitas atribuições": "gh pr comment 1 --body $b\n" + "$b = (\n".repeat(20_000),
  };
  for (const [name, cmd] of Object.entries(big)) {
    it(name, () => {
      const start = cpuMs();
      evalPs(cmd);
      const spent = cpuMs() - start;
      assert.ok(spent < 5_000, `${spent} ms de CPU`);
    });
  }
});
