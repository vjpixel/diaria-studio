/**
 * test/desbloqueia-claim-agendada-privado-16606.test.ts
 *
 * Três lacunas do `/diaria-desbloqueia`:
 *  - #16606: issue reivindicada por outra sessão ia para a triagem;
 *  - #16400: `agendada` renovada 3x caía em `ja-destravada` e era reagendada;
 *  - #16401: resposta não pública só tinha o comentário público como destino.
 *
 * `gh` sempre stub em memória; relógio injetado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runDesbloqueioScan, type GhRunFn } from "../scripts/desbloqueia-scan.ts";
import { classifyDesbloqueioCandidate, type DesbloqueioIssueInput } from "../scripts/lib/desbloqueia-scan.ts";
import { formatClaimComment, formatReleaseComment } from "../scripts/lib/github-claim-marker.ts";
import {
  contarAgendamentosSeguidos,
  decisionMarkerFromArgs,
  formatDecisionMarker,
  latestDecisionFor,
  privateDecisionPath,
  ROUTE_AGENDADA_MARKER,
} from "../scripts/lib/issue-decisions.ts";
import { formatRouteIssueMarker } from "../scripts/lib/issue-route.ts";
import { withOwnerAuthors } from "./_helpers/rest-authors.ts";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const claim = (at: string, session = "outra") =>
  formatClaimComment({ kind: "overnight", sessionId: session, host: "300", at });
const owner = (body: string) => ({ body, authorAssociation: "OWNER" });

function scan(comments: Array<{ body: string; authorAssociation: string }>, sessionId = "minha") {
  const run: GhRunFn = (args) =>
    args[1] === "list"
      ? {
          status: 0,
          stderr: "",
          stdout: JSON.stringify([
            { number: 42, title: "t", labels: [], body: "corpo", state: "OPEN", updatedAt: "2026-12-24T00:00:00Z" },
          ]),
        }
      : { status: 0, stderr: "", stdout: JSON.stringify({ comments }) };
  return runDesbloqueioScan(".", { runGh: withOwnerAuthors(run), sessionId, now: NOW });
}

describe("#16606 — claim de outra sessão", () => {
  it("ativa: vai para `reivindicadas`, fora da triagem", () => {
    const r = scan([owner(claim("2026-12-24T11:00:00Z"))]);
    assert.equal(r.semSinalNaoTriadas.length, 0);
    assert.equal(r.reivindicadas[0].claim?.sessionId, "outra");
    assert.equal(r.reivindicadas[0].ref, "vjpixel/diaria-studio#42");
  });

  const semClaim: Array<[string, Array<{ body: string; authorAssociation: string }>]> = [
    [
      "solta",
      [
        owner(claim("2026-12-24T10:00:00Z")),
        owner(formatReleaseComment({ sessionId: "outra", at: "2026-12-24T11:00:00Z" })),
      ],
    ],
    ["vencida", [owner(claim("2026-12-22T11:00:00Z"))]],
    ["de autor não confiável", [{ body: claim("2026-12-24T11:00:00Z"), authorAssociation: "NONE" }]],
    ["da própria sessão", [owner(claim("2026-12-24T11:00:00Z", "minha"))]],
  ];
  for (const [nome, comments] of semClaim) {
    it(`${nome}: segue na triagem`, () => {
      const r = scan(comments);
      assert.equal(r.reivindicadas.length, 0);
      assert.equal(r.semSinalNaoTriadas.length, 1);
    });
  }
});

const decisao = formatDecisionMarker({
  decided_at: "2026-10-27T14:55:00Z",
  pergunta: "ligar?",
  resposta: "após 5 respostas",
  sessao: "develop",
});
const agendada = `${ROUTE_AGENDADA_MARKER}\n\nRoteado para agendada`;
const classify = (comments: string[], labels: string[] = []) => {
  const input: DesbloqueioIssueInput = {
    number: 9673,
    title: "t",
    labels,
    body: "corpo",
    state: "OPEN",
    updatedAt: "2026-12-23T00:00:00Z",
    comments,
    dependencyState: null,
  };
  return classifyDesbloqueioCandidate(input)!;
};

describe("#16400 — agendada renovada vira pergunta de destino", () => {
  it("conta renovações intercaladas com overnight", () => {
    const overnight = `${formatRouteIssueMarker("overnight")}\n\nx`;
    assert.equal(contarAgendamentosSeguidos([decisao, agendada, overnight, agendada, overnight, agendada]), 3);
  });

  it("3 agendamentos após decisão antiga: decisao-destino (sem sinal e develop)", () => {
    for (const labels of [[], ["develop-track"]]) {
      const c = classify([decisao, agendada, agendada, agendada], labels);
      assert.equal(c.status, "decisao-destino");
      assert.equal(c.agendamentosSeguidos, 3);
    }
  });

  for (const track of ["bloqueada", "develop"] as const) {
    it(`3 agendamentos seguidos de ${track}: não vira decisao-destino`, () => {
      const rota = `${formatRouteIssueMarker(track)}\n\nx`;
      const c = classify([agendada, agendada, agendada, rota], ["develop-track"]);
      assert.notEqual(c.status, "decisao-destino");
    });
  }

  it("overnight intermediário seguido de nova agendada: decisao-destino (#9673)", () => {
    const overnight = `${formatRouteIssueMarker("overnight")}\n\nx`;
    assert.equal(classify([decisao, agendada, agendada, overnight, agendada]).status, "decisao-destino");
  });

  it("sem decisão nenhuma também", () => {
    assert.equal(classify([agendada, agendada, agendada]).status, "decisao-destino");
  });

  it("2 agendamentos não atingem o teto", () => {
    assert.equal(classify([decisao, agendada, agendada]).status, "ja-destravada");
  });

  it("decisão posterior ao último agendamento zera", () => {
    const c = classify([agendada, agendada, agendada, decisao]);
    assert.equal(c.status, "ja-destravada");
    assert.equal(c.agendamentosSeguidos, 0);
  });
});

describe("#16401 — decisão em registro privado", () => {
  const args = ["--print-decision-marker", "--registro-privado", "--issue", "16359"];

  it("comentário leva só ponteiro neutro, e o scan o reconhece como decisão", () => {
    const r = decisionMarkerFromArgs(args, new Date(NOW));
    assert.ok("marker" in r);
    const path = privateDecisionPath(16359);
    assert.equal(path, "data/decisoes-privadas/vjpixel__diaria-studio__16359.md");
    assert.ok(r.marker.endsWith(`Decisão do editor registrada em registro privado (\`${path}\`).`));
    assert.equal(latestDecisionFor([r.marker])?.registro_privado, path);
    const c = classify([r.marker], ["develop-track"]);
    assert.equal(c.status, "ja-destravada");
    assert.equal(c.decision?.registro_privado, path);
  });

  it("recusa teor na linha de comando e falta de --issue", () => {
    assert.ok("error" in decisionMarkerFromArgs([...args, "--resposta", "segredo"]));
    assert.ok("error" in decisionMarkerFromArgs(["--print-decision-marker", "--registro-privado"]));
    assert.ok("error" in decisionMarkerFromArgs([...args, "--repo"]));
    assert.ok("error" in decisionMarkerFromArgs([...args, "--repo", ""]));
  });
});
