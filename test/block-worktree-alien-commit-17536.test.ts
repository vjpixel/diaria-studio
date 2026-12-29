/**
 * #17536 — com a máquina carregada, o `git` do guard
 * `.claude/hooks/block-worktree-alien-commit.mjs` passa do prazo de 1 s e o
 * commit alheio era liberado sem aviso.
 *
 * O git lento é simulado por um preload (`--import`) que troca, só para
 * `git`, o programa executado por um `node` que dorme: o `ETIMEDOUT` é o do
 * próprio `execFileSync`, com o prazo do hook, igual no Windows e no Linux.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claimWorktree } from "../scripts/lib/session-registry.ts";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOOK = join(REPO, ".claude", "hooks", "block-worktree-alien-commit.mjs");
const hookModule: {
  BLOCK_REASON_CLAIM: string;
  BLOCK_REASON_BRANCH_DIVERGE: string;
  BLOCK_REASON_DETACHED: string;
} = await import(pathToFileURL(HOOK).href);
const { BLOCK_REASON_CLAIM, BLOCK_REASON_BRANCH_DIVERGE, BLOCK_REASON_DETACHED } = hookModule;

const SLOW_GIT_PRELOAD = `
import cp from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const orig = cp.execFileSync;
cp.execFileSync = function (file, args, opts) {
  if (file === "git" && args.includes(process.env.SLOW_GIT_ARG || args[0])) {
    appendFileSync(process.env.SLOW_GIT_LOG, args.join(" ") + "\\n");
    return orig.call(this, process.execPath, ["-e", "setTimeout(() => {}, 15000)"], opts);
  }
  return orig.apply(this, arguments);
};
syncBuiltinESMExports();
`;

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

interface Fixture {
  tmp: string;
  wt: string;
  /** Roda o hook com o `git` lento (`slowArg` restringe à chamada que leva esse argumento). */
  hook: (sessionId: string, slowArg?: string) => { deny?: string; message?: string; raw: string };
}

function withFixture(run: (f: Fixture) => void): void {
  const tmp = mkdtempSync(join(tmpdir(), "alien-commit-17536-"));
  try {
    const mainRepo = join(tmp, "main");
    const wt = join(tmp, "wt");
    mkdirSync(mainRepo, { recursive: true });
    git(["init", "-q"], mainRepo);
    git(["config", "user.email", "test@example.com"], mainRepo);
    git(["config", "user.name", "Test"], mainRepo);
    git(["config", "commit.gpgsign", "false"], mainRepo);
    writeFileSync(join(mainRepo, "README.md"), "x");
    git(["add", "."], mainRepo);
    git(["commit", "-q", "-m", "init"], mainRepo);
    git(["branch", "develop/fix-17536"], mainRepo);
    git(["worktree", "add", "-q", wt, "develop/fix-17536"], mainRepo);
    claimWorktree(resolve(git(["rev-parse", "--show-toplevel"], wt)), "sessao-dona", mainRepo, "develop/fix-17536");
    const preload = join(tmp, "slow-git.mjs");
    writeFileSync(preload, SLOW_GIT_PRELOAD);
    const log = join(tmp, "slow-git.log");

    const hook: Fixture["hook"] = (sessionId, slowArg = "") => {
      rmSync(log, { force: true });
      const res = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, HOOK], {
        input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git commit -m x" }, session_id: sessionId, cwd: wt }),
        encoding: "utf8",
        env: { ...process.env, SLOW_GIT_ARG: slowArg, SLOW_GIT_LOG: log },
      });
      assert.equal(res.status, 0, res.stderr);
      // Sem isto o teste passaria à toa se o preload deixasse de interceptar.
      assert.ok(existsSync(log) && readFileSync(log, "utf8") !== "", "o git lento não foi acionado");
      const raw = (res.stdout ?? "").trim();
      const out = raw ? JSON.parse(raw) : {};
      return { deny: out.hookSpecificOutput?.permissionDecisionReason, message: out.systemMessage, raw };
    };
    run({ tmp, wt, hook });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("#17536: git mais lento que o prazo não libera o commit em silêncio", () => {
  it("todas as chamadas estouram: commit de outra sessão segue negado; o da dona passa", () => {
    withFixture(({ hook }) => {
      assert.equal(hook("outra-sessao").deny, BLOCK_REASON_CLAIM);
      assert.equal(hook("sessao-dona").raw, "");
    });
  });

  it("só o --git-common-dir estoura: a claim ainda é achada no checkout principal", () => {
    withFixture(({ hook }) => {
      assert.equal(hook("outra-sessao", "--git-common-dir").deny, BLOCK_REASON_CLAIM);
    });
  });

  it("só a leitura do HEAD estoura: branch trocada por baixo segue negada", () => {
    withFixture(({ wt, hook }) => {
      git(["checkout", "-q", "-b", "develop/outra"], wt);
      assert.equal(hook("sessao-dona", "symbolic-ref").deny, BLOCK_REASON_BRANCH_DIVERGE);
    });
  });

  it("só o --git-path estoura: HEAD destacado sem operação é negado; com MERGE_HEAD passa", () => {
    withFixture(({ wt, hook }) => {
      git(["checkout", "-q", "--detach"], wt);
      assert.equal(hook("sessao-dona", "--git-path").deny, BLOCK_REASON_DETACHED);
      writeFileSync(resolve(wt, git(["rev-parse", "--git-path", "MERGE_HEAD"], wt)), git(["rev-parse", "HEAD"], wt));
      assert.equal(hook("sessao-dona", "--git-path").raw, "");
    });
  });

  it("git lento e disco ilegível: libera, mas com aviso visível (systemMessage)", () => {
    withFixture(({ wt, hook }) => {
      rmSync(resolve(git(["rev-parse", "--git-dir"], wt), "commondir"));
      const out = hook("outra-sessao");
      assert.equal(out.deny, undefined);
      assert.match(out.message ?? "", /sem conferir.*#17536/);
    });
  });
});
