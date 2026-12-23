import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkPlan,
  normalizeSince,
  decide,
  isAutomatedRoundComment,
  runCli,
  type RunIo,
  type ThreadReader,
} from "../scripts/check-inherited-block-stale.ts";
import type { IssueThread } from "../scripts/read-issue-thread.ts";
import { formatClaimComment, formatReleaseComment } from "../scripts/lib/github-claim-marker.ts";

const STUDIO = "vjpixel/diaria-studio";
const DESIGN = "vjpixel/diaria-design";

function thread(n: number, comments: IssueThread["comments"], state = "open"): IssueThread {
  return { number: n, title: "t", state, author: "vjpixel", authorAssociation: "OWNER", authorTrusted: true, createdAt: "2026-12-01T00:00:00Z", labels: [], body: "", comments };
}

const c = (createdAt: string, authorAssociation = "OWNER") => ({ author: "vjpixel", authorAssociation, createdAt, body: "x" });

function io(threads: Record<string, IssueThread | string>, extra: Partial<RunIo> = {}): RunIo & { calls: string[] } {
  const calls: string[] = [];
  const read: ThreadReader = (ref) => {
    const key = `${ref.repo}#${ref.number}`;
    calls.push(key);
    const t = threads[key];
    if (t === undefined) return { error: "404" };
    return typeof t === "string" ? { error: t } : { thread: t };
  };
  return { read, allowedRepos: [STUDIO, DESIGN], readFile: () => "{}", calls, ...extra };
}

test("normalizeSince: AAAA-MM-DD vira 00:00 BRT; ISO passa; lixo → null", () => {
  assert.equal(normalizeSince("2026-12-10"), "2026-12-10T00:00:00-03:00");
  assert.equal(normalizeSince("2026-12-10T12:00:00Z"), "2026-12-10T12:00:00Z");
  assert.equal(normalizeSince("ontem"), null);
  assert.equal(normalizeSince(""), null);
});

test("caso 261212c: comentário do editor posterior ao not-this-week → stale, exit 1 (#15380)", () => {
  const r = runCli(["--issue", "11237", "--since", "2026-12-10"], io({ [`${STUDIO}#11237`]: thread(11237, [c("2026-12-11T14:00:00Z")]) }));
  assert.equal(r.code, 1);
  const out = JSON.parse(r.stdout);
  assert.equal(out.verdict, "stale");
  assert.equal(out.results[0].issue, `${STUDIO}#11237`);
  assert.deepEqual(out.results[0].newer_comments, [{ author: "vjpixel", createdAt: "2026-12-11T14:00:00Z" }]);
});

test("só comentário anterior ou sem vínculo → herança válida, exit 0", () => {
  const t = thread(5, [c("2026-12-09T10:00:00Z"), c("2026-12-11T10:00:00Z", "NONE")]);
  const r = runCli(["--issue", "#5", "--since", "2026-12-10T00:00:00Z"], io({ [`${STUDIO}#5`]: t }));
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).results[0].verdict, "valid");
});

test("comentário no mesmo dia de --since AAAA-MM-DD conta como posterior (fail-safe)", () => {
  const r = runCli(["--issue", "5", "--since", "2026-12-10"], io({ [`${STUDIO}#5`]: thread(5, [c("2026-12-10T05:00:00Z")]) }));
  assert.equal(r.code, 1);
});

test("falha de leitura → unverifiable, exit 3, nunca válido", () => {
  const r = runCli(["--issue", "5", "--since", "2026-12-10"], io({ [`${STUDIO}#5`]: "gh saiu com status 1" }));
  assert.equal(r.code, 3);
  const out = JSON.parse(r.stdout);
  assert.equal(out.verdict, "unverifiable");
  assert.match(out.results[0].error, /status 1/);
});

test("multi-repo: owner/repo#N lê no repo certo; repo fora da allowlist → exit 3 sem ler", () => {
  const ok = io({ [`${DESIGN}#21`]: thread(21, []) });
  assert.equal(runCli(["--issue", `${DESIGN}#21`, "--since", "2026-12-10"], ok).code, 0);
  assert.deepEqual(ok.calls, [`${DESIGN}#21`]);
  const fora = io({});
  const r = runCli(["--issue", "outro/repo#3", "--since", "2026-12-10"], fora);
  assert.equal(r.code, 3);
  assert.deepEqual(fora.calls, []);
});

test("issue fechada → closed, exit 0", () => {
  const r = runCli(["--issue", "5", "--since", "2026-12-10"], io({ [`${STUDIO}#5`]: thread(5, [c("2026-12-11T00:00:00Z")], "closed") }));
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).results[0].verdict, "closed");
});

test("uso inválido → exit 2", () => {
  const x = io({});
  assert.equal(runCli([], x).code, 2);
  assert.equal(runCli(["--issue", "5"], x).code, 2, "--issue sem --since");
  assert.equal(runCli(["--issue", "abc", "--since", "2026-12-10"], x).code, 2);
  assert.equal(runCli(["--issue", "5", "--since", "xx"], x).code, 2);
  assert.equal(runCli(["--issue", "5", "--plan", "p.json", "--since", "2026-12-10"], x).code, 2);
  assert.deepEqual(x.calls, []);
});

test("--plan: só confere as pulada, usa started_at como data, pior veredito manda", () => {
  const plan = {
    started_at: "2026-12-10T11:00:00Z",
    issues: [
      { number: 1, status: "pulada", motivo: "not-this-week" },
      { number: 2, status: "pulada", motivo: "bloqueio-externo" },
      { number: 3, status: "mergeada" },
      { ref: `${DESIGN}#21`, status: "pulada", motivo: "ambigua" },
    ],
  };
  const x = io({
    [`${STUDIO}#1`]: thread(1, [c("2026-12-11T09:00:00Z")]),
    [`${STUDIO}#2`]: thread(2, [c("2026-12-09T09:00:00Z")]),
    [`${DESIGN}#21`]: "timeout",
  });
  const results = checkPlan(plan, null, x.read, x.allowedRepos);
  assert.deepEqual(
    results.map((r) => [r.issue, r.verdict, r.motivo]),
    [
      [`${STUDIO}#1`, "stale", "not-this-week"],
      [`${STUDIO}#2`, "valid", "bloqueio-externo"],
      [`${DESIGN}#21`, "unverifiable", "ambigua"],
    ],
  );
  assert.ok(!x.calls.includes(`${STUDIO}#3`));
  const r = runCli(["--plan", "plan.json"], { ...x, readFile: () => JSON.stringify(plan) });
  assert.equal(r.code, 1, "stale vence unverifiable");
});

test("--plan: --since sobrepõe started_at; plano sem data → stale (fail-safe)", () => {
  const plan = { started_at: "2026-12-10T11:00:00Z", issues: { "1": { status: "pulada", motivo: "not-this-week" } } };
  const x = io({ [`${STUDIO}#1`]: thread(1, [c("2026-12-11T09:00:00Z")]) });
  assert.equal(runCli(["--plan", "p", "--since", "2026-12-12"], { ...x, readFile: () => JSON.stringify(plan) }).code, 0);
  const semData = { issues: [{ number: 1, status: "pulada" }] };
  assert.equal(runCli(["--plan", "p"], { ...x, readFile: () => JSON.stringify(semData) }).code, 1);
});

test("--plan ilegível → exit 3", () => {
  const r = runCli(["--plan", "p"], io({}, { readFile: () => "{nope" }));
  assert.equal(r.code, 3);
  assert.equal(JSON.parse(r.stdout).verdict, "unverifiable");
});

test("plano JSON com formato inesperado ({}, [], issues string/null) → unverifiable, exit 3 (#15418)", () => {
  const x = io({});
  for (const bad of [{}, [], { issues: "x" }, { issues: null }, null]) {
    const r = runCli(["--plan", "p"], { ...x, readFile: () => JSON.stringify(bad) });
    assert.equal(r.code, 3, JSON.stringify(bad));
    const out = JSON.parse(r.stdout);
    assert.equal(out.verdict, "unverifiable");
    assert.equal(out.results.length, 1);
    assert.equal(out.pulada_count, 0);
  }
});

test("plano válido reporta pulada_count (#15418)", () => {
  const plan = { started_at: "2026-12-12T00:00:00Z", issues: [{ number: 5, status: "pulada" }, { number: 6, status: "mergeada" }] };
  const x = io({ [`${STUDIO}#5`]: thread(5, []) });
  const out = JSON.parse(runCli(["--plan", "p"], { ...x, readFile: () => JSON.stringify(plan) }).stdout);
  assert.equal(out.pulada_count, 1);
});

test("--since/--issue/--plan sem valor → exit 2 (#15418)", () => {
  const x = io({});
  assert.equal(runCli(["--issue", "5", "--since"], x).code, 2);
  assert.equal(runCli(["--since", "2026-12-10", "--issue"], x).code, 2);
  assert.equal(runCli(["--plan", "--since", "2026-12-10"], x).code, 2);
});

test("since null: newer_comments ignora autor não confiável (#15418)", () => {
  const t = thread(5, [c("2026-12-11T00:00:00Z", "NONE"), c("2026-12-11T01:00:00Z", "OWNER")]);
  const r = runCli(["--plan", "p"], { ...io({ [`${STUDIO}#5`]: t }), readFile: () => JSON.stringify({ issues: [{ number: 5, status: "pulada" }] }) });
  const out = JSON.parse(r.stdout);
  assert.equal(out.results[0].newer_comments.length, 1);
  assert.equal(out.results[0].newer_comments[0].createdAt, "2026-12-11T01:00:00Z");
});

test("#15429: comentário route-issue/bloqueio-execucao da própria rodada não torna stale; decisao-editor e humano sim", () => {
  const mk = (body: string) => ({ ...c("2026-12-12T01:00:00Z"), body });
  const since = "2026-12-12T00:00:00Z";
  assert.equal(decide("x#1", since, thread(1, [mk("<!-- route-issue: track=bloqueada -->\ntexto")])).verdict, "valid");
  assert.equal(decide("x#1", since, thread(1, [mk("<!-- bloqueio-execucao: not-this-week -->")])).verdict, "valid");
  assert.equal(decide("x#1", since, thread(1, [mk("<!-- decisao-editor: sim -->")])).verdict, "stale");
  assert.equal(decide("x#1", since, thread(1, [mk("libera aí")])).verdict, "stale");
});

test("#15511: claim/release, aguardando-ate e relatórios do contínuo depois de since não tornam stale", () => {
  const mk = (body: string) => ({ ...c("2026-12-12T01:00:00Z"), body });
  const since = "2026-12-12T00:00:00Z";
  // Corpos reais, gerados por quem grava o marcador (fonte única).
  const claim = formatClaimComment({ kind: "overnight", sessionId: "78b727d8-a9cb", host: "300", at: "2026-12-12T01:00:00.000Z" });
  const release = formatReleaseComment({ sessionId: "78b727d8-a9cb", at: "2026-12-12T02:00:00.000Z" });
  // Cenário da issue: a rodada anterior reivindicou, soltou e pulou.
  const r = runCli(["--issue", "7", "--since", since], io({ [`${STUDIO}#7`]: thread(7, [mk(claim), mk(release)]) }));
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).results[0].verdict, "valid");
  for (const body of [
    "<!-- aguardando-ate: 2026-12-20 -->",
    "<!-- continuo-escalate: head=abc -->\nPR travada",
    "<!-- continuo-stuck: update-branch -->",
    "<!-- continuo-review: verdict=reject -->",
  ]) {
    assert.equal(decide("x#1", since, thread(1, [mk(body)])).verdict, "valid", body);
  }
  // Humano depois do claim continua tornando stale; marcador citado no meio do texto também.
  assert.equal(decide("x#1", since, thread(1, [mk(claim), mk("pode atacar")])).verdict, "stale");
  assert.equal(decide("x#1", since, thread(1, [mk("veja o <!-- diaria-claim: v=1 --> acima")])).verdict, "stale");
});

test("isAutomatedRoundComment: só marcador no início do corpo", () => {
  assert.equal(isAutomatedRoundComment("<!-- diaria-claim-release: v=1 session=s at=a -->"), true);
  assert.equal(isAutomatedRoundComment("  <!-- route-issue: track=overnight -->"), true);
  assert.equal(isAutomatedRoundComment("<!-- decisao-editor: sim -->"), false);
  assert.equal(isAutomatedRoundComment(undefined), false);
});

test("#15429: --since com hora e sem fuso é rejeitado", () => {
  assert.equal(normalizeSince("2026-12-10T12:00:00"), null);
  assert.equal(normalizeSince("2026-12-10T12:00:00-03:00"), "2026-12-10T12:00:00-03:00");
});
