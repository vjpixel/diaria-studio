import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OTHER_SHELL_TOOLS, appliesTo, evaluate, fromPowerShell, runHook } from "../.claude/hooks/block-gh-comment-secrets.mjs";

// amostra SINTÉTICA montada em runtime
const SECRET = "sk_" + "live_" + "a1B2c3D4".repeat(4);

/** Disco falso: só os arquivos dados, todos sob `/w`. */
const FILES: Record<string, string> = { "/w/clean-1234.md": "texto limpo", "/w/leak-1234.md": `x ${SECRET}` };
const readFake = (p: string) => {
  // no Linux `C:/w/x` não é absoluto e chega como `/w/C:/w/x`
  const text = FILES[p.replaceAll("\\", "/").replace(/^.*[A-Za-z]:/, "")];
  if (text === undefined) throw new Error("ENOENT");
  return text;
};
const evalPs = (cmd: string) =>
  evaluate(fromPowerShell(cmd), "/w", readFake, { env: {}, powershellRaw: cmd }) ?? "";

/** Motivo do deny devolvido pelo hook, ou `""` quando ele deixa passar. */
function deny(tool_name: string, command: string | undefined, { platform = "win32", input = {} } = {}): string {
  let out = "";
  runHook(JSON.stringify({ tool_name, tool_input: { command, ...input } }), (s: string) => (out += s), {
    envFiles: [],
    platform,
  });
  return out ? (JSON.parse(out).hookSpecificOutput.permissionDecisionReason ?? "") : "";
}

describe("#16505: ferramentas de shell além do Bash passam pelo hook de segredos", () => {
  for (const tool of OTHER_SHELL_TOOLS) {
    it(`${tool}: segredo literal é negado, texto limpo passa, corpo ilegível é negado`, () => {
      assert.match(deny(tool, `gh pr comment 1 --body "${SECRET}"`), /Stripe/);
      assert.equal(deny(tool, 'gh pr comment 1 --body "tudo certo"'), "");
      assert.equal(deny(tool, "git status"), "");
      assert.match(deny(tool, "gh issue comment 1 --body-file nao-existe-1234.md"), /#16378/);
      assert.ok(appliesTo({ tool_name: tool, tool_input: { command: "gh pr comment 1 --body x" } }));
    });
  }

  it("ferramenta que não roda shell e Monitor de WebSocket ficam fora", () => {
    assert.equal(deny("Write", `gh pr comment 1 --body "${SECRET}"`), "");
    assert.equal(deny("Monitor", undefined, { input: { ws: { url: "wss://x" } } }), "");
    assert.equal(appliesTo({ tool_name: "Write", tool_input: { command: "gh pr comment 1 --body x" } }), false);
  });

  it("terminal do app: sintaxe PowerShell só no Windows", () => {
    const cmd = "gh issue comment 1 --body-file nao-existe-1234.md";
    assert.match(deny("mcp__terminal__run_in_terminal", cmd), /No PowerShell/);
    assert.doesNotMatch(deny("mcp__terminal__run_in_terminal", cmd, { platform: "linux" }), /No PowerShell/);
  });

  it("settings.json registra o hook para todas elas", () => {
    const settings = JSON.parse(readFileSync(new URL("../.claude/settings.json", import.meta.url), "utf8"));
    const entry = settings.hooks.PreToolUse.find((e: { matcher: string }) => e.matcher === OTHER_SHELL_TOOLS.join("|"));
    assert.match(entry.hooks[0].args[0], /block-gh-comment-secrets\.mjs$/);
  });
});

describe("#16505: sintaxe PowerShell", () => {
  it("caminho com barra invertida é lido, não vira 'ilegível'", () => {
    assert.equal(evalPs("gh pr comment 1 --body-file C:\\w\\clean-1234.md"), "");
    assert.match(evalPs("gh pr comment 1 --body-file C:\\w\\leak-1234.md"), /Stripe/);
  });

  for (const cmd of [
    "gh pr comment 1 --body (Get-Content leak-1234.md -Raw)",
    'gh pr comment 1 --body "$(Get-Content -Path .\\leak-1234.md -Raw)"',
    "$b = Get-Content -Raw leak-1234.md; gh pr comment 1 --body $b",
    "gh pr create --title x --body (gc -Encoding UTF8 leak-1234.md)",
    "gh pr comment 1 --body ([IO.File]::ReadAllText('leak-1234.md'))",
    "gh pr comment 1 `\n  --body-file leak-1234.md",
    "$url = gh pr comment 1 --body-file leak-1234.md",
  ]) {
    it(cmd, () => assert.match(evalPs(cmd), /Stripe/));
  }

  it("Get-Content que vai para o corpo e não pode ser lido é negado", () => {
    assert.match(evalPs("gh pr comment 1 --body (Get-Content $f -Raw)"), /não consegui ler/);
    assert.match(evalPs("$b = gc falta-1234.md; gh pr comment 1 --body $b"), /não consegui ler/);
  });

  it("corpo por pipe de produtor que o hook não lê é negado, com a dica de PowerShell", () => {
    assert.match(deny("PowerShell", "Get-Content clean-1234.md | gh pr comment 1 --body-file -"), /No PowerShell/);
  });

  it("Set-Location vira cd", () => {
    assert.equal(fromPowerShell("Set-Location -Path C:\\x; gh pr list"), "cd C:/x; gh pr list");
  });
});

describe("#16505: --body-file com expressão PowerShell é negado", () => {
  for (const cmd of [
    "gh pr comment 1 --body-file (Join-Path $pwd leak-1234.md)",
    "gh pr comment 1 --body-file (Resolve-Path leak-1234.md)",
    "gh pr comment 1 --body-file (Get-Item leak-1234.md).FullName",
    "gh pr comment 1 --body-file=(Join-Path . clean-1234.md)",
    "gh pr comment 1 -F (Join-Path . clean-1234.md)",
    "gh pr comment 1 --body-file $(Join-Path . clean-1234.md)",
    'gh pr comment 1 --body-file "$(Join-Path . clean-1234.md)"',
    "gh pr comment 1 --body-file @('clean-1234.md')",
    "gh pr comment 1 --body-file `\n  (Join-Path . clean-1234.md)",
    "gh release create v1 --notes-file (Join-Path . clean-1234.md)",
    "gh api repos/o/r/issues/1/comments --input (Join-Path . clean-1234.md)",
  ]) {
    it(cmd, () => assert.match(evalPs(cmd), /não consegui ler/));
  }

  it("flag citada dentro de texto ou comentário não nega", () => {
    assert.equal(evalPs('gh pr comment 1 --body "use --body-file (caminho)"'), "");
    assert.equal(evalPs("gh pr comment 1 --body 'ou -F (x)'"), "");
    assert.equal(evalPs("gh pr comment 1 --body ok # -F (x)"), "");
  });
});
