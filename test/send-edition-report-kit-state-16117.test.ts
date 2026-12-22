/**
 * #16117: o relatório da edição lia só `05-published.json` (Beehiiv legado) e
 * mostrava a newsletter como `not_available` mesmo com o broadcast agendado no
 * Kit. Agora lê `_internal/newsletter-kit-published.json` + `05-review-kit.json`,
 * com o arquivo antigo como fallback.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadPublished,
  buildSummary,
  renderHtmlReport,
  KIT_STATE_UNREADABLE,
} from "../scripts/send-edition-report.ts";
import type { StageStatusDoc } from "../scripts/update-stage-status.ts";

const DOC: StageStatusDoc = {
  edition: "261222",
  run_started_at: "2026-12-21T20:00:00Z",
  rows: [],
} as unknown as StageStatusDoc;

// Forma dos artefatos reais de data/editions/2612/261222/_internal/ (campos usados).
const KIT = {
  broadcast_id: 1,
  subject: "Assunto de teste da edição",
  status: "scheduled",
  ui_test_url: "https://app.kit.com/campaigns/1/draft",
  scheduled_at: "2026-12-22T09:00:00Z",
};
const REVIEW = { review_status: "ok", review_attempts: 1, review_final_issues: [], recorded_at: "2026-12-22T01:13:42.009Z" };

describe("loadPublished com artefatos do Kit (#16117)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "edrep-16117-"));
    mkdirSync(join(dir, "_internal"), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const w = (rel: string, content: string) => writeFileSync(join(dir, rel), content);

  it("edição só com artefatos do Kit: status, assunto, scheduled_at e review no resumo e no HTML", () => {
    w("_internal/newsletter-kit-published.json", JSON.stringify(KIT));
    w("_internal/05-review-kit.json", JSON.stringify(REVIEW));
    const pub = loadPublished(dir);
    assert.equal(pub?.status, "scheduled");
    assert.equal(pub?.title, KIT.subject);
    assert.equal(pub?.scheduled_at, KIT.scheduled_at);
    assert.equal(pub?.review_status, "ok");
    const summary = buildSummary("261222", DOC, [], pub, null, 0, 0);
    assert.equal(summary.newsletter_status, "scheduled");
    const html = renderHtmlReport("261222", DOC, pub, null, [], []);
    assert.ok(html.includes("scheduled"));
    assert.ok(html.includes("Review: ok"));
    assert.ok(html.includes(KIT.subject));
    assert.ok(!html.includes("nao disponivel"));
  });

  it("edição só com 05-published.json (legado) segue lida", () => {
    w("_internal/05-published.json", JSON.stringify({ status: "draft", review_status: "ok", template_used: "t1", draft_url: "https://x.test/d" }));
    const pub = loadPublished(dir);
    assert.equal(pub?.status, "draft");
    assert.equal(buildSummary("261222", DOC, [], pub, null, 0, 0).newsletter_status, "draft");
    assert.ok(renderHtmlReport("261222", DOC, pub, null, [], []).includes("Template: t1"));
  });

  it("Kit sem 05-review-kit.json: review n/a, status do Kit preservado", () => {
    w("_internal/newsletter-kit-published.json", JSON.stringify(KIT));
    const pub = loadPublished(dir);
    assert.equal(pub?.status, "scheduled");
    assert.equal(pub?.review_status, undefined);
    assert.ok(renderHtmlReport("261222", DOC, pub, null, [], []).includes("Review: n/a"));
  });

  it("sem nenhum artefato: null / not_available", () => {
    const pub = loadPublished(dir);
    assert.equal(pub, null);
    assert.equal(buildSummary("261222", DOC, [], pub, null, 0, 0).newsletter_status, "not_available");
  });

  it("arquivo do Kit ilegível não vira not_available em silêncio", () => {
    w("_internal/newsletter-kit-published.json", "{ não é json");
    w("_internal/05-published.json", JSON.stringify({ status: "draft" }));
    const pub = loadPublished(dir);
    assert.equal(pub?.status, KIT_STATE_UNREADABLE);
    assert.equal(buildSummary("261222", DOC, [], pub, null, 0, 0).newsletter_status, KIT_STATE_UNREADABLE);
  });

  it("review do Kit ilegível sinaliza no review_status, mantendo o status do broadcast", () => {
    w("_internal/newsletter-kit-published.json", JSON.stringify(KIT));
    w("_internal/05-review-kit.json", "[1,2");
    const pub = loadPublished(dir);
    assert.equal(pub?.status, "scheduled");
    assert.equal(pub?.review_status, KIT_STATE_UNREADABLE);
  });
});
