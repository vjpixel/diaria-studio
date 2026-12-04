/**
 * test/sync-code-ran-site-freshness-14739.test.ts (#14739)
 *
 * Regressão (edição 261204): `sync-code.ts` saiu `protected_config_dirty`
 * (platform.config.json editado), checkout 3 commits atrás, e o invariant
 * `sync-code-ran` do Stage 6 (severity `error`, #9821) recusou o sentinel —
 * mesmo com `publish-edition-site-page.ts` tendo medido que nenhum commit
 * pendente toca o gerador da página (#9828). Foi preciso `--bypass-reason`.
 *
 * Agora a publicação da página grava a medição em
 * `_internal/site-page-published.json` (`code_freshness`) e o invariant do
 * Stage 6 vira `warning` quando essa medição, feita depois do sync, diz
 * `stale: false`. Medição ausente, antiga, `stale: true` ou não medida seguem
 * `error`.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkSyncCodeMarker,
  writeSyncCodeMarker,
  SITE_PAGE_CODE_FRESHNESS_FIELD,
  type SitePageCodeFreshnessRecord,
} from "../scripts/lib/sync-code-marker.ts";
import { STAGE_6_RULES } from "../scripts/lib/invariant-checks/stage-6.ts";
import {
  codeFreshnessPreflight,
  codeFreshnessRecord,
  writeSitePageState,
  type CodeFreshness,
  type GitRunner,
} from "../scripts/publish-edition-site-page.ts";

const cleanup: string[] = [];
after(() => {
  for (const d of cleanup) rmSync(d, { recursive: true, force: true });
});

const SYNC_RAN_AT = "2026-12-04T09:00:00.000Z";

function edition(freshness?: Partial<SitePageCodeFreshnessRecord> | null): string {
  const dir = mkdtempSync(join(tmpdir(), "diaria-14739-"));
  cleanup.push(dir);
  writeSyncCodeMarker(dir, { ran_at: SYNC_RAN_AT, outcome: "protected_config_dirty", commits_behind: 3, up_to_date: false });
  if (freshness !== undefined) {
    mkdirSync(join(dir, "_internal"), { recursive: true });
    const state: Record<string, unknown> = { code: 0, published: true, slug: "x" };
    if (freshness !== null) state[SITE_PAGE_CODE_FRESHNESS_FIELD] = freshness;
    writeFileSync(join(dir, "_internal", "site-page-published.json"), JSON.stringify(state));
  }
  return dir;
}

const stage6Rule = STAGE_6_RULES.find((r) => r.id === "sync-code-ran")!;

describe("sync-code-ran Stage 6 × medição do gerador da página (#14739)", () => {
  it("cenário 261204: protected_config_dirty + página mediu stale:false depois do sync → warning, não error", () => {
    const dir = edition({ checked_at: "2026-12-04T09:30:00.000Z", stale: false, behind_by: 3, generator_files_changed: [] });
    const v = stage6Rule.run(dir) as ReturnType<typeof checkSyncCodeMarker>;
    assert.equal(v.length, 1);
    assert.equal(v[0].severity, "warning");
    assert.equal(v[0].source_issue, "#14739");
    assert.match(v[0].message, /não tocam o gerador/);
  });

  it("sem state da página → segue error (#9821)", () => {
    const v = checkSyncCodeMarker(edition(), { staleIsError: true });
    assert.equal(v[0].severity, "error");
  });

  it("state sem o campo code_freshness → segue error", () => {
    const v = checkSyncCodeMarker(edition(null), { staleIsError: true });
    assert.equal(v[0].severity, "error");
  });

  it("medição stale:true → segue error", () => {
    const v = checkSyncCodeMarker(
      edition({ checked_at: "2026-12-04T09:30:00.000Z", stale: true, behind_by: 3, generator_files_changed: ["scripts/x.ts"] }),
      { staleIsError: true },
    );
    assert.equal(v[0].severity, "error");
  });

  it("medição anterior ao sync → segue error (não descreve o checkout atual)", () => {
    const v = checkSyncCodeMarker(
      edition({ checked_at: "2026-12-04T08:00:00.000Z", stale: false, behind_by: 0 }),
      { staleIsError: true },
    );
    assert.equal(v[0].severity, "error");
  });

  it("medição que não mediu (behind_by -1) → segue error", () => {
    const v = checkSyncCodeMarker(
      edition({ checked_at: "2026-12-04T09:30:00.000Z", stale: false, behind_by: -1 }),
      { staleIsError: true },
    );
    assert.equal(v[0].severity, "error");
  });

  it("Stage 5 (sem staleIsError) não muda: warning com #8690", () => {
    const v = checkSyncCodeMarker(edition({ checked_at: "2026-12-04T09:30:00.000Z", stale: false, behind_by: 3 }));
    assert.equal(v[0].severity, "warning");
    assert.equal(v[0].source_issue, "#8690");
  });
});

describe("publish-edition-site-page grava a medição no state (#14739)", () => {
  it("codeFreshnessPreflight entrega a medição ao callback; writeSitePageState a persiste e o invariant a lê", () => {
    // git falso: 3 commits atrás, nenhum tocando o gerador (#9828).
    const git: GitRunner = (args) => {
      if (args[0] === "fetch") return "";
      if (args[0] === "rev-list") return "3\n";
      if (args[0] === "diff") return "";
      throw new Error(`inesperado: ${args.join(" ")}`);
    };
    let seen: CodeFreshness | undefined;
    const refusal = codeFreshnessPreflight(["--edition-dir", "x"], "/nao-usado", git, ["scripts/publish-edition-site-page.ts"], (f) => {
      seen = f;
    });
    assert.equal(refusal, null);
    assert.ok(seen);
    const rec = codeFreshnessRecord(seen!, "2026-12-04T09:30:00.000Z");
    assert.deepEqual(rec, { checked_at: "2026-12-04T09:30:00.000Z", stale: false, behind_by: 3, generator_files_changed: [] });

    const dir = edition();
    writeSitePageState(dir, { code: 0, published: true, slug: "x", prUrl: "https://github.com/o/r/pull/1", merged: true } as never, {
      codeFreshness: rec,
    });
    const state = JSON.parse(readFileSync(join(dir, "_internal", "site-page-published.json"), "utf8"));
    assert.deepEqual(state[SITE_PAGE_CODE_FRESHNESS_FIELD], rec);
    assert.equal(checkSyncCodeMarker(dir, { staleIsError: true })[0].severity, "warning");
  });
});
