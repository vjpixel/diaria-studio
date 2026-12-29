/**
 * test/merge-train-live.test.ts (#6300, regressão #633)
 *
 * Cobre a ORQUESTRAÇÃO viva de scripts/lib/merge-train-live.ts com um
 * `TrainRunner` FAKE (nenhum git/gh/rede real é tocado) — a máquina de
 * estados do trem: caminho feliz (lote passa, merge squash, fecha PRs
 * originais), CI vermelho (bissecta), timeout de CI (tratado como
 * vermelho, bissecta), conflito de integração (bissecta), piso da
 * bissecção (merge solo, sem trem), merge-lock negado (retry bounded, e
 * `lock-blocked` se esgotar), revalidação de Gate 2 antes de mergear.
 *
 * Por que um runner fake em vez de subprocess real: cada teste abriria um
 * PR de verdade / mergearia de verdade contra o GitHub se usasse `gh`/`git`
 * reais — inviável e destrutivo pra suíte de CI. O fake é o mesmo padrão
 * de injeção de dependência já usado noutros módulos deste repo pra
 * separar orquestração de I/O.
 *
 * ISOLAMENTO EM WORKTREE (2ª rodada do fleet review, PR #6361): `exec()`
 * agora aceita um `cwd` opcional por chamada — os testes abaixo distinguem
 * chamadas que rodam no worktree ISOLADO (merge/push da branch de
 * integração) das que rodam no checkout PRINCIPAL (`worktree add/remove`,
 * `gh pr merge`, `git pull`), verificando o 3º argumento de `exec` quando
 * a distinção importa pro teste.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRealTrainRunner,
  fetchTrainPrInfo,
  revalidateGate2,
  buildIntegrationBranch,
  openTrainPr,
  pollTrainCi,
  mergeTrainBatch,
  mergeSoloPr,
  cleanupIntegrationBranch,
  runMergeTrain,
  checkPrRetido,
  partitionRetidoCandidates,
  trainHasRealFailure,
  checkStudioTrainPr,
  syncLocalCheckoutAfterMerge,
  type TrainRunner,
  type ExecResult,
} from "../scripts/lib/merge-train-live.ts";
import { gitEnv } from "../scripts/lib/git-env.ts";
import { summarizeTrainCiRuns, type TrainBatch, type TrainPrInfo } from "../scripts/lib/merge-train.ts";
import { extractRevertedSha } from "../scripts/track-quality-report.ts";
import { hubProseSha256 } from "../scripts/lib/hub-prose-gate.ts";

import { printOutcome } from "../scripts/run-merge-train.ts";

const MAIN_CWD = "C:/repo";

/** Handler roteado por (cmd, args, cwd) — primeiro que casar vence. Chamadas
 * não-casadas lançam (teste malformado, não silêncio). */
type Handler = (args: string[], cwd?: string) => ExecResult;

function ok(stdout = ""): ExecResult {
  return { ok: true, stdout, stderr: "" };
}
function fail(stderr = "erro simulado"): ExecResult {
  return { ok: false, stdout: "", stderr };
}

/** Resposta padrão pra `gh pr view --json statusCheckRollup`: CI verde. */
function ciPassJson(): string {
  return JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: "SUCCESS", status: "COMPLETED" }] });
}
/** Resposta padrão pra `gh api graphql` (threads): nenhuma pendente. */
function noThreadsJson(): string {
  return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
}

/** Resposta padrão pra `gh pr view` da condição 3 (#10294): sem retenção. */
const ORIGEM_OK = { isCrossRepository: false, author: { login: "vjpixel", is_bot: false } };
function notRetidoJson(): string {
  return JSON.stringify({ labels: [{ name: "bug" }], body: "Closes #10", ...ORIGEM_OK });
}
/** PR retida para o editor via label (#10278). */
function retidoJson(): string {
  return JSON.stringify({ labels: [{ name: "retido-para-editor" }], body: "Closes #10", ...ORIGEM_OK });
}
/** Roteia `gh pr view {pr}` da condição 3 de UM PR específico. */
function isRetidoView(pr: number) {
  return (a: string[]) => a[0] === "pr" && a[1] === "view" && a[2] === String(pr) && a.includes("labels,body,isCrossRepository,author");
}

/** #13461: HEAD sintético (40 hex) estável por número de PR. */
function headShaOf(pr: string | number): string {
  return String(pr).padStart(40, "a").slice(-40).replace(/[^0-9a-f]/g, "a");
}
const BASE_SHA = "b".repeat(40);
/** Saída do `gh api compare/{base}...{head} --jq ...`: `behindBy` commits da base fora do HEAD. */
function compareJson(behindBy: number): string {
  return JSON.stringify({ status: behindBy > 0 ? "diverged" : "ahead", behind_by: behindBy, base_sha: BASE_SHA });
}

class FakeTrainRunner implements TrainRunner {
  readonly calls: { cmd: string; args: string[]; cwd?: string }[] = [];
  readonly warnings: string[] = [];
  private clock = 0;
  private handlers: { cmd: string; match: (args: string[], cwd?: string) => boolean; handler: Handler }[] = [];
  private tempDirCounter = 0;

  on(cmd: string, match: (args: string[], cwd?: string) => boolean, handler: Handler): this {
    this.handlers.push({ cmd, match, handler });
    return this;
  }

  /** Roteia automaticamente as chamadas de revalidação de Gate 2 (usadas
   * por mergeTrainBatch/mergeSoloPr em TODO caminho feliz) e de
   * merge-lock — a maioria dos testes quer isso "verde por padrão" e só
   * sobrescreve o que importa pro caso específico. */
  withGate2Green(): this {
    return this.on("npx", (a) => a.includes("scripts/check-pr-session-claims.ts"), () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "view" && a.includes("state,mergedAt"), () => ok(JSON.stringify({ state: "OPEN", mergedAt: null })))
      .on("gh", (a) => a[0] === "pr" && a[1] === "view" && a.includes("statusCheckRollup"), () => ok(ciPassJson()))
      .on("gh", (a) => a[0] === "api" && a[1] === "graphql", () => ok(noThreadsJson()))
      .on("gh", (a) => a[0] === "api" && /\/pulls\/\d+\/files$/.test(a[1] ?? ""), () => ok("README.md\n"))
      .on("gh", (a) => a[0] === "pr" && a[1] === "view" && a.includes("labels,body,isCrossRepository,author"), () => ok(notRetidoJson()))
      .on("gh", (a) => a[0] === "pr" && a[1] === "view" && a.includes("title,body,commits"), () => ok(JSON.stringify({ title: "fix: exemplo", body: "Closes #10" })))
      .withBaseFresh()
      .withBranchDeleteOk();
  }

  /** #15729: leitura da PR já fechada, conferência de PR aberta e `git push --delete` da branch da unidade. */
  withBranchDeleteOk(): this {
    return this.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a.includes("headRefName,headRefOid,state,isCrossRepository"), (a) =>
        ok(JSON.stringify({ headRefName: `develop/fix-${a[2]}`, headRefOid: headShaOf(a[2]), state: "CLOSED", isCrossRepository: false })))
      .on("gh", (a) => a[0] === "pr" && a[1] === "list" && (a.includes("--head") || a.includes("--base")), () => ok("[]"))
      .on("git", (a) => a[0] === "push" && a.some((x) => x.startsWith(":refs/heads/")), () => ok());
  }

  /** #13461: HEAD de cada PR (`headRefOid`) e a comparação com a base. Por
   * padrão o HEAD já contém a base atual (CI dele vale pra base de agora). */
  withBaseFresh(): this {
    return this.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a.includes("headRefOid"), (a) => ok(JSON.stringify({ headRefOid: headShaOf(a[2]) })))
      .on("gh", (a) => a[0] === "api" && /\/compare\//.test(a[1] ?? ""), () => ok(compareJson(0)));
  }

  withLockOk(): this {
    return this.on("npx", (a) => a.includes("merge-lock-acquire"), () => ok()).on("npx", (a) => a.includes("merge-lock-release"), () => ok());
  }

  /** Atualização local pós-merge (#11615): `git fetch origin master` no
   * checkout principal (cwd default) e checkout em master. O `git pull`
   * fica a cargo de cada teste. */
  withLocalOnMaster(branch = "master"): this {
    return this.on("git", (a, cwd) => a[0] === "fetch" && a[1] === "origin" && a[2] === "master" && cwd === undefined, () => ok())
      .on("git", (a) => a[0] === "rev-parse" && a.includes("--abbrev-ref"), () => ok(`${branch}\n`))
      // #17600: pull falho compara HEAD com origin/master; SHAs distintos = falha de verdade.
      .on("git", (a) => a[0] === "rev-parse" && a[1] === "HEAD", () => ok("sha-local\n"))
      .on("git", (a) => a[0] === "rev-parse" && a[1] === "origin/master", () => ok("sha-remoto\n"));
  }

  /** Avança o relógio simulado em cada sleep() — usado por pollTrainCi/retry pra checar timeout sem esperar de verdade. */
  advanceMs = 1000;

  exec(cmd: string, args: string[], cwd?: string): ExecResult {
    this.calls.push({ cmd, args, cwd });
    // Último registrado que casa VENCE (não o primeiro) — permite que um
    // teste use `fullRunner()` como base genérica e SOBRESCREVA só a
    // chamada que importa pro cenário específico, registrando depois.
    const found = [...this.handlers].reverse().find((h) => h.cmd === cmd && h.match(args, cwd));
    if (!found && cmd === "git" && args[0] === "rev-parse" && args[1] === "FETCH_HEAD") {
      // #15729: o SHA que o último `git fetch origin develop/fix-N` trouxe (o mesmo que o
      // `gh pr view` do fake devolve como headRefOid da PR N), salvo teste que roteie outro.
      const lastFetch = [...this.calls].reverse().find((c) => c.cmd === "git" && c.args[0] === "fetch" && /^develop\/fix-/.test(c.args[2] ?? ""));
      return lastFetch ? ok(`${headShaOf(lastFetch.args[2].replace("develop/fix-", ""))}\n`) : fail("sem fetch");
    }
    if (!found) throw new Error(`FakeTrainRunner: chamada não roteirizada: ${cmd} ${args.join(" ")} (cwd=${cwd ?? "default"})`);
    return found.handler(args, cwd);
  }

  async sleep(_ms: number): Promise<void> {
    this.clock += this.advanceMs;
  }

  now(): number {
    return this.clock;
  }

  mkTempDir(prefix: string): string {
    this.tempDirCounter++;
    return `/tmp/${prefix}${this.tempDirCounter}`;
  }

  warn(message: string): void {
    this.warnings.push(message);
  }
}

function makePrInfo(overrides: Partial<TrainPrInfo> = {}): TrainPrInfo {
  return { pr: 100, headRefName: "develop/fix-100", title: "fix: alguma coisa", issueNumbers: [10], ...overrides };
}

describe("fetchTrainPrInfo", () => {
  it("solicita e preserva os commits usados nos trailers do lote (#11268)", () => {
    const runner = new FakeTrainRunner();
    const commits = [{ messageBody: "Co-Authored-By: Pessoa <p@example.com>" }];
    runner.on("gh", (a) => a[0] === "pr" && a.includes("number,headRefName,title,body,labels,files,changedFiles,commits"), () =>
      ok(JSON.stringify({ number: 100, headRefName: "continuo/fix-100", title: "fix: X", body: "", commits })),
    );
    assert.deepEqual(fetchTrainPrInfo(runner, 100).commits, commits);
  });

  it("extrai headRefName/title e as issues via parseClosesIssues do body", () => {
    const runner = new FakeTrainRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === "100", () =>
      ok(JSON.stringify({ number: 100, headRefName: "develop/fix-100", title: "fix: X", body: "Closes #10\nFixes #20\nresolve #30" })),
    );
    const info = fetchTrainPrInfo(runner, 100);
    assert.equal(info.pr, 100);
    assert.equal(info.headRefName, "develop/fix-100");
    assert.deepEqual(info.issueNumbers, [10, 20, 30]);
  });

  it("lança se gh pr view falha", () => {
    const runner = new FakeTrainRunner();
    runner.on("gh", () => true, () => fail("PR não existe"));
    assert.throws(() => fetchTrainPrInfo(runner, 999), /gh pr view falhou/);
  });
});

describe("revalidateGate2", () => {
  it("#11372: não mergeia claim alheia, tanto solo quanto em lote", () => {
    for (const batch of [false, true]) {
      const runner = new FakeTrainRunner().withGate2Green().withLockOk()
        .on("npx", a => a.includes("scripts/check-pr-session-claims.ts"), a => {
          assert.equal(a[a.indexOf("--session-id") + 1], "mine");
          return fail("#10 reivindicada pela sessão other");
        });
      const result = batch
        ? mergeTrainBatch(runner, 900, { prs: [100] } as TrainBatch, [makePrInfo()], { sessionId: "mine", kind: "develop", commitTitle: "fix", commitBody: "Closes #10" })
        : mergeSoloPr(runner, 100, { sessionId: "mine", kind: "develop" });
      assert.equal(result.ok, false);
      assert.match(result.error!, /other/);
      assert.equal(runner.calls.some(c => c.args.includes("merge-lock-acquire") || c.args[1] === "merge"), false);
    }
  });

  it("#17072: PR que muda prosa de hub sem fact-check sai como retida", () => {
    // hub inexistente: não há relatório em nenhuma máquina.
    const runner = new FakeTrainRunner().withGate2Green()
      .on("gh", (a) => a[0] === "api" && /\/pulls\/\d+\/files$/.test(a[1] ?? ""), () => ok("scripts/lib/hubs/zz-teste.ts\n"))
      .on("gh", (a) => a[0] === "api" && /\/pulls\/100$/.test(a[1] ?? ""), () => ok(JSON.stringify({ head: "abc", base: "master" })))
      .on("gh", (a) => a[0] === "api" && /\/contents\//.test(a[1] ?? ""), (a) => ok(a[1].endsWith("ref=abc") ? "novo" : "velho"));
    const result = revalidateGate2(runner, 100);
    assert.equal(result.ok, false);
    assert.equal(result.retido, true);
    assert.match(result.reason!, /#17072.*zz-teste: sem relatório/);
  });

  it("#17126: hub aprovado sem fonte lida passa e avisa no stderr", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "train-hub-aviso-"));
    const data = join(dir, "data", "hub-fact-check");
    mkdirSync(data, { recursive: true });
    writeFileSync(
      join(data, "zz-teste-report.json"),
      JSON.stringify({ claims: [{ claim_id: "c0", verdict: "SUSTAINED" }], contradictions: [], prose_sha256: hubProseSha256("novo") }),
    );
    // fora de um repo git, `hubFactCheckDir()` resolve contra o cwd.
    const cwd = process.cwd();
    process.chdir(dir);
    t.after(() => {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    });
    const logged = t.mock.method(console, "error", () => {});
    const runner = new FakeTrainRunner().withGate2Green()
      .on("gh", (a) => a[0] === "api" && /\/pulls\/\d+\/files$/.test(a[1] ?? ""), () => ok("scripts/lib/hubs/zz-teste.ts\n"))
      .on("gh", (a) => a[0] === "api" && /\/pulls\/100$/.test(a[1] ?? ""), () => ok(JSON.stringify({ head: "abc", base: "master" })))
      .on("gh", (a) => a[0] === "api" && /\/contents\//.test(a[1] ?? ""), (a) => ok(a[1].endsWith("ref=abc") ? "novo" : "velho"));
    const result = revalidateGate2(runner, 100);
    assert.equal(result.ok, true, result.reason);
    assert.match(logged.mock.calls.map((c) => String(c.arguments[0])).join("\n"), /AVISO.*#17126.*zz-teste: 1 veredito/);
    assert.deepEqual(result.warnings, ["PR #100: zz-teste: 1 veredito(s) sem fonte lida (unrecorded: c0)"]);
  });

  for (const lote of [[100], [100, 101]]) {
    it(`#17134: aviso de fonte não lida chega ao resultado do trem (lote de ${lote.length})`, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "train-hub-aviso-"));
      const data = join(dir, "data", "hub-fact-check");
      mkdirSync(data, { recursive: true });
      writeFileSync(
        join(data, "zz-teste-report.json"),
        JSON.stringify({ claims: [{ claim_id: "c0", verdict: "SUSTAINED" }], contradictions: [], prose_sha256: hubProseSha256("novo") }),
      );
      const cwd = process.cwd();
      process.chdir(dir);
      t.after(() => {
        process.chdir(cwd);
        rmSync(dir, { recursive: true, force: true });
      });
      t.mock.method(console, "error", () => {});
      const runner = new FakeTrainRunner().withGate2Green().withLockOk().withLocalOnMaster()
        .on("gh", (a) => a[0] === "api" && /\/pulls\/100\/files$/.test(a[1] ?? ""), () => ok("scripts/lib/hubs/zz-teste.ts\n"))
        .on("gh", (a) => a[0] === "api" && /\/pulls\/100$/.test(a[1] ?? ""), () => ok(JSON.stringify({ head: "abc", base: "master" })))
        .on("gh", (a) => a[0] === "api" && /\/contents\//.test(a[1] ?? ""), (a) => ok(a[1].endsWith("ref=abc") ? "novo" : "velho"))
        .on("git", (a) => ["fetch", "worktree", "merge", "push", "branch"].includes(a[0]), () => ok())
        .on("git", (a) => a[0] === "pull", () => ok())
        .on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/9001\n"))
        .on("gh", (a) => a[0] === "pr" && ["merge", "comment", "close"].includes(a[1]), () => ok())
        .on("npx", (a) => a.includes("scripts/lib/gh-pr-safe-edit.ts"), () => ok());
      const prInfos = lote.map((pr) => makePrInfo({ pr, headRefName: `develop/fix-${pr}` }));
      const outcomes = await runMergeTrain(runner, { prs: lote }, prInfos, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
      const expected = "PR #100: zz-teste: 1 veredito(s) sem fonte lida (unrecorded: c0)";
      assert.deepEqual(outcomes.map((o) => o.warnings), [[expected]], outcomes.map((o) => o.detail).join(" | "));
      assert.ok(printOutcome(outcomes[0]).includes(`AVISO (não bloqueia, #17126): ${expected}`));
    });
  }

  it("ok quando CI passou e zero threads não resolvidas", () => {
    const runner = new FakeTrainRunner().withGate2Green();
    const result = revalidateGate2(runner, 100);
    assert.equal(result.ok, true);
  });

  it("reprova se a condição 1 (CI) não está pass", () => {
    const runner = new FakeTrainRunner();
    runner.on("gh", (a) => a.includes("state,mergedAt"), () => ok(JSON.stringify({ state: "OPEN", mergedAt: null })));
    runner.on("gh", (a) => a.includes("statusCheckRollup"), () =>
      ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: "FAILURE", status: "COMPLETED" }] })),
    );
    const result = revalidateGate2(runner, 100);
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /condição 1/);
  });

  it("reprova se sobra thread não resolvida (condição 2)", () => {
    const runner = new FakeTrainRunner();
    runner
      .on("gh", (a) => a.includes("statusCheckRollup"), () => ok(ciPassJson()))
      .on("gh", (a) => a[0] === "api" && a[1] === "graphql", () =>
        ok(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ id: "T1", isResolved: false, viewerCanResolve: true }], pageInfo: { hasNextPage: false, endCursor: null } } } } } })),
      );
    const result = revalidateGate2(runner, 100);
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /condição 2/);
    // #12734: os IDs das threads retidas saem no resultado e na razão.
    assert.deepEqual(result.blockingThreads, ["T1"]);
    assert.match(result.reason ?? "", /T1/);
  });

  it("reprova (nunca assume ok) se gh pr view falha", () => {
    const runner = new FakeTrainRunner();
    runner.on("gh", () => true, () => fail("timeout"));
    const result = revalidateGate2(runner, 100);
    assert.equal(result.ok, false);
  });

  // #11269: a condição 2 usa o mesmo gate do caminho serial (checkReviewThreads).
  function threadsRunner(payload: unknown): FakeTrainRunner {
    return new FakeTrainRunner()
      .withGate2Green()
      .on("gh", (a) => a[0] === "api" && a[1] === "graphql", () => ok(JSON.stringify(payload)));
  }

  it("#11269: reprova com mais de 100 threads (hasNextPage: true), mesmo com a 1ª página toda resolvida", () => {
    const result = revalidateGate2(
      threadsRunner({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ id: "T1", isResolved: true, viewerCanResolve: true }], pageInfo: { hasNextPage: true, endCursor: "c" } } } } } }),
      100,
    );
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /condição 2.*mais de 100/);
  });

  it("#11269: resposta sem data e sem errors não passa como zero threads", () => {
    const result = revalidateGate2(threadsRunner({}), 100);
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /condição 2.*reviewThreads ausente/);
  });

  it("#11269: resposta sem pageInfo (payload truncado) reprova", () => {
    const result = revalidateGate2(threadsRunner({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }), 100);
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /condição 2.*hasNextPage/);
  });

  it("#11269: thread de revisor externo (viewerCanResolve: false) não bloqueia, igual ao --check", () => {
    const result = revalidateGate2(
      threadsRunner({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ id: "EXT", isResolved: false, viewerCanResolve: false }], pageInfo: { hasNextPage: false, endCursor: null } } } } } }),
      100,
    );
    assert.equal(result.ok, true, result.reason);
  });

  it("#11269: consulta as threads do repo do trem com variáveis do GraphQL (query do helper)", () => {
    const runner = new FakeTrainRunner().withGate2Green();
    revalidateGate2(runner, 4242);
    const gql = runner.calls.find((c) => c.cmd === "gh" && c.args[0] === "api" && c.args[1] === "graphql");
    assert.ok(gql, "consultou as threads");
    assert.ok(gql.args.includes("owner=vjpixel") && gql.args.includes("name=diaria-studio") && gql.args.includes("pr=4242"), JSON.stringify(gql.args));
    assert.ok(gql.args.some((a) => a.includes("hasNextPage")), "a query pede pageInfo.hasNextPage");
  });
});

describe("buildIntegrationBranch — worktree isolado (2ª rodada do fleet review)", () => {
  const batch: TrainBatch = { prs: [100, 101] };
  const prInfos: TrainPrInfo[] = [
    makePrInfo({ pr: 100, headRefName: "develop/fix-100" }),
    makePrInfo({ pr: 101, headRefName: "develop/fix-101" }),
  ];

  it("caminho feliz: fetch base no checkout principal, worktree add, fetch+merge de cada PR NO WORKTREE, push", () => {
    const runner = new FakeTrainRunner();
    runner
      .on("git", (a, cwd) => a[0] === "fetch" && a[2] === "master" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "worktree" && a[1] === "add" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "fetch" && (a[2] === "develop/fix-100" || a[2] === "develop/fix-101") && cwd !== MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "merge" && cwd !== MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "push" && cwd !== MAIN_CWD, () => ok());

    const result = buildIntegrationBranch(runner, batch, prInfos, { baseBranch: "master", branchName: "merge-train/lote-1", mainCwd: MAIN_CWD });
    assert.equal(result.ok, true);
    assert.equal(result.branchName, "merge-train/lote-1");
    assert.ok(result.worktreePath.length > 0);
    // #15729: o SHA de FETCH_HEAD de cada PR fica registrado (prova do que o trem integrou).
    assert.deepEqual(result.integratedShas, { 100: headShaOf(100), 101: headShaOf(101) });
    // Ordem importa: os 2 merges acontecem na ordem do lote, no worktree.
    const mergeCalls = runner.calls.filter((c) => c.cmd === "git" && c.args[0] === "merge");
    assert.equal(mergeCalls.length, 2);
    assert.ok(mergeCalls.every((c) => c.cwd === result.worktreePath), "merges devem rodar no worktree isolado, não no checkout principal");
  });

  it("merge conflitante: aborta o merge NO WORKTREE, devolve conflictOnPr, nunca toca o checkout principal", () => {
    const runner = new FakeTrainRunner();
    runner
      .on("git", (a, cwd) => a[0] === "fetch" && a[2] === "master" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "worktree" && a[1] === "add" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "fetch" && a[2] === "develop/fix-100" && cwd !== MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "merge" && !a.includes("--abort") && cwd !== MAIN_CWD, () => fail("CONFLICT"))
      .on("git", (a, cwd) => a[0] === "merge" && a.includes("--abort") && cwd !== MAIN_CWD, () => ok());

    const result = buildIntegrationBranch(runner, { prs: [100] }, prInfos, { baseBranch: "master", branchName: "merge-train/x", mainCwd: MAIN_CWD });
    assert.equal(result.ok, false);
    assert.equal(result.conflictOnPr, 100);
    assert.ok(runner.calls.some((c) => c.cmd === "git" && c.args.includes("--abort")), "merge --abort deve ser chamado após conflito");
    assert.ok(!runner.calls.some((c) => c.cmd === "git" && c.cwd === MAIN_CWD && (c.args[0] === "checkout" || c.args[0] === "merge")), "checkout principal nunca deve ser tocado por um merge/checkout de conteúdo");
  });

  it("--abort também falhando: reporta erro mas NÃO trava — worktree é descartável, avisa via runner.warn", () => {
    const runner = new FakeTrainRunner();
    runner
      .on("git", (a, cwd) => a[0] === "fetch" && a[2] === "master" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "worktree" && a[1] === "add" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "fetch" && a[2] === "develop/fix-100" && cwd !== MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "merge" && !a.includes("--abort") && cwd !== MAIN_CWD, () => fail("CONFLICT"))
      .on("git", (a, cwd) => a[0] === "merge" && a.includes("--abort") && cwd !== MAIN_CWD, () => fail("index travado"));

    const result = buildIntegrationBranch(runner, { prs: [100] }, prInfos, { baseBranch: "master", branchName: "merge-train/x", mainCwd: MAIN_CWD });
    assert.equal(result.ok, false);
    assert.equal(result.conflictOnPr, 100);
    assert.ok(runner.warnings.length > 0, "abort falhando deve gerar warn, não ser engolido em silêncio");
  });

  it("git push falhando reporta erro sem conflictOnPr (não é problema de conteúdo, é de rede/permissão)", () => {
    const runner = new FakeTrainRunner();
    runner
      .on("git", (a, cwd) => a[0] === "fetch" && a[2] === "master" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "worktree" && a[1] === "add" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "fetch" && cwd !== MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "merge" && cwd !== MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "push" && cwd !== MAIN_CWD, () => fail("permission denied"));

    const result = buildIntegrationBranch(runner, batch, prInfos, { baseBranch: "master", branchName: "merge-train/lote-1", mainCwd: MAIN_CWD });
    assert.equal(result.ok, false);
    assert.equal(result.conflictOnPr, undefined);
  });
});

describe("cleanupIntegrationBranch", () => {
  it("caminho feliz: remove worktree, deleta branch remota (best-effort) e local, no checkout principal", () => {
    const runner = new FakeTrainRunner();
    runner
      .on("git", (a, cwd) => a[0] === "worktree" && a[1] === "remove" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "push" && a.includes("--delete") && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "branch" && a.includes("-D") && cwd === MAIN_CWD, () => ok());

    const result = cleanupIntegrationBranch(runner, "merge-train/lote-1", "/tmp/wt1", MAIN_CWD);
    assert.equal(result.ok, true);
  });

  it("#16486: remove o próprio worktree locked initializing com força dupla", () => {
    const runner = new FakeTrainRunner()
      .on("git", a => a[0] === "worktree" && a[1] === "remove",
        a => a.filter(x => x === "--force").length === 2 ? ok() : fail("locked: initializing; use -f -f"))
      .on("git", a => a[0] === "push" || a[0] === "branch", () => ok());
    assert.equal(cleanupIntegrationBranch(runner, "merge-train/test", "/tmp/train-16486-missing", MAIN_CWD).ok, true);
    assert.deepEqual(runner.calls.filter(c => c.args[0] === "worktree").map(c => c.args),
      [["worktree", "remove", "--force", "/tmp/train-16486-missing"],
       ["worktree", "remove", "--force", "--force", "/tmp/train-16486-missing"]]);
  });

  it("worktree remove falhando: reporta ok:false + warn, mas não lança (best-effort, achado do fleet review)", () => {
    const runner = new FakeTrainRunner();
    runner
      .on("git", (a, cwd) => a[0] === "worktree" && a[1] === "remove" && cwd === MAIN_CWD, () => fail("worktree travado"))
      .on("git", (a, cwd) => a[0] === "push" && a.includes("--delete") && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "branch" && a.includes("-D") && cwd === MAIN_CWD, () => fail("branch ainda em uso"));

    const result = cleanupIntegrationBranch(runner, "merge-train/lote-1", "/tmp/wt1", MAIN_CWD);
    assert.equal(result.ok, false);
    // #14335: git falho sem remoção parcial (pasta inexistente) = só o aviso do
    // git; o da limpeza pós-remove não repete o mesmo erro.
    assert.equal(runner.warnings.length, 1, runner.warnings.join("\n"));
    assert.match(runner.warnings[0], /git worktree remove --force falhou pra \/tmp\/wt1 .*worktree travado/);
  });

  it("#8209 (regressão #633): git reporta sucesso mas sobra uma casca com junction node_modules -> resolveWorktreeRemoval limpa via fallback, alvo intacto", () => {
    const base = mkdtempSync(join(tmpdir(), "diaria-mtl-8209-"));
    const worktreePath = join(base, "worktree-integracao");
    const nodeModulesTarget = join(base, "SHARED-node-modules-descartavel");
    mkdirSync(nodeModulesTarget, { recursive: true });
    writeFileSync(join(nodeModulesTarget, "canary.txt"), "conteúdo real do node_modules do checkout principal");
    mkdirSync(worktreePath, { recursive: true });
    symlinkSync(nodeModulesTarget, join(worktreePath, "node_modules"), "dir");

    const runner = new FakeTrainRunner();
    runner
      // git relata sucesso, mas — igual ao #8209 no Windows — o diretório
      // sobrevive por causa da junction/symlink lá dentro.
      .on("git", (a, cwd) => a[0] === "worktree" && a[1] === "remove" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "push" && a.includes("--delete") && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "branch" && a.includes("-D") && cwd === MAIN_CWD, () => ok());

    const result = cleanupIntegrationBranch(runner, "merge-train/lote-1", worktreePath, MAIN_CWD);

    assert.equal(result.ok, true, "a limpeza segura de fallback recupera a casca — o resultado final continua ok");
    assert.equal(existsSync(worktreePath), false, "a casca precisa sumir depois do fallback");
    // Asserção mais importante do teste (#8209): o ALVO do link sobrevive
    // intacto — prova que a limpeza NUNCA seguiu a junction/symlink pra
    // dentro do node_modules do checkout principal.
    assert.equal(existsSync(nodeModulesTarget), true, "alvo do link precisa sobreviver intacto");
    assert.equal(readFileSync(join(nodeModulesTarget, "canary.txt"), "utf8"), "conteúdo real do node_modules do checkout principal");

    rmSync(base, { recursive: true, force: true });
  });
});

describe("openTrainPr", () => {
  it("extrai o número do PR da URL impressa por gh pr create", () => {
    const runner = new FakeTrainRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/vjpixel/diaria-studio/pull/6400\n"));
    const n = openTrainPr(runner, "merge-train/lote-1", "master", "[trem] lote de 2", "corpo");
    assert.equal(n, 6400);
  });

  it("lança se gh pr create falha", () => {
    const runner = new FakeTrainRunner();
    runner.on("gh", () => true, () => fail("erro"));
    assert.throws(() => openTrainPr(runner, "x", "master", "t", "b"), /gh pr create falhou/);
  });

  it("lança se a saída não tem número de PR reconhecível", () => {
    const runner = new FakeTrainRunner();
    runner.on("gh", () => true, () => ok("saída inesperada sem URL"));
    assert.throws(() => openTrainPr(runner, "x", "master", "t", "b"), /não consegui extrair/);
  });
});

describe("pollTrainCi", () => {
  it("verdict pass assim que evaluatePrChecksGate resolve para pass", async () => {
    const runner = new FakeTrainRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "view", () => ok(ciPassJson()));
    const verdict = await pollTrainCi(runner, 6400, { timeoutMs: 60_000, intervalMs: 1000 });
    assert.equal(verdict, "pass");
  });

  it("verdict fail assim que qualquer check reprova", async () => {
    const runner = new FakeTrainRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "view", () =>
      ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: "FAILURE", status: "COMPLETED" }] })),
    );
    const verdict = await pollTrainCi(runner, 6400, { timeoutMs: 60_000, intervalMs: 1000 });
    assert.equal(verdict, "fail");
  });

  it("continua fazendo polling enquanto pending, até estourar o timeout — vira 'timeout'", async () => {
    const runner = new FakeTrainRunner();
    runner.advanceMs = 20_000; // cada sleep() simulado avança 20s
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "view", () =>
      ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: null, status: "IN_PROGRESS" }] })),
    );
    const verdict = await pollTrainCi(runner, 6400, { timeoutMs: 50_000, intervalMs: 1000 });
    assert.equal(verdict, "timeout");
  });

  it("check IN_PROGRESS lento (#13693): passa do timeoutMs e conclui antes do runningCeilingMs → pass", async () => {
    const runner = new FakeTrainRunner();
    runner.advanceMs = 20_000;
    let call = 0;
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "view", () => {
      call++;
      const done = call > 5; // ~100s simulados, acima do timeoutMs de 50s
      return ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: done ? "SUCCESS" : null, status: done ? "COMPLETED" : "IN_PROGRESS", startedAt: "2026-11-19T10:00:00Z" }] }));
    });
    const verdict = await pollTrainCi(runner, 6400, { timeoutMs: 50_000, intervalMs: 1000, runningCeilingMs: 300_000 });
    assert.equal(verdict, "pass");
  });

  it("check IN_PROGRESS que passa do runningCeilingMs → timeout; pendente sem run segue no timeoutMs", async () => {
    const runner = new FakeTrainRunner();
    runner.advanceMs = 20_000;
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "view", () =>
      ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: null, status: "IN_PROGRESS" }] })),
    );
    assert.equal(await pollTrainCi(runner, 6400, { timeoutMs: 50_000, intervalMs: 1000, runningCeilingMs: 120_000 }), "timeout");
    const r2 = new FakeTrainRunner();
    r2.advanceMs = 20_000;
    let calls = 0;
    r2.on("gh", (a) => a[0] === "pr" && a[1] === "view", () => { calls++; return ok(JSON.stringify({ statusCheckRollup: [] })); });
    assert.equal(await pollTrainCi(r2, 6400, { timeoutMs: 50_000, intervalMs: 1000, runningCeilingMs: 600_000 }), "timeout");
    assert.ok(calls <= 4, `sem run não deve estender (calls=${calls})`);
  });

  it("pending vira pass assim que o check conclui (várias rodadas de polling)", async () => {
    const runner = new FakeTrainRunner();
    let call = 0;
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "view", () => {
      call++;
      const conclusion = call < 3 ? null : "SUCCESS";
      const status = call < 3 ? "IN_PROGRESS" : "COMPLETED";
      return ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion, status }] }));
    });
    const verdict = await pollTrainCi(runner, 6400, { timeoutMs: 60_000, intervalMs: 1000 });
    assert.equal(verdict, "pass");
    assert.equal(call, 3);
  });
});

const INTEGRATED_SHAS = { 100: headShaOf(100), 101: headShaOf(101) };

describe("mergeTrainBatch", () => {
  const batch: TrainBatch = { prs: [100, 101] };
  const prInfos: TrainPrInfo[] = [makePrInfo({ pr: 100 }), makePrInfo({ pr: 101, issueNumbers: [11] })];

  it("caminho feliz: revalida Gate 2 de cada PR → lock → squash merge → pull → release → comenta+fecha as 2 PRs originais", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok())
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "comment", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "close", () => ok());

    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "sess-1", kind: "develop", commitTitle: "trem(#6300): lote", commitBody: "Closes #10, #11" });
    assert.equal(result.ok, true);
    assert.equal(runner.calls.filter((c) => c.cmd === "gh" && c.args[1] === "close").length, 2);
    assert.equal(runner.calls.filter((c) => c.cmd === "gh" && c.args[1] === "comment").length, 2);
  });

  it("#15729: apaga a branch de cada unidade fechada e NÃO mexe na branch de PR que não fechou", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok())
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "comment", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "close", (a) => (a[2] === "101" ? fail("sem permissão") : ok()));

    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b", integratedShas: INTEGRATED_SHAS });
    assert.equal(result.ok, true);
    const deletes = runner.calls.filter((c) => c.cmd === "git" && c.args[0] === "push").map((c) => c.args[c.args.length - 1]);
    assert.deepEqual(deletes, [":refs/heads/develop/fix-100"], "a 101 não fechou: a branch dela fica");
    assert.match(result.error ?? "", /fechar PR #101 falhou/);
  });

  it("#15729: falha ao apagar a branch nunca derruba o merge nem vira erro", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok())
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "comment", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "close", () => ok())
      .on("git", (a) => a[0] === "push", () => fail("remote: permission denied"));
    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b", integratedShas: INTEGRATED_SHAS });
    assert.equal(result.ok, true);
    assert.ok(runner.warnings.some((w) => /preservada \(#15729\)/.test(w)));
    assert.match(result.error ?? "", /preservada \(#15729\).*permission denied/, "o motivo vai nos warnings devolvidos, não só no runner.warn (#15729)");
  });

  it("#15729: unidade andou entre a integração e o fechamento: a branch fica e o motivo volta nos warnings", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok())
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "comment", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "close", () => ok());
    // Commit novo depois do merge: a conferência sob o lock passou, o fechamento lê outro HEAD.
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a.includes("headRefName,headRefOid,state,isCrossRepository"), (a) =>
      ok(JSON.stringify({ headRefName: `develop/fix-${a[2]}`, headRefOid: "9".repeat(40), state: "CLOSED", isCrossRepository: false })));
    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b", integratedShas: INTEGRATED_SHAS });
    assert.equal(result.ok, true);
    assert.equal(runner.calls.filter((c) => c.cmd === "git" && c.args[0] === "push").length, 0, "nenhuma deleção");
    assert.match(result.error ?? "", /andou depois da integração/);
  });

  it("#15729: sem SHA integrado registrado, a branch fica (fail-closed)", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok())
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "comment", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "close", () => ok());
    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b" });
    assert.equal(result.ok, true);
    assert.equal(runner.calls.filter((c) => c.cmd === "git" && c.args[0] === "push").length, 0);
  });

  it("#15729: comentário-marcador não gravado: fecha a PR mas preserva a branch e avisa", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok())
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "comment", (a) => (a[2] === "100" ? fail("rate limit") : ok()))
      .on("gh", (a) => a[0] === "pr" && a[1] === "close", () => ok());
    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b", integratedShas: INTEGRATED_SHAS });
    assert.equal(result.ok, true);
    const deletes = runner.calls.filter((c) => c.cmd === "git" && c.args[0] === "push").map((c) => c.args[c.args.length - 1]);
    assert.deepEqual(deletes, [":refs/heads/develop/fix-101"]);
    assert.match(result.error ?? "", /comentário-marcador não gravado/);
  });

  it("PR do lote mergeada fora do trem (#13388): fora do Gate 2 e do fechamento, sem erro", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner
      .on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === "100" && a.includes("state,mergedAt"), () => ok(JSON.stringify({ state: "MERGED", mergedAt: "2026-11-17T12:00:00Z" })))
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok())
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "comment", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "close", () => ok());

    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b", integratedShas: INTEGRATED_SHAS });
    assert.deepEqual(result, { ok: true });
    const closed = runner.calls.filter((c) => c.cmd === "gh" && c.args[1] === "close").map((c) => c.args[2]);
    assert.deepEqual(closed, ["101"]);
    assert.equal(runner.calls.filter((c) => c.cmd === "gh" && c.args[1] === "comment" && c.args[2] === "100").length, 0);
  });

  describe("#17376 — HEAD de cada PR contra o commit integrado, sob o lock", () => {
    const green = () =>
      new FakeTrainRunner().withGate2Green().withLockOk()
        .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok())
        .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok())
        .on("gh", (a) => a[0] === "pr" && (a[1] === "comment" || a[1] === "close"), () => ok());
    const headView = (pr: number) => (a: string[]) => a[0] === "pr" && a[1] === "view" && a[2] === String(pr) && a.includes("headRefOid");
    const call = (runner: FakeTrainRunner, integratedShas: Record<number, string> = INTEGRATED_SHAS) =>
      mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b", integratedShas });
    const assertBlocked = (runner: FakeTrainRunner) => {
      assert.ok(!runner.calls.some((c) => c.cmd === "gh" && c.args[0] === "pr" && ["merge", "close", "comment"].includes(c.args[1])), "sem merge e PRs abertas");
      assert.ok(runner.calls.some((c) => c.cmd === "npx" && c.args.includes("merge-lock-release")), "lock liberado");
    };

    it("commit novo com CI verde impede o merge e diz qual PR mudou", () => {
      const runner = green().on("gh", headView(101), () => ok(JSON.stringify({ headRefOid: "c".repeat(40) })));
      const result = call(runner);
      assert.equal(result.ok, false);
      assert.deepEqual(result.headMismatchPrs, [101]);
      assert.match(result.error ?? "", /PR #101 mudou de commit/);
      assertBlocked(runner);
    });

    it("HEAD ilegível impede o merge", () => {
      const runner = green().on("gh", headView(100), () => fail("502 Bad Gateway"));
      const result = call(runner);
      assert.deepEqual(result.headMismatchPrs, [100]);
      assert.match(result.error ?? "", /HEAD ilegível.*#100/);
      assertBlocked(runner);
    });

    it("integratedShas sem o SHA de uma PR impede o merge", () => {
      const runner = green();
      const result = call(runner, { 100: headShaOf(100) });
      assert.deepEqual(result.headMismatchPrs, [101]);
      assertBlocked(runner);
    });

    it("lote sem mudança mergeia, com a conferência entre o lock e o merge", () => {
      const runner = green();
      assert.deepEqual(call(runner), { ok: true });
      const at = (pred: (c: { cmd: string; args: string[] }) => boolean) => runner.calls.findIndex(pred);
      const lock = at((c) => c.args.includes("merge-lock-acquire"));
      const read = at((c) => c.cmd === "gh" && headView(101)(c.args));
      const merge = at((c) => c.cmd === "gh" && c.args[1] === "merge");
      assert.ok(lock >= 0 && lock < read && read < merge);
      assert.ok(runner.calls.some((c) => c.args.includes("merge-lock-release")));
    });
  });

  it("revalidação de Gate 2 falhando pra 1 PR do lote: NÃO tenta lock nem merge", () => {
    const runner = new FakeTrainRunner();
    runner.on("gh", (a) => a.includes("state,mergedAt"), () => ok(JSON.stringify({ state: "OPEN", mergedAt: null })));
    runner.on("gh", (a) => a.includes("statusCheckRollup"), () =>
      ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: "FAILURE", status: "COMPLETED" }] })),
    );
    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b" });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /revalidação de Gate 2/);
    assert.ok(!runner.calls.some((c) => c.cmd === "npx"), "não pode tentar o lock se a revalidação já reprovou");
  });

  it("merge-lock negado: reporta lockDenied:true, NUNCA tenta o gh pr merge", () => {
    const runner = new FakeTrainRunner().withGate2Green();
    runner.on("npx", (a) => a.includes("merge-lock-acquire"), () => fail("denied (held by another session)"));
    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b" });
    assert.equal(result.ok, false);
    assert.equal(result.lockDenied, true);
    assert.ok(!runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "merge"), "não pode tentar merge sem o lock");
  });

  it("acquire falhando por motivo NÃO identificável como 'denied': lockDenied fica false/undefined, não presume a causa", () => {
    const runner = new FakeTrainRunner().withGate2Green();
    runner.on("npx", (a) => a.includes("merge-lock-acquire"), () => fail("ENOENT: tsx não encontrado"));
    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b" });
    assert.equal(result.ok, false);
    assert.ok(!result.lockDenied, "erro que não menciona 'denied' não deve ser rotulado como negação de lock");
  });

  it("lock sempre é liberado, mesmo se gh pr merge falhar (finally)", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => fail("CI mudou de verde pra vermelho entre o poll e o merge"))
      .on("gh", (a) => a[0] === "pr" && a[1] === "view" && a.includes("state,mergedAt"), () => ok(JSON.stringify({ state: "OPEN", mergedAt: null })));

    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b" });
    assert.equal(result.ok, false);
    assert.ok(runner.calls.some((c) => c.cmd === "npx" && c.args.includes("merge-lock-release")), "lock deve ser liberado mesmo em falha");
  });

  it("#573 — gh pr merge reporta falha, mas gh pr view confirma MERGED: trata como sucesso (o remoto é a fonte de verdade)", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => fail("timeout local, mas pode ter ido"))
      .on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === "6400" && a.includes("state,mergedAt"), () => ok(JSON.stringify({ state: "MERGED", mergedAt: "2026-08-26T12:00:00Z" })))
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok())
      .on("gh", (a) => a[0] === "pr" && (a[1] === "comment" || a[1] === "close"), () => ok());

    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b" });
    assert.equal(result.ok, true, "confirmação via gh pr view --json state,mergedAt deve prevalecer sobre o exit code do gh pr merge");
  });

  it("#11630 — merge confirmado via GitHub e fetch falho ainda fecha o lote e preserva os dois avisos", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk()
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => fail("timeout"))
      .on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === "6400" && a.includes("state,mergedAt"), () => ok(JSON.stringify({ state: "MERGED", mergedAt: "2026-10-29T12:00:00Z" })))
      .withLocalOnMaster("continuo/fix-11630")
      .on("git", (a) => a[0] === "fetch", () => fail("offline"))
      .on("gh", (a) => a[0] === "pr" && a[1] === "comment", () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "close", (a) => a[2] === "100" ? fail("close indisponível") : ok());
    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b" });
    assert.equal(result.ok, true);
    assert.match(result.error ?? "", /offline/);
    assert.match(result.error ?? "", /fechar PR #100 falhou: close indisponível/);
    assert.deepEqual(runner.calls.filter((c) => c.cmd === "gh" && c.args[1] === "close").map((c) => c.args[2]), ["100", "101"]);
  });

  it("git pull local falhando NÃO desfaz o merge — reporta ok:true com aviso (merge já é fato consumado no remoto)", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok())
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => fail("network blip"))
      .on("gh", (a) => a[0] === "pr" && (a[1] === "comment" || a[1] === "close"), () => ok());

    const result = mergeTrainBatch(runner, 6400, batch, prInfos, { sessionId: "s", kind: "develop", commitTitle: "t", commitBody: "b" });
    assert.equal(result.ok, true);
    assert.match(result.error ?? "", /pull local falhou/);
    assert.deepEqual(runner.calls.filter((c) => c.cmd === "gh" && c.args[1] === "comment").map((c) => c.args[2]), ["100", "101"]);
    assert.deepEqual(runner.calls.filter((c) => c.cmd === "gh" && c.args[1] === "close").map((c) => c.args[2]), ["100", "101"]);
    const release = runner.calls.findIndex((c) => c.cmd === "npx" && c.args.includes("merge-lock-release"));
    const firstClose = runner.calls.findIndex((c) => c.cmd === "gh" && c.args[1] === "close");
    assert.ok(release >= 0 && release < firstClose, "libera o lock antes de fechar as PRs originais");
  });
});

describe("syncLocalCheckoutAfterMerge — checkout principal fora de master (#11615)", () => {
  const noTracking = "There is no tracking information for the current branch.\nPlease specify which branch you want to merge with.";

  it("checkout em branch alheia sem upstream: busca origin/master, NÃO roda git pull e devolve uma linha curta", () => {
    const runner = new FakeTrainRunner()
      .withLocalOnMaster("continuo/fix-11542-drive-cover")
      .on("git", (a) => a[0] === "pull", () => fail(noTracking));

    const note = syncLocalCheckoutAfterMerge(runner);
    assert.ok(note);
    assert.match(note, /checkout local em continuo\/fix-11542-drive-cover, não em master: atualização local pulada/);
    assert.doesNotMatch(note, /tracking information/);
    assert.ok(!note.includes("\n"), "aviso de uma linha só");
    assert.ok(runner.calls.some((c) => c.cmd === "git" && c.args.join(" ") === "fetch origin master"), "fetch de master acontece sempre");
    assert.equal(runner.calls.some((c) => c.cmd === "git" && c.args[0] === "pull"), false, "nunca puxa sobre a branch de outra sessão");
  });

  it("checkout em master: fetch + pull --ff-only origin master, sem aviso", () => {
    const runner = new FakeTrainRunner().withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok());
    assert.equal(syncLocalCheckoutAfterMerge(runner), null);
    const pull = runner.calls.find((c) => c.cmd === "git" && c.args[0] === "pull");
    assert.deepEqual(pull?.args, ["pull", "--ff-only", "origin", "master"]);
  });

  it("fetch falhando fora de master: ainda pula sem erro, citando só a 1ª linha do stderr", () => {
    const runner = new FakeTrainRunner()
      .on("git", (a) => a[0] === "fetch", () => fail("fatal: unable to access\nlinha 2"))
      .on("git", (a) => a[0] === "rev-parse", () => ok("outra\n"));
    const note = syncLocalCheckoutAfterMerge(runner);
    assert.match(note ?? "", /checkout local em outra.*git fetch origin master também falhou: fatal: unable to access\)$/);
  });

  it("mergeSoloPr com checkout em branch alheia: merge ok:true e o detail traz o aviso curto, não o erro do git", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk().withLocalOnMaster("continuo/fix-11542-drive-cover");
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok()).on("git", (a) => a[0] === "pull", () => fail(noTracking));
    const result = mergeSoloPr(runner, 100, { sessionId: "s", kind: "overnight" });
    assert.equal(result.ok, true);
    assert.match(result.error ?? "", /^merge OK \(confirmado\); checkout local em continuo\/fix-11542-drive-cover/);
    assert.doesNotMatch(result.error ?? "", /tracking information|pull local falhou/);
  });
});

describe("mergeSoloPr — piso da bissecção, caminho de hoje sem trem", () => {
  it("caminho feliz: revalida Gate 2 → lock → squash merge com título/body atuais da PR → pull → release", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok()).withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok());

    const result = mergeSoloPr(runner, 100, { sessionId: "s", kind: "develop" });
    assert.equal(result.ok, true);
    const mergeCall = runner.calls.find((c) => c.cmd === "gh" && c.args[1] === "merge");
    assert.ok(mergeCall);
    // #11216: --subject explícito faz o GitHub NÃO acrescentar " (#N)" —
    // o sufixo tem que vir de nós.
    assert.equal(mergeCall.args[mergeCall.args.indexOf("--subject") + 1], "fix: exemplo (#100)");
    assert.equal(mergeCall.args[mergeCall.args.indexOf("--body") + 1], "Closes #10");
  });

  it("#11216: título que já termina com (#N) do próprio PR não duplica o sufixo", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner
      .on("gh", (a) => a.includes("title,body,commits"), () => ok(JSON.stringify({ title: "fix: x (#100)", body: "Closes #10" })))
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok())
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok());
    assert.equal(mergeSoloPr(runner, 100, { sessionId: "s", kind: "develop" }).ok, true);
    const mergeCall = runner.calls.find((c) => c.cmd === "gh" && c.args[1] === "merge");
    assert.ok(mergeCall);
    assert.equal(mergeCall.args[mergeCall.args.indexOf("--subject") + 1], "fix: x (#100)");
  });

  it("#11216: trailer 'This reverts commit' de um commit da PR é preservado no body do squash", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    const sha = "ac29012ff0123456789abcdef0123456789abcde";
    runner
      .on("gh", (a) => a.includes("title,body,commits"), () =>
        ok(JSON.stringify({
          title: 'Revert "fix: y"',
          body: "Reverte #11190.",
          commits: [{ messageHeadline: 'Revert "fix: y"', messageBody: `This reverts commit ${sha}.` }],
        })))
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok())
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok());
    assert.equal(mergeSoloPr(runner, 200, { sessionId: "s", kind: "develop" }).ok, true);
    const mergeCall = runner.calls.find((c) => c.cmd === "gh" && c.args[1] === "merge");
    assert.ok(mergeCall);
    const squashBody = mergeCall.args[mergeCall.args.indexOf("--body") + 1];
    assert.equal(squashBody, `Reverte #11190.\n\nThis reverts commit ${sha}.`);
    assert.equal(extractRevertedSha(squashBody), sha);
  });

  it("#11190: body REFS prevalece sobre Closes antigo no commit", () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    const body = "REFS #11119, NÃO CLOSES (escopo parcial)";
    runner.on("gh", (a) => a.includes("title,body,commits"), () => ok(JSON.stringify({ title: "fix: escopo parcial", body })))
      .on("gh", (a) => a[1] === "merge", (args) => {
        // Sem mensagem explícita, o squash do GitHub herda o commit antigo.
        const squashBody = args.includes("--body") ? args[args.indexOf("--body") + 1] : "Closes #11119";
        assert.equal(squashBody, body);
        return ok();
      })
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok());
    assert.equal(mergeSoloPr(runner, 100, { sessionId: "s", kind: "develop" }).ok, true);
    const lockIndex = runner.calls.findIndex((c) => c.args.includes("merge-lock-acquire"));
    const readIndex = runner.calls.findIndex((c) => c.args.includes("title,body,commits"));
    assert.ok(readIndex > lockIndex, "relê a PR sob o lock, sem usar snapshot da descoberta");
  });

  for (const response of [fail("offline"), ok("invalid json"), ok("{}"), ok('{"title":"fix"}')]) {
    it(`#11190: mensagem da PR ilegível bloqueia merge e libera lock (${response.stdout || response.stderr})`, () => {
      const runner = new FakeTrainRunner().withGate2Green().withLockOk();
      runner.on("gh", (a) => a.includes("title,body,commits"), () => response);
      const result = mergeSoloPr(runner, 100, { sessionId: "s", kind: "develop" });
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", /mensagem.*PR/i);
      assert.ok(!runner.calls.some((c) => c.args[1] === "merge"));
      assert.ok(runner.calls.some((c) => c.args.includes("merge-lock-release")));
    });
  }

  it("revalidação de Gate 2 falhando: NÃO tenta lock nem merge", () => {
    const runner = new FakeTrainRunner();
    runner.on("gh", () => true, () => fail("erro"));
    const result = mergeSoloPr(runner, 100, { sessionId: "s", kind: "develop" });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /revalidação de Gate 2/);
  });
});

describe("runMergeTrain — máquina de estados de ponta a ponta", () => {
  function fullRunner(): FakeTrainRunner {
    const runner = new FakeTrainRunner();
    runner
      .on("git", (a, cwd) => a[0] === "fetch" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "worktree" && a[1] === "add" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "worktree" && a[1] === "remove" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "fetch" && cwd !== MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "merge" && !a.includes("--abort") && cwd !== MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "merge" && a.includes("--abort") && cwd !== MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "push" && !a.includes("--delete") && cwd !== MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "push" && a.includes("--delete") && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "branch" && a.includes("-D") && cwd === MAIN_CWD, () => ok())
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok())
      .withLockOk()
      .withGate2Green()
      .on("gh", (a) => a[0] === "pr" && (a[1] === "comment" || a[1] === "close"), () => ok());
    return runner;
  }

  const prInfos3: TrainPrInfo[] = [
    makePrInfo({ pr: 100, headRefName: "develop/fix-100", issueNumbers: [10] }),
    makePrInfo({ pr: 101, headRefName: "develop/fix-101", issueNumbers: [11] }),
    makePrInfo({ pr: 102, headRefName: "develop/fix-102", issueNumbers: [12] }),
  ];

  for (const failure of ["spawnSync git ETIMEDOUT", "fatal: disco indisponível"]) {
    it(`#16486: repete o lote após infraestrutura: ${failure}`, async () => {
      const runner = fullRunner();
      let adds = 0;
      runner.on("git", a => a[0] === "worktree" && a[1] === "add",
        () => ++adds === 1 ? fail(failure) : ok());
      runner.on("gh", a => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/vjpixel/diaria-studio/pull/999"));
      runner.on("gh", a => a[0] === "pr" && a[1] === "merge", () => ok());
      const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
      assert.equal(adds, 2);
      assert.deepEqual(outcomes.map(o => [o.status, o.batch.prs]), [["merged", [100, 101, 102]]]);
      assert.equal(runner.calls.filter(c => c.cmd === "gh" && c.args[1] === "create").length, 1);
    });
  }

  it("#16486: infraestrutura persistente termina bounded sem bissectar", async () => {
    const runner = fullRunner().on("git", a => a[0] === "worktree" && a[1] === "add", () => fail("ETIMEDOUT"));
    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.equal(runner.calls.filter(c => c.args[0] === "worktree" && c.args[1] === "add").length, 3);
    assert.deepEqual(outcomes.map(o => o.status), ["indeterminate"]);
    assert.ok(!runner.calls.some(c => c.cmd === "gh" && c.args[1] === "merge"));
  });

  it("#16778: branch apagada de uma PR — só ela falha, sem repetir; as outras seguem em lote", async () => {
    const runner = fullRunner();
    runner.on("git", (a, cwd) => a[0] === "fetch" && a[2] === "develop/fix-101" && cwd !== MAIN_CWD,
      () => fail("fatal: couldn't find remote ref develop/fix-101"));
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/999"));
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok());
    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.deepEqual(outcomes.map((o) => [o.status, o.batch.prs]), [["solo-failed", [101]], ["merged", [100, 102]]]);
    assert.equal(runner.calls.filter((c) => c.cmd === "git" && c.args[0] === "fetch" && c.args[2] === "develop/fix-101").length, 1);
    assert.equal(trainHasRealFailure(outcomes), true);
  });

  it("#16778: outro erro persistente de uma PR — 3 tentativas e o lote é dividido, as outras seguem", async () => {
    const runner = fullRunner();
    runner.on("git", (a, cwd) => a[0] === "fetch" && a[2] === "develop/fix-101" && cwd !== MAIN_CWD,
      () => fail("fatal: unable to access: HTTP 500"));
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/999"));
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok());
    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.deepEqual(outcomes.map((o) => [o.status, o.batch.prs]), [
      ["abandoned", [100, 101, 102]],
      ["merged", [100, 102]],
      ["solo-merged", [101]], // o merge solo não depende do fetch local
    ]);
  });

  it("caminho feliz: lote de 3, CI verde de primeira, 1 único merge, worktree limpo no checkout principal", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/9001\n")).on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok());

    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].status, "merged");
    assert.ok(runner.calls.some((c) => c.cmd === "git" && c.args[0] === "worktree" && c.args[1] === "remove"), "worktree deve ser removido após merge");
  });

  it("CI vermelho CONFIRMADO (2 execuções, #7064) no lote de 3 → bissecta em {2,1} → o de 2 passa, o de 1 vai solo", async () => {
    const runner = fullRunner();
    let createCalls = 0;
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => {
      createCalls++;
      return ok(`https://github.com/x/y/pull/900${createCalls}\n`);
    });
    let viewCalls = 0;
    // Sobrescreve especificamente o PR-trem (número != PR original) pra simular vermelho nas 2 execuções
    // (1ª + reconfirmação, #7064) — as revalidações de Gate 2 dos PRs 100/101/102 e o trem-filho da
    // bissecção (outro número de PR) continuam caindo no handler genérico de fullRunner() (verde).
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === "9001" && a.includes("statusCheckRollup"), () => {
      viewCalls++;
      return ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: "FAILURE", status: "COMPLETED" }] }));
    });
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok());

    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });
    assert.ok(viewCalls >= 2, "reconfirmação (#7064) deve consultar o PR-trem 9001 pelo menos 2x antes de bissectar");
    const statuses = outcomes.map((o) => o.status);
    assert.ok(statuses.includes("abandoned"), "lote original vermelho deve aparecer como abandoned");
    assert.ok(statuses.includes("merged") || statuses.includes("solo-merged"), "algum sub-lote deve fechar com sucesso");
  });

  it("regressão #7064: 1ª execução fail + reconfirmação pass → 'indeterminate', NUNCA bissecta e NUNCA mergeia", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/9001\n"));
    let viewCalls = 0;
    // Simula exatamente a corrida do #7060 medida ao vivo: 1ª execução do CI
    // do lote reprova, a reconfirmação (2ª execução, mesmo PR-trem/sha)
    // aprova — discordância é a assinatura da corrida, nunca reprovação.
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === "9001" && a.includes("statusCheckRollup"), () => {
      viewCalls++;
      const conclusion = viewCalls === 1 ? "FAILURE" : "SUCCESS";
      return ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion, status: "COMPLETED" }] }));
    });
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok());

    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });

    assert.equal(viewCalls, 2, "deve consultar o PR-trem exatamente 2x (1ª execução + reconfirmação) — nunca uma 3ª");
    assert.equal(outcomes.length, 1, "lote não deve ser bissectado — discordância vira 1 outcome terminal, não 2 sub-lotes na fila");
    assert.equal(outcomes[0].status, "indeterminate");
    assert.match(outcomes[0].detail, /discord[âa]ncia/i);
    assert.ok(!outcomes.some((o) => o.status === "abandoned"), "discordância nunca deve aparecer como abandoned/bissecção");
    assert.ok(!outcomes.some((o) => o.status === "merged" || o.status === "solo-merged"), "discordância nunca deve mergear — 'nunca aprovação' tanto quanto 'nunca reprovação'");
    assert.ok(!runner.calls.some((c) => c.cmd === "gh" && c.args[0] === "pr" && c.args[1] === "merge"), "gh pr merge nunca deve ser chamado num lote indeterminado");
    assert.ok(runner.calls.some((c) => c.cmd === "gh" && c.args[0] === "pr" && c.args[1] === "close" && c.args[2] === "9001"), "PR-trem descartável deve ser fechado mesmo em estado indeterminado");
  });

  it("conflito de integração bissecta em vez de abortar tudo — checkout principal nunca é envenenado (worktree isolado)", async () => {
    const runner = new FakeTrainRunner();
    let mergeAttempt = 0;
    runner
      .on("git", (a, cwd) => a[0] === "fetch" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "worktree" && a[1] === "add" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "worktree" && a[1] === "remove" && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "fetch" && cwd !== MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "merge" && a.includes("--abort") && cwd !== MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "merge" && !a.includes("--abort") && cwd !== MAIN_CWD, () => {
        mergeAttempt++;
        return mergeAttempt === 2 ? fail("CONFLICT") : ok();
      })
      .on("git", (a, cwd) => a[0] === "push" && a.includes("--delete") && cwd === MAIN_CWD, () => ok())
      .on("git", (a, cwd) => a[0] === "branch" && a.includes("-D") && cwd === MAIN_CWD, () => ok())
      .withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok())
      .withLockOk()
      .withGate2Green()
      .on("gh", (a) => a[0] === "pr" && (a[1] === "comment" || a[1] === "close"), () => ok())
      .on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok());

    const outcomes = await runMergeTrain(runner, { prs: [100, 101] }, prInfos3.slice(0, 2), { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    const statuses = outcomes.map((o) => o.status);
    assert.ok(statuses.includes("abandoned"), "conflito de integração deve virar abandoned + bissecção");
    // Depois da bissecção {100},{101}, ambos são piso (tamanho 1) → merge solo.
    assert.ok(statuses.filter((s) => s === "solo-merged").length === 2);
    assert.ok(!runner.calls.some((c) => c.cmd === "git" && c.cwd === MAIN_CWD && c.args[0] === "merge"), "checkout principal nunca deve receber um git merge de conteúdo");
  });

  it("lote de 1 desde o início vai direto pro merge solo — nunca monta integração/PR-trem/worktree", async () => {
    const runner = new FakeTrainRunner().withGate2Green().withLockOk();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok()).withLocalOnMaster().on("git", (a) => a[0] === "pull", () => ok());

    const outcomes = await runMergeTrain(runner, { prs: [100] }, [prInfos3[0]], { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].status, "solo-merged");
    assert.ok(!runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "create"), "lote de 1 não deve abrir PR-trem nenhum");
    assert.ok(!runner.calls.some((c) => c.cmd === "git" && c.args[0] === "worktree"), "lote de 1 não deve montar worktree nenhum");
  });

  it("lock negado após CI verde: retenta (bounded) e resolve — não bissecta um lote que já provou passar", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/9001\n"));
    let acquireAttempts = 0;
    runner.on("npx", (a) => a.includes("merge-lock-acquire"), () => {
      acquireAttempts++;
      return acquireAttempts < 2 ? fail("denied (held by another session)") : ok();
    });
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok());

    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].status, "merged");
    assert.ok(acquireAttempts >= 2, "deve ter retentado o lock pelo menos uma vez");
  });

  it("lock negado esgotando os retries: status terminal 'lock-blocked' (falha real, não bissecta)", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/9001\n"));
    runner.on("npx", (a) => a.includes("merge-lock-acquire"), () => fail("denied (held by another session)"));

    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].status, "lock-blocked");
    assert.ok(!outcomes.some((o) => o.status === "abandoned"), "lock negado não deve bissectar — o lote já provou passar junto no CI");
  });

  // #12734: cenário real da rodada 261110d (lote #12679, #12682, #12683): a
  // revalidação do Gate 2 barrou o PR #12683 por 1 thread aberta e o trem
  // rotulou o lote como `[lock-blocked]`, mandando quem lia o status
  // investigar sessão concorrente. Agora: status próprio, com o PR e os IDs.
  function threadsJson(ids: string[]): string {
    const nodes = ids.map((id) => ({ id, isResolved: false, viewerCanResolve: true }));
    return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } } });
  }
  const isThreadsQueryFor = (pr: number) => (a: string[]) => a[0] === "api" && a[1] === "graphql" && a.includes(`pr=${pr}`);

  it("regressão #12734: lote barrado por thread aberta na revalidação do Gate 2 vira 'threads-bloqueantes' com os IDs, nunca 'lock-blocked'", async () => {
    const runner = fullRunner();
    let createCalls = 0;
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => {
      createCalls++;
      return ok(`https://github.com/x/y/pull/900${createCalls}\n`);
    });
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", (a) => {
      if (a[2] === "9001") throw new Error("não deveria mergear o lote que contém a PR com thread bloqueante");
      return ok();
    });
    runner.on("gh", isThreadsQueryFor(102), () => ok(threadsJson(["PRRT_kwDOabc123"])));

    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    const barrados = outcomes.filter((o) => o.status === "threads-bloqueantes");
    assert.equal(barrados.length, 1);
    const [o] = barrados;
    assert.deepEqual([...o.batch.prs], [102], "o outcome é da PR barrada sozinha (#12784)");
    assert.equal(o.status, "threads-bloqueantes");
    assert.notEqual(o.status, "lock-blocked");
    assert.deepEqual(o.blockingThreads, { pr: 102, threads: ["PRRT_kwDOabc123"] });
    assert.match(o.detail, /PR #102/);
    assert.match(o.detail, /PRRT_kwDOabc123/);
    assert.equal(o.detail.split("PRRT_kwDOabc123").length - 1, 1, "cada ID de thread aparece uma vez só no detalhe (review da PR #12740)");
    assert.doesNotMatch(o.detail, /^merge falhou \(não-lock\)/, "o rótulo não pode mais abrir com a frase genérica de lock");
    assert.equal(trainHasRealFailure(outcomes), true, "thread bloqueante é trabalho pendente: exit != 0, como antes");
    assert.ok(!outcomes.some((o) => o.status === "lock-blocked"));
    assert.ok(runner.calls.some((c) => c.cmd === "gh" && c.args[0] === "pr" && c.args[1] === "close" && c.args[2] === "9001"), "PR-trem descartável é fechado");
  });

  // #12784: achado 1 do self-review da PR #12740 — com `threads-bloqueantes`
  // o lote inteiro terminava ali e as PRs sem thread não voltavam à fila, ao
  // contrário da PR retida para o editor. Agora a PR com thread sai sozinha e
  // o resto é refeito e mergeado.
  it("regressão #12784: PR com thread bloqueante sai do lote e as demais são refeitas e mergeadas", async () => {
    const runner = fullRunner();
    let createCalls = 0;
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => {
      createCalls++;
      return ok(`https://github.com/x/y/pull/900${createCalls}\n`);
    });
    const merged: string[] = [];
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", (a) => {
      merged.push(a[2]);
      return ok();
    });
    runner.on("gh", isThreadsQueryFor(101), () => ok(threadsJson(["PRRT_x1"])));

    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    const statuses = outcomes.map((o) => o.status);
    assert.deepEqual(statuses, ["abandoned", "threads-bloqueantes", "merged"]);
    const barrado = outcomes[1];
    assert.deepEqual([...barrado.batch.prs], [101]);
    assert.deepEqual(barrado.blockingThreads, { pr: 101, threads: ["PRRT_x1"] });
    const mergedOutcome = outcomes[2];
    assert.deepEqual([...mergedOutcome.batch.prs], [100, 102], "as PRs sem thread voltam à fila e mergeiam");
    assert.deepEqual(merged, ["9002"], "só o 2º PR-trem (sem a PR barrada) é mergeado");
    assert.ok(!merged.includes("101"), "a PR com thread nunca é mergeada");
    assert.equal(trainHasRealFailure(outcomes), true, "a thread aberta continua sendo trabalho pendente");
  });

  it("#12784: lote de 2 com thread numa PR: a outra cai no merge solo", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/9001\n"));
    const merged: string[] = [];
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", (a) => {
      merged.push(a[2]);
      return ok();
    });
    runner.on("gh", isThreadsQueryFor(100), () => ok(threadsJson(["T-1"])));

    const outcomes = await runMergeTrain(runner, { prs: [100, 101] }, prInfos3.slice(0, 2), { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.deepEqual(outcomes.map((o) => o.status), ["abandoned", "threads-bloqueantes", "solo-merged"]);
    assert.deepEqual([...outcomes[2].batch.prs], [101]);
    assert.deepEqual(merged, ["101"]);
  });

  it("#12784: 'threads-ilegiveis' num lote segue terminal pro lote inteiro (erro de leitura não é estado de um PR)", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/9001\n"));
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => {
      throw new Error("não deveria mergear");
    });
    runner.on("gh", isThreadsQueryFor(100), () => fail("HTTP 502"));
    const outcomes = await runMergeTrain(runner, { prs: [100, 101] }, prInfos3.slice(0, 2), { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.deepEqual(outcomes.map((o) => o.status), ["threads-ilegiveis"]);
  });

  it("#12734: PR solo barrado por thread aberta também vira 'threads-bloqueantes' (não 'solo-failed')", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => {
      throw new Error("não deveria mergear PR com thread bloqueante");
    });
    runner.on("gh", isThreadsQueryFor(100), () => ok(threadsJson(["T-A", "T-B"])));

    const outcomes = await runMergeTrain(runner, { prs: [100] }, [prInfos3[0]], { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].status, "threads-bloqueantes");
    assert.deepEqual(outcomes[0].blockingThreads, { pr: 100, threads: ["T-A", "T-B"] });
    assert.match(outcomes[0].detail, /T-A, T-B/);
    assert.equal(outcomes[0].detail.split("T-A").length - 1, 1, "IDs não se repetem no detalhe");
    assert.equal(trainHasRealFailure(outcomes), true);
  });

  it("#12734: condição 2 por ERRO de query (sem lista confiável de threads) vira 'threads-ilegiveis', nunca 'threads-bloqueantes' nem 'lock-blocked'", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/9001\n"));
    runner.on("gh", isThreadsQueryFor(101), () => fail("HTTP 502"));

    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].status, "threads-ilegiveis");
    assert.equal(trainHasRealFailure(outcomes), true);
    assert.equal(outcomes[0].blockingThreads, undefined);
    assert.match(outcomes[0].detail, /PR #101/);
    assert.match(outcomes[0].detail, /condição 2/);
    assert.doesNotMatch(outcomes[0].detail, /não-lock/);
  });

  it("#12734: PR solo com erro de leitura das threads vira 'threads-ilegiveis' (não 'solo-failed')", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => {
      throw new Error("não deveria mergear PR com threads ilegíveis");
    });
    runner.on("gh", isThreadsQueryFor(100), () => fail("HTTP 502"));

    const outcomes = await runMergeTrain(runner, { prs: [100] }, [prInfos3[0]], { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].status, "threads-ilegiveis");
    assert.equal(trainHasRealFailure(outcomes), true);
  });

  // #14814: rodada 261204 — `run-merge-train.ts --prs 14799` saiu
  // `[lock-blocked] ... merge falhou (não-lock): revalidação de Gate 2 falhou
  // pro PR #14799: condição 1 (CI) não está pass — veredito atual: pending`.
  // Não havia lock: o CI do PR original ainda rodava.
  const ciPendingJson = () => ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: null, status: "IN_PROGRESS" }] }));
  const isRollupFor = (pr: number) => (a: string[]) => a[0] === "pr" && a[1] === "view" && a[2] === String(pr) && a.includes("statusCheckRollup");

  it("#14814: CI de um PR original ainda PENDENTE na revalidação do Gate 2 (lote) vira 'gate2-pendente', nunca 'lock-blocked'", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/9001\n"));
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => {
      throw new Error("não deveria mergear com CI pendente");
    });
    runner.on("gh", isRollupFor(101), ciPendingJson);

    const outcomes = await runMergeTrain(runner, { prs: [100, 101] }, prInfos3.slice(0, 2), { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.deepEqual(outcomes.map((o) => o.status), ["gate2-pendente"]);
    assert.match(outcomes[0].detail, /PR #101/);
    assert.match(outcomes[0].detail, /reexecutar o trem quando o CI fechar/);
    assert.doesNotMatch(outcomes[0].detail, /não-lock/);
    assert.equal(outcomes[0].ciRuns, 1, "o CI do PR-trem rodou e conta");
    assert.equal(trainHasRealFailure(outcomes), true, "trabalho pendente: exit != 0, como antes");
  });

  it("#14814: PR solo com CI pendente na revalidação vira 'gate2-pendente' (não 'solo-failed')", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => {
      throw new Error("não deveria mergear com CI pendente");
    });
    runner.on("gh", isRollupFor(100), ciPendingJson);

    const outcomes = await runMergeTrain(runner, { prs: [100] }, [prInfos3[0]], { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.deepEqual(outcomes.map((o) => o.status), ["gate2-pendente"]);
    assert.equal(outcomes[0].ciRuns, 0);
    assert.equal(trainHasRealFailure(outcomes), true);
  });

  it("#17376: commit novo e verde durante a CI do trem termina 'head-divergente', sem bissectar nem repetir", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/9001\n"));
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === "101" && a.includes("headRefOid"), () => ok(JSON.stringify({ headRefOid: "c".repeat(40) })));
    const outcomes = await runMergeTrain(runner, { prs: [100, 101] }, prInfos3.slice(0, 2), { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.deepEqual(outcomes.map((o) => [o.status, o.batch.prs]), [["head-divergente", [100, 101]]]);
    assert.match(outcomes[0].detail, /PR #101 mudou de commit/);
    assert.equal(trainHasRealFailure(outcomes), true);
    assert.equal(runner.calls.filter((c) => c.cmd === "gh" && c.args[1] === "create").length, 1);
    assert.ok(!runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "merge"));
    assert.deepEqual(runner.calls.filter((c) => c.cmd === "gh" && c.args[1] === "close").map((c) => c.args[2]), ["9001"], "só o PR-trem é fechado");
    assert.ok(runner.calls.some((c) => c.args.includes("merge-lock-release")));
  });

  describe("#17345 — label refaz os checks de uma PR do lote no mesmo commit", () => {
    const check = (status: string, conclusion: string | null, minute: string, name = "test") => ({
      __typename: "CheckRun",
      name,
      status,
      conclusion,
      startedAt: `2026-12-28T${minute}:00Z`,
    });
    const green = check("COMPLETED", "SUCCESS", "00:40");
    const rerunning = [green, check("IN_PROGRESS", null, "01:29")];
    const rerunGreen = [green, check("COMPLETED", "SUCCESS", "01:29")];
    const rerunRed = [green, check("COMPLETED", "FAILURE", "01:29")];
    const WAIT_JSON = "statusCheckRollup,headRefOid,mergeable";

    /** PR `pr` com checks em rerun; `reads` roteiriza cada leitura da espera
     * (a última se repete). A revalidação vê o mesmo rollup da última leitura. */
    function rerunRunner(pr: number, reads: { rollup: unknown[]; head?: string; mergeable?: string }[]) {
      const runner = fullRunner();
      runner.advanceMs = 30_000;
      let current: unknown[] = rerunning;
      let i = 0;
      const state = { waitReads: 0, rollupAtMerge: undefined as unknown[] | undefined };
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/9001\n"));
      runner.on("gh", isRollupFor(pr), () => ok(JSON.stringify({ statusCheckRollup: current })));
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === String(pr) && a.includes(WAIT_JSON), () => {
        const read = reads[Math.min(i++, reads.length - 1)];
        state.waitReads++;
        current = read.rollup;
        return ok(JSON.stringify({ statusCheckRollup: read.rollup, headRefOid: read.head ?? headShaOf(pr), mergeable: read.mergeable ?? "MERGEABLE" }));
      });
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => {
        state.rollupAtMerge = current;
        return ok();
      });
      return { runner, state };
    }
    const run = (runner: FakeTrainRunner, prs: number[]) =>
      runMergeTrain(runner, { prs }, prInfos3.slice(0, prs.length), {
        sessionId: "s",
        kind: "develop",
        mainCwd: MAIN_CWD,
        ciTimeoutMs: 120_000,
        ciPollIntervalMs: 30_000,
      });
    const merged = (runner: FakeTrainRunner) => runner.calls.some((c) => c.cmd === "gh" && c.args[0] === "pr" && c.args[1] === "merge");

    it("sem commit novo: espera fechar verde e mergeia o lote, nunca com check pendente", async () => {
      const { runner, state } = rerunRunner(101, [{ rollup: rerunning }, { rollup: rerunGreen }]);
      const outcomes = await run(runner, [100, 101]);
      assert.deepEqual(outcomes.map((o) => o.status), ["merged"]);
      assert.equal(state.waitReads, 2);
      assert.deepEqual(state.rollupAtMerge, rerunGreen);
    });

    it("PR solo também espera o rerun", async () => {
      const { runner, state } = rerunRunner(100, [{ rollup: rerunning }, { rollup: rerunGreen }]);
      const outcomes = await run(runner, [100]);
      assert.deepEqual(outcomes.map((o) => o.status), ["solo-merged"]);
      assert.deepEqual(state.rollupAtMerge, rerunGreen);
    });

    it("rerun que reprova derruba o lote", async () => {
      const { runner } = rerunRunner(101, [{ rollup: rerunRed }]);
      const outcomes = await run(runner, [100, 101]);
      assert.deepEqual(outcomes.map((o) => o.status), ["lock-blocked"]);
      assert.match(outcomes[0].detail, /rodada nova reprovou/);
      assert.equal(merged(runner), false);
    });

    it("prazo estourado derruba o lote", async () => {
      const { runner, state } = rerunRunner(101, [{ rollup: rerunning }]);
      const outcomes = await run(runner, [100, 101]);
      assert.deepEqual(outcomes.map((o) => o.status), ["gate2-pendente"]);
      assert.match(outcomes[0].detail, /prazo estourado/);
      assert.equal(state.waitReads, 4, "120s de prazo / 30s de intervalo");
      assert.equal(merged(runner), false);
    });

    it("commit novo na PR derruba na 1ª leitura, mesmo com o CI dele verde", async () => {
      const { runner, state } = rerunRunner(101, [{ rollup: rerunGreen, head: "c".repeat(40) }]);
      const outcomes = await run(runner, [100, 101]);
      assert.deepEqual(outcomes.map((o) => o.status), ["lock-blocked"]);
      assert.match(outcomes[0].detail, /commit novo/);
      assert.equal(state.waitReads, 1);
      assert.equal(merged(runner), false);
    });

    it("commit novo em OUTRA PR do lote durante a espera derruba o lote", async () => {
      const { runner } = rerunRunner(101, [{ rollup: rerunGreen }]);
      let headReads = 0;
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === "100" && a.includes("headRefOid"), () => {
        headReads++;
        return ok(JSON.stringify({ headRefOid: "c".repeat(40) }));
      });
      const outcomes = await run(runner, [100, 101]);
      assert.equal(headReads, 1);
      assert.match(outcomes[0].detail, /PR #100 mudou de commit/);
      assert.equal(merged(runner), false);
    });

    it("conflito durante a espera derruba na hora", async () => {
      const { runner, state } = rerunRunner(101, [{ rollup: rerunning, mergeable: "CONFLICTING" }]);
      const outcomes = await run(runner, [100, 101]);
      assert.match(outcomes[0].detail, /conflito/);
      assert.equal(state.waitReads, 1);
      assert.equal(merged(runner), false);
    });

    it("retenção aplicada durante a espera tira a PR na hora", async () => {
      const { runner, state } = rerunRunner(101, [{ rollup: rerunning }]);
      runner.on("gh", isRetidoView(101), () => ok(retidoJson()));
      const outcomes = await run(runner, [100, 101]);
      assert.ok(outcomes.some((o) => o.status === "retido" && o.batch.prs[0] === 101));
      assert.equal(state.waitReads, 1);
    });

    it("check pendente que nunca tinha passado neste commit não é esperado", async () => {
      const { runner, state } = rerunRunner(101, [{ rollup: rerunning }]);
      runner.on("gh", isRollupFor(101), () =>
        ok(JSON.stringify({ statusCheckRollup: [green, check("IN_PROGRESS", null, "01:29", "Check novo")] })),
      );
      const outcomes = await run(runner, [100, 101]);
      assert.deepEqual(outcomes.map((o) => o.status), ["gate2-pendente"]);
      assert.equal(state.waitReads, 0);
      assert.equal(merged(runner), false);
    });
  });

  it("#14814: CI VERMELHO (não pendente) do PR original na revalidação segue no rótulo genérico, sem 'gate2-pendente'", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => ok("https://github.com/x/y/pull/9001\n"));
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => {
      throw new Error("não deveria mergear com CI vermelho");
    });
    runner.on("gh", isRollupFor(101), () =>
      ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: "FAILURE", status: "COMPLETED" }] })),
    );

    const outcomes = await runMergeTrain(runner, { prs: [100, 101] }, prInfos3.slice(0, 2), { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.deepEqual(outcomes.map((o) => o.status), ["lock-blocked"]);
    assert.match(outcomes[0].detail, /veredito atual: fail/);
  });

  // #10294: label `retido-para-editor` aplicada por outra trilha DEPOIS da
  // descoberta — a revalidação no instante do merge tira só esse PR e o
  // resto do lote segue (nunca `lock-blocked` pro lote inteiro, nunca merge
  // do retido).
  it("PR retido no instante do merge: sai do lote (status 'retido'), o resto é refeito e mergeado (#10294)", async () => {
    const runner = fullRunner();
    let createCalls = 0;
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => {
      createCalls++;
      return ok(`https://github.com/x/y/pull/900${createCalls}\n`);
    });
    const merged: string[] = [];
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", (a) => {
      merged.push(a[2]);
      return ok();
    });
    runner.on("gh", isRetidoView(101), () => ok(retidoJson()));

    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    const retidos = outcomes.filter((o) => o.status === "retido");
    assert.equal(retidos.length, 1);
    assert.deepEqual([...retidos[0].batch.prs], [101]);
    const mergedOutcome = outcomes.find((o) => o.status === "merged");
    assert.ok(mergedOutcome, "o resto do lote deve mergear");
    assert.deepEqual([...mergedOutcome.batch.prs], [100, 102]);
    assert.ok(!outcomes.some((o) => o.status === "lock-blocked"), "retido nunca prende o lote como lock-blocked");
    assert.ok(!merged.includes("101"), "o PR retido nunca é mergeado");
    // O 1º PR-trem (que continha o retido) foi fechado sem mergear.
    assert.deepEqual(merged, ["9002"]);
  });

  it("lote de 1 retido: status terminal 'retido', sem gh pr merge (#10294)", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => {
      throw new Error("não deveria mergear PR retido");
    });
    runner.on("gh", isRetidoView(100), () => ok(retidoJson()));
    const outcomes = await runMergeTrain(runner, { prs: [100] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].status, "retido");
  });

  // #10299: sinal ilegível no instante do merge (gh falhou) não é retenção
  // deliberada — antes virava `retido` e o trem saía com exit 0.
  it("lote de 1 com sinal retido ilegível no merge: status 'retido-ilegivel', conta como falha real (#10299)", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => {
      throw new Error("não deveria mergear com sinal ilegível");
    });
    runner.on("gh", isRetidoView(100), () => fail("timeout de rede"));
    const outcomes = await runMergeTrain(runner, { prs: [100] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].status, "retido-ilegivel");
    assert.equal(trainHasRealFailure(outcomes), true);
  });

  it("lote >=2 com sinal ilegível num PR: ele sai como 'retido-ilegivel' (falha), o resto mergeia (#10299)", async () => {
    const runner = fullRunner();
    let createCalls = 0;
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => {
      createCalls++;
      return ok(`https://github.com/x/y/pull/900${createCalls}\n`);
    });
    const merged: string[] = [];
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", (a) => {
      merged.push(a[2]);
      return ok();
    });
    runner.on("gh", isRetidoView(101), () => ok("não-json"));
    const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    const ilegiveis = outcomes.filter((o) => o.status === "retido-ilegivel");
    assert.equal(ilegiveis.length, 1);
    assert.deepEqual([...ilegiveis[0].batch.prs], [101]);
    assert.ok(!outcomes.some((o) => o.status === "retido"), "ilegível nunca é reportado como retenção deliberada");
    assert.deepEqual(merged, ["9002"]);
    assert.equal(trainHasRealFailure(outcomes), true);
  });

  it("retido de fato não conta como falha; o ilegível da descoberta conta (#10299)", async () => {
    const runner = fullRunner();
    runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => {
      throw new Error("não deveria mergear PR retido");
    });
    runner.on("gh", isRetidoView(100), () => ok(retidoJson()));
    const outcomes = await runMergeTrain(runner, { prs: [100] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
    assert.equal(trainHasRealFailure(outcomes), false);
    assert.equal(trainHasRealFailure(outcomes, true), true);
  });

  // #10997 (regressão #633): rodada 261023, trem 5 — lote vermelho, piso da
  // bissecção mergeou o PR solo com o CI verde dele (base ANTIGA) e master
  // ficou vermelha. PR que esteve num lote vermelho só mergeia com CI verde
  // sobre a base ATUAL (PR-trem de 1 sobre origin/master fresco).
  describe("#10997 — piso da bissecção depois de lote vermelho exige CI sobre a base atual", () => {
    const red = () => ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: "FAILURE", status: "COMPLETED" }] }));

    /** PR-trem 9001 = [100,101,102], 9002 = [100,101], 9003 = [102]. */
    function scenario(trainCi: Record<string, "pass" | "fail">) {
      const runner = fullRunner();
      let createCalls = 0;
      const created: { num: string; head: string }[] = [];
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", (a) => {
        createCalls++;
        const num = `900${createCalls}`;
        created.push({ num, head: a[a.indexOf("--head") + 1] });
        return ok(`https://github.com/x/y/pull/${num}\n`);
      });
      for (const [num, verdict] of Object.entries(trainCi)) {
        runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === num && a.includes("statusCheckRollup"), () => (verdict === "fail" ? red() : ok(ciPassJson())));
      }
      const merged: string[] = [];
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", (a) => {
        merged.push(a[2]);
        return ok();
      });
      return { runner, created, merged };
    }

    it("PR do lote vermelho cujo CI sobre a base atual reprova: 'solo-failed', NUNCA mergeado com o CI velho", async () => {
      const { runner, created, merged } = scenario({ "9001": "fail", "9003": "fail" });
      const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });

      assert.ok(!merged.includes("102"), "o PR 102 nunca pode ir pro merge solo direto (CI verde dele é da base antiga)");
      assert.deepEqual(merged, ["9002"], "só o sub-lote verde sobre a base atual mergeia");
      assert.equal(created.length, 3, "o PR solo ganha um PR-trem próprio (integração sobre origin/master fresco)");
      assert.match(created[2].head, /102$/, "o 3º PR-trem é o do PR 102 sozinho");
      const solo = outcomes.find((o) => o.batch.prs.length === 1 && o.batch.prs[0] === 102);
      assert.equal(solo?.status, "solo-failed");
      assert.match(solo?.detail ?? "", /base atual/);
      assert.equal(trainHasRealFailure(outcomes), true, "PR não mergeado por CI vermelho na base atual é falha real (exit != 0)");
      assert.ok(runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "close" && c.args[2] === "9003"), "PR-trem do solo é fechado");
      assert.ok(!runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "close" && c.args[2] === "102"), "o PR original 102 fica aberto pro coordenador");
    });

    it("PR do lote vermelho cujo CI sobre a base atual passa: 'solo-merged' via PR-trem de 1, PR original fechado", async () => {
      const { runner, merged } = scenario({ "9001": "fail" });
      const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });

      assert.deepEqual(merged, ["9002", "9003"], "o 102 entra em master pelo PR-trem 9003, que passou no CI sobre a base atual");
      const solo = outcomes.find((o) => o.batch.prs.length === 1 && o.batch.prs[0] === 102);
      assert.equal(solo?.status, "solo-merged");
      assert.match(solo?.detail ?? "", /revalidado sobre a base atual/);
      assert.equal(trainHasRealFailure(outcomes), false);
      const squash = runner.calls.find((c) => c.cmd === "gh" && c.args[1] === "merge" && c.args[2] === "9003");
      assert.match(squash?.args[squash.args.indexOf("--body") + 1] ?? "", /^Closes #12$/m, "o commit squash fecha a issue do PR 102");
      assert.ok(runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "close" && c.args[2] === "102"), "PR original fechado com apontamento pro trem");
    });

    it("#13509: a métrica de CI conta o PR-trem de 1 do piso da bissecção (3 PR-trens com CI = 3 runs, não 2)", async () => {
      const { runner, created } = scenario({ "9001": "fail" });
      const outcomes = await runMergeTrain(runner, { prs: [100, 101, 102] }, prInfos3, { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });
      const s = summarizeTrainCiRuns(outcomes, prInfos3);

      assert.equal(created.length, 3, "9001 (lote de 3, vermelho), 9002 (lote de 2), 9003 (PR 102 sozinho)");
      assert.equal(s.ciRunsUsed, created.length, "um run de CI por PR-trem aberto; antes do #13509 saía 2");
      assert.equal(s.soloPrs, 0, "o 102 passou pelo PR-trem de 1, não ficou fora do trem");
    });

    it("#13509: lote que só falhou na INTEGRAÇÃO não conta run de CI (nenhum PR-trem aberto)", async () => {
      const runner = fullRunner();
      runner.on("git", (a, cwd) => a[0] === "merge" && !a.includes("--abort") && cwd !== MAIN_CWD, () => fail("CONFLICT"));
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => ok());
      const outcomes = await runMergeTrain(runner, { prs: [100, 101] }, prInfos3.slice(0, 2), { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
      const s = summarizeTrainCiRuns(outcomes, prInfos3);

      assert.equal(s.ciRunsUsed, 0, "antes do #13509 o lote de 2 abandonado contava 1 run que nunca existiu");
      assert.equal(s.soloPrs, 2);
    });

    it("timeout do CI do lote também conta como lote vermelho pro piso", async () => {
      const runner = fullRunner();
      runner.advanceMs = 10_000;
      let createCalls = 0;
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => {
        createCalls++;
        return ok(`https://github.com/x/y/pull/900${createCalls}\n`);
      });
      const pending = ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: null, status: "IN_PROGRESS" }] }));
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === "9001" && a.includes("statusCheckRollup"), () => pending);
      const merged: string[] = [];
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", (a) => {
        merged.push(a[2]);
        return ok();
      });
      const outcomes = await runMergeTrain(runner, { prs: [100, 101] }, prInfos3.slice(0, 2), {
        sessionId: "s",
        kind: "develop",
        mainCwd: MAIN_CWD,
        ciTimeoutMs: 30_000,
        ciPollIntervalMs: 1,
      });
      assert.ok(!merged.includes("100") && !merged.includes("101"), "nenhum PR do lote em timeout vai pro merge solo direto");
      assert.deepEqual(merged, ["9002", "9003"]);
      assert.deepEqual(outcomes.map((o) => o.status), ["abandoned", "solo-merged", "solo-merged"]);
    });

    it("lote que só falhou na INTEGRAÇÃO (sem CI vermelho) mantém o merge solo de hoje", async () => {
      const runner = fullRunner();
      runner.on("git", (a, cwd) => a[0] === "merge" && !a.includes("--abort") && cwd !== MAIN_CWD, () => fail("CONFLICT"));
      const merged: string[] = [];
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", (a) => {
        merged.push(a[2]);
        return ok();
      });
      const outcomes = await runMergeTrain(runner, { prs: [100, 101] }, prInfos3.slice(0, 2), { sessionId: "s", kind: "develop", mainCwd: MAIN_CWD });
      assert.deepEqual(merged, ["100", "101"]);
      assert.ok(!runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "create"));
      assert.deepEqual(outcomes.map((o) => o.status), ["abandoned", "solo-merged", "solo-merged"]);
    });
  });

  // #13461 (regressão #633): rodada 261117b. A #13458 entrou no master; a
  // #13456, verde sobre a base de ANTES, foi pelo merge solo do trem ("sem
  // trem — merge solo") e as duas juntas deixaram o `tsc` do master vermelho.
  // Merge solo só confia no CI da PR quando o HEAD dela já contém a base atual
  // (relida sob o lock); senão revalida pelo PR-trem de 1 sobre a base nova.
  describe("#13461 — merge solo revalida contra a base atual", () => {
    const A = 13458; // já mergeada: está na base atual
    const B = 13456; // verde sobre a base antiga, quebra só junto com A
    const infoB = makePrInfo({ pr: B, headRefName: "continuo/fix-13447", issueNumbers: [13447] });
    const red = () => ok(JSON.stringify({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: "FAILURE", status: "COMPLETED" }] }));
    const isCompareFor = (pr: string | number) => (a: string[]) => a[0] === "api" && (a[1] ?? "").endsWith(`...${headShaOf(pr)}`);

    /** B está atrás da base (A entrou depois do último push de B). PR-trem 9001 = [B] sobre a base nova. */
    function scenario(trainCi: "pass" | "fail") {
      const runner = fullRunner();
      const created: string[] = [];
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", (a) => {
        created.push(a[a.indexOf("--head") + 1]);
        return ok(`https://github.com/x/y/pull/900${created.length}\n`);
      });
      // #17376: a branch da B não segue `develop/fix-N`; o commit integrado é o HEAD dela.
      runner.on("git", (a) => a[0] === "rev-parse" && a[1] === "FETCH_HEAD", () => ok(`${headShaOf(B)}\n`));
      runner.on("gh", isCompareFor(B), () => ok(compareJson(1)));
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === "9001" && a.includes("statusCheckRollup"), () => (trainCi === "fail" ? red() : ok(ciPassJson())));
      const merged: string[] = [];
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", (a) => {
        merged.push(a[2]);
        return ok();
      });
      return { runner, created, merged };
    }

    it(`B atrás da base (A=#${A} já em master) e a combinação quebra: B NUNCA é mergeada, termina 'solo-failed'`, async () => {
      const { runner, created, merged } = scenario("fail");
      const outcomes = await runMergeTrain(runner, { prs: [B] }, [infoB], { sessionId: "s", kind: "overnight", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });

      assert.deepEqual(merged, [], "nada entra em master: nem a B direto, nem o PR-trem vermelho");
      assert.equal(created.length, 1, "a B ganha um PR-trem próprio sobre a base atual");
      assert.equal(outcomes.at(-1)?.status, "solo-failed");
      assert.match(outcomes.at(-1)?.detail ?? "", /base atual/);
      assert.equal(trainHasRealFailure(outcomes), true);
      assert.ok(runner.warnings.some((w) => /atrás da base atual.*#13461/.test(w)), "o desvio do merge solo fica no log");
      assert.ok(!runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "close" && c.args[2] === String(B)), "a B fica aberta pro coordenador");
    });

    it("B atrás da base e a combinação passa: entra via PR-trem de 1, nunca pelo merge solo com o CI velho", async () => {
      const { runner, merged } = scenario("pass");
      const outcomes = await runMergeTrain(runner, { prs: [B] }, [infoB], { sessionId: "s", kind: "overnight", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });

      assert.deepEqual(merged, ["9001"], "só o PR-trem validado sobre a base atual é mergeado");
      assert.deepEqual(outcomes.map((o) => o.status), ["solo-merged"]);
      assert.match(outcomes[0].detail, /revalidado sobre a base atual \(PR-trem #9001, CI verde\).*#13461/);
      assert.ok(runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "close" && c.args[2] === String(B)), "B fechada com apontamento pro trem");
    });

    it("#13509: o PR-trem de 1 da B atrás da base conta 1 run de CI, verde ou vermelho", async () => {
      for (const verdict of ["pass", "fail"] as const) {
        const { runner, created } = scenario(verdict);
        const outcomes = await runMergeTrain(runner, { prs: [B] }, [infoB], { sessionId: "s", kind: "overnight", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });
        const s = summarizeTrainCiRuns(outcomes, [infoB]);
        assert.equal(created.length, 1, verdict);
        assert.equal(s.ciRunsUsed, 1, `${verdict}: antes do #13509 saía 0 (lote de 1 lido como merge solo)`);
        assert.equal(s.soloPrs, 0, verdict);
      }
    });

    it("B já contém a base atual: merge solo direto, base relida SOB o lock e --match-head-commit com o HEAD validado", async () => {
      const runner = fullRunner();
      const merged: string[][] = [];
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", (a) => {
        merged.push(a);
        return ok();
      });
      const outcomes = await runMergeTrain(runner, { prs: [B] }, [infoB], { sessionId: "s", kind: "overnight", mainCwd: MAIN_CWD });

      assert.deepEqual(outcomes.map((o) => o.status), ["solo-merged"]);
      assert.equal(merged.length, 1);
      assert.equal(merged[0][2], String(B));
      assert.equal(merged[0][merged[0].indexOf("--match-head-commit") + 1], headShaOf(B));
      const lockAt = runner.calls.findIndex((c) => c.args.includes("merge-lock-acquire"));
      const compareAt = runner.calls.findIndex((c) => c.cmd === "gh" && c.args[0] === "api" && /\/compare\/master\.\.\./.test(c.args[1] ?? ""));
      const mergeAt = runner.calls.findIndex((c) => c.cmd === "gh" && c.args[1] === "merge");
      assert.ok(lockAt >= 0 && compareAt > lockAt && mergeAt > compareAt, "a base é relida depois de pegar o lock e antes do merge");
    });

    // #13645 (regressão #633): a B foi mergeada à mão por outra sessão (squash,
    // `--delete-branch`) no meio da rodada. O HEAD dela fica atrás da base (o
    // commit de squash não está nele); antes do fix voltava `staleBase`, ia pro
    // PR-trem de 1 e, com a branch apagada, o fetch da integração falhava:
    // `solo-failed` para um PR que está mergeado.
    for (const when of ["antes do merge solo", "entre a 1ª checagem e o lock"] as const) {
      it(`#13645: B já mergeada fora do trem (${when}) — terminal ok, sem PR-trem, sem merge, lock liberado`, async () => {
        const runner = fullRunner();
        let stateReads = 0;
        runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === String(B) && a.includes("state,mergedAt"), () => {
          stateReads++;
          const merged = when === "antes do merge solo" || stateReads > 1;
          return ok(JSON.stringify(merged ? { state: "MERGED", mergedAt: "2026-11-19T03:00:00Z" } : { state: "OPEN", mergedAt: null }));
        });
        runner.on("gh", isCompareFor(B), () => ok(compareJson(1)));
        runner.on("git", (a, cwd) => a[0] === "fetch" && cwd !== MAIN_CWD, () => fail("fatal: couldn't find remote ref continuo/fix-13447"));
        runner.on("gh", (a) => a[0] === "pr" && (a[1] === "merge" || a[1] === "create"), (a) => {
          throw new Error(`não deveria chamar gh pr ${a[1]} para PR já mergeada`);
        });
        const outcomes = await runMergeTrain(runner, { prs: [B] }, [infoB], { sessionId: "s", kind: "overnight", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });

        assert.deepEqual(outcomes.map((o) => o.status), ["solo-merged"]);
        assert.match(outcomes[0].detail, /já estava mergeada fora do trem.*#13645/);
        assert.equal(trainHasRealFailure(outcomes), false);
        assert.ok(!runner.calls.some((c) => c.cmd === "gh" && c.args[0] === "api" && /\/compare\//.test(c.args[1] ?? "")), "nem chega a comparar com a base");
        assert.ok(!runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "close" && c.args[2] === String(B)), "PR já MERGED não é fechada de novo");
        const acquired = runner.calls.some((c) => c.args.includes("merge-lock-acquire"));
        const released = runner.calls.some((c) => c.args.includes("merge-lock-release"));
        assert.equal(acquired, when !== "antes do merge solo", "antes do merge solo nem pega o lock");
        assert.equal(released, acquired, "lock pego é sempre liberado");
      });
    }

    // #13684 (regressão #633): janela residual da #13645. A B volta `staleBase`
    // do merge solo, vai pro PR-trem de 1 e, ANTES do trem buscar a branch, é
    // mergeada à mão com a branch apagada. Antes do fix o fetch da branch
    // falhava e a B terminava `solo-failed`, já estando em master.
    it("#13684: B volta staleBase e é mergeada fora antes do fetch do PR-trem de 1 — terminal ok, sem integração", async () => {
      const runner = fullRunner();
      let stateReads = 0;
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === String(B) && a.includes("state,mergedAt"), () => {
        stateReads++;
        // leituras 1-2 = mergeSoloPr (antes e sob o lock); da 3ª em diante = já mergeada
        return ok(JSON.stringify(stateReads > 2 ? { state: "MERGED", mergedAt: "2026-11-19T03:00:00Z" } : { state: "OPEN", mergedAt: null }));
      });
      runner.on("gh", isCompareFor(B), () => ok(compareJson(1)));
      runner.on("git", (a, cwd) => a[0] === "fetch" && cwd !== MAIN_CWD, () => fail("fatal: couldn't find remote ref continuo/fix-13447"));
      runner.on("gh", (a) => a[0] === "pr" && (a[1] === "merge" || a[1] === "create"), (a) => {
        throw new Error(`não deveria chamar gh pr ${a[1]} para PR já mergeada`);
      });
      const outcomes = await runMergeTrain(runner, { prs: [B] }, [infoB], { sessionId: "s", kind: "overnight", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });

      assert.deepEqual(outcomes.map((o) => o.status), ["solo-merged"], "antes do fix: ['solo-failed'] (fetch da branch apagada)");
      assert.match(outcomes[0].detail, /já estava mergeada fora do trem/);
      assert.equal(outcomes[0].ciRuns, 0);
      assert.equal(trainHasRealFailure(outcomes), false);
      assert.ok(!runner.calls.some((c) => c.cmd === "git" && c.args[0] === "worktree" && c.args[1] === "add"), "nem monta a integração");
      assert.ok(!runner.calls.some((c) => c.cmd === "git" && c.args[0] === "fetch" && c.cwd !== MAIN_CWD), "nem tenta buscar a branch apagada");
    });

    it("#13684: lote de 2 com uma PR mergeada fora antes do fetch — ela sai terminal ok, a outra segue sozinha", async () => {
      const runner = fullRunner();
      const infos = [makePrInfo({ pr: 100, headRefName: "develop/fix-100", issueNumbers: [10] }), makePrInfo({ pr: 101, headRefName: "develop/fix-101", issueNumbers: [11] })];
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "view" && a[2] === "100" && a.includes("state,mergedAt"), () => ok(JSON.stringify({ state: "MERGED", mergedAt: "2026-11-19T03:00:00Z" })));
      runner.on("git", (a, cwd) => a[0] === "fetch" && cwd !== MAIN_CWD, () => fail("fatal: couldn't find remote ref develop/fix-100"));
      const merged: string[] = [];
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", (a) => {
        merged.push(a[2]);
        return ok();
      });
      const outcomes = await runMergeTrain(runner, { prs: [100, 101] }, infos, { sessionId: "s", kind: "overnight", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });

      assert.deepEqual(outcomes.map((o) => [o.batch.prs.join(","), o.status]), [["100", "solo-merged"], ["101", "solo-merged"]], "antes do fix: lote abandoned por falha de integração");
      assert.match(outcomes[0].detail, /PR #100 já estava mergeada fora do trem/);
      assert.deepEqual(merged, ["101"], "só a 101 é mergeada, pelo merge solo");
      assert.ok(!runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "create"), "sem PR-trem");
      assert.ok(!runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "close" && c.args[2] === "100"), "a 100 já MERGED não é fechada");
      assert.equal(trainHasRealFailure(outcomes), false);
    });

    it("base não verificável (gh api compare falhou): sem merge, lock liberado, 'solo-failed'", async () => {
      const runner = fullRunner();
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => {
        throw new Error("não deveria mergear sem base verificada");
      });
      runner.on("gh", isCompareFor(B), () => fail("HTTP 502"));
      const outcomes = await runMergeTrain(runner, { prs: [B] }, [infoB], { sessionId: "s", kind: "overnight", mainCwd: MAIN_CWD });

      assert.deepEqual(outcomes.map((o) => o.status), ["solo-failed"]);
      assert.match(outcomes[0].detail, /não verificável.*#13461/);
      assert.ok(runner.calls.some((c) => c.args.includes("merge-lock-release")));
    });

    it("HEAD ilegível: sem lock e sem merge", () => {
      const runner = new FakeTrainRunner().withGate2Green().withLockOk();
      runner.on("gh", (a) => a.includes("headRefOid"), () => ok(JSON.stringify({ headRefOid: "curto" })));
      const result = mergeSoloPr(runner, B, { sessionId: "s", kind: "overnight" });
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", /HEAD.*ilegível/);
      assert.ok(!runner.calls.some((c) => c.args.includes("merge-lock-acquire") || c.args[1] === "merge"));
    });

    it("lote: a base anda entre o CI do PR-trem e o merge — integração refeita, só o 2º PR-trem é mergeado", async () => {
      const runner = fullRunner();
      let createCalls = 0;
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => {
        createCalls++;
        return ok(`https://github.com/x/y/pull/900${createCalls}\n`);
      });
      runner.on("gh", isCompareFor(9001), () => ok(compareJson(1)));
      const merged: string[] = [];
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", (a) => {
        merged.push(a[2]);
        return ok();
      });
      const outcomes = await runMergeTrain(runner, { prs: [100, 101] }, prInfos3.slice(0, 2), { sessionId: "s", kind: "overnight", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });

      assert.deepEqual(outcomes.map((o) => o.status), ["abandoned", "merged"]);
      assert.match(outcomes[0].detail, /base andou.*#13461/);
      assert.deepEqual(merged, ["9002"]);
      const squash = runner.calls.find((c) => c.cmd === "gh" && c.args[1] === "merge");
      assert.equal(squash?.args[squash.args.indexOf("--match-head-commit") + 1], headShaOf(9002));
      assert.ok(runner.calls.some((c) => c.cmd === "gh" && c.args[1] === "close" && c.args[2] === "9001"), "o PR-trem da base velha é fechado");
    });

    it("lote: a base anda a cada tentativa — 'lock-blocked' depois do teto, nunca mergeia", async () => {
      const runner = fullRunner();
      let createCalls = 0;
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "create", () => {
        createCalls++;
        return ok(`https://github.com/x/y/pull/900${createCalls}\n`);
      });
      runner.on("gh", (a) => a[0] === "api" && /\/compare\//.test(a[1] ?? ""), () => ok(compareJson(2)));
      runner.on("gh", (a) => a[0] === "pr" && a[1] === "merge", () => {
        throw new Error("não deveria mergear sobre base antiga");
      });
      const outcomes = await runMergeTrain(runner, { prs: [100, 101] }, prInfos3.slice(0, 2), { sessionId: "s", kind: "overnight", mainCwd: MAIN_CWD, ciPollIntervalMs: 1 });

      assert.deepEqual(outcomes.map((o) => o.status), ["abandoned", "abandoned", "lock-blocked"]);
      assert.equal(createCalls, 3);
      assert.equal(trainHasRealFailure(outcomes), true);
    });
  });
});

describe("checkPrRetido / partitionRetidoCandidates (#10294)", () => {
  it("label retido-para-editor → retido true", () => {
    const runner = new FakeTrainRunner().on("gh", isRetidoView(7), () => ok(retidoJson()));
    assert.equal(checkPrRetido(runner, 7).retido, true);
  });

  it("marcador no corpo → retido true", () => {
    const runner = new FakeTrainRunner().on("gh", isRetidoView(7), () =>
      ok(JSON.stringify({ labels: [], body: "x\n<!-- retido-para-editor -->\n", ...ORIGEM_OK })),
    );
    assert.equal(checkPrRetido(runner, 7).retido, true);
  });

  it("PR de fork ou de autor sem vínculo nunca entra no trem nem passa a condição 3 (#16734)", () => {
    for (const origem of [
      { ...ORIGEM_OK, isCrossRepository: true },
      { ...ORIGEM_OK, author: { login: "outra-conta", is_bot: false } },
    ]) {
      const view = () => ok(JSON.stringify({ labels: [], body: "", ...origem }));
      const runner = new FakeTrainRunner().withGate2Green().on("gh", isRetidoView(100), view);
      assert.deepEqual(partitionRetidoCandidates(runner, [100]).eligible, []);
      const result = revalidateGate2(runner, 100);
      assert.equal(result.ok, false);
      assert.equal(result.retido, true);
    }
  });

  it("gh falha ou JSON malformado → retido null (fail-closed, nunca livre)", () => {
    const failing = new FakeTrainRunner().on("gh", () => true, () => fail("rate limit"));
    assert.equal(checkPrRetido(failing, 7).retido, null);
    const garbage = new FakeTrainRunner().on("gh", () => true, () => ok("não-json"));
    assert.equal(checkPrRetido(garbage, 7).retido, null);
  });

  it("separa elegíveis e excluídos preservando a ordem — o retido nunca entra no lote", () => {
    const runner = new FakeTrainRunner()
      .on("gh", (a) => a.includes("labels,body,isCrossRepository,author"), () => ok(notRetidoJson()))
      .on("gh", isRetidoView(2), () => ok(retidoJson()))
      .on("gh", isRetidoView(4), () => fail("timeout"));
    const { eligible, excluded } = partitionRetidoCandidates(runner, [1, 2, 3, 4]);
    assert.deepEqual(eligible, [1, 3]);
    assert.deepEqual(
      excluded.map((e) => [e.pr, e.retido]),
      [
        [2, true],
        [4, null],
      ],
    );
    assert.ok(excluded.every((e) => e.reason.length > 0), "motivo explícito por exclusão");
  });

  it("revalidateGate2 reprova na condição 3 com retido=true quando a label aparece (#10294)", () => {
    const runner = new FakeTrainRunner().withGate2Green().on("gh", isRetidoView(100), () => ok(retidoJson()));
    const result = revalidateGate2(runner, 100);
    assert.equal(result.ok, false);
    assert.equal(result.retido, true);
    assert.match(result.reason ?? "", /condição 3/);
  });

  it("revalidateGate2 com sinal ilegível devolve retido=null, nunca true (#10299)", () => {
    const runner = new FakeTrainRunner().withGate2Green().on("gh", isRetidoView(100), () => fail("rate limit"));
    const result = revalidateGate2(runner, 100);
    assert.equal(result.ok, false);
    assert.equal(result.retido, null);
  });
});

describe("runner real — regressão #10849", () => {
  for (const platform of ["win32", "linux", "darwin"] as const) {
    it(`comando por plataforma: ${platform}`, () => {
      const calls: unknown[][] = [];
      const spawn = ((...params: unknown[]) => {
        calls.push(params);
        return { status: 0, stdout: "ok", stderr: "" };
      }) as typeof import("node:child_process").spawnSync;
      const runner = createRealTrainRunner("/repo com espaço", platform, spawn);
      const args = ["tsx", "scripts/lib/session-registry.ts", "merge-lock-acquire", "--session-id", "sessão & teste"];
      assert.equal(runner.exec("npx", args).ok, true);
      assert.equal(calls[0][0], platform === "win32" ? process.execPath : "npx");
      assert.deepEqual(calls[0][1], platform === "win32" ? ["--import", "tsx", ...args.slice(1)] : args);
      const { env, ...options } = calls[0][2] as { env: NodeJS.ProcessEnv };
      assert.deepEqual(options, { cwd: "/repo com espaço", encoding: "utf8", timeout: 60_000, maxBuffer: 20 * 1024 * 1024 });
      assert.deepEqual(env, gitEnv());
      runner.exec("gh", ["--version"], "/outro");
      assert.equal(calls[1][0], "gh");
      assert.equal((calls[1][2] as { cwd: string }).cwd, "/outro");
    });
  }
  it("#16486: checkout recebe 300s e demais comandos mantêm 60s", () => {
    const timeouts: number[] = [];
    const spawn = ((_cmd: unknown, _args: unknown, options: { timeout: number }) => {
      timeouts.push(options.timeout);
      return { status: 0, stdout: "", stderr: "" };
    }) as typeof import("node:child_process").spawnSync;
    const runner = createRealTrainRunner("/repo", "linux", spawn);
    runner.exec("git", ["worktree", "add", "/isolado"]);
    runner.exec("git", ["fetch", "origin"]);
    assert.deepEqual(timeouts, [300_000, 60_000]);
  });

  it("diagnostica ENOENT e preserva outros erros", () => {
    for (const code of ["ENOENT", "ETIMEDOUT"]) {
      const spawn = ((): import("node:child_process").SpawnSyncReturns<string | Buffer> => ({
        pid: 0, output: [], stdout: "", stderr: "", status: null, signal: null,
        error: Object.assign(new Error("spawn falhou"), { code }),
      })) as typeof import("node:child_process").spawnSync;
      const result = createRealTrainRunner("/repo", "linux", spawn).exec("npx", ["tsx"]);
      assert.equal(result.ok, false);
      assert.equal(result.stderr, code === "ENOENT"
        ? "executável não encontrado: npx (cwd: /repo): spawn falhou" : "spawn falhou");
    }
  });
});

describe("#10618 fatia 4 (review 2, item 2) — checkStudioTrainPr: o trem é só-studio", () => {
  const view = (payload: unknown) =>
    new FakeTrainRunner().on("gh", (a) => a[0] === "pr" && a[1] === "view" && a.includes("number,state,baseRefName,url,isCrossRepository"), () =>
      ok(JSON.stringify(payload)),
    );
  const studio = { state: "OPEN", baseRefName: "master", url: "https://github.com/vjpixel/diaria-studio/pull/23", isCrossRepository: false };

  it("PR aberto do studio mirando master → studio", () => {
    assert.deepEqual(checkStudioTrainPr(view(studio), 23), { verdict: "studio" });
  });

  it("studio PR já fechado/mergeado → closed (nunca mergeado de novo; #10901: pulado, não recusa o trem)", () => {
    const r = checkStudioTrainPr(view({ ...studio, state: "MERGED" }), 23);
    assert.equal(r.verdict, "closed");
    assert.doesNotMatch((r as { reason: string }).reason, /outro repo/);
  });

  it("url de outro repo, base main ou fork → foreign", () => {
    assert.equal(checkStudioTrainPr(view({ ...studio, url: "https://github.com/vjpixel/diaria-design/pull/23" }), 23).verdict, "foreign");
    assert.equal(checkStudioTrainPr(view({ ...studio, baseRefName: "main" }), 23).verdict, "foreign");
    assert.equal(checkStudioTrainPr(view({ ...studio, isCrossRepository: true }), 23).verdict, "foreign");
    assert.equal(checkStudioTrainPr(view({ ...studio, url: "https://github.com/vjpixel/diaria-studio/pull/230" }), 23).verdict, "foreign");
  });

  it("gh falhou ou JSON ruim → unreadable (fail-closed, nunca studio)", () => {
    const failing = new FakeTrainRunner().on("gh", () => true, () => fail("HTTP 404"));
    assert.equal(checkStudioTrainPr(failing, 23).verdict, "unreadable");
    const bad = new FakeTrainRunner().on("gh", () => true, () => ok("não-json"));
    assert.equal(checkStudioTrainPr(bad, 23).verdict, "unreadable");
  });

  it("run-merge-train.ts chama screenTrainPrs (checkStudioTrainPr) antes de compor lotes (fiação)", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "scripts", "run-merge-train.ts"), "utf8");
    const check = src.indexOf("screenTrainPrs(runner, prNumbers, !values.prs)");
    assert.ok(check > 0);
    assert.ok(check < src.indexOf("partitionRetidoCandidates(runner, prNumbers)"));
    assert.ok(check < src.indexOf("composeTrainBatches("));
  });
});
