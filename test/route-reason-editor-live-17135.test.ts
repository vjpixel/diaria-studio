/**
 * #17135: razão que espera o editor E cita um evento ao vivo era recusada por
 * `develop` e por `agendada`. `ghRun` é injetado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { routeIssue } from "../scripts/route-issue.ts";
import { detectLiveExecutionResidue, detectNonDateReason } from "../scripts/lib/route-reason-guard.ts";

const RAZOES = [
  "código mergeado; falta o editor confirmar a primeira execução em 28/12",
  "falta o teste real por DM, depende do editor",
  "aguardando publicação real; resposta do editor pendente",
];

function route(track: "develop" | "agendada", reason: string) {
  return routeIssue({
    issue: 17135,
    track,
    reason,
    until: track === "agendada" ? "2027-01-05" : undefined,
    now: new Date("2026-12-26T12:00:00Z"),
    cwd: "/tmp",
    ghRun: () => ({ status: 1, stdout: "", stderr: "sem gh no teste" }),
  });
}

describe("#17135: espera pelo editor com evento ao vivo vai para develop", () => {
  for (const reason of RAZOES) {
    it(reason, () => {
      assert.ok(detectLiveExecutionResidue(reason), "a razão cita evento ao vivo");
      // Passar dos guards = chegar à leitura da issue, que o ghRun falso reprova.
      assert.match(route("develop", reason).error ?? "", /falha ao ler estado/);
      assert.match(route("agendada", reason).error ?? "", /resposta-do-editor/);
    });
  }

  it("resíduo ao vivo sem espera pelo editor segue recusado", () => {
    assert.match(route("develop", "falta o teste real por DM").error ?? "", /--track develop recusado/);
  });

  it("decisão já datada e negação não são espera", () => {
    for (const reason of [
      "é decisão do editor de 24/12 retomar em 05/01",
      "é decisão do editor de 2026-12-24 retomar em 05/01",
      "nada depende do editor",
      "nada mais depende do editor; reavaliar em 05/01",
      "não depende do editor",
    ]) {
      assert.equal(detectNonDateReason(reason), null, reason);
    }
    assert.equal(detectNonDateReason("o preço é decisão do editor de preços")?.category, "resposta-do-editor");
  });
});
