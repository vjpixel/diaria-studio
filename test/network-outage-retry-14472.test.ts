/**
 * test/network-outage-retry-14472.test.ts (#14472)
 *
 * Regressão da queda de rede do `300` em 29/11/2026 (12:45-13:50 UTC, rota
 * default alternando entre cabo e Wi-Fi): 5 units falharam e nenhuma tentou
 * de novo depois que a rede voltou. O retry de rede do #13017 já existia, mas
 * não pegou por três motivos, cada um travado aqui:
 *
 *   1. As assinaturas do `gh` (Go) e do `git`/curl sem rota não estavam na
 *      lista (`connect: no route to host`, `Failed to connect to ... port`).
 *   2. `backlog-reconcile.ts` engolia o stderr do `gh issue list`, então a
 *      saída do passo não tinha assinatura nenhuma para o runner ler.
 *   3. `Diaria-Apoios-Diff-Alarm`, `Diaria-Kit-Doi-Orphan-Guard` e
 *      `Diaria-Branch-Cleanup` não tinham `retryOnTransientNetwork`.
 *
 * As saídas abaixo são as linhas reais do journal de 29/11.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hasTransientNetworkSignature,
  TRANSIENT_NETWORK_EXIT_CODE,
} from "../scripts/lib/transient-network-failure.ts";
import { runScheduledTask, type ExecStepFn } from "../scripts/lib/task-runner.ts";
import { getScheduledTaskByName } from "../scripts/lib/scheduled-tasks.ts";
import { fetchOpenBacklog, type GhRunFn } from "../scripts/backlog-reconcile.ts";
import type { GitSyncResult } from "../scripts/lib/git-sync.ts";

const GH_NO_ROUTE = 'Post "https://api.github.com/graphql": dial tcp 4.228.31.149:443: connect: no route to host';
const GIT_NO_CONNECT =
  "fatal: unable to access 'https://github.com/vjpixel/diaria-studio.git/': " +
  "Failed to connect to github.com port 443 after 39 ms: Could not connect to server";
const KIT_EHOSTUNREACH =
  "[kit-doi-orphan-guard] erro: FetchNetworkError: fetchWithRetry: falhou após 4 tentativa(s) (timeoutMs=15000): fetch failed\n" +
  "  [cause]: [TypeError: fetch failed] {\n    [cause]: AggregateError [EHOSTUNREACH]:\n      code: 'EHOSTUNREACH',";

// Saída do passo `cleanup` do Diaria-Branch-Cleanup em 29/11 (sem os stacks).
const BRANCH_CLEANUP_29_11 = [
  "[branch-cleanup] git worktree prune: (nada a podar)",
  GIT_NO_CONNECT,
  "[branch-cleanup] git fetch origin master --quiet falhou: Command failed: git fetch origin master --quiet",
  GH_NO_ROUTE,
  "[branch-cleanup] gh pr list falhou: Command failed: gh pr list --state all --json headRefName,state --limit 3000",
  " — abortando (fail-closed, sem gh não classifica nada)",
].join("\n");

const NOOP_SYNC = (): GitSyncResult => ({
  outcome: "already_up_to_date",
  message: "no-op de teste",
  branch_before: "master",
  warnings: [],
  proceed: true,
  up_to_date: true,
  commits_behind: 0,
  preserved_stash: null,
  stale_autostash_count: -1,
});

describe("assinaturas de rede da queda de 29/11 (#14472)", () => {
  it("reconhece o gh sem rota e o git/curl sem conexão", () => {
    assert.equal(hasTransientNetworkSignature(GH_NO_ROUTE), true);
    assert.equal(hasTransientNetworkSignature(GIT_NO_CONNECT), true);
    assert.equal(hasTransientNetworkSignature(KIT_EHOSTUNREACH), true);
  });

  it("segue sem reconhecer erro de autenticação do gh", () => {
    assert.equal(hasTransientNetworkSignature("HTTP 401: Bad credentials (https://api.github.com/graphql)"), false);
    assert.equal(hasTransientNetworkSignature("To get started with GitHub CLI, please run:  gh auth login"), false);
  });
});

describe("units que caíram em 29/11 saem com o código de retry (#14472)", () => {
  let workDir: string;
  before(() => {
    workDir = mkdtempSync(join(tmpdir(), "task-runner-14472-"));
  });
  after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  function runReal(name: string, output: string): number {
    const def = getScheduledTaskByName(name);
    assert.ok(def, `${name} existe no registro`);
    const exec: ExecStepFn = () => ({ code: 1, output });
    const result = runScheduledTask(
      { ...def, guard: undefined },
      {
        rootDir: workDir,
        logPathOverride: join(workDir, `${name}-final.log`),
        tempLogPathOverride: join(workDir, `${name}-temp.log`),
        execStep: exec,
        syncCode: NOOP_SYNC,
        reportFailure: () => {},
      },
    );
    return result.code;
  }

  it("Diaria-Branch-Cleanup com a saída real de 29/11 -> 105", () => {
    assert.equal(runReal("Diaria-Branch-Cleanup", BRANCH_CLEANUP_29_11), TRANSIENT_NETWORK_EXIT_CODE);
  });

  it("Diaria-Kit-Doi-Orphan-Guard e Diaria-Apoios-Diff-Alarm com EHOSTUNREACH do Kit -> 105", () => {
    assert.equal(runReal("Diaria-Kit-Doi-Orphan-Guard", KIT_EHOSTUNREACH), TRANSIENT_NETWORK_EXIT_CODE);
    assert.equal(runReal("Diaria-Apoios-Diff-Alarm", KIT_EHOSTUNREACH), TRANSIENT_NETWORK_EXIT_CODE);
  });

  it("Diaria-Backlog-Reconcile com o stderr do gh repassado -> 105", () => {
    const output =
      `[backlog-reconcile] stderr do gh: ${GH_NO_ROUTE}\n` +
      "[backlog-reconcile] 'gh issue list' falhou — não avalia, não corrige. Checar 'gh auth status'.";
    assert.equal(runReal("Diaria-Backlog-Reconcile", output), TRANSIENT_NETWORK_EXIT_CODE);
  });

  it("a saída de 29/11 sem o stderr do gh (o bug) não tinha como ser classificada", () => {
    const output = "[backlog-reconcile] 'gh issue list' falhou — não avalia, não corrige. Checar 'gh auth status'.";
    assert.equal(runReal("Diaria-Backlog-Reconcile", output), 1);
  });
});

describe("fetchOpenBacklog repassa o stderr do gh (#14472)", () => {
  it("gh falhando chama onGhError com o stderr e devolve null", () => {
    const failingRun: GhRunFn = () => ({ status: 1, stdout: "", stderr: GH_NO_ROUTE });
    const seen: string[] = [];
    assert.equal(fetchOpenBacklog("/repo", 300, failingRun, (s) => seen.push(s)), null);
    assert.deepEqual(seen, [GH_NO_ROUTE]);
  });

  it("gh ok não chama onGhError", () => {
    const okRun: GhRunFn = () => ({ status: 0, stdout: "[]", stderr: "" });
    const seen: string[] = [];
    assert.deepEqual(fetchOpenBacklog("/repo", 300, okRun, (s) => seen.push(s)), []);
    assert.deepEqual(seen, []);
  });
});
