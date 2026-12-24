/**
 * Guards de audiência por tag de apoio (#7659, #6126): tag ausente, inexistente
 * ou vazia é recusa, nunca fallback para a base inteira. Vieram dos testes do
 * e-mail do Artigo Especial, apagado no #16524.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveAudienceTagName, resolveVerifiedAudience } from "../scripts/lib/shared/kit-apoio-tag.ts";

describe("resolveAudienceTagName: ausente/vazia é erro, nunca default", () => {
  for (const raw of [undefined, null, "", "   "]) {
    it(`${JSON.stringify(raw)} não resolve`, () => {
      const r = resolveAudienceTagName(raw, "kit_x.audience_tag");
      assert.equal(r.ok, false);
      assert.match(r.ok === false ? r.reason : "", /BASE INTEIRA/);
    });
  }

  it("nome válido resolve com trim", () => {
    assert.deepEqual(resolveAudienceTagName("  apoio-x ", "kit_x.audience_tag"), { ok: true, tagName: "apoio-x" });
  });
});

describe("resolveVerifiedAudience: tag inexistente ou vazia é recusa", () => {
  const run = (tagId: number | null, memberCount: number) =>
    resolveVerifiedAudience("apoio-x", "kit_x.audience_tag", "npx tsx sync.ts --push", async () => ({ tagId, memberCount }), [
      "apoiador",
    ]);

  it("tag não existe: recusa e diz qual sync rodar", async () => {
    const r = await run(null, 0);
    assert.equal(r.ok, false);
    assert.match(r.ok === false ? r.reason : "", /sync\.ts --push/);
  });

  it("tag vazia: recusa", async () => {
    assert.equal((await run(42, 0)).ok, false);
  });

  it("tag com membros: audiência resolvida", async () => {
    const r = await run(42, 5);
    assert.ok(r.ok);
    assert.equal(r.audience.tagId, 42);
    assert.equal(r.audience.memberCount, 5);
  });
});
