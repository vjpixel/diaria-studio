/**
 * test/pre-dispatch-plan-inflight-16804.test.ts (#16804)
 *
 * Regressão: registro da sessão encerrado (claims locais e marcador do GitHub
 * junto) com unidades em voo no `plan.json`. O pre-dispatch devolvia `livre`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type Runner } from "../scripts/check-pre-dispatch-claim.ts";
import { findForeignInflight, inflightKeys } from "../scripts/lib/plan-inflight.ts";
import { endSession, readSessionLifecycleEvents, registerSession } from "../scripts/lib/session-registry.ts";

const NOW = Date.parse("2026-12-24T14:56:54Z");
const DEAD = "40f6e855";

const PLAN = {
  session_id: DEAD,
  preempted_by: null,
  issues: [
    { number: 16360, status: "elegivel", timeline: { dispatch: "2026-12-24T14:20:34Z" } },
    { number: 16371, status: "mergeada", timeline: { dispatch: "2026-12-24T14:20:34Z" } },
    { number: 16379, status: "elegivel" },
    { number: 16385, status: "elegivel" },
  ],
  waves: [{ composed_at: "2026-12-24T14:20:34Z", units: [{ issues: [16360] }, { issues: [16371, 16385] }] }],
};

function withRepo(plan: unknown, fn: (root: string, dir: string) => void, mtime = NOW): void {
  const root = mkdtempSync(join(tmpdir(), "plan-inflight-"));
  try {
    const dir = join(root, "data", "overnight", "261224");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "plan.json");
    writeFileSync(path, typeof plan === "string" ? plan : JSON.stringify(plan));
    utimesSync(path, mtime / 1000, mtime / 1000);
    fn(root, dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const runner: Runner = (_cmd, args) => {
  if (args[0] === "pr") return { status: 0, stdout: "[]", stderr: "" };
  if (args[0] === "issue") return { status: 0, stdout: JSON.stringify({ comments: [] }), stderr: "" };
  return {
    status: 0,
    stdout: JSON.stringify({ number: 1, author_association: "OWNER", user: { login: "vjpixel", type: "User" }, labels: [] }),
    stderr: "",
  };
};

function run(root: string, extra: string[] = [], session = "6fd48c58") {
  const logs: string[] = [];
  const [ol, oe] = [console.log, console.error];
  console.log = (m: string) => logs.push(m);
  console.error = () => {};
  try {
    const code = main(["--issues", "16360", "--session-id", session, ...extra], root, {
      runner,
      registryLookup: () => null,
      endedSessions: () => new Map([[DEAD, "2026-12-24T14:54:55Z"]]),
      now: () => NOW,
    });
    return { code, res: JSON.parse(logs.join("\n")).issues[0] };
  } finally {
    console.log = ol;
    console.error = oe;
  }
}

const find = (root: string, now = NOW) => findForeignInflight(root, { excludeSessionIds: new Set(["outra"]), now });

describe("plano de outra sessão no pre-dispatch (#16804)", () => {
  it("registro encerrado e sem claim: a unidade em voo sai ocupada", () => {
    withRepo(PLAN, (root) => {
      const { code, res } = run(root);
      assert.equal(code, 1);
      assert.equal(res.verdict, "ocupada");
      assert.deepEqual(res.reasons, ["plan-em-voo"]);
      assert.equal(res.planInflight.sessionId, DEAD);
    });
  });

  it("o próprio plano e o ignorado explicitamente não seguram", () => {
    withRepo(PLAN, (root) => {
      assert.equal(run(root, [], DEAD).res.verdict, "livre");
      assert.equal(run(root, ["--ignore-plan-session", DEAD]).res.verdict, "livre");
    });
  });

  it("plano recente ilegível é não verificável, nunca livre", () => {
    withRepo("{", (root) => {
      const { code, res } = run(root);
      assert.equal(code, 2);
      assert.equal(res.verdict, "cannot-verify");
    });
  });

  it("só conta despachada sem status terminal", () => {
    assert.deepEqual([...inflightKeys(PLAN)].sort(), ["vjpixel/diaria-studio#16360", "vjpixel/diaria-studio#16385"]);
  });

  it("develop: plano em dict, sem ondas, conta pelo timeline", () => {
    const plan = { issues: { "16360": { status: "elegivel", timeline: { started: "2026-12-24T14:20:00Z" } } } };
    assert.deepEqual([...inflightKeys(plan)], ["vjpixel/diaria-studio#16360"]);
  });

  it("deixa de contar com report.md, preempted_by ou sem atividade na janela", () => {
    withRepo(PLAN, (root, dir) => {
      assert.equal(find(root).size, 2);
      assert.equal(find(root, NOW + 7 * 3600_000).size, 0);
      writeFileSync(join(dir, "report.md"), "fim");
      assert.equal(find(root).size, 0);
    });
    withRepo({ ...PLAN, preempted_by: "edicao" }, (root) => assert.equal(find(root).size, 0));
  });
});

// #16937: o coordenador pula por motivo; sem o ramo, `plan-em-voo` sai sem soltar claims.
it("skills overnight e develop roteiam o motivo plan-em-voo soltando as claims (#16937)", () => {
  for (const skill of ["diaria-overnight", "diaria-develop"]) {
    const text = readFileSync(new URL(`../.claude/skills/${skill}/SKILL.md`, import.meta.url), "utf8");
    assert.match(text, /`plan-em-voo` \(#16804[^)]*\) → [^;]*unclaim-issue/, skill);
  }
});

// #16937: o `ended` das 14:54:55Z não dizia quem rodou o `end`.
it("o evento `ended` registra quem executou o end", () => {
  const root = mkdtempSync(join(tmpdir(), "end-caller-"));
  try {
    mkdirSync(join(root, "data"), { recursive: true });
    registerSession(root, "overnight", DEAD);
    assert.equal(endSession(root, "overnight", DEAD), true);
    const [ev] = readSessionLifecycleEvents(root);
    assert.equal(ev.endedBy?.pid, process.pid);
    assert.equal(ev.endedBy?.cwd, process.cwd());
    assert.equal(ev.endedBy?.sessionId, process.env.CLAUDE_CODE_SESSION_ID || null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
