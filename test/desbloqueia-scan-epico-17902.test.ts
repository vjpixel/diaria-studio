/**
 * #17902 — o scan entrega o épico citado no corpo de uma issue parada só por
 * `depends-on` aberto, para o playbook ler a decisão registrada lá.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runDesbloqueioScan, type GhRunFn } from "../scripts/desbloqueia-scan.ts";
import { parseEpicosCitados } from "../scripts/lib/desbloqueia-scan.ts";
import { withOwnerAuthors } from "./_helpers/rest-authors.ts";

const DEP = "<!-- depends-on: #17579 -->";

function issue(number: number, body: string, labels = ["dependencia-aberta"]) {
  return {
    number,
    title: `issue ${number}`,
    labels: labels.map((name) => ({ name })),
    body,
    state: "OPEN",
    updatedAt: "2026-12-29T00:00:00Z",
  };
}

const run: GhRunFn = (args) => {
  if (args[1] === "list") {
    return {
      status: 0,
      stderr: "",
      stdout: JSON.stringify([
        issue(17584, `${DEP}\nParte do épico #17569, fase 2.`),
        issue(17585, `${DEP}\nSem guarda-chuva.`),
        issue(17586, `${DEP}\nParte do épico #17569.`, ["dependencia-aberta", "external-blocker"]),
        issue(17587, "Parte do épico #17569.", ["external-blocker"]),
        issue(17579, "a dependência, aberta", ["external-blocker"]),
      ]),
    };
  }
  return { status: 0, stderr: "", stdout: JSON.stringify({ comments: [] }) };
};

describe("#17902 — épico junto da issue parada por dependência", () => {
  it("filha que cita o épico o recebe; a que não cita, ou tem outro bloqueio, não", () => {
    const report = runDesbloqueioScan(".", { runGh: withOwnerAuthors(run) });
    const epicos = new Map(
      [...report.bloqueioConfirmado, ...report.precisaPergunta].map((c) => [c.number, c.epicosAConferir]),
    );
    assert.deepEqual(epicos.get(17584), [17569]);
    assert.deepEqual(epicos.get(17585), []);
    assert.deepEqual(epicos.get(17586), []);
    assert.deepEqual(epicos.get(17587), []);
  });

  it("parseEpicosCitados aceita negrito e link, sem repetir", () => {
    assert.deepEqual(parseEpicosCitados("**Parte do épico #12**\nparte do epico [#12](x)"), [12]);
    assert.deepEqual(parseEpicosCitados("Parte dos épicos #1 e #2."), [1, 2]);
    assert.deepEqual(parseEpicosCitados("Parte dos épicos #1, #2 e #3"), [1, 2, 3]);
    assert.deepEqual(parseEpicosCitados("Parte dos épicos [#1](u#9) e [#2](u)"), [1, 2]);
    assert.deepEqual(parseEpicosCitados("Parte do épico #1, fase 2 (ver #5)"), [1]);
    assert.deepEqual(parseEpicosCitados('cita "Parte do épico #N" como exemplo; épico #9'), []);
  });
});
