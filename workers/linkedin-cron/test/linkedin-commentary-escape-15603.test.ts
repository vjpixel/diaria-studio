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
    assert.equal(esc("item #1 a#b"), "item \\#1 a\\#b");
  });
  it("#15654: tag sem letra não vira hashtag, #IA segue clicável, menção escapada", () => {
    assert.equal(esc("#1 minuto de IA"), "\\#1 minuto de IA");
    assert.equal(esc("vídeo #2026 e #_1"), "vídeo \\#2026 e \\#\\_1");
    assert.equal(esc("episódio #1 #IA @Fulano"), "episódio \\#1 {hashtag|\\#|IA} \\@Fulano");
    assert.equal(esc("#IA2026 #2026IA"), "{hashtag|\\#|IA2026} {hashtag|\\#|2026IA}");
    const once = esc("#1 #IA");
    assert.equal(esc(once), once);
  });
  it("escapa demais reservados", () => {
    assert.equal(esc("a_b*c[d]{e}<f>@g|h~i\\j"), "a\\_b\\*c\\[d\\]\\{e\\}\\<f\\>\\@g\\|h\\~i\\\\j");
  });
  it("é idempotente", () => {
    const once = esc("x (1) #IA");
    assert.equal(esc(once), once);
  });
});
