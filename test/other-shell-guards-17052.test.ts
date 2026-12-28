/**
 * #17052 — os guards de merge, PII e review cru só rodavam no `Bash`;
 * `PowerShell`, `Monitor` e o terminal do app passavam direto.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withIsolatedGhConfig } from "./_helpers/isolated-gh-config.ts";
// @ts-expect-error hook .mjs sem .d.mts
import { OTHER_SHELL_GRANT_REASON, machineTag, sessionsDir } from "../.claude/hooks/block-gh-pr-merge-subagent.mjs";
import { OTHER_SHELL_TOOLS } from "../.claude/hooks/block-gh-comment-secrets.mjs";
// @ts-expect-error hook .mjs sem .d.mts
import { appliesTo as mergeApplies } from "../.claude/hooks/block-gh-pr-merge-subagent.mjs";
// @ts-expect-error hook .mjs sem .d.mts
import { appliesTo as piiApplies } from "../.claude/hooks/block-pr-create-pii-runtime-artifacts.mjs";
import { shouldBlockRawPrReviewComment } from "../.claude/hooks/block-raw-pr-review-comment.mjs";
import {
  OTHER_SHELL_GUARD_FILES,
  powershellToBash,
  runHook,
  toBashPayload,
} from "../.claude/hooks/pretooluse-other-shell-dispatch.mjs";
import { GUARDS, worstCaseMs } from "../.claude/hooks/pretooluse-bash-dispatch.mjs";

const win = { platform: "win32" };

/** Quais dos três guards agiriam sobre o comando PowerShell. */
function guardsFor(command: string, tool_name = "PowerShell"): string[] {
  const bash = toBashPayload({ tool_name, tool_input: { command } }, win);
  if (bash === null) return [];
  return [
    mergeApplies(bash) ? "merge" : "",
    piiApplies(bash) ? "pii" : "",
    shouldBlockRawPrReviewComment(bash) ? "review" : "",
  ].filter(Boolean);
}

describe("#17052: comando perigoso é visto nas outras ferramentas de shell", () => {
  for (const [guard, command] of [
    ["merge", "gh pr merge 5 --squash"],
    ["merge", "& gh pr merge 5"],
    ["merge", "& 'C:\\Program Files\\GitHub CLI\\gh.exe' pr merge 5"],
    ["merge", '$r = & "C:\\Program Files\\GitHub CLI\\gh.exe" pr merge 5'],
    ["merge", "gh.exe pr merge 5"],
    ["merge", "$r = gh pr merge 5"],
    ["merge", "$r.Saida += gh pr merge 5"],
    ["merge", "$r = (gh pr merge 5)"],
    ["merge", "[void](gh pr merge 5)"],
    ["merge", "[string]$r = gh pr merge 5"],
    ["merge", '[string[]] $r = & "C:\\gh\\gh.exe" pr merge 5'],
    ["merge", "git status; [System.Collections.Generic.List[string]]$r += gh pr merge 5"],
    ["pii", "[string]$url = gh pr create --fill"],
    ["merge", "if ($?) { gh pr merge 5 }"],
    ["merge", "@(1,2) | ForEach-Object { gh pr merge $_ }"],
    ["merge", "1,2 | %{gh pr merge $_}"],
    ["merge", "Invoke-Command { gh pr merge 5 }"],
    ["merge", "Set-Location C:\\w; gh pr merge 5"],
    ["merge", "gh pr merge 5 `\n  --squash"],
    ["merge", "git status\r\ngh pr merge 5"],
    ["merge", 'iex "gh pr merge 5"'],
    ["merge", 'pwsh -NoProfile -Command "gh pr merge 5"'],
    ["merge", "cmd /c gh pr merge 5"],
    ["merge", "$x = @'\ntexto\n'@; gh pr merge 5"],
    ["merge", 'Write-Output @"\n$(gh pr merge 5)\n"@'],
    ["merge", "$s = $t -replace '`', ''; gh pr merge 5"],
    ["merge", "gh api -X PUT repos/o/r/pulls/5/merge"],
    ["pii", "gh pr create --title x --body y"],
    ["pii", "Set-Location C:\\w; gh pr create --fill"],
    ["pii", "$url = gh pr create --body-file C:\\w\\b.md"],
    ["review", "gh api repos/o/r/pulls/5/comments -f body=x"],
    ["review", "gh pr review 5 --comment --body x"],
    ["review", "gh api graphql -f query=@'\nmutation { addPullRequestReview }\n'@"],
  ] as const) {
    it(`${guard}: ${JSON.stringify(command)}`, () => assert.ok(guardsFor(command).includes(guard)));
  }

  it("as três ferramentas entram; no Monitor a sintaxe é a do Bash", () => {
    for (const tool of OTHER_SHELL_TOOLS) assert.deepEqual(guardsFor("gh pr merge 5", tool), ["merge"]);
  });
});

describe("#17052: comando PowerShell legítimo não aciona guard nenhum", () => {
  for (const command of [
    "git status",
    "Get-ChildItem -Recurse | Select-Object -First 5",
    "gh pr view 5 --json state,title",
    "gh pr checks 5",
    "gh pr list --state open | Select-String 'x'",
    '$pr = gh pr view 5 --json number | ConvertFrom-Json; $pr.number',
    "gh api repos/o/r/pulls/5/comments --jq '.[].body'",
    'git commit -m "docs: nunca rodar gh pr merge"',
    "git commit -m @'\nfix: don't run gh pr merge\n\ngh pr create fica para depois\n'@",
    'git commit -m @"\nfix: gh pr merge e "gh pr create" citados\n"@',
    "# gh pr merge 5 (don't)\ngit log -1",
    "<#\n gh pr merge 5\n#>\nGet-Date",
    "Write-Host 'gh pr merge 5'",
    'Write-Host "rode `"gh pr create`" depois"',
    "gh pr comment 5 --body 'ja rodei gh pr merge'",
    "gh issue create --title x --body-file C:\\w\\b-1234.md",
    "npx tsx scripts/gh-pr-review-api.ts comment --pr 5 --path a --line 1 --body-file f-1234.md",
    'Select-String -Path a.log -Pattern "gh pr merge"',
    "gh api repos/{owner}/{repo}/pulls/5/comments",
    'foreach ($n in 1,2) { gh pr view $n }',
  ]) {
    it(JSON.stringify(command), () => assert.deepEqual(guardsFor(command), []));
  }
});

describe("#17052: tradução do payload", () => {
  it("fora do escopo devolve null (Bash incluído: o caminho dele não muda)", () => {
    for (const payload of [
      { tool_name: "Bash", tool_input: { command: "gh pr merge 5" } },
      { tool_name: "Write", tool_input: { command: "gh pr merge 5" } },
      { tool_name: "Monitor", tool_input: { ws: { url: "wss://x" } } },
      { tool_name: "PowerShell", tool_input: { command: "git status" } },
    ]) {
      assert.equal(toBashPayload(payload, win), null);
    }
  });

  it("mantém cwd e session_id; o cwd do terminal vira `cd` no comando", () => {
    const bash = toBashPayload(
      {
        tool_name: "mcp__terminal__run_in_terminal",
        tool_input: { command: "gh pr create --fill", cwd: "sub" },
        cwd: "/w",
        session_id: "s1",
      },
      win,
    );
    assert.equal(bash?.cwd, "/w");
    assert.equal(bash?.session_id, "s1");
    assert.match(bash?.tool_input.command ?? "", /^cd "[^"]*\/w\/sub" && gh pr create --fill$/);
  });

  it("terminal do app fora do Windows não traduz sintaxe", () => {
    const bash = toBashPayload(
      { tool_name: "mcp__terminal__run_in_terminal", tool_input: { command: "gh pr view a\\ b" } },
      { platform: "linux" },
    );
    assert.equal(bash?.tool_input.command, "gh pr view a\\ b");
    assert.equal(powershellToBash("gh pr view C:\\a"), "gh pr view C:/a");
  });
});

describe("#17052: concessão de merge não vale fora do Bash", () => {
  const HOOK_PATH = fileURLToPath(new URL("../.claude/hooks/block-gh-pr-merge-subagent.mjs", import.meta.url));
  const root = mkdtempSync(join(tmpdir(), "other-shell-grant-17052-"));
  after(() => rmSync(root, { recursive: true, force: true }));

  before(() => {
    // sem `.git` o hook não usa este root como checkout
    spawnSync("git", ["init", "-q"], { cwd: root });
    const dir = sessionsDir(root);
    mkdirSync(dir, { recursive: true });
    const tag = machineTag();
    const now = new Date().toISOString();
    writeFileSync(
      join(dir, `develop-${tag}-coord.json`),
      JSON.stringify({
        kind: "develop",
        sessionId: "coord",
        machineTag: tag,
        lastHeartbeat: now,
        merge_grant: { grantedTo: "sess", grantedBy: "coord", grantedAt: now },
      }),
    );
    writeFileSync(join(dir, ".merge-lock.json"), JSON.stringify({ heldBy: "sess", acquiredAt: now }));
  });

  function run(payload: unknown) {
    const r = spawnSync(process.execPath, [HOOK_PATH], {
      cwd: root,
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 30_000,
      env: withIsolatedGhConfig(),
    });
    assert.equal(r.status, 0);
    return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
  }

  const base = { session_id: "sess", tool_input: { command: "gh pr merge 5 -R vjpixel/diaria-studio" } };

  it("o Bash continua liberado pela concessão", () => {
    assert.equal(run({ ...base, tool_name: "Bash" }), null);
  });

  for (const tool_name of OTHER_SHELL_TOOLS) {
    it(`${tool_name}: nega e manda usar o Bash`, () => {
      const out = run(toBashPayload({ ...base, tool_name }, win));
      assert.equal(out?.permissionDecision, "deny");
      assert.equal(out?.permissionDecisionReason, OTHER_SHELL_GRANT_REASON);
    });
  }
});

describe("#17052: hook de ponta a ponta", () => {
  const decision = (out: string) => (out ? JSON.parse(out).hookSpecificOutput?.permissionDecision : undefined);

  it("chama os três guards do despachante de Bash, e só eles", async () => {
    let files: string[] = [];
    await runHook(JSON.stringify({ tool_name: "PowerShell", tool_input: { command: "gh pr merge 5" } }), {
      platform: "win32",
      dispatchFn: async (_raw, { guards }) => {
        files = (guards as { file: string }[]).map((g) => g.file);
        return "";
      },
    });
    assert.deepEqual([...files].sort(), [...OTHER_SHELL_GUARD_FILES].sort());
    for (const file of OTHER_SHELL_GUARD_FILES) assert.ok(GUARDS.some((g) => g.file === file), file);
  });

  it("review cru por PowerShell é negado; leitura passa", async () => {
    const call = (command: string) =>
      runHook(JSON.stringify({ tool_name: "PowerShell", tool_input: { command } }), win);
    assert.equal(decision(await call("gh api repos/o/r/pulls/5/comments -f body=x")), "deny");
    assert.equal(await call("gh api repos/o/r/pulls/5/comments"), "");
  });

  it("settings.json registra o hook no matcher das três ferramentas", () => {
    const settings = JSON.parse(readFileSync(new URL("../.claude/settings.json", import.meta.url), "utf8"));
    const entry = settings.hooks.PreToolUse.find((e: { matcher: string }) => e.matcher === OTHER_SHELL_TOOLS.join("|"));
    const hook = entry.hooks.find((h: { args: string[] }) => h.args[0].endsWith("/pretooluse-other-shell-dispatch.mjs"));
    // o teto do hook cobre o pior caso dos três guards
    const guards = GUARDS.filter((g) => OTHER_SHELL_GUARD_FILES.includes(g.file));
    assert.ok(hook.timeout * 1000 >= worstCaseMs(guards));
  });
});
