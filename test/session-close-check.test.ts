import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { branchAtSessionStart, checkSessionClose, worktreeArgs } from "../scripts/session-close-check.ts";
import type { SessionRecord } from "../scripts/lib/session-registry.ts";
import { captureDirtySnapshot } from "../.claude/hooks/lib/session-dirty-snapshot.mjs";

const session: SessionRecord = {
  sessionId: "own", kind: "interactive", machineTag: "test",
  startedAt: "2026-10-29T00:00:00Z", lastHeartbeat: "2026-10-29T01:00:00Z",
  branch: "feature/own", worktrees: [{ path: "/repo/own" }],
};
const clean = (command: string, args: string[]): string => {
  if (command === "gh") return "[]";
  if (args[0] === "worktree") return "worktree /repo/peer\nbranch refs/heads/feature/peer\n\n";
  if (args[0] === "branch") return "feature/own\n";
  if (args[0] === "for-each-ref") return "origin/feature/own\t\n";
  if (args[0] === "config") return "origin\n";
  if (args[0] === "rev-list") return "0\n";
  return "";
};

describe("session closure evidence", () => {
  it("checks only owned worktrees and keeps manual checks explicit", () => {
    const seen: string[] = [];
    const result = checkSessionClose("/repo", session, [], (cmd, args, cwd) => {
      seen.push(cwd); return clean(cmd, args);
    });
    assert.equal(result.canClose, true);
    // The script resolves paths, so on Windows "/repo/own" becomes "C:\repo\own" (#13537).
    assert.deepEqual(result.checkedWorktrees, [resolve("/repo/own")]);
    assert.ok(!seen.includes("/repo/peer"));
    assert.equal(result.manualChecks.length, 2);
  });
  it("reports dirty files, unpushed commits, PRs, both claim kinds and recent stashes", () => {
    const result = checkSessionClose("/repo", { ...session, claimed_issues: [12],
      claimed_foreign_issues: ["owner/other#3"] }, [], (cmd, args) => {
      if (args[0] === "status") return "?? forgotten.txt\n";
      if (args[0] === "rev-list") return "2\n";
      if (args[0] === "stash") return "a\tstash@{0}\t1793235600\tOn feature/own: work\nb\tstash@{1}\t1\told\n";
      if (cmd === "gh") return JSON.stringify([{ number: 7, url: "https://example.test/pr/7", headRefName: "feature/own" }]);
      return clean(cmd, args);
    });
    assert.equal(result.canClose, false);
    assert.equal(result.pending.length, 6);
    assert.ok(!result.pending.some(p => p.includes("stash@{1}")));
  });
  it("never certifies missing identity, missing upstream or failed GitHub/fetch", () => {
    assert.equal(checkSessionClose("/repo", undefined).canClose, false);
    for (const failing of ["gh", "for-each-ref", "fetch"]) {
      const result = checkSessionClose("/repo", session, [], (cmd, args) => {
        if (cmd === failing || args[0] === failing) throw new Error("offline/missing");
        return clean(cmd, args);
      });
      assert.equal(result.canClose, false, failing);
      assert.equal(result.errors.length, 1, failing);
    }
  });
  it("retries a fetch that lost a ref lock race, in both fetch calls (#17311)", () => {
    const lock = "Command failed: git fetch\nerror: cannot lock ref 'refs/remotes/origin/master': is at a but expected b";
    for (const upstream of ["origin/feature/own\t\n", ""]) {
      let attempts = 0;
      const result = checkSessionClose("/repo", session, [], (cmd, args) => {
        if (args[0] === "fetch" && attempts++ === 0) throw new Error(lock);
        if (args[0] === "for-each-ref") return upstream;
        return clean(cmd, args);
      });
      assert.equal(attempts, 2);
      assert.deepEqual(result.errors, []);
      assert.equal(result.canClose, true);
    }
  });
  it("still blocks on a persistent ref lock and never retries other fetch failures (#17311)", () => {
    for (const [message, expected] of [["error: cannot lock ref 'refs/remotes/origin/master'", 3], ["offline", 1]] as const) {
      let attempts = 0;
      const result = checkSessionClose("/repo", session, [], (cmd, args) => {
        if (args[0] === "fetch") { attempts++; throw new Error(message); }
        return clean(cmd, args);
      });
      assert.equal(attempts, expected, message);
      assert.equal(result.canClose, false);
      assert.equal(result.errors.length, 1);
    }
  });
  it("discovers branch locations and includes explicit worktrees", () => {
    const result = checkSessionClose("/repo", { ...session, worktrees: [] }, ["extra"], (cmd, args) => {
      if (args[0] === "worktree") return "worktree /repo/moved\nbranch refs/heads/feature/own\n\n";
      return clean(cmd, args);
    });
    assert.deepEqual(result.checkedWorktrees, [resolve("/repo/extra"), resolve("/repo/moved")]);
  });
  it("checks the session's own worktree once when git lists it with forward slashes (#13537)", () => {
    // On Windows `git worktree list` prints `C:/repo/own` while the registry path resolves to `C:\repo\own`.
    const gitForm = resolve("/repo/own").replace(/\\/g, "/");
    const result = checkSessionClose("/repo", session, [], (cmd, args) => {
      if (args[0] === "worktree") return `worktree ${gitForm}\nbranch refs/heads/feature/own\n\n`;
      if (args[0] === "status") return "?? forgotten.txt\n";
      return clean(cmd, args);
    });
    assert.deepEqual(result.checkedWorktrees, [resolve("/repo/own")]);
    assert.equal(result.pending.filter(p => p.startsWith("mudanças não commitadas")).length, 1);
  });
  it("checks the session's own worktree once when git lists it in a non-normalized form, on any OS (#13537)", () => {
    // `/repo/./own/` differs from `/repo/own` as a raw string on Linux too, so this case discriminates in CI.
    for (const gitForm of ["/repo/./own", "/repo/own/", "/repo/x/../own/"]) {
      const result = checkSessionClose("/repo", session, [], (cmd, args) => {
        if (args[0] === "worktree") return `worktree ${gitForm}\nbranch refs/heads/feature/own\n\n`;
        if (args[0] === "status") return "?? forgotten.txt\n";
        return clean(cmd, args);
      });
      assert.deepEqual(result.checkedWorktrees, [resolve("/repo/own")], gitForm);
      assert.equal(result.pending.filter(p => p.startsWith("mudanças não commitadas")).length, 1, gitForm);
    }
  });
  it("checks the worktree once when only the drive letter case differs (#13537)", () => {
    // Harness hands `c:\repo\own`, git prints `C:/repo/own`. Only discriminates on Windows; on Linux it is a no-op.
    const registryForm = resolve("/repo/own").replace(/^[A-Z]:/, d => d.toLowerCase());
    const gitForm = resolve("/repo/own").replace(/\\/g, "/").replace(/^[a-z]:/, d => d.toUpperCase());
    const result = checkSessionClose("/repo", { ...session, worktrees: [{ path: registryForm }] }, [], (cmd, args) => {
      if (args[0] === "worktree") return `worktree ${gitForm}\nbranch refs/heads/feature/own\n\n`;
      if (args[0] === "status") return "?? forgotten.txt\n";
      return clean(cmd, args);
    });
    // The readable form kept is the first one seen (the registry's).
    assert.deepEqual(result.checkedWorktrees, [resolve(registryForm)]);
    assert.equal(result.pending.filter(p => p.startsWith("mudanças não commitadas")).length, 1);
  });
  it("does not block on line-ending-only diffs nor routine audience snapshots (#11733)", () => {
    const status = " M scripts/lib/crlf.ts\nM  scripts/lib/real.ts\n M context/audience-profile.md\n"
      + "?? docs/audience-history/2026-10-22.md\n?? _tmp.ts\n";
    const result = checkSessionClose("/repo", session, [], (cmd, args) => {
      if (args[0] === "status") return status;
      if (args[0] === "diff") return "scripts/lib/real.ts\ncontext/audience-profile.md\n";
      return clean(cmd, args);
    });
    assert.equal(result.canClose, false);
    assert.equal(result.pending.length, 1);
    assert.ok(result.pending[0].includes("real.ts") && result.pending[0].includes("_tmp.ts"));
    assert.ok(!result.pending[0].includes("crlf.ts") && !result.pending[0].includes("audience"));
    assert.equal(result.ignored.length, 3);
  });
  it("keeps every modification blocking when the EOL-insensitive diff fails", () => {
    const result = checkSessionClose("/repo", session, [], (cmd, args) => {
      if (args[0] === "status") return " M scripts/lib/crlf.ts\n";
      if (args[0] === "diff") throw new Error("no HEAD");
      return clean(cmd, args);
    });
    assert.equal(result.canClose, false);
    assert.ok(result.pending.some(p => p.includes("crlf.ts")));
  });
  it("certifies a real checkout whose only dirt is CRLF and audience snapshots (#11733)", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-close-eol-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    try {
      git("init", "-b", "feature/own");
      git("config", "user.email", "test@example.test"); git("config", "user.name", "Test");
      git("config", "core.autocrlf", "false");
      writeFileSync(join(dir, "lib.ts"), "a\nb\n");
      // As in the repo, the history dir is tracked (older snapshots committed), so status lists files, not "?? docs/".
      mkdirSync(join(dir, "docs", "audience-history"), { recursive: true });
      writeFileSync(join(dir, "docs", "audience-history", "2026-10-21.md"), "old");
      git("add", "lib.ts", "docs"); git("commit", "-m", "base");
      git("branch", "base"); git("branch", "--set-upstream-to=base");
      writeFileSync(join(dir, "lib.ts"), "a\r\nb\r\n");
      writeFileSync(join(dir, "docs", "audience-history", "2026-10-29.md"), "snapshot");
      const run = (cmd: string, args: string[]) => cmd === "gh" ? "[]" : git(...args);
      const ok = checkSessionClose(dir, { ...session, worktrees: [{ path: dir }] }, [], run);
      assert.deepEqual(ok.errors, []);
      assert.deepEqual(ok.pending, []);
      assert.equal(ok.canClose, true);
      assert.equal(ok.ignored.length, 2);
      writeFileSync(join(dir, "lib.ts"), "a\r\nc\r\n");
      const dirty = checkSessionClose(dir, { ...session, worktrees: [{ path: dir }] }, [], run);
      assert.equal(dirty.canClose, false);
      assert.ok(dirty.pending.some(p => p.includes("lib.ts")));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("detects real untracked changes and commits ahead of an upstream", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-close-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    try {
      git("init", "-b", "feature/own");
      git("config", "user.email", "test@example.test"); git("config", "user.name", "Test");
      git("commit", "--allow-empty", "-m", "base");
      git("branch", "base"); git("branch", "--set-upstream-to=base");
      git("commit", "--allow-empty", "-m", "unsent");
      writeFileSync(join(dir, "forgotten.txt"), "pending");
      const result = checkSessionClose(dir, { ...session, worktrees: [{ path: dir }] }, [], (cmd, args) =>
        cmd === "gh" ? "[]" : git(...args));
      assert.equal(result.canClose, false);
      assert.ok(result.pending.some(p => p.includes("forgotten.txt")));
      assert.ok(result.pending.some(p => p.includes("não enviados") && p.includes("(1)")));
      assert.deepEqual(result.errors, []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("ignores dirty files last written before the session started, never ones written after or unknown (#11733)", () => {
    const started = Date.parse(session.startedAt);
    const run = (cmd: string, args: string[]) =>
      args[0] === "status" ? "?? old.ts\n?? new.ts\n M mod-old.ts\n?? unknown.ts\n?? dir/\n" : clean(cmd, args);
    const mtimes: Record<string, number> = {
      [resolve("/repo/own", "old.ts")]: started - 1000, [resolve("/repo/own", "new.ts")]: started + 1000,
      [resolve("/repo/own", "mod-old.ts")]: started - 1,
    };
    const result = checkSessionClose("/repo", session, [], run, abs => mtimes[abs], () => null);
    // old.ts by mtime (preExisting); mod-old.ts has no content diff in this mock, so it is EOL-only (ignored).
    assert.equal(result.preExisting.length, 1);
    assert.equal(result.ignored.length, 1);
    // #11785: without a snapshot the report says hash attribution was not possible.
    assert.equal(result.attribution.length, 1);
    assert.match(result.attribution[0], /sem foto do início da sessão/);
    const pending = result.pending.join("\n");
    assert.ok(pending.includes("new.ts") && pending.includes("unknown.ts") && pending.includes("dir/"));
    assert.ok(!/\?\? old\.ts/.test(pending) && !pending.includes("mod-old.ts"));
    assert.equal(result.canClose, false);
  });
  describe("branch push state (#13991)", () => {
    // A bare "origin" with master pushed; the session branch starts from it.
    const setup = () => {
      const base = mkdtempSync(join(tmpdir(), "session-close-push-"));
      const origin = join(base, "origin.git");
      const dir = join(base, "work");
      execFileSync("git", ["init", "--bare", "-b", "master", origin]);
      mkdirSync(dir);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      git("init", "-b", "master");
      git("config", "user.email", "test@example.test"); git("config", "user.name", "Test");
      git("remote", "add", "origin", origin);
      git("commit", "--allow-empty", "-m", "base");
      git("push", "-u", "origin", "master");
      git("checkout", "-b", "feature/own");
      const run = (cmd: string, args: string[]) => cmd === "gh" ? "[]" : git(...args);
      const check = () => checkSessionClose(dir, { ...session, worktrees: [{ path: dir }] }, [], run);
      return { base, git, check };
    };
    it("branch without upstream with commits in no remote is pending, not a cryptic error", () => {
      const { base, git, check } = setup();
      try {
        git("commit", "--allow-empty", "-m", "local only 1");
        git("commit", "--allow-empty", "-m", "local only 2");
        const result = check();
        assert.deepEqual(result.errors, []);
        assert.equal(result.canClose, false);
        assert.ok(result.pending.some(p => p.includes("commits só locais") && p.includes("sem upstream") && p.includes("(2)")),
          result.pending.join("\n"));
      } finally { rmSync(base, { recursive: true, force: true }); }
    });
    it("branch without upstream and without local commits can close", () => {
      const { base, check } = setup();
      try {
        const result = check();
        assert.deepEqual(result.errors, []);
        assert.deepEqual(result.pending, []);
        assert.deepEqual(result.warnings, []);
        assert.equal(result.canClose, true);
      } finally { rmSync(base, { recursive: true, force: true }); }
    });
    it("branch behind its upstream warns without blocking", () => {
      const { base, git, check } = setup();
      try {
        git("push", "-u", "origin", "feature/own");
        git("commit", "--allow-empty", "-m", "pushed later");
        git("push");
        git("reset", "--hard", "HEAD~1");
        const result = check();
        assert.deepEqual(result.errors, []);
        assert.deepEqual(result.pending, []);
        assert.equal(result.canClose, true);
        assert.equal(result.warnings.length, 1);
        assert.match(result.warnings[0], /atrás do upstream origin\/feature\/own.*\(1\)/);
      } finally { rmSync(base, { recursive: true, force: true }); }
    });
    it("upstream whose remote branch is gone counts the commits no remote has", () => {
      const { base, git, check } = setup();
      try {
        git("commit", "--allow-empty", "-m", "pushed then deleted");
        git("push", "-u", "origin", "feature/own");
        git("push", "origin", "--delete", "feature/own");
        const result = check();
        assert.deepEqual(result.errors, []);
        assert.equal(result.canClose, false);
        assert.ok(result.pending.some(p => p.includes("sumiu do remoto") && p.includes("(1)")), result.pending.join("\n"));
      } finally { rmSync(base, { recursive: true, force: true }); }
    });
  });
  describe("start-of-session snapshot (#11785)", () => {
    const setup = () => {
      const dir = mkdtempSync(join(tmpdir(), "session-close-snap-"));
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
      git("init", "-b", "feature/own");
      git("config", "user.email", "test@example.test"); git("config", "user.name", "Test");
      git("config", "core.autocrlf", "false");
      writeFileSync(join(dir, "tracked.ts"), "base\n");
      writeFileSync(join(dir, "other.ts"), "base\n");
      git("add", "."); git("commit", "-m", "base");
      git("branch", "base"); git("branch", "--set-upstream-to=base");
      // Dirt left by someone else before the session starts: a modified file, an untracked file inside an
      // untracked directory (`?? scratch/` in normal mode) and a deleted file.
      writeFileSync(join(dir, "tracked.ts"), "peer edit\n");
      mkdirSync(join(dir, "scratch"));
      writeFileSync(join(dir, "scratch", "_tmp_dl.ts"), "orphan\n");
      rmSync(join(dir, "other.ts"));
      const snapshot = captureDirtySnapshot(dir);
      assert.ok(snapshot);
      const run = (cmd: string, args: string[]) => cmd === "gh" ? "[]" : git(...args);
      // Session started after the dirt: the mtime fallback alone would also say "pre-existing" here, so the
      // cases below prove the snapshot path, not the mtime one (mtime is forced to "after start").
      const check = (snap: typeof snapshot | null = snapshot) => checkSessionClose(dir,
        { ...session, worktrees: [{ path: dir }] }, [], run, () => Date.parse(session.startedAt) + 1, () => snap);
      return { dir, git, snapshot, check };
    };
    it("session without edits in a dirty checkout can close, with preExisting listed", () => {
      const { dir, check } = setup();
      try {
        const result = check();
        assert.deepEqual(result.errors, []);
        assert.deepEqual(result.pending, []);
        assert.equal(result.canClose, true);
        assert.equal(result.preExisting.length, 3);
        const listed = result.preExisting.join("\n");
        assert.ok(listed.includes("tracked.ts") && listed.includes("scratch/_tmp_dl.ts") && listed.includes("other.ts"));
        assert.match(result.attribution[0], /foto do início da sessão/);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
    it("a touched mtime without content change is still pre-existing (hash, not mtime)", () => {
      const { dir, check } = setup();
      try {
        const future = new Date(Date.now() + 60_000);
        utimesSync(join(dir, "tracked.ts"), future, future);
        assert.equal(check().canClose, true);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
    it("editing a file that was already dirty blocks", () => {
      const { dir, check } = setup();
      try {
        writeFileSync(join(dir, "tracked.ts"), "peer edit\nsession edit\n");
        const result = check();
        assert.equal(result.canClose, false);
        assert.ok(result.pending.some(p => p.includes("tracked.ts")));
        assert.equal(result.preExisting.length, 2);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
    it("a new file (even inside an already-untracked directory) blocks", () => {
      const { dir, check } = setup();
      try {
        writeFileSync(join(dir, "scratch", "mine.ts"), "new\n");
        writeFileSync(join(dir, "fresh.ts"), "new\n");
        const result = check();
        assert.equal(result.canClose, false);
        const pending = result.pending.join("\n");
        assert.ok(pending.includes("scratch/mine.ts") && pending.includes("fresh.ts"));
        assert.ok(!pending.includes("_tmp_dl.ts"));
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
    it("staging a pre-existing file changes its status code and blocks", () => {
      const { dir, git, check } = setup();
      try {
        git("add", "tracked.ts");
        const result = check();
        assert.equal(result.canClose, false);
        assert.ok(result.pending.some(p => p.includes("tracked.ts")));
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
    it("without a snapshot falls back to mtime and says attribution was not possible", () => {
      const { dir, check } = setup();
      try {
        const result = check(null);
        // mtime forced to after the start: everything blocks, as before #11785.
        assert.equal(result.canClose, false);
        assert.deepEqual(result.preExisting, []);
        assert.match(result.attribution[0], /sem foto do início da sessão/);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
});

describe("#12307 session-close-check lista PRs pela REST, não pelo gh pr list (GraphQL)", () => {
  it("chama `gh api repos/{owner}/{repo}/pulls` com head={owner}:branch e nunca `gh pr list`", () => {
    const calls: string[][] = [];
    checkSessionClose("/repo", session, [], (cmd, args) => {
      if (cmd === "gh") calls.push(args);
      return clean(cmd, args);
    });
    assert.ok(calls.length > 0, "consultou o GitHub");
    for (const args of calls) {
      assert.equal(args[0], "api", JSON.stringify(args));
      assert.match(args[1], /^repos\/\{owner\}\/\{repo\}\/pulls\?state=open&per_page=100&head=\{owner\}:/);
      assert.match(args[1], /head=\{owner\}:feature%2Fown$/, "branch com / vai codificada");
      // O --jq mantém o formato {number,url,headRefName}; sem ele nenhuma PR bate com o branch.
      assert.deepEqual(args.slice(2), ["--jq", "[.[] | {number, url: .html_url, headRefName: .head.ref}]"]);
    }
  });
});

describe("#15437 PR da branch trocada por outra sessão no checkout compartilhado", () => {
  // Session started 2026-10-29T00:00:00Z = 1793232000 s. Reflog lines are newest first.
  const AFTER = 1793235600; // 1h after the start
  const BEFORE = 1793228400; // 1h before the start
  const prOf = (branch: string, reflog = "") => (cmd: string, args: string[]): string => {
    if (cmd === "git" && args[0] === "branch") return `${branch}\n`;
    if (cmd === "git" && args[0] === "reflog") return reflog;
    if (cmd === "gh" && args[1] !== "--paginate") return JSON.stringify([{ number: 15423, url: "u", headRefName: branch }]);
    return cmd === "gh" ? "" : clean(cmd, args);
  };
  const withMain: SessionRecord = { ...session, worktrees: [{ path: "/repo" }] };
  // #15585: the reflog only counts with another active session on the machine (the peers of `foreignOwner`).
  const activePeer: SessionRecord = { ...session, sessionId: "peer", branch: "site/produto-x", worktrees: [] };
  type RunFn = (cmd: string, args: string[], cwd: string) => string;
  const check = (s: SessionRecord, run: RunFn, peers: SessionRecord[] = [activePeer]) =>
    checkSessionClose("/repo", s, [], run, undefined, undefined, undefined, peers);
  const peerSwitch = `HEAD@{${AFTER}}\tcheckout: moving from feature/own to site/produto-x\n`
    + `HEAD@{${BEFORE}}\tcheckout: moving from master to feature/own\n`;
  it("HEAD do principal trocado depois do início da sessão: PR vai pra foreign e não bloqueia", () => {
    const result = check(withMain, prOf("site/produto-x", peerSwitch));
    assert.ok(!result.pending.some(p => p.startsWith("PR aberta")), result.pending.join("\n"));
    assert.ok(result.foreign.some(f => f.includes("#15423") && f.includes("site/produto-x")), result.foreign.join("\n"));
  });
  it("PR da branch em que o principal já estava no início da sessão continua bloqueando", () => {
    const result = check(withMain, prOf("feature/own", peerSwitch.split("\n")[1]));
    assert.ok(result.pending.some(p => p.startsWith("PR aberta: #15423")), result.pending.join("\n"));
    assert.deepEqual(result.foreign, []);
  });
  it("#15507: o beacon regravou record.branch com a branch do peer antes do check, e a PR segue foreign", () => {
    // The real flow: session-beacon.mjs runs on the PreToolUse of the very Bash call that runs this check and
    // writes `branch: readCurrentBranch(cwd)`, so `record.branch` equals the peer's branch here.
    const rewritten: SessionRecord = { ...withMain, branch: "site/produto-x" };
    const result = check(rewritten, prOf("site/produto-x", peerSwitch));
    assert.ok(!result.pending.some(p => p.startsWith("PR aberta")), result.pending.join("\n"));
    assert.ok(result.foreign.some(f => f.includes("#15423")), result.foreign.join("\n"));
  });
  it("falha ao ler o reflog: PR fica pendente (lado conservador) e vira aviso", () => {
    const result = check(withMain, (cmd, args) => {
      if (args[0] === "reflog") throw new Error("boom");
      return prOf("site/produto-x")(cmd, args);
    });
    assert.ok(result.pending.some(p => p.startsWith("PR aberta: #15423")), result.pending.join("\n"));
    assert.ok(result.warnings.some(w => w.includes("reflog")), result.warnings.join("\n"));
  });
  it("worktree próprio (fora do principal) nunca lê o reflog nem marca foreign", () => {
    const calls: string[] = [];
    const result = check(session, (cmd, args) => {
      calls.push(args[0]);
      return prOf("feature/other", peerSwitch)(cmd, args);
    });
    assert.ok(!calls.includes("reflog"));
    assert.deepEqual(result.foreign, []);
  });
  describe("#15585 a própria sessão trocou a branch do principal", () => {
    // The issue scenario: the session started on master, ran `git checkout -b fix/x`, committed and opened a PR.
    const ownSwitch = `HEAD@{${AFTER}}\tcheckout: moving from master to fix/x\n`;
    it("sem outra sessão ativa: a PR da branch nova fica pendente e canClose é false", () => {
      const result = check({ ...withMain, branch: "fix/x" }, prOf("fix/x", ownSwitch), []);
      assert.ok(result.pending.some(p => p.startsWith("PR aberta: #15423")), result.pending.join("\n"));
      assert.deepEqual(result.foreign, []);
      assert.equal(result.canClose, false);
    });
    it("sem outra sessão ativa o reflog nem é lido", () => {
      const calls: string[] = [];
      check(withMain, (cmd, args, cwd) => { calls.push(args[0]); return prOf("fix/x", ownSwitch)(cmd, args); }, []);
      assert.ok(!calls.includes("reflog"));
    });
  });
});

describe("#15507 branchAtSessionStart", () => {
  const start = Date.parse("2026-10-29T00:00:00Z");
  const s = start / 1000;
  it("sem checkout depois do início: a branch atual é a do início", () => {
    assert.equal(branchAtSessionStart(`HEAD@{${s - 10}}\tcheckout: moving from a to cur\n`, start, "cur"), "cur");
    assert.equal(branchAtSessionStart("", start, "cur"), "cur");
  });
  it("usa o 'from' do checkout mais antigo depois do início, ignorando commit/reset", () => {
    const reflog = [
      `HEAD@{${s + 30}}\tcheckout: moving from b to c`,
      `HEAD@{${s + 20}}\tcommit: x`,
      `HEAD@{${s + 10}}\tcheckout: moving from a to b`,
      `HEAD@{${s - 10}}\tcheckout: moving from z to a`,
    ].join("\n");
    assert.equal(branchAtSessionStart(reflog, start, "c"), "a");
  });
  it("início desconhecido não muda nada", () => {
    assert.equal(branchAtSessionStart(`HEAD@{${s + 10}}\tcheckout: moving from a to b`, NaN, "b"), "b");
  });
  it("lê o formato real do git reflog", () => {
    const dir = mkdtempSync(join(tmpdir(), "close-check-reflog-"));
    try {
      // #17822: o git não é Node; a data vem daqui para valer no relógio adiantado.
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: new Date().toISOString() } });
      git("init", "-q", "-b", "main");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
      const before = Date.now() - 5_000;
      git("checkout", "-q", "-b", "feat-x");
      const reflog = git("reflog", "show", "--date=unix", "--format=%gd%x09%gs", "HEAD");
      assert.equal(branchAtSessionStart(reflog, before, "feat-x"), "main", reflog);
      assert.equal(branchAtSessionStart(reflog, Date.now() + 60_000, "feat-x"), "feat-x");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("#14743 sujeira criada durante a sessão por OUTRA sessão ativa não trava o encerramento", () => {
  // Cenário da issue: o checkout principal é /repo, esta sessão editou scripts/x.ts (beacon ativo), outra sessão
  // interativa ativa no mesmo checkout modificou platform.config.json depois da foto de início desta.
  const own: SessionRecord = { ...session, worktrees: [{ path: "/repo" }], touched_paths: ["scripts/x.ts"], dirty_paths: [] };
  const peer: SessionRecord = { ...session, sessionId: "peer", branch: "master", worktrees: [], touched_paths: [] };
  const { touched_paths: _t, dirty_paths: _d, ...noBeacon } = own;
  const run = (status: string) => (cmd: string, args: string[]): string => {
    if (args[0] === "status") return status;
    if (args[0] === "diff") return status.split("\n").filter(Boolean).map(l => l.slice(3)).join("\n");
    return clean(cmd, args);
  };
  const check = (s: SessionRecord, status: string, peers: SessionRecord[]) =>
    checkSessionClose("/repo", s, [], run(status), () => undefined, () => null, () => null, peers);

  it("arquivo fora do beacon desta sessão, com outra sessão ativa: foreign, sem bloquear", () => {
    const result = check(own, " M platform.config.json\n", [peer]);
    assert.equal(result.canClose, true, JSON.stringify(result));
    assert.equal(result.foreign.length, 1);
    assert.match(result.foreign[0], /platform\.config\.json .*dono não declarado.*interactive peer/);
    assert.ok(!result.pending.some(p => p.startsWith("mudanças não commitadas")));
  });
  it("outra sessão declarou o caminho no beacon: foreign com o dono provável, mesmo sem beacon próprio", () => {
    const declared = { ...peer, dirty_paths: ["platform.config.json"] };
    const result = check(noBeacon, "M  platform.config.json\n", [declared]);
    assert.equal(result.canClose, true, JSON.stringify(result));
    assert.match(result.foreign[0], /declarado por outra sessão ativa: interactive peer/);
  });
  it("caminho no beacon desta sessão continua bloqueando, mesmo declarado por outra", () => {
    const declared = { ...peer, dirty_paths: ["scripts/x.ts"] };
    const result = check(own, " M scripts/x.ts\n", [declared]);
    assert.equal(result.canClose, false);
    assert.deepEqual(result.foreign, []);
  });
  it("sem outra sessão ativa, sem beacon próprio ou com entrada staged não declarada: bloqueia como antes", () => {
    assert.equal(check(own, "?? forgotten.txt\n", []).canClose, false, "sem peer");
    assert.equal(check(noBeacon, "?? forgotten.txt\n", [peer]).canClose, false, "sem beacon próprio");
    assert.equal(check(own, "A  staged.txt\n", [peer]).canClose, false, "staged é ação de sessão");
  });
  it("#14757: no worktree da própria sessão, arquivo fora do beacon com peers ativos bloqueia", () => {
    // Escrita por Bash (codegen, sed -i) no .claude/worktrees/foo da sessão não entra no beacon; nenhum peer
    // compartilha esse checkout, então o critério "ninguém declarou" não vale ali.
    const inWorktree: SessionRecord = { ...own, worktrees: [{ path: "/repo/.claude/worktrees/foo" }] };
    for (const status of ["?? gerado.ts\n", " M scripts/y.ts\n"]) {
      const result = check(inWorktree, status, [peer]);
      assert.equal(result.canClose, false, JSON.stringify(result));
      assert.deepEqual(result.foreign, []);
      assert.ok(result.pending.some(p => p.startsWith("mudanças não commitadas") && p.includes("foo")), status);
    }
  });
  it("#14757: no worktree da própria sessão, caminho declarado por outra sessão ativa segue foreign", () => {
    const inWorktree: SessionRecord = { ...own, worktrees: [{ path: "/repo/.claude/worktrees/foo" }] };
    const declared = { ...peer, dirty_paths: [".claude/worktrees/foo/gerado.ts"] };
    const result = check(inWorktree, "?? gerado.ts\n", [declared]);
    assert.equal(result.canClose, true, JSON.stringify(result));
    assert.match(result.foreign[0], /declarado por outra sessão ativa/);
  });
});

describe("#15199 sessão fora do registry", () => {
  const check = (extra: string[], run = clean) => checkSessionClose("/repo", undefined, extra, run,
    () => undefined, () => null, () => null, [], "ghost");

  it("com worktree limpo encerra, com warning e checkedWorktrees preenchido", () => {
    const result = check(["own", "/other"]);
    assert.equal(result.canClose, true, JSON.stringify(result));
    assert.deepEqual(result.checkedWorktrees, [resolve("/repo/own"), resolve("/other")]);
    assert.match(result.warnings[0], /sessão não registrada/);
  });
  it("com worktree sujo, commits, PR e stash recente fica pending", () => {
    const result = check(["own"], (cmd, args) => {
      if (args[0] === "status") return "?? forgotten.txt\n";
      if (args[0] === "rev-list") return "1\n";
      if (args[0] === "stash") return `a\tstash@{0}\t${Math.floor(Date.now() / 1000)}\twip\n`;
      if (cmd === "gh" && args[1] !== "--paginate") {
        return JSON.stringify([{ number: 7, url: "u", headRefName: "feature/own" }]);
      }
      return cmd === "gh" ? "" : clean(cmd, args);
    });
    assert.equal(result.canClose, false);
    for (const part of ["forgotten.txt", "não enviados", "PR aberta: #7", "stash"]) {
      assert.ok(result.pending.some(p => p.includes(part)), part);
    }
  });
  it("claim ativo no GitHub bloqueia; liberado não", () => {
    const at = new Date().toISOString();
    const comment = (body: string) => JSON.stringify({ body, author_association: "OWNER",
      issue_url: "https://api.github.com/repos/o/r/issues/5" });
    const claim = comment(`<!-- diaria-claim: v=1 kind=develop session=ghost host=x at=${at} -->`);
    const release = comment(`<!-- diaria-claim-release: v=1 session=ghost at=${at} -->`);
    const withComments = (lines: string) => check(["own"], (cmd, args) =>
      cmd === "gh" && args[1] === "--paginate" ? lines : clean(cmd, args));
    assert.deepEqual(withComments(claim).pending, ["claim no GitHub: o/r#5"]);
    assert.equal(withComments(`${claim}\n${release}`).canClose, true);
  });
  it("sem --worktree continua bloqueando e pede o caminho", () => {
    const result = check([]);
    assert.equal(result.canClose, false);
    assert.match(result.errors[0], /--worktree/);
  });
  it("aceita --worktree repetido", () => {
    assert.deepEqual(worktreeArgs(["--session-id", "x", "--worktree", "a", "--worktree=b"]), ["a", "b"]);
  });
});
