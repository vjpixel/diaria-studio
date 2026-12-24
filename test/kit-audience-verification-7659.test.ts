/**
 * Conferência do `subscriber_filter` relido de um broadcast Kit (#7659,
 * `scripts/lib/shared/kit-audience-verification.ts`, movido no #16524).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildTagFilter } from "../scripts/lib/kit-broadcasts.ts";
import { toPersistedVerification, verifyAudienceFilter } from "../scripts/lib/shared/kit-audience-verification.ts";

describe("#7659 — verifyAudienceFilter: 2xx não é prova", () => {
  const expected = buildTagFilter(7);

  it("eco idêntico → verified true", () => {
    assert.deepEqual(verifyAudienceFilter(buildTagFilter(7), expected), { verified: true });
  });

  it("eco DIFERENTE → verified false (incidente, não aviso)", () => {
    const r = verifyAudienceFilter(buildTagFilter(8), expected);
    assert.equal(r.verified, false);
  });

  it("campo ausente → verified null, nunca true", () => {
    // A distinção importa: registrar null como true seria afirmar uma
    // verificação que não aconteceu.
    const r = verifyAudienceFilter(undefined, expected);
    assert.equal(r.verified, null);
  });
});

describe("#7659 — toPersistedVerification preserva a razão", () => {
  it("confirmed não carrega razão (não há o que explicar)", () => {
    assert.deepEqual(toPersistedVerification({ verified: true }), { status: "confirmed" });
  });

  it("diverged e unconfirmed carregam a razão — é o que sobra pra auditoria depois", () => {
    assert.deepEqual(toPersistedVerification({ verified: false, reason: "x" }), { status: "diverged", reason: "x" });
    assert.deepEqual(toPersistedVerification({ verified: null, reason: "y" }), { status: "unconfirmed", reason: "y" });
  });
});
