import { test } from "node:test";
import assert from "node:assert/strict";
import { isInheritedBlockStale } from "../scripts/lib/stale-inherited-block.ts";

const T = "2026-12-10T12:00:00Z";
test("comentário confiável posterior ao marcador → stale (#15380)", () => {
  assert.equal(isInheritedBlockStale(T, [{ createdAt: "2026-12-11T09:00:00Z", authorAssociation: "OWNER" }]), true);
});
test("comentário confiável anterior → não stale", () => {
  assert.equal(isInheritedBlockStale(T, [{ createdAt: "2026-12-09T09:00:00Z", authorAssociation: "OWNER" }]), false);
});
test("comentário posterior sem vínculo não conta", () => {
  assert.equal(isInheritedBlockStale(T, [{ createdAt: "2026-12-11T09:00:00Z", authorAssociation: "NONE" }]), false);
});
test("data ausente ou inválida → stale (fail-safe)", () => {
  assert.equal(isInheritedBlockStale(null, []), true);
  assert.equal(isInheritedBlockStale("xx", []), true);
});
