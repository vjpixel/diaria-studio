/** #15603: escape do little text format no commentary do LinkedIn. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { escapeLinkedInCommentary as esc } from "../src/dispatch.ts";

describe("escapeLinkedInCommentary (#15603)", () => {
  it("escapa 1) de passo a passo", () => {
    assert.equal(esc("Passos:\n1) abra\n2) feche"), "Passos:\n1\\) abra\n2\\) feche");
  });
  it("escapa parênteses no meio do texto", () => {
    assert.equal(esc("a função =AI(x) (82%)"), "a função =AI\\(x\\) \\(82%\\)");
  });
  it("converte hashtags e escapa # solto", () => {
    assert.equal(esc("oi #IA #Tecnologia"), "oi {hashtag|\\#|IA} {hashtag|\\#|Tecnologia}");
    assert.equal(esc("item #1 a#b"), "item {hashtag|\\#|1} a\\#b");
  });
  it("escapa demais reservados", () => {
    assert.equal(esc("a_b*c[d]{e}<f>@g|h~i\\j"), "a\\_b\\*c\\[d\\]\\{e\\}\\<f\\>\\@g\\|h\\~i\\\\j");
  });
  it("é idempotente", () => {
    const once = esc("x (1) #IA");
    assert.equal(esc(once), once);
  });
});
