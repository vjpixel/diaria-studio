/**
 * #16146: o Signal 2b (e-mail de teste não confirmado) lia só `05-published.json`,
 * que o Kit não escreve desde o #11225. Edição só com artefatos do Kit
 * (`_internal/05-review-kit.json`) ficava sem o sinal, em silêncio.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSignals, signalsFromTestEmailReview } from "../scripts/collect-edition-signals.ts";
import { loadKitReview, KIT_STATE_UNREADABLE } from "../scripts/lib/newsletter-publish-state.ts";

let root: string;
let editionDir: string;
let internal: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "diaria-signals-16146-"));
  editionDir = join(root, "data/editions/261215");
  internal = join(editionDir, "_internal");
  mkdirSync(internal, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const kinds = (dir: string) =>
  collectSignals({ rootDir: root, editionDir: dir }).signals.filter((s) => s.kind === "test_email_unconfirmed");

describe("Signal 2b lê o review do Kit (#16146)", () => {
  it("edição só com artefatos do Kit e review inconclusive vira signal, sem citar a Beehiiv", () => {
    writeFileSync(join(internal, "newsletter-kit-published.json"), JSON.stringify({ status: "scheduled", ui_test_url: "https://app.kit.com/x" }));
    writeFileSync(join(internal, "05-review-kit.json"), JSON.stringify({ review_status: "inconclusive", review_attempts: 1, review_final_issues: [] }));
    const sigs = kinds(editionDir);
    assert.equal(sigs.length, 1);
    assert.equal(sigs[0].severity, "medium");
    assert.match(sigs[0].title, /^Test email não confirmado/);
    assert.doesNotMatch(sigs[0].title, /Beehiiv/);
    assert.match(sigs[0].title, /Kit/);
    assert.equal(sigs[0].details.draft_url, "https://app.kit.com/x");
  });

  it("issues_unfixable do Kit propaga tentativas e review_final_issues", () => {
    writeFileSync(
      join(internal, "05-review-kit.json"),
      JSON.stringify({ review_status: "issues_unfixable", review_attempts: 1, review_final_issues: ["email:link_dead: x"] }),
    );
    const sigs = kinds(editionDir);
    assert.equal(sigs.length, 1);
    assert.equal(sigs[0].severity, "low");
    assert.deepEqual(sigs[0].details.review_final_issues, ["email:link_dead: x"]);
    assert.equal(sigs[0].details.review_attempts, 1);
  });

  it("review_reason=mcp_unavailable do Kit é propagado", () => {
    writeFileSync(
      join(internal, "05-review-kit.json"),
      JSON.stringify({ review_status: "inconclusive", review_attempts: 1, review_reason: "mcp_unavailable", review_final_issues: [] }),
    );
    const sigs = kinds(editionDir);
    assert.match(sigs[0].title, /Gmail MCP indisponível/);
    assert.equal(sigs[0].details.review_reason, "mcp_unavailable");
  });

  it("review do Kit ok não gera signal", () => {
    writeFileSync(join(internal, "05-review-kit.json"), JSON.stringify({ review_status: "ok", review_attempts: 0, review_final_issues: [] }));
    assert.equal(kinds(editionDir).length, 0);
  });

  it("05-review-kit.json ilegível gera signal visível e aviso, nunca silêncio", () => {
    writeFileSync(join(internal, "05-review-kit.json"), "{ não é json");
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m: unknown) => warns.push(String(m));
    let sigs;
    try {
      sigs = kinds(editionDir);
    } finally {
      console.warn = orig;
    }
    assert.equal(sigs.length, 1);
    assert.match(sigs[0].title, /ilegível/);
    assert.equal(sigs[0].details.review_status, KIT_STATE_UNREADABLE);
    assert.ok(warns.some((w) => w.includes("05-review-kit.json")));
  });

  it("edição antiga: sem review do Kit, o 05-published.json legado segue valendo, com texto da Beehiiv", () => {
    writeFileSync(join(internal, "05-published.json"), JSON.stringify({ draft_url: "https://app.beehiiv.com/p/x", review_status: "inconclusive", review_attempts: 1 }));
    const sigs = kinds(editionDir);
    assert.equal(sigs.length, 1);
    assert.match(sigs[0].title, /Beehiiv/);
  });

  it("o review do Kit tem precedência sobre o 05-published.json legado (sem duplicar o signal)", () => {
    writeFileSync(join(internal, "05-published.json"), JSON.stringify({ review_status: "inconclusive" }));
    writeFileSync(join(internal, "05-review-kit.json"), JSON.stringify({ review_status: "inconclusive", review_attempts: 1 }));
    const sigs = kinds(editionDir);
    assert.equal(sigs.length, 1);
    assert.doesNotMatch(sigs[0].title, /Beehiiv/);
  });

  it("Signal 2 (unfixed_issues) segue só no 05-published.json legado; o Kit não gera", () => {
    writeFileSync(join(internal, "05-review-kit.json"), JSON.stringify({ review_status: "issues_unfixable", review_final_issues: ["a"] }));
    const draft = collectSignals({ rootDir: root, editionDir });
    assert.equal(draft.signals.filter((s) => s.kind === "unfixed_issue").length, 0);
  });

  it("signalsFromTestEmailReview mantém o texto da Beehiiv por default (compat)", () => {
    const [s] = signalsFromTestEmailReview({ review_status: "inconclusive" });
    assert.match(s.title, /Beehiiv/);
  });

  it("loadKitReview: ausente = null; ilegível = unreadable", () => {
    assert.equal(loadKitReview(editionDir), null);
    writeFileSync(join(internal, "05-review-kit.json"), "[]");
    const r = loadKitReview(editionDir, { warn: () => {} });
    assert.equal(r?.unreadable, true);
  });
});
