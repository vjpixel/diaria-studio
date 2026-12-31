/** #17994: lacunas na conferência de claims da contínua. Um teste por item. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkContinuoPrSessionClaims } from "../scripts/lib/pr-session-claim-gate.ts";
import {
  checkContinuoUpdateBranch,
  updateBranchIssues,
  type GhList,
  type UpdateBranchPr,
} from "../scripts/lib/continuo-update-branch-guard.ts";
import { MAX_CLAIM_CHECK_ISSUES, prClaimIssues } from "../scripts/lib/pr-create-claim-check.ts";
import { checkPrClaims, type ClaimCheckDeps } from "../scripts/check-pr-create-preflight.ts";

const REPO = "vjpixel/diaria-studio";
const PR: UpdateBranchPr = { number: 1, title: "t", body: "REFS #17939", headRefName: "b" };
const marker = (session: string) => ({
  author_association: "OWNER",
  body: `<!-- diaria-claim: v=1 kind=overnight session=${session} host=Neo at=${new Date().toISOString()} -->`,
});
const noComments: GhList = () => [];

/** `data/sessions/` temporário, vazio ou com uma claim. */
function withRoot(claim: { sessionId: string; issue: number } | null, fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "claims-17994-"));
  try {
    mkdirSync(join(root, "data/sessions"), { recursive: true });
    if (claim) {
      const at = new Date().toISOString();
      writeFileSync(
        join(root, `data/sessions/interactive-Neo-${claim.sessionId}.json`),
        JSON.stringify({
          kind: "interactive", sessionId: claim.sessionId, machineTag: "Neo",
          startedAt: at, lastHeartbeat: at, claimed_issues: [claim.issue],
        }),
      );
    }
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const gate = (root: string, pr: UpdateBranchPr, ghList: GhList = noComments) =>
  checkContinuoPrSessionClaims(() => root, pr, REPO, undefined, true, ghList);
const update = (pr: UpdateBranchPr, ghList: GhList, claimed: number[] = []) =>
  checkContinuoUpdateBranch(pr, REPO, {
    ghList,
    registryClaims: (_repo, issue) => (claimed.includes(issue) ? [{ issue, sessionId: "s1", kind: "overnight" }] : []),
    endedSessions: () => new Map(),
  });

describe("claims da contínua (#17994)", () => {
  it("merge gate lê o marcador do GitHub e segura o merge se a leitura falha", () => {
    withRoot(null, (root) => {
      assert.match(gate(root, PR, () => [marker("outra-maquina")]).reason, /#17939 .*outra-maquina \(overnight\)/);
      const broken = gate(root, PR, () => {
        throw new Error("gh: Bad Gateway (HTTP 502)");
      });
      assert.equal(broken.ok, false);
      assert.match(broken.reason, /não conferidas.*502/);
    });
  });

  it("sufixo (#N) do título conta nos dois guards, sem afetar prClaimIssues", () => {
    for (const title of ["feat: x (#41)", "feat: x (#40, #41)", "feat: x (#41) (#99)"]) {
      const pr = { ...PR, title, body: "" };
      assert.ok(updateBranchIssues(pr).includes(41), title);
      assert.equal(update(pr, noComments, [41]).allow, false, title);
      withRoot({ sessionId: "s1", issue: 41 }, (root) => assert.equal(gate(root, pr).ok, false, title));
    }
    assert.deepEqual(updateBranchIssues({ ...PR, title: "ver (#41) depois", body: "" }), []);
    assert.deepEqual(prClaimIssues([], "b"), []);
  });

  it("estouro do teto de issues segura a PR nos dois guards e o preflight avisa", () => {
    const many = Array.from({ length: MAX_CLAIM_CHECK_ISSUES }, (_, i) => i + 1);
    const body = many.map((n) => `Closes #${n}`).join("\n");
    const pr = { ...PR, body: `${body}\nREFS #500`, headRefName: "overnight/fix-600-x" };
    const r = update(pr, noComments);
    assert.equal(r.allow, false);
    assert.match(r.allow ? "" : r.reason, /12 issues .*acima do teto/);
    withRoot(null, (root) => assert.match(gate(root, pr).reason, /acima do teto/));

    const deps: ClaimCheckDeps = {
      branch: () => "overnight/fix-600-x",
      repoRoot: () => "/repo",
      toplevel: () => null,
      envSessionId: () => "s0",
      worktreeSessionId: () => null,
      registryUnverifiable: () => null,
      registryHolder: () => null,
      fetchComments: () => [],
      endedSessions: () => new Map(),
      now: () => 0,
      elapsedMs: () => 0,
    };
    assert.match(checkPrClaims(body, deps).warn.join("\n"), /claim não conferida em #600/);
  });

  it("continuo-owner-session com CRLF vale no merge gate e no update-branch", () => {
    const pr = { ...PR, body: "REFS #17939\r\n<!-- continuo-owner-session: t9 -->\r\n" };
    withRoot({ sessionId: "t9", issue: 17939 }, (root) => assert.equal(gate(root, pr).ok, true));
    assert.equal(update(pr, (path) => (path.includes("/comments") ? [marker("t9")] : [])).allow, true);
  });

  it("410 nos comentários é issue apagada, sem marcador", () => {
    const gone: GhList = (path) => {
      if (path.includes("/comments")) throw new Error("gh api falhou: gh: Gone (HTTP 410)");
      return [];
    };
    assert.equal(update(PR, gone).allow, true);
  });

  it("'NÃO CLOSES' no corpo não apaga as issues do prefixo do título", () => {
    const pr = { ...PR, title: "fix(#41): x", body: "REFS #42, NÃO CLOSES" };
    assert.deepEqual(updateBranchIssues(pr).sort(), [41, 42]);
    withRoot({ sessionId: "s1", issue: 41 }, (root) => assert.equal(gate(root, pr).ok, false));
  });
});
