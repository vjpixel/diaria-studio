/**
 * #17582 — o guard `.claude/hooks/block-continuo-master-commit.mjs` lia a
 * branch com `git` de prazo 1 s e tratava qualquer erro como HEAD destacado:
 * sob carga, o commit em master passava sem aviso.
 *
 * O git lento é simulado por um preload (`--import`), como no teste do #17536:
 * o `ETIMEDOUT` é o do próprio `execFileSync`, com o prazo do hook.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BLOCK_REASON } from "../.claude/hooks/block-continuo-master-commit.mjs";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOOK = join(REPO, ".claude", "hooks", "block-continuo-master-commit.mjs");

const SLOW_GIT_PRELOAD = `
import cp from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const orig = cp.execFileSync;
cp.execFileSync = function (file, args, opts) {
  if (file === "git") {
    appendFileSync(process.env.SLOW_GIT_LOG, args.join(" ") + "\\n");
    return orig.call(this, process.execPath, ["-e", "setTimeout(() => {}, 15000)"], opts);
  }
  return orig.apply(this, arguments);
};
syncBuiltinESMExports();
`;

interface Fixture {
  repo: string;
  git: (...args: string[]) => void;
  /** Roda o hook como sessão continuo; `slow` troca o `git` por um que estoura o prazo. */
  hook: (slow?: boolean, command?: string) => { deny?: string; message?: string; raw: string };
}

function withRepo(run: (f: Fixture) => void): void {
  const tmp = mkdtempSync(join(tmpdir(), "continuo-17582-"));
  try {
    const repo = join(tmp, "repo");
    execFileSync("git", ["init", "-q", "-b", "master", repo]);
    const git = (...args: string[]) =>
      void execFileSync(
        "git",
        ["-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
        { cwd: repo, stdio: "ignore" },
      );
    git("commit", "-q", "--allow-empty", "-m", "init");
    const preload = join(tmp, "slow-git.mjs");
    writeFileSync(preload, SLOW_GIT_PRELOAD);
    const log = join(tmp, "slow-git.log");
    const hook: Fixture["hook"] = (slow = false, command = "git commit -m x") => {
      rmSync(log, { force: true });
      const args = slow ? ["--import", pathToFileURL(preload).href, HOOK] : [HOOK];
      const res = spawnSync(process.execPath, args, {
        input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: repo }),
        encoding: "utf8",
        env: { ...process.env, DIARIA_SESSION_KIND: "continuo", SLOW_GIT_LOG: log },
      });
      assert.equal(res.status, 0, res.stderr);
      // Sem isto o teste passaria à toa se o preload deixasse de interceptar.
      if (slow) assert.ok(existsSync(log) && readFileSync(log, "utf8") !== "", "o git lento não foi acionado");
      const raw = (res.stdout ?? "").trim();
      const out = raw ? JSON.parse(raw) : {};
      return { deny: out.hookSpecificOutput?.permissionDecisionReason, message: out.systemMessage, raw };
    };
    run({ repo, git, hook });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("#17582: git sem resposta não libera commit em master em silêncio", () => {
  it("git estoura o prazo em master: segue negado; em branch própria passa calado", () => {
    withRepo(({ git, hook }) => {
      assert.equal(hook(true).deny, BLOCK_REASON);
      git("checkout", "-q", "-b", "continuo/fix-1");
      assert.equal(hook(true).raw, "");
    });
  });

  it("HEAD destacado passa sem aviso, com o git respondendo ou não", () => {
    withRepo(({ git, hook }) => {
      git("checkout", "-q", "--detach");
      assert.equal(hook(false).raw, "");
      assert.equal(hook(true).raw, "");
    });
  });

  it("git lento e disco sem resposta: libera, mas com aviso visível", () => {
    withRepo(({ repo, hook }) => {
      writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/.invalid\n");
      const out = hook(true);
      assert.equal(out.deny, undefined);
      assert.match(out.message ?? "", /sem conferir.*#17582/);
    });
  });

  it("diretório do commit inexistente: não herda a branch do repo de cima, avisa", () => {
    withRepo(({ hook }) => {
      const out = hook(false, "cd nao-existe && git commit -m x");
      assert.equal(out.deny, undefined);
      assert.match(out.message ?? "", /#17582/);
    });
  });

  it("tag com o nome da branch protegida não esconde o master", () => {
    withRepo(({ git, hook }) => {
      git("tag", "master");
      assert.equal(hook().deny, BLOCK_REASON);
    });
  });
});
