/**
 * test/grant-merge-spent-prior-17449.test.ts
 *
 * #17449 — a concessão dada a uma sessão de outra máquina seguia "viva e não
 * consumida" para quem concedeu depois do merge, e a seguinte era recusada. O
 * registro de consumo da beneficiária só chega pelo sync do Drive; o
 * `grant-merge` não consultava nem a marca de consumo no D1 nem a PR.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  grantMergeWindowShared,
  markMergeGrantConsumedInD1,
  registerSession,
  sessionsDir,
} from "../scripts/lib/session-registry.ts";
import { createFakeD1, failingD1 } from "./_helpers/fake-d1.ts";

const COORD = "289b302b-overnight-300";
const COORD2 = "3bb0e074-develop-300";
const ZEN = "6c863d98-interativa-zen";
const OTHER = "ea4cc7fc-interativa";
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "grant-spent-17449-"));
  roots.push(root);
  mkdirSync(sessionsDir(root), { recursive: true });
  registerSession(root, "overnight", COORD, { tag: "300" });
  return root;
}

const silent = { warn: () => {} };
const notMerged = () => false;
const merged = () => true;
const grant = (root: string, to: string, pr: number | undefined, opts: Parameters<typeof grantMergeWindowShared>[5]) =>
  grantMergeWindowShared(root, "overnight", COORD, to, { ...(pr ? { pr } : {}), tag: "300" }, opts);

describe("grant-merge com a concessão anterior já gasta (#17449)", () => {
  it("consumo marcado no D1 pela outra máquina, sem registro local: a concessão seguinte passa", async () => {
    const root = freshRoot();
    const d1 = createFakeD1();
    const first = await grant(root, ZEN, 17318, { d1, prMerged: notMerged, ...silent });
    assert.equal(first.ok, true);
    // O que o hook do Zen grava que chega aqui na hora: só a marca no D1.
    await markMergeGrantConsumedInD1(d1, first.grant!, ZEN);
    const warns: string[] = [];
    const next = await grant(root, OTHER, 17329, { d1, prMerged: notMerged, warn: (m) => warns.push(m) });
    assert.equal(next.reason, "granted");
    assert.match(warns.join(""), /consumo registrado no D1/);
  });

  it("sem marca no D1, mas a PR da concessão mergeou: passa (com e sem D1)", async () => {
    for (const d1 of [createFakeD1(), null]) {
      const root = freshRoot();
      await grant(root, ZEN, 17318, { d1, ...silent });
      const asked: Array<[string, number]> = [];
      const next = await grant(root, OTHER, 17329, {
        d1,
        ...silent,
        prMerged: (repo, pr) => {
          asked.push([repo, pr]);
          return true;
        },
      });
      assert.equal(next.reason, "granted");
      assert.deepEqual(asked, [["vjpixel/diaria-studio", 17318]]);
    }
  });

  it("sem prova de uso (PR aberta, GitHub mudo, D1 fora do ar) a recusa fica", async () => {
    for (const [d1, prMerged] of [
      [createFakeD1(), notMerged],
      [createFakeD1(), () => null],
      [failingD1(), () => null],
    ] as const) {
      const root = freshRoot();
      await grant(root, ZEN, 17318, { d1, ...silent });
      const next = await grant(root, OTHER, 17329, { d1, prMerged, ...silent });
      assert.equal(next.reason, "live-grant-would-be-overwritten");
      assert.equal(next.grant?.pr, 17318);
    }
  });

  it("concessão sem PR não é liberada por PR mergeada nenhuma", async () => {
    const root = freshRoot();
    const d1 = createFakeD1();
    await grant(root, ZEN, undefined, { d1, ...silent });
    const next = await grant(root, OTHER, 17329, { d1, prMerged: merged, ...silent });
    assert.equal(next.reason, "live-grant-would-be-overwritten");
  });

  it("mesma PR concedida por outra coordenadora: só passa com prova de uso", async () => {
    const root = freshRoot();
    const d1 = createFakeD1();
    registerSession(root, "develop", COORD2, { tag: "300" });
    await grantMergeWindowShared(root, "develop", COORD2, ZEN, { pr: 17318, tag: "300" }, { d1, ...silent });
    const refused = await grant(root, OTHER, 17318, { d1, prMerged: notMerged, ...silent });
    assert.equal(refused.reason, "pr-already-granted-elsewhere");
    const next = await grant(root, OTHER, 17318, { d1, prMerged: merged, ...silent });
    assert.equal(next.reason, "granted");
  });
});
