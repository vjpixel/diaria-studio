/**
 * test/trusted-item-author-16365.test.ts (#16365, #16364)
 *
 * Issue/PR de autor sem vínculo não vira trabalho autônomo; os autores reais
 * do repo continuam passando.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FAKE_GH_SKIP_WIN32, fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";
import {
  fetchOpenItemAuthors,
  fetchTrustedOpenPrNumbers,
  isTrustedItemAuthor,
  TRUSTED_ITEM_AUTHOR_JQ_SELECT,
  AUTHOR_ACCEPTED_LABEL,
  type ItemAuthor,
} from "../scripts/lib/trusted-item-author.ts";
import {
  classifyExecTrack,
  classifyExecTrackFromListItem,
  classifyExecTrackWithRule,
} from "../scripts/lib/issue-exec-track.ts";
import { findMissingConvergenceIssues } from "../scripts/lib/state-changed-tracker.ts";
import { parseIssues } from "../scripts/studio-ui/studio-issues.ts";
import { runDesbloqueioScan } from "../scripts/desbloqueia-scan.ts";
import { formatIssueThread, readIssueThread } from "../scripts/read-issue-thread.ts";

const author = (authorAssociation: string | null, login = "alguem", type = "User"): ItemAuthor => ({
  authorAssociation,
  login,
  type,
});

/**
 * Autores REAIS de issues e PRs de vjpixel/diaria-studio e diaria-design
 * (REST `GET /repos/{repo}/issues?state=all&since=2026-08-01`, lido em
 * 23/12/2026): só estes dois. Barrar qualquer um para a fila autônoma.
 */
const REAL_AUTHORS = [author("OWNER", "vjpixel"), author("CONTRIBUTOR", "github-actions[bot]", "Bot")];

const OUTSIDERS: [string, ItemAuthor | null][] = [
  ["NONE", author("NONE")],
  ["CONTRIBUTOR humano", author("CONTRIBUTOR")],
  ["FIRST_TIME_CONTRIBUTOR", author("FIRST_TIME_CONTRIBUTOR")],
  ["outro bot", author("NONE", "dependabot[bot]", "Bot")],
  ["login do bot sem tipo Bot", author("NONE", "github-actions[bot]", "User")],
  ["sem associação", author(null)],
  ["autor ausente", null],
];

describe("classifyExecTrack — autor da issue", () => {
  it("nenhum autor real é barrado", () => {
    for (const a of REAL_AUTHORS) {
      assert.equal(classifyExecTrack({ labels: ["P2"], body: "", author: a }), "overnight", a.login ?? "");
    }
    for (const assoc of ["MEMBER", "COLLABORATOR"]) assert.equal(isTrustedItemAuthor(author(assoc)), true);
  });

  for (const [name, a] of OUTSIDERS) {
    it(`${name} não é Overnight`, () => {
      const r = classifyExecTrackWithRule({ labels: ["P2", "triada-overnight"], body: "", author: a });
      assert.deepEqual([r.track, r.matched], ["bloqueada", "author:sem-vinculo"]);
    });
  }

  it("varredura sem o campo de autor não é Overnight", () => {
    assert.equal(classifyExecTrackFromListItem({ number: 1, labels: [], body: "" }), "bloqueada");
  });

  it("label autor-aceito devolve a issue ao fluxo normal", () => {
    assert.equal(classifyExecTrack({ labels: ["autor-aceito"], body: "", author: author("NONE") }), "overnight");
    assert.equal(classifyExecTrack({ labels: ["autor-aceito", "windows"], body: "", author: null }), "develop");
  });

  it("fechada e engavetada seguem fora de rodada", () => {
    assert.equal(classifyExecTrack({ labels: ["on-hold"], body: "", author: null }), "fora-de-rodada");
    assert.equal(classifyExecTrack({ labels: [], body: "", state: "CLOSED", author: null }), "fora-de-rodada");
  });

  it("convergência da rodada não cobra issue sem vínculo", () => {
    const missing = findMissingConvergenceIssues(
      [
        { number: 1, labels: [], body: "", author: author("NONE") },
        { number: 2, labels: [], body: "", author: author("OWNER") },
      ],
      new Set(),
    );
    assert.deepEqual(missing, [2]);
  });

  it("Triagem do Studio usa o mesmo veredito", () => {
    const [t] = parseIssues([{ number: 1, title: "t", url: "u", state: "OPEN", body: "", restAuthor: author("NONE") }]);
    assert.equal(t.execTrackMatched, "author:sem-vinculo");
  });
});

describe("leitura REST de autores", () => {
  const line = (number: number, assoc: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ number, author_association: assoc, user: { login: "u", type: "User" }, ...extra });

  it("uma chamada paginada por repo, não uma por issue", () => {
    const calls: string[][] = [];
    const res = fetchOpenItemAuthors("o/r", (a) => {
      calls.push(a);
      return { status: 0, stdout: `${line(1, "OWNER")}\n${line(2, "NONE")}\n` };
    });
    assert.ok("authors" in res);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], "--paginate");
    assert.equal(isTrustedItemAuthor(res.authors.get(1)), true);
    assert.equal(isTrustedItemAuthor(res.authors.get(2)), false);
    assert.equal(isTrustedItemAuthor(res.authors.get(3)), false);
  });

  it("falha de leitura é erro, nunca mapa vazio", () => {
    assert.ok("error" in fetchOpenItemAuthors("o/r", () => ({ status: 1, stdout: "", stderr: "HTTP 502" })));
    assert.ok("error" in fetchOpenItemAuthors("o/r", () => ({ status: 0, stdout: "{quebrado" })));
  });

  it("PR: fork, repo apagado, campo ausente e autor sem vínculo ficam fora", () => {
    const same = { head_repo: "o/r", base_repo: "o/r" };
    const res = fetchTrustedOpenPrNumbers("o/r", () => ({
      status: 0,
      stdout: [
        line(1, "OWNER", same),
        line(2, "OWNER", { head_repo: "x/r", base_repo: "o/r" }),
        line(3, "OWNER", { head_repo: null, base_repo: "o/r" }),
        line(4, "OWNER"),
        line(5, "NONE", same),
      ].join("\n"),
    }));
    assert.ok("trusted" in res);
    assert.deepEqual([...res.trusted], [1]);
  });
});

describe("read-issue-thread marca título e corpo", () => {
  const run = (assoc: string) => (args: string[]) => ({
    stdout: args.includes("--paginate")
      ? ""
      : JSON.stringify({ number: 1, title: "t", state: "open", body: "b", author_association: assoc, user: { login: "x" } }),
  });

  it("autor sem vínculo sai marcado antes do título", () => {
    const res = readIssueThread(1, { run: run("NONE") });
    assert.ok("thread" in res);
    assert.equal(res.thread.authorTrusted, false);
    assert.match(formatIssueThread(res.thread), /^AUTOR SEM VÍNCULO/);
  });

  it("dono não é marcado", () => {
    const res = readIssueThread(1, { run: run("OWNER") });
    assert.ok("thread" in res);
    assert.doesNotMatch(formatIssueThread(res.thread), /SEM VÍNCULO/);
  });
});

describe("continuo-pr-review.sh — paridade do filtro de autor", () => {
  it("as duas listagens (studio e design) repetem o literal da lib", () => {
    const src = readFileSync(new URL("../hermes/scripts/continuo-pr-review.sh", import.meta.url), "utf8");
    assert.equal(src.split(TRUSTED_ITEM_AUTHOR_JQ_SELECT).length - 1, 2);
  });
});

describe("opus-daily-diff-review.sh — filtro das issues abertas (#16481)", () => {
  it("repete o predicado da lib e também aceita `autor-aceito`", () => {
    const src = readFileSync(new URL("../hermes/scripts/opus-daily-diff-review.sh", import.meta.url), "utf8");
    const predicado = TRUSTED_ITEM_AUTHOR_JQ_SELECT.slice("select(".length, -1);
    assert.ok(src.includes(`select(([.labels[]?.name] | index("${AUTHOR_ACCEPTED_LABEL}")) or (${predicado}))`));
    assert.doesNotMatch(src.replace(/^\s*#.*$/gm, ""), /gh issue list/);
  });
});

describe("seletor do conserto de CI ignora fork (#16364)", () => {
  it("PR continuo/* de fork nunca chega a ter o CI consultado", { skip: FAKE_GH_SKIP_WIN32 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "fixer-fork-16364-"));
    try {
      const rest = JSON.stringify({
        number: 5,
        author_association: "OWNER",
        user: { login: "vjpixel", type: "User" },
        head_repo: "outro/diaria-studio",
        base_repo: "vjpixel/diaria-studio",
      });
      writeFakeGh(
        dir,
        `#!/usr/bin/env bash
if [ "$1" = "pr" ]; then echo '[{"number":5,"headRefName":"continuo/fix-1-x","labels":[]}]'; exit 0; fi
if [ "$1" = "api" ]; then echo '${rest}'; exit 0; fi
exit 9
`,
      );
      const r = spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/check-continuo-ci-fixer-candidate.ts"],
        { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", env: fakeGhEnv(dir) },
      );
      assert.deepEqual(JSON.parse(r.stdout), { candidate: null, checked: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("desbloqueia: issue barrada por autor não vira pergunta", () => {
  it("vai para o grupo autorSemVinculo, com o que destrava, sem ler a thread", () => {
    const calls: string[][] = [];
    const report = runDesbloqueioScan(".", {
      runGh: (args) => {
        calls.push(args);
        if (args[0] === "api") {
          const line = JSON.stringify({ number: 7, author_association: "NONE", user: { login: "x", type: "User" } });
          return { status: 0, stdout: line, stderr: "" };
        }
        const issue = { number: 7, title: "t", labels: [{ name: "external-blocker" }], body: "", state: "OPEN" };
        return { status: 0, stdout: JSON.stringify([issue]), stderr: "" };
      },
    });
    assert.deepEqual(report.autorSemVinculo.map((i) => i.number), [7]);
    assert.match(report.autorSemVinculo[0].destrava, /autor-aceito/);
    assert.deepEqual(report.precisaPergunta, []);
    assert.deepEqual(report.bloqueioConfirmado, []);
    assert.equal(calls.some((c) => c[1] === "view"), false);
  });
});

describe("merge gate (CLI) confere a origem da PR (#16364)", () => {
  const run = (isCrossRepository: boolean, association: string) => {
    const dir = mkdtempSync(join(tmpdir(), "gate-origem-16364-"));
    try {
      const view = JSON.stringify({ isDraft: false, isCrossRepository, headRefOid: "a".repeat(40), mergeable: "MERGEABLE", additions: 1, deletions: 0, files: [], labels: [], body: "", comments: [], reviews: [] });
      const rest = JSON.stringify({ author_association: association, user: { login: "u", type: "User" } });
      writeFakeGh(
        dir,
        `#!/usr/bin/env bash
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then echo '${view}'; exit 0; fi
if [ "$1" = "api" ] && [ "$2" = "repos/{owner}/{repo}/pulls/5" ]; then echo '${rest}'; exit 0; fi
exit 1
`,
      );
      const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/check-continuo-merge-gate.ts", "--pr", "5"], {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        encoding: "utf8",
        env: fakeGhEnv(dir),
      });
      assert.ok(r.stdout.trim().startsWith("{"), `exit ${r.status}: ${r.stderr}`);
      return JSON.parse(r.stdout.trim().split("\n")[0]) as { action: string; reason: string };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  for (const [name, fork, assoc] of [["fork", true, "OWNER"], ["autor sem vínculo", false, "NONE"]] as const) {
    it(`${name} → escalate pelo portão de origem`, { skip: FAKE_GH_SKIP_WIN32 }, () => {
      const out = run(fork, assoc);
      assert.equal(out.action, "escalate");
      assert.match(out.reason, /#16364/);
    });
  }
});
