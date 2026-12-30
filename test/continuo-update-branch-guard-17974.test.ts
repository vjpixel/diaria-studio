/** #17974: a contínua não cria commit em PR de rodada ativa nem em PR no trem. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  checkContinuoUpdateBranch,
  openTrainMembers,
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
