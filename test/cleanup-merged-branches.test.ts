/**
 * test/cleanup-merged-branches.test.ts (#4706, #15729)
 *
 * Lógica PURA de scripts/cleanup-merged-branches.ts: parse do `git ls-remote`,
 * classificação pelo ESTADO DA PR (nunca por ancestralidade), consulta em lote
 * com `gh` injetado, deleção em lotes com teto e pausa. Nada toca rede, `gh`
 * nem `git push` de verdade.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseLsRemoteHeads,
  parseLsRemoteHeadsWithSha,
  classifyBranches,
  fetchPrRecords,
  fetchProtectedBranches,
  deleteInBatches,
  buildPushDeleteArgs,
  summarize,
  DEFAULT_PREFIXES,
  type PrRecord,
  type RemoteBranch,
  type GhRunner,
} from "../scripts/cleanup-merged-branches.ts";
import { TRAIN_CLOSED_MARKER, trainClosedComment } from "../scripts/lib/merge-train-branch-delete.ts";

const sha = (c: string) => c.repeat(40);

// ── parse ──

test("parseLsRemoteHeads — parseia sha\\trefs/heads/branch e ignora lixo", () => {
  const output = ["a1\trefs/heads/overnight/fix-1", "sem-tab", "", "c3\trefs/tags/v1", "e5\trefs/heads/fix/x"].join("\n");
  assert.deepEqual(parseLsRemoteHeads(output), ["overnight/fix-1", "fix/x"]);
  assert.deepEqual(parseLsRemoteHeadsWithSha(output), [
    { name: "overnight/fix-1", sha: "a1" },
    { name: "fix/x", sha: "e5" },
  ]);
  assert.deepEqual(parseLsRemoteHeads(""), []);
});

test("prefixos padrão cobrem os 8 usados pelo repo (#15729)", () => {
  assert.deepEqual(DEFAULT_PREFIXES, ["overnight/", "continuo/", "develop/", "fix/", "site/", "site-publish/", "feat/", "chore/"]);
});

// ── classifyBranches: estado da PR, nunca ancestralidade ──

const br = (name: string, c: string): RemoteBranch => ({ name, sha: sha(c) });
const pr = (n: number, state: PrRecord["state"], head: string, c: string, extra: Partial<PrRecord> = {}): PrRecord => ({
  number: n, state, headRefName: head, headRefOid: sha(c), ...extra,
});

test("PR mergeada com tip igual ao head da PR é apagada (squash: ancestralidade não entra)", () => {
  const [d] = classifyBranches([br("overnight/fix-1", "a")], [pr(1, "MERGED", "overnight/fix-1", "a")]);
  assert.equal(d.action, "delete");
  assert.equal(d.category, "merged");
});

test("PR ABERTA nunca é apagada, nem com PR antiga mergeada no mesmo nome", () => {
  const d = classifyBranches([br("develop/fix-5", "b")], [pr(1, "MERGED", "develop/fix-5", "a"), pr(2, "OPEN", "develop/fix-5", "b")])[0];
  assert.equal(d.action, "keep");
  assert.equal(d.category, "open");
});

test("tip diferente do head da PR mergeada (commit novo depois do merge) é preservada", () => {
  const d = classifyBranches([br("fix/x", "c")], [pr(1, "MERGED", "fix/x", "a")])[0];
  assert.equal(d.action, "keep");
  assert.equal(d.category, "moved-after-pr");
});

test("PR fechada sem merge e sem marca do trem só vira relatório, com motivo", () => {
  const d = classifyBranches([br("develop/fix-4669", "a")], [pr(9, "CLOSED", "develop/fix-4669", "a")])[0];
  assert.equal(d.action, "keep");
  assert.equal(d.category, "closed-unmerged");
  assert.match(d.reason, /#9/);
});

test("branch sem PR só vira relatório", () => {
  const d = classifyBranches([br("chore/solta", "a")], [])[0];
  assert.deepEqual([d.action, d.category, d.reason], ["keep", "no-pr", "sem PR"]);
});

test("PR fechada com a marca do trem é candidata, e --no-train-closed a devolve ao relatório", () => {
  const prs = [pr(7, "CLOSED", "continuo/fix-7-x", "a", { trainClosed: true })];
  const on = classifyBranches([br("continuo/fix-7-x", "a")], prs)[0];
  assert.deepEqual([on.action, on.category], ["delete", "train-closed"]);
  const off = classifyBranches([br("continuo/fix-7-x", "a")], prs, { includeTrainClosed: false })[0];
  assert.deepEqual([off.action, off.category], ["keep", "closed-unmerged"]);
});

test("PR de fork com o mesmo nome de branch não conta (nem como mergeada, nem como aberta)", () => {
  const forkMerged = classifyBranches([br("fix/y", "a")], [pr(1, "MERGED", "fix/y", "a", { isCrossRepository: true })])[0];
  assert.equal(forkMerged.category, "no-pr");
  const forkOpen = classifyBranches([br("fix/y", "a")], [
    pr(1, "MERGED", "fix/y", "a"),
    pr(2, "OPEN", "fix/y", "z", { isCrossRepository: true }),
  ])[0];
  assert.equal(forkOpen.action, "delete");
});

test("master, main, a branch padrão e as protegidas nunca são apagadas, mesmo com PR mergeada", () => {
  const prs = [pr(1, "MERGED", "master", "a"), pr(2, "MERGED", "release/x", "a"), pr(3, "MERGED", "main", "a")];
  const ds = classifyBranches([br("master", "a"), br("release/x", "a"), br("main", "a")], prs, { protectedBranches: ["release/x"] });
  assert.ok(ds.every((d) => d.action === "keep" && d.category === "protected"));
});

test("summarize conta por categoria", () => {
  const ds = classifyBranches(
    [br("fix/a", "a"), br("fix/b", "b"), br("fix/c", "c")],
    [pr(1, "MERGED", "fix/a", "a"), pr(2, "OPEN", "fix/b", "b")],
  );
  const c = summarize(ds);
  assert.equal(c.merged, 1);
  assert.equal(c.open, 1);
  assert.equal(c["no-pr"], 1);
});

// ── consulta em lote ──

test("fetchPrRecords: UMA consulta de todas as PRs + UMA das fechadas, não uma por branch", () => {
  const calls: string[][] = [];
  const runner: GhRunner = {
    gh(args) {
      calls.push(args);
      if (args.includes("all")) {
        return JSON.stringify([
          pr(1, "MERGED", "fix/a", "a"),
          pr(2, "CLOSED", "fix/b", "b"),
          pr(3, "CLOSED", "fix/c", "c"),
        ]);
      }
      return JSON.stringify([
        { number: 2, comments: [{ body: trainClosedComment(99, "trem(#6300): lote") }] },
        { number: 3, comments: [{ body: "fechando por duplicata" }] },
      ]);
    },
  };
  const recs = fetchPrRecords(runner, 1000);
  assert.equal(calls.length, 2, "2 chamadas no total, independente do número de branches");
  assert.ok(calls[0].includes("--limit") && calls[0].includes("1000"));
  assert.equal(recs.find((r) => r.number === 2)?.trainClosed, true);
  assert.equal(recs.find((r) => r.number === 3)?.trainClosed, false);
  assert.equal(recs.find((r) => r.number === 1)?.trainClosed, false);
});

test("fetchPrRecords: lista no limite (possível truncamento) lança, fail-closed", () => {
  const runner: GhRunner = { gh: () => JSON.stringify([pr(1, "OPEN", "a", "a"), pr(2, "OPEN", "b", "b")]) };
  assert.throws(() => fetchPrRecords(runner, 2), /truncada/);
});

test("marcador do comentário do trem: o texto que o trem posta é o que a limpeza reconhece", () => {
  assert.ok(trainClosedComment(6400, "t").startsWith(TRAIN_CLOSED_MARKER));
});

test("fetchProtectedBranches junta a padrão com as protegidas e propaga falha", () => {
  const ok: GhRunner = { gh: (a) => (a[0] === "repo" ? "master\n" : "master\nrelease\n") };
  assert.deepEqual(fetchProtectedBranches(ok).sort(), ["master", "release"]);
  const bad: GhRunner = { gh: () => { throw new Error("rede"); } };
  assert.throws(() => fetchProtectedBranches(bad), /rede/);
});

// ── deleção em lotes ──

const items = (n: number) => Array.from({ length: n }, (_, i) => ({ branch: `fix/b${i}`, sha: sha("a") }));

test("deleteInBatches: lotes do tamanho pedido, pausa entre lotes e teto por execução", async () => {
  const pushes: number[] = [];
  const sleeps: number[] = [];
  const rep = await deleteInBatches(
    items(25),
    { pushDelete: (it) => { pushes.push(it.length); return { ok: true }; }, sleep: async (ms) => { sleeps.push(ms); } },
    { maxDelete: 15, batchSize: 10, pauseMs: 7 },
  );
  assert.deepEqual(pushes, [10, 5]);
  assert.deepEqual(sleeps, [7], "pausa só entre lotes, não depois do último");
  assert.equal(rep.deleted.length, 15);
  assert.equal(rep.deferred, 10);
});

test("deleteInBatches: lote que falha cai para tentativa individual e não perde as boas", async () => {
  const rep = await deleteInBatches(
    items(3),
    { pushDelete: (it) => (it.length > 1 || it[0].branch === "fix/b1" ? { ok: false, error: "ref ausente" } : { ok: true }), sleep: async () => {} },
    { batchSize: 10, pauseMs: 0 },
  );
  assert.deepEqual(rep.deleted, ["fix/b0", "fix/b2"]);
  assert.deepEqual(rep.failed.map((f) => f.branch), ["fix/b1"]);
});

test("buildPushDeleteArgs: lease no SHA lido por ref e refspec de deleção", () => {
  const args = buildPushDeleteArgs([{ branch: "fix/a", sha: sha("1") }, { branch: "develop/b", sha: sha("2") }]);
  assert.deepEqual(args, [
    "push",
    `--force-with-lease=refs/heads/fix/a:${sha("1")}`,
    `--force-with-lease=refs/heads/develop/b:${sha("2")}`,
    "origin",
    ":refs/heads/fix/a",
    ":refs/heads/develop/b",
  ]);
});

test("dry-run é o padrão: sem --push o script não importa nenhum executor de deleção", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../scripts/cleanup-merged-branches.ts", import.meta.url), "utf8");
  assert.match(src, /const push = flags\.has\("push"\)/);
  assert.match(src, /if \(!push\) \{[\s\S]*?return;\s*\}[\s\S]*?deleteInBatches\(/, "o return do dry-run vem antes da deleção");
});
