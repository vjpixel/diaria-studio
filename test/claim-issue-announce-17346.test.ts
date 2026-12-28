/**
 * test/claim-issue-announce-17346.test.ts (#17346) — `claim-issue` de sessão
 * coordenadora publica o marcador `diaria-claim` no GitHub. O `gh` é sempre
 * falso (função injetada ou script em diretório temporário).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatClaimComment } from "../scripts/lib/github-claim-marker.ts";
import { announceOwnGithubClaims, type ReleaseGhRun } from "../scripts/lib/unclaim-github-release.ts";

const CLI = fileURLToPath(new URL("../scripts/lib/session-registry.ts", import.meta.url));
const TSX_LOADER = pathToFileURL(fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url))).href;

const claim = (sessionId: string, at = new Date().toISOString()) => ({
  body: formatClaimComment({ kind: "develop", sessionId, host: "neo", at }),
  authorAssociation: "OWNER",
});

/** `gh` em memória: a leitura devolve `comments` para toda issue pedida. */
function fakeGh(comments: unknown[], opts: { readFail?: boolean; postFail?: boolean } = {}) {
  const calls: string[][] = [];
  const ghRun: ReleaseGhRun = (args) => {
    calls.push(args);
    if (args[0] === "api") {
      if (opts.readFail) return { status: 1, stdout: "", stderr: "sem rede" };
      const data: Record<string, unknown> = {};
      for (const [, alias] of args[3].matchAll(/(i\d+): repository/g)) {
        data[alias] = { issue: { comments: { nodes: comments } } };
      }
      return { status: 0, stdout: JSON.stringify({ data }), stderr: "" };
    }
    return opts.postFail ? { status: 1, stdout: "", stderr: "boom" } : { status: 0, stdout: "", stderr: "" };
  };
  const posts = () => calls.filter((a) => a[0] === "issue");
  return { ghRun, posts };
}

describe("announceOwnGithubClaims (#17346)", () => {
  const base = { sessionId: "s1", kind: "develop", issues: [17321], host: "neo" };

  it("sem claim no GitHub: posta o marcador da sessão", () => {
    const gh = fakeGh([]);
    assert.deepEqual(announceOwnGithubClaims({ ...base, ghRun: gh.ghRun }), [{ label: "#17321", outcome: "posted" }]);
    assert.match(gh.posts()[0][6], /<!-- diaria-claim: v=1 kind=develop session=s1 host=neo at=/);
  });

  it("claim viva da própria sessão: não duplica", () => {
    const gh = fakeGh([claim("s1")]);
    assert.equal(announceOwnGithubClaims({ ...base, ghRun: gh.ghRun })[0].outcome, "already-announced");
    assert.equal(gh.posts().length, 0);
  });

  it("claim viva de outra sessão: não posta, a não ser com force", () => {
    const gh = fakeGh([claim("outra")]);
    assert.equal(announceOwnGithubClaims({ ...base, ghRun: gh.ghRun })[0].outcome, "held-by-other");
    assert.equal(gh.posts().length, 0);
    assert.equal(announceOwnGithubClaims({ ...base, force: true, ghRun: gh.ghRun })[0].outcome, "posted");
  });

  it("claim de sessão encerrada não segura o anúncio", () => {
    const gh = fakeGh([claim("outra", new Date(Date.now() - 60_000).toISOString())]);
    const endedSessions = new Map([["outra", new Date().toISOString()]]);
    assert.equal(announceOwnGithubClaims({ ...base, endedSessions, ghRun: gh.ghRun })[0].outcome, "posted");
  });

  it("falha do gh vira 'failed', sem lançar", () => {
    assert.equal(announceOwnGithubClaims({ ...base, ghRun: fakeGh([], { readFail: true }).ghRun })[0].outcome, "failed");
    assert.equal(announceOwnGithubClaims({ ...base, ghRun: fakeGh([], { postFail: true }).ghRun })[0].outcome, "failed");
  });

  it("sob node --test e sem gh falso, não chama nada", () => {
    assert.deepEqual(announceOwnGithubClaims({ ...base, env: { NODE_TEST_CONTEXT: "1" } }), []);
  });
});

/** Registro temporário + `gh` falso em script; `posted()` = `repo#N` comentados. */
function setup(opts: { fail?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "claim-announce-17346-"));
  mkdirSync(join(root, "data", "sessions"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "diaria-studio" }));
  writeFileSync(join(root, "platform.config.json"), JSON.stringify({ issue_repos: [] }));
  const log = join(root, "gh.log");
  writeFileSync(log, "");
  const stub = join(root, "gh-stub.cjs");
  writeFileSync(
    stub,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (${!!opts.fail}) {
  process.stderr.write("sem rede");
  process.exit(1);
}
if (args[0] === "api") {
  const data = {};
  for (const [, alias] of args[3].matchAll(/(i\\d+): repository/g)) data[alias] = { issue: { comments: { nodes: [] } } };
  process.stdout.write(JSON.stringify({ data }));
}
`,
  );
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", TSX_LOADER, CLI, ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, DIARIA_SESSION_REGISTRY_GH_BIN: stub, DIARIA_INJECTED_SESSION_ID: "" },
    });
  const posted = (): string[] =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((a) => a[0] === "issue")
      .map((a) => `${a[4]}#${a[2]}`);
  const register = (kind: string) => assert.equal(cli("register", "--kind", kind, "--session-id", "s1").status, 0);
  return { cli, posted, register, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const CLAIM = (kind: string) => ["claim-issue", "--kind", kind, "--session-id", "s1"];

describe("CLI claim-issue publica a claim no GitHub (#17346)", () => {
  it("sessão coordenadora: publica no mesmo passo, individual e em lote, sem mudar o stdout", () => {
    const t = setup();
    try {
      t.register("develop");
      const a = t.cli(...CLAIM("develop"), "--issue", "17321");
      assert.equal(a.status, 0, a.stderr);
      assert.match(a.stdout, /^session-registry: claim-issue ok \(claimed\) \[repoRoot=.*\]\n$/);
      assert.match(a.stderr, /#17321 claim publicada no GitHub/);
      const b = t.cli(...CLAIM("develop"), "--issues", "601,602");
      assert.equal(b.status, 0, b.stderr);
      assert.deepEqual(t.posted(), [
        "vjpixel/diaria-studio#17321",
        "vjpixel/diaria-studio#601",
        "vjpixel/diaria-studio#602",
      ]);
    } finally {
      t.cleanup();
    }
  });

  it("claim recusada no registro não é publicada", () => {
    const t = setup();
    try {
      t.register("develop");
      assert.equal(t.cli(...CLAIM("develop"), "--issue", "601").status, 0);
      const r = t.cli("claim-issue", "--kind", "overnight", "--session-id", "s2", "--issue", "601");
      assert.equal(r.status, 1);
      assert.deepEqual(t.posted(), ["vjpixel/diaria-studio#601"]);
    } finally {
      t.cleanup();
    }
  });

  it("sessão interativa não publica", () => {
    const t = setup();
    try {
      t.register("interactive");
      assert.equal(t.cli(...CLAIM("interactive"), "--issue", "601").status, 0);
      assert.deepEqual(t.posted(), []);
    } finally {
      t.cleanup();
    }
  });

  it("gh fora do ar: claim local vale, exit 0 e comando de recuperação no stderr", () => {
    const t = setup({ fail: true });
    try {
      t.register("overnight");
      const r = t.cli(...CLAIM("overnight"), "--issue", "601");
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /claim-issue ok \(claimed\)/);
      assert.match(
        r.stderr,
        /NÃO publicada.*check-pre-dispatch-claim\.ts --issues 601 --session-id s1 --kind overnight --announce/,
      );
    } finally {
      t.cleanup();
    }
  });
});
