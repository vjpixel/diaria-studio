/**
 * #16179 — ensureAlarmIssue acrescenta as labels de roteamento do achado
 * (`alarm-acao`, `alarm-evento`) numa issue ABERTA reusada, sem remover nada,
 * sem tocar roteamento manual nem issue fechada, fail-soft e com warn.
 * `gh` 100% mock; formato das respostas = `gh issue view --json
 * labels,body,state` e `gh api POST .../labels` reais (labels como objetos).
 *
 * Fontes do formato (#15868, #16197), conferidas em 22/12/2026:
 * - `POST /repos/{owner}/{repo}/issues/{n}/labels` devolve array de labels:
 *   https://docs.github.com/en/rest/issues/labels
 * - `GET /repos/{owner}/{repo}/issues/{n}/comments`: array com `user.login`,
 *   `author_association` (OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE...,
 *   campo opcional), `body`, `created_at`, ordem ascendente por id,
 *   per_page até 100: https://docs.github.com/en/rest/issues/comments
 *   O módulo lê com `gh api --paginate --jq`, uma linha JSON por comentário.
 * - `gh issue view --json labels,body,state`: https://cli.github.com/manual/gh_issue_view
 */
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import type { GhSpawnResult } from "../scripts/lib/shared/gh-run.ts";
import {
  ensureAlarmIssue,
  applyAlarmReconciliation,
  routingLabelsFor,
  ALARM_ACTION_LABEL,
  ALARM_EVENT_LABEL,
  alarmFindingMarker,
  type AlarmFinding,
  type GhRunFn,
} from "../scripts/lib/alarm-issues.ts";
import { planRouteLabels, type RouteMotivo } from "../scripts/lib/issue-route.ts";

const CWD = "/repo";
/** Motivos de `--track bloqueada` (seção "bloqueada" de `MOTIVO_LABEL`). */
const BLOCKED_MOTIVOS = ["conta-de-terceiro", "beehiiv", "kit", "execucao", "dependencia", "not-this-week", "next-month"] as RouteMotivo[];
const ok = (stdout: string): GhSpawnResult => ({ status: 0, stdout, stderr: "" });
const fail = (stderr: string): GhSpawnResult => ({ status: 1, stdout: "", stderr });
const lab = (name: string) => ({ id: "LA_x", name, description: "", color: "ededed" });

const ACAO: AlarmFinding = {
  check: "c16179",
  fingerprint: "c16179:x",
  title: "t",
  body: "b",
  family: "estado",
  labels: ["bug", ALARM_ACTION_LABEL],
};
const PLAIN: AlarmFinding = { ...ACAO, labels: ["bug"] };
const EVENTO: AlarmFinding = { ...ACAO, family: "evento", labels: ["bug"] };
const CACHE = { issueNumber: 7, url: "https://github.com/o/r/issues/7" };

interface Fake {
  run: GhRunFn;
  calls: string[][];
  posts: string[][];
}
function fakeGh(opts: {
  view?: GhSpawnResult;
  post?: GhSpawnResult;
  comments?: GhSpawnResult;
  labelCreate?: GhSpawnResult;
}): Fake {
  const calls: string[][] = [];
  const posts: string[][] = [];
  const run: GhRunFn = (args) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "view") return opts.view ?? fail("sem view");
    if (args[0] === "api" && args.includes("--paginate")) return opts.comments ?? ok("");
    if (args[0] === "api") {
      posts.push(args);
      return opts.post ?? fail("sem post");
    }
    if (args[0] === "label") return opts.labelCreate ?? ok("");
    return fail("inesperado: " + args.join(" "));
  };
  return { run, calls, posts };
}
const view = (state: string, labels: string[], body = "corpo") =>
  ok(JSON.stringify({ body, labels: labels.map(lab), state }));

let errs: string[] = [];
beforeEach(() => {
  errs = [];
  mock.method(console, "error", (...a: unknown[]) => void errs.push(a.join(" ")));
});
afterEach(() => mock.restoreAll());

describe("routingLabelsFor (#16179)", () => {
  it("só alarm-acao e família evento contam", () => {
    assert.deepEqual(routingLabelsFor(ACAO), [ALARM_ACTION_LABEL]);
    assert.deepEqual(routingLabelsFor(EVENTO), [ALARM_EVENT_LABEL]);
    assert.deepEqual(routingLabelsFor(PLAIN), []);
  });
});

describe("ensureAlarmIssue reuso (#16179)", () => {
  it("cache-hit estado: adiciona alarm-acao que falta, sem remover, com UMA leitura (reaproveita a do #5989)", () => {
    const g = fakeGh({
      view: view("OPEN", ["bug", "alarm", "P2"]),
      post: ok(JSON.stringify([lab("bug"), lab("alarm"), lab("P2"), lab(ALARM_ACTION_LABEL)])),
    });
    const r = ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(r.action, "reused");
    assert.equal(r.routingLabels, ALARM_ACTION_LABEL);
    assert.equal(g.calls.filter((c) => c[1] === "view").length, 1);
    assert.deepEqual(g.posts[0].slice(0, 4), ["api", "-X", "POST", "repos/{owner}/{repo}/issues/7/labels"]);
    assert.ok(g.posts[0].includes(`labels[]=${ALARM_ACTION_LABEL}`));
    assert.ok(!g.posts[0].some((a) => a === "bug" || a.includes("DELETE")));
    assert.ok(g.calls.some((c) => c[0] === "label" && c[2] === ALARM_ACTION_LABEL), "self-heal da label");
  });

  it("já tem a label: não escreve nada e marca como conferida", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm", ALARM_ACTION_LABEL]) });
    const r = ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(r.action, "reused");
    assert.equal(r.routingLabels, ALARM_ACTION_LABEL);
    assert.equal(g.posts.length, 0);
  });

  it("chave já persistida: nenhuma chamada extra além da checagem de estado do #5989", () => {
    const g = fakeGh({ view: ok(JSON.stringify({ state: "OPEN" })) });
    const r = ensureAlarmIssue(ACAO, { ...CACHE, routingLabels: ALARM_ACTION_LABEL }, CWD, g.run);
    assert.equal(r.action, "reused");
    assert.equal(g.calls.length, 1);
    assert.deepEqual(g.calls[0].slice(-2), ["--json", "state"]);
    assert.equal(r.routingLabels, ALARM_ACTION_LABEL);
  });

  it("achado sem label de roteamento: zero chamadas além do #5989 (e zero no evento sem labels)", () => {
    const g = fakeGh({ view: ok(JSON.stringify({ state: "OPEN" })) });
    ensureAlarmIssue(PLAIN, CACHE, CWD, g.run);
    assert.equal(g.calls.length, 1);
    assert.deepEqual(g.calls[0].slice(-2), ["--json", "state"]);
  });

  it("família evento em cache-hit: lê labels (não havia leitura antes) e acrescenta alarm-evento", () => {
    const g = fakeGh({
      view: view("OPEN", ["alarm"]),
      post: ok(JSON.stringify([lab("alarm"), lab(ALARM_EVENT_LABEL)])),
    });
    const r = ensureAlarmIssue(EVENTO, CACHE, CWD, g.run);
    assert.equal(r.routingLabels, ALARM_EVENT_LABEL);
    assert.ok(g.posts[0].includes(`labels[]=${ALARM_EVENT_LABEL}`));
  });

  for (const manual of [
    "on-hold", "develop-track", "external-blocker", "windows", "claude-dir", "not-this-week",
    "bloqueio-execucao", "decisao-registrada", "sem-direcao-acionavel", "wontfix", "trade-off-real",
  ]) {
    it(`roteamento manual (${manual}): não altera`, () => {
      const g = fakeGh({ view: view("OPEN", ["alarm", manual]) });
      const r = ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
      assert.equal(r.action, "reused");
      assert.equal(g.posts.length, 0);
      assert.equal(r.routingLabels, undefined);
    });
  }

  it("marcador aguardando-ate no corpo: não altera", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm"], "x\n<!-- aguardando-ate: 2099-01-01 -->\n") });
    const r = ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(g.posts.length, 0);
    assert.equal(r.action, "reused");
  });

  it("leitura de labels falhou: não rotula, avisa, segue reused (nunca vira 'sem roteamento manual')", () => {
    const g = fakeGh({ view: fail("rate limit") });
    const r = ensureAlarmIssue(EVENTO, CACHE, CWD, g.run);
    assert.equal(r.action, "reused");
    assert.equal(g.posts.length, 0);
    assert.equal(r.routingLabels, undefined);
    assert.ok(errs.some((e) => e.includes("não foi possível ler")));
  });

  it("labels ilegíveis no JSON: trata como desconhecido", () => {
    const g = fakeGh({ view: ok(JSON.stringify({ state: "OPEN", body: "", labels: "x" })) });
    const r = ensureAlarmIssue(EVENTO, CACHE, CWD, g.run);
    assert.equal(g.posts.length, 0);
    assert.equal(r.action, "reused");
    assert.ok(errs.length > 0);
  });

  it("gh que LANÇA durante a sincronização: warn, segue reused", () => {
    const run: GhRunFn = () => {
      throw new Error("boom");
    };
    const r = ensureAlarmIssue(EVENTO, CACHE, CWD, run);
    assert.equal(r.action, "reused");
    assert.ok(errs.some((e) => e.includes("boom")));
  });

  it("falha ao rotular: warn, resultado segue reused, sem chave persistível", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm"]), post: fail("HTTP 403") });
    const r = ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(r.action, "reused");
    assert.equal(r.routingLabels, undefined);
    assert.ok(errs.some((e) => e.includes("falha ao acrescentar")));
  });

  it("resposta do POST sem a label: warn, não persiste", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm"]), post: ok(JSON.stringify([lab("alarm")])) });
    const r = ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(r.routingLabels, undefined);
    assert.ok(errs.some((e) => e.includes("não confirmadas")));
  });

  it("issue fechada no cache-hit estado: reabre, não rotula", () => {
    const g = fakeGh({ view: view("CLOSED", ["alarm"]) });
    const reopen: GhRunFn = (a, c) => (a[1] === "reopen" ? ok("") : g.run(a, c));
    const r = ensureAlarmIssue(ACAO, CACHE, CWD, reopen);
    assert.equal(r.action, "reopened");
    assert.equal(g.posts.length, 0);
  });

  it("issue fechada na família evento (cache-hit): não rotula", () => {
    const g = fakeGh({ view: view("CLOSED", ["alarm"]) });
    const r = ensureAlarmIssue(EVENTO, CACHE, CWD, g.run);
    assert.equal(r.action, "reused");
    assert.equal(g.posts.length, 0);
  });

  it("caminho por marcador: reaproveita as labels do list (sem view) e rotula", () => {
    const marker = alarmFindingMarker(ACAO.check, ACAO.fingerprint);
    const calls: string[][] = [];
    const posts: string[][] = [];
    const run: GhRunFn = (args) => {
      calls.push(args);
      if (args[1] === "list") {
        assert.ok(args.includes("number,url,body,state,author,labels"));
        return ok(JSON.stringify([{ number: 9, url: "https://github.com/o/r/issues/9", author: { login: "vjpixel", is_bot: false }, body: `x\n${marker}`, state: "OPEN", labels: [lab("alarm")] }]));
      }
      if (args[0] === "label") return ok("");
      if (args[0] === "api" && args.includes("--paginate")) return ok("");
      if (args[0] === "api") {
        posts.push(args);
        return ok(JSON.stringify([lab("alarm"), lab(ALARM_ACTION_LABEL)]));
      }
      return fail("inesperado");
    };
    const r = ensureAlarmIssue(ACAO, undefined, CWD, run);
    assert.equal(r.action, "reused");
    assert.equal(r.issueNumber, 9);
    assert.equal(posts.length, 1);
    assert.ok(!calls.some((c) => c[1] === "view"));
  });

  it("caminho por marcador, achado sem roteamento: list segue com o --json de sempre", () => {
    const marker = alarmFindingMarker(PLAIN.check, PLAIN.fingerprint);
    const run: GhRunFn = (args) => {
      assert.equal(args[1], "list");
      assert.ok(args.includes("number,url,body,state,author"));
      return ok(JSON.stringify([{ number: 9, url: "u", author: { login: "vjpixel", is_bot: false }, body: marker, state: "OPEN" }]));
    };
    assert.equal(ensureAlarmIssue(PLAIN, undefined, CWD, run).action, "reused");
  });
});

/** Uma linha JSON por comentário, como o `--jq COMMENTS_JQ` do `gh api --paginate` imprime. */
const cmt = (association: string, body: string) =>
  JSON.stringify({ author: "u", authorAssociation: association, createdAt: "2026-12-22T10:00:00Z", body });
const route = (track: string) => `<!-- route-issue: track=${track} -->\nRoteado.`;
const ACAO_POST = ok(JSON.stringify([lab("alarm"), lab(ALARM_ACTION_LABEL)]));

describe("ensureAlarmIssue respeita roteamento manual por comentário (#16197)", () => {
  it("caso 1: fora-de-rodada por route-issue (só label alarm): não acrescenta alarm-acao", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm"]), post: ACAO_POST, comments: ok(cmt("OWNER", route("fora-de-rodada"))) });
    const r = ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(r.action, "reused");
    assert.equal(g.posts.length, 0);
    assert.equal(r.routingLabels, undefined);
  });
  it("caso 2: alarm-acao tirada à mão (roteada develop): não volta", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm"]), post: ACAO_POST, comments: ok(cmt("MEMBER", route("develop"))) });
    ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(g.posts.length, 0);
  });
  it("vale o ÚLTIMO marcador: fora-de-rodada e depois overnight => rotula", () => {
    const g = fakeGh({
      view: view("OPEN", ["alarm"]),
      post: ACAO_POST,
      comments: ok([cmt("OWNER", route("fora-de-rodada")), cmt("OWNER", route("overnight"))].join("\n")),
    });
    const r = ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(g.posts.length, 1);
    assert.equal(r.routingLabels, ALARM_ACTION_LABEL);
  });
  it("#16204: marcador bloqueada sem label de bloqueio (dependência fechada) não segura", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm"]), post: ACAO_POST, comments: ok(cmt("OWNER", route("bloqueada"))) });
    const r = ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(g.posts.length, 1);
    assert.equal(r.routingLabels, ALARM_ACTION_LABEL);
  });
  it("#16204: bloqueada com a label de bloqueio presente continua segurando, em todo motivo", () => {
    for (const motivo of [undefined, ...BLOCKED_MOTIVOS]) {
      const labels = planRouteLabels("bloqueada", motivo).add;
      const g = fakeGh({
        view: view("OPEN", ["alarm", ...labels]),
        post: ACAO_POST,
        comments: ok(cmt("OWNER", route("bloqueada"))),
      });
      ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
      assert.equal(g.posts.length, 0, `motivo ${motivo ?? "(genérico)"}: ${labels.join(",")}`);
    }
  });
  it("marcador de autor sem vínculo (NONE ou ausente) é ignorado", () => {
    const g = fakeGh({
      view: view("OPEN", ["alarm"]),
      post: ACAO_POST,
      comments: ok([cmt("NONE", route("fora-de-rodada")), cmt("", route("develop"))].join("\n")),
    });
    ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(g.posts.length, 1);
  });
  it("marcador citado no meio de prosa não conta", () => {
    const g = fakeGh({
      view: view("OPEN", ["alarm"]),
      post: ACAO_POST,
      comments: ok(cmt("OWNER", "veja `<!-- route-issue: track=develop -->` como exemplo")),
    });
    ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(g.posts.length, 1);
  });
  it("sem comentários de roteamento: rotula como antes", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm"]), post: ACAO_POST, comments: ok(cmt("OWNER", "oi")) });
    assert.equal(ensureAlarmIssue(ACAO, CACHE, CWD, g.run).routingLabels, ALARM_ACTION_LABEL);
  });
  it("falha ao ler comentários: não escreve e avisa", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm"]), post: ACAO_POST, comments: fail("HTTP 502") });
    const r = ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(r.action, "reused");
    assert.equal(g.posts.length, 0);
    assert.equal(r.routingLabels, undefined);
    assert.ok(errs.some((e) => e.includes("não foi possível ler os comentários")));
  });
  it("comentários ilegíveis: não escreve e avisa", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm"]), post: ACAO_POST, comments: ok("não é json") });
    ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(g.posts.length, 0);
    assert.ok(errs.some((e) => e.includes("não foi possível ler os comentários")));
  });
  it("já tem a label: não lê comentários (custo de 1 chamada só quando há o que escrever)", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm", ALARM_ACTION_LABEL]) });
    ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.ok(!g.calls.some((c) => c.includes("--paginate")));
  });
  it("caso 3 pelo caminho padrão: marcador agendada + aguardando-ate VENCIDO no corpo => rotula", () => {
    const g = fakeGh({
      view: view("OPEN", ["alarm"], "x\n<!-- aguardando-ate: 2000-01-01 -->\n"),
      post: ACAO_POST,
      comments: ok(cmt("OWNER", route("agendada"))),
    });
    const r = ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(g.posts.length, 1);
    assert.equal(r.routingLabels, ALARM_ACTION_LABEL);
  });
  it("marcador agendada + aguardando-ate FUTURO => não rotula", () => {
    const g = fakeGh({
      view: view("OPEN", ["alarm"], "x\n<!-- aguardando-ate: 2099-01-01 -->\n"),
      post: ACAO_POST,
      comments: ok(cmt("OWNER", route("agendada"))),
    });
    ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(g.posts.length, 0);
  });
  it("marcador agendada sem data no corpo (removida à mão) => rotula, como o classificador", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm"]), post: ACAO_POST, comments: ok(cmt("OWNER", route("agendada"))) });
    ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(g.posts.length, 1);
  });
  it("caso 3: aguardando-ate VENCIDO não segura: rotula", () => {
    const g = fakeGh({ view: view("OPEN", ["alarm"], "x\n<!-- aguardando-ate: 2000-01-01 -->\n"), post: ACAO_POST });
    const r = ensureAlarmIssue(ACAO, CACHE, CWD, g.run);
    assert.equal(g.posts.length, 1);
    assert.equal(r.routingLabels, ALARM_ACTION_LABEL);
  });
});

describe("applyAlarmReconciliation persiste a chave conferida (#16179)", () => {
  it("2ª execução não reconsulta", () => {
    const g = fakeGh({
      view: view("OPEN", ["alarm"]),
      post: ok(JSON.stringify([lab("alarm"), lab(ALARM_ACTION_LABEL)])),
    });
    const key = `${ACAO.check}:${ACAO.fingerprint}`;
    const state = { [key]: { issueNumber: 7, url: CACHE.url, missingStreak: 0, closedAt: null, family: "estado" as const } };
    const r1 = applyAlarmReconciliation([ACAO], state, { cwd: CWD, run: g.run, closeAfterRuns: 2 });
    assert.equal(r1.nextState[key].routingLabels, ALARM_ACTION_LABEL);
    const before = g.calls.length;
    applyAlarmReconciliation([ACAO], r1.nextState, { cwd: CWD, run: g.run, closeAfterRuns: 2 });
    assert.equal(g.calls.length - before, 1, "só a checagem de estado do #5989");
    assert.equal(g.posts.length, 1);
  });
});
