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
  fetchCurrentLogin,
  verifyTrainClosedDecisions,
  type Decision,
  fetchProtectedBranches,
  deleteInBatches,
  buildPushDeleteArgs,
  summarize,
  parseReportCandidates,
  revalidateCandidates,
  fetchOpenHeads,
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
  number: n, state, headRefName: head, headRefOid: sha(c), isCrossRepository: false, ...extra,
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
        { number: 2, comments: [{ body: trainClosedComment(99, "trem(#6300): lote"), author: { login: "vjpixel" } }] },
        { number: 3, comments: [{ body: "fechando por duplicata", author: { login: "vjpixel" } }] },
      ]);
    },
  };
  const recs = fetchPrRecords(runner, 1000, ["vjpixel"]);
  assert.equal(calls.length, 2, "2 chamadas no total, independente do número de branches");
  assert.ok(calls[0].includes("--limit") && calls[0].includes("1000"));
  assert.equal(recs.find((r) => r.number === 2)?.trainClosed, true);
  assert.equal(recs.find((r) => r.number === 2)?.trainPr, 99, "número do PR-trem extraído do comentário");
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
    "--atomic",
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

// ── #15729: autor do comentário, ancestralidade, atomic, fail-closed ──

test("fetchPrRecords: comentário de TERCEIRO com a marca (repo público) não conta, nem sem conta do trem conhecida", () => {
  const mk = (author: string | undefined, body: string): GhRunner => ({
    gh(args) {
      if (args.includes("all")) return JSON.stringify([pr(2, "CLOSED", "fix/b", "b")]);
      return JSON.stringify([{ number: 2, comments: [{ body, author: author ? { login: author } : undefined }] }]);
    },
  });
  const forged = trainClosedComment(99, "t");
  assert.equal(fetchPrRecords(mk("intruso", forged), 1000, ["vjpixel"])[0].trainClosed, false);
  assert.equal(fetchPrRecords(mk(undefined, forged), 1000, ["vjpixel"])[0].trainClosed, false);
  assert.equal(fetchPrRecords(mk("vjpixel", forged), 1000, [])[0].trainClosed, false, "sem lista de autores, nada vale");
  assert.equal(fetchPrRecords(mk("vjpixel", `citando: ${forged}`), 1000, ["vjpixel"])[0].trainClosed, false, "marca fora do início");
  assert.equal(fetchPrRecords(mk("vjpixel", forged), 1000, ["vjpixel"])[0].trainClosed, true);
});

test("fetchCurrentLogin: lê o login do gh e lança se vazio", () => {
  assert.equal(fetchCurrentLogin({ gh: () => "vjpixel\n" }), "vjpixel");
  assert.throws(() => fetchCurrentLogin({ gh: () => "  " }), /vazio/);
});

test("isCrossRepository ausente é fail-closed também na classificação: a PR não conta", () => {
  const noField = { number: 1, state: "MERGED", headRefName: "fix/y", headRefOid: sha("a") } as PrRecord;
  assert.equal(classifyBranches([br("fix/y", "a")], [noField])[0].category, "no-pr");
});

const TRAIN_VIEW = JSON.stringify({ headRefOid: sha("9"), state: "MERGED", mergedAt: "2026-12-14T10:00:00Z" });
const trainDecision = (): { decisions: Decision[]; prs: PrRecord[] } => {
  const prs = [pr(7, "CLOSED", "continuo/fix-7-x", "a", { trainClosed: true, trainPr: 99 })];
  return { prs, decisions: classifyBranches([br("continuo/fix-7-x", "a")], prs) };
};

test("verifyTrainClosedDecisions: tip ancestral do head do PR-trem mantém a decisão de apagar", () => {
  const { decisions, prs } = trainDecision();
  const calls: string[][] = [];
  const out = verifyTrainClosedDecisions(decisions, prs, {
    gh(args) {
      calls.push(args);
      return args[0] === "pr" ? TRAIN_VIEW : JSON.stringify({ status: "ahead" });
    },
  });
  assert.deepEqual([out[0].action, out[0].category], ["delete", "train-closed"]);
  assert.ok(calls.some((c) => c[0] === "api" && c[1].includes(`compare/${sha("a")}...${sha("9")}`)));
});

test("verifyTrainClosedDecisions: unidade andou entre a integração e o fechamento (não ancestral): branch MANTIDA", () => {
  const { decisions, prs } = trainDecision();
  const out = verifyTrainClosedDecisions(decisions, prs, {
    gh: (args) => (args[0] === "pr" ? TRAIN_VIEW : JSON.stringify({ status: "diverged" })),
  });
  assert.deepEqual([out[0].action, out[0].category], ["keep", "train-unverified"]);
  assert.match(out[0].reason, /não é ancestral/);
});

test("verifyTrainClosedDecisions: não verificável (sem PR-trem no comentário, head ilegível, compare falha, JSON ruim): MANTIDA", () => {
  const base = trainDecision();
  const noTrain = verifyTrainClosedDecisions(base.decisions, [{ ...base.prs[0], trainPr: undefined }], { gh: () => "{}" });
  assert.equal(noTrain[0].action, "keep");
  for (const gh of [
    (args: string[]) => { if (args[0] === "pr") throw new Error("rede"); return "{}"; },
    (args: string[]) => (args[0] === "pr" ? JSON.stringify({ headRefOid: "curto" }) : "{}"),
    (args: string[]) => { if (args[0] === "api") throw new Error("404"); return TRAIN_VIEW; },
    (args: string[]) => (args[0] === "api" ? "não é json" : TRAIN_VIEW),
  ]) {
    const out = verifyTrainClosedDecisions(base.decisions, base.prs, { gh });
    assert.deepEqual([out[0].action, out[0].category], ["keep", "train-unverified"]);
  }
});

test("verifyTrainClosedDecisions: PR-trem OPEN, CLOSED sem merge ou sem state: branch MANTIDA (train-unverified)", () => {
  const { decisions, prs } = trainDecision();
  const sha9 = sha("9");
  for (const view of [
    { headRefOid: sha9, state: "OPEN", mergedAt: null },
    { headRefOid: sha9, state: "CLOSED", mergedAt: null },
    { headRefOid: sha9, mergedAt: "2026-12-14T10:00:00Z" },
    { headRefOid: sha9, state: "MERGED" },
    { headRefOid: sha9 },
  ]) {
    const out = verifyTrainClosedDecisions(decisions, prs, {
      gh: (args) => (args[0] === "pr" ? JSON.stringify(view) : JSON.stringify({ status: "ahead" })),
    });
    assert.deepEqual([out[0].action, out[0].category], ["keep", "train-unverified"], JSON.stringify(view));
  }
});

test("verifyTrainClosedDecisions: não toca mergeadas nem as já mantidas, e busca cada PR-trem uma vez", () => {
  const prs = [
    pr(1, "MERGED", "fix/m", "a"),
    pr(7, "CLOSED", "fix/t1", "b", { trainClosed: true, trainPr: 99 }),
    pr(8, "CLOSED", "fix/t2", "c", { trainClosed: true, trainPr: 99 }),
  ];
  const ds = classifyBranches([br("fix/m", "a"), br("fix/t1", "b"), br("fix/t2", "c")], prs);
  let views = 0;
  const out = verifyTrainClosedDecisions(ds, prs, {
    gh(args) {
      if (args[0] === "pr") { views++; return TRAIN_VIEW; }
      return JSON.stringify({ status: "identical" });
    },
  });
  assert.equal(views, 1, "head do PR-trem 99 em cache");
  assert.deepEqual(out.map((d) => d.category), ["merged", "train-closed", "train-closed"]);
});

test("deleteInBatches: ref que já não existe na retentativa conta como já apagada, não como falha", async () => {
  const rep = await deleteInBatches(
    items(3),
    {
      pushDelete: (it) =>
        it.length > 1 ? { ok: false, error: "error: unable to delete 'fix/b1': remote ref does not exist" }
          : it[0].branch === "fix/b1" ? { ok: false, error: "error: unable to delete 'fix/b1': remote ref does not exist" }
          : { ok: true },
      sleep: async () => {},
    },
    { batchSize: 10, pauseMs: 0 },
  );
  assert.deepEqual(rep.deleted, ["fix/b0", "fix/b1", "fix/b2"]);
  assert.equal(rep.failed.length, 0);
});

// ── #15771: reuso da classificação (--from-report) ──

const cand = (branch: string, c: string, category: "merged" | "train-closed" = "merged"): Decision => ({
  branch, sha: sha(c), action: "delete", category, reason: "r",
});

test("#15771 parseReportCandidates: só as candidatas à deleção, a partir do relatório gravado", () => {
  const report = JSON.stringify({
    generatedAt: "2026-12-16T00:00:00Z",
    counts: {},
    decisions: [
      cand("a", "a"),
      cand("b", "b", "train-closed"),
      { branch: "c", sha: sha("c"), action: "keep", category: "open", reason: "x" },
    ],
  });
  assert.deepEqual(parseReportCandidates(report).map((d) => d.branch), ["a", "b"]);
});

test("#15771 parseReportCandidates: relatório duvidoso lança (fail-closed)", () => {
  assert.throws(() => parseReportCandidates("{nao-json"), /malformado/);
  assert.throws(() => parseReportCandidates(JSON.stringify({ counts: {} })), /decisions/);
  assert.throws(() => parseReportCandidates(JSON.stringify({ decisions: [{ ...cand("a", "a"), sha: "abc" }] })), /SHA válido/);
  assert.throws(() => parseReportCandidates(JSON.stringify({ decisions: [{ ...cand("a", "a"), category: "no-pr" }] })), /categoria inesperada/);
});

test("#15771 revalidateCandidates: tip igual apaga; sumiu é ignorada; andou, aberta e protegida ficam", () => {
  const candidates = [cand("ok", "a"), cand("sumiu", "b"), cand("andou", "c"), cand("reaberta", "d"), cand("master", "e"), cand("prot", "f", "train-closed")];
  const current: RemoteBranch[] = [
    { name: "ok", sha: sha("a") },
    { name: "andou", sha: sha("9") },
    { name: "reaberta", sha: sha("d") },
    { name: "master", sha: sha("e") },
    { name: "prot", sha: sha("f") },
  ];
  const r = revalidateCandidates(candidates, current, { protectedBranches: ["prot"], openHeads: new Set(["reaberta"]) });
  assert.equal(r.gone, 1);
  const by = Object.fromEntries(r.decisions.map((d) => [d.branch, d]));
  assert.equal(by.ok.action, "delete");
  assert.equal(by.ok.category, "merged");
  assert.equal(by.andou.category, "moved-after-pr");
  assert.equal(by.andou.sha, sha("9"));
  assert.equal(by.reaberta.category, "open");
  assert.equal(by.master.category, "protected");
  assert.equal(by.prot.category, "protected");
  assert.equal(by.sumiu, undefined);
  assert.deepEqual(r.decisions.filter((d) => d.action === "delete").map((d) => d.branch), ["ok"]);
});

test("#15771 revalidateCandidates: a deleção que sobra usa o lease no tip atual", () => {
  const r = revalidateCandidates([cand("x", "a", "train-closed")], [{ name: "x", sha: sha("a") }], { protectedBranches: [], openHeads: new Set() });
  const args = buildPushDeleteArgs(r.decisions.filter((d) => d.action === "delete").map((d) => ({ branch: d.branch, sha: d.sha })));
  assert.ok(args.includes(`--force-with-lease=refs/heads/x:${sha("a")}`));
});

test("#15771 revalidateCandidates: segunda passada sobre o mesmo relatório pula o que a primeira apagou", () => {
  const candidates = [cand("a", "a"), cand("b", "b")];
  const first = revalidateCandidates(candidates, [{ name: "a", sha: sha("a") }, { name: "b", sha: sha("b") }], { protectedBranches: [], openHeads: new Set() });
  assert.equal(first.decisions.length, 2);
  const second = revalidateCandidates(candidates, [{ name: "b", sha: sha("b") }], { protectedBranches: [], openHeads: new Set() });
  assert.equal(second.gone, 1);
  assert.deepEqual(second.decisions.map((d) => d.branch), ["b"]);
});

test("#15771 fetchOpenHeads: nomes das PRs abertas; no limite lança (lista truncada)", () => {
  const runner: GhRunner = { gh: () => JSON.stringify([{ headRefName: "a" }, { headRefName: "b" }]) };
  assert.deepEqual([...fetchOpenHeads(runner, 10)].sort(), ["a", "b"]);
  assert.throws(() => fetchOpenHeads(runner, 2), /truncada/);
});
