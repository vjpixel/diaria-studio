/**
 * test/merge-train-branch-delete-15729.test.ts (#15729)
 *
 * `deleteTrainUnitBranch`: o trem apaga do remoto a branch da unidade que ele
 * fechou como incluída no lote. Executor injetado, sem `gh`/git reais.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { deleteTrainUnitBranch, isNeverDeleteBranch, isTrainClosedComment, parseTrainPrNumber, trainClosedComment } from "../scripts/lib/merge-train-branch-delete.ts";
import type { TrainRunner, ExecResult } from "../scripts/lib/merge-train-live.ts";

const SHA = "d".repeat(40);
const TRAIN_HEAD = "e".repeat(40);
const INTEGRATED = { integratedSha: SHA, trainHeadSha: TRAIN_HEAD };

function runnerWith(over: {
  view?: ExecResult;
  list?: ExecResult;
  push?: ExecResult;
  compare?: ExecResult;
}): { runner: TrainRunner; calls: { cmd: string; args: string[] }[] } {
  const calls: { cmd: string; args: string[] }[] = [];
  const view = over.view ?? { ok: true, stderr: "", stdout: JSON.stringify({ headRefName: "develop/fix-1", headRefOid: SHA, state: "CLOSED", isCrossRepository: false }) };
  const list = over.list ?? { ok: true, stderr: "", stdout: "[]" };
  const push = over.push ?? { ok: true, stderr: "", stdout: "" };
  const compare = over.compare ?? { ok: true, stderr: "", stdout: JSON.stringify({ status: "ahead" }) };
  const runner: TrainRunner = {
    exec(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === "gh" && args[0] === "api") return compare;
      if (cmd === "gh" && args[1] === "view") return view;
      if (cmd === "gh" && args[1] === "list") return list;
      if (cmd === "git") return push;
      throw new Error(`não roteirizada: ${cmd} ${args.join(" ")}`);
    },
    async sleep() {},
    now: () => 0,
    mkTempDir: (p) => `/tmp/${p}`,
    warn() {},
  };
  return { runner, calls };
}

test("PR da unidade CLOSED, sem outra aberta: apaga a branch com lease no SHA da PR", () => {
  const { runner, calls } = runnerWith({});
  assert.deepEqual(deleteTrainUnitBranch(runner, 1, INTEGRATED), { deleted: true });
  const push = calls.find((c) => c.cmd === "git");
  assert.deepEqual(push?.args, ["push", `--force-with-lease=refs/heads/develop/fix-1:${SHA}`, "origin", ":refs/heads/develop/fix-1"]);
});

test("PR ainda não CLOSED: preserva a branch e não faz push", () => {
  const { runner, calls } = runnerWith({ view: { ok: true, stderr: "", stdout: JSON.stringify({ headRefName: "develop/fix-1", headRefOid: SHA, state: "OPEN", isCrossRepository: false }) } });
  const r = deleteTrainUnitBranch(runner, 1, INTEGRATED);
  assert.equal(r.deleted, false);
  assert.ok(!calls.some((c) => c.cmd === "git"));
});

test("PR de fork nunca apaga", () => {
  const { runner, calls } = runnerWith({ view: { ok: true, stderr: "", stdout: JSON.stringify({ headRefName: "fix/x", headRefOid: SHA, state: "CLOSED", isCrossRepository: true }) } });
  assert.equal(deleteTrainUnitBranch(runner, 1, INTEGRATED).deleted, false);
  assert.ok(!calls.some((c) => c.cmd === "git"));
});

test("branch padrão/protegida nunca apaga, nem a extra informada", () => {
  const master = runnerWith({ view: { ok: true, stderr: "", stdout: JSON.stringify({ headRefName: "master", headRefOid: SHA, state: "CLOSED", isCrossRepository: false }) } });
  assert.equal(deleteTrainUnitBranch(master.runner, 1, INTEGRATED).deleted, false);
  assert.ok(!master.calls.some((c) => c.cmd === "git"));
  const extra = runnerWith({});
  assert.equal(deleteTrainUnitBranch(extra.runner, 1, { ...INTEGRATED, protectedBranches: ["develop/fix-1"] }).deleted, false);
  assert.equal(isNeverDeleteBranch("main"), true);
  assert.equal(isNeverDeleteBranch(""), true);
});

test("outra PR aberta no mesmo nome: preserva", () => {
  const { runner, calls } = runnerWith({ list: { ok: true, stderr: "", stdout: JSON.stringify([{ number: 5 }]) } });
  const r = deleteTrainUnitBranch(runner, 1, INTEGRATED);
  assert.equal(r.deleted, false);
  assert.match(r.reason ?? "", /outra PR aberta/);
  assert.ok(!calls.some((c) => c.cmd === "git"));
});

test("falha ao consultar PR aberta, SHA ilegível ou JSON ruim: fail-closed, nada apagado", () => {
  for (const o of [
    { list: { ok: false, stderr: "rede", stdout: "" } },
    { view: { ok: true, stderr: "", stdout: JSON.stringify({ headRefName: "fix/x", headRefOid: "curto", state: "CLOSED", isCrossRepository: false }) } },
    { view: { ok: true, stderr: "", stdout: "não é json" } },
    { view: { ok: false, stderr: "boom", stdout: "" } },
  ]) {
    const { runner, calls } = runnerWith(o);
    assert.equal(deleteTrainUnitBranch(runner, 1, INTEGRATED).deleted, false);
    assert.ok(!calls.some((c) => c.cmd === "git"));
  }
});

test("push recusado (branch andou: lease) devolve o motivo e não lança", () => {
  const { runner } = runnerWith({ push: { ok: false, stderr: "stale info", stdout: "" } });
  const r = deleteTrainUnitBranch(runner, 1, INTEGRATED);
  assert.equal(r.deleted, false);
  assert.match(r.reason ?? "", /stale info/);
});

test("#15729: unidade andou entre a integração e o fechamento (head != SHA integrado): preserva, sem push", () => {
  const { runner, calls } = runnerWith({});
  const r = deleteTrainUnitBranch(runner, 1, { integratedSha: "c".repeat(40), trainHeadSha: TRAIN_HEAD });
  assert.equal(r.deleted, false);
  assert.match(r.reason ?? "", /andou depois da integração/);
  assert.ok(!calls.some((c) => c.cmd === "git"));
});

test("#15729: SHA integrado desconhecido ou malformado: preserva (fail-closed), sem push", () => {
  for (const o of [{}, { integratedSha: "" }, { integratedSha: "curto" }]) {
    const { runner, calls } = runnerWith({});
    const r = deleteTrainUnitBranch(runner, 1, o);
    assert.equal(r.deleted, false);
    assert.match(r.reason ?? "", /SHA integrado pelo trem desconhecido/);
    assert.ok(!calls.some((c) => c.cmd === "git"));
  }
});

test("#15729: head da unidade não ancestral do head do PR-trem, ou compare não verificável: preserva", () => {
  for (const compare of [
    { ok: true, stderr: "", stdout: JSON.stringify({ status: "diverged" }) },
    { ok: true, stderr: "", stdout: JSON.stringify({ status: "behind" }) },
    { ok: false, stderr: "rede", stdout: "" },
    { ok: true, stderr: "", stdout: "não é json" },
  ]) {
    const { runner, calls } = runnerWith({ compare });
    const r = deleteTrainUnitBranch(runner, 1, INTEGRATED);
    assert.equal(r.deleted, false);
    assert.ok(!calls.some((c) => c.cmd === "git"), "nada de git push");
  }
});

test("comentário do trem: só da conta do trem e com a marca no INÍCIO do corpo", () => {
  const authors = ["vjpixel"];
  assert.equal(isTrainClosedComment(trainClosedComment(6400, "trem(#6300): lote"), "vjpixel", authors), true);
  assert.equal(isTrainClosedComment("Mergeado via trem de merge (#6300) — PR-trem #6000, commit squash `x`.", "VJPixel", authors), true, "login sem diferenciar caixa");
  assert.equal(isTrainClosedComment("fechando por duplicata", "vjpixel", authors), false);
  // terceiro forjando a marca (repo público)
  assert.equal(isTrainClosedComment(trainClosedComment(6400, "t"), "intruso", authors), false);
  assert.equal(isTrainClosedComment(trainClosedComment(6400, "t"), undefined, authors), false);
  assert.equal(isTrainClosedComment(trainClosedComment(6400, "t"), "vjpixel", []), false, "sem conta do trem conhecida, nunca vale");
  // marca no meio do corpo não conta
  assert.equal(isTrainClosedComment(`olha: ${trainClosedComment(6400, "t")}`, "vjpixel", authors), false);
  assert.equal(parseTrainPrNumber(trainClosedComment(6400, "t")), 6400);
  assert.equal(parseTrainPrNumber("sem número"), undefined);
});

test("executor que lança em qualquer chamada: não lança, preserva a branch (fail-closed)", () => {
  for (const throwOn of ["view", "compare", "list", "push"] as const) {
    const { runner: base } = runnerWith({});
    const runner: TrainRunner = {
      ...base,
      exec(cmd, args, cwd) {
        const hit =
          (throwOn === "view" && cmd === "gh" && args[1] === "view") ||
          (throwOn === "compare" && cmd === "gh" && args[0] === "api") ||
          (throwOn === "list" && cmd === "gh" && args[1] === "list") ||
          (throwOn === "push" && cmd === "git");
        if (hit) throw new Error(`boom ${throwOn}`);
        return base.exec(cmd, args, cwd);
      },
    };
    const r = deleteTrainUnitBranch(runner, 1, INTEGRATED);
    assert.equal(r.deleted, false, throwOn);
    assert.match(r.reason ?? "", /boom|preservada/, throwOn);
  }
});

test("#15771: executor que lança algo que não é Error: o motivo nunca sai undefined", () => {
  const { runner: base } = runnerWith({});
  for (const thrown of ["falha em string", 42, { code: "E" }, null]) {
    const runner: TrainRunner = {
      ...base,
      exec() {
        throw thrown;
      },
    };
    const r = deleteTrainUnitBranch(runner, 7, INTEGRATED);
    assert.equal(r.deleted, false);
    assert.doesNotMatch(r.reason ?? "", /undefined/);
    assert.match(r.reason ?? "", /branch preservada/);
    assert.ok((r.reason ?? "").includes(String(thrown)));
  }
});
