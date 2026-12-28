/**
 * test/stage-done-kit-gate-17493.test.ts (#17493)
 *
 * As guardas das Etapas 5 e 6 liam só `05-published.json` (Beehiiv) e nunca
 * valiam para edição do Kit.
 *
 * Fonte do formato das fixtures: nomes e tipos de campo de
 * `data/editions/2612/261228/_internal/newsletter-kit-published.json` e
 * `05-review-kit.json` (lidos em 28/12/2026); valores sintéticos. O estado sem
 * `scheduled_at` (`test_sent`) é o que o registro de 261027 tem em disco.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateStageDoneGate } from "../scripts/update-stage-status.ts";
import { runUpdateStageStatus } from "../scripts/lib/stage-status-cli.ts";

const KIT = "newsletter-kit-published.json";

const DRAFT = {
  broadcast_id: 1000,
  subject: "Assunto de teste",
  preview_text: "Prévia de teste",
  status: "test_sent",
  test_broadcast_ids: [1001],
  content_hash: "abc",
  source_hashes: {},
  source_hashed_at: "2026-12-28T02:00:00.000Z",
  test_sent_at: "2026-12-28T02:05:00.000Z",
  test_mode: "broadcast",
};
const SCHEDULED = { ...DRAFT, status: "scheduled", scheduled_at: "2026-12-28T09:00:00.000Z" };
const REVIEW = {
  review_status: "ok",
  review_attempts: 1,
  review_final_issues: [],
  intentional_error_check: "present",
  recorded_at: "2026-12-28T02:20:00.000Z",
};

/** Monta `{tmp}/{aammdd}/_internal` com o relatório e os arquivos dados. */
function withEdition(files: Record<string, unknown>, fn: (dir: string) => void, aammdd = "261228"): void {
  const root = mkdtempSync(join(tmpdir(), "kit-gate-17493-"));
  const dir = join(root, aammdd);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "_internal", "edition-report.html"), "<html></html>");
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(dir, "_internal", name), typeof value === "string" ? value : JSON.stringify(value));
  }
  try {
    fn(dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("#17493 guardas das Etapas 5 e 6 sobre o registro do Kit", () => {
  it("Etapa 6 sem agendamento é recusada", () => {
    withEdition({ [KIT]: DRAFT, "05-review-kit.json": REVIEW }, (dir) => {
      assert.match(evaluateStageDoneGate(dir, 6).block ?? "", /without scheduled_at in newsletter-kit-published\.json/);
    });
  });

  it("edição normal passa nas duas etapas, sem aviso", () => {
    withEdition({ [KIT]: SCHEDULED, "05-review-kit.json": REVIEW }, (dir) => {
      for (const stage of [5, 6]) assert.deepEqual(evaluateStageDoneGate(dir, stage), { block: null, warnings: [] });
    });
  });

  it("o CLI recusa --status done da Etapa 6 sem agendamento", () => {
    withEdition({ [KIT]: DRAFT }, (dir) => {
      const r = runUpdateStageStatus(["--edition-dir", dir, "--stage", "6", "--status", "done"], process.cwd());
      assert.equal(r.code, 1);
      assert.match(r.stderr, /BLOCKED: Stage 6/);
    });
  });

  it("Etapa 5 sem 05-review-kit.json, ou com status não terminal, é recusada", () => {
    withEdition({ [KIT]: DRAFT }, (dir) => {
      assert.match(evaluateStageDoneGate(dir, 5).block ?? "", /review_status=missing/);
    });
    withEdition({ [KIT]: DRAFT, "05-review-kit.json": { ...REVIEW, review_status: "pending" } }, (dir) => {
      assert.match(evaluateStageDoneGate(dir, 5).block ?? "", /review_status=pending/);
    });
  });

  it("review inconclusive ou issues_unfixable fecha a Etapa 5 (#3839)", () => {
    for (const review_status of ["inconclusive", "issues_unfixable"]) {
      withEdition({ [KIT]: DRAFT, "05-review-kit.json": { ...REVIEW, review_status } }, (dir) => {
        assert.equal(evaluateStageDoneGate(dir, 5).block, null);
      });
    }
  });

  it("edição anterior a 261008 sem review: aviso, não recusa", () => {
    withEdition(
      { [KIT]: SCHEDULED },
      (dir) => {
        const gate = evaluateStageDoneGate(dir, 5);
        assert.equal(gate.block, null);
        assert.equal(gate.warnings.length, 1);
      },
      "261007",
    );
  });

  it("newsletter pulada: consent manual/skipped ou status skipped não recusa", () => {
    for (const newsletter of ["manual", "skipped"]) {
      withEdition({ "05-publish-consent.json": { newsletter } }, (dir) => {
        for (const stage of [5, 6]) assert.deepEqual(evaluateStageDoneGate(dir, stage), { block: null, warnings: [] });
      });
      withEdition({ [KIT]: DRAFT, "05-publish-consent.json": { newsletter } }, (dir) => {
        for (const stage of [5, 6]) {
          const gate = evaluateStageDoneGate(dir, stage);
          assert.equal(gate.block, null);
          assert.equal(gate.warnings.length, 1);
        }
      });
    }
    withEdition({ [KIT]: { ...DRAFT, status: "skipped" } }, (dir) => {
      for (const stage of [5, 6]) assert.equal(evaluateStageDoneGate(dir, stage).block, null);
    });
  });

  it("envio imediato já publicado passa sem scheduled_at", () => {
    withEdition({ [KIT]: { ...DRAFT, status: "published" } }, (dir) => {
      assert.equal(evaluateStageDoneGate(dir, 6).block, null);
    });
  });

  it("registro do Kit ausente em edição nova: aviso visível, também no CLI", () => {
    withEdition({ "05-publish-consent.json": { newsletter: "auto" } }, (dir) => {
      for (const stage of [5, 6]) {
        const gate = evaluateStageDoneGate(dir, stage);
        assert.equal(gate.block, null);
        assert.match(gate.warnings[0] ?? "", /newsletter-kit-published\.json ausente/);
      }
      const r = runUpdateStageStatus(["--edition-dir", dir, "--stage", "6", "--status", "done"], process.cwd());
      assert.equal(r.code, 0);
      assert.match(r.stderr, /AVISO: Stage 6 sem registro/);
    });
  });

  it("registro do Kit ilegível: aviso, não recusa", () => {
    withEdition({ [KIT]: "{quebrado" }, (dir) => {
      const gate = evaluateStageDoneGate(dir, 6);
      assert.equal(gate.block, null);
      assert.equal(gate.warnings.length, 1);
    });
  });

  it("o registro do Kit vale antes do legado; sem ele, o legado segue valendo", () => {
    withEdition({ [KIT]: DRAFT, "05-published.json": { status: "scheduled", scheduled_at: "x" } }, (dir) => {
      assert.ok(evaluateStageDoneGate(dir, 6).block);
    });
    withEdition({ "05-published.json": { status: "draft" } }, (dir) => {
      assert.match(evaluateStageDoneGate(dir, 6).block ?? "", /05-published\.json/);
    });
  });
});
