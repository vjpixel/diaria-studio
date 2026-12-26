/**
 * #17074 — `gh issue edit` sem resposta (timeout) saía como falha mesmo quando
 * a escrita tinha entrado. Nenhuma chamada `gh` real: `ghRun` é injetado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { routeIssue, type GhRunFn } from "../scripts/route-issue.ts";

const NOW = new Date("2026-12-26T12:00:00Z");
const TIMEOUT = { status: null, stdout: "", stderr: "", errorCode: "ETIMEDOUT" };

interface Scenario {
  /** Resultado do `gh issue edit` de labels. */
  edit: { status: number | null; stdout: string; stderr: string; errorCode?: string };
  /** O que a edição chega a gravar antes de o `gh` desistir. */
  applies: "all" | "add-only" | "none";
  rereadFails?: boolean;
}

function run({ edit, applies, rereadFails }: Scenario) {
  const calls: string[][] = [];
  let labels = ["bug", "P3", "on-hold"];
  let edited = false;
  const ghRun: GhRunFn = (args) => {
    calls.push(args);
    if (args[1] === "view") {
      if (args.includes("-q")) return { status: 0, stderr: "", stdout: "corpo\n" };
      if (edited && rereadFails) return { status: 1, stdout: "", stderr: "HTTP 502" };
      return {
        status: 0,
        stderr: "",
        stdout: JSON.stringify({ labels: labels.map((name) => ({ name })), body: "corpo", state: "OPEN", comments: [] }),
      };
    }
    if (args[1] === "edit") {
      edited = true;
      const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1].split(",") : []);
      if (applies !== "none") labels = [...labels, ...value("--add-label")];
      if (applies === "all") labels = labels.filter((l) => !value("--remove-label").includes(l));
      return edit;
    }
    return { status: 0, stderr: "", stdout: "" };
  };
  const result = routeIssue({ issue: 17074, track: "develop", reason: "exige o editor", now: NOW, cwd: "/tmp", ghRun });
  return {
    result,
    edits: calls.filter((c) => c[1] === "edit").length,
    commented: calls.some((c) => c[1] === "comment"),
  };
}

describe("#17074 — timeout do gh issue edit relê as labels antes de falhar", () => {
  it("escrita que entrou apesar do timeout segue o roteamento, sem repetir a edição", () => {
    const { result, edits, commented } = run({ edit: TIMEOUT, applies: "all" });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.labelsAdded, ["develop-track"]);
    assert.deepEqual(result.labelsRemoved, ["on-hold"]);
    assert.equal(edits, 1);
    assert.equal(commented, true);
  });

  it("escrita que não entrou continua falha, com o que ficou pendente", () => {
    const { result, commented } = run({ edit: TIMEOUT, applies: "none" });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /adicionar=\[develop-track\] remover=\[on-hold\]/);
    assert.equal(commented, false);
  });

  it("escrita pela metade também é falha", () => {
    const { result, commented } = run({ edit: TIMEOUT, applies: "add-only" });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /adicionar=\[\] remover=\[on-hold\]/);
    assert.equal(commented, false);
  });

  it("releitura que falha declara estado desconhecido", () => {
    const { result, commented } = run({ edit: TIMEOUT, applies: "all", rereadFails: true });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /releitura falhou \(HTTP 502\)/);
    assert.equal(commented, false);
  });

  it("erro respondido pelo gh (não é timeout) falha direto", () => {
    const { result } = run({ edit: { status: 1, stdout: "", stderr: "label not found" }, applies: "all" });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /label not found/);
  });
});
