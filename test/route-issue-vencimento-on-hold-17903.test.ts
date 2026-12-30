/**
 * #17903 — `route-issue.ts --track fora-de-rodada`, ao aplicar `on-hold`,
 * grava a linha `Vencimento:` que o `on-hold-vencimento-alarm.ts` lê. Nenhuma
 * chamada `gh` real: `ghRun` é injetado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { routeIssue, routeIssueForCreate, type GhRunFn } from "../scripts/route-issue.ts";
import {
  evaluateOnHoldIssue,
  parseVencimentoLine,
  upsertVencimentoLine,
} from "../scripts/lib/on-hold-vencimento-alarm.ts";

const NOW = new Date("2026-12-30T12:00:00Z");
const CORPO = "## Problema\n\nTexto com `Vencimento:` citado no meio.\n";

function run(
  extra: Partial<Parameters<typeof routeIssue>[0]> = {},
  opts: { body?: string; failBodyEdit?: boolean } = {},
) {
  let body = opts.body ?? CORPO;
  let labels = ["enhancement"];
  const bodyEdits: string[] = [];
  const ghRun: GhRunFn = (args) => {
    if (args[1] === "view") {
      return {
        status: 0,
        stderr: "",
        stdout: args.includes("-q")
          ? `${body}\n`
          : JSON.stringify({ labels: labels.map((name) => ({ name })), body, state: "OPEN", comments: [] }),
      };
    }
    if (args[1] === "edit") {
      if (args.includes("--body")) {
        if (opts.failBodyEdit) return { status: 1, stdout: "", stderr: "HTTP 502" };
        body = args[args.indexOf("--body") + 1];
        bodyEdits.push(body);
      }
      if (args.includes("--add-label")) labels = [...labels, ...args[args.indexOf("--add-label") + 1].split(",")];
    }
    return { status: 0, stderr: "", stdout: "" };
  };
  const result = routeIssue({
    issue: 16571,
    track: "fora-de-rodada",
    reason: "engavetar: sem prioridade neste trimestre",
    now: NOW,
    cwd: "/tmp",
    ...extra,
    ghRun,
  });
  return { result, body: () => body, bodyEdits, labels: () => labels };
}

const alarme = (body: string) => evaluateOnHoldIssue({ number: 1, title: "t", url: "u", body }, NOW);

describe("#17903 — fora-de-rodada com on-hold grava Vencimento", () => {
  it("sem --until grava `Vencimento: sem data` no fim, sem tocar no resto", () => {
    const { result, body } = run();
    assert.equal(result.ok, true, result.error);
    assert.equal(result.warning, undefined);
    assert.equal(body(), `${CORPO}\nVencimento: sem data\n`);
    assert.equal(alarme(body()), null);
  });

  it("com --until grava a data", () => {
    const { result, body } = run({ until: "2027-03-01" });
    assert.equal(result.ok, true, result.error);
    assert.equal(body(), `${CORPO}\nVencimento: 2027-03-01\n`);
    assert.deepEqual(parseVencimentoLine(body()), { kind: "date", date: "2027-03-01" });
  });

  it("linha existente não é duplicada nem trocada sem --until", () => {
    const comLinha = `Vencimento: 2027-01-15\n\n${CORPO}`;
    const { result, bodyEdits } = run({}, { body: comLinha });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(bodyEdits, []);
  });

  it("com --until, a linha existente é reescrita no lugar", () => {
    const { body } = run({ until: "2027-03-01" }, { body: `Vencimento: sem data\r\n\r\n${CORPO}` });
    assert.equal(body(), `Vencimento: 2027-03-01\r\n\r\n${CORPO}`);
  });

  it("outra label (--motivo sem-direcao) não muda o corpo", () => {
    const { result, bodyEdits, labels } = run({ motivo: "sem-direcao" });
    assert.equal(result.ok, true, result.error);
    assert.ok(!labels().includes("on-hold"));
    assert.deepEqual(bodyEdits, []);
  });

  it("--until sem on-hold, passado ou inválido é recusado antes de escrever", () => {
    for (const extra of [
      { motivo: "sem-direcao" as const, until: "2027-03-01" },
      { until: "2026-12-30" },
      { until: "2027-02-30" },
    ]) {
      const { result, labels, bodyEdits } = run(extra);
      assert.equal(result.ok, false, JSON.stringify(extra));
      assert.deepEqual(labels(), ["enhancement"]);
      assert.deepEqual(bodyEdits, []);
    }
  });

  it("falha ao editar o corpo mantém o roteamento e avisa", () => {
    const { result, labels } = run({}, { failBodyEdit: true });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.commentAction, "posted");
    assert.ok(labels().includes("on-hold"));
    assert.match(result.warning ?? "", /Vencimento: sem data.*HTTP 502/);
  });

  it("--for-create segue a mesma regra", () => {
    const onHold = routeIssueForCreate({ track: "fora-de-rodada", body: "corpo" });
    assert.equal(onHold.body, "corpo\n\nVencimento: sem data\n");
    const semDirecao = routeIssueForCreate({ track: "fora-de-rodada", motivo: "sem-direcao", body: "corpo" });
    assert.equal(semDirecao.body, "corpo");
  });
});

describe("#17903 — upsertVencimentoLine", () => {
  it("linha vazia é preenchida, não duplicada", () => {
    const out = upsertVencimentoLine("a\n\nVencimento:\n");
    assert.equal(out, "a\n\nVencimento: sem data\n");
  });
});
