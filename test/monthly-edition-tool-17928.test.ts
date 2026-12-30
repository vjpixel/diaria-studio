/**
 * #17928 — o snippet de encerramento compartilhado com a diária pode trazer
 * `{{EDITION_TOOL}}`; o passo do mensal só trocava `{{IMAGE_TOOL}}` e o
 * marcador saía cru.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyImageToolToMonthlyDraft } from "../scripts/lib/mensal/monthly-image-tool-draft.ts";
import { runImageToolCredit } from "../scripts/monthly-image-tool-credit.ts";
import { checkLeftoverTemplateMarkers } from "../scripts/lint-monthly-draft.ts";

const draftWith = (line: string) => ["**PARA ENCERRAR**", "", line, ""].join("\n");

const PLACEHOLDERS = draftWith(
  "usei {{EDITION_TOOL}} para automatizar parte da pesquisa, {{IMAGE_TOOL}} para criar imagens.",
);
const expected = (tool: string) =>
  draftWith(`usei ${tool} para automatizar parte da pesquisa, ChatGPT para criar imagens.`);

describe("#17928 — {{EDITION_TOOL}} no PARA ENCERRAR do mensal", () => {
  it("os dois marcadores na mesma linha são resolvidos", () => {
    assert.equal(applyImageToolToMonthlyDraft(PLACEHOLDERS, "codex", {}).draft, expected("Claude Code"));
    assert.equal(
      applyImageToolToMonthlyDraft(PLACEHOLDERS, "codex", { DIARIA_EDITION_BACKEND: "agy" }).draft,
      expected("Antigravity"),
    );
  });

  it("nome por extenso: agy troca; sem sinal preserva o que a Etapa 2 gravou", () => {
    const literal = draftWith("usei Claude Code para automatizar parte da pesquisa.");
    const agy = applyImageToolToMonthlyDraft(literal, "codex", { DIARIA_EDITION_BACKEND: "agy" }).draft;
    assert.match(agy, /usei Antigravity para automatizar/);
    const stage4 = applyImageToolToMonthlyDraft(agy, "codex", {});
    assert.equal(stage4.changed, false);
    assert.equal(stage4.draft, agy);
  });

  it("fora do encerramento o marcador fica (e o lint o reprova)", () => {
    const draft = "**DESTAQUE 1 | X**\n\n{{EDITION_TOOL}}\n\n" + PLACEHOLDERS;
    const out = applyImageToolToMonthlyDraft(draft, "codex", {}).draft;
    assert.deepEqual(checkLeftoverTemplateMarkers(out).hits, [{ marker: "{{EDITION_TOOL}}", line: 3 }]);
  });

  it("CLI grava o draft sem marcador cru", () => {
    const dir = mkdtempSync(join(tmpdir(), "edition-tool-17928-"));
    try {
      writeFileSync(join(dir, "draft.md"), PLACEHOLDERS, "utf8");
      const code = runImageToolCredit({
        monthlyDir: dir,
        config: { image_generator: "codex" },
        dryRun: false,
        env: { DIARIA_EDITION_BACKEND: "agy" },
        log: () => {},
      });
      assert.equal(code, 0);
      assert.equal(readFileSync(join(dir, "draft.md"), "utf8"), expected("Antigravity"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#17928 — lint do rascunho mensal reprova marcador sem resolver", () => {
  it("aponta {{OPENING}} e {{EDITION_TOOL}}", () => {
    const res = checkLeftoverTemplateMarkers("{{OPENING}}Apoie.\n{{EDITION_TOOL}}");
    assert.equal(res.ok, false);
    assert.deepEqual(res.hits.map((h) => h.marker), ["{{OPENING}}", "{{EDITION_TOOL}}"]);
  });

  it("merge tags do mensal e comentário HTML passam", () => {
    const draft = [
      "[descadastrar aqui]({{ unsubscribe }})",
      "{{ contact.EMAIL }} {{email}} {{ subscriber.email_address }}",
      "<!-- {{OPENING}} -->",
    ].join("\n");
    assert.equal(checkLeftoverTemplateMarkers(draft).ok, true);
  });
});
