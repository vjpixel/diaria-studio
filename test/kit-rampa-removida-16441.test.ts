/**
 * Regressão #16441 — os scripts da rampa Beehiiv → Kit criavam inscritos no
 * Kit a partir dos ativos da Beehiiv sem consultar descadastro/reclamação na
 * Brevo. Removidos; a nota pública da config não lista pessoas.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("#16441 rampa Beehiiv → Kit removida", () => {
  for (const p of ["scripts/kit-ramp-cohort.ts", "scripts/kit-gmail-warmup-ramp.ts", "scripts/lib/kit-gmail-warmup.ts"]) {
    it(`${p} não existe mais`, () => {
      assert.equal(existsSync(resolve(ROOT, p)), false);
    });
  }

  it("notas de kit_diaria são curtas, sem endereço nem domínio de assinante", () => {
    const cfg = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
    const notes = [cfg.kit_diaria.note, cfg.kit_diaria.audience_tag_note] as string[];
    for (const note of notes) {
      assert.ok(note.length < 400, `nota com ${note.length} caracteres`);
      assert.doesNotMatch(note, /@|\.com\b/);
    }
  });
});
