/**
 * #16798: com `gh pr create --head <branch>` o guard de typecheck mede o diff
 * contra `origin/<branch>`, não contra o checkout de onde o comando sai.
 * git e disco reais (remoto bare local); só o `tsc` e o log são injetados.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// @ts-expect-error TS7016: o hook é .mjs sem declaração de tipos.
import { handlePayload, prCreateHeadFlags, prDiffTouchesTypecheck, timeoutDenyReason } from "../.claude/hooks/block-pr-create-tsc-failure.mjs";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(repo: string, name: string, content: string) {
  writeFileSync(join(repo, name), content);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", name);
}

/** Clone em `main`, com as branches `docs` (só .md) e `code` (.ts) publicadas num remoto bare. */
function makeRepo() {
  const remote = mkdtempSync(join(tmpdir(), "tsc-head-remote-"));
  const repo = mkdtempSync(join(tmpdir(), "tsc-head-"));
  dirs.push(remote, repo);
  git(remote, "init", "-q", "--bare");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@exemplo-teste.invalid");
  git(repo, "config", "user.name", "t");
  git(repo, "remote", "add", "origin", remote);
  writeFileSync(join(repo, "tsconfig.json"), "{}\n");
  commit(repo, "base.ts", "export const base = 1;\n");
  git(repo, "push", "-q", "origin", "main");
  for (const [branch, file] of [["docs", "a.md"], ["code", "a.ts"]]) {
    git(repo, "checkout", "-q", "-b", branch, "main");
    commit(repo, file, "export const a = 1;\n");
    git(repo, "push", "-q", "origin", branch);
  }
  git(repo, "checkout", "-q", "main");
  return repo;
}

type Out = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string }; systemMessage?: string } | undefined;

function run(repo: string, command: string, { receipt = false } = {}) {
  let typechecks = 0;
  const logs: string[] = [];
  const out = handlePayload({ tool_name: "Bash", tool_input: { command }, cwd: repo }, {
    env: {},
    hookDir: "/studio/hooks-ficticio",
    resolveRepoRoot: () => repo,
    isForeignRepo: () => false,
    isStudio: () => true,
    resolveLogRoot: () => "/studio",
    checkTscAvailableFn: () => true,
    runTypecheckFn: () => (typechecks++, { infra: false, ok: true, output: "" }),
    readReceiptFn: () => (receipt ? { at: Date.now(), warn: [] } : null),
    logFn: (m: string) => void logs.push(m),
    warnFn: () => {},
  } as never) as Out;
  return { out, logs, typechecks, reason: out?.hookSpecificOutput?.permissionDecisionReason ?? "" };
}

describe("gh pr create --head (#16798)", () => {
  it("1. branch em origin sem TypeScript pula o typecheck, de outro checkout", () => {
    const repo = makeRepo();
    for (const command of [
      "gh pr create --head docs --title t --body b",
      "gh pr create -Hdocs --base main --fill",
      "gh -R vjpixel/diaria-studio pr create --head=docs --fill",
      `cd "${repo}" && gh pr create --head "docs" --body "$(cat <<'EOF'\n--head code; git push\nEOF\n)"`,
    ]) {
      const { out, logs, typechecks } = run(repo, command);
      assert.deepEqual(logs, ["tsc_pr_guard_skipped"], command);
      assert.match(out?.systemMessage ?? "", /não toca arquivo TypeScript/);
      assert.equal(typechecks, 0);
    }
  });

  it("1b. o diff é o de origin/<head>: .ts local não rastreado não conta", () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "solto.ts"), "export {};\n");
    assert.equal(prDiffTouchesTypecheck(repo, "gh pr create --head docs"), false);
  });

  it("2. branch com TypeScript que não é a do checkout nega, ignora o comprovante e não roda o tsc", () => {
    const repo = makeRepo();
    const { out, reason, typechecks, logs } = run(repo, "gh pr create --head code --fill", { receipt: true });
    assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(reason, /--head code/);
    assert.match(reason, /checkout em origin\/code/);
    assert.deepEqual(logs, ["tsc_pr_guard_head_mismatch"]);
    assert.equal(typechecks, 0);
  });

  it("2b. com worktree da branch, a mensagem diz qual é, e dele o typecheck roda", () => {
    const repo = makeRepo();
    const wt = `${repo}-wt`;
    dirs.push(wt);
    git(repo, "worktree", "add", "-q", wt, "code");
    const { reason } = run(repo, "gh pr create --head code --fill");
    assert.ok(reason.includes(git(wt, "rev-parse", "--show-toplevel")), reason);
    const there = run(wt, "gh pr create --head code --fill");
    assert.equal(there.out, undefined);
    assert.equal(there.typechecks, 1);
  });

  it("2c. na própria branch, .ts modificado fora do commit ou HEAD adiante do origin negam", () => {
    const repo = makeRepo();
    git(repo, "checkout", "-q", "code");
    writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
    assert.match(run(repo, "gh pr create --head code").reason, /fora do commit/);
    commit(repo, "a.ts", "export const a = 3;\n");
    assert.match(run(repo, "gh pr create --head code").reason, /o HEAD daqui é/);
  });

  it("2d. origin andou e o ref local ficou para trás: não pula nem libera", () => {
    const repo = makeRepo();
    const old = git(repo, "rev-parse", "origin/docs");
    git(repo, "checkout", "-q", "docs");
    commit(repo, "novo.ts", "export {};\n");
    git(repo, "push", "-q", "origin", "docs");
    git(repo, "update-ref", "refs/remotes/origin/docs", old);
    git(repo, "checkout", "-q", "main");
    assert.equal(prDiffTouchesTypecheck(repo, "gh pr create --head docs"), null);
    assert.match(run(repo, "gh pr create --head docs").reason, /git fetch origin/);
  });

  it("2e. no estouro do despachante, comprovante do checkout errado não vale", () => {
    const repo = makeRepo();
    const reason = timeoutDenyReason(
      { tool_name: "Bash", tool_input: { command: "gh pr create --head code --fill" }, cwd: repo },
      { env: {}, readReceiptFn: () => ({ at: Date.now(), warn: [] }) } as never,
    );
    assert.match(reason ?? "", /--head code/);
  });

  it("3. --head que não resolve continua indeterminado: checa o checkout local, sem pular", () => {
    const repo = makeRepo();
    for (const command of [
      "gh pr create --head nao-existe --fill",
      "gh pr create --head fulano:docs --fill",
      'gh pr create --head "$BRANCH" --fill',
      "gh pr create --head $(git branch --show-current) --fill",
      // Expansão colada ao valor: o tokenizer sozinho leria só "docs".
      "gh pr create --head docs$(echo -v2) --fill",
      "gh pr create --head=docs`echo -v2` --fill",
      "gh pr create -Hdocs$(echo -v2) --fill",
      'gh pr create --head "docs"$(echo -v2) --fill',
      "gh pr create --head docs --base master$(echo -v2) --fill",
      "gh pr create --head docs -B master`echo -v2` --fill",
      "git push origin docs && gh pr create --head docs --fill",
      "./prepara.sh && gh pr create --head docs --fill",
    ]) {
      assert.equal(prDiffTouchesTypecheck(repo, command), null, command);
      const { logs, typechecks } = run(repo, command);
      assert.deepEqual(logs, ["tsc_pr_guard_diff_indeterminate"], command);
      assert.equal(typechecks, 1, command);
    }
  });

  it("3b. --base que não resolve não cai no default: diff indeterminado", () => {
    const repo = makeRepo();
    assert.equal(prDiffTouchesTypecheck(repo, "gh pr create --head docs --base nao-existe --fill"), null);
  });

  it("prCreateHeadFlags: dois gh pr create não resolvem; valor de outra flag não é lido como flag", () => {
    assert.equal(prCreateHeadFlags("gh pr create --head a && gh pr create --head b"), null);
    assert.deepEqual(prCreateHeadFlags("gh pr create --title --head -H a -B main"), { head: "a", base: "main" });
  });
});
