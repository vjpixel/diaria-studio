/**
 * #17816 — pedido de merge gravado no registro, sem SendMessage. Só repo temporário.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  checkMergeRequests,
  createMergeRequest,
  decideMergeRequests,
  listMergeRequests,
  mergeRequestCommands,
  MERGE_REQUEST_TTL_MS,
} from "../scripts/lib/sessions/merge-request.ts";
import { listActiveSessions } from "../scripts/lib/session-registry.ts";
import { FAKE_GH_SKIP_WIN32, fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const NOW = "2026-12-29T12:00:00.000Z";

let repo: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "merge-req-"));
  mkdirSync(join(repo, "data", "sessions"), { recursive: true });
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

const ask = () => createMergeRequest(repo, { pr: 10, sha: SHA, sessionId: "s1", now: NOW });

describe("#17816 — pedido de merge", () => {
  it("grava o pedido pendente e não cria sessão nem concessão", () => {
    assert.equal(ask().status, "pending");
    assert.equal(listMergeRequests(repo, Date.parse(NOW))[0].sha, SHA);
    assert.deepEqual(listActiveSessions(repo), []);
  });

  it("recusa SHA curto e PR inválida", () => {
    assert.throws(() => createMergeRequest(repo, { pr: 10, sha: "abc1234", sessionId: "s1" }), /40 hex/);
    assert.throws(() => createMergeRequest(repo, { pr: Number("x"), sha: SHA, sessionId: "s1" }), /--pr/);
  });

  it("SHA diferente do HEAD atual invalida o pedido", () => {
    ask();
    const [r] = checkMergeRequests(repo, () => ({ sha: OTHER, state: "OPEN" }), NOW);
    assert.equal(r.status, "invalid");
    assert.match(r.reason ?? "", /HEAD mudou/);
    assert.equal(listMergeRequests(repo, Date.parse(NOW))[0].status, "invalid");
  });

  it("HEAD igual segue pendente; consulta que falha não invalida e avisa", () => {
    ask();
    assert.equal(checkMergeRequests(repo, () => ({ sha: SHA, state: "OPEN" }), NOW)[0].headChecked, true);
    const [r] = checkMergeRequests(repo, () => null, NOW);
    assert.equal(r.status, "pending");
    assert.equal(r.headChecked, false);
  });

  it("recusa grava o motivo; decisão não alcança outra sessão nem outro repo", () => {
    ask();
    const base = { pr: 10, status: "refused" as const, reason: "CI vermelho", decidedBy: "c", now: NOW };
    assert.equal(decideMergeRequests(repo, { ...base, requestedBy: "outra" }).length, 0);
    assert.equal(decideMergeRequests(repo, { ...base, repo: "vjpixel/diaria-design" }).length, 0);
    assert.equal(decideMergeRequests(repo, base)[0].reason, "CI vermelho");
    assert.equal(decideMergeRequests(repo, base).length, 0);
  });

  it("pedido vencido sai da lista", () => {
    ask();
    assert.deepEqual(listMergeRequests(repo, Date.parse(NOW) + MERGE_REQUEST_TTL_MS + 1), []);
  });
});

describe("#17816 — SHA e concorrência", () => {
  it("concessão só marca granted o pedido do HEAD atual", () => {
    const base = { pr: 10, status: "granted" as const, decidedBy: "c", now: NOW };
    ask();
    assert.deepEqual(decideMergeRequests(repo, base, () => null), []);
    assert.equal(listMergeRequests(repo, Date.parse(NOW))[0].status, "pending");
    assert.equal(decideMergeRequests(repo, base, () => ({ sha: OTHER, state: "OPEN" }))[0].status, "invalid");
    ask();
    assert.equal(decideMergeRequests(repo, base, () => ({ sha: SHA, state: "OPEN" }))[0].status, "granted");
  });

  it("não grava invalid por cima de pedido refeito durante a consulta", () => {
    ask();
    const [r] = checkMergeRequests(
      repo,
      () => {
        createMergeRequest(repo, { pr: 10, sha: OTHER, sessionId: "s1", now: NOW });
        return { sha: OTHER, state: "OPEN" };
      },
      NOW,
    );
    assert.equal(r.status, "pending");
    assert.equal(r.sha, OTHER);
    assert.equal(listMergeRequests(repo, Date.parse(NOW))[0].status, "pending");
  });

  it("comandos prontos levam o --repo do pedido", () => {
    const c = mergeRequestCommands({ ...ask(), repo: "vjpixel/diaria-design" }, "overnight");
    assert.match(c.conceder, /grant-merge --kind overnight .*--repo vjpixel\/diaria-design/);
    assert.match(c.recusar, /refuse-merge-request .*--repo vjpixel\/diaria-design/);
  });
});

describe("#17816 — CLI", { skip: FAKE_GH_SKIP_WIN32 }, () => {
  const CLI = resolve(import.meta.dirname, "..", "scripts/lib/session-registry.ts");

  function cli(args: string[]) {
    const bin = join(repo, "bin");
    mkdirSync(bin, { recursive: true });
    writeFakeGh(bin, `#!/usr/bin/env bash\necho '{"headRefOid":"${SHA}","state":"OPEN"}'\n`);
    const env = fakeGhEnv(bin, { HOME: repo });
    delete env.CLAUDE_CODE_SESSION_ID;
    for (const k of Object.keys(env)) if (/^(CLOUDFLARE|D1_|DIARIA_)/.test(k)) delete env[k];
    return spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), CLI, ...args], {
      cwd: repo,
      env,
      encoding: "utf8",
    });
  }

  beforeEach(() => execFileSync("git", ["init", "-q"], { cwd: repo }));

  it("quem não é coordenadora não recusa", () => {
    ask();
    createMergeRequest(repo, { pr: 10, sha: SHA, sessionId: "s1" });
    const r = cli(["refuse-merge-request", "--pr", "10", "--reason", "x", "--session-id", "s2"]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /só a coordenadora/);
    assert.equal(listMergeRequests(repo)[0].status, "pending");
  });

  it("grant-merge da coordenadora marca o pedido como granted", () => {
    createMergeRequest(repo, { pr: 10, sha: SHA, sessionId: "s1" });
    assert.equal(cli(["register", "--kind", "overnight", "--session-id", "c1"]).status, 0);
    const listed = cli(["merge-requests", "--session-id", "c1"]);
    assert.match(listed.stdout, /grant-merge --kind overnight --granted-to s1 --pr 10 --repo /);
    const r = cli(["grant-merge", "--kind", "overnight", "--granted-to", "s1", "--pr", "10", "--session-id", "c1"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(listMergeRequests(repo)[0].status, "granted");
  });
});
