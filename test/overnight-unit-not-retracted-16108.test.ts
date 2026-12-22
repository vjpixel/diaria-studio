import { it } from "node:test";
import assert from "node:assert/strict";
import { unitsNotRetracted } from "../scripts/lib/overnight-unit-timeline.ts";

it("deduplica pela chave normalizada: 2 e \"2\" são uma unidade só (#16108)", () => {
  assert.deepEqual(unitsNotRetracted({ issues: [] }, [2, "2"]), ["2"]);
});

it("mantém unidades distintas e a ordem da primeira ocorrência (#16108)", () => {
  assert.deepEqual(unitsNotRetracted({ issues: [] }, ["3", 2, 3, "2"]), ["3", "2"]);
});
