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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { evaluateStageDoneGate } from "../scripts/update-stage-status.ts";
import { runUpdateStageStatus } from "../scripts/lib/stage-status-cli.ts";
import { autoUpdateStageStatusOnSentinel } from "../scripts/pipeline-sentinel.ts";
import { closeStage5AfterReview } from "../scripts/record-kit-review.ts";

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

describe("#17493 sentinel, auto-update e dica do CLI", () => {
  const sentinel = (completed_at: string) => ({ step: 5, completed_at, outputs: [`_internal/${KIT}`] });
  const running = {
    edition: "261228",
    generated_at: "2026-12-28T01:30:00.000Z",
    rows: [{ stage: 5, status: "running", start: "2026-12-28T01:30:00.000Z" }],
  };
  const stage5 = (dir: string) =>
    JSON.parse(readFileSync(join(dir, "_internal", "stage-status.json"), "utf8")).rows.find(
      (r: { stage: number }) => r.stage === 5,
    );

  it("auto-update recusado imprime o motivo", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    withEdition({ [KIT]: DRAFT, "stage-status.json": running }, (dir) => {
      assert.equal(autoUpdateStageStatusOnSentinel(dir, "261228", 5), false);
    });
    assert.match(String(warn.mock.calls[0]?.arguments[0]), /NÃO marcado done: .*review_status=missing/);
  });

  // Ordem vista em registros reais (ex.: 261117): sentinel da Etapa 5 antes do review.
  it("review registrado depois do sentinel fecha a linha com o horário do sentinel", () => {
    const at = "2026-12-28T01:40:00.000Z";
    withEdition({ [KIT]: DRAFT, "stage-status.json": running, ".step-5-done.json": sentinel(at) }, (dir) => {
      assert.equal(closeStage5AfterReview(dir), false);
      writeFileSync(join(dir, "_internal", "05-review-kit.json"), JSON.stringify(REVIEW));
      assert.equal(closeStage5AfterReview(dir), true);
      assert.deepEqual([stage5(dir).status, stage5(dir).end], ["done", at]);
    });
  });

  it("sem sentinel o registro do review não fecha a etapa", () => {
    withEdition({ [KIT]: DRAFT, "stage-status.json": running, "05-review-kit.json": REVIEW }, (dir) => {
      assert.equal(closeStage5AfterReview(dir), false);
      assert.equal(stage5(dir).status, "running");
    });
  });

  it("a dica do relatório só aparece quando falta o relatório", () => {
    withEdition({ [KIT]: DRAFT }, (dir) => {
      const argv = ["--edition-dir", dir, "--stage", "6", "--status", "done"];
      assert.doesNotMatch(runUpdateStageStatus(argv, process.cwd()).stderr, /send-edition-report/);
      rmSync(join(dir, "_internal", "edition-report.html"));
      assert.match(runUpdateStageStatus(argv, process.cwd()).stderr, /send-edition-report/);
    });
  });
});

describe("#17493 stage-status.ts continua importável em modo strip-only", () => {
  // O job `audience-profile-guards` chega a ele pelo statusline e roda sem tsx.
  it("node --experimental-strip-types importa o módulo", () => {
    const url = new URL("../scripts/lib/stage-status.ts", import.meta.url).href;
    const r = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", `await import(${JSON.stringify(url)})`],
      { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } },
    );
    assert.equal(r.status, 0, r.stderr);
  });
});
