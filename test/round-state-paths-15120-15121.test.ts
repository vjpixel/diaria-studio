/**
 * #15120 + #15121 — scripts de estado de rodada.
 *
 * #15121: com o cwd preso num worktree de agente, `log-event.ts` criava um
 * `data/` solto no worktree. Agora `data/` resolve contra o checkout principal.
 *
 * #15120: numa rodada sufixada (`261208b`) chamada com `--edition 261208`, o
 * marco de timeline ia para o plano da OUTRA sessão (`261208`). Agora vai para
 * o plano cujo `session_id` é o desta sessão, nunca para o de outra.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveAgainstMainCheckout, resolveMainCheckoutRoot } from "../scripts/lib/main-checkout-root.ts";
import { resolveTimelinePlanTarget, type TimelinePlanTargetDeps } from "../scripts/lib/timeline-plan-target.ts";

const TSX_CLI = resolve("node_modules/tsx/dist/cli.mjs");
const LOG_EVENT = resolve("scripts/log-event.ts");

describe("resolveMainCheckoutRoot (#15121)", () => {
  it("worktree vinculado resolve para o pai do .git comum", () => {
    const fake = () => "/repo/main/.git";
    assert.equal(resolveMainCheckoutRoot("/repo/main/.claude/worktrees/agent-x", fake), resolve("/repo/main"));
    assert.equal(resolveAgainstMainCheckout("data/overnight/261208/plan.json", "/repo/main/.claude/worktrees/agent-x", fake),
      resolve("/repo/main/data/overnight/261208/plan.json"));
  });

  it("fora de repo, ou .git fora do formato <raiz>/.git, fica no cwd", () => {
    assert.equal(resolveMainCheckoutRoot("/tmp/x", () => null), resolve("/tmp/x"));
    assert.equal(resolveMainCheckoutRoot("/tmp/x", () => "/srv/bare.git"), resolve("/tmp/x"));
    assert.equal(resolveAgainstMainCheckout("/abs/plan.json", "/tmp/x", () => "/repo/.git"), resolve("/abs/plan.json"));
  });
});

function fakeDisk(plans: Record<string, string | null>, root = "/r"): TimelinePlanTargetDeps {
  // chaves: "overnight/261208" → session_id do plano (null = sem session_id)
  const data = resolve(root, "data");
  return {
    listDirs: (dir) => Object.keys(plans).filter((k) => resolve(data, k, "..") === resolve(dir)).map((k) => k.split("/")[1]),
    exists: (p) => Object.keys(plans).some((k) => resolve(data, k, "plan.json") === resolve(p)),
    readSessionId: (p) => {
      const key = Object.keys(plans).find((k) => resolve(data, k, "plan.json") === resolve(p));
      return key === undefined ? null : plans[key];
    },
  };
}

describe("resolveTimelinePlanTarget (#15120)", () => {
  const disk = fakeDisk({ "overnight/261208": "sess-A", "overnight/261208b": "sess-B" });
  const base = { root: "/r", agent: "overnight" };

  it("rodada sufixada chamada com --edition sem sufixo grava no plano da própria sessão", () => {
    const r = resolveTimelinePlanTarget({ ...base, edition: "261208", sessionId: "sess-B" }, disk);
    assert.deepEqual(r, { ok: true, planPath: resolve("/r/data/overnight/261208b/plan.json") });
    const a = resolveTimelinePlanTarget({ ...base, edition: "261208", sessionId: "sess-A" }, disk);
    assert.deepEqual(a, { ok: true, planPath: resolve("/r/data/overnight/261208/plan.json") });
  });

  it("nunca grava no plano de outra sessão", () => {
    const r = resolveTimelinePlanTarget({ ...base, edition: "261208", sessionId: "sess-C" }, disk);
    assert.equal(r.ok, false);
    const viaPlan = resolveTimelinePlanTarget({ ...base, edition: "261208", sessionId: "sess-B", plan: "data/overnight/261208/plan.json" }, disk);
    assert.equal(viaPlan.ok, false);
  });

  it("sessão desconhecida com duas rodadas no dia é ambígua; com a pasta sufixada explícita grava", () => {
    assert.equal(resolveTimelinePlanTarget({ ...base, edition: "261208" }, disk).ok, false);
    assert.deepEqual(resolveTimelinePlanTarget({ ...base, edition: "261208b" }, disk),
      { ok: true, planPath: resolve("/r/data/overnight/261208b/plan.json") });
    assert.deepEqual(resolveTimelinePlanTarget({ ...base, edition: "261208", plan: "data/overnight/261208b/plan.json" }, disk),
      { ok: true, planPath: resolve("/r/data/overnight/261208b/plan.json") });
  });

  it("--plan de outro dia ou fora de data/{agent}/ é recusado", () => {
    assert.equal(resolveTimelinePlanTarget({ ...base, edition: "261209", plan: "data/overnight/261208b/plan.json" }, disk).ok, false);
    assert.equal(resolveTimelinePlanTarget({ ...base, edition: "261208", plan: "data/develop/261208/plan.json" }, disk).ok, false);
  });

  it("plano legado sem session_id e único no dia continua recebendo o marco", () => {
    const legacy = fakeDisk({ "overnight/261103b": null });
    assert.deepEqual(resolveTimelinePlanTarget({ ...base, edition: "261103b", sessionId: "sess-X" }, legacy),
      { ok: true, planPath: resolve("/r/data/overnight/261103b/plan.json") });
  });

  // #15453: o ramo `--plan` devolvia `resolve(root, plan)` e os demais
  // `join(root, ...)`. Com raiz relativa (ou `/r` sem drive no Windows) o mesmo
  // plano saía com dois caminhos diferentes conforme o ramo.
  it("todo ramo devolve o mesmo caminho absoluto, inclusive com raiz relativa (#15453)", () => {
    const rel = "rodada-relativa-15453";
    const relDisk = fakeDisk({ "overnight/261208": "sess-A", "overnight/261208b": "sess-B" }, rel);
    const expected = resolve(rel, "data/overnight/261208b/plan.json");
    const viaSession = resolveTimelinePlanTarget({ root: rel, agent: "overnight", edition: "261208", sessionId: "sess-B" }, relDisk);
    const viaExact = resolveTimelinePlanTarget({ root: rel, agent: "overnight", edition: "261208b" }, relDisk);
    const viaPlan = resolveTimelinePlanTarget(
      { root: rel, agent: "overnight", edition: "261208", plan: "data/overnight/261208b/plan.json" }, relDisk);
    for (const r of [viaSession, viaExact, viaPlan]) assert.deepEqual(r, { ok: true, planPath: expected });
  });
});

describe("log-event.ts rodado de dentro de um worktree (#15120 + #15121)", () => {
  it("grava run-log e timeline no checkout principal, no plano da própria sessão", () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "round-state-15121-")));
    const main = join(tmp, "main");
    const wt = join(tmp, "main", ".claude", "worktrees", "agent-x");
    try {
      mkdirSync(main, { recursive: true });
      const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
      git(main, "init", "-q");
      git(main, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
      git(main, "worktree", "add", "-q", "-b", "wt", wt);
      assert.equal(resolveMainCheckoutRoot(wt), main);

      const plan = (sid: string) => JSON.stringify({ session_id: sid, issues: [{ number: 1 }] });
      for (const [run, sid] of [["261208", "sess-A"], ["261208b", "sess-B"]]) {
        mkdirSync(join(main, "data/overnight", run), { recursive: true });
        writeFileSync(join(main, "data/overnight", run, "plan.json"), plan(sid));
      }
      const env = { ...process.env };
      delete env.CLAUDE_CODE_SESSION_ID;
      const r = spawnSync(process.execPath, [TSX_CLI, LOG_EVENT, "--edition", "261208", "--agent", "overnight",
        "--message", "review_done", "--session-id", "sess-B", "--details", JSON.stringify({ issues: [1] })],
      { cwd: wt, encoding: "utf8", env });
      assert.equal(r.status, 0, r.stderr);

      assert.equal(existsSync(join(wt, "data")), false, "worktree não ganha data/ solto");
      assert.ok(existsSync(join(main, "data/run-log.jsonl")), "run-log no checkout principal");
      const read = (run: string) => JSON.parse(readFileSync(join(main, "data/overnight", run, "plan.json"), "utf8"));
      assert.ok(read("261208b").issues[0].timeline?.review_done, "marco no plano da própria sessão");
      assert.equal(read("261208").issues[0].timeline, undefined, "plano da outra sessão intocado");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
