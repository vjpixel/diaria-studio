/**
 * #16714 — `unclaim-issue` e `end` soltavam só o registro local: o marcador
 * `diaria-claim` no GitHub seguia valendo até 24h. O `gh` aqui é sempre falso
 * (injetado na função, ou script Node via `DIARIA_SESSION_REGISTRY_GH_BIN`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { releaseOwnGithubClaims, type ReleaseGhRun } from "../scripts/lib/unclaim-github-release.ts";
import { assessGithubClaims, formatClaimComment, formatReleaseComment } from "../scripts/lib/github-claim-marker.ts";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const claim = (sessionId: string, at = new Date(NOW - 3_600_000).toISOString()) => ({
  body: formatClaimComment({ kind: "overnight", sessionId, host: "300", at }),
  authorAssociation: "OWNER",
});
// Formato conferido em resposta real do `gh api graphql` (24/12/2026):
// `data.i0.issue.comments.nodes[].{body,authorAssociation}`; issue inexistente
// sai `data.i1.issue: null` + `errors[]`, com `data` das outras preservado.
const issueData = (...comments: unknown[]) => ({ issue: { comments: { nodes: comments } } });

function fakeGh(data: Record<string, unknown>, opts: { readStatus?: number; commentStatus?: number } = {}) {
  const calls: string[][] = [];
  const ghRun: ReleaseGhRun = (args) => {
    calls.push(args);
    if (args[0] === "api") {
      return { status: opts.readStatus ?? 0, stdout: JSON.stringify({ data }), stderr: "erro parcial" };
    }
    return { status: opts.commentStatus ?? 0, stdout: "", stderr: opts.commentStatus ? "boom" : "" };
  };
  return { calls, ghRun };
}

const run = (ghRun: ReleaseGhRun, issues: Array<number | { repo: string; number: number }>) =>
  releaseOwnGithubClaims({ sessionId: "s1", issues, ghRun, now: () => NOW });

describe("releaseOwnGithubClaims (#16714)", () => {
  it("posta release só na issue com marcador vivo da própria sessão, com uma leitura só", () => {
    const released = {
      body: formatReleaseComment({ sessionId: "s1", at: new Date(NOW - 60_000).toISOString() }),
      authorAssociation: "OWNER",
    };
    const { calls, ghRun } = fakeGh({
      i0: issueData(claim("s1")),
      i1: issueData(),
      i2: issueData(claim("outra")),
      i3: issueData(claim("s1"), released),
      i4: issueData(claim("s1", new Date(NOW - 30 * 3_600_000).toISOString())),
      i5: issueData({ ...claim("s1"), authorAssociation: "NONE" }),
    });

    const res = run(ghRun, [1, 2, 3, 4, 5, 6]);

    assert.deepEqual(res.map((r) => r.outcome), ["posted", ...Array(5).fill("no-live-claim")]);
    assert.equal(calls.filter((c) => c[0] === "api").length, 1);
    const posts = calls.filter((c) => c[0] === "issue");
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].slice(0, 5), ["issue", "comment", "1", "-R", "vjpixel/diaria-studio"]);
    assert.match(posts[0][6], /diaria-claim-release: v=1 session=s1 /);
  });

  it("claim refeita entre a leitura e o post continua viva (release leva o `at` da claim lida)", () => {
    const antiga = claim("s1");
    let nova: ReturnType<typeof claim> | undefined;
    let release = "";
    const ghRun: ReleaseGhRun = (args) => {
      if (args[0] === "api") {
        const stdout = JSON.stringify({ data: { i0: issueData(antiga) } });
        nova = claim("s1", new Date(NOW - 1000).toISOString());
        return { status: 0, stdout, stderr: "" };
      }
      release = args[6];
      return { status: 0, stdout: "", stderr: "" };
    };
    assert.equal(run(ghRun, [1])[0].outcome, "posted");
    const depois = assessGithubClaims([antiga, nova, { body: release, authorAssociation: "OWNER" }], {
      excludeSessionId: "s1",
      now: NOW,
    });
    assert.equal(depois?.ownClaim?.at, new Date(NOW - 1000).toISOString());
  });

  it("registro que voltou a segurar a issue depois da leitura: não posta", () => {
    let held = false;
    const { calls, ghRun } = fakeGh({ i0: issueData(claim("s1")) });
    const res = releaseOwnGithubClaims({
      sessionId: "s1",
      issues: [1],
      now: () => NOW,
      stillHeld: () => held,
      ghRun: (args, t) => {
        const r = ghRun(args, t);
        held = true;
        return r;
      },
    });
    assert.equal(res[0].outcome, "still-held");
    assert.equal(calls.length, 1);
  });

  it("issue de outro repo: lê e comenta no repo dela", () => {
    const { calls, ghRun } = fakeGh({ i0: issueData(claim("s1")) });
    const res = run(ghRun, [{ repo: "vjpixel/diaria-design", number: 21 }]);
    assert.deepEqual(res, [{ label: "vjpixel/diaria-design#21", outcome: "posted" }]);
    assert.match(calls[0][3], /owner: "vjpixel", name: "diaria-design"\) \{ issue\(number: 21\)/);
    assert.equal(calls[1][4], "vjpixel/diaria-design");
  });

  it("uma issue ilegível (gh sai != 0 com data parcial) não impede as outras", () => {
    const { ghRun } = fakeGh({ i0: null, i1: issueData(claim("s1")) }, { readStatus: 1 });
    assert.deepEqual(run(ghRun, [1, 2]).map((r) => r.outcome), ["failed", "posted"]);
  });

  it("falha do gh vira 'failed', sem lançar", () => {
    const semData: ReleaseGhRun = () => ({ status: 1, stdout: "", stderr: "sem rede" });
    assert.deepEqual(run(semData, [1]), [{ label: "#1", outcome: "failed", detail: "sem rede" }]);
    const lanca: ReleaseGhRun = () => {
      throw new Error("spawn");
    };
    assert.equal(run(lanca, [1])[0].outcome, "failed");
    const { ghRun } = fakeGh({ i0: issueData(claim("s1")) }, { commentStatus: 1 });
    assert.deepEqual(run(ghRun, [1]), [{ label: "#1", outcome: "failed", detail: "boom" }]);
  });

  it("sob node --test e sem gh falso, não chama nada", () => {
    assert.deepEqual(releaseOwnGithubClaims({ sessionId: "s1", issues: [1], env: { NODE_TEST_CONTEXT: "1" } }), []);
  });
});

// ─── CLI ──────────────────────────────────────────────────────────────────

const CLI = fileURLToPath(new URL("../scripts/lib/session-registry.ts", import.meta.url));
const TSX_LOADER = pathToFileURL(fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url))).href;

/** Registro temporário + `gh` falso: toda issue tem claim viva de `owner`. */
function setup(owner: string, opts: { failComment?: boolean; hang?: boolean; reclaimOnRead?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "unclaim-release-16714-"));
  mkdirSync(join(root, "data", "sessions"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "diaria-studio" }));
  writeFileSync(join(root, "platform.config.json"), JSON.stringify({ issue_repos: ["vjpixel/diaria-design"] }));
  const log = join(root, "gh.log");
  const stub = join(root, "gh-stub.cjs");
  const comment = claim(owner, new Date().toISOString());
  writeFileSync(
    stub,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (${!!opts.hang}) {
  setTimeout(() => {}, 10000);
} else if (args[0] === "api") {
  const reclaim = ${JSON.stringify(opts.reclaimOnRead ?? "")};
  if (reclaim) {
    require("node:child_process").execFileSync(process.execPath, [
      "--import", ${JSON.stringify(TSX_LOADER)}, ${JSON.stringify(CLI)},
      "claim-issue", "--kind", "overnight", "--session-id", "s1", "--issue", reclaim,
    ], { stdio: "ignore", env: { ...process.env, DIARIA_SESSION_REGISTRY_GH_BIN: "" } });
  }
  const data = {};
  for (const [, alias] of args[3].matchAll(/(i\\d+): repository/g)) data[alias] = ${JSON.stringify(issueData(comment))};
  process.stdout.write(JSON.stringify({ data }));
} else if (${!!opts.failComment}) {
  process.stderr.write("gh quebrado");
  process.exit(1);
}
`,
  );
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", TSX_LOADER, CLI, ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        DIARIA_SESSION_REGISTRY_GH_BIN: stub,
        DIARIA_INJECTED_SESSION_ID: "",
        ...(opts.hang ? { DIARIA_SESSION_REGISTRY_GH_TIMEOUT_MS: "500" } : {}),
      },
    });
  const posted = (): string[] =>
    !existsSync(log)
      ? []
      : readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as string[])
          .filter((a) => a[0] === "issue")
          .map((a) => `${a[4]}#${a[2]}`);
  const claims = (): unknown[] => {
    const dir = join(root, "data", "sessions");
    return readdirSync(dir)
      .filter((n) => n.endsWith("-s1.json"))
      .flatMap((n) => JSON.parse(readFileSync(join(dir, n), "utf8")).claimed_issues ?? []);
  };
  const start = (...issues: string[]) => {
    assert.equal(cli("register", "--kind", "overnight", "--session-id", "s1").status, 0);
    for (const i of issues) {
      const r = cli("claim-issue", "--kind", "overnight", "--session-id", "s1", "--issue", i);
      assert.equal(r.status, 0, r.stderr);
    }
  };
  return { cli, posted, claims, start, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const UNCLAIM = ["unclaim-issue", "--kind", "overnight", "--session-id", "s1"];

describe("CLI session-registry solta o marcador do GitHub (#16714)", () => {
  it("unclaim-issue individual, inclusive de outro repo", () => {
    const t = setup("s1");
    try {
      t.start("16418", "vjpixel/diaria-design#21");
      const a = t.cli(...UNCLAIM, "--issue", "16418");
      assert.equal(a.status, 0, a.stderr);
      assert.match(a.stdout, /#16418 release postado no GitHub/);
      assert.equal(t.cli(...UNCLAIM, "--issue", "vjpixel/diaria-design#21").status, 0);
      assert.deepEqual(t.posted(), ["vjpixel/diaria-studio#16418", "vjpixel/diaria-design#21"]);
    } finally {
      t.cleanup();
    }
  });

  it("lote: posta também para a claim local que já não existia, sem mudar o exit 1", () => {
    const t = setup("s1");
    try {
      t.start("601");
      const r = t.cli(...UNCLAIM, "--issues", "601,602");
      assert.equal(r.status, 1);
      assert.deepEqual(t.posted(), ["vjpixel/diaria-studio#601", "vjpixel/diaria-studio#602"]);
    } finally {
      t.cleanup();
    }
  });

  it("marcador de outra sessão: nada é postado", () => {
    const t = setup("outra");
    try {
      t.start("601");
      assert.equal(t.cli(...UNCLAIM, "--issue", "601").status, 0);
      assert.deepEqual(t.posted(), []);
    } finally {
      t.cleanup();
    }
  });

  it("claim que a mesma sessão ainda segura em outro registro não é solta", () => {
    const t = setup("s1");
    try {
      t.start("601");
      t.cli("unclaim-issue", "--kind", "develop", "--session-id", "s1", "--issue", "601");
      assert.deepEqual(t.claims(), [601]);
      assert.deepEqual(t.posted(), []);
    } finally {
      t.cleanup();
    }
  });

  it("falha do gh vira aviso: claim local solta e exit 0", () => {
    const t = setup("s1", { failComment: true });
    try {
      t.start("601");
      const r = t.cli(...UNCLAIM, "--issue", "601");
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /release no GitHub não confirmado \(gh quebrado\)/);
      assert.deepEqual(t.claims(), []);
    } finally {
      t.cleanup();
    }
  });

  it("claim refeita no registro durante a leitura: não posta release", () => {
    const t = setup("s1", { reclaimOnRead: "601" });
    try {
      t.start("601");
      const r = t.cli(...UNCLAIM, "--issue", "601");
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(t.claims(), [601]);
      assert.deepEqual(t.posted(), []);
    } finally {
      t.cleanup();
    }
  });

  for (const [caso, opts, aviso] of [
    ["gh falhando", { failComment: true }, /end #601: release no GitHub não confirmado \(gh quebrado\)/],
    ["gh estourando o timeout", { hang: true }, /end #601: release no GitHub não confirmado \(.*ETIMEDOUT/],
  ] as const) {
    it(`end com ${caso}: encerra, avisa e sai 0`, () => {
      const t = setup("s1", opts);
      try {
        t.start("601");
        const r = t.cli("end", "--kind", "overnight", "--session-id", "s1", "--allow-dirty");
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /session-registry: ended/);
        assert.match(r.stderr, aviso);
        assert.deepEqual(t.claims(), []);
      } finally {
        t.cleanup();
      }
    });
  }

  it("end solta os marcadores das issues que a sessão ainda segurava", () => {
    const t = setup("s1");
    try {
      t.start("601", "602");
      const r = t.cli("end", "--kind", "overnight", "--session-id", "s1", "--allow-dirty");
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(t.posted().sort(), ["vjpixel/diaria-studio#601", "vjpixel/diaria-studio#602"]);
    } finally {
      t.cleanup();
    }
  });
});
