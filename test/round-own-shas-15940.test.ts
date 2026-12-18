/**
 * test/round-own-shas-15940.test.ts (#15940)
 *
 * `--plan`/`--prs` derivam os SHAs próprios (mergeCommit ou commit trem(#6300)),
 * e medição repetida da mesma rodada substitui a anterior na leitura.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import {
  deriveOwnShas,
  findTrainCommitForPr,
  mergedStudioPrsFromPlan,
  parsePrList,
} from "../scripts/lib/round-own-shas.ts";
import {
  buildRoundDiffStatsRecord,
  dedupeRoundDiffStatsByRound,
  parseRoundDiffStatsEvents,
  ROUND_DIFF_STATS_MESSAGE,
  type RoundDiffStatsRecord,
} from "../scripts/lib/round-diff-stats.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const CLI = resolve(ROOT, "scripts/measure-round-diff-stats.ts");
const A = "a".repeat(40);
const B = "b".repeat(40);

describe("round-own-shas (puro)", () => {
  it("parsePrList aceita #N, dedup e recusa lixo", () => {
    assert.deepEqual(parsePrList("12, #34,12"), [12, 34]);
    assert.equal(parsePrList("12,abc"), null);
    assert.equal(parsePrList("0"), null);
  });

  it("findTrainCommitForPr casa o número exato, não prefixo, e ignora o #6300 do prefixo", () => {
    const log = `${A} trem(#6300): lote de 2 unidades — #15927, #15928\n${B} fix: algo #15929`;
    assert.equal(findTrainCommitForPr(log, 15928), A);
    assert.equal(findTrainCommitForPr(log, 1592), null);
    assert.equal(findTrainCommitForPr(log, 6300), null);
    assert.equal(findTrainCommitForPr(log, 15929), null, "só commit de trem conta");
  });

  it("deriveOwnShas prefere mergeCommit, cai no trem, dedup e reporta não resolvidas", () => {
    const logLines = `${B} trem(#6300): lote de 2 unidades — #2, #3`;
    const r = deriveOwnShas({
      prs: [1, 2, 3, 4],
      mergeCommitOf: (pr) => (pr === 1 ? A : null),
      logLines,
    });
    assert.deepEqual(r.shas, [A, B]);
    assert.deepEqual(r.unresolved, [4]);
  });

  it("mergedStudioPrsFromPlan pega só entradas com timeline.merged", () => {
    const plan = {
      issues: [
        { number: 10, pr: 100, timeline: { merged: "2026-12-17T10:00:00Z" } },
        { number: 11, pr: 101, timeline: { pr_opened: "2026-12-17T09:00:00Z" } },
        { number: 12, timeline: { merged: "2026-12-17T10:00:00Z" } },
      ],
    };
    assert.deepEqual(mergedStudioPrsFromPlan(plan), [100]);
  });
});

describe("dedupeRoundDiffStatsByRound (#15940)", () => {
  const rec = (over: Partial<RoundDiffStatsRecord>): RoundDiffStatsRecord => ({
    sessionKind: "overnight", base: "abc1234", head: "h", files: 1, added: 1, removed: 0, ratio: null, net: 1,
    capturedAt: "2026-12-17T01:00:00.000Z", ...over,
  });

  it("a medição mais recente da mesma rodada substitui a anterior (base curta x completa)", () => {
    const out = dedupeRoundDiffStatsByRound([
      rec({ added: 728, removed: 60 }),
      rec({ base: "abc1234" + "0".repeat(33), added: 1065, removed: 83, capturedAt: "2026-12-17T02:00:00.000Z" }),
    ]);
    assert.equal(out.length, 1);
    assert.equal(out[0].added, 1065);
  });

  it("rodadas ou kinds diferentes não se fundem", () => {
    const out = dedupeRoundDiffStatsByRound([
      rec({}), rec({ base: "def5678" }), rec({ sessionKind: "develop" }),
    ]);
    assert.equal(out.length, 3);
  });

  it("não deixa uma medição mais velha (linha replicada fora de ordem) vencer", () => {
    const out = dedupeRoundDiffStatsByRound([
      rec({ added: 9, capturedAt: "2026-12-17T03:00:00.000Z" }),
      rec({ added: 1, capturedAt: "2026-12-17T01:00:00.000Z" }),
    ]);
    assert.equal(out[0].added, 9);
  });
});

describe("dedupeRoundDiffStatsByRound com ownShas (#15955)", () => {
  const rec = (over: Partial<RoundDiffStatsRecord>): RoundDiffStatsRecord => ({
    sessionKind: "develop", base: "abc1234", head: "h", files: 1, added: 1, removed: 0, ratio: null, net: 1,
    capturedAt: "2026-12-17T01:00:00.000Z", ...over,
  });

  it("rodadas distintas com mesma base e sessionKind ficam ambas", () => {
    const out = dedupeRoundDiffStatsByRound([
      rec({ ownShas: [A], added: 10 }),
      rec({ ownShas: [B], added: 20, capturedAt: "2026-12-17T02:00:00.000Z" }),
    ]);
    assert.equal(out.length, 2);
  });

  it("a re-medição da mesma rodada (mesmos SHAs, ou ampliados) continua substituindo", () => {
    const out = dedupeRoundDiffStatsByRound([
      rec({ ownShas: [A], added: 10 }),
      rec({ ownShas: [A.toUpperCase(), B], added: 30, capturedAt: "2026-12-17T02:00:00.000Z" }),
    ]);
    assert.equal(out.length, 1);
    assert.equal(out[0].added, 30);
  });

  it("evento antigo sem ownShas segue deduplicando só pela base", () => {
    const out = dedupeRoundDiffStatsByRound([
      rec({}),
      rec({ ownShas: [A], added: 5, capturedAt: "2026-12-17T02:00:00.000Z" }),
    ]);
    assert.equal(out.length, 1);
  });

  it("medição sem ownShas nunca vira coringa: A / sem SHAs / B (#15961)", () => {
    const out = dedupeRoundDiffStatsByRound([
      rec({ ownShas: [A], added: 10 }),
      rec({ added: 99, capturedAt: "2026-12-17T02:00:00.000Z" }),
      rec({ ownShas: [B], added: 20, capturedAt: "2026-12-17T03:00:00.000Z" }),
    ]);
    assert.deepEqual(out.map((o) => o.added).sort((x, y) => x - y), [10, 20]);
  });

  it("A / B / sem SHAs: a medição sem SHAs não substitui nem duplica ninguém (#15961)", () => {
    const out = dedupeRoundDiffStatsByRound([
      rec({ ownShas: [A], added: 10 }),
      rec({ ownShas: [B], added: 20, capturedAt: "2026-12-17T02:00:00.000Z" }),
      rec({ added: 99, capturedAt: "2026-12-17T03:00:00.000Z" }),
    ]);
    assert.deepEqual(out.map((o) => o.added), [10, 20]);
  });

  it("duas medições sem SHAs na mesma base ainda se substituem (#15961)", () => {
    const out = dedupeRoundDiffStatsByRound([
      rec({ added: 1 }),
      rec({ added: 2, capturedAt: "2026-12-17T02:00:00.000Z" }),
    ]);
    assert.deepEqual(out.map((o) => o.added), [2]);
  });

  it("build/parse preservam ownShas e aceitam evento sem o campo", () => {
    const r = buildRoundDiffStatsRecord({
      sessionKind: "develop", base: "b", head: "h",
      stats: { files: 1, added: 2, removed: 1 }, ownShas: [A],
    });
    assert.deepEqual(r.ownShas, [A]);
    const ev = (d: object) => ({ message: ROUND_DIFF_STATS_MESSAGE, details: d });
    const [withShas, legacy] = parseRoundDiffStatsEvents([ev(r), ev({ ...r, ownShas: undefined })]);
    assert.deepEqual(withShas.ownShas, [A]);
    assert.equal(legacy.ownShas, undefined);
  });
});

describe("measure-round-diff-stats --prs/--plan (#15940)", () => {
  let repo: string;
  let base: string;
  let head: string;
  let trainSha: string;

  function git(...args: string[]): string {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  }
  function commit(file: string, lines: number, msg: string): string {
    writeFileSync(join(repo, file), Array.from({ length: lines }, (_, i) => `l${i}`).join("\n") + "\n");
    git("add", file);
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", msg);
    return git("rev-parse", "HEAD");
  }
  function run(args: string[]) {
    return spawnSync(process.execPath, ["--import", TSX, CLI, "--base", base, "--head", head, "--session-kind", "overnight", "--dry-run", ...args], {
      encoding: "utf8", cwd: repo,
    });
  }

  before(() => {
    repo = mkdtempSync(join(tmpdir(), "rds-15940-"));
    git("init", "-q");
    base = commit("seed.txt", 1, "seed");
    commit("foreign.txt", 100, "alheio");
    trainSha = commit("own.txt", 7, "trem(#6300): lote de 2 unidades — #990001, #990002");
    head = commit("foreign2.txt", 200, "alheio 2");
    mkdirSync(join(repo, "plan"), { recursive: true });
    writeFileSync(join(repo, "plan/plan.json"), JSON.stringify({
      issues: [
        { number: 1, pr: 990001, timeline: { merged: "2026-12-17T10:00:00Z" } },
        { number: 2, pr: 990002, timeline: { merged: "2026-12-17T10:01:00Z" } },
        { number: 3, pr: 990003, timeline: { pr_opened: "2026-12-17T09:00:00Z" } },
      ],
    }));
  });
  after(() => rmSync(repo, { recursive: true, force: true }));

  it("--prs: PR do trem resolve pelo commit trem(#6300) e mede só ele", () => {
    const r = run(["--prs", "990001,990002"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(trainSha));
    assert.match(r.stdout, /\+7\/-0 \(1 arquivo/);
  });

  it("--plan: lê as PRs com timeline.merged (ignora a sem merge)", () => {
    const r = run(["--plan", join(repo, "plan/plan.json")]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\+7\/-0 \(1 arquivo/);
  });

  it("PR sem mergeCommit nem commit de trem recusa sem persistir", () => {
    const r = run(["--prs", "990001,990099"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /#990099.*nada persistido|nada persistido.*#990099/s);
  });

  it("--plan e --prs juntos recusam; --prs inválido recusa", () => {
    assert.equal(run(["--plan", join(repo, "plan/plan.json"), "--prs", "1"]).status, 1);
    assert.equal(run(["--prs", "x"]).status, 1);
  });

  it("--own-shas explícito segue valendo, e vazio segue recusado (#15893)", () => {
    const ok = run(["--own-shas", trainSha]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /\+7\/-0/);
    assert.equal(run(["--own-shas", ""]).status, 1);
  });

  it("sem nenhuma das flags, mantém base..head", () => {
    const r = run([]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\+307\/-0/);
  });

  it("não deixa lixo no run-log em --dry-run", () => {
    assert.throws(() => readFileSync(join(repo, "data/run-log.jsonl")));
  });
});
