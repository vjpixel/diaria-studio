/**
 * test/route-issue-motivo-plataforma-15657.test.ts
 *
 * Regressão do #15657: `--motivo plataforma` aplicava a label `beehiiv` a
 * qualquer plataforma de terceiro (a #15217, NexTags/TikTok, ficou com
 * `beehiiv`). O motivo passou a se chamar `beehiiv`; `plataforma` é recusado
 * com mensagem apontando `beehiiv` ou `conta-de-terceiro`, em todos os
 * caminhos de entrada (lib pura, verbo de I/O, criação, CLI).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  labelsForNewIssue,
  MOTIVO_LABEL,
  motivoValidationError,
  planRouteLabels,
  RETIRED_MOTIVOS,
  type RouteMotivo,
} from "../scripts/lib/issue-route.ts";
import { classifyExecTrack } from "../scripts/lib/issue-exec-track.ts";
import { parseArgs, routeIssue, routeIssueForCreate, type GhRunFn } from "../scripts/route-issue.ts";

const PLATAFORMA = "plataforma" as RouteMotivo;

function noIoGh(): { run: GhRunFn; calls: string[][] } {
  const calls: string[][] = [];
  const run: GhRunFn = (args) => {
    calls.push(args);
    throw new Error(`gh não devia ser chamado: ${args.join(" ")}`);
  };
  return { run, calls };
}

describe("#15657 — --motivo plataforma não aplica beehiiv em silêncio", () => {
  it("plataforma saiu do mapa de motivos e está entre os aposentados", () => {
    assert.equal(Object.prototype.hasOwnProperty.call(MOTIVO_LABEL, "plataforma"), false);
    assert.ok(RETIRED_MOTIVOS.plataforma);
  });

  it("a mensagem de recusa aponta beehiiv e conta-de-terceiro", () => {
    const msg = motivoValidationError("plataforma") ?? "";
    assert.match(msg, /aposentado/);
    assert.match(msg, /--motivo beehiiv/);
    assert.match(msg, /--motivo conta-de-terceiro/);
    assert.match(msg, /external-blocker/);
  });

  it("planRouteLabels recusa plataforma (nunca devolve beehiiv)", () => {
    assert.throws(() => planRouteLabels("bloqueada", PLATAFORMA), /aposentado/);
    assert.throws(() => labelsForNewIssue("bloqueada", PLATAFORMA), /aposentado/);
  });

  it("routeIssue recusa plataforma antes de qualquer I/O", () => {
    const gh = noIoGh();
    const result = routeIssue({
      issue: 15217,
      track: "bloqueada",
      motivo: PLATAFORMA,
      reason: "NexTags não recebe DMs do TikTok",
      cwd: "/tmp",
      ghRun: gh.run,
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /--motivo beehiiv/);
    assert.equal(gh.calls.length, 0);
  });

  it("routeIssueForCreate recusa plataforma sem devolver labels", () => {
    const result = routeIssueForCreate({ track: "bloqueada", motivo: PLATAFORMA });
    assert.equal(result.ok, false);
    assert.deepEqual(result.labels, []);
    assert.match(result.error ?? "", /conta-de-terceiro/);
  });

  it("CLI: parseArgs recusa --motivo plataforma", () => {
    const parsed = parseArgs([
      "--issue", "15217", "--track", "bloqueada", "--motivo", "plataforma", "--reason", "x",
    ]);
    assert.ok("error" in parsed);
    assert.match((parsed as { error: string }).error, /aposentado/);
  });
});

describe("#15657 — os motivos de bloqueio por plataforma", () => {
  it("--motivo beehiiv aplica a label beehiiv e classifica bloqueada", () => {
    const plan = planRouteLabels("bloqueada", "beehiiv");
    assert.deepEqual(plan.add, ["beehiiv"]);
    assert.equal(classifyExecTrack({ labels: [...plan.add], body: "", state: "OPEN" }), "bloqueada");
    const parsed = parseArgs(["--issue", "1", "--track", "bloqueada", "--motivo", "beehiiv", "--reason", "x"]);
    assert.ok(!("error" in parsed));
  });

  it("--motivo conta-de-terceiro segue aplicando external-blocker", () => {
    const plan = planRouteLabels("bloqueada", "conta-de-terceiro");
    assert.deepEqual(plan.add, ["external-blocker"]);
    assert.equal(classifyExecTrack({ labels: [...plan.add], body: "", state: "OPEN" }), "bloqueada");
  });

  it("motivo desconhecido continua com a mensagem genérica", () => {
    assert.match(motivoValidationError("nao-existe") ?? "", /motivo desconhecido/);
    assert.equal(motivoValidationError(undefined), undefined);
    assert.equal(motivoValidationError("kit"), undefined);
  });
});

describe("#15657 — a skill /diaria-desbloqueia não ensina o motivo aposentado", () => {
  it("a lista de --motivo do SKILL.md usa só motivos válidos", async () => {
    const { readFileSync } = await import("node:fs");
    const skill = readFileSync(new URL("../.claude/skills/diaria-desbloqueia/SKILL.md", import.meta.url), "utf8");
    const linha = skill.split("\n").find((l) => l.includes("--motivo conta-de-terceiro"));
    assert.ok(linha, "linha da lista de motivos de bloqueada não encontrada");
    assert.doesNotMatch(linha, /--motivo [^`]*\|\s*plataforma\s*\|/, "lista ainda oferece `plataforma` como motivo");
    assert.match(linha, /\| beehiiv \(/);
  });
});
