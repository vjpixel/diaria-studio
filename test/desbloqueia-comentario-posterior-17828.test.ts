/**
 * #17828 — `desbloqueia-scan` sinaliza comentário com conteúdo posterior ao
 * marcador e ao roteamento. Threads reduzidas das #17142 e #15347.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyDesbloqueioCandidate, SEM_TRABALHO_MARKER } from "../scripts/lib/desbloqueia-scan.ts";
import { formatAcaoAdiadaMarker, formatDecisionMarker } from "../scripts/lib/issue-decisions.ts";
import { formatRouteIssueMarker, formatRouteOrigemMarker } from "../scripts/lib/issue-route.ts";
import { formatClaimComment, formatReleaseComment } from "../scripts/lib/github-claim-marker.ts";

const decisao = formatDecisionMarker({
  decided_at: "2026-12-29T16:50:33Z",
  pergunta: "Reiniciar o Zen e fechar?",
  resposta: "Reinicio e fecha",
  sessao: "develop",
});
const rota = `${formatRouteIssueMarker("develop")}\n${formatRouteOrigemMarker("desbloqueia")}\n\nRoteado para develop`;
const adiamento = formatAcaoAdiadaMarker({
  pedido_em: "2026-12-28T01:09:59Z",
  acao: "criar a conta ManyChat",
  motivo: "a integração da NexTags vem antes",
  sessao: "develop",
});
const semConteudo = [
  formatClaimComment({ kind: "develop", sessionId: "s1", host: "Zen", at: "2026-12-29T06:00:00Z" }),
  formatReleaseComment({ sessionId: "s1", at: "2026-12-29T06:00:00Z" }),
  rota,
  `${SEM_TRABALHO_MARKER}\nNão trabalhada nesta rodada.`,
  "Revisado por /diaria-desbloqueia (29/12): nada a perguntar.",
];

function classificar(comments: string[], labels: string[]) {
  const c = classifyDesbloqueioCandidate({
    number: 1,
    title: "t",
    labels,
    body: "corpo",
    state: "OPEN",
    updatedAt: "2026-12-29T19:00:51Z",
    comments,
    dependencyState: null,
    now: new Date("2026-12-29T19:12:00Z"),
  });
  assert.ok(c);
  return c;
}

describe("comentariosPosteriores (#17828)", () => {
  it("#17142: comentário depois da decisão já roteada é sinalizado, sem mudar o status", () => {
    const c = classificar([decisao, rota, "**Não reiniciar o Zen ainda**: há processos presos."], ["windows"]);
    assert.equal(c.status, "ja-destravada");
    assert.equal(c.jaRoteadaDesdeDecisao, true);
    assert.equal(c.comentariosPosteriores, 1);
  });

  it("#15347: comentário depois do adiamento é sinalizado, issue segue adiada", () => {
    const c = classificar(
      [adiamento, "O editor cancelou a NexTags; o motivo do adiamento deixou de valer."],
      ["external-blocker"],
    );
    assert.equal(c.status, "acao-adiada");
    assert.equal(c.comentariosPosteriores, 1);
  });

  it("sem comentário novo (claim, liberação, rota, sem-trabalho e revisão não contam)", () => {
    for (const [marcador, labels] of [[decisao, ["windows"]], [adiamento, ["external-blocker"]]] as const) {
      assert.equal(classificar([marcador], [...labels]).comentariosPosteriores, 0);
      assert.equal(classificar([marcador, ...semConteudo], [...labels]).comentariosPosteriores, 0);
    }
  });

  it("comentário anterior ao roteamento não conta", () => {
    const c = classificar([decisao, "conferido antes de rotear", rota], ["windows"]);
    assert.equal(c.comentariosPosteriores, 0);
  });
});
