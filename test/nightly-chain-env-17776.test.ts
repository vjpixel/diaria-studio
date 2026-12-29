/**
 * #17776: as duas sessões da cadeia noturna não recebem as chaves do `.env`, e
 * os scripts que elas abrem (checkout e worktree) continuam lendo o arquivo.
 * Tudo com `.env` falso, `claude` falso e árvore temporária.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DAILY_REVIEW_SCRIPT,
  EXIT_DOTENV_NOT_LOADED,
  EXIT_GH_UNAUTHENTICATED,
  EXIT_OVERNIGHT_FAILED,
  OVERNIGHT_BG_WAIT_CEILING_MS,
  buildOvernightEnv,
  buildReviewEnv,
  defaultCheckGhAuth,
  main,
  type NightlyChainDeps,
} from "../scripts/overnight/run-nightly-chain.ts";
import { loadDotenvForScript } from "../scripts/lib/stage-child-dotenv.mjs";
import { DOTENV_FAILURE_FILE_ENV, restrictedChildEnv } from "../scripts/lib/stage-child-env.ts";
import { suiteChildEnv } from "../scripts/run-tests.ts";
import { tempDir } from "./_helpers/temp-dir.ts";

const ROOT = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);

/** Como o unit entrega: o `.env` inteiro (valores falsos) mais o que é da máquina. */
const UNIT_ENV = {
  KIT_API_KEY: "unit-kit",
  ANTHROPIC_API_KEY: "unit-anthropic",
  GOOGLE_ADS_SERVICE_ACCOUNT_JSON: "unit-json",
  MAKE_LINKEDIN_WEBHOOK_URL: "unit-webhook",
  CLOUDFLARE_WORKERS_TOKEN: "unit-cf",
  GH_TOKEN: "unit-gh",
  EDITOR_EMAIL: "editor@example.com",
};
const SECRETS = ["KIT_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_ADS_SERVICE_ACCOUNT_JSON", "MAKE_LINKEDIN_WEBHOOK_URL", "CLOUDFLARE_WORKERS_TOKEN"];

/** Checkout temporário com o preload real, um `claude` falso e um worktree. */
function fakeTree() {
  const root = tempDir("nightly-env-");
  const lib = join(root, "scripts", "lib");
  mkdirSync(lib, { recursive: true });
  cpSync(join(ROOT, "scripts", "lib", "stage-child-dotenv.mjs"), join(lib, "stage-child-dotenv.mjs"));
  cpSync(dirname(require.resolve("dotenv/package.json")), join(root, "node_modules", "dotenv"), { recursive: true });
  writeFileSync(join(root, ".env"), "KIT_API_KEY=arquivo-kit\n");
  const worktree = join(root, ".claude", "worktrees", "w1");
  for (const dir of [join(root, "scripts"), join(worktree, "scripts")]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "probe.ts"), 'const v: string = process.env.KIT_API_KEY ?? "sem-chave";\nprocess.stdout.write(v);\n');
  }
  const bin = join(root, "bin");
  mkdirSync(bin);
  const tsx = join(dirname(require.resolve("tsx/package.json")), "dist", "cli.mjs");
  const claude = join(bin, "claude");
  writeFileSync(
    claude,
    [
      "#!/bin/sh",
      // A barreira da suíte repõe as marcas e o preload dela no 1º filho; o `claude` falso as tira.
      "unset DIARIA_TEST_SUITE NODE_TEST_CONTEXT",
      'export NODE_OPTIONS="$CHAIN_NODE_OPTIONS"',
      'env > "$PWD/claude-env.txt"',
      `"${process.execPath}" "${tsx}" scripts/probe.ts > probe-main.txt`,
      `cd .claude/worktrees/w1 && "${process.execPath}" "${tsx}" scripts/probe.ts > ../../../probe-worktree.txt`,
      "",
    ].join("\n"),
  );
  chmodSync(claude, 0o755);
  return { root, claude };
}

/** O env real da cadeia aponta o preload deste repo; a prova usa a cópia da árvore. */
function pointPreloadAt(env: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  const copy = pathToFileURL(join(root, "scripts", "lib", "stage-child-dotenv.mjs")).href;
  const preload = /--import=file:\S*stage-child-dotenv\.mjs/;
  assert.match(env.NODE_OPTIONS ?? "", preload);
  return { ...env, NODE_OPTIONS: env.NODE_OPTIONS!.replace(preload, `--import=${copy}`) };
}

describe("ambiente da cadeia noturna (#17776)", () => {
  for (const [sessao, build] of [
    ["overnight", (env: NodeJS.ProcessEnv) => buildOvernightEnv(env)],
    ["review", (env: NodeJS.ProcessEnv) => buildReviewEnv(env, "/opt/claude-bin/claude")],
  ] as const) {
    it(`${sessao}: claude falso sem chaves; script do checkout e do worktree leem o .env`, { skip: process.platform === "win32" }, () => {
      const { root, claude } = fakeTree();
      const env = pointPreloadAt(build({ PATH: process.env.PATH, HOME: root, ...UNIT_ENV }), root);
      const r = spawnSync(claude, [], { cwd: root, env: { ...env, CHAIN_NODE_OPTIONS: env.NODE_OPTIONS }, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      const seen = new Map(
        readFileSync(join(root, "claude-env.txt"), "utf8")
          .split("\n")
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const),
      );
      assert.deepEqual(SECRETS.filter((k) => seen.has(k)), []);
      assert.equal(seen.get("GH_TOKEN"), "unit-gh");
      assert.equal(seen.get("EDITOR_EMAIL"), "editor@example.com");
      assert.equal(seen.get("DISABLE_AUTOUPDATER"), "1");
      assert.equal(seen.get("ENABLE_CLAUDEAI_MCP_SERVERS"), "false");
      if (sessao === "overnight") {
        assert.equal(seen.get("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS"), String(OVERNIGHT_BG_WAIT_CEILING_MS));
        assert.equal(seen.get("CLAUDE_CODE_FORK_SUBAGENT"), "0");
      }
      assert.equal(readFileSync(join(root, "probe-main.txt"), "utf8"), "arquivo-kit");
      assert.equal(readFileSync(join(root, "probe-worktree.txt"), "utf8"), "arquivo-kit");
    });
  }

  it("worktree só recebe o .env quando a cadeia liga a opção", () => {
    const root = tempDir("nightly-env-wt-");
    writeFileSync(join(root, ".env"), "KIT_API_KEY=arquivo-kit\n");
    const wt = join(root, ".claude", "worktrees", "w1");
    const script = join(wt, "scripts", "a.ts");
    assert.equal(loadDotenvForScript(script, { root, env: {} }), false);
    const env: NodeJS.ProcessEnv = { DIARIA_DOTENV_WORKTREES: "1" };
    assert.equal(loadDotenvForScript(join(wt, "test", "a.ts"), { root, env }), false);
    assert.equal(loadDotenvForScript(join(root, ".claude", "outra", "a.mjs"), { root, env }), false);
    assert.equal(loadDotenvForScript(join(wt, "scripts", "lib", "tree-kill-exec.mjs"), { root, env }), false);
    assert.equal(loadDotenvForScript(script, { root, env }), true);
    assert.equal(env.KIT_API_KEY, "arquivo-kit");
  });

  it("a suíte rodada dentro da cadeia não herda o registro de falhas dela", () => {
    const env = suiteChildEnv({ [DOTENV_FAILURE_FILE_ENV]: "/x", DIARIA_DOTENV_WORKTREES: "1" });
    assert.equal(env[DOTENV_FAILURE_FILE_ENV], undefined);
    assert.equal(env.DIARIA_DOTENV_WORKTREES, undefined);
  });
});

function chain(opts: { gh?: "ok" | "missing" | "unknown"; dotenvFails?: boolean; overnightStatus?: number } = {}) {
  const root = tempDir("nightly-env-chain-");
  mkdirSync(join(root, "hermes", "scripts"), { recursive: true });
  writeFileSync(join(root, DAILY_REVIEW_SCRIPT), "#!/usr/bin/env bash\nexit 0\n");
  const calls: string[] = [];
  const logs: string[] = [];
  const deps: NightlyChainDeps = {
    spawn: ((cmd: string, _args: string[], o: { env: NodeJS.ProcessEnv }) => {
      calls.push(cmd);
      if (opts.dotenvFails && cmd !== "bash") {
        writeFileSync(o.env[DOTENV_FAILURE_FILE_ENV]!, `${JSON.stringify({ code: "ENOENT", script: "a.ts" })}\n`);
      }
      return { pid: 1, output: [], stdout: "", stderr: "", status: cmd === "bash" ? 0 : (opts.overnightStatus ?? 0), signal: null };
    }) as unknown as NightlyChainDeps["spawn"],
    resolveClaudeBin: () => "/opt/claude-bin/claude",
    hasActiveOvernight: () => false,
    env: { PATH: "/usr/bin:/bin" },
    log: (l) => logs.push(l),
    checkGhAuth: () => opts.gh ?? "ok",
  };
  return { code: main(root, deps), calls, logs: logs.join("\n") };
}

describe("falta de variável aparece no exit code (#17776)", () => {
  it("gh sem credencial: overnight não sobe e a unit sai com código próprio", () => {
    const r = chain({ gh: "missing" });
    assert.equal(r.code, EXIT_GH_UNAUTHENTICATED);
    assert.deepEqual(r.calls, ["bash"]);
    assert.match(r.logs, /PULADO — gh sem credencial/);
  });

  it("gh inconclusivo só avisa", () => {
    const r = chain({ gh: "unknown" });
    assert.equal(r.code, 0);
    assert.equal(r.calls.length, 2);
  });

  it(".env não carregado num script: exit próprio, mesmo com o claude saindo 0", () => {
    const r = chain({ dotenvFails: true });
    assert.equal(r.code, EXIT_DOTENV_NOT_LOADED);
    assert.match(r.logs, /\.env NÃO CARREGADO em 1 execução\(ões\) de script \(ENOENT\): a\.ts/);
  });

  it("falha do overnight vence a do .env", () => {
    assert.equal(chain({ dotenvFails: true, overnightStatus: 1 }).code, EXIT_OVERNIGHT_FAILED);
  });

  it("gh auth token: missing só com exit != 0 ou ENOENT, e após 2ª tentativa; saída nunca capturada", () => {
    const fake = (...results: object[]) =>
      ((_c: string, a: string[], o: { stdio: string }) => {
        assert.deepEqual(a, ["auth", "token"]);
        assert.equal(o.stdio, "ignore");
        return results.length > 1 ? results.shift() : results[0];
      }) as unknown as typeof spawnSync;
    const failed = (code: string) => ({ status: null, error: Object.assign(new Error(), { code }) });
    assert.equal(defaultCheckGhAuth({}, fake({ status: 0 })), "ok");
    assert.equal(defaultCheckGhAuth({}, fake({ status: 1 })), "missing");
    assert.equal(defaultCheckGhAuth({}, fake(failed("ENOENT"))), "missing");
    for (const code of ["ETIMEDOUT", "EAGAIN", "ENOMEM"]) assert.equal(defaultCheckGhAuth({}, fake(failed(code))), "unknown", code);
    assert.equal(defaultCheckGhAuth({}, fake({ status: null, signal: "SIGKILL" })), "unknown");
    assert.equal(defaultCheckGhAuth({}, fake({ status: 1 }, { status: 0 })), "ok");
  });
});

describe("sessões de review: review_unset_secrets (#17776)", () => {
  it("tira os mesmos nomes que restrictedChildEnv", { skip: process.platform === "win32" }, () => {
    const names = [...Object.keys(UNIT_ENV), "CLARICE_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "SSH_AUTH_SOCK", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "app_token", "X_PAT", "X_PATH", "MY_COOKIE", "GIT_CONFIG_KEY_0"];
    const env = Object.fromEntries(names.map((n) => [n, "v"]));
    const lib = join(ROOT, "hermes", "scripts", "lib", "review-session.sh");
    const out = execFileSync("bash", ["-c", 'set -euo pipefail; source "$1"; review_unset_secrets; compgen -e', "bash", lib], {
      env: { ...env, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    }).split("\n");
    assert.deepEqual(names.filter((n) => out.includes(n)).sort(), Object.keys(restrictedChildEnv(env)).sort());
  });

  it("variável readonly: devolve erro nomeado e o claude não abre", { skip: process.platform === "win32" }, () => {
    const lib = join(ROOT, "hermes", "scripts", "lib", "review-session.sh");
    const r = spawnSync("bash", ["-c", 'set -euo pipefail; source "$1"; readonly APP_TOKEN; (review_unset_secrets && echo ABRIU)', "bash", lib], {
      env: { APP_TOKEN: "v", PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout, /ABRIU/);
    assert.match(r.stderr, /não foi possível tirar APP_TOKEN/);
  });

  it("os dois scripts chamam antes do claude -p", () => {
    for (const script of ["opus-daily-diff-review.sh", "continuo-pr-review.sh"]) {
      const source = readFileSync(join(ROOT, "hermes", "scripts", script), "utf8");
      assert.match(source, /cd "\$REVIEW_WORK_TREE" && review_unset_secrets && echo "\$PROMPT" \| env /, script);
    }
  });
});

describe("preload nunca derruba o processo (#17776)", () => {
  /** Árvore com o preload e SEM `node_modules`: o checkout principal com instalação incompleta. */
  function bareTree() {
    const root = tempDir("nightly-env-nodeps-");
    mkdirSync(join(root, "scripts", "lib"), { recursive: true });
    mkdirSync(join(root, "hooks"));
    cpSync(join(ROOT, "scripts", "lib", "stage-child-dotenv.mjs"), join(root, "scripts", "lib", "stage-child-dotenv.mjs"));
    writeFileSync(join(root, ".env"), "KIT_API_KEY=arquivo-kit\n");
    writeFileSync(join(root, "hooks", "guard.mjs"), "process.exit(2);\n");
    writeFileSync(join(root, "scripts", "a.mjs"), "process.stdout.write('rodou');\n");
    return root;
  }
  // A barreira da suíte repõe as marcas de teste no filho; um `--import` anterior as tira.
  const UNMARK = "data:text/javascript,delete process.env.DIARIA_TEST_SUITE;delete process.env.NODE_TEST_CONTEXT";
  const run = (root: string, args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const preload = pathToFileURL(join(root, "scripts", "lib", "stage-child-dotenv.mjs")).href;
    return spawnSync(process.execPath, ["--import", UNMARK, "--import", preload, ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...extra },
      encoding: "utf8",
    });
  };

  it("node -e e hook fora de scripts/ seguem saindo 2", () => {
    const root = bareTree();
    for (const args of [["-e", "process.exit(2)"], [join(root, "hooks", "guard.mjs")]]) {
      const r = run(root, args);
      assert.equal(r.status, 2, r.stderr);
    }
  });

  it("script de scripts/ roda, avisa e registra DOTENV_AUSENTE", () => {
    const root = bareTree();
    const file = join(root, "falhas.jsonl");
    const r = run(root, [join(root, "scripts", "a.mjs")], { [DOTENV_FAILURE_FILE_ENV]: file });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "rodou");
    assert.match(r.stderr, /dotenv ausente ou quebrado/);
    assert.equal(JSON.parse(readFileSync(file, "utf8").trim()).code, "DOTENV_AUSENTE");
  });

  it("run-heavy.ts não recebe o .env", () => {
    const root = tempDir("nightly-env-heavy-");
    writeFileSync(join(root, ".env"), "KIT_API_KEY=arquivo-kit\n");
    assert.equal(loadDotenvForScript(join(root, "scripts", "run-heavy.ts"), { root, env: {} }), false);
  });
});
