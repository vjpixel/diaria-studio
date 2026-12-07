/**
 * #14813 — o sync do data/ reverteu o plan.json vivo da rodada 261204 a um
 * estado de horas antes (escrito pela própria máquina), e as escritas
 * perdidas não estavam em nenhuma cópia de conflito. A sombra local
 * (`plan-local-shadow.ts`) guarda o estado mais recente fora do data/ e o
 * devolve na próxima leitura.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPlanJson } from "../scripts/lib/plan-safe-backup.ts";
import {
  isPlanRevert,
  isRoundPlanPath,
  planProgressCount,
  planShadowDir,
  reconcilePlanWithLocalShadow,
  writePlanJsonAtomic,
} from "../scripts/lib/plan-local-shadow.ts";

const SESSION = "632d99ed-b790-4e6c-a278-8e5b00d6bb88";

/** Estado da conflict3 de 261204: onda 2 despachada, nada mergeado. */
function planAt1509(): Record<string, unknown> {
  return {
    session_id: SESSION,
    review: null,
    resume_state: null,
    issues: [
      { number: 14769, status: "mergeada", pr: 14772, timeline: { dispatch: "2026-12-04T14:05:29.818Z", merged: "2026-12-04T14:59:09.172Z" } },
      { number: 14710, status: "elegivel", pr: 14778, timeline: { dispatch: "2026-12-04T15:01:52.352Z" } },
      { number: 14777, status: "elegivel", pr: null, timeline: { dispatch: "2026-12-04T15:01:52.352Z" } },
      { number: 14773, status: "elegivel", pr: null, timeline: { dispatch: "2026-12-04T15:01:52.352Z", review_done: "2026-12-04T15:09:04.356Z" } },
    ],
    waves: [{ composed_at: "2026-12-04T14:04:45.447Z" }, { composed_at: "2026-12-04T15:01:12.926Z" }],
  };
}

/** Estado posterior: onda 2 mergeada, `pr` trocado (resíduo), onda 3 e #14790. */
function planAt1653(): Record<string, unknown> {
  const p = planAt1509();
  p.issues = [
    { number: 14769, status: "mergeada", pr: 14772, timeline: { dispatch: "2026-12-04T14:05:29.818Z", merged: "2026-12-04T14:59:09.172Z" } },
    { number: 14710, status: "mergeada", pr: 14792, timeline: { dispatch: "2026-12-04T15:01:52.352Z", merged: "2026-12-04T16:53:00.640Z" } },
    { number: 14777, status: "mergeada", pr: 14791, timeline: { dispatch: "2026-12-04T15:01:52.352Z", merged: "2026-12-04T16:53:00.640Z" } },
    { number: 14773, status: "mergeada", pr: 14789, timeline: { dispatch: "2026-12-04T15:01:52.352Z", review_done: "2026-12-04T15:09:04.356Z", merged: "2026-12-04T16:53:00.640Z" } },
    { number: 14790, status: "mergeada", pr: 14799, timeline: { merged: "2026-12-04T16:53:00.640Z" } },
  ];
  (p.waves as unknown[]).push({ composed_at: "2026-12-04T16:48:00.000Z" });
  return p;
}

const text = (p: unknown) => JSON.stringify(p, null, 2) + "\n";

describe("plan-local-shadow (#14813)", () => {
  let root: string;
  let prevEnv: string | undefined;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "plan-shadow-14813-"));
    prevEnv = process.env.DIARIA_PLAN_SHADOW_DIR;
    process.env.DIARIA_PLAN_SHADOW_DIR = join(root, "shadow");
  });
  after(() => {
    if (prevEnv === undefined) delete process.env.DIARIA_PLAN_SHADOW_DIR;
    else process.env.DIARIA_PLAN_SHADOW_DIR = prevEnv;
    rmSync(root, { recursive: true, force: true });
  });

  function roundPlan(id: string): string {
    const dir = join(root, "data", "overnight", id);
    mkdirSync(dir, { recursive: true });
    return join(dir, "plan.json");
  }

  it("cenário 261204: reversão do sync a um estado já escrito volta para o mais recente", () => {
    const planPath = roundPlan("261204");
    writePlanJsonAtomic(planPath, text(planAt1509()));
    writePlanJsonAtomic(planPath, text(planAt1653()));
    // O bisync grava por cima o estado das 15:09 e deixa a cópia ao lado.
    writeFileSync(planPath, text(planAt1509()));
    writeFileSync(`${planPath}.conflict3`, text(planAt1509()));

    const warnings: string[] = [];
    const r = readPlanJson(planPath, { warn: (m) => warnings.push(m) });
    assert.equal(r.status, "ok");
    assert.equal(r.recovery.status, "shadow-restored");
    assert.deepEqual(r.status === "ok" && r.plan, planAt1653());
    assert.equal(readFileSync(planPath, "utf8"), text(planAt1653()));
    assert.match(warnings.join("\n"), /14813/);
  });

  it("estado visto só pela leitura também conta (escrita do coordenador fora dos scripts)", () => {
    const planPath = roundPlan("261204b");
    writeFileSync(planPath, text(planAt1509()));
    assert.equal(readPlanJson(planPath, { warn: () => {} }).recovery.status, "clean");
    writeFileSync(planPath, text(planAt1653()));
    assert.equal(readPlanJson(planPath, { warn: () => {} }).recovery.status, "clean");
    writeFileSync(planPath, text(planAt1509()));
    const r = readPlanJson(planPath, { warn: () => {} });
    assert.equal(r.recovery.status, "shadow-restored");
    assert.deepEqual(r.status === "ok" && r.plan, planAt1653());
  });

  it("edição legítima nunca vista não é revertida", () => {
    const planPath = roundPlan("261204c");
    writePlanJsonAtomic(planPath, text(planAt1653()));
    const reset = planAt1509();
    (reset as { review: unknown }).review = "reset pelo coordenador";
    writeFileSync(planPath, text(reset));
    assert.equal(reconcilePlanWithLocalShadow(planPath).action, "none");
    assert.equal(readFileSync(planPath, "utf8"), text(reset));
  });

  it("voltar a um estado visto SEM perder progresso (resume_state limpo) não restaura", () => {
    const planPath = roundPlan("261204d");
    const a = planAt1653();
    const b = { ...planAt1653(), resume_state: { phase: "fase-1" } };
    writePlanJsonAtomic(planPath, text(a));
    writePlanJsonAtomic(planPath, text(b));
    writeFileSync(planPath, text(a));
    assert.equal(reconcilePlanWithLocalShadow(planPath).action, "none");
    assert.equal(readFileSync(planPath, "utf8"), text(a));
  });

  it("session_id diferente nunca restaura", () => {
    const old = text({ ...planAt1509(), session_id: "outra" });
    const shadow = { latest_sha: "x", latest_raw: text(planAt1653()), seen: [] as string[] };
    // hash do vivo na lista, mas sessão diferente
    shadow.seen.push(createHash("sha256").update(old).digest("hex"));
    assert.equal(isPlanRevert(old, shadow), false);
  });

  it("progresso conta timeline, pr e ondas", () => {
    assert.ok(planProgressCount(planAt1653()) > planProgressCount(planAt1509()));
  });

  it("escopo: só plano de rodada; desligada sob node --test sem dir explícito", () => {
    assert.equal(isRoundPlanPath("/x/data/overnight/261204/plan.json"), true);
    assert.equal(isRoundPlanPath("/x/data/develop/261204b/plan.json"), true);
    assert.equal(isRoundPlanPath("/tmp/abc/plan.json"), false);
    assert.equal(planShadowDir({ NODE_TEST_CONTEXT: "child" }), null);
    assert.equal(planShadowDir({ NODE_TEST_CONTEXT: "child", DIARIA_PLAN_SHADOW_DIR: "/s" }), "/s");
    assert.match(String(planShadowDir({})), /plan-shadow$/);
  });
});
