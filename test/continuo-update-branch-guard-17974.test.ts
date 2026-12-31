/** #17974: a contínua não cria commit em PR de rodada ativa nem em PR no trem. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkContinuoPrSessionClaims, checkPrSessionClaims } from "../scripts/lib/pr-session-claim-gate.ts";
import {
  checkContinuoUpdateBranch,
  openTrainMembers,
  registryDeps,
  updateBranchIssues,
  type UpdateBranchGuardDeps,
  type UpdateBranchPr,
} from "../scripts/lib/continuo-update-branch-guard.ts";

const REPO = "vjpixel/diaria-studio";
// Formato do incidente (PR #17951): só REFS, issue no nome da branch.
const PR: UpdateBranchPr = {
  number: 17951,
  title: "fix(memoria): regenerar não apaga linha (#17939)",
  body: "REFS #17939, NÃO CLOSES (falta aplicar na memória viva)",
  headRefName: "overnight/fix-17939-memory-index",
};
const claim = (kind: string, sessionId: string) => ({ issue: 17939, sessionId, kind });
const marker = (kind: string, session: string) => ({
  author_association: "OWNER",
  body: `<!-- diaria-claim: v=1 kind=${kind} session=${session} host=Neo at=${new Date().toISOString()} -->`,
});

function deps(over: { prs?: unknown[]; comments?: unknown[]; registry?: ReturnType<typeof claim>[]; fail?: string } = {}): UpdateBranchGuardDeps {
  return {
    ghList: (path) => {
      if (over.fail && path.includes(over.fail)) throw new Error("rede");
      return path.includes("/comments") ? (over.comments ?? []) : (over.prs ?? []);
    },
    registryClaims: () => over.registry ?? [],
    endedSessions: () => new Map(),
  };
}
const cause = (d: UpdateBranchGuardDeps, pr = PR) => {
  const r = checkContinuoUpdateBranch(pr, REPO, d);
  return r.allow ? "allow" : r.cause;
};

describe("checkContinuoUpdateBranch (#17974)", () => {
  it("issue só em REFS e na branch conta", () => {
    assert.deepEqual(updateBranchIssues(PR), [17939]);
  });
  it("claim de rodada no registry ou só no GitHub segura", () => {
    assert.equal(cause(deps({ registry: [claim("overnight", "s1")] })), "claim");
    assert.equal(cause(deps({ comments: [marker("overnight", "s1")] })), "claim");
    assert.equal(cause(deps({ comments: [marker("develop", "s2")] })), "claim");
  });
  it("claim da própria contínua não segura", () => {
    assert.equal(cause(deps({ registry: [claim("continuo", "t1")], comments: [marker("continuo", "t2")] })), "allow");
    const owned = { ...PR, body: `${PR.body}\n<!-- continuo-owner-session: t9 -->` };
    assert.equal(cause(deps({ registry: [claim("interactive", "t9")] }), owned), "allow");
  });
  it("claim alheia atrás de uma da contínua ainda segura", () => {
    assert.equal(cause(deps({ registry: [claim("continuo", "t1"), claim("overnight", "s1")] })), "claim");
  });
  it("membro de trem aberto e o próprio PR-trem seguram; fork não", () => {
    const train = { number: 17963, title: "[trem] lote de 1: #17951", headRefName: "merge-train/lote-2-17951-17953", sameRepo: true };
    assert.equal(cause(deps({ prs: [train] })), "train");
    assert.deepEqual([...openTrainMembers([train]).keys()].sort(), [17951, 17953, 17963]);
    assert.equal(cause(deps({ prs: [{ ...train, sameRepo: false }] })), "allow");
  });
  it("consulta que falha não atualiza", () => {
    assert.equal(cause(deps({ fail: "/pulls" })), "query-error");
    assert.equal(cause(deps({ fail: "/comments" })), "query-error");
    assert.equal(cause({ ...deps(), registryClaims: () => { throw new Error("ilegível"); } }), "query-error");
  });
  it("404 nos comentários é issue inexistente no repo, sem claim; 502 não atualiza (#17988)", () => {
    const failing = (status: string): UpdateBranchGuardDeps => ({
      ...deps(),
      ghList: (path) => {
        if (path.includes("/comments")) throw new Error(`gh api falhou: gh: ${status}`);
        return [];
      },
    });
    assert.equal(cause(failing("Not Found (HTTP 404)")), "allow");
    assert.equal(cause(failing("Bad Gateway (HTTP 502)")), "query-error");
  });
  it("404 na lista de PRs abertas continua sendo falha", () => {
    const d: UpdateBranchGuardDeps = {
      ...deps(),
      ghList: () => {
        throw new Error("gh api falhou: gh: Not Found (HTTP 404)");
      },
    };
    assert.equal(cause(d), "query-error");
  });
  it("sem claim nem trem, atualiza", () => {
    assert.equal(cause(deps()), "allow");
  });
});

describe("chamadores de update-branch da contínua consultam o guard (#17974)", () => {
  it("o resolvedor de travadas consulta antes de apply(), nos 2 kinds", () => {
    const src = readFileSync(new URL("../scripts/continuo-resolve-stuck-prs.ts", import.meta.url), "utf8");
    const main = src.slice(src.indexOf("function main("));
    const guard = main.indexOf("guardUpdateBranch(input)");
    assert.ok(guard > 0 && guard < main.indexOf("apply(input, action)"));
    assert.match(main, /"update_branch" \|\| action\.kind === "refresh_branch"/);
  });
});

/** `data/sessions/` temporário com uma claim por sessão. */
function withSessions(sessions: [kind: string, id: string, issues: unknown[]][], fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "claims-17983-"));
  try {
    mkdirSync(join(root, "data/sessions"), { recursive: true });
    const at = new Date().toISOString();
    for (const [kind, sessionId, claimed_issues] of sessions) {
      writeFileSync(
        join(root, `data/sessions/${kind}-Neo-${sessionId}.json`),
        JSON.stringify({ kind, sessionId, machineTag: "Neo", startedAt: at, lastHeartbeat: at, claimed_issues }),
      );
    }
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("registryDeps com data/sessions/ real (#17988)", () => {
  it("devolve a claim da rodada que está atrás da claim da contínua", () => {
    withSessions([["continuo", "t1", [17939]], ["overnight", "s1", [17939]]], (root) => {
      const real = registryDeps(root);
      const claims = real.registryClaims(REPO, 17939);
      assert.deepEqual(claims.map((c) => c.sessionId), ["t1", "s1"]);
      assert.equal(cause({ ...deps(), registryClaims: real.registryClaims }), "claim");
    });
  });
});

describe("merge gate da contínua confere REFS, título e branch (#17983)", () => {
  const gate = (root: string, over: Partial<UpdateBranchPr> = {}, repo?: string) =>
    checkContinuoPrSessionClaims(() => root, { ...PR, ...over }, repo, undefined, true, () => []);
  const bare = { title: "t", body: "", headRefName: "b" };

  it("claim de rodada segura por REFS, título ou branch, sem Closes", () => {
    withSessions([["overnight", "s1", [17939]]], (root) => {
      for (const over of [
        {},
        { ...bare, body: "REFS #17939, NÃO CLOSES" },
        { ...bare, title: "fix(#17939): x" },
        { ...bare, headRefName: "overnight/fix-17939-x" },
      ]) {
        assert.match(gate(root, over).reason, /#17939 reivindicada pela sessão s1 \(overnight\)/);
      }
      assert.equal(gate(root, bare).ok, true);
    });
  });
  it("contínua e sessão dona da PR não seguram; rodada atrás da contínua segura", () => {
    withSessions([["continuo", "t1", [17939]]], (root) => assert.equal(gate(root).ok, true));
    withSessions([["interactive", "t9", [17939]]], (root) => {
      assert.equal(gate(root).ok, false);
      assert.equal(gate(root, { body: `${PR.body}\n<!-- continuo-owner-session: t9 -->` }).ok, true);
    });
    withSessions([["continuo", "t1", [17939]], ["overnight", "s1", [17939]]], (root) =>
      assert.equal(gate(root).ok, false),
    );
  });
  it("claim vale no repo da PR; repo, título ou branch ilegíveis seguram", () => {
    withSessions([["overnight", "s1", [17939]]], (root) => {
      assert.equal(gate(root, {}, "vjpixel/diaria-design").ok, true);
      assert.equal(checkContinuoPrSessionClaims(() => root, PR, null, undefined, true, () => []).ok, false);
      for (const over of [{ title: undefined }, { headRefName: undefined }]) {
        assert.equal(checkContinuoPrSessionClaims(() => root, { ...bare, ...over }, undefined, undefined, false, () => []).ok, false);
      }
    });
  });
  it("coordenadora de rodada e trem seguem só com Closes: REFS de contexto não trava", () => {
    withSessions([["overnight", "s1", [17939]]], (root) => {
      assert.equal(checkPrSessionClaims(root, PR.body, "outra").ok, true);
    });
  });
});
