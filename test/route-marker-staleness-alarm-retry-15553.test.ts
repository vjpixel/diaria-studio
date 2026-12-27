/**
 * test/route-marker-staleness-alarm-retry-15553.test.ts (#15553)
 *
 * Regressão: a unit semanal caía com "'gh issue list' falhou" em falha
 * transitória do GitHub, sem retry e sem o stderr no log. Aqui o `spawn` do
 * `gh` é injetado falhando 1-2 vezes antes de responder: a varredura tem de
 * sair completa. O `sleep` injetado não dorme e registra o backoff pedido.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildRealConsultor,
  describeGhFailure,
  listOpenIssuesForStaleness,
  spawnGhWithRetry,
  GH_RETRY_ATTEMPTS,
  LIST_GH_TIMEOUT_MS,
  type GhRetryDeps,
} from "../scripts/route-marker-staleness-alarm.ts";
import type { GhSpawnResult } from "../scripts/lib/shared/gh-run.ts";

const LIST_STDOUT = JSON.stringify([
  { number: 101, labels: [{ name: "bug" }], body: "corpo", state: "OPEN", comments: [], url: "u101", title: "t101" },
  { number: 102, labels: [], body: "", state: "OPEN", comments: [], url: "u102", title: "t102" },
]);

const TIMEOUT_FAIL: GhSpawnResult = { status: null, stdout: "", stderr: "" };
const GRAPHQL_FAIL: GhSpawnResult = {
  status: 1,
  stdout: "",
  stderr: "GraphQL: Something went wrong while executing your query.\nline 2\n",
};

/** `spawn` que devolve as falhas dadas, em ordem, e depois `success`. */
function flaky(failures: GhSpawnResult[], success: GhSpawnResult) {
  const calls: Array<{ args: string[]; timeoutMs?: number }> = [];
  const spawn = (args: string[], _cwd: string, timeoutMs?: number): GhSpawnResult => {
    calls.push({ args, timeoutMs });
    return calls.length <= failures.length ? failures[calls.length - 1] : success;
  };
  return { spawn, calls };
}

function deps(spawn: GhRetryDeps["spawn"]) {
  const sleeps: number[] = [];
  const logs: string[] = [];
  const d: GhRetryDeps = { spawn, sleep: (ms) => sleeps.push(ms), log: (m) => logs.push(m) };
  return { d, sleeps, logs };
}

describe("listOpenIssuesForStaleness — retry em falha transitória (#15553)", () => {
  for (const n of [1, 2]) {
    it(`gh falha ${n}x e depois responde → lista completa, sem log de erro`, () => {
      const { spawn, calls } = flaky(Array(n).fill(TIMEOUT_FAIL), { status: 0, stdout: LIST_STDOUT, stderr: "" });
      const { d, sleeps, logs } = deps(spawn);
      const issues = listOpenIssuesForStaleness("/tmp", d);
      assert.ok(issues, "varredura deveria sair completa");
      assert.deepEqual(issues.map((i) => i.number), [101, 102]);
      assert.equal(calls.length, n + 1);
      assert.equal(sleeps.length, n, "um backoff entre cada tentativa");
      assert.ok(sleeps.every((ms) => ms > 0));
      assert.deepEqual(logs, []);
      assert.ok(calls.every((c) => c.timeoutMs === LIST_GH_TIMEOUT_MS), "listagem usa o teto próprio, não os 10s default");
    });
  }

  it("todas as tentativas falham → null e o log traz o stderr do gh, não a dica de auth", () => {
    const { spawn, calls } = flaky(Array(GH_RETRY_ATTEMPTS).fill(GRAPHQL_FAIL), { status: 0, stdout: LIST_STDOUT, stderr: "" });
    const { d, logs } = deps(spawn);
    assert.equal(listOpenIssuesForStaleness("/tmp", d), null);
    assert.equal(calls.length, GH_RETRY_ATTEMPTS);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /após 3 tentativa\(s\)/);
    assert.match(logs[0], /exit 1/);
    assert.match(logs[0], /GraphQL: Something went wrong/);
    assert.doesNotMatch(logs[0], /gh auth status/);
  });
});

describe("buildRealConsultor — retry por consulta (#15553)", () => {
  it("gh issue view falha 2x e depois responde → estado real, cobertura sem UNKNOWN", () => {
    const { spawn, calls } = flaky([GRAPHQL_FAIL, TIMEOUT_FAIL], { status: 0, stdout: '{"state":"CLOSED"}', stderr: "" });
    const { d, logs } = deps(spawn);
    const { consultor, coverage } = buildRealConsultor("/tmp", d);
    assert.equal(consultor.getIssueState(7), "CLOSED");
    assert.deepEqual(coverage, { queried: 1, unknown: 0 });
    assert.equal(calls.length, 3);
    assert.deepEqual(logs, []);
    // memoizado: 2ª consulta da mesma issue não chama o gh de novo
    assert.equal(consultor.getIssueState(7), "CLOSED");
    assert.equal(calls.length, 3);
  });

  it("falha persistente → UNKNOWN contado e logado com o stderr", () => {
    const { spawn } = flaky(Array(GH_RETRY_ATTEMPTS).fill(GRAPHQL_FAIL), { status: 0, stdout: '{"state":"OPEN"}', stderr: "" });
    const { d, logs } = deps(spawn);
    const { consultor, coverage } = buildRealConsultor("/tmp", d);
    assert.equal(consultor.getIssueState(8), "UNKNOWN");
    assert.deepEqual(coverage, { queried: 1, unknown: 1 });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /'gh issue view 8'.*GraphQL/);
  });
});

describe("spawnGhWithRetry", () => {
  it("issue inexistente não é retentada (falha permanente)", () => {
    const notFound: GhSpawnResult = { status: 1, stdout: "", stderr: "GraphQL: Could not resolve to an issue or pull request with the number of 999999." };
    const { spawn, calls } = flaky([notFound, notFound, notFound], { status: 0, stdout: "{}", stderr: "" });
    const { d, sleeps } = deps(spawn);
    const { result, attempts } = spawnGhWithRetry(["issue", "view", "999999"], "/tmp", 1000, d);
    assert.equal(result.status, 1);
    assert.equal(attempts, 1);
    assert.equal(calls.length, 1);
    assert.deepEqual(sleeps, []);
  });
});

describe("describeGhFailure", () => {
  it("status null vira 'processo morto' com o teto usado", () => {
    assert.match(describeGhFailure(TIMEOUT_FAIL, 60000), /processo morto \(timeout de 60000ms/);
    assert.match(describeGhFailure(TIMEOUT_FAIL, 60000), /stderr vazio/);
  });

  it("limita o stderr às primeiras 5 linhas não vazias", () => {
    const res: GhSpawnResult = { status: 2, stdout: "", stderr: "a\n\nb\nc\nd\ne\nf\ng\n" };
    const msg = describeGhFailure(res, 1000);
    assert.match(msg, /exit 2; stderr: a \| b \| c \| d \| e$/);
  });
});

describe("buildRealConsultor — PR mergeada citada (#16226)", () => {
  it('state "MERGED" é terminal (CLOSED), sem contar UNKNOWN', () => {
    const { spawn, calls } = flaky([], { status: 0, stdout: '{"state":"MERGED"}', stderr: "" });
    const { d, logs } = deps(spawn);
    const { consultor, coverage } = buildRealConsultor("/tmp", d);
    assert.equal(consultor.getIssueState(16195), "CLOSED");
    assert.deepEqual(coverage, { queried: 1, unknown: 0 });
    assert.equal(calls.length, 1);
    assert.deepEqual(logs, []);
  });
});

// Fonte das respostas: `gh issue view N --json state,url` real no repo em
// 27/12/2026 (#17057, PR; #16535, issue).
describe("buildRealConsultor — distingue PR de issue (#17222)", () => {
  const consultorFor = (stdout: string) => {
    const { spawn, calls } = flaky([], { status: 0, stdout, stderr: "" });
    const { d } = deps(spawn);
    return { ...buildRealConsultor("/tmp", d), calls };
  };

  it("url /pull/N → PR, numa única consulta", () => {
    const { consultor, calls } = consultorFor('{"state":"CLOSED","url":"https://github.com/vjpixel/diaria-studio/pull/17057"}');
    assert.equal(consultor.getIssueState(17057), "CLOSED");
    assert.equal(consultor.isPullRequest?.(17057), true);
    assert.equal(calls.length, 1);
  });

  it("url /issues/N → issue", () => {
    const { consultor } = consultorFor('{"state":"CLOSED","url":"https://github.com/vjpixel/diaria-studio/issues/16535"}');
    assert.equal(consultor.isPullRequest?.(16535), false);
  });

  it("falha de consulta é UNKNOWN, nunca PR", () => {
    const { spawn } = flaky(Array(GH_RETRY_ATTEMPTS).fill(GRAPHQL_FAIL), { status: 0, stdout: "{}", stderr: "" });
    const { d } = deps(spawn);
    const { consultor } = buildRealConsultor("/tmp", d);
    assert.equal(consultor.getIssueState(8), "UNKNOWN");
    assert.equal(consultor.isPullRequest?.(8), false);
  });
});
