/**
 * #17975: a CI do commit como evidência de teste da calibração. `gh` injetado;
 * formato das respostas copiado de chamadas reais (commit 5e4211a47, PR-trem
 * #17963, original #17951). `compare/{sha}...master`: `status` é
 * diverged|ahead|behind|identical
 * (docs.github.com/en/rest/commits/commits#compare-two-commits), conferido em
 * chamadas reais em 31/12/2026 (identical, ahead, diverged).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkCiEvidence, type GhRunner } from "../scripts/lib/calibration-ci-evidence.ts";
import { parseCiTarget, resolveTestsResult } from "../scripts/check-calibration-regression.ts";

const SQUASH = "5".repeat(40);
const HEAD = "c".repeat(40);
const run = (conclusion: string | null, status = "completed") => ({ name: "CI", status, conclusion, run_started_at: "2026-12-30T04:52:44Z" });

interface World {
  view?: unknown;
  master?: readonly string[];
  push?: readonly unknown[];
  head?: readonly unknown[];
  headTree?: string;
  fail?: RegExp;
  /** `status` de `compare/{sha}...master`. */
  compare?: string;
}

function fakeGh(w: World): GhRunner {
  return (args) => {
    const joined = args.join(" ");
    if (w.fail?.test(joined)) return { status: 1, stdout: "", stderr: "HTTP 502" };
    const ok = (body: unknown) => ({ status: 0, stdout: typeof body === "string" ? body : JSON.stringify(body) });
    if (args[0] === "pr") return ok(w.view ?? { state: "MERGED", mergeCommit: { oid: SQUASH } });
    const path = args[1];
    if (path.endsWith(`compare/${SQUASH}...master?per_page=1`)) return ok(`${w.compare ?? "ahead"}\n`);
    if (path.includes("commits?sha=master")) return ok(path.endsWith("page=1") ? (w.master ?? []).join("\n") : "");
    if (path.endsWith(`ci.yml/runs?head_sha=${SQUASH}&per_page=100`)) return ok(w.push ?? []);
    if (path.endsWith(`ci.yml/runs?head_sha=${HEAD}&per_page=100`)) return ok(w.head ?? []);
    if (path.endsWith(`${SQUASH}/pulls`)) return ok([{ number: 17963, merged_at: "2026-12-30T04:52:41Z", merge_commit_sha: SQUASH, head: { sha: HEAD } }]);
    if (path.endsWith(`commits/${SQUASH}`)) return ok({ sha: SQUASH, tree: "t1" });
    if (path.endsWith(`commits/${HEAD}`)) return ok({ sha: HEAD, tree: w.headTree ?? "t1" });
    throw new Error(`chamada inesperada: ${joined}`);
  };
}

/** Roda a decisão do CLI e conta se a suíte local foi chamada. */
function decide(w: World) {
  let suiteRuns = 0;
  const log: string[] = [];
  const tests = resolveTestsResult(
    { pr: 17951 },
    fakeGh(w),
    () => {
      suiteRuns++;
      return { ran: true, passed: true, summary: "local" };
    },
    (l) => log.push(l),
  );
  return { tests, suiteRuns, log: log.join("\n") };
}

describe("CI do commit como evidência (#17975)", () => {
  it("verde: não roda a suíte local", () => {
    const r = decide({ push: [run("success")] });
    assert.equal(r.suiteRuns, 0);
    assert.equal(r.tests.passed, true);
    assert.equal(r.tests.ran, true);
    assert.match(r.tests.summary, /CI verde/);
  });

  it("vermelha: conta como falha de teste, mesmo com o HEAD da PR verde", () => {
    const r = decide({ push: [run("failure")], head: [run("success")] });
    assert.equal(r.tests.passed, false);
    assert.equal(r.suiteRuns, 0);
    assert.match(r.tests.summary, /vermelha/);
  });

  for (const [nome, world, motivo] of [
    ["pendente", { push: [run(null, "in_progress")] }, /pendente/],
    ["sem CI", {}, /sem run de ci\.yml/],
    ["cancelada", { push: [run("cancelled")] }, /sem conclusão de sucesso/],
    ["skipped", { push: [run("skipped")] }, /sem conclusão de sucesso/],
    ["erro na consulta das runs", { fail: /ci\.yml\/runs/ }, /não consultada.*HTTP 502/],
    ["erro no gh pr view", { fail: /^pr view/ }, /não consultada/],
    ["árvore do HEAD difere do squash", { head: [run("success")], headTree: "t2" }, /difere/],
    ["PR ainda aberta", { view: { state: "OPEN", mergeCommit: null } }, /não está mergeada/],
  ] as const) {
    it(`${nome}: roda a suíte local e diz o motivo`, () => {
      const r = decide(world);
      assert.equal(r.suiteRuns, 1);
      assert.equal(r.tests.summary, "local");
      assert.match(r.log, motivo);
    });
  }

  it("push pendente e HEAD verde com a mesma árvore: verde", () => {
    const r = decide({ push: [run(null, "queued")], head: [run("success")] });
    assert.equal(r.suiteRuns, 0);
    assert.equal(r.tests.passed, true);
  });

  it("PR fechada por trem: usa o squash que a cita, sem casar número que só começa igual", () => {
    const view = { state: "CLOSED", mergeCommit: null };
    const master = [`${"a".repeat(40)} trem(#6300): lote de 1 unidades — #179510`, `${SQUASH} trem(#6300): lote de 2 unidades — #17951, #17958`];
    assert.equal(checkCiEvidence({ pr: 17951 }, fakeGh({ view, master, push: [run("success")] })).state, "green");
    const absent = checkCiEvidence({ pr: 17951 }, fakeGh({ view, master: master.slice(0, 1) }));
    assert.equal(absent.state, "unavailable");
    assert.match(absent.reason, /nenhum squash de trem/);
  });

  it("--commit dispensa o gh pr view", () => {
    const gh = fakeGh({ push: [run("success")], fail: /^pr view/ });
    assert.equal(checkCiEvidence({ commit: SQUASH }, gh).state, "green");
  });

  for (const status of ["ahead", "identical"]) {
    it(`--commit contido em master (${status}): vale a CI dele`, () => {
      assert.equal(checkCiEvidence({ commit: SQUASH }, fakeGh({ compare: status, push: [run("success")] })).state, "green");
    });
  }

  // #18016: HEAD de PR não mergeada com CI verde não dispensa a suíte local.
  for (const [nome, world, motivo] of [
    ["divergido de master", { compare: "diverged" }, /não está em master/],
    ["à frente de master", { compare: "behind" }, /não está em master/],
    ["status desconhecido", { compare: "" }, /não consultada.*sem status conhecido/],
    ["erro na comparação", { fail: /compare\// }, /não consultada.*HTTP 502/],
    ["SHA desconhecido", { fail: /commits\/5/ }, /não consultada/],
  ] as const) {
    it(`--commit ${nome}: unavailable mesmo com CI verde`, () => {
      const r = checkCiEvidence({ commit: SQUASH }, fakeGh({ ...world, push: [run("success")] }));
      assert.equal(r.state, "unavailable");
      assert.match(r.reason, motivo);
    });
  }

  // #18109: PR empilhada é MERGED em base que não é master; a CI verde dela não vale.
  for (const compare of ["diverged", "behind"]) {
    it(`--pr MERGED fora de master (${compare}): unavailable mesmo com CI verde`, () => {
      const r = checkCiEvidence({ pr: 17951 }, fakeGh({ compare, push: [run("success")] }));
      assert.equal(r.state, "unavailable");
      assert.match(r.reason, /não está em master/);
    });
  }

  it("parseCiTarget", () => {
    const none = new Set<string>();
    assert.equal(parseCiTarget({}, none), null);
    assert.deepEqual(parseCiTarget({ pr: "12" }, none), { pr: 12 });
    assert.deepEqual(parseCiTarget({ commit: "5e4211a47" }, none), { commit: "5e4211a47" });
    for (const bad of [
      parseCiTarget({ pr: "x" }, none),
      parseCiTarget({ commit: "HEAD" }, none),
      parseCiTarget({ pr: "1", commit: "5e4211a47" }, none),
      parseCiTarget({ pr: "1" }, new Set(["skip-tests"])),
      parseCiTarget({}, new Set(["pr"])),
    ]) {
      assert.ok(bad && "error" in bad);
    }
  });
});
