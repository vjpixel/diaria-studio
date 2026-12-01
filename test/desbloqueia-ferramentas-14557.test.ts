/**
 * test/desbloqueia-ferramentas-14557.test.ts (#14557)
 *
 * Dois atritos do `/diaria-desbloqueia` de 01/12/2026:
 *  1. não havia CLI para o marcador `decisao-editor` sem toggle
 *     (`issue-decisions.ts --print-decision-marker`);
 *  2. `decisao-registrada` (proveniência, nunca removida) fazia o dry-run do
 *     #8230 recusar `route-issue --track overnight` numa decisão parcial
 *     (`--clear-decision-label`).
 *
 * `gh` sempre stub em memória; relógio injetado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  decisionMarkerFromArgs,
  latestDecisionFor,
  parseDecisionMarkers,
} from "../scripts/lib/issue-decisions.ts";
import { parseArgs, routeIssue, type GhRunFn } from "../scripts/route-issue.ts";
import type { GhSpawnResult } from "../scripts/lib/shared/gh-run.ts";

const NOW = new Date("2026-12-01T16:00:00Z");

describe("#14557 — --print-decision-marker (decisão sem toggle)", () => {
  it("gera marcador que o parser lê de volta, com decided_at = now e sessão default develop", () => {
    const r = decisionMarkerFromArgs(
      ["--print-decision-marker", "--pergunta", "manter o box?", "--resposta", "sim, só no D1"],
      NOW,
    );
    assert.ok("marker" in r, "error" in r ? r.error : "");
    const parsed = parseDecisionMarkers([r.marker]);
    assert.equal(parsed.length, 1);
    assert.deepEqual(parsed[0], {
      decided_at: NOW.toISOString(),
      pergunta: "manter o box?",
      resposta: "sim, só no D1",
      sessao: "develop",
    });
    assert.equal(latestDecisionFor([r.marker])?.resposta, "sim, só no D1");
    assert.equal((parsed[0] as { estado_esperado?: unknown }).estado_esperado, undefined);
  });

  it("aceita --sessao interactive/overnight/continuo", () => {
    for (const sessao of ["interactive", "overnight", "continuo"]) {
      const r = decisionMarkerFromArgs(["--pergunta", "p", "--resposta", "r", "--sessao", sessao], NOW);
      assert.ok("marker" in r);
      assert.equal(parseDecisionMarkers([r.marker])[0]?.sessao, sessao);
    }
  });

  it("recusa pergunta/resposta ausentes ou vazias e sessão desconhecida", () => {
    assert.match(String((decisionMarkerFromArgs(["--resposta", "r"], NOW) as { error: string }).error), /--pergunta/);
    assert.match(String((decisionMarkerFromArgs(["--pergunta", "  ", "--resposta", "r"], NOW) as { error: string }).error), /--pergunta/);
    assert.match(String((decisionMarkerFromArgs(["--pergunta", "p"], NOW) as { error: string }).error), /--resposta/);
    assert.match(
      String((decisionMarkerFromArgs(["--pergunta", "p", "--resposta", "r", "--sessao", "x"], NOW) as { error: string }).error),
      /--sessao inválido/,
    );
  });

  it("flag seguida de outra flag não vira valor", () => {
    const r = decisionMarkerFromArgs(["--pergunta", "--resposta", "r"], NOW);
    assert.ok("error" in r);
    assert.match(r.error, /--pergunta/);
  });
});

interface FakeState {
  labels: string[];
  body: string;
  comments: string[];
}

function fakeGh(initial: { labels: string[]; body?: string }): { run: GhRunFn; state: FakeState; calls: string[][] } {
  const state: FakeState = { labels: [...initial.labels], body: initial.body ?? "", comments: [] };
  const calls: string[][] = [];
  const run: GhRunFn = (args): GhSpawnResult => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "view") {
      if (args.includes("-q") && args.includes(".body")) return { status: 0, stdout: `${state.body}\n`, stderr: "" };
      return {
        status: 0,
        stdout: JSON.stringify({
          labels: state.labels.map((name) => ({ name })),
          body: state.body,
          state: "OPEN",
          comments: state.comments.map((body) => ({ body })),
        }),
        stderr: "",
      };
    }
    if (args[0] === "issue" && args[1] === "edit") {
      const addIdx = args.indexOf("--add-label");
      if (addIdx !== -1) for (const l of args[addIdx + 1].split(",")) if (!state.labels.includes(l)) state.labels.push(l);
      const removeIdx = args.indexOf("--remove-label");
      if (removeIdx !== -1) {
        const rm = new Set(args[removeIdx + 1].split(","));
        state.labels = state.labels.filter((l) => !rm.has(l));
      }
      const bodyIdx = args.indexOf("--body");
      if (bodyIdx !== -1) state.body = args[bodyIdx + 1];
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "comment") {
      state.comments.push(args[args.indexOf("--body") + 1]);
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected gh args: ${args.join(" ")}`);
  };
  return { run, state, calls };
}

describe("#14557 — route-issue --clear-decision-label (decisão parcial)", () => {
  it("sem a flag, decisao-registrada faz o dry-run recusar e a mensagem aponta a flag (cenário da #14339/#14498)", () => {
    const gh = fakeGh({ labels: ["decisao-registrada", "enhancement"] });
    const result = routeIssue({ issue: 14498, track: "overnight", cwd: "/tmp", ghRun: gh.run, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.resolvedTrack, "fora-de-rodada");
    assert.match(result.error ?? "", /dry-run pré-escrita/);
    assert.match(result.error ?? "", /--clear-decision-label/);
    assert.ok(gh.state.labels.includes("decisao-registrada"));
    assert.equal(gh.state.comments.length, 0);
  });

  it("com a flag, remove decisao-registrada, roteia para overnight e registra a remoção no comentário", () => {
    const gh = fakeGh({ labels: ["decisao-registrada", "enhancement"] });
    const result = routeIssue({
      issue: 14498,
      track: "overnight",
      reason: "decisão do editor fechou o formato; o resto é mecânico",
      clearDecisionLabel: true,
      cwd: "/tmp",
      ghRun: gh.run,
      now: NOW,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.resolvedTrack, "overnight");
    assert.ok(result.labelsRemoved.includes("decisao-registrada"));
    assert.ok(!gh.state.labels.includes("decisao-registrada"));
    assert.ok(gh.state.labels.includes("enhancement"));
    assert.equal(gh.state.comments.length, 1);
    assert.match(gh.state.comments[0], /decisao-registrada` removida \(--clear-decision-label, #14557\)/);
  });

  it("com a flag e --track develop, também passa", () => {
    const gh = fakeGh({ labels: ["decisao-registrada"] });
    const result = routeIssue({
      issue: 14339,
      track: "develop",
      reason: "decisão do editor de 01/12 já registrada; o resto exige o Chrome logado",
      clearDecisionLabel: true,
      cwd: "/tmp",
      ghRun: gh.run,
      now: NOW,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.resolvedTrack, "develop");
    assert.ok(!gh.state.labels.includes("decisao-registrada"));
  });

  it("com a flag e a issue sem a label, roteia normalmente e o comentário não cita remoção", () => {
    const gh = fakeGh({ labels: [] });
    const result = routeIssue({ issue: 1, track: "overnight", clearDecisionLabel: true, cwd: "/tmp", ghRun: gh.run, now: NOW });
    assert.equal(result.ok, true, result.error);
    assert.doesNotMatch(gh.state.comments[0], /clear-decision-label/);
  });

  it("sem a flag, outros tracks seguem preservando decisao-registrada (#6223)", () => {
    const gh = fakeGh({ labels: ["decisao-registrada"] });
    const result = routeIssue({
      issue: 1,
      track: "fora-de-rodada",
      motivo: "decisao",
      cwd: "/tmp",
      ghRun: gh.run,
      now: NOW,
    });
    assert.equal(result.ok, true, result.error);
    assert.ok(gh.state.labels.includes("decisao-registrada"));
  });

  it("flag com track fora de overnight/develop é recusada antes de qualquer gh", () => {
    for (const track of ["bloqueada", "fora-de-rodada", "epica"] as const) {
      const gh = fakeGh({ labels: ["decisao-registrada"] });
      const result = routeIssue({
        issue: 1,
        track,
        reason: "motivo qualquer",
        clearDecisionLabel: true,
        cwd: "/tmp",
        ghRun: gh.run,
        now: NOW,
      });
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", /--clear-decision-label só é aceito/);
      assert.equal(gh.calls.length, 0);
    }
  });

  it("parseArgs lê a flag", () => {
    const parsed = parseArgs(["--issue", "14498", "--track", "overnight", "--clear-decision-label"]);
    assert.ok(!("error" in parsed));
    assert.equal(parsed.clearDecisionLabel, true);
    const without = parseArgs(["--issue", "14498", "--track", "overnight"]);
    assert.ok(!("error" in without));
    assert.equal(without.clearDecisionLabel, undefined);
  });
});
