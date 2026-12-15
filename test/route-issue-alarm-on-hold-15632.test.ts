/**
 * #15632 — `route-issue.ts --track fora-de-rodada` sem `--motivo` aplicava
 * `on-hold` em silêncio, inclusive em issue de alarme. Caso de origem (14/12,
 * /diaria-desbloqueia): #13044 e #8096, label `alarm`, roteadas para
 * fora-de-rodada citando a decisão do editor de manter o alarme ativo,
 * ganharam `on-hold` e saíram da vista. Nenhuma chamada `gh` real: `ghRun` é
 * injetado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { routeIssue, type GhRunFn } from "../scripts/route-issue.ts";
import { detectAlarmShelving, reasonAsksToKeepActive } from "../scripts/lib/route-reason-guard.ts";

const NOW = new Date("2026-12-14T20:00:00Z");
/** Razão no formato da usada em 14/12 (decisão citada, sem --motivo). */
const RAZAO_MANTER = "decisão do editor de 14/12 já registrada: manter o alarme ativo, ele segue disparando quando o estado volta";

function run(extra: Partial<Parameters<typeof routeIssue>[0]>, initialLabels: string[]) {
  const calls: string[][] = [];
  let labels = [...initialLabels];
  const ghRun: GhRunFn = (args) => {
    calls.push(args);
    if (args[1] === "view") {
      return {
        status: 0,
        stderr: "",
        stdout: args.includes("-q")
          ? "corpo\n"
          : JSON.stringify({ labels: labels.map((name) => ({ name })), body: "corpo", state: "OPEN", comments: [] }),
      };
    }
    if (args[1] === "edit") {
      if (args.includes("--remove-label")) {
        const rm = args[args.indexOf("--remove-label") + 1].split(",");
        labels = labels.filter((l) => !rm.includes(l));
      }
      if (args.includes("--add-label")) {
        for (const l of args[args.indexOf("--add-label") + 1].split(",")) if (!labels.includes(l)) labels.push(l);
      }
    }
    return { status: 0, stderr: "", stdout: "" };
  };
  const result = routeIssue({ issue: 13044, track: "fora-de-rodada", now: NOW, cwd: "/tmp", ...extra, ghRun });
  return { result, labels: () => labels, wrote: calls.some((c) => c[1] === "edit" || c[1] === "comment") };
}

describe("#15632 — fora-de-rodada sem --motivo não engaveta issue de alarme", () => {
  it("issue com label `alarm` sem --motivo é recusada, sem escrita, apontando --motivo alarme-estado", () => {
    const { result, wrote, labels } = run({ reason: RAZAO_MANTER }, ["bug", "alarm", "P2"]);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /--motivo alarme-estado/);
    assert.match(result.error ?? "", /on-hold/);
    assert.equal(wrote, false);
    assert.ok(!labels().includes("on-hold"));
  });

  it("vale mesmo sem --reason (só a label basta)", () => {
    const { result, wrote } = run({}, ["alarm"]);
    assert.equal(result.ok, false);
    assert.equal(wrote, false);
  });

  it("issue com label `alarm-evento` sem --motivo é recusada e cita o caminho do overnight", () => {
    const { result, wrote } = run({}, ["alarm-evento"]);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /--track overnight --motivo alarme-evento/);
    assert.equal(wrote, false);
  });

  it("razão pedindo para manter ativo, sem label de alarme, também é recusada", () => {
    const { result, wrote } = run({ reason: "manter ativo até a próxima rodada de medição" }, ["enhancement"]);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /manter a issue ativa/);
    assert.equal(wrote, false);
  });

  it("com --motivo alarme-estado roteia e não aplica on-hold", () => {
    const { result, labels } = run({ reason: RAZAO_MANTER, motivo: "alarme-estado" }, ["bug", "alarm", "P2"]);
    assert.equal(result.ok, true, result.error);
    assert.ok(labels().includes("alarm"));
    assert.ok(!labels().includes("on-hold"));
  });

  it("--force engaveta de propósito (on-hold) e preserva a proveniência", () => {
    const { result, labels } = run({ force: true }, ["alarm"]);
    assert.equal(result.ok, true, result.error);
    assert.ok(labels().includes("on-hold"));
    assert.ok(labels().includes("alarm"));
  });

  it("issue comum sem --motivo segue com o default on-hold (comportamento mantido)", () => {
    const { result, labels } = run({ reason: "engavetar: sem prioridade neste trimestre" }, ["enhancement"]);
    assert.equal(result.ok, true, result.error);
    assert.ok(labels().includes("on-hold"));
  });
});

describe("#15632 — detectAlarmShelving / reasonAsksToKeepActive (puros)", () => {
  it("só se aplica a fora-de-rodada sem --motivo explícito", () => {
    assert.equal(detectAlarmShelving({ track: "develop", labels: ["alarm"], reason: "" }), null);
    assert.equal(detectAlarmShelving({ track: "fora-de-rodada", motivo: "sem-direcao", labels: ["alarm"], reason: "" }), null);
    assert.ok(detectAlarmShelving({ track: "fora-de-rodada", labels: ["alarm"], reason: "" }));
  });

  it("reconhece as formas de 'manter ativo' e ignora razões neutras", () => {
    for (const r of ["manter o alarme ativo", "o alarme segue ativo", "deixar ativa", "mantém o alarme ativo", "não desligar o alarme"]) {
      assert.equal(reasonAsksToKeepActive(r), true, r);
    }
    for (const r of ["engavetar", "sem prioridade", "alarme desligado de vez", "inativo há meses"]) {
      assert.equal(reasonAsksToKeepActive(r), false, r);
    }
  });
});
