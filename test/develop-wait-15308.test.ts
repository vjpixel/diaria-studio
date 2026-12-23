/**
 * test/develop-wait-15308.test.ts (#15308, parte 3)
 *
 * A fila Develop do painel somava 19 issues e só 1 esperava sessão: 9
 * tinham a ação do editor adiada em loop. O sub-rótulo separa as duas
 * leituras sem mudar o `execTrack`. Cobre:
 *   - `deriveDevelopWait`/`summarizeDevelopWait` (puros);
 *   - `fetchDevelopComments` (filtro de autor sem vínculo, #9632);
 *   - `fetchTriageData` fim a fim: sub-rótulo, contagem, cache por
 *     `updatedAt` e fail-soft quando o GraphQL falha.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { formatAcaoAdiadaMarker, formatDecisionMarker } from "../scripts/lib/issue-decisions.ts";
import { deriveDevelopWait, summarizeDevelopWait, DEVELOP_WAIT_UI } from "../scripts/lib/develop-wait.ts";
import { classifyExecTrack } from "../scripts/lib/issue-exec-track.ts";
import {
  buildDevelopCommentsQuery,
  fetchDevelopComments,
  fetchTriageData,
  clearTriageCache,
  type GhRunFn,
} from "../scripts/studio-ui/studio-issues.ts";
import { withOwnerAuthors } from "./_helpers/rest-authors.ts";

const adiada = (pedido_em: string, acao = "gravar o vídeo de teste") =>
  formatAcaoAdiadaMarker({ pedido_em, acao, motivo: "agora não", sessao: "develop" });

/** Três adiamentos da mesma pendência com redações diferentes (caso #12569). */
const TRES = [
  adiada("2026-11-20T10:00:00Z", "revisar e aprovar os textos dos e-mails de apoio"),
  adiada("2026-11-27T10:00:00Z", "aprovar os 4 textos de apoio"),
  adiada("2026-12-04T10:00:00Z", "aprovar os textos (rascunho de 03/12)"),
];

describe("deriveDevelopWait (#15308)", () => {
  it("fora de Develop não tem sub-rótulo", () => {
    assert.equal(deriveDevelopWait("overnight", TRES), null);
    assert.equal(deriveDevelopWait("agendada", TRES), null);
  });

  it("comentários não lidos = não sei (null), nunca 'espera sessão'", () => {
    assert.equal(deriveDevelopWait("develop", null), null);
  });

  it("sem adiamento: espera sessão", () => {
    const w = deriveDevelopWait("develop", ["comentário qualquer"]);
    assert.deepEqual(w, { kind: "sessao", adiamentosSeguidos: 0, ultimaAcao: null, noTeto: false });
  });

  it("com adiamentos: espera editor, com a contagem e a última ação", () => {
    const w = deriveDevelopWait("develop", TRES.slice(0, 2));
    assert.equal(w?.kind, "acao-editor");
    assert.equal(w?.adiamentosSeguidos, 2);
    assert.equal(w?.ultimaAcao, "aprovar os 4 textos de apoio");
    assert.equal(w?.noTeto, false);
  });

  it("no 3º adiamento marca o teto", () => {
    const w = deriveDevelopWait("develop", TRES);
    assert.equal(w?.adiamentosSeguidos, 3);
    assert.equal(w?.noTeto, true);
  });

  it("decisão do editor posterior zera: volta a esperar sessão", () => {
    const decisao = formatDecisionMarker({
      decided_at: "2026-12-05T10:00:00Z",
      pergunta: "destino?",
      resposta: "manter, porque depende do lançamento",
      sessao: "develop",
    });
    assert.equal(deriveDevelopWait("develop", [...TRES, decisao])?.kind, "sessao");
  });
});

describe("summarizeDevelopWait (#15308)", () => {
  it("conta só Develop, separando sessão, editor (com adiamentos) e não lidas", () => {
    const s = summarizeDevelopWait([
      { execTrack: "develop", developWait: deriveDevelopWait("develop", TRES) },
      { execTrack: "develop", developWait: deriveDevelopWait("develop", TRES.slice(0, 1)) },
      { execTrack: "develop", developWait: deriveDevelopWait("develop", []) },
      { execTrack: "develop", developWait: null },
      { execTrack: "overnight", developWait: null },
    ]);
    assert.deepEqual(s, { total: 4, sessao: 1, acaoEditor: 2, adiamentos: 4, desconhecido: 1 });
  });

  it("vocabulário cobre os dois valores", () => {
    assert.ok(DEVELOP_WAIT_UI["acao-editor"].label);
    assert.ok(DEVELOP_WAIT_UI.sessao.label);
  });
});

describe("buildDevelopCommentsQuery (#15308)", () => {
  it("um alias por issue, owner/name do repo", () => {
    const q = buildDevelopCommentsQuery("vjpixel/diaria-studio", [12569, 13373]);
    assert.match(q, /repository\(owner:"vjpixel",name:"diaria-studio"\)/);
    assert.match(q, /i12569:issue\(number:12569\)/);
    assert.match(q, /i13373:issue\(number:13373\)/);
    assert.match(q, /authorAssociation/);
  });
});

function graphqlStdout(byNumber: Record<number, Array<{ body: string; authorAssociation: string }>>): string {
  const repository: Record<string, unknown> = {};
  for (const [n, nodes] of Object.entries(byNumber)) repository[`i${n}`] = { comments: { nodes } };
  return JSON.stringify({ data: { repository } });
}

describe("fetchDevelopComments (#15308)", () => {
  it("descarta marcador de autor sem vínculo (#9632)", () => {
    const run: GhRunFn = () => ({
      status: 0,
      stdout: graphqlStdout({
        1: [
          { body: TRES[0], authorAssociation: "OWNER" },
          { body: TRES[1], authorAssociation: "NONE" },
        ],
      }),
      stderr: "",
    });
    const got = fetchDevelopComments("/tmp/x", [1], run);
    assert.deepEqual(got.get(1), [TRES[0]]);
  });

  it("issue ausente da resposta fica fora do mapa", () => {
    const run: GhRunFn = () => ({ status: 0, stdout: JSON.stringify({ data: { repository: { i1: null } } }), stderr: "" });
    assert.equal(fetchDevelopComments("/tmp/x", [1], run).has(1), false);
  });

  it("falha do gh lança (o caller faz o fail-soft)", () => {
    const run: GhRunFn = () => ({ status: 1, stdout: "", stderr: "rate limit" });
    assert.throws(() => fetchDevelopComments("/tmp/x", [1], run), /rate limit/);
  });
});

describe("fetchTriageData com sub-rótulo de Develop (#15308)", () => {
  beforeEach(() => clearTriageCache());

  const issuesRaw = (updatedAt = "2026-12-10T00:00:00Z") => [
    // `windows` → develop. 3 adiamentos: espera editor.
    { number: 12569, title: "a", url: "u", state: "OPEN", labels: [{ name: "windows" }], updatedAt },
    // develop sem adiamento: espera sessão.
    { number: 13373, title: "b", url: "u", state: "OPEN", labels: [{ name: "develop-track" }], updatedAt },
    // overnight: sem sub-rótulo, nem entra na query.
    { number: 1, title: "c", url: "u", state: "OPEN", labels: [], updatedAt },
  ];

  function makeRun(opts: { graphqlStatus?: number; updatedAt?: () => string } = {}) {
    const calls: string[][] = [];
    const run: GhRunFn = (args) => {
      calls.push(args);
      if (args[0] === "issue") return { status: 0, stdout: JSON.stringify(issuesRaw(opts.updatedAt?.())), stderr: "" };
      if (args[0] === "api") {
        if (opts.graphqlStatus) return { status: opts.graphqlStatus, stdout: "", stderr: "graphql down" };
        return {
          status: 0,
          stdout: graphqlStdout({
            12569: TRES.map((body) => ({ body, authorAssociation: "OWNER" })),
            13373: [{ body: "só conversa", authorAssociation: "OWNER" }],
          }),
          stderr: "",
        };
      }
      return { status: 0, stdout: "[]", stderr: "" };
    };
    return { run: withOwnerAuthors(run), calls };
  }

  it("separa espera editor de espera sessão sem mudar o execTrack", () => {
    assert.equal(classifyExecTrack({ labels: ["windows"], body: "" }), "develop");
    const { run, calls } = makeRun();
    const data = fetchTriageData("/tmp/dw-a", { run, now: () => 1000 });
    const byN = new Map(data.issues.map((i) => [i.number, i]));
    assert.equal(byN.get(12569)?.execTrack, "develop");
    assert.equal(byN.get(12569)?.developWait?.kind, "acao-editor");
    assert.equal(byN.get(12569)?.developWait?.adiamentosSeguidos, 3);
    assert.equal(byN.get(13373)?.developWait?.kind, "sessao");
    assert.equal(byN.get(1)?.developWait, null);
    assert.deepEqual(data.developWaitSummary, { total: 2, sessao: 1, acaoEditor: 1, adiamentos: 3, desconhecido: 0 });
    assert.equal(data.developWaitError, undefined);
    const gql = calls.filter((c) => c[0] === "api");
    assert.equal(gql.length, 1, "uma chamada GraphQL só para todas as Develop");
    assert.doesNotMatch(gql[0].join(" "), /i1:issue/, "issue overnight não entra na query");
  });

  it("refresh com updatedAt igual não relê os comentários; com updatedAt novo, relê", () => {
    let updatedAt = "2026-12-10T00:00:00Z";
    const { run, calls } = makeRun({ updatedAt: () => updatedAt });
    let nowMs = 1000;
    fetchTriageData("/tmp/dw-b", { run, cacheTtlMs: 1000, now: () => nowMs });
    nowMs += 2000;
    const second = fetchTriageData("/tmp/dw-b", { run, cacheTtlMs: 1000, now: () => nowMs });
    assert.equal(calls.filter((c) => c[0] === "api").length, 1);
    assert.equal(second.developWaitSummary.acaoEditor, 1, "cache preserva o sub-rótulo");
    updatedAt = "2026-12-11T00:00:00Z";
    nowMs += 2000;
    fetchTriageData("/tmp/dw-b", { run, cacheTtlMs: 1000, now: () => nowMs });
    assert.equal(calls.filter((c) => c[0] === "api").length, 2);
  });

  it("GraphQL falhando não derruba o painel: sub-rótulo null e erro próprio", () => {
    const { run } = makeRun({ graphqlStatus: 1 });
    const data = fetchTriageData("/tmp/dw-c", { run, now: () => 1000 });
    assert.equal(data.error, null);
    assert.equal(data.issues.length, 3);
    assert.ok(data.issues.every((i) => i.developWait === null));
    assert.match(data.developWaitError ?? "", /graphql down/);
    assert.deepEqual(data.developWaitSummary, { total: 2, sessao: 0, acaoEditor: 0, adiamentos: 0, desconhecido: 2 });
  });

  it("sem issue Develop, nenhuma chamada GraphQL", () => {
    const calls: string[][] = [];
    const run: GhRunFn = (args) => {
      calls.push(args);
      return { status: 0, stdout: args[0] === "issue" ? JSON.stringify([{ number: 1, title: "c", url: "u", state: "OPEN", labels: [] }]) : "[]", stderr: "" };
    };
    fetchTriageData("/tmp/dw-d", { run: withOwnerAuthors(run), now: () => 1000 });
    assert.equal(calls.filter((c) => c[0] === "api").length, 0);
  });
});
