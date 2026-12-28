/**
 * #17189 — `gh` dentro de `@(…)`, `[(…)` e parênteses colados no PowerShell.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cpuMs } from "./_helpers/cpu-ms.ts";
import { withIsolatedGhConfig } from "./_helpers/isolated-gh-config.ts";
// @ts-expect-error hook .mjs sem .d.mts
import { machineTag } from "../.claude/hooks/block-gh-pr-merge-subagent.mjs";
import { powershellToBash, runHook, toBashPayload } from "../.claude/hooks/pretooluse-other-shell-dispatch.mjs";

const root = mkdtempSync(join(tmpdir(), "parenteses-17189-"));
after(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
}

const FORMS = (gh: string): string[] => [
  `@(${gh})`,
  `@( ${gh} )`,
  `@(& ${gh})`,
  `$x = @(${gh})`,
  `$x=@(${gh})`,
  `Write-Output @(${gh})`,
  `git status; @(${gh}).Count`,
  `@(1, @(${gh}))`,
  `$x=(${gh})`,
  `$x = (${gh})`,
  `$x=((${gh}))`,
  `$h[(${gh})] = 1`,
  `$h[(${gh})]`,
  `[(${gh})]`,
  `$x = [(${gh})]`,
  `$h = @{ a = (${gh}) }`,
  `foreach ($i in @(${gh})) { $i }`,
  `if (@(${gh}).Count) { 1 }`,
  `iex "@(${gh})"`,
  `"$(@(${gh}))"`,
  `# nota\n@(${gh}) # fim`,
  `@(Invoke-Expression '${gh}')`,
  `$x=(iex '${gh}')`,
  `@(bash -c '${gh}')`,
  `$x=(bash -c '${gh}')`,
  `$h[(timeout 5 ${gh})] = 1`,
];

describe("#17189: merge dentro de `@(…)`, `[(…)` e parênteses colados é negado", () => {
  const HOOK_PATH = fileURLToPath(new URL("../.claude/hooks/block-gh-pr-merge-subagent.mjs", import.meta.url));
  const repo = join(root, "merge");

  // o guard só nega com coordenadora registrada: sem este registro o teste
  // dependeria das sessões reais da máquina (o CI não tem nenhuma)
  before(() => {
    mkdirSync(repo);
    git(repo, "init", "-q");
    const sessions = join(repo, "data", "sessions");
    mkdirSync(sessions, { recursive: true });
    const tag = machineTag();
    writeFileSync(
      join(sessions, `develop-${tag}-coord.json`),
      JSON.stringify({ kind: "develop", sessionId: "coord", machineTag: tag, lastHeartbeat: new Date().toISOString() }),
    );
  });

  function guard(command: string): string {
    const payload = { tool_name: "PowerShell", tool_input: { command }, cwd: repo, session_id: "sess" };
    const r = spawnSync(process.execPath, [HOOK_PATH], {
      cwd: repo,
      input: JSON.stringify(toBashPayload(payload, { platform: "win32" })),
      encoding: "utf8",
      timeout: 30_000,
      env: withIsolatedGhConfig(),
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  }

  it("controle: sem merge, ou com o merge só citado em texto, não nega", () => {
    for (const command of [
      "$x=(gh pr view 5)",
      "@(gh pr list)",
      "gh pr view 5 --json title; Write-Host 'ver @(gh pr merge 5)'",
      "gh pr comment 5 --body 'ver [(gh pr merge 5)]'",
    ]) {
      assert.equal(guard(command), "", command);
    }
  });

  it("o merge já visível segue negado com a cópia depois dele", () => {
    for (const command of [
      "gh pr merge 5; $h[((gh pr view 1))]=1",
      "$x=((gh pr view 1)); gh pr merge 5",
      "gh pr merge 5 -t @(gh pr view 1) --squash",
    ]) {
      assert.match(guard(command), /"deny"/, command);
    }
  });

  for (const command of FORMS("gh pr merge 5")) {
    it(JSON.stringify(command), () => {
      const out = guard(command);
      assert.notEqual(out, "");
      assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, "deny");
    });
  }
});

describe("#17189: deny de PII nas mesmas formas", () => {
  const repo = join(root, "pii");

  before(() => {
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "master");
    git(repo, "commit", "-q", "--allow-empty", "-m", "base");
    git(repo, "checkout", "-q", "-b", "feature");
    mkdirSync(join(repo, "_tmp_dump"));
    writeFileSync(join(repo, "_tmp_dump", "p1.json"), "{}\n");
    git(repo, "add", "_tmp_dump/p1.json");
    git(repo, "commit", "-q", "-m", "dump");
  });

  async function assertDeny(command: string): Promise<void> {
    const out = await runHook(
      JSON.stringify({ tool_name: "PowerShell", tool_input: { command }, cwd: repo, session_id: "s-17189" }),
      { platform: "win32" },
    );
    assert.notEqual(out, "");
    const decision = JSON.parse(out).hookSpecificOutput;
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, /#6753/);
  }

  for (const command of FORMS("gh pr create --fill")) {
    it(JSON.stringify(command), () => assertDeny(command));
  }
});

describe("#17189: a tradução só acrescenta e custa tempo linear", () => {
  it("o texto já lido antes continua no começo, sem corte", () => {
    const command = "gh api -f body=@(gh pr view 5) repos/o/r/pulls/1/comments";
    assert.ok(powershellToBash(command).startsWith(`${command}\n`));
  });

  it("parênteses repetidos não custam backtracking", () => {
    const units = ["@(", "[(", "=(", "( ", "@( & ", "( & \"", "(g-", "(gh-"];
    const commands = units.map((u) => `gh ${u.repeat(16_000)}`);
    commands.push(`gh (${" ".repeat(64_000)}x`, `gh (${"gh-".repeat(20_000)}`);
    const start = cpuMs();
    for (const command of commands) powershellToBash(command);
    const spent = cpuMs() - start;
    assert.ok(spent < 5_000, `${spent} ms de CPU`);
  });
});
